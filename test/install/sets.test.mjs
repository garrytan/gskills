import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { configSnapshot, gskills, install, isolatedPath, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, run, shimBin, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();

// A checkout whose sets.json puts skills-v1 in the default set and the given
// optional sets beside it.
function source(root, name, optional) {
  const extra = Object.values(optional).flat();
  const src = makeSource(root, 'skills-v1', { name, extraSkills: extra.map((s) => 'skills-sets/' + s) });
  const sets = { default: { description: 'Every install.', skills: V1 }, ...Object.fromEntries(Object.entries(optional).map(([k, v]) => [k, { description: 'Optional set ' + k + '.', skills: v }])) };
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets }, null, 2) + '\n');
  return src;
}

// Every place a harness can see an installed skill: gskills' folder (which
// GBrain's resolver indexes for Codex and the plugin is built from) and, on
// Claude Code, the installed plugin and GBrain's index of it.
function visible(h, env) {
  const out = new Set(fs.readdirSync(path.join(env.HOME, '.gskills', 'skills')).filter((n) => n !== 'conventions'));
  if (h === 'claude-code') {
    const inst = readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath;
    const plugin = fs.readdirSync(path.join(inst, 'skills')).filter((n) => n !== 'conventions');
    expect(plugin.sort()).toEqual([...out].sort());
  }
  return [...out].sort();
}

// Whether GBrain's resolver, asked by name the way a user turn would, finds the skill.
function resolverFinds(h, env, name) {
  const r = run('gbrain', ['skills', 'resolve', '--catalog', h === 'codex' ? 'codex-user' : 'claude-code-plugins', '--harness', h, '--text', 'use ' + name, '--top-gate', '0', '--json'], env);
  expect(r.status, r.out).toBe(0);
  return JSON.parse(r.stdout).suggestions.some((s) => s.name === name);
}

