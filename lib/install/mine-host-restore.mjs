// OpenClaw host skill restore, checked put-back script + checked undo,
// hard-stop recovery, and keep-local / unkeep (Stage 2 Decisions 2B, 2D, 2L).
//
// Core invariant: gskills itself NEVER writes inside OpenClaw's folders
// (agent workspaces, state dir, extraDirs, or configs). Restore writes ONLY
// into $GSKILLS_HOME/restored/ and $GSKILLS_HOME/private/; ONLY the
// operator-executed put-back and undo scripts touch the host skill folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { writeBatch } from './mine-batch.mjs';
import {
  CAPTURE_POLICY_GEN,
  checkHostOwnership,
  checkHostRootsStale,
  collectHostCandidateKeys,
  computeContentDigest,
  computeRootsDigest,
  defaultRootFinder,
  DEPENDENCY_DIRS,
  discoverSkillsInRoot,
  effectiveSkipsForRoots,
  evaluateSkill,
  formatHostRootSkillsTrailer,
  formatKeepLocalDigestKeys,
  hasRedactedHostSegment,
  HOST_RECORDS,
  HOST_REF,
  HOST_SCHEMA,
  hostCacheFile,
  isExcludedOpenclawExtraDir,
  isRootSkipped,
  isSyntheticDepth0Key,
  isValidHostKey,
  lstatRootPath,
  MAX_HOST_DEPTH,
  mergeSkips,
  readGitRefDirect,
  readHostCache,
  readHostKeepLocal,
  readHostRecords,
  readHostRoots,
  readHostSkipsFile,
  readHostSnapshotFiles,
  redactHostFilePath,
  refuseHostOverlap,
  resolveHostNameFromLiveAndRecords,
  resolveHostRefStrict,
  resolveRedactedHostKey,
  safeDetail,
  safeHostKey,
  scanHostRestoreOpsJournal,
  SCANNER_GEN,
  scanPathOrText,
  shellSafeHostKeyArg,
  withinPath,
  writeHostCache,
  writeHostKeepLocal,
  writeHostRoots,
} from './mine-host.mjs';
import { ensurePrivateDir, privateRoot, realPathSafe } from './mine-track.mjs';
import { openclawStateDir, realPath as ocRealPath } from './openclaw.mjs';
import { BUN_SAFE_FLAGS, JUNK, parseFrontmatter, readJson, sha256, shellQuote, which, writeFileAtomic, writeJson } from './util.mjs';

export const STAGED_SKILL_MD = '.gskills-staged-SKILL.md';
export const PARKED_SKILL_MD = '.gskills-parked-SKILL.md';
export const CURRENT_DIGEST_VERSION = 2;

export const hostRestoreOpsDir = (paths) => path.join(privateRoot(paths), 'host-restore-ops');
export const hostRestoredRoot = (paths) => path.join(paths.gskills, 'restored');

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'bun', 'child_process', 'cluster', 'console',
  'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events',
  'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path',
  'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'sqlite',
  'stream', 'string_decoder', 'sys', 'test', 'timers', 'tls', 'trace_events', 'tty',
  'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

function compareEntries(a, b) {
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

const HASH_CHUNK_BYTES = 64 * 1024;

// Hashes one file in fixed 64 KiB reads, so a multi-gigabyte dependency or
// cache file never has to fit in a single buffer.
function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = fs.openSync(file, 'r');
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, HASH_CHUNK_BYTES, null);
      if (n <= 0) break;
      hash.update(n === HASH_CHUNK_BYTES ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function collectDirEntries(rootDir, prefix, entries, { hiddenSkillName = null, excludeTopName = null, digestVersion = CURRENT_DIGEST_VERSION } = {}) {
  const v = digestVersion === 1 ? 1 : 2;
  const names = fs.readdirSync(rootDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!prefix && hiddenSkillName && names.includes('SKILL.md') && names.includes(hiddenSkillName)) {
    return { conflict: true };
  }
  for (const name of names) {
    if (!prefix && excludeTopName && name === excludeTopName) continue;
    const full = path.join(rootDir, name);
    const rel = prefix ? prefix + '/' + name : name;
    const virtualRel = (!prefix && hiddenSkillName && name === hiddenSkillName) ? 'SKILL.md' : rel;
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      entries.push(['symlink', virtualRel, fs.readlinkSync(full)]);
    } else if (st.isDirectory()) {
      if (v === 1) {
        entries.push(['dir', virtualRel]);
      } else {
        entries.push(['dir', virtualRel, (st.mode & 0o7777).toString(8).padStart(3, '0')]);
      }
      const sub = collectDirEntries(full, virtualRel, entries, { digestVersion: v });
      if (sub?.conflict) return sub;
    } else if (st.isFile()) {
      const modeTag = v === 1
        ? ((st.mode & 0o111) ? '755' : '644')
        : (st.mode & 0o7777).toString(8).padStart(3, '0');
      entries.push(['file', virtualRel, modeTag, sha256File(full)]);
    } else {
      entries.push(['other', virtualRel, String(st.mode & 0o170000)]);
    }
  }
  return { conflict: false };
}

// Deterministic, symlink-safe SHA-256 digest of a directory tree (files, modes,
// bytes, directories, and symlink targets without following symlinks).
export function dirDigest(dir, { hiddenSkillName = null, excludeTopName = null, digestVersion = CURRENT_DIGEST_VERSION } = {}) {
  const v = digestVersion === 1 ? 1 : 2;
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  const entries = [];
  if (v !== 1) {
    entries.push(['dir', '.', (st.mode & 0o7777).toString(8).padStart(3, '0')]);
  }
  const res = collectDirEntries(dir, '', entries, { hiddenSkillName, excludeTopName, digestVersion: v });
  if (res?.conflict) return 'CONFLICT_DOUBLE_SKILL_MD';
  entries.sort(compareEntries);
  return sha256(JSON.stringify(entries));
}

// Lists a directory's digest entries with a hidden top-level SKILL.md (staged
// or parked name) mapped back to SKILL.md. Returns null when the path is not a
// plain directory.
function looseDirEntries(dir, excludeTopName = null, digestVersion = CURRENT_DIGEST_VERSION) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  const top = fs.readdirSync(dir);
  const hiddenSkillName = top.includes('SKILL.md')
    ? null
    : (top.includes(STAGED_SKILL_MD) ? STAGED_SKILL_MD : (top.includes(PARKED_SKILL_MD) ? PARKED_SKILL_MD : null));
  const entries = [];
  collectDirEntries(dir, '', entries, { hiddenSkillName, excludeTopName, digestVersion });
  return entries.map((e) => JSON.stringify(e));
}

// True when every entry under dir also exists, byte for byte, in at least one
// of the reference directories, so clearing dir cannot lose anything.
function dirOnlyHoldsKnownEntries(dir, excludeTopName, refDirs, digestVersion = CURRENT_DIGEST_VERSION) {
  try {
    const own = looseDirEntries(dir, excludeTopName, digestVersion);
    if (!own) return false;
    const known = new Set();
    for (const ref of refDirs) {
      if (!ref) continue;
      for (const e of looseDirEntries(ref, null, digestVersion) ?? []) known.add(e);
    }
    return own.every((e) => known.has(e));
  } catch {
    return false;
  }
}

function dirRootModeMatchesAny(dir, refDirs, digestVersion = CURRENT_DIGEST_VERSION) {
  if (digestVersion === 1) return true;
  try {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    const want = st.mode & 0o7777;
    for (const ref of refDirs) {
      if (!ref) continue;
      const rst = fs.lstatSync(ref, { throwIfNoEntry: false });
      if (rst && !rst.isSymbolicLink() && rst.isDirectory() && (rst.mode & 0o7777) === want) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// Decides how the checked undo script can finish an interrupted undo of a
// replaced skill. Mirrors the script's "undo-inspect" helper command.
function replacementUndoRetryAction(op, liveExcludeTop, digestVersion = CURRENT_DIGEST_VERSION) {
  const original = op.expected_live_digest;
  const installed = op.installed_digest || op.expected_installed_digest;
  if (!original || !installed) return 'unknown';
  const live = inspectDirAgainstDigests(op.live_path, { oldDigest: installed, newDigest: original, excludeTopName: liveExcludeTop, digestVersion }).state;
  const stage = op.undo_stage ? inspectDirAgainstDigests(op.undo_stage, { newDigest: original, digestVersion }).state : 'absent';
  const park = op.undo_park ? inspectDirAgainstDigests(op.undo_park, { oldDigest: installed, digestVersion }).state : 'absent';
  const stageOk = stage === 'matches_new' || stage === 'hidden_new';
  const backupOk = Boolean(op.backup_dir) && inspectDirAgainstDigests(op.backup_dir, { newDigest: original, digestVersion }).state === 'matches_new';
  const displacedOk = Boolean(op.displaced_dir) && inspectDirAgainstDigests(op.displaced_dir, { oldDigest: installed, digestVersion }).state === 'matches_old';
  const parkCanClean = park === 'absent' ||
    ((park === 'matches_old' || park === 'hidden_old') && (!op.displaced_dir || displacedOk)) ||
    (displacedOk && Boolean(op.undo_park) && dirOnlyHoldsKnownEntries(op.undo_park, null, [op.displaced_dir], digestVersion));
  if (park !== 'absent' && !parkCanClean) return 'park_conflict';
  if (typeof op.clear_verify_dir === 'string' && op.clear_verify_dir) {
    const cvSt = fs.lstatSync(op.clear_verify_dir, { throwIfNoEntry: false });
    if (cvSt) {
      const cvRefs = [
        backupOk ? op.backup_dir : null,
        stageOk ? op.undo_stage : null,
        displacedOk ? op.displaced_dir : null,
        (park === 'matches_old' || park === 'hidden_old') ? op.undo_park : null,
      ];
      const cvState = inspectDirAgainstDigests(op.clear_verify_dir, { oldDigest: installed, newDigest: original, digestVersion }).state;
      const cvKnown = !cvSt.isSymbolicLink() && cvSt.isDirectory() && (
        cvState === 'empty' || cvState === 'matches_old' || cvState === 'hidden_old' ||
        cvState === 'matches_new' || cvState === 'hidden_new' ||
        dirOnlyHoldsKnownEntries(op.clear_verify_dir, null, cvRefs, digestVersion)
      );
      if (!cvKnown) return 'clear_verify_conflict';
    }
  }
  if (live === 'matches_new') return 'finalize';
  if (live === 'hidden_new') return 'unhide';
  if (live === 'matches_old' || live === 'hidden_old') return 'restart';
  if (!op.is_depth0) {
    if (live !== 'absent') return 'unknown';
    return stageOk ? 'place_stage' : (backupOk ? 'restage' : 'unknown');
  }
  const undoModeRefs = [
    backupOk ? op.backup_dir : null,
    stageOk ? op.undo_stage : null,
    displacedOk ? op.displaced_dir : null,
    (park === 'matches_old' || park === 'hidden_old') ? op.undo_park : null,
  ];
  if (live === 'empty' && stageOk && dirRootModeMatchesAny(op.live_path, undoModeRefs, digestVersion)) return 'place_stage';
  const undoKnownRefs = [op.backup_dir, displacedOk ? op.displaced_dir : null];
  if ((live === 'empty' || live === 'other') && backupOk
    && dirRootModeMatchesAny(op.live_path, undoModeRefs, digestVersion)
    && dirOnlyHoldsKnownEntries(op.live_path, liveExcludeTop, undoKnownRefs, digestVersion)) {
    return 'copy_from_backup';
  }
  return 'unknown';
}

function restoredFileMode(gitMode, liveMode, { ownerOnlyDefault = false } = {}) {
  const isExec = gitMode === '100755';
  if (typeof liveMode === 'number') {
    const gRead = (liveMode & 0o040) ? 0o040 : 0;
    const gExec = (isExec && (liveMode & 0o050)) ? 0o010 : 0;
    const oRead = (liveMode & 0o004) ? 0o004 : 0;
    const oExec = (isExec && (liveMode & 0o005)) ? 0o001 : 0;
    return (isExec ? 0o700 : 0o600) | gRead | gExec | oRead | oExec;
  }
  if (ownerOnlyDefault) return isExec ? 0o700 : 0o600;
  return isExec ? 0o755 : 0o644;
}

function restoredDirMode(liveMode, { ownerOnlyDefault = true } = {}) {
  if (typeof liveMode === 'number') {
    return 0o700 | (liveMode & 0o7077);
  }
  return ownerOnlyDefault ? 0o700 : 0o755;
}

// Walks relPosixPath segment-by-segment under baseDir without following symlinks.
// Returns null if any ancestor is absent, a symlink, or a non-directory (never
// throws ENOTDIR when a historical directory overlaps a live regular file).
// Throws on permission/IO errors so callers can raise GSKILLS_MINE_HOST_UNREADABLE.
function safeLstatUnderDir(baseDir, relPosixPath) {
  const segs = relPosixPath.split('/').filter(Boolean);
  let cur = baseDir;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]);
    let st;
    try {
      st = fs.lstatSync(cur, { throwIfNoEntry: false });
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
      throw e;
    }
    if (!st) return null;
    if (i < segs.length - 1) {
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } else {
      return st;
    }
  }
  return null;
}

// Computes the exact digest that dirDigest() will produce once restoredFiles
// and carriedDepDirs (copied from liveDir) are combined in staging/live.
export function computeExpectedInstalledDigest(restoredFiles, liveDir, carriedDepDirs = [], {
  rootDirMode = 0o700,
  dirModes = null,
  digestVersion = CURRENT_DIGEST_VERSION,
} = {}) {
  const v = digestVersion === 1 ? 1 : 2;
  const byKey = new Map();
  const occupiedPaths = new Set();
  const addEntry = (e) => byKey.set(e[0] + '\0' + e[1], e);
  const modeTagOf = (m) => (m & 0o7777).toString(8).padStart(3, '0');
  if (v !== 1) {
    addEntry(['dir', '.', modeTagOf(rootDirMode)]);
  }
  const addAncestors = (rel) => {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const anc = parts.slice(0, i).join('/');
      occupiedPaths.add(anc);
      if (v === 1) {
        addEntry(['dir', anc]);
      } else {
        const m = dirModes instanceof Map && dirModes.has(anc) ? dirModes.get(anc) : 0o700;
        addEntry(['dir', anc, modeTagOf(m)]);
      }
    }
  };
  for (const f of restoredFiles) {
    occupiedPaths.add(f.path);
    addAncestors(f.path);
    const mode = typeof f.resolvedMode === 'number' ? f.resolvedMode : (f.mode === '100755' ? 0o755 : 0o644);
    const modeTag = v === 1 ? ((mode & 0o111) ? '755' : '644') : modeTagOf(mode);
    addEntry(['file', f.path, modeTag, sha256(f.data)]);
  }
  if (liveDir && carriedDepDirs.length) {
    for (const dep of carriedDepDirs) {
      if (occupiedPaths.has(dep) || restoredFiles.some((f) => f.path === dep || f.path.startsWith(dep + '/'))) continue;
      const fullDep = path.join(liveDir, ...dep.split('/'));
      const st = fs.lstatSync(fullDep, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      addAncestors(dep);
      addEntry(v === 1 ? ['dir', dep] : ['dir', dep, modeTagOf(st.mode)]);
      const depEntries = [];
      collectDirEntries(fullDep, dep, depEntries, { digestVersion: v });
      for (const e of depEntries) addEntry(e);
    }
  }
  const entries = [...byKey.values()].sort(compareEntries);
  return sha256(JSON.stringify(entries));
}

// Walks a live skill folder read-only and returns sorted POSIX relative paths
// of dependency folders (node_modules, .venv, __pycache__, .cache) that history
// does not hold.
export function findLiveDependencyDirs(liveDir, { throwOnError = false } = {}) {
  const found = [];
  const walk = (dir, prefix) => {
    let names;
    try {
      names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch (e) {
      if (throwOnError && e?.code !== 'ENOENT') throw e;
      return;
    }
    for (const name of names) {
      if (name === '.git') continue;
      const full = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(full, { throwIfNoEntry: false });
      } catch (e) {
        if (throwOnError && e?.code !== 'ENOENT') throw e;
        continue;
      }
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      const rel = prefix ? prefix + '/' + name : name;
      if (DEPENDENCY_DIRS.has(name)) {
        found.push(rel);
      } else {
        walk(full, rel);
      }
    }
  };
  walk(liveDir, '');
  return found.sort();
}

function stripJsComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function barePackageName(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#')) return null;
  if (/^(?:node|bun|http|https|file|data):/i.test(spec)) return null;
  const top = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  if (NODE_BUILTINS.has(top)) return null;
  return top;
}

function nodeModulesAncestorChain(parentDir) {
  const out = [];
  let cur = parentDir || '.';
  while (true) {
    out.push(cur === '.' ? 'node_modules' : cur + '/node_modules');
    if (cur === '.') break;
    cur = path.posix.dirname(cur);
  }
  return out;
}

// Inspects restored snapshot files for entry points or manifests that require
// dependency folders not stored in git history (Decision 2L).
export function detectNeededDependencyDirs(files) {
  const reqsByDir = new Map();
  const add = (dir, reason, satisfiers = null) => {
    if (!reqsByDir.has(dir)) reqsByDir.set(dir, []);
    const satList = [...new Set(Array.isArray(satisfiers) && satisfiers.length ? satisfiers : [dir])];
    const satKey = satList.join('\0');
    const list = reqsByDir.get(dir);
    if (!list.some((r) => r.reason === reason && r.satKey === satKey)) {
      list.push({ reason, satisfiers: satList, satKey });
    }
  };

  const pkgJsonDirs = new Set();
  const manifestDirs = new Set();
  const nestedRelPaths = [];
  for (const f of files) {
    const b = path.posix.basename(f.path);
    const p = path.posix.dirname(f.path);
    if (b === 'package.json') pkgJsonDirs.add(p);
    if (b === 'package.json' || b === 'requirements.txt' || b === 'Pipfile' || b === 'pyproject.toml') manifestDirs.add(p);
    if (p !== '.') nestedRelPaths.push(f.path);
  }
  const subCwdParents = new Set();
  const rootInvokedFiles = new Set();
  const escapeRe = (s) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  for (const f of files) {
    const p = path.posix.dirname(f.path);
    if (p !== '.') continue;
    const b = path.posix.basename(f.path);
    if (!(b === 'SKILL.md' || /\.(?:sh|bash|zsh|py|mjs|js|ts|cjs)$/i.test(b) || f.mode === '100755')) continue;
    if (f.data.includes(0)) continue;
    const rootText = f.data.toString('utf8');
    const cdRe = /\bcd\s+["']?(?:\.\/)?([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)["']?(?:\s|;|&&|\|\||$)/g;
    let cm;
    while ((cm = cdRe.exec(rootText)) !== null) {
      const normSub = path.posix.normalize(cm[1]).replace(/\/+$/, '');
      if (normSub && normSub !== '.' && !normSub.startsWith('..')) subCwdParents.add(normSub);
    }
    for (const nrel of nestedRelPaths) {
      if (new RegExp('(?:^|[\\s\x60\'"(;&|])(?:\\.\\/)?' + escapeRe(nrel) + '(?:$|[\\s\x60\'")&;|])').test(rootText)) {
        rootInvokedFiles.add(nrel);
      }
    }
  }
  const nearestNodeModulesDir = (parentDir) => {
    let cur = parentDir || '.';
    while (true) {
      if (pkgJsonDirs.has(cur)) return cur === '.' ? 'node_modules' : cur + '/node_modules';
      if (cur === '.') break;
      cur = path.posix.dirname(cur);
    }
    return parentDir === '.' ? 'node_modules' : parentDir + '/node_modules';
  };

  for (const f of files) {
    const rel = f.path;
    const base = path.posix.basename(rel);
    const parent = path.posix.dirname(rel);
    const subDir = (name) => (parent === '.' ? name : parent + '/' + name);
    let text = null;
    const readText = () => {
      if (text !== null) return text;
      if (f.data.includes(0)) { text = ''; return text; }
      text = f.data.toString('utf8');
      return text;
    };

    if (base === 'package.json') {
      try {
        const pkg = JSON.parse(readText());
        const depCount =
          Object.keys(pkg?.dependencies ?? {}).length +
          Object.keys(pkg?.optionalDependencies ?? {}).length +
          Object.keys(pkg?.peerDependencies ?? {}).length;
        if (depCount > 0) add(subDir('node_modules'), rel + ' declares dependencies', nodeModulesAncestorChain(parent));
      } catch {}
    }

    if (base === 'requirements.txt') {
      const hasPkg = readText().split(/\r?\n/).some((l) => {
        const t = l.trim();
        return t && !t.startsWith('#') && !t.startsWith('-r') && !t.startsWith('--');
      });
      if (hasPkg) add(subDir('.venv'), rel + ' declares Python dependencies', [subDir('.venv')]);
    }

    if (base === 'Pipfile') {
      add(subDir('.venv'), rel + ' declares Python dependencies', [subDir('.venv')]);
    }

    if (base === 'pyproject.toml') {
      const t = readText();
      const projBlock = /(?:^|\r?\n)\[project\][ \t]*(?:\r?\n|$)([\s\S]*?)(?=\r?\n\[|$)/.exec(t);
      const projDeps = projBlock ? /(?:^|\r?\n)\s*dependencies\s*=\s*\[([\s\S]*?)\]/.exec(projBlock[1]) : null;
      if (projDeps && /["'\x27][^"'\x27]+["'\x27]/.test(projDeps[1])) {
        add(subDir('.venv'), rel + ' declares Python dependencies', [subDir('.venv')]);
      }
      const poetryBlock = /(?:^|\r?\n)\[tool\.poetry\.dependencies\][ \t]*(?:\r?\n|$)([\s\S]*?)(?=\r?\n\[|$)/.exec(t);
      if (poetryBlock && poetryBlock[1].split(/\r?\n/).some((l) => {
        const m = /^\s*([A-Za-z0-9_.-]+)\s*=/.exec(l);
        return m && m[1].toLowerCase() !== 'python';
      })) {
        add(subDir('.venv'), rel + ' declares Python dependencies', [subDir('.venv')]);
      }
    }

    if (/\.(?:[cm]?js|[cm]?ts)$/i.test(base)) {
      const code = stripJsComments(readText());
      const chain = nodeModulesAncestorChain(parent);
      const targetNm = nearestNodeModulesDir(parent);
      const importRe = /(?:\bimport\s+(?:[^'"\n]*?\bfrom\s+)?|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
      let m;
      while ((m = importRe.exec(code)) !== null) {
        const pkg = barePackageName(m[1]);
        if (pkg) add(targetNm, rel + ' imports ' + pkg, chain);
      }
      if (/(?:^|[^\w.-])(?:\.\/)?node_modules\//.test(code)) {
        add(targetNm, rel + ' references node_modules/', chain);
      }
    }

    if (base === 'SKILL.md' || /\.(?:sh|bash|zsh|py|mjs|js|ts|cjs)$/i.test(base) || f.mode === '100755') {
      const t = readText();
      if (/(?:^|[^\w.-])(?:\.\/)?node_modules\/(?:\.bin\/|\S)/.test(t)) {
        const targetNm = nearestNodeModulesDir(parent);
        add(targetNm, rel + ' references node_modules/', nodeModulesAncestorChain(parent));
      }
      const selfAnchored = parent !== '.' && /dirname\s+["']?\$0|\bBASH_SOURCE\b|\b__dirname\b|\b__file__\b|Path\s*\(\s*__file__\s*\)/.test(t);
      const addCwdDep = (dep, verb) => {
        if (parent === '.') {
          add(dep, rel + ' ' + verb, [dep]);
        } else if (selfAnchored || subCwdParents.has(parent) || manifestDirs.has(parent)) {
          const target = subDir(dep);
          add(target, rel + ' ' + verb, [target]);
        } else if (rootInvokedFiles.has(rel)) {
          add(dep, rel + ' ' + verb, [dep]);
        } else {
          add(dep, rel + ' ' + verb, [dep, subDir(dep)]);
        }
      };
      const addRelativeUpRefs = (re, dep, verb) => {
        let rm;
        while ((rm = re.exec(t)) !== null) {
          const resolved = path.posix.normalize(path.posix.join(parent, rm[1] + dep));
          if (!resolved.startsWith('..') && resolved !== '.') add(resolved, rel + ' ' + verb, [resolved]);
        }
      };
      addRelativeUpRefs(/(?:^|[^\w./-])((?:\.\.\/)+)\.venv\/(?:bin|Scripts)\//gi, '.venv', 'invokes .venv');
      addRelativeUpRefs(/(?:source|\.)\s+((?:\.\.\/)+)\.venv\/bin\/activate/g, '.venv', 'invokes .venv');
      addRelativeUpRefs(/(?:^|[^\w./-])((?:\.\.\/)+)\.cache\//g, '.cache', 'references .cache/');
      addRelativeUpRefs(/(?:^|[^\w./-])((?:\.\.\/)+)__pycache__\//g, '__pycache__', 'references __pycache__/');
      if (/(?:^|[^\w./-])(?:\.\/)?\.venv\/(?:bin|Scripts)\//i.test(t) || /(?:source|\.)\s+(?:\.\/)?\.venv\/bin\/activate/.test(t)) {
        addCwdDep('.venv', 'invokes .venv');
      }
      if (/(?:^|[^\w./-])(?:\.\/)?\.cache\//.test(t)) {
        addCwdDep('.cache', 'references .cache/');
      }
      if (/(?:^|[^\w./-])(?:\.\/)?__pycache__\//.test(t)) {
        addCwdDep('__pycache__', 'references __pycache__/');
      }
    }
  }

  return [...reqsByDir.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dir, reqs]) => {
      const reasons = [];
      for (const r of reqs) {
        if (!reasons.includes(r.reason)) reasons.push(r.reason);
      }
      const entry = { dir, reasons };
      Object.defineProperty(entry, 'requirements', {
        value: reqs.map(({ reason, satisfiers }) => ({ reason, satisfiers })),
        enumerable: false,
      });
      return entry;
    });
}

export function computeMissingDependencyDirs(needed, carriedDepDirs = []) {
  const carriedSet = new Set(carriedDepDirs);
  const missing = [];
  for (const entry of needed) {
    const { dir } = entry;
    if (Array.isArray(entry.requirements) && entry.requirements.length) {
      const unsatisfied = entry.requirements.filter((req) => !req.satisfiers.some((s) => carriedSet.has(s)));
      if (!unsatisfied.length) continue;
      const reasons = [];
      for (const req of unsatisfied) {
        if (!reasons.includes(req.reason)) reasons.push(req.reason);
      }
      missing.push({ dir, reasons });
      continue;
    }
    if (carriedSet.has(dir)) continue;
    if (dir.endsWith('/node_modules')) {
      const parent = path.posix.dirname(dir);
      if (nodeModulesAncestorChain(parent).some((anc) => carriedSet.has(anc))) continue;
    }
    missing.push({ dir, reasons: [...(entry.reasons ?? [])] });
  }
  return missing;
}

function ensureRealDir(dir, mode = 0o700) {
  const abs = path.resolve(dir);
  const parts = abs.split(path.sep);
  let cur = abs.startsWith(path.sep) ? path.sep : '';
  for (const seg of parts) {
    if (!seg) continue;
    cur = cur ? path.join(cur, seg) : seg;
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      fs.mkdirSync(cur, { mode });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new GskillsError('GSKILLS_MINE_ADMISSION', cur + ' is a symbolic link or not a directory, so gskills will not write through it. Nothing was changed.', {
        fix: 'Replace ' + cur + ' with a plain directory, then run the command again',
      });
    }
  }
}

function ensureNoSymlinkSegments(baseDir, relSegs) {
  let cur = baseDir;
  for (const seg of relSegs) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return { exists: false, lastChecked: cur };
    if (st.isSymbolicLink()) return { symlink: true, path: cur };
  }
  const finalSt = fs.lstatSync(cur, { throwIfNoEntry: false });
  return { exists: Boolean(finalSt), st: finalSt, symlink: Boolean(finalSt?.isSymbolicLink()), path: cur };
}

// Resolves a host skill target (host/<label>/<path> or unambiguous frontmatter
// name across host-records, live roots, and optional keep-local list).
export function resolveHostWriteTarget(paths, target, { g = null, includeLive = true, includeKeepLocal = false, env = process.env } = {}) {
  if (!target || typeof target !== 'string') return { kind: 'none' };
  const trimmed = target.trim();
  if (!trimmed) return { kind: 'none' };
  const rootsRes = readHostRoots(paths);
  const rootsDoc = rootsRes.status === 'ok' ? rootsRes.doc : null;
  let hostRecs = null;
  if (g && resolveHostRefStrict(g, HOST_RECORDS)) {
    try { hostRecs = readHostRecords(g, { hasRef: true }); } catch { hostRecs = null; }
  }
  if (trimmed.startsWith('host/')) {
    if (!isValidHostKey(trimmed)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid host path "' + safeDetail(trimmed) + '".', {
        fix: 'Use host/<label>/<path> (gskills mine log --source host lists saved host skills)',
      });
    }
    if (hasRedactedHostSegment(trimmed)) {
      const filterLabel = trimmed.split('/')[1];
      const cands = collectHostCandidateKeys(paths, {
        rootsDoc: includeLive ? rootsDoc : null,
        hostRecs,
        includeLive,
        includeKeepLocal: true,
        includeSkips: true,
        filterLabel,
        env,
      });
      return resolveRedactedHostKey(trimmed, cands);
    }
    return { kind: 'exact', key: trimmed };
  }
  const extraKeys = includeKeepLocal ? Object.keys(readHostKeepLocal(paths).skills) : [];
  const matches = resolveHostNameFromLiveAndRecords(includeLive ? rootsDoc : null, trimmed, { hostRecs, extraKeys, env });
  if (matches.length === 1) return { kind: 'name', key: matches[0] };
  if (matches.length > 1) return { kind: 'ambiguous', matches };
  return { kind: 'none' };
}

function checkRootLiveIdentity(root) {
  const { st, err, isSymlink } = lstatRootPath(root.path, root.anchor ?? null);
  if (err) {
    throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Could not read root ' + root.label + ': ' + (err.code ?? err.message), {
      fix: 'Fix permissions on that root and run the command again',
    });
  }
  if (isSymlink) {
    throw new GskillsError('GSKILLS_MINE_HOST_LINKED', 'Root ' + root.label + ' is a symbolic link, so gskills refuses to target it.', {
      fix: 'Replace the symbolic link with a real directory and run gskills mine host refresh',
    });
  }
  if (!st || !st.isDirectory()) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Root ' + root.label + ' no longer exists on disk.', {
      fix: 'Run gskills mine host refresh',
    });
  }
  const curReal = realPathSafe(root.path) ?? ocRealPath(root.path);
  if (
    (root.dev !== undefined && root.dev !== null && String(st.dev) !== String(root.dev)) ||
    (root.ino !== undefined && root.ino !== null && String(st.ino) !== String(root.ino)) ||
    (root.real && curReal !== root.real)
  ) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Root ' + root.label + ' changed identity since host-roots.json was recorded.', {
      fix: 'Run gskills mine host refresh, then run the command again',
    });
  }
  return { st, real: curReal };
}

function readOpRecord(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  const doc = readJson(file, null);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.op_id !== 'string') return null;
  return doc;
}

function inspectDirAgainstDigests(dir, { oldDigest = null, newDigest = null, excludeTopName = null, digestVersion = CURRENT_DIGEST_VERSION } = {}) {
  try {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) return { state: 'absent', digest: null };
    if (st.isSymbolicLink()) return { state: 'symlink', digest: null };
    if (!st.isDirectory()) return { state: 'not_dir', digest: null };
    const topEntries = fs.readdirSync(dir).filter((n) => !excludeTopName || n !== excludeTopName);
    const hasSkill = Boolean(fs.lstatSync(path.join(dir, 'SKILL.md'), { throwIfNoEntry: false }));
    const hasStaged = Boolean(fs.lstatSync(path.join(dir, STAGED_SKILL_MD), { throwIfNoEntry: false }));
    const hasParked = Boolean(fs.lstatSync(path.join(dir, PARKED_SKILL_MD), { throwIfNoEntry: false }));
    if (!hasSkill && hasStaged) {
      const d = dirDigest(dir, { hiddenSkillName: STAGED_SKILL_MD, excludeTopName, digestVersion });
      return { state: newDigest && d === newDigest ? 'hidden_new' : 'other', digest: d };
    }
    if (!hasSkill && hasParked) {
      const d = dirDigest(dir, { hiddenSkillName: PARKED_SKILL_MD, excludeTopName, digestVersion });
      if (oldDigest && d === oldDigest) return { state: 'hidden_old', digest: d };
      if (newDigest && d === newDigest) return { state: 'hidden_new', digest: d };
      return { state: 'other', digest: d };
    }
    const d = dirDigest(dir, { excludeTopName, digestVersion });
    if (newDigest && d === newDigest) return { state: 'matches_new', digest: d };
    if (oldDigest && d === oldDigest) return { state: 'matches_old', digest: d };
    if (topEntries.length === 0) return { state: 'empty', digest: d };
    return { state: 'other', digest: d };
  } catch (e) {
    return { state: 'unreadable', digest: null, error: e?.code ?? 'unreadable' };
  }
}

function safeRestoredRelSegments(relSegs) {
  const wholeFlagged = scanPathOrText('/' + relSegs.join('/')).length > 0;
  return relSegs.map((seg) => (
    (wholeFlagged || scanPathOrText(seg).length > 0) ? 'redacted-' + sha256(seg).slice(0, 8) : seg
  ));
}

