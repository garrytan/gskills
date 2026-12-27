import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { followPaths, writePendingNotices } from '../follow/follows.mjs';
import { GskillsError } from './errors.mjs';
import { digestAt, keepUnless, keptEditsFolder, moveFolder, swapFolder } from './install-run.mjs';
import { isPidAlive, lockHeld, lockIdentity, savedStart } from './lock-holder.mjs';
import { homeCommand, JUNK, readJson, sha256, shellQuote, writeFileAtomic } from './util.mjs';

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
  mode: 'deterministic',
  updates: null,
  updates_source: null,
  openclaw_index: 'auto',
  soak_hours: 24,
  interval_hours: 6,
  discovery_roots: [],
  auto_adopt_discovered: false,
});

// Settings and records of the background merges gskills used to start.
export const REMOVED_SYNC_MODES = new Set(['staged-dispatch', 'auto-dispatch']);
const REMOVED_CONFIG_KEYS = ['daily_cap_attempts', 'daily_cap_usd', 'dispatch_cmd', 'adapter'];
const REMOVED_QUEUE_KEYS = ['original_kind', 'approval_stalled', 'local_only_redacted', 'attempts'];

const BACKGROUND_MERGES_STOPPED = 'gskills no longer starts Claude or another agent in the background to merge updates into skills you edited. Your edits stay, and an update that clashes with one now waits for you. To settle those, ask your agent to run ';

// What gskills does about a new version: off (nothing), notify (says so, installs
// nothing) or auto (a scheduled job installs it). config.mode carries the same
// choice in the words an older gskills reads, so going back to one never makes
// updates automatic.
export const UPDATE_MODES = ['off', 'notify', 'auto'];
const MODE_FOR_OLDER = { off: 'check-only', notify: 'check-only', auto: 'deterministic' };
const OFF_SWITCHES = ['GSKILLS_UPDATE_CHECK', 'GSKILLS_AUTO_UPDATE'];

export const channelName = (name) => (name === 'latest' ? 'main' : name);
export const updatesSwitchedOff = (env) => OFF_SWITCHES.filter((name) => String(env?.[name] ?? '').toLowerCase() === 'off');

// The choice this state holds, or null when there is none yet or an older
// gskills changed the mode since.
export function chosenUpdateMode({ config }) {
  return UPDATE_MODES.includes(config.updates) && MODE_FOR_OLDER[config.updates] === config.mode
    ? { mode: config.updates, source: config.updates_source ?? 'user' } : null;
}

// The choice that keeps what an install without one does today. "assumed" means
// nothing says what the person wants: an install without a job and without a
// recorded reason was made with an opt-out, or in CI.
export function inferUpdateMode(state, { fresh = false, scheduled = false, jobGone = false } = {}) {
  const { schedule, config } = state;
  if (schedule?.removed_at) return { mode: 'off', source: 'kept' };
  if (config.mode === 'check-only') return { mode: 'notify', source: 'kept' };
  if (scheduled) return { mode: 'auto', source: 'kept' };
  if (schedule?.enabled) return { mode: jobGone ? 'off' : 'auto', source: 'kept' };
  if (fresh) return { mode: 'notify', source: 'default' };
  return { mode: schedule ? 'notify' : 'off', source: 'assumed' };
}

// What happens now: an off switch in the environment or the disabled file wins
// over the choice, which stays recorded.
export function updateMode(paths, env = process.env, state = readSyncState(paths, env)) {
  const chosen = chosenUpdateMode(state) ?? inferUpdateMode(state);
  const switches = updatesSwitchedOff(env);
  if (switches.length) return { mode: 'off', source: 'env', chosen, switches };
  if (fs.existsSync(syncPaths(paths, env).disabledFile)) return { mode: 'off', source: 'user', chosen, switches };
  return { ...chosen, chosen, switches };
}

export function recordUpdateMode(config, mode, source) {
  Object.assign(config, { updates: mode, updates_source: source, mode: MODE_FOR_OLDER[mode] });
}

function usedBackgroundMerges(raw) {
  return Boolean(raw?.daily_dispatch?.date || raw?.config?.mode === 'auto-dispatch' || raw?.config?.dispatch_cmd || raw?.config?.adapter);
}

function withoutBackgroundMerges(config) {
  const next = Object.fromEntries(Object.entries(config).filter(([k]) => !REMOVED_CONFIG_KEYS.includes(k)));
  if (REMOVED_SYNC_MODES.has(next.mode)) next.mode = DEFAULT_SYNC_CONFIG.mode;
  return next;
}

