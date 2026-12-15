# @marimo-team/tools

Read, write, and analyze marimo notebooks without running Python.

```ts
import * as MarimoTools from "@marimo-team/tools";
import { Effect } from "effect";

const source = "import marimo\napp = marimo.App()\n";
const program = Effect.gen(function* () {
  const tools = yield* MarimoTools.Service;
  const notebook = yield* tools.decode(source);
  return yield* tools.encode(notebook);
});

await Effect.runPromise(program.pipe(Effect.provide(MarimoTools.layer)));
```

The writer is experimental. Saving can change formatting or omit unsupported
options.

For incremental analysis, yield `tools.makeAnalyzer` once per open notebook.
Pass all cells in notebook order to `analyzer.update(cells)` after each edit.
Closing the scope releases the cache.

## Workers

`MarimoTools.layer` runs on the calling thread. To run in a worker, replace
it with the layer for your platform.

**Node.js**

```ts
import { NodeWorker } from "@effect/platform-node";
import { Layer } from "effect";

Layer.provide(MarimoTools.layerWorker, NodeWorker.layerPlatform);
```

**Browser**

```ts
import { BrowserWorker } from "@effect/platform-browser";
import { Layer } from "effect";

Layer.provide(MarimoTools.layerWorker, BrowserWorker.layerPlatform);
```

## Development

Run `just setup` once, then `just lint test`. After changing the RPC schemas,
run `just codegen` to regenerate the Rust bindings.
