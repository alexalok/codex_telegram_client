import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { ClientRuntime } from "../src/runtime.js";
import { BotError } from "../src/telegram/api.js";
import { Poller } from "../src/telegram/poller.js";
import { harness } from "./helpers/harness.js";

test("S22_journaled_album_survives_restart_while_new_downtime_message_is_skipped", async () => {
  const h = await harness();
  try {
    const make = (id: number, extra: Record<string, unknown> = {}) => ({
      update_id: id,
      message: {
        message_id: id,
        is_topic_message: true,
        message_thread_id: 40,
        date: 1,
        chat: { id: -100 },
        from: { id: 7 },
        ...extra,
      },
    });
    h.store.journal([
      make(1, { media_group_id: "album", photo: [{ file_id: "p1" }] }),
      make(2, { media_group_id: "album", photo: [{ file_id: "p2" }] }),
    ]);
    const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    h.api.download = async () => new Uint8Array([1]);
    const poller = new Poller(h.store, h.api, [7], 42);
    poller.onUpdate = (u) => app.update(u);
    let drained = false;
    h.setBotHandler((method) => {
      if (method !== "getUpdates") return;
      if (drained) return [];
      drained = true;
      return [
        make(1, { media_group_id: "album", photo: [{ file_id: "p1" }] }),
        make(2, { media_group_id: "album", photo: [{ file_id: "p2" }] }),
        make(3, { text: "during outage" }),
      ];
    });
    await poller.drainStartup();
    assert.equal(poller.skipped.get(40)?.count, 1);
    assert.equal(
      JSON.parse(h.store.getState("downtime_counts") ?? "[]")[0][1].count,
      1,
    );
    assert.equal(
      h.store.get("SELECT state FROM updates WHERE update_id=1")?.state,
      "new",
    );
    assert.equal(
      h.store.get("SELECT state FROM updates WHERE update_id=2")?.state,
      "new",
    );
    await poller.process();
    assert.equal(h.store.all("SELECT * FROM inputs").length, 1);
    assert.equal(h.store.all("SELECT * FROM input_updates").length, 2);
    assert.equal(
      h.store.get("SELECT state FROM updates WHERE update_id=3")?.state,
      "skipped",
    );
    const payload = h.calls.find((c) => c.method === "turn/start")?.params
      .input as unknown[];
    assert.equal(payload.length, 2);
    await app.stop();
  } finally {
    await h.close();
  }
});
test("S7_restart_reuses_topic_send_attempt_and_persisted_opener_exactly_once", async () => {
  const h = await harness();
  try {
    const update = {
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: -100 },
        from: { id: 7 },
        text: "opener",
      },
    };
    h.store.journal([update]);
    const first = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    const original = h.sender.send.bind(h.sender);
    let crash = true;
    h.sender.send = async (...args: Parameters<typeof original>) => {
      if (args[0] === "topic_create" && crash) {
        crash = false;
        const row = h.store.sendIntent(args[0], args[1], args[2], args[3]);
        h.store.beginSend(row.id);
        await h.api.call("createForumTopic", { name: "unknown response" });
        throw Error("injected process death");
      }
      return original(...args);
    };
    await assert.rejects(first.update(update), /injected/);
    await first.stop();
    await h.client.connect();
    const second = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    await second.inputs.recoverCreations();
    await second.update(update);
    assert.equal(
      h.botCalls.filter((c) => c.method === "createForumTopic").length,
      2,
    );
    assert.equal(h.calls.filter((c) => c.method === "turn/start").length, 1);
    assert.equal(
      h.store.get("SELECT attempts FROM sends WHERE owner_kind='topic_create'")
        ?.attempts,
      2,
    );
    assert.equal(
      h.store.get("SELECT opener_deleted FROM topics")?.opener_deleted,
      1,
    );
    await second.stop();
  } finally {
    await h.close();
  }
});
test("startup_drain_applies_service_intents_before_output_and_shutdown_stops_polling", async () => {
  const h = await harness();
  try {
    let polls = 0;
    h.setBotHandler((method) => {
      if (method === "getUpdates") return [];
      if (method === "setMyCommands") return true;
    });
    const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    const original = h.api.call.bind(h.api);
    h.api.call = async (...args: Parameters<typeof original>) => {
      if (args[0] === "getUpdates") polls++;
      return original(...args);
    };
    await app.start();
    await new Promise((r) => setTimeout(r, 20));
    await app.stop();
    const ended = polls;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(polls, ended);
  } finally {
    await h.close();
  }
});

