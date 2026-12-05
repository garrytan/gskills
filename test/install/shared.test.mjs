import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { bun, configSnapshot, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, run, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const SKILL = 'fixture-uses-helpers';
const EXTRA = { extraSkills: ['skills-helpers/' + SKILL] };
const UPSTREAM = readJson(path.join(import.meta.dir, '..', '..', 'config', 'models.json'));

// The installed copies of the skill: gskills' own, and Claude Code's copy of the plugin.
function copies(h, env) {
  const out = { gskills: path.join(env.HOME, '.gskills', 'skills', SKILL) };
  if (h === 'claude-code') out.plugin = path.join(readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath, 'skills', SKILL);
  return out;
}

function runScript(dir, env) {
  const r = run(bun(), [path.join(dir, 'scripts', 'check.mjs')], env);
  expect(r.status, r.out).toBe(0);
  return JSON.parse(r.stdout);
}

function sourceWithRoster(root, name, about) {
  const src = makeSource(root, 'skills-v2', { name, ...EXTRA });
  if (about) {
    const file = path.join(src, 'config', 'models.json');
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), about }, null, 2) + '\n');
  }
  return src;
}

for (const h of ['claude-code', 'codex']) {
  describe('shared helpers for ' + h, () => {
    test('an installed skill imports lib/ and reads config/models.json from every installed copy', () => {
      const root = testDir(h + '-lib');
      const env = makeEnv(root);
      const r = install(makeSource(root, 'skills-v1', EXTRA), ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      const where = copies(h, env);
      expect(Object.keys(where)).toEqual(h === 'claude-code' ? ['gskills', 'plugin'] : ['gskills']);
      for (const dir of Object.values(where)) {
        expect(runScript(dir, env)).toEqual({ env: true, about: UPSTREAM.about, writer: UPSTREAM.roles.writer });
        expect(fs.existsSync(path.resolve(dir, '../../lib/install'))).toBe(false);
      }
      expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).config).toHaveProperty(['models.json']);
    });

    test('an upgrade keeps a model roster the user edited, or stops on a conflict the way it does for skills', () => {
      const root = testDir(h + '-roster');
      const env = makeEnv(root);
      expect(install(makeSource(root, 'skills-v1', EXTRA), ['--yes', '--harness', h], env).status).toBe(0);
      const mine = path.join(env.HOME, '.gskills', 'config', 'models.json');
      fs.writeFileSync(mine, JSON.stringify({ ...readJson(mine), about: 'My own roster.' }, null, 2) + '\n');

      const same = install(sourceWithRoster(root, 'same'), ['--harness', h], env);
      expect(same.status, same.out).toBe(0);
      expect(same.stdout).toContain('config/models.json');
      expect(fs.readFileSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Version 2.');
      for (const dir of Object.values(copies(h, env))) expect(runScript(dir, env).about).toBe('My own roster.');

      const changed = sourceWithRoster(root, 'changed', 'A newer roster.');
      const watched = path.join(env.HOME, '.gskills');
      const before = snapshot(watched, { skip: ['upgrade-diffs', 'traces'] });
      const stop = install(changed, ['--harness', h, '--json'], env);
      expect(stop.status).toBe(3);
      expect(jsonError(stop).code).toBe('GSKILLS_UPGRADE_CONFLICT');
      expect(jsonError(stop).message).toContain('config/models.json');
      expect(fs.readFileSync(path.join(env.HOME, '.gskills', 'upgrade-diffs', 'config-models.json.patch'), 'utf8')).toContain('A newer roster.');
      expect(snapshot(watched, { skip: ['upgrade-diffs', 'traces'] })).toEqual(before);

      const keep = install(changed, ['--harness', h, '--keep-mine'], env);
      expect(keep.status, keep.out).toBe(0);
      for (const dir of Object.values(copies(h, env))) expect(runScript(dir, env).about).toBe('My own roster.');
      expect(install(changed, ['--harness', h], env).status).toBe(0);

      const outside = path.join(root, 'my-roster.json');
      fs.renameSync(mine, outside);
      fs.symlinkSync(outside, mine);
      const take = install(changed, ['--harness', h, '--take-upstream'], env);
      expect(take.status, take.out).toBe(0);
      for (const dir of Object.values(copies(h, env))) expect(runScript(dir, env).about).toBe('A newer roster.');
      expect(fs.lstatSync(mine).isSymbolicLink()).toBe(false);
      expect(readJson(outside).about).toBe('My own roster.');
    });

    test('a linked ~/.gskills/config folder is refused before anything changes, and the folder it points to is left alone', () => {
      const root = testDir(h + '-cfglink');
      const env = makeEnv(root);
      expect(install(makeSource(root, 'skills-v1', EXTRA), ['--yes', '--harness', h], env).status).toBe(0);
      const config = path.join(env.HOME, '.gskills', 'config');
      const elsewhere = path.join(root, 'dotfiles-config');
      fs.renameSync(config, elsewhere);
      fs.symlinkSync(elsewhere, config);
      const beforeTarget = snapshot(elsewhere);
      const before = snapshot(path.join(env.HOME, '.gskills'), { skip: ['traces'] });
      const r = install(sourceWithRoster(root, 'linked', 'A newer roster.'), ['--harness', h, '--take-upstream', '--json'], env);
      expect(r.status).toBe(2);
      expect(jsonError(r).code).toBe('GSKILLS_USAGE');
      expect(jsonError(r).message).toContain('symbolic link');
      expect(jsonError(r).side_effects).toBe('none');
      expect(snapshot(elsewhere)).toEqual(beforeTarget);
      expect(snapshot(path.join(env.HOME, '.gskills'), { skip: ['traces'] })).toEqual(before);
      expect(fs.lstatSync(config).isSymbolicLink()).toBe(true);
    });

    if (h === 'claude-code') test('the Claude Code plugin copy follows a roster the user replaced with a link when the linked file changes', () => {
      const root = testDir(h + '-rosterlink');
      const env = makeEnv(root);
      const src = makeSource(root, 'skills-v1', EXTRA);
      expect(install(src, ['--yes', '--harness', h], env).status).toBe(0);
      const mine = path.join(env.HOME, '.gskills', 'config', 'models.json');
      const outside = path.join(root, 'my-roster.json');
      fs.writeFileSync(outside, JSON.stringify({ ...readJson(mine), about: 'Linked roster one.' }, null, 2) + '\n');
      fs.rmSync(mine);
      fs.symlinkSync(outside, mine);
      expect(install(src, ['--harness', h], env).status).toBe(0);
      expect(runScript(copies(h, env).plugin, env).about).toBe('Linked roster one.');
      fs.writeFileSync(outside, JSON.stringify({ ...readJson(outside), about: 'Linked roster two.' }, null, 2) + '\n');
      const again = install(src, ['--harness', h], env);
      expect(again.status, again.out).toBe(0);
      expect(fs.lstatSync(mine).isSymbolicLink()).toBe(true);
      expect(runScript(copies(h, env).gskills, env).about).toBe('Linked roster two.');
      expect(runScript(copies(h, env).plugin, env).about).toBe('Linked roster two.');
    });

    test('rollback removes the helpers and roster the install added, and restores the earlier ones after an upgrade', () => {
      const root = testDir(h + '-librb');
      const env = makeEnv(root);
      expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
      const empty = configSnapshot(env);
      expect(install(makeSource(root, 'skills-v1', EXTRA), ['--yes', '--harness', h], env).status).toBe(0);
      const first = configSnapshot(env);
      expect(Object.keys(first)).toContain('.gskills/lib/env.mjs');
      expect(Object.keys(first)).toContain('.gskills/config/models.json');
      const undo = gskills(['rollback'], env);
      expect(undo.status, undo.out).toBe(0);
      expect(configSnapshot(env)).toEqual(empty);
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'lib'))).toBe(false);
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'config'))).toBe(false);

      expect(install(makeSource(root, 'skills-v1', EXTRA), ['--yes', '--harness', h], env).status).toBe(0);
      const second = configSnapshot(env);
      expect(install(sourceWithRoster(root, 'up', 'A newer roster.'), ['--harness', h], env).status).toBe(0);
      expect(runScript(copies(h, env).gskills, env).about).toBe('A newer roster.');
      const back = gskills(['rollback'], env);
      expect(back.status, back.out).toBe(0);
      expect(configSnapshot(env)).toEqual(second);
      expect(runScript(copies(h, env).gskills, env).about).toBe(UPSTREAM.about);
    });
  });
}
