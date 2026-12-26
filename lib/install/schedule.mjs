// Per-home OS-native recurring scheduler for `gskills sync`:
// - macOS: launchd user LaunchAgent (~/Library/LaunchAgents/ai.gskills.sync.<tag>.plist)
// - Linux: systemd --user timer (only when Linger=yes or crontab unavailable) else
//   home-cache account-locked, marker-scoped crontab (# gskills-sync:<tag>)
// - Degraded/containers/Windows: honest session-fallback or manual snippet (never fakes cron)
//
// All OS backend syscalls route through an injectable `runner` so tests run against
// isolated temp homes and shims without ever touching a developer's or CI runner's
// real launchd/systemd/crontab.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { lockHeld, lockIdentity, savedStart } from './lock-holder.mjs';
import { homeCommand } from './main.mjs';
import {
  chosenUpdateMode,
  inferUpdateMode,
  inspectSyncLock,
  isPidAlive,
  isSyncStale,
  readSyncState,
  recordUpdateMode,
  syncPaths,
  updatesSwitchedOff,
  updateSyncState,
} from './sync-state.mjs';
import { BUN_SAFE_FLAGS, bunInstall, readJson, shellQuote, which, writeFileAtomic } from './util.mjs';

export const VALID_INTERVAL_HOURS = new Set([1, 2, 4, 6, 12, 24]);
export const VALID_BACKENDS = new Set(['auto', 'launchd', 'systemd', 'cron', 'openclaw', 'hermes', 'print']);

const LAUNCHER_HEADER = '# gskills-sync-launcher v1';
const ROLLBACK_STUB_HEADER = '# gskills-sync-launcher rollback-stub v1';
const LOG_MAX_BYTES = 256 * 1024;
const CRONTAB_LOCK_TTL_MS = 120_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const HARNESS_CLI_BINS = ['claude', 'codex', 'hermes', 'grok', 'muse', 'openclaw', 'gbrain', 'git', 'node', 'bun'];
const PINNED_ENV_KEYS = [
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_CONFIG_PATH',
  'OPENCLAW_HOME',
  'OPENCLAW_PROFILE',
  'GBRAIN_HOME',
  'HERMES_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GROK_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'BUN_INSTALL',
  'GSKILLS_RUN_LOG_DIR',
];
const HOOKED_HARNESSES = new Set(['claude-code', 'codex', 'hermes']);

function sleepMs(ms) {
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms); } catch {}
}

function defaultRunner(cmd, args, { env = process.env, input = undefined, timeout = 30_000 } = {}) {
  const r = spawnSync(cmd, args, {
    env,
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    status: r.status,
    stdout: String(r.stdout ?? ''),
    stderr: String(r.stderr ?? ''),
    error: r.error ?? null,
  };
}

export function parseIntervalHours(raw, fallback = 6) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+)h?$/.exec(s);
  if (!m) {
    throw new GskillsError('GSKILLS_USAGE', '--every must be one of 1h, 2h, 4h, 6h, 12h, or 24h (got ' + JSON.stringify(raw) + ').', {
      fix: 'gskills sync schedule install --every 6h',
    });
  }
  const n = Number(m[1]);
  if (!VALID_INTERVAL_HOURS.has(n)) {
    throw new GskillsError('GSKILLS_USAGE', '--every must be one of 1h, 2h, 4h, 6h, 12h, or 24h (got ' + JSON.stringify(raw) + ').', {
      fix: 'gskills sync schedule install --every 6h',
    });
  }
  return n;
}

export function syncLauncherPath(paths) {
  return path.join(paths.gskills, 'bin', 'gskills-sync');
}

export function syncLauncherKind(paths) {
  const file = syncLauncherPath(paths);
  let lst = null;
  try {
    lst = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (e) {
    if (e?.code === 'ENOTDIR' || e?.code === 'ENOENT') return 'missing';
    throw e;
  }
  if (!lst) return 'missing';
  if (lst.isSymbolicLink()) return 'symlink';
  if (!lst.isFile()) return 'other';
  try {
    const head = fs.readFileSync(file, 'utf8').slice(0, 512);
    if (head.includes(ROLLBACK_STUB_HEADER)) return 'rollback-stub';
    if (head.includes(LAUNCHER_HEADER)) return 'live';
  } catch {
    return 'other';
  }
  return 'user';
}

export function deterministicMinute(tag) {
  const n = parseInt(String(tag ?? '0').slice(0, 8), 16);
  return Number.isFinite(n) ? (n % 55) : 7;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function scheduleSpecs(paths, env = process.env, { intervalHours = 6 } = {}) {
  const sp = syncPaths(paths, env);
  const tag = sp.homeTag;
  const minute = deterministicMinute(tag);
  const launcher = path.resolve(syncLauncherPath(paths));
  const label = 'ai.gskills.sync.' + tag;
  const plistPath = path.join(paths.home, 'Library', 'LaunchAgents', label + '.plist');
  const logFile = path.join(paths.gskills, 'logs', 'sync-launchd.log');
  const unitName = 'gskills-sync-' + tag;
  const xdgConfig = (env?.XDG_CONFIG_HOME && String(env.XDG_CONFIG_HOME).trim()) || path.join(paths.home, '.config');
  const systemdDir = path.join(xdgConfig, 'systemd', 'user');
  const servicePath = path.join(systemdDir, unitName + '.service');
  const timerPath = path.join(systemdDir, unitName + '.timer');
  const onCalendar = intervalHours === 24
    ? '*-*-* 00:' + pad2(minute) + ':00'
    : '*-*-* 00/' + intervalHours + ':' + pad2(minute) + ':00';
  const cronExpr = intervalHours === 24
    ? minute + ' 0 * * *'
    : intervalHours === 1
      ? minute + ' * * * *'
      : minute + ' */' + intervalHours + ' * * *';
  const marker = '# gskills-sync:' + tag;
  const qLauncher = shellQuote(launcher);
  const cronLine = cronExpr + ' [ -x ' + qLauncher + ' ] && ' + qLauncher + ' --scheduled --quiet ' + marker;
  return {
    tag,
    minute,
    intervalHours,
    launcher,
    logFile,
    label,
    plistPath,
    unitName,
    systemdDir,
    servicePath,
    timerPath,
    onCalendar,
    cronExpr,
    marker,
    cronLine,
    cronJobName: sp.cronJobName,
    runLogDir: sp.runLogDir,
    runLogFile: sp.runLogFile,
  };
}

export function cronDoctorJobEntry(paths, env = process.env, intervalHours = 6) {
  const sp = syncPaths(paths, env);
  return {
    name: sp.cronJobName,
    schedule: 'every ' + intervalHours + 'h',
    maxAgeHours: Math.max(2, intervalHours * 2),
    logDir: sp.runLogDir,
  };
}

function buildPinnedPath(env, bunPath) {
  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d || typeof d !== 'string') return;
    const norm = d.trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    dirs.push(norm);
  };
  if (bunPath) addDir(path.dirname(bunPath));
  for (const binName of HARNESS_CLI_BINS) {
    const found = which(binName, env);
    if (found) addDir(path.dirname(found));
  }
  for (const seg of String(env?.PATH ?? '').split(':')) addDir(seg);
  for (const fallback of ['/usr/local/bin', '/usr/bin', '/bin']) addDir(fallback);
  return dirs.join(':');
}

