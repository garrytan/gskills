import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { actorOf, append, clearDeadLock, DEFAULT_ACTOR, exportLog, GENESIS, INCOMPLETE_REASONS, readLog, requireCleanLog, resolveOpen, validateLine, verifyLines } from '../../tools/custody/log.mjs';
import { makeRunDir, sha256 } from '../../tools/custody/paths.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { ACTOR, cli, makeCustody } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};
const SET = 's_00112233445566ff';
const CASE = 'c_0011223344556677';

function seeded() {
  const c = makeCustody({ keys: false });
  append(c.root, { kind: 'OPEN', purpose: 'run', request: 'req-1', set: SET, cases: [CASE], ram: '/dev/shm/gskills-custody-r_1', sends: { 'anthropic/claude-opus-5-5': { [CASE]: 2 } } }, ACTOR);
  append(c.root, { kind: 'CLOSE', purpose: 'run', request: 'req-1', set: SET, ram: '/dev/shm/gskills-custody-r_1', gone: true }, ACTOR);
  return c;
}

test('lines chain by hash and verify', () => {
  const { root } = seeded();
  const v = verifyLines(readLog(root));
  expect(v.seq).toBe(2);
  expect(v.open).toEqual([]);
  expect(readLog(root)[1].prev_hash).toBe(readLog(root)[0].hash);
});

test('an append whose write fails part-way is cut back, so the chain stays whole', () => {
  const { root } = seeded();
  const before = fs.readFileSync(path.join(root, 'log', 'decryptions.jsonl'));
  const write = fs.writeSync;
  fs.writeSync = (fd, buf, off = 0, len = buf.length - off) => {
    write(fd, buf, off, Math.min(len, 20));
    throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  };
  try {
    expect(code(() => append(root, { kind: 'OPEN', purpose: 'run', request: 'req-2', set: SET, cases: [CASE], ram: '/dev/shm/gskills-custody-r_2', sends: {} }, ACTOR))).toBe('ENOSPC');
  } finally {
    fs.writeSync = write;
  }
  expect(fs.readFileSync(path.join(root, 'log', 'decryptions.jsonl'))).toEqual(before);
  expect(verifyLines(readLog(root)).seq).toBe(2);
  expect(append(root, { kind: 'OPEN', purpose: 'run', request: 'req-2', set: SET, cases: [CASE], ram: '/dev/shm/gskills-custody-r_2', sends: {} }, ACTOR).seq).toBe(3);
});

test('a tampered line breaks the chain', () => {
  const { root, env } = seeded();
  const file = path.join(root, 'log', 'decryptions.jsonl');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines[0] = lines[0].replace('"sends":{"anthropic/claude-opus-5-5":{"' + CASE + '":2}}', '"sends":{"anthropic/claude-opus-5-5":{"' + CASE + '":1}}');
  fs.writeFileSync(file, lines.join('\n'));
  expect(code(() => verifyLines(readLog(root)))).toBe('CHAIN_BROKEN');
  expect(cli('log', ['verify'], env).error).toBe('CHAIN_BROKEN');
  expect(code(() => append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR))).toBe('CHAIN_BROKEN');
});

test('a removed line breaks the chain', () => {
  const { root } = seeded();
  const file = path.join(root, 'log', 'decryptions.jsonl');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').slice(1).join('\n'));
  expect(code(() => verifyLines(readLog(root)))).toBe('CHAIN_BROKEN');
});

test('an OPEN without a CLOSE stops every new decryption', () => {
  const { root, env } = seeded();
  append(root, { kind: 'OPEN', purpose: 'run', request: 'req-2', set: SET, ram: '/dev/shm/gskills-custody-r_2' }, ACTOR);
  expect(code(() => requireCleanLog(root))).toBe('OPEN_WITHOUT_CLOSE');
  expect(cli('log', ['verify'], env).error).toBe('OPEN_WITHOUT_CLOSE');
});

