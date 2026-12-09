import { test, expect } from "bun:test";
import fs, { readFileSync } from "node:fs";
import path, { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { copyLib } from "../../lib/install/shared.mjs";
import { testDir } from "../install/helpers.mjs";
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

test("copyLib() standalone output imports book pipeline and security helpers without lib/install/", async () => {
  const tmp = testDir("lib-closure");
  const copiedLib = path.join(tmp, "lib");
  copyLib(root, copiedLib);

  expect(fs.existsSync(path.join(copiedLib, "install"))).toBe(false);

  const { seen: lcSeen, missing: lcMissing } = closure(ctx, ["lib/load-check.mjs"]);
  expect(lcMissing).toEqual([]);
  expect([...lcSeen].some((f) => f.startsWith("lib/install/") || f.startsWith("lib/follow/"))).toBe(false);

  const entrypoints = [
    "books/paths.mjs",
    "books/slug.mjs",
    "books/ingest.mjs",
    "books/verify.mjs",
    "books/distill.mjs",
    "books/distill-check.mjs",
    "books/queue.mjs",
    "books/queue-precheck.mjs",
    "compose-check.mjs",
    "content-policy.mjs",
    "core/resolver.js",
    "fetch-page.mjs",
    "load-check.mjs",
    "skill-cli.mjs",
    "skill-threat-rules.mjs",
    "privacy-check.mjs",
    "ooxml-zip.mjs",
  ];

  const loaded = {};
  for (const rel of entrypoints) {
    const target = path.join(copiedLib, rel);
    expect(fs.existsSync(target), "missing copied helper: " + rel).toBe(true);
    const mod = await import(pathToFileURL(target).href + "?closure=" + Date.now());
    expect(Object.keys(mod).length).toBeGreaterThan(0);
    loaded[rel] = mod;
  }

  // Exercise load-check and skill-threat-rules at runtime from the relocated copyLib() tree
  const sampleSkill = path.join(tmp, "sample-skill");
  fs.mkdirSync(sampleSkill, { recursive: true });
  fs.writeFileSync(
    path.join(sampleSkill, "SKILL.md"),
    "---\nname: sample-skill\ndescription: Relocated copyLib verification skill.\nmutating: false\n---\n\n# sample-skill\n",
  );
  const rawSkill = fs.readFileSync(path.join(sampleSkill, "SKILL.md"), "utf8");
  const fm = loaded["load-check.mjs"].readFrontmatter(rawSkill);
  expect(fm.problems).toEqual([]);
  expect(fm.data.name).toBe("sample-skill");
  const threatReport = loaded["skill-threat-rules.mjs"].scanSkillDir(sampleSkill);
  expect(threatReport.findings).toEqual([]);
});
