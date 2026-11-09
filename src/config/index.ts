import { homedir } from "node:os";
import { resolve } from "node:path";
import { parse } from "smol-toml";
import { sourceKinds } from "../codex/protocol.js";
export function loadConfig(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  configDirectory = process.cwd(),
) {
  const doc = parse(text) as Record<string, Record<string, unknown>>;
  const known: Record<string, string[]> = {
    telegram: [
      "token_env",
      "chat_id",
      "allowed_user_ids",
      "progress",
      "progress_keep",
      "stream_edit_interval_ms",
      "group_messages_per_minute",
      "edits_per_minute",
      "presence_per_minute",
      "reactions",
      "typing",
      "icons",
    ],
    codex: [
      "socket",
      "default_cwd",
      "unsubscribe_idle_hours",
      "approvals_reviewer",
    ],
    sync: [
      "reconcile_interval_s",
      "full_scan_every_ticks",
      "read_batch",
      "topic_probe_batch",
      "backfill",
      "include_sources",
      "include_cwd_prefixes",
      "mirror_external_turns",
      "archive_on_topic_deleted",
    ],
    turns: ["busy_policy", "retry_uncertain"],
    voice: ["enabled", "base_url", "api_key_env", "model", "language"],
    files: ["snapshot_max_bytes", "allowed_roots"],
    state: ["dir"],
  };
  for (const [section, values] of Object.entries(doc)) {
    const keys = known[section];
    if (!keys) throw Error(`Unknown config section ${section}`);
    for (const key of Object.keys(values))
      if (!keys.includes(key))
        throw Error(`Unknown config key ${section}.${key}`);
  }
  const home = env.HOME ?? homedir();
  const path = (value: string) =>
    resolve(
      configDirectory,
      value.replace(/^~(?=\/|$)/, home).replace(/\$HOME/g, home),
    );
  const section = (name: string) => doc[name] ?? {};
  const str = (s: string, k: string, d: string) => {
    const v = section(s)[k] ?? d;
    if (typeof v !== "string") throw Error(`${s}.${k} must be a string`);
    return v;
  };
  const num = (s: string, k: string, d: number, minimum = 1) => {
    const v = section(s)[k] ?? d;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < minimum)
      throw Error(`${s}.${k} must be positive integer`);
    return v;
  };
  const bool = (s: string, k: string, d: boolean) => {
    const v = section(s)[k] ?? d;
    if (typeof v !== "boolean") throw Error(`${s}.${k} must be boolean`);
    return v;
  };
  const choice = <T extends string>(
    s: string,
    k: string,
    d: T,
    choices: readonly T[],
  ): T => {
    const v = str(s, k, d);
    if (!choices.includes(v as T)) throw Error(`${s}.${k}: unsupported value`);
    return v as T;
  };
  const strings = (s: string, k: string, d: string[]) => {
    const v = section(s)[k] ?? d;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
      throw Error(`${s}.${k} must be string array`);
    return v as string[];
  };
  const tokenEnv = str("telegram", "token_env", "");
  if (!tokenEnv) throw Error("telegram.token_env is required");
  const token = env[tokenEnv];
  if (!token)
    throw Error(`Missing telegram token environment variable ${tokenEnv}`);
  const users = section("telegram").allowed_user_ids;
  if (
    !Array.isArray(users) ||
    !users.length ||
    users.some((x) => typeof x !== "number" || !Number.isSafeInteger(x))
  )
    throw Error("telegram.allowed_user_ids must be non-empty integer array");
  const chat = section("telegram").chat_id;
  if (typeof chat !== "number" || !Number.isSafeInteger(chat) || chat >= 0)
    throw Error("telegram.chat_id must be negative integer");
  const codexHome = path(env.CODEX_HOME ?? `${home}/.codex`);
  const idle = section("codex").unsubscribe_idle_hours ?? 0;
  if (typeof idle !== "number" || idle < 0 || !Number.isFinite(idle))
    throw Error("codex.unsubscribe_idle_hours must be non-negative");
  const icons = section("telegram").icons as Record<string, string> | undefined;
  if (icons)
    for (const [key, value] of Object.entries(icons))
      if (
        !["idle", "running", "waiting"].includes(key) ||
        typeof value !== "string"
      )
        throw Error(`Invalid telegram.icons.${key}`);
  const validSources: readonly string[] = sourceKinds;
  if (
    strings("sync", "include_sources", []).some(
      (x) => !validSources.includes(x),
    )
  )
    throw Error("Invalid sync.include_sources");
  const backfill = str("sync", "backfill", "none");
  if (!/^(none|all|\d+[dhm])$/.test(backfill))
    throw Error("sync.backfill must be none, all or a duration");
  const retry = bool("turns", "retry_uncertain", false);
  if (retry)
    throw Error(
      "on codex 0.164.0 turn/start and turn/steer respond before the user message is recorded, so absence from history is not conclusive; turns.retry_uncertain must be false",
    );
  return {
    telegram: {
      token,
      token_env: tokenEnv,
      chat_id: chat,
      allowed_user_ids: users as number[],
      progress: choice("telegram", "progress", "compact", ["compact", "off"]),
      progress_keep: choice("telegram", "progress_keep", "delete", [
        "collapse",
        "delete",
      ]),
      stream_edit_interval_ms: num("telegram", "stream_edit_interval_ms", 1500),
      group_messages_per_minute: num(
        "telegram",
        "group_messages_per_minute",
        18,
      ),
      edits_per_minute: num("telegram", "edits_per_minute", 60),
      presence_per_minute: num("telegram", "presence_per_minute", 60),
      reactions: bool("telegram", "reactions", true),
      typing: bool("telegram", "typing", true),
      icons: {
        idle: icons?.idle ?? "",
        running: icons?.running ?? "",
        waiting: icons?.waiting ?? "",
      },
    },
    codex: {
      home: codexHome,
      socket: path(
        str("codex", "socket", "") ||
          `${codexHome}/app-server-control/app-server-control.sock`,
      ),
      default_cwd: path(str("codex", "default_cwd", "") || home),
      unsubscribe_idle_hours: idle,
      approvals_reviewer:
        section("codex").approvals_reviewer === undefined
          ? undefined
          : choice("codex", "approvals_reviewer", "user", [
              "user",
              "auto_review",
              "guardian_subagent",
            ]),
    },
    sync: {
      reconcile_interval_s: num("sync", "reconcile_interval_s", 60),
      full_scan_every_ticks: num("sync", "full_scan_every_ticks", 10),
      read_batch: num("sync", "read_batch", 20),
      topic_probe_batch: num("sync", "topic_probe_batch", 5, 0),
      backfill,
      include_sources: strings("sync", "include_sources", [
        "appServer",
        "cli",
        "vscode",
      ]),
      include_cwd_prefixes: strings("sync", "include_cwd_prefixes", []).map(
        path,
      ),
      mirror_external_turns: bool("sync", "mirror_external_turns", true),
      archive_on_topic_deleted: bool("sync", "archive_on_topic_deleted", true),
    },
    turns: {
      busy_policy: choice("turns", "busy_policy", "steer", ["steer", "queue"]),
      retry_uncertain: retry,
    },
    voice: {
      enabled: bool("voice", "enabled", true),
      base_url: str("voice", "base_url", "http://127.0.0.1:10101/v1").replace(
        /\/$/,
        "",
      ),
      api_key: env[str("voice", "api_key_env", "CTC_VOICE_API_KEY")] ?? "",
      model: str("voice", "model", "gpt-4o-transcribe"),
      language: str("voice", "language", ""),
    },
    files: {
      snapshot_max_bytes: num("files", "snapshot_max_bytes", 52428800),
      allowed_roots: strings("files", "allowed_roots", []).map(path),
    },
    state: {
      dir: path(str("state", "dir", "~/.local/state/codex_telegram_client")),
    },
  };
}
export type Config = ReturnType<typeof loadConfig>;
