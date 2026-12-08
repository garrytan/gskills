#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
let _printPdf;
async function getPrintPdf() {
  if (!_printPdf) {
    const mod = await import("../../../lib/browser.mjs");
    _printPdf = mod.printPdf;
  }
  return _printPdf;
}

export function stripFrontmatter(text) {
  const t = String(text).replace(/\r\n/g, "\n");
  const m = t.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!m) return t;
  const lines = m[1].split("\n").filter((l) => l.trim());
  const firstNonComment = lines.find((l) => !/^\s*#/.test(l));
  const yaml = Boolean(firstNonComment) && /^[A-Za-z_][\w-]*:(\s|$)/.test(firstNonComment) && lines.every((l) => /^[A-Za-z_][\w-]*:(\s|$)/.test(l) || /^\s+\S/.test(l) || /^-\s/.test(l) || /^\s*#/.test(l));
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
    // Keep top-level list items and table rows as individual blocks so long tight lists/tables stay word-diffed.
    if (/^(?:[-*+]\s|\d+\.\s)/.test(line)) { flush(); buf.push(line); continue; }
    if (/^\|/.test(line)) { flush(); out.push(line); continue; }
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

const MAX_ALIGN_CELLS = 4e6;

function bestPairs(a, b, weight) {
  const n = a.length, m = b.length;
  if (n * m > MAX_ALIGN_CELLS) {
    throw new Error("document is too large for full block alignment (" + n + " x " + m + " blocks; limit " + MAX_ALIGN_CELLS + "); split the documents into smaller sections");
  }
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const w = Array.from({ length: n }, (_, i) => Float64Array.from(b, (y) => weight(a[i], y)));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1], w[i][j] > 0 ? w[i][j] + dp[i + 1][j + 1] : 0);
  const pairs = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (w[i][j] > 0 && Math.abs(dp[i][j] - (w[i][j] + dp[i + 1][j + 1])) < 1e-6) { pairs.push([i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return pairs;
}

function exactAnchors(oldBlocks, newBlocks) {
  const n = oldBlocks.length, m = newBlocks.length;
  let pre = 0;
  while (pre < n && pre < m && oldBlocks[pre] === newBlocks[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && oldBlocks[n - 1 - suf] === newBlocks[m - 1 - suf]) suf++;
  const pairs = [];
  for (let i = 0; i < pre; i++) pairs.push([i, i]);
  const midOld = oldBlocks.slice(pre, n - suf);
  const midNew = newBlocks.slice(pre, m - suf);
  if (midOld.length && midNew.length) {
    if (midOld.length * midNew.length <= MAX_ALIGN_CELLS) {
      for (const [mi, mj] of bestPairs(midOld, midNew, (x, y) => (x === y ? 1 : 0))) pairs.push([pre + mi, pre + mj]);
    } else {
      // Patience-style unique-line anchors keep O(n log n) memory on large tables/lists with few edits.
      const cntO = new Map(), cntN = new Map(), posN = new Map();
      midOld.forEach((s) => cntO.set(s, (cntO.get(s) || 0) + 1));
      midNew.forEach((s, j) => { cntN.set(s, (cntN.get(s) || 0) + 1); posN.set(s, j); });
      const unique = [];
      midOld.forEach((s, i) => { if (cntO.get(s) === 1 && cntN.get(s) === 1) unique.push([i, posN.get(s)]); });
      const tails = [], tailIdx = [], prev = new Array(unique.length).fill(-1);
      for (let k = 0; k < unique.length; k++) {
        const y = unique[k][1];
        let lo = 0, hi = tails.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < y) lo = mid + 1; else hi = mid; }
        tails[lo] = y;
        tailIdx[lo] = k;
        if (lo > 0) prev[k] = tailIdx[lo - 1];
      }
      const lis = [];
      for (let cur = tailIdx.length ? tailIdx[tailIdx.length - 1] : -1; cur >= 0; cur = prev[cur]) lis.push(unique[cur]);
      lis.reverse();
      for (const [mi, mj] of lis) pairs.push([pre + mi, pre + mj]);
    }
  }
  for (let k = suf - 1; k >= 0; k--) pairs.push([n - 1 - k, m - 1 - k]);
  return pairs;
}

export function align(oldBlocks, newBlocks, { threshold = 0.45 } = {}) {
  const rows = [];
  const emit = (oi, oj, ni, nj) => {
    if (oi === oj && ni === nj) return;
    if (oi === oj) { for (let b = ni; b < nj; b++) rows.push({ type: "added", new: b }); return; }
    if (ni === nj) { for (let a = oi; a < oj; a++) rows.push({ type: "deleted", old: a }); return; }
    const pairs = bestPairs(oldBlocks.slice(oi, oj), newBlocks.slice(ni, nj), (x, y) => { const s = similarity(x, y); return s >= threshold ? s : 0; });
    let a = oi, b = ni;
    for (const [pi, pj] of [...pairs, [oj - oi, nj - ni]]) {
      while (a < oi + pi) rows.push({ type: "deleted", old: a++ });
      while (b < ni + pj) rows.push({ type: "added", new: b++ });
      if (pi < oj - oi) { rows.push({ type: "changed", old: a++, new: b++ }); }
    }
  };
  let a = 0, b = 0;
  for (const [ei, ej] of exactAnchors(oldBlocks, newBlocks)) {
    emit(a, ei, b, ej);
    rows.push({ type: "same", old: ei, new: ej });
    a = ei + 1; b = ej + 1;
  }
  emit(a, oldBlocks.length, b, newBlocks.length);
  return rows;
}

export function coverage(rows, oldCount, newCount) {
  const seenO = new Set(), seenN = new Set();
  for (const r of rows) {
    if (r.old !== undefined) { if (seenO.has(r.old)) return false; seenO.add(r.old); }
    if (r.new !== undefined) { if (seenN.has(r.new)) return false; seenN.add(r.new); }
  }
  return seenO.size === oldCount && seenN.size === newCount;
}

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

export function wordDiff(a, b) {
  const ta = tokens(a), tb = tokens(b);
  if (ta.length * tb.length > 1e6) return { left: "<del>" + esc(a) + "</del>", right: "<ins>" + esc(b) + "</ins>" };
  const n = ta.length, m = tb.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = ta[i] === tb[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
  let i = 0, j = 0, left = "", right = "";
  const wrap = (tag, s) => (s.trim() ? "<" + tag + ">" + esc(s) + "</" + tag + ">" : esc(s));
  while (i < n || j < m) {
    if (i < n && j < m && ta[i] === tb[j]) { left += esc(ta[i]); right += esc(tb[j]); i++; j++; }
    else {
      let del = "", ins = "";
      while (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1]) && !(j < m && ta[i] === tb[j])) del += ta[i++];
      while (j < m && (i === n || dp[i][j + 1] > dp[i + 1][j]) && !(i < n && ta[i] === tb[j])) ins += tb[j++];
      if (del) left += wrap("del", del);
      if (ins) right += wrap("ins", ins);
    }
  }
  return { left, right };
}

export function renderHtml(oldBlocks, newBlocks, rows, { oldLabel = "Before", newLabel = "After", title = "Document redline" } = {}) {
  const counts = rows.reduce((c, r) => ({ ...c, [r.type]: (c[r.type] || 0) + 1 }), {});
  const summary = (counts.changed || 0) + " changed, " + (counts.added || 0) + " added, " + (counts.deleted || 0) + " deleted, " + (counts.same || 0) + " unchanged";
  const body = rows.map((r) => {
    if (r.type === "same") { const t = esc(oldBlocks[r.old]); return '<tr class="same"><td>' + t + "</td><td>" + t + "</td></tr>"; }
    if (r.type === "deleted") return '<tr class="del"><td><del>' + esc(oldBlocks[r.old]) + '</del></td><td class="empty"></td></tr>';
    if (r.type === "added") return '<tr class="add"><td class="empty"></td><td><ins>' + esc(newBlocks[r.new]) + "</ins></td></tr>";
    const d = wordDiff(oldBlocks[r.old], newBlocks[r.new]);
    return '<tr class="chg"><td>' + d.left + "</td><td>" + d.right + "</td></tr>";
  }).join("\n");
  return "<!doctype html><meta charset=utf-8><title>" + esc(title) + "</title><style>" +
    "@page{size:A3 landscape;margin:14mm}body{font:11pt/1.5 Georgia,serif;color:#1a1a1a;margin:0;padding:18px}" +
    "h1{font:600 15pt/1.3 system-ui,sans-serif;margin:0 0 4px}.meta{color:#555;font:10pt system-ui,sans-serif;margin:0 0 14px}" +
    "table{width:100%;border-collapse:collapse;table-layout:fixed}th{text-align:left;font:600 10pt system-ui,sans-serif;padding:8px 10px;border-bottom:2px solid #222;background:#f5f5f5}" +
    "td{vertical-align:top;padding:8px 10px;border-bottom:1px solid #e4e4e4;white-space:pre-wrap;overflow-wrap:anywhere}" +
    "td:first-child{border-right:1px solid #ddd}tr.same td{color:#444}tr.del td:first-child{background:#fff5f5}tr.add td:last-child{background:#f2fbf4}" +
    "td.empty{background:#fafafa}del{background:#ffd6d6;color:#7a1111;text-decoration:line-through}ins{background:#ccf2d5;color:#0e5a24;text-decoration:none}" +
    ".toggle{font:10pt system-ui,sans-serif;margin-left:14px;cursor:pointer}body.only-changes tr.same{display:none}@media print{.toggle{display:none}}" +
    "</style><h1>" + esc(title) + '</h1><p class="meta">' + esc(summary) + '<label class="toggle"><input type="checkbox" onchange="document.body.classList.toggle(\'only-changes\',this.checked)"> Show changes only</label></p><table><thead><tr><th>' + esc(oldLabel) + "</th><th>" + esc(newLabel) + "</th></tr></thead><tbody>\n" + body + "\n</tbody></table>";
}

export async function buildDiff({ oldPath, newPath, out, oldLabel, newLabel, title, pdf = false, pdfOnly = false, noSandbox = false, print = null }) {
  if (pdfOnly) {
    const html = join(out, "diff.html");
    const manifestPath = join(out, "manifest.json");
    if (!existsSync(html) || !existsSync(manifestPath)) return { ok: false, error: "--pdf-only requires an existing diff.html and manifest.json in " + out };
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    delete manifest.pdf_error;
    const tmp = join(out, "diff.tmp.pdf");
    const doPrint = print ?? (await getPrintPdf());
    const r = await doPrint(html, tmp, { noSandbox });
    if (r.ok && existsSync(tmp)) {
      renameSync(tmp, join(out, "diff.pdf"));
      try { chmodSync(join(out, "diff.pdf"), 0o600); } catch {}
      manifest.files.pdf = join(out, "diff.pdf");
    } else {
      rmSync(tmp, { force: true });
      if (manifest.files?.pdf) { delete manifest.files.pdf; manifest.pdf_stale = true; }
      manifest.pdf_error = r.error || "the browser wrote no PDF";
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
    return { ok: !manifest.pdf_error, ...manifest };
  }
  for (const p of [oldPath, newPath]) if (!existsSync(p)) return { ok: false, error: "file not found: " + p };
  if (existsSync(out) && readdirSync(out).length) return { ok: false, error: out + " already has files; pass a new --out folder (or --pdf-only to retry PDF generation)" };
  const ob = blocks(readFileSync(oldPath, "utf8")), nb = blocks(readFileSync(newPath, "utf8"));
  const rows = align(ob, nb);
  const covered = coverage(rows, ob.length, nb.length);
  if (!covered) return { ok: false, error: "alignment lost or repeated a paragraph; this is a bug, not a property of the documents" };
  mkdirSync(out, { recursive: true, mode: 0o700 });
  try { chmodSync(out, 0o700); } catch {}
  const html = join(out, "diff.html");
  writeFileSync(html, renderHtml(ob, nb, rows, { oldLabel, newLabel, title }), { mode: 0o600 });
  const counts = rows.reduce((c, r) => ({ ...c, [r.type]: (c[r.type] || 0) + 1 }), {});
  const manifest = { old: { path: resolve(oldPath), label: oldLabel, paragraphs: ob.length }, new: { path: resolve(newPath), label: newLabel, paragraphs: nb.length }, rows: rows.length, counts, coverage: covered, files: { html } };
  if (pdf) {
    const tmp = join(out, "diff.tmp.pdf");
    const doPrint = print ?? (await getPrintPdf());
    const r = await doPrint(html, tmp, { noSandbox });
    if (r.ok && existsSync(tmp)) {
      renameSync(tmp, join(out, "diff.pdf"));
      try { chmodSync(join(out, "diff.pdf"), 0o600); } catch {}
      manifest.files.pdf = join(out, "diff.pdf");
    } else {
      rmSync(tmp, { force: true });
      if (manifest.files?.pdf) { delete manifest.files.pdf; manifest.pdf_stale = true; }
      manifest.pdf_error = r.error || "the browser wrote no PDF";
    }
  }
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { ok: !manifest.pdf_error, ...manifest };
}

export function parseArgs(argv) {
  const o = { oldLabel: "Before", newLabel: "After", pdf: false, pdfOnly: false, noSandbox: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(a + " needs a value"); return argv[++i]; };
    if (a === "--old") o.oldPath = next();
    else if (a === "--new") o.newPath = next();
    else if (a === "--out") o.out = next();
    else if (a === "--old-label") o.oldLabel = next();
    else if (a === "--new-label") o.newLabel = next();
    else if (a === "--title") o.title = next();
    else if (a === "--pdf") o.pdf = true;
    else if (a === "--pdf-only") { o.pdf = true; o.pdfOnly = true; }
    else if (a === "--no-sandbox") o.noSandbox = true;
    else throw new Error("unknown option " + a);
  }
  if (!o.out) throw new Error("--out is required");
  if (!o.pdfOnly && (!o.oldPath || !o.newPath)) throw new Error("--old and --new are required");
  return o;
}

const USAGE = "usage: diff.mjs --old <file> --new <file> --out <dir> [--old-label text] [--new-label text] [--title text] [--pdf] [--pdf-only] [--no-sandbox]";

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) { console.log(USAGE); process.exit(0); }
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message + "\n" + USAGE); process.exit(2); }
  const r = await buildDiff(o);
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main();
