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
  state.exec('begin');
  for (const j of jobs) state.prepare('insert into cron_jobs values (?,?,?)').run(j.id, j.name, JSON.stringify({ payload: { kind: j.kind ?? 'agentTurn' }, sessionTarget: j.session ?? 'isolated', delivery: { mode: j.delivery ?? 'announce' }, ...(j.check ? { trigger: { script: 'made-up check' } } : {}) }));
  for (const [i, r] of runs.entries()) {
    const detail = { status: 'ok', sessionId: r.session, delivered: true, deliveryStatus: 'delivered', summary: 'made-up answer', ...r.detail };
    state.prepare('insert into task_runs values (?,?,?,?,?,?,?,?,?,?,?)').run(`task-${i}`, r.runtime ?? 'cron', r.job, r.key ?? `agent:main:cron:${r.job}:run:${r.session}`, 'main', `run-${i}`, r.status ?? (detail.status === 'ok' ? 'succeeded' : 'failed'), r.at, r.at, r.at + 60_000, JSON.stringify(detail));
  }
  const agent = new DatabaseSync(path.join(dir, 'agents/main/agent/openclaw-agent.sqlite'));
  agent.exec(`pragma journal_mode=wal;
    create table session_windows (session_id text primary key, session_key text, previous_session_id text, reason text, created_at integer, spawned_by text, parent_session_key text);
    create table transcript_events (session_id text, seq integer, event_json text, event_zstd blob, message_role text, created_at integer, primary key (session_id, seq));
    create table session_usage_sources (source_id integer primary key, session_id text, family_key text);
    create table session_usage_tools (source_id integer, quarter_time integer, tool text, calls integer);
    create table session_transcript_archives (session_id text, session_key text, encoding text, archive_blob blob, created_at integer);
    create table session_usage_models (source_id integer, quarter_time integer, model text, calls integer, input real, output real, cache_read real, cache_write real, total_cost real, missing_cost_entries integer)`);
  agent.exec('begin');
  for (const [i, s] of sessions.entries()) {
    if (!s.cleared) agent.prepare('insert into session_windows values (?,?,?,?,?,?,?)').run(s.id, s.key, null, 'initial', s.at, s.parent ?? null, s.parent ?? null);
    if (s.cleared === 'archived') agent.prepare('insert into session_transcript_archives values (?,?,?,?,?)').run(s.id, s.key, 'zstd', zlib.zstdCompressSync(Buffer.from(`{"type":"session"}\n${s.events.map((message, seq) => JSON.stringify({ type: 'message', id: `${s.id}-${seq}`, timestamp: iso(s.at + 1000 + seq), message })).join('\n')}\n`)), s.at + HOUR);
    (s.cleared ? [] : s.events ?? []).forEach((message, seq) => {
      const text = JSON.stringify({ type: 'message', id: `${s.id}-${seq}`, timestamp: iso(message.at ?? s.at + 1000 + seq), message });
      agent.prepare('insert into transcript_events values (?,?,?,?,?,?)').run(s.id, seq, s.gone || s.zstd ? null : text, s.zstd ? zlib.zstdCompressSync(Buffer.from(message.broken ? 'x' : text)).subarray(message.broken ? 9 : 0) : null, message.role, message.at ?? s.at + 1000 + seq);
    });
    if (s.total) {
      agent.prepare('insert into session_usage_sources values (?,?,?)').run(i, s.id, s.key);
      for (const [tool, calls] of Object.entries(s.total.tools ?? {})) agent.prepare('insert into session_usage_tools values (?,?,?,?)').run(i, 0, tool, calls);
      agent.prepare('insert into session_usage_models values (?,?,?,?,?,?,?,?,?,?)').run(i, 0, 'example/model', s.total.calls, 10, 10, 0, 0, s.total.cost, 0);
    }
  }
  state.exec('commit');
  agent.exec('commit');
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
    expect(stdout).toContain('| digest, OpenClaw | 1 | $0.020 (reported) | $0.020 (1 confirmed delivery) |');
    expect(stdout).toContain('only a stand-in: a confirmed delivery. Nobody checked whether it helped.');
  });

  test('the database of an older OpenClaw, without compressed events or a role column, is read', () => {
    one([user(), billed('a', 0.02)]);
    const agent = new DatabaseSync(path.join(home, '.openclaw/agents/main/agent/openclaw-agent.sqlite'));
    agent.exec('alter table transcript_events drop column event_zstd; alter table transcript_events drop column message_role; drop table session_usage_models; drop table session_usage_tools; drop table session_usage_sources');
    agent.close();
    expect(json().jobs[0]).toMatchObject({ job: 'digest', runs: 1, missing: null, cost_usd: 0.02 });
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
    expect(audit().stdout).toContain('| not known | no rate, cost not known (0 confirmed deliveries) |');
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

  test('every way OpenClaw ends a run gets its own state', () => {
    const none = { status: undefined, sessionId: undefined, delivered: undefined, deliveryStatus: undefined, summary: undefined };
    const state = (r, events) => {
      home = path.join(root, `state-${n += 1}`);
      openclaw({ jobs: [{ id: J, name: 'watch' }], runs: [{ job: J, session: uuid(1), at: at(), ...(events ? {} : { key: `agent:main:cron:${J}` }), ...r }], sessions: events ? [own(J, 1, events)] : [] });
      const [job] = json().jobs;
      return job && { ...job.run_list[0], useful: job.useful, unclear: job.useful_unclear, missing: job.missing, sign: job.useful_sign, unknown_runs: job.unknown };
    };
    const talk = [user(), billed('a', 0.02)];
    const quiet = { ok: true, quiet: true, unknown: false, failure: null, cost_usd: 0, calls: 0, useful: 0, missing: null };
    expect(state({ status: 'succeeded', detail: { ...none, triggerFired: false, triggerStateChanged: false } })).toMatchObject(quiet);
    expect(state({ status: 'failed', detail: { ...none, status: 'skipped', triggerFired: false, error: 'queued manual run skipped: trigger condition not met' } })).toMatchObject(quiet);
    expect(state({ detail: { ...none, status: 'error', triggerFired: false, error: 'made-up script error' } })).toMatchObject({ ok: false, failure: 'could not run the check that comes before it', cost_usd: 0, missing: null });
    expect(state({ detail: { ...none, status: 'ok', deliveryStatus: 'not-requested', summary: 'Automation scratch is explicitly empty' } })).toMatchObject(quiet);
    expect(state({ detail: { delivered: false, deliveryStatus: 'not-delivered', result: { outcome: 'no_change' } } }, talk)).toMatchObject({ quiet: true, cost_usd: 0.02 });
    expect(state({ detail: { delivered: false, deliveryStatus: 'not-delivered', deliverySuppressionReason: 'channel_transform' } }, talk)).toMatchObject({ ok: true, quiet: false, useful: 0 });
    expect(state({ detail: { delivery: { messageToolSentTo: [{ channel: 'example' }] } } }, [user(), billed('a', 0.02, { text: 'NO_REPLY' })])).toMatchObject({ quiet: false, useful: 1 });
    expect(state({}, talk)).toMatchObject({ ok: true, quiet: false, unknown: false, useful: 1, cost_usd: 0.02 });
    expect(state({ status: 'failed', detail: { completionStatus: 'failed', delivered: false, deliveryStatus: 'not-delivered' } }, talk)).toMatchObject({ ok: false, failure: 'could not deliver its message', cost_usd: 0.02 });
    expect(state({ status: 'failed', detail: { completionStatus: 'unknown', delivered: undefined, deliveryStatus: 'unknown' } }, talk)).toMatchObject({ ok: true, unknown: true, failure: null, unclear: 1, cost_usd: 0.02 });
    expect(audit().stdout).toContain('| 1 (1 unknown) | $0.020 (reported) | no rate, not known for 1 run');
    expect(state({ status: 'succeeded', detail: none }, talk)).toMatchObject({ ok: true, unknown: true, unknown_runs: 1, unclear: 1 });
    expect(state({ status: 'cancelled', detail: none })).toMatchObject({ ok: false, failure: 'was cancelled', cost_usd: null, missing: ['the log does not say whether a model ran'] });
    expect(state({ status: 'lost', detail: none })).toMatchObject({ ok: false, failure: 'was interrupted', cost_usd: null });
    expect(state({ status: 'timed_out', detail: { ...none, status: 'error', error: 'cron: agent setup timed out before runner start' } })).toMatchObject({ ok: false, failure: 'timed out', cost_usd: 0, missing: null });
    for (const status of ['queued', 'running']) expect(state({ status, detail: none })).toBeUndefined();
  });

  test('a run that timed out inside a command has no broken-off call', () => {
    const result = { role: 'toolResult', toolName: 'exec', isError: true };
    const timeout = (step) => ({ detail: { status: 'error', delivered: false, error: `cron: job execution timed out (last phase: ${step})` } });
    one([user(), billed('a', 0.02, { stop: 'toolUse' }), result], timeout('tool-execution-started'));
    expect(json().jobs[0]).toMatchObject({ failed: 1, cost_usd: 0.02, missing: null });
    for (const step of ['model-call-started', 'assistant-output-started', 'turn-accepted']) {
      home = path.join(root, `step-${step}`); one([user(), billed('a', 0.02, { stop: 'toolUse' }), result], timeout(step));
      expect(json().jobs[0].cost_usd).toBeNull();
    }
  });

  test('a delivery and an answer never share a name', () => {
    openclaw({
      jobs: [{ id: J, name: 'digest' }, { id: uuid(901), name: 'tidy', delivery: 'none' }],
      runs: [{ job: J, session: uuid(1), at: at() }, ...[2, 3].map((i) => ({ job: uuid(901), session: uuid(i), at: at(), detail: { delivered: false, deliveryStatus: 'not-requested' } }))],
      sessions: [own(J, 1, [user(), billed('a', 0.02)]), ...[2, 3].map((i) => own(uuid(901), i, [user(), billed(`b${i}`, 0.01)]))],
    });
    const { stdout } = audit();
    expect(stdout).toContain('$0.020 (1 confirmed delivery)');
    expect(stdout).toContain('$0.010 (2 answers without a delivery)');
    expect(audit('--useful', 'digest=answered').stdout).toContain('(1 answer, delivered or not)');
  });

  const sumOfGroups = (j) => j.useful_runs + j.failed + j.quiet + j.unclear + j.unknown;

  test('every run is in one group, and a state the script does not know is unknown and named', () => {
    const undelivered = { delivered: false, deliveryStatus: 'not-delivered' };
    const make = () => openclaw({
      jobs: [{ id: J, name: 'digest' }],
      runs: [
        {}, { detail: undelivered }, { detail: { ...undelivered, deliverySuppressionReason: 'empty' } }, { detail: { status: 'error', delivered: false, error: 'made-up error' } },
        { status: 'failed', detail: { delivered: undefined, deliveryStatus: 'unknown' } }, { status: 'paused_by_made_up_version' }, { detail: { status: 'halfway' } },
      ].map((r, i) => ({ job: J, session: uuid(i + 1), at: at(), ...r })),
      sessions: Array.from({ length: 7 }, (_, i) => own(J, i + 1, [user(), billed(`c${i}`, 0.01)])),
    });
    make();
    const [job] = json().jobs;
    expect(job).toMatchObject({ runs: 7, useful_runs: 1, failed: 1, quiet: 1, unclear: 1, unknown: 3 });
    expect(sumOfGroups(job)).toBe(7);
    expect(job.cost_usd).toBeCloseTo(0.07, 10);
    const { stdout } = audit();
    expect(stdout).toContain('| 7 (1 failed, 1 quiet, 1 unclear, 3 unknown) |');
    expect(stdout).toContain('does not know the state: status "paused_by_made_up_version" (1 run), detail "halfway" (1 run).');
    for (const sign of ['finished', 'count:4', 'count:99', 'tool:none', 'answered']) {
      const [j] = json('--useful', `digest=${sign}`).jobs;
      expect([sign, sumOfGroups(j)]).toEqual([sign, 7]);
      expect(j.unknown).toBeGreaterThanOrEqual(2);
    }
  });

  test('advice fits: a check that is already there, rare failures, and a gap nothing can fill', () => {
    const [checked, rare, often, gone, unpriced] = [1, 2, 3, 4, 5].map((i) => uuid(900 + i));
    const silent = { delivered: false, deliveryStatus: 'not-delivered', deliverySuppressionReason: 'empty' };
    const failed = { status: 'error', delivered: false, error: 'made-up script error', triggerFired: false };
    openclaw({
      jobs: [{ id: checked, name: 'checked', check: true }, { id: rare, name: 'rare' }, { id: often, name: 'often' }, { id: gone, name: 'gone' }, { id: unpriced, name: 'unpriced' }],
      runs: [
        ...[1, 2].map((i) => ({ job: checked, session: uuid(i), at: at(), detail: silent })),
        ...Array.from({ length: 20 }, (_, i) => ({ job: rare, session: uuid(100 + i), at: at(), detail: i ? { status: 'ok', triggerFired: false } : failed })),
        ...[1, 2, 3].map((i) => ({ job: often, session: uuid(200 + i), at: at(), detail: i === 1 ? failed : { triggerFired: false } })),
        { job: gone, session: uuid(3), at: at(), detail: { usage: undefined, model: 'example/model' } },
        { job: unpriced, session: uuid(4), at: at() },
      ],
      sessions: [...[1, 2].map((i) => own(checked, i, [user(), billed(`q${i}`, 0.05, { text: 'NO_REPLY' })])), own(unpriced, 4, [user(), tokensOnly('u', 'made-up-model')])],
    });
    const jobs = Object.fromEntries(json().jobs.map((j) => [j.job, j]));
    expect(jobs.checked.suggestion).toContain('already has a check');
    expect(jobs.checked.suggestion).toContain('stricter');
    expect(jobs.rare.suggestion).toBe('None. 1 of 20 runs failed.');
    expect(jobs.often.suggestion).toContain('It costs nothing, but 1 of 3 runs failed. Repair it.');
    expect(jobs.gone.suggestion).toBe('The gap cannot be filled any more. No part of the cost is known.');
    expect(jobs.unpriced.suggestion).toBe('Give the missing price with --prices, then run this again.');
    const { stdout } = audit();
    const above = stdout.slice(0, stdout.indexOf('| Job |'));
    expect(above).toContain('No full price, so no rate, for 2 of 5 jobs.');
    expect(above).toContain('the conversation is gone');
    expect(above).toContain('no price for made-up-model (1 job)');
    expect(stdout.match(/conversation is gone/g)).toHaveLength(1);
  });

  test('a long table shows the jobs that matter and one line for the rest', () => {
    const jobs = Array.from({ length: 60 }, (_, i) => ({ id: uuid(700 + i), name: `job ${String(i).padStart(2, '0')}` }));
    openclaw({
      jobs, runs: jobs.map((j, i) => ({ job: j.id, session: uuid(i + 1), at: at(), detail: i === 59 ? { status: 'error', delivered: false, error: 'made-up error' } : {} })),
      sessions: jobs.slice(0, 59).map((j, i) => own(j.id, i + 1, [user(), billed(`a${i}`, (i + 1) / 100)])),
    });
    const { stdout } = audit();
    const rows = stdout.split('\n').filter((l) => /^\| job \d\d, /.test(l));
    expect(rows).toHaveLength(20);
    expect(rows[0]).toContain('job 58');
    expect(stdout).toContain('| job 59, OpenClaw |');
    expect(stdout).toMatch(/40 more jobs not listed: 40 runs \(40 useful\), \$[\d.]+ together\. Show every job with --all\./);
    expect(audit('--all').stdout.split('\n').filter((l) => /^\| job \d\d, /.test(l))).toHaveLength(60);
    expect(json().jobs).toHaveLength(60);
  });

  test('a long history reads each conversation once', () => {
    const jobs = Array.from({ length: 20 }, (_, i) => ({ id: uuid(800 + i), name: `job ${i}`, session: i ? 'isolated' : 'session:room' }));
    const start = Date.now() - 100 * HOUR;
    const runs = Array.from({ length: 2000 }, (_, i) => ({ job: jobs[i % 20].id, session: uuid(i % 20 ? 1000 + i : 1), at: start + i * 100_000, ...(i % 20 ? {} : { key: 'agent:main:room' }) }));
    const room = runs.filter((r) => r.key).flatMap((r, i) => [user('x', { at: r.at + 1 }), billed(`room${i}`, 0.01, { at: r.at + 2 }), ...Array.from({ length: 40 }, (_, k) => user('a person', { at: r.at + 70_000 + k }))]);
    openclaw({ jobs, runs, sessions: [{ id: uuid(1), key: 'agent:main:room', at: start, events: room }, ...runs.filter((r) => !r.key).map((r, i) => ({ id: r.session, key: `agent:main:cron:${r.job}`, at: r.at, events: [user(), billed(`a${i}`, 0.01), user(), billed(`b${i}`, 0.01)] })),
      ...Array.from({ length: 3000 }, (_, i) => ({ id: uuid(5000 + i), key: `agent:main:chat:${i}`, at: start, events: [] }))] });
    const from = Date.now();
    const out = json();
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(out.jobs.reduce((t, j) => t + j.runs, 0)).toBe(2000);
    expect(out.jobs.reduce((t, j) => t + j.cost_usd, 0)).toBeCloseTo(1900 * 0.02 + 100 * 0.01, 6);
  }, 60_000);

  test('a shared conversation that goes back months is read only from the period on', () => {
    const old = Array.from({ length: 500 }, (_, i) => user('x', { at: Date.now() - (600 - i) * 24 * HOUR, broken: true }));
    openclaw({ jobs: [{ id: J, name: 'digest', session: 'session:room' }], runs: [{ job: J, session: uuid(1), key: 'agent:main:room', at: at() }],
      sessions: [{ id: uuid(1), key: 'agent:main:room', at: at(), zstd: true, events: [...old, user(), billed('a', 0.02)] }] });
    expect(json().jobs[0].cost_usd).toBe(0.02);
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

  test('calls Claude Code makes on its own make a loop an "at least", never a made-up figure', () => {
    const loop = (c, ids) => { for (const id of ids) { c.raw({ type: 'system', subtype: 'scheduled_task_fire', taskId: 'abc123', cron: '0 * * * *' }); c.turn('scheduled', 'check', { scheduledTaskId: 'abc123' }); c.answer(id); } };
    const make = (name, build) => { home = path.join(root, `own-calls-${name}`); claude('a', build); return json().jobs[0]; };
    expect(make('open', (c) => { c.turn('human'); c.answer('m1'); loop(c, ['m2', 'm3']); })).toMatchObject({ at_least: true, cost_usd: null, cost_per_useful_usd: null, missing: null, useful: 2 });
    expect(json().jobs[0].cost_known_usd).toBeCloseTo(2 * callCost, 10);
    expect(audit().stdout).toContain('It does not say what they cost.');
    expect(make('gap', (c) => { c.turn('human'); c.answer('m1'); loop(c, ['m2', 'm3']); c.total(3 * callCost + 0.5); }).at_least).toBe(true);
    const { stdout } = audit();
    expect(stdout).toContain('no rate, calls are missing (2 answers without a delivery)');
    expect(stdout).toContain('such as suggesting the next prompt');
    expect(stdout).toContain('In the finished sessions here they cost $0.500 of $0.500');
    expect(make('whole', (c) => { c.turn('human'); c.answer('m1'); loop(c, ['m2', 'm3']); c.total(3 * callCost); })).toMatchObject({ at_least: false, missing: null });
    expect(json().jobs[0].cost_usd).toBeCloseTo(2 * callCost, 10);
    expect(make('single', (c) => { loop(c, ['m2']); c.total(callCost + 0.5); })).toMatchObject({ at_least: false });
    expect(json().jobs[0].cost_usd).toBeCloseTo(callCost + 0.5, 10);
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

  test('OpenAI cache writes cost what OpenAI says, also when the log has $0 for them', () => {
    const prices = loadPrices();
    const cost = (c) => priceCall({ model: 'openai/gpt-6.3-astra', ...c }, prices).cost;
    expect(cost({ cacheWrite: 100_000 })).toBeCloseTo(1, 12);
    expect(cost({ cacheWrite: 100_000, cacheWrite12h: 100_000 })).toBeCloseTo(2, 12);
    expect(cost({ cacheWrite: 300_000 })).toBeCloseTo(6, 12);
    expect(cost({ cacheWrite: 100_000, output: 1000, programTotal: 0.04 })).toBeCloseTo(1.04, 12);
    expect(cost({ cacheWrite: 100_000, programTotal: 1.5 })).toBe(1.5);
    expect(priceCall({ model: 'gpt-5.5', cacheWrite: 100_000 }, prices).cost).toBeCloseTo(0.5, 12);
    for (const [name, row] of Object.entries(prices.models).filter(([k]) => k.startsWith('gpt-'))) {
      for (const part of [row, row.over].filter(Boolean)) {
        const late = part.cache_write_12h !== undefined;
        expect([name, part.cache_write / part.input]).toEqual([name, late ? 1.25 : 1]);
        if (late) expect(part.cache_write_12h / part.input).toBe(2.5);
      }
    }
    const J = uuid(900);
    const wrote = (id, write) => ({ ...billed(id, 0), model: 'gpt-6.3-astra', usage: { input: 1000, output: 0, cacheWrite: 100_000, totalTokens: 101_000, cost: { input: 0.008, cacheWrite: write, total: 0.008 + write } } });
    openclaw({ jobs: [{ id: J, name: 'digest' }], runs: [0, 1, 2].map((i) => ({ job: J, session: uuid(i + 1), at: at() })), sessions: [0, 1, 2].map((write) => own(J, write + 1, [user(), wrote(`w${write}`, write)])) });
    expect(json().jobs[0].run_list.map((r) => Number(r.cost_usd.toFixed(6)))).toEqual([1.008, 1.008, 2.008]);
  });

  test('nothing to read is said, not shown as $0', () => {
    const { stdout } = audit();
    expect(stdout).toContain('No scheduled runs were found');
    expect(stdout).toContain('No logs found for OpenClaw');
    expect(stdout).not.toContain('$0');
  });
});
