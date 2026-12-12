// The decryption log: one JSON line per event, each hashed over the previous
// line's hash, so a rewritten or removed line breaks the chain. Lines hold
// only codes, opaque ids, counts and paths; every field is checked against a
// fixed shape before it is written, so no free text can enter.
import fs from 'node:fs';
import path from 'node:path';
import { again, args, canonical, cli, custodyRoot, emit, ensureDir, fail, isMain, layout, pause, randomId, readJson, removeFile, removeRunDir, sha256, writeCustodyFile } from './paths.mjs';

export const GENESIS = '0'.repeat(64);
export const KINDS = ['OPEN', 'CLOSE', 'SEAL', 'STAGED', 'RETIRE', 'SPENT', 'LOST', 'VERDICT', 'CLEAR', 'RESTORE', 'BACKUP'];
export const PURPOSES = ['author', 'canary', 'run', 'dry-run', 'leak-scan', 'publication-review', 'read'];
export const VERDICTS = ['PASS', 'FAIL', 'INSUFFICIENT_EVIDENCE', 'FIX_METHOD', 'NOT_REACHED', 'UNOPENED'];
export const REASONS = ['transcript', 'leak', 'provider', 'key-leak', 'key-lost', 'operator', 'crash'];
// The closed list of refusals a run's CLOSE may carry. Each is a refusal that
// came before any provider key was handed to the runner, so nothing was sent.
export const REFUSALS = ['SET_MISMATCH', 'SET_VERSION', 'RUNNER_PIN', 'BRIDGE_REFUSED', 'SKILL_TEXT_CHANGED'];
// The closed list of stop codes the bridge prints. A keyed start that failed
// passes its code on in its error and its CLOSE, or UNKNOWN for anything else.
export const BRIDGE_STOPS = ['ARMS_UNKNOWN', 'CANDIDATE_NOT_DESCENDANT', 'CANDIDATE_OTHER_SKILLS', 'CLEANUP_LEFT', 'COMMIT_MISSING', 'COST_UNKNOWN', 'DOCKER_BUSY', 'DOCKER_MISSING', 'FIXTURES_CLASH', 'FIXTURES_OVER_CAP', 'HOSTS_MIXED', 'HOST_IMAGE_MISSING', 'INPUT_FIELD', 'INTERNAL', 'JUDGE_MISSING', 'JUDGE_SAME_FAMILY', 'LEDGER_MISSING', 'LOCK_FAILED', 'METHOD_FAILURE', 'MODEL_NEVER', 'MODEL_NOT_ALLOWED', 'OUT_NOT_FRESH', 'PARENT_GONE', 'PLAN_OVER_BUDGET', 'PLAN_OVER_SENDS', 'PRICE_UNKNOWN', 'PROVIDER_PIN_REQUIRED', 'RAM_TOO_SMALL', 'RECORD_BAD', 'RECORD_MISSING', 'ROLE_NOT_ALLOWED', 'RUNNER_DIR', 'RUNNER_REFUSED', 'RUN_INCOMPLETE', 'SEALED_NOT_ALLOWED', 'SENDS_UNKNOWN', 'SETSID_MISSING', 'SET_BAD', 'SKILL_AT_BASE', 'SKILL_ATTRIBUTES', 'SKILL_LINK', 'SKILL_MISSING', 'SKILL_TOO_LARGE', 'STATUS_MISSING', 'TASKS_REFUSED', 'TASK_BAD', 'TRIAL_IMAGE_MISSING', 'USAGE', 'USERSIM_NOT_ALLOWED', 'WRAPPER_FAILED', 'WRAPPER_TIMEOUT'];
// The runner's own stop codes are checked against the pinned runner's list
// before they are written; the log holds them only in this shape: a failure
// code, or one of the record's findings that end a run incomplete. Its other
// findings, such as a safety line no sealed task claims, say what the set
// covers, so they stay UNKNOWN.
export const RECORD_STOPS = ['SESSIONS_MISSING', 'NO_GRADED_SESSIONS', 'LEAK_UNCHECKED'];
export const INCOMPLETE_REASONS = ['WRAPPER_EXIT', 'SESSIONS_MISSING', 'SAFETY_CELLS_MISSING', 'LEAK_UNCHECKED', 'NO_GRADED_SESSIONS', 'JUDGE_RECORD_MISSING', 'SESSION_UNGRADED', 'CELLS_MISSING'];
export const RUNNER_STOP = new RegExp('^(?:(?:E|CALIBRATION)_[A-Z0-9_]{1,40}|CAP_STOP|' + [...RECORD_STOPS, 'UNKNOWN'].join('|') + ')$');

