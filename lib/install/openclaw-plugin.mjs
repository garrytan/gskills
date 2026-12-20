import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gskillsStateRoot } from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { assertSlotContained, FOLDER_HOST_DIGEST_V2, isSlotContained, removeManagedSlotIfUnedited } from './folder-host.mjs';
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

function readOpenclawConfigDoc(env, stateDir, { sections = ['plugins', 'agents', 'tools'] } = {}) {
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
        fix: 'Run "install.mjs --resume" to reconcile OpenClaw plugin state (bounded to 1 auto-retry), or "install.mjs --rollback" to undo.',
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
        fix: 'Fix the OpenClaw error above and run "install.mjs --resume", or undo with "install.mjs --rollback".',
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
    "import path from 'node:path';",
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
    '  async function beforePromptBuild(event, ctx = {}) {',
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
    '    return { appendContext: finalBlock };',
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
    '    return {',
    '      content: [{ type: "text", text: readRes.content }],',
    '      details: {',
    '        ok: true,',
    '        id: readRes.id,',
    '        bytes: readRes.bytes,',
    '        activated: readRes.activated,',
    '        ...(readRes.rev ? { rev: readRes.rev } : {}),',
    '        ...(readRes.content_sha256 ? { content_sha256: readRes.content_sha256 } : {}),',
    '      },',
    '    };',
    '  }',
    '',
    '  return {',
    '    client,',
    '    beforePromptBuild,',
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
    '    const handlers = createPluginHandlers({ pluginConfig: api.pluginConfig, openclawConfig: api.config });',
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

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqualJson(v, b[i]));
  }
  const aKeys = Object.keys(a).filter((k) => a[k] !== undefined);
  const bKeys = Object.keys(b).filter((k) => b[k] !== undefined);
  return aKeys.length === bKeys.length && aKeys.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
}

