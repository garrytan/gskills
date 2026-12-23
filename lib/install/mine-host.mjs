// OpenClaw host skill capture core.
// Captures the host's own file-backed skills read-only onto refs/gskills/host
// (with metadata on refs/gskills/host-records and no working folder). Never
// writes inside OpenClaw's folders, never touches the personal-history main/index/working
// tree, never puts real paths or agent ids in git objects or host records, and
// never copies a privacy-flagged skill anywhere.
import cp from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkBytes, RULES as PRIVACY_RULES, scanLine } from '../privacy-check.mjs';
import { GskillsError } from './errors.mjs';
import { checkpointPath, writeBatch } from './mine-batch.mjs';
import { classifyOverlappingPaths, ensurePrivateDir, loadHostRootRealPaths, privateRoot, realPathSafe } from './mine-track.mjs';

export { classifyOverlappingPaths, loadHostRootRealPaths };
import { askOpenclaw, forgetAnswers, OPENCLAW_AT_ONCE } from './openclaw-ask.mjs';
import { configFileWorkspaces, openclawConfigPath, openclawStateDir, reachedByAbsExtraDir, readSkillHeaderBounded, realPath as ocRealPath, refuseOverlap, setupRecord } from './openclaw.mjs';
import { bunCommand, JUNK, parseFrontmatter, readJson, run, sha256, shellQuote, which, writeFileAtomic, writeJson } from './util.mjs';

export const HOST_SCHEMA = 1;
export const HOST_REF = 'refs/gskills/host';
export const HOST_RECORDS = 'refs/gskills/host-records';
export const CAPTURE_POLICY_GEN = 2;
// Generation of the root discovery rules (exclusions, relative extraDirs). A
// host-roots.json written under another generation is discovered again.
export const ROOTS_POLICY_GEN = 5;
export const MAX_HOST_DEPTH = 6;
export const DEPENDENCY_DIRS = new Set(['node_modules', '.venv', '__pycache__', '.cache']);
export const HOST_LIMITS = { files: 200, walk: 2000, bytes: 16 * 1024 * 1024, skillMd: 256 * 1024 };
const RESERVED_SEGMENTS = new Set(['.', '..', '.git', '.gitmodules', '.gitattributes']);
const SINGLETON_KINDS = new Set(['personal-agents', 'managed']);
const ENV_ROOT_KEYS = ['OPENCLAW_STATE_DIR', 'OPENCLAW_HOME', 'OPENCLAW_PROFILE', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_WORKSPACE_DIR'];
const CHANGING_ESCALATE_RUNS = 3;
const CHANGING_ESCALATE_MS = 24 * 60 * 60 * 1000;

// Generation hash of the fast-tier privacy rules (including rule allowlist
// predicates r.ok) so any rule tightening invalidates cached clean results.
export const SCANNER_GEN = sha256(
  PRIVACY_RULES.map((r) => r.kind + ':' + r.re.source + ':' + r.re.flags + ':' + String(r.ok)).join('\n')
).slice(0, 16);

export const hostRootsFile = (paths) => path.join(privateRoot(paths), 'host-roots.json');
export const hostCacheFile = (paths) => path.join(privateRoot(paths), 'host-cache.json');
export const hostSaltFile = (paths) => path.join(privateRoot(paths), 'host-salt');

const blobId = (buf) => createHash('sha1').update('blob ' + buf.length + '\0').update(buf).digest('hex');

const expandWithBase = (p, base) => path.resolve(p === '~' ? base : p.startsWith('~/') ? path.join(base, p.slice(2)) : p);

export function openclawHomeDir(env) {
  const userHome = env.HOME || os.homedir();
  return env.OPENCLAW_HOME?.trim() ? expandWithBase(env.OPENCLAW_HOME.trim(), userHome) : userHome;
}

export const withinPath = (child, parent) => {
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
};

const OC_HOME_PATH_ENV_KEYS = new Set(['OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_WORKSPACE_DIR']);
const USER_HOME_PATH_ENV_KEYS = new Set(['OPENCLAW_HOME', 'GBRAIN_HOME']);

function normalizePathEnvVal(k, val, userHome, ocHome) {
  if (!val) return null;
  if (USER_HOME_PATH_ENV_KEYS.has(k)) return expandWithBase(val, userHome);
  if (OC_HOME_PATH_ENV_KEYS.has(k)) return expandWithBase(val, ocHome);
  return val;
}

function envSnapshot(env) {
  const userHome = env?.HOME || os.homedir();
  const ocHome = openclawHomeDir(env);
  const snap = {};
  for (const k of ENV_ROOT_KEYS) {
    const raw = env?.[k]?.trim() || null;
    snap[k] = normalizePathEnvVal(k, raw, userHome, ocHome);
  }
  return snap;
}

export function lstatBig(p) {
  try { return { st: fs.lstatSync(p, { bigint: true }) }; }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { st: null };
    return { err: e };
  }
}

function statBig(p) {
  try { return { st: fs.statSync(p, { bigint: true }) }; }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { st: null };
    return { err: e };
  }
}

function lstatNum(p) {
  try { return { st: fs.lstatSync(p) }; }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { st: null };
    return { err: e };
  }
}

function isAllowedOsSymlink(cur) {
  if (cur === '/tmp' || cur === '/var' || cur === '/etc') {
    const realOs = realPathSafe(cur);
    return realOs === '/private' + cur;
  }
  if (cur === '/var/run' || cur === '/private/var/run') {
    const realOs = realPathSafe(cur);
    return realOs === '/run' || realOs === '/private/var/run';
  }
  if (cur === '/bin' || cur === '/sbin' || cur === '/lib' || cur === '/lib64') {
    const realOs = realPathSafe(cur);
    return realOs === '/usr' + cur;
  }
  return false;
}

// Walks from the filesystem root (or anchorDir when provided for relative child
// checks inside an already-verified root) calling lstat on every intermediate
// segment and the leaf so symlinked parent/ancestor dirs are caught as linked (2A).
export function lstatRootPath(targetPath, anchorDir = null) {
  const resolved = path.resolve(targetPath);
  const rootPrefix = path.parse(resolved).root;
  let stopAt = rootPrefix;
  if (anchorDir) {
    const absAnchor = path.resolve(anchorDir);
    if (resolved !== absAnchor && withinPath(resolved, absAnchor)) stopAt = absAnchor;
  }
  const rel = path.relative(stopAt, resolved);
  if (!rel || rel === '.') {
    const { st, err } = lstatBig(resolved);
    return { st, err, exists: Boolean(st), isSymlink: Boolean(st?.isSymbolicLink()), symlinkAt: st?.isSymbolicLink() ? resolved : null };
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = stopAt;
  let lastSt = null;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const { st, err } = lstatBig(cur);
    if (err) return { st: null, err, exists: false, isSymlink: false, symlinkAt: null };
    if (!st) return { st: null, err: null, exists: false, isSymlink: false, symlinkAt: null };
    if (st.isSymbolicLink()) {
      if (stopAt === rootPrefix && isAllowedOsSymlink(cur)) continue;
      return { st, err: null, exists: true, isSymlink: true, symlinkAt: cur };
    }
    lastSt = st;
  }
  return { st: lastSt, err: null, exists: Boolean(lastSt), isSymlink: false, symlinkAt: null };
}

function openclawPackageRoot(env) {
  const bin = which('openclaw', env);
  if (!bin) return null;
  const realBin = realPathSafe(bin);
  if (!realBin) return null;
  let cur = path.dirname(realBin);
  for (let i = 0; i < 4 && cur && cur !== path.dirname(cur); i++) {
    const pkgFile = path.join(cur, 'package.json');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      if (pkg?.name === 'openclaw' || pkg?.name === '@openclaw/cli') return cur;
    } catch {}
    cur = path.dirname(cur);
  }
  return null;
}

function isOpenclawPackagePluginDir(real, pkgRoot) {
  if (!pkgRoot || !withinPath(real, pkgRoot)) return false;
  if (
    withinPath(real, path.join(pkgRoot, 'dist', 'extensions'))
    || withinPath(real, path.join(pkgRoot, 'extensions'))
    || withinPath(real, path.join(pkgRoot, 'dist', 'plugins'))
    || withinPath(real, path.join(pkgRoot, 'plugins'))
    || withinPath(real, path.join(pkgRoot, 'dist', 'plugin-skills'))
    || withinPath(real, path.join(pkgRoot, 'plugin-skills'))
  ) {
    return true;
  }
  let cur = real;
  while (cur && cur !== pkgRoot && withinPath(cur, pkgRoot)) {
    if (lstatBig(path.join(cur, 'openclaw.plugin.json')).st) return true;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return false;
}

function findOpenclawPackageRootForTarget(real) {
  let cur = real;
  for (let i = 0; i < 8 && cur && cur !== path.dirname(cur); i++) {
    const pkgFile = path.join(cur, 'package.json');
    try {
      const st = lstatBig(pkgFile).st;
      if (st && st.isFile() && !st.isSymbolicLink()) {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        if (pkg?.name === 'openclaw' || pkg?.name === '@openclaw/cli') return cur;
      }
    } catch {}
    cur = path.dirname(cur);
  }
  return null;
}

function isStateDirPluginAlias(resolved, stateDir) {
  if (!resolved || !stateDir) return false;
  const stReal = realPathSafe(stateDir) ?? ocRealPath(stateDir);
  const stAbs = path.resolve(stateDir);
  const resAbs = path.resolve(resolved);
  for (const sub of ['plugin-skills', 'extensions', 'plugins']) {
    const subReal = path.join(stReal, sub);
    const subAbs = path.join(stAbs, sub);
    let rel = null;
    if (resAbs !== subReal && withinPath(resAbs, subReal)) {
      rel = path.relative(subReal, resAbs);
    } else if (resAbs !== subAbs && withinPath(resAbs, subAbs)) {
      rel = path.relative(subAbs, resAbs);
    }
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const subDirSt = lstatBig(subReal).st;
    if (!subDirSt || subDirSt.isSymbolicLink() || !subDirSt.isDirectory()) continue;
    let cur = subReal;
    let ok = true;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      const st = lstatBig(cur).st;
      if (!st) { ok = false; break; }
      if (st.isSymbolicLink()) return true;
      if (!st.isDirectory()) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function hasPluginManifestAncestor(real) {
  for (const m of ['openclaw.plugin.json', '.claude-plugin', '.codex-plugin']) {
    if (lstatBig(path.join(real, m)).st) return true;
  }
  const parentDir = path.dirname(real);
  if (parentDir && parentDir !== real && lstatBig(path.join(parentDir, 'openclaw.plugin.json')).st) return true;
  let cur = parentDir;
  for (let i = 0; i < 3 && cur && cur !== path.dirname(cur); i++) {
    if (path.basename(cur) === 'skills') {
      const pluginDir = path.dirname(cur);
      if (pluginDir && pluginDir !== cur && lstatBig(path.join(pluginDir, 'openclaw.plugin.json')).st) return true;
    }
    cur = path.dirname(cur);
  }
  return false;
}

// Explicitly excludes OpenClaw Workshop, plugin, and bundled directories even
// when manually listed in skills.load.extraDirs (2A).
export function isExcludedOpenclawExtraDir(resolved, real, { stateDir = null, env = process.env, excludedBases = null, trustStatePluginAlias = false, pkgRoot: knownPkgRoot = undefined } = {}) {
  const segs = new Set([...resolved.split(path.sep), ...real.split(path.sep)]);
  if (segs.has('workshop-skills')) return 'workshop';
  if (segs.has('openclaw-bundled') || segs.has('bundled-skills')) return 'bundled';
  if (segs.has('openclaw-custodian') || segs.has('custodian-skills')) return 'custodian';
  if (stateDir) {
    const stReal = realPathSafe(stateDir) ?? ocRealPath(stateDir);
    if (withinPath(real, path.join(stReal, 'extensions')) || withinPath(real, path.join(stReal, 'plugins')) || withinPath(real, path.join(stReal, 'plugin-skills')) || withinPath(real, path.join(stReal, 'gbrain'))) return 'plugin';
    if (withinPath(real, path.join(stReal, 'custodian'))) return 'custodian';
    if (withinPath(real, path.join(stReal, 'bundled'))) return 'bundled';
  }
  if (hasPluginManifestAncestor(real)) return 'plugin';
  const pkgRoot = knownPkgRoot !== undefined ? knownPkgRoot : openclawPackageRoot(env);
  if (pkgRoot && withinPath(real, pkgRoot)) {
    if (isOpenclawPackagePluginDir(real, pkgRoot)) return 'plugin';
    if (
      trustStatePluginAlias
      && isStateDirPluginAlias(resolved, stateDir)
      && !withinPath(real, path.join(pkgRoot, 'skills'))
      && !withinPath(real, path.join(pkgRoot, 'dist', 'skills'))
    ) {
      return 'plugin';
    }
    return 'bundled';
  }
  if (trustStatePluginAlias && isStateDirPluginAlias(resolved, stateDir)) {
    const targetPkg = findOpenclawPackageRootForTarget(real);
    if (targetPkg && isOpenclawPackagePluginDir(real, targetPkg)) return 'plugin';
  }
  if (excludedBases) {
    for (const b of excludedBases) {
      if (withinPath(real, b.dir)) return b.kind;
    }
  }
  return null;
}

// Reads a git ref directly from .git/refs or .git/packed-refs without spawning
// git, so an unchanged host save starts zero git processes (2K). Falls back to
// undefined on reftable repos so captureHost uses git rev-parse safely.
export function readGitRefDirect(repoDir, ref) {
  const gitDir = path.join(repoDir, '.git');
  if (fs.existsSync(path.join(gitDir, 'reftable'))) return undefined;
  const loose = path.join(gitDir, ...ref.split('/'));
  try {
    const val = fs.readFileSync(loose, 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(val) ? val : undefined;
  } catch (e) {
    if (e.code !== 'ENOENT') return undefined;
  }
  const packed = path.join(gitDir, 'packed-refs');
  try {
    for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const sp = line.indexOf(' ');
      if (sp === 40 && line.slice(41).trim() === ref) return line.slice(0, 40);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') return undefined;
  }
  return null;
}

// Ensures the per-home random salt exists in $GSKILLS_HOME/private/host-salt
// (0600) and never enters git objects or records.
export function ensureHostSalt(paths) {
  ensurePrivateDir(paths);
  const file = hostSaltFile(paths);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(existing)) return existing;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const salt = crypto.randomBytes(32).toString('hex');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, salt + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return salt;
}

export function rootFingerprint(salt, kind, real) {
  return sha256(salt + '\0' + kind + '\0' + real);
}

// Checks whether a folder lies inside an ancestor git working tree (a root
// inside a larger git repo IS captured and reported as such per 2A).
function isInsideAncestorGit(dir) {
  let cur = dir;
  while (cur && cur !== path.dirname(cur)) {
    if (lstatNum(path.join(cur, '.git')).st) return true;
    cur = path.dirname(cur);
  }
  return false;
}

// Strips JSON5 comments outside string literals without corrupting // or /*
// inside quoted strings.
function stripJson5Comments(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) { out += next; i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

// Extracts $include targets (both scalar strings and arrays) from JSON or JSON5.
function parseConfigIncludes(text) {
  const targets = [];
  const collect = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) collect(item); return; }
    for (const [k, v] of Object.entries(node)) {
      if (k === '$include') {
        const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
        for (const t of list) if (typeof t === 'string' && t.trim()) targets.push(t.trim());
      } else {
        collect(v);
      }
    }
  };
  try {
    collect(JSON.parse(text));
    return targets;
  } catch {
    const stripped = stripJson5Comments(text).replace(/,\s*([}\]])/g, '$1');
    try {
      collect(JSON.parse(stripped));
      return targets;
    } catch {
      const re = /["']?\$include["']?\s*:\s*(?:\[([\s\S]*?)\]|"([^"]+)"|'([^']+)')/g;
      let m;
      while ((m = re.exec(stripped))) {
        if (m[1] !== undefined) {
          const itemRe = /"([^"]+)"|'([^']+)'/g;
          let im;
          while ((im = itemRe.exec(m[1]))) {
            const val = (im[1] || im[2] || '').trim();
            if (val) targets.push(val);
          }
        } else {
          const val = (m[2] || m[3] || '').trim();
          if (val) targets.push(val);
        }
      }
      return targets;
    }
  }
}

// Collects openclaw.json and any recursive $include files (including symlinked
// config files) with their dev, ino, size, mtime_ns, ctime_ns, and sha256 (2I).
function collectConfigFiles(configPath) {
  const out = [];
  const visited = new Set();
  const visit = (filePath, depth) => {
    if (depth > 8) return;
    const resolved = path.resolve(filePath);
    const real = realPathSafe(resolved) ?? ocRealPath(resolved);
    if (visited.has(real)) return;
    visited.add(real);
    const { st, err } = statBig(resolved);
    if (err) {
      out.push({ path: resolved, real, exists: false, unreadable: err.code ?? 'EACCES', dev: null, ino: null, size: null, mtime_ns: null, ctime_ns: null, sha256: null });
      return;
    }
    if (!st || !st.isFile()) {
      out.push({ path: resolved, real, exists: false, dev: null, ino: null, size: null, mtime_ns: null, ctime_ns: null, sha256: null });
      return;
    }
    let data = null;
    try { data = fs.readFileSync(resolved); } catch (e) {
      out.push({ path: resolved, real, exists: true, unreadable: e.code ?? 'EACCES', dev: String(st.dev), ino: String(st.ino), size: Number(st.size), mtime_ns: String(st.mtimeNs), ctime_ns: String(st.ctimeNs), sha256: null });
      return;
    }
    out.push({
      path: resolved,
      real,
      exists: true,
      dev: String(st.dev),
      ino: String(st.ino),
      size: Number(st.size),
      mtime_ns: String(st.mtimeNs),
      ctime_ns: String(st.ctimeNs),
      sha256: sha256(data),
    });
    for (const t of parseConfigIncludes(data.toString('utf8'))) {
      const incPath = path.isAbsolute(t) ? t : path.resolve(path.dirname(resolved), t);
      visit(incPath, depth + 1);
    }
  };
  visit(configPath, 0);
  return out;
}

// Parses JSON from openclaw stdout even when log lines (including bracketed
// prefixes like "[openclaw] ...") precede the JSON payload.
function parseLeadingJson(text) {
  const s = String(text ?? '').trim();
  if (!s) return { ok: false, value: null };
  try { return { ok: true, value: JSON.parse(s) }; } catch {}
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed === 'null') {
      try { return { ok: true, value: JSON.parse(lines.slice(i).join('\n')) }; } catch {}
    }
  }
  return { ok: false, value: null };
}

const openclawJson = (env, questions, timeoutMs) => (askOpenclaw(env, questions, { timeout: timeoutMs }) ?? questions.map(() => null)).map(openclawAnswer);

function openclawAnswer(r) {
  if (!r) return { ok: false, error: 'openclaw is not on PATH' };
  const parsed = parseLeadingJson(r.stdout ?? '');
  const doc = parsed.ok ? parsed.value : null;
  if (r.status !== 0) {
    if (doc?.ok === false && /unset/.test(String(doc.error?.message))) return { ok: true, unset: true, doc: null };
    return { ok: false, status: r.status, error: (r.stderr || r.stdout || 'openclaw failed').trim().slice(0, 300) };
  }
  if (!parsed.ok) return { ok: false, error: 'openclaw returned non-JSON output' };
  return { ok: true, doc };
}

function skippedOpenclawEntry(kind, name, source, agentId) {
  const recoveries = {
    workshop: 'OpenClaw Skill Workshop versions this skill; restore with: openclaw skills workshop restore ' + name,
    'personal-library': 'Managed by OpenClaw personal library revision controls; use the library revision controls to roll back.',
    custodian: 'Managed by OpenClaw custodian; skipped by gskills host capture.',
    plugin: 'Provided by an OpenClaw plugin; manage versions through that plugin.',
    'node-hosted': 'Hosted on a remote node; skipped by gskills host capture.',
    bundled: 'Ships with OpenClaw; upgrade or reinstall OpenClaw to restore it.',
  };
  return {
    name,
    source: source || kind,
    kind,
    agent: agentId,
    recovery: recoveries[kind] ?? 'Managed by OpenClaw; skipped by gskills host capture.',
  };
}

function classifyOpenclawSkippedSource(skill, agentId) {
  const src = String(skill?.source ?? '').toLowerCase();
  const name = String(skill?.name ?? '');
  if (!name) return null;
  if (src.includes('workshop')) return skippedOpenclawEntry('workshop', name, skill.source, agentId);
  if (src.includes('personal-library') || src.includes('library')) return skippedOpenclawEntry('personal-library', name, skill.source, agentId);
  if (src.includes('custodian')) return skippedOpenclawEntry('custodian', name, skill.source, agentId);
  if (src.includes('plugin')) return skippedOpenclawEntry('plugin', name, skill.source, agentId);
  if (src.includes('node')) return skippedOpenclawEntry('node-hosted', name, skill.source, agentId);
  if (skill?.bundled || src.includes('bundled')) return skippedOpenclawEntry('bundled', name, skill.source || 'bundled', agentId);
  return null;
}

function validAbsPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return path.isAbsolute(trimmed) ? trimmed : null;
}

// Looks up the OpenClaw package folder once, so a walk that checks every
// subfolder does not search PATH again for each one.
function withOpenclawPackageRoot(excludeOpts) {
  const opts = excludeOpts ?? {};
  if (opts.pkgRoot !== undefined) return opts;
  return { ...opts, pkgRoot: openclawPackageRoot(opts.env ?? process.env) };
}

// True when a folder counts as custodian only because the path it was reached
// through (a symbolic link alias) holds a custodian folder name. The alias is
// still skipped, but the real folder behind it is not an excluded base.
function excludedOnlyByCustodianAlias(resolved, real, excludedKind, excludeOpts) {
  return excludedKind === 'custodian' && resolved !== real && !isExcludedOpenclawExtraDir(real, real, excludeOpts);
}

// Bounded read-only scan of skill names (frontmatter name or folder basename)
// inside a known directory, used to avoid unnecessary openclaw skills info calls
// for openclaw-extra rows already owned by gskills or a discovered extra root.
function collectOwnedExtraSkillNames(dir, names, { allowDepth0 = true, excludeOpts = null, followSymlinks = false, budget = null } = {}) {
  let rootReal;
  try { rootReal = fs.realpathSync(dir); } catch { return; }
  if (excludeOpts) excludeOpts = withOpenclawPackageRoot(excludeOpts);
  if (excludeOpts && isExcludedOpenclawExtraDir(path.resolve(dir), rootReal, excludeOpts)) return;
  const bestDepth = new Map([[rootReal, 0]]);
  const walk = (curDir, curReal, depth) => {
    if (depth > 0 && excludeOpts && isExcludedOpenclawExtraDir(path.resolve(curDir), curReal, excludeOpts)) return;
    if (depth > 0 || allowDepth0) {
      const text = readSkillHeaderBounded(path.join(curDir, 'SKILL.md'));
      if (text !== null) {
        const nm = parseFrontmatter(text).name?.trim() || path.basename(curDir);
        if (nm) names.add(nm);
        return;
      }
    }
    if (depth >= MAX_HOST_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (budget && --budget.left < 0) return;
      if (e.name === '.git' || DEPENDENCY_DIRS.has(e.name)) continue;
      const child = path.join(curDir, e.name);
      if (e.isSymbolicLink()) {
        if (!followSymlinks) continue;
        try {
          if (!fs.statSync(child).isDirectory()) continue;
        } catch { continue; }
      } else if (!e.isDirectory()) {
        continue;
      }
      let childReal;
      try { childReal = fs.realpathSync(child); } catch { continue; }
      if (excludeOpts && isExcludedOpenclawExtraDir(path.resolve(child), childReal, excludeOpts)) continue;
      const nextDepth = depth + 1;
      const prevDepth = bestDepth.get(childReal);
      if (prevDepth !== undefined && prevDepth <= nextDepth) continue;
      bestDepth.set(childReal, nextDepth);
      walk(child, childReal, nextDepth);
    }
  };
  walk(dir, rootReal, 0);
}

// Names of plugin skills under the state folder. The scan reads at most
// MAX_PLUGIN_ALIAS_ENTRIES folder entries and follows a symbolic link only
// when it sits directly inside plugin-skills, where OpenClaw places its aliases.
const MAX_PLUGIN_ALIAS_ENTRIES = 512;
function collectPluginAliasNames(stateDir) {
  const names = new Set();
  if (!stateDir) return names;
  const stReal = realPathSafe(stateDir) ?? ocRealPath(stateDir);
  const budget = { left: MAX_PLUGIN_ALIAS_ENTRIES };
  for (const sub of ['plugin-skills', 'extensions', 'plugins']) {
    const aliasDir = path.join(stReal, sub);
    const st = lstatBig(aliasDir).st;
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    if (sub === 'plugin-skills') {
      let entries = [];
      try { entries = fs.readdirSync(aliasDir, { withFileTypes: true }); } catch { entries = []; }
      for (const e of entries) {
        if (--budget.left < 0) return names;
        if (!e.name || e.name === '.git' || DEPENDENCY_DIRS.has(e.name)) continue;
        const child = path.join(aliasDir, e.name);
        // Only a folder, or a symbolic link to one, can be a plugin skill alias.
        let childSt = null;
        try { childSt = fs.statSync(child, { throwIfNoEntry: false }); } catch { childSt = null; }
        if (!childSt?.isDirectory()) continue;
        const text = readSkillHeaderBounded(path.join(child, 'SKILL.md'));
        if (text === null) {
          names.add(e.name);
        } else if (e.isSymbolicLink()) {
          const nm = parseFrontmatter(text).name?.trim() || e.name;
          if (nm) names.add(nm);
        }
      }
    }
    // A plugin skill can also sit below its plugin's folder. This walk reads
    // real folders only and never follows a symbolic link.
    collectOwnedExtraSkillNames(aliasDir, names, { allowDepth0: false, followSymlinks: false, budget });
  }
  return names;
}

