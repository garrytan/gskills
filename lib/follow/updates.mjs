import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from '../install/errors.mjs';
import { NAME, printable } from '../load-check.mjs';
import { readJson, shellQuote, writeJson } from '../install/util.mjs';
import { fetchSource } from './fetch.mjs';
import { followPaths, lockStale, readRecords } from './follows.mjs';
import { otherSkillNames, placeFiles } from './place.mjs';
import { parseSource } from './source.mjs';

// New versions of followed sources (decision G). A session start looks for
// them at most once a day, in the foreground inside stage 1's session-start
// window: one fetch per source, no retry, under the follow lock that
// foreground gskills follow commands share, and nothing left running when the
// hook returns. It installs nothing and sends nothing beyond the fetch itself.
// What it finds is kept in ~/.gskills/follow/updates.json, one entry per
// source, and gskills follow review shows a version and takes the yes.

// Stage 1's spike: the fetch budget at session start, and the hook's own
// deadline (its timeout less a 500 ms reserve), per harness.
export const FETCH_BUDGET_MS = { 'claude-code': 2000, codex: 4000, hermes: 2500 };
export const HOOK_DEADLINE_MS = { 'claude-code': 4500, codex: 14500, hermes: 8000 };
const LOG_MAX = 64 << 10;
const LOG_KEEP = 200;
const SHOWN = ['new', 'diverged', 'unknown'];
const FAILED = ['offline', 'sign-in', 'not-found', 'moved', 'failed'];
const SORTED = ['new', 'quiet', 'declined', 'diverged', 'unknown'];

// Whether an entry still waits on the person: a version other than the one
// they approved, or skills that now pass. An approval made some other way
// (a plain follow, an undo) leaves nothing waiting.
export const waits = (e, r) => Boolean(r && e && ((SHOWN.includes(e.outcome) && e.commit !== r.commit) || e.waiting?.length));

export const today = () => new Date().toISOString().slice(0, 10);
export const sourceOf = (r) => parseSource(r.identity, { ref: r.ref ?? undefined, path: r.path ?? undefined, auth: r.auth ?? undefined });
export const readUpdates = (fp) => { const d = readJson(fp.updates, null); return { schema: 1, sources: d?.sources ?? {} }; };
export function writeUpdates(fp, doc) {
  fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
  writeJson(fp.updates, doc, 0o600);
}
const q = (s) => shellQuote(s);

// What a fetched version changes in what an approved selection loads: the
// placed files (path, mode and blob id, the skills' own files and every file
// they reference) compared with the approved tree, the approved skills it no
// longer has, and skills new to the source that the follow would take.
export function compareVersion(records, key, fetched, seen = records.sources[key].seen) {
  const r = records.sources[key];
  const names = fetched.skills.map((s) => s.name);
  const approved = r.skills.map((s) => s.name);
  const removed = approved.filter((n) => !names.includes(n));
  const keep = names.filter((n) => approved.includes(n));
  const { tree, users } = placeFiles(fetched, keep, otherSkillNames(records, key));
  const now = new Map(tree.map(([p, m, o]) => [p, m + ' ' + o]));
  const was = new Map(r.files.map(([p, m, o]) => [p, m + ' ' + o]));
  const files = [...new Set([...now.keys(), ...was.keys()])].filter((p) => now.get(p) !== was.get(p)).sort();
  const changed = new Set();
  for (const p of files) {
    const own = /^skills\/([^/]+)\//.exec(p)?.[1];
    if (own && approved.includes(own)) changed.add(own);
    else for (const n of users.get(p) ?? (was.has(p) ? keep : [])) changed.add(n);
  }
  const added = Array.isArray(seen) ? names.filter((n) => NAME.test(n) && n.length <= 64 && !seen.includes(n) && (!r.only?.length || r.only.includes(n)) && !(r.skip ?? []).includes(n)) : [];
  return { files, changed: keep.filter((n) => changed.has(n)), removed, added };
}

// The skill names of the approved commit: the record's, or for a record made
// before gskills kept them, read from the approved commit in the cache.
export async function seenNames(r, env) {
  if (Array.isArray(r.seen)) return r.seen;
  try { return (await fetchSource(sourceOf(r), { env, offline: true, commit: r.commit })).skills.map((s) => s.name); } catch { return null; }
}

