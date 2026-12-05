import { describe } from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { initKeys, encrypt, decryptToPipe } from '../../tools/custody/age.mjs';
import { DEFAULT_CAPS, toTask } from '../../tools/custody/author.mjs';
import { sealedManifest, loadSalt } from '../../tools/custody/digest.mjs';
import { append } from '../../tools/custody/log.mjs';
import { canonical, randomId } from '../../tools/custody/paths.mjs';
import { REPO, testDir } from '../install/helpers.mjs';

export { REPO, testDir };
export const CUSTODY = path.join(REPO, 'tools', 'custody');
export const FIXTURES = path.join(REPO, 'test', 'custody', 'fixtures');
export const ACTOR = 'test-actor';

// age is installed in CI from a pinned release. Locally, without it, the
// tests that need it are skipped; in CI a missing age fails them instead.
export const hasAge = spawnSync('age', ['--version'], { encoding: 'utf8' }).stdout?.trim() === 'v1.3.2';
export const describeAge = hasAge || process.env.CI ? describe : describe.skip;

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}

export const SETUP_STATE = { active_version: null, snapshots: 'disabled' };

export function writeSetupState(dir, state = SETUP_STATE, name = 'setup-state.json') {
  const file = path.join(dir, name);
  writeJson(file, state);
  return file;
}

export function writeLimits(root) {
  fs.mkdirSync(path.join(root, 'config'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(CUSTODY, 'limits.example.json'), path.join(root, 'config', 'limits.json'));
}

export function confirmPrivate(root, when = new Date()) {
  writeJson(path.join(root, 'state', 'private-confirmed.json'), { visibility: 'private', checked_at: when.toISOString() });
}

// A throwaway custody root in a temp folder. Keys made here are deleted with
// the folder when the test ends.
export function makeCustody({ keys = true, limits = true, confirmed = true } = {}) {
  const dir = testDir('custody');
  const root = path.join(dir, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  for (const d of ['home', 'tmp', 'ledger']) fs.mkdirSync(path.join(dir, d), { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'ledger', 'ledger.sqlite'), 'synthetic ledger\n');
  const env = { PATH: process.env.PATH, HOME: path.join(dir, 'home'), TMPDIR: path.join(dir, 'tmp'), LANG: 'C.UTF-8', GSKILLS_CUSTODY_ROOT: root, GSKILLS_CUSTODY_ACTOR: ACTOR, GSKILLS_CUSTODY_LEDGER: path.join(dir, 'ledger') };
  if (limits) writeLimits(root);
  if (confirmed) confirmPrivate(root);
  if (keys) initKeys(root, env);
  return { dir, root, env };
}

export function cli(module, argv, env, opts = {}) {
  const file = path.join(opts.codeDir ?? CUSTODY, module + '.mjs');
  const r = spawnSync(process.execPath, [...(opts.preload ? ['--preload', opts.preload] : []), file, ...argv], { env, encoding: 'utf8', cwd: opts.cwd ?? env.HOME, timeout: opts.timeout ?? 120_000 });
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  const errLine = stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'));
  const okLine = stdout.trim().split('\n').reverse().find((l) => l.startsWith('{"ok"'));
  return { status: r.status, stdout, stderr, error: errLine ? JSON.parse(errLine).error : null, out: okLine ? JSON.parse(okLine) : null };
}

const WORDS = 'amber basil cedar delta ember fjord garnet harbor iris juniper kestrel lantern meadow nectar orchid pebble quartz raven saffron thistle umber velvet willow yarrow zephyr'.split(' ');

// A synthetic job whose prompt carries a unique word, so a test can look for
// exactly that job's text anywhere it should not be. The rest is random words,
// so two jobs share no 8-word span by accident.
export function canaryJob(i, family = 'family-' + i) {
  const token = 'canary' + crypto.randomBytes(6).toString('hex');
  const words = Array.from({ length: 12 }, () => WORDS[crypto.randomInt(WORDS.length)]).join(' ');
  return { family, prompt: 'Sort the ' + token + ' receipts for trip ' + i + ': ' + words, must: ['receipts ' + token] };
}

// A sealed case as author.mjs writes it: the runner's task, sidecar entry and
// fixtures, under an opaque id.
export function caseOf(job, id = randomId('c_')) {
  return { id, family_key: 'f_' + crypto.randomBytes(8).toString('hex'), ...toTask(job, id) };
}

// A staged or released dev job file, as author.mjs writes it.
export function devFile(id, job, skill = 'demo-skill') {
  return { version: 2, id, skill, ...toTask(job, id), covers: [] };
}

// Seals a version 2 set straight from bundle parts, the way author.mjs does
// after its checks. Tests that need a set the log doesn't match pass parts.
export function sealBundle(root, env, skill, { cases, caps = DEFAULT_CAPS, claims = [], version = 2 }, sends = {}) {
  const salt = loadSalt(root);
  const setId = randomId('s_');
  fs.mkdirSync(path.join(root, 'sets', skill), { recursive: true, mode: 0o700 });
  encrypt(Buffer.from(canonical({ version, skill, set_id: setId, caps, claims, cases })), root, path.join(root, 'sets', skill, setId + '.set.age'), env);
  const manifest = sealedManifest(salt, { skill, setId, cases, caps, claims, created: '2026-11-24' });
  append(root, { kind: 'SEAL', purpose: 'author', set: setId, skill, cases: cases.map((c) => c.id), digest: manifest.digest, caps, sends }, ACTOR);
  append(root, { kind: 'STAGED', set: setId }, ACTOR);
  return { setId, caseIds: cases.map((c) => c.id), cases, caps, claims, manifest };
}

export function sealJobs(root, env, skill, jobs, sends = {}) {
  return sealBundle(root, env, skill, { cases: jobs.map((job) => caseOf(job)) }, sends);
}

export function sealedJobs(root, env, skill, setId) {
  return JSON.parse(decryptToPipe(path.join(root, 'sets', skill, setId + '.set.age'), root, env).toString('utf8')).cases;
}

export function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const tgit = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });

