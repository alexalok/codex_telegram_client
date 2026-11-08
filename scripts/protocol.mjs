import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const diff = process.argv.includes("--diff");
const target = diff
  ? mkdtempSync(join(tmpdir(), "ctc-protocol-"))
  : resolve("src/codex/generated");
try {
  execFileSync("codex", ["app-server", "generate-ts", "--out", target], {
    stdio: "inherit",
  });
  // The generator omits ESM import extensions; normalize for NodeNext builds.
  const normalize = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) normalize(path);
      else if (path.endsWith(".ts"))
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            /(from\s+["'])(\.[^"']+)(["'])/g,
            (_, a, b, c) => `${a}${b.endsWith(".js") ? b : `${b}.js`}${c}`,
          ),
        );
    }
  };
  normalize(target);
  writeFileSync(join(target, "VERSION"), execFileSync("codex", ["--version"]));
  if (diff)
    process.exitCode =
      spawnSync("git", ["diff", "--no-index", "src/codex/generated", target], {
        stdio: "inherit",
      }).status ?? 1;
} finally {
  if (diff) rmSync(target, { recursive: true, force: true });
}
