// Fixture-backed stand-in for Muse Code (pinned to muse 1.4.25 behavior).
// Reads/writes $XDG_DATA_HOME/muse/plugins/installed.json ({ version: 1, plugins: { <id>: ... } })
// with relative cache_path under $XDG_DATA_HOME/muse/.
// Env knobs:
//   FAKE_MUSE_VERSION                override version (default 1.4.25)
//   FAKE_MUSE_FAIL=<subcmd>          fail validate|install|update|remove|disable|enable|list|skills-list
//   FAKE_MUSE_LOG=<file>             append each invoked argv JSON line
//   FAKE_MUSE_EXTRA_STARTUP_BYTES=N  add synthetic startup_bytes to skills list --json (for 32 KB warning tests)
//   FAKE_MUSE_FORBID_DELETE_DATA=1   exit 1 if --delete-data is ever passed to plugins remove
//   FAKE_MUSE_SLEEP_MS=<ms>          sleep before answering (for timeout tests)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (process.env.FAKE_MUSE_LOG) {
  fs.mkdirSync(path.dirname(process.env.FAKE_MUSE_LOG), { recursive: true });
  fs.appendFileSync(process.env.FAKE_MUSE_LOG, JSON.stringify(args) + '\n');
}
if (process.env.FAKE_MUSE_SLEEP_MS) {
  const ms = Number(process.env.FAKE_MUSE_SLEEP_MS);
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const home = process.env.HOME;
const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
const xdgData = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
const museData = path.join(xdgData, 'muse');
const musePlugins = path.join(museData, 'plugins');
const installedFile = path.join(musePlugins, 'installed.json');
const museSkillsDir = path.join(xdgConfig, 'muse', 'skills');

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };

function failIf(sub) {
  if (process.env.FAKE_MUSE_FAIL === sub) {
    process.stderr.write('stand-in muse: forced failure on ' + sub + '\n');
    process.exit(1);
  }
}

function readInstalled() {
  const doc = readJson(installedFile, { version: 1, plugins: {} });
  if (!doc.plugins || typeof doc.plugins !== 'object' || Array.isArray(doc.plugins)) doc.plugins = {};
  return doc;
}

if (args[0] === '--version') {
  console.log('muse ' + (process.env.FAKE_MUSE_VERSION || '1.4.25') + ' (1.4.25-R9361.1)');
  process.exit(0);
}

