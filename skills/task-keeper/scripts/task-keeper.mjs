#!/usr/bin/env node
/**
 * task-keeper: nothing a task made is thrown away before a copy that was read
 * back and compared with the disk exists, and every task leaves a METHOD.md
 * saying what was done, why, from what, and how to do it again.
 *
 *   start <name> "<what was asked>"   make a tracked folder with a METHOD.md to fill in
 *   finish <name>                     refuse until METHOD.md is filled in, then copy now
 *   backup [<name>]                   copy and check what is not covered yet
 *   prune   (paths on stdin)          delete only files with a checked, current copy
 *   status [--check]                  what is kept, what is missing, and whether the last run was clean
 *   find <words>                      look through old tasks and their methods
 *   restore <name> [--to <dir>]       put a checked copy back on disk
 *   allow-delete on|off               let prune delete at all; off until you turn it on
 *
 * A copy counts only after it was read again and compared, byte for byte, with
 * the file on disk. Storage offline or a mismatch means nothing may be deleted.
 *
 * TASK_KEEPER_HOME         ledger, staging, default ~/.task-keeper
 * TASK_KEEPER_ROOT         the folder tasks work in, default $TMPDIR/task-keeper
 * TASK_KEEPER_BACKUP_DIR   where copies go, default $HOME/.task-keeper/copies
 * TASK_KEEPER_STORAGE      "folder" (default) or "s3" (uses the brain-storage store script)
 * TASK_KEEPER_PREFIX       top-level folder for copy keys, default "tasks"
 * TASK_KEEPER_IDLE_DAYS    days a file must be quiet before a run copies it, default 0
 * TASK_KEEPER_QUIET_MINUTES  minutes a task must be quiet before a run copies it, default 0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
// The bucket path reuses the brain-storage uploader, so one set of settings covers both.
const STORE = path.join(SKILL_DIR, '..', '..', 'brain-storage', 'scripts', 'store.mjs');

const HOME = path.resolve(process.env.TASK_KEEPER_HOME || path.join(os.homedir(), '.task-keeper'));
const ROOT = path.resolve(process.env.TASK_KEEPER_ROOT || path.join(os.tmpdir(), 'task-keeper'));
const BACKUP_DIR = path.resolve(process.env.TASK_KEEPER_BACKUP_DIR || path.join(HOME, 'copies'));
const STORAGE = (process.env.TASK_KEEPER_STORAGE || 'folder').toLowerCase();
const PREFIX = process.env.TASK_KEEPER_PREFIX || 'tasks';
const IDLE_DAYS = Number(process.env.TASK_KEEPER_IDLE_DAYS ?? 0);
const QUIET_MINUTES = Number(process.env.TASK_KEEPER_QUIET_MINUTES ?? 0);
const TODO = 'FILL THIS IN';
const LEDGER = path.join(HOME, 'ledger.json');

// Packages and build caches can be downloaded or built again, so they are never copied and may expire.
const RECREATABLE = /(^|\/)(node_modules|__pycache__|\.venv|venv|\.pytest_cache|\.ruff_cache|\.mypy_cache|\.turbo|\.next\/cache|\.npm|\.pnpm-store|pnpm-store|\.bun\/install|uv-?cache|\.cache\/(uv|pip|huggingface)|node-compile-cache)(\/|$)/;
const IGNORE = /(\.lock|\.pid|\.sock)$/;
// Keys and logins are never copied. They stay on disk and are listed by "status".
const SECRET_NAME = /(^|\/)(\.env(\.(?!example|sample|template)[^/]*)?|[^/]*env\.sh|id_(rsa|ed25519|ecdsa)|[^/]*\.(pem|p12|pfx|key|keychain-db)|\.netrc|\.git-credentials|\.pgpass|(credentials?|client_secret|secrets?|tokens?|cookies?|auth)[^/]*\.(json|txt|sqlite|db)|Cookies|Login Data)$/i;
const SECRET_TEXT = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{30}|sk-(?:ant-|proj-)[A-Za-z0-9_-]{40,}|\bgh[pousr]_[A-Za-z0-9]{36}|\bAKIA[0-9A-Z]{16}\b|\bxox[abp]-\d{8,}-[A-Za-z0-9-]{20,}/;

const now = () => new Date().toISOString();
const slugOk = (s) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s || '');
const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

function writeAtomic(file, text, mode) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, { mode: mode ?? 0o600 });
  fs.renameSync(tmp, file);
}
function load() {
  try {
    const doc = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    return { tasks: doc.tasks ?? {}, files: doc.files ?? {}, runs: doc.runs ?? [] };
  } catch {
    return { tasks: {}, files: {}, runs: [] };
  }
}
/**
 * Write the ledger, after reading it again while holding the lock, so a record
 * another command wrote a moment ago is kept instead of overwritten.
 */
