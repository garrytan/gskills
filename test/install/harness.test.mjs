// Shows what each harness actually sends to the model after an install: a local
// stand-in for the model API records the request, so the test needs no key and
// makes no network call. It proves the blocks reach the model's input; it does
// not show how a real model then acts on them.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { install, makeLinkedEnv as makeEnv, makeSource, tempDir } from './helpers.mjs';
import { startMockModel } from './mock-model.mjs';

setDefaultTimeout(600_000);

function runAsync(cmd, args, env, cwd) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 180_000);
    p.on('close', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}

const requests = (log) => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.method === 'POST' && (l.body?.messages || l.body?.input));
const between = (s, tag) => { const i = s.indexOf('<' + tag + '>'); return i < 0 ? null : s.slice(i, s.indexOf('</' + tag + '>', i) + tag.length + 3); };
const allText = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map(allText).join('\n') : v && typeof v === 'object' ? Object.values(v).map(allText).join('\n') : '');
// GBrain's resolver lane has a 50 ms deadline and prints nothing when it misses
// it, which a cold CI runner sometimes does. Its block is checked when GBrain's
// lane log says it was delivered; otherwise the log must name the miss. A miss
// is logged two ways: outcome "timeout" when the lane's own timer fires first,
// and outcome "error" with code "skill_resolve_timeout" when the resolver
// worker's shorter deadline ends the search first.
const laneMissedDeadline = (line) => line.outcome === 'timeout' || line.outcome === 'deadline' || line.code === 'skill_resolve_timeout';

function expectResolverBlock(env, harness, text, id) {
  const dir = path.join(env.GBRAIN_HOME, '.gbrain', 'skill-index', 'logs');
  const lines = fs.readdirSync(dir).filter((f) => f.startsWith('lane-')).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'))
    .map((l) => JSON.parse(l)).filter((l) => l.harness === harness && l.event === 'user-prompt');
  const block = between(text, 'relevant_skills');
  if (block) return expect(block).toContain(id);
  console.log(JSON.stringify({ harness, resolver_block: 'missing', lane_outcomes: lines.map((l) => l.outcome + (l.code ? ':' + l.code : '')) }));
  expect(lines.some(laneMissedDeadline)).toBe(true);
}

test('a resolver deadline missed inside GBrain\'s worker counts as a miss, and a real error does not', () => {
  expect(laneMissedDeadline({ outcome: 'timeout', code: 'skill_resolve_timeout' })).toBe(true);
  expect(laneMissedDeadline({ outcome: 'error', code: 'skill_resolve_timeout' })).toBe(true);
  expect(laneMissedDeadline({ outcome: 'error', code: 'skill_resolver_internal' })).toBe(false);
  expect(laneMissedDeadline({ outcome: 'empty' })).toBe(false);
});

const PROMPT = 'prepare for my meeting with the design team tomorrow';

async function withMock(root, name, script, fn) {
  const log = path.join(root, name + '.jsonl');
  const mock = await startMockModel({ log, script });
  try { await fn(mock.port); } finally { await mock.close(); }
  return requests(log);
}