// Default swappable root finder (2I, 2Q, 2R). Uses only read-only openclaw
// commands with a bounded timeout (default 30s).
export const defaultRootFinder = {
  findRoots({ paths, env, stateDir, timeoutMs = 30_000 }) {
    const ocHome = openclawHomeDir(env);
    const userHome = env.HOME || os.homedir();
    const gskillsReal = realPathSafe(paths.gskills) ?? ocRealPath(paths.gskills);
    const gskillsSkillsReal = realPathSafe(paths.skills) ?? ocRealPath(paths.skills);
    const configPath = openclawConfigPath(env, stateDir);
    const configFiles = collectConfigFiles(configPath);

    // Which folders to save is never decided on an answer from earlier in the run.
    forgetAnswers();
    const [agentsCfgRes, rosterRes, extraRes] = openclawJson(env, [['config', 'get', 'agents', '--json'], ['agents', 'list', '--json'], ['config', 'get', 'skills.load.extraDirs', '--json']], timeoutMs);
    if (!agentsCfgRes.ok) return { ok: false, error: 'openclaw config get agents --json failed: ' + agentsCfgRes.error };
    const agentsCfg = agentsCfgRes.doc ?? {};

    let roster = [];
    if (rosterRes.ok && Array.isArray(rosterRes.doc)) {
      roster = rosterRes.doc.filter((a) => a && typeof a.id === 'string');
    } else if (!rosterRes.ok) {
      return { ok: false, error: 'openclaw agents list --json failed: ' + rosterRes.error };
    }
    if (!roster.length) roster = [{ id: 'main', isDefault: true }];

    if (!extraRes.ok) return { ok: false, error: 'openclaw config get skills.load.extraDirs --json failed: ' + extraRes.error };
    const rawExtraDirs = Array.isArray(extraRes.doc) ? extraRes.doc.filter((d) => typeof d === 'string' && d.trim()) : [];

    const explicitByAgent = new Map();
    if (Array.isArray(agentsCfg?.list)) {
      for (const a of agentsCfg.list) if (a?.id && typeof a.workspace === 'string' && a.workspace.trim()) explicitByAgent.set(a.id, a.workspace.trim());
    }
    if (agentsCfg?.entries && typeof agentsCfg.entries === 'object') {
      for (const [id, a] of Object.entries(agentsCfg.entries)) if (typeof a?.workspace === 'string' && a.workspace.trim()) explicitByAgent.set(id, a.workspace.trim());
    }
    const defaultWsFromCfg = typeof agentsCfg?.defaults?.workspace === 'string' && agentsCfg.defaults.workspace.trim()
      ? agentsCfg.defaults.workspace.trim()
      : null;
    const defaultWsFromEnv = env.OPENCLAW_WORKSPACE_DIR?.trim() || null;

    const workspaceMap = new Map();
    const guardFolders = [{ role: 'OpenClaw state folder', path: stateDir }];
    const addGuard = (role, p) => {
      if (!p) return;
      if (!guardFolders.some((g) => g.path === p)) guardFolders.push({ role, path: p });
    };
    const addWorkspace = (rawWs, agentId) => {
      const resolved = expandWithBase(rawWs, ocHome);
      const real = realPathSafe(resolved) ?? ocRealPath(resolved);
      addGuard('OpenClaw workspace', resolved);
      if (!workspaceMap.has(real)) workspaceMap.set(real, { path: resolved, real, agents: [] });
      const entry = workspaceMap.get(real);
      if (agentId && !entry.agents.includes(agentId)) entry.agents.push(agentId);
    };

    const skippedMap = new Map();
    const excludedBases = [];
    const skillsListWorkspaceByAgent = new Map();
    const unclassifiedExtraByName = new Map();
    let inventoryFailed = false;
    const recordSkipped = (entry, agentIds) => {
      const k = entry.kind + ':' + entry.name;
      if (!skippedMap.has(k)) skippedMap.set(k, { ...entry, agents: [...agentIds] });
      else {
        const existing = skippedMap.get(k);
        for (const aid of agentIds) if (!existing.agents.includes(aid)) existing.agents.push(aid);
      }
    };
    const lists = openclawJson(env, roster.map((a) => ['skills', 'list', '--json', '--agent', a.id]), timeoutMs);
    for (const [i, a] of roster.entries()) {
      const res = lists[i];
      if (!res.ok || !Array.isArray(res.doc?.skills)) {
        inventoryFailed = true;
        continue;
      }
      const listWs = validAbsPath(res.doc?.workspaceDir);
      if (listWs) skillsListWorkspaceByAgent.set(a.id, listWs);
      for (const s of res.doc.skills) {
        const classified = classifyOpenclawSkippedSource(s, a.id);
        if (classified) {
          recordSkipped(classified, [a.id]);
          const rawBase = validAbsPath(s.baseDir) ?? (validAbsPath(s.filePath) ? path.dirname(validAbsPath(s.filePath)) : null);
          if (rawBase) {
            const bReal = realPathSafe(rawBase) ?? ocRealPath(rawBase);
            excludedBases.push({ dir: bReal, kind: classified.kind });
          }
          continue;
        }
        const src = String(s?.source ?? '').toLowerCase();
        const name = typeof s?.name === 'string' ? s.name.trim() : '';
        if (src === 'openclaw-extra' && name) {
          const sBase = validAbsPath(s.baseDir) ?? (validAbsPath(s.filePath) ? path.dirname(validAbsPath(s.filePath)) : null);
          if (sBase) {
            const sReal = realPathSafe(sBase) ?? ocRealPath(sBase);
            if (!withinPath(sReal, gskillsSkillsReal) && !withinPath(sReal, gskillsReal)) {
              const listExcludeOpts = { stateDir, env, excludedBases, trustStatePluginAlias: true };
              const excludedKind = isExcludedOpenclawExtraDir(sBase, sReal, listExcludeOpts);
              if (excludedKind) {
                if (!excludedOnlyByCustodianAlias(sBase, sReal, excludedKind, listExcludeOpts)) {
                  excludedBases.push({ dir: sReal, kind: excludedKind });
                }
                recordSkipped(skippedOpenclawEntry(excludedKind, name, s.source, a.id), [a.id]);
                continue;
              }
            }
          }
          if (!unclassifiedExtraByName.has(name)) unclassifiedExtraByName.set(name, new Set());
          unclassifiedExtraByName.get(name).add(a.id);
        }
      }
    }

    const allAgentIds = new Set(roster.map((a) => a.id));
    for (const id of explicitByAgent.keys()) allAgentIds.add(id);

    for (const id of allAgentIds) {
      const rosterEntry = roster.find((a) => a.id === id);
      const isDefault = Boolean(rosterEntry?.isDefault) || id === 'main';
      const rosterWs = validAbsPath(rosterEntry?.workspace);
      const listWs = skillsListWorkspaceByAgent.get(id) ?? null;
      if (rosterWs) {
        addWorkspace(rosterWs, id);
      } else if (listWs) {
        addWorkspace(listWs, id);
      } else if (explicitByAgent.has(id)) {
        addWorkspace(explicitByAgent.get(id), id);
      } else if (defaultWsFromCfg) {
        addWorkspace(defaultWsFromCfg, id);
      } else if (defaultWsFromEnv) {
        addWorkspace(defaultWsFromEnv, id);
      } else {
        addWorkspace(path.join(stateDir, isDefault ? 'workspace' : 'workspace-' + id), id);
      }
    }

    const candidates = [];
    const extraCandidates = new Set();
    const seenRealDir = new Set();
    const seenSymlinkRaw = new Set();
    const pushCandidate = (kind, rawPath, agents = [], { fromRelativeExtra = false } = {}) => {
      const resolved = path.resolve(rawPath);
      const real = realPathSafe(resolved) ?? ocRealPath(resolved);
      if (kind === 'extra' && withinPath(real, gskillsSkillsReal)) return;
      addGuard('OpenClaw host root (' + kind + ')', resolved);
      if (withinPath(real, gskillsReal)) return;
      if (path.basename(resolved) === 'workshop-skills') {
        if (kind === 'extra') excludedBases.push({ dir: real, kind: 'workshop' });
        return;
      }
      if (kind === 'extra') {
        const rootExcludeOpts = { stateDir, env, excludedBases };
        const excludedKind = isExcludedOpenclawExtraDir(resolved, real, rootExcludeOpts);
        if (excludedKind) {
          // Recorded so a registered parent extraDir never walks into it.
          if (!excludedOnlyByCustodianAlias(resolved, real, excludedKind, rootExcludeOpts)) {
            excludedBases.push({ dir: real, kind: excludedKind });
          }
          return;
        }
      }
      // Check the full ancestor chain from filesystem root (only verified OS
      // system aliases are skipped inside lstatRootPath) so a symlinked parent
      // of an external workspace or extraDir cannot slip through (2A).
      const anchor = null;
      const { st, err, exists, isSymlink, symlinkAt } = lstatRootPath(resolved, anchor);
      const unreadable = err ? (err.code ?? err.message ?? 'EACCES') : null;
      const inventoryQuarantine = kind === 'extra' && inventoryFailed;
      const applyInventoryQuarantine = (target) => {
        if (inventoryQuarantine && !target.quarantined) {
          target.quarantined = true;
          target.quarantine_reason = 'agent skills inventory failed (cannot verify extraDir exclusions)';
        }
      };
      if (isSymlink) {
        if (seenSymlinkRaw.has(resolved)) {
          const prev = candidates.find((c) => c.is_symlink && c.path === resolved);
          if (prev) {
            for (const a of agents) if (!prev.agents.includes(a)) prev.agents.push(a);
            if (kind === 'extra') extraCandidates.add(prev);
            applyInventoryQuarantine(prev);
          }
          return;
        }
        seenSymlinkRaw.add(resolved);
      } else {
        if (seenRealDir.has(real)) {
          const prev = candidates.find((c) => !c.is_symlink && c.real === real);
          if (prev) {
            for (const a of agents) if (!prev.agents.includes(a)) prev.agents.push(a);
            if (kind === 'extra') extraCandidates.add(prev);
            applyInventoryQuarantine(prev);
          }
          return;
        }
        seenRealDir.add(real);
      }
      const entry = {
        kind,
        path: resolved,
        real,
        anchor,
        exists,
        ...(unreadable ? { unreadable } : {}),
        is_symlink: isSymlink,
        ...(symlinkAt ? { symlink_at: symlinkAt } : {}),
        ...(fromRelativeExtra ? { from_relative_extra: true } : {}),
        ...(inventoryQuarantine ? { quarantined: true, quarantine_reason: 'agent skills inventory failed (cannot verify extraDir exclusions)' } : {}),
        dev: st ? String(st.dev) : null,
        ino: st ? String(st.ino) : null,
        in_git_repo: exists && !isSymlink ? isInsideAncestorGit(real) : false,
        agents: [...agents].sort(),
      };
      if (kind === 'extra') extraCandidates.add(entry);
      candidates.push(entry);
    };

    for (const ws of workspaceMap.values()) {
      pushCandidate('workspace', path.join(ws.path, 'skills'), ws.agents);
      pushCandidate('project', path.join(ws.path, '.agents', 'skills'), ws.agents);
    }

    // ~/.agents/skills ONLY when OpenClaw uses its default state folder (2A).
    const defaultStateDir = path.join(userHome, '.openclaw');
    const isDefaultState = !env.OPENCLAW_STATE_DIR?.trim()
      && (!env.OPENCLAW_PROFILE?.trim() || env.OPENCLAW_PROFILE.trim() === 'default')
      && ocRealPath(stateDir) === ocRealPath(defaultStateDir);
    if (isDefaultState) {
      pushCandidate('personal-agents', path.join(userHome, '.agents', 'skills'), []);
    }

    // <stateDir>/skills (managed, ClawHub installs included).
    pushCandidate('managed', path.join(stateDir, 'skills'), []);

    // skills.load.extraDirs except gskills' own. OpenClaw places a relative
    // entry against the working folder of whichever process reads it, so only
    // the running gateway's skills.status says which folder it is (the same
    // rule the installer follows in openclaw.mjs). With no gateway answer, or
    // no folder or several that fit, the entry is recorded as unresolved
    // (partial status) and no folder is captured for it.
    const unresolvedExtraDirs = [];
    const placedRelativeExtraDirs = [];
    const isRelativeDir = (d) => !(path.isAbsolute(d) || d === '~' || d.startsWith('~/'));
    const namedAbsolute = new Set([gskillsSkillsReal]);
    const relEntries = [];
    for (const rawDir of rawExtraDirs) {
      if (!isRelativeDir(rawDir)) {
        const abs = expandWithBase(rawDir, ocHome);
        namedAbsolute.add(realPathSafe(abs) ?? ocRealPath(abs));
      } else {
        const norm = path.normalize(rawDir).replace(/[\\/]+$/, '');
        const namesFolder = norm !== '.' && norm !== '..' && !norm.startsWith('..' + path.sep);
        relEntries.push({ rawDir, norm, namesFolder });
      }
    }
    const absExtraReals = [...namedAbsolute].filter((r) => r !== gskillsSkillsReal);
    let gatewaySkills = null;
    if (relEntries.length) {
      const seenSkill = new Set();
      const collected = [];
      let answered = true;
      for (const a of roster) {
        const [res] = openclawJson(env, [['gateway', 'call', 'skills.status', '--params', JSON.stringify({ agentId: a.id }), '--json']], timeoutMs);
        if (!res.ok || !Array.isArray(res.doc?.skills)) { answered = false; break; }
        for (const s of res.doc.skills) {
          if (s?.source !== 'openclaw-extra' || typeof s.filePath !== 'string' || !path.isAbsolute(s.filePath)) continue;
          const skillDir = path.dirname(s.filePath);
          const skillDirReal = realPathSafe(skillDir) ?? ocRealPath(skillDir);
          const parent = path.dirname(skillDir);
          const parentReal = realPathSafe(parent) ?? ocRealPath(parent);
          if (withinPath(skillDirReal, gskillsReal) || withinPath(skillDirReal, gskillsSkillsReal)) continue;
          if (namedAbsolute.has(skillDirReal)) continue;
          if (isExcludedOpenclawExtraDir(skillDir, skillDirReal, { stateDir, env, excludedBases })) continue;
          if (isExcludedOpenclawExtraDir(parent, parentReal, { stateDir, env, excludedBases })) continue;
          if (seenSkill.has(skillDirReal)) continue;
          seenSkill.add(skillDirReal);
          const ancestors = [];
          let curAnc = skillDir;
          for (let depth = 0; depth <= MAX_HOST_DEPTH; depth++) {
            const curReal = realPathSafe(curAnc) ?? ocRealPath(curAnc);
            if (namedAbsolute.has(curReal) || withinPath(curReal, gskillsReal)) break;
            ancestors.push({ dir: curAnc, real: curReal });
            const up = path.dirname(curAnc);
            if (up === curAnc) break;
            curAnc = up;
          }
          const reachedByAbs = absExtraReals.some((absReal) => reachedByAbsExtraDir(skillDirReal, absReal, MAX_HOST_DEPTH));
          collected.push({ skillDir, skillDirReal, parent, parentReal, ancestors, reachedByAbs });
        }
      }
      if (answered) gatewaySkills = collected;
    }

    // All relative extraDirs in one running gateway share one working directory.
    // Find candidate gateway cwds from skills not directly explained by listed
    // absolute folders or excluded sources, keep only inclusion-maximal cwds
    // (so disjoint groups stay ambiguous instead of higher count outvoting),
    // and place an entry only when every maximal cwd agrees on the same folder.
    const validRelNorms = [...new Set(relEntries.filter((e) => e.namesFolder).map((e) => e.norm))];
    const unplaceableRelNorms = [...new Set(relEntries.filter((e) => !e.namesFolder).map((e) => e.norm))];
    const stripSuffixCwd = (fullDir, norm) => {
      const suffix = path.sep + norm;
      if (!fullDir.endsWith(suffix)) return null;
      return fullDir.slice(0, -suffix.length) || path.sep;
    };
    const makeUnplaceableCwd = (targetDir, unpNorm) => {
      if (unpNorm === '.') return targetDir;
      const segs = unpNorm.split(path.sep).filter(Boolean);
      let upCount = 0;
      while (upCount < segs.length && segs[upCount] === '..') upCount++;
      if (upCount === 0) return null;
      const tail = segs.slice(upCount).join(path.sep);
      const base = tail ? stripSuffixCwd(targetDir, tail) : targetDir;
      if (!base) return null;
      const synthSeg = '__gskills_unplaceable_' + sha256(unpNorm).slice(0, 8) + '__';
      return path.join(base, ...Array(upCount).fill(synthSeg));
    };
    const placedByNorm = new Map();
    const ambiguousNorms = new Set();
    const unplaceableConflictNorms = new Set();
    if (gatewaySkills && validRelNorms.length) {
      const primarySkills = gatewaySkills.filter((s) => !s.reachedByAbs);
      const evidenceSkills = primarySkills.length > 0 ? primarySkills : gatewaySkills;
      const cwdCandidates = new Set();
      for (const s of evidenceSkills) {
        for (const norm of validRelNorms) {
          for (const anc of s.ancestors) {
            const c = stripSuffixCwd(anc.dir, norm);
            if (c) cwdCandidates.add(c);
          }
        }
        for (const unpNorm of unplaceableRelNorms) {
          for (const anc of s.ancestors) {
            const u = makeUnplaceableCwd(anc.dir, unpNorm);
            if (u) cwdCandidates.add(u);
          }
        }
      }
      const cwdPlacements = [];
      for (const cwd of cwdCandidates) {
        const map = new Map();
        const explained = new Set();
        const unplaceableExplained = new Set();
        for (const unpNorm of unplaceableRelNorms) {
          const target = path.resolve(cwd, unpNorm);
          const targetReal = realPathSafe(target) ?? ocRealPath(target);
          if (namedAbsolute.has(targetReal)) continue;
          if (withinPath(targetReal, gskillsReal) || withinPath(targetReal, gskillsSkillsReal)) continue;
          if (path.basename(target) === 'workshop-skills') continue;
          if (isExcludedOpenclawExtraDir(target, targetReal, { stateDir, env, excludedBases })) continue;
          for (let i = 0; i < evidenceSkills.length; i++) {
            const s = evidenceSkills[i];
            if (s.ancestors.some((anc) => anc.real === targetReal)) {
              explained.add(i);
              unplaceableExplained.add(i);
            }
          }
        }
        for (const norm of validRelNorms) {
          const target = path.resolve(cwd, norm);
          const targetReal = realPathSafe(target) ?? ocRealPath(target);
          if (namedAbsolute.has(targetReal)) continue;
          if (withinPath(targetReal, gskillsReal) || withinPath(targetReal, gskillsSkillsReal)) continue;
          if (path.basename(target) === 'workshop-skills') continue;
          if (isExcludedOpenclawExtraDir(target, targetReal, { stateDir, env, excludedBases })) continue;
          let matched = 0;
          for (let i = 0; i < evidenceSkills.length; i++) {
            const s = evidenceSkills[i];
            if (s.ancestors.some((anc) => anc.real === targetReal)) {
              explained.add(i);
              matched++;
            }
          }
          if (matched > 0) map.set(norm, { path: target, real: targetReal });
        }
        if (explained.size > 0) {
          cwdPlacements.push({ cwd, explained, map, unplaceableExplained });
        }
      }
      const isStrictSuperset = (sup, sub) => {
        if (sup.size <= sub.size) return false;
        for (const idx of sub) if (!sup.has(idx)) return false;
        return true;
      };
      const best = cwdPlacements.filter(
        (a) => !cwdPlacements.some((b) => isStrictSuperset(b.explained, a.explained))
      );
      for (const b of best) {
        for (const norm of validRelNorms) {
          if (b.map.has(norm)) continue;
          const target = path.resolve(b.cwd, norm);
          const targetReal = realPathSafe(target) ?? ocRealPath(target);
          if (namedAbsolute.has(targetReal)) continue;
          if (withinPath(targetReal, gskillsReal) || withinPath(targetReal, gskillsSkillsReal)) continue;
          if (path.basename(target) === 'workshop-skills') continue;
          if (isExcludedOpenclawExtraDir(target, targetReal, { stateDir, env, excludedBases })) continue;
          if (gatewaySkills.some((s) => s.ancestors.some((anc) => anc.real === targetReal))) {
            b.map.set(norm, { path: target, real: targetReal });
          }
        }
      }
      for (const norm of validRelNorms) {
        const distinctReals = new Set();
        let chosen = null;
        let missedBySomeBest = false;
        let missedOnlyByUnplaceable = true;
        for (const b of best) {
          const hit = b.map.get(norm);
          if (!hit) {
            missedBySomeBest = true;
            if (b.unplaceableExplained.size === 0) missedOnlyByUnplaceable = false;
            continue;
          }
          distinctReals.add(hit.real);
          chosen = hit;
        }
        if (distinctReals.size === 1 && !missedBySomeBest && chosen) {
          placedByNorm.set(norm, chosen);
        } else if (distinctReals.size > 1) {
          ambiguousNorms.add(norm);
        } else if (distinctReals.size === 1 && missedBySomeBest) {
          if (missedOnlyByUnplaceable) unplaceableConflictNorms.add(norm);
          else ambiguousNorms.add(norm);
        }
      }
    }

    for (const rawDir of rawExtraDirs) {
      if (!isRelativeDir(rawDir)) {
        pushCandidate('extra', expandWithBase(rawDir, ocHome), []);
        continue;
      }
      const norm = path.normalize(rawDir).replace(/[\\/]+$/, '');
      const namesFolder = norm !== '.' && norm !== '..' && !norm.startsWith('..' + path.sep);
      const hit = gatewaySkills && namesFolder ? placedByNorm.get(norm) : null;
      if (hit) {
        placedRelativeExtraDirs.push({
          id: sha256(rawDir).slice(0, 12),
          path: hit.path,
          real: hit.real,
        });
        pushCandidate('extra', hit.path, [], { fromRelativeExtra: true });
        continue;
      }
      unresolvedExtraDirs.push({
        id: sha256(rawDir).slice(0, 12),
        reason: !namesFolder
          ? 'relative skills.load.extraDirs entry names no folder by the end of its path'
          : !gatewaySkills
            ? 'no running gateway answered to say where it loads this relative skills.load.extraDirs entry from'
            : unplaceableConflictNorms.has(norm)
              ? 'an unplaceable relative skills.load.extraDirs entry (. or ..) can explain the same skills, so this entry cannot be placed uniquely'
              : ambiguousNorms.has(norm)
                ? 'the running gateway loads skills from several folders that fit this relative skills.load.extraDirs entry'
                : 'the running gateway loads no skill from a folder that fits this relative skills.load.extraDirs entry',
      });
    }

    // Disambiguate remaining unowned openclaw-extra rows selectively via
    // openclaw skills info (e.g. bundled plugin skills under
    // <stateDir>/plugin-skills or <stateDir>/extensions reported as
    // openclaw-extra), without inferring paths from list JSON.
    if (unclassifiedExtraByName.size > 0) {
      const ownedExtraNames = new Set();
      const pluginAliasNames = collectPluginAliasNames(stateDir);
      // gskills mine link --load places symbolic links here, so follow them
      // (only in gskills' own skills folder) or each one costs a skills info call.
      collectOwnedExtraSkillNames(paths.skills, ownedExtraNames, { allowDepth0: false, followSymlinks: true });
      for (const c of extraCandidates) {
        if (c.exists && !c.is_symlink) {
          collectOwnedExtraSkillNames(c.path, ownedExtraNames, {
            allowDepth0: true,
            excludeOpts: { stateDir, env, excludedBases },
            followSymlinks: false,
          });
        }
      }
      const MAX_EXTRA_INFO_PROBES = 64;
      const batchBudgetMs = Math.min(60_000, Math.max(1_000, timeoutMs));
      const batchDeadline = Date.now() + batchBudgetMs;
      const unowned = [...unclassifiedExtraByName].filter(([name]) => !ownedExtraNames.has(name) || pluginAliasNames.has(name));
      const infos = [];
      while (infos.length < Math.min(unowned.length, MAX_EXTRA_INFO_PROBES)) {
        const remainingMs = batchDeadline - Date.now();
        if (remainingMs <= 0) break;
        const next = unowned.slice(infos.length, Math.min(infos.length + OPENCLAW_AT_ONCE, MAX_EXTRA_INFO_PROBES));
        infos.push(...openclawJson(env, next.map(([name, agentIds]) => ['skills', 'info', name, '--json', '--agent', [...agentIds][0]]), Math.min(timeoutMs, remainingMs)));
      }
      if (infos.length < unowned.length) inventoryFailed = true;
      for (const [i, infoRes] of infos.entries()) {
        const [name, agentIds] = unowned[i];
        const firstAgent = [...agentIds][0];
        if (!infoRes.ok || !infoRes.doc || typeof infoRes.doc !== 'object') {
          inventoryFailed = true;
          continue;
        }
        const infoBase = validAbsPath(infoRes.doc.baseDir)
          ?? (validAbsPath(infoRes.doc.filePath) ? path.dirname(validAbsPath(infoRes.doc.filePath)) : null);
        const baseReal = infoBase ? (realPathSafe(infoBase) ?? ocRealPath(infoBase)) : null;
        if (baseReal && (withinPath(baseReal, gskillsSkillsReal) || withinPath(baseReal, gskillsReal))) continue;
        const infoClassified = classifyOpenclawSkippedSource({ ...infoRes.doc, name }, firstAgent);
        if (infoClassified) {
          if (baseReal) excludedBases.push({ dir: baseReal, kind: infoClassified.kind });
          recordSkipped(infoClassified, agentIds);
          continue;
        }
        if (!infoBase) continue;
        const infoExcludeOpts = { stateDir, env, excludedBases, trustStatePluginAlias: true };
        const excludedKind = isExcludedOpenclawExtraDir(infoBase, baseReal, infoExcludeOpts);
        if (excludedKind) {
          if (!excludedOnlyByCustodianAlias(infoBase, baseReal, excludedKind, infoExcludeOpts)) {
            excludedBases.push({ dir: baseReal, kind: excludedKind });
          }
          recordSkipped(skippedOpenclawEntry(excludedKind, name, infoRes.doc.source || 'openclaw-extra', firstAgent), agentIds);
        }
      }
    }

    if (inventoryFailed) {
      for (const c of extraCandidates) {
        if (!c.quarantined) {
          c.quarantined = true;
          c.quarantine_reason = 'agent skills inventory failed (cannot verify extraDir exclusions)';
        }
      }
    }

    return {
      ok: true,
      setup: { ...setupRecord(env, stateDir), env: envSnapshot(env) },
      config_files: configFiles,
      workspaces: [...workspaceMap.values()].map((w) => w.path),
      guard_folders: guardFolders,
      roots: candidates,
      unresolved_extra_dirs: unresolvedExtraDirs,
      placed_relative_extra_dirs: placedRelativeExtraDirs,
      excluded_bases: [...new Set(excludedBases.map((b) => b.dir))].sort(),
      inventory_failed: inventoryFailed,
      skipped_openclaw: [...skippedMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  },
};

export function readHostRecords(g, { hasRef = null, ref = null } = {}) {
  const empty = () => ({ schema: HOST_SCHEMA, roots: {}, next_index: { workspace: 1, project: 1, extra: 1 }, skills: {} });
  if (!g) return empty();
  const targetRef = ref || HOST_RECORDS;
  const refExists = ref ? true : (hasRef === null ? Boolean(g.rev(HOST_RECORDS)) : Boolean(hasRef));
  if (!refExists) return empty();
  const r = g.git(['cat-file', 'blob', targetRef + ':records.json']);
  if (r.status !== 0) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not read existing host capture records from ' + HOST_RECORDS + ': ' + (r.stderr || r.stdout || 'git cat-file failed').trim().slice(0, 200), {
      fix: 'Check repository integrity with git fsck in ' + g.repo + ', then run gskills mine save again',
      recovery: 'Existing host history and records were left untouched.',
    });
  }
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch (e) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Existing host capture records in ' + HOST_RECORDS + ' are not valid JSON: ' + e.message, {
      fix: 'Check repository integrity with git fsck in ' + g.repo + ', then run gskills mine save again',
      recovery: 'Existing host history and records were left untouched.',
    });
  }
  if (!doc || typeof doc !== 'object') {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Existing host capture records in ' + HOST_RECORDS + ' have an unexpected shape.', {
      fix: 'Check repository integrity with git fsck in ' + g.repo + ', then run gskills mine save again',
      recovery: 'Existing host history and records were left untouched.',
    });
  }
  return {
    schema: HOST_SCHEMA,
    roots: doc.roots && typeof doc.roots === 'object' ? { ...doc.roots } : {},
    next_index: {
      workspace: Number(doc.next_index?.workspace) || 1,
      project: Number(doc.next_index?.project) || 1,
      extra: Number(doc.next_index?.extra) || 1,
    },
    skills: doc.skills && typeof doc.skills === 'object' ? { ...doc.skills } : {},
  };
}

// Assigns neutral, stable labels in first-seen order, NEVER reusing a label for
// a different real path (including singleton kinds if a different path appears),
// and matching by salted fingerprint so a lost host-roots.json rebuilds the
// exact same labels (2J).
function assignRootLabels(discoveredRoots, { salt, prevRoots = [], hostRecs = null }) {
  const byFingerprint = new Map();
  const usedLabels = new Set();
  const nextIndex = {
    workspace: Number(hostRecs?.next_index?.workspace) || 1,
    project: Number(hostRecs?.next_index?.project) || 1,
    extra: Number(hostRecs?.next_index?.extra) || 1,
  };

  for (const [label, meta] of Object.entries(hostRecs?.roots ?? {})) {
    usedLabels.add(label);
    if (meta?.fingerprint) byFingerprint.set(meta.kind + ':' + meta.fingerprint, label);
    const m = /^(workspace|project|extra)-(\d+)$/.exec(label);
    if (m) nextIndex[m[1]] = Math.max(nextIndex[m[1]], Number(m[2]) + 1);
  }
  for (const r of prevRoots) {
    if (!r?.label) continue;
    usedLabels.add(r.label);
    if (r.fingerprint) byFingerprint.set(r.kind + ':' + r.fingerprint, r.label);
    const m = /^(workspace|project|extra)-(\d+)$/.exec(r.label);
    if (m) nextIndex[m[1]] = Math.max(nextIndex[m[1]], Number(m[2]) + 1);
  }

  const symlinkCanonicalPath = (p) => {
    const abs = path.resolve(p);
    const parentReal = realPathSafe(path.dirname(abs)) ?? ocRealPath(path.dirname(abs));
    return path.join(parentReal, path.basename(abs));
  };

  const labeled = discoveredRoots.map((r) => {
    const fp = rootFingerprint(salt, r.kind, r.is_symlink ? symlinkCanonicalPath(r.path) : r.real);
    let label = byFingerprint.get(r.kind + ':' + fp);
    if (!label) {
      if (SINGLETON_KINDS.has(r.kind)) {
        if (!usedLabels.has(r.kind)) {
          label = r.kind;
        } else {
          let n = 2;
          while (usedLabels.has(r.kind + '-' + n)) n++;
          label = r.kind + '-' + n;
        }
      } else {
        let n = nextIndex[r.kind] ?? 1;
        while (usedLabels.has(r.kind + '-' + n)) n++;
        label = r.kind + '-' + n;
        nextIndex[r.kind] = n + 1;
      }
      usedLabels.add(label);
      byFingerprint.set(r.kind + ':' + fp, label);
    }
    return {
      ...r,
      label,
      fingerprint: fp,
      quarantined: Boolean(r.quarantined),
      quarantine_reason: r.quarantine_reason ?? null,
    };
  });

  return { roots: labeled, nextIndex };
}

export function readHostRoots(paths) {
  const file = hostRootsFile(paths);
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { status: 'missing', doc: null };
    return { status: 'corrupt', doc: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { status: 'corrupt', doc: null };
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema !== HOST_SCHEMA
      || !Array.isArray(doc.roots) || !doc.setup || typeof doc.setup !== 'object' || Array.isArray(doc.setup)) {
      return { status: 'corrupt', doc: null };
    }
    for (const r of doc.roots) {
      if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.path !== 'string' || !path.isAbsolute(r.path)) {
        return { status: 'corrupt', doc: null };
      }
      if (r.real !== undefined && (typeof r.real !== 'string' || !path.isAbsolute(r.real))) {
        return { status: 'corrupt', doc: null };
      }
    }
    return { status: 'ok', doc };
  } catch {
    return { status: 'corrupt', doc: null };
  }
}

export function writeHostRoots(paths, doc) {
  ensurePrivateDir(paths);
  writeJson(hostRootsFile(paths), { schema: HOST_SCHEMA, ...doc }, 0o600);
}

// Builds the write-guard folder list from host-roots.json (or a findRoots
// result) so saves guard OpenClaw's state folder, every workspace root, and
// every host root without invoking openclaw commands per save (2I).
export function hostGuardFolders(doc) {
  if (!doc) return [];
  const folders = [];
  const seen = new Set();
  const add = (role, p) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    folders.push({ role, path: p });
  };
  if (doc.setup?.state_dir) add('OpenClaw state folder', doc.setup.state_dir);
  for (const ws of doc.workspaces ?? []) add('OpenClaw workspace', ws);
  for (const gf of doc.guard_folders ?? []) add(gf.role ?? 'OpenClaw folder', gf.path);
  for (const r of doc.roots ?? []) {
    add('OpenClaw host root (' + (r.label ?? r.kind ?? 'root') + ')', r.path);
  }
  return folders;
}

// Best-effort workspace extraction from config files (including JSON5/$include)
// for pre-lock overlap refusal when host-roots.json does not exist yet.
function prelockConfigWorkspaces(env, configPath) {
  const ocHome = openclawHomeDir(env);
  const direct = configFileWorkspaces(env, configPath);
  if (Array.isArray(direct)) return direct;
  const out = [];
  for (const cf of collectConfigFiles(configPath)) {
    if (!cf.exists || cf.unreadable) continue;
    let text = '';
    try { text = fs.readFileSync(cf.path, 'utf8'); } catch { continue; }
    const stripped = stripJson5Comments(text);
    const re = /["']?workspace["']?\s*:\s*(?:"([^"]+)"|'([^']+)')/g;
    let m;
    while ((m = re.exec(stripped))) {
      const raw = (m[1] || m[2] || '').trim();
      if (raw) out.push({ role: 'OpenClaw workspace', path: expandWithBase(raw, ocHome) });
    }
  }
  return out;
}

// Pre-write overlap guard: refuses GSKILLS_HOME overlapping OpenClaw's state
// folder, OPENCLAW_WORKSPACE_DIR, installed OpenClaw setup folders, configured
// workspaces in openclaw.json, or any already-recorded workspace/root BEFORE
// creating private/, host-salt, host-roots.json, or any lock file.
export function refuseHostOverlap(paths, env, existingDoc = null, expectedSetup = null) {
  const folders = [];
  const seen = new Set();
  const add = (role, p) => {
    if (typeof p !== 'string' || !p || seen.has(p)) return;
    seen.add(p);
    folders.push({ role, path: p });
  };
  const stateDir = openclawStateDir(env);
  if (stateDir) {
    add('OpenClaw state folder', stateDir);
    add('OpenClaw default workspace', path.join(stateDir, 'workspace'));
  }
  if (env.OPENCLAW_WORKSPACE_DIR?.trim()) {
    add('OpenClaw workspace', expandWithBase(env.OPENCLAW_WORKSPACE_DIR.trim(), openclawHomeDir(env)));
  }
  if (expectedSetup?.state_dir) add('OpenClaw state folder', expectedSetup.state_dir);
  for (const f of expectedSetup?.folders ?? []) {
    if (typeof f === 'string') add('OpenClaw folder', f);
    else if (f?.path) add(f.role ?? 'OpenClaw folder', f.path);
  }
  let doc = existingDoc;
  if (!doc) {
    const res = readHostRoots(paths);
    if (res.status === 'ok') doc = res.doc;
  }
  if (doc) {
    for (const f of hostGuardFolders(doc)) add(f.role, f.path);
  }
  if (stateDir) {
    const configPath = openclawConfigPath(env, stateDir);
    const wsList = prelockConfigWorkspaces(env, configPath);
    const wsPaths = [];
    for (const ws of wsList) {
      const p = typeof ws === 'string' ? ws : ws?.path;
      if (p) {
        add(typeof ws === 'string' ? 'OpenClaw workspace' : (ws.role ?? 'OpenClaw workspace'), p);
        wsPaths.push(p);
      }
    }
    const ocHome = openclawHomeDir(env);
    const gskillsSkillsReal = realPathSafe(paths.skills) ?? ocRealPath(paths.skills);
    const extractExtraDirs = (text) => {
      const dirs = [];
      const collect = (node) => {
        if (Array.isArray(node?.skills?.load?.extraDirs)) {
          for (const d of node.skills.load.extraDirs) if (typeof d === 'string' && d.trim()) dirs.push(d.trim());
        }
      };
      try { collect(JSON.parse(text)); return dirs; } catch {}
      const stripped = stripJson5Comments(text).replace(/,\s*([}\]])/g, '$1');
      try { collect(JSON.parse(stripped)); return dirs; } catch {}
      const re = /["']?extraDirs["']?\s*:\s*\[([\s\S]*?)\]/g;
      let m;
      while ((m = re.exec(stripped))) {
        const itemRe = /"([^"]+)"|'([^']+)'/g;
        let im;
        while ((im = itemRe.exec(m[1]))) {
          const val = (im[1] || im[2] || '').trim();
          if (val) dirs.push(val);
        }
      }
      return dirs;
    };
    for (const cf of collectConfigFiles(configPath)) {
      if (!cf.exists || cf.unreadable) continue;
      let text = '';
      try { text = fs.readFileSync(cf.path, 'utf8'); } catch { continue; }
      for (const rawDir of extractExtraDirs(text)) {
        const candidates = [];
        if (path.isAbsolute(rawDir) || rawDir === '~' || rawDir.startsWith('~/')) {
          candidates.push(expandWithBase(rawDir, ocHome));
        } else {
          candidates.push(path.resolve(path.dirname(cf.path), rawDir));
          for (const ws of wsPaths) candidates.push(path.resolve(ws, rawDir));
        }
        for (const cand of candidates) {
          const candReal = realPathSafe(cand) ?? ocRealPath(cand);
          if (candReal === gskillsSkillsReal) continue;
          add('OpenClaw extra skills folder', cand);
        }
      }
    }
  }
  refuseOverlap(paths.gskills, folders);
}

function isRemovalOrIdentityQuarantine(reason) {
  return (
    reason === 'root removed' ||
    reason === 'root disappeared during walk' ||
    reason === 'root missing while recorded skills exist' ||
    reason === 'root missing during host-roots rebuild (recorded skills exist)' ||
    (typeof reason === 'string' && reason.startsWith('root identity changed'))
  );
}

export function checkSetupMismatch(setup, env) {
  if (!setup) return { mismatch: false, reasons: [] };
  const stateDir = openclawStateDir(env);
  const configPath = openclawConfigPath(env, stateDir);
  const stateReal = ocRealPath(stateDir);
  const configReal = ocRealPath(configPath);
  const reasons = [];

  if (setup.state_dir && ocRealPath(setup.state_dir) !== stateReal) {
    reasons.push('different OpenClaw state folder');
  }
  if (setup.state_dir_real && stateReal !== setup.state_dir_real) {
    reasons.push('OpenClaw state folder link changed');
  }
  if (setup.config_path && ocRealPath(setup.config_path) !== configReal) {
    reasons.push('different OpenClaw config selector');
  }
  if (setup.config_real && configReal !== setup.config_real) {
    reasons.push('OpenClaw config file identity changed');
  }
  if (setup.env) {
    const userHome = env?.HOME || os.homedir();
    const storedOcHome = setup.env.OPENCLAW_HOME
      ? expandWithBase(String(setup.env.OPENCLAW_HOME).trim(), userHome)
      : userHome;
    const curEnv = envSnapshot(env);
    for (const k of ENV_ROOT_KEYS) {
      const storedRaw = setup.env[k] ? String(setup.env[k]).trim() : null;
      const isLegacyRel = Boolean(storedRaw && !path.isAbsolute(storedRaw) && storedRaw !== '~' && !storedRaw.startsWith('~/'));
      let storedNorm = normalizePathEnvVal(k, storedRaw, userHome, storedOcHome);
      if (isLegacyRel && k === 'OPENCLAW_STATE_DIR' && setup.state_dir) storedNorm = path.resolve(setup.state_dir);
      if (isLegacyRel && k === 'OPENCLAW_CONFIG_PATH' && setup.config_path) storedNorm = path.resolve(setup.config_path);
      if (storedNorm !== curEnv[k]) {
        reasons.push(k + ' changed');
      }
    }
  }
  return { mismatch: reasons.length > 0, reasons };
}

