import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gskillsStateRoot } from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { assertSlotContained, FOLDER_HOST_DIGEST_V2, isSlotContained, removeManagedFileIfUnedited, removeManagedSlotIfUnedited } from './folder-host.mjs';
import { digestAt, keepsChanging, swapFolder } from './install-run.mjs';
import * as openclaw from './openclaw.mjs';
import { pathDigest, readJson, readRegularFileBounded, run, sha256, shellQuote, which, writeFileAtomic } from './util.mjs';

export const OPENCLAW_RESOLVER_PLUGIN_ID = 'gskills-skill-resolver';
export const OPENCLAW_PLUGIN_ID = OPENCLAW_RESOLVER_PLUGIN_ID;
export const OPENCLAW_PLUGIN_VERSION = '1.0.0';
export const OPENCLAW_CLI_TIMEOUT_MS = 30_000;
export const OPENCLAW_READ_MAX_BYTES = 65_536;
export const OPENCLAW_PLUGIN_FILES = Object.freeze([
  'package.json',
  'openclaw.plugin.json',
  'worker.js',
  'index.js',
]);
const MANAGED_TMP_PREFIXES = OPENCLAW_PLUGIN_FILES.map((name) => name + '.gskills-tmp-');
const isManagedOrphanTempName = (entryName) => MANAGED_TMP_PREFIXES.some((prefix) => entryName.startsWith(prefix));
export const OPENCLAW_META_SKILL_CMD_SIGNATURE = 'skills resolve --stdin --catalog openclaw-user --harness openclaw --audience others';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
function normalizeSha256(v) {
  return typeof v === 'string' && SHA256_HEX_RE.test(v.trim().toLowerCase()) ? v.trim().toLowerCase() : null;
}

export function isResolverKillSwitchOn(env = process.env) {
  return String(env?.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off';
}

export function extractGatewayLoadedBundleSha(inspectRes) {
  if (!inspectRes || typeof inspectRes !== 'object') return null;
  const gw = inspectRes.gatewayRuntime;
  const raw = inspectRes.raw;
  for (const candidate of [
    gw?.bundleSha256,
    gw?.bundle_sha256,
    gw?.loadedBundleSha256,
    gw?.loaded_bundle_sha256,
    raw?.loadedBundleSha256,
    raw?.loaded_bundle_sha256,
  ]) {
    const h = normalizeSha256(candidate);
    if (h) return h;
  }
  return null;
}

export function pluginDirFor(paths) {
  return path.join(paths.plugins ?? path.join(paths.gskills, 'plugins'), 'openclaw', OPENCLAW_RESOLVER_PLUGIN_ID);
}

/**
 * Refuse any symbolic link at every segment from rootDir down through targetPath.
 */
export function assertNoSymlinkSegments(rootDir, targetPath, { code = 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', side = 'none', context = {} } = {}) {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absRoot, absTarget);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new GskillsError(code, 'Plugin path ' + absTarget + ' escapes ' + absRoot + '.', {
      side,
      context: { ...context, root: absRoot, target: absTarget },
      fix: 'Set GSKILLS_HOME to a regular directory outside symbolic links, then retry.',
    });
  }
  const rootLst = fs.lstatSync(absRoot, { throwIfNoEntry: false });
  if (rootLst?.isSymbolicLink()) {
    throw new GskillsError(code, 'Refusing symbolic link at ' + absRoot + '.', {
      side,
      context: { ...context, path: absRoot },
      fix: 'Replace the symbolic link at ' + absRoot + ' with a real directory, then retry.',
    });
  }
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new GskillsError(code, 'Refusing symbolic link at ' + cur + ' while staging OpenClaw plugin.', {
        side,
        context: { ...context, path: cur },
        fix: 'Remove the symbolic link at ' + cur + ' and re-run install.mjs --harness openclaw.',
      });
    }
  }
}

export function parseOpenclawCliJson(stdout) {
  const text = String(stdout ?? '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const idxObj = text.indexOf('{');
  const idxArr = text.indexOf('[');
  const starts = [idxObj, idxArr].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  try { return JSON.parse(text.slice(start)); } catch { return null; }
}

function readOpenclawCliConfigSection(bin, env, section) {
  const r = run(bin, ['config', 'get', section, '--json'], { env, timeout: OPENCLAW_CLI_TIMEOUT_MS, input: '' });
  const parsed = parseOpenclawCliJson(r.stdout);
  if (parsed?.ok === false && /\bunset\b/i.test(String(parsed.error?.message ?? ''))) {
    return { ok: true, value: undefined };
  }
  if (r.status === 0 && parsed !== null) {
    return { ok: true, value: parsed };
  }
  if (r.status !== 0 && /\bunset\b/i.test(String(r.stderr || r.stdout || '')) && !/include|enoent|no such file|syntax|parse/i.test(String(r.stderr || r.stdout || ''))) {
    return { ok: true, value: undefined };
  }
  return { ok: false, error: (r.stderr || r.stdout || '').trim() || ('openclaw config get ' + section + ' exited ' + r.status) };
}

export function readOpenclawConfigDoc(env, stateDir, { sections = ['plugins', 'agents', 'tools'] } = {}) {
  const configPath = openclaw.openclawConfigPath(env, stateDir);
  const lst = fs.lstatSync(configPath, { throwIfNoEntry: false });
  if (!lst) return { path: configPath, exists: false, doc: null, error: null };
  let readPath = configPath;
  let st = lst;
  if (lst.isSymbolicLink()) {
    try {
      readPath = fs.realpathSync(configPath);
      st = fs.statSync(readPath);
    } catch (e) {
      return { path: configPath, exists: true, doc: null, error: 'OpenClaw config symlink target is unreadable (' + configPath + '): ' + (e?.message ?? String(e)) };
    }
  }
  if (!st.isFile()) {
    return { path: configPath, exists: true, doc: null, error: 'OpenClaw config path is not a regular file: ' + configPath };
  }
  let raw;
  try {
    raw = fs.readFileSync(readPath, 'utf8');
  } catch (e) {
    return { path: configPath, exists: true, doc: null, error: e?.message ?? String(e) };
  }
  const hasInclude = /["']?\$include["']?\s*:/.test(raw);
  let parseErr = null;
  if (!hasInclude) {
    try {
      const doc = JSON.parse(raw);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return { path: configPath, exists: true, doc: null, error: 'OpenClaw config is not a JSON object: ' + configPath };
      }
      return { path: configPath, exists: true, doc, error: null };
    } catch (e) {
      parseErr = e?.message ?? String(e);
    }
  }
  // Effective config fallback for valid OpenClaw JSON5 or $include files: ask OpenClaw CLI directly.
  const bin = which('openclaw', env);
  if (bin) {
    const doc = {};
    const errors = [];
    for (const sec of sections) {
      const res = readOpenclawCliConfigSection(bin, env, sec);
      if (res.ok) {
        if (res.value !== undefined) doc[sec] = res.value;
      } else {
        errors.push(res.error);
      }
    }
    if (errors.length === 0) {
      return { path: configPath, exists: true, doc, error: null, viaCli: true };
    }
    return { path: configPath, exists: true, doc: null, error: (hasInclude ? 'OpenClaw config uses $include' : 'OpenClaw config is not strict JSON (' + parseErr + ')') + ' and openclaw CLI could not read effective config: ' + errors.join('; ') };
  }
  return { path: configPath, exists: true, doc: null, error: hasInclude ? 'OpenClaw config uses $include and openclaw CLI is unavailable to resolve effective config.' : (parseErr ?? 'Cannot parse OpenClaw config') };
}

/**
 * Layer-1 GBrain coexistence preflight: checks BOTH openclaw.hasResolver(stateDir)
 * AND openclaw.json (plugins.entries, plugins.installs, plugins.load.paths).
 */
export function detectGbrainOpenclawResolver(stateDir, env = process.env) {
  const sources = [];
  if (stateDir && openclaw.hasResolver(stateDir)) {
    sources.push('state_dir_plugin');
  }
  const cfg = stateDir ? readOpenclawConfigDoc(env, stateDir) : { path: null, exists: false, doc: null, error: null };
  const doc = cfg.doc;
  if (doc?.plugins?.entries?.[openclaw.RESOLVER_PLUGIN]) {
    sources.push('plugins.entries');
  }
  if (doc?.plugins?.installs?.[openclaw.RESOLVER_PLUGIN]) {
    sources.push('plugins.installs');
  }
  const loadPaths = Array.isArray(doc?.plugins?.load?.paths) ? doc.plugins.load.paths : [];
  if (loadPaths.some((p) => typeof p === 'string' && p.includes(openclaw.RESOLVER_PLUGIN))) {
    sources.push('plugins.load.paths');
  }

  let gbrainHome = null;
  let stateFile = null;
  const liveAgents = [];
  const shadowAgents = [];
  const offAgents = [];
  if (stateDir) {
    try {
      const rh = openclaw.resolverHome(stateDir);
      if (rh) {
        gbrainHome = rh.home;
        stateFile = rh.state;
        const rState = readJson(rh.state, null);
        if (rState?.agents && typeof rState.agents === 'object') {
          for (const [id, info] of Object.entries(rState.agents)) {
            const mode = info?.mode;
            if (mode === 'live') liveAgents.push(id);
            else if (mode === 'shadow') shadowAgents.push(id);
            else offAgents.push(id);
          }
        }
      }
    } catch {
      // Unreadable GBrain resolver counts as detected via hasResolver above.
    }
  }
  const rawMaxPrompt = doc?.skills?.limits?.maxSkillsPromptChars;
  const maxSkillsPromptChars = typeof rawMaxPrompt === 'number' && Number.isFinite(rawMaxPrompt) ? rawMaxPrompt : null;

  return {
    detected: sources.length > 0,
    sources,
    configPath: cfg.path,
    gbrainHome,
    stateFile,
    liveAgents: liveAgents.sort(),
    shadowAgents: shadowAgents.sort(),
    offAgents: offAgents.sort(),
    maxSkillsPromptChars,
  };
}

function isTimeoutResult(res) {
  if (!res) return false;
  if (res.error?.code === 'ETIMEDOUT') return true;
  if (res.signal === 'SIGTERM' || res.signal === 'SIGKILL') return true;
  return res.status === null;
}

function runOpenclawCli(bin, args, {
  env,
  timeout = OPENCLAW_CLI_TIMEOUT_MS,
  step,
  openclawVersion = 'unknown',
  pluginDir = null,
  errorCode = 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
  side = 'partial',
}) {
  const res = run(bin, args, { env, timeout, input: '' });
  if (isTimeoutResult(res)) {
    throw new GskillsError(
      errorCode,
      'OpenClaw CLI timed out or was killed during "' + step + '" (' + timeout + ' ms). Plugin state is unknown until reconciled.',
      {
        side: 'unknown',
        retries: 1,
        context: {
          step,
          openclaw_version: openclawVersion ?? 'unknown',
          plugin_dir: pluginDir,
          stderr: (res.stderr || res.stdout || '').trim().slice(0, 800),
          timed_out: true,
          signal: res.signal ?? null,
        },
        fix: 'Check that OpenClaw answers (openclaw plugins inspect ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' --runtime --json), then run the same install command again.',
      },
    );
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().split('\n').slice(-4).join(' | ');
    throw new GskillsError(
      errorCode,
      'OpenClaw CLI failed during "' + step + '" (exit ' + res.status + ')' + (detail ? ': ' + detail : '.'),
      {
        side,
        context: {
          step,
          openclaw_version: openclawVersion ?? 'unknown',
          plugin_dir: pluginDir,
          stderr: (res.stderr || res.stdout || '').trim().slice(0, 800),
        },
        fix: 'Fix the OpenClaw error above and run the same install command again.',
      },
    );
  }
  return res;
}

const OPENCLAW_CLI_HARD_ERROR_RE = /(?:^|[^\w])\$include\b|\b(?:syntax\s*error|parse\s*error|invalid\s+json|unexpected\s+token|eacces|eperm|permission\s+denied|command\s+not\s+found|unknown\s+(?:command|option|flag)|config[^\r\n]*(?:error|invalid|unreadable)|cannot\s+(?:read|parse|open))\b/i;

function matchesPluginNotFoundText(text, pluginId) {
  if (!text) return false;
  const esc = pluginId ? String(pluginId).replace(/[.*+?^$()|[\]\\]/g, '\\$&') : null;
  const qId = esc ? '["\x27`]?' + esc + '["\x27`]?' : null;
  const re = qId
    ? new RegExp('^(?:(?:plugin[ \\t]+not[ \\t]+(?:found|installed)|(?:no[ \\t]+such|unknown)[ \\t]+plugin)(?:(?::[ \\t]*|[ \\t]+)' + qId + ')?|plugin[ \\t]+' + qId + '(?:[ \\t]+(?:is|was))?[ \\t]+not[ \\t]+(?:found|installed)|' + qId + '(?:[ \\t]*:[ \\t]*|[ \\t]+(?:(?:is|was)[ \\t]+)?)not[ \\t]+(?:found|installed)|not[ \\t]+(?:found|installed)(?::[ \\t]*|[ \\t]+)' + qId + ')$', 'i')
    : /^(?:plugin[ 	]+not[ 	]+(?:found|installed)|(?:no[ 	]+such|unknown)[ 	]+plugin)$/i;
  return String(text).split(/\r?\n/).some((rawLine) => {
    const t = rawLine.trim();
    if (!t || /^warn(?:ing)?\b/i.test(t)) return false;
    const cleaned = t.replace(/^(?:(?:openclaw|error|err|fatal)\s*:\s*)+/i, '').replace(/[.!]+$/, '').trim();
    return Boolean(cleaned) && re.test(cleaned);
  });
}

function isCleanCliPluginNotFound(status, parsed, stderr, stdout, pluginId = OPENCLAW_RESOLVER_PLUGIN_ID) {
  const hasParsedError = Boolean(parsed && parsed.error !== undefined && parsed.error !== null && parsed.error !== false);
  const errMsg = typeof parsed?.error === 'string'
    ? parsed.error.trim()
    : (typeof parsed?.error?.message === 'string' ? parsed.error.message.trim() : '');
  const combined = ((stderr || '') + '\n' + (stdout || '')).trim();
  if (OPENCLAW_CLI_HARD_ERROR_RE.test(errMsg) || OPENCLAW_CLI_HARD_ERROR_RE.test(combined)) return false;
  if (status === 0 && parsed && !parsed.plugin && parsed.found === false && !hasParsedError) return true;
  if (typeof status !== 'number' || status <= 0) return false;
  if (hasParsedError) return Boolean(errMsg) && matchesPluginNotFoundText(errMsg, pluginId);
  if (parsed?.found === false) return true;
  return Boolean(combined) && matchesPluginNotFoundText(combined, pluginId);
}

/**
 * Inspect gskills-skill-resolver runtime state via OpenClaw CLI.
 */
export function inspectOpenclawPlugin(bin, env, { timeout = OPENCLAW_CLI_TIMEOUT_MS, pluginId = OPENCLAW_RESOLVER_PLUGIN_ID } = {}) {
  if (!bin) return { ok: false, found: false, notFound: false, timedOut: false, reason: 'openclaw_missing' };
  const r = run(bin, ['plugins', 'inspect', pluginId, '--runtime', '--json'], { env, timeout, input: '' });
  if (isTimeoutResult(r)) {
    return { ok: false, found: false, notFound: false, timedOut: true, reason: 'timeout', stderr: r.stderr ?? '' };
  }
  const parsed = parseOpenclawCliJson(r.stdout);
  if (r.status !== 0 || !parsed || !parsed.plugin) {
    const notFound = isCleanCliPluginNotFound(r.status, parsed, r.stderr, r.stdout, pluginId);
    const errText = (typeof parsed?.error?.message === 'string' && parsed.error.message.trim())
      || (r.stderr || r.stdout || '').trim();
    return {
      ok: false,
      found: false,
      notFound,
      timedOut: false,
      statusCode: r.status,
      reason: errText || (notFound ? 'not_found' : ('openclaw plugins inspect exited ' + r.status)),
      stderr: r.stderr ?? '',
      raw: parsed,
    };
  }
  const plugin = parsed.plugin;
  const diagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];
  const errorDiagnostics = diagnostics.filter((d) => d?.level === 'error');
  const toolNames = Array.isArray(plugin.toolNames) ? plugin.toolNames : [];
  const typedHooks = Array.isArray(parsed.typedHooks) ? parsed.typedHooks.map((h) => h?.name).filter(Boolean) : [];
  return {
    ok: true,
    found: true,
    notFound: false,
    timedOut: false,
    id: plugin.id ?? pluginId,
    status: plugin.status ?? null,
    enabled: Boolean(plugin.enabled),
    rootDir: plugin.rootDir ?? parsed.install?.installPath ?? parsed.install?.sourcePath ?? null,
    installSource: parsed.install?.source ?? plugin.origin ?? null,
    toolNames,
    typedHooks,
    allowConversationAccess: parsed.policy?.allowConversationAccess === true,
    diagnostics,
    errorDiagnostics,
    gatewayRuntime: parsed.gatewayRuntime ?? null,
    stderr: r.stderr ?? '',
    raw: parsed,
  };
}

/**
 * Determine whether a running OpenClaw gateway has NOT yet loaded the newly
 * staged plugin or updated bundle hash.
 *
 * Clear conditions:
 * - No gateway running (`gatewayRuntime` null and no other active gateway plugin) -> `false`.
 * - Gateway loaded/active/ready without `restartRequired`:
 *   - If the gateway reports a loaded bundle sha256 matching `newBundleSha` -> `false` (confirmed live).
 *   - If the gateway reports a different loaded bundle sha256 -> `true` (still running older bundle).
 *   - Otherwise (upstream gateway omits loaded bundle sha256), clear only when both `priorBundleSha`
 *     and `priorStagedSha` match `newBundleSha` (or are absent), retaining prior bundles conservatively
 *     across cross-bundle upgrades so an active gateway is never stranded.
 */
