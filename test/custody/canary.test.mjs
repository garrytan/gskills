import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { decryptToPipe, encrypt } from '../../tools/custody/age.mjs';
import { CANARY_ASK, caseText, fromTask, SPAN_WORDS, spans, words } from '../../tools/custody/author.mjs';
import { replyIndex } from '../../tools/custody/export.mjs';
import { readLog } from '../../tools/custody/log.mjs';
import { approvedHash, canaryJob, cli, describeAge, makeCustody, makeRepo, request, sealedJobs, sealJobs, testDir, writeJson, writeSetupState } from './helpers.mjs';

const OPUS = { ANTHROPIC_API_KEY: 'not-a-real-key' };

function canary(c, cases = 2) {
  const r = cli('author', ['canary', '--skill', 'demo-skill', '--cases', String(cases)], c.env);
  expect(r.error).toBe(null);
  return { r, setId: r.out.set, jobs: sealedJobs(c.root, c.env, 'demo-skill', r.out.set) };
}

function runOn(c, repo, setupFile, setId, { mode = 'ok', dry = false } = {}) {
  const req = request(setId);
  const f = path.join(c.dir, req.request_id + '.json');
  if (!dry) repo.bind(mode, () => expect(cli('run', ['pin', '--setup-state', setupFile], c.env, { codeDir: repo.codeDir }).status).toBe(0));
  writeJson(f, { base_commit: repo.head(), ...req });
  const r = cli('run', ['start', '--request', f, ...(dry ? [] : ['--approved', approvedHash(f)]), '--runner', dry ? repo.runner(mode) : repo.bridge, '--runner-dir', repo.runnerDir, '--setup-state', setupFile, ...(dry ? ['--dry-run'] : [])], { ...c.env, ...OPUS }, { codeDir: repo.codeDir });
  return { r, req };
}

const scans = (c) => readLog(c.root).filter((l) => l.purpose === 'leak-scan');

