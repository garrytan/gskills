import fs from 'node:fs';
import path from 'node:path';
import { DOCS, GskillsError } from './errors.mjs';
import { SHARED } from './gbrain.mjs';
import { editClaudeHooks, hooksWired as wired, isSkillResolverEntry, SKILL_RESOLVER_MARKER } from '../core/hooks.js';
import { computePopulatedPluginVersion, findEscapingPluginSymlinks, PLUGIN_DOCS, populatePluginFolder, realPathOrResolve } from './plugin-bundle.mjs';
import { cleanVersion, compareVersions, hashTree, readJson, run, sha256, treeDigest, which, writeJson } from './util.mjs';

// Claude Code loads gskills as a local plugin, so every skill id is gsk:<name>
// and never collides with a skill the user already has under the same name.
export const PLUGIN = 'gsk';
export const MARKETPLACE = 'gsk-local';
export const PLUGIN_ID = PLUGIN + '@' + MARKETPLACE;
export const CATALOG = 'claude-code-plugins';
export const USER_CATALOG = 'claude-code-user';
export const skillId = (name) => PLUGIN + ':' + name;

export function claudeVersion(env) {
  const bin = which('claude', env);
  if (!bin) return null;
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) ?? 'unknown' : null;
}

// The first Claude Code whose "claude plugin install" takes --marketplace.
export const PLUGIN_INSTALL_FLOOR = '2.1.292';

export function requirePluginInstall(version, without = '--skip-harness claude-code') {
  if (!cleanVersion(version) || compareVersions(version, PLUGIN_INSTALL_FLOOR) >= 0) return;
  throw new GskillsError('GSKILLS_CLAUDE_TOO_OLD', 'Claude Code ' + version + ' is older than ' + PLUGIN_INSTALL_FLOOR + ', the lowest version gskills can install a plugin in.', { fix: 'claude update' + (without ? '   (or leave Claude Code out with ' + without + ')' : '') });
}

// Files Claude Code or GBrain's setup may change while gskills wires Claude Code.
export function claudeTouched(paths) {
  return [
    paths.marketplace,
    paths.claudeSettings,
    paths.claudeJson,
    path.join(paths.claude, 'CLAUDE.md'),
    path.join(paths.claudePlugins, 'installed_plugins.json'),
    path.join(paths.claudePlugins, 'known_marketplaces.json'),
    path.join(paths.claudePlugins, 'marketplaces', MARKETPLACE),
    path.join(paths.claudePlugins, 'cache', MARKETPLACE),
    path.join(paths.home, '.gbrain-connection-claude-code-gbrain.json'),
  ];
}

// A plugin with our namespace from another marketplace would shadow ours.
export function namespaceClashes(paths) {
  try {
    const installed = readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins ?? {};
    return Object.keys(installed).filter((id) => id.split('@')[0] === PLUGIN && id !== PLUGIN_ID);
  } catch { return []; }
}

export function buildMarketplace(paths, names, version, plugin = PLUGIN, discard = (p) => fs.rmSync(p, { recursive: true, force: true })) {
  const root = paths.marketplace;
  discard(root);
  const folder = path.dirname(pluginSkills(paths, plugin));
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  writeJson(path.join(root, '.claude-plugin', 'marketplace.json'), {
    name: MARKETPLACE,
    owner: { name: 'gskills' },
    plugins: [{ name: plugin, source: './plugins/' + plugin, description: 'gskills skills, installed from this machine by the gskills installer.' }],
  });
  populatePluginFolder(folder, paths, names, version, { plugin, harness: 'claude-code', validateLinks: true, validateConfigLinks: false, discard });
}

// The skills folder Claude Code loads gskills' skills from: the plugin's own
// folder in the local marketplace gskills builds. Claude Code also keeps a copy
// in its plugin cache, but it does not read skills from there.
export const pluginSkills = (paths, plugin = PLUGIN) => path.join(paths.marketplace, 'plugins', plugin, 'skills');

export const pluginRegistered = (paths, plugin = PLUGIN, market = MARKETPLACE) => installedVersion(paths, plugin, market) !== null;

// The version Claude Code records for a user-scope plugin, or null when it is
// not installed there.
export function installedVersion(paths, plugin = PLUGIN, market = MARKETPLACE) {
  try {
    const raw = readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins?.[plugin + '@' + market];
    const inst = (Array.isArray(raw) ? raw : [raw]).find((x) => x && (x.scope ?? 'user') === 'user');
    return inst && fs.existsSync(inst.installPath) ? inst.version : null;
  } catch { return null; }
}

