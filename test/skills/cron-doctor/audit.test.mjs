// cron-doctor's own search for scheduled jobs, on made-up jobs and with made-up programs instead of crontab, systemctl and gh.
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REPO, run, tempDir } from '../../install/helpers.mjs';
import { audit, judge, render } from '../../../skills/cron-doctor/scripts/audit.mjs';
import { readRuns } from '../../../skills/cron-doctor/scripts/doctor.mjs';
import { schedulesIn } from '../../../skills/cron-doctor/scripts/github.mjs';
import { parseCrontab, readCrontabs } from '../../../skills/cron-doctor/scripts/local.mjs';
import { describeCron, parseCron, plannedAfter, plannedBefore, plannedBetween } from '../../../skills/cron-doctor/scripts/schedule.mjs';
import { commandName, readsLikeError, sameCommand } from '../../../skills/cron-doctor/scripts/words.mjs';

const SCRIPT = path.join(REPO, 'skills/cron-doctor/scripts/doctor.mjs');
const root = tempDir('cron-audit');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const realPath = process.env.PATH;
let home;
let bin;
let n = 0;

function program(name, body) { fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); }
beforeEach(() => {
  n += 1;
  home = path.join(root, `case-${n}`);
  bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  program('crontab', 'exit 1');
  for (const name of ['systemctl', 'journalctl', 'gh', 'rpm']) program(name, 'exit 1');
  program('dpkg-query', 'exit 0');
  process.env.PATH = `${bin}:/usr/bin:/bin`;
});
afterEach(() => { process.env.PATH = realPath; });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const cli = (...args) => run(process.execPath, [SCRIPT, ...args], { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
const json = (...args) => { const r = cli('--json', ...args); expect(r.stderr).toBe(''); expect(r.code ?? r.status).toBe(0); return JSON.parse(r.stdout); };
const find = (report, job) => report.jobs.find((one) => one.job === job);

function openclaw(jobs) {
  fs.mkdirSync(path.join(home, '.openclaw/state'), { recursive: true });
  const db = new DatabaseSync(path.join(home, '.openclaw/state/openclaw.sqlite'));
  db.exec(`create table cron_jobs (job_id text primary key, declaration_key text, name text, enabled integer, job_json text, state_json text);
    create table task_runs (task_id text primary key, runtime text, source_id text, status text, error text, created_at integer, started_at integer, ended_at integer, detail_json text)`);
  const now = Date.now();
  jobs.forEach(({ name, enabled = true, schedule = { kind: 'every', everyMs: HOUR }, payload, delivery = { mode: 'none' }, state = {}, runs = [], owner = null, job = {} }, at) => {
    const id = `id-of-${name}`;
    db.prepare('insert into cron_jobs values (?,?,?,?,?,?)').run(id, owner, name, enabled ? 1 : 0, JSON.stringify({ createdAtMs: now - 30 * DAY, schedule, payload: payload ?? { kind: 'command', argv: ['sh', '-lc', `do-${name} --key=PRIVATE-ARGUMENT`] }, delivery, ...job }), JSON.stringify({ nextRunAtMs: now + 30 * MIN, ...state }));
    runs.forEach(({ ago, ...detail }, index) => {
      const start = now - (ago ?? (runs.length - index) * HOUR);
      db.prepare('insert into task_runs values (?,?,?,?,?,?,?,?,?)').run(`${at}-${index}`, 'cron', id, detail.row ?? (detail.status === 'error' ? 'failed' : 'succeeded'), null, start, start, start + MIN, JSON.stringify({ status: 'ok', summary: 'made-up PRIVATE-RESULT', deliveryStatus: 'not-requested', ...detail }));
    });
  });
  db.close();
}
const good = {};
const failed = { status: 'error', error: 'PRIVATE-ERROR', diagnostics: { entries: [{ severity: 'error', exitCode: 127 }] } };

describe('OpenClaw', () => {
  test('tells working, failing, silent, lost, doubtful, stopped and switched-off jobs apart', () => {
    openclaw([
      { name: 'fine', runs: [good, good, good, good] },
      { name: 'broken', runs: [good, failed, failed, failed] },
      { name: 'once-bad', runs: [good, good, failed] },
      { name: 'shaky', runs: [good, failed, good, failed, good, failed, good] },
      { name: 'lost', delivery: { mode: 'webhook', to: 'https://example.com/PRIVATE' }, runs: [good, { row: 'failed', deliveryStatus: 'not-delivered', completionStatus: 'failed' }] },
      { name: 'hidden', runs: [{ summary: 'Error: token expired' }] },
      { name: 'silent', runs: [{ summary: null }, { summary: null }, { summary: 'NO_REPLY' }] },
      { name: 'beat', owner: 'heartbeat:main', runs: [{ summary: 'HEARTBEAT_OK' }, { summary: 'HEARTBEAT_OK' }, { summary: 'HEARTBEAT_OK' }] },
      { name: 'late', state: { nextRunAtMs: Date.now() - 5 * HOUR }, runs: [good] },
      { name: 'gave-up', enabled: false, state: { autoDisabled: { reason: 'PRIVATE' } }, runs: [failed] },
      { name: 'paused', enabled: false, runs: [failed] },
      { name: 'new', runs: [] },
      { name: 'hangs', state: { runningAtMs: Date.now() - 9 * HOUR }, runs: [{ ago: 10 * HOUR }] },
    ]);
    const report = json();
    expect(Object.fromEntries(report.jobs.map((job) => [job.job, job.state]))).toEqual({ fine: 'works', broken: 'fails', 'once-bad': 'failed-once', shaky: 'often-fails', lost: 'ok-but', hidden: 'ok-but', silent: 'nothing', beat: 'works', late: 'stopped', 'gave-up': 'stopped', paused: 'off', new: 'waiting', hangs: 'stuck' });
    expect(find(report, 'broken').saw).toBe('Failed 3 times in a row. The last run ended with exit code 127 (a command was not found).');
    expect(find(report, 'broken').nextStep).toBe('Read its last run: `openclaw cron runs --id id-of-broken --limit 1`');
    expect(Date.parse(find(report, 'lost').lastRunThatWorked)).toBeLessThan(Date.parse(find(report, 'lost').lastRun));
    expect(find(report, 'hidden').lastRunThatWorked).toBeNull();
    expect(find(report, 'late').saw).toBe('It should have run 5 h ago and did not.');
  });

  test('prints a table, problems first, without results, errors, addresses or arguments', () => {
    openclaw([{ name: 'fine | <b>`x`', runs: [good] }, { name: 'broken', runs: [failed, failed] }, { name: 'lost', delivery: { mode: 'webhook', to: 'https://example.com/PRIVATE' }, runs: [{ row: 'failed', deliveryStatus: 'not-delivered' }] }]);
    const { stdout } = cli('--all');
    expect(stdout.split('\n')[0]).toBe('**2 of 3 scheduled jobs need attention: broken and lost.**');
    const rows = stdout.split('\n').filter((line) => line.startsWith('| **'));
    expect(rows.map((row) => row.split(' | ')[1])).toEqual(['fails', 'says ok, but', 'works']);
    expect(rows[2]).toContain('**fine \\| bx**');
    expect(stdout + cli('--json').stdout).not.toContain('PRIVATE');
  });

  test('--no-names leaves out every name and id', () => {
    openclaw([{ name: 'secretname', runs: [failed, failed] }, { name: 'twinname', payload: { kind: 'command', argv: ['sh', '-lc', 'same'] }, runs: [good] }, { name: 'twinname2', payload: { kind: 'command', argv: ['sh', '-lc', 'same'] }, runs: [good] }]);
    for (const args of [['--no-names'], ['--no-names', '--json'], ['--no-names', '--all']]) {
      const { stdout } = cli(...args);
      expect(stdout).toContain('OpenClaw 1');
      expect(stdout).not.toMatch(/secretname|twinname|id-of/);
    }
  });

  test('the same job twice counts only at the same time and with the same receiver', () => {
    const payload = { kind: 'command', argv: ['sh', '-lc', 'same thing'] };
    const daily = (expr) => ({ kind: 'cron', expr, tz: 'UTC' });
    openclaw([
      { name: 'one', payload, schedule: daily('0 7 * * *'), runs: [good] },
      { name: 'two', payload, schedule: daily('0 7 * * 1'), runs: [good] },
      { name: 'other-time', payload, schedule: daily('0 8 * * *'), runs: [good] },
      { name: 'other-place', payload, schedule: daily('0 7 * * *'), delivery: { mode: 'webhook', to: 'https://example.com/b' }, runs: [good] },
    ]);
    expect(json().jobs.map((job) => [job.job, job.state])).toEqual([['two', 'twice'], ['one', 'works'], ['other-time', 'works'], ['other-place', 'works']]);
  });

  test('a job that used to have a result and went silent is told from one that seldom has any', () => {
    const days = (pattern) => [...pattern].map((c, i) => ({ ago: (pattern.length - i) * DAY - HOUR, summary: c === 'x' ? 'made-up' : null }));
    openclaw([
      { name: 'hushed', runs: days('xxxx...') },
      { name: 'gaps', runs: days('xx.xx...') },
      { name: 'longer-gaps', runs: days('xx..xx....') },
      { name: 'just-now', runs: days('xxxxx..') },
      { name: 'watcher', runs: days('x...x.....') },
      { name: 'an-hour', runs: Array.from({ length: 30 }, (_, i) => ({ ago: (30 - i) * 10 * MIN, summary: i < 20 ? 'made-up' : null })) },
      { name: 'no-work', runs: [...days('xxxx'), ...[1, 2, 3].map((i) => ({ ago: (4 - i) * HOUR, triggerFired: false, status: undefined }))].map((r, i) => (i < 4 ? { ...r, ago: r.ago + 3 * DAY } : r)) },
    ]);
    const report = json();
    expect(Object.fromEntries(report.jobs.map((job) => [job.job, job.state]))).toEqual({ hushed: 'silenced', gaps: 'silenced', 'longer-gaps': 'works', 'just-now': 'works', watcher: 'works', 'an-hour': 'works', 'no-work': 'works' });
    expect(find(report, 'hushed').saw).toBe('Its last 3 runs ended without an error and without any result. Before that, all 4 had one.');
    expect(Date.now() - Date.parse(find(report, 'hushed').lastRunThatWorked)).toBeGreaterThan(3 * DAY);
  });

  test('the mark of a run that broke off long ago is not a stuck job', () => {
    openclaw([
      { name: 'ran-again', state: { runningAtMs: Date.now() - 20 * HOUR }, runs: [good, good] },
      { name: 'not-due', state: { runningAtMs: Date.now() - 9 * DAY }, runs: [{ ago: 10 * DAY }] },
      { name: 'failing', state: { runningAtMs: Date.now() - 9 * DAY }, runs: [failed, failed] },
      { name: 'no-plan', state: { runningAtMs: Date.now() - 9 * DAY, nextRunAtMs: null }, runs: [{ ago: 10 * DAY }] },
      { name: 'overdue', state: { runningAtMs: Date.now() - 9 * DAY, nextRunAtMs: Date.now() - 8 * DAY }, runs: [{ ago: 10 * DAY }] },
      { name: 'no-history', state: { runningAtMs: Date.now() - 9 * DAY }, runs: [] },
    ]);
    const report = json();
    expect(Object.fromEntries(report.jobs.map((job) => [job.job, job.state]))).toEqual({ 'ran-again': 'works', 'not-due': 'works', failing: 'fails', 'no-plan': 'stopped', overdue: 'stuck', 'no-history': 'unknown' });
    expect(find(report, 'no-plan').saw).toBe('It has no next run planned. An old mark says that a run from 9 days ago has not ended.');
  });

  test('says so when nothing has started since the scheduler stopped', () => {
    openclaw([{ name: 'a', state: { nextRunAtMs: Date.now() - 20 * MIN }, runs: [good] }, { name: 'b', state: { nextRunAtMs: Date.now() - 30 * MIN }, runs: [good] }]);
    for (const job of json().jobs) {
      expect(job.saw).toContain('its gateway seems to be off');
      expect(job.nextStep).toStartWith('Start it with `openclaw gateway start`');
    }
  });

  test('a scheduler that is off is said once for all its jobs, with how to start it', () => {
    const due = (ago) => ({ nextRunAtMs: Date.now() - ago });
    const late = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, state: due(2 * HOUR), runs: [{ ago: 5 * HOUR }] }));
    openclaw([...late, { name: 'g', state: due(3 * HOUR), runs: [{ ago: 6 * HOUR, status: 'error' }] }, { name: 'later', runs: [{ ago: 4 * HOUR }] }]);
    for (const args of [[], ['--all'], ['--broken'], ['--no-names']]) {
      const { stdout } = cli(...args);
      expect(stdout.match(/gateway start/g)).toHaveLength(1);
      expect(stdout.match(/seems to be off/g)).toHaveLength(1);
      expect(stdout).not.toContain('It should have run');
    }
    const { stdout } = cli();
    expect(stdout).toStartWith("**OpenClaw's gateway, which starts its jobs, seems to be off. 7 jobs wait for it, the first for 3 h: a, b, c, d, e and 2 more.** Start it with `openclaw gateway start`");
    expect(stdout).toContain('Not right even before that: g.');
    expect(stdout).toContain('**The one other scheduled job works, and nothing needs attention.**');
    expect(cli('--all').stdout).toContain(': a, b, c, d, e, f and g.**');
    expect(cli('--no-names').stdout).toContain('OpenClaw 1, OpenClaw 2');
  });

  test('a history it cannot read is named, and never counted as fine', () => {
    fs.mkdirSync(path.join(home, '.openclaw/state'), { recursive: true });
    new DatabaseSync(path.join(home, '.openclaw/state/openclaw.sqlite')).close();
    const report = json();
    expect(report.jobs).toEqual([]);
    expect(report.notChecked.join()).toContain('has no run history this version can read');
  });
});

