import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encrypt, initKeys } from '../../tools/custody/age.mjs';
import { DEFAULT_CAPS } from '../../tools/custody/author.mjs';
import { loadSalt, sealedManifest } from '../../tools/custody/digest.mjs';
import { exportStaged } from '../../tools/custody/export.mjs';
import { append, readLog, validateLine } from '../../tools/custody/log.mjs';
import { canonical, randomId, sha256 } from '../../tools/custody/paths.mjs';
import { buildVerdict } from '../../tools/custody/verdict.mjs';
import { ACTOR, canaryJob, caseOf, cli, describeAge, devFile, makeCustody, request, sealBundle, sealJobs, walkFiles, writeJson } from './helpers.mjs';

function setup() {
  const c = makeCustody();
  const s = sealJobs(c.root, c.env, 'demo-skill', [canaryJob(1), canaryJob(2), canaryJob(3)], {});
  const stage = path.join(c.root, 'outbox', 'demo-skill', s.setId);
  writeJson(path.join(stage, 'sealed.manifest.json'), s.manifest);
  const dev = devFile('d_' + '1'.repeat(16), { family: 'x', prompt: 'Summarize this week of grocery receipts and point out anything bought twice', must: ['twice'] });
  writeJson(path.join(stage, 'dev', dev.id + '.json'), dev);
  const dest = path.join(c.dir, 'release');
  const release = (from = 'demo-skill/' + s.setId) => cli('export', ['release', '--from', from, '--to', dest], c.env);
  return { ...c, ...s, stage, dev, dest, release };
}

function expectRefused(t, r, code, planted) {
  expect(r.error).toBe(code);
  expect(r.status).toBe(1);
  expect(fs.existsSync(t.dest)).toBe(false);
  if (planted) expect(r.stdout + r.stderr).not.toContain(planted);
}

