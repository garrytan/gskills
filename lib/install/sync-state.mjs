import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { classifyJournal, readJournalTrusted } from './journal.mjs';
import { readJson, sha256, writeFileAtomic } from './util.mjs';

export const SYNC_STATE_SCHEMA = 1;
export const SYNC_LOCK_TTL_MS = 30 * 60 * 1000;
export const STATE_LOCK_TTL_MS = 15 * 1000;
export const RUN_LOG_MAX_PAIRS = 200;
export const RUN_LOG_MAX_BYTES = 256 * 1024;
const OBSERVED_TARGET_CAP = 64;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export const DEFAULT_SYNC_CONFIG = Object.freeze({
  origin: null,
  channel: null,
  mode: 'staged-dispatch',
  openclaw_index: 'auto',
  soak_hours: 24,
  daily_cap_attempts: 3,
  daily_cap_usd: 1.5,
  dispatch_cmd: null,
  interval_hours: 6,
  discovery_roots: [],
  auto_adopt_discovered: false,
});

function realOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function syncSleepMs(ms) {
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms); } catch {}
}

export function generationKey(effectiveRuntimeDigest, payloadDigest) {
  return sha256(String(effectiveRuntimeDigest ?? '') + ':' + String(payloadDigest ?? '')).slice(0, 12);
}

export function isValidSyncId(id) {
  return typeof id === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('..');
}

export function newSyncId() {
  return 'sync-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex');
}

export function syncPaths(paths, env = process.env) {
  const syncDir = path.join(paths.gskills, 'sync');
  const homeTag = sha256(realOrResolve(paths.gskills)).slice(0, 12);
  const runLogDir = (env?.GSKILLS_RUN_LOG_DIR && String(env.GSKILLS_RUN_LOG_DIR).trim()) || path.join(paths.home, '.local', 'state', 'gskills', 'run-logs');
  const cronJobName = 'gskills-sync-' + homeTag;
  return {
    root: syncDir,
    syncDir,
    stateFile: path.join(syncDir, 'state.json'),
    stateLock: path.join(syncDir, 'state.lock'),
    syncLock: path.join(paths.gskills, 'sync.lock'),
    disabledFile: path.join(syncDir, 'disabled'),
    freezeOpenclawIndex: path.join(syncDir, 'freeze-openclaw-index'),
    reexecMarker: path.join(syncDir, 'reexec-marker.json'),
    workDir: path.join(syncDir, 'work'),
    stagedDir: path.join(syncDir, 'staged'),
    evidenceDir: path.join(syncDir, 'evidence'),
    attemptsDir: path.join(syncDir, 'attempts'),
    generationsDir: path.join(paths.gskills, 'app-generations'),
    homeTag,
    runLogDir,
    cronJobName,
    runLogFile: path.join(runLogDir, cronJobName, 'runs.jsonl'),
  };
}

export function defaultSyncState() {
  return {
    schema_version: SYNC_STATE_SCHEMA,
    revision: 0,
    config: { ...DEFAULT_SYNC_CONFIG },
    last_checked_at: null,
    last_success_at: null,
    last_deep_doctor_at: null,
    last_sync_id: null,
    last_status: null,
    consecutive_failures: 0,
    backoff_until: null,
    last_verified_generation: null,
    openclaw_index_pending: false,
    rollback_hold: null,
    pending_runtime_upgrade: null,
    in_progress_sync_id: null,
    in_progress_commit: null,
    observed_targets: {},
    acknowledged_shadows: {},
    pending_queue: [],
    daily_dispatch: { date: null, attempts: 0, usd: 0 },
    schedule: null,
    run_log: null,
  };
}

