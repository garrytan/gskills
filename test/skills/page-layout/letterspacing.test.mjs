import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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

// For a page's own fonts, chrome-headless-shell obeys --font-render-hinting. Full Chrome ignores it and follows the
// computer's font settings, so this sets those too: the same page is printed once with the fault and once without, whichever of the two is installed.
test.skipIf(!chrome || !poppler)("a page a real Chrome prints with even spacing passes; on Linux the same page with snapped letters fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "letterspacing-"));
  try {
    const html = join(dir, "p.html"), shell = /headless[-_]shell/.test(chrome);
    const font = pathToFileURL(join(root, "skills/page-layout/assets/fonts/SourceSerif4-Regular.ttf")).href;
    writeFileSync(html, '<!doctype html><style>@font-face{font-family:S;src:url("' + font + '")}@page{size:6in 9in}body{font:10.6pt/14.5pt S}</style><p>' + "You belong to this family, and you never get tired of questions, so build the thing. ".repeat(20) + "</p>");
    const check = async (name, hinting, dropFlag) => {
      const conf = join(dir, name + ".conf"), browser = join(dir, name + ".sh"), pdf = join(dir, name + ".pdf");
      const set = '<edit name="hinting" mode="assign"><bool>true</bool></edit><edit name="hintstyle" mode="assign"><const>' + hinting + "</const></edit>";
      writeFileSync(conf, '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>/usr/share/fonts</dir><cachedir>' + dir + '/cache</cachedir><match target="pattern">' + set + '</match><match target="font">' + set + "</match></fontconfig>");
      writeFileSync(browser, "#!/bin/sh\n" + (dropFlag ? 'for a; do shift; [ "$a" = --font-render-hinting=none ] || set -- "$@" "$a"; done\n' : "") + "FONTCONFIG_FILE='" + conf + "' exec '" + chrome + "' \"$@\"\n", { mode: 0o755 });
      const r = await printPdf(html, pdf, { env: { ...process.env, GSKILLS_BROWSER: browser }, noSandbox: true, denyAll: true, timeoutMs: 30000 });
      if (/did not finish/.test(r.error ?? "")) return null;
      expect(r).toMatchObject({ ok: true });
      return spawnSync(process.execPath, [script, pdf], { timeout: 30000 }).status;
    };
    const good = await check("good", shell ? "hintfull" : "hintslight", false);
    const bad = good === null || process.platform !== "linux" ? null : await check("bad", "hintfull", true);
    console.log("letterspacing: " + chrome + ": even page " + (good ?? "not printed") + ", snapped page " + (bad ?? "not printed") + " (0 passes, 1 is snapped)");
    if (good !== null) expect(good).toBe(0);
    if (bad !== null) expect(bad).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}, 120000);
