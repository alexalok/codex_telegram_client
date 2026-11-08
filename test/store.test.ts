import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config/index.js";
import { Store } from "../src/store/index.js";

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
