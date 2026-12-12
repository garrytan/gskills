import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CANONICAL_MODELS,
  EMPTY_CLOSURE_SHA256,
  EVAL_SOURCES,
  MODEL_CROSSWALK,
  PROVENANCE_FRONTMATTER_KEYS,
  WAVE1_FRONTMATTER_KEYS,
  checkDescriptionSingleLine,
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  detectCatchallBucket,
  isLockedUpstreamSkill,
  loadLockedUpstreamSkills,
  normalizeAuthorModel,
  splitSkillDocument,
  stripProvenanceFrontmatter,
  validateCanonicalAuthoredBy,
  validateCanonicalPanelModel,
  validateEvalBlock,
  validateIsoDate,
  validateMece,
  validateSkillProvenance,
} from '../../lib/skill-provenance.mjs';
import { copyLib } from '../../lib/install/shared.mjs';
import { parseFrontmatter as checkParseFrontmatter } from '../../tools/check/lib.mjs';
import { parseFrontmatter as utilParseFrontmatter } from '../../lib/install/util.mjs';
import { checkSkill, KEYS } from '../../lib/load-check.mjs';
import { inspectSkillDescriptionState, splitFrontmatterRaw } from '../../lib/install/sync-discovery.mjs';
import { parseSkillDoc, SKILL_FILE_CAP_BYTES } from '../../lib/core/yaml.js';
import { loadPublicEvalPack, stagePublicEvalPack } from '../../runner/src/co-located.ts';

const REPO = path.resolve(import.meta.dir, '..', '..');

const validEval = {
  score: 1, panel: ['anthropic/claude-opus-5-5'], date: '2025-01-01', pass: true,
  skill_sha256: 'a'.repeat(64), closure_sha256: EMPTY_CLOSURE_SHA256, suite_sha256: 'b'.repeat(64),
  run_id: 'example-run', source: 'gskills-eval',
};

test('eval rejects unknown keys', () => {
  expect(validateEvalBlock({ ...validEval, extra: true }).map((e) => e.code)).toEqual(['EVAL_SCHEMA_INVALID']);
});

test('a nested quoted date does not satisfy the direct eval.date quoting check', () => {
  const rawFmLines = ['eval:', '  extra:', '    date: "2025-01-01"', '  date: 2025-01-01'];
  expect(validateEvalBlock(validEval, { rawFmLines })).toContainEqual(expect.objectContaining({ code: 'EVAL_SCHEMA_INVALID', line: 5 }));
});