export function isBunRuntimeBin(execPath) {
  if (!execPath || typeof execPath !== 'string') return false;
  const base = path.basename(execPath.replace(/\\/g, '/'));
  return /^bun(?:\.exe)?$/i.test(base);
}

function resolveLauncherRuntime(env, bun) {
  if (bun) {
    const isBun = bun === process.execPath ? Boolean(process.versions.bun) : isBunRuntimeBin(bun);
    return { bin: bun, isBun };
  }
  if (process.versions.bun) return { bin: process.execPath, isBun: true };
  const foundBun = which('bun', env);
  if (foundBun) return { bin: foundBun, isBun: true };
  return { bin: process.execPath, isBun: false };
}

export function buildSyncLauncherScript(paths, env = process.env, { bun = null } = {}) {
  const { bin: runtimeBin, isBun } = resolveLauncherRuntime(env, bun);
  const pinnedPath = buildPinnedPath(env, runtimeBin);
  const runtimeFlags = isBun ? ' ' + BUN_SAFE_FLAGS.map(shellQuote).join(' ') : '';
  const appCli = path.join(paths.app, 'lib', 'install', 'cli.mjs');
  const syncStateFile = path.join(paths.gskills, 'sync', 'state.json');
  const gensDir = path.join(paths.gskills, 'app-generations');
  const logFile = path.join(paths.gskills, 'logs', 'sync-launchd.log');

  const lines = [
    '#!/bin/sh',
    LAUNCHER_HEADER,
    'set -eu',
    'GSKILLS_HOME=' + shellQuote(paths.gskills),
    'HOME=' + shellQuote(paths.home),
    'PATH=' + shellQuote(pinnedPath),
    'export GSKILLS_HOME HOME PATH',
  ];
  for (const key of PINNED_ENV_KEYS) {
    const raw = key === 'BUN_INSTALL' ? bunInstall(env ?? {}) : env?.[key];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      lines.push(key + '=' + shellQuote(String(raw)));
      lines.push('export ' + key);
    }
  }
  lines.push(
    'if [ "${GSKILLS_UPDATE_CHECK:-}" = "off" ] || [ "${GSKILLS_AUTO_UPDATE:-}" = "off" ] || [ -e "$GSKILLS_HOME/sync/disabled" ]; then',
    '  exit 0',
    'fi',
    '_gskills_log=' + shellQuote(logFile),
    'if [ -f "$_gskills_log" ]; then',
    '  _gskills_sz=$(wc -c < "$_gskills_log" 2>/dev/null || echo 0)',
    '  if [ "${_gskills_sz:-0}" -gt ' + LOG_MAX_BYTES + ' ] 2>/dev/null; then',
    '    : > "$_gskills_log" 2>/dev/null || true',
    '  fi',
    'fi',
    '_gskills_cli=' + shellQuote(appCli),
    'if [ ! -e "$_gskills_cli" ]; then',
    '  _gskills_gen=""',
    '  if [ -f ' + shellQuote(syncStateFile) + ' ]; then',
    '    _gskills_gen=$(sed -n \'s/.*"last_verified_generation"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9._-]*\\)".*/\\1/p\' ' + shellQuote(syncStateFile) + ' | head -n 1)',
    '  fi',
    '  if [ -n "$_gskills_gen" ] && [ -f ' + shellQuote(gensDir) + '"/$_gskills_gen/lib/install/cli.mjs" ]; then',
    '    _gskills_cli=' + shellQuote(gensDir) + '"/$_gskills_gen/lib/install/cli.mjs"',
    '  else',
    '    for _cand in $(ls -1dt ' + shellQuote(gensDir) + '/*/lib/install/cli.mjs 2>/dev/null); do',
    '      if [ -f "$_cand" ]; then _gskills_cli="$_cand"; break; fi',
    '    done',
    '  fi',
    'fi',
    'exec ' + shellQuote(runtimeBin) + runtimeFlags + ' "$_gskills_cli" sync run-scheduled "$@"',
  );
  return lines.join('\n') + '\n';
}

export function writeSyncLauncher(paths, env = process.env, { bun = null, force = false } = {}) {
  const launcher = syncLauncherPath(paths);
  if (launcher.includes('%') || /[\r\n\0]/.test(launcher)) {
    throw new GskillsError('GSKILLS_SYNC_SCHEDULE_FAILED', 'GSKILLS_HOME contains "%", a newline, or a null byte, which schedulers cannot execute safely.', {
      fix: 'Move GSKILLS_HOME to a path without "%" or newlines.',
    });
  }
  const kind = syncLauncherKind(paths);
  if (kind === 'symlink') {
    throw new GskillsError('GSKILLS_SYNC_SCHEDULE_FAILED', launcher + ' is a symbolic link; refusing to overwrite it.', {
      fix: 'Inspect and remove ' + launcher + ', then retry.',
    });
  }
  if ((kind === 'user' || kind === 'other') && !force) {
    throw new GskillsError('GSKILLS_SYNC_SCHEDULE_FAILED', launcher + ' was edited outside gskills; refusing to overwrite it without --force.', {
      fix: 'Inspect ' + launcher + ' or pass --force to replace it.',
    });
  }
  const binDir = path.dirname(launcher);
  const binLst = fs.lstatSync(binDir, { throwIfNoEntry: false });
  if (binLst && (binLst.isSymbolicLink() || !binLst.isDirectory())) {
    throw new GskillsError('GSKILLS_SYNC_SCHEDULE_FAILED', binDir + ' is not a regular directory; refusing to write sync launcher.', {
      fix: 'Inspect ' + binDir + ', then retry.',
    });
  }
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(paths.gskills, 'logs'), { recursive: true, mode: 0o700 });
  const script = buildSyncLauncherScript(paths, env, { bun });
  writeFileAtomic(launcher, script, 0o700);
  try { fs.chmodSync(launcher, 0o700); } catch {}
  return launcher;
}

