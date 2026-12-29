// Finds the scheduled jobs of this computer, of OpenClaw and of GitHub repositories, and says which really work. Read-only, and no model is asked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readGitHub } from './github.mjs';
import { readCrontabs, readRunLogs, readTimers } from './local.mjs';
import { readOpenClawJobs } from './openclaw.mjs';
import { plannedBetween, span } from './schedule.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RECENT = 20;
const STUCK = 6 * HOUR;
const SHORT_LIST = 15;

// In the order the table shows them.
const STATES = {
  stopped: { label: 'stopped', group: 'problem' },
  stuck: { label: 'stuck', group: 'problem' },
  fails: { label: 'fails', group: 'problem' },
  'ok-but': { label: 'says ok, but', group: 'problem' },
  'failed-once': { label: 'failed last time', group: 'problem' },
  'often-fails': { label: 'often fails', group: 'problem' },
  silenced: { label: 'went silent', group: 'problem' },
  twice: { label: 'runs twice', group: 'problem' },
  system: { label: 'fails, part of the system', group: 'look' },
  nothing: { label: 'nothing comes out', group: 'look' },
  'too-few': { label: 'runs too rarely', group: 'look' },
  unknown: { label: 'not known', group: 'unknown' },
  works: { label: 'works', group: 'fine' },
  waiting: { label: 'first run to come', group: 'fine' },
  off: { label: 'switched off', group: 'off' },
  finished: { label: 'done, ran once', group: 'off' },
  'no-schedule': { label: 'no schedule found', group: 'off' },
};
const ORDER = Object.keys(STATES);

const START = {
  OpenClaw: { what: "OpenClaw's gateway, which starts its jobs, seems to be off", how: 'Start it with `openclaw gateway start`, or with `openclaw gateway run` if it is not set up as a service. `openclaw gateway status` says how it is doing.' },
  crontab: { what: 'cron, the program behind crontab, is not running on this computer', how: 'Start it with `sudo systemctl enable --now cron` (`crond` on Fedora and Red Hat).' },
};

// On a long list, each of these becomes one line under the table: there is nothing to say about a single one.
const LINES = [
  { is: (row) => row.state === 'nothing', text: (n) => `${n === 1 ? 'job has' : 'jobs have'} always ended without an error and without any result`, note: () => 'That is right for a job that only speaks up when something is wrong.' },
  { is: (row) => row.state === 'unknown' && row.job.crontab, text: (n) => `crontab ${n === 1 ? 'job' : 'jobs'} with no result to go by`, note: (n) => `cron keeps none; the skill \`cron-retrofit\` gives ${n === 1 ? 'it' : 'them'} a run log.` },
  { is: (row) => row.state === 'no-schedule', date: true, text: (n) => `${n === 1 ? 'job is' : 'jobs are'} known only from a run log, with no schedule found` },
];

const day = (time) => new Date(time).toISOString().slice(0, 10);
const ago = (time, now) => `${span(now - time)} ago`;
const times = (count) => (count === 1 ? 'once' : count === 2 ? 'twice' : `${count} times`);
const sentence = (text) => `${text[0].toUpperCase()}${text.slice(1)}.`;

function sameTime(a, b, now) {
  if (a.plan.every && a.plan.every === b.plan.every) return true;
  if (!a.plan.cron || !b.plan.cron) return false;
  const [first, second] = [a, b].map((job) => plannedBetween(job.plan, now, now + 32 * DAY, 500));
  return first.some((time) => second.includes(time));
}

function markTwins(jobs, now) {
  const seen = new Map();
  for (const job of jobs.filter((one) => one.enabled && one.key)) {
    const twin = (seen.get(job.key) ?? []).find((other) => sameTime(job, other, now));
    if (twin) job.twin = twin;
    seen.set(job.key, [...(seen.get(job.key) ?? []), job]);
  }
}

function partWords(part, names) {
  if (!names) return part.count === 1 ? 'one part of it' : `${part.count} parts of it`;
  return `${part.count === 1 ? 'the part' : `${part.count} parts, first`} "${part.name}"${part.step ? ` at the step "${part.step}"` : ''}`;
}

