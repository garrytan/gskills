import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { keptLine } from '../../lib/install/sets.mjs';
import { commitAll, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();

// A release whose sets.json lists skills-v1 in the default set and moves the
// skills named in optional sets out of it (an optional set wins over default),
// with fixture-extra-one in a "reading" set unless the caller says otherwise
// (reading: undefined leaves the set out).
// bump changes a skill's text so the release carries a new version of it, and
// drop leaves a skill out of the catalog.
function release(root, name, optional, { bump = [], drop = [] } = {}) {
  optional = { reading: ['fixture-extra-one'], ...optional };
  const src = makeSource(root, 'skills-v1', { name, extraSkills: ['skills-sets/fixture-extra-one'] });
  for (const s of bump) fs.appendFileSync(path.join(src, 'skills', s, 'SKILL.md'), '\nVersion ' + name + '.\n');
  for (const s of drop) fs.rmSync(path.join(src, 'skills', s), { recursive: true });
  const sets = { default: { description: 'Every install.', skills: V1.filter((s) => !drop.includes(s)) }, ...Object.fromEntries(Object.entries(optional).filter(([, v]) => v).map(([k, v]) => [k, { description: 'Optional set ' + k + '.', skills: v }])) };
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets }, null, 2) + '\n');
  return src;
}

const home = (env, ...p) => path.join(env.HOME, '.gskills', ...p);
const installed = (env) => fs.readdirSync(home(env, 'skills')).filter((n) => n !== 'conventions').sort();
const state = (env) => readJson(home(env, 'state.json'));
const json = (r, key) => JSON.parse(r.stdout.trim().split('\n').pop())[key];

