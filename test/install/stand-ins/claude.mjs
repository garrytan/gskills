// A stand-in for the claude command, enough for gskills follow's tests: it
// installs and updates plugins of a local marketplace the way Claude Code
// records them, with no network. FAKE_CLAUDE_FAIL=<plugin> makes installing
// or updating that plugin fail. FAKE_CLAUDE_VERSION sets the version it
// reports, and FAKE_CLAUDE_REWRITE=drop-ask makes a plugin change drop
// permissions.ask from settings.json.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const root = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
const plugins = path.join(root, 'plugins');
const read = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const write = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };

function install(plugin, dir) {
  if (process.env.FAKE_CLAUDE_FAIL === plugin) { process.stderr.write('stand-in: install of ' + plugin + ' failed\n'); process.exit(1); }
  const market = read(path.join(dir, '.claude-plugin', 'marketplace.json'), null);
  const entry = market?.plugins?.find((p) => p.name === plugin);
  if (!entry) { process.stderr.write('stand-in: no plugin ' + plugin + ' in ' + dir + '\n'); process.exit(1); }
  const src = path.join(dir, entry.source);
  const version = read(path.join(src, '.claude-plugin', 'plugin.json'), {}).version;
  const id = plugin + '@' + market.name;
  const installPath = path.join(plugins, 'cache', market.name, plugin, version);
  fs.rmSync(path.join(plugins, 'cache', market.name, plugin), { recursive: true, force: true });
  fs.cpSync(src, installPath, { recursive: true });
  const ip = read(path.join(plugins, 'installed_plugins.json'), { version: 2, plugins: {} });
  ip.plugins[id] = [{ scope: 'user', installPath, version }];
  write(path.join(plugins, 'installed_plugins.json'), ip);
  const km = read(path.join(plugins, 'known_marketplaces.json'), {});
  km[market.name] = { source: { source: 'directory', path: dir }, installLocation: dir };
  write(path.join(plugins, 'known_marketplaces.json'), km);
  const settings = read(path.join(root, 'settings.json'), {});
  settings.enabledPlugins = { ...settings.enabledPlugins, [id]: true };
  if (process.env.FAKE_CLAUDE_REWRITE === 'drop-ask') delete settings.permissions?.ask;
  write(path.join(root, 'settings.json'), settings);
}

if (args[0] === '--version') console.log((process.env.FAKE_CLAUDE_VERSION || '2.1.0') + ' (Claude Code)');
else if (args[0] === 'plugin' && args[1] === 'install') install(args[2], args[args.indexOf('--marketplace') + 1]);
else if (args[0] === 'plugin' && args[1] === 'update') {
  const [plugin, market] = args[2].split('@');
  install(plugin, read(path.join(plugins, 'known_marketplaces.json'), {})[market].installLocation);
} else if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'update') process.exit(0);
else { process.stderr.write('stand-in claude: unknown ' + args.join(' ') + '\n'); process.exit(2); }
