import { generateWake } from "./contracts/generate-wake.ts";
import { checkClients } from "./contracts/check.ts";
import { z } from "zod";
import * as chat from "./contracts.ts";
import { routes, schemas, socket, type Endpoint } from "./contracts/index.ts";

const contracts = [...schemas].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const names = new Map<unknown, string>(contracts.map(([name, schema]) => [schema, name]));
const defaults = new Set<z.ZodType>([chat.Live, chat.OpenSession, chat.SessionRow, chat.ChatGroup]);

function snake(key: string) {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z])([A-Z][a-z])/g, "$1_$2").toLowerCase();
}

function ident(key: string) {
  return /^(type|match|ref|mod|move|impl|async|await|loop|use|in|enum|struct|fn|gen|return|box|where|final|abstract|unsafe|as|for|priv|static)$/.test(key) ? `r#${key}` : key;
}

function variant(value: string | number) {
  if (typeof value !== "string") throw Error("Only string enum variants are supported");
  if (!/^[a-z][a-z0-9]*(?:[. _-][a-z][a-z0-9]*)*$/.test(value)) throw Error(`Unsupported variant: ${value}`);
  return value.split(/[. _-]/).map(word => word[0]!.toUpperCase() + word.slice(1)).join("");
}

// Serde consumes the outer discriminator before decoding the nested enum.
const outerTags = new Map<z.ZodType, string>();
for (const [, schema] of contracts) {
  if (!(schema instanceof z.ZodDiscriminatedUnion)) continue;
  for (const option of schema.options) {
    if (option instanceof z.ZodDiscriminatedUnion) {
      if (outerTags.has(option)) throw Error("A nested union must have one outer tag");
      outerTags.set(option, schema.def.discriminator);
    }
  }
}

function checkShape(schema: unknown, field = false) {
  if (!(schema instanceof z.ZodType)) throw Error("Expected a Zod schema");
  if ("coerce" in schema.def && schema.def.coerce) throw Error("Unsupported coercion");
  if (schema instanceof z.ZodObject && schema.def.catchall && !(schema.def.catchall instanceof z.ZodNever)) {
    throw Error("Unsupported object key policy");
  }
  if (schema instanceof z.ZodString && schema.format) throw Error(`Unsupported string format: ${schema.format}`);
  const checks = schema.def.checks ?? [];
  if (field && schema instanceof z.ZodString && schema.minLength === 1 && checks.length === 1) return;
  if (checks.length || (!field && schema instanceof z.ZodNumber && schema.format === "safeint")) {
    throw Error("Unsupported constraint. Add a matching Rust decoder first.");
  }
}

function rustType(schema: unknown, field = false): string {
  checkShape(schema, field);
  const name = names.get(schema);
  if (name) return name;
  if (schema instanceof z.ZodNullable) return `Option<${rustType(schema.unwrap())}>`;
  if (schema instanceof z.ZodArray) return `Vec<${rustType(schema.element)}>`;
  if (schema instanceof z.ZodRecord && schema.keyType instanceof z.ZodString) {
    checkShape(schema.keyType);
    return `std::collections::HashMap<String, ${rustType(schema.valueType)}>`;
  }
  if (schema instanceof z.ZodNull) return "()";
  if (schema instanceof z.ZodString) return "String";
  if (schema instanceof z.ZodBoolean) return "bool";
  if (schema instanceof z.ZodNumber) {
    if (schema.format === "safeint") return "i64";
    if (schema.format === "int32") return "i32";
    if (schema.format === "uint32") return "u32";
    if (!schema.format) return "f64";
  }
  if (schema instanceof z.ZodLiteral && schema.value === true) return "True";
  throw Error(`Unsupported field, export nested objects and enums by name: ${String(schema)}`);
}

function fieldDecoder(value: unknown): string {
  if (value instanceof z.ZodNumber && value.format === "safeint") return "integer";
  if (value instanceof z.ZodString && value.minLength === 1) return "nonempty";
  return "";
}