export function normalizeSyncState(raw) {
  const base = defaultSyncState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    schema_version: SYNC_STATE_SCHEMA,
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    config: {
      ...DEFAULT_SYNC_CONFIG,
      ...(raw.config && typeof raw.config === 'object' ? raw.config : {}),
      discovery_roots: Array.isArray(raw.config?.discovery_roots)
        ? [...new Set(raw.config.discovery_roots.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim()))]
        : [],
      auto_adopt_discovered: Boolean(raw.config?.auto_adopt_discovered),
    },
    consecutive_failures: Number.isInteger(raw.consecutive_failures) && raw.consecutive_failures >= 0 ? raw.consecutive_failures : 0,
    openclaw_index_pending: Boolean(raw.openclaw_index_pending),
    pending_runtime_upgrade: raw.pending_runtime_upgrade && typeof raw.pending_runtime_upgrade === 'object' ? raw.pending_runtime_upgrade : null,
    in_progress_sync_id: typeof raw.in_progress_sync_id === 'string' && raw.in_progress_sync_id ? raw.in_progress_sync_id : null,
    in_progress_commit: typeof raw.in_progress_commit === 'string' && raw.in_progress_commit ? raw.in_progress_commit : null,
    observed_targets: raw.observed_targets && typeof raw.observed_targets === 'object' && !Array.isArray(raw.observed_targets) ? { ...raw.observed_targets } : {},
    acknowledged_shadows: raw.acknowledged_shadows && typeof raw.acknowledged_shadows === 'object' && !Array.isArray(raw.acknowledged_shadows) ? { ...raw.acknowledged_shadows } : {},
    pending_queue: Array.isArray(raw.pending_queue) ? raw.pending_queue.map((item) => ({ ...item })) : [],
    daily_dispatch: raw.daily_dispatch && typeof raw.daily_dispatch === 'object'
      ? { date: raw.daily_dispatch.date ?? null, attempts: Number(raw.daily_dispatch.attempts) || 0, usd: Number(raw.daily_dispatch.usd) || 0 }
      : { date: null, attempts: 0, usd: 0 },
  };
}

