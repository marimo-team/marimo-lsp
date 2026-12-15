# @marimo-team/tools

Read, write, and analyze marimo notebooks in Node.js or the browser without
running Python.

```ts
import * as MarimoTools from "@marimo-team/tools";
import { Effect } from "effect";

const analyze = Effect.gen(function* () {
  const tools = yield* MarimoTools.Service;
  const analyzer = yield* tools.makeAnalyzer;
  const { total } = yield* analyzer.update([
    { id: "price", code: "price = 10" },
    { id: "total", code: "total = price * 2" },
  ]);
  return total.parents; // ["price"]
});

await Effect.runPromise(analyze.pipe(Effect.scoped, Effect.provide(MarimoTools.layer)));
```

In an editor, keep one analyzer per open notebook. After each edit, pass all
cells in notebook order with stable IDs. Closing the scope releases the cache.

## Notebook source

```ts
const source = "import marimo\napp = marimo.App()\n";
const roundTrip = Effect.gen(function* () {
  const tools = yield* MarimoTools.Service;
  const notebook = yield* tools.decode(source);
  return yield* tools.encode(notebook);
});

await Effect.runPromise(roundTrip.pipe(Effect.provide(MarimoTools.layer)));
```

The experimental writer can change formatting or omit unsupported options.

## Workers

To move work off the calling thread, replace `MarimoTools.layer` with one of
these layers.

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
