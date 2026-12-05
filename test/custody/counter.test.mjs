import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { checkOpen, loadLimits, loadState, rebuild } from '../../tools/custody/counter.mjs';
import { append, readLog } from '../../tools/custody/log.mjs';
import { ACTOR, canaryJob, cli, describeAge, makeCustody, sealJobs } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};
const OPUS = 'anthropic/claude-opus-5-5';

test('the tools refuse to run without the limits file', () => {
  const { root, env } = makeCustody({ keys: false, limits: false });
  expect(code(() => loadLimits(root))).toBe('LIMITS_MISSING');
  expect(cli('counter', ['show'], env).error).toBe('LIMITS_MISSING');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'limits.json'), JSON.stringify({ version: 1, retire_after_decisions: 4, retire_after_sends: 0, max_queries_per_family: 4 }));
  expect(code(() => loadLimits(root))).toBe('LIMITS_BAD');
});

test('the example limits are the opening defaults: 4 decisions or 200 sends', () => {
  const { root } = makeCustody({ keys: false });
  expect(loadLimits(root)).toMatchObject({ retire_after_decisions: 4, retire_after_sends: 200 });
});

describeAge('with a sealed set', () => {
  function setup() {
    const c = makeCustody();
    const s = sealJobs(c.root, c.env, 'demo-skill', [canaryJob(1), canaryJob(2)], { [OPUS]: {} });
    return { ...c, ...s };
  }
  const open = (root, setId, cases, n, family = 'fam', model = OPUS) => {
    const ram = '/dev/shm/gskills-custody-r_' + Math.random().toString(16).slice(2);
    append(root, { kind: 'OPEN', purpose: 'run', request: 'req-' + Math.random().toString(16).slice(2, 10), set: setId, family, cases, ram, sends: { [model]: Object.fromEntries(cases.map((c) => [c, n])) } }, ACTOR);
  };

  test('counters are rebuilt from the log, per case and per provider', () => {
    const { root, setId, caseIds } = setup();
    open(root, setId, caseIds, 25);
    open(root, setId, caseIds, 5, 'fam', 'openai/gpt-6.2-sol');
    const { state } = loadState(root);
    expect(state.cases[caseIds[0]]).toEqual({ sends: { [OPUS]: 25, 'openai/gpt-6.2-sol': 5 }, total: 30, retired: null });
    expect(JSON.parse(fs.readFileSync(path.join(root, 'state', 'counters.json'), 'utf8')).cases[caseIds[0]].total).toBe(30);
  });

  test('a case at 200 sends is retired and a run that would open it gets CASE_RETIRED', () => {
    const { root, setId, caseIds } = setup();
    open(root, setId, caseIds, 200);
    const { state, limits } = loadState(root);
    expect(state.cases[caseIds[0]].retired).toBe('SEND_LIMIT');
    expect(code(() => checkOpen(state, limits, { set: setId, sends: {} }))).toBe('CASE_RETIRED');
  });

  test('a run whose planned sends would pass the limit is refused before it starts', () => {
    const { root, setId, caseIds } = setup();
    open(root, setId, caseIds, 190);
    const { state, limits } = loadState(root);
    expect(code(() => checkOpen(state, limits, { set: setId, sends: { [OPUS]: { [caseIds[0]]: 11 } } }))).toBe('SEND_LIMIT');
    expect(code(() => checkOpen(state, limits, { set: setId, sends: { [OPUS]: { [caseIds[0]]: 10 } } }))).toBe(null);
  });

  test('a set is spent after four decisions or one failed decision', () => {
    const a = setup();
    for (let i = 0; i < 4; i++) append(a.root, { kind: 'VERDICT', set: a.setId, request: 'req-' + i + 'aa', verdict: 'PASS' }, ACTOR);
    let { state, limits } = loadState(a.root);
    expect(state.sets[a.setId].state).toBe('spent');
    expect(code(() => checkOpen(state, limits, { set: a.setId }))).toBe('SET_SPENT');
    const b = setup();
    append(b.root, { kind: 'VERDICT', set: b.setId, request: 'req-fail', verdict: 'FAIL' }, ACTOR);
    ({ state, limits } = loadState(b.root));
    expect(state.cases[b.caseIds[0]].retired).toBe('SET_SPENT');
  });

  test('a send to a provider off the sealed allow-list retires the case', () => {
    const { root, setId, caseIds } = setup();
    open(root, setId, caseIds, 1, 'fam', 'particle/particle-1');
    const { state, limits } = loadState(root);
    expect(state.cases[caseIds[0]].retired).toBe('PROVIDER');
    expect(code(() => checkOpen(state, limits, { set: setId }))).toBe('CASE_RETIRED');
  });

  test('a family gets a fixed number of queries per set', () => {
    const { root, setId, caseIds } = setup();
    for (let i = 0; i < 4; i++) open(root, setId, caseIds, 1, 'fam-x');
    const { state, limits } = loadState(root);
    expect(code(() => checkOpen(state, limits, { set: setId, family: 'fam-x' }))).toBe('QUERY_CAP');
    expect(code(() => checkOpen(state, limits, { set: setId, family: 'fam-y' }))).toBe(null);
  });

  test('retire, spend and lose are logged commands that print counts only', () => {
    const { root, env, setId, caseIds } = setup();
    let r = cli('counter', ['retire', '--set', setId, '--cases', caseIds[0], '--reason', 'transcript'], env);
    expect(r.out).toEqual({ ok: true, sets: 1, live_sets: 1, unstaged: 0, cases: 2, retired: 1 });
    expect(rebuild(readLog(root), loadLimits(root)).cases[caseIds[0]].retired).toBe('TRANSCRIPT');
    expect(cli('counter', ['spend', '--set', setId, '--reason', 'key-leak'], env).error).toBe('KEY_LEAK_ALL_SETS');
    expect(readLog(root).some((l) => l.kind === 'SPENT')).toBe(false);
    r = cli('counter', ['spend-all', '--reason', 'key-leak'], env);
    expect(r.out.live_sets).toBe(0);
    expect(cli('counter', ['retire', '--set', setId, '--cases', 'c_ffffffffffffffff', '--reason', 'leak'], env).status).toBe(2);
    expect(cli('counter', ['spend', '--set', setId, '--reason', 'because'], env).status).toBe(2);
  });
});

