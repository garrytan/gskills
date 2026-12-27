// Reads the scheduled runs of OpenClaw from its own databases, without changing them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

async function open(file) {
  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { throw new Error('OpenClaw keeps its history in SQLite: run this with Node.js 22.13 or newer'); }
  let temp = null;
  let target = file;
  if (fs.existsSync(`${file}-wal`)) {
    // Without its -shm file SQLite would have to create one, so read a copy instead.
    if (!fs.existsSync(`${file}-shm`)) {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cost-audit-'));
      target = path.join(temp, 'copy.sqlite');
      fs.copyFileSync(file, target);
      fs.copyFileSync(`${file}-wal`, `${target}-wal`);
    }
  } else {
    const url = pathToFileURL(file);
    url.searchParams.set('immutable', '1');
    target = url.href;
  }
  const db = new sqlite.DatabaseSync(target, { readOnly: true });
  const statements = new Map();
  return { db, close() { db.close(); if (temp) fs.rmSync(temp, { recursive: true, force: true }); },
    sql(text) { if (!statements.has(text)) statements.set(text, db.prepare(text)); return statements.get(text); },
    once(key, make) { if (!statements.has(key)) statements.set(key, make()); return statements.get(key); } };
}

const hasTable = (store, table) => store.once(`table ${table}`, () => store.sql("select 1 from sqlite_master where type='table' and name=?").get(table) !== undefined);

function group(rows, of) {
  const groups = new Map();
  for (const row of rows) for (const key of new Set([of(row)].flat())) if (key) { if (groups.has(key)) groups.get(key).push(row); else groups.set(key, [row]); }
  return groups;
}

// A machine in long use holds thousands of conversations, so each list is read once and looked up from then on, never read again for each run.
const windowsOf = (store) => store.once('windows', () => store.sql('select session_id, session_key, previous_session_id, reason, created_at, spawned_by, parent_session_key from session_windows').all().map((w) => ({ ...w, store })));
const archivesByKey = (store) => store.once('archives', () => group(hasTable(store, 'session_transcript_archives') ? store.sql('select session_id, session_key from session_transcript_archives').all() : [], (a) => a.session_key));
const sourcesOf = (store) => store.once('sources', () => {
  const rows = hasTable(store, 'session_usage_models') ? store.sql('select source_id, session_id, family_key from session_usage_sources').all() : [];
  return { bySession: group(rows, (s) => s.session_id), byKey: group(rows, (s) => s.family_key) };
});
function indexOf(store, agents) {
  return store.once('index', () => {
    const windows = [store, ...[...agents.values()].filter((a) => a !== store)].flatMap(windowsOf);
    return { byId: group(windows, (w) => w.session_id), byKey: group(windows, (w) => w.session_key), byStarter: group(windows, (w) => [w.spawned_by, w.parent_session_key]),
      byPrevious: group(windows.filter((w) => ['compaction', 'recovery', 'rollover'].includes(w.reason)), (w) => w.previous_session_id) };
  });
}

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const BROKE_OFF = 'one of its calls broke off, and the log does not say what it cost';
const HELPER_GONE = 'the conversation of a helper is gone, and no total was kept';
const NO_WORD = 'the log does not say whether a model ran';
const NO_SIGN_IN = 'could not sign in to the model';
const UNREADABLE = 'its conversation is compressed, and this Node.js version cannot read it';
const RUN_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'lost'];
const AGENT_STATES = [undefined, 'ok', 'error', 'skipped'];
const STARTED = /"status\\*":\\*"accepted\\*",\\*"childSessionKey\\*":\\*"(agent:[^"\\]+)/g;
const QUIET = /^(NO_REPLY|HEARTBEAT_OK)$/i;
// OpenClaw names the last step a run reached before its time was up. In a tool the model has already answered, and before these other steps no model was asked.
const IN_TOOL = /last phase: tool-execution/;
const BEFORE_MODEL = /last phase: (runner-entered|workspace|runtime-plugins|before-agent-reply|model-resolution|auth|context-engine)\b|before (runner|execution) start/;

function parseEvent(row) {
  if (row.event_json) return parse(row.event_json);
  if (row.event_zstd && zlib.zstdDecompressSync) return parse(zlib.zstdDecompressSync(row.event_zstd).toString('utf8'));
  return undefined;
}