test('no free text can enter a line', () => {
  expect(code(() => validateLine({ seq: 1, time: new Date().toISOString(), actor: ACTOR, kind: 'SPENT', set: SET, reason: 'operator', note: 'any words', prev_hash: '0'.repeat(64), hash: '0'.repeat(64) }))).toBe('LOG_FIELD');
  const { root } = makeCustody({ keys: false });
  expect(code(() => append(root, { kind: 'OPEN', purpose: 'run', set: SET, ram: 'a body with spaces' }, ACTOR))).toBe('LOG_FIELD');
  expect(code(() => append(root, { kind: 'SEAL', set: SET, skill: 'x', cases: ['not an id'], digest: 'hmac-sha256:' + '0'.repeat(64), sends: {} }, ACTOR))).toBe('LOG_FIELD');
  expect(code(() => append(root, { kind: 'SEAL', set: SET, skill: 'x', cases: [CASE], digest: '0'.repeat(64), sends: {} }, ACTOR))).toBe('LOG_FIELD');
  expect(fs.existsSync(path.join(root, 'log', 'decryptions.jsonl'))).toBe(false);
  const line = (more) => ({ seq: 1, time: new Date().toISOString(), actor: ACTOR, kind: 'CLOSE', purpose: 'run', set: SET, ram: '/dev/shm/gskills-custody-r_x', gone: true, prev_hash: '0'.repeat(64), hash: '0'.repeat(64), ...more });
  expect(code(() => validateLine(line({ stop: 'RUN_INCOMPLETE', runner_stop: 'E_CAP_REACHED', egress_network: true, egress_probe: false })))).toBe(null);
  expect(code(() => validateLine(line({ stop: 'UNKNOWN', runner_stop: 'UNKNOWN' })))).toBe(null);
  expect(code(() => validateLine(line({ stop: 'RUN_INCOMPLETE', incomplete_reason: 'CELLS_MISSING', runner_stop: 'SESSIONS_MISSING' })))).toBe(null);
  for (const r of INCOMPLETE_REASONS) expect(code(() => validateLine(line({ stop: 'RUN_INCOMPLETE', incomplete_reason: r })))).toBe(null);
  for (const more of [{ stop: 'NOT_A_BRIDGE_STOP' }, { stop: 'RUN_INCOMPLETE', incomplete_reason: 'FREE_TEXT' }, { stop: 'METHOD_FAILURE', incomplete_reason: 'CELLS_MISSING' }, { runner_stop: 'LOCK_DRIFT' }, { runner_stop: 'UNCOVERED_GATE_REMOVAL' }, { runner_stop: 'E_a word' }, { egress_probe: 'no' }]) expect(code(() => validateLine(line(more)))).toBe('LOG_FIELD');
});

test('actor defaults to neutral custodian when unset or empty, and rejects invalid values', () => {
  expect(DEFAULT_ACTOR).toBe('custodian');
  expect(actorOf({})).toBe('custodian');
  expect(actorOf({ GSKILLS_CUSTODY_ACTOR: '' })).toBe('custodian');
  expect(actorOf({ GSKILLS_CUSTODY_ACTOR: 'op-1' })).toBe('op-1');
  expect(code(() => actorOf({ GSKILLS_CUSTODY_ACTOR: 'bad actor' }))).toBe('ACTOR_UNSET');
});

test('the export holds no body and no plain digest, and a second person can verify it', () => {
  const { root, env } = seeded();
  const r = cli('log', ['export'], env);
  expect(r.out.seq).toBe(2);
  const exported = path.join(root, 'outbox', 'log', 'log-export.jsonl');
  const text = fs.readFileSync(exported, 'utf8');
  for (const line of text.trim().split('\n')) {
    const l = JSON.parse(line);
    expect(Object.keys(l).every((k) => ['seq', 'time', 'actor', 'kind', 'purpose', 'request', 'set', 'cases', 'ram', 'sends', 'gone', 'prev_hash', 'hash'].includes(k))).toBe(true);
  }
  expect(JSON.parse(fs.readFileSync(path.join(root, 'outbox', 'log', 'head.json'), 'utf8')).head).toBe(r.out.head);
  const auditor = { PATH: process.env.PATH, HOME: env.HOME };
  expect(cli('log', ['verify', '--file', exported], auditor).out).toEqual({ ok: true, seq: 2, head: r.out.head });
  expect(exportLog(root).head).toBe(r.out.head);
});

