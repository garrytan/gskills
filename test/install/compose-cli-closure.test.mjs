import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildSkillIndex } from '../../lib/core/resolver.js';
import { loadSkillsFromDirs } from '../../lib/compose-check.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { resolverRuntime } from '../../lib/install/resolver.mjs';
import { checkBlockedClosureWarnings, checkInstalledComposeClosure, chooseSets, resolveSetClosure } from '../../lib/install/sets.mjs';
import { lintSkillFolder } from '../../lib/install/mine-lint.mjs';
import { fetchRelease, INSTALLER_PARTS } from '../../lib/install/release.mjs';
import { readMuseInstalled } from '../../lib/install/muse.mjs';
import { gskillsPaths, readJson, writeJson } from '../../lib/install/util.mjs';
import {
  ALL_HARNESS_BINS,
  bun,
  filteredPath,
  gskills,
  install,
  jsonError,
  makeEnv,
  makeSource,
  publish,
  REPO,
  run,
  shimBin,
  snapshot,
  testDir,
} from './helpers.mjs';

setDefaultTimeout(180_000);

const CLAUDE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
const GROK_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'grok.mjs');
const MUSE_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'muse.mjs');
const HERMES_STANDIN = path.join(REPO, 'test', 'install', 'stand-ins', 'hermes.mjs');
const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');

function writeSkill(srcDir, slug, fmExtra, body) {
  const dir = path.join(srcDir, 'skills', slug);
  fs.mkdirSync(dir, { recursive: true });
  const md = [
    '---',
    'name: ' + slug,
    'description: Composable test skill ' + slug + ' for deterministic closure and CLI tests.',
    ...(fmExtra ? [fmExtra.trimEnd()] : []),
    '---',
    '',
    body ?? ('# ' + slug + '\n\n## §1 Core Rules\nFollow the core rules cleanly.\n\n## §4 General Tolerances\nUse 0.10 mm tolerances.\n'),
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md);
}

function makeComposableCheckout(root, name = 'comp-src', { optInOnly = true } = {}) {
  const src = makeSource(root, 'skills-v1', { name });
  const baseDefault = fs.readdirSync(path.join(src, 'skills')).filter((n) => fs.existsSync(path.join(src, 'skills', n, 'SKILL.md'))).sort();

  writeSkill(
    src,
    'comp-base',
    'mutating: false\ntriggers:\n  - mechanical drafting standard\n  - check drawing tolerances',
    '# Comp Base\n\n## §1 Projection Convention\nState projection angle explicitly.\n\n## §4 General Tolerances\nSpecify linear tolerances to ±0.10 mm.\n',
  );
  writeSkill(
    src,
    'comp-mid',
    'mutating: false\ncomposes:\n  - skill: comp-base\n    mode: required\n    sections:\n      - "§1"\n      - "§4"\n    role: "base drafting standard"',
    '# Comp Mid\n\nIntermediate validation rules.\n',
  );
  writeSkill(
    src,
    'comp-bonus',
    'mutating: false',
    '# Comp Bonus\n\nOptional bonus helper.\n',
  );
  writeSkill(
    src,
    'comp-brain-dep',
    'mutating: false',
    '# Comp Brain Dep\n\nBrain-backed dependency.\n',
  );
  writeSkill(
    src,
    'comp-parent',
    [
      'mutating: false',
      'triggers:',
      '  - generate component spec sheet',
      '  - render mechanical blueprint',
      'composes:',
      '  - skill: comp-mid',
      '    mode: required',
      '  - skill: comp-bonus',
      '    mode: optional',
    ].join('\n'),
    '# Comp Parent\n\nGenerate a structured specification sheet from component parameters.\n',
  );
  writeSkill(
    src,
    'comp-brain-parent',
    [
      'mutating: false',
      'composes:',
      '  - skill: comp-brain-dep',
      '    mode: required',
    ].join('\n'),
    '# Comp Brain Parent\n\nRequires a brain-backed dependency.\n',
  );

  const sets = {
    default: { description: 'Default skills.', skills: baseDefault },
    'base-pack': { description: 'Base drafting rules.', ...(optInOnly ? { opt_in_only: true } : {}), skills: ['comp-base'] },
    'mid-pack': { description: 'Mid validation pack.', ...(optInOnly ? { opt_in_only: true } : {}), skills: ['comp-mid'] },
    'parent-pack': { description: 'Parent workflow pack.', ...(optInOnly ? { opt_in_only: true } : {}), skills: ['comp-parent'] },
    'bonus-pack': { description: 'Optional bonus pack.', ...(optInOnly ? { opt_in_only: true } : {}), skills: ['comp-bonus'] },
    'brain-pack': { description: 'Brain-backed pack.', ...(optInOnly ? { opt_in_only: true } : {}), skills: ['comp-brain-parent', 'comp-brain-dep'] },
  };
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets }, null, 2) + '\n');

  const modes = {};
  for (const s of [...baseDefault, 'comp-base', 'comp-mid', 'comp-bonus', 'comp-parent', 'comp-brain-parent']) {
    modes[s] = { brain_mode: 'none' };
  }
  modes['comp-brain-dep'] = { brain_mode: 'required' };
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: modes }, null, 2) + '\n');
  return { src, baseDefault };
}

function makeHarnessEnv(root, harness, name = 'bin-' + harness) {
  const shims = {};
  if (harness === 'grok') shims.grok = 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(GROK_STANDIN) + ' "$@"';
  if (harness === 'muse') shims.muse = 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(MUSE_STANDIN) + ' "$@"';
  if (harness === 'claude-code') shims.claude = 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(CLAUDE_STANDIN) + ' "$@"';
  if (harness === 'codex') shims.codex = 'echo "codex-cli 0.117.0"';
  if (harness === 'hermes') shims.hermes = 'exec ' + JSON.stringify(bun()) + ' ' + JSON.stringify(HERMES_STANDIN) + ' "$@"';
  const binDir = shimBin(path.join(root, name), shims);
  const basePath = filteredPath(process.env.PATH || '', ALL_HARNESS_BINS);
  return makeEnv(root, {
    PATH: binDir + ':' + basePath,
    ...(harness === 'hermes' ? { GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED: '1' } : {}),
  });
}

function parseJsonLines(stdout) {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') && l.endsWith('}'))
    .map((l) => JSON.parse(l));
}

