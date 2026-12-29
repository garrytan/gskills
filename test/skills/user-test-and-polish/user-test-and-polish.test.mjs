import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome } from "../../../lib/page-drive.mjs";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as example from "../../../skills/user-test-and-polish/examples/flow.mjs";
import { runFlow } from "../../../skills/user-test-and-polish/scripts/flow.mjs";
import { readPlan, shapeOf, walk } from "../../../skills/user-test-and-polish/scripts/walk.mjs";

const browserTest = test.skipIf(!findChrome());
const noSandbox = process.platform === "linux";
const dir = mkdtempSync(join(tmpdir(), "user-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const save = (name, body) => { const f = join(dir, name); writeFileSync(f, '<!doctype html><html lang="en"><title>t</title><meta name="viewport" content="width=device-width">' + body); return f; };

test("refuses a live address, a missing never list and a screen on another server", () => {
  const start = "http://127.0.0.1:4173/";
  expect(() => readPlan({ start })).toThrow(/"never" is missing/);
  expect(() => readPlan({ never: [] })).toThrow(/"start" is missing/);
  expect(() => readPlan({ start: "https://App.Example.com/", never: ["app.example.com"] })).toThrow(/never list/);
  expect(() => readPlan({ start, never: ["app.example.com"], allowOrigins: ["https://app.example.com"] })).toThrow(/never list/);
  const plan = readPlan({ start, never: [":8080", "/admin"], allowOrigins: ["https://tiles.example.com"] });
  expect(plan.origins).toEqual(["http://127.0.0.1:4173", "https://tiles.example.com"]);
  expect(plan.to("/about")).toBe(start + "about");
  expect(() => plan.to("https://other.example.com/?key=1")).toThrow("https://other.example.com/ is not on the test copy");
  expect(() => plan.to("/admin/users")).toThrow(/never list/);
});

test("a live server is refused however it is written, and its look-alikes are not", () => {
  const start = "http://127.0.0.1:4173/list?x=1";
  for (const entry of ["https://app.example.com", "https://app.example.com/", "https://app.example.com/login", "app.example.com", "example.com"])
    expect(() => readPlan({ start, never: [entry], allowOrigins: ["https://app.example.com"] })).toThrow(/never list/);
  expect(() => readPlan({ start: "http://127.0.0.1:8080/", never: ["http://127.0.0.1:8080/admin"] })).toThrow(/never list/);
  expect(readPlan({ start, never: ["http://127.0.0.1:8080"] }).to("#two")).toBe(start + "#two");
  expect(readPlan({ start, never: ["example.com"], allowOrigins: ["https://notexample.org"] }).origins.length).toBe(2);
  expect(() => readPlan({ start: "http://localhost:4173/", never: ["127.0.0.1:4173"] })).toThrow(/never list/);
  expect(() => readPlan({ start: join(process.cwd(), "live", "index.html"), never: ["./live"] })).toThrow(/never list/);
  expect(shapeOf("758x1000")).toMatchObject({ width: 758, height: 1000 });
  expect(shapeOf("758x1000").mobile).toBe(true);
  expect(shapeOf("1000x800-mouse")).toMatchObject({ width: 1000, mobile: false });
  expect(() => shapeOf("huge")).toThrow(/unknown shape/);
  expect(() => readPlan({ start, never: ["http://["] })).toThrow(/not an address/);
});

test("the example config is valid", () => {
  const config = JSON.parse(readFileSync(new URL("../../../skills/user-test-and-polish/examples/walk.json", import.meta.url), "utf8"));
  const plan = readPlan(config);
  for (const place of Object.values(config.screens)) expect(plan.to(place)).toStartWith("http://127.0.0.1:4173/");
});

browserTest("the walk finds measurable faults and photographs each screen", async () => {
  const start = save("bad.html", '<div id="welcome" style="position:fixed;inset:0;background:#fff;z-index:2"><button class="next" style="width:90px;height:48px">Next</button></div><main><h1>Home</h1><div style="width:900px">wide</div><button style="width:20px;height:20px;padding:0">x</button><button style="width:60px;height:60px"></button><label>Name <input style="height:44px"></label><p style="width:60px;overflow:hidden;white-space:nowrap">Words that do not fit here</p><p style="font-size:9px">tiny</p><img src="https://tiles.example.com/1.png?key=abc" alt="map" width="40" height="40"></main><script>document.querySelector(".next").addEventListener("click",()=>welcome.remove());addEventListener("hashchange",()=>{if(location.hash==="#boom")null.x})</script>');
  const out = join(dir, "walk");
  const { pictures, notes } = await walk({ start, never: [], wait: 50, ready: "main", tap: [".next"], screens: { home: "#home", boom: "#boom", mid: "#mid", again: "#boom" } }, out, { shapes: ["small", "desk"], noSandbox });
  const all = Object.keys(notes).join("\n");
  expect(all).toMatch(/home: page wider than the screen/);
  expect(all).toMatch(/home: small tap area 20x20: x/);
  expect(all).toMatch(/home: no name for a screen reader: <button/);
  expect(all).not.toMatch(/screen reader: <input/);
  expect(all).toMatch(/home: text cut off: Words/);
  expect(all).toMatch(/home: text under 11px: 9 tiny/);
  expect(all).toMatch(/home: broken picture: map/);
  expect(all).toMatch(/open: did not load, because its server is not in allowOrigins: https:\/\/tiles\.example\.com\/1\.png$/m);
  expect(all).toMatch(/boom: page error/);
  expect(all).toMatch(/again: page error/);
  expect(all).toMatch(/boom: SAME PICTURE AS home/);
  expect(all).not.toMatch(/STILL COVERING/);
  expect(Object.entries(notes).find(([k]) => k.includes("wider"))[1]).toEqual(["small"]);
  expect(pictures).toBe(18);
  expect(readdirSync(out).filter((f) => f.endsWith(".png")).length).toBe(18);
  expect(JSON.parse(readFileSync(join(out, "report.json"), "utf8"))).toEqual(notes);
}, 120000);

browserTest("a cover that won't close is reported", async () => {
  const start = save("cover.html", '<div style="position:fixed;inset:0;background:#fff"><button class="next" style="width:90px;height:48px">Next</button></div><p>Home</p>');
  const { notes } = await walk({ start, never: [], wait: 1, tap: [".next"] }, join(dir, "cover"), { shapes: ["phone"], noSandbox });
  expect(Object.keys(notes)).toContain("open: STILL COVERING THE SCREEN: .next");
}, 60000);

browserTest("a long page is pictured to its end or says so, and a stop can't be ignored", async () => {
  const start = save("long.html", '<h1>Top</h1><div style="height:2000px"></div><p>End</p><script>addEventListener("hashchange",()=>{if(location.hash==="#more")document.querySelector("div").style.height="9000px"})</script>');
  const out = join(dir, "long");
  const { notes } = await walk({ start, never: [], wait: 1, screens: { home: "#home", more: "#more" }, ignore: ["SAME", "STOPPED"] }, out, { shapes: ["phone"], noSandbox });
  const files = readdirSync(out).filter((f) => f.endsWith(".png"));
  expect(files.filter((f) => f.includes("home")).length).toBe(3);
  expect(files.filter((f) => f.includes("more")).length).toBe(6);
  expect(Object.keys(notes)).toEqual(["more: NOT PICTURED: the page goes on below the last picture"]);
}, 60000);

browserTest("the example flow passes, and a broken step fails without stopping the rest", async () => {
  const lines = [], log = (s) => lines.push(s);
  expect(await runFlow(example, join(dir, "flow"), { noSandbox, log })).toEqual([]);
  expect(existsSync(join(dir, "flow", "phone-00-opening.png"))).toBe(true);
  expect(lines.at(-1)).toMatch(/^8 of 8 steps/);
  const broken = { start: example.start, never: [], wait: 1, default: async ({ page, step, another }) => {
    await step("one", () => page.tapText("No such button"));
    await step("two", () => page.text("h1"));
    await step("three", async () => { const p = await another(); await page.evaluate("localStorage.setItem('mine', 1); alert('Saved')"); return p.evaluate("localStorage.getItem('mine')"); });
  } };
  expect(await runFlow(broken, join(dir, "broken"), { noSandbox, log })).toEqual(["one"]);
  expect(lines).toContain('FAIL  one  nothing on the screen says "No such button"');
  expect(lines).toContain('ok    two  "Shopping list"');
  expect(lines).toContain("ok    three  null");
  expect(lines).toContain("      message box: Saved");
  await expect(runFlow({ ...broken, default: async () => {} }, join(dir, "none"), { noSandbox, log })).rejects.toThrow(/proved nothing/);
}, 120000);
