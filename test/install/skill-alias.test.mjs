import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pluginSkills } from '../../lib/install/claude.mjs';
import { resolveSkillAlias, SKILL_ALIASES, SKILL_DISPLAY_NAMES, skillAliasesFor } from '../../lib/install/skills.mjs';
import { hashTree, gskillsPaths, shellQuote, treeDigest } from '../../lib/install/util.mjs';
import { ALL_HARNESS_BINS, filteredPath, gskills, install, makeEnv, readJson, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(120_000);

function makeIsolatedHarnessEnv(label, extraShims = {}) {
  const root = testDir(label);
  const shim = shimBin(root, {
    codex: 'FAKE_CODEX_VERSION=0.172.0 exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/codex.mjs')) + ' "$@"',
    ...extraShims,
  });
  for (const [name, bin] of [
    ['bun', process.execPath],
    ['node', whichReal('node')],
    ['git', whichReal('git')],
    ['env', whichReal('env')],
  ]) {
    if (!fs.existsSync(path.join(shim, name)) && bin) {
      fs.symlinkSync(bin, path.join(shim, name));
    }
  }
  const env = makeEnv(root, {
    PATH: shim + ':' + filteredPath(process.env.PATH || '', ALL_HARNESS_BINS),
  });
  return { root, env };
}

function makeIsolatedCodexEnv(label) {
  return makeIsolatedHarnessEnv(label);
}

function makeIsolatedClaudeEnv(label) {
  const claudeStandin = path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs');
  return makeIsolatedHarnessEnv(label, {
    claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(claudeStandin) + ' "$@"',
  });
}

function writeMinimalSkill(dir, name, extraFrontmatter = '') {
  const skillDir = path.join(dir, name);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: ' + name + '\ndescription: Synthetic fixture for ' + name + '.\n' + extraFrontmatter + '---\n\n# ' + name + '\n',
  );
  return skillDir;
}

