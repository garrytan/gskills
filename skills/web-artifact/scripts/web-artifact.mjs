#!/usr/bin/env node
// Check, test and build one self-contained HTML page. It writes only the files you name and sends nothing. Usage is in ../SKILL.md.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openBrowser, smallTargets } from "../../../lib/page-drive.mjs";
import { checkBytes } from "../../../lib/privacy-check.mjs";

const sha = (text) => crypto.createHash("sha256").update(text).digest("base64");

// Fills <style data-house></style> with the house style and its fonts, so the page stays one file.
const STYLE = fileURLToPath(new URL("../style/", import.meta.url));
const FONTS = [["Inter", 500, "Inter-Medium"], ["Inter", 700, "Inter-Bold"], ["Inter Display", 800, "InterDisplay-ExtraBold"]];
const houseStyle = () => FONTS.map(([family, weight, file]) => '@font-face{font-family:"' + family + '";font-weight:' + weight + ";font-display:block;src:url(data:font/woff2;base64," + fs.readFileSync(STYLE + file + ".woff2", "base64") + ') format("woff2")}\n').join("") + fs.readFileSync(STYLE + "style.css", "utf8");

// Returns the page with a strict policy added, what must be fixed first (errors), and what a person should look at (notes).
export function harden(input) {
  const errors = [], notes = [];
  for (const f of checkBytes("page", Buffer.from(input))) {
    if (f.kind === "secret") errors.push("line " + f.line + " has what looks like a password or key; take it out");
    else notes.push("line " + f.line + " has " + { email: "an email address", phone: "a phone number", "home-path": "a folder path from someone's computer" }[f.kind] + "; keep it only if every reader should see it");
  }
  let html = input.replace(/<style\s+data-house(?:=(?:""|''))?\s*>([\s\S]*?)<\/style\s*>/i, (_, own) => "<style>\n" + houseStyle() + own.trim() + "</style>").replace(/\r\n?/g, "\n");
  html = html.replace(/^[\s\S]*?(?=<script\b|<\/head>)/i, (h) => h.replace(/<meta[^>]+charset=[^>]*>\n?/i, "").replace(/<meta[^>]+(?:name=["']?referrer|http-equiv=["']?content-security-policy)["']?[^>]*>\n?/gi, ""));
  if (/<style\b[^>]*data-house/i.test(html)) errors.push("write the style tag as <style data-house></style>, once, so the house style is filled in");
  const need = (re, msg) => { if (!re.test(html)) errors.push(msg); };
  need(/^\s*<!doctype html>/i, "start the file with <!doctype html>");
  need(/<html[^>]+lang=/i, 'add a language: <html lang="en">');
  need(/<head(?:\s[^>]*)?>/i, "add a <head>");
  need(/<title>[^<]{3,}<\/title>/i, "add a <title> that says what the page is");
  need(/<meta[^>]+name=["']?viewport/i, 'add <meta name="viewport" content="width=device-width, initial-scale=1">');
  const hashes = [];
  const markup = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_, attrs, body) => {
    if (/\bsrc\s*=/i.test(attrs)) errors.push("put the script inside the page instead of loading it: <script" + attrs + ">");
    else if (!/type=["']?(application\/(ld\+)?json|text\/plain)/i.test(attrs)) hashes.push("'sha256-" + sha(body) + "'");
    return "";
  });
  const tags = markup.replace(/<!--[\s\S]*?-->/g, "").match(/<[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>/gi) || [];
  for (const t of tags) {
    if (/\son[a-z]+\s*=/i.test(t)) errors.push("use addEventListener, not an inline handler: " + t.slice(0, 90));
    if (/\b(href|src|action)\s*=\s*["']?\s*javascript:/i.test(t)) errors.push("remove the javascript: address: " + t.slice(0, 90));
    if (!/^<a\b/i.test(t) && /\b(src|srcset|imagesrcset|href|poster|data|action|formaction)\s*=\s*["']?\s*(https?:)?\/\//i.test(t)) errors.push("build this into the page instead of loading it from another site: " + t.slice(0, 90));
    if (/^<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh/i.test(t)) errors.push("remove the automatic redirect: " + t.slice(0, 90));
    if (/^<(iframe|object|embed|base)\b/i.test(t)) errors.push("remove " + t.slice(0, 40));
  }
  if (/@import|url\(\s*["']?(https?:)?\/\//i.test(markup)) errors.push("the styles load something from another site; build it in");
  const csp = "default-src 'none'; script-src " + ([...new Set(hashes)].join(" ") || "'none'") + "; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'";
  html = html.replace(/<head(?:\s[^>]*)?>\n?/i, (m) => m.trimEnd() + '\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="' + csp + '">\n<meta name="referrer" content="no-referrer">\n');
  return { html, errors: [...new Set(errors)], notes: [...new Set(notes)] };
}

const CONTROLS = "button,select,textarea,input:not([type=hidden]),[role=button]";

// Opens the exact bytes on two phones and a computer. Returns a list of problems.
export async function testPage(html, { check, shots, noSandbox = false, notes = [] } = {}) {
  const bad = [], opened = [], dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-artifact-")), file = path.join(dir, "page.html");
  let browser;
  try {
    fs.writeFileSync(file, html);
    browser = await openBrowser({ noSandbox });
    const open = async (label, options) => { const page = await browser.newPage(options); await page.goto(file); await page.wait(150); opened.push({ label, page }); return { label, page }; };
    const settle = ({ label, page }) => {
      for (const e of page.errors) bad.push(label + ": " + e);
      for (const u of page.blocked) bad.push(label + ": tried to reach another site: " + u);
    };
    const layout = async ({ label, page }) => { if (await page.sideways()) bad.push(label + ": the page scrolls sideways"); };
    const shoot = async (page, name, options) => { if (shots && await page.screenshot(path.join(shots, name + ".png"), options)) notes.push(name + ".png stops at 12,000 px; look at the rest of the page yourself"); };
    const phone = await open("phone", { size: "phone" });
    await layout(phone);
    if ((await phone.page.evaluate("document.body.innerText.trim().length")) < 20) bad.push("phone: the page is blank or nearly blank");
    const small = await smallTargets(phone.page);
    if (small.length) bad.push("phone: too small to tap (under 24 px): " + small.slice(0, 6).join(", "));
    const controls = await phone.page.count(CONTROLS);
    await shoot(phone.page, "phone-top");
    await shoot(phone.page, "phone-full", { fullPage: true });
    const narrow = await open("small phone", { size: "small-phone" });
    await layout(narrow);
    const wide = await open("computer", { size: "computer" });
    await layout(wide);
    await shoot(wide.page, "computer");
    await open("storage blocked", { init: () => Object.defineProperty(window, "localStorage", { get() { throw new DOMException("blocked", "SecurityError"); } }) });
    if (check) {
      for (const size of ["phone", "computer"]) {
        let n = 0, stopped = false;
        const yours = await open("your check, " + size, { size });
        const expect = (ok, msg) => { n++; if (!ok) bad.push(yours.label + ": " + msg); };
        try { await (await import(pathToFileURL(path.resolve(check)).href + "?t=" + Date.now())).default({ page: yours.page, expect }); } catch (e) { stopped = true; bad.push(yours.label + ", stopped: " + e.message.split("\n")[0]); }
        if (size === "phone") await shoot(yours.page, "after-check", { fullPage: true });
        if (!n && !stopped) bad.push(yours.label + " never called expect(), so it proved nothing");
      }
    } else if (controls) bad.push("the page has " + controls + " controls; pass --check FILE.mjs that uses them and checks what changes on screen");
    opened.forEach(settle); // last, so an error that comes a moment after loading still counts
  } finally { await browser?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  return [...new Set(bad)];
}

const USAGE = "usage: web-artifact.mjs test PAGE.html [--check CHECK.mjs] [--shots DIR] [--no-sandbox]\n       web-artifact.mjs build PAGE.html --out FINISHED.html [--check CHECK.mjs] [--shots DIR] [--no-sandbox]";

async function main(argv) {
  const [cmd, source, ...rest] = argv, opt = {};
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i].replace(/^--/, "");
    if (k === "no-sandbox") opt.noSandbox = true;
    else if (["out", "check", "shots"].includes(k) && rest[i + 1] && !rest[i + 1].startsWith("--")) opt[k] = rest[++i];
    else throw new Error(USAGE);
  }
  if (!["test", "build"].includes(cmd) || !source || (cmd === "build") !== !!opt.out) throw new Error(USAGE);
  const sameFile = (a, b) => { const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true }); return x.dev === y.dev && x.ino === y.ino; };
  if (opt.out && fs.existsSync(opt.out) && sameFile(opt.out, source)) throw new Error("--out is the page you are editing; name another file");
  const { html, errors, notes } = harden(fs.readFileSync(source, "utf8"));
  if (errors.length) throw new Error("fix the page first:\n- " + errors.join("\n- "));
  const bad = await testPage(html, { ...opt, notes });
  if (bad.length) throw new Error("do not send this page:\n- " + bad.join("\n- "));
  for (const n of notes) console.log("Look: " + n);
  if (opt.out) { fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true }); const draft = opt.out + "." + process.pid + ".new"; try { fs.writeFileSync(draft, html); fs.renameSync(draft, opt.out); } finally { fs.rmSync(draft, { force: true }); } }
  console.log("Browser test passed." + (opt.out ? " Finished page: " + path.resolve(opt.out) : "") + (opt.shots ? "\nNow look at the pictures in " + opt.shots : ""));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