for (const h of ['claude-code', 'codex']) {
  describe('install sets for ' + h, () => {
    test('a plain install puts only the default set in place; add, upgrade and remove change only what they name', () => {
      const root = testDir(h + '-sets');
      const env = makeEnv(root);
      const v1 = source(root, 'v1', { reading: ['fixture-extra-one', 'fixture-extra-two'], travel: ['fixture-other-one'] });
      const r = install(v1, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(visible(h, env)).toEqual(V1);
      expect(resolverFinds(h, env, 'fixture-plain-helper')).toBe(true);
      expect(resolverFinds(h, env, 'fixture-extra-one')).toBe(false);
      expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).sets).toEqual(['default']);

      const listed = gskills(['sets', '--json'], env);
      expect(listed.status, listed.out).toBe(0);
      expect(JSON.parse(listed.stdout)).toEqual({
        profile: 'gbrain',
        catalog_skills: V1.length + 3,
        installed_skills: V1.length,
        available_after_link: 0,
        sets: [
          { name: 'default', description: 'Every install.', skills: V1.length, selected: true, installed_skills: V1.length, available_after_link: 0, installed: true },
          { name: 'reading', description: 'Optional set reading.', skills: 2, selected: false, installed_skills: 0, available_after_link: 0, installed: false },
          { name: 'travel', description: 'Optional set travel.', skills: 1, selected: false, installed_skills: 0, available_after_link: 0, installed: false },
        ],
      });

      const add = gskills(['add', 'reading'], env);
      expect(add.status, add.out).toBe(0);
      expect(visible(h, env)).toEqual([...V1, 'fixture-extra-one', 'fixture-extra-two'].sort());
      expect(resolverFinds(h, env, 'fixture-extra-one')).toBe(true);
      expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).sets).toEqual(['default', 'reading']);
      expect(JSON.parse(gskills(['sets', '--json'], env).stdout).sets.map((s) => s.installed)).toEqual([true, true, false]);

      const v2 = source(root, 'v2', { reading: ['fixture-extra-one', 'fixture-extra-two', 'fixture-extra-three'], travel: ['fixture-other-one'] });
      const up = install(v2, ['--harness', h], env);
      expect(up.status, up.out).toBe(0);
      expect(visible(h, env)).toEqual([...V1, 'fixture-extra-one', 'fixture-extra-three', 'fixture-extra-two'].sort());

      const mine = path.join(env.HOME, '.gskills', 'skills', 'fixture-extra-one', 'SKILL.md');
      expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
      fs.appendFileSync(mine, '\nMy own note.\n');
      const watched = configSnapshot(env);
      const stop = gskills(['remove', 'reading', '--json'], env);
      expect(stop.status).toBe(3);
      expect(jsonError(stop).code).toBe('GSKILLS_UPGRADE_CONFLICT');
      expect(jsonError(stop).message).toContain('in a set being removed');
      expect(configSnapshot(env)).toEqual(watched);

      const keep = gskills(['remove', 'reading', '--keep-mine'], env);
      expect(keep.status, keep.out).toBe(0);
      expect(visible(h, env)).toEqual([...V1, 'fixture-extra-one'].sort());
      expect(resolverFinds(h, env, 'fixture-extra-two')).toBe(false);
      expect(fs.readFileSync(mine, 'utf8')).toContain('My own note.');
      expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).sets).toEqual(['default']);
    });

    test('--all installs every set and keeps doing so on upgrade; unknown or default sets are refused', () => {
      const root = testDir(h + '-all');
      const env = makeEnv(root);
      const v1 = source(root, 'v1', { reading: ['fixture-extra-one'], travel: ['fixture-other-one'] });
      const bad = install(v1, ['--yes', '--harness', h, '--set', 'nope', '--json'], env);
      expect(bad.status).toBe(2);
      expect(jsonError(bad).message).toContain('The sets are: default, reading, travel');
      expect(fs.existsSync(path.join(env.HOME, '.gskills'))).toBe(false);
      const all = install(v1, ['--yes', '--harness', h, '--all'], env);
      expect(all.status, all.out).toBe(0);
      expect(visible(h, env)).toEqual([...V1, 'fixture-extra-one', 'fixture-other-one'].sort());
      const v2 = source(root, 'v2', { reading: ['fixture-extra-one', 'fixture-extra-two'], travel: ['fixture-other-one'] });
      expect(install(v2, ['--harness', h], env).status).toBe(0);
      expect(visible(h, env)).toContain('fixture-extra-two');
      expect(jsonError(gskills(['remove', 'default', '--json'], env)).code).toBe('GSKILLS_USAGE');
    });
  });
}

