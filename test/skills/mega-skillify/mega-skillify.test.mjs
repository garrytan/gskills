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
    expect(recoveryText).toContain('`AUDIT_REJECTED` and `INCOMPLETE` are non-terminal');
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

  test('enforces C0/revert/REDACTED/Route-B/Phase-3 recovery invariants, framed leak-gate & CLEAR pre-audit & P0-tie contracts, multi-file --work framing, and parsed 23-case routing fixture count', async () => {
    const { createHash } = await import('node:crypto');
    const skillMdPath = path.join(SKILL_DIR, 'SKILL.md');
    const skillBuf = fs.readFileSync(skillMdPath);
    const skillText = skillBuf.toString('utf8');
    const schemasText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'schemas-and-templates.md'), 'utf8');
    const recoveryText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'no-regression-and-recovery.md'), 'utf8');

    // 1. Prefix invariance ([0, 4096) BM25F window + [0, 4125) lines 1-65) and <24 KB hygiene
    expect(skillBuf.length).toBeLessThan(24000);
    expect(createHash('sha256').update(skillBuf.subarray(0, 4096)).digest('hex')).toBe(
      '09f38a5be7a332ee2e428fb9d277cd730acb26bb7cd6df6d86bb733254ba75ac',
    );
    expect(createHash('sha256').update(skillBuf.subarray(0, 4125)).digest('hex')).toBe(
      '1c54f8a530fdce52023b92927b97132a6639c0e03befed497c9acb6472371fb6',
    );

    // 2. Exact parsed routing case count (23 JSON cases + 1 leading // comment = 24 non-empty lines; matches trigger-matrix.mjs and Amendment 166)
    const routingNonEmpty = fs
      .readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const commentLines = routingNonEmpty.filter((l) => l.startsWith('//'));
    const parsedCases = routingNonEmpty.filter((l) => !l.startsWith('//')).map((l) => JSON.parse(l));
    expect(routingNonEmpty).toHaveLength(24);
    expect(commentLines).toHaveLength(1);
    expect(parsedCases).toHaveLength(23);

    // 3. C0 vs C1..C3 quorum and Step 2 skip-restore before C0 is terminal
    const quorumSec = recoveryText.slice(
      recoveryText.indexOf('## 2. Judge-Panel Quorum'),
      recoveryText.indexOf('## 3. 4-Step Crash-Resume'),
    );
    expect(quorumSec).toContain('`C0`: require `>= 3` valid judges alone');
    expect(quorumSec).toContain('`C1..C3`: require `>= 3` valid judges AND `>= 3` shared judges in `C0 ∩ best ∩ N`');
    expect(quorumSec).toContain('count only judges valid on both packets');

    const resumeSec = recoveryText.slice(
      recoveryText.indexOf('## 3. 4-Step Crash-Resume'),
      recoveryText.indexOf('## 4. Failure Modes'),
    );
    expect(resumeSec).toContain('Work in order, `C0` first');
    expect(resumeSec).toContain('Until `C0` is terminal, resume baseline work or halt at cap; skip Step 3 and never restore a nonexistent best.');

    // 4. Normal revert protects concurrent edits before restoring verified canonical(best)
    const lawSec = recoveryText.slice(
      recoveryText.indexOf('## 1. Deterministic No-Regression Law'),
      recoveryText.indexOf('## 2. Judge-Panel Quorum'),
    );
    const liveHashIdx = lawSec.indexOf('sha256(live)');
    const backupIdx = lawSec.indexOf('backups/pre-revert-');
    const restoreIdx = lawSec.indexOf('Restore only verified `canonical(best)`');
    expect(liveHashIdx).toBeGreaterThan(-1);
    expect(backupIdx).toBeGreaterThan(liveHashIdx);
    expect(restoreIdx).toBeGreaterThan(backupIdx);
    expect(lawSec).toContain('Never restore a redacted eval snapshot.');
    expect(lawSec).not.toContain('cp "<eval-root>');

    // 5. state.json schema defaults, Final-file rule before cycle restoration, eval-snapshot commands, and private staging exclusion
    const jsonBlocks = [...schemasText.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]));
    expect(jsonBlocks.length).toBeGreaterThanOrEqual(6);
    const stateSchema = jsonBlocks[0];
    expect(stateSchema.skill_receipt).toBeNull();
    expect(stateSchema.rehydrated_final_sha256).toBeNull();
    expect(stateSchema.law_audit_passed).toBe(false);
    expect(stateSchema.integrity_audit_passed).toBe(false);
    const lawAuditSchema = jsonBlocks.find((b) => Object.prototype.hasOwnProperty.call(b, 'failed_laws'));
    expect(lawAuditSchema).toBeDefined();
    expect(lawAuditSchema.all_passed).toBe(true);
    expect(lawAuditSchema.failed_laws).toEqual([]);
    expect(typeof lawAuditSchema.artifact_sha256).toBe('string');

    const finalRuleIdx = resumeSec.indexOf('Final-file rule:');
    const duringCyclesIdx = resumeSec.indexOf('During cycles:');
    expect(finalRuleIdx).toBeGreaterThan(-1);
    expect(duringCyclesIdx).toBeGreaterThan(finalRuleIdx);
    expect(resumeSec).toContain('sha256(live) === rehydrated_final_sha256');
    expect(schemasText).toContain('--output "<eval-root>/<run-id>/skill/snapshots/c<N>.md"');
    expect(schemasText).toContain('--output "<eval-root>/<run-id>/artifact/snapshots/c<N>.md"');
    expect(skillText).toContain('Never stage backups or `<private>`');

    // 6. Real eval.mjs --plan framed-payload check (### File: <path> header vs opaque public-safe <run-id>)
    expect(skillText).toContain('YYYY-MM-DD-r-<8hex>');
    expect(skillText).toContain('### File: <path>');
    const evalScriptSrc = fs.readFileSync(path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'), 'utf8');
    expect(evalScriptSrc).toContain('"### File: " + f + "\\n\\n" + readFileSync(f, "utf8")');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mega-skillify-framed-'));
    try {
      const leakyDir = path.join(tmpDir, '2026-01-15-project-oriole-a1b2', 'artifact', 'snapshots');
      const opaqueDir = path.join(tmpDir, '2026-01-15-r-9f4c2a1b', 'artifact', 'snapshots');
      fs.mkdirSync(leakyDir, { recursive: true });
      fs.mkdirSync(opaqueDir, { recursive: true });
      const leakySnap = path.join(leakyDir, 'c0.md');
      const opaqueSnap = path.join(opaqueDir, 'c0.md');
      const cleanBody = 'Redacted summary for [ENTITY_A] with [METRIC_1].\n';
      fs.writeFileSync(leakySnap, cleanBody);
      fs.writeFileSync(opaqueSnap, cleanBody);
      const taskText = 'Evaluate redacted deliverable for [ENTITY_A].';

      for (const filePath of [leakySnap, opaqueSnap]) {
        const plan = spawnSync(
          process.execPath,
          [
            path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'),
            '--plan',
            '--task',
            taskText,
            '--output',
            filePath,
            '--dimensions',
            'CLARITY|OPERATIONAL_PRECISION|EDGE_CASE_RESILIENCE|ANTI_PATTERNS|ACTIONABILITY',
          ],
          { cwd: REPO, encoding: 'utf8', env: { PATH: process.env.PATH || '' } },
        );
        expect(plan.stderr).toBe('');
        const json = JSON.parse(plan.stdout);
        const framed = '### File: ' + filePath + '\n\n' + fs.readFileSync(filePath, 'utf8');
        expect(json.artifact_sha256).toBe(createHash('sha256').update(framed).digest('hex'));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 7. Route B references_manifest check at both gates + Phase 3 artifact-specific size rules + multi-file --work --plan
    expect(skillText).toContain('exact `references/*.md` manifest match');
    expect(skillText).toContain('reverify all Route B checks including the reference manifest');
    const phase3Sec = skillText.slice(
      skillText.indexOf('## 5. Phase 3:'),
      skillText.indexOf('## 6. No-Regression Law'),
    );
    expect(phase3Sec).toContain('Neither skill size limit applies to deliverables.');
    expect(phase3Sec).toContain('> 60 KB');
    expect(phase3Sec).toContain('> 50%');
    expect(phase3Sec).toContain('Packet A+B');
    expect(phase3Sec).not.toContain('Section 4.3');
    expect(phase3Sec).not.toContain('38000');
    expect(phase3Sec).not.toContain('< 24 KB');

    const sortedRefPaths = [...EXPECTED_REFS].sort().map((r) => path.join(SKILL_DIR, r));
    const multiArgs = [
      path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'),
      '--plan',
      '--task',
      'Verify multi-file --output + repeated --work framing',
      '--output',
      skillMdPath,
      ...sortedRefPaths.flatMap((p) => ['--work', p]),
      '--dimensions',
      'CLARITY|OPERATIONAL_PRECISION|EDGE_CASE_RESILIENCE|ANTI_PATTERNS|ACTIONABILITY',
    ];
    const multiPlan = spawnSync(process.execPath, multiArgs, {
      cwd: REPO,
      encoding: 'utf8',
      env: { PATH: process.env.PATH || '' },
    });
    expect(multiPlan.stderr).toBe('');
    const multiJson = JSON.parse(multiPlan.stdout);
    const allFiles = [skillMdPath, ...sortedRefPaths];
    expect(multiJson.files).toEqual(allFiles);
    const expectedMultiFramed = allFiles
      .map((f) => `### File: ${f}\n\n${fs.readFileSync(f, 'utf8')}`)
      .join('\n\n');
    expect(multiJson.artifact_sha256).toBe(createHash('sha256').update(expectedMultiFramed).digest('hex'));

    // Documented P0 override precedence and CLEAR pre-audit digest check appear across SKILL.md and recovery reference
    expect(skillText).toContain('P0 Correctness Override (Precedes Revert & Tie-Break)');
    expect(skillText).toContain('regardless of score (lower, tied, or higher)');
    expect(skillText).toContain('sha256(live) === best_artifact_sha');
    expect(skillText).toContain('backups/pre-audit-');
    expect(recoveryText).toContain('P0 Correctness Override (Evaluated Before Revert & Tie-Break)');
    expect(recoveryText).toContain('rehydrated_final_sha256 === best_artifact_sha');
    expect(recoveryText.indexOf('Binary K-Law Acceptance Gate')).toBeGreaterThan(-1);
    expect(recoveryText.indexOf('Binary K-Law Acceptance Gate')).toBeLessThan(recoveryText.indexOf('P0 Correctness Override'));
    expect(recoveryText.indexOf('P0 Correctness Override')).toBeLessThan(recoveryText.indexOf('Revert Rule (1–10 Scale)'));
    expect(skillText).toContain('Destination Collision Guard & Draft:');
    expect(skillText).toContain('backups/pre-draft-');
    expect(skillText).toContain('Binary K-Law Gate (Precedes All Promotion)');
    expect(skillText).toContain('passing `law-audit` bound to `best_artifact_sha`');
    expect(recoveryText).toContain('Pre-draft collision rule:');
    expect(recoveryText).toContain('law_audit_passed');
  });
});