test('the log is append-only under a lock; a live holder is waited on, a dead one is cleared', () => {
  const { root } = seeded();
  const lock = path.join(root, 'log', '.lock');
  fs.writeFileSync(lock, String(process.pid));
  expect(code(() => append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR))).toBe('LOG_LOCKED');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
  fs.writeFileSync(lock, dead);
  expect(append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR).seq).toBe(3);
  expect(fs.existsSync(lock)).toBe(false);
}, 30_000);

const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);

test('clearing a dead lock never deletes a live lock that replaced it after it was read', () => {
  const { root } = seeded();
  const lock = path.join(root, 'log', '.lock');
  const live = process.pid + ' x_0011223344556677';
  fs.writeFileSync(lock, live);
  const read = fs.readFileSync;
  let first = true;
  fs.readFileSync = (p, ...rest) => (first && p === lock ? ((first = false), deadPid() + ' x_8899aabbccddeeff') : read(p, ...rest));
  try {
    clearDeadLock(lock);
  } finally {
    fs.readFileSync = read;
  }
  expect(fs.readFileSync(lock, 'utf8')).toBe(live);
  expect(fs.readdirSync(path.dirname(lock)).filter((f) => f.startsWith('.lock.'))).toEqual([]);
});

test('the lock works where hard links are refused, as on a drive mount', () => {
  const { root } = seeded();
  const link = fs.linkSync;
  fs.linkSync = () => {
    throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' });
  };
  try {
    expect(append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR).seq).toBe(3);
    expect(append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR).seq).toBe(4);
  } finally {
    fs.linkSync = link;
  }
  expect(verifyLines(readLog(root)).seq).toBe(4);
  expect(fs.existsSync(path.join(root, 'log', '.lock'))).toBe(false);
});

test('an interrupted lock write, lock removal and log write are each tried again, as a Capy Drive mount needs', () => {
  const { root } = seeded();
  const lock = path.join(root, 'log', '.lock');
  const { unlinkSync, rmSync, writeSync } = fs;
  const interrupted = () => Object.assign(new Error('interrupted system call'), { code: 'EINTR' });
  let removals = 0;
  let writes = 0;
  fs.unlinkSync = (p, ...rest) => (p === lock && removals++ === 0 ? (() => { throw interrupted(); })() : unlinkSync(p, ...rest));
  fs.rmSync = (p, ...rest) => (p === lock && removals++ === 0 ? (() => { throw interrupted(); })() : rmSync(p, ...rest));
  fs.writeSync = (...a) => (writes++ % 2 === 0 ? (() => { throw Object.assign(new Error('input/output error'), { code: 'EIO' }); })() : writeSync(...a));
  try {
    expect(append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR).seq).toBe(3);
  } finally {
    Object.assign(fs, { unlinkSync, rmSync, writeSync });
  }
  expect([removals, writes]).toEqual([2, 4]);
  expect(verifyLines(readLog(root)).seq).toBe(3);
  expect(fs.existsSync(lock)).toBe(false);
});

test('an empty lock, caught between create and write, counts as held', () => {
  const { root } = seeded();
  const lock = path.join(root, 'log', '.lock');
  fs.writeFileSync(lock, '');
  clearDeadLock(lock);
  expect(fs.existsSync(lock)).toBe(true);
});

test('a claim on a dead lock is never taken over: only its winner removes it, so a left claim waits for the operator', () => {
  const { root } = seeded();
  const lock = path.join(root, 'log', '.lock');
  const dead = deadPid() + ' x_8899aabbccddeeff';
  fs.writeFileSync(lock, dead);
  const claim = lock + '.clear-' + sha256(dead).slice(0, 32);
  for (const owner of ['', String(deadPid())]) {
    fs.writeFileSync(claim, owner);
    clearDeadLock(lock);
    expect([owner, fs.existsSync(claim), fs.existsSync(lock)]).toEqual([owner, true, true]);
  }
  fs.rmSync(claim);
  clearDeadLock(lock);
  expect(fs.existsSync(lock)).toBe(false);
  expect(fs.existsSync(claim)).toBe(false);
  expect(append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR).seq).toBe(3);
});

