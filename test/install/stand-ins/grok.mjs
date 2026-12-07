// Fixture-backed stand-in for Grok Build (pinned to grok 1.0.104 behavior).
// Reads/writes $GROK_HOME/installed-plugins/registry.json and $GROK_HOME/config.toml.
// Env knobs:
//   FAKE_GROK_VERSION          override version (default 1.0.104)
//   FAKE_GROK_FAIL=<subcmd>    fail install|update|uninstall|disable|enable|inspect
//   FAKE_GROK_UPDATE_WORKS=1   make 'grok plugin update' actually refresh files (off by default to reproduce 1.0.104 bug)
//   FAKE_GROK_LOG=<file>       append each invoked argv JSON line
//   FAKE_GROK_SLEEP_MS=<ms>    sleep before answering (for timeout tests)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (process.env.FAKE_GROK_LOG) {
  fs.mkdirSync(path.dirname(process.env.FAKE_GROK_LOG), { recursive: true });
  fs.appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify(args) + '\n');
}
if (process.env.FAKE_GROK_SLEEP_MS) {
  const ms = Number(process.env.FAKE_GROK_SLEEP_MS);
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const home = process.env.HOME;
const grokHome = process.env.GROK_HOME || path.join(home, '.grok');
const pluginsDir = path.join(grokHome, 'installed-plugins');
const registryFile = path.join(pluginsDir, 'registry.json');
const configFile = path.join(grokHome, 'config.toml');

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };

function readPluginsToml() {
  let raw = '';
  try { raw = fs.readFileSync(configFile, 'utf8'); } catch {}
  const enabled = [];
  const disabled = [];
  const skillPaths = [];
  let section = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sec = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sec) { section = sec[1].trim(); continue; }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (!kv) continue;
    const parseArr = (s) => [...s.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    if (section === 'plugins' && kv[1] === 'enabled') enabled.push(...parseArr(kv[2]));
    if (section === 'plugins' && kv[1] === 'disabled') disabled.push(...parseArr(kv[2]));
    if (section === 'skills' && kv[1] === 'paths') skillPaths.push(...parseArr(kv[2]));
  }
  return { raw, enabled: [...new Set(enabled)], disabled: [...new Set(disabled)], skillPaths };
}

function writePluginsToml({ enabled, disabled }) {
  fs.mkdirSync(grokHome, { recursive: true });
  let raw = '';
  try { raw = fs.readFileSync(configFile, 'utf8'); } catch {}
  // Strip any existing [plugins] block while keeping other sections intact.
  const lines = raw ? raw.split(/\r?\n/) : [];
  const kept = [];
  let inPlugins = false;
  for (const l of lines) {
    const t = l.trim();
    const sec = /^\[([^\]]+)\]$/.exec(t);
    if (sec) {
      inPlugins = sec[1].trim() === 'plugins';
      if (!inPlugins) kept.push(l);
      continue;
    }
    if (!inPlugins) kept.push(l);
  }
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  const block = ['[plugins]'];
  if (enabled.length) block.push('enabled = [' + enabled.map((x) => JSON.stringify(x)).join(', ') + ']');
  if (disabled.length) block.push('disabled = [' + disabled.map((x) => JSON.stringify(x)).join(', ') + ']');
  const next = (kept.length ? kept.join('\n') + '\n\n' : '') + block.join('\n') + '\n';
  fs.writeFileSync(configFile, next);
}

function failIf(sub) {
  if (process.env.FAKE_GROK_FAIL === sub) {
    process.stderr.write('stand-in grok: forced failure on ' + sub + '\n');
    process.exit(1);
  }
}

function listSkillsInDir(dir, sourceFactory) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const md = path.join(dir, ent.name, 'SKILL.md');
    if (fs.existsSync(md)) out.push({ name: ent.name, source: sourceFactory(md), userInvocable: true });
  }
  return out;
}

if (args[0] === '--version') {
  console.log((process.env.FAKE_GROK_VERSION || '1.0.104') + ' (c886b8920efa)');
  process.exit(0);
}