test("shutdown_closes_daemon_without_starting_reconnect", async () => {
  const h = await harness();
  try {
    h.setBotHandler((method) => {
      if (method === "getUpdates") return [];
      if (method === "setMyCommands") return true;
    });
    let reconnects = 0;
    h.client.reconnect = async () => {
      reconnects++;
    };
    const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    await app.start();
    await app.stop();
    assert.equal(h.client.connected, false);
    assert.equal(reconnects, 0);
  } finally {
    await h.close();
  }
});

test("startup_order_drains_creates_recovers_releases_then_scans_and_starts_one_poller", async () => {
  const h = await harness();
  try {
    h.client.close();
    h.addThread("a", {
      turns: [
        {
          id: "recover-turn",
          rootTurnId: null,
          status: "completed",
          error: null,
          startedAt: 99,
          completedAt: 100,
          durationMs: 1000,
          itemsView: "full",
          items: [
            {
              type: "userMessage",
              id: "u",
              clientId: "recover-client",
              content: [
                { type: "text", text: "recover input", text_elements: [] },
              ],
            },
            {
              type: "agentMessage",
              id: "answer",
              text: "Recovered answer",
              phase: null,
              memoryCitation: null,
              delivery: null,
              questions: null,
            },
          ],
        },
      ],
    });
    h.addThread("loaded-only");
    const app = new ClientRuntime(
      h.store,
      h.client,
      h.sender,
      h.config,
      42,
      `${h.dir}/custom-config`,
    );
    assert.equal(app.files.configPath, `${h.dir}/custom-config`);
    const topic = app.sync.insertTelegram(40, "a");
    const loadedTopic = app.sync.insertTelegram(41, "loaded-only");
    h.store.run(
      "UPDATE topics SET thread_id='a',create_state='ready' WHERE id=?",
      topic.id,
    );
    h.store.run(
      "UPDATE topics SET thread_id='loaded-only',create_state='ready' WHERE id=?",
      loadedTopic.id,
    );
    h.store.run(
      "INSERT INTO inputs(topic_id,user_id,client_user_message_id,state,created_at) VALUES(?,7,'recover-client','in_flight',99000)",
      topic.id,
    );
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,started_at,completed_at,status,finalize_pending) VALUES('recover-turn','a','telegram',99000,100000,'completed',1)",
    );
    h.store.run(
      "INSERT INTO rendered_items(item_id,thread_id,turn_id) VALUES('answer','a','recover-turn')",
    );
    const photo = `${h.dir}/recover.png`;
    await writeFile(photo, "png");
    h.store.run(
      "INSERT INTO output_media(item_id,path,kind,state) VALUES('answer',?,'image','pending')",
      photo,
    );
    h.store.sendIntent("notice", "recover-notice", 0, topic.id, {
      method: "sendMessage",
      params: { text: "Recovered notice", message_thread_id: 40 },
    });
    const stages: string[] = [];
    let polled!: () => void;
    const firstPoll = new Promise<void>((resolve) => {
      polled = resolve;
    });
    const connect = h.client.connect.bind(h.client);
    h.client.connect = async () => {
      stages.push("connect");
      return connect();
    };
    const stale = app.requests.stale.bind(app.requests);
    app.requests.stale = async (ui = true) => {
      stages.push(ui ? "stale-ui" : "stale-db");
      return stale(ui);
    };
    h.setBotHandler((method, params) => {
      if (method === "getUpdates") {
        stages.push(params.timeout === 0 ? "drain" : "poll");
        if (params.timeout !== 0) polled();
        return [];
      }
      if (method === "setMyCommands") return true;
    });
    const creates = app.inputs.recoverCreations.bind(app.inputs);
    app.inputs.recoverCreations = async () => {
      stages.push("creations");
      return creates();
    };
    const uncertain = app.inputs.recoverUncertain.bind(app.inputs);
    app.inputs.recoverUncertain = async () => {
      stages.push("inputs");
      return uncertain();
    };
    const sends = h.sender.recoverSmall.bind(h.sender);
    h.sender.recoverSmall = async () => {
      stages.push("sends");
      return sends();
    };
    const outputs = app.outputs.recover.bind(app.outputs);
    app.outputs.recover = async () => {
      stages.push("outputs");
      h.store.run(
        "INSERT INTO server_requests(thread_id,turn_id,rpc_id,method,params,state,created_at) VALUES('a','recover-turn','99','item/commandExecution/requestApproval','{}','open',0)",
      );
      await app.notification({
        method: "serverRequest/resolved",
        params: { threadId: "a", requestId: 99 },
      });
      assert.ok(!stages.includes("released"));
      await outputs();
      stages.push("recovered");
    };
    const resolved = app.requests.resolved.bind(app.requests);
    app.requests.resolved = (id) => {
      stages.push("released");
      return resolved(id);
    };
    const reconcile = app.sync.reconcile.bind(app.sync);
    app.sync.reconcile = async (complete) => {
      assert.equal(complete, true);
      stages.push("scan");
      return reconcile(complete);
    };
    h.setHandler((method, params) => {
      if (method === "thread/loaded/list") stages.push("loaded");
      if (method === "thread/resume" && params.threadId === "loaded-only")
        stages.push("resume-loaded");
    });
    await app.start();
    await firstPoll;
    await app.stop();
    const expected = [
      "stale-db",
      "connect",
      "drain",
      "stale-ui",
      "creations",
      "inputs",
      "sends",
      "outputs",
      "recovered",
      "released",
      "scan",
      "loaded",
      "resume-loaded",
      "poll",
    ];
    assert.equal(
      h.store.get(
        "SELECT state FROM inputs WHERE client_user_message_id='recover-client'",
      )?.state,
      "sent",
    );
    assert.equal(
      h.store.get("SELECT state FROM sends WHERE owner_id='recover-notice'")
        ?.state,
      "done",
    );
    assert.equal(
      h.store.get("SELECT state FROM output_media WHERE item_id='answer'")
        ?.state,
      "done",
    );
    assert.ok(
      h.store.get(
        "SELECT finalized_at FROM rendered_items WHERE item_id='answer'",
      )?.finalized_at,
    );
    assert.equal(
      h.store.get(
        "SELECT finalize_pending FROM turns WHERE turn_id='recover-turn'",
      )?.finalize_pending,
      0,
    );
    assert.equal(
      h.store.get("SELECT state FROM server_requests WHERE rpc_id='99'")?.state,
      "resolved",
    );
    assert.ok(h.botCalls.some((c) => c.params.text === "Recovered answer"));
    for (let i = 1; i < expected.length; i++) {
      const previous = expected[i - 1] as string;
      const current = expected[i] as string;
      assert.ok(
        stages.indexOf(current) > stages.indexOf(previous),
        `${previous} before ${current}: ${stages.join(",")}`,
      );
    }
  } finally {
    await h.close();
  }
});

