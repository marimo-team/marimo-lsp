import * as NodeChildProcess from "node:child_process";

import * as EffectVitest from "@effect/vitest";
import * as Problems from "@marimo-team/host-protocol/Problems";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect, HashMap, Result, Schema } from "effect";
import { Digest } from "effect/crypto";
import * as Vitest from "vite-plus/test";

import * as Document from "../../src/Notebook/Document.ts";
import edits from "../fixtures/edits.json" with { type: "json" };

const it = EffectVitest.makeMethods(Vitest.it);

const notebookId = Schemas.NotebookId.make("n1");

// The API rejects unknown members anywhere in a request body.
const decodeRequest = Schema.decodeUnknownSync(Schema.toCodecJson(Schemas.EditRequest), {
  onExcessProperty: "error",
});

const decodeChanges = (body: unknown) => decodeRequest(body).changes;

const cellsInOrder = (document: Document.Document) =>
  document.record.order.map((id) => HashMap.getUnsafe(document.cells, id));

it.layer(Digest.layerWebCrypto)((it) => {
  it.effect("an empty document starts unsaved", () =>
    Effect.gen(function* () {
      const empty = yield* Document.make(notebookId);
      Vitest.expect(empty.record.etag).toBe("33568a03de7e627e");
      Vitest.expect(empty.record.saved_etag).toBeNull();
    }),
  );

  it.effect("normalizes line endings before deriving etags", () =>
    Effect.gen(function* () {
      const unix = yield* Document.make(notebookId, [
        { id: Schemas.CellId.make("a"), code: "x = 1\ny = 2\n" },
      ]);
      const windows = yield* Document.make(notebookId, [
        { id: Schemas.CellId.make("a"), code: "x = 1\r\ny = 2\r" },
      ]);
      Vitest.expect(windows).toEqual(unix);
    }),
  );

  it.effect("rejects duplicate cell IDs", () =>
    Effect.gen(function* () {
      const problem = yield* Effect.flip(
        Document.make(notebookId, [
          { id: Schemas.CellId.make("a"), code: "x = 1" },
          { id: Schemas.CellId.make("a"), code: "y = 2" },
        ]),
      );
      Vitest.expect(problem).toBeInstanceOf(Problems.InvalidRequestProblem);
    }),
  );

  it.effect("a fingerprint depends on source alone", () =>
    Effect.gen(function* () {
      const document = yield* Document.make(notebookId, [
        { id: Schemas.CellId.make("a"), code: "x = 1" },
        { id: Schemas.CellId.make("b"), code: "x = 1", name: "named" },
        { id: Schemas.CellId.make("c"), code: "x = 2" },
      ]);

      const fingerprints = cellsInOrder(document).map((cell) => cell.code_fingerprint);

      Vitest.expect(fingerprints[0]).toBe(
        "source-sha256:8ff436def1451285599a1b1ad70800493b8dcafde2912e1a38345633054e4c26",
      );
      Vitest.expect(fingerprints[1]).toBe(fingerprints[0]);
      Vitest.expect(fingerprints[2]).not.toBe(fingerprints[0]);
    }),
  );

  Vitest.describe("marimo edit compatibility", () => {
    const initial = Schema.decodeUnknownSync(Schema.Array(Schemas.CellInput))(edits.initial);
    let expected: Record<string, { touched?: Record<string, unknown> }>;

    // Run the whole batch in one Python process. Each case starts from the
    // same initial document, even when the preceding edit failed.
    Vitest.beforeAll(() => {
      const output = NodeChildProcess.execFileSync(
        "uv",
        ["run", "--frozen", "python", "-m", "tests.notebook_edits"],
        {
          cwd: new URL("../../../../", import.meta.url),
          input: JSON.stringify(edits),
          encoding: "utf8",
        },
      );
      expected = JSON.parse(output);
    }, 30_000);

    it.effect.each(edits.cases)("$case", (entry) =>
      Effect.gen(function* () {
        const initialDocument = yield* Document.make(notebookId, initial);
        // Simulate reading cells from storage in a different order.
        const fresh = Document.fromRecords(
          initialDocument.record,
          cellsInOrder(initialDocument).toReversed(),
        );
        const before = entry.prepare
          ? (yield* Document.apply(fresh, decodeChanges(entry.prepare))).document
          : fresh;
        // A failed edit can return the input record itself. Keep an independent
        // copy so an in-place mutation cannot change both sides of the check.
        const record = structuredClone(before.record);
        const cells = structuredClone(cellsInOrder(before));
        const result = yield* Effect.result(Document.apply(before, decodeChanges(entry.body)));
        Vitest.expect(before.record).toEqual(record);
        Vitest.expect(cellsInOrder(before)).toEqual(cells);

        const outcome = expected[entry.case];
        if (Result.isFailure(result)) {
          const problem = result.failure;
          if (problem instanceof Problems.PreconditionFailedProblem) {
            Vitest.expect(problem.document).toEqual(record);
            Vitest.expect(problem.cell).toEqual(
              cells.find((cell) => cell.id === problem.cell?.id) ?? null,
            );
            Vitest.expect({
              status: 412,
              index: problem.index,
              cell: problem.cell?.id ?? null,
            }).toEqual(outcome);
          } else {
            Vitest.expect({ status: 400 }).toEqual(outcome);
          }
          return;
        }

        const applied = result.success;
        // The response is a map. Its keys must match exactly, in any order.
        Vitest.expect(Object.keys(applied.cells).sort()).toEqual(
          Object.keys(outcome.touched ?? {}).sort(),
        );
        // Compare only the fields shared by both hosts. Each host computes
        // source fingerprints differently and tracks saved revisions locally.
        Vitest.expect({
          status: 200,
          record: applied.document.record,
          cells: cellsInOrder(applied.document),
          touched: applied.cells,
          writes: applied.writes,
        }).toMatchObject(outcome);
      }),
    );
  });
});
