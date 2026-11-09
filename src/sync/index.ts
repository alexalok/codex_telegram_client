import { rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { CodexClient, DeferredRpcError } from "../codex/client.js";
import type { ServerNotification } from "../codex/generated/ServerNotification.js";
import type { Thread } from "../codex/generated/v2/Thread.js";
import type { ThreadListResponse } from "../codex/generated/v2/ThreadListResponse.js";
import { absent, sourceKinds } from "../codex/protocol.js";
import { topicThreadId } from "../telegram/types.js";

export { sourceKinds } from "../codex/protocol.js";

import type { Config } from "../config/index.js";
import { KeyedWorkers, type Store } from "../store/index.js";
import { BotError } from "../telegram/api.js";
import type { Sender } from "../telegram/sender.js";
import type { Message } from "../telegram/types.js";
export interface Topic {
  id: number;
  thread_id: string | null;
  former_thread_id: string | null;
  message_thread_id: number | null;
  create_state: string;
  cwd: string;
  name_source: string;
  tg_name: string;
  tg_closed: number;
  codex_name: string | null;
  codex_archived: number;
  desired_name: string | null;
  desired_name_from: string | null;
  desired_name_applied_at: number | null;
  desired_archived: number | null;
  desired_archived_from: string | null;
  desired_archived_applied_at: number | null;
  opener_input_id: number | null;
  forwarded_message_ids: string | null;
  opener_deleted: number;
  orphaned: number;
  orphan_cause: string | null;
  orphaned_at: number | null;
  missing_ticks: number;
  existence_check_pending: number;
  existence_check_flagged_at: number | null;
  last_activity_at: number | null;
  created_at: number;
  updated_at: number;
  user_name_reapplied: number;
  last_probed_at: number;
}
export class Sync {
  readonly locks = new KeyedWorkers();
  readonly activeTurns = new Map<string, string>();
  private ticks = 0;
  private forceComplete = false;
  private iconPending = new Map<number, ReturnType<typeof setTimeout>>();
  private iconDesired = new Map<number, "idle" | "running" | "waiting">();
  private iconAppliedAt = new Map<number, number>();
  private creating = 0;
  private startedBuffer: Thread[] = [];
  onResume: (topic: Topic) => Promise<void> = async () => {};
  finishCreations: () => Promise<void> = async () => {};
  constructor(
    readonly store: Store,
    readonly codex: CodexClient,
    readonly sender: Sender,
    readonly config: Config,
  ) {
    sender.onTopicMissing = (id) => this.orphan(id, "topic deleted");
  }
  topic(id: number): Topic {
    const row = this.store.get<Topic>("SELECT * FROM topics WHERE id=?", id);
    if (!row) throw Error(`Topic ${id} missing`);
    return row;
  }
  byThread(id: string): Topic | undefined {
    return this.store.get<Topic>("SELECT * FROM topics WHERE thread_id=?", id);
  }
  byTelegram(id: number): Topic | undefined {
    return this.store.get<Topic>(
      "SELECT * FROM topics WHERE message_thread_id=?",
      id,
    );
  }
  insertTelegram(
    messageThreadId: number,
    name: string,
    source = "user",
  ): Topic {
    this.store.run(
      "INSERT OR IGNORE INTO topics(message_thread_id,create_state,cwd,name_source,tg_name,created_at,updated_at) VALUES (?,'pending_thread',?,?,?,?,?)",
      messageThreadId,
      this.config.codex.default_cwd,
      source,
      name,
      Date.now(),
      Date.now(),
    );
    const row = this.byTelegram(messageThreadId);
    if (!row) throw Error("Topic insert failed");
    return row;
  }
  async createTopic(id: number): Promise<Topic> {
    let row = this.topic(id);
    if (row.message_thread_id !== null) return row;
    const result = await this.sender.send<{ message_thread_id: number }>(
      "topic_create",
      String(id),
      0,
      id,
      {
        method: "createForumTopic",
        params: { name: (row.tg_name || "New chat").slice(0, 128) },
        lane: 2,
      },
    );
    this.store.run(
      "UPDATE topics SET message_thread_id=?,create_state=? WHERE id=?",
      result.message_thread_id,
      row.thread_id ? "ready" : "creating_topic",
      id,
    );
    row = this.topic(id);
    return row;
  }
  async ensureThread(id: number): Promise<Topic> {
    let row = this.topic(id);
    if (row.thread_id) {
      if (!this.codex.subscribed.has(row.thread_id)) await this.resume(row);
      return row;
    }
    this.store.run(
      "UPDATE topics SET create_state='creating_thread' WHERE id=?",
      id,
    );
    this.creating++;
    try {
      const result = await this.codex.call("thread/start", {
        cwd: row.cwd,
        ...(this.config.codex.approvals_reviewer === undefined
          ? {}
          : { approvalsReviewer: this.config.codex.approvals_reviewer }),
      });
      this.store.run(
        "UPDATE topics SET thread_id=?,create_state='ready' WHERE id=?",
        result.thread.id,
        id,
      );
      this.codex.subscribed.add(result.thread.id);
      row = this.topic(id);
      if (row.name_source === "user") {
        this.nameIntent(id, row.tg_name, "telegram");
        await this.applyIntents(id);
      }
      return row;
    } finally {
      this.creating--;
      if (!this.creating) {
        const buffered = this.startedBuffer.splice(0);
        for (const thread of buffered)
          if (!this.byThread(thread.id)) await this.mapThread(thread);
      }
    }
  }
  async resume(row: Topic): Promise<void> {
    if (
      !row.thread_id ||
      row.codex_archived ||
      row.desired_archived === 1 ||
      row.orphaned ||
      !this.codex.available(row.thread_id)
    )
      return;
    const resumed = await this.codex.resume(row.thread_id);
    if (resumed.thread.status.type === "active") {
      const page = await this.codex.call("thread/turns/list", {
        threadId: row.thread_id,
        itemsView: "summary",
        limit: 1,
      });
      const running = page.data.find((t) => t.status === "inProgress");
      if (running) this.activeTurns.set(row.thread_id, running.id);
    } else this.activeTurns.delete(row.thread_id);
    await this.onResume(this.topic(row.id));
  }
  async mapThread(thread: Thread, forced = false): Promise<Topic | undefined> {
    return this.locks.run(`thread:${thread.id}`, async () => {
      const mapped = this.byThread(thread.id);
      if (mapped) return mapped;
      if (!this.codex.available(thread.id)) return;
      const tombstone = this.store.get<Topic>(
        "SELECT * FROM topics WHERE former_thread_id=? ORDER BY orphaned_at DESC LIMIT 1",
        thread.id,
      );
      if (
        tombstone &&
        !forced &&
        tombstone.orphan_cause !== "thread archived" &&
        (thread.recencyAt ?? thread.createdAt) * 1000 <=
          (tombstone.orphaned_at ?? 0)
      )
        return;
      const telegramOrigin =
        !!tombstone &&
        (tombstone.opener_input_id !== null ||
          tombstone.name_source === "user");
      if (
        !telegramOrigin &&
        (thread.ephemeral ||
          thread.parentThreadId ||
          !this.config.sync.include_sources.includes(
            typeof thread.source === "string" ? thread.source : "unknown",
          ) ||
          (this.config.sync.include_cwd_prefixes.length &&
            !this.config.sync.include_cwd_prefixes.some((root) => {
              const p = relative(root, thread.cwd);
              return !p.startsWith("..") && !p.startsWith("/");
            })))
      )
        return;
      const turns = await this.codex.call("thread/turns/list", {
        threadId: thread.id,
        limit: 1,
        itemsView: "summary",
      });
      const latest = Math.max(
        0,
        ...turns.data.map((t) => (t.completedAt ?? 0) * 1000),
      );
      const inserted = this.store.run(
        "INSERT INTO topics(thread_id,create_state,cwd,name_source,opener_input_id,opener_deleted,tg_name,codex_name,last_activity_at,created_at,updated_at) VALUES (?,'creating_topic',?,?,?,1,?,?,?,?,?)",
        thread.id,
        thread.cwd,
        tombstone?.name_source ?? "codex",
        tombstone?.opener_input_id ?? null,
        thread.name || thread.preview.slice(0, 40) || "New chat",
        thread.name,
        tombstone?.last_activity_at ?? latest,
        Date.now(),
        Date.now(),
      );
      let row = await this.createTopic(Number(inserted.lastInsertRowid));
      if (
        tombstone?.desired_name_from === "telegram" &&
        tombstone.desired_name_applied_at === null &&
        tombstone.desired_name
      ) {
        this.nameIntent(row.id, tombstone.desired_name, "telegram");
        await this.applyIntents(row.id);
        this.store.run(
          "UPDATE topics SET desired_name_applied_at=? WHERE id=?",
          Date.now(),
          tombstone.id,
        );
      }
      await this.resume(row);
      row = this.topic(row.id);
      const label =
        thread.source === "appServer"
          ? "app"
          : thread.source === "cli"
            ? "CLI"
            : thread.source === "vscode"
              ? "VS Code"
              : "external";
      if (thread.preview)
        await this.notice(
          row,
          `mapped:${thread.id}`,
          `${label}:\n${thread.preview}`,
        );
      if (tombstone)
        await this.notice(
          row,
          `recreated:${row.id}`,
          "topic recreated; the previous one was deleted",
        );
      return row;
    });
  }
  async notice(row: Topic, owner: string, text: string): Promise<void> {
    if (row.orphaned || row.message_thread_id === null) return;
    await this.sender.send("notice", owner, 0, row.id, {
      method: "sendMessage",
      params: { message_thread_id: row.message_thread_id, text },
      lane: 2,
    });
  }
  nameIntent(id: number, name: string, from: "telegram" | "codex"): void {
    this.store.run(
      "UPDATE topics SET desired_name=?,desired_name_from=?,desired_name_applied_at=NULL WHERE id=?",
      name,
      from,
      id,
    );
  }
  archiveIntent(
    id: number,
    archived: boolean,
    from: "telegram" | "codex",
  ): void {
    this.store.run(
      "UPDATE topics SET desired_archived=?,desired_archived_from=?,desired_archived_applied_at=NULL WHERE id=?",
      Number(archived),
      from,
      id,
    );
  }
  async applyIntents(id: number): Promise<void> {
    let row = this.topic(id);
    const threadId = row.thread_id ?? row.former_thread_id;
    if (row.desired_name !== null && row.desired_name_applied_at === null) {
      if (row.desired_name_from === "telegram") {
        if (threadId && !row.codex_archived) {
          await this.codex.call("thread/name/set", {
            threadId,
            name: row.desired_name,
          });
          this.store.run(
            "UPDATE topics SET codex_name=? WHERE id=?",
            row.desired_name,
            id,
          );
        }
        if (!threadId || !row.codex_archived)
          this.store.run(
            "UPDATE topics SET tg_name=?,desired_name_applied_at=? WHERE id=?",
            row.desired_name,
            Date.now(),
            id,
          );
      } else if (!row.orphaned && row.message_thread_id !== null) {
        await this.sender.action("editForumTopic", {
          message_thread_id: row.message_thread_id,
          name: row.desired_name.slice(0, 128),
        });
        this.store.run(
          "UPDATE topics SET tg_name=?,codex_name=?,name_source='codex',desired_name_applied_at=? WHERE id=?",
          row.desired_name,
          row.desired_name,
          Date.now(),
          id,
        );
      }
    }
    row = this.topic(id);
    if (
      row.desired_archived !== null &&
      row.desired_archived_applied_at === null
    ) {
      if (row.desired_archived_from === "telegram") {
        if (threadId)
          await this.codex.call(
            row.desired_archived ? "thread/archive" : "thread/unarchive",
            { threadId },
          );
        this.store.run(
          "UPDATE topics SET codex_archived=? WHERE id=?",
          row.desired_archived,
          id,
        );
        if (row.desired_archived && !row.orphaned) {
          this.archiveIntent(id, true, "codex");
          await this.applyIntents(id);
          return;
        }
      } else if (row.desired_archived) {
        if (!row.orphaned) this.detach(id, "thread archived");
        if (
          row.message_thread_id !== null &&
          row.orphan_cause !== "topic deleted"
        ) {
          try {
            await this.sender.action("deleteForumTopic", {
              message_thread_id: row.message_thread_id,
            });
          } catch (error) {
            if (
              !(error instanceof BotError) ||
              (!error.topicMissing && !error.notModified)
            )
              throw error;
          }
        }
      }
      this.store.run(
        "UPDATE topics SET codex_archived=?,desired_archived_applied_at=? WHERE id=?",
        row.desired_archived,
        Date.now(),
        id,
      );
      if (row.desired_archived && threadId) {
        this.codex.subscribed.delete(threadId);
        this.activeTurns.delete(threadId);
      }
      if (
        !row.desired_archived &&
        row.desired_name_applied_at === null &&
        row.desired_name !== null
      )
        await this.applyIntents(id);
    }
  }
  async telegramService(message: Message): Promise<void> {
    if (
      !topicThreadId(message) ||
      message.forum_topic_closed ||
      message.forum_topic_reopened
    )
      return;
    const row =
      this.byTelegram(topicThreadId(message)) ??
      this.insertTelegram(
        topicThreadId(message),
        message.forum_topic_created?.name ??
          message.reply_to_message?.forum_topic_created?.name ??
          "New chat",
      );
    await this.locks.run(row.id, async () => {
      if (message.forum_topic_edited?.name) {
        this.store.run(
          "UPDATE topics SET tg_name=?,name_source='user',user_name_reapplied=0 WHERE id=?",
          message.forum_topic_edited.name,
          row.id,
        );
        this.nameIntent(row.id, message.forum_topic_edited.name, "telegram");
      }
      if (this.codex.connected || !row.thread_id)
        await this.applyIntents(row.id);
    });
  }
  async daemon(notification: ServerNotification): Promise<void> {
    if (notification.method === "turn/started") {
      this.activeTurns.set(
        notification.params.threadId,
        notification.params.turn.id,
      );
      return;
    }
    if (notification.method === "turn/completed") {
      if (
        this.activeTurns.get(notification.params.threadId) ===
        notification.params.turn.id
      )
        this.activeTurns.delete(notification.params.threadId);
      return;
    }
    if (
      notification.method === "thread/status/changed" &&
      notification.params.status.type !== "active"
    )
      this.activeTurns.delete(notification.params.threadId);
    if (notification.method === "thread/started")
      return this.lifecycle(notification.method, notification.params);
    if (
      notification.method === "thread/archived" ||
      notification.method === "thread/unarchived" ||
      notification.method === "thread/deleted" ||
      notification.method === "thread/name/updated"
    )
      return this.lifecycle(notification.method, notification.params);
  }
  private async lifecycle(
    method: string,
    params: { thread?: Thread; threadId?: string; threadName?: string },
  ): Promise<void> {
    if (method === "thread/started") {
      const thread = params.thread as Thread;
      if (this.creating) {
        this.startedBuffer.push(thread);
        return;
      }
      await this.mapThread(thread);
      return;
    }
    const threadId = String(params.threadId ?? "");
    if (method === "thread/deleted") {
      await this.deleteThread(threadId);
      return;
    }
    let row = this.byThread(threadId);
    if (method === "thread/unarchived" && !row) {
      const result = await this.codex.call("thread/read", {
        threadId,
        includeTurns: false,
      });
      row = await this.mapThread(result.thread, true);
    }
    if (!row) return;
    const id = row.id;
    await this.locks.run(id, async () => {
      row = this.topic(id);
      if (method === "thread/name/updated") {
        if (
          row.desired_name_from === "telegram" &&
          row.desired_name_applied_at === null &&
          row.desired_name !== null
        )
          return;
        const name = String(params.threadName ?? "");
        if (!name || name === row.tg_name) return;
        if (row.name_source === "user" && !row.user_name_reapplied) {
          this.store.run(
            "UPDATE topics SET user_name_reapplied=1 WHERE id=?",
            id,
          );
          this.nameIntent(id, row.tg_name, "telegram");
        } else if (
          !(
            row.desired_name_from === "telegram" &&
            row.desired_name_applied_at === null
          )
        )
          this.nameIntent(id, name, "codex");
      }
      if (method === "thread/archived" || method === "thread/unarchived") {
        const archived = method === "thread/archived";
        this.store.run(
          "UPDATE topics SET codex_archived=? WHERE id=?",
          Number(archived),
          id,
        );
        if (
          !(
            row.desired_archived_from === "telegram" &&
            row.desired_archived_applied_at === null
          )
        )
          this.archiveIntent(id, archived, "codex");
      }
      if (method === "thread/deleted") {
        await this.deleteThread(threadId);
        return;
      }
      await this.applyIntents(id);
    });
  }
  private detach(id: number, cause: string): void {
    const row = this.topic(id);
    this.store.run(
      "UPDATE topics SET former_thread_id=thread_id,thread_id=NULL,orphaned=1,orphan_cause=?,orphaned_at=? WHERE id=?",
      cause,
      Date.now(),
      id,
    );
    if (row.thread_id) {
      this.codex.subscribed.delete(row.thread_id);
      this.activeTurns.delete(row.thread_id);
    }
  }
  async orphan(
    id: number,
    cause: "topic deleted" | "thread absent",
  ): Promise<void> {
    const row = this.topic(id);
    if (row.orphaned) return;
    this.store.transaction(() => {
      if (cause === "thread absent") {
        this.store.run(
          "UPDATE topics SET desired_name=NULL,desired_name_from=NULL,desired_name_applied_at=NULL,desired_archived=NULL,desired_archived_from=NULL WHERE id=?",
          id,
        );
        this.archiveIntent(id, true, "codex");
      }
      this.store.run(
        "UPDATE topics SET former_thread_id=thread_id,thread_id=NULL,orphaned=1,orphan_cause=?,orphaned_at=?,tg_closed=? WHERE id=?",
        cause,
        Date.now(),
        row.tg_closed,
        id,
      );
      if (
        cause === "topic deleted" &&
        this.config.sync.archive_on_topic_deleted
      )
        this.archiveIntent(id, true, "telegram");
    });
    if (row.thread_id) this.codex.subscribed.delete(row.thread_id);
    await this.safe(`orphan:${id}`, () => this.applyIntents(id));
  }
  async deleteThread(threadId: string): Promise<void> {
    const rows = this.store.all<Topic>(
      "SELECT * FROM topics WHERE thread_id=? OR former_thread_id=?",
      threadId,
      threadId,
    );
    for (const row of rows) {
      if (!row.orphaned && row.message_thread_id !== null)
        await this.safe(`delete:${row.id}`, () =>
          this.sender.action("deleteForumTopic", {
            message_thread_id: row.message_thread_id,
          }),
        );
      await rm(join(this.config.state.dir, "topics", String(row.id)), {
        recursive: true,
        force: true,
      });
    }
    this.store.transaction(() => {
      for (const row of rows) {
        this.store.run(
          "DELETE FROM input_updates WHERE input_id IN (SELECT id FROM inputs WHERE topic_id=?)",
          row.id,
        );
        for (const table of ["inputs", "sends", "inbox_files"])
          this.store.run(`DELETE FROM ${table} WHERE topic_id=?`, row.id);
        this.store.run("DELETE FROM topics WHERE id=?", row.id);
      }
      this.store.run(
        "DELETE FROM output_media WHERE item_id IN (SELECT item_id FROM rendered_items WHERE thread_id=?)",
        threadId,
      );
      for (const table of [
        "files",
        "rendered_items",
        "turns",
        "server_requests",
      ])
        this.store.run(`DELETE FROM ${table} WHERE thread_id=?`, threadId);
    });
  }
  close(): void {
    for (const timer of this.iconPending.values()) clearTimeout(timer);
    this.iconPending.clear();
  }
  async icon(id: number, state: "idle" | "running" | "waiting"): Promise<void> {
    if (!this.config.telegram.icons[state]) return;
    this.iconDesired.set(id, state);
    if (this.iconPending.has(id)) return;
    const wait = Math.max(
      0,
      (this.iconAppliedAt.get(id) ?? 0) + 5000 - Date.now(),
    );
    if (wait) {
      const timer = setTimeout(() => {
        this.iconPending.delete(id);
        void this.applyIcon(id).catch((error) =>
          console.error("Icon update failed", String(error)),
        );
      }, wait);
      timer.unref();
      this.iconPending.set(id, timer);
      return;
    }
    await this.applyIcon(id);
  }
  private async applyIcon(id: number): Promise<void> {
    const state = this.iconDesired.get(id);
    if (!state) return;
    const row = this.store.get<Topic>("SELECT * FROM topics WHERE id=?", id);
    if (!row || row.orphaned || row.message_thread_id === null) return;
    this.iconAppliedAt.set(id, Date.now());
    await this.sender.action(
      "editForumTopic",
      {
        message_thread_id: row.message_thread_id,
        icon_custom_emoji_id: this.config.telegram.icons[state],
      },
      4,
      `icon:${id}`,
    );
  }
  async reconcile(complete = false): Promise<void> {
    return this.locks.run("reconcile", async () => {
      await this.probeTopics();
      if (!this.codex.available()) return;
      const nextTick = this.ticks + 1;
      complete =
        complete ||
        this.forceComplete ||
        nextTick % this.config.sync.full_scan_every_ticks === 0;
      try {
        await this.safe("creation recovery", () => this.finishCreations());
        for (const row of this.store.all<Topic>(
          "SELECT * FROM topics WHERE (desired_name IS NOT NULL AND desired_name_applied_at IS NULL) OR (desired_archived IS NOT NULL AND desired_archived_applied_at IS NULL)",
        ))
          await this.safe(`intent:${row.id}`, () =>
            this.locks.run(row.id, () => this.applyIntents(row.id)),
          );
        if (!this.store.getState("discovery_cutoff")) {
          const value = this.config.sync.backfill;
          const units = { d: 86400000, h: 3600000, m: 60000 };
          const cutoff =
            value === "all"
              ? 0
              : value === "none"
                ? Date.now()
                : Date.now() -
                  Number.parseInt(value, 10) *
                    (units[value.at(-1) as keyof typeof units] ?? 0);
          this.store.setState("discovery_cutoff", cutoff);
        }
        const cutoff = Number(this.store.getState("discovery_cutoff"));
        const previous = Number(this.store.getState("last_reconcile_at") ?? 0);
        const seen = new Map<string, { thread: Thread; archived: boolean }>();
        // Stage every page before mutating state: one failed page invalidates absence evidence.
        for (const archived of [false, true]) {
          let cursor: string | null = null;
          do {
            const result: ThreadListResponse = await this.codex.call(
              "thread/list",
              {
                archived,
                modelProviders: [],
                sourceKinds,
                sortKey: "recency_at",
                sortDirection: "desc",
                limit: 100,
                cursor,
              },
            );
            for (const thread of result.data)
              seen.set(thread.id, { thread, archived });
            cursor = result.nextCursor;
            const boundary = archived
              ? previous - this.config.sync.reconcile_interval_s * 1000
              : cutoff;
            if (
              !complete &&
              result.data.every(
                (t) => (t.recencyAt ?? t.createdAt) * 1000 < boundary,
              )
            )
              break;
          } while (cursor);
        }
        for (const { thread, archived } of seen.values()) {
          if (!this.codex.available(thread.id)) continue;
          try {
            let row = this.byThread(thread.id);
            if (!row && !archived) {
              const tombstone = this.store.get<Topic>(
                "SELECT * FROM topics WHERE former_thread_id=? ORDER BY orphaned_at DESC LIMIT 1",
                thread.id,
              );
              if (
                tombstone
                  ? tombstone.orphan_cause === "thread archived" ||
                    (thread.recencyAt ?? thread.createdAt) * 1000 >
                      (tombstone.orphaned_at ?? 0)
                  : (thread.recencyAt ?? thread.createdAt) * 1000 >= cutoff
              )
                row = await this.mapThread(thread);
            }
            if (!row || row.orphaned) continue;
            this.store.run(
              "UPDATE topics SET existence_check_pending=0,missing_ticks=0,codex_archived=? WHERE id=?",
              Number(archived),
              row.id,
            );
            if (archived || Boolean(row.codex_archived) !== archived)
              await this.lifecycle(
                archived ? "thread/archived" : "thread/unarchived",
                { threadId: thread.id },
              );
            if (thread.name && thread.name !== row.tg_name)
              await this.lifecycle("thread/name/updated", {
                threadId: thread.id,
                threadName: thread.name,
              });
            await this.safe(`intent:${row.id}`, () =>
              this.locks.run(row.id, () => this.applyIntents(row.id)),
            );
          } catch (error) {
            if (!(error instanceof DeferredRpcError))
              console.error("Topic reconcile failed", thread.id, String(error));
          }
        }
        if (complete)
          for (const row of this.store.all<Topic>(
            "SELECT * FROM topics WHERE orphaned=0 AND thread_id IS NOT NULL",
          ))
            if (!seen.has(row.thread_id ?? ""))
              this.store.run(
                "UPDATE topics SET existence_check_pending=1,existence_check_flagged_at=COALESCE(existence_check_flagged_at,?) WHERE id=?",
                Date.now(),
                row.id,
              );
        const missing = this.store.all<Topic>(
          "SELECT * FROM topics WHERE orphaned=0 AND (existence_check_pending=1 OR missing_ticks>=1) ORDER BY missing_ticks,existence_check_flagged_at,id LIMIT ?",
          this.config.sync.read_batch,
        );
        for (const row of missing)
          await this.safe(`existence:${row.id}`, () =>
            this.locks.run(row.id, async () => {
              try {
                await this.codex.call("thread/read", {
                  threadId: row.thread_id ?? "",
                  includeTurns: false,
                });
                this.store.run(
                  "UPDATE topics SET existence_check_pending=0,missing_ticks=0,existence_check_flagged_at=NULL WHERE id=?",
                  row.id,
                );
              } catch (error) {
                if (absent(error, row.thread_id ?? "")) {
                  this.store.run(
                    "UPDATE topics SET existence_check_pending=0,missing_ticks=missing_ticks+1 WHERE id=?",
                    row.id,
                  );
                  if (row.missing_ticks + 1 >= 2)
                    await this.orphan(row.id, "thread absent");
                } else if (!(error instanceof DeferredRpcError))
                  console.error("Existence check failed", row.thread_id, error);
              }
            }),
          );
        this.ticks = nextTick;
        this.forceComplete = false;
        this.store.setState("last_reconcile_at", Date.now());
        if (complete) this.store.setState("last_full_scan_tick", this.ticks);
      } catch (error) {
        this.forceComplete = true;
        if (!(error instanceof DeferredRpcError)) throw error;
      } finally {
        await this.safe("loaded reconciliation", () => this.loaded());
      }
    });
  }
  private async probeTopics(): Promise<void> {
    const rows = this.store.all<Topic>(
      "SELECT * FROM topics WHERE orphaned=0 AND message_thread_id IS NOT NULL AND desired_archived IS NOT 1 ORDER BY last_probed_at,id LIMIT ?",
      Math.min(this.config.sync.read_batch, this.config.sync.topic_probe_batch),
    );
    for (const row of rows)
      await this.safe(`topic probe:${row.id}`, () =>
        this.locks.run(row.id, async () => {
          this.store.run(
            "UPDATE topics SET last_probed_at=? WHERE id=?",
            Date.now(),
            row.id,
          );
          try {
            await this.sender.action("editForumTopic", {
              message_thread_id: row.message_thread_id,
              name: row.tg_name.slice(0, 128),
            });
          } catch (error) {
            if (error instanceof BotError && error.topicMissing)
              await this.orphan(row.id, "topic deleted");
            else throw error;
          }
        }),
      );
  }
  private async safe(
    label: string,
    work: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof DeferredRpcError))
        console.error(label, String(error));
    }
  }
  private async loaded(): Promise<void> {
    if (!this.codex.available()) return;
    const loaded = await this.codex.call("thread/loaded/list", {});
    for (const threadId of loaded.data) {
      const row = this.byThread(threadId);
      if (
        !row ||
        row.orphaned ||
        row.codex_archived ||
        row.desired_archived === 1 ||
        !this.codex.available(threadId) ||
        this.codex.subscribed.has(threadId)
      )
        continue;
      if (this.codex.unsubscribedIdleAt.has(threadId)) {
        const current = await this.codex.call("thread/read", {
          threadId,
          includeTurns: false,
        });
        if (current.thread.status.type !== "active") continue;
      }
      await this.safe(`resume:${row.id}`, () =>
        this.locks.run(row.id, () => this.resume(row)),
      );
    }
  }
}