test('clear takes only the operator reason', () => {
  const { env } = makeCustody({ keys: false });
  for (const reason of ['leak', 'transcript', 'provider', 'crash', 'key-lost', 'key-leak']) expect(cli('counter', ['clear', '--set', 's_none', '--reason', reason], env).error).toBe('USAGE');
  expect(cli('counter', ['clear', '--set', 's_none', '--reason', 'operator'], env).error).toBe('SET_NOT_HELD');
});

test('a set whose SEAL line has no STAGED line is refused, so it is spent instead of used', () => {
  const { root } = makeCustody({ keys: false });
  const limits = loadLimits(root);
  const lines = [{ kind: 'SEAL', set: 's_a', skill: 'demo-skill', cases: ['c_a'], sends: {} }];
  expect(code(() => checkOpen(rebuild(lines, limits), limits, { set: 's_a' }))).toBe('SET_NOT_STAGED');
  expect(code(() => checkOpen(rebuild([...lines, { kind: 'SPENT', set: 's_a', reason: 'operator' }], limits), limits, { set: 's_a' }))).toBe('SET_SPENT');
  expect(checkOpen(rebuild([...lines, { kind: 'STAGED', set: 's_a' }], limits), limits, { set: 's_a' })).toMatchObject({ staged: true });
});

test('a run that closes normally between refusals starts the count of refusals in a row again', () => {
  const { root } = makeCustody({ keys: false });
  const limits = loadLimits(root);
  const lines = [{ kind: 'SEAL', set: 's_a', skill: 'demo-skill', cases: ['c_a'], sends: {} }];
  let n = 0;
  const run = (refusal) => {
    const request = 'req-' + ++n;
    const ram = '/dev/shm/gskills-custody-' + request;
    lines.push({ kind: 'OPEN', purpose: 'run', request, set: 's_a', family: 'fam', cases: ['c_a'], ram, sends: { [OPUS]: { c_a: 6 } } });
    lines.push({ kind: 'CLOSE', purpose: 'run', request, set: 's_a', ram, gone: true, ...(refusal ? { refusal: 'BRIDGE_REFUSED' } : {}) });
    return rebuild(lines, limits).sets.s_a;
  };
  run(true);
  expect(run(true)).toMatchObject({ refusals: 2, held: false });
  expect(run(false)).toMatchObject({ refusals: 0, held: false, queries: { fam: 1 } });
  run(true);
  expect(run(true)).toMatchObject({ refusals: 2, held: false });
  expect(run(true)).toMatchObject({ refusals: 3, held: true });
  expect(rebuild(lines, limits).cases.c_a.total).toBe(6);
});

