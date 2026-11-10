import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
async function cli(args: string[], config?: string) {
  const home = await mkdtemp(join(tmpdir(), "ctc-cli-"));
  try {
    if (config !== undefined) {
      const path = join(home, "config.toml");
      await writeFile(path, config);
      args = [...args, "--config", path];
    }
    return spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", ...args],
      {
        cwd: root,
        env: { ...process.env, HOME: home, CTC_TEST_TOKEN: "fake-test-token" },
        encoding: "utf8",
        timeout: 10000,
      },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
const valid =
  '[telegram]\ntoken_env="CTC_TEST_TOKEN"\nchat_id=-100\nallowed_user_ids=[7]\n';

test("CLI help needs neither configuration nor credentials", async () => {
  for (const flag of ["--help", "-h"]) {
    const result = await cli([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ctc \[run\|doctor\|link\]/);
    assert.doesNotMatch(result.stderr, /ENOENT|Missing telegram/);
  }
});
test("CLI preserves first command when --config is absent", async () => {
  const result = await cli(["unknown-command"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown command unknown-command/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
});
test("CLI rejects a missing config flag value", async () => {
  const result = await cli(["doctor", "--config"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--config requires a path/);
});
test("CLI validates configuration before connecting for every command", async () => {
  for (const command of ["run", "doctor", "link"]) {
    const result = await cli([command], `${valid}typo=true\n`);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown config key telegram.typo/);
    assert.doesNotMatch(result.stderr, /fake-test-token/);
  }
});
test("CLI rejects unsupported uncertain retries with verified reason", async () => {
  const result = await cli(
    ["doctor"],
    `${valid}[turns]\nretry_uncertain=true\n`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /absence from history is not conclusive/);
  assert.match(result.stderr, /retry_uncertain must be false/);
});

test("review4_startup_failure_closes_runtime_and_exits_nonzero_without_hanging", async () => {
  const { harness } = await import("./helpers/harness.js");
  const h = await harness();
  try {
    const config = join(h.dir, "cli.toml");
    const stopped = join(h.dir, "stopped");
    await writeFile(
      config,
      `${valid}[codex]\nsocket=${JSON.stringify(join(h.dir, "daemon.sock"))}\n[state]\ndir=${JSON.stringify(join(h.dir, "cli-state"))}\n`,
    );
    const preload = join(h.dir, "failure.mts");
    await writeFile(
      preload,
      `import {ClientRuntime} from ${JSON.stringify(join(root, "src/runtime.ts"))};
import {BotApi} from ${JSON.stringify(join(root, "src/telegram/api.ts"))};
import {writeFileSync} from "node:fs";
globalThis.fetch=async()=>new Response(JSON.stringify({ok:true,result:{id:42}}),{status:200});
BotApi.prototype.call=async()=>({id:42});
ClientRuntime.prototype.start=async function(){await this.codex.connect();setInterval(()=>{},10000);throw Error("injected startup failure");};
const stop=ClientRuntime.prototype.stop;
ClientRuntime.prototype.stop=async function(){await stop.call(this);writeFileSync(${JSON.stringify(stopped)},String(this.codex.connected));};`,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        preload,
        join(root, "src/cli.ts"),
        "--config",
        config,
      ],
      {
        cwd: root,
        env: { ...process.env, CTC_TEST_TOKEN: "fake-test-token" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", resolve);
    });
    clearTimeout(timer);
    assert.equal(code, 1, stderr);
    assert.match(stderr, /injected startup failure/);
    assert.equal(await readFile(stopped, "utf8"), "false");
  } finally {
    await h.close();
  }
});

test("poller_fatal_signal_closes_runtime_and_exits_nonzero_without_hanging", async () => {
  const { harness } = await import("./helpers/harness.js");
  const h = await harness();
  try {
    const config = join(h.dir, "cli.toml");
    const stopped = join(h.dir, "stopped");
    await writeFile(
      config,
      `${valid}[codex]\nsocket=${JSON.stringify(join(h.dir, "daemon.sock"))}\n[state]\ndir=${JSON.stringify(join(h.dir, "cli-state"))}\n`,
    );
    const preload = join(h.dir, "failure.mts");
    await writeFile(
      preload,
      `import {ClientRuntime} from ${JSON.stringify(join(root, "src/runtime.ts"))};
import {BotApi} from ${JSON.stringify(join(root, "src/telegram/api.ts"))};
import {PollingConflict} from ${JSON.stringify(join(root, "src/telegram/poller.ts"))};
import {writeFileSync} from "node:fs";
globalThis.fetch=async()=>new Response(JSON.stringify({ok:true,result:{id:42}}),{status:200});
BotApi.prototype.call=async()=>({id:42});
ClientRuntime.prototype.start=async function(){await this.codex.connect();setInterval(()=>{},10000);this.failure=Promise.resolve(new PollingConflict("Conflict: terminated by other getUpdates request"));};
const stop=ClientRuntime.prototype.stop;
ClientRuntime.prototype.stop=async function(){await stop.call(this);writeFileSync(${JSON.stringify(stopped)},String(this.codex.connected));};`,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        preload,
        join(root, "src/cli.ts"),
        "--config",
        config,
      ],
      {
        cwd: root,
        env: { ...process.env, CTC_TEST_TOKEN: "fake-test-token" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", resolve);
    });
    clearTimeout(timer);
    assert.equal(code, 3, stderr);
    assert.match(
      await readFile(
        join(root, "deploy/codex_telegram_client.service"),
        "utf8",
      ),
      /^RestartPreventExitStatus=3$/m,
    );
    assert.equal(
      (
        stderr.match(
          /Telegram polling conflict: Conflict: terminated by other getUpdates request; stopping/g,
        ) ?? []
      ).length,
      1,
    );
    assert.equal(await readFile(stopped, "utf8"), "false");
  } finally {
    await h.close();
  }
});