function redactFsPathForDisplay(fsPath, hostKey = null, rootPath = null, { homeDir = null, gskillsHome = null } = {}) {
  if (!fsPath || typeof fsPath !== 'string') return fsPath;
  const effHome = homeDir || process.env.HOME || null;
  const redactAbs = (absPath) => {
    const isAbs = path.isAbsolute(absPath);
    const segs = absPath.split(path.sep).filter(Boolean);
    const safeSegs = segs.map((seg) => (
      scanPathOrText(seg).length > 0 ? '<redacted-' + sha256(seg).slice(0, 8) + '>' : seg
    ));
    const joined = (isAbs ? path.sep : '') + safeSegs.join(path.sep);
    return scanPathOrText(joined).length > 0 ? '<redacted-path-' + sha256(absPath).slice(0, 8) + '>' : joined;
  };
  const redactRel = (rel) => {
    const segs = rel.split(path.sep).filter(Boolean);
    const perSeg = segs.map((seg) => (
      scanPathOrText(seg).length > 0 ? '<redacted-' + sha256(seg).slice(0, 8) + '>' : seg
    ));
    if (scanPathOrText('/' + perSeg.join('/')).length > 0) {
      return segs.map((seg) => '<redacted-' + sha256(seg).slice(0, 8) + '>');
    }
    return perSeg;
  };
  const formatBase = (base) => {
    if (effHome && base && withinPath(base, effHome) && scanPathOrText(effHome).length > 0) {
      return base === effHome ? '~' : path.join('~', ...redactRel(path.relative(effHome, base)));
    }
    return scanPathOrText(base).length > 0 ? redactAbs(base) : base;
  };
  if (rootPath && withinPath(fsPath, rootPath)) {
    const rel = fsPath === rootPath ? '' : path.relative(rootPath, fsPath);
    const baseDisp = formatBase(rootPath);
    if (!rel) return baseDisp;
    const keyFlagged = Boolean(hostKey && safeHostKey(hostKey) !== hostKey);
    const relFlagged = scanPathOrText('/' + rel.split(path.sep).join('/')).length > 0;
    return path.join(baseDisp, ...(keyFlagged || relFlagged ? redactRel(rel) : rel.split(path.sep).filter(Boolean)));
  }
  if (gskillsHome && withinPath(fsPath, gskillsHome)) {
    const rel = fsPath === gskillsHome ? '' : path.relative(gskillsHome, fsPath);
    const baseDisp = formatBase(gskillsHome);
    return rel ? path.join(baseDisp, ...redactRel(rel)) : baseDisp;
  }
  if (effHome && withinPath(fsPath, effHome)) {
    const rel = fsPath === effHome ? '' : path.relative(effHome, fsPath);
    const baseDisp = scanPathOrText(effHome).length > 0 ? '~' : effHome;
    return rel ? path.join(baseDisp, ...redactRel(rel)) : baseDisp;
  }
  if (scanPathOrText(fsPath).length > 0) return redactAbs(fsPath);
  return fsPath;
}

function formatRunnableScriptCommand(scriptPath, flag = '', { homeDir = null, gskillsHome = null, env = null, includePaths = true } = {}) {
  if (!scriptPath || typeof scriptPath !== 'string') return null;
  const suffix = flag ? ' ' + flag : '';
  const stripOwnScriptTag = (p) => String(p).replace(/-[0-9a-f]{12}-[0-9a-f]{12}-(?:putback|undo)\.sh$/, '.sh');
  const pathFlagged = scanPathOrText(stripOwnScriptTag(scriptPath)).length > 0;
  const relIsClean = (rel) => scanPathOrText('/' + stripOwnScriptTag(rel).split(path.sep).join('/')).length === 0;
  let gskillsFallback = null;
  let homeFallback = null;
  const envHome = env?.HOME ?? null;
  const effHome = homeDir ?? envHome ?? process.env.HOME ?? null;
  const homeVarMatches = !envHome || envHome === effHome;
  if (effHome && homeVarMatches && scriptPath !== effHome && withinPath(scriptPath, effHome)) {
    const rel = path.relative(effHome, scriptPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const cand = 'sh "$HOME"' + shellQuote(path.sep + rel) + suffix;
      if (relIsClean(rel)) {
        if (scanPathOrText(effHome).length > 0 || pathFlagged) return cand;
      } else {
        homeFallback = cand;
      }
    }
  }
  const envGskills = env?.GSKILLS_HOME ?? process.env.GSKILLS_HOME ?? null;
  const effGskills = gskillsHome ?? envGskills;
  if (effGskills && envGskills === effGskills && scriptPath !== effGskills && withinPath(scriptPath, effGskills)) {
    const rel = path.relative(effGskills, scriptPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const cand = 'sh "$GSKILLS_HOME"' + shellQuote(path.sep + rel) + suffix;
      if (relIsClean(rel)) {
        if (scanPathOrText(effGskills).length > 0 || pathFlagged) return cand;
      } else {
        gskillsFallback = cand;
      }
    }
  }
  if (!pathFlagged) return 'sh ' + shellQuote(scriptPath) + suffix;
  if (!includePaths) return null;
  const betweenFlagged = Boolean(
    effHome && effGskills && effHome !== effGskills && withinPath(effGskills, effHome)
    && !relIsClean(path.relative(effHome, effGskills)),
  );
  return (betweenFlagged ? (gskillsFallback ?? homeFallback) : (homeFallback ?? gskillsFallback))
    ?? ('sh ' + shellQuote(scriptPath) + suffix);
}

function sanitizeDependencyReason(reason) {
  const s = String(reason ?? '');
  const m = /^(.+?)\s+(declares dependencies|declares Python dependencies|imports .+|references .+|invokes .+)$/.exec(s);
  if (m) {
    const safeFile = redactHostFilePath(m[1], { isHostPrefixed: false });
    const rest = m[2].startsWith('imports ')
      ? 'imports ' + (scanPathOrText(m[2].slice(8)).length ? '<redacted>' : m[2].slice(8))
      : m[2];
    const combined = safeFile + ' ' + rest;
    return scanPathOrText(combined).length ? safeDetail(combined) : combined;
  }
  return safeDetail(s);
}

function sanitizeMissingDepEntry(entry) {
  return {
    dir: redactHostFilePath(entry.dir, { isHostPrefixed: false }),
    reasons: (entry.reasons ?? []).map(sanitizeDependencyReason),
  };
}

function unknownFallbackOp(op, file, errMsg, { includePaths = true, homeDir = null, gskillsHome = null } = {}) {
  const hk = typeof op?.host_key === 'string' ? op.host_key : null;
  const rp = typeof op?.root_path === 'string' ? op.root_path : null;
  const effGskills = gskillsHome ?? (file ? path.dirname(path.dirname(path.dirname(file))) : null);
  const dispOpts = { homeDir, gskillsHome: effGskills };
  return {
    op_id: op?.op_id ?? path.basename(file, '.json'),
    host_key: hk ? safeHostKey(hk) : 'host/unknown',
    status: op?.status ?? 'in_progress',
    phase: op?.phase ?? 'unknown',
    state: 'unknown',
    reason: 'Could not inspect recovery folders (' + safeDetail(errMsg) + '); refusing automatic recovery.',
    root_matches: false,
    was_absent: Boolean(op?.was_absent),
    live_state: 'unreadable',
    stage_state: 'unreadable',
    park_state: 'unreadable',
    backup_state: 'unreadable',
    can_resume: false,
    can_putback: false,
    resume_command: null,
    putback_command: null,
    ...(includePaths ? {
      paths: {
        live: redactFsPathForDisplay(op?.live_path ?? null, hk, rp, dispOpts),
        stage: redactFsPathForDisplay(op?.stage_dir ?? null, hk, rp, dispOpts),
        park: redactFsPathForDisplay(op?.old_park_dir ?? null, hk, rp, dispOpts),
        backup: redactFsPathForDisplay(op?.backup_dir ?? null, hk, rp, dispOpts),
        archive: redactFsPathForDisplay(op?.archive_dir ?? null, hk, rp, dispOpts),
        putback_script: redactFsPathForDisplay(op?.putback_script ?? null, hk, rp, dispOpts),
        op_file: redactFsPathForDisplay(file, hk, rp, dispOpts),
      },
    } : {}),
    updated_at: op?.updated_at ?? op?.created_at ?? null,
  };
}

// 100% read-only inspection of one interrupted put-back or undo operation.
export function inspectHostRestoreOp(op, { includePaths = true, homeDir = null, gskillsHome = null, env = null } = {}) {
  const digestVersion = op?.digest_version === 2 ? 2 : 1;
  const effGskills = gskillsHome ?? (op?.op_file ? path.dirname(path.dirname(path.dirname(op.op_file))) : null);
  const dispOpts = { homeDir: homeDir ?? env?.HOME ?? null, gskillsHome: effGskills };
  let rootMatches = false;
  try {
    const rootSt = fs.lstatSync(op.root_path, { throwIfNoEntry: false });
    const rootBig = rootSt && !rootSt.isSymbolicLink() ? fs.lstatSync(op.root_path, { bigint: true }) : null;
    const rootReal = rootSt && !rootSt.isSymbolicLink() ? (realPathSafe(op.root_path) ?? null) : null;
    rootMatches = Boolean(
      rootSt &&
      !rootSt.isSymbolicLink() &&
      rootSt.isDirectory() &&
      rootReal === op.root_real &&
      rootBig &&
      String(rootBig.dev) === String(op.root_dev) &&
      String(rootBig.ino) === String(op.root_ino)
    );
  } catch {
    rootMatches = false;
  }

  const oldDigest = op.was_absent ? null : op.expected_live_digest;
  const newDigest = op.expected_installed_digest;
  const isUndoOp = op.status === 'undo_in_progress';
  const liveExcludeTop = (op.is_depth0 && op.stage_inside_root && op.op_temp_dir) ? path.basename(op.op_temp_dir) : null;
  const live = inspectDirAgainstDigests(op.live_path, { oldDigest, newDigest, excludeTopName: liveExcludeTop, digestVersion });
  const stage = isUndoOp
    ? (op.undo_stage ? inspectDirAgainstDigests(op.undo_stage, { oldDigest, digestVersion }) : { state: 'absent', digest: null })
    : inspectDirAgainstDigests(op.stage_dir, { newDigest, digestVersion });
  const park = isUndoOp
    ? (op.undo_park ? inspectDirAgainstDigests(op.undo_park, { newDigest, digestVersion }) : { state: 'absent', digest: null })
    : (op.old_park_dir ? inspectDirAgainstDigests(op.old_park_dir, { oldDigest, digestVersion }) : { state: 'absent', digest: null });
  const backup = op.backup_dir ? inspectDirAgainstDigests(op.backup_dir, { oldDigest, digestVersion }) : { state: 'absent', digest: null };
  const archive = op.archive_dir ? inspectDirAgainstDigests(op.archive_dir, { newDigest: op.expected_archive_digest, digestVersion }) : { state: 'absent', digest: null };

  const sameOldNew = Boolean(oldDigest && newDigest && oldDigest === newDigest);
  const liveMatchesOld = live.state === 'matches_old' || live.state === 'hidden_old' || (sameOldNew && (live.state === 'matches_new' || live.state === 'hidden_new'));
  const hasValidOldCopy = op.was_absent
    ? true
    : (liveMatchesOld || park.state === 'matches_old' || park.state === 'hidden_old' || backup.state === 'matches_old');
  const hasValidNewSource =
    live.state === 'matches_new' ||
    live.state === 'hidden_new' ||
    stage.state === 'matches_new' ||
    stage.state === 'hidden_new' ||
    (archive.state === 'matches_new' && hasValidOldCopy);

  let state = 'unknown';
  let canResume = false;
  let canPutback = false;
  let reason = '';

  if (!rootMatches) {
    state = 'unknown';
    reason = 'Root ' + op.root_label + ' no longer matches its recorded identity.';
  } else if (live.state === 'unreadable') {
    state = 'unknown';
    reason = 'Live path could not be read (' + safeDetail(live.error ?? 'unreadable') + ').';
  } else if (isUndoOp && op.was_absent) {
    const parkIntact = park.state === 'absent' || park.state === 'matches_new' || park.state === 'hidden_new';
    // A park left half-removed by an interrupted cleanup is fine only while
    // everything still in it was part of the verified installed copy.
    const parkPartlyRemoved = op.phase === 'undo_removing_park' && Array.isArray(op.undo_park_manifest)
      && (() => {
        try {
          const left = looseDirEntries(op.undo_park, null, digestVersion);
          const verified = new Set(op.undo_park_manifest);
          return Boolean(left) && left.every((e) => verified.has(e));
        } catch {
          return false;
        }
      })();
    const undoParkUnexpected = !parkIntact && !parkPartlyRemoved;
    const undoKnown = !undoParkUnexpected && (live.state === 'absent' || live.state === 'matches_new' || live.state === 'hidden_new');
    state = undoKnown ? 'partial' : 'unknown';
    reason = undoParkUnexpected
      ? 'Parked copy from undo holds unexpected contents; inspect and move it before retrying.'
      : (undoKnown
        ? 'Deleted-skill undo stopped partway (live=' + live.state + '); re-run the undo script to finish.'
        : 'Checked undo stopped with unexpected live state (' + live.state + ').');
    canResume = undoKnown;
    canPutback = false;
  } else if (isUndoOp) {
    const action = replacementUndoRetryAction(op, liveExcludeTop, digestVersion);
    if (action === 'park_conflict') {
      state = 'unknown';
      canResume = false;
      canPutback = false;
      reason = 'Parked copy from undo holds unexpected contents; inspect and move it before retrying.';
    } else if (action === 'clear_verify_conflict') {
      state = 'unknown';
      canResume = false;
      canPutback = false;
      reason = includePaths && op.clear_verify_dir
        ? 'Unverified entries retained at ' + redactFsPathForDisplay(op.clear_verify_dir, op.host_key, op.root_path, dispOpts) + ' after an interrupted depth-0 clear; inspect and move them before retrying.'
        : 'Unverified entries were retained after an interrupted depth-0 clear; run gskills mine host recover to inspect paths and move them before retrying.';
    } else {
      state = action === 'unknown' ? 'unknown' : 'partial';
      reason = action === 'unknown'
        ? 'Checked undo stopped and cannot be finished automatically (live=' + live.state + ', backup=' + backup.state + ').'
        : 'Checked undo stopped partway (live=' + live.state + ', backup=' + backup.state + '); re-run the undo script to finish.';
      canResume = action !== 'unknown';
      canPutback = false;
    }
  } else {
    const backupUnexpected = !op.was_absent && Boolean(op.backup_dir) && backup.state !== 'absent' && backup.state !== 'matches_old';
    const parkIsBackupSubset = Boolean(op.is_depth0 && op.old_park_dir && backup.state === 'matches_old' && park.state === 'other' && dirOnlyHoldsKnownEntries(op.old_park_dir, null, [op.backup_dir], digestVersion));
    const parkUnexpected = park.state !== 'absent' && park.state !== 'matches_old' && park.state !== 'hidden_old' && !parkIsBackupSubset;
    const stageValid = stage.state === 'matches_new' || stage.state === 'hidden_new';
    const archiveValid = archive.state === 'matches_new';
    const depth0KnownRefs = [
      backup.state === 'matches_old' ? op.backup_dir : null,
      stageValid ? op.stage_dir : null,
      archiveValid ? op.archive_dir : null,
    ];
    const depth0ModeRefs = [
      backup.state === 'matches_old' ? op.backup_dir : null,
      (park.state === 'matches_old' || park.state === 'hidden_old') ? op.old_park_dir : null,
      stageValid ? op.stage_dir : null,
      archiveValid ? op.archive_dir : null,
    ];
    const depth0EmptyModeOk = !op.is_depth0 || live.state !== 'empty' || dirRootModeMatchesAny(op.live_path, depth0ModeRefs, digestVersion);
    const depth0MidSwapKnown = Boolean(
      op.is_depth0 &&
      live.state === 'other' &&
      backup.state === 'matches_old' &&
      (stageValid || archiveValid) &&
      dirRootModeMatchesAny(op.live_path, depth0KnownRefs, digestVersion) &&
      dirOnlyHoldsKnownEntries(op.live_path, liveExcludeTop, depth0KnownRefs, digestVersion)
    );
    let clearVerifyUnexpected = false;
    if (typeof op.clear_verify_dir === 'string' && op.clear_verify_dir) {
      const cvSt = fs.lstatSync(op.clear_verify_dir, { throwIfNoEntry: false });
      if (cvSt) {
        const cvState = inspectDirAgainstDigests(op.clear_verify_dir, { oldDigest, newDigest, digestVersion }).state;
        const cvKnown = !cvSt.isSymbolicLink() && cvSt.isDirectory() && (
          cvState === 'empty' || cvState === 'matches_old' || cvState === 'hidden_old' ||
          cvState === 'matches_new' || cvState === 'hidden_new' ||
          dirOnlyHoldsKnownEntries(op.clear_verify_dir, null, depth0ModeRefs, digestVersion)
        );
        if (!cvKnown) clearVerifyUnexpected = true;
      }
    }

    if (parkUnexpected) {
      state = 'unknown';
      reason = includePaths
        ? 'Parked copy at ' + redactFsPathForDisplay(op.old_park_dir, op.host_key, op.root_path, dispOpts) + ' holds unexpected contents; inspect and move it before resuming.'
        : 'Parked copy holds unexpected contents; run gskills mine host recover to inspect paths and move it before resuming.';
    } else if (clearVerifyUnexpected) {
      state = 'unknown';
      reason = includePaths
        ? 'Unverified entries retained at ' + redactFsPathForDisplay(op.clear_verify_dir, op.host_key, op.root_path, dispOpts) + ' after an interrupted depth-0 clear; inspect and move them before resuming.'
        : 'Unverified entries were retained after an interrupted depth-0 clear; run gskills mine host recover to inspect paths and move them before resuming.';
    } else if (depth0MidSwapKnown) {
      state = 'partial';
      canPutback = true;
      canResume = !backupUnexpected && hasValidNewSource;
      reason = 'Depth-0 put-back stopped mid-swap; live folder holds only known entries from verified backup and archive.';
    } else if (live.state === 'other' || live.state === 'symlink' || live.state === 'not_dir' || (live.state === 'empty' && (!op.is_depth0 || !depth0EmptyModeOk))) {
      state = 'unknown';
      reason = (op.is_depth0 && live.state === 'empty' && !depth0EmptyModeOk)
        ? 'Live depth-0 folder is empty with an unexpected directory mode; inspect it before resuming.'
        : 'Live path holds unexpected contents that match neither the original nor the restored version.';
    } else if (live.state === 'matches_new' || live.state === 'hidden_new') {
      if (!op.was_absent && !hasValidOldCopy) {
        state = 'unknown';
        reason = 'New version is at the live path, but neither the backup nor the parked original matches the recorded digest.';
      } else {
        state = 'partial';
        canResume = !backupUnexpected && (op.was_absent || hasValidOldCopy);
        canPutback = hasValidOldCopy;
        reason = backupUnexpected
          ? 'New version is at the live path, but backup path holds unexpected contents (cannot resume without moving it; put-back remains available).'
          : 'New version is in place at the live path, but put-back stopped before cleanup/finalization.';
      }
    } else if (live.state === 'matches_old' || live.state === 'hidden_old') {
      state = 'partial';
      canPutback = true;
      canResume = !backupUnexpected && hasValidNewSource;
      reason = backupUnexpected
        ? 'Original version is still at the live path, but backup path holds unexpected contents (cannot resume without moving it; put-back remains available).'
        : 'Original version is still at the live path; put-back stopped before swapping in the new version.';
    } else if (live.state === 'absent' || (op.is_depth0 && live.state === 'empty' && depth0EmptyModeOk)) {
      if (op.was_absent && live.state === 'absent') {
        state = 'partial';
        canPutback = true;
        canResume = hasValidNewSource;
        reason = 'Target path is still absent; put-back stopped before placing the restored deleted skill.';
      } else if (hasValidOldCopy) {
        state = 'partial';
        canPutback = true;
        canResume = !backupUnexpected && hasValidNewSource;
        reason = backupUnexpected
          ? 'Put-back stopped mid-swap and backup path holds unexpected contents; put-back from the parked copy remains available.'
          : 'Put-back stopped mid-swap while the original copy was moved aside; backup/parked copy is intact.';
      } else {
        state = 'unknown';
        reason = 'Live path is empty/absent and neither the parked copy nor the backup is readable and matches the recorded original digest.';
      }
    }
  }

  const cmdOpts = { homeDir: dispOpts.homeDir, gskillsHome: dispOpts.gskillsHome, env, includePaths };
  return {
    op_id: op.op_id,
    host_key: safeHostKey(op.host_key),
    status: op.status,
    phase: op.phase,
    state,
    reason,
    root_matches: rootMatches,
    was_absent: Boolean(op.was_absent),
    live_state: live.state,
    stage_state: stage.state,
    park_state: park.state,
    backup_state: backup.state,
    can_resume: canResume,
    can_putback: canPutback,
    resume_command: isUndoOp
      ? (canResume ? formatRunnableScriptCommand(op.undo_script, '', cmdOpts) : null)
      : (canResume ? formatRunnableScriptCommand(op.putback_script, '--resume', cmdOpts) : null),
    putback_command: canPutback ? formatRunnableScriptCommand(op.putback_script, '--put-back', cmdOpts) : null,
    ...(includePaths ? {
      paths: {
        live: redactFsPathForDisplay(op.live_path, op.host_key, op.root_path, dispOpts),
        stage: redactFsPathForDisplay(op.stage_dir, op.host_key, op.root_path, dispOpts),
        park: redactFsPathForDisplay(op.old_park_dir, op.host_key, op.root_path, dispOpts),
        backup: redactFsPathForDisplay(op.backup_dir, op.host_key, op.root_path, dispOpts),
        archive: redactFsPathForDisplay(op.archive_dir, op.host_key, op.root_path, dispOpts),
        putback_script: redactFsPathForDisplay(op.putback_script, op.host_key, op.root_path, dispOpts),
        op_file: redactFsPathForDisplay(op.op_file, op.host_key, op.root_path, dispOpts),
      },
    } : {}),
    updated_at: op.updated_at ?? op.created_at ?? null,
  };
}

// 100% read-only scan of all interrupted or unreadable host restore
// operations in $GSKILLS_HOME/private/host-restore-ops/.
export function inspectPendingHostRestoreOps(paths, { includePaths = true, env = null } = {}) {
  const journal = scanHostRestoreOpsJournal(paths);
  const opts = { includePaths, homeDir: paths?.home ?? null, gskillsHome: paths?.gskills ?? null, env };
  const pending = [];
  for (const { file, op } of journal.activeRecords) {
    try {
      pending.push(inspectHostRestoreOp({ ...op, op_file: file }, opts));
    } catch (e) {
      pending.push(unknownFallbackOp(op, file, e?.code ?? 'inspection failed', opts));
    }
  }
  for (const u of journal.unknownEntries) {
    pending.push(unknownFallbackOp(null, u.file, u.error, opts));
  }
  return pending;
}

