import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { CodexClient } from "./codex/client.js";
import type { Config } from "./config/index.js";
import type { BotApi } from "./telegram/api.js";
import { Voice } from "./voice/index.js";
export async function doctor(
  config: Config,
  codex: CodexClient,
  api: BotApi,
): Promise<string[]> {
  const messages: string[] = [];
  const canonical = async (path: string) => {
    try {
      return await realpath(path);
    } catch {
      return resolve(path);
    }
  };
  const denied = await Promise.all(
    [
      config.codex.home,
      config.state.dir,
      join(homedir(), ".ssh"),
      join(homedir(), ".gnupg"),
    ].map(canonical),
  );
  for (const root of new Set([
    config.codex.default_cwd,
    ...config.files.allowed_roots,
  ])) {
    const path = await canonical(root);
    const blocked = denied.find((deny) => {
      const rel = relative(deny, path);
      return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
    });
    if (blocked)
      messages.push(
        `Warning: configured file root ${root} lies inside denied root ${blocked}; files there cannot be delivered (except managed inbox/outbox/generated images)`,
      );
  }
  if (!codex.connected) await codex.connect();
  messages.push("Codex daemon connected");
  const me = await api.call<{ id: number; username?: string }>("getMe");
  const webhook = await api.call<{ url: string }>("getWebhookInfo");
  if (webhook.url)
    throw Error(
      "A Telegram webhook is configured; polling cannot start. Remove it manually with the Bot API deleteWebhook method (drop_pending_updates=false), then rerun ctc doctor. No webhook was changed.",
    );
  const chat = await api.call<{ is_forum?: boolean; type: string }>("getChat");
  if (chat.type !== "supergroup" || !chat.is_forum)
    throw Error("telegram.chat_id must be a supergroup with Topics enabled");
  const member = await api.call<{
    status: string;
    can_manage_topics?: boolean;
    can_delete_messages?: boolean;
  }>("getChatMember", { user_id: me.id });
  if (
    member.status !== "administrator" ||
    !member.can_manage_topics ||
    !member.can_delete_messages
  )
    throw Error(
      "Bot needs administrator rights: can_manage_topics and can_delete_messages",
    );
  messages.push(
    `Telegram bot @${me.username ?? me.id} has required topic permissions`,
  );
  for (const userId of config.telegram.allowed_user_ids) {
    let user: { status: string; is_anonymous?: boolean; is_member?: boolean };
    try {
      user = await api.call("getChatMember", { user_id: userId });
    } catch {
      throw Error(
        `Cannot verify allowed user ${userId} in the configured group; check the numeric user ID, group membership, and bot access`,
      );
    }
    if (
      user.status === "left" ||
      user.status === "kicked" ||
      (user.status === "restricted" && user.is_member === false)
    )
      throw Error(
        `Allowed user ${userId} is not a member of the configured group (status: ${user.status}); add the user or correct telegram.allowed_user_ids`,
      );
    if (user.is_anonymous)
      messages.push(
        `Warning: allowed user ${userId} posts anonymously; those messages are ignored`,
      );
  }
  const configured = Object.values(config.telegram.icons).filter(Boolean);
  if (configured.length) {
    const icons = await api.call<{ custom_emoji_id: string }[]>(
      "getForumTopicIconStickers",
    );
    for (const id of configured)
      if (!icons.some((icon) => icon.custom_emoji_id === id))
        throw Error(`Unknown forum icon ${id}`);
  }
  if (config.voice.enabled) {
    await new Voice(config.voice).doctor();
    messages.push("Voice endpoint accepts a one-second silent WAV");
  }
  return messages;
}