// A job that usually had something to say, and then stopped having it. A pause has to be longer than any before it, and longer than a day.
function wentSilent(spoke, now) {
  const at = spoke.findLastIndex((run) => !run.quiet);
  const before = spoke.slice(0, at + 1);
  const silent = spoke.length - before.length;
  const said = before.filter((run) => !run.quiet).length;
  if (said < 2 || said * 2 < before.length || now - before[at].start < DAY || spoke.slice(at + 1).some((run) => run.checkedOnly)) return null;
  let pause = 0;
  let longest = 0;
  for (const run of before) { pause = run.quiet ? pause + 1 : 0; longest = Math.max(longest, pause); }
  return silent >= Math.max(3, 2 * longest + 1) ? { silent, said, of: before.length, last: before[at].start } : null;
}

// The scheduler that has to run for this job to start.
const startOf = (job) => (job.program === 'OpenClaw' ? 'OpenClaw' : 'crontab');

export function judge(job, { now, names = true }) {
  const runs = job.runs.filter((run) => run.state === 'ok' || run.state === 'failed');
  const last = runs.at(-1);
  const newest = job.runs.at(-1);
  const recent = runs.slice(-RECENT);
  const bad = recent.filter((run) => run.state === 'failed');
  const tail = runs.length - 1 - runs.findLastIndex((run) => run.state !== 'failed');
  const streak = last?.state === 'failed' ? Math.max(tail, job.failedInARow ?? 0) : 0;
  const cancelled = runs.slice(-streak || runs.length).filter((run) => run.cancelled).length;
  const worked = runs.findLast((run) => run.state === 'ok' && !run.doubt);
  const lastWorked = worked?.start ?? job.olderOk ?? null;
  const facts = [...(job.facts ?? [])];
  const answer = (state, saw, step = '') => ({ job, state, lastRun: newest?.start ?? null, lastWorked, saw: [saw, ...facts.map(sentence)].filter(Boolean).join(' '), step: names ? step : step.replace(/: `[^`]*`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') });
  const twin = job.twin ? `it does the same as ${job.twin.label} at the same time` : null;
  const other = (text) => { if (text) facts.push(text); };

  if (job.stopped) return answer('stopped', sentence(job.stopped), job.wake ?? job.see);
  if (job.removed) return answer('off', `Its schedule was removed on ${day(job.removed)}.`);
  if (!job.enabled) return job.once && last?.state === 'ok' ? answer('finished', '') : answer('off', '', 'None, if that is meant.');
  if (job.once && !job.dueSince && last?.state === 'ok' && !last.doubt) return answer('finished', '');
  if (job.gone) return answer('fails', sentence(job.gone), 'Correct the path in its schedule, or remove the line.');
  if (job.running && now - job.running > STUCK) return answer('stuck', `Its run from ${ago(job.running, now)} has not ended.`, job.see);
  if (job.asleep) return answer('stopped', sentence(job.asleep), job.wake);
  if (job.noSchedule) return answer('no-schedule', streak ? 'Its last run failed.' : '', 'None, if it was given up. Otherwise give it a schedule again.');
  if (job.dueSince || job.neverSeen || job.noNext || job.schedulerDown) {
    const due = job.dueSince ?? job.neverSeen;
    if (streak) other(`${streak === 1 ? 'its last run' : `its last ${streak} runs`} failed`);
    else if (last?.doubt) other(`and before that: ${last.doubt.text}`);
    const saw = [due ? `It should have run ${ago(due, now)} and did not${newest ? '' : '; no earlier run is known'}` : job.noNext ? 'It has no next run planned' : null, job.schedulerDown].filter(Boolean).map(sentence).join(' ');
    const step = job.schedulerDown ? START[startOf(job)].how : job.program === 'OpenClaw' ? 'Look at its schedule: `openclaw cron list`' : job.program === 'GitHub Actions' ? job.see : 'Check that its schedule still exists and that the computer was on.';
    return { ...answer('stopped', saw, step), waits: job.schedulerDown ? { due, failing: streak > 0 || Boolean(last?.doubt) } : null };
  }
  if (streak) {
    if (job.system) return answer('system', `It came with the operating system. Its last run ${last.why}.`, job.see);
    if (last.part) other(`what failed: ${partWords(last.part, names)}`);
    const before = runs.length - tail;
    if (streak > 1) return answer('fails', `Failed ${times(streak)} in a row${cancelled && cancelled < streak ? `, ${cancelled} of them cancelled` : ''}. The last run ${last.why}.`, job.see);
    return answer('failed-once', `The last run ${last.why}${before ? `; ${bad.length > 1 ? `${bad.length} of the last ${recent.length} failed` : before === 1 ? 'the one before it worked' : 'the ones before it worked'}` : '; it is the only one known'}.`, job.see);
  }
  if (last?.doubt && last.doubt.kind !== 'unsure') {
    const alike = recent.filter((run) => run.doubt?.kind === last.doubt.kind).length;
    other(twin);
    if (last.doubt.part) return answer('ok-but', `The run is green, but ${partWords(last.doubt.part, names)} failed.`, job.see);
    return answer('ok-but', `${sentence(last.doubt.text)} ${alike > 1 ? `It was so in ${alike} of the last ${recent.length} runs.` : ''}`.trim(), last.doubt.kind === 'lost' ? 'Check the address it sends to, and that the receiver is up.' : job.see);
  }
  if (bad.length >= 3 && bad.length * 4 >= recent.length && recent.slice(-5).some((run) => run.state === 'failed')) { other(twin); return answer('often-fails', `${bad.length} of the last ${recent.length} runs failed. The last one worked.`, job.program === 'GitHub Actions' && bad.at(-1).url ? `Open [its last failed run](${bad.at(-1).url})` : job.see); }
  if (twin) return answer('twice', sentence(twin), 'Keep one and switch the other off.');
  if (newest?.state === 'skipped' && job.runs.slice(-3).every((run) => run.state === 'skipped')) return answer('stopped', 'Its last runs were all skipped.', job.see);
  const spoke = runs.filter((run) => run.state === 'ok');
  if (spoke.length >= 3 && spoke.every((run) => run.quiet)) {
    if (job.quietIsFine) return answer('works', 'It had nothing to say, which is normal for a heartbeat.');
    if (spoke.some((run) => run.checkedOnly)) return answer('works', `Its check found nothing to do in any of the ${spoke.length} runs.`);
    return answer('nothing', `All ${spoke.length} runs ended without an error and without any result.`, 'None, if it should stay silent. Otherwise check what it is meant to produce.');
  }
  const hush = !job.quietIsFine && wentSilent(spoke, now);
  if (hush) return { ...answer('silenced', `Its last ${hush.silent} runs ended without an error and without any result. Before that, ${hush.said === hush.of ? `all ${hush.of}` : `${hush.said} of ${hush.of}`} had one.`, job.see ?? 'Check what it is meant to produce.'), lastWorked: hush.last };
  if (spoke.length >= 3 && spoke.slice(-3).every((run) => run.partFailed)) other('a command inside it failed in each of the last 3 runs, though the run counts as ok');
  if (last?.doubt) return answer('unknown', sentence(last.doubt.text), 'Look whether the message is there.');
  if (last?.state === 'ok' && !(newest.state === 'unknown' && newest.start > last.start + 60_000)) {
    if (facts.some((fact) => /started only/.test(fact))) return answer('too-few', '', 'If every run matters, start it from something that keeps the time.');
    return answer('works', '');
  }
  if (newest?.state === 'unknown') return answer('unknown', job.crontab ? 'cron started it, but keeps no result.' : 'It ran, but nothing says how it ended.', job.crontab ? 'Give it a run log with the skill `cron-retrofit`.' : job.see);
  if (job.crontab) return answer('unknown', job.logHidden ? 'cron keeps no result, and this account cannot see when it started the job.' : 'cron keeps no result, and its log shows no start of this job.', 'Give it a run log with the skill `cron-retrofit`.');
  if (job.underWay) return answer('waiting', 'Its first run is under way.');
  if (job.next > now && !job.oldMark) return answer('waiting', `It has not had its first run yet; that is planned in ${span(job.next - now)}.`);
  return answer('unknown', 'No run is known.', job.see);
}

export async function audit({ now = Date.now(), repos = [], openclawDir, logs, readRuns, names = true, local = true }) {
  const jobs = [];
  const checked = [];
  const missed = [];
  const count = (list, shipped) => `${list.length}${shipped ? `, and ${shipped} that came with the system` : ''}`;
  if (local) {
    try {
      const found = await readOpenClawJobs({ dir: openclawDir, now });
      if (found) { jobs.push(...found.jobs); checked.push(`OpenClaw (${found.jobs.length})`); } else checked.push('OpenClaw (not found)');
    } catch (error) { missed.push(`OpenClaw: ${names ? error.message : 'its history could not be read'}`); }
    if (process.platform === 'win32') missed.push('the Windows Task Scheduler: this skill cannot read it');
    else {
      const cron = readCrontabs({ now });
      jobs.push(...cron.jobs);
      checked.push(`crontab (${count(cron.jobs, cron.shipped)})`);
    }
    const timers = process.platform === 'linux' ? readTimers({ now }) : null;
    if (timers) { jobs.push(...timers.jobs); checked.push(`systemd timers (${count(timers.jobs, timers.shipped)})`); }
    if (process.platform === 'darwin') missed.push('launchd, the scheduler of macOS: this skill cannot read it');
    const logged = readRunLogs({ dir: logs, readRuns, jobs, now });
    jobs.push(...logged);
    if (logged.length) checked.push(`run logs of other jobs (${logged.length})`);
    if (fs.existsSync(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'))) missed.push("Claude Code's own scheduled tasks: its logs do not say when a run was due or whether it worked");
  }
  const github = await readGitHub({ repos, now });
  github.forEach(({ repo, jobs: found, problem }, index) => {
    const label = names ? repo : `repository ${index + 1}`;
    if (problem) missed.push(`GitHub Actions in ${label}: ${problem}`);
    else checked.push(`GitHub Actions in ${label} (${found.length})`);
    jobs.push(...found);
  });
  if (!repos.length) missed.push('GitHub Actions: name a repository with `--repo OWNER/NAME`');
  const numbers = new Map();
  for (const job of jobs) {
    const at = job.repo ? `${job.program} ${repos.indexOf(job.repo)}` : job.program;
    numbers.set(at, (numbers.get(at) ?? 0) + 1);
    const place = job.line ? `${job.program} line ${job.line}` : job.repo ? `GitHub Actions in ${job.repo}` : job.program;
    const clean = String(job.name).replace(/[\s\p{Cc}]+/gu, ' ').replace(/[`*<>[\]]/g, '').trim().slice(0, 60) || 'without a name';
    const hidden = job.program.startsWith('/') ? 'a file in /etc' : job.program;
    job.label = names ? clean : job.line ? `${hidden} line ${job.line}` : job.repo ? `workflow ${numbers.get(at)} of repository ${repos.indexOf(job.repo) + 1}` : `${hidden} ${numbers.get(at)}`;
    job.place = names ? place : null;
  }
  markTwins(jobs, now);
  const rows = jobs.map((job) => judge(job, { now, names })).sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
  return { now, rows, checked, missed };
}

