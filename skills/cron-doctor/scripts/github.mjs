// The scheduled workflows of a GitHub repository, read with the person's own `gh` sign-in. Every request only reads.
import { execFile } from 'node:child_process';
import { describeCron, parseCron, plannedAfter, plannedBefore, plannedBetween } from './schedule.mjs';

const HOUR = 3_600_000;
const FAILED = ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'stale'];
const WHY = { failure: 'ended red', cancelled: 'was cancelled before it finished', timed_out: 'timed out', startup_failure: 'could not start, often because of a mistake in the workflow file', action_required: 'waits for an approval', stale: 'was given up by GitHub' };
const RUNS = '{total: .total_count, runs: [.workflow_runs[] | {id, start: .created_at, begun: .run_started_at, end: .updated_at, status, conclusion, url: .html_url}]}';
const PARTS = '[.jobs[] | {name, conclusion, step: ([.steps[]? | select(.conclusion == "failure" or .conclusion == "timed_out") | .name][0])}]';

let busy = 0;
const waiting = [];
async function gh(args) {
  if (busy >= 8) await new Promise((resolve) => waiting.push(resolve));
  busy += 1;
  try {
    return await new Promise((resolve, reject) => execFile('gh', args, { timeout: 60_000, maxBuffer: 64 << 20 }, (error, out, err) => {
      if (!error) return resolve(out);
      reject(Object.assign(new Error(/HTTP (\d+)/.exec(err)?.[0] ?? 'no answer'), { missing: error.code === 'ENOENT', signedOut: /gh auth login|HTTP 401/.test(err), status: Number(/HTTP (\d+)/.exec(err)?.[1]) || null }));
    }));
  } finally { busy -= 1; waiting.shift()?.(); }
}
const read = async (path, filter) => JSON.parse(await gh(['api', '--method', 'GET', path, ...(filter ? ['--jq', filter] : [])]));