export function sameRealOpenclawSetup(setup, env) {
  if (!setup) return false;
  const stateDir = openclawStateDir(env);
  const configPath = openclawConfigPath(env, stateDir);
  const stateReal = ocRealPath(stateDir);
  const configReal = ocRealPath(configPath);
  const storedStateReal = setup.state_dir_real || (setup.state_dir ? ocRealPath(setup.state_dir) : null);
  const storedConfigReal = setup.config_real || (setup.config_path ? ocRealPath(setup.config_path) : null);
  if (!storedStateReal || stateReal !== storedStateReal) return false;
  if (storedConfigReal && configReal !== storedConfigReal) return false;
  return true;
}

// Checks whether host-roots.json is stale against current setup/env, config
// file identities/digests, and candidate root stats (2I).
export function checkHostRootsStale(doc, env) {
  const { mismatch: setupMismatch, reasons } = checkSetupMismatch(doc.setup, env);
  const changedRoots = [];
  let cutoffNs = null;
  if (doc.refreshed_cutoff_ns !== undefined && doc.refreshed_cutoff_ns !== null && doc.refreshed_cutoff_ns !== '') {
    try { cutoffNs = BigInt(doc.refreshed_cutoff_ns); } catch { cutoffNs = null; }
  }

  let configChanged = false;
  if (doc.roots_policy_gen !== ROOTS_POLICY_GEN || !Array.isArray(doc.excluded_bases)) {
    // Written under older root discovery rules (no exclusion list): discover
    // again before trusting its roots.
    configChanged = true;
    reasons.push('host root discovery rules changed');
  }
  for (const cf of doc.config_files ?? []) {
    if (cf.unreadable || (cf.exists && !cf.sha256)) {
      configChanged = true;
      reasons.push('config previously unreadable');
      continue;
    }
    const { st, err } = statBig(cf.path);
    if (err) { configChanged = true; reasons.push('config unreadable'); continue; }
    const exists = Boolean(st?.isFile());
    if (exists !== Boolean(cf.exists)) {
      configChanged = true;
      reasons.push('config file appeared or disappeared');
      continue;
    }
    if (!exists) continue;
    const sameStat = Boolean(
      cutoffNs !== null &&
      String(st.dev) === cf.dev &&
      String(st.ino) === cf.ino &&
      Number(st.size) === cf.size &&
      String(st.mtimeNs) === cf.mtime_ns &&
      String(st.ctimeNs) === cf.ctime_ns &&
      st.mtimeNs < cutoffNs &&
      st.ctimeNs < cutoffNs
    );
    if (!sameStat) {
      let digest = null;
      try { digest = sha256(fs.readFileSync(cf.path)); } catch { configChanged = true; reasons.push('config read failed'); continue; }
      if (digest !== cf.sha256) {
        configChanged = true;
        reasons.push('config content changed');
      }
    }
  }

  const restoredRoots = [];
  for (const r of doc.roots ?? []) {
    const { st, err, exists, isSymlink } = lstatRootPath(r.path, r.anchor ?? null);
    if (err) {
      changedRoots.push({ label: r.label, reason: 'unreadable (' + (err.code ?? 'error') + ')' });
      continue;
    }
    if (r.unreadable && !err) {
      changedRoots.push({ label: r.label, reason: exists ? 'root appeared' : 'root readable' });
      continue;
    }
    if (exists !== Boolean(r.exists)) {
      changedRoots.push({ label: r.label, reason: exists ? 'root appeared' : 'root removed' });
      continue;
    }
    if (!exists) continue;
    if (isSymlink !== Boolean(r.is_symlink)) {
      changedRoots.push({ label: r.label, reason: 'root symlink state changed' });
      continue;
    }
    if (String(st.dev) !== r.dev || String(st.ino) !== r.ino) {
      changedRoots.push({ label: r.label, reason: 'root identity changed (replaced or remounted)' });
      continue;
    }
    if (r.quarantined && isRemovalOrIdentityQuarantine(r.quarantine_reason)) {
      restoredRoots.push(r.label);
    }
  }

  const hasQuarantined = (doc.roots ?? []).some((r) => Boolean(r.quarantined));
  const hasOfflineQuarantine = (doc.roots ?? []).some((r) => Boolean(r.quarantined) && !isRemovalOrIdentityQuarantine(r.quarantine_reason));
  const stale = setupMismatch || configChanged || changedRoots.length > 0 || hasQuarantined;
  return {
    stale,
    code: stale ? 'GSKILLS_MINE_HOST_ROOTS_STALE' : null,
    setupMismatch,
    configChanged,
    changedRoots,
    restoredRoots,
    hasQuarantined,
    hasOfflineQuarantine,
    reasons,
  };
}

// Ownership check before taking the lock (2K). Fails closed on EACCES/EPERM,
// checks paths.mine itself, and checks parent of GSKILLS_HOME ONLY when
// GSKILLS_HOME itself does not exist yet (so root-owned /opt or /tmp parents
// never falsely block an existing user-owned GSKILLS_HOME).
export function checkHostOwnership(paths, { currentUid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  if (currentUid === null) return;
  const checkDir = (dir, label) => {
    const { st, err } = lstatNum(dir);
    if (err) {
      throw new GskillsError('GSKILLS_MINE_HOST_WRONG_USER', label + ' (' + dir + ') cannot be inspected (' + (err.code ?? err.message) + '). Nothing was changed.', {
        fix: 'Run this command as the user that owns ' + dir + ' and check its permissions',
        context: { path: dir, code: err.code ?? 'EACCES', actual_uid: currentUid },
      });
    }
    if (!st) return null;
    if (st.uid !== currentUid) {
      throw new GskillsError('GSKILLS_MINE_HOST_WRONG_USER', label + ' (' + dir + ') is owned by uid ' + st.uid + ', but this command is running as uid ' + currentUid + '. Nothing was changed.', {
        fix: 'Run this command as the user that owns ' + dir + ' (uid ' + st.uid + ')',
        context: { path: dir, expected_uid: st.uid, actual_uid: currentUid },
      });
    }
    if (st.isSymbolicLink()) {
      // A link's own owner says nothing about the folder gskills writes into.
      let target = null;
      try { target = fs.statSync(dir); } catch (e) {
        throw new GskillsError('GSKILLS_MINE_HOST_WRONG_USER', label + ' (' + dir + ') is a link whose target cannot be inspected (' + (e.code ?? e.message) + '). Nothing was changed.', {
          fix: 'Point ' + dir + ' at a folder you own, or replace the link with a real folder',
          context: { path: dir, code: e.code ?? 'EACCES', actual_uid: currentUid },
        });
      }
      if (target.uid !== currentUid) {
        throw new GskillsError('GSKILLS_MINE_HOST_WRONG_USER', label + ' (' + dir + ') is a link to a folder owned by uid ' + target.uid + ', but this command is running as uid ' + currentUid + '. Nothing was changed.', {
          fix: 'Run this command as the user that owns the folder ' + dir + ' points at (uid ' + target.uid + '), or point it at a folder you own',
          context: { path: dir, expected_uid: target.uid, actual_uid: currentUid },
        });
      }
    }
    return st;
  };
  const homeSt = checkDir(paths.gskills, 'GSKILLS_HOME');
  if (!homeSt) {
    checkDir(path.dirname(paths.gskills), 'The parent of GSKILLS_HOME');
  }
  const mineSt = checkDir(paths.mine, 'The mine repository folder');
  if (mineSt) {
    checkDir(path.join(paths.mine, '.git'), 'The mine repository');
  }
}

// Refreshes host-roots.json from the root finder (2I) and preserves/rebuilds
// neutral labels from host-records when host-roots.json was lost (2J).
// Enforces refuseOverlap BEFORE creating private/, host-salt, or host-roots.json.
// When preserveQuarantine is true (automatic refreshes during save), roots that
// disappeared or changed identity remain quarantined with their prior identity
// preserved so retries never collapse quarantine into 2-absent deletion.
// Note: automatic refreshes during save pass preserveQuarantine: true so
// removed or replaced roots stay quarantined until explicit operator refresh
// (preserveQuarantine: false, wired to gskills mine host refresh in PR 12a-2).
function applyPreserveQuarantine(roots, prevDoc, hostRecs, { preserveQuarantine = false } = {}) {
  // Never let a rebuild of lost/corrupt host-roots.json classify an absent root
  // that already holds active recorded skills as cleanly walked (prevents
  // 2-absent deletion on an unmounted volume).
  const activeRecordedRoots = new Set();
  for (const [k, v] of Object.entries(hostRecs?.skills ?? {})) {
    if (v?.deleted_at) continue;
    const m = /^host\/([^/]+)\//.exec(k);
    if (m) activeRecordedRoots.add(m[1]);
  }
  if (!prevDoc || preserveQuarantine) {
    for (const r of roots) {
      if (!r.exists && !r.unreadable && activeRecordedRoots.has(r.label)) {
        r.quarantined = true;
        r.quarantine_reason = 'root missing during host-roots rebuild (recorded skills exist)';
      }
    }
  }
  if (!preserveQuarantine || !prevDoc?.roots?.length) return;
  const prevByLabel = new Map(prevDoc.roots.map((r) => [r.label, r]));
  for (const r of roots) {
    const prev = prevByLabel.get(r.label);
    if (!prev) continue;
    if (r.unreadable) {
      if (prev.exists) {
        r.exists = prev.exists;
        r.dev = prev.dev;
        r.ino = prev.ino;
      }
      continue;
    }
    if (prev.exists && !prev.is_symlink && !r.exists) {
      r.exists = true;
      r.dev = prev.dev;
      r.ino = prev.ino;
      r.quarantined = true;
      r.quarantine_reason = prev.quarantine_reason || 'root removed';
      continue;
    }
    if (prev.exists && !prev.is_symlink && r.exists && !r.is_symlink && prev.dev && prev.ino && (r.dev !== prev.dev || r.ino !== prev.ino)) {
      r.dev = prev.dev;
      r.ino = prev.ino;
      r.quarantined = true;
      r.quarantine_reason = prev.quarantine_reason || 'root identity changed (replaced or remounted)';
      continue;
    }
    if (prev.quarantined && isRemovalOrIdentityQuarantine(prev.quarantine_reason)) {
      const restoredSameIdentity = r.exists && !r.is_symlink && !r.unreadable && (!prev.dev || (r.dev === prev.dev && r.ino === prev.ino));
      if (!restoredSameIdentity) {
        r.exists = prev.exists;
        r.dev = prev.dev;
        r.ino = prev.ino;
        r.quarantined = true;
        r.quarantine_reason = prev.quarantine_reason;
      }
    }
  }
}

export function refreshHostRoots(paths, env, {
  g = null,
  rootFinder = defaultRootFinder,
  timeoutMs = 30_000,
  now = () => Date.now(),
  preserveQuarantine = false,
  expectedSetup = null,
} = {}) {
  refuseHostOverlap(paths, env, null, expectedSetup);
  const preRefreshCutoffNs = String(BigInt(now()) * 1_000_000n - 50_000_000n);
  const stateDir = openclawStateDir(env);
  const found = rootFinder.findRoots({ paths, env, stateDir, timeoutMs });
  if (!found.ok) return { ok: false, error: found.error };

  // Enforce overlap write-guard on every discovered OpenClaw folder BEFORE
  // touching private/, host-salt, or host-roots.json.
  refuseOverlap(paths.gskills, hostGuardFolders(found));

  const salt = ensureHostSalt(paths);
  const existingRes = readHostRoots(paths);
  const prevDoc = existingRes.status === 'ok' ? existingRes.doc : null;
  const hostRecs = g ? readHostRecords(g) : null;

  const { roots, nextIndex } = assignRootLabels(found.roots, {
    salt,
    prevRoots: prevDoc?.roots ?? [],
    hostRecs,
  });

  applyPreserveQuarantine(roots, prevDoc, hostRecs, { preserveQuarantine });

  const doc = {
    schema: HOST_SCHEMA,
    roots_policy_gen: ROOTS_POLICY_GEN,
    refreshed_at: new Date(now()).toISOString(),
    refreshed_cutoff_ns: preRefreshCutoffNs,
    setup: found.setup,
    config_files: found.config_files,
    workspaces: found.workspaces ?? [],
    guard_folders: found.guard_folders ?? [],
    roots,
    next_index: nextIndex,
    unresolved_extra_dirs: found.unresolved_extra_dirs ?? [],
    placed_relative_extra_dirs: found.placed_relative_extra_dirs ?? [],
    excluded_bases: found.excluded_bases ?? [],
    inventory_failed: Boolean(found.inventory_failed),
    skipped_openclaw: found.skipped_openclaw ?? [],
    held_privacy: prevDoc?.held_privacy ?? {},
    kept_local_privacy: prevDoc?.kept_local_privacy ?? {},
    skipped_skills: prevDoc?.skipped_skills ?? {},
    consecutive_absent: prevDoc?.consecutive_absent ?? {},
    changing_counts: prevDoc?.changing_counts ?? {},
    skips: mergeSkips(prevDoc?.skips, readHostSkipsFile(paths)),
    dependency_dirs: prevDoc?.dependency_dirs ?? {},
  };
  writeHostRoots(paths, doc);
  return { ok: true, doc };
}

// Scans a text string (and any relative path tokens / suffixes with a leading
// slash) against the fast privacy tier so relative home paths like
// Users/<name>/... or a/home/<name>/... are always caught alongside emails,
// phone numbers, and secrets (2D, 2J).
export function scanPathOrText(text) {
  const s = String(text ?? '');
  if (!s) return [];
  const hits = new Map();
  const addHits = (line) => {
    for (const r of scanLine(line)) if (!hits.has(r.kind)) hits.set(r.kind, r);
  };
  addHits(s);
  addHits('/' + s);
  for (const rawTok of s.split(/\s+/)) {
    if (!rawTok) continue;
    const tok = rawTok.replace(/^["'`(]+|["'`.,;:)]+$/g, '');
    if (!tok) continue;
    addHits(tok);
    addHits('/' + tok);
    const segs = tok.split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      addHits(segs[i]);
      if (i > 0) addHits('/' + segs.slice(i).join('/'));
    }
  }
  return [...hits.values()];
}

// Redacts any path segment (or multi-segment path such as /Users/<name> or
// /home/<name>) that matches the fast privacy tier so a private folder name
// NEVER appears in output, host-roots.json, or error messages (2D, 2J).
export function safeHostKey(key) {
  const parts = String(key).split('/');
  if (parts.length <= 2) return key;
  const relParts = parts.slice(2);
  const joinedPath = '/' + relParts.join('/');
  const wholeFlagged = scanPathOrText(joinedPath).length > 0;
  const cleanRel = relParts.map((seg) => {
    if (wholeFlagged || scanPathOrText(seg).length > 0) return '<redacted-' + sha256(seg).slice(0, 8) + '>';
    return seg;
  });
  return parts.slice(0, 2).concat(cleanRel).join('/');
}

export function safeDetail(detail) {
  if (!detail) return detail;
  return scanPathOrText(String(detail)).length ? 'redacted private path detail' : detail;
}

const REDACTED_HOST_SEG_RE = /<redacted-[0-9a-f]{8}>/;

export function hasRedactedHostSegment(key) {
  return REDACTED_HOST_SEG_RE.test(String(key ?? ''));
}

export function shellSafeHostKeyArg(key) {
  const safe = safeHostKey(key);
  return /^[A-Za-z0-9._/@:+-]+$/.test(safe) ? safe : shellQuote(safe);
}

export function redactHostFilePath(filePath, { isHostPrefixed = false } = {}) {
  const s = String(filePath ?? '');
  if (!s) return s;
  if (isHostPrefixed && s.startsWith('host/')) {
    const parts = s.split('/');
    if (parts.length <= 2) return s;
    const relParts = parts.slice(2);
    const wholeFlagged = scanPathOrText('/' + relParts.join('/')).length > 0;
    return parts.slice(0, 2).concat(relParts.map((seg) => (
      (wholeFlagged || scanPathOrText(seg).length > 0) ? '<redacted-' + sha256(seg).slice(0, 8) + '>' : seg
    ))).join('/');
  }
  const segs = s.split('/');
  const wholeFlagged = scanPathOrText('/' + segs.join('/')).length > 0;
  return segs.map((seg) => (
    (wholeFlagged || scanPathOrText(seg).length > 0) ? '<redacted-' + sha256(seg).slice(0, 8) + '>' : seg
  )).join('/');
}

export function resolveRedactedHostKey(redactedKey, candidateKeys) {
  const matches = [];
  const seen = new Set();
  for (const cand of candidateKeys ?? []) {
    if (typeof cand !== 'string' || !cand || seen.has(cand)) continue;
    seen.add(cand);
    if (safeHostKey(cand) === redactedKey) matches.push(cand);
  }
  matches.sort();
  if (matches.length === 1) return { kind: 'exact', key: matches[0] };
  if (matches.length > 1) return { kind: 'ambiguous', matches };
  return { kind: 'none' };
}

export function collectHostCandidateKeys(paths, {
  rootsDoc = null,
  hostRecs = null,
  includeLive = true,
  includeKeepLocal = true,
  includeSkips = true,
  extraKeys = [],
  filterLabel = null,
  env = process.env,
} = {}) {
  const keys = new Set();
  for (const k of extraKeys ?? []) if (typeof k === 'string' && k.startsWith('host/')) keys.add(k);
  if (includeKeepLocal && paths) {
    for (const k of Object.keys(readHostKeepLocal(paths).skills ?? {})) keys.add(k);
  }
  if (hostRecs?.skills) {
    for (const k of Object.keys(hostRecs.skills)) keys.add(k);
  }
  if (includeSkips && paths) {
    const sk = mergeSkips(rootsDoc?.skips, readHostSkipsFile(paths));
    for (const k of sk.skills ?? []) keys.add(k);
  }
  if (includeLive && rootsDoc?.roots?.length) {
    const allRootReals = new Set(rootsDoc.roots.filter((r) => !r.is_symlink).map((r) => r.real));
    const excludedBaseDirs = new Set(rootsDoc.excluded_bases ?? []);
    const activeOpTempDirs = paths ? scanHostRestoreOpsJournal(paths).activeOpTempDirs : null;
    for (const root of rootsDoc.roots) {
      if (filterLabel && root.label !== filterLabel) continue;
      if (root.is_symlink || !root.exists || root.quarantined || root.unreadable) continue;
      const innerReals = new Set([...allRootReals].filter((r) => r !== root.real && withinPath(r, root.real)));
      const disc = discoverSkillsInRoot(root, innerReals, new Set(), excludedBaseDirs, null, activeOpTempDirs, { stateDir: rootsDoc.setup?.state_dir ?? null, env });
      for (const s of disc.discovered ?? []) keys.add(s.key);
      for (const s of disc.skipped ?? []) if (s.rawKey) keys.add(s.rawKey);
    }
  }
  return [...keys].sort();
}

function validHostSegment(seg) {
  if (!seg || seg.length > 255) return false;
  if (RESERVED_SEGMENTS.has(seg)) return false;
  if (/[\x00-\x1f\x7f/\\]/.test(seg)) return false;
  return true;
}

export function statWalkSkillDir(skillDir, { rootDev, rootIno, skillKey = null, isRootSkill = false, rootKind = null, excludeOpts = null, skipSkillSet = null, skipPathPrefixes = null, excludedBaseDirs = null, innerRootReals = null, activeOpTempDirs = null }) {
  const files = [];
  const depDirs = [];
  let walked = 0;
  let extraExcludeOpts = null;
  let totalBytes = 0;
  let skillMdBytes = 0;

  const walk = (dir, relPrefix) => {
    let rawNames;
    try { rawNames = fs.readdirSync(dir, { encoding: 'buffer' }); }
    catch (e) { return { error: { code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: e.code ?? e.message } }; }
    const names = [];
    for (const buf of rawNames) {
      const name = buf.toString('utf8');
      if (!Buffer.from(name, 'utf8').equals(buf)) {
        return { error: { code: 'GSKILLS_MINE_ADMISSION', detail: 'non-UTF-8 filename in skill folder' } };
      }
      names.push(name);
    }
    names.sort();

    for (const name of names) {
      if (JUNK.has(name) || (!relPrefix && activeOpTempDirs?.has(path.join(dir, name)))) continue;
      if (name === '.git' && relPrefix === '') {
        return { error: { code: 'GSKILLS_MINE_HOST_OWN_GIT', detail: 'skill folder holds its own .git' } };
      }
      if (DEPENDENCY_DIRS.has(name)) {
        const dp = path.join(dir, name);
        const { st } = lstatBig(dp);
        if (st?.isDirectory()) { depDirs.push(relPrefix ? relPrefix + '/' + name : name); continue; }
      }
      if (RESERVED_SEGMENTS.has(name)) {
        return { error: { code: 'GSKILLS_MINE_ADMISSION', detail: 'reserved path segment ' + name } };
      }
      if (!validHostSegment(name)) {
        return { error: { code: 'GSKILLS_MINE_ADMISSION', detail: 'invalid path segment' } };
      }
      if (++walked > HOST_LIMITS.walk) {
        return { error: { code: 'GSKILLS_MINE_HOST_TOO_LARGE', detail: 'exceeds walk cap of ' + HOST_LIMITS.walk + ' entries', files: walked, bytes: totalBytes } };
      }
      const full = path.join(dir, name);
      const rel = relPrefix ? relPrefix + '/' + name : name;
      const { st, err } = lstatBig(full);
      if (err) return { error: { code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: err.code ?? err.message } };
      if (!st) return { changing: true };
      if (st.isSymbolicLink()) {
        return { error: { code: 'GSKILLS_MINE_HOST_LINKED', detail: 'symbolic link at ' + safeDetail(rel) } };
      }
      if (skillKey && skipSkillSet?.size) {
        const baseKey = isRootSkill && skillKey.endsWith('/_root') ? skillKey.slice(0, -'/_root'.length) : skillKey;
        const subHostKey = baseKey + '/' + rel;
        if (skipSkillSet.has(subHostKey)) continue;
        if (!st.isDirectory()) {
          const prefix = subHostKey + '/';
          let blocksSkippedChild = false;
          for (const sk of skipSkillSet) {
            if (sk.startsWith(prefix)) { blocksSkippedChild = true; break; }
          }
          if (blocksSkippedChild) continue;
        }
      }
      if (skipPathPrefixes?.length) {
        const fullReal = realPathSafe(full) ?? ocRealPath(full);
        if (skipPathPrefixes.some((p) => withinPath(fullReal, p))) continue;
        if (!st.isDirectory() && skipPathPrefixes.some((p) => withinPath(p, fullReal))) continue;
      }
      if (st.isDirectory()) {
        if (innerRootReals?.size || excludedBaseDirs?.size || rootKind === 'extra') {
          const fullReal = realPathSafe(full) ?? ocRealPath(full);
          if (innerRootReals?.has(fullReal)) continue;
          if (excludedBaseDirs?.size) {
            let isManagedSub = false;
            for (const exDir of excludedBaseDirs) {
              if (withinPath(fullReal, exDir)) { isManagedSub = true; break; }
            }
            if (isManagedSub) continue;
          }
          if (rootKind === 'extra') {
            extraExcludeOpts ??= withOpenclawPackageRoot(excludeOpts);
            if (isExcludedOpenclawExtraDir(full, fullReal, extraExcludeOpts)) continue;
          }
        }
        const sub = walk(full, rel);
        if (sub?.changing || sub?.error) return sub;
        continue;
      }
      if (!st.isFile()) {
        return { error: { code: 'GSKILLS_MINE_ADMISSION', detail: 'special file at ' + safeDetail(rel) } };
      }
      const size = Number(st.size);
      totalBytes += size;
      if (rel === 'SKILL.md') skillMdBytes = size;
      if (files.length + 1 > HOST_LIMITS.files || totalBytes > HOST_LIMITS.bytes || skillMdBytes > HOST_LIMITS.skillMd) {
        return {
          error: {
            code: 'GSKILLS_MINE_HOST_TOO_LARGE',
            detail: 'exceeds storage limits (' + (files.length + 1) + ' files, ' + totalBytes + ' bytes)',
            files: files.length + 1,
            bytes: totalBytes,
          },
        };
      }
      const mode = (Number(st.mode) & 0o111) ? '100755' : '100644';
      files.push({
        rel,
        full,
        dev: String(st.dev),
        ino: String(st.ino),
        size,
        mtimeNs: String(st.mtimeNs),
        ctimeNs: String(st.ctimeNs),
        mode,
        rawMode: Number(st.mode),
      });
    }
    return null;
  };

  const { st: dirSt, err: dirErr } = lstatBig(skillDir);
  if (dirErr) return { error: { code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: dirErr.code ?? dirErr.message } };
  if (!dirSt) return { changing: true };
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
    return { error: { code: 'GSKILLS_MINE_HOST_LINKED', detail: 'skill folder is a symlink or no longer a directory' } };
  }
  if (rootDev !== null && rootIno !== null && String(dirSt.dev) === rootDev && String(dirSt.ino) === rootIno) {
    // Extra root holding SKILL.md directly at depth 0 is allowed.
  }

  const res = walk(skillDir, '');
  if (res?.changing) return { changing: true };
  if (res?.error) return res;
  if (!files.some((f) => f.rel === 'SKILL.md')) return { changing: true };
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, depDirs, totalBytes };
}

function snapSignature(files) {
  return files.map((f) => f.rel + '|' + f.dev + '|' + f.ino + '|' + f.size + '|' + f.mtimeNs + '|' + f.ctimeNs + '|' + f.rawMode).join('\n');
}

// Reads one file with O_NOFOLLOW | O_NONBLOCK, fstat (dev, ino, size) pinning,
// bounded chunk reads (capped at fileMeta.size + 1), and structured TOCTOU /
// permission error handling so capture never crashes or blocks on a FIFO (2K).
function readPinnedFile(fileMeta, stats) {
  const maxAllowed = fileMeta.rel === 'SKILL.md' ? HOST_LIMITS.skillMd : HOST_LIMITS.bytes;
  if (fileMeta.size > maxAllowed) {
    return { error: { code: 'GSKILLS_MINE_HOST_TOO_LARGE', detail: 'file exceeds size limit' } };
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(fileMeta.full, flags);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ELOOP' || e.code === 'EISDIR' || e.code === 'ENOTDIR' || e.code === 'ENXIO') {
      return { changing: true };
    }
    return { error: { code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: e.code ?? e.message } };
  }
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || String(fst.dev) !== fileMeta.dev || String(fst.ino) !== fileMeta.ino) {
      return { changing: true };
    }
    if (fst.size !== BigInt(fileMeta.size) || fst.size > BigInt(maxAllowed)) {
      return { changing: true };
    }
    const expected = fileMeta.size;
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, expected + 1)));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > expected) return { changing: true };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    if (total !== expected) return { changing: true };
    const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    if (stats) stats.bytesRead += data.length;
    return { changed: false, data };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EISDIR' || e.code === 'EAGAIN') return { changing: true };
    return { error: { code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: e.code ?? e.message } };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Walks a candidate root up to MAX_HOST_DEPTH (6 levels deep; 7 is not found)
// without following symlinks and without descending into inner recorded roots.
export function discoverSkillsInRoot(root, innerRootReals, skipSkillSet = new Set(), excludedBaseDirs = null, skipPathPrefixes = null, activeOpTempDirs = null, excludeOpts = null) {
  const skips = skipSkillSet ?? new Set();
  const discovered = [];
  const skipped = [];
  const protectedPrefixes = [];
  let hasUnreadableEntries = false;

  const { st: rootSt, err: rootErr, isSymlink: rootLinked } = lstatRootPath(root.path, root.anchor ?? null);
  if (rootErr) return { unreadable: rootErr.code ?? rootErr.message, discovered, skipped, protectedPrefixes, hasUnreadableEntries: true };
  if (rootLinked) {
    return { linkedRoot: true, discovered, skipped, protectedPrefixes, hasUnreadableEntries: false };
  }
  if (!rootSt) return { missing: true, discovered, skipped, protectedPrefixes, hasUnreadableEntries: false };
  if (!rootSt.isDirectory()) return { missing: true, discovered, skipped, protectedPrefixes, hasUnreadableEntries: false };
  if (root.dev && root.ino && (String(rootSt.dev) !== root.dev || String(rootSt.ino) !== root.ino)) {
    return { identityChanged: true, discovered, skipped, protectedPrefixes, hasUnreadableEntries: false };
  }
  const extraExcludeOpts = root.kind === 'extra' ? withOpenclawPackageRoot(excludeOpts) : null;
  if (root.kind === 'extra') {
    const rootReal = realPathSafe(root.path) ?? ocRealPath(root.path);
    if (isExcludedOpenclawExtraDir(root.path, rootReal, extraExcludeOpts)) {
      return { discovered, skipped, protectedPrefixes, hasUnreadableEntries: false };
    }
    // An extra root that sits inside an excluded base holds nothing to
    // capture, including a SKILL.md at its top level.
    if (excludedBaseDirs?.size) {
      for (const exDir of excludedBaseDirs) {
        if (withinPath(rootReal, exDir)) return { discovered, skipped, protectedPrefixes, hasUnreadableEntries: false };
      }
    }
  }

  const walkLevel = (dir, segments) => {
    const depth = segments.length;
    if (depth > MAX_HOST_DEPTH) return;

    // Scope depth-0 _root SKILL.md capture strictly to extra roots (2A).
    if (depth > 0 || root.kind === 'extra') {
      const mdPath = path.join(dir, 'SKILL.md');
      const { st: mdSt, err: mdErr } = lstatBig(mdPath);
      if (mdErr) {
        if (depth === 0) throw mdErr;
        const rawKey = 'host/' + root.label + '/' + segments.join('/');
        hasUnreadableEntries = true;
        protectedPrefixes.push(rawKey);
        skipped.push({ key: safeHostKey(rawKey), rawKey, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: mdErr.code ?? mdErr.message });
        return;
      }
      if (mdSt) {
        const relKey = segments.length ? segments.join('/') : '_root';
        const rawKey = 'host/' + root.label + '/' + relKey;
        // A depth-0 SKILL.md stops the walk of its whole root, so when it is
        // not captured every skill already saved under that label stays.
        const protectKey = segments.length ? rawKey : 'host/' + root.label;
        if (skips.has(rawKey)) { protectedPrefixes.push(protectKey); return; }
        if (mdSt.isSymbolicLink()) {
          protectedPrefixes.push(protectKey);
          skipped.push({ key: safeHostKey(rawKey), rawKey, code: 'GSKILLS_MINE_HOST_LINKED', detail: 'SKILL.md is a symbolic link' });
          return;
        }
        if (mdSt.isFile()) {
          const { st: gitSt, err: gitErr } = lstatBig(path.join(dir, '.git'));
          if (gitErr) {
            hasUnreadableEntries = true;
            protectedPrefixes.push(protectKey);
            skipped.push({ key: safeHostKey(rawKey), rawKey, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: gitErr.code ?? gitErr.message });
            return;
          }
          if (gitSt) {
            protectedPrefixes.push(protectKey);
            skipped.push({ key: safeHostKey(rawKey), rawKey, code: 'GSKILLS_MINE_HOST_OWN_GIT', detail: 'skill folder holds its own .git' });
            return;
          }
          discovered.push({ key: rawKey, rootLabel: root.label, rootKind: root.kind, rootReal: root.real, relPath: relKey, isRootSkill: segments.length === 0, segments, dir, rootDev: String(rootSt.dev), rootIno: String(rootSt.ino) });
          return;
        }
      }
    }

    if (depth === MAX_HOST_DEPTH) return;

    let rawEntries;
    try { rawEntries = fs.readdirSync(dir, { encoding: 'buffer' }); }
    catch (e) {
      if (depth === 0) throw e;
      const rawKey = 'host/' + root.label + '/' + segments.join('/');
      hasUnreadableEntries = true;
      protectedPrefixes.push(rawKey);
      skipped.push({ key: safeHostKey(rawKey), rawKey, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: e.code ?? e.message });
      return;
    }
    const entries = [];
    for (const buf of rawEntries) {
      const decoded = buf.toString('utf8');
      if (!Buffer.from(decoded, 'utf8').equals(buf)) {
        const badKey = 'host/' + root.label + '/' + [...segments, '<invalid-utf8-' + sha256(buf).slice(0, 8) + '>'].join('/');
        protectedPrefixes.push(badKey);
        skipped.push({ key: safeHostKey(badKey), rawKey: badKey, code: 'GSKILLS_MINE_ADMISSION', detail: 'non-UTF-8 entry name' });
        continue;
      }
      entries.push(decoded);
    }
    entries.sort();

    for (const name of entries) {
      if (JUNK.has(name) || DEPENDENCY_DIRS.has(name) || activeOpTempDirs?.has(path.join(dir, name))) continue;
      if (name === '.git' || name === '.gitmodules' || name === '.gitattributes') continue;
      const full = path.join(dir, name);
      const nextSegs = [...segments, name];
      const nextRawKey = 'host/' + root.label + '/' + nextSegs.join('/');
      const { st, err } = lstatBig(full);
      if (err) {
        hasUnreadableEntries = true;
        protectedPrefixes.push(nextRawKey);
        skipped.push({ key: safeHostKey(nextRawKey), rawKey: nextRawKey, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: err.code ?? err.message });
        continue;
      }
      if (!st) continue;
      if (skips.has(nextRawKey)) { protectedPrefixes.push(nextRawKey); continue; }
      if (st.isSymbolicLink()) {
        protectedPrefixes.push(nextRawKey);
        skipped.push({ key: safeHostKey(nextRawKey), rawKey: nextRawKey, code: 'GSKILLS_MINE_HOST_LINKED', detail: 'symbolic link at ' + safeDetail(nextSegs.join('/')) });
        continue;
      }
      if (!st.isDirectory()) continue;
      if (!validHostSegment(name)) {
        protectedPrefixes.push(nextRawKey);
        skipped.push({ key: safeHostKey(nextRawKey), rawKey: nextRawKey, code: 'GSKILLS_MINE_ADMISSION', detail: 'invalid path segment' });
        continue;
      }
      const real = realPathSafe(full) ?? path.resolve(full);
      if (innerRootReals.has(real)) continue;
      if (skipPathPrefixes?.length && skipPathPrefixes.some((p) => withinPath(real, p))) {
        protectedPrefixes.push(nextRawKey);
        continue;
      }
      if (excludedBaseDirs?.size) {
        let isManaged = false;
        for (const exDir of excludedBaseDirs) {
          if (withinPath(real, exDir)) { isManaged = true; break; }
        }
        if (isManaged) continue;
      }
      if (root.kind === 'extra' && isExcludedOpenclawExtraDir(full, real, extraExcludeOpts)) continue;
      walkLevel(full, nextSegs);
    }
  };

  try {
    walkLevel(root.path, []);
  } catch (e) {
    return { unreadable: e.code ?? e.message, discovered, skipped, protectedPrefixes, hasUnreadableEntries: true };
  }
  return { discovered, skipped, protectedPrefixes, hasUnreadableEntries };
}

