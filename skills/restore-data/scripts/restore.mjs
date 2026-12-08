#!/usr/bin/env node
// Bring back an item archive-data stored in the user's restic repository: find it by id or exact words, check free
// space, restore into a staging folder beside the target, verify every entry (type, link target, size, sha256)
// against the listing archived with it, then claim the target atomically. Never writes over anything. Dry run by default.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const manifestPath = () => process.env.GSKILLS_ARCHIVE_MANIFEST || join(process.env.GSKILLS_HOME || join(homedir(), ".gskills"), "archive", "manifest.jsonl");

const LEGACY_DATE_ID = /^-\d{4}-\d{2}-\d{2}(?:-[0-9A-Za-z]+)?$/;
const SAFE_ID = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|-\d{4}-\d{2}-\d{2}(?:-[0-9A-Za-z]+)?)$/;
const SAFE_SNAPSHOT = /^(?!latest$)[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/i;
const SAFE_SHA256 = /^[0-9a-f]{64}$/i;

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  return { code: r.error ? 127 : r.status, spawnError: r.error ? r.error.code || r.error.message : null, stdout: r.stdout || "", stderr: r.stderr || "" };
}

export function resticError(code, stderr, spawnError) {
  if (spawnError === "ENOENT" || code === 127) return "restic is not installed or not on PATH";
  const classes = [["wrong password", /wrong password|no key found/i], ["repository locked", /\block/i], ["repository not found", /does not exist|unable to open config|is there a repository/i], ["network", /connect|timeout|timed out|no such host|network|dial/i], ["access denied", /permission denied|access denied|forbidden|unauthori[sz]ed|\b403\b/i], ["out of space", /no space/i]];
  const hit = classes.find(([, re]) => re.test(stderr || ""));
  return hit ? hit[0] : "exit " + code;
}

export function readManifestStrict(file = manifestPath()) {
  if (!existsSync(file)) return { items: [], missing: true, invalidLines: [], file };
  const latest = new Map();
  const invalidLines = [];
  const lines = readFileSync(file, "utf8").replace(/^\uFEFF/, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id) { invalidLines.push(i + 1); continue; }
      latest.set(r.id, { ...(latest.get(r.id) || {}), ...r });
    } catch {
      invalidLines.push(i + 1);
    }
  }
  return { items: [...latest.values()], missing: false, invalidLines, file };
}

export function appendManifestRecord(record, file = manifestPath(), opts) {
  let prefix = "";
  if (existsSync(file)) {
    const cur = readFileSync(file, "utf8");
    if (cur.length > 0 && !cur.endsWith("\n")) prefix = "\n";
  }
  appendFileSync(file, prefix + JSON.stringify(record) + "\n", opts);
}

export function readManifest(file = manifestPath()) {
  return readManifestStrict(file).items;
}

const words = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w.length > 0).map((w) => (w.length > 2 ? w.replace(/s$/, "") : w));
const STOP = new Set(["the", "my", "a", "an", "back", "bring", "restore", "unarchive", "recover", "get", "archived", "archive", "from", "folder", "file", "something", "item", "data", "please", "of", "to", "that", "thi", "wa", "where", "did", "go", "went", "it", "restic", "backup", "backed", "up", "snapshot", "repository", "in", "into", "on", "find", "old", "project", "check", "manifest", "see", "list", "show"]);

export function find(query, items) {
  const raw = words(query);
  const filtered = raw.filter((w) => !STOP.has(w));
  const q = filtered.length ? filtered : raw;
  if (!q.length) return { status: "not-found", candidates: [] };
  const scored = items.map((r) => {
    const hay = new Set(words([r.id, r.title, ...(r.aliases || []), r.path].join(" ")));
    return { r, score: q.filter((w) => hay.has(w)).length / q.length };
  }).sort((a, b) => b.score - a.score);
  const top = scored.filter((s) => s.score >= 0.5);
  if (!top.length) return { status: "not-found", candidates: scored.slice(0, 3).filter((s) => s.score > 0).map((s) => s.r.id) };
  if (top[0].score < 1) return { status: "partial", candidates: top.map((s) => s.r.id) };
  const best = top.filter((s) => s.score === 1);
  if (best.length > 1) return { status: "ambiguous", candidates: best.map((s) => s.r.id) };
  return { status: "found", item: best[0].r };
}

