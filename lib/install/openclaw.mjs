import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { Gbrain } from './gbrain.mjs';
import { loadedAs, otherName } from './loaded-name.mjs';
import { askAhead, askOpenclaw, forgetAnswers } from './openclaw-ask.mjs';
import { cleanVersion, compareVersions, parseFrontmatter, run, runGbrain, shellQuote, which } from './util.mjs';

// OpenClaw loads gskills from gskills' own folder ($GSKILLS_HOME/skills).
// gskills never writes inside OpenClaw's state folder, never sets up GBrain's
// OpenClaw skill resolver and never creates a brain there: the host's operator
// owns all three. The resolver plugin, when the host runs it, sits in
// <state dir>/gbrain/gbrain-skill-resolver/ and names the GBrain home it reads
// only in its generated index.js.
export const RESOLVER_PLUGIN = 'gbrain-skill-resolver';
export const RESOLVER_STATE = 'openclaw-skill-resolver.json';

// GBrain indexes skills.load.extraDirs for its OpenClaw resolver from this
// release on, and records the GBrain home in the resolver's state file. Below
// it the resolver never suggests a skill in gskills' folder.
export const RESOLVER_GBRAIN = '0.60.774.0';
export const INDEX_COMMAND = 'gbrain setup openclaw --skills-index-only';
const atLeast = (v, floor) => typeof v === 'string' && Boolean(cleanVersion(v)) && compareVersions(cleanVersion(v), floor) >= 0;

export function openclawVersion(env) {
  const bin = which('openclaw', env);
  if (!bin) return null;
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) ?? 'unknown' : null;
}

// OpenClaw's state folder, resolved the way OpenClaw and GBrain resolve it:
// OPENCLAW_STATE_DIR, else <OpenClaw home>/.openclaw (or .openclaw-<profile>),
// where the OpenClaw home is OPENCLAW_HOME, else the user's home.
const expand = (p, base) => path.resolve(p === '~' ? base : p.startsWith('~/') ? path.join(base, p.slice(2)) : p);

export function openclawHome(env = process.env) {
  const userHome = env?.HOME || os.homedir();
  return env?.OPENCLAW_HOME?.trim() ? expand(env.OPENCLAW_HOME.trim(), userHome) : userHome;
}

export function openclawStateDir(env) {
  const ocHome = openclawHome(env);
  const explicit = env.OPENCLAW_STATE_DIR?.trim();
  if (explicit) return expand(explicit, ocHome);
  const profile = env.OPENCLAW_PROFILE?.trim();
  return path.join(ocHome, profile && profile !== 'default' ? '.openclaw-' + profile : '.openclaw');
}

// The config file OpenClaw reads: OPENCLAW_CONFIG_PATH, else openclaw.json in
// the state folder. A shell without the gateway's override reads another file.
export const openclawConfigPath = (env, stateDir) => (env.OPENCLAW_CONFIG_PATH?.trim() ? expand(env.OPENCLAW_CONFIG_PATH.trim(), openclawHome(env)) : path.join(stateDir, 'openclaw.json'));

// The OpenClaw setup an install serves, as recorded in state.json and in the
// unfinished install, so a home whose state.json is gone still knows it.
export const setupRecord = (env, stateDir) => ({ state_dir: stateDir, state_dir_real: realPath(stateDir), config_path: openclawConfigPath(env, stateDir), config_real: realPath(openclawConfigPath(env, stateDir)) });

// skills.load.extraDirs is the one OpenClaw setting gskills changes, and only
// through `openclaw config set`, so OpenClaw checks and writes its own config
// file. The key stays literal in every command: a host guard can refuse a key
// built by shell substitution. gskills only appends its own folder and only
// removes that folder again, so every other entry stays as the operator left it.
export const EXTRA_DIRS = 'skills.load.extraDirs';
const MAX_EXTRA_DIR_DEPTH = 6;
const EXTRA_DIR_SKIP_NAMES = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.cache']);

// Reads up to maxBytes of a regular SKILL.md without blocking on FIFOs/sockets
// or loading oversized files into memory.
export function readSkillHeaderBounded(filePath, { onError = null, maxBytes = 65536 } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR' || err.code === 'ENXIO') return null;
    if (onError) throw onError(err);
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const cap = Math.max(1, maxBytes);
    const sizeHint = typeof st.size === 'number' && st.size > 0 ? Math.min(st.size, cap) : cap;
    const buf = Buffer.allocUnsafe(sizeHint);
    let total = 0;
    while (total < cap) {
      const n = fs.readSync(fd, buf, total, Math.min(buf.length - total, cap - total), null);
      if (n <= 0) break;
      total += n;
      if (total >= buf.length) break;
    }
    return buf.subarray(0, total).toString('utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return null;
    if (onError) throw onError(err);
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// True when OpenClaw's bounded walk (depth 0..maxDepth, stopping at SKILL.md)
// from absReal actually reaches skillDirReal without being stopped by an
// ancestor SKILL.md along the way.
export function reachedByAbsExtraDir(skillDirReal, absReal, maxDepth = MAX_EXTRA_DIR_DEPTH) {
  if (!within(skillDirReal, absReal)) return false;
  const rel = path.relative(absReal, skillDirReal);
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  if (segs.length > maxDepth) return false;
  let anc = absReal;
  for (let i = 0; i < segs.length; i++) {
    try {
      const st = fs.statSync(path.join(anc, 'SKILL.md'));
      if (st.isFile()) return false;
    } catch {}
    anc = path.join(anc, segs[i]);
  }
  return true;
}

// Walks one extraDir with OpenClaw's bounded traversal (depth 0..6, stopping at
// SKILL.md, symlink/loop safe, shallowest-depth order-independent) and indexes
// skills by frontmatter name or folder basename. Throws via unreadable(p, err)
// on permission/read errors.
function scanExtraDirSkills(dir, oursReal, unreadable) {
  const names = new Map();
  let rootReal;
  try {
    rootReal = fs.realpathSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return names;
    throw unreadable(dir, e);
  }
  if (within(rootReal, oursReal)) return names;
  const bestDepth = new Map([[rootReal, 0]]);
  const walk = (curDir, depth) => {
    const text = readSkillHeaderBounded(path.join(curDir, 'SKILL.md'), {
      onError: (err) => unreadable(curDir, err),
    });
    if (text !== null) {
      const name = parseFrontmatter(text).name?.trim() || path.basename(curDir);
      if (!names.has(name)) names.set(name, curDir);
      return;
    }
    if (depth >= MAX_EXTRA_DIR_DEPTH) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
      throw unreadable(curDir, e);
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (EXTRA_DIR_SKIP_NAMES.has(e.name)) continue;
      const child = path.join(curDir, e.name);
      if (e.isSymbolicLink()) {
        let st;
        try { st = fs.statSync(child); } catch (err) {
          if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
          throw unreadable(child, err);
        }
        if (!st.isDirectory()) continue;
      } else if (!e.isDirectory()) {
        continue;
      }
      let childReal;
      try { childReal = fs.realpathSync(child); } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
        throw unreadable(child, err);
      }
      const nextDepth = depth + 1;
      if (within(childReal, oursReal)) continue;
      const prevDepth = bestDepth.get(childReal);
      if (prevDepth !== undefined && prevDepth <= nextDepth) continue;
      bestDepth.set(childReal, nextDepth);
      walk(child, nextDepth);
    }
  };
  walk(dir, 0);
  return names;
}

const commandLine = (args) => ['openclaw', ...args].map(shellQuote).join(' ');

function configFailed(doing, args, r, fix, side) {
  return new GskillsError('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED', '"' + commandLine(args) + '" ' + doing + '.', { side, cause: r ? new Error((r.stderr || r.stdout).trim() || 'exit ' + r.status) : undefined, fix, context: { command: commandLine(args) } });
}

export function openclawRun(env, args) {
  const bin = which('openclaw', env);
  if (args[1] === 'set') forgetAnswers();
  return bin ? run(bin, args, { env, timeout: 120_000 }) : null;
}

// The folders OpenClaw's config lists, or null when the key is not set.
export function readExtraDirs(env, fix) {
  const args = ['config', 'get', EXTRA_DIRS, '--json'];
  const r = askOpenclaw(env, [args])?.[0];
  let out;
  try { out = JSON.parse(r?.stdout ?? ''); } catch {}
  if (r?.status === 0 && Array.isArray(out) && out.every((d) => typeof d === 'string')) return out;
  if (r && r.status !== 0 && out?.ok === false && /^Config path is valid but unset/.test(out.error?.message ?? '')) return null;
  throw configFailed('did not answer with a list of folders, so gskills cannot tell what OpenClaw loads. Nothing in OpenClaw\'s config was changed', args, r, fix, 'none');
}

const userHome = openclawHome;
const relativeEntry = (d) => d !== '~' && !d.startsWith('~/') && !path.isAbsolute(d);

