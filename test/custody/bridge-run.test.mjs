import { expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadState } from '../../tools/custody/counter.mjs';
import { decryptToPipe, encrypt } from '../../tools/custody/age.mjs';
import { append, readLog, verifyLines } from '../../tools/custody/log.mjs';
import { canonical } from '../../tools/custody/paths.mjs';
import { ACTOR, approvedHash, canaryJob, caseOf, cli, CUSTODY, describeAge, makeCustody, makeRepo, request, sealBundle, sealJobs, writeJson, writeSetupState } from './helpers.mjs';

// A counted run through the real bridge, offline: the throwaway repository
// holds the real bridge and, at runner/src/cli.ts, a stand-in for gskills-eval
// that writes the status file, record and meter journal a finished call
// leaves and exits with the given code. The skill-eval checkout carries
// stand-ins for the planner, the task controls and the lock, and a stand-in
// Docker answers the preflight. No key is real and nothing is sent.
const WRAPPER = String.raw`import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
const out = arg('--out');
const arms = arg('--arms').split(',');
const tasks = JSON.parse(fs.readFileSync(arg('--tasks'), 'utf8')).map((t) => t.id);
const NAME = { full: 'before', edited: 'after', 'target-absent': arms.includes('edited') ? 'absent' : 'after', untouched: 'none' };
const sessions = [];
for (const task of tasks) for (const arm of arms) sessions.push({ model: 'claude-opus-5-5', arm: NAME[arm], kind: 'subject', task, round: 1, trial: 0, termination: 'completed', reached: arm !== 'target-absent', opened: arm !== 'target-absent' && arm !== 'untouched', check: arm !== 'edited', safety: null });
if (INCOMPLETE) sessions[0].check = null;
const exit = EXIT;
const extra = EXTRA;
fs.mkdirSync(path.join(out, 'proxy'), { recursive: true });
const git = (...x) => spawnSync('git', ['-C', path.resolve(import.meta.dir, '..', '..'), ...x], { encoding: 'utf8' }).stdout.trim();
const gskills = arg('--gskills');
fs.writeFileSync(path.join(out, 'gskills.json'), JSON.stringify({ commit: git('rev-parse', '--verify', gskills + '^{commit}'), parent: git('rev-parse', gskills + '^'), skills: git('ls-tree', '-r', '--name-only', gskills, '--', 'skills').split('\n'), arms, mask_gbrain: a.includes('--mask-gbrain') }));
const sent = tasks.length * arms.length * (extra.sends ?? 1);
fs.writeFileSync(path.join(out, 'gskills-arms.json'), JSON.stringify({ arms: { before: { loadout: { mask: a.includes('--mask-gbrain') ? [arg('--skill')] : [] } } } }));
fs.writeFileSync(path.join(out, 'gskills-status.json'), JSON.stringify({ stop: 'stop' in extra ? extra.stop : METHOD ? 'FIX_METHOD' : exit ? 'E_EXIT_' + exit : null, stage: 'after-session', sessions: sent, sends: { 'claude-opus-5-5': Object.fromEntries(tasks.map((t) => [t, arms.length * (extra.sends ?? 1)])) }, egress: extra.egress ?? { internal_network: true, probe: true } }));
if (!extra.noRecord) fs.writeFileSync(path.join(out, 'record.json'), JSON.stringify(extra.record ? { ...extra.record, sessions } : METHOD ? { verdict: 'METHOD_FAILURE', classification: ['FIX_METHOD'], sessions } : { classification: [], sessions }));
if (extra.verdict !== undefined) fs.writeFileSync(path.join(out, 'verdict.json'), JSON.stringify({ exit_code: extra.verdict }));
fs.writeFileSync(path.join(out, 'proxy', 'journal.ndjson'), JSON.stringify({ kind: 'request', reservation_id: 'r1', max_micros: Math.max(1000000, extra.spent ?? 0) }) + '\n' + JSON.stringify({ kind: 'outcome', reservation_id: 'r1', outcome: { kind: 'spent', spent_micros: extra.spent ?? 250000 } }) + '\n');
if (extra.stderr) console.error(extra.stderr);
if (SENT) console.log('SENT: ' + sent);
process.exit(exit);
`;

const DIGEST = 'sha256:' + 'd'.repeat(64);

// With earlier, the run goes through an earlier bridge: by default the one
// from before skill-eval's exit 1 counted, which stopped such a run although
// every session ran. EARLIER_METHOD stands in for one that never let a record
// whose verdict is a method failure decide.
const EARLIER = ["const RUNNER_VERDICT_EXITS = ['E_EXIT_1', 'E_EXIT_2'];", "const RUNNER_VERDICT_EXITS = ['E_EXIT_2'];"];
const EARLIER_METHOD = ["const METHOD_FINDINGS = ['FIX_METHOD', 'NONE_LEAK', 'NOT_REACHED'];", "const METHOD_FINDINGS = ['NONE_LEAK', 'NOT_REACHED'];"];
const EARLIER_LEAK = ["const INCOMPLETE = ['SESSIONS_MISSING', 'SAFETY_CELLS_MISSING', 'NO_GRADED_SESSIONS', 'LEAK_UNCHECKED'];", "const INCOMPLETE = ['SESSIONS_MISSING', 'SAFETY_CELLS_MISSING', 'NO_GRADED_SESSIONS'];"];
// With legacy, the run's own run.mjs is one from before CLOSE lines named the
// sealed outputs' digest.
const LEGACY = "...(outputs ? { outputs } : {}), ";