test("review4_General_reply_with_thread_id_creates_real_topic_and_not_phantom", async () => {
  const h = await harness();
  try {
    const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    const update = {
      update_id: 100,
      message: {
        message_id: 100,
        message_thread_id: 555,
        date: 1,
        chat: { id: -100 },
        from: { id: 7 },
        text: "General reply",
        reply_to_message: { message_id: 555, text: "older" },
      },
    };
    h.store.journal([update]);
    await app.update(update);
    assert.equal(app.sync.byTelegram(555), undefined);
    assert.equal(
      h.botCalls.filter((c) => c.method === "createForumTopic").length,
      1,
    );
    assert.equal(
      h.botCalls.filter((c) => c.method === "forwardMessages").length,
      1,
    );
    await app.command({ ...update.message, text: "/status" }, 101);
    assert.equal(h.botCalls.at(-1)?.params.message_thread_id, undefined);
    await app.stop();
  } finally {
    await h.close();
  }
});

test("review4_disconnect_during_startup_or_reconnect_recovery_reconnects_without_overlap", async () => {
  for (const duringStartup of [true, false]) {
    const h = await harness();
    const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
    try {
      h.setBotHandler((method) => {
        if (method === "getUpdates") return [];
        if (method === "setMyCommands") return true;
      });
      let recoveries = 0;
      let active = 0;
      let maximum = 0;
      let restored!: () => void;
      const done = new Promise<void>((r) => {
        restored = r;
      });
      const target = duringStartup ? 1 : 2;
      app.outputs.recover = async () => {
        active++;
        maximum = Math.max(maximum, active);
        try {
          recoveries++;
          if (recoveries === target) {
            const lost = new Promise<void>((resolve) =>
              h.client.once("disconnected", resolve),
            );
            h.disconnect();
            await lost;
            throw Error("injected recovery disconnect");
          }
          if (recoveries === target + 1) restored();
        } finally {
          active--;
        }
      };
      await app.start();
      if (!duringStartup) h.disconnect();
      await Promise.race([
        done,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(Error("reconnect did not recover")),
            2000,
          );
          timer.unref();
        }),
      ]);
      assert.equal(h.client.connected, true);
      assert.equal(maximum, 1);
      assert.equal(recoveries, target + 1);
    } finally {
      await app.stop();
      await h.close();
    }
  }
});