// Where the running gateway loads each relative entry in dirs from. OpenClaw
// places a relative entry against the working folder of whichever process
// reads it, so only the gateway's own skills.status, with the file of each
// extra-folder skill it loads (never one in gskills' own folder or in a folder
// an absolute entry names), says which folder it is. With no gateway to answer,
// an entry such as . or .. whose path ends in no folder name, or no folder or
// two that fit, gskills refuses.
function placeRelative(env, dirs, agentId, ours) {
  const rel = (dirs ?? []).filter(relativeEntry);
  const placed = new Map();
  if (!rel.length) return placed;
  const refuse = (d, why) => new GskillsError('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED', 'OpenClaw\'s ' + EXTRA_DIRS + ' lists ' + d + ' as a relative folder, and OpenClaw places a relative folder against the working folder of whichever process reads it. ' + why + ', so gskills can\'t tell whether the host has its own copy of a gskills skill there. Nothing was changed.', { fix: 'Write that entry as an absolute folder: openclaw config set ' + EXTRA_DIRS + ' \'<the same list, with ' + d + ' written in full>\' --strict-json   (as the gateway\'s user), then run the installer again', context: { folder: d } });
  const r = openclawRun(env, ['gateway', 'call', 'skills.status', '--params', JSON.stringify({ agentId }), '--json']);
  let out = null;
  try { out = JSON.parse((r?.stdout ?? '').slice(Math.max(0, (r?.stdout ?? '').indexOf('{')))); } catch {}
  if (r?.status !== 0 || !Array.isArray(out?.skills)) throw refuse(rel[0], 'No running gateway answered to say where it loads that folder from');
  const relEntries = rel.map((d) => {
    const norm = path.normalize(d).replace(/[\\/]+$/, '');
    if (norm === '.' || norm === '..' || norm.startsWith('..' + path.sep)) {
      throw refuse(d, 'gskills finds a relative folder by the end of its path, and ' + d + ' climbs out of or stays in the working folder, so the end of its path names no folder');
    }
    return { raw: d, norm };
  });
  const oursReal = realPath(ours);
  const absDirs = (dirs ?? []).filter((d) => !relativeEntry(d)).map((d) => realPath(expand(d, userHome(env))));
  const named = new Set([oursReal, ...absDirs]);
  const gatewaySkills = [];
  const seenSkill = new Set();
  for (const s of out.skills) {
    if (s?.source !== 'openclaw-extra' || typeof s.filePath !== 'string' || !path.isAbsolute(s.filePath)) continue;
    const skillDir = path.dirname(s.filePath);
    const skillDirReal = realPath(skillDir);
    if (within(skillDirReal, oursReal) || named.has(skillDirReal)) continue;
    if (seenSkill.has(skillDirReal)) continue;
    seenSkill.add(skillDirReal);
    const ancestors = [];
    let cur = skillDir;
    for (let depth = 0; depth <= MAX_EXTRA_DIR_DEPTH; depth++) {
      const curReal = realPath(cur);
      if (named.has(curReal) || within(curReal, oursReal)) break;
      ancestors.push({ dir: cur, real: curReal });
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    const reachedByAbs = absDirs.some((absReal) => reachedByAbsExtraDir(skillDirReal, absReal, MAX_EXTRA_DIR_DEPTH));
    gatewaySkills.push({ skillDir, skillDirReal, ancestors, reachedByAbs });
  }
  const uniqueNorms = [...new Set(relEntries.map((e) => e.norm))];
  const unexplained = gatewaySkills.filter((s) => !s.reachedByAbs);
  const cwdEvidence = unexplained.length > 0 ? unexplained : gatewaySkills;
  const stripSuffixCwd = (fullDir, norm) => {
    const suffix = path.sep + norm;
    if (!fullDir.endsWith(suffix)) return null;
    return fullDir.slice(0, -suffix.length) || path.sep;
  };
  const cwdCandidates = new Set();
  for (const s of cwdEvidence) {
    for (const norm of uniqueNorms) {
      for (const anc of s.ancestors) {
        const c = stripSuffixCwd(anc.dir, norm);
        if (c) cwdCandidates.add(c);
      }
    }
  }
  const cwdPlacements = [];
  for (const cwd of cwdCandidates) {
    const map = new Map();
    const explained = new Set();
    for (const norm of uniqueNorms) {
      const target = path.resolve(cwd, norm);
      const targetReal = realPath(target);
      if (named.has(targetReal) || within(targetReal, oursReal)) continue;
      let matched = 0;
      for (let i = 0; i < cwdEvidence.length; i++) {
        if (cwdEvidence[i].ancestors.some((anc) => anc.real === targetReal)) {
          explained.add(i);
          matched++;
        }
      }
      if (matched > 0) map.set(norm, { dir: target, real: targetReal });
    }
    if (explained.size > 0) cwdPlacements.push({ cwd, explained, map });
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
    for (const norm of uniqueNorms) {
      if (b.map.has(norm)) continue;
      const target = path.resolve(b.cwd, norm);
      const targetReal = realPath(target);
      if (named.has(targetReal) || within(targetReal, oursReal)) continue;
      if (gatewaySkills.some((s) => s.ancestors.some((anc) => anc.real === targetReal))) {
        b.map.set(norm, { dir: target, real: targetReal });
      }
    }
  }
  for (const { raw, norm } of relEntries) {
    const fitsByReal = new Map();
    let missedBySomeBest = false;
    for (const b of best) {
      const hit = b.map.get(norm);
      if (!hit) { missedBySomeBest = true; continue; }
      if (!fitsByReal.has(hit.real)) fitsByReal.set(hit.real, hit.dir);
    }
    if (fitsByReal.size > 1) throw refuse(raw, 'The running gateway loads skills from ' + fitsByReal.size + ' folders that end in ' + raw);
    if (!fitsByReal.size) throw refuse(raw, 'The running gateway loads no skill from a folder that ends in ' + raw);
    if (missedBySomeBest) throw refuse(raw, 'The running gateway loads skills from several folders, so ' + raw + ' cannot be placed uniquely');
    placed.set(raw, [...fitsByReal.values()][0]);
  }
  return placed;
}
// gskills only ever writes its own folder in full, so a relative entry is never
// gskills' own: the gateway places it against its own working folder, which
// this shell can't see.
const sameFolder = (env, entry, folder) => !relativeEntry(entry) && realPath(expand(entry, userHome(env))) === realPath(folder);
export const listsFolder = (env, dirs, folder) => (dirs ?? []).some((d) => sameFolder(env, d, folder));

// One line naming the relative entries that name folder from this shell's
// working folder, with one command that takes them all out; gskills leaves them.
export function relativeNotice(env, folder) {
  let current = null;
  try { current = readExtraDirs(env); } catch { return []; }
  const named = (current ?? []).filter((d) => relativeEntry(d) && realPath(expand(d, userHome(env))) === realPath(folder));
  if (!named.length) return [];
  return ['OpenClaw\'s ' + EXTRA_DIRS + ' also lists ' + named.join(', ') + ', ' + (named.length > 1 ? 'relative folders that name ' : 'a relative folder that names ') + folder + ' from this shell\'s working folder. gskills leaves ' + (named.length > 1 ? 'them' : 'it') + ', because the gateway places a relative folder against its own working folder. If that is ' + folder + ' too, take ' + (named.length > 1 ? 'them' : 'it') + ' out: ' + commandLine(setArgs(current.filter((x) => !named.includes(x)), current))];
}

const setArgs = (next, current) => ['config', 'set', EXTRA_DIRS, JSON.stringify(next), '--strict-json', ...(current === null ? ['--expect-current-absent'] : ['--expect-current-json', JSON.stringify(current)])];

// The change that adds folder to the end of the list, with the command that
// makes it and the command that undoes it. Both only apply while the list is
// exactly what they expect.
export function registration(current, folder) {
  const after = [...(current ?? []), folder];
  return {
    setting: EXTRA_DIRS,
    before: current,
    after,
    command: commandLine(setArgs(after, current)),
    inverse: commandLine(setArgs(current ?? [], after)),
  };
}

export function register(env, change, fix) {
  const args = setArgs(change.after, change.before);
  const r = openclawRun(env, args);
  if (r?.status === 0) return;
  throw configFailed('failed, so OpenClaw does not load the skills in ' + change.after.at(-1) + ' yet', args, r, fix);
}

// Takes folder out of the list and leaves every other entry, with the same
// expectation check as the install, so a folder someone adds in between is
// never lost. When gskills' folder was the one entry the list is left empty
// rather than removed, because OpenClaw can only remove a key unconditionally.
// Returns the change made, or null when it changed nothing.
export function unregister(env, folder, { fix } = {}) {
  const current = readExtraDirs(env, fix);
  if (!listsFolder(env, current, folder)) return null;
  const rest = current.filter((d) => !sameFolder(env, d, folder));
  const args = setArgs(rest, current);
  const r = openclawRun(env, args);
  if (r?.status !== 0) throw configFailed('failed, so OpenClaw still loads skills from ' + folder + '. Nothing was changed', args, r, fix, 'none');
  return { before: current, after: rest };
}

// A path resolved one segment at a time the way the filesystem opens it: each
// link is followed before a later `..` applies, so `link/..` is the link
// target's parent. Segments that do not exist yet are kept as written.
export function realPath(p) {
  let cur = path.parse(process.cwd()).root;
  for (const seg of (path.isAbsolute(p) ? p : path.join(process.cwd(), '.') + path.sep + p).split(path.sep)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { cur = path.dirname(cur); continue; }
    const next = path.join(cur, seg);
    try { cur = fs.realpathSync(next); } catch { cur = next; }
  }
  return cur;
}

const real = realPath;
const within = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);

// The folders OpenClaw owns that gskills must never write in: the state folder
// and, with withAgents, every agent's workspace as `openclaw config get agents`
// reports it (agents.defaults, agents.entries or agents.list), plus
// OPENCLAW_WORKSPACE_DIR, where OpenClaw puts an agent that names no workspace.
// An agent with no workspace of its own otherwise lives inside the defaults
// workspace or the state folder.
export const defaultWorkspace = (env) => (env.OPENCLAW_WORKSPACE_DIR?.trim() ? [{ role: 'the default agent workspace (OPENCLAW_WORKSPACE_DIR)', path: path.resolve(env.OPENCLAW_WORKSPACE_DIR.trim()) }] : []);

const AGENTS_CONFIG = ['config', 'get', 'agents', '--json'];
const AGENTS_LIST = ['agents', 'list', '--json'];

