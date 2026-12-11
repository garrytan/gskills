import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { GskillsError, reportError } from '../../lib/install/errors.mjs';
import {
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
      const rawOut = (res.stdout || '') + '\n' + (res.stderr || '');
      expect(rawOut).toContain('BODY_NEGATIVE_POLLUTION');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
