#!/usr/bin/env node
// Writes the fixed lists for the anonymous usage counts: the names of gskills'
// own skills in lib/install/telemetry-lists.json, and the copy of the whole
// file inside the server's check. --check exits 1 when either one is old.
import { readdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LISTS = "lib/install/telemetry-lists.json";
export const SERVER = "supabase/gskills-telemetry/functions/gskills-telemetry-ingest/validate.ts";
const BEGIN = "// BEGIN LISTS (written by tools/telemetry/build.mjs)\n";
const END = "// END LISTS\n";

export function build(root) {
  const lists = JSON.parse(readFileSync(join(root, LISTS), "utf8"));
  lists.skills = readdirSync(join(root, "skills")).filter((n) => existsSync(join(root, "skills", n, "SKILL.md"))).sort();
  const text = JSON.stringify(lists, null, 2) + "\n";
  const server = readFileSync(join(root, SERVER), "utf8");
  const [head, rest] = server.split(BEGIN);
  const tail = rest?.split(END)[1];
  if (tail === undefined) throw new Error(SERVER + ": the list markers are missing");
  return { [LISTS]: text, [SERVER]: head + BEGIN + "export const LISTS: Record<string, string[]> = " + text.trimEnd() + ";\n" + END + tail };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const [file, text] of Object.entries(build(root))) {
    if (readFileSync(join(root, file), "utf8") === text) continue;
    if (process.argv.includes("--check")) {
      console.error(file + " is out of date. Run: node tools/telemetry/build.mjs");
      process.exitCode = 1;
    } else {
      writeFileSync(join(root, file), text);
      console.log("wrote " + file);
    }
  }
}