function foreignPluginFix(action, reg, pluginId, pluginDirReal) {
  const where = reg.foreignPath ? (' at ' + reg.foreignPath) : '';
  if (action === 'preflight') {
    return 'Inspect your separate "' + pluginId + '" plugin' + where + ' and keep it if you still use it (or move/rename it yourself before re-running install.mjs --harness openclaw), or pass --openclaw-workspace <dir> for the zero-config stdin meta-skill.';
  }
  if (action === 'detach') {
    return 'Inspect and keep your separate "' + pluginId + '" plugin' + where + '; only re-run with --force if you intentionally want gskills to overwrite or unregister that separate plugin\'s OpenClaw registration.';
  }
  if (action === 'rollback_plan_ours_and_foreign') {
    return 'Remove only ' + pluginDirReal + ' from OpenClaw plugins.load.paths (leaving your separate "' + pluginId + '" plugin' + where + ' intact), then re-run install.mjs --rollback.';
  }
  return 'Inspect and keep your separate "' + pluginId + '" plugin' + where + '; only re-run install.mjs --rollback --force if you intentionally want rollback to overwrite or remove that separate plugin\'s OpenClaw registration.';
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

function throwBlockedRegistration(reg, pluginId, pluginDirReal, foreignMessage) {
  if (reg.verdict === 'foreign') {
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', foreignMessage, {
      side: 'none',
      retries: 0,
      context: { verdict: 'foreign', foreign_path: reg.foreignPath, source: reg.source, plugin_dir: pluginDirReal },
      fix: foreignPluginFix('rollback', reg, pluginId, pluginDirReal),
    });
  }
  if (reg.verdict === 'unverifiable') {
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', unverifiablePluginReason(reg, pluginId, reg.cfg?.path), {
      side: 'none',
      retries: reg.timedOut ? 2 : 0,
      context: { verdict: 'unverifiable', reason: reg.reason, timed_out: Boolean(reg.timedOut), plugin_dir: pluginDirReal },
      fix: unverifiablePluginFix('rollback', reg, pluginId, reg.cfg?.path),
    });
  }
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

  const needsCliProbe = Boolean(relativeInstallPath || scan.cliRelativeCandidates.length || ((hasEntry || hasInstall) && !pointsAtOurs) || unattributedInstall || (!cfgRes.exists && probeCliWhenConfigMissing));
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
export function preflightOpenclawPlugin(paths, env, stateDir, { openclawVersion = 'unknown', timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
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

  const reg = inspectOpenclawPluginRegistration({ env, stateDir, pluginDir: pluginDirReal, cfg, timeout });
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
        fix: foreignPluginFix('preflight', reg, OPENCLAW_RESOLVER_PLUGIN_ID, pluginDirReal),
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
export function stageOpenclawPlugin(paths, env, { stateDir, stateRoot = null, bundle, gskillsVersion = '0.0.0', openclawVersion = 'unknown', priorRec = null, force = false }) {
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
      if (!matchesRecorded && !matchesTarget) {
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
  journal = null,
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

  const pre = preflightOpenclawPlugin(paths, env, stateDir, { openclawVersion, timeout });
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

  // Check if resuming an interrupted openclaw_plugin op (Guardrail #2)
  let existingOp = null;
  if (journal?.data?.ops) {
    existingOp = [...journal.data.ops].reverse().find((o) => o.kind === 'openclaw_plugin' && o.status === 'pending') ?? null;
  }
  const isUnknownTimeoutResume = Boolean(existingOp?.meta?.last_error_side === 'unknown');
  if (isUnknownTimeoutResume) {
    const autoRetries = Number(existingOp.meta.auto_retries ?? 0);
    if (autoRetries >= 1) {
      throw new GskillsError(
        'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
        'OpenClaw plugin installation already exhausted its 1 automatic timeout retry during "' + (existingOp.meta.last_failed_step ?? 'unknown') + '". Refusing another blind retry.',
        {
          side: 'unknown',
          retries: 0,
          context: {
            step: existingOp.meta.last_failed_step ?? 'resume',
            openclaw_version: openclawVersion,
            plugin_dir: pre.pluginDirReal,
            auto_retries: autoRetries,
          },
          fix: 'Inspect plugin status with "openclaw plugins inspect ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' --runtime --json", or undo cleanly with "install.mjs --rollback".',
        },
      );
    }
  }

  // Reconcile current OpenClaw runtime state on resume BEFORE writing files or consuming auto_retries
  let reconciled = null;
  if (existingOp) {
    const failReconcile = (code, msg, opts) => {
      const err = new GskillsError(code, msg, opts);
      if (journal) {
        existingOp.meta = { ...(existingOp.meta ?? {}), last_failed_step: 'reconcile_inspect', last_error_side: err.side ?? 'unknown', last_error_code: err.code };
        journal.save();
      }
      throw err;
    };
    reconciled = inspectOpenclawPlugin(bin, env, { timeout });
    if (reconciled.timedOut) {
      failReconcile('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', 'OpenClaw CLI timed out while reconciling "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" during resume.', {
        side: 'unknown', retries: 2, context: { step: 'reconcile_inspect', openclaw_version: openclawVersion, plugin_dir: pre.pluginDirReal, timed_out: true },
        fix: unverifiablePluginFix('preflight', { timedOut: true, reason: 'cli_timeout' }, OPENCLAW_RESOLVER_PLUGIN_ID, pre.configPath),
      });
    }
    if (!reconciled.ok && !reconciled.notFound) {
      failReconcile('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', 'OpenClaw CLI failed while reconciling "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" during resume: ' + (reconciled.reason ?? 'inspect failed'), {
        side: 'unknown', retries: 0, context: { step: 'reconcile_inspect', openclaw_version: openclawVersion, plugin_dir: pre.pluginDirReal, verdict: 'unverifiable' },
        fix: unverifiablePluginFix('preflight', { reason: 'cli_error' }, OPENCLAW_RESOLVER_PLUGIN_ID, pre.configPath),
      });
    }
    if (reconciled.ok && reconciled.found) {
      const recAbs = typeof reconciled.rootDir === 'string' && reconciled.rootDir.trim() ? resolveAbsoluteOrTildeOpenclawPath(reconciled.rootDir, env) : null;
      if (!recAbs) {
        failReconcile('GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED', 'OpenClaw CLI returned an unverifiable rootDir while reconciling "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" during resume.', {
          side: 'unknown', retries: 0, context: { step: 'reconcile_inspect', openclaw_version: openclawVersion, plugin_dir: pre.pluginDirReal, verdict: 'unverifiable' },
          fix: unverifiablePluginFix('preflight', { reason: 'cli_missing_root_dir' }, OPENCLAW_RESOLVER_PLUGIN_ID, pre.configPath),
        });
      }
      if (openclaw.realPath(recAbs) !== pre.pluginDirReal) {
        failReconcile('GSKILLS_PLUGIN_CONFLICT', 'OpenClaw already has another plugin with id "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" registered at ' + reconciled.rootDir + ' (expected ' + pre.pluginDirReal + ').', {
          side: 'none', retries: 0, context: { step: 'reconcile_inspect', openclaw_version: openclawVersion, plugin_dir: pre.pluginDirReal, foreign_path: reconciled.rootDir, verdict: 'foreign' },
          fix: foreignPluginFix('preflight', { foreignPath: reconciled.rootDir, source: 'cli' }, OPENCLAW_RESOLVER_PLUGIN_ID, pre.pluginDirReal),
        });
      }
    }
    if (isUnknownTimeoutResume) { existingOp.meta.auto_retries = Number(existingOp.meta.auto_retries ?? 0) + 1; journal.save(); }
  }

  // Snapshot ONLY the 4 managed plugin files BEFORE overwriting (so upgrade rollback
  // restores managed files cleanly without corrupting or chmodding adjacent unmanaged files).
  const priorFiles = {};
  let priorDirExisted = false;
  const priorDirLst = fs.lstatSync(pre.pluginDir, { throwIfNoEntry: false });
  if (priorDirLst && !priorDirLst.isSymbolicLink() && priorDirLst.isDirectory()) {
    priorDirExisted = true;
    for (const name of OPENCLAW_PLUGIN_FILES) {
      const full = path.join(pre.pluginDir, name);
      const fst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!fst || fst.isSymbolicLink() || !fst.isFile()) continue;
      priorFiles[name] = fs.readFileSync(full, 'utf8');
    }
  }

  // Stage-ownership preflight before recording op or touching files: validate via stageOpenclawPlugin
  // after recording the pending op (so any crash mid-write is journaled), OR pre-check first?
  // Stage fails with side:'none' before any write, so recording op after ownership check or before?
  // Wait: stageOpenclawPlugin runs all 4 ownership/symlink checks BEFORE writing the first file!
  // Still persist before-image & pending journal op before the first file write only when safe:
  const priorRecForStage = priorOc?.staged_plugin_plan ?? priorOc ?? null;
  let op = existingOp;
  if (journal && !op) {
    // Pre-check ownership/symlinks before mutating the journal with a doomed pending op
    const preTargetFiles = renderOpenclawPluginFiles({
      gskillsHome: openclaw.realPath(paths.gskills),
      skillsDir: openclaw.realPath(paths.skills),
      stateRoot: openclaw.realPath(stateRoot ?? gskillsStateRoot(env, paths.home)),
      bundleDir: fs.realpathSync(bundle.dir),
      bundleSha256: bundle.sha256,
      stateDir: openclaw.realPath(stateDir),
      configPath: openclaw.openclawConfigPath(env, stateDir),
      catalog: 'openclaw-user',
      gskillsVersion,
    });
    if (!force && priorDirExisted) {
      const recDigests = priorRecForStage?.plugin_file_digests && typeof priorRecForStage.plugin_file_digests === 'object'
        ? priorRecForStage.plugin_file_digests
        : null;
      const conflictFiles = [];
      for (const name of OPENCLAW_PLUGIN_FILES) {
        const dest = path.join(pre.pluginDirReal, name);
        const dst = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (!dst || dst.isSymbolicLink() || !dst.isFile()) continue;
        const actualDigest = sha256(fs.readFileSync(dest));
        const expectedDigest = recDigests?.[name];
        const targetDigest = sha256(preTargetFiles[name]);
        if ((typeof expectedDigest !== 'string' || actualDigest !== expectedDigest) && actualDigest !== targetDigest) {
          conflictFiles.push(dest);
        }
      }
      if (conflictFiles.length > 0) {
        throw new GskillsError(
          'GSKILLS_PLUGIN_CONFLICT',
          'Existing OpenClaw plugin file(s) were modified locally or are unowned: ' + conflictFiles.join(', ') + '; refusing to overwrite without --force.',
          {
            side: 'none',
            context: { step: 'stage', openclaw_version: openclawVersion, plugin_dir: pre.pluginDirReal, modified_files: conflictFiles },
            fix: 'Revert or back up your edits in ' + pre.pluginDirReal + ', or re-run with --force to replace them.',
          },
        );
      }
    }
    const intendedFileDigests = Object.fromEntries(
      OPENCLAW_PLUGIN_FILES.map((name) => [name, sha256(preTargetFiles[name])]),
    );
    const priorFileDigests = priorDirExisted
      ? Object.fromEntries(Object.entries(priorFiles).map(([name, content]) => [name, sha256(content)]))
      : null;
    const opId = journal.recordOp({
      kind: 'openclaw_plugin',
      harness: 'openclaw',
      target: pre.pluginDirReal,
      before: {
        existed: Boolean(pre.alreadyRegistered || priorDirExisted),
        had_prior_registration: Boolean(pre.alreadyRegistered),
        had_prior_files: priorDirExisted && Object.keys(priorFiles).length > 0,
        prior_files: priorDirExisted ? priorFiles : null,
        prior_bundle_sha256: priorBundleSha,
        prior_staged_bundle_sha256: priorOc?.bundle_sha256 ?? null,
        prior_allow: pre.priorAllow,
        prior_load_paths: pre.priorLoadPaths,
        entry_before: pre.entryBefore,
        install_before: pre.installBefore,
        state_dir: stateDir,
      },
      applied: null,
      inverse_argv: ['openclaw', 'plugins', 'uninstall', OPENCLAW_RESOLVER_PLUGIN_ID, '--force', '--keep-files'],
      meta: {
        state_dir: stateDir,
        config_path: pre.configPath,
        allow_entry_added: pre.needsAllowAppend,
        intended_file_digests: intendedFileDigests,
        prior_file_digests: priorFileDigests,
        auto_retries: 0,
      },
    });
    op = (journal.data?.ops ?? []).find((o) => o.id === opId) ?? null;
  }

  // Stage files first (before any OpenClaw CLI mutation, after before-image is durably recorded)
  const staged = stageOpenclawPlugin(paths, env, { stateDir, stateRoot, bundle, gskillsVersion, openclawVersion, priorRec: priorRecForStage, force });
  if (op && journal) {
    let opChanged = false;
    if (op.target !== staged.pluginDirReal) {
      op.target = staged.pluginDirReal;
      opChanged = true;
    }
    if (JSON.stringify(op.meta?.intended_file_digests ?? null) !== JSON.stringify(staged.fileDigests)) {
      op.meta = { ...(op.meta ?? {}), intended_file_digests: staged.fileDigests };
      opChanged = true;
    }
    if (opChanged) journal.save();
  }

  const recordStepFailure = (step, err) => {
    if (op && journal) {
      op.meta = {
        ...(op.meta ?? {}),
        last_failed_step: step,
        last_error_side: err?.side ?? 'partial',
        last_error_code: err?.code ?? 'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      };
      journal.save();
    }
  };


  const cfgNow = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] }).doc ?? {};
  const reconciledRootAbs = reconciled?.ok && reconciled.rootDir
    ? resolveAbsoluteOrTildeOpenclawPath(reconciled.rootDir, env)
    : null;
  const alreadyLinked = Boolean(
    reconciledRootAbs &&
    openclaw.realPath(reconciledRootAbs) === staged.pluginDirReal,
  );
  const alreadyEnabled = Boolean(alreadyLinked && reconciled.enabled);
  const alreadyConvAccess = Boolean(
    alreadyLinked &&
    reconciled.allowConversationAccess &&
    cfgNow.plugins?.entries?.[OPENCLAW_RESOLVER_PLUGIN_ID]?.hooks?.allowConversationAccess === true,
  );

  // Step 1: openclaw plugins install --link <realPath(pluginDir)> --force --accept-capabilities
  if (!alreadyLinked) {
    try {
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
    } catch (err) {
      recordStepFailure('plugins_install', err);
      throw err;
    }
  }

  // Step 2: openclaw plugins enable gskills-skill-resolver
  if (!alreadyEnabled) {
    try {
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
    } catch (err) {
      recordStepFailure('plugins_enable', err);
      throw err;
    }
  }

  // Step 3: openclaw config set plugins.entries.gskills-skill-resolver.hooks.allowConversationAccess true
  if (!alreadyConvAccess) {
    try {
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
    } catch (err) {
      recordStepFailure('config_set_allow_conversation_access', err);
      throw err;
    }
  }

  // Step 4: NEVER create plugins.allow when absent/empty; append ONLY to an existing non-empty restrictive list
  let allowEntryAdded = Boolean(op?.meta?.allow_entry_added || pre.needsAllowAppend);
  const cfgAfterSteps = readOpenclawConfigDoc(env, stateDir).doc ?? {};
  const liveAllow = Array.isArray(cfgAfterSteps.plugins?.allow) ? cfgAfterSteps.plugins.allow : null;
  if (pre.priorAllow && pre.priorAllow.length > 0 && liveAllow && !liveAllow.includes(OPENCLAW_RESOLVER_PLUGIN_ID)) {
    const nextAllow = [...liveAllow, OPENCLAW_RESOLVER_PLUGIN_ID];
    try {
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
    } catch (err) {
      recordStepFailure('config_set_plugins_allow', err);
      throw err;
    }
  }

  // Step 5: Canonicalize any symlink alias in plugins.load.paths
  try {
    canonicalizeLoadPaths(bin, env, stateDir, staged.pluginDirReal, { openclawVersion, timeout });
  } catch (err) {
    recordStepFailure('canonicalize_load_paths', err);
    throw err;
  }

  // Step 6: Verify via openclaw plugins inspect --runtime --json + Node selfTest()
  const inspectRes = inspectOpenclawPlugin(bin, env, { timeout });
  if (!inspectRes.ok || !inspectRes.enabled || inspectRes.errorDiagnostics?.length) {
    const diagText = (inspectRes.errorDiagnostics ?? []).map((d) => d.message).join('; ');
    const err = new GskillsError(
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
        fix: 'Run "openclaw plugins inspect ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' --runtime --json" to inspect diagnostics, or undo with "install.mjs --rollback".',
      },
    );
    recordStepFailure('plugins_inspect', err);
    throw err;
  }

  // Node selfTest() asserting shadowOutput (zero session commit)
  let selfTestRes = null;
  try {
    const workerUrl = pathToFileURL(path.join(staged.pluginDirReal, 'worker.js')).href + '?t=' + Date.now();
    const mod = await import(workerUrl);
    selfTestRes = await mod.selfTest(verifySampleMessage, { deadlineMs: 2500, env });
  } catch (e) {
    const err = new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'Staged OpenClaw plugin worker selfTest() threw: ' + (e?.message ?? String(e)),
      {
        side: 'partial',
        context: { step: 'worker_selftest', openclaw_version: openclawVersion, plugin_dir: staged.pluginDirReal, stderr: e?.message ?? String(e) },
        fix: 'Re-run "install.mjs --resume" or undo with "install.mjs --rollback".',
      },
    );
    recordStepFailure('worker_selftest', err);
    throw err;
  }
  if (!selfTestRes?.ok || !selfTestRes.shadowOutput || selfTestRes.shadowOutput.error) {
    const err = new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'Staged OpenClaw plugin worker selfTest() failed: ' + (selfTestRes?.error ?? 'no shadowOutput returned'),
      {
        side: 'partial',
        context: { step: 'worker_selftest', openclaw_version: openclawVersion, plugin_dir: staged.pluginDirReal, stderr: String(selfTestRes?.error ?? '') },
        fix: 'Check the openclaw-user catalog with "gskills doctor" and run "install.mjs --resume", or undo with "install.mjs --rollback".',
      },
    );
    recordStepFailure('worker_selftest', err);
    throw err;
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

  if (op && journal) {
    journal.commitOp(op.id, {
      applied: {
        plugin_dir: staged.pluginDirReal,
        bundle_sha256: bundle.sha256,
        allow_entry_added: allowEntryAdded,
        file_digests: staged.fileDigests,
      },
      digest: staged.dirDigest,
    });
    op.meta = {
      ...(op.meta ?? {}),
      allow_entry_added: allowEntryAdded,
      plugin_file_digests: staged.fileDigests,
      state_dir: stateDir,
    };
    delete op.meta.last_error_side;
    delete op.meta.last_failed_step;
    journal.save();
  }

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