const group = (rows, name) => rows.filter((row) => STATES[row.state].group === name);
const listed = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

// A scheduler that is off stops all its jobs, so it is said once for all of them.
function offLine(rows, now, all) {
  const { what, how } = START[startOf(rows[0].job)];
  const names = (list) => listed(all || list.length <= 5 ? list.map((row) => row.job.label) : [...list.slice(0, 5).map((row) => row.job.label), `${list.length - 5} more`]);
  const due = Math.min(...rows.map((row) => row.waits.due ?? Infinity));
  const failing = rows.filter((row) => row.waits.failing);
  return `**${what}. ${rows.length} ${rows.length === 1 ? 'job waits' : 'jobs wait'} for it${due < Infinity ? `, the first for ${span(now - due)}` : ''}: ${names(rows)}.** ${how}${failing.length ? ` Not right even before that: ${names(failing)}.` : ''}`;
}

function headline(rows, other = '') {
  const problems = group(rows, 'problem');
  const silent = rows.filter((row) => row.state === 'nothing').length;
  const look = group(rows, 'look').length - silent;
  const unknown = group(rows, 'unknown').length;
  const live = rows.length - group(rows, 'off').length;
  if (!rows.length) return '**No scheduled jobs found in the places this looked.**';
  if (!live) return `**No ${other}scheduled job is switched on. ${rows.length} ${rows.length === 1 ? 'is' : 'are'} switched off, done or without a schedule.**`;
  const rest = [look && `${look} ${look === 1 ? 'is' : 'are'} worth a look`, silent && `${silent} ${silent === 1 ? 'has' : 'have'} always ended without any result`, unknown && `for ${unknown} nothing shows whether ${unknown === 1 ? 'it works' : 'they work'}`].filter(Boolean);
  const more = rest.length ? ` ${sentence(listed(rest))}` : '';
  if (problems.length) {
    const named = problems.slice(0, 5).map((row) => row.job.label);
    if (problems.length > 5) named.push(`${problems.length - 5} more`);
    return `**${problems.length} of ${live} ${other}scheduled ${live === 1 ? 'job needs' : `jobs ${problems.length === 1 ? 'needs' : 'need'}`} attention: ${listed(named)}.**${more}`;
  }
  if (rest.length) return `**No sign of trouble in ${live === 1 ? `the one ${other}scheduled job` : `the ${live} ${other}scheduled jobs`}, but not all is certain.**${more}`;
  return `**${live === 1 ? `The one ${other}scheduled job works` : `All ${live} ${other}scheduled jobs work`}, and nothing needs attention.**`;
}