describe('skill alias resolution (crossfire -> cross-modal-eval)', () => {
  test('alias map resolves crossfire case-insensitively and preserves direct collisions across case, arrays, and namespaces', () => {
    expect(SKILL_ALIASES.crossfire).toBe('cross-modal-eval');
    expect(SKILL_DISPLAY_NAMES['cross-modal-eval']).toBe('Crossfire');
    expect(skillAliasesFor('cross-modal-eval')).toEqual(['crossfire']);

    const withCanonical = new Set(['cross-modal-eval', 'qr-code']);
    expect(resolveSkillAlias('crossfire', withCanonical)).toBe('cross-modal-eval');
    expect(resolveSkillAlias('Crossfire', withCanonical)).toBe('cross-modal-eval');
    expect(resolveSkillAlias('cross-modal-eval', withCanonical)).toBe('cross-modal-eval');

    // Bare-only catalog leaves gsk:-namespaced alias untouched so bare-only callers keep exact input errors
    expect(resolveSkillAlias('gsk:crossfire', withCanonical)).toBe('gsk:crossfire');

    // Array catalogs iterate values rather than numeric indices
    expect(resolveSkillAlias('crossfire', ['cross-modal-eval', 'qr-code'])).toBe('cross-modal-eval');
    expect(resolveSkillAlias('Crossfire', ['crossfire', 'cross-modal-eval'])).toBe('Crossfire');

    // Claude Code gsk:-namespaced catalogs resolve both bare and gsk:-prefixed aliases and normalize GSK:
    const withNamespacedCanonical = new Set(['gsk:cross-modal-eval']);
    expect(resolveSkillAlias('crossfire', withNamespacedCanonical)).toBe('gsk:cross-modal-eval');
    expect(resolveSkillAlias('Crossfire', withNamespacedCanonical)).toBe('gsk:cross-modal-eval');
    expect(resolveSkillAlias('gsk:crossfire', withNamespacedCanonical)).toBe('gsk:cross-modal-eval');
    expect(resolveSkillAlias('GSK:crossfire', withNamespacedCanonical)).toBe('gsk:cross-modal-eval');
    expect(resolveSkillAlias('GSK:crossfire')).toBe('gsk:cross-modal-eval');

    const withDirectCollision = new Set(['crossfire', 'cross-modal-eval']);
    expect(resolveSkillAlias('crossfire', withDirectCollision)).toBe('crossfire');
    expect(resolveSkillAlias('Crossfire', withDirectCollision)).toBe('Crossfire');
    expect(resolveSkillAlias('gsk:crossfire', withDirectCollision)).toBe('gsk:crossfire');

    const withNamespacedCollision = new Set(['gsk:crossfire', 'gsk:cross-modal-eval']);
    expect(resolveSkillAlias('gsk:crossfire', withNamespacedCollision)).toBe('gsk:crossfire');
    expect(resolveSkillAlias('crossfire', withNamespacedCollision)).toBe('crossfire');
    expect(resolveSkillAlias('Crossfire', withNamespacedCollision)).toBe('Crossfire');
    expect(resolveSkillAlias('Crossfire', new Set(['gsk:crossfire', 'cross-modal-eval']))).toBe('Crossfire');

    // Non-gsk namespaces are never rewritten
    expect(resolveSkillAlias('user:crossfire', withCanonical)).toBe('user:crossfire');
    expect(resolveSkillAlias('user:crossfire')).toBe('user:crossfire');

    // Works with Map catalogs too (as validation.skills passes)
    const mapCollision = new Map([['crossfire', {}], ['cross-modal-eval', {}]]);
    expect(resolveSkillAlias('Crossfire', mapCollision)).toBe('Crossfire');
    const mapNamespaced = new Map([['gsk:cross-modal-eval', {}]]);
    expect(resolveSkillAlias('crossfire', mapNamespaced)).toBe('gsk:cross-modal-eval');

    const withoutCanonical = new Set(['qr-code']);
    expect(resolveSkillAlias('crossfire', withoutCanonical)).toBe('crossfire');
    expect(resolveSkillAlias('gsk:crossfire', withoutCanonical)).toBe('gsk:crossfire');
    expect(resolveSkillAlias('unknown-skill', withCanonical)).toBe('unknown-skill');
  });

  test('clean fresh install with --skill crossfire installs canonical cross-modal-eval once, resolves both names, and handles off/on and negative paths', () => {
    const { env } = makeIsolatedCodexEnv('alias-fresh-install');
    const r = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'crossfire,cross-modal-eval'],
      env,
    );
    expect(r.status, r.out).toBe(0);

    const skillsDir = path.join(env.HOME, '.gskills', 'skills');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDir, 'crossfire'))).toBe(false);

    const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
    expect(Object.hasOwn(state.skills, 'cross-modal-eval')).toBe(true);
    expect(Object.hasOwn(state.skills, 'crossfire')).toBe(false);
    expect(state.explicit_skills).toEqual(['cross-modal-eval']);

    // Doctor confirms clean receipt integrity with zero duplicates
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status, doc.out).toBe(0);

    // Direct skill lookup via both alias and canonical slug
    const byAlias = gskills(['skills', 'resolve', 'crossfire', '--json'], env);
    const byCanonical = gskills(['skills', 'resolve', 'cross-modal-eval', '--json'], env);
    expect(byAlias.status, byAlias.out).toBe(0);
    expect(byCanonical.status, byCanonical.out).toBe(0);
    const aliasJson = JSON.parse(byAlias.stdout);
    const canonJson = JSON.parse(byCanonical.stdout);
    expect(aliasJson.skill).toBe('cross-modal-eval');
    expect(canonJson.skill).toBe('cross-modal-eval');
    expect(aliasJson.path).toBe(canonJson.path);

    // Tree and resolve lookup via bare alias, gsk:-prefixed alias, and canonical slug on bare catalog
    const byGskAlias = gskills(['skills', 'resolve', 'gsk:crossfire', '--json'], env);
    expect(byGskAlias.status, byGskAlias.out).toBe(0);
    expect(JSON.parse(byGskAlias.stdout).skill).toBe('cross-modal-eval');

    const treeAlias = gskills(['skills', 'tree', 'crossfire', '--json'], env);
    const treeGskAlias = gskills(['skills', 'tree', 'gsk:crossfire', '--json'], env);
    const treeCanon = gskills(['skills', 'tree', 'cross-modal-eval', '--json'], env);
    expect(treeAlias.status, treeAlias.out).toBe(0);
    expect(treeGskAlias.status, treeGskAlias.out).toBe(0);
    expect(treeCanon.status, treeCanon.out).toBe(0);
    expect(JSON.parse(treeAlias.stdout).skill).toBe('cross-modal-eval');
    expect(JSON.parse(treeGskAlias.stdout).skill).toBe('cross-modal-eval');
    expect(JSON.parse(treeCanon.stdout).skill).toBe('cross-modal-eval');

    // Offline prompt routing on the freshly installed catalog
    for (const prompt of ['Crossfire this', 'run crossfire on this plan', 'cross-modal-eval', 'multi-model eval']) {
      const res = gskills(['skills', 'resolve', '--text', prompt, '--explain-target', 'crossfire', '--json'], env);
      expect(res.status, res.out).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.suggestions.map((s) => s.id)[0], prompt).toBe('cross-modal-eval');
      expect(parsed.explain?.target).toBe('cross-modal-eval');
      expect(parsed.explain?.indexed).toBe(true);
    }

    const neg = gskills(['skills', 'resolve', '--text', 'caught in the crossfire', '--json'], env);
    expect(neg.status, neg.out).toBe(0);
    const negParsed = JSON.parse(neg.stdout);
    expect(negParsed.suggestions.map((s) => s.id)).not.toContain('cross-modal-eval');

    // Disabling and re-enabling via alias both operate on cross-modal-eval
    const off = gskills(['skills', 'off', 'crossfire', '--json'], env);
    expect(off.status, off.out).toBe(0);
    expect(JSON.parse(off.stdout)).toMatchObject({ skill: 'cross-modal-eval', disabled: true, changed: true });
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval'))).toBe(false);

    const onByAlias = gskills(['skills', 'on', 'crossfire', '--json'], env);
    expect(onByAlias.status, onByAlias.out).toBe(0);
    expect(JSON.parse(onByAlias.stdout)).toMatchObject({ skill: 'cross-modal-eval', disabled: false, changed: true });
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);

    // Negative paths: remove stays set-only and unsafe slugs are rejected
    const badRemove = gskills(['remove', 'crossfire', '--json'], env);
    expect(badRemove.status).not.toBe(0);
    expect(badRemove.out).toContain('GSKILLS_USAGE');

    const badSlug = gskills(['skills', 'off', '../crossfire', '--json'], env);
    expect(badSlug.status).not.toBe(0);
    expect(badSlug.out).toContain('GSKILLS_USAGE');
  });

  test('--take-upstream-skill crossfire rejects unedited, respects local crossfire collisions, and replaces edited cross-modal-eval', () => {
    const { env } = makeIsolatedCodexEnv('alias-take-upstream');
    const base = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'crossfire'],
      env,
    );
    expect(base.status, base.out).toBe(0);

    // Namespaced --skill gsk:crossfire is rejected with the exact user input on bare-only install catalogs
    const badNsSkill = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'gsk:crossfire'],
      env,
    );
    expect(badNsSkill.status).not.toBe(0);
    expect(badNsSkill.out).toContain('Unknown skill: gsk:crossfire.');

    // Unedited skill is rejected
    const uneditedTake = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'crossfire', '--take-upstream-skill', 'crossfire'],
      env,
    );
    expect(uneditedTake.status).not.toBe(0);
    expect(uneditedTake.out).toContain('GSKILLS_USAGE');

    // Local edit to cross-modal-eval is preserved if a local crossfire folder exists
    const skillsDir = path.join(env.HOME, '.gskills', 'skills');
    const installedSkillMd = path.join(skillsDir, 'cross-modal-eval', 'SKILL.md');
    const origContent = fs.readFileSync(installedSkillMd, 'utf8');
    const editedContent = origContent + '\n<!-- local edit -->\n';
    fs.writeFileSync(installedSkillMd, editedContent);
    writeMinimalSkill(skillsDir, 'crossfire');
    const collidingTake = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'cross-modal-eval', '--take-upstream-skill', 'crossfire'],
      env,
    );
    expect(collidingTake.status).not.toBe(0);
    expect(collidingTake.out).toContain('GSKILLS_USAGE');
    expect(fs.readFileSync(installedSkillMd, 'utf8')).toBe(editedContent);
    fs.rmSync(path.join(skillsDir, 'crossfire'), { recursive: true, force: true });

    // Without a colliding local crossfire skill, --take-upstream-skill crossfire replaces edited cross-modal-eval
    const editedTake = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'crossfire', '--take-upstream-skill', 'crossfire'],
      env,
    );
    expect(editedTake.status, editedTake.out).toBe(0);
    expect(fs.readFileSync(installedSkillMd, 'utf8')).toBe(origContent);
  });

  test('Claude Code gsk:-namespaced catalog resolves bare crossfire, gsk:crossfire, and GSK:crossfire across resolve, tree, and --explain-target', () => {
    const { env } = makeIsolatedClaudeEnv('alias-claude-namespaced');
    const base = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'claude-code', '--set', 'default', '--skill', 'crossfire'],
      env,
    );
    expect(base.status, base.out).toBe(0);

    for (const slug of ['crossfire', 'Crossfire', 'gsk:crossfire', 'GSK:crossfire']) {
      const res = gskills(['skills', 'resolve', slug, '--catalog', 'claude-code-plugins', '--json'], env);
      expect(res.status, slug + ': ' + res.out).toBe(0);
      expect(JSON.parse(res.stdout).skill, slug).toBe('gsk:cross-modal-eval');

      const tree = gskills(['skills', 'tree', slug, '--catalog', 'claude-code-plugins', '--json'], env);
      expect(tree.status, slug + ': ' + tree.out).toBe(0);
      expect(JSON.parse(tree.stdout).skill, slug).toBe('gsk:cross-modal-eval');

      const promptRes = gskills(
        ['skills', 'resolve', '--catalog', 'claude-code-plugins', '--text', 'Crossfire this', '--explain-target', slug, '--json'],
        env,
      );
      expect(promptRes.status, slug + ': ' + promptRes.out).toBe(0);
      const parsed = JSON.parse(promptRes.stdout);
      expect(parsed.explain?.target, slug).toBe('gsk:cross-modal-eval');
      expect(parsed.explain?.indexed, slug).toBe(true);
    }

    // Stale catalog where state.disabled_skills holds bare cross-modal-eval must still pick gsk:cross-modal-eval
    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const st = readJson(statePath);
    st.disabled_skills = ['cross-modal-eval'];
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n');
    const staleExplain = gskills(
      ['skills', 'resolve', '--catalog', 'claude-code-plugins', '--text', 'Crossfire this', '--explain-target', 'crossfire', '--json'],
      env,
    );
    expect(staleExplain.status, staleExplain.out).toBe(0);
    expect(JSON.parse(staleExplain.stdout).explain).toMatchObject({
      target: 'gsk:cross-modal-eval',
      indexed: true,
    });
  });

  test('gskills add crossfire and gskills add cross-modal-eval produce identical single-skill installs', () => {
    const a = makeIsolatedCodexEnv('alias-add-crossfire');
    const b = makeIsolatedCodexEnv('alias-add-canonical');

    for (const machine of [a, b]) {
      const base = install(REPO, ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default'], machine.env);
      expect(base.status, base.out).toBe(0);
      expect(fs.existsSync(path.join(machine.env.HOME, '.gskills', 'skills', 'cross-modal-eval'))).toBe(false);
    }

    const addAlias = gskills(['add', 'crossfire', '--yes'], a.env);
    const addCanon = gskills(['add', 'cross-modal-eval', '--yes'], b.env);
    expect(addAlias.status, addAlias.out).toBe(0);
    expect(addCanon.status, addCanon.out).toBe(0);

    const dirA = path.join(a.env.HOME, '.gskills', 'skills', 'cross-modal-eval');
    const dirB = path.join(b.env.HOME, '.gskills', 'skills', 'cross-modal-eval');
    expect(fs.existsSync(path.join(dirA, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(dirB, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(a.env.HOME, '.gskills', 'skills', 'crossfire'))).toBe(false);
    expect(fs.existsSync(path.join(b.env.HOME, '.gskills', 'skills', 'crossfire'))).toBe(false);
    expect(treeDigest(hashTree(dirA))).toBe(treeDigest(hashTree(dirB)));

    const stateA = readJson(path.join(a.env.HOME, '.gskills', 'state.json'));
    const stateB = readJson(path.join(b.env.HOME, '.gskills', 'state.json'));
    expect(Object.keys(stateA.skills).sort()).toEqual(Object.keys(stateB.skills).sort());
    expect(stateA.explicit_skills).toEqual(['cross-modal-eval']);
    expect(stateB.explicit_skills).toEqual(['cross-modal-eval']);
  });

  test('direct crossfire skills and sets are never shadowed across resolve, --explain-target, skills off, and gskills add', () => {
    const { root, env } = makeIsolatedCodexEnv('alias-collision-guards');
    const base = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'cross-modal-eval'],
      env,
    );
    expect(base.status, base.out).toBe(0);

    // 1. skills resolve <slug> with --dir containing both crossfire and cross-modal-eval must not shadow crossfire on mixed case
    const bothDir = path.join(root, 'both-skills');
    writeMinimalSkill(bothDir, 'crossfire');
    writeMinimalSkill(bothDir, 'cross-modal-eval');
    const mixedResolve = gskills(['skills', 'resolve', 'Crossfire', '--dir', bothDir, '--json'], env);
    expect(mixedResolve.status).not.toBe(0);
    expect(mixedResolve.out).toContain('GSKILLS_COMPOSE_NOT_FOUND');

    // Missing canonical when resolving crossfire returns GSKILLS_COMPOSE_NOT_FOUND
    const emptyDir = path.join(root, 'only-other');
    writeMinimalSkill(emptyDir, 'other-skill');
    const missingCanon = gskills(['skills', 'resolve', 'crossfire', '--dir', emptyDir, '--json'], env);
    expect(missingCanon.status).not.toBe(0);
    expect(missingCanon.out).toContain('GSKILLS_COMPOSE_NOT_FOUND');

    // 2. --explain-target preserves skip_reason for skipped canonical AND never overwrites a skipped or mixed-case direct crossfire
    const skippedCanonDir = path.join(root, 'skipped-canon');
    writeMinimalSkill(skippedCanonDir, 'other-skill');
    writeMinimalSkill(skippedCanonDir, 'cross-modal-eval', 'disable-model-invocation: true\n');
    const explainSkippedCanon = gskills(
      ['skills', 'resolve', '--dir', skippedCanonDir, '--text', 'other-skill', '--explain-target', 'crossfire', '--json'],
      env,
    );
    expect(explainSkippedCanon.status, explainSkippedCanon.out).toBe(0);
    expect(JSON.parse(explainSkippedCanon.stdout).explain).toMatchObject({
      target: 'cross-modal-eval',
      indexed: false,
      skip_reason: 'not_model_invocable',
    });

    const skippedDirectDir = path.join(root, 'skipped-direct');
    writeMinimalSkill(skippedDirectDir, 'crossfire', 'disable-model-invocation: true\n');
    writeMinimalSkill(skippedDirectDir, 'cross-modal-eval');
    const explainSkippedDirect = gskills(
      ['skills', 'resolve', '--dir', skippedDirectDir, '--text', 'cross-modal-eval', '--explain-target', 'crossfire', '--json'],
      env,
    );
    expect(explainSkippedDirect.status, explainSkippedDirect.out).toBe(0);
    expect(JSON.parse(explainSkippedDirect.stdout).explain).toMatchObject({
      target: 'crossfire',
      indexed: false,
      skip_reason: 'not_model_invocable',
    });

    const explainSkippedMixed = gskills(
      ['skills', 'resolve', '--dir', skippedDirectDir, '--text', 'cross-modal-eval', '--explain-target', 'Crossfire', '--json'],
      env,
    );
    expect(explainSkippedMixed.status, explainSkippedMixed.out).toBe(0);
    expect(JSON.parse(explainSkippedMixed.stdout).explain?.target).toBe('Crossfire');

    // Mixed-case indexed Crossfire must block --explain-target crossfire / CROSSFIRE from aliasing to cross-modal-eval
    const mixedCaseIndexedDir = path.join(root, 'mixed-case-indexed');
    writeMinimalSkill(mixedCaseIndexedDir, 'Crossfire');
    writeMinimalSkill(mixedCaseIndexedDir, 'cross-modal-eval');
    for (const target of ['crossfire', 'CROSSFIRE']) {
      const explainMixed = gskills(
        ['skills', 'resolve', '--dir', mixedCaseIndexedDir, '--text', 'cross-modal-eval', '--explain-target', target, '--json'],
        env,
      );
      expect(explainMixed.status, target + ': ' + explainMixed.out).toBe(0);
      expect(JSON.parse(explainMixed.stdout).explain?.target, target).toBe(target);
    }

    // 3. skills off collision guards: mixed-case folder, dangling symlink, Grok Bot skipped/installed, OpenClaw workspace, Claude plugin, and app/skills
    const skillsDir = path.join(env.HOME, '.gskills', 'skills');
    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const origStateText = fs.readFileSync(statePath, 'utf8');

    const expectOffNotInstalled = (res) => {
      expect(res.status, res.out).not.toBe(0);
      const err = JSON.parse(res.out).error;
      expect(err?.code).toBe('GSKILLS_USAGE');
      expect(err?.message).toContain('Skill "crossfire" is not installed.');
      expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);
    };

    // 3a. Mixed-case directory at paths.skills/Crossfire blocks lowercase skills off crossfire
    writeMinimalSkill(skillsDir, 'Crossfire');
    expectOffNotInstalled(gskills(['skills', 'off', 'crossfire', '--json'], env));
    fs.rmSync(path.join(skillsDir, 'Crossfire'), { recursive: true, force: true });

    // 3b. Dangling symlink at paths.skills/crossfire blocks skills off Crossfire without touching cross-modal-eval
    fs.symlinkSync(path.join(root, 'does-not-exist'), path.join(skillsDir, 'crossfire'));
    const offDangling = gskills(['skills', 'off', 'Crossfire', '--json'], env);
    expect(offDangling.status).not.toBe(0);
    expect(offDangling.out).toContain('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);
    fs.unlinkSync(path.join(skillsDir, 'crossfire'));

    // 3c. Grok Bot skipped workflow blocks skills off crossfire
    const gbWorkflows = path.join(root, 'grok-workflows');
    writeMinimalSkill(gbWorkflows, 'crossfire');
    const stGrok = JSON.parse(origStateText);
    stGrok.harnesses['grok-bot'] = {
      workflows_dir: gbWorkflows,
      installed: {},
      skipped: { crossfire: 'preexisting' },
    };
    fs.writeFileSync(statePath, JSON.stringify(stGrok, null, 2) + '\n');
    expectOffNotInstalled(gskills(['skills', 'off', 'crossfire', '--json'], env));

    // 3d. OpenClaw workspace_skills and ocWs/skills/crossfire block skills off crossfire
    const ocWs = path.join(root, 'openclaw-ws');
    writeMinimalSkill(path.join(ocWs, 'skills'), 'crossfire');
    const stOc = JSON.parse(origStateText);
    stOc.harnesses.openclaw = {
      standalone_workspace: ocWs,
      workspace_skills: ['crossfire'],
    };
    fs.writeFileSync(statePath, JSON.stringify(stOc, null, 2) + '\n');
    expectOffNotInstalled(gskills(['skills', 'off', 'crossfire', '--json'], env));

    // 3e. Claude plugin directory entry blocks skills off crossfire
    fs.writeFileSync(statePath, origStateText);
    const claudePlugDir = pluginSkills(gskillsPaths(env));
    writeMinimalSkill(claudePlugDir, 'crossfire');
    expectOffNotInstalled(gskills(['skills', 'off', 'crossfire', '--json'], env));
    fs.rmSync(path.join(claudePlugDir, 'crossfire'), { recursive: true, force: true });

    // 3f. Disabled direct crossfire in state.disabled_skills blocks --explain-target crossfire and skills resolve crossfire
    const stDisabled = JSON.parse(origStateText);
    stDisabled.disabled_skills = ['crossfire'];
    fs.writeFileSync(statePath, JSON.stringify(stDisabled, null, 2) + '\n');
    const explainDisabled = gskills(
      ['skills', 'resolve', '--text', 'Crossfire this', '--explain-target', 'crossfire', '--json'],
      env,
    );
    expect(explainDisabled.status, explainDisabled.out).toBe(0);
    expect(JSON.parse(explainDisabled.stdout).explain?.target).toBe('crossfire');
    const resolveDisabled = gskills(['skills', 'resolve', 'crossfire', '--json'], env);
    expect(resolveDisabled.status).not.toBe(0);
    expect(resolveDisabled.out).toContain('GSKILLS_COMPOSE_NOT_FOUND');

    // 3g. Uninstalled direct upstream skill in app/skills/crossfire blocks skills off crossfire
    fs.writeFileSync(statePath, origStateText);
    const appDir = path.join(env.HOME, '.gskills', 'app');
    writeMinimalSkill(path.join(appDir, 'skills'), 'crossfire');
    expectOffNotInstalled(gskills(['skills', 'off', 'crossfire', '--json'], env));
  });

  test('gskills add never shadows a direct app skill or mixed-case set named Crossfire', () => {
    // Clean state with default set only (cross-modal-eval NOT installed, no grok-bot, no disabled skills)
    const { env } = makeIsolatedCodexEnv('alias-add-collision-clean');
    const base = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default'],
      env,
    );
    expect(base.status, base.out).toBe(0);

    const skillsDir = path.join(env.HOME, '.gskills', 'skills');
    const appDir = path.join(env.HOME, '.gskills', 'app');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval'))).toBe(false);

    // 1. Direct app/skills/crossfire classified in app/brain-modes.json prevents gskills add Crossfire from aliasing
    writeMinimalSkill(path.join(appDir, 'skills'), 'crossfire');
    const bmPath = path.join(appDir, 'brain-modes.json');
    const bm = readJson(bmPath);
    bm.skills.crossfire = { brain_mode: 'none' };
    fs.writeFileSync(bmPath, JSON.stringify(bm, null, 2) + '\n');

    const addMixedCollision = gskills(['add', 'Crossfire', '--yes', '--json'], env);
    expect(addMixedCollision.status).not.toBe(0);
    expect(JSON.parse(addMixedCollision.out).error?.message).toContain('no set named "Crossfire"');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval'))).toBe(false);

    // Clean up direct app/skills/crossfire before testing mixed-case set collision
    fs.rmSync(path.join(appDir, 'skills', 'crossfire'), { recursive: true, force: true });
    delete bm.skills.crossfire;
    fs.writeFileSync(bmPath, JSON.stringify(bm, null, 2) + '\n');

    // 2. Mixed-case set key 'Crossfire' in app/sets.json prevents gskills add crossfire from aliasing to cross-modal-eval
    const setsPath = path.join(appDir, 'sets.json');
    const setsJson = readJson(setsPath);
    setsJson.sets.Crossfire = { description: 'Synthetic mixed-case set', skills: ['qr-code'] };
    fs.writeFileSync(setsPath, JSON.stringify(setsJson, null, 2) + '\n');

    const addSetCollision = gskills(['add', 'crossfire', '--yes', '--json'], env);
    expect(addSetCollision.status).not.toBe(0);
    expect(JSON.parse(addSetCollision.out).error?.message).toContain('no set named "crossfire"');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval'))).toBe(false);
  });
});