function save(ledger) {
  acquireLock();
  try {
    const disk = load();
    const tasks = {};
    for (const name of new Set([...Object.keys(disk.tasks), ...Object.keys(ledger.tasks)])) {
      tasks[name] = { ...(disk.tasks[name] || {}), ...(ledger.tasks[name] || {}) };
    }
    const files = { ...disk.files, ...ledger.files };
    const runs = [];
    const seen = new Set();
    for (const r of [...disk.runs, ...ledger.runs]) {
      const k = JSON.stringify(r);
      if (seen.has(k)) continue;
      seen.add(k);
      runs.push(r);
    }
    const merged = { tasks, files, runs: runs.slice(-50) };
    Object.assign(ledger, merged);
    fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
    writeAtomic(LEDGER, JSON.stringify(merged, null, 1));
  } finally { releaseLock(); }
}

/* ---------------- one command at a time ----------------
 * The ledger is a single file that each command reads, edits and writes back.
 * Two commands running at once would each write their own copy and one record
 * would be lost, so copying, finishing, pruning and starting all take one
 * exclusive lock first, and each of them reads the ledger again once it holds it. */
const LOCK = path.join(HOME, 'ledger.lock');
const LOCK_WAIT_MS = Number(process.env.TASK_KEEPER_LOCK_WAIT_SECONDS ?? 120) * 1000;
const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* fall through */ } };

