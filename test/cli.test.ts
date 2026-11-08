import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