describe('command line', () => {
  test('finds nothing without calling that fine', () => {
    const { stdout } = cli();
    expect(stdout).toStartWith('**No scheduled jobs found in the places this looked.**');
    expect(stdout).toContain('OpenClaw (not found)');
    expect(stdout).toContain('GitHub Actions: name a repository');
  });

  test('new options with the own lists, a wrong repository and an unknown name are errors', () => {
    fs.writeFileSync(path.join(home, 'jobs.json'), '{"jobs":[]}');
    expect(cli('--jobs', path.join(home, 'jobs.json'), '--all').stderr).toContain('--all works only without --jobs');
    expect(cli('--repo', 'nope').stderr).toContain('OWNER/NAME');
    expect(cli('--name', 'nope').stderr).toContain('no scheduled job matches');
  });
});

describe('crontab', () => {
  const now = Date.UTC(2026, 0, 14, 12, 30);
  const setup = (table, log) => {
    program('crontab', `cat <<'EOF'\n${table}\nEOF`);
    program('journalctl', `cat <<'EOF'\n${log.map(([at, message]) => JSON.stringify({ __REALTIME_TIMESTAMP: String(at * 1000), MESSAGE: message })).join('\n')}\nEOF`);
  };
  const check = async (options = {}) => {
    const { jobs } = readCrontabs({ now, running: true, ...options });
    return jobs;
  };

  test('reads settings, @ words and user columns', () => {
    const entries = parseCrontab('PATH=/usr/bin\n# note\n\n0 3 * * * /srv/a.sh x=1\n@reboot /srv/b.sh\n*/5  * * * MON  c');
    expect(entries.map((entry) => [entry.line, entry.when, entry.command])).toEqual([[4, '0 3 * * *', '/srv/a.sh x=1'], [5, '@reboot', '/srv/b.sh'], [6, '*/5 * * * MON', 'c']]);
    expect(entries[0].settings.PATH).toBe('/usr/bin');
    expect(parseCrontab('17 * * * * root cd / && run', { withUser: true })[0]).toMatchObject({ user: 'root', command: 'cd / && run' });
  });

  test('a start in the log is not a success, a missed one is seen, a missing script too', async () => {
    const user = os.userInfo().username;
    fs.writeFileSync(path.join(home, 'here.sh'), '');
    setup(`*/10 * * * * ${home}/here.sh --key=PRIVATE\n0 * * * * echo hourly\n0 * * * * ${home}/not-there.sh`, [[now - 3 * DAY, '(other) CMD (x)'], [now - 5 * HOUR, `(${user}) CMD (echo hourly)`], [now - 10 * MIN, `(${user}) CMD (${home}/here.sh --key=PRIVATE)`], [now, `(${user}) CMD (${home}/here.sh --key=PRIVATE)`]]);
    const jobs = await check();
    expect(jobs.map((job) => job.name)).toEqual(['here.sh', 'echo', 'not-there.sh']);
    expect(jobs[0].runs.map((one) => one.state)).toEqual(['unknown', 'unknown']);
    expect(jobs[0].dueSince).toBeNull();
    expect(jobs[1].dueSince).not.toBeNull();
    expect(jobs[2].gone).toContain('not there');
    expect((await check({ running: false }))[0].schedulerDown).toContain('not running');
  });

  test('names a job by its script and never by its arguments', () => {
    for (const [command, name] of [
      ['cd /srv && FOO=1 /usr/bin/node jobs/sync.mjs --token abc', 'sync.mjs'],
      ['flock -n /tmp/x.lock /srv/run.sh', 'run.sh'],
      ['/usr/bin/python3 -u /srv/feed.py >> /tmp/feed.log 2>&1', 'feed.py'],
      ['node lib/run-log.mjs wrap --name inbox-sweep -- /srv/other.sh', 'inbox-sweep'],
      ['curl https://example.com/?key=abc', 'curl'],
    ]) expect(commandName(command)).toBe(name);
  });

  test('the same command is recognised in two schedulers', () => {
    expect(sameCommand(['sh', '-lc', '/srv/a.sh  one'])).toBe(sameCommand('/srv/a.sh one >> /tmp/a.log 2>&1'));
  });
});

