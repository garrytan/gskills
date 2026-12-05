// Custody root, RAM run folders, the write guard and the coded output every
// custody command uses. Nothing here prints a value read from a custody file:
// every message is a fixed code plus numbers or identifiers this code made.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TMPFS_MAGIC = 0x01021994;
export const RUN_PREFIX = 'gskills-custody-';
export const PRIVATE_MAX_AGE_MS = 24 * 3600 * 1000;
export const CODE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = path.resolve(CODE_DIR, '..', '..');

export class CustodyError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}

export const fail = (code, extra) => {
  throw new CustodyError(code, extra);
};

const SAFE_VALUE = /^[A-Za-z0-9_.:\/-]{0,120}$/;
const SAFE_KEY = /^[a-z_]{1,32}$/;

// Only numbers, booleans and short identifier-shaped strings leave a command.
export function safeFields(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (!SAFE_KEY.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string' && SAFE_VALUE.test(v)) out[k] = v;
    else if (Array.isArray(v) && v.length <= 50 && v.every((x) => typeof x === 'string' && SAFE_VALUE.test(x))) out[k] = v;
  }
  return out;
}

export function emit(obj) {
  process.stdout.write(JSON.stringify({ ok: true, ...safeFields(obj) }) + '\n');
}

function emitError(code, extra, status) {
  const c = /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : 'INTERNAL';
  try {
    process.stderr.write(JSON.stringify({ error: c, ...safeFields(extra) }) + '\n');
  } catch {}
  process.exit(status);
}

export const isMain = (url) => !!process.argv[1] && url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

// Runs a command's main function. Any error that is not a CustodyError
// becomes INTERNAL with no message: a parse error on decrypted text would
// otherwise quote part of that text.
export function cli(main) {
  process.umask(0o077);
  const internal = () => emitError('INTERNAL', {}, 1);
  process.on('uncaughtException', internal);
  process.on('unhandledRejection', internal);
  Promise.resolve()
    .then(() => main(process.argv.slice(2)))
    .then(() => process.exit(0))
    .catch((e) => (e instanceof CustodyError ? emitError(e.code, e.extra, e.code === 'USAGE' ? 2 : 1) : internal()));
}

// Parses "<command> --flag value --switch". Unknown commands and flags are
// refused without echoing them.
export function args(argv, spec) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(spec, command)) fail('USAGE');
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z][a-z-]*)$/.exec(rest[i]);
    if (!m || !Object.hasOwn(spec[command], m[1]) || Object.hasOwn(flags, m[1])) fail('USAGE');
    if (spec[command][m[1]] === 'bool') flags[m[1]] = true;
    else if (i + 1 < rest.length) flags[m[1]] = rest[++i];
    else fail('USAGE');
  }
  return { command, flags };
}

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const randomId = (prefix) => prefix + crypto.randomBytes(8).toString('hex');

// mulberry32: a small seeded generator, so a split or a bootstrap repeats
// exactly from its seed.
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The custody root may sit on a mounted drive whose files all read as 644, so
// nothing here depends on file modes under it; the drive's own access setting
// guards it. Modes are enforced only for RAM run folders.
export function custodyRoot(env = process.env) {
  const root = env.GSKILLS_CUSTODY_ROOT;
  if (!root) fail('ROOT_UNSET');
  if (!path.isAbsolute(root)) fail('ROOT_NOT_ABSOLUTE');
  let st;
  try {
    st = fs.statSync(root);
  } catch {
    fail('ROOT_MISSING');
  }
  if (!st.isDirectory()) fail('ROOT_MISSING');
  return fs.realpathSync(root);
}

export function layout(root) {
  const keys = path.join(root, 'keys');
  const state = path.join(root, 'state');
  return {
    root,
    keys,
    identity: path.join(keys, 'identity.txt'),
    backup: path.join(keys, 'identity.backup.txt'),
    recipient: path.join(keys, 'recipient.txt'),
    salt: path.join(keys, 'salt'),
    sets: path.join(root, 'sets'),
    runs: path.join(root, 'runs'),
    logDir: path.join(root, 'log'),
    log: path.join(root, 'log', 'decryptions.jsonl'),
    state,
    counters: path.join(state, 'counters.json'),
    setupPin: path.join(state, 'setup-pin.json'),
    privateConfirmed: path.join(state, 'private-confirmed.json'),
    limits: path.join(root, 'config', 'limits.json'),
    outbox: path.join(root, 'outbox'),
    released: path.join(root, 'released'),
  };
}

export function ramBase(env = process.env) {
  const base = env.GSKILLS_CUSTODY_RAM || '/dev/shm';
  if (!path.isAbsolute(base)) fail('RAM_NOT_TMPFS');
  let type;
  try {
    type = fs.statfsSync(base).type;
  } catch {
    fail('RAM_NOT_TMPFS');
  }
  if (Number(type) !== TMPFS_MAGIC) fail('RAM_NOT_TMPFS');
  return fs.realpathSync(base);
}

