import assert from "node:assert/strict";
import test from "node:test";
import { sourceKinds } from "../src/codex/protocol.js";
import { Sync } from "../src/sync/index.js";
import { harness } from "./helpers/harness.js";

test("S5_startup_complete_scan_discovers_cli_and_old_archive_across_providers", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a", { source: "cli" });
    await sync.reconcile(true);
    h.archived.add("a");
    h.addThread("b", { source: "cli", modelProvider: "old" });
    await sync.reconcile(true);
    assert.equal(h.store.all("SELECT * FROM topics").length, 2);
    assert.equal(
      h.store.get("SELECT orphaned FROM topics WHERE former_thread_id='a'")
        ?.orphaned,
      1,
    );
    const lists = h.calls.filter((c) => c.method === "thread/list");
    assert.deepEqual(
      new Set(lists.map((c) => c.params.archived)),
      new Set([false, true]),
    );
    for (const { params } of lists) {
      assert.deepEqual(params.sourceKinds, sourceKinds);
      assert.equal(params.sortKey, "recency_at");
      assert.equal(params.sortDirection, "desc");
      assert.equal(params.limit, 100);
    }
    assert.ok(
      h.calls
        .filter((c) => c.method === "thread/list")
        .every(
          (c) =>
            Array.isArray(c.params.modelProviders) &&
            c.params.modelProviders.length === 0,
        ),
    );
  } finally {
    await h.close();
  }
});
test("S6_absence_requires_two_confirmed_reads_and_failed_scan_changes_nothing", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a");
    await sync.reconcile(true);
    h.threads.delete("a");
    h.failPage(true);
    await assert.rejects(sync.reconcile(true));
    assert.equal(
      h.store.get("SELECT missing_ticks FROM topics")?.missing_ticks,
      0,
    );
    h.failPage(false);
    await sync.reconcile(true);
    assert.equal(
      h.store.get("SELECT missing_ticks FROM topics")?.missing_ticks,
      1,
    );
    await sync.reconcile(true);
    assert.equal(
      h.store.get("SELECT orphan_cause FROM topics")?.orphan_cause,
      "thread absent",
    );
    assert.equal(
      h.calls.filter((x) => x.method === "thread/archive").length,
      0,
    );
  } finally {
    await h.close();
  }
});
test("S25_discovery_filters_do_not_hide_existing_mapped_threads", async () => {
  const h = await harness();
  try {
    h.addThread("cli", { source: "cli" });
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    h.config.sync.include_sources = ["appServer"];
    h.archived.add("cli");
    await sync.reconcile(true);
    assert.equal(h.store.get("SELECT orphaned FROM topics")?.orphaned, 1);
    assert.equal(h.calls.filter((x) => x.method === "thread/read").length, 0);
  } finally {
    await h.close();
  }
});
test("S4_close_and_reopen_pending_topic_make_no_daemon_calls", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    const message = {
      message_id: 1,
      is_topic_message: true,
      message_thread_id: 44,
      date: 1,
      chat: { id: -100 },
      from: { id: 7 },
    };
    await sync.telegramService({
      ...message,
      forum_topic_created: { name: "My topic" },
    });
    await sync.telegramService({ ...message, forum_topic_closed: {} });
    assert.equal(sync.byTelegram(44)?.tg_closed, 0);
    await sync.telegramService({ ...message, forum_topic_reopened: {} });
    assert.equal(sync.byTelegram(44)?.tg_closed, 0);
    assert.equal(
      h.calls.filter((x) => x.method.startsWith("thread/")).length,
      0,
    );
  } finally {
    await h.close();
  }
});
test("S8_pending_rename_survives_archive_and_applies_only_after_real_unarchive", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a");
    await sync.reconcile(true);
    const row = sync.byThread("a");
    assert.ok(row);
    sync.nameIntent(row.id, "New name", "telegram");
    await sync.daemon({ method: "thread/archived", params: { threadId: "a" } });
    assert.equal(sync.topic(row.id).desired_name_applied_at, null);
    assert.equal(sync.topic(row.id).orphan_cause, "thread archived");
    await sync.daemon({
      method: "thread/unarchived",
      params: { threadId: "a" },
    });
    assert.ok(sync.topic(row.id).desired_name_applied_at);
    assert.equal(
      h.calls.filter((x) => x.method === "thread/name/set").at(-1)?.params.name,
      "New name",
    );
  } finally {
    await h.close();
  }
});
test("S23_orphan_tombstone_blocks_old_discovery_and_recreates_on_unarchive", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a");
    await sync.reconcile(true);
    const row = sync.byThread("a");
    assert.ok(row);
    await sync.orphan(row.id, "topic deleted");
    await sync.daemon({ method: "thread/archived", params: { threadId: "a" } });
    assert.equal(sync.byThread("a"), undefined);
    h.archived.delete("a");
    await sync.reconcile(true);
    assert.equal(sync.byThread("a"), undefined);
    await sync.daemon({
      method: "thread/unarchived",
      params: { threadId: "a" },
    });
    assert.ok(sync.byThread("a"));
    assert.equal(h.store.all("SELECT * FROM topics").length, 2);
  } finally {
    await h.close();
  }
});
test("S25_tombstone_recreation_respects_cwd_scope_in_discovery_and_unarchive", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("outside", { cwd: "/home/codex/sources/cc-connect" });
    h.addThread("inside", { cwd: "/tmp/ctc-trial/work" });
    await sync.reconcile(true);
    for (const id of ["outside", "inside"]) {
      await sync.daemon({
        method: "thread/archived",
        params: { threadId: id },
      });
      assert.equal(sync.byThread(id), undefined);
    }
    h.store.run(
      "UPDATE topics SET orphan_cause='manual: trial cwd filter',orphaned_at=0 WHERE former_thread_id='outside'",
    );
    for (const id of ["general", "manual"]) {
      h.addThread(id, { cwd: "/outside" });
      await sync.mapThread(h.threads.get(id)!);
      h.store.run(
        "UPDATE topics SET name_source=?,opener_input_id=? WHERE thread_id=?",
        id === "manual" ? "user" : "codex",
        id === "general" ? 42 : null,
        id,
      );
      await sync.daemon({
        method: "thread/archived",
        params: { threadId: id },
      });
    }
    h.config.sync.include_cwd_prefixes = ["/tmp/ctc-trial"];
    await sync.reconcile(true);
    assert.equal(sync.byThread("outside"), undefined);
    assert.ok(sync.byThread("inside"));
    await sync.daemon({
      method: "thread/unarchived",
      params: { threadId: "outside" },
    });
    assert.equal(sync.byThread("outside"), undefined);
    for (const id of ["general", "manual"]) {
      assert.ok(sync.byThread(id));
      await sync.daemon({
        method: "thread/archived",
        params: { threadId: id },
      });
      await sync.daemon({
        method: "thread/unarchived",
        params: { threadId: id },
      });
      assert.ok(sync.byThread(id));
    }
    assert.equal(h.store.all("SELECT * FROM topics").length, 9);
    assert.equal(
      h.botCalls.filter((c) => c.method === "createForumTopic").length,
      9,
    );
  } finally {
    await h.close();
  }
});
test("review2_failed_intent_does_not_block_other_topics_or_absence_orphan", async () => {
  const h = await harness();
  try {
    h.addThread("bad");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const bad = sync.byThread("bad");
    assert.ok(bad);
    sync.nameIntent(bad.id, "pending", "telegram");
    h.setHandler((method, p) => {
      if (method === "thread/name/set" && p.threadId === "bad")
        throw Error("injected permanent rename failure");
    });
    h.addThread("good");
    await sync.reconcile(true);
    assert.ok(sync.byThread("good"));
    h.threads.delete("bad");
    await sync.reconcile(true);
    await sync.reconcile(true);
    assert.equal(sync.topic(bad.id).orphan_cause, "thread absent");
    assert.equal(sync.topic(bad.id).desired_name, null);
  } finally {
    await h.close();
  }
});