export function readHostCache(paths, expectedHostRef, expectedRecsRef) {
  let doc = null;
  try {
    const file = hostCacheFile(paths);
    if (!fs.existsSync(file)) return null;
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object') return null;
  if (doc.schema !== HOST_SCHEMA) return null;
  if (doc.host_ref !== expectedHostRef || doc.host_records_ref !== expectedRecsRef) return null;
  if (doc.policy_gen !== CAPTURE_POLICY_GEN || doc.scanner_gen !== SCANNER_GEN) return null;
  return doc;
}

export function writeHostCache(paths, cacheDoc, preWalkNs = null) {
  ensurePrivateDir(paths);
  const file = hostCacheFile(paths);
  writeJson(file, cacheDoc, 0o600);
  const { st } = lstatBig(file);
  let cutoff = st ? st.mtimeNs : null;
  if (preWalkNs !== null) {
    const pre = BigInt(preWalkNs);
    cutoff = cutoff === null || pre < cutoff ? pre : cutoff;
  }
  if (cutoff !== null) {
    cacheDoc.written_at_ns = String(cutoff);
    writeJson(file, cacheDoc, 0o600);
  }
}

function isStatCacheHit(fileMeta, cachedFile, verifiedAtNs) {
  if (!cachedFile || !verifiedAtNs) return false;
  if (
    cachedFile.dev !== fileMeta.dev ||
    cachedFile.ino !== fileMeta.ino ||
    cachedFile.size !== fileMeta.size ||
    cachedFile.mtime_ns !== fileMeta.mtimeNs ||
    cachedFile.ctime_ns !== fileMeta.ctimeNs ||
    cachedFile.mode !== fileMeta.mode
  ) return false;
  try {
    const cutoff = BigInt(verifiedAtNs);
    if (BigInt(fileMeta.mtimeNs) >= cutoff) return false;
    if (BigInt(fileMeta.ctimeNs) >= cutoff) return false;
  } catch {
    return false;
  }
  return true;
}

function evalResultDigest(res) {
  if (res.flagged) return 'flagged:' + JSON.stringify(res.findings);
  return 'files:' + (res.files ?? []).map((f) => f.path + ':' + f.mode + ':' + f.blobId).join('|');
}

// Evaluates a single skill: stat-cache check, pinned reads, changing-skill
// retry (requiring two identical consecutive reads), and privacy scan (2D).
export function evaluateSkill(skill, cachedSkill, writtenAtNs, stats, hooks, { skipSkillSet = null, skipPathPrefixes = null, excludedBaseDirs = null, innerRootReals = null, keepLocal = false, activeOpTempDirs = null, excludeOpts = null } = {}) {
  const readOnce = () => {
    const before = statWalkSkillDir(skill.dir, {
      rootDev: skill.rootDev,
      rootIno: skill.rootIno,
      skillKey: skill.key,
      isRootSkill: Boolean(skill.isRootSkill),
      rootKind: skill.rootKind ?? null,
      excludeOpts,
      skipSkillSet,
      skipPathPrefixes,
      excludedBaseDirs,
      innerRootReals,
      activeOpTempDirs,
    });
    if (before.changing) return { changing: true };
    if (before.error) return { error: before.error };
    const beforeSig = snapSignature(before.files);

    // Scan full multi-segment path, individual segments, skipped dependency
    // dirs, AND combined skill-dir + file paths (catches /Users/<name> or
    // /home/<name> spanning skill folder + relative file path) BEFORE checking
    // the stat cache (2D, 2J).
    const segFindings = [];
    const fullRelPath = '/' + skill.segments.join('/');
    for (const r of scanPathOrText(fullRelPath)) segFindings.push({ file: null, line: 0, kind: r.kind });
    for (const seg of skill.segments) {
      for (const r of scanPathOrText(seg)) segFindings.push({ file: null, line: 0, kind: r.kind });
    }
    for (const dp of before.depDirs ?? []) {
      const combinedDep = '/' + [...skill.segments, dp].join('/');
      for (const r of scanPathOrText(combinedDep)) segFindings.push({ file: null, line: 0, kind: r.kind });
    }
    const combinedNameHitByFile = new Map();
    for (const f of before.files) {
      const combinedFilePath = '/' + [...skill.segments, f.rel].join('/');
      const hits = [...new Set(scanPathOrText(combinedFilePath).map((r) => r.kind))].map((kind) => ({ file: null, line: 0, kind }));
      if (hits.length) {
        combinedNameHitByFile.set(f.rel, hits);
        segFindings.push(...hits);
      }
    }

    if (cachedSkill?.frontmatter_name) {
      for (const r of scanPathOrText(cachedSkill.frontmatter_name)) {
        segFindings.push({ file: null, line: 0, kind: r.kind });
      }
    }
    const cachedFilesMap = cachedSkill?.files ?? null;
    const cacheKeepLocalMatches = Boolean(cachedSkill?.keep_local) === Boolean(keepLocal);
    const allHit = Boolean(
      cacheKeepLocalMatches &&
      (segFindings.length === 0 || keepLocal) &&
      cachedFilesMap &&
      Object.keys(cachedFilesMap).length === before.files.length &&
      before.files.every((f) =>
        isStatCacheHit(f, cachedFilesMap[f.rel], writtenAtNs) &&
        (cachedFilesMap[f.rel].clean === true || (keepLocal && cachedFilesMap[f.rel].kept_local === true))
      )
    );
    if (allHit && !hooks.onDuringSkillRead) {
      return {
        unchanged: true,
        cacheHit: true,
        files: before.files,
        depDirs: before.depDirs,
        frontmatterName: cachedSkill.frontmatter_name ?? null,
        cacheEntries: cachedFilesMap,
        keptLocal: Boolean(keepLocal),
        privacyFindings: Array.isArray(cachedSkill?.privacy_findings) ? cachedSkill.privacy_findings : [],
      };
    }

    const loadedFiles = [];
    const newCacheEntries = {};
    let frontmatterName = null;
    const privacyFindings = [...segFindings];

    for (const f of before.files) {
      const cached = cachedFilesMap?.[f.rel];
      const rd = readPinnedFile(f, stats);
      if (rd.changing) return { changing: true };
      if (rd.error) return { error: rd.error };
      const data = rd.data;
      const bId = blobId(data);
      if (f.rel === 'SKILL.md') {
        const fm = parseFrontmatter(data.toString('utf8'));
        frontmatterName = typeof fm?.name === 'string' ? fm.name.trim() : null;
        if (frontmatterName) {
          for (const r of scanPathOrText(frontmatterName)) {
            privacyFindings.push({ file: null, line: 0, kind: r.kind });
          }
        }
      }

      const nameHit = combinedNameHitByFile.get(f.rel) ?? [];
      let fileFindings = [];
      if (nameHit.length === 0 && cached && cached.blob_id === bId && cached.clean === true) {
        fileFindings = [];
      } else {
        fileFindings = nameHit.concat(checkBytes(nameHit.length ? null : f.rel, data));
      }
      if (fileFindings.length) privacyFindings.push(...fileFindings);

      loadedFiles.push({ path: f.rel, mode: f.mode, data, blobId: bId });
      newCacheEntries[f.rel] = {
        dev: f.dev,
        ino: f.ino,
        size: f.size,
        mtime_ns: f.mtimeNs,
        ctime_ns: f.ctimeNs,
        mode: f.mode,
        blob_id: bId,
        clean: fileFindings.length === 0,
        ...(keepLocal && fileFindings.length > 0 ? { kept_local: true } : {}),
      };
    }

    if (hooks.onDuringSkillRead) hooks.onDuringSkillRead(skill.key, skill.dir);

    const after = statWalkSkillDir(skill.dir, {
      rootDev: skill.rootDev,
      rootIno: skill.rootIno,
      skillKey: skill.key,
      isRootSkill: Boolean(skill.isRootSkill),
      rootKind: skill.rootKind ?? null,
      excludeOpts,
      skipSkillSet,
      skipPathPrefixes,
      excludedBaseDirs,
      innerRootReals,
      activeOpTempDirs,
    });
    if (after.changing) return { changing: true };
    if (after.error) return { error: after.error };
    if (snapSignature(after.files) !== beforeSig) return { changing: true };

    const dedupFindings = [];
    if (privacyFindings.length) {
      const seen = new Set();
      for (const pf of privacyFindings) {
        const k = (pf.file ?? '') + ':' + pf.line + ':' + pf.kind;
        if (!seen.has(k)) { seen.add(k); dedupFindings.push(pf); }
      }
      if (!keepLocal) {
        return { flagged: true, findings: dedupFindings, depDirs: before.depDirs };
      }
    }

    const sameBlobs = Boolean(
      cachedFilesMap &&
      Object.keys(cachedFilesMap).length === loadedFiles.length &&
      loadedFiles.every((lf) => cachedFilesMap[lf.path]?.blob_id === lf.blobId && cachedFilesMap[lf.path]?.mode === lf.mode)
    );

    return {
      unchanged: sameBlobs,
      files: loadedFiles,
      depDirs: before.depDirs,
      frontmatterName,
      cacheEntries: newCacheEntries,
      keptLocal: Boolean(keepLocal),
      privacyFindings: dedupFindings,
    };
  };

  let res = readOnce();
  if (res.changing) {
    // Retry once: two identical reads in a row are accepted; propagate hard errors (2K).
    const r2 = readOnce();
    if (r2.error) return r2;
    if (r2.changing) return { changing: true };
    const r3 = readOnce();
    if (r3.error) return r3;
    if (r3.changing) return { changing: true };
    if (evalResultDigest(r2) !== evalResultDigest(r3)) return { changing: true };
    res = r3;
  }
  return res;
}

export function computeRootsDigest(rootsDoc, keepLocalKeys = []) {
  const payload = {
    roots: (rootsDoc.roots ?? []).map((r) => ({
      label: r.label,
      kind: r.kind,
      fingerprint: r.fingerprint,
      exists: r.exists,
      unreadable: r.unreadable ?? null,
      quarantined: Boolean(r.quarantined),
      dev: r.dev,
      ino: r.ino,
    })),
    skips: rootsDoc.skips ?? { roots: [], skills: [] },
    keep_local: [...keepLocalKeys].sort(),
    config_digests: (rootsDoc.config_files ?? []).map((c) => c.sha256),
  };
  return sha256(JSON.stringify(payload));
}

export function computeContentDigest(entries, deletions, hostRecs) {
  const stableSkills = Object.fromEntries(
    Object.entries(hostRecs?.skills ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, { name: v?.name ?? null, source_kind: v?.source_kind ?? null, root_label: v?.root_label ?? null, ownership: v?.ownership ?? null, is_root_skill: v?.is_root_skill ?? null, deleted: Boolean(v?.deleted_at) }])
  );
  const payload = {
    entries: entries.map((e) => ({
      key: e.key,
      files: e.files.map((f) => [f.path, f.mode, f.blobId]),
    })),
    deletions: [...deletions].sort(),
    roots: hostRecs?.roots ?? {},
    skills: stableSkills,
  };
  return sha256(JSON.stringify(payload));
}

function rootsPersistSnap(doc) {
  return JSON.stringify({
    roots: (doc.roots ?? []).map((r) => [r.label, r.exists, r.dev, r.ino, Boolean(r.quarantined), r.quarantine_reason ?? null, Boolean(r.from_relative_extra)]),
    placed_relative_extra_dirs: doc.placed_relative_extra_dirs ?? [],
    held_privacy: doc.held_privacy ?? {},
    kept_local_privacy: doc.kept_local_privacy ?? {},
    skipped_skills: doc.skipped_skills ?? {},
    consecutive_absent: doc.consecutive_absent ?? {},
    changing_counts: doc.changing_counts ?? {},
    dependency_dirs: doc.dependency_dirs ?? {},
  });
}

function sanitizeSkippedOpenclaw(items) {
  return (items ?? []).map((item) => {
    const count = Array.isArray(item.agents) ? item.agents.length : item.agent ? 1 : (item.agents_count ?? 0);
    return {
      name: safeDetail(item.name),
      source: safeDetail(item.source),
      kind: item.kind,
      agents_count: count,
      recovery: safeDetail(item.recovery),
    };
  });
}

// Main host capture entry point.
export function captureHost(paths, env, {
  openRepoFn,
  createRepoFn,
  rootFinder = defaultRootFinder,
  timeoutMs = 30_000,
  now = () => Date.now(),
  currentUid = typeof process.getuid === 'function' ? process.getuid() : null,
  skipGc = false,
  checkpointBytes,
  expectedSetup = null,
  hooks = {},
} = {}) {
  const stats = { bytesRead: 0, gitProcesses: 0 };
  const bin = which('git', env);
  if (!bin) {
    throw new GskillsError('GSKILLS_MINE_NO_GIT', 'git is not installed, so gskills cannot capture OpenClaw host skills. Nothing was saved.', {
      fix: 'Install git, then run: gskills mine save',
    });
  }

  // 2K: check ownership and OpenClaw folder overlap BEFORE creating any files
  // under GSKILLS_HOME (private/, host-salt, host-roots.json, or mine/.git).
  checkHostOwnership(paths, { currentUid });

  const existingRootsRes = readHostRoots(paths);
  refuseHostOverlap(paths, env, existingRootsRes.status === 'ok' ? existingRootsRes.doc : null, expectedSetup);

  const makeSetupMismatchResult = (stale, doc = null) => ({
    schema: HOST_SCHEMA,
    outcome: 'stale',
    exit_code: 4,
    code: 'GSKILLS_MINE_HOST_NOTHING_SAVED',
    commit: null,
    records_commit: null,
    repo_created: false,
    roots_refreshed: false,
    roots_walked: 0,
    roots_total: doc?.roots?.length ?? 0,
    saved: [],
    deleted: [],
    unchanged: [],
    held_privacy: [],
    skipped: [],
    changing: [],
    quarantined_roots: (doc?.roots ?? []).map((r) => ({
      label: r.label,
      code: 'GSKILLS_MINE_HOST_ROOTS_STALE',
      reason: stale.reasons.join('; '),
    })),
    unreadable_roots: [],
    linked_roots: [],
    skipped_openclaw: sanitizeSkippedOpenclaw(doc?.skipped_openclaw),
    stale,
    batch: null,
    stats,
  });

  // Validate against installed state.harnesses.openclaw BEFORE refreshing
  // missing/corrupt host-roots.json so another shell's OPENCLAW_* settings
  // never bind this home to the wrong OpenClaw setup (side: 'none').
  if (expectedSetup) {
    const expCheck = checkSetupMismatch(expectedSetup, env);
    if (expCheck.mismatch) {
      return makeSetupMismatchResult({
        stale: true,
        code: 'GSKILLS_MINE_HOST_ROOTS_STALE',
        setupMismatch: true,
        configChanged: false,
        changedRoots: [],
        restoredRoots: [],
        hasQuarantined: false,
        hasOfflineQuarantine: false,
        reasons: expCheck.reasons,
      }, existingRootsRes.status === 'ok' ? existingRootsRes.doc : null);
    }
  }

  const privateDir = privateRoot(paths);
  let rootsDoc = null;
  let staleReport = null;
  let rootsRefreshed = false;
  let persistRootsAllowed = true;
  let beforePersistSnap = null;
  const unreadableFromStale = new Map();

  let gInstance = null;
  let repoCreated = false;
  const getGit = ({ create = false } = {}) => {
    if (gInstance) return gInstance;
    const raw = openRepoFn(paths, env, bin, { save: true }) ?? (create ? (repoCreated = true, createRepoFn(paths, env, bin)) : null);
    if (!raw) return null;
    if (repoCreated) checkHostOwnership(paths, { currentUid });
    gInstance = {
      ...raw,
      git(args, opts) { stats.gitProcesses++; return raw.git(args, opts); },
      must(args, opts) { stats.gitProcesses++; return raw.must(args, opts); },
      rev(ref) { stats.gitProcesses++; return raw.rev(ref); },
    };
    return gInstance;
  };

  if (existingRootsRes.status === 'corrupt') {
    const g = getGit({ create: false });
    const ref = refreshHostRoots(paths, env, { g, rootFinder, timeoutMs, now, expectedSetup });
    if (!ref.ok) {
      throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_UNREADABLE', 'host-roots.json is unreadable and openclaw did not answer to rebuild it: ' + ref.error, {
        fix: 'Run gskills mine save once openclaw answers to rebuild host-roots.json with the same neutral labels',
        context: { file: hostRootsFile(paths) },
      });
    }
    rootsDoc = ref.doc;
    rootsRefreshed = true;
    beforePersistSnap = rootsPersistSnap(rootsDoc);
  } else if (existingRootsRes.status === 'missing') {
    const g = getGit({ create: false });
    const ref = refreshHostRoots(paths, env, { g, rootFinder, timeoutMs, now, expectedSetup });
    if (!ref.ok) {
      if (g && g.rev(HOST_RECORDS)) {
        throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_UNREADABLE', 'host-roots.json is missing while host history already exists, and openclaw did not answer to rebuild it: ' + ref.error, {
          fix: 'Run gskills mine save once openclaw answers to rebuild host-roots.json with the same neutral labels',
          context: { file: hostRootsFile(paths) },
        });
      }
      return {
        schema: HOST_SCHEMA,
        outcome: 'offline',
        exit_code: 4,
        code: 'GSKILLS_MINE_HOST_NO_ROOTS',
        error: ref.error,
        roots_walked: 0,
        roots_total: 0,
        saved: [],
        deleted: [],
        unchanged: [],
        held_privacy: [],
        skipped: [],
        changing: [],
        quarantined_roots: [],
        unreadable_roots: [],
        stats,
      };
    }
    rootsDoc = ref.doc;
    rootsRefreshed = true;
    beforePersistSnap = rootsPersistSnap(rootsDoc);
  } else {
    rootsDoc = structuredClone(existingRootsRes.doc);
    beforePersistSnap = rootsPersistSnap(rootsDoc);
    const stale = checkHostRootsStale(rootsDoc, env);
    if (stale.stale) {
      if (stale.setupMismatch) {
        // Return immediately with side: 'none' before touching checkpoints,
        // staging refs, host-cache.json, or host-roots.json (2I, 2N).
        return makeSetupMismatchResult(stale, rootsDoc);
      } else {
        for (const c of stale.changedRoots) {
          if (c.reason.startsWith('unreadable')) unreadableFromStale.set(c.label, c.reason);
        }
        const removedOrReplaced = new Map(
          stale.changedRoots
            .filter((c) => c.reason === 'root removed' || c.reason.startsWith('root identity changed'))
            .map((c) => [c.label, c.reason])
        );
        // Lift quarantine automatically only when a root returns with its exact
        // original (dev, ino) identity.
        if (stale.restoredRoots?.length) {
          const restoredSet = new Set(stale.restoredRoots);
          for (const r of rootsDoc.roots) {
            if (restoredSet.has(r.label)) {
              r.quarantined = false;
              r.quarantine_reason = null;
            }
          }
        }
        const hasRelativeExtra = (rootsDoc.unresolved_extra_dirs ?? []).length > 0 || (rootsDoc.placed_relative_extra_dirs ?? []).length > 0;
        const shouldRefresh =
          stale.configChanged ||
          stale.hasOfflineQuarantine ||
          hasRelativeExtra ||
          stale.changedRoots.some((c) => c.reason === 'root appeared' || c.reason === 'root readable' || c.reason === 'root symlink state changed');

        if (shouldRefresh) {
          const g = getGit({ create: false });
          const ref = refreshHostRoots(paths, env, { g, rootFinder, timeoutMs, now, preserveQuarantine: true, expectedSetup });
          if (ref.ok) {
            rootsDoc = ref.doc;
            rootsRefreshed = true;
            if (rootsDoc.roots.some((r) => Boolean(r.quarantined))) {
              staleReport = stale;
            }
          } else {
            staleReport = stale;
            const changedSet = new Set(stale.changedRoots.filter((c) => !c.reason.startsWith('unreadable')).map((c) => c.label));
            for (const r of rootsDoc.roots) {
              if (stale.configChanged || changedSet.has(r.label)) {
                r.quarantined = true;
                r.quarantine_reason = stale.changedRoots.find((c) => c.label === r.label)?.reason ?? 'config changed and openclaw did not answer';
              } else if ((rootsDoc.placed_relative_extra_dirs ?? []).length > 0 && r.from_relative_extra && !r.quarantined) {
                r.quarantined = true;
                r.quarantine_reason = 'relative skills.load.extraDirs placement could not be verified (openclaw did not answer)';
              }
            }
          }
        } else {
          if (removedOrReplaced.size > 0) {
            staleReport = stale;
            for (const r of rootsDoc.roots) {
              if (removedOrReplaced.has(r.label)) {
                r.quarantined = true;
                r.quarantine_reason = removedOrReplaced.get(r.label);
              }
            }
          } else if (rootsDoc.roots.some((r) => Boolean(r.quarantined))) {
            staleReport = stale;
          }
        }
      }
    } else if ((rootsDoc.unresolved_extra_dirs ?? []).length > 0 || (rootsDoc.placed_relative_extra_dirs ?? []).length > 0) {
      // Relative extraDirs entries (both unresolved and previously placed) are
      // re-verified against the running gateway on each save so a gateway
      // restarted from another working directory never silently captures a
      // stale folder. When OpenClaw does not answer, non-relative roots stay
      // healthy and only previously placed relative extra roots are quarantined.
      const ref = refreshHostRoots(paths, env, { g: getGit({ create: false }), rootFinder, timeoutMs, now, preserveQuarantine: true, expectedSetup });
      if (ref.ok) {
        rootsDoc = ref.doc;
        rootsRefreshed = true;
      } else if ((rootsDoc.placed_relative_extra_dirs ?? []).length > 0) {
        for (const r of rootsDoc.roots) {
          if (r.from_relative_extra && !r.quarantined) {
            r.quarantined = true;
            r.quarantine_reason = 'relative skills.load.extraDirs placement could not be verified (openclaw did not answer)';
          }
        }
      }
    }
  }

  // Enforce write-guard using host-roots.json without invoking openclaw (2I).
  refuseOverlap(paths.gskills, hostGuardFolders(rootsDoc));

  // Read current refs directly from .git without spawning git (falls back to
  // git rev-parse automatically on reftable repos).
  const hasRepoOnDisk = fs.existsSync(path.join(paths.mine, '.git'));
  let directHostRef = hasRepoOnDisk ? readGitRefDirect(paths.mine, HOST_REF) : null;
  let directRecsRef = hasRepoOnDisk ? readGitRefDirect(paths.mine, HOST_RECORDS) : null;
  if (hasRepoOnDisk && (directHostRef === undefined || directRecsRef === undefined)) {
    const g = getGit({ create: false });
    directHostRef = g ? g.rev(HOST_REF) : null;
    directRecsRef = g ? g.rev(HOST_RECORDS) : null;
  }
  const hasPendingCheckpoint = fs.existsSync(checkpointPath(privateDir));

  const cache = readHostCache(paths, directHostRef, directRecsRef);
  const writtenAtNs = cache?.written_at_ns ?? null;

  const mergedSkips = effectiveSkipsForRoots(mergeSkips(rootsDoc.skips, readHostSkipsFile(paths)), rootsDoc.roots);
  const skipRootSet = new Set(mergedSkips.roots);
  const skipSkillSet = new Set(mergedSkips.skills);
  const keepLocalDoc = readHostKeepLocal(paths);
  const keepLocalKeys = Object.keys(keepLocalDoc.skills ?? {}).sort();
  const keepLocalDigestKeys = formatKeepLocalDigestKeys(keepLocalDoc);
  const restoreOpsJournal = scanHostRestoreOpsJournal(paths);
  const activeRestoreKeys = restoreOpsJournal.activePrefixKeys;
  const excludedBaseDirs = new Set(rootsDoc.excluded_bases ?? []);
  // Exclude symlinked roots from allRootReals so a symlink targeting a subdir
  // of a real captured root never hides that subdir from the real root's walk.
  const allRootReals = new Set(rootsDoc.roots.filter((r) => !r.is_symlink).map((r) => r.real));

  // Load active recorded keys BEFORE walking so an absent root that already
  // holds captured skills (e.g. after rebuilding a lost host-roots.json) is
  // quarantined instead of entering walkedRootLabels and triggering 2-absent deletion.
  const recordedKeys = cache?.recorded_keys ?? (
    directRecsRef
      ? Object.entries(readHostRecords(getGit({ create: false }), { hasRef: true, ref: directRecsRef }).skills)
        .filter(([, v]) => !v?.deleted_at)
        .map(([k]) => k)
      : []
  );

  const walkedRoots = [];
  const absentRoots = [];
  const quarantinedRoots = [];
  const unreadableRoots = [];
  const linkedRoots = [];
  const changedEntries = [];
  const unchangedKeys = [];
  const heldPrivacy = [];
  const skippedSkills = [];
  const changingSkills = [];
  const presentKeysInWalkedRoots = new Set();
  const protectedPrefixesInWalkedRoots = [...activeRestoreKeys];
  const walkedRootLabels = new Set();
  const nextCacheSkills = { ...(cache?.skills ?? {}) };
  const nextHeldPrivacy = { ...(rootsDoc.held_privacy ?? {}) };
  const nextKeptLocalPrivacy = { ...(rootsDoc.kept_local_privacy ?? {}) };
  const nextSkippedSkills = { ...(rootsDoc.skipped_skills ?? {}) };
  const nextDepDirs = { ...(rootsDoc.dependency_dirs ?? {}) };
  const nextChangingCounts = { ...(rootsDoc.changing_counts ?? {}) };
  const nextConsecutiveAbsent = { ...(rootsDoc.consecutive_absent ?? {}) };
  const skillMetaUpdates = {};
  const observedRootSkills = new Map();
  let hasUnreadableEntries = false;
  // Anchor racy-clean cutoff BEFORE walking/reading skills (with a 50ms margin
  // covering coarse kernel filesystem ticks) so same-tick edits are never
  // permanently skipped by the stat cache.
  const preWalkFsNs = BigInt(now()) * 1_000_000n - 50_000_000n;

  for (let i = 0; i < (rootsDoc.unresolved_extra_dirs ?? []).length; i++) {
    const u = rootsDoc.unresolved_extra_dirs[i];
    unreadableRoots.push({ label: 'extra-unresolved-' + (i + 1), code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: safeDetail(u.reason) });
  }

  for (const root of rootsDoc.roots) {
    if (isRootSkipped(root, skipRootSet, mergedSkips.path_prefixes)) continue;
    if (root.kind === 'extra' && isExcludedOpenclawExtraDir(root.path, root.real ?? root.path, { stateDir: rootsDoc.setup?.state_dir, env })) {
      continue;
    }
    if (root.quarantined) {
      quarantinedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_ROOTS_STALE', reason: root.quarantine_reason });
      continue;
    }
    if (root.unreadable || unreadableFromStale.has(root.label)) {
      unreadableRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: root.unreadable ?? unreadableFromStale.get(root.label) });
      continue;
    }
    if (!root.exists) {
      const { st: liveSt, err: liveErr, isSymlink: liveLinked } = lstatRootPath(root.path, root.anchor ?? null);
      if (liveErr) {
        unreadableRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: liveErr.code ?? liveErr.message });
        continue;
      }
      if (liveLinked) {
        linkedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_LINKED' });
        continue;
      }
      if (!liveSt) {
        absentRoots.push(root.label);
        continue;
      }
    }
    if (root.is_symlink) {
      linkedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_LINKED' });
      continue;
    }
    if (restoreOpsJournal.activeRootLabels.has(root.label)) {
      walkedRoots.push(root.label);
      walkedRootLabels.add(root.label);
      protectedPrefixesInWalkedRoots.push('host/' + root.label);
      continue;
    }

    const innerReals = new Set([...allRootReals].filter((r) => r !== root.real && withinPath(r, root.real)));
    const disc = discoverSkillsInRoot(root, innerReals, skipSkillSet, excludedBaseDirs, mergedSkips.path_prefixes, restoreOpsJournal.activeOpTempDirs, { stateDir: rootsDoc.setup?.state_dir ?? null, env });
    if (disc.unreadable) {
      unreadableRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: disc.unreadable });
      continue;
    }
    if (disc.missing || disc.identityChanged) {
      root.quarantined = true;
      root.quarantine_reason = disc.missing ? 'root disappeared during walk' : 'root identity changed during walk';
      quarantinedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_ROOTS_STALE', reason: root.quarantine_reason });
      continue;
    }
    if (disc.linkedRoot) {
      linkedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_LINKED' });
      continue;
    }

    walkedRoots.push(root.label);
    walkedRootLabels.add(root.label);
    if (disc.hasUnreadableEntries) hasUnreadableEntries = true;
    for (const pref of disc.protectedPrefixes) protectedPrefixesInWalkedRoots.push(pref);

    // Clear stale per-root skipped/privacy/changing entries for this cleanly
    // walked root before re-populating from the current walk.
    const rootKeyPrefix = 'host/' + root.label + '/';
    for (const k of Object.keys(nextSkippedSkills)) if (k.startsWith(rootKeyPrefix)) delete nextSkippedSkills[k];
    const currentFlaggedForRoot = new Set();
    const currentKeptLocalForRoot = new Set();
    const currentChangingForRoot = new Set();

    for (const sk of disc.skipped) {
      const publicSk = { key: sk.key, code: sk.code, detail: safeDetail(sk.detail) };
      skippedSkills.push(publicSk);
      nextSkippedSkills[sk.key] = { code: sk.code, detail: safeDetail(sk.detail) };
    }

    for (const skill of disc.discovered) {
      presentKeysInWalkedRoots.add(skill.key);
      delete nextConsecutiveAbsent[skill.key];
      const protectKeyEarly = skill.isRootSkill ? 'host/' + skill.rootLabel : skill.key;
      if (activeRestoreKeys.some((p) => skill.key === p || skill.key.startsWith(p + '/') || p.startsWith(skill.key + '/'))) {
        protectedPrefixesInWalkedRoots.push(protectKeyEarly);
        continue;
      }
      const outKey = safeHostKey(skill.key);
      const cachedSkill = cache?.skills?.[skill.key] ?? null;
      const skillCutoffNs = cachedSkill?.verified_at_ns ?? writtenAtNs;
      const isKeepLocal = isSkillKeptLocal(keepLocalDoc, skill);
      const ev = evaluateSkill(skill, cachedSkill, skillCutoffNs, stats, hooks, { skipSkillSet, skipPathPrefixes: mergedSkips.path_prefixes, excludedBaseDirs, innerRootReals: innerReals, keepLocal: isKeepLocal, activeOpTempDirs: restoreOpsJournal.activeOpTempDirs, excludeOpts: { stateDir: rootsDoc.setup?.state_dir ?? null, env } });
      const protectKey = skill.isRootSkill ? 'host/' + skill.rootLabel : skill.key;

      if (ev.changing) {
        protectedPrefixesInWalkedRoots.push(protectKey);
        currentChangingForRoot.add(outKey);
        const prev = nextChangingCounts[outKey] ?? { count: 0, first_seen_at: new Date(now()).toISOString() };
        const count = prev.count + 1;
        const ageMs = now() - Date.parse(prev.first_seen_at);
        const escalated = count >= CHANGING_ESCALATE_RUNS || ageMs >= CHANGING_ESCALATE_MS;
        nextChangingCounts[outKey] = { count, first_seen_at: prev.first_seen_at, escalated };
        changingSkills.push({ key: outKey, code: 'GSKILLS_MINE_HOST_CHANGING', count, escalated });
        continue;
      }

      if (ev.error) {
        protectedPrefixesInWalkedRoots.push(protectKey);
        if (ev.error.code === 'GSKILLS_MINE_HOST_UNREADABLE') hasUnreadableEntries = true;
        const publicErr = { key: outKey, ...ev.error, detail: safeDetail(ev.error.detail) };
        skippedSkills.push(publicErr);
        nextSkippedSkills[outKey] = { code: ev.error.code, detail: safeDetail(ev.error.detail) };
        continue;
      }

      if (ev.flagged) {
        protectedPrefixesInWalkedRoots.push(protectKey);
        currentFlaggedForRoot.add(outKey);
        delete nextDepDirs[skill.key];
        delete nextDepDirs[outKey];
        nextHeldPrivacy[outKey] = { findings: ev.findings, checked_at: new Date(now()).toISOString() };
        heldPrivacy.push({ key: outKey, code: 'GSKILLS_MINE_FLAGGED', findings: ev.findings });
        continue;
      }

      // Only a skill accepted as unchanged or saved may settle whether a legacy
      // record was the extra root itself: a rejected, held, or still-changing
      // folder must never relabel the snapshot that is already recorded.
      observedRootSkills.set(skill.key, Boolean(skill.isRootSkill));

      if (ev.depDirs?.length) nextDepDirs[outKey] = ev.depDirs.map((d) => safeDetail(d));
      else delete nextDepDirs[outKey];

      delete nextHeldPrivacy[skill.key];
      delete nextHeldPrivacy[outKey];
      if (ev.keptLocal && ev.privacyFindings?.length) {
        currentKeptLocalForRoot.add(outKey);
        nextKeptLocalPrivacy[outKey] = { findings: ev.privacyFindings, checked_at: new Date(now()).toISOString() };
      } else {
        delete nextKeptLocalPrivacy[skill.key];
        delete nextKeptLocalPrivacy[outKey];
      }
      const baseLabel = path.basename(skill.relPath);
      const safeName = (ev.frontmatterName && scanPathOrText(ev.frontmatterName).length === 0)
        ? ev.frontmatterName
        : (scanPathOrText(baseLabel).length === 0 ? baseLabel : 'skill');
      if (ev.unchanged) {
        unchangedKeys.push(skill.key);
        nextCacheSkills[skill.key] = {
          verified_at_ns: ev.cacheHit ? (cachedSkill?.verified_at_ns ?? String(preWalkFsNs)) : String(preWalkFsNs),
          files: ev.cacheEntries,
          frontmatter_name: ev.frontmatterName,
          ...(ev.keptLocal ? { keep_local: true, privacy_findings: ev.privacyFindings ?? [] } : {}),
        };
      } else {
        changedEntries.push({
          key: skill.key,
          files: ev.files,
          frontmatterName: safeName,
          rootKind: skill.rootKind,
          rootLabel: skill.rootLabel,
          keepLocal: Boolean(ev.keptLocal),
        });
        nextCacheSkills[skill.key] = {
          verified_at_ns: String(preWalkFsNs),
          files: ev.cacheEntries,
          frontmatter_name: ev.frontmatterName,
          ...(ev.keptLocal ? { keep_local: true, privacy_findings: ev.privacyFindings ?? [] } : {}),
        };
        skillMetaUpdates[skill.key] = {
          name: safeName,
          source_kind: skill.rootKind,
          root_label: skill.rootLabel,
          ownership: 'unknown',
          is_root_skill: Boolean(skill.isRootSkill),
          ...(ev.keptLocal ? { keep_local: true } : {}),
          updated_at: new Date(now()).toISOString(),
        };
      }
    }

    // Prune resolved or removed held_privacy / kept_local_privacy / changing_counts entries for this root.
    for (const k of Object.keys(nextHeldPrivacy)) {
      if (k.startsWith(rootKeyPrefix) && !currentFlaggedForRoot.has(k)) delete nextHeldPrivacy[k];
    }
    for (const k of Object.keys(nextKeptLocalPrivacy)) {
      if (k.startsWith(rootKeyPrefix) && !currentKeptLocalForRoot.has(k)) delete nextKeptLocalPrivacy[k];
    }
    for (const k of Object.keys(nextChangingCounts)) {
      if (k.startsWith(rootKeyPrefix) && !currentChangingForRoot.has(k)) delete nextChangingCounts[k];
    }
  }

  // 2-absent deletion rule (2K): only for ACTIVE recorded skills belonging to
  // cleanly walked roots, and NEVER for skills under an unreadable/protected or
  // operator-skipped prefix (even when the skipped folder is gone from disk).
  const rootByLabel = new Map(rootsDoc.roots.map((r) => [r.label, r]));
  const isSkippedKey = (key) => {
    for (const sk of skipSkillSet) {
      if (key === sk || key.startsWith(sk + '/')) return true;
    }
    if (mergedSkips.path_prefixes.length) {
      const parts = key.split('/');
      const r = rootByLabel.get(parts[1]);
      if (r) {
        const segs = parts.slice(2);
        const isDepth0 = isSyntheticDepth0Key(r, segs);
        const baseReal = r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path));
        const keyPath = isDepth0 ? baseReal : path.join(baseReal, ...segs);
        if (mergedSkips.path_prefixes.some((p) => withinPath(keyPath, p))) return true;
      }
    }
    return false;
  };
  const isProtected = (key) =>
    protectedPrefixesInWalkedRoots.some((p) => key === p || key.startsWith(p + '/')) || isSkippedKey(key);
  const deletions = [];
  if (!restoreOpsJournal.hasUnknown) for (const key of recordedKeys) {
    const m = /^host\/([^/]+)\//.exec(key);
    const rootLabel = m?.[1];
    if (!rootLabel || !walkedRootLabels.has(rootLabel)) continue;
    if (presentKeysInWalkedRoots.has(key) || isProtected(key)) continue;
    const misses = (nextConsecutiveAbsent[key] ?? 0) + 1;
    nextConsecutiveAbsent[key] = misses;
    if (misses >= 2) {
      deletions.push(key);
      delete nextCacheSkills[key];
      delete nextHeldPrivacy[key];
      delete nextHeldPrivacy[safeHostKey(key)];
      delete nextDepDirs[key];
      delete nextDepDirs[safeHostKey(key)];
    }
  }

  const needsWrite = persistRootsAllowed && (changedEntries.length > 0 || deletions.length > 0 || (hasPendingCheckpoint && walkedRoots.length > 0));
  let commit = directHostRef ?? null;
  let recordsCommit = directRecsRef ?? null;
  let batchMeta = null;

  if (needsWrite) {
    const g = getGit({ create: true });
    const baseHost = directHostRef ?? null;
    const baseRecs = directRecsRef ?? null;
    if (g.rev(HOST_REF) !== baseHost || g.rev(HOST_RECORDS) !== baseRecs) {
      throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Host capture refs changed while scanning, so nothing was published.', {
        fix: 'Run gskills mine save again',
        recovery: 'Existing host history is unchanged.',
      });
    }
    const hostRecs = readHostRecords(g, { hasRef: Boolean(baseRecs), ref: baseRecs });

    for (const r of rootsDoc.roots) {
      hostRecs.roots[r.label] = { kind: r.kind, fingerprint: r.fingerprint };
    }
    hostRecs.next_index = rootsDoc.next_index ?? hostRecs.next_index;
    // Backfill is_root_skill on unchanged pre-upgrade records observed in walked roots.
    for (const [k, isRoot] of observedRootSkills.entries()) {
      if (hostRecs.skills[k] && typeof hostRecs.skills[k].is_root_skill !== 'boolean') {
        hostRecs.skills[k] = { ...hostRecs.skills[k], is_root_skill: isRoot };
      }
    }
    for (const [k, meta] of Object.entries(skillMetaUpdates)) {
      hostRecs.skills[k] = { ...meta, deleted_at: null };
    }
    for (const k of deletions) {
      if (hostRecs.skills[k]) hostRecs.skills[k] = { ...hostRecs.skills[k], deleted_at: new Date(now()).toISOString() };
      else delete hostRecs.skills[k];
      delete nextConsecutiveAbsent[k];
    }

    const activeRecordedKeys = Object.entries(hostRecs.skills)
      .filter(([, v]) => !v?.deleted_at)
      .map(([k]) => k)
      .sort();

    const recordsJson = JSON.stringify(hostRecs, null, 2) + '\n';
    const batchEntries = changedEntries.map((e) => ({ key: e.key, files: e.files }));
    const binding = {
      base_target: baseHost,
      base_records: baseRecs,
      roots_digest: computeRootsDigest(rootsDoc, keepLocalDigestKeys),
      content_digest: computeContentDigest(batchEntries, deletions, hostRecs),
      policy_gen: CAPTURE_POLICY_GEN,
      scanner_gen: SCANNER_GEN,
      replace_policy: 2,
    };

    const protectedReplaceKeys = new Set(activeRecordedKeys.filter((k) => isProtected(k)));
    const summaryCount = changedEntries.length + deletions.length;
    batchMeta = writeBatch(g, {
      targetRef: HOST_REF,
      recordsRef: HOST_RECORDS,
      baseTargetCommit: baseHost,
      baseRecordsCommit: baseRecs,
      entries: batchEntries,
      deletions,
      survivingKeys: new Set(activeRecordedKeys),
      protectedReplaceKeys,
      recordsJson,
      binding,
      privateDir,
      message: 'host capture: ' + summaryCount + ' skill' + (summaryCount === 1 ? '' : 's') + ' updated\n\n' + formatHostRootSkillsTrailer(hostRecs),
      recordsMessage: 'host capture records',
      checkpointBytes,
      now,
      skipGc,
      hooks,
    });
    commit = batchMeta.commit;
    recordsCommit = batchMeta.recordsCommit;

    if (commit && recordsCommit) {
      for (const e of changedEntries) {
        const prefix = e.key + '/';
        for (const k of Object.keys(nextCacheSkills)) {
          if (k.startsWith(prefix) && !protectedReplaceKeys.has(k)) delete nextCacheSkills[k];
        }
      }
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
  } else if (persistRootsAllowed && stats.bytesRead > 0 && commit && recordsCommit && Object.keys(nextCacheSkills).length > 0) {
    writeHostCache(paths, {
      schema: HOST_SCHEMA,
      host_ref: commit,
      host_records_ref: recordsCommit,
      policy_gen: CAPTURE_POLICY_GEN,
      scanner_gen: SCANNER_GEN,
      written_at_ns: String(preWalkFsNs),
      recorded_keys: recordedKeys,
      skills: nextCacheSkills,
    }, preWalkFsNs);
  }

  if (persistRootsAllowed) {
    rootsDoc.held_privacy = nextHeldPrivacy;
    rootsDoc.kept_local_privacy = nextKeptLocalPrivacy;
    rootsDoc.skipped_skills = nextSkippedSkills;
    rootsDoc.consecutive_absent = nextConsecutiveAbsent;
    rootsDoc.changing_counts = nextChangingCounts;
    rootsDoc.dependency_dirs = nextDepDirs;
    if (rootsRefreshed || rootsPersistSnap(rootsDoc) !== beforePersistSnap) {
      writeHostRoots(paths, rootsDoc);
    }
  }

  const hasProblemRoots = quarantinedRoots.length > 0 || unreadableRoots.length > 0 || hasUnreadableEntries || Boolean(staleReport);
  const walkedNoneWithRoots = walkedRoots.length === 0 && (hasProblemRoots || linkedRoots.length > 0 || rootsDoc.roots.length > 0);
  let exitCode = 0;
  let code = null;
  let outcome = 'success';
  if (walkedNoneWithRoots) {
    exitCode = 4;
    code = 'GSKILLS_MINE_HOST_NOTHING_SAVED';
    outcome = staleReport?.setupMismatch ? 'stale' : 'partial';
  } else if (hasProblemRoots) {
    exitCode = 1;
    code = 'GSKILLS_MINE_HOST_PARTIAL';
    outcome = 'partial';
  }

  return {
    schema: HOST_SCHEMA,
    outcome,
    exit_code: exitCode,
    ...(code ? { code } : {}),
    commit,
    records_commit: recordsCommit,
    repo_created: repoCreated,
    roots_refreshed: rootsRefreshed,
    roots_walked: walkedRoots.length,
    roots_total: rootsDoc.roots.length,
    saved: changedEntries.map((e) => ({ key: safeHostKey(e.key), name: e.frontmatterName || (scanPathOrText(path.basename(e.key)).length === 0 ? path.basename(e.key) : 'skill'), root: e.rootLabel, ...(e.keepLocal ? { keep_local: true } : {}) })),
    deleted: deletions.map((k) => safeHostKey(k)),
    unchanged: unchangedKeys.map((k) => safeHostKey(k)),
    held_privacy: heldPrivacy,
    keep_local: keepLocalKeys.map((k) => safeHostKey(k)),
    skipped: skippedSkills,
    changing: changingSkills,
    quarantined_roots: quarantinedRoots,
    unreadable_roots: unreadableRoots,
    linked_roots: linkedRoots,
    skipped_openclaw: sanitizeSkippedOpenclaw(rootsDoc.skipped_openclaw),
    stale: staleReport,
    batch: batchMeta,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Stage 2 PR 12a-2: Host controls, skips, preview, schedule, launcher,
// rollback stub, log/diff, summary formatting, and status/doctor views.
// ---------------------------------------------------------------------------

export const HOST_DOCS_LINK = 'docs/my-skills.md#on-an-openclaw-host';
export const LAUNCHER_ENV_KEYS = [
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_CONFIG_PATH',
  'OPENCLAW_PROFILE',
  'OPENCLAW_HOME',
  'OPENCLAW_WORKSPACE_DIR',
  'GBRAIN_HOME',
];
// The first two lines of the files gskills writes at the launcher path. Only a
// file that starts with one of them is gskills' own to rewrite or remove.
const LAUNCHER_HEADER = '#!/bin/sh\n# gskills OpenClaw host capture launcher (capture-only; zero secrets)\n';
const ROLLBACK_STUB_HEADER = '#!/bin/sh\n# gskills OpenClaw host capture rollback stub (self-contained; zero gskills code needed)\n';
const DEFAULT_BUSY_QUIET_MS = 2 * 60 * 60 * 1000;
export const ROOT_LABEL_RE = /^(?:(?:workspace|project|extra)-[1-9]\d*|(?:managed|personal-agents)(?:-[2-9]\d*)?)$/;

export const hostOffFile = (paths) => path.join(privateRoot(paths), 'host-capture.off');
export const hostSkipsFile = (paths) => path.join(privateRoot(paths), 'host-skips.json');
export const hostKeepLocalFile = (paths) => path.join(privateRoot(paths), 'host-keep-local.json');
export const hostSaveStateFile = (paths) => path.join(privateRoot(paths), 'host-save-state.json');
export const hostLauncherPath = (paths) => paths.launcher ?? path.join(paths.gskills, 'bin', 'gskills-mine-save');

export function readHostKeepLocal(paths) {
  const file = hostKeepLocalFile(paths);
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return { schema: HOST_SCHEMA, skills: {} };
    const doc = readJson(file, null);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { schema: HOST_SCHEMA, skills: {} };
    const skills = {};
    if (doc.skills && typeof doc.skills === 'object' && !Array.isArray(doc.skills)) {
      for (const [k, v] of Object.entries(doc.skills)) {
        if (isValidHostKey(k)) {
          skills[k] = {
            added_at: typeof v?.added_at === 'string' ? v.added_at : null,
            ...(typeof v?.is_root_skill === 'boolean' ? { is_root_skill: v.is_root_skill } : {}),
            ...(typeof v?.root_real === 'string' && v.root_real ? { root_real: v.root_real } : {}),
            ...(typeof v?.dir_real === 'string' && v.dir_real ? { dir_real: v.dir_real } : {}),
          };
        }
      }
    }
    return { schema: HOST_SCHEMA, skills };
  } catch {
    return { schema: HOST_SCHEMA, skills: {} };
  }
}