// OpenClaw's agents config, or null when it is not set.
function agentsConfig(env, stateDir) {
  const r = askOpenclaw(env, [AGENTS_CONFIG], { timeout: 60_000 })?.[0] ?? { status: 127, stdout: '', stderr: 'openclaw is not on PATH' };
  const text = r.stdout.slice(Math.max(0, r.stdout.indexOf('{')));
  let doc = null;
  try { doc = JSON.parse(text); } catch {}
  if (doc?.ok === false && /unset/.test(String(doc.error?.message))) return null;
  if (r.status !== 0 || !doc || typeof doc !== 'object') {
    throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', '"openclaw config get agents --json" did not answer, so gskills cannot tell where OpenClaw\'s agents keep their workspaces. Nothing was changed.', { fix: 'openclaw config get agents --json   (run as the gateway\'s user to see why), then run the installer again', context: { state_dir: stateDir, cause: (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ') } });
  }
  return doc;
}

function agentWorkspaces(doc, env) {
  const folders = [];
  const add = (role, ws) => { if (typeof ws === 'string' && ws.trim()) folders.push({ role, path: expand(ws.trim(), openclawHome(env)) }); };
  add('the default agent workspace', doc?.defaults?.workspace);
  if (Array.isArray(doc?.list)) for (const a of doc.list) add('agent ' + a?.id + '\'s workspace', a?.workspace);
  if (doc?.entries && typeof doc.entries === 'object') for (const [id, a] of Object.entries(doc.entries)) add('agent ' + id + '\'s workspace', a?.workspace);
  return folders;
}

export function openclawFolders(env, stateDir, { withAgents = false } = {}) {
  const folders = [{ role: 'OpenClaw\'s state folder', path: stateDir }];
  if (!withAgents) return folders;
  // An install and an uninstall go on to need all three.
  askAhead(env, [AGENTS_CONFIG, AGENTS_LIST, ['config', 'get', EXTRA_DIRS, '--json']]);
  folders.push(...defaultWorkspace(env));
  folders.push(...agentWorkspaces(agentsConfig(env, stateDir), env));
  return folders;
}

// The agents' workspaces as OpenClaw's config file names them, read straight
// from the file (never written), for when `openclaw` cannot answer. A file
// gskills cannot read as plain JSON, or one that pulls in other files, gives
// null, so the caller refuses rather than run without knowing every workspace.
export function configFileWorkspaces(env, configPath) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (e) { return e.code === 'ENOENT' ? [] : null; }
  if (!doc || typeof doc !== 'object' || JSON.stringify(doc).includes('"$include"')) return null;
  return agentWorkspaces(doc.agents, env);
}

// Read-only discovery of a configured OpenClaw workspace for standalone
// installs without GBrain. Never mutates gateway config.
export function resolveStandaloneWorkspace(env, stateDir, explicitWorkspace = null) {
  if (explicitWorkspace && String(explicitWorkspace).trim()) {
    const raw = expand(String(explicitWorkspace).trim(), openclawHome(env));
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      return { ok: false, status: 'missing', reason: 'directory does not exist: ' + abs, workspace: null, explicit: true, candidates: [] };
    }
    const rp = realPath(abs);
    return { ok: true, status: 'ok', workspace: rp, explicit: true, candidates: [rp] };
  }

  const seen = new Map();
  const add = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    const key = realPath(abs);
    if (!seen.has(key)) seen.set(key, key);
  };

  if (env.OPENCLAW_WORKSPACE_DIR?.trim()) {
    add(expand(env.OPENCLAW_WORKSPACE_DIR.trim(), openclawHome(env)));
  }
  const cfgPath = openclawConfigPath(env, stateDir);
  const fromFile = configFileWorkspaces(env, cfgPath);
  if (Array.isArray(fromFile)) {
    for (const w of fromFile) add(w.path);
  }
  if (seen.size === 0) {
    try {
      const doc = agentsConfig(env, stateDir);
      for (const w of agentWorkspaces(doc, env)) add(w.path);
    } catch {}
  }
  if (seen.size === 0) {
    for (const w of defaultWorkspace(env)) {
      if (fs.existsSync(w.path)) add(w.path);
    }
  }

  const candidates = [...seen.values()];
  if (candidates.length === 1) {
    return { ok: true, status: 'ok', workspace: candidates[0], explicit: false, candidates };
  }
  if (candidates.length > 1) {
    return { ok: false, status: 'ambiguous', reason: 'ambiguous', workspace: null, explicit: false, candidates };
  }
  return { ok: false, status: 'none', reason: 'none', workspace: null, explicit: false, candidates: [] };
}

// Refuses a gskills home that is, holds or sits inside one of OpenClaw's
// folders, after resolving symlinks, because gskills replaces and removes
// whole folders in its home.
export function refuseOverlap(home, folders) {
  for (const h of new Set([realPath(home), realPath(path.resolve(home))])) refuseOverlapAt(home, h, folders);
}

// gskills reaches its home two ways: a raw mkdir follows a link before a later
// `..`, while paths built with path.join fold `..` first. Both are checked.
function refuseOverlapAt(home, h, folders) {
  for (const f of folders) {
    const p = realPath(f.path);
    if (!within(h, p) && !within(p, h)) continue;
    const how = h === p ? 'is' : within(h, p) ? 'is inside' : 'holds';
    throw new GskillsError('GSKILLS_USAGE', 'The gskills home ' + home + ' ' + how + ' ' + f.role + ', ' + f.path + (h !== path.resolve(home) || p !== path.resolve(f.path) ? ' (after following links: ' + h + ' and ' + p + ')' : '') + '. gskills replaces and removes whole folders in its home, so it would change files OpenClaw owns. Nothing was changed.', {
      fix: 'Set GSKILLS_HOME to a folder outside OpenClaw\'s state folder and every agent\'s workspace, then run the same command again',
      context: { gskills_home: home, openclaw_folder: f.path },
    });
  }
}

// Refuses a path gskills is about to write, replace or remove when it sits
// inside one of OpenClaw's folders, or when one of those folders sits inside
// it, since a folder is replaced or removed whole. The entry itself is what
// changes, so its folder is resolved and a link at the entry is not followed.
export function refuseInside(target, folders, { doing, fix }) {
  const entries = [path.join(realPath(path.dirname(target)), path.basename(target)), path.join(realPath(path.dirname(path.resolve(target))), path.basename(path.resolve(target)))];
  for (const f of folders) {
    const p = realPath(f.path);
    if (entries.some((e) => within(e, p))) {
      throw new GskillsError('GSKILLS_USAGE', doing + ' ' + target + ', which is inside ' + f.role + ', ' + f.path + ', so it would change a file OpenClaw owns. Nothing was changed.', { fix, context: { path: target, openclaw_folder: f.path } });
    }
    if (entries.some((e) => [p, path.resolve(f.path)].some((q) => within(q, e)))) {
      throw new GskillsError('GSKILLS_USAGE', doing + ' ' + target + ' as a whole, and ' + f.role + ', ' + f.path + ', is inside it, so it would change files OpenClaw owns. Nothing was changed.', { fix, context: { path: target, openclaw_folder: f.path } });
    }
  }
}

export const refuseCommandInside = (wrapper, folders) => refuseInside(wrapper, folders, { doing: 'The gskills command would be written to', fix: 'Set BUN_INSTALL to a folder outside OpenClaw\'s folders, then run the same command again' });

// Refuses to act for a gskills home when this shell's OpenClaw settings name
// another state folder than the one recorded at install, or when a link on the
// recorded path now leads to another folder, so OpenClaw's answer is always
// about the setup this home serves.
export function refuseOtherSetup(rec, stateDir, env) {
  const recorded = rec?.state_dir;
  if (!recorded) return;
  if (realPath(recorded) !== realPath(stateDir)) {
    throw new GskillsError('GSKILLS_USAGE', 'This gskills home serves the OpenClaw setup whose state folder is ' + recorded + ' (recorded when it was installed), but this shell\'s OpenClaw settings point at the state folder ' + stateDir + '. gskills does not switch a home to another OpenClaw setup. Nothing was changed.', { fix: 'OPENCLAW_STATE_DIR=' + shellQuote(recorded) + ' <the same command>   (the settings the gateway runs with), or give the other OpenClaw setup its own GSKILLS_HOME', context: { recorded_state_dir: recorded, state_dir: stateDir } });
  }
  if (rec.state_dir_real && realPath(stateDir) !== rec.state_dir_real) {
    throw new GskillsError('GSKILLS_USAGE', 'This gskills home serves the OpenClaw state folder ' + recorded + ', which was the folder ' + rec.state_dir_real + ' when it was installed. That path now leads to ' + realPath(stateDir) + ', because a link on it was changed. gskills does not follow a home to another folder. Nothing was changed.', { fix: 'Point the link back at ' + rec.state_dir_real + ', or give the folder it now leads to its own GSKILLS_HOME', context: { recorded_state_dir: recorded, recorded_folder: rec.state_dir_real, state_dir: stateDir } });
  }
  const config = openclawConfigPath(env, stateDir);
  if (rec.config_path && realPath(rec.config_path) !== realPath(config)) {
    throw new GskillsError('GSKILLS_USAGE', 'This gskills home serves the OpenClaw setup whose config file is ' + rec.config_path + ' (recorded when it was installed), but this shell would have OpenClaw read ' + config + ', so its answer about the agents\' workspaces would be about another config. Nothing was changed.', { fix: (rec.config_path === path.join(recorded, 'openclaw.json') ? 'Unset OPENCLAW_CONFIG_PATH' : 'OPENCLAW_CONFIG_PATH=' + shellQuote(rec.config_path)) + ' <the same command>   (the settings the gateway runs with)', context: { recorded_config: rec.config_path, config } });
  }
  if (rec.config_real && realPath(config) !== rec.config_real) {
    throw new GskillsError('GSKILLS_USAGE', 'This gskills home serves the OpenClaw config file ' + rec.config_path + ', which was the file ' + rec.config_real + ' when it was installed. That path now leads to ' + realPath(config) + ', because a link on it was changed. gskills does not follow a home to another config. Nothing was changed.', { fix: 'Point the link back at ' + rec.config_real + ', or give the config it now leads to its own GSKILLS_HOME', context: { recorded_config: rec.config_path, recorded_file: rec.config_real, config } });
  }
}

