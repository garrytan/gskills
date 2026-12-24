// Fail-safe ledger under $GSKILLS_HOME/private/session-notified.json (mode 0600,
// dir 0700) that tracks recently surfaced SessionStart briefs and proactive
// alerts (mine, follow, held) so recurring wakes stay quiet when nothing is new.
// Stores only SHA-256 fingerprints, kinds, harnesses, UTC timestamps, and
// generated summary labels — never user-controlled skill names, raw prompts,
// file contents, paths, secrets, or personal data. Always fails open and never
// throws or blocks.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;
export const DEFAULT_QUIET_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_ENTRIES = 64;
export const MAX_LEDGER_BYTES = 256 * 1024;
export const VALID_HARNESSES = new Set(['claude-code', 'codex', 'hermes', 'openclaw']);
export const VALID_KINDS = new Set(['brief', 'mine', 'follow', 'held', 'sync', 'paused']);
export const LOCK_STALE_MS = 10_000;
export const LOCK_HARD_STALE_MS = 5 * 60_000;

const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;
const UTC_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SAFE_CODE_RE = /^GSKILLS_[A-Z0-9_]{1,48}$/;
const SAFE_SUMMARY_RE = /^[a-z0-9:._+,-]{1,96}$/i;
const GENERATED_SUMMARY_RE = /^(?:level-\d+:skills-\d+|mine:(?:GSKILLS_[A-Z0-9_]{1,48}|saved:\d+|notice)|follow:updates|held:codex:\d+|sync:(?:pending|staged|failing|stale|paused):\d+|brief|mine|follow|held|sync|paused)$/;
const OPAQUE_TOKEN_RE = /[A-Za-z0-9]{24,}/;
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const LOCK_ATTEMPTS = 5;
const LOCK_WAIT_MS = 15;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms); } catch {}
}

export function ledgerPath(home) {
  return path.join(home, 'private', 'session-notified.json');
}

export function ledgerLockPath(home) {
  return path.join(home, 'private', '.session-notified.lock');
}

export function parseQuietWindowMs(raw, fallback = DEFAULT_QUIET_WINDOW_MS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return fallback;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return fallback;
  return n;
}

export function utcTimestamp(nowMs = Date.now()) {
  const ms = Number.isFinite(nowMs) ? nowMs : Date.now();
  const notified_at = new Date(ms).toISOString();
  return { notified_at, utc_date: notified_at.slice(0, 10) };
}

