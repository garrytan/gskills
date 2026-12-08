#!/usr/bin/env node
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

function sanitizeSegment(seg) {
  let out = seg;
  for (const [k, v] of Object.entries(SYMBOLS)) out = out.split(k + "\ufe0f").join(v).split(k).join(v);
  out = out
    .replace(/ ?(?![\u00a9\u00ae\u2122\u2190-\u21ff\u25a0-\u25ff\u2139])(?:\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}]?|\p{Emoji_Modifier}|[\u{1F1E6}-\u{1F1FF}]|\u20e3)/gu, "")
    .replace(/[\ufe0f\u200d]/g, "");
  return out;
}

export function sanitize(text) {
  const lines = String(text).split("\n");
  let fence = null;
  const inlineCodeRe = new RegExp("(" + "`+" + ")([^`]*?)\\1|([^`]+)", "g");
  return lines.map((line) => {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (fm[1][0] === fence) fence = null;
      return line;
    }
    if (fence) return line;
    const hardBreak = /  $/.test(line);
    const out = line.replace(inlineCodeRe, (all, ticks, _code, plain) => (ticks ? all : sanitizeSegment(plain)));
    return hardBreak ? out.replace(/[ \t]+$/, "  ") : out.replace(/[ \t]+$/, "");
  }).join("\n");
}

const SENSITIVE_QUERY_KEYS = new Set([
  "accesstoken", "refreshtoken", "idtoken", "authtoken", "sessiontoken", "bearertoken", "apitoken",
  "token", "secret", "clientsecret", "apikey", "sig", "signature", "password", "passwd", "pwd",
  "xamzsignature", "xamzcredential", "xamzsecuritytoken",
  "xgoogsignature", "xgoogcredential", "xgoogsecuritytoken",
]);

