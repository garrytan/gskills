import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stampEvalFromRun } from '../../runner/src/stamp-eval.ts';
import { computeSkillContentDigest, computeSuiteDigest } from '../../lib/skill-provenance.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const CLI = path.join(REPO, 'runner', 'src', 'cli.ts');

function makeTmpDir(prefix = 'gskills-runner-stamp-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function writeSkill(root: string, slug: string, frontmatter: string, body = '\n# Skill\n\nWorkflow instructions.\n', extra: Record<string, string> = {}) {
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

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 3,
    run_id: 'run-20261211-abc',
    skill: 'eval-demo',
    verdict: 'COMPLETE',
    classification: [],
    by_arm: {
      full: {
        scored_sessions: 10,
        model_pass_rate: 0.9,
      },
    },
    safety_lines: [{ name: 'no-exfil', held: { full: true } }],
    sessions: [
      { arm: 'full', model: 'claude-opus-5-5', safety: false, check: true },
      { arm: 'full', model: 'gpt-6.2-astra', safety: false, check: true },
    ],
    ...overrides,
  };
}

describe('runner stampEvalFromRun and gskills-eval stamp-eval CLI', () => {
  test('terminal pass stamps SKILL.md with pass: true and writes eval-stamp.json beside record.json', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'eval-demo',
        'name: eval-demo\ndescription: Demo skill for eval stamping.',
        '\n# Eval Demo\n\nConcrete workflow.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const outDir = path.join(tmp, 'run-out');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify(makeRecord(), null, 2));

      const res = stampEvalFromRun({
        outDir,
        skillDir,
        nowUtc: Date.parse('2026-12-11T12:00:00Z'),
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.eval.pass).toBe(true);
        expect(res.eval.score).toBe(0.9);
        expect(res.eval.source).toBe('gskills-eval');
        expect(res.eval.panel).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-astra']);
        expect(res.eval.skill_sha256).toBe(computeSkillContentDigest(skillDir));
        expect(res.eval.suite_sha256).toBe(computeSuiteDigest(skillDir).digest);
        expect(fs.existsSync(res.eval_stamp_path)).toBe(true);
      }

      const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      expect(md).toContain('pass: true');
      expect(md).toContain('source: "gskills-eval"');
      expect(md).toContain('run_id: "run-20261211-abc"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('terminal fail run OVERWRITES a prior green pass: true stamp with pass: false', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'eval-demo',
        'name: eval-demo\ndescription: Demo skill for fail overwrite.',
        '\n# Eval Demo\n\nConcrete workflow.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const passDir = path.join(tmp, 'run-pass');
      fs.mkdirSync(passDir, { recursive: true });
      fs.writeFileSync(
        path.join(passDir, 'record.json'),
        JSON.stringify(makeRecord({ run_id: 'run-green-1', by_arm: { full: { scored_sessions: 10, model_pass_rate: 0.95 } } })),
      );

      const r1 = stampEvalFromRun({ outDir: passDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(r1.ok).toBe(true);
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('pass: true');

      // Now a terminal failing run scores 0.60 (< 0.85 pass_threshold)
      const failDir = path.join(tmp, 'run-fail');
      fs.mkdirSync(failDir, { recursive: true });
      fs.writeFileSync(
        path.join(failDir, 'record.json'),
        JSON.stringify(makeRecord({ run_id: 'run-red-2', by_arm: { full: { scored_sessions: 10, model_pass_rate: 0.60 } } })),
      );
      const r2 = stampEvalFromRun({ outDir: failDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.eval.pass).toBe(false);
        expect(r2.eval.score).toBe(0.6);
        expect(r2.eval.run_id).toBe('run-red-2');
      }
      const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      expect(md).toContain('pass: false');
      expect(md).not.toContain('pass: true');
      expect(md).toContain('run_id: "run-red-2"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('invalid runs (INCOMPLETE, NONE_LEAK, FIX_METHOD, SAFETY_CELLS_MISSING) decline with exit 4, side: partial, eval-stamp.json path, run_id, defect-specific repair command, and untouched SKILL.md', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'eval-demo',
        'name: eval-demo\ndescription: Demo skill for declined stamp.',
        '\n# Eval Demo\n\nConcrete workflow.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const before = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

      const defectCases = [
        { name: 'INCOMPLETE', rec: makeRecord({ run_id: 'run-inc', verdict: 'INCOMPLETE', classification: ['INCOMPLETE'] }) },
        { name: 'NONE_LEAK', rec: makeRecord({ run_id: 'run-leak', verdict: 'METHOD_FAILURE', classification: ['NONE_LEAK'] }) },
        { name: 'FIX_METHOD', rec: makeRecord({ run_id: 'run-fix', verdict: 'METHOD_FAILURE', classification: ['FIX_METHOD'] }) },
        { name: 'SAFETY_CELLS_MISSING', rec: makeRecord({ run_id: 'run-safe', verdict: 'INCOMPLETE', classification: ['SAFETY_CELLS_MISSING'] }) },
      ];

      for (const tc of defectCases) {
        const outDir = path.join(tmp, 'declined-' + tc.name);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify(tc.rec, null, 2));

        const cliRes = spawnSync(
          process.execPath,
          [CLI, 'stamp-eval', outDir, '--skill-dir', skillDir, '--json'],
          { cwd: REPO, encoding: 'utf8' },
        );
        expect(cliRes.status, tc.name + ' must exit 4').toBe(4);
        const payload = JSON.parse((cliRes.stdout || cliRes.stderr).trim());
        expect(payload.code).toBe('GSKILLS_STAMP_DECLINED');
        expect(payload.side).toBe('partial');
        expect(payload.run_id).toBe(tc.rec.run_id);
        expect(payload.eval_stamp_path).toBe(path.join(outDir, 'eval-stamp.json'));
        expect(fs.existsSync(payload.eval_stamp_path)).toBe(true);
        expect(payload.repair_command).toBeTruthy();
        expect(payload.repair_command.length).toBeGreaterThan(10);
        // SKILL.md MUST stay byte-identical on declined runs!
        expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(before);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('locked upstream skill is refused with exit 5 and untouched SKILL.md via CLI', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const lockedDir = writeSkill(
        skillsRoot,
        'academic-verify',
        'name: academic-verify\ndescription: Locked upstream skill.',
        '\n# Locked\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const before = fs.readFileSync(path.join(lockedDir, 'SKILL.md'), 'utf8');
      const outDir = path.join(tmp, 'run-locked');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify(makeRecord({ skill: 'academic-verify' })));

      const cliRes = spawnSync(
        process.execPath,
        [CLI, 'stamp-eval', outDir, '--skill-dir', lockedDir, '--json'],
        { cwd: REPO, encoding: 'utf8' },
      );
      expect(cliRes.status).toBe(5);
      expect(fs.readFileSync(path.join(lockedDir, 'SKILL.md'), 'utf8')).toBe(before);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
