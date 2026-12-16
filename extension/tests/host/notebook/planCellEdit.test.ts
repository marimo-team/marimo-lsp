import { expect } from "@effect/vitest";
import { Document } from "@marimo-team/host";
import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Effect } from "effect";
import { Digest } from "effect/crypto";

import { planCellEdit } from "../../../src/host/notebook/planCellEdit.ts";
import * as EffectTest from "../../lib/EffectTest.ts";

const it = EffectTest.make(Digest.layerWebCrypto);
const notebookId = Schemas.NotebookId.make("test");

it.effect(
  "replaces the starting cell even when the source matches",
  Effect.fn(function* () {
    const blank = { id: Schemas.CellId.make("blank"), code: "" };
    const editor = { id: Schemas.CellId.make("editor"), code: "" };
    const revision = yield* Document.make(notebookId, [blank]);

    expect(planCellEdit(revision, [editor], new Set([blank.id]))).toMatchObject(
      [
        { kind: "create_cell", cell: editor },
        { kind: "delete_cell", id: blank.id },
      ],
    );
  }),
);

it.effect(
  "keeps an undeclared runtime insertion when the editor reorders cells",
  Effect.fn(function* () {
    const a = { id: Schemas.CellId.make("a"), code: "a" };
    const runtime = { id: Schemas.CellId.make("runtime"), code: "x" };
    const b = { id: Schemas.CellId.make("b"), code: "b" };
    const revision = yield* Document.make(notebookId, [a, runtime, b]);

    expect(planCellEdit(revision, [b, a], new Set([a.id, b.id]))).toEqual([
      {
        kind: "set_order",
        order: [runtime.id, b.id, a.id],
        base_etag: revision.record.order_etag,
      },
    ]);
  }),
);
