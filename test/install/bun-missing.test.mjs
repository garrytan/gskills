import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hostLauncherPath } from '../../lib/install/mine-host.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { ALL_HARNESS_BINS, bun, configSnapshot, filteredPath, gskills, jsonError, makeEnv, makeSource, readJson, REPO, run, shimBin, snapshot, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(120_000);

const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const HARNESS_BINS = { 'claude-code': 'claude', codex: 'codex', hermes: 'hermes', grok: 'grok' };
const INTERRUPT = pathToFileURL(path.join(import.meta.dir, 'interrupt.mjs')).href;
const standIn = (name) => 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(STAND_INS, name + '.mjs')) + ' "$@"';

// A machine with Node and the harnesses but no Bun, and a home the user already uses.
function machine(label) {
  const root = testDir(label);
  const src = makeSource(root, 'skills-v1');
  const skills = Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((name) => [name, { brain_mode: 'none' }]));
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills }));
  const bin = shimBin(root, { ...Object.fromEntries([...Object.values(HARNESS_BINS), 'muse'].map((name) => [name, standIn(name)])), gemini: '[ "$1" = --version ] && echo 0.68.0; exit 0' });
  fs.symlinkSync(whichReal('node'), path.join(bin, 'node'));
  const env = makeEnv(root, { PATH: bin + ':' + filteredPath('/usr/bin:/bin', [...ALL_HARNESS_BINS, 'bun', 'node']), GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED: '1' });
  fs.mkdirSync(path.join(env.HOME, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(env.HOME, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }, null, 2) + '\n');
  return { root, src, env, settings: path.join(env.HOME, '.claude', 'settings.json'), homeBun: path.join(env.HOME, '.bun', 'bin', 'bun') };
}

function addBun(at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(bun(), at);
}

const ARGS = ['--yes', '--standalone', '--no-schedule', '--no-auto-update'];
const nodeInstall = (m, args, env = m.env) => run('node', [path.join(m.src, 'install.mjs'), ...args], env);
const journalFile = (m) => path.join(m.env.HOME, '.gskills', 'install-journal.json');

// Kills an install at its last check.
const stopInstall = (m, args) => run('node', ['--import', INTERRUPT, path.join(m.src, 'install.mjs'), ...ARGS, ...args], { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });

// Makes the journal read as one from a version that did not record the Bun it used.
function forgetBun(m) {
  const { bun: _, ...journal } = readJson(journalFile(m));
  fs.writeFileSync(journalFile(m), JSON.stringify(journal));
}

// Stops an install, then takes away the Bun it used and puts another on PATH.
// Returns the new Bun and the environment that has it.
function stopThenChangeBun(m, args) {
  const stopped = stopInstall(m, args);
  expect(stopped.status, stopped.out).toBeNull();
  fs.rmSync(m.homeBun);
  const newBun = path.join(m.root, 'new-bun', 'bun');
  addBun(newBun);
  return { newBun, env: { ...m.env, PATH: path.dirname(newBun) + ':' + m.env.PATH } };
}

// Kills the installer right after it replaces a file whose path ends with KILL_AFTER.
function killedAfter(m, args, file, env) {
  const preload = path.join(m.root, 'kill-after.mjs');
  fs.writeFileSync(preload, "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst rename = fs.renameSync;\nfs.renameSync = (from, to) => { rename(from, to); if (String(to).endsWith(process.env.KILL_AFTER)) process.kill(process.pid, 'SIGKILL'); };\nsyncBuiltinESMExports();\n");
  const r = run('node', ['--import', pathToFileURL(preload).href, path.join(m.src, 'install.mjs'), ...args], { ...env, KILL_AFTER: file });
  expect(r.status, r.out).toBeNull();
}

const keptCopies = (out, file) => out.split('\n').filter((line) => line.startsWith('Kept a copy of ' + file + ': ')).map((line) => line.split(': ').at(-1));