export function writeHostKeepLocal(paths, doc) {
  const file = hostKeepLocalFile(paths);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new GskillsError('GSKILLS_MINE_ADMISSION', file + ' is a symbolic link or not a regular file, so gskills will not write through it. Nothing was changed.', {
      fix: 'Remove ' + file + ' yourself, then run the command again',
    });
  }
  ensurePrivateDir(paths);
  const skills = {};
  for (const k of Object.keys(doc?.skills ?? {}).sort()) {
    if (isValidHostKey(k)) {
      const v = doc.skills[k];
      skills[k] = {
        added_at: v?.added_at ?? new Date().toISOString(),
        ...(typeof v?.is_root_skill === 'boolean' ? { is_root_skill: v.is_root_skill } : {}),
        ...(typeof v?.root_real === 'string' && v.root_real ? { root_real: v.root_real } : {}),
        ...(typeof v?.dir_real === 'string' && v.dir_real ? { dir_real: v.dir_real } : {}),
      };
    }
  }
  writeJson(file, { schema: HOST_SCHEMA, skills }, 0o600);
}

export function isSkillKeptLocal(keepLocalDoc, skill) {
  const entry = keepLocalDoc?.skills?.[skill?.key];
  if (!entry) return false;
  const isExtraRootKey = skill.rootKind === 'extra' && skill.relPath === '_root';
  if (typeof entry.is_root_skill === 'boolean') {
    if (entry.is_root_skill !== Boolean(skill.isRootSkill)) return false;
  } else if (isExtraRootKey) {
    // Legacy entries for an extra root's _root key without an explicit
    // root-vs-child discriminator are ambiguous between the enclosing extra
    // root and a literal _root/ child, so neither is kept local until rebound.
    return false;
  }
  if (entry.root_real && skill.rootReal && skill.rootReal !== entry.root_real) return false;
  if (entry.dir_real && skill.dir) {
    const liveReal = realPathSafe(skill.dir) ?? ocRealPath(skill.dir);
    if (liveReal !== entry.dir_real) return false;
  }
  return true;
}

export function formatKeepLocalDigestKeys(keepLocalDoc) {
  return Object.entries(keepLocalDoc?.skills ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => (
      typeof v?.is_root_skill === 'boolean'
        ? k + ':' + (v.is_root_skill ? 'root' : 'child') + (v.dir_real ? ':' + sha256(v.dir_real).slice(0, 12) : '')
        : k
    ));
}

export function formatHostRootSkillsTrailer(hostRecs) {
  const rootSkills = [];
  const unknownRootSkills = [];
  for (const [k, v] of Object.entries(hostRecs?.skills ?? {})) {
    if (!isValidHostKey(k) || v?.deleted_at) continue;
    if (v?.is_root_skill === true) {
      rootSkills.push(k);
    } else if (typeof v?.is_root_skill !== 'boolean' && v?.source_kind === 'extra' && /^host\/[^/]+\/_root$/.test(k)) {
      unknownRootSkills.push(k);
    }
  }
  rootSkills.sort();
  unknownRootSkills.sort();
  const lines = ['Host-Root-Skills: ' + (rootSkills.length ? rootSkills.join(', ') : 'none')];
  if (unknownRootSkills.length) {
    lines.push('Host-Root-Skills-Unknown: ' + unknownRootSkills.join(', '));
  }
  return lines.join('\n');
}

// Statuses of a restore operation that is not mid-flight. A record with any
// other status that is not active is treated as unknown, never as finished.
const SETTLED_RESTORE_OP_STATUSES = new Set(['pending', 'completed', 'undone', 'rolled_back']);

// Shared fail-closed read-only journal reader for $GSKILLS_HOME/private/host-restore-ops/.
// Used by recovery inspection, restore admission, and captureHost 2-absent protection.
export function scanHostRestoreOpsJournal(paths) {
  const dir = path.join(privateRoot(paths), 'host-restore-ops');
  const activeKeys = [];
  const activePrefixKeys = [];
  const activeRootLabels = new Set();
  const activeRecords = [];
  const activeOpTempDirs = new Set();
  const unknownEntries = [];
  let dirSt;
  try {
    dirSt = fs.lstatSync(dir, { throwIfNoEntry: false });
  } catch (e) {
    unknownEntries.push({ file: dir, name: 'host-restore-ops', error: e?.code ?? e?.message ?? 'unreadable ops dir' });
    return { activeKeys, activePrefixKeys, activeRootLabels, activeRecords, activeOpTempDirs, unknownEntries, hasUnknown: true };
  }
  if (!dirSt) return { activeKeys, activePrefixKeys, activeRootLabels, activeRecords, activeOpTempDirs, unknownEntries, hasUnknown: false };
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    unknownEntries.push({ file: dir, name: 'host-restore-ops', error: 'host-restore-ops is not a real directory' });
    return { activeKeys, activePrefixKeys, activeRootLabels, activeRecords, activeOpTempDirs, unknownEntries, hasUnknown: true };
  }
  let entries;
  try {
    entries = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch (e) {
    unknownEntries.push({ file: dir, name: 'host-restore-ops', error: e?.code ?? e?.message ?? 'unreadable ops dir' });
    return { activeKeys, activePrefixKeys, activeRootLabels, activeRecords, activeOpTempDirs, unknownEntries, hasUnknown: true };
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.lstatSync(full, { throwIfNoEntry: false });
    } catch (e) {
      unknownEntries.push({ file: full, name, error: e?.code ?? e?.message ?? 'unreadable op file' });
      continue;
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      unknownEntries.push({ file: full, name, error: 'op record is a symlink or not a regular file' });
      continue;
    }
    let doc;
    try {
      const text = fs.readFileSync(full, 'utf8');
      doc = JSON.parse(text);
    } catch (e) {
      unknownEntries.push({ file: full, name, error: e?.code ?? e?.message ?? 'corrupt op record' });
      continue;
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.op_id !== 'string' || typeof doc.status !== 'string' || typeof doc.host_key !== 'string' || !isValidHostKey(doc.host_key)) {
      unknownEntries.push({ file: full, name, error: 'malformed op record missing required fields' });
      continue;
    }
    const active = doc.status === 'in_progress' || doc.status === 'undo_in_progress';
    if (!active && !SETTLED_RESTORE_OP_STATUSES.has(doc.status)) {
      unknownEntries.push({ file: full, name, error: 'op record has an unrecognized status' });
      continue;
    }
    if (active) {
      activeKeys.push(doc.host_key);
      const rootLabel = typeof doc.root_label === 'string' && doc.root_label ? doc.root_label : doc.host_key.split('/')[1];
      if (doc.is_depth0 && rootLabel) {
        activeRootLabels.add(rootLabel);
        activePrefixKeys.push('host/' + rootLabel);
      } else {
        activePrefixKeys.push(doc.host_key);
      }
      activeRecords.push({ file: full, op: doc });
      const tempPaths = typeof doc.op_temp_dir === 'string' && doc.op_temp_dir
        ? [doc.op_temp_dir]
        : [doc.stage_dir, doc.old_park_dir, doc.undo_stage, doc.undo_park].filter((p) => typeof p === 'string' && p);
      for (const tp of tempPaths) {
        activeOpTempDirs.add(tp);
        const rp = realPathSafe(tp);
        if (rp) activeOpTempDirs.add(rp);
      }
    }
  }
  return { activeKeys, activePrefixKeys, activeRootLabels, activeRecords, activeOpTempDirs, unknownEntries, hasUnknown: unknownEntries.length > 0 };
}

export function hostCaptureEnvOff(env = process.env) {
  const v = String(env?.GSKILLS_MINE_HOST ?? '').trim().toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

export function hostCaptureFileOff(paths) {
  return fs.existsSync(hostOffFile(paths));
}

export function hostCaptureOn(paths, env = process.env) {
  return !hostCaptureEnvOff(env) && !hostCaptureFileOff(paths);
}

export function setHostCapture(paths, env, on, { expectedSetup = null } = {}) {
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, expectedSetup);
  const file = hostOffFile(paths);
  if (on) {
    const privDir = privateRoot(paths);
    const privSt = fs.lstatSync(privDir, { throwIfNoEntry: false });
    if (privSt) {
      if (privSt.isSymbolicLink() || !privSt.isDirectory()) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', privDir + ' is a symbolic link or not a directory, so gskills will not remove files through it. Nothing was changed.', {
          fix: 'Remove ' + privDir + ' and replace it with a real directory, then run the command again',
        });
      }
      const fileSt = fs.lstatSync(file, { throwIfNoEntry: false });
      if (fileSt && (fileSt.isSymbolicLink() || !fileSt.isFile())) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', file + ' is a symbolic link or not a regular file, so gskills will not remove it. Nothing was changed.', {
          fix: 'Remove ' + file + ' yourself, then run the command again',
        });
      }
      try { fs.rmSync(file, { force: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  } else {
    ensurePrivateDir(paths);
    writeFileAtomic(file, 'Host capture is off. Run "gskills mine host on" to resume it.\n', 0o600);
  }
  return {
    schema: HOST_SCHEMA,
    host_capture: on ? 'on' : 'off',
    env_off: hostCaptureEnvOff(env),
    enabled: hostCaptureOn(paths, env),
  };
}

function normalizeSkips(sk) {
  const roots = [...new Set((Array.isArray(sk?.roots) ? sk.roots : []).filter((x) => typeof x === 'string' && x.trim()))].sort();
  const skills = [...new Set((Array.isArray(sk?.skills) ? sk.skills : []).filter((x) => typeof x === 'string' && x.trim()))].sort();
  const path_prefixes = [...new Set((Array.isArray(sk?.path_prefixes) ? sk.path_prefixes : []).filter((x) => typeof x === 'string' && path.isAbsolute(x)))].sort();
  return { roots, skills, path_prefixes };
}

export function isRootSkipped(root, skipRootSet, pathPrefixes = []) {
  if (skipRootSet.has(root.label) || skipRootSet.has(root.path) || (root.real && skipRootSet.has(root.real))) return true;
  if (Array.isArray(pathPrefixes) && pathPrefixes.length) {
    const rReal = root.real ?? (realPathSafe(root.path) ?? ocRealPath(root.path));
    for (const p of pathPrefixes) {
      if (withinPath(rReal, p) || withinPath(root.path, p)) return true;
    }
  }
  return false;
}

export function readHostSkipsFile(paths) {
  const doc = readJson(hostSkipsFile(paths), null);
  return normalizeSkips(doc);
}

export function isSyntheticDepth0Key(root, segs) {
  if (root?.kind !== 'extra' || segs.length !== 1 || segs[0] !== '_root') return false;
  if (!root.path) return true;
  try {
    return Boolean(fs.lstatSync(path.join(root.path, 'SKILL.md'), { throwIfNoEntry: false }))
      || !fs.lstatSync(path.join(root.path, '_root'), { throwIfNoEntry: false });
  } catch {
    return true;
  }
}

function hasSymlinkUnderRoot(rootPath, segs) {
  let cur = rootPath;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur, { throwIfNoEntry: false });
    } catch {
      return true;
    }
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function resolveNonSymlinkSkillPrefix(root, segs) {
  if (!root?.path || root.is_symlink || isSyntheticDepth0Key(root, segs)) return null;
  if (hasSymlinkUnderRoot(root.path, segs)) return null;
  const baseReal = root.real ?? (realPathSafe(root.path) ?? ocRealPath(root.path));
  const target = path.join(baseReal, ...segs);
  return path.isAbsolute(target) ? target : null;
}

export function mergeSkips(a, b) {
  const na = normalizeSkips(a);
  const nb = normalizeSkips(b);
  return normalizeSkips({
    roots: [...na.roots, ...nb.roots],
    skills: [...na.skills, ...nb.skills],
    path_prefixes: [...na.path_prefixes, ...nb.path_prefixes],
  });
}

export function effectiveSkipsForRoots(skips, roots = []) {
  const norm = normalizeSkips(skips);
  if (!norm.skills.length || !Array.isArray(roots) || !roots.length) return norm;
  const byLabel = new Map(roots.filter((r) => r?.label && r?.path).map((r) => [r.label, r]));
  const prefixes = new Set(norm.path_prefixes);
  for (const sk of norm.skills) {
    if (!sk.startsWith('host/')) continue;
    const [, label, ...segs] = sk.split('/');
    if (!label || !segs.length) continue;
    const root = byLabel.get(label);
    const prefix = resolveNonSymlinkSkillPrefix(root, segs);
    if (prefix) prefixes.add(prefix);
  }
  return { roots: norm.roots, skills: norm.skills, path_prefixes: [...prefixes].sort() };
}

// The skip list as output may show it: no absolute path prefixes, and private
// root paths and skill names redacted.
function publicSkips(skips) {
  return {
    roots: (skips?.roots ?? []).map((r) => safeDetail(r)),
    skills: (skips?.skills ?? []).map((s) => safeHostKey(s)),
  };
}

export function readHostSkips(paths) {
  const rootsRes = readHostRoots(paths);
  const fromRoots = rootsRes.status === 'ok' ? rootsRes.doc?.skips : null;
  return mergeSkips(fromRoots, readHostSkipsFile(paths));
}

export function isValidHostKey(key) {
  if (typeof key !== 'string' || !key.startsWith('host/')) return false;
  if (key.endsWith('/') || key.includes('//')) return false;
  const parts = key.split('/');
  if (parts.length < 3) return false;
  const label = parts[1];
  if (!ROOT_LABEL_RE.test(label)) return false;
  const rel = parts.slice(2);
  if (rel.length === 1 && rel[0] === '_root') return true;
  if (rel.length > MAX_HOST_DEPTH) return false;
  return rel.every((seg) => validHostSegment(seg));
}

export function resolveHostNameFromLiveAndRecords(rootsDoc, target, { hostRecs = null, extraKeys = [], env = process.env } = {}) {
  if (!target || typeof target !== 'string' || target.startsWith('host/')) return [];
  const matches = new Set();
  if (hostRecs?.skills) {
    const active = [];
    const deleted = [];
    for (const [k, v] of Object.entries(hostRecs.skills)) {
      if (!isValidHostKey(k)) continue;
      const leaf = path.basename(k);
      if (v?.name === target || (!v?.name && leaf === target)) {
        if (v?.deleted_at) deleted.push(k);
        else active.push(k);
      }
    }
    for (const k of (active.length ? active : deleted)) matches.add(k);
  }
  const roots = rootsDoc?.roots ?? [];
  const allRootReals = new Set(roots.filter((r) => !r.is_symlink && r.real).map((r) => r.real));
  const excludedBaseDirs = new Set(rootsDoc?.excluded_bases ?? []);
  for (const root of roots) {
    if (!root?.path || !root.exists || root.is_symlink || root.quarantined || root.unreadable) continue;
    const innerReals = new Set([...allRootReals].filter((r) => r !== root.real && withinPath(r, root.real)));
    const disc = discoverSkillsInRoot(root, innerReals, new Set(), excludedBaseDirs, [], null, { stateDir: rootsDoc?.setup?.state_dir ?? null, env });
    for (const sk of disc.discovered ?? []) {
      const leaf = path.basename(sk.relPath);
      let fmName = null;
      try {
        const mdPath = path.join(sk.dir, 'SKILL.md');
        const st = fs.lstatSync(mdPath, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile() && st.size <= HOST_LIMITS.skillMd) {
          const fm = parseFrontmatter(fs.readFileSync(mdPath, 'utf8'));
          if (typeof fm?.name === 'string' && fm.name.trim()) fmName = fm.name.trim();
        }
      } catch {}
      if (fmName === target || (!fmName && leaf === target)) {
        matches.add(sk.key);
      }
    }
  }
  for (const k of extraKeys) {
    if (isValidHostKey(k) && path.basename(k) === target) matches.add(k);
  }
  return [...matches].sort();
}

