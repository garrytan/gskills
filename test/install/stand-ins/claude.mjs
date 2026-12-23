// A stand-in for the claude command, enough for gskills install/follow/doctor tests:
// it installs, updates, and lists plugins of a local marketplace the way Claude Code
// records them, with no network. FAKE_CLAUDE_FAIL=<plugin> makes installing
// or updating that plugin fail. FAKE_CLAUDE_VERSION sets the version it
// reports (below 2.1.292 it refuses "plugin install --marketplace", as Claude
// Code does), FAKE_CLAUDE_REWRITE=drop-ask makes a plugin change drop
// permissions.ask from settings.json, and FAKE_CLAUDE_PLUGIN_LIST overrides
// "claude plugin list" output for doctor tests.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const version = process.env.FAKE_CLAUDE_VERSION || '2.1.292';
const takesMarketplace = version.localeCompare('2.1.292', 'en', { numeric: true }) >= 0;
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

if (args[0] === '--version') console.log(version + ' (Claude Code)');
else if (args[0] === 'plugin' && args[1] === 'install' && args.includes('--marketplace') && !takesMarketplace) { process.stderr.write("error: unknown option '--marketplace'\n"); process.exit(1); }
else if (args[0] === 'plugin' && args[1] === 'install') install(args[2], args[args.indexOf('--marketplace') + 1]);
else if (args[0] === 'plugin' && args[1] === 'update') {
  const [plugin, market] = args[2].split('@');
  const dir = read(path.join(plugins, 'known_marketplaces.json'), {})[market]?.installLocation;
  if (!dir) { process.stderr.write('stand-in: unknown marketplace ' + market + '\n'); process.exit(1); }
  const marketDoc = read(path.join(dir, '.claude-plugin', 'marketplace.json'), null);
  const entry = marketDoc?.plugins?.find((p) => p.name === plugin);
  const nextVer = entry ? read(path.join(dir, entry.source, '.claude-plugin', 'plugin.json'), {}).version : null;
  const ip = read(path.join(plugins, 'installed_plugins.json'), { plugins: {} });
  const curRaw = ip.plugins?.[plugin + '@' + market];
  const curInst = (Array.isArray(curRaw) ? curRaw : [curRaw]).find((x) => x && (x.scope ?? 'user') === 'user');
  if (process.env.FAKE_CLAUDE_SAME_VERSION_NOOP === '1' && curInst?.version && curInst.version === nextVer) {
    console.log(JSON.stringify({ command: 'update', outcome: 'ok', plugin: plugin + '@' + market, updateOutcome: 'up_to_date', oldVersion: curInst.version, newVersion: nextVer }));
    process.exit(0);
  }
  install(plugin, dir);
} else if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'update') {
  if (process.env.FAKE_CLAUDE_FAIL_MARKETPLACE_UPDATE === '1') { process.stderr.write('stand-in: marketplace update failed\n'); process.exit(1); }
  process.exit(0);
}
else if (args[0] === 'plugin' && args[1] === 'list') {
  if (typeof process.env.FAKE_CLAUDE_PLUGIN_LIST === 'string') {
    process.stdout.write(process.env.FAKE_CLAUDE_PLUGIN_LIST);
    if (process.env.FAKE_CLAUDE_PLUGIN_LIST_STDERR) process.stderr.write(process.env.FAKE_CLAUDE_PLUGIN_LIST_STDERR);
    process.exit(Number(process.env.FAKE_CLAUDE_PLUGIN_LIST_EXIT || 0));
  }
  const ip = read(path.join(plugins, 'installed_plugins.json'), { plugins: {} });
  const km = read(path.join(plugins, 'known_marketplaces.json'), {});
  const isInside = (target, base) => {
    const rel = path.relative(base, target);
    return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
  };
  const findEscaping = (dir) => {
    const hits = [];
    if (!dir || !fs.existsSync(dir)) return hits;
    let realBase;
    try { realBase = fs.realpathSync(dir); } catch { realBase = path.resolve(dir); }
    const walk = (d) => {
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const full = path.join(d, e.name);
        if (e.isSymbolicLink()) {
          let target = null;
          let resolved = null;
          try { target = fs.readlinkSync(full); } catch {}
          try { resolved = fs.realpathSync(full); } catch {}
          if (!resolved || !isInside(resolved, realBase)) {
            hits.push(path.relative(dir, full) + (target ? ' -> ' + target : ''));
          }
        } else if (e.isDirectory()) walk(full);
      }
    };
    walk(dir);
    return hits;
  };
  const out = ['Installed plugins:'];
  for (const [id, raw] of Object.entries(ip.plugins ?? {})) {
    const inst = (Array.isArray(raw) ? raw : [raw]).find((x) => x && (x.scope ?? 'user') === 'user');
    if (!inst) continue;
    const [pluginName, marketName] = id.split('@');
    const marketDir = km[marketName]?.installLocation;
    const marketPluginDir = marketDir ? path.join(marketDir, 'plugins', pluginName) : null;
    const escaping = [...new Set([...findEscaping(marketPluginDir), ...findEscaping(inst.installPath)])];
    if (escaping.length) {
      out.push('  ❯ ' + id);
      out.push('    Version: ' + inst.version);
      if (marketPluginDir) out.push('    Read from: ' + marketPluginDir);
      out.push('    Scope: user');
      out.push('    Status: ⚠ partly loaded');
      for (const hit of escaping) out.push('    Error: Path escapes plugin directory: ' + hit);
    } else {
      out.push('  ❯ ' + id);
      out.push('    Version: ' + inst.version);
      if (marketPluginDir) out.push('    Read from: ' + marketPluginDir);
      out.push('    Scope: user');
      out.push('    Status: ✔ enabled');
    }
  }
  console.log(out.join('\n'));
} else { process.stderr.write('stand-in claude: unknown ' + args.join(' ') + '\n'); process.exit(2); }
