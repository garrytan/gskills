import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALL_HARNESS_BINS, bun, configSnapshot, filteredPath, gskills, jsonError, makeEnv, makeSource, readJson, REPO, run, shimBin, snapshot, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(120_000);

const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const HARNESS_BINS = { 'claude-code': 'claude', codex: 'codex', hermes: 'hermes', grok: 'grok' };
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
    const stopped = run('node', ['--import', pathToFileURL(path.join(import.meta.dir, 'interrupt.mjs')).href, path.join(m.src, 'install.mjs'), ...ARGS, '--harness', 'claude-code,codex,hermes'], { ...m.env, GSKILLS_TEST_INTERRUPT_STEP: 'verify', GSKILLS_TEST_INTERRUPT_AT: 'start' });
    expect(stopped.status, stopped.out).toBeNull();
    fs.rmSync(m.homeBun);
    const journalFile = path.join(m.env.HOME, '.gskills', 'install-journal.json');
    if (by === 'an earlier version') {
      const { bun: _, ...journal } = readJson(journalFile);
      fs.writeFileSync(journalFile, JSON.stringify(journal));
    }
    fs.writeFileSync(path.join(m.env.HOME, 'notes.txt'), 'my notes\n');

    const still = nodeInstall(m, ['--resume', '--json']);
    expect(jsonError(still)?.code, still.out).toBe('GSKILLS_BUN_MISSING');

    const newBun = path.join(m.root, 'new-bun', 'bun');
    addBun(newBun);
    const env = { ...m.env, PATH: path.dirname(newBun) + ':' + m.env.PATH };
    const resumed = nodeInstall(m, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(readJson(journalFile).status).toBe('complete');
    for (const file of ['.claude/settings.json', '.codex/hooks.json', '.hermes/config.yaml', '.bun/bin/gskills']) {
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
});
