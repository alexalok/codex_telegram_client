import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

const sock = join(
  homedir(),
  ".codex/app-server-control/app-server-control.sock",
);
const [action, threadArg, ...rest] = process.argv.slice(2);
const ws = new WebSocket("ws+unix://" + sock + ":/");
let next = 0;
const pending = new Map();
const events = [];
ws.on("message", (raw) => {
  const f = JSON.parse(String(raw));
  if (f.method) {
    events.push(f);
    return;
  }
  const p = pending.get(f.id);
  if (!p) return;
  pending.delete(f.id);
  f.error ? p.reject(Error(f.error.message)) : p.resolve(f.result);
});
const call = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
await new Promise((r, j) => {
  ws.once("open", r);
  ws.once("error", j);
});
await call("initialize", {
  clientInfo: { name: "ctc_trial_app", title: "Trial app", version: "1" },
  capabilities: { experimentalApi: true },
});
ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
if (action === "start") {
  const s = await call("thread/start", {
    cwd: "/tmp/ctc-trial/work",
    approvalPolicy: "never",
    sandbox: "workspace-write",
  });
  const id = s.thread.id;
  console.log("thread", id);
  await call("turn/start", {
    threadId: id,
    input: [
      { type: "text", text: rest.join(" ") || threadArg, text_elements: [] },
    ],
  });
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (
      events.some(
        (e) => e.method === "turn/completed" && e.params?.threadId === id,
      )
    )
      break;
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(
    "completed",
    events.some((e) => e.method === "turn/completed"),
  );
} else if (action === "archive") {
  await call("thread/archive", { threadId: threadArg });
  console.log("archived");
} else if (action === "unarchive") {
  await call("thread/unarchive", { threadId: threadArg });
  console.log("unarchived");
} else if (action === "rename") {
  await call("thread/name/set", { threadId: threadArg, name: rest.join(" ") });
  console.log("renamed");
} else if (action === "turn") {
  await call("turn/start", {
    threadId: threadArg,
    input: [{ type: "text", text: rest.join(" "), text_elements: [] }],
  });
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (
      events.some(
        (e) =>
          e.method === "turn/completed" && e.params?.threadId === threadArg,
      )
    )
      break;
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log("turn done");
} else if (action === "read") {
  console.log(
    JSON.stringify(await call("thread/read", { threadId: threadArg })),
  );
}
ws.close();
