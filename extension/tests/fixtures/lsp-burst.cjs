// Reply to the even lines in reverse order, then exit with the rest pending.
const Lsp = require("vscode-languageserver-protocol/node");

const requestCount = Number(process.argv[2]);
const reader = new Lsp.StreamMessageReader(process.stdin);
const requests = [];

reader.listen((request) => {
  requests.push(request);
  if (requests.length !== requestCount) return;

  // A single burst followed by immediate exit can close the client's stdin
  // before it has dispatched every reply buffered on stdout.
  const replies = [];
  for (const request of requests.reverse()) {
    if (request.params.position.line % 2 !== 0) continue;
    const json = JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      result: { contents: request.params.textDocument.uri },
    });
    replies.push(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
  }
  process.stdout.end(replies.join(""), () => process.exit(0));
});