if (args[0] === 'plugins') {
  const sub = args[1];
  failIf(sub);

  if (sub === 'validate') {
    const dir = args[2];
    const manifest = readJson(path.join(dir, '.claude-plugin', 'plugin.json'), null);
    if (!manifest?.name) {
      console.log(JSON.stringify({ valid: false, errors: ['missing .claude-plugin/plugin.json'] }));
      process.exit(1);
    }
    console.log(JSON.stringify({ valid: true, name: manifest.name, version: manifest.version ?? '0.0.0', errors: [] }));
    process.exit(0);
  }

  if (sub === 'install') {
    const src = path.resolve(args[2]);
    const manifest = readJson(path.join(src, '.claude-plugin', 'plugin.json'), null);
    if (!manifest?.name) {
      process.stderr.write('Error: missing .claude-plugin/plugin.json\n');
      process.exit(1);
    }
    const id = manifest.name;
    const hash = crypto.createHash('sha256').update(src + ':' + (manifest.version ?? '0.0.0')).digest('hex');
    const relCache = path.posix.join('plugins', 'cache', 'local', id, hash, 'package');
    const absCache = path.join(museData, relCache);
    fs.rmSync(path.join(musePlugins, 'cache', 'local', id), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(absCache), { recursive: true });
    fs.cpSync(src, absCache, { recursive: true, dereference: true });
    const doc = readInstalled();
    const prior = doc.plugins[id];
    const rec = {
      id,
      display_name: null,
      version: manifest.version ?? '0.0.0',
      description: manifest.description ?? '',
      manifest_family: 'claude',
      enabled: prior ? prior.enabled !== false : true,
      trust: 'user-local',
      source: { provenance: 'foreign-import', path: src },
      installed_at: new Date().toISOString(),
      updated_at: null,
      cache_path: relCache,
    };
    doc.plugins[id] = rec;
    writeJson(installedFile, doc);
    console.log(JSON.stringify({ installed: rec }));
    process.exit(0);
  }

  if (sub === 'update') {
    const id = args[2];
    const doc = readInstalled();
    const rec = doc.plugins[id];
    if (!rec) {
      process.stderr.write('Error: plugin not installed: ' + id + '\n');
      process.exit(1);
    }
    const src = rec.source?.path ?? null;
    if (!src || !fs.existsSync(src)) {
      process.stderr.write('Error: plugin source missing: ' + src + '\n');
      process.exit(1);
    }
    const manifest = readJson(path.join(src, '.claude-plugin', 'plugin.json'), {});
    const hash = crypto.createHash('sha256').update(src + ':' + (manifest.version ?? '0.0.0') + ':' + Date.now()).digest('hex');
    const relCache = path.posix.join('plugins', 'cache', 'local', id, hash, 'package');
    const absCache = path.join(museData, relCache);
    fs.rmSync(path.join(musePlugins, 'cache', 'local', id), { recursive: true, force: true });
    fs.mkdirSync(path.dirname(absCache), { recursive: true });
    fs.cpSync(src, absCache, { recursive: true, dereference: true });
    // Match real Muse 1.4.25: preserves enabled state cleanly.
    rec.version = manifest.version ?? rec.version;
    rec.cache_path = relCache;
    rec.updated_at = new Date().toISOString();
    doc.plugins[id] = rec;
    writeJson(installedFile, doc);
    console.log(JSON.stringify({ updated: rec }));
    process.exit(0);
  }

  if (sub === 'remove') {
    const id = args[2];
    const deleteData = args.includes('--delete-data');
    if (deleteData && process.env.FAKE_MUSE_FORBID_DELETE_DATA === '1') {
      process.stderr.write('stand-in muse: --delete-data was unexpectedly passed!\n');
      process.exit(1);
    }
    const doc = readInstalled();
    const rec = doc.plugins[id];
    if (!rec) {
      process.stderr.write('Error: plugin not installed: ' + id + '\n');
      process.exit(1);
    }
    delete doc.plugins[id];
    writeJson(installedFile, doc);
    const absCache = path.isAbsolute(rec.cache_path) ? rec.cache_path : path.join(museData, rec.cache_path);
    fs.rmSync(absCache, { recursive: true, force: true });
    if (deleteData) fs.rmSync(path.join(musePlugins, 'data', id), { recursive: true, force: true });
    console.log(JSON.stringify({ removed: id, deleted_data: deleteData }));
    process.exit(0);
  }

  if (sub === 'disable' || sub === 'enable') {
    const id = args[2];
    const doc = readInstalled();
    const rec = doc.plugins[id];
    if (!rec) { process.stderr.write('Error: plugin not installed: ' + id + '\n'); process.exit(1); }
    rec.enabled = sub === 'enable';
    doc.plugins[id] = rec;
    writeJson(installedFile, doc);
    console.log(JSON.stringify({ plugin: rec }));
    process.exit(0);
  }

  if (sub === 'list') {
    const doc = readInstalled();
    const omit = process.env.FAKE_MUSE_OMIT_PLUGIN || '';
    console.log(JSON.stringify({
      plugins: Object.values(doc.plugins).filter((p) => p.id !== omit).map((p) => {
        const absCache = path.isAbsolute(p.cache_path) ? p.cache_path : path.join(museData, p.cache_path);
        return {
          active: p.enabled !== false,
          active_scope: 'installed-plugin',
          diagnostics: [],
          plugin: { id: p.id, version: p.version, manifest_family: 'claude-compatible' },
          record: { ...p, cache_path: absCache },
          valid: true,
          warning: null,
        };
      }),
    }, null, 2));
    process.exit(0);
  }
}

if (args[0] === 'skills' && args[1] === 'list') {
  failIf('skills-list');
  const doc = readInstalled();
  const skills = [];
  const addDir = (dir, source) => {
    if (!dir || !fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const md = path.join(dir, ent.name, 'SKILL.md');
      if (!fs.existsSync(md)) continue;
      const txt = fs.readFileSync(md, 'utf8');
      const desc = /^description:\s*(.+)$/m.exec(txt)?.[1] ?? ent.name;
      skills.push({
        name: ent.name,
        source,
        path: md,
        context_cost: { startup_bytes: Buffer.byteLength(ent.name + ': ' + desc, 'utf8') + 40 },
      });
    }
  };
  addDir(museSkillsDir, 'user');
  for (const p of Object.values(doc.plugins)) {
    if (p.enabled === false) continue;
    const absCache = path.isAbsolute(p.cache_path) ? p.cache_path : path.join(museData, p.cache_path);
    addDir(path.join(absCache, 'skills'), 'plugin:' + p.id);
  }
  const extraBytes = Number(process.env.FAKE_MUSE_EXTRA_STARTUP_BYTES || 0);
  if (extraBytes > 0) {
    skills.push({ name: 'synthetic-catalog-load', source: 'plugin:gsk', context_cost: { startup_bytes: extraBytes } });
  }
  console.log(JSON.stringify({ skills }, null, 2));
  process.exit(0);
}

process.stderr.write('stand-in muse: unknown ' + args.join(' ') + '\n');
process.exit(2);
