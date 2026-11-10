import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type CodexClient, DeferredRpcError } from "./codex/client.js";
import type { ServerNotification } from "./codex/generated/ServerNotification.js";
import type { ServerRequest } from "./codex/generated/ServerRequest.js";
import type { Model } from "./codex/generated/v2/Model.js";
import type { ModelListResponse } from "./codex/generated/v2/ModelListResponse.js";
import type { Config } from "./config/index.js";
import { Files } from "./files/index.js";
import { Requests } from "./requests/index.js";
import { KeyedWorkers, type Store } from "./store/index.js";
import { Sync, type Topic } from "./sync/index.js";
import { Poller, PollingConflict } from "./telegram/poller.js";
import type { Sender } from "./telegram/sender.js";
import {
  type Callback,
  type Message,
  service,
  topicThreadId,
  type Update,
} from "./telegram/types.js";
import { type InputRow, Inputs } from "./turns/input.js";
import { Outputs } from "./turns/output.js";
import { Voice } from "./voice/index.js";
export class ClientRuntime {
  private reportFailure!: (error: Error) => void;
  readonly failure = new Promise<Error>((resolve) => {
    this.reportFailure = resolve;
  });
  readonly sync: Sync;
  readonly inputs: Inputs;
  readonly outputs: Outputs;
  readonly files: Files;
  readonly requests: Requests;
  readonly poller: Poller;
  readonly voice: Voice;
  private notifications = new KeyedWorkers();
  private stopping = false;
  private controller = new AbortController();
  private reconnecting: Promise<void> | undefined;
  private recovery = false;
  private starting = false;
  private disconnectedDuringReconnect = false;
  private writingReceipts = new Set<number>();
  private buffered: ServerNotification[] = [];
  private bufferedRequests: ServerRequest[] = [];
  private loops: Promise<void>[] = [];
  constructor(
    readonly store: Store,
    readonly codex: CodexClient,
    readonly sender: Sender,
    readonly config: Config,
    readonly botId: number,
    configPath?: string,
  ) {
    this.sync = new Sync(store, codex, sender, config);
    this.inputs = new Inputs(store, codex, sender, this.sync, config);
    this.outputs = new Outputs(store, codex, sender, this.sync, config);
    this.files = new Files(store, sender, config, configPath);
    this.requests = new Requests(store, codex, sender, this.sync, config);
    this.voice = new Voice(config.voice);
    this.poller = new Poller(
      store,
      sender.api,
      config.telegram.allowed_user_ids,
      botId,
    );
    this.inputs.botId = botId;
    this.inputs.transcribe = (bytes, media, voice) =>
      this.voice.transcribe(bytes, media, voice);
    this.inputs.onAccepted = (topic, input) => this.receipt(topic, input, "👀");
    this.sync.onResume = (topic) => this.outputs.resume(topic);
    this.outputs.transformFinal = (topic, item, text) =>
      this.files.transform(topic, item, text);
    this.outputs.deliverMedia = (topic, item, message) =>
      this.files.deliverMedia(topic, item, message);
    this.poller.onUpdate = (update) => this.update(update);
    this.poller.onSecret = (update, id) => this.requests.secret(update, id);
  }
  private log(error: unknown): void {
    if (error instanceof DeferredRpcError) return;
    const message = String(error).replaceAll(
      this.config.telegram.token,
      "[redacted]",
    );
    console.error(
      this.config.voice.api_key
        ? message.replaceAll(this.config.voice.api_key, "[redacted]")
        : message,
    );
  }
  async update(update: Update): Promise<void> {
    if (!this.poller.allowed(update)) return;
    if (update.callback_query) {
      if (update.callback_query.data?.startsWith("a:"))
        await this.requests.callback(update.callback_query);
      else await this.settingCallback(update.callback_query);
      return;
    }
    const message = update.message;
    if (!message) return;
    if (service(message)) {
      await this.sync.telegramService(message);
      return;
    }
    if (await this.requests.reply(message)) return;
    if (await this.command(message, update.update_id)) return;
    try {
      await this.inputs.accept(update);
    } catch (error) {
      // Preserve unfinished rows for recovery; the notice itself is durable.
      await this.notice(
        message,
        `input-error:${update.update_id}`,
        String(error),
      );
      throw error;
    }
  }
  async command(message: Message, updateId: number): Promise<boolean> {
    const match = /^\/([\w]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(
      message.text ?? "",
    );
    if (!match) return false;
    const command = match[1] ?? "";
    const argument = match[2]?.trim() ?? "";
    const general = !topicThreadId(message);
    const topic = general
      ? undefined
      : this.sync.byTelegram(topicThreadId(message));
    if (
      ![
        "new",
        "sync",
        "status",
        "stop",
        "archive",
        "get",
        "model",
        "effort",
      ].includes(command) &&
      !command.startsWith("get_")
    )
      return false;
    const owner = `command:${updateId}`;
    try {
      if (command === "new") {
        if (!general) throw Error("Use /new in General");
        let cwd: string | null = null;
        if (argument) {
          cwd = resolve(
            this.config.codex.default_cwd,
            argument.replace(
              /^~(?=\/|$)/,
              process.env.HOME ?? this.config.codex.default_cwd,
            ),
          );
          if (!(await stat(cwd)).isDirectory())
            throw Error("cwd must be an existing directory");
        }
        this.store.run(
          "INSERT INTO user_prefs VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET pending_cwd=excluded.pending_cwd",
          message.from?.id ?? 0,
          cwd,
        );
        await this.notice(
          message,
          owner,
          cwd
            ? `Next General opener uses ${cwd}`
            : "Next General opener uses the default cwd",
        );
        return true;
      }
      if (command === "sync") {
        if (!general) throw Error("Use /sync in General");
        await this.sync.reconcile(true);
        await this.notice(message, owner, this.report());
        return true;
      }
      if (command === "status") {
        let text = this.report(topic);
        if (topic?.thread_id && this.codex.connected) {
          const result = await this.codex.call("thread/read", {
            threadId: topic.thread_id,
            includeTurns: false,
          });
          const t = result.thread;
          text = `${topic.thread_id}\nmodel: ${t.model ?? "default"}\neffort: ${t.reasoningEffort ?? "default"}\ncwd: ${t.cwd}\nstate: ${t.status.type}\n${text}`;
          try {
            const limits = await this.codex.call("account/rateLimits/read", {});
            text += `\nRate limits: ${JSON.stringify(limits)}`;
          } catch {
            text += "\nRate limits unavailable";
          }
        }
        await this.notice(message, owner, text);
        return true;
      }
      if (!topic?.thread_id) throw Error("Write a message in this topic first");
      if (command === "get" || command.startsWith("get_")) {
        await this.files.get(
          topic,
          command === "get" ? argument : command.slice(4),
          message.message_id,
        );
        return true;
      }
      if (command === "stop") {
        let turnId = this.sync.activeTurns.get(topic.thread_id);
        if (!turnId) {
          const history = await this.codex.call("thread/turns/list", {
            threadId: topic.thread_id,
            limit: 100,
            itemsView: "summary",
            sortDirection: "desc",
          });
          turnId = history.data.find(
            (turn) => turn.status === "inProgress",
          )?.id;
        }
        if (turnId)
          await this.codex.call("turn/interrupt", {
            threadId: topic.thread_id,
            turnId,
          });
        else await this.notice(message, owner, "No running turn");
        return true;
      }
      if (command === "archive") {
        this.sync.archiveIntent(topic.id, true, "telegram");
        await this.sync.locks.run(topic.id, () =>
          this.sync.applyIntents(topic.id),
        );
        return true;
      }
      if (command === "model" || command === "effort") {
        if (argument) {
          await this.codex.request("thread/settings/update", {
            threadId: topic.thread_id,
            ...(command === "model"
              ? { model: argument }
              : { effort: argument }),
          });
          await this.notice(message, owner, `${command}: ${argument}`);
        } else {
          const models: Model[] = [];
          let cursor: string | null = null;
          do {
            const page: ModelListResponse = await this.codex.call(
              "model/list",
              {
                cursor,
                limit: 100,
              },
            );
            models.push(...page.data);
            cursor = page.nextCursor;
          } while (cursor);
          let choices = models.map((model) => model.model);
          if (command === "effort") {
            const { thread } = await this.codex.call("thread/read", {
              threadId: topic.thread_id,
              includeTurns: false,
            });
            const selected =
              models.find((model) => model.model === thread.model) ??
              models.find((model) => model.isDefault);
            // Older catalogs may omit efforts; retain the protocol enum as a fallback.
            choices = selected?.supportedReasoningEfforts?.length
              ? selected.supportedReasoningEfforts.map(
                  (option) => option.reasoningEffort,
                )
              : ["none", "minimal", "low", "medium", "high", "xhigh"];
          }
          this.store.setState(
            `settings:${updateId}`,
            JSON.stringify({
              topicId: topic.id,
              kind: command,
              choices,
              createdAt: Date.now(),
            }),
          );
          await this.sender.send("notice", owner, 0, topic.id, {
            method: "sendMessage",
            params: {
              message_thread_id: topic.message_thread_id,
              text: `Choose ${command}`,
              reply_markup: {
                inline_keyboard: choices.map((choice, index) => [
                  { text: choice, callback_data: `s:${updateId}:${index}` },
                ]),
              },
            },
          });
        }
        return true;
      }
    } catch (error) {
      await this.notice(message, owner, String(error));
      return true;
    }
    return true;
  }
  private async settingCallback(callback: Callback): Promise<void> {
    const match = /^s:(\d+):(\d+)$/.exec(callback.data ?? "");
    if (!match) return;
    const stored = this.store.getState(`settings:${match[1]}`);
    if (!stored) {
      await this.sender.action(
        "answerCallbackQuery",
        { callback_query_id: callback.id, text: "expired" },
        1,
      );
      return;
    }
    const { topicId, kind, choices } = JSON.parse(stored) as {
      topicId: number;
      kind: "model" | "effort";
      choices: string[];
    };
    const topic = this.store.get<Topic>(
      "SELECT * FROM topics WHERE id=?",
      topicId,
    );
    const value = choices[Number(match[2])];
    if (
      !value ||
      !topic?.thread_id ||
      topicThreadId(callback.message) !== topic.message_thread_id
    ) {
      await this.sender.action(
        "answerCallbackQuery",
        { callback_query_id: callback.id, text: "expired" },
        1,
      );
      return;
    }
    await this.codex.request("thread/settings/update", {
      threadId: topic.thread_id,
      [kind]: value,
    });
    await this.sender.action(
      "answerCallbackQuery",
      { callback_query_id: callback.id, text: `${kind}: ${value}` },
      1,
    );
  }
  report(topic?: Topic): string {
    const failed = topic
      ? this.store.all(
          "SELECT id,owner_kind FROM sends WHERE state='failed' AND topic_id=?",
          topic.id,
        )
      : this.store.all(
          "SELECT id,owner_kind,topic_id FROM sends WHERE state='failed'",
        );
    const orphaned = this.store.all(
      "SELECT id,former_thread_id,orphan_cause FROM topics WHERE orphaned=1",
    );
    const creating = this.store.all(
      "SELECT id,create_state FROM topics WHERE create_state!='ready'",
    );
    const requests = topic
      ? this.store.all(
          "SELECT local_id,method FROM server_requests WHERE state='open' AND thread_id=?",
          topic.thread_id,
        )
      : this.store.all(
          "SELECT local_id,method FROM server_requests WHERE state='open'",
        );
    const lines = (
      label: string,
      rows: Record<string, unknown>[],
      format: (row: Record<string, unknown>) => string,
    ) =>
      `${label}: ${rows.length ? `\n${rows.map(format).join("\n")}` : "none"}`;
    return [
      lines(
        "Failed sends",
        failed,
        (r) =>
          `#${r.id}: ${r.owner_kind}${r.topic_id ? ` (topic ${r.topic_id})` : ""}`,
      ),
      lines("Open requests", requests, (r) => `#${r.local_id}: ${r.method}`),
      ...(topic
        ? []
        : [
            lines(
              "Orphaned topics",
              orphaned,
              (r) => `#${r.id}: ${r.orphan_cause} (${r.former_thread_id})`,
            ),
            lines(
              "Creating topics",
              creating,
              (r) => `#${r.id}: ${r.create_state}`,
            ),
          ]),
    ].join("\n");
  }
  private async notice(
    message: Message,
    owner: string,
    text: string,
  ): Promise<void> {
    const safe = text.replaceAll(this.config.telegram.token, "[redacted]");
    await this.sender.send(
      "notice",
      owner,
      0,
      this.sync.byTelegram(topicThreadId(message))?.id ?? null,
      {
        method: "sendMessage",
        params: {
          message_thread_id: topicThreadId(message) || undefined,
          text: safe.slice(0, 4096),
        },
        lane: 2,
      },
    );
  }
  private async receipt(
    topic: Topic,
    input: InputRow,
    emoji: string,
  ): Promise<void> {
    if (!this.config.telegram.reactions) return;
    const forwarded = topic.forwarded_message_ids
      ? (JSON.parse(topic.forwarded_message_ids) as number[])
      : [];
    const message =
      forwarded[0] ??
      this.store.get<{ message_id: number }>(
        "SELECT message_id FROM input_updates WHERE input_id=? ORDER BY update_id LIMIT 1",
        input.id,
      )?.message_id;
    if (!message) return;
    try {
      await this.sender.action(
        "setMessageReaction",
        { message_id: message, reaction: [{ type: "emoji", emoji }] },
        4,
        `reaction:${message}`,
      );
    } catch {
      /* Rejected optional reactions do not affect delivery. */
    }
  }
  async notification(notification: ServerNotification): Promise<void> {
    if (this.recovery) {
      this.buffered.push(notification);
      return;
    }
    const params = notification.params as unknown as Record<string, unknown>;
    const threadId = String(
      params.threadId ??
        (params.thread as { id?: string } | undefined)?.id ??
        "global",
    );
    await this.notifications.run(threadId, async () => {
      await this.sync.daemon(notification);
      if (notification.method === "serverRequest/resolved") {
        this.requests.resolved(notification.params.requestId);
        const waiting = this.sync.byThread(threadId);
        if (
          waiting &&
          !this.store.get(
            "SELECT 1 FROM server_requests WHERE thread_id=? AND state='open'",
            threadId,
          )
        )
          await this.sync.icon(
            waiting.id,
            this.sync.activeTurns.has(threadId) ? "running" : "idle",
          );
      }
      await this.outputs.daemon(notification);
      const topic = this.sync.byThread(threadId);
      if (!topic || topic.orphaned) return;
      const turnId = String(
        params.turnId ?? (params.turn as { id?: string } | undefined)?.id ?? "",
      );
      const input = this.store.get<InputRow>(
        "SELECT * FROM inputs WHERE turn_id=? ORDER BY id LIMIT 1",
        turnId,
      );
      if (
        notification.method === "item/started" &&
        input &&
        !this.writingReceipts.has(input.id)
      ) {
        this.writingReceipts.add(input.id);
        await this.receipt(topic, input, "✍");
      }
      if (notification.method === "turn/started")
        await this.sync.icon(topic.id, "running");
      if (notification.method === "turn/completed") {
        if (input) this.writingReceipts.delete(input.id);
        if (input)
          await this.receipt(
            topic,
            input,
            notification.params.turn.status === "completed" ? "👌" : "💔",
          );
        await this.sync.icon(topic.id, "idle");
      }
      if (
        notification.method === "thread/status/changed" &&
        notification.params.status.type === "active" &&
        !this.codex.subscribed.has(threadId)
      )
        await this.sync.resume(topic);
    });
  }
  private handleNotification = (notification: ServerNotification): void => {
    void this.notification(notification).catch((error) => this.log(error));
  };
  private handleRequest = (request: ServerRequest): void => {
    if (this.recovery) {
      this.bufferedRequests.push(request);
      return;
    }
    void this.request(request).catch((error) => this.log(error));
  };
  private request(request: ServerRequest): Promise<void> {
    const p = request.params;
    const threadId =
      "threadId" in p
        ? String(p.threadId)
        : "conversationId" in p
          ? String(p.conversationId)
          : "global";
    return this.notifications.run(threadId, () =>
      this.requests.handle(request),
    );
  }
  private handleDisconnect = (): void => {
    if (this.stopping) return;
    if (!this.store.getState("outage_started_at"))
      this.store.setState("outage_started_at", Date.now());
    if (this.reconnecting || this.starting) {
      this.disconnectedDuringReconnect = true;
      return;
    }
    this.disconnectedDuringReconnect = false;
    void this.requests.stale().catch((error) => this.log(error));
    this.reconnecting = this.reconnect()
      .catch((error) => this.log(error))
      .finally(() => {
        this.reconnecting = undefined;
        if (
          !this.stopping &&
          (this.disconnectedDuringReconnect || !this.codex.connected)
        ) {
          this.disconnectedDuringReconnect = false;
          if (!this.codex.connected) this.handleDisconnect();
        }
      });
  };
  private async connectionNotice(down: boolean): Promise<void> {
    const outage = this.store.getState("outage_started_at");
    if (!outage) return;
    await this.sender.send("notice", `connection:${down}:${outage}`, 0, null, {
      method: "sendMessage",
      params: {
        text: down
          ? "Codex has been unavailable for five minutes"
          : "Codex connection restored",
      },
      lane: 2,
    });
  }
  private async finishOutage(): Promise<void> {
    const outage = this.store.getState("outage_started_at");
    if (!outage || !this.codex.connected) return;
    if (
      this.store.get(
        "SELECT 1 FROM sends WHERE owner_kind='notice' AND owner_id=? AND state='done'",
        `connection:true:${outage}`,
      )
    )
      await this.connectionNotice(false);
    if (this.codex.connected)
      this.store.run("DELETE FROM sync_state WHERE key='outage_started_at'");
  }
  private async reconnect(): Promise<void> {
    await this.codex.reconnect(this.controller.signal, (down) =>
      this.connectionNotice(down),
    );
    if (this.stopping) return;
    await this.recover();
    await this.finishOutage();
  }
  private async recover(): Promise<void> {
    this.recovery = true;
    try {
      await this.inputs.recoverCreations();
      await this.inputs.recoverUncertain();
      await this.sender.recoverSmall();
      await this.outputs.recover();
    } finally {
      this.recovery = false;
      // Enqueue the entire snapshot synchronously; live events cannot overtake it.
      const replay = this.buffered
        .splice(0)
        .map((notification) => this.notification(notification));
      const requests = this.bufferedRequests
        .splice(0)
        .map((request) => this.request(request));
      await Promise.all([...replay, ...requests]);
    }
    await this.sync.reconcile(true);
  }
  async start(): Promise<void> {
    this.starting = true;
    try {
      this.recovery = true;
      this.codex.on("notification", this.handleNotification);
      this.codex.on("request", this.handleRequest);
      this.codex.on("disconnected", this.handleDisconnect);
      await this.requests.stale(false);
      // A failed first connection does not block Telegram drain and persisted topic intents.
      if (!this.codex.connected)
        try {
          await this.codex.connect();
        } catch (error) {
          this.log(error);
        }
      const lastPoll = this.poller.previousPollAt;
      await this.poller.drainStartup(this.controller.signal);
      await this.requests.stale();
      for (const row of this.store.all<{ json: string }>(
        "SELECT json FROM updates WHERE state='new' ORDER BY update_id",
      )) {
        const update = JSON.parse(row.json) as Update;
        if (update.message && service(update.message)) {
          await this.sync.telegramService(update.message);
          this.store.run(
            "UPDATE updates SET state='processed' WHERE update_id=?",
            update.update_id,
          );
        }
      }
      if (this.codex.connected) {
        try {
          await this.recover();
          await this.finishOutage();
        } catch (error) {
          if (this.codex.connected) throw error;
          this.log(error);
        }
      } else {
        await this.inputs.recoverCreations();
        this.handleDisconnect();
      }
      for (const [topic, count] of this.poller.skipped) {
        await this.sender.send(
          "notice",
          `downtime:${this.store.getState("downtime_batch")}:${topic}`,
          0,
          this.sync.byTelegram(topic)?.id ?? null,
          {
            method: "sendMessage",
            params: {
              message_thread_id: topic || undefined,
              text: `${lastPoll < Date.now() - 86400000 ? "At least " : ""}${count.count} messages between ${new Date(count.from * 1000).toTimeString().slice(0, 5)} and ${new Date(count.to * 1000).toTimeString().slice(0, 5)} were not processed; resend what is still relevant`,
            },
            lane: 2,
          },
        );
      }
      this.poller.skipped.clear();
      this.store.setState("downtime_counts", "[]");
      try {
        await this.registerCommands();
      } catch (error) {
        this.log(error);
      }
      void this.poller.process().catch((error) => this.log(error));
      this.loops.push(
        this.pollLoop(),
        this.reconcileLoop(),
        this.presenceLoop(),
      );
    } finally {
      this.starting = false;
      if (!this.stopping && !this.codex.connected) this.handleDisconnect();
    }
  }
  private async registerCommands(): Promise<void> {
    const commands = [
      "stop",
      "status",
      "model",
      "effort",
      "archive",
      "get",
      "sync",
      "new",
    ].map((command) => ({ command, description: command }));
    if (this.codex.connected) {
      const skills = await this.codex.call("skills/list", {
        cwds: [this.config.codex.default_cwd],
      });
      const names = new Set(commands.map((c) => c.command));
      for (const skill of skills.data
        .flatMap((x) => x.skills)
        .filter((x) => x.enabled && x.scope === "user")
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const command = skill.name.replaceAll("-", "_");
        if (
          /^[a-z0-9_]{1,32}$/.test(command) &&
          !command.startsWith("get_") &&
          !names.has(command) &&
          commands.length < 100
        ) {
          commands.push({
            command,
            description: (skill.description || skill.name).slice(0, 256),
          });
          names.add(command);
        }
      }
    }
    await this.sender.api.call("setMyCommands", {
      scope: { type: "chat", chat_id: this.config.telegram.chat_id },
      commands,
    });
    const configured = Object.values(this.config.telegram.icons).filter(
      Boolean,
    );
    if (configured.length) {
      const icons = await this.sender.api.call<{ custom_emoji_id: string }[]>(
        "getForumTopicIconStickers",
      );
      for (const id of configured)
        if (!icons.some((x) => x.custom_emoji_id === id))
          throw Error(`Unknown configured forum icon ${id}`);
    }
  }
  private async pollLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        await this.poller.run(this.controller.signal);
      } catch (error) {
        if (this.stopping) return;
        if (error instanceof PollingConflict) {
          this.reportFailure(error);
          return;
        }
        this.log(error);
        await delay(1000, undefined, { signal: this.controller.signal }).catch(
          () => {},
        );
      }
    }
  }
  private async reconcileLoop(): Promise<void> {
    while (!this.stopping) {
      await delay(this.config.sync.reconcile_interval_s * 1000, undefined, {
        signal: this.controller.signal,
      }).catch(() => {});
      if (this.stopping) return;
      try {
        if (this.codex.connected) {
          await this.sync.reconcile();
          await this.inputs.refreshSkills();
        }
        this.store.prune();
      } catch (error) {
        this.log(error);
      }
    }
  }
  private async presenceLoop(): Promise<void> {
    while (!this.stopping) {
      await delay(4000, undefined, { signal: this.controller.signal }).catch(
        () => {},
      );
      if (this.stopping) return;
      try {
        await this.presence();
      } catch (error) {
        this.log(error);
      }
    }
  }
  async presence(): Promise<void> {
    for (const topic of this.store.all<Topic>(
      "SELECT DISTINCT topics.* FROM topics JOIN turns ON turns.thread_id=topics.thread_id WHERE turns.completed_at IS NULL AND topics.orphaned=0 AND topics.codex_archived=0 AND turns.started_at>?",
      Date.now() - 3600000,
    )) {
      if (this.config.telegram.typing)
        void this.sender
          .action(
            "sendChatAction",
            { message_thread_id: topic.message_thread_id, action: "typing" },
            4,
            `typing:${topic.id}`,
          )
          .catch((error) => this.log(error));
    }
    if (this.config.codex.unsubscribe_idle_hours > 0 && this.codex.connected)
      for (const topic of this.store.all<Topic>(
        "SELECT * FROM topics WHERE orphaned=0 AND codex_archived=0 AND last_activity_at<?",
        Date.now() - this.config.codex.unsubscribe_idle_hours * 3600000,
      )) {
        if (
          topic.thread_id &&
          this.codex.subscribed.has(topic.thread_id) &&
          !this.store.get(
            "SELECT 1 FROM turns WHERE thread_id=? AND completed_at IS NULL",
            topic.thread_id,
          )
        ) {
          await this.codex.call("thread/unsubscribe", {
            threadId: topic.thread_id,
          });
          this.codex.subscribed.delete(topic.thread_id);
          this.codex.unsubscribedIdleAt.set(topic.thread_id, Date.now());
        }
      }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.outputs.close();
    this.sync.close();
    this.controller.abort();
    this.codex.off("notification", this.handleNotification);
    this.codex.off("request", this.handleRequest);
    this.codex.off("disconnected", this.handleDisconnect);
    this.codex.close();
    await Promise.allSettled([
      ...this.loops,
      ...(this.reconnecting ? [this.reconnecting] : []),
    ]);
    await this.poller.workers.drain();
    await this.notifications.drain();
  }
}
