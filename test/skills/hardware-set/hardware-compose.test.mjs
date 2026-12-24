import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_COMPOSE_LIMITS,
  extractHeadings,
  matchesSectionAnchor,
  parseSkillComposeMeta,
  validateComposeGraph,
} from '../../../lib/compose-check.mjs';
import { lineRules } from '../../../lib/content-policy.mjs';
import { aggregateReadiness, EnvCredentialProvider, parseCredentialRequirements } from '../../../lib/core/credentials.js';
import { chooseSets } from '../../../lib/install/sets.mjs';
import { buildSkillIndex, catalogStatus, resolveSkills } from '../../../lib/core/resolver.js';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { checkSkill, readFrontmatter as loadCheckFrontmatter } from '../../../lib/load-check.mjs';
import { checkBytes } from '../../../lib/privacy-check.mjs';
import { parseFrontmatter as checkParseFrontmatter } from '../../../tools/check/lib.mjs';
import { brainMode } from '../../../tools/check/rules/brain-modes.mjs';
import { envReads } from '../../../tools/check/rules/env-keys.mjs';
import { scanLine as scanSensitiveLine } from '../../../tools/check/rules/sensitive-data.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');

const HARDWARE_SLUGS = [
  'art-of-electronics',
  'blender-cad-render',
  'bms-andrea',
  'dfm-bralla',
  'embedded-systems-white',
  'emc-engineering-ott',
  'engineering-blueprint-pdf',
  'hardware-supply-chain',
  'image-sensors-nakamura',
  'incropera-thermal-design',
  'injection-molding-malloy',
  'kicad-atopile-pcb',
  'mech-human-safety-hazards',
  'mech-kinematics-constraints',
  'mech-statics-stability',
  'parametric-cad-prototype',
  'precision-machine-design',
  'printed-circuits-coombs',
  'reliability-dfmea',
  'shigley-structural-fea',
  'spi-bogatin',
  'technical-drawing-giesecke',
];

const LEAF_SLUGS = [
  'art-of-electronics',
  'blender-cad-render',
  'bms-andrea',
  'dfm-bralla',
  'mech-human-safety-hazards',
  'mech-kinematics-constraints',
  'mech-statics-stability',
  'printed-circuits-coombs',
  'technical-drawing-giesecke',
];

