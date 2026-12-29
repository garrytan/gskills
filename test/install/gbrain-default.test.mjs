import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { loadSets, setOf } from '../../lib/install/sets.mjs';
import { gskills, install, makeEnv, makeLinkedEnv, makeSource, readJson, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();
const NEW = 'fixture-extra-one';

function source(root, name, inDefault) {
  const src = makeSource(root, 'skills-v1', { name, extraSkills: ['skills-sets/' + NEW] });
  const sets = {
    default: { description: 'Every install.', skills: inDefault ? [...V1, NEW] : V1 },
    documents: { description: 'Documents.', ...(inDefault ? { without_gbrain: [NEW] } : {}), skills: inDefault ? [] : [NEW] },
  };
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets }) + '\n');
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ schema_version: 1, skills: Object.fromEntries([...V1, NEW].map((s) => [s, { brain_mode: 'none' }])) }) + '\n');
  return src;
}

const installed = (env, ...p) => path.join(env.HOME, '.gskills', 'skills', NEW, ...p);
const ok = (r) => expect(r.status, r.out).toBe(0);

describe('a skill that joins the default set for installs with GBrain', () => {
  function updated(name, { env: makeIt = makeLinkedEnv, first = [], between = () => {} } = {}) {
    const root = testDir(name);
    const env = makeIt(root);
    ok(install(source(root, 'v1', false), ['--yes', '--harness', 'codex', ...first], env));
    between(env);
    const v2 = source(root, 'v2', true);
    ok(install(v2, ['--harness', 'codex'], env));
    return { env, v2 };
  }

  test('the default set differs with and without GBrain where without_gbrain says so', () => {
    const repo = path.join(import.meta.dir, '..', '..');
    const where = (skill) => ['gbrain', 'remote', 'standalone'].map((profile) => setOf(loadSets(repo, profile), skill));
    expect(where('page-layout')).toEqual(['default', 'default', 'default']);
    expect(where('exa')).toEqual(['default', 'default', 'social-intel']);
    expect(where('code-pr')).toEqual(['coding', 'coding', 'default']);
    for (const profile of ['gbrain', 'standalone']) {
      const all = Object.values(loadSets(repo, profile)).flatMap((s) => s.skills);
      expect(all).toHaveLength(new Set(all).size);
      expect(all.sort()).toEqual(fs.readdirSync(path.join(repo, 'skills')).filter((n) => fs.existsSync(path.join(repo, 'skills', n, 'SKILL.md'))).sort());
    }
  });

  test('an existing install gets it with the update, and removing its old set keeps it', () => {
    const { env } = updated('gbrain-default-update');
    expect(fs.existsSync(installed(env, 'SKILL.md'))).toBe(true);
    ok(gskills(['remove', 'documents'], env));
    expect(fs.existsSync(installed(env, 'SKILL.md'))).toBe(true);
  });

  test('a skill turned off stays off', () => {
    const { env } = updated('gbrain-default-off', { first: ['--set', 'documents'], between: (env) => ok(gskills(['skills', 'off', NEW], env)) });
    expect(fs.existsSync(installed(env))).toBe(false);
    expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).disabled_skills).toEqual([NEW]);
  });

  test("a user's own skill of the same name is left as it is", () => {
    const mine = '---\nname: ' + NEW + '\ndescription: My own.\n---\nMine.\n';
    const own = (env) => path.join(env.HOME, '.codex', 'skills', NEW, 'SKILL.md');
    const { env } = updated('gbrain-default-own', { between: (env) => { fs.mkdirSync(path.dirname(own(env)), { recursive: true }); fs.writeFileSync(own(env), mine); } });
    expect(fs.readFileSync(own(env), 'utf8')).toBe(mine);
    expect(fs.existsSync(installed(env))).toBe(false);
  });

  test("a user's own folder in gskills' skills folder is left as it is", () => {
    const mine = '---\nname: ' + NEW + '\ndescription: My own.\n---\nMine.\n';
    const { env } = updated('gbrain-default-own-folder', { between: (env) => { fs.mkdirSync(installed(env), { recursive: true }); fs.writeFileSync(installed(env, 'SKILL.md'), mine); } });
    expect(fs.readFileSync(installed(env, 'SKILL.md'), 'utf8')).toBe(mine);
  });

  test('an install without GBrain still gets it only with its old set', () => {
    for (const [name, first, has] of [['with-set', ['--set', 'documents'], true], ['plain', [], false]]) {
      const { env, v2 } = updated('gbrain-default-standalone-' + name, { env: makeEnv, first: ['--standalone', ...first] });
      expect(fs.existsSync(installed(env))).toBe(has);
      if (!has) continue;
      ok(gskills(['remove', 'documents'], env));
      ok(install(v2, ['--harness', 'codex'], env));
      expect(fs.existsSync(installed(env))).toBe(false);
    }
  });
});
