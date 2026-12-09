#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function defaultRun(file, args, { timeoutMs, cwd }) {
  return new Promise((done) => execFile(file, args, { timeout: timeoutMs, cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr, timedOut: Boolean(err?.killed) })));
}

const SECRET_NAME = /^(?:(?:access|refresh|id|auth|session|bearer|api)[_-]?token|token|(?:client[_-]?)?secret|(?:api|access|secret|private|auth|client)[_-]?key|apikey|sig|signature|x-(?:amz|goog)-(?:signature|credential|security-token)|password|passwd|pwd|auth|authorization|credentials?)$/i;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp", ".ico"]);

export function carriesLogin(url) {
  let u;
  try { u = new URL(url, "https://document.invalid/"); } catch { return false; }
  if (u.username || u.password) return true;
  const pairs = [...u.searchParams, ...(u.hash.includes("=") ? new URLSearchParams(u.hash.slice(1)) : [])];
  return pairs.some(([n, v]) => v && SECRET_NAME.test(n));
}

const isMetadata = (block) => {
  const lines = block.split(/\r?\n/).filter((l) => l.trim());
  const key = /^(?:"[^"]*"|'[^']*'|[^\s#].*?):(\s|$)/;
  const markdown = /^(?:[>*+|`!\[]|\d+[.)]\s)/;
  return lines.some((l) => !l.startsWith("#") && key.test(l)) && lines.every((l) => l.startsWith("#") || /^\s+\S/.test(l) || /^-\s/.test(l) || (key.test(l) && !markdown.test(l)));
};

function splitFrontmatter(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  if (!m || !isMetadata(m[1])) return { title: null, body: String(text) };
  const t = m[1].match(/^title:\s*(.+)$/m);
  return { title: t ? t[1].replace(/^["']|["']$/g, "").trim() : null, body: String(text).slice(m[0].length) };
}

function firstHeadingOutsideFences(body) {
  let fence = null;
  for (const line of String(body).split(/\r?\n/)) {
    const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (fm[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const hm = /^\s*#\s+(.+)$/.exec(line);
    if (hm) return hm[1].trim();
  }
  return null;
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
const stripHtmlComments = (html) => String(html).replace(/<!--(?:>|->|[\s\S]*?-->)/g, "");
const runsScript = (html) => {
  const clean = stripHtmlComments(html);
  return /<\s*script\b/i.test(decodeEntities(clean)) || scriptUrl(clean) || /(?:^|[\s\/"'])on[a-z]+\s*=/i.test(clean) || tagRunsScript(clean);
};
const RAW_ADDRESS = /\b(?:href|src|action|formaction|cite|data|poster|background|xlink:href)\s*=\s*["']?([^"'\s>]+)|(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>)]+/gi;
const rawAddresses = (text) => [...stripHtmlComments(text).matchAll(RAW_ADDRESS)].map((m) => { try { return new URL(m[1] ?? m[0], "https://document.invalid/").href; } catch { return ""; } });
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
      const cleaned = stripHtmlComments(node.c[1]);
      if (!cleaned.trim()) return;
      const at = "raw HTML item " + ++n;
      links.push(...rawAddresses(cleaned));
      if (runsScript(cleaned)) script.push(at);
      else if (LOADING_HTML.test(cleaned)) raw.push(at);
    }
    if (node.c !== undefined) walk(node.c);
    if (node.blocks) walk(node.blocks);
  };
  walk(ast.blocks);
  return { images, links, raw, script };
}

function unsafeSvg(svgText) {
  if (/<\s*script\b|javascript:|\bon[a-z]+\s*=/i.test(svgText)) return "SVG contains active script or event handler";
  if (/@import\b|\burl\(\s*["']?(?!data:|#)[^)"']+/i.test(svgText)) return "SVG contains external CSS reference";
  if (/<(?:image|use|feImage|script|a)\b[^>]*\b(?:xlink:)?href\s*=\s*["']?\s*(?!data:|#)[^"'\s>]+/i.test(svgText) || /\bsrc\s*=\s*["']?\s*(?!data:)[^"'\s>]+/i.test(svgText)) return "SVG references external media or link";
  return null;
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
  const ext = extname(real).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) return { ok: false, reason: "unsupported image extension (" + (ext || "none") + ")" };
  const st = statSync(real);
  if (st.size === 0 || st.size > 20 * 1024 * 1024) return { ok: false, reason: "image file is empty or exceeds 20 MB" };
  if (ext === ".svg") {
    const badSvg = unsafeSvg(readFileSync(real, "utf8"));
    if (badSvg) return { ok: false, reason: badSvg };
  }
  return { ok: true, path: real };
}

export const STYLE = "body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:17px/1.55 Georgia,'Times New Roman',serif;color:#1d1d1f}h1,h2,h3,h4{font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;line-height:1.25}code,pre{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.9em}pre{background:#f5f5f7;padding:.8rem;overflow-x:auto}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.3rem .6rem}img{max-width:100%}blockquote{border-left:3px solid #ccc;margin-left:0;padding-left:1rem;color:#444}@media print{body{max-width:none}}";

export function networkReferences(html) {
  const clean = stripHtmlComments(String(html));
  const found = new Set();
  for (const m of clean.matchAll(/<(?:img|script|iframe|video|audio|source|embed|track|input)\b[^>]*\bsrc\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of clean.matchAll(/<link\b[^>]*\bhref\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of clean.matchAll(/<(?:image|use|feImage|script)\b[^>]*\b(?:xlink:)?href\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of clean.matchAll(/<object\b[^>]*\bdata\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of clean.matchAll(/<base\b[^>]*\bhref\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const m of clean.matchAll(/<meta\b[^>]*>/gi)) {
    if (!/\bhttp-equiv\s*=\s*["']?refresh["']?/i.test(m[0])) continue;
    const c = m[0].match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const val = c ? (c[1] ?? c[2] ?? c[3] ?? "") : "";
    const u = val.match(/\burl\s*=\s*((?:https?:)?\/\/[^"'\s;>]+)/i);
    if (u) found.add(u[1]);
  }
  for (const m of clean.matchAll(/<(?:img|source)\b[^>]*\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const val = (m[1] ?? m[2] ?? m[3]).replace(/data:[^\s,]*,[^\s,]*/gi, "data:");
    for (const url of val.split(",").map((c) => c.trim().split(/\s+/)[0]).filter((u) => /^(?:https?:)?\/\//i.test(u))) found.add(url);
  }
  const cssChunks = [];
  for (const m of clean.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) cssChunks.push(m[1]);
  for (const m of clean.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) cssChunks.push(m[1] ?? m[2] ?? "");
  for (const css of cssChunks) for (const m of css.matchAll(/url\(\s*["']?((?:https?:)?\/\/[^"')\s]+)/gi)) found.add(m[1]);
  for (const css of cssChunks) for (const m of css.matchAll(/@import\s+["']((?:https?:)?\/\/[^"']+)/gi)) found.add(m[1]);
  for (const m of clean.matchAll(/\b(?:background|poster)\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) found.add(m[1]);
  for (const css of cssChunks) for (const m of css.matchAll(/image-set\(\s*["']((?:https?:)?\/\/[^"']+)/gi)) found.add(m[1]);
  return [...found].map(sanitize);
}

function sameFile(a, b) {
  const ra = (() => { try { return realpathSync(resolve(a)); } catch { return resolve(a); } })();
  const rb = (() => { try { return realpathSync(resolve(b)); } catch { return resolve(b); } })();
  if (ra === rb) return true;
  try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; }
}

export async function toSingleHtml(input, output, { title, overwrite = false, run = defaultRun, timeoutMs = 120000 } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  if (!statSync(resolve(input)).isFile()) return { ok: false, error: "input is not a regular file: " + input };
  if (!String(output).endsWith(".html")) return { ok: false, error: "the output file must end in .html" };
  if (sameFile(input, output)) return { ok: false, error: output + " points to the input file; pick a different output path" };
  if (existsSync(output) && !overwrite) return { ok: false, error: output + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it" };
  const baseDir = dirname(resolve(input));
  const rawSource = readFileSync(input, "utf8");
  const fm = splitFrontmatter(rawSource);
  const firstHeading = firstHeadingOutsideFences(fm.body);
  const stage = mkdtempSync(join(tmpdir(), "single-html-"));
  try {
    const parseInput = fm.body === rawSource ? resolve(input) : (() => { const p = join(stage, "input.md"); writeFileSync(p, fm.body); return p; })();
    const parsed = await run("pandoc", [parseInput, "--from=gfm", "--to=json"], { timeoutMs, cwd: baseDir });
    if (parsed.code === "ENOENT") return { ok: false, missing: "pandoc", error: "pandoc is not installed; install pandoc 2.19 or newer" };
    if (parsed.code !== 0) return { ok: false, error: "pandoc could not read the document (exit " + parsed.code + "): " + redact(String(parsed.stderr || "").trim().split("\n").slice(-2).join(" ")) };
    const ast = JSON.parse(String(parsed.stdout));
    const astHasH1 = Array.isArray(ast.blocks) && ast.blocks.some((b) => b && b.t === "Header" && b.c?.[0] === 1);
    const hasH1 = astHasH1 || Boolean(firstHeading);
    const effectiveTitle = title || fm.title || firstHeading || "Document";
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
    if (bad.length) return { ok: false, remote: bad, error: "the document points at " + bad.length + " image(s) that are not valid local images beside it; save them in the document's folder and point to those copies" };
    approved.forEach(([img, path], i) => {
      const name = "img-" + i + extname(path).toLowerCase();
      copyFileSync(path, join(stage, name));
      img.c[2][0] = name;
    });
    writeFileSync(join(stage, "doc.json"), JSON.stringify(ast));
    const page = join(stage, "page.html");
    const metaArg = title ? "title=" + title : (hasH1 ? "pagetitle=" + effectiveTitle : "title=" + effectiveTitle);
    const r = await run("pandoc", [join(stage, "doc.json"), "--from=json", "--to=html5", "--standalone", "--embed-resources", "--resource-path=" + stage, "--metadata", metaArg, "-o", page], { timeoutMs, cwd: stage });
    if (r.timedOut || r.code !== 0) return { ok: false, error: r.timedOut ? "pandoc did not finish within " + timeoutMs + " ms" : "pandoc exited with code " + r.code + (r.stderr ? ": " + redact(String(r.stderr).trim().split("\n").slice(-3).join(" ")) : "") };
    if (!existsSync(page)) return { ok: false, error: "pandoc finished but wrote no file" };
    let html = readFileSync(page, "utf8").replace(/<!--\s*\[if lt IE 9\]>[\s\S]*?<!\[endif\]\s*-->\s*/gi, "");
    if (!html.includes(STYLE)) html = html.replace("</head>", "<style>" + STYLE + "</style>\n</head>");
    if (outputRunsScript(html)) return { ok: false, error: "the result contains a script, an on... attribute or a javascript: address; nothing was written" };
    const left = networkReferences(html);
    if (left.length) return { ok: false, network: left, error: "the result still loads " + left.length + " file(s) from the web" };
    const outAbs = resolve(output);
    const tmp = outAbs + ".tmp-" + process.pid + "-" + randomBytes(6).toString("hex") + ".html";
    let tmpCreated = false;
    try {
      mkdirSync(dirname(outAbs), { recursive: true });
      if (!overwrite && existsSync(outAbs)) return { ok: false, error: output + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it" };
      writeFileSync(tmp, html, { flag: "wx" });
      tmpCreated = true;
      if (overwrite) {
        renameSync(tmp, outAbs);
        tmpCreated = false;
      } else {
        try {
          linkSync(tmp, outAbs);
          unlinkSync(tmp);
          tmpCreated = false;
        } catch (e) {
          if (e && e.code === "EEXIST") return { ok: false, error: output + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it" };
          if (e && (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS")) {
            try { copyFileSync(tmp, outAbs, constants.COPYFILE_EXCL); } catch (ce) {
              if (ce && ce.code === "EEXIST") return { ok: false, error: output + " already exists; pick a new name, or pass --overwrite if the user agreed to replace it" };
              throw ce;
            }
            unlinkSync(tmp);
            tmpCreated = false;
          } else {
            throw e;
          }
        }
      }
    } catch (err) {
      return { ok: false, error: "could not write output: " + err.message };
    } finally {
      if (tmpCreated) rmSync(tmp, { force: true });
    }
    return { ok: true, path: outAbs, bytes: Buffer.byteLength(html), images: approved.length };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let title;
  let overwrite = false;
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--overwrite") overwrite = true;
    else if (argv[i] === "--title") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) { console.error("missing value for --title"); process.exit(2); }
      title = v;
    } else if (argv[i].startsWith("--") || (argv[i].startsWith("-") && argv[i].length > 1)) { console.error("unknown option: " + argv[i]); process.exit(2); }
    else pos.push(argv[i]);
  }
  if (pos.length !== 2) { console.error("usage: single-html.mjs <in.md> <out.html> [--title text] [--overwrite]"); process.exit(2); }
  const r = await toSingleHtml(pos[0], pos[1], { title, overwrite });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
