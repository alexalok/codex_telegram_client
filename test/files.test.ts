import assert from "node:assert/strict";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Files } from "../src/files/index.js";
import { Sync } from "../src/sync/index.js";
import { harness } from "./helpers/harness.js";

test("S12_file_slugs_snapshot_content_and_path_identity", async () => {
  const h = await harness();
  try {
    h.config.state.dir = join(h.dir, "state");
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("a");
    assert.ok(topic);
    const files = new Files(h.store, h.sender, h.config);
    const root = join(h.dir, "allowed");
    await mkdir(root);
    h.config.files.allowed_roots = [root];
    const path = join(root, "report.pdf");
    await writeFile(path, "old");
    const before = await stat(path);
    const first = await files.register(topic, path);
    assert.equal(first.slug, "report_pdf");
    await writeFile(path, "new");
    await utimes(path, before.atime, before.mtime);
    const second = await files.register(topic, path);
    assert.equal(second.slug, "report_1_pdf");
    assert.equal(await readFile(first.snapshot_path ?? "", "utf8"), "old");
    const other = join(root, "another", "report.pdf");
    await mkdir(join(root, "another"));
    await writeFile(other, "new");
    assert.equal((await files.register(topic, other)).slug, "report_2_pdf");
    const long = join(root, `${"report".repeat(10)}.abcdefghijkl`);
    await writeFile(long, "long");
    assert.ok((await files.register(topic, long)).slug.length + 5 <= 32);
    await files.get(topic, first.slug, 42);
    assert.match(
      String(h.botCalls.at(-1)?.params.body),
      /filename="report.pdf"/,
    );
  } finally {
    await h.close();
  }
});
test("S13_denied_paths_never_snapshot_but_former_inbox_is_exempt", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("a");
    assert.ok(topic);
    const files = new Files(h.store, h.sender, h.config);
    h.config.codex.home = join(h.dir, ".codex");
    await mkdir(h.config.codex.home);
    const secret = join(h.config.codex.home, "auth.json");
    await writeFile(secret, "secret");
    assert.equal(await files.classify(topic, secret), null);
    assert.equal(h.store.all("SELECT * FROM files").length, 0);
    const inbox = join(h.dir, "topics", String(topic.id), "inbox");
    await mkdir(inbox, { recursive: true });
    const sent = join(inbox, "report.pdf");
    await writeFile(sent, "user file");
    assert.ok(await files.classify(topic, sent));
    h.store.run(
      "UPDATE topics SET former_thread_id=thread_id,thread_id=NULL,orphaned=1 WHERE id=?",
      topic.id,
    );
    assert.ok(await files.classify({ ...topic, id: 999 }, sent));
  } finally {
    await h.close();
  }
});
test("S14_native_image_is_recorded_and_not_resent_after_recreation", async () => {
  const h = await harness();
  try {
    h.addThread("a");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("a");
    assert.ok(topic);
    const root = join(h.dir, "topics", String(topic.id), "outbox");
    await mkdir(root, { recursive: true });
    const path = join(root, "chart.png");
    await writeFile(path, "png");
    let files = new Files(h.store, h.sender, h.config);
    assert.equal(
      await files.transform(topic, "item", `![chart](${path})`),
      "chart",
    );
    await files.deliverMedia(topic, "item", 123);
    files = new Files(h.store, h.sender, h.config);
    await files.deliverMedia(topic, "item", 123);
    assert.equal(h.botCalls.filter((c) => c.method === "sendPhoto").length, 1);
  } finally {
    await h.close();
  }
});
