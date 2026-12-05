#!/usr/bin/env node
// Bring back an item archive-data stored in the user's restic repository: find it by id or exact words, check free
// space, restore into a staging folder beside the target, verify every entry (type, link target, size, sha256)
// against the listing archived with it, then claim the target atomically. Never writes over anything. Dry run by default.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const manifestPath = () => process.env.GSKILLS_ARCHIVE_MANIFEST || join(process.env.GSKILLS_HOME || join(homedir(), ".gskills"), "archive", "manifest.jsonl");

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  return { code: r.error ? 127 : r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

export function readManifest(file = manifestPath()) {
  if (!existsSync(file)) return [];
  const latest = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); latest.set(r.id, { ...(latest.get(r.id) || {}), ...r }); } catch {}
  }
  return [...latest.values()];
}

const words = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w.length > 1).map((w) => w.replace(/s$/, ""));
const STOP = new Set(["the", "my", "a", "an", "back", "bring", "restore", "get", "archived", "archive", "from", "folder", "file", "please", "of", "to", "that", "thi", "wa", "where", "did", "go", "it"]);

export function find(query, items) {
  const q = words(query).filter((w) => !STOP.has(w));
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

const there = (p) => { try { lstatSync(p); return true; } catch { return false; } };

export function plan({ id, query, to }, { items = readManifest(), free = (dir) => { const s = statfsSync(dir); return s.bavail * s.bsize; } } = {}) {
  let item = id ? items.find((r) => r.id === id) : null;
  if (!item && !id) {
    const f = find(query || "", items);
    const why = { ambiguous: "several archived items match; ask which one, then rerun with --id", partial: "only some of the words match; confirm the item with the user, then rerun with --id" }[f.status] || "no archived item matches";
    if (f.status !== "found") return { ok: false, status: f.status, candidates: f.candidates, error: why };
    item = f.item;
  }
  if (!item) return { ok: false, status: "not-found", error: "no archived item with id " + id };
  if (!item.snapshot) return { ok: false, status: "elsewhere", error: "this record has no restic snapshot, so this script can't restore it" };
  if (!Number.isFinite(item.bytes)) return { ok: false, status: "failed", item: item.id, error: "the record has no size, so free space can't be checked; restore it by hand with restic" };
  const target = to ? join(resolve(to), basename(item.path)) : item.path;
  if (there(target)) return { ok: false, status: "exists", item: item.id, target, error: "something is already at " + target + "; pass --to <empty folder>" };
  let parent = dirname(target);
  while (!existsSync(parent)) parent = dirname(parent);
  const need = Math.ceil(item.bytes * 1.05) + 1024 ** 3;
  const have = free(parent);
  if (have < need) return { ok: false, status: "no-space", item: item.id, target, error: "needs " + need + " bytes free near " + parent + ", has " + have };
  return { ok: true, status: "ready", item: item.id, title: item.title, snapshot: item.snapshot, original: item.path, target, files: item.files, bytes: item.bytes, removed_from_source: Boolean(item.removed) };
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

function publish(staged, target, rename) {
  if (!lstatSync(staged).isDirectory()) { linkSync(staged, target); unlinkSync(staged); return null; }
  const mode = lstatSync(staged).mode & 0o7777;
  const building = mkdtempSync(join(dirname(target), "." + basename(target) + ".restoring-"));
  const moved = [];
  let claimed = false;
  try {
    for (const n of readdirSync(staged)) { rename(join(staged, n), join(building, n)); moved.push(n); }
    chmodSync(building, mode);
    mkdirSync(target, { mode: 0o700 });
    claimed = true;
    try { rename(building, target); } catch (e) { throw ["ENOTEMPTY", "ENOTDIR", "EISDIR"].includes(e.code) ? Object.assign(e, { code: "EEXIST" }) : e; }
  } catch (e) {
    if (claimed) try { rmdirSync(target); } catch {}
    try { chmodSync(building, 0o700); for (const n of moved) renameSync(join(building, n), join(staged, n)); rmdirSync(building); } catch { return "moving it into place failed (" + e.code + ") and so did moving it back; the restored files are at " + building + ", and nothing was put at " + target; }
    if (e.code === "EEXIST") throw e;
    return "moving it into place failed (" + e.code + "); everything moved was put back and " + target + " was not touched, so the staged copy is complete";
  }
  return null;
}

export async function restore(opts, { run = sh, env = process.env, items = readManifest(), free, now = () => new Date(), rename = renameSync } = {}) {
  const p = plan(opts, { items, ...(free ? { free } : {}) });
  if (!p.ok || !opts.run) return p.ok ? { ...p, dry_run: true } : p;
  const item = items.find((r) => r.id === p.item);
  mkdirSync(dirname(p.target), { recursive: true });
  const stage = mkdtempSync(join(dirname(p.target), ".restore-" + item.id + "-"));
  let keep = false;
  const stop = (error, status = "failed") => ((keep = true), { ok: false, status, item: item.id, staged: stage, error: error + "; the staged copy is left at " + stage });
  try {
    const r = run("restic", ["restore", item.snapshot, "--target", stage], { env });
    if (r.code !== 0) return { ok: false, item: item.id, error: "restic restore failed (exit " + r.code + "); nothing was moved" };
    if (!item.tree_sha256 || !item.listing || !existsSync(join(stage, item.listing))) return stop("the record has no tree digest or its listing is missing, so this restore can't be verified");
    const text = readFileSync(join(stage, item.listing), "utf8");
    if (createHash("sha256").update(text).digest("hex") !== item.tree_sha256) return stop("the restored listing does not match the recorded tree digest");
    const staged = join(stage, item.path);
    if (!there(staged)) return stop("the item is missing from the restored snapshot");
    const got = await tree(staged);
    if (got.text !== text) return stop("the restored copy does not match the archive at " + firstDiff(text, got.text));
    let failed;
    try { failed = publish(staged, p.target, rename); } catch (e) { return e.code === "EEXIST" ? stop("something appeared at " + p.target + " during the restore", "exists") : stop("moving it into place failed (" + e.code + ")"); }
    if (failed) return stop(failed);
    appendFileSync(manifestPath(), JSON.stringify({ id: item.id, restores: [...(item.restores || []), { at: now().toISOString(), to: p.target, verified: got.files }], ...(p.target === item.path ? { removed: false } : {}) }) + "\n");
    return { ok: true, item: item.id, restored_to: p.target, files_verified: got.files };
  } finally {
    if (!keep && existsSync(stage)) rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const a = process.argv.slice(2);
  const opts = {};
  const rest = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--id") opts.id = a[++i];
    else if (a[i] === "--to") opts.to = a[++i];
    else if (a[i] === "--run") opts.run = true;
    else if (a[i] === "--list") { console.log(JSON.stringify(readManifest().map((r) => ({ id: r.id, title: r.title, path: r.path, bytes: r.bytes, removed: r.removed })), null, 2)); return; }
    else rest.push(a[i]);
  }
  opts.query = rest.join(" ");
  const out = await restore(opts);
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : { "not-found": 2, ambiguous: 3, partial: 3, elsewhere: 4 }[out.status] || 1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
