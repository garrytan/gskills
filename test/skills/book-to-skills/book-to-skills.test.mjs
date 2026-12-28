import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateComposeDirs } from '../../../lib/compose-check.mjs';
import { buildSkillIndex, catalogStatus, resolveSkills } from '../../../lib/core/resolver.js';
import { validateResearchDoc } from '../../../tools/research/schema.mjs';
import { validateSpec } from '../../../skills/automate-workflow/scripts/automate.mjs';

setDefaultTimeout(30_000);

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'book-to-skills');
const SCRIPTS_DIR = path.join(SKILL_DIR, 'scripts');

describe('skills/book-to-skills — packaging, compose closure, research, demo, shims, and routing', () => {
  test('passes gskills mine lint, default-set optional compose closure, RESEARCH.md schema, and reference specs', async () => {
    const lint = spawnSync(path.join(REPO, 'bin', 'gskills'), ['mine', 'lint', SKILL_DIR, '--json'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(lint.status, lint.stderr || lint.stdout).toBe(0);
    const report = JSON.parse(lint.stdout);
    expect(report.ok).toBe(true);
    expect(report.summary.errors).toBe(0);

    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(sets.default.skills).toContain('book-to-skills');
    expect(modes['book-to-skills']?.brain_mode).toBe('optional');
    expect(modes['content-atom-extractor']?.brain_mode).toBe('optional');
    expect(modes['atom-keep-delete']?.brain_mode).toBe('optional');

    const composeRes = validateComposeDirs([SKILL_DIR, path.join(REPO, 'skills', 'skill-author')], {
      rootDir: REPO,
      sets,
      brainModes: modes,
      aliasMode: 'error',
    });
    expect(composeRes.ok, JSON.stringify(composeRes.findings)).toBe(true);
    expect(composeRes.errors).toEqual([]);

    // RESEARCH.md passes clean-room schema validation
    const researchText = fs.readFileSync(path.join(SKILL_DIR, 'RESEARCH.md'), 'utf8');
    const rCheck = validateResearchDoc(researchText, { expectedSkill: 'book-to-skills' });
    expect(rCheck.ok, JSON.stringify(rCheck.errors)).toBe(true);

    // Required docs and reference files exist and parse cleanly
    expect(fs.existsSync(path.join(SKILL_DIR, 'ERRORS.md'))).toBe(true);
    expect(fs.existsSync(path.join(SKILL_DIR, 'references', 'atom-schema.md'))).toBe(true);
    expect(fs.existsSync(path.join(SKILL_DIR, 'references', 'sample-handbook.md'))).toBe(true);
    const cronSpec = JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'references', 'book-cron-spec.json'), 'utf8'));
    const cronVal = await validateSpec(cronSpec);
    expect(cronVal.ok, JSON.stringify(cronVal.errors)).toBe(true);
    expect(cronSpec.trigger.precheck_script).toBe('scripts/book-precheck.mjs');
    expect(cronSpec.trigger.on_observation_error).toBe('alert');
    expect(cronSpec.trigger.concurrency).toBe('single_flight');

    // SKILL.md frontmatter uses single-line YAML description
    const skillText = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(skillText).toMatch(/^description:\s+\S.+$/m);
    expect(skillText).toContain('gskills mine add');
    expect(skillText).toContain('--local-only');
  });

  test('zero-cost --demo walkthrough and all thin script shims run cleanly offline', () => {
    const demo = spawnSync(process.execPath, [path.join(SCRIPTS_DIR, 'book-queue.mjs'), '--demo', '--json'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(demo.status, demo.stderr || demo.stdout).toBe(0);
    const out = JSON.parse(demo.stdout.trim());
    expect(out.demo).toBe(true);
    expect(out.cost_usd).toBe(0);
    expect(out.atoms_verified).toBe(3);
    expect(out.library_entries).toBe(1);
    expect(out.query_matches).toBeGreaterThanOrEqual(1);
    expect(out.trace_verified).toBe(true);
    expect(out.stage4_status).toBe('gated_opt_in');

    // Verify all 6 shims execute cleanly both directly and through a symlinked skill install directory (Astra #6)
    const symlinkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'book-to-skills-sym-'));
    try {
      const linkedSkill = path.join(symlinkRoot, 'book-to-skills');
      fs.symlinkSync(SKILL_DIR, linkedSkill);
      for (const script of [
        'book-queue.mjs',
        'book-ingest.mjs',
        'book-verify.mjs',
        'book-distill.mjs',
        'book-distill-check.mjs',
        'book-precheck.mjs',
      ]) {
        const h = spawnSync(process.execPath, [path.join(linkedSkill, 'scripts', script), '--help'], {
          cwd: symlinkRoot,
          encoding: 'utf8',
        });
        expect(h.status, script + ': ' + h.stderr).toBe(0);
        expect((h.stdout + h.stderr).trim().length, script + ' must execute through symlink and emit output').toBeGreaterThan(0);
      }

      // Astra #10: --atoms <verified.json> --check-qualification --json runs through the shim
      const atomsFile = path.join(symlinkRoot, 'verified.json');
      fs.writeFileSync(atomsFile, JSON.stringify({ atoms: [{ slug: 'a1', technical_kind: 'principle', book_quote_verified: true }] }));
      const qualRun = spawnSync(
        process.execPath,
        [path.join(linkedSkill, 'scripts', 'book-distill.mjs'), '--atoms', atomsFile, '--check-qualification', '--json'],
        { cwd: symlinkRoot, encoding: 'utf8' },
      );
      expect(qualRun.status, qualRun.stderr).toBe(0);
      const qualDoc = JSON.parse(qualRun.stdout.trim());
      expect(qualDoc.qualified).toBe(false);
      expect(qualDoc.actionable_count).toBe(1);
    } finally {
      fs.rmSync(symlinkRoot, { recursive: true, force: true });
    }
  });

  test('companion upgrades keep frontmatter + first 4,096 UTF-8 bytes of body strictly intact (BM25F prefix invariance)', () => {
    const splits = [
      {
        file: 'skills/content-atom-extractor/SKILL.md',
        marker: '## Standalone local-atom mode (no GBrain required)',
      },
      {
        file: 'skills/atom-keep-delete/SKILL.md',
        marker: '## Standalone local-atom mode & downstream skill provenance check',
      },
      {
        file: 'skills/skill-author/SKILL.md',
        marker: '## Deep-Dive Provenance Trigger',
      },
    ];
    for (const { file, marker } of splits) {
      const text = fs.readFileSync(path.join(REPO, file), 'utf8');
      const fmMatch = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
      expect(fmMatch, file + ' frontmatter').toBeTruthy();
      const body = text.slice(fmMatch[0].length);
      const markerIdx = body.indexOf(marker);
      expect(markerIdx, file + ' marker missing').toBeGreaterThan(0);
      const prefixBytes = Buffer.byteLength(body.slice(0, markerIdx), 'utf8');
      expect(prefixBytes, file + ' new section must begin strictly past byte 4,096 of body').toBeGreaterThan(4096);

      // Verify exact byte-for-byte identity against origin/main when git object is available
      const baseCheck = spawnSync('git', ['show', 'origin/main:' + file], { cwd: REPO, encoding: 'utf8' });
      if (baseCheck.status === 0 && baseCheck.stdout) {
        const baseFm = baseCheck.stdout.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
        const withoutDescription = (fm) => fm.replace(/^description:.*\r?\n(?:[ \t]+.*\r?\n)*/m, '');
        expect(withoutDescription(fmMatch[0])).toBe(withoutDescription(baseFm[0]));
        const baseBody = baseCheck.stdout.slice(baseFm[0].length);
        const curPrefix4k = Buffer.from(body, 'utf8').subarray(0, 4096);
        const basePrefix4k = Buffer.from(baseBody, 'utf8').subarray(0, 4096);
        expect(curPrefix4k.equals(basePrefix4k), file + ' first 4,096 body bytes drifted from origin/main').toBe(true);
      }
    }
  });

  test('standalone (89) and full-catalog (134) routing discovery hits positives with zero book-mirror hijack and zero null triggers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'book-to-skills-route-'));
    try {
      const standaloneDir = path.join(root, 'standalone');
      const fullDir = path.join(root, 'full');
      fs.mkdirSync(standaloneDir, { recursive: true });
      fs.mkdirSync(fullDir, { recursive: true });

      const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
      for (const name of Object.keys(modes)) {
        fs.cpSync(path.join(REPO, 'skills', name), path.join(fullDir, name), { recursive: true });
        if (modes[name].brain_mode !== 'required') {
          fs.cpSync(path.join(REPO, 'skills', name), path.join(standaloneDir, name), { recursive: true });
        }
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

      await buildSkillIndex({ catalog: 'standalone-test', harness: 'codex', dirs: [standaloneDir] }, { runtime });
      await buildSkillIndex({ catalog: 'full-test', harness: 'codex', dirs: [fullDir] }, { runtime });
      const expectedStandalone = Object.values(modes).filter((m) => m.brain_mode !== 'required').length;
      const expectedFull = Object.keys(modes).length;
      expect((await catalogStatus('standalone-test', { runtime })).receipt.skill_count).toBe(expectedStandalone);
      expect((await catalogStatus('full-test', { runtime })).receipt.skill_count).toBe(expectedFull);

      const rows = fs
        .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() && !line.trim().startsWith('//'))
        .map((line) => JSON.parse(line));

      const positives = rows.filter((r) => r.expected_skill === 'book-to-skills');
      const mirrorRows = rows.filter((r) => r.expected_skill === 'book-mirror' || r.expected_skill === 'book-mirror-synthesis');
      const otherNeighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'book-to-skills' && r.expected_skill !== 'book-mirror' && r.expected_skill !== 'book-mirror-synthesis');
      const nulls = rows.filter((r) => r.expected_skill === null);

      expect(positives.length).toBeGreaterThanOrEqual(8);
      expect(mirrorRows.length).toBeGreaterThanOrEqual(3);
      expect(otherNeighbors.length).toBeGreaterThanOrEqual(4);
      expect(nulls.length).toBeGreaterThanOrEqual(2);

      for (const catalog of ['standalone-test', 'full-test']) {
        let hits = 0;
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          if (ids.includes('book-to-skills')) hits++;
          if (ids.length > 0) {
            expect(ids[0], catalog + ' positive hijacked by book-mirror: ' + row.intent).not.toBe('book-mirror');
          }
        }
        expect(hits / positives.length, catalog + ' positive recall').toBeGreaterThanOrEqual(0.875);

        // Full catalog: book-mirror intents MUST rank book-mirror/book-mirror-synthesis #1 (zero hijack by book-to-skills)
        if (catalog === 'full-test') {
          for (const row of mirrorRows) {
            const { output } = await resolveSkills(
              { message: row.intent, harness: 'codex' },
              { runtime, catalogs: [catalog], router: false },
            );
            const ids = (output.suggestions ?? []).map((s) => s.id);
            expect(ids[0], 'book-mirror disambiguation failed: ' + row.intent).toBe(row.expected_skill);
          }
        }

        for (const row of otherNeighbors) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          if (ids.length > 0) {
            expect(ids[0], catalog + ' neighbor hijacked by book-to-skills: ' + row.intent).not.toBe('book-to-skills');
          }
        }

        for (const row of nulls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids, catalog + ' null decoy false trigger: ' + row.intent).not.toContain('book-to-skills');
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
