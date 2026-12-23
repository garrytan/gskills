// Local tracking for skills an agent writes in harness folders
// (~/.claude/skills, ~/.agents/skills, $CODEX_HOME/skills) and linked skill
// repositories. Everything here stays strictly local: zero network calls, zero
// activation into ~/.gskills/skills, and no personal home paths ever written
// into ~/.gskills/mine git objects or refs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { findGbrain } from './gbrain.mjs';
import { hasLocalGbrain } from './profile.mjs';
import { GskillsError } from './errors.mjs';
import { realPath as ocRealPath } from './openclaw.mjs';
import { readJson, runGbrain, sha256, writeJson } from './util.mjs';

export const TRACK_SCHEMA = 1;
export const HARNESS_ORDER = ['claude-code', 'agents', 'codex'];
export const SOURCE_ID_RE = /^(?:trk|lnk)-[0-9a-f]{12}$/;
export const INCLUDE_REVIEW_RE = /^inc-[0-9a-f]{12}$/;

// Markers written by other skill installers or plugin layouts that gskills
// skips rather than tracking as user-authored plain skills.
export const INSTALLER_MARKERS = [
  '.gstack-owned',
  '.source-path',
  '.claude-plugin',
  '.codex-plugin',
  '.clawhub',
  '.clawhub.json',
  '.skills-lock.json',
  'skills-lock.json',
  '.gskills-followed',
];

const WALK_CAP = 2000;

export const privateRoot = (paths) => paths.privateDir ?? path.join(paths.gskills, 'private');
export const restoredRoot = (paths) => paths.restored ?? path.join(paths.gskills, 'restored');
export const trackStateFile = (paths) => path.join(privateRoot(paths), 'track-state.json');
export const privateSourcesFile = (paths) => path.join(privateRoot(paths), 'sources.json');
export const includeReviewDir = (paths) => path.join(privateRoot(paths), 'reviews');
export const syncConfigFile = (paths) => path.join(privateRoot(paths), 'sync.json');

function refuseSymlinkDir(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' is a symbolic link, so gskills will not write through it. Nothing was changed.', {
      fix: 'Remove the symbolic link ' + dir + ' and replace it with a real directory, then run the command again',
    });
  }
}

export function ensurePrivateDir(paths) {
  const realGskills = fs.existsSync(paths.gskills) ? fs.realpathSync(paths.gskills) : path.resolve(paths.gskills);
  const dir = path.join(realGskills, 'private');
  refuseSymlinkDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  return privateRoot(paths);
}

