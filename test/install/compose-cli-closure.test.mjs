import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { chooseSets, resolveSetClosure } from '../../lib/install/sets.mjs';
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
  test('chooseSets skips opt_in_only sets on fresh standalone install unless explicitly selected or --all', () => {
    const sets = {
      default: { description: 'Default.', skills: ['a'] },
      standard: { description: 'Standard.', skills: ['b'] },
      'drafting-reference': { description: 'Opt-in.', opt_in_only: true, skills: ['c'] },
    };
    const fresh = chooseSets(sets, null, { profile: 'standalone' });
    expect(fresh.names).toEqual(['default', 'standard']);
    expect(fresh.all).toBe(false);

    const explicit = chooseSets(sets, null, { profile: 'standalone', sets: ['drafting-reference'] });
    expect(explicit.names).toEqual(['default', 'drafting-reference']);

    const all = chooseSets(sets, null, { profile: 'standalone', all: true });
    expect(all.names).toEqual(['default', 'standard', 'drafting-reference']);
    expect(all.all).toBe(true);

    // Without opt_in_only, fresh standalone keeps all: true for backward compatibility.
    const legacySets = {
      default: { description: 'Default.', skills: ['a'] },
      extra: { description: 'Extra.', skills: ['b'] },
    };
    expect(chooseSets(legacySets, null, { profile: 'standalone' })).toEqual({ names: ['default', 'extra'], all: true });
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

  test('detects legacy catalog receipts without composes metadata (composes_unsupported_by_index) and maps core errors to read-only CLI errors without rollback', () => {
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

    // Read-only typed error for missing slug: zero traces, never mentions rollback.
    const missingSlug = run(bun(), [CLI, 'skills', 'resolve', 'does-not-exist', '--json'], env);
    expect(missingSlug.status).toBe(1);
    const err1 = jsonError(missingSlug);
    expect(err1.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');
    expect(err1.side_effects).toBe('none');
    expect(missingSlug.out.toLowerCase()).not.toContain('rollback');

    // Read-only typed error for nonexistent explicit --catalog on --text query: never mentions rollback.
    const missingCat = run(bun(), [CLI, 'skills', 'resolve', '--text', 'spec sheet', '--catalog', 'no-such-catalog', '--json'], env);
    expect(missingCat.status).toBe(1);
    const err2 = jsonError(missingCat);
    expect(err2.code).toBe('GSKILLS_RESOLVER_INSPECT_FAILED');
    expect(err2.side_effects).toBe('none');
    expect(missingCat.out.toLowerCase()).not.toContain('rollback');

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
});
