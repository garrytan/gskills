// cost-audit on made-up OpenClaw and Claude Code logs, in the shape the programs write them.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { REPO, run, tempDir } from '../../install/helpers.mjs';
import { loadPrices, modelKey, priceCall } from '../../../skills/cost-audit/scripts/pricing.mjs';

const SCRIPT = path.join(REPO, 'skills/cost-audit/scripts/cost-audit.mjs');
const root = tempDir('cost-audit');
const HOUR = 3_600_000;
let home;
let n = 0;
beforeEach(() => { n += 1; home = path.join(root, `case-${n}`); fs.mkdirSync(home, { recursive: true }); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const audit = (...args) => run(process.execPath, [SCRIPT, ...args], { PATH: process.env.PATH, HOME: home });
const json = (...args) => { const r = audit('--json', ...args); expect(r.stderr).toBe(''); return JSON.parse(r.stdout); };
const uuid = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const iso = (t) => new Date(t).toISOString();

// ---- OpenClaw ----

function openclaw({ jobs, runs, sessions = [], keepOpen = false }) {
  const dir = path.join(home, '.openclaw');
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'agents/main/agent'), { recursive: true });
  const state = new DatabaseSync(path.join(dir, 'state/openclaw.sqlite'));
  state.exec(`pragma journal_mode=wal;
    create table cron_jobs (job_id text primary key, name text not null, job_json text not null);
    create table task_runs (task_id text primary key, runtime text, source_id text, child_session_key text, agent_id text, run_id text, status text, created_at integer, started_at integer, ended_at integer, detail_json text)`);
  for (const j of jobs) state.prepare('insert into cron_jobs values (?,?,?)').run(j.id, j.name, JSON.stringify({ payload: { kind: j.kind ?? 'agentTurn' }, sessionTarget: j.session ?? 'isolated', delivery: { mode: j.delivery ?? 'announce' } }));
  for (const [i, r] of runs.entries()) {
    const detail = { status: 'ok', sessionId: r.session, delivered: true, deliveryStatus: 'delivered', summary: 'made-up answer', ...r.detail };
    state.prepare('insert into task_runs values (?,?,?,?,?,?,?,?,?,?,?)').run(`task-${i}`, r.runtime ?? 'cron', r.job, r.key ?? `agent:main:cron:${r.job}:run:${r.session}`, 'main', `run-${i}`, r.status ?? (detail.status === 'ok' ? 'succeeded' : 'failed'), r.at, r.at, r.at + 60_000, JSON.stringify(detail));
  }
  const agent = new DatabaseSync(path.join(dir, 'agents/main/agent/openclaw-agent.sqlite'));
  agent.exec(`pragma journal_mode=wal;
    create table session_windows (session_id text primary key, session_key text, previous_session_id text, reason text, created_at integer, spawned_by text, parent_session_key text);
    create table transcript_events (session_id text, seq integer, event_json text, event_zstd blob, message_role text);
    create table session_usage_sources (source_id integer primary key, session_id text, family_key text);
    create table session_usage_tools (source_id integer, quarter_time integer, tool text, calls integer);
    create table session_transcript_archives (session_id text, session_key text, encoding text, archive_blob blob, created_at integer);
    create table session_usage_models (source_id integer, quarter_time integer, model text, calls integer, input real, output real, cache_read real, cache_write real, total_cost real, missing_cost_entries integer)`);
  for (const [i, s] of sessions.entries()) {
    if (!s.cleared) agent.prepare('insert into session_windows values (?,?,?,?,?,?,?)').run(s.id, s.key, null, 'initial', s.at, s.parent ?? null, s.parent ?? null);
    if (s.cleared === 'archived') agent.prepare('insert into session_transcript_archives values (?,?,?,?,?)').run(s.id, s.key, 'zstd', zlib.zstdCompressSync(Buffer.from(`{"type":"session"}\n${s.events.map((message, seq) => JSON.stringify({ type: 'message', id: `${s.id}-${seq}`, timestamp: iso(s.at + 1000 + seq), message })).join('\n')}\n`)), s.at + HOUR);
    (s.cleared ? [] : s.events ?? []).forEach((message, seq) => {
      const text = JSON.stringify({ type: 'message', id: `${s.id}-${seq}`, timestamp: iso(message.at ?? s.at + 1000 + seq), message });
      agent.prepare('insert into transcript_events values (?,?,?,?,?)').run(s.id, seq, s.gone || s.zstd ? null : text, s.zstd ? zlib.zstdCompressSync(Buffer.from(text)) : null, message.role);
    });
    if (s.total) {
      agent.prepare('insert into session_usage_sources values (?,?,?)').run(i, s.id, s.key);
      for (const [tool, calls] of Object.entries(s.total.tools ?? {})) agent.prepare('insert into session_usage_tools values (?,?,?,?)').run(i, 0, tool, calls);
      agent.prepare('insert into session_usage_models values (?,?,?,?,?,?,?,?,?,?)').run(i, 0, 'example/model', s.total.calls, 10, 10, 0, 0, s.total.cost, 0);
    }
  }
  if (keepOpen) return { dir, close() { state.close(); agent.close(); } };
  state.close();
  agent.close();
  return { dir };
}

