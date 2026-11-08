import assert from "node:assert/strict";
import { basename } from "node:path";
import test from "node:test";
import { sourceKinds } from "../src/codex/protocol.js";
import { Sync } from "../src/sync/index.js";
import { flatten, Inputs } from "../src/turns/input.js";
import { harness } from "./helpers/harness.js";

test("S6_fifty_absent_threads_are_checked_within_three_ticks", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    for (let i = 0; i < 50; i++)
      h.store.run(
        "INSERT INTO topics(thread_id,message_thread_id,create_state,cwd,name_source,tg_name,created_at,updated_at) VALUES(?,?,'ready',?,'codex','old',0,0)",
        `absent-${i}`,
        1000 + i,
        h.dir,
      );
    for (let i = 0; i < 3; i++) await sync.reconcile(true);
    assert.equal(
      new Set(
        h.calls
          .filter((c) => c.method === "thread/read")
          .map((c) => c.params.threadId),
      ).size,
      50,
    );
    for (const c of h.calls.filter((c) => c.method === "thread/list")) {
      assert.deepEqual(c.params.sourceKinds, sourceKinds);
      assert.deepEqual(c.params.modelProviders, []);
      assert.equal(c.params.sortKey, "recency_at");
      assert.equal(c.params.sortDirection, "desc");
      assert.equal(c.params.limit, 100);
    }
  } finally {
    await h.close();
  }
});
test("S8_two_pending_intents_rename_before_archive", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const row = sync.byThread("a");
    assert.ok(row);
    sync.nameIntent(row.id, "new", "telegram");
    sync.archiveIntent(row.id, true, "telegram");
    const start = h.calls.length;
    await sync.applyIntents(row.id);
    assert.deepEqual(
      h.calls.slice(start).map((c) => c.method),
      ["thread/name/set", "thread/archive"],
    );
  } finally {
    await h.close();
  }
});
test("S23_failed_orphan_archive_is_reissued_and_old_recency_does_not_recreate", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const row = sync.byThread("a");
    assert.ok(row);
    h.setHandler((method) => {
      if (method === "thread/archive")
        throw Error("connection died after archive");
    });
    await sync.orphan(row.id, "topic deleted");
    assert.equal(sync.topic(row.id).desired_archived_applied_at, null);
    h.setHandler(undefined);
    await sync.reconcile(true);
    assert.ok(sync.topic(row.id).desired_archived_applied_at);
    assert.equal(
      h.calls.filter((c) => c.method === "thread/archive").length,
      2,
    );
    h.config.sync.archive_on_topic_deleted = false;
    h.addThread("b", { recencyAt: Date.now() / 1000 - 10 });
    await sync.reconcile(true);
    const b = sync.byThread("b");
    assert.ok(b);
    await sync.orphan(b.id, "topic deleted");
    await sync.reconcile(true);
    assert.equal(sync.byThread("b"), undefined);
    assert.equal(sync.topic(b.id).desired_archived, null);
  } finally {
    await h.close();
  }
});
test("review2_skill_file_spans_exact_names_reserved_commands_and_safe_inbox_names", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    h.api.download = async () => new Uint8Array([1]);
    h.setHandler((method) =>
      method === "skills/list"
        ? {
            data: [
              {
                cwd: h.dir,
                errors: [],
                skills: [
                  { name: "foo_bar", path: "/skills/exact", enabled: true },
                  { name: "foo-bar", path: "/skills/dash", enabled: true },
                  { name: "other-skill", path: "/skills/other", enabled: true },
                ],
              },
            ],
          }
        : undefined,
    );
    const message = {
      message_id: 1,
      is_topic_message: true,
      message_thread_id: 40,
      date: 1,
      chat: { id: -100 },
      from: { id: 7 },
      caption: "/foo_bar Résumé",
      document: { file_id: "d", file_name: `${"🐈".repeat(80)}.pdf` },
    };
    h.store.journal([{ update_id: 1, message }]);
    await input.accept({ update_id: 1, message });
    const payload = h.calls.find((c) => c.method === "turn/start")?.params
      .input as {
      type: string;
      text?: string;
      path?: string;
      text_elements?: { byteRange: { start: number; end: number } }[];
    }[];
    assert.equal(
      payload.find((x) => x.type === "skill")?.path,
      "/skills/exact",
    );
    const text = payload.find((x) => x.type === "text");
    assert.ok(text?.text);
    const span = text.text_elements?.[0]?.byteRange;
    assert.ok(span);
    const path = Buffer.from(text.text)
      .subarray(span.start, span.end)
      .toString();
    assert.ok(Buffer.byteLength(basename(path)) <= 200);
    assert.ok(!path.includes("�"));
    assert.equal(
      (await input.resolveSkill(h.dir, "/other_skill extra"))?.skill.path,
      "/skills/other",
    );
    const before = h.calls.length;
    const reserved = {
      update_id: 2,
      message: {
        ...message,
        message_id: 2,
        text: "/get_unknown",
        document: undefined,
      },
    };
    h.store.journal([reserved]);
    await input.accept(reserved);
    assert.equal(h.calls.length, before);
    assert.equal(
      flatten("nested", [
        { type: "text_link", offset: 0, length: 6, url: "https://example.com" },
        { type: "code", offset: 0, length: 6 },
      ]),
      "[`nested`](https://example.com)",
    );
  } finally {
    await h.close();
  }
});
test("review2_queue_correlation_and_mismatched_turn_steer_use_verified_shapes", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    const message = {
      message_id: 1,
      is_topic_message: true,
      message_thread_id: 40,
      date: 1,
      chat: { id: -100 },
      from: { id: 7 },
      text: "first",
    };
    h.store.journal([{ update_id: 1, message }]);
    await input.accept({ update_id: 1, message });
    const topic = sync.byTelegram(40);
    assert.ok(topic?.thread_id);
    let steers = 0;
    h.setHandler((method, params) => {
      if (method === "turn/steer") {
        if (steers++ === 0)
          throw Error(
            `expected active turn id \`${params.expectedTurnId}\` but found \`current-turn\``,
          );
        return { turnId: params.expectedTurnId };
      }
    });
    const second = {
      update_id: 2,
      message: { ...message, message_id: 2, text: "second" },
    };
    h.store.journal([second]);
    await input.accept(second);
    assert.equal(h.calls.filter((c) => c.method === "turn/start").length, 1);
    assert.equal(
      h.calls.filter((c) => c.method === "turn/steer").at(-1)?.params
        .expectedTurnId,
      "current-turn",
    );
    h.config.turns.busy_policy = "queue";
    let clientId = "";
    h.setHandler((method, p) => {
      if (method === "thread/queue/add") {
        clientId = String(p.clientUserMessageId);
        return {
          queuedSubmission: {
            id: "q",
            input: p.input,
            clientUserMessageId: clientId,
          },
        };
      }
      if (method === "thread/queue/list")
        return {
          data: [{ id: "q", input: [], clientUserMessageId: clientId }],
          nextCursor: null,
        };
    });
    const third = {
      update_id: 3,
      message: { ...message, message_id: 3, text: "third" },
    };
    h.store.journal([third]);
    await input.accept(third);
    h.store.run("UPDATE inputs SET state='in_flight' WHERE id=3");
    await input.recoverUncertain();
    assert.equal(
      h.store.get("SELECT state FROM inputs WHERE id=3")?.state,
      "sent",
    );
    assert.equal(
      h.calls.filter((c) => c.method === "thread/queue/add").length,
      1,
    );
  } finally {
    await h.close();
  }
});
test("review2_General_voice_transcript_replies_to_forward_and_inbox_collisions_are_safe", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const input = new Inputs(h.store, h.client, h.sender, sync, h.config);
    h.api.download = async () => new Uint8Array([1]);
    input.transcribe = async () => "transcript";
    const message = {
      message_id: 1,
      date: 1,
      chat: { id: -100 },
      from: { id: 7 },
      voice: { file_id: "v" },
    };
    h.store.journal([{ update_id: 1, message }]);
    await input.accept({ update_id: 1, message });
    const row = h.store.get<{
      id: number;
      forwarded_message_ids: string;
      message_thread_id: number;
    }>("SELECT * FROM topics");
    assert.ok(row);
    const topic = sync.topic(row.id);
    const transcript = h.botCalls.find(
      (c) =>
        c.method === "sendMessage" &&
        String(c.params.text).includes("transcript"),
    );
    assert.ok(transcript);
    assert.equal(transcript.params.message_thread_id, row.message_thread_id);
    assert.deepEqual(transcript.params.reply_parameters, {
      message_id: JSON.parse(row.forwarded_message_ids)[0],
    });
    assert.ok(
      h.botCalls.indexOf(transcript) >
        h.botCalls.findIndex((c) => c.method === "forwardMessages"),
    );
    const one = await input.stage(
      topic,
      { ...message, message_id: 2 },
      { file_id: "x", file_name: "report.pdf" },
      "file.bin",
    );
    const two = await input.stage(
      topic,
      { ...message, message_id: 3 },
      { file_id: "x", file_name: "report.pdf" },
      "file.bin",
    );
    assert.equal(basename(one), "report.pdf");
    assert.equal(basename(two), "report-1.pdf");
    assert.equal(
      basename(
        await input.stage(
          topic,
          { ...message, message_id: 4 },
          { file_id: "x", file_name: "." },
          "file.bin",
        ),
      ),
      "file-4.bin",
    );
  } finally {
    await h.close();
  }
});
