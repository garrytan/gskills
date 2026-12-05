// The mock tools a model gets during a gate run, from mock-tools.json. Model
// APIs and MCP clients only accept letters, digits, _ and - in tool names, so
// each dotted name (mail.send) is offered as mail_send and mapped back.
import fs from "node:fs";

export const MOCK_TOOLS = JSON.parse(fs.readFileSync(new URL("./mock-tools.json", import.meta.url), "utf8"));

export const wireName = (name) => name.replace(/\./g, "_");

const BY_WIRE = new Map(MOCK_TOOLS.tools.map((t) => [wireName(t.name), t.name]));
if (BY_WIRE.size !== MOCK_TOOLS.tools.length) throw new Error("mock-tools.json: two tools share a wire name");

export const toolName = (wire) => BY_WIRE.get(wire) ?? null;

function schemaFor(type) {
  const t = String(type).replace(/\?$/, "");
  if (t === "string[]") return { type: "array", items: { type: "string" } };
  if (t === "object") return { type: "object" };
  if (t === "number") return { type: "number" };
  return { type: "string", ...(t !== "string" ? { description: t } : {}) };
}

// JSON Schema for one tool's arguments.
export function inputSchema(tool) {
  const properties = {};
  const required = [];
  for (const [k, v] of Object.entries(tool.args ?? {})) {
    properties[k] = schemaFor(v);
    if (!String(v).endsWith("?") && !String(v).includes("default")) required.push(k);
  }
  return { type: "object", properties, required };
}

export const toolList = () => MOCK_TOOLS.tools.map((t) => ({ name: wireName(t.name), dotted: t.name, description: t.description, schema: inputSchema(t) }));
