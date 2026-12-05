#!/usr/bin/env node
// Writes docs/guarded-tools.md from guard.json. --check exits 1 when the committed file differs.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE, TABLE, renderPage } from "./table.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const want = renderPage(JSON.parse(readFileSync(join(root, TABLE), "utf8")));
if (process.argv.includes("--check")) {
  let have = null;
  try { have = readFileSync(join(root, PAGE), "utf8"); } catch {}
  if (have !== want) { console.error(PAGE + " is out of date; run: node tools/guard/build.mjs"); process.exit(1); }
} else {
  writeFileSync(join(root, PAGE), want);
  console.log("wrote " + PAGE);
}