const user = (content = 'made-up request', extra = {}) => ({ role: 'user', content, ...extra });
const billed = (id, cost, { stop = 'stop', text = 'made-up answer', ...extra } = {}) => ({ role: 'assistant', responseId: id, provider: 'openrouter', model: 'example/model', stopReason: stop, content: [{ type: 'text', text }],
  usage: { input: 100, output: 10, totalTokens: 110, cost: { total: cost, totalOrigin: 'provider-billed', input: cost * 0.8, output: cost * 0.2 } }, ...extra });
const tokensOnly = (id, model) => ({ ...billed(id, 0), model, usage: { input: 1_000_000, output: 100_000, totalTokens: 1_100_000, cost: { total: 0 } } });
const own = (job, i, events, extra = {}) => ({ id: uuid(i), key: `agent:main:cron:${job}`, at: Date.now() - HOUR, events, ...extra });
const at = () => Date.now() - HOUR;

describe('OpenClaw', () => {
  const J = uuid(900);
  const one = (events, { detail, ...extra } = {}) => openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [{ job: J, session: uuid(1), at: at(), detail }], sessions: [own(J, 1, events, extra)] });

  test('failed and quiet runs are in the total, and the rate is the total divided by delivered runs', () => {
    openclaw({
      jobs: [{ id: J, name: 'digest' }],
      runs: [
        { job: J, session: uuid(1), at: at() },
        { job: J, session: uuid(2), at: at(), detail: { delivered: false, deliveryStatus: 'not-delivered', deliverySuppressionReason: 'empty' } },
        { job: J, session: uuid(3), at: at(), detail: { status: 'error', delivered: false, error: 'job execution timed out (last phase: tool-execution-started)' } },
      ],
      sessions: [own(J, 1, [user(), billed('a', 0.02)]), own(J, 2, [user(), billed('b', 0.05, { text: 'NO_REPLY' })]), own(J, 3, [user(), billed('c', 0.03, { stop: 'toolUse' })])],
    });
    const [job] = json().jobs;
    expect(job).toMatchObject({ job: 'digest', runs: 3, failed: 1, quiet: 1, basis: ['reported'], missing: null, useful: 1, useful_sign_chosen_by_person: false });
    expect(job.cost_usd).toBeCloseTo(0.10, 10);
    expect(job.cost_per_useful_usd).toBeCloseTo(0.10, 10);
    expect(job.largest_cause).toContain('nothing to say, 50%');
    expect(job.suggestion).toContain('every error and every recovery');
    expect(json().headline).toBe('digest: 1 of 3 runs had nothing to say and cost $0.050, 50% of the $0.100 all jobs cost together.');
  });

  test('no message text is printed, only a stand-in is claimed, and compressed conversations are read', () => {
    one([user('secret question'), billed('a', 0.02, { text: 'secret answer' })], { zstd: true, detail: { summary: 'secret answer' } });
    for (const args of [[], ['--runs'], ['--json'], ['--useful', 'digest=text:secret']]) expect(audit(...args).stdout).not.toContain('secret answer');
    const { stdout } = audit();
    expect(stdout).toContain('| digest, OpenClaw | 1 | $0.020 (reported) | $0.020 (1 delivered) |');
    expect(stdout).toContain('only a stand-in: message delivered. Nobody checked whether it helped.');
  });

  test('a call that is in two logs counts once', () => {
    openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [1, 2].map((i) => ({ job: J, session: uuid(i), at: at() })), sessions: [1, 2].map((i) => own(J, i, [user(), billed('same', 0.02)])) });
    expect(json().jobs[0].cost_usd).toBeCloseTo(0.02, 10);
  });

  test('several runs in one conversation get only their own calls', () => {
    const early = Date.now() - 5 * HOUR;
    const late = Date.now() - 2 * HOUR;
    openclaw({
      jobs: [{ id: J, name: 'room', session: 'session:room' }], runs: [early, late].map((t) => ({ job: J, session: uuid(1), key: 'agent:main:room', at: t })),
      sessions: [{ id: uuid(1), key: 'agent:main:room', at: early, events: [user('x', { at: early + 1 }), billed('a', 0.01, { at: early + 2 }), user('a person', { at: early + HOUR }), billed('mine', 5, { at: early + HOUR + 1 }), user('x', { at: late + 1 }), billed('b', 0.03, { at: late + 2 })] }],
    });
    const [job] = json().jobs;
    expect(job.run_list.map((r) => r.cost_usd)).toEqual([0.01, 0.03]);
    expect(job.suggestion).toContain('share one conversation');
  });

  test('helpers belong to the run that started them, also after their conversation is gone', () => {
    const helper = (extra) => ({ id: uuid(5), key: 'agent:main:subagent:x', parent: `agent:main:cron:${J}:run:${uuid(1)}`, at: at() + 5, events: [user(), billed('h', 0.09)], ...extra });
    const make = (extra) => openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [{ job: J, session: uuid(1), at: at() }], sessions: [own(J, 1, [user(), billed('a', 0.01)]), helper(extra)] });
    make();
    expect(json().jobs[0]).toMatchObject({ runs: 1, largest_cause: 'helpers it starts, 90%' });
    expect(json().jobs[0].cost_usd).toBeCloseTo(0.10, 10);
    home = path.join(home, 'kept'); make({ gone: true, total: { calls: 1, cost: 0.09 } });
    expect(json().jobs[0].cost_usd).toBeCloseTo(0.10, 10);
    home = path.join(home, 'lost'); make({ gone: true });
    expect(json().jobs[0]).toMatchObject({ cost_usd: null, cost_per_useful_usd: null, missing: ['the conversation of a helper is gone, and no total was kept'] });
  });

  test('a helper OpenClaw has cleared still counts: from its archive, from its total, or as missing', () => {
    const key = 'agent:main:subagent:x';
    const spawn = { role: 'custom', details: { toolName: 'sessions_spawn', result: { content: [{ type: 'text', text: JSON.stringify({ status: 'accepted', childSessionKey: key }) }] } } };
    const make = (name, helper, main = {}) => {
      home = path.join(root, `cleared-${name}`);
      openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [{ job: J, session: uuid(1), at: at() }], sessions: [own(J, 1, [user(), billed('a', 0.01, { stop: 'toolUse' }), spawn, billed('b', 0.01)], main), ...(helper ? [{ id: uuid(5), key, at: at() + 5, events: [user(), billed('h', 0.08)], ...helper }] : [])] });
      return json().jobs[0];
    };
    expect(make('archived', { cleared: 'archived', total: { calls: 1, cost: 0.08 } })).toMatchObject({ basis: ['reported'], missing: null, largest_cause: 'helpers it starts, 80%' });
    expect(json().jobs[0].cost_usd).toBeCloseTo(0.10, 10);
    expect(make('total', { cleared: 'total', total: { calls: 1, cost: 0.08 } }).cost_usd).toBeCloseTo(0.10, 10);
    expect(make('lost', null)).toMatchObject({ cost_usd: null, cost_per_useful_usd: null, missing: ['the conversation of a helper is gone, and no total was kept'] });
    expect(make('main', null, { gone: true, total: { calls: 2, cost: 0.02, tools: { exec: 3, sessions_spawn: 1 } } })).toMatchObject({ cost_usd: null, cost_known_usd: 0.02, missing: ['its conversation is gone, so helpers it may have started are not counted'] });
    expect(make('no-window', null, { cleared: 'total', total: { calls: 2, cost: 0.02, tools: { exec: 3 } } })).toMatchObject({ cost_usd: 0.02, missing: null });
  });

  test('when the conversation is gone, the total OpenClaw kept is used and named as such', () => {
    one([user(), billed('a', 0.02), billed('b', 0.03)], { gone: true, total: { calls: 2, cost: 0.05 } });
    expect(json().jobs[0]).toMatchObject({ cost_usd: 0.05, basis: ['program'], missing: null });
  });

  test('a run stopped in the middle of an answer gets no rate, never $0', () => {
    one([user(), billed('a', 0.02, { stop: 'toolUse' }), { role: 'toolResult', toolName: 'exec' }], { detail: { status: 'error', delivered: false, error: 'job execution timed out (last phase: model-call-started)' } });
    const [job] = json().jobs;
    expect(job).toMatchObject({ cost_usd: null, cost_known_usd: 0.02, cost_per_useful_usd: null });
    expect(audit().stdout).toContain('at least $0.020, 1 of 1 run not known | no rate, cost not known');
    home = path.join(home, 'first'); one([user()], { detail: { status: 'error', delivered: false, error: 'job execution timed out (last phase: model-call-started)' } });
    expect(audit().stdout).toContain('| not known | no rate, cost not known (0 delivered) |');
  });

  test('a free model costs $0, a refused call costs $0, a model without a price is missing', () => {
    one([user(), billed('a', 0)]);
    expect(json().jobs[0]).toMatchObject({ cost_usd: 0, cost_per_useful_usd: 0, missing: null });
    home = path.join(home, 'refused'); one([user(), { ...billed('a', 0), stopReason: 'error', errorCode: '429', usage: { totalTokens: 0 } }], { detail: { status: 'error', delivered: false, error: '429 rate limit' } });
    expect(json().jobs[0]).toMatchObject({ cost_usd: 0, missing: null, failed: 1 });
    home = path.join(home, 'unknown'); one([user(), tokensOnly('a', 'garage-model')]);
    expect(json().jobs[0]).toMatchObject({ cost_usd: null, cost_per_useful_usd: null, missing: ['no price for garage-model'] });
    expect(json('--free', 'garage-model').jobs[0]).toMatchObject({ cost_usd: 0, basis: ['free'], missing: null });
    fs.writeFileSync(path.join(home, 'p.json'), JSON.stringify({ models: { 'garage-model': { input: 1, output: 10 } } }));
    expect(json('--prices', path.join(home, 'p.json')).jobs[0]).toMatchObject({ cost_usd: 2, basis: ['calculated'] });
  });

  test('token-only logs are calculated from the price list', () => {
    one([user(), tokensOnly('a', 'claude-opus-5-6')]);
    const price = loadPrices().models['claude-opus-5-6'];
    const [job] = json().jobs;
    expect(job.basis).toEqual(['calculated']);
    expect(job.cost_usd).toBeCloseTo(price.input + price.output / 10, 10);
  });

  test('the person can say what a useful run is', () => {
    const tool = { role: 'toolResult', toolName: 'send_reply' };
    one([user(), billed('a', 0.01, { stop: 'toolUse' }), tool, billed('b', 0.03, { text: 'Price changed' })], { detail: { delivered: false } });
    const rate = (sign) => json('--useful', `digest=${sign}`).jobs[0];
    expect(rate('tool:send_reply')).toMatchObject({ useful: 1, useful_sign_chosen_by_person: true });
    expect(rate('tool:other')).toMatchObject({ useful: 0, cost_per_useful_usd: null });
    expect(rate('text:changed').useful).toBe(1);
    expect(rate('count:4').cost_per_useful_usd).toBeCloseTo(0.01, 10);
    expect(audit('--useful', 'nope=finished').stdout).toContain('No job matches "nope"');
    expect(audit('--useful', 'digest=great').code ?? audit('--useful', 'digest=great').status).toBe(2);
  });

  test('command jobs, other task kinds and skipped starts are not mistaken for model runs', () => {
    openclaw({ jobs: [{ id: J, name: 'copy', kind: 'command' }], runs: [{ job: J, session: null, at: at() }, { job: J, session: null, at: at(), detail: { status: 'skipped' } }, { job: J, session: null, at: at(), runtime: 'subagent' }] });
    expect(json().jobs).toHaveLength(1);
    expect(json().jobs[0]).toMatchObject({ runs: 1, cost_usd: 0, largest_cause: 'a command, no model' });
  });

  test('reading leaves the folder as it was, and works while OpenClaw has it open', () => {
    const list = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();
    const { dir } = one([user(), billed('a', 0.02)]);
    const before = list(dir);
    expect(json().jobs[0].cost_usd).toBe(0.02);
    expect(list(dir)).toEqual(before);
    home = path.join(home, 'open');
    const live = openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [{ job: J, session: uuid(1), at: at() }], sessions: [own(J, 1, [user(), billed('a', 0.02)])], keepOpen: true });
    expect(json().jobs[0].cost_usd).toBe(0.02);
    live.close();
  });
});