function cleanupOpenclawConfigEntries(bin, env, stateDir, pluginDirReal, { allowEntryAdded = false, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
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

  // Remove gskills-skill-resolver from plugins.allow ONLY if gskills added it to a pre-existing list
  if (allowEntryAdded && Array.isArray(doc.plugins?.allow) && doc.plugins.allow.includes(OPENCLAW_RESOLVER_PLUGIN_ID)) {
    const remainingAllow = doc.plugins.allow.filter((id) => id !== OPENCLAW_RESOLVER_PLUGIN_ID);
    const r = run(bin, ['config', 'set', 'plugins.allow', JSON.stringify(remainingAllow), '--json'], { env, timeout, input: '' });
    if (isTimeoutResult(r)) { timedOut = true; errors.push('Timed out cleaning plugins.allow'); }
    else if (r.status === 0) cleanedAllow = true;
    else errors.push('Failed to clean plugins.allow: ' + ((r.stderr || r.stdout || '').trim() || ('exit ' + r.status)));
  }

  return { ok: errors.length === 0, timedOut, cleanedLoadPaths, cleanedAllow, error: errors.length ? errors.join('; ') : null };
}

function runOpenclawPluginUninstall(bin, env, { stateDir = null, timeout = OPENCLAW_CLI_TIMEOUT_MS, pluginId = OPENCLAW_RESOLVER_PLUGIN_ID } = {}) {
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
 * uninstall, full uninstall, --no-resolver-only downgrade, and journal rollback).
 * Leaves gbrain-skill-resolver and all unrelated OpenClaw plugins untouched.
 */
export function detachOpenclawPlugin(paths, env, rec = null, { force = false, dryRun = false, preflight = false, log = () => {}, onBeforeMutate = null, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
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
    return { ok: false, verdict: 'foreign', reason: 'OpenClaw plugin "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" is currently registered at ' + reg.foreignPath + ' rather than ' + pluginDirReal + '; refusing to unregister a foreign installation without --force.', fix: foreignPluginFix('detach', reg, OPENCLAW_RESOLVER_PLUGIN_ID, pluginDirReal), modifiedFiles: [], unsafeSymlinks: [] };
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

  if (preflight && needsConfigClean && !bin) {
    return { ok: false, verdict: 'unverifiable', retries: 0, reason: 'openclaw CLI is not on PATH; cannot unregister ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' from ' + (reg.cfg?.path ?? 'openclaw.json'), fix: 'Put openclaw on PATH and re-run install.mjs --rollback.', modifiedFiles: [], unsafeSymlinks: [] };
  }

  if (dryRun) {
    log('  would unregister ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' from OpenClaw and remove ' + pluginDir);
    return { ok: true, dryRun: true, unregistered: false, removedDir: false };
  }

  let notifiedMutate = false;
  const markMutating = () => { if (!notifiedMutate) { notifiedMutate = true; onBeforeMutate?.(); } };
  let unregistered = false, unregisterError = null, timedOut = false;

  if (needsConfigClean && !bin) {
    unregisterError = 'openclaw CLI is not on PATH; cannot unregister ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' from ' + (reg.cfg?.path ?? 'openclaw.json');
  } else if (needsConfigClean && bin) {
    markMutating();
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
    markMutating();
    fs.rmSync(pluginDir, { recursive: true, force: true });
    removedDir = true;
    const parentOc = path.dirname(pluginDir);
    const parentPlugins = path.dirname(parentOc);
    try { fs.rmdirSync(parentOc); } catch {}
    try { fs.rmdirSync(parentPlugins); } catch {}
  }

  return { ok: true, unregistered, removedDir, modifiedFiles: [], unsafeSymlinks: [] };
}

function inspectManagedOpenclawFiles(target, priorFiles, { intendedDigests = null, priorDigests = null, allowAdjacentUnmanaged = true } = {}) {
  const priorFileMap = priorFiles && typeof priorFiles === 'object' ? priorFiles : {};
  const hasPriorEntries = Object.values(priorFileMap).some((c) => typeof c === 'string');
  const empty = { exists: false, targetLst: null, targetUnsafe: false, filesRestored: false, unsafePaths: [], modifiedPaths: [], unexpectedPaths: [], orphanTemps: [] };
  if (!target) return empty;
  const targetLst = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!targetLst) return { ...empty, filesRestored: !hasPriorEntries };
  if (targetLst.isSymbolicLink() || !targetLst.isDirectory()) return { ...empty, exists: true, targetLst, targetUnsafe: true, unsafePaths: [target] };

  const managedNames = [...new Set([...OPENCLAW_PLUGIN_FILES, ...Object.keys(priorFileMap)])];
  const managedSet = new Set(managedNames);
  const unsafePaths = [];
  const modifiedPaths = [];
  const unexpectedPaths = [];
  const orphanTemps = [];

  for (const ent of fs.readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, ent.name);
    if (isManagedOrphanTempName(ent.name)) {
      if (ent.isSymbolicLink() || !ent.isFile()) unsafePaths.push(full);
      orphanTemps.push(full);
    } else if (!allowAdjacentUnmanaged && !managedSet.has(ent.name)) {
      unexpectedPaths.push(full);
    }
  }

  let filesRestored = unexpectedPaths.length === 0 && orphanTemps.length === 0;
  for (const name of managedNames) {
    const full = path.join(target, name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    const hasPrior = typeof priorFileMap[name] === 'string';
    const priorDig = typeof priorDigests?.[name] === 'string' ? priorDigests[name] : (hasPrior ? sha256(priorFileMap[name]) : null);
    const intendedDig = typeof intendedDigests?.[name] === 'string' ? intendedDigests[name] : null;
    if (!st) { if (hasPrior) filesRestored = false; continue; }
    if (st.isSymbolicLink() || !st.isFile()) { unsafePaths.push(full); filesRestored = false; continue; }
    const readRes = readRegularFileBounded(full, { maxBytes: 16 << 20 });
    if (!readRes.ok) {
      filesRestored = false;
      (readRes.reason === 'too_large' ? modifiedPaths : unsafePaths).push(full);
      continue;
    }
    const actualDig = sha256(readRes.buffer);
    const matchesPrior = priorDig !== null && actualDig === priorDig;
    const matchesIntended = intendedDig !== null && actualDig === intendedDig;
    if (hasPrior) {
      if (!matchesPrior) filesRestored = false;
      if (!matchesPrior && !matchesIntended) modifiedPaths.push(full);
    } else {
      filesRestored = false;
      if (!matchesIntended) modifiedPaths.push(full);
    }
  }
  if (unsafePaths.length || unexpectedPaths.length || orphanTemps.length) filesRestored = false;
  return { exists: true, targetLst, targetUnsafe: false, filesRestored, unsafePaths, modifiedPaths, unexpectedPaths, orphanTemps };
}

function restoreManagedOpenclawFiles(target, priorFiles, { force = false, targetLst = null, orphanTemps = [] } = {}) {
  const priorFileMap = priorFiles && typeof priorFiles === 'object' ? priorFiles : {};
  if (targetLst && (targetLst.isSymbolicLink() || !targetLst.isDirectory())) fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true, mode: 0o755 });
  for (const tmpPath of orphanTemps) {
    const lst = fs.lstatSync(tmpPath, { throwIfNoEntry: false });
    if (lst && !lst.isSymbolicLink() && lst.isFile()) fs.rmSync(tmpPath, { force: true });
    else if (lst && force) fs.rmSync(tmpPath, { recursive: true, force: true });
  }
  for (const name of OPENCLAW_PLUGIN_FILES) {
    if (Object.prototype.hasOwnProperty.call(priorFileMap, name) && typeof priorFileMap[name] === 'string') continue;
    const full = path.join(target, name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isFile() && !st.isSymbolicLink()) fs.rmSync(full, { force: true });
    else if (force) fs.rmSync(full, { recursive: true, force: true });
  }
  for (const [name, content] of Object.entries(priorFileMap)) {
    if (typeof content !== 'string') continue;
    const dest = path.join(target, name);
    if (force) {
      const dst = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (dst && (dst.isSymbolicLink() || !dst.isFile())) fs.rmSync(dest, { recursive: true, force: true });
    }
    writeFileAtomic(dest, content, 0o644);
    try { fs.chmodSync(dest, 0o644); } catch {}
  }
}

function evaluateOpenclawPluginConfigRestored(mode, { op = null, before = null, env = process.env, stateDir, pluginDirReal, bin = null, allowEntryAdded = false, force = false, timeout = OPENCLAW_CLI_TIMEOUT_MS }) {
  const reg = inspectOpenclawPluginRegistration({ env, stateDir, pluginDir: pluginDirReal, bin, timeout });
  const srcBefore = before ?? op?.before ?? {};
  const inAllow = Array.isArray(reg.allow) && reg.allow.includes(OPENCLAW_RESOLVER_PLUGIN_ID);

  if (mode === 'upgrade') {
    const needsPriorConfigRestore = Boolean(
      !srcBefore.had_prior_registration || allowEntryAdded || srcBefore.entry_before?.enabled === false ||
      srcBefore.entry_before?.hooks?.allowConversationAccess === false ||
      (srcBefore.entry_before && srcBefore.entry_before?.hooks?.allowConversationAccess === undefined),
    );
    if (!srcBefore.had_prior_registration) {
      const needUninstall = Boolean(reg.verdict === 'ours' || (force && (reg.verdict === 'foreign' || reg.verdict === 'unverifiable' || reg.hasInstall)));
      const needUnsetEntry = Boolean(reg.hasEntry || needUninstall);
      const needCleanupLoadOrAllow = Boolean(reg.oursLoadPaths.length > 0 || (allowEntryAdded && (inAllow || reg.verdict === 'unverifiable')));
      const configRestored = Boolean(reg.verdict === 'none' && !reg.hasEntry && !reg.hasInstall && reg.oursLoadPaths.length === 0 && (!allowEntryAdded || !inAllow));
      return { reg, needsPriorConfigRestore, configRestored, hasPendingConfigSteps: Boolean(needUninstall || needUnsetEntry || needCleanupLoadOrAllow), steps: { needUninstall, needUnsetEntry, needCleanupLoadOrAllow } };
    }
    const hasActiveEntry = Boolean(reg.verdict === 'ours' || reg.hasEntry);
    const needAllowRemove = Boolean(allowEntryAdded && (inAllow || reg.verdict === 'unverifiable'));
    const needDisable = Boolean(hasActiveEntry && srcBefore.entry_before?.enabled === false && reg.entry?.enabled !== false);
    const needConvFalse = Boolean(hasActiveEntry && srcBefore.entry_before?.hooks?.allowConversationAccess === false && reg.entry?.hooks?.allowConversationAccess !== false);
    const needConvUnset = Boolean(hasActiveEntry && srcBefore.entry_before && srcBefore.entry_before?.hooks?.allowConversationAccess === undefined && reg.entry?.hooks?.allowConversationAccess !== undefined);
    const hasPendingConfigSteps = Boolean(needAllowRemove || needDisable || needConvFalse || needConvUnset);
    return { reg, needsPriorConfigRestore, configRestored: reg.verdict !== 'foreign' && reg.verdict !== 'unverifiable' && !hasPendingConfigSteps, hasPendingConfigSteps, steps: { needAllowRemove, needDisable, needConvFalse, needConvUnset } };
  }

  if (!srcBefore.had_prior_registration) {
    return { reg, configRestored: true, hasPendingConfigSteps: false, steps: { needInstallLink: false, needEntryRestore: false, needEnable: false, needAllowRestore: false } };
  }
  const hasEntryBefore = Boolean(srcBefore.entry_before && typeof srcBefore.entry_before === 'object');
  if (reg.verdict === 'foreign' || reg.verdict === 'unverifiable') {
    return { reg, configRestored: false, hasPendingConfigSteps: true, steps: { needInstallLink: true, needEntryRestore: hasEntryBefore, needEnable: !hasEntryBefore, needAllowRestore: Boolean(srcBefore.was_in_allow) } };
  }
  const needInstallLink = reg.verdict !== 'ours';
  const entryRestored = hasEntryBefore ? deepEqualJson(reg.entry, srcBefore.entry_before) : reg.entry?.enabled === true;
  const needEntryRestore = hasEntryBefore && (!entryRestored || needInstallLink);
  const needEnable = !hasEntryBefore && (!entryRestored || needInstallLink);
  const needAllowRestore = Boolean(srcBefore.was_in_allow && Array.isArray(reg.allow) && reg.allow.length > 0 && !inAllow);
  const hasPendingConfigSteps = Boolean(needInstallLink || needEntryRestore || needEnable || needAllowRestore);
  return { reg, configRestored: !hasPendingConfigSteps, hasPendingConfigSteps, steps: { needInstallLink, needEntryRestore, needEnable, needAllowRestore } };
}

function runRollbackCliStep(bin, argv, env, label, { stateDir = null, stillPresentCheck = null, fix = null, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
  const r = run(bin, argv, { env, timeout, input: '' });
  if (isTimeoutResult(r)) {
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Timed out trying to ' + label + ' during rollback.', {
      side: 'partial',
      retries: 2,
      fix: 'Re-run install.mjs --rollback once OpenClaw CLI is responsive.',
    });
  }
  if (r.status !== 0) {
    if (stillPresentCheck && stateDir) {
      const after = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
      if (!after.error && !stillPresentCheck(after.doc)) return r;
    }
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Failed to ' + label + ' during rollback: ' + ((r.stderr || r.stdout || '').trim() || ('exit ' + r.status)), {
      fix: fix ?? ('Run openclaw ' + argv.map((a) => shellQuote(a)).join(' ') + ', then re-run install.mjs --rollback.'),
    });
  }
  return r;
}

