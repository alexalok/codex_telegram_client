import type { Config } from "../config/index.js";
import { KeyedWorkers, type SendRow, type Store } from "../store/index.js";
import { BotApi, BotError } from "./api.js";
import { type Bucket, SendQueue } from "./queue.js";
export interface SendSpec {
  method: string;
  params: Record<string, unknown>;
  upload?: { field: string; path: string; filename?: string };
  lane?: 1 | 2;
}
export class Sender {
  readonly locks = new KeyedWorkers();
  onTopicMissing: (topicId: number) => Promise<void> = async () => {};
  constructor(
    readonly store: Store,
    readonly api: BotApi,
    readonly queue: SendQueue,
  ) {}
  async send<T>(
    kind: string,
    owner: string,
    seq: number,
    topicId: number | null,
    spec: SendSpec,
  ): Promise<T> {
    return this.locks.run(`${kind}:${owner}:${seq}`, async () => {
      const small = ["notice", "transcript", "get_reply", "progress"].includes(
        kind,
      );
      const row = this.store.sendIntent(
        kind,
        owner,
        seq,
        topicId,
        small ? spec : null,
      );
      if (row.state === "done") return JSON.parse(row.result ?? "null") as T;
      while (this.store.beginSend(row.id)) {
        try {
          const result = await this.queue.add({
            lane: spec.lane ?? 1,
            bucket: "sends",
            run: () => this.api.call<T>(spec.method, spec.params, spec.upload),
          });
          this.store.finishSend(row.id, result);
          return result as T;
        } catch (error) {
          if (
            error instanceof BotError &&
            error.topicMissing &&
            topicId !== null
          ) {
            await this.onTopicMissing(topicId);
            this.store.run(
              "UPDATE sends SET state='failed',finished_at=? WHERE id=?",
              Date.now(),
              row.id,
            );
            throw error;
          }
          // Two attempts total, including interrupted calls recovered on restart.
          const current = this.store.get<SendRow>(
            "SELECT * FROM sends WHERE id=?",
            row.id,
          );
          if (current?.attempts === 2) {
            this.store.run(
              "UPDATE sends SET state='failed',finished_at=? WHERE id=?",
              Date.now(),
              row.id,
            );
            throw error;
          }
        }
      }
      throw Error(`Send ${row.id} failed after two attempts`);
    });
  }
  async edit(
    topicId: number | null,
    messageId: number,
    revision: number,
    params: Record<string, unknown>,
  ): Promise<void> {
    await this.queue.add({
      lane: 3,
      bucket: "edits",
      key: `message:${messageId}`,
      revision,
      run: async () => {
        try {
          await this.api.call("editMessageText", {
            message_id: messageId,
            ...params,
          });
        } catch (error) {
          if (error instanceof BotError && error.notModified) return;
          if (
            error instanceof BotError &&
            error.topicMissing &&
            topicId !== null
          )
            await this.onTopicMissing(topicId);
          throw error;
        }
      },
    });
  }
  async action(
    method: string,
    params: Record<string, unknown>,
    lane: 1 | 2 | 3 | 4 = 2,
    key?: string,
  ): Promise<unknown> {
    const bucket: Bucket = lane === 4 ? "presence" : "edits";
    return this.queue.add({
      lane,
      bucket,
      ...(key ? { key } : {}),
      run: async () => {
        try {
          return await this.api.call(method, params);
        } catch (error) {
          if (error instanceof BotError && error.notModified) return true;
          throw error;
        }
      },
    });
  }
  async recoverSmall(): Promise<void> {
    for (const row of this.store.all<SendRow>(
      "SELECT * FROM sends WHERE state IN ('pending','in_flight') AND payload IS NOT NULL",
    )) {
      try {
        await this.send(
          row.owner_kind,
          row.owner_id,
          row.seq,
          row.topic_id,
          JSON.parse(row.payload ?? "null") as SendSpec,
        );
      } catch (error) {
        console.error("Send recovery failed", row.id, error);
      }
    }
  }
}
export function createSender(store: Store, config: Config): Sender {
  return new Sender(
    store,
    new BotApi(config.telegram.token, config.telegram.chat_id),
    new SendQueue({
      sends: config.telegram.group_messages_per_minute,
      edits: config.telegram.edits_per_minute,
      presence: config.telegram.presence_per_minute,
    }),
  );
}