describe('sets.mjs opt_in_only & transitive composes closure', () => {
  test('chooseSets gives a fresh install the default set and what it asks for, with and without GBrain, and --all gives everything', () => {
    const sets = {
      default: { description: 'Default.', skills: ['a'] },
      standard: { description: 'Standard.', skills: ['b'] },
      'drafting-reference': { description: 'Opt-in.', opt_in_only: true, skills: ['c'] },
    };
    const fresh = chooseSets(sets, null);
    expect(fresh.names).toEqual(['default']);
    expect(fresh.all).toBe(false);

    const explicit = chooseSets(sets, null, { sets: ['drafting-reference'] });
    expect(explicit.names).toEqual(['default', 'drafting-reference']);

    const all = chooseSets(sets, null, { all: true });
    expect(all.names).toEqual(['default', 'standard', 'drafting-reference']);
    expect(all.all).toBe(true);

    // An install without GBrain from 1.7.0 or earlier has its sets by name and keeps them.
    expect(chooseSets(sets, { all_sets: false, sets: ['default', 'standard'] })).toEqual({ names: ['default', 'standard'], all: false });

    // Upgrade of a prior all_sets: true standalone install keeps new opt_in_only sets unselected,
    // while preserving all: true so a subsequent upgrade still picks up newly added regular sets.
    const upgradePriorAll = chooseSets(sets, { all_sets: true, sets: ['default', 'standard'] });
    expect(upgradePriorAll.names).toEqual(['default', 'standard']);
    expect(upgradePriorAll.all).toBe(true);

    const secondUpgrade = chooseSets(
      { ...sets, fresh: { description: 'New regular set.', skills: ['z'] } },
      { all_sets: upgradePriorAll.all, sets: upgradePriorAll.names },
    );
    expect(secondUpgrade.names).toEqual(['default', 'standard', 'fresh']);
    expect(secondUpgrade.names).not.toContain('drafting-reference');

    const upgradeKeptOptIn = chooseSets(sets, { all_sets: true, sets: ['default', 'drafting-reference'] });
    expect(upgradeKeptOptIn.names).toEqual(['default', 'standard', 'drafting-reference']);
  });

  test('dry-run emits applied: false without mutating disk; real install pulls transitive required closure (parent -> mid -> base), warns on optional without force-installing, and cleans up closure-only deps on remove', () => {
    const root = testDir('closure-lifecycle');
    const env = makeHarnessEnv(root, 'codex');
    const { src } = makeComposableCheckout(root);

    const paths = gskillsPaths(env);
    const dry = install(src, ['--harness', 'codex', '--set', 'parent-pack', '--yes', '--dry-run', '--json'], env);
    expect(dry.status, dry.out).toBe(0);
    expect(fs.existsSync(paths.gskills)).toBe(false);
    expect(fs.existsSync(paths.codex)).toBe(false);
    const dryClosure = parseJsonLines(dry.stdout).find((o) => o.compose_closure)?.compose_closure;
    expect(dryClosure).toBeDefined();
    expect(dryClosure.applied).toBe(false);
    expect(dryClosure.added.map((a) => a.child).sort()).toEqual(['comp-base', 'comp-mid']);
    expect(dryClosure.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED' && w.child === 'comp-bonus' && w.applied === false)).toBe(true);

    const applied = install(src, ['--harness', 'codex', '--set', 'parent-pack', '--yes', '--json'], env);
    expect(applied.status, applied.out).toBe(0);
    const appClosure = parseJsonLines(applied.stdout).find((o) => o.compose_closure)?.compose_closure;
    expect(appClosure.applied).toBe(true);
    expect(appClosure.added.map((a) => a.child).sort()).toEqual(['comp-base', 'comp-mid']);
    expect(appClosure.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED' && w.child === 'comp-bonus' && w.applied === true)).toBe(true);

    expect(fs.existsSync(path.join(paths.skills, 'comp-parent', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, 'comp-mid', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, 'comp-base', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, 'comp-bonus'))).toBe(false);

    const state = readJson(paths.state);
    expect(state.skills['comp-mid'].composed_for).toEqual(['comp-parent']);
    expect(state.skills['comp-base'].composed_for).toEqual(['comp-mid']);

    // Removing parent-pack cleans up closure-only comp-mid and comp-base cleanly.
    const rem = gskills(['remove', 'parent-pack', '--yes'], env);
    expect(rem.status, rem.out).toBe(0);
    expect(fs.existsSync(path.join(paths.skills, 'comp-parent'))).toBe(false);
    expect(fs.existsSync(path.join(paths.skills, 'comp-mid'))).toBe(false);
    expect(fs.existsSync(path.join(paths.skills, 'comp-base'))).toBe(false);
  });

  test('warns GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE on standalone install of a skill requiring a brain-backed dependency', () => {
    const root = testDir('closure-brain');
    const env = makeHarnessEnv(root, 'codex');
    const { src } = makeComposableCheckout(root);

    const r = install(src, ['--harness', 'codex', '--set', 'brain-pack', '--yes', '--json'], env);
    expect(r.status, r.out).toBe(0);
    const closure = parseJsonLines(r.stdout).find((o) => o.compose_closure)?.compose_closure;
    expect(closure.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE' && w.skill === 'comp-brain-parent' && w.child === 'comp-brain-dep' && w.fix.includes('gskills link-brain'))).toBe(true);
    expect(fs.existsSync(path.join(gskillsPaths(env).skills, 'comp-brain-dep'))).toBe(false);
  });
});

describe('cross-harness set closure (Grok Build, Muse Code, Claude Code, Codex, Hermes)', () => {
  for (const harness of ['grok', 'muse', 'claude-code', 'codex', 'hermes']) {
    test(harness + ': installs transitive required closure without forcing optional targets', () => {
      const root = testDir('closure-' + harness);
      const env = makeHarnessEnv(root, harness);
      const { src } = makeComposableCheckout(root);
      if (harness === 'hermes') {
        const hh = path.join(env.HOME, '.hermes');
        fs.mkdirSync(hh, { recursive: true });
        fs.writeFileSync(path.join(hh, 'config.yaml'), 'skills:\n  external_dirs: []\n');
      }

      const r = install(src, ['--harness', harness, '--set', 'parent-pack', '--yes'], env);
      expect(r.status, r.out).toBe(0);
      const paths = gskillsPaths(env);
      expect(fs.existsSync(path.join(paths.skills, 'comp-parent', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(paths.skills, 'comp-mid', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(paths.skills, 'comp-base', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(paths.skills, 'comp-bonus'))).toBe(false);

      if (harness === 'grok') {
        const grokDir = readJson(paths.state).harnesses.grok.installed_path;
        expect(grokDir).toBeTruthy();
        expect(fs.existsSync(path.join(grokDir, 'skills', 'comp-base', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(grokDir, 'skills', 'comp-mid', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(grokDir, 'skills', 'comp-bonus'))).toBe(false);
      }
      if (harness === 'muse') {
        const m = readMuseInstalled(paths);
        expect(m.installedPath).toBeTruthy();
        expect(fs.existsSync(path.join(m.installedPath, 'skills', 'comp-base', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(m.installedPath, 'skills', 'comp-mid', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(m.installedPath, 'skills', 'comp-bonus'))).toBe(false);
      }
      if (harness === 'claude-code') {
        const inst = readJson(path.join(paths.claude, 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath;
        expect(fs.existsSync(path.join(inst, 'skills', 'comp-base', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(inst, 'skills', 'comp-mid', 'SKILL.md'))).toBe(true);
        expect(fs.existsSync(path.join(inst, 'skills', 'comp-bonus'))).toBe(false);
      }
    });
  }
});

describe('gskills skills resolve & tree CLI inspection, ephemeral local views, legacy index & read-only errors', () => {
  test('Grok-only & Muse-only hookless installs support skills resolve (slug & --text) and skills tree via ephemeral local view with ZERO mutations', () => {
    for (const harness of ['grok', 'muse']) {
      const root = testDir('cli-hookless-' + harness);
      const env = makeHarnessEnv(root, harness);
      const { src } = makeComposableCheckout(root);
      expect(install(src, ['--harness', harness, '--set', 'parent-pack', '--yes'], env).status).toBe(0);

      const before = snapshot(path.join(env.HOME, '.gskills'));

      // 1. skills resolve <slug> --json
      const resSlug = run(bun(), [CLI, 'skills', 'resolve', 'comp-parent', '--json'], env);
      expect(resSlug.status, resSlug.out).toBe(0);
      const jSlug = JSON.parse(resSlug.stdout.trim());
      expect(jSlug.mode).toBe('skill');
      expect(jSlug.skill).toBe('comp-parent');
      expect(jSlug.ephemeral_view).toBe(true);
      expect(jSlug.status).toBe('optional_omitted');
      expect(jSlug.resolved.map((d) => [d.slug, d.depth, d.effective_mode])).toEqual([
        ['comp-mid', 1, 'required'],
        ['comp-base', 2, 'required'],
      ]);
      expect(jSlug.missing.some((m) => m.child === 'comp-bonus' && m.mode === 'optional')).toBe(true);
      expect(jSlug.required_closure_tokens).toBeGreaterThan(0);
      expect(jSlug.within_budget).toBe(true);

      // 2. skills resolve <slug> text output
      const resSlugText = run(bun(), [CLI, 'skills', 'resolve', 'comp-parent'], env);
      expect(resSlugText.status, resSlugText.out).toBe(0);
      expect(resSlugText.stdout).toContain('Skill: comp-parent');
      expect(resSlugText.stdout).toContain('comp-mid');
      expect(resSlugText.stdout).toContain('comp-base');
      expect(resSlugText.stdout).toContain('comp-bonus');

      // 3. skills resolve --text "<query>" --json (ephemeral local view on hookless install!)
      const resPrompt = run(bun(), [CLI, 'skills', 'resolve', '--text', 'generate component spec sheet', '--top-gate', '0', '--json'], env);
      expect(resPrompt.status, resPrompt.out).toBe(0);
      const jPrompt = JSON.parse(resPrompt.stdout.trim());
      expect(jPrompt.mode).toBe('prompt');
      expect(jPrompt.ephemeral_view).toBe(true);
      expect(jPrompt.suggestions.some((s) => s.id === 'comp-parent')).toBe(true);
      expect(jPrompt.suggestions.some((s) => s.id === 'comp-mid' && s.match_strength === 'composed')).toBe(true);
      expect(jPrompt.suggestions.some((s) => s.id === 'comp-base' && s.match_strength === 'composed')).toBe(true);

      // 4. skills tree [slug] and forest mode (text & json)
      const treeOne = run(bun(), [CLI, 'skills', 'tree', 'comp-parent'], env);
      expect(treeOne.status, treeOne.out).toBe(0);
      expect(treeOne.stdout).toContain('comp-parent');
      expect(treeOne.stdout).toContain('comp-mid [required]');
      expect(treeOne.stdout).toContain('comp-base [required]');
      expect(treeOne.stdout).toContain('comp-bonus [optional]');

      const treeAll = run(bun(), [CLI, 'skills', 'tree', '--json'], env);
      expect(treeAll.status, treeAll.out).toBe(0);
      const jForest = JSON.parse(treeAll.stdout.trim());
      expect(jForest.mode).toBe('forest');
      expect(jForest.composable_parents).toBe(2);
      expect(jForest.roots.map((r) => r.skill).sort()).toEqual(['comp-mid', 'comp-parent']);

      // Strictly read-only: ~/.gskills snapshot is byte-identical!
      expect(snapshot(path.join(env.HOME, '.gskills'))).toEqual(before);
    }
  });

  test('detects legacy catalog receipts without composes metadata (composes_unsupported_by_index) and maps core errors to read-only CLI errors', () => {
    const root = testDir('cli-legacy-and-errors');
    const env = makeHarnessEnv(root, 'codex');
    const { src } = makeComposableCheckout(root);
    expect(install(src, ['--harness', 'codex', '--set', 'parent-pack', '--yes'], env).status).toBe(0);

    const paths = gskillsPaths(env);
    // Simulate a legacy index receipt missing catalog.composes === 1.
    const receiptFile = path.join(paths.gskills, 'skill-index', 'codex-user', 'receipt.json');
    const receipt = readJson(receiptFile);
    delete receipt.catalog.composes;
    writeJson(receiptFile, receipt);

    const before = snapshot(paths.gskills);
    const res = run(bun(), [CLI, 'skills', 'resolve', 'comp-parent', '--json'], env);
    expect(res.status, res.out).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.ephemeral_view).toBe(false);
    expect(out.legacy_warnings.some((w) => w.code === 'composes_unsupported_by_index' && w.catalog === 'codex-user')).toBe(true);

    const promptRes = run(bun(), [CLI, 'skills', 'resolve', '--text', 'generate component spec sheet', '--top-gate', '0', '--json'], env);
    expect(promptRes.status, promptRes.out).toBe(0);
    const promptOut = JSON.parse(promptRes.stdout.trim());
    expect(promptOut.ephemeral_view).toBe(false);
    expect(promptOut.catalog).toBe('codex-user');
    expect(promptOut.legacy_warnings.some((w) => w.code === 'composes_unsupported_by_index' && w.catalog === 'codex-user')).toBe(true);

    const treeRes = run(bun(), [CLI, 'skills', 'tree', 'comp-parent', '--json'], env);
    expect(treeRes.status, treeRes.out).toBe(0);
    expect(JSON.parse(treeRes.stdout.trim()).legacy_warnings.some((w) => w.code === 'composes_unsupported_by_index')).toBe(true);

    // Read-only typed error for missing slug: zero traces.
    const missingSlug = run(bun(), [CLI, 'skills', 'resolve', 'does-not-exist', '--json'], env);
    expect(missingSlug.status).toBe(1);
    const err1 = jsonError(missingSlug);
    expect(err1.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');
    expect(err1.side_effects).toBe('none');

    // Read-only typed error for nonexistent explicit --catalog on --text query.
    const missingCat = run(bun(), [CLI, 'skills', 'resolve', '--text', 'spec sheet', '--catalog', 'no-such-catalog', '--json'], env);
    expect(missingCat.status).toBe(1);
    const err2 = jsonError(missingCat);
    expect(err2.code).toBe('GSKILLS_RESOLVER_INSPECT_FAILED');
    expect(err2.side_effects).toBe('none');

    // Zero filesystem mutation across all read-only commands (including zero trace files created).
    expect(snapshot(paths.gskills)).toEqual(before);
  });

  test('mine lint, doctor, and status surface composition findings and compose_config_invalid cleanly', () => {
    const root = testDir('cli-lint-doctor');
    const env = makeHarnessEnv(root, 'codex');
    const { src } = makeComposableCheckout(root);
    expect(install(src, ['--harness', 'codex', '--set', 'parent-pack', '--yes'], env).status).toBe(0);
    const paths = gskillsPaths(env);

    // 1. mine lint catches composes/alias-uses, composes/dangling, and composes/section-missing on a local folder
    const badSkillDir = path.join(root, 'local-skills', 'my-bad-parent');
    fs.mkdirSync(badSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(badSkillDir, 'SKILL.md'),
      [
        '---',
        'name: my-bad-parent',
        'description: Local skill with bad composes references for mine lint.',
        'composes:',
        '  - skill: comp-base',
        '    mode: required',
        '    sections:',
        '      - "§99"',
        '  - missing-dep',
        '---',
        '',
        '# My Bad Parent',
        '',
      ].join('\n'),
    );
    const lintRes = run(bun(), [CLI, 'mine', 'lint', badSkillDir, '--json'], env);
    expect(lintRes.status).toBe(1);
    const lintJson = JSON.parse(lintRes.stdout.trim().split('\n').pop());
    const lintRules = lintJson.skills[0].findings.map((f) => f.rule);
    expect(lintRules).toContain('composes/dangling');
    expect(lintRules).toContain('composes/section-missing');

    const usesDir = path.join(root, 'local-skills', 'my-uses-parent');
    fs.mkdirSync(usesDir, { recursive: true });
    fs.writeFileSync(
      path.join(usesDir, 'SKILL.md'),
      '---\nname: my-uses-parent\ndescription: Uses deprecated alias key.\nuses:\n  - comp-base\n---\n\n# Body\n',
    );
    const usesLint = run(bun(), [CLI, 'mine', 'lint', usesDir, '--json'], env);
    expect(usesLint.status).toBe(1);
    const usesJson = JSON.parse(usesLint.stdout.trim().split('\n').pop());
    expect(usesJson.skills[0].findings.some((f) => f.load_check_rule === 'composes/alias-uses' && f.fix === 'rename uses: to composes:')).toBe(true);

    // 2. doctor & status surface compose_config_invalid when config.json has invalid compose_max_depth
    const cfgPath = path.join(paths.gskills, 'config.json');
    const cfg = readJson(cfgPath, {});
    ((cfg.skills ??= {}).resolver ??= {}).compose_max_depth = 99;
    writeJson(cfgPath, cfg);

    const docRes = run(bun(), [CLI, 'doctor', '--json'], env);
    expect(docRes.status, docRes.out).toBe(0);
    const docJson = JSON.parse(docRes.stdout.trim().split('\n').pop()).doctor;
    expect(docJson.compose.warnings.some((w) => w.code === 'compose_config_invalid')).toBe(true);

    const statusRes = run(bun(), [CLI, 'status', '--json'], env);
    expect(statusRes.status, statusRes.out).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout.trim());
    expect(statusJson.compose.warnings.some((w) => w.code === 'compose_config_invalid')).toBe(true);
  });

  test('INSTALLER_PARTS includes lib/compose-check.mjs and overlays cleanly onto an older release lacking it', () => {
    expect(INSTALLER_PARTS).toContain('lib/compose-check.mjs');
    const root = testDir('release-skew-compose');
    const runner = makeSource(root, 'skills-v1', { name: 'runner' });
    const old = publish(root, 'v0.9.0', 'skills-v1', {
      edit: (dir) => {
        fs.rmSync(path.join(dir, 'lib', 'compose-check.mjs'), { force: true });
      },
    });
    const fetched = fetchRelease({
      tag: 'v0.9.0',
      origin: old.origin,
      expectCommit: old.commit,
      runtimeDir: runner,
      env: process.env,
    });
    try {
      expect(fs.existsSync(path.join(fetched.srcDir, 'lib', 'compose-check.mjs'))).toBe(true);
      expect(fs.readFileSync(path.join(fetched.srcDir, 'lib', 'compose-check.mjs'), 'utf8')).toBe(
        fs.readFileSync(path.join(runner, 'lib', 'compose-check.mjs'), 'utf8'),
      );
    } finally {
      fetched.cleanup();
    }
  });

  test('Pass-1 & Pass-2 hardening: --explain-target, text group counts, offline embed isolation, verified index.bin catalog inspection, harness defaults, optional deprecated -> optional_omitted, real upgrade removal warning, and doctor catch branch', async () => {
    const root = testDir('cli-pass12-hardening');
    const env = makeHarnessEnv(root, 'codex');
    const { src } = makeComposableCheckout(root);
    expect(install(src, ['--harness', 'codex', '--set', 'parent-pack', '--yes'], env).status).toBe(0);
    const paths = gskillsPaths(env);
    const state = readJson(paths.state);
    const runtime = resolverRuntime(paths, state, env);

    // 1. Offline ephemeral --dir build never calls an embedding provider even when config.json configures one + API key is in env.
    const cfgPath = path.join(paths.gskills, 'config.json');
    const cfg = readJson(cfgPath, {});
    cfg.embedding_model = 'openai:text-embedding-3-small';
    cfg.provider_base_urls = { openai: 'http://127.0.0.1:1' };
    writeJson(cfgPath, cfg);

    const privateDir = path.join(root, 'private-skills');
    fs.mkdirSync(path.join(privateDir, 'nested', 'priv-base-dir'), { recursive: true });
    fs.mkdirSync(path.join(privateDir, 'priv-parent'), { recursive: true });
    fs.writeFileSync(
      path.join(privateDir, 'nested', 'priv-base-dir', 'SKILL.md'),
      '---\nname: priv-base\ndescription: Private base rules in a nested folder with distinct declared name.\n---\n\n# Priv Base\n',
    );
    fs.writeFileSync(
      path.join(privateDir, 'priv-parent', 'SKILL.md'),
      '---\nname: priv-parent\ndescription: Private parent spec sheet generator.\ntriggers:\n  - build private spec sheet\ncomposes:\n  - skill: priv-base\n    mode: required\n---\n\n# Priv Parent\n',
    );
    const offRes = run(
      bun(),
      [CLI, 'skills', 'resolve', '--text', 'build private spec sheet', '--dir', privateDir, '--explain-target', 'priv-parent', '--top-gate', '0', '--json'],
      { ...env, OPENAI_API_KEY: 'unused-local-placeholder' },
    );
    expect(offRes.status, offRes.out).toBe(0);
    const offJson = JSON.parse(offRes.stdout.trim());
    // 2. --explain-target returns non-null explanation in JSON and text outputs
    expect(offJson.explain).not.toBeNull();
    expect(offJson.explain.target).toBe('priv-parent');

    // 3. Text prompt output renders required_children count and explain line
    const textPrompt = run(
      bun(),
      [CLI, 'skills', 'resolve', '--text', 'build private spec sheet', '--dir', privateDir, '--explain-target', 'priv-parent', '--top-gate', '0'],
      env,
    );
    expect(textPrompt.status, textPrompt.out).toBe(0);
    expect(textPrompt.stdout).toContain('group priv-parent: runnable (required: 1, optional: 0)');
    expect(textPrompt.stdout).toContain('explain priv-parent:');

    // 4. Slug/tree --catalog reads real index.bin (supporting nested folders & declared names), rejects nonexistent catalogs and --catalog + --dir
    const badCatalog = run(bun(), [CLI, 'skills', 'resolve', 'comp-parent', '--catalog', 'does-not-exist', '--json'], env);
    expect(badCatalog.status).toBe(1);
    expect(jsonError(badCatalog).code).toBe('GSKILLS_COMPOSE_NOT_FOUND');

    const conflictFlags = run(bun(), [CLI, 'skills', 'resolve', 'comp-parent', '--catalog', 'codex-user', '--dir', privateDir, '--json'], env);
    expect(conflictFlags.status).toBe(2);
    expect(jsonError(conflictFlags).code).toBe('GSKILLS_USAGE');

    await buildSkillIndex({ catalog: 'custom-cat', harness: 'hermes', dirs: [privateDir] }, { runtime, env });
    const catSlug = run(bun(), [CLI, 'skills', 'resolve', 'priv-parent', '--catalog', 'custom-cat', '--json'], env);
    expect(catSlug.status, catSlug.out).toBe(0);
    expect(JSON.parse(catSlug.stdout.trim()).resolved.map((d) => d.slug)).toEqual(['priv-base']);

    // 4b. --catalog defaults to the catalog receipt's harness for per_harness compose limits; explicit --harness overrides it
    const cfgPerHarness = readJson(cfgPath, {});
    (((cfgPerHarness.skills ??= {}).resolver ??= {}).per_harness ??= {}).hermes = { compose_max_depth: 0 };
    writeJson(cfgPath, cfgPerHarness);
    const catHermesDisabled = run(bun(), [CLI, 'skills', 'resolve', 'priv-parent', '--catalog', 'custom-cat', '--json'], env);
    expect(catHermesDisabled.status, catHermesDisabled.out).toBe(0);
    expect(JSON.parse(catHermesDisabled.stdout.trim()).status).toBe('disabled');
    const catCodexOverride = run(bun(), [CLI, 'skills', 'resolve', 'priv-parent', '--catalog', 'custom-cat', '--harness', 'codex', '--json'], env);
    expect(catCodexOverride.status, catCodexOverride.out).toBe(0);
    expect(JSON.parse(catCodexOverride.stdout.trim()).status).toBe('runnable');
    delete cfgPerHarness.skills.resolver.per_harness;
    writeJson(cfgPath, cfgPerHarness);

    // 4c. JSON-only catalog uses indexed metadata (preserves dep/aud/mut/prov and never reads arbitrary item.path from cwd)
    const jsonSnap = path.join(root, 'snap.json');
    fs.writeFileSync(
      jsonSnap,
      JSON.stringify([
        {
          id: 'json-dep',
          name: 'json-dep',
          description: 'Deprecated JSON dep.',
          deprecated: true,
          path: 'nonexistent-relative-path.md',
        },
        {
          id: 'json-parent',
          name: 'json-parent',
          description: 'JSON parent with optional deprecated dep.',
          composes: [{ skill: 'json-dep', mode: 'optional' }],
        },
      ]),
    );
    await buildSkillIndex({ catalog: 'json-cat', harness: 'codex', fromJson: jsonSnap }, { runtime, env });
    const jsonCatRes = run(bun(), [CLI, 'skills', 'resolve', 'json-parent', '--catalog', 'json-cat', '--json'], env);
    expect(jsonCatRes.status, jsonCatRes.out).toBe(0);
    const jsonCatOut = JSON.parse(jsonCatRes.stdout.trim());
    // Optional deprecated dep produces status: optional_omitted (not runnable!)
    expect(jsonCatOut.status).toBe('optional_omitted');
    expect(jsonCatOut.blocked.some((b) => b.child === 'json-dep' && b.effective_mode === 'optional' && b.code === 'composes/deprecated')).toBe(true);

    // 5. Leaf-only catalog (no skills declaring composes) is NOT labeled legacy composes_unsupported_by_index
    const leafDir = path.join(root, 'leaf-only-skills');
    fs.mkdirSync(path.join(leafDir, 'leaf-a'), { recursive: true });
    fs.writeFileSync(path.join(leafDir, 'leaf-a', 'SKILL.md'), '---\nname: leaf-a\ndescription: Leaf skill without composes.\n---\n\n# Leaf A\n');
    await buildSkillIndex({ catalog: 'leaf-cat', harness: 'codex', dirs: [leafDir] }, { runtime, env });
    const leafRes = run(bun(), [CLI, 'skills', 'resolve', 'leaf-a', '--catalog', 'leaf-cat', '--json'], env);
    expect(leafRes.status, leafRes.out).toBe(0);
    expect(JSON.parse(leafRes.stdout.trim()).legacy_warnings).toEqual([]);

    // 6. Missing required dep reachable ONLY through an optional branch gives status: optional_omitted
    const optBranchDir = path.join(root, 'opt-branch');
    fs.mkdirSync(path.join(optBranchDir, 'root-skill'), { recursive: true });
    fs.mkdirSync(path.join(optBranchDir, 'opt-mid'), { recursive: true });
    fs.writeFileSync(
      path.join(optBranchDir, 'root-skill', 'SKILL.md'),
      '---\nname: root-skill\ndescription: Root with optional mid.\ncomposes:\n  - skill: opt-mid\n    mode: optional\n---\n\n# Root\n',
    );
    fs.writeFileSync(
      path.join(optBranchDir, 'opt-mid', 'SKILL.md'),
      '---\nname: opt-mid\ndescription: Mid requiring missing leaf.\ncomposes:\n  - skill: absent-leaf\n    mode: required\n---\n\n# Mid\n',
    );
    const optRes = run(bun(), [CLI, 'skills', 'resolve', 'root-skill', '--dir', optBranchDir, '--json'], env);
    expect(optRes.status, optRes.out).toBe(0);
    const optJson = JSON.parse(optRes.stdout.trim());
    expect(optJson.status).toBe('optional_omitted');
    expect(optJson.missing).toHaveLength(1);
    expect(optJson.missing[0].mode).toBe('required');
    expect(optJson.missing[0].effective_mode).toBe('optional');

    // 7. End-to-end upgrade test: v2 drops comp-base from source catalog while keeping comp-mid -> emits removed_in_upgrade warning
    const v2 = makeComposableCheckout(root, 'comp-src-v2').src;
    fs.rmSync(path.join(v2, 'skills', 'comp-base'), { recursive: true, force: true });
    const v2Sets = readJson(path.join(v2, 'sets.json'));
    delete v2Sets.sets['base-pack'];
    writeJson(path.join(v2, 'sets.json'), v2Sets);
    const v2Modes = readJson(path.join(v2, 'brain-modes.json'));
    delete v2Modes.skills['comp-base'];
    writeJson(path.join(v2, 'brain-modes.json'), v2Modes);
    const upg = install(v2, ['--harness', 'codex', '--yes', '--json'], env);
    expect(upg.status, upg.out).toBe(0);
    const upgClosure = parseJsonLines(upg.stdout).find((o) => o.compose_closure)?.compose_closure;
    expect(upgClosure.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_MISSING' && w.reason === 'removed_in_upgrade' && w.child === 'comp-base')).toBe(true);

    // 8. loadSkillsFromDirs skips unreadable SKILL.md (EACCES) and doctor() catch branch returns GSKILLS_COMPOSE_CHECK_FAILED
    const eaccesDir = path.join(root, 'eacces-skills');
    fs.mkdirSync(path.join(eaccesDir, 'locked-skill'), { recursive: true });
    fs.mkdirSync(path.join(eaccesDir, 'open-skill'), { recursive: true });
    const lockedMd = path.join(eaccesDir, 'locked-skill', 'SKILL.md');
    fs.writeFileSync(lockedMd, '---\nname: locked-skill\ndescription: Locked.\n---\n');
    fs.writeFileSync(path.join(eaccesDir, 'open-skill', 'SKILL.md'), '---\nname: open-skill\ndescription: Open.\n---\n');
    fs.chmodSync(lockedMd, 0o000);
    try {
      const loaded = loadSkillsFromDirs([eaccesDir]);
      expect(loaded.map((r) => r.slug)).toEqual(['open-skill']);
    } finally {
      fs.chmodSync(lockedMd, 0o644);
    }
    const docCaught = doctor(paths, env, {
      checkCompose: () => {
        throw new Error('simulated compose check throw');
      },
    });
    expect(docCaught.status).toBe('ok');
    expect(docCaught.compose.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_CHECK_FAILED' && w.message.includes('simulated compose check throw'))).toBe(true);

    // 9. Fix #3: buildTreeNode stops at depth_capped and renders shared diamond nodes once as shared_ref / [see above]
    const treeDagDir = path.join(root, 'tree-dag');
    for (const [slug, fm] of [
      ['root-d', 'composes:\n  - left-d\n  - right-d\n  - deep-1'],
      ['left-d', 'composes:\n  - shared-leaf'],
      ['right-d', 'composes:\n  - shared-leaf'],
      ['shared-leaf', ''],
      ['deep-1', 'composes:\n  - deep-2'],
      ['deep-2', 'composes:\n  - deep-3'],
      ['deep-3', 'composes:\n  - deep-4'],
      ['deep-4', ''],
    ]) {
      fs.mkdirSync(path.join(treeDagDir, slug), { recursive: true });
      fs.writeFileSync(path.join(treeDagDir, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Synthetic.\n' + (fm ? fm + '\n' : '') + '---\n\n# ' + slug + '\n');
    }
    const treeJsonRun = run(bun(), [CLI, 'skills', 'tree', 'root-d', '--dir', treeDagDir, '--json'], env);
    expect(treeJsonRun.status, treeJsonRun.out).toBe(0);
    const parsedTree = JSON.parse(treeJsonRun.stdout.trim());
    const treeOut = parsedTree.tree ?? parsedTree.trees?.[0];
    const rightNode = treeOut.children.find((c) => c.slug === 'right-d');
    expect(rightNode.children[0].status).toBe('shared_ref');
    expect(rightNode.children[0].children).toEqual([]);
    const deep1 = treeOut.children.find((c) => c.slug === 'deep-1');
    const deep2 = deep1.children[0];
    const deep3 = deep2.children[0];
    expect(deep3.status).toBe('depth_capped');
    expect(deep3.children).toEqual([]);
    const treeHumanRun = run(bun(), [CLI, 'skills', 'tree', 'root-d', '--dir', treeDagDir], env);
    expect(treeHumanRun.stdout).toContain('[see above]');

    // 10. Fix #11 & #15b: optional-only children overflow -> optional_omitted; OpenClaw defaults apply without config.json
    const optCapDir = path.join(root, 'opt-cap');
    for (let i = 0; i < 7; i++) {
      fs.mkdirSync(path.join(optCapDir, 'opt-c' + i), { recursive: true });
      fs.writeFileSync(path.join(optCapDir, 'opt-c' + i, 'SKILL.md'), '---\nname: opt-c' + i + '\ndescription: Opt.\n---\n\n# Opt\n');
    }
    fs.mkdirSync(path.join(optCapDir, 'opt-cap-root'), { recursive: true });
    fs.writeFileSync(
      path.join(optCapDir, 'opt-cap-root', 'SKILL.md'),
      '---\nname: opt-cap-root\ndescription: Optional children overflow.\ncomposes:\n' +
        Array.from({ length: 7 }, (_, i) => '  - skill: opt-c' + i + '\n    mode: optional').join('\n') +
        '\n---\n\n# Root\n',
    );
    const optCapRun = run(bun(), [CLI, 'skills', 'resolve', 'opt-cap-root', '--dir', optCapDir, '--json'], env);
    expect(optCapRun.status, optCapRun.out).toBe(0);
    expect(JSON.parse(optCapRun.stdout.trim()).status).toBe('optional_omitted');

    const freshHome = testDir('openclaw-default-limits');
    const ocInspectRun = run(
      bun(),
      [CLI, 'skills', 'resolve', 'opt-cap-root', '--dir', optCapDir, '--harness', 'openclaw', '--json'],
      makeHarnessEnv(freshHome, 'codex'),
    );
    expect(ocInspectRun.status, ocInspectRun.out).toBe(0);
    const ocLimits = JSON.parse(ocInspectRun.stdout.trim()).limits;
    expect(ocLimits.max_depth).toBe(1);
    expect(ocLimits.max_children).toBe(2);

    // 11. Fix #4 (catalog mutating), Fix #8 (index_hash + corrupt meta), Fix #10 (UNKNOWN_SKILL_TOKENS_CONSERVATIVE), Fix #12 (--harness catalog)
    const catHome = testDir('catalog-hardening');
    const catEnv = makeHarnessEnv(catHome, 'codex');
    const catPaths = gskillsPaths(catEnv);
    const catSkillsDir = path.join(catHome, 'cat-skills');
    fs.mkdirSync(path.join(catSkillsDir, 'unannotated-parent'), { recursive: true });
    fs.mkdirSync(path.join(catSkillsDir, 'mut-child'), { recursive: true });
    fs.writeFileSync(
      path.join(catSkillsDir, 'unannotated-parent', 'SKILL.md'),
      '---\nname: unannotated-parent\ndescription: Parent without mutating key.\ncomposes:\n  - mut-child\n---\n\n# Parent\n',
    );
    fs.writeFileSync(
      path.join(catSkillsDir, 'mut-child', 'SKILL.md'),
      '---\nname: mut-child\ndescription: Mutating child.\nmutating: true\n---\n\n# Child\n',
    );
    const catState = {
      schema: 1,
      install_profile: 'standalone',
      resolver_state_root: catPaths.gskills,
      harnesses: {
        'claude-code': { catalog: 'aaa-claude' },
        codex: { catalog: 'zzz-codex' },
      },
    };
    writeJson(catPaths.state, catState);
    const catRt = resolverRuntime(catPaths, catState, catEnv);
    await buildSkillIndex({ catalog: 'zzz-codex', harness: 'codex', dirs: [catSkillsDir] }, { runtime: catRt, env: catEnv });
    // Build a second catalog with different skill to test --harness catalog selection (Fix #12)
    const claudeOnlyDir = path.join(catHome, 'claude-only-skills');
    fs.mkdirSync(path.join(claudeOnlyDir, 'claude-only-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(claudeOnlyDir, 'claude-only-skill', 'SKILL.md'),
      '---\nname: claude-only-skill\ndescription: Claude only skill.\n---\n\n# Claude only\n',
    );
    await buildSkillIndex({ catalog: 'aaa-claude', harness: 'claude-code', dirs: [claudeOnlyDir] }, { runtime: catRt, env: catEnv });

    // Fix #4: unannotated parent requiring mutating child in --catalog must NOT falsely fail trust-boundary
    const catResolve = run(bun(), [CLI, 'skills', 'resolve', 'unannotated-parent', '--catalog', 'zzz-codex', '--json'], catEnv);
    expect(catResolve.status, catResolve.out).toBe(0);
    const catJson = JSON.parse(catResolve.stdout.trim());
    expect(catJson.status).toBe('runnable');
    expect(catJson.diagnostics.some((d) => d.code === 'composes/trust-boundary')).toBe(false);

    // Fix #12: --harness codex picks zzz-codex instead of alphabetically-first aaa-claude
    const hPrompt = run(bun(), [CLI, 'skills', 'resolve', '--text', 'unannotated parent mutating child', '--harness', 'codex', '--json'], catEnv);
    expect(hPrompt.status, hPrompt.out).toBe(0);
    const hPromptJson = JSON.parse(hPrompt.stdout.trim());
    expect(hPromptJson.catalog).toBe('zzz-codex');

    // Fix #10: json catalog without tok or readable disk body uses conservative 1500 tokens
    const jsonCatSrc = path.join(catHome, 'json-cat.json');
    fs.writeFileSync(
      jsonCatSrc,
      JSON.stringify([
        { id: 'json-parent', name: 'json-parent', description: 'Short.', composes: ['json-child'] },
        { id: 'json-child', name: 'json-child', description: 'Short.' },
      ]),
    );
    await buildSkillIndex({ catalog: 'json-cat', harness: 'codex', fromJson: jsonCatSrc }, { runtime: catRt, env: catEnv });
    const jsonTokRes = run(bun(), [CLI, 'skills', 'resolve', 'json-parent', '--catalog', 'json-cat', '--json'], catEnv);
    expect(jsonTokRes.status, jsonTokRes.out).toBe(0);
    const jsonTokOut = JSON.parse(jsonTokRes.stdout.trim());
    expect(jsonTokOut.own_tokens).toBe(1500);
    expect(jsonTokOut.required_closure_tokens).toBe(3000);

    // Fix #8: tampered index.bin fails closed on receipt.index.index_hash mismatch
    const idxFile = path.join(catRt.paths.stateRoot, 'skill-index', 'zzz-codex', 'index.bin');
    const origIdx = fs.readFileSync(idxFile);
    const tampered = Buffer.from(origIdx);
    tampered[tampered.length - 1] ^= 0xff;
    fs.writeFileSync(idxFile, tampered);
    try {
      const badHashRun = run(bun(), [CLI, 'skills', 'resolve', 'unannotated-parent', '--catalog', 'zzz-codex', '--json'], catEnv);
      expect(badHashRun.status).not.toBe(0);
      expect(jsonError(badHashRun).code).toBe('GSKILLS_RESOLVER_INSPECT_FAILED');
    } finally {
      fs.writeFileSync(idxFile, origIdx);
    }

    // 12. Fix #5, #6, #13, #15a, #15c: removeSets/disabledSkills exclusion, mine-lint transitive attribution, optional doctor ok, kept-edit upgrade check, env config path
    const unitRoot = testDir('compose-unit-hardening');
    const diskSkills = path.join(unitRoot, 'installed');
    for (const [slug, fm] of [
      ['p-rem', 'composes:\n  - rem-dep\n  - dis-dep'],
      ['rem-dep', ''],
      ['dis-dep', ''],
      ['kept-edited', 'composes:\n  - dropped-dep'],
      ['opt-only-parent', 'composes:\n  - skill: not-installed-opt\n    mode: optional'],
    ]) {
      fs.mkdirSync(path.join(diskSkills, slug), { recursive: true });
      fs.writeFileSync(path.join(diskSkills, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Unit.\n' + (fm ? fm + '\n' : '') + '---\n\n# ' + slug + '\n');
    }
    const catList = [
      { name: 'p-rem', dir: path.join(diskSkills, 'p-rem') },
      { name: 'rem-dep', dir: path.join(diskSkills, 'rem-dep') },
      { name: 'dis-dep', dir: path.join(diskSkills, 'dis-dep') },
    ];
    const closureRemDis = resolveSetClosure(catList, [catList[0]], {
      sets: { default: { skills: ['p-rem', 'dis-dep'] }, extra: { skills: ['rem-dep'] } },
      removeSets: ['extra'],
      disabledSkills: ['dis-dep'],
      installedDir: diskSkills,
    });
    expect(closureRemDis.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_MISSING' && w.child === 'rem-dep')).toBe(true);
    expect(closureRemDis.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_BLOCKED' && w.child === 'dis-dep' && w.reason === 'compose_disabled')).toBe(true);

    // Fix #15a: kept edited parent on disk referencing a removed skill emits removed_in_upgrade
    const releaseCleanDir = path.join(unitRoot, 'release-clean');
    fs.mkdirSync(path.join(releaseCleanDir, 'kept-edited'), { recursive: true });
    fs.writeFileSync(path.join(releaseCleanDir, 'kept-edited', 'SKILL.md'), '---\nname: kept-edited\ndescription: Clean release.\n---\n\n# Clean\n');
    const blockedKept = checkBlockedClosureWarnings([{ name: 'kept-edited', dir: path.join(releaseCleanDir, 'kept-edited') }], {
      removed: ['dropped-dep'],
      kept: [{ name: 'kept-edited', dir: path.join(diskSkills, 'kept-edited') }],
    });
    expect(blockedKept.some((w) => w.code === 'GSKILLS_COMPOSE_MISSING' && w.skill === 'kept-edited' && w.child === 'dropped-dep' && w.reason === 'removed_in_upgrade')).toBe(true);

    // Fix #13 & #15c: optional absent dep keeps compose.ok === true; env resolver state root override is read
    const optDocHome = testDir('opt-doc-home');
    const optDocEnv = makeHarnessEnv(optDocHome, 'codex');
    const optDocPaths = gskillsPaths(optDocEnv);
    fs.mkdirSync(path.join(optDocPaths.skills, 'opt-only-parent'), { recursive: true });
    fs.writeFileSync(
      path.join(optDocPaths.skills, 'opt-only-parent', 'SKILL.md'),
      '---\nname: opt-only-parent\ndescription: Optional only.\ncomposes:\n  - skill: not-installed-opt\n    mode: optional\n---\n\n# Opt\n',
    );
    const optDocState = { schema: 1, install_profile: 'standalone', harnesses: { codex: {} } };
    const optCheck = checkInstalledComposeClosure(optDocPaths, optDocState, { env: optDocEnv });
    expect(optCheck.ok).toBe(true);
    expect(optCheck.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED' && w.advisory === true)).toBe(true);

    const customStateRoot = path.join(optDocHome, 'custom-resolver-root');
    writeJson(path.join(customStateRoot, 'config.json'), { skills: { resolver: { compose_max_depth: 'bad' } } });
    const envOverrideCheck = checkInstalledComposeClosure(optDocPaths, optDocState, {
      env: { ...optDocEnv, GSKILLS_STATE_ROOT: customStateRoot },
    });
    expect(envOverrideCheck.ok).toBe(false);
    expect(envOverrideCheck.config_invalid).toBeTruthy();

    // Fix #6: mine-lint attributes reachable transitive required failure to linted skill, ignores unrelated broken sibling
    const lintRoot = testDir('mine-lint-transitive');
    for (const [slug, fm] of [
      ['lint-parent', 'composes:\n  - lint-mid'],
      ['lint-mid', 'composes:\n  - lint-missing-leaf'],
      ['unrelated-broken', 'composes:\n  - totally-unrelated-missing'],
    ]) {
      fs.mkdirSync(path.join(lintRoot, slug), { recursive: true });
      fs.writeFileSync(path.join(lintRoot, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Lint test.\n' + fm + '\n---\n\n# ' + slug + '\n');
    }
    const lintRes = lintSkillFolder(path.join(lintRoot, 'lint-parent'), { state: { skills_dir: lintRoot } });
    expect(lintRes.findings.some((f) => f.rule === 'composes/dangling' && f.via === 'lint-mid' && f.child === 'lint-missing-leaf')).toBe(true);
    expect(lintRes.findings.some((f) => f.child === 'totally-unrelated-missing')).toBe(false);

    // Optional deprecated leaf on a required middle dep must NOT block parent in mine-lint
    const optDepLintRoot = testDir('mine-lint-opt-dep');
    for (const [slug, fm] of [
      ['p-opt-ok', 'composes:\n  - m-opt-ok'],
      ['m-opt-ok', 'composes:\n  - skill: old-opt-leaf\n    mode: optional'],
      ['old-opt-leaf', 'deprecated: true'],
    ]) {
      fs.mkdirSync(path.join(optDepLintRoot, slug), { recursive: true });
      fs.writeFileSync(path.join(optDepLintRoot, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Opt dep lint.\n' + fm + '\n---\n\n# ' + slug + '\n');
    }
    const optDepLintRes = lintSkillFolder(path.join(optDepLintRoot, 'p-opt-ok'), { state: { skills_dir: optDepLintRoot } });
    expect(optDepLintRes.findings.some((f) => f.rule === 'composes/deprecated')).toBe(false);

    // Unequal-depth diamond expands shared node at shortest depth so leaf stays within maxDepth=2
    const unqDir = path.join(root, 'unequal-diamond');
    for (const [slug, fm] of [
      ['u-root', 'composes:\n  - u-long\n  - u-shared'],
      ['u-long', 'composes:\n  - u-shared'],
      ['u-shared', 'composes:\n  - u-leaf'],
      ['u-leaf', ''],
    ]) {
      fs.mkdirSync(path.join(unqDir, slug), { recursive: true });
      fs.writeFileSync(path.join(unqDir, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Unequal diamond.\n' + (fm ? fm + '\n' : '') + '---\n\n# ' + slug + '\n');
    }
    const unqRun = run(bun(), [CLI, 'skills', 'tree', 'u-root', '--dir', unqDir, '--json'], env);
    expect(unqRun.status, unqRun.out).toBe(0);
    const unqTree = JSON.parse(unqRun.stdout.trim()).tree;
    const viaLong = unqTree.children.find((c) => c.slug === 'u-long').children[0];
    const viaShort = unqTree.children.find((c) => c.slug === 'u-shared');
    expect(viaLong.status).toBe('shared_ref');
    expect(viaShort.status).toBe('resolved');
    expect(viaShort.children[0].slug).toBe('u-leaf');
    expect(viaShort.children[0].status).toBe('resolved');

    // Optional branch exceeding depth must yield optional_omitted (not deferred) for the root
    const optDepthDir = path.join(root, 'opt-depth-root');
    for (const [slug, fm] of [
      ['od-root', 'composes:\n  - skill: od-1\n    mode: optional'],
      ['od-1', 'composes:\n  - od-2'],
      ['od-2', 'composes:\n  - od-3'],
      ['od-3', ''],
    ]) {
      fs.mkdirSync(path.join(optDepthDir, slug), { recursive: true });
      fs.writeFileSync(path.join(optDepthDir, slug, 'SKILL.md'), '---\nname: ' + slug + '\ndescription: Opt depth.\n' + (fm ? fm + '\n' : '') + '---\n\n# ' + slug + '\n');
    }
    const odRun = run(bun(), [CLI, 'skills', 'resolve', 'od-root', '--dir', optDepthDir, '--json'], env);
    expect(odRun.status, odRun.out).toBe(0);
    expect(JSON.parse(odRun.stdout.trim()).status).toBe('optional_omitted');

    // Missing receipt.index.index_hash fails closed with GSKILLS_RESOLVER_INSPECT_FAILED
    const recFile = path.join(catRt.paths.stateRoot, 'skill-index', 'zzz-codex', 'receipt.json');
    const origRec = fs.readFileSync(recFile, 'utf8');
    const parsedRec = JSON.parse(origRec);
    delete parsedRec.index.index_hash;
    fs.writeFileSync(recFile, JSON.stringify(parsedRec, null, 2));
    try {
      const noHashRun = run(bun(), [CLI, 'skills', 'resolve', 'unannotated-parent', '--catalog', 'zzz-codex', '--json'], catEnv);
      expect(noHashRun.status).not.toBe(0);
      expect(jsonError(noHashRun).code).toBe('GSKILLS_RESOLVER_INSPECT_FAILED');
    } finally {
      fs.writeFileSync(recFile, origRec);
    }

    // Explicit --harness hermes without hermes-user catalog fails cleanly instead of querying aaa-claude
    const missingHarnessRun = run(bun(), [CLI, 'skills', 'resolve', '--text', 'anything', '--harness', 'hermes', '--json'], catEnv);
    expect(missingHarnessRun.status).not.toBe(0);
    expect(jsonError(missingHarnessRun).code).toBe('GSKILLS_COMPOSE_NOT_FOUND');

    // Explicit no-catalog harnesses (grok, muse, openclaw) with --text succeed via ephemeral local view even when other catalogs exist (and without --dir)
    fs.cpSync(catSkillsDir, catPaths.skills, { recursive: true });
    for (const noCatHarness of ['grok', 'muse', 'openclaw']) {
      const hlRun = run(
        bun(),
        [CLI, 'skills', 'resolve', '--text', 'unannotated parent mutating child', '--harness', noCatHarness, '--top-gate', '0', '--json'],
        catEnv,
      );
      expect(hlRun.status, hlRun.out).toBe(0);
      const hlOut = JSON.parse(hlRun.stdout.trim());
      expect(hlOut.harness).toBe(noCatHarness);
      expect(hlOut.ephemeral_view).toBe(true);
      expect(hlOut.catalog).toBe('ephemeral-local');
    }

    // PR 3 polish fixes (#1, #6, #7, #8, #9):
    // #1: resolveSetClosure respects kept user-edited copies adding a new required dependency from an unselected set
    const keptRoot = testDir('polish-kept-closure');
    const origDir = path.join(keptRoot, 'orig');
    const keptDir = path.join(keptRoot, 'kept');
    fs.mkdirSync(path.join(origDir, 'p'), { recursive: true });
    fs.mkdirSync(path.join(origDir, 'dep'), { recursive: true });
    fs.mkdirSync(path.join(keptDir, 'p'), { recursive: true });
    fs.writeFileSync(path.join(origDir, 'p', 'SKILL.md'), '---\nname: p\ndescription: Release parent.\n---\nBody.\n');
    fs.writeFileSync(path.join(origDir, 'dep', 'SKILL.md'), '---\nname: dep\ndescription: Unselected dep.\n---\nBody.\n');
    fs.writeFileSync(path.join(keptDir, 'p', 'SKILL.md'), '---\nname: p\ndescription: Edited parent.\ncomposes:\n  - dep\n---\nBody.\n');
    const keptCatalog = [
      { name: 'p', dir: path.join(origDir, 'p') },
      { name: 'dep', dir: path.join(origDir, 'dep') },
    ];
    const keptClosure = resolveSetClosure(keptCatalog, [keptCatalog[0]], {
      kept: [{ name: 'p', dir: path.join(keptDir, 'p') }],
      sets: { default: { description: 'd', skills: ['p'] }, extra: { description: 'e', skills: ['dep'] } },
    });
    expect(keptClosure.skills.map((s) => s.name)).toEqual(['dep', 'p']);
    expect(keptClosure.added.map((a) => a.child)).toEqual(['dep']);

    // #9: deferred optional advisories do not emit a stale warning when a later-processed skill requires the same target
    const defRoot = testDir('polish-deferred-opt');
    fs.mkdirSync(path.join(defRoot, 'aaa-opt'), { recursive: true });
    fs.mkdirSync(path.join(defRoot, 'zzz-req'), { recursive: true });
    fs.mkdirSync(path.join(defRoot, 'shared-leaf'), { recursive: true });
    fs.writeFileSync(path.join(defRoot, 'aaa-opt', 'SKILL.md'), '---\nname: aaa-opt\ndescription: Optional parent.\ncomposes:\n  - skill: shared-leaf\n    mode: optional\n---\nBody.\n');
    fs.writeFileSync(path.join(defRoot, 'zzz-req', 'SKILL.md'), '---\nname: zzz-req\ndescription: Required parent.\ncomposes:\n  - shared-leaf\n---\nBody.\n');
    fs.writeFileSync(path.join(defRoot, 'shared-leaf', 'SKILL.md'), '---\nname: shared-leaf\ndescription: Shared leaf.\n---\nBody.\n');
    const defCat = ['aaa-opt', 'zzz-req', 'shared-leaf'].map((name) => ({ name, dir: path.join(defRoot, name) }));
    const defClosure = resolveSetClosure(defCat, [defCat[0], defCat[1]], {
      sets: { default: { description: 'd', skills: ['aaa-opt', 'zzz-req'] }, leaf: { description: 'l', skills: ['shared-leaf'] } },
    });
    expect(defClosure.skills.map((s) => s.name)).toEqual(['aaa-opt', 'shared-leaf', 'zzz-req']);
    expect(defClosure.warnings.filter((w) => w.code === 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED')).toEqual([]);

    // #7 & #8: doctor honors custom config.json limits AND surfaces composes/duplicate
    const docPolRoot = testDir('polish-doctor-limits-dup');
    const docPolEnv = makeHarnessEnv(docPolRoot, 'codex');
    const docPolPaths = gskillsPaths(docPolEnv);
    fs.mkdirSync(path.join(docPolPaths.skills, 'dup-parent'), { recursive: true });
    fs.mkdirSync(path.join(docPolPaths.skills, 'deep-a'), { recursive: true });
    fs.mkdirSync(path.join(docPolPaths.skills, 'deep-b'), { recursive: true });
    fs.mkdirSync(path.join(docPolPaths.skills, 'deep-c'), { recursive: true });
    fs.writeFileSync(path.join(docPolPaths.skills, 'dup-parent', 'SKILL.md'), '---\nname: dup-parent\ndescription: Duplicate target.\ncomposes:\n  - deep-c\n  - gsk:deep-c\n---\nBody.\n');
    fs.writeFileSync(path.join(docPolPaths.skills, 'deep-a', 'SKILL.md'), '---\nname: deep-a\ndescription: Depth 2 root.\ncomposes:\n  - deep-b\n---\nBody.\n');
    fs.writeFileSync(path.join(docPolPaths.skills, 'deep-b', 'SKILL.md'), '---\nname: deep-b\ndescription: Mid.\ncomposes:\n  - deep-c\n---\nBody.\n');
    fs.writeFileSync(path.join(docPolPaths.skills, 'deep-c', 'SKILL.md'), '---\nname: deep-c\ndescription: Leaf.\n---\nBody.\n');
    fs.mkdirSync(docPolPaths.gskills, { recursive: true });
    fs.writeFileSync(
      path.join(docPolPaths.gskills, 'config.json'),
      JSON.stringify({ skills: { resolver: { compose_max_depth: 1 } } }, null, 2),
    );
    const docPolRes = checkInstalledComposeClosure(
      docPolPaths,
      { install_profile: 'standalone', resolver_state_root: docPolPaths.gskills, harnesses: { codex: { catalog: 'codex-user' } } },
      { env: docPolEnv },
    );
    expect(docPolRes.ok).toBe(false);
    expect(docPolRes.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_BLOCKED' && w.reason === 'composes/duplicate' && w.skill === 'dup-parent')).toBe(true);
    expect(docPolRes.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_BLOCKED' && w.reason === 'composes/depth' && w.skill === 'deep-a')).toBe(true);

    // #6: skills resolve emits optional_omitted when only optional branches push closure past token budget
    const optBudRoot = testDir('polish-opt-budget');
    fs.mkdirSync(path.join(optBudRoot, 'opt-parent'), { recursive: true });
    fs.mkdirSync(path.join(optBudRoot, 'huge-opt'), { recursive: true });
    fs.writeFileSync(
      path.join(optBudRoot, 'opt-parent', 'SKILL.md'),
      '---\nname: opt-parent\ndescription: Small parent with huge optional dep.\ncomposes:\n  - skill: huge-opt\n    mode: optional\n---\nSmall body.\n',
    );
    fs.writeFileSync(
      path.join(optBudRoot, 'huge-opt', 'SKILL.md'),
      '---\nname: huge-opt\ndescription: Huge optional dep.\n---\n' + 'engineering rule wording '.repeat(1200) + '\n',
    );
    const optBudRun = run(bun(), [CLI, 'skills', 'resolve', 'opt-parent', '--dir', optBudRoot, '--json'], docPolEnv);
    expect(optBudRun.status, optBudRun.out).toBe(0);
    const optBudOut = JSON.parse(optBudRun.stdout.trim());
    expect(optBudOut.status).toBe('optional_omitted');
    expect(optBudOut.within_budget).toBe(true);
    expect(optBudOut.diagnostics.some((d) => d.code === 'compose_optional_dropped')).toBe(true);

    // Pass-2 regression: real install upgrade wires kept on-disk edits into resolveSetClosure (main.mjs:1480)
    // so a locally edited parent that adds a new required composes: child pulls that child in on upgrade.
    const keptUpRoot = testDir('cli-kept-upgrade-closure');
    const keptUpEnv = makeHarnessEnv(keptUpRoot, 'codex');
    const { src: keptUpSrc } = makeComposableCheckout(keptUpRoot);
    // Initial install of base-pack only (does not include opt-extra)
    expect(install(keptUpSrc, ['--harness', 'codex', '--set', 'base-pack', '--yes'], keptUpEnv).status).toBe(0);
    const keptUpPaths = gskillsPaths(keptUpEnv);
    expect(fs.existsSync(path.join(keptUpPaths.skills, 'comp-bonus', 'SKILL.md'))).toBe(false);
    // User locally edits comp-base on disk to require comp-bonus (a skill present in catalog but unselected)
    const editedLeaf = path.join(keptUpPaths.skills, 'comp-base', 'SKILL.md');
    fs.writeFileSync(
      editedLeaf,
      '---\nname: comp-base\ndescription: Locally edited base drafting rules.\ncomposes:\n  - comp-bonus\n---\n# comp-base\n\n## Composed Skills\n\n- comp-bonus\n',
    );
    // Re-running install with --keep-mine detects the kept on-disk edit and pulls required child comp-bonus!
    const keptUp = install(keptUpSrc, ['--harness', 'codex', '--set', 'base-pack', '--keep-mine', '--yes'], keptUpEnv);
    expect(keptUp.status, keptUp.out).toBe(0);
    expect(fs.existsSync(path.join(keptUpPaths.skills, 'comp-bonus', 'SKILL.md'))).toBe(true);

    // Pass-2 regression: checkInstalledComposeClosure enforces OpenClaw harness defaults consistently even without skills.resolver in config.json
    const ocDefRoot = testDir('oc-default-limits-no-section');
    const ocDefEnv = makeHarnessEnv(ocDefRoot, 'codex');
    const ocDefPaths = gskillsPaths(ocDefEnv);
    fs.mkdirSync(path.join(ocDefPaths.skills, 'oc-a'), { recursive: true });
    fs.mkdirSync(path.join(ocDefPaths.skills, 'oc-b'), { recursive: true });
    fs.mkdirSync(path.join(ocDefPaths.skills, 'oc-c'), { recursive: true });
    fs.writeFileSync(path.join(ocDefPaths.skills, 'oc-a', 'SKILL.md'), '---\nname: oc-a\ndescription: Depth 2 parent.\ncomposes:\n  - oc-b\n---\n# A\n');
    fs.writeFileSync(path.join(ocDefPaths.skills, 'oc-b', 'SKILL.md'), '---\nname: oc-b\ndescription: Depth 1 mid.\ncomposes:\n  - oc-c\n---\n# B\n');
    fs.writeFileSync(path.join(ocDefPaths.skills, 'oc-c', 'SKILL.md'), '---\nname: oc-c\ndescription: Leaf.\n---\n# C\n');
    const ocDefRes = checkInstalledComposeClosure(
      ocDefPaths,
      { install_profile: 'standalone', resolver_state_root: ocDefPaths.gskills, harnesses: { openclaw: { mode: 'extraDirs' } } },
      { env: ocDefEnv },
    );
    expect(ocDefRes.ok).toBe(false);
    expect(ocDefRes.warnings.some((w) => w.code === 'GSKILLS_COMPOSE_BLOCKED' && w.reason === 'composes/depth')).toBe(true);

    // Mixed claude-code + openclaw host WITHOUT explicit compose_* overrides does NOT false-fail valid depth-2 chains,
    // both with no config.json AND with a real standalone config.json carrying enabled/session_token_budget/per_harness.dirs.
    const mixedDefRes = checkInstalledComposeClosure(
      ocDefPaths,
      { install_profile: 'standalone', resolver_state_root: ocDefPaths.gskills, harnesses: { 'claude-code': { mode: 'plugin' }, openclaw: { mode: 'extraDirs' } } },
      { env: ocDefEnv },
    );
    expect(mixedDefRes.ok, JSON.stringify(mixedDefRes.warnings)).toBe(true);
    fs.mkdirSync(ocDefPaths.gskills, { recursive: true });
    fs.writeFileSync(
      path.join(ocDefPaths.gskills, 'config.json'),
      JSON.stringify({ skills: { resolver: { enabled: true, session_token_budget: 4000, per_harness: { codex: { dirs: ['/tmp'] } } } } }, null, 2),
    );
    const mixedWithUnrelatedCfg = checkInstalledComposeClosure(
      ocDefPaths,
      { install_profile: 'standalone', resolver_state_root: ocDefPaths.gskills, harnesses: { 'claude-code': { mode: 'plugin' }, openclaw: { mode: 'extraDirs' } } },
      { env: ocDefEnv },
    );
    expect(mixedWithUnrelatedCfg.ok, JSON.stringify(mixedWithUnrelatedCfg.warnings)).toBe(true);

    // resolveSetClosure unions kept on-disk composes AND new release composes so neither copy drops a required child
    const unionDir = testDir('union-kept-release');
    const relParent = path.join(unionDir, 'rel-parent');
    const keptParent = path.join(unionDir, 'kept-parent');
    const childKept = path.join(unionDir, 'child-kept');
    const childRel = path.join(unionDir, 'child-rel');
    for (const d of [relParent, keptParent, childKept, childRel]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(relParent, 'SKILL.md'), '---\nname: u-parent\ndescription: Release parent.\ncomposes:\n  - child-rel\n---\nBody.\n');
    fs.writeFileSync(path.join(keptParent, 'SKILL.md'), '---\nname: u-parent\ndescription: Kept parent.\ncomposes:\n  - child-kept\n---\nBody.\n');
    fs.writeFileSync(path.join(childKept, 'SKILL.md'), '---\nname: child-kept\ndescription: Kept child.\n---\nBody.\n');
    fs.writeFileSync(path.join(childRel, 'SKILL.md'), '---\nname: child-rel\ndescription: Release child.\n---\nBody.\n');
    const uCatalog = [
      { name: 'u-parent', dir: relParent },
      { name: 'child-kept', dir: childKept },
      { name: 'child-rel', dir: childRel },
    ];
    const uClosure = resolveSetClosure(uCatalog, [uCatalog[0]], { kept: [{ name: 'u-parent', dir: keptParent }] });
    expect(uClosure.skills.map((s) => s.name).sort()).toEqual(['child-kept', 'child-rel', 'u-parent']);
  });

  test('a missing section in the person\'s own or edited child is only named, while one in an unedited child is work', () => {
    const home = testDir('compose-own-copy');
    const env = makeHarnessEnv(home, 'codex');
    const paths = gskillsPaths(env);
    const skill = (name, fm) => {
      fs.mkdirSync(path.join(paths.skills, name), { recursive: true });
      fs.writeFileSync(path.join(paths.skills, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Unit.\n' + fm + '---\n\n# My notes\n');
    };
    const children = ['own-child', 'edited-child', 'later-child', 'shipped-child'];
    for (const name of children) skill(name, '');
    skill('parent', 'composes:\n' + children.map((c) => '  - skill: ' + c + '\n    sections:\n      - "Section 1"\n').join(''));
    const state = { install_profile: 'standalone', harnesses: { codex: {} }, skills: { parent: {}, 'own-child': { base: null }, 'edited-child': { base: 'abc' }, 'shipped-child': {} } };
    const res = checkInstalledComposeClosure(paths, state, { env });
    expect(Object.fromEntries(res.warnings.map((w) => [w.child, w.advisory === true]))).toEqual({ 'own-child': true, 'edited-child': true, 'later-child': true, 'shipped-child': false });
    expect(res.ok).toBe(false);
  });
});