// Strictly read-only: never creates directories or files.
export function readSyncState(paths, env = process.env) {
  const sp = syncPaths(paths, env);
  try {
    const lst = fs.lstatSync(sp.stateFile, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return defaultSyncState();
    return normalizeSyncState(JSON.parse(fs.readFileSync(sp.stateFile, 'utf8')));
  } catch {
    return defaultSyncState();
  }
}

// Strict read for mutating state transitions: missing file yields defaults,
// but an existing corrupt, unreadable, or symlinked state file fails closed
// so a parse error never silently wipes rollback_hold, origin, or pending_queue.
function readSyncStateStrict(paths, env = process.env) {
  const sp = syncPaths(paths, env);
  const lst = fs.lstatSync(sp.stateFile, { throwIfNoEntry: false });
  if (!lst) return defaultSyncState();
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new GskillsError('GSKILLS_UNEXPECTED', sp.stateFile + ' is not a regular file; refusing to overwrite sync state.', {
      fix: 'Inspect or remove ' + sp.stateFile + ', then retry.',
      context: { file: sp.stateFile },
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(sp.stateFile, 'utf8'));
  } catch (e) {
    throw new GskillsError('GSKILLS_UNEXPECTED', sp.stateFile + ' is corrupt or unreadable; refusing to overwrite sync state.', {
      cause: e,
      fix: 'Inspect and repair or remove ' + sp.stateFile + ', then retry.',
      context: { file: sp.stateFile },
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GskillsError('GSKILLS_UNEXPECTED', sp.stateFile + ' must contain a JSON object; refusing to overwrite sync state.', {
      fix: 'Inspect and repair or remove ' + sp.stateFile + ', then retry.',
      context: { file: sp.stateFile },
    });
  }
  return normalizeSyncState(parsed);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

export function procStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx < 0) return null;
      const fields = stat.slice(closeIdx + 2).trim().split(/\s+/);
      return fields[19] ? String(fields[19]) : null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin' || process.platform === 'freebsd') {
    try {
      const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
      if (r.status === 0) {
        const out = String(r.stdout ?? '').trim();
        return out || null;
      }
    } catch {}
  }
  return null;
}

function inspectLockFile(lockFile, { ttlMs, now = Date.now(), corruptGraceMs = 5_000 } = {}) {
  let raw = null;
  let st = null;
  try {
    st = fs.lstatSync(lockFile, { throwIfNoEntry: false });
    if (!st) return { exists: false, reapable: false, holder: null, raw: null, stale_suspect: false };
    if (st.isSymbolicLink() || !st.isFile()) return { exists: true, reapable: false, holder: null, raw: null, stale_suspect: false, reason: 'non_regular' };
    raw = fs.readFileSync(lockFile, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return { exists: false, reapable: false, holder: null, raw: null, stale_suspect: false };
    throw e;
  }
  let holder = null;
  try { holder = JSON.parse(raw); } catch {}
  const pid = Number(holder?.pid);
  if (!holder || !Number.isInteger(pid) || pid <= 0) {
    const ageMs = now - st.mtimeMs;
    return { exists: true, reapable: ageMs > corruptGraceMs, holder: null, raw, stale_suspect: false, reason: 'corrupt' };
  }
  const alive = isPidAlive(pid);
  if (!alive) {
    return { exists: true, reapable: true, holder, raw, stale_suspect: false, reason: 'dead_pid' };
  }
  const storedStart = holder.proc_start_time ?? null;
  const liveStart = procStartTime(pid);
  if (storedStart && liveStart && String(storedStart) !== String(liveStart)) {
    return { exists: true, reapable: true, holder, raw, stale_suspect: false, reason: 'pid_recycled' };
  }
  const startedMs = Number.isFinite(Date.parse(holder.started_at)) ? Date.parse(holder.started_at) : st.mtimeMs;
  const ageMs = Math.max(0, now - startedMs);
  const staleSuspect = ttlMs > 0 && ageMs > ttlMs;
  return { exists: true, reapable: false, holder, raw, stale_suspect: staleSuspect, age_ms: ageMs, reason: staleSuspect ? 'live_over_ttl' : 'active' };
}

// Serializes stale-lock reaping behind an O_EXCL mutex so two concurrent
// contenders never unlink each other's freshly acquired lock.
function reapStaleLockSerialized(lockFile, expectedRaw, { ttlMs, now = Date.now() } = {}) {
  const reapGuard = lockFile + '.reap';
  const guardToken = randomBytes(8).toString('hex');
  const guardPayload = JSON.stringify({ pid: process.pid, started_at: new Date(now).toISOString(), token: guardToken }) + '\n';
  let gotGuard = false;
  try {
    fs.writeFileSync(reapGuard, guardPayload, { flag: 'wx', mode: 0o600 });
    gotGuard = true;
  } catch (e) {
    if (e?.code !== 'EEXIST') return false;
    try {
      const st = fs.lstatSync(reapGuard, { throwIfNoEntry: false });
      const raw = st?.isFile() ? fs.readFileSync(reapGuard, 'utf8') : null;
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch {}
      const staleGuard = !st || (parsed?.pid && !isPidAlive(Number(parsed.pid))) || (now - st.mtimeMs > 10_000);
      if (staleGuard) {
        const tomb = reapGuard + '.old-' + process.pid + '-' + randomBytes(4).toString('hex');
        try { fs.renameSync(reapGuard, tomb); fs.rmSync(tomb, { force: true }); } catch {}
      }
    } catch {}
    return false;
  }
  try {
    const fresh = inspectLockFile(lockFile, { ttlMs, now });
    if (fresh.exists && fresh.reapable && fresh.raw === expectedRaw) {
      fs.rmSync(lockFile, { force: true });
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (gotGuard) {
      try {
        const cur = JSON.parse(fs.readFileSync(reapGuard, 'utf8'));
        if (cur?.token === guardToken) fs.rmSync(reapGuard, { force: true });
      } catch {}
    }
  }
}

export function inspectSyncLock(paths, env = process.env, opts = {}) {
  const sp = syncPaths(paths, env);
  return inspectLockFile(sp.syncLock, { ttlMs: opts.ttlMs ?? SYNC_LOCK_TTL_MS, now: opts.now ?? Date.now() });
}

export function acquireSyncLock(paths, env = process.env, { mode = 'sync', token = randomBytes(16).toString('hex'), allowToken = null, homeCmd = null, ttlMs = SYNC_LOCK_TTL_MS, now = () => Date.now() } = {}) {
  const sp = syncPaths(paths, env);
  const lockFile = sp.syncLock;
  if (allowToken) {
    const info = inspectLockFile(lockFile, { ttlMs, now: now() });
    if (info.exists && !info.reapable && info.holder?.token === allowToken) {
      return { token: allowToken, inherited: true, release: () => {} };
    }
  }
  fs.mkdirSync(paths.gskills, { recursive: true });
  const payload = JSON.stringify({
    pid: process.pid,
    proc_start_time: procStartTime(process.pid),
    started_at: new Date(now()).toISOString(),
    mode,
    token,
  }) + '\n';
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
      let released = false;
      return {
        token,
        inherited: false,
        release: () => {
          if (released) return;
          released = true;
          try {
            const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
            if (cur?.token === token) fs.rmSync(lockFile, { force: true });
          } catch {}
        },
      };
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    const curNow = now();
    const info = inspectLockFile(lockFile, { ttlMs, now: curNow });
    if (!info.exists) continue;
    if (info.reapable) {
      const reaped = reapStaleLockSerialized(lockFile, info.raw, { ttlMs, now: curNow });
      if (!reaped) syncSleepMs(15);
      continue;
    }
    const h = info.holder ?? {};
    const fixCmd = typeof homeCmd === 'function' ? homeCmd('sync') : 'gskills sync';
    throw new GskillsError(
      'GSKILLS_SYNC_LOCK_BUSY',
      'Another gskills sync is running (pid ' + (h.pid ?? 'unknown') + ', mode ' + (h.mode ?? 'unknown') + ', started ' + (h.started_at ?? 'unknown') + (info.stale_suspect ? '; stale_suspect: live over 30m TTL' : '') + ').',
      {
        fix: 'Wait for process ' + (h.pid ?? 'unknown') + ' to finish, then run: ' + fixCmd,
        context: {
          lock: lockFile,
          holder_pid: h.pid ?? null,
          holder_mode: h.mode ?? null,
          holder_started_at: h.started_at ?? null,
          stale_suspect: info.stale_suspect,
        },
      },
    );
  }
  throw new GskillsError('GSKILLS_SYNC_LOCK_BUSY', 'Could not acquire sync lock ' + lockFile + ' after reaping attempts.', {
    fix: typeof homeCmd === 'function' ? homeCmd('sync') : 'gskills sync',
    context: { lock: lockFile },
  });
}

export function withStateLock(paths, env, fn) {
  const sp = syncPaths(paths, env);
  fs.mkdirSync(sp.syncDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(sp.syncDir, 0o700); } catch {}
  const token = randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    proc_start_time: procStartTime(process.pid),
    started_at: new Date().toISOString(),
    token,
  }) + '\n';
  let acquired = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      fs.writeFileSync(sp.stateLock, payload, { flag: 'wx', mode: 0o600 });
      acquired = true;
      break;
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    const curNow = Date.now();
    const info = inspectLockFile(sp.stateLock, { ttlMs: STATE_LOCK_TTL_MS, now: curNow });
    if (info.reapable) {
      const reaped = reapStaleLockSerialized(sp.stateLock, info.raw, { ttlMs: STATE_LOCK_TTL_MS, now: curNow });
      if (!reaped) syncSleepMs(15);
      continue;
    }
    syncSleepMs(25);
  }
  if (!acquired) {
    throw new GskillsError('GSKILLS_SYNC_LOCK_BUSY', 'Timed out waiting for sync state lock ' + sp.stateLock + '.', {
      fix: 'Wait a moment and retry the command.',
      context: { lock: sp.stateLock },
    });
  }
  try {
    return fn(sp);
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(sp.stateLock, 'utf8'));
      if (cur?.token === token) fs.rmSync(sp.stateLock, { force: true });
    } catch {}
  }
}

