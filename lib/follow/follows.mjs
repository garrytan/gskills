import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, hashTree, readJson, sha256, treeDigest, writeJson } from '../install/util.mjs';

// Where following keeps its state. Every followed source is one record in
// records.json; the marketplace Claude Code loads followed sources from and
// the folder Codex reads them from are built from those records alone.
export const MARKET = 'gskills-follows';
export const CODEX_DIRS = 'skills.resolver.per_harness.codex.dirs';
export const HERMES_DIRS = 'skills.resolver.per_harness.hermes.dirs';
export const JOURNAL_DAYS = 30;

// Whether the holder of a lock file is gone: its process has exited, or the
// file has stayed empty longer than its creator takes to write its pid. A
// file read while empty is one being taken right now, so it counts as held.
export function lockStale(file) {
  let pid;
  try { pid = Number(fs.readFileSync(file, 'utf8').trim()); } catch { return false; }
  if (!(pid > 0)) return Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 10_000;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code !== 'EPERM'; }
}

export function followPaths(env = process.env) {
  const p = gskillsPaths(env);
  const root = path.join(p.gskills, 'follow');
  const followed = path.join(p.gskills, 'followed');
  return {
    ...p, followRoot: root, records: path.join(root, 'records.json'), reviews: path.join(root, 'reviews'), journals: path.join(root, 'journal'),
    lock: path.join(root, 'follow.lock'), market: path.join(root, 'claude-marketplace'), replaced: path.join(root, 'replaced'),
    followed, codexSkills: path.join(followed, 'skills'), hermesFollowed: path.join(p.gskills, 'hermes-followed'), hermesSkills: path.join(p.gskills, 'hermes-followed', 'skills'),
    edits: path.join(root, 'edits.json'), updates: path.join(root, 'updates.json'), daily: path.join(root, 'daily.json'),
    autoOff: path.join(root, 'auto.off'), notices: path.join(root, 'notices.json'), fetchLog: path.join(root, 'logs', 'fetch.log'),
  };
}

// Lines for the next session start, in a file of their own so no lock is
// needed; takeNotices reads and removes it.
export function writePendingNotices(fp, lines) {
  fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
  const file = path.join(fp.followRoot, 'notices.pending.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.json');
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({ notices: lines }, null, 2) + '\n', null, 'utf8');
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

export const stable = (v) => (Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v ?? null));
export const isDir = (p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
export const folderDigest = (p) => (isDir(p) ? treeDigest(hashTree(p, { markLinks: true })) : null);

// A key of GBrain's configuration, written nested or as one dotted key.
export function configValue(doc, key) {
  if (doc && typeof doc === 'object' && Object.hasOwn(doc, key)) return doc[key];
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined), doc);
}
export const gbrainDoc = (paths) => {
  const state = readJson(paths.state, {});
  const file = state.resolver_state_root ? path.join(state.resolver_state_root, 'config.json') : paths.gbrainConfig;
  try { return readJson(file, {}); } catch { return {}; }
};

const FOLLOW_STANDALONE_DIR_KEYS = Object.freeze({
  codex: 'codexSkills',
  hermes: 'hermesSkills',
});

export function standaloneDirs(paths, env, harness = 'codex') {
  const fp = followPaths(env);
  if (harness === 'claude-code') {
    const now = destination(fp, env);
    const extra = [];
    for (const r of Object.values(readRecords(fp).sources)) {
      if (!Array.isArray(r.harnesses) || !r.harnesses.includes('claude-code') || heldOut(r, now)) continue;
      if (typeof r.plugin === 'string' && r.plugin) {
        const pluginSkillsDir = path.join(fp.market, 'plugins', r.plugin, 'skills');
        if (isDir(pluginSkillsDir) && !extra.includes(pluginSkillsDir)) extra.push(pluginSkillsDir);
      }
    }
    return [paths.skills, ...extra];
  }
  const dirKey = Object.hasOwn(FOLLOW_STANDALONE_DIR_KEYS, harness) ? FOLLOW_STANDALONE_DIR_KEYS[harness] : null;
  if (!dirKey) return [paths.skills];
  const dir = fp[dirKey];
  const now = destination(fp, env);
  const want = Object.values(readRecords(fp).sources).some((r) => r.harnesses.includes(harness) && !heldOut(r, now));
  return [paths.skills, ...(want && isDir(dir) ? [dir] : [])];
}

const ROUTER_DEFAULT_MODELS = ['anthropic:claude-haiku-5-5', 'openai:gpt-6-luna', 'google:gemini-3.5-flash-lite'];
const ROUTER_KEY = {
  anthropic: ['anthropic_api_key', 'ANTHROPIC_API_KEY'],
  openai: ['openai_api_key', 'OPENAI_API_KEY'],
  google: ['google_api_key', 'GOOGLE_GENERATIVE_AI_API_KEY'],
};
const ROUTER_BASE_URL_ENV = {
  anthropic: 'ANTHROPIC_BASE_URL',
  openai: 'OPENAI_BASE_URL',
  google: 'GOOGLE_GENERATIVE_AI_BASE_URL',
};
const EMBED_BASE_URL_ENV = {
  openai: 'OPENAI_BASE_URL',
  google: 'GOOGLE_GENERATIVE_AI_BASE_URL',
};

function scrubUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    const hasRedacted = Boolean(u.username || u.password || u.search || u.hash);
    const pathname = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    const clean = u.origin + pathname;
    return hasRedacted ? clean + ' (redacted#' + sha256(trimmed).slice(0, 8) + ')' : clean;
  } catch {
    return 'invalid-url#' + sha256(trimmed).slice(0, 8);
  }
}

// Where a followed skill's text goes once loaded, read from the active
// resolver configuration now: names and descriptions to the skill router,
// bodies to the embedder. gskills never changes these settings.
export function destination(paths, env = process.env, doc = gbrainDoc(paths)) {
  const r = (k) => configValue(doc, 'skills.resolver.' + k);
  const routerOn = [true, 'on', 'true', 1].includes(r('router'));
  const rawUrls = configValue(doc, 'provider_base_urls');
  const urls = rawUrls && typeof rawUrls === 'object' ? rawUrls : {};
  const hasRouterKey = (p) => {
    if (p === 'compat') {
      const ke = r('router_api_key_env');
      return ke ? Boolean(env[ke]) : true;
    }
    const pair = ROUTER_KEY[p];
    if (!pair) return false;
    const [cfgKey, envKey] = pair;
    return Boolean(env[envKey] || (p === 'google' && env.GEMINI_API_KEY) || configValue(doc, cfgKey));
  };
  const rawRouter = r('router_model');
  const configuredRouter = typeof rawRouter === 'string' && rawRouter.trim() ? rawRouter.trim() : null;
  const resolvedRouter = configuredRouter ?? (routerOn ? ROUTER_DEFAULT_MODELS.find((m) => hasRouterKey(m.split(':')[0])) ?? null : null);
  const routerBase = (model) => {
    const prefix = typeof model === 'string' && model.includes(':') ? model.slice(0, model.indexOf(':')).toLowerCase() : null;
    if (prefix === 'compat') return scrubUrl(r('router_base_url'));
    const envName = prefix ? ROUTER_BASE_URL_ENV[prefix] : null;
    return envName ? scrubUrl(env[envName]) : null;
  };
  const rawEmbed = configValue(doc, 'embedding_model');
  const embed = typeof rawEmbed === 'string' ? rawEmbed.trim() : '';
  const embedOn = Boolean(embed) && configValue(doc, 'embedding_disabled') !== true;
  const embedBase = (model) => {
    const colon = model.indexOf(':');
    const slash = model.indexOf('/');
    const sep = colon > 0 && (slash < 0 || colon < slash) ? colon : slash > 0 ? slash : -1;
    const prefix = sep > 0 ? model.slice(0, sep).toLowerCase() : null;
    if (prefix) {
      const envName = EMBED_BASE_URL_ENV[prefix];
      const fromEnv = envName ? scrubUrl(env[envName]) : null;
      return fromEnv ?? (typeof urls[prefix] === 'string' ? scrubUrl(urls[prefix]) : null);
    }
    return scrubUrl(env.OPENAI_BASE_URL) ?? (typeof urls.openai === 'string' ? scrubUrl(urls.openai) : null);
  };
  return {
    router: routerOn ? { model: resolvedRouter, base_url: routerBase(resolvedRouter), sends: 'name and description' } : null,
    embedding: embedOn ? { model: embed, base_url: embedBase(embed), sends: 'name, description and body' } : null,
  };
}
// A private or machine-local source whose text would now go somewhere it
// wasn't approved to go is held out of Codex until a new yes.
export const heldOut = (r, now) => Boolean((r.auth || r.machine_local) && stable(r.destination) !== stable(now));

export function followRoutingAllowed(env, harness) {
  const paths = followPaths(env);
  const records = Object.values(readRecords(paths).sources);
  if (!records.some((r) => (r.auth || r.machine_local) && r.harnesses.includes(harness))) return true;
  const now = destination(paths, env);
  return !records.some((r) => r.harnesses.includes(harness) && heldOut(r, now));
}