// The few facts of an event that the audit needs. Undefined when it can't be read, null when it says nothing about cost.
function readEvent(row, session) {
  const e = parseEvent(row);
  if (e === undefined) return undefined;
  if (!e || e.type !== 'message' || !e.message) return null;
  const m = e.message;
  const event = { at: Date.parse(e.timestamp), role: m.role, tool: m.toolName, failed: Boolean(m.isError) };
  if ((m.toolName ?? m.details?.toolName) === 'sessions_spawn') event.started = [...JSON.stringify(m).matchAll(STARTED)].map(([, key]) => key);
  if (m.role === 'assistant' && m.provider !== 'openclaw') {
    event.call = toCall(e, session);
    const text = Array.isArray(m.content) ? m.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : m.content;
    if (typeof text === 'string') event.text = text.trim();
  }
  return event;
}

// Many runs can share one conversation, so that one is kept.
function readSession(s) {
  const read = () => eventsOf(s.store, s.id).map((row) => ({ zstd: Boolean(row.event_zstd), role: row.message_role, event: readEvent(row, s.id) }));
  return s.windowed ? s.store.once(`session ${s.id}`, read) : read();
}

// OpenClaw packs a conversation it clears, a helper's soon after it ends, into an archive in the same database.
function eventsOf(store, session) {
  const rows = store.sql('select event_json, event_zstd, message_role from transcript_events where session_id = ? order by seq').all(session);
  if (rows.length || !hasTable(store, 'session_transcript_archives')) return rows;
  return store.sql('select encoding, archive_blob from session_transcript_archives where session_id = ? order by created_at').all(session).flatMap((a) => {
    if (a.encoding === 'zstd' && !zlib.zstdDecompressSync) return [{ event_zstd: a.archive_blob, message_role: 'assistant' }];
    const text = Buffer.from(a.encoding === 'zstd' ? zlib.zstdDecompressSync(a.archive_blob) : a.archive_blob).toString('utf8');
    return text.split('\n').filter(Boolean).map((line) => ({ event_json: line }));
  });
}

// OpenAI offers two cache lifetimes, and OpenClaw logs which one was used only through the dollars: a 12-hour write costs 2.5 times the input price, a 30-minute one 1.25 times.
function longWrites(m, u, cost) {
  if (!/^(.*\/)?gpt-/i.test(m.model ?? '') || !(cost.cacheWrite > 0 && cost.input > 0 && u.cacheWrite > 0 && u.input > 0)) return undefined;
  const times = (cost.cacheWrite / u.cacheWrite) / (cost.input / u.input);
  return Math.round(u.cacheWrite * Math.min(1, Math.max(0, (times - 1.25) / 1.25)));
}

function toCall(event, sessionId) {
  const m = event.message;
  const u = m.usage ?? {};
  const cost = u.cost ?? {};
  const billed = cost.totalOrigin === 'provider-billed' && Number.isFinite(cost.total);
  const parts = (cost.input ?? 0) + (cost.output ?? 0) + (cost.cacheRead ?? 0) + (cost.cacheWrite ?? 0);
  const share = parts > 0 ? cost.total / parts : 0;
  return {
    id: m.responseId ?? `${sessionId}:${event.id ?? event.timestamp}`, at: Date.parse(event.timestamp), model: m.model, provider: m.provider,
    input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cacheWrite1h: u.cacheWrite1h, cacheWrite12h: longWrites(m, u, cost),
    reported: billed ? cost.total : undefined,
    reportedParts: billed && parts > 0 ? { output: (cost.output ?? 0) * share, input: cost.total - (cost.output ?? 0) * share } : undefined,
    programCost: billed || cost.status === 'partial' ? undefined : cost.total,
    viaCli: /-cli$/.test(m.provider ?? ''),
    // A call the provider refused costs nothing. One that broke off on the way may have been charged, and nobody knows how much.
    lost: u.usageReport?.state === 'unavailable' || m.usageReport?.state === 'unavailable' || (['error', 'aborted'].includes(m.stopReason) && !u.totalTokens && !/^\d{3}$/.test(String(m.errorCode ?? ''))),
  };
}

