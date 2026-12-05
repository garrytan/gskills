#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = ".gskills-scratch";
const DAY = 86400000;
const GB = 1073741824;

export function settings() {
  const num = (v, d) => (v != null && v !== "" && Number(v) > 0 ? Number(v) : d);
  return {
    dir: resolve(process.env.GSKILLS_SCRATCH_DIR || join(homedir(), ".cache", "gskills-scratch")),
    maxGB: num(process.env.GSKILLS_SCRATCH_MAX_GB, 20),
    maxAgeDays: num(process.env.GSKILLS_SCRATCH_MAX_AGE_DAYS, 3),
  };
}

function canonical(p) {
  let cur = resolve(p);
  const rest = [];
  while (!existsSync(cur) && dirname(cur) !== cur) { rest.unshift(cur.slice(dirname(cur).length).replace(/^[\\/]/, "")); cur = dirname(cur); }
  return join(realpathSync(cur), ...rest);
}

export function safeRoot(dir) {
  const d = resolve(dir);
  const real = canonical(d);
  const home = canonical(homedir());
  for (const x of [d, real]) {
    if (x === sep || x === home || x.split(sep).filter(Boolean).length < 2) return "refusing to use " + d + " as scratch space: pick a dedicated folder";
  }
  if (home.startsWith(real + sep)) return "refusing a scratch folder that contains the home folder: " + d;
  if (existsSync(d) && lstatSync(d).isSymbolicLink()) return "refusing a scratch folder that is a symlink: " + d;
  return null;
}

export function ensure(dir, task, { adopt = false } = {}) {
  const bad = safeRoot(dir);
  if (bad) throw new Error(bad);
  if (!existsSync(join(dir, MARKER))) {
    if (existsSync(dir) && readdirSync(dir).length && !adopt) throw new Error(dir + " already holds files and isn't marked as scratch space. Pick a new or empty folder, or check its contents and rerun with --adopt to make everything in it subject to cleanup");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, MARKER), "This folder is scratch space. Files older than the age limit are deleted.\n", { mode: 0o600 });
  }
  if (!task) return dir;
  if (!/^[\w.-]+$/.test(task) || task === "." || task === "..") throw new Error("task folder names use letters, digits, dots, dashes and underscores only");
  const p = join(dir, task);
  if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw new Error("refusing a task folder that is a symlink: " + p);
  mkdirSync(p, { recursive: true, mode: 0o700 });
  return p;
}

export function walk(dir) {
  const files = [], dirs = [];
  let dev;
  try { dev = lstatSync(dir).dev; } catch (err) { if (err.code === "ENOENT") return { files, dirs }; throw err; }
  const go = (d) => {
    let names;
    try { names = readdirSync(d); } catch (err) { if (err.code === "ENOENT") return; throw err; }
    for (const name of names) {
      const p = join(d, name);
      let st;
      try { st = lstatSync(p); } catch (err) { if (err.code === "ENOENT") continue; throw err; }
      if (st.isDirectory()) { if (st.dev === dev) { dirs.push({ path: p, mtime: st.mtimeMs }); go(p); } }
      else if (!(d === dir && name === MARKER)) files.push({ path: p, size: st.isSymbolicLink() ? 0 : st.size, mtime: st.mtimeMs });
    }
  };
  go(dir);
  return { files, dirs };
}

export function usage(dir, { now = Date.now() } = {}) {
  if (!existsSync(dir)) return { dir, exists: false, bytes: 0, files: 0 };
  const { files } = walk(dir);
  const bytes = files.reduce((a, f) => a + f.size, 0);
  const oldest = files.reduce((m, f) => Math.min(m, f.mtime), Infinity);
  return { dir, exists: true, bytes, gb: Math.round((bytes / GB) * 100) / 100, files: files.length, oldestDays: files.length ? Math.round(((now - oldest) / DAY) * 10) / 10 : null };
}

export function fsUse(path) {
  try {
    const s = statfsSync(path);
    const used = (s.blocks - s.bfree) * s.bsize, avail = s.bavail * s.bsize;
    return { path, usedPct: Math.round((used / (used + avail)) * 1000) / 10, freeGB: Math.round((avail / GB) * 10) / 10 };
  } catch {
    return null;
  }
}