describe('systemd', () => {
  test('reads the last result and the runs before it, and leaves out what came with the system', () => {
    const now = Date.now();
    const unit = (id, extra) => Object.entries({ Id: id, ...extra }).map(([key, value]) => `${key}=${value}`).join('\n');
    const at = `@${Math.floor((now - HOUR) / 1000)}`;
    program('systemctl', `case "$*" in
--user*) exit 1;;
list-timers*) echo '[{"unit":"mine.timer","last":${(now - HOUR) * 1000},"next":${(now + HOUR) * 1000}},{"unit":"theirs.timer","last":0,"next":0}]';;
list-unit-files*) echo '[{"unit_file":"off.timer","state":"disabled"}]';;
*mine.timer*) cat <<'EOF'
${unit('mine.timer', { Unit: 'mine.service', FragmentPath: '/etc/systemd/system/mine.timer', UnitFileState: 'enabled', ActiveState: 'active', TimersCalendar: '{ OnCalendar=*-*-* 03:00:00 ; next_elapse=@1 }' })}

${unit('theirs.timer', { Unit: 'theirs.service', FragmentPath: '/usr/lib/systemd/system/theirs.timer', UnitFileState: 'enabled', ActiveState: 'active' })}

${unit('off.timer', { Unit: 'off.service', FragmentPath: '/etc/systemd/system/off.timer', UnitFileState: 'disabled', ActiveState: 'inactive' })}
EOF
;;
*) cat <<'EOF'
${unit('mine.service', { Result: 'exit-code', ExecMainStatus: 2, ExecMainStartTimestamp: at, ExecMainExitTimestamp: at })}
EOF
;; esac`);
    program('journalctl', `case "$*" in *MESSAGE_ID*) echo '${JSON.stringify({ __REALTIME_TIMESTAMP: String((now - DAY) * 1000), MESSAGE_ID: 'd9b373ed55a64feb8242e02dbe79a49c', UNIT: 'mine.service' })}';; esac`);
    if (process.platform !== 'linux') return;
    const report = json();
    expect(report.jobs.map((job) => [job.job, job.state, job.schedule])).toEqual([['mine', 'fails', 'daily at 03:00'], ['off', 'off', 'by a timer']]);
    expect(find(report, 'mine').saw).toBe('Failed twice in a row. The last run ended with exit code 2.');
    expect(report.checked.join()).toContain('systemd timers (2, and 1 that came with the system)');
  });
});

