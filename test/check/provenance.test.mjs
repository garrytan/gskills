import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { check } from '../../tools/check/run.mjs';
import {
  computeSkillContentDigest,
  computeSuiteDigest,
  EMPTY_CLOSURE_SHA256,
  stampSkillFrontmatter,
} from '../../lib/skill-provenance.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const RUNNER = path.join(REPO, 'tools', 'check', 'run.mjs');

function makeTmpDir(prefix = 'gskills-check-prov-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function makeMiniRepo(tmp) {
  const root = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'coverage'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools', 'check'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(root, 'config', 'locked-upstream-skills.json'));
  fs.copyFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), path.join(root, 'coverage', 'gbrain-skills.json'));
  fs.writeFileSync(
    path.join(root, 'tools', 'check', 'allow.json'),
    JSON.stringify([
      {
        rule: 'provenance',
        code: 'DESCRIPTION_MULTILINE',
        path: 'skills/baselined-multi/SKILL.md',
        downgrade: 'warning',
        reason: 'Existing unlocked multiline description baselined for Wave 1.',
      },
    ], null, 2),
  );
  return root;
}

function writeSkill(root, slug, frontmatter, body = '\n# Demo\n\nWorkflow instructions.\n', extra = {}) {
  const dir = path.join(root, 'skills', slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\n' + frontmatter.trimEnd() + '\n---\n' + body);
  for (const [rel, content] of Object.entries(extra)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

describe('tools/check/run.mjs warning channel, --warnings, --fail-on, and allow.json downgrade', () => {
  test('piped Node JSON includes the entire warnings array', () => {
    const result = spawnSync('bash', ['-o', 'pipefail', '-c', 'node tools/check/run.mjs --only provenance --json | cat'], {
      cwd: REPO, encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    const doc = JSON.parse(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.warnings).toEqual(check(REPO, { only: ['provenance'] }).warnings);
  });

  test('default run exits 0 with empty stdout and compact stderr warning summary; --warnings=full lists warnings; --warnings=none suppresses stderr; --fail-on warning flips BOTH JSON ok and exit code', () => {
    const def = spawnSync(process.execPath, [RUNNER, '--only', 'provenance'], { cwd: REPO, encoding: 'utf8' });
    expect(def.status).toBe(0);
    expect(def.stdout.trim()).toBe('');
    expect(def.stderr).toContain('passed with');
    expect(def.stderr).toContain('DESCRIPTION_MULTILINE=');
    expect(def.stderr).toContain('PROVENANCE_MISSING=');
    expect(def.stderr).toContain('PROVENANCE_UPSTREAM_LOCKED=');

    const none = spawnSync(process.execPath, [RUNNER, '--only', 'provenance', '--warnings=none'], { cwd: REPO, encoding: 'utf8' });
    expect(none.status).toBe(0);
    expect(none.stderr).not.toContain('DESCRIPTION_MULTILINE=');
    expect(none.stderr).not.toContain('PROVENANCE_MISSING=');

    const full = spawnSync(process.execPath, [RUNNER, '--only', 'provenance', '--warnings=full'], { cwd: REPO, encoding: 'utf8' });
    expect(full.status).toBe(0);
    expect(full.stderr).toContain('PROVENANCE_UPSTREAM_LOCKED');
    expect(full.stderr).toContain('DESCRIPTION_MULTILINE');

    const failWarnJson = spawnSync(process.execPath, [RUNNER, '--only', 'provenance', '--fail-on', 'warning', '--json'], { cwd: REPO, encoding: 'utf8' });
    expect(failWarnJson.status).toBe(1);
    const parsed = JSON.parse(failWarnJson.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.warnings.length).toBeGreaterThan(0);

    const okJson = spawnSync(process.execPath, [RUNNER, '--only', 'provenance', '--json'], { cwd: REPO, encoding: 'utf8' });
    expect(okJson.status).toBe(0);
    const okParsed = JSON.parse(okJson.stdout);
    expect(okParsed.ok).toBe(true);
    expect(okParsed.findings).toEqual([]);
    expect(okParsed.warnings.length).toBeGreaterThan(0);
  });

  test('new unlocked skill with multiline description is a blocking error while baselined allow.json entry downgrades to warning; grader-only edit emits EVAL_STALE warning', () => {
    const tmp = makeTmpDir();
    try {
      const root = makeMiniRepo(tmp);
      writeSkill(root, 'new-multi', 'name: new-multi\ndescription: >\n  A folded multiline description on a new skill.');
      writeSkill(root, 'baselined-multi', 'name: baselined-multi\ndescription: >\n  A baselined multiline description downgraded to warning.');
      writeSkill(root, 'academic-verify', 'name: academic-verify\ndescription: >\n  Locked upstream skill stays untouched.');
      const graded = writeSkill(
        root,
        'graded-one',
        'name: graded-one\ndescription: Single line description.',
        '\n# Graded One\n\nConcrete instructions.\n',
        {
          'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.9 }) + '\n',
          'evals/grader.mjs': 'export const ok = true;\n',
        },
      );
      const skillSha = computeSkillContentDigest(graded);
      const suiteSha = computeSuiteDigest(graded).digest;
      stampSkillFrontmatter(graded, {
        model: 'anthropic/claude-opus-5-5',
        updatedAt: '2026-12-11',
        evalData: {
          score: 0.95,
          panel: ['anthropic/claude-opus-5-5'],
          date: '2026-12-11',
          pass: true,
          skill_sha256: skillSha,
          closure_sha256: EMPTY_CLOSURE_SHA256,
          suite_sha256: suiteSha,
          run_id: 'run-check-1',
          source: 'gskills-eval',
        },
        nowUtc: Date.parse('2026-12-11T12:00:00Z'),
      });
      // Grader-only mutation
      fs.writeFileSync(path.join(graded, 'evals', 'grader.mjs'), 'export const ok = false;\n');

      const res = check(root, { only: ['provenance'] });
      expect(res.findings.length).toBeGreaterThan(0);
      // New multiline skill MUST be a blocking error
      expect(res.findings.some((f) => f.code === 'DESCRIPTION_MULTILINE' && f.path.includes('new-multi'))).toBe(true);
      // Baselined multiline skill MUST be downgraded from error -> warning
      expect(res.findings.some((f) => f.path.includes('baselined-multi'))).toBe(false);
      expect(res.warnings.some((w) => w.code === 'DESCRIPTION_MULTILINE' && w.path.includes('baselined-multi'))).toBe(true);
      // Locked upstream skill MUST NOT error and MUST emit PROVENANCE_UPSTREAM_LOCKED warning
      expect(res.findings.some((f) => f.path.includes('academic-verify'))).toBe(false);
      expect(res.warnings.some((w) => w.code === 'PROVENANCE_UPSTREAM_LOCKED' && w.path.includes('academic-verify'))).toBe(true);
      // Grader-only edit MUST emit EVAL_STALE warning
      expect(res.warnings.some((w) => w.code === 'EVAL_STALE' && w.path.includes('graded-one'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('provenance rule fails closed on LOCKED_REGISTRY_DRIFT, LOCKED_REGISTRY_INVALID, and LOCKED_REGISTRY_MISSING', () => {
    const tmp = makeTmpDir();
    try {
      const root = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(root, 'config'), { recursive: true });
      fs.mkdirSync(path.join(root, 'coverage'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), path.join(root, 'coverage', 'gbrain-skills.json'));
      const regPath = path.join(root, 'config', 'locked-upstream-skills.json');

      // 1. Missing registry
      const missingRes = check(root, { only: ['provenance'] });
      expect(missingRes.findings.some((f) => f.code === 'LOCKED_REGISTRY_MISSING')).toBe(true);

      // 2. Corrupt registry JSON
      fs.writeFileSync(regPath, '{corrupt');
      const invalidRes = check(root, { only: ['provenance'] });
      expect(invalidRes.findings.some((f) => f.code === 'LOCKED_REGISTRY_INVALID')).toBe(true);

      // 3. Drifted registry (missing a locked skill)
      const orig = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), 'utf8'));
      fs.writeFileSync(regPath, JSON.stringify({ ...orig, skills: orig.skills.slice(1) }, null, 2) + '\n');
      const driftRes = check(root, { only: ['provenance'] });
      expect(driftRes.findings.some((f) => f.code === 'LOCKED_REGISTRY_DRIFT')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