test("S4_archive_deletes_topic_and_unarchive_recreates_registry_and_watermark", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a");
    await sync.reconcile(true);
    const original = sync.byThread("a");
    assert.ok(original);
    h.store.run(
      "UPDATE topics SET last_activity_at=123 WHERE id=?",
      original.id,
    );
    h.store.run(
      "INSERT INTO files(thread_id,path,content_key,size,slug,created_at) VALUES('a','/tmp/file','key',1,'file',0)",
    );
    h.archived.add("a");
    await sync.daemon({ method: "thread/archived", params: { threadId: "a" } });
    assert.equal(sync.byThread("a"), undefined);
    assert.equal(sync.topic(original.id).orphan_cause, "thread archived");
    assert.equal(
      h.botCalls.filter((c) => c.method === "deleteForumTopic").length,
      1,
    );
    h.archived.delete("a");
    await sync.reconcile(true);
    const recreated = sync.byThread("a");
    assert.ok(recreated);
    assert.notEqual(recreated.id, original.id);
    assert.equal(recreated.last_activity_at, 123);
    assert.equal(h.store.all("SELECT * FROM files").length, 1);
    assert.ok(
      !h.botCalls.some(
        (c) =>
          c.method === "closeForumTopic" || c.method === "reopenForumTopic",
      ),
    );
  } finally {
    await h.close();
  }
});

