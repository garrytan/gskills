#!/usr/bin/env node
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function defaultRun(file, args, { timeoutMs, cwd }) {
  return new Promise((done) => execFile(file, args, { timeout: timeoutMs, cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr, timedOut: Boolean(err?.killed) })));
}

const SECRET_NAME = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|api[_-]?key|apikey|key|sig|signature|x-(?:amz|goog)-(?:signature|credential|security-token)|password|passwd|pwd|auth|authorization|credentials?)$/i;

export function carriesLogin(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password) return true;
  const pairs = [...u.searchParams, ...(u.hash.includes("=") ? new URLSearchParams(u.hash.slice(1)) : [])];
  return pairs.some(([n, v]) => v && SECRET_NAME.test(n));
}
const decodeEntities = (text) => text.replace(/&#(x[0-9a-f]+|\d+);?/gi, (all, n) => { try { return String.fromCodePoint(n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n)); } catch { return all; } }).replace(/&(colon|tab|newline);/gi, (all, n) => ({ colon: ":", tab: "\t", newline: "\n" })[n.toLowerCase()]);
const scriptUrl = (text, start = false) => (start ? /^(?:java|vb)script:/i : /(?:java|vb)script:/i).test(decodeEntities(text).replace(/[\u0000-\u0020]+/g, ""));
const ADDRESS_ATTR = /^(?:href|src|action|formaction|cite|data|poster|background|xlink:href)$/i;
const SPACE = /[\t\n\f\r ]/;
export function tagRunsScript(html) {
  const s = String(html);
  const stop = (c, extra = "") => c === undefined || SPACE.test(c) || ("/>" + extra).includes(c);
  for (let i = s.indexOf("<"); i >= 0; i = s.indexOf("<", i + 1)) {
    if (!/[a-z]/i.test(s[i + 1] || "")) continue;
    let j = i + 1;
    while (!stop(s[j])) j++;
    if (/^script$/i.test(s.slice(i + 1, j))) return true;
    for (;;) {
      while (j < s.length && (SPACE.test(s[j]) || s[j] === "/")) j++;
      if (j >= s.length || s[j] === ">") break;
      const from = j++;
      while (!stop(s[j], "=")) j++;
      const name = s.slice(from, j);
      let k = j, value = "";
      while (k < s.length && SPACE.test(s[k])) k++;
      if (s[k] === "=") {
        k++;
        while (k < s.length && SPACE.test(s[k])) k++;
        if (s[k] === '"' || s[k] === "'") {
          const close = s.indexOf(s[k], k + 1);
          value = s.slice(k + 1, close < 0 ? s.length : close);
          j = close < 0 ? s.length : close + 1;
        } else {
          j = k;
          while (j < s.length && !SPACE.test(s[j]) && s[j] !== ">") j++;
          value = s.slice(k, j);
        }
      }
      if (/^on[a-z]+$/i.test(name)) return true;
      if (ADDRESS_ATTR.test(name) && scriptUrl(value, true)) return true;
    }
    i = j;
  }
  return false;
}
const runsScript = (html) => /<\s*script\b/i.test(decodeEntities(html)) || scriptUrl(html) || /(?:^|[\s\/"'])on[a-z]+\s*=/i.test(html) || tagRunsScript(html);
const RAW_ADDRESS = /\b(?:href|src|action|formaction|cite|data|poster|background|xlink:href)\s*=\s*["']?([^"'\s>]+)|(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>)]+/gi;
const rawAddresses = (text) => [...text.matchAll(RAW_ADDRESS)].map((m) => { try { return new URL(m[1] ?? m[0], "https://document.invalid/").href; } catch { return ""; } });
const LOADING_HTML = /<\s*(?:img|script|iframe|frame|video|audio|source|track|link|object|embed|style|svg|picture|base|meta|image|use|input)\b|\b(?:srcset|background|style|poster|data)\s*=|url\s*\(|image-set\s*\(|@import/i;

export const outputRunsScript = (html) => /<\s*script\b/i.test(html) || tagRunsScript(html);

export function sanitize(url) {
  try {
    const u = new URL(url);
    return u.protocol + "//" + u.host + u.pathname;
  } catch { return String(url).split(/[?#]/)[0]; }
}

const redact = (text) => String(text).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<address>");

export function inspect(ast) {
  const images = [], links = [], raw = [], script = [];
  let n = 0;
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== "object") return;
    if (node.t === "Image") images.push(node);
    else if (node.t === "Link") links.push(node.c[2][0]);
    else if (node.t === "RawInline" || node.t === "RawBlock") {
      const at = "raw HTML item " + ++n;
      links.push(...rawAddresses(node.c[1]));
      if (runsScript(node.c[1])) script.push(at);
      else if (LOADING_HTML.test(node.c[1])) raw.push(at);
    }
    if (node.c !== undefined) walk(node.c);
    if (node.blocks) walk(node.blocks);
  };
  walk(ast.blocks);
  return { images, links, raw, script };
}

export function localImage(target, baseDir) {
  let t;
  try { t = decodeURI(String(target)); } catch { return { ok: false, reason: "not a valid file path" }; }
  if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//") || isAbsolute(t)) return { ok: false, reason: "not a local file next to the document" };
  const path = resolve(baseDir, t.split(/[?#]/)[0]);
  if (!existsSync(path) || !statSync(path).isFile()) return { ok: false, reason: "file not found" };
  const real = realpathSync(path);
  const rel = relative(realpathSync(baseDir), real);
  if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) return { ok: false, reason: "outside the document's folder" };
  return { ok: true, path: real };
}

export const STYLE = "body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:17px/1.55 Georgia,'Times New Roman',serif;color:#1d1d1f}h1,h2,h3,h4{font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;line-height:1.25}code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em}pre{background:#f5f5f7;padding:.8rem;overflow-x:auto}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3rem .6rem}img{max-width:100%}blockquote{border-left:3px solid #ccc;margin-left:0;padding-left:1rem;color:#444}@media print{body{max-width:none}}";

export function networkReferences(html) {
  const found = new Set();
  for (const m of String(html).matchAll(/<(?:img|script|iframe|video|audio|source|embed)\b[^>]*\bsrc\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of String(html).matchAll(/<link\b[^>]*\bhref\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of String(html).matchAll(/url\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi)) found.add(m[1]);
  for (const m of String(html).matchAll(/@import\s+["']((?:https?:)?\/\/[^"']+)/gi)) found.add(m[1]);
  for (const m of String(html).matchAll(/\b(?:background|poster)\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of String(html).matchAll(/image-set\(\s*["']((?:https?:)?\/\/[^"']+)/gi)) found.add(m[1]);
  return [...found].map(sanitize);
}

export async function toSingleHtml(input, output, { title, overwrite = false, run = defaultRun, timeoutMs = 120000 } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  if (!String(output).endsWith(".html")) return { ok: false, error: "the output file must end in .html" };
  if (existsSync(output) && !overwrite) return { ok: false, error: output + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it" };
  const baseDir = dirname(resolve(input));
  const parsed = await run("pandoc", [resolve(input), "--from=gfm", "--to=json"], { timeoutMs, cwd: baseDir });
  if (parsed.code === "ENOENT") return { ok: false, missing: "pandoc", error: "pandoc is not installed; install pandoc 2.19 or newer" };
  if (parsed.code !== 0) return { ok: false, error: "pandoc could not read the document (exit " + parsed.code + "): " + redact(String(parsed.stderr || "").trim().split("\n").slice(-2).join(" ")) };
  const ast = JSON.parse(String(parsed.stdout));
  const { images, links, raw, script } = inspect(ast);
  if (links.some(carriesLogin) || images.some((img) => carriesLogin(img.c[2][0]))) return { ok: false, error: "a link in the document carries a login (a user name, password or token); remove it and convert again" };
  if (script.length || links.some((l) => scriptUrl(l, true))) return { ok: false, script, error: "the document has raw HTML or a link that runs script (a script tag, an on... attribute or a javascript: address); remove it and convert again" };
  if (raw.length) return { ok: false, raw, error: "the document has raw HTML that can load files (a tag or attribute that loads an image, script, frame, stylesheet or font); use Markdown images instead" };
  const bad = [], approved = [];
  for (const img of images) {
    const target = img.c[2][0];
    const r = localImage(target, baseDir);
    if (r.ok) approved.push([img, r.path]);
    else bad.push(/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//") ? sanitize(target) + " (" + r.reason + ")" : target + " (" + r.reason + ")");
  }
  if (bad.length) return { ok: false, remote: bad, error: "the document points at " + bad.length + " image(s) that are not local files beside it; save them in the document's folder and point to those copies" };
  const stage = mkdtempSync(join(tmpdir(), "single-html-"));
  try {
    approved.forEach(([img, path], i) => {
      const name = "img-" + i + extname(path).toLowerCase();
      copyFileSync(path, join(stage, name));
      img.c[2][0] = name;
    });
    writeFileSync(join(stage, "doc.json"), JSON.stringify(ast));
    const page = join(stage, "page.html");
    const r = await run("pandoc", [join(stage, "doc.json"), "--from=json", "--to=html5", "--standalone", "--embed-resources", "--resource-path=" + stage, "--metadata", "title=" + (title || "Document"), "-o", page], { timeoutMs, cwd: stage });
    if (r.timedOut || r.code !== 0) return { ok: false, error: r.timedOut ? "pandoc did not finish within " + timeoutMs + " ms" : "pandoc exited with code " + r.code + (r.stderr ? ": " + redact(String(r.stderr).trim().split("\n").slice(-3).join(" ")) : "") };
    if (!existsSync(page)) return { ok: false, error: "pandoc finished but wrote no file" };
    let html = readFileSync(page, "utf8");
    if (!html.includes(STYLE)) html = html.replace("</head>", "<style>" + STYLE + "</style>\n</head>");
    if (outputRunsScript(html)) return { ok: false, error: "the result contains a script, an on... attribute or a javascript: address; nothing was written" };
    const left = networkReferences(html);
    if (left.length) return { ok: false, network: left, error: "the result still loads " + left.length + " file(s) from the web" };
    const tmp = resolve(output) + ".tmp-" + process.pid + ".html";
    writeFileSync(tmp, html);
    renameSync(tmp, output);
    return { ok: true, path: resolve(output), bytes: Buffer.byteLength(html), images: approved.length };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const [input, output] = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--title");
  const ti = args.indexOf("--title");
  if (!input || !output) { console.error("usage: single-html.mjs <in.md> <out.html> [--title text] [--overwrite]"); process.exit(2); }
  const r = await toSingleHtml(input, output, { title: ti >= 0 ? args[ti + 1] : undefined, overwrite: args.includes("--overwrite") });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
