#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKINGS = [/\bconfidential\b/i, /\bdo not (?:distribute|forward|share|copy)\b/i, /\bnot for (?:distribution|circulation)\b/i, /\bprivileged\b/i, /\binternal use only\b/i, /\bunder (?:embargo|nda)\b/i, /\bembargoed\b/i, /\bdraft\b.{0,20}\bnot for\b/i];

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
    const head = t.split("\n").slice(0, 6).join("\n") + "\n" + t.split("\n").slice(-6).join("\n");
    for (const re of MARKINGS) { const m = head.match(re); if (m && !found.some((f) => f.text.toLowerCase() === m[0].toLowerCase())) found.push({ page: i + 1, text: m[0] }); }
  });
  return found;
}

export async function extract(pdf, outDir, { maxPages = 400, images = true, run = defaultRun } = {}) {
  if (!existsSync(pdf)) return { ok: false, error: "file not found: " + pdf };
  const info = await run("pdfinfo", [pdf]);
  if (info.code === "ENOENT") return { ok: false, error: "poppler (pdfinfo, pdftotext, pdfimages) is not installed" };
  if (info.code !== 0) return { ok: false, error: "pdfinfo could not read the file; is it a PDF? A password-protected PDF needs the password from the person who sent it" };
  const meta = parseInfo(info.stdout);
  if (meta.pages > maxPages) return { ok: false, meta, error: meta.pages + " pages is over the " + maxPages + "-page limit for one run; pass --max-pages to go higher" };
  const text = await run("pdftotext", ["-layout", "-enc", "UTF-8", pdf, "-"]);
  if (text.code !== 0) return { ok: false, meta, error: "pdftotext could not read the text" };
  const pages = String(text.stdout).split("\f").slice(0, meta.pages || undefined);
  const empty = pages.map((t, i) => (t.trim().length < 20 ? i + 1 : 0)).filter(Boolean);
  const out = resolve(outDir);
  const figDir = join(out, "figures");
  if (images && existsSync(figDir) && !existsSync(join(figDir, ".pdf-ingest")) && !(statSync(figDir).isDirectory() && readdirSync(figDir).every((f) => /^fig-\d+-\d+\.png$/.test(f)))) return { ok: false, meta, error: figDir + " already exists and pdf-ingest did not make it, so nothing was written and that folder was left alone; pick an empty output folder, or move that folder first" };
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "text.md"), pages.map((t, i) => "<!-- page " + (i + 1) + " -->\n" + t.trimEnd()).join("\n\n") + "\n");
  let figures = [];
  const notes = [];
  if (images) {
    if (existsSync(figDir) && !existsSync(join(figDir, ".pdf-ingest")) && readdirSync(figDir).length) {
      const kept = figDir + ".before-" + Date.now();
      renameSync(figDir, kept);
      notes.push("a figures folder from an earlier version was moved to " + kept + "; delete it once you have checked it");
    }
    rmSync(figDir, { recursive: true, force: true });
    mkdirSync(figDir, { recursive: true });
    writeFileSync(join(figDir, ".pdf-ingest"), "made by pdf-ingest; the next run into this folder replaces it\n");
    const r = await run("pdfimages", ["-png", "-p", pdf, join(out, "figures", "fig")]);
    if (r.code === 0) figures = readdirSync(join(out, "figures")).filter((f) => f.endsWith(".png")).sort().map((f) => join(out, "figures", f));
    else notes.push("pdfimages could not extract the figures" + (r.code === "ENOENT" ? " (it is not installed; it comes with poppler)" : "") + ", so pictures and scanned pages were not saved");
  }
  if (empty.length) notes.push(empty.length + " page(s) have little or no text (" + empty.slice(0, 10).join(", ") + (empty.length > 10 ? ", ..." : "") + "): they are scans or images; read them from the figures or ask for a text version");
  const marks = markings(pages);
  if (marks.length) notes.push("the document carries restriction markings (" + marks.map((m) => '"' + m.text + '" on page ' + m.page).join("; ") + "): record them on the page and follow them");
  return { ok: true, meta, pages: pages.length, words: pages.join(" ").split(/\s+/).filter(Boolean).length, text: join(out, "text.md"), figures, markings: marks, scanned_pages: empty, notes };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
  const maxPages = Number(opt("--max-pages") || 400);
  const noImages = args.includes("--no-images") && args.splice(args.indexOf("--no-images"), 1);
  if (args.length !== 2 || !(maxPages > 0)) { console.error("usage: extract.mjs <file.pdf> <output folder> [--max-pages 400] [--no-images]"); process.exit(2); }
  const r = await extract(args[0], args[1], { maxPages, images: !noImages });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? (r.notes.length ? 3 : 0) : 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