function lineMatches(lines, re) {
  const hits = [];
  lines.forEach((line, idx) => {
    if (re.test(line)) hits.push({ line: idx + 1, text: line.trim() });
  });
  return hits;
}

describe('mega-skillify regression: demonstrated runtime and protocol failures on actual shipped instructions & scripts', () => {
  test('R1 [runtime]: REDACTED grep leak gate in SKILL.md strips blank lines before grep -Fif so clean eval.mjs-framed payloads pass while leaks, empty, and missing lists block', () => {
    const skillText = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
    const evalSrc = fs.readFileSync(path.join(REPO, 'skills', 'cross-modal-eval', 'scripts', 'eval.mjs'), 'utf8');
    expect(evalSrc).toContain('"### File: " + f + "\\n\\n" + readFileSync(f, "utf8")');

    const redactedBullet = skillText
      .split('\n')
      .find((l) => l.includes('`REDACTED` Mode:') && l.includes('grep'));
    expect(redactedBullet, 'SKILL.md must document grep leak gate in REDACTED Mode bullet').toBeDefined();

    // Parse which input file the documented grep -Fif scan reads (no dynamic shell execution from docs)
    const scanTargetMatch = redactedBullet.match(/grep\s+-Fif\s+"([^"]+)"\s+"<payload>"/);
    expect(scanTargetMatch, 'SKILL.md must document grep -Fif pattern-file scan against <payload>').not.toBeNull();
    const scanPatternToken = scanTargetMatch[1];
    const documentsStrippedFile =
      redactedBullet.includes("grep '[^[:space:]]' \"<entity-list>\" > \"" + scanPatternToken + '"') &&
      redactedBullet.includes('[ -s "' + scanPatternToken + '" ]') &&
      scanPatternToken !== '<entity-list>';

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mega-skillify-r1-'));
    try {
      const listWithBlank = path.join(tmpDir, 'entities-with-blank.txt');
      const whitespaceList = path.join(tmpDir, 'entities-whitespace.txt');
      const missingList = path.join(tmpDir, 'entities-missing.txt');
      const cleanedList = path.join(tmpDir, 'entities-cleaned.txt');

      const opaqueDir = path.join(tmpDir, '2026-01-15-r-9f4c2a1b', 'artifact', 'snapshots');
      const leakyDir = path.join(tmpDir, '2026-01-15-project-oriole-a1b2', 'artifact', 'snapshots');
      fs.mkdirSync(opaqueDir, { recursive: true });
      fs.mkdirSync(leakyDir, { recursive: true });
      const opaqueSnap = path.join(opaqueDir, 'c0.md');
      const leakySnap = path.join(leakyDir, 'c0.md');
      const bodyLeakSnap = path.join(opaqueDir, 'c1.md');
      fs.writeFileSync(opaqueSnap, 'Redacted summary for [ENTITY_A] with [METRIC_1].\n');
      fs.writeFileSync(leakySnap, 'Redacted summary for [ENTITY_A] with [METRIC_1].\n');
      fs.writeFileSync(bodyLeakSnap, 'Leaked ACME-SECRET inside body.\n');

      fs.writeFileSync(listWithBlank, 'project-oriole\n\nacme-secret\n\n');
      fs.writeFileSync(whitespaceList, '   \n\t  \n');

      const makeFramedPayload = (snapPath, name) => {
        const task = 'Evaluate redacted deliverable for [ENTITY_A].';
        const framed = task + '\n\n### File: ' + snapPath + '\n\n' + fs.readFileSync(snapPath, 'utf8');
        const outPath = path.join(tmpDir, name);
        fs.writeFileSync(outPath, framed);
        return outPath;
      };
      const cleanPayload = makeFramedPayload(opaqueSnap, 'clean-payload.txt');
      const headerLeakPayload = makeFramedPayload(leakySnap, 'header-leak-payload.txt');
      const bodyLeakPayload = makeFramedPayload(bodyLeakSnap, 'body-leak-payload.txt');

      // Safe argv-only grep execution (shell: false) reflecting what SKILL.md actually prescribes
      const runPrescribedGrepGate = (listPath, payloadPath) => {
        const filter = spawnSync('grep', ['[^[:space:]]', listPath], { encoding: 'utf8', shell: false });
        if (filter.status !== 0 || !filter.stdout.length) {
          return { allowed: false, stage: 'prep', status: filter.status, target: scanPatternToken };
        }
        let patternPath = listPath;
        if (documentsStrippedFile) {
          fs.writeFileSync(cleanedList, filter.stdout, { mode: 0o600 });
          patternPath = cleanedList;
        }
        const scan = spawnSync('grep', ['-Fif', patternPath, payloadPath], { stdio: 'ignore', shell: false });
        return { allowed: scan.status === 1, stage: 'scan', status: scan.status, target: scanPatternToken };
      };

      expect(runPrescribedGrepGate(missingList, cleanPayload).allowed, 'missing entity-list must block').toBe(false);
      expect(runPrescribedGrepGate(whitespaceList, cleanPayload).allowed, 'whitespace-only entity-list must block').toBe(false);
      expect(runPrescribedGrepGate(listWithBlank, headerLeakPayload).allowed, 'eval.mjs ### File header leak must block').toBe(false);
      expect(runPrescribedGrepGate(listWithBlank, bodyLeakPayload).allowed, 'body leak must block').toBe(false);

      const cleanBlankRes = runPrescribedGrepGate(listWithBlank, cleanPayload);
      expect(
        cleanBlankRes,
        'SKILL.md REDACTED grep -Fif runs directly on raw <entity-list> without stripping blank lines, returning exit 0 and falsely blocking clean framed payloads',
      ).toMatchObject({ allowed: true, stage: 'scan', status: 1 });
      expect(documentsStrippedFile, 'SKILL.md must strip non-whitespace patterns into a distinct cleaned pattern file before grep -Fif').toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  test('R2 [protocol]: pre-evaluation K-Law failure in SKILL.md and recovery ref must never emit a terminal cycle decision (KEPT_PREVIOUS) that skips an unevaluated cycle and deadlocks the C0..C3 Exit Gate', () => {
    const skillLines = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8').split('\n');
    const recoveryText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'no-regression-and-recovery.md'), 'utf8');
    const recoveryLines = recoveryText.split('\n');
    const schemasText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'schemas-and-templates.md'), 'utf8');

    const termDecl = recoveryText.match(/Only\s+([^.]+?)\s+are\s+\*\*terminal\*\*\s+cycle\s+decisions/i);
    expect(termDecl, 'no-regression-and-recovery.md must declare terminal cycle decisions').not.toBeNull();
    const terminalTokens = [...termDecl[1].matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1]);
    expect(terminalTokens).toContain('KEPT_PREVIOUS');

    expect(recoveryText).toContain('Append exactly one terminal decision at quorum');
    expect(recoveryText).toContain('Skip only **terminal** cycles');
    expect(skillLines.join('\n')).toContain('**Exit Gate:** `C0..C3` saved');

    const violations = [];
    const scanDoc = (label, lines) => {
      lines.forEach((line, idx) => {
        const isLawAuditRule = /law-audit|Binary K-Law/i.test(line);
        const isPreEvalContext =
          /before evaluat|repair before evaluating|Precedes All Promotion|Evaluated First|repair on a fresh snapshot/i.test(line);
        if (!isLawAuditRule || !isPreEvalContext) return;
        for (const tok of terminalTokens) {
          if (new RegExp('\\b' + tok + '\\b').test(line)) {
            const explicitlyNegated = new RegExp('(?:never|not|must not)[^.;]*\\b' + tok + '\\b', 'i').test(line);
            if (!explicitlyNegated) {
              violations.push(label + ':' + (idx + 1) + ' permits terminal ' + tok + ' on pre-eval K-Law failure');
            }
          }
        }
      });
    };
    scanDoc('skills/mega-skillify/SKILL.md', skillLines);
    scanDoc('skills/mega-skillify/references/no-regression-and-recovery.md', recoveryLines);

    expect(
      violations,
      'Pre-evaluation K-Law failure must stay non-terminal; emitting terminal KEPT_PREVIOUS before judging causes crash-resume to skip an unevaluated cycle and breaks the C0..C3 Exit Gate',
    ).toEqual([]);

    const enumLine = schemasText.split('\n').find((l) => /Allowed `decision` values:/i.test(l)) || '';
    const schemaEnum = [...enumLine.matchAll(/`([A-Z0-9_]+)`/g)].map((m) => m[1]);
    for (const tok of terminalTokens) expect(schemaEnum).toContain(tok);
    expect(schemaEnum).toContain('INCOMPLETE');
  });
});

