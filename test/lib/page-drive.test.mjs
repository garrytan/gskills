import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, openBrowser, plainUrl, smallTargets, toUrl } from "../../lib/page-drive.mjs";

const chrome = findChrome();
const noSandbox = process.platform === "linux";
const HTML = '<!doctype html><html lang="en"><title>t</title><meta name="viewport" content="width=device-width"><body style="margin:0"><button id="b" style="width:80px;height:50px">Go</button><button id="tiny" style="width:10px;height:10px;padding:0" aria-label="tiny"></button><div style="position:relative;height:60px"><button id="under" style="width:80px;height:50px">Under</button><div id="lid" style="position:absolute;inset:0;background:#fff"></div></div><input id="f" value="old"><input type="range" id="r" min="0" max="10"><p id="out">none</p><script>let n=0;b.addEventListener("click",e=>{out.textContent="tapped "+(++n)+" "+e.pointerType});r.addEventListener("input",()=>{out.textContent="range "+r.value});try{localStorage.setItem("k","v")}catch{document.body.dataset.storage="blocked"}<\/script>';

test("a printed address carries no login or query", () => {
  expect(plainUrl("https://user:pw@example.com/a?key=1#x")).toBe("https://example.com/a");
});

test("no browser gives a clear error", async () => {
  await expect(openBrowser({ env: { GSKILLS_BROWSER: "/nowhere/chrome", PATH: "" } })).rejects.toThrow(/not tested/);
});

test.skipIf(!chrome)("taps, types, blocks other sites and reports errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "drive-test-"));
  const file = join(dir, "p.html");
  writeFileSync(file, HTML);
  writeFileSync(join(dir, "bad.html"), HTML + '<img src="https://example.com/x.png?key=abc"><script>null.x<\/script>');
  const b = await openBrowser({ noSandbox });
  try {
    const p = await b.newPage();
    await p.goto(file);
    await p.tap("#b");
    expect(await p.text("#out")).toBe("tapped 1 touch");
    await expect(p.tap("#under")).rejects.toThrow(/div#lid is in the way/);
    await p.fill("#f", "new words");
    expect(await p.value("#f")).toBe("new words");
    await p.set("#r", 7);
    expect(await p.text("#out")).toBe("range 7");
    await expect(p.set("#r", 99)).rejects.toThrow(/does not accept/);
    await p.evaluate("under.insertAdjacentHTML('afterend', '<input type=range id=hid min=0 max=9 style=\"position:absolute;left:0;top:0\">')");
    await expect(p.set("#hid", 3)).rejects.toThrow(/in the way/);
    const before = Date.now();
    await p.goto(toUrl(file) + "#there");
    expect(Date.now() - before).toBeLessThan(5000);
    expect(await smallTargets(p)).toContain("tiny");
    expect(await smallTargets(p)).not.toContain("Go");
    await p.screenshot(join(dir, "s.png"), { fullPage: true });
    expect(statSync(join(dir, "s.png")).size).toBeGreaterThan(1000);
    expect(p.errors).toEqual([]);
    await p.tapText("Go");
    expect(await p.text("#out")).toBe("tapped 2 touch");
    await expect(p.tapText("Under")).rejects.toThrow(/in the way/);
    expect(await p.count("[data-drive-tap]")).toBe(0);
    await p.evaluate("document.body.insertAdjacentHTML('beforeend', '<input type=button value=Save style=\"width:90px;height:50px\" onclick=\"out.textContent=1\"><button style=\"width:90px;height:50px\" onclick=\"out.textContent=2\"><b style=\"pointer-events:none\">Send</b></button>')");
    await p.tapText("Save");
    expect(await p.text("#out")).toBe("1");
    await p.tapText("Send");
    expect(await p.text("#out")).toBe("2");
    await p.resize(844, 390);
    expect(await p.evaluate("[innerWidth, innerHeight]")).toEqual([844, 390]);
    await p.screenshot(join(dir, "turned.png"), { fullPage: true });
    expect(await p.evaluate("[innerWidth, innerHeight]")).toEqual([844, 390]);
    await p.offline(true);
    expect(await p.evaluate("navigator.onLine")).toBe(false);
    await p.offline(false);
    expect(await p.evaluate("!/Tablet/.test(navigator.userAgent) && /Mobile/.test(navigator.userAgent)")).toBe(true);
    await p.evaluate("document.body.insertAdjacentHTML('beforeend', '<p id=ghost hidden>secretly fine</p><div style=height:13000px></div>')");
    await expect(p.text("#ghost")).rejects.toThrow(/#ghost is hidden/);
    expect(await p.screenshot(join(dir, "long.png"), { fullPage: true })).toBeGreaterThan(900);
    p.dialogs.accept = false;
    expect(await p.evaluate("confirm('Delete it?')")).toBe(false);
    expect(p.dialogs.seen).toEqual(["Delete it?"]);
    const pad = await b.newPage({ size: { width: 834, height: 1194, scale: 1, mobile: true } });
    expect(await pad.evaluate("/Mobile/.test(navigator.userAgent)")).toBe(false);
    const near = await b.newPage({ size: "computer", zoom: 2 });
    await near.goto(file);
    expect(await near.evaluate("innerWidth")).toBe(640);
    await near.resize(1000, 800);
    expect(await near.evaluate("[innerWidth, innerHeight]")).toEqual([500, 400]);
    const shut = await b.newPage({ size: "computer", init: () => Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } }) });
    await shut.goto(file);
    expect(await shut.evaluate("document.body.dataset.storage")).toBe("blocked");
    await shut.tap("#b");
    expect(await shut.text("#out")).toBe("tapped 1 mouse");
    const bad = await b.newPage();
    await bad.goto(join(dir, "bad.html"));
    expect(bad.blocked).toEqual(["https://example.com/x.png"]);
    expect(bad.errors.join()).toContain("page error");
  } finally { await b.close(); rmSync(dir, { recursive: true, force: true }); }
}, 60000);

