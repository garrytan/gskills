#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { markdownToPdf } from "../../../lib/pdf.mjs";

const SYMBOLS = { "\u2705": "[yes]", "\u274c": "[no]", "\u26a0": "[warning]", "\u2714": "[yes]", "\u2716": "[no]" };

const isMetadata = (block) => {
  const lines = block.split(/\r?\n/).filter((l) => l.trim());
  const key = /^(?:"[^"]*"|'[^']*'|[^\s#].*?):(\s|$)/;
  const markdown = /^(?:[>*+|`!\[]|\d+[.)]\s)/;
  return lines.some((l) => !l.startsWith("#") && key.test(l)) && lines.every((l) => l.startsWith("#") || /^\s+\S/.test(l) || /^-\s/.test(l) || (key.test(l) && !markdown.test(l)));
};

export const FRONTMATTER_NOTE = "the block between the opening --- lines starts with a # line, so it was read as frontmatter and left out; if that line is a heading, delete the --- lines to keep the block";

export function frontmatterNote(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  if (!m || !isMetadata(m[1])) return null;
  if (m[1].trimStart().startsWith("#")) return FRONTMATTER_NOTE;
  const labels = m[1].split(/\r?\n/).map((l) => l.match(/^([^\s#"'][^:]*):(?:\s|$)/)?.[1]).filter((k) => k && /^\p{Lu}|\s/u.test(k));
  return labels.length ? "the block between the opening --- lines was read as frontmatter and left out; if it is part of the text, delete the --- lines to keep it" : null;
}

export function splitFrontmatter(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  if (!m || !isMetadata(m[1])) return { meta: {}, body: String(text) };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return { meta, body: String(text).slice(m[0].length), ...(m[1].trimStart().startsWith("#") ? { commentFirst: true } : {}) };
}

export function sanitize(text) {
  let out = String(text);
  for (const [k, v] of Object.entries(SYMBOLS)) out = out.split(k + "\ufe0f").join(v).split(k).join(v);
  return out.replace(/ ?(?![\u00a9\u00ae\u2122])\p{Extended_Pictographic}/gu, "").replace(/[\ufe0f\u200d]/g, "").replace(/[ \t]+$/gm, "");
}

export function hasLoginUrl(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/([^\s/?#()<>"'\]]+)/gi)) {
    const at = m[2].lastIndexOf("@");
    if (at <= 0) continue;
    let user = m[2].slice(0, at);
    try { user = decodeURIComponent(user); } catch {}
    if (!/^(ssh|git|git\+ssh|sftp)$/i.test(m[1] || "") || !/^[\w.-]+$/.test(user)) return true;
  }
  return false;
}

const safeDecode = (p) => { try { return decodeURI(p); } catch { return p; } };

export function absolutizeImages(markdown, baseDir) {
  return markdown.replace(/(!\[[^\]]*\]\()(?:<([^>\n]+)>|([^)\s<>]+))((?:\s+"[^"]*")?\))/g, (all, open, angled, bare, close) => {
    const path = angled ?? bare;
    if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return all;
    if (isAbsolute(path) && !angled) return all;
    const abs = isAbsolute(path) ? path : resolve(baseDir, safeDecode(path));
    return open + (/[\s()<>]/.test(abs) ? "<" + abs + ">" : abs) + close;
  });
}

export function prepare(source, { baseDir = ".", keepEmoji = false } = {}) {
  const { meta, body } = splitFrontmatter(source);
  let text = absolutizeImages(body, baseDir);
  if (!keepEmoji) text = sanitize(text);
  const hasTitle = /^\s*#\s+\S/.test(text.replace(/^\s*(<!--[\s\S]*?-->\s*)*/, ""));
  return { markdown: text, title: hasTitle ? undefined : meta.title || undefined };
}

export function qcText(pages) {
  const warnings = [];
  pages.forEach((t, i) => {
    const n = i + 1;
    if (!t.trim()) warnings.push("page " + n + " has no text (blank, or only images)");
    if (/\uFFFD|\u25A1/.test(t)) warnings.push("page " + n + " has missing-glyph boxes or replacement characters");
    if (/^\s*\|.*\|\s*$/m.test(t) && /^\s*\|?\s*:?-{3,}/m.test(t)) warnings.push("page " + n + " shows a table as raw text");
    if (/\*\*\S|\]\(\S+\)|^#{1,6}\s/m.test(t)) warnings.push("page " + n + " shows raw Markdown (** or ](link) or #)");
    if (n === 1 && /^(title|tags|type|status|date|slug):\s/m.test(t)) warnings.push("page 1 shows frontmatter fields as text");
  });
  return warnings;
}

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export async function qcPdf(pdf, { previews, maxPreviews = 6, run = defaultRun } = {}) {
  const info = await run("pdfinfo", [pdf]);
  if (info.code === "ENOENT") return { skipped: "poppler (pdfinfo, pdftotext, pdftoppm) is not installed, so the pages were not checked; open the PDF and look at it" };
  if (info.code !== 0) return { error: "pdfinfo could not read the PDF" };
  const pages = Number(String(info.stdout).match(/^Pages:\s+(\d+)/m)?.[1] || 0);
  const text = await run("pdftotext", ["-layout", pdf, "-"]);
  if (text.code !== 0) return { error: "pdftotext could not read the PDF, so its text was not checked" };
  const pageTexts = String(text.stdout).split("\f").slice(0, pages);
  const out = { pages, warnings: qcText(pageTexts), previews: [] };
  if (previews) {
    mkdirSync(previews, { recursive: true });
    const last = Math.min(pages, maxPreviews);
    const r = await run("pdftoppm", ["-png", "-r", "60", "-f", "1", "-l", String(last), pdf, join(previews, "page")]);
    if (r.code !== 0) return { error: "pdftoppm could not draw the page previews, so the pages were not checked" };
    for (let i = 1; i <= last; i++) {
      const pad = String(i).padStart(String(pages).length, "0");
      for (const name of ["page-" + pad + ".png", "page-" + i + ".png"]) if (existsSync(join(previews, name))) { out.previews.push(join(previews, name)); break; }
    }
  }
  return out;
}

export async function renderPdf(input, output, { keepEmoji = false, engine, previews = true, toPdf = markdownToPdf, qc = qcPdf } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  const baseDir = dirname(resolve(input));
  const source = readFileSync(input, "utf8");
  if (hasLoginUrl(source)) return { ok: false, error: "a link or image address in the file carries a login (a name or password before the @); remove it before making a PDF someone else will read" };
  const note = frontmatterNote(source);
  if (note) console.error(input + ": " + note);
  const { markdown, title } = prepare(source, { baseDir, keepEmoji });
  const stamp = process.pid + "-" + Date.now();
  const tmpMd = join(baseDir, "." + basename(input) + ".render-pdf-" + stamp + ".md");
  const outAbs = resolve(output);
  const tmpPdf = join(dirname(outAbs), "." + basename(outAbs) + ".tmp-" + stamp + ".pdf");
  mkdirSync(dirname(outAbs), { recursive: true });
  writeFileSync(tmpMd, markdown);
  try {
    const r = await toPdf(tmpMd, tmpPdf, { title, engine });
    if (!r.ok) return { ok: false, error: r.error, missing: r.missing };
    if (!existsSync(tmpPdf) || statSync(tmpPdf).size < 500) return { ok: false, error: "the renderer reported success but wrote no usable PDF" };
    const check = await qc(tmpPdf, { previews: previews ? mkdtempSync(join(tmpdir(), "render-pdf-pages-")) : null });
    if (check.error) return { ok: false, error: check.error + "; the existing output was left as it was" };
    if (check.skipped && existsSync(outAbs)) return { ok: false, error: "poppler is not installed, so the new PDF could not be checked; the existing output was left as it was. Install poppler, or write to a new file name" };
    renameSync(tmpPdf, outAbs);
    return { ok: true, path: outAbs, engine: r.engine, title: title || null, qc: check, ...(note ? { note } : {}) };
  } finally {
    rmSync(tmpMd, { force: true });
    rmSync(tmpPdf, { force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? (args.splice(i, 1), true) : false; };
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const keepEmoji = flag("--keep-emoji");
  const noPreviews = flag("--no-previews");
  const engine = opt("--engine");
  if (args.length !== 2) { console.error("usage: render-pdf.mjs <input.md> <output.pdf> [--engine typst|weasyprint|...] [--keep-emoji] [--no-previews]"); process.exit(2); }
  const r = await renderPdf(args[0], args[1], { keepEmoji, engine, previews: !noPreviews });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
  if (r.qc?.warnings?.length) process.exit(3);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