export function detectPendingRestart(bin, env, inspectRes, { priorBundleSha = null, priorStagedSha = null, newBundleSha = null, loadedBundleSha = null, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
  if (!inspectRes || !inspectRes.ok) return false;
  if (inspectRes.raw?.restartRequired === true) return true;
  const gw = inspectRes.gatewayRuntime;
  if (gw && typeof gw === 'object') {
    const state = String(gw.state ?? '').toLowerCase();
    if (state !== 'loaded' && state !== 'active' && state !== 'ready') return true;
    const reportedLoadedSha = normalizeSha256(loadedBundleSha) ?? extractGatewayLoadedBundleSha(inspectRes);
    const targetSha = normalizeSha256(newBundleSha) ?? newBundleSha;
    if (reportedLoadedSha && targetSha) {
      return reportedLoadedSha !== targetSha;
    }
    if (priorBundleSha && targetSha && priorBundleSha !== targetSha) return true;
    if (priorStagedSha && targetSha && priorStagedSha !== targetSha) return true;
    return false;
  }
  // gatewayRuntime is null: either no gateway is running, OR a gateway IS running
  // and has not loaded gskills-skill-resolver yet. Check inspect --all --runtime --json
  // only if stderr did not already report gateway unavailable.
  if (inspectRes.raw?.gatewayRunning === true) return true;
  if (/gateway status unavailable/i.test(inspectRes.stderr ?? '')) return false;
  if (!bin) return false;
  const allRes = run(bin, ['plugins', 'inspect', '--all', '--runtime', '--json'], { env, timeout: Math.min(timeout, 15_000), input: '' });
  if (allRes.status !== 0) return false;
  const list = parseOpenclawCliJson(allRes.stdout);
  if (Array.isArray(list)) {
    const anyGatewayActive = list.some((item) => item && item.gatewayRuntime && typeof item.gatewayRuntime === 'object');
    if (anyGatewayActive) return true;
  }
  return false;
}

/**
 * Build the 4-file OpenClaw linked plugin content with resolved absolute paths
 * (never hardcoding ~/.gskills).
 */
export function renderOpenclawPluginFiles({
  gskillsHome,
  skillsDir,
  stateRoot,
  bundleDir,
  bundleSha256,
  stateDir,
  configPath,
  catalog = 'openclaw-user',
  gskillsVersion = '0.0.0',
}) {
  const pkgJson = JSON.stringify({
    name: OPENCLAW_RESOLVER_PLUGIN_ID,
    version: OPENCLAW_PLUGIN_VERSION,
    private: true,
    type: 'module',
    openclaw: {
      extensions: ['.' + '/index.js'],
    },
  }, null, 2) + '\n';

  const manifestJson = JSON.stringify({
    id: OPENCLAW_RESOLVER_PLUGIN_ID,
    name: 'gskills skill resolver',
    description: 'Offline @gskills/core v4 pre-turn skill resolver for standalone OpenClaw',
    contracts: {
      tools: ['gskills_read'],
      agentToolResultMiddleware: ['openclaw'],
    },
    configSchema: {
      type: 'object',
      properties: {
        excludedAgentIds: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      additionalProperties: false,
    },
  }, null, 2) + '\n';

  const workerJs = [
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    '',
    'export const GSKILLS_HOME = ' + JSON.stringify(gskillsHome) + ';',
    'export const SKILLS_DIR = ' + JSON.stringify(skillsDir) + ';',
    'export const STATE_ROOT = ' + JSON.stringify(stateRoot) + ';',
    'export const BUNDLE_DIR = ' + JSON.stringify(bundleDir) + ';',
    'export const BUNDLE_SHA256 = ' + JSON.stringify(bundleSha256) + ';',
    'export const STATE_DIR = ' + JSON.stringify(stateDir) + ';',
    'export const CONFIG_PATH = ' + JSON.stringify(configPath) + ';',
    'export const CATALOG = ' + JSON.stringify(catalog) + ';',
    'export const GSKILLS_VERSION = ' + JSON.stringify(gskillsVersion) + ';',
    '',
    'const inprocWorkerUrl = pathToFileURL(path.join(BUNDLE_DIR, "inproc-worker.js")).href;',
    'const resolverModUrl = pathToFileURL(path.join(BUNDLE_DIR, "resolver.js")).href;',
    'let _workerModPromise = null;',
    'let _resolverModPromise = null;',
    'function loadWorkerMod() {',
    '  if (!_workerModPromise) _workerModPromise = import(inprocWorkerUrl);',
    '  return _workerModPromise;',
    '}',
    'function loadResolverMod() {',
    '  if (!_resolverModPromise) _resolverModPromise = import(resolverModUrl);',
    '  return _resolverModPromise;',
    '}',
    'export const VAULT_ROOT = path.join(STATE_ROOT, "lessons", "vault");',
    'export async function resolveCallerScope(workspaceDir, opts = {}) {',
    '  const mod = await loadResolverMod();',
    '  return mod.resolveCallerScopeForWorkspace(STATE_ROOT, workspaceDir, opts);',
    '}',
    '',
    'function loadOptInRuntimeMeta() {',
    '  try {',
    '    const descPath = path.join(GSKILLS_HOME, "app", "opt-in-sets.json");',
    '    if (!fs.existsSync(descPath)) return {};',
    '    const desc = JSON.parse(fs.readFileSync(descPath, "utf8"));',
    '    if (!desc || desc.schema_version !== 1 || !Array.isArray(desc.sets)) return {};',
    '    let st = null;',
    '    try { st = JSON.parse(fs.readFileSync(path.join(GSKILLS_HOME, "state.json"), "utf8")); } catch {}',
    '    const installedSets = Array.isArray(st?.sets) ? [...new Set(["default", ...st.sets])] : ["default"];',
    '    const isRemoteHostOnly = Boolean(st?.remote_transport) && (!st?.remote_capabilities || st.remote_capabilities.mode === "host_only" || st.remote_capabilities.capabilities_status === "missing");',
    '    const cmds = {};',
    '    if (!isRemoteHostOnly) {',
    '      for (const e of desc.sets) {',
    '        if (e && typeof e.set === "string" && e.set) {',
    '          cmds[e.set] = { command: "gskills add " + e.set + " --yes", previewCommand: "gskills add " + e.set + " --dry-run" };',
    '        }',
    '      }',
    '    }',
    '    return {',
    '      optInSetsDescriptor: desc,',
    '      installedSets,',
    '      ...(Object.keys(cmds).length ? { optInSetCommands: cmds } : {}),',
    '    };',
    '  } catch { return {}; }',
    '}',
    '',
    'export function buildRuntime(hiddenSkills = undefined) {',
    '  const optInMeta = loadOptInRuntimeMeta();',
    '  return {',
    "    hostId: 'gskills',",
    '    hostVersion: GSKILLS_VERSION,',
    '    pathRouted: true,',
    '    ...(Array.isArray(hiddenSkills) && hiddenSkills.length ? { hiddenSkills } : {}),',
    '    ...optInMeta,',
    "    rebuildCommandPrefix: ['gskills'],",
    "    allowedRebuildPrefixes: ['gskills'],",
    '    paths: {',
    '      stateRoot: STATE_ROOT,',
    "      configFile: path.join(STATE_ROOT, 'config.json'),",
    "      claudeUserSettings: path.join(GSKILLS_HOME, '.unused-claude-settings.json'),",
    '      claudeManagedSettings: [],',
    "      claudeUserSkillsDir: path.join(GSKILLS_HOME, '.unused-claude-skills'),",
    "      codexHooksFile: path.join(GSKILLS_HOME, '.unused-codex-hooks.json'),",
    "      codexConfigFile: path.join(GSKILLS_HOME, '.unused-codex-config.toml'),",
    '    },',
    '  };',
    '}',
    '',
    'export function createResolverClient(opts = {}) {',
    '  let _innerPromise = null;',
    '  const ensureInner = () => {',
    '    if (!_innerPromise) {',
    '      _innerPromise = loadWorkerMod().then(({ createInprocResolverWorker }) => createInprocResolverWorker({',
    '        bundleDir: BUNDLE_DIR,',
    '        runtime: opts.runtime ?? buildRuntime(opts.hiddenSkills),',
    '        catalogs: opts.catalogs ?? [CATALOG],',
    "        harness: 'openclaw',",
    '        deadlineMs: opts.deadlineMs ?? 200,',
    '        preWarm: opts.preWarm ?? true,',
    '        ...(opts.env ? { env: opts.env } : {}),',
    '      }));',
    '    }',
    '    return _innerPromise;',
    '  };',
    '  if (opts.preWarm !== false) void ensureInner().catch(() => {});',
    '  return {',
    '    async resolve(...args) { return (await ensureInner()).resolve(...args); },',
    '    async recordActivation(...args) { return (await ensureInner()).recordActivation(...args); },',
    '    async readSkill(...args) { return (await ensureInner()).readSkill(...args); },',
    '    async resetSession(...args) { return (await ensureInner()).resetSession(...args); },',
    '    async logEvent(...args) { return (await ensureInner()).logEvent(...args); },',
    '    async selfTest(...args) { return (await ensureInner()).selfTest(...args); },',
    '    async close() { if (!_innerPromise) return; const w = await _innerPromise.catch(() => null); if (w) await w.close(); },',
    '  };',
    '}',
    '',
    'export async function selfTest(sampleMessage = "make a QR code", opts = {}) {',
    '  const client = createResolverClient({ preWarm: true, deadlineMs: opts.deadlineMs ?? 2000, env: opts.env });',
    '  try {',
    '    return await client.selfTest(sampleMessage, { deadlineMs: opts.deadlineMs ?? 2000 });',
    '  } finally {',
    '    await client.close();',
    '  }',
    '}',
    '',
  ].join('\n');

  const indexJs = [
    "import fs from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "import {",
    "  BUNDLE_DIR,",
    "  BUNDLE_SHA256,",
    "  CATALOG,",
    "  CONFIG_PATH,",
    "  GSKILLS_HOME,",
    "  SKILLS_DIR,",
    "  STATE_DIR,",
    "  STATE_ROOT,",
    "  VAULT_ROOT,",
    "  buildRuntime,",
    "  createResolverClient,",
    "  resolveCallerScope,",
    "  selfTest,",
    "} from '" + '.' + "/worker.js';",
    '',
    "export { BUNDLE_DIR, BUNDLE_SHA256, CATALOG, CONFIG_PATH, GSKILLS_HOME, SKILLS_DIR, STATE_DIR, STATE_ROOT, selfTest };",
    '',
    'const MAX_READ_BYTES = ' + OPENCLAW_READ_MAX_BYTES + ';',
    'const GSKILLS_COMMAND_RE = /(?<![\\w@/.~-])gskills (?:add|check|doctor|follow|guard|lesson|level|link-brain|migrate|mine|more|origin|propose|reconcile|remove|rollback|sets|skills|status|sync|telemetry|unfollow|uninstall|updates|upgrade)(?![\\w-])/;',
    'const MAX_SESSION_CACHE = 512;',
    'function pathsDisjointFromVault(hostPath, vaultRoot) {',
    '  if (typeof hostPath !== "string" || !hostPath.trim()) return true;',
    '  try {',
    '    const realHost = fs.existsSync(hostPath) ? fs.realpathSync(hostPath) : path.resolve(hostPath);',
    '    const realVault = fs.existsSync(vaultRoot) ? fs.realpathSync(vaultRoot) : path.resolve(vaultRoot);',
    '    const relVaultInHost = path.relative(realHost, realVault);',
    '    const vaultEscapesHost = relVaultInHost === ".." || relVaultInHost.startsWith(".." + path.sep) || path.isAbsolute(relVaultInHost);',
    '    if (!vaultEscapesHost) return false;',
    '    const relHostInVault = path.relative(realVault, realHost);',
    '    const hostEscapesVault = relHostInVault === ".." || relHostInVault.startsWith(".." + path.sep) || path.isAbsolute(relHostInVault);',
    '    return hostEscapesVault;',
    '  } catch {',
    '    return false;',
    '  }',
    '}',
    'function extractBindHostPath(entry) {',
    '  if (typeof entry !== "string") return null;',
    '  const trimmed = entry.trim();',
    '  if (!trimmed) return null;',
    '  const idx = trimmed.indexOf(":");',
    '  const hostPart = idx >= 0 ? trimmed.slice(0, idx) : trimmed;',
    '  return hostPart.trim() || null;',
    '}',
    'export function isVaultOsIsolated(agentId, openclawCfg, ctx = {}, vaultRoot = VAULT_ROOT) {',
    '  const agentEntry = findAgentConfig(openclawCfg, agentId);',
    '  const defaults = openclawCfg?.agents?.defaults ?? {};',
    '  const agentSandbox = agentEntry?.sandbox && typeof agentEntry.sandbox === "object" ? agentEntry.sandbox : null;',
    '  const defaultSandbox = defaults?.sandbox && typeof defaults.sandbox === "object" ? defaults.sandbox : null;',
    '  const sandboxMode = agentSandbox?.mode ?? defaultSandbox?.mode ?? null;',
    '  // Fail closed: workspaceOnly or denying the read tool alone does NOT isolate an unsandboxed',
    '  // same-UID agent process (which may still run exec/process tools). Require verified OS sandbox.',
    '  const isSandboxed = Boolean(ctx?.sandboxed === true || sandboxMode === "all" || sandboxMode === "strict");',
    '  if (!isSandboxed) return false;',
    '  const wsAccess = String(agentSandbox?.workspaceAccess ?? defaultSandbox?.workspaceAccess ?? "").trim().toLowerCase();',
    '  if (wsAccess === "host") return false;',
    '  const ws = ctx?.fsPolicy?.root || ctx?.workspaceDir || agentEntry?.workspace || defaults?.workspace || "";',
    '  if (ws && !pathsDisjointFromVault(ws, vaultRoot)) return false;',
    '  const bindLists = [',
    '    agentSandbox?.docker?.binds,',
    '    agentSandbox?.binds,',
    '    defaultSandbox?.docker?.binds,',
    '    defaultSandbox?.binds,',
    '    ctx?.sandboxBinds,',
    '  ];',
    '  for (const list of bindLists) {',
    '    if (list === undefined || list === null) continue;',
    '    if (!Array.isArray(list)) return false;',
    '    for (const raw of list) {',
    '      const hostPath = extractBindHostPath(raw);',
    '      if (!hostPath || !pathsDisjointFromVault(hostPath, vaultRoot)) return false;',
    '    }',
    '  }',
    '  return true;',
    '}',
    'function scrubPluginError(text) {',
    '  let s = String(text ?? "");',
    '  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]");',
    '  s = s.replace(/\\b(Bearer\\s+)[^\\s"\x27;,)}\\]]+/gi, "$1[REDACTED]");',
    '  s = s.replace(/\\b((?:api[_-]?key|token|secret|password)\\s*[:=]\\s*)[^\\s"\x27;,)}\\]]+/gi, "$1[REDACTED]");',
    '  return s;',
    '}',
    'function toolErrorResponse(code, error, hint) {',
    '  const payload = {',
    '    error: scrubPluginError(error),',
    '    code,',
    '    hint: scrubPluginError(hint),',
    '    side_effects: "none",',
    '    retry: "none",',
    '  };',
    '  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], details: { ok: false, ...payload } };',
    '}',
    "const GBRAIN_PLUGIN_FILE = path.join(STATE_DIR, 'gbrain', 'gbrain-skill-resolver', 'index.js');",
    "const GSKILLS_STATE_FILE = path.join(GSKILLS_HOME, 'state.json');",
    "const GROUP_SESSION_RE = /:(?:group|channel|room|broadcast|guild|supergroup):/i;",
    '',
    'const fileCache = new Map();',
    'function readCachedText(filePath) {',
    '  try {',
    '    const st = fs.statSync(filePath);',
    '    if (!st.isFile()) return null;',
    '    const prev = fileCache.get(filePath);',
    '    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return prev.text;',
    "    const text = fs.readFileSync(filePath, 'utf8');",
    '    fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, text });',
    '    return text;',
    '  } catch {',
    '    fileCache.delete(filePath);',
    '    return null;',
    '  }',
    '}',
    '',
    'function readCachedJson(filePath) {',
    '  const text = readCachedText(filePath);',
    '  if (text === null) return null;',
    '  const prev = fileCache.get(filePath);',
    '  if (prev && Object.prototype.hasOwnProperty.call(prev, "parsed")) return prev.parsed;',
    '  let parsed = null;',
    '  try { parsed = JSON.parse(text); } catch { parsed = null; }',
    '  if (prev) prev.parsed = parsed;',
    '  return parsed;',
    '}',
    '',
    'function readCachedJsonState(filePath) {',
    '  try {',
    '    fs.lstatSync(filePath);',
    '  } catch (err) {',
    '    fileCache.delete(filePath);',
    '    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {',
    '      return { status: "missing", doc: null, reason: null };',
    '    }',
    '    return { status: "unreadable", doc: null, reason: "unreadable_gbrain_state" };',
    '  }',
    '  let st;',
    '  try {',
    '    st = fs.statSync(filePath);',
    '  } catch {',
    '    fileCache.delete(filePath);',
    '    return { status: "unreadable", doc: null, reason: "unreadable_gbrain_state" };',
    '  }',
    '  if (!st.isFile()) {',
    '    fileCache.delete(filePath);',
    '    return { status: "unreadable", doc: null, reason: "unreadable_gbrain_state" };',
    '  }',
    '  const prev = fileCache.get(filePath);',
    '  let entry = prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size ? prev : null;',
    '  if (!entry) {',
    '    try {',
    '      const text = fs.readFileSync(filePath, "utf8");',
    '      entry = { mtimeMs: st.mtimeMs, size: st.size, text };',
    '      fileCache.set(filePath, entry);',
    '    } catch {',
    '      fileCache.delete(filePath);',
    '      return { status: "unreadable", doc: null, reason: "unreadable_gbrain_state" };',
    '    }',
    '  }',
    '  if (!Object.prototype.hasOwnProperty.call(entry, "parsedOk")) {',
    '    try {',
    '      const parsed = JSON.parse(entry.text);',
    '      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {',
    '        entry.parsed = parsed;',
    '        entry.parsedOk = true;',
    '      } else {',
    '        entry.parsed = null;',
    '        entry.parsedOk = false;',
    '      }',
    '    } catch {',
    '      entry.parsed = null;',
    '      entry.parsedOk = false;',
    '    }',
    '  }',
    '  if (!entry.parsedOk) {',
    '    return { status: "corrupt", doc: null, reason: "corrupt_gbrain_state" };',
    '  }',
    '  return { status: "ok", doc: entry.parsed, reason: null };',
    '}',
    '',
    'function loadEffectiveOpenclawConfig(apiConfig, filePath) {',
    '  if (apiConfig && typeof apiConfig === "object" && !Array.isArray(apiConfig)) {',
    '    return { ok: true, doc: apiConfig };',
    '  }',
    '  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });',
    '  if (!st) return { ok: true, doc: {} };',
    '  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, doc: null, reason: "non_regular_config" };',
    '  const text = readCachedText(filePath);',
    '  if (text === null) return { ok: false, doc: null, reason: "unreadable_config" };',
    String.raw`  if (/["']?\$include["']?\s*:/.test(text)) {`,
    '    return { ok: false, doc: null, reason: "unresolved_include_config" };',
    '  }',
    '  const parsed = readCachedJson(filePath);',
    '  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {',
    '    return { ok: false, doc: null, reason: "unparseable_config" };',
    '  }',
    '  return { ok: true, doc: parsed };',
    '}',
    '',
    'const dirListCache = new Map();',
    'function listKnownSkillIds(skillsDir, gskillsState) {',
    '  const ids = new Set();',
    '  if (gskillsState && gskillsState.skills && typeof gskillsState.skills === "object") {',
    '    for (const k of Object.keys(gskillsState.skills)) ids.add(k);',
    '  }',
    '  try {',
    '    const st = fs.statSync(skillsDir);',
    '    const prev = dirListCache.get(skillsDir);',
    '    if (prev && prev.mtimeMs === st.mtimeMs) {',
    '      for (const k of prev.names) ids.add(k);',
    '    } else {',
    '      const names = [];',
    '      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {',
    '        if (ent.isDirectory() && !ent.name.startsWith(".")) names.push(ent.name);',
    '      }',
    '      dirListCache.set(skillsDir, { mtimeMs: st.mtimeMs, names });',
    '      for (const k of names) ids.add(k);',
    '    }',
    '  } catch {}',
    '  return [...ids];',
    '}',
    '',
    'function parseGbrainResolverHome(stateDir = STATE_DIR) {',
    "  const file = path.join(stateDir, 'gbrain', 'gbrain-skill-resolver', 'index.js');",
    '  const text = readCachedText(file);',
    '  if (text === null) {',
    '    if (fs.existsSync(path.dirname(file))) return { installed: true, unreadable: true, home: null, statePath: null };',
    '    return { installed: false, unreadable: false, home: null, statePath: null };',
    '  }',
    String.raw`  const lines = text.split('\n').filter((l) => /^const HOME\s*=/.test(l));`,
    String.raw`  const m = lines.length === 1 ? lines[0].match(/^const HOME = ("(?:[^"\\\u0000-\u001f]|\\.)*");\s*$/) : null;`,
    '  let home = null;',
    '  try { home = m ? JSON.parse(m[1]) : null; } catch {}',
    "  if (typeof home !== 'string' || !path.isAbsolute(home)) {",
    '    return { installed: true, unreadable: true, home: null, statePath: null };',
    '  }',
    "  const statePath = path.join(home, 'openclaw-skill-resolver.json');",
    '  return { installed: true, unreadable: false, home, statePath };',
    '}',
    '',
    'export function checkGbrainLiveMode(agentId, stateDir = STATE_DIR) {',
    '  const rh = parseGbrainResolverHome(stateDir);',
    '  if (!rh.installed) return { active: false, mode: null, gbrainHome: null };',
    '  if (rh.unreadable || !rh.statePath) return { active: true, mode: "live", gbrainHome: null, reason: "unreadable_gbrain_plugin" };',
    '  const stateRes = readCachedJsonState(rh.statePath);',
    '  if (stateRes.status === "missing") return { active: false, mode: "off", gbrainHome: rh.home };',
    '  if (stateRes.status !== "ok") {',
    '    return { active: true, mode: "live", gbrainHome: rh.home, reason: stateRes.reason || "corrupt_gbrain_state" };',
    '  }',
    '  const doc = stateRes.doc;',
    '  const agents = doc.agents && typeof doc.agents === "object" && !Array.isArray(doc.agents) ? doc.agents : null;',
    '  const key = typeof agentId === "string" && agentId ? agentId : "main";',
    '  const agentMode = agents?.[key]?.mode ?? agents?.["*"]?.mode ?? doc.mode ?? "off";',
    '  return { active: agentMode === "live", mode: String(agentMode), gbrainHome: rh.home };',
    '}',
    '',
    'function findAgentConfig(openclawCfg, agentId) {',
    '  const list = Array.isArray(openclawCfg?.agents?.list) ? openclawCfg.agents.list : [];',
    '  const entries = openclawCfg?.agents?.entries && typeof openclawCfg.agents.entries === "object" && !Array.isArray(openclawCfg.agents.entries) ? openclawCfg.agents.entries : null;',
    '  if (!agentId) {',
    '    const fromList = list.find((a) => a?.default === true || a?.id === "main") ?? list[0] ?? null;',
    '    if (fromList) return fromList;',
    '    if (entries) {',
    '      const vals = Object.entries(entries).map(([id, cfg]) => (cfg && typeof cfg === "object" ? { id, ...cfg } : null)).filter(Boolean);',
    '      return vals.find((a) => a.default === true || a.id === "main") ?? vals[0] ?? null;',
    '    }',
    '    return null;',
    '  }',
    '  const fromList = list.find((a) => a && a.id === agentId) ?? null;',
    '  if (fromList) return fromList;',
    '  if (entries && Object.prototype.hasOwnProperty.call(entries, agentId)) {',
    '    const cfg = entries[agentId];',
    '    if (cfg && typeof cfg === "object") return { id: agentId, ...cfg };',
    '  }',
    '  return null;',
    '}',
    '',
    'function hasToolDenied(toolsCfg, toolName) {',
    '  const deny = Array.isArray(toolsCfg?.deny) ? toolsCfg.deny : [];',
    '  return deny.some((entry) => typeof entry === "string" && entry.trim().toLowerCase() === toolName);',
    '}',
    '',
    'export function computeAgentReadRoot(agentId, openclawCfg, ctx = {}) {',
    '  const agentEntry = findAgentConfig(openclawCfg, agentId);',
    '  const defaults = openclawCfg?.agents?.defaults ?? {};',
    '  const sandboxMode = agentEntry?.sandbox?.mode ?? defaults?.sandbox?.mode ?? null;',
    '  const isSandboxed = Boolean(ctx?.sandboxed === true || sandboxMode === "all" || sandboxMode === "strict");',
    '  const readDenied = hasToolDenied(agentEntry?.tools, "read") || hasToolDenied(openclawCfg?.tools, "read");',
    '  if (isSandboxed || readDenied) {',
    "    return { path_reads: 'none', readRoot: '' };",
    '  }',
    '  const workspaceOnly = Boolean(',
    '    ctx?.fsPolicy?.workspaceOnly === true ||',
    '    agentEntry?.tools?.fs?.workspaceOnly === true ||',
    '    openclawCfg?.tools?.fs?.workspaceOnly === true,',
    '  );',
    '  if (workspaceOnly) {',
    '    const ws = ctx?.fsPolicy?.root || ctx?.workspaceDir || agentEntry?.workspace || defaults?.workspace || "";',
    "    return { path_reads: 'workspace', readRoot: typeof ws === 'string' ? ws : '' };",
    '  }',
    "  return { path_reads: 'any', readRoot: undefined };",
    '}',
    '',
    'function collectOwnerSenderIds(openclawCfg, pluginCfg) {',
    '  const ids = new Set();',
    '  const sources = [',
    '    pluginCfg?.owner_sender_ids,',
    '    openclawCfg?.commands?.ownerAllowFrom,',
    '    openclawCfg?.session?.ownerSenderIds,',
    '    openclawCfg?.agents?.defaults?.ownerSenderIds,',
    '  ];',
    '  for (const list of sources) {',
    '    if (!Array.isArray(list)) continue;',
    '    for (const raw of list) {',
    '      if (typeof raw === "string" || typeof raw === "number") {',
    '        const s = String(raw).trim();',
    '        if (s && s !== "*") ids.add(s);',
    '      }',
    '    }',
    '  }',
    '  return ids;',
    '}',
    '',
    'const PER_SENDER_DM_SCOPES = new Set(["per-peer", "per-channel-peer", "per-account-channel-peer"]);',
    'function hasIsolatedDmScope(openclawCfg, agentId) {',
    '  const dmScope = typeof openclawCfg?.session?.dmScope === "string" && openclawCfg.session.dmScope.trim()',
    '    ? openclawCfg.session.dmScope.trim()',
    '    : "main";',
    '  if (!PER_SENDER_DM_SCOPES.has(dmScope)) return false;',
    '  const bindings = Array.isArray(openclawCfg?.bindings) ? openclawCfg.bindings : [];',
    '  for (const b of bindings) {',
    '    if (!b || typeof b !== "object") return false;',
    '    if (typeof b.agentId === "string" && agentId && b.agentId !== agentId) continue;',
    '    if (b.session === undefined || b.session === null) continue;',
    '    const bd = typeof b.session === "object" ? b.session.dmScope : b.session;',
    '    if (typeof b.session === "object" && (bd === undefined || bd === null)) continue;',
    '    if (typeof bd !== "string" || typeof b.session !== "object" || !PER_SENDER_DM_SCOPES.has(bd.trim())) return false;',
    '  }',
    '  return true;',
    '}',
    '',
    'export function sessionClassOf(event, ctx, openclawCfg, pluginCfg = {}) {',
    '  if (ctx?.memoryAudience?.kind === "conversation") return "others";',
    '  if (ctx?.senderIsOwner === false || event?.senderIsOwner === false) return "others";',
    '  const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : (typeof event?.sessionKey === "string" ? event.sessionKey : "");',
    '  if (sessionKey && GROUP_SESSION_RE.test(sessionKey)) return "others";',
    '  if (ctx?.memoryAudience?.kind === "owner-private") return "owner";',
    '  const provider = String(ctx?.messageProvider ?? ctx?.channelId ?? "").trim().toLowerCase();',
    '  if (ctx?.oneShotCliRun === true || provider === "cli" || provider === "local") return "owner";',
    '  const agentId = typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId : "main";',
    '  // Fail closed on shared DM sessions (session.dmScope: main or shared binding):',
    '  // OpenClaw shares history across senders on a main session, so owner-only skills',
    '  // must not be loaded into a shared session.',
    '  if (!hasIsolatedDmScope(openclawCfg, agentId)) return "others";',
    '  const senderRaw = ctx?.senderId ?? ctx?.requesterSenderId ?? event?.senderId ?? null;',
    '  const senderId = senderRaw != null && String(senderRaw).trim() ? String(senderRaw).trim() : null;',
    '  const ownerIds = collectOwnerSenderIds(openclawCfg, pluginCfg);',
    '  if (ctx?.senderIsOwner === true) return "owner";',
    '  if (senderId && ownerIds.size > 0 && ownerIds.has(senderId)) return "owner";',
    '  return "others";',
    '}',
    '',
    'function resolveAgentPolicy(agentId, openclawCfg, gskillsState) {',
    '  const disabled = Array.isArray(gskillsState?.disabled_skills) ? gskillsState.disabled_skills.filter((s) => typeof s === "string" && s) : [];',
    '  const agentEntry = findAgentConfig(openclawCfg, agentId);',
    '  const authorizedIds = Array.isArray(agentEntry?.skills)',
    '    ? agentEntry.skills.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())',
    '    : null;',
    '  return { hidden: disabled, authorizedIds };',
    '}',
    '',
    'function extractPreviousUserMessage(messages) {',
    '  if (!Array.isArray(messages) || messages.length < 2) return undefined;',
    '  let seenCurrent = false;',
    '  for (let i = messages.length - 1; i >= 0; i--) {',
    '    const m = messages[i];',
    '    if (!m || typeof m !== "object" || m.role !== "user") continue;',
    '    let text = "";',
    '    if (typeof m.content === "string") text = m.content;',
    '    else if (Array.isArray(m.content)) {',
    '      text = m.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join(" ");',
    '    }',
    '    text = text.trim();',
    '    if (!text) continue;',
    '    if (!seenCurrent) { seenCurrent = true; continue; }',
    '    return text.slice(0, 1000);',
    '  }',
    '  return undefined;',
    '}',
    '',
    'export function createPluginHandlers(opts = {}) {',
    '  const pluginCfg = opts.pluginConfig && typeof opts.pluginConfig === "object" ? opts.pluginConfig : {};',
    '  const apiConfig = opts.openclawConfig && typeof opts.openclawConfig === "object" ? opts.openclawConfig : null;',
    '  const excluded = new Set(Array.isArray(pluginCfg.excludedAgentIds) ? pluginCfg.excludedAgentIds.filter((s) => typeof s === "string") : []);',
    '  const env = opts.env ?? process.env;',
    '  const stateDir = opts.stateDir ?? STATE_DIR;',
    '  const configPath = opts.configPath ?? CONFIG_PATH;',
    '  const gskillsStateFile = opts.gskillsStateFile ?? GSKILLS_STATE_FILE;',
    '  const skillsDir = opts.skillsDir ?? SKILLS_DIR;',
    '  const client = opts.client ?? createResolverClient({ preWarm: opts.preWarm ?? true, env });',
    '  const sessionAudience = new Map();',
    '',
    '  const rememberAudience = (key, audience) => {',
    '    if (!key) return;',
    '    if (sessionAudience.size >= MAX_SESSION_CACHE) {',
    '      const first = sessionAudience.keys().next().value;',
    '      if (first !== undefined) sessionAudience.delete(first);',
    '    }',
    '    sessionAudience.set(key, audience);',
    '  };',
    '',
    '  const isKillSwitchOn = () => String((opts.env ?? process.env).GSKILLS_RESOLVER ?? "").trim().toLowerCase() === "off";',
    '',
    '  async function pausedNotice(event, ctx) {',
    '    const agentId = typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId : "main";',
    '    if (isKillSwitchOn() || excluded.has(agentId)) return null;',
    '    try {',
    '      const config = opts.currentConfig?.() ?? loadEffectiveOpenclawConfig(apiConfig, configPath).doc;',
    '      const mod = await import(pathToFileURL(path.join(GSKILLS_HOME, "app", "hooks", "openclaw-paused.mjs")).href);',
    '      return mod.takePausedNotice(GSKILLS_HOME, { event, ctx, config, env });',
    '    } catch {',
    '      return null;',
    '    }',
    '  }',
    '',
    '  async function beforePromptBuild(event, ctx = {}) {',
    '    const skills = await suggestSkills(event, ctx);',
    '    const notice = await pausedNotice(event, ctx);',
    '    return notice ? { appendContext: [skills?.appendContext, notice].filter(Boolean).join("\\n") } : skills;',
    '  }',
    '',
    '  async function suggestSkills(event, ctx) {',
    '    if (isKillSwitchOn()) return undefined;',
    '    const agentId = typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId : "main";',
    '    if (excluded.has(agentId)) return undefined;',
    '    const gbrain = checkGbrainLiveMode(agentId, stateDir);',
    '    if (gbrain.active) {',
    '      await client.logEvent({',
    '        ts: new Date().toISOString(),',
    "        harness: 'openclaw',",
    "        event: 'before_prompt_build',",
    "        outcome: 'skipped_gbrain_active',",
    '        agent_id: agentId,',
    '        ...(gbrain.reason ? { reason: gbrain.reason } : {}),',
    '      }).catch(() => {});',
    '      return undefined;',
    '    }',
    '    // OpenClaw before_prompt_build contract: explicit empty currentUserMessage means no textual turn (never fall back to prompt/history).',
    '    const rawPrompt = typeof event?.currentUserMessage === "string"',
    '      ? event.currentUserMessage',
    '      : (typeof event?.prompt === "string" ? event.prompt : "");',
    '    const message = rawPrompt.trim();',
    '    if (!message) return undefined;',
    '    const cfgRes = loadEffectiveOpenclawConfig(apiConfig, configPath);',
    '    if (!cfgRes.ok) {',
    '      await client.logEvent({',
    '        ts: new Date().toISOString(),',
    "        harness: 'openclaw',",
    "        event: 'before_prompt_build',",
    "        outcome: 'skipped_unreadable_config',",
    '        agent_id: agentId,',
    '        reason: cfgRes.reason,',
    '      }).catch(() => {});',
    '      return undefined;',
    '    }',
    '    const ocCfg = cfgRes.doc;',
    '    const gskillsState = readCachedJson(gskillsStateFile) ?? {};',
    '    const audience = sessionClassOf(event, ctx, ocCfg, pluginCfg);',
    '    const sid = ctx?.sessionId || ctx?.sessionKey || "default";',
    '    rememberAudience(ctx?.sessionKey || ctx?.sessionId || null, audience);',
    '    const readRootInfo = computeAgentReadRoot(agentId, ocCfg, ctx);',
    '    const policy = resolveAgentPolicy(agentId, ocCfg, gskillsState);',
    '    const allowedSet = policy.authorizedIds ? new Set(policy.authorizedIds) : null;',
    '    if (allowedSet && allowedSet.size === 0) return undefined;',
    '    const hiddenSet = new Set(policy.hidden);',
    '    if (allowedSet) {',
    '      for (const id of listKnownSkillIds(skillsDir, gskillsState)) {',
    '        if (!allowedSet.has(id)) hiddenSet.add(id);',
    '      }',
    '    }',
    '    const prevMsg = extractPreviousUserMessage(event?.messages);',
    '    const turnInput = {',
    '      message,',
    '      ...(prevMsg ? { previous_user_message: prevMsg } : {}),',
    '      session_id: sid,',
    "      harness: 'openclaw',",
    '    };',
    '    const isOwner = audience === "owner";',
    '    const actorId = typeof (ctx?.senderId ?? event?.senderId ?? ctx?.userId ?? event?.userId) === "string" ? String(ctx?.senderId ?? event?.senderId ?? ctx?.userId ?? event?.userId).trim() : "";',
    '    const loadHint = isOwner ? undefined : "Load: gskills_read({id}).";',
    '    const osVaultMediated = isVaultOsIsolated(agentId, ocCfg, ctx, VAULT_ROOT);',
    '    const wsDir = typeof ctx?.workspaceDir === "string" ? ctx.workspaceDir : "";',
    '    const callerScope = await resolveCallerScope(wsDir, { env, hostMediated: osVaultMediated, ownerPrivate: isOwner }).then((r) => r.scope).catch(() => ({ lessons_enabled: false }));',
    '    let res = null;',
    '    if (!allowedSet) {',
    '      res = await client.resolve(turnInput, {',
    '        deadlineMs: 200,',
    '        readRoot: readRootInfo.readRoot,',
    '        audience,',
    '        allowOptInHint: isOwner,',
    '        ...(actorId ? { actorId } : {}),',
    '        callerScope,',
    '        hidden: [...hiddenSet],',
    '        pathRouted: true,',
    '        ...(loadHint ? { loadHint } : {}),',
    '      });',
    '    } else {',
    '      let cleanCandidate = false;',
    '      for (let attempt = 0; attempt < 3; attempt++) {',
    '        const probe = await client.resolve(turnInput, {',
    '          deadlineMs: attempt === 0 ? 200 : 100,',
    '          readRoot: readRootInfo.readRoot,',
    '          audience,',
    '          callerScope,',
    '          hidden: [...hiddenSet],',
    '          pathRouted: true,',
    '          ...(loadHint ? { loadHint } : {}),',
    '          shadow: true,',
    '        });',
    '        if (probe.failedOpen) return undefined;',
    '        if (!probe.block) {',
    '          cleanCandidate = true;',
    '          break;',
    '        }',
    '        const disallowed = (probe.suggestions ?? []).map((s) => s.id).filter((id) => !allowedSet.has(id));',
    '        if (disallowed.length === 0) {',
    '          cleanCandidate = true;',
    '          break;',
    '        }',
    '        for (const id of disallowed) hiddenSet.add(id);',
    '      }',
    '      if (!cleanCandidate) return undefined;',
    '      res = await client.resolve(turnInput, {',
    '        deadlineMs: 100,',
    '        readRoot: readRootInfo.readRoot,',
    '        audience,',
    '        allowOptInHint: isOwner,',
    '        ...(actorId ? { actorId } : {}),',
    '        callerScope,',
    '        hidden: [...hiddenSet],',
    '        pathRouted: true,',
    '        ...(loadHint ? { loadHint } : {}),',
    '      });',
    '    }',
    '    if (!res || res.failedOpen || !res.block) return undefined;',
    '    if (allowedSet && (res.suggestions ?? []).some((s) => !allowedSet.has(s.id))) return undefined;',
    '    const finalBlock = isOwner ? res.block : res.block.replace(/ path: "(?:[^"\\\\]|\\\\.)*"/g, "");',
    '    return { appendContext: finalBlock.replace(/^Load: .*gskills_read\\(\\{id\\}\\)\\./gm, "$& Not skills_read.") };',
    '  }',
    '',
    '  async function afterToolCall(event, ctx = {}) {',
    '    if (isKillSwitchOn()) return;',
    '    if (event?.error) return;',
    '    const toolName = String(event?.toolName ?? ctx?.toolName ?? "").trim().toLowerCase();',
    '    if (toolName !== "read" && toolName !== "read_file") return;',
    '    const params = event?.params && typeof event.params === "object" ? event.params : {};',
    '    const filePath = params.file_path ?? params.path ?? params.filePath ?? "";',
    '    if (typeof filePath !== "string" || !filePath.trim()) return;',
    '    const agentId = typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId : "main";',
    '    if (excluded.has(agentId)) return;',
    '    const cfgRes = loadEffectiveOpenclawConfig(apiConfig, configPath);',
    '    if (!cfgRes.ok) return;',
    '    const ocCfg = cfgRes.doc;',
    '    const gskillsState = readCachedJson(gskillsStateFile) ?? {};',
    '    const policy = resolveAgentPolicy(agentId, ocCfg, gskillsState);',
    '    const directAud = sessionClassOf(event, ctx, ocCfg, pluginCfg);',
    '    const actCacheKey = ctx?.sessionKey || ctx?.sessionId || null;',
    '    const cachedAud = actCacheKey ? sessionAudience.get(actCacheKey) : undefined;',
    '    const actAudience = directAud === "owner" && cachedAud !== "others" ? "owner" : "others";',
    '    const rawActSender = ctx?.senderId ?? event?.senderId ?? ctx?.userId ?? event?.userId;',
    '    const actActorId = typeof rawActSender === "string" && rawActSender.trim() ? rawActSender.trim() : undefined;',
    '    await client.recordActivation(',
    '      {',
    '        filePath,',
    '        cwd: ctx?.workspaceDir,',
    '        sessionId: ctx?.sessionId || ctx?.sessionKey,',
    '        ...(actActorId ? { actorId: actActorId } : {}),',
    '        isError: false,',
    '      },',
    '      {',
    '        catalogs: [CATALOG],',
    '        hiddenIds: policy.hidden,',
    '        audience: actAudience,',
    '        ...(policy.authorizedIds ? { authorizedIds: policy.authorizedIds } : {}),',
    '      },',
    '    );',
    '  }',
    '',
    '  async function handleSessionReset(event, ctx = {}) {',
    '    const keys = [ctx?.sessionId, ctx?.sessionKey, event?.previousSessionId].filter((s) => typeof s === "string" && s.trim());',
    '    for (const k of keys) {',
    '      sessionAudience.delete(k);',
    '      await client.resetSession(k).catch(() => {});',
    '    }',
    '  }',
    '',
    '  // Plain "gskills" can run another install on this computer. For a skill that uses the command, names this one\'s.',
    '  // Like the skill folder, a home that isn\'t ~/.gskills or ~/.gskills-<name> is shown to the owner only.',
    '  async function commandLine(content, audience) {',
    '    if (!GSKILLS_COMMAND_RE.test(content)) return null;',
    '    try {',
    '      const util = await import(pathToFileURL(path.join(GSKILLS_HOME, "app", "lib", "install", "util.mjs")).href);',
    '      if (util.plainCommandIsOurs(util.gskillsPaths({ ...env, GSKILLS_HOME }), env)) return null;',
    '    } catch {}',
    '    const name = path.relative(env.HOME || os.homedir(), GSKILLS_HOME);',
    '    const standard = /^\\.gskills(?:-[A-Za-z0-9._-]+)?$/.test(name);',
    '    if (!standard && audience !== "owner") return "Plain `gskills` can run another GSkills install on this computer. Run `gskills status` first, and go on only if it lists openclaw. If not, change nothing and tell the user to ask the owner.";',
    '    const quote = (s) => (/^[\\w./@:=+-]+$/.test(s) ? s : "\'" + s.replace(/\'/g, "\'\\\\\'\'") + "\'");',
    '    const home = (rest) => (standard ? "~/" + name + rest : quote(GSKILLS_HOME + rest));',
    '    return "Wherever this skill says `gskills`, run `" + home("/bin/gskills") + "`. Plain `gskills` can run another install on this computer."',
    '      + (content.includes("GSKILLS_HOME") ? " Use " + home("") + " as GSKILLS_HOME." : "");',
    '  }',
    '',
    '  async function executeGskillsRead(params, toolCtx = {}) {',
    '    const cfgRes = loadEffectiveOpenclawConfig(apiConfig, configPath);',
    '    if (!cfgRes.ok) {',
    '      return toolErrorResponse(',
    '        "GSKILLS_READ_POLICY_UNAVAILABLE",',
    '        "Cannot verify OpenClaw agent skill policy from unreadable or $include config (" + cfgRes.reason + ").",',
    '        "Ensure OpenClaw passes effective api.config or fix JSON syntax in " + configPath + ".",',
    '      );',
    '    }',
    '    const ocCfg = cfgRes.doc;',
    '    const gskillsState = readCachedJson(gskillsStateFile) ?? {};',
    '    const agentId = typeof toolCtx?.agentId === "string" && toolCtx.agentId ? toolCtx.agentId : "main";',
    '    if (excluded.has(agentId)) {',
    '      return toolErrorResponse(',
    '        "GSKILLS_READ_AGENT_EXCLUDED",',
    "        'gskills resolver is excluded for agent ' + JSON.stringify(agentId) + '.',",
    '        "Remove this agent id from plugins.entries.gskills-skill-resolver.config.excludedAgentIds to enable gskills_read.",',
    '      );',
    '    }',
    '    const directAud = sessionClassOf(null, toolCtx, ocCfg, pluginCfg);',
    '    const cacheKey = toolCtx?.sessionKey || toolCtx?.sessionId || null;',
    '    const cachedAud = cacheKey ? sessionAudience.get(cacheKey) : undefined;',
    '    // Fail closed: if either direct tool context or cached turn context is others, enforce others.',
    '    const audience = directAud === "owner" && cachedAud !== "others" ? "owner" : "others";',
    '    const osVaultMediated = isVaultOsIsolated(agentId, ocCfg, toolCtx, VAULT_ROOT);',
    '    const wsDir = typeof toolCtx?.workspaceDir === "string" ? toolCtx.workspaceDir : "";',
    '    const callerScope = await resolveCallerScope(wsDir, { env, hostMediated: osVaultMediated, ownerPrivate: audience === "owner" }).then((r) => r.scope).catch(() => ({ lessons_enabled: false }));',
    '    const policy = resolveAgentPolicy(agentId, ocCfg, gskillsState);',
    '    const readRes = await client.readSkill({',
    '      id: params?.id,',
    '      allowedRoot: skillsDir,',
    '      audience,',
    '      callerScope,',
    '      hidden: policy.hidden,',
    '      ...(policy.authorizedIds ? { authorizedIds: policy.authorizedIds } : {}),',
    '      maxBytes: MAX_READ_BYTES,',
    '      sessionId: toolCtx?.sessionId || toolCtx?.sessionKey,',
    '      ...(typeof (toolCtx?.senderId ?? toolCtx?.userId) === "string" && String(toolCtx?.senderId ?? toolCtx?.userId).trim() ? { actorId: String(toolCtx?.senderId ?? toolCtx?.userId).trim() } : {}),',
    '    });',
    '    if (!readRes.ok) {',
    '      return toolErrorResponse(readRes.code, readRes.error, readRes.hint);',
    '    }',
    '    // The skill\'s scripts sit next to SKILL.md. The standard location, written from ~, names nobody, so any session may see it.',
    '    // Any other location is a local path, and those are the owner\'s business only.',
    '    const command = await commandLine(readRes.content, audience);',
    '    let text = command ? command + "\\n\\n" + readRes.content : readRes.content;',
    '    if (typeof readRes.path === "string") {',
    '      try {',
    '        const folder = path.relative(fs.realpathSync(skillsDir), path.dirname(readRes.path));',
    '        if (folder && !folder.startsWith("..") && !path.isAbsolute(folder)) {',
    '          const full = path.join(skillsDir, folder);',
    '          const standard = full.startsWith(path.join(env.HOME || os.homedir(), ".gskills") + path.sep);',
    '          const shown = standard ? "~" + full.slice((env.HOME || os.homedir()).length) : audience === "owner" ? full : null;',
    '          if (shown) text = "Skill folder: " + shown + "\\n\\n" + text;',
    '        }',
    '      } catch {}',
    '    }',
    '    return {',
    '      content: [{ type: "text", text }],',
    '      details: {',
    '        ok: true,',
    '        id: readRes.id,',
    '        bytes: readRes.bytes,',
    '        activated: readRes.activated,',
    '        // OpenClaw Code Mode hands the model only details, so the text has to be here too.',
    '        content: text,',
    '        ...(readRes.rev ? { rev: readRes.rev } : {}),',
    '        ...(readRes.content_sha256 ? { content_sha256: readRes.content_sha256 } : {}),',
    '      },',
    '    };',
    '  }',
    '',
    '  // The OpenClaw prompt loads skills with skills_read, which only knows its own list. When it has no skill of',
    '  // that name and this agent may use the gskills one, its error names the tool that opens it.',
    '  function redirectSkillsRead(event, ctx = {}) {',
    '    if (isKillSwitchOn() || event?.isError !== true) return undefined;',
    '    const args = event.toolName === "dispatch_action" ? (event.args?.id === "skills_read" ? event.args.args : null) : event.args;',
    '    const name = args?.name;',
    '    if (typeof name !== "string" || args.relativePath !== undefined || args.relative_path !== undefined) return undefined;',
    '    const text = (event.result?.content ?? []).map((c) => (c?.type === "text" ? c.text : "")).join("\\n").replace(/\\\\/g, "");',
    '    if (!text.includes("Skill " + JSON.stringify(name) + " is not available")) return undefined;',
    '    const agentId = typeof ctx?.agentId === "string" && ctx.agentId ? ctx.agentId : "main";',
    '    const cfgRes = loadEffectiveOpenclawConfig(apiConfig, configPath);',
    '    if (excluded.has(agentId) || !cfgRes.ok) return undefined;',
    '    const gskillsState = readCachedJson(gskillsStateFile) ?? {};',
    '    const policy = resolveAgentPolicy(agentId, cfgRes.doc, gskillsState);',
    '    if (policy.hidden.includes(name) || (policy.authorizedIds && !policy.authorizedIds.includes(name))) return undefined;',
    '    if (!listKnownSkillIds(skillsDir, gskillsState).includes(name)) return undefined;',
    '    const hint = "skills_read cannot open " + JSON.stringify(name) + " because it is a GSkills skill. Load it now with gskills_read(" + JSON.stringify({ id: name }) + ").";',
    '    return { result: { ...event.result, content: [{ type: "text", text: hint }] } };',
    '  }',
    '',
    '  return {',
    '    client,',
    '    beforePromptBuild,',
    '    redirectSkillsRead,',
    '    afterToolCall,',
    '    handleSessionReset,',
    '    executeGskillsRead,',
    '    close: () => client.close(),',
    '  };',
    '}',
    '',
    'export default {',
    '  id: ' + JSON.stringify(OPENCLAW_RESOLVER_PLUGIN_ID) + ',',
    "  name: 'gskills skill resolver',",
    "  description: 'Offline @gskills/core v4 pre-turn skill resolver for standalone OpenClaw',",
    '  register(api) {',
    '    const handlers = createPluginHandlers({ pluginConfig: api.pluginConfig, openclawConfig: api.config, currentConfig: () => api.runtime?.config?.current?.() });',
    "    api.on('before_prompt_build', handlers.beforePromptBuild);",
    "    api.on('after_tool_call', handlers.afterToolCall);",
    "    api.on('after_compaction', handlers.handleSessionReset);",
    "    api.on('before_reset', handlers.handleSessionReset);",
    '    api.registerTool(',
    '      (toolCtx) => ({',
    "        name: 'gskills_read',",
    "        label: 'Read gskills SKILL.md',",
    "        description: 'Read an authorized gskills SKILL.md by exact skill id from <relevant_skills>.',",
    '        parameters: {',
    "          type: 'object',",
    '          properties: {',
    "            id: { type: 'string', description: 'Exact skill id listed in <relevant_skills>' },",
    '          },',
    "          required: ['id'],",
    '          additionalProperties: false,',
    '        },',
    '        async execute(_toolCallId, params) {',
    '          return await handlers.executeGskillsRead(params, toolCtx);',
    '        },',
    '      }),',
    "      { name: 'gskills_read', optional: false },",
    '    );',
    "    api.registerAgentToolResultMiddleware?.(handlers.redirectSkillsRead, { matcher: ['skills_read', 'dispatch_action'] });",
    '  },',
    '};',
    '',
  ].join('\n');

  return {
    'package.json': pkgJson,
    'openclaw.plugin.json': manifestJson,
    'worker.js': workerJs,
    'index.js': indexJs,
  };
}

const isTildePath = (raw) => raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\');
const isRelativeConfigPath = (raw) => !isTildePath(raw) && !path.isAbsolute(raw);

function resolveAbsoluteOrTildeOpenclawPath(raw, env = process.env) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || isRelativeConfigPath(trimmed)) return null;
  const ocHome = openclaw.openclawHome(env);
  const expanded = trimmed === '~' ? ocHome : isTildePath(trimmed) ? path.join(ocHome, trimmed.slice(2)) : trimmed;
  return path.resolve(expanded);
}

function safeLstat(filePath) {
  try { return { ok: true, stat: fs.lstatSync(filePath) }; } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { ok: true, stat: null };
    return { ok: false, code: e?.code ?? 'IO_ERROR' };
  }
}