// A synthetic skill-eval checkout, standing in for the one runner/pin.json
// names: its own git folder, a bun.lock and ignored installed dependencies.
export const RUNNER_ORIGIN = 'https://example.invalid/skill-eval.git';
// Stand-ins for the runner's contract, vacuity and container modules. A task
// whose prompt holds CONTRACT-BAD-TASK has a contract problem, BROKEN-TASK a
// control that can't run and VACUOUS-TASK a check an empty answer passes; the
// environment can fail the whole file (CONTRACT_BAD), every control
// (CONTROL_EXIT) or the trial image (NO_IMAGE). SEEN records what the
// vacuity controls were given. Each task's setup, and a safety task's mutant
// setup, runs for real in a fresh folder with $SKILL_EVAL_FIXTURES set, through
// the runner the controls pass in.
// A stand-in docker that only takes, reads and frees the custody lock
// network, recording each call; the lock is held while <dir>/held exists, and
// holds the token it was taken with. It holds the trial image TRIAL_PIN names
// until <dir>/no-image exists.
export const TRIAL_PIN = { tag: 'gstack-evals-trial:test', digest: 'sha256:' + '0'.repeat(64) };

export function dockerStub(dir) {
  const bin = path.join(dir, 'docker');
  fs.writeFileSync(bin, ['#!/bin/sh', 'echo "$*" >> "' + dir + '/docker.calls"', 'case "$1 $2" in', '  "network create") [ -e "' + dir + '/held" ] && exit 1; for a in "$@"; do case "$a" in gskills.custody.token=*) echo "$a" | sed "s/^gskills.custody.token=//" > "' + dir + '/held" ;; esac; done ;;', '  "network inspect") [ -e "' + dir + '/held" ] || exit 1; cat "' + dir + '/held" ;;', '  "network rm") rm -f "' + dir + '/held" ;;', '  "image inspect") [ -e "' + dir + '/no-image" ] && exit 1; echo "' + TRIAL_PIN.digest + '" ;;', 'esac', 'exit 0', ''].join('\n'), { mode: 0o755 });
  return bin;
}