function lockHolder() {
  try { return JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch { return null; }
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  // A process that has exited but is not reaped yet still answers signal 0, so its
  // lock would never look stale. On Linux the state field says whether it is gone.
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
    if (state === 'Z' || state === 'X') return false;
  } catch { /* not Linux, or the process is gone */ }
  return true;
}
let lockDepth = 0;
function acquireLock() {
  const mine = lockHolder();
  if (mine && mine.pid === process.pid) { lockDepth += 1; return; } // finish calls backup
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(LOCK, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now() })); } finally { fs.closeSync(fd); }
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const held = lockHolder();
    let age = 0;
    try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch { /* gone already */ }
    // A lock whose process is gone, or a lock file left with no readable pid, is stale and may be cleared.
    if (held ? !alive(held.pid) : age > 5000) { fs.rmSync(LOCK, { force: true }); continue; }
    if (Date.now() > until) {
      throw new Error('Another task-keeper command' + (held && held.pid ? ' (pid ' + held.pid + ')' : '') + ' is still holding ' + LOCK + '. Let it finish, then run this again.');
    }
    sleep(50);
  }
}
function releaseLock() {
  if (lockDepth > 0) { lockDepth -= 1; return; }
  const held = lockHolder();
  if (held && held.pid === process.pid) fs.rmSync(LOCK, { force: true });
}
async function locked(fn) {
  acquireLock();
  try { return await fn(); } finally { releaseLock(); }
}
function withLock(fn) {
  acquireLock();
  try { return fn(); } finally { releaseLock(); }
}
function prepare() {
  for (const d of [HOME, path.join(HOME, 'staging'), path.join(HOME, 'methods')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  if (STORAGE === 'folder') fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  if (STORAGE === 's3' && !fs.existsSync(STORE)) throw new Error('TASK_KEEPER_STORAGE=s3 needs the brain-storage uploader at ' + STORE + '; install the brain-storage skill or use TASK_KEEPER_STORAGE=folder');
  fs.mkdirSync(ROOT, { recursive: true });
}
const deleteEnabled = () => fs.existsSync(path.join(HOME, 'delete-enabled'));

/* ---------------- storage ---------------- */
function storeRun(args) {
  const r = spawnSync(process.execPath, [STORE, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new Error('could not run the brain-storage uploader: ' + r.error.message);
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
async function upload(localPath, key) {
  if (STORAGE === 's3') {
    const r = storeRun(['put', localPath, key]);
    if (r.code !== 0) throw new Error('upload failed: ' + (r.err.trim().split('\n')[0] || 'exit ' + r.code));
    return;
  }
  const dest = path.join(BACKUP_DIR, key);
  if (!dest.startsWith(BACKUP_DIR + path.sep)) throw new Error('copy path escapes the backup folder: ' + key);
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.copyFileSync(localPath, dest);
}
async function download(key, destPath) {
  if (STORAGE === 's3') {
    const r = storeRun(['get', key]);
    if (r.code !== 0) throw new Error('read-back failed: ' + (r.err.trim().split('\n')[0] || 'exit ' + r.code));
    let saved = null;
    try { saved = JSON.parse(r.out).path; } catch {}
    if (!saved || !fs.existsSync(saved)) throw new Error('read-back did not say where the copy went');
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(saved, destPath);
    return;
  }
  const from = path.join(BACKUP_DIR, key);
  if (!from.startsWith(BACKUP_DIR + path.sep)) throw new Error('copy path escapes the backup folder: ' + key);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(from, destPath);
}

/* ---------------- the work folder ---------------- */
function statOf(rel) {
  try { return fs.lstatSync(path.join(ROOT, rel)); } catch { return null; }
}
function* walk(rel) {
  let list;
  try { list = fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }); } catch { return; }
  for (const e of list) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (RECREATABLE.test(r) || IGNORE.test(e.name)) continue;
    if (e.isSymbolicLink()) continue; // a link can point anywhere; it is never copied and never deleted
    if (e.isDirectory()) yield* walk(r);
    else if (e.isFile()) yield r;
  }
}
function looksSecret(rel, size) {
  if (SECRET_NAME.test(rel)) return true;
  if (size > 5e6 || size < 20) return false;
  try { return SECRET_TEXT.test(fs.readFileSync(path.join(ROOT, rel), 'latin1')); } catch { return true; }
}
const covered = (ledger, rel, st) => {
  const r = ledger.files[rel];
  return !!r && r.size === st.size && r.mtimeMs === String(st.mtimeMs);
};
function uncovered(ledger, name) {
  const out = [];
  for (const rel of walk(name)) {
    const st = statOf(rel);
    if (!st || !st.isFile()) continue;
    if (covered(ledger, rel, st)) continue;
    out.push({ rel, st });
  }
  return out;
}

/* ---------------- METHOD.md ---------------- */
const template = (name, asked) => [
  '# ' + name, '',
  '**Asked:** ' + asked,
  '**Started:** ' + now(), '',
  '## What came out', TODO + ': the finished files and where they were delivered.', '',
  '## Why we did it this way', TODO + ': the choices that mattered, what was rejected and why.', '',
  '## Where everything came from', TODO + ': inputs, links, accounts and versions. Never keys or passwords.', '',
  '## How to do it again', TODO + ': exact commands and steps, in order, that rebuild the result from this folder.', '',
  '## How it was checked', TODO + ': what was tested and what the result was.', '',
  '## What did not work, and what is still open', TODO + ': dead ends and loose ends.', ''].join('\n');

/** Keep a copy of a task's METHOD.md beside the ledger, so find still works after the work folder is gone. */
function keepMethod(name) {
  const own = path.join(ROOT, name, 'METHOD.md');
  if (!fs.existsSync(own)) return;
  fs.writeFileSync(path.join(HOME, 'methods', name + '.md'), fs.readFileSync(own), { mode: 0o600 });
}

/* ---------------- copying ---------------- */
async function copyFiles(ledger, name, files) {
  const total = { files: 0, bytes: 0, errors: [] };
  let kept = 0;
  const stamp = now().replace(/[-:.]/g, '').replace('Z', '') + '-' + crypto.randomBytes(2).toString('hex');
  for (const f of files) {
    if (looksSecret(f.rel, f.st.size)) { kept++; continue; }
    const abs = path.join(ROOT, f.rel);
    const key = [PREFIX, name, stamp, f.rel].join('/');
    try {
      const want = sha256File(abs);
      await upload(abs, key);
      const back = path.join(HOME, 'staging', 'check-' + crypto.randomBytes(4).toString('hex'));
      try {
        await download(key, back);
        if (sha256File(back) !== want) throw new Error('the copy does not match the file on disk');
      } finally { fs.rmSync(back, { force: true }); }
      const after = statOf(f.rel);
      if (!after || after.size !== f.st.size || after.mtimeMs !== f.st.mtimeMs) {
        throw new Error('the file changed while it was being copied; the next run will pick it up');
      }
      ledger.files[f.rel] = { task: name, size: f.st.size, mtimeMs: String(f.st.mtimeMs), sha256: want, key, verified: now() };
      total.files += 1;
      total.bytes += f.st.size;
      console.log(now(), name, f.rel, f.st.size + ' bytes', 'checked');
    } catch (e) {
      total.errors.push(name + ' ' + f.rel + ': ' + e.message);
      console.log(now(), 'FAILED', name, f.rel, e.message);
    }
  }
  if (kept) console.log(now(), name, kept + ' file(s) left out because they look like keys or logins');
  return total;
}

/* ---------------- commands ---------------- */
function start(name, asked) {
  if (!slugOk(name) || !asked) throw new Error('Use: start <name> "<what was asked>" (letters, digits, dot, dash)');
  prepare();
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  withLock(() => {
    const ledger = load();
    ledger.tasks[name] ??= { asked, created: now() };
    ledger.tasks[name].asked = asked;
    save(ledger);
  });
  const m = path.join(dir, 'METHOD.md');
  if (!fs.existsSync(m)) fs.writeFileSync(m, template(name, asked));
  console.log(dir);
}

async function run(names) {
  return locked(() => runLocked(names));
}

async function runLocked(names) {
  const ledger = load();
  const idle = Date.now() - IDLE_DAYS * 864e5;
  const quiet = Date.now() - QUIET_MINUTES * 6e4;
  const total = { files: 0, bytes: 0, errors: [] };
  const tasks = names.length ? names : fs.readdirSync(ROOT).filter((n) => { try { return fs.statSync(path.join(ROOT, n)).isDirectory(); } catch { return false; } }).sort();
  for (const name of tasks) {
    if (!slugOk(name)) { total.errors.push(name + ': not a task name'); continue; }
    let files = uncovered(ledger, name);
    const changed = (f) => Math.max(Number(f.st.mtimeMs), Number(f.st.ctimeMs));
    if (files.some((f) => changed(f) > quiet)) files = files.filter((f) => changed(f) < idle);
    if (!files.length) continue;
    keepMethod(name);
    const r = await copyFiles(ledger, name, files);
    total.files += r.files;
    total.bytes += r.bytes;
    total.errors.push(...r.errors);
    save(ledger);
  }
  ledger.runs.push({ started: now(), ended: now(), files: total.files, bytes: total.bytes, errors: total.errors });
  ledger.runs = ledger.runs.slice(-50);
  save(ledger);
  console.log(now(), 'done:', total.files, 'files,', total.bytes, 'bytes,', total.errors.length, 'problems');
  return total.errors.length ? 1 : 0;
}

async function finish(name) {
  if (!slugOk(name)) throw new Error('Use: finish <name>');
  prepare();
  const m = path.join(ROOT, name, 'METHOD.md');
  if (!fs.existsSync(m)) throw new Error('No METHOD.md in ' + path.join(ROOT, name));
  if (fs.readFileSync(m, 'utf8').includes(TODO)) throw new Error('METHOD.md still says "' + TODO + '". Fill it in: ' + m);
  await locked(async () => {
    const code = await runLocked([name]);
    if (code) throw new Error('the copy did not finish cleanly; nothing was marked done. Run backup again. See the lines above.');
    keepMethod(name);
    const ledger = load();
    ledger.tasks[name] ??= { asked: '', created: now() };
    ledger.tasks[name].finished = now();
    save(ledger);
  });
  console.log('Copied and checked: ' + name);
}

async function prune() {
  const bufs = [];
  for await (const b of process.stdin) bufs.push(b);
  if (!deleteEnabled()) {
    console.error('task-keeper: deletion is off. Nothing was deleted. Turn it on with: allow-delete on');
    console.log(0);
    return;
  }
  const paths = Buffer.concat(bufs).toString('utf8').split('\0');
  let n = 0;
  let kept = 0;
  await locked(async () => {
    // Read the ledger only after the lock is held, so a copy recorded a moment ago counts.
    const ledger = load();
    for (const raw of paths) {
      const abs = path.resolve(raw);
      if (!abs.startsWith(ROOT + path.sep)) { if (raw.trim()) kept += 1; continue; }
      const rel = abs.slice(ROOT.length + 1).split(path.sep).join('/');
      const st = statOf(rel);
      if (!st || !st.isFile()) { kept += 1; continue; }
      if (!RECREATABLE.test(rel) && !covered(ledger, rel, st)) { kept += 1; continue; }
      try {
        fs.unlinkSync(abs);
        ledger.files[rel].deleted = now(); // the record of the copy stays, so it can be restored
        n += 1;
      } catch { kept += 1; }
    }
    save(ledger);
  });
  console.error('task-keeper: deleted ' + n + ', kept ' + kept + ' without a checked copy');
  console.log(n);
}

async function restore(name, to) {
  if (!slugOk(name)) throw new Error('Use: restore <name> [--to <dir>]');
  const ledger = load();
  const rows = Object.entries(ledger.files).filter(([, r]) => r.task === name);
  if (!rows.length) throw new Error('No checked copy of ' + name + ' is recorded');
  const dest = path.resolve(to || path.join(ROOT, 'restored-' + name));
  for (const [rel, r] of rows) {
    const out = path.join(dest, rel);
    if (!out.startsWith(dest + path.sep)) throw new Error('copy path escapes the restore folder: ' + rel);
    await download(r.key, out);
    if (sha256File(out) !== r.sha256) throw new Error('the stored copy of ' + rel + ' is damaged');
  }
  console.log('Restored ' + rows.length + ' files to ' + dest);
}

function status(check) {
  const ledger = load();
  const last = ledger.runs.at(-1) ?? null;
  const s = {
    storage: STORAGE === 'folder'
      ? { where: BACKUP_DIR, warning: 'A folder on the same disk does not survive losing that disk. Set TASK_KEEPER_STORAGE=s3 to copy somewhere else.' }
      : { where: 'the bucket the brain-storage settings point at', warning: null },
    deletion: deleteEnabled() ? 'on, only for files with a checked copy' : 'off',
    root: ROOT,
    lastRun: last ? { ended: last.ended, files: last.files, bytes: last.bytes, errors: last.errors } : null,
    tasks: Object.keys(ledger.tasks).length,
    copies: { files: Object.keys(ledger.files).length, bytes: Object.values(ledger.files).reduce((a, r) => a + (r.size || 0), 0) },
    looksLikeKeys: fs.existsSync(ROOT) ? fs.readdirSync(ROOT).flatMap((d) => {
      const out = [];
      for (const rel of walk(d)) { const st = statOf(rel); if (st && st.isFile() && looksSecret(rel, st.size)) out.push(rel); }
      return out;
    }) : [],
    methodNotWritten: Object.keys(ledger.tasks).filter((n) => {
      try { return fs.readFileSync(path.join(ROOT, n, 'METHOD.md'), 'utf8').includes(TODO); } catch { return false; }
    }),
  };
  if (check) {
    const recent = ledger.runs.slice(-3);
    const bad = !last ? 'no copy run recorded yet'
      : recent.length === 3 && recent.every((r) => r.errors.length > 0) ? 'the last three copy runs all had problems: ' + last.errors.slice(0, 3).join('; ')
        : '';
    console.log(bad || 'ok');
    return bad ? 1 : 0;
  }
  console.log(JSON.stringify(s, null, 1));
  return 0;
}

function find(words) {
  const ledger = load();
  const w = words.map((x) => x.toLowerCase());
  for (const [name, t] of Object.entries(ledger.tasks)) {
    let m = '';
    try { m = fs.readFileSync(path.join(HOME, 'methods', name + '.md'), 'utf8'); }
    catch { try { m = fs.readFileSync(path.join(ROOT, name, 'METHOD.md'), 'utf8'); } catch {} }
    const hay = (name + ' ' + (t.asked || '') + ' ' + m).toLowerCase();
    if (w.every((x) => hay.includes(x))) console.log((t.created || '').slice(0, 10), name, '|', t.asked || 'no request recorded', '|', path.join(HOME, 'methods', name + '.md'));
  }
}

function allowDelete(on) {
  const f = path.join(HOME, 'delete-enabled');
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  if (on === 'on') { fs.writeFileSync(f, now() + '\n', { mode: 0o600 }); console.log('Deletion is on: prune will delete files that have a checked copy.'); return; }
  if (on === 'off') { fs.rmSync(f, { force: true }); console.log('Deletion is off.'); return; }
  throw new Error('Use: allow-delete on|off');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...a] = process.argv.slice(2);
  try {
    if (cmd === 'start') start(a[0], a.slice(1).join(' '));
    else if (cmd === 'finish') await finish(a[0]);
    else if (cmd === 'backup') { prepare(); process.exitCode = await run(a.filter((x) => !x.startsWith('--'))); }
    else if (cmd === 'prune') await prune();
    else if (cmd === 'restore') await restore(a[0], a[1] === '--to' ? a[2] : null);
    else if (cmd === 'status') process.exitCode = status(a.includes('--check'));
    else if (cmd === 'find' && a.length) find(a);
    else if (cmd === 'allow-delete') allowDelete(a[0]);
    else { console.error('start | finish | backup | prune | restore | status | find | allow-delete'); process.exitCode = 2; }
  } catch (e) { console.error(String(e.message || e)); process.exitCode = 1; }
}
