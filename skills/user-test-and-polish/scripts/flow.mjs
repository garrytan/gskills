#!/usr/bin/env node
// Use a test copy the way a person would, one step at a time, with a picture after every step. Usage is in ../SKILL.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openBrowser } from "../../../lib/page-drive.mjs";
import { readPlan, shapeOf, SHAPES } from "./walk.mjs";

// flow: { start, never, allowOrigins, geo, init, zoom, wait, default: async ({ page, step, shot, turn, another }) => {} }. Returns the steps that failed.
export async function runFlow(flow, out, { shape = "phone", noSandbox = false, log = console.log } = {}) {
  if (typeof flow.default !== "function") throw new Error("the flow file needs a default export: async ({ page, step }) => { ... }");
  const plan = readPlan({ start: flow.start, never: flow.never, allowOrigins: flow.allowOrigins }), size = shapeOf(shape), failed = [];
  fs.mkdirSync(out, { recursive: true });
  const browser = await openBrowser({ allowOrigins: plan.origins, noSandbox });
  try {
    const fresh = () => browser.newPage({ size, geo: flow.geo, init: flow.init, zoom: flow.zoom }), page = await fresh();
    // A second person on the same test copy, with their own empty storage and sign-in.
    const another = async () => { const p = await fresh(); await p.goto(plan.start); return p; };
    let n = 0, steps = 0;
    const shot = async (name) => { await page.wait(flow.wait ?? 400); await page.screenshot(path.join(out, shape + "-" + String(n++).padStart(2, "0") + "-" + name.replace(/[^\w-]+/g, "-") + ".png")); };
    // A failed step is written down and the next one still runs. What a step returns is printed.
    const step = async (name, run) => {
      steps++;
      try { const r = await run(); log("ok    " + name + (r === undefined ? "" : "  " + JSON.stringify(r).slice(0, 300))); }
      catch (e) { failed.push(name); log("FAIL  " + name + "  " + String(e.message).split("\n")[0].slice(0, 300)); }
      await shot(name);
      for (const e of page.errors) log("      " + e);
      for (const m of page.dialogs.seen.splice(0)) log("      message box: " + m.slice(0, 200));
      page.errors.length = 0; // so an error that comes back is printed again
    };
    const turn = async (sideways = true) => { await page.resize(sideways ? size.height : size.width, sideways ? size.width : size.height); };
    await page.goto(plan.start);
    await shot("opening");
    await flow.default({ page, step, shot, turn, another });
    if (!steps) throw new Error("the flow ran no steps, so it proved nothing");
    for (const x of page.blocked) log("did not load, because its server is not in allowOrigins: " + x);
    for (const x of page.statuses) log("did not load: " + x);
    log(steps - failed.length + " of " + steps + " steps ran without an error. Now read every picture in " + path.resolve(out) + ".");
  } finally { await browser.close(); }
  return failed;
}

async function main(argv) {
  const args = argv.filter((a) => a !== "--no-sandbox"), [file, out, shape] = args;
  if (!file || !out || args.length > 3) throw new Error("usage: flow.mjs FLOW.mjs OUT_DIR [shape,shape | all] [--no-sandbox]");
  const flow = await import(pathToFileURL(path.resolve(file)).href), shapes = shape === "all" ? Object.keys(SHAPES) : (shape || "phone").split(",");
  for (const s of shapes) {
    if (shapes.length > 1) console.log("== " + s);
    if ((await runFlow(flow, out, { shape: s, noSandbox: args.length < argv.length })).length) process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