function resolveSkipTarget(paths, env, rawTarget, rootsDoc, { refuseFiles = false, hostRecs = null, extraKeys = [] } = {}) {
  const target = String(rawTarget ?? '').trim();
  if (!target) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine host skip/unskip needs a root label or host path.', {
      fix: 'gskills mine host skip <label | host/<label>/<path> | path>   (gskills mine host roots lists labels)',
    });
  }
  const roots = rootsDoc?.roots ?? [];
  const byLabel = new Map(roots.map((r) => [r.label, r]));
  // Capture leaves out whole skill folders and roots, never one file inside a
  // skill, so a file target is refused rather than acknowledged and still saved.
  const refuseFile = (file) => {
    if (!refuseFiles || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return;
    throw new GskillsError('GSKILLS_USAGE', '"' + safeDetail(target) + '" is a file, and gskills mine host skip leaves out whole skill folders or roots, not single files. Nothing was changed.', {
      fix: 'Pass the skill folder that holds it (host/<label>/<path> or its path), or a root label from gskills mine host roots',
    });
  };

  if (byLabel.has(target) || ROOT_LABEL_RE.test(target)) {
    return { kind: 'root', values: [target] };
  }
  if (/^host\/[^/]+$/.test(target)) {
    const label = target.slice('host/'.length);
    if (byLabel.has(label) || ROOT_LABEL_RE.test(label)) return { kind: 'root', values: [label] };
  }
  const findNestedRoots = (dirAbs, dirReal, excludeLabel = null) => [...new Set(
    roots
      .filter((r) => r.label !== excludeLabel)
      .map((r) => ({ r, rReal: r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path)) }))
      .filter(({ r, rReal }) => withinPath(rReal, dirReal) || withinPath(r.path, dirAbs))
      .map(({ r }) => r.label)
  )].sort();

  if (target.startsWith('host/')) {
    if (!isValidHostKey(target)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid host path "' + safeDetail(target) + '".', {
        fix: 'Use host/<label>/<path> (for example host/workspace-1/my-skill) or a root label from gskills mine host roots',
      });
    }
    let resolvedKey = target;
    if (hasRedactedHostSegment(target)) {
      const filterLabel = target.split('/')[1];
      const cands = collectHostCandidateKeys(paths, { rootsDoc, hostRecs, extraKeys, filterLabel, env });
      const redRes = resolveRedactedHostKey(target, cands);
      if (redRes.kind === 'ambiguous') {
        throw new GskillsError('GSKILLS_USAGE', 'More than one host skill matches redacted key "' + safeDetail(target) + '". Pass a folder path or root label instead.', {
          fix: 'Run gskills mine host roots to inspect local folders',
        });
      }
      if (redRes.kind === 'none') {
        throw new GskillsError('GSKILLS_USAGE', 'No recorded host root or skill matches "' + safeDetail(target) + '".', {
          fix: 'Run gskills mine status or gskills mine host roots to see current host skills',
        });
      }
      resolvedKey = redRes.key;
    }
    const [, keyLabel, ...keySegs] = resolvedKey.split('/');
    const keyRoot = byLabel.get(keyLabel);
    const isDepth0Key = isSyntheticDepth0Key(keyRoot, keySegs);
    if (keyRoot?.path && !isDepth0Key) {
      const keyAbs = path.join(keyRoot.path, ...keySegs);
      refuseFile(keyAbs);
      if (keySegs[0] === '_root' && keyRoot.kind === 'extra') {
        let literalRootDir = null;
        try { literalRootDir = fs.lstatSync(path.join(keyRoot.path, '_root'), { throwIfNoEntry: false }); } catch {}
        if (!literalRootDir?.isDirectory()) {
          refuseFile(path.join(keyRoot.path, ...keySegs.slice(1)));
          if (refuseFiles) {
            const directKey = 'host/' + keyLabel + '/' + keySegs.slice(1).join('/');
            throw new GskillsError('GSKILLS_USAGE', '"' + safeDetail(resolvedKey) + '" mixes the synthetic _root key with a subpath on a depth-0 extra root. Nothing was changed.', {
              fix: 'Use ' + shellSafeHostKeyArg(directKey) + ' (or its folder path) to skip a subfolder, or host/' + keyLabel + '/_root to skip the depth-0 skill itself',
            });
          }
        }
      }
      const safePrefix = resolveNonSymlinkSkillPrefix(keyRoot, keySegs);
      const nestedRoots = safePrefix ? findNestedRoots(keyAbs, safePrefix, keyRoot.label) : [];
      return { kind: 'skill', values: [resolvedKey], nestedRoots, ...(safePrefix ? { pathPrefix: safePrefix } : {}) };
    }
    return { kind: 'skill', values: [resolvedKey], nestedRoots: [] };
  }
  const looksLikePath = path.isAbsolute(target) ||
    target === '~' || target.startsWith('~/') ||
    target === '.' || target === '..' ||
    target.startsWith('./') || target.startsWith('../') ||
    target.includes('/') || (path.sep !== '/' && target.includes(path.sep));

  // Unambiguous frontmatter skill name resolution runs BEFORE any CWD path
  // guess so a bare name is never hijacked by the caller's working directory.
  if (!looksLikePath) {
    const nameMatches = resolveHostNameFromLiveAndRecords(rootsDoc, target, { hostRecs, extraKeys, env });
    if (nameMatches.length === 1) {
      const hostKey = nameMatches[0];
      const [, keyLabel, ...keySegs] = hostKey.split('/');
      const keyRoot = byLabel.get(keyLabel);
      const safePrefix = resolveNonSymlinkSkillPrefix(keyRoot, keySegs);
      const keyAbs = keyRoot?.path && !isSyntheticDepth0Key(keyRoot, keySegs) ? path.join(keyRoot.path, ...keySegs) : null;
      const nestedRoots = keyAbs && safePrefix ? findNestedRoots(keyAbs, safePrefix, keyRoot.label) : [];
      return { kind: 'skill', values: [hostKey], nestedRoots, ...(safePrefix ? { pathPrefix: safePrefix } : {}), resolvedByName: true };
    }
    if (nameMatches.length > 1) {
      throw new GskillsError('GSKILLS_USAGE', 'More than one host skill is named ' + JSON.stringify(safeDetail(target)) + ': ' + nameMatches.map((k) => safeHostKey(k)).join(', ') + '. Pass the full host/<label>/<path>.', {
        fix: 'gskills mine host skip ' + shellSafeHostKeyArg(nameMatches[0]),
      });
    }
  }

  if (looksLikePath) {
    const expanded = (target === '~' || target.startsWith('~/'))
      ? expandWithBase(target, openclawHomeDir(env))
      : target;
    const abs = path.resolve(expanded);
    const hasSymlinkUnderRoot = (rootPath, segs) => {
      let cur = rootPath;
      for (const seg of segs) {
        cur = path.join(cur, seg);
        const st = fs.lstatSync(cur, { throwIfNoEntry: false });
        if (!st) break;
        if (st.isSymbolicLink()) return true;
      }
      return false;
    };
    // Check lexical containment inside recorded roots BEFORE realPathSafe so a
    // symlink inside one root can never silently retarget skip/unskip at another root.
    const lexRoots = roots
      .filter((r) => r?.path)
      .sort((a, b) => b.path.length - a.path.length);
    for (const r of lexRoots) {
      if (abs === r.path) {
        const absSt = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (absSt?.isSymbolicLink() && !r.is_symlink) {
          throw new GskillsError('GSKILLS_MINE_HOST_LINKED', '"' + safeDetail(target) + '" is a symbolic link, so gskills will not follow it to target a host root. Nothing was changed.', {
            fix: 'Pass the real root label from gskills mine host roots instead',
          });
        }
        return { kind: 'root', values: [r.label] };
      }
      if (withinPath(abs, r.path)) {
        const segs = path.relative(r.path, abs).split(path.sep).filter(Boolean);
        if (hasSymlinkUnderRoot(r.path, segs)) {
          throw new GskillsError('GSKILLS_MINE_HOST_LINKED', '"' + safeDetail(target) + '" is or traverses a symbolic link inside root ' + r.label + ', so gskills will not follow it across roots. Nothing was changed.', {
            fix: 'Pass a real directory path or host/<label>/<path> from gskills mine host roots',
          });
        }
        refuseFile(abs);
        const hostKey = 'host/' + r.label + '/' + segs.join('/');
        if (!isValidHostKey(hostKey)) {
          throw new GskillsError('GSKILLS_USAGE', 'That path does not map to a valid host skill path.', {
            fix: 'Use a root label or host/<label>/<path> from gskills mine host roots',
          });
        }
        const safePrefix = resolveNonSymlinkSkillPrefix(r, segs);
        const nestedRoots = safePrefix ? findNestedRoots(abs, safePrefix, r.label) : [];
        return { kind: 'skill', values: [hostKey], nestedRoots, ...(safePrefix ? { pathPrefix: safePrefix } : {}) };
      }
    }
    const absLstat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (absLstat?.isSymbolicLink()) {
      throw new GskillsError('GSKILLS_MINE_HOST_LINKED', '"' + safeDetail(target) + '" is a symbolic link, so gskills will not follow it to target a host root or skill. Nothing was changed.', {
        fix: 'Pass a real root label or host/<label>/<path> from gskills mine host roots',
      });
    }
    const real = realPathSafe(abs) ?? ocRealPath(abs);
    for (const r of roots) {
      const rReal = r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path));
      if (real === rReal) return { kind: 'root', values: [r.label] };
    }
    const containing = roots
      .map((r) => ({ r, rReal: r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path)) }))
      .filter(({ rReal }) => withinPath(real, rReal))
      .sort((a, b) => b.rReal.length - a.rReal.length);
    if (containing.length) {
      const { r, rReal } = containing[0];
      const rel = path.relative(rReal, real);
      const segs = rel.split(path.sep).filter(Boolean);
      if (!segs.length) return { kind: 'root', values: [r.label] };
      if (hasSymlinkUnderRoot(r.path, segs)) {
        throw new GskillsError('GSKILLS_MINE_HOST_LINKED', '"' + safeDetail(target) + '" traverses a symbolic link inside root ' + r.label + '. Nothing was changed.', {
          fix: 'Pass a real directory path or host/<label>/<path> from gskills mine host roots',
        });
      }
      refuseFile(abs);
      const hostKey = 'host/' + r.label + '/' + segs.join('/');
      if (!isValidHostKey(hostKey)) {
        throw new GskillsError('GSKILLS_USAGE', 'That path does not map to a valid host skill path.', {
          fix: 'Use a root label or host/<label>/<path> from gskills mine host roots',
        });
      }
      const nestedRoots = findNestedRoots(abs, real, r.label);
      return { kind: 'skill', values: [hostKey], nestedRoots, pathPrefix: real };
    }
    // An ancestor path (e.g. an agent workspace directory) expands to every recorded
    // host root whose path sits beneath it so opt-out never silently drops roots.
    const nested = roots
      .map((r) => ({ r, rReal: r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path)) }))
      .filter(({ r, rReal }) => withinPath(rReal, real) || withinPath(r.path, abs))
      .map(({ r }) => r.label);
    if (nested.length) {
      return { kind: 'root', values: [...new Set(nested)].sort(), pathPrefix: real };
    }
  }
  throw new GskillsError('GSKILLS_USAGE', 'No recorded host root or skill matches "' + safeDetail(target) + '".', {
    fix: roots.length
      ? 'Run gskills mine host roots to see recorded roots and labels, or pass host/<label>/<path>'
      : 'Run gskills mine host refresh first, then gskills mine host roots to see root labels',
  });
}

export function skipHostTarget(paths, env, rawTarget, { expectedSetup = null, hostRecs = null, onEcho = null } = {}) {
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, expectedSetup);
  const rootsRes = readHostRoots(paths);
  const doc = rootsRes.status === 'ok' ? structuredClone(rootsRes.doc) : null;
  const resolved = resolveSkipTarget(paths, env, rawTarget, doc, { refuseFiles: true, hostRecs });
  if (resolved.kind === 'skill' && resolved.values.length === 1 && typeof onEcho === 'function') {
    onEcho(safeHostKey(resolved.values[0]));
  }
  const skips = mergeSkips(doc?.skips, readHostSkipsFile(paths));
  const list = resolved.kind === 'root' ? skips.roots : skips.skills;
  const addedTargets = [];
  for (const val of resolved.values) {
    if (!list.includes(val)) {
      list.push(val);
      addedTargets.push(val);
    }
  }
  const nestedRoots = Array.isArray(resolved.nestedRoots) ? resolved.nestedRoots : [];
  let addedPrefix = false;
  if (resolved.pathPrefix && !skips.path_prefixes.includes(resolved.pathPrefix)) {
    skips.path_prefixes.push(resolved.pathPrefix);
    addedPrefix = true;
  }
  const added = addedTargets.length > 0 || addedPrefix;
  const next = normalizeSkips(skips);
  ensurePrivateDir(paths);
  writeJson(hostSkipsFile(paths), { schema: HOST_SCHEMA, ...next }, 0o600);
  if (doc) {
    doc.skips = next;
    writeHostRoots(paths, doc);
  }
  const fmt = (v) => (resolved.kind === 'skill' ? safeHostKey(v) : safeDetail(v));
  const targets = resolved.values.map(fmt);
  return {
    schema: HOST_SCHEMA,
    kind: resolved.kind,
    ...(resolved.kind === 'skill' && targets.length === 1 ? { resolved_path: targets[0] } : {}),
    target: targets.join(', '),
    targets,
    ...(nestedRoots.length ? { nested_roots: nestedRoots.map((r) => safeDetail(r)) } : {}),
    has_path_prefix: Boolean(resolved.pathPrefix && (resolved.kind === 'root' || nestedRoots.length > 0)),
    added,
    added_targets: addedTargets.map(fmt),
    skips: {
      roots: next.roots.map((r) => safeDetail(r)),
      skills: next.skills.map((s) => safeHostKey(s)),
    },
  };
}

export function unskipHostTarget(paths, env, rawTarget, { expectedSetup = null, hostRecs = null, onEcho = null } = {}) {
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, expectedSetup);
  const rootsRes = readHostRoots(paths);
  const doc = rootsRes.status === 'ok' ? structuredClone(rootsRes.doc) : null;
  const skips = mergeSkips(doc?.skips, readHostSkipsFile(paths));

  let resolved = null;
  try {
    resolved = resolveSkipTarget(paths, env, rawTarget, doc, { hostRecs, extraKeys: skips.skills });
  } catch (e) {
    if (e instanceof GskillsError && (e.code === 'GSKILLS_MINE_HOST_LINKED' || /More than one host skill/.test(e.message))) {
      if (e.code === 'GSKILLS_MINE_HOST_LINKED') throw e;
      throw new GskillsError('GSKILLS_USAGE', e.message, {
        fix: e.fix ? e.fix.replace('host skip ', 'host unskip ') : 'gskills mine host unskip host/<label>/<path>',
      });
    }
    resolved = null;
  }
  if (resolved?.kind === 'skill' && resolved.values.length === 1 && typeof onEcho === 'function') {
    onEcho(safeHostKey(resolved.values[0]));
  }
  const rawTrim = String(rawTarget ?? '').trim();
  const rawLooksLikePath = path.isAbsolute(rawTrim) ||
    rawTrim === '~' || rawTrim.startsWith('~/') ||
    rawTrim === '.' || rawTrim === '..' ||
    rawTrim.startsWith('./') || rawTrim.startsWith('../') ||
    rawTrim.includes('/') || (path.sep !== '/' && rawTrim.includes(path.sep));
  const expanded = rawLooksLikePath
    ? ((rawTrim === '~' || rawTrim.startsWith('~/')) ? expandWithBase(rawTrim, openclawHomeDir(env)) : rawTrim)
    : '';
  const absRaw = expanded ? path.resolve(expanded) : '';
  const absRawIsSymlink = Boolean(absRaw && fs.lstatSync(absRaw, { throwIfNoEntry: false })?.isSymbolicLink());
  let removed = false;
  let kind = resolved?.kind ?? 'root';
  let matchedValues = resolved?.values ?? (rawTrim ? [rawTrim] : []);

  const removeFrom = (arr, vals) => {
    const set = new Set(vals.filter(Boolean));
    const dropped = arr.filter((x) => set.has(x));
    const out = arr.filter((x) => !set.has(x));
    return { out, dropped, changed: dropped.length > 0 };
  };

  const realRaw = (absRaw && !absRawIsSymlink) ? (realPathSafe(absRaw) ?? ocRealPath(absRaw)) : '';
  const nestedRoots = Array.isArray(resolved?.nestedRoots) ? resolved.nestedRoots : [];
  const rootMatches = (doc?.roots ?? []).filter((r) => r.label === rawTrim || r.path === absRaw || r.real === absRaw || (realRaw && r.real === realRaw));
  const rootVals = [
    ...(resolved?.kind === 'root' ? resolved.values : []),
    ...rootMatches.flatMap((r) => [r.label, r.path, r.real]),
    rawTrim,
    path.isAbsolute(expanded) ? absRaw : null,
  ];
  const rDrop = removeFrom(skips.roots, rootVals);
  if (rDrop.changed) {
    skips.roots = rDrop.out;
    removed = true;
    if (resolved?.kind !== 'skill') {
      kind = 'root';
      matchedValues = resolved?.kind === 'root' ? resolved.values : rDrop.dropped;
    }
  }

  const targetRoots = (doc?.roots ?? []).filter((r) =>
    rootMatches.includes(r) ||
    (resolved?.kind === 'root' && resolved.values.includes(r.label))
  );

  // If unskipping a standalone root (by label or path) that also lives inside
  // another recorded root, drop the corresponding exact host/<parent>/<rel>
  // skill skip too before computing which parent skill skips still cover it.
  const derivedSkillVals = [];
  if (doc?.roots?.length) {
    const pathCandidates = new Set(
      [
        ...(path.isAbsolute(expanded) ? [realRaw, absRaw] : []),
        ...targetRoots.flatMap((r) => [r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path)), r.path]),
      ].filter(Boolean)
    );
    for (const cand of pathCandidates) {
      for (const r of doc.roots) {
        const rReal = r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path));
        if (cand !== rReal && withinPath(cand, rReal)) {
          const segs = path.relative(rReal, cand).split(path.sep).filter(Boolean);
          if (segs.length) derivedSkillVals.push('host/' + r.label + '/' + segs.join('/'));
        }
      }
    }
  }
  const skillVals = [...(resolved?.kind === 'skill' ? resolved.values : []), ...derivedSkillVals, rawTrim];
  const sDrop = removeFrom(skips.skills, skillVals);
  if (sDrop.changed) {
    skips.skills = sDrop.out;
    removed = true;
    if (resolved?.kind !== 'root') {
      kind = 'skill';
      matchedValues = resolved?.kind === 'skill' ? resolved.values : sDrop.dropped;
    }
  }

  // Remaining parent skill skips that still cover a target root or skill keep
  // their derived prefix intact so effectiveSkipsForRoots stays consistent and
  // unskip never claims a nested root resumed while a parent skip still hides it.
  const remainingSkillPrefixes = new Map();
  if (doc?.roots?.length) {
    const byLabelDoc = new Map(doc.roots.filter((r) => r?.label && r?.path).map((r) => [r.label, r]));
    for (const sk of skips.skills) {
      if (!sk.startsWith('host/')) continue;
      const [, label, ...segs] = sk.split('/');
      const pref = resolveNonSymlinkSkillPrefix(byLabelDoc.get(label), segs);
      if (pref) remainingSkillPrefixes.set(pref, sk);
    }
  }
  const stillCoveredBySet = new Set();
  for (const r of targetRoots) {
    const rReal = r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path));
    for (const [pref, sk] of remainingSkillPrefixes.entries()) {
      if (withinPath(rReal, pref) || withinPath(r.path, pref)) stillCoveredBySet.add(sk);
    }
  }
  if (resolved?.kind === 'skill') {
    for (const val of resolved.values) {
      for (const sk of skips.skills) {
        if (val.startsWith(sk + '/')) stillCoveredBySet.add(sk);
      }
      if (resolved.pathPrefix) {
        for (const [pref, sk] of remainingSkillPrefixes.entries()) {
          if (withinPath(resolved.pathPrefix, pref)) stillCoveredBySet.add(sk);
        }
      }
    }
  }

  const coveringPrefixes = [];
  for (const r of targetRoots) {
    const rReal = r.real ?? (realPathSafe(r.path) ?? ocRealPath(r.path));
    for (const p of skips.path_prefixes) {
      if (remainingSkillPrefixes.has(p)) continue;
      if (withinPath(rReal, p) || withinPath(r.path, p)) coveringPrefixes.push(p);
    }
  }
  const prefixVals = [
    resolved?.pathPrefix && !remainingSkillPrefixes.has(resolved.pathPrefix) ? resolved.pathPrefix : null,
    ...coveringPrefixes,
    path.isAbsolute(expanded) && !remainingSkillPrefixes.has(realRaw) ? realRaw : null,
    path.isAbsolute(expanded) && !remainingSkillPrefixes.has(absRaw) ? absRaw : null,
  ];
  const pDrop = removeFrom(skips.path_prefixes, prefixVals);
  if (pDrop.changed) {
    skips.path_prefixes = pDrop.out;
    removed = true;
    // Preserve skip state on any sibling roots that were only skipped via a
    // dropped ancestor prefix (not when unskipping that prefix itself) so
    // unskipping one label never silently resumes another.
    const exactPrefixSet = new Set([
      resolved?.pathPrefix,
      path.isAbsolute(expanded) ? realRaw : null,
      path.isAbsolute(expanded) ? absRaw : null,
    ].filter(Boolean));
    const ancestorDropped = pDrop.dropped.filter((p) => !exactPrefixSet.has(p));
    if (ancestorDropped.length && doc?.roots?.length) {
      const targetLabels = new Set(targetRoots.map((r) => r.label));
      for (const sib of doc.roots) {
        if (targetLabels.has(sib.label)) continue;
        const sibReal = sib.real ?? (realPathSafe(sib.path) ?? ocRealPath(sib.path));
        if (ancestorDropped.some((p) => withinPath(sibReal, p) || withinPath(sib.path, p))) {
          if (!skips.roots.includes(sib.label)) skips.roots.push(sib.label);
        }
      }
    }
  }

  const next = normalizeSkips(skips);
  ensurePrivateDir(paths);
  writeJson(hostSkipsFile(paths), { schema: HOST_SCHEMA, ...next }, 0o600);
  if (doc) {
    doc.skips = next;
    writeHostRoots(paths, doc);
  }
  const fmt = (v) => (kind === 'skill' ? safeHostKey(v) : safeDetail(v));
  const targets = [...new Set(matchedValues)].map(fmt);
  const stillCoveredBy = [...stillCoveredBySet].sort().map((s) => safeHostKey(s));
  return {
    schema: HOST_SCHEMA,
    kind,
    ...(kind === 'skill' && targets.length === 1 ? { resolved_path: targets[0] } : {}),
    target: targets.join(', '),
    targets,
    ...(nestedRoots.length ? { nested_roots: nestedRoots.map((r) => safeDetail(r)) } : {}),
    ...(stillCoveredBy.length ? { still_covered_by: stillCoveredBy } : {}),
    removed,
    skips: {
      roots: next.roots.map((r) => safeDetail(r)),
      skills: next.skills.map((s) => safeHostKey(s)),
    },
  };
}

export function readHostSaveState(paths) {
  const doc = readJson(hostSaveStateFile(paths), null);
  return {
    schema: HOST_SCHEMA,
    last_success_at: typeof doc?.last_success_at === 'string' ? doc.last_success_at : null,
    last_scheduled_success_at: typeof doc?.last_scheduled_success_at === 'string' ? doc.last_scheduled_success_at : null,
    last_schedule_interval_min: Number.isFinite(Number(doc?.last_schedule_interval_min)) && Number(doc.last_schedule_interval_min) > 0
      ? Number(doc.last_schedule_interval_min)
      : null,
  };
}

export function recordHostSaveSuccess(paths, { scheduled = false, intervalMinutes = null, now = () => Date.now() } = {}) {
  const cur = readHostSaveState(paths);
  const iso = new Date(now()).toISOString();
  const next = {
    schema: HOST_SCHEMA,
    last_success_at: iso,
    last_scheduled_success_at: scheduled ? iso : cur.last_scheduled_success_at,
    last_schedule_interval_min: Number.isFinite(Number(intervalMinutes)) && Number(intervalMinutes) > 0
      ? Number(intervalMinutes)
      : cur.last_schedule_interval_min,
  };
  ensurePrivateDir(paths);
  writeJson(hostSaveStateFile(paths), next, 0o600);
  return next;
}

export function isBusyQuietSilent(paths, { intervalMinutes = null, env = process.env, now = () => Date.now() } = {}) {
  const st = readHostSaveState(paths);
  const envMin = Number(env?.GSKILLS_MINE_SCHEDULE_MINUTES);
  const intervalMin = (Number.isFinite(Number(intervalMinutes)) && Number(intervalMinutes) > 0)
    ? Number(intervalMinutes)
    : (Number.isFinite(envMin) && envMin > 0)
      ? envMin
      : st.last_schedule_interval_min;
  const boundMs = intervalMin ? 2 * intervalMin * 60_000 : DEFAULT_BUSY_QUIET_MS;
  const lastAt = st.last_success_at;
  if (!lastAt) return { silent: false, boundMs, ageMs: null, lastSuccessAt: null, intervalMin };
  const parsed = Date.parse(lastAt);
  if (!Number.isFinite(parsed)) return { silent: false, boundMs, ageMs: null, lastSuccessAt: null, intervalMin };
  const ageMs = Math.max(0, now() - parsed);
  return { silent: ageMs <= boundMs, boundMs, ageMs, lastSuccessAt: lastAt, intervalMin };
}

export function homeMarkerTag(paths) {
  return sha256(ocRealPath(path.resolve(paths.gskills))).slice(0, 12);
}

// Pure read-only schedule generator (2C): zero % signs, unique per-home marker,
// crontab add/remove lines, and systemd user timer alternative. Installs none.
const CRON_VALID_MINS = new Set([1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440]);

function buildSafeCrontabAdd(marker, cronLine) {
  const qMarker = shellQuote(marker);
  const qLine = shellQuote(cronLine);
  return '( _ct=$(mktemp) || exit 1; _ce=$(mktemp) || { rm -f "$_ct"; exit 1; }; trap \'rm -f "$_ct" "$_ce"\' EXIT INT TERM; if crontab -l >"$_ct" 2>"$_ce"; then awk \'BEGIN{m=ARGV[1]; l=ARGV[2]; ARGV[1]=""; ARGV[2]=""} index($0, m)==0 {print} END{print l}\' ' + qMarker + ' ' + qLine + ' "$_ct" >"$_ce" && crontab - <"$_ce"; elif grep -qi "no crontab" "$_ce" "$_ct"; then awk \'BEGIN{print ARGV[1]}\' ' + qLine + ' >"$_ce" && crontab - <"$_ce"; else cat "$_ce" "$_ct" >&2; exit 1; fi )';
}

function buildSafeCrontabRemove(marker) {
  const qMarker = shellQuote(marker);
  return '( _ct=$(mktemp) || exit 1; _ce=$(mktemp) || { rm -f "$_ct"; exit 1; }; trap \'rm -f "$_ct" "$_ce"\' EXIT INT TERM; if crontab -l >"$_ct" 2>"$_ce"; then awk \'BEGIN{m=ARGV[1]; ARGV[1]=""} index($0, m)==0 {print}\' ' + qMarker + ' "$_ct" >"$_ce" && crontab - <"$_ce"; elif grep -qi "no crontab" "$_ce" "$_ct"; then true; else cat "$_ce" "$_ct" >&2; exit 1; fi )';
}

export function hostSchedule(paths, { every = 30, systemd = false } = {}) {
  const mins = Number(every);
  if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
    throw new GskillsError('GSKILLS_USAGE', '--every must be an integer number of minutes from 1 to 1440 (got ' + JSON.stringify(every) + ').', {
      fix: 'gskills mine host schedule --every 30   (or 5, 15, 60, 120, ...)',
    });
  }
  if (!systemd && !CRON_VALID_MINS.has(mins)) {
    throw new GskillsError('GSKILLS_USAGE', 'Cron step syntax cannot run evenly every ' + mins + ' minutes. Use a divisor of 60 (1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30) or a whole-hour divisor of 24h (60, 120, 180, 240, 360, 480, 720, 1440), or pass --systemd for arbitrary minute intervals.', {
      fix: 'gskills mine host schedule --every ' + mins + ' --systemd   (or pick --every 30 for cron)',
    });
  }
  const cronExpr = !CRON_VALID_MINS.has(mins)
    ? null
    : mins === 1
      ? '* * * * *'
      : mins < 60
        ? '*/' + mins + ' * * * *'
        : mins === 60
          ? '0 * * * *'
          : mins === 1440
            ? '0 0 * * *'
            : '0 */' + (mins / 60) + ' * * *';
  const tag = homeMarkerTag(paths);
  const marker = '# gskills-mine-save:' + tag;
  const launcher = path.resolve(hostLauncherPath(paths));
  if (launcher.includes('%') || /[\r\n\0]/.test(launcher)) {
    throw new GskillsError('GSKILLS_USAGE', 'GSKILLS_HOME contains "%", a newline, or a null byte, which cron treats specially in crontab entries.', {
      fix: 'Move GSKILLS_HOME to a path without "%" or newlines',
    });
  }
  const cronCommand = shellQuote(launcher) + ' --interval ' + mins + ' ' + marker;
  const cronLine = cronExpr ? cronExpr + ' ' + cronCommand : null;
  const crontabAdd = cronLine ? buildSafeCrontabAdd(marker, cronLine) : null;
  const crontabRemove = buildSafeCrontabRemove(marker);

  const unitName = 'gskills-mine-save-' + tag;
  const serviceFile = '~/.config/systemd/user/' + unitName + '.service';
  const timerFile = '~/.config/systemd/user/' + unitName + '.timer';
  const serviceUnit = [
    '[Unit]',
    'Description=gskills OpenClaw host skill capture (' + tag + ')',
    '',
    '[Service]',
    'Type=oneshot',
    'ExecStart=' + (/[\s"\\']/.test(launcher) ? '"' + launcher.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"' : launcher) + ' --interval ' + mins,
  ].join('\n');
  const timerUnit = [
    '[Unit]',
    'Description=Run gskills OpenClaw host skill capture every ' + mins + ' minutes (' + tag + ')',
    '',
    '[Timer]',
    'OnBootSec=5min',
    'OnUnitActiveSec=' + mins + 'min',
    'Persistent=true',
    '',
    '[Install]',
    'WantedBy=timers.target',
  ].join('\n');
  const systemdEnable = 'systemctl --user daemon-reload && systemctl --user enable --now ' + unitName + '.timer';
  const systemdRemove = 'systemctl --user disable --now ' + unitName + '.timer && rm -f ' + serviceFile + ' ' + timerFile + ' && systemctl --user daemon-reload';

  return {
    schema: HOST_SCHEMA,
    every_minutes: mins,
    launcher,
    marker,
    tag,
    cron_expression: cronExpr,
    cron_command: cronCommand,
    cron_line: cronLine,
    crontab_add: crontabAdd,
    crontab_remove: crontabRemove,
    systemd: {
      unit_name: unitName,
      service_file: serviceFile,
      timer_file: timerFile,
      service_unit: serviceUnit,
      timer_unit: timerUnit,
      enable_command: systemdEnable,
      remove_command: systemdRemove,
    },
  };
}

export function formatHostScheduleLines(paths, sched, mode = 'default') {
  const lines = [];
  if (mode === 'remove') {
    lines.push('Remove this home\'s crontab entry (run as the gateway user):');
    lines.push('  ' + sched.crontab_remove);
  } else if (mode === 'systemd-remove') {
    lines.push('Remove this home\'s systemd user timer (run as the gateway user):');
    lines.push('  ' + sched.systemd.remove_command);
  } else if (mode === 'systemd') {
    lines.push('systemd user timer for ' + paths.gskills + ' (every ' + sched.every_minutes + ' minutes; gskills installs none of these):');
    lines.push('');
    lines.push('# ' + sched.systemd.service_file);
    lines.push(sched.systemd.service_unit);
    lines.push('');
    lines.push('# ' + sched.systemd.timer_file);
    lines.push(sched.systemd.timer_unit);
    lines.push('');
    lines.push('Enable: ' + sched.systemd.enable_command);
    lines.push('Remove: ' + sched.systemd.remove_command);
  } else {
    lines.push('Periodic capture-only saves for ' + paths.gskills + ' (every ' + sched.every_minutes + ' minutes; gskills installs no cron job or service):');
    lines.push('Crontab line (run as the gateway user):');
    lines.push('  ' + sched.cron_line);
    lines.push('Add idempotently:');
    lines.push('  ' + sched.crontab_add);
    lines.push('Remove:');
    lines.push('  ' + sched.crontab_remove);
    lines.push('For a systemd user timer instead, run: gskills mine host schedule --every ' + sched.every_minutes + ' --systemd');
  }
  return lines;
}

function refuseLauncherSymlink(p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_MINE_ADMISSION', p + ' is a symbolic link, so gskills will not write the launcher through it. Nothing was changed.', {
      fix: 'Remove the symbolic link ' + p + ' and run the command again',
    });
  }
}

function buildExplicitLauncherPath(env, bunBin) {
  const rawOrder = String(env?.PATH ?? '').split(path.delimiter).filter(Boolean);
  const pathIndex = (d) => {
    const norm = path.resolve(d);
    return rawOrder.findIndex((p) => path.resolve(p) === norm);
  };
  const selected = [];
  const addSelected = (d) => {
    if (!d || !path.isAbsolute(d) || /[\r\n\0]/.test(d)) return;
    if (!selected.includes(d)) selected.push(d);
  };
  if (bunBin && path.isAbsolute(bunBin)) addSelected(path.dirname(bunBin));
  for (const tool of ['git', 'openclaw', 'gbrain', 'node']) {
    const found = which(tool, env);
    if (found) addSelected(path.dirname(found));
  }
  if (!which('node', env) && !process.versions.bun && path.isAbsolute(process.execPath)) {
    addSelected(path.dirname(process.execPath));
  }
  const bunDir = bunBin && path.isAbsolute(bunBin) ? path.dirname(bunBin) : null;
  selected.sort((a, b) => {
    const ia = pathIndex(a);
    const ib = pathIndex(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return b === bunDir ? 1 : -1;
    if (ib >= 0) return a === bunDir ? -1 : 1;
    if (a === bunDir) return -1;
    if (b === bunDir) return 1;
    return 0;
  });
  for (const fallback of ['/usr/local/bin', '/usr/bin', '/bin']) {
    if (!selected.includes(fallback)) selected.push(fallback);
  }
  return selected.join(path.delimiter);
}

function unquoteShellVal(raw) {
  const s = String(raw ?? '').trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/'\\''/g, "'");
  }
  return s;
}

function readLiveLauncherEnv(paths) {
  if (hostLauncherKind(paths) !== 'live') return null;
  let text = '';
  try { text = fs.readFileSync(hostLauncherPath(paths), 'utf8'); } catch { return null; }
  const out = {};
  let sawAny = false;
  for (const line of text.split('\n')) {
    const u = /^unset\s+([A-Z0-9_]+)$/.exec(line);
    if (u && LAUNCHER_ENV_KEYS.includes(u[1])) {
      out[u[1]] = '';
      sawAny = true;
      continue;
    }
    const a = /^([A-Z0-9_]+)=(.+)$/.exec(line);
    if (a && LAUNCHER_ENV_KEYS.includes(a[1])) {
      out[a[1]] = unquoteShellVal(a[2]);
      sawAny = true;
    }
  }
  return sawAny ? out : null;
}

