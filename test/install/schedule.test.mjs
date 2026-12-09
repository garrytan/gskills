import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildLaunchdPlist,
  buildSyncLauncherScript,
  buildSystemdUnits,
  cronDoctorJobEntry,
  deterministicMinute,
  installSchedule,
  isBunRuntimeBin,
  parseIntervalHours,
  rawRemoveCommandFor,
  removeSchedule,
  renderScheduleSnippet,
  scheduleSpecs,
  scheduleStatus,
  shouldSkipAutoSchedule,
  syncLauncherKind,
  syncLauncherPath,
  writeRollbackStubLauncher,
  writeSyncLauncher,
} from '../../lib/install/schedule.mjs';
import { readSyncState, syncPaths, updateSyncState } from '../../lib/install/sync-state.mjs';
import { refreshHermesHookAllowlistMtimes } from '../../lib/install/hermes.mjs';
import { clearKinds, readLedger, recordNotifications, syncSummaryKey } from '../../hooks/notified.mjs';
import { gskillsPaths, readJson as readJsonUtil, which } from '../../lib/install/util.mjs';
import {
  bun,
  gskills,
  install,
  jsonError,
  makeEnv,
  makeLinkedEnv,
  makeSource,
  REPO,
  run,
  testDir,
} from './helpers.mjs';

setDefaultTimeout(300_000);

function makeStandaloneHarnessEnv(root, extra = {}) {
  const binDir = path.join(root, 'shim-bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    path.join(binDir, 'codex'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.172.0"; exit 0; fi\nexit 0\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(binDir, 'claude'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.332 (Claude Code)"; exit 0; fi\nexit 0\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(binDir, 'gbrain'),
    [
      '#!/usr/bin/env bun',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("gbrain 0.60.999.0"); process.exit(0); }',
      'const gbHome = process.env.GBRAIN_HOME || path.join(process.env.HOME, ".gbrain");',
      'const storeDir = path.join(gbHome, ".gbrain-shim");',
      'const cfgFile = path.join(storeDir, "config.json");',
      'const pinsFile = path.join(storeDir, "pins.json");',
      'const rj = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return fb; } };',
      'const wj = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2)); };',
      'if (args[0] === "config" && args[1] === "get") { const cfg = rj(cfgFile, {}); if (!(args[2] in cfg)) { process.exit(1); } console.log(typeof cfg[args[2]] === "string" ? cfg[args[2]] : JSON.stringify(cfg[args[2]])); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "set") { const cfg = rj(cfgFile, {}); cfg[args[2]] = args[3]; wj(cfgFile, cfg); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "unset") { const cfg = rj(cfgFile, {}); delete cfg[args[2]]; wj(cfgFile, cfg); process.exit(0); }',
      'if (args[0] === "setup") { console.log(JSON.stringify({ ok: true, skill_resolver: { mode: "on", status: "installed", catalog: args[1] } })); process.exit(0); }',
      'if (args[0] === "skills" && args[1] === "pin") {',
      '  const ci = args.indexOf("--catalog"); const cat = ci >= 0 ? args[ci + 1] : "default";',
      '  const all = rj(pinsFile, {}); all[cat] = all[cat] ?? [];',
      '  if (args[2] === "list") { console.log(JSON.stringify({ pins: all[cat], cut: [] })); process.exit(0); }',
      '  if (args[2] === "add") { all[cat] = all[cat].filter((p) => p.name !== args[3]); all[cat].push({ name: args[3] }); wj(pinsFile, all); process.exit(0); }',
      '  if (args[2] === "remove") { all[cat] = all[cat].filter((p) => p.name !== args[3]); wj(pinsFile, all); process.exit(0); }',
      '}',
      'process.exit(0);',
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
  const env = makeLinkedEnv(root, { ...extra });
  return { ...env, PATH: binDir + ':' + env.PATH };
}

function makeStandaloneSource(root, fixture = 'skills-v1') {
  const src = makeSource(root, fixture);
  fs.writeFileSync(
    path.join(src, 'sets.json'),
    JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }, null, 2) + '\n',
  );
  return src;
}

function makeFakeCrontabRunner(initialCrontab = '') {
  let current = initialCrontab;
  const calls = [];
  const runner = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input ?? null });
    if (cmd === 'crontab') {
      if (args[0] === '-l') {
        if (!current) return { status: 1, stdout: '', stderr: 'no crontab for user' };
        return { status: 0, stdout: current, stderr: '' };
      }
      if (args[0] === '-') {
        current = String(opts.input ?? '');
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args.length === 1 && args[0] !== '-l') {
        current = fs.readFileSync(args[0], 'utf8');
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    return { status: 127, stdout: '', stderr: 'command not found: ' + cmd };
  };
  return { runner, calls, getCrontab: () => current, setCrontab: (v) => { current = v; } };
}