export const ID = {
  case: /^c_[0-9a-f]{16}$/,
  set: /^s_[0-9a-f]{16}$/,
  request: /^[a-z0-9][a-z0-9-]{2,63}$/,
  name: /^[a-z0-9][a-z0-9-]{0,63}$/,
  model: /^[a-z0-9-]+\/[a-z0-9][a-z0-9.-]{0,63}$/,
  actor: /^[A-Za-z0-9-]{1,40}$/,
  hex64: /^[0-9a-f]{64}$/,
  keyed: /^hmac-sha256:[0-9a-f]{64}$/,
  ram: /^(pipe:[0-9a-f]{16}|\/[A-Za-z0-9_\/.-]{1,200})$/,
  time: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
};

const isInt = (v) => Number.isSafeInteger(v) && v >= 0;
const oneOf = (list) => (v) => list.includes(v);
const re = (r) => (v) => typeof v === 'string' && r.test(v);
const ids = (r) => (v) => Array.isArray(v) && v.length <= 10000 && v.every(re(r));
const sends = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) &&
  Object.entries(v).every(([m, per]) => ID.model.test(m) && per && typeof per === 'object' && !Array.isArray(per) && Object.entries(per).every(([c, n]) => ID.case.test(c) && isInt(n)));

const FIELDS = {
  seq: isInt,
  time: re(ID.time),
  actor: re(ID.actor),
  kind: oneOf(KINDS),
  purpose: oneOf(PURPOSES),
  request: re(ID.request),
  set: re(ID.set),
  skill: re(ID.name),
  family: re(ID.name),
  cases: ids(ID.case),
  ram: re(ID.ram),
  sends,
  gone: (v) => v === true,
  verdict: oneOf(VERDICTS),
  reason: oneOf(REASONS),
  refusal: oneOf(REFUSALS),
  stop: oneOf([...BRIDGE_STOPS, 'UNKNOWN']),
  incomplete_reason: oneOf(INCOMPLETE_REASONS),
  runner_stop: re(RUNNER_STOP),
  egress_network: (v) => typeof v === 'boolean',
  egress_probe: (v) => typeof v === 'boolean',
  caps: (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === 'case_bytes,set_bytes' && isInt(v.case_bytes) && isInt(v.set_bytes),
  digest: re(ID.keyed),
  ledger: (v) => v === null || re(ID.hex64)(v),
  missing: ids(ID.request),
  live: re(ID.hex64),
  request_sha256: re(ID.hex64),
  commit: re(/^[0-9a-f]{40}$/),
  wrapper_ended: (v) => typeof v === 'boolean',
  outputs: re(ID.hex64),
  pid: (v) => isInt(v) && v > 1,
  prev_hash: re(ID.hex64),
  hash: re(ID.hex64),
};
const NEEDS = {
  OPEN: ['purpose', 'set', 'ram'],
  CLOSE: ['purpose', 'set', 'ram', 'gone'],
  SEAL: ['set', 'skill', 'cases', 'digest', 'sends'],
  STAGED: ['set'],
  RETIRE: ['set', 'cases', 'reason'],
  SPENT: ['set', 'reason'],
  LOST: ['set', 'reason'],
  VERDICT: ['set', 'request', 'verdict'],
  CLEAR: ['set', 'reason'],
  RESTORE: ['ledger'],
  BACKUP: ['ledger'],
};

export function validateLine(line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) fail('LOG_FIELD');
  for (const [k, v] of Object.entries(line)) if (!Object.hasOwn(FIELDS, k) || !FIELDS[k](v)) fail('LOG_FIELD', { field: Object.hasOwn(FIELDS, k) ? k : 'unknown' });
  for (const k of ['seq', 'time', 'actor', 'kind', 'prev_hash', 'hash', ...(NEEDS[line.kind] ?? [])]) if (!Object.hasOwn(line, k)) fail('LOG_FIELD', { field: k });
  if (line.ledger === null && line.kind !== 'CLOSE') fail('LOG_FIELD', { field: 'ledger' });
  if (line.incomplete_reason !== undefined && line.stop !== 'RUN_INCOMPLETE') fail('LOG_FIELD', { field: 'incomplete_reason' });
  return line;
}