function reasonOf(detail, { status, error }) {
  const text = `${detail.error ?? error ?? ''} ${detail.errorReason ?? ''}`.toLowerCase();
  if (status === 'cancelled') return 'was cancelled';
  if (detail.status === 'ok' && detail.deliveryStatus !== 'not-requested') return 'could not deliver its message';
  if (detail.triggerFired === false) return 'could not run the check that comes before it';
  if (status === 'timed_out' || /timed? ?out|timeout/.test(text)) return 'timed out';
  if (/restart|interrupt|abort/.test(text) || status === 'lost') return 'was interrupted';
  if (/not logged in|auth|unauthori|api key|forbidden/.test(text)) return NO_SIGN_IN;
  if (/rate.?limit|overload|429|quota/.test(text)) return 'was refused by the provider (too many requests)';
  if (/model/.test(text)) return 'was refused by the provider (model)';
  return 'ended with an error';
}

// How a run ended. OpenClaw keeps it in two places: the row says whether the run and its delivery succeeded, the detail what the agent did.
// A check that found nothing to do has only `triggerFired: false`, without a status in the detail.
function outcomeOf(row, detail) {
  if (['queued', 'running'].includes(row.status)) return 'running';
  if (!RUN_STATES.includes(row.status) || !AGENT_STATES.includes(detail.status)) return 'unrecognized';
  if (detail.triggerFired === false && detail.status !== 'error' && row.status !== 'cancelled') return 'not started';
  if (detail.status === 'skipped') return 'skipped';
  if (detail.status === 'error' || ['cancelled', 'timed_out', 'lost'].includes(row.status)) return 'failed';
  if (detail.status === 'ok') {
    if (row.status === 'failed' && (detail.completionStatus === 'failed' || detail.deliveryError || ['not-delivered', 'not-requested'].includes(detail.deliveryStatus))) return 'failed';
    return row.status === 'failed' || detail.deliveryStatus === 'unknown' ? 'delivery unknown' : 'ok';
  }
  return row.status === 'failed' ? 'failed' : 'unknown';
}

