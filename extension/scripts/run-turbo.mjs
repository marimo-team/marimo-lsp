// @ts-check
/**
 * Includes local changes to marimo in Turbo's cache key.
 * @module
 *
 * Turbo skips the ignored checkout in .cache/marimo. The pinned commit
 * alone would give an edited frontend the same key as a clean one.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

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
  return NodeChildProcess.execFileSync("git", args, {
    cwd: checkout,
    maxBuffer: Infinity,
  });
}

const hash = NodeCrypto.createHash("sha256");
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
  hash.update(NodeFs.readFileSync(NodePath.join(checkout, path))).update("\0");
}

// Turbo restores cached files but leaves chunks from older builds in place.
NodeFs.rmSync("dist/renderer", { recursive: true, force: true });

const tasks = ["run", "bundle"];
// CI already downloaded the tested tools build. Its artifact digest keys the bundle.
if (process.env.MARIMO_TOOLS_DIGEST) tasks.push("build:frontend", "--only");
NodeChildProcess.execFileSync("turbo", tasks, {
  env: {
    ...process.env,
    BUILD_NODE_VERSION: process.version,
    // Windows and Linux can emit different frontend chunks from the same source.
    BUILD_PLATFORM: process.platform,
    MARIMO_FRONTEND_SOURCE_HASH: hash.digest("hex"),
  },
  shell: process.platform === "win32",
  stdio: "inherit",
});
