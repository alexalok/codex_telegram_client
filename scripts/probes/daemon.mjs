#!/usr/bin/env node
// Reproduce the observations in docs/protocol-notes.md without storing raw frames.
// Requires Node 24, the project's ws dependency, and access to the local daemon.
// Usage: node scripts/probes/daemon.mjs lifecycle|input|approval|naming|settings|filters
// Optional socket override: --socket /absolute/path/to/control.sock
// All created threads use ctc-probe names and are archived in finally cleanup.
// input, approval, and naming invoke the configured model and may consume credits.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";

const [mode, ...args] = process.argv.slice(2);
const modes = [
  "lifecycle",
  "input",
  "approval",
  "naming",
  "settings",
  "filters",
  "errors",
];
if (
  !modes.includes(mode) ||
  (args.length && (args.length !== 2 || args[0] !== "--socket"))
) {
  console.log(
    `Usage: node scripts/probes/daemon.mjs ${modes.join("|")} [--socket /absolute/path]\nCreates and archives only ctc-probe threads; model probes may consume credits. Outputs summaries, never raw frames or credentials.`,
  );
  process.exit(mode === "--help" || mode === undefined ? 0 : 1);
}
const socketPath =
  args[1] ??
  join(
    process.env.CODEX_HOME || join(homedir(), ".codex"),
    "app-server-control",
    "app-server-control.sock",
  );
assert.ok(isAbsolute(socketPath), "Socket path must be absolute");
const sourceKinds = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "subAgentReview",
  "subAgentCompact",
  "subAgentThreadSpawn",
  "subAgentOther",
  "unknown",
];
const clients = [];
const owned = new Map();
const cwd = await mkdtemp(join(tmpdir(), "ctc-probe-"));

