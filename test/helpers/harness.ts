import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { CodexClient } from "../../src/codex/client.js";
import { loadConfig } from "../../src/config/index.js";
import { Store } from "../../src/store/index.js";
import { BotApi } from "../../src/telegram/api.js";
import { SendQueue } from "../../src/telegram/queue.js";
import { Sender } from "../../src/telegram/sender.js";
export async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "ctc-harness-"));
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const threads = new Map<string, Record<string, unknown>>();
  const archived = new Set<string>();
  const botCalls: { method: string; params: Record<string, unknown> }[] = [];
  let sequence = 100;
  let now = 1000000;
  let failPage = false;
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  let handler:
    | ((
        method: string,
        params: Record<string, unknown>,
      ) => unknown | Promise<unknown>)
    | undefined;
  const notify = (method: string, params: unknown) => {
    for (const peer of ws.clients)
      peer.send(JSON.stringify({ method, params }));
  };
  const addThread = (id: string, extra: Record<string, unknown> = {}) => {
    const thread = {
      id,
      name: `thread ${id}`,
      preview: "opener",
      cwd: dir,
      source: "appServer",
      parentThreadId: null,
      ephemeral: false,
      createdAt: 1,
      recencyAt: 100,
      status: { type: "idle" },
      turns: [],
      ...extra,
    };
    threads.set(id, thread);
    return thread;
  };
  ws.on("connection", (peer) =>
    peer.on("message", async (raw) => {
      const f = JSON.parse(String(raw));
      if (!f.id || !f.method) return;
      calls.push({ method: f.method, params: f.params });
      try {
        let result = await handler?.(f.method, f.params);
        if (result === undefined)
          switch (f.method) {
            case "initialize":
              result = {
                userAgent: "test/0.164.0",
                codexHome: dir,
                platformFamily: "unix",
                platformOs: "linux",
              };
              break;
            case "thread/list":
              if (failPage) throw Error("injected page failure");
              result = {
                data: [...threads.values()].filter(
                  (t) => archived.has(String(t.id)) === !!f.params.archived,
                ),
                nextCursor: null,
              };
              break;
            case "thread/loaded/list":
              result = { data: [...threads.keys()] };
              break;
            case "thread/start": {
              const thread = addThread(`t${++sequence}`, {
                cwd: f.params.cwd,
                name: null,
              });
              notify("thread/started", { thread });
              result = { thread };
              break;
            }
            case "thread/read":
            case "thread/resume": {
              const thread = threads.get(f.params.threadId);
              if (!thread)
                throw Error(`thread not loaded: ${f.params.threadId}`);
              result = { thread };
              break;
            }
            case "thread/turns/list":
              result = {
                data: threads.get(f.params.threadId)?.turns ?? [],
                nextCursor: null,
              };
              break;
            case "thread/items/list":
              result = { data: [], nextCursor: null };
              break;
            case "thread/archive":
              archived.add(f.params.threadId);
              result = {};
              break;
            case "thread/unarchive":
              archived.delete(f.params.threadId);
              result = {};
              break;
            case "thread/name/set": {
              const t = threads.get(f.params.threadId);
              if (t) t.name = f.params.name;
              result = {};
              break;
            }
            case "skills/list":
              result = { data: [{ cwd: dir, skills: [], errors: [] }] };
              break;
            case "turn/start":
              result = {
                turn: {
                  id: `turn${++sequence}`,
                  items: [],
                  status: "inProgress",
                },
              };
              break;
            case "turn/steer":
              result = { turnId: f.params.expectedTurnId };
              break;
            default:
              result = {};
          }
        peer.send(JSON.stringify({ id: f.id, result }));
      } catch (error) {
        peer.send(
          JSON.stringify({
            id: f.id,
            error: {
              code: -32600,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    }),
  );
  await new Promise<void>((r) => http.listen(join(dir, "daemon.sock"), r));
  let botHandler:
    | ((
        method: string,
        params: Record<string, unknown>,
      ) => unknown | Promise<unknown>)
    | undefined;
  const budgets = {
    sends: [] as number[],
    edits: [] as number[],
    presence: [] as number[],
  };
  const bot = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const params = req.headers["content-type"]?.includes("json")
      ? JSON.parse(body)
      : { body };
    const method = req.url?.split("/").at(-1) ?? "";
    botCalls.push({ method, params });
    try {
      let result = await botHandler?.(method, params);
      if (result === undefined) {
        const bucket =
          /^(sendMessage|sendPhoto|sendDocument|forwardMessages|createForumTopic)$/.test(
            method,
          )
            ? "sends"
            : /^(sendChatAction|setMessageReaction)$/.test(method)
              ? "presence"
              : "edits";
        budgets[bucket] = budgets[bucket].filter((x) => now - x < 60000);
        const limit = bucket === "sends" ? 20 : 60;
        if (budgets[bucket].length >= limit) {
          res.end(
            JSON.stringify({
              ok: false,
              error_code: 429,
              parameters: { retry_after: 4 },
              description: "budget",
            }),
          );
          return;
        }
        budgets[bucket].push(now);
        result =
          method === "createForumTopic"
            ? { message_thread_id: ++sequence }
            : method === "forwardMessages"
              ? [{ message_id: ++sequence }]
              : { message_id: ++sequence };
      }
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      res.end(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: String(error),
        }),
      );
    }
  });
  await new Promise<void>((r) => bot.listen(0, "127.0.0.1", r));
  const address = bot.address();
  if (!address || typeof address === "string") throw Error("bind failed");
  const config = loadConfig(
    `[telegram]\ntoken_env="TOKEN"\nchat_id=-100\nallowed_user_ids=[7,8]\n[codex]\ndefault_cwd="${dir}"\n[sync]\nbackfill="all"\n[state]\ndir="${dir}"`,
    { TOKEN: "fake" },
  );
  const store = new Store(join(dir, "state.db"));
  const client = new CodexClient(join(dir, "daemon.sock"));
  await client.connect();
  const api = new BotApi("fake", -100, `http://127.0.0.1:${address.port}`);
  const queue = new SendQueue(
    { sends: 18, edits: 60, presence: 60 },
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  const sender = new Sender(store, api, queue);
  return {
    dir,
    config,
    store,
    client,
    api,
    sender,
    queue,
    calls,
    botCalls,
    threads,
    archived,
    addThread,
    notify,
    setHandler: (h: typeof handler) => {
      handler = h;
    },
    setBotHandler: (h: typeof botHandler) => {
      botHandler = h;
    },
    failPage: (v: boolean) => {
      failPage = v;
    },
    disconnect: () => {
      for (const peer of ws.clients) peer.terminate();
    },
    close: async () => {
      client.close();
      for (const p of ws.clients) p.terminate();
      await Promise.all([
        new Promise<void>((r) => http.close(() => r())),
        new Promise<void>((r) => bot.close(() => r())),
      ]);
      store.close();
      await rm(dir, { recursive: true });
    },
  };
}
