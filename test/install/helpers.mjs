import { onTestFinished } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, dirSource, manifestText } from '../../lib/install/manifest.mjs';
import { sha256 } from '../../lib/install/util.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURES = path.join(REPO, 'test', 'install', 'fixtures');

// The real gskills.json once it is on main; the fixture copy until then.
export const manifestPath = () => (fs.existsSync(path.join(REPO, 'gskills.json')) ? path.join(REPO, 'gskills.json') : path.join(FIXTURES, 'gskills.json'));

export function tempDir(label) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-' + label + '-'));
}

// A temp folder for one test, removed when the test ends, whether it passed or failed.
export function testDir(label) {
  const dir = tempDir(label);
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A gskills checkout as a user would have it, with the given fixture skills and
// the shared helpers (lib/) and their settings (config/). extraSkills adds
// skill folders from other fixture sets.
export function makeSource(root, skillsFixture = 'skills-v1', { name = skillsFixture, extraSkills = [] } = {}) {
  const src = path.join(root, 'src-' + name);
  fs.rmSync(src, { recursive: true, force: true });
  for (const rel of ['install.mjs', 'bin', 'hooks', 'levels.json', 'guard.json', 'lib', 'config']) fs.cpSync(path.join(REPO, rel), path.join(src, rel), { recursive: true });
  fs.copyFileSync(manifestPath(), path.join(src, 'gskills.json'));
  if (skillsFixture) fs.cpSync(path.join(FIXTURES, skillsFixture), path.join(src, 'skills'), { recursive: true });
  else fs.mkdirSync(path.join(src, 'skills'));
  for (const rel of extraSkills) fs.cpSync(path.join(FIXTURES, rel), path.join(src, 'skills', path.basename(rel)), { recursive: true });
  return src;
}

const FILTERED_HOST_BINS = new Set(['grok', 'muse', 'hermes', 'gemini', 'pi']);
export const ALL_HARNESS_BINS = ['claude', 'codex', 'hermes', 'grok', 'muse', 'openclaw', 'gemini', 'pi'];
const _shadowDirs = new Map();

// Filters harness CLI binaries off PATH so tests never detect or touch a host
// CLI installed on the runner or developer machine.
export function filteredPath(rawPath = process.env.PATH || '', exclude = FILTERED_HOST_BINS) {
  const names = exclude instanceof Set ? exclude : new Set(exclude);
  const keySuffix = [...names].sort().join(',');
  const dirs = rawPath.split(':').filter(Boolean);
  const out = [];
  for (const dir of dirs) {
    let hasFiltered = false;
    for (const name of names) {
      try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); hasFiltered = true; break; } catch {}
    }
    if (!hasFiltered) { out.push(dir); continue; }
    const cacheKey = dir + '\0' + keySuffix;
    let shadow = _shadowDirs.get(cacheKey);
    if (!shadow || !fs.existsSync(shadow)) {
      shadow = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-path-filter-'));
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch {}
      for (const name of entries) {
        if (names.has(name)) continue;
        try { fs.symlinkSync(path.join(dir, name), path.join(shadow, name)); } catch {}
      }
      _shadowDirs.set(cacheKey, shadow);
    }
    out.push(shadow);
  }
  return out.join(':');
}

// Bun keeps the larger TypeScript files it has read in the home folder. Each test
// has a new one, so without this every test's first GBrain would read them again.
const BUN_CACHE = path.join(os.tmpdir(), 'gskills-tests-bun-cache-' + os.userInfo().uid);

// A clean environment with HOME, XDG_*, GROK_HOME and GBRAIN_HOME in temp
// folders. Real grok/muse CLIs are filtered off PATH by default so tests opt in
// explicitly via stand-ins or explicit PATH overrides.
export function makeEnv(root, extra = {}) {
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    PATH: filteredPath(process.env.PATH || ''),
    HOME: home,
    GBRAIN_HOME: path.join(root, 'gbrain-home'),
    GROK_HOME: path.join(home, '.grok'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    LANG: 'C.UTF-8',
    TMPDIR: os.tmpdir(),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    GSKILLS_AUTO_UPDATE: 'off',
    // Usage counts have nowhere to go, so no test can reach the real server.
    GSKILLS_TELEMETRY_URL: '',
    // GBrain looks for a newer GBrain on the network, in a second program, when a
    // home has not asked lately. In a test's new home that is every time.
    GBRAIN_SELF_UPGRADE_MODE: 'off',
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: BUN_CACHE,
    ...extra,
  };
  if (process.env.GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR && !('GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR' in extra)) env.GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR = process.env.GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR;
  return env;
}

const linkBrain = (env) => {
  const dir = path.join(env.GBRAIN_HOME, '.gbrain');
  const database = path.join(dir, 'brain.pglite');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: database, embedding_disabled: true }));
  return database;
};