export function realPathSafe(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

export function expandHome(raw, home) {
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
  return raw;
}

export function legacyTrackedSourceId(harness, dir) {
  return 'trk-' + sha256('tracked\0' + harness + '\0' + path.resolve(dir)).slice(0, 12);
}

export function legacyLinkedSourceId(dir) {
  return 'lnk-' + sha256('linked\0' + path.resolve(dir)).slice(0, 12);
}

export function trackedSourceId(harness, dir, salt = null) {
  if (typeof salt === 'string' && salt.length) {
    return 'trk-' + sha256('tracked\0' + salt + '\0' + harness + '\0' + path.resolve(dir)).slice(0, 12);
  }
  return legacyTrackedSourceId(harness, dir);
}

export function linkedSourceId(dir, salt = null) {
  if (typeof salt === 'string' && salt.length) {
    return 'lnk-' + sha256('linked\0' + salt + '\0' + path.resolve(dir)).slice(0, 12);
  }
  return legacyLinkedSourceId(dir);
}

export function ensureSourceSalt(privSources) {
  if (typeof privSources.id_salt === 'string' && /^[0-9a-f]{32,128}$/.test(privSources.id_salt)) {
    return { salt: privSources.id_salt, created: false };
  }
  const salt = crypto.randomBytes(32).toString('hex');
  privSources.id_salt = salt;
  return { salt, created: true };
}

export function resolveTrackedSourceId(paths, harness, dir, privSources = null, recs = null, { createSalt = false } = {}) {
  const resolved = path.resolve(dir);
  for (const [id, p] of Object.entries(privSources?.sources ?? {})) {
    if (p?.kind === 'tracked' && p.harness === harness && p.path && path.resolve(p.path) === resolved) {
      return { id, saltCreated: false, reused: true, provisional: false };
    }
  }
  const legacy = legacyTrackedSourceId(harness, resolved);
  if (recs?.sources?.[legacy]?.kind === 'tracked') {
    return { id: legacy, saltCreated: false, reused: true, provisional: false };
  }
  const baseName = path.basename(resolved);
  for (const [id, r] of Object.entries(recs?.sources ?? {})) {
    if (r?.kind !== 'tracked' || r.harness !== harness || r.skill !== baseName) continue;
    const p = resolveSourcePath(paths, { ...r, source_id: r.source_id ?? id }, privSources);
    if (p && path.resolve(p) === resolved) {
      return { id, saltCreated: false, reused: true, provisional: false };
    }
  }
  let salt = typeof privSources?.id_salt === 'string' && /^[0-9a-f]{32,128}$/.test(privSources.id_salt) ? privSources.id_salt : null;
  let saltCreated = false;
  if (!salt && createSalt && privSources) {
    const res = ensureSourceSalt(privSources);
    salt = res.salt;
    saltCreated = res.created;
  }
  if (!salt) {
    return { id: legacy, saltCreated: false, reused: false, provisional: true };
  }
  let id = trackedSourceId(harness, resolved, salt);
  for (let n = 1; recs?.sources?.[id] || privSources?.sources?.[id]; n++) {
    id = 'trk-' + sha256('tracked\0' + salt + '\0' + n + '\0' + harness + '\0' + resolved).slice(0, 12);
  }
  return { id, saltCreated, reused: false, provisional: false };
}

// The id a tracked folder is registered under, given the id it was called by:
// mine status shows a folder's unsalted id until its first save or untrack
// registers it under a salted one, and that earlier id keeps naming it.
export function resolveTrackedAlias(paths, target, recs, privSources) {
  if (!target.startsWith('trk-') || recs?.sources?.[target] || privSources?.sources?.[target]) return target;
  for (const id of [...new Set([...Object.keys(recs?.sources ?? {}), ...Object.keys(privSources?.sources ?? {})])].sort()) {
    const info = recs?.sources?.[id] ?? privSources?.sources?.[id];
    if (info?.kind !== 'tracked' || !info.harness) continue;
    const p = resolveSourcePath(paths, { ...info, source_id: id }, privSources);
    if (p && legacyTrackedSourceId(info.harness, p) === target) return id;
  }
  return target;
}

export function resolveLinkedSourceId(dir, privSources = null, recs = null, { createSalt = false } = {}) {
  const realDir = realPathSafe(dir) ?? path.resolve(dir);
  for (const [id, p] of Object.entries(privSources?.sources ?? {})) {
    if (p?.kind === 'linked' && p.path && (realPathSafe(p.path) ?? path.resolve(p.path)) === realDir) {
      return { id, saltCreated: false, reused: true, provisional: false };
    }
  }
  const legacy = legacyLinkedSourceId(realDir);
  if (recs?.sources?.[legacy]?.kind === 'linked') {
    return { id: legacy, saltCreated: false, reused: true, provisional: false };
  }
  let salt = typeof privSources?.id_salt === 'string' && /^[0-9a-f]{32,128}$/.test(privSources.id_salt) ? privSources.id_salt : null;
  let saltCreated = false;
  if (!salt && createSalt && privSources) {
    const res = ensureSourceSalt(privSources);
    salt = res.salt;
    saltCreated = res.created;
  }
  if (!salt) {
    return { id: legacy, saltCreated: false, reused: false, provisional: true };
  }
  let id = linkedSourceId(realDir, salt);
  for (let n = 1; recs?.sources?.[id] || privSources?.sources?.[id]; n++) {
    id = 'lnk-' + sha256('linked\0' + salt + '\0' + n + '\0' + realDir).slice(0, 12);
  }
  return { id, saltCreated, reused: false, provisional: false };
}

export function defaultTrackState() {
  return {
    schema: TRACK_SCHEMA,
    walk: {
      last_completed_at: null,
      in_progress: null,
      last_walk_status: null,
      folders_checked: 0,
    },
    save_log: {
      supported: null,
      cursor: null,
      gap: null,
      last_probed_at: null,
      bin_sig: null,
      timeout_until: null,
    },
    noticed: {
      tracked: [],
      skipped: {},
      project: [],
    },
  };
}

export function readTrackState(paths) {
  const base = defaultTrackState();
  const doc = readJson(trackStateFile(paths), null);
  if (!doc || typeof doc !== 'object') return base;
  return {
    schema: TRACK_SCHEMA,
    walk: { ...base.walk, ...(doc.walk ?? {}) },
    save_log: { ...base.save_log, ...(doc.save_log ?? {}) },
    noticed: {
      tracked: Array.isArray(doc.noticed?.tracked) ? doc.noticed.tracked : [],
      skipped: doc.noticed?.skipped && typeof doc.noticed.skipped === 'object' ? { ...doc.noticed.skipped } : {},
      project: Array.isArray(doc.noticed?.project) ? doc.noticed.project : [],
    },
  };
}

export function writeTrackState(paths, state) {
  ensurePrivateDir(paths);
  writeJson(trackStateFile(paths), { schema: TRACK_SCHEMA, ...state }, 0o600);
}

export function readPrivateSources(paths) {
  const doc = readJson(privateSourcesFile(paths), null);
  const idSalt = typeof doc?.id_salt === 'string' && /^[0-9a-f]{32,128}$/.test(doc.id_salt) ? doc.id_salt : null;
  return {
    schema: TRACK_SCHEMA,
    ...(idSalt ? { id_salt: idSalt } : {}),
    sources: doc?.sources && typeof doc.sources === 'object' ? { ...doc.sources } : {},
  };
}

export function writePrivateSources(paths, doc) {
  ensurePrivateDir(paths);
  const idSalt = typeof doc?.id_salt === 'string' && /^[0-9a-f]{32,128}$/.test(doc.id_salt) ? doc.id_salt : null;
  writeJson(privateSourcesFile(paths), { schema: TRACK_SCHEMA, ...(idSalt ? { id_salt: idSalt } : {}), sources: doc.sources ?? {} }, 0o600);
}

// Reads the configured remote repository binding if sync.json is present;
// otherwise binds sync-include previews to pending-local.
export function readSyncBinding(paths) {
  const doc = readJson(syncConfigFile(paths), null);
  const id = doc && typeof doc === 'object' ? (doc.repository_id ?? doc.repo_id ?? null) : null;
  if (id) {
    const slug = doc.repository ?? doc.repo_slug ?? (doc.owner && doc.name ? doc.owner + '/' + doc.name : null);
    return { target_repo_id: String(id), target_repo_slug: slug, repository_id: String(id), repository: slug, pending_remote: false };
  }
  return { target_repo_id: 'pending-local', target_repo_slug: null, repository_id: 'pending-local', repository: null, pending_remote: true };
}

// Overlapping-path classification: loads real paths of recorded OpenClaw
// host roots so personal harness tracking and export classify overlapping
// folders (such as ~/.agents/skills) as host sources once before scanning.
export function readHostRootsStatus(paths) {
  const file = path.join(privateRoot(paths), 'host-roots.json');
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { status: 'missing', reals: new Set() };
    return { status: 'corrupt', reals: new Set() };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { status: 'corrupt', reals: new Set() };
  let doc = null;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { status: 'corrupt', reals: new Set() }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== 1 || !Array.isArray(doc.roots)) {
    return { status: 'corrupt', reals: new Set() };
  }
  if (doc.roots.length === 0) {
    if (!doc.setup || typeof doc.setup !== 'object' || Array.isArray(doc.setup)
      || typeof doc.setup.state_dir !== 'string' || !path.isAbsolute(doc.setup.state_dir)) {
      return { status: 'corrupt', reals: new Set() };
    }
  }
  const reals = new Set();
  for (const r of doc.roots) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.path !== 'string' || !path.isAbsolute(r.path)) {
      return { status: 'corrupt', reals: new Set() };
    }
    if (r.real !== undefined && (typeof r.real !== 'string' || !path.isAbsolute(r.real))) {
      return { status: 'corrupt', reals: new Set() };
    }
    if (r.real) reals.add(r.real);
    reals.add(realPathSafe(r.path) ?? ocRealPath(r.path));
  }
  return { status: 'ok', reals };
}