// Writes $GSKILLS_HOME/bin/gskills-mine-save (0700, zero secrets) setting
// unconditional GSKILLS_HOME, HOME, explicit PATH, and recorded OpenClaw/GBrain
// env vars, invoking pinned bun + absolute cli.mjs as mine save --quiet --scheduled.
function resolveLauncherTargets(paths) {
  const absGskills = path.resolve(paths.gskills);
  const realGskills = fs.existsSync(absGskills) ? fs.realpathSync(absGskills) : absGskills;
  const binDir = path.join(realGskills, 'bin');
  const launcher = path.join(binDir, 'gskills-mine-save');
  refuseLauncherSymlink(binDir);
  refuseLauncherSymlink(launcher);
  return { absGskills, binDir, launcher };
}

export function writeHostLauncher(paths, env, { bun = null, preserveEnv = true, expectedSetup = null } = {}) {
  if (hostLauncherIsUsers(paths)) return null;
  const { absGskills, binDir, launcher } = resolveLauncherTargets(paths);
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(binDir, 0o700); } catch {}

  const pinnedBun = (bun && path.isAbsolute(bun) ? bun : null)
    ?? which('bun', env)
    ?? (process.versions.bun ? process.execPath : null)
    ?? '/usr/local/bin/bun';
  const absHome = path.resolve(paths.home);
  const absCli = path.resolve(paths.app, 'lib', 'install', 'cli.mjs');
  const explicitPath = buildExplicitLauncherPath(env, pinnedBun);

  let effectiveEnv = env;
  if (preserveEnv) {
    const rootsRes = readHostRoots(paths);
    const recordedSetup = rootsRes.status === 'ok' ? rootsRes.doc?.setup : null;
    const prevLauncherEnv = readLiveLauncherEnv(paths);
    const checkTarget = recordedSetup ?? expectedSetup;
    const envMismatches = Boolean(checkTarget && checkSetupMismatch(checkTarget, env).mismatch);
    const makeCandidateEnv = (base) => {
      const next = { ...env, HOME: absHome };
      for (const k of LAUNCHER_ENV_KEYS) {
        if (base[k]) next[k] = base[k];
        else delete next[k];
      }
      return next;
    };
    if (envMismatches) {
      if (prevLauncherEnv) {
        const prevCand = makeCandidateEnv(prevLauncherEnv);
        if (!checkSetupMismatch(checkTarget, prevCand).mismatch) {
          effectiveEnv = prevCand;
        }
      }
      if (effectiveEnv === env && recordedSetup?.env) {
        effectiveEnv = makeCandidateEnv({
          ...recordedSetup.env,
          ...(prevLauncherEnv?.GBRAIN_HOME ? { GBRAIN_HOME: prevLauncherEnv.GBRAIN_HOME } : env?.GBRAIN_HOME ? { GBRAIN_HOME: env.GBRAIN_HOME } : {}),
        });
      } else if (effectiveEnv === env && checkTarget) {
        effectiveEnv = makeCandidateEnv({
          ...(checkTarget.state_dir ? { OPENCLAW_STATE_DIR: checkTarget.state_dir } : {}),
          ...(checkTarget.config_path ? { OPENCLAW_CONFIG_PATH: checkTarget.config_path } : {}),
          ...(prevLauncherEnv?.GBRAIN_HOME ? { GBRAIN_HOME: prevLauncherEnv.GBRAIN_HOME } : env?.GBRAIN_HOME ? { GBRAIN_HOME: env.GBRAIN_HOME } : {}),
        });
      }
    } else if (!recordedSetup && prevLauncherEnv && expectedSetup) {
      const prevCand = makeCandidateEnv(prevLauncherEnv);
      if (!checkSetupMismatch(expectedSetup, prevCand).mismatch) {
        const curOcHome = openclawHomeDir({ ...env, HOME: absHome });
        const prevOcHome = openclawHomeDir(prevCand);
        const differsOnOpenclaw = ENV_ROOT_KEYS.some((k) =>
          normalizePathEnvVal(k, env?.[k]?.trim() || null, absHome, curOcHome) !==
          normalizePathEnvVal(k, prevCand[k]?.trim() || null, absHome, prevOcHome)
        );
        if (differsOnOpenclaw) effectiveEnv = prevCand;
      }
    }
  }

  const lines = [
    'GSKILLS_HOME=' + shellQuote(absGskills),
    'HOME=' + shellQuote(absHome),
    'PATH=' + shellQuote(explicitPath),
    'export GSKILLS_HOME HOME PATH',
  ];
  const ocHome = openclawHomeDir({ ...effectiveEnv, HOME: absHome });
  for (const k of LAUNCHER_ENV_KEYS) {
    const raw = typeof effectiveEnv?.[k] === 'string' ? effectiveEnv[k].trim() : '';
    const val = normalizePathEnvVal(k, raw, absHome, ocHome) || '';
    if (val) {
      lines.push(k + '=' + shellQuote(val));
      lines.push('export ' + k);
    } else {
      lines.push('unset ' + k);
    }
  }
  lines.push('exec ' + bunCommand(pinnedBun, absCli) + ' mine save --quiet --scheduled "$@"');
  writeFileAtomic(launcher, LAUNCHER_HEADER + lines.join('\n') + '\n', 0o700);
  return hostLauncherPath(paths);
}

// Self-contained rollback stub (needs zero gskills code or runtime): prints
// GSKILLS_MINE_HOST_ROLLED_BACK, the schedule removal line, and resume steps
// to stderr and exits 1 (2C).
export function writeHostRollbackStub(paths) {
  if (hostLauncherIsUsers(paths)) return null;
  const { binDir, launcher } = resolveLauncherTargets(paths);
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(binDir, 0o700); } catch {}

  const tag = homeMarkerTag(paths);
  const marker = '# gskills-mine-save:' + tag;
  const crontabRemove = buildSafeCrontabRemove(marker);
  const unitName = 'gskills-mine-save-' + tag;
  const systemdRemove = 'systemctl --user disable --now ' + unitName + '.timer && rm -f ~/.config/systemd/user/' + unitName + '.service ~/.config/systemd/user/' + unitName + '.timer && systemctl --user daemon-reload';
  const absGskills = path.resolve(paths.gskills);
  const msgLines = [
    'gskills: error GSKILLS_MINE_HOST_ROLLED_BACK',
    '  What failed:   This gskills home (' + absGskills + ') was rolled back to a release without OpenClaw host capture, so scheduled saves are stopped.',
    '  Remove cron:   ' + crontabRemove,
    '  Remove timer:  ' + systemdRemove,
    '  Resume:        Upgrade this home to a gskills release that supports OpenClaw host capture (install.mjs --harness openclaw), which rewrites this launcher automatically.',
  ];
  // Uses POSIX shell built-in printf so zero external binaries or PATH are required even under env -i.
  const body = ROLLBACK_STUB_HEADER + [
    'printf \'%s\\n\' ' + msgLines.map((l) => shellQuote(l)).join(' ') + ' >&2',
    'exit 1',
  ].join('\n') + '\n';
  writeFileAtomic(launcher, body, 0o700);
  return hostLauncherPath(paths);
}

// A file at the launcher path that gskills did not write (or cannot read) is
// the user's: install, refresh and rollback leave it as it is, as uninstall does.
export function hostLauncherIsUsers(paths) {
  const kind = hostLauncherKind(paths);
  return kind === 'custom' || kind === 'unreadable' || kind === 'symlink';
}

export function hostLauncherKind(paths) {
  const launcher = hostLauncherPath(paths);
  const binDir = path.dirname(launcher);
  let binSt;
  try { binSt = fs.lstatSync(binDir); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'missing';
    return 'unreadable';
  }
  if (binSt.isSymbolicLink()) return 'symlink-dir';
  if (!binSt.isDirectory()) return 'unreadable';
  let st;
  try { st = fs.lstatSync(launcher); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return 'missing';
    return 'unreadable';
  }
  if (st.isSymbolicLink()) return 'symlink';
  if (!st.isFile()) return 'unreadable';
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(launcher, flags);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return 'unreadable';
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString('utf8');
    if (text.startsWith(ROLLBACK_STUB_HEADER)) return 'rollback-stub';
    if (text.startsWith(LAUNCHER_HEADER)) return 'live';
    return 'custom';
  } catch {
    return 'unreadable';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

export function hostLauncherSupportsCapture(paths) {
  const hostMod = path.join(paths.app, 'lib', 'install', 'mine-host.mjs');
  const mineMod = path.join(paths.app, 'lib', 'install', 'mine.mjs');
  const cliMod = path.join(paths.app, 'lib', 'install', 'cli.mjs');
  if (!fs.existsSync(hostMod) || !fs.existsSync(mineMod) || !fs.existsSync(cliMod)) return false;
  const st = readJson(paths.state, null);
  if (!st?.harnesses?.openclaw) return false;
  try {
    return fs.readFileSync(mineMod, 'utf8').includes('--scheduled');
  } catch {
    return false;
  }
}

export function updateHostLauncherAfterRollback(paths, env, { launcherExistedBefore = false, bun = null, expectedSetup = null } = {}) {
  if (hostLauncherIsUsers(paths)) return hostLauncherKind(paths);
  if (hostLauncherSupportsCapture(paths)) {
    const setup = expectedSetup ?? readJson(paths.state, null)?.harnesses?.openclaw ?? null;
    writeHostLauncher(paths, env, { bun, expectedSetup: setup });
    return 'live';
  }
  if (fs.existsSync(paths.state) && (launcherExistedBefore || fs.existsSync(hostLauncherPath(paths)))) {
    writeHostRollbackStub(paths);
    return 'rollback-stub';
  }
  return 'none';
}

// Terminal-only view of neutral labels mapped to real paths, kinds, and agents (2J).
export function hostRootsView(paths) {
  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'missing') {
    return { schema: HOST_SCHEMA, initialized: false, code: 'GSKILLS_MINE_HOST_NO_ROOTS', roots: [], skips: readHostSkips(paths) };
  }
  if (rootsRes.status === 'corrupt') {
    return { schema: HOST_SCHEMA, initialized: false, code: 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE', roots: [], skips: readHostSkips(paths) };
  }
  const doc = rootsRes.doc;
  const skips = effectiveSkipsForRoots(mergeSkips(doc.skips, readHostSkipsFile(paths)), doc.roots);
  const skipRootSet = new Set(skips.roots);
  return {
    schema: HOST_SCHEMA,
    initialized: true,
    refreshed_at: doc.refreshed_at,
    roots: (doc.roots ?? []).map((r) => ({
      label: r.label,
      kind: r.kind,
      path: r.path,
      real: r.real,
      agents: Array.isArray(r.agents) ? r.agents : [],
      exists: Boolean(r.exists),
      is_symlink: Boolean(r.is_symlink),
      in_git_repo: Boolean(r.in_git_repo),
      quarantined: Boolean(r.quarantined),
      ...(r.quarantine_reason ? { quarantine_reason: r.quarantine_reason } : {}),
      ...(r.unreadable ? { unreadable: r.unreadable } : {}),
      skipped: isRootSkipped(r, skipRootSet, skips.path_prefixes),
    })),
    skips,
  };
}

// Concise one-line summary for automatic capture, install/upgrade, and preview (2B, 2N).
export function formatHostCaptureSummary(res, { includeScheduleHint = false } = {}) {
  const kept = (res.saved?.length ?? 0) + (res.unchanged?.length ?? 0);
  const held = res.held_privacy?.length ?? 0;
  const reasonCounts = new Map();
  const bump = (label, n = 1) => { if (n > 0) reasonCounts.set(label, (reasonCounts.get(label) ?? 0) + n); };
  const codeLabel = (c) => ({
    GSKILLS_MINE_HOST_LINKED: 'linked',
    GSKILLS_MINE_HOST_OWN_GIT: 'own git',
    GSKILLS_MINE_HOST_TOO_LARGE: 'too large',
    GSKILLS_MINE_HOST_UNREADABLE: 'unreadable',
    GSKILLS_MINE_HOST_CHANGING: 'changing',
    GSKILLS_MINE_HOST_ROOTS_STALE: 'stale root',
    GSKILLS_MINE_ADMISSION: 'invalid path',
  }[c] ?? 'skipped');

  for (const s of res.skipped ?? []) bump(codeLabel(s.code));
  for (const _c of res.changing ?? []) bump('changing');
  for (const _r of res.linked_roots ?? []) bump('linked root');
  for (const _r of res.unreadable_roots ?? []) bump('unreadable root');
  for (const _r of res.quarantined_roots ?? []) bump('quarantined root');
  for (const s of res.skipped_openclaw ?? []) bump(s.kind || 'openclaw-managed');
  const leftOut = [...reasonCounts.values()].reduce((a, b) => a + b, 0);
  const reasonStr = reasonCounts.size
    ? ' (' + [...reasonCounts.entries()].map(([k, v]) => v + ' ' + k).join(', ') + ')'
    : '';
  const statusTag = res.code ? ' [' + res.code + ']' : '';
  const hint = includeScheduleHint ? '; gskills mine host schedule for periodic saves' : '';
  return 'Host skills' + statusTag + ': ' + kept + ' kept' + (res.saved?.length ? ' (' + res.saved.length + ' saved)' : '') + ', ' + held + ' held back for a personal detail, ' + leftOut + ' left out' + reasonStr + ' (' + HOST_DOCS_LINK + hint + ').';
}

export function hostResultToMineSave(res, { stage0Saved = [], includeScheduleHint = false } = {}) {
  const kept = (res.saved?.length ?? 0) + (res.unchanged?.length ?? 0);
  const held = res.held_privacy?.length ?? 0;
  const reasonCounts = {};
  const bump = (label, n = 1) => { if (n > 0) reasonCounts[label] = (reasonCounts[label] ?? 0) + n; };
  const codeLabel = (c) => ({
    GSKILLS_MINE_HOST_LINKED: 'linked',
    GSKILLS_MINE_HOST_OWN_GIT: 'own_git',
    GSKILLS_MINE_HOST_TOO_LARGE: 'too_large',
    GSKILLS_MINE_HOST_UNREADABLE: 'unreadable',
    GSKILLS_MINE_HOST_CHANGING: 'changing',
    GSKILLS_MINE_HOST_ROOTS_STALE: 'stale_root',
    GSKILLS_MINE_ADMISSION: 'admission',
  }[c] ?? 'skipped');
  for (const s of res.skipped ?? []) bump(codeLabel(s.code));
  for (const _c of res.changing ?? []) bump('changing');
  for (const _r of res.linked_roots ?? []) bump('linked_root');
  for (const _r of res.unreadable_roots ?? []) bump('unreadable_root');
  for (const _r of res.quarantined_roots ?? []) bump('quarantined_root');
  for (const s of res.skipped_openclaw ?? []) bump(s.kind || 'openclaw_managed');
  const leftOut = Object.values(reasonCounts).reduce((a, b) => a + b, 0);
  return {
    ran: true,
    capture_only: true,
    exit_code: res.exit_code ?? 0,
    outcome: res.outcome ?? 'success',
    code: res.code ?? null,
    kept,
    saved: res.saved?.length ?? 0,
    unchanged: res.unchanged?.length ?? 0,
    deleted: res.deleted?.length ?? 0,
    held_privacy: held,
    left_out: leftOut,
    left_out_reasons: reasonCounts,
    roots_walked: res.roots_walked ?? 0,
    roots_total: res.roots_total ?? 0,
    stage0_saved: stage0Saved,
    docs: HOST_DOCS_LINK,
    summary: formatHostCaptureSummary(res, { includeScheduleHint }),
  };
}

// Strict read-only preview (2B, 2N): lists what a capture would keep, hold back
// for privacy, and leave out; writes ZERO files and moves ZERO refs.
export function previewHost(paths, env, {
  openRepoFn = null,
  rootFinder = defaultRootFinder,
  timeoutMs = 30_000,
  expectedSetup = null,
} = {}) {
  const stats = { bytesRead: 0, gitProcesses: 0 };
  const bin = which('git', env);
  const g = bin && openRepoFn ? openRepoFn(paths, env, bin, { save: false }) : null;

  if (expectedSetup) {
    const expCheck = checkSetupMismatch(expectedSetup, env);
    if (expCheck.mismatch) {
      const stale = { stale: true, code: 'GSKILLS_MINE_HOST_ROOTS_STALE', setupMismatch: true, reasons: expCheck.reasons };
      const out = {
        schema: HOST_SCHEMA,
        read_only: true,
        outcome: 'stale',
        exit_code: 4,
        code: 'GSKILLS_MINE_HOST_NOTHING_SAVED',
        roots_walked: 0,
        roots_total: 0,
        keep: [],
        saved: [],
        unchanged: [],
        held_privacy: [],
        skipped: [],
        changing: [],
        linked_roots: [],
        unreadable_roots: [],
        quarantined_roots: [],
        skipped_openclaw: [],
        operator_skipped: publicSkips(readHostSkips(paths)),
        stale,
        stats,
      };
      out.summary = formatHostCaptureSummary(out);
      return out;
    }
  }

  const existingRootsRes = readHostRoots(paths);
  let rootsDoc = null;
  let staleReport = null;
  const unreadableFromStale = new Map();

  const discoverReadOnly = ({ preserveQuarantine = false } = {}) => {
    const stateDir = openclawStateDir(env);
    const found = rootFinder.findRoots({ paths, env, stateDir, timeoutMs });
    if (!found.ok) return { ok: false, error: found.error };
    let salt = null;
    try {
      const existing = fs.readFileSync(hostSaltFile(paths), 'utf8').trim();
      if (/^[0-9a-f]{64}$/.test(existing)) salt = existing;
    } catch {}
    if (!salt) salt = '0'.repeat(64);
    const hostRecs = g ? readHostRecords(g) : null;
    const prevDoc = existingRootsRes.status === 'ok' ? existingRootsRes.doc : null;
    const prevRoots = prevDoc?.roots ?? [];
    const { roots, nextIndex } = assignRootLabels(found.roots, { salt, prevRoots, hostRecs });
    applyPreserveQuarantine(roots, prevDoc, hostRecs, { preserveQuarantine });
    return {
      ok: true,
      doc: {
        schema: HOST_SCHEMA,
        roots_policy_gen: ROOTS_POLICY_GEN,
        setup: found.setup,
        config_files: found.config_files,
        workspaces: found.workspaces ?? [],
        guard_folders: found.guard_folders ?? [],
        roots,
        next_index: nextIndex,
        unresolved_extra_dirs: found.unresolved_extra_dirs ?? [],
        placed_relative_extra_dirs: found.placed_relative_extra_dirs ?? [],
        skipped_openclaw: found.skipped_openclaw ?? [],
        excluded_bases: found.excluded_bases ?? [],
        inventory_failed: Boolean(found.inventory_failed),
        skips: mergeSkips(prevDoc?.skips ?? null, readHostSkipsFile(paths)),
      },
    };
  };

  if (existingRootsRes.status === 'ok') {
    rootsDoc = structuredClone(existingRootsRes.doc);
    rootsDoc.skips = mergeSkips(rootsDoc.skips, readHostSkipsFile(paths));
    const stale = checkHostRootsStale(rootsDoc, env);
    if (stale.stale) {
      if (stale.setupMismatch) {
        const out = {
          schema: HOST_SCHEMA,
          read_only: true,
          outcome: 'stale',
          exit_code: 4,
          code: 'GSKILLS_MINE_HOST_NOTHING_SAVED',
          roots_walked: 0,
          roots_total: rootsDoc.roots.length,
          keep: [],
          saved: [],
          unchanged: [],
          held_privacy: [],
          skipped: [],
          changing: [],
          linked_roots: [],
          unreadable_roots: [],
          quarantined_roots: rootsDoc.roots.map((r) => ({ label: r.label, code: 'GSKILLS_MINE_HOST_ROOTS_STALE', reason: stale.reasons.join('; ') })),
          skipped_openclaw: sanitizeSkippedOpenclaw(rootsDoc.skipped_openclaw),
          operator_skipped: publicSkips(rootsDoc.skips),
          stale,
          stats,
        };
        out.summary = formatHostCaptureSummary(out);
        return out;
      }
      for (const c of stale.changedRoots) {
        if (c.reason.startsWith('unreadable')) unreadableFromStale.set(c.label, c.reason);
      }
      const removedOrReplaced = new Map(
        stale.changedRoots
          .filter((c) => c.reason === 'root removed' || c.reason.startsWith('root identity changed'))
          .map((c) => [c.label, c.reason])
      );
      if (stale.restoredRoots?.length) {
        const restoredSet = new Set(stale.restoredRoots);
        for (const r of rootsDoc.roots) {
          if (restoredSet.has(r.label)) {
            r.quarantined = false;
            r.quarantine_reason = null;
          }
        }
      }
      const hasRelativeExtra = (rootsDoc.unresolved_extra_dirs ?? []).length > 0 || (rootsDoc.placed_relative_extra_dirs ?? []).length > 0;
      const shouldRefresh =
        stale.configChanged ||
        stale.hasOfflineQuarantine ||
        hasRelativeExtra ||
        stale.changedRoots.some((c) => c.reason === 'root appeared' || c.reason === 'root readable' || c.reason === 'root symlink state changed');
      if (shouldRefresh) {
        const fresh = discoverReadOnly({ preserveQuarantine: true });
        if (fresh.ok) {
          rootsDoc = fresh.doc;
          if (rootsDoc.roots.some((r) => Boolean(r.quarantined))) {
            staleReport = stale;
          }
        } else {
          staleReport = stale;
          const changedSet = new Set(stale.changedRoots.filter((c) => !c.reason.startsWith('unreadable')).map((c) => c.label));
          for (const r of rootsDoc.roots) {
            if (stale.configChanged || changedSet.has(r.label)) {
              r.quarantined = true;
              r.quarantine_reason = stale.changedRoots.find((c) => c.label === r.label)?.reason ?? 'config changed and openclaw did not answer';
            } else if ((rootsDoc.placed_relative_extra_dirs ?? []).length > 0 && r.from_relative_extra && !r.quarantined) {
              r.quarantined = true;
              r.quarantine_reason = 'relative skills.load.extraDirs placement could not be verified (openclaw did not answer)';
            }
          }
        }
      } else {
        if (removedOrReplaced.size > 0) {
          staleReport = stale;
          for (const r of rootsDoc.roots) {
            if (removedOrReplaced.has(r.label)) {
              r.quarantined = true;
              r.quarantine_reason = removedOrReplaced.get(r.label);
            }
          }
        } else if (rootsDoc.roots.some((r) => Boolean(r.quarantined))) {
          staleReport = stale;
        }
      }
    } else if ((rootsDoc.unresolved_extra_dirs ?? []).length > 0 || (rootsDoc.placed_relative_extra_dirs ?? []).length > 0) {
      const fresh = discoverReadOnly({ preserveQuarantine: true });
      if (fresh.ok) {
        rootsDoc = fresh.doc;
      } else if ((rootsDoc.placed_relative_extra_dirs ?? []).length > 0) {
        for (const r of rootsDoc.roots) {
          if (r.from_relative_extra && !r.quarantined) {
            r.quarantined = true;
            r.quarantine_reason = 'relative skills.load.extraDirs placement could not be verified (openclaw did not answer)';
          }
        }
      }
    }
  } else {
    const fresh = discoverReadOnly();
    if (!fresh.ok) {
      const hasRecs = Boolean(g && g.rev(HOST_RECORDS));
      const out = {
        schema: HOST_SCHEMA,
        read_only: true,
        outcome: hasRecs ? 'refused' : 'offline',
        exit_code: hasRecs ? 1 : 4,
        code: hasRecs ? 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE' : 'GSKILLS_MINE_HOST_NO_ROOTS',
        error: fresh.error,
        roots_walked: 0,
        roots_total: 0,
        keep: [],
        saved: [],
        unchanged: [],
        held_privacy: [],
        skipped: [],
        changing: [],
        linked_roots: [],
        unreadable_roots: [],
        quarantined_roots: [],
        skipped_openclaw: [],
        operator_skipped: publicSkips(readHostSkips(paths)),
        stale: null,
        stats,
      };
      out.summary = formatHostCaptureSummary(out);
      return out;
    }
    rootsDoc = fresh.doc;
  }

  const hasRepoOnDisk = fs.existsSync(path.join(paths.mine, '.git'));
  let directHostRef = hasRepoOnDisk ? readGitRefDirect(paths.mine, HOST_REF) : null;
  let directRecsRef = hasRepoOnDisk ? readGitRefDirect(paths.mine, HOST_RECORDS) : null;
  if (hasRepoOnDisk && (directHostRef === undefined || directRecsRef === undefined) && g) {
    directHostRef = g.rev(HOST_REF);
    directRecsRef = g.rev(HOST_RECORDS);
  }
  const cache = readHostCache(paths, directHostRef, directRecsRef);
  const writtenAtNs = cache?.written_at_ns ?? null;

  const skips = effectiveSkipsForRoots(mergeSkips(rootsDoc.skips, readHostSkipsFile(paths)), rootsDoc.roots);
  const skipRootSet = new Set(skips.roots);
  const skipSkillSet = new Set(skips.skills);
  const keepLocalDoc = readHostKeepLocal(paths);
  const keepLocalKeys = Object.keys(keepLocalDoc.skills).sort();
  const previewJournal = scanHostRestoreOpsJournal(paths);
  const previewActivePrefixKeys = previewJournal.activePrefixKeys;
  const excludedBaseDirs = new Set(rootsDoc.excluded_bases ?? []);
  const allRootReals = new Set(rootsDoc.roots.filter((r) => !r.is_symlink).map((r) => r.real));

  const walkedRoots = [];
  const absentRoots = [];
  const quarantinedRoots = [];
  const unreadableRoots = [];
  const linkedRoots = [];
  const keep = [];
  const saved = [];
  const unchanged = [];
  const heldPrivacy = [];
  const skipped = [];
  const changing = [];
  let hasUnreadableEntries = false;

  for (let i = 0; i < (rootsDoc.unresolved_extra_dirs ?? []).length; i++) {
    unreadableRoots.push({ label: 'extra-unresolved-' + (i + 1), code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: safeDetail(rootsDoc.unresolved_extra_dirs[i].reason) });
  }

  for (const root of rootsDoc.roots) {
    if (isRootSkipped(root, skipRootSet, skips.path_prefixes)) continue;
    if (root.kind === 'extra' && isExcludedOpenclawExtraDir(root.path, root.real ?? root.path, { stateDir: rootsDoc.setup?.state_dir, env })) continue;
    if (root.quarantined) {
      quarantinedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_ROOTS_STALE', reason: root.quarantine_reason });
      continue;
    }
    if (root.unreadable || unreadableFromStale.has(root.label)) {
      unreadableRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: root.unreadable ?? unreadableFromStale.get(root.label) });
      continue;
    }
    if (!root.exists) {
      const { st: liveSt, err: liveErr, isSymlink: liveLinked } = lstatRootPath(root.path, root.anchor ?? null);
      if (liveErr) { unreadableRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: liveErr.code ?? liveErr.message }); continue; }
      if (liveLinked) { linkedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_LINKED' }); continue; }
      if (!liveSt) { absentRoots.push(root.label); continue; }
    }
    if (root.is_symlink) {
      linkedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_LINKED' });
      continue;
    }
    if (previewJournal.activeRootLabels.has(root.label)) {
      walkedRoots.push(root.label);
      continue;
    }
    const innerReals = new Set([...allRootReals].filter((r) => r !== root.real && withinPath(r, root.real)));
    const previewOpTempDirs = previewJournal.activeOpTempDirs;
    const disc = discoverSkillsInRoot(root, innerReals, skipSkillSet, excludedBaseDirs, skips.path_prefixes, previewOpTempDirs, { stateDir: rootsDoc.setup?.state_dir ?? null, env });
    if (disc.unreadable) { unreadableRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_UNREADABLE', detail: disc.unreadable }); continue; }
    if (disc.missing || disc.identityChanged) { quarantinedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_ROOTS_STALE', reason: disc.missing ? 'root removed' : 'root identity changed' }); continue; }
    if (disc.linkedRoot) { linkedRoots.push({ label: root.label, code: 'GSKILLS_MINE_HOST_LINKED' }); continue; }

    walkedRoots.push(root.label);
    if (disc.hasUnreadableEntries) hasUnreadableEntries = true;
    for (const sk of disc.skipped) skipped.push({ key: sk.key, code: sk.code, detail: safeDetail(sk.detail) });

    for (const skill of disc.discovered) {
      if (previewActivePrefixKeys.some((p) => skill.key === p || skill.key.startsWith(p + '/') || p.startsWith(skill.key + '/'))) {
        continue;
      }
      const outKey = safeHostKey(skill.key);
      const cachedSkill = cache?.skills?.[skill.key] ?? null;
      const isKeepLocal = isSkillKeptLocal(keepLocalDoc, skill);
      const ev = evaluateSkill(skill, cachedSkill, cachedSkill?.verified_at_ns ?? writtenAtNs, stats, {}, { skipSkillSet, skipPathPrefixes: skips.path_prefixes, excludedBaseDirs, innerRootReals: innerReals, keepLocal: isKeepLocal, activeOpTempDirs: previewOpTempDirs, excludeOpts: { stateDir: rootsDoc.setup?.state_dir ?? null, env } });
      if (ev.changing) { changing.push({ key: outKey, code: 'GSKILLS_MINE_HOST_CHANGING' }); continue; }
      if (ev.error) {
        if (ev.error.code === 'GSKILLS_MINE_HOST_UNREADABLE') hasUnreadableEntries = true;
        skipped.push({ key: outKey, ...ev.error, detail: safeDetail(ev.error.detail) });
        continue;
      }
      if (ev.flagged) {
        heldPrivacy.push({ key: outKey, code: 'GSKILLS_MINE_FLAGGED', findings: ev.findings });
        continue;
      }
      const baseLabel = path.basename(skill.relPath);
      const name = (ev.frontmatterName && scanPathOrText(ev.frontmatterName).length === 0)
        ? ev.frontmatterName
        : (scanPathOrText(baseLabel).length === 0 ? baseLabel : 'skill');
      const entryStatus = ev.unchanged ? 'unchanged' : (cachedSkill ? 'changed' : 'new');
      keep.push({ key: outKey, name, root: skill.rootLabel, status: entryStatus, ...(ev.keptLocal ? { keep_local: true, privacy_findings: ev.privacyFindings ?? [] } : {}) });
      if (ev.unchanged) unchanged.push(outKey);
      else saved.push({ key: outKey, name, root: skill.rootLabel, ...(ev.keptLocal ? { keep_local: true } : {}) });
    }
  }

  const hasProblemRoots = quarantinedRoots.length > 0 || unreadableRoots.length > 0 || hasUnreadableEntries || Boolean(staleReport);
  const walkedNoneWithRoots = walkedRoots.length === 0 && (hasProblemRoots || linkedRoots.length > 0 || rootsDoc.roots.length > 0);
  let exitCode = 0;
  let code = null;
  let outcome = 'success';
  if (walkedNoneWithRoots) {
    exitCode = 4;
    code = 'GSKILLS_MINE_HOST_NOTHING_SAVED';
    outcome = 'partial';
  } else if (hasProblemRoots) {
    exitCode = 1;
    code = 'GSKILLS_MINE_HOST_PARTIAL';
    outcome = 'partial';
  }

  const out = {
    schema: HOST_SCHEMA,
    read_only: true,
    outcome,
    exit_code: exitCode,
    ...(code ? { code } : {}),
    roots_walked: walkedRoots.length,
    roots_total: rootsDoc.roots.length,
    keep,
    saved,
    unchanged,
    held_privacy: heldPrivacy,
    skipped,
    changing,
    linked_roots: linkedRoots,
    unreadable_roots: unreadableRoots,
    quarantined_roots: quarantinedRoots,
    skipped_openclaw: sanitizeSkippedOpenclaw(rootsDoc.skipped_openclaw),
    operator_skipped: publicSkips(skips),
    keep_local: keepLocalKeys.map((k) => safeHostKey(k)),
    stale: staleReport,
    stats,
  };
  out.summary = formatHostCaptureSummary(out);
  return out;
}

// ---------------------------------------------------------------------------
// Host log and diff (2H, 2J, Build item 2)
// ---------------------------------------------------------------------------

export function resolveHostTarget(g, target, { hostRecs = null } = {}) {
  if (!target) return { kind: 'none' };
  const recs = hostRecs ?? (g ? readHostRecords(g) : { skills: {} });
  if (target.startsWith('host/')) {
    if (!isValidHostKey(target)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid host path "' + safeDetail(target) + '".', {
        fix: 'Use host/<label>/<path> (gskills mine log --source host lists saved host skills)',
      });
    }
    if (hasRedactedHostSegment(target)) {
      const redRes = resolveRedactedHostKey(target, Object.keys(recs.skills ?? {}));
      if (redRes.kind === 'exact') return { kind: 'exact', key: redRes.key, rec: recs.skills?.[redRes.key] ?? null };
      if (redRes.kind === 'ambiguous') return { kind: 'ambiguous', matches: redRes.matches.map((k) => ({ key: k, rec: recs.skills?.[k] ?? null })) };
      return { kind: 'none' };
    }
    return { kind: 'exact', key: target, rec: recs.skills?.[target] ?? null };
  }
  const active = [];
  const deleted = [];
  for (const [k, v] of Object.entries(recs.skills ?? {})) {
    const leaf = path.basename(k);
    if (v?.name === target || (!v?.name && leaf === target)) {
      if (v?.deleted_at) deleted.push({ key: k, rec: v });
      else active.push({ key: k, rec: v });
    }
  }
  const matches = active.length ? active : deleted;
  if (matches.length === 1) return { kind: 'name', key: matches[0].key, rec: matches[0].rec };
  if (matches.length > 1) {
    return { kind: 'ambiguous', matches: matches.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
  }
  return { kind: 'none' };
}

