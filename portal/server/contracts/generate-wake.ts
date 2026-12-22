/** Kotlin bindings for the Android wake service, generated from the device contracts. */
import { z } from "zod";
import * as devices from "./devices.ts";

const { endpoints, ...schemas } = devices;
const names = new Map<unknown, string>(Object.entries(schemas).map(([name, schema]) => [schema, name]));
/** The endpoints the wake service calls; their schemas and everything they reference are generated. */
const used = ["wake_stream", "report_wake"];

function camel(key: string) {
  if (!/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(key)) throw Error(`Unsupported key: ${key}`);
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function variant(wire: unknown) {
  if (typeof wire !== "string" || !/^[a-z][a-z0-9]*(?:[. _-][a-z][a-z0-9]*)*$/.test(wire)) throw Error(`Unsupported variant: ${String(wire)}`);
  return wire.split(/[. _-]/).map(word => word[0]!.toUpperCase() + word.slice(1)).join("");
}

function named(schema: unknown) {
  const name = names.get(schema);
  if (!name) throw Error("Export nested objects, enums and unions by name");
  return name;
}

function checkShape(schema: z.ZodType) {
  const checks = schema.def.checks ?? [];
  if (schema instanceof z.ZodString && schema.format) throw Error(`Unsupported string format: ${schema.format}`);
  if (schema instanceof z.ZodString && schema.minLength === 1 && checks.length === 1) return;
  if (checks.length) throw Error("Unsupported constraint. Add a matching Kotlin decoder first.");
}

type Field = { key: string; name: string; type: string; read: string; write: string; optional: boolean; nullable: boolean };

/** How a value is typed, read from `o.opt(key)` as `v`, and written back. */
function kotlinValue(schema: unknown): { type: string; read: (v: string) => string; write: (v: string) => string } {
  if (!(schema instanceof z.ZodType)) throw Error("Expected a Zod schema");
  checkShape(schema);
  const name = names.get(schema);
  if (name && schema instanceof z.ZodEnum) return { type: name, read: v => `${name}.parse(${v})`, write: v => `${v}.wire` };
  if (name) return { type: name, read: v => `${name}.parse(${v})`, write: v => `${v}.toJson()` };
  if (schema instanceof z.ZodString) {
    const read = schema.minLength === 1 ? "nonEmpty" : "text";
    return { type: "String", read: v => `${read}(${v})`, write: v => v };
  }
  if (schema instanceof z.ZodBoolean) return { type: "Boolean", read: v => `flag(${v})`, write: v => v };
  if (schema instanceof z.ZodNumber) {
    if (schema.format === "safeint") return { type: "Long", read: v => `integer(${v})`, write: v => v };
    if (!schema.format) return { type: "Double", read: v => `number(${v})`, write: v => v };
  }
  if (schema instanceof z.ZodArray) {
    const item = kotlinValue(schema.element);
    return {
      type: `List<${item.type}>`,
      read: v => `list(${v}).let { a -> List(a.length()) { i -> ${item.read("a.get(i)")} } }`,
      write: v => `JSONArray().also { a -> ${v}.forEach { a.put(${item.write("it")}) } }`,
    };
  }
  throw Error(`Unsupported field: ${String(schema)}`);
}

function fieldOf(key: string, schema: z.ZodType): Field {
  const optional = schema instanceof z.ZodOptional;
  const inner = optional ? schema.unwrap() : schema;
  const nullable = inner instanceof z.ZodNullable;
  const { type, read, write } = kotlinValue(nullable ? inner.unwrap() : inner);
  const name = camel(key);
  return { key, name, type, read: read(`o.get("${key}")`), write: write(nullable || optional ? "it" : name), optional, nullable };
}

function enumClass(name: string, schema: z.ZodEnum) {
  const variants = schema.options.map(v => `    ${variant(v)}("${v}"),`);
  return `enum class ${name}(val wire: String) {
${variants.join("\n")}
    ;

    companion object {
        fun parse(v: Any?): ${name} = text(v).let { w -> entries.firstOrNull { it.wire == w } ?: throw JSONException("Unknown ${name}: $w") }
    }
}`;
}

function dataClass(name: string, schema: z.ZodObject, parents: string[]) {
  checkShape(schema);
  if (schema.def.catchall) throw Error("Unsupported object key policy");
  const fields = Object.entries(schema.shape).map(([key, item]) => fieldOf(key, item as z.ZodType));
  const params = fields.map(f => `    val ${f.name}: ${f.type}${f.optional || f.nullable ? "?" : ""}${f.optional ? " = null" : ""},`);
  const reads = fields.map(f => {
    const present = f.optional ? `o.has("${f.key}")` : "";
    const isNull = `o.isNull("${f.key}")`;
    if (f.optional && f.nullable) return `        ${f.name} = if (!${present} || ${isNull}) null else ${f.read},`;
    if (f.optional) return `        ${f.name} = if (!${present}) null else ${f.read},`;
    if (f.nullable) return `        ${f.name} = if (${isNull}) required(o, "${f.key}").let { null } else ${f.read},`;
    return `        ${f.name} = ${f.read},`;
  });
  const writes = fields.map(f => {
    if (f.optional) return `        ${f.name}?.let { put("${f.key}", ${f.write}) }`;
    if (f.nullable) return `        put("${f.key}", ${f.name}?.let { ${f.write} } ?: JSONObject.NULL)`;
    return `        put("${f.key}", ${f.write})`;
  });
  const supertypes = parents.length ? ` : ${parents.join(", ")}` : "";
  return `data class ${name}(
${params.join("\n")}
)${supertypes} {
    ${parents.length ? "override " : ""}fun toJson(): JSONObject = JSONObject().apply {
${writes.join("\n")}
    }

    companion object {
        fun parse(v: Any?): ${name} = obj(v).let { o ->
            ${name}(
${reads.map(line => `        ${line}`).join("\n")}
            )
        }
    }
}`;
}

function unionClass(name: string, schema: z.ZodUnion) {
  const options = schema.options.map(option => {
    if (!(option instanceof z.ZodObject)) throw Error(`Only unions of named objects are supported: ${name}`);
    return named(option);
  });
  const tries = options.map(option => `            runCatching { ${option}.parse(v) }.getOrNull()`);
  return `/** Untagged: the first variant that decodes wins. */
sealed interface ${name} {
    fun toJson(): JSONObject

    companion object {
        fun parse(v: Any?): ${name} =
${tries.join(" ?:\n")} ?:
            throw JSONException("Unknown ${name}")
    }
}`;
}

/** Every named schema reachable from `schema`, dependencies first. */
function collect(schema: unknown, into: Set<z.ZodType>) {
  if (!(schema instanceof z.ZodType) || into.has(schema)) return;
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return collect(schema.unwrap(), into);
  if (schema instanceof z.ZodArray) return collect(schema.element, into);
  if (schema instanceof z.ZodObject) for (const item of Object.values(schema.shape)) collect(item, into);
  if (schema instanceof z.ZodUnion) for (const option of schema.options) collect(option, into);
  if (names.has(schema)) into.add(schema);
}

function endpoint(key: string, { name, query, body }: { name: string; query?: z.ZodObject; body?: unknown }) {
  const match = /^(GET|POST|DELETE) (\/api\/[a-z0-9_\-/{}]+)$/.exec(key);
  if (!match) throw Error(`Unsupported endpoint: ${key}`);
  const args: string[] = [];
  const path = match[2]!.replace(/\{(\w+)\}/g, (_, param: string) => {
    args.push(`${camel(param)}: String`);
    return `\${segment(${camel(param)})}`;
  });
  const lines: string[] = [];
  if (query) {
    lines.push(`val path = "${path}"`);
    args.push(`query: ${named(query)}`);
    const pairs = Object.entries(query.shape).map(([field, item]) => {
      const optional = item instanceof z.ZodOptional;
      const inner = optional ? item.unwrap() : item;
      const many = inner instanceof z.ZodArray;
      if (!((many ? inner.element : inner) instanceof z.ZodString)) throw Error(`Expected string query field: ${key} ${field}`);
      const prop = `query.${camel(field)}`;
      const add = `params += "${field}=" + segment(it)`;
      if (many) return `${optional ? `${prop}.orEmpty()` : prop}.forEach { ${add} }`;
      return optional ? `${prop}?.let { ${add} }` : `${prop}.let { ${add} }`;
    });
    lines.push("val params = mutableListOf<String>()", ...pairs, `return if (params.isEmpty()) path else path + "?" + params.joinToString("&")`);
  } else {
    lines.push(`return "${path}"`);
  }
  const doc = `/** ${match[1]}${body && typeof body !== "string" ? `, body ${named(body)}` : ""}. */`;
  return `    ${doc}\n    fun ${camel(name)}(${args.join(", ")}): String {\n${lines.map(line => `        ${line}`).join("\n")}\n    }`;
}

export function generateWake(): string {
  const routes = Object.entries(endpoints).filter(([, route]) => used.includes(route.name));
  if (routes.length !== used.length) throw Error("A wake endpoint is missing from devices.ts");
  const reachable = new Set<z.ZodType>();
  for (const [, route] of routes) for (const part of ["query", "body", "response"] as const) collect((route as Record<string, unknown>)[part], reachable);
  // The stream sends untyped SSE frames, so its event union is listed directly.
  collect(devices.WakeStreamEvent, reachable);
  const parents = new Map<z.ZodType, string[]>();
  for (const schema of reachable) {
    if (!(schema instanceof z.ZodUnion)) continue;
    for (const option of schema.options) {
      if (!(option instanceof z.ZodObject)) throw Error(`Expected object in ${named(schema)}`);
      parents.set(option, [...parents.get(option) ?? [], named(schema)]);
    }
  }
  const declarations = [...reachable].toSorted((a, b) => named(a) < named(b) ? -1 : 1).map(schema => {
    const name = named(schema);
    if (schema instanceof z.ZodEnum) return enumClass(name, schema);
    if (schema instanceof z.ZodObject) return dataClass(name, schema, parents.get(schema) ?? []);
    if (schema instanceof z.ZodUnion) return unionClass(name, schema);
    throw Error(`Unsupported contract: ${name}`);
  });
  const api = `/** Paths of the wake endpoints, with query and path segments encoded. */
object WakeApi {
${routes.toSorted(([a], [b]) => a < b ? -1 : 1).map(([key, route]) => endpoint(key, route)).join("\n\n")}
}`;
  const helpers = `private fun obj(v: Any?): JSONObject = v as? JSONObject ?: throw JSONException("Expected an object")
private fun list(v: Any?): JSONArray = v as? JSONArray ?: throw JSONException("Expected an array")
private fun text(v: Any?): String = v as? String ?: throw JSONException("Expected a string")
private fun nonEmpty(v: Any?): String = text(v).ifEmpty { throw JSONException("Expected a nonempty string") }
private fun flag(v: Any?): Boolean = v as? Boolean ?: throw JSONException("Expected a boolean")
private fun number(v: Any?): Double = (v as? Number ?: throw JSONException("Expected a number")).toDouble()
private fun integer(v: Any?): Long {
    val n = v as? Number ?: throw JSONException("Expected an integer")
    val d = n.toDouble()
    if (d != Math.floor(d) || Math.abs(d) >= 9007199254740992.0) throw JSONException("Expected a safe integer")
    return n.toLong()
}
private fun required(o: JSONObject, key: String) {
    if (!o.has(key)) throw JSONException("Missing $key")
}
private fun segment(v: String): String = URLEncoder.encode(v, "UTF-8")`;
  const body = [...declarations, api].join("\n\n");
  // Only the decoders the declarations call, so the compiler sees no unused code.
  const all = helpers.split(/\n(?=private fun )/);
  let decoders: string[] = [];
  for (let text = body, grown = true; grown;) {
    const next = all.filter(helper => text.includes(`${/^private fun (\w+)/.exec(helper)![1]}(`));
    grown = next.length > decoders.length;
    decoders = next;
    text = [body, ...decoders.map(helper => helper.replace(/^private fun \w+/, ""))].join("\n");
  }
  const imports = ["java.net.URLEncoder", "org.json.JSONArray", "org.json.JSONException", "org.json.JSONObject"]
    .filter(name => `${body}\n${decoders.join("\n")}`.includes(name.split(".").at(-1)!));
  return `// Generated from portal/server/contracts/devices.ts by bun run contracts. Do not edit.
package bot.nako.rune

${imports.map(name => `import ${name}`).join("\n")}

${body}

${decoders.join("\n")}
`;
}