export function loadHostRootRealPaths(paths) {
  return readHostRootsStatus(paths).reals;
}

export function overlapsHostRoot(paths, dir, hostReals = null) {
  let reals = hostReals;
  if (reals === null) {
    const st = readHostRootsStatus(paths);
    if (st.status === 'corrupt') return true;
    reals = st.reals;
  }
  if (!reals.size) return false;
  const real = realPathSafe(dir) ?? ocRealPath(dir);
  for (const hr of reals) {
    if (real === hr || real.startsWith(hr + path.sep) || hr.startsWith(real + path.sep)) return true;
  }
  return false;
}

export function classifyOverlappingPaths(paths, dirs) {
  const st = readHostRootsStatus(paths);
  if (st.status === 'corrupt') {
    return { hostOwned: [...dirs], nonHost: [] };
  }
  const hostReals = st.reals;
  const insideHostRoot = (p) => [...hostReals].some((hr) => p === hr || p.startsWith(hr + path.sep));
  const hostOwned = [];
  const nonHost = [];
  for (const item of dirs) {
    const raw = typeof item === 'string' ? item : item.dir ?? item.path;
    const real = realPathSafe(raw) ?? ocRealPath(raw);
    if (insideHostRoot(real)) hostOwned.push(item);
    else nonHost.push(item);
  }
  return { hostOwned, nonHost };
}

export function harnessRoots(paths) {
  const raw = [
    { harness: 'claude-code', dir: path.join(paths.claude, 'skills') },
    { harness: 'agents', dir: path.join(paths.home, '.agents', 'skills') },
    { harness: 'codex', dir: path.join(paths.codex, 'skills') },
  ];
  const gskillsReal = realPathSafe(paths.gskills) ?? path.resolve(paths.gskills);
  const { nonHost } = classifyOverlappingPaths(paths, raw);
  const seen = new Set();
  const out = [];
  for (const r of nonHost) {
    const resolved = path.resolve(r.dir);
    const real = realPathSafe(resolved) ?? resolved;
    if (real === gskillsReal || real.startsWith(gskillsReal + path.sep)) continue;
    if (seen.has(real)) continue;
    seen.add(real);
    out.push({ harness: r.harness, dir: resolved, real });
  }
  return out;
}

