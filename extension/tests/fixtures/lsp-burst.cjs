// Send one malformed error, then reply to even lines in reverse order and exit.
const Lsp = require("vscode-languageserver-protocol/node");

const requestCount = Number(process.argv[2]);
const reader = new Lsp.StreamMessageReader(process.stdin);
const requests = [];

function frame(id, reply) {
  const json = JSON.stringify({ jsonrpc: "2.0", id, ...reply });
  return `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
}

reader.listen((request) => {
  requests.push(request);
  if (requests.length !== requestCount) return;

  // A single burst followed by immediate exit can close the client's stdin
  // before it has dispatched every reply buffered on stdout.
  const badRequest = requests.find(
    (request) => request.params.position.line === 1,
  );
  const replies = [
    frame(badRequest.id, { error: { message: "Missing error code" } }),
  ];
  for (const request of requests.reverse()) {
    if (request.params.position.line % 2 !== 0) continue;
    replies.push(
      frame(request.id, {
        result: { contents: request.params.textDocument.uri },
      }),
    );
  }
  process.stdout.end(replies.join(""), () => process.exit(0));
});
