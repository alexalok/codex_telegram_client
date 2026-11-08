import assert from "node:assert/strict";
import test from "node:test";
import { Sync } from "../src/sync/index.js";
import { Inputs } from "../src/turns/input.js";
import { harness } from "./helpers/harness.js";

const message = (id: number, text?: string) => ({
  message_id: id,
  is_topic_message: true,
  message_thread_id: 40,
  date: Math.floor(Date.now() / 1000),
  chat: { id: -100 },
  from: { id: 7 },
  ...(text ? { text } : {}),
});
test("S2_manual_topic_starts_on_message_and_preserves_user_title_once", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    sync.insertTelegram(40, "My title");
    const update = { update_id: 1, message: message(1, "Hi") };
    h.store.journal([update]);
    await input.accept(update);
    const topic = sync.byTelegram(40);
    assert.ok(topic?.thread_id);
    assert.equal(h.calls.filter((x) => x.method === "thread/start").length, 1);
    await sync.daemon({
      method: "thread/name/updated",
      params: {
        threadId: topic.thread_id,
        threadName: "Automatic",
      },
    });
    assert.equal(sync.topic(topic.id).tg_name, "My title");
    await sync.daemon({
      method: "thread/name/updated",
      params: {
        threadId: topic.thread_id,
        threadName: "Later",
      },
    });
    assert.equal(sync.topic(topic.id).tg_name, "Later");
  } finally {
    await h.close();
  }
});
test("S10_captionless_photo_is_only_localImage", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    h.api.download = async () => new Uint8Array([1, 2]);
    const update = {
      update_id: 1,
      message: { ...message(1), photo: [{ file_id: "photo" }] },
    };
    h.store.journal([update]);
    await input.accept(update);
    const payload = h.calls.find((x) => x.method === "turn/start")?.params
      .input as { type: string }[];
    assert.deepEqual(
      payload.map((x) => x.type),
      ["localImage"],
    );
  } finally {
    await h.close();
  }
});
test("S11_document_caption_uses_utf8_file_span", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    h.api.download = async () => new Uint8Array([1]);
    const update = {
      update_id: 1,
      message: {
        ...message(1),
        caption: "Résumé 🐈",
        document: { file_id: "pdf", file_name: "report.pdf" },
      },
    };
    h.store.journal([update]);
    await input.accept(update);
    const payload = h.calls.find((x) => x.method === "turn/start")?.params
      .input as {
      text: string;
      text_elements: { byteRange: { start: number; end: number } }[];
    }[];
    const text = payload[0];
    assert.ok(text);
    const range = text.text_elements[0]?.byteRange;
    assert.ok(range);
    assert.match(
      Buffer.from(text.text).subarray(range.start, range.end).toString(),
      /report.pdf$/,
    );
    assert.match(text.text, /Résumé 🐈\nAttached file: .*report.pdf$/);
  } finally {
    await h.close();
  }
});
test("S16_busy_input_steers_and_ended_steer_falls_back_to_start", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    for (const id of [1, 2, 3]) {
      if (id === 3)
        h.setHandler((method) => {
          if (method === "turn/steer") throw Error("no active turn to steer");
        });
      const update = { update_id: id, message: message(id, `hello ${id}`) };
      h.store.journal([update]);
      await input.accept(update);
    }
    assert.equal(h.calls.filter((x) => x.method === "turn/start").length, 2);
    assert.equal(h.calls.filter((x) => x.method === "turn/steer").length, 2);
  } finally {
    await h.close();
  }
});
test("S1_general_opener_forward_delete_and_provisional_name_not_pushed", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    const m = message(1, "Hello");
    delete (m as { message_thread_id?: number }).message_thread_id;
    const update = { update_id: 1, message: m };
    h.store.journal([update]);
    await input.accept(update);
    assert.deepEqual(
      h.botCalls.slice(0, 3).map((x) => x.method),
      ["createForumTopic", "forwardMessages", "deleteMessage"],
    );
    assert.equal(
      h.calls.filter((x) => x.method === "thread/name/set").length,
      0,
    );
    const topic = h.store.get<{ thread_id: string }>("SELECT * FROM topics");
    assert.ok(topic);
    await sync.daemon({
      method: "thread/name/updated",
      params: {
        threadId: topic.thread_id,
        threadName: "Named by Codex",
      },
    });
    assert.equal(h.botCalls.at(-1)?.method, "editForumTopic");
  } finally {
    await h.close();
  }
});
test("S21_general_cwd_override_is_per_user_and_manual_topics_ignore_it", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    h.store.run("INSERT INTO user_prefs VALUES(7,'/srv/proj')");
    for (const [id, user] of [
      [1, 8],
      [2, 7],
    ] as const) {
      const m = {
        ...message(id, "hi"),
        is_topic_message: false,
        message_thread_id: 1,
        from: { id: user },
      };
      const update = { update_id: id, message: m };
      h.store.journal([update]);
      await input.accept(update);
    }
    assert.deepEqual(
      h.calls
        .filter((c) => c.method === "thread/start")
        .map((c) => c.params.cwd),
      [h.dir, "/srv/proj"],
    );
    assert.equal(
      h.store.get("SELECT pending_cwd FROM user_prefs")?.pending_cwd,
      null,
    );
    assert.equal(sync.insertTelegram(500, "manual").cwd, h.dir);
  } finally {
    await h.close();
  }
});
test("S18_uncertain_input_resolves_by_client_id_and_never_retries_absent_history", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    const update = { update_id: 1, message: message(1, "hi") };
    h.store.journal([update]);
    await input.accept(update);
    const row = h.store.get<{ client_user_message_id: string }>(
      "SELECT * FROM inputs",
    );
    assert.ok(row);
    const topic = sync.byTelegram(40);
    assert.ok(topic?.thread_id);
    h.store.run("UPDATE inputs SET state='in_flight'");
    const before = h.calls.filter((c) => c.method === "turn/start").length;
    await input.recoverUncertain();
    assert.equal(h.store.get("SELECT state FROM inputs")?.state, "uncertain");
    assert.equal(
      h.calls.filter((c) => c.method === "turn/start").length,
      before,
    );
    const thread = h.threads.get(topic.thread_id);
    assert.ok(thread);
    thread.turns = [
      {
        id: "recovered",
        items: [{ type: "userMessage", clientId: row.client_user_message_id }],
      },
    ];
    h.store.run(
      "DELETE FROM sends WHERE owner_kind='notice' AND owner_id='uncertain:1'",
    );
    await input.recoverUncertain();
    assert.equal(h.store.get("SELECT state FROM inputs")?.state, "sent");
  } finally {
    await h.close();
  }
});
test("review2_oversized_document_and_transcription_fail_once_without_turn", async () => {
  for (const voice of [false, true]) {
    const h = await harness();
    try {
      const sync = new Sync(h.store, h.client, h.sender, h.config);
      const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
      input.transcribe = async () => {
        throw Error("Transcription failed");
      };
      if (voice) h.api.download = async () => new Uint8Array([1]);
      const update = {
        update_id: 1,
        message: {
          ...message(1),
          ...(voice
            ? { voice: { file_id: "a" } }
            : { document: { file_id: "large", file_size: 21000000 } }),
        },
      };
      h.store.journal([update]);
      await input.accept(update);
      await input.accept(update);
      assert.equal(h.store.get("SELECT state FROM inputs")?.state, "failed");
      assert.equal(h.calls.filter((c) => c.method === "turn/start").length, 0);
      assert.equal(
        h.botCalls.filter((c) => c.method === "sendMessage").length,
        1,
      );
    } finally {
      await h.close();
    }
  }
});

