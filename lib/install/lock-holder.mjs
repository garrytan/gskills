// Whether the program that wrote a lock file has ended. A process number alone
// doesn't say so: after a restart, another program can have the same number.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OURS = /gskills|upstream-skill-sync|\b(?:install|cli)\.mjs\b/i;
const RUNTIME = /^(?:node|bun)/i;
const FILE_TIME_SLACK_MS = 2_000;

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

// The fields of /proc/<pid>/stat after the program's name: the state first, the
// number of threads at 17, the start in hundredths of a second at 19.
function procStat(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const close = stat.lastIndexOf(')');
    return close < 0 ? null : stat.slice(close + 2).trim().split(/\s+/);
  } catch {
    return null;
  }
}

const ONE_LANGUAGE = { LC_ALL: 'C', TZ: 'UTC' };
function ps(pid, columns, env = ONE_LANGUAGE) {
  try {
    const r = spawnSync('ps', ['-ww', ...columns.flatMap((c) => ['-o', c + '=']), '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, env: { ...process.env, ...env } });
    return r.status === 0 ? String(r.stdout ?? '').trim() || null : null;
  } catch {
    return null;
  }
}
const hasPs = () => process.platform === 'darwin' || process.platform === 'freebsd';

// When a process started, as text to save in a lock file and compare later: a
// clock that is set in between doesn't change it.
export function processStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') return procStat(pid)?.[19] ?? null;
  const start = hasPs() ? ps(pid, ['lstart']) : null;
  return start && start.replace(/\s+/g, ' ') + ' UTC';
}

// Who holds a lock, for the lock files in JSON. gskills up to v1.1.0 compares
// proc_start_time with what ps prints in the user's own language and time zone,
// so on macOS it keeps that text and start is the one compared here.
export const lockIdentity = () => ({
  pid: process.pid,
  proc_start_time: hasPs() ? ps(process.pid, ['lstart'], {}) : processStart(process.pid),
  start: processStart(process.pid),
});
export const savedStart = (holder) => holder?.start ?? (process.platform === 'linux' && holder?.proc_start_time ? String(holder.proc_start_time) : null);

export function parsePs(line) {
  const m = /^(\S+)\s+(?:(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})|-)\s*(.*)$/s.exec(line ?? '');
  if (!m) return { startedAt: NaN, command: '', dead: false };
  return { startedAt: Date.parse(m[2] + ' UTC'), command: m[3], dead: m[1].startsWith('Z') };
}

function look(pid) {
  if (process.platform !== 'linux') return { ...parsePs(ps(pid, ['stat', 'lstart', 'command'])), program: ps(pid, ['comm']) };
  const stat = procStat(pid);
  const own = procStat(process.pid);
  const read = (fn) => { try { return fn(); } catch { return ''; } };
  return {
    startedAt: stat && own ? Date.now() - performance.now() - (Number(own[19]) - Number(stat[19])) * 10 : NaN,
    command: read(() => fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replaceAll('\0', ' ').trim()),
    program: read(() => fs.readlinkSync('/proc/' + pid + '/exe')),
    dead: stat?.[0] === 'Z' && Number(stat[17]) <= 1,
  };
}

// Whether a process can't be a gskills command: gskills runs on Node or Bun.
// OpenClaw does too, so it is known by its process title, command or package.
export function isOtherProgram({ command, program }) {
  if (!command || !program || OURS.test(command)) return false;
  const [title, script = ''] = command.split(' ');
  return !RUNTIME.test(path.basename(program)) || /^openclaw(?:-gateway)?$/.test(title) || /(?:^|\/)openclaw(?:\.mjs)?$|\/node_modules\/openclaw\//.test(script);
}

// 'ended', 'gskills' (a gskills command holds the lock) or 'unknown', for the
// process number in a lock file last written at writtenAt (its mtimeMs) and the
// start saved with it, if any. gskills up to v1.1.0 saved none. Then the process
// has to have started after the file was written and be another program: the
// times alone don't prove it, because a clock can be set forward in between.
export function lockHolder(pid, writtenAt, start = null) {
  if (!isPidAlive(pid)) return 'ended';
  const seen = look(pid);
  if (seen.dead) return 'ended';
  if (start) {
    const now = processStart(pid);
    if (!now) return 'unknown';
    return now === start ? 'gskills' : 'ended';
  }
  const startedLater = seen.startedAt > writtenAt + FILE_TIME_SLACK_MS;
  if (startedLater && (pid === process.pid || isOtherProgram(seen))) return 'ended';
  return !startedLater && (pid === process.pid || OURS.test(seen.command)) ? 'gskills' : 'unknown';
}

export const lockHeld = (pid, writtenAt, start = null) => lockHolder(pid, writtenAt, start) !== 'ended';

// How to see what a process is, on a machine that may lack ps.
export const showProcess = (pid) => (process.platform === 'linux' ? "tr '\\0' ' ' < /proc/" + pid + '/cmdline' : 'ps -ww -p ' + pid);