export async function readOpenClaw({ dir, since, until }) {
  const stateFile = path.join(dir, 'state', 'openclaw.sqlite');
  if (!fs.existsSync(stateFile)) return null;
  const notes = [];
  const jobs = new Map();
  const runs = [];
  const agents = new Map();
  const state = await open(stateFile);
  try {
    if (!hasTable(state, 'task_runs') || !hasTable(state, 'cron_jobs')) throw new Error(`${stateFile} has no run history this version can read. Update OpenClaw and run this again.`);
    for (const row of state.db.prepare('select job_id, name, job_json from cron_jobs').all()) {
      const job = parse(row.job_json) ?? {};
      jobs.set(row.job_id, { id: row.job_id, name: row.name, command: ['command', 'script'].includes(job.payload?.kind), checked: Boolean(job.trigger?.script), shared: /^(main|session:|current)/.test(job.sessionTarget ?? ''), noDelivery: (job.delivery?.mode ?? 'none') === 'none' });
    }
    for (const agent of fs.existsSync(path.join(dir, 'agents')) ? fs.readdirSync(path.join(dir, 'agents')) : []) {
      const file = path.join(dir, 'agents', agent, 'agent', 'openclaw-agent.sqlite');
      if (fs.existsSync(file)) agents.set(agent, await open(file));
    }
    let running = 0;
    let skipped = 0;
    let unreadable = false;
    const rows = state.db.prepare("select * from task_runs where runtime = 'cron' and source_id is not null and coalesce(started_at, created_at) >= ? and coalesce(started_at, created_at) < ? order by coalesce(started_at, created_at)").all(since, until);
    for (const row of rows) {
      const detail = parse(row.detail_json) ?? {};
      const outcome = outcomeOf(row, detail);
      if (outcome === 'running') { running += 1; continue; }
      if (outcome === 'skipped') { skipped += 1; continue; }
      const job = jobs.get(row.source_id) ?? { id: row.source_id, name: `deleted job ${row.source_id.slice(0, 8)}`, deleted: true, noDelivery: true };
      jobs.set(row.source_id, job);
      const start = row.started_at ?? row.created_at;
      const end = row.ended_at ?? start;
      const ok = outcome !== 'failed';
      const unsure = ['unknown', 'delivery unknown', 'unrecognized'].includes(outcome);
      const sent = detail.delivered === true || detail.delivery?.messageToolSentTo?.length > 0;
      if (job.deleted && detail.deliveryStatus && detail.deliveryStatus !== 'not-requested') job.noDelivery = false;
      const run = { program: 'OpenClaw', job: row.source_id, id: row.run_id ?? row.task_id, start, end, ok, failure: ok ? null : reasonOf(detail, row), calls: [], tools: null, text: null, missing: null,
        delivered: outcome === 'unrecognized' ? null : detail.delivered === true ? true : unsure ? null : false, unknown: unsure, ended: !['unknown', 'unrecognized'].includes(outcome),
        quiet: outcome === 'not started' || (outcome !== 'unrecognized' && !sent && (['empty', 'silent', 'heartbeat'].includes(detail.deliverySuppressionReason) || detail.result?.outcome === 'no_change')) };
      if (outcome === 'unrecognized') run.state = RUN_STATES.includes(row.status) ? `detail "${detail.status}"` : `status "${row.status}"`;
      if (detail.triggerFired !== undefined) job.checked = true;
      runs.push(run);
      if (detail.triggerFired === false) { run.tools = new Set(); continue; }
      if (job.command) { run.command = true; continue; }
      const store = agents.get(row.agent_id ?? 'main') ?? (agents.size === 1 ? [...agents.values()][0] : null);
      const key = row.child_session_key ?? '';
      const own = detail.sessionId ?? key.match(/:run:([0-9a-f-]{36})$/)?.[1] ?? null;
      const sessions = store ? findSessions(store, agents, { own, key, start, end, shared: job.shared || !key.includes(':cron:') }) : [];
      const stopped = String(detail.error ?? row.error ?? '');
      const traceless = !own && !detail.model && !detail.usage;
      if (traceless && !sessions.length && !job.shared && detail.status === 'ok') {
        run.tools = new Set();
        run.quiet ||= /^Automation scratch is explicitly empty/.test(detail.summary ?? '');
        run.text = typeof detail.summary === 'string' ? detail.summary.trim() : null;
        continue;
      }
      let seen = 0;
      let compressed = false;
      for (const s of sessions) {
        let waiting = false;
        let read = 0;
        let unread = false;
        const from = run.calls.length;
        for (const { zstd, role, event: e } of readSession(s)) {
          if (e === undefined) { if (role === 'assistant') unread = true; if (zstd) unreadable = compressed = true; continue; }
          if (!e || (s.windowed && (e.at < start - 1000 || e.at > end + 1000))) continue;
          for (const k of e.started ?? []) {
            if (sessions.some((x) => x.key === k)) continue;
            const other = agents.get(k.split(':')[1]);
            const ids = other ? keptIds(other, k) : [];
            sessions.push(...ids.map((id) => ({ id, key: k, store: other, helper: true, windowed: false })));
            if (!ids.length) run.missing = HELPER_GONE;
          }
          if (e.role === 'user' && waiting) run.missing = BROKE_OFF;
          if (e.role === 'user' || e.role === 'toolResult') waiting = e.tool !== 'sessions_yield';
          if (e.role === 'assistant') waiting = false;
          if (e.role === 'toolResult' && !e.failed && !s.helper) (run.tools ??= new Set()).add(e.tool);
          if (!e.call) continue;
          read += 1;
          run.tools ??= new Set();
          if (e.call.lost) run.missing = BROKE_OFF;
          run.calls.push({ ...e.call, helper: s.helper });
          if (!s.helper && e.text !== undefined) run.text = e.text;
        }
        if (waiting && (s.helper || (!ok && !IN_TOOL.test(stopped) && !BEFORE_MODEL.test(stopped)))) run.missing = BROKE_OFF;
        if (read && !unread) { if (!s.helper) seen += 1; continue; }
        run.calls.length = from;
        const totals = s.windowed ? [] : keptTotals(s.store, s.id, start, s.helper);
        run.calls.push(...totals);
        if (!totals.length && s.helper && !waiting) run.missing = HELPER_GONE;
      }
      if (!seen) {
        run.tools = null;
        if (!run.calls.some((c) => !c.helper)) fromRunRecord(run, detail);
        const spawned = store && own && !run.calls.some((c) => c.id === `${run.id}:total`) ? helpersStarted(store, own) : null;
        if (run.calls.length && (spawned === null || spawned > sessions.filter((s) => s.helper).length)) run.missing = 'its conversation is gone, so helpers it may have started are not counted';
        if (['timed out', 'was interrupted', 'was cancelled'].includes(run.failure) && !IN_TOOL.test(stopped)) run.missing = BROKE_OFF;
        if (!run.calls.length && traceless) run.missing = NO_WORD;
        if (!run.calls.length && (run.failure === NO_SIGN_IN || BEFORE_MODEL.test(stopped))) run.missing = null;
      }
      if (compressed && run.missing) run.missing = UNREADABLE;
      run.text ??= typeof detail.summary === 'string' ? detail.summary.trim() : null;
      if (run.text !== null && QUIET.test(run.text) && !sent && !run.state) run.quiet = true;
    }
    if (running) notes.push(`${running} OpenClaw run(s) still going, not counted.`);
    if (skipped) notes.push(`${skipped} OpenClaw start(s) were skipped before a model ran, not counted as runs.`);
    if (unreadable) notes.push('Some OpenClaw conversations are compressed: run this with Node.js 22.15 or newer to read them.');
    notes.push('OpenClaw keeps its run history for 7 days, so a longer period shows no more.');
  } finally {
    state.close();
    for (const a of agents.values()) a.close();
  }
  return { program: 'OpenClaw', where: dir, jobs, runs, notes };
}

