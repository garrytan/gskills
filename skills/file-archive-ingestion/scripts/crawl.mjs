#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const KINDS = {
  text: [".txt", ".md", ".markdown", ".rtf", ".org", ".tex", ".enex", ".epub"],
  data: [".json", ".csv", ".tsv", ".xml", ".yaml", ".yml"],
  web: [".html", ".htm"],
  pdf: [".pdf"],
  office: [".doc", ".docx", ".odt", ".pages", ".ppt", ".pptx", ".odp", ".key"],
  spreadsheet: [".xls", ".xlsx", ".ods", ".numbers"],
  email: [".pst", ".mbox", ".eml", ".msg"],
  chat: [".chat"],
  image: [".jpg", ".jpeg", ".png", ".gif", ".heic", ".webp", ".tif", ".tiff", ".bmp"],
  media: [".mp3", ".m4a", ".wav", ".aac", ".flac", ".mp4", ".mov", ".avi", ".mkv"],
  code: [".js", ".mjs", ".ts", ".py", ".rb", ".go", ".rs", ".java", ".c", ".cpp", ".h", ".sh", ".php", ".css"],
  archive: [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar"],
};
const SYSTEM = new Set([".ds_store", "thumbs.db", "desktop.ini", ".localized"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".trash", ".Trash", "__MACOSX", ".cache"]);
const PERSONAL = /(?:^|[\s_/-])(?:journal|diary|letters?|reflections?|essays?|memoir)(?:[\s._/-]|$)|(?:^|[\s_/])notes?(?:[\s._/]|$)/i;
const CHAT_EXPORT = /(?:^|[_-])(messages?|chat|conversations?|dm|slack|whatsapp|telegram|imessage|signal)(?:[_.-]|$)/i;
const PROFESSIONAL = /\b(?:deck|pitch|contract|legal|plan|proposal|thesis|paper|resume|cv)\b/i;
const VALID_STATUS = new Set(["pending", "extracted", "classified", "written", "skip", "error", "unpack_needed"]);
const DONE_STATUS = new Set(["extracted", "classified", "written"]);

const toPosix = (p) => (sep === "/" ? String(p) : String(p).split(sep).join("/"));
const EXT = new Map(Object.entries(KINDS).flatMap(([k, exts]) => exts.map((e) => [e, k])));

export function classify(name) {
  const lower = name.toLowerCase();
  if (SYSTEM.has(lower) || lower.startsWith("._")) return { kind: "system", tier: 4 };
  const ext = extname(lower);
  const kind = EXT.get(ext) || "other";
  if (kind === "email" || kind === "chat") return { kind, tier: 1 };
  if (kind === "data" && CHAT_EXPORT.test(lower)) return { kind: "chat", tier: 1 };
  if (PERSONAL.test(lower) && (kind === "text" || kind === "pdf" || kind === "office" || kind === "web")) return { kind, tier: 1 };
  if (kind === "pdf" || kind === "office" || kind === "text" || kind === "web") return { kind, tier: 2 };
  if (PROFESSIONAL.test(lower) && kind !== "media" && kind !== "code") return { kind, tier: 2 };
  if (kind === "spreadsheet" || kind === "data" || kind === "image" || kind === "archive") return { kind, tier: 3 };
  return { kind, tier: 4 };
}

function sha256(file) {
  return new Promise((done, fail) => {
    const h = createHash("sha256");
    const s = createReadStream(file);
    s.on("data", (c) => h.update(c));
    s.on("end", () => done(h.digest("hex")));
    s.on("error", fail);
  });
}

const within = (child, parent) => child === parent || child.startsWith(parent === sep ? sep : parent + sep);

function normExclude(p) {
  return String(p).split(sep).join("/").replace(/^\/+|\/+$/g, "");
}

