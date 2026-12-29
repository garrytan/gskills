// The scheduled jobs of this computer: crontab, systemd timers, and the run logs our own skills write.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeCron, localZone, parseCron, plannedBefore, plannedAfter, span } from './schedule.mjs';
import { commandName, exitWords, readsLikeError, sameCommand } from './words.mjs';

const MIN = 60_000;
const DAY = 86_400_000;
const LINE = /^\s*(@\w+|(?:\S+\s+){4}\S+)\s+(.+)$/;
const SETTING = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/;

function ask(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 << 20, env: { ...process.env, LC_ALL: 'C' } });
  return { missing: result.error?.code === 'ENOENT', ok: result.status === 0, out: result.stdout ?? '', err: result.stderr ?? '' };
}

const jsonLines = (text) => text.split('\n').flatMap((line) => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } });

// Whether the program behind crontab runs. Null when that can't be seen.
function cronRunning() {
  if (process.platform !== 'linux') return null;
  try {
    fs.readFileSync('/proc/1/comm');
    return fs.readdirSync('/proc').some((pid) => { try { return /^\d+$/.test(pid) && /^(cron|crond|busybox|fcron|anacron|supercronic)$/.test(fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim()); } catch { return false; } });
  } catch { return null; }
}

export const parseLogLine = (line) => /^(\S+ +\d+ [\d:]{8}|\d{4}-\d\d-\d\dT\S+) \S+ (?:CRON|cron|crond|\/USR\/SBIN\/CRON)\[\d+\]: (.*)$/i.exec(line);

// When cron started what, from the system's log: the only trace cron leaves.
function cronStarts(now) {
  const starts = [];
  const add = (time, message) => {
    const found = /^\((\S+)\) CMD \((.*)\)\s*$/.exec(message);
    if (found && time <= now + DAY) starts.push({ time, user: found[1], command: found[2].trim() });
  };
  const journal = ask('journalctl', ['-q', '-t', 'CRON', '-t', 'cron', '-t', 'crond', '--since', '-40d', '-o', 'json', '--output-fields=MESSAGE']);
  for (const line of jsonLines(journal.out)) add(Number(line.__REALTIME_TIMESTAMP) / 1000, String(line.MESSAGE));
  if (!starts.length) for (const file of ['/var/log/syslog.1', '/var/log/syslog', '/var/log/cron.1', '/var/log/cron']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const found = parseLogLine(line);
      if (!found) continue;
      let time = Date.parse(found[1].includes('T') ? found[1] : `${found[1]} ${new Date(now).getFullYear()}`);
      if (time > now + DAY) time = Date.parse(`${found[1]} ${new Date(now).getFullYear() - 1}`);
      add(time, found[2]);
    }
  }
  return starts.sort((a, b) => a.time - b.time);
}

const home = (file) => file.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, os.homedir());