describe('run logs', () => {
  test('jobs known only from their run log are found, with failures and long silence', async () => {
    const dir = path.join(home, 'run-logs');
    const write = (name, ends) => {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'runs.jsonl'), ends.flatMap(([ago, ok], i) => [{ runId: `r${i}`, event: 'start', t: new Date(Date.now() - ago).toISOString() }, { runId: `r${i}`, event: 'finish', t: new Date(Date.now() - ago + 1000).toISOString(), ok, summary: 'done' }]).map((line) => JSON.stringify(line)).join('\n'));
    };
    write('sweep', [[3 * HOUR, true], [2 * HOUR, false], [HOUR, false]]);
    write('gone-quiet', [[53 * HOUR, true], [52 * HOUR, true], [51 * HOUR, true]]);
    const report = json('--logs', dir);
    // Without a schedule nobody can say that a run is missing, so it is no problem and no live job.
    expect(report.jobs.map((job) => [job.job, job.state])).toEqual([['sweep', 'fails'], ['gone-quiet', 'no-schedule']]);
    expect(cli('--logs', dir).stdout).toStartWith('**1 of 1 scheduled job needs attention: sweep.**');
  });

  test('our own update job whose schedule was removed is switched off, not stopped', () => {
    const dir = path.join(home, 'run-logs');
    const own = path.join(home, '.gskills');
    const removed = '2026-01-20T10:00:00.000Z';
    const state = (schedule) => { fs.mkdirSync(path.join(own, 'sync'), { recursive: true }); fs.writeFileSync(path.join(own, 'sync/state.json'), JSON.stringify({ schedule })); };
    state({ enabled: false, removed_at: removed });
    const name = `gskills-sync-${createHash('sha256').update(fs.realpathSync(own)).digest('hex').slice(0, 12)}`;
    for (const job of [name, 'gskills-sync-0123456789ab']) {
      fs.mkdirSync(path.join(dir, job), { recursive: true });
      fs.writeFileSync(path.join(dir, job, 'runs.jsonl'), [20, 19, 18].map((d) => JSON.stringify({ runId: `r${d}`, event: 'finish', t: new Date(Date.now() - d * DAY).toISOString(), ok: true, summary: 'done' })).join('\n'));
    }
    expect(json('--logs', dir).jobs.map((job) => [job.job, job.state, job.saw])).toEqual([[name, 'off', 'Its schedule was removed on 2026-01-20.'], ['gskills-sync-0123456789ab', 'no-schedule', '']]);
    state({ enabled: true });
    expect(find(json('--logs', dir), name).state).toBe('no-schedule');
  });
});