// Shared embedded JS helper used inside the self-contained put-back and undo
// POSIX scripts. Every path and value is passed via process.argv (zero inline
// interpolation of user paths into JS source).
const SCRIPT_HELPER_JS = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const crypto = require('node:crypto');",
  'const STAGED_SKILL = ' + JSON.stringify(STAGED_SKILL_MD) + ';',
  'const PARKED_SKILL = ' + JSON.stringify(PARKED_SKILL_MD) + ';',
  "const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');",
  "function sha256File(file) {",
  "  const h = crypto.createHash('sha256');",
  "  const buf = Buffer.allocUnsafe(65536);",
  "  const fd = fs.openSync(file, 'r');",
  "  try {",
  "    for (;;) {",
  "      const n = fs.readSync(fd, buf, 0, 65536, null);",
  "      if (n <= 0) break;",
  "      h.update(n === 65536 ? buf : buf.subarray(0, n));",
  "    }",
  "  } finally { fs.closeSync(fd); }",
  "  return h.digest('hex');",
  "}",
  "const DEFAULT_DV = process.env.GSKILLS_DIGEST_VERSION === '1' ? 1 : 2;",
  "const cmp = (a, b) => (a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1) : (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));",
  "function copyDirMode(src, dst) {",
  "  const st = fs.lstatSync(src, { throwIfNoEntry: false });",
  "  const dstSt = fs.lstatSync(dst, { throwIfNoEntry: false });",
  "  if (st && !st.isSymbolicLink() && st.isDirectory() && dstSt && !dstSt.isSymbolicLink() && dstSt.isDirectory()) {",
  "    const want = st.mode & 0o7777;",
  "    if ((dstSt.mode & 0o7777) !== want) fs.chmodSync(dst, want);",
  "  }",
  "}",
  "function walkDir(dir, prefix, out, hidden, excludeTop, ver) {",
  "  const v = ver === 1 ? 1 : 2;",
  "  const names = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));",
  "  if (!prefix && hidden && names.includes('SKILL.md') && names.includes(hidden)) return false;",
  "  for (const name of names) {",
  "    if (!prefix && excludeTop && name === excludeTop) continue;",
  "    const full = path.join(dir, name);",
  "    const rel = prefix ? prefix + '/' + name : name;",
  "    const vrel = (!prefix && hidden && name === hidden) ? 'SKILL.md' : rel;",
  "    const st = fs.lstatSync(full);",
  "    if (st.isSymbolicLink()) out.push(['symlink', vrel, fs.readlinkSync(full)]);",
  "    else if (st.isDirectory()) {",
  "      out.push(v === 1 ? ['dir', vrel] : ['dir', vrel, (st.mode & 0o7777).toString(8).padStart(3, '0')]);",
  "      if (!walkDir(full, vrel, out, null, null, v)) return false;",
  "    } else if (st.isFile()) {",
  "      const m = v === 1 ? ((st.mode & 0o111) ? '755' : '644') : (st.mode & 0o7777).toString(8).padStart(3, '0');",
  "      out.push(['file', vrel, m, sha256File(full)]);",
  "    } else out.push(['other', vrel, String(st.mode & 0o170000)]);",
  "  }",
  "  return true;",
  "}",
  "function digestOf(dir, hidden, excludeTop, ver) {",
  "  const v = (ver === undefined || ver === null) ? DEFAULT_DV : (ver === 1 ? 1 : 2);",
  "  const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "  if (!st || st.isSymbolicLink() || !st.isDirectory()) return '';",
  "  const entries = [];",
  "  if (v !== 1) entries.push(['dir', '.', (st.mode & 0o7777).toString(8).padStart(3, '0')]);",
  "  if (!walkDir(dir, '', entries, hidden || null, excludeTop || null, v)) return 'CONFLICT_DOUBLE_SKILL_MD';",
  "  entries.sort(cmp);",
  "  return sha256(JSON.stringify(entries));",
  "}",
  "function looseEntries(dir, excludeTop, ver) {",
  "  const v = (ver === undefined || ver === null) ? DEFAULT_DV : (ver === 1 ? 1 : 2);",
  "  const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;",
  "  const top = fs.readdirSync(dir);",
  "  const hidden = top.includes('SKILL.md') ? null : (top.includes(STAGED_SKILL) ? STAGED_SKILL : (top.includes(PARKED_SKILL) ? PARKED_SKILL : null));",
  "  const out = [];",
  "  walkDir(dir, '', out, hidden, excludeTop || null, v);",
  "  return out.map((e) => JSON.stringify(e));",
  "}",
  "function onlyKnown(dir, excludeTop, refDirs, ver) {",
  "  const v = (ver === undefined || ver === null) ? DEFAULT_DV : (ver === 1 ? 1 : 2);",
  "  try {",
  "    const own = looseEntries(dir, excludeTop, v);",
  "    if (!own) return false;",
  "    const known = new Set();",
  "    for (const ref of refDirs) {",
  "      if (!ref) continue;",
  "      for (const e of looseEntries(ref, '', v) || []) known.add(e);",
  "    }",
  "    return own.every((e) => known.has(e));",
  "  } catch { return false; }",
  "}",
  "function rootModeMatchesAny(dir, refDirs, ver) {",
  "  const v = (ver === undefined || ver === null) ? DEFAULT_DV : (ver === 1 ? 1 : 2);",
  "  if (v === 1) return true;",
  "  try {",
  "    const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;",
  "    const want = st.mode & 0o7777;",
  "    for (const ref of refDirs) {",
  "      if (!ref) continue;",
  "      const rst = fs.lstatSync(ref, { throwIfNoEntry: false });",
  "      if (rst && !rst.isSymbolicLink() && rst.isDirectory() && (rst.mode & 0o7777) === want) return true;",
  "    }",
  "    return false;",
  "  } catch { return false; }",
  "}",
  "function entryDigest(p, excludeTop, ver) {",
  "  const v = (ver === undefined || ver === null) ? DEFAULT_DV : (ver === 1 ? 1 : 2);",
  "  const st = fs.lstatSync(p, { throwIfNoEntry: false });",
  "  if (!st) return '';",
  "  if (st.isSymbolicLink()) return 'symlink:' + fs.readlinkSync(p);",
  "  if (st.isFile()) return 'file:' + (v === 1 ? ((st.mode & 0o111) ? '755' : '644') : (st.mode & 0o7777).toString(8).padStart(3, '0')) + ':' + sha256File(p);",
  "  if (st.isDirectory()) { const d = digestOf(p, '', excludeTop || '', v); return d ? 'dir:' + d : ''; }",
  "  return '';",
  "}",
  "function hideParkedSkillMd(dir) {",
  "  try {",
  "    const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "    if (!st || !st.isDirectory()) return;",
  "    const sk = path.join(dir, 'SKILL.md');",
  "    if (fs.lstatSync(sk, { throwIfNoEntry: false }) && !fs.lstatSync(path.join(dir, PARKED_SKILL), { throwIfNoEntry: false })) {",
  "      fs.renameSync(sk, path.join(dir, PARKED_SKILL));",
  "    }",
  "  } catch {}",
  "}",
  "function preserveLive(liveDir, destDir, excludeTop, inPlace, opTempDir, stageInsideRoot) {",
  "  const copyOpts = { recursive: true, verbatimSymlinks: true, preserveTimestamps: true };",
  "  const before = entryDigest(liveDir, inPlace ? excludeTop : '');",
  "  if (!before) throw new Error('cannot verify live path before preserving');",
  "  if (!inPlace) {",
  "    try { fs.renameSync(liveDir, destDir); return; } catch (e) { if (e.code !== 'EXDEV') throw e; }",
  "    let parked = '';",
  "    if (opTempDir) {",
  "      try {",
  "        fs.mkdirSync(opTempDir, { recursive: true, mode: 0o700 });",
  "        const cand = path.join(opTempDir, '.gskills-conflict-park-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));",
  "        fs.renameSync(liveDir, cand);",
  "        parked = cand;",
  "      } catch { parked = ''; }",
  "    }",
  "    if (parked) {",
  "      const rollbackPark = () => {",
  "        try { fs.rmSync(destDir, { recursive: true, force: true }); } catch {}",
  "        try {",
  "          if (!fs.lstatSync(liveDir, { throwIfNoEntry: false })) { fs.renameSync(parked, liveDir); return true; }",
  "        } catch {}",
  "        if (stageInsideRoot) hideParkedSkillMd(parked);",
  "        return false;",
  "      };",
  "      const parkHash = entryDigest(parked, '');",
  "      if (!parkHash) { const rb = rollbackPark(); throw new Error(rb ? 'parked live path unreadable; restored to live' : 'parked live path unreadable; kept at ' + parked); }",
  "      try {",
  "        fs.cpSync(parked, destDir, copyOpts);",
  "        copyDirMode(parked, destDir);",
  "        if (entryDigest(destDir, '') !== parkHash || entryDigest(parked, '') !== parkHash) {",
  "          throw new Error('preserved copy diverged from parked source');",
  "        }",
  "      } catch (err) {",
  "        const rb = rollbackPark();",
  "        if (!rb) throw new Error((err && err.message ? err.message : String(err)) + ' (edits kept at ' + parked + ')');",
  "        throw err;",
  "      }",
  "      try {",
  "        fs.rmSync(parked, { recursive: true, force: true });",
  "      } catch (rmErr) {",
  "        if (stageInsideRoot) hideParkedSkillMd(parked);",
  "        throw new Error('preserved copy verified at ' + destDir + ', but removing parked source ' + parked + ' failed: ' + (rmErr && rmErr.message ? rmErr.message : String(rmErr)));",
  "      }",
  "      return;",
  "    }",
  "    fs.cpSync(liveDir, destDir, copyOpts);",
  "    copyDirMode(liveDir, destDir);",
  "    if (entryDigest(destDir, '') !== before) throw new Error('preserved copy failed verification');",
  "    if (entryDigest(liveDir, '') !== before) throw new Error('live source changed during cross-fs copy; kept untouched');",
  "    fs.rmSync(liveDir, { recursive: true, force: true });",
  "    return;",
  "  }",
  "  const names = fs.readdirSync(liveDir).filter((n) => !excludeTop || n !== excludeTop).sort();",
  "  fs.mkdirSync(destDir, { mode: 0o700 });",
  "  copyDirMode(liveDir, destDir);",
  "  let exdevIdx = -1;",
  "  for (let i = 0; i < names.length; i++) {",
  "    const from = path.join(liveDir, names[i]);",
  "    const to = path.join(destDir, names[i]);",
  "    try { fs.renameSync(from, to); } catch (e) { if (e.code !== 'EXDEV') throw e; exdevIdx = i; break; }",
  "  }",
  "  if (exdevIdx === -1) return;",
  "  const remaining = names.slice(exdevIdx);",
  "  let parked = '';",
  "  let parkCand = '';",
  "  const movedToPark = [];",
  "  if (opTempDir) {",
  "    try {",
  "      fs.mkdirSync(opTempDir, { recursive: true, mode: 0o700 });",
  "      parkCand = path.join(opTempDir, '.gskills-conflict-park-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));",
  "      fs.mkdirSync(parkCand, { mode: 0o700 });",
  "      for (const name of remaining) { fs.renameSync(path.join(liveDir, name), path.join(parkCand, name)); movedToPark.push(name); }",
  "      copyDirMode(liveDir, parkCand);",
  "      parked = parkCand;",
  "    } catch {",
  "      for (const name of movedToPark) {",
  "        try { if (parkCand && !fs.lstatSync(path.join(liveDir, name), { throwIfNoEntry: false })) fs.renameSync(path.join(parkCand, name), path.join(liveDir, name)); } catch {}",
  "      }",
  "      if (parkCand) { try { fs.rmdirSync(parkCand); } catch {} }",
  "      parked = '';",
  "    }",
  "  }",
  "  if (parked) {",
  "    const rollbackPark = () => {",
  "      for (const name of remaining) { try { fs.rmSync(path.join(destDir, name), { recursive: true, force: true }); } catch {} }",
  "      if (exdevIdx === 0) { try { fs.rmSync(destDir, { recursive: true, force: true }); } catch {} }",
  "      let allBack = true;",
  "      for (const name of remaining) {",
  "        try {",
  "          const srcP = path.join(parked, name);",
  "          const dstP = path.join(liveDir, name);",
  "          if (fs.lstatSync(srcP, { throwIfNoEntry: false }) && !fs.lstatSync(dstP, { throwIfNoEntry: false })) fs.renameSync(srcP, dstP);",
  "          else if (fs.lstatSync(srcP, { throwIfNoEntry: false })) allBack = false;",
  "        } catch { allBack = false; }",
  "      }",
  "      if (allBack) { try { fs.rmdirSync(parked); } catch {} return true; }",
  "      if (stageInsideRoot) hideParkedSkillMd(parked);",
  "      return false;",
  "    };",
  "    const parkHash = entryDigest(parked, '');",
  "    if (!parkHash) { const rb = rollbackPark(); throw new Error(rb ? 'parked entries unreadable; restored to live' : 'parked entries unreadable; kept at ' + parked); }",
  "    try {",
  "      for (const name of remaining) fs.cpSync(path.join(parked, name), path.join(destDir, name), copyOpts);",
  "      copyDirMode(liveDir, destDir);",
  "      if (entryDigest(destDir, '') !== before || entryDigest(parked, '') !== parkHash) {",
  "        throw new Error('preserved depth-0 copy diverged from parked source');",
  "      }",
  "    } catch (err) {",
  "      const rb = rollbackPark();",
  "      if (!rb) throw new Error((err && err.message ? err.message : String(err)) + ' (edits kept at ' + parked + ')');",
  "      throw err;",
  "    }",
  "    try {",
  "      fs.rmSync(parked, { recursive: true, force: true });",
  "    } catch (rmErr) {",
  "      if (stageInsideRoot) hideParkedSkillMd(parked);",
  "      throw new Error('preserved depth-0 copy verified at ' + destDir + ', but removing parked source ' + parked + ' failed: ' + (rmErr && rmErr.message ? rmErr.message : String(rmErr)));",
  "    }",
  "    return;",
  "  }",
  "  for (const name of remaining) fs.cpSync(path.join(liveDir, name), path.join(destDir, name), copyOpts);",
  "  copyDirMode(liveDir, destDir);",
  "  if (entryDigest(destDir, '') !== before) throw new Error('preserved copy failed verification');",
  "  if (entryDigest(liveDir, excludeTop) !== before) throw new Error('live source changed during cross-fs copy; kept untouched');",
  "  for (const name of remaining) fs.rmSync(path.join(liveDir, name), { recursive: true, force: true });",
  "}",
  "function checkRoot(rootPath, rootReal, rootDev, rootIno, isDepth0, livePath, isExtraRoot) {",
  "  try {",
  "    const st = fs.lstatSync(rootPath, { throwIfNoEntry: false });",
  "    if (!st || st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'root missing or symlink' };",
  "    const real = fs.realpathSync(rootPath);",
  "    if (real !== rootReal) return { ok: false, reason: 'root real path changed' };",
  "    const big = fs.lstatSync(rootPath, { bigint: true });",
  "    if (String(big.dev) !== rootDev || String(big.ino) !== rootIno) return { ok: false, reason: 'root device/inode changed' };",
  "    if (!isDepth0 && livePath) {",
  "      const rel = path.relative(rootPath, livePath);",
  "      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'live path outside root' };",
  "      if (isExtraRoot && fs.lstatSync(path.join(rootPath, 'SKILL.md'), { throwIfNoEntry: false })) {",
  "        return { ok: false, reason: 'ancestor extra root holds SKILL.md' };",
  "      }",
  "      const segs = rel.split(path.sep).filter(Boolean);",
  "      let cur = rootPath;",
  "      for (let i = 0; i < segs.length; i++) {",
  "        cur = path.join(cur, segs[i]);",
  "        const s = fs.lstatSync(cur, { throwIfNoEntry: false });",
  "        if (!s) break;",
  "        if (s.isSymbolicLink()) return { ok: false, reason: 'symlink along target path' };",
  "        if (i < segs.length - 1 && !s.isDirectory()) return { ok: false, reason: 'non-directory ancestor along target path' };",
  "        if (i < segs.length - 1 && fs.lstatSync(path.join(cur, 'SKILL.md'), { throwIfNoEntry: false })) {",
  "          return { ok: false, reason: 'ancestor folder holds SKILL.md' };",
  "        }",
  "      }",
  "    }",
  "    return { ok: true };",
  "  } catch (e) { return { ok: false, reason: e.code || e.message }; }",
  "}",
  "function clearDirContents(dir, excludeTop) {",
  "  for (const name of fs.readdirSync(dir)) {",
  "    if (excludeTop && name === excludeTop) continue;",
  "    fs.rmSync(path.join(dir, name), { recursive: true, force: true });",
  "  }",
  "}",
  "function verifyAndClearDepth0Target(opFile, targetDir, excludeTop, expectedMode, isUndo) {",
  "  const op = JSON.parse(fs.readFileSync(opFile, 'utf8'));",
  "  const dv = op.digest_version === 2 ? 2 : 1;",
  "  const isExtraRoot = op.root_kind === 'extra' || /^extra-/.test(String(op.root_label || ''));",
  "  const rc = checkRoot(op.root_path, op.root_real, String(op.root_dev), String(op.root_ino), !!op.is_depth0, op.live_path, isExtraRoot);",
  "  if (!rc.ok || targetDir !== op.live_path) { process.stderr.write('root verification failed before depth-0 clear: ' + (rc.reason || 'target mismatch') + '\\n'); process.exit(1); }",
  "  let liveNow = 'unknown';",
  "  let modeRefs = [];",
  "  let knownRefs = [];",
  "  let chkOldD = '';",
  "  let chkNewD = '';",
  "  if (isUndo) {",
  "    const original = op.expected_live_digest || '';",
  "    const installed = op.installed_digest || op.expected_installed_digest || '';",
  "    chkOldD = installed;",
  "    chkNewD = original;",
  "    const backup = op.backup_dir ? inspectDir(op.backup_dir, '', original, '', dv) : 'absent';",
  "    const stage = op.undo_stage ? inspectDir(op.undo_stage, '', original, '', dv) : 'absent';",
  "    const park = op.undo_park ? inspectDir(op.undo_park, installed, '', '', dv) : 'absent';",
  "    const displaced = op.displaced_dir ? inspectDir(op.displaced_dir, installed, '', '', dv) : 'absent';",
  "    liveNow = inspectDir(targetDir, installed, original, excludeTop, dv);",
  "    modeRefs = [backup === 'matches_new' ? op.backup_dir : '', (stage === 'matches_new' || stage === 'hidden_new') ? op.undo_stage : '', displaced === 'matches_old' ? op.displaced_dir : '', (park === 'matches_old' || park === 'hidden_old') ? op.undo_park : ''];",
  "    knownRefs = [backup === 'matches_new' ? op.backup_dir : '', displaced === 'matches_old' ? op.displaced_dir : ''];",
  "  } else {",
  "    const oldD = op.was_absent ? '' : (op.expected_live_digest || '');",
  "    const newD = op.expected_installed_digest || '';",
  "    chkOldD = oldD;",
  "    chkNewD = newD;",
  "    const backup = op.backup_dir ? inspectDir(op.backup_dir, oldD, '', '', dv) : 'absent';",
  "    const park = op.old_park_dir ? inspectDir(op.old_park_dir, oldD, '', '', dv) : 'absent';",
  "    const stage = op.stage_dir ? inspectDir(op.stage_dir, '', newD, '', dv) : 'absent';",
  "    const archive = op.archive_dir ? inspectDir(op.archive_dir, '', op.expected_archive_digest || '', '', dv) : 'absent';",
  "    liveNow = inspectDir(targetDir, oldD, newD, excludeTop, dv);",
  "    modeRefs = [backup === 'matches_old' ? op.backup_dir : '', (park === 'matches_old' || park === 'hidden_old') ? op.old_park_dir : '', (stage === 'matches_new' || stage === 'hidden_new') ? op.stage_dir : '', archive === 'matches_new' ? op.archive_dir : ''];",
  "    knownRefs = modeRefs;",
  "  }",
  "  const authRefs = [...new Set([...knownRefs, ...modeRefs].filter(Boolean))];",
  "  const removeClearVerify = (dir, baseDir) => {",
  "    if (fs.lstatSync(dir, { throwIfNoEntry: false })) fs.rmSync(dir, { recursive: true, force: true });",
  "    const parent = path.dirname(dir);",
  "    if (path.basename(parent).startsWith('.gskills-clear-verify-') && path.dirname(parent) === baseDir) {",
  "      try { fs.rmdirSync(parent); } catch {}",
  "    }",
  "  };",
  "  const clearBase = op.op_temp_dir || path.dirname(targetDir);",
  "  if (typeof op.clear_verify_dir === 'string' && op.clear_verify_dir) {",
  "    const prevSt = fs.lstatSync(op.clear_verify_dir, { throwIfNoEntry: false });",
  "    if (prevSt) {",
  "      let prevInside = false;",
  "      try {",
  "        const baseReal = fs.realpathSync(clearBase);",
  "        const prevReal = fs.realpathSync(op.clear_verify_dir);",
  "        prevInside = prevReal.startsWith(baseReal.endsWith(path.sep) ? baseReal : baseReal + path.sep);",
  "      } catch {}",
  "      const prevState = inspectDir(op.clear_verify_dir, chkOldD, chkNewD, '', dv);",
  "      const prevKnown = prevInside && !prevSt.isSymbolicLink() && prevSt.isDirectory() && (prevState === 'empty' || prevState === 'matches_old' || prevState === 'hidden_old' || prevState === 'matches_new' || prevState === 'hidden_new' || onlyKnown(op.clear_verify_dir, '', authRefs, dv));",
  "      if (!prevKnown) {",
  "        process.stderr.write('previous clear verification folder holds unrecognized contents; preserved at ' + op.clear_verify_dir + '.\\n');",
  "        process.exit(1);",
  "      }",
  "      removeClearVerify(op.clear_verify_dir, clearBase);",
  "    } else {",
  "      const prevParent = path.dirname(op.clear_verify_dir);",
  "      if (path.basename(prevParent).startsWith('.gskills-clear-verify-') && path.dirname(prevParent) === clearBase) {",
  "        try { fs.rmdirSync(prevParent); } catch {}",
  "      }",
  "    }",
  "    updateOp(opFile, JSON.stringify({ clear_verify_dir: null }));",
  "  }",
  "  const topNow = fs.readdirSync(targetDir).filter((n) => !excludeTop || n !== excludeTop).sort();",
  "  if (expectedMode === 'empty') {",
  "    if (liveNow !== 'empty' || topNow.length !== 0 || !rootModeMatchesAny(targetDir, modeRefs, dv)) {",
  "      process.stderr.write('live depth-0 folder changed before swap (expected empty); refusing to clear.\\n');",
  "      process.exit(1);",
  "    }",
  "    return;",
  "  }",
  "  const allowed = expectedMode === 'putback'",
  "    ? (liveNow === 'matches_new' || liveNow === 'hidden_new' || (rootModeMatchesAny(targetDir, modeRefs, dv) && (liveNow === 'empty' || onlyKnown(targetDir, excludeTop, knownRefs, dv))))",
  "    : (rootModeMatchesAny(targetDir, modeRefs, dv) && (liveNow === 'empty' || onlyKnown(targetDir, excludeTop, knownRefs, dv)));",
  "  if (!allowed) {",
  "    process.stderr.write('live depth-0 folder changed before clear (state=' + liveNow + '); refusing to delete unrecognized contents.\\n');",
  "    process.exit(1);",
  "  }",
  "  if (topNow.length === 0) return;",
  "  const verifyRefs = expectedMode === 'putback' ? [...new Set([...knownRefs, ...modeRefs].filter(Boolean))] : knownRefs.filter(Boolean);",
  "  const clearParent = op.op_temp_dir || path.dirname(targetDir);",
  "  const clearWrap = path.join(clearParent, '.gskills-clear-verify-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'));",
  "  const clearDir = path.join(clearWrap, 'moved');",
  "  fs.mkdirSync(clearWrap, { recursive: true, mode: 0o700 });",
  "  fs.mkdirSync(clearDir, { mode: 0o700 });",
  "  copyDirMode(targetDir, clearDir);",
  "  updateOp(opFile, JSON.stringify({ clear_verify_dir: clearDir }));",
  "  const hideSkillInClear = Boolean(op.stage_inside_root) && !topNow.includes(PARKED_SKILL);",
  "  const tryRemoveEmptyClearVerify = () => {",
  "    try {",
  "      fs.rmdirSync(clearDir);",
  "    } catch (rmErr) {",
  "      if (!rmErr || rmErr.code !== 'ENOENT') return false;",
  "    }",
  "    const parent = path.dirname(clearDir);",
  "    if (path.basename(parent).startsWith('.gskills-clear-verify-') && path.dirname(parent) === clearParent) {",
  "      try { fs.rmdirSync(parent); } catch {}",
  "    }",
  "    return true;",
  "  };",
  "  const moved = [];",
  "  try {",
  "    for (const name of topNow) {",
  "      const dstName = (hideSkillInClear && name === 'SKILL.md') ? PARKED_SKILL : name;",
  "      fs.renameSync(path.join(targetDir, name), path.join(clearDir, dstName));",
  "      moved.push({ src: name, dst: dstName });",
  "    }",
  "  } catch (e) {",
  "    let retained = false;",
  "    for (const m of moved) {",
  "      try { moveNoReplace(path.join(clearDir, m.dst), path.join(targetDir, m.src)); } catch { retained = true; }",
  "    }",
  "    if (!retained && !tryRemoveEmptyClearVerify()) retained = true;",
  "    if (!retained) {",
  "      try { updateOp(opFile, JSON.stringify({ clear_verify_dir: null })); } catch {}",
  "    }",
  "    process.stderr.write('failed moving depth-0 entries to verify before clear: ' + (e.code || e.message) + (retained ? ' (retained at ' + clearDir + ')' : '') + '\\n');",
  "    process.exit(1);",
  "  }",
  "  const movedState = inspectDir(clearDir, chkOldD, chkNewD, '', dv);",
  "  const verifiedMoved = onlyKnown(clearDir, '', verifyRefs, dv) || movedState === 'matches_old' || movedState === 'hidden_old' || (expectedMode === 'putback' && (movedState === 'matches_new' || movedState === 'hidden_new'));",
  "  if (!verifiedMoved) {",
  "    let retained = false;",
  "    for (const m of moved) {",
  "      try { moveNoReplace(path.join(clearDir, m.dst), path.join(targetDir, m.src)); } catch { retained = true; }",
  "    }",
  "    if (!retained && !tryRemoveEmptyClearVerify()) retained = true;",
  "    if (!retained) {",
  "      try { updateOp(opFile, JSON.stringify({ clear_verify_dir: null })); } catch {}",
  "    }",
  "    process.stderr.write('live depth-0 contents changed concurrently before clear; preserved without deletion' + (retained ? ' at ' + clearDir : '') + '.\\n');",
  "    process.exit(1);",
  "  }",
  "  removeClearVerify(clearDir, clearParent);",
  "  updateOp(opFile, JSON.stringify({ clear_verify_dir: null }));",
  "  const leftover = fs.readdirSync(targetDir).filter((n) => !excludeTop || n !== excludeTop);",
  "  if (leftover.length !== 0) { process.stderr.write('new entry appeared in live depth-0 folder during clear; refusing to overwrite.\\n'); process.exit(1); }",
  "}",
  "function copyFileNoReplace(src, dst, st) {",
  "  const outFd = fs.openSync(dst, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);",
  "  let inFd = null;",
  "  try {",
  "    inFd = fs.openSync(src, fs.constants.O_RDONLY);",
  "    const buf = Buffer.allocUnsafe(65536);",
  "    for (;;) {",
  "      const n = fs.readSync(inFd, buf, 0, 65536, null);",
  "      if (n <= 0) break;",
  "      let off = 0;",
  "      while (off < n) off += fs.writeSync(outFd, buf, off, n - off);",
  "    }",
  "    fs.fchmodSync(outFd, st.mode & 0o7777);",
  "    try { fs.futimesSync(outFd, st.atime, st.mtime); } catch {}",
  "  } catch (e) {",
  "    try { fs.closeSync(outFd); } catch {}",
  "    if (inFd !== null) { try { fs.closeSync(inFd); } catch {} }",
  "    try { fs.unlinkSync(dst); } catch {}",
  "    throw e;",
  "  }",
  "  if (inFd !== null) fs.closeSync(inFd);",
  "  fs.closeSync(outFd);",
  "}",
  "function copyNoReplace(src, dst) {",
  "  const st = fs.lstatSync(src);",
  "  if (st.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); return; }",
  "  if (st.isFile()) { copyFileNoReplace(src, dst, st); return; }",
  "  if (st.isDirectory()) {",
  "    fs.mkdirSync(dst, { mode: 0o700 });",
  "    for (const name of fs.readdirSync(src).sort()) copyNoReplace(path.join(src, name), path.join(dst, name));",
  "    fs.chmodSync(dst, st.mode & 0o7777);",
  "    try { fs.utimesSync(dst, st.atime, st.mtime); } catch {}",
  "    return;",
  "  }",
  "  throw new Error('unsupported file type at ' + src);",
  "}",
  "function moveNoReplace(src, dst) {",
  "  const st = fs.lstatSync(src);",
  "  if (st.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); fs.unlinkSync(src); return; }",
  "  if (st.isFile()) {",
  "    try { fs.linkSync(src, dst); } catch (e) { if (e.code === 'EEXIST') throw e; copyFileNoReplace(src, dst, st); }",
  "    fs.unlinkSync(src);",
  "    return;",
  "  }",
  "  if (st.isDirectory()) {",
  "    const origMode = st.mode & 0o7777;",
  "    if ((origMode & 0o700) !== 0o700) { try { fs.chmodSync(src, origMode | 0o700); } catch {} }",
  "    fs.mkdirSync(dst, { mode: 0o700 });",
  "    for (const name of fs.readdirSync(src).sort()) moveNoReplace(path.join(src, name), path.join(dst, name));",
  "    fs.chmodSync(dst, origMode);",
  "    try { fs.utimesSync(dst, st.atime, st.mtime); } catch {}",
  "    fs.rmdirSync(src);",
  "    return;",
  "  }",
  "  throw new Error('unsupported file type at ' + src);",
  "}",
  "function placeMovedContents(targetDir, srcDir, srcSkillName) {",
  "  const srcNames = fs.readdirSync(srcDir).sort();",
  "  const skillFile = srcSkillName && srcNames.includes(srcSkillName) ? srcSkillName : (srcNames.includes('SKILL.md') ? 'SKILL.md' : null);",
  "  try {",
  "    for (const name of srcNames) {",
  "      if (name === skillFile) continue;",
  "      moveNoReplace(path.join(srcDir, name), path.join(targetDir, name));",
  "    }",
  "    if (skillFile) moveNoReplace(path.join(srcDir, skillFile), path.join(targetDir, 'SKILL.md'));",
  "  } catch (e) {",
  "    process.stderr.write('refused overwriting concurrent entry in live depth-0 folder: ' + (e.code || e.message) + '\\n');",
  "    process.exit(1);",
  "  }",
  "  copyDirMode(srcDir, targetDir);",
  "  fs.rmSync(srcDir, { recursive: true, force: true });",
  "}",
  "function placeCopiedContents(targetDir, srcDir, srcSkillName) {",
  "  const srcNames = fs.readdirSync(srcDir).sort();",
  "  const skillFile = srcSkillName && srcNames.includes(srcSkillName) ? srcSkillName : (srcNames.includes('SKILL.md') ? 'SKILL.md' : null);",
  "  try {",
  "    for (const name of srcNames) {",
  "      if (name === skillFile) continue;",
  "      copyNoReplace(path.join(srcDir, name), path.join(targetDir, name));",
  "    }",
  "    if (skillFile) copyNoReplace(path.join(srcDir, skillFile), path.join(targetDir, 'SKILL.md'));",
  "  } catch (e) {",
  "    process.stderr.write('refused overwriting concurrent entry in live depth-0 folder: ' + (e.code || e.message) + '\\n');",
  "    process.exit(1);",
  "  }",
  "  copyDirMode(srcDir, targetDir);",
  "}",
  "function moveContentsInPlace(targetDir, parkDir, srcDir, parkSkillName, srcSkillName, excludeTop) {",
  "  if (parkDir) {",
  "    fs.rmSync(parkDir, { recursive: true, force: true });",
  "    fs.mkdirSync(parkDir, { recursive: true, mode: 0o700 });",
  "    const curNames = fs.readdirSync(targetDir).filter((n) => !excludeTop || n !== excludeTop).sort();",
  "    if (curNames.includes('SKILL.md')) fs.renameSync(path.join(targetDir, 'SKILL.md'), path.join(parkDir, parkSkillName || 'SKILL.md'));",
  "    for (const name of curNames) {",
  "      if (name === 'SKILL.md') continue;",
  "      fs.renameSync(path.join(targetDir, name), path.join(parkDir, name));",
  "    }",
  "    copyDirMode(targetDir, parkDir);",
  "  } else { clearDirContents(targetDir, excludeTop); }",
  "  const srcNames = fs.readdirSync(srcDir).sort();",
  "  const skillFile = srcSkillName && srcNames.includes(srcSkillName) ? srcSkillName : (srcNames.includes('SKILL.md') ? 'SKILL.md' : null);",
  "  for (const name of srcNames) {",
  "    if (name === skillFile) continue;",
  "    fs.renameSync(path.join(srcDir, name), path.join(targetDir, name));",
  "  }",
  "  if (skillFile) fs.renameSync(path.join(srcDir, skillFile), path.join(targetDir, 'SKILL.md'));",
  "  copyDirMode(srcDir, targetDir);",
  "  fs.rmSync(srcDir, { recursive: true, force: true });",
  "}",
  "function copyContentsInPlace(targetDir, srcDir, srcSkillName, excludeTop) {",
  "  clearDirContents(targetDir, excludeTop);",
  "  const srcNames = fs.readdirSync(srcDir).sort();",
  "  const skillFile = srcSkillName && srcNames.includes(srcSkillName) ? srcSkillName : (srcNames.includes('SKILL.md') ? 'SKILL.md' : null);",
  "  for (const name of srcNames) {",
  "    if (name === skillFile) continue;",
  "    fs.cpSync(path.join(srcDir, name), path.join(targetDir, name), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });",
  "  }",
  "  if (skillFile) fs.cpSync(path.join(srcDir, skillFile), path.join(targetDir, 'SKILL.md'), { verbatimSymlinks: true, preserveTimestamps: true });",
  "  copyDirMode(srcDir, targetDir);",
  "}",
  "function updateOp(opFile, patchJson) {",
  "  const st = fs.lstatSync(opFile, { throwIfNoEntry: false });",
  "  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error('op file is not a regular file');",
  "  const cur = st ? JSON.parse(fs.readFileSync(opFile, 'utf8')) : {};",
  "  const patch = JSON.parse(patchJson);",
  "  const next = Object.assign({}, cur, patch, { updated_at: new Date().toISOString() });",
  "  const tmp = opFile + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');",
  "  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\\n', { flag: 'wx', mode: 0o600 });",
  "  try { fs.chmodSync(tmp, 0o600); } catch {}",
  "  fs.renameSync(tmp, opFile);",
  "}",
  "function inspectDir(dir, oldD, newD, excludeTop, ver) {",
  "  try {",
  "    const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "    if (!st) return 'absent';",
  "    if (st.isSymbolicLink()) return 'symlink';",
  "    if (!st.isDirectory()) return 'not_dir';",
  "    const topEntries = fs.readdirSync(dir).filter((n) => !excludeTop || n !== excludeTop);",
  "    const hasSk = !!fs.lstatSync(path.join(dir, 'SKILL.md'), { throwIfNoEntry: false });",
  "    const hasSt = !!fs.lstatSync(path.join(dir, STAGED_SKILL), { throwIfNoEntry: false });",
  "    const hasPk = !!fs.lstatSync(path.join(dir, PARKED_SKILL), { throwIfNoEntry: false });",
  "    if (!hasSk && hasSt) return newD && digestOf(dir, STAGED_SKILL, excludeTop, ver) === newD ? 'hidden_new' : 'other';",
  "    if (!hasSk && hasPk) { const hd = digestOf(dir, PARKED_SKILL, excludeTop, ver); return oldD && hd === oldD ? 'hidden_old' : (newD && hd === newD ? 'hidden_new' : 'other'); }",
  "    const d = digestOf(dir, '', excludeTop, ver);",
  "    if (newD && d === newD) return 'matches_new';",
  "    if (oldD && d === oldD) return 'matches_old';",
  "    if (topEntries.length === 0) return 'empty';",
  "    return 'other';",
  "  } catch { return 'unreadable'; }",
  "}",
  "const [cmd, ...a] = process.argv.slice(1);",
  "if (cmd === 'digest') {",
  "  process.stdout.write(digestOf(a[0], a[1] || '', a[2] || '', a[3] ? (a[3] === '1' ? 1 : 2) : DEFAULT_DV));",
  "} else if (cmd === 'copy-dir-mode') {",
  "  copyDirMode(a[0], a[1]);",
  "} else if (cmd === 'mkdir-missing-parents') {",
  "  const [baseDir, relDep] = a;",
  "  const segs = String(relDep || '').split('/').filter(Boolean);",
  "  let cur = baseDir;",
  "  for (let i = 0; i < segs.length - 1; i++) {",
  "    cur = path.join(cur, segs[i]);",
  "    if (!fs.lstatSync(cur, { throwIfNoEntry: false })) { fs.mkdirSync(cur, { mode: 0o700 }); fs.chmodSync(cur, 0o700); }",
  "  }",
  "} else if (cmd === 'exists') {",
  "  const st = fs.lstatSync(a[0], { throwIfNoEntry: false });",
  "  process.stdout.write(st ? (st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : 'file') : 'absent');",
  "} else if (cmd === 'check-root') {",
  "  const r = checkRoot(a[0], a[1], a[2], a[3], a[4] === '1', a[5], a[6] === '1');",
  "  if (!r.ok) { process.stderr.write(r.reason + '\\n'); process.exit(1); }",
  "} else if (cmd === 'verify-op-binding') {",
  "  const [opFile, expectedJson] = a;",
  "  let st;",
  "  try { st = fs.lstatSync(opFile); } catch { process.stderr.write('operation record missing\\n'); process.exit(1); }",
  "  if (st.isSymbolicLink() || !st.isFile()) { process.stderr.write('operation record is not a regular file\\n'); process.exit(1); }",
  "  let op; let exp;",
  "  try { op = JSON.parse(fs.readFileSync(opFile, 'utf8')); exp = JSON.parse(expectedJson); } catch { process.stderr.write('operation record unreadable\\n'); process.exit(1); }",
  "  if (!op || typeof op !== 'object' || Array.isArray(op)) { process.stderr.write('operation record malformed\\n'); process.exit(1); }",
  "  const keys = ['op_id','host_key','digest_version','root_path','root_real','root_dev','root_ino','is_depth0','live_path','was_absent','expected_live_digest','expected_installed_digest','expected_archive_digest','archive_dir','stage_dir','old_park_dir','backup_dir','op_temp_dir','stage_inside_root','lock_path','putback_script','undo_script'];",
  "  for (const k of keys) {",
  "    if (k in exp && op[k] !== exp[k]) { process.stderr.write('journal mismatch on ' + k + '\\n'); process.exit(1); }",
  "  }",
  "  if (exp.undo_stage && op.undo_stage && op.undo_stage !== exp.undo_stage) { process.stderr.write('journal mismatch on undo_stage\\n'); process.exit(1); }",
  "  if (exp.undo_park && op.undo_park && op.undo_park !== exp.undo_park) { process.stderr.write('journal mismatch on undo_park\\n'); process.exit(1); }",
  "} else if (cmd === 'ensure-op-temp') {",
  "  const dir = a[0];",
  "  const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "  if (st) {",
  "    if (st.isSymbolicLink() || !st.isDirectory()) { process.stderr.write('temp dir is not a real directory: ' + dir + '\\n'); process.exit(1); }",
  "    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) { process.stderr.write('temp dir owned by another user: ' + dir + '\\n'); process.exit(1); }",
  "    fs.chmodSync(dir, 0o700);",
  "  } else {",
  "    fs.mkdirSync(dir, { mode: 0o700 });",
  "    try { fs.chmodSync(dir, 0o700); } catch {}",
  "  }",
  "} else if (cmd === 'acquire-lock') {",
  "  const [lockPath, pidStr, opId] = a;",
  "  const myPid = Number(pidStr);",
  "  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });",
  "  const payload = JSON.stringify({ pid: myPid, op_id: opId || '', nonce: crypto.randomBytes(8).toString('hex'), created_at: new Date().toISOString() }) + '\\n';",
  "  const guardPath = lockPath + '.reclaim';",
  "  const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1); };",
  "  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
  "  const tryCreate = (file, text) => {",
  "    try { fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }",
  "  };",
  "  // Reads one lock-style file: null when gone, else whether its holder is dead plus its exact identity.",
  "  const observe = (file) => {",
  "    let st; let raw;",
  "    try { st = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }",
  "    if (st.isSymbolicLink() || !st.isFile()) return { bad: true };",
  "    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }",
  "    let pid = null;",
  "    try { pid = Number(JSON.parse(raw).pid); } catch { pid = null; }",
  "    let stale = false;",
  "    if (Number.isInteger(pid) && pid > 0) {",
  "      try { process.kill(pid, 0); } catch (ke) { if (ke.code === 'ESRCH') stale = true; }",
  "    } else { pid = null; stale = Date.now() - st.mtimeMs > 5000; }",
  "    return { bad: false, stale, pid, raw, id: String(st.dev) + ':' + String(st.ino) };",
  "  };",
  "  let acquired = false;",
  "  try {",
  "    for (let attempt = 0; attempt < 100 && !acquired; attempt++) {",
  "      if (tryCreate(lockPath, payload)) { acquired = true; break; }",
  "      const seen = observe(lockPath);",
  "      if (!seen) continue;",
  "      if (seen.bad) fail('lock path is not a regular file: ' + lockPath);",
  "      if (!seen.stale) fail('another restore or undo script is already running for this skill' + (seen.pid ? ' (pid ' + seen.pid + ')' : '') + '; nothing was moved.');",
  "      // Only the one process holding the reclaim marker may move a stale lock away,",
  "      // so a late reclaimer can never remove the lock a faster one just took.",
  "      if (!tryCreate(guardPath, JSON.stringify({ pid: myPid }) + '\\n')) {",
  "        const guard = observe(guardPath);",
  "        if (guard && (guard.bad || guard.stale)) fail('a stopped run left a lock-reclaim marker at ' + guardPath + '; remove that file, then run this script again. Nothing was moved.');",
  "        pause(50);",
  "        continue;",
  "      }",
  "      try {",
  "        const again = observe(lockPath);",
  "        if (again && !again.bad && again.stale && again.raw === seen.raw && again.id === seen.id) {",
  "          const aside = lockPath + '.stale-' + myPid + '-' + crypto.randomBytes(4).toString('hex');",
  "          let moved = false;",
  "          try { fs.renameSync(lockPath, aside); moved = true; } catch (re) { if (re.code !== 'ENOENT') throw re; }",
  "          if (moved) {",
  "            let movedRaw = null;",
  "            try { movedRaw = fs.readFileSync(aside, 'utf8'); } catch {}",
  "            if (movedRaw !== seen.raw) { try { fs.linkSync(aside, lockPath); } catch {} }",
  "            try { fs.unlinkSync(aside); } catch {}",
  "          }",
  "        }",
  "        acquired = tryCreate(lockPath, payload);",
  "      } finally {",
  "        try { fs.unlinkSync(guardPath); } catch {}",
  "      }",
  "    }",
  "  } catch (e) { fail('could not create lock: ' + (e.code || e.message)); }",
  "  if (!acquired) fail('could not acquire per-target lock; nothing was moved.');",
  "} else if (cmd === 'release-lock') {",
  "  const [lockPath, pidStr] = a;",
  "  const myPid = Number(pidStr);",
  "  try {",
  "    const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });",
  "    if (st && !st.isSymbolicLink() && st.isFile()) {",
  "      const doc = JSON.parse(fs.readFileSync(lockPath, 'utf8'));",
  "      if (Number(doc.pid) === myPid) fs.unlinkSync(lockPath);",
  "    }",
  "  } catch {}",
  "} else if (cmd === 'swap-in-place') {",
  "  moveContentsInPlace(a[0], a[1] || '', a[2], a[3] || '', a[4] || '', a[5] || '');",
  "} else if (cmd === 'swap-in-place-checked') {",
  "  verifyAndClearDepth0Target(a[0], a[1], a[4] || '', a[5] || 'known', a[6] === '1');",
  "  placeMovedContents(a[1], a[2], a[3] || '');",
  "} else if (cmd === 'copy-in-place') {",
  "  copyContentsInPlace(a[0], a[1], a[2] || '', a[3] || '');",
  "} else if (cmd === 'copy-in-place-checked') {",
  "  verifyAndClearDepth0Target(a[0], a[1], a[4] || '', a[5] || 'known', a[6] === '1');",
  "  placeCopiedContents(a[1], a[2], a[3] || '');",
  "} else if (cmd === 'read-op-field') {",
  "  const op = JSON.parse(fs.readFileSync(a[0], 'utf8'));",
  "  const v = op[a[1]];",
  "  process.stdout.write(v === undefined || v === null ? '' : (typeof v === 'string' ? v : JSON.stringify(v)));",
  "} else if (cmd === 'update-op') {",
  "  updateOp(a[0], a[1]);",
  "} else if (cmd === 'update-op-kv') {",
  "  const patch = {};",
  "  for (let i = 1; i + 1 < a.length; i += 2) patch[a[i]] = a[i + 1] === '__NULL__' ? null : a[i + 1];",
  "  updateOp(a[0], JSON.stringify(patch));",
  "} else if (cmd === 'list-top') {",
  "  const ex = a[1] || '';",
  "  for (const name of fs.readdirSync(a[0]).filter((n) => !ex || n !== ex).sort()) process.stdout.write(name + '\\n');",
  "} else if (cmd === 'ensure-parents') {",
  "  const [rootPath, livePath, opFile] = a;",
  "  const parent = path.dirname(livePath);",
  "  const rel = path.relative(rootPath, parent);",
  "  if (rel.startsWith('..') || path.isAbsolute(rel)) { process.stderr.write('live parent outside root\\n'); process.exit(1); }",
  "  const created = [];",
  "  let cur = rootPath;",
  "  for (const seg of rel.split(path.sep).filter(Boolean)) {",
  "    cur = path.join(cur, seg);",
  "    const st = fs.lstatSync(cur, { throwIfNoEntry: false });",
  "    if (st) {",
  "      if (st.isSymbolicLink() || !st.isDirectory()) { process.stderr.write('invalid parent segment: ' + cur + '\\n'); process.exit(1); }",
  "    } else {",
  "      fs.mkdirSync(cur, { mode: 0o700 });",
  "      try { fs.chmodSync(cur, 0o700); } catch {}",
  "      created.push(cur);",
  "    }",
  "  }",
  "  if (created.length) {",
  "    const op = JSON.parse(fs.readFileSync(opFile, 'utf8'));",
  "    const prev = Array.isArray(op.created_parents) ? op.created_parents : [];",
  "    updateOp(opFile, JSON.stringify({ created_parents: [...new Set([...prev, ...created])] }));",
  "  }",
  "} else if (cmd === 'cleanup-created-parents') {",
  "  const [rootPath, opFile] = a;",
  "  const op = JSON.parse(fs.readFileSync(opFile, 'utf8'));",
  "  const rawList = Array.isArray(op.created_parents) ? op.created_parents : [];",
  "  if (rawList.length > 0) {",
  "    if (op.is_depth0 || typeof op.root_path !== 'string' || typeof op.live_path !== 'string' || typeof op.root_real !== 'string' || op.root_path !== rootPath) {",
  "      process.stderr.write('invalid created_parents context\\n'); process.exit(1);",
  "    }",
  "    const relParent = path.relative(op.root_path, path.dirname(op.live_path));",
  "    if (!relParent || relParent.startsWith('..') || path.isAbsolute(relParent)) {",
  "      process.stderr.write('bound target has no removable ancestor chain inside root\\n'); process.exit(1);",
  "    }",
  "    const permitted = new Set();",
  "    let walkCur = op.root_path;",
  "    for (const seg of relParent.split(path.sep).filter(Boolean)) { walkCur = path.join(walkCur, seg); permitted.add(walkCur); }",
  "    const rootPrefix = op.root_real.endsWith(path.sep) ? op.root_real : op.root_real + path.sep;",
  "    for (const dir of rawList) {",
  "      if (typeof dir !== 'string' || !permitted.has(dir)) {",
  "        process.stderr.write('created_parents entry outside bound ancestor chain: ' + String(dir) + '\\n'); process.exit(1);",
  "      }",
  "      const segs = path.relative(op.root_path, dir).split(path.sep).filter(Boolean);",
  "      let c = op.root_path;",
  "      for (const seg of segs) {",
  "        c = path.join(c, seg);",
  "        const st = fs.lstatSync(c, { throwIfNoEntry: false });",
  "        if (!st) break;",
  "        if (st.isSymbolicLink() || !st.isDirectory()) {",
  "          process.stderr.write('symlink or non-directory along created_parents path: ' + c + '\\n'); process.exit(1);",
  "        }",
  "      }",
  "      const dSt = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "      if (dSt) {",
  "        const real = fs.realpathSync(dir);",
  "        if (real === op.root_real || !real.startsWith(rootPrefix)) {",
  "          process.stderr.write('created_parents resolved outside root: ' + dir + '\\n'); process.exit(1);",
  "        }",
  "      }",
  "    }",
  "    const deepestFirst = [...new Set(rawList)].sort((x, y) => y.length - x.length);",
  "    for (const dir of deepestFirst) {",
  "      const st = fs.lstatSync(dir, { throwIfNoEntry: false });",
  "      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;",
  "      try { fs.rmdirSync(dir); } catch {}",
  "    }",
  "  }",
  "} else if (cmd === 'cleanup-partial-displaced') {",
  "  const [baseDir, prefix, dispDir, liveDir, liveEx] = a;",
  "  if (baseDir && prefix && dispDir && liveDir) {",
  "    const baseSt = fs.lstatSync(baseDir, { throwIfNoEntry: false });",
  "    const dispParent = path.dirname(dispDir);",
  "    const dispName = path.basename(dispDir);",
  "    const matchesPrefix = dispName === prefix || (dispName.startsWith(prefix + '-') && /^[0-9]+$/.test(dispName.slice(prefix.length + 1)));",
  "    if (baseSt && !baseSt.isSymbolicLink() && baseSt.isDirectory() && dispParent === baseDir && matchesPrefix) {",
  "      let baseReal = ''; let parentReal = '';",
  "      try { baseReal = fs.realpathSync(baseDir); parentReal = fs.realpathSync(dispParent); } catch {}",
  "      if (baseReal && parentReal === baseReal) {",
  "        const st = fs.lstatSync(dispDir, { throwIfNoEntry: false });",
  "        if (st && !st.isSymbolicLink() && st.isDirectory()) {",
  "          const own = looseEntries(dispDir, '');",
  "          const ref = looseEntries(liveDir, liveEx || '');",
  "          const refSet = ref ? new Set(ref) : null;",
  "          if (own && own.length > 0 && refSet && own.every((e) => refSet.has(e))) fs.rmSync(dispDir, { recursive: true, force: true });",
  "        }",
  "      }",
  "    }",
  "  }",
  "} else if (cmd === 'fresh-dir') {",
  "  const [baseDir, prefix] = a;",
  "  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });",
  "  for (let i = 0; i < 100; i++) {",
  "    const cand = path.join(baseDir, prefix + (i ? '-' + i : ''));",
  "    if (!fs.lstatSync(cand, { throwIfNoEntry: false })) { process.stdout.write(cand); process.exit(0); }",
  "  }",
  "  process.exit(1);",
  "} else if (cmd === 'inspect') {",
  "  const op = JSON.parse(fs.readFileSync(a[0], 'utf8'));",
  "  const dv = op.digest_version === 2 ? 2 : 1;",
  "  const isExtraRoot = op.root_kind === 'extra' || /^extra-/.test(String(op.root_label || ''));",
  "  const rootOk = checkRoot(op.root_path, op.root_real, String(op.root_dev), String(op.root_ino), !!op.is_depth0, op.live_path, isExtraRoot).ok;",
  "  const oldD = op.was_absent ? '' : (op.expected_live_digest || '');",
  "  const newD = op.expected_installed_digest || '';",
  "  const liveEx = (op.is_depth0 && op.stage_inside_root && op.op_temp_dir) ? path.basename(op.op_temp_dir) : '';",
  "  const live = inspectDir(op.live_path, oldD, newD, liveEx, dv);",
  "  const stage = inspectDir(op.stage_dir, '', newD, '', dv);",
  "  const park = op.old_park_dir ? inspectDir(op.old_park_dir, oldD, '', '', dv) : 'absent';",
  "  const backup = op.backup_dir ? inspectDir(op.backup_dir, oldD, '', '', dv) : 'absent';",
  "  const archive = op.archive_dir ? inspectDir(op.archive_dir, '', op.expected_archive_digest || '', '', dv) : 'absent';",
  "  const sameOldNew = !!(oldD && newD && oldD === newD);",
  "  const liveMatchesOld = live === 'matches_old' || live === 'hidden_old' || (sameOldNew && (live === 'matches_new' || live === 'hidden_new'));",
  "  const backupUnexpected = !op.was_absent && !!op.backup_dir && backup !== 'absent' && backup !== 'matches_old';",
  "  const parkIsBackupSubset = !!(op.is_depth0 && op.old_park_dir && backup === 'matches_old' && park === 'other' && onlyKnown(op.old_park_dir, '', [op.backup_dir], dv));",
  "  const parkUnexpected = park !== 'absent' && park !== 'matches_old' && park !== 'hidden_old' && !parkIsBackupSubset;",
  "  const hasOld = op.was_absent ? true : (liveMatchesOld || park === 'matches_old' || park === 'hidden_old' || backup === 'matches_old');",
  "  const stageValid = stage === 'matches_new' || stage === 'hidden_new';",
  "  const archiveValid = archive === 'matches_new';",
  "  const hasNew = live === 'matches_new' || live === 'hidden_new' || stageValid || (archiveValid && hasOld);",
  "  const d0Refs = [backup === 'matches_old' ? op.backup_dir : '', stageValid ? op.stage_dir : '', archiveValid ? op.archive_dir : ''];",
  "  const d0ModeRefs = [backup === 'matches_old' ? op.backup_dir : '', (park === 'matches_old' || park === 'hidden_old') ? op.old_park_dir : '', stageValid ? op.stage_dir : '', archiveValid ? op.archive_dir : ''];",
  "  const d0EmptyModeOk = !op.is_depth0 || live !== 'empty' || rootModeMatchesAny(op.live_path, d0ModeRefs, dv);",
  "  const depth0MidSwapKnown = !!(op.is_depth0 && live === 'other' && backup === 'matches_old' && (stageValid || archiveValid) && rootModeMatchesAny(op.live_path, d0Refs, dv) && onlyKnown(op.live_path, liveEx, d0Refs, dv));",
  "  let clearVerifyUnexpected = false;",
  "  if (typeof op.clear_verify_dir === 'string' && op.clear_verify_dir) {",
  "    const cvSt = fs.lstatSync(op.clear_verify_dir, { throwIfNoEntry: false });",
  "    if (cvSt) {",
  "      const cvState = inspectDir(op.clear_verify_dir, oldD, newD, '', dv);",
  "      const cvKnown = !cvSt.isSymbolicLink() && cvSt.isDirectory() && (cvState === 'empty' || cvState === 'matches_old' || cvState === 'hidden_old' || cvState === 'matches_new' || cvState === 'hidden_new' || onlyKnown(op.clear_verify_dir, '', d0ModeRefs, dv));",
  "      if (!cvKnown) clearVerifyUnexpected = true;",
  "    }",
  "  }",
  "  let verdict = 'unknown';",
  "  let canResume = false;",
  "  let canPutback = false;",
  "  if (rootOk && !parkUnexpected && !clearVerifyUnexpected && live !== 'symlink' && live !== 'not_dir' && live !== 'unreadable' && !(live === 'empty' && (!op.is_depth0 || !d0EmptyModeOk))) {",
  "    if (depth0MidSwapKnown) { verdict = 'partial'; canPutback = true; canResume = !backupUnexpected && hasNew; }",
  "    else if (live === 'other') { verdict = 'unknown'; }",
  "    else if (live === 'matches_new' || live === 'hidden_new') {",
  "      if (op.was_absent || hasOld) { verdict = 'partial'; canResume = !backupUnexpected; canPutback = hasOld; }",
  "    } else if (live === 'matches_old' || live === 'hidden_old') { verdict = 'partial'; canPutback = true; canResume = !backupUnexpected && hasNew; }",
  "    else if ((live === 'absent' || (op.is_depth0 && live === 'empty' && d0EmptyModeOk)) && (op.was_absent || hasOld)) { verdict = 'partial'; canPutback = true; canResume = !backupUnexpected && hasNew; }",
  "  }",
  "  process.stdout.write(JSON.stringify({ verdict, rootOk, live, stage, park, backup, archive, canResume, canPutback }));",
  "} else if (cmd === 'json-field') {",
  "  const obj = JSON.parse(a[0]);",
  "  const v = obj[a[1]];",
  "  process.stdout.write(typeof v === 'boolean' ? (v ? '1' : '0') : (v == null ? '' : String(v)));",
  "} else if (cmd === 'only-known') {",
  "  const refs = a.slice(2); if (!rootModeMatchesAny(a[0], refs) || !onlyKnown(a[0], a[1] || '', refs)) process.exit(1);",
  "} else if (cmd === 'preserve-live') {",
  "  try { preserveLive(a[0], a[1], a[2] || '', a[3] === '1', a[4] || '', a[5] === '1'); } catch (e) { process.stderr.write((e.code || e.message) + '\\n'); process.exit(1); }",
  "} else if (cmd === 'mark-park-verified') {",
  "  const [opFile, parkDir] = a;",
  "  const op = JSON.parse(fs.readFileSync(opFile, 'utf8'));",
  "  const dv = op.digest_version === 2 ? 2 : 1;",
  "  const entries = looseEntries(parkDir, '', dv);",
  "  if (!entries) process.exit(1);",
  "  updateOp(opFile, JSON.stringify({ phase: 'undo_removing_park', undo_park_manifest: entries }));",
  "} else if (cmd === 'park-in-manifest') {",
  "  const op = JSON.parse(fs.readFileSync(a[0], 'utf8'));",
  "  const dv = op.digest_version === 2 ? 2 : 1;",
  "  if (!Array.isArray(op.undo_park_manifest)) process.exit(1);",
  "  const verified = new Set(op.undo_park_manifest);",
  "  let left = null;",
  "  try { left = looseEntries(a[1], '', dv); } catch { left = null; }",
  "  if (!left || !left.every((e) => verified.has(e))) process.exit(1);",
  "} else if (cmd === 'undo-inspect') {",
  "  const op = JSON.parse(fs.readFileSync(a[0], 'utf8'));",
  "  const dv = op.digest_version === 2 ? 2 : 1;",
  "  const original = op.expected_live_digest || '';",
  "  const installed = op.installed_digest || op.expected_installed_digest || '';",
  "  const liveEx = (op.is_depth0 && op.stage_inside_root && op.op_temp_dir) ? path.basename(op.op_temp_dir) : '';",
  "  const isExtraRoot = op.root_kind === 'extra' || /^extra-/.test(String(op.root_label || ''));",
  "  const rootOk = checkRoot(op.root_path, op.root_real, String(op.root_dev), String(op.root_ino), !!op.is_depth0, op.live_path, isExtraRoot).ok;",
  "  const live = inspectDir(op.live_path, installed, original, liveEx, dv);",
  "  const stage = op.undo_stage ? inspectDir(op.undo_stage, '', original, '', dv) : 'absent';",
  "  const park = op.undo_park ? inspectDir(op.undo_park, installed, '', '', dv) : 'absent';",
  "  const backup = op.backup_dir ? inspectDir(op.backup_dir, '', original, '', dv) : 'absent';",
  "  const displaced = op.displaced_dir ? inspectDir(op.displaced_dir, installed, '', '', dv) : 'absent';",
  "  const stageOk = stage === 'matches_new' || stage === 'hidden_new';",
  "  const backupOk = backup === 'matches_new';",
  "  const displacedOk = displaced === 'matches_old';",
  "  const parkCanClean = park === 'absent' || ((park === 'matches_old' || park === 'hidden_old') && (!op.displaced_dir || displacedOk)) || (displacedOk && !!op.undo_park && onlyKnown(op.undo_park, '', [op.displaced_dir], dv));",
  "  let clearVerifyUnexpected = false;",
  "  if (typeof op.clear_verify_dir === 'string' && op.clear_verify_dir) {",
  "    const cvSt = fs.lstatSync(op.clear_verify_dir, { throwIfNoEntry: false });",
  "    if (cvSt) {",
  "      const cvRefs = [backupOk ? op.backup_dir : '', stageOk ? op.undo_stage : '', displacedOk ? op.displaced_dir : '', (park === 'matches_old' || park === 'hidden_old') ? op.undo_park : ''];",
  "      const cvState = inspectDir(op.clear_verify_dir, installed, original, '', dv);",
  "      const cvKnown = !cvSt.isSymbolicLink() && cvSt.isDirectory() && (cvState === 'empty' || cvState === 'matches_old' || cvState === 'hidden_old' || cvState === 'matches_new' || cvState === 'hidden_new' || onlyKnown(op.clear_verify_dir, '', cvRefs, dv));",
  "      if (!cvKnown) clearVerifyUnexpected = true;",
  "    }",
  "  }",
  "  let action = 'unknown';",
  "  if (!rootOk || !original || !installed) action = 'unknown';",
  "  else if (park !== 'absent' && !parkCanClean) action = 'park_conflict';",
  "  else if (clearVerifyUnexpected) action = 'unknown';",
  "  else if (live === 'matches_new') action = 'finalize';",
  "  else if (live === 'hidden_new') action = 'unhide';",
  "  else if (live === 'matches_old' || live === 'hidden_old') action = 'restart';",
  "  else if (!op.is_depth0) { if (live === 'absent') action = stageOk ? 'place_stage' : (backupOk ? 'restage' : 'unknown'); }",
  "  else if (live === 'empty' && stageOk && rootModeMatchesAny(op.live_path, [backupOk ? op.backup_dir : '', op.undo_stage, displacedOk ? op.displaced_dir : '', (park === 'matches_old' || park === 'hidden_old') ? op.undo_park : ''], dv)) action = 'place_stage';",
  "  else if ((live === 'empty' || live === 'other') && backupOk && rootModeMatchesAny(op.live_path, [op.backup_dir, stageOk ? op.undo_stage : '', displacedOk ? op.displaced_dir : '', (park === 'matches_old' || park === 'hidden_old') ? op.undo_park : ''], dv) && onlyKnown(op.live_path, liveEx, [op.backup_dir, displacedOk ? op.displaced_dir : ''], dv)) action = 'copy_from_backup';",
  "  process.stdout.write(JSON.stringify({ action, live, stage, park, backup, displaced }));",
  "} else if (cmd === 'is-subset') {",
  "  const [subDir, refDir, hidden] = a;",
  "  const sSt = fs.lstatSync(subDir, { throwIfNoEntry: false });",
  "  const rSt = fs.lstatSync(refDir, { throwIfNoEntry: false });",
  "  if (!sSt || sSt.isSymbolicLink() || !sSt.isDirectory() || !rSt || rSt.isSymbolicLink() || !rSt.isDirectory()) process.exit(1);",
  "  const subEntries = []; const refEntries = [];",
  "  if (!walkDir(subDir, '', subEntries, hidden || null, null, DEFAULT_DV)) process.exit(1);",
  "  if (!walkDir(refDir, '', refEntries, null, null, DEFAULT_DV)) process.exit(1);",
  "  const refSet = new Set(refEntries.map((e) => JSON.stringify(e)));",
  "  for (const e of subEntries) { if (!refSet.has(JSON.stringify(e))) process.exit(1); }",
  "} else if (cmd === 'carried-deps') {",
  "  const arr = JSON.parse(a[0]);",
  "  for (const item of arr) process.stdout.write(item + '\\n');",
  "} else {",
  "  process.stderr.write('unknown helper command: ' + cmd + '\\n');",
  "  process.exit(2);",
  "}",
].join('\n');

// Shared by both scripts' rollback paths. Before a rollback clears or replaces
// the live folder, anything in it that is not a byte-for-byte copy of a
// verified folder is moved to a fresh "conflict" folder instead of deleted.
// Usage: make_live_clearable <digest this script put at live> [verified ref dir]...
const MAKE_LIVE_CLEARABLE_SH = [
  'RB_NOTE=""',
  'make_live_clearable() {',
  '  ML_KIND=$(run_helper exists "$LIVE_DIR" 2>/dev/null || true)',
  '  if [ "$ML_KIND" = "absent" ]; then return 0; fi',
  '  if [ "$ML_KIND" = "dir" ]; then',
  '    if [ "$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$1" ]; then return 0; fi',
  '    if { [ -e "$LIVE_DIR/$STAGED_SKILL_MD" ] || [ -L "$LIVE_DIR/$STAGED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ] && [ "$(run_helper digest "$LIVE_DIR" "$STAGED_SKILL_MD" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$1" ]; then return 0; fi',
  '    if run_helper only-known "$LIVE_DIR" "$LIVE_EXCLUDE_TOP" "${2:-}" "${3:-}" "${4:-}" 2>/dev/null; then return 0; fi',
  '  elif [ "$IS_DEPTH0" = "1" ]; then',
  '    return 1',
  '  fi',
  '  ML_DEST=$(run_helper fresh-dir "$CONFLICT_BASE" "$CONFLICT_PREFIX" 2>/dev/null || true)',
  '  if [ -z "$ML_DEST" ]; then return 1; fi',
  '  if ! run_helper preserve-live "$LIVE_DIR" "$ML_DEST" "$LIVE_EXCLUDE_TOP" "$IS_DEPTH0" "$OP_TEMP_DIR" "$STAGE_INSIDE_ROOT" 2>/dev/null; then return 1; fi',
  '  run_helper update-op-kv "$OP_FILE" conflict_dir "$ML_DEST" 2>/dev/null || true',
  '  RB_NOTE="; unrecognized live contents were kept at $ML_DEST"',
  '  return 0',
  '}',
  '',
];

const conflictPrefix = (op) => path.basename(op.archive_dir).replace(/-[0-9a-f]{12}$/, '') + '-conflict-' + op.op_id.slice(0, 6);

function buildOpBindingJson(op, extra = {}) {
  return JSON.stringify({
    op_id: op.op_id,
    host_key: String(op.host_key),
    digest_version: op.digest_version === 2 ? 2 : 1,
    root_path: op.root_path,
    root_real: op.root_real,
    root_dev: String(op.root_dev),
    root_ino: String(op.root_ino),
    is_depth0: Boolean(op.is_depth0),
    live_path: op.live_path,
    was_absent: Boolean(op.was_absent),
    expected_live_digest: op.expected_live_digest ?? null,
    expected_installed_digest: op.expected_installed_digest,
    expected_archive_digest: op.expected_archive_digest,
    archive_dir: op.archive_dir,
    stage_dir: op.stage_dir,
    old_park_dir: op.old_park_dir,
    backup_dir: op.backup_dir ?? null,
    op_temp_dir: op.op_temp_dir,
    stage_inside_root: Boolean(op.stage_inside_root),
    lock_path: op.lock_path,
    putback_script: op.putback_script,
    undo_script: op.undo_script,
    ...extra,
  });
}

function buildPutbackScript(op, { runtimeBin, homeDir = null, gskillsHome = null }) {
  const missingNames = (op.missing_dep_dirs ?? []).map((m) => redactHostFilePath(typeof m === 'string' ? m : m.dir, { isHostPrefixed: false }));
  const safeKey = safeHostKey(op.host_key);
  const displayLive = redactFsPathForDisplay(op.live_path, op.host_key, op.root_path, { homeDir, gskillsHome });
  const isExtraRoot = op.root_kind === 'extra' || /^extra-/.test(String(op.root_label ?? ''));
  const digestVer = op.digest_version === 2 ? '2' : '1';
  return [
    '#!/bin/sh',
    '# gskills OpenClaw host skill checked put-back script (Decision 2L)',
    '# Operator-executed only; gskills never writes inside OpenClaw folders.',
    'set -eu',
    '',
    'PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}:/usr/bin:/bin"',
    'export PATH',
    'GSKILLS_DIGEST_VERSION=' + shellQuote(digestVer),
    'export GSKILLS_DIGEST_VERSION',
    '',
    'RUNTIME=' + shellQuote(runtimeBin),
    'if [ ! -x "$RUNTIME" ]; then',
    '  RUNTIME=$(command -v bun || command -v node || true)',
    'fi',
    'if [ -z "$RUNTIME" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: bun or node is required to verify digests.\\n" >&2',
    '  exit 1',
    'fi',
    '',
    'OP_ID=' + shellQuote(op.op_id),
    'OP_FILE=' + shellQuote(op.op_file),
    'LOCK_PATH=' + shellQuote(op.lock_path),
    'OP_TEMP_DIR=' + shellQuote(op.op_temp_dir),
    'LIVE_EXCLUDE_TOP=' + shellQuote((op.is_depth0 && op.stage_inside_root) ? path.basename(op.op_temp_dir) : ''),
    'HOST_KEY=' + shellQuote(safeKey),
    'HOST_KEY_ARG=' + shellQuote(shellSafeHostKeyArg(op.host_key)),
    'DISPLAY_LIVE_DIR=' + shellQuote(displayLive),
    'SHORT_COMMIT=' + shellQuote(op.short_commit),
    'ROOT_PATH=' + shellQuote(op.root_path),
    'ROOT_REAL=' + shellQuote(op.root_real),
    'ROOT_DEV=' + shellQuote(String(op.root_dev)),
    'ROOT_INO=' + shellQuote(String(op.root_ino)),
    'IS_EXTRA_ROOT=' + (isExtraRoot ? '1' : '0'),
    'IS_DEPTH0=' + (op.is_depth0 ? '1' : '0'),
    'LIVE_DIR=' + shellQuote(op.live_path),
    'EXPECTED_OP_BINDING=' + shellQuote(buildOpBindingJson(op)),
    'WAS_ABSENT=' + (op.was_absent ? '1' : '0'),
    'EXPECTED_LIVE_DIGEST=' + shellQuote(op.expected_live_digest ?? ''),
    'EXPECTED_INSTALLED_DIGEST=' + shellQuote(op.expected_installed_digest),
    'EXPECTED_ARCHIVE_DIGEST=' + shellQuote(op.expected_archive_digest),
    'ARCHIVE_DIR=' + shellQuote(op.archive_dir),
    'STAGE_DIR=' + shellQuote(op.stage_dir),
    'OLD_PARK_DIR=' + shellQuote(op.old_park_dir),
    'BACKUP_DIR=' + shellQuote(op.backup_dir ?? ''),
    'UNDO_SCRIPT=' + shellQuote(op.undo_script),
    'UNDO_CMD=' + shellQuote('sh ' + shellQuote(op.undo_script)),
    'CONFLICT_BASE=' + shellQuote(path.dirname(op.archive_dir)),
    'CONFLICT_PREFIX=' + shellQuote(conflictPrefix(op)),
    'STAGE_INSIDE_ROOT=' + (op.stage_inside_root ? '1' : '0'),
    'CARRIED_DEPS_JSON=' + shellQuote(JSON.stringify(op.carried_dep_dirs ?? [])),
    'MISSING_DEPS=' + shellQuote(missingNames.join(', ')),
    'STAGED_SKILL_MD=' + shellQuote(STAGED_SKILL_MD),
    'PARKED_SKILL_MD=' + shellQuote(PARKED_SKILL_MD),
    '',
    'run_helper() {',
    '  case "${RUNTIME##*/}" in',
    '    node*) "$RUNTIME" -e ' + shellQuote(SCRIPT_HELPER_JS) + ' "$@" ;;',
    '    *) "$RUNTIME" ' + BUN_SAFE_FLAGS.map(shellQuote).join(' ') + ' -e ' + shellQuote(SCRIPT_HELPER_JS) + ' "$@" ;;',
    '  esac',
    '}',
    '',
    'LOCK_HELD=0',
    'release_target_lock() {',
    '  if [ "$LOCK_HELD" -eq 1 ]; then',
    '    run_helper release-lock "$LOCK_PATH" "$$" 2>/dev/null || true',
    '    LOCK_HELD=0',
    '  fi',
    '}',
    '',
    'cleanup_op_temp() {',
    '  if [ -n "$OP_TEMP_DIR" ] && [ -d "$OP_TEMP_DIR" ] && [ ! -L "$OP_TEMP_DIR" ]; then',
    '    rmdir "$OP_TEMP_DIR" 2>/dev/null || true',
    '  fi',
    '}',
    '',
    'verify_and_remove_old_park() {',
    '  [ -z "$OLD_PARK_DIR" ] && return 0',
    '  PARK_KIND=$(run_helper exists "$OLD_PARK_DIR" 2>/dev/null || true)',
    '  [ "$PARK_KIND" = "absent" ] && return 0',
    '  if [ "$PARK_KIND" != "dir" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked path %s is %s (expected directory); left it untouched instead of deleting it.\\n" "$OLD_PARK_DIR" "$PARK_KIND" >&2',
    '    return 1',
    '  fi',
    '  if [ "$WAS_ABSENT" != "1" ]; then',
    '    BK_CHK=$(run_helper digest "$BACKUP_DIR" 2>/dev/null || true)',
    '    if [ "$BK_CHK" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: backup at %s does not match recorded digest; kept parked copy at %s.\\n" "$BACKUP_DIR" "$OLD_PARK_DIR" >&2',
    '      return 1',
    '    fi',
    '  fi',
    '  PARK_D=""',
    '  if { [ -e "$OLD_PARK_DIR/$PARKED_SKILL_MD" ] || [ -L "$OLD_PARK_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$OLD_PARK_DIR/SKILL.md" ] && [ ! -L "$OLD_PARK_DIR/SKILL.md" ]; then',
    '    PARK_D=$(run_helper digest "$OLD_PARK_DIR" "$PARKED_SKILL_MD" 2>/dev/null || true)',
    '  else',
    '    PARK_D=$(run_helper digest "$OLD_PARK_DIR" 2>/dev/null || true)',
    '  fi',
    '  if [ -z "$EXPECTED_LIVE_DIGEST" ] || [ "$PARK_D" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked copy at %s does not match recorded original digest; kept it intact instead of deleting it.\\n" "$OLD_PARK_DIR" >&2',
    '    return 1',
    '  fi',
    '  if ! rm -rf "$OLD_PARK_DIR" || [ -e "$OLD_PARK_DIR" ] || [ -L "$OLD_PARK_DIR" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: could not remove parked copy at %s; left operation unresolved.\\n" "$OLD_PARK_DIR" >&2',
    '    return 1',
    '  fi',
    '  return 0',
    '}',
    '',
    'remove_old_park_checked() {',
    '  [ -z "$OLD_PARK_DIR" ] && return 0',
    '  if [ ! -e "$OLD_PARK_DIR" ] && [ ! -L "$OLD_PARK_DIR" ]; then return 0; fi',
    '  if verify_and_remove_old_park 2>/dev/null; then return 0; fi',
    '  SUB_HID=""',
    '  { [ -e "$OLD_PARK_DIR/$PARKED_SKILL_MD" ] || [ -L "$OLD_PARK_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$OLD_PARK_DIR/SKILL.md" ] && [ ! -L "$OLD_PARK_DIR/SKILL.md" ] && SUB_HID="$PARKED_SKILL_MD"',
    '  if [ "$WAS_ABSENT" != "1" ] && [ -n "$BACKUP_DIR" ] && [ "$(run_helper digest "$BACKUP_DIR" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ] && run_helper is-subset "$OLD_PARK_DIR" "$BACKUP_DIR" "$SUB_HID" 2>/dev/null; then',
    '    if ! rm -rf "$OLD_PARK_DIR" || [ -e "$OLD_PARK_DIR" ] || [ -L "$OLD_PARK_DIR" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: could not remove parked copy at %s; left operation unresolved.\\n" "$OLD_PARK_DIR" >&2',
    '      return 1',
    '    fi',
    '    return 0',
    '  fi',
    '  return 1',
    '}',
    '',
    'stage_from_archive() {',
    '  src_deps_base="$1"',
    '  run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '  if [ -e "$STAGE_DIR" ] || [ -L "$STAGE_DIR" ]; then',
    '    rm -rf "$STAGE_DIR"',
    '  fi',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ]; then',
    '    mkdir -p "$STAGE_DIR"',
    '    run_helper list-top "$ARCHIVE_DIR" | while IFS= read -r entry; do',
    '      [ -n "$entry" ] || continue',
    '      if [ "$entry" = "SKILL.md" ]; then',
    '        cp -pPR "$ARCHIVE_DIR/SKILL.md" "$STAGE_DIR/$STAGED_SKILL_MD" || exit 1',
    '      else',
    '        cp -pPR "$ARCHIVE_DIR/$entry" "$STAGE_DIR/$entry" || exit 1',
    '      fi',
    '    done',
    '  else',
    '    cp -pPR "$ARCHIVE_DIR" "$STAGE_DIR"',
    '  fi',
    '  if [ -n "$src_deps_base" ] && [ -d "$src_deps_base" ]; then',
    '    run_helper carried-deps "$CARRIED_DEPS_JSON" | while IFS= read -r dep; do',
    '      [ -n "$dep" ] || continue',
    '      if [ -d "$src_deps_base/$dep" ] && [ ! -L "$src_deps_base/$dep" ] && [ ! -e "$STAGE_DIR/$dep" ] && [ ! -L "$STAGE_DIR/$dep" ]; then',
    '        run_helper mkdir-missing-parents "$STAGE_DIR" "$dep" || exit 1',
    '        cp -pPR "$src_deps_base/$dep" "$STAGE_DIR/$dep" || exit 1',
    '      fi',
    '    done',
    '  fi',
    '  run_helper copy-dir-mode "$ARCHIVE_DIR" "$STAGE_DIR"',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ]; then',
    '    STAGE_DIGEST=$(run_helper digest "$STAGE_DIR" "$STAGED_SKILL_MD")',
    '  else',
    '    STAGE_DIGEST=$(run_helper digest "$STAGE_DIR")',
    '  fi',
    '  if [ "$STAGE_DIGEST" != "$EXPECTED_INSTALLED_DIGEST" ]; then',
    '    printf "Staged copy digest mismatch (%s != %s).\\n" "$STAGE_DIGEST" "$EXPECTED_INSTALLED_DIGEST" >&2',
    '    return 1',
    '  fi',
    '}',
    '',
    'backup_live_dir() {',
    '  src_live="$1"',
    '  src_hidden="${2:-}"',
    '  [ "$WAS_ABSENT" = "1" ] && return 0',
    '  if [ -e "$BACKUP_DIR" ] || [ -L "$BACKUP_DIR" ]; then',
    '    EXISTING_BK=$(run_helper digest "$BACKUP_DIR" || true)',
    '    if [ "$EXISTING_BK" = "$EXPECTED_LIVE_DIGEST" ]; then',
    '      return 0',
    '    fi',
    '    printf "Backup path already exists with unexpected contents: %s\\n" "$BACKUP_DIR" >&2',
    '    return 1',
    '  fi',
    '  mkdir -p "$(dirname "$BACKUP_DIR")"',
    '  chmod 700 "$(dirname "$BACKUP_DIR")" 2>/dev/null || true',
    '  BACKUP_CREATED=1',
    '  if [ -n "$src_hidden" ]; then',
    '    mkdir -p "$BACKUP_DIR"',
    '    run_helper list-top "$src_live" | while IFS= read -r entry; do',
    '      [ -n "$entry" ] || continue',
    '      if [ "$entry" = "$src_hidden" ]; then',
    '        cp -pPR "$src_live/$entry" "$BACKUP_DIR/SKILL.md" || exit 1',
    '      else',
    '        cp -pPR "$src_live/$entry" "$BACKUP_DIR/$entry" || exit 1',
    '      fi',
    '    done',
    '  elif [ "$IS_DEPTH0" = "1" ] && [ "$STAGE_INSIDE_ROOT" = "1" ] && [ "$src_live" = "$LIVE_DIR" ]; then',
    '    mkdir -p "$BACKUP_DIR"',
    '    run_helper list-top "$src_live" "$LIVE_EXCLUDE_TOP" | while IFS= read -r entry; do',
    '      [ -n "$entry" ] || continue',
    '      cp -pPR "$src_live/$entry" "$BACKUP_DIR/$entry" || exit 1',
    '    done',
    '  else',
    '    cp -pPR "$src_live" "$BACKUP_DIR"',
    '  fi',
    '  run_helper copy-dir-mode "$src_live" "$BACKUP_DIR"',
    '  BACKUP_DIGEST=$(run_helper digest "$BACKUP_DIR")',
    '  if [ "$BACKUP_DIGEST" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '    printf "Backup verification failed (%s != %s).\\n" "$BACKUP_DIGEST" "$EXPECTED_LIVE_DIGEST" >&2',
    '    return 1',
    '  fi',
    '}',
    '',
    'print_done_summary() {',
    '  if [ -n "$MISSING_DEPS" ]; then',
    '    printf "Put-back placed %s (%s) at %s (status: archive-only; missing needed dependency folder(s): %s — install dependencies before use; not ready).\\n" "$HOST_KEY" "$SHORT_COMMIT" "$DISPLAY_LIVE_DIR" "$MISSING_DEPS"',
    '  else',
    '    printf "Put-back complete for %s (%s) at %s (status: ready).\\n" "$HOST_KEY" "$SHORT_COMMIT" "$DISPLAY_LIVE_DIR"',
    '  fi',
    '  if [ "$WAS_ABSENT" != "1" ] && [ -n "$BACKUP_DIR" ]; then',
    '    printf "Previous live folder kept at: %s\\n" "$BACKUP_DIR"',
    '  fi',
    '  printf "Checked undo command: %s\\n" "$UNDO_CMD"',
    '}',
    '',
    'MODE="run"',
    'if [ $# -eq 1 ]; then',
    '  case "$1" in',
    '    --resume) MODE="resume" ;;',
    '    --put-back) MODE="put-back" ;;',
    '    *) printf "Usage: sh %s [--resume | --put-back]\\n" "$0" >&2; exit 2 ;;',
    '  esac',
    'elif [ $# -gt 1 ]; then',
    '  printf "Usage: sh %s [--resume | --put-back]\\n" "$0" >&2',
    '  exit 2',
    'fi',
    '',
    'if ! LOCK_ERR=$(run_helper acquire-lock "$LOCK_PATH" "$$" "$OP_ID" 2>&1); then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: %s\\n" "$LOCK_ERR" >&2',
    '  exit 1',
    'fi',
    'LOCK_HELD=1',
    'trap release_target_lock EXIT',
    '# A signal must end the script: never keep working after the lock is released.',
    'trap \'release_target_lock; trap - EXIT; exit 130\' INT',
    'trap \'release_target_lock; trap - EXIT; exit 143\' TERM',
    'trap \'release_target_lock; trap - EXIT; exit 129\' HUP',
    '',
    'if [ ! -f "$OP_FILE" ] || [ -L "$OP_FILE" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: operation record missing or invalid at %s\\n" "$OP_FILE" >&2',
    '  exit 1',
    'fi',
    'if ! BIND_ERR=$(run_helper verify-op-binding "$OP_FILE" "$EXPECTED_OP_BINDING" 2>&1); then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: operation record does not match this put-back script (%s); nothing was moved.\\n" "$BIND_ERR" >&2',
    '  exit 1',
    'fi',
    'CUR_STATUS=$(run_helper read-op-field "$OP_FILE" status)',
    '',
    '# --- Bounded recovery modes (--resume / --put-back) ---',
    'if [ "$MODE" = "resume" ] || [ "$MODE" = "put-back" ]; then',
    '  if [ "$CUR_STATUS" = "undo_in_progress" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: a checked undo for %s stopped partway; nothing was moved. Finish it with: %s\\n" "$HOST_KEY" "$UNDO_CMD" >&2',
    '    exit 1',
    '  fi',
    '  if [ "$CUR_STATUS" != "in_progress" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: operation %s is in status %s (not in_progress); nothing was moved.\\n" "$HOST_KEY" "$CUR_STATUS" >&2',
    '    exit 1',
    '  fi',
    '  INSP=$(run_helper inspect "$OP_FILE")',
    '  VERDICT=$(run_helper json-field "$INSP" verdict)',
    '  LIVE_ST=$(run_helper json-field "$INSP" live)',
    '  STAGE_ST=$(run_helper json-field "$INSP" stage)',
    '  PARK_ST=$(run_helper json-field "$INSP" park)',
    '  BACKUP_ST=$(run_helper json-field "$INSP" backup)',
    '  CAN_RESUME=$(run_helper json-field "$INSP" canResume)',
    '  CAN_PUTBACK=$(run_helper json-field "$INSP" canPutback)',
    '  if [ "$VERDICT" != "partial" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: recovery state for %s is unknown (live=%s stage=%s park=%s backup=%s); refusing to move anything.\\n" "$HOST_KEY" "$LIVE_ST" "$STAGE_ST" "$PARK_ST" "$BACKUP_ST" >&2',
    '    exit 1',
    '  fi',
    '  if [ "$MODE" = "put-back" ]; then',
    '    if [ "$CAN_PUTBACK" != "1" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: bounded put-back is not safe for %s (live=%s park=%s backup=%s); nothing was moved.\\n" "$HOST_KEY" "$LIVE_ST" "$PARK_ST" "$BACKUP_ST" >&2',
    '      exit 1',
    '    fi',
    '    if [ "$WAS_ABSENT" = "1" ]; then',
    '      if [ "$LIVE_ST" = "matches_new" ] || [ "$LIVE_ST" = "hidden_new" ]; then',
    '        [ ! -L "$LIVE_DIR" ] && rm -rf "$LIVE_DIR"',
    '      fi',
    '      run_helper cleanup-created-parents "$ROOT_PATH" "$OP_FILE"',
    '      [ -e "$STAGE_DIR" ] && rm -rf "$STAGE_DIR"',
    '      cleanup_op_temp',
    '      run_helper update-op-kv "$OP_FILE" status rolled_back phase rolled_back last_error "recovered via --put-back"',
    '      printf "Recovered %s via bounded put-back: restored target %s to absent.\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR"',
    '      exit 0',
    '    fi',
    '    if [ "$IS_DEPTH0" = "1" ]; then',
    '      if [ "$LIVE_ST" = "hidden_old" ]; then',
    '        mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      elif [ "$LIVE_ST" != "matches_old" ] && ! { [ "$LIVE_ST" = "matches_new" ] && [ "$EXPECTED_LIVE_DIGEST" = "$EXPECTED_INSTALLED_DIGEST" ]; }; then',
    '        if [ "$PARK_ST" = "hidden_old" ]; then',
    '          run_helper swap-in-place-checked "$OP_FILE" "$LIVE_DIR" "$OLD_PARK_DIR" "$PARKED_SKILL_MD" "$LIVE_EXCLUDE_TOP" putback 0',
    '        elif [ "$PARK_ST" = "matches_old" ]; then',
    '          run_helper swap-in-place-checked "$OP_FILE" "$LIVE_DIR" "$OLD_PARK_DIR" "SKILL.md" "$LIVE_EXCLUDE_TOP" putback 0',
    '        elif [ "$BACKUP_ST" = "matches_old" ]; then',
    '          run_helper copy-in-place-checked "$OP_FILE" "$LIVE_DIR" "$BACKUP_DIR" "SKILL.md" "$LIVE_EXCLUDE_TOP" putback 0',
    '        else',
    '          printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: no intact original copy to restore for %s.\\n" "$HOST_KEY" >&2',
    '          exit 1',
    '        fi',
    '      fi',
    '    else',
    '      if [ "$LIVE_ST" = "hidden_old" ]; then',
    '        mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      elif [ "$LIVE_ST" = "hidden_new" ] && [ "$EXPECTED_LIVE_DIGEST" = "$EXPECTED_INSTALLED_DIGEST" ]; then',
    '        mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      elif { [ "$LIVE_ST" = "matches_new" ] || [ "$LIVE_ST" = "hidden_new" ]; } && [ "$EXPECTED_LIVE_DIGEST" != "$EXPECTED_INSTALLED_DIGEST" ]; then',
    '        [ ! -L "$LIVE_DIR" ] && rm -rf "$LIVE_DIR"',
    '        LIVE_ST="absent"',
    '      fi',
    '      if [ "$LIVE_ST" = "absent" ]; then',
    '        if [ "$PARK_ST" = "hidden_old" ]; then',
    '          mv "$OLD_PARK_DIR" "$LIVE_DIR"',
    '          if { [ -e "$LIVE_DIR/$PARKED_SKILL_MD" ] || [ -L "$LIVE_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ]; then mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"; fi',
    '        elif [ "$PARK_ST" = "matches_old" ]; then',
    '          mv "$OLD_PARK_DIR" "$LIVE_DIR"',
    '        elif [ "$BACKUP_ST" = "matches_old" ]; then',
    '          run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '          RB_STAGE="$OP_TEMP_DIR/.gskills-rb-stage"',
    '          rm -rf "$RB_STAGE"',
    '          if [ "$STAGE_INSIDE_ROOT" = "1" ]; then',
    '            mkdir -p "$RB_STAGE"',
    '            run_helper list-top "$BACKUP_DIR" | while IFS= read -r entry; do',
    '              [ -n "$entry" ] || continue',
    '              if [ "$entry" = "SKILL.md" ]; then',
    '                cp -pPR "$BACKUP_DIR/SKILL.md" "$RB_STAGE/$PARKED_SKILL_MD" || exit 1',
    '              else',
    '                cp -pPR "$BACKUP_DIR/$entry" "$RB_STAGE/$entry" || exit 1',
    '              fi',
    '            done',
    '            run_helper copy-dir-mode "$BACKUP_DIR" "$RB_STAGE"',
    '            mv "$RB_STAGE" "$LIVE_DIR"',
    '            if { [ -e "$LIVE_DIR/$PARKED_SKILL_MD" ] || [ -L "$LIVE_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ]; then mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"; fi',
    '          else',
    '            cp -pPR "$BACKUP_DIR" "$RB_STAGE"',
    '            run_helper copy-dir-mode "$BACKUP_DIR" "$RB_STAGE"',
    '            mv "$RB_STAGE" "$LIVE_DIR"',
    '          fi',
    '        else',
    '          printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: no intact original copy to restore for %s.\\n" "$HOST_KEY" >&2',
    '          exit 1',
    '        fi',
    '      fi',
    '    fi',
    '    FINAL_OLD=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP")',
    '    if [ "$FINAL_OLD" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: put-back verification mismatch for %s.\\n" "$HOST_KEY" >&2',
    '      exit 1',
    '    fi',
    '    [ -e "$STAGE_DIR" ] && rm -rf "$STAGE_DIR"',
    '    if [ -e "$OLD_PARK_DIR" ] || [ -L "$OLD_PARK_DIR" ]; then',
    '      if ! remove_old_park_checked; then',
    '        run_helper update-op-kv "$OP_FILE" status in_progress phase park_conflict last_error "parked copy unverified during --put-back; retained at $OLD_PARK_DIR"',
    '        exit 1',
    '      fi',
    '    fi',
    '    cleanup_op_temp',
    '    run_helper update-op-kv "$OP_FILE" status rolled_back phase rolled_back last_error "recovered via --put-back"',
    '    printf "Recovered %s via bounded put-back: original folder restored at %s.\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR"',
    '    exit 0',
    '  fi',
    '  # MODE = resume',
    '  if [ "$CAN_RESUME" != "1" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: bounded resume is not safe for %s (live=%s stage=%s park=%s backup=%s); nothing was moved.\\n" "$HOST_KEY" "$LIVE_ST" "$STAGE_ST" "$PARK_ST" "$BACKUP_ST" >&2',
    '    exit 1',
    '  fi',
    '  if [ "$LIVE_ST" = "hidden_new" ]; then',
    '    mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '    LIVE_ST="matches_new"',
    '  fi',
    '  if [ "$WAS_ABSENT" != "1" ] && [ "$BACKUP_ST" != "matches_old" ]; then',
    '    if [ "$LIVE_ST" = "hidden_old" ]; then',
    '      mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      LIVE_ST="matches_old"',
    '    fi',
    '    if [ "$LIVE_ST" = "matches_old" ] || { [ "$LIVE_ST" = "matches_new" ] && [ "$EXPECTED_LIVE_DIGEST" = "$EXPECTED_INSTALLED_DIGEST" ]; }; then',
    '      backup_live_dir "$LIVE_DIR"',
    '      BACKUP_ST="matches_old"',
    '    elif [ "$PARK_ST" = "hidden_old" ]; then',
    '      backup_live_dir "$OLD_PARK_DIR" "$PARKED_SKILL_MD"',
    '      BACKUP_ST="matches_old"',
    '    elif [ "$PARK_ST" = "matches_old" ]; then',
    '      backup_live_dir "$OLD_PARK_DIR"',
    '      BACKUP_ST="matches_old"',
    '    else',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: cannot finalize resume for %s without a verified backup of the original live folder (backup=%s park=%s live=%s). Nothing was deleted.\\n" "$HOST_KEY" "$BACKUP_ST" "$PARK_ST" "$LIVE_ST" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    '  if [ "$LIVE_ST" != "matches_new" ]; then',
    '    if [ "$STAGE_ST" != "matches_new" ] && [ "$STAGE_ST" != "hidden_new" ]; then',
    '      DEPS_SRC=""',
    '      if [ "$LIVE_ST" = "matches_old" ]; then DEPS_SRC="$LIVE_DIR"',
    '      elif [ "$PARK_ST" = "matches_old" ] || [ "$PARK_ST" = "hidden_old" ]; then DEPS_SRC="$OLD_PARK_DIR"',
    '      elif [ "$BACKUP_ST" = "matches_old" ]; then DEPS_SRC="$BACKUP_DIR"',
    '      fi',
    '      stage_from_archive "$DEPS_SRC"',
    '    fi',
    '    run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '    if [ "$IS_DEPTH0" = "1" ]; then',
    '      SRC_SK="SKILL.md"',
    '      [ "$STAGE_INSIDE_ROOT" = "1" ] && SRC_SK="$STAGED_SKILL_MD"',
    '      PARK_SK="SKILL.md"',
    '      [ "$STAGE_INSIDE_ROOT" = "1" ] && PARK_SK="$PARKED_SKILL_MD"',
    '      if [ "$LIVE_ST" = "empty" ]; then',
    '        run_helper swap-in-place-checked "$OP_FILE" "$LIVE_DIR" "$STAGE_DIR" "$SRC_SK" "$LIVE_EXCLUDE_TOP" empty 0',
    '      elif [ "$LIVE_ST" = "other" ]; then',
    '        run_helper swap-in-place-checked "$OP_FILE" "$LIVE_DIR" "$STAGE_DIR" "$SRC_SK" "$LIVE_EXCLUDE_TOP" known 0',
    '      else',
    '        run_helper swap-in-place "$LIVE_DIR" "$OLD_PARK_DIR" "$STAGE_DIR" "$PARK_SK" "$SRC_SK" "$LIVE_EXCLUDE_TOP"',
    '      fi',
    '    else',
    '      if [ "$WAS_ABSENT" != "1" ] && [ "$LIVE_ST" != "absent" ]; then',
    '        if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/SKILL.md" ] || [ -L "$LIVE_DIR/SKILL.md" ]; }; then',
    '          mv "$LIVE_DIR/SKILL.md" "$LIVE_DIR/$PARKED_SKILL_MD"',
    '        fi',
    '        if [ -e "$OLD_PARK_DIR" ] || [ -L "$OLD_PARK_DIR" ]; then',
    '          if ! remove_old_park_checked; then',
    '            run_helper update-op-kv "$OP_FILE" status in_progress phase park_conflict last_error "parked copy unverified before resume swap; retained at $OLD_PARK_DIR"',
    '            exit 1',
    '          fi',
    '        fi',
    '        mv "$LIVE_DIR" "$OLD_PARK_DIR"',
    '      elif [ "$WAS_ABSENT" = "1" ]; then',
    '        run_helper ensure-parents "$ROOT_PATH" "$LIVE_DIR" "$OP_FILE"',
    '      fi',
    '      mv "$STAGE_DIR" "$LIVE_DIR"',
    '      if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/$STAGED_SKILL_MD" ] || [ -L "$LIVE_DIR/$STAGED_SKILL_MD" ]; }; then',
    '        mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      fi',
    '    fi',
    '  fi',
    '  FINAL_NEW=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP")',
    '  if [ "$FINAL_NEW" != "$EXPECTED_INSTALLED_DIGEST" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: resumed live folder digest mismatch for %s.\\n" "$HOST_KEY" >&2',
    '    exit 1',
    '  fi',
    '  if [ "$WAS_ABSENT" != "1" ]; then',
    '    BK_FINAL=$(run_helper digest "$BACKUP_DIR" 2>/dev/null || true)',
    '    if [ "$BK_FINAL" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: backup verification failed before finalizing resume for %s.\\n" "$HOST_KEY" >&2',
    '      exit 1',
    '    fi',
    '  fi',
    '  if ! remove_old_park_checked; then',
    '    run_helper update-op-kv "$OP_FILE" status in_progress phase park_conflict last_error "parked copy unverified during resume; retained at $OLD_PARK_DIR"',
    '    exit 1',
    '  fi',
    '  [ -e "$STAGE_DIR" ] && rm -rf "$STAGE_DIR"',
    '  cleanup_op_temp',
    '  NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    '  run_helper update-op-kv "$OP_FILE" status completed phase completed installed_digest "$EXPECTED_INSTALLED_DIGEST" completed_at "$NOW_ISO" last_error __NULL__',
    '  print_done_summary',
    '  exit 0',
    'fi',
    '',
    '# --- Normal put-back run ---',
    'if [ "$CUR_STATUS" = "in_progress" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: an earlier put-back for %s stopped partway. Run \\"gskills mine host recover\\" then --resume or --put-back.\\n" "$HOST_KEY" >&2',
    '  exit 1',
    'fi',
    'if [ "$CUR_STATUS" != "pending" ]; then',
    '  printf "GSKILLS_MINE_HOST_LIVE_CHANGED: this put-back script for %s already finished (status: %s). Run \\"gskills mine restore %s %s\\" again for a fresh script.\\n" "$HOST_KEY" "$CUR_STATUS" "$HOST_KEY_ARG" "$SHORT_COMMIT" >&2',
    '  exit 1',
    'fi',
    '',
    '# Step 1 (preflight): verify root identity, archive integrity, and live folder digest BEFORE touching anything.',
    'if ! ROOT_ERR=$(run_helper check-root "$ROOT_PATH" "$ROOT_REAL" "$ROOT_DEV" "$ROOT_INO" "$IS_DEPTH0" "$LIVE_DIR" "$IS_EXTRA_ROOT" 2>&1); then',
    '  printf "GSKILLS_MINE_HOST_LIVE_CHANGED: host root changed since restore wrote this script (%s). Nothing was moved. Run \\"gskills mine restore %s %s\\" again.\\n" "$ROOT_ERR" "$HOST_KEY_ARG" "$SHORT_COMMIT" >&2',
    '  exit 1',
    'fi',
    'ARCH_CUR=$(run_helper digest "$ARCHIVE_DIR" || true)',
    'if [ "$ARCH_CUR" != "$EXPECTED_ARCHIVE_DIGEST" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: restored archive at %s changed or is missing. Nothing was moved. Run \\"gskills mine restore %s %s\\" again.\\n" "$ARCHIVE_DIR" "$HOST_KEY_ARG" "$SHORT_COMMIT" >&2',
    '  exit 1',
    'fi',
    'LIVE_KIND=$(run_helper exists "$LIVE_DIR")',
    'if [ "$WAS_ABSENT" = "1" ]; then',
    '  if [ "$LIVE_KIND" != "absent" ]; then',
    '    printf "GSKILLS_MINE_HOST_LIVE_CHANGED: target %s is no longer absent (found %s). Nothing was moved. Run \\"gskills mine restore %s %s\\" again.\\n" "$DISPLAY_LIVE_DIR" "$LIVE_KIND" "$HOST_KEY_ARG" "$SHORT_COMMIT" >&2',
    '    exit 1',
    '  fi',
    'else',
    '  if [ "$LIVE_KIND" != "dir" ]; then',
    '    printf "GSKILLS_MINE_HOST_LIVE_CHANGED: live folder %s is now %s. Nothing was moved. Run \\"gskills mine restore %s %s\\" again.\\n" "$DISPLAY_LIVE_DIR" "$LIVE_KIND" "$HOST_KEY_ARG" "$SHORT_COMMIT" >&2',
    '    exit 1',
    '  fi',
    '  LIVE_CUR=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" || true)',
    '  if [ "$LIVE_CUR" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '    printf "GSKILLS_MINE_HOST_LIVE_CHANGED: live folder %s changed since restore wrote this script. Nothing was moved. Run \\"gskills mine restore %s %s\\" again.\\n" "$DISPLAY_LIVE_DIR" "$HOST_KEY_ARG" "$SHORT_COMMIT" >&2',
    '    exit 1',
    '  fi',
    'fi',
    '',
    '# Preflight passed: arm rollback trap and begin recorded operation.',
    'ROLLBACK_ARMED=1',
    'COMPLETED_OK=0',
    'BACKUP_CREATED=0',
    'LIVE_TOUCHED=0',
    'STEP="preflight"',
    '',
    ...MAKE_LIVE_CLEARABLE_SH,
    'rollback_on_error() {',
    '  rc=$?',
    '  trap - EXIT INT TERM HUP',
    '  if [ "$COMPLETED_OK" -eq 1 ]; then',
    '    release_target_lock',
    '    exit 0',
    '  fi',
    '  if [ "$ROLLBACK_ARMED" -eq 0 ]; then',
    '    release_target_lock',
    '    exit "$rc"',
    '  fi',
    '  set +e',
    '  RB_MSG=""',
    '  RB_OK=0',
    '  if [ "$LIVE_TOUCHED" -eq 0 ]; then',
    '    # Never touch LIVE_DIR before this script has mutated it; clean only script staging/partial backup.',
    '    RB_MSG="live folder $DISPLAY_LIVE_DIR was not touched"',
    '    RB_OK=1',
    '  elif [ "$WAS_ABSENT" = "1" ]; then',
    '    LIVE_D=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)',
    '    LIVE_HD=$(run_helper digest "$LIVE_DIR" "$STAGED_SKILL_MD" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)',
    '    if [ "$(run_helper exists "$LIVE_DIR" 2>/dev/null || true)" = "absent" ]; then',
    '      run_helper cleanup-created-parents "$ROOT_PATH" "$OP_FILE" 2>/dev/null || true',
    '      RB_MSG="target $DISPLAY_LIVE_DIR remained absent"',
    '      RB_OK=1',
    '    elif [ ! -L "$LIVE_DIR" ] && { [ "$LIVE_D" = "$EXPECTED_INSTALLED_DIGEST" ] || [ "$LIVE_HD" = "$EXPECTED_INSTALLED_DIGEST" ]; }; then',
    '      rm -rf "$LIVE_DIR"',
    '      run_helper cleanup-created-parents "$ROOT_PATH" "$OP_FILE" 2>/dev/null || true',
    '      RB_MSG="removed staged copy so target $DISPLAY_LIVE_DIR stays absent"',
    '      [ "$(run_helper exists "$LIVE_DIR" 2>/dev/null || true)" = "absent" ] && RB_OK=1',
    '    else',
    '      RB_MSG="refused to remove unrecognized contents at $DISPLAY_LIVE_DIR"',
    '    fi',
    '  else',
    '    CUR_D=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)',
    '    if [ "$CUR_D" = "$EXPECTED_LIVE_DIGEST" ]; then',
    '      RB_MSG="original live folder at $DISPLAY_LIVE_DIR remained intact"',
    '      RB_OK=1',
    '    elif [ -d "$LIVE_DIR" ] && { [ -e "$LIVE_DIR/$PARKED_SKILL_MD" ] || [ -L "$LIVE_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ] && [ "$(run_helper digest "$LIVE_DIR" "$PARKED_SKILL_MD" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ]; then',
    '      mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      RB_MSG="restored original SKILL.md in $DISPLAY_LIVE_DIR"',
    '      [ "$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ] && RB_OK=1',
    '    else',
    '      PARK_OK=0; PARK_HIDDEN=0; BK_OK=0',
    '      if [ -d "$OLD_PARK_DIR" ]; then',
    '        if { [ -e "$OLD_PARK_DIR/$PARKED_SKILL_MD" ] || [ -L "$OLD_PARK_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$OLD_PARK_DIR/SKILL.md" ] && [ ! -L "$OLD_PARK_DIR/SKILL.md" ] && [ "$(run_helper digest "$OLD_PARK_DIR" "$PARKED_SKILL_MD" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ]; then',
    '          PARK_OK=1; PARK_HIDDEN=1',
    '        elif [ "$(run_helper digest "$OLD_PARK_DIR" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ]; then',
    '          PARK_OK=1',
    '        fi',
    '      fi',
    '      if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ] && [ "$(run_helper digest "$BACKUP_DIR" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ]; then',
    '        BK_OK=1',
    '      fi',
    '      ML_BK=""; ML_AR=""; ML_PK=""',
    '      if [ "$BK_OK" -eq 1 ]; then ML_BK="$BACKUP_DIR"; fi',
    '      if [ "$PARK_OK" -eq 1 ]; then ML_PK="$OLD_PARK_DIR"; fi',
    '      if [ "$(run_helper digest "$ARCHIVE_DIR" 2>/dev/null || true)" = "$EXPECTED_ARCHIVE_DIGEST" ]; then ML_AR="$ARCHIVE_DIR"; fi',
    '      if [ "$PARK_OK" -eq 0 ] && [ "$BK_OK" -eq 0 ]; then',
    '        RB_MSG="no verified rollback source found; left $DISPLAY_LIVE_DIR untouched"',
    '      elif ! make_live_clearable "$EXPECTED_INSTALLED_DIGEST" "$ML_BK" "$ML_AR" "$ML_PK"; then',
    '        RB_MSG="could not set aside unrecognized contents at $DISPLAY_LIVE_DIR; left it untouched"',
    '      elif [ "$IS_DEPTH0" = "1" ]; then',
    '        if [ "$PARK_OK" -eq 1 ]; then',
    '          if [ "$PARK_HIDDEN" -eq 1 ]; then',
    '            run_helper swap-in-place "$LIVE_DIR" "" "$OLD_PARK_DIR" "" "$PARKED_SKILL_MD" "$LIVE_EXCLUDE_TOP"',
    '          else',
    '            run_helper swap-in-place "$LIVE_DIR" "" "$OLD_PARK_DIR" "" "SKILL.md" "$LIVE_EXCLUDE_TOP"',
    '          fi',
    '          RB_MSG="rolled back original folder in place from $OLD_PARK_DIR to $DISPLAY_LIVE_DIR"',
    '        else',
    '          run_helper copy-in-place "$LIVE_DIR" "$BACKUP_DIR" "SKILL.md" "$LIVE_EXCLUDE_TOP"',
    '          RB_MSG="rolled back original folder in place from backup $BACKUP_DIR to $DISPLAY_LIVE_DIR"',
    '        fi',
    '        [ "$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ] && RB_OK=1',
    '      else',
    '        if [ ! -L "$LIVE_DIR" ] && [ -e "$LIVE_DIR" ]; then',
    '          rm -rf "$LIVE_DIR"',
    '        fi',
    '        if [ "$PARK_OK" -eq 1 ]; then',
    '          if [ "$PARK_HIDDEN" -eq 1 ]; then',
    '            mv "$OLD_PARK_DIR" "$LIVE_DIR" && mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '          else',
    '            mv "$OLD_PARK_DIR" "$LIVE_DIR"',
    '          fi',
    '          RB_MSG="rolled back original folder from $OLD_PARK_DIR to $DISPLAY_LIVE_DIR"',
    '        elif cp -pPR "$BACKUP_DIR" "$LIVE_DIR"; then',
    '          RB_MSG="rolled back original folder from backup $BACKUP_DIR to $DISPLAY_LIVE_DIR"',
    '        else',
    '          RB_MSG="automatic rollback failed; verified backup stays at $BACKUP_DIR"',
    '        fi',
    '        [ "$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ] && RB_OK=1',
    '      fi',
    '    fi',
    '  fi',
    '  if [ -e "$STAGE_DIR" ] || [ -L "$STAGE_DIR" ]; then',
    '    rm -rf "$STAGE_DIR"',
    '  fi',
    '  if [ "$RB_OK" -eq 1 ] && [ -n "$OLD_PARK_DIR" ] && { [ -e "$OLD_PARK_DIR" ] || [ -L "$OLD_PARK_DIR" ]; }; then',
    '    if ! remove_old_park_checked 2>/dev/null; then',
    '      RB_OK=0; RB_MSG="$RB_MSG; kept unverified parked copy at $OLD_PARK_DIR"',
    '    fi',
    '  fi',
    '  cleanup_op_temp',
    '  if [ "$WAS_ABSENT" != "1" ] && [ "$BACKUP_CREATED" = "1" ] && [ "$STEP" = "backing_up" ] && [ -n "$BACKUP_DIR" ] && [ -e "$BACKUP_DIR" ]; then',
    '    rm -rf "$BACKUP_DIR"',
    '  fi',
    '  if [ "$RB_OK" -eq 1 ]; then',
    '    run_helper update-op-kv "$OP_FILE" status rolled_back phase rolled_back last_error "step=$STEP rc=$rc" 2>/dev/null || true',
    '  else',
    '    run_helper update-op-kv "$OP_FILE" status in_progress phase "$STEP" last_error "rollback-incomplete step=$STEP rc=$rc" 2>/dev/null || true',
    '  fi',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: put-back for %s failed at step %s (exit %s); %s.\\n" "$HOST_KEY" "$STEP" "$rc" "$RB_MSG$RB_NOTE" >&2',
    '  release_target_lock',
    '  exit 1',
    '}',
    'trap rollback_on_error EXIT INT TERM HUP',
    '',
    'run_helper update-op-kv "$OP_FILE" status in_progress phase preflight',
    '',
    '# Step 2: stage restored version + carried-over dependency folders beside root and verify.',
    'STEP="staging"',
    'run_helper update-op-kv "$OP_FILE" phase staging',
    'if [ "$WAS_ABSENT" = "1" ]; then',
    '  stage_from_archive ""',
    'else',
    '  stage_from_archive "$LIVE_DIR"',
    'fi',
    'run_helper update-op-kv "$OP_FILE" phase staged',
    '',
    '# Step 3: copy and verify full backup of live folder (works across filesystems) BEFORE touching live.',
    'STEP="backing_up"',
    'if [ "$WAS_ABSENT" != "1" ]; then',
    '  run_helper update-op-kv "$OP_FILE" phase backing_up',
    '  backup_live_dir "$LIVE_DIR"',
    '  run_helper update-op-kv "$OP_FILE" phase backed_up',
    'fi',
    '',
    '# Step 4: atomic swap maintaining the single-SKILL.md invariant under the root at every step.',
    'STEP="swapping"',
    'run_helper update-op-kv "$OP_FILE" phase swapping',
    'LIVE_TOUCHED=1',
    'if [ "$IS_DEPTH0" = "1" ]; then',
    '  SRC_SK="SKILL.md"',
    '  [ "$STAGE_INSIDE_ROOT" = "1" ] && SRC_SK="$STAGED_SKILL_MD"',
    '  PARK_SK="SKILL.md"',
    '  [ "$STAGE_INSIDE_ROOT" = "1" ] && PARK_SK="$PARKED_SKILL_MD"',
    '  run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '  run_helper swap-in-place "$LIVE_DIR" "$OLD_PARK_DIR" "$STAGE_DIR" "$PARK_SK" "$SRC_SK" "$LIVE_EXCLUDE_TOP"',
    'else',
    '  if [ "$WAS_ABSENT" != "1" ]; then',
    '    run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '    if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/SKILL.md" ] || [ -L "$LIVE_DIR/SKILL.md" ]; }; then',
    '      mv "$LIVE_DIR/SKILL.md" "$LIVE_DIR/$PARKED_SKILL_MD"',
    '    fi',
    '    mv "$LIVE_DIR" "$OLD_PARK_DIR"',
    '  else',
    '    run_helper ensure-parents "$ROOT_PATH" "$LIVE_DIR" "$OP_FILE"',
    '  fi',
    '  mv "$STAGE_DIR" "$LIVE_DIR"',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/$STAGED_SKILL_MD" ] || [ -L "$LIVE_DIR/$STAGED_SKILL_MD" ]; }; then',
    '    mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '  fi',
    'fi',
    'STEP="swapped"',
    'run_helper update-op-kv "$OP_FILE" phase swapped',
    '',
    '# Step 5: verify live folder digest and root identity.',
    'STEP="verifying"',
    'LIVE_FINAL=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP")',
    'if [ "$LIVE_FINAL" != "$EXPECTED_INSTALLED_DIGEST" ]; then',
    '  printf "Post-swap live digest mismatch (%s != %s).\\n" "$LIVE_FINAL" "$EXPECTED_INSTALLED_DIGEST" >&2',
    '  exit 1',
    'fi',
    'run_helper check-root "$ROOT_PATH" "$ROOT_REAL" "$ROOT_DEV" "$ROOT_INO" "$IS_DEPTH0" "$LIVE_DIR" "$IS_EXTRA_ROOT"',
    'run_helper update-op-kv "$OP_FILE" phase verified',
    '',
    '# Step 6: verify and remove temporary parked copy and finalize private record.',
    'STEP="finalizing"',
    'if ! verify_and_remove_old_park; then',
    '  ROLLBACK_ARMED=0',
    '  run_helper update-op-kv "$OP_FILE" status in_progress phase park_conflict last_error "parked copy modified or backup unverified; retained at $OLD_PARK_DIR"',
    '  exit 1',
    'fi',
    'cleanup_op_temp',
    'NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    'run_helper update-op-kv "$OP_FILE" status completed phase completed installed_digest "$EXPECTED_INSTALLED_DIGEST" completed_at "$NOW_ISO" last_error __NULL__',
    'COMPLETED_OK=1',
    'print_done_summary',
    'exit 0',
    '',
  ].join('\n');
}