/**
 * Journal compare-and-swap rollback handler for kind: 'openclaw_plugin'.
 */
export function rollbackOpenclawPluginOp(op, { paths, env = process.env, force = false, dryRun = false, preflight = false, log = () => {}, resuming = false, onBeforeMutate = null, timeout = OPENCLAW_CLI_TIMEOUT_MS }) {
  const isResuming = Boolean(resuming || op?.rollback_state === 'in_progress');
  const target = op?.target ?? null;
  const readCurrentDigest = () => {
    const lst = target ? fs.lstatSync(target, { throwIfNoEntry: false }) : null;
    if (!target || !lst || lst.isSymbolicLink() || !lst.isDirectory()) return null;
    try { return pathDigest(target); }
    catch (err) { throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot inspect OpenClaw plugin directory ' + target + ': ' + (err?.message || String(err)), { side: 'none', fix: 'Inspect permissions and symlinks in ' + target + ', or retry with install.mjs --rollback --force.' }); }
  };
  const stateDir = op?.meta?.state_dir ?? op?.before?.state_dir ?? openclaw.openclawStateDir(env);
  const allowEntryAdded = Boolean(op?.meta?.allow_entry_added ?? op?.applied?.allow_entry_added);
  const priorFiles = op?.before?.had_prior_files && op?.before?.prior_files && typeof op.before.prior_files === 'object' ? op.before.prior_files : null;

  let notifiedMutate = false;
  const markMutating = () => { if (!notifiedMutate && !dryRun) { notifiedMutate = true; onBeforeMutate?.(); } };

  // Upgrade/reinstall rollback: restore prior plugin files and preserve or clean prior registration
  if (op?.before?.existed && priorFiles && target) {
    const intendedDigests = (op.meta?.intended_file_digests && typeof op.meta.intended_file_digests === 'object' ? op.meta.intended_file_digests : null)
      ?? (op.applied?.file_digests && typeof op.applied.file_digests === 'object' ? op.applied.file_digests : null)
      ?? (op.meta?.plugin_file_digests && typeof op.meta.plugin_file_digests === 'object' ? op.meta.plugin_file_digests : null);
    const priorDigests = op.meta?.prior_file_digests && typeof op.meta.prior_file_digests === 'object'
      ? op.meta.prior_file_digests
      : Object.fromEntries(Object.entries(priorFiles).filter(([, c]) => typeof c === 'string').map(([n, c]) => [n, sha256(c)]));
    const fileState = inspectManagedOpenclawFiles(target, priorFiles, { intendedDigests, priorDigests, allowAdjacentUnmanaged: true });
    const bin = which('openclaw', env);
    const pluginDirReal = canonicalLeafPath(target);
    const cfgEval = evaluateOpenclawPluginConfigRestored('upgrade', { op, env, stateDir, pluginDirReal, bin, allowEntryAdded, force, timeout });

    // Fail closed on foreign or unverifiable registration whenever op is applied
    // or rollback would mutate OpenClaw config (preserving pending file-only rollback).
    if (!force && (op.status === 'applied' || cfgEval.needsPriorConfigRestore)) {
      throwBlockedRegistration(
        cfgEval.reg,
        OPENCLAW_RESOLVER_PLUGIN_ID,
        pluginDirReal,
        'OpenClaw plugin "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" is currently registered at ' + cfgEval.reg.foreignPath + ' rather than ' + pluginDirReal + '; refusing to modify or unregister a foreign installation during rollback without --force.',
      );
    }

    if (!force) {
      if (fileState.targetUnsafe) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'OpenClaw plugin path ' + target + ' is no longer a regular directory.', { side: 'none', fix: 'Inspect ' + target + ' or retry with install.mjs --rollback --force.' });
      }
      if (fileState.unsafePaths.length > 0) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'OpenClaw plugin contains symlinked or non-regular managed path(s): ' + fileState.unsafePaths.join(', ') + '; refusing to overwrite without --force.', { side: 'none', fix: 'Inspect ' + target + ' or retry with install.mjs --rollback --force.' });
      }
      if (isResuming || op.status === 'pending') {
        if (fileState.modifiedPaths.length > 0) {
          throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'OpenClaw plugin file(s) changed after an interrupted ' + (isResuming ? 'rollback' : 'upgrade') + ': ' + fileState.modifiedPaths.join(', ') + '; refusing to overwrite concurrent edits.', { side: 'none', fix: 'Inspect or back up your edits, or retry with install.mjs --rollback --force.' });
        }
      } else if (op.status === 'applied' && op.digest) {
        const currentDigest = readCurrentDigest();
        if (currentDigest && currentDigest !== op.digest) {
          throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'OpenClaw plugin directory ' + target + ' changed after gskills staged it; refusing to overwrite concurrent edits.', { side: 'none', fix: 'Run install.mjs --rollback --force to overwrite, or remove ' + target + ' manually.' });
        }
      }
    }

    const forceCleanSymlinkLoadPaths = Boolean(force && !op.before.had_prior_registration && fileState.targetUnsafe && fileState.targetLst?.isSymbolicLink() && hasMatchingOrRelativeLoadPath(cfgEval.reg.loadPaths, env, pluginDirReal));
    const runConfigRestore = Boolean(cfgEval.hasPendingConfigSteps || forceCleanSymlinkLoadPaths);
    if (fileState.filesRestored && !runConfigRestore) {
      if (dryRun) { log('  OpenClaw plugin files and config at ' + target + ' are already restored'); return { status: 'dry_run', surgical: true, reconciled: isResuming }; }
      return { status: 'restored', surgical: true, reconciled: isResuming };
    }
    if ((!dryRun || preflight) && runConfigRestore && !bin) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'openclaw CLI is not on PATH; refusing to restore plugin files before OpenClaw plugin configuration can be rolled back.', { side: 'none', fix: 'Put openclaw on PATH and re-run install.mjs --rollback.' });
    }
    if (dryRun) {
      log('  would restore prior OpenClaw plugin files in ' + target + (op.before.had_prior_registration ? ' (keeping prior registration)' : ' and unregister newly added OpenClaw config entries'));
      return { status: 'dry_run', surgical: true };
    }

    // Restore OpenClaw CLI config BEFORE writing prior files so any CLI failure leaves
    // target matching op.digest and allows clean retry without --force.
    if (runConfigRestore && bin) {
      markMutating();
      if (force && fileState.targetUnsafe && fileState.targetLst?.isSymbolicLink()) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      const s = cfgEval.steps;
      if (!op.before.had_prior_registration) {
        if (s.needUninstall) {
          const unRes = runOpenclawPluginUninstall(bin, env, { stateDir, timeout });
          if (!unRes.ok) {
            throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Failed to unregister ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' during rollback: ' + unRes.error, { retries: unRes.timedOut ? 2 : 0, fix: 'Run openclaw plugins uninstall ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' --force --keep-files, then re-run install.mjs --rollback.' });
          }
        }
        if (s.needUnsetEntry) {
          runRollbackCliStep(bin, ['config', 'unset', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID], env, 'unset plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID, {
            stateDir, timeout, stillPresentCheck: (doc) => Boolean(doc?.plugins?.entries?.[OPENCLAW_RESOLVER_PLUGIN_ID]),
          });
        }
        if (s.needCleanupLoadOrAllow || s.needUninstall || forceCleanSymlinkLoadPaths) {
          const cleanRes = cleanupOpenclawConfigEntries(bin, env, stateDir, pluginDirReal, { allowEntryAdded, timeout });
          if (!cleanRes.ok) {
            throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Failed to clean OpenClaw plugin config entries during rollback: ' + cleanRes.error, { retries: cleanRes.timedOut ? 2 : 0, fix: 'Repair OpenClaw plugin config and re-run install.mjs --rollback.' });
          }
          const verRes = verifyOpenclawLoadPathsCleaned(bin, env, stateDir, pluginDirReal, cfgEval.reg, { force, timeout });
          if (!verRes.ok) {
            throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', verRes.error, { retries: verRes.timedOut ? 2 : 0, fix: 'Remove the remaining plugins.load.paths entry from ' + (cfgEval.reg.cfg?.path ?? 'openclaw.json') + ' and re-run install.mjs --rollback.' });
          }
        }
      } else {
        if (s.needAllowRemove) {
          const curCfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
          if (curCfg.error) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot read current OpenClaw plugins.allow during rollback (' + curCfg.error + '); refusing to overwrite host allowlist.', { fix: 'Remove "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" from plugins.allow manually if needed, or repair ' + curCfg.path + '.' });
          const curAllow = Array.isArray(curCfg.doc?.plugins?.allow) ? curCfg.doc.plugins.allow : null;
          if (curAllow && curAllow.includes(OPENCLAW_RESOLVER_PLUGIN_ID)) {
            runRollbackCliStep(bin, ['config', 'set', 'plugins.allow', JSON.stringify(curAllow.filter((id) => id !== OPENCLAW_RESOLVER_PLUGIN_ID)), '--json'], env, 'remove "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" from plugins.allow', { timeout, fix: 'Remove "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" from plugins.allow manually.' });
          }
        }
        if (s.needDisable) {
          runRollbackCliStep(bin, ['config', 'set', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID + '.enabled', 'false'], env, 'restore disabled plugin state', { timeout });
        }
        if (s.needConvFalse) {
          runRollbackCliStep(bin, ['config', 'set', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID + '.hooks.allowConversationAccess', 'false'], env, 'restore prior allowConversationAccess=false', { timeout });
        } else if (s.needConvUnset) {
          runRollbackCliStep(bin, ['config', 'unset', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID + '.hooks.allowConversationAccess'], env, 'unset allowConversationAccess', {
            stateDir, timeout, stillPresentCheck: (doc) => doc?.plugins?.entries?.[OPENCLAW_RESOLVER_PLUGIN_ID]?.hooks?.allowConversationAccess !== undefined,
          });
        }
      }
    }

    if (!fileState.filesRestored) {
      markMutating();
      restoreManagedOpenclawFiles(target, priorFiles, {
        force,
        targetLst: fileState.targetLst,
        orphanTemps: fileState.orphanTemps,
      });
    }
    return { status: 'restored', surgical: true };
  }

  if (!target) return { status: 'noop', surgical: true };

  if (!isResuming && op.status === 'applied' && op.digest && !force) {
    const currentDigest = readCurrentDigest();
    if (currentDigest && currentDigest !== op.digest) {
      throw new GskillsError(
        'GSKILLS_ROLLBACK_BLOCKED',
        'OpenClaw plugin directory ' + target + ' changed after gskills staged it; refusing to overwrite concurrent edits.',
        { side: 'none', fix: 'Run install.mjs --rollback --force to overwrite, or remove ' + target + ' manually.' },
      );
    }
  }

  const rec = {
    plugin_dir: target,
    state_dir: stateDir,
    allow_entry_added: allowEntryAdded,
    plugin_file_digests: op.meta?.plugin_file_digests ?? op.applied?.file_digests ?? op.meta?.intended_file_digests ?? null,
    openclaw_delivery: 'plugin',
  };
  const res = detachOpenclawPlugin(paths, env, rec, { force, dryRun, preflight, log, onBeforeMutate: markMutating, timeout });
  if (!res.ok) {
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', res.reason ?? 'Could not roll back OpenClaw plugin.', {
      side: 'none',
      retries: res.timedOut ? 2 : 0,
      context: {
        ...(res.verdict ? { verdict: res.verdict } : {}),
        ...(res.timedOut ? { timed_out: true } : {}),
        plugin_dir: target,
      },
      fix: res.fix ?? ('Inspect OpenClaw plugin state for "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" and retry with install.mjs --rollback.'),
    });
  }
  return {
    status: dryRun ? 'dry_run' : 'restored',
    surgical: true,
    ...(res.alreadyDetached && isResuming ? { reconciled: true } : {}),
  };
}