// The cached install path Claude Code records for a user-scope plugin, or null.
export function installedInstallPath(paths, plugin = PLUGIN, market = MARKETPLACE) {
  try {
    const raw = readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins?.[plugin + '@' + market];
    const inst = (Array.isArray(raw) ? raw : [raw]).find((x) => x && (x.scope ?? 'user') === 'user');
    return inst && typeof inst.installPath === 'string' && fs.existsSync(inst.installPath) ? inst.installPath : null;
  } catch { return null; }
}

// Installs or updates one plugin of a local marketplace gskills built: its
// own (gsk-local, the default) or the marketplace of followed sources.
export function installPlugin(paths, version, env, plugin = PLUGIN, market = { name: MARKETPLACE, dir: paths.marketplace }, { force = false } = {}) {
  const id = plugin + '@' + market.name;
  const bin = which('claude', env);
  const fail = (cause) => new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Claude Code did not install the local ' + (market.name === MARKETPLACE ? 'gskills ' : '') + 'plugin (' + id + ').', {
    fix: 'claude plugin install ' + plugin + ' --marketplace ' + market.dir + '   then install.mjs --resume',
    cause,
    context: { marketplace: market.dir },
  });
  if (!bin) throw fail(new Error('the claude command is not on PATH'));
  const prior = installedVersion(paths, plugin, market.name);
  const priorCache = installedInstallPath(paths, plugin, market.name);
  const priorCacheEscaping = Boolean(priorCache && findEscapingPluginSymlinks(priorCache).length > 0);
  const needsUpdate = Boolean(force || prior !== version || priorCacheEscaping);
  let hooks; let ask;
  try { const doc = readJson(paths.claudeSettings); hooks = doc.hooks; ask = doc.permissions?.ask; } catch {}
  try {
    if (prior && needsUpdate) {
      const mr = run(bin, ['plugin', 'marketplace', 'update', market.name], { env });
      if (mr.status !== 0) throw fail(new Error((mr.stderr || mr.stdout).trim() || 'claude plugin marketplace update failed'));
      const r = run(bin, ['plugin', 'update', id, '--json'], { env, timeout: 300_000 });
      if (r.status !== 0) throw fail(new Error((r.stderr || r.stdout).trim()));
      const postCache = installedInstallPath(paths, plugin, market.name);
      const postCacheEscaping = postCache ? findEscapingPluginSymlinks(postCache) : [];
      if (postCacheEscaping.length > 0) {
        removePlugin(paths, plugin, market.name);
        const ri = run(bin, ['plugin', 'install', plugin, '--marketplace', market.dir, '--json'], { env, timeout: 300_000 });
        if (ri.status !== 0) throw fail(new Error((ri.stderr || ri.stdout).trim()));
      }
    } else if (needsUpdate) {
      const r = run(bin, ['plugin', 'install', plugin, '--marketplace', market.dir, '--json'], { env, timeout: 300_000 });
      if (r.status !== 0) throw fail(new Error((r.stderr || r.stdout).trim()));
    }
  } finally {
    restoreSettings(paths, hooks, ask);
  }
  const now = installedVersion(paths, plugin, market.name);
  if (now !== version) throw fail(new Error('installed_plugins.json records version ' + now + ', expected ' + version));
  const finalCache = installedInstallPath(paths, plugin, market.name);
  const finalCacheEscaping = finalCache ? findEscapingPluginSymlinks(finalCache) : [];
  if (finalCacheEscaping.length > 0) {
    const sample = finalCacheEscaping.slice(0, 5).map((e) => e.relative).join(', ');
    throw fail(new Error('plugin cache ' + finalCache + ' still contains escaping symbolic links (' + sample + ')'));
  }
  let enabled = {};
  try { enabled = readJson(paths.claudeSettings).enabledPlugins ?? {}; } catch {}
  if (enabled[id] !== true) throw fail(new Error(id + ' is installed but not enabled in ' + paths.claudeSettings));
}

