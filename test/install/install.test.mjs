import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gbrainConventions } from '../../lib/install/gbrain.mjs';
import { levelNotice } from '../../lib/install/levels.mjs';
import { commandProgram, shellQuote } from '../../lib/install/util.mjs';
import { configSnapshot, fireHook, gskills, hookEntries, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, run, shimBin, snapshot, tempDir, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(600_000);

const PINNED = ['fixture-recall-first', 'fixture-save-learnings'];
const LEVELS = readJson(path.join(import.meta.dir, '..', '..', 'levels.json'));

test('the level notice names only the harnesses whose delivery is not verified', () => {
  const levels = { delivery_verified: { 'claude-code': true, codex: false } };
  expect(levelNotice(levels, 2, ['claude-code'])).toEqual([]);
  const [line] = levelNotice(levels, 2, ['claude-code', 'codex']);
  expect(line).toContain('Not yet verified on codex:');
  expect(line).not.toContain('claude-code');
  expect(levelNotice(levels, 0, ['codex'])).toEqual([]);
});

test('every link from a shipped skill to GBrain\'s shared files opens in the copies gskills carries or in GBrain\'s conventions folder', () => {
  const conventions = gbrainConventions(whichReal('gbrain'));
  expect(conventions).not.toBeNull();
  const root = path.join(import.meta.dir, '..', '..', 'skills');
  const links = [];
  for (const name of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const file = path.join(root, name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/\]\(\.\.\/(conventions\/[^)#\s]+|_brain-filing-rules\.md)/g)) links.push([name, m[1]]);
  }
  expect(links.length).toBeGreaterThan(0);
  expect(links.filter(([, f]) => !fs.existsSync(path.join(root, f)) && !fs.existsSync(path.join(conventions, '..', f)))).toEqual([]);
});

test('with a single-file gbrain, an install places the shared files gskills carries and names only the links that stay closed', () => {
  const root = testDir('single-file-gbrain');
  const env = makeEnv(root, { PATH: shimBin(root, { gbrain: 'exec ' + shellQuote(whichReal('gbrain')) + ' "$@"' }) + ':' + process.env.PATH });
  const src = makeSource(root, 'skills-v1');
  fs.mkdirSync(path.join(src, 'skills', 'conventions'));
  fs.writeFileSync(path.join(src, 'skills', 'conventions', 'carried.md'), 'carried');
  fs.writeFileSync(path.join(src, 'skills', '_brain-filing-rules.md'), 'rules');
  fs.mkdirSync(path.join(src, 'skills', 'fixture-plain-helper', 'examples.md'));
  fs.writeFileSync(path.join(src, 'skills', 'fixture-plain-helper', 'examples.md', 'one.txt'), 'a folder whose name ends in .md');
  fs.appendFileSync(path.join(src, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nSee [carried](../conventions/carried.md), [held](../conventions/held.md) and [rules](../_brain-filing-rules.md).\n');
  const r = install(src, ['--yes', '--harness', 'codex'], env);
  expect(r.status, r.out).toBe(0);
  const skills = path.join(env.HOME, '.gskills', 'skills');
  expect(fs.readFileSync(path.resolve(skills, 'fixture-plain-helper', '../conventions/carried.md'), 'utf8')).toBe('carried');
  expect(fs.readFileSync(path.resolve(skills, 'fixture-plain-helper', '../_brain-filing-rules.md'), 'utf8')).toBe('rules');
  expect(r.out).toContain('(a single-file gbrain build has none), so links from skills to conventions/held.md will not open. The conventions files gskills carries are in place.');
  const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
  expect(Object.keys(state.skills)).not.toContain('_brain-filing-rules.md');
  expect(Object.keys(state.skills)).not.toContain('conventions');
});

test('a hook command\'s program is read back from paths with spaces and apostrophes', () => {
  const home = "/h/Anne O'Brien/.gskills";
  const command = 'env ' + shellQuote('GSKILLS_HOME=' + home) + ' ' + shellQuote(home + '/bun dir/bun') + ' ' + shellQuote(home + '/app/hooks/gskills-hook.mjs') + ' pinned';
  expect(commandProgram(command)).toBe(home + '/bun dir/bun');
});
const ids = (h, names) => names.map((n) => (h === 'claude-code' ? 'gsk:' + n : n));

function ourHooks(h, env) {
  if (h === 'claude-code') {
    const s = readJson(path.join(env.HOME, '.claude', 'settings.json'));
    return Object.fromEntries(['UserPromptSubmit', 'SessionStart'].map((e) => [e, hookEntries(s, e, (x) => x.command?.includes('gskills-hook.mjs'))]));
  }
  const s = readJson(path.join(env.HOME, '.codex', 'hooks.json'));
  return Object.fromEntries(['UserPromptSubmit', 'SessionStart'].map((e) => [e, hookEntries(s, e, (x) => x.command.includes('gskills-hook.mjs'))]));
}

function firePinned(h, env) {
  const [entry] = ourHooks(h, env).UserPromptSubmit;
  return fireHook(entry.command, env, { prompt: 'what is on my plate today', session_id: 't1', cwd: env.HOME, hook_event_name: 'UserPromptSubmit' });
}

function fireStart(h, env, source = 'startup') {
  const [entry] = ourHooks(h, env).SessionStart;
  return fireHook(entry.command, env, { session_id: 't1', cwd: env.HOME, hook_event_name: 'SessionStart', source });
}

function gbrainPins(env, catalog) {
  const r = run('gbrain', ['skills', 'pin', 'list', '--catalog', catalog, '--json'], env);
  const doc = JSON.parse(r.stdout);
  return (doc.pins ?? doc).map((p) => p.name ?? p.id ?? p);
}

for (const h of ['claude-code', 'codex']) {
  const catalog = h === 'claude-code' ? 'claude-code-plugins' : 'codex-user';
  describe('install for ' + h, () => {
    let root; let env; let v1; let v2;
    beforeAll(() => {
      root = tempDir(h);
      env = makeEnv(root);
      v1 = makeSource(root, 'skills-v1');
      v2 = makeSource(root, 'skills-v2');
    });
    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    test('--dry-run lists the writes and changes nothing', () => {
      const before = configSnapshot(env);
      const r = install(v1, ['--dry-run', '--yes', '--harness', h], env);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('would ');
      expect(r.stdout).toContain(path.join(env.HOME, '.gskills', 'skills'));
      expect(configSnapshot(env)).toEqual(before);
      expect(fs.existsSync(path.join(env.HOME, '.gskills'))).toBe(false);
    });

    test('a fresh install wires the skills, the resolver and gskills\' own hooks', async () => {
      const r = install(v1, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
      expect(Object.keys(state.skills).sort()).toEqual(fs.readdirSync(path.join(v1, 'skills')).sort());
      expect(state.level).toBe(2);
      expect(fs.existsSync(path.resolve(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', '../conventions/brain-first.md'))).toBe(true);
      expect(state.skills.conventions).toBeUndefined();
      expect(readJson(path.join(env.HOME, '.gskills', 'install-journal.json')).status).toBe('complete');
      const hooks = ourHooks(h, env);
      expect(hooks.UserPromptSubmit).toHaveLength(1);
      expect(hooks.SessionStart).toHaveLength(1);
      if (h === 'claude-code') {
        const installed = readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'];
        expect(installed[0].scope).toBe('user');
        expect(readJson(path.join(env.HOME, '.claude', 'settings.json')).enabledPlugins['gsk@gsk-local']).toBe(true);
        expect(fs.existsSync(path.join(installed[0].installPath, 'skills', 'fixture-plain-helper', 'notes.txt'))).toBe(true);
        expect(fs.existsSync(path.resolve(installed[0].installPath, 'skills', 'fixture-plain-helper', '../conventions/brain-first.md'))).toBe(true);
      } else {
        const r2 = run('gbrain', ['config', 'get', 'skills.resolver.per_harness.codex.dirs'], env);
        expect(JSON.parse(r2.stdout)).toContain(path.join(env.HOME, '.gskills', 'skills'));
        const doc = readJson(path.join(env.HOME, '.codex', 'hooks.json'));
        const config = fs.readFileSync(path.join(env.HOME, '.codex', 'config.toml'), 'utf8');
        for (const [event, state] of [['UserPromptSubmit', 'user_prompt_submit'], ['SessionStart', 'session_start']]) {
          const i = doc.hooks[event].findIndex((g) => g.hooks[0].command.includes('gskills-hook.mjs'));
          expect(i).toBeGreaterThanOrEqual(0);
          const key = '[hooks.state.' + JSON.stringify(path.join(env.HOME, '.codex', 'hooks.json') + ':' + state + ':' + i + ':0') + ']';
          expect(config).not.toContain(key);
        }
        expect(r.out).toContain('approve new or changed commands in Codex /hooks');
      }
      expect(gbrainPins(env, catalog).sort()).toEqual(ids(h, PINNED));
      expect(run('gbrain', ['config', 'get', 'skills.resolver.session_token_budget'], env).stdout.trim()).toBe('8000');
      const status = gskills(['status', '--json'], env);
      expect(status.status, status.out).toBe(0);
      expect(JSON.parse(status.stdout).harnesses[h].hooks).toBe('wired');
      expect(readJson(path.join(env.HOME, '.gskills', 'install-receipt.json')).source.commit).toBe(null);
      expect(JSON.parse(status.stdout).version).toBe(null);
      expect(gskills(['status'], env).stdout).toContain('gskills (no release or commit recorded; gskills doctor checks the install receipt) in ');
    });

    test('the hooks print the pinned block and the session-start brief in the hook output shape', () => {
      const p = firePinned(h, env);
      expect(p.status).toBe(0);
      expect(p.json.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
      const [wired] = ourHooks(h, env).UserPromptSubmit;
      expect(wired.command).toContain('--no-env-file');
      expect(wired.command).toContain('--config=/dev/null');
      const pinned = p.json.hookSpecificOutput.additionalContext;
      expect(pinned).toStartWith('<pinned_skills>');
      for (const id of ids(h, PINNED)) expect(pinned).toContain('- id: ' + JSON.stringify(id));
      if (h === 'codex') expect(pinned).toContain(path.join(env.HOME, '.gskills', 'skills', 'fixture-recall-first', 'SKILL.md'));
      const s = fireStart(h, env);
      expect(s.json.hookSpecificOutput.hookEventName).toBe('SessionStart');
      const brief = s.json.hookSpecificOutput.additionalContext;
      expect(brief).toStartWith('<session_start_brief>');
      expect(brief).toContain(ids(h, ['fixture-since-last-time'])[0]);
      expect(brief).not.toContain('fixture-follow-up-chaser');
      expect(brief).toContain('Ask the user before you send, spend, delete or publish anything.');
      expect(fireStart(h, env, 'resume').stdout).toBe('');
    });

    test('gskills level rewrites the pins and the session-start list', () => {
      const bad = gskills(['level', '7', '--json'], env);
      expect(bad.status).toBe(2);
      expect(jsonError(bad).code).toBe('GSKILLS_LEVEL_INVALID');
      expect(gskills(['level', '0'], env).status).toBe(0);
      expect(firePinned(h, env).stdout).toBe('');
      expect(fireStart(h, env).stdout).toBe('');
      expect(gbrainPins(env, catalog)).toEqual([]);
      const three = gskills(['level', '3'], env);
      expect(three.status, three.out).toBe(0);
      if (LEVELS.delivery_verified[h] === true) expect(three.stdout).not.toContain('experimental');
      else expect(three.stdout).toContain('Not yet verified on ' + h + ':');
      expect(fireStart(h, env).json.hookSpecificOutput.additionalContext).toContain('fixture-follow-up-chaser');
      expect(gskills(['level', '2'], env).status).toBe(0);
      expect(gskills(['level'], env).stdout).toContain('Level 2 (proactive)');
      expect(gbrainPins(env, catalog).sort()).toEqual(ids(h, PINNED));
    });

    test('an upgrade with no local edits takes the new release', () => {
      const pluginBefore = h === 'claude-code' ? readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].version : null;
      const r = install(v2, ['--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(fs.readFileSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Version 2.');
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-new-in-v2', 'SKILL.md'))).toBe(true);
      if (h === 'claude-code') {
        const inst = readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0];
        expect(inst.version).not.toBe(pluginBefore);
        expect(fs.readFileSync(path.join(inst.installPath, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Version 2.');
      }
      expect(ourHooks(h, env).UserPromptSubmit).toHaveLength(1);
    });

    test('a conflicting upgrade with no terminal stops without changes, then --keep-mine and --take-upstream resolve it', () => {
      const v3 = makeSource(root, 'skills-v2');
      fs.writeFileSync(path.join(v3, 'skills', 'fixture-plain-helper', 'SKILL.md'), fs.readFileSync(path.join(v3, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8').replace('Version 2.', 'Version 3.'));
      const mine = path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md');
      expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
      fs.appendFileSync(mine, '\nMy own note.\n');
      const watched = path.join(env.HOME, '.gskills');
      const before = snapshot(watched, { skip: ['upgrade-diffs', 'traces'] });
      const r = install(v3, ['--harness', h, '--json'], env);
      expect(r.status).toBe(3);
      const err = jsonError(r);
      expect(err.code).toBe('GSKILLS_UPGRADE_CONFLICT');
      expect(err.side_effects).toBe('none');
      expect(err.fix).toContain('--keep-mine');
      expect(fs.readFileSync(path.join(env.HOME, '.gskills', 'upgrade-diffs', 'fixture-plain-helper.patch'), 'utf8')).toContain('Version 3.');
      expect(snapshot(watched, { skip: ['upgrade-diffs', 'traces'] })).toEqual(before);

      const keep = install(v3, ['--harness', h, '--keep-mine'], env);
      expect(keep.status, keep.out).toBe(0);
      expect(fs.readFileSync(mine, 'utf8')).toContain('My own note.');
      expect(install(v3, ['--harness', h], env).status).toBe(0);

      const take = install(v3, ['--harness', h, '--take-upstream'], env);
      expect(take.status, take.out).toBe(0);
      const now = fs.readFileSync(mine, 'utf8');
      expect(now).toContain('Version 3.');
      expect(now).not.toContain('My own note.');
    });
  });

  describe('rollback, resume and duplicates for ' + h, () => {
    test('rollback puts every file back as it was before the install', () => {
      const root = testDir(h + '-rb');
      const env = makeEnv(root);
      const src = makeSource(root, 'skills-v1');
      expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
      const before = configSnapshot(env);
      const r = install(src, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(configSnapshot(env)).not.toEqual(before);
      const rb = gskills(['rollback'], env);
      expect(rb.status, rb.out).toBe(0);
      expect(configSnapshot(env)).toEqual(before);
      expect(readJson(path.join(env.HOME, '.gskills', 'install-journal.json')).status).toBe('rolled_back');
    });

    test('rollback refuses to overwrite a file changed after the install unless --force', () => {
      const root = testDir(h + '-rbb');
      const env = makeEnv(root);
      const src = makeSource(root, 'skills-v1');
      expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
      const before = configSnapshot(env);
      expect(install(src, ['--yes', '--harness', h], env).status).toBe(0);
      const file = h === 'claude-code' ? path.join(env.HOME, '.claude', 'settings.json') : path.join(env.HOME, '.codex', 'hooks.json');
      const edited = readJson(file);
      edited.userNote = 'added after the install';
      fs.writeFileSync(file, JSON.stringify(edited));
      const blocked = gskills(['rollback', '--json'], env);
      expect(blocked.status).toBe(1);
      expect(jsonError(blocked).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
      expect(readJson(file).userNote).toBe('added after the install');
      expect(gskills(['rollback', '--force'], env).status).toBe(0);
      expect(configSnapshot(env)).toEqual(before);
    });

    test('running the installed copy of install.mjs is refused and changes nothing; status notices a hook whose program is gone', () => {
      const root = testDir(h + '-self');
      const env = makeEnv(root);
      expect(install(makeSource(root, 'skills-v1'), ['--yes', '--harness', h], env).status).toBe(0);
      const before = configSnapshot(env);
      const r = install(path.join(env.HOME, '.gskills', 'app'), ['--yes', '--harness', h, '--json'], env);
      expect(r.status).toBe(2);
      expect(jsonError(r).code).toBe('GSKILLS_USAGE');
      expect(configSnapshot(env)).toEqual(before);
      const link = path.join(root, 'linked-gskills');
      fs.symlinkSync(path.join(env.HOME, '.gskills'), link);
      const viaLink = install(path.join(env.HOME, '.gskills', 'app'), ['--yes', '--harness', h, '--json'], { ...env, GSKILLS_HOME: link });
      expect(jsonError(viaLink).code).toBe('GSKILLS_USAGE');
      expect(configSnapshot(env)).toEqual(before);
      const file = h === 'claude-code' ? path.join(env.HOME, '.claude', 'settings.json') : path.join(env.HOME, '.codex', 'hooks.json');
      const text = fs.readFileSync(file, 'utf8');
      const [entry] = ourHooks(h, env).UserPromptSubmit;
      const program = entry.command.split(" '--no-env-file'")[0].split(' ').at(-1);
      fs.writeFileSync(file, text.split(program).join(path.join(root, 'gone', 'bun')));
      expect(JSON.parse(gskills(['status', '--json'], env).stdout).harnesses[h].hooks).toBe('missing');
      expect(gskills(['status'], env).stdout).toContain('hooks are missing for ' + h);
      expect(gskills(['level'], env).stdout).toContain('hooks are missing for ' + h);
    });

    test('a skill that later appears from another source is skipped, and gskills\' earlier copy is set aside, not deleted', () => {
      const root = testDir(h + '-later');
      const env = makeEnv(root);
      const src = makeSource(root, 'skills-v1');
      expect(install(src, ['--yes', '--harness', h], env).status).toBe(0);
      fs.appendFileSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nmy edit\n');
      const own = path.join(env.HOME, h === 'claude-code' ? '.claude' : '.agents', 'skills', 'fixture-plain-helper');
      fs.mkdirSync(own, { recursive: true });
      fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: Another copy.\n---\n');
      const r = install(src, ['--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).toContain('earlier copy moves to ' + path.join(env.HOME, '.gskills', 'set-aside', 'fixture-plain-helper'));
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper'))).toBe(false);
      expect(fs.readFileSync(path.join(env.HOME, '.gskills', 'set-aside', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('my edit');
      expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).skills['fixture-plain-helper']).toBeUndefined();
    });

    test('a failed install says what it left behind, refuses a fresh start, and --resume finishes it', () => {
      const root = testDir(h + '-resume');
      const flag = path.join(root, 'fail-now');
      fs.writeFileSync(flag, '');
      const real = whichReal(h === 'claude-code' ? 'claude' : 'gbrain');
      const shim = h === 'claude-code'
        ? shimBin(root, { claude: 'if [ "$1" = plugin ] && [ "$2" = install ] && [ -f "' + flag + '" ]; then echo "simulated failure" >&2; exit 1; fi\nexec "' + real + '" "$@"' })
        : shimBin(root, { gbrain: 'if [ "$1" = setup ] && [ "$2" = codex ] && [ -f "' + flag + '" ]; then echo "simulated failure" >&2; exit 1; fi\nexec "' + real + '" "$@"' });
      const env = makeEnv(root, { PATH: shim + ':' + process.env.PATH });
      const src = makeSource(root, 'skills-v1');
      const r = install(src, ['--yes', '--harness', h, '--json'], env);
      expect(r.status).toBe(1);
      const err = jsonError(r);
      expect(err.code).toBe(h === 'claude-code' ? 'GSKILLS_PLUGIN_INSTALL_FAILED' : 'GSKILLS_RESOLVER_SETUP_FAILED');
      expect(err.side_effects).toBe('partial');
      expect(err.retries_safe).toBeGreaterThan(0);
      expect(err.context.cause).toContain('simulated failure');
      expect(err.context.gbrain).toMatch(/^\d+\.\d+/);
      expect(readJson(path.join(env.HOME, '.gskills', 'install-journal.json')).status).toBe('failed');
      const again = install(src, ['--yes', '--harness', h, '--json'], env);
      expect(jsonError(again).code).toBe('GSKILLS_PARTIAL_INSTALL');
      fs.rmSync(flag);
      const resumed = install(src, ['--resume', '--yes', '--harness', h], env);
      expect(resumed.status, resumed.out).toBe(0);
      expect(resumed.stdout).toContain('done already: skills');
      expect(readJson(path.join(env.HOME, '.gskills', 'install-journal.json')).status).toBe('complete');
    });

    test('a session budget the user set is kept; skills are real files; a skill linked in from another folder counts as installed', () => {
      const root = testDir(h + '-budget');
      const env = makeEnv(root);
      expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
      expect(run('gbrain', ['config', 'set', 'skills.resolver.session_token_budget', '3000'], env).status).toBe(0);
      const elsewhere = path.join(root, 'elsewhere', 'fixture-meeting-prep');
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Linked in from elsewhere.\n---\n');
      const linkDir = h === 'claude-code' ? path.join(env.HOME, '.claude', 'skills') : path.join(env.HOME, '.agents', 'skills');
      fs.mkdirSync(linkDir, { recursive: true });
      fs.symlinkSync(elsewhere, path.join(linkDir, 'fixture-meeting-prep'));
      const src = makeSource(root, 'skills-v1');
      fs.rmSync(path.join(src, 'skills', 'fixture-plain-helper', 'notes.txt'));
      fs.symlinkSync(path.join(root, 'elsewhere', 'fixture-meeting-prep', 'SKILL.md'), path.join(src, 'skills', 'fixture-plain-helper', 'notes.txt'));
      const r = install(src, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(run('gbrain', ['config', 'get', 'skills.resolver.session_token_budget'], env).stdout.trim()).toBe('3000');
      const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
      expect(state.skills['fixture-meeting-prep']).toBeUndefined();
      expect(state.skipped.map((s) => s.name)).toEqual(['fixture-meeting-prep']);
      expect(r.stdout).toContain('Skipping "fixture-meeting-prep"');
      const notes = path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'notes.txt');
      expect(fs.lstatSync(notes).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(notes, 'utf8')).toContain('Linked in from elsewhere.');
    });

    test('a link to gskills\' own copy of a skill is not a second copy', () => {
      const root = testDir(h + '-ownlink');
      const env = makeEnv(root);
      const src = makeSource(root, 'skills-v1');
      const first = install(src, ['--yes', '--harness', h], env);
      expect(first.status, first.out).toBe(0);
      const linkDir = h === 'claude-code' ? path.join(env.HOME, '.claude', 'skills') : path.join(env.HOME, '.agents', 'skills');
      fs.mkdirSync(linkDir, { recursive: true });
      fs.symlinkSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-meeting-prep'), path.join(linkDir, 'fixture-meeting-prep'));
      const r = install(src, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).not.toContain('Skipping "fixture-meeting-prep"');
      expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).skills['fixture-meeting-prep']).toBeDefined();
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-meeting-prep', 'SKILL.md'))).toBe(true);
    });

    test('a same-named skill linked into the other harness\'s folder does not take gskills\' copy from this one', () => {
      const root = testDir(h + '-otherlink');
      const env = makeEnv(root);
      const elsewhere = path.join(root, 'elsewhere', 'fixture-meeting-prep');
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Linked in from elsewhere.\n---\n');
      const otherDir = h === 'claude-code' ? path.join(env.HOME, '.agents', 'skills') : path.join(env.HOME, '.claude', 'skills');
      fs.mkdirSync(otherDir, { recursive: true });
      fs.symlinkSync(elsewhere, path.join(otherDir, 'fixture-meeting-prep'));
      const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).not.toContain('Skipping "fixture-meeting-prep"');
      const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
      expect(state.skills['fixture-meeting-prep']).toBeDefined();
      expect(state.skills['fixture-meeting-prep'].left_out).toBeUndefined();
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-meeting-prep', 'SKILL.md'))).toBe(true);
    });

    test('skills the user already has from another source are skipped and recorded', () => {
      const root = testDir(h + '-dup');
      const env = makeEnv(root);
      const own = h === 'claude-code' ? path.join(env.HOME, '.claude', 'skills', 'fixture-plain-helper') : path.join(env.HOME, '.agents', 'skills', 'fixture-plain-helper');
      fs.mkdirSync(own, { recursive: true });
      fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: The user\'s own copy.\n---\n');
      const src = makeSource(root, 'skills-v1');
      const r = install(src, ['--yes', '--harness', h], env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).toContain('Skipping "fixture-plain-helper"');
      const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
      expect(state.skills['fixture-plain-helper']).toBeUndefined();
      expect(state.skipped.map((s) => s.name)).toEqual(['fixture-plain-helper']);
      expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper'))).toBe(false);
    });
  });
}

test('a resumed install builds the Claude Code plugin from the skills it left out the first time', () => {
  const root = testDir('both-resume-leftout');
  const flag = path.join(root, 'fail-now');
  fs.writeFileSync(flag, '');
  const shim = shimBin(root, { claude: 'if [ "$1" = plugin ] && [ "$2" = install ] && [ -f "' + flag + '" ]; then echo "simulated failure" >&2; exit 1; fi\nexec "' + whichReal('claude') + '" "$@"' });
  const env = makeEnv(root, { PATH: shim + ':' + process.env.PATH });
  const own = path.join(env.HOME, '.claude', 'skills', 'fixture-meeting-prep');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Claude\'s own copy.\n---\n');
  const src = makeSource(root, 'skills-v1');
  expect(install(src, ['--yes', '--harness', 'claude-code,codex'], env).status).toBe(1);
  fs.rmSync(flag);
  fs.rmSync(own, { recursive: true });
  const resumed = install(src, ['--resume', '--yes', '--harness', 'claude-code,codex'], env);
  expect(resumed.status, resumed.out).toBe(0);
  const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
  expect(state.skills['fixture-meeting-prep'].left_out).toEqual(['claude-code']);
  const plugin = path.join(env.HOME, '.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills');
  expect(fs.existsSync(path.join(plugin, 'fixture-meeting-prep'))).toBe(false);
  expect(fs.existsSync(path.join(plugin, 'fixture-plain-helper', 'SKILL.md'))).toBe(true);
  expect(JSON.stringify(state.pins?.['claude-code'] ?? [])).not.toContain('fixture-meeting-prep');
});

test('with both harnesses, a same-named skill in one harness\'s folder leaves gskills\' copy for the other harness only', () => {
  const root = testDir('both-onelink');
  const env = makeEnv(root);
  const elsewhere = path.join(root, 'elsewhere', 'fixture-meeting-prep');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Linked in from elsewhere.\n---\n');
  fs.mkdirSync(path.join(env.HOME, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(env.HOME, '.claude', 'skills', 'fixture-meeting-prep'));
  const codexOwn = path.join(env.HOME, '.agents', 'skills', 'fixture-plain-helper');
  fs.mkdirSync(codexOwn, { recursive: true });
  fs.writeFileSync(path.join(codexOwn, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: Codex\'s own copy.\n---\n');
  const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'claude-code,codex'], env);
  expect(r.status, r.out).toBe(0);
  expect(r.stdout).not.toContain('Skipping "fixture-meeting-prep"');
  expect(r.stdout).toContain('Leaving "fixture-meeting-prep" out of Claude Code');
  expect(r.stdout).toContain('Codex already has "fixture-plain-helper"');
  const state = readJson(path.join(env.HOME, '.gskills', 'state.json'));
  expect(state.skills['fixture-meeting-prep'].left_out).toEqual(['claude-code']);
  expect(state.skills['fixture-plain-helper'].left_out).toBeUndefined();
  expect(fs.existsSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-meeting-prep', 'SKILL.md'))).toBe(true);
  const plugin = path.join(env.HOME, '.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills');
  expect(fs.existsSync(path.join(plugin, 'fixture-meeting-prep'))).toBe(false);
  expect(fs.existsSync(path.join(plugin, 'fixture-plain-helper', 'SKILL.md'))).toBe(true);
  expect(JSON.stringify(state.pins?.['claude-code'] ?? [])).not.toContain('fixture-meeting-prep');
});

