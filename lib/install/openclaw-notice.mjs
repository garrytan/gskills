// A small OpenClaw plugin for hosts where GBrain's plugin suggests the skills.
// It tells the owner that gskills' automatic updates are paused
// (hooks/openclaw-paused.mjs), names one of gskills' skills where GBrain stays
// silent and the request clearly asks for it (hooks/openclaw-suggest.mjs), and
// makes the gskills command, and skills that read GSKILLS_HOME, use this install
// in what the agent runs: with a second install on the computer, plain gskills
// is the other one's. It has no tools.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkSegments, cleanupOpenclawConfigEntries, listsPluginDir, readOpenclawConfigDoc, runOpenclawPluginUninstall } from './openclaw-plugin.mjs';
import { openclawRun, realPath } from './openclaw.mjs';
import { shellQuote, which, writeFileAtomic } from './util.mjs';

export const NOTICE_PLUGIN_ID = 'gskills-update-notice';
const HOOK_ACCESS = 'plugins.entries.' + NOTICE_PLUGIN_ID + '.hooks.allowConversationAccess';

// The index hooks/openclaw-suggest.mjs keeps of gskills' own skills.
export const suggestIndexDir = (paths) => path.join(paths.plugins, 'openclaw', 'gskills-suggest');
export const noticePluginDir = (paths) => path.join(paths.plugins, 'openclaw', NOTICE_PLUGIN_ID);

// OpenClaw may run a copy of these files, so they name gskills' home in full.
export function renderNoticePlugin(home, gbrainState) {
  const name = 'gskills update notice';
  const description = 'Tells the owner, at most once a day, that gskills\' automatic updates are paused, suggests a gskills skill where GBrain doesn\'t, and points the gskills command at OpenClaw\'s own install';
  return {
    'package.json': JSON.stringify({ name: NOTICE_PLUGIN_ID, version: '1.0.0', private: true, type: 'module', openclaw: { extensions: ['.' + '/index.js'] } }, null, 2) + '\n',
    'openclaw.plugin.json': JSON.stringify({ id: NOTICE_PLUGIN_ID, name, description, configSchema: { type: 'object', properties: {}, additionalProperties: false } }, null, 2) + '\n',
    'index.js': `// Written by gskills; the next install or update replaces it.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GSKILLS_HOME = ${JSON.stringify(home)};
const GBRAIN_STATE = ${JSON.stringify(gbrainState)};

export default {
  id: ${JSON.stringify(NOTICE_PLUGIN_ID)},
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  register(api) {
    const add = (file, name) => async (event, ctx) => {
      try {
        const hook = await import(pathToFileURL(path.join(GSKILLS_HOME, 'app', 'hooks', file)).href);
        const text = await hook[name](GSKILLS_HOME, { event, ctx, config: api.runtime?.config?.current?.() ?? api.config, gbrainState: GBRAIN_STATE });
        return text ? { appendContext: text } : undefined;
      } catch {
        return undefined;
      }
    };
    api.on('before_prompt_build', add('openclaw-paused.mjs', 'takePausedNotice'));
    // After GBrain's plugin, to know whether it suggested something.
    api.on('before_prompt_build', add('openclaw-suggest.mjs', 'suggestSkill'), { priority: -100 });
    api.on('resolve_exec_env', (event) => (event?.host === 'gateway' ? { GSKILLS_HOME } : undefined));
  },
};
`,
  };
}

// The openclaw commands that are still needed, in order. None when OpenClaw has
// the plugin already, or when its owner turned it (or every plugin) off, also by
// leaving it out of plugins.allow, or when another gskills home put it there.
// `plugins install` adds it to a list that is set.
function neededCommands(doc, env, dir) {
  const plugins = doc?.plugins ?? {};
  const entry = plugins.entries?.[NOTICE_PLUGIN_ID];
  if (plugins.enabled === false || entry?.enabled === false || (Array.isArray(plugins.deny) && plugins.deny.includes(NOTICE_PLUGIN_ID))) return [];
  if (entry && Array.isArray(plugins.allow) && plugins.allow.length && !plugins.allow.includes(NOTICE_PLUGIN_ID)) return [];
  const listed = listsPluginDir(plugins.load?.paths, env, dir);
  if (entry && !listed && (plugins.load?.paths ?? []).some((p) => path.basename(p) === NOTICE_PLUGIN_ID && fs.existsSync(p))) return [];
  const commands = [];
  if (!entry || !listed) commands.push(['plugins', 'install', '--link', dir, '--force', '--accept-capabilities']);
  if (entry?.hooks?.allowConversationAccess === undefined) commands.push(['config', 'set', HOOK_ACCESS, 'true']);
  return commands;
}