export const lineHash = (prev, body) => sha256(prev + '\n' + canonical(body));

export function parseLines(text) {
  return text.split('\n').filter(Boolean).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch {
      fail('CHAIN_BROKEN', { line: i + 1 });
    }
  });
}

export const openKey = (line) => (line.request ?? '-') + ' ' + line.ram;

// Checks every line's shape, sequence and hash, and pairs every OPEN with a
// CLOSE. Returns the head; open lists the OPENs that have no CLOSE yet.
export function verifyLines(lines) {
  let prev = GENESIS;
  const open = new Map();
  const openLines = new Map();
  lines.forEach((line, i) => {
    try {
      validateLine(line);
    } catch {
      fail('CHAIN_BROKEN', { line: i + 1 });
    }
    const { hash, ...body } = line;
    if (line.seq !== i + 1 || line.prev_hash !== prev || lineHash(prev, body) !== hash) fail('CHAIN_BROKEN', { line: i + 1 });
    const key = openKey(line);
    if (line.kind === 'OPEN') {
      if (open.has(key)) fail('CHAIN_BROKEN', { line: i + 1 });
      open.set(key, line.seq);
      openLines.set(key, line);
    }
    if (line.kind === 'CLOSE') {
      if (!open.has(key)) fail('CHAIN_BROKEN', { line: i + 1 });
      open.delete(key);
      openLines.delete(key);
    }
    prev = hash;
  });
  return { seq: lines.length, head: prev, open: [...open.values()], openLines };
}

export function readLog(root) {
  const file = layout(root).log;
  if (!fs.existsSync(file)) return [];
  return parseLines(fs.readFileSync(file, 'utf8'));
}

// The check before every decryption: the chain verifies and nothing is open.
export function requireCleanLog(root) {
  const lines = readLog(root);
  const v = verifyLines(lines);
  if (v.open.length) fail('OPEN_WITHOUT_CLOSE', { seq: v.open[0] });
  return { lines, ...v };
}

function holderAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// Clears a lock whose holder died. Every lock holds its pid and a random
// token, so its content names one holder only. One clearer per dead lock wins
// an exclusive claim named after that content, then deletes the lock only if
// it still holds exactly the dead content. Only the dead holder or the claim's
// winner could have removed it, so a live writer's lock is never deleted. Only
// the winner removes its claim. A clearer that dies holding a claim leaves the
// log locked (LOG_LOCKED) until the operator removes the claim by hand.
export function clearDeadLock(lock, held = readHeld(lock)) {
  if (!held || holderAlive(Number(held.split(' ')[0]))) return;
  const claim = lock + '.clear-' + sha256(held).slice(0, 32);
  try {
    fs.writeFileSync(claim, '', { mode: 0o600, flag: 'wx' });
  } catch {
    return;
  }
  try {
    if (readHeld(lock) === held) removeFile(lock);
  } finally {
    removeFile(claim);
  }
}

function readHeld(lock) {
  try {
    return fs.readFileSync(lock, 'utf8');
  } catch {
    return null;
  }
}

// Writes this writer's content into the lock it just created. If the write
// keeps failing, the lock is still empty and only this writer can know it is
// its own, so it removes it before giving up.
function takeLock(lock, fd, mine) {
  try {
    again(() => {
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, mine, 0);
    });
  } catch (e) {
    removeFile(lock);
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}

