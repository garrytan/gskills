import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { listFiles, readText } from "../../tools/check/lib.mjs";
import { closure } from "../../tools/check/rules/helper-closure.mjs";
import { check } from "../../tools/check/run.mjs";

const root = resolve(import.meta.dirname, "..", "..");
const files = listFiles(root);
const helpers = files.filter((f) => (f.startsWith("lib/") && !f.startsWith("lib/install/")) || f.startsWith("config/"));
const ctx = { root, files, options: {}, notes: [], text: (rel) => readText(root, rel) };

test("every shared helper is reached by the closure check with nothing missing", () => {
  const { seen, missing } = closure(ctx, helpers);
  expect(missing).toEqual([]);
  for (const f of helpers) expect(seen.has(f)).toBe(true);
  expect(check(root, { only: ["helper-closure"] }).findings).toEqual([]);
});

test("every helper module loads and every config file parses", async () => {
  for (const f of helpers) {
    if (f.endsWith(".mjs")) expect(typeof (await import(join(root, f)))).toBe("object");
    if (f.endsWith(".json")) expect(() => JSON.parse(readFileSync(join(root, f), "utf8"))).not.toThrow();
  }
});
