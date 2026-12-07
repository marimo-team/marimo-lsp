// @ts-check
/// <reference types="mocha" />

const NodeAssert = require("node:assert");
const NodeFs = require("node:fs/promises");
const NodeOs = require("node:os");
const NodePath = require("node:path");
const vscode = require("vscode");

function getExtension() {
  const ext = vscode.extensions.getExtension("marimo-team.vscode-marimo");
  NodeAssert.ok(ext, "Extension should be found");
  return ext;
}

/** marimo's host records, as `marimo._utils.xdg.marimo_state_dir` places them. */
function hostsDirectory() {
  const state =
    process.platform === "win32"
      ? NodePath.join(NodeOs.homedir(), ".marimo")
      : NodePath.join(
          process.env.XDG_STATE_HOME?.trim() ||
            NodePath.join(NodeOs.homedir(), ".local", "state"),
          "marimo",
        );
  return NodePath.join(state, "hosts-v1");
}

suite("extension", () => {
  test("activates and registers its commands", async () => {
    const extension = getExtension();
    await extension.activate();
    NodeAssert.strictEqual(extension.isActive, true);
    const commands = await vscode.commands.getCommands(true);
    for (const { command } of extension.packageJSON.contributes.commands) {
      NodeAssert.ok(commands.includes(command), `${command} is registered`);
    }
  });

  test("publishes a host record that requires its token", async () => {
    const directory = hostsDirectory();
    /** @type {{ url: string; token: string } | undefined} */
    let record;
    const names = (await NodeFs.readdir(directory)).filter((name) =>
      name.endsWith(".json"),
    );
    for (const text of await Promise.all(
      names.map((name) =>
        NodeFs.readFile(NodePath.join(directory, name), "utf8"),
      ),
    )) {
      const found = JSON.parse(text);
      if (found.process?.pid === process.pid) record = found;
    }
    NodeAssert.ok(record, `a record for pid ${process.pid} in ${directory}`);
    NodeAssert.match(record.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    const anonymous = await fetch(`${record.url}/events`);
    NodeAssert.strictEqual(anonymous.status, 401);
    await anonymous.body?.cancel();

    const events = await fetch(`${record.url}/events`, {
      headers: { authorization: `Bearer ${record.token}` },
    });
    NodeAssert.strictEqual(events.status, 200);
    NodeAssert.match(events.headers.get("content-type") ?? "", /event-stream/);
    await events.body?.cancel();
  });
});
