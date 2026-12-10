import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as hermes from './hermes.mjs';
import { geminiHooksWired, museHooksWired } from '../core/hooks.js';
import { GskillsError } from './errors.mjs';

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
  'resolverOnlySupported',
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
    resolverOnlySupported: true,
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
    resolverOnlySupported: false,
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
    resolverOnlySupported: true,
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
    resolverOnlySupported: false,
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
    resolverOnlySupported: true,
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
    resolverOnlySupported: true,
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
    resolverOnlySupported: false,
    testedRange: null,
    installHelp: 'Run on a hosted Grok Bot box or pass --grok-bot-dir <dir> (or set GSKILLS_GROK_BOT_DIR)',
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    autoDetect: true,
    catalog: 'gemini-user',
    hooks: true,
    levels: false,
    guard: false,
    follow: false,
    gbrainSetup: false,
    pluginHost: null,
    collisionScan: true,
    resolverOnlySupported: true,
    testedRange: '>=0.68.0 <2.0.0',
    installHelp: 'npm install -g @google/gemini-cli',
  }),
  pi: Object.freeze({
    id: 'pi',
    label: 'Pi',
    autoDetect: false,
    catalog: 'gskills-pi-user',
    hooks: false,
    levels: false,
    guard: false,
    follow: false,
    gbrainSetup: false,
    pluginHost: null,
    collisionScan: true,
    resolverOnlySupported: true,
    testedRange: '>=1.5.0 <2.0.0',
    installHelp: 'npm install -g @earendil-works/pi-coding-agent',
  }),
});

export const HARNESS_IDS = Object.freeze(Object.keys(HARNESSES));

export const RESOLVER_ONLY_ONLY_HARNESSES = Object.freeze(['gemini', 'pi']);
export const REVERSIBLE_RESOLVER_ONLY_HARNESSES = Object.freeze(['claude-code', 'hermes', 'muse', 'openclaw']);
export const ALL_RESOLVER_ONLY_HARNESSES = Object.freeze([...REVERSIBLE_RESOLVER_ONLY_HARNESSES, ...RESOLVER_ONLY_ONLY_HARNESSES]);

const RESOLVER_ONLY_CATALOGS = Object.freeze({
  'claude-code': 'claude-code-user',
  hermes: hermes.CATALOG,
  muse: 'muse-user',
  openclaw: 'openclaw-user',
  gemini: 'gemini-user',
  pi: 'gskills-pi-user',
});

const CONFIG_PATH_KEYS = Object.freeze({
  'claude-code': 'claudeSettings',
  codex: 'codexConfig',
  hermes: 'hermesConfig',
  grok: 'grokConfig',
  muse: 'museInstalled',
  gemini: 'geminiSettings',
  pi: 'piExtensionsDir',
});

const HOOKS_WIRED = Object.freeze({
  'claude-code': (paths, state) => claude.hooksWired(paths, state?.harnesses?.['claude-code']?.resolver_only !== undefined ? { pathRouted: Boolean(state.harnesses['claude-code'].resolver_only) } : undefined),
  codex: (paths) => codex.hooksWired(paths),
  hermes: (paths, state, env) => hermes.hooksWired(paths, state, env),
  gemini: (paths, state) => geminiHooksWired(state?.harnesses?.gemini?.settings_file ?? paths.geminiSettings, { home: paths.gskills, app: paths.app, bun: '' }),
  muse: (paths, state) => (state?.harnesses?.muse?.resolver_only ? museHooksWired(paths.museSettings, { home: paths.gskills, app: paths.app, bun: '' }) : false),
});