function carriesQuerySecret(tail) {
  const idx = tail.search(/[?#]/);
  if (idx < 0) return false;
  for (const part of tail.slice(idx + 1).split(/[&?#]/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    let rawKey = part.slice(0, eq).trim();
    try { rawKey = decodeURIComponent(rawKey); } catch {}
    const key = rawKey.trim().toLowerCase().replace(/[_-]/g, "");
    const val = part.slice(eq + 1).trim();
    if (val && SENSITIVE_QUERY_KEYS.has(key)) return true;
  }
  return false;
}

export function hasLoginUrl(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/([^\s/?#()<>"'\]]+)([^\s()<>"'\]]*)/gi)) {
    const at = m[2].lastIndexOf("@");
    if (at > 0) {
      let user = m[2].slice(0, at);
      try { user = decodeURIComponent(user); } catch {}
      if (!/^(ssh|git|git\+ssh|sftp)$/i.test(m[1] || "") || !/^[\w.-]+$/.test(user)) return true;
    }
    if (m[3] && carriesQuerySecret(m[3])) return true;
  }
  return false;
}

const safeDecode = (p) => { try { return decodeURI(p); } catch { return p; } };

export function absolutizeImages(markdown, baseDir, { confine = false, blocked = null } = {}) {
  const rootReal = confine && existsSync(baseDir) ? realpathSync(baseDir) : resolve(baseDir);
  const resolveTarget = (path, { markdownWrap = true, angled = false } = {}) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) {
      if (confine && !/^data:/i.test(path)) {
        if (blocked) blocked.push("remote image not allowed in PDF render (save it locally in the document folder): " + path.split(/[?#]/)[0]);
      }
      return null;
    }
    const decoded = safeDecode(path);
    if (confine) {
      if (isAbsolute(decoded)) {
        if (blocked) blocked.push("absolute image path outside the document folder: " + path);
        return null;
      }
      const abs = resolve(rootReal, decoded);
      const rel = relative(rootReal, abs);
      if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
        if (blocked) blocked.push("image path escapes the document folder: " + path);
        return null;
      }
      const chosen = existsSync(abs) ? realpathSync(abs) : abs;
      if (chosen !== abs) {
        const realRel = relative(rootReal, chosen);
        if (realRel.startsWith("..") || isAbsolute(realRel) || realRel.split(sep).includes("..")) {
          if (blocked) blocked.push("image symlink escapes the document folder: " + path);
          return null;
        }
      }
      return markdownWrap && /[\s()<>]/.test(chosen) ? "<" + chosen + ">" : chosen;
    }
    if (isAbsolute(path) && !angled) return null;
    const abs = isAbsolute(path) ? path : resolve(baseDir, decoded);
    return markdownWrap && /[\s()<>]/.test(abs) ? "<" + abs + ">" : abs;
  };
  const rawLines = String(markdown).split("\n");
  const usedImgRefs = new Set();
  if (confine) {
    let f = null;
    for (const line of rawLines) {
      const fm = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fm) { f = !f ? fm[1][0] : fm[1][0] === f ? null : f; continue; }
      if (f) continue;
      const stripped = line.replace(/(`+)[^`]*?\1/g, "");
      for (const m of stripped.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]|!\[([^\]]+)\](?!\s*[(\[])/g)) {
        const label = (m[2] || m[1] || m[3] || "").trim().toLowerCase().replace(/\s+/g, " ");
        if (label) usedImgRefs.add(label);
      }
    }
  }
  let fence = null;
  const lineRe = new RegExp("(" + "`+" + ")([^`]*?)\\1|(!\\[[^\\]]*\\]\\(\\s*)(?:<([^>\\n]+)>|([^)\\s<>]+))(\\s*(?:(?:\"[^\"]*\"|'[^']*')\\s*)?\\))", "g");
  const htmlImgRe = /(<(?:img|embed|source|video)\b[^>]*?\b(?:src|poster)\s*=\s*)(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))|(<object\b[^>]*?\bdata\s*=\s*)(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))/gi;
  const rewriteHtmlTags = (text) => text.replace(/(`+)[^`]*?\1|(<(?:img|embed|object|source|video)\b[\s\S]*?>)/gi, (all, ticks, tag) => {
    if (ticks) return all;
    let t = tag.replace(htmlImgRe, (m, p1, d1, s1, u1, p2, d2, s2, u2) => {
      const prefix = p1 ?? p2;
      const quote = d1 !== undefined || d2 !== undefined ? '"' : (s1 !== undefined || s2 !== undefined ? "'" : "");
      const target = d1 ?? s1 ?? u1 ?? d2 ?? s2 ?? u2;
      const rewritten = resolveTarget(target, { markdownWrap: false });
      return rewritten ? prefix + quote + rewritten + quote : m;
    });
    t = t.replace(/(\bsrcset\s*=\s*)(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))/gi, (m, prefix, d, s, u) => {
      const quote = d !== undefined ? '"' : (s !== undefined ? "'" : "");
      const val = d ?? s ?? u;
      const parts = val.split(",").map((cand) => {
        const trimmed = cand.trim();
        if (!trimmed) return cand;
        const mUrl = /^(\S+)([\s\S]*)$/.exec(trimmed);
        if (!mUrl) return cand;
        const rewritten = resolveTarget(mUrl[1], { markdownWrap: false });
        return rewritten ? rewritten + mUrl[2] : cand;
      });
      return prefix + quote + parts.join(", ") + quote;
    });
    return t;
  });
  let pendingRefLabel = null;
  const outLines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      pendingRefLabel = null;
      if (!fence) fence = fm[1][0];
      else if (fm[1][0] === fence) fence = null;
      outLines.push(line);
      continue;
    }
    if (fence) { outLines.push(line); continue; }
    if (confine && pendingRefLabel) {
      const cont = /^(\s*)(?:<([^>\n]+)>|([^\s<>]+))(.*)$/.exec(line);
      const label = pendingRefLabel;
      pendingRefLabel = null;
      if (cont && usedImgRefs.has(label)) {
        const target = cont[2] ?? cont[3];
        const rewritten = resolveTarget(target, { markdownWrap: true, angled: Boolean(cont[2]) });
        if (rewritten) { outLines.push(cont[1] + rewritten + cont[4]); continue; }
      }
    }
    if (confine) {
      const bareRef = /^\s{0,3}\[([^\]]+)\]:\s*$/.exec(line);
      if (bareRef) {
        pendingRefLabel = bareRef[1].trim().toLowerCase().replace(/\s+/g, " ");
        outLines.push(line);
        continue;
      }
      const refDef = /^(\s{0,3}\[([^\]]+)\]:\s*)(?:<([^>\n]+)>|([^\s<>]+))(.*)$/.exec(line);
      if (refDef) {
        const label = refDef[2].trim().toLowerCase().replace(/\s+/g, " ");
        if (usedImgRefs.has(label)) {
          const target = refDef[3] ?? refDef[4];
          const rewritten = resolveTarget(target, { markdownWrap: true, angled: Boolean(refDef[3]) });
          if (rewritten) { outLines.push(refDef[1] + rewritten + refDef[5]); continue; }
        }
      }
    }
    outLines.push(line.replace(lineRe, (all, ticks, _code, open, angled, bare, close) => {
      if (ticks) return all;
      const rewritten = resolveTarget(angled ?? bare, { markdownWrap: true, angled: Boolean(angled) });
      return rewritten ? open + rewritten + close : all;
    }));
  }
  if (!confine) return outLines.join("\n");
  // Process HTML image tags across non-fenced chunks so multi-line <img>/<source> tags are covered
  const segments = [];
  let buf = [];
  let f2 = null;
  const flush = () => { if (buf.length) { segments.push(rewriteHtmlTags(buf.join("\n"))); buf = []; } };
  for (const line of outLines) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      if (!f2) { flush(); f2 = fm[1][0]; segments.push(line); }
      else if (fm[1][0] === f2) { f2 = null; segments.push(line); }
      else segments.push(line);
      continue;
    }
    if (f2) segments.push(line);
    else buf.push(line);
  }
  flush();
  return segments.join("\n");
}

