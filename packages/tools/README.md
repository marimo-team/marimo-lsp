# @marimo-team/tools

TypeScript tools for marimo notebooks.

## Usage

```ts
import { NodeFileSystem } from "@effect/platform-node";
import * as MarimoTools from "@marimo-team/tools";
import { Effect, FileSystem } from "effect";

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const mo = yield* MarimoTools.Service;

  // Read the notebook.
  const source = yield* fs.readFileString("./notebook.py");
  const notebook = yield* mo.decode(source);

  // Analyze the cells.
  const analyzer = yield* mo.makeAnalyzer;
  const cells = notebook.cells.map((cell, index) => ({
    ...cell,
    id: String(index),
  }));
  const setup = notebook.setup && { ...notebook.setup, id: "setup" };
  const analysis = yield* analyzer.update(setup ? { setup, cells } : { cells });

  // Hide the code for cells that define `chart`.
  const cellsForReport = cells.map(({ id, ...cell }) => {
    if (!analysis[id].defs.includes("chart")) {
      return cell;
    }

    return {
      ...cell,
      config: { ...cell.config, hide_code: true },
    };
  });

  // Write the updated notebook to a new file.
  yield* fs.writeFileString(
    "./report.py",
    yield* mo.encode({ ...notebook, cells: cellsForReport }, { generatedWith: "0.26.1" }),
  );
});

await Effect.runPromise(
  program.pipe(
    // Release the analyzer when the program finishes.
    Effect.scoped,
    Effect.provide([NodeFileSystem.layer, MarimoTools.layer]),
  ),
);
```

## Workers

The Rust core runs as WebAssembly, with TypeScript bindings over Effect RPC.

`MarimoTools.layer` runs on the calling thread. `MarimoTools.layerWorker`
runs the same operations in a dedicated worker.

### Node.js

Keep `program` as written above and replace the `Effect.runPromise` call.

```ts
import { NodeWorker } from "@effect/platform-node";
import { Layer } from "effect";

await Effect.runPromise(
  program.pipe(
    Effect.scoped,
    Effect.provide([
      NodeFileSystem.layer,
      Layer.provide(MarimoTools.layerWorker, NodeWorker.layerPlatform),
    ]),
  ),
);
```

### Browser

Share one worker across calls to `decodeNotebook` with a `ManagedRuntime`.

```ts
import { BrowserWorker } from "@effect/platform-browser";
import * as MarimoTools from "@marimo-team/tools";
import { Layer, ManagedRuntime } from "effect";

const runtime = ManagedRuntime.make(
  MarimoTools.layerWorker.pipe(Layer.provide(BrowserWorker.layerPlatform)),
);

function decodeNotebook(source: string): Promise<MarimoTools.Notebook> {
  const program = MarimoTools.Service.use((mo) => mo.decode(source));
  return runtime.runPromise(program);
}

const notebook = await decodeNotebook("import marimo\napp = marimo.App()\n");
```

Call `await runtime.dispose()` when the app shuts down.

## Development

From the repository root, run `just setup` once, then `just test-tools` to build
and test this package. Run `just codegen` after editing the RPC schemas.