export async function crawl(root, { maxDepth = 10, maxHashBytes = 50 * 1024 * 1024, excludeDir, excludes = [] } = {}) {
  const base = realpathSync(resolve(root));
  const excl = excludeDir ? resolve(excludeDir) : null;
  const relExcludes = excludes.map(normExclude).filter(Boolean);
  const isRelExcluded = (rel) => relExcludes.some((ex) => rel === ex || rel.startsWith(ex + "/"));
  const files = [], skipped = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (e) {
      if (depth === 0) throw new Error("could not list archive root " + base + ": " + (e.code || e.message));
      skipped.push({ path: toPosix(relative(base, dir)) || ".", reason: "unreadable" });
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      const rel = toPosix(relative(base, full));
      if (excl && within(full, excl)) continue;
      if (isRelExcluded(rel)) { skipped.push({ path: rel, reason: "excluded" }); continue; }
      if (e.isSymbolicLink()) { skipped.push({ path: rel, reason: "symlink" }); continue; }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth >= maxDepth) { skipped.push({ path: rel, reason: "max-depth" }); continue; }
        walk(full, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = lstatSync(full); } catch { skipped.push({ path: rel, reason: "unreadable" }); continue; }
      const { kind, tier } = classify(e.name);
      const status = kind === "archive" ? "unpack_needed" : tier === 4 ? "skip" : "pending";
      files.push({ path: rel, _full: full, name: e.name, kind, tier, size: st.size, modified: st.mtime.toISOString(), status });
    }
  };
  walk(base, 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const seen = new Map();
  for (const f of files) {
    const nativePath = f._full;
    delete f._full;
    if (f.status === "skip" || f.size === 0 || f.size > maxHashBytes) continue;
    try {
      const h = await sha256(nativePath);
      f.sha256 = h;
      if (seen.has(h)) { f.duplicate_of = seen.get(h); f.status = "skip"; }
      else seen.set(h, f.path);
    } catch {
      f.status = "error";
      f.error = "unreadable";
    }
  }
  return { files, skipped };
}

export function merge(previous, current) {
  if (!previous?.files) return current.files;
  const old = new Map(previous.files.map((f) => [toPosix(f.path), { ...f, path: toPosix(f.path) }]));
  const prevDoneByHash = new Map();
  for (const f of previous.files) {
    if (f.sha256 && f.status === "written") prevDoneByHash.set(f.sha256, toPosix(f.path));
  }
  const cur = new Set(current.files.map((f) => toPosix(f.path)));
  const unreadableDirs = (current.skipped || []).filter((s) => s.reason === "unreadable" || s.reason === "max-depth").map((s) => toPosix(s.path)).filter((p) => p && p !== ".");
  const underUnreadable = (p) => unreadableDirs.some((d) => p === d || p.startsWith(d + "/"));
  const kept = previous.files.map((f) => ({ ...f, path: toPosix(f.path) })).filter((f) => !cur.has(f.path) && underUnreadable(f.path));
  return current.files.map((f) => {
    const p = old.get(toPosix(f.path));
    if (p && p.size === f.size && p.modified === f.modified && !p.duplicate_of && p.status !== "error" && (!f.sha256 || !p.sha256 || p.sha256 === f.sha256)) {
      return { ...f, status: p.status, ...(p.page ? { page: p.page } : {}), ...(p.error ? { error: p.error } : {}) };
    }
    if (f.sha256 && f.status === "pending" && prevDoneByHash.has(f.sha256)) {
      const src = prevDoneByHash.get(f.sha256);
      if (src !== f.path) return { ...f, status: "skip", duplicate_of: src };
    }
    return f;
  }).concat(kept);
}

export function summarize(files) {
  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0 };
  const byKind = {};
  const byStatus = {};
  let bytes = 0;
  for (const f of files) {
    byTier[f.tier] = (byTier[f.tier] || 0) + 1;
    byKind[f.kind] = (byKind[f.kind] || 0) + 1;
    byStatus[f.status] = (byStatus[f.status] || 0) + 1;
    bytes += f.size;
  }
  return { total: files.length, bytes, byTier, byKind, byStatus };
}