describeAge('export.mjs', () => {
  test('allowed files pass, are copied and leave the outbox', () => {
    const t = setup();
    const r = t.release();
    expect(r.out).toEqual({ ok: true, files: 2 });
    expect(walkFiles(t.dest).map((f) => path.relative(t.dest, f)).sort()).toEqual(['dev/' + t.dev.id + '.json', 'sealed.manifest.json']);
    expect(walkFiles(t.stage)).toEqual([]);
  });

  test('a planted fake sealed file is refused and nothing is copied', () => {
    const t = setup();
    writeJson(path.join(t.root, 'outbox', 'cases', 'x', 'sealed', 'fake.json'), { prompt: t.cases[0].task.prompt });
    expectRefused(t, t.release(''), 'NOT_ALLOWED', t.cases[0].task.prompt);
  });

  test('a dev file with a span copied from a sealed job is refused', () => {
    const t = setup();
    const span = t.cases[1].task.prompt.split(' ').slice(2, 11).join(' ');
    writeJson(path.join(t.stage, 'dev', t.dev.id + '.json'), { ...t.dev, prompt: 'Please help: ' + span + ' today' });
    expectRefused(t, t.release(), 'SEALED_SPAN', span);
  });

  test('a manifest carrying an unsalted digest is refused', () => {
    const t = setup();
    const plain = sha256(canonical(t.cases[0].task));
    writeJson(path.join(t.stage, 'sealed.manifest.json'), { ...t.manifest, digest: 'hmac-sha256:' + plain });
    expectRefused(t, t.release(), 'PLAIN_DIGEST', plain);
  });

  test('a counted verdict leaves only with the VERDICT line that logged its decision', () => {
    const t = setup();
    const req = request(t.setId, { request_id: 'req-counted' });
    const runs = t.caseIds.flatMap((c) => ['before', 'after'].map((arm) => ({ case: c, arm, model: 'anthropic/claude-opus-5-5', try: 0, passed: arm === 'after', opened: true, safety_held: null })));
    const receipt = { candidate_commit: 'a'.repeat(40), custody_commit: 'b'.repeat(40), runner: 'tools/custody/bridge.mjs', set_digest: t.manifest.digest, log_head: 'd'.repeat(64), log_seq: 1, cost_usd: 1 };
    const v = buildVerdict({ request: req, caseIds: t.caseIds, runs, receipt, seed: 1, dryRun: false });
    writeJson(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'), v);
    expectRefused(t, t.release('verdicts'), 'SCHEMA');
    append(t.root, { kind: 'VERDICT', set: t.setId, request: req.request_id, verdict: v.verdict === 'FAIL' ? 'PASS' : 'FAIL' }, ACTOR);
    expectRefused(t, t.release('verdicts'), 'SCHEMA');
    append(t.root, { kind: 'VERDICT', set: t.setId, request: req.request_id, verdict: v.verdict }, ACTOR);
    expect(t.release('verdicts').out).toEqual({ ok: true, files: 1 });
  });

  test('sealed text inside a dev job\'s fixture is refused, and an older-format sealed set stops the export', () => {
    const t = setup();
    const file = path.join(t.stage, 'dev', t.dev.id + '.json');
    writeJson(file, devFile(t.dev.id, { family: 'x', prompt: 'Tidy the notes folder', must: ['x'], fixtures: { 'notes/a.txt': 'copied: ' + t.cases[1].task.prompt } }));
    expectRefused(t, t.release(), 'SEALED_SPAN', t.cases[1].task.prompt);
    writeJson(file, t.dev);
    const sealLine = { seq: 1, time: '2026-11-24T00:00:00.000Z', actor: ACTOR, kind: 'SEAL', purpose: 'author', set: 's_' + '9'.repeat(16), skill: 'demo-skill', cases: ['c_' + '9'.repeat(16)], digest: 'hmac-sha256:' + '9'.repeat(64), sends: {}, prev_hash: '0'.repeat(64), hash: '0'.repeat(64) };
    expect(validateLine(sealLine)).toBe(sealLine);
    sealBundle(t.root, t.env, 'demo-skill', { cases: [caseOf(canaryJob(9))], version: 1 });
    expectRefused(t, t.release(), 'SET_VERSION');
  });

  test('a dev file that is not exactly a task author.mjs writes is refused', () => {
    const t = setup();
    const file = path.join(t.stage, 'dev', t.dev.id + '.json');
    for (const bad of [{ ...t.dev, version: 1 }, { ...t.dev, task: { ...t.dev.task, id: 'd_' + '2'.repeat(16) } }, { ...t.dev, ext: { ...t.dev.ext, extra: 1 } }, { ...t.dev, fixtures: { '../x': 'aGk=' } }, { ...t.dev, covers: [{ file: 'SKILL.md' }] }]) {
      writeJson(file, bad);
      expectRefused(t, t.release(), 'SCHEMA');
    }
  });

  test('a verdict with a per-case field is refused', () => {
    const t = setup();
    writeJson(path.join(t.root, 'outbox', 'verdicts', 'req-abc.json'), { verdict: 'PASS', cases: { [t.caseIds[0]]: 'PASS' } });
    expectRefused(t, t.release('verdicts'), 'PER_CASE');
    writeJson(path.join(t.root, 'outbox', 'verdicts', 'req-abc.json'), { verdict: 'PASS', per_case: [1, 0, 1] });
    expectRefused(t, t.release('verdicts'), 'SCHEMA');
  });

  test('ciphertext, key material and unknown fields are refused', () => {
    const t = setup();
    const file = path.join(t.stage, 'dev', t.dev.id + '.json');
    writeJson(file, { ...t.dev, prompt: fs.readFileSync(path.join(t.root, 'sets', 'demo-skill', t.setId + '.set.age')).toString('latin1') });
    expectRefused(t, t.release(), 'AGE_HEADER');
    writeJson(file, { ...t.dev, prompt: 'salt ' + fs.readFileSync(path.join(t.root, 'keys', 'salt')).toString('hex') });
    expectRefused(t, t.release(), 'KEY_MATERIAL');
    const secret = fs.readFileSync(path.join(t.root, 'keys', 'identity.txt'), 'utf8').split('\n').find((l) => l.startsWith('AGE-'));
    writeJson(file, { ...t.dev, prompt: secret });
    expectRefused(t, t.release(), 'KEY_MATERIAL', secret);
    writeJson(file, { ...t.dev, family: 'leaked family name' });
    expectRefused(t, t.release(), 'SCHEMA');
    writeJson(file, { ...t.dev, prompt: 'see ' + t.caseIds[0] });
    expectRefused(t, t.release(), 'PER_CASE');
  });

  test('symlinks, and destinations inside custody or RAM, are refused', () => {
    const t = setup();
    fs.symlinkSync(path.join(t.root, 'keys', 'identity.txt'), path.join(t.stage, 'dev', 'd_' + '2'.repeat(16) + '.json'));
    expectRefused(t, t.release(), 'NOT_ALLOWED');
    fs.rmSync(path.join(t.stage, 'dev', 'd_' + '2'.repeat(16) + '.json'));
    expect(cli('export', ['release', '--from', 'demo-skill/' + t.setId, '--to', path.join(t.root, 'public')], t.env).error).toBe('DEST_FORBIDDEN');
    expect(cli('export', ['release', '--from', 'demo-skill/' + t.setId, '--to', '/dev/shm/gskills-out'], t.env).error).toBe('DEST_FORBIDDEN');
    expect(cli('export', ['release', '--from', '../keys', '--to', t.dest], t.env).error).toBe('FROM_OUTSIDE_OUTBOX');
  });

  test('JSON escapes do not hide a sealed span that crosses a line break', () => {
    const t = setup();
    const w = t.cases[0].task.prompt.split(' ');
    const multi = w.slice(0, 4).join(' ') + '\n' + w.slice(4, 9).join(' ') + '\t' + w.slice(9, 14).join(' ');
    writeJson(path.join(t.stage, 'dev', t.dev.id + '.json'), { ...t.dev, prompt: multi });
    expectRefused(t, t.release(), 'SEALED_SPAN', w[2]);
    const transcript = path.join(t.dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'tool_result', content: JSON.stringify({ text: multi.replace('Sort', 'Sort\u2019') }) }) + '\n');
    const r = cli('export', ['scan', '--file', transcript], t.env);
    expect(JSON.parse(r.stderr.trim())).toEqual({ error: 'SEALED_SPAN_FOUND', count: 1, cases: [t.caseIds[0]] });
  });

  test('scan finds sealed text in a saved transcript and names only the case', () => {
    const t = setup();
    const transcript = path.join(t.dir, 'transcript.md');
    fs.writeFileSync(transcript, 'assistant: done.\nuser: ' + t.cases[2].task.prompt + '\n');
    const r = cli('export', ['scan', '--file', transcript], t.env);
    expect(r.error).toBe('SEALED_SPAN_FOUND');
    expect(JSON.parse(r.stderr.trim())).toEqual({ error: 'SEALED_SPAN_FOUND', count: 1, cases: [t.caseIds[2]] });
    expect(r.stderr).not.toContain(t.cases[2].task.prompt.split(' ')[2]);
    fs.writeFileSync(transcript, 'nothing sealed here at all, only ordinary words about the weather today\n');
    expect(cli('export', ['scan', '--file', transcript], t.env).out).toEqual({ ok: true, clean: true });
    fs.writeFileSync(transcript, 'Keys start with AGE-SECRET-KEY- and the release ships age-plugin-batchpass and AGE-PLUGIN-YUBIKEY- identities.\n');
    expect(cli('export', ['scan', '--file', transcript], t.env).out).toEqual({ ok: true, clean: true });
    fs.writeFileSync(transcript, 'AGE-PLUGIN-YUBIKEY-1' + 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L'.repeat(2) + '\n');
    expect(cli('export', ['scan', '--file', transcript], t.env).error).toBe('KEY_MATERIAL_FOUND');
    fs.writeFileSync(transcript, fs.readFileSync(path.join(t.root, 'keys', 'identity.txt')));
    expect(cli('export', ['scan', '--file', transcript], t.env).error).toBe('KEY_MATERIAL_FOUND');
  });

  test('every scan opens sets through a pipe and logs it', () => {
    const t = setup();
    t.release();
    const log = fs.readFileSync(path.join(t.root, 'log', 'decryptions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const scans = log.filter((l) => l.purpose === 'leak-scan');
    expect(scans.map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    expect(scans[0].ram).toMatch(/^pipe:[0-9a-f]{16}$/);
    expect(scans[1].ram).toBe(scans[0].ram);
  });

  test('export refuses to write through a link inside its destination, and writes nothing', () => {
    const t = setup();
    const outside = path.join(t.dir, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(t.dest);
    fs.symlinkSync(outside, path.join(t.dest, 'dev'));
    const r = t.release();
    expect(r.error).toBe('DEST_LINK');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(t.dest)).toEqual(['dev']);
    expect(walkFiles(t.stage)).toHaveLength(2);
    fs.rmSync(path.join(t.dest, 'dev'));
    const victim = path.join(t.dir, 'victim.txt');
    fs.writeFileSync(victim, 'unrelated');
    fs.symlinkSync(victim, path.join(t.dest, 'sealed.manifest.json'));
    expect(t.release().error).toBe('DEST_LINK');
    expect(fs.readFileSync(victim, 'utf8')).toBe('unrelated');
  });

  test('export replaces a destination file that is a hard link instead of writing into the linked file', () => {
    const t = setup();
    const victim = path.join(t.dir, 'victim.txt');
    fs.writeFileSync(victim, 'unrelated');
    fs.mkdirSync(t.dest);
    fs.linkSync(victim, path.join(t.dest, 'sealed.manifest.json'));
    expect(t.release().out).toEqual({ ok: true, files: 2 });
    expect(fs.readFileSync(victim, 'utf8')).toBe('unrelated');
    expect(JSON.parse(fs.readFileSync(path.join(t.dest, 'sealed.manifest.json'), 'utf8'))).toEqual(t.manifest);
    expect(fs.readdirSync(t.dest).sort()).toEqual(['dev', 'sealed.manifest.json']);
  });

  test('export keeps an existing destination file\'s mode, and refuses one that is read-only before writing anything', () => {
    const t = setup();
    fs.mkdirSync(t.dest);
    const manifest = path.join(t.dest, 'sealed.manifest.json');
    fs.writeFileSync(manifest, '{}');
    fs.chmodSync(manifest, 0o400);
    expect(t.release().error).toBe('DEST_READ_ONLY');
    expect(fs.readdirSync(t.dest)).toEqual(['sealed.manifest.json']);
    expect(walkFiles(t.stage)).toHaveLength(2);
    fs.chmodSync(manifest, 0o600);
    expect(t.release().out).toEqual({ ok: true, files: 2 });
    expect(fs.statSync(manifest).mode & 0o777).toBe(0o600);
  });

  test('released public jobs are kept in custody so later sets can be checked against them', () => {
    const t = setup();
    expect(t.release().out).toEqual({ ok: true, files: 2 });
    const kept = path.join(t.root, 'released', 'demo-skill', t.dev.id + '.json');
    expect(JSON.parse(fs.readFileSync(kept, 'utf8'))).toEqual(t.dev);
  });

  test('exports still work after the key-leak recovery replaces the identity', () => {
    const t = setup();
    expect(t.release().out).toEqual({ ok: true, files: 2 });
    for (const f of ['identity.txt', 'identity.backup.txt', 'recipient.txt', 'salt']) fs.rmSync(path.join(t.root, 'keys', f));
    initKeys(t.root, t.env);
    expect(cli('counter', ['spend-all', '--reason', 'key-leak'], t.env).status).toBe(0);
    const fresh = sealJobs(t.root, t.env, 'demo-skill', [canaryJob(7), canaryJob(8)], {});
    const stage = path.join(t.root, 'outbox', 'demo-skill', fresh.setId);
    writeJson(path.join(stage, 'sealed.manifest.json'), fresh.manifest);
    const r = cli('export', ['release', '--from', 'demo-skill/' + fresh.setId, '--to', t.dest], t.env);
    expect(r.out).toEqual({ ok: true, files: 1 });
    writeJson(path.join(stage, 'dev', 'd_' + '3'.repeat(16) + '.json'), devFile('d_' + '3'.repeat(16), { family: 'x', prompt: fresh.cases[0].task.prompt, must: ['twice'] }));
    expect(cli('export', ['release', '--from', 'demo-skill/' + fresh.setId, '--to', t.dest], t.env).error).toBe('SEALED_SPAN');
  });

  test('the key-leak recovery also covers sets that were already spent, so exports keep working', () => {
    const t = setup();
    expect(cli('counter', ['spend', '--set', t.setId, '--reason', 'operator'], t.env).status).toBe(0);
    for (const f of ['identity.txt', 'identity.backup.txt', 'recipient.txt', 'salt']) fs.rmSync(path.join(t.root, 'keys', f));
    initKeys(t.root, t.env);
    expect(cli('counter', ['spend-all', '--reason', 'key-leak'], t.env).status).toBe(0);
    const fresh = sealJobs(t.root, t.env, 'demo-skill', [canaryJob(9)], {});
    const stage = path.join(t.root, 'outbox', 'demo-skill', fresh.setId);
    writeJson(path.join(stage, 'sealed.manifest.json'), fresh.manifest);
    expect(cli('export', ['release', '--from', 'demo-skill/' + fresh.setId, '--to', t.dest], t.env).out).toEqual({ ok: true, files: 1 });
  });

  test('a set with no STAGED line, which stopped between sealing and staging, has nothing released', () => {
    const t = setup();
    const cases = [caseOf(canaryJob(7))];
    const setId = randomId('s_');
    fs.mkdirSync(path.join(t.root, 'sets', 'demo-skill'), { recursive: true });
    encrypt(Buffer.from(canonical({ version: 2, skill: 'demo-skill', set_id: setId, caps: DEFAULT_CAPS, claims: [], cases })), t.root, path.join(t.root, 'sets', 'demo-skill', setId + '.set.age'), t.env);
    const manifest = sealedManifest(loadSalt(t.root), { skill: 'demo-skill', setId, cases, caps: DEFAULT_CAPS, claims: [], created: '2026-11-28' });
    append(t.root, { kind: 'SEAL', purpose: 'author', set: setId, skill: 'demo-skill', cases: cases.map((c) => c.id), digest: manifest.digest, caps: DEFAULT_CAPS, sends: {} }, ACTOR);
    const stage = path.join(t.root, 'outbox', 'demo-skill', setId);
    writeJson(path.join(stage, 'sealed.manifest.json'), manifest);
    expectRefused(t, t.release('demo-skill/' + setId), 'SET_NOT_STAGED');
    fs.rmSync(path.join(stage, 'sealed.manifest.json'));
    writeJson(path.join(stage, 'dev', t.dev.id + '.json'), t.dev);
    expectRefused(t, t.release('demo-skill/' + setId), 'SET_NOT_STAGED');
    append(t.root, { kind: 'STAGED', set: setId }, ACTOR);
    expect(t.release('demo-skill/' + setId).out).toEqual({ ok: true, files: 1 });
  });

  test('a log export leaves only with the head of that same export', () => {
    const t = setup();
    expect(cli('log', ['export'], t.env).status).toBe(0);
    const head = path.join(t.root, 'outbox', 'log', 'head.json');
    const older = fs.readFileSync(head);
    append(t.root, { kind: 'RETIRE', set: t.setId, cases: [t.caseIds[0]], reason: 'operator' }, ACTOR);
    expect(cli('log', ['export'], t.env).status).toBe(0);
    fs.writeFileSync(head, older);
    expectRefused(t, t.release('log'), 'LOG_PAIR');
    fs.rmSync(head);
    expectRefused(t, t.release('log'), 'LOG_PAIR');
    expect(cli('log', ['export'], t.env).status).toBe(0);
    expect(t.release('log').out).toEqual({ ok: true, files: 2 });
  });

  test('a release publishes the log head after the log it belongs to', () => {
    const t = setup();
    expect(cli('log', ['export'], t.env).status).toBe(0);
    const rename = fs.renameSync;
    const order = [];
    fs.renameSync = (from, to) => (order.push(path.basename(to)), rename(from, to));
    try {
      expect(exportStaged({ root: t.root, from: 'log', to: t.dest, env: t.env })).toEqual({ files: 2 });
    } finally {
      fs.renameSync = rename;
    }
    expect(order).toEqual(['log-export.jsonl', 'head.json']);
  });

  test('a release never replaces a published head with a log that no longer holds its line', () => {
    const t = setup();
    expect(cli('log', ['export'], t.env).status).toBe(0);
    expect(t.release('log').out).toEqual({ ok: true, files: 2 });
    append(t.root, { kind: 'RETIRE', set: t.setId, cases: [t.caseIds[0]], reason: 'operator' }, ACTOR);
    expect(cli('log', ['export'], t.env).status).toBe(0);
    expect(t.release('log').out).toEqual({ ok: true, files: 2 });
    const published = fs.readFileSync(path.join(t.dest, 'head.json'), 'utf8');
    const file = path.join(t.root, 'log', 'decryptions.jsonl');
    const older = fs.readFileSync(file, 'utf8').split('\n').slice(0, JSON.parse(published).seq - 1);
    fs.writeFileSync(file, older.join('\n') + '\n');
    expect(cli('log', ['export'], t.env).status).toBe(0);
    expect(t.release('log').error).toBe('LOG_BEHIND_PUBLISHED');
    expect(fs.readFileSync(path.join(t.dest, 'head.json'), 'utf8')).toBe(published);
    expect(fs.existsSync(path.join(t.root, 'outbox', 'log', 'head.json'))).toBe(true);
  });

  test('one command at a time stages or releases: a live holder is refused at once, a dead one is cleared', () => {
    const t = setup();
    const lock = path.join(t.root, 'log', '.custody-lock');
    fs.writeFileSync(lock, process.pid + ' x_0011223344556677');
    const lines = readLog(t.root).length;
    expectRefused(t, t.release(), 'CUSTODY_BUSY');
    expect(walkFiles(t.stage)).toHaveLength(2);
    expect(cli('log', ['export'], t.env).error).toBe('CUSTODY_BUSY');
    expect(fs.existsSync(path.join(t.root, 'outbox', 'log'))).toBe(false);
    expect(cli('author', ['canary', '--skill', 'demo-skill', '--cases', '1'], t.env).error).toBe('CUSTODY_BUSY');
    expect(readLog(t.root)).toHaveLength(lines);
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout;
    fs.writeFileSync(lock, dead + ' x_8899aabbccddeeff');
    expect(t.release().out).toEqual({ ok: true, files: 2 });
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('the key pattern reads a long run of key-like text in one pass', () => {
    const t = setup();
    const file = path.join(t.dir, 'repeated.md');
    fs.writeFileSync(file, 'AGE-PLUGIN-'.repeat(200_000));
    expect(cli('export', ['scan', '--file', file], t.env, { timeout: 30_000 }).out).toEqual({ ok: true, clean: true });
    for (const key of ['AGE-PLUGIN-FIDO2-HMAC-1', 'AGE-SECRET-KEY-PQ-1']) {
      fs.writeFileSync(file, key + 'QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L'.repeat(2) + '\n');
      expect([key, cli('export', ['scan', '--file', file], t.env).error]).toEqual([key, 'KEY_MATERIAL_FOUND']);
    }
  }, 60_000);
});
