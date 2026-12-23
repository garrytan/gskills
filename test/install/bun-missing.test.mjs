import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSyncLauncherScript } from '../../lib/install/schedule.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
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
  const bin = shimBin(root, Object.fromEntries(Object.values(HARNESS_BINS).map((name) => [name, standIn(name)])));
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

// Kills an install at its last check.
const stopInstall = (m, args) => run('node', ['--import', INTERRUPT, path.join(m.src, 'install.mjs'), ...ARGS, ...args], { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });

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

  test('"./install.mjs" with a relative BUN_INSTALL saves commands that work from another folder', () => {
    const m = machine('relative-bun');
    addBun(path.join(m.src, 'toolchain', 'bin', 'bun'));
    const r = run('./install.mjs', [...ARGS, '--harness', 'claude-code,codex,hermes,grok'], { ...m.env, BUN_INSTALL: 'toolchain' }, { cwd: m.src });
    expect(r.status, r.out).toBe(0);
    const elsewhere = path.join(m.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const status = run(path.join(m.src, 'toolchain', 'bin', 'gskills'), ['status', '--json'], m.env, { cwd: elsewhere });
    expect(status.status, status.out).toBe(0);
    const hooks = Object.values(readJson(m.settings).hooks).flat().flatMap((g) => g.hooks).map((h) => h.command).filter((c) => c.includes('.gskills'));
    expect(hooks.length).toBeGreaterThan(0);
    for (const command of hooks) {
      const hook = run('/bin/sh', ['-c', command], m.env, { cwd: elsewhere, input: '{}' });
      expect(hook.status, command + '\n' + hook.out).toBe(0);
    }
    const saved = fs.readdirSync(m.env.HOME, { recursive: true }).map((f) => path.join(m.env.HOME, f)).filter((f) => fs.statSync(f).isFile());
    const relative = saved.filter((f) => /(?<![/\w])toolchain\/bin/.test(fs.readFileSync(f, 'utf8')));
    expect(relative).toEqual([]);
  });

  test('the scheduled update keeps a relative BUN_INSTALL as an absolute path', () => {
    const env = { ...makeEnv(testDir('relative-bun-schedule')), BUN_INSTALL: 'toolchain' };
    expect(buildSyncLauncherScript(gskillsPaths(env), env)).toContain('\nBUN_INSTALL=' + path.resolve('toolchain') + '\n');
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