const lstatOrNull = (p) => { try { return lstatSync(p); } catch { return null; } };
const there = (p) => lstatOrNull(p) !== null;

function resticConfigured(env = process.env) {
  const hasRepo = Boolean((env === process.env ? process.env.RESTIC_REPOSITORY || process.env.RESTIC_REPOSITORY_FILE : env.RESTIC_REPOSITORY || env.RESTIC_REPOSITORY_FILE));
  const hasPass = Boolean((env === process.env ? process.env.RESTIC_PASSWORD_FILE || process.env.RESTIC_PASSWORD || process.env.RESTIC_PASSWORD_COMMAND : env.RESTIC_PASSWORD_FILE || env.RESTIC_PASSWORD || env.RESTIC_PASSWORD_COMMAND));
  return hasRepo && hasPass;
}

export function plan({ id, query, to, allowUnverified = false }, { items, manifestFile = manifestPath(), env = process.env, free = (dir) => { const s = statfsSync(dir); return s.bavail * s.bsize; } } = {}) {
  let manifestMissing = false;
  if (!items) {
    let loaded;
    try { loaded = readManifestStrict(manifestFile); }
    catch (e) { return { ok: false, status: "failed", manifest: manifestFile, error: "could not read manifest at " + manifestFile + ": " + e.message }; }
    if (loaded.invalidLines.length) return { ok: false, status: "failed", manifest: loaded.file, invalid_lines: loaded.invalidLines, error: "manifest at " + loaded.file + " has malformed JSON on line(s) " + loaded.invalidLines.join(", ") + "; reconcile before restoring" };
    items = loaded.items;
    manifestMissing = loaded.missing;
  }
  let item = id ? items.find((r) => r.id === id) : null;
  if (!item && !id) {
    const f = find(query || "", items);
    const why = { ambiguous: "several archived items match; ask which one, then rerun with --id", partial: "only some of the words match; confirm the item with the user, then rerun with --id" }[f.status] || (manifestMissing ? "manifest not found at " + manifestFile : "no archived item matches");
    if (f.status !== "found") return { ok: false, status: f.status, candidates: f.candidates, ...(manifestMissing ? { manifest: manifestFile, manifest_missing: true } : {}), error: why };
    item = f.item;
  }
  if (!item) return { ok: false, status: "not-found", ...(manifestMissing ? { manifest: manifestFile, manifest_missing: true } : {}), error: manifestMissing ? "manifest not found at " + manifestFile : "no archived item with id " + id };
  if (!SAFE_ID.test(String(item.id))) return { ok: false, status: "failed", item: String(item.id), error: "manifest record id is not a safe path component; refusing restore" };
  if (!item.path || typeof item.path !== "string" || !isAbsolute(item.path) || item.path.split(/[\\/]/).some((seg) => seg === "." || seg === "..")) {
    return { ok: false, status: "failed", item: item.id, error: "manifest record has an invalid or unnormalized path" };
  }
  const leafName = basename(item.path);
  if (!leafName || leafName === "." || leafName === "..") return { ok: false, status: "failed", item: item.id, error: "manifest record path has an unsafe basename" };
  if (!item.snapshot) return { ok: false, status: "elsewhere", error: "this record has no restic snapshot, so this script can't restore it" };
  if (typeof item.snapshot !== "string" || !SAFE_SNAPSHOT.test(item.snapshot)) return { ok: false, status: "failed", item: item.id, error: "manifest record has an invalid restic snapshot id; refusing restore" };
  if (item.verified !== true && !allowUnverified) {
    const msg = item.verified === false
      ? "manifest record is marked verified: false (archive verification failed); confirm with the user before passing --allow-unverified"
      : "manifest record does not have verified: true (verification state unknown); confirm with the user before passing --allow-unverified";
    return { ok: false, status: "failed", item: item.id, error: msg };
  }
  if (!Number.isFinite(item.bytes) || item.bytes < 0) return { ok: false, status: "failed", item: item.id, error: "the record has no size (or negative size), so free space can't be checked; restore it by hand with restic" };
  if (to !== undefined) {
    if (!String(to).trim()) return { ok: false, status: "failed", item: item.id, error: "--to must be a non-empty parent directory path" };
    const resolvedTo = resolve(to);
    const toLstat = lstatOrNull(resolvedTo);
    if (toLstat) {
      if (toLstat.isSymbolicLink() && !existsSync(resolvedTo)) return { ok: false, status: "failed", item: item.id, error: "--to is a dangling symlink: " + resolvedTo };
      if (!statSync(resolvedTo).isDirectory()) return { ok: false, status: "failed", item: item.id, error: "--to path exists and is not a directory: " + resolvedTo };
    }
  }
  const target = to ? join(resolve(to), leafName) : item.path;
  if (to && dirname(target) !== resolve(to)) return { ok: false, status: "failed", item: item.id, error: "restored target escapes --to directory" };
  if (there(target)) return { ok: false, status: "exists", item: item.id, target, error: "something is already at " + target + "; pass --to <parent-dir> where <parent-dir>/" + basename(item.path) + " does not exist" };
  let parent = dirname(target);
  while (lstatOrNull(parent) === null) {
    const next = dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  const parentLstat = lstatOrNull(parent);
  if (parentLstat) {
    if (parentLstat.isSymbolicLink() && !existsSync(parent)) return { ok: false, status: "failed", item: item.id, target, error: "target parent path is a dangling symlink: " + parent };
    if (!statSync(parent).isDirectory()) return { ok: false, status: "failed", item: item.id, target, error: "target parent path is not a directory: " + parent };
  }
  const need = Math.ceil(item.bytes * 1.05) + 1024 ** 3;
  let have;
  try { have = free(parent); } catch (e) { return { ok: false, status: "failed", item: item.id, target, error: "could not inspect free space near " + parent + ": " + e.message }; }
  if (have < need) return { ok: false, status: "no-space", item: item.id, target, required_bytes: need, available_bytes: have, error: "needs " + need + " bytes free near " + parent + ", has " + have };
  const verifiable = Boolean(typeof item.tree_sha256 === "string" && SAFE_SHA256.test(item.tree_sha256) && typeof item.listing === "string" && item.listing.trim());
  const warnings = [];
  if (!verifiable) warnings.push("manifest record is missing a valid tree_sha256 or listing path; --run will not be able to verify or publish this restore");
  if (!resticConfigured(env)) warnings.push("RESTIC_REPOSITORY / RESTIC_PASSWORD_FILE are not yet configured in the environment");
  return {
    ok: true,
    status: "ready",
    item: item.id,
    title: item.title,
    snapshot: item.snapshot,
    original: item.path,
    target,
    files: item.files,
    bytes: item.bytes,
    required_bytes: need,
    available_bytes: have,
    removed_from_source: Boolean(item.removed),
    verifiable,
    restic_configured: resticConfigured(env),
    ...(warnings.length ? { warnings } : {}),
  };
}

function walk(root) {
  const out = [];
  const add = (abs, rel) => {
    const s = lstatSync(abs);
    const mode = s.mode & 0o7777;
    if (s.isSymbolicLink()) out.push({ path: rel, type: "symlink", target: readlinkSync(abs) });
    else if (s.isFile()) out.push({ path: rel, type: "file", size: s.size, mode, abs });
    else if (s.isDirectory()) { out.push({ path: rel, type: "dir", mode }); for (const n of readdirSync(abs).sort()) add(join(abs, n), join(rel, n)); }
    else out.push({ path: rel, type: "other", mode });
  };
  add(root, ".");
  return out;
}

async function tree(root) {
  const lines = [];
  let files = 0;
  for (const { abs, ...e } of walk(root)) {
    if (abs) {
      files++;
      const h = createHash("sha256");
      for await (const chunk of createReadStream(abs)) h.update(chunk);
      e.sha256 = h.digest("hex");
    }
    lines.push(JSON.stringify(e));
  }
  return { text: lines.join("\n") + "\n", files };
}

function firstDiff(a, b) {
  const x = a.split("\n"), y = b.split("\n");
  for (let i = 0; ; i++) if (x[i] !== y[i]) { try { return JSON.parse(x[i] || y[i]).path; } catch { return "an unreadable listing line"; } }
}

const within = (child, parent) => child === parent || child.startsWith(parent === sep ? sep : parent + sep);

export function stageSubpath(stage, origPath) {
  const norm = String(origPath).replace(/^([A-Za-z]):[\\/]?/, "$1/").replace(/^\/+/, "");
  const stageAbs = resolve(stage);
  const sub = resolve(stageAbs, norm);
  if (!within(sub, stageAbs) || sub === stageAbs) throw new Error("manifest path escapes staging directory");
  return sub;
}

function assertStagedContainment(stage, targetPath, { allowLeafSymlink = false } = {}) {
  const stageReal = realpathSync(stage);
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    if (!allowLeafSymlink) throw new Error("staged path must not be a symlink");
    const parentReal = realpathSync(dirname(targetPath));
    if (!within(parentReal, stageReal)) throw new Error("staged symlink parent escapes staging directory");
    return;
  }
  const targetReal = realpathSync(targetPath);
  if (!within(targetReal, stageReal)) throw new Error("staged path resolves outside staging directory");
}