describe('GitHub Actions', () => {
  test('finds cron lines only under on: schedule:', () => {
    expect(schedulesIn("name: x\non:\n  push:\n  # - cron: '1 1 * * *'\n  schedule:\n    - cron: '0 6 * * *' # nightly\n    - cron: \"5 7 * * 1\"\n      timezone: Europe/Berlin\n  workflow_dispatch:\njobs:\n  a:\n    steps:\n      - run: \"cron: '9 9 * * *'\"\n")).toEqual([{ expr: '0 6 * * *', zone: 'UTC' }, { expr: '5 7 * * 1', zone: 'Europe/Berlin' }]);
    expect(schedulesIn("'on': { schedule: [{ cron: '0 6 * * *' }] }\njobs: {}\n")).toEqual([{ expr: '0 6 * * *', zone: 'UTC' }]);
    expect(schedulesIn('on: push\njobs:\n  schedule:\n    x: 1\n')).toEqual([]);
  });

  function github({ workflows, runs, parts = {} }) {
    const files = {};
    workflows.forEach((workflow, i) => { files[`f${i}`] = { text: `on:\n  schedule:\n    - cron: '${workflow.cron}'\n` }; });
    const answers = { graphql: { data: { repository: { ...files, defaultBranchRef: { target: Object.fromEntries(workflows.map((_, i) => [`h${i}`, { nodes: [{ committedDate: new Date(Date.now() - 90 * DAY).toISOString() }] }])) } } } },
      workflows: workflows.map((workflow, i) => ({ id: i + 1, name: workflow.name, path: `.github/workflows/w${i}.yml`, state: workflow.state ?? 'active', created_at: new Date(Date.now() - 200 * DAY).toISOString() })) };
    fs.writeFileSync(path.join(home, 'graphql.json'), JSON.stringify(answers.graphql));
    fs.writeFileSync(path.join(home, 'workflows.json'), JSON.stringify(answers.workflows));
    workflows.forEach((workflow, i) => fs.writeFileSync(path.join(home, `runs-${i + 1}.json`), JSON.stringify({ total: runs[i].length, runs: runs[i].map(([ago, conclusion], at) => ({ id: (i + 1) * 100 + at, start: new Date(Date.now() - ago).toISOString(), end: new Date(Date.now() - ago + MIN).toISOString(), status: 'completed', conclusion, url: `https://github.com/example/app/actions/runs/${(i + 1) * 100 + at}` })) })));
    for (const [id, list] of Object.entries(parts)) fs.writeFileSync(path.join(home, `parts-${id}.json`), JSON.stringify(list));
    program('gh', `echo "$*" >> '${home}/calls'
case "$*" in
*graphql*) cat '${home}/graphql.json';;
*/runs\\?event*) id=$(echo "$*" | sed 's#.*workflows/\\([0-9]*\\)/.*#\\1#'); cat "${home}/runs-$id.json";;
*/jobs\\?*) id=$(echo "$*" | sed 's#.*runs/\\([0-9]*\\)/jobs.*#\\1#'); cat "${home}/parts-$id.json" 2>/dev/null || echo '[]';;
*actions/workflows\\?*) cat '${home}/workflows.json';;
*) exit 1;; esac`);
  }

  test('failed, green with a failed part, switched off by GitHub, overdue and working', () => {
    github({
      workflows: [{ name: 'Nightly', cron: '0 6 * * *' }, { name: 'Weekly', cron: '0 6 * * 1' }, { name: 'Asleep', cron: '0 6 * * *', state: 'disabled_inactivity' }, { name: 'Late', cron: '0 6 * * *' }, { name: 'Fine', cron: '0 6 * * *' }],
      runs: [[[HOUR, 'cancelled'], [DAY, 'failure'], [2 * DAY, 'success']], [[HOUR, 'success']], [[60 * DAY, 'success']], [[9 * DAY, 'success']], [[HOUR, 'success']]],
      parts: { 200: [{ name: 'main', conclusion: 'success' }, { name: 'extra', conclusion: 'failure', step: 'Install' }, { name: 'later', conclusion: 'skipped' }], 500: [{ name: 'main', conclusion: 'success' }, { name: 'later', conclusion: 'skipped' }] },
    });
    const report = json('--repo', 'example/app');
    expect(Object.fromEntries(report.jobs.map((job) => [job.job, job.state]))).toEqual({ Nightly: 'fails', Weekly: 'ok-but', Asleep: 'stopped', Late: 'stopped', Fine: 'works' });
    expect(find(report, 'Nightly').saw).toStartWith('Failed twice in a row, 1 of them cancelled. The last run was cancelled before it finished.');
    expect(find(report, 'Weekly').saw).toStartWith('The run is green, but the part "extra" at the step "Install" failed.');
    const calls = fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n');
    expect(calls.every((call) => call.startsWith('api --method GET ') || call.startsWith('api graphql -f query=query('))).toBe(true);
    expect(cli('--repo', 'example/app', '--no-names', '--all').stdout).not.toMatch(/example|Nightly|Weekly|extra|Install|https/);
  });

  test('without gh the other places are still checked', () => {
    openclaw([{ name: 'fine', runs: [good] }]);
    program('gh', 'echo "run: gh auth login" >&2; exit 4');
    const report = json('--repo', 'example/app');
    expect(find(report, 'fine').state).toBe('works');
    expect(report.notChecked).toContain('GitHub Actions in example/app: `gh` is not signed in to GitHub');
  });
});