// An empty brain GBrain made on this machine, for the tests to copy: a home's
// first GBrain command would otherwise spend 4 seconds on making one. Null when
// there is no GBrain or it made none; then that command makes it, as for a user.
let emptyBrain;
function brainToCopy() {
  if (emptyBrain !== undefined) return emptyBrain;
  const gbrain = whichReal('gbrain');
  if (!gbrain) return (emptyBrain = null);
  const kept = path.join(os.tmpdir(), 'gskills-tests-brain-' + sha256([os.userInfo().uid, fs.realpathSync(gbrain), run(gbrain, ['--version'], process.env, { cwd: os.tmpdir() }).stdout].join('\n')).slice(0, 16));
  const making = kept + '.making';
  for (const end = Date.now() + 60_000; Date.now() < end && !fs.existsSync(kept); Bun.sleepSync(50)) {
    try { fs.writeFileSync(making, '', { flag: 'wx' }); } catch {
      try { if (Date.now() - fs.statSync(making).mtimeMs > 60_000) fs.rmSync(making, { force: true }); } catch {}
      continue;
    }
    const root = fs.mkdtempSync(kept + '-');
    const env = makeEnv(root, { PATH: process.env.PATH });
    const database = linkBrain(env);
    if (run(gbrain, ['access', 'serves', '--json', '--no-open-pages'], env).status === 0 && !fs.existsSync(kept)) fs.renameSync(database, kept);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(making, { force: true });
    break;
  }
  return (emptyBrain = fs.existsSync(kept) ? kept : null);
}

// A home whose GBrain is set up to use a brain. With newBrain the brain itself is
// not made yet, and the first GBrain command makes it.
export function makeLinkedEnv(root, extra = {}, { newBrain = false } = {}) {
  const env = makeEnv(root, extra);
  const database = linkBrain(env);
  const made = newBrain ? null : brainToCopy();
  if (made) fs.cpSync(made, database, { recursive: true });
  return env;
}

export function run(cmd, args, env, opts = {}) {
  const r = spawnSync(cmd, args, { env, encoding: 'utf8', input: opts.input ?? '', cwd: opts.cwd ?? env.HOME, timeout: opts.timeout ?? 600_000 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', out: (r.stdout ?? '') + (r.stderr ?? '') };
}

// The brain `gbrain init` leaves. Init also tries out a second brain, which it
// deletes again; here only the one that stays is made, in half the time. One
// install test and the brain every shard makes run a plain `gbrain init`.
export function initBrain(env) {
  const made = run('gbrain', ['init', '--pglite', '--no-embedding'], { ...env, GBRAIN_INIT_SKIP_FIRST_RUN: '1' });
  return made.status === 0 ? run('gbrain', ['apply-migrations', '--yes', '--no-autopilot-install'], env) : made;
}

export const bun = () => process.execPath;
export const install = (src, args, env, opts) => run(bun(), [path.join(src, 'install.mjs'), ...args], env, opts);
// Every set but the opt-in ones, for tests that need more skills than the short default list.
export const EVERY_SET = Object.entries(JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets).filter(([name, s]) => name !== 'default' && !s.opt_in_only).flatMap(([name]) => ['--set', name]);
export const installEverySet = (src, args, env, opts) => install(src, fs.existsSync(path.join(src, 'sets.json')) ? [...args, ...EVERY_SET] : args, env, opts);
export const gskills = (args, env) => run(path.join(env.HOME, '.bun', 'bin', 'gskills'), args, env);

export function jsonError(r) {
  const line = r.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'));
  return line ? JSON.parse(line).error : null;
}

export const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// Every file under a folder with its bytes, for before-and-after comparisons.
export function snapshot(dir, { skip = [] } = {}) {
  const out = {};
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (skip.some((s) => p.includes(s))) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
      else if (e.isSymbolicLink()) out[path.relative(dir, p)] = '-> ' + fs.readlinkSync(p);
    }
  };
  walk(dir);
  return out;
}

// The files gskills and the setup it runs may change, for before-and-after
// comparisons. Harness housekeeping (session logs, caches) is left out.
export function configSnapshot(env) {
  const h = env.HOME;
  const out = {};
  for (const p of ['.gskills', '.bun/bin', '.claude/settings.json', '.claude/plugins', '.claude/CLAUDE.md', '.claude/skills', '.codex/hooks.json', '.codex/config.toml', '.codex/AGENTS.md', '.hermes/config.yaml', '.hermes/shell-hooks-allowlist.json', '.agents']) {
    const full = path.join(h, p);
    if (!fs.existsSync(full)) continue;
    if (fs.statSync(full).isDirectory()) for (const [k, v] of Object.entries(snapshot(full, { skip: ['/journal/', 'install-journal.json', 'upgrade-diffs', 'traces'] }))) out[p + '/' + k] = v;
    else out[p] = fs.readFileSync(full, 'utf8');
  }
  const cfg = path.join(env.GBRAIN_HOME, '.gbrain', 'config.json');
  if (fs.existsSync(cfg)) out['gbrain:config.json'] = fs.readFileSync(cfg, 'utf8');
  return out;
}