export function prepare(source, { baseDir = ".", keepEmoji = false, confine = false } = {}) {
  const { meta, body } = splitFrontmatter(source);
  const blocked = [];
  let text = absolutizeImages(body, baseDir, { confine, blocked });
  if (!keepEmoji) text = sanitize(text);
  const hasTitle = /^\s*#\s+\S/.test(text.replace(/^\s*(<!--[\s\S]*?-->\s*)*/, ""));
  return { markdown: text, title: hasTitle ? undefined : meta.title || undefined, blocked };
}

function extractCodeLines(markdown) {
  const lines = new Set();
  let fence = null;
  for (const line of String(markdown || "").split("\n")) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) { fence = !fence ? fm[1][0] : fm[1][0] === fence ? null : fence; continue; }
    if (fence && line.trim()) lines.add(line.trim());
  }
  return lines;
}

export function qcText(pages, { codeLines } = {}) {
  const warnings = [];
  pages.forEach((t, i) => {
    const n = i + 1;
    if (!t.trim()) warnings.push("page " + n + " has no text (blank, or only images)");
    if (/\uFFFD|\u25A1/.test(t)) warnings.push("page " + n + " has missing-glyph boxes or replacement characters");
    if (/^\s*\|.*\|\s*$/m.test(t) && /^\s*\|?\s*:?-{3,}/m.test(t)) warnings.push("page " + n + " shows a table as raw text");
    const nonCode = codeLines?.size ? t.split("\n").filter((l) => !codeLines.has(l.trim())).join("\n") : t;
    if (/\*\*\S|\]\(\S+\)|^#{1,6}\s/m.test(nonCode)) warnings.push("page " + n + " shows raw Markdown (** or ](link) or #)");
    if (n === 1 && /^(title|tags|type|status|date|slug):\s/m.test(nonCode)) warnings.push("page 1 shows frontmatter fields as text");
  });
  return warnings;
}

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export async function qcPdf(pdf, { previews, maxPreviews = 6, codeLines, run = defaultRun } = {}) {
  const info = await run("pdfinfo", [pdf]);
  if (info.code === "ENOENT") return { skipped: "PDF inspection utilities (pdfinfo, pdftotext, pdftoppm) are not installed, so the pages were not checked; open the PDF and look at it" };
  if (info.code !== 0) return { error: "pdfinfo could not read the PDF" };
  const pages = Number(String(info.stdout).match(/^Pages:\s+(\d+)/m)?.[1] || 0);
  const text = await run("pdftotext", ["-layout", pdf, "-"]);
  if (text.code !== 0) return { error: "pdftotext could not read the PDF, so its text was not checked" };
  const pageTexts = String(text.stdout).split("\f").slice(0, pages);
  const out = { pages, warnings: qcText(pageTexts, { codeLines }), previews: [] };
  if (previews) {
    mkdirSync(previews, { recursive: true });
    const last = Math.min(pages, maxPreviews);
    const r = await run("pdftoppm", ["-png", "-r", "60", "-f", "1", "-l", String(last), pdf, join(previews, "page")]);
    if (r.code === "ENOENT") {
      out.skipped = "pdftoppm is not installed, so page preview PNGs could not be generated; open the PDF and inspect it directly";
      return out;
    }
    if (r.code !== 0) return { error: "pdftoppm could not draw the page previews, so the pages were not checked" };
    for (let i = 1; i <= last; i++) {
      const pad = String(i).padStart(String(pages).length, "0");
      for (const name of ["page-" + pad + ".png", "page-" + i + ".png"]) if (existsSync(join(previews, name))) { out.previews.push(join(previews, name)); break; }
    }
    if (pages > last) {
      out.previews_omitted = pages - last;
      out.warnings.push("page previews capped at first " + last + " of " + pages + " pages (pass --max-previews " + pages + " to preview all pages)");
    }
  }
  return out;
}

