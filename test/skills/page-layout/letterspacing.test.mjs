import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { printPdf } from "../../../lib/browser.mjs";
import { findChrome } from "../../../skills/page-layout/scripts/cdp.mjs";
import { snappedPages } from "../../../skills/page-layout/scripts/letterspacing.mjs";

const root = join(import.meta.dir, "../../..");
const script = join(root, "skills/page-layout/scripts/letterspacing.mjs");
const chrome = findChrome();
const poppler = !spawnSync("pdftotext", ["-v"]).error;
const word = (x, y) => '<word xMin="' + x.toFixed(6) + '" yMin="' + y + '.000000" xMax="' + (x + 20).toFixed(6) + '" yMax="' + (y + 12) + '.000000">w</word>';
const page = (step) => '<page width="432" height="648">' + Array.from({ length: 5 }, (_, l) => Array.from({ length: 8 }, (_, w) => word(40.3 + w * step, 50 + l * 16)).join("\n")).join("\n") + "</page>";

test("flags a page whose words all start on whole pixels and passes one whose words do not", () => {
  const [snapped, normal] = snappedPages(page(30.75) + page(30.87));
  expect(snapped).toEqual({ page: 1, words: 35, snapped: 35, bad: true });
  expect(normal.bad).toBe(false);
});

test("does not judge a page with too few words", () => {
  expect(snappedPages('<page width="1" height="1">' + word(10, 10) + word(40, 10) + "</page>")[0].bad).toBe(false);
});

test("an unreadable file is an error, never a pass", () => {
  expect(spawnSync(process.execPath, [script, join(root, "package.json")]).status).toBe(2);
});

test.skipIf(!chrome || !poppler)("printPdf output passes; on Linux the same page printed without the flag fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "letterspacing-"));
  try {
    const html = join(dir, "p.html"), good = join(dir, "good.pdf"), bad = join(dir, "bad.pdf");
    const font = pathToFileURL(join(root, "skills/page-layout/assets/fonts/SourceSerif4-Regular.ttf")).href;
    writeFileSync(html, '<!doctype html><style>@font-face{font-family:S;src:url("' + font + '")}@page{size:6in 9in}body{font:10.6pt/14.5pt S}</style><p>' + "You belong to this family, and you never get tired of questions, so build the thing. ".repeat(20) + "</p>");
    const r = await printPdf(html, good, { env: { ...process.env, GSKILLS_BROWSER: chrome }, noSandbox: true, denyAll: true, timeoutMs: 30000 });
    if (/did not finish/.test(r.error ?? "")) return console.log("letterspacing: not checked on a real PDF, because " + chrome + " cannot print here (set GSKILLS_BROWSER to another Chrome)");
    expect(r).toMatchObject({ ok: true });
    expect(spawnSync(process.execPath, [script, good]).status).toBe(0);
    if (process.platform === "linux") {
      execFileSync(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--user-data-dir=" + join(dir, "profile"), "--no-pdf-header-footer", "--print-to-pdf=" + bad, pathToFileURL(html).href], { stdio: "ignore", timeout: 60000 });
      expect(spawnSync(process.execPath, [script, bad]).status).toBe(1);
    }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}, 120000);