describe('set changes after a plain install', () => {
  const h = 'codex';
  const home = (env, ...p) => path.join(env.HOME, '.gskills', ...p);

  test('remove --take-upstream removes only the set: other edited skills and settings stay as they are', () => {
    const root = testDir('sets-take-upstream');
    const env = makeEnv(root);
    const v1 = source(root, 'v1', { reading: ['fixture-extra-one', 'fixture-extra-two'] });
    expect(install(v1, ['--yes', '--harness', h, '--set', 'reading'], env).status).toBe(0);
    const other = home(env, 'skills', V1[0], 'SKILL.md');
    const setting = home(env, 'config', 'models.json');
    fs.appendFileSync(other, '\nMy note on a default skill.\n');
    fs.writeFileSync(setting, fs.readFileSync(setting, 'utf8').replace(/\}\s*$/, ', "mine": true }\n'));
    fs.appendFileSync(home(env, 'skills', 'fixture-extra-one', 'SKILL.md'), '\nMy note on a set skill.\n');
    const r = gskills(['remove', 'reading', '--take-upstream'], env);
    expect(r.status, r.out).toBe(0);
    expect(visible(h, env)).toEqual(V1);
    expect(fs.readFileSync(other, 'utf8')).toContain('My note on a default skill.');
    expect(fs.readFileSync(setting, 'utf8')).toContain('"mine": true');
  });

  test('a linked ~/.gskills/skills folder is refused before a set change touches it, and the folder it points to is left alone', () => {
    const root = testDir('sets skills link');
    const env = makeEnv(root);
    const v1 = source(root, 'v1', { reading: ['fixture-extra-one', 'fixture-extra-two'] });
    expect(install(v1, ['--yes', '--harness', h, '--set', 'reading'], env).status).toBe(0);
    const skills = home(env, 'skills');
    const elsewhere = path.join(root, 'dotfiles-skills');
    fs.renameSync(skills, elsewhere);
    fs.symlinkSync(elsewhere, skills);
    const target = snapshot(elsewhere);
    const watched = configSnapshot(env);
    for (const args of [['remove', 'reading', '--json'], ['add', 'reading', '--json']]) {
      const r = gskills(args, env);
      expect(r.status, r.out).toBe(2);
      expect(jsonError(r).message).toContain('symbolic link');
      expect(jsonError(r).side_effects).toBe('none');
    }
    const up = install(v1, ['--harness', h, '--json'], env);
    expect(jsonError(up).message).toContain('symbolic link');
    expect(snapshot(elsewhere)).toEqual(target);
    expect(configSnapshot(env)).toEqual(watched);
    expect(fs.lstatSync(skills).isSymbolicLink()).toBe(true);
    const fix = jsonError(up).fix.match(/plain folder: (.*?)\s+then run/)[1];
    fs.writeFileSync(skills + '.link', 'a file the user keeps here');
    expect(spawnSync('sh', ['-c', fix], { encoding: 'utf8' }).status).not.toBe(0);
    expect(fs.readFileSync(skills + '.link', 'utf8')).toBe('a file the user keeps here');
    expect(fs.lstatSync(skills).isSymbolicLink()).toBe(true);
    fs.rmSync(skills + '.link');
    expect(spawnSync('sh', ['-c', fix], { encoding: 'utf8' }).status).toBe(0);
    expect(fs.lstatSync(skills).isSymbolicLink()).toBe(false);
    expect(snapshot(skills)).toEqual(target);
  });

  test('a second install waits for the first: a live lock is refused, a stale one is cleared', () => {
    const root = testDir('sets-lock');
    const env = makeEnv(root);
    const v1 = source(root, 'v1', { reading: ['fixture-extra-one'] });
    expect(install(v1, ['--yes', '--harness', h], env).status).toBe(0);
    const lock = home(env, 'install.lock');
    fs.writeFileSync(lock, process.pid + '\n');
    const busy = gskills(['add', 'reading', '--json'], env);
    expect(busy.status).toBe(2);
    expect(jsonError(busy).message).toContain('Another gskills command');
    expect(visible(h, env)).toEqual(V1);
    fs.writeFileSync(lock, run('sh', ['-c', 'echo $$'], env).stdout);
    const ok = gskills(['add', 'reading'], env);
    expect(ok.status, ok.out).toBe(0);
    expect(visible(h, env)).toContain('fixture-extra-one');
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('a set skill whose file was swapped for a link counts as edited, so remove asks first', () => {
    const root = testDir('sets-link');
    const env = makeEnv(root);
    const v1 = source(root, 'v1', { reading: ['fixture-extra-one'] });
    expect(install(v1, ['--yes', '--harness', h, '--set', 'reading'], env).status).toBe(0);
    const file = home(env, 'skills', 'fixture-extra-one', 'SKILL.md');
    const copy = path.join(root, 'my-skill.md');
    fs.copyFileSync(file, copy);
    fs.rmSync(file);
    fs.symlinkSync(copy, file);
    const r = gskills(['remove', 'reading', '--json'], env);
    expect(r.status).toBe(3);
    expect(jsonError(r).code).toBe('GSKILLS_UPGRADE_CONFLICT');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  });
});


describe('set changes keep their scope across later commands', () => {
  const h = 'codex';
  const home = (env, ...p) => path.join(env.HOME, '.gskills', ...p);

  test('a skill kept when its set was removed is left alone by a later add, even with --take-upstream', () => {
    const root = testDir('sets-kept');
    const env = makeEnv(root);
    const v1 = source(root, 'v1', { reading: ['fixture-extra-one'], travel: ['fixture-other-one'] });
    expect(install(v1, ['--yes', '--harness', h, '--set', 'reading'], env).status).toBe(0);
    const mine = home(env, 'skills', 'fixture-extra-one', 'SKILL.md');
    fs.appendFileSync(mine, '\nMy note.\n');
    expect(gskills(['remove', 'reading', '--keep-mine'], env).status).toBe(0);
    const r = gskills(['add', 'travel', '--take-upstream'], env);
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(mine, 'utf8')).toContain('My note.');
    expect(visible(h, env)).toEqual([...V1, 'fixture-extra-one', 'fixture-other-one'].sort());
  });

  test('gskills level waits for a running install', () => {
    const root = testDir('sets-lock-cli');
    const env = makeEnv(root);
    const v1 = source(root, 'v1', { reading: ['fixture-extra-one'] });
    expect(install(v1, ['--yes', '--harness', h], env).status).toBe(0);
    fs.writeFileSync(home(env, 'install.lock'), process.pid + '\n');
    const r = gskills(['level', '1', '--json'], env);
    expect(r.status, r.out).toBe(2);
    expect(jsonError(r).message).toContain('Another gskills command');
  });
});

