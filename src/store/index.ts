import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";
import { migrations } from "./schema.js";
export type Row = Record<string, string | number | bigint | Uint8Array | null>;
export interface SendRow {
  id: number;
  owner_kind: string;
  owner_id: string;
  seq: number;
  topic_id: number | null;
  payload: string | null;
  attempts: number;
  state: string;
  result: string | null;
}
export class Store {
  readonly db: DatabaseSync;
  private depth = 0;
  private statements = new Map<string, StatementSync>();
  private prepare(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }
  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
    );
    const version = Number(this.get("PRAGMA user_version")?.user_version ?? 0);
    if (version > migrations.length) {
      this.db.close();
      throw Error(`Database schema ${version} is newer than this client`);
    }
    migrations.slice(version).forEach((sql, index) =>
      this.transaction(() => {
        this.db.exec(sql);
        this.db.exec(`PRAGMA user_version=${version + index + 1}`);
      }),
    );
    if (path !== ":memory:")
      for (const suffix of ["", "-wal", "-shm"])
        if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.prepare(sql).run(...args);
  }
  get<T = Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.prepare(sql).get(...args) as T | undefined;
  }
  all<T = Row>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.prepare(sql).all(...args) as T[];
  }
  transaction<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
    const outer = this.depth === 0;
    const name = `ctc_${this.depth++}`;
    this.db.exec(outer ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
    try {
      const result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        void Promise.resolve(result).catch(() => {});
        throw Error("Store transactions must be synchronous");
      }
      this.db.exec(outer ? "COMMIT" : `RELEASE ${name}`);
      return result;
    } catch (error) {
      try {
        this.db.exec(
          outer ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`,
        );
      } catch {
        /* Preserve the original failure. */
      }
      throw error;
    } finally {
      this.depth--;
    }
  }
  getState(key: string): string | undefined {
    return this.get<{ value: string }>(
      "SELECT value FROM sync_state WHERE key=?",
      key,
    )?.value;
  }
  setState(key: string, value: string | number): void {
    this.run(
      "INSERT INTO sync_state VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      key,
      String(value),
    );
  }
  journal(
    updates: (
      | ({ update_id: number } & Record<string, unknown>)
      | {
          update: { update_id: number } & Record<string, unknown>;
          state: string;
        }
    )[],
    now = Date.now(),
    state = "new",
  ): void {
    this.transaction(() => {
      const entries = updates.map((entry) =>
        "update" in entry && typeof entry.update === "object"
          ? (entry as {
              update: { update_id: number } & Record<string, unknown>;
              state: string;
            })
          : {
              update: entry as { update_id: number } & Record<string, unknown>,
              state,
            },
      );
      for (const { update, state: entryState } of entries)
        this.run(
          "INSERT OR IGNORE INTO updates VALUES (?,?,?,?)",
          update.update_id,
          JSON.stringify(update),
          now,
          entryState,
        );
      this.setState(
        "last_update_id",
        Math.max(
          Number(this.getState("last_update_id") ?? -1),
          ...entries.map((u) => u.update.update_id),
        ),
      );
      this.setState("last_poll_at", now);
    });
  }
  sendIntent(
    kind: string,
    ownerId: string,
    seq: number,
    topicId: number | null,
    payload: unknown = null,
  ): SendRow {
    this.run(
      "INSERT OR IGNORE INTO sends(owner_kind,owner_id,seq,topic_id,payload,state,created_at) VALUES (?,?,?,?,?,'pending',?)",
      kind,
      ownerId,
      seq,
      topicId,
      payload === null ? null : JSON.stringify(payload),
      Date.now(),
    );
    const row = this.get<SendRow>(
      "SELECT * FROM sends WHERE owner_kind=? AND owner_id=? AND seq=?",
      kind,
      ownerId,
      seq,
    );
    if (!row) throw Error("Missing send intent");
    return row;
  }
  beginSend(id: number): boolean {
    return this.transaction(() => {
      const row = this.get<SendRow>("SELECT * FROM sends WHERE id=?", id);
      if (!row || row.state === "done" || row.state === "failed") return false;
      if (row.attempts >= 2) {
        this.failSend(id);
        return false;
      }
      this.run(
        "UPDATE sends SET state='in_flight',attempts=attempts+1 WHERE id=?",
        id,
      );
      return true;
    });
  }
  finishSend(id: number, result: unknown): void {
    this.run(
      "UPDATE sends SET state='done',result=?,finished_at=? WHERE id=?",
      JSON.stringify(result),
      Date.now(),
      id,
    );
  }
  failSend(id: number): void {
    this.run(
      "UPDATE sends SET state='failed',finished_at=? WHERE id=?",
      Date.now(),
      id,
    );
  }
  prune(now = Date.now()): void {
    this.transaction(() => {
      this.run(
        "DELETE FROM sync_state WHERE key LIKE 'settings:%' AND COALESCE(json_extract(value,'$.createdAt'),0)<?",
        now - 7 * 86400000,
      );
      const ids = this.all<{ update_id: number }>(
        "SELECT update_id FROM updates u WHERE state IN ('processed','skipped') AND received_at<? AND NOT EXISTS (SELECT 1 FROM input_updates l JOIN inputs i ON i.id=l.input_id WHERE l.update_id=u.update_id AND (i.state IN ('assembling','pending','in_flight') OR (i.state='uncertain' AND NOT EXISTS (SELECT 1 FROM sends WHERE owner_kind='notice' AND owner_id='uncertain:'||i.id AND state='done'))))",
        now - 7 * 86400000,
      );
      for (const { update_id } of ids) {
        this.run("DELETE FROM input_updates WHERE update_id=?", update_id);
        this.run("DELETE FROM updates WHERE update_id=?", update_id);
      }
    });
  }
  close(): void {
    this.db.close();
  }
}
export { KeyedWorkers } from "../util/workers.js";
