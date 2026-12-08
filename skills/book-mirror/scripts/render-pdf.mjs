#!/usr/bin/env node
// Sandboxed portable PDF renderer for book-mirror using lib/pdf.mjs.
import { chmodSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { markdownToPdf } from "../../../lib/pdf.mjs";

export function parseArgs(argv) {
  let overwrite = false;
  const pos = [];
  for (const a of argv) {
    if (a === "--overwrite") overwrite = true;
    else if (a.startsWith("--")) throw new Error("unknown option " + a);
    else pos.push(a);
  }
  if (pos.length !== 2 || !/\.pdf$/i.test(pos[1])) throw new Error("usage: render-pdf.mjs <mirror.md> <private-out.pdf> [--overwrite]");
  return { input: pos[0], output: pos[1], overwrite };
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (!existsSync(opts.input)) { console.error("input file not found: " + opts.input); process.exit(2); }
  if (existsSync(opts.output) && !opts.overwrite) {
    console.error("refusing to overwrite existing PDF " + opts.output + "; pass --overwrite after user approval or choose a new filename");
    process.exit(1);
  }
  mkdirSync(dirname(opts.output), { recursive: true, mode: 0o700 });
  const r = await markdownToPdf(opts.input, opts.output);
  if (r.ok && existsSync(opts.output)) { try { chmodSync(opts.output, 0o600); } catch {} }
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
