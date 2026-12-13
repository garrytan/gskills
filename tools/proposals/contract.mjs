import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const pins = Object.freeze({
  schema: "b1ed7400bbd811ed612952779d4addccc5727f5821dae1bac614ecc926deba82",
  vectors: "98b8ef5506eedf1943db3156ae4132096cea283dfadf6cf05d99acd9be2ebb17",
});

export class InvalidProposal extends Error {}

export function requireValid(condition, reason) {
  if (!condition) throw new InvalidProposal(reason);
}

export function sha(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const members = Object.keys(value).sort().map(key => `${canonical(key)}:${canonical(value[key])}`);
    return `{${members.join(",")}}`;
  }
  if (typeof value === "number") {
    requireValid(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)), "unsafe number");
  }
  if (typeof value === "string") requireValid(value.isWellFormed(), "invalid Unicode");
  return JSON.stringify(value);
}

export function decode(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let members = 0;
  const value = JSON.parse(text, (_, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) members += Object.keys(v).length;
    return v;
  });
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|:/g) ?? [];
  requireValid(tokens.filter(token => token === ":").length === members, "duplicate member");
  canonical(value);
  return value;
}

export function readPinned(file, kind) {
  const value = decode(readFileSync(file));
  requireValid(sha(canonical(value)) === pins[kind], `unexpected ${kind} digest`);
  return value;
}

export async function loadContract(schemaFile, vectorsFile) {
  const schema = readPinned(schemaFile, "schema");
  const vectors = readPinned(vectorsFile, "vectors");
  requireValid(vectors.schema_sha256 === pins.schema, "inconsistent contract pair");
  const { default: Ajv } = await import("ajv/dist/2020.js");
  const engine = new Ajv({ strict: false, ownProperties: true });
  engine.addSchema(schema, "contract");
  const validate = (name, value) => {
    const checker = engine.getSchema(`contract#/$defs/${name}`);
    requireValid(checker(value), `invalid ${name}`);
  };
  return { validate, vectors };
}
