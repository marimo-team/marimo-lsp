/**
 * Generates Rust request types and handlers from the notebook RPC schemas.
 * @module
 */
import { execFileSync } from "node:child_process";

import { type Schema, SchemaRepresentation } from "effect";

import { writeGenerated } from "../../../scripts/generated.mts";
import { Rpcs } from "../src/internal/Rpcs.ts";

type WireType = SchemaRepresentation.Representation;
const declarations = new Map<string, string>();

/** Maps the encoded schema to the Rust type used by Serde. */
function rustType(type: WireType): string {
  switch (type._tag) {
    case "String":
      return "String";
    case "Boolean":
      return "bool";
    // The current schemas use numbers for integer positions and column indices.
    case "Number":
      return "i64";
    case "Null":
      return "()";
    case "Reference":
      return type.$ref;
    case "Arrays":
      if (type.elements.length === 0 && type.rest.length === 1) {
        return `Vec<${rustType(type.rest[0])}>`;
      }
      break;
    case "Objects": {
      const [index] = type.indexSignatures;
      if (type.propertySignatures.length === 0 && type.indexSignatures.length === 1) {
        return `BTreeMap<${rustType(index.parameter)}, ${rustType(index.type)}>`;
      }
      break;
    }
    case "Union": {
      const inner = type.types.filter((t) => t._tag !== "Null");
      if (inner.length === 1 && type.types.length === 2) return `Option<${rustType(inner[0])}>`;
      if (type.types.every((t) => t._tag === "Literal" && typeof t.literal === "string")) {
        return "String";
      }
      break;
    }
    case "Declaration":
      if (type.representation?.id === "effect/schema/Json") return "serde_json::Value";
  }
  throw new Error(`Unsupported Rust RPC schema: ${type._tag}`);
}

function renderFields(type: SchemaRepresentation.Objects, visibility: "pub " | "") {
  let tag = "";
  const fields: string[] = [];
  for (const field of type.propertySignatures) {
    if (field.name === "_tag" && field.type._tag === "Literal") {
      tag = String(field.type.literal);
      continue;
    }
    let value = rustType(field.type);
    // Nullable values serialize as null. Absent optional fields stay absent.
    if (field.isOptional && !value.startsWith("Option<")) {
      fields.push('#[serde(skip_serializing_if = "Option::is_none")]');
      value = `Option<${value}>`;
    }
    fields.push(`${visibility}${String(field.name)}: ${value},`);
  }
  return { tag, fields: fields.join("\n") };
}

/** Tagged unions become internally tagged Serde enums, including variants with no fields. */
function renderDeclaration(name: string, type: WireType) {
  const derive = "#[derive(Clone, Debug, Deserialize, Serialize)]";
  if (type._tag === "Union" && type.types.every((t) => t._tag === "Objects")) {
    const variants = type.types.map((variant) => {
      const { tag, fields } = renderFields(variant, "");
      if (!tag) throw new Error(`Expected a tagged variant in ${name}`);
      return fields ? `${tag} { ${fields} },` : `${tag},`;
    });
    return `${derive}
#[serde(tag = "_tag")]
pub(crate) enum ${name} {
${variants.join("\n")}
}`;
  }
  if (type._tag !== "Objects") return `pub(crate) type ${name} = ${rustType(type)};`;
  const { tag, fields } = renderFields(type, "pub ");
  const serde = tag ? `#[serde(tag = "_tag", rename = ${JSON.stringify(tag)})]\n` : "";
  return `${derive}
${serde}pub(crate) struct ${name} {
${fields}
}`;
}

/** Emits each named type once, even when several operations share it. */
function renderType(schema: Schema.Top) {
  const { representation, references } = SchemaRepresentation.toRepresentation(schema.ast, {
    referencePolicy: ({ identifier }) => identifier?.replace(/Encoded$/, ""),
  });
  for (const [name, type] of Object.entries(references)) {
    if (!declarations.has(name)) declarations.set(name, renderDeclaration(name, type));
  }
  return rustType(representation);
}

const variants: string[] = [];
const methods: string[] = [];
const dispatchArms: string[] = [];

for (const rpc of Rpcs.requests.values()) {
  const tag = rpc._tag;
  const handler = tag.replace(/(?!^)([A-Z])/g, "_$1").toLowerCase();
  const payload = renderType(rpc.payloadSchema);
  const success = renderType(rpc.successSchema);
  const error = rpc.errorSchema.ast._tag === "Never" ? undefined : renderType(rpc.errorSchema);
  const output = error ? `Result<${success}, ${error}>` : success;

  variants.push(`${tag}(${payload}),`);
  const returnType = output === "()" ? "" : ` -> ${output}`;
  methods.push(`fn ${handler}(&mut self, payload: ${payload})${returnType};`);

  const call = `self.${handler}(payload)`;
  const encode = error ? "encode_result" : "encode_success";
  const response = output === "()" ? `{ ${call}; encode_success(()) }` : `${encode}(${call})`;
  dispatchArms.push(`Request::${tag}(payload) => ${response},`);
}

const source = `// Generated from @marimo-team/tools RPC schemas by \`just codegen\`. Do not edit.
//! Request and response types shared by the notebook reader, writer, and analyzer.
//!
//! Each RPC schema supplies the JSON field names. On write, Serde omits
//! absent optional fields and keeps nulls for nullable fields.
use std::collections::BTreeMap;
use serde::{Deserialize,Serialize};
use super::{encode_success, encode_result};

${[...declarations.values()].join("\n\n")}

#[derive(Deserialize)]
#[serde(tag="tag", content="payload")]
enum Request {
${variants.join("\n")}
}

/// Handles the notebook operations exposed by the library.
pub(crate) trait RpcHandler {
${methods.join("\n")}

/// Decodes one request and serializes the handler's response as an Effect exit.
fn dispatch(&mut self, request: &str) -> serde_json::Result<String> {
    match serde_json::from_str(request)? {
        ${dispatchArms.join("\n")}
    }
}
}
`;

writeGenerated(
  "rust/src/generated.rs",
  execFileSync("rustfmt", ["--edition", "2024"], { input: source, encoding: "utf8" }),
);
