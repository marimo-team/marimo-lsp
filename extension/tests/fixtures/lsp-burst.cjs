// Reply to the even lines in reverse order, then exit with the rest pending.
const Lsp = require("vscode-languageserver-protocol/node");

const count = Number(process.argv[2]);
const reader = new Lsp.StreamMessageReader(process.stdin);
const writer = new Lsp.StreamMessageWriter(process.stdout);
const requests = [];

reader.listen(async (request) => {
  requests.push(request);
  if (requests.length !== count) return;
  const replies = requests
    .reverse()
    .filter(({ params }) => params.position.line % 2 === 0);
  await Promise.all(
    replies.map(({ id, params }) =>
      writer.write({
        jsonrpc: "2.0",
        id,
        result: { contents: params.textDocument.uri },
      }),
    ),
  );
  process.exit(0);
});