function buildUndoScript(op, { runtimeBin, homeDir = null, gskillsHome = null }) {
  const displacedBaseDir = path.dirname(op.archive_dir);
  const displacedPrefix = path.basename(op.archive_dir).replace(/-[0-9a-f]{12}$/, '') + '-undone-' + op.op_id.slice(0, 6);
  const undoStageDir = path.join(op.op_temp_dir, '.gskills-undo-stage-' + op.op_id);
  const undoParkDir = path.join(op.op_temp_dir, '.gskills-undo-old-' + op.op_id);
  const safeKey = safeHostKey(op.host_key);
  const displayLive = redactFsPathForDisplay(op.live_path, op.host_key, op.root_path, { homeDir, gskillsHome });
  const isExtraRoot = op.root_kind === 'extra' || /^extra-/.test(String(op.root_label ?? ''));
  const digestVer = op.digest_version === 2 ? '2' : '1';

  return [
    '#!/bin/sh',
    '# gskills OpenClaw host skill checked undo script (Decision 2L)',
    '# Compares live folder with exact installed copy; refuses if edited since; idempotent on 2nd run.',
    'set -eu',
    '',
    'PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}:/usr/bin:/bin"',
    'export PATH',
    'GSKILLS_DIGEST_VERSION=' + shellQuote(digestVer),
    'export GSKILLS_DIGEST_VERSION',
    '',
    'RUNTIME=' + shellQuote(runtimeBin),
    'if [ ! -x "$RUNTIME" ]; then',
    '  RUNTIME=$(command -v bun || command -v node || true)',
    'fi',
    'if [ -z "$RUNTIME" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: bun or node is required to verify digests.\\n" >&2',
    '  exit 1',
    'fi',
    '',
    'OP_ID=' + shellQuote(op.op_id),
    'OP_FILE=' + shellQuote(op.op_file),
    'LOCK_PATH=' + shellQuote(op.lock_path),
    'OP_TEMP_DIR=' + shellQuote(op.op_temp_dir),
    'LIVE_EXCLUDE_TOP=' + shellQuote((op.is_depth0 && op.stage_inside_root) ? path.basename(op.op_temp_dir) : ''),
    'HOST_KEY=' + shellQuote(safeKey),
    'DISPLAY_LIVE_DIR=' + shellQuote(displayLive),
    'ROOT_PATH=' + shellQuote(op.root_path),
    'ROOT_REAL=' + shellQuote(op.root_real),
    'ROOT_DEV=' + shellQuote(String(op.root_dev)),
    'ROOT_INO=' + shellQuote(String(op.root_ino)),
    'IS_EXTRA_ROOT=' + (isExtraRoot ? '1' : '0'),
    'IS_DEPTH0=' + (op.is_depth0 ? '1' : '0'),
    'LIVE_DIR=' + shellQuote(op.live_path),
    'WAS_ABSENT=' + (op.was_absent ? '1' : '0'),
    'EXPECTED_LIVE_DIGEST=' + shellQuote(op.expected_live_digest ?? ''),
    'EXPECTED_INSTALLED_DIGEST=' + shellQuote(op.expected_installed_digest ?? ''),
    'EXPECTED_OP_BINDING=' + shellQuote(buildOpBindingJson(op, { undo_stage: undoStageDir, undo_park: undoParkDir })),
    'BACKUP_DIR=' + shellQuote(op.backup_dir ?? ''),
    'DISPLACED_BASE=' + shellQuote(displacedBaseDir),
    'DISPLACED_PREFIX=' + shellQuote(displacedPrefix),
    'CONFLICT_BASE=' + shellQuote(displacedBaseDir),
    'CONFLICT_PREFIX=' + shellQuote(conflictPrefix(op)),
    'UNDO_STAGE=' + shellQuote(undoStageDir),
    'UNDO_PARK=' + shellQuote(undoParkDir),
    'STAGE_INSIDE_ROOT=' + (op.stage_inside_root ? '1' : '0'),
    'STAGED_SKILL_MD=' + shellQuote(STAGED_SKILL_MD),
    'PARKED_SKILL_MD=' + shellQuote(PARKED_SKILL_MD),
    '',
    'run_helper() {',
    '  case "${RUNTIME##*/}" in',
    '    node*) "$RUNTIME" -e ' + shellQuote(SCRIPT_HELPER_JS) + ' "$@" ;;',
    '    *) "$RUNTIME" ' + BUN_SAFE_FLAGS.map(shellQuote).join(' ') + ' -e ' + shellQuote(SCRIPT_HELPER_JS) + ' "$@" ;;',
    '  esac',
    '}',
    '',
    'LOCK_HELD=0',
    'release_target_lock() {',
    '  if [ "$LOCK_HELD" -eq 1 ]; then',
    '    run_helper release-lock "$LOCK_PATH" "$$" 2>/dev/null || true',
    '    LOCK_HELD=0',
    '  fi',
    '}',
    '',
    'cleanup_op_temp() {',
    '  if [ -n "$OP_TEMP_DIR" ] && [ -d "$OP_TEMP_DIR" ] && [ ! -L "$OP_TEMP_DIR" ]; then',
    '    rmdir "$OP_TEMP_DIR" 2>/dev/null || true',
    '  fi',
    '}',
    '',
    'verify_and_remove_undo_park() {',
    '  [ -z "$UNDO_PARK" ] && return 0',
    '  UP_KIND=$(run_helper exists "$UNDO_PARK" 2>/dev/null || true)',
    '  [ "$UP_KIND" = "absent" ] && return 0',
    '  if [ "$UP_KIND" != "dir" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked undo path %s is %s (expected directory); left it untouched instead of deleting it.\\n" "$UNDO_PARK" "$UP_KIND" >&2',
    '    return 1',
    '  fi',
    '  if [ -n "${DISPLACED_DIR:-}" ]; then',
    '    DISP_CHK=$(run_helper digest "$DISPLACED_DIR" 2>/dev/null || true)',
    '    if [ "$DISP_CHK" != "$INSTALLED_DIGEST" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: displaced copy at %s does not match installed digest; kept parked copy at %s.\\n" "$DISPLACED_DIR" "$UNDO_PARK" >&2',
    '      return 1',
    '    fi',
    '  fi',
    '  UP_D=""',
    '  if { [ -e "$UNDO_PARK/$PARKED_SKILL_MD" ] || [ -L "$UNDO_PARK/$PARKED_SKILL_MD" ]; } && [ ! -e "$UNDO_PARK/SKILL.md" ] && [ ! -L "$UNDO_PARK/SKILL.md" ]; then',
    '    UP_D=$(run_helper digest "$UNDO_PARK" "$PARKED_SKILL_MD" 2>/dev/null || true)',
    '  else',
    '    UP_D=$(run_helper digest "$UNDO_PARK" 2>/dev/null || true)',
    '  fi',
    '  if [ "$UP_D" != "$INSTALLED_DIGEST" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked undo copy at %s does not match installed digest; kept it intact instead of deleting it.\\n" "$UNDO_PARK" >&2',
    '    return 1',
    '  fi',
    '  if ! rm -rf "$UNDO_PARK" || [ -e "$UNDO_PARK" ] || [ -L "$UNDO_PARK" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: could not remove parked undo copy at %s; left operation unresolved.\\n" "$UNDO_PARK" >&2',
    '    return 1',
    '  fi',
    '  return 0',
    '}',
    '',
    '# Removes the parked installed copy only when it is verified, or when what is left of it is part of the verified displaced copy.',
    'remove_undo_park_checked() {',
    '  if [ -z "$UNDO_PARK" ]; then return 0; fi',
    '  if [ ! -e "$UNDO_PARK" ] && [ ! -L "$UNDO_PARK" ]; then return 0; fi',
    '  if verify_and_remove_undo_park 2>/dev/null; then return 0; fi',
    '  SUB_HID=""',
    '  { [ -e "$UNDO_PARK/$PARKED_SKILL_MD" ] || [ -L "$UNDO_PARK/$PARKED_SKILL_MD" ]; } && [ ! -e "$UNDO_PARK/SKILL.md" ] && [ ! -L "$UNDO_PARK/SKILL.md" ] && SUB_HID="$PARKED_SKILL_MD"',
    '  if [ -n "${DISPLACED_DIR:-}" ] && [ "$(run_helper digest "$DISPLACED_DIR" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ] && run_helper is-subset "$UNDO_PARK" "$DISPLACED_DIR" "$SUB_HID" 2>/dev/null; then',
    '    if ! rm -rf "$UNDO_PARK" || [ -e "$UNDO_PARK" ] || [ -L "$UNDO_PARK" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: could not remove parked undo copy at %s; left operation unresolved.\\n" "$UNDO_PARK" >&2',
    '      return 1',
    '    fi',
    '    return 0',
    '  fi',
    '  return 1',
    '}',
    '',
    '# Stages the original backup copy respecting the single-SKILL.md invariant.',
    'stage_original_from_backup() {',
    '  run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '  rm -rf "$UNDO_STAGE"',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ]; then',
    '    mkdir -p "$UNDO_STAGE"',
    '    run_helper list-top "$BACKUP_DIR" | while IFS= read -r entry; do',
    '      [ -n "$entry" ] || continue',
    '      if [ "$entry" = "SKILL.md" ]; then',
    '        cp -pPR "$BACKUP_DIR/SKILL.md" "$UNDO_STAGE/$STAGED_SKILL_MD" || exit 1',
    '      else',
    '        cp -pPR "$BACKUP_DIR/$entry" "$UNDO_STAGE/$entry" || exit 1',
    '      fi',
    '    done',
    '    run_helper copy-dir-mode "$BACKUP_DIR" "$UNDO_STAGE"',
    '    if { [ -e "$UNDO_STAGE/$STAGED_SKILL_MD" ] || [ -L "$UNDO_STAGE/$STAGED_SKILL_MD" ]; }; then US_D=$(run_helper digest "$UNDO_STAGE" "$STAGED_SKILL_MD"); else US_D=$(run_helper digest "$UNDO_STAGE"); fi',
    '  else',
    '    cp -pPR "$BACKUP_DIR" "$UNDO_STAGE"',
    '    run_helper copy-dir-mode "$BACKUP_DIR" "$UNDO_STAGE"',
    '    US_D=$(run_helper digest "$UNDO_STAGE")',
    '  fi',
    '  if [ "$US_D" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '    printf "Staged undo backup digest mismatch.\\n" >&2',
    '    exit 1',
    '  fi',
    '}',
    '',
    ...MAKE_LIVE_CLEARABLE_SH,
    'if ! LOCK_ERR=$(run_helper acquire-lock "$LOCK_PATH" "$$" "$OP_ID" 2>&1); then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: %s\\n" "$LOCK_ERR" >&2',
    '  exit 1',
    'fi',
    'LOCK_HELD=1',
    'trap release_target_lock EXIT',
    '# A signal must end the script: never keep working after the lock is released.',
    'trap \'release_target_lock; trap - EXIT; exit 130\' INT',
    'trap \'release_target_lock; trap - EXIT; exit 143\' TERM',
    'trap \'release_target_lock; trap - EXIT; exit 129\' HUP',
    '',
    'if [ ! -f "$OP_FILE" ] || [ -L "$OP_FILE" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: operation record missing or invalid at %s\\n" "$OP_FILE" >&2',
    '  exit 1',
    'fi',
    'if ! BIND_ERR=$(run_helper verify-op-binding "$OP_FILE" "$EXPECTED_OP_BINDING" 2>&1); then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: operation record does not match this undo script (%s); nothing was moved.\\n" "$BIND_ERR" >&2',
    '  exit 1',
    'fi',
    '',
    'CUR_STATUS=$(run_helper read-op-field "$OP_FILE" status)',
    'if [ "$CUR_STATUS" = "undone" ]; then',
    '  printf "Restore for %s was already undone. Nothing was changed.\\n" "$HOST_KEY"',
    '  exit 0',
    'fi',
    'if [ "$CUR_STATUS" != "completed" ] && [ "$CUR_STATUS" != "undo_in_progress" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: cannot undo %s because put-back status is %s (not completed). Nothing was moved.\\n" "$HOST_KEY" "$CUR_STATUS" >&2',
    '  exit 1',
    'fi',
    '',
    'INSTALLED_DIGEST=$(run_helper read-op-field "$OP_FILE" installed_digest)',
    'if [ -z "$INSTALLED_DIGEST" ] || [ "$INSTALLED_DIGEST" != "$EXPECTED_INSTALLED_DIGEST" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: recorded installed digest missing or mismatched for %s. Nothing was moved.\\n" "$HOST_KEY" >&2',
    '  exit 1',
    'fi',
    '',
    '# Verify root identity first.',
    'if ! ROOT_ERR=$(run_helper check-root "$ROOT_PATH" "$ROOT_REAL" "$ROOT_DEV" "$ROOT_INO" "$IS_DEPTH0" "$LIVE_DIR" "$IS_EXTRA_ROOT" 2>&1); then',
    '  printf "GSKILLS_MINE_HOST_LIVE_CHANGED: host root changed since put-back (%s). Nothing was moved.\\n" "$ROOT_ERR" >&2',
    '  exit 1',
    'fi',
    'LIVE_KIND=$(run_helper exists "$LIVE_DIR")',
    '',
    '# Case 1: Undoing a restored deleted skill journals undo_in_progress, atomically parks live dir, and finishes idempotently on retry.',
    'if [ "$WAS_ABSENT" = "1" ]; then',
    '  if [ "$CUR_STATUS" = "undo_in_progress" ] && [ "$LIVE_KIND" = "absent" ]; then',
    '    CUR_PHASE=$(run_helper read-op-field "$OP_FILE" phase)',
    '    UP_KIND=$(run_helper exists "$UNDO_PARK")',
    '    if [ "$UP_KIND" != "absent" ]; then',
    '      if [ "$UP_KIND" != "dir" ]; then',
    '        printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked deleted-skill undo path %s is %s; refusing to remove.\\n" "$UNDO_PARK" "$UP_KIND" >&2',
    '        exit 1',
    '      fi',
    '      UP_D=""',
    '      if { [ -e "$UNDO_PARK/$PARKED_SKILL_MD" ] || [ -L "$UNDO_PARK/$PARKED_SKILL_MD" ]; } && [ ! -e "$UNDO_PARK/SKILL.md" ] && [ ! -L "$UNDO_PARK/SKILL.md" ]; then',
    '        UP_D=$(run_helper digest "$UNDO_PARK" "$PARKED_SKILL_MD" 2>/dev/null || true)',
    '      else',
    '        UP_D=$(run_helper digest "$UNDO_PARK" 2>/dev/null || true)',
    '      fi',
    '      if [ "$CUR_PHASE" = "undo_removing_park" ]; then',
    '        # An interrupted cleanup may already have removed part of the park: only leftovers of the verified copy may be deleted.',
    '        if [ "$UP_D" != "$INSTALLED_DIGEST" ] && ! run_helper park-in-manifest "$OP_FILE" "$UNDO_PARK" 2>/dev/null; then',
    '          printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked deleted-skill copy at %s holds files that were not part of the installed copy; kept it intact. Move it elsewhere, then run this script again.\\n" "$UNDO_PARK" >&2',
    '          exit 1',
    '        fi',
    '      else',
    '        if [ "$UP_D" != "$INSTALLED_DIGEST" ]; then',
    '          printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked deleted-skill copy at %s does not match installed digest; kept it intact.\\n" "$UNDO_PARK" >&2',
    '          exit 1',
    '        fi',
    '        run_helper mark-park-verified "$OP_FILE" "$UNDO_PARK"',
    '      fi',
    '      if ! rm -rf "$UNDO_PARK" || [ -e "$UNDO_PARK" ] || [ -L "$UNDO_PARK" ]; then',
    '        printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: could not remove parked deleted-skill copy at %s; left operation unresolved.\\n" "$UNDO_PARK" >&2',
    '        exit 1',
    '      fi',
    '    fi',
    '    cleanup_op_temp',
    '    run_helper cleanup-created-parents "$ROOT_PATH" "$OP_FILE"',
    '    NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    '    run_helper update-op-kv "$OP_FILE" status undone phase undone undone_at "$NOW_ISO" last_error __NULL__ undo_park_manifest __NULL__',
    '    printf "Undid deleted-skill restore for %s: removed unchanged copy at %s.\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR"',
    '    exit 0',
    '  fi',
    '  if [ "$LIVE_KIND" != "dir" ]; then',
    '    printf "GSKILLS_MINE_HOST_LIVE_CHANGED: live folder %s is now %s (expected installed directory). Nothing was moved.\\n" "$DISPLAY_LIVE_DIR" "$LIVE_KIND" >&2',
    '    exit 1',
    '  fi',
    '  LIVE_CUR=""',
    '  if [ "$CUR_STATUS" = "undo_in_progress" ] && [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/$PARKED_SKILL_MD" ] || [ -L "$LIVE_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ]; then',
    '    LIVE_CUR=$(run_helper digest "$LIVE_DIR" "$PARKED_SKILL_MD" || true)',
    '  else',
    '    LIVE_CUR=$(run_helper digest "$LIVE_DIR" || true)',
    '  fi',
    '  if [ "$LIVE_CUR" != "$INSTALLED_DIGEST" ]; then',
    '    printf "GSKILLS_MINE_HOST_LIVE_CHANGED: live folder %s was edited after put-back installed it. Refusing undo; nothing was moved.\\n" "$DISPLAY_LIVE_DIR" >&2',
    '    exit 1',
    '  fi',
    '  if [ -e "$UNDO_PARK" ] || [ -L "$UNDO_PARK" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: unexpected path already exists at %s; nothing was moved.\\n" "$UNDO_PARK" >&2',
    '    exit 1',
    '  fi',
    '  run_helper update-op-kv "$OP_FILE" status undo_in_progress phase undo_parking undo_park "$UNDO_PARK"',
    '  run_helper ensure-op-temp "$OP_TEMP_DIR"',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/SKILL.md" ] || [ -L "$LIVE_DIR/SKILL.md" ]; }; then',
    '    mv "$LIVE_DIR/SKILL.md" "$LIVE_DIR/$PARKED_SKILL_MD"',
    '  fi',
    '  mv "$LIVE_DIR" "$UNDO_PARK"',
    '  UP_D=""',
    '  if { [ -e "$UNDO_PARK/$PARKED_SKILL_MD" ] || [ -L "$UNDO_PARK/$PARKED_SKILL_MD" ]; } && [ ! -e "$UNDO_PARK/SKILL.md" ] && [ ! -L "$UNDO_PARK/SKILL.md" ]; then',
    '    UP_D=$(run_helper digest "$UNDO_PARK" "$PARKED_SKILL_MD" 2>/dev/null || true)',
    '  else',
    '    UP_D=$(run_helper digest "$UNDO_PARK" 2>/dev/null || true)',
    '  fi',
    '  if [ "$UP_D" != "$INSTALLED_DIGEST" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked deleted-skill copy at %s failed verification; kept it intact.\\n" "$UNDO_PARK" >&2',
    '    exit 1',
    '  fi',
    '  run_helper mark-park-verified "$OP_FILE" "$UNDO_PARK"',
    '  rm -rf "$UNDO_PARK"',
    '  if [ -e "$UNDO_PARK" ] || [ -L "$UNDO_PARK" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: could not remove parked deleted-skill copy at %s; left operation unresolved.\\n" "$UNDO_PARK" >&2',
    '    exit 1',
    '  fi',
    '  cleanup_op_temp',
    '  run_helper cleanup-created-parents "$ROOT_PATH" "$OP_FILE"',
    '  NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    '  run_helper update-op-kv "$OP_FILE" status undone phase undone undone_at "$NOW_ISO" last_error __NULL__ undo_park_manifest __NULL__',
    '  printf "Undid deleted-skill restore for %s: removed unchanged copy at %s.\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR"',
    '  exit 0',
    'fi',
    '',
    '# Bounded retry of an interrupted undo of a replaced skill: finish it from verified copies, or refuse without moving anything.',
    'REUSE_DISPLACED=0',
    'DISPLACED_DIR=""',
    'if [ "$CUR_STATUS" = "undo_in_progress" ]; then',
    '  UINSP=$(run_helper undo-inspect "$OP_FILE")',
    '  U_ACTION=$(run_helper json-field "$UINSP" action)',
    '  DISPLACED_DIR=$(run_helper read-op-field "$OP_FILE" displaced_dir)',
    '  if [ "$U_ACTION" = "park_conflict" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: previous folder is back at %s, but the parked copy at %s holds unexpected contents; kept it intact. Move it elsewhere, then run this script again.\\n" "$DISPLAY_LIVE_DIR" "$UNDO_PARK" >&2',
    '    exit 1',
    '  fi',
    '  if [ -z "$U_ACTION" ] || [ "$U_ACTION" = "unknown" ]; then',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: interrupted undo for %s cannot be finished automatically (live=%s stage=%s park=%s backup=%s displaced=%s). Nothing was moved. Run \\"gskills mine host recover\\".\\n" "$HOST_KEY" "$(run_helper json-field "$UINSP" live)" "$(run_helper json-field "$UINSP" stage)" "$(run_helper json-field "$UINSP" park)" "$(run_helper json-field "$UINSP" backup)" "$(run_helper json-field "$UINSP" displaced)" >&2',
    '    exit 1',
    '  fi',
    '  if [ "$U_ACTION" = "restart" ]; then',
    '    # The installed copy is still whole at the live path: clear leftovers, reset the record, and run the undo from the start.',
    '    if { [ -e "$LIVE_DIR/$PARKED_SKILL_MD" ] || [ -L "$LIVE_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ]; then',
    '      mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '    fi',
    '    if ! remove_undo_park_checked; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: parked copy at %s holds unexpected contents; kept it intact. Move it elsewhere, then run this script again.\\n" "$UNDO_PARK" >&2',
    '      exit 1',
    '    fi',
    '    if [ -e "$UNDO_STAGE" ] || [ -L "$UNDO_STAGE" ]; then rm -rf "$UNDO_STAGE"; fi',
    '    cleanup_op_temp',
    '    if [ "$(run_helper json-field "$UINSP" displaced)" = "matches_old" ]; then',
    '      REUSE_DISPLACED=1',
    '      run_helper update-op-kv "$OP_FILE" status completed phase completed last_error "interrupted undo reset before retry"',
    '    else',
    '      if [ -n "$DISPLACED_DIR" ]; then',
    '        run_helper cleanup-partial-displaced "$DISPLACED_BASE" "$DISPLACED_PREFIX" "$DISPLACED_DIR" "$LIVE_DIR" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true',
    '        DISPLACED_DIR=""',
    '      fi',
    '      run_helper update-op-kv "$OP_FILE" status completed phase completed displaced_dir __NULL__ last_error "interrupted undo reset before retry"',
    '    fi',
    '  else',
    '    case "$U_ACTION" in',
    '      unhide)',
    '        if [ -e "$LIVE_DIR/$STAGED_SKILL_MD" ] || [ -L "$LIVE_DIR/$STAGED_SKILL_MD" ]; then',
    '          mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '        else',
    '          mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '        fi',
    '        ;;',
    '      place_stage|restage)',
    '        if [ "$U_ACTION" = "restage" ]; then stage_original_from_backup; fi',
    '        if [ "$IS_DEPTH0" = "1" ]; then',
    '          SRC_SK="SKILL.md"',
    '          { [ -e "$UNDO_STAGE/$STAGED_SKILL_MD" ] || [ -L "$UNDO_STAGE/$STAGED_SKILL_MD" ]; } && SRC_SK="$STAGED_SKILL_MD"',
    '          run_helper swap-in-place-checked "$OP_FILE" "$LIVE_DIR" "$UNDO_STAGE" "$SRC_SK" "$LIVE_EXCLUDE_TOP" empty 1',
    '        else',
    '          mv "$UNDO_STAGE" "$LIVE_DIR"',
    '          if { [ -e "$LIVE_DIR/$STAGED_SKILL_MD" ] || [ -L "$LIVE_DIR/$STAGED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ]; then',
    '            mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '          fi',
    '        fi',
    '        ;;',
    '      copy_from_backup)',
    '        run_helper copy-in-place-checked "$OP_FILE" "$LIVE_DIR" "$BACKUP_DIR" "SKILL.md" "$LIVE_EXCLUDE_TOP" known 1',
    '        ;;',
    '    esac',
    '    AFTER_D=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" || true)',
    '    if [ "$AFTER_D" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: retried undo for %s could not verify the previous folder at %s. Run \\"gskills mine host recover\\".\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR" >&2',
    '      exit 1',
    '    fi',
    '    if ! remove_undo_park_checked; then',
    '      run_helper update-op-kv "$OP_FILE" status undo_in_progress phase undo_park_conflict last_error "parked undo copy unverified during retry; retained at $UNDO_PARK"',
    '      printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: previous folder is back at %s, but the parked copy at %s holds unexpected contents; kept it intact. Move it elsewhere, then run this script again.\\n" "$DISPLAY_LIVE_DIR" "$UNDO_PARK" >&2',
    '      exit 1',
    '    fi',
    '    if [ -e "$UNDO_STAGE" ] || [ -L "$UNDO_STAGE" ]; then rm -rf "$UNDO_STAGE"; fi',
    '    cleanup_op_temp',
    '    NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    '    run_helper update-op-kv "$OP_FILE" status undone phase undone undone_at "$NOW_ISO" last_error __NULL__',
    '    printf "Undid restore for %s: previous live folder restored at %s.\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR"',
    '    if [ -n "$DISPLACED_DIR" ]; then printf "Displaced installed copy kept at: %s\\n" "$DISPLACED_DIR"; fi',
    '    exit 0',
    '  fi',
    'fi',
    '',
    '# Case 2: Verify live folder still matches exact installed copy before touching anything.',
    'if [ "$LIVE_KIND" != "dir" ]; then',
    '  printf "GSKILLS_MINE_HOST_LIVE_CHANGED: live folder %s is now %s (expected installed directory). Nothing was moved.\\n" "$DISPLAY_LIVE_DIR" "$LIVE_KIND" >&2',
    '  exit 1',
    'fi',
    'LIVE_CUR=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" || true)',
    'if [ "$LIVE_CUR" != "$INSTALLED_DIGEST" ]; then',
    '  printf "GSKILLS_MINE_HOST_LIVE_CHANGED: live folder %s was edited after put-back installed it. Refusing undo; nothing was moved.\\n" "$DISPLAY_LIVE_DIR" >&2',
    '  exit 1',
    'fi',
    '',
    '# Case 2: Undoing replacement of a prior live folder.',
    'if [ -z "$BACKUP_DIR" ] || [ "$(run_helper exists "$BACKUP_DIR")" != "dir" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: saved replaced backup %s is missing. Nothing was moved.\\n" "$BACKUP_DIR" >&2',
    '  exit 1',
    'fi',
    'BK_CUR=$(run_helper digest "$BACKUP_DIR" || true)',
    'if [ "$BK_CUR" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '  printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: saved replaced backup %s no longer matches recorded digest. Nothing was moved.\\n" "$BACKUP_DIR" >&2',
    '  exit 1',
    'fi',
    '',
    'if [ "$REUSE_DISPLACED" != "1" ]; then',
    '  DISPLACED_DIR=$(run_helper fresh-dir "$DISPLACED_BASE" "$DISPLACED_PREFIX")',
    'fi',
    'UNDO_OK=0',
    'UNDO_ARMED=1',
    'UNDO_LIVE_TOUCHED=0',
    'UNDO_STEP="init"',
    '',
    'undo_rollback() {',
    '  rc=$?',
    '  trap - EXIT INT TERM HUP',
    '  if [ "$UNDO_OK" -eq 1 ]; then release_target_lock; exit 0; fi',
    '  if [ "$UNDO_ARMED" -eq 0 ]; then release_target_lock; exit "$rc"; fi',
    '  set +e',
    '  UNDO_RB_OK=0',
    '  if [ "$UNDO_LIVE_TOUCHED" -eq 0 ]; then',
    '    UNDO_RB_OK=1',
    '  else',
    '    CUR_D=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)',
    '    if [ "$CUR_D" = "$INSTALLED_DIGEST" ]; then',
    '      UNDO_RB_OK=1',
    '    elif [ -d "$LIVE_DIR" ] && { [ -e "$LIVE_DIR/$PARKED_SKILL_MD" ] || [ -L "$LIVE_DIR/$PARKED_SKILL_MD" ]; } && [ ! -e "$LIVE_DIR/SKILL.md" ] && [ ! -L "$LIVE_DIR/SKILL.md" ] && [ "$(run_helper digest "$LIVE_DIR" "$PARKED_SKILL_MD" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ]; then',
    '      mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '      [ "$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ] && UNDO_RB_OK=1',
    '    else',
    '      UP_HIDDEN=0; UP_OK=0; DISP_OK=0',
    '      if [ -d "$UNDO_PARK" ]; then',
    '        if { [ -e "$UNDO_PARK/$PARKED_SKILL_MD" ] || [ -L "$UNDO_PARK/$PARKED_SKILL_MD" ]; } && [ ! -e "$UNDO_PARK/SKILL.md" ] && [ ! -L "$UNDO_PARK/SKILL.md" ] && [ "$(run_helper digest "$UNDO_PARK" "$PARKED_SKILL_MD" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ]; then',
    '          UP_OK=1; UP_HIDDEN=1',
    '        elif [ "$(run_helper digest "$UNDO_PARK" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ]; then',
    '          UP_OK=1',
    '        fi',
    '      fi',
    '      if [ -n "$DISPLACED_DIR" ] && [ -d "$DISPLACED_DIR" ] && [ "$(run_helper digest "$DISPLACED_DIR" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ]; then',
    '        DISP_OK=1',
    '      fi',
    '      ML_BK=""; ML_DISP=""; ML_PK=""',
    '      if [ -n "$BACKUP_DIR" ] && [ "$(run_helper digest "$BACKUP_DIR" 2>/dev/null || true)" = "$EXPECTED_LIVE_DIGEST" ]; then ML_BK="$BACKUP_DIR"; fi',
    '      if [ "$DISP_OK" -eq 1 ]; then ML_DISP="$DISPLACED_DIR"; fi',
    '      if [ "$UP_OK" -eq 1 ]; then ML_PK="$UNDO_PARK"; fi',
    '      if [ "$UP_OK" -eq 0 ] && [ "$DISP_OK" -eq 0 ]; then',
    '        :',
    '      elif ! make_live_clearable "$EXPECTED_LIVE_DIGEST" "$ML_BK" "$ML_DISP" "$ML_PK"; then',
    '        :',
    '      elif [ "$UP_OK" -eq 1 ]; then',
    '        if [ "$IS_DEPTH0" = "1" ]; then',
    '          if [ "$UP_HIDDEN" -eq 1 ]; then',
    '            run_helper swap-in-place "$LIVE_DIR" "" "$UNDO_PARK" "" "$PARKED_SKILL_MD" "$LIVE_EXCLUDE_TOP"',
    '          else',
    '            run_helper swap-in-place "$LIVE_DIR" "" "$UNDO_PARK" "" "SKILL.md" "$LIVE_EXCLUDE_TOP"',
    '          fi',
    '        else',
    '          [ ! -L "$LIVE_DIR" ] && rm -rf "$LIVE_DIR"',
    '          if [ "$UP_HIDDEN" -eq 1 ]; then',
    '            mv "$UNDO_PARK" "$LIVE_DIR" && mv "$LIVE_DIR/$PARKED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '          else',
    '            mv "$UNDO_PARK" "$LIVE_DIR"',
    '          fi',
    '        fi',
    '      elif [ "$DISP_OK" -eq 1 ]; then',
    '        if [ "$IS_DEPTH0" = "1" ]; then',
    '          run_helper copy-in-place "$LIVE_DIR" "$DISPLACED_DIR" "SKILL.md" "$LIVE_EXCLUDE_TOP"',
    '        else',
    '          [ ! -L "$LIVE_DIR" ] && rm -rf "$LIVE_DIR"',
    '          cp -pPR "$DISPLACED_DIR" "$LIVE_DIR"',
    '        fi',
    '      fi',
    '      [ "$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP" 2>/dev/null || true)" = "$INSTALLED_DIGEST" ] && UNDO_RB_OK=1',
    '    fi',
    '  fi',
    '  [ -e "$UNDO_STAGE" ] && rm -rf "$UNDO_STAGE"',
    '  if [ "$UNDO_RB_OK" -eq 1 ]; then',
    '    if ! remove_undo_park_checked; then UNDO_RB_OK=0; fi',
    '  fi',
    '  cleanup_op_temp',
    '  if [ "$UNDO_STEP" = "keep_displaced" ] && [ "$REUSE_DISPLACED" != "1" ] && [ -n "$DISPLACED_DIR" ] && [ -e "$DISPLACED_DIR" ]; then',
    '    rm -rf "$DISPLACED_DIR"',
    '  fi',
    '  if [ "$UNDO_RB_OK" -eq 1 ]; then',
    '    run_helper update-op-kv "$OP_FILE" status completed phase completed last_error "undo rolled back at step=$UNDO_STEP rc=$rc" 2>/dev/null || true',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: undo for %s failed at step %s (exit %s); rolled back live folder%s.\\n" "$HOST_KEY" "$UNDO_STEP" "$rc" "$RB_NOTE" >&2',
    '  else',
    '    run_helper update-op-kv "$OP_FILE" status undo_in_progress phase "$UNDO_STEP" undo_stage "$UNDO_STAGE" undo_park "$UNDO_PARK" displaced_dir "$DISPLACED_DIR" last_error "undo rollback incomplete step=$UNDO_STEP rc=$rc" 2>/dev/null || true',
    '    printf "GSKILLS_MINE_HOST_PUTBACK_FAILED: undo for %s failed at step %s (exit %s); automatic rollback was incomplete%s. Run \\"gskills mine host recover\\" (verified displaced copy: %s).\\n" "$HOST_KEY" "$UNDO_STEP" "$rc" "$RB_NOTE" "$DISPLACED_DIR" >&2',
    '  fi',
    '  release_target_lock',
    '  exit 1',
    '}',
    'trap undo_rollback EXIT INT TERM HUP',
    '',
    '# Journal undo_in_progress BEFORE creating any temp/staging folder inside a host root.',
    'run_helper update-op-kv "$OP_FILE" status undo_in_progress phase undo_keep_displaced undo_stage "$UNDO_STAGE" undo_park "$UNDO_PARK" displaced_dir "$DISPLACED_DIR"',
    '',
    '# Keep the displaced folder at a fresh non-colliding path (never nesting or overwriting).',
    'UNDO_STEP="keep_displaced"',
    'if [ "$REUSE_DISPLACED" = "1" ]; then',
    '  :',
    'elif [ "$IS_DEPTH0" = "1" ] && [ "$STAGE_INSIDE_ROOT" = "1" ]; then',
    '  mkdir -p "$DISPLACED_DIR"',
    '  run_helper list-top "$LIVE_DIR" "$LIVE_EXCLUDE_TOP" | while IFS= read -r entry; do',
    '    [ -n "$entry" ] || continue',
    '    cp -pPR "$LIVE_DIR/$entry" "$DISPLACED_DIR/$entry" || exit 1',
    '  done',
    'else',
    '  cp -pPR "$LIVE_DIR" "$DISPLACED_DIR"',
    'fi',
    'if [ "$REUSE_DISPLACED" != "1" ]; then run_helper copy-dir-mode "$LIVE_DIR" "$DISPLACED_DIR"; fi',
    'DISP_D=$(run_helper digest "$DISPLACED_DIR")',
    'if [ "$DISP_D" != "$INSTALLED_DIGEST" ]; then',
    '  printf "Displaced copy verification failed.\\n" >&2',
    '  exit 1',
    'fi',
    '',
    'UNDO_STEP="staging"',
    'run_helper update-op-kv "$OP_FILE" phase undo_staging',
    'stage_original_from_backup',
    '',
    '# Swap back atomically.',
    'UNDO_STEP="swapping"',
    'run_helper update-op-kv "$OP_FILE" phase undo_swapping',
    'UNDO_LIVE_TOUCHED=1',
    'if [ "$IS_DEPTH0" = "1" ]; then',
    '  SRC_SK="SKILL.md"',
    '  [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$UNDO_STAGE/$STAGED_SKILL_MD" ] || [ -L "$UNDO_STAGE/$STAGED_SKILL_MD" ]; } && SRC_SK="$STAGED_SKILL_MD"',
    '  PARK_SK="SKILL.md"',
    '  [ "$STAGE_INSIDE_ROOT" = "1" ] && PARK_SK="$PARKED_SKILL_MD"',
    '  run_helper swap-in-place "$LIVE_DIR" "$UNDO_PARK" "$UNDO_STAGE" "$PARK_SK" "$SRC_SK" "$LIVE_EXCLUDE_TOP"',
    'else',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/SKILL.md" ] || [ -L "$LIVE_DIR/SKILL.md" ]; }; then',
    '    mv "$LIVE_DIR/SKILL.md" "$LIVE_DIR/$PARKED_SKILL_MD"',
    '  fi',
    '  mv "$LIVE_DIR" "$UNDO_PARK"',
    '  mv "$UNDO_STAGE" "$LIVE_DIR"',
    '  if [ "$STAGE_INSIDE_ROOT" = "1" ] && { [ -e "$LIVE_DIR/$STAGED_SKILL_MD" ] || [ -L "$LIVE_DIR/$STAGED_SKILL_MD" ]; }; then',
    '    mv "$LIVE_DIR/$STAGED_SKILL_MD" "$LIVE_DIR/SKILL.md"',
    '  fi',
    'fi',
    '',
    'UNDO_STEP="verifying"',
    'AFTER_D=$(run_helper digest "$LIVE_DIR" "" "$LIVE_EXCLUDE_TOP")',
    'if [ "$AFTER_D" != "$EXPECTED_LIVE_DIGEST" ]; then',
    '  printf "Post-undo live digest mismatch.\\n" >&2',
    '  exit 1',
    'fi',
    'if ! verify_and_remove_undo_park; then',
    '  UNDO_ARMED=0',
    '  run_helper update-op-kv "$OP_FILE" status undo_in_progress phase undo_park_conflict last_error "parked undo copy modified or displaced copy unverified; retained at $UNDO_PARK"',
    '  exit 1',
    'fi',
    'cleanup_op_temp',
    'NOW_ISO=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    'run_helper update-op-kv "$OP_FILE" status undone phase undone displaced_dir "$DISPLACED_DIR" undone_at "$NOW_ISO"',
    'UNDO_OK=1',
    'printf "Undid restore for %s: previous live folder restored at %s.\\n" "$HOST_KEY" "$DISPLAY_LIVE_DIR"',
    'printf "Displaced installed copy kept at: %s\\n" "$DISPLACED_DIR"',
    'exit 0',
    '',
  ].join('\n');
}

function writeVerifiedArchive(targetParent, baseName, opId, files, expectedArchiveDigest, { rootDirMode = 0o700, dirModes = null } = {}) {
  ensureRealDir(targetParent, 0o700);
  const defaultDir = path.join(targetParent, baseName);
  const existingSt = fs.lstatSync(defaultDir, { throwIfNoEntry: false });
  if (existingSt && existingSt.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_MINE_ADMISSION', defaultDir + ' is a symbolic link, so gskills will not overwrite it. Nothing was changed.', {
      fix: 'Remove ' + defaultDir + ' yourself, then run the command again',
    });
  }
  if (existingSt && existingSt.isDirectory()) {
    let curDigest = null;
    try { curDigest = dirDigest(defaultDir, { digestVersion: CURRENT_DIGEST_VERSION }); } catch { curDigest = null; }
    if (curDigest === expectedArchiveDigest) return defaultDir;
  }
  let archiveDir = defaultDir;
  if (existingSt) {
    // Preserve existing archive when its contents differ (e.g. operator edits).
    for (let i = 0; i < 100; i++) {
      const cand = path.join(targetParent, baseName + '-' + opId.slice(0, 6) + (i ? '-' + i : ''));
      if (!fs.lstatSync(cand, { throwIfNoEntry: false })) { archiveDir = cand; break; }
    }
    if (archiveDir === defaultDir) {
      throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not allocate a fresh archive folder beside ' + defaultDir + '.', {
        fix: 'Remove old restored folders under ' + targetParent + ', then run restore again',
      });
    }
  }
  const tmpDir = path.join(targetParent, '.' + path.basename(archiveDir) + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  try {
    fs.mkdirSync(tmpDir, { mode: 0o700 });
    const createdSubdirs = new Set();
    for (const f of files) {
      const segs = f.path.split('/');
      for (let i = 1; i < segs.length; i++) createdSubdirs.add(segs.slice(0, i).join('/'));
      const dest = path.join(tmpDir, ...segs);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const fileMode = Number.isInteger(f.resolvedMode) ? f.resolvedMode : (f.mode === '100755' ? 0o700 : 0o600);
      fs.writeFileSync(dest, f.data, { mode: fileMode });
      try { fs.chmodSync(dest, fileMode); } catch {}
    }
    const applyDirModeStrict = (dirPath, mode, label) => {
      fs.chmodSync(dirPath, mode);
      const actual = fs.lstatSync(dirPath).mode & 0o7777;
      if (actual !== mode) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Could not preserve special directory permissions (' + mode.toString(8) + ') on ' + label + '. Nothing was changed.', {
          fix: 'Adjust the directory permissions yourself before restoring',
        });
      }
    };
    const deepestFirst = [...createdSubdirs].sort((a, b) => b.split('/').length - a.split('/').length);
    for (const rel of deepestFirst) {
      const dMode = dirModes instanceof Map && dirModes.has(rel) ? dirModes.get(rel) : 0o700;
      applyDirModeStrict(path.join(tmpDir, ...rel.split('/')), dMode, redactHostFilePath(rel, { isHostPrefixed: false }));
    }
    applyDirModeStrict(tmpDir, rootDirMode, 'the skill directory');
    const got = dirDigest(tmpDir, { digestVersion: CURRENT_DIGEST_VERSION });
    if (got !== expectedArchiveDigest) {
      throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not verify the restored archive at ' + archiveDir + '.', {
        fix: 'Run the same restore command again',
      });
    }
    fs.renameSync(tmpDir, archiveDir);
    return archiveDir;
  } catch (e) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw e;
  }
}

