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

describe('skill alias resolution (crossfire -> cross-modal-eval)', () => {
  test('alias map resolves crossfire case-insensitively and never shadows a direct skill folder', () => {
    expect(SKILL_ALIASES.crossfire).toBe('cross-modal-eval');
    expect(SKILL_DISPLAY_NAMES['cross-modal-eval']).toBe('Crossfire');
    expect(skillAliasesFor('cross-modal-eval')).toEqual(['crossfire']);

    const withCanonical = new Set(['cross-modal-eval', 'qr-code']);
    expect(resolveSkillAlias('crossfire', withCanonical)).toBe('cross-modal-eval');
    expect(resolveSkillAlias('Crossfire', withCanonical)).toBe('cross-modal-eval');
    expect(resolveSkillAlias('gsk:crossfire', withCanonical)).toBe('gsk:cross-modal-eval');
    expect(resolveSkillAlias('cross-modal-eval', withCanonical)).toBe('cross-modal-eval');

    const withDirectCollision = new Set(['crossfire', 'cross-modal-eval']);
    expect(resolveSkillAlias('crossfire', withDirectCollision)).toBe('crossfire');

    const withoutCanonical = new Set(['qr-code']);
    expect(resolveSkillAlias('crossfire', withoutCanonical)).toBe('crossfire');
    expect(resolveSkillAlias('unknown-skill', withCanonical)).toBe('unknown-skill');
  });

  test('clean fresh install with --skill crossfire installs canonical cross-modal-eval once and resolves both names', () => {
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

    // Disabling via alias and re-enabling via canonical slug operate on the exact same skill
    const off = gskills(['skills', 'off', 'crossfire', '--json'], env);
    expect(off.status, off.out).toBe(0);
    expect(JSON.parse(off.stdout)).toMatchObject({ skill: 'cross-modal-eval', disabled: true, changed: true });
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval'))).toBe(false);

    const on = gskills(['skills', 'on', 'cross-modal-eval', '--json'], env);
    expect(on.status, on.out).toBe(0);
    expect(JSON.parse(on.stdout)).toMatchObject({ skill: 'cross-modal-eval', disabled: false, changed: true });
    expect(fs.existsSync(path.join(skillsDir, 'cross-modal-eval', 'SKILL.md'))).toBe(true);
  });

  test('gskills add crossfire and gskills add cross-modal-eval produce identical single-skill installs', () => {
    const a = makeIsolatedCodexEnv('alias-add-crossfire');
    const b = makeIsolatedCodexEnv('alias-add-canonical');

    // Narrowed default-only installs omit optional publishing-checks (so cross-modal-eval is not installed yet)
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
});
