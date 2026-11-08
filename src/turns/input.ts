import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, parse } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  CodexClient,
  ConnectionLost,
  DeferredRpcError,
} from "../codex/client.js";
import type { SkillMetadata } from "../codex/generated/v2/SkillMetadata.js";
import type { TextElement } from "../codex/generated/v2/TextElement.js";
import type { UserInput } from "../codex/generated/v2/UserInput.js";
import {
  endedSteer,
  mismatchedSteer,
  queueAdd,
  queueList,
} from "../codex/protocol.js";
import type { Config } from "../config/index.js";
import { escapeHtml, truncateText } from "../render/index.js";
import type { Store } from "../store/index.js";
import type { Sync, Topic } from "../sync/index.js";
import type { Sender } from "../telegram/sender.js";
import type { Entity, Media, Message, Update } from "../telegram/types.js";
import { topicThreadId } from "../telegram/types.js";
export interface InputRow {
  id: number;
  topic_id: number;
  user_id: number;
  operation: "start" | "steer" | "queue";
  payload: string | null;
  client_user_message_id: string;
  state: string;
  attempts: number;
  turn_id: string | null;
  created_at: number;
}
export function flatten(text: string, entities: Entity[] = []): string {
  const supported = entities
    .filter(
      (entity) =>
        ["code", "pre", "text_link"].includes(entity.type) &&
        entity.offset >= 0 &&
        entity.length > 0 &&
        entity.offset + entity.length <= text.length,
    )
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
  const render = (start: number, end: number, list: Entity[]): string => {
    let output = "";
    let position = start;
    for (const entity of list) {
      if (entity.offset < position || entity.offset + entity.length > end)
        continue;
      output += text.slice(position, entity.offset);
      const stop = entity.offset + entity.length;
      const children = list.filter(
        (child) =>
          child !== entity &&
          child.offset >= entity.offset &&
          child.offset + child.length <= stop,
      );
      const value =
        entity.type === "text_link"
          ? render(entity.offset, stop, children)
          : text.slice(entity.offset, stop);
      output +=
        entity.type === "code"
          ? `\`${value}\``
          : entity.type === "pre"
            ? `\`\`\`${entity.language ?? ""}\n${value}\n\`\`\``
            : `[${value}](${entity.url ?? ""})`;
      position = stop;
    }
    return output + text.slice(position, end);
  };
  return render(0, text.length, supported).replace(/^\/(\w+)@\w+/, "/$1");
}
export class Inputs {
  botId = 0;
  private skills = new Map<string, { at: number; items: SkillMetadata[] }>();
  transcribe: (
    bytes: Uint8Array,
    media: Media,
    voice: boolean,
  ) => Promise<string> = async () => {
    throw Error("Voice transcription unavailable");
  };
  onAccepted: (topic: Topic, input: InputRow) => Promise<void> = async () => {};
  constructor(
    readonly store: Store,
    readonly codex: CodexClient,
    readonly sender: Sender,
    readonly sync: Sync,
    readonly config: Config,
  ) {
    sync.finishCreations = () => this.recoverCreations();
  }
  row(id: number): InputRow {
    const row = this.store.get<InputRow>("SELECT * FROM inputs WHERE id=?", id);
    if (!row) throw Error("Input missing");
    return row;
  }
  async accept(update: Update): Promise<void> {
    const message = update.message;
    if (!message?.from) return;
    const command = /^\/(\w+)(?:@\w+)?(?:\s|$)/.exec(message.text ?? "")?.[1];
    if (
      command &&
      ([
        "get",
        "stop",
        "status",
        "sync",
        "new",
        "model",
        "effort",
        "archive",
      ].includes(command) ||
        command.startsWith("get_"))
    ) {
      await this.sender.send(
        "notice",
        `reserved:${update.update_id}`,
        0,
        null,
        {
          method: "sendMessage",
          params: {
            message_thread_id: topicThreadId(message) || undefined,
            text: command.startsWith("get")
              ? "not found"
              : "Client command is unavailable in this input-only context",
          },
        },
      );
      return;
    }

    const linked = this.store.get<{ input_id: number }>(
      "SELECT input_id FROM input_updates WHERE update_id=?",
      update.update_id,
    );
    if (linked) {
      await this.process(linked.input_id);
      return;
    }
    if (message.media_group_id) await delay(1000);
    const updates = message.media_group_id
      ? this.store
          .all<{ json: string }>(
            "SELECT json FROM updates WHERE state='new' ORDER BY update_id",
          )
          .map((row) => JSON.parse(row.json) as Update)
          .filter(
            (u) =>
              u.message?.media_group_id === message.media_group_id &&
              topicThreadId(u.message) === topicThreadId(message) &&
              u.message?.from?.id === message.from?.id,
          )
      : [update];
    const id = this.store.transaction(() => {
      let topic: Topic;
      if (!topicThreadId(message)) {
        const cwd =
          this.store.get<{ pending_cwd: string | null }>(
            "SELECT pending_cwd FROM user_prefs WHERE user_id=?",
            message.from?.id ?? 0,
          )?.pending_cwd ?? this.config.codex.default_cwd;
        const name = (
          message.text ||
          message.caption ||
          (message.voice ? "Voice message" : message.photo ? "Image" : "File")
        ).slice(0, 40);
        const inserted = this.store.run(
          "INSERT INTO topics(create_state,cwd,name_source,tg_name,created_at,updated_at) VALUES ('creating_topic',?,'provisional',?,?,?)",
          cwd,
          name,
          Date.now(),
          Date.now(),
        );
        topic = this.sync.topic(Number(inserted.lastInsertRowid));
        this.store.run(
          "UPDATE user_prefs SET pending_cwd=NULL WHERE user_id=?",
          message.from?.id ?? 0,
        );
      } else
        topic =
          this.sync.byTelegram(topicThreadId(message)) ??
          this.sync.insertTelegram(
            topicThreadId(message),
            message.reply_to_message?.forum_topic_created?.name ?? "New chat",
            message.reply_to_message?.forum_topic_created
              ? "user"
              : "provisional",
          );
      const input = this.store.run(
        "INSERT INTO inputs(topic_id,user_id,client_user_message_id,state,created_at) VALUES (?,?,?,'assembling',?)",
        topic.id,
        message.from?.id ?? 0,
        randomUUID(),
        Date.now(),
      );
      const id = Number(input.lastInsertRowid);
      for (const update of updates)
        this.store.run(
          "INSERT INTO input_updates VALUES (?,?,?)",
          update.update_id,
          id,
          update.message?.message_id ?? 0,
        );
      if (!topicThreadId(message))
        this.store.run(
          "UPDATE topics SET opener_input_id=? WHERE id=?",
          id,
          topic.id,
        );
      return id;
    });
    await this.process(id);
  }
  async process(id: number): Promise<void> {
    const initial = this.row(id);
    return this.sync.locks.run(initial.topic_id, async () => {
      let input = this.row(id);
      if (["sent", "failed", "uncertain"].includes(input.state)) return;
      let topic = this.sync.topic(input.topic_id);
      if (topic.orphaned) return;
      if (topic.codex_archived || topic.desired_archived === 1) return;
      if (input.state === "assembling") {
        try {
          await this.assemble(input, topic);
        } catch (error) {
          if (
            error instanceof ConnectionLost ||
            error instanceof DeferredRpcError
          )
            return;
          await this.fail(input, topic, error);
          return;
        }
        input = this.row(id);
      }
      if (topic.opener_input_id === id) {
        topic = await this.sync.createTopic(topic.id);
        const originals = this.store
          .all<{ message_id: number }>(
            "SELECT message_id FROM input_updates WHERE input_id=? ORDER BY update_id",
            id,
          )
          .map((x) => x.message_id);
        if (!topic.forwarded_message_ids) {
          const forwarded = await this.sender.send<{ message_id: number }[]>(
            "topic_forward",
            String(topic.id),
            0,
            topic.id,
            {
              method: "forwardMessages",
              params: {
                from_chat_id: this.config.telegram.chat_id,
                message_thread_id: topic.message_thread_id,
                message_ids: originals,
              },
              lane: 2,
            },
          );
          this.store.run(
            "UPDATE topics SET forwarded_message_ids=? WHERE id=?",
            JSON.stringify(forwarded.map((x) => x.message_id)),
            topic.id,
          );
        }
        if (!topic.opener_deleted) {
          for (const messageId of originals)
            await this.sender.action("deleteMessage", {
              message_id: messageId,
            });
          this.store.run(
            "UPDATE topics SET opener_deleted=1 WHERE id=?",
            topic.id,
          );
        }
        try {
          const chat = String(this.config.telegram.chat_id).replace(
            /^-100/,
            "",
          );
          await this.sender.send(
            "notice",
            `topic-created:${topic.id}`,
            0,
            null,
            {
              method: "sendMessage",
              params: {
                text: `Created topic <a href="https://t.me/c/${chat}/${topic.message_thread_id}">${escapeHtml(topic.tg_name)}</a>`,
                parse_mode: "HTML",
              },
              lane: 2,
            },
          );
        } catch {
          console.error(
            "General topic-link notice failed; continuing opener",
            topic.id,
          );
        }
        if (!topic.thread_id)
          this.store.run(
            "UPDATE topics SET create_state='pending_thread' WHERE id=?",
            topic.id,
          );
      }
      const transcript = this.store.get<{
        id: number;
        payload: string;
        state: string;
      }>(
        "SELECT * FROM sends WHERE owner_kind='transcript' AND owner_id=?",
        String(id),
      );
      if (transcript && transcript.state !== "done") {
        topic = this.sync.topic(topic.id);
        const spec = JSON.parse(
          transcript.payload,
        ) as import("../telegram/sender.js").SendSpec;
        spec.params.message_thread_id = topic.message_thread_id ?? undefined;
        if (topic.forwarded_message_ids)
          spec.params.reply_parameters = {
            message_id: (
              JSON.parse(topic.forwarded_message_ids) as number[]
            )[0],
          };
        this.store.run(
          "UPDATE sends SET payload=? WHERE id=?",
          JSON.stringify(spec),
          transcript.id,
        );
        try {
          await this.sender.send("transcript", String(id), 0, topic.id, spec);
        } catch (error) {
          await this.fail(input, topic, error);
          return;
        }
      }
      if (!this.codex.connected || !this.codex.available(topic.thread_id ?? ""))
        return;
      try {
        topic = await this.sync.ensureThread(topic.id);
      } catch (error) {
        if (
          error instanceof ConnectionLost ||
          error instanceof DeferredRpcError
        )
          return;
        await this.fail(input, topic, error);
        return;
      }
      await this.onAccepted(topic, input);
      await this.send(input, topic);
    });
  }
  private async fail(
    input: InputRow,
    topic: Topic,
    error: unknown,
  ): Promise<void> {
    this.store.run("UPDATE inputs SET state='failed' WHERE id=?", input.id);
    const message = this.store.get<{ message_id: number }>(
      "SELECT message_id FROM input_updates WHERE input_id=? ORDER BY update_id LIMIT 1",
      input.id,
    );
    await this.sender.send("notice", `input-failed:${input.id}`, 0, topic.id, {
      method: "sendMessage",
      params: {
        message_thread_id: topic.message_thread_id ?? undefined,
        reply_parameters: message
          ? { message_id: message.message_id }
          : undefined,
        text: String(error).replaceAll(
          this.config.telegram.token,
          "[redacted]",
        ),
      },
      lane: 1,
    });
  }
  async assemble(input: InputRow, topic: Topic): Promise<void> {
    const messages = this.store
      .all<{ json: string }>(
        "SELECT u.json FROM updates u JOIN input_updates l ON l.update_id=u.update_id WHERE l.input_id=? ORDER BY u.update_id",
        input.id,
      )
      .map((r) => (JSON.parse(r.json) as Update).message)
      .filter((m): m is Message => !!m);
    const payload: UserInput[] = [];
    let text = "";
    const spans: TextElement[] = [];
    for (const message of messages) {
      let part = flatten(
        message.text ?? message.caption ?? "",
        message.entities ?? message.caption_entities,
      );
      if (
        message.reply_to_message?.from?.id === this.botId &&
        message.reply_to_message.text
      )
        part = `${message.reply_to_message.text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")}\n\n${part}`;
      if (part) text += (text ? "\n" : "") + part;
      if (message.photo?.length) {
        const media = message.photo.at(-1);
        if (media)
          payload.push({
            type: "localImage",
            path: await this.stage(topic, message, media, "image.jpg"),
          });
      }
      if (message.document) {
        const path = await this.stage(
          topic,
          message,
          message.document,
          "file.bin",
        );
        text += (text ? "\n" : "") + "Attached file: ";
        const start = Buffer.byteLength(text);
        text += path;
        spans.push({
          byteRange: { start, end: Buffer.byteLength(text) },
          placeholder: basename(path),
        });
      }
      const audio = message.voice ?? message.audio;
      if (audio) {
        const transcript = await this.transcribe(
          await this.sender.api.download(audio.file_id, audio.file_size),
          audio,
          !!message.voice,
        );
        text += (text ? "\n" : "") + transcript;
        this.store.sendIntent("transcript", String(input.id), 0, topic.id, {
          method: "sendMessage",
          params: {
            message_thread_id: topic.message_thread_id ?? undefined,
            reply_parameters: { message_id: message.message_id },
            text: `<i>${escapeHtml(truncateText(transcript, 4090))}</i>`,
            parse_mode: "HTML",
          },
          lane: 2,
        });
      }
    }
    if (text) {
      const skill = await this.resolveSkill(topic.cwd, text);
      if (skill) {
        payload.unshift({
          type: "skill",
          name: skill.skill.name,
          path: skill.skill.path,
        });
        const removed = Buffer.byteLength(text) - Buffer.byteLength(skill.rest);
        for (const span of spans) {
          span.byteRange.start -= removed;
          span.byteRange.end -= removed;
        }
        text = skill.rest;
      }
      if (text) payload.unshift({ type: "text", text, text_elements: spans });
    }
    this.store.run(
      "UPDATE inputs SET payload=?,state='pending' WHERE id=?",
      JSON.stringify(payload),
      input.id,
    );
  }
  async stage(
    topic: Topic,
    message: Message,
    media: Media,
    fallback: string,
  ): Promise<string> {
    const previous = this.store.get<{ path: string }>(
      "SELECT path FROM inbox_files WHERE topic_id=? AND message_id=?",
      topic.id,
      message.message_id,
    );
    if (previous) return previous.path;
    const bytes = await this.sender.api.download(
      media.file_id,
      media.file_size,
    );
    const directory = join(
      this.config.state.dir,
      "topics",
      String(topic.id),
      "inbox",
    );
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let name = (
      media.file_name ??
      `${message.photo ? "image" : "file"}-${message.message_id}.${parse(fallback).ext.slice(1)}`
    ).replace(/[\\/\x00-\x1f\x7f]/g, "");
    if (name.includes("..") || name === "." || !name)
      name = `${message.photo ? "image" : "file"}-${message.message_id}${parse(fallback).ext}`;
    const points = Array.from(name);
    while (Buffer.byteLength(points.join("")) > 200) points.pop();
    name = points.join("");
    const parsed = parse(name);
    let path = "";
    for (let n = 0; ; n++) {
      path = join(directory, n ? `${parsed.name}-${n}${parsed.ext}` : name);
      try {
        await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    this.store.run(
      "INSERT INTO inbox_files(topic_id,message_id,path,size,created_at) VALUES (?,?,?,?,?)",
      topic.id,
      message.message_id,
      path,
      bytes.length,
      Date.now(),
    );
    return path;
  }
  async refreshSkills(): Promise<void> {
    for (const { cwd } of this.store.all<{ cwd: string }>(
      "SELECT DISTINCT cwd FROM topics WHERE orphaned=0",
    )) {
      const cached = this.skills.get(cwd);
      if (cached && Date.now() - cached.at < 600000) continue;
      try {
        const result = await this.codex.call("skills/list", { cwds: [cwd] });
        this.skills.set(cwd, {
          at: Date.now(),
          items: result.data
            .flatMap((entry) => entry.skills)
            .filter((skill) => skill.enabled),
        });
      } catch (error) {
        console.error("Skill refresh failed", cwd, String(error));
      }
    }
  }
  async resolveSkill(
    cwd: string,
    text: string,
  ): Promise<{ skill: SkillMetadata; rest: string } | undefined> {
    const command = /^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i.exec(text);
    if (!command) return;
    if (
      command[1]?.startsWith("get_") ||
      [
        "get",
        "stop",
        "status",
        "sync",
        "new",
        "model",
        "effort",
        "archive",
      ].includes(command[1] ?? "")
    )
      return;
    let cached = this.skills.get(cwd);
    if (!cached || Date.now() - cached.at >= 600000) {
      const result = await this.codex.call("skills/list", { cwds: [cwd] });
      cached = {
        at: Date.now(),
        items: result.data.flatMap((x) => x.skills).filter((s) => s.enabled),
      };
      this.skills.set(cwd, cached);
    }
    const name = command[1] ?? "";
    const skill =
      cached.items.find((s) => s.name === name) ??
      cached.items.find((s) => s.name === name.replaceAll("_", "-"));
    return skill ? { skill, rest: command[2] ?? "" } : undefined;
  }
  async send(input: InputRow, topic: Topic): Promise<void> {
    if (!topic.thread_id) return;
    let active = this.sync.activeTurns.get(topic.thread_id);
    if (!active) {
      const current = await this.codex.call("thread/read", {
        threadId: topic.thread_id,
        includeTurns: false,
      });
      if (current.thread.status.type === "active") {
        const page = await this.codex.call("thread/turns/list", {
          threadId: topic.thread_id,
          itemsView: "summary",
          limit: 1,
        });
        active = page.data.find((turn) => turn.status === "inProgress")?.id;
        if (active) this.sync.activeTurns.set(topic.thread_id, active);
      }
    }
    const running = active ? { turn_id: active } : undefined;
    const operation = running ? this.config.turns.busy_policy : "start";
    this.store.run(
      "UPDATE inputs SET operation=?,state='in_flight',attempts=attempts+1 WHERE id=?",
      operation,
      input.id,
    );
    const params = {
      threadId: topic.thread_id,
      input: JSON.parse(input.payload ?? "[]") as UserInput[],
      clientUserMessageId: input.client_user_message_id,
    };
    try {
      let turnId: string | null = null;
      if (operation === "queue") await queueAdd(this.codex, params);
      else if (operation === "steer" && running) {
        try {
          turnId = (
            await this.codex.call("turn/steer", {
              ...params,
              expectedTurnId: running.turn_id,
            })
          ).turnId;
        } catch (error) {
          const current = mismatchedSteer(error);
          if (current) {
            this.sync.activeTurns.set(topic.thread_id, current);
            turnId = (
              await this.codex.call("turn/steer", {
                ...params,
                expectedTurnId: current,
              })
            ).turnId;
          } else if (endedSteer(error)) {
            this.sync.activeTurns.delete(topic.thread_id);
            this.store.run(
              "UPDATE inputs SET operation='start' WHERE id=?",
              input.id,
            );
            turnId = (await this.codex.call("turn/start", params)).turn.id;
          } else throw error;
        }
      } else turnId = (await this.codex.call("turn/start", params)).turn.id;
      if (turnId) this.sync.activeTurns.set(topic.thread_id, turnId);
      this.store.transaction(() => {
        this.store.run(
          "UPDATE inputs SET state='sent',turn_id=?,sent_at=? WHERE id=?",
          turnId,
          Date.now(),
          input.id,
        );
        if (turnId)
          this.store.run(
            "INSERT OR IGNORE INTO turns(turn_id,thread_id,started_by,started_at) VALUES (?,?,'telegram',?)",
            turnId,
            topic.thread_id,
            Date.now(),
          );
      });
    } catch (error) {
      this.store.run(
        "UPDATE inputs SET state=? WHERE id=?",
        error instanceof ConnectionLost
          ? "uncertain"
          : error instanceof DeferredRpcError
            ? "pending"
            : "failed",
        input.id,
      );
      if (error instanceof ConnectionLost || error instanceof DeferredRpcError)
        return;
      {
        await this.sync.notice(topic, `input-error:${input.id}`, String(error));
        throw error;
      }
    }
  }
  async recoverCreations(): Promise<void> {
    for (const topic of this.store.all<Topic>(
      "SELECT * FROM topics WHERE create_state='creating_topic' AND opener_input_id IS NULL",
    ))
      await this.sync.locks.run(topic.id, () =>
        this.sync.createTopic(topic.id),
      );
    for (const input of this.store.all<InputRow>(
      "SELECT * FROM inputs WHERE state IN ('assembling','pending') ORDER BY id",
    ))
      try {
        await this.process(input.id);
      } catch (error) {
        if (!(error instanceof DeferredRpcError))
          console.error("Input recovery failed", input.id, String(error));
      }
  }
  async recoverUncertain(): Promise<void> {
    this.store.run(
      "UPDATE inputs SET state='uncertain' WHERE state='in_flight'",
    );
    for (const input of this.store.all<InputRow>(
      "SELECT * FROM inputs WHERE state='uncertain' AND NOT EXISTS (SELECT 1 FROM sends WHERE owner_kind='notice' AND owner_id='uncertain:'||inputs.id AND state='done')",
    )) {
      const topic = this.sync.topic(input.topic_id);
      if (
        !topic.thread_id ||
        topic.orphaned ||
        topic.codex_archived ||
        topic.desired_archived === 1 ||
        !this.codex.available(topic.thread_id)
      )
        continue;
      await this.codex.resume(topic.thread_id);
      let found: string | null = null;
      let queued = false;
      let cursor: string | null = null;
      do {
        const result: Awaited<ReturnType<typeof this.turnPage>> =
          await this.turnPage(topic.thread_id, cursor);
        for (const turn of result.data)
          if (
            turn.items.some(
              (item) =>
                item.type === "userMessage" &&
                item.clientId === input.client_user_message_id,
            )
          )
            found = turn.id;
        cursor = result.data.some(
          (turn) =>
            turn.startedAt !== null &&
            turn.startedAt * 1000 < input.created_at - 5000,
        )
          ? null
          : result.nextCursor;
      } while (cursor && !found);
      if (!found && input.operation === "queue") {
        const result = await queueList(this.codex, topic.thread_id);
        queued = result.data.some(
          (item) => item.clientUserMessageId === input.client_user_message_id,
        );
      }
      if (found || queued)
        this.store.run(
          "UPDATE inputs SET state='sent',turn_id=? WHERE id=?",
          found,
          input.id,
        );
      else
        await this.sync.notice(
          topic,
          `uncertain:${input.id}`,
          "I can't tell whether this reached Codex; resend if needed",
        );
    }
  }
  private turnPage(threadId: string, cursor: string | null) {
    return this.codex.call("thread/turns/list", {
      threadId,
      cursor,
      limit: 100,
      itemsView: "full",
    });
  }
}
