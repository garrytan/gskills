#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { printPdf } from "../../../lib/browser.mjs";

export function stripFrontmatter(text) {
  const t = String(text).replace(/\r\n/g, "\n");
  const m = t.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return t;
  const lines = m[1].split("\n").filter((l) => l.trim());
  const yaml = lines.length > 0 && /^[A-Za-z_][\w-]*:(\s|$)/.test(lines[0]) && lines.every((l) => /^[A-Za-z_][\w-]*:(\s|$)/.test(l) || /^\s+\S/.test(l) || /^-\s/.test(l) || /^#/.test(l));
  return yaml ? t.slice(m[0].length) : t;
}

export function blocks(text) {
  const body = stripFrontmatter(text);
  const out = [];
  let buf = [];
  let fence = null;
  const flush = () => { if (buf.length) { out.push(buf.join("\n")); buf = []; } };
  for (const line of body.split("\n")) {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (f && !fence) { flush(); buf.push(line); fence = f[1]; continue; }
    if (f && fence && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) { buf.push(line); fence = null; flush(); continue; }
    if (fence) { buf.push(line); continue; }
    if (!line.trim()) { flush(); continue; }
    if (/^#{1,6}\s/.test(line)) { flush(); out.push(line.trim()); continue; }
    buf.push(line);
  }
  flush();
  return out;
}

export function tokens(s) {
  return String(s).match(/\s+|[\p{L}\p{N}_'’-]+|[^\s\p{L}\p{N}]/gu) || [];
}

export function similarity(a, b) {
  const words = (s) => new Set(tokens(s.toLowerCase()).filter((t) => /[\p{L}\p{N}]/u.test(t)));
  const wa = words(a), wb = words(b);
  if (!wa.size && !wb.size) return 1;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return (2 * common) / (wa.size + wb.size);
}

function bestPairs(a, b, weight) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const w = Array.from({ length: n }, (_, i) => Float64Array.from(b, (y) => weight(a[i], y)));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1], w[i][j] > 0 ? w[i][j] + dp[i + 1][j + 1] : 0);
  const pairs = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (w[i][j] > 0 && dp[i][j] === w[i][j] + dp[i + 1][j + 1]) { pairs.push([i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

export function align(oldBlocks, newBlocks, { threshold = 0.5 } = {}) {
  if (oldBlocks.length * newBlocks.length > 4e6) throw new Error("documents are too long to align (more than 2,000 paragraphs each)");
  const anchors = bestPairs(oldBlocks, newBlocks, (x, y) => (x === y ? 1 : 0));
  const rows = [];
  let i = 0, j = 0;
  const gap = (iEnd, jEnd) => {
    const olds = oldBlocks.slice(i, iEnd).map((t, k) => ({ t, k: i + k }));
    const news = newBlocks.slice(j, jEnd).map((t, k) => ({ t, k: j + k }));
    const pairs = bestPairs(olds, news, (x, y) => { const v = similarity(x.t, y.t); return v >= threshold ? v : 0; });
    let a = 0, b = 0;
    for (const [pa, pb] of [...pairs, [olds.length, news.length]]) {
      while (a < pa) { rows.push({ type: "deleted", old: olds[a].k }); a++; }
      while (b < pb) { rows.push({ type: "added", new: news[b].k }); b++; }
      if (pa < olds.length && pb < news.length) { rows.push({ type: "changed", old: olds[pa].k, new: news[pb].k }); a++; b++; }
    }
    i = iEnd; j = jEnd;
  };
  for (const [ai, aj] of anchors) { gap(ai, aj); rows.push({ type: "same", old: ai, new: aj }); i = ai + 1; j = aj + 1; }
  gap(oldBlocks.length, newBlocks.length);
  return rows;
}

export function coverage(rows, oldCount, newCount) {
  const seenOld = rows.filter((r) => r.old !== undefined).map((r) => r.old);
  const seenNew = rows.filter((r) => r.new !== undefined).map((r) => r.new);
  const exact = (seen, n) => seen.length === n && new Set(seen).size === n && seen.every((v, k) => v === k);
  return exact(seenOld, oldCount) && exact(seenNew, newCount);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function wordDiff(a, b) {
  const ta = tokens(a), tb = tokens(b);
  if (ta.length * tb.length > 1e6) return { left: "<del>" + esc(a) + "</del>", right: "<ins>" + esc(b) + "</ins>" };
  const pairs = bestPairs(ta, tb, (x, y) => (x === y ? 1 : 0));
  let left = "", right = "", i = 0, j = 0;
  for (const [pi, pj] of [...pairs, [ta.length, tb.length]]) {
    if (i < pi) left += "<del>" + esc(ta.slice(i, pi).join("")) + "</del>";
    if (j < pj) right += "<ins>" + esc(tb.slice(j, pj).join("")) + "</ins>";
    if (pi < ta.length) { left += esc(ta[pi]); right += esc(tb[pj]); }
    i = pi + 1; j = pj + 1;
  }
  return { left, right };
}

export function renderHtml(oldBlocks, newBlocks, rows, { oldLabel = "Before", newLabel = "After", title = "What changed" } = {}) {
  const counts = { same: 0, changed: 0, added: 0, deleted: 0 };
  const body = rows.map((r) => {
    counts[r.type]++;
    let l = "", rt = "";
    if (r.type === "changed") ({ left: l, right: rt } = wordDiff(oldBlocks[r.old], newBlocks[r.new]));
    else { l = r.old !== undefined ? esc(oldBlocks[r.old]) : ""; rt = r.new !== undefined ? esc(newBlocks[r.new]) : ""; }
    const n = (v) => (v === undefined ? "" : String(v + 1));
    return '<tr class="' + r.type + '"><td class="n">' + n(r.old) + '</td><td class="t">' + l + '</td><td class="n">' + n(r.new) + '</td><td class="t">' + rt + "</td></tr>";
  }).join("\n");
  const css = "body{font:15px/1.5 -apple-system,'Segoe UI',Helvetica,Arial,sans-serif;margin:0;color:#1d1d1f}header{padding:12px 16px;border-bottom:1px solid #ddd}h1{font-size:18px;margin:0 0 4px}.sum{color:#555}table{width:100%;border-collapse:collapse;table-layout:fixed}th{position:sticky;top:0;background:#f5f5f7;text-align:left;padding:6px 8px;border-bottom:1px solid #ccc}td{vertical-align:top;padding:6px 8px;border-bottom:1px solid #eee;white-space:pre-wrap;word-wrap:break-word}td.n{width:3em;color:#888;text-align:right;font-size:12px}tr.deleted td.t:nth-child(2),tr.changed td.t:nth-child(2){background:#fff1f0}tr.added td.t:nth-child(4),tr.changed td.t:nth-child(4){background:#effbef}del{background:#ffc9c4;text-decoration:line-through}ins{background:#b9f0bb;text-decoration:none}body.only-changes tr.same{display:none}label{font-size:13px}@page{size:A3 landscape;margin:12mm}@media print{th{position:static}label{display:none}}";
  return "<!doctype html>\n<html><head><meta charset=\"utf-8\"><title>" + esc(title) + "</title><style>" + css + "</style></head><body>\n<header><h1>" + esc(title) + '</h1><div class="sum">' + counts.changed + " changed, " + counts.added + " added, " + counts.deleted + " deleted, " + counts.same + ' unchanged paragraphs. <label><input type="checkbox" onchange="document.body.classList.toggle(\'only-changes\',this.checked)"> Show changes only</label></div></header>\n<table><thead><tr><th></th><th>' + esc(oldLabel) + "</th><th></th><th>" + esc(newLabel) + "</th></tr></thead><tbody>\n" + body + "\n</tbody></table></body></html>\n";
}

export async function buildDiff({ oldPath, newPath, out, oldLabel, newLabel, title, pdf = false, print = printPdf }) {
  for (const p of [oldPath, newPath]) if (!existsSync(p)) return { ok: false, error: "file not found: " + p };
  if (existsSync(out) && readdirSync(out).length) return { ok: false, error: out + " already has files; pass a new --out folder" };
  const ob = blocks(readFileSync(oldPath, "utf8")), nb = blocks(readFileSync(newPath, "utf8"));
  const rows = align(ob, nb);
  const covered = coverage(rows, ob.length, nb.length);
  if (!covered) return { ok: false, error: "alignment lost or repeated a paragraph; this is a bug, not a property of the documents" };
  mkdirSync(out, { recursive: true });
  const html = join(out, "diff.html");
  writeFileSync(html, renderHtml(ob, nb, rows, { oldLabel, newLabel, title }));
  const counts = rows.reduce((c, r) => ({ ...c, [r.type]: (c[r.type] || 0) + 1 }), {});
  const manifest = { old: { path: resolve(oldPath), label: oldLabel, paragraphs: ob.length }, new: { path: resolve(newPath), label: newLabel, paragraphs: nb.length }, rows: rows.length, counts, coverage: covered, files: { html } };
  if (pdf) {
    const tmp = join(out, "diff.tmp.pdf");
    const r = await print(html, tmp);
    if (r.ok && existsSync(tmp)) { renameSync(tmp, join(out, "diff.pdf")); manifest.files.pdf = join(out, "diff.pdf"); }
    else { rmSync(tmp, { force: true }); manifest.pdf_error = r.error || "the browser wrote no PDF"; }
  }
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
  return { ok: !manifest.pdf_error, ...manifest };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const oldPath = opt("--old"), newPath = opt("--new"), out = opt("--out");
  if (!oldPath || !newPath || !out) { console.error("usage: diff.mjs --old <file> --new <file> --out <dir> [--old-label text] [--new-label text] [--title text] [--pdf]"); process.exit(2); }
  const r = await buildDiff({ oldPath, newPath, out, oldLabel: opt("--old-label") || "Before", newLabel: opt("--new-label") || "After", title: opt("--title"), pdf: args.includes("--pdf") });
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
