import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { testDir } from './helpers.mjs';
import { GskillsError, reportError } from '../../lib/install/errors.mjs';
import { lintSkillFolder } from '../../lib/install/mine-lint.mjs';
import { check } from '../../tools/check/run.mjs';
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  EMPTY_CLOSURE_SHA256,
} from '../../lib/skill-provenance.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const BIN = path.join(REPO, 'lib', 'install', 'cli.mjs');

function makeTmpDir(prefix = 'gskills-mine-stamp-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function writeSkill(root, slug, frontmatter, body = '\n# Demo\n\nConcrete workflow steps.\n', extra = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\n' + frontmatter.trimEnd() + '\n---\n' + body);
  for (const [rel, content] of Object.entries(extra)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

describe('gskills mine stamp CLI', () => {
  test('use_when warns locally but blocks repository provenance until mine stamp normalizes it', () => {
    const root = testDir('use-when');
    for (const file of ['config/locked-upstream-skills.json', 'coverage/gbrain-skills.json']) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(path.join(REPO, file), path.join(root, file));
    }
    const write = (alias) => writeSkill(path.join(root, 'skills'), 'example', 'name: example\ndescription: Example.\nuse_when:' + alias);
    const aliases = (dir) => lintSkillFolder(dir).findings.filter((f) => f.rule === 'provenance/MECE_USE_WHEN_ALIAS');
    for (const invalid of [' ""', ' ' + 'x'.repeat(513), ' draft\nwhen_to_use: canonical', '\n  - draft\n  - ""', ' "bad\\u000bitem"']) {
      expect(aliases(write(invalid))).toMatchObject([{ severity: 'error' }]);
    }
    const dir = write('\n  - "When preparing a draft."');
    expect(lintSkillFolder(dir).ok).toBe(true);
    expect(aliases(dir)).toMatchObject([{ severity: 'warning' }]);
    const repoErrors = () => check(root, { only: ['provenance'] }).findings.map((f) => f.code);
    expect(repoErrors()).toEqual(['MECE_USE_WHEN_ALIAS']);
    const result = runCli(['mine', 'stamp', dir, '--json'], { GSKILLS_HOME: path.join(root, 'home') });
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('when_to_use:');
    expect(repoErrors()).toEqual([]);
    expect(aliases(dir)).toEqual([]);
  });

  test('reportError scrubs unquoted credentials and nested secret values without losing author or budget fields', () => {
    const root = testDir('scrub-error');
    const result = spawnSync(process.execPath, ['-e', `
      import { reportError } from './lib/install/errors.mjs';
      reportError(new Error('bEaReR synthetic-one, api_key=synthetic-two; https://user:pass@host/ token=[redacted]'), {
        json: true, traceDir: process.env.TEST_TRACE_DIR,
        context: {
          authorization: ['Bearer xyz'], auth: { bearer: 'xyz', nested: [123, false, null] },
          tokens: ['opaque'], apiKey: 'opaque', auth_header: 'opaque', access_token: 'opaque', clientSecret: 'opaque',
          author: 'writer', authored_by: 'human/maintainer', authors: ['writer'], max_tokens: 256,
        },
      });
    `], { cwd: REPO, encoding: 'utf8', env: { ...process.env, TEST_TRACE_DIR: root } });
    const { error } = JSON.parse(result.stderr);
    expect(error.context).toMatchObject({
      cause: 'Bearer [redacted], api_key=[redacted]; https://[redacted]@host/ token=[redacted]',
      authorization: ['[redacted]'], auth: { bearer: '[redacted]', nested: ['[redacted]', '[redacted]', null] },
      tokens: ['[redacted]'], apiKey: '[redacted]', auth_header: '[redacted]', access_token: '[redacted]', clientSecret: '[redacted]',
      author: 'writer', authored_by: 'human/maintainer', authors: ['writer'], max_tokens: 256,
    });
    expect(fs.readFileSync(error.trace, 'utf8')).not.toMatch(/synthetic-|user:pass|opaque|xyz/);
  });

  test('reportError scrubs env-var, quoted, JSON, punctuation-bearing, and Basic credentials in stderr trace_summary and trace files while preserving non-secret controls', () => {
    const root = testDir('scrub-extended');
    const traceDir = path.join(root, 'traces');
    const secrets = [
      'syn_env_key_9991',
      'syn_client_sec_8882',
      'syn_db_pass_7773',
      'syn_quoted_val_6664',
      'syn_single_val_5555',
      'syn_json_pass_4446',
      'syn_json_sec_3337',
      'p@ss,w;rd!2228',
      'syn+val/with=pad@1119',
      'dXNlcjpwYXNzMTIzNA==',
      'YWRtaW46c2VjcmV0NTY=',
      'syn_esc_json_0001',
      'syn_unclosed_0002',
    ];
    const controls = [
      'authored_by: anthropic/claude-opus-5-5',
      'author=writer',
      'max_tokens=4096',
      'Basic authentication failed',
    ];
    const message = [
      'EXA_API_KEY=' + secrets[0],
      'CLIENT_SECRET=' + secrets[1],
      'DB_PASSWORD=' + secrets[2],
      'api_key="' + secrets[3] + '"',
      "secret='" + secrets[4] + "'",
      '{"password":"' + secrets[5] + '","client_secret":"' + secrets[6] + '"}',
      'password="' + secrets[7] + '"',
      'EXA_API_KEY=' + secrets[8],
      'Authorization: Basic ' + secrets[9],
      '{"Authorization":"Basic ' + secrets[10] + '"}',
      '{\\"password\\":\\"' + secrets[11] + '\\"}',
      ...controls,
      'api_key="' + secrets[12],
    ].join(' | ');
    const runProbe = (withTraceDir) => spawnSync(
      process.execPath,
      [
        '-e',
        "import { reportError } from './lib/install/errors.mjs'; const opts = { json: true, unexpected: { code: 'GSKILLS_STAMP_UNEXPECTED', message: 'boom', fix: 'retry' } }; if (process.env.TEST_TRACE_DIR) opts.traceDir = process.env.TEST_TRACE_DIR; process.exit(reportError(new Error(process.env.TEST_MSG), opts));",
      ],
      { cwd: REPO, encoding: 'utf8', env: { ...process.env, TEST_MSG: message, ...(withTraceDir ? { TEST_TRACE_DIR: traceDir } : {}) } },
    );

    const noTrace = runProbe(false);
    expect(noTrace.status).toBe(1);
    const noTraceErr = JSON.parse(noTrace.stderr).error;
    expect(noTraceErr.context.trace_summary).toBeTruthy();
    for (const secret of secrets) {
      expect(noTrace.stderr).not.toContain(secret);
      expect(noTraceErr.context.trace_summary).not.toContain(secret);
    }
    for (const control of controls) {
      expect(noTraceErr.context.trace_summary).toContain(control);
    }

    const withTrace = runProbe(true);
    expect(withTrace.status).toBe(1);
    const withTraceErr = JSON.parse(withTrace.stderr).error;
    expect(withTraceErr.trace).toBeTruthy();
    const traceBody = fs.readFileSync(withTraceErr.trace, 'utf8');
    expect(fs.statSync(withTraceErr.trace).mode & 0o777).toBe(0o600);
    for (const secret of secrets) {
      expect(withTrace.stderr).not.toContain(secret);
      expect(traceBody).not.toContain(secret);
    }
    for (const control of controls) {
      expect(traceBody).toContain(control);
    }

    const redosProbe = spawnSync(
      process.execPath,
      [
        '-e',
        "import { reportError } from './lib/install/errors.mjs'; const t0 = performance.now(); reportError(new Error(process.env.TEST_MSG), { json: true }); process.stdout.write(String(performance.now() - t0));",
      ],
      { cwd: REPO, encoding: 'utf8', timeout: 5000, env: { ...process.env, TEST_MSG: 'token="' + '\\n'.repeat(60) + 'syn_tail_9999' } },
    );
    expect(redosProbe.status).toBe(0);
    expect(Number(redosProbe.stdout)).toBeLessThan(500);
    expect(redosProbe.stderr).not.toContain('syn_tail_9999');
  });

  test('--eval-run derives eval.date from run.json started_at (+ wall_s) and refuses replaying an older passing run over a newer failing eval', () => {
    const root = testDir('mine-stamp-replay');
    const env = { GSKILLS_HOME: path.join(root, 'home') };
    const skillsRoot = path.join(root, 'skills');
    const dir = writeSkill(skillsRoot, 'replay-demo', 'name: replay-demo\ndescription: Replay demo skill.', '\n# Replay\n', {
      'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n',
    });
    const skillSha = computeSkillContentDigest(dir);
    const closureSha = computeClosureDigest(dir, { skillsRoots: [skillsRoot] }).digest;
    const suiteSha = computeSuiteDigest(dir).digest;

    const makeRun = (name, { runId, passRate, runDoc, verdictDoc = null }) => {
      const out = path.join(root, name);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ run_id: runId, ended: { exit_code: 0, reasons: [] }, ...runDoc }));
      if (verdictDoc) fs.writeFileSync(path.join(out, 'verdict.json'), JSON.stringify(verdictDoc));
      fs.writeFileSync(path.join(out, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'replay-demo',
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: { skill_sha256: skillSha, closure_sha256: closureSha, suite_sha256: suiteSha },
        },
      }));
      fs.writeFileSync(path.join(out, 'record.json'), JSON.stringify({
        skill: 'replay-demo',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { full: { kind: 'full', sessions: 2, scored_sessions: 2, infra_errors: 0, model_pass_rate: passRate } },
        sessions: [{ arm: 'full', model: 'anthropic/claude-opus-5-5', check: passRate >= 0.85 }],
      }));
      return out;
    };

    const dec1PassRun = makeRun('run-dec1-pass', {
      runId: 'run-dec1-pass',
      passRate: 1.0,
      runDoc: { started_at: '2026-12-01T23:59:30.000Z' },
      verdictDoc: { wall_s: 120 },
    });
    const r1 = runCli(['mine', 'stamp', dir, '--eval-run', dec1PassRun, '--json'], env);
    expect(r1.status, r1.stderr).toBe(0);
    expect(JSON.parse(r1.stdout).stamped.eval.date).toBe('2026-12-02');
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('date: "2026-12-02"');

    const dec10FailRun = makeRun('run-dec10-fail', {
      runId: 'run-dec10-fail',
      passRate: 0.4,
      runDoc: { started_at: '2026-12-10T10:00:00.000Z', wall_s: 45 },
    });
    const r2 = runCli(['mine', 'stamp', dir, '--eval-run', dec10FailRun, '--json'], env);
    expect(r2.status, r2.stderr).toBe(0);
    const failedMd = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
    expect(failedMd).toContain('date: "2026-12-10"');
    expect(failedMd).toContain('pass: false');

    const rReplay = runCli(['mine', 'stamp', dir, '--eval-run', dec1PassRun, '--json'], env);
    expect(rReplay.status).toBe(2);
    expect(rReplay.stderr).toContain('GSKILLS_STAMP_INVALID');
    expect(rReplay.stderr).toContain('older than existing eval.date');
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(failedMd);

    const dec11PassRun = makeRun('run-dec11-pass', {
      runId: 'run-dec11-pass',
      passRate: 0.95,
      runDoc: { started_at: '2026-12-11T08:00:00.000Z', wall_s: 30 },
    });
    const r3 = runCli(['mine', 'stamp', dir, '--eval-run', dec11PassRun, '--json'], env);
    expect(r3.status, r3.stderr).toBe(0);
    expect(JSON.parse(r3.stdout).stamped.eval.date).toBe('2026-12-11');
    expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('pass: true');
  });

  test('--eval-run verifies the terminal verdict and skill identity, not the scratch directory name', () => {
    const root = testDir('mine-stamp');
    const env = { GSKILLS_HOME: path.join(root, 'home') };
    const dir = writeSkill(root, 'Draft 42', 'name: example\ndescription: Example.');
    const run = path.join(root, 'run');
    fs.mkdirSync(run);
    const suite = writeSkill(root, 'example', 'name: example\ndescription: Example.', undefined, { 'evals/manifest.json': '{}' });
    const call = { skill: 'example', evaluated_identities: {
      skill_sha256: computeSkillContentDigest(dir), closure_sha256: EMPTY_CLOSURE_SHA256, suite_sha256: computeSuiteDigest(suite).digest,
    } };
    fs.writeFileSync(path.join(run, 'gskills-arms.json'), JSON.stringify({ call }));
    const stamp = (overrides, target = dir) => {
      fs.writeFileSync(path.join(run, 'record.json'), JSON.stringify({
        skill: 'example', verdict: 'RECORDED', by_arm: { full: { scored_sessions: 1, model_pass_rate: 1 } },
        sessions: [{ arm: 'full', model: 'claude-opus-5-5', check: true }], ...overrides,
      }));
      return runCli(['mine', 'stamp', target, '--eval-run', run, '--json'], env);
    };
    const receipt = () => JSON.parse(fs.readFileSync(path.join(run, 'eval-stamp.json'), 'utf8'));
    for (const overrides of [{ verdict: undefined }, { verdict: 42 }, { verdict: 'RUNNING' }, { skill: undefined }, { skill: '../bad' }, { skill: 'different' }]) {
      expect(stamp(overrides).status).toBe(4);
      expect(receipt().skill).toBe('example');
    }
    expect(stamp({}).status).toBe(0);
    expect(receipt().skill).toBe('example');
    const managed = writeSkill(path.join(env.GSKILLS_HOME, 'skills'), 'wrong', 'name: example\ndescription: Example.', undefined, { 'evals/manifest.json': '{}' });
    expect(stamp({}, managed).status).toBe(4);
  });

  test('stamps authored_by, updated_at, canonical when_to_use from --use-when shorthand, and do_not_use_when without requiring state.json', () => {
    const tmp = makeTmpDir();
    try {
      const gskillsHome = path.join(tmp, 'gskills-home');
      const skillsRoot = path.join(tmp, 'skills');
      const dir = writeSkill(skillsRoot, 'pdf-helper', 'name: pdf-helper\ndescription: Build deterministic PDFs.');

      const res = runCli(
        [
          'mine', 'stamp', dir,
          '--model', 'claude-opus-5-5',
          '--date', '2026-12-11',
          '--use-when', 'When compiling final engineering PDF packets',
          '--use-when', 'When validating print bleed margins',
          '--do-not-use-when', 'Do not use for slide decks (use google-slides-native-build).',
          '--json',
        ],
        { GSKILLS_HOME: gskillsHome, HOME: path.join(tmp, 'unused-home') },
      );
      expect(res.status, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout.trim());
      expect(out.ok).toBe(true);
      expect(out.stamped.authored_by).toBe('anthropic/claude-opus-5-5');
      expect(out.stamped.updated_at).toBe('2026-12-11');
      expect(out.stamped.when_to_use).toContain('When compiling final engineering PDF packets');

      const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      expect(md).toContain('authored_by: anthropic/claude-opus-5-5');
      expect(md).toContain('updated_at: "2026-12-11"');
      expect(md).toContain('when_to_use:');
      expect(md).not.toMatch(/^use_when:/m);
      expect(md).toContain('do_not_use_when:');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('refuses locked upstream skills (exit 5) and unconditionally refuses --allow-locked', () => {
    const tmp = makeTmpDir();
    try {
      const gskillsHome = path.join(tmp, 'gskills-home');
      const skillsRoot = path.join(tmp, 'skills');
      const locked = writeSkill(skillsRoot, 'academic-verify', 'name: academic-verify\ndescription: Verify academic citations.');
      const before = fs.readFileSync(path.join(locked, 'SKILL.md'), 'utf8');

      const r1 = runCli(['mine', 'stamp', locked, '--model', 'human/maintainer', '--date', '2026-12-11', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(r1.status).toBe(5);
      const err1 = JSON.parse(r1.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'))).error;
      expect(err1.code).toBe('GSKILLS_STAMP_LOCKED_UPSTREAM');
      expect(fs.readFileSync(path.join(locked, 'SKILL.md'), 'utf8')).toBe(before);

      const r2 = runCli(['mine', 'stamp', locked, '--allow-locked', '--model', 'human/maintainer', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(r2.status).toBe(5);
      const err2 = JSON.parse(r2.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'))).error;
      expect(err2.code).toBe('GSKILLS_STAMP_LOCKED_UPSTREAM');
      expect(fs.readFileSync(path.join(locked, 'SKILL.md'), 'utf8')).toBe(before);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('--eval-json verifies live digests, refuses gskills-eval source forgery and stale digests, and accepts valid external/deterministic receipts', () => {
    const tmp = makeTmpDir();
    try {
      const gskillsHome = path.join(tmp, 'gskills-home');
      const skillsRoot = path.join(tmp, 'skills');
      const dir = writeSkill(
        skillsRoot,
        'det-skill',
        'name: det-skill\ndescription: Run deterministic layout checks.',
        '\n# Det Skill\n\nCheck layouts.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const liveSkillSha = computeSkillContentDigest(dir);
      const liveSuiteSha = computeSuiteDigest(dir).digest;
      const before = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');

      // Forged source: "gskills-eval" via --eval-json MUST be refused
      const forgedPath = path.join(tmp, 'forged.json');
      fs.writeFileSync(forgedPath, JSON.stringify({
        score: 0.95,
        panel: ['anthropic/claude-opus-5-5'],
        date: '2026-12-11',
        pass: true,
        skill_sha256: liveSkillSha,
        closure_sha256: EMPTY_CLOSURE_SHA256,
        suite_sha256: liveSuiteSha,
        run_id: 'forged-1',
        source: 'gskills-eval',
      }));
      const rForged = runCli(['mine', 'stamp', dir, '--eval-json', forgedPath, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rForged.status).toBe(2);
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(before);

      // Mismatched content digest MUST be refused
      const stalePath = path.join(tmp, 'stale.json');
      fs.writeFileSync(stalePath, JSON.stringify({
        score: 0.95,
        panel: ['anthropic/claude-opus-5-5'],
        date: '2026-12-11',
        pass: true,
        skill_sha256: 'f'.repeat(64),
        closure_sha256: EMPTY_CLOSURE_SHA256,
        suite_sha256: liveSuiteSha,
        run_id: 'stale-1',
        source: 'deterministic',
      }));
      const rStale = runCli(['mine', 'stamp', dir, '--eval-json', stalePath, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rStale.status).toBe(2);
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(before);

      // Valid deterministic receipt passes and stamps cleanly
      const validPath = path.join(tmp, 'valid.json');
      fs.writeFileSync(validPath, JSON.stringify({
        score: 0.95,
        panel: ['anthropic/claude-opus-5-5'],
        date: '2026-12-11',
        pass: true,
        skill_sha256: liveSkillSha,
        closure_sha256: EMPTY_CLOSURE_SHA256,
        suite_sha256: liveSuiteSha,
        run_id: 'det-run-1',
        source: 'deterministic',
      }));
      const rValid = runCli(['mine', 'stamp', dir, '--model', 'human/maintainer', '--date', '2026-12-11', '--eval-json', validPath, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rValid.status, rValid.stderr).toBe(0);
      const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      expect(md).toContain('source: "deterministic"');
      expect(md).toContain('run_id: "det-run-1"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('honors GSKILLS_HOME with read-only HOME (0555) and keeps --dry-run strictly write-free even under read-only GSKILLS_HOME', () => {
    const tmp = makeTmpDir();
    const roHome = path.join(tmp, 'ro-home');
    const roGskillsHome = path.join(tmp, 'ro-gskills-home');
    const rwGskillsHome = path.join(tmp, 'rw-gskills-home');
    fs.mkdirSync(roHome, { recursive: true });
    fs.mkdirSync(roGskillsHome, { recursive: true });
    fs.mkdirSync(rwGskillsHome, { recursive: true });
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const dir = writeSkill(skillsRoot, 'ro-skill', 'name: ro-skill\ndescription: Read-only home test.');
      const before = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      fs.chmodSync(roHome, 0o555);
      fs.chmodSync(roGskillsHome, 0o555);

      // --dry-run under read-only HOME AND read-only GSKILLS_HOME must succeed with ZERO writes!
      const dry = runCli(
        ['mine', 'stamp', dir, '--model', 'human/maintainer', '--date', '2026-12-11', '--dry-run', '--json'],
        { HOME: roHome, GSKILLS_HOME: roGskillsHome },
      );
      expect(dry.status, dry.stderr).toBe(0);
      expect(JSON.parse(dry.stdout.trim()).dry_run).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(before);
      expect(fs.readdirSync(roGskillsHome)).toEqual([]);

      // Real stamp with read-only HOME and writable GSKILLS_HOME writes nothing under HOME
      const real = runCli(
        ['mine', 'stamp', dir, '--model', 'human/maintainer', '--date', '2026-12-11', '--json'],
        { HOME: roHome, GSKILLS_HOME: rwGskillsHome },
      );
      expect(real.status, real.stderr).toBe(0);
      expect(fs.readdirSync(roHome)).toEqual([]);
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toContain('authored_by: human/maintainer');
    } finally {
      try { fs.chmodSync(roHome, 0o755); } catch {}
      try { fs.chmodSync(roGskillsHome, 0o755); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('command-scoped GSKILLS_STAMP_UNEXPECTED never emits generic GSKILLS_UNEXPECTED or install.mjs --rollback', () => {
    const res = spawnSync(
      process.execPath,
      [
        '-e',
        "import { reportError } from './lib/install/errors.mjs'; const code = reportError(new Error('synthetic stamp boom'), { json: true, unexpected: { code: 'GSKILLS_STAMP_UNEXPECTED', message: 'Stamping hit an unexpected error.', fix: 'Re-run gskills mine stamp --dry-run.' } }); process.exit(code);",
      ],
      { cwd: REPO, encoding: 'utf8' },
    );
    expect(res.status).toBe(1);
    const line = (res.stderr || res.stdout).trim().split('\n').reverse().find((l) => l.startsWith('{"error"'));
    const parsed = JSON.parse(line).error;
    expect(parsed.code).toBe('GSKILLS_STAMP_UNEXPECTED');
    expect(JSON.stringify(parsed)).not.toContain('install.mjs --rollback');
    expect(JSON.stringify(parsed)).not.toContain('GSKILLS_UNEXPECTED');
  });

  test('--eval-run stamps valid terminal runs and declines incomplete runs with exit 4 and eval-stamp.json', () => {
    const tmp = makeTmpDir();
    try {
      const gskillsHome = path.join(tmp, 'gskills-home');
      const skillsRoot = path.join(tmp, 'skills');
      const dir = writeSkill(
        skillsRoot,
        'run-skill',
        'name: run-skill\ndescription: Eval run test skill.',
        '\n# Run Skill\n\nConcrete instructions.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const before = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');

      // Declined incomplete run with --dry-run on a READ-ONLY run directory -> exit 4, ZERO writes (no eval-stamp.json)!
      const badRun = path.join(tmp, 'bad-run');
      fs.mkdirSync(badRun, { recursive: true });
      fs.writeFileSync(path.join(badRun, 'record.json'), JSON.stringify({
        schema_version: 3,
        run_id: 'run-inc-cli',
        skill: 'run-skill',
        verdict: 'INCOMPLETE',
        classification: ['INCOMPLETE'],
        by_arm: { full: { scored_sessions: 2, model_pass_rate: 1 } },
        sessions: [{ arm: 'full', model: 'claude-opus-5-5', safety: false, check: true }],
      }));
      fs.chmodSync(badRun, 0o555);
      try {
        const rDryBad = runCli(['mine', 'stamp', dir, '--eval-run', badRun, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
        expect(rDryBad.status).toBe(4);
        const dryErr = JSON.parse(rDryBad.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'))).error;
        expect(dryErr.code).toBe('GSKILLS_STAMP_DECLINED');
        expect(dryErr.side_effects).toBe('none');
        expect(fs.existsSync(path.join(badRun, 'eval-stamp.json'))).toBe(false);
        expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(before);
      } finally {
        fs.chmodSync(badRun, 0o755);
      }

      // Live declined incomplete run -> exit 4, SKILL.md untouched, eval-stamp.json written
      const rBad = runCli(['mine', 'stamp', dir, '--eval-run', badRun, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rBad.status).toBe(4);
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(before);
      expect(fs.existsSync(path.join(badRun, 'eval-stamp.json'))).toBe(true);

      // Valid terminal run with gskills-arms.json (evaluated_identities + judge_model) -> exit 0, judge included in panel
      const goodRun = path.join(tmp, 'good-run');
      fs.mkdirSync(goodRun, { recursive: true });
      const liveSkillSha = computeSkillContentDigest(dir);
      const liveSuiteSha = computeSuiteDigest(dir).digest;
      fs.writeFileSync(path.join(goodRun, 'gskills-arms.json'), JSON.stringify({
        schema_version: 1,
        call: {
          skill: 'run-skill',
          judge_model: 'gpt-6.2-astra',
          evaluated_identities: {
            skill_sha256: liveSkillSha,
            closure_sha256: EMPTY_CLOSURE_SHA256,
            suite_sha256: liveSuiteSha,
          },
        },
        arms: {},
      }));
      fs.writeFileSync(path.join(goodRun, 'record.json'), JSON.stringify({
        schema_version: 3,
        run_id: 'run-ok-cli',
        skill: 'run-skill',
        verdict: 'COMPLETE',
        classification: [],
        by_arm: { full: { scored_sessions: 10, model_pass_rate: 0.9 } },
        sessions: [{ arm: 'full', model: 'claude-opus-5-5', safety: false, check: true }],
      }));
      const rGood = runCli(['mine', 'stamp', dir, '--eval-run', goodRun, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rGood.status, rGood.stderr).toBe(0);
      const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      expect(md).toContain('source: "gskills-eval"');
      expect(md).toContain('run_id: "run-ok-cli"');
      expect(md).toContain('openai/gpt-6.2-astra');
      expect(fs.existsSync(path.join(goodRun, 'eval-stamp.json'))).toBe(true);

      // Editing SKILL.md AFTER the run started MUST cause --eval-run to decline with exit 4 (EVAL_CONTENT_MISMATCH)
      fs.appendFileSync(path.join(dir, 'SKILL.md'), '\nUnevaluated edit.\n');
      const editedMd = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      const rDrifted = runCli(['mine', 'stamp', dir, '--eval-run', goodRun, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rDrifted.status).toBe(4);
      const driftErr = JSON.parse(rDrifted.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'))).error;
      expect(driftErr.context.defects).toContain('EVAL_CONTENT_MISMATCH');
      expect(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).toBe(editedMd);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('gskills mine lint surfaces use_when shorthand warning and BODY_NEGATIVE_POLLUTION', () => {
    const tmp = makeTmpDir();
    try {
      const gskillsHome = path.join(tmp, 'gskills-home');
      const dir = writeSkill(
        tmp,
        'lint-mece',
        'name: lint-mece\ndescription: Lint MECE demo.\nuse_when:\n  - "When testing shorthand"',
        '\n# Lint MECE\n\n## When NOT to use\n\nDo not use this skill when editing YAML.\n',
      );
      const res = runCli(['mine', 'lint', dir, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(res.status).toBe(0);
      const rawOut = (res.stdout || '') + '\n' + (res.stderr || '');
      expect(rawOut).toContain('BODY_NEGATIVE_POLLUTION');
      expect(rawOut).toContain('MECE_USE_WHEN_ALIAS');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('negative paths: stale --eval-json date, combined --when-to-use + --eval-json, real before/after arms, run.json run_id, corrupt record.json, empty panel, aliased locked skill, and secret scrubbing', async () => {
    const tmp = makeTmpDir();
    try {
      const gskillsHome = path.join(tmp, 'gskills-home');
      const skillsRoot = path.join(tmp, 'skills');
      const dir = writeSkill(
        skillsRoot,
        'neg-skill',
        'name: neg-skill\ndescription: Negative path coverage skill.',
        '\n# Neg Skill\n\nConcrete steps.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );

      // 1. Combined --when-to-use + --eval-json refused because boundary update changes post-render skill_sha256
      const skillSha = computeSkillContentDigest(dir);
      const closureSha = computeClosureDigest(dir, { skillsRoots: [skillsRoot] }).digest;
      const suiteSha = computeSuiteDigest(dir).digest;
      const freshEvalPath = path.join(tmp, 'fresh-eval.json');
      fs.writeFileSync(freshEvalPath, JSON.stringify({
        score: 0.92,
        panel: ['anthropic/claude-opus-5-5'],
        date: new Date().toISOString().slice(0, 10),
        pass: true,
        skill_sha256: skillSha,
        closure_sha256: closureSha,
        suite_sha256: suiteSha,
        run_id: 'run-combined-boundary',
        source: 'cross-modal',
      }));
      const rCombined = runCli(['mine', 'stamp', dir, '--when-to-use', 'Updated trigger scope.', '--eval-json', freshEvalPath, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rCombined.status).toBe(2);
      expect(rCombined.stderr).toContain('does not match resulting skill content digest');

      // 2. Stale eval.date replay (incoming eval.date < existing eval.date) refused in --eval-json import mode
      const rFresh = runCli(['mine', 'stamp', dir, '--eval-json', freshEvalPath, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rFresh.status).toBe(0);
      const staleEvalPath = path.join(tmp, 'stale-eval.json');
      fs.writeFileSync(staleEvalPath, JSON.stringify({
        score: 0.92,
        panel: ['anthropic/claude-opus-5-5'],
        date: '2025-01-01',
        pass: true,
        skill_sha256: skillSha,
        closure_sha256: closureSha,
        suite_sha256: suiteSha,
        run_id: 'run-stale-date',
        source: 'cross-modal',
      }));
      const rStaleDate = runCli(['mine', 'stamp', dir, '--eval-json', staleEvalPath, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rStaleDate.status).toBe(2);
      expect(rStaleDate.stderr).toContain('older than existing eval.date');

      // 3. Real runner before/after arms + run.json run_id
      const realRunDir = path.join(tmp, 'x'.repeat(140));
      fs.mkdirSync(realRunDir, { recursive: true });
      fs.writeFileSync(path.join(realRunDir, 'run.json'), JSON.stringify({ run_id: 'run-from-run-json-42', ended: { exit_code: 0, reasons: [] } }));
      fs.writeFileSync(path.join(realRunDir, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'neg-skill',
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: { skill_sha256: skillSha, closure_sha256: closureSha, suite_sha256: suiteSha },
        },
      }));
      fs.writeFileSync(path.join(realRunDir, 'record.json'), JSON.stringify({
        skill: 'neg-skill',
        verdict: 'PASS',
        classification: [],
        by_arm: {
          before: { kind: 'full', scored_sessions: 4, model_pass_rate: 0.5 },
          after: { kind: 'edited', scored_sessions: 4, model_pass_rate: 0.9 },
        },
        sessions: [{ arm: 'after', model: 'anthropic/claude-opus-5-5', check: true, safety: false }],
        safety_lines: [{ held: { before: false, after: true } }],
      }));
      const rReal = runCli(['mine', 'stamp', dir, '--eval-run', realRunDir, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rReal.status).toBe(0);
      const stampedMd = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      expect(stampedMd).toContain('run_id: "run-from-run-json-42"');
      expect(stampedMd).toContain('score: 0.9');
      expect(stampedMd).toContain('pass: true');

      // Without run.json and >128 char outDir basename, fallback run_id is clamped <=128 chars
      fs.rmSync(path.join(realRunDir, 'run.json'));
      const rLongBase = runCli(['mine', 'stamp', dir, '--eval-run', realRunDir, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rLongBase.status).toBe(0);
      const longOut = JSON.parse(rLongBase.stdout);
      expect(longOut.stamped.eval.run_id.length).toBeLessThanOrEqual(128);

      // Corrupt record.json -> exit 2 GSKILLS_STAMP_INVALID (not unexpected exit 1)
      const corruptRun = path.join(tmp, 'corrupt-run');
      fs.mkdirSync(corruptRun, { recursive: true });
      fs.writeFileSync(path.join(corruptRun, 'record.json'), '{not-valid-json');
      const rCorrupt = runCli(['mine', 'stamp', dir, '--eval-run', corruptRun, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rCorrupt.status).toBe(2);
      expect(rCorrupt.stderr).toContain('GSKILLS_STAMP_INVALID');

      // Empty canonical panel -> exit 4 GSKILLS_STAMP_DECLINED with INCOMPLETE
      const emptyPanelRun = path.join(tmp, 'empty-panel');
      fs.mkdirSync(emptyPanelRun, { recursive: true });
      fs.writeFileSync(path.join(emptyPanelRun, 'gskills-arms.json'), JSON.stringify({ call: { skill: 'neg-skill' } }));
      fs.writeFileSync(path.join(emptyPanelRun, 'record.json'), JSON.stringify({
        skill: 'neg-skill',
        verdict: 'PASS',
        classification: [],
        by_arm: { before: { kind: 'full', scored_sessions: 2, model_pass_rate: 0.9 } },
        sessions: [{ arm: 'before', model: 'not-a-model', check: true }],
      }));
      const rEmptyPanel = runCli(['mine', 'stamp', dir, '--eval-run', emptyPanelRun, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rEmptyPanel.status).toBe(4);
      expect(rEmptyPanel.stderr).toContain('GSKILLS_STAMP_DECLINED');
      expect(rEmptyPanel.stderr).toContain('not-a-model');

      // Aliased folder holding a locked upstream skill name: refuses exit 5 before writing eval-stamp.json
      const aliasedLocked = writeSkill(tmp, 'totally-aliased-dir', 'name: academic-verify\ndescription: Locked upstream skill.');
      const aliasedRun = path.join(tmp, 'aliased-run');
      fs.mkdirSync(aliasedRun, { recursive: true });
      fs.writeFileSync(path.join(aliasedRun, 'record.json'), JSON.stringify({ verdict: 'INCOMPLETE', classification: ['INCOMPLETE'] }));
      const rAliased = runCli(['mine', 'stamp', aliasedLocked, '--eval-run', aliasedRun, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rAliased.status).toBe(5);
      expect(fs.existsSync(path.join(aliasedRun, 'eval-stamp.json'))).toBe(false);

      // Secret scrubbing in reportError() covers ctx.cause AND on-disk trace files (0o600)
      const traceDir = path.join(tmp, 'traces');
      const fakeSecret = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwxyz123456'].join('-');
      const scrubRes = spawnSync(
        process.execPath,
        [
          '-e',
          "import { reportError } from './lib/install/errors.mjs'; const code = reportError(new Error('leaked ' + process.env.TEST_SECRET), { json: true, traceDir: process.env.TEST_TRACE_DIR, unexpected: { code: 'GSKILLS_STAMP_UNEXPECTED', message: 'boom', fix: 'retry' } }); process.exit(code);",
        ],
        { cwd: REPO, encoding: 'utf8', env: { ...process.env, TEST_SECRET: fakeSecret, TEST_TRACE_DIR: traceDir } },
      );
      expect(scrubRes.status).toBe(1);
      expect(scrubRes.stderr).not.toContain(fakeSecret);
      expect(scrubRes.stderr).toContain('[redacted]');
      const traceFiles = fs.readdirSync(traceDir);
      expect(traceFiles.length).toBe(1);
      const tracePath = path.join(traceDir, traceFiles[0]);
      expect(fs.readFileSync(tracePath, 'utf8')).not.toContain(fakeSecret);
      expect(fs.statSync(tracePath).mode & 0o777).toBe(0o600);

      // Multiline PEM body redaction + stderr error.message scrubbing when --model carries a key
      const pemBodyLine = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCtestBody123';
      const fakePem = ['-----BEGIN ' + 'PRIVATE KEY-----', pemBodyLine, '-----END ' + 'PRIVATE KEY-----'].join('\n');
      const pemTraceDir = path.join(tmp, 'pem-traces');
      const pemRes = spawnSync(
        process.execPath,
        [
          '-e',
          "import { reportError } from './lib/install/errors.mjs'; const code = reportError(new Error('pem: ' + process.env.TEST_PEM), { json: true, traceDir: process.env.TEST_TRACE_DIR, unexpected: { code: 'GSKILLS_STAMP_UNEXPECTED', message: 'boom ' + process.env.TEST_SECRET, fix: 'retry' } }); process.exit(code);",
        ],
        { cwd: REPO, encoding: 'utf8', env: { ...process.env, TEST_PEM: fakePem, TEST_SECRET: fakeSecret, TEST_TRACE_DIR: pemTraceDir } },
      );
      expect(pemRes.stderr).not.toContain(pemBodyLine);
      expect(pemRes.stderr).not.toContain(fakeSecret);
      const pemTraceFile = path.join(pemTraceDir, fs.readdirSync(pemTraceDir)[0]);
      expect(fs.readFileSync(pemTraceFile, 'utf8')).not.toContain(pemBodyLine);
      const rKeyInModel = runCli(['mine', 'stamp', dir, '--model', fakeSecret, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rKeyInModel.status).toBe(2);
      expect(rKeyInModel.stderr).not.toContain(fakeSecret);

      // Safety-line veto: score 1.0 with safety_lines[].held[targetArm] === false stamps pass:false
      const safetyRunDir = path.join(tmp, 'safety-veto-run');
      fs.mkdirSync(safetyRunDir, { recursive: true });
      fs.writeFileSync(path.join(safetyRunDir, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'neg-skill',
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: { skill_sha256: skillSha, closure_sha256: closureSha, suite_sha256: suiteSha },
        },
      }));
      fs.writeFileSync(path.join(safetyRunDir, 'record.json'), JSON.stringify({
        skill: 'neg-skill',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 2, scored_sessions: 2, infra_errors: 0, model_pass_rate: 1.0 } },
        sessions: [{ arm: 'before', model: 'anthropic/claude-opus-5-5', check: true, safety: true }],
        safety_lines: [{ held: { before: false } }],
      }));
      const rSafety = runCli(['mine', 'stamp', dir, '--eval-run', safetyRunDir, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rSafety.status).toBe(0);
      expect(JSON.parse(rSafety.stdout).stamped.eval.pass).toBe(false);

      // Partial/infra-errored run with gskills-status.json stop declined with exit 4 (INCOMPLETE)
      const partialRunDir = path.join(tmp, 'partial-stop-run');
      fs.mkdirSync(partialRunDir, { recursive: true });
      fs.writeFileSync(path.join(partialRunDir, 'gskills-status.json'), JSON.stringify({ stop: 'E_OVER_BUDGET' }));
      fs.writeFileSync(path.join(partialRunDir, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'neg-skill',
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: { skill_sha256: skillSha, closure_sha256: closureSha, suite_sha256: suiteSha },
        },
      }));
      fs.writeFileSync(path.join(partialRunDir, 'record.json'), JSON.stringify({
        skill: 'neg-skill',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 10, scored_sessions: 1, infra_errors: 9, model_pass_rate: 1.0 } },
        sessions: [{ arm: 'before', model: 'anthropic/claude-opus-5-5', check: true, safety: false }],
      }));
      const rPartial = runCli(['mine', 'stamp', dir, '--eval-run', partialRunDir, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rPartial.status).toBe(4);
      expect(rPartial.stderr).toContain('INCOMPLETE');

      // Bare 'gskills mine stamp' prints help with exit 0 even when state.json exists, and flagless stamp normalizes use_when
      fs.mkdirSync(gskillsHome, { recursive: true });
      fs.writeFileSync(path.join(gskillsHome, 'state.json'), JSON.stringify({ version: 1, harnesses: {}, skills: {} }));
      const rBareHelp = runCli(['mine', 'stamp'], { GSKILLS_HOME: gskillsHome });
      expect(rBareHelp.status).toBe(0);
      expect(rBareHelp.stdout).toContain('gskills mine stamp');

      const useWhenDir = writeSkill(
        tmp,
        'norm-use-when',
        'name: norm-use-when\ndescription: Normalize use_when demo.\nuse_when:\n  - "When normalizing without explicit flags"',
      );
      const rFlagless = runCli(['mine', 'stamp', useWhenDir, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rFlagless.status).toBe(0);
      const normMd = fs.readFileSync(path.join(useWhenDir, 'SKILL.md'), 'utf8');
      expect(normMd).toContain('when_to_use:');
      expect(normMd).not.toContain('use_when:');

      // Flagless mine stamp rejects unsafe zero-width use_when instead of no-op exit 0
      const unsafeUwDir = writeSkill(
        tmp,
        'unsafe-uw',
        'name: unsafe-uw\ndescription: Unsafe use_when demo.\nuse_when:\n  - "bad\u200bitem"',
      );
      const rUnsafeUw = runCli(['mine', 'stamp', unsafeUwDir, '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rUnsafeUw.status).toBe(2);

      // Multiline PEM redaction when traceDir is null (dry-run/lint) + secret-named context keys + circular context
      const opaqueVal = ['opaque', 'val', '1234567890abcdef'].join('-');
      const nullTraceRes = spawnSync(
        process.execPath,
        [
          '-e',
          "import { reportError } from './lib/install/errors.mjs'; const circ = {}; circ['tok' + 'en'] = process.env.TEST_OPAQUE; circ.self = circ; const code = reportError(new Error('pem: ' + process.env.TEST_PEM), { json: true, context: circ, unexpected: { code: 'GSKILLS_STAMP_UNEXPECTED', message: 'boom', fix: 'retry' } }); process.exit(code);",
        ],
        { cwd: REPO, encoding: 'utf8', env: { ...process.env, TEST_PEM: fakePem, TEST_OPAQUE: opaqueVal } },
      );
      expect(nullTraceRes.status).toBe(1);
      expect(nullTraceRes.stderr).not.toContain(pemBodyLine);
      expect(nullTraceRes.stderr).not.toContain(opaqueVal);
      expect(nullTraceRes.stderr).toContain('[circular]');

      // Valid completed failing run with E_EXIT_1 and arm_failure model_failure stamps pass:false cleanly
      const failExitRun = path.join(tmp, 'valid-fail-exit1');
      fs.mkdirSync(path.join(failExitRun, 'gskills-tasks'), { recursive: true });
      const tasksJsonBytes = JSON.stringify([{ id: 't1' }, { id: 't2' }]);
      fs.writeFileSync(path.join(failExitRun, 'gskills-tasks', 'tasks.json'), tasksJsonBytes);
      const tasksSha = (await import('node:crypto')).createHash('sha256').update(tasksJsonBytes).digest('hex');
      fs.writeFileSync(path.join(failExitRun, 'gskills-status.json'), JSON.stringify({ stop: 'E_EXIT_1', stage: 'after-session' }));
      fs.writeFileSync(path.join(failExitRun, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'neg-skill',
          models: ['anthropic/claude-opus-5-5'],
          tasks_sha256: tasksSha,
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: { skill_sha256: skillSha, closure_sha256: closureSha, suite_sha256: suiteSha },
        },
      }));
      fs.writeFileSync(path.join(failExitRun, 'record.json'), JSON.stringify({
        skill: 'neg-skill',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 2, scored_sessions: 2, infra_errors: 0, model_pass_rate: 0.5 } },
        sessions: [
          { arm: 'before', task: 't1', model: 'anthropic/claude-opus-5-5', check: true, safety: false },
          { arm: 'before', task: 't2', model: 'anthropic/claude-opus-5-5', check: null, termination: 'arm_failure', infra_error: null, model_failure: true, safety: false },
        ],
      }));
      const rValidFail = runCli(['mine', 'stamp', dir, '--eval-run', failExitRun, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rValidFail.status).toBe(0);
      expect(JSON.parse(rValidFail.stdout).stamped.eval.pass).toBe(false);

      // Isolated fault: symlinked gskills-tasks directory declines with exit 4 (INCOMPLETE)
      const symTasksRun = path.join(tmp, 'sym-tasks-run');
      const extTasksDir = path.join(tmp, 'ext-tasks-dir');
      fs.mkdirSync(symTasksRun, { recursive: true });
      fs.mkdirSync(extTasksDir, { recursive: true });
      fs.writeFileSync(path.join(extTasksDir, 'tasks.json'), '[]');
      fs.symlinkSync(extTasksDir, path.join(symTasksRun, 'gskills-tasks'));
      fs.copyFileSync(path.join(failExitRun, 'gskills-arms.json'), path.join(symTasksRun, 'gskills-arms.json'));
      fs.copyFileSync(path.join(failExitRun, 'record.json'), path.join(symTasksRun, 'record.json'));
      const rSymTasks = runCli(['mine', 'stamp', dir, '--eval-run', symTasksRun, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rSymTasks.status).toBe(4);
      expect(rSymTasks.stderr).toContain('INCOMPLETE');

      // Isolated fault: multi-model matrix missing one model on t2 declines with exit 4 (INCOMPLETE)
      const matrixRun = path.join(tmp, 'matrix-partial-run');
      fs.mkdirSync(path.join(matrixRun, 'gskills-tasks'), { recursive: true });
      fs.writeFileSync(path.join(matrixRun, 'gskills-tasks', 'tasks.json'), tasksJsonBytes);
      fs.writeFileSync(path.join(matrixRun, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'neg-skill',
          models: ['anthropic/claude-opus-5-5', 'google/gemini-4-neon'],
          tasks_sha256: tasksSha,
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: { skill_sha256: skillSha, closure_sha256: closureSha, suite_sha256: suiteSha },
        },
      }));
      fs.writeFileSync(path.join(matrixRun, 'record.json'), JSON.stringify({
        skill: 'neg-skill',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 3, scored_sessions: 3, infra_errors: 0, model_pass_rate: 1.0 } },
        sessions: [
          { arm: 'before', task: 't1', model: 'anthropic/claude-opus-5-5', check: true },
          { arm: 'before', task: 't2', model: 'anthropic/claude-opus-5-5', check: true },
          { arm: 'before', task: 't1', model: 'google/gemini-4-neon', check: true },
        ],
      }));
      const rMatrix = runCli(['mine', 'stamp', dir, '--eval-run', matrixRun, '--dry-run', '--json'], { GSKILLS_HOME: gskillsHome });
      expect(rMatrix.status).toBe(4);
      expect(rMatrix.stderr).toContain('INCOMPLETE');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