function safeStat(filePath) {
  try { return { ok: true, stat: fs.statSync(filePath) }; } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { ok: true, stat: null };
    return { ok: false, code: e?.code ?? 'IO_ERROR' };
  }
}

function safeReaddir(dirPath) {
  try { return { ok: true, entries: fs.readdirSync(dirPath, { withFileTypes: true }) }; } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { ok: true, entries: [] };
    return { ok: false, code: e?.code ?? 'IO_ERROR' };
  }
}

function canonicalLeafPath(targetPath) {
  const abs = path.resolve(targetPath);
  const lst = safeLstat(abs);
  if (lst.ok && lst.stat?.isSymbolicLink()) {
    return path.join(openclaw.realPath(path.dirname(abs)), path.basename(abs));
  }
  return openclaw.realPath(abs);
}

function matchesOurPluginDir(absPath, pluginDirReal) {
  return canonicalLeafPath(absPath) === pluginDirReal || openclaw.realPath(absPath) === pluginDirReal;
}

export const listsPluginDir = (loadPaths, env, pluginDirReal) => Array.isArray(loadPaths) && loadPaths.some((p) => {
  const abs = resolveAbsoluteOrTildeOpenclawPath(p, env);
  return Boolean(abs) && matchesOurPluginDir(abs, pluginDirReal);
});