// The GBrain config folder GBrain's OpenClaw resolver plugin reads, from the one
// `const HOME = "<path>";` line of its index.js; null when the plugin is not
// installed. Anything but exactly one such line holding an absolute path is a
// refusal, because gskills cannot tell which brain the gateway uses. When the
// resolver's state file in that folder was written by a GBrain that records its
// home there, GBrain's own gbrain_home is the answer.
export function resolverHome(stateDir) {
  const file = path.join(stateDir, 'gbrain', RESOLVER_PLUGIN, 'index.js');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' && !fs.existsSync(path.dirname(file))) return null;
    text = null;
  }
  const lines = (text ?? '').split('\n').filter((l) => /^const HOME\s*=/.test(l));
  const m = lines.length === 1 ? lines[0].match(/^const HOME = ("(?:[^"\\\u0000-\u001f]|\\.)*");\s*$/) : null;
  let home = null;
  try { home = m ? JSON.parse(m[1]) : null; } catch {}
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    throw new GskillsError('GSKILLS_GBRAIN_HOME_MISMATCH', 'GBrain\'s OpenClaw skill resolver is installed, but gskills cannot read which GBrain home it uses from ' + file + ' (it looks for exactly one line `const HOME = "<path>";`). Nothing was changed.', {
      fix: 'gbrain setup openclaw --skills-index-only   (run as the gateway\'s user, with its GBRAIN_HOME, to rewrite the resolver), then run the installer again',
      context: { plugin: file },
    });
  }
  let state = null;
  try { state = JSON.parse(fs.readFileSync(path.join(home, RESOLVER_STATE), 'utf8')); } catch {}
  const code = (text ?? '').match(/^const PLUGIN_VERSION = "(\d+)";\s*$/m);
  const version = code ? Number(code[1]) : null;
  if (atLeast(state?.gbrain_version, RESOLVER_GBRAIN) && typeof state.gbrain_home === 'string' && path.isAbsolute(state.gbrain_home)) return { file, home: state.gbrain_home, state: path.join(home, RESOLVER_STATE), version };
  return { file, home, state: path.join(home, RESOLVER_STATE), version };
}

// Refuses when the GBrain home this installer would use is not the one the
// gateway's resolver plugin reads, so gskills never points at, or creates, a
// second brain.
export function checkGbrainHome(paths, stateDir) {
  const plugin = resolverHome(stateDir);
  if (!plugin || real(plugin.home) === real(paths.gbrainDir)) return plugin;
  const parent = path.basename(plugin.home) === '.gbrain' ? path.dirname(plugin.home) : null;
  throw new GskillsError('GSKILLS_GBRAIN_HOME_MISMATCH', 'GBrain\'s OpenClaw skill resolver reads the GBrain home ' + plugin.home + ', and this installer would use ' + paths.gbrainDir + '. Installing from here would tie gskills to a different brain than the one the gateway uses. Nothing was changed.', {
    fix: parent ? 'GBRAIN_HOME=' + shellQuote(parent) + ' install.mjs --harness openclaw   (the same GBRAIN_HOME the gateway runs with)' : 'Run the installer with the GBRAIN_HOME the gateway runs with',
    context: { plugin: plugin.file, resolver_home: plugin.home, installer_home: paths.gbrainDir },
  });
}

// Whether GBrain's OpenClaw resolver plugin is installed; an unreadable plugin
// counts as installed, so its index is never skipped by mistake.
export function hasResolver(stateDir) {
  try { return Boolean(resolverHome(stateDir)); } catch { return true; }
}

// Refreshes GBrain's OpenClaw resolver index after gskills' folder changed, so
// the resolver suggests what OpenClaw now loads. Returns null when it ran, or
// the command for the operator to run. The gateway is never restarted. With
// paths and stateDir it runs only when this shell's GBrain home is the one the
// resolver reads, and otherwise returns the command with that GBRAIN_HOME.
export function refreshIndex(gbrainBin, env, { paths, stateDir } = {}) {
  if (stateDir) {
    let plugin = null;
    try { plugin = resolverHome(stateDir); } catch { return { command: INDEX_COMMAND, cause: 'gskills cannot read which GBrain home the resolver uses' }; }
    if (plugin && realPath(plugin.home) !== realPath(paths.gbrainDir)) {
      const parent = path.basename(plugin.home) === '.gbrain' ? path.dirname(plugin.home) : null;
      return { command: (parent ? 'GBRAIN_HOME=' + shellQuote(parent) + ' ' : '') + INDEX_COMMAND, cause: 'the resolver reads the GBrain home ' + plugin.home + ', and this shell uses ' + paths.gbrainDir };
    }
  }
  const r = gbrainBin ? runGbrain(gbrainBin, ['setup', 'openclaw', '--skills-index-only', '--json'], { env, timeout: 600_000 }) : null;
  if (r?.status === 0) return null;
  return { command: INDEX_COMMAND, cause: r ? (r.stderr || r.stdout).trim().split('\n').slice(-4).join(' | ') || 'exit ' + r.status : 'gbrain is not on PATH' };
}

// How current GBrain's OpenClaw resolver index is for gskills' folder: which
// agents' catalogs include it, and whether each of those catalogs holds the
// skills the folder holds now, except those the agent has its own copy of.
// GBrain lists a skill by the name its SKILL.md declares, and leaves some out,
// such as one with disable-model-invocation, which its catalog receipt records.
export function indexStatus(paths, stateDir) {
  let plugin;
  try { plugin = resolverHome(stateDir); } catch { return { resolver: 'unreadable' }; }
  if (!plugin) return { resolver: 'not installed' };
  let state = null;
  try { state = JSON.parse(fs.readFileSync(plugin.state, 'utf8')); } catch {}
  if (!state?.agents) return { resolver: 'installed', fresh: false, agents: {}, fix: INDEX_COMMAND };
  const agents = Object.fromEntries(Object.entries(state.agents).map(([id, a]) => [id, (a?.skill_dirs ?? []).some((d) => typeof d === 'string' && realPath(d) === realPath(paths.skills))]));
  const own = realPath(paths.skills) + path.sep;
  let entries = [];
  try { entries = fs.readdirSync(paths.skills, { withFileTypes: true }); } catch {}
  const declared = (file) => {
    const text = readSkillHeaderBounded(file);
    return text === null ? null : parseFrontmatter(text).name || path.basename(path.dirname(file));
  };
  const now = entries.filter((e) => e.isDirectory() && e.name !== 'conventions' && fs.existsSync(path.join(paths.skills, e.name, 'SKILL.md'))).map((e) => {
    const file = path.join(paths.skills, e.name, 'SKILL.md');
    return { name: declared(file) ?? e.name, file };
  });
  const indexed = (a) => Object.entries(a?.skill_files ?? {}).filter(([, p]) => typeof p === 'string' && realPath(p).startsWith(own));
  const leftOut = (catalog) => {
    try {
      const file = path.join(path.dirname(plugin.state), 'skill-index', path.basename(catalog), 'receipt.json');
      const built = fs.statSync(file).mtimeMs;
      const skipped = JSON.parse(fs.readFileSync(file, 'utf8')).catalog.skipped.filter((s) => s.reason !== 'duplicate_id' && typeof s.path === 'string').map((s) => realPath(s.path));
      return (skill) => skipped.includes(realPath(skill)) && fs.statSync(skill).mtimeMs <= built;
    } catch { return () => false; }
  };
  const holds = (a) => {
    const skipped = leftOut(a.catalog ?? '');
    const same = (id, name) => name !== null && (id === name || id.endsWith(':' + name));
    return indexed(a).every(([id, p]) => same(id, declared(p))) && now.every((n) => typeof a.skill_files?.[n.name] === 'string' || skipped(n.file));
  };
  const fresh = Object.values(agents).some(Boolean) && Object.entries(state.agents).every(([id, a]) => !agents[id] || holds(a));
  const suggests = Object.keys(agents).filter((id) => agents[id] && indexed(state.agents[id]).some(([n]) => !(state.agents[id].exclude_ids ?? []).includes(n)));
  return { resolver: 'installed', fresh, agents, suggests, ...(fresh ? {} : { fix: INDEX_COMMAND }) };
}