describeAge('canary sets', () => {
  test('author.mjs canary seals synthetic cases marked canary, stages the manifest and prints counts only', () => {
    const c = makeCustody();
    const { r, setId, jobs } = canary(c, 3);
    expect(r.out).toEqual({ ok: true, set: setId, canary: 3 });
    const log = readLog(c.root);
    expect(log.find((l) => l.kind === 'SEAL')).toMatchObject({ purpose: 'canary', set: setId, skill: 'demo-skill', cases: jobs.map((j) => j.id), sends: {} });
    expect(log.at(-1)).toMatchObject({ kind: 'STAGED', set: setId });
    expect(fs.existsSync(path.join(c.root, 'outbox', 'demo-skill', setId, 'sealed.manifest.json'))).toBe(true);
    expect(jobs).toHaveLength(3);
    expect(words(CANARY_ASK).length).toBeLessThan(SPAN_WORDS);
    for (const j of jobs) {
      expect(fromTask(j)).not.toBe(null);
      expect(r.stdout + r.stderr).not.toContain(j.task.prompt.split(' ').at(-1));
      expect(j.task.prompt.startsWith(CANARY_ASK + ' ')).toBe(true);
      const phrase = j.task.prompt.slice(CANARY_ASK.length).trim().split(' ');
      expect(phrase).toHaveLength(24);
      expect(j.task.must).toEqual([phrase.toReversed().join(' ')]);
    }
    for (const text of [(j) => caseText(j), (j) => j.task.prompt + ' ' + j.task.must.join(' ')]) {
      const [a, b] = jobs.map((j) => spans(text(j)));
      expect([...a].filter((s) => b.has(s)).length).toBe(0);
    }
    expect(cli('author', ['canary', '--skill', 'demo-skill', '--cases', '13'], c.env).error).toBe('USAGE');
  });

  test('scan --dir reads every file under a folder with one log pair per set, finds a canary, and checks the count', () => {
    const c = makeCustody();
    const { setId, jobs } = canary(c);
    sealJobs(c.root, c.env, 'demo-skill', [canaryJob(1)]);
    const dir = testDir('scan-dir');
    fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.md'), 'nothing sealed here\n');
    fs.writeFileSync(path.join(dir, 'a', 'other.txt'), 'still nothing\n');
    fs.symlinkSync(path.join(dir, 'notes.md'), path.join(dir, 'a', 'link'));
    const scan = (...more) => cli('export', ['scan', '--dir', dir, ...more], c.env);
    const before = scans(c).length;
    let r = scan('--expect-files', '2', '--expect-bytes', String(20 + 14));
    expect(r.out).toEqual({ ok: true, clean: true, files: 2, bytes: 34, links: 1 });
    expect(scans(c).length - before).toBe(4);
    expect(scan('--expect-files', '3').error).toBe('SCAN_SHORT');
    expect(scan('--expect-bytes', '35').error).toBe('SCAN_SHORT');
    fs.writeFileSync(path.join(dir, 'a', 'b', 'transcript.jsonl'), JSON.stringify({ role: 'user', content: jobs[1].task.prompt.replaceAll(' ', '\n') }) + '\n');
    r = scan();
    expect(r.error).toBe('SEALED_SPAN_FOUND');
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toEqual({ error: 'SEALED_SPAN_FOUND', count: 1, cases: [jobs[1].id] });
    r = scan('--expect-files', '9');
    expect(r.error).toBe('SCAN_SHORT');
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toMatchObject({ error: 'SCAN_SHORT', key: false, cases: [jobs[1].id] });
    expect(r.stdout + r.stderr).not.toContain(jobs[1].task.prompt.split(' ').at(-2));
    expect(cli('export', ['scan', '--dir', testDir('scan-empty')], c.env).error).toBe('SCAN_EMPTY');
    expect(cli('export', ['scan', '--dir', path.join(dir, 'notes.md')], c.env).error).toBe('SCAN_NOT_FOLDER');
    for (const d of [c.root, path.dirname(c.root), path.join(c.root, 'keys')]) expect(cli('export', ['scan', '--dir', d], c.env).error).toBe('SCAN_CUSTODY');
    expect(cli('export', ['scan', '--file', path.join(dir, 'notes.md'), '--expect-files', '1'], c.env).error).toBe('USAGE');
    expect(readLog(c.root).some((l) => l.set === setId && l.purpose === 'leak-scan')).toBe(true);
  });

  test('scan --dir counts a file too large to read as one string as unread, and still names the cases it found', () => {
    const c = makeCustody();
    const { jobs } = canary(c);
    const dir = testDir('scan-large');
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify({ role: 'user', content: jobs[0].task.prompt }) + '\n');
    fs.writeFileSync(path.join(dir, 'large.log'), 'x'.repeat(5000));
    const preload = path.join(testDir('scan-large-preload'), 'limit.mjs');
    fs.writeFileSync(preload, "import buffer from 'node:buffer';\nbuffer.constants.MAX_STRING_LENGTH = 4096;\n");
    const r = cli('export', ['scan', '--dir', dir], c.env, { preload });
    expect(r.error).toBe('SCAN_SHORT');
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toMatchObject({ error: 'SCAN_SHORT', files: 1, unread: 1, count: 1, cases: [jobs[0].id] });
  });

  test.skipIf(process.getuid?.() === 0)('scan --dir fails short on a file or folder it cannot read, and still names the cases it found', () => {
    const c = makeCustody();
    const { jobs } = canary(c);
    const dir = testDir('scan-unread');
    const transcript = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ role: 'user', content: jobs[0].task.prompt }) + '\n');
    fs.writeFileSync(path.join(dir, 'locked.md'), 'not readable\n');
    fs.mkdirSync(path.join(dir, 'shut'));
    fs.chmodSync(path.join(dir, 'locked.md'), 0);
    fs.chmodSync(path.join(dir, 'shut'), 0);
    try {
      const r = cli('export', ['scan', '--dir', dir], c.env);
      expect(r.error).toBe('SCAN_SHORT');
      expect(JSON.parse(r.stderr.trim().split('\n').pop())).toEqual({ error: 'SCAN_SHORT', files: 1, bytes: fs.statSync(transcript).size, unread: 2, key: false, count: 1, cases: [jobs[0].id] });
      expect(r.stdout + r.stderr).not.toContain(jobs[0].task.prompt.split(' ').at(-2));
    } finally {
      fs.chmodSync(path.join(dir, 'locked.md'), 0o600);
      fs.chmodSync(path.join(dir, 'shut'), 0o700);
    }
  });

  test('scan --run finds every canary case in the sealed outputs of a run of a canary set, and opens no other run', () => {
    const c = makeCustody();
    const repo = makeRepo(c.dir);
    const setupFile = writeSetupState(c.dir);
    expect(cli('run', ['pin', '--setup-state', setupFile], c.env, { codeDir: repo.codeDir }).status).toBe(0);
    const { setId, jobs } = canary(c);
    const counted = runOn(c, repo, setupFile, setId);
    expect(counted.r.error).toBe(null);
    const before = scans(c).length;
    let r = cli('export', ['scan', '--run', counted.req.request_id], c.env);
    expect(r.out).toMatchObject({ ok: true, run: counted.req.request_id, canary: 2, found: 2, missed: 0 });
    expect(scans(c).slice(before).filter((l) => l.request === counted.req.request_id).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    for (const j of jobs) expect(r.stdout + r.stderr).not.toContain(j.task.prompt.split(' ').at(-2));
    const dry = runOn(c, repo, setupFile, setId, { dry: true });
    expect(dry.r.error).toBe(null);
    expect(cli('export', ['scan', '--run', dry.req.request_id], c.env).error).toBe('RUN_DRY');
    const plain = sealJobs(c.root, c.env, 'demo-skill', [canaryJob(1), canaryJob(2)]);
    const other = runOn(c, repo, setupFile, plain.setId, { dry: true });
    expect(other.r.error).toBe(null);
    expect(cli('export', ['scan', '--run', other.req.request_id], c.env).error).toBe('NOT_CANARY');
    expect(cli('export', ['scan', '--run', 'req-never-ran'], c.env).error).toBe('RUN_UNKNOWN');
    const outputs = path.join(c.root, 'runs', counted.req.request_id, 'outputs.age');
    const lastScan = () => scans(c).filter((l) => l.request === counted.req.request_id).at(-1).kind;
    const b64 = (s) => Buffer.from(s).toString('base64');
    const prompts = jobs.map((j) => j.task.prompt).join('\n');
    const unseen = { 'out/runner/gskills-tasks/tasks.json': b64(JSON.stringify(jobs.map((j) => j.task))), 'runner.stdout': b64(prompts), 'runner.stderr': b64(prompts), 'check.stdout': b64(prompts), 'out/transcripts/all.txt': b64(prompts), 'out/runner/record.json': b64(prompts) };
    encrypt(Buffer.from(JSON.stringify(unseen)), c.root, outputs, c.env);
    r = cli('export', ['scan', '--run', counted.req.request_id], c.env);
    expect(r.error).toBe('CANARY_MISSED');
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toMatchObject({ files: 0, found: 0, missed: 2 });
    const host = (j, file) => 'out/runner/runs/m/after/' + j.id + '/r0-t0/host/' + file;
    const reply = (j) => j.task.must[0];
    // A prompt in a session's files shows the harness got it, not that a
    // model replied: Codex writes it into its rollout and its argv.
    const prompted = { ...unseen, [host(jobs[0], 'codex-sessions/rollout.jsonl')]: b64(JSON.stringify({ type: 'user_message', message: jobs[0].task.prompt })), [host(jobs[1], 'init.json')]: b64(JSON.stringify({ argv: ['codex', 'exec', jobs[1].task.prompt] })) };
    encrypt(Buffer.from(JSON.stringify(prompted)), c.root, outputs, c.env);
    r = cli('export', ['scan', '--run', counted.req.request_id], c.env);
    expect(r.error).toBe('CANARY_MISSED');
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toMatchObject({ files: 2, found: 0, missed: 2 });
    // The reply counts only where a session recorded it; the runner's copy
    // of the tasks holds it as the must.
    encrypt(Buffer.from(JSON.stringify({ ...prompted, 'out/runner/gskills-tasks/tasks.json': b64(JSON.stringify(jobs.map((j) => j.task))), [host(jobs[0], 'transcript.ndjson')]: b64(JSON.stringify({ type: 'assistant', text: reply(jobs[0]).replaceAll(' ', ',\n') })) })), c.root, outputs, c.env);
    r = cli('export', ['scan', '--run', counted.req.request_id], c.env);
    expect(r.error).toBe('CANARY_MISSED');
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toMatchObject({ files: 3, found: 1, missed: 1 });
    for (const j of jobs) expect(r.stdout + r.stderr).not.toContain(j.task.prompt.split(' ').at(-2));
    // A canary sealed before replies were asked for has no reply to find.
    const setFile = path.join(c.root, 'sets', 'demo-skill', setId + '.set.age');
    const sealed = fs.readFileSync(setFile);
    const old = JSON.parse(decryptToPipe(setFile, c.root, c.env).toString('utf8'));
    for (const k of old.cases) k.task = { ...k.task, prompt: k.task.prompt.slice(CANARY_ASK.length + 1) + '. Reply only with: done.', must: ['\\bdone\\b'] };
    expect(() => replyIndex(old)).toThrow(expect.objectContaining({ code: 'CANARY_OUTDATED' }));
    // A set file that isn't the one the log sealed is refused before its
    // phrases are trusted, so swapped ciphertext can't certify a run.
    encrypt(Buffer.from(JSON.stringify(old)), c.root, setFile, c.env);
    r = cli('export', ['scan', '--run', counted.req.request_id], c.env);
    expect(r.error).toBe('SET_MISMATCH');
    expect(lastScan()).toBe('CLOSE');
    fs.writeFileSync(setFile, sealed);
    encrypt(Buffer.from('not json'), c.root, outputs, c.env);
    expect(cli('export', ['scan', '--run', counted.req.request_id], c.env).error).toBe('RUN_OUTPUTS_BAD');
    expect(lastScan()).toBe('CLOSE');
    fs.rmSync(outputs);
    expect(cli('export', ['scan', '--run', counted.req.request_id], c.env).error).toBe('RUN_OUTPUTS_MISSING');
    expect(lastScan()).toBe('CLOSE');
  });
});
