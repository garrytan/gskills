import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome } from "../../../lib/page-drive.mjs";
import { linkSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { harden, testPage } from "../../../skills/web-artifact/scripts/web-artifact.mjs";

const browserTest = test.skipIf(!findChrome());
const noSandbox = process.platform === "linux";
const dir = mkdtempSync(join(tmpdir(), "web-artifact-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const skill = new URL("../../../skills/web-artifact/", import.meta.url).pathname;

const page = (script, extra = "") => '<!doctype html><html lang="en"><head><title>Tip counter</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><h1>Tip counter for a dinner</h1><p>Tips: <output id="n">0</output></p><button id="b" style="min-height:44px">Add one</button>' + extra + "<script>" + script + "</script></body></html>";
const good = "document.getElementById('b').addEventListener('click',()=>{const n=document.getElementById('n');n.textContent=+n.textContent+1})";
const saveCheck = (name, body) => { const f = join(dir, name); writeFileSync(f, "export default async ({ page, expect }) => { " + body + " }"); return f; };
const check = saveCheck("check.mjs", "await page.tap('#b'); expect(await page.text('#n') === '1', 'tapping Add one should show 1');");
const problems = (extra) => harden(page(good, extra)).errors.join("\n");

test("a good page gets a policy that names its script, and building twice changes nothing", () => {
  const r = harden(page(good));
  expect(r.errors).toEqual([]);
  expect(r.html).toMatch(/script-src 'sha256-[^']+'; style-src/);
  expect(harden(r.html).html).toBe(r.html);
});

test("the house style is filled in with its three fonts and keeps the page's own rules", () => {
  const r = harden(page(good, '<style data-house="">.mine{color:red}</style>'));
  expect(r.errors).toEqual([]);
  expect(r.html.match(/url\(data:font\/woff2;base64,/g).length).toBe(3);
  expect(r.html).toMatch(/\.mine\{color:red\}<\/style>/);
  expect(r.html).not.toContain("data-house");
  expect(problems('<style class="x" data-house></style>')).toMatch(/house style is filled in/);
});

test("refuses outside files, inline handlers, keys, redirects and missing basics", () => {
  expect(problems('<img src="https://example.com/a.png">')).toMatch(/another site/);
  expect(problems('<script src="https://cdn.example.com/x.js"></script>')).toMatch(/inside the page/);
  expect(problems('<button onclick="x()">Hi</button>')).toMatch(/inline handler/);
  expect(problems('<button title="1>0" onclick="x()">Hi</button>')).toMatch(/inline handler/);
  expect(problems("<p>AKIA" + "ABCDEFGHIJKLMNOP</p>")).toMatch(/password or key/);
  expect(problems('<meta http-equiv="refresh" content="0;url=https://example.com">')).toMatch(/automatic redirect/);
  expect(problems('<button formaction="https://example.com/x">Send</button>')).toMatch(/another site/);
  expect(harden(page(good).replace(/<\/?head>/g, "").replace("<body>", "<body><header>Top</header>")).errors.join()).toMatch(/add a <head>/);
  expect(problems('<a href="https://example.com">Source</a>')).toBe("");
  expect(harden("<p>hi</p>").errors.join("\n")).toMatch(/doctype[\s\S]*viewport/);
});

test("markup inside a script survives, so its hash still matches", () => {
  const text = harden(page(good + ";const p='<meta http-equiv=\"Content-Security-Policy\" content=\"mine\">'"));
  expect(text.html).toContain('content="mine"');
  const r = harden(page(good + ";const m='<meta name=\"robots\" content=\"all\">'"));
  expect(r.errors).toEqual([]);
  expect(r.html).toContain('content="all"');
  expect(harden(r.html).html).toBe(r.html);
});

browserTest("passes a working page, fails a dead button and a check that checks nothing", async () => {
  expect(await testPage(harden(page(good)).html, { check, noSandbox })).toEqual([]);
  expect((await testPage(harden(page("1")).html, { check, noSandbox })).join("\n")).toMatch(/tapping Add one should show 1/);
  expect((await testPage(harden(page(good)).html, { check: saveCheck("idle.mjs", "await page.tap('#b');"), noSandbox })).join("\n")).toMatch(/proved nothing/);
  const oneSize = await testPage(harden(page(good)).html, { check: saveCheck("one.mjs", "if (page.size.mobile) expect(true, 'x');"), noSandbox });
  expect(oneSize).toEqual(["your check, computer never called expect(), so it proved nothing"]);
  const wideOnly = page(good + ";if(innerWidth>800)document.getElementById('b').replaceWith(document.getElementById('b').cloneNode(true))");
  const found = await testPage(harden(wideOnly).html, { check, noSandbox });
  expect(found).toEqual(["your check, computer: tapping Add one should show 1"]);
}, 120000);

test("refuses to write over the source, also through a hard link", () => {
  const source = join(dir, "source.html"), link = join(dir, "link.html"), tool = new URL("scripts/web-artifact.mjs", "file://" + skill).pathname;
  writeFileSync(source, page(good));
  linkSync(source, link);
  for (const out of [source, link]) expect(spawnSync("node", [tool, "build", source, "--out", out], { encoding: "utf8" }).stderr).toMatch(/page you are editing/);
  expect(readFileSync(source, "utf8")).toBe(page(good));
});

browserTest("the fonts load under the page's policy", async () => {
  const fonts = saveCheck("fonts.mjs", "const n = await page.evaluate(async () => { await Promise.all(['500 16px Inter', '700 16px Inter', '800 40px \"Inter Display\"'].map((x) => document.fonts.load(x))); return [...document.fonts].filter((x) => x.status === 'loaded').length; }); expect(n === 3, 'only ' + n + ' of 3 fonts loaded');");
  expect(await testPage(harden(page(good, "<style data-house></style>")).html, { check: fonts, noSandbox })).toEqual([]);
}, 60000);

browserTest("catches a missing check, sideways scrolling, blocked storage and outside calls", async () => {
  const bad = (await testPage(harden(page(good + ";localStorage.getItem('x');fetch('https://example.com/x').catch(()=>{})", '<div style="width:900px">wide</div>')).html, { noSandbox })).join("\n");
  expect(bad).toMatch(/pass --check/);
  expect(bad).toMatch(/sideways/);
  expect(bad).toMatch(/storage blocked: page error/);
  expect(bad).toMatch(/connect-src|another site/);
}, 60000);

browserTest("the starter page and its check pass", async () => {
  const r = harden(readFileSync(skill + "template.html", "utf8"));
  expect(r.errors).toEqual([]);
  expect(await testPage(r.html, { check: skill + "template-check.mjs", noSandbox })).toEqual([]);
}, 60000);
