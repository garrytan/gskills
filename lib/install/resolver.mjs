import fs from 'node:fs';
import path from 'node:path';
import { buildSkillIndex, catalogStatus, gskillsStateRoot } from '../core/resolver.js';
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
  return {
    hostId: 'gskills', hostVersion: state.gskills_version ?? '0.0.0',
    rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'],
    ...(hermesActivationObservable !== undefined ? { hermesActivationObservable } : {}),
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