function fieldType(schema: unknown, attrs: string[]) {
  const optional = schema instanceof z.ZodOptional;
  if (optional) checkShape(schema);
  const inner = optional ? schema.unwrap() : schema;
  const nullable = inner instanceof z.ZodNullable;
  if (nullable) checkShape(inner);
  const value = nullable ? inner.unwrap() : inner;
  let type = rustType(value, true);
  // Serde's Option alone accepts both null and missing. Preserve the distinction on input.
  let decoder = fieldDecoder(value);
  if (optional) {
    attrs.push("default", 'skip_serializing_if = "Option::is_none"');
    if (nullable && schema.meta()?.distinguishNull) {
      if (decoder) throw Error("Unsupported constraint on a clearable field");
      type = `Option<${type}>`;
      decoder = "present";
    } else if (!nullable) decoder = decoder ? `optional_${decoder}` : "present";
    else if (decoder) decoder = `nullable_${decoder}`;
  } else if (nullable) {
    decoder = decoder ? `nullable_${decoder}` : "required";
  }
  if (optional || nullable) type = `Option<${type}>`;
  if (decoder) attrs.push(`deserialize_with = "${decoder}"`);
  return type;
}

function fields(object: z.ZodObject, tag?: string, outer?: string) {
  checkShape(object);
  if (tag && object.def.catchall) throw Error("Unsupported strict union variant");
  const lines: string[] = [];
  const indent = tag ? "        " : "    ";
  for (const [key, schema] of Object.entries(object.shape)) {
    if (key === tag || key === outer) continue;
    if (!/^[a-z][a-zA-Z0-9_]*$/.test(key)) throw Error(`Unsupported key: ${key}`);
    const field = snake(key);
    const attrs = field === key ? [] : [`rename = "${key}"`];
    const type = fieldType(schema, attrs);
    if (attrs.length) lines.push(`${indent}#[serde(${attrs.join(", ")})]`);
    lines.push(`${indent}${tag ? "" : "pub "}${ident(field)}: ${type},`);
  }
  return lines.join("\n");
}

function literal(object: z.ZodObject, key: string): string {
  const tag = object.shape[key];
  if (!(tag instanceof z.ZodLiteral) || typeof tag.value !== "string") throw Error(`Expected string discriminator ${key}`);
  checkShape(tag);
  return tag.value;
}