// At the start of a Codex session, before GBrain indexes anything: each
// Codex copy of a private or machine-local source whose text would now go
// somewhere it wasn't approved to go comes out of the followed folder. An
// edited copy stays where it is and is returned, so the session can say so.
// It reads two files and stops when no such source is followed; it runs no
// command, leaves a running follow change alone and never throws.
export function holdOutCodexStatus(env = process.env) {
  try {
    const fp = followPaths(env);
    const recLst = fs.lstatSync(fp.records, { throwIfNoEntry: false });
    if (recLst) {
      const recSt = fs.statSync(fp.records, { throwIfNoEntry: false });
      if (!recSt?.isFile() || readJson(fp.records, null) === null) return { checked: false, held: [], destination: null };
    }
    const records = readRecords(fp);
    const held = Object.entries(records.sources).filter(([, r]) => r.harnesses?.includes('codex') && (r.auth || r.machine_local));
    if (!held.length) return { checked: true, held: [], destination: null };
    if (lockHeld(fp)) return { checked: false, held: [], destination: null };
    const now = destination(fp, env);
    const kept = [];
    for (const [key, r] of held) {
      if (!heldOut(r, now)) continue;
      for (const s of r.skills) {
        const dir = path.join(fp.codexSkills, s.name);
        const d = folderDigest(dir);
        if (!d) continue;
        if (d === records.built?.[key]?.codex?.[s.name]) fs.rmSync(dir, { recursive: true, force: true });
        else kept.push(dir);
      }
    }
    return { checked: true, held: kept, destination: stable(now) };
  } catch { return { checked: false, held: [], destination: null }; }
}
export function holdOutCodex(env = process.env) {
  return holdOutCodexStatus(env).held;
}
const lockHeld = (fp) => {
  let pid = 0;
  try { pid = Number(fs.readFileSync(fp.lock, 'utf8').trim()); } catch { return false; }
  try { process.kill(pid, 0); return pid > 0; } catch (e) { return e.code === 'EPERM'; }
};

export const emptyRecords = () => ({ schema: 1, sources: {}, codex_dir_added: false, hermes_dir_added: false });
export function readRecords(fp) {
  const doc = readJson(fp.records, emptyRecords());
  return { ...emptyRecords(), ...doc, sources: doc.sources ?? {} };
}
export function writeRecords(fp, doc) {
  fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
  writeJson(fp.records, doc, 0o600);
}

// The release skills followed sources replace in Codex, by name, with the
// source that replaces each.
export function replacedNames(fp) {
  const out = new Map();
  for (const r of Object.values(readRecords(fp).sources)) for (const name of r.replace ?? []) out.set(name, r.identity);
  return out;
}

// Whether the release copy of a gskills skill is there and unedited.
export const releaseCopy = (paths, state, name) => {
  const dir = path.join(paths.skills, name);
  const rec = state?.skills?.[name];
  return Boolean(rec && fs.existsSync(path.join(dir, 'SKILL.md')) && treeDigest(hashTree(dir, { markLinks: true })) === rec.digest);
};

// Before an install or upgrade: every release copy a followed source set
// aside goes back, so the installer sees the folder it built.
export function restoreReplaced(paths, env) {
  const fp = followPaths(env);
  for (const name of (() => { try { return fs.readdirSync(fp.replaced); } catch { return []; } })()) {
    const aside = path.join(fp.replaced, name);
    const dest = path.join(paths.skills, name);
    if (!fs.existsSync(dest)) { fs.mkdirSync(paths.skills, { recursive: true }); fs.renameSync(aside, dest); }
  }
}

// After an install, upgrade, gskills add or remove, and after every follow
// change: each replacement is worked out again against the release selection.
// A release copy that is still selected and unedited is set aside again; one
// the release no longer selects, or that is edited, is not touched, and the
// override lapses. Returns the state with follow_overrides written.
export function reapplyReplaced(paths, env, state) {
  const fp = followPaths(env);
  const overrides = {};
  const wanted = replacedNames(fp);
  for (const name of (() => { try { return fs.readdirSync(fp.replaced); } catch { return []; } })()) {
    const dest = path.join(paths.skills, name);
    if (wanted.has(name)) continue;
    if (fs.existsSync(dest)) { fs.rmSync(path.join(fp.replaced, name), { recursive: true, force: true }); continue; }
    fs.mkdirSync(paths.skills, { recursive: true });
    fs.renameSync(path.join(fp.replaced, name), dest);
  }
  for (const [name, identity] of wanted) {
    const dest = path.join(paths.skills, name);
    const aside = path.join(fp.replaced, name);
    if (fs.existsSync(dest)) {
      if (!releaseCopy(paths, state, name)) continue;
      fs.rmSync(aside, { recursive: true, force: true });
      fs.mkdirSync(fp.replaced, { recursive: true });
      fs.renameSync(dest, aside);
    } else if (!fs.existsSync(aside) || !state?.skills?.[name]) continue;
    overrides[name] = { source: identity };
  }
  const next = { ...state, follow_overrides: overrides };
  if (!Object.keys(overrides).length) delete next.follow_overrides;
  if (JSON.stringify(next.follow_overrides ?? null) !== JSON.stringify(state?.follow_overrides ?? null)) writeJson(paths.state, next, 0o600);
  return next;
}
