import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { printPdf } from "../../../lib/browser.mjs";
import { findChrome, launch } from "../../../skills/page-layout/scripts/cdp.mjs";
import { snappedPages, spacingReport } from "../../../skills/page-layout/scripts/letterspacing.mjs";

const root = join(import.meta.dir, "../../..");
const script = join(root, "skills/page-layout/scripts/letterspacing.mjs");
const chrome = findChrome();
const poppler = !spawnSync("pdftotext", ["-v"]).error;
const word = (x, y, text = "word", width = 20) => '<word xMin="' + x.toFixed(6) + '" yMin="' + y + '.000000" xMax="' + (x + width).toFixed(6) + '" yMax="' + (y + 12) + '.000000">' + text + "</word>";
const page = (step) => '<page width="432" height="648">' + Array.from({ length: 5 }, (_, l) => Array.from({ length: 8 }, (_, w) => word(40.3 + w * step, 50 + l * 16, "word", 20 + (w % 2))).join("\n")).join("\n") + "</page>";

test("flags a page whose words all start on whole pixels and passes one whose words do not", () => {
  const [snapped, normal] = snappedPages(page(30.75) + page(30.87));
  expect(snapped).toEqual({ page: 1, words: 35, snapped: 35, bad: true });
  expect(normal.bad).toBe(false);
});

test("does not judge a page with too few words", () => {
  expect(snappedPages('<page width="1" height="1">' + word(10, 10) + word(40, 10) + "</page>")[0].bad).toBe(false);
});

test("does not flag 10 pt Courier, whose letters are 8 pixels wide by design", () => {
  const texts = ["if", "(a", "&amp;&amp;", "b)", "return", "total;", "//", "sum"];
  const lines = Array.from({ length: 5 }, (_, l) => {
    let x = 72;
    return texts.map((t) => { const n = t.replaceAll("&amp;", "&").length, w = word(x, 50 + l * 12, t, n * 6); x += (n + 1) * 6; return w; }).join("\n");
  });
  expect(snappedPages('<page width="612" height="792">' + lines.join("\n") + "</page>")[0].bad).toBe(false);
});

test("checks clean fixed-pitch text instead of skipping it", () => {
  const pitch = (letter) => '<page width="612" height="792">' + Array.from({ length: 5 }, (_, l) => {
    let x = 72;
    return Array.from({ length: 8 }, (_, w) => { const text = w % 2 ? "var" : "return", n = text.length, out = word(x, 50 + l * 12, text, n * letter); x += (n + 1) * letter; return out; }).join("\n");
  }).join("\n") + "</page>";
  expect(snappedPages(pitch(6))[0].bad).toBe(false);
  expect(snappedPages(pitch(3.61))[0]).toMatchObject({ words: 35, bad: false });
});

test("the report line comes back for a missing file", () => {
  const report = spacingReport(join(root, "no-such-file.pdf"));
  expect(report.code).toBe(2);
  expect(report.text).toMatch(/^SKIP .+not checked/);
});

test("an unreadable file is an error, never a pass", () => {
  expect(spawnSync(process.execPath, [script, join(root, "package.json")]).status).toBe(2);
});

// Two kinds of computer settings cause the fault: ones that ask for full hinting, and ones that don't mention it. FAULTY starts Chrome with the first of them
// and without the flag, as a script outside gskills could. PLAIN starts it with the computer's own settings.
test.skipIf(!chrome || !poppler)("pages a real Chrome prints have even spacing whatever the computer's font settings, and lose no letters", async () => {
  const dir = mkdtempSync(join(tmpdir(), "letterspacing-")), before = process.env.FONTCONFIG_FILE;
  const computer = (conf) => { if (conf) process.env.FONTCONFIG_FILE = conf; else delete process.env.FONTCONFIG_FILE; };
  try {
    const file = (name, text, mode = 0o644) => { writeFileSync(join(dir, name), text, { mode }); return join(dir, name); };
    const settings = (name, extra) => file(name + ".conf", '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><dir>/usr/share/fonts</dir><cachedir>' + dir + "/cache</cachedir>" + extra + "</fontconfig>");
    const full = settings("full", '<match target="font"><edit name="hinting" mode="assign"><bool>true</bool></edit><edit name="hintstyle" mode="assign"><const>hintfull</const></edit></match>');
    const none = settings("none", "");
    const start = (line) => "#!/bin/sh\n" + line + "\nexec '" + chrome + "' \"$@\"\n";
    const FAULTY = file("faulty.sh", start('for a; do shift; [ "$a" = --font-render-hinting=none ] || set -- "$@" "$a"; done\nexport FONTCONFIG_FILE=\'' + full + "'"), 0o755);
    const PLAIN = file("plain.sh", start(before ? "export FONTCONFIG_FILE='" + before + "'" : "unset FONTCONFIG_FILE"), 0o755);

    const face = '@font-face{font-family:S;src:url("' + pathToFileURL(join(root, "skills/page-layout/assets/fonts/SourceSerif4-Regular.ttf")).href + '")}';
    const text = (font) => '<!doctype html><meta charset="utf-8"><style>' + face + "@page{size:6in 9in}body{font:10.6pt/14.5pt " + font + "}</style><p>" + "You belong to this family, and you never get tired of questions, so build the thing. ".repeat(20) + "</p>";
    const own = file("own.html", text("S")), installed = file("installed.html", text("serif"));
    const letters = file("letters.html", '<!doctype html><meta charset="utf-8"><p style="font:14pt serif">Harbor library, Ελληνικά, Русский, 図書館, 📚 🔔</p>');

    const print = async (page, browser, conf) => {
      computer(conf);
      const pdf = join(dir, "lib.pdf");
      const r = await printPdf(page, pdf, { env: { GSKILLS_BROWSER: browser }, noSandbox: true, denyAll: true, timeoutMs: 30000 });
      if (/did not finish/.test(r.error ?? "")) return null;
      expect(r).toMatchObject({ ok: true });
      return pdf;
    };
    const printLayout = async (page, conf) => {
      computer(conf);
      const pdf = join(dir, "layout.pdf"), b = await launch({ noSandbox: true, deadline: 30000, env: { GSKILLS_BROWSER: chrome } });
      try { await b.goto(pathToFileURL(page).href); writeFileSync(pdf, Buffer.from((await b.page("Page.printToPDF", { preferCSSPageSize: true })).data, "base64")); } finally { await b.close(); }
      return pdf;
    };
    const status = (pdf) => spawnSync(process.execPath, [script, pdf], { timeout: 30000 }).status;

    if (!(await print(own, chrome, full))) return console.log("letterspacing: not checked on real pages, because " + chrome + " cannot print here (set GSKILLS_BROWSER to another Chrome)");
    for (const page of [own, installed]) {
      for (const conf of [full, none]) expect([page, conf, status(await print(page, chrome, conf)), status(await printLayout(page, conf))]).toEqual([page, conf, 0, 0]);
      if (process.platform === "linux") expect([page, status(await print(page, FAULTY))]).toEqual([page, 1]);
    }
    const read = (pdf) => [["pdftotext", pdf, "-"], ["pdffonts", pdf]].map(([cmd, ...args]) => spawnSync(cmd, args, { encoding: "utf8", timeout: 30000 }).stdout);
    const [plain, ours] = [read(await print(letters, PLAIN, before)), read(await print(letters, chrome, before))];
    expect(ours).toEqual(plain);
    expect(ours[0]).toContain("Harbor library");
    console.log("letterspacing: checked on real pages printed by " + chrome);
  } finally { computer(before); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}, 180000);