function publish(staged, target, rename) {
  const st = lstatSync(staged);
  if (!st.isDirectory()) { linkSync(staged, target); unlinkSync(staged); return null; }
  const mode = st.mode & 0o7777;
  const { atime, mtime } = st;
  const stagedReadOnly = (mode & 0o200) === 0;
  if (stagedReadOnly) chmodSync(staged, mode | 0o700);
  const building = mkdtempSync(join(dirname(target), "." + basename(target) + ".restoring-"));
  const moved = [];
  const childModes = [];
  let claimed = false;
  try {
    for (const n of readdirSync(staged)) {
      const src = join(staged, n);
      const cst = lstatSync(src);
      const cmode = cst.mode & 0o7777;
      if (cst.isDirectory() && (cmode & 0o200) === 0) {
        chmodSync(src, cmode | 0o700);
        childModes.push({ name: n, mode: cmode });
      }
      rename(src, join(building, n));
      moved.push(n);
    }
    for (const { name, mode: cmode } of childModes) chmodSync(join(building, name), cmode);
    chmodSync(building, mode);
    try { utimesSync(building, atime, mtime); } catch {}
    mkdirSync(target, { mode: 0o700 });
    claimed = true;
    try { rename(building, target); } catch (e) { throw ["ENOTEMPTY", "ENOTDIR", "EISDIR"].includes(e.code) ? Object.assign(e, { code: "EEXIST" }) : e; }
  } catch (e) {
    if (claimed) try { rmdirSync(target); } catch {}
    try {
      chmodSync(building, 0o700);
      for (const { name, mode: cmode } of childModes) { try { chmodSync(join(building, name), cmode | 0o700); } catch {} }
      for (const n of moved) renameSync(join(building, n), join(staged, n));
      for (const { name, mode: cmode } of childModes) { try { chmodSync(join(staged, name), cmode); } catch {} }
      if (stagedReadOnly) chmodSync(staged, mode);
      rmdirSync(building);
    } catch { return "moving it into place failed (" + e.code + ") and so did moving it back; the restored files are at " + building + ", and nothing was put at " + target; }
    if (e.code === "EEXIST") throw e;
    return "moving it into place failed (" + e.code + "); everything moved was put back and " + target + " was not touched, so the staged copy is complete";
  }
  return null;
}