function hostTargetLockPath(paths, hostKey) {
  const lockHash = crypto.createHash('sha256').update(hostKey).digest('hex').slice(0, 24);
  return path.join(hostRestoreOpsDir(paths), 'lock-' + lockHash + '.lock');
}

function acquireHostTargetLock(lockPath, opId, safeKey, { actionLabel = 'restore' } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, op_id: opId || '', nonce, created_at: new Date().toISOString() }) + '\n';
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (Number(cur.pid) === process.pid && cur.nonce === nonce) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') {
        throw new GskillsError('GSKILLS_MINE_HOST_PUTBACK_FAILED', 'Could not acquire target lock for ' + safeKey + ' (' + (e.code ?? 'error') + '). Nothing was changed.', {
          fix: 'Check permissions on host-restore-ops and try again',
        });
      }
      const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new GskillsError('GSKILLS_MINE_HOST_PUTBACK_FAILED', 'Target lock for ' + safeKey + ' is not a regular file. Nothing was changed.', {
          fix: 'Remove the invalid lock file in host-restore-ops, then try again',
        });
      }
      let holderPid = null;
      let alive = false;
      try {
        const doc = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        holderPid = Number(doc.pid);
        if (Number.isInteger(holderPid) && holderPid > 0) {
          try { process.kill(holderPid, 0); alive = true; } catch (ke) { if (ke.code !== 'ESRCH') alive = true; }
        } else if (Date.now() - st.mtimeMs <= 5000) {
          alive = true;
        }
      } catch {
        if (Date.now() - st.mtimeMs <= 5000) alive = true;
      }
      if (alive) {
        throw new GskillsError('GSKILLS_MINE_HOST_PUTBACK_FAILED', 'A put-back or undo script for ' + safeKey + ' is currently running' + (holderPid ? ' (pid ' + holderPid + ')' : '') + '. Wait for it to finish before starting ' + actionLabel + '.', {
          fix: 'Wait for the running put-back or undo script to finish, then run the command again',
        });
      }
      const reclaim = lockPath + '.reclaim';
      try {
        fs.writeFileSync(reclaim, String(process.pid), { flag: 'wx', mode: 0o600 });
        try {
          const curSt = fs.lstatSync(lockPath, { throwIfNoEntry: false });
          if (curSt && curSt.ino === st.ino && curSt.dev === st.dev) fs.unlinkSync(lockPath);
        } finally {
          try { fs.unlinkSync(reclaim); } catch {}
        }
      } catch (re) {
        if (re.code === 'EEXIST') {
          const rst = fs.lstatSync(reclaim, { throwIfNoEntry: false });
          if (rst && Date.now() - rst.mtimeMs > 5000) {
            try { fs.unlinkSync(reclaim); } catch {}
          }
        }
      }
    }
  }
  throw new GskillsError('GSKILLS_MINE_HOST_PUTBACK_FAILED', 'A put-back or undo script for ' + safeKey + ' is busy. Wait for it to finish before starting ' + actionLabel + '.', {
    fix: 'Wait for the running put-back or undo script to finish, then run the command again',
  });
}