// Returns true when Claude Code's registered plugin version is behind plugin.json
// or the populated plugin folder, or either copy holds escaping symlinks.
export function pluginNeedsRefresh(paths, { plugin = PLUGIN, market = MARKETPLACE, state = null } = {}) {
  if (state?.harnesses?.['claude-code']?.resolver_only) return false;
  const folder = path.dirname(pluginSkills(paths, plugin));
  if (fs.lstatSync(folder, { throwIfNoEntry: false }) && findEscapingPluginSymlinks(folder).length > 0) return true;
  const cachePath = installedInstallPath(paths, plugin, market);
  if (cachePath && findEscapingPluginSymlinks(cachePath).length > 0) return true;
  const pluginJsonPath = path.join(folder, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(pluginJsonPath)) return false;
  let meta;
  try { meta = readJson(pluginJsonPath); } catch { return true; }
  const baseVersion = state?.gskills_version ?? String(meta?.version ?? '0.0.0').split('-')[0] ?? '0.0.0';
  let computedVersion;
  try {
    computedVersion = computePopulatedPluginVersion(folder, paths, baseVersion);
  } catch {
    return true;
  }
  const desiredVersion = computedVersion ?? meta?.version ?? null;
  if (pluginRegistered(paths, plugin, market)) {
    const curVersion = installedVersion(paths, plugin, market);
    if (desiredVersion && curVersion !== desiredVersion) return true;
  }
  return false;
}

// Recomputes the local Claude Code plugin version from the populated plugin folder
// (including materialized linked skills), updates plugin.json, and calls
// "claude plugin update" when Claude Code is registered and on PATH.
export function refreshInstalledPlugin(paths, state, env = process.env, { plugin = PLUGIN, force = false } = {}) {
  if (!state?.harnesses?.['claude-code']) return { ok: true, skipped: true, reason: 'not-installed' };
  if (state.harnesses['claude-code'].resolver_only) return { ok: true, skipped: true, reason: 'resolver-only' };
  const folder = path.dirname(pluginSkills(paths, plugin));
  const pluginJsonPath = path.join(folder, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(pluginJsonPath)) return { ok: true, skipped: true, reason: 'no-marketplace' };
  const escaping = findEscapingPluginSymlinks(folder);
  if (escaping.length) {
    const sample = escaping.slice(0, 5).map((e) => e.relative).join(', ');
    throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Refusing to publish Claude Code plugin ' + plugin + '@' + MARKETPLACE + ': ' + folder + ' contains symbolic link' + (escaping.length === 1 ? '' : 's') + ' escaping the plugin directory (' + sample + ').', {
      side: 'none',
      fix: 'Run "gskills mine refresh" (or remove any hand-created escaping symlinks inside ' + folder + '), then retry.',
    });
  }
  let meta;
  try { meta = readJson(pluginJsonPath); } catch (cause) { throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Could not read Claude Code plugin manifest ' + pluginJsonPath + '.', { side: 'none', cause, fix: 'Run "gskills sync" or reinstall to rebuild ' + plugin + '@' + MARKETPLACE + '.' }); }
  const baseVersion = state.gskills_version ?? String(meta?.version ?? '0.0.0').split('-')[0] ?? '0.0.0';
  const version = computePopulatedPluginVersion(folder, paths, baseVersion);
  const versionChanged = meta?.version !== version;
  if (versionChanged) writeJson(pluginJsonPath, { ...meta, name: meta?.name ?? plugin, version });
  if (!pluginRegistered(paths, plugin, MARKETPLACE)) return { ok: true, skipped: true, version, reason: 'plugin-not-registered' };
  if (!which('claude', env)) return { ok: true, skipped: true, version, reason: 'claude-not-found' };
  installPlugin(paths, version, env, plugin, { name: MARKETPLACE, dir: paths.marketplace }, { force: Boolean(force || versionChanged) });
  return { ok: true, refreshed: true, version };
}

// Claude Code rewrites settings.json on a plugin change and drops the keys
// other tools mark their hooks with, so the hooks go back as they were, and
// any ask-first rule gskills recorded (gskills guard) that was there before
// and is gone now goes back too. Nothing else of the file is touched.
function restoreSettings(paths, hooks, ask) {
  let doc;
  try { doc = readJson(paths.claudeSettings); } catch { return; }
  let changed = false;
  if (hooks && JSON.stringify(doc.hooks) !== JSON.stringify(hooks)) { doc.hooks = hooks; changed = true; }
  let ours = [];
  try { ours = (readJson(paths.state).guard?.entries?.['claude-code']?.rules ?? []).map((r) => r.rule); } catch {}
  const now = Array.isArray(doc.permissions?.ask) ? doc.permissions.ask : [];
  const back = ours.filter((r) => Array.isArray(ask) && ask.includes(r) && !now.includes(r));
  if (back.length && (doc.permissions === undefined || (typeof doc.permissions === 'object' && !Array.isArray(doc.permissions)))) {
    doc.permissions = { ...(doc.permissions ?? {}), ask: [...now, ...back] };
    changed = true;
  }
  if (changed) writeJson(paths.claudeSettings, doc);
}