const cell = (text) => String(text).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function toRow({ job, state, lastRun, lastWorked, saw, step }, now) {
  const kept = job.runs.filter((run) => run.state !== 'unknown').length;
  const none = state === 'waiting' || !job.runs.length ? '–' : !kept ? 'not known' : job.total !== undefined ? 'never' : `none in ${kept} ${kept === 1 ? 'run' : 'runs'}`;
  const what = [saw, step && (step.endsWith('.') ? `**Next:** ${step}` : `**Next:** ${step}.`)].filter(Boolean).join(' ');
  return `| ${[`**${job.label}**${job.place ? `, ${job.place}` : ''}, ${job.schedule}`, STATES[state].label, lastRun ? ago(lastRun, now) : 'none known', lastWorked ? ago(lastWorked, now) : none, what || '–'].map(cell).join(' | ')} |`;
}

function foldedLine({ text, note, date }, rows) {
  const named = rows.slice(0, 5).map((row) => `${row.job.label}${date && row.lastRun ? ` (last run ${day(row.lastRun)})` : ''}`);
  if (rows.length > 5) named.push(`${rows.length - 5} more`);
  return `- ${rows.length} ${text(rows.length)}: ${listed(named)}.${note ? ` ${note(rows.length)}` : ''} \`--all\` lists ${rows.length === 1 ? 'it' : 'them'}.`;
}