describe('schedules', () => {
  test('cron expressions with names, steps, both day fields and time zones', () => {
    const at = Date.UTC(2026, 0, 14, 12);
    const plan = (expr, zone = 'UTC') => ({ cron: parseCron(expr), zone });
    expect(plannedBefore(plan('0 6 * * mon'), at)).toBe(Date.UTC(2026, 0, 12, 6));
    expect(plannedAfter(plan('0 6 * * *', 'America/New_York'), at)).toBe(Date.UTC(2026, 0, 15, 11));
    expect(plannedBetween(plan('0 0 1 * 1'), Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 13))).toHaveLength(3);
    expect(plannedBetween(plan('*/20 * * * *'), at, at + HOUR)).toHaveLength(4);
    for (const wrong of ['61 * * * *', '* * *', '0 0 L * *', '*/0 * * * *', 'x x x x x']) expect(parseCron(wrong)).toBeNull();
    expect(describeCron(parseCron('0 9 * * 1'), 'UTC')).toBe('Mondays at 09:00 UTC');
    expect(describeCron(parseCron('*/5 * * * *'), 'UTC')).toBe('every 5 min');
  });
});

test('results that read like an error', () => {
  for (const text of ['Error: x', 'fatal: no', "I couldn't open it", 'sync.sh: line 3: jq: command not found', 'Traceback (most recent call last)']) expect(readsLikeError(text)).toBe(true);
  for (const text of ['', '3 rows copied', 'Errors: 0', 'No errors found', 'Fixed the error in the import and sent the digest']) expect(readsLikeError(text)).toBe(false);
});

