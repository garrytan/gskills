#!/usr/bin/env node
// Read-only privacy, symlink, and path-safety scanner for brain-export.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { readEnv } from "../../../lib/env.mjs";
import { checkFiles } from "../../../lib/privacy-check.mjs";

const PERSONAL_DIRS = new Set(["personal", "journal", "journals", "health", "finance", "money", "private"]);
const TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".csv", ".tsv", ".toml", ".html", ".htm", ".xml", ".svg"]);
const MAX_SCAN_BYTES = 10 * 1024 * 1024;

const within = (child, parent) => child === parent || child.startsWith(parent === sep ? sep : parent + sep);

function hasDotSegment(rel) {
  return rel.split(/[\\/]/).some((seg) => seg.startsWith(".") && seg !== "." && seg !== "..");
}

const PUBLIC_VIS = new Set(["world", "public"]);
const PUBLIC_SENS = new Set(["public", "none", "low"]);
const RESTRICTED_KEYS = new Set(["visibility", "sensitivity", "audience", "readable_by", "readers"]);

function inspectFrontmatter(text) {
  const clean = text.replace(/^\uFEFF/, "");
  if (!/^---\r?\n/.test(clean)) return { markers: [], malformed: false };
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(clean);
  if (!m) return { markers: [], malformed: true };
  const markers = [];
  let malformed = false;
  const lines = m[1].split(/\r?\n/);
  const firstContent = lines.find((l) => { const t = l.trim(); return t && !t.startsWith("#"); });
  const baseIndent = firstContent ? /^([ \t]*)/.exec(firstContent)[1].length : 0;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const indent = /^([ \t]*)/.exec(rawLine)[1].length;
    if (indent > baseIndent) continue;
    const kv = /^(["']?)([A-Za-z0-9_-]+)\1\s*:(.*)$/.exec(line);
    if (!kv) { malformed = true; continue; }
    const key = kv[2].toLowerCase();
    let val = kv[3].replace(/\s+#.*$/, "").trim();
    const blockLines = [];
    if (!val || /^[>|][+-]?\d*$/.test(val)) {
      while (i + 1 < lines.length && (!lines[i + 1].trim() || /^([ \t]*)/.exec(lines[i + 1])[1].length > indent)) {
        i++;
        const t = lines[i].trim();
        if (t && !t.startsWith("#")) blockLines.push(t.replace(/^-\s+/, "").replace(/^["']|["']$/g, ""));
      }
      if (/^[>|][+-]?\d*$/.test(val)) val = blockLines.join(" ").trim();
      else if (blockLines.length) val = blockLines.join(", ");
    }
    const norm = val.replace(/^["']|["']$/g, "").trim().toLowerCase();
    if (key === "visibility") {
      if (!norm) malformed = true;
      else if (!PUBLIC_VIS.has(norm)) markers.push("visibility: " + norm);
    } else if (key === "sensitivity") {
      if (!norm) malformed = true;
      else if (!PUBLIC_SENS.has(norm)) markers.push("sensitivity: " + norm);
    } else if (key === "audience") {
      if (norm && !PUBLIC_VIS.has(norm)) markers.push("audience: " + norm);
    } else if (key === "readable_by" || key === "readers") {
      if (!PUBLIC_VIS.has(norm)) markers.push(key + ": " + (norm || "(empty)"));
    } else if (RESTRICTED_KEYS.has(key) && !norm) {
      malformed = true;
    }
  }
  return { markers: [...new Set(markers)], malformed };
}

function sanitizeRemoteUrl(raw) {
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.href;
  } catch {
    return raw.split(/[?#]/)[0].replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]+@/i, "$1");
  }
}

function scanMarkdownMedia(relFile, text, rootReal) {
  const localAttachments = new Set();
  const remoteImages = new Set();
  const dir = dirname(join(rootReal, relFile));
  for (const m of text.matchAll(/(!?)\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const isEmbed = Boolean(m[1]);
    const raw = m[2].split(/[?#]/)[0];
    if (!raw || raw.startsWith("#")) continue;
    if (/^https?:/i.test(raw)) {
      if (isEmbed) remoteImages.add(sanitizeRemoteUrl(m[2]));
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    let target;
    try { target = resolve(dir, decodeURIComponent(raw)); } catch { continue; }
    if (!existsSync(target)) continue;
    let realTarget;
    try { realTarget = realpathSync(target); } catch { continue; }
    if (!within(realTarget, rootReal) || !statSync(realTarget).isFile()) continue;
    const relTarget = relative(rootReal, realTarget).split(sep).join("/");
    if (relTarget.startsWith("attachments/") && !hasDotSegment(relTarget)) localAttachments.add(relTarget);
  }
  for (const m of text.matchAll(/\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const label = m[1].trim(), url = sanitizeRemoteUrl(m[2]);
    if (/^(?:open|view|full|original|high[- ]?res)/i.test(label) || /\.(png|jpe?g|gif|webp|svg|avif|heic|bmp|tiff?)$/i.test(url)) {
      remoteImages.add(url);
    }
  }
  for (const m of text.matchAll(/(?:full[- ]?size\s+(?:archive\s+)?key|bucket\s+key)\s*:\s*`?([^\s`]+)`?/gi)) {
    remoteImages.add("bucket-key:" + m[1]);
  }
  return { localAttachments: [...localAttachments], remoteImages: [...remoteImages] };
}

function collect(rootReal, rawTargets) {
  const seen = new Set();
  const files = [];
  const skipped_symlinks = [];
  const visit = (absPath, relPath) => {
    if (hasDotSegment(relPath)) return;
    const st = lstatSync(absPath);
    if (st.isSymbolicLink()) { skipped_symlinks.push(relPath); return; }
    if (st.isDirectory()) {
      for (const name of readdirSync(absPath).sort()) {
        if (name.startsWith(".")) continue;
        visit(join(absPath, name), relPath ? relPath + "/" + name : name);
      }
      return;
    }
    if (!st.isFile()) return;
    const realAbs = realpathSync(absPath);
    if (!within(realAbs, rootReal)) throw new Error("path escapes notes root: " + relPath);
    if (!seen.has(relPath)) { seen.add(relPath); files.push(relPath); }
  };
  for (const raw of rawTargets) {
    const clean = String(raw || "").trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || isAbsolute(clean) || clean.split(/[\\/]/).includes("..")) throw new Error("target must be a safe relative path inside the notes root: " + raw);
    const abs = resolve(rootReal, clean);
    if (!within(abs, rootReal) || !existsSync(abs)) throw new Error("target not found inside notes root: " + clean);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) throw new Error("refusing symlink target: " + clean);
    const realAbs = realpathSync(abs);
    if (!within(realAbs, rootReal)) throw new Error("target escapes notes root: " + clean);
    visit(realAbs, relative(rootReal, realAbs).split(sep).join("/"));
  }
  return { files: files.sort(), skipped_symlinks: skipped_symlinks.sort() };
}

export function scanSelection(rootDir, targets) {
  if (!rootDir || !existsSync(rootDir) || !statSync(rootDir).isDirectory()) throw new Error("notes root directory is missing or unset; pass --root <dir> or set BRAIN_DIR");
  const rootReal = realpathSync(rootDir);
  const { files, skipped_symlinks } = collect(rootReal, targets);
  const private_markers = [];
  const malformed_frontmatter = [];
  const personal_paths = [];
  const binary_files = [];
  const oversized_files = [];
  const privacy_findings = [];
  const referenced_attachments = new Set();
  const remote_images = new Set();
  for (const rel of files) {
    const dirSegments = rel.split("/").slice(0, -1).map((s) => s.toLowerCase());
    if (dirSegments.some((seg) => PERSONAL_DIRS.has(seg))) personal_paths.push(rel);
    const abs = join(rootReal, rel);
    const st = statSync(abs);
    const ext = extname(rel).toLowerCase();
    if (st.size > MAX_SCAN_BYTES) {
      oversized_files.push({ file: rel, bytes: st.size });
      if (!TEXT_EXTS.has(ext)) binary_files.push(rel);
      continue;
    }
    const buf = readFileSync(abs);
    const fileFindings = checkFiles([{ path: rel, data: buf }]);
    for (const f of fileFindings) privacy_findings.push(f);
    const isText = TEXT_EXTS.has(ext) && !buf.includes(0);
    if (!isText) {
      binary_files.push(rel);
    } else {
      const text = buf.toString("utf8");
      const fm = inspectFrontmatter(text);
      if (fm.markers.length) private_markers.push({ file: rel, markers: fm.markers });
      if (fm.malformed) malformed_frontmatter.push(rel);
      if (ext === ".md" || ext === ".markdown") {
        const media = scanMarkdownMedia(rel, text, rootReal);
        for (const a of media.localAttachments) if (!files.includes(a)) referenced_attachments.add(a);
        for (const u of media.remoteImages) remote_images.add(u);
      }
    }
  }
  const needs_review = private_markers.length > 0 || malformed_frontmatter.length > 0 || personal_paths.length > 0 || privacy_findings.length > 0 || binary_files.length > 0 || oversized_files.length > 0 || skipped_symlinks.length > 0;
  return {
    ok: true,
    root: rootReal,
    file_count: files.length,
    files,
    private_markers,
    malformed_frontmatter,
    personal_paths,
    privacy_findings,
    binary_files,
    oversized_files,
    skipped_symlinks,
    referenced_attachments: [...referenced_attachments].sort(),
    remote_images: [...remote_images].sort(),
    needs_review,
  };
}

export function main(argv = process.argv.slice(2), { env = process.env } = {}) {
  let root = readEnv("BRAIN_DIR", { env }) || "";
  let filesFrom = null;
  let strict = false;
  const targets = [];
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--root") { const v = argv[++i]; if (!v || v.startsWith("--")) throw new Error("--root requires a directory"); root = v; }
      else if (a === "--files-from") { const v = argv[++i]; if (!v || v.startsWith("--")) throw new Error("--files-from requires a file path"); filesFrom = v; }
      else if (a === "--strict") strict = true;
      else if (a.startsWith("--")) throw new Error("unknown option " + a);
      else targets.push(a);
    }
    if (filesFrom) {
      const lines = readFileSync(filesFrom, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      targets.push(...lines);
    }
    if (!targets.length) throw new Error("usage: export-check.mjs [--root <dir>] [--files-from <list>] [--strict] <relpath>...");
    const report = scanSelection(root, targets);
    console.log(JSON.stringify(report, null, 2));
    return strict && report.needs_review ? 1 : 0;
  } catch (e) {
    console.error(e.message);
    return 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = main();
