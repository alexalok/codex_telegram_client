import { KeyedWorkers, Store } from "../store/index.js";
import type { BotApi } from "./api.js";
import { type Message, service, type Update } from "./types.js";
export class Poller {
  readonly workers = new KeyedWorkers();
  private polling = false;
  onUpdate: (update: Update) => Promise<void> = async () => {};
  onSecret: (update: Update, requestId: number) => Promise<void> =
    async () => {};
  readonly skipped = new Map<
    number,
    { count: number; from: number; to: number }
  >();
  constructor(
    readonly store: Store,
    readonly api: BotApi,
    readonly allowedUsers: number[],
    readonly botId: number,
    readonly startedAt = Date.now(),
  ) {}
  allowed(update: Update): boolean {
    if (update.edited_message) return false;
    const message = update.message ?? update.callback_query?.message;
    const from = update.callback_query?.from ?? message?.from;
    return (
      !!message &&
      message.chat.id === this.api.chatId &&
      !!from &&
      this.allowedUsers.includes(from.id) &&
      !(update.message && service(update.message) && from.id === this.botId)
    );
  }
  async ingest(updates: Update[], drain: boolean): Promise<void> {
    const secrets: { update: Update; requestId: number }[] = [];
    this.store.transaction(() => {
      for (const update of updates) {
        if (
          this.store.get(
            "SELECT 1 FROM updates WHERE update_id=?",
            update.update_id,
          )
        )
          continue;
        let state = this.allowed(update) ? "new" : "processed";
        let persisted = update;
        const message = update.message;
        const secret = message?.reply_to_message?.message_id
          ? this.store.get<{ request_local_id: number }>(
              "SELECT request_local_id FROM secret_prompts WHERE message_id=?",
              message.reply_to_message.message_id,
            )
          : undefined;
        if (secret && message) {
          persisted = {
            update_id: update.update_id,
            message: {
              ...message,
              text: "[secret redacted]",
              caption: "[secret redacted]",
              entities: [],
              caption_entities: [],
            },
          };
          state = "processed";
          if (this.allowed(update))
            secrets.push({ update, requestId: secret.request_local_id });
        } else if (
          state === "new" &&
          drain &&
          message &&
          !service(message) &&
          message.date * 1000 < this.startedAt - 5000
        ) {
          state = "skipped";
          const key = message.message_thread_id ?? 0;
          const old = this.skipped.get(key);
          this.skipped.set(key, {
            count: (old?.count ?? 0) + 1,
            from: Math.min(old?.from ?? message.date, message.date),
            to: Math.max(old?.to ?? message.date, message.date),
          });
        }
        this.store.run(
          "INSERT INTO updates VALUES (?,?,?,?)",
          update.update_id,
          JSON.stringify(persisted),
          Date.now(),
          state,
        );
      }
      this.store.setState(
        "last_update_id",
        Math.max(
          Number(this.store.getState("last_update_id") ?? -1),
          ...updates.map((x) => x.update_id),
        ),
      );
      this.store.setState("last_poll_at", Date.now());
    });
    for (const { update, requestId } of secrets)
      await this.onSecret(update, requestId);
  }
  async drainStartup(): Promise<void> {
    for (;;) {
      const batch = await this.fetch(0);
      await this.ingest(batch, true);
      if (!batch.length) break;
    }
  }
  async process(): Promise<void> {
    const rows = this.store.all<{ json: string }>(
      "SELECT json FROM updates WHERE state='new' ORDER BY update_id",
    );
    const tasks = rows.map((row) => {
      const update = JSON.parse(row.json) as Update;
      const message = update.message ?? update.callback_query?.message;
      return this.workers.run(message?.message_thread_id ?? 0, async () => {
        if (
          this.store.get<{ state: string }>(
            "SELECT state FROM updates WHERE update_id=?",
            update.update_id,
          )?.state !== "new"
        )
          return;
        await this.onUpdate(update);
        this.store.run(
          "UPDATE updates SET state='processed' WHERE update_id=?",
          update.update_id,
        );
      });
    });
    await Promise.all(tasks);
  }
  private fetch(timeout: number): Promise<Update[]> {
    return this.api.call("getUpdates", {
      offset: Number(this.store.getState("last_update_id") ?? -1) + 1,
      limit: 100,
      timeout,
      allowed_updates: ["message", "callback_query"],
    });
  }
  async run(signal: AbortSignal): Promise<void> {
    if (this.polling) throw Error("Poller already running");
    this.polling = true;
    try {
      while (!signal.aborted) {
        const batch = await this.fetch(50);
        await this.ingest(batch, false);
        void this.process().catch((error) =>
          console.error("Update processing failed", error),
        );
      }
    } finally {
      this.polling = false;
    }
  }
}
export function topicKey(message: Message): number {
  return message.message_thread_id ?? 0;
}