if (args[0] === 'plugin') {
  const sub = args[1];
  failIf(sub);
  const reg = readJson(registryFile, { version: 1, repos: {} });
  reg.repos ??= {};

  if (sub === 'install') {
    const src = args[2];
    const hasTrust = args.includes('--trust');
    if (!hasTrust) {
      process.stderr.write('Error: local plugin install requires --trust in non-interactive mode\n');
      process.exit(1);
    }
    if (!src || !fs.existsSync(src)) {
      process.stderr.write('Error: source directory does not exist: ' + src + '\n');
      process.exit(1);
    }
    const manifest = readJson(path.join(src, '.claude-plugin', 'plugin.json'), null);
    if (!manifest?.name) {
      process.stderr.write('Error: missing .claude-plugin/plugin.json\n');
      process.exit(1);
    }
    const name = manifest.name;
    const absSrc = path.resolve(src);
    const hash = crypto.createHash('sha256').update(absSrc).digest('hex').slice(0, 8);
    const repoKey = name + '-' + hash;
    const dest = path.join(pluginsDir, repoKey);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.cpSync(absSrc, dest, { recursive: true, dereference: true });
    reg.repos[repoKey] = {
      kind: { type: 'Local', source_path: absSrc },
      path: dest,
      plugins: { [name]: { version: manifest.version || '0.0.0' } },
    };
    writeJson(registryFile, reg);
    // Match real Grok 1.0.104: adds to enabled while keeping existing disabled untouched.
    const cfg = readPluginsToml();
    if (!cfg.enabled.includes(name)) cfg.enabled.push(name);
    writePluginsToml(cfg);
    console.log('Installed plugin ' + name + ' from ' + absSrc);
    process.exit(0);
  }

  if (sub === 'update') {
    const name = args[2];
    const found = Object.entries(reg.repos).find(([, r]) => r?.plugins && name in r.plugins);
    if (!found) {
      process.stderr.write('Error: plugin not found: ' + name + '\n');
      process.exit(1);
    }
    const [repoKey, repo] = found;
    if (process.env.FAKE_GROK_UPDATE_WORKS === '1' && repo.kind?.source_path && fs.existsSync(repo.kind.source_path)) {
      fs.rmSync(repo.path, { recursive: true, force: true });
      fs.cpSync(repo.kind.source_path, repo.path, { recursive: true, dereference: true });
      const manifest = readJson(path.join(repo.kind.source_path, '.claude-plugin', 'plugin.json'), {});
      repo.plugins[name] = { version: manifest.version || '0.0.0' };
      writeJson(registryFile, reg);
      console.log(repoKey + ': updated');
    } else {
      // Real Grok 1.0.104 bug: prints local symlink already live and leaves installed files stale!
      console.log(repoKey + ': local symlink, already live');
    }
    process.exit(0);
  }

  if (sub === 'uninstall') {
    const name = args[2];
    const found = Object.entries(reg.repos).find(([, r]) => r?.plugins && name in r.plugins);
    if (!found) {
      process.stderr.write('Error: plugin not found: ' + name + '\n');
      process.exit(1);
    }
    const [repoKey, repo] = found;
    delete reg.repos[repoKey];
    writeJson(registryFile, reg);
    if (repo.path) fs.rmSync(repo.path, { recursive: true, force: true });
    // Real Grok 1.0.104 leaves config.toml [plugins] untouched on uninstall.
    console.log('Uninstalled plugin ' + name);
    process.exit(0);
  }

  if (sub === 'disable') {
    const name = args[2];
    const cfg = readPluginsToml();
    cfg.enabled = cfg.enabled.filter((x) => x !== name);
    if (!cfg.disabled.includes(name)) cfg.disabled.push(name);
    writePluginsToml(cfg);
    console.log('Disabled plugin ' + name);
    process.exit(0);
  }

  if (sub === 'enable') {
    const name = args[2];
    const cfg = readPluginsToml();
    cfg.disabled = cfg.disabled.filter((x) => x !== name);
    if (!cfg.enabled.includes(name)) cfg.enabled.push(name);
    writePluginsToml(cfg);
    console.log('Enabled plugin ' + name);
    process.exit(0);
  }

  if (sub === 'list') {
    for (const [repoKey, repo] of Object.entries(reg.repos)) {
      for (const [name, meta] of Object.entries(repo.plugins ?? {})) {
        console.log(name + ' (' + (meta.version ?? '0.0.0') + ') [' + repoKey + ']');
      }
    }
    process.exit(0);
  }
}

if (args[0] === 'inspect' && args.includes('--json')) {
  failIf('inspect');
  const reg = readJson(registryFile, { version: 1, repos: {} });
  const cfg = readPluginsToml();
  const disabledSet = new Set(cfg.disabled);
  const plugins = [];
  const skills = [];
  const seenPlugins = new Set();

  // Grok's own installed-plugins win over Claude's inherited plugins (matches pinned real fixture).
  for (const [repoKey, repo] of Object.entries(reg.repos ?? {})) {
    for (const [name, meta] of Object.entries(repo.plugins ?? {})) {
      const enabled = !disabledSet.has(name);
      plugins.push({
        name,
        version: meta.version ?? '0.0.0',
        enabled,
        path: repo.path,
        source: repo.kind?.source_path ?? null,
        repo_key: repoKey,
      });
      seenPlugins.add(name);
      if (enabled) skills.push(...listSkillsInDir(path.join(repo.path, 'skills'), (md) => ({ type: 'plugin', plugin_name: name, path: md })));
    }
  }

  // Claude Code inherited plugins (only if not shadowed by Grok's own installed plugin).
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const claudeInstalled = readJson(path.join(claudeRoot, 'plugins', 'installed_plugins.json'), null);
  for (const [id, list] of Object.entries(claudeInstalled?.plugins ?? {})) {
    const name = id.split('@')[0];
    if (seenPlugins.has(name)) continue;
    const item = Array.isArray(list) ? list[0] : list;
    if (!item?.installPath) continue;
    const enabled = !disabledSet.has(name);
    plugins.push({ name, version: item.version ?? '0.0.0', enabled, path: item.installPath, source: 'claude-compat' });
    if (enabled) skills.push(...listSkillsInDir(path.join(item.installPath, 'skills'), (md) => ({ type: 'plugin', plugin_name: name, path: md })));
  }

  skills.push(...listSkillsInDir(path.join(grokHome, 'skills'), (md) => ({ type: 'user', path: md })));
  for (const sp of cfg.skillPaths) skills.push(...listSkillsInDir(sp, (md) => ({ type: 'config', path: md })));

  console.log(JSON.stringify({ plugins, skills, collisions: [] }, null, 2));
  process.exit(0);
}

process.stderr.write('stand-in grok: unknown ' + args.join(' ') + '\n');
process.exit(2);