export function nextBatch(manifest, { tier = null, limit = 20, status = "pending" } = {}) {
  return (manifest.files || [])
    .filter((f) => f.status === status && (tier === null || f.tier === tier))
    .sort((a, b) => a.tier - b.tier || a.path.localeCompare(b.path))
    .slice(0, limit);
}

export function markEntry(manifest, relPath, { status, page, error } = {}) {
  if (!VALID_STATUS.has(status)) throw new Error("invalid status: " + status + " (expected one of: " + [...VALID_STATUS].join(", ") + ")");
  const target = toPosix(relPath);
  const entry = (manifest.files || []).find((f) => toPosix(f.path) === target);
  if (!entry) throw new Error("manifest has no entry for " + relPath);
  entry.status = status;
  if (page !== undefined) entry.page = page;
  if (error !== undefined) entry.error = error; else delete entry.error;
  manifest.stats = summarize(manifest.files);
  return entry;
}

const USAGE = [
  "usage:",
  "  crawl.mjs <archive-dir> --out <work-dir> [--exclude <relpath> ...] [--max-depth 10] [--max-mb 50] [--source <label>]",
  "  crawl.mjs next --manifest <manifest.json> [--tier 1..4] [--limit 20] [--status pending]",
  "  crawl.mjs mark <rel-path> --manifest <manifest.json> --status <status> [--page <slug>] [--error <msg>]",
].join("\n");

export function parseArgs(argv) {
  if (argv.includes("-h") || argv.includes("--help")) return { cmd: "help" };
  const need = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v === "" || v.startsWith("--")) throw new Error(flag + " requires a value");
    return v;
  };
  const intRange = (flag, raw, min, max) => {
    if (!/^-?\d+$/.test(raw)) throw new Error(flag + " must be an integer");
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(flag + " must be between " + min + " and " + max);
    return n;
  };
  if (argv[0] === "next" || argv[0] === "mark") {
    const a = { cmd: argv[0], limit: 20, status: argv[0] === "next" ? "pending" : undefined, tier: null, positional: [] };
    for (let i = 1; i < argv.length; i++) {
      const v = argv[i];
      if (v === "--manifest") { a.manifest = need(v, i); i++; }
      else if (v === "--tier") { a.tier = intRange(v, need(v, i), 1, 4); i++; }
      else if (v === "--limit") { a.limit = intRange(v, need(v, i), 1, 10000); i++; }
      else if (v === "--status") { a.status = need(v, i); i++; }
      else if (v === "--page") { a.page = need(v, i); i++; }
      else if (v === "--error") { a.error = need(v, i); i++; }
      else if (v.startsWith("--")) throw new Error("unknown option " + v);
      else a.positional.push(v);
    }
    return a;
  }
  const a = { cmd: "crawl", maxDepth: 10, maxMb: 50, excludes: [] };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--out") { a.out = need(v, i); i++; }
    else if (v === "--exclude") { a.excludes.push(need(v, i)); i++; }
    else if (v === "--max-depth") { a.maxDepth = intRange(v, need(v, i), 0, 100); i++; }
    else if (v === "--max-mb") { a.maxMb = intRange(v, need(v, i), 0, 10000); i++; }
    else if (v === "--source") { a.source = need(v, i); i++; }
    else if (v.startsWith("--")) throw new Error("unknown option " + v);
    else if (!a.root) a.root = v;
    else throw new Error("unexpected argument " + v);
  }
  return a;
}

function readManifestJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new Error("could not parse manifest " + path + ": " + e.message); }
}

function writeManifest(path, data) {
  const tmp = path + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, path);
}

