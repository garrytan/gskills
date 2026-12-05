import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readLog, verifyLines } from '../../tools/custody/log.mjs';
import { decryptToPipe } from '../../tools/custody/age.mjs';
import { pinProblems, runnerDir } from '../../runner/src/runner.ts';
import { caseOf, cli, makeCustody, REPO, request, sealBundle, sealJobs, writeJson, writeSetupState } from '../custody/helpers.mjs';

// The whole path on a real Docker daemon and the real pinned runner, with no
// provider key: run.mjs, the bridge, gskills-eval's custody mode, its free
// preflight checks and arm builds, and a plan with no send. Set
// GSKILLS_CUSTODY_REAL_DOCKER=1 on a machine whose daemon holds the runner's
// trial image and gskills-eval's host image (gskills-eval doctor) and nothing
// else, because the custody mode prunes the daemon's build cache.
const real = process.env.GSKILLS_CUSTODY_REAL_DOCKER === '1';
const docker = (...argv) => spawnSync('docker', argv, { encoding: 'utf8' });
const stateRoot = () => {
  const capy = path.join(os.homedir(), '.capy', 'work');
  if (process.env.XDG_STATE_HOME) return path.join(process.env.XDG_STATE_HOME, 'gstack-evals');
  return fs.existsSync(capy) ? path.join(capy, 'gstack-evals') : path.join(os.homedir(), '.local', 'state', 'gstack-evals');
};

const SKILL = 'atom-keep-delete';
const job = (i) => ({
  family: 'atoms-' + i,
  prompt: 'In notes.md, keep the line about trip ' + i + ' and delete the line about the old printer.',
  setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/e2e-' + i + '/notes.md" notes.md',
  fixtures: { ['e2e-' + i + '/notes.md']: 'Trip ' + i + ' leaves on Friday.\nThe old printer is in the attic.\n' },
  check: 'grep -q "Trip ' + i + '" notes.md && ! grep -q printer notes.md',
});

