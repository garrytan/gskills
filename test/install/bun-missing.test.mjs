import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSyncLauncherScript } from '../../lib/install/schedule.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { ALL_HARNESS_BINS, bun, filteredPath, git, gskills, jsonError, makeEnv, makeSource, publish, readJson, REPO, run, shimBin, snapshot, testDir, whichReal } from './helpers.mjs';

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

  test.each(['node', 'sh'])('"%s install.mjs" ignores a relative BUN_INSTALL, says it must be a full path, and writes nothing', (runner) => {
    const m = machine('relative-bun-only-' + runner);
    addBun(path.join(m.src, 'toolchain', 'bin', 'bun'));
    const before = snapshot(m.env.HOME);
    const r = run(runner, [path.join(m.src, 'install.mjs'), ...ARGS, '--harness', 'claude-code'], { ...m.env, BUN_INSTALL: 'toolchain' }, { cwd: m.src });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('GSKILLS_BUN_MISSING');
    expect(r.out).toContain('BUN_INSTALL must be a full path');
    expect(snapshot(m.env.HOME)).toEqual(before);
  });

  test('in a Windows shell, install.mjs takes C:/ and C:\\ as full paths but not C:toolchain', () => {
    const m = machine('windows-shell-bun');
    for (const [dir, starts] of [['C:/toolchain', true], ['C:\\toolchain', true], ['C:toolchain', false]]) {
      const at = path.join(m.root, dir, 'bin', 'bun');
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, '#!/bin/sh\necho started\n', { mode: 0o755 });
      const r = run('sh', [path.join(m.src, 'install.mjs')], { ...m.env, OSTYPE: 'msys', BUN_INSTALL: dir }, { cwd: m.root });
      expect(r.out.includes('started'), dir + '\n' + r.out).toBe(starts);
      if (!starts) expect(r.out).toContain('BUN_INSTALL must be a full path');
    }
  });

  test('an older Bun still installs, and the installer and doctor say to update it', () => {
    const m = machine('older-bun');
    fs.mkdirSync(path.dirname(m.homeBun), { recursive: true });
    fs.writeFileSync(m.homeBun, '#!/bin/sh\nif [ "$*" = --version ]; then echo 1.2.18; else exec ' + JSON.stringify(bun()) + ' "$@"; fi\n', { mode: 0o755 });
    const notice = 'Update Bun: gskills needs 1.2.19 or newer. Run `bun upgrade`.';
    const r = nodeInstall(m, [...ARGS, '--harness', 'claude-code']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(notice);
    expect(gskills(['doctor'], m.env).out).toContain(notice);
    expect(JSON.parse(gskills(['doctor', '--json'], m.env).stdout).doctor.runtime.bun.notice).toBe(notice);
    fs.writeFileSync(m.homeBun, fs.readFileSync(m.homeBun, 'utf8').replace('1.2.18', '1.2.19'));
    expect(gskills(['doctor'], m.env).out).not.toContain('Update Bun');
  });

  test('"./install.mjs" uses the Bun in a BUN_INSTALL that is a full path', () => {
    const m = machine('absolute-bun');
    const at = path.join(m.root, 'tool chain', 'bin', 'bun');
    addBun(at);
    const r = run('./install.mjs', [...ARGS, '--harness', 'claude-code'], { ...m.env, BUN_INSTALL: path.join(m.root, 'tool chain') }, { cwd: m.src });
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(m.settings, 'utf8')).toContain("'" + at + "'");
    expect(fs.existsSync(path.join(path.dirname(at), 'gskills'))).toBe(true);
  });
});

