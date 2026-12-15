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

The codec works without cell IDs. For incremental analysis, create one
analyzer per open notebook with `tools.makeAnalyzer()`. Pass all cells to
`analyzer.update(cells)` after each edit. Use `MarimoTools.CellId.make(id)`
to supply a stable ID for each cell.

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

The package includes both workers and the WASM binary. The experimental
writer targets marimo 0.26.1. Test on copies as saving can change formatting
or omit unsupported options.

## Development

From this directory, run `just setup` with Node 26, pnpm, rustup, and rustfmt
installed. Run `just lint test` to build and check the package. After editing
the RPC schemas, run `just codegen` to update the Rust bindings.