describe('OS scheduler backends (launchd, systemd-with-linger, account-locked crontab, print, degraded)', () => {
  test('parseIntervalHours and shouldSkipAutoSchedule enforce policy bounds and opt-outs', () => {
    expect(parseIntervalHours('6h')).toBe(6);
    expect(parseIntervalHours('24')).toBe(24);
    expect(() => parseIntervalHours('5h')).toThrow();
    expect(shouldSkipAutoSchedule({ GSKILLS_AUTO_UPDATE: 'off' }).skip).toBe(true);
    expect(shouldSkipAutoSchedule({ GSKILLS_UPDATE_CHECK: 'off' }).skip).toBe(true);
    expect(shouldSkipAutoSchedule({ CI: 'true' }).skip).toBe(true);
    expect(shouldSkipAutoSchedule({ CI: 'true' }, { forceSchedule: true }).skip).toBe(false);
    expect(shouldSkipAutoSchedule({}, { noSchedule: true }).skip).toBe(true);
    expect(shouldSkipAutoSchedule({}, { dryRun: true }).skip).toBe(true);
    expect(shouldSkipAutoSchedule({}, {}).skip).toBe(false);
  });

  test('renderScheduleSnippet (--backend print) is strictly read-only and generates valid snippets', () => {
    const root = testDir('sched-print');
    const env = makeStandaloneHarnessEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });
    const beforeFiles = fs.readdirSync(paths.gskills);

    const snip = renderScheduleSnippet(paths, env, { intervalHours: 6, backend: 'print' });
    expect(snip.interval_hours).toBe(6);
    expect(snip.cron.line).toContain('# gskills-sync:' + snip.tag);
    expect(snip.cron.line).not.toContain('%');
    expect(snip.launchd.plist).toContain('<key>StartInterval</key>');
    expect(snip.launchd.plist).toContain('<integer>21600</integer>');
    expect(snip.systemd.timer_unit).toContain('Persistent=true');
    expect(snip.systemd.timer_unit).toContain('RandomizedDelaySec=180');
    expect(snip.cron_doctor_job.name).toBe('gskills-sync-' + snip.tag);
    expect(fs.readdirSync(paths.gskills)).toEqual(beforeFiles);
  });

  test('macOS launchd registers, verifies, and removes cleanly; falls back to crontab if launchctl fails', () => {
    const root = testDir('sched-darwin');
    const env = makeStandaloneHarnessEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });

    const calls = [];
    let loaded = false;
    const darwinRunner = (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'launchctl' && args[0] === 'bootout') { loaded = false; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'launchctl' && args[0] === 'bootstrap') { loaded = true; return { status: 0, stdout: '', stderr: '' }; }
      if (cmd === 'launchctl' && args[0] === 'print') return { status: loaded ? 0 : 113, stdout: loaded ? 'state = running' : '', stderr: '' };
      return { status: 1, stdout: '', stderr: 'unexpected ' + cmd };
    };

    const res = installSchedule(paths, env, { intervalHours: 6, platform: 'darwin', uid: 501, runner: darwinRunner, harnesses: ['codex'] });
    expect(res.ok).toBe(true);
    expect(res.degraded).toBe(false);
    expect(res.backend).toBe('launchd');
    expect(fs.existsSync(res.schedule.plist_path)).toBe(true);
    expect(syncLauncherKind(paths)).toBe('live');

    const st = scheduleStatus(paths, env, { platform: 'darwin', uid: 501, runner: darwinRunner });
    expect(st.enabled).toBe(true);
    expect(st.active).toBe(true);
    expect(st.backend).toBe('launchd');
    expect(st.cron_doctor_job.name).toBe('gskills-sync-' + st.tag);

    const rem = removeSchedule(paths, null, env, { platform: 'darwin', uid: 501, runner: darwinRunner });
    expect(rem.ok).toBe(true);
    expect(fs.existsSync(res.schedule.plist_path)).toBe(false);
    expect(syncLauncherKind(paths)).toBe('missing');

    // Headless macOS SSH fallback: launchctl fails -> falls back to crontab!
    const fakeCron = makeFakeCrontabRunner('# existing user job\n0 3 * * * /usr/local/bin/backup\n');
    const sshRunner = (cmd, args, opts) => {
      if (cmd === 'launchctl') return { status: 1, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
      return fakeCron.runner(cmd, args, opts);
    };
    const resFallback = installSchedule(paths, env, { intervalHours: 12, platform: 'darwin', uid: 501, runner: sshRunner, harnesses: ['codex'] });
    expect(resFallback.ok).toBe(true);
    expect(resFallback.backend).toBe('cron');
    // Failed launchctl bootstrap must remove its orphan plist file so LaunchAgent doesn't double-fire on next GUI login!
    expect(fs.existsSync(scheduleSpecs(paths, env, { intervalHours: 12 }).plistPath)).toBe(false);
    expect(fakeCron.getCrontab()).toContain('/usr/local/bin/backup');
    expect(fakeCron.getCrontab()).toContain('# gskills-sync:' + resFallback.schedule.tag);
    // OpenClaw handoff invokes sync run-scheduled --quiet --no-jitter (honoring kill switches & backoff).
    const ocSnippet = renderScheduleSnippet(paths, env, { intervalHours: 6, backend: 'openclaw' });
    expect(ocSnippet.openclaw.stage1_command).toContain('sync run-scheduled --quiet --no-jitter');
  });

  test('Linux probes systemd linger: uses systemd when linger=yes, falls back to account-locked crontab when linger=no', () => {
    const root = testDir('sched-linux');
    const env = makeStandaloneHarnessEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });

    // Case A: linger=no -> chooses crontab instead of dying on SSH logout!
    const fakeCron = makeFakeCrontabRunner('15 2 * * * /opt/keep-me\n');
    const noLingerRunner = (cmd, args, opts) => {
      if (cmd === 'systemctl') return { status: 0, stdout: 'running\n', stderr: '' };
      if (cmd === 'loginctl') return { status: 0, stdout: 'no\n', stderr: '' };
      return fakeCron.runner(cmd, args, opts);
    };
    const resCron = installSchedule(paths, env, { intervalHours: 6, platform: 'linux', runner: noLingerRunner, harnesses: ['codex'] });
    expect(resCron.ok).toBe(true);
    expect(resCron.backend).toBe('cron');
    expect(fakeCron.getCrontab()).toContain('/opt/keep-me');
    expect(fakeCron.getCrontab()).toContain('[ -x ');
    expect(fakeCron.getCrontab()).toContain('# gskills-sync:' + resCron.schedule.tag);

    // Case B: switch backend to systemd when linger=yes -> verifies new backend BEFORE removing old cron!
    let timerEnabled = false;
    const systemdRunner = (cmd, args, opts) => {
      if (cmd === 'systemctl') {
        if (args.includes('is-system-running')) return { status: 0, stdout: 'running\n', stderr: '' };
        if (args.includes('daemon-reload')) return { status: 0, stdout: '', stderr: '' };
        if (args.includes('enable')) { timerEnabled = true; return { status: 0, stdout: '', stderr: '' }; }
        if (args.includes('is-enabled')) return { status: timerEnabled ? 0 : 1, stdout: timerEnabled ? 'enabled\n' : 'disabled\n', stderr: '' };
        if (args.includes('disable')) { timerEnabled = false; return { status: 0, stdout: '', stderr: '' }; }
      }
      if (cmd === 'loginctl') return { status: 0, stdout: 'yes\n', stderr: '' };
      return fakeCron.runner(cmd, args, opts);
    };
    const resSysd = installSchedule(paths, env, { intervalHours: 6, backend: 'systemd', platform: 'linux', runner: systemdRunner, harnesses: ['codex'] });
    expect(resSysd.ok).toBe(true);
    expect(resSysd.backend).toBe('systemd');
    expect(fs.existsSync(resSysd.schedule.timer_path)).toBe(true);
    expect(fs.existsSync(resSysd.schedule.service_path)).toBe(true);
    // Old crontab entry cleanly removed after systemd verification, unrelated entry intact!
    expect(fakeCron.getCrontab()).toContain('/opt/keep-me');
    expect(fakeCron.getCrontab()).not.toContain('# gskills-sync:' + resSysd.schedule.tag);

    // Case C: scheduler-less container degrades honestly to session-fallback!
    const rootC = testDir('sched-container');
    const envC = makeStandaloneHarnessEnv(rootC);
    const pathsC = gskillsPaths(envC);
    fs.mkdirSync(pathsC.gskills, { recursive: true });
    const noSchedRunner = () => ({ status: 127, stdout: '', stderr: 'not found' });
    const resDeg = installSchedule(pathsC, envC, { intervalHours: 6, platform: 'linux', runner: noSchedRunner, harnesses: ['claude-code'] });
    expect(resDeg.ok).toBe(true);
    expect(resDeg.degraded).toBe(true);
    expect(resDeg.backend).toBe('session-fallback');
  });

  test('writeRollbackStubLauncher produces self-contained POSIX stub that prints raw removal command and exits 1', () => {
    const root = testDir('sched-stub');
    const env = makeStandaloneHarnessEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });
    writeRollbackStubLauncher(paths, { backend: 'cron', tag: 'deadbeef1234' }, env);
    expect(syncLauncherKind(paths)).toBe('rollback-stub');
    const res = run('/bin/sh', [syncLauncherPath(paths)], env);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('rolled back to a pre-sync release');
    expect(res.stderr).toContain('crontab');
  });

  test('gskills-sync launcher emits Bun-only flags strictly for bun basename and executes exit 0 under real Node', () => {
    expect(isBunRuntimeBin('/usr/local/bin/bun')).toBe(true);
    expect(isBunRuntimeBin('/opt/bun/bin/bun')).toBe(true);
    expect(isBunRuntimeBin('bun')).toBe(true);
    expect(isBunRuntimeBin('C:\\tools\\bun\\bun.exe')).toBe(true);
    expect(isBunRuntimeBin('BUN.EXE')).toBe(true);
    expect(isBunRuntimeBin('/usr/local/bin/node')).toBe(false);
    expect(isBunRuntimeBin('/usr/bin/nodejs')).toBe(false);
    expect(isBunRuntimeBin('node.exe')).toBe(false);
    expect(isBunRuntimeBin('')).toBe(false);
    expect(isBunRuntimeBin(null)).toBe(false);

    const root = testDir('sched-node-launcher');
    const env = makeStandaloneHarnessEnv(root);
    const src = makeStandaloneSource(root, 'skills-v1');
    const rInst = install(src, ['--yes', '--harness', 'codex'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const paths = gskillsPaths(env);
    const bunScript = buildSyncLauncherScript(paths, env, { bun: '/usr/local/bin/bun' });
    expect(bunScript).toContain('--no-env-file --config=/dev/null');
    const winBunScript = buildSyncLauncherScript(paths, env, { bun: 'C:\\tools\\bun\\bun.exe' });
    expect(winBunScript).toContain('--no-env-file --config=');

    const nodeBin = which('node', process.env);
    expect(nodeBin, 'node runtime must be available in test environment').toBeTruthy();

    const launcherPath = writeSyncLauncher(paths, env, { bun: nodeBin, force: true });
    const nodeScript = fs.readFileSync(launcherPath, 'utf8');
    expect(nodeScript).toContain('exec ' + nodeBin + ' "$_gskills_cli" sync run-scheduled "$@"');
    expect(nodeScript).not.toContain('--no-env-file');
    expect(nodeScript).not.toContain('--config=');

    // Execute generated launcher directly under real Node past the shell kill-switch
    // (using an active backoff window so sync run-scheduled executes in-process under Node
    // without touching any network and exits 0 instead of Node exit 9).
    updateSyncState(paths, env, (s) => {
      s.backoff_until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      return s;
    });
    const runEnv = { ...env };
    delete runEnv.GSKILLS_UPDATE_CHECK;
    delete runEnv.GSKILLS_AUTO_UPDATE;
    const nodeExec = run('/bin/sh', [launcherPath, '--no-jitter', '--json'], runEnv);
    expect(nodeExec.status, nodeExec.out).toBe(0);
    const body = JSON.parse(nodeExec.stdout.trim().split('\n').pop());
    expect(body.command).toBe('sync run-scheduled');
    expect(body.status).toBe('skipped_backoff');
    expect(body.exit_code).toBe(0);

    // Kill-switch GSKILLS_UPDATE_CHECK=off also exits 0 cleanly.
    const killSwitch = run('/bin/sh', [launcherPath], { ...runEnv, GSKILLS_UPDATE_CHECK: 'off' });
    expect(killSwitch.status, killSwitch.out).toBe(0);

    // Under a real Node process with no bun in PATH, default buildSyncLauncherScript
    // falls back to node with zero Bun-only flags; when bun IS in PATH, it prefers bun + flags.
    const schedModUrl = path.join(REPO, 'lib', 'install', 'schedule.mjs');
    const utilModUrl = path.join(REPO, 'lib', 'install', 'util.mjs');
    const probeCode = [
      'import { buildSyncLauncherScript } from ' + JSON.stringify(schedModUrl) + ';',
      'import { gskillsPaths } from ' + JSON.stringify(utilModUrl) + ';',
      'const paths = gskillsPaths(process.env);',
      'const script = buildSyncLauncherScript(paths, process.env);',
      'process.stdout.write(script.trim().split(String.fromCharCode(10)).pop() + String.fromCharCode(10));',
    ].join(' ');
    const noBunEnv = { ...runEnv, PATH: path.dirname(nodeBin) + ':/usr/bin:/bin' };
    // Ensure a PATH directory guaranteed to have no bun binary
    const emptyBinDir = path.join(root, 'empty-bin');
    fs.mkdirSync(emptyBinDir, { recursive: true });
    const nodeOnlyProbe = run(nodeBin, ['--input-type=module', '-e', probeCode], { ...noBunEnv, PATH: emptyBinDir });
    expect(nodeOnlyProbe.status, nodeOnlyProbe.out).toBe(0);
    expect(nodeOnlyProbe.stdout.trim()).toContain(nodeBin);
    expect(nodeOnlyProbe.stdout).not.toContain('--no-env-file');
    expect(nodeOnlyProbe.stdout).not.toContain('--config=');

    const bunBinDir = path.join(root, 'fake-bun-dir');
    fs.mkdirSync(bunBinDir, { recursive: true });
    const fakeBunPath = path.join(bunBinDir, 'bun');
    fs.writeFileSync(fakeBunPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const nodeWithBunProbe = run(nodeBin, ['--input-type=module', '-e', probeCode], { ...noBunEnv, PATH: bunBinDir });
    expect(nodeWithBunProbe.status, nodeWithBunProbe.out).toBe(0);
    expect(nodeWithBunProbe.stdout).toContain(fakeBunPath);
    expect(nodeWithBunProbe.stdout).toContain('--no-env-file --config=/dev/null');

    // Versioned Bun executable (basename != 'bun') still keeps --no-env-file --config=/dev/null
    // because resolveLauncherRuntime checks process.versions.bun for the active process.
    const verBunPath = path.join(root, 'bun-1.4-custom');
    fs.symlinkSync(bun(), verBunPath);
    const verBunProbe = run(verBunPath, ['-e', probeCode], { ...noBunEnv, PATH: emptyBinDir });
    expect(verBunProbe.status, verBunProbe.out).toBe(0);
    expect(verBunProbe.stdout).toContain('--no-env-file --config=/dev/null');
  });
});

describe('Uninstall, rollback, hooks, and Hermes hook allowlist mtime integration', () => {
  test('uninstall removes sync/, app-generations/, sync.lock, bin/gskills-sync, preserves staged work in keepDir, and aborts before delete on schedule removal failure', () => {
    const root = testDir('sched-uninstall');
    const env = makeStandaloneHarnessEnv(root);
    const src = makeStandaloneSource(root, 'skills-v1');
    const rInst = install(src, ['--yes', '--harness', 'codex'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const paths = gskillsPaths(env);
    // Create staged merge work + live sync launcher + run log + app-generations
    const stagedFile = path.join(paths.gskills, 'sync', 'staged', 'sync-test-1', 'demo', 'SKILL.md');
    fs.mkdirSync(path.dirname(stagedFile), { recursive: true });
    fs.writeFileSync(stagedFile, 'staged work to preserve\n');
    writeSyncLauncher(paths, env, { force: true });
    const sp = syncPaths(paths, env);
    const jobLogDir = path.dirname(sp.runLogFile);
    fs.mkdirSync(jobLogDir, { recursive: true });
    fs.writeFileSync(sp.runLogFile, '{"runId":"r1","t":"2026-12-08T00:00:00.000Z","event":"start"}\n');
    // Also place a sibling home's run log directory to prove uninstall preserves it!
    const siblingLogDir = path.join(sp.runLogDir, 'gskills-sync-otherhome123');
    fs.mkdirSync(siblingLogDir, { recursive: true });
    fs.writeFileSync(path.join(siblingLogDir, 'runs.jsonl'), '{"runId":"other"}\n');

    // Simulate a registered systemd schedule whose removal fails (without systemctl) -> uninstall MUST abort with GSKILLS_SYNC_SCHEDULE_REMOVE_FAILED before deleting ~/.gskills!
    updateSyncState(paths, env, (s) => {
      s.schedule = { enabled: true, backend: 'cron', interval_hours: 6, tag: sp.tag };
      return s;
    });
    const failBinDir = path.join(root, 'fail-cron-bin');
    fs.mkdirSync(failBinDir, { recursive: true });
    fs.writeFileSync(path.join(failBinDir, 'crontab'), '#!/bin/sh\necho "crontab permission denied" >&2\nexit 1\n', { mode: 0o755 });
    const noCronEnv = { ...env, PATH: failBinDir + ':' + env.PATH };
    const rFail = gskills(['uninstall', '--yes', '--json'], noCronEnv);
    expect(rFail.status, rFail.out).not.toBe(0);
    expect(jsonError(rFail)?.code, rFail.out).toBe('GSKILLS_SYNC_SCHEDULE_REMOVE_FAILED');
    // Nothing in ~/.gskills deleted!
    expect(fs.existsSync(paths.state)).toBe(true);
    expect(fs.existsSync(stagedFile)).toBe(true);

    // Override with --force -> cleans up sync/, bin/gskills-sync, run-logs, and preserves sync/staged into gskills-kept-*!
    const rForce = gskills(['uninstall', '--yes', '--force'], noCronEnv);
    expect(rForce.status, rForce.out).toBe(0);
    expect(fs.existsSync(path.join(paths.gskills, 'sync'))).toBe(false);
    expect(fs.existsSync(syncLauncherPath(paths))).toBe(false);
    expect(fs.existsSync(jobLogDir)).toBe(false);
    expect(fs.existsSync(path.join(siblingLogDir, 'runs.jsonl'))).toBe(true);

    const keptDirs = fs.readdirSync(paths.home).filter((n) => n.startsWith('gskills-kept-'));
    expect(keptDirs.length).toBeGreaterThan(0);
    const preserved = path.join(paths.home, keptDirs[0], 'sync', 'staged', 'sync-test-1', 'demo', 'SKILL.md');
    expect(fs.existsSync(preserved)).toBe(true);
  });

  test('hooks/gskills-hook.mjs emits deduplicated <gskills_sync> notice, suppresses under GSKILLS_SYNC_CHILD=1, and clears via clearKinds', () => {
    const root = testDir('sched-hook');
    const env = makeStandaloneHarnessEnv(root);
    const src = makeStandaloneSource(root, 'skills-v1');
    const rInst = install(src, ['--yes', '--harness', 'codex'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const paths = gskillsPaths(env);
    updateSyncState(paths, env, (s) => {
      s.last_sync_id = 'sync-hook-1';
      s.last_status = 'needs_agent';
      s.pending_queue = [{ item_id: 'merge_clash:demo', skill: 'demo', kind: 'merge_clash', human_only: false, sync_id: 'sync-hook-1', attempts: 0 }];
      return s;
    });

    const hookScript = path.join(paths.app, 'hooks', 'gskills-hook.mjs');
    // 1. First Codex SessionStart emits <gskills_sync> notice!
    const r1 = run(bun(), [hookScript, 'session-start', '--harness', 'codex'], env, { input: JSON.stringify({ session_id: 's1' }) });
    expect(r1.status, r1.out).toBe(0);
    expect(r1.stdout).toContain('<gskills_sync>');
    expect(r1.stdout).toContain('sync --context');

    // 2. Second immediate SessionStart deduplicates the identical sync notice via notified ledger!
    const r2 = run(bun(), [hookScript, 'session-start', '--harness', 'codex'], env, { input: JSON.stringify({ session_id: 's2' }) });
    expect(r2.status, r2.out).toBe(0);
    expect(r2.stdout).not.toContain('<gskills_sync>');

    // 3. Clearing via clearKinds(paths.gskills, ['sync']) removes sync ledger entries cleanly!
    clearKinds(paths.gskills, ['sync']);
    const afterClear = readLedger(paths.gskills);
    expect(afterClear.entries.some((e) => e.kind === 'sync')).toBe(false);

    // 4. GSKILLS_SYNC_CHILD=1 suppresses <gskills_sync> notice completely (even with cleared ledger)!
    const rChild = run(bun(), [hookScript, 'session-start', '--harness', 'codex'], { ...env, GSKILLS_SYNC_CHILD: '1' }, { input: JSON.stringify({ session_id: 's3' }) });
    expect(rChild.status, rChild.out).toBe(0);
    expect(rChild.stdout).not.toContain('<gskills_sync>');

    // 5. Hermes pre-llm-call also emits <gskills_sync> cleanly and records under harness 'hermes'!
    const stNow = readJsonUtil(paths.state);
    stNow.harnesses.hermes = { version: '1.0.0', home: path.join(paths.home, '.hermes') };
    fs.writeFileSync(paths.state, JSON.stringify(stNow, null, 2) + '\n');
    const rHermes = run(bun(), [hookScript, 'pre-llm-call', '--harness', 'hermes'], env, { input: JSON.stringify({ session_id: 'h1', extra: { platform: 'cli', is_first_turn: true, user_message: 'hello' } }) });
    expect(rHermes.status, rHermes.out).toBe(0);
    expect(rHermes.stdout).toContain('<gskills_sync>');
    const ledH = readLedger(paths.gskills);
    expect(ledH.entries.some((e) => e.harness === 'hermes' && e.kind === 'sync')).toBe(true);
  });

  test('refreshHermesHookAllowlistMtimes updates stale allowlist mtime for gskills-owned hook scripts', () => {
    const root = testDir('sched-hermes-mtime');
    const env = makeStandaloneHarnessEnv(root);
    const paths = gskillsPaths(env);
    const hermesHome = path.join(paths.home, '.hermes');
    const hookFile = path.join(paths.app, 'hooks', 'gskills-hook.mjs');
    fs.mkdirSync(path.dirname(hookFile), { recursive: true });
    fs.mkdirSync(hermesHome, { recursive: true });
    fs.writeFileSync(hookFile, '#!/usr/bin/env bun\n');
    const realMtime = Math.floor(fs.statSync(hookFile).mtimeMs);
    const allowlistPath = path.join(hermesHome, 'shell-hooks-allowlist.json');
    const ownedCmd = bun() + ' ' + hookFile + ' hermes-pre-llm-call';
    fs.writeFileSync(allowlistPath, JSON.stringify({
      version: 1,
      approvals: [
        { event: 'pre_llm_call', command: ownedCmd, script_path: hookFile, script_mtime_at_approval: 1.0, approved: true },
        { event: 'pre_llm_call', command: '/usr/local/bin/other-hook.sh', script_path: '/usr/local/bin/other-hook.sh', script_mtime_at_approval: 2.0, approved: true },
      ],
    }, null, 2) + '\n');

    const res = refreshHermesHookAllowlistMtimes(paths, {
      harnesses: {
        hermes: {
          home: hermesHome,
          allowlist_file: allowlistPath,
          owned: { approvals: [{ event: 'pre_llm_call', command: ownedCmd }] },
        },
      },
    }, env);
    expect(res.ok).toBe(true);
    expect(res.refreshed).toBe(1);
    const updated = readJsonUtil(allowlistPath);
    expect(updated.approvals[0].script_mtime_at_approval).not.toBe(1.0);
    expect(Number(updated.approvals[0].script_mtime_at_approval ?? updated.approvals[0].script_mtime)).not.toBe(1.0);
    // Unrelated user hook mtime untouched!
    expect(updated.approvals[1].script_mtime_at_approval).toBe(2.0);
  });

  test('backend switching retains failed prior triggers in residual_backends and release-train uses lightweight manifest blob tags', () => {
    const root = testDir('sched-residual');
    const env = makeStandaloneHarnessEnv(root);
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.gskills, { recursive: true });
    let crontabBody = '';
    let failCronWrite = false;
    const fakeRunner = (cmd, args, opts) => {
      if (cmd === 'crontab') {
        if (args[0] === '-l') return crontabBody ? { status: 0, stdout: crontabBody, stderr: '', error: null } : { status: 1, stdout: '', stderr: 'no crontab', error: null };
        if (args[0] === '-') {
          if (failCronWrite) return { status: 1, stdout: '', stderr: 'crontab permission denied', error: null };
          crontabBody = opts?.input ?? '';
          return { status: 0, stdout: '', stderr: '', error: null };
        }
      }
      if (cmd === 'systemctl') return { status: 0, stdout: 'enabled\n', stderr: '', error: null };
      if (cmd === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '', error: null };
      return { status: 1, stdout: '', stderr: 'not found', error: null };
    };
    const fakeEnv = { ...env, PATH: '/usr/bin:/bin' };
    // Put stub executables on a temp binDir so hasBin succeeds
    const binDir = path.join(root, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const b of ['crontab', 'systemctl', 'loginctl']) {
      const fp = path.join(binDir, b);
      fs.writeFileSync(fp, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const stubEnv = { ...fakeEnv, PATH: binDir + ':' + fakeEnv.PATH };

    // 1. Install cron backend cleanly
    const cRes = installSchedule(paths, stubEnv, { backend: 'cron', platform: 'linux', runner: fakeRunner, force: true });
    expect(cRes.ok).toBe(true);
    expect(cRes.backend).toBe('cron');
    expect(crontabBody).toContain('gskills-sync:');

    // 2. Switch cron -> systemd while crontab removal fails: must preserve residual_backends
    failCronWrite = true;
    const sRes = installSchedule(paths, stubEnv, { backend: 'systemd', platform: 'linux', runner: fakeRunner, force: true });
    expect(sRes.ok).toBe(true);
    expect(sRes.backend).toBe('systemd');
    expect(sRes.warning).toContain('cron');
    const stAfter = readSyncState(paths, stubEnv);
    expect(stAfter.schedule.residual_backends?.length).toBe(1);
    expect(stAfter.schedule.residual_backends[0].backend).toBe('cron');

    // 3. removeSchedule must still fail while residual cron removal fails
    expect(() => removeSchedule(paths, null, stubEnv, { platform: 'linux', runner: fakeRunner })).toThrow(/Could not remove cron/);

    // 4. Once crontab removal succeeds, removeSchedule cleans residual_backends cleanly
    failCronWrite = false;
    const rmOk = removeSchedule(paths, null, stubEnv, { platform: 'linux', runner: fakeRunner });
    expect(rmOk.ok).toBe(true);
    expect(crontabBody).not.toContain('gskills-sync:');
    expect(readSyncState(paths, stubEnv).schedule.residual_backends).toBeUndefined();

    // 4b. Forced removal of a failing primary trigger preserves it in residual_backends for a later switch!
    const cRes2 = installSchedule(paths, stubEnv, { backend: 'cron', platform: 'linux', runner: fakeRunner, force: true });
    expect(cRes2.ok).toBe(true);
    failCronWrite = true;
    const forcedRm = removeSchedule(paths, null, stubEnv, { platform: 'linux', runner: fakeRunner, force: true });
    expect(forcedRm.forced).toBe(true);
    expect(readSyncState(paths, stubEnv).schedule.residual_backends?.some((r) => r.backend === 'cron')).toBe(true);
    failCronWrite = false;
    const nextSys = installSchedule(paths, stubEnv, { backend: 'systemd', platform: 'linux', runner: fakeRunner, force: true });
    expect(nextSys.ok).toBe(true);
    expect(readSyncState(paths, stubEnv).schedule.residual_backends).toBeUndefined();
    expect(crontabBody).not.toContain('gskills-sync:');

    // 4c. When $GSKILLS_HOME/bin is a regular file, syncLauncherKind returns missing and removeSchedule preserves it
    const binFileHome = path.join(root, 'bin-file-home');
    fs.mkdirSync(binFileHome, { recursive: true });
    const binFileEnv = { ...stubEnv, GSKILLS_HOME: binFileHome };
    const binFilePaths = gskillsPaths(binFileEnv);
    fs.writeFileSync(path.join(binFileHome, 'bin'), 'user file\n');
    expect(syncLauncherKind(binFilePaths)).toBe('missing');
    expect(writeRollbackStubLauncher(binFilePaths, { backend: 'cron' }, binFileEnv)).toBe(false);
    expect(removeSchedule(binFilePaths, null, binFileEnv, { platform: 'linux', runner: fakeRunner }).ok).toBe(true);
    expect(fs.readFileSync(path.join(binFileHome, 'bin'), 'utf8')).toBe('user file\n');

    // 4d. Hook sync notice fingerprint stays stable across idle syncState.revision bumps (never re-fires 4x/day)
    updateSyncState(paths, stubEnv, (s) => {
      s.pending_queue = [{ item_id: 'clash:a', skill: 'alpha', kind: 'merge_clash', human_only: false, sync_id: 'sync-rev-1', attempts: 0 }];
      return s;
    });
    const hEnv1 = { ...stubEnv, GSKILLS_HOME: paths.gskills };
    const hookScript = path.join(REPO, 'hooks', 'gskills-hook.mjs');
    fs.writeFileSync(paths.state, JSON.stringify({ version: 1, skills: {}, harnesses: { 'claude-code': {}, codex: {} } }));
    const hRun1 = run(bun(), [hookScript, 'session-start', '--harness', 'codex'], hEnv1, { input: JSON.stringify({ session_id: 'rev-sess-1' }) });
    expect(hRun1.stdout).toContain('<gskills_sync>');
    // Idle tick updates last_checked_at and bumps revision without changing pending_queue
    updateSyncState(paths, stubEnv, (s) => { s.last_checked_at = new Date().toISOString(); return s; });
    const hRun2 = run(bun(), [hookScript, 'session-start', '--harness', 'codex'], hEnv1, { input: JSON.stringify({ session_id: 'rev-sess-2' }) });
    expect(hRun2.stdout).not.toContain('<gskills_sync>');

    // 5. release-train.yml must publish lightweight manifest blob tags (never annotated -a)
    const wf = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'release-train.yml'), 'utf8');
    expect(wf).not.toContain('git tag -a "manifest/');
    expect(wf).toContain('git tag "manifest/$NEXT_TAG" "$BLOB_SHA"');
    expect(wf).toContain('cat-file", "blob"');
  });
});
