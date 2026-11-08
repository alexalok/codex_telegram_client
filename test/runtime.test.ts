import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { ClientRuntime } from "../src/runtime.js";
import { Poller } from "../src/telegram/poller.js";
import { harness } from "./helpers/harness.js";

test("S22_journaled_album_survives_restart_while_new_downtime_message_is_skipped", async () => {
  const h = await harness();
  try {
    const make = (id: number, extra: Record<string, unknown> = {}) => ({
      update_id: id,
      message: {
        message_id: id,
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
    assert.equal(app.files.configDir, `${h.dir}/custom-config`);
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
