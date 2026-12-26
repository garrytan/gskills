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
  return { db, close() { db.close(); if (temp) fs.rmSync(temp, { recursive: true, force: true }); } };
}

const hasTable = (db, table) => db.prepare("select 1 from sqlite_master where type='table' and name=?").get(table) !== undefined;
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const BROKE_OFF = 'one of its calls broke off, and the log does not say what it cost';
const HELPER_GONE = 'the conversation of a helper is gone, and no total was kept';
const NO_SIGN_IN = 'could not sign in to the model';
const STARTED = /"status\\*":\\*"accepted\\*",\\*"childSessionKey\\*":\\*"(agent:[^"\\]+)/g;
const QUIET = /^(NO_REPLY|HEARTBEAT_OK)$/i;

function readEvent(row) {
  if (row.event_json) return parse(row.event_json);
  if (row.event_zstd && zlib.zstdDecompressSync) return parse(zlib.zstdDecompressSync(row.event_zstd).toString('utf8'));
  return undefined;
}

// OpenClaw packs a conversation it clears, a helper's soon after it ends, into an archive in the same database.
function eventsOf(db, session) {
  const rows = db.prepare('select event_json, event_zstd, message_role from transcript_events where session_id = ? order by seq').all(session);
  if (rows.length || !hasTable(db, 'session_transcript_archives')) return rows;
  return db.prepare('select encoding, archive_blob from session_transcript_archives where session_id = ? order by created_at').all(session).flatMap((a) => {
    if (a.encoding === 'zstd' && !zlib.zstdDecompressSync) return [{ event_zstd: a.archive_blob, message_role: 'assistant' }];
    const text = Buffer.from(a.encoding === 'zstd' ? zlib.zstdDecompressSync(a.archive_blob) : a.archive_blob).toString('utf8');
    return text.split('\n').filter(Boolean).map((line) => ({ event_json: line }));
  });
}

function toCall(event, sessionId, helper) {
  const m = event.message;
  const u = m.usage ?? {};
  const cost = u.cost ?? {};
  const billed = cost.totalOrigin === 'provider-billed' && Number.isFinite(cost.total);
  const parts = (cost.input ?? 0) + (cost.output ?? 0) + (cost.cacheRead ?? 0) + (cost.cacheWrite ?? 0);
  const share = parts > 0 ? cost.total / parts : 0;
  return {
    id: m.responseId ?? `${sessionId}:${event.id ?? event.timestamp}`, at: Date.parse(event.timestamp), model: m.model, provider: m.provider, helper,
    input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cacheWrite1h: u.cacheWrite1h,
    reported: billed ? cost.total : undefined,
    reportedParts: billed && parts > 0 ? { output: (cost.output ?? 0) * share, input: cost.total - (cost.output ?? 0) * share } : undefined,
    programCost: billed ? undefined : cost.total,
    viaCli: /-cli$/.test(m.provider ?? ''),
    // A call the provider refused costs nothing. One that broke off on the way may have been charged, and nobody knows how much.
    lost: u.usageReport?.state === 'unavailable' || m.usageReport?.state === 'unavailable' || (['error', 'aborted'].includes(m.stopReason) && !u.totalTokens && !/^\d{3}$/.test(String(m.errorCode ?? ''))),
  };
}

