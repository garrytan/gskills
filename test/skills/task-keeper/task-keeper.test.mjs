// Copy, check, delete and restore, and the ways each can be refused. No network:
// a folder on disk stands in for the bucket.
import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const KEEPER = join(import.meta.dir, '..', '..', '..', 'skills', 'task-keeper', 'scripts', 'task-keeper.mjs');

function box() {
  const b = mkdtempSync(join(tmpdir(), 'keeper-'));
  mkdirSync(join(b, 'work'));
  const env = {
    ...process.env,
    TASK_KEEPER_HOME: join(b, 'home'),
    TASK_KEEPER_ROOT: join(b, 'work'),
    TASK_KEEPER_BACKUP_DIR: join(b, 'copies'),
  };
  const run = (args, extra = {}, input) => spawnSync(process.execPath, [KEEPER, ...args], { env: { ...env, ...extra }, input, encoding: 'utf8' });
  const put = (rel, body) => {
    const p = join(b, 'work', rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  const prune = (...paths) => run(['prune'], {}, paths.join('\0') + '\0');
  return { b, env, run, put, prune, done: () => rmSync(b, { recursive: true, force: true }) };
}

test('a copy is made, deleted, and restored with the same bytes', () => {
  const x = box();
  const f = x.put('report/out/chart.csv', 'a,b\n1,2\n'.repeat(2000));
  expect(x.run(['backup']).status).toBe(0);
  expect(x.run(['allow-delete', 'on']).status).toBe(0);
  expect(x.prune(f).stdout.trim()).toBe('1');
  expect(existsSync(f)).toBe(false);
  const r = x.run(['restore', 'report', '--to', join(x.b, 'out')]);
  expect(r.status, r.stderr).toBe(0);
  expect(readFileSync(join(x.b, 'out', 'report', 'out', 'chart.csv'), 'utf8')).toBe('a,b\n1,2\n'.repeat(2000));
  x.done();
});

test('deletion is off until a person turns it on', () => {
  const x = box();
  const f = x.put('t/a.bin', 'hello');
  expect(x.run(['backup']).status).toBe(0);
  expect(x.prune(f).stdout.trim()).toBe('0');
  expect(existsSync(f)).toBe(true);
  x.done();
});

test('a file that changed after its copy is kept, then copied again', () => {
  const x = box();
  const f = x.put('t/a.txt', 'first');
  x.run(['backup']);
  x.run(['allow-delete', 'on']);
  writeFileSync(f, 'second');
  expect(x.prune(f).stdout.trim()).toBe('0');
  expect(existsSync(f)).toBe(true);
  expect(x.run(['backup']).status).toBe(0);
  expect(x.prune(f).stdout.trim()).toBe('1');
  x.run(['restore', 't', '--to', join(x.b, 'out')]);
  expect(readFileSync(join(x.b, 'out', 't', 'a.txt'), 'utf8')).toBe('second');
  x.done();
});

test('a copy that was changed after it was checked is refused on restore', () => {
  const x = box();
  x.put('t/a.txt', 'body');
  expect(x.run(['backup']).status).toBe(0);
  const key = JSON.parse(readFileSync(join(x.b, 'home', 'ledger.json'), 'utf8')).files['t/a.txt'].key;
  writeFileSync(join(x.b, 'copies', key), 'other bytes');
  const r = x.run(['restore', 't', '--to', join(x.b, 'out')]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('damaged');
  x.done();
});

test('a backup that cannot reach storage copies nothing and deletes nothing', () => {
  const x = box();
  const f = x.put('t/a.txt', 'body');
  // A read-only copy folder fails the write that stores the copy.
  const home = join(x.b, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(x.b, 'afile'), 'x');
  const r = x.run(['backup'], { TASK_KEEPER_BACKUP_DIR: join(x.b, 'afile', 'nested') });
  expect(r.status).toBe(1);
  x.run(['allow-delete', 'on']);
  expect(x.prune(f).stdout.trim()).toBe('0');
  expect(existsSync(f)).toBe(true);
  x.done();
});

test('keys are kept on disk and never copied', () => {
  const x = box();
  const env = x.put('t/.env', 'TOKEN=abc');
  const key = x.put('t/notes.txt', 'AKIA' + 'ABCDEFGHIJKLMNOP and more text');
  const ok = x.put('t/out.txt', 'a result that is worth keeping');
  expect(x.run(['backup']).status).toBe(0);
  x.run(['allow-delete', 'on']);
  expect(x.prune(env, key, ok).stdout.trim()).toBe('1');
  expect(existsSync(env)).toBe(true);
  expect(existsSync(key)).toBe(true);
  expect(existsSync(ok)).toBe(false);
  const status = JSON.parse(x.run(['status']).stdout);
  expect(status.looksLikeKeys.sort()).toEqual(['t/.env', 't/notes.txt']);
  x.done();
});

test('start writes a METHOD.md and finish refuses until it is filled in', () => {
  const x = box();
  expect(x.run(['start', 'guide', 'Make a guide']).status).toBe(0);
  expect(x.run(['finish', 'guide']).status).toBe(1);
  x.put('guide/METHOD.md', '# guide\nRun build.sh to make it again.\n');
  const r = x.run(['finish', 'guide']);
  expect(r.status, r.stderr).toBe(0);
  expect(x.run(['find', 'build.sh']).stdout).toContain('guide');
  x.done();
});

test('paths outside the work folder are never deleted, and neither is a symlink', () => {
  const x = box();
  const precious = join(x.b, 'precious');
  writeFileSync(precious, '1');
  const link = join(x.b, 'work', 't', 'escape');
  mkdirSync(join(x.b, 'work', 't'), { recursive: true });
  symlinkSync(precious, link);
  x.run(['allow-delete', 'on']);
  expect(x.prune(precious, join(x.b, 'work', '..', 'precious')).stdout.trim()).toBe('0');
  expect(x.prune(link).stdout.trim()).toBe('0');
  expect(existsSync(precious)).toBe(true);
  x.done();
});

test('a start that lands during a slow backup keeps both records', async () => {
  const x = box();
  // Many small files make the copy run slow enough that the second command starts while it is still working.
  for (let i = 0; i < 400; i += 1) x.put('report/part-' + i + '.txt', 'x'.repeat(2048));
  const lock = join(x.env.TASK_KEEPER_HOME, 'ledger.lock');
  const call = (args) => {
    // The child's output is dropped on purpose: a pipe nobody reads would fill up and stall the copy.
    const child = spawn(process.execPath, [KEEPER, ...args], { env: x.env, stdio: 'ignore' });
    const done = new Promise((r) => child.on('exit', (code) => r({ code })));
    return { child, done };
  };
  const backup = call(['backup']);
  const until = Date.now() + 30000;
  while (!existsSync(lock) && Date.now() < until) await new Promise((r) => setTimeout(r, 2));
  expect(existsSync(lock), 'the backup took the ledger lock').toBe(true);
  // This start runs while the backup still holds the lock: it waits, then reads the ledger
  // again with the lock held, so neither record is written over the other.
  const started = call(['start', 'other', 'a different task']);
  const [b, s] = await Promise.all([backup.done, started.done]);
  expect(b.code).toBe(0);
  expect(s.code).toBe(0);
  const ledger = JSON.parse(readFileSync(join(x.env.TASK_KEEPER_HOME, 'ledger.json'), 'utf8'));
  expect(Object.keys(ledger.tasks)).toContain('other'); // the record start wrote
  expect(Object.keys(ledger.files).length).toBe(400); // the records the backup wrote
  expect(existsSync(lock)).toBe(false); // the lock is released when both commands are done
  x.done();
}, 60000);

test('status --check is ok after a clean run and reports an empty one', () => {
  const x = box();
  x.put('t/a.txt', 'body');
  expect(x.run(['status', '--check']).status).toBe(1);
  expect(x.run(['backup']).status).toBe(0);
  expect(x.run(['status', '--check']).stdout.trim()).toBe('ok');
  const s = JSON.parse(x.run(['status']).stdout);
  expect(s.deletion).toBe('off');
  expect(s.storage.warning).toContain('same disk');
  x.done();
});