function parseDiffTreeZ(stdout) {
  const tokens = stdout.split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    out.push({ status: tokens[i], path: tokens[i + 1] });
  }
  return out;
}

// Reads host capture history strictly from tree changes keyed by full host path
// (never from commit subjects) so batch commits report each skill's own files (2H).
export function hostVersions(g, targetKey = null, { hostRecs = null } = {}) {
  if (!g) return [];
  const head = g.rev(HOST_REF);
  if (!head) return [];
  const recs = hostRecs ?? readHostRecords(g);
  const allSkillKeys = Object.keys(recs.skills ?? {}).sort((a, b) => b.length - a.length);

  if (targetKey) {
    const raw = g.must(['--literal-pathspecs', 'log', '--no-color', '--format=%H%x1f%aI%x1f%s%x1e', head, '--', targetKey]);
    const prefix = targetKey + '/';
    const safeKey = safeHostKey(targetKey);
    const rawName = recs.skills?.[targetKey]?.name ?? path.basename(targetKey);
    const safeName = scanPathOrText(rawName).length === 0 ? rawName : 'skill';
    return raw.split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [commit, date, subject] = l.split('\x1f');
      const dt = g.must(['--literal-pathspecs', 'diff-tree', '--root', '-r', '--no-commit-id', '--name-status', '-z', commit, '--', targetKey]);
      const files = parseDiffTreeZ(dt).map((f) => {
        const hasPrefix = f.path.startsWith(prefix);
        const rel = hasPrefix ? f.path.slice(prefix.length) : f.path;
        return {
          status: f.status,
          path: redactHostFilePath(rel, { isHostPrefixed: !hasPrefix }),
        };
      });
      return {
        commit,
        date,
        subject: safeDetail(subject),
        source: 'host',
        skill: safeKey,
        name: safeName,
        files,
      };
    });
  }

  const raw = g.must(['log', '--no-color', '--format=%H%x1f%aI%x1f%s%x1e', head]);
  return raw.split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [commit, date, subject] = l.split('\x1f');
    const dt = g.must(['diff-tree', '--root', '-r', '--no-commit-id', '--name-status', '-z', commit, '--', 'host']);
    const changedFiles = parseDiffTreeZ(dt);
    const bySkill = new Map();
    const safeFiles = [];
    for (const f of changedFiles) {
      let matchedKey = allSkillKeys.find((k) => f.path === k || f.path.startsWith(k + '/'));
      if (!matchedKey) {
        const parts = f.path.split('/');
        matchedKey = parts.length >= 3 ? parts.slice(0, -1).join('/') : f.path;
      }
      const rel = f.path.startsWith(matchedKey + '/') ? f.path.slice(matchedKey.length + 1) : path.basename(f.path);
      const safeMatchedKey = safeHostKey(matchedKey);
      const safeRel = redactHostFilePath(rel, { isHostPrefixed: false });
      const safePath = f.path.startsWith(matchedKey + '/') ? safeMatchedKey + '/' + safeRel : redactHostFilePath(f.path, { isHostPrefixed: true });
      if (!bySkill.has(safeMatchedKey)) bySkill.set(safeMatchedKey, []);
      bySkill.get(safeMatchedKey).push({ status: f.status, path: safeRel });
      safeFiles.push({ status: f.status, path: safePath });
    }
    const skills = [...bySkill.keys()].sort();
    return {
      commit,
      date,
      subject: safeDetail(subject),
      source: 'host',
      skill: skills.length === 1 ? skills[0] : null,
      skills,
      files: safeFiles,
    };
  });
}

const GIT_DIFF_MAX_BUFFER = 32 * 1024 * 1024;

function cleanGitEnv(env) {
  const clean = Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => !k.startsWith('GIT_')));
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_CONFIG_GLOBAL = '/dev/null';
  return clean;
}

function readGitBlobBytes(gitBin, repoDir, env, oid) {
  const gitDir = path.join(repoDir, '.git');
  const r = cp.spawnSync(gitBin, ['-c', 'core.fsmonitor=false', '--git-dir=' + gitDir, 'cat-file', 'blob', oid], {
    encoding: null,
    env: cleanGitEnv(env),
    timeout: 30_000,
    maxBuffer: GIT_DIFF_MAX_BUFFER,
  });
  if (r.error || r.status !== 0) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not read git object ' + oid + ' from host history: ' + (r.error?.message || r.stderr?.toString('utf8')?.trim() || 'exit ' + r.status), {
      fix: 'Run git fsck in ' + repoDir,
    });
  }
  return r.stdout;
}

export function readHostSnapshotFiles(g, gitBin, env, commit, hostKey) {
  if (!commit) return [];
  const r = g.git(['--literal-pathspecs', 'ls-tree', '-r', '-z', commit, '--', hostKey]);
  if (r.status !== 0) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not list saved files for ' + safeHostKey(hostKey) + ': ' + (r.stderr?.trim() || 'exit ' + r.status), {
      fix: 'Run git fsck in ' + g.repo,
    });
  }
  const prefix = hostKey + '/';
  const out = [];
  for (const entry of r.stdout.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(' ');
    const fullPath = entry.slice(tab + 1);
    const mode = meta[0] === '100755' ? '100755' : '100644';
    const type = meta[1];
    const oid = meta[2];
    if (type !== 'blob') continue;
    const rel = fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
    const data = readGitBlobBytes(gitBin, g.repo, env, oid);
    out.push({ path: rel, mode, data });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

function checkHostSidePrivacy(hostKey, files, sideLabel, { depDirs = [] } = {}) {
  const parts = hostKey.split('/');
  const relSegs = parts.slice(2);
  const findings = [];
  const seen = new Set();
  const addFinding = (f) => {
    const k = (f.file ?? '') + ':' + f.line + ':' + f.kind;
    if (!seen.has(k)) { seen.add(k); findings.push(f); }
  };

  // Only host/<label>/_root is the synthetic depth-0 skill with no folder
  // segments; a literal _root folder with skills below it keeps every segment.
  const skillSegs = relSegs.length === 1 && relSegs[0] === '_root' ? [] : relSegs;
  if (skillSegs.length) {
    for (const r of scanPathOrText('/' + skillSegs.join('/'))) addFinding({ file: null, line: 0, kind: r.kind });
    for (const seg of skillSegs) {
      for (const r of scanPathOrText(seg)) addFinding({ file: null, line: 0, kind: r.kind });
    }
  }
  for (const dp of depDirs) {
    const combinedDep = '/' + [...skillSegs, dp].join('/');
    for (const r of scanPathOrText(combinedDep)) addFinding({ file: null, line: 0, kind: r.kind });
  }
  for (const f of files) {
    const combined = '/' + [...skillSegs, f.path].join('/');
    const nameHits = [...new Set(scanPathOrText(combined).map((r) => r.kind))].map((kind) => ({ file: null, line: 0, kind }));
    for (const h of nameHits) addFinding(h);
    if (f.path === 'SKILL.md') {
      const fm = parseFrontmatter(f.data.toString('utf8'));
      const fmName = typeof fm?.name === 'string' ? fm.name.trim() : null;
      if (fmName) {
        for (const r of scanPathOrText(fmName)) addFinding({ file: null, line: 0, kind: r.kind });
      }
    }
    for (const pf of checkBytes(nameHits.length ? null : f.path, f.data)) addFinding(pf);
  }
  if (findings.length) {
    const safeKey = safeHostKey(hostKey);
    const whereList = findings.map((f) => (f.file === null ? 'a file name' : f.file + ' line ' + f.line) + ' (' + f.kind + ')').join(', ');
    throw new GskillsError('GSKILLS_MINE_FLAGGED', 'Refused to diff ' + safeKey + ': the ' + sideLabel + ' copy has a privacy finding at ' + whereList + '. Nothing was copied or printed.', {
      fix: 'Remove the personal detail or secret from that skill before running gskills mine diff',
      recovery: 'Nothing was copied, changed, or printed.',
      context: { skill: safeKey, side: sideLabel, findings },
    });
  }
}

function readLiveHostSkillForDiff(paths, hostKey, env = process.env) {
  if (!isValidHostKey(hostKey)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid host path "' + safeDetail(hostKey) + '".', {
      fix: 'Use host/<label>/<path> (gskills mine log --source host lists saved host skills)',
    });
  }
  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'missing') {
    throw new GskillsError('GSKILLS_MINE_HOST_NO_ROOTS', 'No OpenClaw host roots are recorded yet, so gskills cannot locate the live folder for ' + safeHostKey(hostKey) + '.', {
      fix: 'Run gskills mine host refresh or gskills mine save first',
    });
  }
  if (rootsRes.status === 'corrupt') {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_UNREADABLE', 'host-roots.json is unreadable, so gskills cannot locate the live folder for ' + safeHostKey(hostKey) + '.', {
      fix: 'Run gskills mine host refresh to rebuild host-roots.json',
    });
  }
  const parts = hostKey.split('/');
  const label = parts[1];
  const relSegs = parts.slice(2);
  const root = (rootsRes.doc.roots ?? []).find((r) => r.label === label);
  if (!root) {
    throw new GskillsError('GSKILLS_USAGE', 'No recorded host root labeled "' + label + '" was found.', {
      fix: 'Run gskills mine host roots to see recorded labels',
    });
  }
  if (root.quarantined) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Host root ' + label + ' is quarantined (' + (root.quarantine_reason ?? 'changed') + '), so gskills will not diff against the live directory until refreshed.', {
      fix: 'Run gskills mine host refresh to verify host roots',
    });
  }
  const { st: rootSt, err: rootErr, isSymlink: rootLinked } = lstatRootPath(root.path, root.anchor ?? null);
  if (rootErr) throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Host root ' + label + ' could not be read (' + (rootErr.code ?? rootErr.message) + ').', { fix: 'Fix permissions on that root for the gateway user' });
  if (rootLinked) throw new GskillsError('GSKILLS_MINE_HOST_LINKED', 'Host root ' + label + ' is a symbolic link, so gskills will not read through it.', { fix: 'Use a plain directory for host history' });
  if (!rootSt || !rootSt.isDirectory()) return { exists: false, files: [] };
  if (root.dev && root.ino && (String(rootSt.dev) !== String(root.dev) || String(rootSt.ino) !== String(root.ino))) {
    throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'Host root ' + label + ' was replaced or remounted on disk since host-roots.json was recorded.', {
      fix: 'Run gskills mine host refresh to inspect and update recorded roots',
    });
  }

  const diffExcludedBases = (rootsRes.doc.excluded_bases ?? []).filter((b) => typeof b === 'string' && b);
  const diffExcludeOptsBase = {
    stateDir: rootsRes.doc.setup?.state_dir ?? null,
    env,
    excludedBases: diffExcludedBases.map((dir) => ({ dir, kind: 'excluded' })),
  };
  const diffExcludeOpts = root.kind === 'extra' ? withOpenclawPackageRoot(diffExcludeOptsBase) : diffExcludeOptsBase;
  if (root.kind === 'extra') {
    const rootRealNow = realPathSafe(root.path) ?? ocRealPath(root.path);
    if (isExcludedOpenclawExtraDir(root.path, rootRealNow, diffExcludeOpts)) {
      return { exists: false, files: [], depDirs: [] };
    }
  }

  const isRootSkillKey = relSegs.length === 1 && relSegs[0] === '_root';
  let useDepth0Extra = false;
  if (isRootSkillKey && root.kind === 'extra') {
    const { st: mdSt, err: mdErr } = lstatBig(path.join(root.path, 'SKILL.md'));
    if (mdErr) throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Live SKILL.md for ' + safeHostKey(hostKey) + ' could not be read (' + (mdErr.code ?? mdErr.message) + ').', { fix: 'Fix permissions and try again' });
    if (mdSt) {
      if (mdSt.isSymbolicLink()) throw new GskillsError('GSKILLS_MINE_HOST_LINKED', safeHostKey(hostKey) + ' SKILL.md is a symbolic link, so gskills will not diff it.', { fix: 'Replace the symbolic link with a plain file if you want host history' });
      useDepth0Extra = true;
    }
  }
  const liveDir = useDepth0Extra ? root.path : path.join(root.path, ...relSegs);
  if (!useDepth0Extra) {
    // Capture never descends into dependency or junk folders, so a live path
    // traversing one is absent rather than a captured skill folder.
    if (relSegs.some((seg) => DEPENDENCY_DIRS.has(seg) || JUNK.has(seg))) {
      return { exists: false, files: [], depDirs: [] };
    }
    const { st: dirSt, err: dirErr, isSymlink: dirLinked } = lstatRootPath(liveDir, root.path);
    if (dirErr) throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Live skill folder for ' + safeHostKey(hostKey) + ' could not be read (' + (dirErr.code ?? dirErr.message) + ').', { fix: 'Fix permissions and try again' });
    if (dirLinked) throw new GskillsError('GSKILLS_MINE_HOST_LINKED', safeHostKey(hostKey) + ' is a symbolic link, so gskills will not diff it.', { fix: 'Replace the symbolic link with a plain directory if you want host history' });
    if (!dirSt || !dirSt.isDirectory()) return { exists: false, files: [], depDirs: [] };
    const { st: mdSt, err: mdErr } = lstatBig(path.join(liveDir, 'SKILL.md'));
    if (mdErr) throw new GskillsError('GSKILLS_MINE_HOST_UNREADABLE', 'Live SKILL.md for ' + safeHostKey(hostKey) + ' could not be read (' + (mdErr.code ?? mdErr.message) + ').', { fix: 'Fix permissions and try again' });
    if (!mdSt) return { exists: false, files: [], depDirs: [] };
    if (mdSt.isSymbolicLink()) throw new GskillsError('GSKILLS_MINE_HOST_LINKED', safeHostKey(hostKey) + ' SKILL.md is a symbolic link, so gskills will not diff it.', { fix: 'Replace the symbolic link with a plain file if you want host history' });
    if (!mdSt.isFile()) return { exists: false, files: [], depDirs: [] };
    if (root.kind === 'extra') {
      let cur = root.path;
      for (const seg of relSegs) {
        cur = path.join(cur, seg);
        const curReal = realPathSafe(cur) ?? ocRealPath(cur);
        if (isExcludedOpenclawExtraDir(cur, curReal, diffExcludeOpts)) {
          return { exists: false, files: [], depDirs: [] };
        }
      }
    }
  }

  const skips = effectiveSkipsForRoots(mergeSkips(rootsRes.doc.skips, readHostSkipsFile(paths)), rootsRes.doc.roots);
  const skipSkillSet = new Set(skips.skills);
  const excludedBaseDirs = new Set(rootsRes.doc.excluded_bases ?? []);
  const allRootReals = new Set((rootsRes.doc.roots ?? []).filter((r) => !r.is_symlink).map((r) => r.real));
  const innerRootReals = new Set([...allRootReals].filter((r) => r !== root.real && withinPath(r, root.real)));
  const liveDirReal = realPathSafe(liveDir) ?? ocRealPath(liveDir);
  // Capture never records a skill inside an excluded base, so the live side
  // of a diff is absent there too.
  if (diffExcludedBases.some((exDir) => withinPath(liveDirReal, exDir))) {
    return { exists: false, files: [], depDirs: [] };
  }
  const childSkipPrefixes = skips.path_prefixes.filter((p) => p !== liveDirReal && !withinPath(liveDirReal, p));
  const diffOpTempDirs = scanHostRestoreOpsJournal(paths).activeOpTempDirs;
  const walk = statWalkSkillDir(liveDir, {
    rootDev: String(rootSt.dev),
    rootIno: String(rootSt.ino),
    skillKey: hostKey,
    isRootSkill: useDepth0Extra,
    rootKind: root.kind,
    excludeOpts: diffExcludeOpts,
    skipSkillSet,
    skipPathPrefixes: childSkipPrefixes,
    excludedBaseDirs,
    innerRootReals,
    activeOpTempDirs: diffOpTempDirs,
  });
  if (walk.changing) {
    throw new GskillsError('GSKILLS_MINE_HOST_CHANGING', safeHostKey(hostKey) + ' changed while gskills was reading it.', { fix: 'Run gskills mine diff again once edits finish' });
  }
  if (walk.error) {
    throw new GskillsError(walk.error.code, safeHostKey(hostKey) + ': ' + safeDetail(walk.error.detail), { fix: 'Fix the issue in that skill folder and try again' });
  }
  const files = [];
  for (const f of walk.files) {
    const rd = readPinnedFile(f, null);
    if (rd.changing) throw new GskillsError('GSKILLS_MINE_HOST_CHANGING', safeHostKey(hostKey) + ' changed while gskills was reading it.', { fix: 'Run gskills mine diff again once edits finish' });
    if (rd.error) throw new GskillsError(rd.error.code, safeHostKey(hostKey) + ': ' + safeDetail(rd.error.detail), { fix: 'Fix the permissions and try again' });
    files.push({ path: f.rel, mode: f.mode, data: rd.data });
  }
  return { exists: true, files, depDirs: walk.depDirs ?? [] };
}

function filterSavedFilesForSkippedChildren(paths, hostKey, files) {
  if (!files.length) return files;
  const rootsRes = readHostRoots(paths);
  if (rootsRes.status !== 'ok') return files;
  const parts = hostKey.split('/');
  const label = parts[1];
  const relSegs = parts.slice(2);
  const root = (rootsRes.doc.roots ?? []).find((r) => r.label === label);
  if (!root) return files;
  const skips = effectiveSkipsForRoots(mergeSkips(rootsRes.doc.skips, readHostSkipsFile(paths)), rootsRes.doc.roots);
  const useDepth0 = isSyntheticDepth0Key(root, relSegs);
  const baseKey = useDepth0 && hostKey.endsWith('/_root') ? hostKey.slice(0, -'/_root'.length) : hostKey;
  const liveDir = useDepth0 ? root.path : path.join(root.path, ...relSegs);
  const liveDirReal = realPathSafe(liveDir) ?? ocRealPath(liveDir);
  const childRels = new Set();
  const basePrefix = baseKey + '/';
  for (const sk of skips.skills) {
    if (sk.startsWith(basePrefix)) {
      const rel = sk.slice(basePrefix.length);
      if (rel) childRels.add(rel);
    }
  }
  for (const p of skips.path_prefixes) {
    if (p !== liveDirReal && withinPath(p, liveDirReal)) {
      const rel = path.relative(liveDirReal, p).split(path.sep).join('/');
      if (rel && !rel.startsWith('..')) childRels.add(rel);
    }
  }
  if (!childRels.size) return files;
  const relList = [...childRels];
  return files.filter((f) => !relList.some((rel) => f.path === rel || f.path.startsWith(rel + '/')));
}

// Resolves a host ref strictly so a genuinely missing ref returns null while a
// corrupt/unreadable repository or broken/dangling ref throws instead of
// pretending no saved version exists.
export function resolveHostRefStrict(g, ref = HOST_REF) {
  if (!g) return null;
  const r = g.git(['for-each-ref', '--format=%(refname)%00%(objectname)', '--', ref]);
  if (r.status !== 0 || r.stderr) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not read host history ref ' + ref + ' in ' + g.repo + ': ' + (r.stderr || r.stdout || 'exit ' + r.status) + '. Nothing was copied or printed.', {
      fix: 'Check repository integrity with git fsck in ' + g.repo,
    });
  }
  let oid = null;
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const sep = line.indexOf('\0');
    if (sep < 0) continue;
    if (line.slice(0, sep) === ref) { oid = line.slice(sep + 1).trim(); break; }
  }
  if (!oid) return g.rev(ref);
  const ver = g.git(['rev-parse', '-q', '--verify', oid + '^{commit}']);
  if (ver.status !== 0 || !ver.stdout.trim()) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Host history ref ' + ref + ' in ' + g.repo + ' does not point to a readable commit: ' + (ver.stderr || 'corrupt or missing commit') + '. Nothing was copied or printed.', {
      fix: 'Check repository integrity with git fsck in ' + g.repo,
    });
  }
  return ver.stdout.trim();
}

// Diffs a host skill between two saved versions or between the newest saved
// snapshot and the live host folder. Strictly read-only (moves no ref) and
// refuses any side with a privacy finding BEFORE copying or formatting anything.
export function hostDiff(paths, env, g, gitBin, hostKey, version, { hostRecs = null } = {}) {
  const head = resolveHostRefStrict(g, HOST_REF);
  // A failed history lookup is an error, never "no saved version": treating
  // it as empty would skip the saved side's privacy check.
  const lastSave = (rev) => {
    const r = g.git(['--literal-pathspecs', 'log', '-1', '--format=%H', rev, '--', hostKey]);
    if (r.status !== 0) {
      throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not read the saved history of ' + safeHostKey(hostKey) + ': ' + (r.stderr?.trim() || 'exit ' + r.status) + '. Nothing was copied or printed.', {
        fix: 'Run git fsck in ' + g.repo,
      });
    }
    return r.stdout.trim() || null;
  };
  const saved = head ? lastSave(head) : null;
  let fromCommit = saved;
  if (version !== undefined) {
    fromCommit = g ? g.rev(version) : null;
    if (fromCommit) {
      if (!head) {
        fromCommit = null;
      } else {
        const anc = g.git(['merge-base', '--is-ancestor', fromCommit, head]);
        if (anc.status > 1) {
          throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not verify saved version ' + version + ' in ' + g.repo + ': ' + (anc.stderr || 'exit ' + anc.status) + '. Nothing was copied or printed.', {
            fix: 'Run git fsck in ' + g.repo,
          });
        }
        if (anc.status !== 0 || !lastSave(fromCommit)) fromCommit = null;
      }
    }
    if (!fromCommit || !saved) {
      throw new GskillsError('GSKILLS_USAGE', 'There is no saved version ' + version + ' of ' + safeHostKey(hostKey) + '.', {
        fix: 'gskills mine log ' + shellSafeHostKeyArg(hostKey) + '   (lists its versions)',
      });
    }
  }

  let fromFiles = [];
  let toFiles = [];
  if (version !== undefined) {
    fromFiles = readHostSnapshotFiles(g, gitBin, env, fromCommit, hostKey);
    toFiles = readHostSnapshotFiles(g, gitBin, env, saved, hostKey);
    checkHostSidePrivacy(hostKey, fromFiles, 'older saved');
    checkHostSidePrivacy(hostKey, toFiles, 'newest saved');
  } else {
    const live = readLiveHostSkillForDiff(paths, hostKey, env);
    if (!live.exists && !saved) {
      throw new GskillsError('GSKILLS_USAGE', safeHostKey(hostKey) + ' is neither on disk nor saved in host history.', {
        fix: 'gskills mine status',
      });
    }
    if (live.exists) checkHostSidePrivacy(hostKey, live.files, 'live', { depDirs: live.depDirs });
    fromFiles = saved ? filterSavedFilesForSkippedChildren(paths, hostKey, readHostSnapshotFiles(g, gitBin, env, saved, hostKey)) : [];
    if (fromFiles.length) checkHostSidePrivacy(hostKey, fromFiles, 'saved');
    toFiles = live.files;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-mine-diff-'));
  try { fs.chmodSync(tmp, 0o700); } catch {}
  try {
    const writeSide = (dirName, files) => {
      const dest = path.join(tmp, dirName);
      fs.mkdirSync(dest, { mode: 0o700 });
      for (const f of files) {
        const full = path.join(dest, f.path);
        fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
        fs.writeFileSync(full, f.data, { mode: f.mode === '100755' ? 0o700 : 0o600 });
      }
    };
    writeSide('a', fromFiles);
    writeSide('b', toFiles);
    const diffEnv = cleanGitEnv(env);
    const diffBase = ['-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
    const runDiff = (args) => {
      const r = cp.spawnSync(gitBin, args, { cwd: tmp, env: diffEnv, encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_DIFF_MAX_BUFFER });
      if (r.error || (r.status !== 0 && r.status !== 1)) {
        throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git diff failed for ' + safeHostKey(hostKey) + ': ' + (r.error?.message || r.stderr?.trim() || 'exit ' + r.status), {
          fix: 'Run gskills mine diff again or inspect the skill size',
        });
      }
      return r;
    };
    const patchRes = runDiff([...diffBase, '--', 'a', 'b']);
    const namesRes = runDiff([...diffBase, '--name-status', '-z', '--', 'a', 'b']);
    const files = parseDiffTreeZ(namesRes.stdout).map((f) => ({ status: f.status, path: f.path.replace(/^[ab]\//, '') }));
    const recs = hostRecs ?? (g ? readHostRecords(g) : { skills: {} });
    const rawName = recs.skills?.[hostKey]?.name ?? path.basename(hostKey);
    return {
      schema: HOST_SCHEMA,
      source: 'host',
      skill: safeHostKey(hostKey),
      name: scanPathOrText(rawName).length === 0 ? rawName : 'skill',
      from: fromCommit ?? null,
      to: version === undefined ? 'live' : saved,
      files,
      patch: patchRes.stdout,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Read-only host status for gskills mine status & doctor (moves no ref, starts no openclaw).
export function hostStatus(paths, env, { g = null } = {}) {
  const saveState = readHostSaveState(paths);
  const skips = readHostSkips(paths);
  const keepLocalKeys = Object.keys(readHostKeepLocal(paths).skills).sort().map((k) => safeHostKey(k));
  const launcherKind = hostLauncherKind(paths);
  const common = {
    enabled: hostCaptureOn(paths, env),
    host_off: hostCaptureFileOff(paths),
    env_off: hostCaptureEnvOff(env),
    skips: {
      roots: skips.roots.map((r) => safeDetail(r)),
      skills: skips.skills.map((s) => safeHostKey(s)),
    },
    keep_local: keepLocalKeys,
    last_success_at: saveState.last_success_at,
    last_scheduled_success_at: saveState.last_scheduled_success_at,
    launcher: {
      path: hostLauncherPath(paths),
      exists: launcherKind !== 'missing' && launcherKind !== 'symlink-dir',
      kind: launcherKind,
    },
  };
  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'missing') {
    const hasRecs = Boolean(g && g.rev(HOST_RECORDS));
    let count = 0;
    if (hasRecs) {
      try { count = Object.values(readHostRecords(g, { hasRef: true }).skills).filter((s) => !s.deleted_at).length; } catch { count = 0; }
    }
    return {
      ...common,
      initialized: false,
      code: hasRecs ? 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE' : 'GSKILLS_MINE_HOST_NO_ROOTS',
      roots: [],
      captured_count: count,
      held_privacy: {},
      kept_local_privacy: {},
      skipped_skills: {},
      skipped_openclaw: [],
      changing: {},
      changing_escalated: [],
      dependency_dirs: {},
      unresolved_extra_dirs: [],
    };
  }
  if (rootsRes.status === 'corrupt') {
    return {
      ...common,
      initialized: false,
      code: 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE',
      roots: [],
      captured_count: 0,
      held_privacy: {},
      kept_local_privacy: {},
      skipped_skills: {},
      skipped_openclaw: [],
      changing: {},
      changing_escalated: [],
      dependency_dirs: {},
      unresolved_extra_dirs: [],
    };
  }
  const doc = rootsRes.doc;
  const mineSt = fs.lstatSync(paths.mine, { throwIfNoEntry: false });
  const mineGitSt = mineSt && !mineSt.isSymbolicLink() && mineSt.isDirectory()
    ? fs.lstatSync(path.join(paths.mine, '.git'), { throwIfNoEntry: false })
    : null;
  const mineExists = Boolean(g) || Boolean(mineGitSt && !mineGitSt.isSymbolicLink() && mineGitSt.isDirectory());
  const stale = mineExists ? checkHostRootsStale(doc, env) : { stale: false };
  let hostRecs = null;
  let recordsUnreadable = false;
  if (g) {
    try { hostRecs = readHostRecords(g); } catch { recordsUnreadable = true; }
  }
  const captured = hostRecs ? Object.entries(hostRecs.skills).filter(([, s]) => !s.deleted_at) : [];
  const effectiveSkips = effectiveSkipsForRoots(skips, doc.roots);
  const skipRootSet = new Set(effectiveSkips.roots);
  const changing = doc.changing_counts ?? {};
  const changingEscalated = Object.entries(changing).filter(([, v]) => Boolean(v?.escalated)).map(([k]) => k);
  return {
    ...common,
    initialized: true,
    ...(recordsUnreadable ? { code: 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE' } : {}),
    refreshed_at: doc.refreshed_at,
    stale: stale.stale ? stale : null,
    roots: doc.roots.map((r) => ({
      label: r.label,
      kind: r.kind,
      exists: r.exists,
      in_git_repo: Boolean(r.in_git_repo),
      quarantined: Boolean(r.quarantined),
      ...(r.quarantine_reason ? { quarantine_reason: r.quarantine_reason } : {}),
      skipped: isRootSkipped(r, skipRootSet, effectiveSkips.path_prefixes),
      agents_count: (r.agents ?? []).length,
    })),
    captured_count: captured.length,
    held_privacy: doc.held_privacy ?? {},
    kept_local_privacy: doc.kept_local_privacy ?? {},
    skipped_skills: doc.skipped_skills ?? {},
    skipped_openclaw: sanitizeSkippedOpenclaw(doc.skipped_openclaw),
    changing,
    changing_escalated: changingEscalated,
    dependency_dirs: doc.dependency_dirs ?? {},
    unresolved_extra_dirs: (doc.unresolved_extra_dirs ?? []).map((u) => ({ id: u.id, reason: safeDetail(u.reason) })),
  };
}

// Safely auto-heals stale OpenClaw host roots when config/roots/env-spelling
// drifted on the same real OpenClaw install (or when the old state folder
// migrated and the live OpenClaw config points at this gskills home). Refuses
// silently (returning healed: false) when pointed at a different live setup.
export function autoHealHostRoots(paths, env, state, {
  g = null,
  rootFinder = defaultRootFinder,
  rebind = false,
  now = () => Date.now(),
} = {}) {
  const ocSetup = state?.harnesses?.openclaw;
  if (!ocSetup) return { checked: false, healed: false, stale: false, reasons: [] };

  const existing = readHostRoots(paths);
  const docStale = existing.status === 'ok'
    ? checkHostRootsStale(existing.doc, env)
    : {
        stale: true,
        setupMismatch: false,
        reasons: [existing.status === 'missing' ? 'host-roots.json missing' : 'host-roots.json corrupt'],
      };
  const expCheck = checkSetupMismatch(ocSetup, env);
  const reasons = [...new Set([...(docStale.reasons ?? []), ...(expCheck.reasons ?? [])])];

  if (!docStale.stale && !expCheck.mismatch) {
    return { checked: true, healed: false, stale: false, reasons: [] };
  }

  const stateDir = openclawStateDir(env);
  const configPath = openclawConfigPath(env, stateDir);
  const sameReal = sameRealOpenclawSetup(ocSetup, env);
  const oldStateGone = Boolean(ocSetup.state_dir) && !fs.existsSync(ocSetup.state_dir) && fs.existsSync(stateDir);
  let configListsGskillsExact = false;
  try {
    const skillsReal = ocRealPath(paths.skills);
    if (skillsReal && fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        try {
          parsed = JSON.parse(stripJson5Comments(raw).replace(/,\s*([}\]])/g, '$1'));
        } catch {}
      }
      const extraDirs = [];
      if (Array.isArray(parsed?.skills?.load?.extraDirs)) {
        for (const d of parsed.skills.load.extraDirs) if (typeof d === 'string' && d.trim()) extraDirs.push(d.trim());
      } else if (!parsed) {
        const stripped = stripJson5Comments(raw).replace(/,\s*([}\]])/g, '$1');
        const re = /["']?extraDirs["']?\s*:\s*\[([\s\S]*?)\]/g;
        let m;
        while ((m = re.exec(stripped))) {
          const itemRe = /"([^"]+)"|'([^']+)'/g;
          let im;
          while ((im = itemRe.exec(m[1]))) {
            const val = (im[1] || im[2] || '').trim();
            if (val) extraDirs.push(val);
          }
        }
      }
      configListsGskillsExact = extraDirs.some((entry) => ocRealPath(entry) === skillsReal);
    }
  } catch {}

  const safeToHeal = (!expCheck.mismatch && !docStale.setupMismatch)
    || sameReal
    || rebind
    || (oldStateGone && configListsGskillsExact);

  if (!safeToHeal) {
    return { checked: true, healed: false, stale: true, setup_mismatch: true, reasons };
  }

  try {
    refuseHostOverlap(paths, env, null, null);
  } catch (e) {
    return { checked: true, healed: false, stale: true, reasons, error: e?.message || String(e) };
  }

  const ref = refreshHostRoots(paths, env, {
    g,
    rootFinder,
    preserveQuarantine: !rebind,
    expectedSetup: null,
    now,
  });
  if (!ref.ok) {
    return { checked: true, healed: false, stale: true, reasons, error: ref.error };
  }

  let rebound = false;
  if (expCheck.mismatch) {
    const updatedSetup = setupRecord(env, stateDir);
    const liveState = readJson(paths.state);
    if (liveState?.harnesses?.openclaw) {
      liveState.harnesses.openclaw = {
        ...liveState.harnesses.openclaw,
        ...updatedSetup,
      };
      writeJson(paths.state, liveState);
      if (state?.harnesses?.openclaw) {
        Object.assign(state.harnesses.openclaw, updatedSetup);
      }
      rebound = true;
    }
  }

  return {
    checked: true,
    healed: true,
    stale: false,
    rebound,
    previous_reasons: reasons,
    roots_count: ref.doc.roots.length,
    doc: ref.doc,
  };
}

