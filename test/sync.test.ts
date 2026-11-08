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
      h.store.get("SELECT tg_closed FROM topics WHERE thread_id='a'")
        ?.tg_closed,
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
    assert.equal(h.store.get("SELECT tg_closed FROM topics")?.tg_closed, 1);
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
    assert.equal(sync.byTelegram(44)?.tg_closed, 1);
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
    assert.equal(sync.topic(row.id).tg_closed, 1);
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