// A standalone install for Codex, which needs no GBrain and no real harness.
function standalone(label) {
  const root = testDir(label);
  const env = makeEnv(root, { PATH: isolatedPath([shimBin(root, { codex: 'echo "codex-cli 0.145.0"' })]) });
  const src = source(root, 'v1', { reading: ['fixture-extra-one'], travel: ['fixture-other-one'], more: ['fixture-extra-two', 'fixture-extra-three'] });
  fs.writeFileSync(path.join(src, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((n) => [n, { brain_mode: 'none' }])) }));
  const r = install(src, ['--yes', '--standalone', '--no-schedule', '--harness', 'codex', '--set', 'default'], env);
  expect(r.status, r.out).toBe(0);
  const state = () => readJson(path.join(env.HOME, '.gskills', 'state.json'));
  return { env, installed: () => visible('codex', env), sets: () => state().sets };
}

test('add and remove take several names, and a wrong one changes nothing', () => {
  const { env, installed, sets } = standalone('sets-several');
  expect(installed()).toEqual(V1);

  for (const cmd of ['add', 'remove']) {
    const before = snapshot(env.HOME, { skip: ['.cache'] });
    const wrong = gskills([cmd, 'reading', 'no-such-set', 'travel', '--json'], env);
    expect(wrong.status, wrong.out).toBe(2);
    expect(jsonError(wrong).message).toContain('no set named "no-such-set".');
    expect(jsonError(wrong).side_effects).toBe('none');
    expect(snapshot(env.HOME, { skip: ['.cache'] })).toEqual(before);
  }

  const add = gskills(['add', 'reading', 'travel', 'fixture-extra-two'], env);
  expect(add.status, add.out).toBe(0);
  expect(sets()).toEqual(['default', 'reading', 'travel']);
  expect(installed()).toEqual([...V1, 'fixture-extra-one', 'fixture-extra-two', 'fixture-other-one'].sort());

  const remove = gskills(['remove', 'reading', 'travel'], env);
  expect(remove.status, remove.out).toBe(0);
  expect(sets()).toEqual(['default']);
  expect(installed()).toEqual([...V1, 'fixture-extra-two'].sort());

  const status = gskills(['status', 'reading', '--json'], env);
  expect(status.status).toBe(2);
  expect(jsonError(status).message).toBe('gskills status does not take reading.');
  const follow = gskills(['follow', 'status', 'one', 'two', '--json'], env);
  expect(follow.status).toBe(2);
  expect(follow.out).toContain('takes one review id');
});

test('a reader that closes the pipe early gets no crash, and the command still finishes', () => {
  const { env, installed } = standalone('closed-pipe');
  const piped = (command) => run('sh', ['-c', '{ "$HOME/.bun/bin/gskills" ' + command + '; echo "exit $?" >&2; } | :'], env).stderr;
  expect(piped('status')).toBe('exit 0\n');
  expect(piped('doctor')).toBe('exit 0\n');
  expect(piped('add travel')).toBe('exit 0\n');
  expect(installed()).toContain('fixture-other-one');
});