export async function main(argv = process.argv.slice(2)) {
  let a;
  try { a = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  if (a.cmd === "help") { console.log(USAGE); return 0; }
  if (a.cmd === "next") {
    if (!a.manifest || !existsSync(a.manifest)) { console.error("usage: node crawl.mjs next --manifest <manifest.json> [--tier 1..4] [--limit 20] [--status pending]"); return 2; }
    if (a.status && !VALID_STATUS.has(a.status)) { console.error("invalid status: " + a.status); return 2; }
    let m;
    try { m = readManifestJson(a.manifest); } catch (e) { console.error(e.message); return 1; }
    console.log(JSON.stringify(nextBatch(m, { tier: a.tier, limit: a.limit, status: a.status }), null, 2));
    return 0;
  }
  if (a.cmd === "mark") {
    const rel = a.positional[0];
    if (!rel || !a.manifest || !existsSync(a.manifest) || !a.status) { console.error("usage: node crawl.mjs mark <rel-path> --manifest <manifest.json> --status <status> [--page <slug>] [--error <msg>]"); return 2; }
    let m;
    try { m = readManifestJson(a.manifest); } catch (e) { console.error(e.message); return 1; }
    try {
      const updated = markEntry(m, rel, { status: a.status, page: a.page, error: a.error });
      writeManifest(a.manifest, m);
      console.log(JSON.stringify({ ok: true, entry: updated, stats: m.stats }));
      return 0;
    } catch (e) { console.error(e.message); return 2; }
  }
  if (!a.root || !a.out) { console.error(USAGE); return 2; }
  if (!existsSync(a.root) || lstatSync(a.root).isSymbolicLink() || !lstatSync(a.root).isDirectory()) { console.error("not a folder (a symlink to a folder is refused; pass the real path): " + a.root); return 2; }
  const rootReal = realpathSync(resolve(a.root));
  const outAbs = resolve(a.out);
  const canonFuture = (p) => {
    const parts = [];
    let cur = p;
    while (!existsSync(cur)) {
      const parent = dirname(cur);
      if (parent === cur) break;
      parts.unshift(basename(cur));
      cur = parent;
    }
    const baseReal = existsSync(cur) ? realpathSync(cur) : cur;
    return parts.length ? join(baseReal, ...parts) : baseReal;
  };
  const outExisted = existsSync(outAbs);
  let outReal;
  if (outExisted) {
    const ost = lstatSync(outAbs);
    if (ost.isSymbolicLink() || !ost.isDirectory()) { console.error("--out must be a real directory (symlinks and files are refused): " + a.out); return 2; }
    outReal = realpathSync(outAbs);
    if (within(outReal, rootReal) || within(rootReal, outReal)) { console.error("--out must not overlap the archive source directory"); return 2; }
  } else {
    outReal = canonFuture(outAbs);
    if (within(outReal, rootReal) || within(rootReal, outReal)) { console.error("--out must not overlap the archive source directory"); return 2; }
    mkdirSync(outReal, { recursive: true, mode: 0o700 });
    try { chmodSync(outReal, 0o700); } catch {}
    outReal = realpathSync(outReal);
    if (within(outReal, rootReal) || within(rootReal, outReal)) { console.error("--out must not overlap the archive source directory"); return 2; }
  }
  const manifestPath = join(outReal, "manifest.json");
  let previous = null;
  if (existsSync(manifestPath)) {
    try { previous = readManifestJson(manifestPath); } catch (e) { console.error(e.message); return 1; }
  }
  if (previous && previous.root !== rootReal && previous.root !== resolve(a.root)) { console.error("this work folder belongs to another archive (" + previous.root + "); use a new --out"); return 2; }
  const excludes = [...new Set([...(previous?.excludes || []), ...a.excludes].map(normExclude).filter(Boolean))];
  let current;
  try { current = await crawl(rootReal, { maxDepth: a.maxDepth, maxHashBytes: a.maxMb * 1024 * 1024, excludeDir: outReal, excludes }); } catch (e) { console.error(e.message); return 1; }
  const files = merge(previous, current);
  const manifest = { crawledAt: new Date().toISOString(), source: a.source || basename(rootReal), root: rootReal, excludes, stats: summarize(files), skipped: current.skipped, files };
  writeManifest(manifestPath, manifest);
  console.log(JSON.stringify({ manifest: manifestPath, excludes, ...manifest.stats }));
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