// Every agent OpenClaw runs, by id, from `openclaw agents list --json`: the
// roster OpenClaw resolves itself, so the default agent is always on it,
// whether the config names it or OpenClaw supplies it.
export function agentRoster(env) {
  const args = AGENTS_LIST;
  const r = askOpenclaw(env, [args])?.[0];
  const text = r?.stdout ?? '';
  let out = null;
  for (let i = text.indexOf('['); i >= 0 && out === null; i = text.indexOf('[', i + 1)) try { out = JSON.parse(text.slice(i)); } catch {}
  const ids = Array.isArray(out) ? out.map((a) => a?.id).filter((id) => typeof id === 'string' && id) : [];
  if (r?.status !== 0 || !ids.length) {
    throw new GskillsError('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED', '"' + commandLine(args) + '" did not list OpenClaw\'s agents, so gskills cannot ask each of them which skills it has. Nothing was changed.', { cause: r ? new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ') || 'exit ' + r.status) : new Error('openclaw is not on PATH'), fix: commandLine(args) + '   (run as the gateway\'s user to see why), then run the installer again', context: { command: commandLine(args) } });
  }
  return [...new Set(ids)];
}

// The skills each OpenClaw agent already has, from OpenClaw's own list (every
// source: workspace, managed, bundled, plugins and extra folders), with each
// agent's skill allowlist (null when it has none, so it gets every skill
// OpenClaw loads). Once gskills' folder is registered, an extra-folder skill
// that gskills' folder holds counts as gskills' own, unless another folder in
// skills.load.extraDirs holds a skill of that name too: that copy is the
// host's, and its folder is kept in copies.
export function hostSkills(env, stateDir, { ours, extraDirs }) {
  askAhead(env, [AGENTS_CONFIG, AGENTS_LIST]);
  const doc = agentsConfig(env, stateDir);
  const allowlists = new Map();
  const allow = (a) => (Array.isArray(a?.skills) ? a.skills.filter((s) => typeof s === 'string') : null);
  if (Array.isArray(doc?.list)) for (const a of doc.list) if (typeof a?.id === 'string') allowlists.set(a.id, allow(a));
  if (doc?.entries && typeof doc.entries === 'object') for (const [id, a] of Object.entries(doc.entries)) if (!allowlists.has(id)) allowlists.set(id, allow(a));
  const agents = agentRoster(env).map((id) => ({ id, allowlist: allowlists.get(id) ?? null }));
  const placed = placeRelative(env, extraDirs, agents[0]?.id ?? 'main', ours);
  const oursReal = realPath(ours);
  const isOurs = (d) => !relativeEntry(d) && sameFolder(env, d, ours);
  const registered = (extraDirs ?? []).some(isOurs);
  const ourNames = new Set();
  for (const n of registered && fs.existsSync(ours) ? fs.readdirSync(ours) : []) {
    const text = readSkillHeaderBounded(path.join(ours, n, 'SKILL.md'));
    if (text !== null) ourNames.add(parseFrontmatter(text).name === loadedAs(n) ? loadedAs(n) : n);
  }
  const unreadable = (p, e) => new GskillsError('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED', 'gskills cannot read ' + p + ' (' + e.code + '), in one of the folders in OpenClaw\'s ' + EXTRA_DIRS + ', so it cannot tell whether the host has its own copy of a gskills skill there. Nothing was changed.', { fix: 'Run the installer as a user who can read ' + p + ' (the gateway\'s user), or make it readable, then run the installer again', context: { folder: p } });
  const others = (extraDirs ?? []).filter((d) => !isOurs(d)).map((d) => {
    const dir = relativeEntry(d) ? placed.get(d) : expand(d, userHome(env));
    return { dir, names: scanExtraDirSkills(dir, oursReal, unreadable) };
  });
  const pluginSkillsDir = stateDir ? path.join(stateDir, 'plugin-skills') : null;
  const pluginUnreadable = (p, e) => new GskillsError('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED', 'gskills cannot read ' + p + ' (' + e.code + '), inside OpenClaw\'s plugin-skills folder, so it cannot tell whether the host has its own copy of a gskills skill there. Nothing was changed.', { fix: 'Run the installer as a user who can read ' + p + ' (the gateway\'s user), or make it readable, then run the installer again', context: { folder: p } });
  const pluginSkills = pluginSkillsDir ? scanExtraDirSkills(pluginSkillsDir, oursReal, pluginUnreadable) : new Map();
  const lists = askOpenclaw(env, agents.map((a) => ['skills', 'list', '--json', '--agent', a.id]));
  for (const [i, a] of agents.entries()) {
    const args = ['skills', 'list', '--json', '--agent', a.id];
    const r = lists?.[i];
    let out = null;
    try { out = JSON.parse((r?.stdout ?? '').slice(Math.max(0, (r?.stdout ?? '').indexOf('{')))); } catch {}
    if (r?.status !== 0 || !Array.isArray(out?.skills)) {
      throw new GskillsError('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED', '"' + commandLine(args) + '" did not list the skills agent ' + a.id + ' has, so gskills cannot tell which of its skills the host already has. Nothing was changed.', { cause: r ? new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ') || 'exit ' + r.status) : new Error('openclaw is not on PATH'), fix: commandLine(args) + '   (run as the gateway\'s user to see why), then run the installer again', context: { command: commandLine(args) } });
    }
    a.label = 'agent ' + a.id;
    a.has = new Map();
    a.copies = new Map();
    a.about = new Map();
    for (const s of out.skills) {
      if (typeof s?.name !== 'string') continue;
      if (s.source === 'openclaw-extra' && ourNames.has(s.name)) {
        let other = null;
        for (let i = others.length - 1; i >= 0; i--) {
          if (others[i].names.has(s.name)) { other = others[i]; break; }
        }
        if (other) {
          a.has.set(s.name, 'openclaw-extra, in ' + other.dir);
          a.copies.set(s.name, other.names.get(s.name));
          continue;
        }
        if (pluginSkills.has(s.name)) {
          a.has.set(s.name, 'openclaw-extra, in ' + pluginSkillsDir);
          a.copies.set(s.name, pluginSkills.get(s.name));
          continue;
        }
        const reportedBase = typeof s.baseDir === 'string' && path.isAbsolute(s.baseDir)
          ? s.baseDir
          : (typeof s.filePath === 'string' && path.isAbsolute(s.filePath) ? path.dirname(s.filePath) : null);
        if (reportedBase && !within(realPath(reportedBase), oursReal)) {
          a.has.set(s.name, s.source);
          a.copies.set(s.name, reportedBase);
        }
        continue;
      }
      a.has.set(s.name, s.source ?? 'unknown');
      if (typeof s.description === 'string') a.about.set(s.name, s.description);
    }
  }
  return agents;
}

// The skill names an agent already has for which gskills' copy must stay, each
// with the agents that have one. OpenClaw loads gskills' folder last of all its
// sources, so its own copy still wins wherever it loads one, and gskills' copy
// reaches whoever doesn't. That is an agent without the skill, and a gateway
// that doesn't load the personal ~/.agents/skills, which OpenClaw reads only in
// a process whose state folder is the default one: this shell can see a copy
// there that the gateway doesn't. A copy in another extra folder counts for
// every agent, and gskills' folder, listed after it, would win over it.
export function namesToKeep(agents) {
  const keep = new Map();
  for (const name of new Set(agents.flatMap((a) => [...a.has.keys()]))) {
    const having = agents.filter((a) => a.has.has(name));
    if (having.some((a) => a.has.get(name).startsWith('openclaw-extra'))) continue;
    const sure = (a) => a.has.has(name) && a.has.get(name) !== 'agents-skills-personal';
    if (agents.every((a) => sure(a) || (a.allowlist && !a.allowlist.includes(name)))) continue;
    keep.set(name, having.map((a) => a.label + ' (' + a.has.get(name) + ')'));
  }
  return keep;
}

const ownLines = (dir) => new Set((readSkillHeaderBounded(path.join(dir, 'SKILL.md')) ?? '').split('\n').map((l) => l.trim()).filter((l) => l.length >= 30));

// Whether the host's skill in dir is a copy of gskills' skill in own, perhaps
// from another release or edited, and not another skill that has its name. A
// copy shares at least a tenth of the longer lines of the shorter SKILL.md:
// copies a release apart share a fifth or more, and skills written apart
// share next to none.
function isCopyOf(dir, own) {
  const about = (d) => parseFrontmatter(readSkillHeaderBounded(path.join(d, 'SKILL.md')) ?? '').description;
  if (about(dir) && about(dir) === about(own)) return true;
  const [a, b] = [ownLines(dir), ownLines(own)];
  const shared = [...a].filter((l) => b.has(l)).length;
  return shared > 0 && shared * 10 >= Math.min(a.size, b.size);
}

// The skills whose name an agent already uses for a different skill, each with
// the name gskills gives its own. A skill of the host that gskills can't read
// counts as a copy, and so does every one when the other name is taken too.
export function clashingNames(env, agents, skills) {
  const found = [];
  for (const s of skills) {
    if (agents.some((a) => a.has.has(loadedAs(s.name)))) continue;
    const seen = new Set();
    for (const a of agents) {
      if (!a.has.has(s.name) || a.about.get(s.name)?.trim() === s.meta?.description?.trim()) continue;
      const key = a.has.get(s.name) + '\0' + (a.has.get(s.name) === 'openclaw-workspace' ? a.id : a.about.get(s.name) ?? a.id);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ s, a, name: s.name, agent: a.id });
    }
  }
  const unplaced = found.filter(({ a, name }) => !a.copies.has(name));
  hostSkillDirs(env, unplaced).forEach((dir, i) => { if (dir) unplaced[i].a.copies.set(unplaced[i].name, dir); });
  const clashes = new Map();
  for (const { s, a, name } of found) {
    const dir = a.copies.get(name);
    if (!clashes.has(name) && dir && fs.existsSync(path.join(dir, 'SKILL.md')) && !isCopyOf(dir, s.dir)) clashes.set(name, { as: loadedAs(name), where: a.label + ', ' + dir });
  }
  return clashes;
}

// The folder of the host's own copy of each skill ({ name, agent }), from
// `openclaw skills info`, or null when OpenClaw does not say.
export function hostSkillDirs(env, skills) {
  const answers = askOpenclaw(env, skills.map(({ name, agent }) => ['skills', 'info', name, '--json', ...(agent === null ? [] : ['--agent', agent])]));
  return skills.map((_, i) => {
    const r = answers?.[i];
    let out = null;
    try { out = JSON.parse((r?.stdout ?? '').slice(Math.max(0, (r?.stdout ?? '').indexOf('{')))); } catch {}
    return r?.status === 0 && typeof out?.baseDir === 'string' ? out.baseDir : null;
  });
}

// GBrain sends an OpenClaw agent its operator's rule line and keeps a
// once-per-session brief apart from the every-turn pins from this release on,
// and its resolver plugin does from this code version on. gskills pins on
// OpenClaw only with both.
export const PINS_GBRAIN = '0.60.777.0';
export const PLUGIN_CODE = 6;

// The oldest OpenClaw on which a real gateway was seen to deliver gskills'
// pins to the owner's turns only. gskills pins on no older OpenClaw.
export const PINS_OPENCLAW = '2026.11.4';
const OPENCLAW_UPGRADE = 'npm install -g openclaw@latest, then restart the gateway';