export function fingerprint(parts) {
  return 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function briefFingerprint(harness, level, skills, levels = null) {
  const lvl = Number(level) || 0;
  const name = levels?.levels?.[String(lvl)]?.name ?? '';
  const rule = levels?.rule ?? '';
  const list = (Array.isArray(skills) ? skills : []).map((s) => [
    String(s?.id ?? ''),
    String(s?.name ?? ''),
    String(s?.line ?? ''),
    String(s?.path ?? ''),
  ]);
  return fingerprint(['brief', String(harness ?? ''), lvl, String(name), String(rule), list]);
}

export function alertFingerprint(harness, kind, payload) {
  return fingerprint([String(kind ?? ''), String(harness ?? ''), payload]);
}

export function sanitizeSummaryKey(raw, fallback = 'item') {
  const s = String(raw ?? '').trim();
  if (!SAFE_SUMMARY_RE.test(s) || s.includes('..') || OPAQUE_TOKEN_RE.test(s)) return fallback;
  return s;
}

export function briefSummaryKey(level, skills) {
  const lvl = Number.isFinite(Number(level)) ? Math.max(0, Math.floor(Number(level))) : 0;
  const count = Array.isArray(skills) ? skills.length : 0;
  return 'level-' + lvl + ':skills-' + count;
}

export function mineSummaryKey(result) {
  if (typeof result?.code === 'string' && SAFE_CODE_RE.test(result.code)) return 'mine:' + result.code;
  const saved = (result?.saved?.length ?? 0) + (result?.tracked_saved?.length ?? 0);
  if (saved > 0) return 'mine:saved:' + saved;
  return 'mine:notice';
}

export function followSummaryKey() {
  return 'follow:updates';
}

export function heldSummaryKey(count) {
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return 'held:codex:' + n;
}

export function syncSummaryKey(status, count) {
  const kind = status === 'staged' || status === 'failing' || status === 'stale' || status === 'paused' ? status : 'pending';
  const n = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return 'sync:' + kind + ':' + n;
}

function readRegularFileSafe(filePath, maxBytes) {
  let lst;
  try { lst = fs.lstatSync(filePath, { throwIfNoEntry: false }); } catch { return { status: 'error' }; }
  if (!lst) return { status: 'missing' };
  if (!lst.isFile()) return { status: 'unsafe' };
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try { fd = fs.openSync(filePath, flags); } catch (e) {
    if (e?.code === 'ENOENT') return { status: 'missing' };
    if (e?.code === 'ELOOP') return { status: 'unsafe' };
    return { status: 'error' };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { status: 'unsafe' };
    if (fst.size > maxBytes) return { status: 'unsafe' };
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(Math.max(fst.size || 4096, 1024), 65536));
    let total = 0;
    for (;;) {
      let n;
      try { n = fs.readSync(fd, buf, 0, buf.length, null); } catch { return { status: 'error' }; }
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { status: 'unsafe' };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { status: 'ok', text: Buffer.concat(chunks, total).toString('utf8') };
  } catch {
    return { status: 'error' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

export function readMineHeadRef(home) {
  if (typeof home !== 'string' || !home) return '';
  const gitDir = path.join(home, 'mine', '.git');
  const head = readRegularFileSafe(path.join(gitDir, 'HEAD'), 4096);
  if (head.status !== 'ok') return '';
  const trimmed = head.text.trim();
  if (GIT_SHA_RE.test(trimmed)) return trimmed.toLowerCase();
  const m = /^ref:\s*(refs\/[A-Za-z0-9._/-]+)$/.exec(trimmed);
  if (!m || m[1].includes('..')) return '';
  const refName = m[1];
  const loose = readRegularFileSafe(path.join(gitDir, ...refName.split('/')), 1024);
  if (loose.status === 'ok' && GIT_SHA_RE.test(loose.text.trim())) return loose.text.trim().toLowerCase();
  const packed = readRegularFileSafe(path.join(gitDir, 'packed-refs'), 65536);
  if (packed.status !== 'ok') return '';
  for (const line of packed.text.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue;
    const sp = line.indexOf(' ');
    if (sp > 0 && line.slice(sp + 1).trim() === refName) {
      const sha = line.slice(0, sp).trim();
      if (GIT_SHA_RE.test(sha)) return sha.toLowerCase();
    }
  }
  return '';
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const harness = typeof raw.harness === 'string' && VALID_HARNESSES.has(raw.harness) ? raw.harness : null;
  const kind = typeof raw.kind === 'string' && VALID_KINDS.has(raw.kind) ? raw.kind : null;
  const fp = typeof raw.fingerprint === 'string' && FINGERPRINT_RE.test(raw.fingerprint) ? raw.fingerprint : null;
  const notified_at = typeof raw.notified_at === 'string' && UTC_TS_RE.test(raw.notified_at) && Number.isFinite(Date.parse(raw.notified_at)) ? raw.notified_at : null;
  if (!harness || !kind || !fp || !notified_at) return null;
  const utc_date = notified_at.slice(0, 10);
  const rawSummary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const summary = GENERATED_SUMMARY_RE.test(rawSummary) ? rawSummary : kind;
  return { harness, kind, fingerprint: fp, summary, utc_date, notified_at };
}

function entryKey(entry) {
  return entry.harness + '\0' + entry.kind + '\0' + entry.fingerprint;
}

export function mergeEntries(existing, additions, { maxEntries = MAX_ENTRIES, nowMs = null } = {}) {
  const map = new Map();
  let seq = 0;
  const hasNow = Number.isFinite(nowMs);
  // Preserve input order of existing entries (index 0 is newest) while letting
  // later additions sort ahead on equal timestamps and replace future-dated
  // duplicates written before a backward clock jump.
  const existList = Array.isArray(existing) ? existing : [];
  for (let i = existList.length - 1; i >= 0; i--) {
    const e = normalizeEntry(existList[i]);
    if (!e) continue;
    const k = entryKey(e);
    const prev = map.get(k);
    const ms = Date.parse(e.notified_at);
    const prevIsFuture = hasNow && prev && prev.ms > nowMs;
    if (!prev || ms >= prev.ms || (prevIsFuture && ms <= nowMs)) map.set(k, { entry: e, ms, order: ++seq });
  }
  for (const raw of additions ?? []) {
    const e = normalizeEntry(raw);
    if (!e) continue;
    const k = entryKey(e);
    const prev = map.get(k);
    const ms = Date.parse(e.notified_at);
    const prevIsFuture = hasNow && prev && prev.ms > nowMs;
    if (!prev || ms >= prev.ms || (prevIsFuture && ms <= nowMs)) map.set(k, { entry: e, ms, order: ++seq });
  }
  const cap = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_ENTRIES;
  return [...map.values()]
    .sort((a, b) => ((hasNow && a.ms > nowMs ? 1 : 0) - (hasNow && b.ms > nowMs ? 1 : 0))
      || (b.ms - a.ms)
      || b.order - a.order
      || a.entry.kind.localeCompare(b.entry.kind)
      || a.entry.harness.localeCompare(b.entry.harness)
      || a.entry.fingerprint.localeCompare(b.entry.fingerprint))
    .slice(0, cap)
    .map((x) => x.entry);
}

export function readLedger(home) {
  if (typeof home !== 'string' || !home) return { ok: false, status: 'error', entries: [] };
  const privateDir = path.join(home, 'private');
  let dirSt;
  try { dirSt = fs.lstatSync(privateDir, { throwIfNoEntry: false }); } catch { return { ok: false, status: 'error', entries: [] }; }
  if (!dirSt) return { ok: true, status: 'empty', entries: [] };
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { ok: false, status: 'unsafe', entries: [] };

  const res = readRegularFileSafe(ledgerPath(home), MAX_LEDGER_BYTES);
  if (res.status === 'missing') return { ok: true, status: 'empty', entries: [] };
  if (res.status !== 'ok') return { ok: false, status: res.status, entries: [] };

  let doc;
  try { doc = JSON.parse(res.text); } catch { return { ok: false, status: 'corrupt', entries: [] }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, status: 'corrupt', entries: [] };
  if (typeof doc.schema_version === 'number' && doc.schema_version > SCHEMA_VERSION) {
    return { ok: false, status: 'unsupported', entries: [] };
  }
  if (doc.schema_version !== SCHEMA_VERSION || !Array.isArray(doc.entries)) {
    return { ok: false, status: 'corrupt', entries: [] };
  }
  return { ok: true, status: 'ok', entries: mergeEntries(doc.entries, []) };
}

// Compares against only the most recently surfaced non-future entry for
// (harness, kind) so A -> B -> A transitions surface immediately and a
// future-dated clock-skew entry never disables suppression for current rows.
export function findActiveEntry(entries, {
  harness,
  kind,
  fingerprint: fp,
  nowMs = Date.now(),
  quietWindowMs = DEFAULT_QUIET_WINDOW_MS,
  sameUtcDay = false,
} = {}) {
  if (!Array.isArray(entries) || !entries.length) return null;
  if (!Number.isFinite(quietWindowMs) || quietWindowMs <= 0) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const currentUtcDate = utcTimestamp(now).utc_date;
  let latest = null;
  let latestMs = -Infinity;
  for (const raw of entries) {
    const e = normalizeEntry(raw);
    if (!e || e.harness !== harness || e.kind !== kind) continue;
    const entryMs = Date.parse(e.notified_at);
    if (entryMs > now) continue;
    if (entryMs > latestMs) {
      latest = e;
      latestMs = entryMs;
    }
  }
  if (!latest || latest.fingerprint !== fp) return null;
  const ageMs = now - latestMs;
  if (ageMs < 0 || ageMs >= quietWindowMs) return null;
  if (sameUtcDay && latest.utc_date !== currentUtcDate) return null;
  return latest;
}

function ensurePrivateDirSafe(home, { create = true } = {}) {
  const privateDir = path.join(home, 'private');
  const dirSt = fs.lstatSync(privateDir, { throwIfNoEntry: false });
  if (dirSt) {
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    if ((dirSt.mode & 0o077) !== 0) {
      try { fs.chmodSync(privateDir, dirSt.mode & 0o700); } catch {}
    }
    return { dir: privateDir, created: false };
  }
  if (!create) return null;
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const createdSt = fs.lstatSync(privateDir, { throwIfNoEntry: false });
  if (!createdSt || createdSt.isSymbolicLink() || !createdSt.isDirectory()) return null;
  try { fs.chmodSync(privateDir, 0o700); } catch {}
  return { dir: privateDir, created: true };
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function hasActiveInstallState(home, harness = null) {
  const statePath = path.join(home, 'state.json');
  let st;
  try { st = fs.statSync(statePath, { throwIfNoEntry: false }); } catch { return false; }
  if (!st || !st.isFile()) return false;
  if (!harness) return true;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try { fd = fs.openSync(statePath, flags); } catch { return false; }
  try {
    if (!fs.fstatSync(fd).isFile()) return false;
    const doc = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return Boolean(doc && typeof doc === 'object' && doc.harnesses?.[harness]);
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Reclaims a stale lock via a per-inode-and-mtime O_EXCL guard so two
// concurrent processes inspecting the same abandoned lock never both unlink
// and clobber a newly acquired lock. An orphaned guard left by a mid-reclaim
// crash expires after LOCK_STALE_MS so dedup cannot wedge permanently.
function tryReclaimStaleLock(privateDir, lock, staleSt) {
  const guardName = '.session-notified.reclaim.' + staleSt.ino + '.' + Math.floor(staleSt.mtimeMs);
  const guardPath = path.join(privateDir, guardName);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let gfd;
  try {
    gfd = fs.openSync(guardPath, flags, 0o600);
  } catch (e) {
    if (e?.code !== 'EEXIST') return false;
    try {
      const gst = fs.lstatSync(guardPath, { throwIfNoEntry: false });
      const gAge = gst ? Date.now() - gst.mtimeMs : 0;
      if (gst?.isFile() && (gAge >= LOCK_STALE_MS || gAge < -LOCK_STALE_MS)) {
        fs.unlinkSync(guardPath);
        gfd = fs.openSync(guardPath, flags, 0o600);
      } else {
        return false;
      }
    } catch {
      return false;
    }
  }
  try {
    try { fs.closeSync(gfd); } catch {}
    const cur = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (cur?.isFile() && cur.ino === staleSt.ino && Math.floor(cur.mtimeMs) === Math.floor(staleSt.mtimeMs)) {
      try { fs.unlinkSync(lock); return true; } catch { return false; }
    }
    return false;
  } finally {
    try { fs.unlinkSync(guardPath); } catch {}
  }
}

function acquireLedgerLock(home, { createDir = true, attempts = LOCK_ATTEMPTS, waitMs = LOCK_WAIT_MS } = {}) {
  let info;
  try { info = ensurePrivateDirSafe(home, { create: createDir }); } catch { return null; }
  if (!info) return null;
  const privateDir = info.dir;
  const lock = ledgerLockPath(home);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  for (let attempt = 0; attempt < attempts; attempt++) {
    let fd;
    try {
      fd = fs.openSync(lock, flags, 0o600);
    } catch (e) {
      if (e?.code !== 'EEXIST') return null;
      let st;
      try { st = fs.lstatSync(lock, { throwIfNoEntry: false }); } catch { return null; }
      if (!st) continue;
      if (!st.isFile()) return null;
      const ageMs = Date.now() - st.mtimeMs;
      const hardStale = ageMs >= LOCK_HARD_STALE_MS || ageMs < -LOCK_STALE_MS;
      const softStale = ageMs >= LOCK_STALE_MS;
      if (hardStale || softStale) {
        let shouldReclaim = hardStale;
        if (!shouldReclaim) {
          const content = readRegularFileSafe(lock, 128);
          const holderPid = content.status === 'ok' ? Number(content.text.trim()) : NaN;
          shouldReclaim = !pidAlive(holderPid);
        }
        if (shouldReclaim && tryReclaimStaleLock(privateDir, lock, st)) continue;
      }
      if (attempt + 1 < attempts) sleepMs(waitMs);
      continue;
    }
    let ino = null;
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) {
        try { fs.unlinkSync(lock); } catch {}
        return null;
      }
      ino = fst.ino;
      try { fs.fchmodSync(fd, 0o600); } catch {}
      fs.writeSync(fd, String(process.pid) + '\n');
    } catch {
      try { fs.unlinkSync(lock); } catch {}
      return null;
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    return {
      createdDir: info.created,
      privateDir,
      release() {
        try {
          const cur = fs.lstatSync(lock, { throwIfNoEntry: false });
          if (cur?.isFile() && (ino === null || cur.ino === ino)) fs.unlinkSync(lock);
        } catch {}
      },
    };
  }
  return null;
}

export function writeLedger(home, entries, { maxEntries = MAX_ENTRIES } = {}) {
  if (typeof home !== 'string' || !home) return { written: false, reason: 'invalid-home' };
  const target = ledgerPath(home);
  let tmp = null;
  try {
    const info = ensurePrivateDirSafe(home, { create: true });
    if (!info) return { written: false, reason: 'unsafe-dir' };
    const privateDir = info.dir;

    const targetSt = fs.lstatSync(target, { throwIfNoEntry: false });
    if (targetSt && !targetSt.isFile()) return { written: false, reason: 'unsafe-target' };

    const normalized = mergeEntries(entries, [], { maxEntries });
    const payload = Buffer.from(JSON.stringify({ schema_version: SCHEMA_VERSION, entries: normalized }, null, 2) + '\n', 'utf8');

    tmp = path.join(privateDir, '.session-notified.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(tmp, flags, 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('unsafe-tmp');
      try { fs.fchmodSync(fd, 0o600); } catch {}
      let offset = 0;
      while (offset < payload.length) {
        const n = fs.writeSync(fd, payload, offset, payload.length - offset);
        if (n <= 0) throw new Error('short-write');
        offset += n;
      }
    } finally {
      try { fs.closeSync(fd); } catch {}
    }

    const targetSt2 = fs.lstatSync(target, { throwIfNoEntry: false });
    if (targetSt2 && !targetSt2.isFile()) {
      try { fs.unlinkSync(tmp); } catch {}
      tmp = null;
      return { written: false, reason: 'unsafe-target' };
    }
    fs.renameSync(tmp, target);
    tmp = null;
    return { written: true };
  } catch {
    if (tmp) { try { fs.unlinkSync(tmp); } catch {} }
    return { written: false, reason: 'error' };
  }
}

export function recordNotifications(home, items, {
  nowMs = Date.now(),
  maxEntries = MAX_ENTRIES,
  clearKinds = [],
  requireStateFile = false,
  requireHarness = null,
} = {}) {
  const hasItems = Array.isArray(items) && items.length > 0;
  const clears = Array.isArray(clearKinds)
    ? clearKinds.filter((c) => VALID_HARNESSES.has(c?.harness) && VALID_KINDS.has(c?.kind))
    : [];
  if (!hasItems && !clears.length) return { written: false, reason: 'empty' };
  if (requireStateFile && !hasActiveInstallState(home, requireHarness)) {
    return { written: false, reason: 'uninstalled' };
  }
  const pre = readLedger(home);
  if (!pre.ok && pre.status !== 'corrupt') return { written: false, reason: pre.status };
  const lockHandle = acquireLedgerLock(home, { createDir: hasItems });
  if (!lockHandle) return { written: false, reason: 'busy' };
  let removedCreatedDir = false;
  try {
    if (requireStateFile && !hasActiveInstallState(home, requireHarness)) {
      removedCreatedDir = lockHandle.createdDir;
      return { written: false, reason: 'uninstalled' };
    }
    const current = readLedger(home);
    if (!current.ok && current.status !== 'corrupt') return { written: false, reason: current.status };
    const filtered = clears.length
      ? current.entries.filter((e) => !clears.some((c) => c.harness === e.harness && c.kind === e.kind))
      : current.entries;
    const { notified_at, utc_date } = utcTimestamp(nowMs);
    const additions = [];
    for (const item of items ?? []) {
      const entry = normalizeEntry({ ...item, notified_at, utc_date });
      if (entry) additions.push(entry);
    }
    if (!additions.length && filtered.length === current.entries.length) {
      return { written: false, reason: 'empty' };
    }
    const merged = mergeEntries(filtered, additions, { maxEntries, nowMs });
    return writeLedger(home, merged, { maxEntries });
  } finally {
    lockHandle.release();
    if (removedCreatedDir) {
      try { fs.rmdirSync(lockHandle.privateDir); } catch {}
    }
  }
}

// Uninstall helper: removes regular ledger, lock, temp, and reclaim files
// inside $GSKILLS_HOME/private while coordinating through the ledger lock so a
// concurrently finishing hook cannot recreate the ledger after state.json goes.
export function removeLedgerFiles(home, { attempts = 40, waitMs = LOCK_WAIT_MS } = {}) {
  if (typeof home !== 'string' || !home) return { removed: false, reason: 'invalid-home' };
  const privateDir = path.join(home, 'private');
  const dirSt = fs.lstatSync(privateDir, { throwIfNoEntry: false });
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { removed: false, reason: 'missing' };

  // Wait well beyond a sub-millisecond ledger write so uninstall coordinates
  // with any finishing hook without breaking mutual exclusion by unlinking a
  // live owner's lock.
  const lockHandle = acquireLedgerLock(home, { createDir: false, attempts, waitMs });
  if (!lockHandle) return { removed: false, reason: 'busy' };
  const unlinkRegular = (p) => {
    try {
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isFile()) fs.rmSync(p, { force: true });
    } catch {}
  };
  try {
    unlinkRegular(ledgerPath(home));
    try {
      for (const entry of fs.readdirSync(privateDir)) {
        if (!/^\.session-notified\.(?:\d+\.[0-9a-f]{12}\.tmp|reclaim\.\d+\.\d+)$/.test(entry)) continue;
        unlinkRegular(path.join(privateDir, entry));
      }
    } catch {}
    return { removed: true };
  } finally {
    lockHandle.release();
  }
}

// Clear all ledger entries matching any of the given kinds across all supported
// harnesses (used when sync resolves pending queue items so stale notices stop
// appearing on the next turn).
export function clearKinds(home, kinds, { nowMs = Date.now() } = {}) {
  const valid = (Array.isArray(kinds) ? kinds : [kinds]).filter((k) => VALID_KINDS.has(k));
  if (!valid.length) return { written: false, reason: 'empty' };
  const clearList = [];
  for (const harness of VALID_HARNESSES) {
    for (const kind of valid) clearList.push({ harness, kind });
  }
  return recordNotifications(home, [], { clearKinds: clearList, nowMs });
}
