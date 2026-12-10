import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as hermes from './hermes.mjs';

/**
 * @typedef {'claude-code-plugins' | 'codex-user' | 'hermes-user' | null} HarnessCatalog
 * @typedef {'claude' | 'grok' | 'muse' | null} HarnessPluginHost
 *
 * @typedef {object} HarnessDescriptor
 * @property {string} id
 * @property {string} label
 * @property {boolean} autoDetect
 * @property {HarnessCatalog} catalog
 * @property {boolean} hooks
 * @property {boolean} levels
 * @property {boolean} guard
 * @property {boolean} follow
 * @property {boolean} gbrainSetup
 * @property {HarnessPluginHost} pluginHost
 * @property {boolean} collisionScan
 * @property {string | null} testedRange
 * @property {string} installHelp
 */

export const HARNESS_CAPABILITY_KEYS = Object.freeze([
  'id',
  'label',
  'autoDetect',
  'catalog',
  'hooks',
  'levels',
  'guard',
  'follow',
  'gbrainSetup',
  'pluginHost',
  'collisionScan',
  'testedRange',
  'installHelp',
]);

/** @type {Readonly<Record<string, Readonly<HarnessDescriptor>>>} */
export const HARNESSES = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code',
    label: 'Claude Code',
    autoDetect: true,
    catalog: claude.CATALOG,
    hooks: true,
    levels: true,
    guard: true,
    follow: true,
    gbrainSetup: true,
    pluginHost: 'claude',
    collisionScan: true,
    testedRange: null,
    installHelp: 'npm install -g @anthropic-ai/claude-code   (on npm 11.19+ with allowScripts off, also run its install.cjs postinstall)',
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    autoDetect: true,
    catalog: codex.CATALOG,
    hooks: true,
    levels: true,
    guard: true,
    follow: true,
    gbrainSetup: true,
    pluginHost: null,
    collisionScan: true,
    testedRange: null,
    installHelp: 'npm install -g @openai/codex',
  }),
  hermes: Object.freeze({
    id: 'hermes',
    label: 'Hermes Agent',
    autoDetect: true,
    catalog: hermes.CATALOG,
    hooks: true,
    levels: true,
    guard: false,
    follow: true,
    gbrainSetup: true,
    pluginHost: null,
    collisionScan: true,
    testedRange: hermes.TESTED_RANGE,
    installHelp: 'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash',
  }),
  grok: Object.freeze({
    id: 'grok',
    label: 'Grok Build',
    autoDetect: true,
    catalog: null,
    hooks: false,
    levels: false,
    guard: false,
    follow: false,
    gbrainSetup: false,
    pluginHost: 'grok',
    collisionScan: true,
    testedRange: '>=1.0.104 <2.0.0',
    installHelp: 'curl -fsSL https://x.ai/cli/install.sh | bash',
  }),
  muse: Object.freeze({
    id: 'muse',
    label: 'Muse Code',
    autoDetect: true,
    catalog: null,
    hooks: false,
    levels: false,
    guard: false,
    follow: false,
    gbrainSetup: false,
    pluginHost: 'muse',
    collisionScan: true,
    testedRange: '>=1.4.25 <2.0.0',
    installHelp: 'curl -fsSL https://dev.meta.ai/install.sh | bash   (then run "muse --version" once online)',
  }),
  openclaw: Object.freeze({
    id: 'openclaw',
    label: 'OpenClaw',
    autoDetect: false,
    catalog: null,
    hooks: false,
    levels: true,
    guard: false,
    follow: false,
    gbrainSetup: false,
    pluginHost: null,
    collisionScan: false,
    testedRange: null,
    installHelp: "Run the installer as the gateway's user, with the folder that holds its openclaw command on PATH",
  }),
  'grok-bot': Object.freeze({
    id: 'grok-bot',
    label: 'Grok Bot',
    autoDetect: false,
    catalog: null,
    hooks: false,
    levels: false,
    guard: false,
    follow: false,
    gbrainSetup: false,
    pluginHost: null,
    collisionScan: true,
    testedRange: null,
    installHelp: 'Run on a hosted Grok Bot box or pass --grok-bot-dir <dir> (or set GSKILLS_GROK_BOT_DIR)',
  }),
});