function hasMatchingOrRelativeLoadPath(loadPaths, env, pluginDirReal) {
  return Array.isArray(loadPaths) && loadPaths.some((p) => {
    if (typeof p !== 'string' || !p.trim()) return false;
    const abs = resolveAbsoluteOrTildeOpenclawPath(p.trim(), env);
    return !abs || matchesOurPluginDir(abs, pluginDirReal);
  });
}

function readOpenclawPluginManifestBounded(dirPath) {
  const manifestPath = path.join(dirPath, 'openclaw.plugin.json');
  const res = readRegularFileBounded(manifestPath, { maxBytes: OPENCLAW_READ_MAX_BYTES, encoding: 'utf8' });
  if (!res.ok) return (res.reason === 'missing' || res.code === 'ENOTDIR') ? { status: 'missing', manifestPath } : { status: 'unreadable', reason: res.reason, manifestPath };
  try {
    const parsed = JSON.parse(res.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'unreadable', reason: 'invalid_json', manifestPath };
    if (typeof parsed.id !== 'string' || !parsed.id.trim()) return { status: 'unreadable', reason: 'missing_id', manifestPath };
    return { status: 'ok', id: parsed.id, manifest: parsed, manifestPath };
  } catch {
    return { status: 'unreadable', reason: 'invalid_json', manifestPath };
  }
}

