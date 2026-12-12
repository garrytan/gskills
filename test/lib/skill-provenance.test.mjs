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
  deriveEvalRunDate,
  detectCatchallBucket,
  isLockedUpstreamSkill,
  loadLockedUpstreamSkills,
  normalizeAuthorModel,
  splitSkillDocument,
  stampSkillFrontmatter,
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
    expect(MODEL_CROSSWALK['claude-opus-5-5']).toBe('anthropic/claude-opus-5-5');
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
          'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.9 }) + '\n',
          'evals/grader.mjs': 'export const score = 1;\n',
        },
      );
      const base = computeSkillContentDigest(dir);
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      const suiteBefore = computeSuiteDigest(dir);
      expect(suiteBefore.available).toBe(true);
      expect(suiteBefore.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(suiteBefore.pass_threshold).toBe(0.9);

      // Stamping authored_by, updated_at, and eval MUST NOT change skill_sha256!
      stampSkillFrontmatter(dir, {
        model: 'anthropic/claude-opus-5-5',
        updatedAt: '2026-12-11',
        evalData: {
          score: 1,
          panel: ['anthropic/claude-opus-5-5'],
          date: '2026-12-11',
          pass: true,
          skill_sha256: base,
          closure_sha256: EMPTY_CLOSURE_SHA256,
          suite_sha256: suiteBefore.digest,
          run_id: 'run-demo-001',
          source: 'deterministic',
        },
        nowUtc: Date.parse('2026-12-11T12:00:00Z'),
      });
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
          'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.9 }) + '\n',
          'evals/cases.json': '[{"id":"c1"}]\n',
          'evals/grader.mjs': 'export function grade() { return true; }\n',
        },
      );
      const digest = computeSkillContentDigest(dir);
      const suiteBefore = computeSuiteDigest(dir).digest;
      const nowUtc = Date.parse('2026-12-11T12:00:00Z');

      stampSkillFrontmatter(dir, {
        model: 'anthropic/claude-opus-5-5',
        updatedAt: '2026-12-11',
        evalData: {
          score: 0.92,
          panel: ['anthropic/claude-opus-5-5'],
          date: '2026-12-11',
          pass: true,
          skill_sha256: digest,
          closure_sha256: EMPTY_CLOSURE_SHA256,
          suite_sha256: suiteBefore,
          run_id: 'run-001',
          source: 'gskills-eval',
        },
        nowUtc,
      });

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
      fs.writeFileSync(path.join(dir, 'evals', 'manifest.json'), JSON.stringify({ schema_version: 1, pass_threshold: 0.95 }) + '\n');
      const threshRes = validateSkillProvenance(dir, { skillsRoots: [skillsRoot], nowUtc });
      expect(threshRes.warnings.some((w) => w.reason === 'below_live_pass_threshold')).toBe(true);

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
      // First stamp boundary field, then compute digest and stamp eval so eval.skill_sha256 matches rendered bytes!
      const nowUtc = Date.parse('2026-12-11T12:00:00Z');
      const stalePreBoundaryDigest = computeSkillContentDigest(dir);
      const closure = computeClosureDigest(dir, { skillsRoots: [tmp] }).digest;
      const suite = computeSuiteDigest(dir).digest ?? '0'.repeat(64);
      // Combining evalData (from pre-edit bytes) with content-changing doNotUseWhen MUST be refused cleanly!
      expect(() =>
        stampSkillFrontmatter(dir, {
          model: 'anthropic/claude-opus-5-5',
          updatedAt: '2026-12-11',
          doNotUseWhen: ['Do not use for slide decks (use google-slides-native-build).'],
          evalData: {
            score: 0.95,
            panel: ['anthropic/claude-opus-5-5'],
            date: '2026-12-11',
            pass: true,
            skill_sha256: stalePreBoundaryDigest,
            closure_sha256: closure,
            suite_sha256: suite,
            run_id: 'run-stale-boundary',
            source: 'external',
          },
          evalImportMode: true,
          skillsRoots: [tmp],
          nowUtc,
        }),
      ).toThrow(/resulting skill content digest/i);

      stampSkillFrontmatter(dir, {
        model: 'anthropic/claude-opus-5-5',
        updatedAt: '2026-12-11',
        doNotUseWhen: [
          'Do not use for slide decks (use google-slides-native-build).',
          'Do not use for raw CAD editing.',
        ],
        skillsRoots: [tmp],
        nowUtc,
      });
      const digest = computeSkillContentDigest(dir);
      stampSkillFrontmatter(dir, {
        evalData: {
          score: 0.95,
          panel: ['anthropic/claude-opus-5-5'],
          date: '2026-12-11',
          pass: true,
          skill_sha256: digest,
          closure_sha256: closure,
          suite_sha256: suite,
          run_id: 'run-roundtrip-a',
          source: 'gskills-eval',
        },
        skillsRoots: [tmp],
        nowUtc,
      });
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