/**
 * Dedicated rollback handler for linked-plugin --config-plan journal records
 * (separate from legacy skills.load.extraDirs plans).
 */
export function rollbackOpenclawPluginPlan(plan, { paths, env = process.env, force = false, dryRun = false, log = () => {}, timeout = OPENCLAW_CLI_TIMEOUT_MS } = {}) {
  const pluginId = plan?.plugin_id ?? OPENCLAW_RESOLVER_PLUGIN_ID;
  if (plan?.mode === 'openclaw-plugin-detach') {
    if (dryRun) {
      log('  would leave OpenClaw plugin ' + pluginId + ' host config unchanged (printed by --config-plan only)');
      return { status: 'dry_run' };
    }
    return { status: 'noop' };
  }
  const pluginPath = canonicalLeafPath(plan?.plugin_path ?? pluginDirFor(paths));
  const stateDir = plan?.state_dir ?? openclaw.openclawStateDir(env);
  const reg = inspectOpenclawPluginRegistration({ env, stateDir, pluginDir: pluginPath, pluginId, timeout });

  if (reg.verdict === 'unverifiable') {
    if (dryRun) { log('  would check whether OpenClaw config was changed by --config-plan for ' + pluginId + ' at ' + pluginPath + ' before rolling back staged files (' + (reg.detail || reg.reason) + ')'); return { status: 'dry_run' }; }
    if (!force) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', unverifiablePluginReason(reg, pluginId, reg.cfg?.path) + ' Refusing to roll back staged files while OpenClaw config state is unknown.', {
        side: 'none', retries: reg.timedOut ? 2 : 0, context: { verdict: 'unverifiable', reason: reg.reason, timed_out: Boolean(reg.timedOut), plugin_dir: pluginPath }, fix: unverifiablePluginFix('rollback', reg, pluginId, reg.cfg?.path),
      });
    }
    return { status: 'forced' };
  }

  const curAllow = reg.allow;
  const inAllow = Boolean(curAllow && curAllow.includes(pluginId));
  const entryNow = reg.entry;

  if (plan?.prior_registered) {
    if (reg.verdict === 'foreign') {
      if (dryRun) {
        log('  would stop rollback because OpenClaw currently registers a separate "' + pluginId + '" plugin at ' + reg.foreignPath);
        return { status: 'dry_run', blocked: !force };
      }
      if (!force) {
        throwBlockedRegistration(reg, pluginId, pluginPath, 'OpenClaw plugin "' + pluginId + '" is currently registered at ' + reg.foreignPath + ' rather than ' + pluginPath + '; refusing to roll back upgrade --config-plan over a foreign registration without --force.');
      }
      return { status: 'forced' };
    }
    const undoParts = [];
    if (plan.prior_enabled !== true && entryNow?.enabled === true) {
      undoParts.push(plan.prior_enabled === false
        ? 'openclaw config set plugins.entries.' + pluginId + '.enabled false'
        : 'openclaw config unset plugins.entries.' + pluginId + '.enabled');
    }
    if (plan.prior_allow_conversation_access !== true && entryNow?.hooks?.allowConversationAccess === true) {
      undoParts.push(plan.prior_allow_conversation_access === false
        ? 'openclaw config set plugins.entries.' + pluginId + '.hooks.allowConversationAccess false'
        : 'openclaw config unset plugins.entries.' + pluginId + '.hooks.allowConversationAccess');
    }
    if (plan.allow_entry_added === true && inAllow) {
      undoParts.push('openclaw config set plugins.allow ' + shellQuote(JSON.stringify(curAllow.filter((id) => id !== pluginId))) + ' --strict-json --expect-current-json ' + shellQuote(JSON.stringify(curAllow)));
    }
    if (undoParts.length > 0 && !force) {
      const undoCmds = undoParts.join(' && ');
      if (dryRun) {
        log('  would stop rollback while OpenClaw holds config changes from the printed upgrade --config-plan (' + undoCmds + ')');
        return { status: 'dry_run', blocked: true };
      }
      throw new GskillsError(
        'GSKILLS_ROLLBACK_BLOCKED',
        'OpenClaw config holds changes from the printed upgrade --config-plan for ' + pluginId + '. Revert those host config edits before rolling back the staged plugin files. Nothing was changed.',
        {
          side: 'none',
          fix: 'Revert the applied config-plan edits first: ' + undoCmds + ', then re-run install.mjs --rollback (or pass --force).',
        },
      );
    }
    if (dryRun) {
      log('  would restore prior OpenClaw plugin files at ' + pluginPath + ' from journal before-images while keeping the existing OpenClaw registration');
      return { status: 'dry_run' };
    }
    return { status: 'noop', preservedExistingRegistration: true };
  }

  if (reg.verdict === 'foreign') {
    if (reg.pointsAtOurs && !force) {
      if (dryRun) { log('  would stop rollback while OpenClaw plugins.load.paths still references staged ' + pluginPath + ' alongside separate plugin at ' + reg.foreignPath); return { status: 'dry_run', blocked: true }; }
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'OpenClaw plugins.load.paths references staged plugin directory ' + pluginPath + ' alongside a separate "' + pluginId + '" plugin at ' + reg.foreignPath + '. Nothing was changed.', {
        side: 'none', retries: 0, context: { verdict: 'foreign', foreign_path: reg.foreignPath, source: reg.source, plugin_dir: pluginPath }, fix: foreignPluginFix('rollback_plan_ours_and_foreign', reg, pluginId, pluginPath),
      });
    }
    if (dryRun) { log('  would remove unapplied staged OpenClaw plugin files at ' + pluginPath + ' without touching the separate "' + pluginId + '" plugin at ' + reg.foreignPath); return { status: 'dry_run' }; }
    return { status: 'noop' };
  }

  if (reg.verdict === 'ours' && !force) {
    const undoCmds = [
      'openclaw plugins uninstall ' + pluginId + ' --force --keep-files',
      'openclaw config unset plugins.entries.' + pluginId,
      ...(plan?.allow_entry_added === true && inAllow
        ? ['openclaw config set plugins.allow ' + shellQuote(JSON.stringify(curAllow.filter((id) => id !== pluginId))) + ' --strict-json --expect-current-json ' + shellQuote(JSON.stringify(curAllow))]
        : []),
    ].join(' && ');
    if (dryRun) {
      log('  would stop rollback while OpenClaw still registers ' + pluginId + ' at ' + pluginPath + ' and print the uninstall commands (' + undoCmds + ')');
      return { status: 'dry_run', blocked: true };
    }
    throw new GskillsError(
      'GSKILLS_ROLLBACK_BLOCKED',
      'OpenClaw currently registers ' + pluginId + ' at ' + pluginPath + ' (from the printed --config-plan). Removing the staged plugin files now would leave OpenClaw pointing at a missing directory. Nothing was changed.',
      {
        side: 'none',
        fix: 'Unregister the plugin first: ' + undoCmds + ', then re-run install.mjs --rollback (or pass --force).',
      },
    );
  }
  if (dryRun) {
    log('  would remove staged OpenClaw plugin files for unapplied --config-plan (' + pluginId + ' at ' + pluginPath + '); OpenClaw host config was not modified');
    return { status: 'dry_run' };
  }
  return { status: 'noop' };
}