export function rawRemoveCommandFor(paths, sched, env = process.env, { uid = typeof process.getuid === 'function' ? process.getuid() : 0 } = {}) {
  const specs = scheduleSpecs(paths, env, { intervalHours: sched?.interval_hours ?? 6 });
  const backend = sched?.backend ?? null;
  if (backend === 'launchd') {
    const plist = sched?.plist_path ?? specs.plistPath;
    return 'launchctl bootout gui/' + uid + ' ' + shellQuote(plist) + ' 2>/dev/null; rm -f ' + shellQuote(plist);
  }
  if (backend === 'systemd') {
    const unit = sched?.unit_name ?? specs.unitName;
    const svc = sched?.service_path ?? specs.servicePath;
    const tmr = sched?.timer_path ?? specs.timerPath;
    return 'systemctl --user disable --now ' + shellQuote(unit + '.timer') + ' && rm -f ' + shellQuote(svc) + ' ' + shellQuote(tmr) + ' && systemctl --user daemon-reload';
  }
  if (backend === 'cron') {
    const marker = sched?.marker ?? specs.marker;
    return '( _ct=$(mktemp) || exit 1; _ce=$(mktemp) || { rm -f "$_ct"; exit 1; }; trap \'rm -f "$_ct" "$_ce"\' EXIT INT TERM; if crontab -l >"$_ct" 2>"$_ce"; then awk \'BEGIN{m=ARGV[1]; ARGV[1]=""} index($0, m)==0 {print}\' ' + shellQuote(marker) + ' "$_ct" >"$_ce" && crontab - <"$_ce"; fi )';
  }
  return homeCommand(paths, env, 'sync schedule remove');
}

export function removeSyncLauncher(paths) {
  const launcher = syncLauncherPath(paths);
  const kind = syncLauncherKind(paths);
  if (kind !== 'live' && kind !== 'rollback-stub') return false;
  fs.rmSync(launcher, { force: true });
  try { fs.rmdirSync(path.dirname(launcher)); } catch {}
  return true;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildLaunchdPlist(specs) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>' + xmlEscape(specs.label) + '</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>' + xmlEscape(specs.launcher) + '</string>',
    '    <string>--scheduled</string>',
    '    <string>--quiet</string>',
    '  </array>',
    '  <key>StartInterval</key>',
    '  <integer>' + (specs.intervalHours * 3600) + '</integer>',
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>StandardOutPath</key>',
    '  <string>' + xmlEscape(specs.logFile) + '</string>',
    '  <key>StandardErrorPath</key>',
    '  <string>' + xmlEscape(specs.logFile) + '</string>',
    '</dict>',
    '</plist>',
  ].join('\n') + '\n';
}

function systemdExecQuote(p) {
  return /[\s"\\']/.test(p) ? '"' + p.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"' : p;
}

export function buildSystemdUnits(specs) {
  const service = [
    '[Unit]',
    'Description=gskills automatic skill sync (' + specs.tag + ')',
    '',
    '[Service]',
    'Type=oneshot',
    'ExecStart=' + systemdExecQuote(specs.launcher) + ' --scheduled --no-jitter --quiet',
  ].join('\n') + '\n';

  const timer = [
    '[Unit]',
    'Description=Run gskills automatic skill sync every ' + specs.intervalHours + 'h (' + specs.tag + ')',
    '',
    '[Timer]',
    'OnCalendar=' + specs.onCalendar,
    'Persistent=true',
    'RandomizedDelaySec=180',
    '',
    '[Install]',
    'WantedBy=timers.target',
  ].join('\n') + '\n';

  return { service, timer };
}

// Account-wide crontab lock keyed to the user's real home (never XDG_CACHE_HOME or world-writable /tmp).
export function crontabLockPath(paths, env = process.env) {
  const accountHome = paths?.home || env?.HOME || os.homedir();
  return path.join(accountHome, '.cache', 'gskills', 'crontab.lock');
}

function withCrontabLock(paths, env, fn) {
  const lockFile = crontabLockPath(paths, env);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const token = randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    ...lockIdentity(),
    started_at: new Date().toISOString(),
    token,
  }) + '\n';
  const tmpLock = lockFile + '.tmp-' + process.pid + '-' + token;
  fs.writeFileSync(tmpLock, payload, { mode: 0o600 });
  let acquired = false;
  try {
    for (let i = 0; i < 80; i++) {
      try {
        fs.linkSync(tmpLock, lockFile);
        acquired = true;
        break;
      } catch (e) {
        if (e?.code === 'EPERM' || e?.code === 'EXDEV' || e?.code === 'ENOTSUP' || e?.code === 'ENOSYS') {
          try {
            fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
            acquired = true;
            break;
          } catch (e2) {
            if (e2?.code !== 'EEXIST') throw e2;
          }
        } else if (e?.code !== 'EEXIST') {
          throw e;
        }
      }
      try {
        const st = fs.lstatSync(lockFile, { throwIfNoEntry: false });
        if (!st) continue;
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
        const pid = Number(holder?.pid);
        const validPid = Number.isInteger(pid) && pid > 0;
        const dead = validPid && !isPidAlive(pid);
        const recycled = validPid && !dead && !lockHeld(pid, st.mtimeMs, savedStart(holder));
        const corruptAndStale = !validPid && (Date.now() - st.mtimeMs > Math.min(CRONTAB_LOCK_TTL_MS, 5000));
        if (dead || recycled || corruptAndStale) {
          // Re-verify inode/token immediately before removing stale lock to prevent racing a new holder.
          const st2 = fs.lstatSync(lockFile, { throwIfNoEntry: false });
          if (st2 && st2.ino === st.ino) {
            let cur = null;
            try { cur = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
            if (!holder?.token || cur?.token === holder.token) {
              const tomb = lockFile + '.old-' + process.pid + '-' + randomBytes(3).toString('hex');
              try { fs.renameSync(lockFile, tomb); fs.rmSync(tomb, { force: true }); } catch {}
              continue;
            }
          }
        }
      } catch {}
      sleepMs(20);
    }
  } finally {
    fs.rmSync(tmpLock, { force: true });
  }
  if (!acquired) {
    throw new GskillsError('GSKILLS_SYNC_SCHEDULE_FAILED', 'Timed out waiting for crontab account lock ' + lockFile + '.', {
      fix: homeCommand(paths, env, 'sync schedule status'),
    });
  }
  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (cur?.token === token) fs.rmSync(lockFile, { force: true });
    } catch {}
  }
}

function readCrontab(runner, env) {
  const r = runner('crontab', ['-l'], { env });
  if (r.error) return { ok: false, unavailable: r.error.code === 'ENOENT', permissionDenied: r.error.code === 'EACCES', error: r.error.message };
  if (r.status === 0) return { ok: true, text: r.stdout };
  const combined = (r.stderr + '\n' + r.stdout).trim();
  if (/no crontab/i.test(combined)) return { ok: true, text: '' };
  const permissionDenied = /not allowed|permission denied|denied/i.test(combined);
  return { ok: false, unavailable: false, permissionDenied, error: combined || ('crontab -l exited ' + r.status) };
}

const hasBin = (bin, env, runner) => runner !== defaultRunner || Boolean(which(bin, env));