// The real path a write would land on: the parent must exist and the target
// must not already be a symlink, so a link can't carry a write elsewhere.
function landing(target) {
  const abs = path.resolve(target);
  let parent;
  try {
    parent = fs.realpathSync(path.dirname(abs));
  } catch {
    fail('WRITE_PARENT_MISSING');
  }
  const real = path.join(parent, path.basename(abs));
  try {
    if (fs.lstatSync(real).isSymbolicLink()) fail('WRITE_SYMLINK');
  } catch (e) {
    if (e instanceof CustodyError) throw e;
  }
  return real;
}

export const inside = (child, dir) => {
  const rel = path.relative(dir, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function isRunDir(dir, env) {
  const base = ramBase(env);
  return path.dirname(dir) === base && path.basename(dir).startsWith(RUN_PREFIX);
}

export function guardPlaintextWrite(target, runDir, env = process.env) {
  const real = landing(target);
  const run = fs.realpathSync(runDir);
  if (!isRunDir(run, env) || !inside(real, run)) fail('WRITE_OUTSIDE_RAM');
  return real;
}

export function guardCustodyWrite(target, root) {
  const real = landing(target);
  if (!inside(real, root)) fail('WRITE_OUTSIDE_ROOT');
  return real;
}

export const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The Capy Drive mount can fail a call it was interrupted in, as happens after
// the age child exits: a rename returns EINTR, is left half done and its retry
// returns ENOENT, rmSync fails, and an appended write returns EIO. So custody
// never renames a file, removes single files with unlink, and tries a call
// that failed this way again.
const AGAIN = new Set(['EINTR', 'EIO', 'EAGAIN']);
const TRIES = 5;

export function again(fn) {
  for (let tries = 1; ; tries++) {
    try {
      return fn();
    } catch (e) {
      if (tries >= TRIES || !AGAIN.has(e?.code)) throw e;
      pause(50);
    }
  }
}

export function removeFile(file) {
  again(() => {
    try {
      fs.unlinkSync(file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  });
}

// Writes the file in place and reads it back. A run that dies part-way leaves
// a short file, which every reader of a custody file refuses. A target with a
// second hard link is refused before anything is cut, since writing in place
// would change the other link's file too.
export function writeCustodyFile(target, root, data) {
  const real = guardCustodyWrite(target, root);
  const bytes = Buffer.from(data);
  const { O_WRONLY, O_CREAT, O_NOFOLLOW } = fs.constants;
  for (let tries = 1; tries <= TRIES; tries++) {
    again(() => {
      const fd = fs.openSync(real, O_WRONLY | O_CREAT | O_NOFOLLOW, 0o600);
      try {
        if (fs.fstatSync(fd).nlink > 1) fail('WRITE_HARDLINK');
        fs.ftruncateSync(fd, 0);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
    if (again(() => fs.readFileSync(real)).equals(bytes)) return real;
    pause(50);
  }
  fail('WRITE_UNVERIFIED');
}

export function ensureDir(dir, root) {
  if (dir !== root && !inside(path.resolve(dir), root)) fail('WRITE_OUTSIDE_ROOT');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function makeRunDir(env = process.env) {
  const base = ramBase(env);
  const dir = path.join(base, randomId(RUN_PREFIX + 'r_'));
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

// Runners start in a process group of their own (setsid), so a run can stop
// everything a runner started, its children's children included.
export const SETSID = ['/usr/bin/setsid', '/bin/setsid'].find((f) => fs.existsSync(f));
export const killGroup = (pid) => {
  try {
    if (pid) process.kill(-pid, 'SIGKILL');
  } catch {}
};

// Removes a run folder and proves it is gone with test ! -e.
export function removeRunDir(dir, env = process.env) {
  if (!isRunDir(path.resolve(dir), env)) fail('NOT_A_RUN_DIR');
  fs.rmSync(dir, { recursive: true, force: true });
  const gone = spawnSync('test', ['!', '-e', dir], { stdio: 'ignore' }).status === 0;
  if (!gone) fail('CLEANUP_FAILED');
  return true;
}

export function readJson(file, missingCode, badCode = missingCode) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    fail(missingCode);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(badCode);
  }
}

export function requirePrivate(root, now = Date.now()) {
  const f = layout(root).privateConfirmed;
  const v = readJson(f, 'PRIVATE_UNCONFIRMED');
  const t = Date.parse(v?.checked_at);
  if (v?.visibility !== 'private' || !Number.isFinite(t)) fail('PRIVATE_UNCONFIRMED');
  if (now - t > PRIVATE_MAX_AGE_MS || t > now + 60_000) fail('PRIVATE_STALE');
}

// confirm-private records what the operator read from the hosting service.
// It is an attestation, not a check the code can make by itself.
async function main(argv) {
  const { flags } = args(argv, { 'confirm-private': { visibility: 'str' } });
  const root = custodyRoot();
  if (flags.visibility !== 'private') fail('NOT_PRIVATE');
  ensureDir(layout(root).state, root);
  writeCustodyFile(layout(root).privateConfirmed, root, JSON.stringify({ visibility: 'private', checked_at: new Date().toISOString() }) + '\n');
  emit({ visibility: 'private' });
}

if (isMain(import.meta.url)) cli(main);
