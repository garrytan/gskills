import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildSkillIndex, catalogStatus, gskillsStateRoot } from '../core/resolver.js';
import { standaloneDirs } from '../follow/follows.mjs';
import { catalogFor, resolverSourceFor } from './harnesses.mjs';
import { gskillsPaths, readJson, sha256, writeJson } from './util.mjs';

export const SESSION_BUDGET = 8000;
export const LOCAL_RESOLVER_FILES = ['config.json', 'skill-activated.json', 'skill-surfaced.json',
  'skill-index/claude-code-plugins', 'skill-index/codex-user', 'skill-index/hermes-user', 'skill-index/logs', 'skill-index/sessions',
  'skill-index/router-spend.json', 'skill-index/router-reservations.json'];

export function linkedEnvironment(env, linking = false) {
  let state;
  try { state = readJson(gskillsPaths(env).state, null); } catch { return env; }
  if (state?.install_profile !== 'gbrain' || state.harnesses?.openclaw || !state.resolver_state_root) return env;
  if (linking && env.GBRAIN_HOME?.trim()) return env;
  return { ...env, GBRAIN_HOME: path.dirname(state.resolver_state_root) };
}

export function resolverRuntime(paths, state, env = process.env, harness = null) {
  const useLocalHermes = harness === 'hermes' && state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback';
  const root = useLocalHermes ? gskillsStateRoot(env, paths.home) : (state.resolver_state_root ?? (state.install_profile === 'standalone' ? gskillsStateRoot(env, paths.home) : paths.gbrainDir));
  const hermesRec = state.harnesses?.hermes;
  const hermesHome = hermesRec?.home ?? paths.hermes;
  const hermesActivationObservable = hermesRec ? (hermesRec.gbrain_coexistence !== 'gbrain-split' && !hermesRec.hooks_disabled) : undefined;
  const hermesPathRouted = Boolean(hermesRec?.resolver_only);
  return {
    hostId: 'gskills', hostVersion: state.gskills_version ?? '0.0.0',
    rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'],
    ...(hermesActivationObservable !== undefined ? { hermesActivationObservable } : {}),
    ...(hermesPathRouted ? { hermesPathRouted: true } : {}),
    paths: {
      stateRoot: root, configFile: path.join(root, 'config.json'),
      claudeUserSettings: paths.claudeSettings, claudeManagedSettings: [paths.claudeManagedSettings],
      claudeUserSkillsDir: path.join(paths.claude, 'skills'),
      codexHooksFile: paths.codexHooks, codexConfigFile: paths.codexConfig,
      codexManagedHooks: [process.platform === 'darwin' ? '/Library/Application Support/Codex/hooks.json' : '/etc/codex/hooks.json'],
      ...(hermesHome ? {
        hermesConfigFile: hermesRec?.config_file ?? path.join(hermesHome, 'config.yaml'),
        hermesAllowlistFile: hermesRec?.allowlist_file ?? path.join(hermesHome, 'shell-hooks-allowlist.json'),
        hermesSkillsDir: path.join(hermesHome, 'skills'),
      } : {}),
    },
  };
}

export function configureStandalone(runtime, state, plan) {
  const file = runtime.paths.configFile;
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) !== state.standalone_config_digest) state.keep_resolver_config = true;
  const doc = readJson(file, {});
  const r = ((doc.skills ??= {}).resolver ??= {});
  r.enabled = true;
  r.harnesses = Object.keys(state.harnesses);
  r.session_token_budget ??= SESSION_BUDGET;
  r.pins ??= {};
  for (const [h, pins] of Object.entries(plan.pins)) {
    const catalog = state.harnesses[h]?.catalog ?? catalogFor(h);
    if (!catalog) continue;
    const managed = new Set([...(state.pins?.[h] ?? []), ...pins].map((p) => p.id));
    const others = (r.pins[catalog] ?? []).filter((p) => !managed.has(p.name));
    r.pins[catalog] = [...others, ...pins.map(({ id: name, line }) => ({ name, line }))];
  }
  writeJson(file, doc, 0o600);
  state.standalone_config_digest = sha256(fs.readFileSync(file));
}

export async function indexStandalone(paths, state, harness, dirs, env) {
  const opts = { runtime: resolverRuntime(paths, state, env), env };
  const catalog = state.harnesses[harness]?.catalog ?? catalogFor(harness);
  const src = resolverSourceFor(harness, paths, dirs);
  if (!catalog || !src) throw new Error('Harness ' + harness + ' does not support a standalone resolver catalog.');
  await buildSkillIndex({ catalog, harness, ...src }, opts);
  const status = await catalogStatus(catalog, opts);
  if (!status.fresh || !status.index_verified) throw new Error('The local ' + catalog + ' index is not current.');
  return status;
}

const IN_FLIGHT_LOCK_GRACE_MS = 5_000;

function lockPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (ke) { return ke?.code === 'EPERM'; }
}