function foreignPluginFix(action, reg, pluginId) {
  const where = reg.foreignPath ? (' at ' + reg.foreignPath) : '';
  if (action === 'preflight') {
    return 'Inspect your separate "' + pluginId + '" plugin' + where + ' and keep it if you still use it (or move/rename it yourself before re-running install.mjs --harness openclaw), or pass --openclaw-workspace <dir> for the zero-config stdin meta-skill.';
  }
  return 'Inspect and keep your separate "' + pluginId + '" plugin' + where + '; only re-run with --force if you intentionally want gskills to overwrite or unregister that separate plugin\'s OpenClaw registration.';
}

function unverifiablePluginFix(action, reg, pluginId, configPath) {
  const cfgHint = configPath || 'openclaw.json';
  const forceNote = action === 'preflight' ? '' : ' Only pass --force if you have verified no separate "' + pluginId + '" plugin will be overwritten.';
  if (reg.reason === 'config_unreadable') return 'Fix readability or JSON syntax in ' + cfgHint + ' and retry.' + forceNote;
  if (reg.timedOut) return 'OpenClaw CLI timed out while verifying "' + pluginId + '" ownership; retry once OpenClaw responds, or inspect with "openclaw plugins inspect ' + pluginId + ' --runtime --json".' + forceNote;
  if (reg.reason === 'openclaw_missing') return 'Put openclaw on PATH so gskills can verify who owns "' + pluginId + '" in ' + cfgHint + ', then retry.' + forceNote;
  return 'Verify ownership of "' + pluginId + '" in ' + cfgHint + ' (check unreadable/symlinked plugin manifests or run "openclaw plugins inspect ' + pluginId + ' --runtime --json"), then retry.' + forceNote;
}

function unverifiablePluginReason(reg, pluginId, configPath) {
  const cfgHint = configPath || 'openclaw.json';
  if (reg.reason === 'config_unreadable') return 'Cannot read OpenClaw config ' + cfgHint + ' to verify "' + pluginId + '" ownership: ' + (reg.detail || 'unreadable config');
  if (reg.timedOut) return 'OpenClaw CLI timed out while verifying "' + pluginId + '" ownership; refusing to assume ownership without verification.';
  if (reg.reason === 'openclaw_missing') return 'openclaw CLI is not on PATH to verify who owns the unattributed "' + pluginId + '" registration in ' + cfgHint + '.';
  return 'Cannot verify ownership of OpenClaw plugin "' + pluginId + '" (' + (reg.detail || reg.reason || 'unverifiable registration') + ').';
}

function scanPluginSubdirEntry(childPath, displayPath, rawParent, pluginDirReal, pluginId, state, { isRelative = false, isExtensions = false } = {}) {
  const lst = safeLstat(childPath);
  if (!lst.ok) { state.hardUnverifiable.push({ path: childPath, reason: lst.code || 'permission_denied' }); return 'unreadable'; }
  if (!lst.stat) return 'missing';
  const baseName = path.basename(childPath);
  const nameMatches = baseName === pluginId || baseName.startsWith(pluginId + '.');
  if (lst.stat.isSymbolicLink()) {
    const st = safeStat(childPath);
    if (!st.ok) { state.hardUnverifiable.push({ path: childPath, reason: st.code || 'symlink_stat_error' }); return 'unreadable'; }
    if (!st.stat) {
      if (nameMatches || isExtensions) state.hardUnverifiable.push({ path: childPath, reason: isExtensions ? 'extensions_dangling_symlink' : 'nested_dangling_symlink' });
      return 'unreadable';
    }
    if (!st.stat.isDirectory()) {
      if (nameMatches) state.hardUnverifiable.push({ path: childPath, reason: 'non_directory_load_path' });
      return 'missing';
    }
  } else if (!lst.stat.isDirectory()) {
    if (nameMatches) state.hardUnverifiable.push({ path: childPath, reason: 'non_directory_load_path' });
    return 'missing';
  }
  const childReal = openclaw.realPath(childPath);
  if (matchesOurPluginDir(childPath, pluginDirReal)) {
    if (!isExtensions) {
      if (isRelative) state.cliRelativeCandidates.push({ path: rawParent, reason: 'relative_load_path' });
      else state.oursLoadPaths.push(rawParent);
    }
    return 'ours';
  }
  const mf = readOpenclawPluginManifestBounded(childReal);
  if (mf.status === 'ok' && mf.id === pluginId) {
    if (isExtensions) state.foreignExtPath ??= displayPath;
    else state.foreignLoadPath ??= displayPath;
    return 'foreign';
  }
  if (mf.status === 'unreadable') {
    state.hardUnverifiable.push({ path: childPath, reason: 'manifest_' + mf.reason, manifestPath: mf.manifestPath });
    return 'unreadable';
  }
  return mf.status;
}

function scanLoadPathDir(dirReal, rawPath, pluginDirReal, pluginId, state, { isRelative = false } = {}) {
  const mf = readOpenclawPluginManifestBounded(dirReal);
  if (mf.status === 'ok') {
    if (mf.id === pluginId) {
      if (dirReal !== pluginDirReal) state.foreignLoadPath ??= rawPath;
      else if (isRelative) state.cliRelativeCandidates.push({ path: rawPath, reason: 'relative_load_path' });
    }
    return mf.status;
  }
  if (mf.status === 'unreadable') {
    state.hardUnverifiable.push({ path: rawPath, reason: 'manifest_' + mf.reason, manifestPath: mf.manifestPath });
    return 'unreadable';
  }
  const rd = safeReaddir(dirReal);
  if (!rd.ok) {
    state.hardUnverifiable.push({ path: rawPath, reason: rd.code || 'permission_denied' });
    return 'unreadable';
  }
  let status = 'missing';
  for (const ent of rd.entries) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const childPath = path.join(dirReal, ent.name);
    const st = scanPluginSubdirEntry(childPath, path.join(rawPath, ent.name), rawPath, pluginDirReal, pluginId, state, { isRelative });
    if (st === 'foreign' || st === 'ours' || st === 'unreadable') status = st;
  }
  return status;
}

/**
 * Single fail-closed 4-state detector for OpenClaw plugin registration:
 * returns verdict: 'ours' | 'foreign' | 'unverifiable' | 'none'.
 */
export function inspectOpenclawPluginRegistration({
  env = process.env,
  stateDir,
  pluginDir,
  pluginId = OPENCLAW_RESOLVER_PLUGIN_ID,
  cfg = null,
  bin = undefined,
  timeout = OPENCLAW_CLI_TIMEOUT_MS,
  probeCliWhenConfigMissing = false,
  probeCli = false,
} = {}) {
  const resolvedStateDir = stateDir ?? openclaw.openclawStateDir(env);
  const pluginDirReal = canonicalLeafPath(pluginDir);
  const cfgRes = cfg ?? readOpenclawConfigDoc(env, resolvedStateDir, { sections: ['plugins'] });

  const base = {
    pluginId, pluginDirReal, stateDir: resolvedStateDir, timedOut: false, notFound: false,
    foreignPath: null, oursPath: null, source: 'config', pointsAtOurs: false,
    hasEntry: false, hasInstall: false, hasConfigPresence: false,
    oursLoadPaths: [], canonicalAliases: [], entry: null, install: null, loadPaths: [], allow: null,
    cfg: cfgRes, cliInspect: null,
  };
  if (cfgRes.error) return { ...base, verdict: 'unverifiable', reason: 'config_unreadable', detail: cfgRes.error };

  const doc = cfgRes.doc ?? {};
  const entriesMap = doc.plugins?.entries && typeof doc.plugins.entries === 'object' && !Array.isArray(doc.plugins.entries) ? doc.plugins.entries : null;
  const installsMap = doc.plugins?.installs && typeof doc.plugins.installs === 'object' && !Array.isArray(doc.plugins.installs) ? doc.plugins.installs : null;
  const entry = entriesMap && Object.prototype.hasOwnProperty.call(entriesMap, pluginId) && entriesMap[pluginId] != null ? entriesMap[pluginId] : null;
  const install = installsMap && Object.prototype.hasOwnProperty.call(installsMap, pluginId) && installsMap[pluginId] != null ? installsMap[pluginId] : null;
  const hasEntry = entry !== null;
  const hasInstall = install !== null;
  const loadPaths = Array.isArray(doc.plugins?.load?.paths) ? doc.plugins.load.paths : [];
  const allow = Array.isArray(doc.plugins?.allow) ? doc.plugins.allow : null;

  let installPointsAtOurs = false;
  let installOursPath = null;
  let foreignInstallPath = null;
  let relativeInstallPath = null;
  let unattributedInstall = false;

  if (hasInstall) {
    const recPaths = typeof install === 'object' && !Array.isArray(install)
      ? [install.installPath, install.sourcePath].filter((p) => typeof p === 'string' && p.trim())
      : [];
    if (!recPaths.length) {
      unattributedInstall = true;
    } else {
      for (const rawP of recPaths) {
        const trimmed = rawP.trim();
        if (isRelativeConfigPath(trimmed)) { relativeInstallPath ??= trimmed; continue; }
        const absInst = resolveAbsoluteOrTildeOpenclawPath(trimmed, env);
        if (matchesOurPluginDir(absInst, pluginDirReal)) { installPointsAtOurs = true; installOursPath ??= rawP; }
        else foreignInstallPath ??= rawP;
      }
    }
  }

  const scan = { oursLoadPaths: [], canonicalAliases: [], foreignLoadPath: null, foreignExtPath: null, hardUnverifiable: [], cliRelativeCandidates: [] };

  for (const rawPath of loadPaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    const trimmed = rawPath.trim();
    if (isRelativeConfigPath(trimmed)) {
      const nameMatchesPlugin = path.normalize(trimmed).split(/[\\/]+/).filter(Boolean).includes(pluginId);
      const seenCand = new Set();
      for (const baseDir of [resolvedStateDir, process.cwd()].filter(Boolean)) {
        const cand = path.resolve(baseDir, trimmed);
        if (seenCand.has(cand)) continue;
        seenCand.add(cand);
        const lstRes = safeLstat(cand);
        if (!lstRes.ok) { scan.hardUnverifiable.push({ path: rawPath, reason: lstRes.code || 'permission_denied' }); continue; }
        if (!lstRes.stat) continue;
        if (lstRes.stat.isSymbolicLink()) {
          const stRes = safeStat(cand);
          if (!stRes.ok) { scan.hardUnverifiable.push({ path: rawPath, reason: stRes.code || 'relative_symlink_error' }); continue; }
          if (!stRes.stat) { scan.hardUnverifiable.push({ path: rawPath, reason: 'relative_symlink_dangling' }); continue; }
          if (!stRes.stat.isDirectory()) {
            if (nameMatchesPlugin) scan.hardUnverifiable.push({ path: rawPath, reason: 'relative_non_directory' });
            continue;
          }
          scanLoadPathDir(openclaw.realPath(cand), rawPath, pluginDirReal, pluginId, scan, { isRelative: true });
        } else if (lstRes.stat.isDirectory()) {
          scanLoadPathDir(openclaw.realPath(cand), rawPath, pluginDirReal, pluginId, scan, { isRelative: true });
        } else if (nameMatchesPlugin) {
          scan.hardUnverifiable.push({ path: rawPath, reason: 'relative_non_directory' });
        }
      }
      if (!scan.foreignLoadPath && !scan.cliRelativeCandidates.some((c) => c.path === rawPath)) {
        scan.cliRelativeCandidates.push({ path: rawPath, reason: 'relative_load_path' });
      }
      continue;
    }

    const abs = resolveAbsoluteOrTildeOpenclawPath(trimmed, env);
    const dirLst = safeLstat(abs);
    if (!dirLst.ok) { scan.hardUnverifiable.push({ path: rawPath, reason: dirLst.code || 'permission_denied' }); continue; }
    if (dirLst.stat?.isSymbolicLink()) {
      const stRes = safeStat(abs);
      if (!stRes.ok) { scan.hardUnverifiable.push({ path: rawPath, reason: stRes.code || 'symlink_stat_error' }); continue; }
      if (!stRes.stat) {
        if (path.basename(abs) === pluginId || trimmed.includes(pluginId)) scan.hardUnverifiable.push({ path: rawPath, reason: 'dangling_symlink' });
        continue;
      }
      if (!stRes.stat.isDirectory()) {
        const baseName = path.basename(abs);
        if (baseName === pluginId || baseName.startsWith(pluginId + '.')) {
          scan.hardUnverifiable.push({ path: rawPath, reason: 'non_directory_load_path' });
        }
        continue;
      }
    } else if (dirLst.stat && !dirLst.stat.isDirectory()) {
      const baseName = path.basename(abs);
      if (baseName === pluginId || baseName.startsWith(pluginId + '.')) {
        scan.hardUnverifiable.push({ path: rawPath, reason: 'non_directory_load_path' });
      }
      continue;
    }
    if (matchesOurPluginDir(abs, pluginDirReal)) {
      scan.oursLoadPaths.push(rawPath);
      if (rawPath !== pluginDirReal) scan.canonicalAliases.push(rawPath);
      continue;
    }
    if (dirLst.stat) scanLoadPathDir(openclaw.realPath(abs), rawPath, pluginDirReal, pluginId, scan);
  }

  if (resolvedStateDir) {
    const extRoot = path.join(resolvedStateDir, 'extensions');
    const extRootLst = safeLstat(extRoot);
    if (!extRootLst.ok) scan.hardUnverifiable.push({ path: extRoot, reason: extRootLst.code || 'permission_denied' });
    else if (extRootLst.stat) {
      const extRootStat = extRootLst.stat.isSymbolicLink() ? safeStat(extRoot) : { ok: true, stat: extRootLst.stat };
      if (!extRootStat.ok) scan.hardUnverifiable.push({ path: extRoot, reason: extRootStat.code || 'extensions_stat_error' });
      else if (extRootStat.stat?.isDirectory()) {
        const rd = safeReaddir(extRoot);
        if (!rd.ok) scan.hardUnverifiable.push({ path: extRoot, reason: rd.code || 'permission_denied' });
        else {
          for (const ent of rd.entries) {
            if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
            const childPath = path.join(extRoot, ent.name);
            scanPluginSubdirEntry(childPath, childPath, extRoot, pluginDirReal, pluginId, scan, { isExtensions: true });
          }
        }
      }
    }
  }

  const pointsAtOurs = Boolean(installPointsAtOurs || scan.oursLoadPaths.length > 0);
  const foreignPath = foreignInstallPath ?? scan.foreignLoadPath ?? scan.foreignExtPath ?? null;
  const foreignSource = foreignInstallPath ? 'plugins.installs' : (scan.foreignLoadPath ? 'plugins.load.paths' : (scan.foreignExtPath ? 'extensions_dir' : null));
  const common = {
    ...base, oursPath: installOursPath ?? scan.oursLoadPaths[0] ?? null, pointsAtOurs,
    hasEntry, hasInstall, hasConfigPresence: Boolean(hasEntry || hasInstall || pointsAtOurs || foreignPath),
    oursLoadPaths: scan.oursLoadPaths, canonicalAliases: scan.canonicalAliases,
    entry, install, loadPaths: [...loadPaths], allow,
  };
  const ret = (verdict, extra = {}) => ({ ...common, verdict, ...extra });

  if (foreignPath) return ret('foreign', { reason: 'foreign_registration', detail: 'Registered at ' + foreignPath + ' via ' + foreignSource, foreignPath, source: foreignSource });
  if (scan.hardUnverifiable.length) return ret('unverifiable', { reason: scan.hardUnverifiable[0].reason, detail: scan.hardUnverifiable.map((u) => u.path + ' (' + u.reason + ')').join('; '), source: 'plugins.load.paths' });

  const needsCliProbe = Boolean(probeCli || relativeInstallPath || scan.cliRelativeCandidates.length || ((hasEntry || hasInstall) && !pointsAtOurs) || unattributedInstall || (!cfgRes.exists && probeCliWhenConfigMissing));
  if (needsCliProbe) {
    const resolvedBin = bin !== undefined ? bin : which('openclaw', env);
    if (!resolvedBin) {
      if (!cfgRes.exists && probeCliWhenConfigMissing && !hasEntry && !hasInstall && !relativeInstallPath && !scan.cliRelativeCandidates.length) return ret('none', { reason: 'not_registered', detail: null });
      return ret('unverifiable', { reason: 'openclaw_missing', detail: 'openclaw CLI is not on PATH', source: 'cli' });
    }
    const insp = inspectOpenclawPlugin(resolvedBin, env, { timeout, pluginId });
    if (insp.timedOut) return ret('unverifiable', { reason: 'cli_timeout', detail: 'openclaw plugins inspect timed out', timedOut: true, source: 'cli', cliInspect: insp });
    if (insp.ok && insp.found) {
      if (typeof insp.rootDir === 'string' && insp.rootDir.trim()) {
        const absCli = resolveAbsoluteOrTildeOpenclawPath(insp.rootDir, env);
        if (!absCli) return ret('unverifiable', { reason: 'cli_relative_root_dir', detail: 'openclaw plugins inspect returned relative rootDir: ' + insp.rootDir, source: 'cli', cliInspect: insp });
        return matchesOurPluginDir(absCli, pluginDirReal)
          ? ret('ours', { reason: 'verified_by_cli', detail: null, oursPath: insp.rootDir, pointsAtOurs: true, source: 'cli', cliInspect: insp })
          : ret('foreign', { reason: 'foreign_cli_registration', detail: 'Registered at ' + insp.rootDir + ' via openclaw CLI', foreignPath: insp.rootDir, source: 'cli', cliInspect: insp });
      }
      return ret('unverifiable', { reason: 'cli_missing_root_dir', detail: 'openclaw plugins inspect omitted rootDir for "' + pluginId + '"', source: 'cli', cliInspect: insp });
    }
    if (!insp.ok && insp.notFound) {
      return pointsAtOurs
        ? ret('ours', { reason: 'verified_config', detail: null, source: installPointsAtOurs ? 'plugins.installs' : 'plugins.load.paths', cliInspect: insp })
        : ret('none', { reason: 'cli_not_found', detail: insp.reason ?? 'not_found', notFound: true, source: 'cli', cliInspect: insp });
    }
    return ret('unverifiable', { reason: 'cli_error', detail: insp.reason ?? 'openclaw plugins inspect failed', source: 'cli', cliInspect: insp });
  }

  return pointsAtOurs
    ? ret('ours', { reason: 'verified_config', detail: null, source: installPointsAtOurs ? 'plugins.installs' : 'plugins.load.paths' })
    : ret('none', { reason: 'not_registered', detail: null });
}