function installCronBackend(paths, env, specs, runner) {
  if (!hasBin('crontab', env, runner)) {
    return { ok: false, unavailable: true, reason: 'crontab not found on PATH' };
  }
  return withCrontabLock(paths, env, () => {
    const cur = readCrontab(runner, env);
    if (!cur.ok) {
      return { ok: false, unavailable: cur.unavailable, permissionDenied: cur.permissionDenied, reason: cur.error };
    }
    const kept = cur.text
      .split(/\r?\n/)
      .filter((l, idx, arr) => !(idx === arr.length - 1 && l === ''))
      .filter((l) => !l.includes(specs.marker));
    kept.push(specs.cronLine);
    const nextText = kept.join('\n') + '\n';
    const w = runner('crontab', ['-'], { env, input: nextText });
    if (w.error || w.status !== 0) {
      const msg = (w.stderr || w.stdout || w.error?.message || ('crontab exited ' + w.status)).trim();
      return { ok: false, permissionDenied: /not allowed|permission denied/i.test(msg), reason: msg };
    }
    const verify = readCrontab(runner, env);
    if (!verify.ok || !verify.text.split(/\r?\n/).some((l) => l.includes(specs.marker))) {
      return { ok: false, reason: 'crontab readback verification did not find marker ' + specs.marker };
    }
    return {
      ok: true,
      record: {
        enabled: true,
        backend: 'cron',
        tag: specs.tag,
        interval_hours: specs.intervalHours,
        launcher: specs.launcher,
        marker: specs.marker,
        cron_expression: specs.cronExpr,
        cron_line: specs.cronLine,
      },
    };
  });
}

function removeCronBackend(paths, env, marker, runner) {
  if (!hasBin('crontab', env, runner)) return { ok: false, reason: 'crontab not found on PATH' };
  return withCrontabLock(paths, env, () => {
    const cur = readCrontab(runner, env);
    if (!cur.ok) return { ok: false, reason: cur.error };
    const lines = cur.text.split(/\r?\n/).filter((l, idx, arr) => !(idx === arr.length - 1 && l === ''));
    const next = lines.filter((l) => !l.includes(marker));
    if (next.length === lines.length) return { ok: true, removed: false };
    const payload = next.length ? next.join('\n') + '\n' : '';
    const w = runner('crontab', ['-'], { env, input: payload });
    if (w.error || w.status !== 0) {
      return { ok: false, reason: (w.stderr || w.stdout || w.error?.message || 'crontab removal failed').trim() };
    }
    const verify = readCrontab(runner, env);
    if (!verify.ok || verify.text.split(/\r?\n/).some((l) => l.includes(marker))) {
      return { ok: false, reason: 'crontab still contains marker ' + marker + ' after removal' };
    }
    return { ok: true, removed: true };
  });
}

function probeSystemdUser(env, runner) {
  if (!hasBin('systemctl', env, runner)) return { available: false, reason: 'systemctl not found on PATH' };
  const active = runner('systemctl', ['--user', 'is-system-running'], { env });
  const state = (active.stdout || '').trim();
  const busOk = !active.error && (active.status === 0 || state === 'running' || state === 'degraded');
  if (!busOk) {
    return { available: false, reason: 'systemd --user bus inactive (' + (state || active.stderr.trim() || 'unavailable') + ')' };
  }
  let linger = null;
  if (hasBin('loginctl', env, runner)) {
    const user = env.USER || (() => { try { return os.userInfo().username; } catch { return ''; } })();
    if (user) {
      const lg = runner('loginctl', ['show-user', user, '-p', 'Linger', '--value'], { env });
      if (!lg.error && lg.status === 0) {
        linger = (lg.stdout || '').trim().toLowerCase() === 'yes';
      }
    }
  }
  return { available: true, linger };
}