// ---- Claude Code ----

const PRICE = loadPrices().models['claude-haiku-5-5'];
const callCost = (PRICE.input * 1000 + PRICE.output * 100) / 1e6;
let line = 0;
function claude(name, build, folder = 'proj') {
  const dir = path.join(home, '.claude/projects', folder);
  fs.mkdirSync(dir, { recursive: true });
  let t = Date.now() - 3 * HOUR;
  const out = [];
  const add = (o) => out.push({ timestamp: iso(t += 1000), cwd: '/home/example/proj', ...o });
  const api = {
    turn: (origin = 'sdk', text = 'made-up request', extra = {}) => add({ type: 'user', uuid: uuid(line += 1), turnOrigin: origin, promptId: `p${line}`, message: { role: 'user', content: text }, ...extra }),
    ask: () => add({ type: 'api-request' }),
    answer: (id, { stop = 'end_turn', text = 'made-up answer', ...message } = {}) => add({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', stop_reason: stop, content: [{ type: 'text', text }], usage: { input_tokens: 1000, output_tokens: 100 }, ...message } }),
    raw: add, title: (customTitle) => add({ type: 'custom-title', customTitle }), total: (totalCostUSD, startTime = 1) => add({ type: 'cost-state', totalCostUSD, startTime }),
  };
  build(api);
  fs.writeFileSync(path.join(dir, `${name}.jsonl`), out.map((o) => JSON.stringify(o)).join('\n') + '\n');
  return out;
}

describe('Claude Code', () => {
  test('one answer on several lines counts once, and runs with one name are one job', () => {
    claude('a', (c) => { c.turn(); c.ask(); c.answer('m1'); c.answer('m1', { text: 'more' }); c.title('digest'); });
    claude('b', (c) => { c.turn(); c.ask(); c.answer('m2', { text: 'NO_REPLY' }); c.title('digest'); });
    const [job] = json().jobs;
    expect(job).toMatchObject({ job: 'digest', runs: 2, quiet: 1, useful: 1, basis: ['calculated'] });
    expect(job.cost_usd).toBeCloseTo(2 * callCost, 10);
  });

  test('a resumed conversation copied into a new file counts once', () => {
    const lines = claude('a', (c) => { c.turn(); c.answer('m1'); c.title('digest'); });
    fs.writeFileSync(path.join(home, '.claude/projects/proj/b.jsonl'), lines.map((o) => JSON.stringify({ ...o, promptId: 'other' })).join('\n'));
    expect(json().jobs[0]).toMatchObject({ runs: 1 });
    expect(json().jobs[0].cost_usd).toBeCloseTo(callCost, 10);
  });

  test('helpers in their own files belong to the run', () => {
    const lines = claude('a', (c) => { c.turn(); c.answer('m1'); c.title('digest'); });
    const dir = path.join(home, '.claude/projects/proj/a/subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent-1.jsonl'), [{ type: 'user', promptId: lines[0].promptId, isSidechain: true }, { ...lines[1], isSidechain: true, message: { ...lines[1].message, id: 'h1' } }].map((o) => JSON.stringify(o)).join('\n'));
    expect(json().jobs[0].cost_usd).toBeCloseTo(2 * callCost, 10);
  });

  test('a run killed in the middle of an answer gets no rate, even when the program wrote a total', () => {
    claude('a', (c) => { c.turn(); c.ask(); c.title('digest'); c.total(0); });
    expect(json().jobs[0]).toMatchObject({ failed: 1, cost_usd: null, cost_per_useful_usd: null, missing: ['one of its calls broke off, and the log does not say what it cost'] });
  });

  test('the total Claude Code keeps fills in calls that are not in the log', () => {
    claude('a', (c) => { c.turn(); c.ask(); c.answer('m1'); c.title('digest'); c.raw({ type: 'system', subtype: 'compact_boundary' }); c.total(callCost + 0.5); });
    expect(json().jobs[0].cost_usd).toBeCloseTo(callCost + 0.5, 10);
    home = path.join(home, 'none'); claude('a', (c) => { c.turn(); c.answer('m1'); c.title('digest'); c.raw({ type: 'system', subtype: 'compact_boundary' }); });
    expect(json().jobs[0].cost_usd).toBeNull();
  });

  test('a person typing is no scheduled run; a loop is; one-off runs are folded into one line', () => {
    claude('a', (c) => {
      c.turn('human'); c.answer('m1');
      for (const id of ['m2', 'm3']) { c.raw({ type: 'system', subtype: 'scheduled_task_fire', taskId: 'abc123', cron: '0 * * * *' }); c.turn('scheduled', 'check', { scheduledTaskId: 'abc123' }); c.answer(id); }
    });
    claude('b', (c) => { c.turn(); c.answer('m4'); });
    const out = json();
    expect(out.jobs.map((j) => [j.job, j.runs])).toEqual([['loop abc123 (0 * * * *), folder proj', 2]]);
    expect(out.one_off).toHaveLength(1);
    expect(json('--label', 'abc123=hourly check').jobs[0].job).toBe('hourly check');
    expect(json('--all').jobs).toHaveLength(2);
  });

  test('a run OpenClaw made through Claude Code is counted once, under the OpenClaw job', () => {
    const J = uuid(900);
    openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [{ job: J, session: uuid(1), at: Date.now() - 3 * HOUR }], sessions: [own(J, 1, [user(), { ...tokensOnly('x', 'claude-haiku-5-5'), provider: 'claude-cli', responseId: undefined }])] });
    claude('a', (c) => { c.turn('host_synthetic', `[cron:${J} digest] made-up request`); c.answer('m1'); });
    const out = json();
    expect(out.jobs.map((j) => [j.program, j.job])).toEqual([['OpenClaw', 'digest']]);
    expect(out.jobs[0].cost_usd).toBeCloseTo(callCost, 10);
  });
});

