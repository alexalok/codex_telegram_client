import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { loadConfig } from "../src/config/index.js";
import { Store } from "../src/store/index.js";
import { migrations } from "../src/store/schema.js";

test("journal and offset are atomic; transaction rollback preserves both", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctc-store-"));
  const db = new Store(join(dir, "state.db"));
  try {
    db.journal([{ update_id: 1, message: { text: "hello" } }], 100);
    assert.equal(db.getState("last_update_id"), "1");
    assert.throws(() =>
      db.transaction(() => {
        db.journal([{ update_id: 2 }], 200);
        throw Error("crash");
      }),
    );
    assert.equal(db.getState("last_update_id"), "1");
    assert.equal(db.all("SELECT * FROM updates").length, 1);
    assert.equal(db.all("PRAGMA journal_mode")[0]?.journal_mode, "wal");
    const a = db.sendIntent("notice", "n", 0, null, { text: "hello" });
    const b = db.sendIntent("notice", "n", 0, null, { text: "different" });
    assert.equal(a.id, b.id);
    db.beginSend(a.id);
    db.beginSend(a.id);
    assert.equal(db.beginSend(a.id), false);
    assert.equal(
      db.get("SELECT state FROM sends WHERE id=?", a.id)?.state,
      "failed",
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
test("configuration validates required settings, defaults and environment secrets", () => {
  const config = loadConfig(
    '[telegram]\ntoken_env="TOKEN"\nchat_id=-1001\nallowed_user_ids=[7]',
    { TOKEN: "secret", HOME: "/home/test" },
  );
  assert.equal(config.telegram.token, "secret");
  assert.equal(config.turns.retry_uncertain, false);
  assert.equal(config.codex.default_cwd, "/home/test");
  assert.equal(config.sync.full_scan_every_ticks, 10);
  assert.throws(
    () =>
      loadConfig(
        '[telegram]\ntoken_env="TOKEN"\nchat_id=-1001\nallowed_user_ids=[]',
        { TOKEN: "secret" },
      ),
    /allowed_user_ids/,
  );
  assert.throws(
    () =>
      loadConfig(
        '[telegram]\ntoken_env="TOKEN"\nchat_id=-1001\nallowed_user_ids=[7]',
        {},
      ),
    /TOKEN/,
  );
});
test("review: async transaction callbacks rollback rather than committing early", () => {
  const db = new Store(":memory:");
  try {
    assert.throws(
      () =>
        db.transaction((() => {
          db.setState("bad", 1);
          return Promise.resolve(3);
        }) as () => number),
      /synchronous/,
    );
    assert.equal(db.getState("bad"), undefined);
  } finally {
    db.close();
  }
});
test("review: reopen applies migrations once and prune retains unfinished linked work", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctc-reopen-"));
  let db = new Store(join(dir, "state.db"));
  try {
    db.journal([{ update_id: 1 }], 0, "processed");
    db.run(
      "INSERT INTO inputs(topic_id,user_id,client_user_message_id,state,created_at) VALUES(1,7,'x','assembling',0)",
    );
    db.run("INSERT INTO input_updates VALUES(1,1,9)");
    db.close();
    db = new Store(join(dir, "state.db"));
    db.prune(10 * 86400000);
    assert.equal(db.all("SELECT * FROM updates").length, 1);
    assert.equal(db.all("SELECT * FROM input_updates").length, 1);
    db.run("UPDATE inputs SET state='sent'");
    db.prune(10 * 86400000);
    assert.equal(db.all("SELECT * FROM updates").length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
test("review: strict config rejects typos, unsafe retry, bad sources and icon types", () => {
  const base =
    '[telegram]\ntoken_env="TOKEN"\nchat_id=-1001\nallowed_user_ids=[7]\n';
  for (const extra of [
    "[turns]\nretry_uncertain=true",
    "[sync]\nread_bath=2",
    '[sync]\ninclude_sources=["nonsense"]',
    "[telegram.icons]\nidle=123",
    "[wat]\nx=1",
  ])
    assert.throws(() => loadConfig(base + extra, { TOKEN: "s" }));
  assert.throws(
    () => loadConfig(base + "[turns]\nretry_uncertain=true", { TOKEN: "s" }),
    /turn\/start.*turn\/steer.*before/,
  );
});
test("review2_uncertain_input_journal_prunes_after_notice_is_delivered", () => {
  const db = new Store(":memory:");
  try {
    db.journal([{ update_id: 1 }], 0, "processed");
    db.run(
      "INSERT INTO inputs(topic_id,user_id,client_user_message_id,state,created_at) VALUES(1,7,'uncertain','uncertain',0)",
    );
    db.run("INSERT INTO input_updates VALUES(1,1,1)");
    db.prune(10 * 86400000);
    assert.equal(db.all("SELECT * FROM updates").length, 1);
    const send = db.sendIntent("notice", "uncertain:1", 0, 1, {
      text: "resend",
    });
    db.finishSend(send.id, {});
    db.prune(10 * 86400000);
    assert.equal(db.all("SELECT * FROM updates").length, 0);
  } finally {
    db.close();
  }
});

test("live_topic_probe_budget_defaults_to_five_and_can_be_disabled", () => {
  const text =
    '[telegram]\ntoken_env="T"\nchat_id=-100\nallowed_user_ids=[7]\n';
  assert.equal(loadConfig(text, { T: "x" }).sync.topic_probe_batch, 5);
  assert.equal(
    loadConfig(`${text}[sync]\ntopic_probe_batch=0\n`, { T: "x" }).sync
      .topic_probe_batch,
    0,
  );
});

test("approval reviewer configuration accepts supported values and rejects unknown ones", () => {
  const base =
    '[telegram]\ntoken_env="TOKEN"\nchat_id=-100\nallowed_user_ids=[7]\n';
  assert.equal(
    loadConfig(base, { TOKEN: "secret" }).codex.approvals_reviewer,
    undefined,
  );
  for (const reviewer of ["user", "auto_review", "guardian_subagent"])
    assert.equal(
      loadConfig(`${base}[codex]\napprovals_reviewer="${reviewer}"`, {
        TOKEN: "secret",
      }).codex.approvals_reviewer,
      reviewer,
    );
  assert.throws(
    () =>
      loadConfig(`${base}[codex]\napprovals_reviewer="unknown"`, {
        TOKEN: "secret",
      }),
    /codex.approvals_reviewer: unsupported value/,
  );
});

test("removed_progress_options_are_unknown_and_old_database_is_migrated", () => {
  const base =
    '[telegram]\ntoken_env="T"\nchat_id=-100\nallowed_user_ids=[7]\n';
  for (const key of ["progress", "progress_keep"])
    assert.throws(
      () => loadConfig(`${base}${key}="off"`, { T: "s" }),
      new RegExp(`Unknown config key telegram.${key}`),
    );
  const dir = mkdtempSync(join(tmpdir(), "ctc-progress-migration-"));
  const path = join(dir, "state.db");
  const old = new DatabaseSync(path);
  old.exec(migrations.slice(0, -1).join("\n"));
  old.exec(`PRAGMA user_version=${migrations.length - 1}`);
  old.exec(
    "INSERT INTO turns(turn_id,thread_id,started_by,started_at,progress_message_id) VALUES('turn','thread','telegram',1,99)",
  );
  old.exec(
    "INSERT INTO sends(owner_kind,owner_id,seq,state,payload,created_at) VALUES('progress','turn',0,'pending','{}',1)",
  );
  old.close();
  const db = new Store(path);
  try {
    assert.ok(
      !db
        .all("PRAGMA table_info(turns)")
        .some((column) => column.name === "progress_message_id"),
    );
    assert.equal(
      db.get("SELECT thread_id FROM turns WHERE turn_id='turn'")?.thread_id,
      "thread",
    );
    assert.equal(db.get("SELECT state FROM sends")?.state, "failed");
    assert.equal(db.get("SELECT payload FROM sends")?.payload, null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});
