import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'asi-open-source');

describe('asi-open-source skill', () => {
  test('passes gskills mine lint cleanly and is declared standalone in the coding set', () => {
    const lint = spawnSync(path.join(REPO, 'bin', 'gskills'), ['mine', 'lint', SKILL_DIR, '--json'], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(lint.status, lint.stderr || lint.stdout).toBe(0);
    const report = JSON.parse(lint.stdout);
    expect(report.ok).toBe(true);
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(1);
    expect(report.skills[0].name).toBe('asi-open-source');
    expect(report.skills[0].findings.map((f) => f.code)).toEqual(['GSKILLS_CHECK_PROVENANCE_DESCRIPTION_MULTILINE']);

    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    expect(sets.coding.skills).toContain('asi-open-source');
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(modes['asi-open-source']).toEqual({ brain_mode: 'none' });
  });

  test('standalone (89) and full-catalog (134) discovery over routing-eval.jsonl hits all positives without neighbor hijack or routine-PR false triggers', async () => {
    const { buildSkillIndex, catalogStatus, resolveSkills } = await import(path.join(REPO, 'lib', 'core', 'resolver.js'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'asi-oss-test-'));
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

      const positives = rows.filter((r) => r.expected_skill === 'asi-open-source');
      const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'asi-open-source');
      const nulls = rows.filter((r) => r.expected_skill === null);
      expect(positives.length).toBeGreaterThanOrEqual(8);
      expect(neighbors.length).toBeGreaterThanOrEqual(6);
      expect(nulls.length).toBeGreaterThanOrEqual(2);

      for (const catalog of ['standalone-test', 'full-test']) {
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids, catalog + ': ' + row.intent).toContain('asi-open-source');
        }
        for (const row of neighbors) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect(output.suggestions?.[0]?.id, catalog + ': ' + row.intent).toBe(row.expected_skill);
        }
        for (const row of nulls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          if (catalog === 'standalone-test') {
            expect(output.suggestions ?? [], catalog + ': ' + row.intent).toEqual([]);
          } else {
            const ids = (output.suggestions ?? []).map((s) => s.id);
            expect(ids, catalog + ' null decoy false trigger: ' + row.intent).not.toContain('asi-open-source');
          }
        }
        // Routine PR work should not be hijacked to rank #1 by asi-open-source.
        for (const msg of ['open a pull request for the retry fix', 'make a PR for this bug fix']) {
          const { output } = await resolveSkills(
            { message: msg, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect(output.suggestions?.[0]?.id, catalog + ': ' + msg).not.toBe('asi-open-source');
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
