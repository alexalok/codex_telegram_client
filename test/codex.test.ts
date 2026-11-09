import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import WebSocket, { WebSocketServer } from "ws";
import {
  CodexClient,
  ConnectionLost,
  DeferredRpcError,
  RpcError,
} from "../src/codex/client.js";
import { VERSION } from "../src/version.js";

type Frame = {
  id: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};
const initialization = {
  userAgent: "test",
  codexHome: "/tmp",
  platformFamily: "unix",
  platformOs: "linux",
};
async function eventually(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail("Expected condition did not become true");
}
async function server(
  t: TestContext,
  onFrame?: (frame: Frame, peer: WebSocket) => void,
  initialize = true,
) {
  const dir = await mkdtemp(join(tmpdir(), "ctc-client-"));
  const path = join(dir, "socket");
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const frames: Frame[] = [];
  let connections = 0;
  ws.on("connection", (peer) => {
    connections++;
    peer.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as Frame;
      frames.push(frame);
      if (initialize && frame.method === "initialize")
        peer.send(JSON.stringify({ id: frame.id, result: initialization }));
      onFrame?.(frame, peer);
    });
  });
  await new Promise<void>((resolve) => http.listen(path, resolve));
  t.after(async () => {
    for (const peer of ws.clients) peer.terminate();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, path, frames, ws, connections: () => connections };
}
function client(
  t: TestContext,
  path: string,
  options: ConstructorParameters<typeof CodexClient>[1] = {},
) {
  const value = new CodexClient(path, {
    checkVersion: async () => undefined,
    ...options,
  });
  t.after(() => value.close());
  return value;
}