test('a second OPEN for a key that is open, or a CLOSE with no OPEN, is refused and the chain still verifies', () => {
  const { root } = seeded();
  append(root, { kind: 'OPEN', purpose: 'leak-scan', set: SET, ram: 'pipe:00112233445566aa' }, ACTOR);
  expect(code(() => append(root, { kind: 'OPEN', purpose: 'leak-scan', set: SET, ram: 'pipe:00112233445566aa' }, ACTOR))).toBe('OPEN_ALREADY_OPEN');
  expect(code(() => append(root, { kind: 'CLOSE', purpose: 'leak-scan', set: SET, ram: 'pipe:00112233445566bb', gone: true }, ACTOR))).toBe('CLOSE_WITHOUT_OPEN');
  expect(append(root, { kind: 'OPEN', purpose: 'leak-scan', set: SET, ram: 'pipe:00112233445566bb' }, ACTOR).seq).toBe(4);
  expect(verifyLines(readLog(root)).open).toEqual([3, 4]);
});

test('a check passed to append runs inside the lock and can stop the write', () => {
  const { root } = seeded();
  expect(code(() => append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR, () => { throw Object.assign(new Error('x'), { code: 'SET_SPENT' }); }))).toBe('SET_SPENT');
  expect(readLog(root)).toHaveLength(2);
});

test('resolve refuses while the run\'s bridge or wrapper runs or its Docker listing is left, and keeps the RAM folder', async () => {
  const { root, env } = seeded();
  const ram = makeRunDir({});
  fs.mkdirSync(path.join(ram, 'out', 'runner'), { recursive: true });
  const listing = path.join(ram, 'out', 'runner', 'gskills-docker-before.json');
  fs.writeFileSync(listing, '[]');
  append(root, { kind: 'OPEN', purpose: 'run', request: 'req-left', set: SET, ram }, ACTOR);
  const resolve = () => cli('log', ['resolve', '--seq', '3', '--reason', 'operator'], env);
  expect(resolve().error).toBe('RUNNER_ORPHANED');
  fs.rmSync(listing);
  for (const name of ['bridge.pid', 'wrapper.pid']) {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    fs.writeFileSync(path.join(ram, name), String(child.pid) + '\n');
    expect(resolve().error).toBe('RUNNER_ALIVE');
    const gone = new Promise((done) => child.on('exit', done));
    process.kill(-child.pid, 'SIGKILL');
    await gone;
  }
  expect(fs.existsSync(ram)).toBe(true);
  expect(readLog(root)).toHaveLength(3);
  expect(resolve().out).toEqual({ ok: true, seq: 4, closed: 3 });
  expect(fs.existsSync(ram)).toBe(false);
});

test('resolve refuses while the run.mjs named on the OPEN still runs, even after its RAM folder is gone', async () => {
  const { root, env } = seeded();
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  append(root, { kind: 'OPEN', purpose: 'run', request: 'req-live', set: SET, ram: '/dev/shm/gskills-custody-r_gone', pid: child.pid }, ACTOR);
  const resolve = () => cli('log', ['resolve', '--seq', '3', '--reason', 'operator'], env);
  expect(resolve().error).toBe('RUNNER_ALIVE');
  const gone = new Promise((done) => child.on('exit', done));
  child.kill('SIGKILL');
  await gone;
  expect(resolve().out).toEqual({ ok: true, seq: 4, closed: 3 });
  expect(readLog(root)[3]).toMatchObject({ kind: 'CLOSE', request: 'req-live', ledger: null });
});

