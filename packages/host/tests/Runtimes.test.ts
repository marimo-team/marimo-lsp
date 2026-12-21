import { Schemas } from "@marimo-team/host-protocol";
import { Schema } from "effect";
import * as Vitest from "vite-plus/test";

import * as Runtimes from "../src/Runtimes/Protocol.ts";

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