test("Unix handshake, generated events, populated subscriptions and unsupported request response", async (t) => {
  const s = await server(t, (frame, peer) => {
    if (frame.method === "thread/read")
      peer.send(
        JSON.stringify({
          id: frame.id,
          error: { code: -32000, message: "missing" },
        }),
      );
    if (frame.method === "thread/resume")
      peer.send(
        JSON.stringify({ id: frame.id, result: { thread: { id: "a" } } }),
      );
    if (frame.method === "model/list") peer.close();
  });
  const c = client(t, s.path);
  assert.equal((await c.connect()).platformOs, "linux");
  await eventually(() => s.frames.some((f) => f.method === "initialized"));
  assert.deepEqual(s.frames[0]?.params, {
    clientInfo: {
      name: "codex_telegram_client",
      title: "Telegram",
      version: VERSION,
    },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  await assert.rejects(
    c.call("thread/read", { threadId: "missing", includeTurns: false }),
    RpcError,
  );
  await c.resume("a");
  assert.deepEqual([...c.subscribed], ["a"]);
  c.unsubscribedIdleAt.set("old", 123);
  const peer = [...s.ws.clients][0];
  assert.ok(peer);
  const notification = new Promise<unknown>((resolve) =>
    c.once("notification", resolve),
  );
  peer.send(
    JSON.stringify({ method: "thread/archived", params: { threadId: "a" } }),
  );
  assert.deepEqual(await notification, {
    method: "thread/archived",
    params: { threadId: "a" },
  });
  const request = new Promise<number | string>((resolve) =>
    c.once("request", (value) => resolve(value.id)),
  );
  peer.send(JSON.stringify({ id: 91, method: "item/tool/call", params: {} }));
  c.respond(await request, undefined, { code: -32601, message: "unsupported" });
  await eventually(() =>
    s.frames.some((f) => f.id === 91 && f.error?.code === -32601),
  );
  assert.deepEqual(
    s.frames.find((f) => f.id === 91),
    { jsonrpc: "2.0", id: 91, error: { code: -32601, message: "unsupported" } },
  );
  await assert.rejects(c.call("model/list", {}), ConnectionLost);
  assert.equal(c.connected, false);
  assert.equal(c.subscribed.size, 0);
  assert.equal(c.unsubscribedIdleAt.size, 0);
});

test("handshake readiness rejects application calls until initialization finishes", async (t) => {
  const s = await server(t, undefined, false);
  const c = client(t, s.path);
  const connecting = c.connect();
  const failed = connecting.catch(() => undefined);
  await eventually(() => s.frames.some((f) => f.method === "initialize"));
  assert.equal(c.connected, false);
  await assert.rejects(c.call("model/list", {}), ConnectionLost);
  assert.throws(() => c.respond(1, {}), ConnectionLost);
  const peer = [...s.ws.clients][0];
  assert.ok(peer);
  peer.send(JSON.stringify({ id: s.frames[0]?.id, result: initialization }));
  await connecting;
  assert.equal(c.connected, true);
  await failed;
});

test("initialize times out after ten seconds without a disconnected event", async (t) => {
  const s = await server(t, undefined, false);
  const c = client(t, s.path);
  let disconnected = 0;
  c.on("disconnected", () => disconnected++);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connecting = c.connect();
  const rejected = assert.rejects(connecting, /initializ.*timed out/i);
  // The peer's frame is received through real I/O, not the mocked timeout clock.
  while (!s.frames.length)
    await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(9999);
  assert.equal(c.connected, false);
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(disconnected, 0);
});

test("close rejects pending RPCs synchronously and replacement cannot strand old requests", async (t) => {
  const s = await server(t);
  const c = client(t, s.path);
  await c.connect();
  let disconnects = 0;
  c.on("disconnected", () => disconnects++);
  const old = c.call("model/list", {});
  const rejected = assert.rejects(old, ConnectionLost);
  const replacement = c.connect();
  await replacement;
  await Promise.race([
    rejected,
    delay(100).then(() => assert.fail("Replacement stranded previous request")),
  ]);
  assert.equal(disconnects, 1);
  const pending = c.call("model/list", {});
  const closed = assert.rejects(pending, ConnectionLost);
  c.close();
  assert.equal(c.connected, false);
  await closed;
  assert.equal(disconnects, 2);
});

test("failed initialization closes transport without announcing a successful-session disconnect", async (t) => {
  const s = await server(
    t,
    (frame, peer) => {
      if (frame.method === "initialize")
        peer.send(
          JSON.stringify({
            id: frame.id,
            error: { code: -32600, message: "initialization refused" },
          }),
        );
    },
    false,
  );
  const c = client(t, s.path);
  let disconnects = 0;
  c.on("disconnected", () => disconnects++);
  await assert.rejects(c.connect(), RpcError);
  assert.equal(c.connected, false);
  await eventually(() => s.ws.clients.size === 0);
  assert.equal(disconnects, 0);
});

test("concurrent requests correlate out-of-order responses", async (t) => {
  const held: Frame[] = [];
  const s = await server(t, (frame, peer) => {
    if (frame.method !== "echo") return;
    held.push(frame);
    if (held.length === 2)
      for (const value of [...held].reverse())
        peer.send(JSON.stringify({ id: value.id, result: value.params }));
  });
  const c = client(t, s.path);
  await c.connect();
  assert.deepEqual(
    await Promise.all([
      c.request("echo", "first"),
      c.request("echo", "second"),
    ]),
    ["first", "second"],
  );
});

test("reconnect starts daemon once, caps exponential delay, and isolates both notice failures", async (t) => {
  const c = client(t, "/unused", {
    now: () => now,
    startDaemon: async () => {
      starts++;
    },
    sleep: async (ms) => {
      waits.push(ms);
      now += ms;
    },
  });
  let now = 0;
  let starts = 0;
  let attempts = 0;
  const waits: number[] = [];
  const notices: boolean[] = [];
  const warnings: string[] = [];
  c.on("warning", (warning) => warnings.push(warning));
  t.mock.method(c, "connect", async () => {
    if (++attempts <= 12) throw new ConnectionLost();
    return initialization;
  });
  await c.reconnect(new AbortController().signal, async (down) => {
    notices.push(down);
    throw Error("Telegram notice unavailable");
  });
  assert.equal(starts, 1);
  assert.equal(attempts, 13);
  assert.deepEqual(
    waits,
    [
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000,
      60000,
    ],
  );
  assert.deepEqual(notices, [true, false]);
  assert.equal(
    warnings.filter((w) => w.includes("notice unavailable")).length,
    2,
  );
});

test("reconnect abort during sleep resolves without another connection attempt", async (t) => {
  const controller = new AbortController();
  let attempts = 0;
  const c = client(t, "/unused", {
    startDaemon: async () => undefined,
    sleep: async () => {
      controller.abort();
      throw new DOMException("Aborted", "AbortError");
    },
  });
  t.mock.method(c, "connect", async () => {
    attempts++;
    throw new ConnectionLost();
  });
  await c.reconnect(controller.signal, async () => undefined);
  assert.equal(attempts, 1);
  await c.reconnect(controller.signal, async () =>
    assert.fail("Unexpected notice"),
  );
  assert.equal(attempts, 1);
});

test("reconnect abort interrupts an unfinished initialize", async (t) => {
  const s = await server(t, undefined, false);
  const c = client(t, s.path, {
    startDaemon: async () => assert.fail("Abort must not start a daemon"),
  });
  const controller = new AbortController();
  const running = c.reconnect(controller.signal, async () =>
    assert.fail("Unexpected notice"),
  );
  await eventually(() => s.frames.some((f) => f.method === "initialize"));
  controller.abort();
  await running;
  assert.equal(c.connected, false);
});

test("version mismatch warns once per process and never prevents connection", async (t) => {
  const s = await server(t);
  const executable = join(s.dir, "codex");
  const calls = join(s.dir, "version-calls");
  await writeFile(
    executable,
    '#!/bin/sh\nprintf "call\\n" >> "$CTC_VERSION_CALLS"\nprintf "codex-cli 9.999.0\\n"\n',
    { mode: 0o700 },
  );
  const module = new URL("../src/codex/client.ts", import.meta.url).href;
  const script = `import { CodexClient } from ${JSON.stringify(module)}; const warnings=[]; for(let i=0;i<2;i++){const client=new CodexClient(${JSON.stringify(s.path)}); client.on('warning',m=>warnings.push(m)); await client.connect(); client.close();} console.log(JSON.stringify(warnings));`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: new URL("..", import.meta.url),
      env: {
        ...process.env,
        PATH: `${s.dir}:${process.env.PATH}`,
        CTC_VERSION_CALLS: calls,
      },
      timeout: 5000,
    },
  );
  const warnings = JSON.parse(stdout) as string[];
  const generated = (
    await readFile(
      new URL("../src/codex/generated/VERSION", import.meta.url),
      "utf8",
    )
  ).trim();
  assert.equal(
    warnings.filter((w) => w.includes("9.999.0") && w.includes(generated))
      .length,
    1,
  );
  assert.equal((await readFile(calls, "utf8")).trim(), "call");
  assert.equal(s.connections(), 2);
});

