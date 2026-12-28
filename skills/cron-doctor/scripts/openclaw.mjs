// The scheduled jobs of OpenClaw as cron-doctor's audit sees them.
import { cronJobs, cronRuns, openState, parse, reasonOf } from '../../../lib/openclaw-runs.mjs';
import { describeCron, describeEvery, localZone, parseCron, span } from './schedule.mjs';
import { exitWords, readsLikeError, sameCommand } from './words.mjs';

const DAY = 86_400_000;
const GRACE = 10 * 60_000;
const OLD_MARK = 3 * DAY;
const QUIET = /^(NO_REPLY|HEARTBEAT_OK)$/i;
const SAID_NOTHING = ['empty', 'silent', 'heartbeat'];

function planOf(schedule = {}) {
  if (schedule.kind === 'every' && schedule.everyMs > 0) return { every: schedule.everyMs, words: describeEvery(schedule.everyMs) };
  if (schedule.kind === 'cron') {
    const cron = parseCron(schedule.expr);
    const zone = schedule.tz || localZone();
    return cron ? { cron, zone, words: describeCron(cron, zone) } : { words: `\`${schedule.expr}\` ${zone}` };
  }
  if (schedule.kind === 'at') return { once: Date.parse(schedule.at), words: 'once' };
  return { words: 'not by the clock' };
}

function whyFailed(row, detail) {
  const code = detail.diagnostics?.entries?.find((entry) => entry.exitCode > 0)?.exitCode;
  return detail.status !== 'ok' && code ? exitWords(code) : reasonOf(detail, row);
}

function toRun({ row, detail, outcome, start, end }) {
  const run = { start, end, state: { failed: 'failed', running: 'running', skipped: 'skipped' }[outcome] ?? 'ok' };
  if (outcome === 'failed' && detail.status !== 'ok') return { ...run, state: 'failed', why: whyFailed(row, detail) };
  if (run.state !== 'ok' && outcome !== 'failed') return run;
  run.state = 'ok';
  const summary = String(detail.summary ?? '').trim();
  if (outcome === 'failed') run.doubt = { kind: 'lost', text: 'its message did not arrive' };
  else if (outcome === 'unknown' || outcome === 'unrecognized') return { ...run, state: 'unknown' };
  else if (readsLikeError(summary)) run.doubt = { kind: 'error', text: 'its result reads like an error message' };
  else if (outcome === 'delivery unknown') run.doubt = { kind: 'unsure', text: 'OpenClaw could not tell whether its message arrived' };
  const sent = detail.delivered === true || detail.delivery?.messageToolSentTo?.length > 0;
  run.quiet = outcome === 'not started' || (!sent && (!summary || QUIET.test(summary) || SAID_NOTHING.includes(detail.deliverySuppressionReason)));
  run.checkedOnly = outcome === 'not started';
  run.partFailed = Boolean(detail.diagnostics?.entries?.some((entry) => entry.severity === 'error' || entry.exitCode > 0));
  return run;
}

function keyOf(job) {
  const { payload = {}, delivery = {} } = job;
  const target = [delivery.mode && delivery.mode !== 'none' ? [delivery.mode, delivery.channel, delivery.to] : [], job.agentId ?? ''];
  if (payload.kind === 'command' && Array.isArray(payload.argv)) return JSON.stringify([sameCommand(payload.argv), ...target]);
  if (payload.kind === 'agentTurn' && payload.message) return JSON.stringify([payload.message.replace(/\s+/g, ' ').trim(), payload.model ?? '', ...target]);
  return null;
}

function fromState(state) {
  if (!state.lastRunAtMs || !state.lastRunStatus) return [];
  const run = { start: state.lastRunAtMs, end: state.lastRunAtMs + (state.lastDurationMs ?? 0) };
  if (state.lastRunStatus === 'error') return [{ ...run, state: 'failed', why: 'ended with an error' }];
  if (state.lastRunStatus !== 'ok') return [{ ...run, state: state.lastRunStatus === 'skipped' ? 'skipped' : 'unknown' }];
  return [{ ...run, state: 'ok', ...(state.lastDeliveryStatus === 'not-delivered' && { doubt: { kind: 'lost', text: 'its message did not arrive' } }) }];
}

export async function readOpenClawJobs({ dir, now }) {
  const store = await openState(dir);
  if (!store) return null;
  try {
    const runs = new Map();
    for (const run of cronRuns(store, now - 60 * DAY, now + DAY)) {
      const id = run.row.source_id;
      if (!runs.has(id)) runs.set(id, []);
      runs.get(id).push(toRun(run));
    }
    const jobs = cronJobs(store).map(({ row, job }) => {
      const state = parse(row.state_json) ?? {};
      const plan = planOf(job.schedule);
      const enabled = (row.enabled ?? Number(job.enabled !== false)) !== 0;
      const own = (runs.get(row.job_id) ?? []).filter((run) => run.state !== 'running');
      const due = state.nextRunAtMs ?? null;
      const known = own.length ? own : fromState(state);
      const mark = state.runningAtMs ?? null;
      // OpenClaw can leave the mark of a run that broke off. It means nothing once the job has run again, or days later when no run is due.
      const old = mark !== null && (known.some((run) => run.start >= mark - 1000) || (now - mark > OLD_MARK && !(due !== null && due + GRACE < now)));
      const running = old ? null : mark;
      const noNext = enabled && !running && due === null && Boolean(plan.every || plan.cron) && (job.createdAtMs ?? 0) + GRACE < now;
      const once = plan.once !== undefined;
      return {
        program: 'OpenClaw', name: row.name, id: row.job_id, plan, schedule: plan.words, enabled, once,
        stopped: state.autoDisabled ? 'OpenClaw switched it off by itself after too many errors' : null,
        created: job.createdAtMs ?? null, runs: known, running, oldMark: old, underWay: running !== null || (runs.get(row.job_id) ?? []).length > 0, quietIsFine: String(row.declaration_key ?? '').startsWith('heartbeat:'), failedInARow: state.consecutiveErrors ?? 0,
        next: due, dueSince: enabled && !running && due !== null && due + GRACE < now ? due : null,
        noNext, facts: old && (noNext || !known.length) ? [`an old mark says that a run from ${span(now - mark)} ago has not ended`] : [],
        key: keyOf(job), command: job.payload?.argv?.join(' ') ?? '',
        see: `Read its last run: \`openclaw cron runs --id ${row.job_id} --limit 1\``,
      };
    });
    const late = jobs.filter((job) => job.dueSince !== null);
    const lastStart = Math.max(0, ...jobs.flatMap((job) => [job.running ?? 0, job.runs.at(-1)?.start ?? 0]));
    const silent = late.length > 0 && lastStart < Math.min(...late.map((job) => job.dueSince));
    if (silent) for (const job of late) job.schedulerDown = 'nothing in OpenClaw has started since; its gateway seems to be off';
    return { jobs, seen: runs.size > 0 };
  } finally { store.close(); }
}
