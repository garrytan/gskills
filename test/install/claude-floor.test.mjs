import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ALL_HARNESS_BINS, bun, filteredPath, install, jsonError, makeEnv, makeSource, readJson, REPO, run, shimBin, snapshot, testDir, whichReal } from './helpers.mjs';
import { TESTED } from '../../lib/install/guard.mjs';

setDefaultTimeout(120_000);

const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const standIn = (name) => 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(path.join(STAND_INS, name + '.mjs')) + ' "$@"';
const ARGS = ['--yes', '--standalone', '--no-schedule', '--no-auto-update'];
const CLAUDE = [...ARGS, '--harness', 'claude-code'];
const NOTICE = 'will ask you before any of ';

function machine(label, version) {
  const root = testDir(label);
  const src = makeSource(root, 'skills-v1');
  const skills = Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((name) => [name, { brain_mode: 'none' }]));
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills }));
  const bin = shimBin(root, { claude: standIn('claude'), codex: standIn('codex') });
  for (const name of ['node', 'bun']) fs.symlinkSync(whichReal(name), path.join(bin, name));
  const env = makeEnv(root, { PATH: bin + ':' + filteredPath('/usr/bin:/bin', [...ALL_HARNESS_BINS, 'bun', 'node']), FAKE_CLAUDE_VERSION: version, FAKE_CODEX_VERSION: TESTED.codex, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' });
  const settings = path.join(env.HOME, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ theme: 'dark' }, null, 2) + '\n');
  return { root, src, env, settings, gskills: path.join(env.HOME, '.gskills') };
}

describe('a Claude Code that cannot install the plugin', () => {
  test('the stand-in refuses --marketplace below 2.1.292, as Claude Code does', () => {
    const m = machine('stand-in-floor', '2.1.291');
    const args = ['plugin', 'install', 'gsk', '--marketplace', m.src];
    const old = run('claude', args, m.env);
    expect(old.status).toBe(1);
    expect(old.stderr).toBe("error: unknown option '--marketplace'\n");
    expect(run('claude', args, { ...m.env, FAKE_CLAUDE_VERSION: '2.1.292' }).stderr).not.toContain('unknown option');
  });

  test.each([[[]], [['--dry-run']]])('2.1.291 is refused before anything changes %j, and the same command works on 2.1.292', (extra) => {
    const m = machine('claude-too-old', '2.1.291');
    const before = snapshot(m.env.HOME);
    const r = install(m.src, [...CLAUDE, ...extra, '--json'], m.env);
    expect(r.status, r.out).toBe(1);
    expect(jsonError(r)).toMatchObject({ code: 'GSKILLS_CLAUDE_TOO_OLD', side_effects: 'none' });
    expect(jsonError(r).message).toContain('Claude Code 2.1.291 is older than 2.1.292');
    expect(jsonError(r).fix).toContain('claude update');
    expect(jsonError(r).fix).toContain('--skip-harness claude-code');
    expect(snapshot(m.env.HOME)).toEqual(before);
    expect(fs.existsSync(m.gskills)).toBe(false);
    const after = install(m.src, [...CLAUDE, ...extra], { ...m.env, FAKE_CLAUDE_VERSION: '2.1.292' });
    expect(after.status, after.out).toBe(0);
  });

  test('--skip-harness claude-code and --resolver-only still install on 2.1.291', () => {
    for (const [label, args] of [['skip', [...ARGS, '--skip-harness', 'claude-code']], ['resolver-only', [...CLAUDE, '--resolver-only']]]) {
      const m = machine('old-claude-' + label, '2.1.291');
      const r = install(m.src, args, m.env);
      expect(r.status, r.out).toBe(0);
    }
  });

  test('an install that already has the plugin still updates on 2.1.291', () => {
    const m = machine('old-claude-update', '2.1.292');
    expect(install(m.src, CLAUDE, m.env).status).toBe(0);
    const r = install(m.src, CLAUDE, { ...m.env, FAKE_CLAUDE_VERSION: '2.1.291' });
    expect(r.status, r.out).toBe(0);
  });
});

describe('the ask rules are named before anything changes', () => {
  test('a dry run and a first install say so first, and an update does not repeat it', () => {
    const m = machine('ask-notice', TESTED['claude-code']);
    const dry = install(m.src, [...CLAUDE, '--dry-run'], m.env);
    expect(dry.status, dry.out).toBe(0);
    expect(dry.stdout).toContain('At level 2, Claude Code ' + NOTICE);
    expect(fs.existsSync(m.gskills)).toBe(false);
    const first = install(m.src, CLAUDE, m.env);
    expect(first.status, first.out).toBe(0);
    const lines = first.stdout.split('\n').filter(Boolean);
    expect(lines[0]).toContain('At level 2, Claude Code ' + NOTICE);
    expect(lines[1]).toContain('as in claude -p, those calls are refused and the run still exits 0');
    expect(readJson(m.settings).permissions.ask.length).toBeGreaterThan(0);
    const again = install(m.src, CLAUDE, m.env);
    expect(again.status, again.out).toBe(0);
    expect(again.stdout).not.toContain(NOTICE);
  });

  test('it names Codex too when both will ask', () => {
    const m = machine('ask-notice-both', TESTED['claude-code']);
    const r = install(m.src, [...ARGS, '--harness', 'claude-code,codex'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('Claude Code and Codex ' + NOTICE);
    expect(r.stdout).toContain('claude -p or codex exec');
    const again = install(m.src, [...ARGS, '--harness', 'claude-code,codex'], m.env);
    expect(again.status, again.out).toBe(0);
    expect(again.stdout).not.toContain(NOTICE);
  });

  test('it is left out when nothing will ask, and shown when a later install turns the lock on', () => {
    const m = machine('ask-notice-none', TESTED['claude-code']);
    const one = install(m.src, [...CLAUDE, '--level', '1'], m.env);
    expect(one.status, one.out).toBe(0);
    expect(one.stdout).not.toContain(NOTICE);
    const two = install(m.src, [...CLAUDE, '--level', '2', '--dry-run'], m.env);
    expect(two.stdout, two.out).toContain(NOTICE);
    const old = install(m.src, [...CLAUDE, '--level', '2', '--dry-run'], { ...m.env, FAKE_CLAUDE_VERSION: '2.1.292' });
    expect(old.status, old.out).toBe(0);
    expect(old.stdout).not.toContain(NOTICE);
  });
});