test('a long list shows the problems and counts the rest', async () => {
  openclaw([...Array.from({ length: 18 }, (_, i) => ({ name: `fine-${i}`, runs: [good] })), { name: 'bad', runs: [failed, failed] }]);
  const options = { openclawDir: path.join(home, '.openclaw'), logs: path.join(home, 'none'), readRuns };
  const report = await audit(options);
  expect(render(report).match(/^\| \*\*/gm)).toHaveLength(1);
  expect(render(report)).toContain('Not in the table: 18 × works.');
  expect(render(report, { all: true }).match(/^\| \*\*/gm)).toHaveLength(19);
});

test('on a long list, jobs about which there is nothing to say share one line each kind', () => {
  const quiet = [{ summary: null }, { summary: null }, { summary: null }];
  const hushed = [6, 5, 4].map((d) => ({ ago: d * DAY })).concat([3, 2, 1].map((d) => ({ ago: d * DAY - HOUR, summary: null })));
  openclaw([...Array.from({ length: 9 }, (_, i) => ({ name: `quiet-${i}`, runs: quiet })), ...Array.from({ length: 5 }, (_, i) => ({ name: `fine-${i}`, runs: [good] })), { name: 'hushed', runs: hushed }]);
  const logs = path.join(home, 'logs');
  for (const name of ['old-one', 'old-two']) { fs.mkdirSync(path.join(logs, name), { recursive: true }); fs.writeFileSync(path.join(logs, name, 'runs.jsonl'), JSON.stringify({ runId: 'r', event: 'finish', t: '2026-01-02T03:04:05Z', ok: true, summary: 'x' })); }
  const { stdout } = cli('--logs', logs);
  const rows = stdout.split('\n').filter((line) => line.startsWith('| **'));
  expect(rows.map((line) => line.split(',')[0])).toEqual(['| **hushed**']);
  expect(stdout).toContain('9 have always ended without any result');
  expect(stdout).toContain('- 9 jobs have always ended without an error and without any result: quiet-0, quiet-1, quiet-2, quiet-3, quiet-4 and 4 more. That is right for a job that only speaks up when something is wrong. `--all` lists them.');
  expect(stdout).toContain('- 2 jobs are known only from a run log, with no schedule found: old-one (last run 2026-01-02) and old-two (last run 2026-01-02).');
  expect(stdout).toContain('Not in the table: 5 × works.');
  expect(cli('--logs', logs, '--all').stdout.match(/^\| \*\*/gm)).toHaveLength(17);
  expect(json('--logs', logs).jobs).toHaveLength(17);
  expect(cli('--logs', logs, '--no-names').stdout).not.toMatch(/quiet-|old-one|hushed/);
});

test('crontab jobs without a result share one line on a long list, and a missing script keeps its own', () => {
  const now = Date.now();
  const job = (i, extra = {}) => ({ program: 'crontab', name: `line-${i}`, label: `line-${i}`, place: 'crontab', schedule: 'hourly', crontab: true, enabled: true, runs: [], plan: {}, ...extra });
  const rows = [job(0, { gone: 'the script it should run is not there' }), ...Array.from({ length: 16 }, (_, i) => job(i + 1))].map((one) => judge(one, { now }));
  const text = render({ now, rows, checked: [], missed: [] });
  expect(text.match(/^\| \*\*/gm)).toHaveLength(1);
  expect(text).toContain('- 16 crontab jobs with no result to go by: line-1, line-2, line-3, line-4, line-5 and 11 more. cron keeps none; the skill `cron-retrofit` gives them a run log.');
  expect(render({ now, rows, checked: [], missed: [] }, { broken: true })).not.toContain('- 16 crontab');
});