test('resolve closes an OPEN left by a dead run: removes its RAM folder, proves it gone, records the reason', () => {
  const { root, env } = seeded();
  const ram = makeRunDir({});
  fs.writeFileSync(path.join(ram, 'set.json'), 'synthetic');
  append(root, { kind: 'OPEN', purpose: 'run', request: 'req-dead', set: SET, ram }, ACTOR);
  expect(code(() => requireCleanLog(root))).toBe('OPEN_WITHOUT_CLOSE');
  expect(cli('log', ['resolve', '--seq', '1', '--reason', 'crash'], env).error).toBe('NOT_OPEN');
  expect(cli('log', ['resolve', '--seq', '3', '--reason', 'because'], env).status).toBe(2);
  const r = cli('log', ['resolve', '--seq', '3', '--reason', 'crash'], env);
  expect(r.out).toEqual({ ok: true, seq: 4, closed: 3 });
  expect(fs.existsSync(ram)).toBe(false);
  expect(readLog(root)[3]).toMatchObject({ kind: 'CLOSE', request: 'req-dead', ram, gone: true, reason: 'crash' });
  expect(requireCleanLog(root).seq).toBe(4);
  expect(resolveOpen).toBeFunction();
});

test('sixteen writers appending at once keep one unbroken chain', async () => {
  const { root, dir } = seeded();
  const { spawn } = await import('node:child_process');
  const writer = path.join(dir, 'writer.mjs');
  fs.writeFileSync(writer, "import { append } from " + JSON.stringify(path.join(import.meta.dir, '..', '..', 'tools', 'custody', 'log.mjs')) + ";\n" +
    "for (let i = 0; i < 40; ) {\n" +
    "  try {\n" +
    "    append(process.argv.at(-1), { kind: 'SPENT', set: " + JSON.stringify(SET) + ", reason: 'operator' }, " + JSON.stringify(ACTOR) + ");\n" +
    "    i++;\n" +
    "  } catch (e) {\n" +
    "    if (e.code !== 'LOG_LOCKED') throw e;\n" +
    "  }\n" +
    "}\n");
  // On a slow machine a writer can wait out the lock's ten seconds and stop
  // with LOG_LOCKED, having written nothing. That is the lock working, so the
  // writer tries again; every append must still land exactly once.
  for (let round = 0; round < 3; round++) {
    const before = readLog(root).length;
    const exits = await Promise.all(Array.from({ length: 16 }, () => new Promise((resolve) => {
      const child = spawn(process.execPath, [writer, root], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (status) => resolve(status === 0 ? 0 : status + ' ' + err.slice(-500)));
    })));
    expect(exits.filter((s) => s !== 0)).toEqual([]);
    const v = verifyLines(readLog(root));
    expect(v.seq).toBe(before + 16 * 40);
  }
  expect(fs.existsSync(path.join(root, 'log', '.lock'))).toBe(false);
}, 120_000);

test('verify against the last published head refuses a log that was cut short', () => {
  const { root, dir, env } = seeded();
  append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR);
  exportLog(root);
  const published = path.join(dir, 'head.json');
  fs.copyFileSync(path.join(root, 'outbox', 'log', 'head.json'), published);
  expect(cli('log', ['verify', '--published', published], env).out).toEqual({ ok: true, seq: 3, head: readLog(root)[2].hash });
  append(root, { kind: 'SPENT', set: SET, reason: 'operator' }, ACTOR);
  expect(cli('log', ['verify', '--published', published], env).out.seq).toBe(4);
  const file = path.join(root, 'log', 'decryptions.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  fs.writeFileSync(file, lines.slice(0, 2).join('\n') + '\n');
  expect(verifyLines(readLog(root)).seq).toBe(2);
  expect(cli('log', ['verify', '--published', published], env).error).toBe('LOG_BEHIND_PUBLISHED');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  fs.writeFileSync(published, JSON.stringify({ version: 1, seq: 3, head: 'f'.repeat(64) }) + '\n');
  expect(cli('log', ['verify', '--published', published], env).error).toBe('LOG_BEHIND_PUBLISHED');
  fs.writeFileSync(published, JSON.stringify({ version: 1, seq: 0, head: GENESIS }) + '\n');
  expect(cli('log', ['verify', '--published', published], env).out.seq).toBe(4);
  fs.writeFileSync(published, JSON.stringify({ version: 1, seq: 0, head: 'f'.repeat(64) }) + '\n');
  expect(cli('log', ['verify', '--published', published], env).error).toBe('PUBLISHED_HEAD_BAD');
});