export function writeHooks(paths, bun, stateRoot, opts = {}) {
  try {
    const hookOpts = opts && opts.pathRouted !== undefined ? { pathRouted: Boolean(opts.pathRouted) } : {};
    editClaudeHooks(paths.claudeSettings, { home: paths.gskills, app: paths.app, bun, stateRoot }, false, hookOpts);
  } catch (cause) {
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update ' + paths.claudeSettings + '.', { cause, fix: 'Check the hook file, then install.mjs --resume' });
  }
}

const PLUGIN_USER_SHARED = SHARED;

function pluginEntryDigest(dir) {
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory()) return 'not-a-folder:' + sha256(st.isFile() ? fs.readFileSync(dir) : '');
  return treeDigest(hashTree(dir, { markLinks: true }));
}

function readLinkedOwnedPluginEntries(paths) {
  const ownedLinks = new Set();
  const ownedCopies = new Map();
  let priv = null;
  try { priv = readJson(path.join(paths.gskills, 'private', 'sources.json'), null); } catch {}
  for (const s of Object.values(priv?.sources ?? {})) {
    if (s?.kind !== 'linked' || !s.load || s.untracked) continue;
    for (const p of Array.isArray(s.loaded_links) ? s.loaded_links : []) ownedLinks.add(path.resolve(p));
    for (const [copyPath, meta] of Object.entries(s.loaded_copies ?? {})) {
      ownedCopies.set(path.resolve(copyPath), meta);
    }
  }
  return { ownedLinks, ownedCopies };
}

export function marketplaceOwnedByThisHome(paths, market = MARKETPLACE) {
  try {
    const km = readJson(path.join(paths.claudePlugins, 'known_marketplaces.json'), null);
    const entry = km && typeof km === 'object' ? km[market] : null;
    if (entry && typeof entry === 'object') {
      const loc = typeof entry.installLocation === 'string' && entry.installLocation
        ? entry.installLocation
        : (typeof entry.source?.path === 'string' && entry.source.path ? entry.source.path : null);
      if (loc) {
        return { owned: realPathOrResolve(loc) === realPathOrResolve(paths.marketplace), ownerPath: loc };
      }
    }
  } catch {}
  return { owned: true, ownerPath: null };
}

export function claudePluginUserFiles(paths, state, linked = null) {
  const { ownedLinks, ownedCopies } = linked ?? readLinkedOwnedPluginEntries(paths);
  const out = [];
  const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const isDir = (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  const built = state?.plugin_digests ?? {};
  for (const e of list(pluginSkills(paths))) {
    if (PLUGIN_USER_SHARED.includes(e.name)) continue;
    const dir = path.join(pluginSkills(paths), e.name);
    const resolvedDir = path.resolve(dir);
    if (e.isSymbolicLink() && ownedLinks.has(resolvedDir)) continue;
    const mine = path.join(paths.skills, e.name);
    const now = pluginEntryDigest(dir);
    if (ownedCopies.has(resolvedDir)) {
      const meta = ownedCopies.get(resolvedDir);
      const unchangedCopy = Boolean(meta?.digest && now === meta.digest);
      const matchesSource = isDir(mine) && treeDigest(hashTree(mine)) === now;
      if (unchangedCopy || matchesSource) continue;
    }
    if ((e.name in built && now !== built[e.name]) || !isDir(mine) || treeDigest(hashTree(mine)) !== now) {
      out.push(path.relative(paths.gskills, dir));
    }
  }
  const pluginRoot = path.dirname(pluginSkills(paths));
  const expectedTop = new Set(['skills', 'lib', 'config', '.claude-plugin', ...PLUGIN_DOCS]);
  for (const e of list(pluginRoot)) {
    if (!expectedTop.has(e.name)) {
      out.push(path.relative(paths.gskills, path.join(pluginRoot, e.name)));
    }
  }
  const expectedMarket = new Set(['.claude-plugin', 'plugins']);
  for (const e of list(paths.marketplace)) {
    if (!expectedMarket.has(e.name)) {
      out.push(path.relative(paths.gskills, path.join(paths.marketplace, e.name)));
    }
  }
  return out;
}

const GBRAIN_CLAUDE_HOOK_RE = /(?:^|[\s'"])(?:[^\s'"]*[\\/])?gbrain(?:\.exe)?(?:[\s'"])+(?:hook|skills\s+resolve)\b/;

function isGskillsClaudeEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry._gskills === SKILL_RESOLVER_MARKER) return true;
  if (typeof entry.command !== 'string') return false;
  return /(?:^|[\s'])GSKILLS_HOOK_LANE=skill-resolver(?=[\s']|$)/.test(entry.command)
    || /hooks[\\/]gskills-hook\.mjs(?:['"\s]|$)/.test(entry.command);
}

function isGbrainClaudeEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (isGskillsClaudeEntry(entry)) return false;
  if (entry._gbrain === SKILL_RESOLVER_MARKER || (typeof entry._gbrain === 'string' && entry._gbrain.length > 0)) return true;
  if (isSkillResolverEntry(entry)) return true;
  return typeof entry.command === 'string' && GBRAIN_CLAUDE_HOOK_RE.test(entry.command);
}

