// Disconnect after the first open. The replacement process stays up until shutdown.
const fs = require("node:fs");
const Lsp = require("vscode-languageserver-protocol/node");

const events = process.argv[2];
const firstAttempt = fs.statSync(events).size === 0;
const connection = Lsp.createProtocolConnection(process.stdin, process.stdout);

connection.onRequest(Lsp.InitializeRequest.type, (params) => {
  fs.appendFileSync(events, JSON.stringify(params) + "\n");
  return { capabilities: {} };
});
connection.onNotification(
  Lsp.DidOpenNotebookDocumentNotification.type,
  (params) => {
    const event = firstAttempt ? "open" : "reopen";
    fs.appendFileSync(events, `${event} ${params.notebookDocument.uri}\n`);
    if (firstAttempt) {
      process.exit(1);
    }
  },
);
connection.onNotification(Lsp.DidCloseNotebookDocumentNotification.type, () => {
  fs.appendFileSync(events, "close\n");
});
connection.onRequest(Lsp.ShutdownRequest.type, () => {
  fs.appendFileSync(events, "shutdown\n");
  return null;
});
connection.onNotification(Lsp.ExitNotification.type, () => {
  fs.appendFileSync(events, "exit\n");
  process.exit(0);
});
connection.listen();
