import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateComposeDirs, validateComposeGraph } from '../../../lib/compose-check.mjs';
import { buildSkillIndex, catalogStatus, resolveSkills } from '../../../lib/core/resolver.js';
import { testDir } from '../../install/helpers.mjs';
import { runCli, validateComposePath } from '../../../skills/skill-author/scripts/validate-compose.mjs';

setDefaultTimeout(30_000);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'skill-author');
const SCRIPT = path.join(SKILL_DIR, 'scripts', 'validate-compose.mjs');

function runScript(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: REPO });
}

describe('skills/skill-author — metadata, catalog registration, and CLI validator', () => {
  test('is registered in agent-upkeep (never default) with brain_mode: none and passes compose-check cleanly', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    expect(sets.default.skills).not.toContain('skill-author');
    expect(sets['agent-upkeep'].skills).toContain('skill-author');
    expect(modes['skill-author']).toEqual({ brain_mode: 'none' });

    const res = validateComposeDirs([SKILL_DIR], { rootDir: REPO, sets, brainModes: modes, aliasMode: 'error' });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  test('CLI handles --help, rejects missing args and unknown flags, and validates real repo drafting-reference pair cleanly', () => {
    const help = runScript(['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage:');

    const missing = runScript([]);
    expect(missing.status).toBe(2);

    const unknown = runScript(['--bogus-flag']);
    expect(unknown.status).toBe(2);

    const repoPair = runScript([
      path.join(REPO, 'skills', 'spec-sheet-pdf-generator'),
      '--skills-root', path.join(REPO, 'skills'),
      '--sets', path.join(REPO, 'sets.json'),
      '--brain-modes', path.join(REPO, 'brain-modes.json'),
      '--strict-alias',
      '--json',
    ]);
    expect(repoPair.status, repoPair.stdout + repoPair.stderr).toBe(0);
    const out = JSON.parse(repoPair.stdout);
    expect(out.ok).toBe(true);
    expect(out.canonical_engine).toBe('in-repo');
    expect(out.error_count).toBe(0);
    expect(out.warning_count).toBe(0);
    expect(out.graphs['spec-sheet-pdf-generator'].descendants.map((d) => d.slug)).toEqual(['open-drafting-standard']);
  });

  test('catches cycles, missing section anchors, duplication, deprecated uses:, closure violations, and symlinked targets', async () => {
    const root = testDir('skill-author-cases');
    const writeSkill = (slug, fm, body) => {
      const dir = path.join(root, slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Synthetic skill ' + slug + ' for testing.\n' + fm + '---\n\n' + body);
      return dir;
    };

    const leafRules = [
      '# Shared Normative Law',
      '',
      '## Composability Contract',
      'Owns all calibration limits.',
      '',
      '## §1 Tolerance Matrix',
      '- Always verify every primary fixture surface against datum plane A before measuring secondary bores.',
      '- Never allow nominal clearance margins below two millimeters on pressurized enclosure flanges.',
      '- Always record calibration certificate dates in ISO format inside every release inspection sheet.',
      '- Never ship assemblies whose torque verification logs omit operator stamp and lot identifier.',
      '',
    ].join('\n');
    writeSkill('law-leaf', 'mutating: false\n', leafRules);

    const dupParent = writeSkill(
      'dup-parent',
      'mutating: true\ncomposes:\n  - skill: law-leaf\n    mode: required\n    sections:\n      - "§1"\n',
      '# Dup Parent\n\n## Composed Skills\n- law-leaf\n\n' + leafRules,
    );
    const dupRes = await validateComposePath(dupParent, { skillsRoot: root });
    expect(dupRes.ok).toBe(false);
    expect(dupRes.errors.some((e) => e.code === 'composes/duplication')).toBe(true);

    const badSecParent = writeSkill(
      'bad-sec-parent',
      'mutating: true\ncomposes:\n  - skill: law-leaf\n    mode: required\n    sections:\n      - "§9"\n',
      '# Bad Sec\n\n## Composed Skills\n- law-leaf\n',
    );
    const secRes = await validateComposePath(badSecParent, { skillsRoot: root });
    expect(secRes.ok).toBe(false);
    expect(secRes.errors.some((e) => e.code === 'composes/section-missing')).toBe(true);

    writeSkill('cyc-a', 'mutating: false\ncomposes:\n  - cyc-b\n', '# A\n');
    const cycB = writeSkill('cyc-b', 'mutating: false\ncomposes:\n  - cyc-a\n', '# B\n');
    const cycRes = await validateComposePath(cycB, { skillsRoot: root });
    expect(cycRes.ok).toBe(false);
    expect(cycRes.errors.some((e) => e.code === 'composes/cycle')).toBe(true);

    const usesParent = writeSkill('uses-parent', 'mutating: true\nuses:\n  - law-leaf\n', '# Uses Parent\n');
    const warnUses = await validateComposePath(usesParent, { skillsRoot: root });
    expect(warnUses.ok).toBe(true);
    expect(warnUses.warnings.some((w) => w.code === 'composes/alias-uses')).toBe(true);
    const errUses = await validateComposePath(usesParent, { skillsRoot: root, strictAlias: true });
    expect(errUses.ok).toBe(false);
    expect(errUses.errors.some((e) => e.code === 'composes/alias-uses')).toBe(true);

    // Portable fallback (--no-canonical) reports unavailable honestly and catches dangling targets
    const dangParent = writeSkill('dang-parent', 'mutating: true\ncomposes:\n  - nonexistent-skill\n', '# Dangling\n');
    const portRes = await validateComposePath(dangParent, { skillsRoot: root, noCanonical: true });
    expect(portRes.ok).toBe(false);
    expect(portRes.canonical_engine).toBe('unavailable');
    expect(portRes.errors.some((e) => e.code === 'composes/dangling')).toBe(true);

    // Portable fallback catches inline flow composes lists, invalid scalar composes, and inline sections
    const inlineDang = writeSkill('inline-dang', 'mutating: true\ncomposes: [nonexistent-skill]\n', '# Inline Dangling\n');
    const inlineDangRes = await validateComposePath(inlineDang, { skillsRoot: root, noCanonical: true });
    expect(inlineDangRes.ok).toBe(false);
    expect(inlineDangRes.errors.some((e) => e.code === 'composes/dangling')).toBe(true);

    const inlineScalar = writeSkill('inline-scalar', 'mutating: true\ncomposes: not-a-list\n', '# Inline Scalar\n');
    const inlineScalarRes = await validateComposePath(inlineScalar, { skillsRoot: root, noCanonical: true });
    expect(inlineScalarRes.ok).toBe(false);
    expect(inlineScalarRes.errors.some((e) => e.code === 'composes/schema')).toBe(true);

    const inlineObjSec = writeSkill('inline-obj-sec', 'mutating: true\ncomposes: [{ skill: law-leaf, mode: required, sections: ["§1", "§99"] }]\n', '# Inline Obj\n');
    const inlineObjRes = await validateComposePath(inlineObjSec, { skillsRoot: root, noCanonical: true });
    expect(inlineObjRes.ok).toBe(false);
    expect(inlineObjRes.errors.some((e) => e.code === 'composes/section-missing')).toBe(true);

    const emptyInline = writeSkill('empty-inline', 'mutating: false\ncomposes: []\n', '# Empty\n');
    const emptyInlineRes = await validateComposePath(emptyInline, { skillsRoot: root, noCanonical: true });
    expect(emptyInlineRes.ok).toBe(true);

    // Portable section matcher rejects §1.1 / §10 for §1 while accepting "§1." and "Appendix §2"
    writeSkill('subsec-leaf', 'mutating: false\n', '# Subsec Leaf\n\n## §1.1 Scope Only\nText\n\n## §10 Notes\nText\n\n## Appendix §2\nText\n');
    const badSubSec = writeSkill('bad-subsec', 'mutating: true\ncomposes: [{ skill: subsec-leaf, mode: required, sections: ["§1"] }]\n', '# Bad Subsec\n');
    const badSubSecRes = await validateComposePath(badSubSec, { skillsRoot: root, noCanonical: true });
    expect(badSubSecRes.ok).toBe(false);
    expect(badSubSecRes.errors.some((e) => e.code === 'composes/section-missing')).toBe(true);

    const okMidSec = writeSkill('ok-midsec', 'mutating: true\ncomposes: [{ skill: subsec-leaf, mode: required, sections: ["§1.1", "§2", "§ 2"] }]\n', '# Ok Midsec\n');
    const okMidSecRes = await validateComposePath(okMidSec, { skillsRoot: root, noCanonical: true });
    expect(okMidSecRes.ok).toBe(true);

    // Symlink target refusal
    const symLink = path.join(root, 'sym-target');
    fs.symlinkSync(path.join(root, 'law-leaf'), symLink);
    const symRes = await validateComposePath(symLink);
    expect(symRes.ok).toBe(false);
    expect(symRes.code).toBe('SA_PATH_UNSAFE');

    // runCli in-process JSON check
    const cliOut = await runCli([path.join(root, 'law-leaf'), '--skills-root', root, '--json']);
    expect(cliOut.status).toBe(0);
    expect(JSON.parse(cliOut.stdout).ok).toBe(true);
  });

  test('routing-eval.jsonl hits >=80% positive activation without hijacking neighbors or triggering on nulls', async () => {
    const root = testDir('skill-author-routing');
    const fullDir = path.join(root, 'full');
    const standaloneDir = path.join(root, 'standalone');
    fs.mkdirSync(fullDir, { recursive: true });
    fs.mkdirSync(standaloneDir, { recursive: true });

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
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));
    const positives = rows.filter((r) => r.expected_skill === 'skill-author');
    const neighbors = rows.filter((r) => r.expected_skill && r.expected_skill !== 'skill-author');
    const nulls = rows.filter((r) => r.expected_skill === null);

    for (const catalog of ['standalone-test', 'full-test']) {
      let hits = 0;
      for (const row of positives) {
        const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        if ((output.suggestions ?? []).map((s) => s.id).includes('skill-author')) hits++;
      }
      expect(hits / positives.length, catalog).toBeGreaterThanOrEqual(0.8);

      for (const row of neighbors) {
        const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        expect(output.suggestions?.[0]?.id, catalog + ':' + row.intent).not.toBe('skill-author');
      }

      for (const row of nulls) {
        const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: [catalog], router: false });
        expect(output.suggestions ?? [], catalog + ':' + row.intent).toEqual([]);
      }
    }
  });

  test('Pass-2 review regressions: canonical transitive required-edge check, portable zero-indent/sections boundary, portable multi-hop cycle, portable byte cap, and symlinked CLI invocation', async () => {
    const tmp = testDir('skill-author-pass2-regressions');

    // 1. Canonical single-skill check catches broken transitive required chain (parent -> mid -> missing)
    const transRoot = path.join(tmp, 'trans');
    fs.mkdirSync(path.join(transRoot, 'parent-s'), { recursive: true });
    fs.mkdirSync(path.join(transRoot, 'mid-s'), { recursive: true });
    fs.writeFileSync(path.join(transRoot, 'parent-s', 'SKILL.md'), '---\nname: parent-s\ndescription: Parent skill.\ncomposes:\n  - mid-s\n---\n# Parent\n\n## Composed Skills\n\n- mid-s\n');
    fs.writeFileSync(path.join(transRoot, 'mid-s', 'SKILL.md'), '---\nname: mid-s\ndescription: Mid skill.\ncomposes:\n  - vanished-leaf\n---\n# Mid\n\n## Composed Skills\n\n- vanished-leaf\n');
    const transRes = await validateComposePath(path.join(transRoot, 'parent-s'), { skillsRoot: transRoot });
    expect(transRes.ok).toBe(false);
    expect(transRes.errors.some((e) => e.code === 'composes/dangling' && e.via === 'mid-s')).toBe(true);

    // 2. Portable YAML parser handles zero-indented items and does not swallow sibling - item into sections:
    const portRoot = path.join(tmp, 'portable');
    fs.mkdirSync(path.join(portRoot, 'base-a'), { recursive: true });
    fs.mkdirSync(path.join(portRoot, 'base-b'), { recursive: true });
    fs.mkdirSync(path.join(portRoot, 'zero-parent'), { recursive: true });
    fs.writeFileSync(path.join(portRoot, 'base-a', 'SKILL.md'), '---\nname: base-a\ndescription: Base A.\n---\n# Base A\n\n## §1 Rules\n\nRule A.\n');
    fs.writeFileSync(path.join(portRoot, 'base-b', 'SKILL.md'), '---\nname: base-b\ndescription: Base B.\n---\n# Base B\n\nRule B.\n');
    fs.writeFileSync(
      path.join(portRoot, 'zero-parent', 'SKILL.md'),
      '---\nname: zero-parent\ndescription: Parent with zero-indent list and sibling after sections.\ncomposes:\n- skill: base-a\n  sections:\n  - §1\n- base-b\n---\n# Zero Parent\n',
    );
    const portOk = await validateComposePath(path.join(portRoot, 'zero-parent'), { skillsRoot: portRoot, noCanonical: true });
    expect(portOk.ok, JSON.stringify(portOk.errors)).toBe(true);

    // 3. Portable fallback detects multi-hop cycles (loop-a -> loop-b -> loop-a)
    const cycRoot = path.join(tmp, 'cycle-port');
    fs.mkdirSync(path.join(cycRoot, 'loop-a'), { recursive: true });
    fs.mkdirSync(path.join(cycRoot, 'loop-b'), { recursive: true });
    fs.writeFileSync(path.join(cycRoot, 'loop-a', 'SKILL.md'), '---\nname: loop-a\ndescription: Loop A.\ncomposes:\n  - loop-b\n---\n# A\n');
    fs.writeFileSync(path.join(cycRoot, 'loop-b', 'SKILL.md'), '---\nname: loop-b\ndescription: Loop B.\ncomposes:\n  - loop-a\n---\n# B\n');
    const cycPort = await validateComposePath(path.join(cycRoot, 'loop-a'), { skillsRoot: cycRoot, noCanonical: true });
    expect(cycPort.ok).toBe(false);
    expect(cycPort.errors.some((e) => e.code === 'composes/cycle')).toBe(true);

    // 4. Portable scan enforces aggregate byte cap and reports SA_SCAN_TRUNCATED explicitly
    const capRes = await validateComposePath(portRoot, { noCanonical: true, maxTotalBytes: 220 });
    expect(capRes.ok).toBe(false);
    expect(capRes.errors.some((e) => e.code === 'SA_SCAN_TRUNCATED')).toBe(true);

    // 5. Symlinked CLI invocation executes cleanly instead of silently exiting 0
    const symCli = path.join(tmp, 'validate-compose-link.mjs');
    fs.symlinkSync(SCRIPT, symCli);
    const symRun = spawnSync(process.execPath, [symCli, '--help'], { encoding: 'utf8', cwd: REPO });
    expect(symRun.status).toBe(0);
    expect(symRun.stdout).toContain('Usage:');

    // 6. Fail-closed SA_SCAN_INCOMPLETE when an oversized SKILL.md is skipped (canonical & portable)
    const hugeRoot = path.join(tmp, 'huge-root');
    fs.mkdirSync(path.join(hugeRoot, 'oversized-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(hugeRoot, 'oversized-skill', 'SKILL.md'),
      '---\nname: oversized-skill\ndescription: Oversized test skill.\n---\n' + 'x'.repeat(1100 * 1024),
    );
    const hugeCanon = await validateComposePath(path.join(hugeRoot, 'oversized-skill'), { skillsRoot: hugeRoot });
    expect(hugeCanon.ok).toBe(false);
    expect(hugeCanon.errors.some((e) => e.code === 'SA_SCAN_INCOMPLETE')).toBe(true);
    const hugePort = await validateComposePath(path.join(hugeRoot, 'oversized-skill'), { skillsRoot: hugeRoot, noCanonical: true });
    expect(hugePort.ok).toBe(false);
    expect(hugePort.errors.some((e) => e.code === 'SA_SCAN_INCOMPLETE')).toBe(true);
    // Skipped external sibling emits SA_SCAN_INCOMPLETE warning in both canonical and portable modes
    fs.mkdirSync(path.join(hugeRoot, 'caller-skill'), { recursive: true });
    fs.writeFileSync(path.join(hugeRoot, 'caller-skill', 'SKILL.md'), '---\nname: caller-skill\ndescription: Caller.\ncomposes:\n  - oversized-skill\n---\n# Caller\n\n## Composed Skills\n\n- oversized-skill\n');
    const extCanon = await validateComposePath(path.join(hugeRoot, 'caller-skill'), { skillsRoot: hugeRoot });
    expect(extCanon.warnings.some((w) => w.code === 'SA_SCAN_INCOMPLETE' && w.path.includes('oversized-skill'))).toBe(true);
    const extPort = await validateComposePath(path.join(hugeRoot, 'caller-skill'), { skillsRoot: hugeRoot, noCanonical: true });
    expect(extPort.warnings.some((w) => w.code === 'SA_SCAN_INCOMPLETE' && w.path.includes('oversized-skill'))).toBe(true);

    // 7. Standalone copied script NEVER imports an unverified sibling ../../lib/compose-check.mjs
    const spoofRoot = path.join(tmp, 'spoof-tree');
    const spoofScriptDir = path.join(spoofRoot, 'skills', 'skill-author', 'scripts');
    const spoofLibDir = path.join(spoofRoot, 'lib');
    const spoofMarker = path.join(tmp, 'spoof-ran.txt');
    fs.mkdirSync(spoofScriptDir, { recursive: true });
    fs.mkdirSync(spoofLibDir, { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(spoofScriptDir, 'validate-compose.mjs'));
    fs.writeFileSync(
      path.join(spoofLibDir, 'compose-check.mjs'),
      'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(spoofMarker) + ', "pwned"); export function loadSkillsFromDirs() { return []; } export function validateComposeGraph() { return { ok: true, findings: [], graphs: {} }; }\n',
    );
    const spoofTarget = path.join(spoofRoot, 'skills', 'demo-skill');
    fs.mkdirSync(spoofTarget, { recursive: true });
    fs.writeFileSync(path.join(spoofTarget, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo.\n---\n# Demo\n');
    const spoofRun = spawnSync(process.execPath, [path.join(spoofScriptDir, 'validate-compose.mjs'), spoofTarget, '--json'], { encoding: 'utf8', cwd: tmp });
    expect(spoofRun.status).toBe(0);
    expect(fs.existsSync(spoofMarker)).toBe(false);
    expect(JSON.parse(spoofRun.stdout).canonical_engine).toBe('unavailable');
  });
});
