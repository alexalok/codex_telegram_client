import { setTimeout as delay } from "node:timers/promises";
import { SECRET_MARKER } from "../requests/index.js";
import { KeyedWorkers, type Store } from "../store/index.js";
import { type BotApi, BotError } from "./api.js";
import { service, topicThreadId, type Update } from "./types.js";
export const topicKey = topicThreadId;
export class PollingConflict extends Error {
  constructor(description: string) {
    super(`Telegram polling conflict: ${description}; stopping`);
  }
}
export class Poller {
  readonly workers = new KeyedWorkers();
  private polling = false;
  private drainSecrets: { update: Update; requestId: number }[] = [];
  private processing = new Set<number>();
  private otherChats = new Set<number>();
  onUpdate: (update: Update) => Promise<void> = async () => {};
  onSecret: (update: Update, requestId: number) => Promise<void> =
    async () => {};
  readonly skipped = new Map<
    number,
    { count: number; from: number; to: number }
  >();
  readonly previousPollAt: number;
  constructor(
    readonly store: Store,
    readonly api: BotApi,
    readonly allowedUsers: number[],
    readonly botId: number,
    readonly startedAt = Date.now(),
  ) {
    const existingCounts = JSON.parse(
      store.getState("downtime_counts") ?? "[]",
    ) as unknown[];
    this.previousPollAt = Number(
      existingCounts.length
        ? (store.getState("downtime_previous_poll") ?? startedAt)
        : (store.getState("last_poll_at") ?? startedAt),
    );
    if (!existingCounts.length) {
      store.setState("downtime_batch", startedAt);
      store.setState("downtime_previous_poll", this.previousPollAt);
    }
    for (const [key, value] of JSON.parse(
      store.getState("downtime_counts") ?? "[]",
    ) as [number, { count: number; from: number; to: number }][])
      this.skipped.set(key, value);
  }
  allowed(update: Update): boolean {
    if (update.edited_message) return false;
    const message = update.message ?? update.callback_query?.message;
    const from = update.callback_query?.from ?? message?.from;
    if (
      message &&
      message.chat.id !== this.api.chatId &&
      !this.otherChats.has(message.chat.id)
    ) {
      this.otherChats.add(message.chat.id);
      console.warn("Ignoring other Telegram chat", message.chat.id);
    }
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
      const entries = [];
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
        const message = update.message ?? update.edited_message;
        const secret = message?.reply_to_message?.message_id
          ? this.store.get<{ request_local_id: number }>(
              "SELECT request_local_id FROM secret_prompts WHERE message_id=?",
              message.reply_to_message.message_id,
            )
          : undefined;
        const marked =
          message?.reply_to_message?.from?.id === this.botId &&
          message.reply_to_message.text?.includes(SECRET_MARKER);
        if ((secret || marked) && message) {
          const redacted = {
            ...message,
            text: "[secret redacted]",
            caption: "[secret redacted]",
            entities: [],
            caption_entities: [],
          };
          persisted = update.edited_message
            ? { update_id: update.update_id, edited_message: redacted }
            : { update_id: update.update_id, message: redacted };
          state = "processed";
          if (this.allowed(update))
            secrets.push({ update, requestId: secret?.request_local_id ?? -1 });
        } else if (
          state === "new" &&
          drain &&
          message &&
          !service(message) &&
          message.date * 1000 < this.startedAt - 5000
        ) {
          state = "skipped";
          const key = topicKey(message);
          const old = this.skipped.get(key);
          this.skipped.set(key, {
            count: (old?.count ?? 0) + 1,
            from: Math.min(old?.from ?? message.date, message.date),
            to: Math.max(old?.to ?? message.date, message.date),
          });
        }
        entries.push({ update: { ...persisted }, state });
      }
      this.store.journal(entries);
      this.store.setState("downtime_counts", JSON.stringify([...this.skipped]));
    });
    if (drain) {
      this.drainSecrets.push(...secrets);
      return;
    }
    for (const { update, requestId } of secrets)
      try {
        await this.onSecret(update, requestId);
      } catch (error) {
        console.error("Secret reply handling failed", String(error));
      }
  }
  async drainStartup(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const batch = await this.fetch(0, signal);
      await this.ingest(batch, true);
      if (!batch.length) break;
    }
    for (const { update, requestId } of this.drainSecrets.splice(0))
      try {
        await this.onSecret(update, requestId);
      } catch (error) {
        console.error("Secret drain failed", String(error));
      }
  }
  async process(): Promise<void> {
    const rows = this.store.all<{ json: string }>(
      "SELECT json FROM updates WHERE state='new' ORDER BY update_id",
    );
    await Promise.all(
      rows.map((row) => {
        const update = JSON.parse(row.json) as Update;
        if (this.processing.has(update.update_id)) return Promise.resolve();
        this.processing.add(update.update_id);
        return this.workers.run(
          topicKey(update.message ?? update.callback_query?.message),
          async () => {
            try {
              if (
                this.store.get<{ state: string }>(
                  "SELECT state FROM updates WHERE update_id=?",
                  update.update_id,
                )?.state !== "new"
              )
                return;
              await this.onUpdate(update);
            } catch (error) {
              console.error(
                "Telegram update failed",
                update.update_id,
                String(error),
              );
            } finally {
              this.store.run(
                "UPDATE updates SET state='processed' WHERE update_id=? AND state='new'",
                update.update_id,
              );
              this.processing.delete(update.update_id);
            }
          },
        );
      }),
    );
  }
  private async fetch(
    timeout: number,
    signal?: AbortSignal,
  ): Promise<Update[]> {
    try {
      return await this.api.call<Update[]>(
        "getUpdates",
        {
          offset: Number(this.store.getState("last_update_id") ?? -1) + 1,
          limit: 100,
          timeout,
          allowed_updates: ["message", "callback_query"],
        },
        undefined,
        signal,
      );
    } catch (error) {
      if (error instanceof BotError && error.code === 409)
        throw new PollingConflict(error.message);
      throw error;
    }
  }
  async run(signal: AbortSignal): Promise<void> {
    if (this.polling) throw Error("Poller already running");
    this.polling = true;
    let backoff = 1000;
    try {
      while (!signal.aborted) {
        try {
          const batch = await this.fetch(50, signal);
          await this.ingest(batch, false);
          backoff = 1000;
          void this.process().catch((error) =>
            console.error("Update workers failed", String(error)),
          );
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof PollingConflict) throw error;
          const wait =
            error instanceof BotError && error.code === 429
              ? Math.max(1, error.retryAfter) * 1000
              : backoff;
          console.error("Telegram polling retry", String(error));
          try {
            await delay(wait, undefined, { signal });
          } catch {
            return;
          }
          backoff = Math.min(60000, backoff * 2);
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