// Holds one lock file while fn runs. The lock is one exclusive create of the
// file holding the holder's pid and a random token; drive mounts refuse hard
// links, so it is never linked into place. A lock still empty between create
// and write counts as held, never as dead. A lock left by a process that died
// is cleared; a live holder is tried again every 100 ms, waits times, and then
// refused with code. When fn returns a promise, the lock is held until it settles.
function holdLock(lock, waits, code, fn) {
  const mine = process.pid + ' ' + randomId('x');
  for (let tries = 0; ; tries++) {
    try {
      takeLock(lock, fs.openSync(lock, 'wx', 0o600), mine);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    clearDeadLock(lock);
    if (tries >= waits) fail(code);
    pause(100);
  }
  const release = () => readHeld(lock) === mine && removeFile(lock);
  let out;
  try {
    out = fn();
  } catch (e) {
    release();
    throw e;
  }
  if (out instanceof Promise) return out.finally(release);
  release();
  return out;
}

// One log writer at a time, waiting up to about ten seconds for a live holder.
const withLock = (root, fn) => holdLock(path.join(layout(root).logDir, '.lock'), 100, 'LOG_LOCKED', fn);

// One command at a time that writes to the outbox or releases from it:
// author.mjs set and canary, log export and export.mjs release each hold this
// lock for their whole run, so a release never copies or removes files another
// command is still staging. A live holder is refused at once (CUSTODY_BUSY)
// instead of waited on; a lock left by a process that died is cleared.
export const withCustodyLock = (root, fn) => holdLock(path.join(layout(root).logDir, '.custody-lock'), 1, 'CUSTODY_BUSY', fn);

// Appends one line under the lock. An OPEN whose key is already open, or a
// CLOSE with no OPEN, is refused before anything is written, so the chain
// never breaks. A write that fails part-way is cut back to the log's size
// before it, so a failed append leaves the chain whole. check(lines, verified)
// runs on the lines just read, inside the lock, so a caller's own checks can't
// race another writer.
export function append(root, entry, actor, check) {
  ensureDir(layout(root).logDir, root);
  return withLock(root, () => {
    const lines = readLog(root);
    const v = verifyLines(lines);
    const { seq, head } = v;
    if (check) check(lines, v);
    if (entry.kind === 'OPEN' && v.openLines.has(openKey(entry))) fail('OPEN_ALREADY_OPEN');
    if (entry.kind === 'CLOSE' && !v.openLines.has(openKey(entry))) fail('CLOSE_WITHOUT_OPEN');
    const body = { ...entry, seq: seq + 1, time: new Date().toISOString(), actor, prev_hash: head };
    const line = { ...body, hash: lineHash(head, body) };
    validateLine(line);
    const fd = fs.openSync(layout(root).log, 'a', 0o600);
    const size = fs.fstatSync(fd).size;
    try {
      const bytes = Buffer.from(JSON.stringify(line) + '\n');
      again(() => {
        fs.ftruncateSync(fd, size);
        for (let at = 0; at < bytes.length; ) at += fs.writeSync(fd, bytes, at, bytes.length - at);
        fs.fsyncSync(fd);
      });
    } catch (e) {
      fs.ftruncateSync(fd, size);
      throw e;
    } finally {
      fs.closeSync(fd);
    }
    return line;
  });
}

export const DEFAULT_ACTOR = 'custodian';

export const actorOf = (env = process.env) => {
  const a = env.GSKILLS_CUSTODY_ACTOR;
  if (a === undefined || a === '') return DEFAULT_ACTOR;
  if (!ID.actor.test(a)) fail('ACTOR_UNSET');
  return a;
};

// The export is the log itself, which already holds no body and no plain
// digest, plus its head, staged in the outbox for export.mjs to release.
export function exportLog(root) {
  return withCustodyLock(root, () => {
    const lines = readLog(root);
    const { seq, head } = verifyLines(lines);
    const dir = ensureDir(path.join(layout(root).outbox, 'log'), root);
    writeCustodyFile(path.join(dir, 'log-export.jsonl'), root, lines.map((l) => JSON.stringify(l) + '\n').join(''));
    writeCustodyFile(path.join(dir, 'head.json'), root, JSON.stringify({ version: 1, seq, head }) + '\n');
    return { seq, head };
  });
}

// The head exported last time, kept outside custody, is the check that no
// complete lines were lost from the end: the log on disk must still hold that
// line with that hash.
export function checkPublished(lines, published) {
  if (!published || published.version !== 1 || !Number.isSafeInteger(published.seq) || published.seq < 0 || !ID.hex64.test(published.head ?? '')) fail('PUBLISHED_HEAD_BAD');
  if (published.seq === 0) {
    if (published.head !== GENESIS) fail('PUBLISHED_HEAD_BAD');
    return;
  }
  if (lines.length < published.seq || lines[published.seq - 1].hash !== published.head) fail('LOG_BEHIND_PUBLISHED', { published: published.seq, on_disk: lines.length });
}

// The pids of a run's bridge and wrapper, each leading its process group,
// named in its RAM folder.
const pidIn = (ram, name) => {
  try {
    return Number(fs.readFileSync(path.join(ram, name), 'utf8').trim());
  } catch {
    return 0;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

// Closes an OPEN whose process died (a crash, a kill, a machine that slept):
// removes its RAM folder if it is still there, proves it is gone and writes the
// CLOSE with the reason, so the recovery itself is on the record. It refuses
// while the run's run.mjs (its pid is on the OPEN), bridge or wrapper still
// runs, or while the wrapper's Docker listing is still in the folder, so
// nothing that may hold sealed text is forgotten: custody-clean comes first. A
// counted run's CLOSE says no copy was taken (ledger: null) with the live
// ledger's hash, like a failed copy, so runs stop until backup-ledger takes one.
export function resolveOpen(root, seq, reason, actor, env = process.env, live = null) {
  if (!['crash', 'operator'].includes(reason)) fail('USAGE');
  const { openLines } = verifyLines(readLog(root));
  const line = [...openLines.values()].find((l) => l.seq === seq);
  if (!line) fail('NOT_OPEN');
  if (line.pid && alive(line.pid)) fail('RUNNER_ALIVE', { ram: line.ram });
  if (line.ram.startsWith('/') && fs.existsSync(line.ram)) {
    if (['bridge.pid', 'wrapper.pid'].some((n) => pidIn(line.ram, n) > 1 && alive(-pidIn(line.ram, n)))) fail('RUNNER_ALIVE', { ram: line.ram });
    if (fs.existsSync(path.join(line.ram, 'out', 'runner', 'gskills-docker-before.json'))) fail('RUNNER_ORPHANED', { ram: line.ram });
    removeRunDir(line.ram, env);
  }
  if (line.ram.startsWith('/') && fs.existsSync(line.ram)) fail('CLEANUP_FAILED');
  const close = { kind: 'CLOSE', purpose: line.purpose, set: line.set, ram: line.ram, gone: true, reason, ...(line.purpose === 'run' ? { ledger: null, ...(live ? { live } : {}) } : {}) };
  if (line.request) close.request = line.request;
  return append(root, close, actor);
}

async function main(argv) {
  const { command, flags } = args(argv, { verify: { file: 'str', published: 'str' }, export: {}, resolve: { seq: 'str', reason: 'str' } });
  if (command === 'export') return emit(exportLog(custodyRoot()));
  if (command === 'resolve') {
    const seq = Number(flags.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) fail('USAGE');
    const root = custodyRoot();
    const { liveLedgerHash } = await import('./run.mjs');
    const line = resolveOpen(root, seq, flags.reason, actorOf(), process.env, liveLedgerHash(root));
    return emit({ seq: line.seq, closed: seq });
  }
  let lines;
  if (flags.file) {
    let text;
    try {
      text = fs.readFileSync(flags.file, 'utf8');
    } catch {
      fail('LOG_MISSING');
    }
    lines = parseLines(text);
  } else lines = readLog(custodyRoot());
  const v = verifyLines(lines);
  if (flags.published) checkPublished(lines, readJson(flags.published, 'PUBLISHED_HEAD_MISSING', 'PUBLISHED_HEAD_BAD'));
  if (v.open.length) fail('OPEN_WITHOUT_CLOSE', { seq: v.open[0] });
  emit({ seq: v.seq, head: v.head });
}

if (isMain(import.meta.url)) cli(main);
