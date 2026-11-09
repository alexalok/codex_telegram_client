import { createHash } from "node:crypto";
import { type CodexClient, DeferredRpcError } from "../codex/client.js";
import type { ServerNotification } from "../codex/generated/ServerNotification.js";
import type { ThreadItem } from "../codex/generated/v2/ThreadItem.js";
import type { ThreadItemsListResponse } from "../codex/generated/v2/ThreadItemsListResponse.js";
import type { ThreadTurnsListResponse } from "../codex/generated/v2/ThreadTurnsListResponse.js";
import type { Turn } from "../codex/generated/v2/Turn.js";
import type { Config } from "../config/index.js";
import { type Chunk, escapeHtml, renderMarkdown } from "../render/index.js";
import { KeyedWorkers, type SendRow, type Store } from "../store/index.js";
import type { Sync, Topic } from "../sync/index.js";
import { BotError } from "../telegram/api.js";
import type { Sender } from "../telegram/sender.js";

type AgentMessage = Extract<ThreadItem, { type: "agentMessage" }>;
interface TurnRow {
  turn_id: string;
  thread_id: string;
  started_by: string;
  mode: "phase" | "fallback" | null;
  progress_message_id: number | null;
  started_at: number;
  completed_at: number | null;
  status: string | null;
  finalize_pending: number;
}
interface Rendered {
  item_id: string;
  thread_id: string;
  turn_id: string;
  send_ids: string;
  message_ids: string;
  last_text_hash: string;
  revision: number;
  finalized_at: number | null;
}
interface Memory {
  threadId: string;
  turn: Turn;
  items: Map<string, ThreadItem>;
  headline: string;
  headlineItemId: string | null;
  safeHeadlines: Map<string, string>;
  actions: Map<string, string>;
  progressRevision: number;
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const numbers = (json: string) => JSON.parse(json) as number[];
const time = (seconds: number | null | undefined, fallback = Date.now()) =>
  seconds == null ? fallback : seconds * 1000;

export class Outputs {
  /** These hooks receive Markdown, and run only for final answer items. */
  transformFinal: (
    topic: Topic,
    itemId: string,
    text: string,
  ) => Promise<string> = async (_topic, _itemId, text) => text;
  deliverMedia: (
    topic: Topic,
    itemId: string,
    messageId: number,
  ) => Promise<void> = async () => {};
  private readonly workers = new KeyedWorkers();
  private readonly memory = new Map<string, Memory>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastEdit = new Map<string, number>();
  private closed = false;
  constructor(
    readonly store: Store,
    readonly codex: CodexClient,
    readonly sender: Sender,
    readonly sync: Sync,
    readonly config: Config,
  ) {}

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
  daemon(notification: ServerNotification): Promise<void> {
    const params = notification.params;
    if (
      this.closed ||
      !("threadId" in params) ||
      typeof params.threadId !== "string"
    )
      return Promise.resolve();
    const threadId = params.threadId;
    return this.workers.run(threadId, async () => {
      if (this.closed) return;
      const topic = this.sync.byThread(threadId);
      if (!this.usable(topic)) return;
      try {
        await this.notification(topic, notification);
      } catch (error) {
        if (!(error instanceof DeferredRpcError)) throw error;
      }
    });
  }
  private usable(topic: Topic | undefined): topic is Topic {
    return (
      !!topic?.thread_id &&
      !topic.orphaned &&
      !topic.codex_archived &&
      topic.desired_archived !== 1 &&
      topic.message_thread_id !== null
    );
  }
  private row(id: string): TurnRow {
    const row = this.store.get<TurnRow>(
      "SELECT * FROM turns WHERE turn_id=?",
      id,
    );
    if (!row) throw Error(`Missing output turn ${id}`);
    return row;
  }
  private ensure(threadId: string, id: string, incoming?: Turn): Memory {
    let state = this.memory.get(id);
    if (!state) {
      const turn: Turn = incoming ?? {
        id,
        rootTurnId: null,
        items: [],
        itemsView: "notLoaded",
        status: "inProgress",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      };
      state = {
        threadId,
        turn,
        items: new Map(),
        headline: "",
        headlineItemId: null,
        safeHeadlines: new Map(),
        actions: new Map(),
        progressRevision: Date.now(),
      };
      this.memory.set(id, state);
    }
    this.store.run(
      "INSERT OR IGNORE INTO turns(turn_id,thread_id,started_by,started_at,status) VALUES (?,?,?,?,?)",
      id,
      threadId,
      this.local(id, incoming?.items ?? []) ? "telegram" : "external",
      time(incoming?.startedAt),
      incoming?.status ?? "inProgress",
    );
    if (incoming) {
      state.turn = incoming;
      for (const item of incoming.items ?? []) {
        state.items.set(item.id, item);
        this.observe(state, item, incoming.status !== "inProgress");
      }
    }
    return state;
  }
  private local(turnId: string, items: ThreadItem[]): boolean {
    if (this.store.get("SELECT id FROM inputs WHERE turn_id=? LIMIT 1", turnId))
      return true;
    return items.some(
      (item) =>
        item.type === "userMessage" &&
        item.clientId &&
        this.store.get(
          "SELECT id FROM inputs WHERE client_user_message_id=?",
          item.clientId,
        ),
    );
  }
  private headline(
    state: Memory,
    itemId: string,
    text: string,
    safe = false,
  ): void {
    state.headline = text;
    state.headlineItemId = itemId;
    if (safe && text.trim() && state.safeHeadlines.get(itemId) !== text) {
      state.safeHeadlines.delete(itemId);
      state.safeHeadlines.set(itemId, text);
    }
  }
  private safeHeadline(state: Memory): string {
    return [...state.safeHeadlines.values()].at(-1) || "Done.";
  }
  private observe(state: Memory, item: ThreadItem, completed = false): void {
    if (item.type === "userMessage" && this.local(state.turn.id, [item]))
      this.store.run(
        "UPDATE turns SET started_by='telegram' WHERE turn_id=?",
        state.turn.id,
      );
    if (item.type === "agentMessage" && completed)
      this.store.run(
        "UPDATE turns SET mode=CASE WHEN mode='phase' OR ?='phase' THEN 'phase' ELSE 'fallback' END WHERE turn_id=?",
        item.phase === null ? "fallback" : "phase",
        state.turn.id,
      );
    if (item.type === "agentMessage" && item.phase === "commentary")
      this.headline(state, item.id, item.text, true);
    if (item.type === "reasoning" && item.summary.length)
      this.headline(state, item.id, item.summary.join("\n"), true);
    if (
      completed &&
      item.type !== "agentMessage" &&
      item.type !== "userMessage" &&
      item.type !== "reasoning"
    )
      this.action(state, item);
  }
  private async notification(
    topic: Topic,
    event: ServerNotification,
  ): Promise<void> {
    switch (event.method) {
      case "turn/started": {
        const state = this.ensure(
          event.params.threadId,
          event.params.turn.id,
          event.params.turn,
        );
        await this.progress(topic, state);
        for (const item of state.items.values())
          if (item.type === "userMessage") await this.quote(topic, state, item);
        return;
      }
      case "item/started":
      case "item/completed": {
        const { threadId, turnId, item } = event.params;
        const state = this.ensure(threadId, turnId);
        if (this.row(turnId).completed_at !== null) return;
        state.items.set(item.id, item);
        this.observe(state, item, event.method === "item/completed");
        if (item.type === "userMessage") {
          await this.progress(topic, state);
          await this.quote(topic, state, item);
          return;
        }
        if (item.type === "agentMessage") {
          if (item.phase === "final_answer") {
            if (event.method === "item/completed")
              await this.finalize(topic, state, item);
            else await this.placeholder(topic, state, item);
          } else {
            this.headline(
              state,
              item.id,
              item.text,
              item.phase === "commentary",
            );
            await this.progress(topic, state);
          }
        } else {
          if (item.type === "reasoning")
            this.headline(state, item.id, item.summary.join("\n"), true);
          else this.action(state, item);
          await this.progress(topic, state);
        }
        return;
      }
      case "item/agentMessage/delta": {
        const { threadId, turnId, itemId, delta } = event.params;
        const state = this.ensure(threadId, turnId);
        if (this.row(turnId).completed_at !== null) return;
        const item = state.items.get(itemId);
        if (item?.type !== "agentMessage") return; // Completion/history supplies missed starts.
        item.text += delta;
        if (item.phase === "final_answer")
          this.schedule(itemId, state, () => this.stream(topic, state, item));
        else {
          this.headline(state, item.id, item.text, item.phase === "commentary");
          await this.progress(topic, state);
        }
        return;
      }
      case "item/reasoning/summaryTextDelta": {
        const state = this.ensure(event.params.threadId, event.params.turnId);
        if (this.row(state.turn.id).completed_at !== null) return;
        this.headline(
          state,
          event.params.itemId,
          (
            (state.safeHeadlines.get(event.params.itemId) ?? "") +
            event.params.delta
          ).slice(-1000),
          true,
        );
        await this.progress(topic, state);
        return;
      }
      case "item/commandExecution/outputDelta": {
        const state = this.ensure(event.params.threadId, event.params.turnId);
        if (this.row(state.turn.id).completed_at !== null) return;
        const label =
          event.params.delta.trim().split("\n").at(-1) || "Command running";
        state.actions.set(event.params.itemId, label);
        this.headline(state, event.params.itemId, label, true);
        await this.progress(topic, state);
        return;
      }
      case "turn/plan/updated": {
        const state = this.ensure(event.params.threadId, event.params.turnId);
        if (this.row(state.turn.id).completed_at !== null) return;
        if (event.params.explanation)
          this.headline(state, "plan", event.params.explanation, true);
        for (const [i, step] of event.params.plan.entries())
          state.actions.set(`plan:${i}`, `${step.status}: ${step.step}`);
        await this.progress(topic, state);
        return;
      }
      case "turn/completed": {
        const prior = this.store.get<TurnRow>(
          "SELECT * FROM turns WHERE turn_id=?",
          event.params.turn.id,
        );
        if (
          prior?.completed_at !== null &&
          prior?.completed_at !== undefined &&
          prior.status === event.params.turn.status &&
          !this.needsRecovery(prior) &&
          (topic.last_activity_at ?? 0) >= prior.completed_at
        )
          return;
        const state = this.ensure(event.params.threadId, event.params.turn.id, {
          ...event.params.turn,
          items: [],
        });
        this.recordCompletion(state);
        const stored = await this.readItems(
          event.params.threadId,
          event.params.turn,
        );
        // An authoritative live completed item wins over a lagging history read.
        state.items = new Map([
          ...stored.map((item) => [item.id, item] as const),
          ...state.items,
          ...event.params.turn.items.map((item) => [item.id, item] as const),
        ]);
        for (const item of state.items.values())
          this.observe(state, item, true);
        await this.complete(topic, state);
        return;
      }
      case "error":
        if (event.params.willRetry) {
          const state = this.ensure(event.params.threadId, event.params.turnId);
          this.headline(
            state,
            "retry",
            `Retrying… ${this.redact(event.params.error.message)}`,
          );
          await this.progress(topic, state);
          return;
        }
        await this.notice(
          topic,
          `error:${event.params.turnId}:${hash(event.params.error.message)}`,
          this.redact(event.params.error.message),
        );
        return;
      case "model/rerouted":
        await this.notice(
          topic,
          `reroute:${event.params.turnId}:${event.params.toModel}`,
          `Model changed from ${event.params.fromModel} to ${event.params.toModel}.`,
        );
        return;
    }
  }
  private action(state: Memory, item: ThreadItem): void {
    let label: string | undefined;
    switch (item.type) {
      case "commandExecution":
        label = item.command;
        break;
      case "fileChange":
        label = `Files: ${item.changes.map((change) => change.path).join(", ")}`;
        break;
      case "mcpToolCall":
        label = `${item.server}: ${item.tool}`;
        break;
      case "dynamicToolCall":
        label = item.tool;
        break;
      case "plan":
        label = item.text;
        break;
      case "webSearch":
        label = "Web search";
        break;
      case "imageGeneration":
        label = "Generating image";
        break;
      case "imageView":
        label = `Viewing ${item.path}`;
        break;
    }
    if (label) {
      state.actions.set(item.id, label);
      this.headline(state, item.id, label, true);
    }
    while (state.actions.size > 8) {
      const first = state.actions.keys().next().value;
      if (first !== undefined) state.actions.delete(first);
    }
  }
  private async quote(
    topic: Topic,
    state: Memory,
    item: Extract<ThreadItem, { type: "userMessage" }>,
  ): Promise<void> {
    this.observe(state, item);
    if (
      !this.config.sync.mirror_external_turns ||
      this.row(state.turn.id).started_by === "telegram"
    )
      return;
    const text = item.content
      .filter((input) => input.type === "text")
      .map((input) => input.text)
      .join("\n");
    if (!text) return;
    const source = (
      await this.codex.call("thread/read", {
        threadId: state.threadId,
        includeTurns: false,
      })
    ).thread.source;
    const label =
      source === "appServer"
        ? "app"
        : source === "cli"
          ? "CLI"
          : source === "vscode"
            ? "VS Code"
            : "external";
    await this.notice(
      topic,
      `external:${state.turn.id}`,
      `**${label}**\n${text
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")}`,
      2,
    );
  }
  private async notice(
    topic: Topic,
    owner: string,
    markdown: string,
    lane: 1 | 2 = 1,
  ): Promise<void> {
    for (const [seq, chunk] of renderMarkdown(markdown).entries())
      await this.sender.send("notice", owner, seq, topic.id, {
        method: "sendMessage",
        params: {
          message_thread_id: topic.message_thread_id,
          text: chunk.html,
          parse_mode: "HTML",
        },
        lane,
      });
  }
  private redact(text: string): string {
    for (const secret of [
      this.config.telegram.token,
      this.config.voice.api_key,
    ])
      if (secret) text = text.replaceAll(secret, "[redacted]");
    return text
      .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/\bsk-[\w-]+/g, "[redacted]")
      .replace(
        /((?:api[_-]?key|access[_-]?token|token)\s*[=:]\s*)[^\s,;]+/gi,
        "$1[redacted]",
      );
  }
  private renderRow(state: Memory, item: AgentMessage): Rendered {
    this.store.run(
      "INSERT OR IGNORE INTO rendered_items(item_id,thread_id,turn_id) VALUES (?,?,?)",
      item.id,
      state.threadId,
      state.turn.id,
    );
    const row = this.store.get<Rendered>(
      "SELECT * FROM rendered_items WHERE item_id=?",
      item.id,
    );
    if (!row) throw Error(`Missing rendered item ${item.id}`);
    return row;
  }
  private async message(
    topic: Topic,
    state: Memory,
    item: AgentMessage,
    seq: number,
    chunk: Chunk,
  ): Promise<number> {
    let row = this.renderRow(state, item);
    let messageIds = numbers(row.message_ids);
    if (messageIds[seq] !== undefined) return messageIds[seq];
    this.store.transaction(() => {
      row = this.renderRow(state, item);
      const ids = numbers(row.send_ids);
      const intent = this.store.sendIntent(
        "final_item",
        item.id,
        seq,
        topic.id,
      );
      ids[seq] = intent.id;
      this.store.run(
        "UPDATE rendered_items SET send_ids=? WHERE item_id=?",
        JSON.stringify(ids),
        item.id,
      );
    });
    const result = await this.sender.send<{ message_id: number }>(
      "final_item",
      item.id,
      seq,
      topic.id,
      {
        method: "sendMessage",
        params: {
          message_thread_id: topic.message_thread_id,
          text: chunk.html,
          parse_mode: "HTML",
        },
        lane: 1,
      },
    );
    if (!Number.isSafeInteger(result?.message_id))
      throw Error("Telegram final send returned no message_id");
    row = this.renderRow(state, item);
    messageIds = numbers(row.message_ids);
    messageIds[seq] = result.message_id;
    this.store.run(
      "UPDATE rendered_items SET message_ids=? WHERE item_id=?",
      JSON.stringify(messageIds),
      item.id,
    );
    return result.message_id;
  }
  private async placeholder(
    topic: Topic,
    state: Memory,
    item: AgentMessage,
  ): Promise<void> {
    const row = this.renderRow(state, item);
    if (row.finalized_at !== null) return;
    await this.message(topic, state, item, 0, { html: "…", text: "…" });
    this.lastEdit.set(item.id, Date.now());
  }
  private revision(itemId: string): number {
    this.store.run(
      "UPDATE rendered_items SET revision=revision+1 WHERE item_id=?",
      itemId,
    );
    return (
      this.store.get<{ revision: number }>(
        "SELECT revision FROM rendered_items WHERE item_id=?",
        itemId,
      )?.revision ?? 1
    );
  }
  private async stream(
    topic: Topic,
    state: Memory,
    item: AgentMessage,
  ): Promise<void> {
    const row = this.renderRow(state, item);
    if (
      row.finalized_at !== null ||
      this.row(state.turn.id).completed_at !== null
    )
      return;
    const chunk = renderMarkdown(item.text)[0];
    const id = numbers(row.message_ids)[0];
    if (!chunk || id === undefined) return;
    await this.sender.edit(topic.id, id, this.revision(item.id), {
      text: chunk.html,
      parse_mode: "HTML",
    });
    this.lastEdit.set(item.id, Date.now());
  }
  private interval(): number {
    const live = Number(
      this.store.get(
        "SELECT (SELECT COUNT(*) FROM rendered_items r JOIN turns t ON t.turn_id=r.turn_id WHERE r.finalized_at IS NULL AND t.completed_at IS NULL)+(SELECT COUNT(*) FROM turns WHERE completed_at IS NULL AND progress_message_id IS NOT NULL) AS n",
      )?.n ?? 1,
    );
    return Math.max(
      this.config.telegram.stream_edit_interval_ms,
      (60000 * Math.max(1, live)) / this.config.telegram.edits_per_minute,
    );
  }
  private schedule(
    key: string,
    state: Memory,
    work: () => Promise<void>,
  ): void {
    if (this.timers.has(key) || this.closed) return;
    const wait = Math.max(
      0,
      (this.lastEdit.get(key) ?? Date.now()) + this.interval() - Date.now(),
    );
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.workers
        .run(state.threadId, async () => {
          if (
            this.closed ||
            !this.usable(this.sync.byThread(state.threadId)) ||
            this.row(state.turn.id).completed_at !== null
          )
            return;
          if (Date.now() < (this.lastEdit.get(key) ?? 0) + this.interval()) {
            this.schedule(key, state, work);
            return;
          }
          await work();
        })
        .catch((error) =>
          console.error(
            "Output streaming edit failed",
            this.redact(String(error)),
          ),
        );
    }, wait);
    timer.unref();
    this.timers.set(key, timer);
  }
  private cancel(key: string): void {
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
  }
  private progressHtml(state: Memory): string {
    const headline = this.redact(
      state.headline.trim().split("\n")[0] ?? "Working…",
    ).slice(0, 500);
    const actions = [...state.actions.values()]
      .slice(-8)
      .map((line) => escapeHtml(this.redact(line).slice(0, 180)));
    return `${escapeHtml(headline || "Working…")}${actions.length ? `\n<blockquote expandable>${actions.join("\n")}</blockquote>` : ""}`;
  }
  private async progress(topic: Topic, state: Memory): Promise<void> {
    if (
      this.config.telegram.progress === "off" ||
      (!this.config.sync.mirror_external_turns &&
        this.row(state.turn.id).started_by !== "telegram") ||
      this.row(state.turn.id).completed_at !== null
    )
      return;
    if (
      this.store.get(
        "SELECT 1 FROM sends WHERE owner_kind='progress' AND owner_id=? AND state='failed'",
        state.turn.id,
      )
    )
      return;
    let row = this.row(state.turn.id);
    const key = `progress:${state.turn.id}`;
    if (row.progress_message_id === null) {
      let sent: { message_id: number };
      try {
        sent = await this.sender.send<{ message_id: number }>(
          "progress",
          state.turn.id,
          0,
          topic.id,
          {
            method: "sendMessage",
            params: {
              message_thread_id: topic.message_thread_id,
              text: this.progressHtml(state),
              parse_mode: "HTML",
            },
            lane: 2,
          },
        );
      } catch (error) {
        console.error(
          "Progress delivery failed; skipping progress",
          state.turn.id,
          this.redact(String(error)),
        );
        return;
      }
      this.store.run(
        "UPDATE turns SET progress_message_id=? WHERE turn_id=?",
        sent.message_id,
        state.turn.id,
      );
      this.lastEdit.set(key, Date.now());
    } else
      this.schedule(key, state, async () => {
        row = this.row(state.turn.id);
        if (row.progress_message_id === null) return;
        await this.sender.edit(
          topic.id,
          row.progress_message_id,
          ++state.progressRevision,
          { text: this.progressHtml(state), parse_mode: "HTML" },
        );
        this.lastEdit.set(key, Date.now());
      });
  }
  private recordCompletion(state: Memory): void {
    if (state.turn.status === "inProgress") return;
    this.store.transaction(() => {
      const hasFinal = !!this.store.get(
        "SELECT item_id FROM rendered_items WHERE turn_id=? AND finalized_at IS NOT NULL LIMIT 1",
        state.turn.id,
      );
      this.store.run(
        "UPDATE turns SET completed_at=?,status=?,finalize_pending=? WHERE turn_id=?",
        time(state.turn.completedAt),
        state.turn.status,
        Number(state.turn.status === "completed" && !hasFinal),
        state.turn.id,
      );
    });
    this.cancel(`progress:${state.turn.id}`);
    for (const item of state.items.values()) this.cancel(item.id);
  }
  private async finalize(
    topic: Topic,
    state: Memory,
    item: AgentMessage,
  ): Promise<void> {
    state.safeHeadlines.delete(item.id);
    if (state.headlineItemId === item.id) {
      state.headline = this.safeHeadline(state);
      state.headlineItemId = null;
      const progressId = this.row(state.turn.id).progress_message_id;
      this.cancel(`progress:${state.turn.id}`);
      if (progressId !== null && this.config.telegram.progress !== "off") {
        try {
          await this.sender.edit(
            topic.id,
            progressId,
            ++state.progressRevision,
            {
              text: this.progressHtml(state),
              parse_mode: "HTML",
            },
          );
        } catch (error) {
          console.error(
            "Progress answer cleanup failed",
            this.redact(String(error)),
          );
        }
        this.lastEdit.set(`progress:${state.turn.id}`, Date.now());
      }
    }
    let row = this.renderRow(state, item);
    if (row.finalized_at !== null) return;
    this.cancel(item.id);
    try {
      const chunks = renderMarkdown(
        await this.transformFinal(topic, item.id, item.text),
      );
      const revision = this.revision(item.id);
      const ids: number[] = [];
      for (const [seq, chunk] of chunks.entries()) {
        const existing =
          numbers(this.renderRow(state, item).message_ids)[seq] !== undefined ||
          !!this.store.get(
            "SELECT 1 FROM sends WHERE owner_kind='final_item' AND owner_id=? AND seq=? AND state='done'",
            item.id,
            seq,
          );
        const id = await this.message(topic, state, item, seq, chunk);
        ids.push(id);
        if (existing) {
          try {
            await this.sender.edit(
              topic.id,
              id,
              revision,
              {
                text: chunk.html,
                parse_mode: "HTML",
              },
              1,
            );
          } catch (error) {
            if (
              !(error instanceof BotError) ||
              error.code !== 400 ||
              !/message to edit not found/i.test(error.message)
            )
              throw error;
            // A user-deleted answer stays deleted; finish bookkeeping instead of retrying forever.
            console.warn(
              "Final message was deleted; marking finalized",
              item.id,
              id,
            );
          }
        }
      }
      row = this.renderRow(state, item);
      for (const extra of numbers(row.message_ids).slice(chunks.length))
        await this.sender.action("deleteMessage", { message_id: extra }, 3);
      if (ids[0] !== undefined) await this.deliverMedia(topic, item.id, ids[0]);
      this.store.transaction(() => {
        this.store.run(
          "UPDATE rendered_items SET message_ids=?,last_text_hash=?,finalized_at=? WHERE item_id=?",
          JSON.stringify(ids),
          hash(JSON.stringify(chunks)),
          Date.now(),
          item.id,
        );
        this.store.run(
          "UPDATE turns SET finalize_pending=0 WHERE turn_id=?",
          state.turn.id,
        );
      });
    } catch (error) {
      console.error(
        "Final output delivery failed",
        item.id,
        this.redact(String(error)),
      );
      try {
        await this.notice(
          topic,
          `failed-final:${item.id}`,
          "An answer could not be delivered. See /status for failed sends.",
        );
      } catch (noticeError) {
        console.error(
          "Output failure notice failed",
          this.redact(String(noticeError)),
        );
      }
      throw error;
    }
  }
  private async complete(topic: Topic, state: Memory): Promise<void> {
    this.recordCompletion(state);
    try {
      if (state.turn.status === "completed") {
        const agents = [...state.items.values()].filter(
          (item): item is AgentMessage => item.type === "agentMessage",
        );
        if (this.row(state.turn.id).mode === "phase")
          for (const item of agents)
            if (item.phase === "final_answer")
              await this.finalize(topic, state, item);
        const finalized = this.store.get(
          "SELECT item_id FROM rendered_items WHERE turn_id=? AND finalized_at IS NOT NULL LIMIT 1",
          state.turn.id,
        );
        if (!finalized) {
          // Null/partial mixing remains unverified: use the specified last-item fallback.
          const last = agents.findLast((item) => item.phase !== "commentary");
          if (last) await this.finalize(topic, state, last);
          else
            this.store.run(
              "UPDATE turns SET finalize_pending=0 WHERE turn_id=?",
              state.turn.id,
            );
        }
      } else {
        for (const rendered of this.store.all<Rendered>(
          "SELECT * FROM rendered_items WHERE turn_id=? AND finalized_at IS NULL",
          state.turn.id,
        ))
          for (const id of numbers(rendered.message_ids))
            await this.sender.action("deleteMessage", { message_id: id }, 3);
        await this.notice(
          topic,
          `turn-status:${state.turn.id}`,
          `Turn ${state.turn.status}${state.turn.error?.message && !this.store.get("SELECT 1 FROM sends WHERE owner_kind='notice' AND owner_id=? AND state='done'", `error:${state.turn.id}:${hash(state.turn.error.message)}`) ? `: ${this.redact(state.turn.error.message)}` : "."}`,
        );
      }
      for (const rendered of this.store.all<Rendered>(
        "SELECT r.* FROM rendered_items r WHERE r.turn_id=? AND EXISTS (SELECT 1 FROM output_media m WHERE m.item_id=r.item_id AND m.state NOT IN ('done','failed'))",
        state.turn.id,
      )) {
        const first = numbers(rendered.message_ids)[0];
        if (first !== undefined)
          await this.deliverMedia(topic, rendered.item_id, first);
      }
    } finally {
      const row = this.row(state.turn.id);
      try {
        const progressSend = this.store.get<SendRow>(
          "SELECT * FROM sends WHERE owner_kind='progress' AND owner_id=? AND seq=0",
          state.turn.id,
        );
        const progressId =
          row.progress_message_id ??
          (progressSend?.state === "done"
            ? (
                JSON.parse(progressSend.result ?? "{}") as {
                  message_id?: number;
                }
              ).message_id
            : undefined);
        if (progressId !== undefined && progressId !== null) {
          if (this.config.telegram.progress_keep === "delete") {
            try {
              await this.sender.action(
                "deleteMessage",
                { message_id: progressId },
                3,
              );
            } catch (error) {
              console.error(
                "Progress deletion failed",
                this.redact(String(error)),
              );
            }
          } else
            await this.sender.edit(
              topic.id,
              progressId,
              ++state.progressRevision,
              {
                text: escapeHtml(
                  this.redact(
                    this.safeHeadline(state).trim().split("\n")[0] || "Done.",
                  ).slice(0, 500),
                ),
                parse_mode: "HTML",
              },
            );
        }
      } finally {
        this.store.run(
          "UPDATE topics SET last_activity_at=MAX(COALESCE(last_activity_at,0),?) WHERE id=?",
          row.completed_at ?? Date.now(),
          topic.id,
        );
        this.memory.delete(state.turn.id);
        this.lastEdit.delete(`progress:${state.turn.id}`);
        for (const item of state.items.values()) this.lastEdit.delete(item.id);
      }
    }
  }
  private async readTurns(threadId: string): Promise<Turn[]> {
    const turns: Turn[] = [];
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page: ThreadTurnsListResponse = await this.codex.call(
        "thread/turns/list",
        {
          threadId,
          cursor,
          limit: 100,
          itemsView: "full",
          sortDirection: "desc",
        },
      );
      turns.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor))
        throw Error("Repeated turn history cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return turns;
  }
  private async readItems(threadId: string, turn: Turn): Promise<ThreadItem[]> {
    const items = new Map<string, ThreadItem>();
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const page: ThreadItemsListResponse = await this.codex.call(
        "thread/items/list",
        { threadId, turnId: turn.id, cursor, limit: 100, sortDirection: "asc" },
      );
      for (const entry of page.data) items.set(entry.item.id, entry.item);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor))
        throw Error("Repeated item history cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
    for (const item of turn.items ?? [])
      if (!items.has(item.id)) items.set(item.id, item);
    return [...items.values()];
  }
  private needsRecovery(row: TurnRow): boolean {
    const watermark = this.sync.byThread(row.thread_id)?.last_activity_at ?? 0;
    if (
      row.started_by !== "telegram" &&
      row.completed_at !== null &&
      row.completed_at <= watermark
    ) {
      // The watermark also records external turns deliberately skipped at catchup.
      // Media belonging to an already delivered answer still gets its recovery.
      return !!this.store.get(
        "SELECT r.item_id FROM rendered_items r JOIN output_media m ON m.item_id=r.item_id WHERE r.turn_id=? AND r.finalized_at IS NOT NULL AND m.state NOT IN ('done','failed') LIMIT 1",
        row.turn_id,
      );
    }
    return (
      row.completed_at === null ||
      row.finalize_pending === 1 ||
      (row.status === "completed" &&
        !!this.store.get(
          "SELECT r.item_id FROM rendered_items r WHERE r.turn_id=? AND (r.finalized_at IS NULL OR EXISTS (SELECT 1 FROM output_media m WHERE m.item_id=r.item_id AND m.state NOT IN ('done','failed'))) LIMIT 1",
          row.turn_id,
        ))
    );
  }
  private async restore(topic: Topic, turn: Turn): Promise<void> {
    if (!topic.thread_id) return;
    const state = this.ensure(topic.thread_id, turn.id, {
      ...turn,
      items: await this.readItems(topic.thread_id, turn),
    });
    if (turn.status !== "inProgress") {
      await this.complete(topic, state);
      return;
    }
    for (const item of state.items.values())
      if (item.type === "userMessage") await this.quote(topic, state, item);
    const last = [...state.items.values()].findLast(
      (item): item is AgentMessage =>
        item.type === "agentMessage" && item.phase === "final_answer",
    );
    await this.progress(topic, state);
    if (last) {
      const row = this.renderRow(state, last);
      if (row.finalized_at === null) {
        await this.placeholder(topic, state, last);
        this.schedule(last.id, state, () => this.stream(topic, state, last));
      }
    }
  }
  /** Called by Sync after resume; its own worker buffers live notifications. */
  resume(topic: Topic): Promise<void> {
    if (
      !this.usable(topic) ||
      !this.codex.available(topic.thread_id as string) ||
      this.closed
    )
      return Promise.resolve();
    const threadId = topic.thread_id as string;
    return this.workers.run(threadId, async () => {
      const current = this.sync.topic(topic.id);
      if (!this.usable(current) || !this.codex.available(threadId)) return;
      try {
        await this.synchronize(current);
      } catch (error) {
        if (!(error instanceof DeferredRpcError)) throw error;
      }
    });
  }
  private async synchronize(topic: Topic): Promise<void> {
    if (!topic.thread_id) return;
    const turns = await this.readTurns(topic.thread_id);
    const watermark = this.sync.topic(topic.id).last_activity_at ?? 0;
    const external = turns
      .filter(
        (turn) =>
          turn.status !== "inProgress" &&
          time(turn.completedAt, 0) > watermark &&
          !this.local(turn.id, turn.items ?? []) &&
          this.store.get<TurnRow>(
            "SELECT * FROM turns WHERE turn_id=?",
            turn.id,
          )?.started_by !== "telegram",
      )
      .sort((a, b) => time(b.completedAt, 0) - time(a.completedAt, 0));
    const latest = external[0];
    const byId = new Map(turns.map((turn) => [turn.id, turn]));
    for (const row of this.store.all<TurnRow>(
      "SELECT * FROM turns WHERE thread_id=?",
      topic.thread_id,
    )) {
      const turn = byId.get(row.turn_id);
      if (!turn || !this.needsRecovery(row) || turn.status === "inProgress")
        continue;
      if (
        row.started_by === "telegram" ||
        this.local(turn.id, turn.items ?? [])
      )
        await this.restore(topic, turn);
      else if (
        latest &&
        turn.id !== latest.id &&
        time(turn.completedAt, 0) < time(latest.completedAt, 0)
      )
        await this.skipExternal(topic, turn);
      else if (!latest) await this.restore(topic, turn);
    }
    if (latest) {
      const state = this.ensure(topic.thread_id, latest.id, {
        ...latest,
        items: await this.readItems(topic.thread_id, latest),
      });
      for (const item of state.items.values())
        if (item.type === "userMessage") await this.quote(topic, state, item);
      if (external.length > 1)
        await this.notice(
          topic,
          `skipped-external:${latest.id}`,
          `${external.length - 1} earlier turns ran elsewhere and are not shown`,
          2,
        );
      await this.complete(topic, state);
    }
    for (const turn of turns)
      if (turn.status === "inProgress") await this.restore(topic, turn);
  }
  private async skipExternal(topic: Topic, turn: Turn): Promise<void> {
    if (!topic.thread_id) return;
    const state = this.ensure(topic.thread_id, turn.id, turn);
    this.recordCompletion(state);
    this.store.run(
      "UPDATE turns SET finalize_pending=0 WHERE turn_id=?",
      turn.id,
    );
    for (const rendered of this.store.all<Rendered>(
      "SELECT * FROM rendered_items WHERE turn_id=? AND finalized_at IS NULL",
      turn.id,
    )) {
      for (const id of numbers(rendered.message_ids))
        await this.sender.action("deleteMessage", { message_id: id }, 3);
    }
    if (this.row(turn.id).progress_message_id !== null)
      await this.sender.edit(
        topic.id,
        this.row(turn.id).progress_message_id as number,
        ++state.progressRevision,
        { text: "Earlier turn ran elsewhere and is not shown." },
      );
    this.store.run(
      "UPDATE topics SET last_activity_at=MAX(COALESCE(last_activity_at,0),?) WHERE id=?",
      time(turn.completedAt),
      topic.id,
    );
    this.memory.delete(turn.id);
  }
  async recover(): Promise<void> {
    const rows = this.store.all<Topic>(
      "SELECT DISTINCT p.* FROM topics p JOIN turns t ON t.thread_id=p.thread_id WHERE p.orphaned=0 AND p.codex_archived=0 AND COALESCE(p.desired_archived,0)<>1 AND (t.completed_at IS NULL OR t.finalize_pending=1 OR EXISTS (SELECT 1 FROM rendered_items r WHERE r.turn_id=t.turn_id AND (r.finalized_at IS NULL AND t.status='completed' OR EXISTS (SELECT 1 FROM output_media m WHERE m.item_id=r.item_id AND m.state NOT IN ('done','failed')))))",
    );
    await Promise.all(
      rows.map((topic) =>
        this.workers.run(topic.thread_id as string, async () => {
          try {
            const current = this.sync.topic(topic.id);
            if (
              !this.usable(current) ||
              !this.codex.available(current.thread_id as string)
            )
              return;
            await this.codex.resume(current.thread_id as string);
            await this.synchronize(current);
          } catch (error) {
            if (error instanceof DeferredRpcError) return;
            console.error(
              "Output recovery failed",
              topic.thread_id,
              this.redact(String(error)),
            );
          }
        }),
      ),
    );
  }
}