describe('a relative BUN_INSTALL, in a folder with its own toolchain/bin', () => {
  const setup = (name) => {
    const m = machine(name);
    m.bun = path.join(m.env.PATH.split(':')[0], 'bun');
    addBun(m.bun);
    m.env.BUN_INSTALL = 'toolchain';
    m.elsewhere = path.join(m.root, 'elsewhere');
    const theirs = path.join(m.elsewhere, 'toolchain', 'bin');
    fs.mkdirSync(theirs, { recursive: true });
    for (const n of ['bun', 'gbrain', 'gskills']) fs.writeFileSync(path.join(theirs, n), '#!/bin/sh\necho ' + n + ' >> "' + m.root + '/ran"\necho 9.9.9\n', { mode: 0o755 });
    const before = snapshot(theirs);
    m.hooks = () => Object.values(readJson(m.settings).hooks).flat().flatMap((g) => g.hooks).map((h) => h.command).filter((c) => c.includes('.gskills'));
    m.command = path.join(path.dirname(m.homeBun), 'gskills');
    m.untouched = () => {
      expect(fs.existsSync(path.join(m.root, 'ran'))).toBe(false);
      expect(snapshot(theirs)).toEqual(before);
      if (fs.existsSync(m.settings)) expect(fs.readFileSync(m.settings, 'utf8')).not.toContain('toolchain/bin');
    };
    return m;
  };
  const runHooks = (m) => {
    expect(m.hooks().length).toBeGreaterThan(0);
    for (const command of m.hooks()) {
      const r = run('/bin/sh', ['-c', command], m.env, { cwd: m.elsewhere, input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', cwd: m.elsewhere }) });
      expect(r.status, command + '\n' + r.out).toBe(0);
    }
  };

  test('install, status, doctor and hooks run nothing from it and leave its files alone', () => {
    const m = setup('relative-bun-commands');
    for (const cwd of [m.src, m.elsewhere]) {
      const r = run(path.join(m.src, 'install.mjs'), [...ARGS, '--harness', 'claude-code'], m.env, { cwd });
      expect(r.status, r.out).toBe(0);
      m.untouched();
    }
    for (const args of [['status'], ['doctor']]) {
      const r = run(m.command, args, m.env, { cwd: m.elsewhere });
      expect(r.status, r.out).toBe(0);
      m.untouched();
    }
    runHooks(m);
    m.untouched();
  });

  test('uninstall leaves its files and the command in ~/.bun/bin alone', () => {
    const m = setup('relative-bun-uninstall');
    let r = run(path.join(m.src, 'install.mjs'), [...ARGS, '--harness', 'claude-code'], m.env, { cwd: m.src });
    expect(r.status, r.out).toBe(0);
    r = run(m.bun, [path.join(m.env.HOME, '.gskills', 'app', 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes'], m.env, { cwd: m.elsewhere });
    expect(r.status, r.out).toBe(0);
    m.untouched();
    expect(r.out).toContain('Left ' + m.command + ' in place');
    expect(fs.existsSync(m.command)).toBe(true);
  });

  test.each(['program', 'launcher', 'edited command'])('install and uninstall keep the user\'s own gskills in ~/.bun/bin: %s', (kind) => {
    const m = setup('relative-bun-own-' + kind.split(' ')[0]);
    const cli = path.join(m.env.HOME, '.gskills', 'app', 'lib', 'install', 'cli.mjs');
    const install = [path.join(m.src, 'install.mjs'), ...ARGS, '--harness', 'claude-code'];
    fs.mkdirSync(path.dirname(m.command), { recursive: true });
    if (kind === 'edited command') expect(run(m.bun, install, m.env, { cwd: m.src }).status).toBe(0);
    const own = {
      program: () => '#!/bin/sh\necho mine\n',
      launcher: () => '#!/bin/sh\n# mine\nexec bun ' + cli + ' "$@"\n',
      'edited command': () => fs.readFileSync(m.command, 'utf8').replace('\n', '\n# mine\n'),
    }[kind]();
    fs.writeFileSync(m.command, own, { mode: 0o755 });
    for (const args of [install, [cli, 'uninstall', '--yes']]) {
      const r = run(m.bun, args, m.env, { cwd: m.elsewhere });
      expect(r.status, r.out).toBe(0);
      expect(fs.readFileSync(m.command, 'utf8')).toBe(own);
    }
  });

  test('install and uninstall keep a broken gskills link in ~/.bun/bin', () => {
    const m = setup('relative-bun-own-link');
    fs.mkdirSync(path.dirname(m.command), { recursive: true });
    fs.symlinkSync(path.join(m.root, 'not-mounted', 'gskills'), m.command);
    for (const args of [[path.join(m.src, 'install.mjs'), ...ARGS, '--harness', 'claude-code'], [path.join(m.env.HOME, '.gskills', 'app', 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes']]) {
      const r = run(m.bun, args, m.env, { cwd: m.elsewhere });
      expect(r.status, r.out).toBe(0);
      expect(fs.readlinkSync(m.command)).toBe(path.join(m.root, 'not-mounted', 'gskills'));
    }
  });

  test('the session-start hook of an install with GBrain does not run its gbrain', () => {
    const m = setup('relative-bun-gbrain-hook');
    const r = run(path.join(m.src, 'install.mjs'), [...ARGS, '--harness', 'claude-code'], m.env, { cwd: m.src });
    expect(r.status, r.out).toBe(0);
    const file = path.join(m.env.HOME, '.gskills', 'state.json');
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), standalone: false, standalone_explicit: false, install_profile: 'gbrain' }));
    runHooks(m);
    m.untouched();
  });

  test('gskills sync runs nothing from it, saves nothing from it and leaves its files alone', () => {
    const m = setup('relative-bun-sync');
    const edit = (dir) => {
      const skills = Object.fromEntries(fs.readdirSync(path.join(dir, 'skills')).map((name) => [name, { brain_mode: 'none' }]));
      fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills }));
      fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }));
    };
    const first = publish(m.root, 'v1.0.0', 'skills-v1', { edit });
    git(first.origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    let r = run(path.join(m.src, 'install.mjs'), [...ARGS, '--release', 'v1.0.0', '--origin', first.origin, '--expect-commit', first.commit, '--harness', 'claude-code'], m.env, { cwd: m.src });
    expect(r.status, r.out).toBe(0);
    const second = publish(m.root, 'v1.1.0', 'skills-v2', { edit });
    git(second.origin, 'tag', '-f', 'stable', 'v1.1.0^{}');
    const cli = path.join(m.env.HOME, '.gskills', 'app', 'lib', 'install', 'cli.mjs');
    r = run(m.bun, [cli, 'sync', '--yes'], m.env, { cwd: m.elsewhere });
    expect(r.status, r.out).toBe(0);
    expect(readJson(path.join(m.env.HOME, '.gskills', 'install-receipt.json')).source.commit).toBe(second.commit);
    m.untouched();
    runHooks(m);
    m.untouched();
  });

  test('the scheduled update does not store it', () => {
    const env = { ...makeEnv(testDir('relative-bun-schedule')), BUN_INSTALL: 'toolchain' };
    expect(buildSyncLauncherScript(gskillsPaths(env), env)).not.toContain('BUN_INSTALL');
    expect(buildSyncLauncherScript(gskillsPaths(env), { ...env, BUN_INSTALL: '/opt/bun' })).toContain('\nBUN_INSTALL=/opt/bun\n');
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