function reasonOf(detail, status) {
  const text = `${detail.error ?? ''} ${detail.errorReason ?? ''}`.toLowerCase();
  if (detail.status === 'ok' && detail.deliveryError) return 'could not deliver its message';
  if (/timed? ?out|timeout/.test(text)) return 'timed out';
  if (/restart|interrupt|abort/.test(text) || status === 'lost') return 'was interrupted';
  if (/not logged in|auth|unauthori|api key|forbidden/.test(text)) return NO_SIGN_IN;
  if (/rate.?limit|overload|429|quota/.test(text)) return 'was refused by the provider (too many requests)';
  if (/model/.test(text)) return 'was refused by the provider (model)';
  return 'ended with an error';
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
    if (!hasTable(state.db, 'task_runs') || !hasTable(state.db, 'cron_jobs')) throw new Error(`${stateFile} has no run history this version can read. Update OpenClaw and run this again.`);
    for (const row of state.db.prepare('select job_id, name, job_json from cron_jobs').all()) {
      const job = parse(row.job_json) ?? {};
      jobs.set(row.job_id, { id: row.job_id, name: row.name, command: ['command', 'script'].includes(job.payload?.kind), shared: /^(main|session:|current)/.test(job.sessionTarget ?? ''), noDelivery: (job.delivery?.mode ?? 'none') === 'none' });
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
      if (['queued', 'running'].includes(row.status)) { running += 1; continue; }
      if (detail.status === 'skipped') { skipped += 1; continue; }
      const job = jobs.get(row.source_id) ?? { id: row.source_id, name: `deleted job ${row.source_id.slice(0, 8)}`, noDelivery: false };
      jobs.set(row.source_id, job);
      const start = row.started_at ?? row.created_at;
      const end = row.ended_at ?? start;
      const ok = detail.status === 'ok' && row.status === 'succeeded';
      const run = { program: 'OpenClaw', job: row.source_id, id: row.run_id ?? row.task_id, start, end, ok, failure: ok ? null : reasonOf(detail, row.status), calls: [], tools: null, text: null, missing: null,
        delivered: detail.delivered === true ? true : detail.deliveryStatus === 'unknown' ? null : false, quiet: Boolean(detail.deliverySuppressionReason) };
      runs.push(run);
      if (job.command) { run.command = true; continue; }
      const store = agents.get(row.agent_id ?? 'main') ?? (agents.size === 1 ? [...agents.values()][0] : null);
      const key = row.child_session_key ?? '';
      const own = detail.sessionId ?? key.match(/:run:([0-9a-f-]{36})$/)?.[1] ?? null;
      const sessions = store ? findSessions(store, agents, { own, key, start, end, shared: job.shared || !key.includes(':cron:') }) : [];
      let seen = 0;
      for (const s of sessions) {
        let waiting = false;
        let read = 0;
        let unread = false;
        const from = run.calls.length;
        for (const event of eventsOf(s.db, s.id)) {
          const e = readEvent(event);
          if (e === undefined) { if (event.message_role === 'assistant') unread = true; if (event.event_zstd) unreadable = true; continue; }
          if (!e || e.type !== 'message' || !e.message) continue;
          const at = Date.parse(e.timestamp);
          if (s.windowed && (at < start - 1000 || at > end + 1000)) continue;
          if ((e.message.toolName ?? e.message.details?.toolName) === 'sessions_spawn') {
            for (const [, k] of JSON.stringify(e.message).matchAll(STARTED)) {
              if (sessions.some((x) => x.key === k)) continue;
              const db = agents.get(k.split(':')[1])?.db;
              const ids = db ? keptIds(db, k) : [];
              sessions.push(...ids.map((id) => ({ id, key: k, db, helper: true, windowed: false })));
              if (!ids.length) run.missing = HELPER_GONE;
            }
          }
          if (e.message.role === 'user' && waiting) run.missing = BROKE_OFF;
          if (e.message.role === 'user' || e.message.role === 'toolResult') waiting = e.message.toolName !== 'sessions_yield';
          if (e.message.role === 'assistant') waiting = false;
          if (e.message.role === 'toolResult' && !e.message.isError && !s.helper) (run.tools ??= new Set()).add(e.message.toolName);
          if (e.message.role !== 'assistant' || e.message.provider === 'openclaw') continue;
          read += 1;
          run.tools ??= new Set();
          const call = toCall(e, s.id, s.helper);
          if (call.lost) run.missing = BROKE_OFF;
          run.calls.push(call);
          if (!s.helper) {
            const text = Array.isArray(e.message.content) ? e.message.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : e.message.content;
            if (typeof text === 'string') run.text = text.trim();
          }
        }
        if (waiting && (s.helper || !ok)) run.missing = BROKE_OFF;
        if (read && !unread) { if (!s.helper) seen += 1; continue; }
        run.calls.length = from;
        const totals = s.windowed ? [] : keptTotals(s.db, s.id, start, s.helper);
        run.calls.push(...totals);
        if (!totals.length && s.helper && !waiting) run.missing = HELPER_GONE;
      }
      if (!seen) {
        run.tools = null;
        if (!run.calls.some((c) => !c.helper)) fromRunRecord(run, detail);
        const spawned = store && own && !run.calls.some((c) => c.id === `${run.id}:total`) ? helpersStarted(store.db, own) : null;
        if (run.calls.length && (spawned === null || spawned > sessions.filter((s) => s.helper).length)) run.missing = 'its conversation is gone, so helpers it may have started are not counted';
        if (!ok && !seen && ['timed out', 'was interrupted'].includes(run.failure) && !/tool-execution/.test(detail.error ?? '')) run.missing = BROKE_OFF;
        if (!run.calls.length && run.failure === NO_SIGN_IN) run.missing = null;
      }
      run.text ??= typeof detail.summary === 'string' ? detail.summary.trim() : null;
      if (run.text !== null && QUIET.test(run.text)) run.quiet = true;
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
  const windows = [store, ...[...agents.values()].filter((a) => a !== store)].flatMap(({ db }) => db.prepare('select session_id, session_key, previous_session_id, reason, created_at, spawned_by, parent_session_key from session_windows').all().map((w) => ({ ...w, db })));
  const found = new Map();
  const add = (w, helper, windowed) => { if (!found.has(w.session_id)) found.set(w.session_id, { id: w.session_id, key: w.session_key, db: w.db, helper, windowed }); };
  if (shared) for (const w of windows) if (w.session_id === own || (key && w.session_key === key)) add(w, false, true);
  if (!shared) for (const w of windows) if (w.session_id === own) add(w, false, false);
  if (!shared && own && !found.size) add({ session_id: own, session_key: key, db: store.db }, false, false);
  for (let grew = true; grew;) {
    const before = found.size;
    for (const w of windows) {
      const parent = found.get(w.previous_session_id);
      if (parent && ['compaction', 'recovery', 'rollover'].includes(w.reason)) add(w, parent.helper, parent.windowed);
    }
    grew = found.size > before;
  }
  const keys = new Set([key, ...[...found.values()].filter((s) => !shared || s.key === key).map((s) => `${s.key}:run:${s.id}`)].filter(Boolean));
  for (let grew = true; grew;) {
    const before = found.size;
    for (const w of windows) {
      const starter = [w.spawned_by, w.parent_session_key].find((k) => k && keys.has(k));
      if (!starter || found.has(w.session_id) || (shared && starter === key && (w.created_at < start - 1000 || w.created_at > end + 1000))) continue;
      add(w, true, false);
      keys.add(w.session_key);
    }
    grew = found.size > before;
  }
  return [...found.values()];
}

// The conversations of a helper that is no longer listed: archived, or known only by a kept total.
function keptIds(db, key) {
  const ids = [];
  if (hasTable(db, 'session_transcript_archives')) ids.push(...db.prepare('select session_id from session_transcript_archives where session_key = ?').all(key));
  if (hasTable(db, 'session_usage_models')) ids.push(...db.prepare('select session_id from session_usage_sources where family_key = ?').all(key));
  return [...new Set(ids.map((r) => r.session_id))];
}

// How many helpers a conversation started, by the tool counts OpenClaw keeps. Null when it kept none.
function helpersStarted(db, session) {
  if (!hasTable(db, 'session_usage_tools') || !db.prepare('select 1 from session_usage_sources where session_id = ?').get(session)) return null;
  return db.prepare("select coalesce(sum(t.calls), 0) n from session_usage_tools t join session_usage_sources s on s.source_id = t.source_id where s.session_id = ? and t.tool = 'sessions_spawn'").get(session).n;
}

// The totals OpenClaw keeps for each conversation, for when its text is gone.
function keptTotals(db, session, at, helper) {
  if (!hasTable(db, 'session_usage_models')) return [];
  return db.prepare('select m.model, m.input, m.output, m.cache_read, m.cache_write, m.total_cost, m.missing_cost_entries, m.calls from session_usage_models m join session_usage_sources s on s.source_id = m.source_id where s.session_id = ? and m.calls > 0').all(session)
    .map((k, i) => ({ id: `${session}:total:${i}`, at, helper, model: k.model, input: k.input, output: k.output, cacheRead: k.cache_read, cacheWrite: k.cache_write, summed: k.calls > 1, count: k.calls, ...(k.missing_cost_entries === 0 ? { programTotal: k.total_cost } : {}) }));
}

function fromRunRecord(run, detail) {
  const u = detail.usage;
  if (!u) { run.missing ??= 'its conversation is gone and the run record has no token count'; return; }
  run.calls.push({ id: `${run.id}:total`, at: run.start, model: detail.model, input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_tokens, cacheWrite: u.cache_write_tokens, summed: true, count: 1 });
}