export function resolveSourcePath(paths, rec, privSources) {
  const saved = privSources?.sources?.[rec.source_id]?.path;
  if (saved) return saved;
  if (rec.kind === 'tracked' && rec.harness && rec.skill) {
    if (rec.harness === 'claude-code') return path.join(paths.claude, 'skills', rec.skill);
    if (rec.harness === 'agents') return path.join(paths.home, '.agents', 'skills', rec.skill);
    if (rec.harness === 'codex') return path.join(paths.codex, 'skills', rec.skill);
  }
  return null;
}

export function linkedEntriesOf(paths, sources, privSources) {
  const out = [];
  const allIds = new Set([...Object.keys(sources ?? {}), ...Object.keys(privSources?.sources ?? {})]);
  for (const id of allIds) {
    const rec = sources?.[id];
    const priv = privSources?.sources?.[id];
    if ((rec?.kind ?? priv?.kind) !== 'linked') continue;
    if (rec?.untracked || priv?.untracked) continue;
    const p = priv?.path;
    if (!p) continue;
    const real = realPathSafe(p) ?? path.resolve(p);
    out.push({ source_id: id, name: rec?.name ?? priv?.name ?? path.basename(p), path: path.resolve(p), real });
  }
  return out;
}

function findLinkedMatch(targetReal, linkedEntries) {
  if (!targetReal) return null;
  for (const link of linkedEntries) {
    if (targetReal === link.real || targetReal.startsWith(link.real + path.sep)) return link;
  }
  return null;
}

// Classifies one direct entry inside a harness skills directory.
function lstatSafe(p) {
  try { return { st: fs.lstatSync(p) }; }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { st: null };
    return { err: e };
  }
}

// Trackable only when it is a plain directory holding SKILL.md, with no .git,
// no symlink into another checkout/folder, and no other installer's marker.
export function classifyHarnessEntry(rootDir, entryName, linkedEntries = []) {
  if (!entryName || entryName.startsWith('.')) return { kind: 'ignore' };
  const full = path.join(rootDir, entryName);
  const top = lstatSafe(full);
  if (top.err) return { kind: 'unreadable', reason: 'unreadable', code: top.err.code ?? 'EACCES', detail: 'unreadable (' + (top.err.code ?? 'error') + ')', name: entryName, dir: full };
  const lst = top.st;
  if (!lst) return { kind: 'ignore' };
  if (lst.isSymbolicLink()) {
    const real = realPathSafe(full);
    if (!real) return { kind: 'ignore' };
    let st;
    try { st = fs.statSync(real); } catch { return { kind: 'ignore' }; }
    if (!st.isDirectory()) return { kind: 'ignore' };
    const link = findLinkedMatch(real, linkedEntries);
    if (link) return { kind: 'mapped-link', link, name: entryName, dir: full, target: real };
    return { kind: 'skipped', reason: 'symlink', detail: 'symlink into another folder', name: entryName, dir: full };
  }
  if (!lst.isDirectory()) return { kind: 'ignore' };
  const gitCheck = lstatSafe(path.join(full, '.git'));
  if (gitCheck.err) return { kind: 'unreadable', reason: 'unreadable', code: gitCheck.err.code ?? 'EACCES', detail: 'unreadable (' + (gitCheck.err.code ?? 'error') + ')', name: entryName, dir: full };
  if (gitCheck.st) {
    return { kind: 'skipped', reason: 'git', detail: 'git checkout (.git)', name: entryName, dir: full };
  }
  for (const marker of INSTALLER_MARKERS) {
    const mCheck = lstatSafe(path.join(full, marker));
    if (mCheck.err) return { kind: 'unreadable', reason: 'unreadable', code: mCheck.err.code ?? 'EACCES', detail: 'unreadable (' + (mCheck.err.code ?? 'error') + ')', name: entryName, dir: full };
    if (mCheck.st) {
      return { kind: 'skipped', reason: 'installer-marker', marker, detail: 'managed by another installer (' + marker + ')', name: entryName, dir: full };
    }
  }
  const mdCheck = lstatSafe(path.join(full, 'SKILL.md'));
  if (mdCheck.err) return { kind: 'unreadable', reason: 'unreadable', code: mdCheck.err.code ?? 'EACCES', detail: 'unreadable (' + (mdCheck.err.code ?? 'error') + ')', name: entryName, dir: full };
  const mdStat = mdCheck.st;
  if (!mdStat) return { kind: 'ignore' };
  if (mdStat.isSymbolicLink()) {
    const real = realPathSafe(path.join(full, 'SKILL.md'));
    const link = findLinkedMatch(real, linkedEntries);
    if (link) return { kind: 'mapped-link', link, name: entryName, dir: full, target: real };
    return { kind: 'skipped', reason: 'symlink', detail: 'SKILL.md is a symlink', name: entryName, dir: full };
  }
  if (!mdStat.isFile()) return { kind: 'ignore' };
  const realFull = realPathSafe(full) ?? path.resolve(full);
  let scanned = 0;
  let externalLink = null;
  let unreadableErr = null;
  const checkLinks = (d) => {
    let entries;
    try { entries = fs.readdirSync(d).sort(); }
    catch (e) { unreadableErr = e; return; }
    for (const e of entries) {
      if (externalLink || unreadableErr || ++scanned > WALK_CAP) return;
      const p = path.join(d, e);
      const res = lstatSafe(p);
      if (res.err) { unreadableErr = res.err; return; }
      if (!res.st) continue;
      if (res.st.isSymbolicLink()) {
        const target = realPathSafe(p);
        if (target && target !== realFull && !target.startsWith(realFull + path.sep)) {
          externalLink = target;
          return;
        }
        continue;
      }
      if (res.st.isDirectory()) checkLinks(p);
    }
  };
  checkLinks(full);
  if (unreadableErr) {
    return { kind: 'unreadable', reason: 'unreadable', code: unreadableErr.code ?? 'EACCES', detail: 'unreadable (' + (unreadableErr.code ?? 'error') + ')', name: entryName, dir: full };
  }
  if (externalLink) {
    const link = findLinkedMatch(externalLink, linkedEntries);
    if (link) return { kind: 'mapped-link', link, name: entryName, dir: full, target: externalLink };
    return { kind: 'skipped', reason: 'symlink', detail: 'contains symlink into another folder', name: entryName, dir: full };
  }
  return { kind: 'trackable', name: entryName, dir: full };
}