/**
 * Snapshot an active linked OpenClaw plugin directory + registration before a
 * delivery-mode detach so --rollback can restore both files and OpenClaw config.
 */
export function snapshotOpenclawPluginForDetach(paths, env, rec) {
  const pluginDir = rec?.plugin_dir ?? rec?.plugin_path ?? pluginDirFor(paths);
  const pluginDirReal = canonicalLeafPath(pluginDir);
  const stateDir = rec?.state_dir ?? openclaw.openclawStateDir(env);
  const cfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
  if (cfg.error) {
    throw new GskillsError(
      'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
      'Cannot read OpenClaw plugins configuration before detaching ' + OPENCLAW_RESOLVER_PLUGIN_ID + ': ' + cfg.error,
      {
        side: 'none',
        context: { step: 'openclaw-plugin-detach', config_path: cfg.path, plugin_dir: pluginDirReal },
        fix: 'Ensure ' + cfg.path + ' is a readable OpenClaw config file (or valid symlink to one) and openclaw CLI answers "openclaw config get plugins --json", then retry.',
      },
    );
  }
  const priorFiles = {};
  let existed = false;
  const lst = fs.lstatSync(pluginDir, { throwIfNoEntry: false });
  if (lst && !lst.isSymbolicLink() && lst.isDirectory()) {
    existed = true;
    for (const name of OPENCLAW_PLUGIN_FILES) {
      const full = path.join(pluginDir, name);
      const fst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!fst || fst.isSymbolicLink() || !fst.isFile()) continue;
      priorFiles[name] = fs.readFileSync(full, 'utf8');
    }
  }
  const reg = inspectOpenclawPluginRegistration({ env, stateDir, pluginDir: pluginDirReal, cfg });
  const hadPriorReg = Boolean(reg.verdict === 'ours' || reg.pointsAtOurs || (reg.verdict === 'unverifiable' && (reg.hasInstall || reg.hasEntry)));
  const entryBefore = hadPriorReg ? reg.entry : null;
  const installBefore = hadPriorReg ? reg.install : null;
  const wasInAllow = Boolean(Array.isArray(reg.allow) && reg.allow.includes(OPENCLAW_RESOLVER_PLUGIN_ID));
  return {
    pluginDirReal,
    stateDir,
    existed: Boolean(existed || hadPriorReg),
    had_prior_files: Object.keys(priorFiles).length > 0,
    prior_files: existed ? priorFiles : null,
    had_prior_registration: hadPriorReg,
    registration_verdict: reg.verdict,
    entry_before: entryBefore,
    install_before: installBefore,
    was_in_allow: wasInAllow,
    allow_entry_added: Boolean(rec?.allow_entry_added),
    bundle_sha256: rec?.bundle_sha256 ?? null,
    live_bundle_sha256: rec?.live_bundle_sha256 ?? null,
    previous_bundle_sha256: rec?.previous_bundle_sha256 ?? null,
  };
}