test("review4_buffer_replay_enqueues_thread_events_and_requests_before_live_arrivals", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.addThread("a");
    const topic = app.sync.insertTelegram(40, "a");
    h.store.run(
      "UPDATE topics SET thread_id='a',create_state='ready' WHERE id=?",
      topic.id,
    );
    h.setBotHandler((method) => {
      if (method === "getUpdates") return [];
      if (method === "setMyCommands") return true;
    });
    const names: string[] = [];
    const requests: number[] = [];
    const event = (name: string) => ({
      method: "thread/name/updated" as const,
      params: { threadId: "a", threadName: name },
    });
    const request = (id: number) =>
      ({
        id,
        method: "item/commandExecution/requestApproval" as const,
        params: {
          threadId: "a",
          turnId: "t",
          itemId: `i${id}`,
          command: "echo",
        },
      }) as import("../src/codex/generated/ServerRequest.js").ServerRequest;
    const sync = app.sync.daemon.bind(app.sync);
    let live: Promise<void> | undefined;
    app.sync.daemon = async (notification) => {
      if (notification.method === "thread/name/updated") {
        names.push(notification.params.threadName ?? "");
        if (notification.params.threadName === "1")
          live = app.notification(event("3"));
        return;
      }
      return sync(notification);
    };
    app.requests.handle = async (req) => {
      requests.push(Number(req.id));
      if (req.id === 1) h.client.emit("request", request(3));
    };
    app.outputs.recover = async () => {
      await app.notification(event("1"));
      await app.notification(event("2"));
      h.client.emit("request", request(1));
      h.client.emit("request", request(2));
    };
    await app.start();
    await live;
    await app.stop();
    assert.deepEqual(names, ["1", "2", "3"]);
    assert.deepEqual(requests, [1, 2, 3]);
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_stop_uses_active_turn_and_status_survives_missing_rate_limits", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.addThread("a");
    const topic = app.sync.insertTelegram(40, "a");
    h.store.run(
      "UPDATE topics SET thread_id='a',create_state='ready' WHERE id=?",
      topic.id,
    );
    h.store.run(
      "INSERT INTO turns(turn_id,thread_id,started_by,started_at) VALUES('stale','a','telegram',0)",
    );
    const message = {
      message_id: 1,
      message_thread_id: 40,
      is_topic_message: true,
      date: 1,
      chat: { id: -100 },
      from: { id: 7 },
      text: "/stop",
    };
    app.sync.activeTurns.set("a", "actual");
    await app.command(message, 1);
    assert.equal(
      h.calls.findLast((c) => c.method === "turn/interrupt")?.params.turnId,
      "actual",
    );
    app.sync.activeTurns.clear();
    h.setHandler((method) => {
      if (method === "thread/turns/list")
        return {
          data: [{ id: "fallback", status: "inProgress" }],
          nextCursor: null,
        };
      if (method === "account/rateLimits/read")
        throw Error("API key unsupported");
    });
    await app.command({ ...message, message_id: 2 }, 2);
    assert.equal(
      h.calls.findLast((c) => c.method === "turn/interrupt")?.params.turnId,
      "fallback",
    );
    await app.command({ ...message, message_id: 3, text: "/status" }, 3);
    assert.match(
      String(h.botCalls.at(-1)?.params.text),
      /Rate limits unavailable/,
    );
    assert.match(String(h.botCalls.at(-1)?.params.text), /cwd:/);
    assert.equal(
      app.report(),
      "Failed sends: none\nOpen requests: none\nOrphaned topics: none\nCreating topics: none",
    );
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_settings_page_models_use_supported_efforts_expire_mismatches_and_prune", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.addThread("a", { model: "second" });
    const topic = app.sync.insertTelegram(40, "a");
    h.store.run(
      "UPDATE topics SET thread_id='a',create_state='ready' WHERE id=?",
      topic.id,
    );
    h.setHandler((method, p) => {
      if (method === "model/list")
        return p.cursor
          ? {
              data: [
                {
                  model: "second",
                  supportedReasoningEfforts: [
                    { reasoningEffort: "low" },
                    { reasoningEffort: "high" },
                  ],
                },
              ],
              nextCursor: null,
            }
          : { data: [{ model: "first" }], nextCursor: "page2" };
    });
    const message = {
      message_id: 1,
      message_thread_id: 40,
      is_topic_message: true,
      date: 1,
      chat: { id: -100 },
      from: { id: 7 },
      text: "/model",
    };
    await app.command(message, 1);
    assert.deepEqual(
      JSON.parse(h.store.getState("settings:1") ?? "{}").choices,
      ["first", "second"],
    );
    await app.command({ ...message, message_id: 2, text: "/effort" }, 2);
    assert.deepEqual(
      JSON.parse(h.store.getState("settings:2") ?? "{}").choices,
      ["low", "high"],
    );
    await app.update({
      update_id: 3,
      callback_query: {
        id: "bad",
        from: { id: 7 },
        message: { ...message, message_thread_id: 99 },
        data: "s:2:0",
      },
    });
    assert.equal(h.botCalls.at(-1)?.params.text, "expired");
    await app.update({
      update_id: 4,
      callback_query: { id: "good", from: { id: 7 }, message, data: "s:2:1" },
    });
    assert.equal(
      h.calls.findLast((c) => c.method === "thread/settings/update")?.params
        .effort,
      "high",
    );
    h.store.setState("settings:old", JSON.stringify({ createdAt: 1 }));
    h.store.prune();
    assert.equal(h.store.getState("settings:old"), undefined);
    assert.ok(h.store.getState("settings:2"));
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_first_item_receipt_only_and_resolved_request_restores_running_icon", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.config.telegram.reactions = true;
    h.addThread("a");
    const topic = app.sync.insertTelegram(40, "a");
    h.store.run(
      "UPDATE topics SET thread_id='a',create_state='ready' WHERE id=?",
      topic.id,
    );
    h.store.run(
      "INSERT INTO inputs(id,topic_id,user_id,client_user_message_id,state,turn_id,created_at) VALUES(1,?,7,'c','sent','t',0)",
      topic.id,
    );
    h.store.run("INSERT INTO input_updates VALUES(1,1,50)");
    app.sync.activeTurns.set("a", "t");
    for (const id of ["i1", "i2"])
      await app.notification({
        method: "item/started",
        params: {
          threadId: "a",
          turnId: "t",
          item: { type: "userMessage", id, clientId: "c", content: [] },
        },
      });
    assert.equal(
      h.botCalls.filter((c) => c.method === "setMessageReaction").length,
      1,
    );
    const icons: string[] = [];
    app.sync.icon = async (_id, state) => {
      icons.push(state);
    };
    await app.notification({
      method: "serverRequest/resolved",
      params: { threadId: "a", requestId: 55 },
    });
    assert.deepEqual(icons, ["running"]);
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_presence_excludes_archived_or_ancient_turns_and_icons_are_spaced", async (t) => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.config.telegram.typing = true;
    const topicIds: number[] = [];
    for (const [id, archived, started] of [
      ["recent", 0, Date.now()],
      ["archived", 1, Date.now()],
      ["old", 0, Date.now() - 3600001],
    ] as const) {
      h.addThread(id);
      const topic = app.sync.insertTelegram(40 + topicIds.length, id);
      topicIds.push(topic.id);
      h.store.run(
        "UPDATE topics SET thread_id=?,create_state='ready',codex_archived=? WHERE id=?",
        id,
        archived,
        topic.id,
      );
      h.store.run(
        "INSERT INTO turns(turn_id,thread_id,started_by,started_at) VALUES(?,?,'external',?)",
        `t-${id}`,
        id,
        started,
      );
    }
    await app.presence();
    await h.sender.queue.add({
      lane: 4,
      bucket: "presence",
      run: async () => {},
    });
    assert.deepEqual(
      h.botCalls
        .filter((c) => c.method === "sendChatAction")
        .map((c) => c.params.message_thread_id),
      [40],
    );
    h.config.telegram.icons.waiting = "waiting";
    h.config.telegram.icons.running = "running";
    const seen: { time: number; icon: unknown }[] = [];
    h.sender.action = async (method, params) => {
      if (method === "editForumTopic")
        seen.push({ time: Date.now(), icon: params.icon_custom_emoji_id });
    };
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
    const id = topicIds[0] as number;
    await app.sync.icon(id, "waiting");
    await app.sync.icon(id, "running");
    t.mock.timers.tick(4999);
    assert.equal(seen.length, 1);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.deepEqual(seen, [
      { time: 10000, icon: "waiting" },
      { time: 15000, icon: "running" },
    ]);
    t.mock.timers.reset();
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_command_registration_failure_does_not_abort_polling", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    let polled!: () => void;
    const polling = new Promise<void>((r) => {
      polled = r;
    });
    h.setBotHandler((method, params) => {
      if (method === "getUpdates") {
        if (params.timeout !== 0) polled();
        return [];
      }
      if (method === "setMyCommands") throw Error("registration failed");
    });
    await app.start();
    await polling;
    assert.equal(h.client.connected, true);
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_connection_notices_reuse_persisted_outage_identity_after_crash", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.setBotHandler((method) => {
      if (method === "getUpdates") return [];
      if (method === "setMyCommands") return true;
    });
    await app.start();
    h.store.setState("outage_started_at", 1234);
    const prior = h.store.sendIntent("notice", "connection:true:1234", 0, null);
    h.store.beginSend(prior.id);
    h.store.finishSend(prior.id, { message_id: 999 });
    let recovered!: () => void;
    const done = new Promise<void>((r) => {
      recovered = r;
    });
    app.outputs.recover = async () => {
      recovered();
    };
    h.client.reconnect = async (_signal, notice) => {
      await notice(true);
      await h.client.connect();
      await notice(false);
    };
    h.disconnect();
    await done;
    assert.equal(
      h.store.all("SELECT * FROM sends WHERE owner_id='connection:true:1234'")
        .length,
      1,
    );
    assert.equal(
      h.store.get(
        "SELECT attempts FROM sends WHERE owner_id='connection:true:1234'",
      )?.attempts,
      1,
    );
    assert.ok(
      !h.botCalls.some(
        (c) => c.params.text === "Codex has been unavailable for five minutes",
      ),
    );
    assert.ok(
      h.botCalls.some((c) => c.params.text === "Codex connection restored"),
    );
    assert.equal(
      h.store.get(
        "SELECT state FROM sends WHERE owner_id='connection:false:1234'",
      )?.state,
      "done",
    );
  } finally {
    await app.stop();
    await h.close();
  }
});