function installSystemdBackend(paths, env, specs, runner) {
  const probe = probeSystemdUser(env, runner);
  if (!probe.available) return { ok: false, unavailable: true, reason: probe.reason };
  const units = buildSystemdUnits(specs);
  fs.mkdirSync(specs.systemdDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(specs.servicePath, units.service, 0o644);
  writeFileAtomic(specs.timerPath, units.timer, 0o644);
  const cleanupUnits = () => {
    runner('systemctl', ['--user', 'disable', '--now', specs.unitName + '.timer'], { env });
    fs.rmSync(specs.timerPath, { force: true });
    fs.rmSync(specs.servicePath, { force: true });
    runner('systemctl', ['--user', 'daemon-reload'], { env });
  };
  const reload = runner('systemctl', ['--user', 'daemon-reload'], { env });
  if (reload.error || reload.status !== 0) {
    fs.rmSync(specs.timerPath, { force: true });
    fs.rmSync(specs.servicePath, { force: true });
    return { ok: false, reason: (reload.stderr || reload.stdout || reload.error?.message || 'systemctl daemon-reload failed').trim() };
  }
  const enable = runner('systemctl', ['--user', 'enable', '--now', specs.unitName + '.timer'], { env });
  if (enable.error || enable.status !== 0) {
    cleanupUnits();
    return { ok: false, reason: (enable.stderr || enable.stdout || enable.error?.message || 'systemctl enable failed').trim() };
  }
  const check = runner('systemctl', ['--user', 'is-enabled', specs.unitName + '.timer'], { env });
  if (check.error || check.status !== 0) {
    cleanupUnits();
    return { ok: false, reason: 'systemd timer verification failed (' + (check.stdout || check.stderr).trim() + ')' };
  }
  return {
    ok: true,
    record: {
      enabled: true,
      backend: 'systemd',
      tag: specs.tag,
      interval_hours: specs.intervalHours,
      launcher: specs.launcher,
      unit_name: specs.unitName,
      service_path: specs.servicePath,
      timer_path: specs.timerPath,
      on_calendar: specs.onCalendar,
      linger: probe.linger,
    },
  };
}

function removeSystemdBackend(env, sched, specs, runner) {
  const unitName = sched?.unit_name ?? specs.unitName;
  const servicePath = sched?.service_path ?? specs.servicePath;
  const timerPath = sched?.timer_path ?? specs.timerPath;
  if (hasBin('systemctl', env, runner)) {
    const dis = runner('systemctl', ['--user', 'disable', '--now', unitName + '.timer'], { env });
    if (dis.error && dis.error.code !== 'ENOENT') {
      return { ok: false, reason: dis.error.message };
    }
    if (dis.status !== 0 && !/not loaded|does not exist|no such file|not found/i.test(dis.stderr + dis.stdout)) {
      return { ok: false, reason: (dis.stderr || dis.stdout || 'systemctl disable failed').trim() };
    }
  }
  fs.rmSync(timerPath, { force: true });
  fs.rmSync(servicePath, { force: true });
  if (hasBin('systemctl', env, runner)) {
    runner('systemctl', ['--user', 'daemon-reload'], { env });
  }
  return { ok: true, removed: true };
}

function installLaunchdBackend(paths, env, specs, runner, uid) {
  if (!hasBin('launchctl', env, runner)) return { ok: false, unavailable: true, reason: 'launchctl not found on PATH' };
  const agentsDir = path.dirname(specs.plistPath);
  fs.mkdirSync(agentsDir, { recursive: true, mode: 0o755 });
  const plist = buildLaunchdPlist(specs);
  writeFileAtomic(specs.plistPath, plist, 0o644);
  const domain = 'gui/' + uid;
  runner('launchctl', ['bootout', domain, specs.plistPath], { env });
  const boot = runner('launchctl', ['bootstrap', domain, specs.plistPath], { env });
  if (boot.error || boot.status !== 0) {
    fs.rmSync(specs.plistPath, { force: true });
    const msg = (boot.stderr || boot.stdout || boot.error?.message || ('launchctl bootstrap exited ' + boot.status)).trim();
    return { ok: false, reason: msg };
  }
  const verify = runner('launchctl', ['print', domain + '/' + specs.label], { env });
  if (verify.error || verify.status !== 0) {
    runner('launchctl', ['bootout', domain, specs.plistPath], { env });
    fs.rmSync(specs.plistPath, { force: true });
    const msg = (verify.stderr || verify.stdout || verify.error?.message || 'launchctl print failed').trim();
    return { ok: false, reason: 'launchd verification failed: ' + msg };
  }
  return {
    ok: true,
    record: {
      enabled: true,
      backend: 'launchd',
      tag: specs.tag,
      interval_hours: specs.intervalHours,
      launcher: specs.launcher,
      label: specs.label,
      plist_path: specs.plistPath,
      log_path: specs.logFile,
    },
  };
}

function removeLaunchdBackend(env, sched, specs, runner, uid) {
  const plistPath = sched?.plist_path ?? specs.plistPath;
  const label = sched?.label ?? specs.label;
  const domain = 'gui/' + uid;
  if (hasBin('launchctl', env, runner)) {
    const out = runner('launchctl', ['bootout', domain, plistPath], { env });
    if (out.error && out.error.code !== 'ENOENT') return { ok: false, reason: out.error.message };
    if (out.status !== 0 && !/could not find|no such process|not loaded|input\/output error/i.test(out.stderr + out.stdout)) {
      const check = runner('launchctl', ['print', domain + '/' + label], { env });
      if (check.status === 0) {
        return { ok: false, reason: (out.stderr || out.stdout || 'launchctl bootout failed').trim() };
      }
    }
  }
  fs.rmSync(plistPath, { force: true });
  return { ok: true, removed: true };
}

function removeSpecificBackend(paths, env, sched, runner, uid) {
  if (!sched || !sched.backend || sched.backend === 'session-fallback' || sched.backend === 'none' || sched.backend === 'openclaw') {
    return { ok: true, removed: false };
  }
  const specs = scheduleSpecs(paths, env, { intervalHours: sched.interval_hours ?? 6 });
  if (sched.backend === 'launchd') return removeLaunchdBackend(env, sched, specs, runner, uid);
  if (sched.backend === 'systemd') return removeSystemdBackend(env, sched, specs, runner);
  if (sched.backend === 'cron') return removeCronBackend(paths, env, sched.marker ?? specs.marker, runner);
  return { ok: true, removed: false };
}

// Whether someone took the recorded job away outside gskills. A scheduler that
// does not answer says nothing, so then the job counts as there.
function scheduleGone(paths, env, sched, runner) {
  const specs = scheduleSpecs(paths, env);
  if (syncLauncherKind(paths) === 'missing') return true;
  if (sched.backend === 'launchd') return !fs.existsSync(sched.plist_path ?? specs.plistPath);
  if (sched.backend === 'systemd') {
    const timer = sched.timer_path ?? specs.timerPath;
    return !fs.existsSync(timer) || !fs.lstatSync(path.join(path.dirname(timer), 'timers.target.wants', path.basename(timer)), { throwIfNoEntry: false });
  }
  if (sched.backend !== 'cron') return false;
  const cur = readCrontab(runner, env);
  return cur.ok && !cur.text.split('\n').some((l) => l.includes(sched.marker ?? specs.marker) && !l.trimStart().startsWith('#'));
}

// gskills updates off|notify|auto. The choice is recorded before the job goes,
// so a job that cannot be removed still installs nothing.
export function setUpdateMode(paths, env, mode, { runner = defaultRunner, keepDisabled = false, ...schedule } = {}) {
  const record = () => updateSyncState(paths, env, (s) => {
    recordUpdateMode(s.config, mode, 'user');
    delete s.updates_note;
    return s;
  });
  if (mode !== 'off' && !keepDisabled) fs.rmSync(syncPaths(paths, env).disabledFile, { force: true });
  record();
  if (mode === 'auto') return installSchedule(paths, env, { runner, ...schedule });
  return removeSchedule(paths, null, env, { runner, force: schedule.force });
}

// Records the choice of an install that has none: notify for a new one, and what
// it does today for an existing one, which is then told once. It runs while the
// installer still has to write its receipt, so an install that stops here is
// settled the same way by the next one.
export function settleUpdateMode(paths, env, { fresh = false, noJob = false, forceSchedule = false, every = null, grokBotOnly = false, runner = defaultRunner } = {}) {
  const state = readSyncState(paths, env);
  const lock = inspectSyncLock(paths, env);
  const scheduled = lock.exists && !lock.reapable && lock.holder?.mode === 'scheduled';
  const chosen = chosenUpdateMode(state);
  const optOut = noJob || updatesSwitchedOff(env).length > 0;
  let next = chosen ?? inferUpdateMode(state, {
    fresh: grokBotOnly || (fresh && !optOut),
    scheduled,
    jobGone: Boolean(state.schedule?.enabled) && !scheduled && scheduleGone(paths, env, state.schedule, runner),
  });
  if (forceSchedule || (every && next.source === 'default' && !optOut)) next = { mode: 'auto', source: 'user' };
  else if (fresh && noJob && next.source === 'default') next = { mode: 'off', source: 'assumed' };
  const told = Boolean(chosen) || fresh;
  if (next !== chosen && !(fresh && next.source === 'assumed' && !fs.existsSync(syncPaths(paths, env).stateFile) && !noJob)) {
    updateSyncState(paths, env, (s) => {
      recordUpdateMode(s.config, next.mode, next.source);
      if (!told) s.updates_note = new Date().toISOString();
      return s;
    });
  }
  // Taking the job away from inside its own run would stop this install.
  if (next.mode !== 'auto' && state.schedule?.enabled && !scheduled) {
    try { removeSchedule(paths, null, env, { runner }); } catch {}
  }
  return next;
}

export function renderScheduleSnippet(paths, env = process.env, { intervalHours = 6, backend = 'print', platform = process.platform, uid = typeof process.getuid === 'function' ? process.getuid() : 0 } = {}) {
  const specs = scheduleSpecs(paths, env, { intervalHours });
  const units = buildSystemdUnits(specs);
  const plist = buildLaunchdPlist(specs);
  const cronJob = cronDoctorJobEntry(paths, env, intervalHours);
  const openclawHandoff = {
    description: 'Run deterministic Stage-1 sync on schedule; invoke context handoff strictly on exit 4.',
    stage1_command: homeCommand(paths, env, 'sync run-scheduled --quiet --no-jitter'),
    stage2_context_command: homeCommand(paths, env, 'sync --context --cached'),
    interval_hours: intervalHours,
    trigger_on_exit_code: 4,
  };
  return {
    schema_version: 1,
    tag: specs.tag,
    interval_hours: intervalHours,
    launcher: specs.launcher,
    platform,
    backend,
    cron: {
      expression: specs.cronExpr,
      marker: specs.marker,
      line: specs.cronLine,
      remove_command: rawRemoveCommandFor(paths, { backend: 'cron', marker: specs.marker, interval_hours: intervalHours }, env, { uid }),
    },
    systemd: {
      unit_name: specs.unitName,
      service_path: specs.servicePath,
      timer_path: specs.timerPath,
      on_calendar: specs.onCalendar,
      service_unit: units.service,
      timer_unit: units.timer,
      enable_command: 'systemctl --user daemon-reload && systemctl --user enable --now ' + specs.unitName + '.timer',
      remove_command: rawRemoveCommandFor(paths, { backend: 'systemd', unit_name: specs.unitName, service_path: specs.servicePath, timer_path: specs.timerPath, interval_hours: intervalHours }, env, { uid }),
    },
    launchd: {
      label: specs.label,
      plist_path: specs.plistPath,
      start_interval_seconds: intervalHours * 3600,
      plist,
      enable_command: 'launchctl bootstrap gui/' + uid + ' ' + shellQuote(specs.plistPath),
      remove_command: rawRemoveCommandFor(paths, { backend: 'launchd', plist_path: specs.plistPath, interval_hours: intervalHours }, env, { uid }),
    },
    openclaw: openclawHandoff,
    cron_doctor_job: cronJob,
  };
}

export function shouldSkipAutoSchedule(env = process.env, { noSchedule = false, noAutoUpdate = false, forceSchedule = false, dryRun = false, configPlan = false } = {}) {
  if (dryRun) return { skip: true, reason: 'dry-run' };
  if (configPlan) return { skip: true, reason: 'config-plan' };
  if (noSchedule || noAutoUpdate) return { skip: true, reason: 'opt-out flag' };
  if (env?.GSKILLS_UPDATE_CHECK === 'off') return { skip: true, reason: 'GSKILLS_UPDATE_CHECK=off' };
  if (env?.GSKILLS_AUTO_UPDATE === 'off' && !forceSchedule) return { skip: true, reason: 'GSKILLS_AUTO_UPDATE=off' };
  if ((env?.CI === 'true' || env?.CI === '1') && !forceSchedule) return { skip: true, reason: 'CI environment' };
  return { skip: false, reason: null };
}

export function installSchedule(paths, env = process.env, {
  intervalHours = null,
  backend = 'auto',
  mode = null,
  forceSchedule = false,
  force = false,
  autoInstall = false,
  state = null,
  harnesses: explicitHarnesses = null,
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  runner = defaultRunner,
  bun = null,
} = {}) {
  if (!VALID_BACKENDS.has(backend)) {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown schedule backend ' + JSON.stringify(backend) + '.', {
      fix: homeCommand(paths, env, 'sync schedule install --backend auto'),
    });
  }
  const syncState = readSyncState(paths, env);
  const hours = intervalHours !== null && intervalHours !== undefined
    ? parseIntervalHours(intervalHours)
    : (VALID_INTERVAL_HOURS.has(Number(syncState.config?.interval_hours)) ? Number(syncState.config.interval_hours) : 6);

  if (backend === 'print') {
    const snippet = renderScheduleSnippet(paths, env, { intervalHours: hours, backend: 'print', platform, uid });
    return { ok: true, printed: true, enabled: false, backend: 'print', snippet };
  }

  if (autoInstall) {
    const skipCheck = shouldSkipAutoSchedule(env, { forceSchedule });
    if (skipCheck.skip) {
      return { ok: true, skipped: true, enabled: false, backend: null, reason: skipCheck.reason };
    }
  }

  const liveState = state ?? readJson(paths.state, null);
  const harnesses = Array.isArray(explicitHarnesses) ? explicitHarnesses : Object.keys(liveState?.harnesses ?? {});
  const hasHooked = harnesses.some((h) => HOOKED_HARNESSES.has(h));
  const prevSched = syncState.schedule;

  if (backend === 'openclaw') {
    const launcher = writeSyncLauncher(paths, env, { bun, force });
    const snippet = renderScheduleSnippet(paths, env, { intervalHours: hours, backend: 'openclaw', platform, uid });
    const hadLiveOsBackend = Boolean(prevSched?.enabled && prevSched.backend && !['openclaw', 'session-fallback', 'none'].includes(prevSched.backend));
    // OpenClaw handoff does not register a job itself; keep any live OS backend intact unless --force confirms the user already wired OpenClaw.
    if (hadLiveOsBackend && !force) {
      return {
        ok: true,
        enabled: true,
        handoff_only: true,
        backend: prevSched.backend,
        launcher,
        schedule: prevSched,
        snippet,
        warning: 'Generated OpenClaw handoff snippet while keeping active ' + prevSched.backend + ' schedule intact. Register the OpenClaw job first, then pass --force to replace ' + prevSched.backend + '.',
      };
    }
    const record = {
      enabled: true,
      handoff_only: true,
      backend: 'openclaw',
      tag: snippet.tag,
      interval_hours: hours,
      launcher,
      stage1_command: snippet.openclaw.stage1_command,
      stage2_context_command: snippet.openclaw.stage2_context_command,
      trigger_on_exit_code: 4,
      installed_at: new Date().toISOString(),
      cron_doctor_job: cronDoctorJobEntry(paths, env, hours),
    };
    const residualsToClean = [];
    if (hadLiveOsBackend) residualsToClean.push(prevSched);
    if (Array.isArray(prevSched?.residual_backends)) {
      for (const rb of prevSched.residual_backends) {
        if (rb && rb.backend && rb.backend !== 'openclaw') residualsToClean.push(rb);
      }
    }
    const stillResidual = [];
    if (residualsToClean.length) {
      updateSyncState(paths, env, (s) => {
        s.schedule = { ...s.schedule, state: 'switching', previous: residualsToClean[0].backend, target: 'openclaw' };
        return s;
      });
      for (const oldRec of residualsToClean) {
        const rmOld = removeSpecificBackend(paths, env, oldRec, runner, uid);
        if (!rmOld.ok) stillResidual.push({ ...oldRec, remove_error: rmOld.reason });
      }
    }
    if (stillResidual.length) record.residual_backends = stillResidual;
    const oldCleanupWarning = stillResidual.length
      ? 'Configured openclaw handoff, but removing previous ' + stillResidual.map((r) => r.backend).join(', ') + ' entry failed: ' + stillResidual[0].remove_error
      : null;
    updateSyncState(paths, env, (s) => {
      s.config.interval_hours = hours;
      if (mode) s.config.mode = mode;
      s.schedule = record;
      return s;
    });
    return { ok: true, enabled: true, handoff_only: true, backend: 'openclaw', launcher, schedule: record, snippet, warning: oldCleanupWarning };
  }

  const launcher = writeSyncLauncher(paths, env, { bun, force });
  const specs = scheduleSpecs(paths, env, { intervalHours: hours });
  const effectiveBackend = backend === 'hermes' ? 'auto' : backend;
  let result = null;
  const failureReasons = [];

  const recordSwitching = (target) => {
    if (prevSched?.enabled && prevSched.backend && prevSched.backend !== target) {
      updateSyncState(paths, env, (s) => {
        s.schedule = { ...s.schedule, state: 'switching', previous: prevSched.backend, target };
        return s;
      });
    }
  };

  if (effectiveBackend === 'launchd') {
    recordSwitching('launchd');
    result = installLaunchdBackend(paths, env, specs, runner, uid);
  } else if (effectiveBackend === 'systemd') {
    recordSwitching('systemd');
    result = installSystemdBackend(paths, env, specs, runner);
  } else if (effectiveBackend === 'cron') {
    recordSwitching('cron');
    result = installCronBackend(paths, env, specs, runner);
  } else {
    if (platform === 'darwin') {
      recordSwitching('launchd');
      result = installLaunchdBackend(paths, env, specs, runner, uid);
      if (!result.ok) {
        failureReasons.push('launchd: ' + result.reason);
        recordSwitching('cron');
        const fallbackCron = installCronBackend(paths, env, specs, runner);
        if (fallbackCron.ok) result = fallbackCron;
        else failureReasons.push('cron: ' + fallbackCron.reason);
      }
    } else if (platform === 'linux') {
      const sdProbe = probeSystemdUser(env, runner);
      const hasCrontab = hasBin('crontab', env, runner);
      if (sdProbe.available && (sdProbe.linger === true || !hasCrontab)) {
        recordSwitching('systemd');
        result = installSystemdBackend(paths, env, specs, runner);
        if (!result.ok) {
          failureReasons.push('systemd: ' + result.reason);
          if (hasCrontab) {
            recordSwitching('cron');
            const fallbackCron = installCronBackend(paths, env, specs, runner);
            if (fallbackCron.ok) result = fallbackCron;
            else failureReasons.push('cron: ' + fallbackCron.reason);
          }
        }
      } else {
        if (sdProbe.available && sdProbe.linger === false) {
          failureReasons.push('systemd --user skipped (Linger=no; timers would stop on logout)');
        }
        recordSwitching('cron');
        result = installCronBackend(paths, env, specs, runner);
        if (!result.ok) {
          failureReasons.push('cron: ' + result.reason);
          if (sdProbe.available && !hasCrontab) {
            recordSwitching('systemd');
            const sdRes = installSystemdBackend(paths, env, specs, runner);
            if (sdRes.ok) result = sdRes;
            else failureReasons.push('systemd: ' + sdRes.reason);
          }
        }
      }
    } else {
      result = { ok: false, unavailable: true, reason: 'native OS scheduler unsupported on platform ' + platform };
      failureReasons.push(result.reason);
    }
  }

  if (result?.ok) {
    const newRecord = {
      ...result.record,
      installed_at: new Date().toISOString(),
      cron_doctor_job: cronDoctorJobEntry(paths, env, hours),
    };
    const residualsToClean = [];
    if (prevSched?.enabled && prevSched.backend && prevSched.backend !== newRecord.backend && !['openclaw', 'session-fallback', 'none'].includes(prevSched.backend)) {
      residualsToClean.push(prevSched);
    }
    if (Array.isArray(prevSched?.residual_backends)) {
      for (const rb of prevSched.residual_backends) {
        if (rb && rb.backend && rb.backend !== newRecord.backend) residualsToClean.push(rb);
      }
    }
    const stillResidual = [];
    for (const oldRec of residualsToClean) {
      const rmOld = removeSpecificBackend(paths, env, oldRec, runner, uid);
      if (!rmOld.ok) stillResidual.push({ ...oldRec, remove_error: rmOld.reason });
    }
    if (stillResidual.length) newRecord.residual_backends = stillResidual;
    const oldCleanupWarning = stillResidual.length
      ? 'Installed ' + newRecord.backend + ', but removing previous ' + stillResidual.map((r) => r.backend).join(', ') + ' entry failed: ' + stillResidual[0].remove_error
      : null;
    updateSyncState(paths, env, (s) => {
      s.config.interval_hours = hours;
      if (mode) s.config.mode = mode;
      s.schedule = newRecord;
      return s;
    });
    return {
      ok: true,
      enabled: true,
      degraded: false,
      backend: newRecord.backend,
      launcher,
      schedule: newRecord,
      warning: oldCleanupWarning,
    };
  }

  if (effectiveBackend !== 'auto') {
    throw new GskillsError(
      'GSKILLS_SYNC_SCHEDULE_FAILED',
      'Failed to register ' + effectiveBackend + ' schedule: ' + (result?.reason || 'unknown error'),
      {
        fix: homeCommand(paths, env, 'sync schedule --backend print'),
        context: { backend: effectiveBackend, reason: result?.reason ?? null },
      },
    );
  }

  const degradedBackend = hasHooked ? 'session-fallback' : 'none';
  const reason = failureReasons.join('; ') || result?.reason || 'no OS scheduler available';
  const degradedResiduals = [];
  if (prevSched?.enabled && prevSched.backend && !['openclaw', 'session-fallback', 'none'].includes(prevSched.backend)) {
    const rmOld = removeSpecificBackend(paths, env, prevSched, runner, uid);
    if (!rmOld.ok) degradedResiduals.push({ ...prevSched, remove_error: rmOld.reason });
  }
  if (Array.isArray(prevSched?.residual_backends)) {
    for (const rb of prevSched.residual_backends) {
      if (!rb?.backend || ['openclaw', 'session-fallback', 'none'].includes(rb.backend)) continue;
      const rmOld = removeSpecificBackend(paths, env, rb, runner, uid);
      if (!rmOld.ok) degradedResiduals.push({ ...rb, remove_error: rmOld.reason });
    }
  }
  const degradedRecord = {
    enabled: false,
    backend: degradedBackend,
    tag: specs.tag,
    interval_hours: hours,
    launcher,
    reason,
    checked_at: new Date().toISOString(),
    cron_doctor_job: cronDoctorJobEntry(paths, env, hours),
    ...(degradedResiduals.length ? { residual_backends: degradedResiduals } : {}),
  };
  updateSyncState(paths, env, (s) => {
    s.config.interval_hours = hours;
    if (mode) s.config.mode = mode;
    s.schedule = degradedRecord;
    return s;
  });
  return {
    ok: true,
    enabled: false,
    degraded: true,
    backend: degradedBackend,
    reason,
    launcher,
    schedule: degradedRecord,
  };
}