export function render({ now, rows, checked, missed }, { all = false, broken = false } = {}) {
  const waiting = rows.filter((row) => row.waits);
  const off = [...Map.groupBy(waiting, (row) => startOf(row.job)).values()];
  const others = rows.filter((row) => !row.waits);
  const short = all || others.length <= SHORT_LIST;
  const folded = broken || short ? [] : LINES.map((line) => [line, others.filter(line.is)]).filter(([, found]) => found.length);
  const inLine = new Set(folded.flatMap(([, found]) => found));
  const wanted = broken ? group(others, 'problem') : short ? others : others.filter((row) => !inLine.has(row) && ['problem', 'look', 'unknown'].includes(STATES[row.state].group));
  const left = others.filter((row) => !wanted.includes(row) && !inLine.has(row));
  const lines = [...off.flatMap((found) => [offLine(found, now, all), '']), ...(others.length || !off.length ? [headline(others, off.length ? 'other ' : ''), ''] : [])];
  if (wanted.length) lines.push('| Job | State | Last run | Last run that worked | What we saw, and the next step |', '|---|---|---|---|---|', ...wanted.map((row) => toRow(row, now)), '');
  if (folded.length) lines.push(...folded.map(([line, found]) => foldedLine(line, found)), '');
  if (left.length) {
    const counts = ORDER.map((state) => [left.filter((row) => row.state === state).length, STATES[state].label]).filter(([number]) => number);
    lines.push(`Not in the table: ${listed(counts.map(([number, label]) => `${number} × ${label}`))}. \`--all\` shows them too.`, '');
  }
  lines.push(`Checked on ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC: ${checked.join('; ') || 'nothing'}.`);
  if (missed.length) lines.push('', 'Not checked:', ...missed.map((text) => `- ${text}.`));
  if (rows.length) lines.push('', '"Works" means that the last run ended without an error and nothing here speaks against it. Whether its result is right, no log can say.');
  return lines.join('\n');
}

const iso = (time) => (time ? new Date(time).toISOString() : null);
const toJson = ({ now, rows, checked, missed }) => ({ checkedAt: iso(now), checked, notChecked: missed, jobs: rows.map(({ job, state, lastRun, lastWorked, saw, step }) => ({ job: job.label, ...(job.place && { place: job.place }), schedule: job.schedule, state, needsAttention: STATES[state].group === 'problem', lastRun: iso(lastRun), lastRunThatWorked: iso(lastWorked), runsSeen: job.runs.length, saw, nextStep: step })) });

export async function run(options) {
  const report = await audit(options);
  if (options.name) report.rows = report.rows.filter((row) => row.job.name.toLowerCase().includes(options.name.toLowerCase()));
  if (options.name && !report.rows.length) throw new Error(`no scheduled job matches --name ${JSON.stringify(options.name)}`);
  if (options.json) return JSON.stringify(toJson(options.broken ? { ...report, rows: group(report.rows, 'problem') } : report), null, 2);
  return render(report, options);
}
