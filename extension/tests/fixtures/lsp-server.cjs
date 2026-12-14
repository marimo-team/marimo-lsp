// Write the handshake and subsequent events only on a graceful exit.
const NodeFs = require("node:fs");
const Lsp = require("vscode-languageserver-protocol/node");

const events = [];
const eventsPath = process.argv[2];
const connection = Lsp.createProtocolConnection(process.stdin, process.stdout);

connection.onRequest(Lsp.InitializeRequest.type, (params) => {
  events.push({ initialize: params.capabilities });
  return { capabilities: {} };
});
let settings;
connection.onNotification(Lsp.InitializedNotification.type, () => {
  events.push("initialized");
  settings = connection.sendRequest(Lsp.ConfigurationRequest.type, {
    items: [
      { section: "ty", scopeUri: "file:///project" },
      { section: "unknown" },
      { section: "ty" },
    ],
  });
});

let prompt;
connection.onRequest(Lsp.HoverRequest.type, async (_, token) => {
  events.push({ settings: await settings });
  // Forward cancellation to the client while the hover is pending.
  prompt = connection
    .sendRequest(
      Lsp.ShowMessageRequest.type,
      { type: Lsp.MessageType.Info, message: "Hover is pending" },
      token,
    )
    .catch((error) => events.push({ cancel: error.code }));
  await prompt;
  return null;
});

connection.onRequest(Lsp.ShutdownRequest.type, async () => {
  await prompt;
  events.push("shutdown");
  return null;
});
connection.onNotification(Lsp.ExitNotification.type, () => {
  events.push("exit");
  NodeFs.writeFileSync(eventsPath, JSON.stringify(events));
  process.exit(0);
});
connection.listen();