/**
 * Preflight OpenClaw config before installing gskills-skill-resolver:
 * - Refuses if gskills-skill-resolver is in plugins.deny (GSKILLS_OPENCLAW_PLUGIN_DENIED).
 * - Refuses if a foreign plugin with the same ID is registered (GSKILLS_PLUGIN_CONFLICT) or
 *   ownership cannot be verified (GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED).
 * - Reads plugins.allow (NEVER creating it when absent/empty!) and plugins.load.paths aliases.
 */
export function preflightOpenclawPlugin(paths, env, stateDir, { openclawVersion = 'unknown', probeCli = false, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
  const pluginDir = pluginDirFor(paths);
  assertNoSymlinkSegments(paths.gskills, pluginDir, {
    code: 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
    side: 'none',
    context: { step: 'preflight', openclaw_version: openclawVersion, plugin_dir: pluginDir },
  });
  const pluginDirReal = openclaw.realPath(pluginDir);
  const cfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
  if (cfg.error) {
    throw new GskillsError('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', 'Cannot read OpenClaw config ' + cfg.path + ': ' + cfg.error, {
      side: 'none',
      context: { step: 'preflight', openclaw_version: openclawVersion, plugin_dir: pluginDirReal, stderr: cfg.error },
      fix: 'Fix the JSON syntax in ' + cfg.path + ' and re-run install.mjs --harness openclaw.',
    });
  }
  const doc = cfg.doc ?? {};
  const deny = Array.isArray(doc.plugins?.deny) ? doc.plugins.deny : [];
  if (deny.includes(OPENCLAW_RESOLVER_PLUGIN_ID)) {
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_DENIED',
      'OpenClaw plugins.deny explicitly blocks "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" in ' + cfg.path + '.',
      {
        side: 'none',
        context: { step: 'preflight', openclaw_version: openclawVersion, plugin_dir: pluginDirReal, stderr: '' },
        fix: 'Remove "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" from plugins.deny in ' + cfg.path + ', or use --openclaw-workspace <dir> for the zero-config meta-skill.',
      },
    );
  }

  const reg = inspectOpenclawPluginRegistration({ env, stateDir, pluginDir: pluginDirReal, cfg, timeout, probeCli });
  if (reg.verdict === 'foreign') {
    throw new GskillsError(
      'GSKILLS_PLUGIN_CONFLICT',
      'OpenClaw already has another plugin with id "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" registered at ' + reg.foreignPath + ' (expected ' + pluginDirReal + ').',
      {
        side: 'none',
        retries: 0,
        context: {
          step: 'preflight',
          openclaw_version: openclawVersion,
          plugin_dir: pluginDirReal,
          foreign_path: reg.foreignPath,
          source: reg.source,
          verdict: 'foreign',
        },
        fix: foreignPluginFix('preflight', reg, OPENCLAW_RESOLVER_PLUGIN_ID),
      },
    );
  }
  if (reg.verdict === 'unverifiable') {
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      unverifiablePluginReason(reg, OPENCLAW_RESOLVER_PLUGIN_ID, cfg.path),
      {
        side: 'none',
        retries: reg.timedOut ? 2 : 0,
        context: {
          step: 'preflight',
          openclaw_version: openclawVersion,
          plugin_dir: pluginDirReal,
          verdict: 'unverifiable',
          reason: reg.reason,
          timed_out: Boolean(reg.timedOut),
          stderr: reg.detail ?? '',
        },
        fix: unverifiablePluginFix('preflight', reg, OPENCLAW_RESOLVER_PLUGIN_ID, cfg.path),
      },
    );
  }

  const alreadyRegistered = reg.verdict === 'ours';
  const priorAllow = Array.isArray(doc.plugins?.allow) ? [...doc.plugins.allow] : null;
  const needsAllowAppend = Boolean(priorAllow && priorAllow.length > 0 && !priorAllow.includes(OPENCLAW_RESOLVER_PLUGIN_ID));
  const entryBefore = reg.entry;
  const priorEnabled = entryBefore && typeof entryBefore === 'object' && typeof entryBefore.enabled === 'boolean' ? entryBefore.enabled : null;
  const priorAllowConversationAccess = entryBefore && typeof entryBefore === 'object' && typeof entryBefore.hooks?.allowConversationAccess === 'boolean'
    ? entryBefore.hooks.allowConversationAccess
    : null;

  return {
    configPath: cfg.path,
    configExists: cfg.exists,
    pluginDir,
    pluginDirReal,
    registrationVerdict: reg.verdict,
    alreadyRegistered,
    priorEnabled,
    priorAllowConversationAccess,
    priorAllow,
    needsAllowAppend,
    priorLoadPaths: [...reg.loadPaths],
    canonicalAliases: [...reg.canonicalAliases],
    entryBefore,
    installBefore: reg.install,
  };
}

/**
 * Stage the 4 plugin files atomically with mode 0o644 under
 * <GSKILLS_HOME>/plugins/openclaw/gskills-skill-resolver/.
 */
export function stageOpenclawPlugin(paths, env, { stateDir, stateRoot = null, bundle, gskillsVersion = '0.0.0', openclawVersion = 'unknown', priorRec = null, force = false, progress = null }) {
  const pluginDir = pluginDirFor(paths);
  assertNoSymlinkSegments(paths.gskills, pluginDir, {
    code: 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
    side: 'none',
    context: { step: 'stage', openclaw_version: openclawVersion, plugin_dir: pluginDir },
  });
  const dirLst = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
  if (dirLst && !dirLst.isDirectory()) {
    throw new GskillsError('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', 'Refusing to stage OpenClaw plugin into non-directory ' + pluginDir + '.', {
      side: 'none',
      context: { step: 'stage', openclaw_version: openclawVersion, plugin_dir: pluginDir },
      fix: 'Remove ' + pluginDir + ' and re-run install.mjs --harness openclaw.',
    });
  }
  const gskillsHomeReal = openclaw.realPath(paths.gskills);
  const skillsDirReal = openclaw.realPath(paths.skills);
  const stateRootReal = openclaw.realPath(stateRoot ?? gskillsStateRoot(env, paths.home));
  const bundleDirReal = fs.realpathSync(bundle.dir);
  const stateDirReal = openclaw.realPath(stateDir);
  const configPath = openclaw.openclawConfigPath(env, stateDir);
  const pluginDirExpectedReal = dirLst ? fs.realpathSync(pluginDir) : openclaw.realPath(pluginDir);

  const files = renderOpenclawPluginFiles({
    gskillsHome: gskillsHomeReal,
    skillsDir: skillsDirReal,
    stateRoot: stateRootReal,
    bundleDir: bundleDirReal,
    bundleSha256: bundle.sha256,
    stateDir: stateDirReal,
    configPath,
    catalog: 'openclaw-user',
    gskillsVersion,
  });

  // Preflight symlink safety + ownership/digest validation for ALL 4 destinations before modifying any file
  const recordedDigests = priorRec?.plugin_file_digests && typeof priorRec.plugin_file_digests === 'object'
    ? priorRec.plugin_file_digests
    : null;
  const modifiedFiles = [];
  for (const name of OPENCLAW_PLUGIN_FILES) {
    const dest = path.join(pluginDirExpectedReal, name);
    assertNoSymlinkSegments(paths.gskills, dest, {
      code: 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      side: 'none',
      context: { step: 'stage', openclaw_version: openclawVersion, plugin_dir: pluginDirExpectedReal },
    });
    const destLst = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!destLst) continue;
    if (!destLst.isFile()) {
      throw new GskillsError('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', 'Refusing to overwrite non-regular file ' + dest + ' while staging OpenClaw plugin.', {
        side: 'none',
        context: { step: 'stage', openclaw_version: openclawVersion, plugin_dir: pluginDirExpectedReal, path: dest },
        fix: 'Remove ' + dest + ' and re-run install.mjs --harness openclaw.',
      });
    }
    if (!force) {
      const actualDigest = sha256(fs.readFileSync(dest));
      const targetDigest = sha256(files[name]);
      const expectedDigest = recordedDigests?.[name];
      const matchesRecorded = typeof expectedDigest === 'string' && actualDigest === expectedDigest;
      const matchesTarget = actualDigest === targetDigest;
      if (!matchesRecorded && !matchesTarget && !progress?.wrote(dest, actualDigest)) {
        modifiedFiles.push(dest);
      }
    }
  }
  if (modifiedFiles.length > 0) {
    throw new GskillsError(
      'GSKILLS_PLUGIN_CONFLICT',
      'Existing OpenClaw plugin file(s) were modified locally or are unowned: ' + modifiedFiles.join(', ') + '; refusing to overwrite without --force.',
      {
        side: 'none',
        context: { step: 'stage', openclaw_version: openclawVersion, plugin_dir: pluginDirExpectedReal, modified_files: modifiedFiles },
        fix: 'Revert or back up your edits in ' + pluginDirExpectedReal + ', or re-run with --force to replace them.',
      },
    );
  }

  fs.mkdirSync(pluginDir, { recursive: true, mode: 0o755 });
  const pluginDirReal = fs.realpathSync(pluginDir);

  const fileDigests = {};
  progress?.willWrite(Object.fromEntries(OPENCLAW_PLUGIN_FILES.map((name) => [path.join(pluginDirReal, name), sha256(files[name])])));
  for (const name of OPENCLAW_PLUGIN_FILES) {
    const dest = path.join(pluginDirReal, name);
    writeFileAtomic(dest, files[name], 0o644);
    try { fs.chmodSync(dest, 0o644); } catch {}
    fileDigests[name] = sha256(files[name]);
  }

  return {
    pluginDir,
    pluginDirReal,
    files,
    fileDigests,
    dirDigest: pathDigest(pluginDirReal),
  };
}

/**
 * Verify that every file in the staged OpenClaw plugin directory is a regular
 * file (never a symlink) and matches its recorded digests (fail closed on
 * user modifications or tampering).
 */
export function verifyOpenclawPluginOwnership(pluginDir, rec = null) {
  const lst = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
  if (!lst) return { exists: false, ok: true, modifiedFiles: [], unsafeSymlinks: [] };
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { exists: true, ok: false, modifiedFiles: [], unsafeSymlinks: [pluginDir], reason: 'not_a_directory' };
  }
  const recordedDigests = rec?.plugin_file_digests && typeof rec.plugin_file_digests === 'object'
    ? rec.plugin_file_digests
    : null;
  const modifiedFiles = [];
  const unsafeSymlinks = [];
  const entries = fs.readdirSync(pluginDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const managedSet = new Set(recordedDigests ? Object.keys(recordedDigests) : OPENCLAW_PLUGIN_FILES);

  for (const ent of entries) {
    const full = path.join(pluginDir, ent.name);
    const est = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!est || est.isSymbolicLink() || !est.isFile()) {
      unsafeSymlinks.push(full);
      continue;
    }
    if (!managedSet.has(ent.name)) {
      if (isManagedOrphanTempName(ent.name)) continue;
      modifiedFiles.push(full);
      continue;
    }
    if (recordedDigests) {
      const actual = sha256(fs.readFileSync(full));
      if (actual !== recordedDigests[ent.name]) {
        modifiedFiles.push(full);
      }
    }
  }
  // If no recorded digests were stored (e.g., partial/legacy state), require a valid manifest matching our ID
  if (!recordedDigests) {
    const mfPath = path.join(pluginDir, 'openclaw.plugin.json');
    try {
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      if (mf?.id !== OPENCLAW_RESOLVER_PLUGIN_ID) {
        modifiedFiles.push(mfPath);
      }
    } catch {
      modifiedFiles.push(mfPath);
    }
  }
  return {
    exists: true,
    ok: modifiedFiles.length === 0 && unsafeSymlinks.length === 0,
    modifiedFiles,
    unsafeSymlinks,
  };
}

function canonicalizeLoadPaths(bin, env, stateDir, pluginDirReal, { openclawVersion, timeout = OPENCLAW_CLI_TIMEOUT_MS }) {
  const cfg = readOpenclawConfigDoc(env, stateDir);
  const pathsList = Array.isArray(cfg.doc?.plugins?.load?.paths) ? cfg.doc.plugins.load.paths : [];
  if (!pathsList.length) return { changed: false, removedAliases: [] };
  const next = [];
  const removedAliases = [];
  let seenCanonical = false;
  for (const raw of pathsList) {
    if (typeof raw !== 'string') { next.push(raw); continue; }
    const abs = resolveAbsoluteOrTildeOpenclawPath(raw, env);
    if (!abs) { next.push(raw); continue; }
    const rp = openclaw.realPath(abs);
    if (rp === pluginDirReal) {
      if (raw !== pluginDirReal) removedAliases.push(raw);
      if (!seenCanonical) {
        next.push(pluginDirReal);
        seenCanonical = true;
      }
    } else {
      next.push(raw);
    }
  }
  if (JSON.stringify(next) === JSON.stringify(pathsList)) return { changed: false, removedAliases: [] };
  runOpenclawCli(bin, ['config', 'set', 'plugins.load.paths', JSON.stringify(next), '--json'], {
    env,
    step: 'canonicalize_load_paths',
    openclawVersion,
    pluginDir: pluginDirReal,
    timeout,
    errorCode: 'GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED',
    side: 'partial',
  });
  return { changed: true, removedAliases };
}

/**
 * Full staged install + CLI registration + Guardrail #2 timeout reconciliation +
 * Node selfTest() verification for OpenClaw gskills-skill-resolver plugin.
 */
