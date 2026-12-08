#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { screenshot } from "../../../lib/browser.mjs";

export function parseArgs(argv) {
  const o = { width: 0, height: 0, noSandbox: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--width" || a === "--height") {
      if (i + 1 >= argv.length) throw new Error(a + " needs a value");
      o[a.slice(2)] = Number(argv[++i]);
    }
    else if (a === "--no-sandbox") o.noSandbox = true;
    else if (a.startsWith("-")) throw new Error("unknown option " + a);
    else rest.push(a);
  }
  if (rest.length !== 2) throw new Error("give your HTML file and the PNG to write");
  if (/^[a-z][a-z0-9+.-]*:/i.test(rest[0])) throw new Error("give a local HTML file, not an address");
  for (const k of ["width", "height"]) if (!(Number.isInteger(o[k]) && o[k] >= 16 && o[k] <= 4000)) throw new Error("--" + k + " must be the reference's " + k + " in pixels (16 to 4000)");
  [o.page, o.out] = rest;
  return o;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const usage = "usage: render.mjs <page.html> <render.png> --width W --height H [--no-sandbox]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usage); process.exit(0); }
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message + "\n" + usage); process.exit(2); }
  const r = await screenshot(o.page, o.out, { width: o.width, height: o.height, noSandbox: o.noSandbox });
  if (!r.ok) { console.error(r.error); process.exit(1); }
  console.log(r.path);
}