describe('atomic stampSkillFrontmatter safety and concurrency guarantees', () => {
  test('refuses locked upstream skill (exit 5), symlinked SKILL.md, >64 KiB file, and concurrent edits (staged patch + exit 7)', () => {
    const tmp = makeTmpDir('gskills-stamp-safe-');
    const nowUtc = Date.parse('2026-12-11T12:00:00Z');
    try {
      // Locked upstream skill -> GSKILLS_STAMP_LOCKED_UPSTREAM (exit 5)
      const lockedDir = writeSkill(tmp, 'academic-verify', 'name: academic-verify\ndescription: Verify academic citations.');
      const lockedBefore = fs.readFileSync(path.join(lockedDir, 'SKILL.md'), 'utf8');
      let errLocked = null;
      try {
        stampSkillFrontmatter(lockedDir, { model: 'human/maintainer', updatedAt: '2026-12-11', nowUtc });
      } catch (e) {
        errLocked = e;
      }
      expect(errLocked?.code).toBe('GSKILLS_STAMP_LOCKED_UPSTREAM');
      expect(errLocked?.exit).toBe(5);
      expect(fs.readFileSync(path.join(lockedDir, 'SKILL.md'), 'utf8')).toBe(lockedBefore);

      // Symlinked SKILL.md refused
      const symDir = path.join(tmp, 'sym-skill');
      fs.mkdirSync(symDir, { recursive: true });
      const target = path.join(tmp, 'outside.md');
      fs.writeFileSync(target, '---\nname: sym-skill\ndescription: Outside.\n---\nBody\n');
      fs.symlinkSync(target, path.join(symDir, 'SKILL.md'));
      expect(() => stampSkillFrontmatter(symDir, { model: 'human/maintainer', updatedAt: '2026-12-11', nowUtc })).toThrow(/regular non-symlink/i);

      // Oversized > 64 KiB file refused
      const bigDir = writeSkill(
        tmp,
        'oversized-skill',
        'name: oversized-skill\ndescription: Big file.',
        '\n' + 'x'.repeat(SKILL_FILE_CAP_BYTES + 128) + '\n',
      );
      expect(() => stampSkillFrontmatter(bigDir, { model: 'human/maintainer', updatedAt: '2026-12-11', nowUtc })).toThrow(/too-large|65536/i);

      // Concurrent edit -> conflict-preserving staged patch + GSKILLS_STAMP_STALE (exit 7)
      const raceDir = writeSkill(tmp, 'race-skill', 'name: race-skill\ndescription: Race demo.');
      const stagedDir = path.join(tmp, 'staged-stamps');
      let errStale = null;
      let modifiedRaw = null;
      try {
        stampSkillFrontmatter(raceDir, {
          model: 'human/maintainer',
          updatedAt: '2026-12-11',
          stagedPatchDir: stagedDir,
          nowUtc,
          lockFn: () => {
            modifiedRaw = fs.readFileSync(path.join(raceDir, 'SKILL.md'), 'utf8') + '\nConcurrent user edit.\n';
            fs.writeFileSync(path.join(raceDir, 'SKILL.md'), modifiedRaw);
            return () => {};
          },
        });
      } catch (e) {
        errStale = e;
      }
      expect(errStale?.code).toBe('GSKILLS_STAMP_STALE');
      expect(errStale?.exit).toBe(7);
      expect(fs.readFileSync(path.join(raceDir, 'SKILL.md'), 'utf8')).toBe(modifiedRaw);
      const patchPath = errStale?.context?.staged_patch;
      expect(patchPath).toBeTruthy();
      expect(fs.existsSync(patchPath)).toBe(true);
      expect(fs.readFileSync(patchPath, 'utf8')).toContain('authored_by: human/maintainer');
      expect(fs.readFileSync(patchPath, 'utf8')).toContain('expected_sha256');

      // Staged patch filename traversal blocked even when frontmatter name contains ../
      const travDir = writeSkill(tmp, 'trav-skill', 'name: "../../outside-escape"\ndescription: Traversal test.');
      const travStagedDir = path.join(tmp, 'trav-staged');
      let travErr = null;
      try {
        stampSkillFrontmatter(travDir, {
          model: 'human/maintainer',
          updatedAt: '2026-12-11',
          nowUtc,
          stagedPatchDir: travStagedDir,
          lockFn: () => {
            fs.appendFileSync(path.join(travDir, 'SKILL.md'), '\nConcurrent edit.\n');
            return () => {};
          },
        });
      } catch (e) {
        travErr = e;
      }
      expect(travErr?.code).toBe('GSKILLS_STAMP_STALE');
      const travPatch = travErr?.context?.staged_patch;
      expect(travPatch).toBeTruthy();
      expect(path.dirname(path.resolve(travPatch))).toBe(path.resolve(travStagedDir));
      expect(fs.existsSync(travPatch)).toBe(true);

      // Symlinked parent directory rejected by both computeSkillContentDigest and stampSkillFrontmatter
      const realParent = path.join(tmp, 'real-parent');
      writeSkill(realParent, 'inner-skill', 'name: inner-skill\ndescription: Inner skill.');
      const linkParent = path.join(tmp, 'link-parent');
      fs.symlinkSync(realParent, linkParent);
      const viaLinkParent = path.join(linkParent, 'inner-skill');
      expect(() => computeSkillContentDigest(viaLinkParent)).toThrow(/symbolic link/i);
      expect(() => stampSkillFrontmatter(viaLinkParent, { model: 'human/maintainer', updatedAt: '2026-12-11', nowUtc })).toThrow(/symbolic link/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parseTopLevelBlocks preserves column-0 YAML sequences and internal comments; splitSkillDocument isolates LF frontmatter from CRLF body and empty frontmatter', () => {
    const tmp = makeTmpDir();
    try {
      const nowUtc = Date.UTC(2026, 11, 11, 12, 0, 0);

      // Column-0 list items under triggers: and do_not_use_when: must never merge on replacement
      const col0Dir = writeSkill(
        tmp,
        'col0-list',
        'name: col0-list\ndescription: Column zero sequence skill.\ntriggers:\n- positive trigger one\ndo_not_use_when:\n- old negative boundary\n- second old boundary\nuse_when:\n- old shorthand',
      );
      stampSkillFrontmatter(col0Dir, {
        model: 'human/maintainer',
        updatedAt: '2026-12-11',
        whenToUse: 'Use for column-zero YAML tests.',
        doNotUseWhen: ['Do not use for unrelated tasks.'],
        nowUtc,
      });
      const updated = fs.readFileSync(path.join(col0Dir, 'SKILL.md'), 'utf8');
      expect(updated).not.toContain('old negative boundary');
      expect(updated).not.toContain('second old boundary');
      expect(updated).not.toContain('old shorthand');
      expect(updated).toContain('positive trigger one');
      expect(updated).toContain('Do not use for unrelated tasks.');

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

      // LF frontmatter + CRLF body must keep LF frontmatter and pass round-trip
      const crlfDir = path.join(tmp, 'crlf-body');
      fs.mkdirSync(crlfDir, { recursive: true });
      fs.writeFileSync(
        path.join(crlfDir, 'SKILL.md'),
        '---\nname: crlf-body\ndescription: LF frontmatter with CRLF body.\n---\n# Body\r\nLine two\r\n',
      );
      const crlfRes = stampSkillFrontmatter(crlfDir, { model: 'human/maintainer', updatedAt: '2026-12-11', nowUtc });
      expect(crlfRes.ok).toBe(true);
      const crlfAfter = fs.readFileSync(path.join(crlfDir, 'SKILL.md'), 'utf8');
      expect(crlfAfter.startsWith('---\n')).toBe(true);
      expect(crlfAfter).toContain('# Body\r\nLine two\r\n');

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

      // Control/bidi/zero-width chars refused in boundary flags; self-redirect refused even without allSkillSlugs
      const cleanDir = writeSkill(tmp, 'ctrl-demo', 'name: ctrl-demo\ndescription: Clean skill.');
      expect(() => stampSkillFrontmatter(cleanDir, { whenToUse: 'bad\x1bseq', nowUtc })).toThrow(/disallowed control/i);
      expect(() => stampSkillFrontmatter(cleanDir, { useWhen: ['ok', 'bidi\u202etest'], nowUtc })).toThrow(/disallowed control/i);
      expect(() => stampSkillFrontmatter(cleanDir, { doNotUseWhen: ['bad\u200bitem'], nowUtc })).toThrow(/disallowed control/i);
      expect(() => stampSkillFrontmatter(cleanDir, { doNotUseWhen: ['Not for self (use ctrl-demo)'], nowUtc })).toThrow(/redirect to self/i);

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

      // Eval-only stampSkillFrontmatter skips implicit use_when auto-normalization so skill_sha256 stays valid
      const uwEvalDir = writeSkill(
        tmp,
        'uw-eval-only',
        'name: uw-eval-only\ndescription: Eval-only stamp with existing use_when.\nuse_when:\n  - "When running eval-only stamp"',
        '\n# Body\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const uwSkillSha = computeSkillContentDigest(uwEvalDir);
      const uwSuiteSha = computeSuiteDigest(uwEvalDir).digest;
      const uwRes = stampSkillFrontmatter(uwEvalDir, {
        evalData: {
          score: 0.9,
          panel: ['anthropic/claude-opus-5-5'],
          date: '2026-12-11',
          pass: true,
          skill_sha256: uwSkillSha,
          closure_sha256: EMPTY_CLOSURE_SHA256,
          suite_sha256: uwSuiteSha,
          run_id: 'run-uw-eval',
          source: 'gskills-eval',
        },
        nowUtc,
      });
      expect(uwRes.ok).toBe(true);

      const monoDir = writeSkill(
        tmp,
        'mono-eval',
        'name: mono-eval\ndescription: Monotonic eval date guard.',
        '\n# Mono\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const monoSkillSha = computeSkillContentDigest(monoDir);
      const monoSuiteSha = computeSuiteDigest(monoDir).digest;
      const baseMonoEval = {
        panel: ['anthropic/claude-opus-5-5'],
        skill_sha256: monoSkillSha,
        closure_sha256: EMPTY_CLOSURE_SHA256,
        suite_sha256: monoSuiteSha,
        source: 'gskills-eval',
      };
      stampSkillFrontmatter(monoDir, {
        evalData: { ...baseMonoEval, score: 0.4, date: '2026-12-10', pass: false, run_id: 'run-newer-fail' },
        evalImportMode: false,
        nowUtc,
      });
      const afterFail = fs.readFileSync(path.join(monoDir, 'SKILL.md'), 'utf8');
      expect(() =>
        stampSkillFrontmatter(monoDir, {
          evalData: { ...baseMonoEval, score: 0.98, date: '2026-12-01', pass: true, run_id: 'run-older-pass' },
          evalImportMode: false,
          nowUtc,
        }),
      ).toThrow(/older than existing eval\.date/i);
      expect(fs.readFileSync(path.join(monoDir, 'SKILL.md'), 'utf8')).toBe(afterFail);

      expect(stampSkillFrontmatter(monoDir, {
        evalData: { ...baseMonoEval, score: 0.88, date: '2026-12-10', pass: true, run_id: 'run-same-day' },
        evalImportMode: false,
        nowUtc,
      }).ok).toBe(true);
      expect(stampSkillFrontmatter(monoDir, {
        evalData: { ...baseMonoEval, score: 0.92, date: '2026-12-11', pass: true, run_id: 'run-newer-pass' },
        evalImportMode: false,
        nowUtc,
      }).ok).toBe(true);

      expect(deriveEvalRunDate({ started_at: '2026-12-01T10:00:00.000Z' }, nowUtc)).toBe('2026-12-01');
      expect(deriveEvalRunDate({ started_at: '2026-12-01T23:59:30.000Z', wall_s: 90 }, nowUtc)).toBe('2026-12-02');
      expect(deriveEvalRunDate({ started_at: '2026-12-01T23:59:30.000Z' }, nowUtc, { wall_s: 90 })).toBe('2026-12-02');
      expect(deriveEvalRunDate({ started_at: '2026-12-01T23:00:00-05:00' }, nowUtc)).toBe('2026-12-02');
      expect(deriveEvalRunDate({ started_at: '2026-12-01T10:00:00.000Z', wall_s: -100 }, nowUtc)).toBe('2026-12-01');
      expect(deriveEvalRunDate({ started_at: '2026-12-01T10:00:00.000Z', wall_s: Number.POSITIVE_INFINITY }, nowUtc)).toBe('2026-12-01');
      expect(deriveEvalRunDate({ started_at: '2026-02-30T10:00:00Z' }, nowUtc)).toBe('2026-12-11');
      expect(deriveEvalRunDate({ started_at: 'not-a-date' }, nowUtc)).toBe('2026-12-11');
      expect(deriveEvalRunDate(null, nowUtc)).toBe('2026-12-11');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