export async function renderPdf(input, output, { keepEmoji = false, engine, previews = true, maxPreviews = 6, overwrite = true, toPdf = markdownToPdf, qc = qcPdf } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  const srcAbs = resolve(input);
  if (!statSync(srcAbs).isFile()) return { ok: false, error: "input is not a regular file: " + input };
  const outAbs = resolve(output);
  if (srcAbs === outAbs) return { ok: false, error: "input and output paths must be different" };
  if (!/\.pdf$/i.test(extname(outAbs))) return { ok: false, error: "the output file name must end in .pdf" };
  if (existsSync(outAbs) && !overwrite) return { ok: false, error: outAbs + " already exists; pass --overwrite to replace it (the existing output was left as it was)" };
  const baseDir = dirname(srcAbs);
  const source = readFileSync(srcAbs, "utf8");
  if (hasLoginUrl(source)) return { ok: false, error: "a link or image address in the file carries a login or secret token; remove it before making a PDF someone else will read" };
  const note = frontmatterNote(source);
  if (note) console.error(input + ": " + note);
  const { markdown, title, blocked } = prepare(source, { baseDir, keepEmoji, confine: true });
  if (blocked.length) return { ok: false, error: "blocked external or out-of-folder image reference(s): " + blocked.join("; ") };
  const codeLines = extractCodeLines(markdown);
  const stamp = process.pid + "-" + Date.now() + "-" + randomBytes(4).toString("hex");
  const stageDir = mkdtempSync(join(tmpdir(), "render-pdf-md-"));
  const tmpMd = join(stageDir, basename(srcAbs));
  const tmpPdf = join(dirname(outAbs), "." + basename(outAbs) + ".tmp-" + stamp + ".pdf");
  mkdirSync(dirname(outAbs), { recursive: true });
  writeFileSync(tmpMd, markdown);
  let previewsDir = null;
  let keepPreviews = false;
  try {
    const r = await toPdf(tmpMd, tmpPdf, { title, engine });
    if (!r.ok) return { ok: false, error: r.error, missing: r.missing };
    if (!existsSync(tmpPdf) || statSync(tmpPdf).size < 500) return { ok: false, error: "the renderer reported success but wrote no usable PDF" };
    previewsDir = previews ? mkdtempSync(join(tmpdir(), "render-pdf-pages-")) : null;
    const check = await qc(tmpPdf, { previews: previewsDir, maxPreviews, codeLines });
    if (check.error) return { ok: false, error: check.error + "; the existing output was left as it was" };
    if (check.skipped && existsSync(outAbs)) return { ok: false, error: "PDF inspection utilities are not installed, so the new PDF could not be checked; the existing output was left as it was. Install them, or write to a new file name" };
    if (overwrite) {
      renameSync(tmpPdf, outAbs);
    } else {
      try {
        linkSync(tmpPdf, outAbs);
        unlinkSync(tmpPdf);
      } catch (e) {
        if (e && e.code === "EEXIST") return { ok: false, error: outAbs + " already exists; pass --overwrite to replace it (the existing output was left as it was)" };
        if (e && (e.code === "EXDEV" || e.code === "EPERM" || e.code === "ENOSYS")) {
          try { copyFileSync(tmpPdf, outAbs, constants.COPYFILE_EXCL); } catch (ce) {
            if (ce && ce.code === "EEXIST") return { ok: false, error: outAbs + " already exists; pass --overwrite to replace it (the existing output was left as it was)" };
            throw ce;
          }
          unlinkSync(tmpPdf);
        } else {
          throw e;
        }
      }
    }
    keepPreviews = Boolean(previewsDir && check.previews?.length);
    return { ok: true, path: outAbs, engine: r.engine, title: title || null, qc: check, ...(note ? { note } : {}) };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(tmpPdf, { force: true });
    if (previewsDir && !keepPreviews) rmSync(previewsDir, { recursive: true, force: true });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let keepEmoji = false, noPreviews = false, overwrite = false, engine, maxPreviews = 6;
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--keep-emoji") keepEmoji = true;
    else if (argv[i] === "--no-previews") noPreviews = true;
    else if (argv[i] === "--overwrite") overwrite = true;
    else if (argv[i] === "--engine") { engine = argv[++i]; if (!engine || engine.startsWith("--")) { console.error("missing value for --engine"); process.exit(2); } }
    else if (argv[i] === "--max-previews") {
      maxPreviews = Number(argv[++i]);
      if (!Number.isInteger(maxPreviews) || maxPreviews < 1 || maxPreviews > 200) { console.error("--max-previews must be a positive whole number (1-200)"); process.exit(2); }
    } else if (argv[i].startsWith("--") || (argv[i].startsWith("-") && argv[i].length > 1 && !existsSync(argv[i]))) { console.error("unknown flag: " + argv[i]); process.exit(2); }
    else pos.push(argv[i]);
  }
  if (pos.length !== 2) { console.error("usage: render-pdf.mjs <input.md> <output.pdf> [--engine typst|weasyprint|...] [--keep-emoji] [--no-previews] [--max-previews 6] [--overwrite]"); process.exit(2); }
  const r = await renderPdf(pos[0], pos[1], { keepEmoji, engine, previews: !noPreviews, maxPreviews, overwrite });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
  if (r.qc?.warnings?.length || r.qc?.skipped) process.exit(3);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