export async function restore(opts, { run = sh, env = process.env, items, free, now = () => new Date(), rename = renameSync } = {}) {
  const mFile = manifestPath();
  let loadedItems = items;
  let manifestMissing = false;
  if (!loadedItems) {
    let loaded;
    try { loaded = readManifestStrict(mFile); }
    catch (e) { return { ok: false, status: "failed", manifest: mFile, error: "could not read manifest at " + mFile + ": " + e.message }; }
    if (loaded.invalidLines.length) return { ok: false, status: "failed", manifest: loaded.file, invalid_lines: loaded.invalidLines, error: "manifest at " + loaded.file + " has malformed JSON on line(s) " + loaded.invalidLines.join(", ") + "; reconcile before restoring" };
    loadedItems = loaded.items;
    manifestMissing = loaded.missing;
  }
  const p = plan(opts, { items: loadedItems, manifestFile: mFile, env, ...(free ? { free } : {}) });
  if (!p.ok && manifestMissing && p.status === "not-found") return { ...p, manifest: mFile, manifest_missing: true, error: "manifest not found at " + mFile };
  if (!p.ok || !opts.run) return p.ok ? { ...p, dry_run: true } : p;
  if (opts.preflightVerifiable && !p.verifiable) {
    return { ok: false, status: "failed", item: p.item, error: "the record has no tree digest or its listing is missing, so this restore can't be verified (stopped before downloading snapshot)" };
  }
  if (!resticConfigured(env)) return { ok: false, status: "failed", item: p.item, error: "set RESTIC_REPOSITORY (or RESTIC_REPOSITORY_FILE) and RESTIC_PASSWORD_FILE before running --run" };
  const item = loadedItems.find((r) => r.id === p.item);
  let stage;
  try {
    mkdirSync(dirname(p.target), { recursive: true });
    stage = mkdtempSync(join(dirname(p.target), ".restore-" + item.id + "-"));
  } catch (e) {
    return { ok: false, status: "failed", item: item.id, target: p.target, error: "could not prepare staging folder beside " + p.target + ": " + e.message };
  }
  let keep = false;
  const stop = (error, status = "failed") => ((keep = true), { ok: false, status, item: item.id, staged: stage, error: error + "; the staged copy is left at " + stage });
  try {
    const r = run("restic", ["restore", item.snapshot, "--target", stage], { env });
    if (r.code !== 0) return { ok: false, status: "failed", item: item.id, error: "restic restore failed (" + resticError(r.code, r.stderr, r.spawnError) + "); nothing was moved" };
    let listingPath;
    try { listingPath = item.listing ? stageSubpath(stage, item.listing) : null; }
    catch (e) { return stop("invalid listing path in manifest (" + e.message + ")"); }
    if (!item.tree_sha256 || !listingPath || !existsSync(listingPath)) return stop("the record has no tree digest or its listing is missing, so this restore can't be verified");
    let text;
    try {
      assertStagedContainment(stage, listingPath, { allowLeafSymlink: false });
      text = readFileSync(listingPath, "utf8");
    } catch (e) {
      return stop("could not read restored listing safely (" + e.message + ")");
    }
    if (createHash("sha256").update(text).digest("hex") !== item.tree_sha256) return stop("the restored listing does not match the recorded tree digest");
    let staged;
    try { staged = stageSubpath(stage, item.path); }
    catch (e) { return stop("invalid item path in manifest (" + e.message + ")"); }
    if (!there(staged)) return stop("the item is missing from the restored snapshot");
    let got;
    try {
      assertStagedContainment(stage, staged, { allowLeafSymlink: true });
      got = await tree(staged);
    } catch (e) {
      return stop("verification read failed (" + e.message + ")");
    }
    if (got.text !== text) return stop("the restored copy does not match the archive at " + firstDiff(text, got.text));
    let failed;
    try { failed = publish(staged, p.target, rename); } catch (e) { return e.code === "EEXIST" ? stop("something appeared at " + p.target + " during the restore", "exists") : stop("moving it into place failed (" + e.code + ")"); }
    if (failed) return stop(failed);
    try {
      appendManifestRecord({ id: item.id, restores: [...(item.restores || []), { at: now().toISOString(), to: p.target, verified: got.files }], ...(p.target === item.path ? { removed: false } : {}) }, mFile, { mode: 0o600 });
      try { chmodSync(mFile, 0o600); } catch {}
    } catch (e) {
      return { ok: true, status: "restored-unrecorded", item: item.id, restored_to: p.target, files_verified: got.files, receipt_error: e.message, note: "files were verified and published to " + p.target + ", but writing the manifest receipt failed; do not re-run restore" };
    }
    return { ok: true, item: item.id, restored_to: p.target, files_verified: got.files };
  } finally {
    if (!keep && stage && existsSync(stage)) { const mw = (d) => { try { const st = lstatSync(d); if (st.isDirectory()) { chmodSync(d, (st.mode & 0o7777) | 0o700); for (const n of readdirSync(d)) mw(join(d, n)); } } catch {} }; mw(stage); rmSync(stage, { recursive: true, force: true }); }
  }
}