// One fetch of one source, sorted into an outcome with its next step. The
// approved copy keeps loading whatever happens here.
export async function checkSource(fp, records, key, { env, prior = null, deadline = null, deepen = false } = {}) {
  const r = records.sources[key];
  const src = q(r.identity);
  const t0 = Date.now();
  const base = { identity: r.identity, checked_at: new Date().toISOString(), declined: prior?.declined ?? [], waiting: prior?.waiting ?? [] };
  let entry;
  try {
    const left = deadline ? deadline - Date.now() : null;
    if (left !== null && left <= 0) return { ...prior, left: true };
    let fetched = await fetchSource(sourceOf(r), { env, deepen, known: deepen ? null : prior?.commit ?? null, ...(left !== null ? { budgets: { total: left } } : {}) });
    if (fetched.unchanged && fetched.commit !== r.commit && !(prior?.commit === fetched.commit && SORTED.includes(prior.outcome))) fetched = await fetchSource(sourceOf(r), { env, offline: true, commit: fetched.commit });
    if (fetched.unchanged && fetched.commit !== r.commit) entry = { ...prior, ...base, unchanged_since: prior?.checked_at ?? null };
    else if (fetched.commit === r.commit) entry = { ...base, outcome: 'unchanged', commit: fetched.commit };
    else {
      const state = fetched.ancestry?.state ?? null;
      const diff = compareVersion(records, key, fetched, await seenNames(r, env));
      const shown = diff.files.length || diff.removed.length || diff.added.length;
      const outcome = base.declined.includes(fetched.commit) ? 'declined' : state === 'diverged' ? 'diverged' : state === 'unknown' ? 'unknown' : shown ? 'new' : 'quiet';
      const next = outcome === 'unknown' ? 'gskills follow fetch ' + src + ' --deepen' : ['new', 'diverged'].includes(outcome) ? 'gskills follow review ' + src + '   (in a terminal outside your agent)' : null;
      entry = { ...base, outcome, commit: fetched.commit, ancestry: state, ...diff, next };
    }
  } catch (e) {
    if (e?.code === 'GSKILLS_FOLLOW_FETCH_FAILED' && e.context?.cause === 'timeout' && deadline) entry = { ...prior, left: true };
    else entry = { ...prior, ...base, ...failure(fp, e, src) };
  }
  if (!entry.left) log(fp, r.identity, entry, Date.now() - t0);
  return entry;
}

function failure(fp, e, src) {
  const cause = e?.context?.cause;
  if (!(e instanceof GskillsError)) return { outcome: 'failed', cause: 'unexpected', code: 'GSKILLS_UNEXPECTED', trace: trace(fp, e), next: 'gskills follow fetch ' + src };
  const out = { code: e.code, cause: cause ?? null };
  if (['GSKILLS_FOLLOW_GH_MISSING', 'GSKILLS_FOLLOW_GH_SIGNED_OUT', 'GSKILLS_FOLLOW_AUTH_SCOPE'].includes(e.code)) return { ...out, outcome: 'sign-in', next: e.fix };
  if (e.code !== 'GSKILLS_FOLLOW_FETCH_FAILED') return { ...out, outcome: 'failed', next: e.fix };
  if (cause === 'busy') return { ...out, outcome: 'busy', next: 'gskills follow fetch ' + src };
  if (cause === 'offline' || cause === 'timeout' || cause === 'unknown') return { ...out, outcome: 'offline', next: 'gskills follow fetch ' + src + '   (once you are online)' };
  if (cause === 'moved') return { ...out, outcome: 'moved', next: 'gskills follow <its new address> --replace-source ' + src };
  if (cause === 'sign-in-or-not-found') return { ...out, outcome: 'not-found', next: 'check the address; for a private repository: gskills follow ' + src + ' --auth gh; to stop following it: gskills unfollow ' + src };
  return { ...out, outcome: 'failed', next: e.fix };
}

// One line per fetch in a log that never grows past LOG_KEEP lines.
function log(fp, identity, e, ms) {
  try {
    fs.mkdirSync(path.dirname(fp.fetchLog), { recursive: true, mode: 0o700 });
    const line = [new Date().toISOString(), identity, e.outcome ?? 'unchanged', e.code ?? '-', e.cause ?? '-', (e.commit ?? '-').slice(0, 12), ms + 'ms'].join(' ') + '\n';
    if ((fs.statSync(fp.fetchLog, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX) fs.writeFileSync(fp.fetchLog, fs.readFileSync(fp.fetchLog, 'utf8').split('\n').filter(Boolean).slice(-LOG_KEEP).join('\n') + '\n', { mode: 0o600 });
    fs.appendFileSync(fp.fetchLog, line, { mode: 0o600 });
  } catch {}
}

// An error gskills has no name for: its stack, and nothing from the
// environment, under ~/.gskills/traces/.
function trace(fp, err) {
  try {
    fs.mkdirSync(fp.traces, { recursive: true, mode: 0o700 });
    const file = path.join(fp.traces, 'follow-fetch-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt');
    fs.writeFileSync(file, String(err?.stack ?? err) + '\n', { mode: 0o600 });
    return file;
  } catch { return null; }
}

// The follow lock, tried once: a session that finds it held leaves the look to
// whoever holds it. Released only by the process that took it.
function tryLock(fp) {
  fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try { fs.writeFileSync(fp.lock, String(process.pid) + '\n', { flag: 'wx' }); return () => { try { if (fs.readFileSync(fp.lock, 'utf8').trim() === String(process.pid)) fs.rmSync(fp.lock, { force: true }); } catch {} }; } catch (e) { if (e.code !== 'EEXIST') return null; }
    if (!lockStale(fp.lock)) return null;
    fs.rmSync(fp.lock, { force: true });
  }
  return null;
}

export const autoOn = (fp) => !fs.existsSync(fp.autoOff);
export function setAuto(fp, on) {
  if (on) fs.rmSync(fp.autoOff, { force: true });
  else { fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 }); fs.writeFileSync(fp.autoOff, 'gskills follow auto off\n', { mode: 0o600 }); }
}