export async function installOpenclawPlugin(paths, env, {
  stateDir,
  stateRoot = null,
  bundle,
  progress = null,
  priorState = null,
  gskillsVersion = '0.0.0',
  openclawVersion = 'unknown',
  force = false,
  dryRun = false,
  log = () => {},
  verifySampleMessage = 'make a QR code',
  timeout = OPENCLAW_CLI_TIMEOUT_MS,
} = {}) {
  const bin = which('openclaw', env);
  if (!bin) {
    throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'openclaw is not on PATH; cannot install the linked gskills-skill-resolver plugin.', {
      side: 'none',
      context: { step: 'preflight', openclaw_version: openclawVersion },
      fix: 'Put openclaw on PATH, or pass --openclaw-workspace <dir> to install the zero-config stdin meta-skill.',
    });
  }
  if (!dryRun && isResolverKillSwitchOn(env)) {
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'Cannot install and verify the linked OpenClaw resolver plugin while GSKILLS_RESOLVER=off is set in the environment.',
      {
        side: 'none',
        context: { step: 'preflight', openclaw_version: openclawVersion, reason: 'kill_switch' },
        fix: 'Unset GSKILLS_RESOLVER or clear it for the installer (GSKILLS_RESOLVER= install.mjs --harness openclaw) and re-run.',
      },
    );
  }

  // After an install that stopped, OpenClaw itself says which plugin it has.
  const probeCli = Boolean(progress?.wroteAt(path.join(openclaw.realPath(pluginDirFor(paths)), 'index.js')).length);
  const pre = preflightOpenclawPlugin(paths, env, stateDir, { openclawVersion, probeCli, timeout });
  const priorOc = priorState?.harnesses?.openclaw ?? null;
  const priorBundleSha = priorOc?.live_bundle_sha256 ?? priorOc?.bundle_sha256 ?? null;

  if (dryRun) {
    log('  stage 4-file OpenClaw linked plugin in ' + pre.pluginDirReal + ' (bundle ' + bundle.sha256.slice(0, 12) + ')');
    log('  run: openclaw plugins install --link ' + shellQuote(pre.pluginDirReal) + ' --force --accept-capabilities');
    log('  run: openclaw plugins enable ' + OPENCLAW_RESOLVER_PLUGIN_ID);
    log('  run: openclaw config set plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID + '.hooks.allowConversationAccess true');
    if (pre.needsAllowAppend) {
      log('  append "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" to existing restrictive plugins.allow (preserving ' + pre.priorAllow.length + ' existing entry/entries)');
    }
    return {
      dryRun: true,
      pluginDir: pre.pluginDirReal,
      bundleSha256: bundle.sha256,
      pendingRestart: false,
      allowEntryAdded: pre.needsAllowAppend,
    };
  }

  // Stage files first, before any OpenClaw CLI mutation.
  const staged = stageOpenclawPlugin(paths, env, { stateDir, stateRoot, bundle, gskillsVersion, openclawVersion, priorRec: priorOc?.staged_plugin_plan ?? priorOc ?? null, force, progress });

  // Step 1: openclaw plugins install --link <realPath(pluginDir)> --force --accept-capabilities
  runOpenclawCli(
    bin,
    ['plugins', 'install', '--link', staged.pluginDirReal, '--force', '--accept-capabilities'],
    {
      env,
      step: 'plugins_install',
      openclawVersion,
      pluginDir: staged.pluginDirReal,
      errorCode: 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      side: 'none',
      timeout,
    },
  );

  // Step 2: openclaw plugins enable gskills-skill-resolver
  runOpenclawCli(
    bin,
    ['plugins', 'enable', OPENCLAW_RESOLVER_PLUGIN_ID],
    {
      env,
      step: 'plugins_enable',
      openclawVersion,
      pluginDir: staged.pluginDirReal,
      errorCode: 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      side: 'partial',
      timeout,
    },
  );

  // Step 3: openclaw config set plugins.entries.gskills-skill-resolver.hooks.allowConversationAccess true
  runOpenclawCli(
    bin,
    ['config', 'set', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID + '.hooks.allowConversationAccess', 'true'],
    {
      env,
      step: 'config_set_allow_conversation_access',
      openclawVersion,
      pluginDir: staged.pluginDirReal,
      errorCode: 'GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED',
      side: 'partial',
      timeout,
    },
  );

  // Step 4: NEVER create plugins.allow when absent/empty; append ONLY to an existing non-empty restrictive list
  let allowEntryAdded = Boolean(progress?.data.openclaw_allow_added || pre.needsAllowAppend);
  if (progress && allowEntryAdded) { progress.data.openclaw_allow_added = true; progress.save(); }
  const cfgAfterSteps = readOpenclawConfigDoc(env, stateDir).doc ?? {};
  const liveAllow = Array.isArray(cfgAfterSteps.plugins?.allow) ? cfgAfterSteps.plugins.allow : null;
  if (pre.priorAllow && pre.priorAllow.length > 0 && liveAllow && !liveAllow.includes(OPENCLAW_RESOLVER_PLUGIN_ID)) {
    const nextAllow = [...liveAllow, OPENCLAW_RESOLVER_PLUGIN_ID];
    runOpenclawCli(
      bin,
      ['config', 'set', 'plugins.allow', JSON.stringify(nextAllow), '--json'],
      {
        env,
        step: 'config_set_plugins_allow',
        openclawVersion,
        pluginDir: staged.pluginDirReal,
        errorCode: 'GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED',
        side: 'partial',
        timeout,
      },
    );
    allowEntryAdded = true;
  }

  // Step 5: Canonicalize any symlink alias in plugins.load.paths
  canonicalizeLoadPaths(bin, env, stateDir, staged.pluginDirReal, { openclawVersion, timeout });

  // Step 6: Verify via openclaw plugins inspect --runtime --json + Node selfTest()
  const inspectRes = inspectOpenclawPlugin(bin, env, { timeout });
  if (!inspectRes.ok || !inspectRes.enabled || inspectRes.errorDiagnostics?.length) {
    const diagText = (inspectRes.errorDiagnostics ?? []).map((d) => d.message).join('; ');
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'OpenClaw plugin verification failed after registration' + (diagText ? ': ' + diagText : (inspectRes.reason ? ': ' + inspectRes.reason : '.')),
      {
        side: 'partial',
        context: {
          step: 'plugins_inspect',
          openclaw_version: openclawVersion,
          plugin_dir: staged.pluginDirReal,
          stderr: diagText || inspectRes.stderr || '',
        },
        fix: 'Run "openclaw plugins inspect ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' --runtime --json" to inspect diagnostics, then run the same install command again.',
      },
    );
  }

  // Node selfTest() asserting shadowOutput (zero session commit)
  let selfTestRes = null;
  try {
    const workerUrl = pathToFileURL(path.join(staged.pluginDirReal, 'worker.js')).href + '?t=' + Date.now();
    const mod = await import(workerUrl);
    selfTestRes = await mod.selfTest(verifySampleMessage, { deadlineMs: 2500, env });
  } catch (e) {
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'Staged OpenClaw plugin worker selfTest() threw: ' + (e?.message ?? String(e)),
      {
        side: 'partial',
        context: { step: 'worker_selftest', openclaw_version: openclawVersion, plugin_dir: staged.pluginDirReal, stderr: e?.message ?? String(e) },
        fix: 'Run the same install command again.',
      },
    );
  }
  if (!selfTestRes?.ok || !selfTestRes.shadowOutput || selfTestRes.shadowOutput.error) {
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'Staged OpenClaw plugin worker selfTest() failed: ' + (selfTestRes?.error ?? 'no shadowOutput returned'),
      {
        side: 'partial',
        context: { step: 'worker_selftest', openclaw_version: openclawVersion, plugin_dir: staged.pluginDirReal, stderr: String(selfTestRes?.error ?? '') },
        fix: 'Check the openclaw-user catalog with "gskills doctor", then run the same install command again.',
      },
    );
  }

  const priorStagedSha = priorOc?.bundle_sha256 ?? null;
  const reportedLoadedSha = extractGatewayLoadedBundleSha(inspectRes);
  const pendingRestart = detectPendingRestart(bin, env, inspectRes, {
    priorBundleSha,
    priorStagedSha,
    newBundleSha: bundle.sha256,
    loadedBundleSha: reportedLoadedSha,
  });
  // Preserve the last known live generation across same-bundle reinstalls and multi-hop upgrades
  // while a gateway remains running (pending_restart), plus the last staged generation if distinct.
  const liveBundleSha = pendingRestart
    ? (reportedLoadedSha ?? priorBundleSha ?? priorStagedSha ?? bundle.sha256)
    : bundle.sha256;
  const previousBundleSha = pendingRestart
    ? (priorStagedSha && priorStagedSha !== liveBundleSha && priorStagedSha !== bundle.sha256
        ? priorStagedSha
        : (priorOc?.previous_bundle_sha256 && priorOc.previous_bundle_sha256 !== liveBundleSha && priorOc.previous_bundle_sha256 !== bundle.sha256
            ? priorOc.previous_bundle_sha256
            : (liveBundleSha !== bundle.sha256 ? liveBundleSha : null)))
    : null;
  const retainedBundleSha256s = pendingRestart
    ? [...new Set([
        ...(Array.isArray(priorOc?.retained_bundle_sha256s) ? priorOc.retained_bundle_sha256s : []),
        reportedLoadedSha,
        priorBundleSha,
        priorStagedSha,
        priorOc?.previous_bundle_sha256,
        liveBundleSha,
        previousBundleSha,
        bundle.sha256,
      ].filter((h) => typeof h === 'string' && SHA256_HEX_RE.test(h)))]
    : [];

  return {
    dryRun: false,
    pluginDir: staged.pluginDirReal,
    fileDigests: staged.fileDigests,
    dirDigest: staged.dirDigest,
    bundleSha256: bundle.sha256,
    liveBundleSha256: liveBundleSha,
    previousBundleSha256: previousBundleSha,
    retainedBundleSha256s,
    pendingRestart,
    allowEntryAdded,
    inspect: inspectRes,
    selfTest: selfTestRes,
  };
}

export function cleanupOpenclawConfigEntries(bin, env, stateDir, pluginDirReal, { allowEntryAdded = false, timeout = OPENCLAW_CLI_TIMEOUT_MS, pluginId = OPENCLAW_RESOLVER_PLUGIN_ID } = {}) {
  const cfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
  if (cfg.error) {
    return { ok: false, cleanedLoadPaths: false, cleanedAllow: false, error: 'Cannot read OpenClaw config while cleaning plugin entries: ' + cfg.error };
  }
  const doc = cfg.doc;
  if (!doc) return { ok: true, cleanedLoadPaths: false, cleanedAllow: false, error: null };
  let cleanedLoadPaths = false;
  let cleanedAllow = false;
  const errors = [];
  let timedOut = false;

  // Remove exact/realpath-matching absolute, ~/, or resolvable relative entries from plugins.load.paths
  const loadPaths = Array.isArray(doc.plugins?.load?.paths) ? doc.plugins.load.paths : [];
  if (loadPaths.length) {
    const remaining = loadPaths.filter((p) => {
      if (typeof p !== 'string') return true;
      const trimmed = p.trim();
      if (!trimmed) return true;
      const abs = resolveAbsoluteOrTildeOpenclawPath(trimmed, env);
      if (abs) return !matchesOurPluginDir(abs, pluginDirReal);
      for (const baseDir of [stateDir, process.cwd()].filter(Boolean)) {
        if (matchesOurPluginDir(path.resolve(baseDir, trimmed), pluginDirReal)) return false;
      }
      return true;
    });
    if (remaining.length !== loadPaths.length) {
      const r = remaining.length
        ? run(bin, ['config', 'set', 'plugins.load.paths', JSON.stringify(remaining), '--json'], { env, timeout, input: '' })
        : run(bin, ['config', 'unset', 'plugins.load.paths'], { env, timeout, input: '' });
      if (isTimeoutResult(r)) { timedOut = true; errors.push('Timed out updating plugins.load.paths'); }
      else if (r.status === 0) cleanedLoadPaths = true;
      else errors.push('Failed to update plugins.load.paths: ' + ((r.stderr || r.stdout || '').trim() || ('exit ' + r.status)));
    }
  }

  // Remove our plugin from plugins.allow ONLY if gskills added it to a pre-existing list
  if (allowEntryAdded && Array.isArray(doc.plugins?.allow) && doc.plugins.allow.includes(pluginId)) {
    const remainingAllow = doc.plugins.allow.filter((id) => id !== pluginId);
    const r = run(bin, ['config', 'set', 'plugins.allow', JSON.stringify(remainingAllow), '--json'], { env, timeout, input: '' });
    if (isTimeoutResult(r)) { timedOut = true; errors.push('Timed out cleaning plugins.allow'); }
    else if (r.status === 0) cleanedAllow = true;
    else errors.push('Failed to clean plugins.allow: ' + ((r.stderr || r.stdout || '').trim() || ('exit ' + r.status)));
  }

  return { ok: errors.length === 0, timedOut, cleanedLoadPaths, cleanedAllow, error: errors.length ? errors.join('; ') : null };
}

export function runOpenclawPluginUninstall(bin, env, { stateDir = null, timeout = OPENCLAW_CLI_TIMEOUT_MS, pluginId = OPENCLAW_RESOLVER_PLUGIN_ID } = {}) {
  const rUn = run(bin, ['plugins', 'uninstall', pluginId, '--force', '--keep-files'], { env, timeout, input: '' });
  if (isTimeoutResult(rUn)) return { ok: false, unregistered: false, timedOut: true, error: 'openclaw plugins uninstall timed out while unregistering ' + pluginId };
  if (rUn.status === 0) return { ok: true, unregistered: true, timedOut: false, error: null };
  const errDetail = (rUn.stderr || rUn.stdout || '').trim() || ('openclaw plugins uninstall exited ' + rUn.status);
  let gone = isCleanCliPluginNotFound(rUn.status, parseOpenclawCliJson(rUn.stdout), rUn.stderr, rUn.stdout, pluginId);
  if (!gone) {
    const chk = inspectOpenclawPlugin(bin, env, { timeout, pluginId });
    if (chk.timedOut) return { ok: false, unregistered: false, timedOut: true, error: 'openclaw plugins inspect timed out after uninstall failure for ' + pluginId };
    gone = chk.notFound;
  }
  if (!gone) return { ok: false, unregistered: false, timedOut: false, error: errDetail };
  if (stateDir) {
    const afterCfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
    if (afterCfg.error || Boolean(afterCfg.doc?.plugins?.installs?.[pluginId])) return { ok: false, unregistered: false, timedOut: false, error: errDetail };
  }
  return { ok: true, unregistered: false, timedOut: false, error: null };
}

function verifyOpenclawLoadPathsCleaned(bin, env, stateDir, pluginDirReal, reg, { force = false, timeout = OPENCLAW_CLI_TIMEOUT_MS, pluginId = OPENCLAW_RESOLVER_PLUGIN_ID } = {}) {
  if (force || !reg) return { ok: true, timedOut: false, error: null };
  const hadRel = reg.loadPaths.some((p) => typeof p === 'string' && isRelativeConfigPath(p.trim()));
  if (!hadRel && !reg.oursLoadPaths.length) return { ok: true, timedOut: false, error: null };
  const afterCfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
  if (afterCfg.error) return { ok: false, timedOut: false, error: 'Cannot verify plugins.load.paths cleanup in ' + (afterCfg.path ?? 'openclaw.json') + ': ' + afterCfg.error };
  const afterPaths = Array.isArray(afterCfg.doc?.plugins?.load?.paths) ? afterCfg.doc.plugins.load.paths : [];
  const stillRel = hadRel && afterPaths.some((p) => typeof p === 'string' && isRelativeConfigPath(p.trim()));
  const stillOurs = reg.oursLoadPaths.some((p) => afterPaths.includes(p));
  if (!stillRel && !stillOurs) return { ok: true, timedOut: false, error: null };
  const afterInsp = inspectOpenclawPlugin(bin, env, { timeout, pluginId });
  if (afterInsp.timedOut) return { ok: false, timedOut: true, error: 'openclaw plugins inspect timed out while confirming plugins.load.paths cleanup for ' + pluginId };
  if (!afterInsp.ok && !afterInsp.notFound) return { ok: false, timedOut: false, error: 'Failed to confirm plugins.load.paths cleanup for ' + pluginId + ': ' + (afterInsp.reason ?? 'inspect failed') };
  if (afterInsp.ok && afterInsp.found) {
    const afterAbs = typeof afterInsp.rootDir === 'string' ? resolveAbsoluteOrTildeOpenclawPath(afterInsp.rootDir, env) : null;
    if (!afterAbs || matchesOurPluginDir(afterAbs, pluginDirReal)) {
      return { ok: false, timedOut: false, error: 'OpenClaw still registers "' + pluginId + '" at ' + pluginDirReal + ' through a relative or parent plugins.load.paths entry that could not be removed automatically; remove it from ' + (afterCfg.path ?? 'openclaw.json') + ' first.' };
    }
  }
  return { ok: true, timedOut: false, error: null };
}

/**
 * Verified ownership-checked detach of gskills-skill-resolver (used by scoped
 * uninstall, full uninstall, and --no-resolver-only downgrade).
 * Leaves gbrain-skill-resolver and all unrelated OpenClaw plugins untouched.
 */
