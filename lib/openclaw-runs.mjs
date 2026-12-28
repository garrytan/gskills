// Reads the scheduled jobs of OpenClaw and how their runs ended, from its own database, without changing it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function openStore(file) {
  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { throw new Error('OpenClaw keeps its history in SQLite: run this with Node.js 22.13 or newer'); }
  let temp = null;
  let target = file;
  if (fs.existsSync(`${file}-wal`)) {
    // Without its -shm file SQLite would have to create one, so read a copy instead.
    if (!fs.existsSync(`${file}-shm`)) {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-runs-'));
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

export const hasTable = (store, table) => store.once(`table ${table}`, () => store.sql("select 1 from sqlite_master where type='table' and name=?").get(table) !== undefined);

export const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
export const NO_SIGN_IN = 'could not sign in to the model';
export const RUN_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out', 'lost'];
const AGENT_STATES = [undefined, 'ok', 'error', 'skipped'];

export function reasonOf(detail, { status, error }) {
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
export function outcomeOf(row, detail) {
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

export async function openState(dir) {
  const file = path.join(dir, 'state', 'openclaw.sqlite');
  if (!fs.existsSync(file)) return null;
  const state = await openStore(file);
  if (hasTable(state, 'task_runs') && hasTable(state, 'cron_jobs')) return state;
  state.close();
  throw new Error(`${file} has no run history this version can read. Update OpenClaw and run this again.`);
}

export const cronJobs = (state) => state.sql('select * from cron_jobs').all().map((row) => ({ row, job: parse(row.job_json) ?? {} }));

// Every run of the period, oldest first, with how it ended.
export function* cronRuns(state, since, until) {
  const rows = state.sql("select * from task_runs where runtime = 'cron' and source_id is not null and coalesce(started_at, created_at) >= ? and coalesce(started_at, created_at) < ? order by coalesce(started_at, created_at)");
  for (const row of rows.iterate(since, until)) {
    const detail = parse(row.detail_json) ?? {};
    const start = row.started_at ?? row.created_at;
    yield { row, detail, outcome: outcomeOf(row, detail), start, end: row.ended_at ?? start };
  }
}