function declaration([name, schema]: typeof contracts[number]) {
  checkShape(schema);
  const derives = ["Clone", ...schema.meta()?.sensitive ? [] : ["Debug"], "Deserialize", "Serialize", "PartialEq"];
  if (schema instanceof z.ZodTuple && !schema.def.rest) {
    const items = schema.def.items.map(item => `pub ${rustType(item)}`);
    return `#[derive(${derives.join(", ")})]\npub struct ${name}(${items.join(", ")});`;
  }
  if (schema instanceof z.ZodEnum) {
    const variants = schema.options.map(v => `    #[serde(rename = "${v}")]\n    ${variant(v)},`);
    const enumSource = `#[derive(${derives.join(", ")}, Copy, Eq)]\npub enum ${name} {\n${variants.join("\n")}\n}`;

    const arms = schema.options.map(v => `            Self::${variant(v)} => "${v}",`);
    return `${enumSource}

impl ${name} {
    pub fn as_str(self) -> &'static str {
        match self {
${arms.join("\n")}
        }
    }
}`;
  }
  if (schema instanceof z.ZodObject) {
    if (defaults.has(schema) || schema.meta()?.rustDefault) derives.push("Default");
    if (schema === chat.ChatGroup || schema.meta()?.rustEq) derives.push("Eq");
    const policy = schema.def.catchall instanceof z.ZodNever ? "#[serde(deny_unknown_fields)]\n" : "";
    return `#[derive(${derives.join(", ")})]\n${policy}pub struct ${name} {\n${fields(schema)}\n}`;
  }
  if (schema instanceof z.ZodUnion && !(schema instanceof z.ZodDiscriminatedUnion)) {
    const variants = schema.options.map((item: unknown) => {
      const type = rustType(item, item instanceof z.ZodNumber);
      const label = names.get(item) ?? (item instanceof z.ZodArray ? "List" : item instanceof z.ZodRecord ? "Map"
        : type === "String" ? "Text" : type === "bool" ? "Flag" : type === "f64" ? "Number" : "Integer");
      const check = type === "i64" ? '#[serde(deserialize_with = "integer")] ' : "";
      return `    ${label}(${check}${type}),`;
    });
    return `#[derive(${derives.join(", ")})]\n#[serde(untagged)]\npub enum ${name} {\n${variants.join("\n")}\n}`;
  }
  if (!(schema instanceof z.ZodDiscriminatedUnion)) throw Error(`Unsupported contract: ${name}`);
  const tag = schema.def.discriminator;
  const variants = schema.options.map((option: unknown) => {
    if (option instanceof z.ZodDiscriminatedUnion) {
      const tags = new Set(option.options.map((v: unknown) => {
        if (!(v instanceof z.ZodObject)) throw Error(`Unsupported nested union: ${name}`);
        return literal(v, tag);
      }));
      const [value] = tags;
      if (tags.size !== 1 || !value || !names.has(option)) throw Error(`Ambiguous nested union: ${name}`);
      return `    #[serde(rename = "${value}")]\n    ${variant(value)}(${rustType(option)}),`;
    }
    if (!(option instanceof z.ZodObject)) throw Error(`Expected object variant: ${name}`);
    const value = literal(option, tag);
    const body = fields(option, tag, outerTags.get(schema));
    return `    #[serde(rename = "${value}")]\n    ${variant(value)}${body ? ` {\n${body}\n    }` : ""},`;
  });
  return `#[derive(${derives.join(", ")})]\n#[serde(tag = "${tag}")]\npub enum ${name} {\n${variants.join("\n")}\n}`;
}

const banner = "// Generated from Portal by bun run contracts. Do not edit.";
const header = `${banner}
use crate::wire::*;
use serde::{Deserialize, Serialize};`;

const source = [header, ...contracts.map(contract => {
  try {
    return declaration(contract);
  } catch (error) {
    throw Error(`Cannot generate ${contract[0]}`, { cause: error });
  }
})].join("\n\n") + "\n";

function queryFields(query: z.ZodObject) {
  const lines: string[] = [];
  lines.push("    let mut params = url::form_urlencoded::Serializer::new(String::new());");
  for (const [field, schema] of Object.entries(query.shape)) {
    const optional = schema instanceof z.ZodOptional;
    const inner = optional ? schema.unwrap() : schema;
    const many = inner instanceof z.ZodArray;
    if (!((many ? inner.element : inner) instanceof z.ZodString)) throw Error(`Expected string query field: ${field}`);
    const item = `query.${ident(snake(field))}`;
    const value = many || optional ? "value" : `&${item}`;
    const pair = `params.append_pair("${field}", ${value});`;
    if (many) lines.push(`    for value in ${optional ? `${item}.iter().flatten()` : `&${item}`} { ${pair} }`);
    else if (optional) lines.push(`    if let Some(value) = &${item} { ${pair} }`);
    else lines.push(`    ${pair}`);
  }
  lines.push("    let query = params.finish();", "    if !query.is_empty() { path.push('?'); path.push_str(&query); }");
  return lines;
}

function multipart(shape: z.ZodObject, file: string) {
  const lines = ["    let form = reqwest::multipart::Form::new();"];
  for (const [key, field] of Object.entries(shape.shape)) {
    const optional = field instanceof z.ZodOptional;
    const schema = optional ? field.unwrap() : field;
    const item = `body.${ident(snake(key))}`;
    const value = optional ? "value" : item;
    const text = schema instanceof z.ZodString ? value : `serde_json::to_string(&${value}).expect("form field serializes as JSON")`;
    const pair = `form.text("${key}", ${text})`;
    lines.push(optional ? `    let form = match ${item} { Some(value) => ${pair}, None => form };` : `    let form = ${pair};`);
  }
  lines.push(`    let form = files.into_iter().fold(form, |form, part| form.part("${file}", part));`);
  return lines;
}

