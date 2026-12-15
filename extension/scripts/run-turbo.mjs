// @ts-check
/**
 * Run Turbo with hashes for build inputs that live outside extension/.
 *
 * Turbo cannot glob the linked marimo checkout or notebook tools outside its root.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

const extensionDir = NodePath.dirname(
  NodeUrl.fileURLToPath(new URL("../package.json", import.meta.url)),
);
const repositoryDir = NodePath.dirname(extensionDir);
const marimoDir = NodePath.resolve(repositoryDir, ".cache", "marimo");

/** @param {NodeCrypto.Hash} hash @param {string} root @param {string} path */
function hashFile(hash, root, path) {
  hash.update(NodePath.relative(root, path));
  hash.update("\0");
  hash.update(NodeFs.readFileSync(path));
  hash.update("\0");
}

/** @param {string} repository @param {string[]} args */
async function gitOutput(repository, args) {
  const child = NodeChildProcess.spawn("git", args, {
    cwd: repository,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const completed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const chunks = [];
  for await (const chunk of child.stdout) chunks.push(chunk);
  const code = await completed;
  if (code !== 0) throw new Error(`git ${args[0]} exited with code ${code}`);
  return Buffer.concat(chunks);
}

/** @param {string} repository @param {string[]} paths */
async function gitSourceHash(repository, paths) {
  const hash = NodeCrypto.createHash("sha256");
  const outputs = await Promise.all(
    [
      ["rev-parse", ...paths.map((path) => `HEAD:${path}`)],
      ["diff", "--no-ext-diff", "--binary", "HEAD", "--", ...paths],
    ].map((args) => gitOutput(repository, args)),
  );
  for (const output of outputs) {
    hash.update(output);
    hash.update("\0");
  }

  const untracked = await gitOutput(repository, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ...paths,
  ]);
  for (const relativePath of untracked
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort()) {
    hashFile(hash, repository, NodePath.join(repository, relativePath));
  }
  return hash.digest("hex");
}

const tasks = process.argv.slice(2);
if (tasks.length === 0) {
  throw new Error("Pass at least one Turbo task to run");
}
NodeChildProcess.execFileSync("pnpm", ["run", "check:marimo-source"], {
  cwd: extensionDir,
  shell: process.platform === "win32",
  stdio: "inherit",
});
const frontendSourceHash = await gitSourceHash(marimoDir, [
  "frontend",
  "package.json",
  "packages",
  "patches",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
]);

const toolsHash = NodeCrypto.createHash("sha256");
if (tasks.includes("build:extension")) {
  const dist = NodePath.dirname(
    NodeUrl.fileURLToPath(import.meta.resolve("@marimo-team/tools")),
  );
  for (const name of NodeFs.readdirSync(dist).sort()) {
    hashFile(toolsHash, dist, NodePath.join(dist, name));
  }
}
if (tasks.includes("build:renderer")) {
  NodeFs.rmSync(NodePath.join(extensionDir, "dist", "renderer"), {
    recursive: true,
    force: true,
  });
}

NodeChildProcess.execFileSync("pnpm", ["exec", "turbo", "run", ...tasks], {
  cwd: extensionDir,
  env: {
    ...process.env,
    BUILD_NODE_VERSION: process.version,
    MARIMO_TOOLS_HASH: toolsHash.digest("hex"),
    MARIMO_FRONTEND_SOURCE_HASH: frontendSourceHash,
  },
  // Windows cannot execute .cmd shims directly. Resolve pnpm through cmd.exe.
  shell: process.platform === "win32",
  stdio: "inherit",
});
