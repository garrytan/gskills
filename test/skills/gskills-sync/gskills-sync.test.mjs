import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'gskills-sync');
const UPSTREAM_SKILL_MD = path.join(REPO, 'skills', 'upstream-skill-sync', 'SKILL.md');

// Pinned SHA-256 hashes of skills/upstream-skill-sync/SKILL.md pre-edit frontmatter
// and first 4,096 bytes of body (GBrain BM25F BODY_CAP_BYTES invariant).
const UPSTREAM_FM_SHA256 = '268be9e6e2fc1585e04214578237bd160e5101e320db55137a3a22fd7416e765';
const UPSTREAM_BODY_4096_SHA256 = '7ace8c4dafec8db246b2da6e9a6e88b73dc8ab35a1a7e86677f97f768e4e1af5';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

describe('gskills-sync skill', () => {
  test('passes gskills mine lint cleanly and is declared standalone in self-host (not default)', () => {
    for (const [slug, dir] of [
      ['gskills-sync', SKILL_DIR],
      ['upstream-skill-sync', path.join(REPO, 'skills', 'upstream-skill-sync')],
    ]) {
      const lint = spawnSync(path.join(REPO, 'bin', 'gskills'), ['mine', 'lint', dir, '--json'], {
        cwd: REPO,
        encoding: 'utf8',
      });
      expect(lint.status, slug + ': ' + (lint.stderr || lint.stdout)).toBe(0);
      const report = JSON.parse(lint.stdout);
      expect(report.ok, slug).toBe(true);
      expect(report.summary.errors, slug).toBe(0);
      expect(report.summary.warnings, slug).toBe(1);
      expect(report.skills[0].name).toBe(slug);
      expect(report.skills[0].findings.map((f) => f.code), slug).toEqual([
        'GSKILLS_CHECK_PROVENANCE_DESCRIPTION_MULTILINE',
      ]);
    }

    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    expect(sets['self-host'].skills).toContain('gskills-sync');
    expect(sets.default.skills).not.toContain('gskills-sync');
    expect(sets.default.skills.length).toBeGreaterThanOrEqual(55);

    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(modes['gskills-sync']).toEqual({ brain_mode: 'none' });
    expect(Object.keys(modes).length).toBeGreaterThanOrEqual(174);
    const standalone = Object.values(modes).filter((m) => m.brain_mode !== 'required');
    expect(standalone.length).toBeGreaterThanOrEqual(129);

    const catalogMd = fs.readFileSync(path.join(REPO, 'docs', 'catalog.md'), 'utf8');
    expect(catalogMd).toContain('[gskills-sync](../skills/gskills-sync/SKILL.md)');
    expect(catalogMd).toMatch(/\[gskills-sync\][^\n]*\|\s*self-host\s*\|/);
  });

  test('covers required sync commands, safe dispatch escalation, and Step 2 CLI-absent fallbacks', () => {
    const md = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    expect(md).toMatch(/^proactive:\s*on-request$/m);
    expect(md).toMatch(/^mutating:\s*true$/m);
    expect(md).not.toMatch(/^env:/m);

    // Core CLI commands and safe escalation
    for (const token of [
      'gskills sync',
      'gskills sync --check',
      'gskills sync status',
      'gskills sync --context',
      'gskills sync submit',
      'gskills sync apply',
      'gskills sync --verify',
      'gskills sync schedule',
      'gskills origin show',
      'gskills origin set',
      'gskills origin reset',
      'gskills doctor',
      'gskills rollback',
      'gskills sync --dispatch',
      'GSKILLS_SYNC_CHILD=1',
      'local_only_redacted',
    ]) {
      expect(md, token).toContain(token);
    }

    // Step 2: honest npx skills fallback, git -C safety, credential hygiene, and Bun bootstrap check
    expect(md).toContain('npx skills check');
    expect(md).toContain('npx skills update');
    expect(md).toMatch(/overwrites[\s\S]*3-way merge[\s\S]*safety-diff/i);
    expect(md).toContain('git -C "$dir" status --porcelain');
    expect(md).toContain('git -C "$dir" merge --ff-only --no-overwrite-ignore \'@{u}\'');
    expect(md).not.toMatch(/^git -C "\$dir" remote get-url origin$/m);
    expect(md).toMatch(/Never run bare `git pull` in the caller's working directory/i);
    expect(md).toContain('command -v bun');

    // Pass 1 cross-family hardening assertions
    expect(md).toContain('bun --no-env-file --config=/dev/null');
    expect(md).toContain('sync --help');
    expect(md).toContain('gskills sync --check; check_rc=$?');
    expect(md).toContain('gskills sync apply <sync_id> --skill <name>');
    expect(md).toContain('gskills sync config --mode deterministic');
    expect(md).toContain('gskills sync schedule install --backend openclaw');
    expect(md).toContain('gskills rollback --dry-run');
    expect(md).toContain('commit_pinned: false');
    expect(md).toContain('dispatch_cmd');
    expect(md).toContain('command -v bwrap');
    expect(md).toContain('command -v sandbox-exec');
    expect(md).toContain('/bin/sh -c');
    expect(md).toMatch(/unsandboxed/i);

    // Pass 2 cross-family hardening assertions (Astra + Opus)
    expect(md).toContain('Gate mutations on user intent before choosing a path');
    expect(md).toContain('pin_state');
    expect(md).toContain('has_dispatch_cmd:Boolean(c.dispatch_cmd)');
    expect(md).toContain('--no-schedule');
    expect(md).toContain('GSKILLS_ROLLBACK_BLOCKED');
    expect(md).not.toContain('gskills rollback [--force]');
    expect(md).toContain('GSKILLS_SYNC_MAX_BUDGET_USD');
    expect(md).toContain("git -C \"$dir\" fetch --quiet && git -C \"$dir\" merge --ff-only --no-overwrite-ignore '@{u}'");
    expect(md).toContain('No immutable sync evidence found');
    expect(md).toContain('skipped_backoff');
    expect(md).toContain('EXIT_ERROR');
  });

  test('upstream-skill-sync keeps frontmatter and first 4,096 body bytes byte-identical while appending cross-link', () => {
    const raw = fs.readFileSync(UPSTREAM_SKILL_MD);
    const str = raw.toString('utf8');
    const fmMatch = str.match(/^---\n[\s\S]*?\n---\n/);
    expect(fmMatch).not.toBeNull();
    const fmBytes = Buffer.byteLength(fmMatch[0], 'utf8');
    const body = raw.subarray(fmBytes);
    expect(body.length).toBeGreaterThan(4096);
    expect(sha256(raw.subarray(0, fmBytes))).toBe(UPSTREAM_FM_SHA256);
    expect(sha256(body.subarray(0, 4096))).toBe(UPSTREAM_BODY_4096_SHA256);

    const tail = body.subarray(4096).toString('utf8');
    expect(tail).toContain('gskills sync');
    expect(tail).toContain('lib/install/merge-core.mjs');
    expect(tail).not.toContain('../gskills-sync');
  });

  test('standalone and full-catalog discovery over routing-eval.jsonl hits positives and preserves upstream-skill-sync disambiguation', async () => {
    const { buildSkillIndex, catalogStatus, resolveSkills } = await import(path.join(REPO, 'lib', 'core', 'resolver.js'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-sync-test-'));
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

      const loadEval = (filePath) =>
        fs
          .readFileSync(filePath, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line.trim() && !line.trim().startsWith('//'))
          .map((line) => JSON.parse(line));

      const rows = loadEval(path.join(SKILL_DIR, 'routing-eval.jsonl'));
      const positives = rows.filter((r) => r.expected_skill === 'gskills-sync');
      const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'gskills-sync');
      const nulls = rows.filter((r) => r.expected_skill === null);
      expect(positives.length).toBeGreaterThanOrEqual(8);
      expect(neighbors.length).toBeGreaterThanOrEqual(5);
      expect(nulls.length).toBeGreaterThanOrEqual(2);

      const upstreamRows = loadEval(path.join(REPO, 'skills', 'upstream-skill-sync', 'routing-eval.jsonl'));
      const upstreamPositives = upstreamRows.filter((r) => r.expected_skill === 'upstream-skill-sync');

      for (const catalog of ['standalone-test', 'full-test']) {
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids, catalog + ': ' + row.intent).toContain('gskills-sync');
        }
        for (const row of neighbors) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect(output.suggestions?.[0]?.id, catalog + ': ' + row.intent).toBe(row.expected_skill);
        }
        for (const row of upstreamPositives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect(output.suggestions?.[0]?.id, catalog + ' upstream-skill-sync: ' + row.intent).toBe('upstream-skill-sync');
        }
        for (const row of nulls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: 'codex' },
            { runtime, catalogs: [catalog], router: false },
          );
          expect(output.suggestions ?? [], catalog + ': ' + row.intent).toEqual([]);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