test("live_topic_probes_are_bounded_oldest_first_and_missing_topics_archive", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    for (let i = 0; i < 12; i++) h.addThread(`p${i}`);
    await sync.reconcile(true);
    const probes: number[] = [];
    const missing = sync.byThread("p7");
    assert.ok(missing);
    h.setBotHandler((method, p) => {
      if (method === "editForumTopic" && p.name) {
        probes.push(Number(p.message_thread_id));
        throw Error(
          p.message_thread_id === missing.message_thread_id
            ? "Bad Request: TOPIC_ID_INVALID"
            : "Bad Request: TOPIC_NOT_MODIFIED",
        );
      }
    });
    for (let i = 0; i < 3; i++) {
      const before = probes.length;
      await sync.reconcile();
      assert.ok(probes.length - before <= 5);
    }
    assert.equal(new Set(probes).size, 12);
    assert.equal(sync.topic(missing.id).orphan_cause, "topic deleted");
    assert.ok(
      h.calls.some(
        (c) => c.method === "thread/archive" && c.params.threadId === "p7",
      ),
    );
    assert.ok(
      h.store
        .all<{ last_probed_at: number }>("SELECT last_probed_at FROM topics")
        .every((r) => r.last_probed_at > 0),
    );
  } finally {
    await h.close();
  }
});

test("live_TOPIC_NOT_MODIFIED_completes_name_intent_and_archive_intent_blocks_resume", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a");
    await sync.reconcile(true);
    const row = sync.byThread("a");
    assert.ok(row);
    h.setBotHandler((method) => {
      if (method === "editForumTopic")
        throw Error("Bad Request: TOPIC_NOT_MODIFIED");
    });
    sync.nameIntent(row.id, "same", "codex");
    await sync.applyIntents(row.id);
    assert.ok(sync.topic(row.id).desired_name_applied_at);
    sync.archiveIntent(row.id, true, "telegram");
    h.client.subscribed.clear();
    const before = h.calls.filter((c) => c.method === "thread/resume").length;
    await sync.resume(sync.topic(row.id));
    assert.equal(
      h.calls.filter((c) => c.method === "thread/resume").length,
      before,
    );
  } finally {
    await h.close();
  }
});

test("live_pending_topic_deletion_survives_restart_without_resuming_archived_thread", async () => {
  const h = await harness();
  try {
    let sync = new Sync(h.store, h.client, h.sender, h.config);
    h.addThread("a");
    await sync.reconcile(true);
    const row = sync.byThread("a");
    assert.ok(row);
    h.archived.add("a");
    h.setBotHandler((method) => {
      if (method === "deleteForumTopic") throw Error("temporary failure");
    });
    await assert.rejects(
      sync.daemon({ method: "thread/archived", params: { threadId: "a" } }),
    );
    assert.equal(sync.topic(row.id).orphaned, 1);
    assert.equal(sync.topic(row.id).desired_archived_applied_at, null);
    const before = h.calls.filter((c) => c.method === "thread/resume").length;
    sync.close();
    sync = new Sync(h.store, h.client, h.sender, h.config);
    h.setBotHandler((method) => {
      if (method === "deleteForumTopic")
        throw Error("Bad Request: TOPIC_ID_INVALID");
    });
    await sync.reconcile(true);
    assert.ok(sync.topic(row.id).desired_archived_applied_at);
    assert.equal(
      h.calls.filter((c) => c.method === "thread/resume").length,
      before,
    );
  } finally {
    await h.close();
  }
});

test("live_global_pagination_outage_is_not_retried_each_tick", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    let calls = 0;
    const warnings: string[] = [];
    h.client.on("warning", (text) => warnings.push(text));
    h.setHandler((method) => {
      if (method === "thread/list") {
        calls++;
        throw Error("paginated_threads is not supported yet");
      }
    });
    await sync.reconcile(true);
    await sync.reconcile(true);
    await sync.reconcile(true);
    assert.equal(calls, 1);
    assert.equal(warnings.length, 1);
    assert.equal(h.store.all("SELECT * FROM topics").length, 0);
  } finally {
    await h.close();
  }
});

test("configured approval reviewer is forwarded on start and otherwise omitted", async () => {
  const h = await harness();
  try {
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    assert.equal(h.config.codex.approvals_reviewer, undefined);
    for (const [i, reviewer] of (
      [undefined, "user", "auto_review", "guardian_subagent"] as const
    ).entries()) {
      h.config.codex.approvals_reviewer = reviewer;
      const topic = sync.insertTelegram(500 + i, "Test");
      await sync.ensureThread(topic.id);
      assert.deepEqual(
        h.calls.findLast((c) => c.method === "thread/start")?.params,
        {
          cwd: topic.cwd,
          ...(reviewer === undefined ? {} : { approvalsReviewer: reviewer }),
        },
      );
    }
  } finally {
    await h.close();
  }
});