export function detectGbrainClaudeHooks(paths, { cwd = null } = {}) {
  const candidates = [
    paths.claudeManagedSettings,
    ...(cwd ? [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json')] : []),
    paths.claudeSettings,
  ].filter(Boolean);
  for (const file of candidates) {
    let doc;
    try {
      if (!fs.existsSync(file)) continue;
      doc = readJson(file, null);
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object' || !doc.hooks || typeof doc.hooks !== 'object') continue;
    for (const ev of ['UserPromptSubmit', 'SessionStart']) {
      const groups = doc.hooks[ev];
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (!Array.isArray(g?.hooks)) continue;
        for (const h of g.hooks) {
          if (isGbrainClaudeEntry(h)) {
            return {
              present: true,
              settingsFile: file,
              event: ev,
              command: typeof h.command === 'string' ? h.command : String(h._gbrain ?? 'gbrain'),
            };
          }
        }
      }
    }
  }
  return { present: false, settingsFile: null, event: null, command: null };
}

// Takes out everything install wrote for Claude Code: the plugin's entries in
// Claude Code's own plugin records and settings, its copies, and our hooks.
// The records are edited by hand because "claude plugin uninstall" rewrites
// settings.json and drops the markers other tools keep on their hooks.
export function remove(paths, plugin = PLUGIN) {
  if (marketplaceOwnedByThisHome(paths, MARKETPLACE).owned) removePlugin(paths, plugin);
  if (fs.existsSync(paths.claudeSettings)) editClaudeHooks(paths.claudeSettings, { app: paths.app, home: paths.gskills }, true);
}

function edit(file, change, dropWhenEmpty) {
  if (!fs.existsSync(file)) return;
  const doc = readJson(file);
  const before = JSON.stringify(doc);
  change(doc);
  if (JSON.stringify(doc) === before) return;
  if (dropWhenEmpty?.(doc)) fs.rmSync(file); else writeJson(file, doc);
}

// Takes one plugin of a marketplace gskills built out of Claude Code's plugin
// records and settings by hand, keeping its entries in other scopes; the
// marketplace itself goes once none of its plugins is left.
export function removePlugin(paths, plugin, market = MARKETPLACE) {
  const id = plugin + '@' + market;
  const drop = (doc, key, id) => {
    if (!doc[key] || !(id in doc[key])) return;
    delete doc[key][id];
    if (!Object.keys(doc[key]).length) delete doc[key];
  };
  let left = false;
  let kept = false;
  edit(path.join(paths.claudePlugins, 'installed_plugins.json'), (d) => {
    const raw = d.plugins?.[id];
    if (raw) {
      const others = (Array.isArray(raw) ? raw : [raw]).filter((x) => x && (x.scope ?? 'user') !== 'user');
      kept = others.length > 0;
      if (kept) d.plugins[id] = others; else delete d.plugins[id];
    }
    left = Object.keys(d.plugins ?? {}).some((k) => k.split('@').slice(1).join('@') === market);
  }, (d) => !Object.keys(d.plugins ?? {}).length);
  if (!left) {
    edit(path.join(paths.claudePlugins, 'known_marketplaces.json'), (d) => { delete d[market]; }, (d) => !Object.keys(d).length);
    for (const dir of ['marketplaces', 'cache']) fs.rmSync(path.join(paths.claudePlugins, dir, market), { recursive: true, force: true });
  } else if (!kept) fs.rmSync(path.join(paths.claudePlugins, 'cache', market, plugin), { recursive: true, force: true });
  edit(paths.claudeSettings, (d) => {
    drop(d, 'enabledPlugins', id);
    if (!left) drop(d, 'extraKnownMarketplaces', market);
  });
}

export function hooksWired(paths, opts) {
  return wired(paths.claudeSettings, 'claude-code', { app: paths.app }, opts);
}

const ANSI_SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const PARTLY_LOADED_RE = /\bpartly\s+loaded\b/i;
const PATH_ESCAPES_RE = /path\s+escapes\s+plugin\s+directory/i;
const PLUGIN_HEADER_RE = /^\s*(?:[❯>*•▸✓✔✗✖×⚠●○-]\s*)*([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+)(?:[\s:,;)]|$)/;
const ISSUE_LINE_RE = /partly\s+loaded|path\s+escapes\s+plugin\s+directory|⚠|error\s*:|failed\s+to\s+load/i;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Parses output from "claude plugin list" (plain text blocks, single-line rows,
// or JSON) scoped specifically to pluginId so unrelated plugins never trigger false positives.
export function parseClaudePluginList(output, pluginId = PLUGIN_ID) {
  const text = String(output ?? '').replace(ANSI_SGR_RE, '').replace(/\uFE0F/g, '');
  const trimmed = text.trim();
  if (!trimmed) return { found: false, partly_loaded: false, path_escapes: false, issues: [] };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.plugins)
          ? parsed.plugins
          : (parsed?.plugins && typeof parsed.plugins === 'object')
            ? Object.entries(parsed.plugins).map(([id, val]) => ({ id, ...(typeof val === 'object' && val ? val : {}) }))
            : [];
      const match = list.find((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const id = entry.id ?? entry.pluginId ?? (entry.name && entry.marketplace ? entry.name + '@' + entry.marketplace : null);
        return id === pluginId;
      });
      if (!match) return { found: false, partly_loaded: false, path_escapes: false, issues: [] };
      const serialized = JSON.stringify(match);
      const partlyLoaded = PARTLY_LOADED_RE.test(serialized);
      const pathEscapes = PATH_ESCAPES_RE.test(serialized);
      const issues = [];
      for (const raw of [match.status, match.loadStatus, match.error, ...(Array.isArray(match.errors) ? match.errors : []), ...(Array.isArray(match.warnings) ? match.warnings : [])]) {
        if (typeof raw === 'string' && raw.trim() && ISSUE_LINE_RE.test(raw)) issues.push(raw.trim());
        else if (raw && typeof raw === 'object' && typeof raw.message === 'string' && ISSUE_LINE_RE.test(raw.message)) issues.push(raw.message.trim());
      }
      if (partlyLoaded && !issues.some((i) => PARTLY_LOADED_RE.test(i))) issues.push('partly loaded');
      if (pathEscapes && !issues.some((i) => PATH_ESCAPES_RE.test(i))) issues.push('Path escapes plugin directory');
      return { found: true, partly_loaded: partlyLoaded, path_escapes: pathEscapes, issues: [...new Set(issues)] };
    } catch {}
  }

  const lines = text.split(/\r?\n/);
  const blocks = [];
  let current = null;
  for (const line of lines) {
    const hdr = line.match(PLUGIN_HEADER_RE);
    if (hdr) {
      if (current) blocks.push(current);
      const indent = (line.match(/^\s*/) ?? [''])[0].length;
      current = { id: hdr[1], indent, lines: [line] };
      continue;
    }
    if (!current) continue;
    if (!line.trim()) {
      blocks.push(current);
      current = null;
      continue;
    }
    const indent = (line.match(/^\s*/) ?? [''])[0].length;
    if (indent <= current.indent) {
      blocks.push(current);
      current = null;
      continue;
    }
    current.lines.push(line);
  }
  if (current) blocks.push(current);

  const matchingBlocks = blocks.filter((b) => b.id === pluginId);
  let targetLines = [];
  if (matchingBlocks.length) {
    targetLines = matchingBlocks.flatMap((b) => b.lines);
  } else {
    const idRe = new RegExp('(^|[\\s(\\[])' + escapeRegex(pluginId) + '($|[\\s:,;)\\]])');
    for (let i = 0; i < lines.length; i++) {
      if (!idRe.test(lines[i])) continue;
      const baseIndent = (lines[i].match(/^\s*/) ?? [''])[0].length;
      targetLines.push(lines[i]);
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        if (!next.trim()) break;
        if (PLUGIN_HEADER_RE.test(next)) break;
        const indent = (next.match(/^\s*/) ?? [''])[0].length;
        if (indent <= baseIndent) break;
        targetLines.push(next);
      }
    }
  }

  if (!targetLines.length) {
    return { found: false, partly_loaded: false, path_escapes: false, issues: [] };
  }
  const blockText = targetLines.join('\n');
  const partlyLoaded = PARTLY_LOADED_RE.test(blockText);
  const pathEscapes = PATH_ESCAPES_RE.test(blockText);
  const issues = [...new Set(targetLines.map((l) => l.trim()).filter((l) => l && ISSUE_LINE_RE.test(l)))];
  return { found: true, partly_loaded: partlyLoaded, path_escapes: pathEscapes, issues };
}