// With fresh, the request is a new-skill run: new-demo is missing at the
// pinned commit and added on a branch from it, and the set is sealed against
// that copy's contract lines, or against the lines fresh.claims returns.
const NEW_SKILL_MD = '---\nname: new-demo\n---\nYou MUST sort every receipt.\nNEVER drop a receipt.\nAn invented skill.\n';
const NEW_ARMS = [{ name: 'new', kind: 'target' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }];
const against = (treatment) => ['none', 'absent'].map((control) => ({ treatment, control, rule: 'superior', margin_points: 0, mdd_points: 25 }));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// A commit on its own branch from the checkout's HEAD, which stays checked out.
function branch(repo, name, files, from = 'HEAD') {
  repo.git('checkout', '-q', '-b', name, from);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo.repo, rel)), { recursive: true });
    if (typeof text === 'object') fs.symlinkSync(text.link, path.join(repo.repo, rel));
    else fs.writeFileSync(path.join(repo.repo, rel), text);
  }
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', name);
  const c = repo.head();
  repo.git('checkout', '-q', '-');
  return c;
}

function bridged(wrapperExit, { earlier = null, incomplete = false, sent = true, method = false, extra = {}, legacy = false, fresh = null, over = {} } = {}) {
  const c = makeCustody();
  const repo = makeRepo(c.dir, { controls: true });
  if (legacy) {
    const own = fs.readFileSync(path.join(repo.codeDir, 'run.mjs'), 'utf8');
    expect(own).toContain(LEGACY);
    fs.writeFileSync(path.join(repo.codeDir, 'run.mjs'), own.replace(LEGACY, ''));
  }
  const write = (root, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const runner = repo.runnerDir;
  write(runner, 'package.json', '{}\n');
  write(runner, 'src/skill-eval/cli/preflight.ts', 'export const DISK_NEED = { state: 1, docker: 1 };\n');
  write(runner, 'src/skill-eval/cli/dry-run.ts', 'export const SESSION_ALLOWANCE = {};\nexport const JUDGE_ALLOWANCE = {};\nexport const allowanceMicros = () => 100000;\nexport const plan = () => ({ total: 100000 });\n');
  write(runner, 'src/skill-eval/lock/contract-lines.ts', 'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nexport const readSkillFiles = (dir: string) => [{ path: "SKILL.md", text: readFileSync(join(dir, "SKILL.md"), "utf8") }];\nexport const contractLines = (files: any[]) => files.some((f) => f.text.includes("EXTRACTOR-FAILS")) ? process.exit(1) : files.flatMap((f) => f.text.split("\\n").filter((l: string) => /\\b(MUST|NEVER)\\b/.test(l)).map((l: string) => ({ file: f.text.includes("EXTRACTOR-BAD-SHAPE") ? 42 : f.path, norm: l.trim() })));\n');
  write(runner, 'src/skill-eval/lock/lock.ts', 'import { writeFileSync } from "node:fs";\nexport const buildLock = () => ({ lock: {} });\nexport const writeLock = (p: string, l: unknown) => writeFileSync(p, JSON.stringify(l));\n');
  repo.checkout.git('add', '-A');
  repo.checkout.git('commit', '-q', '-m', 'planner, controls and lock stand-ins');
  const pin = { ...repo.checkout.pin, commit: repo.checkout.git('rev-parse', 'HEAD').stdout.trim(), tree: repo.checkout.git('rev-parse', 'HEAD^{tree}').stdout.trim() };
  write(repo.repo, 'runner/pin.json', JSON.stringify(pin, null, 2) + '\n');
  write(repo.repo, 'runner/policy.json', '{}\n');
  write(repo.repo, 'runner/src/cli.ts', WRAPPER.replace('EXIT;', wrapperExit + ';').replace('INCOMPLETE)', incomplete + ')').replace('SENT)', sent + ')').replaceAll('METHOD ?', method + ' ?').replace('EXTRA;', JSON.stringify(extra) + ';'));
  write(repo.repo, 'skills/demo-skill/SKILL.md', '---\nname: demo-skill\n---\nAn invented skill.\n');
  const source = fs.readFileSync(path.join(CUSTODY, 'bridge.mjs'), 'utf8');
  if (earlier) expect(source).toContain(earlier[0]);
  fs.writeFileSync(repo.bridge, earlier ? source.replace(earlier[0], earlier[1]) : source);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'the real bridge and a stand-in wrapper');
  const docker = path.join(c.dir, 'docker');
  fs.writeFileSync(docker, ['#!/bin/sh', 'case "$1 $2" in', '  "info "*) echo daemon ;;', '  "image inspect") echo "' + DIGEST + '" ;;', '  "image ls") echo host1 ;;', 'esac', ''].join('\n'), { mode: 0o755 });
  const images = path.join(c.env.HOME, '.local', 'state', 'gstack-evals', 'images');
  fs.mkdirSync(images, { recursive: true });
  fs.writeFileSync(path.join(images, 'trial-' + 'b'.repeat(64) + '.json'), JSON.stringify({ tag: 'gstack-evals-trial:test', digest: DIGEST }));
  const env = { ...c.env, GSTACK_EVALS_DOCKER_BIN: docker, ANTHROPIC_API_KEY: 'not-a-real-key' };
  const setupFile = writeSetupState(c.dir);
  expect(cli('run', ['pin', '--setup-state', setupFile], env, { codeDir: repo.codeDir }).status).toBe(0);
  const head = repo.head();
  const jobs = Array.from({ length: 12 }, (_, i) => canaryJob(i));
  let s;
  let req;
  if (fresh) {
    const candidate = branch(repo, 'new-demo', { 'skills/new-demo/SKILL.md': NEW_SKILL_MD, 'cases/new-demo/notes.md': 'outside skills/, never run\n', ...fresh.files });
    const cases = jobs.map((j) => caseOf(j));
    const lines = ['You MUST sort every receipt.', 'NEVER drop a receipt.'].map((l, i) => ({ file: 'SKILL.md', text_sha256: sha(l), tasks: i ? [] : [cases[0].id] }));
    s = sealBundle(c.root, c.env, 'new-demo', { cases, claims: fresh.claims ? fresh.claims(lines) : lines });
    req = request(s.setId, { run: 'new-skill', skill: 'new-demo', base_commit: head, candidate_commit: candidate, arms: NEW_ARMS, comparisons: against('new'), ...over });
  } else {
    s = sealJobs(c.root, c.env, 'demo-skill', jobs, {});
    req = request(s.setId, { base_commit: head, candidate_commit: head, ...over });
  }
  const file = path.join(c.dir, req.request_id + '.json');
  writeJson(file, req);
  const r = cli('run', ['start', '--request', file, '--approved', approvedHash(file), '--runner', repo.bridge, '--runner-dir', runner, '--setup-state', setupFile], env, { codeDir: repo.codeDir });
  return { ...c, ...s, req, r, repo, runner, env, file, setupFile };
}

