#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const KINDS = {
  text: [".txt", ".md", ".markdown", ".rtf", ".org", ".tex"],
  data: [".json", ".csv", ".tsv", ".xml", ".yaml", ".yml"],
  web: [".html", ".htm"],
  pdf: [".pdf"],
  office: [".doc", ".docx", ".odt", ".pages", ".ppt", ".pptx", ".odp", ".key", ".xls", ".xlsx", ".ods", ".numbers"],
  email: [".pst", ".mbox", ".eml", ".msg"],
  chat: [".chat"],
  image: [".jpg", ".jpeg", ".png", ".gif", ".heic", ".webp", ".tif", ".tiff", ".bmp"],
  media: [".mp3", ".m4a", ".wav", ".aac", ".flac", ".mp4", ".mov", ".avi", ".mkv"],
  code: [".js", ".mjs", ".ts", ".py", ".rb", ".go", ".rs", ".java", ".c", ".cpp", ".h", ".sh", ".php", ".css"],
  archive: [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar"],
};
const SYSTEM = new Set([".ds_store", "thumbs.db", "desktop.ini", ".localized"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".trash", ".Trash", "__MACOSX", ".cache"]);
const PERSONAL = /journal|diary|letter|reflection|essay|notes?\b|memoir/i;
const PROFESSIONAL = /deck|pitch|contract|legal|plan|proposal|thesis|paper|resume|cv\b/i;

export function classify(name) {
  const lower = name.toLowerCase();
  if (SYSTEM.has(lower) || lower.startsWith("~$") || lower.startsWith("._")) return { kind: "system", tier: 4 };
  const ext = extname(lower);
  const kind = Object.keys(KINDS).find((k) => KINDS[k].includes(ext)) || "other";
  if (kind === "email" || kind === "chat") return { kind, tier: 1 };
  if ((kind === "text" || kind === "office" || kind === "pdf") && PERSONAL.test(name)) return { kind, tier: 1 };
  if (kind === "text") return { kind, tier: 1 };
  if (kind === "office" || kind === "pdf" || kind === "code" || PROFESSIONAL.test(name)) return { kind, tier: 2 };
  if (kind === "image" || kind === "data" || kind === "web") return { kind, tier: 3 };
  return { kind, tier: 4 };
}

function sha256(path) {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (d) => h.update(d)).on("end", () => ok(h.digest("hex"))).on("error", fail);
  });
}

export async function crawl(root, { maxDepth = 10, maxHashBytes = 50 * 1024 * 1024 } = {}) {
  const base = resolve(root);
  const files = [];
  const skipped = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { skipped.push({ path: relative(base, dir) || ".", reason: "unreadable" }); return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, e.name);
      if (e.isSymbolicLink()) { skipped.push({ path: relative(base, full), reason: "symlink" }); continue; }
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth >= maxDepth) { skipped.push({ path: relative(base, full), reason: "too deep" }); continue; }
        walk(full, depth + 1);
      } else if (e.isFile()) files.push(full);
    }
  };
  walk(base, 0);
  const out = [];
  for (const full of files) {
    let st;
    try { st = lstatSync(full); } catch { skipped.push({ path: relative(base, full), reason: "unreadable" }); continue; }
    const { kind, tier } = classify(basename(full));
    const item = { path: relative(base, full), ext: extname(full).toLowerCase(), kind, tier, size: st.size, modified: st.mtime.toISOString(), status: tier === 4 ? "skip" : "pending" };
    if (tier !== 4 && st.size <= maxHashBytes) {
      try { item.sha256 = await sha256(full); } catch { item.status = "error"; item.error = "unreadable"; }
    }
    out.push(item);
  }
  const seen = new Map();
  for (const item of out) {
    if (!item.sha256) continue;
    if (seen.has(item.sha256)) { item.duplicate_of = seen.get(item.sha256); item.status = "skip"; } else seen.set(item.sha256, item.path);
  }
  return { files: out, skipped };
}

export function merge(previous, current) {
  const old = new Map((previous?.files || []).map((f) => [f.path, f]));
  const unseen = (current.skipped || []).filter((s) => s.reason === "unreadable" || s.reason === "too deep").map((s) => s.path);
  const under = (p) => unseen.some((s) => s === "." || p === s || p.startsWith(s + "/"));
  const seen = new Set(current.files.map((f) => f.path));
  const kept = [...old.values()].filter((p) => !seen.has(p.path) && under(p.path));
  return current.files.map((f) => {
    const p = old.get(f.path);
    if (p && p.size === f.size && p.modified === f.modified && p.status && p.status !== "pending" && p.status !== "error" && (!p.sha256 || !f.sha256 || p.sha256 === f.sha256) && !(p.duplicate_of && !f.duplicate_of)) return { ...f, status: p.status, ...(p.page ? { page: p.page } : {}), ...(p.error ? { error: p.error } : {}) };
    return f;
  }).concat(kept);
}

export function summarize(files) {
  const byTier = {}, byKind = {}, byStatus = {};
  for (const f of files) {
    byTier[f.tier] = (byTier[f.tier] || 0) + 1;
    byKind[f.kind] = (byKind[f.kind] || 0) + 1;
    byStatus[f.status] = (byStatus[f.status] || 0) + 1;
  }
  return { total: files.length, duplicates: files.filter((f) => f.duplicate_of).length, byTier, byKind, byStatus };
}

function parseArgs(argv) {
  const a = { maxDepth: 10, maxMb: 50 };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--out") a.out = argv[++i];
    else if (v === "--max-depth") a.maxDepth = Number(argv[++i]);
    else if (v === "--max-mb") a.maxMb = Number(argv[++i]);
    else if (v === "--source") a.source = argv[++i];
    else if (!a.root) a.root = v;
  }
  return a;
}

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (!a.root || !a.out || !(a.maxDepth >= 0) || !(a.maxMb >= 0)) {
    console.error("usage: node crawl.mjs <folder> --out <work folder> [--source <label>] [--max-depth 10] [--max-mb 50]");
    return 2;
  }
  if (!existsSync(a.root) || !lstatSync(a.root).isDirectory()) { console.error("not a folder (a symlink to a folder is refused; pass the real path): " + a.root); return 2; }
  mkdirSync(a.out, { recursive: true });
  const manifestPath = join(a.out, "manifest.json");
  let previous = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : null;
  if (previous && previous.root !== resolve(a.root)) { console.error("this work folder belongs to another archive (" + previous.root + "); use a new --out"); return 2; }
  const current = await crawl(a.root, { maxDepth: a.maxDepth, maxHashBytes: a.maxMb * 1024 * 1024 });
  const files = merge(previous, current);
  const manifest = { crawledAt: new Date().toISOString(), source: a.source || basename(resolve(a.root)), root: resolve(a.root), stats: summarize(files), skipped: current.skipped, files };
  writeFileSync(manifestPath + ".tmp", JSON.stringify(manifest, null, 2) + "\n");
  renameSync(manifestPath + ".tmp", manifestPath);
  console.log(JSON.stringify({ manifest: manifestPath, ...manifest.stats }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = await main();
