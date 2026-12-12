import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { check } from '../../tools/check/run.mjs';
import { backfillProvenance } from '../../tools/check/backfill-provenance.mjs';
import { computeClosureDigest, computeSkillContentDigest, computeSuiteDigest } from '../../lib/skill-provenance.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const BACKFILL = path.join(REPO, 'tools', 'check', 'backfill-provenance.mjs');

function makeTmpDir(prefix = 'gskills-backfill-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function writeSkill(root, slug, frontmatter, body = '\n# Skill\n\nConcrete instructions.\n') {
  const dir = path.join(root, 'skills', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\n' + frontmatter.trimEnd() + '\n---\n' + body);
  return dir;
}

describe('tools/check/backfill-provenance.mjs (isolated temp copy)', () => {
  test('normalizes author aliases, preserves verified runner receipts, and refuses unknown authors', () => {
    const root = makeTmpDir();
    try {
      fs.mkdirSync(path.join(root, 'config'));
      fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(root, 'config', 'locked-upstream-skills.json'));
      const dir = writeSkill(root, 'example', 'name: example\ndescription: Example.\nauthored_by: claude-opus-5-5');
      const bad = writeSkill(root, 'bad-author', 'name: bad-author\ndescription: Example.\nauthored_by: human/not_valid');
      const before = fs.readFileSync(path.join(bad, 'SKILL.md'), 'utf8');
      fs.mkdirSync(path.join(dir, 'evals', 'receipts'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'evals', 'manifest.json'), '{"schema_version":1}');
      const receipt = {
        score: 1, panel: ['anthropic/claude-opus-5-5'], date: '2025-01-01', pass: true,
        skill_sha256: computeSkillContentDigest(dir), closure_sha256: computeClosureDigest(dir).digest,
        suite_sha256: computeSuiteDigest(dir).digest, run_id: 'verified-example', source: 'gskills-eval',
      };
      fs.writeFileSync(path.join(dir, 'evals', 'receipts', 'eval-stamp.json'), JSON.stringify({ stamped: true, eval: receipt }));
      const report = backfillProvenance({ root, gitDateFn: () => '2025-01-01' });
      const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      expect(md).toContain('run_id: "verified-example"');
      expect(md).toContain('source: "gskills-eval"');
      expect(md).toContain('authored_by: anthropic/claude-opus-5-5');
      expect(report.errors.map((e) => e.slug)).toEqual(['bad-author']);
      expect(fs.readFileSync(path.join(bad, 'SKILL.md'), 'utf8')).toBe(before);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('refuses non-regular SKILL.md before reading author metadata', () => {
    const root = makeTmpDir();
    try {
      fs.mkdirSync(path.join(root, 'config'));
      fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(root, 'config', 'locked-upstream-skills.json'));
      const dir = path.join(root, 'skills', 'link');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(root, 'target'), '---\nname: link\ndescription: Example.\n---\n');
      fs.symlinkSync(path.join(root, 'target'), path.join(dir, 'SKILL.md'));
      let lookups = 0;
      const report = backfillProvenance({ root, gitDateFn: () => { lookups++; return null; } });
      expect(report.errors.map((e) => e.slug)).toEqual(['link']);
      expect(lookups).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('--dry-run writes nothing; live run skips locked upstream skills and backfills unlocked unstamped skills cleanly', () => {
    const tmp = makeTmpDir();
    try {
      const root = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(root, 'config'), { recursive: true });
      fs.mkdirSync(path.join(root, 'coverage'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(root, 'config', 'locked-upstream-skills.json'));
      fs.copyFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), path.join(root, 'coverage', 'gbrain-skills.json'));

      const unlocked = writeSkill(root, 'demo-unlocked', 'name: demo-unlocked\ndescription: Unlocked demo skill.');
      const locked = writeSkill(root, 'academic-verify', 'name: academic-verify\ndescription: Locked upstream skill.');
      const already = writeSkill(
        root,
        'already-stamped',
        'name: already-stamped\ndescription: Already stamped skill.\nauthored_by: anthropic/claude-opus-5-5\nupdated_at: "2026-12-10"',
      );

      // Initialize git repo so backfill reads git log -1 --format=%cs
      spawnSync('git', ['init', '-q'], { cwd: root });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
      spawnSync('git', ['add', '.'], { cwd: root });
      spawnSync('git', ['commit', '-q', '-m', 'init'], {
        cwd: root,
        env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-09T12:00:00Z', GIT_COMMITTER_DATE: '2026-12-09T12:00:00Z' },
      });

      const unlockedBefore = fs.readFileSync(path.join(unlocked, 'SKILL.md'), 'utf8');
      const lockedBefore = fs.readFileSync(path.join(locked, 'SKILL.md'), 'utf8');
      const alreadyBefore = fs.readFileSync(path.join(already, 'SKILL.md'), 'utf8');

      // 1. --dry-run makes zero disk edits
      const dry = spawnSync(process.execPath, [BACKFILL, '--root', root, '--dry-run', '--json'], { cwd: REPO, encoding: 'utf8' });
      expect(dry.status, dry.stderr).toBe(0);
      expect(fs.readFileSync(path.join(unlocked, 'SKILL.md'), 'utf8')).toBe(unlockedBefore);

      // 2. Live run stamps unlocked skill, skips locked skill byte-identically, preserves already-stamped authored_by
      const live = spawnSync(process.execPath, [BACKFILL, '--root', root, '--json'], { cwd: REPO, encoding: 'utf8' });
      expect(live.status, live.stderr).toBe(0);
      const report = JSON.parse(live.stdout.trim());
      expect(report.stamped.length).toBeGreaterThanOrEqual(1);
      expect(fs.readFileSync(path.join(locked, 'SKILL.md'), 'utf8')).toBe(lockedBefore);
      expect(fs.readFileSync(path.join(already, 'SKILL.md'), 'utf8')).toBe(alreadyBefore);

      const unlockedAfter = fs.readFileSync(path.join(unlocked, 'SKILL.md'), 'utf8');
      expect(unlockedAfter).toContain('authored_by: unknown/pre-provenance');
      expect(unlockedAfter).toContain('updated_at: "2026-12-09"');

      // Provenance rule passes with zero errors and zero warnings on demo-unlocked
      const checkRes = check(root, { only: ['provenance'] });
      expect(checkRes.findings).toEqual([]);
      expect(checkRes.warnings.some((w) => w.path.includes('demo-unlocked'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('ignores declined: true / stamped: false receipts and threshold-violating eval-stamp.json receipts', async () => {
    const tmp = makeTmpDir();
    try {
      const { computeClosureDigest, computeSkillContentDigest, computeSuiteDigest } = await import('../../lib/skill-provenance.mjs');
      const root = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(root, 'config'), { recursive: true });
      fs.mkdirSync(path.join(root, 'coverage'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(root, 'config', 'locked-upstream-skills.json'));
      fs.copyFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), path.join(root, 'coverage', 'gbrain-skills.json'));

      const dirDeclined = writeSkill(root, 'declined-receipt', 'name: declined-receipt\ndescription: Declined receipt test.');
      fs.mkdirSync(path.join(dirDeclined, 'evals', 'receipts'), { recursive: true });
      fs.writeFileSync(path.join(dirDeclined, 'evals', 'manifest.json'), JSON.stringify({ schema_version: 1, pass_threshold: 0.90 }) + '\n');
      const baseEval = (dir) => ({
        score: 0.95,
        panel: ['anthropic/claude-opus-5-5'],
        date: '2026-12-10',
        pass: true,
        skill_sha256: computeSkillContentDigest(dir),
        closure_sha256: computeClosureDigest(dir, { skillsRoots: [path.join(root, 'skills')] }).digest,
        suite_sha256: computeSuiteDigest(dir).digest,
        run_id: 'run-declined-test',
        source: 'gskills-eval',
      });
      fs.writeFileSync(
        path.join(dirDeclined, 'evals', 'receipts', 'eval-stamp.json'),
        JSON.stringify({ stamped: false, declined: true, eval: baseEval(dirDeclined) }),
      );

      const dirThreshold = writeSkill(root, 'threshold-receipt', 'name: threshold-receipt\ndescription: Below threshold test.');
      fs.mkdirSync(path.join(dirThreshold, 'evals', 'results'), { recursive: true });
      fs.writeFileSync(path.join(dirThreshold, 'evals', 'manifest.json'), JSON.stringify({ schema_version: 1, pass_threshold: 0.90 }) + '\n');
      fs.writeFileSync(
        path.join(dirThreshold, 'evals', 'results', 'eval-stamp.json'),
        JSON.stringify({ stamped: true, declined: false, eval: { ...baseEval(dirThreshold), score: 0.82, pass: true } }),
      );

      const res = spawnSync(process.execPath, [BACKFILL, '--root', root, '--json'], { cwd: REPO, encoding: 'utf8' });
      expect(res.status).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.stamped.every((s) => s.eval_stamped === false)).toBe(true);
      expect(fs.readFileSync(path.join(dirDeclined, 'SKILL.md'), 'utf8')).not.toContain('run-declined-test');
      expect(fs.readFileSync(path.join(dirThreshold, 'SKILL.md'), 'utf8')).not.toContain('run-declined-test');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('picks the newest valid matching receipt deterministically and skips receipts older than existing SKILL.md eval.date', () => {
    const root = makeTmpDir();
    const nowUtc = Date.parse('2026-12-11T12:00:00Z');
    try {
      fs.mkdirSync(path.join(root, 'config'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(root, 'config', 'locked-upstream-skills.json'));

      const pickDir = writeSkill(root, 'pick-newest', 'name: pick-newest\ndescription: Picks newest valid receipt.');
      fs.mkdirSync(path.join(pickDir, 'evals', 'receipts'), { recursive: true });
      fs.mkdirSync(path.join(pickDir, 'evals', 'results'), { recursive: true });
      fs.writeFileSync(path.join(pickDir, 'evals', 'manifest.json'), JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n');
      const makeReceipt = (dir, overrides) => ({
        score: 0.95,
        panel: ['anthropic/claude-opus-5-5'],
        date: '2026-12-01',
        pass: true,
        skill_sha256: computeSkillContentDigest(dir),
        closure_sha256: computeClosureDigest(dir, { skillsRoots: [path.join(root, 'skills')] }).digest,
        suite_sha256: computeSuiteDigest(dir).digest,
        run_id: 'run-default',
        source: 'gskills-eval',
        ...overrides,
      });
      fs.writeFileSync(
        path.join(pickDir, 'evals', 'receipts', 'eval-stamp.json'),
        JSON.stringify({ stamped: true, recorded_at: '2026-12-01T12:00:00Z', eval: makeReceipt(pickDir, { date: '2026-12-01', pass: true, score: 0.95, run_id: 'run-older-pass' }) }),
      );
      fs.writeFileSync(
        path.join(pickDir, 'evals', 'results', 'eval-stamp.json'),
        JSON.stringify({ stamped: true, recorded_at: '2026-12-10T12:00:00Z', eval: makeReceipt(pickDir, { date: '2026-12-10', pass: false, score: 0.4, run_id: 'run-newer-fail' }) }),
      );

      const tieDir = writeSkill(root, 'same-day-tie', 'name: same-day-tie\ndescription: Deterministic same-day tie breaker.');
      fs.mkdirSync(path.join(tieDir, 'evals', 'receipts'), { recursive: true });
      fs.mkdirSync(path.join(tieDir, 'evals', 'results'), { recursive: true });
      fs.writeFileSync(path.join(tieDir, 'evals', 'manifest.json'), JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n');
      fs.writeFileSync(
        path.join(tieDir, 'evals', 'receipts', 'eval-stamp.json'),
        JSON.stringify({ stamped: true, eval: makeReceipt(tieDir, { date: '2026-12-10', pass: true, score: 0.95, run_id: 'run-tie-pass' }) }),
      );
      fs.writeFileSync(
        path.join(tieDir, 'evals', 'results', 'eval-stamp.json'),
        JSON.stringify({ stamped: true, eval: makeReceipt(tieDir, { date: '2026-12-10', pass: false, score: 0.5, run_id: 'run-tie-fail' }) }),
      );

      const r1 = backfillProvenance({ root, nowUtc, gitDateFn: () => '2026-12-10' });
      expect(r1.ok).toBe(true);
      expect(r1.errors).toEqual([]);
      const pickMd = fs.readFileSync(path.join(pickDir, 'SKILL.md'), 'utf8');
      expect(pickMd).toContain('run_id: "run-newer-fail"');
      expect(pickMd).toContain('date: "2026-12-10"');
      expect(pickMd).toContain('pass: false');
      const tieMd = fs.readFileSync(path.join(tieDir, 'SKILL.md'), 'utf8');
      expect(tieMd).toContain('run_id: "run-tie-fail"');
      expect(tieMd).toContain('pass: false');

      fs.rmSync(path.join(pickDir, 'evals', 'results', 'eval-stamp.json'));
      const r2 = backfillProvenance({ root, only: ['pick-newest'], nowUtc, gitDateFn: () => '2026-12-10' });
      expect(r2.ok).toBe(true);
      expect(r2.errors).toEqual([]);
      expect(r2.unchanged).toEqual(['pick-newest']);
      expect(fs.readFileSync(path.join(pickDir, 'SKILL.md'), 'utf8')).toBe(pickMd);

      fs.writeFileSync(
        path.join(pickDir, 'evals', 'results', 'eval-stamp.json'),
        JSON.stringify({ stamped: true, recorded_at: '2026-12-11T09:00:00Z', eval: makeReceipt(pickDir, { date: '2026-12-11', pass: true, score: 0.96, run_id: 'run-dec11-pass' }) }),
      );
      const r3 = backfillProvenance({ root, only: ['pick-newest'], nowUtc, gitDateFn: () => '2026-12-10' });
      expect(r3.ok).toBe(true);
      expect(r3.errors).toEqual([]);
      expect(r3.stamped).toHaveLength(1);
      expect(r3.stamped[0].eval_stamped).toBe(true);
      const updatedMd = fs.readFileSync(path.join(pickDir, 'SKILL.md'), 'utf8');
      expect(updatedMd).toContain('run_id: "run-dec11-pass"');
      expect(updatedMd).toContain('date: "2026-12-11"');
      expect(updatedMd).toContain('pass: true');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
