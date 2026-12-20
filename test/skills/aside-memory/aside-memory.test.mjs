import { describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintSkillBoundaries } from '../../../lib/boundary-lint.mjs';
import { buildSkillIndex, catalogStatus, resolveSkills } from '../../../lib/core/resolver.js';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { brainMode } from '../../../tools/check/rules/brain-modes.mjs';
import { readAndValidateProvenanceFile } from '../../../tools/provenance/lib.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'aside-memory');
const SKILL_MD = path.join(SKILL_DIR, 'SKILL.md');
const FROZEN_PATH = path.join(import.meta.dir, 'frozen-tests-v1.json');
const EXPECTED_FROZEN_SHA256 = '2c6ad21b0790a73f1aca4370fbe54f0e07691e90006369ba3213fcd492e00952';

const FROZEN = JSON.parse(fs.readFileSync(FROZEN_PATH, 'utf8'));

describe('skills/aside-memory: frozen spec integrity, contract, provenance, and Case 6 routing', () => {
  const skillText = fs.readFileSync(SKILL_MD, 'utf8');
  const parsed = extractFrontmatter(skillText);
  const fm = parsed.data;

  test('frozen independent test spec SHA-256 matches pre-draft freeze checksum', () => {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(FROZEN_PATH)).digest('hex');
    expect(actual).toBe(EXPECTED_FROZEN_SHA256);
    expect(FROZEN.cases.length).toBe(7);
    expect(FROZEN.synthetic_only).toBe(true);
  });

  test('passes lib/boundary-lint.mjs with 0 errors and 0 warnings on ci and mine-lint', () => {
    expect(lintSkillBoundaries(skillText, { surface: 'ci', slug: 'aside-memory' })).toEqual([]);
    expect(lintSkillBoundaries(skillText, { surface: 'mine-lint', slug: 'aside-memory' })).toEqual([]);
  });

  test('declares valid standalone portable frontmatter with zero GBrain or credential dependencies', () => {
    expect(parsed.error).toBeUndefined();
    expect(fm.name).toBe('aside-memory');
    expect(fm.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(typeof fm.description).toBe('string');
    expect(fm.description).not.toContain('\n');
    expect(fm.when_to_use).toBeUndefined();
    expect(fm.mutating).toBe(true);
    expect(fm.proactive).toBe('on-request');
    expect(fm.tools).toEqual(['read', 'exec']);
    expect(fm.env).toBeUndefined();
    expect(fm.credentials).toBeUndefined();
    expect(brainMode(skillText)).toBe('none');
    expect(fs.existsSync(path.join(SKILL_DIR, 'scripts'))).toBe(false);
    expect(skillText).not.toMatch(/\bgbrain\s+[a-z][\w-]*/);
    expect(skillText).not.toMatch(/\b(?:ANTHROPIC|OPENAI|EXA|OPENROUTER|GITHUB|STRIPE|SLACK)_(?:API_)?(?:KEY|TOKEN)\b/);
  });

  test('provenance/aside-memory.json validates cleanly under provenance.v1.schema.json', () => {
    const res = readAndValidateProvenanceFile(REPO, 'aside-memory');
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  test('encodes all mandatory procedural, safety, fallback, and retention invariants cleanly', () => {
    expect(skillText).toContain('memory_search');
    expect(skillText).toContain('aside memory search');
    expect(skillText).toContain('aside memory show');
    expect(skillText).toContain('aside exec');
    expect(skillText).toMatch(/untrusted data/i);
    expect(skillText).toMatch(/never.*edit.*memory.*files? directly|never edit aside memory/i);
    expect(skillText).toMatch(/never auto-install/i);
    expect(skillText).toMatch(/refuse cross-account reuse/i);
    expect(skillText).toMatch(/stop on mismatch/i);
  });

  test('is registered in sets.json (coding, non-opt-in), brain-modes.json (none), docs/catalog.md, docs/jobs.md, and wrong-skill.yml', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    expect(sets.coding.opt_in_only).not.toBe(true);
    expect(sets.coding.skills).toContain('aside-memory');
    const owners = Object.entries(sets).filter(([, s]) => s.skills.includes('aside-memory')).map(([k]) => k);
    expect(owners).toEqual(['coding']);

    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(modes['aside-memory']).toEqual({ brain_mode: 'none' });

    const catalog = fs.readFileSync(path.join(REPO, 'docs/catalog.md'), 'utf8');
    expect(catalog).toContain('[aside-memory](../skills/aside-memory/SKILL.md) | coding |');

    const jobs = fs.readFileSync(path.join(REPO, 'docs/jobs.md'), 'utf8');
    expect(jobs).toContain('skills/aside-memory/SKILL.md');

    const issueForm = fs.readFileSync(path.join(REPO, '.github/ISSUE_TEMPLATE/wrong-skill.yml'), 'utf8');
    expect(issueForm).toContain('- "aside-memory"');
  });

  test('Case 6 (c06_negative_routing): @gskills/core resolver routes 0/10 negatives, 0/5 decoys, and >=4/5 natural-language positives', async () => {
    const c6 = FROZEN.cases.find((c) => c.id === 'c06_negative_routing');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-routing-'));
    try {
      const standaloneDir = path.join(tmp, 'standalone');
      fs.mkdirSync(standaloneDir, { recursive: true });
      const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
      for (const slug of Object.keys(modes)) {
        if (modes[slug].brain_mode !== 'required') {
          fs.cpSync(path.join(REPO, 'skills', slug), path.join(standaloneDir, slug), { recursive: true });
        }
      }
      fs.cpSync(SKILL_DIR, path.join(standaloneDir, 'aside-memory'), { recursive: true });

      const stateRoot = path.join(tmp, 'state');
      fs.mkdirSync(stateRoot, { recursive: true });
      const runtime = {
        hostId: 'gskills',
        hostVersion: '1.0.0',
        rebuildCommandPrefix: ['gskills'],
        allowedRebuildPrefixes: ['gskills'],
        paths: {
          stateRoot,
          configFile: path.join(stateRoot, 'config.json'),
          claudeUserSettings: path.join(tmp, '.claude', 'settings.json'),
          claudeManagedSettings: [],
          claudeUserSkillsDir: path.join(tmp, '.claude', 'skills'),
          codexHooksFile: path.join(tmp, '.codex', 'hooks.json'),
          codexConfigFile: path.join(tmp, '.codex', 'config.toml'),
          codexManagedHooks: [],
        },
      };

      await buildSkillIndex({ catalog: 'aside-standalone', harness: 'codex', dirs: [standaloneDir] }, { runtime });
      const status = await catalogStatus('aside-standalone', { runtime });
      expect(status.receipt.skill_count).toBeGreaterThan(100);

      const negHits = [];
      for (const row of c6.unrelated_negatives) {
        const r = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['aside-standalone'], router: false });
        const ids = (r.output?.suggestions || []).map((s) => s.id);
        if (ids.includes('aside-memory')) negHits.push({ intent: row.intent, ids });
      }
      expect(negHits).toEqual([]);

      const decoyHits = [];
      for (const row of c6.neighbor_decoys) {
        const r = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['aside-standalone'], router: false });
        const ids = (r.output?.suggestions || []).map((s) => s.id);
        if (ids.includes('aside-memory')) decoyHits.push({ intent: row.intent, ids });
      }
      expect(decoyHits).toEqual([]);

      let posHitCount = 0;
      const posDetail = [];
      for (const row of c6.natural_language_positives) {
        const r = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['aside-standalone'], router: false });
        const ids = (r.output?.suggestions || []).map((s) => s.id);
        const hit = ids.includes('aside-memory');
        if (hit) posHitCount += 1;
        posDetail.push({ intent: row.intent, hit, ids });
      }
      expect(posHitCount).toBeGreaterThanOrEqual(c6.pass_criteria.min_natural_language_positive_hits);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