// Sources a look checks, the longest unchecked first, so one that didn't fit
// today goes first tomorrow. A pinned source is never looked at.
export const lookOrder = (records, updates) => Object.entries(records.sources).filter(([, r]) => !r.pinned).map(([k]) => k)
  .sort((a, b) => (updates.sources[a]?.checked_at ?? '').localeCompare(updates.sources[b]?.checked_at ?? '') || a.localeCompare(b));

// The daily look at session start. Returns the line for the agent, or ''.
export function pendingFingerprintState(records, updates, left = []) {
  const entries = Object.entries(updates.sources)
    .filter(([k]) => records.sources[k])
    .sort(([a], [b]) => a.localeCompare(b));
  const items = [];
  for (const [k, e] of entries) {
    if ((SHOWN.includes(e.outcome) && waits(e, records.sources[k])) || FAILED.includes(e.outcome) || e.waiting?.length) {
      items.push([k, e.outcome ?? '', e.commit ?? '', e.code ?? '', e.cause ?? '', e.waiting ?? []]);
    }
  }
  return { items, left: [...left].sort() };
}

export async function dailyLook(env, { harness = 'claude-code', started = Date.now(), budgetMs, onPendingState } = {}) {
  const fp = followPaths(env);
  if (!autoOn(fp) || readJson(fp.daily, {})?.day === today()) return '';
  const records = readRecords(fp);
  if (!Object.keys(records.sources).length) return '';
  const release = tryLock(fp);
  if (!release) return '';
  try {
    if (readJson(fp.daily, {})?.day === today()) return '';
    const budget = budgetMs ?? (Number(env.GSKILLS_FOLLOW_FETCH_BUDGET_MS) || FETCH_BUDGET_MS[harness] || FETCH_BUDGET_MS['claude-code']);
    const deadline = Math.min(Date.now() + budget, started + (HOOK_DEADLINE_MS[harness] ?? HOOK_DEADLINE_MS['claude-code']));
    const updates = readUpdates(fp);
    const left = [];
    for (const key of lookOrder(records, updates)) {
      const e = await checkSource(fp, records, key, { env, prior: updates.sources[key] ?? null, deadline });
      if (e.left) { left.push(records.sources[key].identity); continue; }
      updates.sources[key] = e;
    }
    writeUpdates(fp, updates);
    writeJson(fp.daily, { day: today(), at: new Date().toISOString(), left }, 0o600);
    if (typeof onPendingState === 'function') onPendingState(pendingFingerprintState(records, updates, left));
    return pendingLine(fp, records, updates, left);
  } finally { release(); }
}

// What waits on the person: new versions, sources that couldn't be checked,
// and skills that pass again and wait for a yes.
export function pendingLine(fp, records, updates, left = []) {
  const parts = [];
  const p = (s) => printable(String(s ?? ''));
  const list = (a) => a.map(p).join(', ');
  const entries = Object.entries(updates.sources).filter(([k]) => records.sources[k]);
  const fresh = entries.filter(([k, e]) => SHOWN.includes(e.outcome) && waits(e, records.sources[k]));
  const what = (e) => [e.changed?.length && 'changes ' + list(e.changed), e.removed?.length && 'removes ' + list(e.removed), e.added?.length && 'adds ' + list(e.added), e.outcome === 'diverged' && 'its history was rewritten', e.outcome === 'unknown' && 'gskills can\'t tell how it relates to the one you approved'].filter(Boolean).join('; ');
  if (fresh.length) parts.push('New versions of skills you follow wait for your yes: ' + fresh.map(([, e]) => p(e.identity) + (what(e) ? ' (' + what(e) + ')' : '') + ': ' + p(e.next)).join('; ') + '. Until then the versions you approved keep loading.');
  for (const [, e] of entries.filter(([, x]) => FAILED.includes(x.outcome))) parts.push('gskills could not check ' + p(e.identity) + ' for a new version (' + e.outcome + ', ' + (e.code ?? 'error') + (e.cause ? ' ' + p(e.cause) : '') + '); the approved copy keeps loading. Next: ' + p(e.next) + '. Log: ' + fp.fetchLog + (e.trace ? ', trace: ' + e.trace : '') + '.');
  const waiting = entries.filter(([, e]) => e.waiting?.length);
  if (waiting.length) parts.push('Skills that gskills now checks as safe to load wait for your yes: ' + waiting.map(([, e]) => list(e.waiting) + ' from ' + p(e.identity) + ' (gskills follow review ' + p(q(e.identity)) + ')').join('; ') + '.');
  if (left.length) parts.push(left.length + ' followed source' + (left.length === 1 ? '' : 's') + ' did not fit in this session start\'s time and wait for tomorrow, or run gskills follow fetch.');
  return parts.join(' ');
}

