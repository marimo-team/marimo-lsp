# @marimo-team/tools

Language tools for marimo notebooks. Read and write Python source or analyze
cell dependencies and diagnostics without running Python.

```ts
import * as MarimoTools from "@marimo-team/tools";
import { Effect } from "effect";

const source = "import marimo\napp = marimo.App()\n";
const program = Effect.gen(function* () {
  const tools = yield* MarimoTools.Service;
  const notebook = yield* tools.decode(source);
  return yield* tools.encode(notebook);
});

await Effect.runPromise(
  program.pipe(
    // Swap this layer to run the same program in a worker.
    Effect.provide(MarimoTools.layer),
  ),
);
```

The codec needs no cell IDs. Headers accept comments and standalone strings.
Use `Effect.catchReason` to handle a specific failure, such as `MissingApp` on
`MarimoTools.DecodeError` or `UnsupportedAppOption` on `MarimoTools.EncodeError`.

For incremental analysis, yield one analyzer per open notebook and share it
across readers. Pass all cells in order after each edit, keeping their IDs
stable. Closing the scope releases that notebook's cache.

```ts
const analyze = Effect.gen(function* () {
  const tools = yield* MarimoTools.Service;
  const analyzer = yield* tools.makeAnalyzer;
  const price = MarimoTools.CellId.make("price");
  const total = MarimoTools.CellId.make("total");
  const analysis = yield* analyzer.update([
    { id: price, code: "price = 10" },
    { id: total, code: "total = price * 2" },
  ]);
  return analysis[total].parents; // ["price"]
});

await Effect.runPromise(analyze.pipe(Effect.scoped, Effect.provide(MarimoTools.layer)));
```

The Rust core runs as WebAssembly on the calling thread. To move it to a
worker, replace `MarimoTools.layer` with the layer for your platform.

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

The package ships as ESM and includes both module workers and the WASM
binary. If you bundle it, preserve `import.meta.url` and include the assets
it references.

The experimental writer targets marimo 0.26.1. Test on copies as saving can
change formatting or omit unsupported options.

## Development

From this directory, run `just setup` with Node 26, pnpm, rustup, and rustfmt
installed. Run `just lint test` to build and check the package. After editing
the RPC schemas, run `just codegen` to update the Rust bindings.