export const entryKey = (harness, name) => String(HARNESS_ORDER.indexOf(harness)) + ':' + harness + ':' + name;

export function enumerateHarnessEntries(paths) {
  const st = readHostRootsStatus(paths);
  if (st.status === 'corrupt') {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_UNREADABLE', 'OpenClaw host root metadata (' + path.join(privateRoot(paths), 'host-roots.json') + ') is corrupt or unreadable, so tracked harness folders were not scanned.', {
      fix: 'Run gskills mine host refresh to rebuild host-roots.json, then run the command again',
      recovery: 'Existing history and tracking cursors were left unchanged.',
    });
  }
  const out = [];
  const hostReals = st.reals;
  for (const root of harnessRoots(paths)) {
    let names = [];
    try { names = fs.readdirSync(root.dir).filter((n) => !n.startsWith('.')).sort(); } catch { continue; }
    for (const name of names) {
      const dir = path.join(root.dir, name);
      if (overlapsHostRoot(paths, dir, hostReals)) continue;
      out.push({
        key: entryKey(root.harness, name),
        harness: root.harness,
        rootDir: root.dir,
        rootReal: root.real,
        name,
        dir,
      });
    }
  }
  return out;
}

// Optional GBrain save-log probe (G5). Never calls GBrain's saved command or
// sets skills.save_dir, and never replaces the bounded walk.
export function probeGbrainSaveLog(paths, env, trackState, { deadline = null, now = () => Date.now() } = {}) {
  const prev = trackState?.save_log ?? defaultTrackState().save_log;
  const bin = hasLocalGbrain(readJson(paths.state, null)) ? findGbrain(paths, env) : null;
  if (!bin) {
    return { supported: false, probed: false, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: null, bin_sig: null, probed_at: prev.last_probed_at ?? null };
  }
  let binSig = bin;
  try {
    const real = fs.realpathSync(bin);
    const st = fs.statSync(real);
    binSig = real + ':' + st.size + ':' + Math.trunc(st.mtimeMs);
  } catch {}
  if (prev.supported === false && prev.bin_sig === binSig) {
    return { supported: false, probed: false, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: null, bin_sig: binSig, probed_at: prev.last_probed_at ?? null, timeout_until: null };
  }
  if (deadline && prev.bin_sig === binSig && prev.timeout_until && Date.parse(prev.timeout_until) > now()) {
    return { supported: prev.supported ?? null, probed: false, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: prev.gap ?? null, bin_sig: binSig, probed_at: prev.last_probed_at ?? null, timeout_until: prev.timeout_until };
  }
  const budgetLeft = () => (deadline ? Math.min(250, Math.max(0, deadline - now())) : 2000);
  const firstBudget = budgetLeft();
  if (deadline && firstBudget <= 0) {
    return { supported: prev.supported ?? null, probed: false, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: prev.gap ?? null, bin_sig: prev.bin_sig ?? null, probed_at: prev.last_probed_at ?? null, timeout_until: prev.timeout_until ?? null };
  }
  const PROBE_BACKOFF_MS = 15 * 60_000;
  if (prev.supported !== true || prev.bin_sig !== binSig) {
    const probe = runGbrain(bin, ['skills', 'saves', '--json', '--limit', '0'], { env, timeout: Math.max(1, firstBudget) });
    if (probe.error?.code === 'ETIMEDOUT') {
      const timeoutUntil = new Date(now() + PROBE_BACKOFF_MS).toISOString();
      return { supported: prev.supported ?? null, probed: false, timed_out: true, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: prev.gap ?? null, bin_sig: binSig, probed_at: prev.last_probed_at ?? null, timeout_until: timeoutUntil };
    }
    let doc = null;
    if (probe.status === 0) try { doc = JSON.parse(probe.stdout); } catch {}
    const ok = Boolean(doc && typeof doc === 'object' && ('saves' in doc || 'entries' in doc || 'cursor' in doc || 'next_cursor' in doc || 'gap' in doc));
    if (!ok) {
      return { supported: false, probed: true, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: null, bin_sig: binSig, probed_at: new Date(now()).toISOString() };
    }
  }
  const readBudget = budgetLeft();
  if (deadline && readBudget <= 0) {
    return { supported: true, probed: false, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: prev.gap ?? null, bin_sig: binSig, probed_at: prev.last_probed_at ?? null, timeout_until: prev.timeout_until ?? null };
  }
  const args = ['skills', 'saves', ...(prev.cursor ? ['--after', String(prev.cursor)] : []), '--json'];
  const r = runGbrain(bin, args, { env, timeout: Math.max(1, readBudget) });
  if (r.error?.code === 'ETIMEDOUT') {
    const timeoutUntil = new Date(now() + PROBE_BACKOFF_MS).toISOString();
    return { supported: true, probed: false, timed_out: true, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: prev.gap ?? null, bin_sig: binSig, probed_at: prev.last_probed_at ?? null, timeout_until: timeoutUntil };
  }
  let doc = null;
  if (r.status === 0) try { doc = JSON.parse(r.stdout); } catch {}
  if (!doc || typeof doc !== 'object') {
    return { supported: true, probed: true, priorityKeys: [], nextCursor: prev.cursor ?? null, gap: true, bin_sig: binSig, probed_at: new Date(now()).toISOString(), timeout_until: null };
  }
  const rawEntries = Array.isArray(doc.saves) ? doc.saves : Array.isArray(doc.entries) ? doc.entries : [];
  const nextCursor = doc.cursor !== undefined ? doc.cursor : doc.next_cursor !== undefined ? doc.next_cursor : prev.cursor ?? null;
  const gap = Boolean(doc.gap);
  const roots = harnessRoots(paths);
  const priorityKeys = [];
  const seen = new Set();
  for (const entry of rawEntries) {
    const rawPath = typeof entry === 'string' ? entry : entry?.path ?? (entry?.dir && (entry.skill || entry.name) && roots.some((rt) => path.resolve(expandHome(entry.dir, paths.home)) === rt.dir) ? path.join(entry.dir, entry.skill || entry.name) : entry?.dir ?? null);
    if (!rawPath || typeof rawPath !== 'string') continue;
    const resolved = path.resolve(expandHome(rawPath, paths.home));
    const real = realPathSafe(resolved) ?? resolved;
    for (const root of roots) {
      for (const base of [root.dir, root.real]) {
        if (!real.startsWith(base + path.sep) && !resolved.startsWith(base + path.sep)) continue;
        const rel = (resolved.startsWith(base + path.sep) ? resolved : real).slice(base.length + 1);
        const top = rel.split(path.sep)[0];
        if (!top || top.startsWith('.')) continue;
        const key = entryKey(root.harness, top);
        if (!seen.has(key)) { seen.add(key); priorityKeys.push(key); }
      }
    }
  }
  return { supported: true, probed: true, priorityKeys, nextCursor, gap, bin_sig: binSig, probed_at: new Date(now()).toISOString() };
}