function findConflictingActiveRestoreOps(paths, env, hostKey, rootLabel, isDepth0) {
  const allPending = inspectPendingHostRestoreOps(paths, { includePaths: false, env });
  const opsDir = hostRestoreOpsDir(paths);
  const matches = [];
  for (const p of allPending) {
    if (p.host_key === 'host/unknown') { matches.push(p); continue; }
    let op = null;
    try { op = readJson(path.join(opsDir, p.op_id + '.json')); } catch { op = null; }
    if (!op || typeof op.host_key !== 'string') { matches.push(p); continue; }
    const opKey = op.host_key;
    const sameOrNested = opKey === hostKey || hostKey.startsWith(opKey + '/') || opKey.startsWith(hostKey + '/');
    const sameRootDepth0 = op.root_label === rootLabel && (Boolean(op.is_depth0) || Boolean(isDepth0));
    if (sameOrNested || sameRootDepth0) matches.push(p);
  }
  return matches;
}

// Returns the excluded bases OpenClaw reports right now, so the caller can
// refuse a target that became excluded after host-roots.json was written.
function verifyRelativeExtraRootLive(paths, env, root, liveRootReal, { rootFinder = defaultRootFinder, timeoutMs = 30_000 } = {}) {
  if (!root?.from_relative_extra) return [];
  const stateDir = openclawStateDir(env);
  const found = rootFinder.findRoots({ paths, env, stateDir, timeoutMs });
  if (!found?.ok) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Relative skills.load.extraDirs root ' + root.label + ' could not be verified against OpenClaw (' + safeDetail(found?.error?.detail ?? found?.error?.message ?? 'openclaw did not answer') + '). Nothing was changed.', {
      fix: 'Start OpenClaw or run gskills mine host refresh first',
    });
  }
  const matchingRel = (found.roots ?? []).filter((cand) => {
    if (cand.kind !== 'extra' || !cand.from_relative_extra) return false;
    const candReal = cand.real ?? realPathSafe(cand.path) ?? ocRealPath(cand.path);
    return candReal === liveRootReal || cand.path === root.path;
  });
  const stillPlaced = !found.inventory_failed && matchingRel.some((cand) => !cand.quarantined);
  if (!stillPlaced) {
    const wasQuarantined = Boolean(found.inventory_failed) || matchingRel.some((cand) => cand.quarantined);
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', wasQuarantined
      ? 'Relative skills.load.extraDirs root ' + root.label + ' is quarantined because OpenClaw could not verify its exclusions. Nothing was changed.'
      : 'Relative skills.load.extraDirs root ' + root.label + ' no longer resolves to the same folder in OpenClaw. Nothing was changed.', {
      fix: 'Run gskills mine host refresh first',
    });
  }
  return (Array.isArray(found.excluded_bases) ? found.excluded_bases : []).filter((b) => typeof b === 'string' && b);
}