// Inspects the Claude Code gsk@gsk-local plugin both on disk (escaping symlinks
// inside ~/.gskills/claude-marketplace/plugins/gsk and Claude's cached copy) and
// via "claude plugin list" when the claude CLI is on PATH.
export function inspectClaudePluginHealth(paths, env = process.env, { plugin = PLUGIN, market = MARKETPLACE } = {}) {
  const id = plugin + '@' + market;
  const pluginRoot = path.dirname(pluginSkills(paths, plugin));
  const escaping = fs.lstatSync(pluginRoot, { throwIfNoEntry: false }) ? findEscapingPluginSymlinks(pluginRoot) : [];

  const cachePath = installedInstallPath(paths, plugin, market);
  let cacheEscaping = [];
  if (cachePath && realPathOrResolve(cachePath) !== realPathOrResolve(pluginRoot)) {
    cacheEscaping = findEscapingPluginSymlinks(cachePath);
  }

  const bin = which('claude', env);
  let cliChecked = false;
  let cliReason = null;
  let parsed = null;
  if (!bin) {
    cliReason = 'claude-not-found';
  } else {
    const r = run(bin, ['plugin', 'list'], { env, timeout: 30_000 });
    if (r.status === 0) {
      cliChecked = true;
      const combined = [r.stdout, r.stderr].filter(Boolean).join('\n\n');
      parsed = parseClaudePluginList(combined, id);
    } else {
      cliReason = 'plugin-list-unavailable';
    }
  }

  const partlyLoaded = Boolean(parsed?.partly_loaded);
  const pathEscapesCli = Boolean(parsed?.path_escapes);
  const pathEscapesDisk = escaping.length > 0 || cacheEscaping.length > 0;
  const problems = [];

  if (partlyLoaded || pathEscapesCli) {
    const detail = parsed.issues.length ? ' (' + parsed.issues.join('; ') + ')' : '';
    problems.push({
      code: 'GSKILLS_DOCTOR_CLAUDE_PLUGIN',
      kind: pathEscapesCli ? 'path_escapes_plugin_directory' : 'partly_loaded',
      message: 'claude plugin list reports ' + id + ' is ' + (partlyLoaded ? 'partly loaded' : 'failing to load') + detail + '.',
      fix: 'Run "gskills mine refresh" (or "gskills sync") to materialize linked skills inside ' + pluginSkills(paths, plugin) + ' and update ' + id + '.',
    });
  }
  if (escaping.length) {
    const sample = escaping.slice(0, 5).map((e) => e.relative + (e.target ? ' -> ' + e.target : '')).join(', ');
    const more = escaping.length > 5 ? ' (+' + (escaping.length - 5) + ' more)' : '';
    problems.push({
      code: 'GSKILLS_DOCTOR_CLAUDE_PLUGIN',
      kind: 'escaping_symlinks',
      message: 'Claude Code plugin directory ' + pluginRoot + ' contains ' + escaping.length + ' symbolic link' + (escaping.length === 1 ? '' : 's') + ' escaping the plugin root (Path escapes plugin directory): ' + sample + more + '.',
      fix: 'Run "gskills mine refresh" (or "gskills sync") to replace linked skill symlinks with materialized copies inside ' + pluginSkills(paths, plugin) + '. Remove any hand-created symlinks inside ' + pluginRoot + '.',
    });
  }
  if (cacheEscaping.length) {
    const sample = cacheEscaping.slice(0, 5).map((e) => e.relative).join(', ');
    problems.push({
      code: 'GSKILLS_DOCTOR_CLAUDE_PLUGIN',
      kind: 'cache_escaping_symlinks',
      message: 'Claude Code plugin cache ' + cachePath + ' contains ' + cacheEscaping.length + ' symbolic link' + (cacheEscaping.length === 1 ? '' : 's') + ' escaping the plugin root: ' + sample + '.',
      fix: 'Run "gskills mine refresh" (or "gskills sync") to rebuild ' + id + ' and refresh Claude Code\'s plugin cache.',
    });
  }

  const ok = problems.length === 0;
  const fix = ok
    ? null
    : 'Run "gskills mine refresh" (or "gskills sync") to materialize linked skills inside ' + pluginSkills(paths, plugin) + ' and update ' + id + '.' + (escaping.length ? ' Remove any hand-created symbolic links inside ' + pluginRoot + '.' : '');
  const message = ok
    ? id + ' has no escaping plugin symlinks' + (cliChecked ? ' and claude plugin list reports healthy.' : '.')
    : problems.map((p) => p.message).join(' ');

  return {
    plugin_id: id,
    status: ok ? 'ok' : 'mismatch',
    code: ok ? null : 'GSKILLS_DOCTOR_CLAUDE_PLUGIN',
    cli_checked: cliChecked,
    cli_reason: cliReason,
    partly_loaded: partlyLoaded,
    path_escapes: Boolean(pathEscapesCli || pathEscapesDisk),
    escaping_symlinks: escaping.map((e) => ({ path: e.path, relative: e.relative, target: e.target, broken: e.broken })),
    cache_escaping_symlinks: cacheEscaping.map((e) => ({ path: e.path, relative: e.relative, target: e.target, broken: e.broken })),
    cli_issues: parsed?.issues ?? [],
    problems,
    message,
    fix,
  };
}

