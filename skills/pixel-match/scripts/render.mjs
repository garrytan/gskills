#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { screenshot } from "../../../lib/browser.mjs";

export function parseArgs(argv) {
  const o = { width: 0, height: 0 };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--width" || a === "--height") o[a.slice(2)] = Number(argv[++i]);
    else if (a.startsWith("--")) throw new Error("unknown option " + a);
    else rest.push(a);
  }
  if (rest.length !== 2) throw new Error("give your HTML file and the PNG to write");
  if (/^[a-z][a-z0-9+.-]*:/i.test(rest[0])) throw new Error("give a local HTML file, not an address");
  for (const k of ["width", "height"]) if (!(Number.isInteger(o[k]) && o[k] >= 16 && o[k] <= 4000)) throw new Error("--" + k + " must be the reference's " + k + " in pixels (16 to 4000)");
  [o.page, o.out] = rest;
  return o;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message + "\nusage: render.mjs <page.html> <render.png> --width W --height H"); process.exit(2); }
  const r = await screenshot(o.page, o.out, { width: o.width, height: o.height });
  if (!r.ok) { console.error(r.error); process.exit(1); }
  console.log(r.path);
}