test("S1_General_topic_link_notice_is_durable_and_failure_does_not_stop_opener", async () => {
  for (const fail of [false, true]) {
    const h = await harness();
    try {
      h.config.telegram.chat_id = -1001234567890;
      const sync = new Sync(h.store, h.client, h.sender, h.config);
      const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
      h.setBotHandler((method, params) => {
        if (
          fail &&
          method === "sendMessage" &&
          String(params.text).startsWith("Created topic")
        )
          throw Error("notice rejected");
      });
      const update = {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1,
          chat: { id: h.config.telegram.chat_id },
          from: { id: 7 },
          text: "A < B & C",
        },
      };
      h.store.journal([update]);
      await input.accept(update);
      const topic = h.store.get<{ id: number; message_thread_id: number }>(
        "SELECT * FROM topics",
      );
      assert.ok(topic);
      const notice = h.botCalls.find((c) => c.method === "sendMessage");
      assert.equal(
        notice?.params.text,
        `Created topic <a href="https://t.me/c/1234567890/${topic.message_thread_id}">A &lt; B &amp; C</a>`,
      );
      assert.equal(notice?.params.parse_mode, "HTML");
      assert.equal(notice?.params.message_thread_id, undefined);
      assert.ok(
        h.botCalls.indexOf(notice as NonNullable<typeof notice>) >
          h.botCalls.findIndex((c) => c.method === "deleteMessage"),
      );
      assert.equal(h.calls.filter((c) => c.method === "turn/start").length, 1);
      const send = h.store.get(
        "SELECT * FROM sends WHERE owner_id=?",
        `topic-created:${topic.id}`,
      );
      assert.equal(send?.state, fail ? "failed" : "done");
      if (!fail) {
        // Replay after delivery but before the input was marked sent.
        h.store.run("UPDATE inputs SET state='pending'");
        await input.accept(update);
        assert.equal(
          h.botCalls.filter((c) => c.method === "sendMessage").length,
          1,
        );
      }
    } finally {
      await h.close();
    }
  }
});
