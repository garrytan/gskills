import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { lockStale } from '../../lib/follow/follows.mjs';
import { isOtherProgram, lockHeld, parsePs, procStartTime } from '../../lib/install/lock-holder.mjs';
import { takeLock } from '../../lib/install/main.mjs';
import { acquireSyncLock } from '../../lib/install/sync-state.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { bun, gskills, install, makeLinkedEnv, makeSource, run, testDir } from './helpers.mjs';

setDefaultTimeout(300_000);

const started = [];
const program = (cmd = 'sleep', args = ['300'], opts = {}) => { const p = spawn(cmd, args, { stdio: 'ignore', ...opts }); started.push(p); return p; };
afterAll(() => { for (const p of started) try { p.kill('SIGKILL'); } catch {} });

const HOURS_AGO = 3 * 3600_000;
const leftBehind = (file, text, ago = HOURS_AGO) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const t = new Date(Date.now() - ago);
  fs.utimesSync(file, t, t);
};
const ARGS = ['--yes', '--no-schedule', '--harness', 'codex'];

function installed(label) {
  const root = testDir(label);
  const env = makeLinkedEnv(root);
  const src = makeSource(root, 'skills-v1');
  const first = install(src, ARGS, env);
  expect(first.status, first.out).toBe(0);
  const paths = gskillsPaths(env);
  return { env, src, paths, lock: path.join(paths.gskills, 'install.lock') };
}
const stopIn = (h, step) => {
  const env = { ...h.env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: 'start' };
  expect(install(h.src, ARGS, env).status).not.toBe(0);
};
const until = async (what) => { for (let i = 0; i < 3000 && !what(); i++) await Bun.sleep(5); expect(Boolean(what())).toBe(true); };

describe('a lock whose process number belongs to another program now', () => {
  test('an install that stopped is finished after a restart, and sync status says it is unfinished until then', () => {
    const h = installed('lock-other-program');
    stopIn(h, 'skills');
    expect(fs.existsSync(h.lock)).toBe(true);
    leftBehind(h.lock, program().pid + '\n');

    const json = gskills(['sync', 'status', '--json'], h.env);
    expect(json.status, json.out).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ status: 'unfinished', code: 'GSKILLS_PARTIAL_INSTALL', data: { unfinished_install: { step: 'skills', running: false } } });
    expect(gskills(['sync', 'status'], h.env).out).toMatch(/stopped before it finished, at step "skills"\. To finish it: .+ sync\n/);

    const again = install(h.src, ARGS, h.env);
    expect(again.status, again.out).toBe(0);
    expect(fs.existsSync(h.lock)).toBe(false);
    const status = gskills(['sync', 'status'], h.env);
    expect(status.status, status.out).toBe(0);
    expect(status.out).toContain('ok, 0 queued');
  });

  test('a lock that saved another start is taken over at once, and one with the same start never', () => {
    const paths = gskillsPaths({ HOME: testDir('lock-saved-start') });
    const lock = path.join(paths.gskills, 'install.lock');
    const other = program().pid;
    leftBehind(lock, other + '\n\nstart 1\n', 0);
    takeLock(paths)();
    expect(fs.existsSync(lock)).toBe(false);
    leftBehind(lock, other + '\n\nstart ' + procStartTime(other) + '\n');
    expect(() => takeLock(paths)).toThrow('is running (process ' + other + ')');
  });

  test('the other locks gskills keeps are taken over too', () => {
    const h = installed('lock-other-program-rest');
    const other = program().pid;
    const save = h.paths.mine + '.lock';
    leftBehind(save, other + ' 00000000-0000-4000-8000-000000000000\n');
    const saved = gskills(['mine', 'save'], h.env);
    expect(saved.status, saved.out).toBe(0);
    expect(fs.existsSync(save)).toBe(false);

    const follow = path.join(h.paths.gskills, 'follow', 'follow.lock');
    leftBehind(follow, other + '\n');
    expect(lockStale(follow)).toBe(true);

    leftBehind(path.join(h.paths.gskills, 'sync.lock'), JSON.stringify({ pid: other, proc_start_time: null, started_at: new Date(Date.now() - HOURS_AGO).toISOString(), token: 'old' }) + '\n');
    acquireSyncLock(h.paths, h.env).release();

    leftBehind(h.lock, 'not a number\n');
    leftBehind(h.lock + '.reap', other + '\nold\n');
    takeLock(h.paths)();
    expect(fs.existsSync(h.lock + '.reap')).toBe(false);
  });

  test.skipIf(process.platform !== 'linux')('a program that ended but was never cleaned up holds no lock', async () => {
    const parent = spawn('sh', ['-c', 'sleep 0.1 & echo $!; exec sleep 300'], { stdio: ['ignore', 'pipe', 'ignore'] });
    started.push(parent);
    const pid = Number(await new Promise((done) => parent.stdout.once('data', (d) => done(String(d)))));
    expect(lockHeld(pid, Date.now())).toBe(true);
    await until(() => / Z /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')));
    expect(lockHeld(pid, Date.now())).toBe(false);
  });
});

