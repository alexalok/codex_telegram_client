import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Files } from "../src/files/index.js";
import { ClientRuntime } from "../src/runtime.js";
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

test("S12_prose_scanner_preserves_urls_code_and_relative_paths", async () => {
  const h = await harness();
  try {
    h.config.state.dir = join(h.dir, "state");
    h.addThread("scan");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("scan");
    assert.ok(topic);
    const path = join(h.dir, "report.pdf");
    await writeFile(path, "report");
    const files = new Files(h.store, h.sender, h.config);
    const untouched = [
      "and/or km/h 1/2",
      "https://github.com/x",
      "[docs](https://example.com/a/b)",
      `https://example.test${path}`,
      `[website](https://example.test${path})`,
      `relative${path}`,
      `\`cat ${path}\``,
      `\`\`\`sh\ncat ${path}\n\`\`\``,
      `~~~sh\ncat ${path}\n~~~`,
    ];
    for (const text of untouched)
      assert.equal(await files.transform(topic, "scan", text), text);
    assert.equal(h.store.all("SELECT * FROM files").length, 0);
    assert.equal(
      await files.transform(topic, "scan", `See ${path}, then (${path}).`),
      "See `report.pdf` /get_report_pdf, then (`report.pdf` /get_report_pdf).",
    );
    assert.equal(
      await files.transform(topic, "scan", `\`${path}\``),
      "`report.pdf` /get_report_pdf",
    );
    assert.equal(
      await files.transform(topic, "scan", `[report](${path})`),
      "`report.pdf` /get_report_pdf",
    );
    assert.equal(
      await files.transform(topic, "scan", `[source](${path}:12)`),
      "`report.pdf:12`",
    );
    assert.equal(
      await files.transform(
        topic,
        "scan",
        `\`\`\`sh\ncat ${path}\n\`\`\`\nSee ${path}!`,
      ),
      `\`\`\`sh\ncat ${path}\n\`\`\`\nSee \`report.pdf\` /get_report_pdf!`,
    );
    for (const marker of ["*", "**", "_", "__", "***"]) {
      assert.equal(
        await files.transform(topic, "scan", `See ${marker}${path}${marker}.`),
        `See ${marker}\`report.pdf\` /get_report_pdf${marker}.`,
      );
    }
    const underscored = join(h.dir, "my_report_.pdf");
    await writeFile(underscored, "underscore filename");
    assert.equal(
      await files.transform(topic, "scan", `**${underscored}**`),
      "**`my_report_.pdf` /get_my_report_pdf**",
    );
    const register = files.register.bind(files);
    files.register = async () => {
      throw Error("injected copy failure");
    };
    assert.equal(
      await files.transform(topic, "scan", `See ${path}.`),
      `See \`${path}\`.`,
    );
    files.register = register;
  } finally {
    await h.close();
  }
});

test("S12_slug_truncation_trims_underscores_and_get_uses_old_bytes_and_html_caption", async () => {
  const h = await harness();
  try {
    h.config.state.dir = join(h.dir, "state");
    h.addThread("slug");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("slug");
    assert.ok(topic);
    const files = new Files(h.store, h.sender, h.config);
    const path = join(h.dir, `${"a".repeat(17)}-tail.abcd-xyz-long`);
    await writeFile(path, "old version");
    const first = await files.register(topic, path);
    assert.equal(first.slug, `${"a".repeat(17)}_abcd_xyz`);
    assert.ok(first.slug.length + 5 <= 32);
    await writeFile(path, "new version");
    await files.register(topic, path);
    const runtime = new ClientRuntime(
      h.store,
      h.client,
      h.sender,
      h.config,
      90,
    );
    await runtime.command(
      {
        message_id: 333,
        is_topic_message: true,
        is_topic_message: true,
        message_thread_id: topic.message_thread_id,
        date: 1,
        chat: { id: -100 },
        from: { id: 7 },
        text: `/get_${first.slug}`,
      },
      333,
    );
    const body = String(h.botCalls.at(-1)?.params.body);
    assert.match(body, /old version/);
    assert.doesNotMatch(body, /new version/);
    assert.match(body, /<code>.*<\/code> · 11 B · captured \d{2}:\d{2}/);
    assert.match(body, /name="parse_mode"\r\n\r\nHTML/);
    const escapedPath = join(h.dir, "a&b.pdf");
    await writeFile(escapedPath, "bytes");
    const escaped = await files.register(topic, escapedPath);
    await files.get(topic, escaped.slug, 334);
    assert.match(String(h.botCalls.at(-1)?.params.body), /a&amp;b.pdf/);
    const extPath = join(h.dir, "extension.abcdefg-tail");
    await writeFile(extPath, Buffer.alloc(1230));
    const ext = await files.register(topic, extPath);
    assert.equal(ext.slug, "extension_abcdefg");
    h.store.run(
      "UPDATE files SET created_at=? WHERE file_id=?",
      new Date(2025, 0, 2, 14, 2).getTime(),
      ext.file_id,
    );
    await files.get(topic, ext.slug, 335);
    assert.match(
      String(h.botCalls.at(-1)?.params.body),
      /1.2 KB · captured 14:02/,
    );
    await rm(first.snapshot_path ?? "");
    await files.get(topic, first.slug, 336);
    assert.equal(h.botCalls.at(-1)?.params.text, `unavailable: ${path}`);
  } finally {
    await h.close();
  }
});

