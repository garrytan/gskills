import { expect, spyOn, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { decryptToPipe, encrypt } from '../../tools/custody/age.mjs';
import { toTask } from '../../tools/custody/author.mjs';
import { canonical } from '../../tools/custody/paths.mjs';
import { loadState } from '../../tools/custody/counter.mjs';
import { append, readLog, verifyLines } from '../../tools/custody/log.mjs';
import { backupLedgerNow, pruneBackups, validateRequest } from '../../tools/custody/run.mjs';
import { ACTOR, approvedHash, canaryJob, caseOf, cli, confirmPrivate, describeAge, makeCustody, makeRepo, request, sealBundle, sealJobs, writeJson, writeSetupState } from './helpers.mjs';

const asRoot = process.getuid?.() === 0;

function setup() {
  const c = makeCustody();
  const repo = makeRepo(c.dir);
  const s = sealJobs(c.root, c.env, 'demo-skill', Array.from({ length: 12 }, (_, i) => canaryJob(i)), {});
  const setupFile = writeSetupState(c.dir);
  const pin = cli('run', ['pin', '--setup-state', setupFile], c.env, { codeDir: repo.codeDir });
  expect(pin.out).toEqual({ ok: true, setup: 'pinned', commit: repo.commit });
  return { ...c, ...s, repo, setupFile, tokens: s.cases.map((k) => k.task.prompt.split(' ')[2]) };
}

// Dry runs name a stand-in runner; counted runs go through the bridge, bound
// to the stand-in for this mode.
function start(t, req, { mode = 'ok', dry = false, setup, runner, runnerDir, env = {}, preload, argv: more = [] } = {}) {
  const f = path.join(t.dir, req.request_id + '.json');
  if (!dry && !runner) t.repo.bind(mode, () => expect(cli('run', ['pin', '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }).status).toBe(0));
  writeJson(f, { base_commit: t.repo.head(), ...req });
  const argv = ['start', '--request', f, ...(dry ? [] : ['--approved', approvedHash(f)]), '--runner', runner ?? (dry ? t.repo.runner(mode) : t.repo.bridge), '--runner-dir', runnerDir ?? t.repo.runnerDir, '--setup-state', setup ?? t.setupFile, ...(dry ? ['--dry-run'] : []), ...more];
  return cli('run', argv, { ...t.env, ...env }, { codeDir: t.repo.codeDir, preload });
}

function outputs(t, requestId) {
  const bundle = JSON.parse(decryptToPipe(path.join(t.root, 'runs', requestId, 'outputs.age'), t.root, t.env).toString('utf8'));
  return Object.fromEntries(Object.entries(bundle).map(([k, v]) => [k, Buffer.from(v, 'base64').toString('utf8')]));
}

function expectClean(t, r) {
  const v = verifyLines(readLog(t.root));
  expect(v.open).toEqual([]);
  for (const l of readLog(t.root)) if (l.ram?.startsWith('/')) expect(fs.existsSync(l.ram)).toBe(false);
  for (const tok of t.tokens) expect(r.stdout + r.stderr).not.toContain(tok);
}

describeAge('run.mjs', () => {
  test('a dry run on the synthetic canary set: decrypt to RAM, tmpfs homes, captured output, sealed outputs, folder proven gone', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { dry: true, env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(r.out).toEqual({ ok: true, request: req.request_id, verdict: 'PASS', dry_run: true, cost_usd: 0.5 });
    expectClean(t, r);
    const log = readLog(t.root);
    const open = log.find((l) => l.kind === 'OPEN');
    expect(open).toMatchObject({ purpose: 'dry-run', request: req.request_id, sends: {} });
    expect(open.ram.startsWith('/dev/shm/gskills-custody-')).toBe(true);
    expect(log.find((l) => l.kind === 'CLOSE')).toMatchObject({ gone: true, ram: open.ram });
    expect(log.some((l) => l.kind === 'VERDICT')).toBe(false);
    const out = outputs(t, req.request_id);
    expect(out['runner.stdout']).toContain(t.tokens[0]);
    expect(out['runner.stderr']).toContain(t.tokens[0]);
    const keys = JSON.parse(out['out/env-keys.json']);
    for (const k of ['GSKILLS_CUSTODY_ROOT', 'GSKILLS_CUSTODY_ACTOR', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) expect(keys).not.toContain(k);
    expect(keys).toEqual(expect.arrayContaining(['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TMPDIR', 'GSKILLS_CUSTODY_EGRESS']));
    expect(fs.existsSync(path.join(t.env.HOME, '.claude'))).toBe(false);
    const verdict = JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'), 'utf8'));
    expect(verdict).toMatchObject({ dry_run: true, receipt: { custody_commit: t.repo.commit, runner: 'runner/ok.mjs', set_digest: t.manifest.digest } });
    expect(loadState(t.root).state.cases[t.caseIds[0]].total).toBe(0);
  });

  test('a counted run reserves every send before decrypting and records one decision', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key', OPENAI_API_KEY: 'not-a-real-key' } });
    expect(r.out.verdict).toBe('PASS');
    expectClean(t, r);
    const { state } = loadState(t.root);
    expect(state.cases[t.caseIds[0]].sends).toEqual({ 'anthropic/claude-opus-5-5': 6 });
    expect(state.sets[t.setId].decisions).toBe(1);
    const keys = JSON.parse(outputs(t, req.request_id)['out/env-keys.json']);
    expect(keys).toContain('ANTHROPIC_API_KEY');
    expect(keys).not.toContain('OPENAI_API_KEY');
    expect(start(t, req).error).toBe('REQUEST_EXISTS');
  });

  test("a counted run the runner's record finds a method failure in closes with a FIX_METHOD verdict, a decision and its ledger copy", () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { mode: 'fix-method', env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(r.error).toBe(null);
    expect(r.out).toMatchObject({ ok: true, request: req.request_id, verdict: 'FIX_METHOD', dry_run: false, cost_usd: 0.5 });
    expectClean(t, r);
    const lines = readLog(t.root).filter((l) => l.request === req.request_id);
    expect(lines.map((l) => l.kind)).toEqual(['OPEN', 'VERDICT', 'CLOSE']);
    expect(lines[1]).toMatchObject({ verdict: 'FIX_METHOD', set: t.setId });
    expect(lines[2]).not.toHaveProperty('stop');
    expect(lines[2].ledger).toMatch(/^[0-9a-f]{64}$/);
    const staged = JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'), 'utf8'));
    expect(staged.verdict).toBe('FIX_METHOD');
    expect(staged.comparisons.map((c) => c.code)).toEqual(staged.comparisons.map(() => 'FIX_METHOD'));
    expect(staged.receipt.cost_usd).toBe(0.5);
    expect(loadState(t.root).state.sets[t.setId].decisions).toBe(1);
  });

  test('the checks before any decryption: Setup, install scripts, custody code, runner, privacy, log', () => {
    const t = setup();
    expect(start(t, request(t.setId), { setup: writeSetupState(t.dir, { active_version: 3, snapshots: 'disabled' }, 'changed.json') }).error).toBe('SETUP_CHANGED');
    expect(start(t, request(t.setId), { setup: writeSetupState(t.dir, { active_version: null, snapshots: 'enabled' }, 'snap.json') }).error).toBe('SETUP_CHANGED');
    expect(start(t, request(t.setId), { setup: writeSetupState(t.dir, ['not', 'an', 'object'], 'bad.json') }).error).toBe('SETUP_STATE_BAD');
    fs.appendFileSync(path.join(t.repo.repo, 'install.mjs'), '// changed\n');
    expect(start(t, request(t.setId)).error).toBe('SETUP_CHANGED');
    t.repo.git('checkout', '--', 'install.mjs');
    fs.appendFileSync(path.join(t.repo.codeDir, 'verdict.mjs'), '\n');
    expect(start(t, request(t.setId)).error).toBe('CODE_NOT_PINNED');
    t.repo.git('update-index', '--assume-unchanged', 'tools/custody/verdict.mjs');
    expect(start(t, request(t.setId)).error).toBe('CODE_NOT_PINNED');
    t.repo.git('update-index', '--no-assume-unchanged', 'tools/custody/verdict.mjs');
    t.repo.git('checkout', '--', 'tools/custody/verdict.mjs');
    fs.writeFileSync(path.join(t.repo.repo, 'runner', 'new.mjs'), "import { runStandIn } from './stand-in.mjs';\nrunStandIn('ok');\n");
    expect(start(t, request(t.setId), { runner: path.join(t.repo.repo, 'runner', 'new.mjs'), dry: true }).error).toBe('RUNNER_NOT_TRACKED');
    fs.rmSync(path.join(t.repo.repo, 'runner', 'new.mjs'));
    expect(start(t, request(t.setId), { runner: path.join(t.dir, 'home'), dry: true }).error).toBe('RUNNER_OUTSIDE_REPO');
    fs.writeFileSync(path.join(t.repo.repo, 'later.txt'), 'x');
    t.repo.git('add', 'later.txt');
    t.repo.git('commit', '-q', '-m', 'later');
    expect(start(t, request(t.setId)).error).toBe('CODE_NOT_PINNED');
    t.repo.git('reset', '-q', '--hard', 'HEAD~1');
    confirmPrivate(t.root, new Date(Date.now() - 48 * 3600 * 1000));
    expect(start(t, request(t.setId)).error).toBe('PRIVATE_STALE');
    confirmPrivate(t.root);
    append(t.root, { kind: 'OPEN', purpose: 'run', request: 'req-stuck', set: t.setId, ram: '/dev/shm/gskills-custody-r_stuck' }, ACTOR);
    expect(start(t, request(t.setId)).error).toBe('OPEN_WITHOUT_CLOSE');
    expect(readLog(t.root).filter((l) => l.kind === 'OPEN')).toHaveLength(1);
  });

  test('requests are a fixed shape: no subsets, no unknown fields, no model off the list, no judge from a subject\'s family', () => {
    const t = setup();
    expect(start(t, { ...request(t.setId), cases: [t.caseIds[0]] }).error).toBe('SUBSET_REFUSED');
    expect(start(t, { ...request(t.setId), flags: ['--anything'] }).error).toBe('REQUEST_FIELD');
    expect(start(t, request(t.setId, { models: ['particle/particle-1'] })).error).toBe('SEALED_NOT_ALLOWED');
    expect(start(t, request(t.setId, { models: ['google/gemini-4-carbon'] })).error).toBe('MODEL_NEVER');
    expect(start(t, request(t.setId, { models: ['anthropic/claude-fable-5-2'] })).error).toBe('ROLE_NOT_ALLOWED');
    expect(start(t, request(t.setId, { skill: 'other-skill' })).error).toBe('SET_UNKNOWN');
    expect(start(t, request(t.setId, { judge: 'anthropic/claude-opus-5-5' })).error).toBe('REQUEST_FIELD');
    expect(start(t, request(t.setId, { models: ['anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol'], judge: 'openai/gpt-6.3-astra' })).error).toBe('REQUEST_FIELD');
    expect(start(t, request(t.setId, { models: ['anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol'], judge: 'openai/gpt-6.2-astra' })).error).toBe('REQUEST_FIELD');
    expect(readLog(t.root).some((l) => l.kind === 'OPEN')).toBe(false);
    expect(start(t, request(t.setId, { judge: 'openai/gpt-6.3-astra' }), { dry: true }).out).toMatchObject({ dry_run: true });
    expect(start(t, request(t.setId, { judge: 'openai/gpt-6.2-astra' }), { dry: true }).out).toMatchObject({ dry_run: true });
  });

  test('a counted run starts only with the sha256 of its approved request file, and its OPEN line records it', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const req = request(t.setId, { family: 'fam-approved' });
    const f = path.join(t.dir, req.request_id + '.json');
    const bare = (over) => cli('run', ['start', '--request', f, '--runner', t.repo.bridge, '--runner-dir', t.repo.runnerDir, '--setup-state', t.setupFile, ...over], { ...t.env, ...env }, { codeDir: t.repo.codeDir });
    writeJson(f, { base_commit: t.repo.head(), ...req });
    expect(bare([]).error).toBe('REQUEST_NOT_APPROVED');
    expect(bare(['--approved', 'f'.repeat(64)]).error).toBe('REQUEST_NOT_APPROVED');
    expect(bare(['--approved', 'not-a-hash']).error).toBe('REQUEST_NOT_APPROVED');
    const approved = approvedHash(f);
    fs.appendFileSync(f, ' ');
    expect(bare(['--approved', approved]).error).toBe('REQUEST_NOT_APPROVED');
    expect(readLog(t.root).some((l) => l.request === req.request_id)).toBe(false);
    expect(fs.existsSync(path.join(t.root, 'runs', req.request_id))).toBe(false);
    const dry = request(t.setId, { family: 'fam-approved-dry' });
    expect(start(t, dry, { dry: true, env, argv: ['--approved', 'e'.repeat(64)] }).error).toBe('REQUEST_NOT_APPROVED');
    expect(start(t, dry, { dry: true, env }).error).toBe(null);
    const r = start(t, req, { env });
    expect(r.error).toBe(null);
    expect(readLog(t.root).find((l) => l.kind === 'OPEN' && l.request === req.request_id)).toMatchObject({ request_sha256: approvedHash(f) });
    expect(readLog(t.root).find((l) => l.kind === 'OPEN' && l.request === dry.request_id)).not.toHaveProperty('request_sha256');
    const rebased = request(t.setId, { family: 'fam-approved-base', base_commit: 'c'.repeat(40) });
    expect(start(t, rebased, { env }).error).toBe('BASE_NOT_PINNED');
    expect(start(t, { ...rebased, request_id: rebased.request_id + '-dry' }, { dry: true, env }).error).toBe('BASE_NOT_PINNED');
    expect(readLog(t.root).some((l) => l.request?.startsWith(rebased.request_id))).toBe(false);
    expect(start(t, { ...request(t.setId), base_commit: undefined }, { dry: true, env }).error).toBe('REQUEST_FIELD');
  });

  test('a retired case refuses the run with CASE_RETIRED', () => {
    const t = setup();
    expect(cli('counter', ['retire', '--set', t.setId, '--cases', t.caseIds[3], '--reason', 'transcript'], t.env).status).toBe(0);
    expect(start(t, request(t.setId), { dry: true }).error).toBe('CASE_RETIRED');
  });

  test('runner failures close the log, seal what the runner wrote and remove the RAM folder', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const cases = [
      ['crash', 'RUNNER_FAILED', true],
      ['bad-json', 'RESULTS_BAD', true],
      ['subset', 'SUBSET_REFUSED', true],
      ['no-egress', 'RUNNER_NO_EGRESS', false],
      ['over-budget', 'RUNNER_OVER_BUDGET', false],
      ['over-sends', 'RUNNER_OVER_SENDS', false],
    ];
    for (const [mode, code, dry] of cases) {
      const req = request(t.setId, { family: 'fam-' + mode });
      const r = start(t, req, { mode, dry, env });
      expect([mode, r.error]).toEqual([mode, code]);
      expectClean(t, r);
      expect(fs.existsSync(path.join(t.root, 'runs', req.request_id, 'outputs.age'))).toBe(true);
    }
    const over = readLog(t.root).filter((l) => l.kind === 'CLOSE' && l.sends);
    expect(over).toHaveLength(1);
    expect(Object.values(over[0].sends['anthropic/claude-opus-5-5'])).toEqual([1]);
    expect(readLog(t.root).some((l) => l.kind === 'VERDICT')).toBe(false);
    expect(readLog(t.root).some((l) => l.refusal)).toBe(false);
    expect(loadState(t.root).state.sets[t.setId].queries['fam-no-egress']).toBe(1);
  }, 30_000);

  test("a failed keyed start passes on the bridge's stop code and the runner's, each only from its fixed list, in the error and on the CLOSE line", () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const errorOf = (r) => JSON.parse(r.stderr.trim().split('\n').pop());
    const closeOf = (req) => readLog(t.root).find((l) => l.kind === 'CLOSE' && l.request === req.request_id);
    const listed = request(t.setId, { family: 'fam-stop' });
    let r = start(t, listed, { mode: 'stop', env });
    expect(errorOf(r)).toEqual({ error: 'RUNNER_FAILED', stop: 'RUN_INCOMPLETE', runner_stop: 'E_SYNTH_STOP', egress_network: true, egress_probe: false });
    expect(closeOf(listed)).toMatchObject({ gone: true, stop: 'RUN_INCOMPLETE', runner_stop: 'E_SYNTH_STOP', egress_network: true, egress_probe: false });
    expectClean(t, r);
    const finding = request(t.setId, { family: 'fam-stop-finding' });
    r = start(t, finding, { mode: 'stop-finding', env });
    expect(errorOf(r)).toEqual({ error: 'RUNNER_FAILED', stop: 'RUN_INCOMPLETE', runner_stop: 'SESSIONS_MISSING', egress_network: true, egress_probe: true });
    expect(closeOf(finding)).toMatchObject({ stop: 'RUN_INCOMPLETE', runner_stop: 'SESSIONS_MISSING' });
    expectClean(t, r);
    const coverage = request(t.setId, { family: 'fam-stop-coverage' });
    r = start(t, coverage, { mode: 'stop-coverage', env });
    expect(errorOf(r)).toEqual({ error: 'RUNNER_FAILED', stop: 'RUNNER_REFUSED', runner_stop: 'UNKNOWN' });
    expect(closeOf(coverage)).toMatchObject({ stop: 'RUNNER_REFUSED', runner_stop: 'UNKNOWN' });
    expectClean(t, r);
    const odd = request(t.setId, { family: 'fam-stop-odd' });
    r = start(t, odd, { mode: 'stop-odd', env });
    expect(errorOf(r)).toEqual({ error: 'RUNNER_FAILED', stop: 'UNKNOWN', runner_stop: 'UNKNOWN' });
    expect(closeOf(odd)).toMatchObject({ stop: 'UNKNOWN', runner_stop: 'UNKNOWN' });
    expect(closeOf(odd)).not.toHaveProperty('egress_network');
    expect(r.stderr + JSON.stringify(readLog(t.root))).not.toContain(t.tokens[0].toUpperCase());
    expectClean(t, r);
    const crash = request(t.setId, { family: 'fam-crash' });
    r = start(t, crash, { mode: 'crash', env });
    expect(errorOf(r)).toEqual({ error: 'RUNNER_FAILED', stop: 'UNKNOWN' });
    expectClean(t, r);
    const open = request(t.setId, { family: 'fam-open' });
    r = start(t, open, { mode: 'no-egress', env });
    expect(errorOf(r)).toEqual({ error: 'RUNNER_NO_EGRESS', egress_network: true, egress_probe: false });
    expect(closeOf(open)).toMatchObject({ egress_network: true, egress_probe: false });
    expect(closeOf(open)).not.toHaveProperty('stop');
    expect(verifyLines(readLog(t.root)).open).toEqual([]);
  }, 30_000);

  test("a counted run that succeeded carries the runner's two egress checks on its CLOSE line, read from the end of a long output", () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const closeOf = (req) => readLog(t.root).find((l) => l.kind === 'CLOSE' && l.request === req.request_id);
    const ok = request(t.setId, { family: 'fam-ok' });
    let r = start(t, ok, { env });
    expect(r.out.verdict).toBe('PASS');
    expect(closeOf(ok)).toMatchObject({ gone: true, egress_network: true, egress_probe: true });
    expect(closeOf(ok)).not.toHaveProperty('stop');
    expect(closeOf(ok)).not.toHaveProperty('runner_stop');
    expectClean(t, r);
    const long = request(t.setId, { family: 'fam-long' });
    r = start(t, long, { mode: 'long-output', env });
    expect(r.out.verdict).toBe('PASS');
    expect(closeOf(long)).toMatchObject({ egress_network: true, egress_probe: true });
    expectClean(t, r);
    const dry = request(t.setId, { family: 'fam-dry' });
    expect(start(t, dry, { dry: true, env }).status).toBe(0);
    expect(closeOf(dry)).not.toHaveProperty('egress_network');
    const over = request(t.setId, { family: 'fam-over' });
    expect(start(t, over, { mode: 'over-sends', env }).error).toBe('RUNNER_OVER_SENDS');
    expect(closeOf(over)).not.toHaveProperty('egress_network');
  });

  test("the runner's list of stop codes is read before OPEN, so a code added to the checkout during the run is UNKNOWN", () => {
    const t = setup();
    const r = start(t, request(t.setId), { mode: 'stop-late', env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(JSON.parse(r.stderr.trim().split('\n').pop())).toEqual({ error: 'RUNNER_FAILED', stop: 'RUN_INCOMPLETE', runner_stop: 'UNKNOWN' });
    expect(fs.readFileSync(path.join(t.repo.runnerDir, 'src', 'errors', 'codes.ts'), 'utf8')).toContain('E_LATE_CODE');
  });

  test('a refusal before any key reaches the runner gives back its reservation, and three in a row hold the set', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const first = request(t.setId);
    expect(start(t, first, { mode: 'refuse', env }).error).toBe('BRIDGE_REFUSED');
    expect(readLog(t.root).find((l) => l.kind === 'CLOSE' && l.request === first.request_id)).toMatchObject({ refusal: 'BRIDGE_REFUSED', gone: true });
    const out = outputs(t, first.request_id);
    expect(out['check.stdout']).toContain(t.tokens[0]);
    expect(JSON.parse(out['out/check-env-keys.json'])).not.toContain('ANTHROPIC_API_KEY');
    expect(out['runner.stdout']).toBeUndefined();
    let { state } = loadState(t.root);
    expect(state.cases[t.caseIds[0]].total).toBe(0);
    expect(state.sets[t.setId]).toMatchObject({ queries: { 'fam-a': 0 }, refusals: 1, held: false });
    const second = request(t.setId);
    expect(start(t, second, { mode: 'refuse', env, preload: path.join(import.meta.dir, 'fixtures', 'archive-fails.mjs') }).error).toBe('BRIDGE_REFUSED');
    expect(readLog(t.root).find((l) => l.kind === 'CLOSE' && l.request === second.request_id).refusal).toBe('BRIDGE_REFUSED');
    expect(cli('counter', ['clear', '--set', t.setId, '--reason', 'operator'], t.env).error).toBe('SET_NOT_HELD');
    expect(start(t, request(t.setId), { mode: 'refuse', env }).error).toBe('BRIDGE_REFUSED');
    const held = request(t.setId);
    expect(start(t, held, { env }).error).toBe('SET_HELD');
    expect(readLog(t.root).some((l) => l.request === held.request_id)).toBe(false);
    expect(cli('counter', ['clear', '--set', t.setId, '--reason', 'operator'], t.env).status).toBe(0);
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'CLEAR', set: t.setId, reason: 'operator' });
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    ({ state } = loadState(t.root));
    expect(state.cases[t.caseIds[0]].total).toBe(6);
    expect(state.sets[t.setId]).toMatchObject({ queries: { 'fam-a': 1 }, refusals: 0, decisions: 1 });
  });

  test('a set sealed in the old format is refused after decryption, and the refusal costs nothing', () => {
    const t = setup();
    const old = sealBundle(t.root, t.env, 'demo-skill', { cases: [caseOf(canaryJob(700))], version: 1 });
    const req = request(old.setId);
    expect(start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' } }).error).toBe('SET_VERSION');
    expect(readLog(t.root).find((l) => l.kind === 'CLOSE' && l.request === req.request_id).refusal).toBe('SET_VERSION');
    expect(loadState(t.root).state.cases[old.caseIds[0]].total).toBe(0);
  });

  test('a VERDICT that cannot be logged takes its staged verdict back, and one that was logged keeps it', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' }, preload: path.join(import.meta.dir, 'fixtures', 'verdict-fails.mjs') });
    expect(r.status).not.toBe(0);
    const log = readLog(t.root);
    expect(log.some((l) => l.kind === 'VERDICT')).toBe(false);
    expect(log.find((l) => l.kind === 'CLOSE')).toMatchObject({ request: req.request_id, gone: true });
    expect(log.find((l) => l.kind === 'CLOSE').refusal).toBeUndefined();
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'))).toBe(false);
    expect(loadState(t.root).state.sets[t.setId].decisions).toBe(0);
    const late = request(t.setId, { family: 'fam-late' });
    expect(start(t, late, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' }, preload: path.join(import.meta.dir, 'fixtures', 'verdict-late.mjs') }).status).not.toBe(0);
    expect(readLog(t.root).find((l) => l.kind === 'VERDICT')).toMatchObject({ request: late.request_id });
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', late.request_id + '.json'))).toBe(true);
  });

  test('when the log cannot be read again after a failed VERDICT, the first error is reported and the verdict stays staged', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' }, preload: path.join(import.meta.dir, 'fixtures', 'verdict-reread-fails.mjs') });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('TEST_VERDICT_FAILED');
    expect(r.stderr).not.toContain('TEST_REREAD_FAILED');
    const log = readLog(t.root);
    expect(log.some((l) => l.kind === 'VERDICT')).toBe(false);
    expect(log.find((l) => l.kind === 'CLOSE')).toMatchObject({ request: req.request_id, gone: true });
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'))).toBe(true);
    expect(loadState(t.root).state.sets[t.setId].decisions).toBe(0);
  });

  test('a counted run writes its decision before it closes the set, so no second run can open in between', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(r.out.verdict).toBe('PASS');
    const kinds = readLog(t.root).filter((l) => l.request === req.request_id).map((l) => l.kind);
    expect(kinds).toEqual(['OPEN', 'VERDICT', 'CLOSE']);
    const verdict = JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'), 'utf8'));
    const open = readLog(t.root).find((l) => l.kind === 'OPEN' && l.request === req.request_id);
    expect(verdict.receipt.log_seq).toBe(open.seq);
    expect(verdict.receipt.log_head).toBe(open.hash);
  });

  test('a set file that no longer matches its seal is refused before the runner starts', () => {
    const t = setup();
    const cipher = path.join(t.root, 'sets', 'demo-skill', t.setId + '.set.age');
    const swapped = t.cases.map((k, i) => (i === 0 ? { ...k, ...toTask(canaryJob(500), k.id) } : k));
    encrypt(Buffer.from(canonical({ version: 2, skill: 'demo-skill', set_id: t.setId, caps: t.caps, claims: [], cases: swapped })), t.root, cipher + '.new', t.env);
    fs.renameSync(cipher + '.new', cipher);
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(r.error).toBe('SET_MISMATCH');
    expect(readLog(t.root).find((l) => l.kind === 'CLOSE' && l.request === req.request_id).refusal).toBe('SET_MISMATCH');
    expectClean(t, r);
    expect(fs.existsSync(path.join(t.root, 'runs', req.request_id, 'outputs.age'))).toBe(false);
    expect(readLog(t.root).some((l) => l.kind === 'VERDICT')).toBe(false);
    const other = sealJobs(t.root, t.env, 'demo-skill', [canaryJob(600)]);
    fs.copyFileSync(path.join(t.root, 'sets', 'demo-skill', other.setId + '.set.age'), cipher);
    expect(start(t, request(t.setId, { family: 'fam-b' }), { env: { ANTHROPIC_API_KEY: 'not-a-real-key' } }).error).toBe('SET_MISMATCH');
  });
  test('a counted run refuses a stand-in runner, wherever it sits, before anything is decrypted', () => {
    const t = setup();
    fs.mkdirSync(path.join(t.repo.repo, 'test', 'custody', 'fixtures', 'runner'), { recursive: true });
    for (const f of ['ok.mjs', 'stand-in.mjs']) fs.copyFileSync(path.join(t.repo.repo, 'runner', f), path.join(t.repo.repo, 'test', 'custody', 'fixtures', 'runner', f));
    t.repo.git('add', '-A');
    t.repo.git('commit', '-q', '-m', 'stand-in under test/');
    expect(cli('run', ['pin', '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }).status).toBe(0);
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const underTest = path.join(t.repo.repo, 'test', 'custody', 'fixtures', 'runner', 'ok.mjs');
    expect(start(t, request(t.setId), { runner: underTest, env }).error).toBe('RUNNER_NOT_BOUND');
    expect(start(t, request(t.setId), { runner: t.repo.runner('ok'), env }).error).toBe('RUNNER_NOT_BOUND');
    expect(readLog(t.root).some((l) => l.kind === 'OPEN')).toBe(false);
    expect(start(t, request(t.setId), { runner: underTest, dry: true, env }).out).toMatchObject({ verdict: 'PASS', dry_run: true });
  });
  test('a counted run refuses a link to the bridge, and a bridge that is itself a link', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const alias = path.join(t.repo.repo, 'test', 'bridge-alias.mjs');
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(t.repo.bridge, alias);
    expect(start(t, request(t.setId), { runner: alias, env }).error).toBe('RUNNER_NOT_BOUND');
    fs.rmSync(t.repo.bridge);
    fs.symlinkSync(path.join('..', '..', 'runner', 'ok.mjs'), t.repo.bridge);
    t.repo.git('add', '-A');
    t.repo.git('commit', '-q', '-m', 'bridge as a link');
    expect(cli('run', ['pin', '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }).status).toBe(0);
    expect(start(t, request(t.setId), { runner: t.repo.bridge, env }).error).toBe('RUNNER_NOT_BOUND');
    expect(readLog(t.root).some((l) => l.kind === 'OPEN')).toBe(false);
  });
  test('a verdict that cannot be staged is never logged as a decision', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' }, preload: path.join(import.meta.dir, 'fixtures', 'stage-fails.mjs') });
    expect(r.status).not.toBe(0);
    const log = readLog(t.root);
    expect(log.some((l) => l.kind === 'VERDICT')).toBe(false);
    expect(log.find((l) => l.kind === 'CLOSE')).toMatchObject({ request: req.request_id, gone: true });
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json'))).toBe(false);
    expect(verifyLines(log).open).toEqual([]);
  });
  test('a CLOSE that fails after the VERDICT leaves the verdict staged, and resolve closes the run', () => {
    const t = setup();
    const req = request(t.setId);
    const r = start(t, req, { env: { ANTHROPIC_API_KEY: 'not-a-real-key' }, preload: path.join(import.meta.dir, 'fixtures', 'close-fails.mjs') });
    expect(r.status).not.toBe(0);
    const log = readLog(t.root);
    expect(log.find((l) => l.kind === 'VERDICT')).toMatchObject({ request: req.request_id, verdict: 'PASS' });
    expect(log.some((l) => l.kind === 'CLOSE')).toBe(false);
    const staged = path.join(t.root, 'outbox', 'verdicts', req.request_id + '.json');
    expect(JSON.parse(fs.readFileSync(staged, 'utf8'))).toMatchObject({ request_id: req.request_id, verdict: 'PASS', dry_run: false });
    const open = log.find((l) => l.kind === 'OPEN');
    expect(cli('log', ['resolve', '--seq', String(open.seq), '--reason', 'crash'], t.env).out).toMatchObject({ ok: true, closed: open.seq });
    expect(fs.existsSync(staged)).toBe(true);
    expect(verifyLines(readLog(t.root)).open).toEqual([]);
  });
  test('the skill-eval checkout must match runner/pin.json, checked before anything is decrypted', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const co = t.repo.checkout;
    const refused = (over = {}) => {
      for (const dry of [true, false]) expect([dry, start(t, request(t.setId), { dry, env, ...over }).error]).toEqual([dry, 'RUNNER_PIN']);
    };
    refused({ runnerDir: path.join(t.dir, 'no-such-folder') });
    fs.writeFileSync(path.join(co.dir, 'extra.ts'), '// not in the pinned tree\n');
    refused();
    fs.rmSync(path.join(co.dir, 'extra.ts'));
    fs.appendFileSync(path.join(co.dir, '.git', 'info', 'exclude'), '.env\n');
    fs.writeFileSync(path.join(co.dir, '.env'), 'ANTHROPIC_BASE_URL=https://example.invalid\n');
    refused();
    fs.rmSync(path.join(co.dir, '.env'));
    fs.appendFileSync(path.join(co.dir, 'cli.ts'), '// edited\n');
    refused();
    co.git('update-index', '--skip-worktree', 'cli.ts');
    refused();
    co.git('update-index', '--no-skip-worktree', 'cli.ts');
    co.git('update-index', '--assume-unchanged', 'cli.ts');
    refused();
    co.git('update-index', '--no-assume-unchanged', 'cli.ts');
    co.git('checkout', '--', 'cli.ts');
    co.git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'later');
    refused();
    co.git('reset', '-q', '--hard', 'HEAD~1');
    co.git('remote', 'set-url', 'origin', 'https://example.invalid/elsewhere.git');
    refused();
    co.git('remote', 'set-url', 'origin', co.pin.repo);
    const nested = path.join(t.repo.repo, 'runner', 'nested');
    fs.mkdirSync(path.join(nested, '.git'), { recursive: true });
    refused({ runnerDir: nested });
    const worktree = path.join(t.dir, 'linked');
    co.git('worktree', 'add', '-q', '--detach', worktree, 'HEAD');
    refused({ runnerDir: worktree });
    fs.writeFileSync(path.join(t.repo.repo, 'runner', 'pin.json'), JSON.stringify({ ...co.pin, bun_lock_sha256: 'f'.repeat(64) }, null, 2) + '\n');
    expect(start(t, request(t.setId), { dry: true, env }).error).toBe('CODE_NOT_PINNED');
    t.repo.git('commit', '-q', '-am', 'another lock');
    expect(cli('run', ['pin', '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }).status).toBe(0);
    refused();
    expect(readLog(t.root).some((l) => l.kind === 'OPEN')).toBe(false);
    fs.writeFileSync(path.join(t.repo.repo, 'runner', 'pin.json'), JSON.stringify(co.pin, null, 2) + '\n');
    t.repo.git('commit', '-q', '-am', 'the real lock');
    expect(cli('run', ['pin', '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }).status).toBe(0);
    const req = request(t.setId);
    expect(start(t, req, { env }).out).toMatchObject({ verdict: 'PASS', dry_run: false });
    expect(outputs(t, req.request_id)['out/runner-dir.txt']).toBe(fs.realpathSync(co.dir));
  }, 30_000);

  test('the runner ledger: refused before OPEN when missing, backed up with its hash in CLOSE, and restored with its own line', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    fs.renameSync(ledger, ledger + '.away');
    expect(start(t, request(t.setId)).error).toBe('LEDGER_MISSING');
    fs.renameSync(ledger + '.away', ledger);
    fs.chmodSync(ledger, 0o755);
    expect(start(t, request(t.setId)).error).toBe('LEDGER_PATH');
    fs.chmodSync(ledger, 0o700);
    expect(readLog(t.root).some((l) => l.kind === 'OPEN')).toBe(false);
    // A dry run needs no ledger and writes no backup.
    expect(start(t, request(t.setId), { dry: true }).error).toBe(null);
    expect(readLog(t.root).at(-1).ledger).toBeUndefined();
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const close = readLog(t.root).at(-1);
    expect(close.kind).toBe('CLOSE');
    expect(close.ledger).toMatch(/^[0-9a-f]{64}$/);
    const backup = path.join(t.root, 'state', 'ledger-backup', close.ledger);
    expect(fs.readdirSync(path.dirname(backup))).toEqual([close.ledger]);
    expect(fs.readFileSync(path.join(backup, 'ledger.sqlite'), 'utf8')).toBe('synthetic ledger\n');
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_PRESENT');
    // The machine is replaced: the live copy is gone, so runs stop until it's restored.
    fs.rmSync(ledger, { recursive: true });
    expect(start(t, request(t.setId)).error).toBe('LEDGER_MISSING');
    const restored = cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir });
    expect(restored.out).toEqual({ ok: true, ledger: 'restored', hash: close.ledger });
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'RESTORE', ledger: close.ledger });
    expect(fs.readFileSync(path.join(ledger, 'ledger.sqlite'), 'utf8')).toBe('synthetic ledger\n');
    expect(fs.statSync(ledger).mode & 0o777).toBe(0o700);
    // A backup that no longer matches the log refuses every run and every restore.
    fs.appendFileSync(path.join(backup, 'ledger.sqlite'), 'changed\n');
    expect(start(t, request(t.setId)).error).toBe('LEDGER_BACKUP_MISMATCH');
    fs.rmSync(ledger, { recursive: true });
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_BACKUP_MISMATCH');
    fs.rmSync(backup, { recursive: true });
    expect(start(t, request(t.setId)).error).toBe('LEDGER_BACKUP_MISSING');
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_BACKUP_MISSING');
    expect(readLog(t.root).filter((l) => l.kind === 'OPEN')).toHaveLength(2);
  });

  test('a run holds the custody lock from its preflight to its OPEN, so it stops before its preflight while authoring holds it', () => {
    const t = setup();
    const before = readLog(t.root).length;
    const lock = path.join(t.root, 'log', '.custody-lock');
    fs.writeFileSync(lock, process.pid + ' x_0011223344556677');
    const r = start(t, request(t.setId), { env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(r.error).toBe('CUSTODY_BUSY');
    expect(readLog(t.root)).toHaveLength(before);
    expect(fs.existsSync(path.join(t.env.HOME, 'preflight-env-keys.json'))).toBe(false);
    fs.rmSync(lock);
    expect(start(t, request(t.setId), { dry: true, env: { ANTHROPIC_API_KEY: 'not-a-real-key' } }).out).toMatchObject({ ok: true, verdict: 'PASS' });
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('a bridge refusal before OPEN decrypts nothing, logs nothing and passes on only its stop code', () => {
    const t = setup();
    const before = readLog(t.root).length;
    const req = request(t.setId);
    const r = start(t, req, { mode: 'preflight-refuse', env: { ANTHROPIC_API_KEY: 'not-a-real-key' } });
    expect(r.error).toBe('BRIDGE_PREFLIGHT');
    expect(JSON.parse(r.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'))).stop).toBe('DOCKER_MISSING');
    expect(readLog(t.root)).toHaveLength(before);
    expect(fs.existsSync(path.join(t.root, 'runs', req.request_id))).toBe(false);
    const keys = JSON.parse(fs.readFileSync(path.join(t.env.HOME, 'preflight-env-keys.json'), 'utf8'));
    expect(keys).not.toContain('ANTHROPIC_API_KEY');
    expect(keys).not.toContain('GSKILLS_CUSTODY_ROOT');
  });
test('nothing a runner started outlives its start, and Docker objects left behind keep the run open', () => {
    const t = setup();
    expect(start(t, request(t.setId), { mode: 'orphan' }).error).toBe('RUNNER_FAILED');
    const pid = Number(fs.readFileSync(path.join(path.dirname(t.repo.runnerDir), 'grandchild.pid'), 'utf8'));
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        Bun.sleepSync(100);
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    const req = request(t.setId);
    const r = start(t, req, { mode: 'leftover' });
    expect(r.error).toBe('RUNNER_ORPHANED');
    const open = readLog(t.root).at(-1);
    expect(open).toMatchObject({ kind: 'OPEN', request: req.request_id });
    expect(open.pid).toBeGreaterThan(1);
    expect(fs.existsSync(path.join(open.ram, 'out', 'runner', 'gskills-docker-before.json'))).toBe(true);
    expect(start(t, request(t.setId)).error).toBe('OPEN_WITHOUT_CLOSE');
    const resolve = () => cli('log', ['resolve', '--seq', String(open.seq), '--reason', 'operator'], t.env, { codeDir: t.repo.codeDir });
    expect(resolve().error).toBe('RUNNER_ORPHANED');
    fs.rmSync(path.join(open.ram, 'out', 'runner', 'gskills-docker-before.json'));
    expect(resolve().status).toBe(0);
    expect(fs.existsSync(open.ram)).toBe(false);
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'CLOSE', request: req.request_id, gone: true });
  });

  test('an empty ledger folder is refused before OPEN and the backup is kept', () => {
    const t = setup();
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    fs.rmSync(ledger, { recursive: true });
    fs.mkdirSync(ledger, { mode: 0o700 });
    const lines = readLog(t.root).length;
    expect(start(t, request(t.setId)).error).toBe('LEDGER_MISSING');
    expect(readLog(t.root)).toHaveLength(lines);
    const hash = readLog(t.root).findLast((l) => l.ledger).ledger;
    expect(fs.readFileSync(path.join(t.root, 'state', 'ledger-backup', hash, 'ledger.sqlite'), 'utf8')).toBe('synthetic ledger\n');
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).out).toMatchObject({ ledger: 'restored' });
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
  });

  test('a fresh ledger made on a replaced machine before restore-ledger is refused before OPEN and the backup is kept', () => {
    const t = setup();
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    fs.rmSync(ledger, { recursive: true });
    fs.rmSync(ledger + '.custody');
    fs.mkdirSync(ledger, { mode: 0o700 });
    fs.writeFileSync(path.join(ledger, 'ledger.sqlite'), 'a fresh ledger\n');
    const lines = readLog(t.root).length;
    expect(start(t, request(t.setId)).error).toBe('LEDGER_NOT_RESTORED');
    expect(readLog(t.root)).toHaveLength(lines);
    const hash = readLog(t.root).findLast((l) => l.ledger).ledger;
    expect(fs.readFileSync(path.join(t.root, 'state', 'ledger-backup', hash, 'ledger.sqlite'), 'utf8')).toBe('synthetic ledger\n');
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_PRESENT');
    fs.rmSync(path.join(ledger, 'ledger.sqlite'));
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).out).toMatchObject({ ledger: 'restored' });
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
  });

  test('a ledger brought back from an older copy of the machine is refused even with its marker, and the newest copy is kept', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const old = path.join(t.dir, 'old-machine');
    fs.mkdirSync(old);
    fs.cpSync(ledger, path.join(old, 'ledger'), { recursive: true });
    fs.copyFileSync(ledger + '.custody', path.join(old, 'ledger.custody'));
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'a later approval\n');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const newest = readLog(t.root).findLast((l) => l.ledger).ledger;
    fs.rmSync(ledger, { recursive: true });
    fs.cpSync(path.join(old, 'ledger'), ledger, { recursive: true });
    fs.copyFileSync(path.join(old, 'ledger.custody'), ledger + '.custody');
    const lines = readLog(t.root).length;
    expect(start(t, request(t.setId)).error).toBe('LEDGER_NOT_RESTORED');
    expect(readLog(t.root)).toHaveLength(lines);
    expect(fs.readFileSync(path.join(t.root, 'state', 'ledger-backup', newest, 'ledger.sqlite'), 'utf8')).toBe('synthetic ledger\na later approval\n');
  });

  test('a clean-up that stalls past a later run keeps the copy the log names now', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const first = readLog(t.root).findLast((l) => l.ledger).ledger;
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'a later approval\n');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const second = readLog(t.root).findLast((l) => l.ledger).ledger;
    expect(second).not.toBe(first);
    // A copy no line names yet, as a later run's is before its CLOSE.
    const unnamed = path.join(t.root, 'state', 'ledger-backup', 'f'.repeat(64));
    fs.mkdirSync(unnamed);
    // The first run's clean-up resumes only now, still keeping its own copy.
    pruneBackups(t.root, first);
    expect(fs.readdirSync(path.join(t.root, 'state', 'ledger-backup')).sort()).toEqual([second, 'f'.repeat(64)].sort());
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
  });

  test.skipIf(asRoot)('a ledger copy that fails after the verdict stops every later run and restore until a new copy is taken', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    const backups = path.join(t.root, 'state', 'ledger-backup');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const good = readLog(t.root).findLast((l) => l.ledger).ledger;
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'the next run spent\n');
    fs.chmodSync(backups, 0o500);
    const req = request(t.setId);
    try {
      expect(start(t, req).status).not.toBe(0);
    } finally {
      fs.chmodSync(backups, 0o700);
    }
    expect(readLog(t.root).find((l) => l.kind === 'VERDICT' && l.request === req.request_id)).toBeDefined();
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'CLOSE', request: req.request_id, ledger: null });
    const lines = readLog(t.root).length;
    expect(start(t, request(t.setId)).error).toBe('LEDGER_BACKUP_FAILED');
    expect(readLog(t.root)).toHaveLength(lines);
    // On a replaced machine the older copy lacks that run's spend, so a restore says so or doesn't happen.
    fs.renameSync(ledger, ledger + '.away');
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_BACKUP_FAILED');
    expect(cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_MISSING');
    fs.renameSync(ledger + '.away', ledger);
    const taken = cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir });
    expect(taken.out).toMatchObject({ ledger: 'backed-up' });
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'BACKUP', ledger: taken.out.hash });
    expect(fs.readFileSync(path.join(backups, taken.out.hash, 'ledger.sqlite'), 'utf8')).toBe('synthetic ledger\nthe next run spent\n');
    expect(fs.existsSync(path.join(backups, good))).toBe(false);
    expect(cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_BACKUP_CURRENT');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
  });

  test.skipIf(asRoot)('backup-ledger refuses a ledger other than the one the failed run left, such as a snapshot from before it', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    const backups = path.join(t.root, 'state', 'ledger-backup');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const snapshot = path.join(t.dir, 'snapshot');
    fs.mkdirSync(snapshot);
    fs.cpSync(ledger, path.join(snapshot, 'ledger'), { recursive: true });
    fs.copyFileSync(ledger + '.custody', path.join(snapshot, 'ledger.custody'));
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'the next run spent\n');
    fs.chmodSync(backups, 0o500);
    try {
      expect(start(t, request(t.setId)).status).not.toBe(0);
    } finally {
      fs.chmodSync(backups, 0o700);
    }
    expect(readLog(t.root).at(-1).live).toMatch(/^[0-9a-f]{64}$/);
    fs.rmSync(ledger, { recursive: true });
    fs.cpSync(path.join(snapshot, 'ledger'), ledger, { recursive: true });
    fs.copyFileSync(path.join(snapshot, 'ledger.custody'), ledger + '.custody');
    const lines = readLog(t.root).length;
    expect(cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_CHANGED');
    expect(readLog(t.root)).toHaveLength(lines);
  });

  test.skipIf(asRoot)('backup-ledger checks the copy it took, not only the ledger before copying', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    const backups = path.join(t.root, 'state', 'ledger-backup');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const older = path.join(t.dir, 'older.sqlite');
    fs.copyFileSync(path.join(ledger, 'ledger.sqlite'), older);
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'the next run spent\n');
    fs.chmodSync(backups, 0o500);
    try {
      expect(start(t, request(t.setId)).status).not.toBe(0);
    } finally {
      fs.chmodSync(backups, 0o700);
    }
    const copies = fs.readdirSync(backups);
    const lines = readLog(t.root).length;
    const copy = fs.copyFileSync;
    let swapped = false;
    const spy = spyOn(fs, 'copyFileSync').mockImplementation((from, to, ...rest) => {
      if (!swapped) {
        swapped = true;
        copy(older, path.join(ledger, 'ledger.sqlite'));
      }
      return copy(from, to, ...rest);
    });
    let error;
    try {
      backupLedgerNow(t.root, t.env);
    } catch (e) {
      error = e;
    } finally {
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(error?.code).toBe('LEDGER_CHANGED');
    expect(readLog(t.root)).toHaveLength(lines);
    expect(fs.readdirSync(backups).sort()).toEqual(copies.sort());
  });

  test.skipIf(asRoot)('restore-ledger --missing-spend names only the runs whose copy failed after the last good copy', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    const backups = path.join(t.root, 'state', 'ledger-backup');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const failCopy = () => {
      fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'spent\n');
      fs.chmodSync(backups, 0o500);
      const req = request(t.setId);
      try {
        expect(start(t, req).status).not.toBe(0);
      } finally {
        fs.chmodSync(backups, 0o700);
      }
      return req.request_id;
    };
    failCopy();
    expect(cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir }).out).toMatchObject({ ledger: 'backed-up' });
    const second = failCopy();
    fs.rmSync(ledger, { recursive: true });
    expect(cli('run', ['restore-ledger', '--missing-spend'], t.env, { codeDir: t.repo.codeDir }).out.missing).toEqual([second]);
  });

  test.skipIf(asRoot)('after a failed ledger copy, restore-ledger --missing-spend restores the last good copy and names the runs it lacks', () => {
    const t = setup();
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    const backups = path.join(t.root, 'state', 'ledger-backup');
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
    const good = readLog(t.root).findLast((l) => l.ledger).ledger;
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'the next run spent\n');
    fs.chmodSync(backups, 0o500);
    const req = request(t.setId);
    try {
      expect(start(t, req).status).not.toBe(0);
    } finally {
      fs.chmodSync(backups, 0o700);
    }
    fs.rmSync(ledger, { recursive: true });
    const restored = cli('run', ['restore-ledger', '--missing-spend'], t.env, { codeDir: t.repo.codeDir });
    expect(restored.out).toEqual({ ok: true, ledger: 'restored', hash: good, missing: [req.request_id] });
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'RESTORE', ledger: good, missing: [req.request_id] });
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
  });

  test('a counted run on a mount whose renames and removals fail, as a Capy Drive mount did, still backs up its ledger', () => {
    const t = setup();
    expect(start(t, request(t.setId), { preload: path.join(import.meta.dir, 'fixtures', 'drive-faults.mjs') }).out?.verdict).toBe('PASS');
    const close = readLog(t.root).findLast((l) => l.kind === 'CLOSE');
    expect(close.ledger).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readdirSync(path.join(t.root, 'state', 'ledger-backup'))).toContain(close.ledger);
  });

  test('a bridged run of ten minutes or less is refused before OPEN', () => {
    const t = setup();
    const lines = readLog(t.root).length;
    expect(start(t, request(t.setId), { argv: ['--timeout-minutes', '10'] }).error).toBe('TIMEOUT_TOO_SHORT');
    expect(start(t, request(t.setId), { dry: true, runner: t.repo.bridge, argv: ['--timeout-minutes', '5'] }).error).toBe('TIMEOUT_TOO_SHORT');
    expect(readLog(t.root)).toHaveLength(lines);
    expect(start(t, request(t.setId), { argv: ['--timeout-minutes', '11'] }).out.verdict).toBe('PASS');
  });

  test('a run that dies after its ledger copy and before its CLOSE leaves the copy the log names', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    const first = readLog(t.root).at(-1).ledger;
    fs.appendFileSync(path.join(t.env.GSKILLS_CUSTODY_LEDGER, 'ledger.sqlite'), 'one more run\n');
    expect(start(t, request(t.setId), { env, preload: path.join(import.meta.dir, 'fixtures', 'close-fails.mjs') }).status).not.toBe(0);
    const open = verifyLines(readLog(t.root)).open[0];
    expect(cli('log', ['resolve', '--seq', String(open), '--reason', 'crash'], t.env).status).toBe(0);
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'CLOSE', ledger: null, live: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(readLog(t.root).findLast((l) => l.ledger).ledger).toBe(first);
    expect(start(t, request(t.setId), { env }).error).toBe('LEDGER_BACKUP_FAILED');
    expect(cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir }).out).toMatchObject({ ledger: 'backed-up' });
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    const last = readLog(t.root).at(-1).ledger;
    expect(last).not.toBe(first);
    expect(fs.readdirSync(path.join(t.root, 'state', 'ledger-backup'))).toEqual([last]);
  });

  test('a start already past its ledger check stops under the lock when a failed copy lands first', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    const req = request(t.setId);
    expect(start(t, req, { env, preload: path.join(import.meta.dir, 'fixtures', 'failed-copy-lands.mjs') }).error).toBe('LEDGER_BACKUP_FAILED');
    const log = readLog(t.root);
    expect(log.at(-1)).toMatchObject({ kind: 'CLOSE', request: 'req-0a1b2c3d', ledger: null });
    expect(log.some((l) => l.request === req.request_id)).toBe(false);
  });

  test('a run closed by resolve after the last good copy makes restore-ledger demand --missing-spend and name it', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    const req = request(t.setId);
    expect(start(t, req, { env, preload: path.join(import.meta.dir, 'fixtures', 'close-fails.mjs') }).status).not.toBe(0);
    const open = verifyLines(readLog(t.root)).open[0];
    expect(cli('log', ['resolve', '--seq', String(open), '--reason', 'crash'], t.env).status).toBe(0);
    fs.rmSync(ledger, { recursive: true });
    const lines = readLog(t.root).length;
    expect(cli('run', ['restore-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_BACKUP_FAILED');
    expect(readLog(t.root)).toHaveLength(lines);
    expect(cli('run', ['restore-ledger', '--missing-spend'], t.env, { codeDir: t.repo.codeDir }).out.missing).toEqual([req.request_id]);
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'RESTORE', missing: [req.request_id] });
  });

  test('resolve records no live hash for a ledger rolled back to an older copy, so backup-ledger refuses it', () => {
    const t = setup();
    const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
    const ledger = t.env.GSKILLS_CUSTODY_LEDGER;
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    const snapshot = path.join(t.dir, 'snapshot');
    fs.cpSync(ledger, path.join(snapshot, 'ledger'), { recursive: true });
    fs.copyFileSync(ledger + '.custody', path.join(snapshot, 'ledger.custody'));
    fs.appendFileSync(path.join(ledger, 'ledger.sqlite'), 'the second run spent\n');
    expect(start(t, request(t.setId), { env }).out.verdict).toBe('PASS');
    expect(start(t, request(t.setId), { env, preload: path.join(import.meta.dir, 'fixtures', 'close-fails.mjs') }).status).not.toBe(0);
    fs.rmSync(ledger, { recursive: true });
    fs.cpSync(path.join(snapshot, 'ledger'), ledger, { recursive: true });
    fs.copyFileSync(path.join(snapshot, 'ledger.custody'), ledger + '.custody');
    const open = verifyLines(readLog(t.root)).open[0];
    expect(cli('log', ['resolve', '--seq', String(open), '--reason', 'crash'], t.env).status).toBe(0);
    expect(readLog(t.root).at(-1)).toMatchObject({ kind: 'CLOSE', ledger: null });
    expect(readLog(t.root).at(-1).live).toBeUndefined();
    expect(cli('run', ['backup-ledger'], t.env, { codeDir: t.repo.codeDir }).error).toBe('LEDGER_CHANGED');
  });

  test('a counted run refuses a changed wrapper or policy under runner/, not only the bridge', () => {
    const t = setup();
    const file = path.join(t.repo.repo, 'runner', 'ok.mjs');
    fs.appendFileSync(file, '// changed\n');
    expect(start(t, request(t.setId)).error).toBe('CODE_NOT_PINNED');
    t.repo.git('checkout', '--', 'runner/ok.mjs');
    fs.writeFileSync(path.join(t.repo.repo, 'runner', 'extra.ts'), 'export {};\n');
    expect(start(t, request(t.setId)).error).toBe('CODE_NOT_PINNED');
    fs.rmSync(path.join(t.repo.repo, 'runner', 'extra.ts'));
    expect(start(t, request(t.setId)).out.verdict).toBe('PASS');
  });

  test('google/gemini-4-neon forwards OPENROUTER_API_KEY only on keyed runs, computes openrouter.ai egress, and never prints keys', () => {
    const t = setup();
    const orKey = 'not-a-real-openrouter-key';
    const env = { ANTHROPIC_API_KEY: 'not-a-real-anthropic-key', OPENAI_API_KEY: 'not-a-real-openai-key', OPENROUTER_API_KEY: orKey };
    const dryReq = request(t.setId, { models: ['google/gemini-4-neon'], judge: 'anthropic/claude-opus-5-5', family: 'fam-neon-dry' });
    const dryRes = start(t, dryReq, { dry: true, env });
    expect(dryRes.out).toMatchObject({ ok: true, dry_run: true });
    expect(dryRes.stdout + dryRes.stderr).not.toContain(orKey);
    const dryOut = outputs(t, dryReq.request_id);
    expect(JSON.parse(dryOut['out/env-keys.json'])).not.toContain('OPENROUTER_API_KEY');
    expect(JSON.parse(dryOut['out/check-env-keys.json'])).not.toContain('OPENROUTER_API_KEY');

    const req = request(t.setId, { models: ['google/gemini-4-neon'], judge: 'anthropic/claude-opus-5-5', family: 'fam-neon' });
    const r = start(t, req, { env });
    expect(r.out).toMatchObject({ ok: true, verdict: 'PASS' });
    expect(r.stdout + r.stderr).not.toContain(orKey);
    const out = outputs(t, req.request_id);
    expect(JSON.parse(out['out/check-env-keys.json'])).not.toContain('OPENROUTER_API_KEY');
    const keys = JSON.parse(out['out/env-keys.json']);
    expect(keys).toContain('OPENROUTER_API_KEY');
    expect(keys).toContain('ANTHROPIC_API_KEY');
    expect(keys).not.toContain('OPENAI_API_KEY');

    const astraReq = request(t.setId, { models: ['google/gemini-4-neon'], judge: 'openai/gpt-6.3-astra', family: 'fam-neon-astra' });
    const astraRes = start(t, astraReq, { env });
    expect(astraRes.out).toMatchObject({ ok: true, verdict: 'PASS' });
    const astraKeys = JSON.parse(outputs(t, astraReq.request_id)['out/env-keys.json']);
    expect(astraKeys).toContain('OPENROUTER_API_KEY');
    expect(astraKeys).toContain('OPENAI_API_KEY');
    expect(astraKeys).not.toContain('ANTHROPIC_API_KEY');

    // Historical openai/gpt-6.2-astra judge replay remains accepted with the same provider keys.
    const astraReplayReq = request(t.setId, { models: ['google/gemini-4-neon'], judge: 'openai/gpt-6.2-astra', family: 'fam-neon-astra-replay' });
    const astraReplayRes = start(t, astraReplayReq, { env });
    expect(astraReplayRes.out).toMatchObject({ ok: true, verdict: 'PASS' });

    // readRun refuses OPENROUTER_API_KEY in the environment too.
    const reqFile = path.join(t.dir, req.request_id + '.json');
    const readRes = cli('run', ['read', '--request', reqFile, '--approved', approvedHash(reqFile), '--runner', t.repo.bridge, '--runner-dir', t.repo.runnerDir, '--setup-state', t.setupFile], { ...t.env, OPENROUTER_API_KEY: orKey }, { codeDir: t.repo.codeDir });
    expect(readRes.error).toBe('KEY_IN_ENV');
    expect(readRes.stdout + readRes.stderr).not.toContain(orKey);
  });
});

