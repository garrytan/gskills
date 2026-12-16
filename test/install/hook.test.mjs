import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PIN_BLOCK_TOKEN_CAP, estimateTokens, renderPinned, renderSessionStart } from '../../hooks/render.mjs';
import { REPO, tempDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const levels = JSON.parse(fs.readFileSync(path.join(REPO, 'levels.json'), 'utf8'));
const HOOK = path.join(REPO, 'hooks', 'gskills-hook.mjs');

describe('gskills hook', () => {
  let root; let state;
  beforeAll(() => {
    root = tempDir('hook');
    for (const n of ['fixture-a', 'fixture-b']) {
      fs.mkdirSync(path.join(root, 'skills', n), { recursive: true });
      fs.writeFileSync(path.join(root, 'skills', n, 'SKILL.md'), '---\nname: ' + n + '\n---\n');
    }
    state = {
      level: 2,
      skills_dir: path.join(root, 'skills'),
      harnesses: { 'claude-code': {}, codex: {} },
      pins: {
        'claude-code': [{ name: 'fixture-a', id: 'gsk:fixture-a', line: 'Line A' }, { name: 'fixture-gone', id: 'gsk:fixture-gone' }],
        codex: [{ name: 'fixture-a', id: 'fixture-a', path: path.join(root, 'skills', 'fixture-a', 'SKILL.md') }],
      },
      session_start: { 'claude-code': [{ name: 'fixture-b', id: 'gsk:fixture-b' }], codex: [] },
    };
    fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const hook = (args, input, env = {}) => spawnSync(process.execPath, [HOOK, ...args], { input: input === undefined ? '' : JSON.stringify(input), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, GSKILLS_HOME: root, ...env } });

  test('renders only skills whose SKILL.md exists, in GBrain\'s pinned block shape', () => {
    const block = renderPinned(state, 'claude-code', levels);
    expect(block.split('\n')[0]).toBe('<pinned_skills>');
    expect(block).toContain('- id: "gsk:fixture-a" when: "Line A"');
    expect(block).not.toContain('fixture-gone');
    expect(block).toContain('Skill tool');
    expect(renderPinned(state, 'codex', levels)).toContain('open the SKILL.md at its path');
  });

  test('from level 2 the ask-first rule shows even when no pinned skill is installed', () => {
    const none = { ...state, pins: { 'claude-code': [{ name: 'fixture-gone', id: 'gsk:fixture-gone' }] } };
    expect(renderPinned(none, 'claude-code', levels)).toBe('<pinned_skills>\ngskills level 2: ' + levels.rule + '\n</pinned_skills>');
    expect(renderPinned({ ...none, level: 3, pins: {} }, 'codex', levels)).toContain(levels.rule);
    expect(renderPinned({ ...none, level: 1 }, 'claude-code', levels)).toBe('');
    const long = { ...state, pins: { 'claude-code': [{ name: 'fixture-a', id: 'gsk:fixture-a', line: 'x'.repeat(PIN_BLOCK_TOKEN_CAP * 4) }] } };
    expect(renderPinned(long, 'claude-code', levels)).toBe('<pinned_skills>\ngskills level 2: ' + levels.rule + '\n</pinned_skills>');
  });

  test('level 0 renders nothing', () => {
    expect(renderPinned({ ...state, level: 0 }, 'claude-code', levels)).toBe('');
    expect(renderSessionStart({ ...state, level: 0 }, 'claude-code', levels)).toBe('');
  });

  test('the pinned block stays under the token cap by dropping whole lines', () => {
    const many = Array.from({ length: 64 }, (_, i) => ({ name: 'fixture-a', id: 'gsk:fixture-a-' + i, line: 'x'.repeat(100) }));
    const block = renderPinned({ ...state, pins: { 'claude-code': many } }, 'claude-code', levels);
    expect(estimateTokens(block)).toBeLessThanOrEqual(PIN_BLOCK_TOKEN_CAP);
    expect(block.endsWith('</pinned_skills>')).toBe(true);
  });

  test('prints hookSpecificOutput for each event and nothing on resume', () => {
    const up = hook(['user-prompt', '--harness', 'claude-code'], { prompt: 'hi' });
    expect(up.status).toBe(0);
    expect(JSON.parse(up.stdout).hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    const ss = hook(['session-start', '--harness', 'claude-code'], { source: 'startup' });
    expect(JSON.parse(ss.stdout).hookSpecificOutput).toEqual({ hookEventName: 'SessionStart', additionalContext: renderSessionStart(state, 'claude-code', levels) });
    expect(hook(['session-start', '--harness', 'claude-code'], { source: 'resume' }).stdout).toBe('');
    expect(hook(['session-start', '--harness', 'codex'], { source: 'startup' }).stdout).toBe('');
  });

  test('fails open: bad input, bad arguments or no install print nothing and exit 0', () => {
    for (const r of [
      hook(['user-prompt', '--harness', 'claude-code'], undefined),
      spawnSync(process.execPath, [HOOK, 'user-prompt', '--harness', 'claude-code'], { input: '{not json', encoding: 'utf8', env: { PATH: process.env.PATH, GSKILLS_HOME: root } }),
      hook(['nonsense'], {}),
      hook(['user-prompt', '--harness', 'claude-code'], {}, { GSKILLS_HOME: path.join(root, 'missing') }),
    ]) {
      expect(r.status).toBe(0);
    }
    expect(hook(['user-prompt', '--harness', 'claude-code'], {}, { GSKILLS_HOME: path.join(root, 'missing') }).stdout).toBe('');
  });

  test('exits 0 with no output when invoked by Grok Build via inherited Claude hooks (GROK_HOOK_EVENT set) and handles non-object Grok stdin safely', () => {
    const dir = path.join(root, 'grok-inherited');
    fs.mkdirSync(path.join(dir, 'skills', 's1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 's1', 'SKILL.md'), '---\nname: s1\ndescription: test\n---\n');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      level: 2,
      harnesses: { 'claude-code': { version: '2.1.0' } },
      pins: { 'claude-code': [{ name: 's1', id: 'gsk:s1', line: 'use s1' }] },
      session_start: { 'claude-code': [] },
    }));
    const envBase = { GSKILLS_HOME: dir };
    const normal = hook(['user-prompt', '--harness', 'claude-code'], { prompt: 'hi' }, envBase);
    expect(normal.status).toBe(0);
    expect(normal.stdout).toContain('<pinned_skills>');

    const grokEvent = hook(['user-prompt', '--harness', 'claude-code'], { event: 'UserPromptSubmit', workspace_root: dir }, { ...envBase, GROK_HOOK_EVENT: 'UserPromptSubmit', GROK_SESSION_ID: 'sess-1' });
    expect(grokEvent.status).toBe(0);
    expect(grokEvent.stdout).toBe('');

    const grokSession = hook(['session-start', '--harness', 'claude-code'], [1, 2, 3], { ...envBase, GROK_HOOK_EVENT: 'SessionStart' });
    expect(grokSession.status).toBe(0);
    expect(grokSession.stdout).toBe('');
    expect(fs.existsSync(path.join(dir, 'notified.json'))).toBe(false);
  });
});