// Notices kept for the next session start, shown once: a followed skill a
// stricter check unloaded on a gskills update.
export function addNotices(fp, lines) {
  if (!lines.length) return;
  const doc = readJson(fp.notices, { notices: [] });
  fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
  writeJson(fp.notices, { notices: [...(doc.notices ?? []), ...lines] }, 0o600);
}
export function takeNotices(fp) {
  const out = [];
  const claim = (file) => {
    const taken = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.taken';
    try { fs.renameSync(file, taken); } catch { return; }
    const lines = readJson(taken, null)?.notices ?? [];
    fs.rmSync(taken, { force: true });
    if (Array.isArray(lines) && lines.length) out.push(...lines);
  };
  claim(fp.notices);
  try {
    const pending = fs.readdirSync(fp.followRoot)
      .filter((n) => /^notices\.pending\.\d+\.[0-9a-f]{8}\.json$/.test(n))
      .sort();
    for (const n of pending) {
      const full = path.join(fp.followRoot, n);
      if (fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()) claim(full);
    }
  } catch {}
  return out;
}

// Re-queues one-shot notices when hook output fails (e.g., EPIPE). Takes the
// shared follow lock so concurrent recheck writers are never clobbered; if the
// lock is busy, writes an exclusive pending sidecar that takeNotices drains.
export function restoreNotices(fp, lines) {
  if (!Array.isArray(lines) || !lines.length) return;
  fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
  const release = tryLock(fp);
  if (release) {
    try { addNotices(fp, lines); return; } finally { release(); }
  }
  const file = path.join(fp.followRoot, 'notices.pending.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.json');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({ notices: lines }, null, 2) + '\n', null, 'utf8');
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Everything the session start says about followed sources, plus structured
// metadata for notification fingerprinting and EPIPE recovery. Never throws.
export async function sessionLookDetail(env, opts = {}) {
  try {
    const fp = followPaths(env);
    const notices = takeNotices(fp);
    if (notices.length && typeof opts.onNotices === 'function') opts.onNotices(notices);
    let line = '';
    let pendingState = null;
    try { line = await dailyLook(env, { ...opts, onPendingState: (s) => { pendingState = s; } }); } catch {}
    return { text: [...notices, line].filter(Boolean).join(' '), notices, pendingState };
  } catch { return { text: '', notices: [], pendingState: null }; }
}

// Synchronous cached-only session-start summary for Hermes: reads queued
// one-shot notices and cached updates.json without performing network fetches
// on the inference path, and reports whether a detached daily refresh is due.
export function sessionLookCachedDetail(env) {
  try {
    const fp = followPaths(env);
    const notices = takeNotices(fp);
    const records = readRecords(fp);
    const updates = readUpdates(fp);
    const hasSources = Object.keys(records.sources ?? {}).length > 0;
    const line = hasSources ? pendingLine(fp, records, updates) : '';
    const daily = readJson(fp.daily, null);
    const needsBackgroundRefresh = hasSources && !fs.existsSync(fp.autoOff) && daily?.date !== today();
    const pendingState = hasSources
      ? Object.entries(updates.sources ?? {})
          .filter(([k]) => records.sources[k])
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, e]) => [k, e.outcome ?? '', e.commit ?? '', e.waiting ?? []])
      : null;
    return { text: [...notices, line].filter(Boolean).join(' '), notices, pendingState, needsBackgroundRefresh };
  } catch {
    return { text: '', notices: [], pendingState: null, needsBackgroundRefresh: false };
  }
}

// Everything the session start says about followed sources: notices, then
// the daily look. It never throws.
export async function sessionLook(env, opts = {}) {
  return (await sessionLookDetail(env, opts)).text;
}