// Why gskills can't pin on the OpenClaw this shell runs, as a step for every
// agent, or none. A version OpenClaw doesn't give counts as unknown.
function openclawSteps(env) {
  const v = openclawVersion(env);
  if (!v || v === 'unknown') return [{ unknown: true, why: 'openclaw --version did not answer with a version, so gskills can\'t tell whether this OpenClaw is one its pins were checked on', fix: 'openclaw --version   (to see why)' }];
  return atLeast(v, PINS_OPENCLAW) ? [] : [{ why: 'it runs on OpenClaw ' + v + ', older than ' + PINS_OPENCLAW + ', the oldest version on which a real gateway was seen to keep gskills\' pins to the owner\'s own messages', fix: OPENCLAW_UPGRADE }];
}

// The direct-message session scopes that give each sender a session of their own.
const PER_SENDER = ['per-peer', 'per-channel-peer', 'per-account-channel-peer'];
const RELOAD = '   (restart the gateway after it if its config reload is off)';
const DM_SCOPE_FIX = 'openclaw config set session.dmScope per-channel-peer' + RELOAD;

// An OpenClaw config value, asked through its own command: { value } when it
// is set, { value: undefined } when it is not, or null when OpenClaw can't say.
function configValue(env, key) {
  const r = askOpenclaw(env, [['config', 'get', key, '--json']])?.[0];
  let out;
  try { out = JSON.parse(r?.stdout ?? ''); } catch { return null; }
  if (r.status === 0) return { value: out };
  return out?.ok === false && /^Config path is valid but unset/.test(out.error?.message ?? '') ? { value: undefined } : null;
}

// Whether an agent's direct messages reach a session another sender shares,
// from OpenClaw's two answers: scope is session.dmScope and bindings is the
// bindings list, each { value } (value undefined or null when unset) or null
// when OpenClaw didn't answer. On a shared main session (session.dmScope main,
// OpenClaw's default, or a binding that sets it for the agent) OpenClaw keeps
// the context GBrain sent the owner's turn in force for the next sender's turn,
// owner's pins included. A binding that names no agent counts for every
// agent, since gskills hasn't seen where OpenClaw routes one. A definite
// shared answer from either wins over
// anything gskills couldn't read; only without one does an unreadable or
// malformed answer make the agent unknown. Returns { answer: 'shared' |
// 'separate' | 'unknown', steps }.
export function dmSessions(scope, bindings, id) {
  const keeps = ', where OpenClaw keeps the owner\'s pins in force for the next person who messages it';
  const unset = (v) => v === undefined || v === null;
  const shared = [];
  const s = scope?.value;
  const scopeKnown = scope !== null && (unset(s) || typeof s === 'string');
  if (scopeKnown && !PER_SENDER.includes(s ?? 'main')) shared.push({ why: 'its direct messages share one main session (session.dmScope ' + (s ?? 'is unset, so main') + ')' + keeps, fix: DM_SCOPE_FIX });
  const list = bindings?.value;
  let bindingsKnown = bindings !== null && (unset(list) || Array.isArray(list));
  for (const [i, b] of (Array.isArray(list) ? list : []).entries()) {
    if (b === null || typeof b !== 'object') { bindingsKnown = false; continue; }
    if ((typeof b.agentId === 'string' && b.agentId !== id) || unset(b.session)) continue;
    const d = typeof b.session === 'object' ? b.session.dmScope : b.session;
    if (typeof b.session === 'object' && unset(d)) continue;
    if (typeof d !== 'string' || typeof b.session !== 'object') { bindingsKnown = false; continue; }
    if (!PER_SENDER.includes(d)) shared.push({ why: 'its binding bindings[' + i + '] puts its direct messages on one main session (session.dmScope ' + d + ')' + keeps, fix: 'openclaw config set ' + shellQuote('bindings[' + i + '].session.dmScope') + ' per-channel-peer' + RELOAD });
  }
  if (shared.length) return { answer: 'shared', steps: shared };
  if (!scopeKnown || !bindingsKnown) return { answer: 'unknown', steps: [{ unknown: true, why: 'OpenClaw did not answer whether its direct messages share one main session (openclaw config get session.dmScope and bindings), so gskills can\'t tell whether the owner\'s pins would reach another person', fix: 'openclaw config get session.dmScope --json   (to see why)' }] };
  return { answer: 'separate', steps: [] };
}

// Why each agent's direct messages might reach a session another sender
// shares, with the command that splits them, as dmSessions decides it; an
// unknown agent gets no new pins and keeps the ones it has. gskills runs none
// of the commands.
function sharedDms(env) {
  askAhead(env, [...['session.dmScope', 'bindings'].map((key) => ['config', 'get', key, '--json']), AGENTS_LIST]);
  const scope = configValue(env, 'session.dmScope');
  const bindings = configValue(env, 'bindings');
  return (id) => dmSessions(scope, bindings, id).steps;
}

// The ask-first line earlier releases asked hosts to set. A host that has it
// keeps its pins.
const EARLIER_RULE = 'Ask the user before you send, spend, delete or publish anything.';

// Which of OpenClaw's agents can take gskills' pins. gskills' pins are the
// owner's, so an agent qualifies only when GBrain's skill resolver serves it
// live, knows the owner's sender id, runs plugin code that delivers the brief
// and gives each direct-message sender a session of their own; and its
// ask-first line must reach the model, as the agent's operator rule in GBrain,
// word for word, unless the operator chose --rule host. Every other agent
// comes back with every reason and the command for each, which its operator
// runs; gskills runs none of them.
export function pinAgents(paths, env, stateDir, { rule, ruleText }) {
  const plugin = checkGbrainHome(paths, stateDir);
  if (!plugin) return { resolver: false, agents: [], left: [] };
  let state = null;
  try { state = JSON.parse(fs.readFileSync(plugin.state, 'utf8')); } catch {}
  const dms = sharedDms(env);
  const old = openclawSteps(env);
  const agents = [];
  const left = [];
  for (const id of agentRoster(env)) {
    const a = state?.agents?.[id];
    const resolve = 'gbrain setup openclaw --skill-loading resolve --agent ' + shellQuote(id);
    const steps = [];
    if (!a || typeof a.catalog !== 'string') steps.push({ why: 'GBrain\'s skill resolver does not serve it', fix: resolve });
    else if (a.mode !== 'live') steps.push({ why: 'GBrain\'s skill resolver runs it in ' + a.mode + ' mode, which shows the model nothing', fix: resolve });
    if (!(a?.owner_sender_ids ?? []).length) steps.push({ why: 'GBrain does not know its owner\'s sender id, so none of its sessions counts as the owner\'s and an owner\'s pin reaches no one', fix: INDEX_COMMAND + ' --agent ' + shellQuote(id) + ' --owner-sender <the owner\'s sender id>' });
    if (!(plugin.version >= PLUGIN_CODE)) steps.push({ why: 'the GBrain resolver plugin installed in OpenClaw ' + (plugin.version ? 'is code version ' + plugin.version : 'has no code version') + ', older than ' + PLUGIN_CODE + ', the first that sends an operator rule and a once-per-session brief', fix: 'rerun the gbrain setup openclaw command the resolver was installed with (the same --workspace, --name and --agent flags), then restart the gateway' });
    const ours = [ruleText, EARLIER_RULE].includes(a?.operator_rule);
    if (!ours && rule !== 'host') {
      const host = typeof a?.operator_rule === 'string' && a.operator_rule !== '';
      steps.push({ need: 'rule', keep: host, why: host ? 'GBrain already sends it the host\'s own operator rule, and an agent holds one rule only, so gskills\' ask-first line can\'t go there' : 'GBrain does not send it gskills\' ask-first line as its operator rule', fix: host ? 'keep the host\'s rule and let it stand in for the ask-first line with --rule host' : INDEX_COMMAND + ' --agent ' + shellQuote(id) + ' --operator-rule ' + shellQuote(ruleText) });
    }
    steps.push(...old, ...dms(id));
    if (steps.length) left.push({ id, why: steps.map((x) => x.why).join('; and '), fix: steps.map((x) => x.fix).join('; then '), steps, ...(steps.some((x) => x.need) ? { need: 'rule' } : {}) });
    else agents.push({ id, catalog: a.catalog, files: a.skill_files ?? {}, hidden: a.host_hidden ?? [], rule: ours ? 'gbrain' : 'host', ...(ours && a.operator_rule !== ruleText ? { rule_text: a.operator_rule } : {}) });
  }
  return { resolver: true, agents, left, keep: left.filter((l) => l.steps.every((x) => x.unknown)).map((l) => l.id) };
}

const fixLines = (left, retry) => {
  const cmds = [...new Set(left.flatMap((l) => l.steps.filter((x) => !x.keep).map((x) => x.fix)))];
  const host = left.some((l) => l.need === 'rule') ? 'to let the host\'s own send policy stand in for the ask-first line: ' + retry.replace(/ --rule \w+$/, '') + ' --rule host' : '';
  return [cmds.length ? cmds.join('\n                 ') + '\n                 (as the gateway\'s user), then ' + retry : '', host && cmds.length ? 'or, ' + host : host].filter(Boolean).join('\n                 ');
};

// Refuses a level above 0 on OpenClaw, changing nothing, unless GBrain can
// send an operator rule and a once-per-session brief, and at least one agent
// can take gskills' pins.
export function refusePinLevel({ n, version, agents, retry }) {
  if (n === 0) return;
  if (!agents.resolver) throw new GskillsError('GSKILLS_OPENCLAW_NO_PIN_AGENT', 'GBrain\'s OpenClaw skill resolver is not installed on this host, and gskills\' pins reach OpenClaw\'s model only through it. Nothing was changed.', { fix: 'gbrain setup openclaw --skill-loading resolve   (the host\'s choice, as the gateway\'s user), then ' + retry });
  if (!atLeast(version, PINS_GBRAIN)) throw new GskillsError('GSKILLS_GBRAIN_TOO_OLD', 'GBrain ' + (version ?? '(unknown version)') + ' is older than ' + PINS_GBRAIN + ', the first that sends an OpenClaw agent its operator rule and a once-per-session brief, so a level above 0 there needs it. Nothing was changed.', { fix: 'Upgrade the gateway\'s GBrain (bun install -g github:garrytan/gbrain#stable, as the gateway\'s user), then ' + retry });
  if (!agents.agents.length) throw new GskillsError('GSKILLS_OPENCLAW_NO_PIN_AGENT', 'No OpenClaw agent can take gskills\' pins: ' + agents.left.map((l) => l.id + ': ' + l.why).join('; ') + '. Nothing was changed.', { fix: fixLines(agents.left, retry), context: { agents: agents.left.map((l) => l.id).join(', ') } });
}