export function updateSyncState(paths, env, mutator) {
  return withStateLock(paths, env, (sp) => {
    const current = readSyncStateStrict(paths, env);
    const prevRev = current.revision ?? 0;
    const draft = structuredClone(current);
    const res = mutator(draft);
    const next = normalizeSyncState(res && typeof res === 'object' ? res : draft);
    next.revision = prevRev + 1;
    writeFileAtomic(sp.stateFile, JSON.stringify(next, null, 2) + '\n', 0o600);
    return next;
  });
}

export function observedTargetKey({ origin, tag = null, commit, manifestSha = null }) {
  return [String(origin ?? ''), String(tag ?? ''), String(commit ?? ''), String(manifestSha ?? '')].join('\0');
}

export function recordObservedTarget(paths, env, { origin, tag = null, commit, manifestSha = null, now = Date.now() }) {
  const key = observedTargetKey({ origin, tag, commit, manifestSha });
  let firstSeenAt = null;
  updateSyncState(paths, env, (st) => {
    const map = st.observed_targets ?? {};
    if (map[key]?.first_seen_at && Number.isFinite(Date.parse(map[key].first_seen_at))) {
      firstSeenAt = map[key].first_seen_at;
      map[key].last_seen_at = new Date(now).toISOString();
    } else {
      firstSeenAt = new Date(now).toISOString();
      map[key] = { first_seen_at: firstSeenAt, last_seen_at: firstSeenAt };
    }
    const entries = Object.entries(map);
    if (entries.length > OBSERVED_TARGET_CAP) {
      entries.sort((a, b) => (Date.parse(b[1]?.last_seen_at ?? b[1]?.first_seen_at ?? 0) || 0) - (Date.parse(a[1]?.last_seen_at ?? a[1]?.first_seen_at ?? 0) || 0));
      st.observed_targets = Object.fromEntries(entries.slice(0, OBSERVED_TARGET_CAP));
    } else {
      st.observed_targets = map;
    }
    return st;
  });
  return { key, first_seen_at: firstSeenAt, dwell_ms: Math.max(0, now - (Date.parse(firstSeenAt) || now)) };
}