describe.skipIf(!real)('custody on a real Docker daemon and the pinned runner', () => {
  test('a dry run plans the sealed set through the bridge and sends nothing', () => {
    const dir = runnerDir();
    expect(pinProblems(dir)).toEqual([]);
    const c = makeCustody();
    const env = { ...c.env, XDG_STATE_HOME: path.dirname(stateRoot()) };
    const s = sealJobs(c.root, c.env, SKILL, [job(1), job(2)]);
    const setup = writeSetupState(c.dir);
    expect(cli('run', ['pin', '--setup-state', setup], env, { cwd: REPO }).status).toBe(0);
    const head = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const req = request(s.setId, { skill: SKILL, candidate_commit: head, base_commit: head, judge: 'openai/gpt-6.2-astra', budget_usd: 110 });
    const f = path.join(c.dir, 'request.json');
    writeJson(f, req);
    const r = cli('run', ['start', '--request', f, '--runner', path.join(REPO, 'tools', 'custody', 'bridge.mjs'), '--runner-dir', dir, '--setup-state', setup, '--dry-run'], env, { cwd: REPO, timeout: 19 * 60_000 });
    const bundle = fs.existsSync(path.join(c.root, 'runs', req.request_id, 'outputs.age')) ? JSON.parse(decryptToPipe(path.join(c.root, 'runs', req.request_id, 'outputs.age'), c.root, c.env).toString('utf8')) : {};
    const text = (k) => (bundle[k] ? Buffer.from(bundle[k], 'base64').toString('utf8') : '');
    if (r.status !== 0) console.error(r.stderr.slice(-2000), text('runner.stderr').slice(-4000), text('runner.stdout').slice(-4000), text('check.stdout').slice(-1000));
    expect(r.error).toBe(null);
    expect(r.out).toEqual({ ok: true, request: req.request_id, dry_run: true, cost_usd: 0 });
    expect(text('runner.stdout').trim().split('\n').at(-1)).toBe('SENT: 0');
    const plan = JSON.parse(text('out/runner/gskills-plan.json'));
    expect(plan).toBeTruthy();
    const lines = readLog(c.root);
    expect(verifyLines(lines).open).toEqual([]);
    expect(lines.filter((l) => l.request === req.request_id).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    for (const l of lines) if (l.ram) expect(fs.existsSync(l.ram)).toBe(false);
    expect(docker('ps', '--all', '--quiet').stdout.trim()).toBe('');
    expect(docker('network', 'ls', '--format', '{{.Name}}').stdout.split('\n').filter((n) => n.startsWith('gskills-'))).toEqual([]);
  }, 20 * 60_000);

  // The new-skill path end to end, with an invented skill on a commit no ref
  // names: custody's own commit is built in this checkout, the pinned runner's
  // extractor reads the copy's contract lines before OPEN and they match the
  // sealed claims after decryption, and gskills-eval resolves --gskills and
  // installs the skill in its full arm. A dry run never shows
  // whether the skill helps, what the set covers, or a keyed start's checks.
  test('a new-skill dry run installs the invented skill from custody\'s own commit and sends nothing', async () => {
    const dir = runnerDir();
    expect(pinProblems(dir)).toEqual([]);
    const c = makeCustody();
    const env = { ...c.env, XDG_STATE_HOME: path.dirname(stateRoot()) };
    const name = 'dry-run-invented';
    const text = '---\nname: ' + name + '\ndescription: An invented skill for the custody dry run.\n---\n\n# Invented\n\nYou MUST keep the line about the trip.\nNEVER keep the line about the printer.\n';
    const skillDir = path.join(c.dir, 'skill');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), text);
    const { contractLines, readSkillFiles } = await import(path.join(dir, 'src', 'skill-eval', 'lock', 'contract-lines.ts'));
    const claims = contractLines(readSkillFiles(skillDir)).map((l) => ({ file: l.file, text_sha256: crypto.createHash('sha256').update(l.norm).digest('hex'), tasks: [] }));
    expect(claims.length).toBeGreaterThan(0);
    const g = (argv, input) => spawnSync('git', ['-C', REPO, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...argv], { encoding: 'utf8', input, env: { ...process.env, GIT_INDEX_FILE: path.join(c.dir, 'index') } }).stdout.trim();
    const head = g(['rev-parse', 'HEAD']);
    g(['read-tree', 'HEAD']);
    g(['update-index', '--add', '--cacheinfo', '100644,' + g(['hash-object', '-w', '--stdin'], text) + ',skills/' + name + '/SKILL.md']);
    const candidate = g(['commit-tree', g(['write-tree']), '-p', head, '-m', 'invented skill for the custody dry run']);
    expect(candidate).toMatch(/^[0-9a-f]{40}$/);
    const s = sealBundle(c.root, c.env, name, { cases: [job(1), job(2)].map((j) => caseOf(j)), claims });
    const setup = writeSetupState(c.dir);
    expect(cli('run', ['pin', '--setup-state', setup], env, { cwd: REPO }).status).toBe(0);
    const req = request(s.setId, {
      run: 'new-skill', skill: name, candidate_commit: candidate, base_commit: head, judge: 'openai/gpt-6.2-astra', budget_usd: 110,
      arms: [{ name: 'new', kind: 'target' }, { name: 'absent', kind: 'product' }, { name: 'none', kind: 'product' }],
      comparisons: [{ treatment: 'new', control: 'none', rule: 'superior', margin_points: 0, mdd_points: 25 }],
    });
    const f = path.join(c.dir, 'request.json');
    writeJson(f, req);
    const r = cli('run', ['start', '--request', f, '--runner', path.join(REPO, 'tools', 'custody', 'bridge.mjs'), '--runner-dir', dir, '--setup-state', setup, '--dry-run'], env, { cwd: REPO, timeout: 19 * 60_000 });
    const bundle = fs.existsSync(path.join(c.root, 'runs', req.request_id, 'outputs.age')) ? JSON.parse(decryptToPipe(path.join(c.root, 'runs', req.request_id, 'outputs.age'), c.root, c.env).toString('utf8')) : {};
    const out = (k) => (bundle[k] ? Buffer.from(bundle[k], 'base64').toString('utf8') : '');
    if (r.status !== 0) console.error(r.stderr.slice(-2000), out('runner.stderr').slice(-4000), out('runner.stdout').slice(-4000), out('check.stdout').slice(-1000));
    expect(r.error).toBe(null);
    expect(r.out).toEqual({ ok: true, request: req.request_id, dry_run: true, cost_usd: 0 });
    expect(out('runner.stdout').trim().split('\n').at(-1)).toBe('SENT: 0');
    // gskills-eval refuses a call whose full arm installs no skill of that
    // name (E_USAGE), and only the commit custody built and the candidate hold
    // it; the offline bridge test shows the bridge passes custody's commit.
    expect(out('out/runner/gskills-plan.json')).not.toBe('');
    const lines = readLog(c.root);
    expect(verifyLines(lines).open).toEqual([]);
    expect(lines.filter((l) => l.request === req.request_id).map((l) => l.kind)).toEqual(['OPEN', 'CLOSE']);
    expect(docker('ps', '--all', '--quiet').stdout.trim()).toBe('');
  }, 20 * 60_000);
});