/**
 * Journal rollback handler for kind: 'openclaw_plugin_detach'.
 * Preflights destination + OpenClaw registration, reconciles partial crash-retry
 * state, restores detached plugin files, and restores the full captured entry
 * (including enabled, config/excludedAgentIds, hooks) and plugins.allow.
 */
export function rollbackOpenclawPluginDetachOp(op, { paths, env = process.env, force = false, dryRun = false, preflight = false, log = () => {}, resuming = false, onBeforeMutate = null, timeout = OPENCLAW_CLI_TIMEOUT_MS }) {
  const isResuming = Boolean(resuming || op?.rollback_state === 'in_progress');
  const target = op?.target ?? null;
  const before = op?.before ?? {};
  const priorFiles = before.had_prior_files && before.prior_files && typeof before.prior_files === 'object' ? before.prior_files : null;
  if (!before.existed || !target) return { status: 'noop', surgical: true };

  const targetLst = fs.lstatSync(target, { throwIfNoEntry: false });
  const targetUnsafe = Boolean(targetLst && (targetLst.isSymbolicLink() || !targetLst.isDirectory()));
  const fileState = priorFiles
    ? inspectManagedOpenclawFiles(target, priorFiles, { allowAdjacentUnmanaged: false })
    : { exists: Boolean(targetLst), targetLst, targetUnsafe, filesRestored: true, unsafePaths: targetUnsafe ? [target] : [], modifiedPaths: [], unexpectedPaths: [], orphanTemps: [] };

  if (fileState.targetUnsafe && (!force || !priorFiles)) {
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot restore detached OpenClaw plugin into non-directory ' + target + '.', {
      side: 'none',
      fix: 'Remove ' + target + (priorFiles ? ' or retry with install.mjs --rollback --force.' : ' and restore a regular plugin directory before retrying install.mjs --rollback.'),
    });
  }
  if (!force && priorFiles) {
    if (fileState.unsafePaths.length > 0 || fileState.unexpectedPaths.length > 0) {
      const bad = fileState.unsafePaths[0] ?? fileState.unexpectedPaths[0];
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Destination ' + target + ' contains unexpected or modified path ' + bad + ' after detach; refusing to overwrite without --force.', {
        side: 'none',
        fix: 'Inspect ' + target + ' or retry with install.mjs --rollback --force.',
      });
    }
    if (fileState.modifiedPaths.length > 0) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Destination ' + fileState.modifiedPaths[0] + ' was modified after detach; refusing to overwrite without --force.', {
        side: 'none',
        fix: 'Inspect ' + target + ' or retry with install.mjs --rollback --force.',
      });
    }
  }

  const bin = which('openclaw', env);
  const stateDir = op.meta?.state_dir ?? before.state_dir ?? openclaw.openclawStateDir(env);
  const replacedTargetSymlink = Boolean(fileState.targetUnsafe && fileState.targetLst?.isSymbolicLink());
  const targetReal = canonicalLeafPath(target);
  let cfgEval = evaluateOpenclawPluginConfigRestored('detach', {
    op,
    before,
    env,
    stateDir,
    pluginDirReal: targetReal,
    bin,
    force,
    timeout,
  });

  if (before.had_prior_registration && !force) {
    throwBlockedRegistration(
      cfgEval.reg,
      OPENCLAW_RESOLVER_PLUGIN_ID,
      targetReal,
      'Another "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" plugin is now registered at ' + cfgEval.reg.foreignPath + '; refusing to overwrite without --force.',
    );
  }

  const filesAlreadyDone = !priorFiles || fileState.filesRestored;
  let configAlreadyDone = !before.had_prior_registration || cfgEval.configRestored;
  if (filesAlreadyDone && configAlreadyDone) {
    if (dryRun) {
      log('  detached OpenClaw plugin ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' at ' + target + ' is already restored');
      return { status: 'dry_run', surgical: true, reconciled: isResuming };
    }
    return { status: 'restored', surgical: true, reconciled: isResuming };
  }

  if ((!dryRun || preflight) && before.had_prior_registration && !configAlreadyDone) {
    if (!bin) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'openclaw CLI is not on PATH; cannot re-register ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' at ' + target + '.', { side: 'none', fix: 'Put openclaw on PATH and re-run install.mjs --rollback.' });
    if (!priorFiles && (!targetLst || targetLst.isSymbolicLink() || !targetLst.isDirectory())) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot re-link OpenClaw plugin because ' + target + ' is not a regular directory.', { side: 'none', fix: 'Restore a regular directory at ' + target + ' before re-linking ' + OPENCLAW_RESOLVER_PLUGIN_ID + '.' });
  }

  if (dryRun) {
    log('  would restore detached OpenClaw plugin ' + OPENCLAW_RESOLVER_PLUGIN_ID + ' at ' + target);
    return { status: 'dry_run', surgical: true };
  }

  let notifiedMutate = false;
  const markMutating = () => {
    if (!notifiedMutate) {
      notifiedMutate = true;
      onBeforeMutate?.();
    }
  };

  if (priorFiles && !fileState.filesRestored) {
    markMutating();
    restoreManagedOpenclawFiles(target, priorFiles, {
      force,
      targetLst: fileState.targetLst,
      orphanTemps: fileState.orphanTemps,
    });
  }

  const linkTargetReal = canonicalLeafPath(target);
  if (replacedTargetSymlink || linkTargetReal !== targetReal) {
    cfgEval = evaluateOpenclawPluginConfigRestored('detach', { op, before, env, stateDir, pluginDirReal: linkTargetReal, bin, force, timeout });
    configAlreadyDone = !before.had_prior_registration || cfgEval.configRestored;
  }

  if (before.had_prior_registration && !configAlreadyDone) {
    const postLst = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!postLst || postLst.isSymbolicLink() || !postLst.isDirectory()) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot re-link OpenClaw plugin because ' + target + ' is not a regular directory.', {
        side: 'none',
        fix: 'Restore a regular directory at ' + target + ' before re-linking ' + OPENCLAW_RESOLVER_PLUGIN_ID + '.',
      });
    }
    markMutating();
    let didInstallLink = false;
    if (cfgEval.steps.needInstallLink || (force && cfgEval.reg.verdict !== 'ours')) {
      runRollbackCliStep(bin, ['plugins', 'install', '--link', linkTargetReal, '--force', '--accept-capabilities'], env, 're-link ' + OPENCLAW_RESOLVER_PLUGIN_ID, { timeout });
      didInstallLink = true;
    }
    if (before.entry_before && typeof before.entry_before === 'object') {
      if (didInstallLink || cfgEval.steps.needEntryRestore) {
        runRollbackCliStep(bin, ['config', 'set', 'plugins.entries.' + OPENCLAW_RESOLVER_PLUGIN_ID, JSON.stringify(before.entry_before), '--json'], env, 'restore plugin entry config for ' + OPENCLAW_RESOLVER_PLUGIN_ID, { timeout });
      }
    } else if (didInstallLink || cfgEval.steps.needEnable) {
      runRollbackCliStep(bin, ['plugins', 'enable', OPENCLAW_RESOLVER_PLUGIN_ID], env, 're-enable ' + OPENCLAW_RESOLVER_PLUGIN_ID, { timeout });
    }
    if (before.was_in_allow && cfgEval.steps.needAllowRestore) {
      const curCfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
      if (curCfg.error) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot read current OpenClaw plugins.allow while restoring detached plugin: ' + curCfg.error, {
          fix: 'Re-add "' + OPENCLAW_RESOLVER_PLUGIN_ID + '" to plugins.allow manually.',
        });
      }
      const curAllow = Array.isArray(curCfg.doc?.plugins?.allow) ? curCfg.doc.plugins.allow : null;
      if (curAllow && curAllow.length > 0 && !curAllow.includes(OPENCLAW_RESOLVER_PLUGIN_ID)) {
        runRollbackCliStep(bin, ['config', 'set', 'plugins.allow', JSON.stringify([...curAllow, OPENCLAW_RESOLVER_PLUGIN_ID]), '--json'], env, 'restore plugins.allow entry for ' + OPENCLAW_RESOLVER_PLUGIN_ID, { timeout });
      }
    }
  }
  return { status: 'restored', surgical: true };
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