test("version comparison runs after handshake readiness", async (t) => {
  const s = await server(t);
  let readyDuringCheck = false;
  const c = client(t, s.path, {
    checkVersion: async () => {
      readyDuringCheck = c.connected;
      return undefined;
    },
  });
  await c.connect();
  assert.equal(readyDuringCheck, true);
});

test("live_unsupported_history_errors_cool_down_per_thread_and_log_once_per_episode", async (t) => {
  let now = 0;
  let failed = true;
  const s = await server(t, (frame, peer) => {
    if (frame.method === "thread/resume")
      peer.send(
        JSON.stringify(
          failed
            ? {
                id: frame.id,
                error: {
                  code: -32600,
                  message: "list_turns is not supported yet",
                },
              }
            : { id: frame.id, result: { thread: { id: "a" } } },
        ),
      );
    if (frame.method === "thread/archive")
      peer.send(JSON.stringify({ id: frame.id, result: {} }));
  });
  const c = client(t, s.path, { now: () => now });
  const warnings: string[] = [];
  c.on("warning", (s) => warnings.push(s));
  await c.connect();
  await assert.rejects(c.resume("a"), DeferredRpcError);
  assert.equal(c.available("a"), false);
  assert.equal(c.available("b"), true);
  await assert.rejects(c.resume("a"), DeferredRpcError);
  assert.equal(s.frames.filter((f) => f.method === "thread/resume").length, 1);
  await c.call("thread/archive", { threadId: "a" });
  now = 300001;
  await assert.rejects(c.resume("a"), DeferredRpcError);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /thread\/resume/);
  now = 600002;
  failed = false;
  await c.resume("a");
  assert.equal(c.available("a"), true);
  failed = true;
  await assert.rejects(c.resume("a"), DeferredRpcError);
  assert.equal(warnings.length, 2);
  await c.connect();
  assert.equal(c.available("a"), true);
});

test("configured approval reviewer is forwarded on resume and otherwise omitted", async (t) => {
  const s = await server(t, (frame, peer) => {
    if (frame.method === "thread/resume")
      peer.send(
        JSON.stringify({ id: frame.id, result: { thread: { id: "a" } } }),
      );
  });
  for (const approvalsReviewer of [
    undefined,
    "user",
    "auto_review",
    "guardian_subagent",
  ] as const) {
    const c = client(t, s.path, { approvalsReviewer });
    await c.connect();
    await c.resume("a");
    assert.deepEqual(
      s.frames.findLast((f) => f.method === "thread/resume")?.params,
      {
        threadId: "a",
        excludeTurns: true,
        ...(approvalsReviewer === undefined ? {} : { approvalsReviewer }),
      },
    );
    c.close();
  }
});
