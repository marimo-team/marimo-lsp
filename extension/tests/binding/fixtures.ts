import * as Schemas from "@marimo-team/host-protocol/Schemas";
import { Schema } from "effect";

// Host stream objects, decoded through the protocol so they match the wire.

const AT = "2026-01-01T00:00:00Z";

export const execution = (
  id: string,
  cell: string | null,
  state: unknown = { status: "running", started_at: AT },
) =>
  Schema.decodeUnknownSync(Schemas.Execution)({
    id,
    run_id: "r1",
    runtime_id: "rt1",
    caused_by_id: null,
    cell_id: cell,
    code_fingerprint: "f",
    created_at: AT,
    state,
  });

export const completed = (outcome: unknown = { kind: "succeeded" }) => ({
  status: "completed",
  started_at: AT,
  completed_at: AT,
  outcome,
  depends_on: {},
});

export const failure = (error: Record<string, unknown>) =>
  completed({
    kind: "failed",
    error: {
      kind: "exception",
      message: "boom",
      source: null,
      severity: "error",
      range: null,
      name: null,
      traceback: null,
      related: [],
      ...error,
    },
  });

export const output = (
  execution: string,
  media: { mimetype: string; data: string } | null,
) =>
  Schema.decodeUnknownSync(Schemas.Output)({
    id: `o-${execution}`,
    execution_id: execution,
    media,
  });

export const text = (
  id: string,
  execution: string,
  seq: number,
  stream: "stdout" | "stderr",
  value: string,
) =>
  Schema.decodeUnknownSync(Schemas.Console)({
    id,
    execution_id: execution,
    seq,
    content: { kind: "text", stream, text: value },
  });

export const consoleMedia = (
  id: string,
  execution: string,
  seq: number,
  media: { mimetype: string; data: string },
) =>
  Schema.decodeUnknownSync(Schemas.Console)({
    id,
    execution_id: execution,
    seq,
    content: { kind: "media", media },
  });