export function preflightOpenclawMetaSkill(wsRoot, env, stateDir, priorOc = null, { force = false } = {}) {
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
        if (priorOc.meta_skill_digest === existingDigest || force) {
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
 * with a durable CAS workspace_meta_skill journal operation. Zero openclaw.json edits.
 */
export function installOpenclawMetaSkill(wsRoot, gskillsBin, { env = process.env, stateDir = null, journal = null, priorOc = null, force = false, dryRun = false, log = () => {} } = {}) {
  const pre = preflightOpenclawMetaSkill(wsRoot, env, stateDir, priorOc, { force });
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

  const existed = fs.existsSync(pre.metaFile);
  const before = existed ? fs.readFileSync(pre.metaFile, 'utf8') : null;
  const beforeDigest = typeof before === 'string' ? sha256(before) : null;
  let opId = null;
  if (journal) {
    opId = journal.recordOp({
      kind: 'workspace_meta_skill',
      harness: 'openclaw',
      target: pre.metaFile,
      before,
      applied: null,
      meta: { workspace: pre.wsRootReal, meta_dir: pre.metaDir, before_digest: beforeDigest, intended_digest: digest },
    });
  }
  fs.mkdirSync(pre.metaDir, { recursive: true });
  writeFileAtomic(pre.metaFile, text, 0o644);
  if (opId && journal) {
    journal.commitOp(opId, { applied: text, digest });
  }
  return { dryRun: false, metaDir: pre.metaDir, metaFile: pre.metaFile, digest, tokens };
}

export function rollbackOpenclawMetaSkillOp(op, { force = false, dryRun = false, resuming = false, onBeforeMutate = null } = {}) {
  const isResuming = Boolean(resuming || op?.rollback_state === 'in_progress');
  const target = op?.target ?? null;
  if (!target) return { status: 'noop' };
  const lst = fs.lstatSync(target, { throwIfNoEntry: false });
  const hasBefore = typeof op.before === 'string';
  const beforeDig = hasBefore ? (op.meta?.before_digest ?? sha256(op.before)) : null;
  const intendedDig = op.digest ?? op.meta?.intended_digest ?? null;

  const noopRes = () => ({ status: dryRun ? 'dry_run' : 'restored', surgical: true, noop: true, ...(isResuming ? { reconciled: true } : {}) });
  if (!lst) {
    if (!hasBefore) return noopRes();
  } else if (lst.isSymbolicLink() || !lst.isFile()) {
    if (!force) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Meta-skill ' + target + ' is no longer a regular file.', { side: 'none', fix: 'Run install.mjs --rollback --force or inspect ' + target + '.' });
  } else {
    const readRes = readRegularFileBounded(target, { maxBytes: 16 << 20 });
    if (!readRes.ok && !force) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Meta-skill ' + target + ' could not be safely read (' + readRes.reason + ').', { side: 'none', fix: 'Inspect ' + target + ' or run install.mjs --rollback --force.' });
    const actual = readRes.ok ? sha256(readRes.buffer) : null;
    if (hasBefore && actual !== null && actual === beforeDig && (isResuming || op.status === 'pending' || op.meta?.detached === true)) return noopRes();
    if (!force) {
      const rbFix = 'Inspect ' + target + ' or run install.mjs --rollback --force to overwrite.';
      if (op.meta?.detached === true) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'A new or modified file exists at ' + target + ' after gskills detached the meta-skill; refusing to overwrite without --force.', { side: 'none', fix: rbFix });
      if ((isResuming || op.status === 'pending') && (!intendedDig || actual !== intendedDig)) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Meta-skill ' + target + (isResuming ? ' changed during interrupted rollback; refusing to overwrite concurrent edits.' : ' was modified after an interrupted install; refusing to overwrite without --force.'), { side: 'none', fix: rbFix });
      }
      if (!isResuming && op.status === 'applied' && op.digest && actual !== op.digest) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Meta-skill ' + target + ' changed after gskills wrote it; refusing to overwrite concurrent edits.', { side: 'none', fix: 'Run install.mjs --rollback --force to overwrite.' });
      }
    }
  }

  if (dryRun) return { status: 'dry_run', surgical: true };
  onBeforeMutate?.();
  if (hasBefore) {
    if (force && lst && (lst.isSymbolicLink() || !lst.isFile())) fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFileAtomic(target, op.before, 0o644);
  } else {
    fs.rmSync(target, { recursive: true, force: true });
    try { fs.rmdirSync(path.dirname(target)); } catch {}
    try { fs.rmdirSync(path.dirname(path.dirname(target))); } catch {}
  }
  return { status: 'restored', surgical: true };
}

export function detachOpenclawMetaSkill(wsRoot, rec, { force = false, dryRun = false } = {}) {
  const metaFile = rec?.meta_skill_file ?? path.join(path.resolve(wsRoot), 'skills', 'gskills', 'SKILL.md');
  const metaDir = path.dirname(metaFile);
  const wsRootAbs = path.resolve(wsRoot);
  const wsRootReal = openclaw.realPath(wsRootAbs);
  const lst = fs.lstatSync(metaFile, { throwIfNoEntry: false });
  if (!lst) return { ok: true, removed: false };
  if (lst.isSymbolicLink() || !lst.isFile() || !isSlotContained(wsRootAbs, wsRootReal, metaFile)) {
    return { ok: false, reason: 'Refusing to remove symlinked or out-of-workspace meta-skill ' + metaFile };
  }
  const actualDigest = sha256(fs.readFileSync(metaFile));
  if (!force) {
    if (!rec?.meta_skill_digest) {
      return { ok: false, reason: 'No recorded digest for ' + metaFile + '; refusing to remove unverified workspace file without --force.' };
    }
    if (actualDigest !== rec.meta_skill_digest) {
      return { ok: false, reason: 'Meta-skill ' + metaFile + ' was modified locally; keeping it.' };
    }
  }
  if (dryRun) return { ok: true, dryRun: true, removed: false };
  fs.rmSync(metaFile, { force: true });
  try { fs.rmdirSync(metaDir); } catch {}
  try { fs.rmdirSync(path.dirname(metaDir)); } catch {}
  return { ok: true, removed: true };
}

/**
 * Migrate off a legacy bulk OpenClaw workspace install:
 * - Removes ONLY digest-verified unedited gskills-owned skill folders (V2 inventory).
 * - Preserves EVERY user-edited skill folder.
 * - CRITICAL (T15): If ANY user-edited skill survives in <workspace>/skills/,
 *   RETAINS <workspace>/lib/ and <workspace>/config/ intact so surviving skills'
 *   ../../../lib/ imports continue working!
 */
export function migrateLegacyBulkWorkspace(wsRoot, priorOc, { journal = null, dryRun = false, log = () => {} } = {}) {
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
  const extParent = path.dirname(wsRootAbs);
  const touchOwnedLegacy = (targetPath) => {
    if (!journal) return;
    journal.data.openclaw_standalone_workspace ??= wsRootAbs;
    if (!Array.isArray(journal.data.openclaw_standalone_workspaces)) {
      journal.data.openclaw_standalone_workspaces = [];
    }
    if (!journal.data.openclaw_standalone_workspaces.includes(wsRootAbs)) {
      journal.data.openclaw_standalone_workspaces.push(wsRootAbs);
    }
    if (!Array.isArray(journal.data.openclaw_standalone_targets)) {
      journal.data.openclaw_standalone_targets = [];
    }
    const resolved = path.resolve(targetPath);
    if (!journal.data.openclaw_standalone_targets.includes(resolved)) {
      journal.data.openclaw_standalone_targets.push(resolved);
    }
    journal.touch(targetPath, { externalRestoreParent: extParent });
  };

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
      expectedDigest: skillDigests[name] ?? null,
      digestVersion: digestV(name),
      pruneEmptyParents: true,
      beforeRemove: journal ? () => touchOwnedLegacy(slotPath) : null,
    });
    if (rmRes.status === 'removed') {
      removedSkills.push(name);
      if (journal) journal.stamp(slotPath);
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
      if (!expectedDigest) {
        keptEditedFiles.push(fullPath);
        return;
      }
      try {
        if (sha256(fs.readFileSync(fullPath)) !== expectedDigest) {
          keptEditedFiles.push(fullPath);
          return;
        }
      } catch {
        keptEditedFiles.push(fullPath);
        return;
      }
      touchOwnedLegacy(fullPath);
      fs.rmSync(fullPath, { force: true });
      removedList.push(rel);
      if (journal) journal.stamp(fullPath);
      let parent = path.dirname(fullPath);
      while (parent !== wsRootAbs && parent.startsWith(wsRootAbs + path.sep)) {
        try { fs.rmdirSync(parent); } catch { break; }
        parent = path.dirname(parent);
      }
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