// Read-only discovery of skill folders inside a linked repository.
// Every discovery root and skill folder must stay inside realRoot (never following symlinks out).
export function discoverLinkedSkills(dir) {
  const realRoot = realPathSafe(dir) ?? path.resolve(dir);
  const insideRoot = (p) => Boolean(p) && (p === realRoot || p.startsWith(realRoot + path.sep));
  const out = new Map();
  const addIfSkill = (name, folder) => {
    if (!name || name.startsWith('.') || out.has(name)) return;
    const realFolder = realPathSafe(folder);
    if (!insideRoot(realFolder)) return;
    const md = fs.lstatSync(path.join(realFolder, 'SKILL.md'), { throwIfNoEntry: false });
    if (!md?.isFile()) return;
    out.set(name, { name, dir: realFolder });
  };
  if (fs.lstatSync(path.join(realRoot, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
    addIfSkill(path.basename(realRoot), realRoot);
    return [...out.values()];
  }
  for (const base of [path.join(realRoot, 'skills'), path.join(realRoot, '.claude', 'skills'), realRoot]) {
    const baseLst = fs.lstatSync(base, { throwIfNoEntry: false });
    if (!baseLst || baseLst.isSymbolicLink() || !baseLst.isDirectory()) continue;
    const realBase = realPathSafe(base);
    if (!insideRoot(realBase)) continue;
    let entries = [];
    try { entries = fs.readdirSync(realBase, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.isSymbolicLink() || !e.isDirectory()) continue;
      addIfSkill(e.name, path.join(realBase, e.name));
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverProjectSkillFolders(cwd, paths, linkedEntries = []) {
  if (!cwd) return [];
  const realCwd = realPathSafe(cwd);
  const realHome = realPathSafe(paths.home);
  const realGskills = realPathSafe(paths.gskills);
  if (!realCwd || realCwd === realHome) return [];
  if (realGskills && (realCwd === realGskills || realCwd.startsWith(realGskills + path.sep))) return [];
  if (fs.existsSync(path.join(realCwd, 'gskills.json'))) return [];
  const out = [];
  for (const cand of [path.join(realCwd, '.claude', 'skills'), path.join(realCwd, 'skills')]) {
    const real = realPathSafe(cand);
    if (!real) continue;
    let st;
    try { st = fs.statSync(real); } catch { continue; }
    if (!st.isDirectory()) continue;
    if (linkedEntries.some((l) => real === l.real || real.startsWith(l.real + path.sep) || l.real.startsWith(real + path.sep))) continue;
    let hasSkill = false;
    try {
      for (const e of fs.readdirSync(real, { withFileTypes: true })) {
        if (!e.name.startsWith('.') && e.isDirectory() && fs.lstatSync(path.join(real, e.name, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
          hasSkill = true;
          break;
        }
      }
    } catch {}
    if (hasSkill) out.push(cand);
  }
  return out;
}

export function writeIncludeReview(paths, review) {
  const dir = includeReviewDir(paths);
  ensurePrivateDir(paths);
  refuseSymlinkDir(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  writeJson(path.join(dir, review.id + '.json'), review, 0o600);
  return review;
}

export function readIncludeReview(paths, id) {
  if (!INCLUDE_REVIEW_RE.test(id ?? '')) return null;
  return readJson(path.join(includeReviewDir(paths), id + '.json'), null);
}

export function deleteIncludeReview(paths, id) {
  if (!INCLUDE_REVIEW_RE.test(id ?? '')) return false;
  const file = path.join(includeReviewDir(paths), id + '.json');
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return existed;
}

export function cancelSourceReviews(paths, sourceId) {
  const dir = includeReviewDir(paths);
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(dir, f);
    const doc = readJson(p, null);
    if (doc?.source_id === sourceId) fs.rmSync(p, { force: true });
  }
}

export function writeRestoredArchive(paths, sourceId, skillName, files, { fingerprintOf, inventory, now = () => Date.now() }) {
  const realGskills = fs.existsSync(paths.gskills) ? fs.realpathSync(paths.gskills) : path.resolve(paths.gskills);
  const root = paths.restored ? path.resolve(paths.restored) : path.join(realGskills, 'restored');
  const base = path.join(root, sourceId);
  refuseSymlinkDir(root);
  refuseSymlinkDir(base);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(root, 0o700); fs.chmodSync(base, 0o700); } catch {}
  const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let dest = path.join(base, stamp);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(base, stamp + '-' + i);
  const tmp = path.join(base, '.new-' + process.pid + '-' + Math.trunc(now()));
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  for (const f of files) {
    const full = path.join(tmp, f.path);
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
    fs.writeFileSync(full, f.data, { mode: f.mode === '100755' ? 0o700 : 0o600 });
  }
  const want = fingerprintOf(files);
  const actual = inventory(tmp, skillName).fingerprint;
  if (actual !== want) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return null;
  }
  fs.renameSync(tmp, dest);
  return dest;
}

function isAllowedOsSymlink(cur) {
  if (cur === '/tmp' || cur === '/var' || cur === '/etc') {
    return realPathSafe(cur) === '/private' + cur;
  }
  if (cur === '/var/run' || cur === '/private/var/run') {
    const realOs = realPathSafe(cur);
    return realOs === '/run' || realOs === '/private/var/run';
  }
  if (cur === '/bin' || cur === '/sbin' || cur === '/lib' || cur === '/lib64') {
    return realPathSafe(cur) === '/usr' + cur;
  }
  return false;
}

// Walks every segment from stopDir (exclusive) — or from filesystem root when
// stopDir is null, skipping only standard OS root symlinks — down to targetPath,
// returning { ok: true } or a structured failure for symlinks or unreadable
// ancestors (such as EACCES) without throwing.
export function inspectPathAncestors(targetPath, stopDir = null) {
  const resolved = path.resolve(targetPath);
  const rootPrefix = path.parse(resolved).root;
  let base = rootPrefix;
  if (stopDir) {
    const absStop = path.resolve(stopDir);
    if (resolved === absStop) return { ok: true };
    if (resolved.startsWith(absStop + path.sep)) base = absStop;
  }
  const rel = path.relative(base, resolved);
  if (!rel || rel === '.') {
    const res = lstatSafe(resolved);
    if (res.err) return { ok: false, kind: 'unreadable', path: resolved, code: res.err.code ?? 'EACCES', reason: resolved + ' is unreadable (' + (res.err.code ?? res.err.message) + ')' };
    if (res.st?.isSymbolicLink() && !(base === rootPrefix && isAllowedOsSymlink(resolved))) {
      return { ok: false, kind: 'symlink', path: resolved, reason: resolved + ' is a symbolic link' };
    }
    return { ok: true };
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = base;
  for (const part of parts) {
    cur = path.join(cur, part);
    const res = lstatSafe(cur);
    if (res.err) return { ok: false, kind: 'unreadable', path: cur, code: res.err.code ?? 'EACCES', reason: cur + ' is unreadable (' + (res.err.code ?? res.err.message) + ')' };
    if (!res.st) break;
    if (res.st.isSymbolicLink()) {
      if (base === rootPrefix && isAllowedOsSymlink(cur)) continue;
      return { ok: false, kind: 'symlink', path: cur, reason: cur + ' is a symbolic link' };
    }
  }
  return { ok: true };
}

export function findDisallowedSymlink(targetPath, stopDir = null) {
  const res = inspectPathAncestors(targetPath, stopDir);
  return !res.ok && res.kind === 'symlink' ? res.path : null;
}

// Checks whether an external harness root (outside $HOME, such as CODEX_HOME)
// has a disallowed symlink or unreadable ancestor anywhere down to the root.
export function inspectExternalRoot(paths, rootDir) {
  const rootResolved = path.resolve(rootDir);
  const homeResolved = path.resolve(paths.home);
  if (rootResolved.startsWith(homeResolved + path.sep)) return { ok: true };
  return inspectPathAncestors(rootResolved, null);
}

// Verifies that a tracked folder target is safe to write back into: inside its
// harness root, no symlink or unreadable ancestor (strictly under $HOME for
// in-home roots, or all the way to filesystem root for external CODEX_HOME),
// physical harness root matches any registered root_real, and no .git or
// installer marker present.
export function verifyWriteBackTarget(paths, harness, livePath, privRec = null) {
  const hrStatus = readHostRootsStatus(paths);
  if (hrStatus.status === 'corrupt') {
    return { ok: false, reason: 'host-roots.json is unreadable, so gskills cannot verify that ' + (livePath || 'this folder') + ' does not overlap an OpenClaw host root' };
  }
  const root = harnessRoots(paths).find((r) => r.harness === harness)?.dir;
  if (!root || !livePath) return { ok: false, reason: 'no harness folder path is known for this tracked source' };
  const resolved = path.resolve(livePath);
  const rootResolved = path.resolve(root);
  if (path.dirname(resolved) !== rootResolved) return { ok: false, reason: resolved + ' is not inside ' + root };
  if (overlapsHostRoot(paths, resolved, hrStatus.reals)) return { ok: false, reason: resolved + ' overlaps an OpenClaw host root, so gskills will not write back into it' };
  const homeResolved = path.resolve(paths.home);
  const insideHome = resolved.startsWith(homeResolved + path.sep);
  const anc = inspectPathAncestors(resolved, insideHome ? homeResolved : null);
  if (!anc.ok) return { ok: false, reason: anc.reason };
  const curPhysicalRoot = realPathSafe(rootResolved) ?? ocRealPath(rootResolved);
  if (privRec?.root_real && curPhysicalRoot !== privRec.root_real) {
    return { ok: false, reason: 'harness root ' + rootResolved + ' no longer resolves to its registered location' };
  }
  const at = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (at) {
    if (!at.isDirectory()) return { ok: false, reason: resolved + ' is not a directory' };
    if (fs.lstatSync(path.join(resolved, '.git'), { throwIfNoEntry: false })) return { ok: false, reason: resolved + ' is now a git checkout (.git)' };
    for (const marker of INSTALLER_MARKERS) {
      if (fs.lstatSync(path.join(resolved, marker), { throwIfNoEntry: false })) return { ok: false, reason: resolved + ' now holds another installer marker (' + marker + ')' };
    }
  }
  return { ok: true, root: rootResolved, rootReal: curPhysicalRoot, path: resolved };
}
