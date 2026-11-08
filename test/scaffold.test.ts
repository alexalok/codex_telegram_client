import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("committed protocol has a generator version and strict ESM build", () => {
  assert.match(
    readFileSync("src/codex/generated/VERSION", "utf8"),
    /codex-cli /,
  );
  const config = JSON.parse(readFileSync("tsconfig.json", "utf8"));
  assert.equal(config.compilerOptions.strict, true);
  assert.equal(config.compilerOptions.module, "NodeNext");
});