function parseLockPid(raw) {
  const first = String(raw ?? '').trim().split('\n')[0]?.trim() ?? '';
  if (!/^\d+$/.test(first)) return NaN;
  return Number(first);
}

export function tryNonBlockingLock(paths) {
  const file = path.join(paths.gskills, 'install.lock');
  try { fs.mkdirSync(paths.gskills, { recursive: true }); } catch {}
  const body = String(process.pid) + '\n' + randomBytes(12).toString('hex') + '\n';
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
      let ownedIno = null;
      let ownedDev = null;
      try {
        const st = fs.lstatSync(file);
        ownedIno = st.ino;
        ownedDev = st.dev;
      } catch {}
      return () => {
        try {
          const curSt = fs.lstatSync(file);
          if (curSt.isSymbolicLink() || !curSt.isFile()) return;
          if (ownedIno !== null && (curSt.ino !== ownedIno || curSt.dev !== ownedDev)) return;
          if (fs.readFileSync(file, 'utf8') === body) fs.rmSync(file, { force: true });
        } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
    }
    let origSt = null;
    let seen = null;
    try {
      origSt = fs.lstatSync(file);
      if (origSt.isSymbolicLink() || !origSt.isFile()) return null;
      seen = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      return null;
    }
    if (!seen.trim() && Date.now() - origSt.mtimeMs < IN_FLIGHT_LOCK_GRACE_MS) {
      return null;
    }
    const pid = parseLockPid(seen);
    if (lockPidAlive(pid)) return null;
    // Serialize stale-lock reaping per (dev, ino, contents) so two concurrent
    // reapers cannot race and unlink a newly acquired live lock.
    const reapKey = sha256(String(origSt.dev) + ':' + String(origSt.ino) + ':' + seen).slice(0, 16);
    const reapFile = file + '.reap-' + reapKey;
    const reapBody = String(process.pid) + '\n';
    try {
      fs.writeFileSync(reapFile, reapBody, { flag: 'wx', mode: 0o600 });
    } catch (re) {
      if (re.code !== 'EEXIST') return null;
      try {
        const rSt = fs.lstatSync(reapFile);
        const rPid = parseLockPid(fs.readFileSync(reapFile, 'utf8'));
        if (!lockPidAlive(rPid) && Date.now() - rSt.mtimeMs >= IN_FLIGHT_LOCK_GRACE_MS) {
          fs.rmSync(reapFile, { force: true });
          continue;
        }
      } catch {}
      return null;
    }
    try {
      const curSt = fs.lstatSync(file);
      if (
        !curSt.isSymbolicLink() &&
        curSt.isFile() &&
        curSt.dev === origSt.dev &&
        curSt.ino === origSt.ino &&
        fs.readFileSync(file, 'utf8') === seen &&
        !lockPidAlive(parseLockPid(seen))
      ) {
        fs.rmSync(file, { force: true });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') return null;
    } finally {
      try {
        if (fs.readFileSync(reapFile, 'utf8') === reapBody) fs.rmSync(reapFile, { force: true });
      } catch {}
    }
  }
  return null;
}

export async function reindexStandaloneCatalogs(paths, env = process.env, { lock = true } = {}) {
  const results = [];
  let release = null;
  if (lock) {
    release = tryNonBlockingLock(paths);
    if (!release) {
      const stProbe = readJson(paths.state, null);
      for (const h of Object.keys(stProbe?.harnesses ?? {})) {
        const rec = stProbe.harnesses[h];
        if (!rec || rec.status === 'failed') continue;
        const isHermesFallback = h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback';
        if (!isHermesFallback && stProbe.install_profile !== 'standalone') continue;
        const catalog = rec.catalog ?? catalogFor(h);
        if (!catalog) continue;
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: false,
          status: 'skipped',
          code: 'GSKILLS_LOCKED',
          error: 'install lock held by another gskills process',
          fix: 'gskills skills index build --catalog ' + catalog,
        });
      }
      return results;
    }
  }
  try {
    const st = readJson(paths.state, null);
    if (!st?.harnesses) return results;
    for (const h of Object.keys(st.harnesses)) {
      const rec = st.harnesses[h];
      if (!rec || rec.status === 'failed') continue;
      const isHermesFallback = h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback';
      if (!isHermesFallback && st.install_profile !== 'standalone') continue;
      const catalog = rec.catalog ?? catalogFor(h);
      if (!catalog) continue;
      const idxState = isHermesFallback ? { ...st, resolver_state_root: paths.gskills } : st;
      try {
        const status = await indexStandalone(paths, idxState, h, standaloneDirs(paths, env, h), env);
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: true,
          status: 'ok',
          skill_count: status.receipt?.skill_count ?? null,
        });
      } catch (e) {
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: false,
          status: 'stale',
          code: e.code ?? 'GSKILLS_REINDEX_FAILED',
          error: e.message,
          fix: 'gskills skills index build --catalog ' + catalog,
        });
      }
    }
    return results;
  } finally {
    if (release) release();
  }
}
