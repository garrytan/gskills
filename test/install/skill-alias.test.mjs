import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSkillAlias, SKILL_ALIASES, SKILL_DISPLAY_NAMES, skillAliasesFor } from '../../lib/install/skills.mjs';
import { hashTree, shellQuote, treeDigest } from '../../lib/install/util.mjs';
import { ALL_HARNESS_BINS, filteredPath, gskills, install, makeEnv, readJson, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(120_000);

function makeIsolatedCodexEnv(label) {
  const root = testDir(label);
  const shim = shimBin(root, {
    codex: 'FAKE_CODEX_VERSION=0.172.0 exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/codex.mjs')) + ' "$@"',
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
  test('alias map resolves crossfire case-insensitively and preserves direct collisions across case and namespaces', () => {
    expect(SKILL_ALIASES.crossfire).toBe('cross-modal-eval');
    expect(SKILL_DISPLAY_NAMES['cross-modal-eval']).toBe('Crossfire');
    expect(skillAliasesFor('cross-modal-eval')).toEqual(['crossfire']);

    const withCanonical = new Set(['cross-modal-eval', 'qr-code']);
    expect(resolveSkillAlias('crossfire', withCanonical)).toBe('cross-modal-eval');
    expect(resolveSkillAlias('Crossfire', withCanonical)).toBe('cross-modal-eval');
    expect(resolveSkillAlias('gsk:crossfire', withCanonical)).toBe('gsk:cross-modal-eval');
    expect(resolveSkillAlias('cross-modal-eval', withCanonical)).toBe('cross-modal-eval');

    const withNamespacedCanonical = new Set(['gsk:cross-modal-eval']);
    expect(resolveSkillAlias('gsk:crossfire', withNamespacedCanonical)).toBe('gsk:cross-modal-eval');

    const withDirectCollision = new Set(['crossfire', 'cross-modal-eval']);
    expect(resolveSkillAlias('crossfire', withDirectCollision)).toBe('crossfire');
    expect(resolveSkillAlias('Crossfire', withDirectCollision)).toBe('Crossfire');
    expect(resolveSkillAlias('gsk:crossfire', withDirectCollision)).toBe('gsk:crossfire');

    const withNamespacedCollision = new Set(['gsk:crossfire', 'cross-modal-eval']);
    expect(resolveSkillAlias('gsk:crossfire', withNamespacedCollision)).toBe('gsk:crossfire');

    // Non-gsk namespaces are never rewritten
    expect(resolveSkillAlias('user:crossfire', withCanonical)).toBe('user:crossfire');
    expect(resolveSkillAlias('user:crossfire')).toBe('user:crossfire');

    // Works with Map catalogs too (as validation.skills passes)
    const mapCollision = new Map([['crossfire', {}], ['cross-modal-eval', {}]]);
    expect(resolveSkillAlias('Crossfire', mapCollision)).toBe('Crossfire');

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

    // Tree lookup via both alias and canonical slug
    const treeAlias = gskills(['skills', 'tree', 'crossfire', '--json'], env);
    const treeCanon = gskills(['skills', 'tree', 'cross-modal-eval', '--json'], env);
    expect(treeAlias.status, treeAlias.out).toBe(0);
    expect(treeCanon.status, treeCanon.out).toBe(0);
    expect(JSON.parse(treeAlias.stdout).skill).toBe('cross-modal-eval');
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

    // --take-upstream-skill crossfire rejects unedited skill, then replaces locally edited cross-modal-eval
    const uneditedTake = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'crossfire', '--take-upstream-skill', 'crossfire'],
      env,
    );
    expect(uneditedTake.status).not.toBe(0);
    expect(uneditedTake.out).toContain('GSKILLS_USAGE');

    const installedSkillMd = path.join(skillsDir, 'cross-modal-eval', 'SKILL.md');
    const origContent = fs.readFileSync(installedSkillMd, 'utf8');
    fs.writeFileSync(installedSkillMd, origContent + '\n<!-- local edit -->\n');
    const editedTake = install(
      REPO,
      ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default', '--skill', 'crossfire', '--take-upstream-skill', 'crossfire'],
      env,
    );
    expect(editedTake.status, editedTake.out).toBe(0);
    expect(fs.readFileSync(installedSkillMd, 'utf8')).toBe(origContent);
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

  test('direct crossfire skills are never shadowed by mixed-case skills off, add, resolve, or --explain-target diagnostics', () => {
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

    // 2. --explain-target preserves skip_reason for skipped canonical AND never overwrites a skipped direct crossfire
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

    // 3. skills off Crossfire when direct paths.skills/crossfire exists must not disable cross-modal-eval
    const skillsDir = path.join(env.HOME, '.gskills', 'skills');
    writeMinimalSkill(skillsDir, 'crossfire');
    const offMixed = gskills(['skills', 'off', 'Crossfire', '--json'], env);
    expect(offMixed.status).not.toBe(0);
    expect(offMixed.out).toContain('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);
    fs.rmSync(path.join(skillsDir, 'crossfire'), { recursive: true, force: true });

    // 4. Grok Bot-only direct crossfire tracked in state must not alias to cross-modal-eval
    const statePath = path.join(env.HOME, '.gskills', 'state.json');
    const st = readJson(statePath);
    const gbWorkflows = path.join(root, 'grok-workflows');
    writeMinimalSkill(gbWorkflows, 'crossfire');
    st.harnesses['grok-bot'] = {
      workflows_dir: gbWorkflows,
      installed: {
        crossfire: { digest: treeDigest(hashTree(path.join(gbWorkflows, 'crossfire'))) },
      },
    };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2) + '\n');
    const offGrokDirect = gskills(['skills', 'off', 'Crossfire', '--json'], env);
    expect(offGrokDirect.status).not.toBe(0);
    expect(offGrokDirect.out).toContain('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);

    // 5. gskills add Crossfire with direct APP/skills/crossfire must not install cross-modal-eval
    const appDir = path.join(env.HOME, '.gskills', 'app');
    writeMinimalSkill(path.join(appDir, 'skills'), 'crossfire');
    const offCanonFirst = gskills(['skills', 'off', 'cross-modal-eval', '--json'], env);
    expect(offCanonFirst.status, offCanonFirst.out).toBe(0);
    const addMixedCollision = gskills(['add', 'Crossfire', '--yes', '--json'], env);
    expect(addMixedCollision.status).not.toBe(0);
    expect(addMixedCollision.out).toContain('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval'))).toBe(false);
  });
});