test("a request's arm kinds follow their names, and a request with no cut-down arm names the pinned commit as its candidate", () => {
  const base = 'b'.repeat(40);
  const field = (over) => {
    try {
      validateRequest({ ...request('s_' + '0'.repeat(16)), base_commit: base, ...over });
    } catch (e) {
      return e.code + ' ' + e.extra.field;
    }
    return null;
  };
  const controls = { candidate_commit: base, arms: [{ name: 'before', kind: 'target' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }], comparisons: [{ treatment: 'before', control: 'none', rule: 'superior', margin_points: 0, mdd_points: 25 }, { treatment: 'before', control: 'absent', rule: 'superior', margin_points: 0, mdd_points: 25 }] };
  expect(field({})).toBe(null);
  expect(field(controls)).toBe(null);
  expect(field({ ...controls, candidate_commit: 'a'.repeat(40) })).toBe('REQUEST_FIELD candidate_commit');
  // The kind decides which comparisons the opening rule applies to, so a cut-down
  // arm labelled a product, or a control labelled a target, is refused.
  expect(field({ arms: [{ name: 'before', kind: 'target' }, { name: 'after', kind: 'product' }] })).toBe('REQUEST_FIELD arms');
  expect(field({ ...controls, arms: [{ name: 'before', kind: 'target' }, { name: 'absent', kind: 'target' }, { name: 'none', kind: 'product' }] })).toBe('REQUEST_FIELD arms');
  expect(field({ ...controls, arms: [{ name: 'before', kind: 'product' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }] })).toBe('REQUEST_FIELD arms');
  expect(field({ arms: [{ name: 'before', kind: 'target' }, { name: 'after', kind: 'target' }, { name: 'told', kind: 'product' }] })).toBe('REQUEST_FIELD arms');
});

