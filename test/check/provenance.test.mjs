import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { check } from '../../tools/check/run.mjs';
import {
  checkDescriptionSingleLine,
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  EMPTY_CLOSURE_SHA256,
  loadLockedUpstreamSkills,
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
          'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'graded-one', pass_threshold: 0.9, tasks: [{ id: 't1', file: 'tasks/t1.json' }] }) + '\n',
          'evals/tasks/t1.json': JSON.stringify({ id: 't1', prompt: 'Grade sample output.' }) + '\n',
          'evals/grader.mjs': 'export const ok = true;\n',
        },
      );
      const skillSha = computeSkillContentDigest(graded);
      const suiteSha = computeSuiteDigest(graded).digest;
      const gradedMd = path.join(graded, 'SKILL.md');
      fs.writeFileSync(
        gradedMd,
        fs.readFileSync(gradedMd, 'utf8').replace(
          '\n---\n',
          [
            '',
            'authored_by: anthropic/claude-opus-5-5',
            'updated_at: "2026-12-11"',
            'eval:',
            '  score: 0.95',
            '  panel:',
            '    - anthropic/claude-opus-5-5',
            '  date: "2026-12-11"',
            '  pass: true',
            '  skill_sha256: "' + skillSha + '"',
            '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
            '  suite_sha256: "' + suiteSha + '"',
            '  run_id: "run-check-1"',
            '  source: "gskills-eval"',
            '---',
            '',
          ].join('\n'),
        ),
      );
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

  test('every provenance DESCRIPTION_MULTILINE allow.json entry matches a live unlocked multiline skill', () => {
    const allow = JSON.parse(fs.readFileSync(path.join(REPO, 'tools', 'check', 'allow.json'), 'utf8'));
    const locked = loadLockedUpstreamSkills({ root: REPO }).skills;
    const entries = allow.filter((e) => e.rule === 'provenance' && e.code === 'DESCRIPTION_MULTILINE');
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const full = path.join(REPO, entry.path);
      expect(fs.existsSync(full), 'stale allow.json path: ' + entry.path).toBe(true);
      const slug = entry.path.split('/')[1];
      expect(locked.has(slug), 'locked skill in DESCRIPTION_MULTILINE allow.json: ' + slug).toBe(false);
      const desc = checkDescriptionSingleLine(fs.readFileSync(full, 'utf8'));
      expect(desc.singleLine, 'unused DESCRIPTION_MULTILINE allow.json entry for single-line skill: ' + entry.path).toBe(false);
    }
  });

  test('B1/B2/B3/B4/B5/B6: public repo provenance rule enforces strict UTF-8, manifest tasks, exec bit, composes namespaces, EACCES resilience, and full description spans', () => {
    const tmp = makeTmpDir();
    const lockedDirs = [];
    try {
      const root = makeMiniRepo(tmp);
      const nowUtc = Date.UTC(2026, 11, 11, 12, 0, 0);

      // B1: invalid UTF-8 bytes and NUL bytes fail through tools/check/run.mjs --only provenance; valid UTF-8 passes
      const badUtf8Dir = path.join(root, 'skills', 'bad-utf8');
      fs.mkdirSync(badUtf8Dir, { recursive: true });
      fs.writeFileSync(
        path.join(badUtf8Dir, 'SKILL.md'),
        Buffer.concat([
          Buffer.from('---\nname: bad-utf8\ndescription: Valid header.\n---\n# Body\n', 'utf8'),
          Buffer.from([0x96, 0x80, 0x0a]),
        ]),
      );
      const nulDir = path.join(root, 'skills', 'nul-skill');
      fs.mkdirSync(nulDir, { recursive: true });
      fs.writeFileSync(
        path.join(nulDir, 'SKILL.md'),
        Buffer.concat([
          Buffer.from('---\nname: nul-skill\ndescription: Valid header.\n---\n# Body\n', 'utf8'),
          Buffer.from([0x00, 0x0a]),
        ]),
      );
      const goodUtf8Dir = writeSkill(
        root,
        'good-utf8',
        'name: good-utf8\ndescription: Single-line UTF-8 description.\nauthored_by: human/maintainer\nupdated_at: "2026-12-11"',
        '\n# Good\n\nValid UTF-8 prose — ok.\n',
      );
      expect(fs.existsSync(goodUtf8Dir)).toBe(true);

      // B6: blank-line indented continuation blocks as DESCRIPTION_MULTILINE; indented comment after single-line passes
      writeSkill(
        root,
        'blank-cont',
        'name: blank-cont\ndescription: First clause here.\n\n  Second clause.\nauthored_by: human/maintainer\nupdated_at: "2026-12-11"',
        '\n# Blank Cont\n',
      );
      writeSkill(
        root,
        'indented-comment',
        'name: indented-comment\ndescription: Single line description.\n  # indented YAML comment\nauthored_by: human/maintainer\nupdated_at: "2026-12-11"',
        '\n# Indented Comment\n',
      );

      const first = check(root, { only: ['provenance'], nowUtc });
      expect(first.findings.some((f) => f.path === 'skills/bad-utf8/SKILL.md' && f.code === 'PROVENANCE_UNREADABLE')).toBe(true);
      expect(first.findings.some((f) => f.path === 'skills/nul-skill/SKILL.md' && f.code === 'PROVENANCE_UNREADABLE')).toBe(true);
      expect(first.findings.some((f) => f.path === 'skills/good-utf8/SKILL.md')).toBe(false);
      expect(first.findings.some((f) => f.path === 'skills/blank-cont/SKILL.md' && f.code === 'DESCRIPTION_MULTILINE')).toBe(true);
      expect(first.findings.some((f) => f.path === 'skills/indented-comment/SKILL.md' && f.code === 'DESCRIPTION_MULTILINE')).toBe(false);
      expect(first.warnings.some((w) => w.path === 'skills/indented-comment/SKILL.md' && w.code === 'DESCRIPTION_MULTILINE')).toBe(false);

      // B2 + B3: manifest-referenced task under runs/ and executable bit on scripts/start bind freshness
      const freshDir = writeSkill(
        root,
        'fresh-suite',
        'name: fresh-suite\ndescription: Runs a helper script with evals.',
        '\n# Fresh\n\nRun ./scripts/start.\n',
        {
          'scripts/start': '#!/bin/sh\necho hi\n',
          'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'fresh-suite', pass_threshold: 0.9, tasks: [{ id: 't1', file: 'runs/task.json' }] }) + '\n',
          'evals/runs/task.json': JSON.stringify({ id: 't1', prompt: 'Original prompt' }) + '\n',
          'evals/runs/scratch.log': 'staged run log\n',
          'evals/runs/helper.mjs': 'export const pass = true;\n',
          'evals/tasks/unreferenced.log': 'inert unstaged scratch\n',
        },
      );
      const scriptPath = path.join(freshDir, 'scripts', 'start');
      fs.chmodSync(scriptPath, 0o755);
      const skillSha = computeSkillContentDigest(freshDir);
      const suiteSha = computeSuiteDigest(freshDir).digest;
      fs.writeFileSync(
        path.join(freshDir, 'SKILL.md'),
        [
          '---',
          'name: fresh-suite',
          'description: Runs a helper script with evals.',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'eval:',
          '  score: 0.95',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + skillSha + '"',
          '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
          '  suite_sha256: "' + suiteSha + '"',
          '  run_id: "run-b2-b3"',
          '  source: "gskills-eval"',
          '---',
          '',
          '# Fresh',
          '',
          'Run ./scripts/start.',
          '',
        ].join('\n'),
      );
      // Real inert-output controls: unreferenced unstaged evals/tasks/ scratch and outside-suite run logs stay fresh
      fs.writeFileSync(path.join(freshDir, 'evals', 'tasks', 'unreferenced.log'), 'updated unstaged task scratch\n');
      const outsideRuns = path.join(tmp, 'outside-runs');
      fs.mkdirSync(outsideRuns, { recursive: true });
      fs.writeFileSync(path.join(outsideRuns, 'run.log'), 'outside suite output\n');
      const okFresh = check(root, { only: ['provenance'], nowUtc });
      expect(okFresh.warnings.filter((w) => w.path === 'skills/fresh-suite/SKILL.md' && (w.code === 'EVAL_STALE' || w.code === 'EVAL_SUITE_UNAVAILABLE'))).toEqual([]);

      // Staged evals/runs/ entries (even .log or helper files) ARE copied into graderDir and trigger EVAL_STALE when mutated
      fs.writeFileSync(path.join(freshDir, 'evals', 'runs', 'scratch.log'), 'mutated staged run log\n');
      const staleStagedLog = check(root, { only: ['provenance'], nowUtc });
      expect(staleStagedLog.warnings.some((w) => w.path === 'skills/fresh-suite/SKILL.md' && w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(path.join(freshDir, 'evals', 'runs', 'scratch.log'), 'staged run log\n');

      fs.writeFileSync(path.join(freshDir, 'evals', 'runs', 'helper.mjs'), 'export const pass = false;\n');
      const staleHelper = check(root, { only: ['provenance'], nowUtc });
      expect(staleHelper.warnings.some((w) => w.path === 'skills/fresh-suite/SKILL.md' && w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(path.join(freshDir, 'evals', 'runs', 'helper.mjs'), 'export const pass = true;\n');

      // Editing manifest-listed evals/runs/task.json triggers EVAL_STALE
      fs.writeFileSync(path.join(freshDir, 'evals', 'runs', 'task.json'), JSON.stringify({ id: 't1', prompt: 'Mutated prompt' }) + '\n');
      const staleTask = check(root, { only: ['provenance'], nowUtc });
      expect(staleTask.warnings.some((w) => w.path === 'skills/fresh-suite/SKILL.md' && w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(path.join(freshDir, 'evals', 'runs', 'task.json'), JSON.stringify({ id: 't1', prompt: 'Original prompt' }) + '\n');

      // Dropping exec bit on scripts/start triggers EVAL_STALE
      fs.chmodSync(scriptPath, 0o644);
      const staleMode = check(root, { only: ['provenance'], nowUtc });
      expect(staleMode.warnings.some((w) => w.path === 'skills/fresh-suite/SKILL.md' && w.code === 'EVAL_STALE' && w.reason === 'skill_sha256_mismatch')).toBe(true);
      fs.chmodSync(scriptPath, 0o755);

      // B4: partner:helper does not bind bare helper, while gsk:helper resolves bundled helper
      writeSkill(root, 'helper', 'name: helper\ndescription: Bundled helper.', '\n# Helper\n');
      const gskParent = writeSkill(
        root,
        'gsk-parent',
        'name: gsk-parent\ndescription: Uses bundled helper.\ncomposes:\n  - skill: gsk:helper\n    mode: required',
        '\n# Gsk Parent\n',
        {
          'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'gsk-parent', pass_threshold: 0.9, tasks: [{ id: 't1', file: 'tasks/t1.json' }] }) + '\n',
          'evals/tasks/t1.json': JSON.stringify({ id: 't1', prompt: 'Verify gsk parent.' }) + '\n',
        },
      );
      const gskClosure = computeClosureDigest(gskParent, { skillsRoots: [path.join(root, 'skills')] });
      expect(gskClosure.ok).toBe(true);
      fs.writeFileSync(
        path.join(gskParent, 'SKILL.md'),
        [
          '---',
          'name: gsk-parent',
          'description: Uses bundled helper.',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'composes:',
          '  - skill: gsk:helper',
          '    mode: required',
          'eval:',
          '  score: 0.95',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + computeSkillContentDigest(gskParent) + '"',
          '  closure_sha256: "' + gskClosure.digest + '"',
          '  suite_sha256: "' + computeSuiteDigest(gskParent).digest + '"',
          '  run_id: "run-b4-ok"',
          '  source: "gskills-eval"',
          '---',
          '',
          '# Gsk Parent',
          '',
        ].join('\n'),
      );
      const partnerParent = writeSkill(
        root,
        'partner-parent',
        'name: partner-parent\ndescription: Uses external helper.\nauthored_by: anthropic/claude-opus-5-5\nupdated_at: "2026-12-11"\ncomposes:\n  - skill: partner:helper\n    mode: required\neval:\n  score: 0.95\n  panel:\n    - anthropic/claude-opus-5-5\n  date: "2026-12-11"\n  pass: true\n  skill_sha256: "' + 'a'.repeat(64) + '"\n  closure_sha256: "' + gskClosure.digest + '"\n  suite_sha256: "' + 'b'.repeat(64) + '"\n  run_id: "run-b4-bad"\n  source: "gskills-eval"',
        '\n# Partner Parent\n',
      );
      expect(fs.existsSync(partnerParent)).toBe(true);
      const nsCheck = check(root, { only: ['provenance'], nowUtc });
      expect(nsCheck.warnings.filter((w) => w.path === 'skills/gsk-parent/SKILL.md' && w.code === 'EVAL_STALE')).toEqual([]);
      expect(nsCheck.warnings.some((w) => w.path === 'skills/partner-parent/SKILL.md' && w.code === 'EVAL_STALE' && w.reason === 'closure_unavailable')).toBe(true);

      // B5: unreadable evals/ subdirectory reports EVAL_SUITE_UNAVAILABLE instead of crashing repo check (git-indexed repo like CI)
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const subDir = path.join(freshDir, 'evals', 'locked-sub');
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, 'case.json'), '{}\n');
        const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
        expect(spawnSync('git', ['-C', root, 'init', '-q'], { env: gitEnv }).status).toBe(0);
        expect(spawnSync('git', ['-C', root, 'add', '.'], { env: gitEnv }).status).toBe(0);
        fs.chmodSync(subDir, 0o000);
        lockedDirs.push(subDir);
        const eaccesRes = check(root, { only: ['provenance'], nowUtc });
        expect(eaccesRes.warnings.some((w) => w.path === 'skills/fresh-suite/SKILL.md' && w.code === 'EVAL_SUITE_UNAVAILABLE')).toBe(true);
      }
    } finally {
      for (const d of lockedDirs) {
        try { fs.chmodSync(d, 0o755); } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
