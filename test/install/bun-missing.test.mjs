import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALL_HARNESS_BINS, bun, filteredPath, gskills, jsonError, makeEnv, makeSource, readJson, REPO, run, shimBin, snapshot, testDir, whichReal } from './helpers.mjs';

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

describe('an install stopped because Bun was missing', () => {
  test('--resume says to roll back, and a rollback and a new install finish it with the user\'s settings kept', () => {
    const m = machine('stuck');
    const original = fs.readFileSync(m.settings, 'utf8');
    addBun(m.homeBun);
    expect(stopInstall(m, ['--harness', 'claude-code']).status).toBeNull();
    fs.writeFileSync(m.settings, fs.readFileSync(m.settings, 'utf8').replaceAll("'" + m.homeBun + "' '--no-env-file' '--config=/dev/null'", "'bun'"));
    const resumed = nodeInstall(m, ['--resume', '--json']);
    expect(jsonError(resumed), resumed.out).toMatchObject({ code: 'GSKILLS_HOOKS_FAILED' });
    expect(jsonError(resumed).fix).toContain('--rollback');

    fs.rmSync(m.homeBun);
    const rolledBack = nodeInstall(m, ['--rollback', '--force']);
    expect(rolledBack.status, rolledBack.out).toBe(0);
    expect(fs.readFileSync(m.settings, 'utf8')).toBe(original);
    addBun(m.homeBun);
    const installed = nodeInstall(m, [...ARGS, '--harness', 'claude-code']);
    expect(installed.status, installed.out).toBe(0);
    expect(readJson(m.settings).theme).toBe('dark');
    expect(JSON.parse(gskills(['status', '--json'], m.env).stdout).harnesses['claude-code'].hooks).toBe('wired');
  });
});

describe('rollback keeps a copy of the settings it replaces', () => {
  test.each([
    ['.claude/settings.json', 'claude-code'],
    ['.codex/hooks.json', 'codex'],
    ['.gemini/settings.json', 'gemini'],
  ].flatMap(([file, harness]) => [[file, harness, 'text'], [file, harness, '--json']]))('%s edited after the first install crashed (%s, %s)', (file, harness, output) => {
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

  test('a rollback killed after it restored the file names the copy when it is run again', () => {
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

  test('it changes no settings when it cannot keep a copy', () => {
    const m = machine('cannot-keep');
    addBun(m.homeBun);
    expect(stopInstall(m, ['--harness', 'claude-code']).status).toBeNull();
    const settings = fs.readFileSync(m.settings, 'utf8');
    const preload = path.join(m.root, 'no-copy.mjs');
    fs.writeFileSync(preload, "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst copy = fs.copyFileSync;\nfs.copyFileSync = (from, to, ...rest) => { if (String(to).includes('gskills-kept-')) throw new Error('disk full'); copy(from, to, ...rest); };\nsyncBuiltinESMExports();\n");
    const failed = run('node', ['--import', pathToFileURL(preload).href, path.join(m.src, 'install.mjs'), '--rollback', '--json'], m.env);
    expect(jsonError(failed), failed.out).toMatchObject({ code: 'GSKILLS_SETTINGS_COPY_FAILED', side_effects: 'none' });
    expect(fs.readFileSync(m.settings, 'utf8')).toBe(settings);

    const done = nodeInstall(m, ['--rollback']);
    expect(done.status, done.out).toBe(0);
    expect(fs.readFileSync(keptCopies(done.stdout, m.settings).at(-1), 'utf8')).toBe(settings);
  });

  test('a settings file inside the gskills home, and uninstall leaves the copy', () => {
    const m = machine('settings-inside');
    addBun(m.homeBun);
    const env = { ...m.env, CLAUDE_CONFIG_DIR: path.join(m.env.HOME, '.gskills', 'claude') };
    const settings = path.join(env.CLAUDE_CONFIG_DIR, 'settings.json');
    fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(settings, '{ "theme": "dark" }\n');
    const install = () => nodeInstall(m, [...ARGS, '--harness', 'claude-code'], env);
    expect(install().status).toBe(0);
    fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replace('"dark"', '"mine"'));
    const rolledBack = nodeInstall(m, ['--rollback', '--force'], env);
    expect(rolledBack.status, rolledBack.out).toBe(0);
    const copy = keptCopies(rolledBack.stdout, settings).at(-1);
    expect(readJson(copy).theme).toBe('mine');
    expect(install().status).toBe(0);
    const removed = gskills(['uninstall', '--yes'], env);
    expect(removed.status, removed.out).toBe(0);
    expect(readJson(copy).theme).toBe('mine');
  });

  test('an edit saved while the rollback runs', () => {
    const m = machine('edit-during');
    addBun(m.homeBun);
    expect(nodeInstall(m, [...ARGS, '--harness', 'claude-code']).status).toBe(0);
    const preload = path.join(m.root, 'edit-during.mjs');
    fs.writeFileSync(preload, "import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst rename = fs.renameSync;\nconst file = process.env.EDIT_FILE;\nlet done = false;\nfs.renameSync = (from, to) => { rename(from, to); if (!done && String(to).endsWith('install-journal.json') && JSON.parse(fs.readFileSync(to, 'utf8')).rollback_phase) { done = true; fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('\"dark\"', '\"mine\"')); } };\nsyncBuiltinESMExports();\n");
    const rolledBack = run('node', ['--import', pathToFileURL(preload).href, path.join(m.src, 'install.mjs'), '--rollback'], { ...m.env, EDIT_FILE: m.settings });
    expect(rolledBack.status, rolledBack.out).toBe(0);
    expect(readJson(m.settings).theme).toBe('dark');
    expect(readJson(keptCopies(rolledBack.stdout, m.settings).at(-1)).theme).toBe('mine');
  });
});