test("S13_any_safe_containing_root_can_allow_dot_parent_but_config_deny_wins", async () => {
  const h = await harness();
  try {
    h.config.state.dir = join(h.dir, "state");
    h.addThread("roots");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("roots");
    assert.ok(topic);
    const root = join(h.dir, ".project");
    await mkdir(root);
    const path = join(root, "result.pdf");
    await writeFile(path, "safe");
    h.config.files.allowed_roots = [h.dir, root];
    const files = new Files(h.store, h.sender, h.config, path);
    assert.equal(await files.classify(topic, path), null);
    const other = new Files(h.store, h.sender, h.config, join(h.dir, "config"));
    assert.equal(await other.classify(topic, path), path);
    const dotfile = join(root, ".secret");
    await writeFile(dotfile, "secret");
    assert.equal(await other.classify(topic, dotfile), null);
  } finally {
    await h.close();
  }
});

test("S14_generated_images_large_photo_fallback_and_failed_row_do_not_block_other_media", async () => {
  const h = await harness();
  try {
    h.config.codex.home = join(h.dir, ".codex");
    h.addThread("media");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("media");
    assert.ok(topic);
    const root = join(h.config.codex.home, "generated_images");
    await mkdir(root, { recursive: true });
    const large = join(root, "large.png");
    const small = join(root, "small.png");
    const missing = join(root, "missing.png");
    await writeFile(large, Buffer.alloc(10 * 1024 * 1024 + 1));
    await writeFile(small, "png");
    await writeFile(missing, "png");
    const files = new Files(h.store, h.sender, h.config);
    await files.transform(
      topic,
      "images",
      `![small](${small}) ![large](${large}) ![missing](${missing})`,
    );
    await rm(missing);
    h.setBotHandler((method) => {
      if (method === "sendPhoto") throw Error("photo rejected");
    });
    await files.deliverMedia(topic, "images", 42);
    const rows = h.store.all<{ path: string; state: string }>(
      "SELECT path,state FROM output_media WHERE item_id='images'",
    );
    assert.equal(rows.find((row) => row.path === missing)?.state, "failed");
    assert.equal(rows.find((row) => row.path === large)?.state, "done");
    assert.equal(rows.find((row) => row.path === small)?.state, "done");
    assert.equal(h.botCalls.filter((c) => c.method === "sendPhoto").length, 1);
    assert.equal(
      h.botCalls.filter((c) => c.method === "sendDocument").length,
      2,
    );
    const before = h.botCalls.length;
    await new Files(h.store, h.sender, h.config).deliverMedia(
      topic,
      "images",
      42,
    );
    assert.equal(h.botCalls.length, before);
    h.setBotHandler(() => undefined);
    await files.transform(topic, "photo", `![photo](${small})`);
    await files.deliverMedia(topic, "photo", 42);
    assert.equal(
      h.store.get("SELECT state FROM output_media WHERE item_id='photo'")
        ?.state,
      "done",
    );
    assert.equal(h.botCalls.at(-1)?.method, "sendPhoto");
  } finally {
    await h.close();
  }
});

test("S13_home_cwd_denies_ssh_env_state_and_custom_config_without_snapshots", async (t) => {
  const h = await harness();
  const home = t.mock.method(os, "homedir", () => h.dir);
  syncBuiltinESMExports();
  try {
    h.config.state.dir = join(h.dir, "state");
    h.addThread("home", { cwd: h.dir });
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("home");
    assert.ok(topic);
    const configDir = join(h.dir, "custom-config");
    const files = new Files(
      h.store,
      h.sender,
      h.config,
      join(configDir, "config.toml"),
    );
    for (const directory of [
      join(h.dir, ".ssh"),
      h.config.state.dir,
      configDir,
    ])
      await mkdir(directory, { recursive: true });
    for (const path of [
      join(h.dir, ".ssh", "id_ed25519"),
      join(h.dir, ".env"),
      join(h.config.state.dir, "private"),
      join(configDir, "config.toml"),
    ])
      await writeFile(path, "secret");
    for (const path of [
      "~/.ssh/id_ed25519",
      "$HOME/.env",
      join(h.config.state.dir, "private"),
      join(configDir, "config.toml"),
    ]) {
      assert.equal(await files.classify(topic, path), null);
      assert.equal(await files.transform(topic, "home", path), `\`${path}\``);
    }
    assert.equal(h.store.all("SELECT * FROM files").length, 0);
  } finally {
    home.mock.restore();
    syncBuiltinESMExports();
    await h.close();
  }
});

test("live_config_file_is_denied_but_adjacent_work_folder_is_deliverable", async () => {
  const h = await harness();
  try {
    h.config.state.dir = join(h.dir, "state");
    h.addThread("a", { cwd: join(h.dir, "work") });
    await mkdir(join(h.dir, "work"));
    const path = join(h.dir, "work", "hello.txt");
    const config = join(h.dir, "config.toml");
    await writeFile(path, "hello");
    await writeFile(config, "secret");
    const sync = new Sync(h.store, h.client, h.sender, h.config);
    await sync.reconcile(true);
    const topic = sync.byThread("a");
    assert.ok(topic);
    const files = new Files(h.store, h.sender, h.config, config);
    assert.equal(await files.classify(topic, config), null);
    assert.equal(
      await files.transform(topic, "answer", path),
      "`hello.txt` /get_hello_txt",
    );
    assert.equal(h.store.all("SELECT * FROM files").length, 1);
  } finally {
    await h.close();
  }
});