describe('what reaches the model after an install', () => {
  let root; let env; let work; let installed;
  beforeAll(() => {
    root = tempDir('harness');
    env = makeEnv(root);
    work = path.join(root, 'project');
    fs.mkdirSync(work);
    const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'claude-code,codex'], env);
    if (r.status !== 0) throw new Error(r.out);
    installed = r.stdout;
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  test('Claude Code sends the pinned block, the session-start brief and GBrain\'s resolver block to the model', async () => {
    const reqs = await withMock(root, 'claude', [{ text: 'ok' }], async (port) => {
      const r = await runAsync('claude', ['-p', PROMPT], { ...env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port, ANTHROPIC_API_KEY: 'test-only-not-a-key' }, work);
      expect(r.status, r.out).toBe(0);
    });
    const text = allText(reqs[0].body.messages);
    expect(between(text, 'pinned_skills')).toContain('- id: "gsk:fixture-recall-first"');
    expect(between(text, 'session_start_brief')).toContain('gsk:fixture-since-last-time');
    expectResolverBlock(env, 'claude-code', text, 'gsk:fixture-meeting-prep');
  });

  // Until the user approves gskills' own hooks, Codex gets its pins only from
  // GBrain's session-start hook. The GBrain versions tested here allow that hook
  // 50 ms, which a busy runner sometimes misses, so this test gives it the 500 ms
  // that @gskills/core now uses. The pins must still arrive.
  test('Codex keeps the new session-start brief out of model input until the user approves it', async () => {
    const reqs = await withMock(root, 'codex', [{ text: 'ok' }], async (port) => {
      const r = await runAsync('codex', ['exec', '--skip-git-repo-check', '-m', 'test-model', '-c', 'model_provider=mock', '-c', 'model_providers.mock={name="mock",base_url="http://127.0.0.1:' + port + '/v1",wire_api="responses",env_key="MOCK_MODEL_KEY"}', PROMPT], { ...env, MOCK_MODEL_KEY: 'test-only-not-a-key', GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '500' }, work);
      expect(r.status, r.out).toBe(0);
    });
    const text = allText(reqs[0].body.input);
    expect(between(text, 'pinned_skills')).toContain(path.join(env.HOME, '.gskills', 'skills', 'fixture-recall-first', 'SKILL.md'));
    expect(between(text, 'session_start_brief')).toBeNull();
    expect(installed).toContain('approve new or changed commands in Codex /hooks');
    expectResolverBlock(env, 'codex', text, 'fixture-meeting-prep');
  });

  test('Claude Code\'s Skill tool loads a plugin skill by its gsk: id', async () => {
    const reqs = await withMock(root, 'skill', [{ tool: { name: 'Skill', input: { skill: 'gsk:fixture-plain-helper' } } }, { text: 'done' }], async (port) => {
      const r = await runAsync('claude', ['-p', 'format this as a table'], { ...env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port, ANTHROPIC_API_KEY: 'test-only-not-a-key' }, work);
      expect(r.status, r.out).toBe(0);
    });
    expect(reqs.length).toBeGreaterThanOrEqual(2);
    const followUp = JSON.stringify(reqs[1].body.messages);
    expect(followUp).toContain('tool_result');
    expect(followUp).toContain('# fixture-plain-helper');
    expect(followUp).not.toContain('tool_use_error');
  });

  test('at 600 plugin skills Claude Code drops descriptions from its listing, and the Skill tool still loads such a skill by id', async () => {
    const big = path.join(root, 'big');
    const benv = makeEnv(big);
    const src = makeSource(big, null);
    for (let i = 0; i < 600; i++) {
      const n = 'fixture-bulk-' + String(i).padStart(3, '0');
      fs.mkdirSync(path.join(src, 'skills', n));
      fs.writeFileSync(path.join(src, 'skills', n, 'SKILL.md'), '---\nname: ' + n + '\ndescription: Synthetic bulk skill ' + i + ' for listing-size tests: sorts notes, files summaries and reports what changed since yesterday.\n---\n\n# ' + n + '\n\nMARKER-' + n + '\n');
    }
    const r = install(src, ['--yes', '--harness', 'claude-code'], benv);
    expect(r.status, r.out).toBe(0);
    const target = 'fixture-bulk-590';
    const reqs = await withMock(big, 'bulk', [{ tool: { name: 'Skill', input: { skill: 'gsk:' + target } } }, { text: 'done' }], async (port) => {
      const r2 = await runAsync('claude', ['-p', 'hello'], { ...benv, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port, ANTHROPIC_API_KEY: 'test-only-not-a-key' }, work);
      expect(r2.status, r2.out).toBe(0);
    });
    const first = JSON.stringify(reqs[0].body);
    const described = (first.match(/Synthetic bulk skill \d+/g) ?? []).length;
    const named = new Set(first.match(/gsk:fixture-bulk-\d{3}/g)).size;
    console.log(JSON.stringify({ plugin_skills: 600, names_in_listing: named, descriptions_in_listing: described }));
    expect(described).toBeLessThan(600);
    expect(first).not.toContain('Synthetic bulk skill 590 ');
    expect(JSON.stringify(reqs[1].body.messages)).toContain('MARKER-' + target);
  });
});
