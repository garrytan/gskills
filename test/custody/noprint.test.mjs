import { expect, onTestFinished, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encrypt } from '../../tools/custody/age.mjs';
import { canonical, sha256 } from '../../tools/custody/paths.mjs';
import { readLog } from '../../tools/custody/log.mjs';
import { DEFAULT_CAPS } from '../../tools/custody/author.mjs';
import { CUSTODY, FIXTURES, approvedHash, cli, describeAge, devFile, dockerStub, makeCustody, makeRepo, request, sealedJobs, TRIAL_PIN, walkFiles, writeJson, writeLimits, writeSetupState } from './helpers.mjs';

// Other tests use RAM folders at the same time, so this one's go in a folder of its own.
const ownRam = () => {
  const dir = fs.mkdtempSync('/dev/shm/gskills-noprint-');
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// Runs every custody command on a canary set, including every failure path
// the tests can reach, and then looks for any sealed job's text in all
// command output and in every file the run left outside its RAM folder.
describeAge('nothing sealed is ever printed or left outside the RAM folder', () => {
  test('every command and failure path on the canary set', () => {
    const ram = ownRam();
    const c = makeCustody({ keys: false, limits: false, confirmed: false });
    const repo = makeRepo(c.dir, { controls: true });
    const docker = dockerStub(c.dir);
    const state = path.join(c.dir, 'state');
    fs.mkdirSync(path.join(state, 'gstack-evals', 'images'), { recursive: true });
    fs.writeFileSync(path.join(state, 'gstack-evals', 'images', 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN) + '\n');
    const env = { ...c.env, GSKILLS_CUSTODY_RAM: ram, OPENAI_API_KEY: 'not-a-real-key', ANTHROPIC_API_KEY: 'not-a-real-key', GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'transport.mjs') };
    const seen = [];
    const run = (module, argv, { e = env, codeDir, expect: want } = {}) => {
      const set = module === 'author' && (argv[0] === 'set' || argv[0] === 'topup');
      const r = cli(module, argv, set ? { ...e, XDG_STATE_HOME: state, GSTACK_EVALS_DOCKER_BIN: docker } : e, { codeDir: codeDir ?? (set ? repo.codeDir : undefined) });
      seen.push(r.stdout, r.stderr);
      if (want !== undefined) expect([module, argv[0], r.error]).toEqual([module, argv[0], want]);
      return r;
    };
    const author = ['set', '--skill', 'demo-skill', '--skill-file', path.join(FIXTURES, 'skill.md'), '--everyday', path.join(FIXTURES, 'everyday.txt'), '--lines', path.join(FIXTURES, 'lines.json'), '--runner-dir', repo.runnerDir];

    run('counter', ['show'], { expect: 'LIMITS_MISSING' });
    run('age', ['init'], { expect: 'PRIVATE_UNCONFIRMED' });
    run('paths', ['confirm-private', '--visibility', 'shared'], { expect: 'NOT_PRIVATE' });
    run('paths', ['confirm-private', '--visibility', 'private'], { expect: null });
    writeLimits(c.root);
    run('author', author, { expect: 'SALT_MISSING' });
    run('age', ['init'], { expect: null });
    run('age', ['init'], { expect: 'KEYS_EXIST' });
    run('age', ['check'], { expect: null });
    run('author', author, { e: { ...env, GSKILLS_TEST_TRANSPORT_MODE: 'garbage' }, expect: 'SPLIT_SHORT' });
    run('author', author, { e: { ...env, GSKILLS_TEST_TRANSPORT_MODE: 'http-error' }, expect: 'PROVIDER_HTTP' });
    const made = run('author', author, { expect: null });
    const setId = made.out.set;
    run('author', ['topup', ...author.slice(1).filter((x, i, a) => x !== '--everyday' && a[i - 1] !== '--everyday'), '--dev', '3', '--candidates', '20'], { expect: null });

    const sealed = sealedJobs(c.root, env, 'demo-skill', setId);
    const canaries = sealed.map((s) => s.task.prompt.split(' ')[4]);
    expect(canaries.every((t) => /^canary[0-9a-f]{12}$/.test(t))).toBe(true);
    const plainDigests = sealed.flatMap((s) => [sha256(s.task.prompt), sha256(canonical(s.task)), sha256(canonical(s))]);

    run('log', ['verify'], { expect: null });
    run('counter', ['show'], { expect: null });
    const setupFile = writeSetupState(c.dir);
    run('run', ['pin', '--setup-state', setupFile], { codeDir: repo.codeDir, expect: null });
    const start = (req, mode = 'ok', extra = [], runnerDir = repo.runnerDir) => {
      const f = path.join(c.dir, 'req-' + req.request_id + '.json');
      const dry = extra.includes('--dry-run');
      if (!dry) repo.bind(mode, () => run('run', ['pin', '--setup-state', setupFile], { codeDir: repo.codeDir, expect: null }));
      writeJson(f, { base_commit: repo.head(), ...req });
      return run('run', ['start', '--request', f, ...(dry ? [] : ['--approved', approvedHash(f)]), '--runner', dry ? repo.runner(mode) : repo.bridge, '--runner-dir', runnerDir, '--setup-state', setupFile, ...extra], { codeDir: repo.codeDir });
    };
    expect(start(request(setId), 'ok', ['--dry-run']).error).toBe(null);
    expect(start(request(setId), 'ok', ['--dry-run'], path.join(c.dir, 'no-runner')).error).toBe('RUNNER_PIN');
    writeJson(path.join(c.dir, 'stand-in.json'), request(setId));
    run('run', ['start', '--request', path.join(c.dir, 'stand-in.json'), '--runner', repo.runner('ok'), '--runner-dir', repo.runnerDir, '--setup-state', setupFile], { codeDir: repo.codeDir, expect: 'RUNNER_NOT_BOUND' });
    expect(start(request(setId, { family: 'fam-b' })).error).toBe(null);
    const cipher = path.join(c.root, 'sets', 'demo-skill', setId + '.set.age');
    fs.copyFileSync(cipher, path.join(c.dir, 'kept.set.age'));
    const swapped = sealed.map((k, i) => (i === 0 ? { ...k, task: { ...sealed[1].task, id: k.id } } : k));
    encrypt(Buffer.from(canonical({ version: 2, skill: 'demo-skill', set_id: setId, caps: DEFAULT_CAPS, claims: [], cases: swapped })), c.root, cipher + '.swap', env);
    fs.renameSync(cipher + '.swap', cipher);
    expect(start(request(setId, { family: 'fam-swap' })).error).toBe('SET_MISMATCH');
    fs.copyFileSync(path.join(c.dir, 'kept.set.age'), cipher);
    for (const [mode, code] of [['crash', 'RUNNER_FAILED'], ['bad-json', 'RESULTS_BAD'], ['subset', 'SUBSET_REFUSED'], ['no-egress', 'RUNNER_NO_EGRESS'], ['over-sends', 'RUNNER_OVER_SENDS'], ['over-budget', 'RUNNER_OVER_BUDGET'], ['unopened', null]]) {
      expect([mode, start(request(setId, { family: 'fam-' + mode }), mode).error]).toEqual([mode, code]);
    }
    // A reading decrypts a stopped run's set and outputs into RAM, through the
    // real bridge's code, and prints only codes.
    const stopped = request(setId, { family: 'fam-read' });
    expect(start(stopped, 'crash').error).toBe('RUNNER_FAILED');
    fs.copyFileSync(path.join(CUSTODY, 'bridge.mjs'), repo.bridge);
    repo.git('commit', '-q', '-am', 'the real bridge');
    run('run', ['pin', '--setup-state', setupFile], { codeDir: repo.codeDir, expect: null });
    const stoppedFile = path.join(c.dir, 'req-' + stopped.request_id + '.json');
    const { ANTHROPIC_API_KEY, OPENAI_API_KEY, ...keyless } = env;
    const read = (e, want) => run('run', ['read', '--request', stoppedFile, '--approved', approvedHash(stoppedFile), '--runner', repo.bridge, '--runner-dir', repo.runnerDir, '--setup-state', setupFile], { e, codeDir: repo.codeDir, expect: want });
    read(env, 'KEY_IN_ENV');
    read(keyless, 'RUN_NOT_SENT');
    read(keyless, 'RUN_READ');
    expect(start({ ...request(setId), cases: [sealed[0].id] }).error).toBe('SUBSET_REFUSED');
    expect(start(request(setId, { models: ['particle/particle-1'] })).error).toBe('SEALED_NOT_ALLOWED');
    expect(start(request(setId), 'ok', ['--dry-run', '--timeout-minutes', '0']).error).toBe('USAGE');
    run('run', ['start', '--request', path.join(c.dir, 'missing.json'), '--runner', repo.bridge, '--runner-dir', repo.runnerDir, '--setup-state', setupFile], { codeDir: repo.codeDir, expect: 'REQUEST_MISSING' });
    writeJson(path.join(c.dir, 'x.json'), request(setId));
    run('run', ['start', '--request', path.join(c.dir, 'x.json'), '--runner', repo.bridge, '--runner-dir', repo.runnerDir, '--setup-state', writeSetupState(c.dir, { active_version: 7 }, 'other.json')], { codeDir: repo.codeDir, expect: 'SETUP_CHANGED' });

    run('log', ['export'], { expect: null });
    fs.mkdirSync(path.join(c.dir, 'release', 'linked'), { recursive: true });
    fs.symlinkSync(c.root, path.join(c.dir, 'release', 'linked', 'dev'));
    run('export', ['release', '--from', 'demo-skill/' + setId, '--to', path.join(c.dir, 'release', 'linked')], { expect: 'DEST_LINK' });
    run('export', ['release', '--from', 'demo-skill/' + setId, '--to', path.join(c.dir, 'release', 'set')], { expect: null });
    run('export', ['release', '--from', 'verdicts', '--to', path.join(c.dir, 'release', 'verdicts')], { expect: null });
    run('export', ['release', '--from', 'log', '--to', path.join(c.dir, 'release', 'log')], { expect: null });
    run('log', ['verify', '--published', path.join(c.dir, 'release', 'log', 'head.json')], { expect: null });
    writeJson(path.join(c.dir, 'stale-head.json'), { version: 1, seq: 1, head: 'f'.repeat(64) });
    run('log', ['verify', '--published', path.join(c.dir, 'stale-head.json')], { expect: 'LOG_BEHIND_PUBLISHED' });
    const publicPrompt = 'Summarize this week of grocery receipts and point out anything bought twice for the household budget';
    writeJson(path.join(c.root, 'released', 'demo-skill', 'd_' + 'e'.repeat(16) + '.json'), devFile('d_' + 'e'.repeat(16), { family: 'x', prompt: publicPrompt, must: ['twice'] }));
    run('author', author, { e: { ...env, GSKILLS_TEST_TRANSPORT_MODE: 'fixed-all', GSKILLS_TEST_FIXED_PROMPT: publicPrompt }, expect: 'SEALED_MATCHES_PUBLIC' });

    const plantDir = path.join(c.root, 'outbox', 'demo-skill', setId, 'dev');
    const plant = path.join(plantDir, 'd_' + 'f'.repeat(16) + '.json');
    writeJson(plant, devFile('d_' + 'f'.repeat(16), { family: 'x', prompt: sealed[0].task.prompt, must: ['x'] }));
    run('export', ['release', '--from', 'demo-skill/' + setId, '--to', path.join(c.dir, 'release', 'bad')], { expect: 'SEALED_SPAN' });
    fs.rmSync(plant);
    const fake = path.join(c.root, 'outbox', 'cases', 'x', 'sealed', 'fake.json');
    writeJson(fake, sealed[1].task);
    run('export', ['release', '--from', 'cases', '--to', path.join(c.dir, 'release', 'bad')], { expect: 'NOT_ALLOWED' });
    fs.rmSync(path.join(c.root, 'outbox', 'cases'), { recursive: true });

    const transcript = path.join(c.dir, 'transcript.md');
    fs.writeFileSync(transcript, 'user: ' + sealed[3].task.prompt + '\n');
    run('export', ['scan', '--file', transcript], { expect: 'SEALED_SPAN_FOUND' });
    fs.rmSync(transcript);
    run('export', ['scan', '--file', path.join(c.dir, 'release', 'set', 'sealed.manifest.json')], { expect: null });

    run('counter', ['retire', '--set', setId, '--cases', sealed[2].id, '--reason', 'transcript'], { expect: null });
    expect(start(request(setId), 'ok', ['--dry-run']).error).toBe('CASE_RETIRED');
    run('counter', ['spend', '--set', setId, '--reason', 'operator'], { expect: null });
    expect(start(request(setId), 'ok', ['--dry-run']).error).toBe('SET_SPENT');

    for (const m of ['paths', 'age', 'log', 'counter', 'author', 'run', 'export']) {
      run(m, ['--' + canaries[0]], { expect: 'USAGE' });
      run(m, [canaries[0]], { expect: 'USAGE' });
    }

    const internal = path.join(c.dir, 'internal.mjs');
    fs.writeFileSync(internal, "import { cli } from " + JSON.stringify(path.join(CUSTODY, 'paths.mjs')) + ";\ncli(() => JSON.parse(process.env.BODY));\n");
    const r = spawnSync(process.execPath, [internal], { env: { PATH: env.PATH, BODY: 'not json ' + canaries[0] }, encoding: 'utf8' });
    seen.push(r.stdout, r.stderr);
    expect(r.stderr.trim()).toBe('{"error":"INTERNAL"}');
    fs.rmSync(internal);

    const logFile = path.join(c.root, 'log', 'decryptions.jsonl');
    const lines = fs.readFileSync(logFile, 'utf8').split('\n');
    lines[1] = lines[1].replace('"seq":2', '"seq":22');
    fs.writeFileSync(logFile, lines.join('\n'));
    run('log', ['verify'], { expect: 'CHAIN_BROKEN' });
    run('counter', ['show'], { expect: 'CHAIN_BROKEN' });
    run('author', author, { expect: 'CHAIN_BROKEN' });
    run('export', ['release', '--from', 'log', '--to', path.join(c.dir, 'release', 'bad')], { expect: 'CHAIN_BROKEN' });
    expect(start(request(setId), 'ok', ['--dry-run']).error).toBe('CHAIN_BROKEN');
    fs.writeFileSync(logFile, lines.join('\n').replace('"seq":22', '"seq":2'));

    const output = seen.join('\n');
    for (const t of canaries) expect(output).not.toContain(t);
    for (const d of plainDigests) expect(output).not.toContain(d);

    const files = walkFiles(c.dir);
    expect(files.length).toBeGreaterThan(20);
    for (const f of files) {
      const bytes = fs.readFileSync(f);
      for (const t of canaries) expect([f, bytes.includes(t)]).toEqual([f, false]);
      const text = bytes.toString('utf8');
      for (const d of plainDigests) expect([f, text.includes(d)]).toEqual([f, false]);
    }
    const used = readLog(c.root).map((l) => l.ram).filter((d) => d?.startsWith('/'));
    expect(used.length).toBeGreaterThan(0);
    for (const dir of used) expect([path.dirname(dir), fs.existsSync(dir)]).toEqual([ram, false]);
    expect(fs.readdirSync(ram)).toEqual([]);
  }, 120_000);
});