const HOST_LOCAL_PATH_PATTERNS = [
  /(?:^|[\s`"'(])\/(?:data|Users|home)\/[a-z0-9._-]+/i,
  /(?:^|[\s`"'(])\/usr\/local\/[a-z0-9._-]*venv\b/i,
  /\b(?:bypass|evade)\b.{0,24}\b(?:bot[- ]?detection|captcha|paywall|access[- ]?control)\b/i,
];

function loadHardwareSkills() {
  return HARDWARE_SLUGS.map((slug) => {
    const rel = path.join('skills', slug, 'SKILL.md');
    return {
      slug,
      path: rel,
      text: fs.readFileSync(path.join(REPO, rel), 'utf8'),
    };
  });
}

describe('hardware composable skill set (22 skills, full registration & offline verification)', () => {
  test('hardware set is registered in sets.json (not default) and brain-modes.json with validateComposeGraph returning 0 errors and 0 warnings', () => {
    const skills = loadHardwareSkills();
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;

    expect(sets.hardware).toBeDefined();
    expect(sets.hardware.opt_in_only).toBe(true);
    expect(chooseSets(sets, null, { profile: 'standalone' }).names).not.toContain('hardware');
    expect(chooseSets(sets, null, { profile: 'standalone', sets: ['hardware'] }).names).toContain('hardware');
    expect([...sets.hardware.skills].sort()).toEqual(HARDWARE_SLUGS);
    for (const slug of HARDWARE_SLUGS) {
      expect(sets.default.skills, slug + ' must never be in default').not.toContain(slug);
      expect(modes[slug], slug).toEqual({ brain_mode: 'none' });
    }

    const res = validateComposeGraph(skills, {
      aliasMode: 'error',
      sets,
      brainModes: modes,
    });
    expect(res.ok, JSON.stringify(res.findings, null, 2)).toBe(true);
    expect(res.findings).toEqual([]);

    for (const slug of LEAF_SLUGS) {
      const meta = parseSkillComposeMeta(skills.find((s) => s.slug === slug).text, { slug });
      expect(meta.composes, slug).toEqual([]);
      expect(res.graphs[slug].descendants, slug).toEqual([]);
    }

    const expectedOptionalEdges = {
      'hardware-supply-chain': [['dfm-bralla', 'optional']],
      'emc-engineering-ott': [
        ['printed-circuits-coombs', 'optional'],
        ['art-of-electronics', 'optional'],
      ],
      'parametric-cad-prototype': [['dfm-bralla', 'optional']],
      'spi-bogatin': [
        ['printed-circuits-coombs', 'optional'],
        ['emc-engineering-ott', 'optional'],
      ],
      'image-sensors-nakamura': [['art-of-electronics', 'optional']],
      'embedded-systems-white': [['art-of-electronics', 'optional']],
      'injection-molding-malloy': [['dfm-bralla', 'optional']],
      'precision-machine-design': [
        ['technical-drawing-giesecke', 'optional'],
        ['shigley-structural-fea', 'optional'],
        ['dfm-bralla', 'optional'],
      ],
      'shigley-structural-fea': [
        ['dfm-bralla', 'optional'],
        ['injection-molding-malloy', 'optional'],
      ],
      'incropera-thermal-design': [
        ['printed-circuits-coombs', 'optional'],
        ['bms-andrea', 'optional'],
        ['injection-molding-malloy', 'optional'],
      ],
      'reliability-dfmea': [
        ['printed-circuits-coombs', 'optional'],
        ['shigley-structural-fea', 'optional'],
        ['incropera-thermal-design', 'optional'],
        ['bms-andrea', 'optional'],
        ['dfm-bralla', 'optional'],
      ],
    };
    for (const [slug, expected] of Object.entries(expectedOptionalEdges)) {
      const meta = parseSkillComposeMeta(skills.find((s) => s.slug === slug).text, { slug });
      expect(meta.composes.map((e) => [e.skill, e.mode]), slug).toEqual(expected);
      expect(res.graphs[slug].descendants.length, slug).toBeLessThanOrEqual(DEFAULT_COMPOSE_LIMITS.maxChildren);
      expect(res.graphs[slug].maxDepth, slug).toBeLessThanOrEqual(DEFAULT_COMPOSE_LIMITS.maxDepth);
    }

    const kicadMeta = parseSkillComposeMeta(skills.find((s) => s.slug === 'kicad-atopile-pcb').text, {
      slug: 'kicad-atopile-pcb',
    });
    expect(kicadMeta.composes.filter((e) => e.mode === 'required').length).toBe(3);
    expect(kicadMeta.composes.filter((e) => e.mode === 'optional').length).toBe(1);
    const kicadGraph = res.graphs['kicad-atopile-pcb'];
    expect(kicadGraph.descendants.length).toBe(5);
    expect(kicadGraph.maxDepth).toBeLessThanOrEqual(DEFAULT_COMPOSE_LIMITS.maxDepth);
    expect(kicadGraph.requiredClosureTokens).toBeLessThanOrEqual(DEFAULT_COMPOSE_LIMITS.tokenBudget);

    const bpMeta = parseSkillComposeMeta(skills.find((s) => s.slug === 'engineering-blueprint-pdf').text, {
      slug: 'engineering-blueprint-pdf',
    });
    expect(bpMeta.composes.filter((e) => e.mode === 'required').length).toBe(2);
    expect(bpMeta.composes.filter((e) => e.mode === 'optional').length).toBe(4);
    const bpGraph = res.graphs['engineering-blueprint-pdf'];
    expect(bpGraph.descendants.length).toBe(6);
    expect(bpGraph.requiredClosureTokens).toBeLessThanOrEqual(DEFAULT_COMPOSE_LIMITS.tokenBudget);

    const tdText = skills.find((s) => s.slug === 'technical-drawing-giesecke').text;
    const tdHeadings = extractHeadings(extractFrontmatter(tdText).body);
    for (const sec of ['§1', '§2', '§3', '§4', '§5', '§6', '§7']) {
      expect(matchesSectionAnchor(sec, tdHeadings), sec).toBe(true);
    }
    expect(tdText).toContain('HOW THIS WORKS');
    expect(tdText).toContain('JARGON DECODER');
    const bpText = skills.find((s) => s.slug === 'engineering-blueprint-pdf').text;
    expect(bpText).toContain('ELI10 Plain-English Reader Layer');
    expect(bpText).toContain('HOW THIS WORKS');
    expect(bpText).toContain('JARGON DECODER');
    expect(bpText).not.toMatch(/iterate automatically[^\n]*until visual review hits/i);
    expect(bpText).toMatch(/ask once before the first paid/i);
    expect(bpText).toMatch(/review again until nothing serious is open/i);
    expect(bpText).not.toMatch(/at most \S+ review rounds/i);
    const bmsText = skills.find((s) => s.slug === 'bms-andrea').text;
    expect(bmsText).toContain('max(0,');
    expect(bmsText).toContain('|I| > I_peak');
    expect(bmsText).toContain('stalling a powered monitor');
    expect(bmsText).not.toContain('pulsed normally-closed (NC) series daisy-chain');
    const kicadText = skills.find((s) => s.slug === 'kicad-atopile-pcb').text;
    expect(kicadText).toContain('--subst-models');
    expect(kicadText).toContain('os.replace');
    expect(kicadText).toContain('*-Edge_Cuts.*');

    const pmdRefsDir = path.join(REPO, 'skills', 'precision-machine-design', 'references');
    const pmdRefs = fs.readdirSync(pmdRefsDir).filter((f) => f.endsWith('.md')).sort();
    expect(pmdRefs).toEqual([
      'actuators-sensors-and-metrology.md',
      'bearings-flexures-and-kinematic-mounts.md',
      'error-budgets-and-htm.md',
      'structural-loops-and-materials.md',
    ]);
    for (const refFile of pmdRefs) {
      const refText = fs.readFileSync(path.join(pmdRefsDir, refFile), 'utf8');
      expect(Buffer.byteLength(refText), refFile).toBeLessThanOrEqual(8 * 1024);
      expect(refText.startsWith('---'), refFile + ' must not carry YAML frontmatter').toBe(false);
    }

    const shigleyText = skills.find((s) => s.slug === 'shigley-structural-fea').text;
    const shigleyBody = extractFrontmatter(shigleyText).body;
    expect(Buffer.byteLength(shigleyBody), 'shigley-structural-fea body <= 8 KB').toBeLessThanOrEqual(8 * 1024);
    expect(shigleyText).toContain('2nd-order (10-node quadratic) tetrahedral elements');
    expect(shigleyText).toContain('mesh convergence');
    expect(shigleyText).toContain('wave or Belleville spring washers under conical countersunk FHCS heads');
    expect(shigleyText).toContain('K_t >= 1.6');
    expect(shigleyText).toContain('100%-solid modifier cylinder');
    expect(shigleyText).toContain('0.8 mm');
    expect(shigleyText).toContain('T_op >= HDT - 20 C');
    const incroperaText = skills.find((s) => s.slug === 'incropera-thermal-design').text;
    expect(incroperaText).toContain('40–60%');
    expect(incroperaText).toContain('T_j <= T_j_max - 15 C');
    const dfmeaText = skills.find((s) => s.slug === 'reliability-dfmea').text;
    expect(dfmeaText).toContain('Action Priority');
    expect(dfmeaText).toContain('Norris-Landzberg');
    expect(dfmeaText).toContain('B10');
  });

  test('hardware-supply-chain DigiKey env pair enforces any_of_min: 2 via aggregateReadiness while remaining optional overall', async () => {
    const hscText = fs.readFileSync(path.join(REPO, 'skills', 'hardware-supply-chain', 'SKILL.md'), 'utf8');
    const parsed = parseCredentialRequirements(checkParseFrontmatter(hscText).data.credentials, { skillEnv: [], strict: true });
    expect(parsed.problems).toEqual([]);
    const checkDk = async (env) => {
      const res = await new EnvCredentialProvider({ env }).checkReadiness(parsed.credentials);
      const dkItems = res.items.filter((i) => i.any_of_group === 'digikey');
      return {
        overall: res.readiness,
        pairReadiness: aggregateReadiness(dkItems.map((i) => ({ ...i, optional: false }))),
      };
    };
    expect(await checkDk({})).toEqual({ overall: 'not_required', pairReadiness: 'missing' });
    expect(await checkDk({ DIGIKEY_CLIENT_ID: 'id-only' })).toEqual({ overall: 'not_required', pairReadiness: 'missing' });
    expect(await checkDk({ DIGIKEY_CLIENT_SECRET: 'secret-only' })).toEqual({ overall: 'not_required', pairReadiness: 'missing' });
    expect(await checkDk({ DIGIKEY_CLIENT_ID: 'id', DIGIKEY_CLIENT_SECRET: 'secret' })).toEqual({ overall: 'not_required', pairReadiness: 'ready' });
  });

  test('all 22 skills have single-line YAML descriptions, valid frontmatter, brain_mode: none, accurate mutating flags, zero env leaks, and clean credentials', () => {
    const MUTATING_SLUGS = new Set([
      'blender-cad-render',
      'engineering-blueprint-pdf',
      'kicad-atopile-pcb',
      'parametric-cad-prototype',
    ]);
    for (const { slug, path: rel, text } of loadHardwareSkills()) {
      const descLine = text.split(/\r?\n/).find((l) => l.startsWith('description:'));
      expect(descLine, slug + ' missing description: line').toBeDefined();
      expect(descLine.trim().endsWith('|') || descLine.trim().endsWith('>'), slug + ' description must be single-line').toBe(false);

      const core = extractFrontmatter(text);
      const chk = checkParseFrontmatter(text);
      const lc = loadCheckFrontmatter(text);
      expect(core.error, slug).toBeUndefined();
      expect(chk.error, slug).toBeUndefined();
      expect(lc.problems, slug).toEqual([]);

      const data = chk.data;
      expect(data.name, slug).toBe(slug);
      expect(typeof data.version, slug).toBe('string');
      expect(data.description.includes('\n'), slug + ' description must not contain newlines').toBe(false);
      expect(data.description.length, slug).toBeGreaterThanOrEqual(20);
      expect(data.description.length, slug).toBeLessThanOrEqual(1024);
      expect(Array.isArray(data.triggers) && data.triggers.length >= 4, slug).toBe(true);
      expect(new Set(data.triggers.map((t) => t.toLowerCase())).size, slug).toBe(data.triggers.length);
      expect(data.mutating, slug).toBe(MUTATING_SLUGS.has(slug));
      expect(data.proactive, slug).toBe('on-request');
      expect(data.env, slug + ' prose-only skill must not declare env:').toBeUndefined();

      expect(envReads(rel, text), slug).toEqual([]);
      expect(brainMode(text), slug).toBe('none');

      const verdict = checkSkill(
        { name: slug, dir: '', files: [{ path: 'SKILL.md', kind: 'file', size: Buffer.byteLength(text) }] },
        { bytes: new Map([['SKILL.md', Buffer.from(text)]]), bundled: true },
      );
      expect(verdict.verdict, slug + ': ' + JSON.stringify(verdict.refusals)).toBe('loads');
      expect(verdict.refusals, slug).toEqual([]);
      if (/^check_profile:/m.test(text)) {
        const thirdParty = checkSkill(
          { name: slug, dir: '', files: [{ path: 'SKILL.md', kind: 'file', size: Buffer.byteLength(text) }] },
          { bytes: new Map([['SKILL.md', Buffer.from(text)]]), bundled: false },
        );
        expect(thirdParty.verdict, slug + ' must refuse check_profile when untrusted').toBe('refused');
        expect(thirdParty.refusals.some((r) => r.rule === 'b/frontmatter-refused-key'), slug).toBe(true);
      }

      if (slug === 'hardware-supply-chain') {
        const parsedCreds = parseCredentialRequirements(data.credentials, { skillEnv: [], strict: true });
        expect(parsedCreds.problems, slug).toEqual([]);
        expect(parsedCreds.credentials.map((c) => c.provider)).toEqual([
          'exa',
          'digikey-client-id',
          'digikey-client-secret',
          'mouser',
        ]);
        for (const c of parsedCreds.credentials) {
          expect(c.optional, slug + ':' + c.provider).toBe(true);
          expect(c.mutating, slug + ':' + c.provider).toBe(false);
        }
        const dk = parsedCreds.credentials.filter((c) => c.any_of_group === 'digikey');
        expect(dk).toHaveLength(2);
        expect(dk.every((c) => c.any_of_min === 2)).toBe(true);
      } else {
        expect(data.credentials, slug).toBeUndefined();
      }
    }
  });

  test('zero private path leaks, sensitive-data hits, or content-policy hits across all hardware skill and reference files, and gskills mine lint passes', () => {
    for (const slug of HARDWARE_SLUGS) {
      const skillDir = path.join(REPO, 'skills', slug);
      const refDir = path.join(skillDir, 'references');
      const refFiles = fs.existsSync(refDir)
        ? fs.readdirSync(refDir).filter((f) => f.endsWith('.md')).sort().map((f) => path.join('references', f))
        : [];
      expect(refFiles.length, slug + ' reference cap <= 4').toBeLessThanOrEqual(4);
      for (const fileName of ['SKILL.md', 'routing-eval.jsonl', ...refFiles]) {
        const rel = path.join('skills', slug, fileName);
        const text = fs.readFileSync(path.join(REPO, rel), 'utf8');
        expect(checkBytes(rel, Buffer.from(text)), rel).toEqual([]);
        expect(brainMode(text), rel).toBe('none');
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          expect(scanSensitiveLine(line), rel + ':' + (idx + 1)).toEqual([]);
          expect(lineRules(line), rel + ':' + (idx + 1)).toEqual([]);
          for (const pat of HOST_LOCAL_PATH_PATTERNS) {
            expect(pat.test(line), rel + ':' + (idx + 1) + ' matched ' + pat).toBe(false);
          }
        });
      }

      const lint = spawnSync(path.join(REPO, 'bin', 'gskills'), ['mine', 'lint', skillDir, '--json'], {
        cwd: REPO,
        encoding: 'utf8',
      });
      expect(lint.status, slug + ': ' + (lint.stderr || lint.stdout)).toBe(0);
      const report = JSON.parse(lint.stdout);
      expect(report.ok, slug).toBe(true);
      expect(report.summary.errors, slug).toBe(0);
      expect(report.summary.warnings, slug).toBe(0);
      expect(report.skills[0].findings, slug).toEqual([]);
    }
  }, 30000);

  test('routing-eval.jsonl schema (20 rows x 22 skills = 440 rows) and offline full-catalog discovery check', async () => {
    const allRows = [];
    for (const slug of HARDWARE_SLUGS) {
      const raw = fs.readFileSync(path.join(REPO, 'skills', slug, 'routing-eval.jsonl'), 'utf8');
      expect(raw, slug).not.toContain('//');
      const lines = raw.trim().split(/\r?\n/);
      expect(lines.length, slug).toBe(20);
      const rows = lines.map((l) => JSON.parse(l));

      const seenIntents = new Set();
      let pos = 0;
      let neighbors = 0;
      let nulls = 0;
      for (const r of rows) {
        expect(Object.keys(r).sort(), r.id).toEqual(['expected_skill', 'half', 'id', 'intent', 'source']);
        expect(r.id.startsWith(slug + '-d'), r.id).toBe(true);
        expect(r.source, r.id).toBe('skill-text');
        expect(r.half, r.id).toBe('dev');
        expect(typeof r.intent === 'string' && r.intent.trim().length > 10, r.id).toBe(true);
        const norm = r.intent.trim().toLowerCase();
        expect(seenIntents.has(norm), r.id + ' duplicate intent').toBe(false);
        seenIntents.add(norm);

        if (r.expected_skill === slug) {
          pos++;
        } else if (r.expected_skill === null) {
          nulls++;
        } else {
          neighbors++;
          expect(fs.existsSync(path.join(REPO, 'skills', r.expected_skill, 'SKILL.md')), r.id).toBe(true);
        }
        allRows.push({ slug, row: r });
      }
      expect(pos, slug + ' positives').toBe(10);
      expect(neighbors, slug + ' neighbors').toBe(7);
      expect(nulls, slug + ' nulls').toBe(3);
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-set-resolver-'));
    try {
      const fullDir = path.join(root, 'full');
      fs.mkdirSync(fullDir, { recursive: true });
      const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
      for (const name of Object.keys(modes)) {
        fs.cpSync(path.join(REPO, 'skills', name), path.join(fullDir, name), { recursive: true });
      }

      const stateRoot = path.join(root, 'state');
      fs.mkdirSync(stateRoot, { recursive: true });
      const runtime = {
        hostId: 'gskills',
        hostVersion: '1.0.0',
        rebuildCommandPrefix: ['gskills'],
        allowedRebuildPrefixes: ['gskills'],
        paths: {
          stateRoot,
          configFile: path.join(stateRoot, 'config.json'),
          claudeUserSettings: path.join(root, '.claude', 'settings.json'),
          claudeManagedSettings: [],
          claudeUserSkillsDir: path.join(root, '.claude', 'skills'),
          codexHooksFile: path.join(root, '.codex', 'hooks.json'),
          codexConfigFile: path.join(root, '.codex', 'config.toml'),
          codexManagedHooks: [],
        },
      };

      await buildSkillIndex({ catalog: 'full-hw', harness: 'codex', dirs: [fullDir] }, { runtime });
      expect((await catalogStatus('full-hw', { runtime })).receipt.skill_count).toBe(Object.keys(modes).length);

      const hwSet = new Set(HARDWARE_SLUGS);
      const perSkillPos = new Map(HARDWARE_SLUGS.map((s) => [s, 0]));
      const perSkillUngated = new Map(HARDWARE_SLUGS.map((s) => [s, 0]));
      let posHits = 0;
      let ungatedPosHits = 0;
      let posTop1 = 0;
      let nbHits = 0;
      let nullEmpty = 0;
      let nullHardwareTop1 = 0;
      for (const { slug, row } of allRows) {
        const { output } = await resolveSkills(
          { message: row.intent, harness: 'codex' },
          { runtime, catalogs: ['full-hw'], router: false },
        );
        const ids = (output.suggestions ?? []).map((s) => s.id);
        if (row.expected_skill === slug) {
          if (ids.includes(slug)) {
            posHits++;
            perSkillPos.set(slug, perSkillPos.get(slug) + 1);
          }
          if (ids[0] === slug) posTop1++;
          const { output: ungated } = await resolveSkills(
            { message: row.intent, harness: 'codex', top_gate: 0 },
            { runtime, catalogs: ['full-hw'], router: false },
          );
          if ((ungated.suggestions ?? []).some((s) => s.id === slug)) {
            ungatedPosHits++;
            perSkillUngated.set(slug, perSkillUngated.get(slug) + 1);
          }
        } else if (row.expected_skill !== null) {
          if (ids.includes(row.expected_skill)) nbHits++;
        } else {
          if (ids.length === 0) nullEmpty++;
          if (ids[0] && hwSet.has(ids[0])) nullHardwareTop1++;
        }
      }
      for (const slug of HARDWARE_SLUGS) {
        expect(perSkillUngated.get(slug), slug + ' ungated positive hits').toBeGreaterThanOrEqual(7);
        expect(perSkillPos.get(slug), slug + ' gated positive hits').toBeGreaterThanOrEqual(6);
      }
      expect(ungatedPosHits).toBeGreaterThanOrEqual(200);
      expect(posHits).toBeGreaterThanOrEqual(190);
      expect(posTop1).toBeGreaterThanOrEqual(170);
      expect(nbHits).toBeGreaterThanOrEqual(140);
      expect(nullEmpty).toBeGreaterThanOrEqual(60);
      expect(nullHardwareTop1).toBeLessThanOrEqual(2);

      for (const msg of [
        'make a pdf of my workshop notes',
        'open a pull request for the retry fix',
        'fact check this article before publishing',
      ]) {
        const { output } = await resolveSkills(
          { message: msg, harness: 'codex' },
          { runtime, catalogs: ['full-hw'], router: false },
        );
        expect(hwSet.has(output.suggestions?.[0]?.id), msg).toBe(false);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