// Restores one saved version of an OpenClaw host skill strictly into
// $GSKILLS_HOME/restored/<label>/<path>-<short commit>/ and writes a checked
// put-back script and checked undo script beside it (Decision 2L).
// Writes ZERO bytes inside any OpenClaw folder.
export function restoreHostSkill(paths, env, target, version, {
  openRepoFn,
  gitBin,
  rootFinder = defaultRootFinder,
  timeoutMs = 30_000,
  expectedSetup = null,
  now = () => Date.now(),
  onEcho = null,
} = {}) {
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, expectedSetup);

  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'missing') {
    throw new GskillsError('GSKILLS_MINE_HOST_NO_ROOTS', 'No OpenClaw host roots are recorded yet, so gskills cannot map host paths to live folders. Nothing was changed.', {
      fix: 'Run gskills mine host refresh or gskills mine save first',
    });
  }
  if (rootsRes.status === 'corrupt') {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_UNREADABLE', 'host-roots.json is unreadable, so gskills cannot resolve host folders. Nothing was changed.', {
      fix: 'Run gskills mine host refresh to rebuild host-roots.json with the same neutral labels',
    });
  }
  const rootsDoc = rootsRes.doc;
  const stale = checkHostRootsStale(rootsDoc, env);
  if (stale.setupMismatch || stale.configChanged) {
    const msg = stale.setupMismatch
      ? 'This shell targets a different OpenClaw setup than recorded in host-roots.json (' + stale.reasons.join('; ') + '). Nothing was changed.'
      : 'OpenClaw configuration changed since host-roots.json was recorded (' + stale.reasons.join('; ') + '). Nothing was changed.';
    const fix = stale.setupMismatch
      ? 'Run with the gateway\'s OpenClaw settings, or run gskills mine host refresh'
      : 'Run gskills mine host refresh first';
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', msg, { fix });
  }

  const bin = gitBin ?? which('git', env);
  if (!bin) {
    throw new GskillsError('GSKILLS_MINE_NO_GIT', 'git is not installed, so gskills cannot read saved host skill versions.', {
      fix: 'Install git, then run the command again',
    });
  }
  const g = openRepoFn(paths, env, bin);
  const hostHead = g ? resolveHostRefStrict(g, HOST_REF) : null;
  if (!g || !hostHead) {
    throw new GskillsError('GSKILLS_USAGE', 'No saved OpenClaw host skill history exists yet. Nothing was restored.', {
      fix: 'gskills mine save',
    });
  }

  const resolved = resolveHostWriteTarget(paths, target, { g, includeLive: true, env });
  if (resolved.kind === 'ambiguous') {
    throw new GskillsError('GSKILLS_USAGE', 'More than one host skill is named ' + JSON.stringify(safeDetail(target)) + ': ' + resolved.matches.map((k) => safeHostKey(k)).join(', ') + '. Pass the full host/<label>/<path>.', {
      fix: 'gskills mine restore ' + shellSafeHostKeyArg(resolved.matches[0]) + ' ' + (version ?? '<version>'),
    });
  }
  if (resolved.kind === 'none') {
    throw new GskillsError('GSKILLS_USAGE', 'No saved host skill matches ' + JSON.stringify(safeDetail(target)) + '. Nothing was restored.', {
      fix: 'gskills mine log --source host',
    });
  }
  const hostKey = resolved.key;
  const outHostKey = safeHostKey(hostKey);
  const hostKeyArg = shellSafeHostKeyArg(hostKey);
  if (typeof onEcho === 'function') onEcho(outHostKey);

  if (!version || !/^[0-9a-f]{4,64}$/i.test(version)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine restore ' + outHostKey + ' needs a saved version commit id.', {
      fix: 'gskills mine log ' + hostKeyArg + '   (lists saved versions)',
    });
  }

  const commit = g.rev(version);
  if (!commit || g.git(['merge-base', '--is-ancestor', commit, hostHead]).status !== 0) {
    throw new GskillsError('GSKILLS_USAGE', 'There is no saved host version ' + version + ' of ' + outHostKey + '. Nothing was restored.', {
      fix: 'gskills mine log ' + hostKeyArg + '   (lists saved versions)',
    });
  }
  const files = readHostSnapshotFiles(g, bin, env, commit, hostKey);
  if (!files.some((f) => f.path === 'SKILL.md')) {
    throw new GskillsError('GSKILLS_USAGE', 'Version ' + commit.slice(0, 12) + ' does not hold a saved copy of ' + outHostKey + '. Nothing was restored.', {
      fix: 'gskills mine log ' + hostKeyArg + '   (lists saved versions)',
    });
  }

  const parts = hostKey.split('/');
  const label = parts[1];
  const relSegs = parts.slice(2);
  const relPath = relSegs.join('/');
  const root = (rootsDoc.roots ?? []).find((r) => r.label === label);
  if (!root) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Root ' + label + ' is not recorded in host-roots.json.', {
      fix: 'Run gskills mine host refresh',
    });
  }
  if (root.quarantined) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Root ' + label + ' is quarantined (' + safeDetail(root.quarantine_reason ?? 'changed') + ').', {
      fix: 'Run gskills mine host refresh',
    });
  }
  if (root.unreadable) {
    throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Root ' + label + ' is unreadable (' + safeDetail(root.unreadable) + ').', {
      fix: 'Fix permissions on that root and run gskills mine host refresh',
    });
  }
  const { st: liveRootSt, real: liveRootReal } = checkRootLiveIdentity(root);
  const freshExcludedBases = verifyRelativeExtraRootLive(paths, env, root, liveRootReal, { rootFinder, timeoutMs });

  let isDepth0 = false;
  if (root.kind === 'extra' && relSegs.length === 1 && relSegs[0] === '_root') {
    // Bind the root-vs-literal-_root discriminator to the exact selected commit.
    const msgRes = g.git(['show', '-s', '--format=%B', commit]);
    const msgText = msgRes.status === 0 ? (msgRes.stdout ?? '') : '';
    const unknownMatch = /^Host-Root-Skills-Unknown:\s*(.*)$/m.exec(msgText);
    if (unknownMatch) {
      const unknownSet = new Set(unknownMatch[1].split(',').map((s) => s.trim()).filter(Boolean));
      if (unknownSet.has(hostKey)) {
        throw new GskillsError('GSKILLS_USAGE', 'Snapshot ' + commit.slice(0, 12) + ' for ' + safeHostKey(hostKey) + ' does not confirm whether it came from the extra root directory or a child folder named _root, so gskills refuses to guess a live destination. Nothing was restored.', {
          fix: 'Run gskills mine save while that extra root is readable, or extract files manually from git commit ' + commit.slice(0, 12),
        });
      }
    }
    const trailerMatch = /^Host-Root-Skills:\s*(.*)$/m.exec(msgText);
    if (trailerMatch) {
      const rawVal = trailerMatch[1].trim();
      const rootSkillSet = new Set(rawVal === 'none' || !rawVal ? [] : rawVal.split(',').map((s) => s.trim()).filter(Boolean));
      isDepth0 = rootSkillSet.has(hostKey);
    } else {
      throw new GskillsError('GSKILLS_USAGE', 'Legacy snapshot ' + commit.slice(0, 12) + ' for ' + safeHostKey(hostKey) + ' does not record whether it came from the extra root directory or a child folder named _root, so gskills refuses to guess a live destination. Nothing was restored.', {
        fix: 'Inspect the live extra root and extract files manually from git commit ' + commit.slice(0, 12),
      });
    }
  }
  const opId = crypto.randomBytes(6).toString('hex');
  ensurePrivateDir(paths);
  const opsDir = hostRestoreOpsDir(paths);
  ensureRealDir(opsDir, 0o700);
  const lockPath = hostTargetLockPath(paths, hostKey);
  const releaseLock = acquireHostTargetLock(lockPath, opId, outHostKey, { actionLabel: 'another restore' });

  try {
    const pendingForSkill = findConflictingActiveRestoreOps(paths, env, hostKey, label, isDepth0);
    if (pendingForSkill.length) {
      const p = pendingForSkill[0];
      const fix = p.resume_command || p.putback_command || 'gskills mine host recover';
      const msg = p.host_key === 'host/unknown'
        ? 'An unreadable or corrupt restore operation record exists in host-restore-ops/ (state: unknown), so gskills suspends new live restores until it is repaired or cleared.'
        : 'An earlier put-back or undo affecting ' + outHostKey + ' stopped partway (state: ' + p.state + '). Resolve it before starting another restore.';
      throw new GskillsError('GSKILLS_MINE_HOST_PUTBACK_FAILED', msg, {
        fix,
        side: p.state === 'unknown' ? 'unknown' : 'partial',
        context: {
          op_id: p.op_id,
          state: p.state,
          resume_command: p.resume_command,
          putback_command: p.putback_command,
        },
      });
    }

    const unreadableErr = (e) => new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Live folder for ' + outHostKey + ' is not fully readable (' + safeDetail(e?.code ?? 'error') + '). Nothing was restored.', {
      fix: 'Fix permissions on that skill folder and run restore again',
    });
    const extraStateDir = rootsDoc.setup?.state_dir ?? openclawStateDir(env);
    const liveDir = isDepth0 ? root.path : path.join(root.path, ...relSegs);
    if (!isDepth0) {
      if (relSegs.length > MAX_HOST_DEPTH) {
        throw new GskillsError('GSKILLS_USAGE', 'Target path for ' + outHostKey + ' exceeds OpenClaw max skill depth (' + MAX_HOST_DEPTH + '). Nothing was restored.', {
          fix: 'Extract files manually from git commit ' + commit.slice(0, 12),
        });
      }
      for (const seg of relSegs) {
        if (seg === '.git' || seg === '.gitmodules' || seg === '.gitattributes' || JUNK.has(seg) || DEPENDENCY_DIRS.has(seg)) {
          throw new GskillsError('GSKILLS_USAGE', 'Target path for ' + outHostKey + ' crosses an excluded folder (' + safeDetail(seg) + '), so gskills refuses to prepare a put-back script for it. Nothing was restored.', {
            fix: 'Extract files manually from git commit ' + commit.slice(0, 12),
          });
        }
      }
      let segCheck;
      try { segCheck = ensureNoSymlinkSegments(root.path, relSegs); } catch (e) { throw unreadableErr(e); }
      if (segCheck.symlink) {
        throw new GskillsError('GSKILLS_MINE_HOST_LINKED', outHostKey + ' traverses a symbolic link, so gskills will not prepare a put-back script for it.', {
          fix: 'Replace the symbolic link with a real directory before restoring',
        });
      }
      if (segCheck.exists && !segCheck.st.isDirectory()) {
        throw new GskillsError('GSKILLS_USAGE', 'Live target for ' + outHostKey + ' is not a directory. Nothing was restored.', {
          fix: 'Inspect the live path before restoring',
        });
      }
      let rootSkillMd;
      try { rootSkillMd = root.kind === 'extra' ? fs.lstatSync(path.join(root.path, 'SKILL.md'), { throwIfNoEntry: false }) : null; } catch (e) { throw unreadableErr(e); }
      if (rootSkillMd) {
        throw new GskillsError('GSKILLS_USAGE', 'Extra root ' + label + ' holds a top-level SKILL.md, which shadows ' + outHostKey + '. Nothing was restored.', {
          fix: 'Inspect the extra root or extract files manually from git commit ' + commit.slice(0, 12),
        });
      }
      let anc = root.path;
      for (let i = 0; i < relSegs.length - 1; i++) {
        anc = path.join(anc, relSegs[i]);
        let ast;
        try { ast = fs.lstatSync(anc, { throwIfNoEntry: false }); } catch (e) { throw unreadableErr(e); }
        if (!ast) break;
        if (!ast.isDirectory()) {
          throw new GskillsError('GSKILLS_USAGE', 'An ancestor path of ' + outHostKey + ' is not a directory. Nothing was restored.', {
            fix: 'Inspect the live path before restoring',
          });
        }
        let ancSkillMd;
        try { ancSkillMd = fs.lstatSync(path.join(anc, 'SKILL.md'), { throwIfNoEntry: false }); } catch (e) { throw unreadableErr(e); }
        if (ancSkillMd) {
          throw new GskillsError('GSKILLS_USAGE', 'An ancestor folder of ' + outHostKey + ' holds a SKILL.md file, which shadows the target path. Nothing was restored.', {
            fix: 'Move the ancestor skill out first, or extract files manually from git commit ' + commit.slice(0, 12),
          });
        }
        if (root.kind === 'extra') {
          const ancReal = realPathSafe(anc) ?? ocRealPath(anc);
          if (isExcludedOpenclawExtraDir(anc, ancReal, { stateDir: extraStateDir, env })) {
            throw new GskillsError('GSKILLS_USAGE', 'Live folder for ' + outHostKey + ' sits inside an excluded OpenClaw folder, so gskills refuses to prepare a put-back script that would touch it. Nothing was restored.', {
              fix: 'Extract files manually from git commit ' + commit.slice(0, 12),
            });
          }
        }
      }
    }

    let liveSt;
    try { liveSt = fs.lstatSync(liveDir, { throwIfNoEntry: false }); } catch (e) { throw unreadableErr(e); }
    const liveReal = liveSt
      ? (realPathSafe(liveDir) ?? ocRealPath(liveDir))
      : (isDepth0 ? liveRootReal : path.join(liveRootReal, ...relSegs));
    const nestedRoots = (rootsDoc.roots ?? []).filter((r) => r.label !== root.label && r.real && (
      r.real === liveReal ||
      withinPath(r.real, liveReal) ||
      (withinPath(r.real, liveRootReal) && withinPath(liveReal, r.real))
    ));
    if (nestedRoots.length) {
      const verb = nestedRoots.some((r) => r.real === liveReal || withinPath(r.real, liveReal))
        ? 'matches or contains'
        : 'sits inside';
      throw new GskillsError('GSKILLS_USAGE', 'Live folder for ' + outHostKey + ' ' + verb + ' another configured OpenClaw root (' + nestedRoots.map((r) => r.label).join(', ') + '), so gskills refuses to prepare a put-back script that would touch it. Nothing was restored.', {
        fix: 'Move or reconfigure the overlapping root first, or extract files manually from git commit ' + commit.slice(0, 12),
      });
    }
    const nestedExcluded = [...new Set([...(rootsDoc.excluded_bases ?? []), ...freshExcludedBases])].filter((b) => b && (b === liveReal || withinPath(b, liveReal) || withinPath(liveReal, b)));
    const extraExcludeOpts = { stateDir: extraStateDir, env };
    let excludedExtraKind = null;
    if (root.kind === 'extra') {
      excludedExtraKind = isExcludedOpenclawExtraDir(root.path, liveRootReal, extraExcludeOpts);
      if (!excludedExtraKind && !isDepth0) {
        let cur = root.path;
        for (const seg of relSegs) {
          cur = path.join(cur, seg);
          const curReal = realPathSafe(cur) ?? ocRealPath(cur);
          excludedExtraKind = isExcludedOpenclawExtraDir(cur, curReal, extraExcludeOpts);
          if (excludedExtraKind) break;
        }
      }
      if (!excludedExtraKind) {
        excludedExtraKind = isExcludedOpenclawExtraDir(liveDir, liveReal, extraExcludeOpts);
      }
    }
    if (nestedExcluded.length || excludedExtraKind) {
      throw new GskillsError('GSKILLS_USAGE', 'Live folder for ' + outHostKey + ' overlaps an excluded OpenClaw folder, so gskills refuses to prepare a put-back script that would touch it. Nothing was restored.', {
        fix: 'Extract files manually from git commit ' + commit.slice(0, 12),
      });
    }
    if (liveSt) {
      const snapshotFilePaths = new Set(files.map((f) => f.path));
      const nestedSkillDirs = [];
      const nestedExcludedDirs = [];
      let ownGitAt = null;
      const findNestedSkills = (dir, prefix) => {
        let names;
        try { names = fs.readdirSync(dir).sort(); } catch (e) { throw unreadableErr(e); }
        for (const name of names) {
          if (name === '.git') {
            if (!ownGitAt) ownGitAt = prefix ? prefix + '/.git' : '.git';
            continue;
          }
          if (DEPENDENCY_DIRS.has(name)) continue;
          const full = path.join(dir, name);
          let st;
          try { st = fs.lstatSync(full, { throwIfNoEntry: false }); } catch (e) { throw unreadableErr(e); }
          if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
          const rel = prefix ? prefix + '/' + name : name;
          if (root.kind === 'extra') {
            const fullReal = realPathSafe(full) ?? ocRealPath(full);
            if (isExcludedOpenclawExtraDir(full, fullReal, extraExcludeOpts)) {
              nestedExcludedDirs.push(rel);
              continue;
            }
          }
          const childMd = rel + '/SKILL.md';
          let mdCheck;
          try { mdCheck = fs.lstatSync(path.join(full, 'SKILL.md'), { throwIfNoEntry: false }); } catch (e) { throw unreadableErr(e); }
          if (mdCheck && !snapshotFilePaths.has(childMd)) {
            nestedSkillDirs.push(rel);
            continue;
          }
          findNestedSkills(full, rel);
        }
      };
      findNestedSkills(liveDir, '');
      if (ownGitAt) {
        throw new GskillsError('GSKILLS_MINE_HOST_OWN_GIT', 'Live folder for ' + outHostKey + ' now holds its own .git repository (' + safeDetail(ownGitAt) + '), so gskills refuses to prepare a put-back script that would replace it. Nothing was restored.', {
          fix: 'Inspect or move the .git repository first, or extract files manually from git commit ' + commit.slice(0, 12),
        });
      }
      if (nestedExcludedDirs.length) {
        throw new GskillsError('GSKILLS_USAGE', 'Live folder for ' + outHostKey + ' contains excluded OpenClaw folder(s) (' + nestedExcludedDirs.slice(0, 5).map((d) => safeDetail(d)).join(', ') + '), so gskills refuses to prepare a put-back script that would remove them. Nothing was restored.', {
          fix: 'Move the excluded folder(s) out first, or extract files manually from git commit ' + commit.slice(0, 12),
        });
      }
      if (nestedSkillDirs.length) {
        throw new GskillsError('GSKILLS_USAGE', 'Live folder for ' + outHostKey + ' contains separate nested skill folder(s) (' + nestedSkillDirs.slice(0, 5).map((d) => safeDetail(d)).join(', ') + '), so gskills refuses to prepare a put-back script that would remove them. Nothing was restored.', {
          fix: 'Move the nested skill folder(s) out first, or extract files manually from git commit ' + commit.slice(0, 12),
        });
      }
    }
    const wasAbsent = !liveSt;
    let expectedLiveDigest = null;
    let liveDepDirs = [];
    if (!wasAbsent) {
      try {
        expectedLiveDigest = dirDigest(liveDir);
        liveDepDirs = findLiveDependencyDirs(liveDir, { throwOnError: true });
      } catch (e) {
        throw unreadableErr(e);
      }
    }
    const snapshotPathSet = new Set(files.map((f) => f.path));
    const restoredDirSet = new Set(['.']);
    for (const f of files) {
      const segs = f.path.split('/');
      for (let i = 1; i < segs.length; i++) restoredDirSet.add(segs.slice(0, i).join('/'));
    }
    const carriedDepDirs = liveDepDirs.filter((dep) => {
      if (snapshotPathSet.has(dep) || restoredDirSet.has(dep)) return false;
      const parent = path.posix.dirname(dep);
      return parent === '.' || restoredDirSet.has(parent);
    });
    const neededDepDirs = detectNeededDependencyDirs(files);
    const missingDepDirs = computeMissingDependencyDirs(neededDepDirs, carriedDepDirs);

    let filesWithModes;
    let resolvedRootDirMode = 0o700;
    const resolvedDirModes = new Map();
    try {
      if (!wasAbsent && liveSt && !liveSt.isSymbolicLink() && liveSt.isDirectory()) {
        const checkAllLiveSpecialBits = (dir, prefix) => {
          const names = fs.readdirSync(dir).sort();
          for (const name of names) {
            if (name === '.git') continue;
            const full = path.join(dir, name);
            const rel = prefix ? prefix + '/' + name : name;
            const st = fs.lstatSync(full, { throwIfNoEntry: false });
            if (!st || st.isSymbolicLink()) continue;
            if (st.isDirectory()) {
              checkAllLiveSpecialBits(full, rel);
              continue;
            }
            if (st.isFile() && (st.mode & 0o7000) !== 0) {
              throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Live skill file ' + redactHostFilePath(rel, { isHostPrefixed: false }) + ' has special permission bits (setuid/setgid/sticky), which gskills restore will not alter or copy. Nothing was changed.', {
                fix: 'Remove special permission bits on that file yourself before restoring',
              });
            }
          }
        };
        checkAllLiveSpecialBits(liveDir, '');
        resolvedRootDirMode = restoredDirMode(liveSt.mode & 0o7777, { ownerOnlyDefault: true });
      }
      for (const relDir of restoredDirSet) {
        if (relDir === '.') continue;
        let subLiveMode = null;
        if (!wasAbsent) {
          const dst = safeLstatUnderDir(liveDir, relDir);
          if (dst && !dst.isSymbolicLink() && dst.isDirectory()) subLiveMode = dst.mode & 0o7777;
        }
        resolvedDirModes.set(relDir, restoredDirMode(subLiveMode, { ownerOnlyDefault: true }));
      }
      filesWithModes = files.map((f) => {
        let liveMode = null;
        if (!wasAbsent) {
          const lst = safeLstatUnderDir(liveDir, f.path);
          if (lst && !lst.isSymbolicLink() && lst.isFile()) {
            if ((lst.mode & 0o7000) !== 0) {
              throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Live skill file ' + redactHostFilePath(f.path, { isHostPrefixed: false }) + ' has special permission bits (setuid/setgid/sticky), which gskills restore will not alter or copy. Nothing was changed.', {
                fix: 'Remove special permission bits on that file yourself before restoring',
              });
            }
            liveMode = lst.mode & 0o777;
          }
        }
        return { ...f, resolvedMode: restoredFileMode(f.mode, liveMode, { ownerOnlyDefault: true }) };
      });
    } catch (e) {
      if (e instanceof GskillsError) throw e;
      throw unreadableErr(e);
    }

    let expectedArchiveDigest;
    let expectedInstalledDigest;
    try {
      expectedArchiveDigest = computeExpectedInstalledDigest(filesWithModes, null, [], {
        rootDirMode: resolvedRootDirMode,
        dirModes: resolvedDirModes,
        digestVersion: CURRENT_DIGEST_VERSION,
      });
      expectedInstalledDigest = computeExpectedInstalledDigest(filesWithModes, wasAbsent ? null : liveDir, carriedDepDirs, {
        rootDirMode: resolvedRootDirMode,
        dirModes: resolvedDirModes,
        digestVersion: CURRENT_DIGEST_VERSION,
      });
    } catch (e) {
      throw unreadableErr(e);
    }

    const shortCommit = commit.slice(0, 12);
    const timeTag = new Date(now()).toISOString().replace(/[:.]/g, '').replace(/-/g, '').slice(0, 16);

    const restoredBase = hostRestoredRoot(paths);
    ensureRealDir(restoredBase, 0o700);
    const labelRestoredDir = path.join(restoredBase, label);
    const safeRelSegs = safeRestoredRelSegments(relSegs);
    const relParentSegs = safeRelSegs.slice(0, -1);
    const leafSeg = safeRelSegs[safeRelSegs.length - 1];
    const targetRestoredParent = relParentSegs.length ? path.join(labelRestoredDir, ...relParentSegs) : labelRestoredDir;
    const putbackScript = path.join(targetRestoredParent, leafSeg + '-' + shortCommit + '-' + opId + '-putback.sh');
    const undoScript = path.join(targetRestoredParent, leafSeg + '-' + shortCommit + '-' + opId + '-undo.sh');
    const backupDir = wasAbsent
      ? null
      : path.join(targetRestoredParent, leafSeg + '-replaced-' + timeTag + '-' + opId.slice(0, 6));

    // Verify archive paths are never inside any OpenClaw folder.
    const archiveBaseReal = realPathSafe(restoredBase) ?? ocRealPath(restoredBase);
    for (const r of rootsDoc.roots ?? []) {
      if (r.real && withinPath(archiveBaseReal, r.real)) {
        throw new GskillsError('GSKILLS_USAGE', 'Restored folder ' + restoredBase + ' overlaps OpenClaw root ' + r.label + '. Nothing was written.', {
          fix: 'Move GSKILLS_HOME outside OpenClaw folders',
        });
      }
    }

    const archiveDir = writeVerifiedArchive(targetRestoredParent, leafSeg + '-' + shortCommit, opId, filesWithModes, expectedArchiveDigest, {
      rootDirMode: resolvedRootDirMode,
      dirModes: resolvedDirModes,
    });

    // Decide staging location for the operator-run put-back script:
    // Prefer path.dirname(root.path) (OUTSIDE root.path, same filesystem) unless
    // it is on another filesystem, not writable, or sits inside another root;
    // otherwise use hidden-SKILL.md staging inside dirname(liveDir).
    const rootParent = path.dirname(root.path);
    const liveBig = !wasAbsent ? fs.lstatSync(liveDir, { bigint: true }) : null;
    const targetDev = liveBig ? liveBig.dev : liveRootSt.dev;
    let stageInsideRoot = true;
    try {
      const parentSt = fs.lstatSync(rootParent, { bigint: true });
      const parentReal = realPathSafe(rootParent) ?? ocRealPath(rootParent);
      const sameDev = parentSt.dev === targetDev;
      const parentInAnyRoot = (rootsDoc.roots ?? []).some((r) => !r.is_symlink && r.real && withinPath(parentReal, r.real));
      fs.accessSync(rootParent, fs.constants.W_OK);
      if (sameDev && !parentInAnyRoot) stageInsideRoot = false;
    } catch {
      stageInsideRoot = true;
    }
    const stageBase = stageInsideRoot ? root.path : rootParent;
    const opTempDir = path.join(stageBase, '.gskills-op-' + opId);
    const stageDir = path.join(opTempDir, '.gskills-putback-stage-' + opId);
    const oldParkDir = path.join(opTempDir, '.gskills-putback-old-' + opId);

    const opFile = path.join(opsDir, opId + '.json');

    const mdFile = filesWithModes.find((f) => f.path === 'SKILL.md');
    const fm = mdFile ? parseFrontmatter(mdFile.data.toString('utf8')) : {};
    const rawFmName = typeof fm?.name === 'string' && fm.name.trim() ? fm.name.trim() : null;
    const baseSeg = path.basename(relPath);
    const displayName = (rawFmName && scanPathOrText(rawFmName).length === 0) ? rawFmName : (scanPathOrText(baseSeg).length === 0 ? baseSeg : 'skill');

    const opRecord = {
      schema: HOST_SCHEMA,
      digest_version: CURRENT_DIGEST_VERSION,
      op_id: opId,
      op_file: opFile,
      lock_path: lockPath,
      op_temp_dir: opTempDir,
      host_key: String(hostKey),
      commit,
      short_commit: shortCommit,
      root_label: label,
      root_kind: root.kind,
      root_path: root.path,
      root_real: liveRootReal,
      root_dev: String(liveRootSt.dev),
      root_ino: String(liveRootSt.ino),
      is_depth0: isDepth0,
      live_path: liveDir,
      was_absent: wasAbsent,
      expected_live_digest: expectedLiveDigest,
      expected_archive_digest: expectedArchiveDigest,
      expected_installed_digest: expectedInstalledDigest,
      archive_dir: archiveDir,
      putback_script: putbackScript,
      undo_script: undoScript,
      stage_dir: stageDir,
      old_park_dir: oldParkDir,
      backup_dir: backupDir,
      stage_inside_root: stageInsideRoot,
      carried_dep_dirs: carriedDepDirs,
      missing_dep_dirs: missingDepDirs,
      created_parents: [],
      phase: 'ready_to_run',
      status: 'pending',
      created_at: new Date(now()).toISOString(),
      updated_at: new Date(now()).toISOString(),
      completed_at: null,
      undone_at: null,
      displaced_dir: null,
      installed_digest: null,
      last_error: null,
    };
    writeJson(opFile, opRecord, 0o600);

    const runtimeBin = process.execPath;
    const scriptDispOpts = { runtimeBin, homeDir: paths?.home ?? env?.HOME ?? null, gskillsHome: paths?.gskills ?? null };
    const putbackText = buildPutbackScript(opRecord, scriptDispOpts);
    const undoText = buildUndoScript(opRecord, scriptDispOpts);
    for (const scriptPath of [putbackScript, undoScript]) {
      const st = fs.lstatSync(scriptPath, { throwIfNoEntry: false });
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', scriptPath + ' is a symbolic link or not a regular file, so gskills will not overwrite it.', {
          fix: 'Remove ' + scriptPath + ' yourself, then run the command again',
        });
      }
    }
    writeFileAtomic(putbackScript, putbackText, 0o700);
    writeFileAtomic(undoScript, undoText, 0o700);

    return {
      schema: HOST_SCHEMA,
      source: 'host',
      resolved_path: outHostKey,
      skill: outHostKey,
      name: displayName,
      version: commit,
      short_commit: shortCommit,
      status: 'archive-only',
      ready: false,
      post_putback_status: missingDepDirs.length ? 'archive-only' : 'ready',
      op_id: opId,
      op_file: opFile,
      archive_dir: archiveDir,
      putback_script: putbackScript,
      undo_script: undoScript,
      backup_dir: backupDir,
      live_path: redactFsPathForDisplay(liveDir, hostKey, root.path, { homeDir: paths?.home ?? env?.HOME ?? null, gskillsHome: paths?.gskills ?? null }),
      live_absent: wasAbsent,
      live_digest: expectedLiveDigest,
      expected_installed_digest: expectedInstalledDigest,
      root_identity: { label, dev: String(liveRootSt.dev), ino: String(liveRootSt.ino) },
      live_dependency_dirs: liveDepDirs.map((d) => redactHostFilePath(d, { isHostPrefixed: false })),
      carried_dependency_dirs: carriedDepDirs.map((d) => redactHostFilePath(d, { isHostPrefixed: false })),
      missing_dependency_dirs: missingDepDirs.map(sanitizeMissingDepEntry),
      live_untouched: true,
    };
  } finally {
    releaseLock();
  }
}

