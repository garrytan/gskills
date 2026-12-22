#!/usr/bin/env node
// The private folder archive.mjs restores a snapshot into to test it, and the only code that deletes that folder.
// A watcher process runs restic. It reads a pipe from archive.mjs, so it notices when archive.mjs finishes, fails or is
// hard-killed; it then stops restic and deletes the folder. If the watcher dies too (power loss, a killed service),
// sweep() deletes the folder at the next --run.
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
// restic starts only once its process group is on record. If the watcher dies first, the pipe closes and it never starts.
const RESTIC = 'read -r go && exec restic "$@" </dev/null';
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
const macBoot = () => { const r = spawnSync("sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }); return r.status === 0 && /^[0-9a-f-]{36}\n$/i.test(r.stdout) ? r.stdout.trim() : null; };
const machine = () => ({
  host: hostname(),
  boot: linux ? quiet(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) || null : macBoot(),
  pids: linux ? quiet(() => readlinkSync("/proc/self/ns/pid")) : null,
});

function exists(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; }
}

function running({ pid, start }) {
  if (!exists(pid) || (linux && procStat(pid)?.dead)) return false;
  const now = startOf(pid);
  return !now || !start || now === start;
}

// The system itself says whether a group has members. On Linux, processes that ended but weren't collected don't count.
function groupRunning({ pid, start }) {
  if (!exists(-pid)) return false;
  const now = startOf(pid);
  if (start && now && now !== start) return false;
  if (!linux) return true;
  const found = quiet(() => readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(procStat).filter((s) => s?.group === pid));
  return !found?.length || found.some((s) => !s.dead);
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
  const ok = r && r.tool === TOOL && /^[0-9a-f]{32}$/.test(r.token) && basename(file) === r.token + ".json" && typeof r.stage === "string" && isAbsolute(r.stage) && /^verify-[A-Za-z0-9]{6}$/.test(basename(r.stage)) && /^\d+$/.test(r.ino) && typeof r.host === "string" && isProcess(r.owner) && [r.watcher, r.restic].every((p) => p === null || (isProcess(p) && p.pid > 1));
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
  writeRecord(file, { tool: TOOL, token, stage, ino: String(lstatSync(stage, { bigint: true }).ino), ...machine(), owner: self(), watcher: null, restic: null });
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

// Deletes leftovers it can prove are safe to delete, and lists the rest. `base` is also searched for folders with this
// tool's marker whose record is lost or damaged.
export function sweep(registry, base) {
  const removed = [], kept = [], known = new Set();
  const here = machine();
  for (const n of quiet(() => readdirSync(registry)) || []) {
    if (!n.endsWith(".json")) continue;
    const file = join(registry, n);
    const rec = readRecord(file);
    if (!rec) { if (stat(file)) kept.push({ path: file, why: "this record can't be read, so the folder it names was left alone" }); continue; }
    known.add(rec.stage);
    const keep = (why) => kept.push({ path: rec.stage, why });
    if (!rec.boot || !here.boot) { keep("the system won't say whether it restarted since"); continue; }
    const rebooted = rec.boot !== here.boot;
    if (rebooted && rec.host !== here.host) { keep("it was made on another machine"); continue; }
    if (!rebooted && rec.pids !== here.pids) { keep("it was made in another container, so this one can't tell whether it's still in use"); continue; }
    if (!(linux && rebooted) && (running(rec.owner) || (rec.watcher && running(rec.watcher)) || (rec.restic && groupRunning(rec.restic)))) continue;
    const why = discard(file);
    if (why) keep(why); else removed.push(rec.stage);
  }
  for (const n of (base && quiet(() => readdirSync(base))) || []) {
    const stage = quiet(() => join(realpathSync(base), n));
    if (/^verify-[A-Za-z0-9]{6}$/.test(n) && stage && !known.has(stage) && stat(stage)?.isDirectory() && stat(join(stage, MARK))?.isFile()) kept.push({ path: stage, why: "its record is missing or damaged" });
  }
  return { removed, kept };
}

async function stopGroup(group) {
  const send = (signal) => { if (groupRunning(group)) quiet(() => process.kill(-group.pid, signal)); };
  send("SIGINT");
  for (const end = Date.now() + STOP_GRACE_MS; Date.now() < end; await sleep(20)) if (!groupRunning(group)) return true;
  for (const end = Date.now() + STOP_GRACE_MS; Date.now() < end; await sleep(20)) { send("SIGKILL"); if (!groupRunning(group)) return true; }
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
    if (!stat(file)) return null;
    const restic = readRecord(file)?.restic;
    return restic && !(await stopGroup(restic)) ? "restic didn't stop" : discard(file);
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
  rec.watcher = self();
  let ending = false;
  const end = async () => {
    if (ending) return;
    ending = true;
    process.exit((!rec.restic || (await stopGroup(rec.restic))) && !discard(file) ? 0 : 1);
  };
  for (const s of SIGNALS) process.on(s, end);
  process.stdout.on("error", () => {});
  const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("close", end);
  input.on("line", (l) => {
    if (ending) return;
    const child = spawn("sh", ["-c", RESTIC, "sh", "restore", JSON.parse(l).restore, "--target", join(rec.stage, "data")], { detached: true, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-65536); });
    child.once("error", (e) => say({ code: 127, stderr: e.message }));
    if (!child.pid) return;
    const closed = new Promise((r) => child.once("close", r));
    child.once("exit", async (code) => {
      if (!(await stopGroup(rec.restic))) return end();
      await closed;
      if (ending) return;
      rec.restic = null;
      writeRecord(file, rec);
      say({ code: code ?? 1, stderr: code === 127 ? "ENOENT" : stderr });
    });
    rec.restic = { pid: child.pid, start: startOf(child.pid) };
    writeRecord(file, rec);
    child.stdin.end("go\n");
  });
  writeRecord(file, rec);
  say({ ready: true });
}

if (process.argv[1] && quiet(() => realpathSync(process.argv[1])) === SELF) await watch(process.argv[2]);
