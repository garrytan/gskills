#!/usr/bin/env node
// The private folder archive.mjs restores a snapshot into to test it, and the only code that deletes that folder.
// restic runs under a watcher process in its own session. The watcher reads a pipe from archive.mjs, so it notices
// when archive.mjs finishes, fails or is hard-killed; it then stops restic and deletes the folder. If the watcher dies
// too (power loss, a killed container), sweep() deletes the folder at the next --run.
// A folder is deleted only when a record names it, its inode number matches the record, it holds the record's random
// token and every process that used it is gone. A folder's name proves nothing, and no link is followed.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SELF = realpathSync(fileURLToPath(import.meta.url));
const TOOL = "gskills archive-data test restore";
const MARK = ".gskills-test-restore";
// Not SIGHUP: a hangup kills archive.mjs the usual way and the watcher cleans up.
const SIGNALS = ["SIGINT", "SIGTERM"];
const STOP_GRACE_MS = 5000;
const linux = process.platform === "linux";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = (f) => { try { return f(); } catch { return null; } };
const stat = (p) => quiet(() => lstatSync(p));

function procStat(pid) {
  const s = quiet(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  if (!s) return null;
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return { dead: f[0] === "Z" || f[0] === "X", group: Number(f[2]), start: f[19] };
}

// Only Linux gives an exact start time. Elsewhere a reused process id keeps the folder until that process ends.
const startOf = (pid) => (linux && procStat(pid)?.start) || null;
const self = () => ({ pid: process.pid, start: startOf(process.pid) });
const machine = () => ({
  host: hostname(),
  boot: quiet(() => (linux ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8") : spawnSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).stdout).trim()) || null,
  pids: linux ? quiet(() => readlinkSync("/proc/self/ns/pid")) : null,
});

function exists(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

// Live processes in a process group, or null when that can't be found out.
function members(group) {
  if (!exists(-group)) return [];
  if (linux) return quiet(() => readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number).filter((pid) => { const s = procStat(pid); return s && s.group === group && !s.dead; }));
  const r = spawnSync("ps", ["-axo", "pid=,pgid="], { encoding: "utf8" });
  const found = r.status !== 0 ? [] : r.stdout.split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter(([pid, g]) => g === group && pid !== r.pid).map(([pid]) => pid);
  // The system says the group has members, so an empty list means ps can't be trusted.
  return found.length ? found : null;
}

function running({ pid, start }) {
  if (!exists(pid) || (linux && procStat(pid)?.dead)) return false;
  const now = startOf(pid);
  return !now || !start || now === start;
}

// A process id can't be given out again while its group has members, so a new process under the watcher's id means the group is gone.
function groupRunning({ pid, start }) {
  const now = startOf(pid);
  if (start && now && now !== start) return false;
  const left = members(pid);
  return !left || left.length > 0;
}

const sync = (path) => { const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } };

function writeRecord(file, rec) {
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(rec) + "\n", { mode: 0o600 });
  sync(tmp);
  renameSync(tmp, file);
  quiet(() => sync(dirname(file)));
}

const isProcess = (p) => p && Number.isSafeInteger(p.pid) && p.pid > 0 && (p.start === null || typeof p.start === "string");

function readRecord(file) {
  const s = stat(file);
  if (!s?.isFile() || s.uid !== process.getuid()) return null;
  const r = quiet(() => JSON.parse(readFileSync(file, "utf8")));
  const ok = r && r.tool === TOOL && /^[0-9a-f]{32}$/.test(r.token) && basename(file) === r.token + ".json" && typeof r.stage === "string" && isAbsolute(r.stage) && /^verify-[A-Za-z0-9]{6}$/.test(basename(r.stage)) && /^\d+$/.test(r.ino) && typeof r.host === "string" && isProcess(r.owner) && (r.watcher === null || (isProcess(r.watcher) && r.watcher.pid > 1));
  return ok ? r : null;
}

function create(base, registry) {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(realpathSync(base), "verify-"));
  const token = randomBytes(16).toString("hex");
  const file = join(registry, token + ".json");
  writeFileSync(join(stage, MARK), token + "\n", { flag: "wx", mode: 0o600 });
  mkdirSync(join(stage, "data"), { mode: 0o700 });
  sync(join(stage, MARK));
  quiet(() => sync(stage));
  writeRecord(file, { tool: TOOL, token, stage, ino: String(lstatSync(stage, { bigint: true }).ino), ...machine(), owner: self(), watcher: null });
  return { file, stage, data: join(stage, "data") };
}

function openFolders(dir) {
  const s = stat(dir);
  if (!s?.isDirectory()) return;
  chmodSync(dir, (s.mode & 0o7777) | 0o700);
  for (const n of readdirSync(dir)) openFolders(join(dir, n));
}

// Deletes the folder a record names. Returns null when it's gone, or why it was kept.
function discard(file) {
  const rec = readRecord(file);
  if (!rec) return "its record at " + file + " can't be read";
  const s = quiet(() => lstatSync(rec.stage, { bigint: true }));
  if (s) {
    if (!s.isDirectory() || String(s.ino) !== rec.ino || Number(s.uid) !== process.getuid()) return "something else is at that path now";
    const mark = join(rec.stage, MARK);
    const names = quiet(() => readdirSync(rec.stage));
    if (!names) return "it can't be read";
    if (names.length) {
      if (!stat(mark)?.isFile() || quiet(() => readFileSync(mark, "utf8").trim()) !== rec.token) return "it doesn't hold this tool's marker";
      if (names.some((n) => n !== MARK && n !== "data")) return "it holds files this tool didn't put there";
    }
    try {
      const data = join(rec.stage, "data");
      openFolders(data);
      rmSync(data, { recursive: true, force: true, maxRetries: 3 });
      rmSync(mark, { force: true });
      rmdirSync(rec.stage);
    } catch (e) { if (stat(rec.stage)) return "deleting it failed (" + e.code + ")"; }
  }
  try { rmSync(file, { force: true }); } catch (e) { return "it was deleted, but its record at " + file + " wasn't (" + e.code + ")"; }
  return null;
}

