import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSkill } from '../../../lib/load-check.mjs';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { checkMarkdownTables } from '../../../tools/check/rules/gfm-tables.mjs';
import { checkSingleLineYamlDescription } from '../../../tools/eval/trigger-matrix.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'mega-skillify');
const EXPECTED_REFS = [
  'references/schemas-and-templates.md',
  'references/no-regression-and-recovery.md',
  'references/cross-harness-matrix.md',
];

function collectSkillFiles(rootDir, relBase = 'skills/mega-skillify') {
  const files = [];
  const bytes = new Map();
  const walk = (absDir, relDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(absDir, entry.name);
      const rel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) {
        const buf = fs.readFileSync(abs);
        files.push({ path: rel, kind: 'file', size: buf.length });
        bytes.set(rel, buf);
      }
    }
  };
  walk(rootDir, relBase);
  return { files, bytes };
}

describe('mega-skillify optional standalone skill', () => {
  test('passes gskills mine lint, load-check, single-line YAML description, and GFM table checks', () => {
    const lint = spawnSync(path.join(REPO, 'bin', 'gskills'), ['mine', 'lint', SKILL_DIR, '--json'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(lint.status, lint.stderr || lint.stdout).toBe(0);
    const report = JSON.parse(lint.stdout);
    expect(report.ok).toBe(true);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.skills[0].name).toBe('mega-skillify');
    expect(report.skills[0].findings).toEqual([]);

    const { files, bytes } = collectSkillFiles(SKILL_DIR);
    const lookup = (target) => {
      const abs = path.join(REPO, target);
      if (!fs.existsSync(abs)) return null;
      return { type: fs.statSync(abs).isDirectory() ? 'dir' : 'file' };
    };
    const loaded = checkSkill({ name: 'mega-skillify', dir: 'skills/mega-skillify', files }, { bytes, lookup, bundled: true });
    expect(loaded.verdict).toBe('loads');
    expect(loaded.refusals).toEqual([]);
    expect(loaded.may_not_work).toEqual([]);

    const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const fm = extractFrontmatter(skillMd);
    expect(checkSingleLineYamlDescription(fm.raw)).toEqual({ ok: true, style: 'single_line' });
    expect(skillMd).toMatch(/^name:\s*mega-skillify$/m);
    expect(fm.raw).toContain('"mega-skillify"');
    expect(fm.raw).toContain('"mega skillify"');
    expect(skillMd).toMatch(/^version:\s*1\.3\.0$/m);
    expect(skillMd).toMatch(/^mutating:\s*true$/m);
    expect(skillMd).toMatch(/^proactive:\s*on-request$/m);
    expect(fm.raw).not.toMatch(/^(?:scope|authored_by|updated_at|eval|eval_contract):/m);

    for (const ref of EXPECTED_REFS) {
      expect(skillMd).toContain(`[${ref}](${ref})`);
      const refPath = path.join(SKILL_DIR, ref);
      expect(fs.existsSync(refPath), ref).toBe(true);
      expect(checkMarkdownTables(fs.readFileSync(refPath, 'utf8')), ref).toEqual([]);
    }
    expect(checkMarkdownTables(skillMd)).toEqual([]);
  });

  test('is registered in writing optional set (never default) with brain_mode none and portable placeholders', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    expect(sets.writing.skills).toContain('mega-skillify');
    expect(sets.default.skills).not.toContain('mega-skillify');
    expect(sets.default.skills).toHaveLength(55);

    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(modes['mega-skillify']).toEqual({ brain_mode: 'none' });
    expect(Object.keys(modes)).toHaveLength(175);
    expect(Object.values(modes).filter((m) => m.brain_mode !== 'required')).toHaveLength(130);

    const catalogMd = fs.readFileSync(path.join(REPO, 'docs', 'catalog.md'), 'utf8');
    expect(catalogMd).toContain('[mega-skillify](../skills/mega-skillify/SKILL.md)');
    expect(catalogMd).toMatch(/\[mega-skillify\][^\n]*\|\s*writing\s*\|/);

    const allMarkdown = [
      fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8'),
      ...EXPECTED_REFS.map((r) => fs.readFileSync(path.join(SKILL_DIR, r), 'utf8')),
    ].join('\n');
    expect(allMarkdown).toContain('$BRAIN_DIR');
    expect(allMarkdown).toContain('$SKILLS_DIR');
    expect(allMarkdown).toContain('$TMPDIR');
    expect(allMarkdown).not.toMatch(/\/data\/(?:brain|stronghold|\.openclaw|tmp)/i);
    expect(allMarkdown).not.toMatch(/\bgbrain\s+[a-z][\w-]*/);
  });

  test('standalone (130) and full-catalog (175) discovery over routing-eval.jsonl hits all positives without neighbor hijack or null triggers, and keeps ordinary skillify distinct', async () => {
    const { buildSkillIndex, catalogStatus, resolveSkills } = await import(path.join(REPO, 'lib', 'core', 'resolver.js'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mega-skillify-test-'));
    try {
      const standaloneDir = path.join(root, 'standalone');
      const fullDir = path.join(root, 'full');
      const withSkillifyDir = path.join(root, 'with-skillify');
      fs.mkdirSync(standaloneDir, { recursive: true });
      fs.mkdirSync(fullDir, { recursive: true });
      fs.mkdirSync(withSkillifyDir, { recursive: true });

      const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
      for (const name of Object.keys(modes)) {
        fs.cpSync(path.join(REPO, 'skills', name), path.join(fullDir, name), { recursive: true });
        fs.cpSync(path.join(REPO, 'skills', name), path.join(withSkillifyDir, name), { recursive: true });
        if (modes[name].brain_mode !== 'required') {
          fs.cpSync(path.join(REPO, 'skills', name), path.join(standaloneDir, name), { recursive: true });
        }
      }

      // Synthetic ordinary skillify sibling to verify mega-skillify never steals ordinary skillify requests.
      const synthSkillify = path.join(withSkillifyDir, 'skillify');
      fs.mkdirSync(synthSkillify, { recursive: true });
      fs.writeFileSync(
        path.join(synthSkillify, 'SKILL.md'),
        [
          '---',
          'name: skillify',
          'version: 1.0.0',
          'description: "Turn a single raw feature, scrape, or edited skill into a tested, regression-proof skill."',
          'triggers:',
          '  - "skillify"',
          '  - "skillify this"',
          '  - "codify this scrape"',
          '  - "run skillify on a skill"',
          'mutating: true',
          '---',
          '',
          '# Skillify',
          '',
          'Package a single feature or recent scrape into a tested skill without regressions.',
          '',
        ].join('\n'),
      );

      const stateRoot = path.join(root, 'state');
      fs.mkdirSync(stateRoot, { recursive: true });
      const runtime = {
        hostId: 'gskills',
        hostVersion: '1.2.0',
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

      await buildSkillIndex({ catalog: 'standalone-test', harness: 'codex', dirs: [standaloneDir] }, { runtime });
      await buildSkillIndex({ catalog: 'full-test', harness: 'codex', dirs: [fullDir] }, { runtime });
      await buildSkillIndex({ catalog: 'with-skillify-test', harness: 'codex', dirs: [withSkillifyDir] }, { runtime });
      expect((await catalogStatus('standalone-test', { runtime })).receipt.skill_count).toBe(130);
      expect((await catalogStatus('full-test', { runtime })).receipt.skill_count).toBe(175);

      const rows = fs
        .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.trim().startsWith('//'))
        .map((line) => JSON.parse(line));

      const positives = rows.filter((r) => r.expected_skill === 'mega-skillify');
      const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'mega-skillify');
      const nulls = rows.filter((r) => r.expected_skill === null);
      expect(positives.length).toBeGreaterThanOrEqual(8);
      expect(neighbors.length).toBeGreaterThanOrEqual(8);
      expect(nulls.length).toBeGreaterThanOrEqual(4);

      for (const catalog of ['standalone-test', 'full-test']) {
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions || []).map((s) => s.id);
          expect(ids[0], `${catalog} positive ${row.id}`).toBe('mega-skillify');
        }

        for (const row of neighbors) {
          if (catalog === 'standalone-test' && modes[row.expected_skill]?.brain_mode === 'required') continue;
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions || []).map((s) => s.id);
          expect(ids[0], `${catalog} neighbor ${row.id} (${row.expected_skill})`).toBe(row.expected_skill);
        }

        for (const row of nulls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect(output.suggestions || [], `${catalog} null ${row.id}`).toEqual([]);
        }
      }

      // Ordinary skillify requests stay on skillify, while mega-skillify requests route to mega-skillify.
      for (const msg of [
        'Skillify this recent browser scrape into a permanent skill',
        'Run skillify on a skill to check completeness and prevent regressions',
        'Codify this scrape and save this scrape as a skill',
      ]) {
        const { output } = await resolveSkills(
          { message: msg, harness: 'codex' },
          { runtime, catalogs: ['with-skillify-test'], router: false },
        );
        expect((output.suggestions || [])[0]?.id, msg).toBe('skillify');
      }
      const megaRes = await resolveSkills(
        { message: 'Mega skillify policy white papers with a K-Law playbook and 6x research loop', harness: 'codex' },
        { runtime, catalogs: ['with-skillify-test'], router: false },
      );
      expect((megaRes.output.suggestions || [])[0]?.id).toBe('mega-skillify');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('locked skill eval dimensions pass cross-modal-eval parseDimensions and --plan, and credentials/recovery contracts stay accurate', async () => {
    const { parseDimensions } = await import(path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'));
    const skillMdPath = path.join(SKILL_DIR, 'SKILL.md');
    const skillText = fs.readFileSync(skillMdPath, 'utf8');
    const schemasText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'schemas-and-templates.md'), 'utf8');
    const recoveryText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'no-regression-and-recovery.md'), 'utf8');

    const expectedKeys = ['CLARITY', 'OPERATIONAL_PRECISION', 'EDGE_CASE_RESILIENCE', 'ANTI_PATTERNS', 'ACTIONABILITY'];
    const expectedPipe = expectedKeys.join('|');
    expect(skillText, 'SKILL.md must use pipe-separated --dimensions').toContain(expectedPipe);
    const schemasDimMatch = schemasText.match(/--dimensions\s+"([^"]+)"/);
    expect(schemasDimMatch, 'schemas-and-templates.md must specify quoted --dimensions').not.toBeNull();
    expect(parseDimensions(expectedPipe).map((d) => d.key)).toEqual(expectedKeys);
    expect(parseDimensions(schemasDimMatch[1]).map((d) => d.key)).toEqual(expectedKeys);

    // All 4 fallback genre presets also parse cleanly into 5 distinct dimensions
    const presetLines = [...schemasText.matchAll(/^- \*\*[^*]+:\*\* `([A-Z0-9_|]+)`$/gm)];
    expect(presetLines.length).toBe(4);
    for (const m of presetLines) {
      expect(parseDimensions(m[1]).length).toBe(5);
    }

    // Offline dry-run --plan against the real cross-modal-eval script (zero network calls)
    const planRun = spawnSync(
      process.execPath,
      [
        path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'),
        '--plan',
        '--task',
        'Verify locked dimensions against mega-skillify SKILL.md',
        '--output',
        skillMdPath,
        '--dimensions',
        schemasDimMatch[1],
      ],
      { cwd: REPO, encoding: 'utf8', env: { PATH: process.env.PATH || '' } },
    );
    expect(planRun.stderr).toBe('');
    const planJson = JSON.parse(planRun.stdout);
    expect(planJson.dimensions.map((d) => d.key)).toEqual(expectedKeys);
    expect(planJson.judges.length).toBeGreaterThanOrEqual(2);
    expect(planJson.plan_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(planJson.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);

    // Prove framed runner artifact_sha256 matches eval.mjs framing and differs from plain file sha256
    const { createHash } = await import('node:crypto');
    const plainSha = createHash('sha256').update(skillText).digest('hex');
    const framedSha = createHash('sha256')
      .update(`### File: ${skillMdPath}\n\n${skillText}`)
      .digest('hex');
    expect(planJson.artifact_sha256).toBe(framedSha);
    expect(planJson.artifact_sha256).not.toBe(plainSha);

    // Raw-to-canonical normalization, distinct plain/framed hashes, >=2-lab fresh retries, and per-packet A+B handling
    expect(schemasText).toContain('c<N>.raw.json');
    expect(schemasText).toContain('runner_artifact_sha256');
    expect(schemasText).toContain('c{N}.retry1.raw.json');
    expect(schemasText).toContain('c{N}.a.raw.json');

    // Crash-resume treats only APPLIED/APPLIED_P0_OVERRIDE/KEPT_PREVIOUS as terminal, replays non-terminal raw attempts first, and preserves unexpected edits
    expect(recoveryText).toContain('INCOMPLETE` is non-terminal');
    const replayIdx = recoveryText.indexOf('Load state & replay ledger first');
    const reconcileIdx = recoveryText.indexOf('Reconcile non-terminal cycles with raw receipts');
    const verifyIdx = recoveryText.indexOf('Verify live files & preserve unexpected edits');
    expect(replayIdx).toBeGreaterThan(-1);
    expect(reconcileIdx).toBeGreaterThan(replayIdx);
    expect(verifyIdx).toBeGreaterThan(reconcileIdx);
    expect(recoveryText).toContain('backups/pre-resume-');

    // docs/credentials.md standalone breakdown stays synced with brain-modes.json
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    const noneCount = Object.values(modes).filter((m) => m.brain_mode === 'none').length;
    const optCount = Object.values(modes).filter((m) => m.brain_mode === 'optional').length;
    const reqCount = Object.values(modes).filter((m) => m.brain_mode === 'required').length;
    const credDoc = fs.readFileSync(path.join(REPO, 'docs', 'credentials.md'), 'utf8');
    expect(credDoc).toContain('`"none"` (' + noneCount + ' skills)');
    expect(credDoc).toContain('`"optional"` (' + optCount + ' skills)');
    expect(credDoc).toContain('`"required"` (' + reqCount + ' skills)');
  });
});