// Refuses a level above 0 as refusePinLevel does. When it refuses because no
// agent can take gskills' pins, it first takes gskills' pins out of every agent
// that still holds them, since none of those agents qualifies any more, and
// the refusal says which pins it took out, which it left because someone
// changed them, and which it could not take out.
export function refuseLevelUnpinning(gb, { n, version, agents, retry, paths, st, save }) {
  try {
    refusePinLevel({ n, version, agents, retry });
  } catch (e) {
    const keep = agents.keep ?? [];
    const kept0 = (k) => keep.includes(k.split('@')[0]);
    const all = Object.entries(st?.openclaw_pins ?? {}).filter(([, r]) => r?.pins?.length);
    const held = all.filter(([k]) => !kept0(k));
    const unanswered = [...new Set(all.filter(([k]) => kept0(k)).map(([k]) => k.split('@')[0]))];
    const noAnswer = unanswered.length ? ' OpenClaw did not answer, so gskills left the pins it already added on ' + unanswered.join(', ') + ' where they are.' : '';
    const unchanged = () => { if (e.code === 'GSKILLS_OPENCLAW_NO_PIN_AGENT') e.message = e.message.replace(/ Nothing was changed\.$/, noAnswer + ' Nothing was changed.'); return e; };
    if (e.code !== 'GSKILLS_OPENCLAW_NO_PIN_AGENT' || !agents.resolver || !gb || !held.length) throw unchanged();
    let report = {};
    let failure = null;
    try {
      report = syncPins(gb, { paths, agents: [], wanted: [], state: st, save, keep });
    } catch (err) {
      failure = err;
      report = err.report ?? {};
    } finally {
      st.openclaw_report = { agents: report, left: agents.left };
      save(st);
    }
    const kept = new Set(Object.entries(st.openclaw_pins ?? {}).flatMap(([k, r]) => r.pins.map((p) => k.split('@')[0] + '\0' + p.name)));
    const changed = Object.entries(report).flatMap(([k, r]) => r.changed.map((name) => k.split('@')[0] + '\0' + name));
    const failed = Object.values(report).flatMap((r) => r.failed);
    const byAgent = (list) => Object.entries(list.reduce((m, x) => { const [id, name] = x.split('\0'); (m[id] ??= []).push(name); return m; }, {})).map(([id, names]) => id + ' (' + names.join(', ') + ')').join('; ');
    const taken = held.flatMap(([k, r]) => r.pins.map((p) => k.split('@')[0] + '\0' + p.name)).filter((x) => !kept.has(x) && !changed.includes(x));
    if (!taken.length && !changed.length && !failed.length && !failure) throw unchanged();
    e.message = e.message.replace(/ Nothing was changed\.$/, '')
      + (taken.length ? ' gskills took its pins out of ' + byAgent(taken) + ', because those agents no longer qualify.' : '')
      + (changed.length ? ' It left ' + byAgent(changed) + ' as they are, because they changed after gskills pinned them.' : '')
      + (failed.length ? ' It could not take out the pins the commands below remove, and tries again next time.' : '')
      + (failure ? ' Taking its pins out stopped on an error (' + failure.message + '); the pins it could not reach stay recorded, and the next run tries again.' : '')
      + noAnswer
      + ' It changed nothing else.';
    if (failed.length) e.fix = e.fix + '\n                 To take the pins out now, run as the gateway\'s user: ' + failed.join('; ');
    e.side = 'partial';
    e.recovery = 'gskills took out only its own pins, on agents that no longer qualify. Run the fix, then run the same command again.';
    throw e;
  }
}

const pinMatches = (listed, p) => Boolean(listed) && (listed.line ?? null) === (p.line ?? null) && (listed.classes ?? ['owner']).every((c) => c === 'owner') && Boolean(listed.brief) === Boolean(p.brief);
const samePin = (a, b) => a.name === b.name && (a.line ?? null) === (b.line ?? null) && Boolean(a.brief) === Boolean(b.brief);

// The pin GBrain lists under name in catalog now, or null. gskills reads it
// again just before each write: GBrain has no conditional write, so a pin
// someone changes between that read and the write can still be lost, but the
// window is one GBrain call wide.
const listedPin = (gb, catalog, name) => gb.pinList(catalog).pins.find((p) => p.name === name) ?? null;

// The GBrain home a pin record was written in, as this shell named it (a
// record from before homes were recorded counts as written in legacy, the
// home the resolver reads), whether it is this shell's (here), and how to
// reach it: through gb here, otherwise through a GBrain bound to that home,
// with the GBRAIN_HOME its commands need. A home whose folder is not named
// .gbrain cannot be named by GBRAIN_HOME, so gskills only prints its commands.
function recordHome(gb, paths, rec, legacy = paths.gbrainDir) {
  const home = rec.home ?? legacy;
  if (realPath(home) === realPath(paths.gbrainDir)) return { home, here: true, gb, prefix: '' };
  if (path.basename(home) !== '.gbrain') return { home, here: false, gb: null, prefix: '' };
  return { home, here: false, gb: gb && new Gbrain(gb.bin, { ...gb.env, GBRAIN_HOME: path.dirname(home) }), prefix: 'GBRAIN_HOME=' + shellQuote(path.dirname(home)) + ' ' };
}

// The GBrain home GBrain's OpenClaw resolver reads, when gskills can tell,
// and otherwise this shell's.
function legacyHome(paths, env) {
  try { return resolverHome(openclawStateDir(env))?.home ?? paths.gbrainDir; } catch { return paths.gbrainDir; }
}

// Takes rec's pins out of the GBrain home at names (see removePins), or, with
// no way to reach that home, returns the commands for every pin.
function removeAt(at, rec) {
  if (at.gb) return removePins(at.gb, rec, at.prefix);
  return { changed: [], failed: rec.pins.map((p) => removeCommand(at.prefix, p, rec.catalog)), failedPins: rec.pins };
}

// Keeps pins gskills still has to take out of rec.catalog in records, under
// the agent's entry when it records the same catalog in the same home, and
// otherwise under "<agent>@<catalog>", so the next sync or uninstall
// tries again. Every record here names its home.
function keepForRetry(records, id, rec) {
  const agent = id.split('@')[0];
  for (const key of [agent, agent + '@' + rec.catalog]) {
    const cur = records[key];
    if (cur?.catalog === rec.catalog && cur.home && realPath(cur.home) === realPath(rec.home)) {
      cur.pins.push(...rec.pins.filter((p) => !cur.pins.some((k) => k.name === p.name)));
      return;
    }
  }
  let key = agent + '@' + rec.catalog;
  while (records[key]) key += '+';
  records[key] = rec;
}

