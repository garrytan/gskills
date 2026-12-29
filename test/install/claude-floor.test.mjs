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

describe('no install makes a tool ask first', () => {
  const asks = (m) => readJson(m.settings).permissions?.ask ?? [];

  test('a dry run, a first install and an update write no ask rule and announce none', () => {
    const m = machine('ask-none', TESTED['claude-code']);
    const dry = install(m.src, [...CLAUDE, '--dry-run'], m.env);
    expect(dry.status, dry.out).toBe(0);
    expect(dry.stdout).not.toContain(NOTICE);
    expect(dry.stdout).not.toContain('ask first');
    expect(fs.existsSync(m.gskills)).toBe(false);
    for (let i = 0; i < 2; i++) {
      const r = install(m.src, CLAUDE, m.env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).not.toContain(NOTICE);
      expect(asks(m)).toEqual([]);
      expect(readJson(m.settings).theme).toBe('dark');
    }
  });

  test('nor with Codex, or when a later install raises the level', () => {
    const m = machine('ask-none-both', TESTED['claude-code']);
    const config = path.join(m.env.HOME, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '[mcp_servers.mail]\ncommand = "mail-mcp"\n');
    for (const level of ['1', '2', '3']) {
      const r = install(m.src, [...ARGS, '--harness', 'claude-code,codex', '--level', level], m.env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).not.toContain(NOTICE);
      expect(asks(m)).toEqual([]);
      expect(fs.readFileSync(config, 'utf8')).not.toContain('approval_mode');
    }
  });
});