const USAGE = "usage: restore.mjs [<search words> | --id <id>] [--to <parent-dir>] [--allow-unverified] [--run] | --list";

export function parseArgs(a) {
  if (a.includes("-h") || a.includes("--help")) return { help: true };
  const opts = {};
  const rest = [];
  const need = (flag, i, allowLegacyId = false) => {
    const v = a[i + 1];
    if (v === undefined || v === "" || (v.startsWith("-") && !(allowLegacyId && LEGACY_DATE_ID.test(v)))) throw new Error(flag + " requires a non-empty value");
    return v;
  };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--id") { opts.id = need(a[i], i, true); i++; }
    else if (a[i].startsWith("--id=")) { const v = a[i].slice(5); if (!v) throw new Error("--id requires a non-empty value"); opts.id = v; }
    else if (a[i] === "--to") { opts.to = need(a[i], i); i++; }
    else if (a[i] === "--allow-unverified") opts.allowUnverified = true;
    else if (a[i] === "--run") opts.run = true;
    else if (a[i] === "--list") opts.list = true;
    else if (a[i].startsWith("-")) throw new Error("unknown option " + a[i]);
    else rest.push(a[i]);
  }
  opts.query = rest.join(" ");
  return opts;
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); console.error(USAGE); process.exit(2); }
  if (opts.help) { console.log(USAGE); process.exit(0); }
  if (opts.list) {
    const loaded = readManifestStrict();
    if (loaded.invalidLines.length) {
      console.log(JSON.stringify({ ok: false, status: "failed", manifest: loaded.file, invalid_lines: loaded.invalidLines, error: "manifest has malformed JSON on line(s) " + loaded.invalidLines.join(", ") }, null, 2));
      process.exit(1);
    }
    const items = loaded.items.map((r) => ({ id: r.id, title: r.title, path: r.path, bytes: r.bytes, verified: r.verified === true, verifiable: Boolean(typeof r.tree_sha256 === "string" && SAFE_SHA256.test(r.tree_sha256) && typeof r.listing === "string" && r.listing.trim()), removed: r.removed }));
    console.log(JSON.stringify({ manifest: loaded.file, ...(loaded.missing ? { manifest_missing: true } : {}), items }, null, 2));
    return;
  }
  if (!opts.id && !opts.query) { console.error(USAGE); process.exit(2); }
  const out = await restore({ ...opts, preflightVerifiable: true });
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : { "not-found": 2, ambiguous: 3, partial: 3, elsewhere: 4 }[out.status] || 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.log(JSON.stringify({ ok: false, status: "failed", error: String(e?.message || e) }, null, 2)); process.exit(1); });
}