export function clean(dir, { maxAgeDays, maxGB, fit = false, dryRun = false, now = Date.now() } = {}) {
  const bad = safeRoot(dir);
  if (bad) return { ok: false, error: bad };
  if (!existsSync(dir)) return { ok: true, removed: [], freedBytes: 0 };
  if (!existsSync(join(dir, MARKER))) return { ok: false, error: dir + " has no " + MARKER + " marker, so it may not be scratch space; run 'scratch-space.mjs path' once to mark it, or check the setting" };
  const { files, dirs } = walk(dir);
  files.sort((a, b) => a.mtime - b.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const cutoff = now - maxAgeDays * DAY;
  const gone = new Set(files.filter((f) => f.mtime < cutoff).map((f) => f.path));
  let left = files.filter((f) => !gone.has(f.path)).reduce((a, f) => a + f.size, 0);
  if (fit && left > maxGB * GB) {
    for (const f of files.filter((f) => !gone.has(f.path))) {
      if (left <= maxGB * GB) break;
      gone.add(f.path);
      left -= f.size;
    }
  }
  const removed = files.filter((f) => gone.has(f.path));
  if (!dryRun) {
    const touched = new Set();
    for (const f of removed) { try { unlinkSync(f.path); } catch (err) { if (err.code !== "ENOENT") throw err; } touched.add(dirname(f.path)); }
    for (const d of dirs.sort((a, b) => b.path.length - a.path.length)) {
      if (d.mtime >= cutoff && !touched.has(d.path)) continue;
      try { rmdirSync(d.path); touched.add(dirname(d.path)); } catch {}
    }
  }
  return { ok: true, dryRun, removed: removed.map((f) => f.path), freedBytes: removed.reduce((a, f) => a + f.size, 0), leftBytes: left, overCap: left > maxGB * GB };
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const cfg = settings();
  const has = (f) => rest.includes(f);
  if (cmd === "path") {
    try { console.log(ensure(cfg.dir, rest.find((a) => !a.startsWith("--")), { adopt: has("--adopt") })); return 0; } catch (err) { console.error(err.message); return 2; }
  }
  if (cmd === "usage") {
    const u = usage(cfg.dir);
    const tmp = fsUse(tmpdir());
    const out = { ...u, maxGB: cfg.maxGB, maxAgeDays: cfg.maxAgeDays, overCap: u.bytes > cfg.maxGB * GB, filesystem: fsUse(u.exists ? cfg.dir : homedir()), tmp };
    if (has("--json")) console.log(JSON.stringify(out, null, 2));
    else {
      console.log("Scratch: " + cfg.dir + (u.exists ? ": " + u.gb + " GB in " + u.files + " files, oldest " + (u.oldestDays ?? 0) + " days" : " (not created yet)"));
      console.log("Limits: " + cfg.maxGB + " GB, files older than " + cfg.maxAgeDays + " days are removed" + (out.overCap ? ". OVER THE SIZE LIMIT: run clean --fit" : ""));
      if (tmp) console.log("System temp " + tmp.path + ": " + tmp.usedPct + "% used, " + tmp.freeGB + " GB free" + (tmp.usedPct > 75 ? ". Nearly full: move large files out" : ""));
    }
    return out.overCap ? 1 : 0;
  }
  if (cmd === "clean") {
    let r;
    try { r = clean(cfg.dir, { maxAgeDays: cfg.maxAgeDays, maxGB: cfg.maxGB, fit: has("--fit"), dryRun: has("--dry-run") }); } catch (err) { console.error(err.message); return 2; }
    if (!r.ok) { console.error(r.error); return 2; }
    if (has("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      if (r.dryRun) for (const f of r.removed) console.log("would remove " + f);
      console.log((r.dryRun ? "Would remove " : "Removed ") + r.removed.length + " files (" + Math.round((r.freedBytes / GB) * 100) / 100 + " GB)" + (r.overCap ? "; still over the size limit, run clean --fit" : ""));
    }
    return 0;
  }
  console.error("usage: scratch-space.mjs path [task] [--adopt] | usage [--json] | clean [--dry-run] [--fit] [--json]");
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