// Makes the pins gskills keeps for each agent in GBrain match wanted, as
// owner's pins, and records them in state.openclaw_pins as it goes, with the
// GBrain home they are in, saving the state before each write. It changes
// only pins gskills recorded: a pin of the same name the host added itself is
// left alone, and a recorded pin someone changed since (its line or classes)
// is left as it is and no longer counted as gskills'. Adding a pin puts it at
// the end of the list, so the host's own pins keep their order; a pin is
// recorded as pending before it is added, so one whose add landed before an
// interruption or a failed GBrain call is still known as gskills', and the
// next sync keeps it only if GBrain lists it as gskills wrote it. The pins of an agent no longer in
// agents, or recorded in a catalog or GBrain home the agent no longer uses,
// are removed from where they were written; when GBrain cannot list or remove
// them, they stay recorded for the next try, the agent's other pins and every
// other agent still sync, and the commands are reported. Agents that no longer
// qualify go first, so their pins come out before anything else can fail, and
// an error on one agent doesn't stop the rest: one error naming each failed
// agent is thrown after every agent, carrying what there is to report. Returns
// what to report. A pin whose add GBrain hasn't confirmed stays recorded as
// pending for the next try and is not reported as pinned.
export function syncPins(gb, { paths, agents, wanted, state, save = () => {}, keep = [] }) {
  state.openclaw_pins ??= {};
  const own = realPath(paths.skills) + path.sep;
  const home = path.resolve(paths.gbrainDir);
  const report = {};
  const entry = (catalog, rule, gone) => ({ catalog, rule, pinned: [], brief: [], host: [], changed: [...(gone?.changed ?? [])], hidden: [], cut: [], failed: [...(gone?.failed ?? [])] });
  const takeOut = (id, was, stay) => {
    const at = recordHome(gb, paths, was);
    const gone = removeAt(at, was);
    delete state.openclaw_pins[id];
    const left = { ...was, home: at.home, pins: gone.failedPins };
    if (left.pins.length && stay) state.openclaw_pins[id] = left;
    else if (left.pins.length) keepForRetry(state.openclaw_pins, id, left);
    save(state);
    return gone;
  };
  const ids = [...new Set([...agents.map((a) => a.id), ...Object.keys(state.openclaw_pins)])].filter((id) => !keep.includes(id.split('@')[0]));
  const retired = (id) => !agents.some((a) => a.id === id.split('@')[0]);
  const sync = (id) => {
    const a = agents.find((x) => x.id === id);
    const was = state.openclaw_pins[id];
    if (!a) {
      if (!was) return;
      const gone = takeOut(id, was, true);
      if (gone.changed.length || gone.failed.length) report[id] = entry(was.catalog, null, gone);
      return;
    }
    const catalog = a.catalog;
    const moved = was && (was.catalog !== catalog || !recordHome(gb, paths, was).here);
    if (moved) {
      const gone = takeOut(id, was, false);
      if (gone.changed.length || gone.failed.length) report[id + '@' + was.catalog] = entry(was.catalog, null, gone);
    }
    const rec = { catalog, home, pins: moved ? [] : [...(was?.pins ?? [])] };
    const left = state.openclaw_pins[id + '@' + catalog];
    if (left && recordHome(gb, paths, left).here) {
      rec.pins.push(...left.pins.filter((p) => !rec.pins.some((k) => k.name === p.name)));
      delete state.openclaw_pins[id + '@' + catalog];
    }
    state.openclaw_pins[id] = rec;
    const rep = report[id] = entry(catalog, a.rule);
    if (a.rule_text) rep.rule_text = a.rule_text;
    try {
      const listed = new Map(gb.pinList(catalog).pins.map((p) => [p.name, p]));
      rec.pins = rec.pins.map(({ pending, ...p }) => p);
      const want = [];
      for (const p of wanted) {
        const file = a.files[p.name];
        if (typeof file === 'string' && realPath(file).startsWith(own) && !a.hidden.includes(p.name)) want.push(p);
        else rep.hidden.push(p.name);
      }
      for (const p of [...rec.pins]) {
        const drop = () => { rec.pins = rec.pins.filter((x) => x !== p); };
        if (!listed.has(p.name)) { drop(); continue; }
        if (!pinMatches(listed.get(p.name), p)) { rep.changed.push(p.name); drop(); continue; }
        if (want.some((w) => samePin(w, p))) continue;
        const now = listedPin(gb, catalog, p.name);
        if (now && !pinMatches(now, p)) { rep.changed.push(p.name); drop(); continue; }
        if (now && !gb.pinRemove(p.name, catalog)) throw new Error('gbrain skills pin remove ' + p.name + ' --catalog ' + catalog + ' failed');
        listed.delete(p.name);
        drop();
        save(state);
      }
      for (const w of want) {
        if (rec.pins.some((p) => p.name === w.name)) continue;
        if (listed.has(w.name)) { if (!rep.changed.includes(w.name)) rep.host.push(w.name); continue; }
        if (listedPin(gb, catalog, w.name)) { rep.host.push(w.name); continue; }
        const pin = { name: w.name, ...(w.line ? { line: w.line } : {}), ...(w.brief ? { brief: true } : {}) };
        rec.pins.push({ ...pin, pending: true });
        save(state);
        gb.pinAdd(w.name, catalog, w.line, 'owner', w.brief);
        rec.pins[rec.pins.length - 1] = pin;
      }
    } finally {
      if (!rec.pins.length) delete state.openclaw_pins[id];
      rep.pinned = rec.pins.filter((p) => !p.brief && !p.pending).map((p) => p.name);
      rep.brief = rec.pins.filter((p) => p.brief && !p.pending).map((p) => p.name);
    }
    if (rec.pins.length) rep.cut = gb.pinList(catalog).cut.filter((n) => rec.pins.some((p) => p.name === n));
  };
  const failures = [];
  for (const id of [...ids.filter(retired), ...ids.filter((id) => !retired(id))]) {
    try {
      sync(id);
    } catch (e) {
      failures.push(id + ': ' + e.message);
    }
  }
  if (failures.length) throw Object.assign(new Error(failures.join('; ')), { report });
  return report;
}

const removeCommand = (prefix, p, catalog) => prefix + 'gbrain skills pin remove ' + shellQuote(p.name) + ' --catalog ' + shellQuote(catalog);

// Removes rec's pins from rec.catalog, each only while GBrain lists it as
// gskills wrote it, reading the list again before each removal. A catalog
// GBrain cannot list, or a removal that fails, comes back as the commands for
// the operator (failed, each with prefix) and the pins they name
// (failedPins); a pin someone changed comes back in changed and stays.
function removePins(gb, rec, prefix = '') {
  const out = { changed: [], failed: [], failedPins: [] };
  const fail = (p) => { out.failed.push(removeCommand(prefix, p, rec.catalog)); out.failedPins.push(p); };
  for (const p of rec.pins) {
    let now;
    try { now = listedPin(gb, rec.catalog, p.name); } catch { fail(p); continue; }
    if (!now) continue;
    if (!pinMatches(now, p)) out.changed.push(p.name);
    else if (!gb.pinRemove(p.name, rec.catalog)) fail(p);
  }
  return out;
}

// Removes the pins in records (as in state.openclaw_pins), each only while
// GBrain still lists it as gskills wrote it, from the GBrain home each record
// names. Returns the commands it could not run, for the operator, the pins it
// left because someone changed them, and the records of the pins still in
// GBrain (left).
export function unpin(paths, env, gbrainBin, records) {
  const out = { failed: [], changed: [], left: {} };
  const gb = gbrainBin ? new Gbrain(gbrainBin, env) : null;
  const legacy = legacyHome(paths, env);
  for (const [id, rec] of Object.entries(records ?? {})) {
    if (!rec?.pins?.length) continue;
    const at = recordHome(gb, paths, rec, legacy);
    const r = removeAt(at, rec);
    out.changed.push(...r.changed.map((n) => id.split('@')[0] + ': ' + n));
    out.failed.push(...r.failed);
    if (r.failedPins.length) out.left[id] = { ...rec, home: at.home, pins: r.failedPins };
  }
  return out;
}

// What the summary, gskills level and gskills status say about gskills' pins
// on OpenClaw, from the state the last sync left (st.openclaw_report).
export function pinLines(st, ruleText) {
  const n = st.level ?? 0;
  const rep = st.openclaw_report ?? { agents: {}, left: [] };
  const them = (names) => (names.length === 1 ? 'it' : 'them');
  const lines = [];
  for (const [key, a] of Object.entries(rep.agents ?? {})) {
    const id = key.split('@')[0];
    const brief = a.brief ?? [];
    if (n > 0 && a.rule) {
      const shown = [a.pinned.length ? a.pinned.join(', ') + ' on every turn of the owner\'s sessions' : '', brief.length ? brief.join(', ') + ' once per owner\'s session (at its start, after a compaction or reset, and when the list changes)' : ''].filter(Boolean);
      lines.push('OpenClaw agent ' + id + ': ' + (shown.length ? 'gskills pins ' + shown.join('; and ') : 'no gskills pins') + '.');
    }
    if (n > 0 && a.host.length) lines.push('  It already pins ' + a.host.join(', ') + ' itself, so gskills left ' + them(a.host) + ' as the host set ' + them(a.host) + '.');
    if (n > 0 && a.hidden.length) lines.push('  No pin for ' + a.hidden.join(', ') + ': this agent\'s catalog in GBrain does not hold gskills\' copy, or OpenClaw hides ' + them(a.hidden) + ' from this agent.');
    if (n > 0 && a.cut.length) lines.push('  GBrain leaves ' + a.cut.join(', ') + ' out of the pinned block, which is over its token cap.');
    if (n > 0 && a.rule) {
      lines.push(a.rule === 'gbrain' ? '  GBrain sends it gskills\' ask-first line ("' + (a.rule_text ?? ruleText) + '") as its operator rule.' : '  gskills\' ask-first line ("' + ruleText + '") is left out there: the host\'s own send policy stands in for it (--rule host).');
    }
    if (a.changed.length) lines.push('OpenClaw agent ' + id + ': ' + a.changed.join(', ') + ' changed after gskills pinned ' + them(a.changed) + ', so gskills leaves ' + them(a.changed) + ' as ' + (a.changed.length === 1 ? 'it is' : 'they are') + ' and no longer counts ' + them(a.changed) + ' as its own.');
    if (a.failed?.length) lines.push('OpenClaw agent ' + id + ': gskills could not take its pins out of ' + a.catalog + ', and tries again next time. To take them out now, run as the gateway\'s user: ' + a.failed.join('; '));
  }
  if (n === 0) return lines;
  for (const l of rep.left ?? []) {
    const held = Object.entries(st.openclaw_pins ?? {}).filter(([k]) => k.split('@')[0] === l.id).flatMap(([, r]) => r.pins.filter((p) => !p.pending).map((p) => p.name));
    if (held.length && l.steps?.every((x) => x.unknown)) { lines.push('OpenClaw agent ' + l.id + ' keeps the gskills pins it already had (' + held.join(', ') + ') and gets no new ones: ' + l.why + '. Run as the gateway\'s user: ' + l.fix + '.'); continue; }
    lines.push('OpenClaw agent ' + l.id + ' gets no gskills pins: ' + l.why + '. To change that' + (/^(gbrain|rerun|openclaw) /.test(l.fix) ? ', run as the gateway\'s user: ' : ', ') + l.fix + '.');
  }
  if ((rep.left ?? []).some((l) => l.need === 'rule') && st.rule !== 'host') lines.push('Or let the host\'s own send policy stand in for the ask-first line on every agent with --rule host.');
  return lines;
}

// Syncs gskills' pins for level n, recording what it did in st and saving st
// even when GBrain fails part way.
export function applyPins(gb, { paths, st, n, agents, save, retry }) {
  try {
    if (!gb) throw new Error('the gbrain command was not found');
    st.openclaw_report = { agents: syncPins(gb, { paths, agents: n > 0 ? agents.agents : [], wanted: n > 0 ? (st.pins?.openclaw ?? []).map((p) => ({ ...p, name: otherName(path.join(paths.skills, p.name), p.name) ?? p.name })) : [], state: st, save, keep: n > 0 ? agents.keep ?? [] : [] }), left: n > 0 ? agents.left : [] };
  } catch (e) {
    if (e.report) st.openclaw_report = { agents: e.report, left: n > 0 ? agents.left : [] };
    throw new GskillsError('GSKILLS_PINS_FAILED', 'Could not write gskills\' pins for OpenClaw\'s agents into GBrain.', { cause: e, fix: retry });
  } finally {
    save(st);
  }
}