function rotateRunLogIfNeeded(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  const lines = text.split('\n').filter((l) => l.trim());
  const maxLines = RUN_LOG_MAX_PAIRS * 2;
  if (lines.length <= maxLines && Buffer.byteLength(text, 'utf8') <= RUN_LOG_MAX_BYTES) return;
  let kept = lines.slice(-maxLines);
  while (kept.length > 2 && Buffer.byteLength(kept.join('\n') + '\n', 'utf8') > RUN_LOG_MAX_BYTES) {
    kept = kept.slice(2);
  }
  writeFileAtomic(file, kept.join('\n') + '\n', 0o600);
}

export function appendRunLog(paths, env, record) {
  const sp = syncPaths(paths, env);
  const dir = path.dirname(sp.runLogFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(sp.runLogFile, JSON.stringify(record) + '\n', { mode: 0o600 });
  rotateRunLogIfNeeded(sp.runLogFile);
  return sp.runLogFile;
}

export function startRunLog(paths, env, syncId, now = Date.now()) {
  return appendRunLog(paths, env, {
    runId: syncId,
    t: new Date(now).toISOString(),
    event: 'start',
  });
}

export function finishRunLog(paths, env, syncId, { ok, summary, errors = 0, code = null, exit_code = 0, status = null, now = Date.now() }) {
  const cleanSummary = String(summary || status || (ok ? 'ok' : 'failed')).replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || (ok ? 'ok' : 'failed');
  return appendRunLog(paths, env, {
    runId: syncId,
    t: new Date(now).toISOString(),
    event: 'finish',
    ok: Boolean(ok),
    summary: cleanSummary,
    errors: Number.isInteger(errors) && errors >= 0 ? errors : (ok ? 0 : 1),
    ...(code ? { code } : {}),
    exit_code,
    ...(status ? { status } : {}),
  });
}

export function activeAppGeneration(paths) {
  try {
    const lst = fs.lstatSync(paths.app, { throwIfNoEntry: false });
    if (!lst?.isSymbolicLink()) return null;
    const target = fs.readlinkSync(paths.app);
    const resolved = path.resolve(path.dirname(paths.app), target);
    const genRoot = path.resolve(paths.gskills, 'app-generations');
    const rel = path.relative(genRoot, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) return null;
    return rel;
  } catch {
    return null;
  }
}

export function referencedGenerations(paths, env = process.env) {
  const refs = new Set();
  const add = (g) => { if (typeof g === 'string' && /^[A-Za-z0-9._-]+$/.test(g)) refs.add(g); };
  add(activeAppGeneration(paths));
  const st = readSyncState(paths, env);
  add(st.last_verified_generation);
  add(st.rollback_hold?.generation);
  const addJournal = (j) => {
    if (!j || typeof j !== 'object') return;
    add(j.app_generation_before?.generation);
    add(j.app_generation_after?.generation);
    for (const t of j.touched ?? []) {
      if (t?.is_symlink && typeof t.symlink_target === 'string') {
        const m = /^(?:\.\/)?app-generations\/([A-Za-z0-9._-]+)$/.exec(t.symlink_target);
        if (m) add(m[1]);
      }
      if (t?.legacy_migrated_generation) add(t.legacy_migrated_generation);
    }
  };
  try { addJournal(readJournalTrusted(paths)); } catch {}
  try {
    if (fs.existsSync(paths.journalDir)) {
      for (const entry of fs.readdirSync(paths.journalDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.json')) {
          try { addJournal(readJson(path.join(paths.journalDir, entry.name), null)); } catch {}
        } else if (entry.isDirectory()) {
          const jFile = path.join(paths.journalDir, entry.name, 'journal.json');
          if (fs.existsSync(jFile)) {
            try { addJournal(readJson(jFile, null)); } catch {}
          }
        }
      }
    }
  } catch {}
  return refs;
}

export function pruneGenerations(paths, env = process.env, { keepExtra = 2 } = {}) {
  const sp = syncPaths(paths, env);
  if (!fs.existsSync(sp.generationsDir)) return [];
  if (classifyJournal(paths).state === 'untrusted') return [];
  const refs = referencedGenerations(paths, env);
  let entries = [];
  try {
    entries = fs.readdirSync(sp.generationsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => {
        const full = path.join(sp.generationsDir, e.name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { name: e.name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
  const unreferenced = entries.filter((e) => !refs.has(e.name));
  const toDelete = unreferenced.slice(keepExtra);
  const removed = [];
  for (const e of toDelete) {
    try {
      fs.rmSync(e.full, { recursive: true, force: true });
      fs.rmSync(path.join(sp.generationsDir, '.' + e.name + '.sha256'), { force: true });
      removed.push(e.name);
    } catch {}
  }
  return removed;
}

export function pruneWorkDirs(paths, env = process.env, { keep = 5 } = {}) {
  const sp = syncPaths(paths, env);
  const st = readSyncState(paths, env);
  const activeSyncIds = new Set((st.pending_queue ?? []).map((q) => q.sync_id).filter(Boolean));
  if (st.last_sync_id) activeSyncIds.add(st.last_sync_id);
  const removed = [];
  for (const dir of [sp.workDir, sp.attemptsDir, sp.evidenceDir, sp.stagedDir]) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => {
          const full = path.join(dir, e.name);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
          return { name: e.name, full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      continue;
    }
    const unreferenced = entries.filter((e) => !activeSyncIds.has(e.name));
    for (const e of unreferenced.slice(keep)) {
      try {
        fs.rmSync(e.full, { recursive: true, force: true });
        removed.push(e.full);
      } catch {}
    }
  }
  return removed;
}

export function isSyncStale(syncState, { now = Date.now() } = {}) {
  const intervalHours = Number(syncState?.config?.interval_hours) || 6;
  const maxGapMs = 2 * intervalHours * 3600 * 1000;
  const lastSuccessMs = syncState?.last_success_at ? Date.parse(syncState.last_success_at) : null;
  const consecutiveFailures = Number(syncState?.consecutive_failures) || 0;
  const gapStale = Number.isFinite(lastSuccessMs) && (now - lastSuccessMs) > maxGapMs;
  const streakFailing = consecutiveFailures >= 3;
  return {
    stale: gapStale || streakFailing,
    gap_stale: gapStale,
    streak_failing: streakFailing,
    consecutive_failures: consecutiveFailures,
    interval_hours: intervalHours,
    max_gap_ms: maxGapMs,
    age_ms: Number.isFinite(lastSuccessMs) ? Math.max(0, now - lastSuccessMs) : null,
  };
}