// A clash that a failed background merge handed to the person is an ordinary
// clash again: an agent can resolve it with sync --context.
function normalizeQueueItem(item) {
  if (!item?.approval_stalled && !['max_attempts_exceeded', 'local_only_redacted'].includes(item?.kind)) return { ...item };
  const next = Object.fromEntries(Object.entries(item).filter(([k]) => !REMOVED_QUEUE_KEYS.includes(k)));
  return { ...next, kind: item.original_kind ?? 'merge_clash', human_only: false };
}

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
    pending_runtime_upgrade: null,
    in_progress_sync_id: null,
    in_progress_commit: null,
    observed_targets: {},
    acknowledged_shadows: {},
    pending_queue: [],
    schedule: null,
    run_log: null,
  };
}

export function normalizeSyncState(raw) {
  const base = defaultSyncState();
  if (!raw || typeof raw !== 'object') return base;
  const { daily_dispatch: _removed, ...kept } = raw;
  return {
    ...base,
    ...kept,
    schema_version: SYNC_STATE_SCHEMA,
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    config: {
      ...DEFAULT_SYNC_CONFIG,
      ...(raw.config && typeof raw.config === 'object' ? withoutBackgroundMerges(raw.config) : {}),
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
    pending_queue: Array.isArray(raw.pending_queue) ? raw.pending_queue.map(normalizeQueueItem) : [],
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

// Classifies whether an install receipt was pinned to an explicit commit/manifest
// (separate from state.openclaw_pins). Legacy release receipts predating the
// commit_pinned field are classified as 'legacy_ambiguous' so scheduled sync
// defaults conservatively to check-only until a channel is explicitly configured.
export function isCommitPinnedReceipt(receipt) {
  const src = receipt?.source;
  if (!src || typeof src !== 'object') return 'unpinned';
  if (src.commit_pinned === true || src.pinned === true || Boolean(src.expect_commit || src.expect_manifest)) return 'pinned';
  if (src.commit_pinned === false) return 'unpinned';
  if (src.kind === 'release') return 'legacy_ambiguous';
  return 'unpinned';
}

// Why automatic updates leave this install as it is, with the command that ends
// it, or null when nothing holds them back. off: the person switched updates off
// with a variable or the disabled file. Otherwise a pin holds them back.
export function pausedUpdates(paths, env = process.env) {
  const receipt = readJson(paths.receipt, null);
  const syncState = readSyncState(paths, env);
  const { config } = syncState;
  const chosen = chosenUpdateMode(syncState);
  if (chosen?.mode === 'off' && chosen.source !== 'assumed') return null;
  const reasons = [];
  const settings = [];
  const steps = [];
  const pin = config.track_channel_explicit ? 'unpinned' : isCommitPinnedReceipt(receipt);
  if (pin !== 'unpinned') {
    const src = receipt.source;
    const at = src.tag ?? src.commit?.slice(0, 12) ?? 'its release';
    reasons.push(pin === 'pinned' ? 'this install is pinned to ' + at + (src.expect_commit || src.expect_manifest ? ' (--expect-commit)' : '') : 'the record of ' + at + ' does not say whether it may update by itself');
    settings.push('--channel ' + (config.channel ?? 'stable'));
  }
  if (settings.length) steps.push(homeCommand(paths, env, 'sync config ' + settings.join(' ')));
  const { disabledFile } = syncPaths(paths, env);
  const switches = updatesSwitchedOff(env);
  const off = switches.length > 0 || fs.existsSync(disabledFile);
  if (fs.existsSync(disabledFile)) {
    reasons.push(disabledFile + ' exists');
    steps.push('rm ' + shellQuote(disabledFile));
  }
  for (const name of switches) {
    reasons.push(name + '=off is set');
    steps.push('unset ' + name);
  }
  if (!reasons.length) return null;
  const resume = steps.join(' && ');
  const says = (off ? 'updates are off: ' : 'automatic updates are paused: ') + reasons.join(', and ') + (off ? '. To turn them on: ' : '. To end this: ') + resume;
  return { reasons, resume, off, says, message: says[0].toUpperCase() + says.slice(1) };
}

// Strict read for mutating state transitions: missing file yields defaults,
// but an existing corrupt, unreadable, or symlinked state file fails closed
// so a parse error never silently wipes origin, or pending_queue.
function readSyncStateStrict(paths, env = process.env) {
  const sp = syncPaths(paths, env);
  const lst = fs.lstatSync(sp.stateFile, { throwIfNoEntry: false });
  if (!lst) return { current: defaultSyncState(), usedMerges: false };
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
  return { current: normalizeSyncState(parsed), usedMerges: usedBackgroundMerges(parsed) };
}

export { isPidAlive };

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
  if (!lockHeld(pid, st.mtimeMs, savedStart(holder))) {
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
      const staleGuard = !st || (parsed?.pid && !lockHeld(Number(parsed.pid), st.mtimeMs)) || (now - st.mtimeMs > 10_000);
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

export function acquireSyncLock(paths, env = process.env, { mode = 'sync', token = randomBytes(16).toString('hex'), homeCmd = null, ttlMs = SYNC_LOCK_TTL_MS, now = () => Date.now() } = {}) {
  const sp = syncPaths(paths, env);
  const lockFile = sp.syncLock;
  fs.mkdirSync(paths.gskills, { recursive: true });
  const payload = JSON.stringify({
    ...lockIdentity(),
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
    ...lockIdentity(),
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
    const { current, usedMerges } = readSyncStateStrict(paths, env);
    const prevRev = current.revision ?? 0;
    const draft = structuredClone(current);
    const res = mutator(draft);
    const next = normalizeSyncState(res && typeof res === 'object' ? res : draft);
    next.revision = prevRev + 1;
    writeFileAtomic(sp.stateFile, JSON.stringify(next, null, 2) + '\n', 0o600);
    if (usedMerges) {
      try { writePendingNotices(followPaths({ ...env, GSKILLS_HOME: paths.gskills }), [BACKGROUND_MERGES_STOPPED + homeCommand(paths, env, 'sync --context') + '.']); } catch {}
    }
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

// Runtime folders to keep: the one in use, the last verified one, and any that
// the records an older gskills left in journal/ name.
export function referencedGenerations(paths, env = process.env) {
  const refs = new Set([activeAppGeneration(paths), readSyncState(paths, env).last_verified_generation].filter(Boolean));
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  for (const f of list(paths.journalDir).flatMap((n) => (n.endsWith('.json') ? [n] : [path.join(n, 'journal.json')]))) {
    let text = '';
    try { text = fs.readFileSync(path.join(paths.journalDir, f), 'utf8'); } catch { continue; }
    for (const g of list(syncPaths(paths, env).generationsDir)) if (text.includes(g)) refs.add(g);
  }
  return refs;
}

// The digest of a runtime folder as gskills put it there, or as it was when an
// edit in it was last copied out.
export const generationRecord = (paths, name) => path.join(paths.gskills, 'app-generations', '.' + name + '.sha256');

function recordedGeneration(file) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const recorded = fs.readFileSync(file, 'utf8').trim();
  return /^[0-9a-f]{64}$/.test(recorded) ? recorded : null;
}

export function generationTreeDigest(root) {
  const entries = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        entries.push('L ' + r + ' ' + fs.readlinkSync(full));
      } else if (lst.isDirectory()) {
        entries.push('D ' + r);
        walk(full, r);
      } else if (lst.isFile() && !JUNK.has(name)) {
        entries.push('F ' + r + ' ' + (lst.mode & 0o777).toString(8) + ' ' + sha256(fs.readFileSync(full)));
      }
    }
  };
  walk(root, '');
  return sha256(entries.join('\n'));
}

export function generationVerified(genDir, sentinelFile, expectedDigest = null) {
  try {
    if (!fs.existsSync(path.join(genDir, 'install.mjs'))) return false;
    const recorded = recordedGeneration(sentinelFile);
    if (!recorded || (expectedDigest && recorded !== expectedDigest)) return false;
    return generationTreeDigest(genDir) === recorded;
  } catch {
    return false;
  }
}

// Copies out each runtime folder that is no longer in use and that someone
// changed since gskills last looked, and remembers what it copied.
export function keepGenerationEdits(paths, log) {
  const dir = path.join(paths.gskills, 'app-generations');
  const active = activeAppGeneration(paths);
  for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const recorded = e.isDirectory() && !e.name.startsWith('.') && e.name !== active && recordedGeneration(generationRecord(paths, e.name));
    if (!recorded) continue;
    const now = generationTreeDigest(path.join(dir, e.name));
    if (now === recorded) continue;
    keepUnless(paths, path.join(dir, e.name), () => false, log);
    writeFileAtomic(generationRecord(paths, e.name), now + '\n', 0o600);
  }
}

// Takes a runtime folder away, and into kept-edits when someone changed it or
// gskills has no record of what it put there. Returns whether it is gone.
export function retireGeneration(paths, name, log) {
  const full = path.join(paths.gskills, 'app-generations', name);
  const record = generationRecord(paths, name);
  const recorded = recordedGeneration(record);
  if (!recorded) {
    const kept = path.join(keptEditsFolder(paths, name), 'copy');
    moveFolder(paths, full, kept, log);
    log('gskills has no record of what it last put in ' + full + ', so it is now in ' + kept + '.');
  } else if (!swapFolder(paths, full, digestAt(full), null, { anyway: true, unchanged: (old) => generationTreeDigest(old) === recorded, log })) return false;
  fs.rmSync(record, { force: true });
  return true;
}

export function pruneGenerations(paths, env = process.env, { keepExtra = 2, log = () => {} } = {}) {
  const sp = syncPaths(paths, env);
  if (!fs.existsSync(sp.generationsDir)) return [];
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
      if (!retireGeneration(paths, e.name, log)) continue;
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
