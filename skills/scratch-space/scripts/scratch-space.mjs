#!/usr/bin/env node
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = ".gskills-scratch";
const DAY = 86400000;
const GB = 1073741824;

function expand(p) {
  const s = String(p || "");
  return s === "~" ? homedir() : s.startsWith("~/") ? join(homedir(), s.slice(2)) : s;
}

export function settings() {
  const num = (name, v, d) => {
    if (v == null || v === "") return d;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(name + " must be a finite positive number (got " + JSON.stringify(v) + ")");
    return n;
  };
  return {
    dir: resolve(expand(process.env.GSKILLS_SCRATCH_DIR || join(homedir(), ".cache", "gskills-scratch"))),
    maxGB: num("GSKILLS_SCRATCH_MAX_GB", process.env.GSKILLS_SCRATCH_MAX_GB, 20),
    maxAgeDays: num("GSKILLS_SCRATCH_MAX_AGE_DAYS", process.env.GSKILLS_SCRATCH_MAX_AGE_DAYS, 3),
  };
}

function lstatOrNull(p) {
  try { return lstatSync(p); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

function canonical(p) {
  let cur = resolve(p);
  const rest = [];
  while (!lstatOrNull(cur) && dirname(cur) !== cur) { rest.unshift(cur.slice(dirname(cur).length).replace(/^[\\/]/, "")); cur = dirname(cur); }
  const lst = lstatOrNull(cur);
  if (lst?.isSymbolicLink() && !existsSync(cur)) return join(cur, ...rest);
  return join(realpathSync(cur), ...rest);
}

function hasValidMarker(dir) {
  const st = lstatOrNull(join(dir, MARKER));
  return Boolean(st && st.isFile() && !st.isSymbolicLink());
}

export function safeRoot(dir) {
  const d = resolve(dir);
  const dStat = lstatOrNull(d);
  if (dStat?.isSymbolicLink()) return "refusing a scratch folder that is a symlink: " + d;
  const real = canonical(d);
  const home = canonical(homedir());
  for (const x of [d, real]) {
    const root = parse(x).root || sep;
    const relSegs = x.slice(root.length).split(sep).filter(Boolean);
    if (x === root || x === home || relSegs.length < 2) return "refusing to use " + d + " as scratch space: pick a dedicated folder";
  }
  if (home.startsWith(real + sep)) return "refusing a scratch folder that contains the home folder: " + d;
  return null;
}

export function ensure(dir, task, { adopt = false } = {}) {
  const bad = safeRoot(dir);
  if (bad) throw new Error(bad);
  const markerPath = join(dir, MARKER);
  const mStat = lstatOrNull(markerPath);
  if (mStat && (!mStat.isFile() || mStat.isSymbolicLink())) {
    throw new Error(markerPath + " must be a regular file, not a symlink or directory");
  }
  if (!mStat) {
    if (existsSync(dir) && readdirSync(dir).length && !adopt) throw new Error(dir + " already holds files and isn't marked as scratch space. Pick a new or empty folder, or check its contents and rerun with --adopt to make everything in it subject to cleanup");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(markerPath, "This folder is scratch space. Files older than the age limit are deleted.\n", { flag: "wx", mode: 0o600 });
  }
  if (!task) return dir;
  if (!/^[\w.-]+$/.test(task) || task === "." || task === ".." || task === MARKER) throw new Error("task folder names use letters, digits, dots, dashes and underscores only");
  const p = join(dir, task);
  const pStat = lstatOrNull(p);
  if (pStat?.isSymbolicLink()) throw new Error("refusing a task folder that is a symlink: " + p);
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
      if (d === dir && name === MARKER) continue;
      const p = join(d, name);
      let st;
      try { st = lstatSync(p); } catch (err) { if (err.code === "ENOENT") continue; throw err; }
      if (st.isDirectory()) { if (st.dev === dev) { dirs.push({ path: p, mtime: st.mtimeMs }); go(p); } }
      else files.push({ path: p, size: st.isSymbolicLink() ? 0 : st.size, mtime: st.mtimeMs, ino: st.ino, dev: st.dev });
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
  if (!hasValidMarker(dir)) return { ok: false, error: dir + " has no valid " + MARKER + " marker file, so it may not be scratch space; run 'scratch-space.mjs path' once to mark it, or check the setting" };
  if (!(Number.isFinite(maxAgeDays) && maxAgeDays >= 0)) return { ok: false, error: "maxAgeDays must be a finite non-negative number" };
  if (!(Number.isFinite(maxGB) && maxGB >= 0)) return { ok: false, error: "maxGB must be a finite non-negative number" };
  const { files, dirs } = walk(dir);
  files.sort((a, b) => a.mtime - b.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const cutoff = now - maxAgeDays * DAY;
  const gone = new Set(files.filter((f) => f.mtime < cutoff).map((f) => f.path));
  const fitSelected = new Set();
  let left = files.filter((f) => !gone.has(f.path)).reduce((a, f) => a + f.size, 0);
  if (fit && left > maxGB * GB) {
    for (const f of files.filter((f) => !gone.has(f.path))) {
      if (left <= maxGB * GB) break;
      gone.add(f.path);
      fitSelected.add(f.path);
      left -= f.size;
    }
  }
  const planned = files.filter((f) => gone.has(f.path));
  let actualRemoved = planned;
  if (!dryRun) {
    const rootAbs = resolve(dir);
    const rootStat = lstatSync(rootAbs);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { ok: false, error: dir + " must be a real directory, not a symlink" };
    const rootDev = rootStat.dev;
    const safeChain = (targetPath, expectDir) => {
      const abs = resolve(targetPath);
      const rel = relative(rootAbs, abs);
      if (!rel || rel.startsWith("..") || rel === ".") return null;
      const parts = rel.split(sep).filter(Boolean);
      let curPath = rootAbs;
      for (let idx = 0; idx < parts.length; idx++) {
        curPath = join(curPath, parts[idx]);
        const st = lstatOrNull(curPath);
        if (!st || st.isSymbolicLink() || st.dev !== rootDev) return null;
        if (idx < parts.length - 1 && !st.isDirectory()) return null;
        if (idx === parts.length - 1) {
          if (expectDir ? !st.isDirectory() : st.isDirectory()) return null;
          return st;
        }
      }
      return null;
    };
    const touched = new Set();
    actualRemoved = [];
    for (const f of planned) {
      const cur = safeChain(f.path, false);
      if (!cur) continue;
      if (cur.ino !== f.ino || cur.dev !== f.dev) continue;
      if (fitSelected.has(f.path) ? cur.mtimeMs > f.mtime : cur.mtimeMs >= cutoff) continue;
      try {
        unlinkSync(f.path);
        actualRemoved.push(f);
        touched.add(dirname(f.path));
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
    }
    for (const d of dirs.sort((a, b) => b.path.length - a.path.length)) {
      if (d.mtime >= cutoff && !touched.has(d.path)) continue;
      if (!safeChain(d.path, true)) continue;
      try { rmdirSync(d.path); touched.add(dirname(d.path)); } catch {}
    }
  }
  const freedBytes = actualRemoved.reduce((a, f) => a + f.size, 0);
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  const actualLeft = Math.max(0, totalBytes - freedBytes);
  return { ok: true, dryRun, removed: actualRemoved.map((f) => f.path), freedBytes, leftBytes: dryRun ? left : actualLeft, overCap: (dryRun ? left : actualLeft) > maxGB * GB };
}

function main(argv) {
  const usageMsg = "usage: scratch-space.mjs path [task] [--adopt] | usage [--json] | clean [--dry-run] [--fit] [--days N] [--json]";
  if (argv.includes("--help") || argv.includes("-h")) { console.log(usageMsg); return 0; }
  const [cmd, ...rest] = argv;
  let cfg;
  try { cfg = settings(); } catch (err) { console.error(err.message); return 2; }
  if (cmd === "path") {
    let adopt = false, task;
    for (const a of rest) {
      if (a === "--adopt") adopt = true;
      else if (a.startsWith("-")) { console.error("unknown option " + a + "\n" + usageMsg); return 2; }
      else if (task === undefined) task = a;
      else { console.error("unexpected argument " + a + "\n" + usageMsg); return 2; }
    }
    try { console.log(ensure(cfg.dir, task, { adopt })); return 0; } catch (err) { console.error(err.message); return 2; }
  }
  if (cmd === "usage") {
    let json = false;
    for (const a of rest) {
      if (a === "--json") json = true;
      else { console.error("unknown option " + a + "\n" + usageMsg); return 2; }
    }
    const u = usage(cfg.dir);
    const tmp = fsUse(tmpdir());
    const out = { ...u, maxGB: cfg.maxGB, maxAgeDays: cfg.maxAgeDays, overCap: u.bytes > cfg.maxGB * GB, filesystem: fsUse(u.exists ? cfg.dir : homedir()), tmp };
    if (json) console.log(JSON.stringify(out, null, 2));
    else {
      console.log("Scratch: " + cfg.dir + (u.exists ? ": " + u.gb + " GB in " + u.files + " files, oldest " + (u.oldestDays ?? 0) + " days" : " (not created yet)"));
      console.log("Limits: " + cfg.maxGB + " GB, files older than " + cfg.maxAgeDays + " days are removed" + (out.overCap ? ". OVER THE SIZE LIMIT: run clean --fit" : ""));
      if (tmp) console.log("System temp " + tmp.path + ": " + tmp.usedPct + "% used, " + tmp.freeGB + " GB free" + (tmp.usedPct > 75 ? ". Nearly full: move large files out" : ""));
    }
    return out.overCap ? 1 : 0;
  }
  if (cmd === "clean") {
    let fit = false, dryRun = false, json = false, maxAgeDays = cfg.maxAgeDays;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--fit") fit = true;
      else if (a === "--dry-run") dryRun = true;
      else if (a === "--json") json = true;
      else if (a === "--days" || a === "--max-age-days") {
        if (i + 1 >= rest.length || rest[i + 1].startsWith("--")) { console.error(a + " needs a number\n" + usageMsg); return 2; }
        const rawDays = String(rest[++i]);
        if (!rawDays.trim()) { console.error(a + " needs a non-empty number\n" + usageMsg); return 2; }
        maxAgeDays = Number(rawDays);
        if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) { console.error(a + " must be a finite non-negative number"); return 2; }
      } else {
        console.error("unknown option " + a + "\n" + usageMsg);
        return 2;
      }
    }
    let r;
    try { r = clean(cfg.dir, { maxAgeDays, maxGB: cfg.maxGB, fit, dryRun }); } catch (err) { console.error(err.message); return 2; }
    if (!r.ok) { console.error(r.error); return 2; }
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      if (r.dryRun) for (const f of r.removed) console.log("would remove " + f);
      console.log((r.dryRun ? "Would remove " : "Removed ") + r.removed.length + " files (" + Math.round((r.freedBytes / GB) * 100) / 100 + " GB)" + (r.overCap ? "; still over the size limit, run clean --fit" : ""));
    }
    return 0;
  }
  console.error(usageMsg);
  return 2;
}

const isMain = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) process.exitCode = main(process.argv.slice(2));
