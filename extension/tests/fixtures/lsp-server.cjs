// Write the handshake and subsequent events only on a graceful exit.
const NodeFs = require("node:fs");
const Lsp = require("vscode-languageserver-protocol/node");

const events = [];
const eventsPath = process.argv[2];
const connection = Lsp.createProtocolConnection(process.stdin, process.stdout);

connection.onRequest(Lsp.InitializeRequest.type, async (params) => {
  if (params.initializationOptions === "invalidResult") return null;
  events.push({ initialize: params.capabilities });
  const configuration = (query) =>
    connection.sendRequest(Lsp.ConfigurationRequest.type, query);
  const settings = await configuration({
    items: [
      { section: "ty", scopeUri: "file:///project" },
      { section: "unknown" },
      { section: "ty" },
    ],
  });
  events.push({ settings });
  // Record the errors the server receives for a bad request and a failed handler.
  const recordError = (error) => events.push(error.toJson());
  await configuration({}).catch(recordError);
  await configuration({ items: [{ section: "broken" }] }).catch(recordError);
  // Pyrefly sends multiple batches with one registration ID.
  const register = (globPattern) =>
    connection.sendRequest(Lsp.RegistrationRequest.type, {
      registrations: [
        {
          id: "FILEWATCHER",
          method: Lsp.DidChangeWatchedFilesNotification.method,
          registerOptions: { watchers: [{ globPattern }] },
        },
      ],
    });
  await register("**/pyproject.toml");
  await register("**/*.pyc");
  return { capabilities: {} };
});
connection.onNotification(Lsp.InitializedNotification.type, () => {
  events.push("initialized");
});

let prompt;
connection.onRequest(Lsp.HoverRequest.type, async (_, token) => {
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