function makeTmpDir(prefix = 'gskills-prov-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function writeSkill(root, slug, frontmatter, body = '\n# Demo\n\nConcrete instructions for this workflow.\n', extraFiles = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  const text = '---\n' + frontmatter.trimEnd() + '\n---\n' + body;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

describe('locked-upstream-skills registry', () => {
  test('matches coverage/gbrain-skills.json parity with sorted unique slugs', () => {
    const reg = loadLockedUpstreamSkills();
    const cov = JSON.parse(fs.readFileSync(path.join(REPO, 'coverage', 'gbrain-skills.json'), 'utf8'));
    const covSlugs = Object.entries(cov.skills)
      .filter(([, meta]) => meta?.disposition === 'move' && meta?.maintained_in !== 'gskills')
      .map(([slug]) => slug)
      .sort();
    expect(reg.list).toEqual(covSlugs);
    expect(reg.skills.size).toBe(covSlugs.length);
    expect(reg.list.length).toBe(25);
    expect(isLockedUpstreamSkill('academic-verify')).toBe(true);
    expect(isLockedUpstreamSkill('brain-pdf')).toBe(true);
    expect(isLockedUpstreamSkill('nonexistent-custom-skill')).toBe(false);
  });

  test('fails closed on missing, invalid JSON, symlinked, bad schema, or duplicate registry', () => {
    const tmp = makeTmpDir('gskills-reg-');
    try {
      expect(() => loadLockedUpstreamSkills({ filePath: path.join(tmp, 'missing.json') })).toThrow(/missing|unreadable/i);

      const badJson = path.join(tmp, 'bad.json');
      fs.writeFileSync(badJson, '{ broken');
      expect(() => loadLockedUpstreamSkills({ filePath: badJson })).toThrow(/invalid JSON/i);

      const realReg = path.join(tmp, 'real.json');
      fs.writeFileSync(realReg, JSON.stringify({ schema_version: 1, skills: ['brain-search'] }));
      const linkReg = path.join(tmp, 'link.json');
      fs.symlinkSync(realReg, linkReg);
      expect(() => loadLockedUpstreamSkills({ filePath: linkReg })).toThrow(/symbolic link/i);

      const badVer = path.join(tmp, 'bad-ver.json');
      fs.writeFileSync(badVer, JSON.stringify({ schema_version: 2, skills: ['brain-search'] }));
      expect(() => loadLockedUpstreamSkills({ filePath: badVer })).toThrow(/schema_version/i);

      const badSlug = path.join(tmp, 'bad-slug.json');
      fs.writeFileSync(badSlug, JSON.stringify({ schema_version: 1, skills: ['Bad_Slug'] }));
      expect(() => loadLockedUpstreamSkills({ filePath: badSlug })).toThrow(/invalid skill slug/i);

      const dupSlug = path.join(tmp, 'dup-slug.json');
      fs.writeFileSync(dupSlug, JSON.stringify({ schema_version: 1, skills: ['brain-search', 'brain-search'] }));
      expect(() => loadLockedUpstreamSkills({ filePath: dupSlug })).toThrow(/duplicate/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('works cleanly in a relocated runtime copy with repo checkout and coverage/ absent', () => {
    const tmp = makeTmpDir('gskills-reloc-prov-');
    try {
      copyLib(REPO, path.join(tmp, 'lib'));
      fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
      fs.copyFileSync(
        path.join(REPO, 'config', 'locked-upstream-skills.json'),
        path.join(tmp, 'config', 'locked-upstream-skills.json'),
      );
      expect(fs.existsSync(path.join(tmp, 'coverage'))).toBe(false);
      expect(fs.existsSync(path.join(tmp, 'lib', 'install'))).toBe(false);

      const res = spawnSync(
        process.execPath,
        [
          '-e',
          "import { loadLockedUpstreamSkills, isLockedUpstreamSkill } from './lib/skill-provenance.mjs'; const r = loadLockedUpstreamSkills(); console.log(JSON.stringify({ n: r.list.length, locked: isLockedUpstreamSkill('academic-verify') }));",
        ],
        { cwd: tmp, encoding: 'utf8' },
      );
      expect(res.status, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout.trim());
      expect(out.n).toBe(25);
      expect(out.locked).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('canonical <provider>/<model> crosswalk and strict calendar date', () => {
  test('crosswalk covers every model id in runner/policy.json with canonical <provider>/<model> ids', () => {
    const policy = JSON.parse(fs.readFileSync(path.join(REPO, 'runner', 'policy.json'), 'utf8'));
    const allIds = new Set();
    for (const [k, v] of Object.entries(policy.models ?? {})) {
      allIds.add(k);
      if (typeof v?.model === 'string') allIds.add(v.model);
    }
    for (const v of Object.values(policy.roles ?? {})) {
      if (typeof v === 'string') allIds.add(v);
    }
    for (const id of allIds) {
      const mapped = normalizeAuthorModel(id, { allowHuman: false, allowPreProvenance: false });
      expect(mapped.ok, 'Failed to normalize policy model: ' + id).toBe(true);
      expect(mapped.canonical).toMatch(/^[a-z0-9-]+\/[a-z0-9._-]+$/);
    }
    for (const [policyKey, meta] of Object.entries(policy.models ?? {})) {
      const mapped = normalizeAuthorModel(policyKey, { allowHuman: false, allowPreProvenance: false });
      expect(mapped.ok, 'Missing policy model in crosswalk: ' + policyKey).toBe(true);
      const entry = CANONICAL_MODELS[mapped.canonical];
      expect(entry, 'Missing CANONICAL_MODELS entry for ' + mapped.canonical).toBeDefined();
      expect(entry.provider, 'Provider drift for ' + policyKey).toBe(meta.provider);
      expect(entry.roles, 'Role drift for ' + policyKey).toEqual(meta.roles);
      expect(entry.retired, 'Retired flag drift for ' + policyKey).toBe(Boolean(meta.refused_because));
    }
    expect(CANONICAL_MODELS['openai/gpt-6.3-astra'].roles).toEqual(['judge', 'adjudicator']);
    expect(validateCanonicalAuthoredBy('openai/gpt-6.3-astra').ok).toBe(true);
    expect(validateCanonicalPanelModel('openai/gpt-6.3-astra').ok).toBe(true);
    const modelsDoc = JSON.parse(fs.readFileSync(path.join(REPO, 'config', 'models.json'), 'utf8'));
    for (const id of Object.keys(modelsDoc.models ?? {})) {
      const mapped = normalizeAuthorModel(id, { allowHuman: false, allowPreProvenance: false });
      expect(mapped.ok, 'Failed to normalize config/models.json model: ' + id).toBe(true);
      expect(mapped.canonical).toMatch(/^[a-z0-9-]+\/[a-z0-9._-]+$/);
    }
    expect(MODEL_CROSSWALK['claude-opus-5-5']).toBe('anthropic/claude-opus-5-5');
    expect(MODEL_CROSSWALK['gpt-6.3-astra']).toBe('openai/gpt-6.3-astra');
    expect(MODEL_CROSSWALK['gpt-6.2-astra']).toBe('openai/gpt-6.2-astra');
    expect(Object.keys(CANONICAL_MODELS).length).toBeGreaterThan(5);
  });

  test('validateCanonicalAuthoredBy accepts human/<slug>, unknown/pre-provenance, canonical <provider>/<model> and rejects bare ids', () => {
    expect(validateCanonicalAuthoredBy('human/maintainer').ok).toBe(true);
    expect(validateCanonicalAuthoredBy('unknown/pre-provenance').ok).toBe(true);
    expect(validateCanonicalAuthoredBy('anthropic/claude-opus-5-5').ok).toBe(true);
    expect(validateCanonicalAuthoredBy('google/gemini-4-neon').ok).toBe(true);
    expect(validateCanonicalAuthoredBy('openai/gpt-6.2-astra').ok).toBe(true);
    expect(validateCanonicalAuthoredBy('x-ai/grok-4.7').ok).toBe(true);

    const bare = validateCanonicalAuthoredBy('claude-opus-5-5');
    expect(bare.ok).toBe(false);
    expect(normalizeAuthorModel('claude-opus-5-5')).toMatchObject({ ok: true, canonical: 'anthropic/claude-opus-5-5' });

    expect(validateCanonicalPanelModel('human/maintainer').ok).toBe(false);
    expect(validateCanonicalPanelModel('anthropic/claude-opus-5-5').ok).toBe(true);
    expect(validateCanonicalAuthoredBy('Human').ok).toBe(false);
    expect(validateCanonicalAuthoredBy('unknown-lab/model-1').ok).toBe(false);
    expect(validateCanonicalAuthoredBy('').ok).toBe(false);
  });

  test('strict YYYY-MM-DD calendar validator rejects Date objects, unquoted dates, impossible dates, and future dates (> UTC today + 1d)', () => {
    const fixedNow = Date.parse('2026-12-11T12:00:00Z');
    expect(validateIsoDate('2026-12-11', { nowUtc: fixedNow, rawYamlRest: '"2026-12-11"' }).ok).toBe(true);
    expect(validateIsoDate('2024-02-29', { nowUtc: fixedNow, rawYamlRest: '"2024-02-29"' }).ok).toBe(true); // leap year
    expect(validateIsoDate('2025-02-29', { nowUtc: fixedNow }).ok).toBe(false); // non-leap year
    expect(validateIsoDate('2026-02-30', { nowUtc: fixedNow }).ok).toBe(false); // impossible calendar date
    expect(validateIsoDate('2026-13-01', { nowUtc: fixedNow }).ok).toBe(false);
    expect(validateIsoDate('2026-12-12', { nowUtc: fixedNow }).ok).toBe(true); // UTC+1d grace
    expect(validateIsoDate('2026-12-13', { nowUtc: fixedNow }).ok).toBe(false); // > UTC+1d rejected
    expect(validateIsoDate(new Date('2026-12-11'), { nowUtc: fixedNow }).ok).toBe(false);
    expect(validateIsoDate('2026-12-11', { nowUtc: fixedNow, rawYamlRest: '2026-12-11' }).ok).toBe(false); // unquoted YAML date
  });
});

describe('digest binding, grader-only freshness, and eval validation', () => {
  test('computeSkillContentDigest ignores provenance metadata & evals/ but tracks content, boundaries, and scripts', () => {
    const tmp = makeTmpDir('gskills-dig-');
    try {
      const dir = writeSkill(
        tmp,
        'demo-skill',
        'name: demo-skill\ndescription: Build deterministic PDFs from markdown tables.',
        '\n# Demo Skill\n\nFollow these concrete steps.\n',
        {
          'scripts/run.mjs': 'console.log(1);\n',
          'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'demo-skill', pass_threshold: 0.9, tasks: [{ id: 't1', file: 'tasks/t1.json' }] }) + '\n',
          'evals/tasks/t1.json': JSON.stringify({ id: 't1', prompt: 'Build deterministic PDF.' }) + '\n',
          'evals/grader.mjs': 'export const score = 1;\n',
        },
      );
      const base = computeSkillContentDigest(dir);
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      const suiteBefore = computeSuiteDigest(dir);
      expect(suiteBefore.available).toBe(true);
      expect(suiteBefore.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(suiteBefore.pass_threshold).toBe(0.9);

      // Adding authored_by, updated_at, and eval MUST NOT change skill_sha256!
      const mdPath = path.join(dir, 'SKILL.md');
      fs.writeFileSync(
        mdPath,
        fs.readFileSync(mdPath, 'utf8').replace(
          '\n---\n',
          [
            '',
            'authored_by: anthropic/claude-opus-5-5',
            'updated_at: "2026-12-11"',
            'eval:',
            '  score: 1',
            '  panel:',
            '    - anthropic/claude-opus-5-5',
            '  date: "2026-12-11"',
            '  pass: true',
            '  skill_sha256: "' + base + '"',
            '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
            '  suite_sha256: "' + suiteBefore.digest + '"',
            '  run_id: "run-demo-001"',
            '  source: "deterministic"',
            '---',
            '',
          ].join('\n'),
        ),
      );
      expect(computeSkillContentDigest(dir)).toBe(base);

      // Mutating evals/grader.mjs MUST NOT change skill_sha256, MUST change suite_sha256!
      fs.writeFileSync(path.join(dir, 'evals', 'grader.mjs'), 'export const score = 0.5;\n');
      expect(computeSkillContentDigest(dir)).toBe(base);
      const suiteAfter = computeSuiteDigest(dir);
      expect(suiteAfter.digest).not.toBe(suiteBefore.digest);

      // Mutating scripts/run.mjs changes skill_sha256
      fs.writeFileSync(path.join(dir, 'scripts', 'run.mjs'), 'console.log(2);\n');
      expect(computeSkillContentDigest(dir)).not.toBe(base);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('grader-only mutation triggers EVAL_STALE_SUITE and pass_threshold mismatch triggers error', () => {
    const tmp = makeTmpDir('gskills-grader-');
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const dir = writeSkill(
        skillsRoot,
        'graded-skill',
        'name: graded-skill\ndescription: Validate hardware layouts cleanly.',
        '\n# Graded Skill\n\nDo the work.\n',
        {
          'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'graded-skill', pass_threshold: 0.9, tasks: [{ id: 'c1', file: 'tasks/c1.json' }] }) + '\n',
          'evals/tasks/c1.json': JSON.stringify({ id: 'c1', prompt: 'Validate hardware layout.' }) + '\n',
          'evals/grader.mjs': 'export function grade() { return true; }\n',
        },
      );
      const digest = computeSkillContentDigest(dir);
      const suiteBefore = computeSuiteDigest(dir).digest;
      const nowUtc = Date.parse('2026-12-11T12:00:00Z');

      const mdPath = path.join(dir, 'SKILL.md');
      fs.writeFileSync(
        mdPath,
        fs.readFileSync(mdPath, 'utf8').replace(
          '\n---\n',
          [
            '',
            'authored_by: anthropic/claude-opus-5-5',
            'updated_at: "2026-12-11"',
            'eval:',
            '  score: 0.92',
            '  panel:',
            '    - anthropic/claude-opus-5-5',
            '  date: "2026-12-11"',
            '  pass: true',
            '  skill_sha256: "' + digest + '"',
            '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
            '  suite_sha256: "' + suiteBefore + '"',
            '  run_id: "run-001"',
            '  source: "gskills-eval"',
            '---',
            '',
          ].join('\n'),
        ),
      );

      const okRes = validateSkillProvenance(dir, { skillsRoots: [skillsRoot], nowUtc });
      expect(okRes.errors).toEqual([]);
      expect(okRes.warnings).toEqual([]);

      // Mutate ONLY evals/grader.mjs while keeping SKILL.md and cases.json untouched
      fs.writeFileSync(path.join(dir, 'evals', 'grader.mjs'), 'export function grade() { return false; }\n');
      const staleRes = validateSkillProvenance(dir, { skillsRoots: [skillsRoot], nowUtc });
      expect(staleRes.errors).toEqual([]);
      expect(staleRes.warnings.map((w) => w.code)).toContain('EVAL_STALE');
      expect(staleRes.warnings.some((w) => w.reason === 'suite_sha256_mismatch')).toBe(true);

      // Raising pass_threshold in evals/manifest.json above eval.score flags below_live_pass_threshold
      fs.writeFileSync(path.join(dir, 'evals', 'manifest.json'), JSON.stringify({ schema_version: 1, skill: 'graded-skill', pass_threshold: 0.95, tasks: [{ id: 'c1', file: 'tasks/c1.json' }] }) + '\n');
      const threshRes = validateSkillProvenance(dir, { skillsRoots: [skillsRoot], nowUtc });
      expect(threshRes.warnings.some((w) => w.reason === 'below_live_pass_threshold')).toBe(true);

      // Removing evals/ surfaces EVAL_SUITE_UNAVAILABLE rather than pretending freshness
      fs.rmSync(path.join(dir, 'evals'), { recursive: true, force: true });
      const unavailRes = validateSkillProvenance(dir, { skillsRoots: [skillsRoot], nowUtc });
      expect(unavailRes.warnings.some((w) => w.code === 'EVAL_SUITE_UNAVAILABLE' && w.reason === 'no_evals_dir')).toBe(true);
      expect(unavailRes.details.eval_fresh).toBe(false);

      expect(EVAL_SOURCES).toEqual(['gskills-eval', 'cross-modal', 'deterministic', 'external']);
      for (const src of EVAL_SOURCES) {
        const errs = validateEvalBlock(
          {
            score: 0.95,
            panel: ['anthropic/claude-opus-5-5'],
            date: '2026-12-11',
            pass: true,
            skill_sha256: digest,
            closure_sha256: EMPTY_CLOSURE_SHA256,
            suite_sha256: suiteBefore,
            run_id: 'run-x',
            source: src,
          },
          { nowUtc },
        );
        expect(errs).toEqual([]);
      }
      const badSrc = validateEvalBlock(
        {
          score: 0.95,
          panel: ['anthropic/claude-opus-5-5'],
          date: '2026-12-11',
          pass: true,
          skill_sha256: digest,
          closure_sha256: EMPTY_CLOSURE_SHA256,
          suite_sha256: suiteBefore,
          run_id: 'run-x',
          source: 'made-up',
        },
        { nowUtc },
      );
      expect(badSrc.some((e) => e.message.includes('eval.source'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('computeClosureDigest tracks composed dependency changes', () => {
    const tmp = makeTmpDir('gskills-closure-');
    try {
      const skillsRoot = path.join(tmp, 'skills');
      writeSkill(skillsRoot, 'dep-a', 'name: dep-a\ndescription: Reference material A.');
      const parent = writeSkill(
        skillsRoot,
        'parent-skill',
        'name: parent-skill\ndescription: Composed skill.\ncomposes:\n  - skill: dep-a\n    mode: required',
      );
      const before = computeClosureDigest(parent, { skillsRoots: [skillsRoot] });
      expect(before.ok).toBe(true);
      expect(before.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(before.digest).not.toBe(EMPTY_CLOSURE_SHA256);

      fs.appendFileSync(path.join(skillsRoot, 'dep-a', 'SKILL.md'), '\nUpdated guidance.\n');
      const after = computeClosureDigest(parent, { skillsRoots: [skillsRoot] });
      expect(after.ok).toBe(true);
      expect(after.digest).not.toBe(before.digest);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('5-reader YAML round-trip across all repo frontmatter parsers', () => {
  test('stamped Wave-1 SKILL.md round-trips identically through all 5 parsers', async () => {
    const tmp = makeTmpDir('gskills-5reader-');
    try {
      writeSkill(tmp, 'dep-a', 'name: dep-a\ndescription: Reference material A.');
      const dir = writeSkill(
        tmp,
        'roundtrip-skill',
        'name: roundtrip-skill\ndescription: Generate deterministic PDFs for engineering reviews.\nwhen_to_use: When compiling final engineering PDF packets.\ncomposes:\n  - skill: dep-a\n    mode: required',
        '\n# Roundtrip Skill\n\nConcrete workflow body.\n',
      );
      const nowUtc = Date.parse('2026-12-11T12:00:00Z');
      const closure = computeClosureDigest(dir, { skillsRoots: [tmp] }).digest;
      const suite = computeSuiteDigest(dir).digest ?? '0'.repeat(64);
      const mdPath = path.join(dir, 'SKILL.md');
      fs.writeFileSync(
        mdPath,
        fs.readFileSync(mdPath, 'utf8').replace(
          '\n---\n',
          [
            '',
            'authored_by: anthropic/claude-opus-5-5',
            'updated_at: "2026-12-11"',
            'do_not_use_when:',
            '  - "Do not use for slide decks (use google-slides-native-build)."',
            '  - "Do not use for raw CAD editing."',
            '---',
            '',
          ].join('\n'),
        ),
      );
      const digest = computeSkillContentDigest(dir);
      fs.writeFileSync(
        mdPath,
        fs.readFileSync(mdPath, 'utf8').replace(
          '\n---\n',
          [
            '',
            'eval:',
            '  score: 0.95',
            '  panel:',
            '    - anthropic/claude-opus-5-5',
            '  date: "2026-12-11"',
            '  pass: true',
            '  skill_sha256: "' + digest + '"',
            '  closure_sha256: "' + closure + '"',
            '  suite_sha256: "' + suite + '"',
            '  run_id: "run-roundtrip-a"',
            '  source: "gskills-eval"',
            '---',
            '',
          ].join('\n'),
        ),
      );
      // Resulting stamped file MUST be completely fresh (0 errors, 0 stale warnings)
      const freshCheck = validateSkillProvenance(dir, { skillsRoots: [tmp], nowUtc });
      expect(freshCheck.errors).toEqual([]);
      expect(freshCheck.warnings.filter((w) => w.code === 'EVAL_STALE')).toEqual([]);
      const raw = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');

      // 1. tools/check/lib.mjs
      const r1 = checkParseFrontmatter(raw);
      expect(r1.error).toBeUndefined();
      expect(r1.data.authored_by).toBe('anthropic/claude-opus-5-5');
      expect(r1.data.updated_at).toBe('2026-12-11');
      expect(r1.data.eval).toMatchObject({ pass: true, score: 0.95, source: 'gskills-eval' });
      expect(r1.data.do_not_use_when).toHaveLength(2);
      expect(r1.data.when_to_use).toBe('When compiling final engineering PDF packets.');

      // 2. lib/install/util.mjs
      const r2 = utilParseFrontmatter(raw);
      expect(r2.name).toBe('roundtrip-skill');
      expect(r2.authored_by).toBe('anthropic/claude-opus-5-5');
      expect(r2.updated_at).toBe('2026-12-11');

      // 3. lib/load-check.mjs
      const r3 = checkSkill(
        { name: 'roundtrip-skill', root: '.', files: [{ path: 'SKILL.md', size: Buffer.byteLength(raw, 'utf8') }] },
        { bytes: new Map([['SKILL.md', Buffer.from(raw, 'utf8')]]), lookup: (p) => (p === 'SKILL.md' ? { type: 'file' } : null) },
      );
      expect(r3.verdict).toBe('loads');
      expect(r3.refusals).toEqual([]);
      for (const k of WAVE1_FRONTMATTER_KEYS) expect(KEYS[k]).toBeDefined();
      expect(PROVENANCE_FRONTMATTER_KEYS).toEqual(['authored_by', 'updated_at', 'eval']);

      // 4. lib/install/sync-discovery.mjs
      const r4Split = splitFrontmatterRaw(raw);
      expect(r4Split.hasFrontmatter).toBe(true);
      expect(r4Split.rawYaml).toContain('authored_by: anthropic/claude-opus-5-5');
      const r4State = inspectSkillDescriptionState(raw);
      expect(r4State.validSingleLine).toBe(true);
      expect(r4State.description).toBe('Generate deterministic PDFs for engineering reviews.');

      // 5. packages/core/src/resolver/frontmatter.ts (shipped in lib/core/yaml.js)
      const r5 = parseSkillDoc(raw);
      expect(r5.name).toBe('roundtrip-skill');
      expect(r5.description).toBe('Generate deterministic PDFs for engineering reviews.');
      expect(r5.whenToUse).toBe('When compiling final engineering PDF packets.');
      expect(r5.composes).toEqual([{ skill: 'dep-a', mode: 'required' }]);
      expect(r5.body).not.toContain('do_not_use_when');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('MECE lint, catch-all detection, and multiline description checks', () => {
  test('detects multiline descriptions, body negative pollution, and catch-all descriptions', () => {
    expect(checkDescriptionSingleLine('---\nname: a\ndescription: One clean line.\n---\n').singleLine).toBe(true);
    expect(checkDescriptionSingleLine('---\nname: a\ndescription: >\n  Folded block.\n---\n').singleLine).toBe(false);
    expect(checkDescriptionSingleLine('---\nname: a\ndescription: |\n  Literal block.\n---\n').singleLine).toBe(false);
    expect(checkDescriptionSingleLine('---\nname: a\ndescription: First line\n  continued line.\n---\n').singleLine).toBe(false);

    const pollutedMd = [
      '---',
      'name: polluted',
      'description: Clean single line.',
      '---',
      '',
      '## When NOT to use',
      '',
      'Do not use this skill when editing spreadsheets.',
      '',
    ].join('\n');
    const mece = validateMece(pollutedMd, { slug: 'polluted' });
    expect(mece.warnings.map((w) => w.code)).toContain('BODY_NEGATIVE_POLLUTION');

    const tmp = makeTmpDir('gskills-catchall-');
    try {
      const catchallMd = [
        '---',
        'name: broad-helper',
        'description: General purpose assistant for anything including coding, marketing, legal contracts, finance, research, design, and analytics across every domain and workflow.',
        'triggers:',
        '  - "kubernetes deployment"',
        '  - "tax depreciation schedule"',
        '  - "sourdough fermentation"',
        '  - "patents prosecution"',
        '  - "watercolor portraiture"',
        '  - "embedded firmware"',
        '  - "maritime insurance"',
        '  - "orthopedic biomechanics"',
        '  - "baroque harpsichord"',
        '  - "geothermal drilling"',
        '  - "vinyl mastering"',
        '  - "botanical taxonomy"',
        '---',
        '',
        '## Kubernetes Cluster Operations',
        '## Tax Depreciation Schedules',
        '## Sourdough Fermentation Ratios',
        '## Patent Prosecution Office Actions',
        '## Watercolor Portraiture Washes',
        '## Geothermal Drilling Casing',
        '## Maritime Cargo Insurance Claims',
        '## Orthopedic Knee Biomechanics',
        '## Baroque Harpsichord Tuning',
        '## Vinyl Lacquer Mastering',
        '## Botanical Cladistics Taxonomy',
        '',
      ].join('\n');
      const dir = path.join(tmp, 'broad-helper');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), catchallMd);
      const ca = detectCatchallBucket(dir, catchallMd);
      expect(ca.risk).toBe(true);
      expect(ca.signals.length).toBeGreaterThanOrEqual(2);
      const val = validateSkillProvenance(dir, { checkFreshness: false });
      expect(val.warnings.map((w) => w.code)).toContain('CATCHALL_BUCKET_RISK');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('read-only digest safety, YAML block-scalar canonicalization, strict UTF-8, and MECE edges', () => {
  test('computeSkillContentDigest refuses symlinked parent/file, invalid UTF-8, and preserves blank lines inside literal YAML scalars', () => {
    const tmp = makeTmpDir('gskills-ro-safe-');
    const nowUtc = Date.parse('2026-12-11T12:00:00Z');
    try {
      // Symlinked SKILL.md refused
      const symDir = path.join(tmp, 'sym-skill');
      fs.mkdirSync(symDir, { recursive: true });
      const target = path.join(tmp, 'outside.md');
      fs.writeFileSync(target, '---\nname: sym-skill\ndescription: Outside.\n---\nBody\n');
      fs.symlinkSync(target, path.join(symDir, 'SKILL.md'));
      expect(() => computeSkillContentDigest(symDir)).toThrow(/symbolic link/i);

      // Symlinked parent directory rejected
      const realParent = path.join(tmp, 'real-parent');
      writeSkill(realParent, 'inner-skill', 'name: inner-skill\ndescription: Inner skill.');
      const linkParent = path.join(tmp, 'link-parent');
      fs.symlinkSync(realParent, linkParent);
      expect(() => computeSkillContentDigest(path.join(linkParent, 'inner-skill'))).toThrow(/symbolic link/i);

      // Invalid UTF-8 bytes in SKILL.md fail closed (no silent U+FFFD replacement)
      const badUtf8Dir = path.join(tmp, 'bad-utf8');
      fs.mkdirSync(badUtf8Dir, { recursive: true });
      fs.writeFileSync(
        path.join(badUtf8Dir, 'SKILL.md'),
        Buffer.concat([Buffer.from('---\nname: bad-utf8\ndescription: Bad bytes.\n---\n'), Buffer.from([0x96, 0x80, 0x0a])]),
      );
      expect(() => computeSkillContentDigest(badUtf8Dir)).toThrow(/invalid UTF-8/i);
      const badUtf8Val = validateSkillProvenance(badUtf8Dir, { nowUtc });
      expect(badUtf8Val.errors.some((e) => e.code === 'PROVENANCE_UNREADABLE' && /UTF-8/i.test(e.message))).toBe(true);

      // Internal blank lines inside literal YAML scalars MUST change digest (outside-voice#9),
      // while blank separator lines between top-level provenance keys stay digest-invariant.
      const scalarA = writeSkill(
        tmp,
        'scalar-a',
        'name: scalar-demo\ndescription: Block scalar digest test.\nwhen_to_use: |\n  Line one\n  Line two',
      );
      const scalarB = writeSkill(
        tmp,
        'scalar-b',
        'name: scalar-demo\ndescription: Block scalar digest test.\nwhen_to_use: |\n  Line one\n\n  Line two',
      );
      expect(computeSkillContentDigest(scalarA)).not.toBe(computeSkillContentDigest(scalarB));

      const withProvAndBlanks = writeSkill(
        tmp,
        'scalar-a-prov',
        'name: scalar-demo\n\ndescription: Block scalar digest test.\n\nauthored_by: human/maintainer\nupdated_at: "2026-12-11"\n\nwhen_to_use: |\n  Line one\n  Line two\n',
      );
      expect(computeSkillContentDigest(withProvAndBlanks)).toBe(computeSkillContentDigest(scalarA));

      // Keep-chomping scalar (|+) preserves trailing blank lines in digest
      const keepA = path.join(tmp, 'keep-a');
      const keepB = path.join(tmp, 'keep-b');
      fs.mkdirSync(keepA, { recursive: true });
      fs.mkdirSync(keepB, { recursive: true });
      fs.writeFileSync(path.join(keepA, 'SKILL.md'), '---\nname: keep-demo\ndescription: Keep chomp.\nwhen_to_use: |+\n  Line one\n---\n\n# Body\n');
      fs.writeFileSync(path.join(keepB, 'SKILL.md'), '---\nname: keep-demo\ndescription: Keep chomp.\nwhen_to_use: |+\n  Line one\n\n---\n\n# Body\n');
      expect(computeSkillContentDigest(keepA)).not.toBe(computeSkillContentDigest(keepB));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('stripProvenanceFrontmatter, splitSkillDocument, closure errors, CRLF/BOM fail-closed, and validateMece blocking codes', () => {
    const tmp = makeTmpDir();
    try {
      const nowUtc = Date.UTC(2026, 11, 11, 12, 0, 0);

      // Column-0 comment inside eval: block is stripped cleanly when stripping provenance
      const commentedDoc = [
        '---',
        'name: comment-demo',
        'description: Comment inside eval.',
        'eval:',
        '  score: 0.9',
        '# comment inside eval block',
        '  pass: true',
        '# comment before next key',
        'triggers:',
        '  - alpha',
        '---',
        '# Body',
        '',
      ].join('\n');
      const stripped = stripProvenanceFrontmatter(commentedDoc);
      expect(stripped).not.toContain('score: 0.9');
      expect(stripped).not.toContain('pass: true');
      expect(stripped).toContain('# comment before next key');
      expect(stripped).toContain('triggers:');

      // Empty frontmatter must not scan into body horizontal rules
      const emptySplit = splitSkillDocument('---\n---\n# Heading\n---\nAfter rule\n');
      expect(emptySplit.hasFrontmatter).toBe(true);
      expect(emptySplit.fmLines).toEqual([]);
      expect(emptySplit.body).toBe('# Heading\n---\nAfter rule\n');

      // Broken/symlinked required composes dependency returns ok:false -> EVAL_STALE instead of throwing
      const depDir = writeSkill(tmp, 'bad-dep', 'name: bad-dep\ndescription: Dep with symlink.');
      fs.symlinkSync('/etc/hosts', path.join(depDir, 'evil.txt'));
      const parentDir = writeSkill(
        tmp,
        'parent-skill',
        'name: parent-skill\ndescription: Composes bad dep.\nauthored_by: human/maintainer\nupdated_at: "2026-12-11"\ncomposes:\n  - skill: bad-dep\n    mode: required\neval:\n  score: 0.9\n  panel:\n    - anthropic/claude-opus-5-5\n  date: "2026-12-11"\n  pass: true\n  skill_sha256: "' + 'a'.repeat(64) + '"\n  closure_sha256: "' + 'b'.repeat(64) + '"\n  suite_sha256: "' + 'c'.repeat(64) + '"\n  run_id: "run-bad-dep"\n  source: "gskills-eval"',
      );
      const closure = computeClosureDigest(parentDir, { skillsRoots: [tmp] });
      expect(closure.ok).toBe(false);
      expect(closure.error).toContain('bad-dep');
      const provCheck = validateSkillProvenance(parentDir, { skillsRoots: [tmp], nowUtc });
      expect(provCheck.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'closure_unavailable')).toBe(true);

      // Fail-closed on CRLF/BOM frontmatter syntax problems (never silently validate empty data:{})
      const crlfFmDir = path.join(tmp, 'crlf-fm');
      fs.mkdirSync(crlfFmDir, { recursive: true });
      fs.writeFileSync(
        path.join(crlfFmDir, 'SKILL.md'),
        '---\r\nname: crlf-fm\r\ndescription: CRLF frontmatter.\r\nauthored_by: bad-author\r\n---\r\n# Body\n',
      );
      const crlfProv = validateSkillProvenance(crlfFmDir, { nowUtc });
      expect(crlfProv.errors.some((e) => e.code === 'PROVENANCE_FRONTMATTER_INVALID')).toBe(true);
      const crlfMece = validateMece(fs.readFileSync(path.join(crlfFmDir, 'SKILL.md'), 'utf8'), { slug: 'crlf-fm' });
      expect(crlfMece.errors.some((e) => e.code === 'PROVENANCE_FRONTMATTER_INVALID')).toBe(true);
      const crlfClosure = computeClosureDigest(crlfFmDir, { skillsRoots: [tmp] });
      expect(crlfClosure.ok).toBe(false);

      // validateMece blocking error codes: MECE_WHEN_TO_USE_INVALID, MECE_DO_NOT_USE_INVALID, MECE_INVALID_SIBLING
      const badMeceDoc = [
        '---',
        'name: mece-bad',
        'description: Bad MECE.',
        'when_to_use: "' + 'a'.repeat(520) + '"',
        'do_not_use_when:',
        '  - "Dup item (use mece-bad)"',
        '  - "dup item (use unknown-sibling)"',
        '  - "' + 'b'.repeat(170) + '"',
        '  - "item 4"',
        '  - "item 5"',
        '  - "item 6"',
        '  - "item 7"',
        '---',
        '# Body',
        '',
      ].join('\n');
      const meceRes = validateMece(badMeceDoc, { slug: 'mece-bad', allSkillSlugs: new Set(['mece-bad', 'other-skill']) });
      const meceCodes = new Set(meceRes.errors.map((e) => e.code));
      expect(meceCodes.has('MECE_WHEN_TO_USE_INVALID')).toBe(true);
      expect(meceCodes.has('MECE_DO_NOT_USE_INVALID')).toBe(true);
      expect(meceCodes.has('MECE_INVALID_SIBLING')).toBe(true);

      // Unclosed and '...'-closed frontmatter fail closed with PROVENANCE_FRONTMATTER_INVALID
      const unclosedDoc = '---\nname: unclosed\nauthored_by: bad\n';
      expect(validateMece(unclosedDoc, { slug: 'unclosed' }).errors.some((e) => e.code === 'PROVENANCE_FRONTMATTER_INVALID')).toBe(true);
      expect(validateSkillProvenance(null, { text: unclosedDoc, slug: 'unclosed', nowUtc }).errors.some((e) => e.code === 'PROVENANCE_FRONTMATTER_INVALID')).toBe(true);
      const dotClosedDoc = '---\nname: dot-closed\nauthored_by: bad\n...\n# Body\n';
      expect(validateMece(dotClosedDoc, { slug: 'dot-closed' }).errors.some((e) => e.code === 'PROVENANCE_FRONTMATTER_INVALID')).toBe(true);
      expect(validateSkillProvenance(null, { text: dotClosedDoc, slug: 'dot-closed', nowUtc }).errors.some((e) => e.code === 'PROVENANCE_FRONTMATTER_INVALID')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('B2/B3/B4/B5/B6 unit invariants: manifest task paths, exec bit in root and child digests, qualified composes IDs, ENOENT/EACCES resilience, and full YAML description spans', () => {
    const tmp = makeTmpDir();
    const lockedDirs = [];
    const origLstatSync = fs.lstatSync;
    try {
      const nowUtc = Date.UTC(2026, 11, 11, 12, 0, 0);

      // B2 + C1: manifest-referenced tasks under runs/, results/, receipts/ AND all staged grader files
      // (including .log files under runs/) affect suite digest, while unreferenced unstaged evals/tasks/
      // scratch and outside-suite run outputs stay inert; missing/symlinked tasks return unavailable.
      const suiteDir = writeSkill(tmp, 'runs-task-skill', 'name: runs-task-skill\ndescription: Single line.', '\n# Body\n', {
        'evals/manifest.json': JSON.stringify({
          schema_version: 1,
          skill: 'runs-task-skill',
          tasks: [{ id: 't1', file: 'runs/sample.json' }, { id: 't2', file: 'results/check.json' }],
        }) + '\n',
        'evals/runs/sample.json': '{"id":"t1","prompt":"v1"}\n',
        'evals/runs/unreferenced.log': 'staged-log-1\n',
        'evals/results/check.json': '{"id":"t2","prompt":"r1"}\n',
        'evals/tasks/unreferenced.log': 'inert-task-scratch-1\n',
      });
      const s1 = computeSuiteDigest(suiteDir);
      expect(s1.available).toBe(true);
      // Real inert controls: unreferenced unstaged evals/tasks/ scratch and outside-suite output stay inert
      fs.writeFileSync(path.join(suiteDir, 'evals', 'tasks', 'unreferenced.log'), 'inert-task-scratch-2\n');
      const outsideRunDir = path.join(tmp, 'outside-runs');
      fs.mkdirSync(outsideRunDir, { recursive: true });
      fs.writeFileSync(path.join(outsideRunDir, 'run.log'), 'outside-output\n');
      expect(computeSuiteDigest(suiteDir).digest).toBe(s1.digest);
      // Staged evals/runs/unreferenced.log IS copied into graderDir by stagePublicEvalPack, so mutating it changes digest
      fs.writeFileSync(path.join(suiteDir, 'evals', 'runs', 'unreferenced.log'), 'staged-log-2\n');
      const sStagedLog = computeSuiteDigest(suiteDir);
      expect(sStagedLog.available).toBe(true);
      expect(sStagedLog.digest).not.toBe(s1.digest);
      fs.writeFileSync(path.join(suiteDir, 'evals', 'runs', 'unreferenced.log'), 'staged-log-1\n');
      expect(computeSuiteDigest(suiteDir).digest).toBe(s1.digest);
      // Editing referenced task under runs/ changes digest
      fs.writeFileSync(path.join(suiteDir, 'evals', 'runs', 'sample.json'), '{"id":"t1","prompt":"v2"}\n');
      const s2 = computeSuiteDigest(suiteDir);
      expect(s2.available).toBe(true);
      expect(s2.digest).not.toBe(s1.digest);
      // Missing referenced task returns unavailable
      fs.rmSync(path.join(suiteDir, 'evals', 'results', 'check.json'));
      const sMissing = computeSuiteDigest(suiteDir);
      expect(sMissing.available).toBe(false);
      expect(sMissing.reason).toBe('missing_task');
      // Symlinked referenced task returns unavailable
      const externalFile = path.join(tmp, 'outside.json');
      fs.writeFileSync(externalFile, '{"id":"t2","prompt":"outside"}\n');
      fs.symlinkSync(externalFile, path.join(suiteDir, 'evals', 'results', 'check.json'));
      const sSym = computeSuiteDigest(suiteDir);
      expect(sSym.available).toBe(false);
      expect(sSym.reason).toBe('symlink_refused');
      fs.rmSync(path.join(suiteDir, 'evals', 'results', 'check.json'));
      fs.writeFileSync(path.join(suiteDir, 'evals', 'results', 'check.json'), '{"id":"t2","prompt":"r1"}\n');

      // B3: executable bit changes skill digest and parent closure digest
      const childExec = writeSkill(tmp, 'exec-child', 'name: exec-child\ndescription: Helper with script.', '\n# Child\n', {
        'scripts/start': '#!/bin/sh\necho ok\n',
      });
      const childScript = path.join(childExec, 'scripts', 'start');
      fs.chmodSync(childScript, 0o755);
      const parentExec = writeSkill(
        tmp,
        'exec-parent',
        'name: exec-parent\ndescription: Parent.\ncomposes:\n  - skill: exec-child\n    mode: required',
        '\n# Parent\n',
      );
      const childShaExec = computeSkillContentDigest(childExec);
      const closureExec = computeClosureDigest(parentExec, { skillsRoots: [tmp] });
      expect(closureExec.ok).toBe(true);
      fs.chmodSync(childScript, 0o644);
      expect(computeSkillContentDigest(childExec)).not.toBe(childShaExec);
      const closureNoExec = computeClosureDigest(parentExec, { skillsRoots: [tmp] });
      expect(closureNoExec.ok).toBe(true);
      expect(closureNoExec.digest).not.toBe(closureExec.digest);

      // B4: partner:helper never binds bare helper; gsk:helper resolves bundled bare helper; mixed refs are not deduplicated
      writeSkill(tmp, 'helper', 'name: helper\ndescription: Bare helper.', '\n# Helper\n');
      const partnerOnly = writeSkill(
        tmp,
        'partner-only',
        'name: partner-only\ndescription: Uses partner:helper.\ncomposes:\n  - skill: partner:helper\n    mode: required',
        '\n# Partner\n',
      );
      const partnerRes = computeClosureDigest(partnerOnly, { skillsRoots: [tmp] });
      expect(partnerRes.ok).toBe(false);
      expect(partnerRes.missing).toEqual(['partner:helper']);

      const mixedRefs = writeSkill(
        tmp,
        'mixed-refs',
        'name: mixed-refs\ndescription: Uses both.\ncomposes:\n  - skill: helper\n    mode: required\n  - skill: partner:helper\n    mode: required',
        '\n# Mixed\n',
      );
      const mixedRes = computeClosureDigest(mixedRefs, { skillsRoots: [tmp] });
      expect(mixedRes.ok).toBe(false);
      expect(mixedRes.missing).toEqual(['partner:helper']);

      const gskRef = writeSkill(
        tmp,
        'gsk-ref',
        'name: gsk-ref\ndescription: Uses gsk:helper.\ncomposes:\n  - skill: gsk:helper\n    mode: required',
        '\n# Gsk\n',
      );
      const gskRes = computeClosureDigest(gskRef, { skillsRoots: [tmp] });
      expect(gskRes.ok).toBe(true);
      expect(gskRes.children.map(([k]) => k)).toEqual(['gsk:helper']);

      // B5: simulated ENOENT race during suite walk returns available:false and marks eval_fresh false without throwing
      const raceTarget = path.join(suiteDir, 'evals', 'runs');
      let tripped = false;
      fs.lstatSync = (p, opts) => {
        if (!tripped && String(p) === raceTarget) {
          tripped = true;
          const err = new Error('ENOENT: no such file or directory');
          err.code = 'ENOENT';
          throw err;
        }
        return origLstatSync.call(fs, p, opts);
      };
      const raceSuite = computeSuiteDigest(suiteDir);
      fs.lstatSync = origLstatSync;
      expect(tripped).toBe(true);
      expect(raceSuite.available).toBe(false);
      expect(raceSuite.reason).toBe('unreadable_file');

      // B5 EACCES through validateSkillProvenance returns EVAL_SUITE_UNAVAILABLE and eval_fresh: false
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const unreadableSub = path.join(suiteDir, 'evals', 'sub-000');
        fs.mkdirSync(unreadableSub, { recursive: true });
        fs.writeFileSync(path.join(unreadableSub, 't.json'), '{}\n');
        fs.chmodSync(unreadableSub, 0o000);
        lockedDirs.push(unreadableSub);
        const sSha = computeSkillContentDigest(suiteDir);
        fs.writeFileSync(
          path.join(suiteDir, 'SKILL.md'),
          [
            '---',
            'name: runs-task-skill',
            'description: Single line.',
            'authored_by: anthropic/claude-opus-5-5',
            'updated_at: "2026-12-11"',
            'eval:',
            '  score: 0.95',
            '  panel:',
            '    - anthropic/claude-opus-5-5',
            '  date: "2026-12-11"',
            '  pass: true',
            '  skill_sha256: "' + sSha + '"',
            '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
            '  suite_sha256: "' + s2.digest + '"',
            '  run_id: "run-eacces"',
            '  source: "gskills-eval"',
            '---',
            '# Body',
            '',
          ].join('\n'),
        );
        const provEacces = validateSkillProvenance(suiteDir, { skillsRoots: [tmp], nowUtc });
        expect(provEacces.warnings.some((w) => w.code === 'EVAL_SUITE_UNAVAILABLE')).toBe(true);
        expect(provEacces.details.eval_fresh).toBe(false);
      }

      // B6: checkDescriptionSingleLine full scalar span & comments
      expect(checkDescriptionSingleLine('---\nname: a\ndescription: First clause here.\n\n  Second clause.\n---\n').singleLine).toBe(false);
      expect(checkDescriptionSingleLine('---\nname: a\ndescription: "First line\n\n  Second line"\n---\n').singleLine).toBe(false);
      expect(checkDescriptionSingleLine("---\nname: a\ndescription: 'First line\n  Second line'\n---\n").singleLine).toBe(false);
      expect(checkDescriptionSingleLine('---\nname: a\ndescription: Single line.\n  # indented comment\nname_other: ok\n---\n').singleLine).toBe(true);
      expect(checkDescriptionSingleLine('---\nname: a\ndescription: Single line.\n\n  # comment after blank\n---\n').singleLine).toBe(true);
      expect(checkDescriptionSingleLine('---\nname: a\ndescription: "Single line."\n  # indented comment\n---\n').singleLine).toBe(true);
    } finally {
      fs.lstatSync = origLstatSync;
      for (const d of lockedDirs) {
        try { fs.chmodSync(d, 0o755); } catch {}
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('C1 staging parity: computeSuiteDigest matches co-located runner inputs on all 10 real suites and generated parity/mutation fixtures', () => {
    // 1. All 10 real co-located suites in skills/*/evals/ remain available and deterministic
    const realEvalSlugs = fs.readdirSync(path.join(REPO, 'skills'))
      .filter((slug) => fs.existsSync(path.join(REPO, 'skills', slug, 'evals', 'manifest.json')))
      .sort();
    expect(realEvalSlugs.length).toBe(10);
    for (const slug of realEvalSlugs) {
      const skillDir = path.join(REPO, 'skills', slug);
      const a = computeSuiteDigest(skillDir, { slug });
      const b = computeSuiteDigest(skillDir, { slug });
      expect(a.available, 'Real suite should be available: ' + slug + ' (' + a.reason + ': ' + a.error + ')').toBe(true);
      expect(a.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(a.digest).toBe(b.digest);
      expect(a.filesCount).toBeGreaterThan(1);
    }

    // 2. Offline parity & live mutation proof against real loadPublicEvalPack + stagePublicEvalPack
    const tmp = makeTmpDir('gskills-c1-parity-');
    const nowUtc = Date.parse('2026-12-11T12:00:00Z');
    try {
      const repoRoot = path.join(tmp, 'repo');
      const skillDir = writeSkill(
        path.join(repoRoot, 'skills'),
        'staged-demo',
        'name: staged-demo\ndescription: Verifies runner staging parity.',
        '\n# Staged Demo\n\nComplete the task.\n',
        {
          'evals/manifest.json': JSON.stringify({
            schema_version: 1,
            skill: 'staged-demo',
            pass_threshold: 0.85,
            tasks: [
              { id: 't1', file: 'tasks/t1.json', safety: false },
              { id: 't2', file: 'runs/t2.json', safety: false },
            ],
          }) + '\n',
          'evals/tasks/t1.json': JSON.stringify({ id: 't1', prompt: 'Task one prompt.' }) + '\n',
          'evals/tasks/unreferenced.log': 'unstaged task scratch v1\n',
          'evals/runs/t2.json': JSON.stringify({ id: 't2', prompt: 'Task two prompt.' }) + '\n',
          'evals/runs/helper.mjs': 'export const verdict = 0;\n',
          'evals/runs/debug.log': 'staged-log-v1\n',
          'evals/results/weights.json': '{"weight":1}\n',
          'evals/receipts/scale.json': '{"scale":1}\n',
          'evals/tasks.ext.json': JSON.stringify({ schema_version: 1, tasks: { t1: { notes: 'v1' } } }) + '\n',
          'evals/fixtures/input.txt': 'fixture-v1\n',
          'evals/raw-tasks.json': '[{"id":"raw-v1"}]\n',
          'evals/precheck.mjs': [
            "import { verdict } from './runs/helper.mjs';",
            "import fs from 'node:fs';",
            "import path from 'node:path';",
            "import { fileURLToPath } from 'node:url';",
            "const here = path.dirname(fileURLToPath(import.meta.url));",
            "const w = JSON.parse(fs.readFileSync(path.join(here, 'results', 'weights.json'), 'utf8'));",
            "const s = JSON.parse(fs.readFileSync(path.join(here, 'receipts', 'scale.json'), 'utf8'));",
            'process.exit(verdict === 0 && w.weight === 1 && s.scale === 1 ? 0 : 1);',
          ].join('\n') + '\n',
        },
      );

      const stageInto = (label) => {
        const pack = loadPublicEvalPack('staged-demo', { root: repoRoot });
        expect(pack.ok, 'loadPublicEvalPack failed: ' + JSON.stringify(pack)).toBe(true);
        const compiledDir = path.join(tmp, 'stage-' + label);
        const staged = stagePublicEvalPack(pack, compiledDir);
        const graderDir = path.join(path.dirname(compiledDir), path.basename(compiledDir) + '-grader');
        return { pack, staged, compiledDir, graderDir };
      };

      const baseStage = stageInto('base');
      const baseGrade = spawnSync('node', [path.join(baseStage.graderDir, 'precheck.mjs')], { encoding: 'utf8' });
      expect(baseGrade.status, baseGrade.stderr).toBe(0);

      const baseSkillSha = computeSkillContentDigest(skillDir);
      const baseSuite = computeSuiteDigest(skillDir, { slug: 'staged-demo' });
      expect(baseSuite.available).toBe(true);
      expect(baseSuite.pass_threshold).toBe(0.85);
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: staged-demo',
          'description: Verifies runner staging parity.',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'eval:',
          '  score: 0.90',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + baseSkillSha + '"',
          '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
          '  suite_sha256: "' + baseSuite.digest + '"',
          '  run_id: "run-c1-parity"',
          '  source: "gskills-eval"',
          '---',
          '',
          '# Staged Demo',
          '',
          'Complete the task.',
          '',
        ].join('\n'),
      );
      const fresh = validateSkillProvenance(skillDir, { skillsRoots: [path.join(repoRoot, 'skills')], nowUtc });
      expect(fresh.errors).toEqual([]);
      expect(fresh.warnings).toEqual([]);
      expect(fresh.details.eval_fresh).toBe(true);

      // (a) Changing staged helper under evals/runs/ flips real staged precheck grade (0 -> 1) AND invalidates suite_sha256
      const helperPath = path.join(skillDir, 'evals', 'runs', 'helper.mjs');
      fs.writeFileSync(helperPath, 'export const verdict = 1;\n');
      const helperStage = stageInto('helper');
      const helperGrade = spawnSync('node', [path.join(helperStage.graderDir, 'precheck.mjs')], { encoding: 'utf8' });
      expect(helperGrade.status).toBe(1);
      expect(helperStage.staged.graderLock.precheck_sha256).not.toBe(baseStage.staged.graderLock.precheck_sha256);
      const helperProv = validateSkillProvenance(skillDir, { skillsRoots: [path.join(repoRoot, 'skills')], nowUtc });
      expect(helperProv.details.eval_fresh).toBe(false);
      expect(helperProv.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(helperPath, 'export const verdict = 0;\n');

      // (b) Staged log under evals/runs/debug.log is copied into graderDir and changes precheck_sha256 -> MUST NOT be inert
      const stagedLogPath = path.join(skillDir, 'evals', 'runs', 'debug.log');
      fs.writeFileSync(stagedLogPath, 'staged-log-v2\n');
      const logStage = stageInto('staged-log');
      expect(fs.readFileSync(path.join(logStage.graderDir, 'runs', 'debug.log'), 'utf8')).toBe('staged-log-v2\n');
      expect(logStage.staged.graderLock.precheck_sha256).not.toBe(baseStage.staged.graderLock.precheck_sha256);
      const logProv = validateSkillProvenance(skillDir, { skillsRoots: [path.join(repoRoot, 'skills')], nowUtc });
      expect(logProv.details.eval_fresh).toBe(false);
      expect(logProv.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(stagedLogPath, 'staged-log-v1\n');

      // (c) Staged inputs under results/, receipts/, and top-level raw-tasks.json (which precheck_sha256 skips!) all invalidate suite_sha256
      for (const [rel, mutated, orig, flipsGrade] of [
        ['results/weights.json', '{"weight":2}\n', '{"weight":1}\n', true],
        ['receipts/scale.json', '{"scale":2}\n', '{"scale":1}\n', true],
        ['raw-tasks.json', '[{"id":"raw-v2"}]\n', '[{"id":"raw-v1"}]\n', false],
      ]) {
        const target = path.join(skillDir, 'evals', rel);
        fs.writeFileSync(target, mutated);
        const mutStage = stageInto('mut-' + rel.replace(/[^a-z0-9]/gi, '-'));
        expect(fs.readFileSync(path.join(mutStage.graderDir, rel), 'utf8')).toBe(mutated);
        if (flipsGrade) {
          expect(spawnSync('node', [path.join(mutStage.graderDir, 'precheck.mjs')], { encoding: 'utf8' }).status).toBe(1);
        } else {
          // Proves raw-tasks.json is staged into graderDir even though graderLock.precheck_sha256 skips it
          expect(mutStage.staged.graderLock.precheck_sha256).toBe(baseStage.staged.graderLock.precheck_sha256);
        }
        const mutProv = validateSkillProvenance(skillDir, { skillsRoots: [path.join(repoRoot, 'skills')], nowUtc });
        expect(mutProv.details.eval_fresh, rel + ' mutation must invalidate freshness').toBe(false);
        expect(mutProv.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
        fs.writeFileSync(target, orig);
      }

      // (d) Fixtures mutation: graderLock.precheck_sha256 does NOT change, yet compiledDir/fixtures changes AND computeSuiteDigest invalidates!
      const fixPath = path.join(skillDir, 'evals', 'fixtures', 'input.txt');
      fs.writeFileSync(fixPath, 'fixture-v2\n');
      const fixStage = stageInto('fixture');
      expect(fixStage.staged.graderLock).toEqual(baseStage.staged.graderLock);
      expect(fs.readFileSync(path.join(fixStage.compiledDir, 'fixtures', 'input.txt'), 'utf8')).toBe('fixture-v2\n');
      const fixProv = validateSkillProvenance(skillDir, { skillsRoots: [path.join(repoRoot, 'skills')], nowUtc });
      expect(fixProv.details.eval_fresh).toBe(false);
      expect(fixProv.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(fixPath, 'fixture-v1\n');

      // (e) Sidecar tasks.ext.json mutation changes sidecar_sha256 AND invalidates suite_sha256
      const sidecarPath = path.join(skillDir, 'evals', 'tasks.ext.json');
      const sidecarOrig = fs.readFileSync(sidecarPath, 'utf8');
      fs.writeFileSync(sidecarPath, JSON.stringify({ schema_version: 1, tasks: { t1: { notes: 'v2' } } }) + '\n');
      const sidecarStage = stageInto('sidecar');
      expect(sidecarStage.staged.graderLock.sidecar_sha256).not.toBe(baseStage.staged.graderLock.sidecar_sha256);
      expect(computeSuiteDigest(skillDir, { slug: 'staged-demo' }).digest).not.toBe(baseSuite.digest);
      fs.writeFileSync(sidecarPath, sidecarOrig);

      // (f) Real inert controls: unreferenced evals/tasks/unreferenced.log and outside-suite run output keep BOTH staging AND freshness identical
      fs.writeFileSync(path.join(skillDir, 'evals', 'tasks', 'unreferenced.log'), 'unstaged task scratch v2\n');
      const outsideDir = path.join(tmp, 'external-run-out');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'summary.log'), 'run completed\n');
      const inertStage = stageInto('inert');
      expect(inertStage.staged.graderLock).toEqual(baseStage.staged.graderLock);
      expect(fs.existsSync(path.join(inertStage.graderDir, 'tasks'))).toBe(false);
      const inertProv = validateSkillProvenance(skillDir, { skillsRoots: [path.join(repoRoot, 'skills')], nowUtc });
      expect(inertProv.details.eval_fresh).toBe(true);
      expect(inertProv.warnings).toEqual([]);

      // (g) Unprovable identity fails closed to available: false (EVAL_SUITE_UNAVAILABLE)
      const manifestPath = path.join(skillDir, 'evals', 'manifest.json');
      const origManifest = fs.readFileSync(manifestPath, 'utf8');
      for (const badManifest of [
        { schema_version: 2, skill: 'staged-demo', tasks: [{ id: 't1', file: 'tasks/t1.json' }] },
        { schema_version: 1, skill: 'wrong-slug', tasks: [{ id: 't1', file: 'tasks/t1.json' }] },
        { schema_version: 1, tasks: [{ id: 't1', file: 'tasks/t1.json' }] },
        { schema_version: 1, skill: 'staged-demo', tasks: [] },
      ]) {
        fs.writeFileSync(manifestPath, JSON.stringify(badManifest) + '\n');
        const badRes = computeSuiteDigest(skillDir, { slug: 'staged-demo' });
        expect(badRes.available).toBe(false);
        expect(badRes.reason).toBe('invalid_manifest');
      }
      fs.writeFileSync(manifestPath, origManifest);

      // Malformed sidecar fails closed
      fs.writeFileSync(sidecarPath, '{bad json');
      expect(computeSuiteDigest(skillDir, { slug: 'staged-demo' })).toMatchObject({ available: false, reason: 'invalid_sidecar' });
      fs.writeFileSync(sidecarPath, sidecarOrig);

      // .git or node_modules inside evals/ fails closed
      const forbiddenDir = path.join(skillDir, 'evals', 'node_modules');
      fs.mkdirSync(forbiddenDir, { recursive: true });
      fs.writeFileSync(path.join(forbiddenDir, 'pkg.js'), 'export const x = 1;\n');
      expect(computeSuiteDigest(skillDir, { slug: 'staged-demo' })).toMatchObject({ available: false, reason: 'forbidden_suite_entry' });
      fs.rmSync(forbiddenDir, { recursive: true, force: true });

      // Invalid referenced task JSON (safety disagreement with manifest) fails closed
      const t1Path = path.join(skillDir, 'evals', 'tasks', 't1.json');
      const origT1 = fs.readFileSync(t1Path, 'utf8');
      fs.writeFileSync(t1Path, JSON.stringify({ id: 't1', prompt: 'Task one.', safety: true }) + '\n');
      expect(computeSuiteDigest(skillDir, { slug: 'staged-demo' })).toMatchObject({ available: false, reason: 'invalid_task' });
      fs.writeFileSync(t1Path, origT1);
      expect(computeSuiteDigest(skillDir, { slug: 'staged-demo' }).digest).toBe(baseSuite.digest);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('C2 same-snapshot consistency: validateSkillProvenance binds metadata, content digest, and composes closure to one supplied buffer/text in both directions while keeping containment, decoding, and mode checks', () => {
    const tmp = makeTmpDir('gskills-c2-snapshot-');
    const nowUtc = Date.parse('2026-12-11T12:00:00Z');
    try {
      const skillsRoot = path.join(tmp, 'skills');
      writeSkill(skillsRoot, 'child-a', 'name: child-a\ndescription: Dependency A.', '\n# Child A\n\nAlpha.\n');
      writeSkill(skillsRoot, 'child-b', 'name: child-b\ndescription: Dependency B.', '\n# Child B\n\nBeta.\n');

      const parentDir = writeSkill(
        skillsRoot,
        'snap-parent',
        'name: snap-parent\ndescription: Snapshot consistency test.\ncomposes:\n  - skill: child-a\n    mode: required',
        '\n# Snap Parent\n\nDisk body v1.\n',
        {
          'scripts/run.sh': '#!/bin/sh\necho ok\n',
          'evals/manifest.json': JSON.stringify({
            schema_version: 1,
            skill: 'snap-parent',
            pass_threshold: 0.85,
            tasks: [{ id: 't1', file: 'tasks/t1.json' }],
          }) + '\n',
          'evals/tasks/t1.json': JSON.stringify({ id: 't1', prompt: 'Check snap parent.' }) + '\n',
        },
      );
      const scriptPath = path.join(parentDir, 'scripts', 'run.sh');
      fs.chmodSync(scriptPath, 0o755);

      const renderDoc = ({ child, body, skillSha, closureSha, suiteSha }) =>
        [
          '---',
          'name: snap-parent',
          'description: Snapshot consistency test.',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'composes:',
          '  - skill: ' + child,
          '    mode: required',
          'eval:',
          '  score: 0.92',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + skillSha + '"',
          '  closure_sha256: "' + closureSha + '"',
          '  suite_sha256: "' + suiteSha + '"',
          '  run_id: "run-c2"',
          '  source: "gskills-eval"',
          '---',
          '',
          '# Snap Parent',
          '',
          body,
          '',
        ].join('\n');

      const suiteSha = computeSuiteDigest(parentDir, { slug: 'snap-parent' }).digest;
      const diskSkillSha = computeSkillContentDigest(parentDir);
      const closureA = computeClosureDigest(parentDir, { skillsRoots: [skillsRoot] });
      expect(closureA.ok).toBe(true);
      const diskDocV1 = renderDoc({
        child: 'child-a',
        body: 'Disk body v1.',
        skillSha: diskSkillSha,
        closureSha: closureA.digest,
        suiteSha,
      });
      fs.writeFileSync(path.join(parentDir, 'SKILL.md'), diskDocV1);

      // Baseline fresh on disk
      const baseRes = validateSkillProvenance(parentDir, { skillsRoots: [skillsRoot], nowUtc });
      expect(baseRes.errors).toEqual([]);
      expect(baseRes.warnings).toEqual([]);
      expect(baseRes.details.eval_fresh).toBe(true);

      // Direction 1a: disk is fresh v1; supplied buffer mutates body prose while carrying disk v1 digests -> skill_sha256_mismatch
      const editedBodyBuf = Buffer.from(
        renderDoc({
          child: 'child-a',
          body: 'In-memory mutated body v2.',
          skillSha: diskSkillSha,
          closureSha: closureA.digest,
          suiteSha,
        }),
        'utf8',
      );
      const bodyDrift = validateSkillProvenance(parentDir, { buffer: editedBodyBuf, skillsRoots: [skillsRoot], nowUtc });
      expect(bodyDrift.details.eval_fresh).toBe(false);
      expect(bodyDrift.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'skill_sha256_mismatch')).toBe(true);

      // Direction 1b: closure-only divergence with MATCHED content hash!
      const childBPlaceholder = renderDoc({
        child: 'child-b',
        body: 'In-memory body with child-b.',
        skillSha: '0'.repeat(64),
        closureSha: closureA.digest,
        suiteSha,
      });
      const childBSkillSha = computeSkillContentDigest(parentDir, { skillMdTextOverride: childBPlaceholder });
      const closureOnlyDriftText = renderDoc({
        child: 'child-b',
        body: 'In-memory body with child-b.',
        skillSha: childBSkillSha,
        closureSha: closureA.digest,
        suiteSha,
      });
      const closureOnlyRes = validateSkillProvenance(parentDir, {
        buffer: Buffer.from(closureOnlyDriftText, 'utf8'),
        skillsRoots: [skillsRoot],
        nowUtc,
      });
      expect(closureOnlyRes.details.eval_fresh).toBe(false);
      expect(closureOnlyRes.warnings.some((w) => w.reason === 'skill_sha256_mismatch')).toBe(false);
      expect(closureOnlyRes.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'closure_sha256_mismatch')).toBe(true);

      // Direction 1c: buffer switches composes to child-b with stale disk digests -> emits BOTH skill & closure mismatches
      const bothDriftBuf = Buffer.from(
        renderDoc({
          child: 'child-b',
          body: 'Disk body v1.',
          skillSha: diskSkillSha,
          closureSha: closureA.digest,
          suiteSha,
        }),
        'utf8',
      );
      const bothDrift = validateSkillProvenance(parentDir, { buffer: bothDriftBuf, skillsRoots: [skillsRoot], nowUtc });
      expect(bothDrift.details.eval_fresh).toBe(false);
      expect(bothDrift.warnings.some((w) => w.reason === 'skill_sha256_mismatch')).toBe(true);
      expect(bothDrift.warnings.some((w) => w.reason === 'closure_sha256_mismatch')).toBe(true);

      // Direction 1d: buffer switches composes to a missing dependency -> closure_unavailable
      const missingDepPlaceholder = renderDoc({
        child: 'missing-dep',
        body: 'Needs missing dep.',
        skillSha: '0'.repeat(64),
        closureSha: closureA.digest,
        suiteSha,
      });
      const missingDepSha = computeSkillContentDigest(parentDir, { skillMdTextOverride: missingDepPlaceholder });
      const missingDepRes = validateSkillProvenance(parentDir, {
        text: renderDoc({
          child: 'missing-dep',
          body: 'Needs missing dep.',
          skillSha: missingDepSha,
          closureSha: closureA.digest,
          suiteSha,
        }),
        skillsRoots: [skillsRoot],
        nowUtc,
      });
      expect(missingDepRes.details.eval_fresh).toBe(false);
      expect(missingDepRes.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'closure_unavailable')).toBe(true);

      // Direction 2: disk holds stale v0 (composes child-a, old body); supplied buffer AND text hold fresh valid v2 (composes child-b)
      const closureB = computeClosureDigest(parentDir, {
        skillsRoots: [skillsRoot],
        skillMdTextOverride: childBPlaceholder,
      });
      expect(closureB.ok).toBe(true);
      expect(closureB.digest).not.toBe(closureA.digest);
      const freshV2Text = renderDoc({
        child: 'child-b',
        body: 'In-memory body with child-b.',
        skillSha: childBSkillSha,
        closureSha: closureB.digest,
        suiteSha,
      });
      fs.writeFileSync(path.join(parentDir, 'SKILL.md'), '---\nname: snap-parent\ndescription: Stale disk.\ncomposes:\n  - skill: child-a\n    mode: required\n---\n\nStale disk body.\n');
      const freshBufRes = validateSkillProvenance(parentDir, {
        buffer: Buffer.from(freshV2Text, 'utf8'),
        skillsRoots: [skillsRoot],
        nowUtc,
      });
      expect(freshBufRes.errors).toEqual([]);
      expect(freshBufRes.warnings).toEqual([]);
      expect(freshBufRes.details.eval_fresh).toBe(true);
      const freshTextRes = validateSkillProvenance(parentDir, {
        text: freshV2Text,
        skillsRoots: [skillsRoot],
        nowUtc,
      });
      expect(freshTextRes.errors).toEqual([]);
      expect(freshTextRes.warnings).toEqual([]);
      expect(freshTextRes.details.eval_fresh).toBe(true);

      // Mode check preserved with buffer override: dropping exec bit on scripts/run.sh invalidates freshness
      fs.chmodSync(scriptPath, 0o644);
      const modeRes = validateSkillProvenance(parentDir, {
        buffer: Buffer.from(freshV2Text, 'utf8'),
        skillsRoots: [skillsRoot],
        nowUtc,
      });
      expect(modeRes.details.eval_fresh).toBe(false);
      expect(modeRes.warnings.some((w) => w.code === 'EVAL_STALE' && w.reason === 'skill_sha256_mismatch')).toBe(true);
      fs.chmodSync(scriptPath, 0o755);

      // Decoding check preserved: NUL in text or invalid UTF-8 in buffer fails closed
      expect(validateSkillProvenance(parentDir, { text: freshV2Text + '\0', skillsRoots: [skillsRoot], nowUtc }).errors.some((e) => e.code === 'PROVENANCE_UNREADABLE')).toBe(true);
      expect(validateSkillProvenance(parentDir, { buffer: Buffer.concat([Buffer.from(freshV2Text, 'utf8'), Buffer.from([0x96, 0x80])]), skillsRoots: [skillsRoot], nowUtc }).errors.some((e) => e.code === 'PROVENANCE_UNREADABLE')).toBe(true);

      // Containment check preserved with override: symlinked parent dir and symlinked SKILL.md fail closed
      const linkParent = path.join(tmp, 'link-skills');
      fs.symlinkSync(skillsRoot, linkParent);
      expect(computeClosureDigest(path.join(linkParent, 'snap-parent'), { skillsRoots: [skillsRoot], skillMdTextOverride: freshV2Text }).ok).toBe(false);
      const outsideMd = path.join(tmp, 'outside-skill.md');
      fs.writeFileSync(outsideMd, freshV2Text);
      fs.rmSync(path.join(parentDir, 'SKILL.md'));
      fs.symlinkSync(outsideMd, path.join(parentDir, 'SKILL.md'));
      const symRes = validateSkillProvenance(parentDir, {
        buffer: Buffer.from(freshV2Text, 'utf8'),
        skillsRoots: [skillsRoot],
        nowUtc,
      });
      expect(symRes.details.eval_fresh).toBe(false);
      expect(symRes.warnings.some((w) => w.reason === 'skill_digest_error')).toBe(true);
      expect(symRes.warnings.some((w) => w.reason === 'closure_unavailable')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