const written = (args) => 'openclaw ' + args.map(shellQuote).join(' ');

// Puts the plugin in place. Updates and skills work without it, so whatever goes
// wrong is said and never stops an install. With planOnly it writes the files and
// returns the commands for the operator to run.
export function installNoticePlugin(paths, env, { stateDir, gbrainState = null, planOnly = false, dryRun = false, say = () => {}, log = () => {} }) {
  const dir = noticePluginDir(paths);
  let args = null;
  try {
    const cfg = readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
    if (cfg.error) throw new Error(cfg.error);
    const target = realPath(dir);
    const commands = neededCommands(cfg.doc, env, target);
    if (commands.length) say('add the OpenClaw plugin ' + NOTICE_PLUGIN_ID + ', which tells the owner when automatic updates are paused and points the gskills command at this install: ' + commands.map(written).join(' && '));
    if (dryRun) return [];
    assertNoSymlinkSegments(paths.gskills, dir);
    fs.mkdirSync(dir, { recursive: true });
    let changed = false;
    for (const [name, text] of Object.entries(renderNoticePlugin(realPath(paths.gskills), gbrainState))) {
      const file = path.join(dir, name);
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue;
      writeFileAtomic(file, text, 0o644);
      changed = true;
    }
    if (planOnly) return commands.map(written);
    // A gateway that is running keeps the old code until it is told; one that isn't reads the new files when it starts.
    if (changed && !commands.length) openclawRun(env, ['plugins', 'reload', NOTICE_PLUGIN_ID]);
    for (args of commands) {
      const r = openclawRun(env, args);
      if (r?.status !== 0) throw new Error((r ? (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ') || 'exit ' + r.status : 'openclaw is not on PATH'));
    }
  } catch (e) {
    log('OpenClaw\'s chat won\'t say when automatic updates are paused: ' + (args ? written(args) + ' failed: ' : '') + e.message + '. Everything else works; the next install or update tries again.');
  }
  return [];
}

// Takes the plugin out of OpenClaw and deletes its folder. Returns null, or the
// command for the operator when OpenClaw still has it; the folder stays then.
// A plugin that another gskills home linked is left alone.
export function removeNoticePlugin(paths, env, { stateDir }) {
  const dir = noticePluginDir(paths);
  const target = realPath(dir);
  const command = 'openclaw plugins uninstall ' + NOTICE_PLUGIN_ID + ' --force';
  const read = () => readOpenclawConfigDoc(env, stateDir, { sections: ['plugins'] });
  const ours = (plugins) => {
    const record = plugins?.installs?.[NOTICE_PLUGIN_ID];
    return listsPluginDir([...(plugins?.load?.paths ?? []), record?.sourcePath, record?.installPath].filter(Boolean), env, target);
  };
  const cfg = read();
  if (cfg.error) { if (fs.existsSync(dir)) return command; } else if (ours(cfg.doc?.plugins)) {
    const bin = which('openclaw', env);
    if (!bin || !runOpenclawPluginUninstall(bin, env, { stateDir, pluginId: NOTICE_PLUGIN_ID }).ok) return command;
    openclawRun(env, ['config', 'unset', 'plugins.entries.' + NOTICE_PLUGIN_ID]);
    cleanupOpenclawConfigEntries(bin, env, stateDir, target, { allowEntryAdded: true, pluginId: NOTICE_PLUGIN_ID });
    const after = read();
    const plugins = after.doc?.plugins;
    if (after.error || ours(plugins) || plugins?.entries?.[NOTICE_PLUGIN_ID] || plugins?.allow?.includes?.(NOTICE_PLUGIN_ID)) return command;
  }
  for (const d of [dir, suggestIndexDir(paths)]) fs.rmSync(d, { recursive: true, force: true });
  for (const parent of [path.dirname(dir), paths.plugins]) try { fs.rmdirSync(parent); } catch {}
  return null;
}