export function removeSchedule(paths, syncState = null, env = process.env, {
  force = false,
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  runner = defaultRunner,
} = {}) {
  const liveSync = syncState ?? readSyncState(paths, env);
  const sched = liveSync?.schedule ?? null;
  const specs = scheduleSpecs(paths, env, { intervalHours: sched?.interval_hours ?? liveSync?.config?.interval_hours ?? 6 });
  const errors = [];

  const remainingResiduals = [];
  if (sched?.enabled && sched.backend && !['session-fallback', 'none', 'openclaw'].includes(sched.backend)) {
    const res = removeSpecificBackend(paths, env, sched, runner, uid);
    if (!res.ok) {
      const { residual_backends: _drop, ...primaryCopy } = sched;
      remainingResiduals.push({ ...primaryCopy, remove_error: res.reason });
      errors.push({ backend: sched.backend, reason: res.reason, raw_remove: rawRemoveCommandFor(paths, sched, env, { uid }) });
    }
  } else {
    if (platform === 'darwin' && fs.existsSync(specs.plistPath)) {
      const rec = { backend: 'launchd', plist_path: specs.plistPath, label: specs.label };
      const res = removeLaunchdBackend(env, rec, specs, runner, uid);
      if (!res.ok) {
        remainingResiduals.push({ ...rec, remove_error: res.reason });
        errors.push({ backend: 'launchd', reason: res.reason, raw_remove: rawRemoveCommandFor(paths, rec, env, { uid }) });
      }
    }
    if (platform === 'linux' && (fs.existsSync(specs.timerPath) || fs.existsSync(specs.servicePath))) {
      const rec = { backend: 'systemd', unit_name: specs.unitName, service_path: specs.servicePath, timer_path: specs.timerPath };
      const res = removeSystemdBackend(env, rec, specs, runner);
      if (!res.ok) {
        remainingResiduals.push({ ...rec, remove_error: res.reason });
        errors.push({ backend: 'systemd', reason: res.reason, raw_remove: rawRemoveCommandFor(paths, rec, env, { uid }) });
      }
    }
  }
  if (Array.isArray(sched?.residual_backends)) {
    for (const rb of sched.residual_backends) {
      if (!rb?.backend || ['session-fallback', 'none', 'openclaw'].includes(rb.backend)) continue;
      const res = removeSpecificBackend(paths, env, rb, runner, uid);
      if (!res.ok) {
        remainingResiduals.push({ ...rb, remove_error: res.reason });
        errors.push({ backend: rb.backend, reason: res.reason, raw_remove: rawRemoveCommandFor(paths, rb, env, { uid }) });
      }
    }
  }

  if (errors.length && !force) {
    const first = errors[0];
    throw new GskillsError(
      'GSKILLS_SYNC_SCHEDULE_REMOVE_FAILED',
      'Could not remove ' + first.backend + ' sync schedule (' + first.reason + '). Nothing in ' + paths.gskills + ' was deleted.',
      {
        side: 'none',
        fix: first.raw_remove + '   (or re-run with --force)',
        context: { backend: first.backend, reason: first.reason, remove_command: first.raw_remove },
      },
    );
  }

  removeSyncLauncher(paths);
  const sp = syncPaths(paths, env);
  if (fs.existsSync(sp.stateFile)) {
    try {
      updateSyncState(paths, env, (s) => {
        const nextSched = {
          ...(s.schedule && typeof s.schedule === 'object' ? s.schedule : {}),
          enabled: false,
          removed_at: new Date().toISOString(),
        };
        if (remainingResiduals.length) nextSched.residual_backends = remainingResiduals;
        else delete nextSched.residual_backends;
        s.schedule = nextSched;
        return s;
      });
    } catch {}
  }
  return {
    ok: errors.length === 0,
    forced: Boolean(errors.length && force),
    removed_backend: sched?.backend ?? null,
    errors,
  };
}