describe('a lock that is still held', () => {
  test('a second gskills command refuses while a real one runs, whatever the times say and whatever it is called', async () => {
    const h = installed('lock-real-holder');
    const renamed = path.join(h.src, 'setup.mjs');
    fs.symlinkSync('install.mjs', renamed);
    const first = program(bun(), [renamed, ...ARGS], { env: h.env });
    const ended = new Promise((done) => first.once('exit', done));
    await until(() => fs.existsSync(h.lock) && fs.existsSync(h.paths.unfinished));
    first.kill('SIGSTOP');
    const held = fs.readFileSync(h.lock, 'utf8');
    expect(held.split('\n')[0]).toBe(String(first.pid));

    const refused = (text) => {
      const second = install(h.src, ARGS, h.env);
      expect(second.status, second.out).toBe(2);
      expect(second.out).toContain(text);
      expect(fs.readFileSync(h.lock, 'utf8')).toBe(text === 'is running' ? held : first.pid + '\n');
    };
    refused('is running');
    expect(JSON.parse(gskills(['sync', 'status', '--json'], h.env).stdout)).toMatchObject({ status: 'installing', exit_code: 0 });
    const early = new Date(Date.now() - HOURS_AGO);
    fs.utimesSync(h.lock, early, early);
    refused('is running');
    fs.writeFileSync(h.lock, first.pid + '\n');
    fs.utimesSync(h.lock, early, early);
    refused('may still be running');
    fs.writeFileSync(h.lock, held);

    first.kill('SIGCONT');
    expect(await ended).toBe(0);
    expect(install(h.src, ARGS, h.env).status).toBe(0);
  });

  test('when gskills can\'t tell, it refuses and names the command that ends the lock', () => {
    const h = installed('lock-unknown-holder');
    const other = program().pid;
    fs.writeFileSync(h.lock, other + '\n');
    const r = install(h.src, ARGS, h.env);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain('may still be running');
    const fix = /Fix: +See what process \d+ is: (.+?)   If it is not a gskills command, run: (grep .+? && rm .+?)   Then/;
    const [, look, end] = r.out.split('\n').find((l) => l.includes('Fix:')).match(fix);
    expect(run('sh', ['-c', look], h.env).out).toContain('sleep');
    fs.writeFileSync(h.lock, '1\n');
    expect(run('sh', ['-c', end], h.env).status).toBe(1);
    expect(fs.readFileSync(h.lock, 'utf8')).toBe('1\n');
    fs.writeFileSync(h.lock, other + '\n');
    expect(run('sh', ['-c', end], h.env).status).toBe(0);
    expect(install(h.src, ARGS, h.env).status).toBe(0);
  });

  test('only what can\'t be a gskills command counts as another program', () => {
    const other = (command, program = '/usr/bin/node') => isOtherProgram({ command, program });
    expect(['openclaw gateway run', 'openclaw-gateway', 'node /srv/node_modules/openclaw/dist/index.js gateway', 'node openclaw.mjs gateway'].map((c) => other(c))).toEqual([true, true, true, true]);
    expect(other('python3 worker.py', '/usr/bin/python3.12')).toBe(true);
    expect(['bun /home/me/.gskills/app/lib/install/cli.mjs sync', 'node ./install.mjs', 'node setup.mjs --harness openclaw', 'maintenance', ''].map((c) => other(c))).toEqual([false, false, false, false, false]);
    expect(other('sh /home/me/.gskills/bin/gskills-mine-save', '/bin/sh')).toBe(false);
    expect(other('worker', '')).toBe(false);
  });

  test('what ps prints is read the same everywhere', () => {
    const at = Date.parse('2026-01-02T03:04:05Z');
    expect(parsePs('Ss   Fri Jan  2 03:04:05 2026 node /srv/chat gateway run')).toEqual({ startedAt: at, command: 'node /srv/chat gateway run', dead: false });
    expect(parsePs('Z+   Fri Jan  2 03:04:05 2026 (node)').dead).toBe(true);
    expect(parsePs(null)).toEqual({ startedAt: NaN, command: '', dead: false });
  });
});