for (const h of ['claude-code', 'codex']) {
  describe('a skill that leaves the default set, on ' + h, () => {
    test('stays on an install that has it: unedited is updated, edited keeps its edits, another source\'s copy is left alone', () => {
      const root = testDir(h + '-keep');
      const env = makeEnv(root);
      const v1 = release(root, 'v1', { reading: ['fixture-extra-one'] });
      expect(install(v1, ['--yes', '--harness', h], env).status).toBe(0);
      const edited = home(env, 'skills', 'fixture-meeting-prep', 'SKILL.md');
      expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
      fs.appendFileSync(edited, '\nMy own note.\n');
      const own = path.join(env.HOME, h === 'claude-code' ? '.claude' : '.agents', 'skills', 'fixture-recall-first');
      fs.mkdirSync(own, { recursive: true });
      fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: fixture-recall-first\ndescription: The user\'s own copy.\n---\n');

      const moved = ['fixture-plain-helper', 'fixture-meeting-prep', 'fixture-recall-first'];
      const v2 = release(root, 'v2', { reading: ['fixture-extra-one'], research: moved }, { bump: ['fixture-plain-helper', 'fixture-meeting-prep'] });
      const ask = install(v2, ['--harness', h, '--json'], env);
      expect(ask.status).toBe(3);
      expect(jsonError(ask).code).toBe('GSKILLS_UPGRADE_CONFLICT');
      expect(jsonError(ask).message).toContain('"fixture-meeting-prep"');
      expect(jsonError(ask).message).not.toContain('in a set being removed');

      const up = install(v2, ['--harness', h, '--keep-mine'], env);
      expect(up.status, up.out).toBe(0);
      const move = { from: 'default', to: 'research', release: null };
      expect(up.stdout).toContain(keptLine('fixture-plain-helper', move));
      expect(up.stdout).toContain(keptLine('fixture-meeting-prep', move));
      expect(up.stdout).toContain('Kept "fixture-plain-helper": it moved from the default set to the "research" set in this release. It stays installed and keeps getting updates. To remove it: gskills remove research. To adopt the set: gskills add research.');
      expect(up.stdout).not.toContain('Kept "fixture-recall-first"');
      expect(up.stdout).toContain('Skipping "fixture-recall-first"');
      expect(installed(env)).toEqual(V1.filter((s) => s !== 'fixture-recall-first'));
      expect(fs.readFileSync(home(env, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Version v2.');
      expect(fs.readFileSync(edited, 'utf8')).toContain('My own note.');
      expect(fs.readFileSync(edited, 'utf8')).not.toContain('Version v2.');
      expect(fs.readFileSync(path.join(own, 'SKILL.md'), 'utf8')).toContain('The user\'s own copy.');
      expect(fs.existsSync(home(env, 'set-aside', 'fixture-recall-first', 'SKILL.md'))).toBe(true);

      const st = state(env);
      expect(st.sets).toEqual(['default']);
      expect(st.skills['fixture-plain-helper']).toMatchObject({ set: 'default', kept_after_move: move });
      expect(st.skills['fixture-meeting-prep']).toMatchObject({ set: 'default', kept_after_move: move });
      expect(st.skills['fixture-save-learnings'].set).toBe('default');
      expect(st.skills['fixture-save-learnings'].kept_after_move).toBeUndefined();
      const receipt = readJson(home(env, 'install-receipt.json'));
      expect(receipt.skills['fixture-plain-helper']).toMatchObject({ set: 'research', status: 'installed', kept_after_move: move });
      expect(receipt.skills['fixture-meeting-prep']).toMatchObject({ set: 'research', status: 'kept', kept_after_move: move });
      expect(receipt.skills['fixture-recall-first']).toMatchObject({ status: 'skipped' });

      const doc = gskills(['doctor', '--json'], env);
      expect(doc.status, doc.out).toBe(0);
      const d = json(doc, 'doctor');
      expect(d.status).toBe('ok');
      expect(d.skills.find((s) => s.name === 'fixture-plain-helper')).toMatchObject({ outcome: 'ok', kept_after_move: move });
      expect(d.skills.find((s) => s.name === 'fixture-meeting-prep')).toMatchObject({ outcome: 'edit_retained', kept_after_move: move });
      expect(d.skills.some((s) => s.outcome === 'unknown')).toBe(false);
      const text = gskills(['doctor'], env);
      expect(text.stdout).toContain('fixture-plain-helper: ok, kept after it moved to the "research" set.');
      expect(text.stdout).toContain('kept after it moved to the "research" set');

      const off = { ...env, GSKILLS_UPDATE_CHECK: 'off' };
      expect(json(gskills(['updates', '--json'], off), 'updates').kept_after_move).toEqual([{ name: 'fixture-meeting-prep', ...move }, { name: 'fixture-plain-helper', ...move }]);
      expect(gskills(['updates'], off).stdout).toContain('Kept "fixture-plain-helper": it moved from the default set to the "research" set in an earlier release.');

      const again = install(v2, ['--harness', h, '--keep-mine'], env);
      expect(again.status, again.out).toBe(0);
      expect(again.stdout).not.toContain('Kept "');
      expect(state(env).skills['fixture-plain-helper'].kept_after_move).toEqual(move);

      const un = gskills(['uninstall', '--yes'], env);
      expect(un.status, un.out).toBe(0);
      expect(fs.existsSync(home(env, 'skills'))).toBe(false);
      const [kept] = fs.readdirSync(env.HOME).filter((n) => n.startsWith('gskills-kept-'));
      expect(fs.readdirSync(path.join(env.HOME, kept, 'skills'))).toEqual(['fixture-meeting-prep']);
      expect(fs.readFileSync(path.join(own, 'SKILL.md'), 'utf8')).toContain('The user\'s own copy.');
    });
  });
}

describe('kept skills across later releases and set changes', () => {
  const h = 'codex';

  test('a kept skill whose set changes again stays kept and follows the new set; removing that set removes it', () => {
    const root = testDir('keep-again');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', {}), ['--yes', '--harness', h], env).status).toBe(0);
    expect(install(release(root, 'v2', { research: ['fixture-plain-helper'] }), ['--harness', h], env).status).toBe(0);
    const src3 = release(root, 'v3', { research: [], travel: ['fixture-plain-helper'] }, { bump: ['fixture-plain-helper'] });
    const commit = commitAll(src3);
    const v3 = install(src3, ['--harness', h], env);
    expect(v3.status, v3.out).toBe(0);
    expect(v3.stdout).toContain('Kept "fixture-plain-helper": it moved from the default set to the "travel" set in this release.');
    expect(state(env).skills['fixture-plain-helper']).toMatchObject({ set: 'default', kept_after_move: { from: 'default', to: 'travel', release: commit } });
    expect(gskills(['updates'], { ...env, GSKILLS_UPDATE_CHECK: 'off' }).stdout).toContain('to the "travel" set in commit ' + commit.slice(0, 12) + '.');
    expect(fs.readFileSync(home(env, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Version v3.');

    const rm = gskills(['remove', 'travel'], env);
    expect(rm.status, rm.out).toBe(0);
    expect(installed(env)).toEqual(V1.filter((s) => s !== 'fixture-plain-helper'));
    expect(state(env).skills['fixture-plain-helper']).toBeUndefined();
  });

  test('an edited kept skill is offered a drop only when its new set is removed', () => {
    const root = testDir('keep-drop');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', {}), ['--yes', '--harness', h], env).status).toBe(0);
    fs.appendFileSync(home(env, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nMy own note.\n');
    expect(install(release(root, 'v2', { research: ['fixture-plain-helper'] }), ['--harness', h], env).status).toBe(0);
    const rm = gskills(['remove', 'research', '--json'], env);
    expect(rm.status).toBe(3);
    expect(jsonError(rm).message).toContain('in a set being removed');
    expect(gskills(['remove', 'research', '--take-upstream'], env).status).toBe(0);
    expect(installed(env)).not.toContain('fixture-plain-helper');
  });

  test('adding the new set adopts a kept skill and clears the mark', () => {
    const root = testDir('keep-adopt');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', {}), ['--yes', '--harness', h], env).status).toBe(0);
    expect(install(release(root, 'v2', { research: ['fixture-plain-helper'] }), ['--harness', h], env).status).toBe(0);
    const add = gskills(['add', 'research'], env);
    expect(add.status, add.out).toBe(0);
    expect(add.stdout).not.toContain('Kept "');
    const rec = state(env).skills['fixture-plain-helper'];
    expect(rec.set).toBe('research');
    expect(rec.kept_after_move).toBeUndefined();
    expect(state(env).sets).toEqual(['default', 'research']);
  });

  test('removing the set a skill was installed with still removes it after the skill moved', () => {
    const root = testDir('keep-installed-set');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', { reading: ['fixture-extra-one'] }), ['--yes', '--harness', h, '--set', 'reading'], env).status).toBe(0);
    const up = install(release(root, 'v2', { reading: [], travel: ['fixture-extra-one'] }), ['--harness', h], env);
    expect(up.status, up.out).toBe(0);
    expect(up.stdout).toContain('Kept "fixture-extra-one": it moved from the "reading" set to the "travel" set in this release.');
    const rm = gskills(['remove', 'reading'], env);
    expect(rm.status, rm.out).toBe(0);
    expect(installed(env)).toEqual(V1);
  });

  test('a skill that leaves the catalog is still removed, and an edited one is kept as before, without the kept mark', () => {
    const root = testDir('keep-catalog');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', {}), ['--yes', '--harness', h], env).status).toBe(0);
    fs.appendFileSync(home(env, 'skills', 'fixture-meeting-prep', 'SKILL.md'), '\nMy own note.\n');
    expect(install(release(root, 'v2', { research: ['fixture-meeting-prep', 'fixture-plain-helper'] }), ['--harness', h, '--keep-mine'], env).status).toBe(0);
    expect(state(env).skills['fixture-meeting-prep'].kept_after_move).toMatchObject({ to: 'research' });
    const up = install(release(root, 'v3', {}, { drop: ['fixture-plain-helper', 'fixture-meeting-prep'] }), ['--harness', h], env);
    expect(up.status, up.out).toBe(0);
    expect(up.stdout).not.toContain('Kept "');
    expect(installed(env)).toEqual(V1.filter((s) => s !== 'fixture-plain-helper'));
    expect(fs.readFileSync(home(env, 'skills', 'fixture-meeting-prep', 'SKILL.md'), 'utf8')).toContain('My own note.');
    expect(state(env).skills['fixture-meeting-prep'].kept_after_move).toBeUndefined();
    expect(readJson(home(env, 'install-receipt.json')).skills['fixture-meeting-prep'].kept_after_move).toBeUndefined();
    expect(json(gskills(['updates', '--json'], { ...env, GSKILLS_UPDATE_CHECK: 'off' }), 'updates').kept_after_move).toEqual([]);
  });

  test('removing the destination set in the same run as the move removes the skill', () => {
    const root = testDir('keep-remove-now');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', {}), ['--yes', '--harness', h], env).status).toBe(0);
    const up = install(release(root, 'v2', { research: ['fixture-plain-helper'] }), ['--harness', h, '--remove-set', 'research'], env);
    expect(up.status, up.out).toBe(0);
    expect(up.stdout).not.toContain('Kept "');
    expect(installed(env)).toEqual(V1.filter((s) => s !== 'fixture-plain-helper'));
  });

  test('a set that a release renames or retires is not a removal: its skills stay', () => {
    const root = testDir('keep-renamed');
    const env = makeEnv(root);
    expect(install(release(root, 'v1', {}), ['--yes', '--harness', h, '--set', 'reading'], env).status).toBe(0);
    const up = install(release(root, 'v2', { reading: undefined, research: ['fixture-extra-one'] }), ['--harness', h], env);
    expect(up.status, up.out).toBe(0);
    expect(up.stdout).toContain('Kept "fixture-extra-one": it moved from the "reading" set to the "research" set in this release.');
    expect(installed(env)).toEqual([...V1, 'fixture-extra-one'].sort());
  });

  test('an install that recorded no set falls back to the receipt, and with neither it keeps the skill', () => {
    const root = testDir('keep-old');
    const env = makeEnv(root);
    const v1 = release(root, 'v1', {});
    expect(install(v1, ['--yes', '--harness', h], env).status).toBe(0);
    const strip = (file, all) => {
      const doc = readJson(file);
      for (const r of Object.values(doc.skills)) if (all || r.set) delete r.set;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    };
    strip(home(env, 'state.json'), true);
    const fromReceipt = install(release(root, 'v2', { research: ['fixture-plain-helper'] }), ['--harness', h], env);
    expect(fromReceipt.status, fromReceipt.out).toBe(0);
    expect(fromReceipt.stdout).toContain('Kept "fixture-plain-helper": it moved from the default set to the "research" set');

    strip(home(env, 'state.json'), true);
    strip(home(env, 'install-receipt.json'), true);
    const unknown = install(release(root, 'v3', { research: ['fixture-plain-helper'], travel: ['fixture-recall-first'] }), ['--harness', h], env);
    expect(unknown.status, unknown.out).toBe(0);
    expect(unknown.stdout).toContain('Kept "fixture-recall-first": it moved to the "travel" set in this release.');
    expect(installed(env)).toEqual(V1);
    expect(state(env).skills['fixture-recall-first'].kept_after_move).toEqual({ from: null, to: 'travel', release: null });

    const v4 = install(release(root, 'v4', { research: ['fixture-plain-helper'], travel: [], skiing: ['fixture-recall-first'] }), ['--harness', h], env);
    expect(v4.status, v4.out).toBe(0);
    expect(v4.stdout).toContain('Kept "fixture-recall-first": it moved to the "skiing" set in this release.');
    const rm = gskills(['remove', 'travel'], env);
    expect(rm.status, rm.out).toBe(0);
    expect(installed(env)).toContain('fixture-recall-first');
  });

  test('the kept line names a commit for a SHA-1 or SHA-256 commit id and a release otherwise', () => {
    const move = (release) => keptLine('x', { from: 'default', to: 'research', release }, null);
    expect(move('a'.repeat(40))).toContain('in commit aaaaaaaaaaaa.');
    expect(move('b'.repeat(64))).toContain('in commit bbbbbbbbbbbb.');
    expect(move('v1.2.0')).toContain('in release v1.2.0.');
  });
});