export function scheduleStatus(paths, env = process.env, {
  now = Date.now(),
  uid = typeof process.getuid === 'function' ? process.getuid() : 0,
  runner = defaultRunner,
} = {}) {
  const syncState = readSyncState(paths, env);
  const sched = syncState.schedule ?? null;
  const intervalHours = Number(sched?.interval_hours ?? syncState.config?.interval_hours) || 6;
  const specs = scheduleSpecs(paths, env, { intervalHours });
  const launcherKind = syncLauncherKind(paths);
  const stale = isSyncStale(syncState, { now });
  let liveRegistered = null;

  if (sched?.enabled) {
    if (sched.backend === 'launchd' && hasBin('launchctl', env, runner)) {
      const r = runner('launchctl', ['print', 'gui/' + uid + '/' + (sched.label ?? specs.label)], { env });
      liveRegistered = !r.error && r.status === 0;
    } else if (sched.backend === 'systemd' && hasBin('systemctl', env, runner)) {
      const r = runner('systemctl', ['--user', 'is-enabled', (sched.unit_name ?? specs.unitName) + '.timer'], { env });
      liveRegistered = !r.error && r.status === 0;
    } else if (sched.backend === 'cron' && hasBin('crontab', env, runner)) {
      const cur = readCrontab(runner, env);
      liveRegistered = cur.ok && cur.text.split(/\r?\n/).some((l) => l.includes(sched.marker ?? specs.marker));
    } else if (sched.backend === 'openclaw') {
      liveRegistered = true;
    }
  }

  return {
    enabled: Boolean(sched?.enabled),
    active: liveRegistered,
    backend: sched?.backend ?? 'none',
    tag: specs.tag,
    interval_hours: intervalHours,
    mode: syncState.config.mode,
    launcher: specs.launcher,
    launcher_kind: launcherKind,
    live_registered: liveRegistered,
    remove_command: sched?.enabled ? rawRemoveCommandFor(paths, sched, env, { uid }) : null,
    stale: stale.stale,
    stale_detail: stale,
    last_checked_at: syncState.last_checked_at ?? null,
    last_success_at: syncState.last_success_at ?? null,
    consecutive_failures: syncState.consecutive_failures ?? 0,
    run_log_path: specs.runLogFile,
    cron_doctor_job: cronDoctorJobEntry(paths, env, intervalHours),
    schedule: sched,
  };
}

export function formatInstallScheduleNotice(paths, env, res, { harnesses = [] } = {}) {
  if (!res || res.skipped) return null;
  const offCmd = homeCommand(paths, env, 'sync schedule remove');
  const printCmd = homeCommand(paths, env, 'sync schedule --backend print');
  if (res.enabled) {
    const hrs = res.schedule?.interval_hours ?? 6;
    const tag = res.schedule?.tag ?? syncPaths(paths, env).homeTag;
    return 'Scheduled automatic gskills sync (every ' + hrs + 'h via ' + res.backend + ', id ' + tag + '; makes no LLM calls); change or remove: ' + offCmd;
  }
  const hasHooked = harnesses.some((h) => HOOKED_HARNESSES.has(h));
  if (hasHooked) {
    return 'Automatic OS scheduler unavailable (' + (res.reason ?? 'unsupported') + '); using session-start Stage-1 notices instead; manual setup: ' + printCmd;
  }
  return 'Automatic OS scheduler unavailable (' + (res.reason ?? 'unsupported') + '); run ' + homeCommand(paths, env, 'sync') + ' manually or print setup: ' + printCmd;
}
