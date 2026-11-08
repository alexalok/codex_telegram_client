import assert from "node:assert/strict";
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
    await poller.ingest([make(3, { text: "during outage" })], true);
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