export function sweep(registry) {
  const removed = [], kept = [];
  const here = machine();
  for (const n of quiet(() => readdirSync(registry)) || []) {
    if (!n.endsWith(".json")) continue;
    const file = join(registry, n);
    const rec = readRecord(file);
    if (!rec) { if (stat(file)) kept.push({ path: file, why: "this record can't be read, so the folder it names was left alone" }); continue; }
    const sameBoot = Boolean(rec.boot) && rec.boot === here.boot;
    if (!sameBoot && rec.host !== here.host) { kept.push({ path: rec.stage, why: "it was made on another machine" }); continue; }
    const rebooted = Boolean(rec.boot && here.boot) && !sameBoot;
    if (!rebooted && rec.pids !== here.pids) { kept.push({ path: rec.stage, why: "it was made in another container, so this one can't tell whether it's still in use" }); continue; }
    if (!(linux && rebooted) && (running(rec.owner) || (rec.watcher && groupRunning(rec.watcher)))) continue;
    const why = discard(file);
    if (why) kept.push({ path: rec.stage, why }); else removed.push(rec.stage);
  }
  return { removed, kept };
}

async function stopGroup(group, except, known = () => []) {
  const left = () => { const m = members(group); return m && [...new Set([...m, ...known()])].filter((pid) => pid !== except); };
  const send = (signal) => { for (const pid of left() || known()) quiet(() => process.kill(pid, signal)); };
  send("SIGINT");
  for (const end = Date.now() + STOP_GRACE_MS; Date.now() < end; await sleep(20)) if (left()?.length === 0) return true;
  for (const end = Date.now() + STOP_GRACE_MS; Date.now() < end; await sleep(20)) { send("SIGKILL"); if (left()?.length === 0) return true; }
  return false;
}

function startWatcher(file) {
  const child = spawn(process.execPath, [SELF, file], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise((r) => { child.once("exit", r); child.once("error", r); });
  child.stdin.on("error", () => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => { const l = await lines.next().catch(() => ({ done: true })); return l.done ? null : quiet(() => JSON.parse(l.value)); };
  const ready = next();
  let closing = null;
  const close = async () => {
    child.stdin.end();
    await exited;
    if (child.pid && !(await stopGroup(child.pid))) return "restic didn't stop";
    return stat(file) ? discard(file) : null;
  };
  return {
    async restore(snapshot) {
      if (!(await ready)?.ready) return { code: 1, stderr: "the process that cleans up after the test restore didn't start" };
      child.stdin.write(JSON.stringify({ restore: snapshot }) + "\n");
      return (await next()) || { code: 1, stderr: "the process that cleans up after the test restore stopped" };
    },
    close: () => (closing ??= close()),
  };
}

// Restores into a new private folder, runs check(folder) on it, then deletes it whatever happened.
// `restore` replaces the watcher and restic when a caller supplies its own way to run commands.
export async function withTestRestore({ base, registry, snapshot, restore }, check) {
  let stopped = null, guard = null;
  const stop = (signal) => {
    if (stopped) return;
    stopped = signal;
    guard.close().then((why) => {
      console.error("stopped by " + signal + "; " + (why ? "the test restore at " + made.stage + " was not deleted: " + why : "the test restore was deleted") + "; the local copy is untouched");
      for (const s of SIGNALS) process.removeListener(s, stop);
      process.kill(process.pid, signal);
      // The first process in a container ignores its own signal.
      setTimeout(() => process.exit(signal === "SIGINT" ? 130 : 143), 200);
    });
  };
  if (!restore) for (const s of SIGNALS) process.on(s, stop);
  let made, value, why;
  try {
    made = create(base, registry);
    guard = restore ? { restore: (id) => restore(id, made.data), close: async () => discard(made.file) } : startWatcher(made.file);
    value = await check(await guard.restore(snapshot), made.data);
  } finally {
    if (guard) why = await guard.close();
    if (stopped) await new Promise(() => {});
    for (const s of SIGNALS) process.removeListener(s, stop);
  }
  return why ? { ok: false, error: "couldn't delete the test restore at " + made.stage + ": " + why } : value;
}

async function watch(file) {
  const rec = readRecord(file);
  if (!rec) process.exit(1);
  let ending = false, restic = null;
  const end = async () => {
    if (ending) return;
    ending = true;
    process.exit((await stopGroup(process.pid, process.pid, () => (restic?.pid && restic.exitCode === null && restic.signalCode === null ? [restic.pid] : []))) && !discard(file) ? 0 : 1);
  };
  for (const s of SIGNALS) process.on(s, end);
  process.stdout.on("error", () => {});
  const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("close", end);
  input.on("line", (l) => {
    if (ending) return;
    const child = restic = spawn("restic", ["restore", JSON.parse(l).restore, "--target", join(rec.stage, "data")], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-65536); });
    child.once("error", (e) => say({ code: 127, stderr: e.message }));
    child.once("close", (code) => say({ code: code ?? 1, stderr }));
  });
  writeRecord(file, { ...rec, watcher: self() });
  say({ ready: true });
}

if (process.argv[1] && quiet(() => realpathSync(process.argv[1])) === SELF) await watch(process.argv[2]);
