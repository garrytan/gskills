#!/usr/bin/env node
import { execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKINGS = [/\bconfidential\b(?!\s+computing\b)/i, /\bdo not (?:distribute|forward|share|copy)\b/i, /\bnot for (?:distribution|circulation)\b/i, /\bprivileged\b(?!\s+access\b)/i, /\binternal use only\b/i, /\bunder (?:embargo|nda)\b/i, /\bembargoed\b/i, /\bdraft\b.{0,20}\bnot for\b/i];

function defaultRun(file, args) {
  return new Promise((done) => execFile(file, args, { maxBuffer: 256 * 1024 * 1024, timeout: 300000 }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr })));
}

export function parseInfo(text) {
  const info = {};
  for (const line of String(text).split("\n")) {
    const m = line.match(/^([A-Za-z ]+):\s+(.*)$/);
    if (m) info[m[1].trim().toLowerCase().replace(/\s+/g, "_")] = m[2].trim();
  }
  return { title: info.title || null, author: info.author || null, created: info.creationdate || null, pages: Number(info.pages) || 0, encrypted: /^yes/i.test(info.encrypted || "") };
}

export function markings(pages) {
  const found = [];
  pages.forEach((t, i) => {
    const lines = t.split("\n").map((l) => l.trim().replace(/\s{2,}/g, " ")).filter((l) => l && l.length <= 160);
    const edgeLines = lines.length <= 12 ? lines : [...lines.slice(0, 6), ...lines.slice(-6)];
    const head = edgeLines.join("\n");
    for (const re of MARKINGS) { const m = head.match(re); if (m && !found.some((f) => f.text.toLowerCase() === m[0].toLowerCase())) found.push({ page: i + 1, text: m[0] }); }
  });
  return found;
}

function tightenPerms(path, mode) {
  if (process.platform === "win32") return;
  try { chmodSync(path, mode); } catch {}
}

