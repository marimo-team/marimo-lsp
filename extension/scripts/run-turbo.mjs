// @ts-check
// Include local edits in the pinned marimo checkout in Turbo's cache key.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const checkout = "../.cache/marimo";
const paths = [
  "frontend",
  "package.json",
  "packages",
  "patches",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
];

/** @param {string[]} args */
function git(...args) {
  return execFileSync("git", args, { cwd: checkout, maxBuffer: Infinity });
}

const hash = createHash("sha256");
hash
  .update(git("rev-parse", ...paths.map((path) => `HEAD:${path}`)))
  .update("\0");
hash
  .update(git("diff", "--no-ext-diff", "--binary", "HEAD", "--", ...paths))
  .update("\0");
const untracked = git(
  "ls-files",
  "--others",
  "--exclude-standard",
  "-z",
  "--",
  ...paths,
);
for (const path of untracked.toString().split("\0").filter(Boolean).sort()) {
  hash.update(path).update("\0");
  hash.update(readFileSync(join(checkout, path))).update("\0");
}

// Clear stale renderer chunks before Turbo restores the current build.
rmSync("dist/renderer", { recursive: true, force: true });

const tasks = ["run", "build:renderer", "build:extension"];
// CI already downloaded the tested tools build. Its artifact digest keys the bundle.
if (process.env.MARIMO_TOOLS_DIGEST) tasks.push("--only");
execFileSync("turbo", tasks, {
  env: {
    ...process.env,
    BUILD_NODE_VERSION: process.version,
    MARIMO_FRONTEND_SOURCE_HASH: hash.digest("hex"),
  },
  shell: process.platform === "win32",
  stdio: "inherit",
});
