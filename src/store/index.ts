import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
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
  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
    );
    const version = Number(this.get("PRAGMA user_version")?.user_version ?? 0);
    migrations.slice(version).forEach((sql, index) =>
      this.transaction(() => {
        this.db.exec(sql);
        this.db.exec(`PRAGMA user_version=${version + index + 1}`);
      }),
    );
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }
  get<T = Row>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T = Row>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }
  transaction<T>(fn: () => T): T {
    const name = `ctc_${this.depth++}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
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
    updates: ({ update_id: number } & Record<string, unknown>)[],
    now = Date.now(),
    state = "new",
  ): void {
    this.transaction(() => {
      for (const update of updates)
        this.run(
          "INSERT OR IGNORE INTO updates VALUES (?,?,?,?)",
          update.update_id,
          JSON.stringify(update),
          now,
          state,
        );
      this.setState(
        "last_update_id",
        Math.max(
          Number(this.getState("last_update_id") ?? -1),
          ...updates.map((u) => u.update_id),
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
        this.run(
          "UPDATE sends SET state='failed',finished_at=? WHERE id=?",
          Date.now(),
          id,
        );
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
  prune(now = Date.now()): void {
    this.transaction(() => {
      this.run(
        "DELETE FROM input_updates WHERE update_id IN (SELECT update_id FROM updates WHERE state IN ('processed','skipped') AND received_at<?)",
        now - 7 * 86400000,
      );
      this.run(
        "DELETE FROM updates WHERE state IN ('processed','skipped') AND received_at<?",
        now - 7 * 86400000,
      );
    });
  }
  close(): void {
    this.db.close();
  }
}
export class KeyedWorkers {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string | number, work: () => Promise<T>): Promise<T> {
    const k = String(key);
    const result = (this.tails.get(k) ?? Promise.resolve())
      .catch(() => {})
      .then(work);
    this.tails.set(k, result);
    void result
      .finally(() => {
        if (this.tails.get(k) === result) this.tails.delete(k);
      })
      .catch(() => {});
    return result;
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.tails.values()]);
  }
}