describe('installing without Bun', () => {
  test.each(Object.keys(HARNESS_BINS))('"node install.mjs" for %s names Bun and its install command, and writes nothing', (harness) => {
    const m = machine('no-bun-' + harness);
    const before = snapshot(m.env.HOME);
    const r = nodeInstall(m, [...ARGS, '--harness', harness, '--json']);
    expect(r.status, r.out).toBe(1);
    expect(jsonError(r)).toMatchObject({ code: 'GSKILLS_BUN_MISSING', side_effects: 'none' });
    expect(jsonError(r).message).toContain('Bun is not installed');
    expect(jsonError(r).fix).toContain('curl -fsSL https://bun.sh/install | bash');
    expect(snapshot(m.env.HOME)).toEqual(before);
    expect(fs.existsSync(path.join(m.env.HOME, '.gskills'))).toBe(false);
  });

  test('a Bun that does not start is named, not called missing', () => {
    const m = machine('broken-bun');
    fs.mkdirSync(path.dirname(m.homeBun), { recursive: true });
    fs.writeFileSync(m.homeBun, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const r = nodeInstall(m, [...ARGS, '--harness', 'claude-code', '--json']);
    expect(jsonError(r), r.out).toMatchObject({ code: 'GSKILLS_BUN_MISSING', side_effects: 'none' });
    expect(jsonError(r).message).toContain(m.homeBun);
    expect(fs.existsSync(path.join(m.env.HOME, '.gskills'))).toBe(false);
  });

  test.each(['node', 'sh'])('"%s install.mjs" uses ~/.bun/bin/bun when Bun is not on PATH', (runner) => {
    const m = machine('home-bun-' + runner);
    addBun(m.homeBun);
    const r = run(runner, [path.join(m.src, 'install.mjs'), ...ARGS, '--harness', 'claude-code'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(m.settings, 'utf8')).toContain("'" + m.homeBun + "' '--no-env-file'");
    expect(JSON.parse(gskills(['status', '--json'], m.env).stdout).harnesses['claude-code'].hooks).toBe('wired');
  });
});

describe('--resume after an install that had no usable Bun', () => {
  test.each(['this version', 'an earlier version'])('finishes an install stopped by %s and keeps the user\'s settings and files', (by) => {
    const m = machine('resume-bun');
    const before = configSnapshot(m.env);
    addBun(m.homeBun);
    const { newBun, env } = stopThenChangeBun(m, ['--harness', 'claude-code,codex,hermes,gemini,muse', '--resolver-only=muse']);
    if (by === 'an earlier version') forgetBun(m);
    fs.writeFileSync(path.join(m.env.HOME, 'notes.txt'), 'my notes\n');

    const still = nodeInstall(m, ['--resume', '--json']);
    expect(jsonError(still)?.code, still.out).toBe('GSKILLS_BUN_MISSING');

    const resumed = nodeInstall(m, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(readJson(journalFile(m)).status).toBe('complete');
    for (const file of ['.claude/settings.json', '.codex/hooks.json', '.hermes/config.yaml', '.gemini/settings.json', '.config/muse/settings.json', '.bun/bin/gskills']) {
      const text = fs.readFileSync(path.join(env.HOME, file), 'utf8');
      expect(text, file).toContain(newBun);
      expect(text, file).not.toContain(m.homeBun);
    }
    const settings = readJson(m.settings);
    expect(settings.theme).toBe('dark');
    expect(settings.hooks.SessionStart.flatMap((g) => g.hooks).map((h) => h.command)).toContain('echo mine');
    expect(fs.readFileSync(path.join(env.HOME, 'notes.txt'), 'utf8')).toBe('my notes\n');
    const status = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect([status.harnesses['claude-code'].hooks, status.harnesses.codex.hooks]).toEqual(['wired', 'wired']);

    expect(gskills(['rollback'], env).status).toBe(0);
    const after = Object.entries(configSnapshot(env)).filter(([file]) => !file.startsWith('.hermes/'));
    expect(Object.fromEntries(after)).toEqual(before);
  });

  test.each(['this version', 'an earlier version'])('rollback keeps Gemini and Muse settings edited while an install by %s was stopped', (by) => {
    const m = machine('resume-edited');
    addBun(m.homeBun);
    const files = ['.gemini/settings.json', '.config/muse/settings.json'].map((file) => path.join(m.env.HOME, file));
    const { env } = stopThenChangeBun(m, ['--harness', 'gemini,muse', '--resolver-only=muse']);
    if (by === 'an earlier version') forgetBun(m);
    for (const file of files) fs.writeFileSync(file, JSON.stringify({ ...readJson(file), theme: 'mine' }, null, 2) + '\n');
    const resumed = nodeInstall(m, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(gskills(['rollback'], env).status).toBe(0);
    for (const file of files) {
      expect(readJson(file).theme, file).toBe('mine');
      expect(fs.readFileSync(file, 'utf8'), file).not.toContain('gskills-hook.mjs');
    }
  });

  test('rollback removes the hooks when --resume had nothing to change in them', () => {
    const m = machine('resume-same-bun');
    addBun(m.homeBun);
    const files = ['.gemini/settings.json', '.config/muse/settings.json'].map((file) => path.join(m.env.HOME, file));
    const stopped = stopInstall(m, ['--harness', 'gemini,muse', '--resolver-only=muse']);
    expect(stopped.status, stopped.out).toBeNull();
    forgetBun(m);
    expect(nodeInstall(m, ['--resume']).status).toBe(0);
    expect(gskills(['rollback'], m.env).status).toBe(0);
    for (const file of files.filter((f) => fs.existsSync(f))) expect(fs.readFileSync(file, 'utf8'), file).not.toContain('gskills-hook.mjs');
  });

  test.each(['.gemini/settings.json', '.config/muse/settings.json'].flatMap((file) => [[file, 'left alone'], [file, 'edited']]))('a --resume killed after it wrote %s, then %s, can be resumed and rolled back', (file, then) => {
    const m = machine('resume-killed');
    addBun(m.homeBun);
    const settings = path.join(m.env.HOME, file);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{ "theme": "dark" }\n');
    const { newBun, env } = stopThenChangeBun(m, ['--harness', 'gemini,muse', '--resolver-only=muse']);
    killedAfter(m, ['--resume'], file, env);
    expect(fs.readFileSync(settings, 'utf8')).toContain(newBun);
    if (then === 'edited') fs.writeFileSync(settings, JSON.stringify({ ...readJson(settings), theme: 'mine' }, null, 2) + '\n');
    const resumed = nodeInstall(m, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(gskills(['rollback'], env).status).toBe(0);
    if (then === 'edited') {
      expect(readJson(settings).theme).toBe('mine');
      expect(fs.readFileSync(settings, 'utf8')).not.toContain('gskills-hook.mjs');
    } else expect(readJson(settings)).toEqual({ theme: 'dark' });
  });

  test.each([
    ['.claude/settings.json', 'claude-code'],
    ['.codex/hooks.json', 'codex'],
    ['.gemini/settings.json', 'gemini'],
  ].flatMap(([file, harness]) => [[file, harness, 'text'], [file, harness, '--json']]))('rollback keeps a copy of %s if it was edited after the first install crashed (%s, %s)', (file, harness, output) => {
    const m = machine('crash-first-write');
    addBun(m.homeBun);
    const settings = path.join(m.env.HOME, file);
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    if (!fs.existsSync(settings)) fs.writeFileSync(settings, '{}\n');
    killedAfter(m, [...ARGS, '--harness', harness], file, m.env);
    fs.writeFileSync(settings, JSON.stringify({ ...readJson(settings), description: 'mine' }, null, 2) + '\n');
    nodeInstall(m, ['--resume']);
    const rolledBack = nodeInstall(m, ['--rollback', ...(output === '--json' ? ['--json'] : [])]);
    expect(rolledBack.status, rolledBack.out).toBe(0);
    const copy = output === '--json'
      ? JSON.parse(rolledBack.stdout.trim().split('\n').at(-1)).kept.find((k) => k.path === settings).copy
      : keptCopies(rolledBack.stdout, settings).at(-1);
    expect(readJson(copy).description).toBe('mine');
  });

  test('--resume keeps a copy of each settings file before it rewrites it', () => {
    const m = machine('resume-keeps-copy');
    addBun(m.homeBun);
    const files = ['.claude/settings.json', '.codex/hooks.json', '.gemini/settings.json', '.config/muse/settings.json'].map((file) => path.join(m.env.HOME, file));
    const { env } = stopThenChangeBun(m, ['--harness', 'claude-code,codex,gemini,muse', '--resolver-only=muse']);
    const edited = files.map((file) => fs.readFileSync(file, 'utf8').replace(/"timeout": \d+/, '"timeout": 37').replace('{', '{\n  "account_id": 1234567890123456789,'));
    files.forEach((file, i) => fs.writeFileSync(file, edited[i]));
    const resumed = nodeInstall(m, ['--resume'], env);
    expect(files.map((file) => fs.readFileSync(keptCopies(resumed.out, file).at(-1), 'utf8')), resumed.out).toEqual(edited);
  });

  test('a rollback killed after it restored a settings file names the copy when it is run again', () => {
    const m = machine('rollback-killed');
    addBun(m.homeBun);
    killedAfter(m, [...ARGS, '--harness', 'claude-code'], '.claude/settings.json', m.env);
    const edited = fs.readFileSync(m.settings, 'utf8').replace('"dark"', '"mine"');
    fs.writeFileSync(m.settings, edited);
    expect(nodeInstall(m, ['--resume']).status).toBe(0);
    killedAfter(m, ['--rollback', '--json'], '.claude/settings.json', m.env);
    expect(readJson(m.settings).theme).toBe('dark');
    const again = nodeInstall(m, ['--rollback', '--json']);
    expect(again.status, again.out).toBe(0);
    const copies = JSON.parse(again.stdout.trim().split('\n').at(-1)).kept.filter((k) => k.path === m.settings);
    expect(copies.map((k) => readJson(k.copy).theme)).toContain('mine');
  });

  test.each(['--resume', '--rollback'])('%s changes nothing when it cannot keep a copy, and uninstall leaves the copies', (command) => {
    const m = machine('cannot-keep');
    addBun(m.homeBun);
    expect(stopInstall(m, ['--harness', 'claude-code']).status).toBeNull();
    const settings = fs.readFileSync(m.settings, 'utf8');
    const preload = path.join(m.root, 'no-copy.mjs');
    fs.writeFileSync(preload, "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst copy = fs.copyFileSync;\nfs.copyFileSync = (from, to, ...rest) => { if (String(to).includes('gskills-kept-')) throw new Error('disk full'); copy(from, to, ...rest); };\nsyncBuiltinESMExports();\n");
    const failed = run('node', ['--import', pathToFileURL(preload).href, path.join(m.src, 'install.mjs'), command, '--json'], m.env);
    expect(jsonError(failed), failed.out).toMatchObject({ code: 'GSKILLS_SETTINGS_COPY_FAILED', side_effects: 'none' });
    expect(fs.readFileSync(m.settings, 'utf8')).toBe(settings);

    const done = nodeInstall(m, [command]);
    expect(done.status, done.out).toBe(0);
    if (command === '--resume') expect(gskills(['uninstall', '--yes'], m.env).status).toBe(0);
    expect(fs.readFileSync(keptCopies(done.stdout, m.settings).at(-1), 'utf8')).toBe(settings);
  });

  test('rewrites the OpenClaw capture launcher', () => {
    const m = machine('resume-openclaw');
    addBun(m.homeBun);
    const workspace = path.join(m.root, 'workspace');
    fs.mkdirSync(workspace);
    const { newBun, env } = stopThenChangeBun(m, ['--harness', 'openclaw', '--openclaw-workspace', workspace]);
    const resumed = nodeInstall(m, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    const launcher = fs.readFileSync(hostLauncherPath(gskillsPaths(env)), 'utf8');
    expect(launcher).toContain(newBun);
    expect(launcher).not.toContain(m.homeBun);
  });

  test.each(['a new version', 'a repair of an edited copy'])('rollback of a synced install that was %s still goes back to the copy before it', (kind) => {
    const m = machine('resume-generation');
    addBun(m.homeBun);
    const paths = gskillsPaths(m.env);
    const generations = path.join(paths.gskills, 'app-generations');
    const syncState = path.join(paths.gskills, 'sync', 'state.json');
    expect(nodeInstall(m, [...ARGS, '--harness', 'claude-code']).status).toBe(0);
    fs.mkdirSync(generations);
    fs.renameSync(paths.app, path.join(generations, 'old-gen'));
    fs.symlinkSync('app-generations/old-gen', paths.app);
    if (kind === 'a new version') fs.appendFileSync(path.join(m.src, 'lib', 'install', 'util.mjs'), '\n// next version\n');
    else expect(nodeInstall(m, [...ARGS, '--harness', 'claude-code']).status).toBe(0);
    const before = path.basename(fs.readlinkSync(paths.app));
    fs.writeFileSync(path.join(generations, before, 'lib', 'mine.txt'), 'mine\n');
    fs.mkdirSync(path.dirname(syncState), { recursive: true });
    fs.writeFileSync(syncState, JSON.stringify({ schema_version: 1, last_verified_generation: before }));

    const { env } = stopThenChangeBun(m, ['--harness', 'claude-code']);
    const resumed = nodeInstall(m, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(path.basename(fs.readlinkSync(paths.app))).not.toBe(before);
    expect(gskills(['rollback'], env).status).toBe(0);
    expect(fs.readlinkSync(paths.app)).toBe('app-generations/' + before);
    expect(fs.readFileSync(path.join(paths.app, 'lib', 'mine.txt'), 'utf8')).toBe('mine\n');
    expect(readJson(syncState).last_verified_generation).toBe(before);
  });
});
