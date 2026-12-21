import * as EffectVitest from "@effect/vitest";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, Schema, Stream } from "effect";
import * as Vitest from "vite-plus/test";

import * as Host from "../src/index.ts";
import * as Runtimes from "../src/Runtimes/Rpcs.ts";

const it = EffectVitest.makeMethods(Vitest.it);

const runtime = Schemas.RuntimeId.make("rt_1");
const notebook = Schemas.Notebook.make({
  id: Schemas.NotebookId.make("nb_1"),
  project_id: Schemas.ProjectId.make("proj_1"),
  name: "Example",
  path: null,
  modified_at: null,
  operations: ["runtime.start"],
});
const run = Schemas.Run.make({
  id: Schemas.RunId.make("run_1"),
  notebook_id: notebook.id,
  runtime_id: runtime,
  created_at: Schemas.Timestamp.make("2026-12-21T12:00:00Z"),
  origin: { kind: "code", code: "42" },
  state: { status: "queued" },
});

Vitest.test(
  "a runtime can report execution records and removals but cannot edit the notebook",
  () => {
    const accepts = Schema.is(Runtimes.Report);
    const record = (event: string, data: unknown) => ({ _tag: "Record", event: { event, data } });
    Vitest.expect(accepts(record("run", { run }))).toBe(true);
    Vitest.expect(accepts(record("execution.removed", { id: "exec_1" }))).toBe(true);
    Vitest.expect(accepts(record("run", { run: {} }))).toBe(false);
    Vitest.expect(accepts(record("notebook", { notebook }))).toBe(false);
    Vitest.expect(accepts(record("cell.removed", { id: "cell_1" }))).toBe(false);
    Vitest.expect(accepts(record("runtime.removed", { id: runtime }))).toBe(false);
  },
);

it.layer(Host.Runtimes.layerUnavailable)((it) => {
  it.effect("a host without compute rejects every command and has no reports", () =>
    Effect.gen(function* () {
      const client = yield* Runtimes.Service;
      const cell = Schemas.CellId.make("cell_1");
      const commands = [
        client.Start({ runtime, notebook }),
        client.Run({
          runtime,
          run: { ...run, origin: { kind: "cells", cell_ids: [cell] } },
          cells: [],
        }),
        client.Execute({ runtime, run }),
        client.Cancel({ runtime, run: run.id }),
        client.Interrupt({ runtime }),
        client.Reply({ runtime, input: Schemas.ItemId.make("input_1"), value: "" }),
        client.Stop({ runtime }),
      ];
      for (const command of commands) {
        const error = yield* Effect.flip(command);
        Vitest.expect(error).toBeInstanceOf(Runtimes.Unavailable);
        Vitest.expect(error.message).toContain("no compute backend");
      }
      Vitest.expect(yield* Stream.runCollect(client.Reports({ runtime }))).toEqual([]);
    }),
  );
});
