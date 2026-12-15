/**
 * Generates Rust request types and handlers from the notebook RPC schemas.
 * @module
 */
import { type Schema, SchemaRepresentation } from "effect";

import { Rpcs } from "../src/internal/Rpcs.ts";

type WireType = SchemaRepresentation.Representation;
const records = new Map<string, string>();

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
    case "Never":
      return "std::convert::Infallible";
    case "Reference":
      return type.$ref;
    case "Arrays":
      if (!type.elements.length && type.rest.length === 1) return `Vec<${rustType(type.rest[0])}>`;
      break;
    case "Objects": {
      const [index] = type.indexSignatures;
      if (!type.propertySignatures.length && type.indexSignatures.length === 1)
        return `BTreeMap<${rustType(index.parameter)}, ${rustType(index.type)}>`;
      break;
    }
    case "Union": {
      const inner = type.types.filter((t) => t._tag !== "Null");
      if (inner.length === 1 && type.types.length === 2) return `Option<${rustType(inner[0])}>`;
      if (type.types.every((t) => t._tag === "Literal" && typeof t.literal === "string"))
        return "String";
      break;
    }
    case "Declaration":
      if (type.representation?.id === "effect/schema/Json") return "serde_json::Value";
  }
  throw new Error(`Unsupported Rust RPC schema: ${type._tag}`);
}

function recordFields(type: SchemaRepresentation.Objects, visibility: "pub " | "") {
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
function renderRecord(name: string, type: WireType) {
  const derive = "#[derive(Clone, Debug, Deserialize, Serialize)]";
  if (type._tag === "Union" && type.types.every((t) => t._tag === "Objects")) {
    const variants = type.types.map((variant) => {
      const { tag, fields } = recordFields(variant, "");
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
  const { tag, fields } = recordFields(type, "pub ");
  const serde = tag ? `#[serde(tag = "_tag", rename = ${JSON.stringify(tag)})]\n` : "";
  return `${derive}
${serde}pub(crate) struct ${name} {
${fields}
}`;
}

/** Keep the schema name when Effect describes its encoded form. */
function renderType(schema: Schema.Top) {
  const { representation, references } = SchemaRepresentation.toRepresentation(schema.ast, {
    referencePolicy: ({ identifier }) => identifier?.replace(/Encoded$/, ""),
  });
  for (const [name, type] of Object.entries(references)) {
    if (!records.has(name)) records.set(name, renderRecord(name, type));
  }
  return rustType(representation);
}

const operations = [...Rpcs.requests.values()].map((rpc) => ({
  tag: rpc._tag,
  handler: rpc._tag.replace(/(?!^)([A-Z])/g, "_$1").toLowerCase(),
  payload: renderType(rpc.payloadSchema),
  success: renderType(rpc.successSchema),
  error: renderType(rpc.errorSchema),
}));

const variants = operations.map(({ tag, payload }) => `${tag}(${payload}),`);
const methods = operations.map(({ handler, payload, success, error }) => {
  const output = error === "std::convert::Infallible" ? success : `Result<${success}, ${error}>`;
  return `fn ${handler}(&mut self, payload: ${payload})${output === "()" ? "" : " -> " + output};`;
});
const dispatchArms = operations.map(({ tag, handler, error, success }) => {
  if (success === "()" && error === "std::convert::Infallible")
    return `Request::${tag}(payload) => { self.${handler}(payload); encode_success(()) },`;
  const encode = error === "std::convert::Infallible" ? "encode_success" : "encode_result";
  return `Request::${tag}(payload) => ${encode}(self.${handler}(payload)),`;
});

process.stdout
  .write(`// Generated from @marimo-team/tools RPC schemas by \`just codegen\`. Do not edit.
//! Request and response types shared by the notebook reader, writer, and analyzer.
//!
//! The Effect schemas specify the JSON field names. Optional fields may be
//! absent, while nullable fields use an explicit JSON null.
use std::collections::BTreeMap;
use serde::{Deserialize,Serialize};
use super::{encode_success, encode_result};

${[...records.values()].join("\n\n")}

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
`);
