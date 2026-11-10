#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CodexClient } from "./codex/client.js";
import { loadConfig } from "./config/index.js";
import { doctor } from "./doctor.js";
import { ClientRuntime } from "./runtime.js";
import { Store } from "./store/index.js";
import { PollingConflict } from "./telegram/poller.js";
import { createSender } from "./telegram/sender.js";

const args = process.argv.slice(2);
async function main(): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "ctc [run|doctor|link] [--config PATH]\nOne Codex daemon, one Telegram forum group. Configure token_env, chat_id and allowed_user_ids before linking.\nlink validates permissions and records the group in the local state database. It sends no chat message.",
    );
    return;
  }
  const configIndex = args.indexOf("--config");
  if (configIndex >= 0 && !args[configIndex + 1])
    throw Error("--config requires a path");
  const path = resolve(
    configIndex >= 0
      ? (args[configIndex + 1] ?? "")
      : join(homedir(), ".config", "codex_telegram_client", "config.toml"),
  );
  const command =
    args.filter(
      (_, i) => configIndex < 0 || (i !== configIndex && i !== configIndex + 1),
    )[0] ?? "run";
  if (!["run", "doctor", "link"].includes(command))
    throw Error(`Unknown command ${command}`);
  const config = loadConfig(
    await readFile(path, "utf8"),
    process.env,
    dirname(path),
  );
  const store = new Store(join(config.state.dir, "state.db"));
  const codex = new CodexClient(config.codex.socket, {
    approvalsReviewer: config.codex.approvals_reviewer,
  });
  const sender = createSender(store, config);
  codex.on("warning", (message) => console.warn(message));
  if (command === "doctor" || command === "link") {
    try {
      for (const message of await doctor(config, codex, sender.api))
        console.log(message);
      if (command === "link") {
        const linked = store.getState("chat_id");
        if (linked && linked !== String(config.telegram.chat_id))
          throw Error(
            "State belongs to a different group; use a separate state.dir",
          );
        store.setState("chat_id", config.telegram.chat_id);
        console.log(
          `Linked group ${config.telegram.chat_id}; run ctc to start polling`,
        );
      }
    } finally {
      codex.close();
      store.close();
    }
    return;
  }
  const linked = store.getState("chat_id");
  if (linked && linked !== String(config.telegram.chat_id))
    throw Error("State belongs to a different group; use a separate state.dir");
  store.setState("chat_id", config.telegram.chat_id);
  const me = await sender.api.call<{ id: number }>("getMe");
  const runtime = new ClientRuntime(store, codex, sender, config, me.id, path);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await runtime.stop();
    store.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  try {
    await runtime.start();
    throw await runtime.failure;
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "ctc startup failed",
    );
    await runtime.stop();
    store.close();
    process.exit(error instanceof PollingConflict ? 3 : 1);
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : "ctc failed");
  process.exit(1);
});
