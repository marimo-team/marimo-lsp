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
  const analysis = yield* analyzer.update(cells);

  // Hide the code for cells that define `chart`.
  const updatedCells = cells.map(({ id, ...cell }) => {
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
    yield* mo.encode({
      ...notebook,
      cells: updatedCells,
    }),
  );
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, MarimoTools.layer])),
);
```

## Workers

The Rust core runs as WebAssembly, with TypeScript bindings over Effect RPC.

`MarimoTools.layer` runs on the calling thread. To run in a dedicated worker,
provide the platform layer to `MarimoTools.layerWorker`.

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

Run `just setup` once, then `just lint test`. Run `just codegen` after editing
the RPC schemas.