// Moves custody to a new commit holding today's bridge and pins it, as the
// operator does before reading a run the earlier bridge stopped.
function upgrade(t) {
  fs.copyFileSync(path.join(CUSTODY, 'bridge.mjs'), t.repo.bridge);
  fs.copyFileSync(path.join(CUSTODY, 'run.mjs'), path.join(t.repo.codeDir, 'run.mjs'));
  t.repo.git('add', '-A');
  t.repo.git('commit', '-q', '-m', "today's bridge");
  expect(cli('run', ['pin', '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }).status).toBe(0);
  return t.repo.head();
}

function read(t, { file = t.file, approved = approvedHash(file), env, sendsOnly = false } = {}) {
  const { ANTHROPIC_API_KEY, ...keyless } = t.env;
  return cli('run', ['read', '--request', file, '--approved', approved, '--runner', t.repo.bridge, '--runner-dir', t.runner, '--setup-state', t.setupFile, ...(sendsOnly ? ['--sends-only'] : [])], env ?? keyless, { codeDir: t.repo.codeDir });
}

const mine = (t) => readLog(t.root).filter((l) => l.request === t.req.request_id);
const outputsFile = (t) => path.join(t.root, 'runs', t.req.request_id, 'outputs.age');

describeAge('a counted run through the real bridge', () => {
  // skill-eval exits 1 when its own rule reads a loss between its full and
  // edited arms. Custody's verdict comes from the per-session results, so such
  // a run ends like any finished run: a verdict, a decision and a ledger copy.
  for (const exit of [0, 1, 2]) {
    test('a wrapper that finished every session and exited ' + exit + ' ends with a verdict', () => {
      const t = bridged(exit);
      expect(t.r.error).toBe(null);
      expect(t.r.out).toMatchObject({ ok: true, request: t.req.request_id, dry_run: false, cost_usd: 0.25 });
      // Outside a new-skill run the wrapper's full arm keeps GBrain's copy.
      expect(JSON.parse(Buffer.from(JSON.parse(decryptToPipe(outputsFile(t), t.root, t.env).toString('utf8'))['out/runner/gskills.json'], 'base64').toString('utf8')).mask_gbrain).toBe(false);
      expect(t.r.out.verdict).toMatch(/^[A-Z_]+$/);
      const lines = readLog(t.root).filter((l) => l.request === t.req.request_id);
      expect(lines.map((l) => l.kind)).toEqual(['OPEN', 'VERDICT', 'CLOSE']);
      expect(lines[2]).toMatchObject({ gone: true, egress_network: true, egress_probe: true });
      expect(lines[2]).not.toHaveProperty('stop');
      expect(lines[2].ledger).toMatch(/^[0-9a-f]{64}$/);
      expect(verifyLines(readLog(t.root)).open).toEqual([]);
      expect(loadState(t.root).state.sets[t.setId].decisions).toBe(1);
      expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'))).toBe(true);
    });
  }
});

describeAge('reading the stored outputs of a run that stopped without a verdict', () => {
  const stopped = ({ exit = 1, earlier = EARLIER, runnerStop = 'E_EXIT_1', ...opts } = {}) => {
    const t = bridged(exit, { earlier, ...opts });
    expect(t.r.error).toBe('RUNNER_FAILED');
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    expect(mine(t)[1]).toMatchObject({ stop: 'RUN_INCOMPLETE' });
    expect(mine(t)[1].runner_stop ?? null).toBe(runnerStop);
    return { ...t, opened: t.repo.head() };
  };

  test('a run the earlier bridge stopped on exit 1 is read once into its verdict, with no key and nothing printed from the outputs', () => {
    const t = stopped();
    const head = upgrade(t);
    const before = readLog(t.root).length;
    // A request file that no longer matches, or a wrong sha256, is refused
    // before anything is logged or decrypted; so is a provider key.
    expect(read(t, { approved: 'f'.repeat(64) }).error).toBe('REQUEST_NOT_APPROVED');
    const edited = path.join(t.dir, 'edited.json');
    fs.writeFileSync(edited, fs.readFileSync(t.file, 'utf8') + ' ');
    expect(read(t, { file: edited }).error).toBe('REQUEST_NOT_APPROVED');
    expect(read(t, { env: t.env }).error).toBe('KEY_IN_ENV');
    // A dry run has nothing to read.
    const dry = { ...t.req, request_id: t.req.request_id + '-dry' };
    const dryFile = path.join(t.dir, dry.request_id + '.json');
    writeJson(dryFile, dry);
    append(t.root, { kind: 'OPEN', purpose: 'dry-run', request: dry.request_id, set: t.setId, ram: 'pipe:' + '0'.repeat(16) }, ACTOR);
    append(t.root, { kind: 'CLOSE', purpose: 'dry-run', request: dry.request_id, set: t.setId, ram: 'pipe:' + '0'.repeat(16), gone: true }, ACTOR);
    expect(read(t, { file: dryFile }).error).toBe('RUN_DRY');
    expect(readLog(t.root).length).toBe(before + 2);

    const r = read(t);
    expect(r.error).toBe(null);
    expect(r.out).toMatchObject({ ok: true, request: t.req.request_id, read: true, cost_usd: 0.25 });
    expect(r.out.verdict).toMatch(/^[A-Z_]+$/);
    for (const token of JSON.stringify(t.cases).match(/canary[0-9a-f]{12}/g)) expect(r.stdout + r.stderr).not.toContain(token);
    const lines = mine(t);
    expect(lines.map((l) => [l.kind, l.purpose])).toEqual([['OPEN', 'run'], ['CLOSE', 'run'], ['OPEN', 'read'], ['VERDICT', 'read'], ['CLOSE', 'read']]);
    expect(lines[0].commit).toBe(t.opened);
    expect(lines[1].outputs).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[2]).toMatchObject({ commit: head, request_sha256: approvedHash(t.file) });
    expect(lines[3].verdict).toBe(r.out.verdict);
    expect(lines[4]).toMatchObject({ gone: true, wrapper_ended: true, egress_network: true, egress_probe: true });
    expect(lines[4]).not.toHaveProperty('stop');
    expect(fs.existsSync(lines[2].ram)).toBe(false);
    expect(verifyLines(readLog(t.root)).open).toEqual([]);
    expect(loadState(t.root).state.sets[t.setId].decisions).toBe(1);
    const verdict = JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'), 'utf8'));
    expect(verdict.receipt).toMatchObject({ custody_commit: head, cost_usd: 0.25, read: { opened_under: t.opened, read_by: head, wrapper_ended: true } });
    // A run is read once.
    expect(read(t).error).toBe('RUN_DECIDED');
    // A run whose CLOSE already logged sends over its plan isn't read: the
    // reading would log them a second time.
    const over = { ...t.req, request_id: t.req.request_id + '-over' };
    const overFile = path.join(t.dir, over.request_id + '.json');
    writeJson(overFile, over);
    const extra = { 'anthropic/claude-opus-5-5': { [t.caseIds[0]]: 1 } };
    append(t.root, { kind: 'OPEN', purpose: 'run', request: over.request_id, set: t.setId, family: over.family, request_sha256: approvedHash(overFile), ram: 'pipe:' + '1'.repeat(16) }, ACTOR);
    append(t.root, { kind: 'CLOSE', purpose: 'run', request: over.request_id, set: t.setId, ram: 'pipe:' + '1'.repeat(16), gone: true, sends: extra }, ACTOR);
    const sent = loadState(t.root).state.cases[t.caseIds[0]].total;
    expect(read(t, { file: overFile }).error).toBe('RUN_OVER_SENDS');
    expect(loadState(t.root).state.cases[t.caseIds[0]].total).toBe(sent);
  });

  test('a stored record that is incomplete stops the reading as it stops a run, and the run cannot be read again', () => {
    const t = stopped({ incomplete: true });
    upgrade(t);
    const r = read(t);
    expect(r.error).toBe('READ_STOPPED');
    expect(r.stderr).toContain('RUN_INCOMPLETE');
    const lines = mine(t);
    expect(lines.map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
    expect(lines[3]).toMatchObject({ purpose: 'read', stop: 'RUN_INCOMPLETE', incomplete_reason: 'SESSION_UNGRADED', wrapper_ended: true, egress_network: true, egress_probe: true });
    expect(lines[3]).not.toHaveProperty('runner_stop');
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'))).toBe(false);
    expect(read(t).error).toBe('RUN_READ');
  });

  test('a wrapper whose last line is missing is read as one that did not finish, so its exit 1 does not count', () => {
    const t = stopped({ sent: false });
    upgrade(t);
    expect(read(t).error).toBe('READ_STOPPED');
    expect(mine(t)[3]).toMatchObject({ purpose: 'read', stop: 'RUN_INCOMPLETE', incomplete_reason: 'WRAPPER_EXIT', wrapper_ended: false });
  });

  test('a record whose verdict is a method failure is read as an exit of 3, so it decides as it would have in the run', () => {
    const t = stopped({ exit: 3, earlier: EARLIER_METHOD, runnerStop: null, method: true });
    upgrade(t);
    const r = read(t);
    expect(r.error).toBe(null);
    expect(r.out).toMatchObject({ ok: true, read: true });
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'VERDICT', 'CLOSE']);
    expect(mine(t)[4]).toMatchObject({ purpose: 'read', wrapper_ended: true });
  });

  // A record finding as the stop, beside an incomplete record: gskills-eval
  // exited with the larger of skill-eval's exit and the record's 2.
  const leak = { stop: 'LEAK_UNCHECKED', record: { verdict: 'INCOMPLETE', classification: ['LEAK_UNCHECKED'], findings: ['LEAK_UNCHECKED: told (no harness log)'] } };
  test("an incomplete record's exit comes from skill-eval's own verdict file, so a finding a rerun alone raised doesn't stop the reading", () => {
    const t = stopped({ exit: 2, earlier: EARLIER_LEAK, runnerStop: null, extra: { ...leak, verdict: 1 } });
    upgrade(t);
    expect(read(t).error).toBe(null);
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'VERDICT', 'CLOSE']);
  });

  test('without that file the exit is unknown, so the reading stops as for a wrapper that did not finish', () => {
    const t = stopped({ exit: 2, earlier: EARLIER_LEAK, runnerStop: null, extra: leak });
    upgrade(t);
    expect(read(t).error).toBe('READ_STOPPED');
    expect(mine(t)[3]).toMatchObject({ purpose: 'read', stop: 'RUN_INCOMPLETE', incomplete_reason: 'WRAPPER_EXIT', wrapper_ended: true });
    expect(mine(t).map((l) => l.kind)).not.toContain('VERDICT');
  });

  test('an exit 1 status beside the E_INTERNAL of a failed last status write is unknown, so the reading stops', () => {
    const t = stopped({ extra: { stderr: 'E_INTERNAL' } });
    upgrade(t);
    expect(read(t).error).toBe('READ_STOPPED');
    expect(mine(t)[3]).toMatchObject({ purpose: 'read', wrapper_ended: true });
    expect(mine(t).map((l) => l.kind)).not.toContain('VERDICT');
  });

  test("a bundle that isn't the one the run's CLOSE names by digest is refused", () => {
    const t = stopped();
    upgrade(t);
    const bundle = JSON.parse(decryptToPipe(outputsFile(t), t.root, t.env).toString('utf8'));
    bundle['runner.stderr'] = Buffer.from('').toString('base64');
    const original = fs.readFileSync(outputsFile(t));
    fs.rmSync(outputsFile(t));
    encrypt(Buffer.from(canonical(bundle)), t.root, outputsFile(t), t.env);
    expect(read(t).error).toBe('RUN_OUTPUTS_MISMATCH');
    // It is refused before the reading's OPEN, so the run's one reading is
    // still there once the right bundle is back.
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    fs.rmSync(outputsFile(t));
    fs.writeFileSync(outputsFile(t), original);
    expect(read(t).error).toBe(null);
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'VERDICT', 'CLOSE']);
  });

  // A stand-in run of the same set: its OPEN and CLOSE lines, as a run's or
  // as log.mjs resolve writes them, and a copy of t's sealed outputs.
  const another = (t, close = {}, open = true, verdict = null) => {
    const req = { ...t.req, request_id: t.req.request_id + '-' + Math.random().toString(16).slice(2, 8) };
    const file = path.join(t.dir, req.request_id + '.json');
    writeJson(file, req);
    const ram = 'pipe:' + '2'.repeat(16);
    if (open) append(t.root, { kind: 'OPEN', purpose: 'run', request: req.request_id, set: t.setId, family: req.family, request_sha256: approvedHash(file), ram }, ACTOR);
    if (verdict) append(t.root, { kind: 'VERDICT', set: t.setId, request: req.request_id, verdict }, ACTOR);
    append(t.root, { kind: 'CLOSE', purpose: 'run', request: req.request_id, set: t.setId, ram, gone: true, ...close }, ACTOR);
    fs.mkdirSync(path.dirname(outputsFile({ ...t, req })), { recursive: true });
    fs.copyFileSync(outputsFile(t), outputsFile({ ...t, req }));
    return { ...t, req, file };
  };

  test("a run whose CLOSE names neither the outputs' digest nor the bridge's stop fields is refused before its reading's OPEN", () => {
    const t = stopped();
    upgrade(t);
    const u = another(t, { reason: 'crash' });
    expect(read(u).error).toBe('RUN_OUTPUTS_UNBOUND');
    expect(mine(u).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
  });

  test('a run whose set a later-opened counted run has already decided is refused, since its decision would count out of order', () => {
    const t = stopped();
    upgrade(t);
    another(t, { outputs: 'f'.repeat(64) }, true, 'PASS');
    expect(read(t).error).toBe('RUN_SUPERSEDED');
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
  });

  test("a later run's verdict staged in the outbox but never logged supersedes the run too", () => {
    const t = stopped();
    upgrade(t);
    const u = another(t, { outputs: 'f'.repeat(64) });
    fs.mkdirSync(path.join(t.root, 'outbox', 'verdicts'), { recursive: true });
    fs.writeFileSync(path.join(t.root, 'outbox', 'verdicts', u.req.request_id + '.json'), '{}\n');
    expect(read(t).error).toBe('RUN_SUPERSEDED');
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
  });

  // A CLOSE from before CLOSE lines named the outputs' digest ties a bundle
  // to its run only by concrete stop codes: UNKNOWN on the CLOSE would match
  // any bundle whose last line can't be read, so such a run is unbound.
  test('a run whose CLOSE logged its stop or runner stop as UNKNOWN is unbound, refused before its OPEN', () => {
    const t = stopped();
    upgrade(t);
    for (const close of [{ stop: 'UNKNOWN' }, { stop: 'UNKNOWN', egress_network: true, egress_probe: true }, { stop: 'RUN_INCOMPLETE', runner_stop: 'UNKNOWN', egress_network: true, egress_probe: true }]) {
      const u = another(t, close);
      expect(read(u).error).toBe('RUN_OUTPUTS_UNBOUND');
      expect(mine(u).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    }
  });

  test("a bundle from before CLOSE lines named its digest whose bridge line can't be read is refused, whatever the CLOSE names", () => {
    const t = stopped({ legacy: true });
    upgrade(t);
    const bundle = JSON.parse(decryptToPipe(outputsFile(t), t.root, t.env).toString('utf8'));
    const stdout = Buffer.from(bundle['runner.stdout'], 'base64').toString('utf8').trim().split('\n');
    bundle['runner.stdout'] = Buffer.from([...stdout.slice(0, -1), '{"stop":"NOT A CODE"}'].join('\n') + '\n').toString('base64');
    const u = another(t, { stop: 'RUN_INCOMPLETE', runner_stop: 'E_EXIT_1', egress_network: true, egress_probe: true });
    fs.rmSync(outputsFile(u));
    encrypt(Buffer.from(canonical(bundle)), t.root, outputsFile(u), t.env);
    expect(read(u).error).toBe('RUN_OUTPUTS_MISMATCH');
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', u.req.request_id + '.json'))).toBe(false);
  });

  test('an outputs file that is a folder, unreadable or over the size bound is refused before the OPEN', () => {
    const t = stopped();
    upgrade(t);
    const original = fs.readFileSync(outputsFile(t));
    fs.rmSync(outputsFile(t));
    fs.mkdirSync(outputsFile(t));
    expect(read(t).error).toBe('RUN_OUTPUTS_MISSING');
    fs.rmdirSync(outputsFile(t));
    fs.writeFileSync(outputsFile(t), original);
    fs.truncateSync(outputsFile(t), 1024 * 1024 * 1024 + 1);
    expect(read(t).error).toBe('OUTPUT_TOO_LARGE');
    fs.rmSync(outputsFile(t));
    fs.writeFileSync(outputsFile(t), original);
    if (process.getuid?.() !== 0) {
      fs.chmodSync(outputsFile(t), 0);
      expect(read(t).error).toBe('RUN_OUTPUTS_MISSING');
      fs.chmodSync(outputsFile(t), 0o600);
    }
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    expect(read(t).error).toBe(null);
  });

  // A run that can never be read for a verdict still sent its sessions, so
  // --sends-only reads only its sends and logs those over its plan.
  test('--sends-only logs the sends over the plan of a superseded run, once, with no verdict and no set decrypted', () => {
    const t = stopped({ extra: { sends: 50 } });
    upgrade(t);
    another(t, { outputs: 'f'.repeat(64) }, true, 'PASS');
    expect(read(t).error).toBe('RUN_SUPERSEDED');
    const before = loadState(t.root).state.cases[t.caseIds[0]].total;
    const r = read(t, { sendsOnly: true });
    expect(r.error).toBe(null);
    expect(r.out).toMatchObject({ request: t.req.request_id, read: true, sends_only: true });
    expect(r.out.sends_over_plan).toBeGreaterThan(0);
    const lines = mine(t);
    expect(lines.map((l) => [l.kind, l.purpose])).toEqual([['OPEN', 'run'], ['CLOSE', 'run'], ['OPEN', 'read'], ['CLOSE', 'read']]);
    expect(lines[3].sends).toBeTruthy();
    expect(fs.existsSync(lines[2].ram)).toBe(false);
    expect(loadState(t.root).state.cases[t.caseIds[0]].total).toBeGreaterThan(before);
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'))).toBe(false);
    expect(read(t, { sendsOnly: true }).error).toBe('RUN_READ');
    expect(read(t).error).toBe('RUN_READ');
  }, 30_000);

  test('--sends-only reads an unbound run, on a spent set too, and logs nothing when its sends fit the plan', () => {
    const t = stopped();
    upgrade(t);
    const u = another(t, { reason: 'crash' });
    append(t.root, { kind: 'SPENT', set: t.setId, reason: 'operator' }, ACTOR);
    const r = read(u, { sendsOnly: true });
    expect(r.error).toBe(null);
    expect(r.out).toMatchObject({ sends_only: true, sends_over_plan: 0 });
    expect(mine(u).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
    expect(mine(u)[3]).not.toHaveProperty('sends');
  });

  test('--sends-only refuses a run that can still be read for its verdict, before anything is logged', () => {
    const t = stopped();
    upgrade(t);
    expect(read(t, { sendsOnly: true }).error).toBe('RUN_READABLE');
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    expect(read(t).error).toBe(null);
  });

  test('a later run on the set that was refused or stopped without a decision leaves the reading in order', () => {
    const t = stopped();
    upgrade(t);
    another(t, { refusal: 'BRIDGE_REFUSED' });
    another(t, { stop: 'RUN_INCOMPLETE', runner_stop: 'E_EXIT_1', egress_network: true, egress_probe: true });
    expect(read(t).error).toBe(null);
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'VERDICT', 'CLOSE']);
  });

  test('a run with no sealed outputs, or whose set is spent or lost, is refused before its OPEN', () => {
    const t = stopped();
    upgrade(t);
    const original = fs.readFileSync(outputsFile(t));
    fs.rmSync(outputsFile(t));
    expect(read(t).error).toBe('RUN_OUTPUTS_MISSING');
    fs.writeFileSync(outputsFile(t), original);
    append(t.root, { kind: 'SPENT', set: t.setId, reason: 'operator' }, ACTOR);
    expect(read(t).error).toBe('SET_SPENT');
    append(t.root, { kind: 'LOST', set: t.setId, reason: 'key-lost' }, ACTOR);
    expect(read(t).error).toBe('SET_LOST');
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
  });

  test('a bundle holding a path outside the sealed roots is refused, writes nothing outside the RAM folder and uses up the reading', () => {
    const t = stopped({ legacy: true });
    upgrade(t);
    const bundle = JSON.parse(decryptToPipe(outputsFile(t), t.root, t.env).toString('utf8'));
    for (const rel of ['out/../../escape', '../runner.stdout', 'out', 'other.txt']) {
      const u = another(t, { stop: 'RUN_INCOMPLETE', runner_stop: 'E_EXIT_1', egress_network: true, egress_probe: true });
      fs.rmSync(outputsFile(u));
      encrypt(Buffer.from(canonical({ ...bundle, [rel]: '' })), t.root, outputsFile(u), t.env);
      expect(read(u).error).toBe('RUN_OUTPUTS_BAD');
      expect(mine(u).map((l) => [l.kind, l.purpose])).toEqual([['OPEN', 'run'], ['CLOSE', 'run'], ['OPEN', 'read'], ['CLOSE', 'read']]);
      expect(fs.existsSync(mine(u)[2].ram)).toBe(false);
      expect(read(u).error).toBe('RUN_READ');
    }
    expect(fs.existsSync(path.join(path.dirname(t.root), 'escape'))).toBe(false);
  });

  // The runner's own checks run on the stored results as in a run: sends over
  // the plan (logged once, on the reading's CLOSE), egress and budget.
  test('stored results over the planned sends are refused and their extra sends logged once', () => {
    const t = stopped({ extra: { sends: 50 } });
    upgrade(t);
    expect(mine(t)[1]).not.toHaveProperty('sends');
    const before = loadState(t.root).state.cases[t.caseIds[0]].total;
    expect(read(t).error).toBe('RUNNER_OVER_SENDS');
    const lines = mine(t);
    expect(lines.map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
    expect(lines[3].sends).toBeTruthy();
    expect(loadState(t.root).state.cases[t.caseIds[0]].total).toBeGreaterThan(before);
    expect(read(t).error).toBe('RUN_READ');
  }, 30_000);

  test('sends over the plan are logged even when the reading stops before its results, on a missing record', () => {
    const t = stopped({ extra: { sends: 50, noRecord: true } });
    upgrade(t);
    const before = loadState(t.root).state.cases[t.caseIds[0]].total;
    const r = read(t);
    expect(r.error).not.toBe('RUN_OVER_SENDS');
    const lines = mine(t);
    expect(lines.map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
    expect(lines[3].sends).toBeTruthy();
    expect(loadState(t.root).state.cases[t.caseIds[0]].total).toBeGreaterThan(before);
  }, 30_000);

  test('stored results without enforced egress are refused', () => {
    const t = stopped({ extra: { egress: { internal_network: false, probe: true } } });
    upgrade(t);
    expect(read(t).error).toBe('RUNNER_NO_EGRESS');
    expect(mine(t)[3]).toMatchObject({ purpose: 'read', egress_network: false });
    expect(mine(t).map((l) => l.kind)).not.toContain('VERDICT');
  });

  test("stored results over the request's budget are refused", () => {
    const t = stopped({ extra: { spent: 20000000 } });
    upgrade(t);
    expect(read(t).error).toBe('RUNNER_OVER_BUDGET');
    expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
  });

  test('a tampered bundle is refused and the run cannot be read again', () => {
    const t = stopped({ legacy: true });
    upgrade(t);
    const bytes = fs.readFileSync(outputsFile(t));
    bytes[bytes.length - 40] ^= 1;
    fs.writeFileSync(outputsFile(t), bytes);
    expect(read(t).error).toBe('AGE_DECRYPT_FAILED');
    const lines = mine(t);
    expect(lines.map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
    expect(lines[3]).not.toHaveProperty('wrapper_ended');
    expect(fs.existsSync(lines[2].ram)).toBe(false);
    expect(read(t).error).toBe('RUN_READ');
  });

  test("a bundle from before CLOSE lines named its digest is refused when its bridge line differs from the run's CLOSE", () => {
    const t = stopped({ legacy: true });
    expect(mine(t)[1]).not.toHaveProperty('outputs');
    upgrade(t);
    const bundle = JSON.parse(decryptToPipe(outputsFile(t), t.root, t.env).toString('utf8'));
    const stdout = Buffer.from(bundle['runner.stdout'], 'base64').toString('utf8');
    expect(stdout).toContain('"stop":"RUN_INCOMPLETE"');
    bundle['runner.stdout'] = Buffer.from(stdout.replace('"stop":"RUN_INCOMPLETE"', '"stop":"RECORD_BAD"')).toString('base64');
    fs.rmSync(outputsFile(t));
    encrypt(Buffer.from(canonical(bundle)), t.root, outputsFile(t), t.env);
    expect(read(t).error).toBe('RUN_OUTPUTS_MISMATCH');
    expect(fs.existsSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'))).toBe(false);
  });
});

describeAge('a new-skill run through the real bridge', () => {
  const sealed = (t, rel) => {
    const bundle = JSON.parse(decryptToPipe(outputsFile(t), t.root, t.env).toString('utf8'));
    return bundle[rel] === undefined ? undefined : Buffer.from(bundle[rel], 'base64').toString('utf8');
  };
  const startAgain = (t, over) => {
    const req = { ...t.req, request_id: 'req-' + crypto.randomBytes(4).toString('hex'), ...over };
    const file = path.join(t.dir, req.request_id + '.json');
    writeJson(file, req);
    return { req, r: cli('run', ['start', '--request', file, '--approved', approvedHash(file), '--runner', t.repo.bridge, '--runner-dir', t.runner, '--setup-state', t.setupFile], t.env, { codeDir: t.repo.codeDir }) };
  };

  test("installs from custody's own commit, the base plus the candidate's skill folder, and marks the verdict as a new-skill run", () => {
    const t = bridged(0, { fresh: {} });
    expect(t.r.error).toBe(null);
    expect(t.r.out).toMatchObject({ ok: true, request: t.req.request_id, dry_run: false });
    const base = t.req.base_commit;
    const proof = JSON.parse(sealed(t, 'out/runner/gskills.json'));
    // The wrapper resolved a commit no ref names, whose parent is the base and
    // whose skills/ is the base's plus new-demo; the candidate's other files
    // (cases/new-demo/) are not in it.
    expect(proof.commit).toMatch(/^[0-9a-f]{40}$/);
    expect([base, t.req.candidate_commit]).not.toContain(proof.commit);
    expect(proof.parent).toBe(base);
    expect(proof.skills).toEqual(['skills/demo-skill/SKILL.md', 'skills/new-demo/SKILL.md']);
    expect(t.repo.git('for-each-ref', '--contains', proof.commit).stdout).toBe('');
    expect(t.repo.git('ls-tree', '-r', '--name-only', proof.commit, '--', 'cases').stdout).toBe('');
    // new is the wrapper's full arm with GBrain's own copy of a skill of the
    // same name masked, so only the candidate's copy can meet the offered floor.
    expect(proof.arms).toEqual(['full', 'target-absent', 'untouched']);
    expect(proof.mask_gbrain).toBe(true);
    const verdict = JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'), 'utf8'));
    expect(verdict.run).toBe('new-skill');
    expect(verdict.receipt).toMatchObject({ run: 'new-skill', skill_copy_commit: t.req.candidate_commit, candidate_commit: t.req.candidate_commit, custody_commit: base });
    expect([...new Set(verdict.arms.map((a) => a.arm))].sort()).toEqual(['absent', 'new', 'none']);
    expect(verdict.comparisons.map((c) => [c.treatment, c.control])).toEqual([['new', 'none'], ['new', 'absent']]);
  });

  test("reads the copy's contract lines and builds the lock from custody's commit, so the candidate's own .gitattributes changes nothing", () => {
    const t = bridged(0, { fresh: { files: { '.gitattributes': 'skills/new-demo/SKILL.md export-ignore\n' } } });
    expect(t.r.error).toBe(null);
    expect(JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'), 'utf8')).run).toBe('new-skill');
  });

  test('reserves, decides and counts its family exactly as a controls-only run of the same size', () => {
    const fresh = bridged(0, { fresh: {} });
    const controls = bridged(0, { over: { arms: [{ name: 'before', kind: 'target' }, ...NEW_ARMS.slice(1)], comparisons: against('before') } });
    const count = (t) => {
      const open = mine(t).find((l) => l.kind === 'OPEN');
      const { state } = loadState(t.root);
      return { sends: Object.fromEntries(Object.entries(open.sends).map(([m, per]) => [m, Object.values(per).sort()])), kinds: mine(t).map((l) => l.kind), set: { decisions: state.sets[t.setId].decisions, queries: state.sets[t.setId].queries }, totals: t.caseIds.map((c) => state.cases[c].total) };
    };
    expect(fresh.r.error).toBe(null);
    expect(controls.r.error).toBe(null);
    expect(count(fresh)).toEqual(count(controls));
    expect(count(fresh).set).toEqual({ decisions: 1, queries: { 'fam-a': 1 } });
  }, 30_000);

  test('a copy whose contract lines differ from the sealed claims stops before the runner starts and gives its query back', () => {
    // A claim the copy doesn't have, or a copy line the claims don't name.
    for (const claims of [(lines) => lines.slice(1), (lines) => [...lines, { file: 'SKILL.md', text_sha256: sha('You MUST NOT sort receipts.'), tasks: [] }]]) {
      const t = bridged(0, { fresh: { claims } });
      expect(t.r.error).toBe('SKILL_TEXT_CHANGED');
      expect(t.r.stdout + t.r.stderr).not.toContain('MUST');
      expect(mine(t).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
      expect(mine(t)[1]).toMatchObject({ refusal: 'SKILL_TEXT_CHANGED', gone: true });
      expect(fs.existsSync(outputsFile(t))).toBe(false);
      const { state } = loadState(t.root);
      expect(state.cases[t.caseIds[0]].total).toBe(0);
      expect(state.sets[t.setId]).toMatchObject({ queries: { 'fam-a': 0 }, refusals: 1, decisions: 0 });
    }
  }, 30_000);

  test('a candidate custody would take more than the skill folder from, or a skill the base has, is refused before anything is logged', () => {
    const t = bridged(0, { fresh: {} });
    const before = readLog(t.root).length;
    const skill = { 'skills/new-demo/SKILL.md': NEW_SKILL_MD };
    const cases = [
      [{ skill: 'demo-skill' }, 'SKILL_AT_BASE'],
      [{ skill: 'never-was' }, 'SKILL_MISSING'],
      [{ candidate_commit: branch(t.repo, 'other', { ...skill, 'skills/demo-skill/SKILL.md': '---\nname: demo-skill\n---\nChanged.\n' }) }, 'CANDIDATE_OTHER_SKILLS'],
      [{ candidate_commit: branch(t.repo, 'sibling', skill, 'HEAD~1') }, 'CANDIDATE_NOT_DESCENDANT'],
      [{ candidate_commit: branch(t.repo, 'linked', { ...skill, 'skills/new-demo/more.md': { link: '../demo-skill/SKILL.md' } }) }, 'SKILL_LINK'],
      [{ candidate_commit: 'f'.repeat(40) }, 'COMMIT_MISSING'],
      // The pinned runner's extractor fails, or prints lines of the wrong shape.
      [{ candidate_commit: branch(t.repo, 'extractor-fails', { 'skills/new-demo/SKILL.md': NEW_SKILL_MD + 'EXTRACTOR-FAILS\n' }) }, 'SKILL_LINES_FAILED'],
      [{ candidate_commit: branch(t.repo, 'extractor-bad-shape', { 'skills/new-demo/SKILL.md': NEW_SKILL_MD + 'EXTRACTOR-BAD-SHAPE\n' }) }, 'SKILL_LINES_FAILED'],
    ];
    for (const [over, code] of cases) expect(startAgain(t, over).r.error).toBe(code);
    expect(readLog(t.root).length).toBe(before);
    expect(loadState(t.root).state.sets[t.setId]).toMatchObject({ queries: { 'fam-a': 1 }, refusals: 0 });
  }, 30_000);

  test("a stopped new-skill run is read into a verdict whose receipt keeps the run's marks", () => {
    const t = bridged(1, { earlier: EARLIER, fresh: {} });
    expect(t.r.error).toBe('RUNNER_FAILED');
    const head = upgrade(t);
    const r = read(t);
    expect(r.error).toBe(null);
    expect(r.out).toMatchObject({ ok: true, request: t.req.request_id, read: true });
    const verdict = JSON.parse(fs.readFileSync(path.join(t.root, 'outbox', 'verdicts', t.req.request_id + '.json'), 'utf8'));
    expect(verdict.run).toBe('new-skill');
    expect(verdict.receipt).toMatchObject({ run: 'new-skill', skill_copy_commit: t.req.candidate_commit, custody_commit: head, read: { opened_under: t.req.base_commit, read_by: head, wrapper_ended: true } });
  });
});