export async function extract(pdf, outDir, { maxPages = 400, images = true, run = defaultRun } = {}) {
  if (!existsSync(pdf)) return { ok: false, error: "file not found: " + pdf };
  const pdfAbs = resolve(pdf);
  const info = await run("pdfinfo", [pdfAbs]);
  if (info.code === "ENOENT") return { ok: false, error: "PDF CLI utilities (pdfinfo, pdftotext, pdfimages) are not installed" };
  if (info.code !== 0) return { ok: false, error: "pdfinfo could not read the file; is it a PDF? A password-protected PDF needs the password from the person who sent it" };
  const meta = parseInfo(info.stdout);
  if (meta.pages > maxPages) return { ok: false, meta, error: meta.pages + " pages is over the " + maxPages + "-page limit for one run; pass --max-pages to go higher" };
  const text = await run("pdftotext", ["-layout", "-enc", "UTF-8", pdfAbs, "-"]);
  if (text.code !== 0) return { ok: false, meta, error: "pdftotext could not read the text" };
  const rawPages = String(text.stdout).split("\f");
  const pages = meta.pages > 0
    ? rawPages.slice(0, meta.pages)
    : (rawPages.length > 1 && rawPages[rawPages.length - 1] === "" ? rawPages.slice(0, -1) : rawPages);
  const empty = pages.map((t, i) => (t.trim().length < 20 ? i + 1 : 0)).filter(Boolean);
  const out = resolve(outDir);
  const figDir = join(out, "figures");
  const textPath = join(out, "text.md");
  if (existsSync(out)) {
    const lst = lstatSync(out);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return { ok: false, meta, error: out + " is not a plain directory; pick an empty output folder" };
  }
  const outOwned = existsSync(join(out, ".pdf-ingest-out")) || existsSync(join(figDir, ".pdf-ingest"));
  if (existsSync(textPath) && !outOwned) return { ok: false, meta, error: textPath + " already exists and pdf-ingest did not make it, so nothing was written; pick an empty output folder" };
  if (existsSync(out) && !outOwned) {
    const unrelated = readdirSync(out).filter((f) => f !== "figures");
    if (unrelated.length) return { ok: false, meta, error: out + " already contains files pdf-ingest did not make (" + unrelated.slice(0, 3).join(", ") + "), so nothing was written; pick an empty output folder" };
  }
  const isOnlyOwnFigs = (dir) => !lstatSync(dir).isSymbolicLink() && statSync(dir).isDirectory() && readdirSync(dir).every((f) => f === ".pdf-ingest" || /^fig-\d+-\d+\.png$/.test(f));
  if (images && existsSync(figDir)) {
    if (!isOnlyOwnFigs(figDir)) {
      return { ok: false, meta, error: figDir + " already exists and contains files pdf-ingest did not make, so nothing was written and that folder was left alone; pick an empty output folder, or move that folder first" };
    }
  }
  mkdirSync(out, { recursive: true, mode: 0o700 });
  tightenPerms(out, 0o700);
  const writeAtomicPrivate = (dest, content) => {
    const tmp = dest + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8);
    try {
      writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
      tightenPerms(tmp, 0o600);
      renameSync(tmp, dest);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  };
  const markerPath = join(out, ".pdf-ingest-out");
  writeAtomicPrivate(markerPath, "made by pdf-ingest\n");
  writeAtomicPrivate(textPath, pages.map((t, i) => "<!-- page " + (i + 1) + " -->\n" + t.trimEnd()).join("\n\n") + "\n");
  let figures = [];
  const notes = [];
  if (images) {
    if (existsSync(figDir) && !existsSync(join(figDir, ".pdf-ingest")) && readdirSync(figDir).length) {
      const kept = figDir + ".before-" + Date.now();
      renameSync(figDir, kept);
      notes.push("a figures folder from an earlier version was moved to " + kept + "; delete it once you have checked it");
    }
    rmSync(figDir, { recursive: true, force: true });
    mkdirSync(figDir, { recursive: true, mode: 0o700 });
    tightenPerms(figDir, 0o700);
    const figMarker = join(figDir, ".pdf-ingest");
    writeFileSync(figMarker, "made by pdf-ingest; the next run into this folder replaces it\n", { mode: 0o600 });
    tightenPerms(figMarker, 0o600);
    const r = await run("pdfimages", ["-png", "-p", pdfAbs, join(out, "figures", "fig")]);
    if (r.code === 0) {
      figures = readdirSync(join(out, "figures")).filter((f) => f.endsWith(".png")).sort().map((f) => {
        const p = join(out, "figures", f);
        tightenPerms(p, 0o600);
        return p;
      });
    } else notes.push("pdfimages could not extract the figures" + (r.code === "ENOENT" ? " (it is not installed)" : "") + ", so pictures and scanned pages were not saved");
  }
  if (empty.length) {
    const how = figures.length ? "read them from the extracted figures or ask for a text version" : "no embedded raster figures were extracted (render pages with pdftoppm or ask for a text version)";
    notes.push(empty.length + " page(s) have little or no text (" + empty.slice(0, 10).join(", ") + (empty.length > 10 ? ", ..." : "") + "): they are scans or images; " + how);
  }
  const marks = markings(pages);
  if (marks.length) notes.push("the document carries restriction markings (" + marks.map((m) => '"' + m.text + '" on page ' + m.page).join("; ") + "): confirm whether each is a real restriction, record it on the page and follow it");
  return { ok: true, meta, pages: pages.length, words: pages.join(" ").split(/\s+/).filter(Boolean).length, out_dir: out, text: textPath, figures, markings: marks, scanned_pages: empty, notes };
}

async function main() {
  const argv = process.argv.slice(2);
  let maxPages = 400;
  let noImages = false;
  const pos = [];
  let literal = false;
  for (let i = 0; i < argv.length; i++) {
    if (literal) { pos.push(argv[i]); continue; }
    if (argv[i] === "--") { literal = true; continue; }
    if (argv[i] === "--max-pages") {
      maxPages = Number(argv[++i]);
      if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 10000) { console.error("--max-pages must be a positive whole number (1-10000)"); process.exit(2); }
    } else if (argv[i] === "--no-images") noImages = true;
    else if (argv[i].startsWith("--") || (argv[i].startsWith("-") && argv[i].length > 1 && !existsSync(argv[i]))) { console.error("unknown option: " + argv[i]); process.exit(2); }
    else pos.push(argv[i]);
  }
  if (pos.length !== 2) { console.error("usage: extract.mjs <file.pdf> <output folder> [--max-pages 400] [--no-images]"); process.exit(2); }
  const args = pos;
  const r = await extract(args[0], args[1], { maxPages, images: !noImages });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? (r.notes.length ? 3 : 0) : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