// Active linked skills materialized inside Claude Code's plugin skills directory,
// read directly from $GSKILLS_HOME/private/sources.json.
export function activeMaterializedLinkedSkillNames(paths, plugin = PLUGIN) {
  const privFile = path.join(paths.gskills, 'private', 'sources.json');
  let doc = null;
  try { doc = readJson(privFile, null); } catch { return []; }
  const pluginDir = path.resolve(pluginSkills(paths, plugin));
  const names = new Set();
  for (const s of Object.values(doc?.sources ?? {})) {
    if (s?.kind !== 'linked' || !s.load || s.untracked) continue;
    for (const [copyPath, meta] of Object.entries(s.loaded_copies ?? {})) {
      const resolved = path.resolve(copyPath);
      if (path.dirname(resolved) !== pluginDir) continue;
      const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
      if (st?.isDirectory() && !st.isSymbolicLink()) names.add(meta?.skill ?? path.basename(resolved));
    }
  }
  return [...names].sort();
}

// Augments a doctor() report with Claude Code plugin health (claude plugin list
// + on-disk escaping symlink inspection) and excludes active materialized linked
// skills from spurious unknown-folder rows.
export function applyClaudePluginDoctor(doc, paths, state, env = process.env) {
  if (!doc || doc.status === 'error') return doc;
  if (state?.harnesses?.['claude-code']?.resolver_only) return doc;
  const hasClaude = Boolean(
    state?.harnesses?.['claude-code'] ||
    (doc.receipt?.harnesses && 'claude-code' in doc.receipt.harnesses) ||
    (!state && (pluginRegistered(paths) || fs.lstatSync(path.dirname(pluginSkills(paths)), { throwIfNoEntry: false }))),
  );
  if (!hasClaude) return doc;

  const activeLinked = activeMaterializedLinkedSkillNames(paths);
  if (activeLinked.length && Array.isArray(doc.skills)) {
    const linkedSet = new Set(activeLinked);
    let removedUnknown = 0;
    doc.skills = doc.skills.filter((row) => {
      if (row?.outcome === 'unknown' && linkedSet.has(row.name)) {
        removedUnknown++;
        return false;
      }
      return true;
    });
    if (removedUnknown && doc.counts && typeof doc.counts.unknown === 'number') {
      doc.counts.unknown = Math.max(0, doc.counts.unknown - removedUnknown);
    }
  }

  const health = inspectClaudePluginHealth(paths, env);
  doc.claude_plugin = { ...health, linked_skills: activeLinked };
  if (health.status !== 'ok') {
    if (doc.status === 'ok') {
      doc.status = 'mismatch';
      doc.code = 'GSKILLS_DOCTOR_CLAUDE_PLUGIN';
      doc.message = health.message;
      doc.fix = 'Nothing was changed. ' + health.fix;
      doc.docs = DOCS + '#gskills_doctor_claude_plugin';
    } else {
      doc.message = (doc.message ? doc.message + ' ' : '') + health.message;
      doc.fix = (doc.fix ? doc.fix + ' ' : '') + health.fix;
    }
  }
  return doc;
}