// The file a job writes its output to, and a script that is named in full but isn't there.
function traces(command) {
  const log = [...command.matchAll(/(?:^|\s)[1&]?>>?\s*["']?([~/$][^\s"';|&]*)/g)].map((found) => home(found[1])).filter((file) => file.startsWith('/') && !file.startsWith('/dev/')).at(-1);
  let written = null;
  try { if (log) written = fs.statSync(log).mtimeMs; } catch {}
  const words = command.split(/\s+/);
  const script = words.slice(0, 2).map((word) => home(word.replace(/^["']|["']$/g, ''))).find((word) => /^\/[\w./@+-]+$/.test(word) && !/^\/(usr\/)?s?bin\//.test(word));
  let gone = false;
  try { if (script) fs.statSync(script); } catch (error) { gone = error.code === 'ENOENT'; }
  return { written, gone, thrownAway: !/>|\btee\b|\blogger\b|\bchronic\b/.test(command) };
}

export function parseCrontab(text, { withUser = false } = {}) {
  const settings = {};
  const entries = [];
  text.split('\n').forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    const setting = SETTING.exec(line);
    if (setting && !LINE.test(line)) { settings[setting[1]] = setting[2].replace(/^["']|["']$/g, ''); return; }
    const found = LINE.exec(line);
    if (!found) return;
    let [, when, command] = found;
    let user = null;
    if (withUser) { const parts = /^(\S+)\s+(.+)$/.exec(command); if (!parts) return; [, user, command] = parts; }
    entries.push({ line: index + 1, when: when.trim().replace(/\s+/g, ' '), command: command.trim(), user, settings: { ...settings } });
  });
  return entries;
}

const ownedByPackage = (file) => [['dpkg-query', ['-S', file]], ['rpm', ['-qf', file]]].some(([command, args]) => ask(command, args).ok);

export function readCrontabs({ now, running = cronRunning() }) {
  const sources = [];
  const own = ask('crontab', ['-l']);
  if (own.ok) sources.push({ label: 'crontab', entries: parseCrontab(own.out) });
  let shipped = 0;
  const files = ['/etc/crontab', ...(() => { try { return fs.readdirSync('/etc/cron.d').filter((name) => /^[\w-]+$/.test(name)).sort().map((name) => `/etc/cron.d/${name}`); } catch { return []; } })()];
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const entries = parseCrontab(text, { withUser: true });
    if (!entries.length) continue;
    if (file === '/etc/crontab') {
      const added = entries.filter((entry) => !/run-parts/.test(entry.command));
      shipped += entries.length - added.length;
      if (added.length) sources.push({ label: file, entries: added });
    } else if (ownedByPackage(file)) shipped += entries.length;
    else sources.push({ label: file, entries });
  }
  const count = sources.reduce((sum, source) => sum + source.entries.length, 0);
  if (!count) return { jobs: [], shipped, missing: own.missing };
  const starts = cronStarts(now);
  const me = os.userInfo().username;
  const obeysZone = fs.existsSync('/usr/sbin/crond');
  const mails = ['/usr/sbin/sendmail', '/usr/lib/sendmail'].some((file) => fs.existsSync(file));
  const jobs = sources.flatMap(({ label, entries }) => entries.map((entry) => {
    const cron = parseCron(entry.when);
    const zone = (obeysZone && entry.settings.CRON_TZ) || localZone();
    const plan = { cron, zone };
    const mine = starts.filter((start) => start.command === entry.command.replace(/\\%/g, '%') || start.command === entry.command).filter((start) => start.user === (entry.user ?? me));
    const trace = traces(entry.command);
    const atStart = entry.when === '@reboot';
    const due = cron ? plannedBefore(plan, now - 5 * MIN) : null;
    let changed = 0;
    try { if (label !== 'crontab') changed = fs.statSync(label).mtimeMs; } catch {}
    const visible = due !== null && starts.length > 0 && starts[0].time < due - MIN && changed < due;
    const missed = visible && !mine.some((start) => start.time >= due - MIN) && !(trace.written >= due - MIN);
    const facts = [];
    if (trace.written) facts.push(`its log file last changed ${span(now - trace.written)} ago`);
    else if (trace.thrownAway && !mails && process.platform === 'linux') facts.push('whatever it prints is thrown away');
    return {
      program: label, name: commandName(entry.command), line: entry.line, plan: cron ? plan : {}, enabled: true, crontab: true, logHidden: !starts.length,
      schedule: atStart ? 'when the computer starts' : cron ? describeCron(cron, zone) : `\`${entry.when}\``,
      runs: mine.map((start) => ({ start: start.time, end: start.time, state: 'unknown' })),
      next: cron ? plannedAfter(plan, now) : null, dueSince: running !== false && missed && mine.length ? due : null,
      neverSeen: running !== false && missed && !mine.length ? due : null,
      schedulerDown: running === false ? 'cron, the program behind crontab, is not running on this computer' : null,
      gone: trace.gone ? 'the script it should run is not there' : null, facts, command: entry.command,
      key: JSON.stringify([sameCommand(entry.command), [], '']),
      see: trace.written ? 'Read the end of its log file' : null,
    };
  }));
  return { jobs, shipped };
}

const RUN_ENDED = { '7ad2d189f7e94e70a38c781354912448': 'ok', d9b373ed55a64feb8242e02dbe79a49c: 'failed' };
const WHY = { timeout: 'timed out', signal: 'was stopped by a signal', 'core-dump': 'crashed', 'oom-kill': 'was killed because memory ran out', resources: 'could not be started' };
const PROPERTIES = 'Id,Unit,FragmentPath,UnitFileState,ActiveState,LoadState,LastTriggerUSec,TimersCalendar,TimersMonotonic,Result,ExecMainStatus,ExecMainStartTimestamp,ExecMainExitTimestamp';
const time = (text) => (/^@\d+/.test(text ?? '') ? Number(text.slice(1)) * 1000 : null);

function show(scope, units) {
  const result = ask('systemctl', [...scope, 'show', ...units, '--timestamp=unix', '-p', PROPERTIES]);
  return new Map(result.out.split(/\n\n+/).map((block) => Object.fromEntries(block.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))).filter((unit) => unit.Id).map((unit) => [unit.Id, unit]));
}

function timerWords(timer) {
  const calendar = /OnCalendar=(.*?) ;/.exec(timer.TimersCalendar ?? '')?.[1];
  const daily = /^\*-\*-\* (\d\d:\d\d):00$/.exec(calendar ?? '');
  if (daily) return `daily at ${daily[1]}`;
  if (calendar) return `\`${calendar}\``;
  const every = /On(?:UnitActive|UnitInactive)USec=(.*?) ;/.exec(timer.TimersMonotonic ?? '')?.[1];
  return every ? `every ${every}` : 'by a timer';
}

export function readTimers({ now }) {
  const jobs = [];
  let shipped = 0;
  let reached = false;
  for (const scope of [['--user'], []]) {
    const listed = ask('systemctl', [...scope, 'list-timers', '--all', '--output=json']);
    let timers;
    try { timers = JSON.parse(listed.out); } catch { continue; }
    reached = true;
    let files = [];
    try { files = JSON.parse(ask('systemctl', [...scope, 'list-unit-files', '--type=timer', '--output=json']).out); } catch {}
    const names = [...new Set([...timers.map((timer) => timer.unit), ...files.map((file) => file.unit_file)])].filter((name) => name?.endsWith('.timer') && !name.includes('@.'));
    if (!names.length) continue;
    const details = show(scope, names);
    const services = show(scope, [...new Set([...details.values()].map((timer) => timer.Unit || timer.Id.replace(/timer$/, 'service')))]);
    const log = ask('journalctl', [...(scope.length ? ['--user'] : []), '-q', '-o', 'json', '--output-fields=MESSAGE_ID,UNIT,USER_UNIT', '--since', '-40d', ...Object.keys(RUN_ENDED).map((id) => `MESSAGE_ID=${id}`)]);
    const ended = new Map();
    for (const line of jsonLines(log.out)) {
      const unit = scope.length ? line.USER_UNIT : line.UNIT;
      if (!services.has(unit)) continue;
      const at = Number(line.__REALTIME_TIMESTAMP) / 1000;
      ended.set(unit, [...(ended.get(unit) ?? []), { start: at, end: at, state: RUN_ENDED[line.MESSAGE_ID], why: 'ended with an error' }]);
    }
    for (const name of names) {
      const timer = details.get(name);
      if (!timer) continue;
      const unit = timer.Unit || name.replace(/timer$/, 'service');
      const service = services.get(unit) ?? {};
      const row = timers.find((entry) => entry.unit === name);
      const runs = (ended.get(unit) ?? []).filter((run) => run.end <= now);
      const last = time(service.ExecMainExitTimestamp);
      const code = Number(service.ExecMainStatus);
      if (last) {
        const run = { start: time(service.ExecMainStartTimestamp) ?? last, end: last, state: service.Result === 'success' ? 'ok' : 'failed', why: service.Result === 'exit-code' ? exitWords(code) : WHY[service.Result] ?? 'ended with an error' };
        if (runs.length && runs.at(-1).end >= last - MIN) runs[runs.length - 1] = run; else runs.push(run);
      } else if (service.Result && service.Result !== 'success') runs.push({ start: row?.last ? row.last / 1000 : now, end: now, state: 'failed', why: WHY[service.Result] ?? 'ended with an error' });
      const triggered = row?.last ? row.last / 1000 : null;
      if (triggered && !runs.some((run) => run.end >= triggered - MIN)) runs.push({ start: triggered, end: triggered, state: 'unknown' });
      const systems = /^\/(usr\/)?lib\//.test(timer.FragmentPath ?? '');
      if (systems && runs.at(-1)?.state !== 'failed') { shipped += 1; continue; }
      const enabled = !['disabled', 'masked'].includes(timer.UnitFileState) || timer.ActiveState === 'active';
      const flag = scope.length ? '--user ' : '';
      jobs.push({
        program: scope.length ? 'systemd timer of your user' : 'systemd timer', name: name.replace(/\.timer$/, ''), system: systems, plan: {}, schedule: timerWords(timer), enabled, runs,
        next: row?.next ? row.next / 1000 : null, asleep: enabled && timer.ActiveState !== 'active' ? 'its timer is not started' : null, wake: `Start it: \`systemctl ${flag}start ${name}\``,
        gone: service.LoadState === 'not-found' ? 'the service it should start is not there' : null, facts: [], command: '', key: null,
        see: `Read its log: \`journalctl ${flag}-u ${unit} -n 30\``,
      });
    }
  }
  return reached ? { jobs, shipped } : null;
}

// When the schedule of our own update job was taken away on purpose. An install notes that, and the job's name says which install it belongs to.
function removedOn(name) {
  const tag = /^gskills-sync-([0-9a-f]{12})$/.exec(name)?.[1];
  if (!tag) return null;
  const homes = [process.env.GSKILLS_HOME, path.join(os.homedir(), '.gskills'), path.join(os.homedir(), '.gskills-openclaw'), fileURLToPath(new URL('../../..', import.meta.url))];
  for (const dir of homes.filter(Boolean)) {
    try {
      if (createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 12) !== tag) continue;
      const { schedule } = JSON.parse(fs.readFileSync(path.join(dir, 'sync', 'state.json'), 'utf8'));
      if (schedule?.enabled === false && Date.parse(schedule.removed_at)) return Date.parse(schedule.removed_at);
    } catch {}
  }
  return null;
}

export function readRunLogs({ dir, readRuns, jobs, now }) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, 'runs.jsonl'))).sort(); } catch { return []; }
  const rest = [];
  for (const name of names) {
    const runs = (readRuns(path.join(dir, name, 'runs.jsonl')) ?? []).map((run) => {
      const start = run.start ?? run.end;
      if (run.unfinished) return { start, end: start, state: now - start > 6 * 60 * MIN ? 'failed' : 'running', why: 'started but never finished' };
      const doubt = run.ok && (readsLikeError(run.summary) ? { kind: 'error', text: 'its result reads like an error message' } : run.errors > 0 ? { kind: 'error', text: `it noted ${run.errors === 1 ? 'an error' : `${run.errors} errors`} on the way` } : null);
      return { start, end: run.end, state: run.ok ? 'ok' : 'failed', why: 'ended with an error', quiet: run.ok && !run.summary.trim(), ...(doubt && { doubt }) };
    }).filter((run) => run.state !== 'running');
    if (!runs.length) continue;
    const see = `Read its run log: \`${path.join(dir, name, 'runs.jsonl').replace(os.homedir(), '~')}\``;
    const owner = jobs.find((job) => job.name.replace(/\.\w+$/, '') === name || job.command.includes(`--name ${name} `) || job.command.includes(`/${name}.`));
    if (owner) {
      if (owner.crontab) owner.runs = [...owner.runs.filter((run) => run.start < runs[0].start - MIN || run.start > runs.at(-1).start + MIN), ...runs].sort((a, b) => a.start - b.start);
      if (owner.crontab) owner.see = see;
      continue;
    }
    const gaps = runs.slice(-20).slice(1).map((run, index) => run.start - runs.slice(-20)[index].start).filter((gap) => gap > 0).sort((a, b) => a - b);
    const usual = gaps.length >= 2 ? gaps[Math.floor(gaps.length / 2)] : null;
    const last = runs.at(-1).start;
    const removed = removedOn(name);
    rest.push({ program: 'run log', name, plan: {}, schedule: usual ? `about every ${span(usual)}` : 'schedule not known', enabled: !removed, removed, runs, next: null, noSchedule: now - last > (usual ? 3 * usual : 7 * DAY), facts: [], command: '', key: null, see });
  }
  return rest;
}