test("review4_downtime_summary_uses_local_clock_times", async () => {
  const h = await harness();
  const from = Math.floor(new Date(2025, 0, 2, 14, 2).getTime() / 1000);
  const to = from + 18 * 60;
  h.store.setState(
    "downtime_counts",
    JSON.stringify([[0, { count: 2, from, to }]]),
  );
  h.store.setState("downtime_previous_poll", Date.now());
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.setBotHandler((method) => {
      if (method === "getUpdates") return [];
      if (method === "setMyCommands") return true;
    });
    await app.start();
    assert.ok(
      h.botCalls.some((c) =>
        String(c.params.text).includes("between 14:02 and 14:20"),
      ),
    );
  } finally {
    await app.stop();
    await h.close();
  }
});

test("live_typing_answers_and_terminal_status_without_progress_messages", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    h.addThread("a");
    const topic = app.sync.insertTelegram(40, "Topic");
    h.store.run(
      "UPDATE topics SET thread_id='a',create_state='ready' WHERE id=?",
      topic.id,
    );
    for (const status of ["completed", "interrupted", "failed"] as const) {
      const turn = {
        id: status,
        rootTurnId: null,
        itemsView: "full" as const,
        items: [],
        status: "inProgress" as const,
        error: null,
        startedAt: Math.floor(Date.now() / 1000),
        completedAt: null,
        durationMs: null,
      };
      await app.notification({
        method: "turn/started",
        params: { threadId: "a", turn },
      });
      await app.presence();
      await h.sender.queue.add({
        lane: 4,
        bucket: "presence",
        run: async () => {},
      });
      await app.notification({
        method: "item/completed",
        params: {
          threadId: "a",
          turnId: turn.id,
          item: {
            type: "agentMessage",
            id: `comment-${status}`,
            text: "Working commentary",
            phase: "commentary",
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
        },
      });
      await app.notification({
        method: "turn/completed",
        params: {
          threadId: "a",
          turn: {
            ...turn,
            status,
            completedAt: turn.startedAt + 1,
            items:
              status === "completed"
                ? [
                    {
                      type: "agentMessage",
                      id: "answer",
                      text: "Final answer",
                      phase: "final_answer",
                      memoryCitation: null,
                      delivery: null,
                      questions: null,
                    },
                  ]
                : [],
          },
        },
      });
    }
    assert.equal(
      h.botCalls.filter(
        (c) => c.method === "sendChatAction" && c.params.action === "typing",
      ).length,
      3,
    );
    assert.deepEqual(
      h.botCalls
        .filter((c) => c.method === "sendMessage")
        .map((c) => c.params.text),
      ["Final answer", "Turn interrupted.", "Turn failed."],
    );
    assert.equal(
      h.store.all("SELECT * FROM sends WHERE owner_kind='progress'").length,
      0,
    );
    assert.ok(
      !h.botCalls.some(
        (c) => c.method === "editMessageText" || c.method === "deleteMessage",
      ),
    );
  } finally {
    await app.stop();
    await h.close();
  }
});

test("polling_conflict_reaches_fatal_exit_path_and_shutdown_closes_socket_after_draining", async () => {
  const h = await harness();
  const app = new ClientRuntime(h.store, h.client, h.sender, h.config, 42);
  try {
    let polls = 0;
    const call = h.api.call.bind(h.api);
    h.api.call = async (...args: Parameters<typeof call>) => {
      if (args[0] === "getUpdates") {
        if (++polls === 1) return [] as never;
        throw new BotError(
          409,
          "Conflict: terminated by other getUpdates request",
        );
      }
      return call(...args);
    };
    await app.start();
    const failure = await app.failure;
    assert.equal(
      failure.message,
      "Telegram polling conflict: Conflict: terminated by other getUpdates request; stopping",
    );
    assert.equal(polls, 2);
    let flushed = false;
    void app.poller.workers.run(40, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      h.store.setState("flushed", "yes");
      flushed = true;
    });
    await app.stop();
    assert.equal(flushed, true);
    assert.equal(h.store.getState("flushed"), "yes");
    assert.equal(h.client.connected, false);
    assert.equal(polls, 2);
  } finally {
    await app.stop();
    await h.close();
  }
});
