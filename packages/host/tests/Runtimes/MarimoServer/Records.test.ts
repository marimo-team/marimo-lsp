import { assert, makeMethods } from "@effect/vitest";
import { Schemas } from "@marimo-team/host-protocol";
import { Effect, HashMap } from "effect";
import { Digest } from "effect/crypto";
import * as Vitest from "vite-plus/test";

import * as Document from "../../../src/Notebook/Document.ts";
import * as Records from "../../../src/Runtimes/MarimoServer/Records.ts";

const it = makeMethods(Vitest.it);

const notebook = Schemas.NotebookId.make("host-notebook");
const runtime = Schemas.RuntimeId.make("host-runtime");
const serverRuntime = Schemas.RuntimeId.make("server-runtime");
const a = Schemas.CellId.make("a");
const fingerprint = Schemas.CodeFingerprint.make("py-ast-v1:server");
const execution = {
  id: Schemas.ExecutionId.make("execution"),
  run_id: null,
  runtime_id: null,
  cell_id: a,
  caused_by_id: null,
  code_fingerprint: fingerprint,
  created_at: null,
  state: {
    status: "completed",
    started_at: null,
    completed_at: null,
    outcome: { kind: "succeeded" },
    depends_on: {},
  },
} satisfies typeof Schemas.Execution.Type;

it.effect("the server's startup snapshot leaves the host's saved results alone", () =>
  Effect.gen(function* () {
    const records = Records.make({ notebook, runtime, serverRuntime });
    const output = Schemas.Output.make({
      id: Schemas.ItemId.make("old-output"),
      execution_id: execution.id,
      media: { mimetype: "text/plain", data: "old" },
    });

    assert.isUndefined(yield* records.translate({ event: "output", data: { output } }));
    assert.isUndefined(yield* records.translate({ event: "execution", data: { execution } }));
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);

it.effect("a kernel-initiated run keeps its identity and dependencies without a request key", () =>
  Effect.gen(function* () {
    const records = Records.make({ notebook, runtime, serverRuntime });
    const time = Schemas.Timestamp.make("2026-12-21T12:00:00Z");
    const run = Schemas.Run.make({
      id: Schemas.RunId.make("server-run"),
      notebook_id: Schemas.NotebookId.make("server-notebook"),
      runtime_id: serverRuntime,
      origin: { kind: "runtime" },
      created_at: time,
      state: { status: "running", started_at: time },
    });

    const started = yield* records.translate({ event: "run", id: "1", data: { run } });
    assert(started?._tag === "Record" && started.event.event === "run");
    const hostRun = started.event.data.run;
    assert.notEqual(hostRun.id, run.id);
    assert.strictEqual(hostRun.notebook_id, notebook);
    assert.strictEqual(hostRun.runtime_id, runtime);

    const b = Schemas.CellId.make("b");
    const document = yield* Document.make(run.notebook_id, [
      { id: a, code: "x = 1" },
      { id: b, code: "x" },
    ]);
    for (const cell of HashMap.values(document.cells)) {
      yield* records.translate({
        event: "cell",
        data: { cell: { ...cell, code_fingerprint: fingerprint } },
      });
    }

    const source = {
      ...execution,
      run_id: run.id,
      runtime_id: serverRuntime,
      created_at: time,
      state: { status: "running", started_at: time },
    } satisfies typeof Schemas.Execution.Type;
    const sourceReport = yield* records.translate({
      event: "execution",
      id: "2",
      data: { execution: source },
    });
    assert(sourceReport?._tag === "Record" && sourceReport.event.event === "execution");
    const hostExecutionId = sourceReport.event.data.execution.id;
    assert.notEqual(hostExecutionId, source.id);

    const dependentReport = yield* records.translate({
      event: "execution",
      id: "3",
      data: {
        execution: {
          ...source,
          id: Schemas.ExecutionId.make("server-dependent"),
          cell_id: b,
          caused_by_id: source.id,
          state: {
            ...execution.state,
            started_at: time,
            completed_at: time,
            depends_on: { x: { execution_id: source.id, update: 1 } },
          },
        },
      },
    });
    assert(dependentReport?._tag === "Record" && dependentReport.event.event === "execution");
    assert.containsSubset(dependentReport.event.data.execution, {
      run_id: hostRun.id,
      runtime_id: runtime,
      code_fingerprint: HashMap.getUnsafe(document.cells, b).code_fingerprint,
      caused_by_id: hostExecutionId,
      state: { depends_on: { x: { execution_id: hostExecutionId, update: 1 } } },
    });
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);

it.effect("nested code without known source gets its own stable host fingerprint", () =>
  Effect.gen(function* () {
    const records = Records.make({ notebook, runtime, serverRuntime });
    const run = Schemas.Run.make({
      id: Schemas.RunId.make("host-run"),
      notebook_id: notebook,
      runtime_id: runtime,
      origin: { kind: "code", code: "await run_child()" },
      created_at: Schemas.Timestamp.make("2026-12-21T12:00:00Z"),
      state: { status: "queued" },
    });
    const accepted = { ...run, id: Schemas.RunId.make("server-run"), runtime_id: serverRuntime };
    yield* records.trackRun({ _tag: "Execute", runtime, run }, Effect.succeed(accepted));

    const parent = { ...execution, run_id: accepted.id, runtime_id: serverRuntime, cell_id: null };
    const submitted = yield* records.translate({
      event: "execution",
      id: "1",
      data: { execution: parent },
    });
    assert(submitted?._tag === "Record" && submitted.event.event === "execution");
    const parentFingerprint = submitted.event.data.execution.code_fingerprint;

    const child = {
      ...parent,
      id: Schemas.ExecutionId.make("child"),
      caused_by_id: parent.id,
      code_fingerprint: Schemas.CodeFingerprint.make("py-ast-v1:child"),
    };
    const nested = yield* records.translate({
      event: "execution",
      id: "2",
      data: { execution: child },
    });
    assert(nested?._tag === "Record" && nested.event.event === "execution");
    const childFingerprint = nested.event.data.execution.code_fingerprint;
    assert.notEqual(childFingerprint, parentFingerprint);
    assert.notEqual(childFingerprint, child.code_fingerprint);

    const inline = { ...child, id: Schemas.ExecutionId.make("inline"), cell_id: a };
    const repeated = yield* records.translate({
      event: "execution",
      id: "3",
      data: { execution: inline },
    });
    assert(repeated?._tag === "Record" && repeated.event.event === "execution");
    assert.strictEqual(repeated.event.data.execution.code_fingerprint, childFingerprint);
  }).pipe(Effect.provide(Digest.layerWebCrypto)),
);