// The cron lines under `on: schedule:`; a workflow file can hold other cron-like text.
export function schedulesIn(yaml) {
  const lines = yaml.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'));
  const from = lines.findIndex((line) => /^(on|"on"|'on')\s*:/.test(line));
  if (from < 0) return [];
  const length = lines.slice(from + 1).findIndex((line) => /^\S/.test(line) && !line.startsWith('-'));
  const block = lines.slice(from, length < 0 ? undefined : from + 1 + length);
  const start = block.findIndex((line) => /(^|[\s{])["']?schedule["']?\s*:/.test(line));
  if (start < 0) return [];
  const indent = block[start].search(/\S/);
  const more = block.slice(start + 1);
  const end = more.findIndex((line) => { const own = line.search(/\S/); return own < indent || (own === indent && !line.trim().startsWith('-')); });
  const text = [block[start].slice(block[start].indexOf('schedule')), ...(end < 0 ? more : more.slice(0, end))].join('\n');
  return [...text.matchAll(/cron["']?\s*:\s*(?:"([^"]*)"|'([^']*)'|([^#\n}]+))([^]*?)(?=cron["']?\s*:|$)/g)].map((found) => ({ expr: (found[1] ?? found[2] ?? found[3]).trim(), zone: /timezone["']?\s*:\s*["']?([\w/+-]+)/.exec(found[4])?.[1] ?? 'UTC' }));
}

function planOf(schedules) {
  const plans = schedules.map(({ expr, zone }) => ({ cron: parseCron(expr), zone, expr }));
  const known = plans.every((plan) => plan.cron);
  const words = plans.length > 3 ? `${plans.length} planned times` : plans.map((plan) => (plan.cron ? describeCron(plan.cron, plan.zone) : `\`${plan.expr}\``)).join('; ');
  return { known, words,
    before: (time) => Math.max(...plans.map((plan) => plannedBefore(plan, time) ?? 0)) || null,
    after: (time) => Math.min(...plans.map((plan) => plannedAfter(plan, time) ?? Infinity)),
    between: (from, to) => [...new Set(plans.flatMap((plan) => plannedBetween(plan, from, to)))].length };
}

const toRun = (run) => ({ id: run.id, url: run.url, start: Date.parse(run.start), end: Date.parse(run.end), state: run.status !== 'completed' ? 'running' : run.conclusion === 'success' ? 'ok' : FAILED.includes(run.conclusion) ? 'failed' : run.conclusion === 'skipped' ? 'skipped' : 'unknown', cancelled: run.conclusion === 'cancelled', why: WHY[run.conclusion] });

async function badPart(repo, run) {
  const parts = [];
  for (let page = 1; page <= 5; page += 1) {
    const found = await read(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100&page=${page}`, PARTS);
    parts.push(...found);
    if (found.length < 100) break;
  }
  const bad = parts.filter((part) => ['failure', 'timed_out'].includes(part.conclusion));
  return bad.length ? { count: bad.length, name: bad[0].name, step: bad[0].step } : null;
}

async function readWorkflow({ repo, workflow, file, now }) {
  const off = workflow.state !== 'active';
  const base = `repos/${repo}/actions/workflows/${workflow.id}/runs?event=schedule`;
  const page = await read(`${base}&per_page=100`, RUNS);
  const runs = page.runs.map(toRun).filter((run) => run.state !== 'running').sort((a, b) => a.start - b.start);
  const plan = planOf(file.schedules);
  const changed = Math.max(Date.parse(workflow.created_at) || 0, file.changed ?? 0);
  let olderOk = null;
  if (runs.length && !runs.some((run) => run.state === 'ok') && page.total > page.runs.length) olderOk = (await read(`${base}&status=success&per_page=1`, RUNS)).runs.map(toRun)[0]?.start ?? null;
  const last = runs.at(-1);
  if (!off && last?.state === 'failed') last.part = await badPart(repo, last).catch(() => null);
  if (!off && last?.state === 'ok') {
    const part = await badPart(repo, last).catch(() => null);
    if (part) last.doubt = { kind: 'part', text: 'the run is green, but a part of it failed', part };
  }
  const active = page.runs.some((run) => run.status !== 'completed');
  let dueSince = null;
  let neverSeen = null;
  const facts = [];
  if (!off && plan.known && !active) {
    const next = plan.after(now);
    const period = plan.after(next) - next;
    const due = plan.before(now - Math.min(24 * HOUR, Math.max(2 * HOUR, period)));
    if (due && (last?.start ?? 0) < due && (changed < due || (last && now - last.start > 3 * period + 24 * HOUR))) { if (last) dueSince = due; else neverSeen = due; }
    const from = Math.max(changed, runs[0]?.start ?? now) - 1;
    const planned = plan.between(from, now - 2 * HOUR);
    const started = runs.filter((run) => run.start >= from).length;
    if (planned >= 20 && started < planned / 2) facts.push(`GitHub started only ${started} of about ${planned} planned runs`);
    const waits = runs.slice(-10).filter((run) => run.start > changed).map((run) => run.start - plan.before(run.start)).sort((a, b) => a - b);
    const wait = waits[Math.floor(waits.length / 2)];
    if (waits.length && period > 6 * HOUR && wait > 3 * HOUR && wait <= 24 * HOUR) facts.push(`it starts about ${Math.round(wait / HOUR)} h later than planned, which GitHub does when it is busy`);
  }
  return {
    program: 'GitHub Actions', repo, name: workflow.name, file: workflow.path.split('/').at(-1), plan: {}, schedule: plan.words, created: Date.parse(workflow.created_at) || null, runs, olderOk, total: page.total,
    enabled: !off, stopped: workflow.state === 'disabled_inactivity' ? 'GitHub switched it off because nothing had changed in the repository for 60 days' : null,
    wake: `Switch it on again: \`gh workflow enable ${workflow.path.split('/').at(-1)} --repo ${repo}\``, next: plan.known ? plan.after(now) : null, dueSince, neverSeen, facts, command: '', key: null,
    see: last?.url ? `Open [the last run](${last.url})` : `Open [its page](https://github.com/${repo}/actions/workflows/${workflow.path.split('/').at(-1)})`,
  };
}

function cannot(error) {
  if (error.missing) return 'needs the program `gh`, signed in to GitHub';
  if (error.signedOut) return '`gh` is not signed in to GitHub';
  if (error.status === 404) return 'not found, or this GitHub sign-in may not see it';
  return `GitHub gave no usable answer (${error.message})`;
}

export function readGitHub({ repos, now }) {
  return Promise.all(repos.map(async (repo) => {
    try {
      const workflows = [];
      for (let page = 1; ; page += 1) {
        const found = await read(`repos/${repo}/actions/workflows?per_page=100&page=${page}`, '[.workflows[] | {id, name, path, state, created_at}]');
        workflows.push(...found.filter((workflow) => workflow.path.startsWith('.github/workflows/') && workflow.state !== 'deleted'));
        if (found.length < 100) break;
      }
      if (!workflows.length) return { repo, jobs: [] };
      const [owner, name] = repo.split('/');
      const each = (make) => workflows.map((workflow, index) => make(JSON.stringify(workflow.path), JSON.stringify(`HEAD:${workflow.path}`), index)).join(' ');
      const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${each((_, at, index) => `f${index}: object(expression: ${at}) { ... on Blob { text } }`)} defaultBranchRef { target { ... on Commit { ${each((path, _, index) => `h${index}: history(first: 1, path: ${path}) { nodes { committedDate } }`)} } } } } }`;
      const answer = JSON.parse(await gh(['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`])).data.repository;
      const planned = workflows.map((workflow, index) => ({ workflow, file: { schedules: schedulesIn(answer[`f${index}`]?.text ?? ''), changed: Date.parse(answer.defaultBranchRef?.target[`h${index}`]?.nodes[0]?.committedDate) || null } })).filter(({ file }) => file.schedules.length);
      return { repo, jobs: await Promise.all(planned.map((entry) => readWorkflow({ repo, ...entry, now }))) };
    } catch (error) { return { repo, jobs: [], problem: cannot(error) }; }
  }));
}