class Client {
  events = [];
  pending = new Map();
  next = 0;
  async connect(label) {
    this.ws = new WebSocket(`ws+unix://${socketPath}:/`);
    this.ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.method) this.events.push(frame);
      else {
        const entry = this.pending.get(frame.id);
        if (!entry) return;
        this.pending.delete(frame.id);
        clearTimeout(entry.timer);
        if (frame.error)
          entry.reject(
            Object.assign(Error(frame.error.message), {
              code: frame.error.code,
            }),
          );
        else entry.resolve(frame.result);
      }
    });
    this.ws.on("close", () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(Error("Connection closed"));
      }
      this.pending.clear();
    });
    await new Promise((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    });
    this.initialization = await this.call("initialize", {
      clientInfo: {
        name: `ctc_probe_${label}`,
        title: "Protocol probe",
        version: "1",
      },
      capabilities: { experimentalApi: true },
    });
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
    return this;
  }
  call(method, params = {}) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(`RPC timed out: ${method}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }
  answer(id, result) {
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
  eventsFor(id) {
    return this.events.filter(
      (e) => e.params?.threadId === id || e.params?.thread?.id === id,
    );
  }
}
async function connect(label) {
  const client = new Client();
  clients.push(client);
  return client.connect(label);
}
async function waitFor(check, timeout = 120000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw Error("Probe observation timed out");
}
async function create(client, options = {}) {
  const started = await client.call("thread/start", {
    cwd,
    sandbox: "read-only",
    approvalPolicy: "never",
    ...options,
  });
  const id = started.thread.id;
  const name = `ctc-probe-${mode}-${randomUUID().slice(0, 8)}`;
  owned.set(id, { name, archived: false });
  await client.call("thread/name/set", { threadId: id, name });
  return started;
}
async function archive(client, id) {
  await client.call("thread/archive", { threadId: id });
  owned.get(id).archived = true;
}
async function unarchive(client, id) {
  await client.call("thread/unarchive", { threadId: id });
  owned.get(id).archived = false;
}
async function list(client, archived) {
  return client.call("thread/list", {
    cwd,
    modelProviders: [],
    sourceKinds,
    archived,
    limit: 100,
  });
}
const text = (value) => [{ type: "text", text: value, text_elements: [] }];
const history = (client, id) =>
  client.call("thread/turns/list", { threadId: id, itemsView: "full" });
const ids = (turns) =>
  turns.data.flatMap((turn) =>
    turn.items
      .filter((item) => item.type === "userMessage")
      .map((item) => item.clientId),
  );
const report = { mode };
try {
  const a = await connect("a");
  const b = await connect("b");
  report.initializeFields = Object.keys(a.initialization);
  if (mode === "filters") {
    for (const [label, filters] of Object.entries({
      defaults: {},
      allSources: { sourceKinds },
      allProvidersAndSources: { sourceKinds, modelProviders: [] },
    })) {
      const summary = { total: 0, providers: {} };
      let cursor;
      do {
        const page = await b.call("thread/list", {
          ...filters,
          limit: 100,
          cursor,
        });
        for (const thread of page.data) {
          summary.total++;
          summary.providers[thread.modelProvider] =
            (summary.providers[thread.modelProvider] ?? 0) + 1;
        }
        cursor = page.nextCursor;
      } while (cursor);
      report[label] = summary;
    }
  } else {
    const start = await create(
      a,
      mode === "approval"
        ? { approvalPolicy: "on-request", approvalsReviewer: "user" }
        : {},
    );
    const id = start.thread.id;
    report.threadId = id;
    if (mode === "errors") {
      const capture = async (method, params) => {
        try {
          return { result: await a.call(method, params) };
        } catch (error) {
          return { code: error.code, message: error.message };
        }
      };
      const unknown = randomUUID();
      report.unknownRead = await capture("thread/read", {
        threadId: unknown,
        includeTurns: false,
      });
      report.unknownFullRead = await capture("thread/read", {
        threadId: unknown,
        includeTurns: true,
      });
      const started = await a.call("turn/start", {
        threadId: id,
        input: text(
          "Protocol probe: run exactly one harmless shell command sleep 5, then reply OK. Do not use skills or subagents.",
        ),
      });
      await waitFor(() =>
        a
          .eventsFor(id)
          .some(
            (event) =>
              event.method === "thread/status/changed" &&
              event.params.status.type === "active",
          ),
      );
      report.wrongExpected = await capture("turn/steer", {
        threadId: id,
        expectedTurnId: randomUUID(),
        input: text("Do not execute; protocol precondition probe"),
        clientUserMessageId: randomUUID(),
      });
      report.interrupt = await capture("turn/interrupt", {
        threadId: id,
        turnId: started.turn.id,
      });
      await waitFor(() =>
        a.eventsFor(id).some((event) => event.method === "turn/completed"),
      );
      report.endedSteer = await capture("turn/steer", {
        threadId: id,
        expectedTurnId: started.turn.id,
        input: text("Do not execute; no active turn probe"),
        clientUserMessageId: randomUUID(),
      });
      await archive(a, id);
      const archivedRead = await capture("thread/read", {
        threadId: id,
        includeTurns: false,
      });
      report.archivedRead = archivedRead.result
        ? { exists: true }
        : archivedRead;
      const archivedFullRead = await capture("thread/read", {
        threadId: id,
        includeTurns: true,
      });
      report.archivedFullRead = archivedFullRead.result
        ? { exists: true }
        : archivedFullRead;
    } else if (mode === "lifecycle") {
      report.emptyThreadListed = (await list(b, false)).data.some(
        (thread) => thread.id === id,
      );
      const before = await history(a, id);
      await b.call("thread/resume", { threadId: id, excludeTurns: true });
      report.resumePreservesHistory =
        JSON.stringify(before) === JSON.stringify(await history(a, id));
      report.recency = { initial: start.thread.recencyAt };
      await sleep(1100);
      await a.call("thread/name/set", {
        threadId: id,
        name: `${owned.get(id).name}-renamed`,
      });
      report.recency.rename = (
        await a.call("thread/read", { threadId: id })
      ).thread.recencyAt;
      await archive(a, id);
      report.recency.archive = (await list(b, true)).data.find(
        (thread) => thread.id === id,
      )?.recencyAt;
      try {
        await a.call("thread/resume", { threadId: id, excludeTurns: true });
        report.archivedResume = "accepted";
      } catch (error) {
        report.archivedResume = { code: error.code, rejected: true };
      }
      try {
        await a.call("thread/name/set", {
          threadId: id,
          name: owned.get(id).name,
        });
        report.archivedRename = "accepted";
      } catch (error) {
        report.archivedRename = { code: error.code, rejected: true };
      }
      await unarchive(a, id);
      report.recency.unarchive = (
        await a.call("thread/read", { threadId: id })
      ).thread.recencyAt;
      report.observedMethods = [
        ...new Set(b.eventsFor(id).map((event) => event.method)),
      ];
    } else if (mode === "settings") {
      await a.call("thread/settings/update", { threadId: id, effort: "low" });
      report.updatedEffort = (
        await a.call("thread/read", { threadId: id })
      ).thread.reasoningEffort;
      await a.call("thread/settings/update", {
        threadId: id,
        effort: start.reasoningEffort,
      });
      report.restoredEffort = (
        await a.call("thread/read", { threadId: id })
      ).thread.reasoningEffort;
    } else if (mode === "naming") {
      const name = owned.get(id).name;
      await a.call("turn/start", {
        threadId: id,
        input: text(
          "Protocol naming test. Do not use tools, skills or subagents. Reply only OK.",
        ),
      });
      try {
        await waitFor(
          () =>
            a
              .eventsFor(id)
              .find(
                (e) =>
                  e.method === "thread/name/updated" &&
                  e.params.threadName !== name,
              ),
          60000,
        );
        report.automaticRename = true;
      } catch {
        report.automaticRename = false;
      }
      await a.call("thread/name/set", { threadId: id, name });
      await sleep(35000);
      report.correctiveNameStable35s =
        (await a.call("thread/read", { threadId: id })).thread.name === name;
    } else if (mode === "input") {
      await b.call("thread/resume", { threadId: id, excludeTurns: true });
      const c = await connect("unsubscribed");
      const original = randomUUID();
      const turn = await a.call("turn/start", {
        threadId: id,
        clientUserMessageId: original,
        input: text(
          "Protocol probe. Do not use tools, skills or subagents. Reply only OK.",
        ),
      });
      report.startRecordedImmediately = ids(await history(b, id)).includes(
        original,
      );
      const steer = randomUUID();
      try {
        await a.call("turn/steer", {
          threadId: id,
          expectedTurnId: turn.turn.id,
          clientUserMessageId: steer,
          input: text("Keep the answer OK."),
        });
        report.steerAccepted = true;
        report.steerRecordedImmediately = ids(await history(b, id)).includes(
          steer,
        );
      } catch (error) {
        report.steerAccepted = false;
        report.steerErrorCode = error.code;
      }
      const queued = randomUUID();
      await a.call("thread/queue/add", {
        threadId: id,
        clientUserMessageId: queued,
        input: text("Do not use tools. Reply only QUEUED_OK."),
      });
      report.queueRecordedImmediately = (
        await a.call("thread/queue/list", { threadId: id })
      ).data.some((item) => item.clientUserMessageId === queued);
      await waitFor(async () => ids(await history(b, id)).includes(queued));
      await waitFor(
        async () =>
          (await a.call("thread/read", { threadId: id })).thread.status.type ===
          "idle",
      );
      const final = await history(a, id);
      report.echo = {
        start: ids(final).includes(original),
        steer: ids(final).includes(steer),
        queue: ids(final).includes(queued),
      };
      report.phases = [
        ...new Set(
          final.data.flatMap((turn) =>
            turn.items
              .filter((item) => item.type === "agentMessage")
              .map((item) => item.phase),
          ),
        ),
      ];
      report.unsubscribedMethods = [
        ...new Set(c.eventsFor(id).map((event) => event.method)),
      ];
      await a.call("thread/unsubscribe", { threadId: id });
      await b.call("thread/unsubscribe", { threadId: id });
      await sleep(2000);
      report.loadedTwoSecondsAfterUnsubscribe = (
        await c.call("thread/loaded/list")
      ).data.includes(id);
    } else if (mode === "approval") {
      await b.call("thread/resume", { threadId: id, excludeTurns: true });
      await a.call("turn/start", {
        threadId: id,
        input: text(
          'Protocol probe: call exec_command exactly once with cmd="printf CTC_APPROVAL_PROBE", sandbox_permissions="require_escalated", justification="Allow this harmless approval probe?". Do not use other tools, skills or subagents. Report the result briefly.',
        ),
      });
      const request = await waitFor(() =>
        a
          .eventsFor(id)
          .find((e) => e.method === "item/commandExecution/requestApproval"),
      );
      const c = await connect("resumed");
      await c.call("thread/resume", { threadId: id, excludeTurns: true });
      const replay = await waitFor(() =>
        c.eventsFor(id).find((e) => e.method === request.method),
      );
      report.replayedSameRequestId = replay.id === request.id;
      b.answer(request.id, { decision: "decline" });
      await waitFor(() =>
        a.eventsFor(id).find((e) => e.method === "serverRequest/resolved"),
      );
      await sleep(100);
      report.resolvedClients = [a, b, c].map((client) =>
        client
          .eventsFor(id)
          .some(
            (e) =>
              e.method === "serverRequest/resolved" &&
              e.params.requestId === request.id,
          ),
      );
      await waitFor(() =>
        a.eventsFor(id).find((e) => e.method === "turn/completed"),
      );
    }
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  const cleanup = clients.find(
    (client) => client.ws?.readyState === WebSocket.OPEN,
  );
  for (const [id, state] of owned) {
    if (!cleanup) {
      console.error(`Cleanup requires manual archive of probe thread ${id}`);
      process.exitCode = 1;
      continue;
    }
    try {
      if (state.archived) await unarchive(cleanup, id);
      await cleanup.call("thread/name/set", { threadId: id, name: state.name });
      await archive(cleanup, id);
    } catch {
      console.error(`Cleanup requires manual archive of probe thread ${id}`);
      process.exitCode = 1;
    }
  }
  for (const client of clients) client.ws?.close();
  await rm(cwd, { recursive: true, force: true });
}