// Runs a hook command the way the harness would, with a JSON event on stdin.
export function fireHook(command, env, input) {
  const r = spawnSync('/bin/sh', ['-c', command], { env, encoding: 'utf8', input: JSON.stringify(input) });
  return { status: r.status, stdout: r.stdout, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
}

export const hookEntries = (settings, event, pick) => (settings.hooks?.[event] ?? []).flatMap((g) => g.hooks ?? []).filter(pick);

// A shim directory that puts fake commands first on PATH.
export function shimBin(root, scripts) {
  const dir = path.join(root, 'shim-' + Object.keys(scripts).join('-'));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  return dir;
}

// git in a test folder, as a fixed test identity, with no system or user
// settings that could sign or hook the commit.
export function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'gskills test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'gskills test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

// Commits everything in a folder, making it a git repository first if needed,
// and returns the new commit.
export function commitAll(dir, message = 'release') {
  if (!fs.existsSync(path.join(dir, '.git'))) git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

// Publishes release <tag> of a fixture skill set to a local origin repository
// the way a release would: a commit, an annotated tag, and manifest/<tag>
// pointing at the manifest's bytes. edit changes the tree before the manifest
// is built; change edits it after (a tampered release).
export function publish(root, tag, fixture, { edit, change } = {}) {
  const origin = path.join(root, 'origin');
  const tree = makeSource(root, fixture, { name: 'tree-' + tag });
  edit?.(tree);
  if (!fs.existsSync(origin)) { fs.mkdirSync(origin); git(origin, 'init', '-q'); }
  for (const e of fs.readdirSync(origin)) if (e !== '.git') fs.rmSync(path.join(origin, e), { recursive: true, force: true });
  fs.cpSync(tree, origin, { recursive: true });
  let commit = commitAll(origin, tag);
  const built = buildManifest(dirSource(origin, { tracked: true }), { commit, tag });
  if (change) { change(origin); commit = commitAll(origin, tag + ' changed'); built.commit = commit; }
  git(origin, 'tag', '-a', tag, '-m', tag);
  const text = manifestText(built);
  const file = path.join(root, tag + '.manifest.json');
  fs.writeFileSync(file, text);
  git(origin, 'tag', 'manifest/' + tag, git(origin, 'hash-object', '-w', file));
  return { origin, commit, sha: sha256(text), text };
}

// Reads the required GBrain floor version from gskills.json (or the fixture fallback).
export function readGbrainFloorVersion(srcDir = REPO) {
  const file = fs.existsSync(path.join(srcDir, 'gskills.json')) ? path.join(srcDir, 'gskills.json') : manifestPath();
  const req = JSON.parse(fs.readFileSync(file, 'utf8'))?.requires?.gbrain;
  const raw = typeof req === 'string' ? req : req?.version;
  const parsed = String(raw ?? '').replace(/^[^0-9]*/, '').trim();
  if (!parsed) throw new Error('Could not read requires.gbrain version from ' + file);
  return parsed;
}

// Builds a PATH string excluding host harness binaries, host gbrain, and host gskills
// so tests never depend on or leak into host-installed CLIs.
export function isolatedPath(extraDirs = [], { exclude = [...ALL_HARNESS_BINS, 'gbrain', 'gskills'], rawPath = process.env.PATH || '' } = {}) {
  const prefix = (Array.isArray(extraDirs) ? extraDirs : [extraDirs]).filter(Boolean);
  const base = filteredPath(rawPath, exclude);
  return [...prefix, base].filter(Boolean).join(':');
}

// Creates a self-contained gbrain shim directory reporting the dynamic floor
// version from gskills.json (unless overridden) and forwarding subcommands to
// the in-repo stand-in gbrain CLI.
export function makeFakeGbrainShim(root, {
  name = 'fake-gbrain',
  version = readGbrainFloorVersion(),
  standin = path.join(REPO, 'test', 'install', 'stand-ins', 'gbrain.mjs'),
  extraScripts = {},
} = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const scripts = {
    ...extraScripts,
    gbrain: [
      'if [ "$1" = "--version" ]; then echo ' + JSON.stringify('gbrain ' + version) + '; exit 0; fi',
      'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(standin) + ' "$@"',
    ].join('\n'),
  };
  for (const [binName, body] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(dir, binName), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  }
  return dir;
}

export function whichReal(name) {
  for (const d of (process.env.PATH || '').split(':')) {
    const p = path.join(d, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}