export function detachOpenclawPlugin(paths, env, rec = null, { force = false, dryRun = false, log = () => {}, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
  const pluginDir = rec?.plugin_dir ?? rec?.plugin_path ?? pluginDirFor(paths);
  const pluginDirLst = safeLstat(pluginDir);
  const pluginDirIsSymlink = Boolean(pluginDirLst.ok && pluginDirLst.stat?.isSymbolicLink());
  const pluginDirReal = canonicalLeafPath(pluginDir);
  const stateDir = rec?.state_dir ?? openclaw.openclawStateDir(env);

  const ownership = verifyOpenclawPluginOwnership(pluginDir, rec);
  if (ownership.exists && !ownership.ok && !force) {
    return {
      ok: false,
      reason: ownership.unsafeSymlinks.length
        ? 'Refusing to remove symlinked or non-regular path(s) in ' + pluginDir + ': ' + ownership.unsafeSymlinks.join(', ')
        : 'Refusing to remove locally modified file(s) in ' + pluginDir + ': ' + ownership.modifiedFiles.join(', '),
      modifiedFiles: ownership.modifiedFiles,
      unsafeSymlinks: ownership.unsafeSymlinks,
    };
  }

  const bin = which('openclaw', env);
  const reg = inspectOpenclawPluginRegistration({
    env,
    stateDir,
    pluginDir: pluginDirReal,
    bin,
    timeout,
    probeCliWhenConfigMissing: Boolean(bin && (rec?.openclaw_delivery === 'plugin' || rec?.plugin_dir)),
  });

  if (!force && reg.verdict === 'foreign') {
    return { ok: false, verdict: 'foreign', reason: 'OpenClaw plugin "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" is currently registered at ' + reg.foreignPath + ' rather than ' + pluginDirReal + '; refusing to unregister a foreign installation without --force.', fix: foreignPluginFix('detach', reg, OPENCLAW_RESOLVER_PLUGIN_ID), modifiedFiles: [], unsafeSymlinks: [] };
  }
  if (!force && reg.verdict === 'unverifiable') {
    return { ok: false, verdict: 'unverifiable', timedOut: Boolean(reg.timedOut), retries: reg.timedOut ? 2 : 0, reason: unverifiablePluginReason(reg, OPENCLAW_RESOLVER_PLUGIN_ID, reg.cfg?.path), fix: unverifiablePluginFix('detach', reg, OPENCLAW_RESOLVER_PLUGIN_ID, reg.cfg?.path), modifiedFiles: [], unsafeSymlinks: [] };
  }

  const hasLeftoverAllow = Boolean(rec?.allow_entry_added && Array.isArray(reg.allow) && reg.allow.includes(OPENCLAW_RESOLVER_PLUGIN_ID));
  const hasOursOrForcedReg = Boolean(
    reg.verdict === 'ours' ||
    (force && (reg.verdict === 'foreign' || reg.verdict === 'unverifiable' || reg.hasInstall || reg.oursLoadPaths.length > 0)),
  );
  const hasLeftoverEntry = Boolean(reg.hasEntry);
  const forceCleanSymlinkLoadPaths = Boolean(force && pluginDirIsSymlink && hasMatchingOrRelativeLoadPath(reg.loadPaths, env, pluginDirReal));
  const needsConfigClean = Boolean(
    hasOursOrForcedReg || hasLeftoverEntry || hasLeftoverAllow || forceCleanSymlinkLoadPaths ||
    (force && bin && !reg.cfg?.exists && (rec?.openclaw_delivery === 'plugin' || rec?.plugin_dir)),
  );

  if (dryRun) {
    log('  would unregister ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' from OpenClaw and remove ' + pluginDir);
    return { ok: true, dryRun: true, unregistered: false, removedDir: false };
  }

  let unregistered = false, unregisterError = null, timedOut = false;

  if (needsConfigClean && !bin) {
    unregisterError = 'openclaw CLI is not on PATH; cannot unregister ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' from ' + (reg.cfg?.path ?? 'openclaw.json');
  } else if (needsConfigClean && bin) {
    if (force && pluginDirIsSymlink) fs.rmSync(pluginDir, { recursive: true, force: true });
    if (hasOursOrForcedReg || (force && !reg.cfg?.exists)) {
      const unRes = runOpenclawPluginUninstall(bin, env, { stateDir, timeout });
      if (!unRes.ok) { timedOut = unRes.timedOut; unregisterError = unRes.error; }
      else unregistered = unRes.unregistered;
    }
    if (!unregisterError && (hasOursOrForcedReg || hasLeftoverEntry)) {
      const rUnset = run(bin, ['config', 'unset', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID], { env, timeout, input: '' });
      if (isTimeoutResult(rUnset)) { timedOut = true; unregisterError = 'openclaw config unset timed out while removing plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID; }
      else if (rUnset.status !== 0) {
        const afterUnset = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
        if (afterUnset.error || afterUnset.doc?.plugins?.entries?.[OPENCLAW_RESOLVER_PLUGIN_ID]) {
          unregisterError = 'Failed to unset plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID + ': ' + ((rUnset.stderr || rUnset.stdout || '').trim() || ('exit ' + rUnset.status));
        }
      }
    }
    if (!unregisterError) {
      const cleanRes = cleanupOpenclawConfigEntries(bin, env, stateDir, pluginDirReal, { allowEntryAdded: Boolean(rec?.allow_entry_added), timeout });
      if (!cleanRes.ok) { if (cleanRes.timedOut) timedOut = true; unregisterError = cleanRes.error; }
      else {
        const verRes = verifyOpenclawLoadPathsCleaned(bin, env, stateDir, pluginDirReal, reg, { force, timeout });
        if (!verRes.ok) { if (verRes.timedOut) timedOut = true; unregisterError = verRes.error; }
      }
    }
  }

  if (unregisterError) return { ok: false, timedOut, retries: timedOut ? 2 : 0, reason: unregisterError, modifiedFiles: [], unsafeSymlinks: [] };

  if (!needsConfigClean && !ownership.exists) {
    return { ok: true, unregistered: false, removedDir: false, alreadyDetached: true, modifiedFiles: [], unsafeSymlinks: [] };
  }

  let removedDir = false;
  if (ownership.exists) {
    if (pluginDirIsSymlink) fs.rmSync(pluginDir, { recursive: true, force: true });
    else if (!swapFolder(paths, pluginDir, digestAt(pluginDir), null, { unchanged: (old) => verifyOpenclawPluginOwnership(old, rec).ok, anyway: true, log })) throw keepsChanging(pluginDir);
    removedDir = true;
    const parentOc = path.dirname(pluginDir);
    const parentPlugins = path.dirname(parentOc);
    try { fs.rmdirSync(parentOc); } catch {}
    try { fs.rmdirSync(parentPlugins); } catch {}
  }

  return { ok: true, unregistered, removedDir, modifiedFiles: [], unsafeSymlinks: [] };
}

/**
 * Render the ~87-token zero-config stdin meta-skill for --openclaw-workspace <dir>.
 * Zero shell interpolation: user text is always piped via stdin (--stdin).
 */
const OPENCLAW_META_SKILL_DELIM_RE = /^GSK_EOF_[0-9A-F]{10}$/;

export function extractOpenclawMetaSkillDelimiter(text) {
  const m = String(text ?? '').replace(/\r\n/g, '\n').match(/<<'(GSK_EOF_[0-9A-F]{10})'\n<request>\n\1\n```/);
  return m ? m[1] : null;
}

export function renderOpenclawMetaSkill(gskillsBin, { delimiter } = {}) {
  const safeBin = "'" + String(gskillsBin).replace(/'/g, "'\\''") + "'";
  const delim = typeof delimiter === 'string' && OPENCLAW_META_SKILL_DELIM_RE.test(delimiter)
    ? delimiter
    : 'GSK_EOF_' + crypto.randomBytes(5).toString('hex').toUpperCase();
  return [
    '---',
    'name: gskills',
    'description: Offline skill resolver. Pass request on stdin.',
    '---',
    '',
    'Pass request on stdin (pick an unused delimiter):',
    '',
    '```sh',
    safeBin + ' ' + OPENCLAW_META_SKILL_CMD_SIGNATURE + " <<'" + delim + "'",
    '<request>',
    delim,
    '```',
    '',
    'Read returned SKILL.md paths and follow them.',
    '',
  ].join('\n');
}

function checkWorkspaceAgentShellAccess(wsRootReal, env, stateDir) {
  const cfg = stateDir ? readOpenclawConfigDoc(env, stateDir) : { doc: null };
  const doc = cfg.doc;
  if (!doc) return { allowed: true, reason: null };
  const defaults = doc.agents?.defaults ?? {};
  const list = [
    ...(Array.isArray(doc.agents?.list) ? doc.agents.list : []),
    ...(doc.agents?.entries && typeof doc.agents.entries === 'object' && !Array.isArray(doc.agents.entries)
      ? Object.entries(doc.agents.entries).map(([id, cfg]) => (cfg && typeof cfg === 'object' ? { id, ...cfg } : null)).filter(Boolean)
      : []),
  ];
  const matching = list.filter((a) => {
    const ws = a?.workspace ?? defaults?.workspace;
    if (!ws || typeof ws !== 'string') return false;
    return openclaw.realPath(path.resolve(ws)) === wsRootReal;
  });
  const candidates = matching.length ? matching : (defaults.workspace && openclaw.realPath(path.resolve(defaults.workspace)) === wsRootReal ? [{ id: 'default', tools: doc.tools }] : []);
  for (const agent of candidates) {
    const deny = [
      ...(Array.isArray(doc.tools?.deny) ? doc.tools.deny : []),
      ...(Array.isArray(agent?.tools?.deny) ? agent.tools.deny : []),
    ].map((x) => String(x).trim().toLowerCase());
    const execDisabled = doc.tools?.exec?.enabled === false || agent?.tools?.exec?.enabled === false;
    if (execDisabled || deny.includes('exec') || deny.includes('bash') || deny.includes('shell')) {
      return {
        allowed: false,
        agentId: agent?.id ?? 'default',
        reason: 'Agent "' + (agent?.id ?? 'default') + '" for workspace ' + wsRootReal + ' disables shell/exec tools, so the stdin meta-skill cannot invoke gskills.',
      };
    }
  }
  return { allowed: true, reason: null };
}

/**
 * Preflight --openclaw-workspace <dir> meta-skill install:
 * - Refuses symlink escapes inside workspace.
 * - Refuses foreign non-gskills <workspace>/skills/gskills with GSKILLS_PLUGIN_CONFLICT.
 * - Verifies workspace agent has shell access when openclaw.json is readable.
 */
function isExactGeneratedOpenclawMetaSkill(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const randHeredocMatch = normalized.match(/^---\nname: gskills\ndescription: Offline skill resolver\. Pass request on stdin\.\n---\n\nPass request on stdin \(pick an unused delimiter\):\n\n```sh\n'([^'\n]|'\\'')+' skills resolve --stdin --catalog openclaw-user --harness openclaw(?: --audience others)? <<'(GSK_EOF_[0-9A-F]{10})'\n<request>\n\2\n```\n\nRead returned SKILL\.md paths and follow them\.\n$/);
  if (randHeredocMatch) return true;
  const fixedHeredocMatch = normalized.match(/^---\nname: gskills\ndescription: Offline skill resolver\. Pipe user request on stdin first\.\n---\n\nPass the user request via quoted heredoc stdin \(no shell expansion\):\n\n```sh\n'([^'\n]|'\\'')+' skills resolve --stdin --catalog openclaw-user --harness openclaw(?: --audience others)? <<'EOF'\n<request>\nEOF\n```\n\nRead each returned SKILL\.md path and follow it\.\n$/);
  if (fixedHeredocMatch) return true;
  const legacyMatch = normalized.match(/^---\nname: gskills\ndescription: Offline skill resolver for specialized tasks\. Pipe request on stdin before acting\.\n---\n\nPipe prompt on stdin \(never interpolate shell args\):\n\n```sh\nprintf '%s' "\$PROMPT" \| '([^'\n]|'\\'')+' skills resolve --stdin --catalog openclaw-user --harness openclaw(?: --audience others)?\n```\n\nRead each returned SKILL\.md path and follow it\.\n$/);
  return Boolean(legacyMatch);
}

export function preflightOpenclawMetaSkill(wsRoot, env, stateDir, priorOc = null, { force = false, progress = null } = {}) {
  const wsRootAbs = path.resolve(wsRoot);
  const wsRootReal = openclaw.realPath(wsRootAbs);
  const assertWsSafe = (targetPath) => assertSlotContained(wsRootAbs, wsRootReal, targetPath, {
    label: 'OpenClaw workspace',
    errorCode: 'GSKILLS_USAGE',
    fix: 'Replace any symlink inside ' + wsRoot + ' with a real directory or file, or choose another --openclaw-workspace <dir>.',
  });
  const wsSkills = path.join(wsRootAbs, 'skills');
  const metaDir = path.join(wsSkills, 'gskills');
  const metaFile = path.join(metaDir, 'SKILL.md');
  assertWsSafe(wsSkills);
  assertWsSafe(metaDir);
  assertWsSafe(metaFile);

  const shellCheck = checkWorkspaceAgentShellAccess(wsRootReal, env, stateDir);
  if (!shellCheck.allowed) {
    throw new GskillsError('GSKILLS_USAGE', shellCheck.reason, {
      side: 'none',
      fix: 'Use the linked OpenClaw plugin instead (install.mjs --harness openclaw --resolver-only without --openclaw-workspace), which provides gskills_read without shell access.',
    });
  }

  // Refuse foreign <workspace>/skills/gskills
  const dirLst = fs.lstatSync(metaDir, { throwIfNoEntry: false });
  if (dirLst) {
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      throw new GskillsError('GSKILLS_PLUGIN_CONFLICT', 'Refusing to overwrite non-directory ' + metaDir + '.', {
        side: 'none',
        fix: 'Move or remove ' + metaDir + ', or choose another --openclaw-workspace <dir>.',
      });
    }
    const entries = fs.readdirSync(metaDir);
    const fileLst = fs.lstatSync(metaFile, { throwIfNoEntry: false });
    const extraEntries = entries.filter((e) => e !== 'SKILL.md');
    let ownedByGskills = false;
    if (fileLst?.isFile() && !fileLst.isSymbolicLink() && extraEntries.length === 0) {
      const existingText = fs.readFileSync(metaFile, 'utf8');
      const existingDigest = sha256(existingText);
      const sameWs = priorOc?.standalone_workspace && openclaw.realPath(path.resolve(priorOc.standalone_workspace)) === wsRootReal;
      if (sameWs && priorOc?.meta_skill_digest) {
        if (priorOc.meta_skill_digest === existingDigest || force || progress?.wrote(metaFile, existingDigest)) {
          ownedByGskills = true;
        } else {
          throw new GskillsError(
            'GSKILLS_PLUGIN_CONFLICT',
            'Existing gskills meta-skill at ' + metaFile + ' was modified locally; refusing to overwrite user edits without --force.',
            {
              side: 'none',
              fix: 'Revert your edits to ' + metaFile + ', or re-run with --force to overwrite it.',
            },
          );
        }
      } else if (force || isExactGeneratedOpenclawMetaSkill(existingText)) {
        ownedByGskills = true;
      }
    }
    if (!ownedByGskills && entries.length > 0) {
      throw new GskillsError(
        'GSKILLS_PLUGIN_CONFLICT',
        'Foreign skill already exists at ' + metaDir + '; refusing to overwrite it with gskills meta-skill.',
        {
          side: 'none',
          fix: 'Move or rename ' + metaDir + ', or install the linked OpenClaw plugin instead (install.mjs --harness openclaw --resolver-only).',
        },
      );
    }
  }

  return { wsRootAbs, wsRootReal, metaDir, metaFile };
}

/**
 * Write the ~87-token stdin meta-skill into <workspace>/skills/gskills/SKILL.md
 * with zero openclaw.json edits.
 */
export function installOpenclawMetaSkill(wsRoot, gskillsBin, { gskills, env = process.env, stateDir = null, priorOc = null, force = false, dryRun = false, progress = null, log = () => {} } = {}) {
  const pre = preflightOpenclawMetaSkill(wsRoot, env, stateDir, priorOc, { force, progress });
  const existingBefore = fs.existsSync(pre.metaFile) ? fs.readFileSync(pre.metaFile, 'utf8') : null;
  const existingDelim = existingBefore && isExactGeneratedOpenclawMetaSkill(existingBefore)
    ? extractOpenclawMetaSkillDelimiter(existingBefore)
    : null;
  const text = renderOpenclawMetaSkill(gskillsBin, existingDelim ? { delimiter: existingDelim } : {});
  const tokens = Math.ceil(text.length / 4);
  const digest = sha256(text);

  if (dryRun) {
    log('  write ' + tokens + '-token stdin meta-skill to ' + pre.metaFile + ' (zero openclaw.json edits)');
    return { dryRun: true, metaDir: pre.metaDir, metaFile: pre.metaFile, digest, tokens };
  }

  progress?.willWrite({ [pre.metaFile]: digest });
  const ours = (f) => { const now = sha256(fs.readFileSync(f)); return priorOc?.meta_skill_digest === now || Boolean(progress?.wrote(pre.metaFile, now)); };
  if (!swapFolder({ gskills }, pre.metaFile, digestAt(pre.metaFile), (to) => writeFileAtomic(to, text, 0o644), { unchanged: ours, anyway: true, log })) throw keepsChanging(pre.metaFile);
  return { dryRun: false, metaDir: pre.metaDir, metaFile: pre.metaFile, digest, tokens };
}

export function detachOpenclawMetaSkill(wsRoot, rec, { gskills = path.dirname(path.resolve(wsRoot)), force = false, dryRun = false, log = () => {} } = {}) {
  const metaFile = rec?.meta_skill_file ?? path.join(path.resolve(wsRoot), 'skills', 'gskills', 'SKILL.md');
  const wsRootAbs = path.resolve(wsRoot);
  const wsRootReal = openclaw.realPath(wsRootAbs);
  const lst = fs.lstatSync(metaFile, { throwIfNoEntry: false });
  if (!lst) return { ok: true, removed: false };
  if (lst.isSymbolicLink() || !lst.isFile() || !isSlotContained(wsRootAbs, wsRootReal, metaFile)) {
    return { ok: false, reason: 'Refusing to remove symlinked or out-of-workspace meta-skill ' + metaFile };
  }
  if (!force && !rec?.meta_skill_digest) {
    return { ok: false, reason: 'No recorded digest for ' + metaFile + '; refusing to remove unverified workspace file without --force.' };
  }
  const edited = { ok: false, reason: 'Meta-skill ' + metaFile + ' was modified locally; keeping it.' };
  if (!force && sha256(fs.readFileSync(metaFile)) !== rec.meta_skill_digest) return edited;
  if (dryRun) return { ok: true, dryRun: true, removed: false };
  return removeManagedFileIfUnedited(metaFile, { rootAbs: wsRootAbs, fallbackStageParent: gskills, expectedDigest: rec?.meta_skill_digest, force, log }) ? { ok: true, removed: true } : edited;
}

/**
 * Migrate off a legacy bulk OpenClaw workspace install:
 * - Removes ONLY digest-verified unedited gskills-owned skill folders (V2 inventory).
 * - Preserves EVERY user-edited skill folder.
 * - CRITICAL (T15): If ANY user-edited skill survives in <workspace>/skills/,
 *   RETAINS <workspace>/lib/ and <workspace>/config/ intact so surviving skills'
 *   ../../../lib/ imports continue working!
 */
export function migrateLegacyBulkWorkspace(wsRoot, priorOc, { gskills = path.dirname(path.resolve(wsRoot)), dryRun = false, log = () => {} } = {}) {
  const wsRootAbs = path.resolve(wsRoot);
  const wsRootReal = openclaw.realPath(wsRootAbs);
  const ownedSkills = Array.isArray(priorOc?.workspace_skills) ? priorOc.workspace_skills : [];
  const skillDigests = priorOc?.workspace_skill_digests && typeof priorOc.workspace_skill_digests === 'object' ? priorOc.workspace_skill_digests : {};
  const v1Slots = priorOc?.workspace_skill_digest_v1 && typeof priorOc.workspace_skill_digest_v1 === 'object' ? priorOc.workspace_skill_digest_v1 : {};
  const digestV = (name) => (priorOc?.digest_v === FOLDER_HOST_DIGEST_V2 && !v1Slots[name] ? FOLDER_HOST_DIGEST_V2 : 1);
  const libFiles = Array.isArray(priorOc?.workspace_lib_files) ? priorOc.workspace_lib_files : [];
  const libDigests = priorOc?.workspace_lib_digests && typeof priorOc.workspace_lib_digests === 'object' ? priorOc.workspace_lib_digests : {};
  const cfgFiles = Array.isArray(priorOc?.workspace_config_files) ? priorOc.workspace_config_files : [];
  const cfgDigests = priorOc?.workspace_config_digests && typeof priorOc.workspace_config_digests === 'object' ? priorOc.workspace_config_digests : {};

  const removedSkills = [];
  const keptEditedSkills = [];
  const unsafeSkipped = [];
  for (const name of ownedSkills) {
    const slotPath = path.join(wsRootAbs, 'skills', name);
    if (!fs.lstatSync(slotPath, { throwIfNoEntry: false })) continue;
    if (dryRun) {
      log('  would check legacy bulk skill ' + slotPath + ' (remove if unedited, keep if modified)');
      continue;
    }
    const rmRes = removeManagedSlotIfUnedited(slotPath, {
      rootAbs: wsRootAbs,
      rootReal: wsRootReal,
      fallbackStageParent: gskills,
      log,
      expectedDigest: skillDigests[name] ?? null,
      digestVersion: digestV(name),
      pruneEmptyParents: true,
    });
    if (rmRes.status === 'removed') {
      removedSkills.push(name);
    } else if (rmRes.status === 'kept_edited') {
      keptEditedSkills.push(name);
    } else if (rmRes.status === 'unsafe_skipped') {
      unsafeSkipped.push(slotPath);
    }
  }

  const retainedLibAndConfig = keptEditedSkills.length > 0;
  const removedLibFiles = [];
  const removedConfigFiles = [];
  const keptEditedFiles = [];

  if (retainedLibAndConfig) {
    log('Migrating legacy OpenClaw workspace: kept ' + keptEditedSkills.length + ' user-edited skill(s) (' + keptEditedSkills.join(', ') + ') and retained ' + path.join(wsRootAbs, 'lib') + ' and ' + path.join(wsRootAbs, 'config') + ' so surviving skills keep working.');
  } else if (!dryRun) {
    const pruneFileIfUnedited = (baseSubdir, rel, expectedDigest, removedList) => {
      const fullPath = path.join(wsRootAbs, baseSubdir, rel);
      const lst = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) return;
      if (!isSlotContained(wsRootAbs, wsRootReal, fullPath)) return;
      if (removeManagedFileIfUnedited(fullPath, { rootAbs: wsRootAbs, fallbackStageParent: gskills, expectedDigest, log })) removedList.push(rel);
      else keptEditedFiles.push(fullPath);
    };
    for (const rel of libFiles) pruneFileIfUnedited('lib', rel, libDigests[rel], removedLibFiles);
    for (const rel of cfgFiles) pruneFileIfUnedited('config', rel, cfgDigests[rel], removedConfigFiles);
  }

  return {
    removedSkills,
    keptEditedSkills,
    retainedLibAndConfig,
    removedLibFiles,
    removedConfigFiles,
    keptEditedFiles,
    unsafeSkipped,
  };
}