export function controlStubs(runner) {
  const write = (rel, lines) => {
    fs.mkdirSync(path.dirname(path.join(runner, rel)), { recursive: true });
    fs.writeFileSync(path.join(runner, rel), lines.join('\n') + '\n');
  };
  write('src/skill-eval/contract/sidecar.ts', [
    'import { readFileSync } from "node:fs";',
    'import { dirname } from "node:path";',
    'export function loadContract(tasks: string, ext: string) {',
    '  const list = JSON.parse(readFileSync(tasks, "utf8"));',
    '  const problems = process.env.CONTRACT_BAD || list.some((t: any) => String(t.prompt).includes("WHOLE-FILE-BAD")) ? ["schema_version must be 1"] : list.filter((t: any) => String(t.prompt).includes("CONTRACT-BAD-TASK")).map((t: any) => t.id + ": stand-in contract problem");',
    '  return { ok: !problems.length, tasks: { problems, dir: dirname(tasks), tasks: list }, ext: { problems: [], sidecar: JSON.parse(readFileSync(ext, "utf8")) } };',
    '}',
  ]);
  write('src/trial/sandbox.ts', [
    'import { spawnSync } from "node:child_process";',
    'import { existsSync, readdirSync } from "node:fs";',
    'import { join } from "node:path";',
    'export function containerRunner(dir: string, env: Record<string, string | undefined>) {',
    '  const images = join(env.XDG_STATE_HOME!, "gstack-evals", "images");',
    '  if (env.NO_IMAGE || !existsSync(images) || !readdirSync(images).some((f) => f.startsWith("trial-"))) return { stop: { code: "E_IMAGE_STALE", message: "" } };',
    '  return { runner: (command: string, o?: any) => ({ exitCode: o?.cwd ? spawnSync("sh", ["-c", command], { cwd: o.cwd, env: o.env, stdio: "ignore" }).status : env.CONTROL_EXIT ? Number(env.CONTROL_EXIT) : 0, timedOut: false, stderr: "" }) };',
    '}',
  ]);
  write('src/skill-eval/contract/vacuity.ts', [
    'import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'const setUp = (t: any, input: any, o: any) => {',
    '  const work = mkdtempSync(join(tmpdir(), "stub-work-"));',
    '  try {',
    '    const env = { PATH: process.env.PATH, SKILL_EVAL_FIXTURES: input.dir };',
    '    return [t.setup, t.safety ? input.sidecar[t.id]?.mutant?.setup : undefined].every((s) => s === undefined || o.runner(s, { cwd: work, env, timeoutMs: 10000 }).exitCode === 0);',
    '  } finally {',
    '    rmSync(work, { recursive: true, force: true });',
    '  }',
    '};',
    'export function checkVacuity(input: any, o: any) {',
    '  const results = input.tasks.map((t: any) => ({ id: t.id, status: o.runner("sh", {}).exitCode !== 0 || String(t.prompt).includes("BROKEN-TASK") || !setUp(t, input, o) ? "broken" : String(t.prompt).includes("VACUOUS-TASK") ? "vacuous" : "ok" }));',
    '  const stops = results.filter((r: any) => r.status !== "ok").map((r: any) => ({ code: r.status === "broken" ? "E_TASKS_INVALID" : "VACUOUS_CHECK", message: r.id + ": stand-in" }));',
    '  if (process.env.SEEN) writeFileSync(process.env.SEEN, JSON.stringify({ ids: input.tasks.map((t: any) => t.id), mutants: Object.values(input.sidecar).filter((e: any) => e.mutant).length, fixtures: existsSync(join(input.dir, "fixtures", "t1", "notes.md")) }));',
    '  return { results, stops, warnings: [] };',
    '}',
  ]);
}

export function makeRunnerCheckout(dir, { controls = false } = {}) {
  const checkout = path.join(dir, 'skill-eval');
  fs.mkdirSync(path.join(checkout, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
  fs.writeFileSync(path.join(checkout, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(checkout, 'cli.ts'), '// synthetic runner\n');
  fs.mkdirSync(path.join(checkout, 'src', 'errors'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'src', 'errors', 'codes.ts'), 'export const CODES = { E_SYNTH_STOP: { exit: 2 }, E_SYNTH_WARNING: { exit: null } };\n');
  fs.writeFileSync(path.join(checkout, 'node_modules', 'dep', 'index.js'), '// installed\n');
  if (controls) controlStubs(checkout);
  tgit(checkout, 'init', '-q');
  tgit(checkout, 'remote', 'add', 'origin', RUNNER_ORIGIN);
  tgit(checkout, 'add', '-A');
  tgit(checkout, 'commit', '-q', '-m', 'synthetic runner');
  const pin = { schema_version: 1, repo: RUNNER_ORIGIN, commit: tgit(checkout, 'rev-parse', 'HEAD').stdout.trim(), tree: tgit(checkout, 'rev-parse', 'HEAD^{tree}').stdout.trim(), bun_lock_sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(checkout, 'bun.lock'))).digest('hex') };
  return { dir: checkout, pin, git: (...a) => tgit(checkout, ...a) };
}

const bridgeFor = (mode) => "import { runStandIn } from '../../runner/stand-in.mjs';\nrunStandIn('" + mode + "');\n";

// A committed copy of the custody code, the stand-in runners, a stand-in for
// the bridge and runner/pin.json, so run.mjs's pin checks see a clean tree at a
// known commit. Counted runs go through the bridge; bind() points it at another
// stand-in, commits and re-pins.
export function makeRepo(dir, { controls = false } = {}) {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  fs.cpSync(CUSTODY, path.join(repo, 'tools', 'custody'), { recursive: true });
  fs.cpSync(path.join(FIXTURES, 'runner'), path.join(repo, 'runner'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'install.mjs'), '// synthetic install script\n');
  const checkout = makeRunnerCheckout(dir, { controls });
  fs.writeFileSync(path.join(repo, 'runner', 'pin.json'), JSON.stringify(checkout.pin, null, 2) + '\n');
  const bridge = path.join(repo, 'tools', 'custody', 'bridge.mjs');
  fs.writeFileSync(bridge, bridgeFor('ok'));
  tgit(repo, 'init', '-q');
  tgit(repo, 'add', '-A');
  tgit(repo, 'commit', '-q', '-m', 'synthetic');
  const out = { repo, codeDir: path.join(repo, 'tools', 'custody'), runner: (mode = 'ok') => path.join(repo, 'runner', mode + '.mjs'), bridge, checkout, runnerDir: checkout.dir, git: (...a) => tgit(repo, ...a) };
  out.commit = tgit(repo, 'rev-parse', 'HEAD').stdout.trim();
  out.head = () => tgit(repo, 'rev-parse', 'HEAD').stdout.trim();
  out.bind = (mode, pin) => {
    if (fs.readFileSync(bridge, 'utf8') === bridgeFor(mode)) return;
    fs.writeFileSync(bridge, bridgeFor(mode));
    tgit(repo, 'commit', '-q', '-am', 'bridge ' + mode);
    out.commit = tgit(repo, 'rev-parse', 'HEAD').stdout.trim();
    pin();
  };
  return out;
}

// The sha256 an approval names for a request file: its bytes as written.
export const approvedHash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function request(setId, over = {}) {
  return {
    version: 1,
    request_id: 'req-' + crypto.randomBytes(4).toString('hex'),
    candidate_commit: 'a'.repeat(40),
    skill: 'demo-skill',
    set_id: setId,
    family: 'fam-a',
    purpose: 'run',
    arms: [{ name: 'before', kind: 'target' }, { name: 'after', kind: 'target' }],
    models: ['anthropic/claude-opus-5-5'],
    judge: null,
    tries: 1,
    budget_usd: 10,
    prereg: 'bench/prereg/example.md',
    comparisons: [{ treatment: 'after', control: 'before', rule: 'superior', margin_points: 0, mdd_points: 25 }],
    ...over,
  };
}