// Marks one OpenClaw host skill keep-local in $GSKILLS_HOME/private/host-keep-local.json
// and immediately captures it onto the local-only refs/gskills/host ref (Decisions 2B, 2D).
// Writes ZERO bytes inside OpenClaw's folders and never copies to held/ or main.
export function keepLocalHostSkill(paths, env, target, {
  openRepoFn,
  createRepoFn,
  rootFinder = defaultRootFinder,
  timeoutMs = 30_000,
  expectedSetup = null,
  now = () => Date.now(),
  onEcho = null,
} = {}) {
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, expectedSetup);

  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'missing') {
    throw new GskillsError('GSKILLS_MINE_HOST_NO_ROOTS', 'No OpenClaw host roots are recorded yet. Nothing was changed.', {
      fix: 'Run gskills mine host refresh or gskills mine save first',
    });
  }
  if (rootsRes.status === 'corrupt') {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_UNREADABLE', 'host-roots.json is unreadable. Nothing was changed.', {
      fix: 'Run gskills mine host refresh to rebuild host-roots.json',
    });
  }
  const rootsDoc = structuredClone(rootsRes.doc);
  const stale = checkHostRootsStale(rootsDoc, env);
  if (stale.setupMismatch || stale.configChanged) {
    const msg = stale.setupMismatch
      ? 'This shell targets a different OpenClaw setup than recorded in host-roots.json (' + stale.reasons.join('; ') + '). Nothing was changed.'
      : 'OpenClaw configuration changed since host-roots.json was recorded (' + stale.reasons.join('; ') + '). Nothing was changed.';
    const fix = stale.setupMismatch
      ? 'Run with the gateway\'s OpenClaw settings, or run gskills mine host refresh'
      : 'Run gskills mine host refresh first';
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', msg, { fix });
  }

  const bin = which('git', env);
  if (!bin) {
    throw new GskillsError('GSKILLS_MINE_NO_GIT', 'git is not installed, so gskills cannot save a keep-local host skill.', {
      fix: 'Install git, then run the command again',
    });
  }
  const gRead = openRepoFn(paths, env, bin);
  const resolved = resolveHostWriteTarget(paths, target, { g: gRead, includeLive: true, includeKeepLocal: true, env });
  if (resolved.kind === 'ambiguous') {
    throw new GskillsError('GSKILLS_USAGE', 'More than one host skill is named ' + JSON.stringify(safeDetail(target)) + ': ' + resolved.matches.map((k) => safeHostKey(k)).join(', ') + '. Pass the full host/<label>/<path>.', {
      fix: 'gskills mine keep-local ' + shellSafeHostKeyArg(resolved.matches[0]),
    });
  }
  if (resolved.kind === 'none') {
    throw new GskillsError('GSKILLS_USAGE', 'No OpenClaw host skill matches ' + JSON.stringify(safeDetail(target)) + '. Nothing was changed.', {
      fix: 'gskills mine status   (or pass host/<label>/<path>)',
    });
  }
  const hostKey = resolved.key;
  const outHostKey = safeHostKey(hostKey);
  const hostKeyArg = shellSafeHostKeyArg(hostKey);
  if (typeof onEcho === 'function') onEcho(outHostKey);

  const parts = hostKey.split('/');
  const label = parts[1];
  const relSegs = parts.slice(2);
  const relPath = relSegs.join('/');
  const root = (rootsDoc.roots ?? []).find((r) => r.label === label);
  if (!root) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Root ' + label + ' is not recorded in host-roots.json. Nothing was changed.', {
      fix: 'Run gskills mine host refresh',
    });
  }
  if (root.quarantined) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Root ' + label + ' is quarantined (' + safeDetail(root.quarantine_reason ?? 'changed') + '). Nothing was changed.', {
      fix: 'Run gskills mine host refresh',
    });
  }
  if (root.unreadable) {
    throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Root ' + label + ' is unreadable. Nothing was changed.', {
      fix: 'Fix permissions on that root and run gskills mine host refresh',
    });
  }

  const skips = effectiveSkipsForRoots(mergeSkips(rootsDoc.skips, readHostSkipsFile(paths)), rootsDoc.roots);
  const skipRootSet = new Set(skips.roots);
  const skipSkillSet = new Set(skips.skills);
  if (isRootSkipped(root, skipRootSet, skips.path_prefixes) || skipSkillSet.has(hostKey) || [...skipSkillSet].some((sk) => hostKey.startsWith(sk + '/'))) {
    throw new GskillsError('GSKILLS_USAGE', outHostKey + ' is currently skipped from host capture. Nothing was changed.', {
      fix: 'gskills mine host unskip ' + hostKeyArg + '   (or unskip root ' + label + '), then run keep-local again',
    });
  }

  const { st: liveRootSt, real: liveRootReal } = checkRootLiveIdentity(root);
  const freshExcludedBases = verifyRelativeExtraRootLive(paths, env, root, liveRootReal, { rootFinder, timeoutMs });
  const isDepth0 = isSyntheticDepth0Key(root, relSegs);
  const liveDir = isDepth0 ? root.path : path.join(root.path, ...relSegs);

  ensurePrivateDir(paths);
  const lockPath = hostTargetLockPath(paths, hostKey);
  const releaseLock = acquireHostTargetLock(lockPath, 'keep-local', outHostKey, { actionLabel: 'keep-local' });
  let ev;
  let liveDirReal;
  let directHostRef;
  let directRecsRef;
  let cache;
  let cachedSkill;
  let preWalkFsNs;
  try {
    const conflictingOps = findConflictingActiveRestoreOps(paths, env, hostKey, label, isDepth0);
    if (conflictingOps.length) {
      const p = conflictingOps[0];
      throw new GskillsError('GSKILLS_MINE_HOST_PUTBACK_FAILED', 'An active or unresolved put-back or undo affects ' + outHostKey + ' (state: ' + p.state + '). Finish or recover it before running keep-local. Nothing was changed.', {
        fix: p.resume_command || p.putback_command || 'gskills mine host recover',
      });
    }
    const journal = scanHostRestoreOpsJournal(paths);
    if (!isDepth0) {
      let segCheck;
      try { segCheck = ensureNoSymlinkSegments(root.path, relSegs); } catch (e) {
        throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Live folder for ' + outHostKey + ' is not readable (' + safeDetail(e?.code ?? 'error') + '). Nothing was changed.', {
          fix: 'Fix permissions on that skill folder and run keep-local again',
        });
      }
      if (segCheck.symlink) {
        throw new GskillsError('GSKILLS_MINE_HOST_LINKED', outHostKey + ' is or traverses a symbolic link, so keep-local cannot save it. Nothing was changed.', {
          fix: 'Replace the symbolic link with a real directory',
        });
      }
      if (!segCheck.exists || !segCheck.st.isDirectory()) {
        throw new GskillsError('GSKILLS_USAGE', 'Live skill folder for ' + outHostKey + ' does not exist. Nothing was changed.', {
          fix: 'gskills mine status',
        });
      }
    }
    const mdSt = fs.lstatSync(path.join(liveDir, 'SKILL.md'), { throwIfNoEntry: false });
    if (!mdSt || mdSt.isSymbolicLink() || !mdSt.isFile()) {
      throw new GskillsError('GSKILLS_USAGE', outHostKey + ' has no plain SKILL.md file to save. Nothing was changed.', {
        fix: 'Check that ' + outHostKey + ' contains a regular SKILL.md file',
      });
    }
    if (fs.lstatSync(path.join(liveDir, '.git'), { throwIfNoEntry: false })) {
      throw new GskillsError('GSKILLS_MINE_HOST_OWN_GIT', outHostKey + ' keeps its own .git repository, so gskills leaves it alone. Nothing was changed.', {
        fix: 'Manage it with git directly',
      });
    }

    const allRootReals = new Set(rootsDoc.roots.filter((r) => !r.is_symlink).map((r) => r.real));
    const innerReals = new Set([...allRootReals].filter((r) => r !== root.real && withinPath(r, root.real)));
    const excludedBaseDirs = new Set([...(rootsDoc.excluded_bases ?? []), ...freshExcludedBases]);

    const disc = discoverSkillsInRoot(root, innerReals, skipSkillSet, excludedBaseDirs, skips.path_prefixes, journal.activeOpTempDirs, { stateDir: rootsDoc.setup?.state_dir ?? openclawStateDir(env), env });
    const foundSkill = (disc.discovered ?? []).find((d) => d.key === hostKey && Boolean(d.isRootSkill) === isDepth0);
    if (!foundSkill) {
      const skipEntry = (disc.skipped ?? []).find((s) => s.rawKey === hostKey);
      if (skipEntry) {
        throw new GskillsError(skipEntry.code, outHostKey + ': ' + safeDetail(skipEntry.detail) + '. Nothing was changed.', {
          fix: 'Fix the issue in that skill folder and run keep-local again',
        });
      }
      throw new GskillsError('GSKILLS_USAGE', outHostKey + ' is outside OpenClaw host skill discovery boundaries (excluded, too deep, overlapping another root, or shadowed by an ancestor SKILL.md). Nothing was changed.', {
        fix: 'Run gskills mine status to inspect discoverable OpenClaw skills',
      });
    }

    liveDirReal = realPathSafe(liveDir) ?? ocRealPath(liveDir);
    const hasRepoOnDisk = fs.existsSync(path.join(paths.mine, '.git'));
    directHostRef = hasRepoOnDisk ? readGitRefDirect(paths.mine, HOST_REF) : null;
    directRecsRef = hasRepoOnDisk ? readGitRefDirect(paths.mine, HOST_RECORDS) : null;
    if (hasRepoOnDisk && (directHostRef === undefined || directRecsRef === undefined) && gRead) {
      directHostRef = gRead.rev(HOST_REF);
      directRecsRef = gRead.rev(HOST_RECORDS);
    }
    cache = readHostCache(paths, directHostRef, directRecsRef);
    cachedSkill = cache?.skills?.[hostKey] ?? null;
    const stats = { bytesRead: 0, filesRead: 0, gitProcesses: 0 };
    preWalkFsNs = BigInt(now()) * 1_000_000n - 50_000_000n;
    const skillObj = {
      key: String(hostKey),
      dir: liveDir,
      relPath,
      segments: isDepth0 ? [] : relSegs,
      rootLabel: label,
      rootKind: root.kind,
      rootDev: String(liveRootSt.dev),
      rootIno: String(liveRootSt.ino),
      isRootSkill: isDepth0,
    };
    ev = evaluateSkill(skillObj, null, null, stats, {}, {
      skipSkillSet,
      skipPathPrefixes: skips.path_prefixes,
      excludedBaseDirs,
      innerRootReals: innerReals,
      activeOpTempDirs: journal.activeOpTempDirs,
      keepLocal: true,
      excludeOpts: { stateDir: rootsDoc.setup?.state_dir ?? openclawStateDir(env), env },
    });
    if (ev.changing) {
      throw new GskillsError('GSKILLS_MINE_HOST_CHANGING', outHostKey + ' changed while gskills was reading it. Nothing was changed.', {
        fix: 'Run gskills mine keep-local ' + hostKeyArg + ' again once edits finish',
      });
    }
    if (ev.error) {
      throw new GskillsError(ev.error.code, outHostKey + ': ' + safeDetail(ev.error.detail) + '. Nothing was changed.', {
        fix: 'Fix the issue in that skill folder and run keep-local again',
      });
    }

    const keepDoc = readHostKeepLocal(paths);
    const alreadyKeptLocal = Boolean(keepDoc.skills[hostKey]);
    keepDoc.skills[hostKey] = {
      added_at: keepDoc.skills[hostKey]?.added_at ?? new Date(now()).toISOString(),
      is_root_skill: Boolean(isDepth0),
      root_real: liveRootReal,
      dir_real: liveDirReal,
    };
    const keepLocalKeys = formatKeepLocalDigestKeys(keepDoc);

    const outKey = safeHostKey(hostKey);
    const baseLabel = path.basename(relPath);
    const safeName = (ev.frontmatterName && scanPathOrText(ev.frontmatterName).length === 0)
      ? ev.frontmatterName
      : (scanPathOrText(baseLabel).length === 0 ? baseLabel : 'skill');

    let commit = directHostRef ?? null;
    let recordsCommit = directRecsRef ?? null;
    let savedNew = false;

    const g = openRepoFn(paths, env, bin, { save: true }) ?? createRepoFn(paths, env, bin);
    checkHostOwnership(paths);
    const baseHost = g.rev(HOST_REF) ?? null;
    const baseRecs = g.rev(HOST_RECORDS) ?? null;
    const hostRecs = readHostRecords(g, { hasRef: Boolean(baseRecs), ref: baseRecs });
    const alreadyRecorded = Boolean(baseHost && hostRecs.skills?.[hostKey] && !hostRecs.skills[hostKey].deleted_at);

    const sameAsCache = Boolean(
      cachedSkill?.files &&
      Object.keys(cachedSkill.files).length === ev.files.length &&
      ev.files.every((lf) => cachedSkill.files[lf.path]?.blob_id === lf.blobId && cachedSkill.files[lf.path]?.mode === lf.mode)
    );
    const rootFlagMatches = hostRecs.skills?.[hostKey]?.is_root_skill === Boolean(isDepth0);
    if (!sameAsCache || !alreadyRecorded || !hostRecs.skills?.[hostKey]?.keep_local || !rootFlagMatches) {
      for (const r of rootsDoc.roots) {
        hostRecs.roots[r.label] = { kind: r.kind, fingerprint: r.fingerprint };
      }
      hostRecs.next_index = rootsDoc.next_index ?? hostRecs.next_index;
      hostRecs.skills[hostKey] = {
        name: safeName,
        source_kind: root.kind,
        root_label: label,
        ownership: 'unknown',
        is_root_skill: Boolean(isDepth0),
        keep_local: true,
        updated_at: new Date(now()).toISOString(),
        deleted_at: null,
      };
      const activeRecordedKeys = Object.entries(hostRecs.skills)
        .filter(([, v]) => !v?.deleted_at)
        .map(([k]) => k)
        .sort();
      const batchEntries = [{ key: hostKey, files: ev.files }];
      const recordsJson = JSON.stringify(hostRecs, null, 2) + '\n';
      const binding = {
        base_target: baseHost,
        base_records: baseRecs,
        roots_digest: computeRootsDigest(rootsDoc, keepLocalKeys),
        content_digest: computeContentDigest(batchEntries, [], hostRecs),
        policy_gen: CAPTURE_POLICY_GEN,
        scanner_gen: SCANNER_GEN,
        replace_policy: 2,
      };
      const batch = writeBatch(g, {
        targetRef: HOST_REF,
        recordsRef: HOST_RECORDS,
        baseTargetCommit: baseHost,
        baseRecordsCommit: baseRecs,
        entries: batchEntries,
        deletions: [],
        survivingKeys: new Set(activeRecordedKeys),
        protectedReplaceKeys: new Set(activeRecordedKeys.filter((k) => k.startsWith(hostKey + '/'))),
        recordsJson,
        binding,
        privateDir: privateRoot(paths),
        message: 'host capture (keep-local): 1 skill updated\n\n' + formatHostRootSkillsTrailer(hostRecs),
        recordsMessage: 'host capture records',
        now,
        skipGc: true,
      });
      commit = batch.commit;
      recordsCommit = batch.recordsCommit;
      savedNew = true;

      const nextCacheSkills = { ...(cache?.skills ?? {}) };
      nextCacheSkills[hostKey] = {
        verified_at_ns: String(preWalkFsNs),
        files: ev.cacheEntries,
        frontmatter_name: ev.frontmatterName,
        keep_local: true,
        privacy_findings: ev.privacyFindings ?? [],
      };
      writeHostCache(paths, {
        schema: HOST_SCHEMA,
        host_ref: commit,
        host_records_ref: recordsCommit,
        policy_gen: CAPTURE_POLICY_GEN,
        scanner_gen: SCANNER_GEN,
        written_at_ns: String(preWalkFsNs),
        recorded_keys: activeRecordedKeys,
        skills: nextCacheSkills,
      }, preWalkFsNs);
    }

    writeHostKeepLocal(paths, keepDoc);

    rootsDoc.held_privacy = { ...(rootsDoc.held_privacy ?? {}) };
    delete rootsDoc.held_privacy[hostKey];
    delete rootsDoc.held_privacy[outKey];
    rootsDoc.kept_local_privacy = { ...(rootsDoc.kept_local_privacy ?? {}) };
    if (ev.privacyFindings?.length) {
      rootsDoc.kept_local_privacy[outKey] = { findings: ev.privacyFindings, checked_at: new Date(now()).toISOString() };
    } else {
      delete rootsDoc.kept_local_privacy[hostKey];
      delete rootsDoc.kept_local_privacy[outKey];
    }
    rootsDoc.dependency_dirs = { ...(rootsDoc.dependency_dirs ?? {}) };
    if (ev.depDirs?.length) rootsDoc.dependency_dirs[outKey] = ev.depDirs.map((d) => safeDetail(d));
    else delete rootsDoc.dependency_dirs[outKey];
    rootsDoc.consecutive_absent = { ...(rootsDoc.consecutive_absent ?? {}) };
    delete rootsDoc.consecutive_absent[hostKey];
    writeHostRoots(paths, rootsDoc);

    return {
      schema: HOST_SCHEMA,
      source: 'host',
      resolved_path: outKey,
      skill: outKey,
      name: safeName,
      ref: HOST_REF,
      commit,
      unchanged: !savedNew && alreadyKeptLocal,
      already_kept_local: alreadyKeptLocal,
      keep_local: true,
      findings: ev.privacyFindings ?? [],
    };
  } finally {
    releaseLock();
  }
}

// Removes a host skill from $GSKILLS_HOME/private/host-keep-local.json so future
// saves hold back any version with privacy findings again (Decision 2B).
// Earlier saved versions stay in local history on refs/gskills/host.
export function unkeepHostSkill(paths, env, target, {
  openRepoFn,
  expectedSetup = null,
  onEcho = null,
} = {}) {
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, expectedSetup);

  const bin = which('git', env);
  const gRead = (bin && openRepoFn) ? openRepoFn(paths, env, bin) : null;
  const resolved = resolveHostWriteTarget(paths, target, { g: gRead, includeLive: true, includeKeepLocal: true, env });
  if (resolved.kind === 'ambiguous') {
    throw new GskillsError('GSKILLS_USAGE', 'More than one host skill is named ' + JSON.stringify(safeDetail(target)) + ': ' + resolved.matches.map((k) => safeHostKey(k)).join(', ') + '. Pass the full host/<label>/<path>.', {
      fix: 'gskills mine unkeep ' + shellSafeHostKeyArg(resolved.matches[0]),
    });
  }
  if (resolved.kind === 'none') {
    throw new GskillsError('GSKILLS_USAGE', 'No OpenClaw host skill matches ' + JSON.stringify(safeDetail(target)) + '. Nothing was changed.', {
      fix: 'gskills mine status   (or pass host/<label>/<path>)',
    });
  }
  const hostKey = resolved.key;
  const outKey = safeHostKey(hostKey);
  if (typeof onEcho === 'function') onEcho(outKey);

  const keepDoc = readHostKeepLocal(paths);
  const existed = Boolean(keepDoc.skills[hostKey]);
  if (existed) {
    delete keepDoc.skills[hostKey];
    writeHostKeepLocal(paths, keepDoc);
  }

  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'ok' && rootsRes.doc?.kept_local_privacy) {
    const nextDoc = structuredClone(rootsRes.doc);
    if (hostKey in nextDoc.kept_local_privacy || outKey in nextDoc.kept_local_privacy) {
      delete nextDoc.kept_local_privacy[hostKey];
      delete nextDoc.kept_local_privacy[outKey];
      writeHostRoots(paths, nextDoc);
    }
  }

  // Drop the skill's stat cache entry so the next save/preview immediately
  // re-evaluates privacy without a stale keep_local cache hit.
  const cacheFile = hostCacheFile(paths);
  try {
    const cacheSt = fs.lstatSync(cacheFile, { throwIfNoEntry: false });
    if (cacheSt && !cacheSt.isSymbolicLink() && cacheSt.isFile()) {
      const rawCache = readJson(cacheFile, null);
      if (rawCache?.skills && hostKey in rawCache.skills) {
        delete rawCache.skills[hostKey];
        writeJson(cacheFile, rawCache, 0o600);
      }
    }
  } catch {}

  return {
    schema: HOST_SCHEMA,
    source: 'host',
    resolved_path: outKey,
    skill: outKey,
    removed: existed,
    keep_local: false,
    remaining_keep_local: Object.keys(keepDoc.skills).sort().map((k) => safeHostKey(k)),
  };
}