const RESOLVER_SOURCES = Object.freeze({
  'claude-code': (paths, dirs, state) => (state?.harnesses?.['claude-code']?.resolver_only ? { dirs } : { claudePlugins: paths.claude }),
  codex: (_paths, dirs) => ({ dirs }),
  hermes: (_paths, dirs) => ({ dirs }),
  muse: (_paths, dirs, state) => (state?.harnesses?.muse?.resolver_only ? { dirs } : null),
  openclaw: (_paths, dirs, state) => (state?.harnesses?.openclaw?.resolver_only ? { dirs } : null),
  gemini: (_paths, dirs) => ({ dirs }),
  pi: (_paths, dirs) => ({ dirs }),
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

export function catalogFor(id, state = null) {
  if (typeof id !== 'string') return null;
  const rec = state?.harnesses?.[id];
  if (typeof rec?.catalog === 'string' && rec.catalog) return rec.catalog;
  if (RESOLVER_ONLY_ONLY_HARNESSES.includes(id)) return RESOLVER_ONLY_CATALOGS[id] ?? null;
  if (rec?.resolver_only && Object.hasOwn(RESOLVER_ONLY_CATALOGS, id)) return RESOLVER_ONLY_CATALOGS[id];
  return getHarness(id)?.catalog ?? null;
}

export function installHelpFor(id) {
  return getHarness(id)?.installHelp ?? null;
}

export function configPathFor(id, paths, state = null) {
  if (!paths || typeof id !== 'string') return null;
  if (id === 'muse' && state?.harnesses?.muse?.resolver_only) return paths.museSettings ?? null;
  if (!Object.hasOwn(CONFIG_PATH_KEYS, id)) return null;
  return paths[CONFIG_PATH_KEYS[id]] ?? null;
}

export function hooksWiredFor(id, paths, state = null, env = process.env) {
  if (typeof id !== 'string' || !Object.hasOwn(HOOKS_WIRED, id)) return false;
  if (id === 'gemini') return Boolean(HOOKS_WIRED.gemini(paths, state, env));
  if (id === 'muse') return Boolean(state?.harnesses?.muse?.resolver_only && HOOKS_WIRED.muse(paths, state, env));
  if (!getHarness(id)?.hooks) return false;
  return Boolean(HOOKS_WIRED[id](paths, state, env));
}

export function resolverSourceFor(id, paths, dirs, state = null) {
  if (!catalogFor(id, state) || !Object.hasOwn(RESOLVER_SOURCES, id)) return null;
  return RESOLVER_SOURCES[id](paths, dirs, state);
}

/**
 * Parse a bare (--resolver-only) or comma-scoped (--resolver-only=claude-code,muse)
 * flag value into { all: boolean, harnesses: string[] }.
 */
export function parseResolverOnlyScope(raw, flagName = '--resolver-only') {
  if (raw === null || raw === undefined || raw === false) return null;
  if (raw === true || raw === '') return { all: true, harnesses: [] };
  const ids = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.length) {
    throw new GskillsError('GSKILLS_USAGE', flagName + '=<ids> requires at least one harness id.', {
      fix: 'Use ' + flagName + ' (all selected harnesses) or ' + flagName + '=claude-code,hermes',
    });
  }
  const known = new Set([...HARNESS_IDS, ...RESOLVER_ONLY_ONLY_HARNESSES]);
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown harness in ' + flagName + ': ' + unknown.join(', ') + '.', {
      fix: 'Use one or more of: ' + ALL_RESOLVER_ONLY_HARNESSES.join(', '),
    });
  }
  const unsupported = ids.filter((id) => !ALL_RESOLVER_ONLY_HARNESSES.includes(id));
  if (unsupported.length) {
    throw new GskillsError('GSKILLS_USAGE', flagName + ' is not supported for ' + unsupported.join(', ') + '.', {
      fix: 'Harnesses supporting ' + flagName + ': ' + ALL_RESOLVER_ONLY_HARNESSES.join(', '),
    });
  }
  if (flagName === '--no-resolver-only') {
    const onlyMode = ids.filter((id) => RESOLVER_ONLY_ONLY_HARNESSES.includes(id));
    if (onlyMode.length) {
      throw new GskillsError('GSKILLS_USAGE', onlyMode.join(', ') + ' only supports resolver-only mode and cannot be switched with ' + flagName + '=' + onlyMode.join(',') + '.', {
        fix: 'Drop ' + onlyMode.join(', ') + ' from ' + flagName + ', or skip it with --skip-harness ' + onlyMode.join(','),
      });
    }
  }
  return { all: false, harnesses: [...new Set(ids)] };
}

/**
 * Resolve the effective resolver_only mode for a harness following the
 * non-destructive upgrade precedence rules:
 *  - Legacy install (priorRecord present with resolver_only === undefined): preserves
 *    legacy carrier on unattended sync / bare install and sets migrationOffer: true.
 *  - Recorded mode (priorRecord.resolver_only === true | false): preserves recorded mode
 *    unless explicitly overridden by --resolver-only / --no-resolver-only.
 *  - Fresh install (no priorRecord): uses freshDefault (false for all reversible harnesses
 *    until explicitly enabled or flipped after native smoke).
 *  - Mixed invocations with bare --no-resolver-only on gemini/pi emit a notice instead of aborting.
 */
export function resolveHarnessMode({
  harness,
  priorRecord = null,
  resolverOnlyScope = null,
  noResolverOnlyScope = null,
  freshDefault = false,
}) {
  const isOnlyMode = RESOLVER_ONLY_ONLY_HARNESSES.includes(harness);
  const explicitOn = Boolean(resolverOnlyScope && (resolverOnlyScope.all || resolverOnlyScope.harnesses.includes(harness)));
  const explicitOff = Boolean(noResolverOnlyScope && (noResolverOnlyScope.all || noResolverOnlyScope.harnesses.includes(harness)));
  const explicitOffScoped = Boolean(noResolverOnlyScope && !noResolverOnlyScope.all && noResolverOnlyScope.harnesses.includes(harness));

  if (explicitOn && explicitOff) {
    throw new GskillsError('GSKILLS_USAGE', 'Cannot pass both --resolver-only and --no-resolver-only for ' + harness + '.', {
      fix: 'Pick either --resolver-only or --no-resolver-only for ' + harness + '.',
    });
  }
  if (isOnlyMode) {
    if (explicitOffScoped) {
      throw new GskillsError('GSKILLS_USAGE', harness + ' only supports resolver-only mode.', {
        fix: 'Drop ' + harness + ' from --no-resolver-only, or pass --skip-harness ' + harness + '.',
      });
    }
    return {
      resolverOnly: true,
      source: 'only_mode',
      migrationOffer: false,
      notice: explicitOff ? harness + ' only supports resolver-only mode; ignoring bare --no-resolver-only for ' + harness + '.' : null,
    };
  }
  if (explicitOn) {
    return { resolverOnly: true, source: 'flag', migrationOffer: false, notice: null };
  }
  if (explicitOff) {
    return { resolverOnly: false, source: 'flag', migrationOffer: false, notice: null };
  }
  if (priorRecord) {
    if (priorRecord.resolver_only === true) {
      return { resolverOnly: true, source: 'preserved', migrationOffer: false, notice: null };
    }
    if (priorRecord.resolver_only === false) {
      return { resolverOnly: false, source: 'preserved', migrationOffer: false, notice: null };
    }
    // Legacy record without resolver_only: NEVER flip unattended; preserve legacy carrier and offer migration
    return {
      resolverOnly: false,
      source: 'legacy_preserved',
      migrationOffer: REVERSIBLE_RESOLVER_ONLY_HARNESSES.includes(harness),
      notice: null,
    };
  }
  return { resolverOnly: Boolean(freshDefault), source: 'fresh_default', migrationOffer: false, notice: null };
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
