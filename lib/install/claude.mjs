import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { editClaudeHooks, hooksWired as wired } from '../core/hooks.js';
import { SHARED } from './gbrain.mjs';
import { cleanVersion, readJson, run, which, writeJson } from './util.mjs';

// Claude Code loads gskills as a local plugin, so every skill id is gsk:<name>
// and never collides with a skill the user already has under the same name.
export const PLUGIN = 'gsk';
export const MARKETPLACE = 'gsk-local';
export const PLUGIN_ID = PLUGIN + '@' + MARKETPLACE;
export const CATALOG = 'claude-code-plugins';
export const skillId = (name) => PLUGIN + ':' + name;

export function claudeVersion(env) {
  const bin = which('claude', env);
  if (!bin) return null;
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) ?? 'unknown' : null;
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

export function buildMarketplace(paths, names, version, plugin = PLUGIN) {
  const root = paths.marketplace;
  fs.rmSync(root, { recursive: true, force: true });
  const folder = path.dirname(pluginSkills(paths, plugin));
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(folder, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'skills'), { recursive: true });
  writeJson(path.join(root, '.claude-plugin', 'marketplace.json'), {
    name: MARKETPLACE,
    owner: { name: 'gskills' },
    plugins: [{ name: plugin, source: './plugins/' + plugin, description: 'gskills skills, installed from this machine by the gskills installer.' }],
  });
  writeJson(path.join(folder, '.claude-plugin', 'plugin.json'), { name: plugin, version, description: 'gskills skills for a personal agent that runs on GBrain.' });
  for (const name of names) fs.cpSync(path.join(paths.skills, name), path.join(folder, 'skills', name), { recursive: true, dereference: true });
  for (const dir of [paths.lib, paths.config]) if (fs.existsSync(dir)) fs.cpSync(dir, path.join(folder, path.basename(dir)), { recursive: true, dereference: true });
  for (const name of SHARED) if (fs.existsSync(path.join(paths.skills, name))) fs.cpSync(path.join(paths.skills, name), path.join(folder, 'skills', name), { recursive: true });
  for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) { const src = path.join(paths.app, doc); if (fs.existsSync(src)) fs.copyFileSync(src, path.join(folder, doc)); }
}

// The skills folder Claude Code loads gskills' skills from: the plugin's own
// folder in the local marketplace gskills builds. Claude Code also keeps a copy
// in its plugin cache, but it does not read skills from there.
export const pluginSkills = (paths, plugin = PLUGIN) => path.join(paths.marketplace, 'plugins', plugin, 'skills');

export const pluginRegistered = (paths, plugin = PLUGIN) => installedVersion(paths, plugin) !== null;

// The version Claude Code records for a user-scope plugin, or null when it is
// not installed there.
export function installedVersion(paths, plugin = PLUGIN, market = MARKETPLACE) {
  try {
    const raw = readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins?.[plugin + '@' + market];
    const inst = (Array.isArray(raw) ? raw : [raw]).find((x) => x && (x.scope ?? 'user') === 'user');
    return inst && fs.existsSync(inst.installPath) ? inst.version : null;
  } catch { return null; }
}

// Installs or updates one plugin of a local marketplace gskills built: its
// own (gsk-local, the default) or the marketplace of followed sources.
export function installPlugin(paths, version, env, plugin = PLUGIN, market = { name: MARKETPLACE, dir: paths.marketplace }) {
  const id = plugin + '@' + market.name;
  const bin = which('claude', env);
  const fail = (cause) => new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Claude Code did not install the local ' + (market.name === MARKETPLACE ? 'gskills ' : '') + 'plugin (' + id + ').', {
    fix: 'claude plugin install ' + plugin + ' --marketplace ' + market.dir + '   then install.mjs --resume',
    cause,
    context: { marketplace: market.dir },
  });
  if (!bin) throw fail(new Error('the claude command is not on PATH'));
  const prior = installedVersion(paths, plugin, market.name);
  const args = prior ? ['plugin', 'update', id, '--json'] : ['plugin', 'install', plugin, '--marketplace', market.dir, '--json'];
  let hooks; let ask;
  try { const doc = readJson(paths.claudeSettings); hooks = doc.hooks; ask = doc.permissions?.ask; } catch {}
  try {
    if (prior && prior !== version) run(bin, ['plugin', 'marketplace', 'update', market.name], { env });
    if (prior !== version) {
      const r = run(bin, args, { env, timeout: 300_000 });
      if (r.status !== 0) throw fail(new Error((r.stderr || r.stdout).trim()));
    }
  } finally {
    restoreSettings(paths, hooks, ask);
  }
  const now = installedVersion(paths, plugin, market.name);
  if (now !== version) throw fail(new Error('installed_plugins.json records version ' + now + ', expected ' + version));
  let enabled = {};
  try { enabled = readJson(paths.claudeSettings).enabledPlugins ?? {}; } catch {}
  if (enabled[id] !== true) throw fail(new Error(id + ' is installed but not enabled in ' + paths.claudeSettings));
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

export function writeHooks(paths, bun, stateRoot) {
  try {
    editClaudeHooks(paths.claudeSettings, { home: paths.gskills, app: paths.app, bun, stateRoot });
  } catch (cause) {
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update ' + paths.claudeSettings + '.', { cause, fix: 'Check the hook file, then install.mjs --resume' });
  }
}

// Takes out everything install wrote for Claude Code: the plugin's entries in
// Claude Code's own plugin records and settings, its copies, and our hooks.
// The records are edited by hand because "claude plugin uninstall" rewrites
// settings.json and drops the markers other tools keep on their hooks.
export function remove(paths, plugin = PLUGIN) {
  removePlugin(paths, plugin);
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

export function hooksWired(paths) {
  return wired(paths.claudeSettings, 'claude-code', { app: paths.app });
}