describe('mega-skillify regression: source-guard coverage absences on actual shipped instructions', () => {
  test('G1 [source-guard absence]: every managed destination write in SKILL.md (compendium, domain skill, deliverable) must be covered by an unconditional pre-write backup & occupied-destination guard', () => {
    const skillLines = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8').split('\n');
    const recoveryText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'no-regression-and-recovery.md'), 'utf8');
    const recoveryLines = recoveryText.split('\n');

    const managedOutputs = [
      {
        label: 'compendium ($BRAIN_DIR/compendiums/<genre>-compendium.md)',
        pathRe: /\$BRAIN_DIR\/compendiums\/<genre>-compendium\.md/,
        writeRe: /(?:Write|writing)[^\n]*\$BRAIN_DIR\/compendiums\/<genre>-compendium\.md/i,
      },
      {
        label: 'domain skill ($SKILLS_DIR/<domain-skill>/SKILL.md)',
        pathRe: /\$SKILLS_DIR\/<domain-skill>\/SKILL\.md/,
        writeRe: /(?:Author|Write|writing)[^\n]*\$SKILLS_DIR\/<domain-skill>\/SKILL\.md/i,
      },
      {
        label: 'deliverable ($BRAIN_DIR/<folder>/<artifact-slug>.md)',
        pathRe: /\$BRAIN_DIR\/<folder>\/<artifact-slug>\.md/,
        writeRe: /(?:writing|write)[^\n]*\$BRAIN_DIR\/<folder>\/<artifact-slug>\.md/i,
      },
    ];

    const missingGuards = [];
    for (const target of managedOutputs) {
      const writeSites = lineMatches(skillLines, target.writeRe);
      expect(writeSites.length, 'Expected write site for ' + target.label + ' in SKILL.md').toBeGreaterThan(0);
      const recoveryMentionsTargetGuard = recoveryLines.some(
        (l) => target.pathRe.test(l) && /backup|pre-write|occupied|preserve existing/i.test(recoveryText),
      );
      for (const site of writeSites) {
        const localWindow = skillLines.slice(Math.max(0, site.line - 2), Math.min(skillLines.length, site.line + 2)).join(' ');
        const hasInlineGuard = /occupied destination|collision guard|pre-write guard|preserve existing bytes|back(?:ing)? (?:it|them|existing bytes) up/i.test(
          localWindow,
        );
        const delegatesToSharedGuard = /pre-write guard|recovery contract|recovery guide/i.test(localWindow) && recoveryMentionsTargetGuard;
        if (!hasInlineGuard && !delegatesToSharedGuard) {
          missingGuards.push('SKILL.md:' + site.line + ' writes ' + target.label + ' without a pre-write collision/backup guard');
        }
      }
    }

    const conditionalBackupLoopholes = [
      ...lineMatches(skillLines, /backups\/pre-[^;\n]*if pausing/i).map((h) => 'SKILL.md:' + h.line),
      ...lineMatches(recoveryLines, /backups\/pre-[^;\n]*if pausing/i).map((h) => 'no-regression-and-recovery.md:' + h.line),
    ];

    expect(
      [
        ...missingGuards,
        ...conditionalBackupLoopholes.map((loc) => loc + ' makes pre-write backup conditional ("if pausing") instead of unconditional before any overwrite'),
      ],
      'All 3 managed outputs must be covered by an unconditional pre-write backup & occupied-destination guard',
    ).toEqual([]);
  });

  test('G2 [source-guard absence]: Phase 4 normal landing must verify frozen digests/manifests for every staged artifact class (deliverable, domain skill + references_manifest, compendium)', () => {
    const skillLines = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8').split('\n');
    const recoveryText = fs.readFileSync(path.join(SKILL_DIR, 'references', 'no-regression-and-recovery.md'), 'utf8');
    const phase4Idx = skillLines.findIndex((l) => /^##\s+7\.\s+Phase 4/i.test(l));
    expect(phase4Idx).toBeGreaterThan(-1);
    const phase4Text = skillLines.slice(phase4Idx).join('\n');

    expect(phase4Text).toContain('compendiums/<genre>-compendium.md');
    expect(phase4Text).toContain('Domain `SKILL.md` and `references/*.md`');
    expect(phase4Text).toContain('<folder>/<artifact-slug>.md');

    const preStageSecMatch = recoveryText.match(/^##[^\n]*(?:Pre-Stage|Phase 4)[^\n]*\n([\s\S]*?)(?=^##\s|$)/im);
    const delegatedPreStage = /pre-stage|landing lock|recovery contract/i.test(phase4Text) && preStageSecMatch ? preStageSecMatch[0] : '';
    const effectivePreStageScope = phase4Text + '\n' + delegatedPreStage;

    const missingChecks = [];
    if (!(/best_artifact_sha/.test(effectivePreStageScope) && /law-audit/.test(effectivePreStageScope))) {
      missingChecks.push('deliverable audited digest (best_artifact_sha) + bound law-audit');
    }
    if (!/stamped_sha256/.test(effectivePreStageScope)) {
      missingChecks.push('domain skill stamped_sha256 before staging SKILL.md on normal landing');
    }
    if (!/references_manifest/.test(effectivePreStageScope)) {
      missingChecks.push('domain skill exact references_manifest before staging references/*.md on normal landing');
    }
    if (!/compendium[_ ]?(?:sha256|digest)/i.test(effectivePreStageScope)) {
      missingChecks.push('compendium digest before staging compendiums/<genre>-compendium.md on normal landing');
    }

    expect(
      missingChecks,
      'Phase 4 normal landing omits pre-stage digest/manifest verification for staged non-deliverable assets',
    ).toEqual([]);
  });

  test('G3 [source-guard duplication]: SKILL.md should delegate law-audit/recovery rules to one authoritative contract instead of restating all_passed across multiple inline locations', () => {
    const skillLines = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8').split('\n');
    const allPassedHits = lineMatches(skillLines, /all_passed/);
    expect(
      allPassedHits.length,
      'SKILL.md restates law-audit/all_passed inline in ' + allPassedHits.length + ' places (' + allPassedHits.map((h) => 'SKILL.md:' + h.line).join(', ') + '); consolidate under one authoritative recovery contract',
    ).toBeLessThanOrEqual(1);
  });
});
