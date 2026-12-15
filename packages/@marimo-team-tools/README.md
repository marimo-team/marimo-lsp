# @marimo-team/tools

Read, write, and analyze marimo notebooks in Node.js or the browser without
running Python.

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
  const cells = notebook.cells.map((cell, i) => ({ ...cell, id: String(i) }));
  const analysis = yield* analyzer.update(cells);

  const updated = cells.map(({ id, ...cell }) => {
    // Hide the code for cells that define `chart`.
    if (!analysis[id].defs.includes("chart")) return cell;
    return { ...cell, config: { ...cell.config, hide_code: true } };
  });

  // Write the updated notebook to a new file.
  yield* fs.writeFileString(
    "./report.py",
    yield* mo.encode({
      ...notebook,
      cells: updated,
    }),
  );
});

await Effect.runPromise(
  program.pipe(Effect.scoped, Effect.provide([NodeFileSystem.layer, MarimoTools.layer])),
);
```

Cell positions work as IDs for a single pass. In an editor, reuse the
analyzer and keep IDs stable when cells move.

The experimental writer can change formatting or omit unsupported options.

## Workers

To run the notebook tools in a worker, replace `MarimoTools.layer` with
the layer for your platform.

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