function operation(key: string, { name, query, body, response }: Endpoint, suffix = "") {
  const match = /^(GET|POST|DELETE) (\/api\/[a-z0-9_\-/{}]+)$/.exec(key);
  if (!match || !/^[a-z][a-z0-9_]*$/.test(name)) throw Error(`Unsupported endpoint: ${key} ${name}`);
  const [, method, template] = match;
  const args: string[] = [], segments: string[] = [], lines: string[] = [];
  const path = template!.replace(/\{(\w+)\}/g, (_, param: string) => {
    args.push(`${ident(param)}: &str`);
    segments.push(`segment(${ident(param)})`);
    return "{}";
  });
  const base = segments.length ? `format!("${path}", ${segments.join(", ")})` : `"${path}${suffix}".to_owned()`;
  lines.push(`    let ${query ? "mut " : ""}path = ${base};`);
  if (query) {
    args.push(`query: ${rustType(query)}`);
    lines.push(...queryFields(query));
  }
  let payload = method === "POST" ? 'Body::Json(Ok(b"{}".to_vec()))' : "Body::None";
  if (body === "wav") {
    args.push("body: Vec<u8>");
    payload = "Body::Wav(body)";
  } else if (body && "multipart" in body) {
    args.push(`body: ${rustType(body.multipart)}`, "files: Vec<reqwest::multipart::Part>");
    lines.push(...multipart(body.multipart, body.file));
    payload = "Body::Multipart(form)";
  } else if (body) {
    args.push(`body: ${rustType(body)}`);
    payload = "Body::Json(serde_json::to_vec(&body))";
  }
  const type = typeof response === "string" ? "Raw" : rustType(response);
  lines.push(`    Call::new(Method::${method}, path, ${payload})`);
  const constant = response === "binary" && !segments.length ? `pub const ${name.toUpperCase()}_PATH: &str = "${path}";\n\n` : "";
  return `${constant}pub fn ${ident(name)}(${args.join(", ")}) -> Call<${type}> {\n${lines.join("\n")}\n}`;
}

const calls: string[] = [];
for (const [key, endpoint] of [...routes].toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
  calls.push(operation(key, endpoint));
  for (const [filter, option] of Object.entries(endpoint.variants ?? {})) {
    calls.push(operation(key, option, `?${filter}`));
  }
}

const api = [banner, `pub const SOCKET: &str = "${socket.path}";`, ...calls].join("\n\n") + "\n";

async function write(path: string, content: string) {
  const output = new URL(`../../clients/${path}`, import.meta.url);
  if (process.argv.includes("--check")) {
    if (!await Bun.file(output).exists() || await Bun.file(output).text() !== content) {
      throw Error(`Stale ${path}. Run bun run contracts from the repo root and commit the output.`);
    }
  } else {
    await Bun.write(output, content);
  }
}

await write("crates/contracts/src/contracts.rs", source);
await write("crates/api/src/api.rs", api);
await write("android/src/bot/nako/rune/WakeContracts.kt", generateWake());
// The push worker runs even when the WASM client is closed.
const me = [...routes].find(([, endpoint]) => endpoint.name === "get_me");
if (!me || !me[0].startsWith("GET ") || me[1].response !== chat.Me) throw Error("Expected get_me to return Me");
await write("web/public/push-api.js", `${banner}
async function getMe() {
  const response = await fetch(${JSON.stringify(me[0].slice(4))}, { cache: 'no-store', credentials: 'same-origin' })
  return response.ok ? response.json() : null
}
`);
if (process.argv.includes("--check")) await checkClients();
