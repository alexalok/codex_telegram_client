import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, mkdirSync, renameSync } from "node:fs";
import { copyFile, mkdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
} from "node:path";
import type { Config } from "../config/index.js";
import { escapeHtml } from "../render/index.js";
import { KeyedWorkers, type Store } from "../store/index.js";
import type { Topic } from "../sync/index.js";
import type { Sender } from "../telegram/sender.js";
export interface FileRow {
  file_id: number;
  thread_id: string;
  path: string;
  content_key: string;
  size: number;
  slug: string;
  snapshot_path: string | null;
  created_at: number;
}
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
      rel !== ".." &&
      !isAbsolute(rel))
  );
};
async function hash(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const part of createReadStream(path)) digest.update(part);
  return `sha256:${digest.digest("hex")}`;
}
type Reference = { start: number; end: number; path: string; label: string };
const localPath = (text: string) => /^(?:\/(?!\/)|~\/|\$HOME\/)/.test(text);
function references(text: string): Reference[] {
  const protectedSpans: [number, number][] = [];
  const found: Reference[] = [];
  const overlaps = (start: number, end: number) =>
    protectedSpans.some(([a, b]) => start < b && end > a);
  const protect = (start: number, end: number) =>
    protectedSpans.push([start, end]);
  // Fences may be unfinished while streaming; protect through end of text.
  const fences = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/gm;
  for (let match = fences.exec(text); match; match = fences.exec(text)) {
    if (overlaps(match.index, fences.lastIndex)) continue;
    const marker = match[1] ?? "```";
    const close = new RegExp(
      `^ {0,3}${marker[0]}{${marker.length},}[ \t]*(?:\\n|$)`,
      "gm",
    );
    close.lastIndex = fences.lastIndex;
    const ending = close.exec(text);
    const end = ending ? close.lastIndex : text.length;
    protect(match.index, end);
    fences.lastIndex = end;
  }
  for (const match of text.matchAll(/(`+)([\s\S]*?)\1/g)) {
    const start = match.index,
      end = start + match[0].length;
    if (overlaps(start, end)) continue;
    protect(start, end);
    const path = match[2] ?? "";
    if (localPath(path) && !path.includes("\n"))
      found.push({ start, end, path, label: "" });
  }
  // Protect whole links and URLs even when their destination is not local.
  for (const match of text.matchAll(/!?\[([^\]]*)\]\(<?([^)>]+)>?\)/g)) {
    const start = match.index,
      end = start + match[0].length;
    if (overlaps(start, end)) continue;
    protect(start, end);
    const path = match[2] ?? "";
    if (localPath(path))
      found.push({ start, end, path, label: match[1] ?? "" });
  }
  for (const match of text.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]+/gi))
    protect(match.index, match.index + match[0].length);
  for (const match of text.matchAll(
    /(?:\/(?!\/)|~\/|\$HOME\/)[^\s`<>"'\[\]{}]+/g,
  )) {
    const start = match.index;
    if (start > 0 && !/[\s([{"'*_]/.test(text[start - 1] ?? "")) continue;
    let path = match[0].replace(/[.,;:!?]+$/, "");
    while (
      path.endsWith(")") &&
      (path.match(/\)/g)?.length ?? 0) > (path.match(/\(/g)?.length ?? 0)
    )
      path = path.slice(0, -1).replace(/[.,;:!?]+$/, "");
    const opening = text.slice(0, start).match(/[*_]+$/)?.[0];
    const closing = opening ? [...opening].reverse().join("") : "";
    if (closing && path.endsWith(closing))
      path = path.slice(0, -closing.length);
    const end = start + path.length;
    if (path.length > 1 && !overlaps(start, end))
      found.push({ start, end, path, label: "" });
  }
  return found.sort((a, b) => b.start - a.start);
}
function code(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
  return `${fence}${text.includes("`") ? ` ${text} ` : text}${fence}`;
}
function humanSize(size: number): string {
  if (size < 1024) return `${size} B`;
  const power = Math.min(3, Math.floor(Math.log(size) / Math.log(1024)));
  return `${(size / 1024 ** power).toFixed(1)} ${["B", "KB", "MB", "GB"][power]}`;
}
function capturedTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
export class Files {
  private locks = new KeyedWorkers();
  constructor(
    readonly store: Store,
    readonly sender: Sender,
    readonly config: Config,
    readonly configPath = join(
      homedir(),
      ".config",
      "codex_telegram_client",
      "config.toml",
    ),
  ) {}
  async classify(topic: Topic, input: string): Promise<string | null> {
    const expanded = input
      .replace(/^~(?=\/)/, homedir())
      .replace(/^\$HOME(?=\/)/, homedir());
    if (!isAbsolute(expanded)) return null;
    let path: string;
    try {
      path = await realpath(expanded);
      if (!(await stat(path)).isFile()) return null;
    } catch {
      return null;
    }
    const threadId = topic.thread_id ?? topic.former_thread_id;
    const rows = this.store.all<{ id: number }>(
      "SELECT id FROM topics WHERE thread_id=? OR former_thread_id=?",
      threadId,
      threadId,
    );
    const canonical = async (root: string) => {
      try {
        return await realpath(root);
      } catch {
        return resolve(root);
      }
    };
    if (path === (await canonical(this.configPath))) return null;
    const exemptions = rows.flatMap((row) => [
      join(this.config.state.dir, "topics", String(row.id), "inbox"),
      join(this.config.state.dir, "topics", String(row.id), "outbox"),
    ]);
    exemptions.push(join(this.config.codex.home, "generated_images"));
    for (const root of exemptions)
      if (inside(await canonical(root), path)) return path;
    for (const root of [
      this.config.codex.home,
      join(homedir(), ".ssh"),
      join(homedir(), ".gnupg"),
      this.config.state.dir,
    ])
      if (inside(await canonical(root), path)) return null;
    for (const root of [
      ...this.config.files.allowed_roots,
      topic.cwd,
      "/tmp",
    ]) {
      const realRoot = await canonical(root);
      if (inside(realRoot, path)) {
        if (
          relative(realRoot, path)
            .split(/[\\/]/)
            .some((segment) => segment.startsWith("."))
        )
          continue;
        return path;
      }
    }
    return null;
  }
  async register(topic: Topic, input: string): Promise<FileRow> {
    return this.locks.run(
      topic.thread_id ?? topic.former_thread_id ?? topic.id,
      async () => {
        const path = await this.classify(topic, input);
        if (!path) throw Error("File path is not deliverable");
        const threadId = topic.thread_id ?? topic.former_thread_id;
        if (!threadId) throw Error("Thread missing");
        const info = await stat(path, { bigint: true });
        const size = Number(info.size);
        let contentKey: string;
        let temporary: string | null = null;
        if (size <= this.config.files.snapshot_max_bytes) {
          contentKey = await hash(path);
          const existing = this.store.get<FileRow>(
            "SELECT * FROM files WHERE thread_id=? AND path=? AND content_key=?",
            threadId,
            path,
            contentKey,
          );
          if (existing) return existing;
          const outbox = join(
            this.config.state.dir,
            "topics",
            String(topic.id),
            "outbox",
          );
          await mkdir(outbox, { recursive: true, mode: 0o700 });
          temporary = join(outbox, `.${randomUUID()}.tmp`);
          await copyFile(path, temporary, constants.COPYFILE_FICLONE);
          const copyHash = await hash(temporary);
          if (copyHash !== contentKey) {
            await copyFile(path, temporary, constants.COPYFILE_FICLONE);
            contentKey = await hash(temporary);
          } else contentKey = copyHash;
        } else contentKey = `stat:${info.size}:${info.mtimeNs}`;
        const existing = this.store.get<FileRow>(
          "SELECT * FROM files WHERE thread_id=? AND path=? AND content_key=?",
          threadId,
          path,
          contentKey,
        );
        if (existing) {
          if (temporary) await rm(temporary, { force: true });
          return existing;
        }
        const snapshotSize = temporary
          ? Number((await stat(temporary)).size)
          : size;
        return this.store.transaction(() => {
          const fileId = Number(
            this.store.get("SELECT COALESCE(MAX(file_id),0)+1 AS id FROM files")
              ?.id ?? 1,
          );
          const slug = this.slug(threadId, basename(path), fileId);
          let snapshot: string | null = null;
          if (temporary) {
            snapshot = join(
              this.config.state.dir,
              "topics",
              String(topic.id),
              "outbox",
              String(fileId),
              basename(path),
            );
            mkdirSync(dirname(snapshot), { recursive: true, mode: 0o700 });
            renameSync(temporary, snapshot);
          }
          this.store.run(
            "INSERT INTO files(file_id,thread_id,path,content_key,size,slug,snapshot_path,created_at) VALUES(?,?,?,?,?,?,?,?)",
            fileId,
            threadId,
            path,
            contentKey,
            snapshotSize,
            slug,
            snapshot,
            Date.now(),
          );
          const row = this.store.get<FileRow>(
            "SELECT * FROM files WHERE file_id=?",
            fileId,
          );
          if (!row) throw Error("Registry insert failed");
          return row;
        });
      },
    );
  }
  private slug(threadId: string, filename: string, fileId: number): string {
    const parts = parse(filename);
    const clean = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_|_$/g, "");
    let name = clean(parts.name);
    if (name.replace(/_/g, "").length < 2) name = "file";
    const ext = clean(parts.ext.slice(1)).slice(0, 8).replace(/_+$/g, "");
    for (let n = 0; ; n++) {
      const suffix = `${n ? `_${n}` : ""}${ext ? `_${ext}` : ""}`;
      const budget = 32 - 5 - suffix.length;
      const candidate =
        budget < 2
          ? `file_${fileId}`
          : `${name.slice(0, budget).replace(/_+$/g, "")}${suffix}`;
      if (
        !this.store.get(
          "SELECT 1 FROM files WHERE thread_id=? AND slug=?",
          threadId,
          candidate,
        )
      )
        return candidate;
    }
  }
  async transform(topic: Topic, itemId: string, text: string): Promise<string> {
    let result = text;
    for (const { start, end, path: raw, label } of references(text)) {
      let replacement = code(raw);
      try {
        if (/:\d+(?::\d+)?$/.test(raw)) replacement = code(basename(raw));
        else {
          const path = await this.classify(topic, raw);
          if (path && /\.(png|jpe?g|webp|gif|bmp)$/i.test(path)) {
            this.store.run(
              "INSERT OR IGNORE INTO output_media(item_id,path,kind,state) VALUES(?,?,'image','pending')",
              itemId,
              path,
            );
            replacement = label || basename(path);
          } else if (path) {
            const file = await this.register(topic, path);
            replacement = `${code(basename(path))} /get_${file.slug}`;
          }
        }
      } catch {
        // A disappearing/unreadable file must not discard the final answer.
        console.error(
          "File registration failed; retaining the reference as code",
        );
      }
      result = result.slice(0, start) + replacement + result.slice(end);
    }
    return result;
  }
  async get(topic: Topic, slug: string, replyId: number): Promise<void> {
    const threadId = topic.thread_id ?? topic.former_thread_id;
    const file = this.store.get<FileRow>(
      "SELECT * FROM files WHERE thread_id=? AND slug=?",
      threadId,
      slug,
    );
    const params = {
      message_thread_id: topic.message_thread_id,
      reply_parameters: { message_id: replyId },
    };
    let reason = "not found";
    if (file) {
      reason = file.snapshot_path ? "unavailable" : "too large for Telegram";
      if (file.snapshot_path) {
        try {
          await stat(file.snapshot_path);
          await this.sender.send(
            "get_reply",
            `${topic.id}:${replyId}`,
            0,
            topic.id,
            {
              method: "sendDocument",
              params: {
                ...params,
                caption: `<code>${escapeHtml(file.path)}</code> · ${humanSize(file.size)} · captured ${capturedTime(file.created_at)}`,
                parse_mode: "HTML",
              },
              upload: {
                field: "document",
                path: file.snapshot_path,
                filename: basename(file.path),
              },
            },
          );
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    await this.sender.send("get_reply", `${topic.id}:${replyId}`, 0, topic.id, {
      method: "sendMessage",
      params: { ...params, text: `${reason}${file ? `: ${file.path}` : ""}` },
    });
  }
  async deliverMedia(
    topic: Topic,
    itemId: string,
    messageId: number,
  ): Promise<void> {
    for (const media of this.store.all<{
      id: number;
      path: string;
      state: string;
    }>(
      "SELECT * FROM output_media WHERE item_id=? AND state NOT IN ('done','failed')",
      itemId,
    )) {
      const send = async (
        method: "sendPhoto" | "sendDocument",
        seq: number,
      ) => {
        const intent = this.store.sendIntent(
          "output_media",
          String(media.id),
          seq,
          topic.id,
        );
        this.store.run(
          "UPDATE output_media SET send_id=?,state='in_flight' WHERE id=?",
          intent.id,
          media.id,
        );
        return this.sender.send<{ message_id: number }>(
          "output_media",
          String(media.id),
          seq,
          topic.id,
          {
            method,
            params: {
              message_thread_id: topic.message_thread_id,
              reply_parameters: { message_id: messageId },
            },
            upload: {
              field: method === "sendPhoto" ? "photo" : "document",
              path: media.path,
            },
          },
        );
      };
      try {
        let result: { message_id: number };
        if ((await stat(media.path)).size > 10 * 1024 * 1024)
          result = await send("sendDocument", 1);
        else {
          try {
            result = await send("sendPhoto", 0);
          } catch {
            result = await send("sendDocument", 1);
          }
        }
        this.store.run(
          "UPDATE output_media SET message_id=?,state='done' WHERE id=?",
          result.message_id,
          media.id,
        );
      } catch (error) {
        this.store.run(
          "UPDATE output_media SET state='failed' WHERE id=?",
          media.id,
        );
        console.error(
          `Media delivery failed for row ${media.id}; continuing remaining images`,
        );
      }
    }
  }
}
