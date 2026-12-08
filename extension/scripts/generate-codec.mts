/** Generate the Python calls and handlers from NotebookCodec's Effect RPC group. */
import { referencePolicy } from "@marimo-team/host-protocol/Host";
import * as Core from "@marimo-team/host-protocol/Schemas";
import { Schema, SchemaRepresentation } from "effect";

import { Rpcs } from "../src/codec/NotebookCodec.ts";

const coreAsts = new Set<Schema.Top["ast"]>(
  Object.values(Core)
    .filter(Schema.isSchema)
    .map((schema) => schema.ast),
);
const records = new Map<string, string>();

/** Python wire types used by the codec. Named marimo models come from core. */
function pythonType(type: SchemaRepresentation.Representation): string {
  switch (type._tag) {
    case "Never":
      return "typing.Never";
    case "String":
      return "str";
    case "Null":
      return "None";
    case "Reference":
      return type.$ref;
    case "Union":
      return type.types.map(pythonType).join(" | ");
    case "Arrays":
      if (type.elements.length === 0 && type.rest.length === 1) {
        return `list[${pythonType(type.rest[0])}]`;
      }
      break;
    case "Objects": {
      const [index] = type.indexSignatures;
      if (
        type.propertySignatures.length === 0 &&
        type.indexSignatures.length === 1
      ) {
        return `dict[${pythonType(index.parameter)}, ${pythonType(index.type)}]`;
      }
      break;
    }
    case "Declaration":
      if (type.representation?.id === "effect/schema/Json") return "typing.Any";
      break;
  }
  throw new Error(`Unsupported Python codec schema: ${type._tag}`);
}

/** Collect named records as the RPCs refer to them. Core owns its Python types. */
function wireType(schema: Schema.Top): string {
  const { representation, references } = SchemaRepresentation.toRepresentation(
    schema.ast,
    {
      referencePolicy: (ref) => {
        const name = referencePolicy(ref);
        return name && coreAsts.has(ref.ast) ? `protocol.${name}` : name;
      },
    },
  );
  for (const [name, record] of Object.entries(references)) {
    if (name.startsWith("protocol.") || records.has(name)) continue;
    if (record._tag !== "Objects")
      throw new Error(`Expected a Python record for ${name}`);
    const fields: string[] = [];
    let tagOptions = "";
    for (const field of record.propertySignatures) {
      if (
        field.name === "_tag" &&
        field.type._tag === "Literal" &&
        typeof field.type.literal === "string"
      ) {
        tagOptions = `, tag_field="_tag", tag=${JSON.stringify(field.type.literal)}`;
        continue;
      }
      if (field.isOptional)
        throw new Error(`Unsupported optional field: ${String(field.name)}`);
      const defaultValue = field.annotations?.default === null ? " = None" : "";
      fields.push(
        `    ${String(field.name)}: ${pythonType(field.type)}${defaultValue}`,
      );
    }
    records.set(
      name,
      `class ${name}(msgspec.Struct, frozen=True${tagOptions}):
    """The ${name} record carried by codec calls and results."""

${fields.join("\n")}`,
    );
  }
  return pythonType(representation);
}

const operations = [...Rpcs.requests.values()].map((rpc) => ({
  tag: rpc._tag,
  handler: rpc._tag.replace(/(?!^)([A-Z])/g, "_$1").toLowerCase(),
  payload: wireType(rpc.payloadSchema),
  success: wireType(rpc.successSchema),
  error: wireType(rpc.errorSchema),
}));
const calls = operations.map(
  ({ tag, payload, success, error }) => `class ${tag}:
    """Call and result for the ${tag} RPC."""

    class Call(msgspec.Struct, frozen=True, tag_field="tag", tag="${tag}"):
        """The payload carried by this request."""

        payload: ${payload}

    type Result = result.Result[${success}, ${error}]`,
);
const methods = operations.map(
  ({ tag, handler }) => `    @abstractmethod
    def ${handler}(self, call: ${tag}.Call, /) -> ${tag}.Result:
        """Handle the ${tag} request."""`,
);
const cases = operations.map(
  ({ tag, handler }) => `            case ${tag}.Call():
                outcome = self.${handler}(call)`,
);

process.stdout.write(`# Copyright 2026 Marimo. All rights reserved.
# Generated from NotebookCodec.Rpcs by \`just codegen\`. Do not edit.

"""The notebook codec's wire types and Python handler interface."""

import typing
from abc import ABC, abstractmethod

import msgspec
from marimo._core import protocol

from marimo_lsp import result


${[...records.values()].join("\n\n\n")}


${calls.join("\n\n\n")}


type Call = ${operations.map(({ tag }) => `${tag}.Call`).join(" | ")}
_decoder = msgspec.json.Decoder[Call](Call)


class Rpcs(ABC):
    """Implement one handler per RPC and expose dispatch to Pyodide."""

${methods.join("\n\n")}

    def dispatch(self, request: str) -> str:
        """Decode an Effect request and return its handler's exit as JSON."""
        call = _decoder.decode(request)
        match call:
${cases.join("\n")}
            case _:
                typing.assert_never(call)
        return result.encode_exit(outcome)
`);