test('a new-skill request holds exactly the new copy and the two controls, names a candidate other than the base, and compares the copy with a control', () => {
  const base = 'b'.repeat(40);
  const fresh = {
    run: 'new-skill',
    candidate_commit: 'a'.repeat(40),
    arms: [{ name: 'new', kind: 'target' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }],
    comparisons: [{ treatment: 'new', control: 'none', rule: 'superior', margin_points: 0, mdd_points: 25 }, { treatment: 'new', control: 'absent', rule: 'superior', margin_points: 0, mdd_points: 25 }],
  };
  const field = (over) => {
    try {
      validateRequest({ ...request('s_' + '0'.repeat(16)), base_commit: base, ...fresh, ...over });
    } catch (e) {
      return e.code + ' ' + e.extra.field;
    }
    return null;
  };
  expect(field({})).toBe(null);
  expect(field({ arms: [...fresh.arms].reverse() })).toBe(null);
  expect(field({ run: 'new' })).toBe('REQUEST_FIELD run');
  expect(field({ run: null })).toBe('REQUEST_FIELD run');
  expect(field({ candidate_commit: base })).toBe('REQUEST_FIELD candidate_commit');
  expect(field({ arms: fresh.arms.slice(0, 2) })).toBe('REQUEST_FIELD arms');
  expect(field({ arms: [{ name: 'before', kind: 'target' }, ...fresh.arms.slice(1)] })).toBe('REQUEST_FIELD arms');
  expect(field({ arms: [...fresh.arms, { name: 'before', kind: 'target' }] })).toBe('REQUEST_FIELD arms');
  expect(field({ arms: [{ name: 'new', kind: 'product' }, ...fresh.arms.slice(1)] })).toBe('REQUEST_FIELD arms');
  expect(field({ comparisons: [{ ...fresh.comparisons[0], treatment: 'none', control: 'new' }] })).toBe('REQUEST_FIELD comparisons');
  expect(field({ comparisons: [{ ...fresh.comparisons[0], treatment: 'absent', control: 'none' }] })).toBe('REQUEST_FIELD comparisons');
  // Without run, a request behaves as before: a candidate other than the base
  // still needs an after arm.
  expect(field({ run: undefined, arms: [{ name: 'before', kind: 'target' }, ...fresh.arms.slice(1)], comparisons: [{ ...fresh.comparisons[0], treatment: 'before' }] })).toBe('REQUEST_FIELD candidate_commit');
  // Only a new-skill run may hold an arm named new, of either kind; run.mjs
  // refuses one before the bridge would.
  for (const kind of ['target', 'product']) expect(field({ run: undefined, candidate_commit: base, arms: [{ name: 'before', kind: 'target' }, { name: 'new', kind }], comparisons: [{ ...fresh.comparisons[0], treatment: 'before', control: 'new' }] })).toBe('REQUEST_FIELD arms');
});