describe('prices and output', () => {
  test('long prompts, announced prices, batch and unknown speeds', () => {
    fs.writeFileSync(path.join(home, 'p.json'), JSON.stringify({ models: { m: { input: 1, output: 10, over: { prompt_tokens: 1000, input: 2, output: 20 } }, later: { input: 1, output: 1, then: { from: '2030-01-01', input: 3, output: 3 } } } }));
    const prices = loadPrices(path.join(home, 'p.json'));
    const cost = (c) => priceCall({ at: Date.parse('2029-01-01'), ...c }, prices).cost;
    expect(cost({ model: 'm', input: 1000 })).toBeCloseTo(0.001, 12);
    expect(cost({ model: 'm', input: 1001 })).toBeCloseTo(0.002002, 12);
    expect(cost({ model: 'm', input: 1001, summed: true })).toBeNull();
    expect(cost({ model: 'later', input: 1e6 })).toBe(1);
    expect(cost({ model: 'later', input: 1e6, at: Date.parse('2030-01-02') })).toBe(3);
    expect(cost({ model: 'm', input: 1000, tier: 'batch' })).toBeCloseTo(0.0005, 12);
    expect(cost({ model: 'm', input: 1000, speed: 'fast' })).toBeNull();
    expect(cost({ model: 'm', cacheRead: 1000 })).toBeNull();
    expect(modelKey('anthropic/claude-opus-4.6-20260101')).toBe('claude-opus-4-6');
  });

  test('nothing to read is said, not shown as $0', () => {
    const { stdout } = audit();
    expect(stdout).toContain('No scheduled runs were found');
    expect(stdout).toContain('No logs found for OpenClaw');
    expect(stdout).not.toContain('$0');
  });
});