export const HARNESS_IDS = Object.freeze(Object.keys(HARNESSES));

const CONFIG_PATH_KEYS = Object.freeze({
  'claude-code': 'claudeSettings',
  codex: 'codexConfig',
  hermes: 'hermesConfig',
  grok: 'grokConfig',
  muse: 'museInstalled',
});

const HOOKS_WIRED = Object.freeze({
  'claude-code': (paths) => claude.hooksWired(paths),
  codex: (paths) => codex.hooksWired(paths),
  hermes: (paths, state, env) => hermes.hooksWired(paths, state, env),
});

const RESOLVER_SOURCES = Object.freeze({
  'claude-code': (paths) => ({ claudePlugins: paths.claude }),
  codex: (_paths, dirs) => ({ dirs }),
  hermes: (_paths, dirs) => ({ dirs }),
});

export function getHarness(id) {
  return typeof id === 'string' && Object.hasOwn(HARNESSES, id) ? HARNESSES[id] : null;
}

export function isKnownHarness(id) {
  return typeof id === 'string' && Object.hasOwn(HARNESSES, id);
}

export function listHarnesses(filter = null) {
  const all = Object.values(HARNESSES);
  if (!filter) return all;
  if (typeof filter === 'function') return all.filter(filter);
  if (typeof filter === 'object') {
    const entries = Object.entries(filter).filter(([, v]) => v !== undefined);
    return all.filter((h) => entries.every(([k, v]) => Object.hasOwn(h, k) && h[k] === v));
  }
  return all;
}

export function harnessLabel(id) {
  return getHarness(id)?.label ?? String(id ?? '');
}

export function catalogFor(id) {
  return getHarness(id)?.catalog ?? null;
}

export function installHelpFor(id) {
  return getHarness(id)?.installHelp ?? null;
}

export function configPathFor(id, paths) {
  if (!paths || typeof id !== 'string' || !Object.hasOwn(CONFIG_PATH_KEYS, id)) return null;
  return paths[CONFIG_PATH_KEYS[id]] ?? null;
}

export function hooksWiredFor(id, paths, state = null, env = process.env) {
  if (!getHarness(id)?.hooks || !Object.hasOwn(HOOKS_WIRED, id)) return false;
  return Boolean(HOOKS_WIRED[id](paths, state, env));
}

export function resolverSourceFor(id, paths, dirs) {
  if (!catalogFor(id) || !Object.hasOwn(RESOLVER_SOURCES, id)) return null;
  return RESOLVER_SOURCES[id](paths, dirs);
}

function normalizeHarnessList(value) {
  if (value == null) return [];
  if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter(Boolean);
  if (typeof value[Symbol.iterator] === 'function') {
    const out = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
    return out;
  }
  if (typeof value === 'object') return Object.keys(value).map((s) => s.trim()).filter(Boolean);
  return [];
}

export function filterRequestedHarnesses(
  want,
  {
    known = HARNESS_IDS,
    autoDetect = listHarnesses({ autoDetect: true }).map((h) => h.id),
  } = {},
) {
  if (want == null) {
    return { requested: [...autoDetect], unknown: [], explicit: false };
  }
  const knownSet = new Set(known);
  const seen = new Set();
  const requested = [];
  const unknown = [];
  for (const id of normalizeHarnessList(want)) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (knownSet.has(id)) requested.push(id);
    else unknown.push(id);
  }
  return { requested, unknown, explicit: true };
}

export function harnessUnion(prior, added) {
  const seen = new Set();
  const out = [];
  for (const id of [...normalizeHarnessList(prior), ...normalizeHarnessList(added)]) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function formatHarnessUnion(prior, added) {
  const ids = harnessUnion(prior, added);
  return ids.length ? '--harness ' + ids.join(',') : '';
}
