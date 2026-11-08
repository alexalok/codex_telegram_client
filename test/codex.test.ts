import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { CodexClient, ConnectionLost, RpcError } from "../src/codex/client.js";

test("Unix WebSocket handshake, correlation, server requests and disconnect rejection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ctc-test-"));
  const socket = join(dir, "socket");
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const frames: Record<string, unknown>[] = [];
  ws.on("connection", (peer) =>
    peer.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      frames.push(frame);
      if (frame.method === "initialize")
        peer.send(
          JSON.stringify({
            id: frame.id,
            result: {
              userAgent: "test",
              codexHome: "/tmp",
              platformFamily: "unix",
              platformOs: "linux",
            },
          }),
        );
      if (frame.method === "thread/read")
        peer.send(
          JSON.stringify({
            id: frame.id,
            error: { code: -32000, message: "missing" },
          }),
        );
      if (frame.method === "model/list") peer.close();
    }),
  );
  await new Promise<void>((resolve) => http.listen(socket, resolve));
  const client = new CodexClient(socket);
  try {
    const init = await client.connect();
    assert.equal(init.platformOs, "linux");
    assert.equal(frames[0]?.method, "initialize");
    await assert.rejects(
      client.call("thread/read", { threadId: "missing", includeTurns: false }),
      RpcError,
    );
    const notification = new Promise<unknown>((resolve) =>
      client.once("notification", resolve),
    );
    const peer = [...ws.clients][0];
    assert.ok(peer);
    peer.send(
      JSON.stringify({ method: "thread/archived", params: { threadId: "a" } }),
    );
    assert.deepEqual(await notification, {
      method: "thread/archived",
      params: { threadId: "a" },
    });
    const request = new Promise<{ id: number }>((resolve) =>
      client.once("request", resolve),
    );
    peer.send(JSON.stringify({ id: 91, method: "item/tool/call", params: {} }));
    client.respond((await request).id, undefined, {
      code: -32601,
      message: "unsupported",
    });
    await assert.rejects(client.call("model/list", {}), ConnectionLost);
    assert.equal(client.subscribed.size, 0);
  } finally {
    client.close();
    for (const peer of ws.clients) peer.terminate();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await rm(dir, { recursive: true });
  }
});
