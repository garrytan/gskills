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

function tryNonBlockingLock(paths) {
  const file = path.join(paths.gskills, 'install.lock');
  try { fs.mkdirSync(paths.gskills, { recursive: true }); } catch {}
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(file, String(process.pid) + '\n', { flag: 'wx' });
      return () => { try { fs.rmSync(file, { force: true }); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
    }
    let seen = null;
    try { seen = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') continue;
      return null;
    }
    const pid = Number(seen.trim());
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch (ke) { alive = ke.code === 'EPERM'; }
    }
    if (alive) return null;
    try {
      if (fs.readFileSync(file, 'utf8') === seen) fs.rmSync(file, { force: true });
    } catch {
      return null;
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