function findSessions(store, agents, { own, key, start, end, shared }) {
  const index = indexOf(store, agents);
  const found = new Map();
  const add = (w, helper, windowed) => { if (!found.has(w.session_id)) found.set(w.session_id, { id: w.session_id, key: w.session_key, store: w.store, helper, windowed }); };
  for (const w of index.byId.get(own) ?? []) add(w, false, shared);
  if (shared) for (const w of index.byKey.get(key) ?? []) add(w, false, true);
  if (!shared && own && !found.size) add({ session_id: own, session_key: key, store }, false, false);
  // A Map also visits what is added to it on the way.
  for (const [id, parent] of found) for (const w of index.byPrevious.get(id) ?? []) add(w, parent.helper, parent.windowed);
  const keys = new Set([key, ...[...found.values()].filter((s) => !shared || s.key === key).map((s) => `${s.key}:run:${s.id}`)].filter(Boolean));
  for (const starter of keys) {
    for (const w of index.byStarter.get(starter) ?? []) {
      if (found.has(w.session_id) || (shared && starter === key && (w.created_at < start - 1000 || w.created_at > end + 1000))) continue;
      add(w, true, false);
      keys.add(w.session_key);
    }
  }
  return [...found.values()];
}

// The conversations of a helper that is no longer listed: archived, or known only by a kept total.
function keptIds(store, key) {
  return [...new Set([...archivesByKey(store).get(key) ?? [], ...sourcesOf(store).byKey.get(key) ?? []].map((r) => r.session_id).filter(Boolean))];
}

// How many helpers a conversation started, by the tool counts OpenClaw keeps. Null when it kept none.
function helpersStarted(store, session) {
  const sources = sourcesOf(store).bySession.get(session);
  if (!hasTable(store, 'session_usage_tools') || !sources) return null;
  return sources.reduce((n, s) => n + store.sql("select coalesce(sum(calls), 0) n from session_usage_tools where source_id = ? and tool = 'sessions_spawn'").get(s.source_id).n, 0);
}

// The totals OpenClaw keeps for each conversation, for when its text is gone.
function keptTotals(store, session, at, helper) {
  return (sourcesOf(store).bySession.get(session) ?? []).flatMap((s) => store.sql('select model, input, output, cache_read, cache_write, total_cost, missing_cost_entries, calls from session_usage_models where source_id = ? and calls > 0').all(s.source_id))
    .map((k, i) => ({ id: `${session}:total:${i}`, at, helper, model: k.model, input: k.input, output: k.output, cacheRead: k.cache_read, cacheWrite: k.cache_write, summed: k.calls > 1, count: k.calls, ...(k.missing_cost_entries === 0 ? { programTotal: k.total_cost } : {}) }));
}

function fromRunRecord(run, detail) {
  const u = detail.usage;
  if (!u) { run.missing ??= 'its conversation is gone and the run record has no token count'; return; }
  run.calls.push({ id: `${run.id}:total`, at: run.start, model: detail.model, input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_tokens, cacheWrite: u.cache_write_tokens, summed: true, count: 1 });
}