test.skipIf(!chrome)("a script that jumps to a # address ends promptly", () => {
  const dir = mkdtempSync(join(tmpdir(), "drive-exit-"));
  try {
    writeFileSync(join(dir, "p.html"), HTML);
    const lib = new URL("../../lib/page-drive.mjs", import.meta.url).href, file = JSON.stringify(toUrl(join(dir, "p.html")));
    writeFileSync(join(dir, "run.mjs"), "import { openBrowser } from '" + lib + "'; const b = await openBrowser({ noSandbox: " + noSandbox + " }); const p = await b.newPage(); await p.goto(" + file + "); await p.goto(" + file + " + '#x'); await b.close();");
    const r = spawnSync("node", [join(dir, "run.mjs")], { timeout: 20000, encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);

test.skipIf(!chrome)("reaches only the server it was given", async () => {
  const seen = [];
  const serve = (name) => new Promise((ok) => { const s = http.createServer((q, r) => { seen.push(name + q.url); r.writeHead(200, { "content-type": "text/html" }); r.end("<!doctype html><title>x</title><p id=x>hello</p>"); }); s.listen(0, "127.0.0.1", () => ok(s)); });
  const one = await serve("one"), two = await serve("two");
  const at = (s) => "http://127.0.0.1:" + s.address().port;
  const b = await openBrowser({ allowOrigins: [at(one)], noSandbox });
  try {
    const p = await b.newPage();
    await p.goto(at(one) + "/");
    expect(await p.text("#x")).toBe("hello");
    expect(await p.evaluate(async (u) => { try { await fetch(u, { mode: "no-cors" }); return "reached"; } catch { return "refused"; } }, at(two) + "/")).toBe("refused");
    await p.evaluate(async (u) => new Promise((r) => { const w = new WebSocket(u.replace("http", "ws")); w.onerror = w.onopen = r; }), at(two) + "/ws");
    expect(p.blocked).toContain(at(two).replace("http", "ws") + "/ws");
    expect(seen.filter((s) => s.startsWith("two"))).toEqual([]);
  } finally { await b.close(); one.close(); two.close(); }
}, 60000);

test.skipIf(!chrome)("a reloaded local file keeps what it saved, and can't read the files next to it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "drive-test-"));
  const file = join(dir, "p.html");
  writeFileSync(join(dir, "other.html"), "words in another file");
  writeFileSync(file, '<!doctype html><title>t</title><p>x</p><script>window.kept=localStorage.getItem("k");window.other=fetch("other.html").then((r)=>r.text(),()=>"refused")<\/script>');
  const b = await openBrowser({ noSandbox });
  try {
    const seen = [];
    for (let i = 0; i < 15; i++) {
      const p = await b.newPage();
      await p.goto(file);
      await p.evaluate("localStorage.setItem('k', 'v')");
      await p.reload();
      seen.push(await p.evaluate("kept"));
      if (!i) expect(await p.evaluate("other")).toBe("refused");
      await p.close();
    }
    expect(seen).toEqual(Array(15).fill("v"));
  } finally { await b.close(); rmSync(dir, { recursive: true, force: true }); }
}, 60000);
