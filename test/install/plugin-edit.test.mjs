import { expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pluginSkills } from '../../lib/install/claude.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { sourceSkills } from '../../lib/install/skills.mjs';
import { gskillsPaths, shellQuote } from '../../lib/install/util.mjs';
import { bun, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, run, snapshot, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(600_000);

// Claude Code (2.1.326 to 2.1.332) loads gskills' skills from the plugin folder
// in the local marketplace gskills builds, ~/.gskills/claude-marketplace, not
// from the copy in its own plugin cache. An edit there is the user's edit.
const SKILL = 'fixture-plain-helper';
const EDIT = '\nMy edit, made in the copy Claude Code loads.\n';
const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();
const loaded = (env, name = SKILL) => path.join(pluginSkills(gskillsPaths(env)), name, 'SKILL.md');
const mine = (env, name = SKILL) => path.join(env.HOME, '.gskills', 'skills', name, 'SKILL.md');
const cache = (env) => path.join(readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath, 'skills');
const text = (f) => fs.readFileSync(f, 'utf8');
const watched = (env) => ({ ...snapshot(path.join(env.HOME, '.gskills'), { skip: ['upgrade-diffs', 'traces'] }), ...snapshot(path.join(env.HOME, '.claude', 'plugins')) });
const outcome = (env, name = SKILL) => doctor(gskillsPaths(env)).skills.find((s) => s.name === name).outcome;

// v2 changes fixture-plain-helper; other changes only fixture-since-last-time.
function setup(label) {
  const root = testDir(label);
  const env = makeEnv(root);
  const v1 = makeSource(root, 'skills-v1');
  const v2 = makeSource(root, 'skills-v2');
  const other = makeSource(root, 'skills-v1', { name: 'v1-other' });
  fs.appendFileSync(path.join(other, 'skills', 'fixture-since-last-time', 'SKILL.md'), '\nOnly this skill changed.\n');
  const r = install(v1, ['--yes', '--harness', 'claude-code'], env);
  expect(r.status, r.out).toBe(0);
  return { root, env, v1, v2, other };
}

// The -e and -c flags below are util-linux's; macOS's BSD script has neither.
const utilLinuxScript = whichReal('script') && /util-linux/.test(spawnSync('script', ['--version'], { encoding: 'utf8' }).stdout ?? '');

// install.mjs in a pseudo-terminal, with the given answers typed in.
function installTTY(src, args, env, input) {
  const cmd = [bun(), path.join(src, 'install.mjs'), ...args].map(shellQuote).join(' ');
  const r = spawnSync('script', ['-qec', cmd, '/dev/null'], { env, encoding: 'utf8', input, cwd: env.HOME, timeout: 600_000 });
  return { status: r.status, out: r.stdout + r.stderr };
}

test('an edit in the copy Claude Code loads stops an upgrade that changes the skill, then --keep-mine keeps it loaded and --take-upstream replaces it', () => {
  const { env, v2 } = setup('plugin-edit-upgrade');
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  fs.appendFileSync(loaded(env), EDIT);
  expect(outcome(env)).toBe('unsaved');
  const before = watched(env);
  const stop = install(v2, ['--harness', 'claude-code', '--json'], env);
  expect(stop.status, stop.out).toBe(3);
  const err = jsonError(stop);
  expect(err.code).toBe('GSKILLS_UPGRADE_CONFLICT');
  expect(err.side_effects).toBe('none');
  expect(err.message).toContain('in the copy Claude Code loads (' + path.dirname(loaded(env)) + ')');
  const patch = text(path.join(env.HOME, '.gskills', 'upgrade-diffs', SKILL + '.patch'));
  expect(patch).toContain('Version 2.');
  expect(patch).toContain('My edit');
  expect(watched(env)).toEqual(before);

  const keep = install(v2, ['--harness', 'claude-code', '--keep-mine'], env);
  expect(keep.status, keep.out).toBe(0);
  expect(keep.out).toContain('Kept your edited versions of: ' + SKILL);
  expect(text(loaded(env))).toContain('My edit');
  expect(text(mine(env))).toContain('My edit');
  expect(text(path.join(cache(env), SKILL, 'SKILL.md'))).toContain('My edit');
  expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).skills[SKILL].digest).toBe(sourceSkills(v2).find((s) => s.name === SKILL).digest);
  expect(readJson(path.join(env.HOME, '.gskills', 'install-receipt.json')).skills[SKILL].status).toBe('kept');
  expect(outcome(env)).toBe('edit_retained');

  const again = install(v2, ['--harness', 'claude-code', '--json'], env);
  expect(again.status, again.out).toBe(0);
  expect(text(loaded(env))).toContain('My edit');

  const unsaved = install(v2, ['--harness', 'claude-code', '--take-upstream', '--json'], env);
  expect(jsonError(unsaved)).toMatchObject({ code: 'GSKILLS_UPGRADE_CONFLICT', side_effects: 'none' });
  expect(jsonError(unsaved).fix).toContain('mine save');
  expect(text(loaded(env))).toContain('My edit');
  expect(gskills(['mine', 'save'], env).status).toBe(0);
  const take = install(v2, ['--harness', 'claude-code', '--take-upstream'], env);
  expect(take.status, take.out).toBe(0);
  expect(text(loaded(env))).toContain('Version 2.');
  expect(text(loaded(env))).not.toContain('My edit');
});

test.skipIf(!utilLinuxScript)('with a terminal, the upgrade asks about an edit in the copy Claude Code loads, and keeping it keeps it loaded', () => {
  const { env, v2 } = setup('plugin-edit-tty');
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  fs.appendFileSync(loaded(env), EDIT);
  const r = installTTY(v2, ['--harness', 'claude-code'], env, 'k\n');
  expect(r.status, r.out).toBe(0);
  expect(r.out).toContain('You edited "' + SKILL + '" in the copy Claude Code loads');
  expect(r.out).toContain('Keep yours (k) or take the new one (t)?');
  expect(text(loaded(env))).toContain('My edit');
  expect(text(mine(env))).toContain('My edit');
});

test('an edit in the copy Claude Code loads stays through an upgrade that changes another skill and through the same release again', () => {
  const { env, v1, other } = setup('plugin-edit-other');
  fs.appendFileSync(loaded(env), EDIT);
  const up = install(other, ['--harness', 'claude-code', '--json'], env);
  expect(up.status, up.out).toBe(0);
  expect(text(loaded(env))).toContain('My edit');
  expect(text(loaded(env, 'fixture-since-last-time'))).toContain('Only this skill changed.');
  expect(outcome(env)).toBe('mine');
  fs.appendFileSync(loaded(env, 'fixture-recall-first'), EDIT);
  const same = install(other, ['--harness', 'claude-code', '--json'], env);
  expect(same.status, same.out).toBe(0);
  expect(text(loaded(env, 'fixture-recall-first'))).toContain('My edit');
  expect(text(mine(env, 'fixture-recall-first'))).toContain('My edit');
  const back = install(v1, ['--harness', 'claude-code', '--keep-mine'], env);
  expect(back.status, back.out).toBe(0);
  expect(text(loaded(env))).toContain('My edit');
});

// An install from before this version kept no record of what it built.
const forgetBuild = (env) => {
  const state = path.join(env.HOME, '.gskills', 'state.json');
  const { plugin_digests: recorded, ...older } = readJson(state);
  expect(Object.keys(recorded).sort()).toEqual(V1);
  fs.writeFileSync(state, JSON.stringify(older, null, 2) + '\n');
};

test('an install with no record of what it built rebuilds the copy Claude Code loads, as before, and says where the earlier copy is', () => {
  const { env, v2 } = setup('plugin-edit-old-state');
  forgetBuild(env);
  fs.appendFileSync(loaded(env), EDIT);
  const r = install(v2, ['--harness', 'claude-code', '--yes'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(loaded(env))).toContain('Version 2.');
  expect(text(loaded(env))).not.toContain('My edit');
  const earlier = r.out.match(/so a copy is in (\S+)\.$/m)[1];
  expect(text(path.join(earlier, 'SKILL.md'))).toContain('My edit');
  expect(readJson(path.join(env.HOME, '.gskills', 'state.json')).plugin_digests[SKILL]).toBeTruthy();
});

test('a copy Claude Code loads that a Codex-only upgrade left behind is not read as an edit and does not put the older skill back', () => {
  const root = testDir('plugin-edit-stale');
  const env = makeEnv(root);
  const [v1, v2] = [makeSource(root, 'skills-v1'), makeSource(root, 'skills-v2')];
  expect(install(v1, ['--yes', '--harness', 'claude-code,codex'], env).status).toBe(0);
  forgetBuild(env);
  const codexOnly = install(v2, ['--yes', '--harness', 'codex'], env);
  expect(codexOnly.status, codexOnly.out).toBe(0);
  expect(text(loaded(env))).not.toContain('Version 2.');
  const r = install(v2, ['--yes', '--harness', 'claude-code,codex'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(mine(env))).toContain('Version 2.');
  expect(text(loaded(env))).toContain('Version 2.');
  expect(readJson(path.join(env.HOME, '.gskills', 'install-receipt.json')).skills[SKILL].status).not.toBe('kept');
});

test('different edits in ~/.gskills/skills and in the copy Claude Code loads stop the install with both files named and nothing changed', () => {
  const { env, v1, v2 } = setup('plugin-edit-both');
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  fs.appendFileSync(loaded(env), EDIT);
  fs.appendFileSync(mine(env), '\nAnother edit.\n');
  const before = watched(env);
  for (const [src, args] of [[v2, []], [v2, ['--keep-mine']], [v2, ['--take-upstream']], [v1, []]]) {
    const r = install(src, ['--harness', 'claude-code', '--json', ...args], env);
    expect(r.status, r.out).toBe(3);
    const err = jsonError(r);
    expect(err.code).toBe('GSKILLS_PLUGIN_EDIT_CONFLICT');
    expect(err.side_effects).toBe('none');
    expect(err.message).toContain(mine(env) + ' and ' + loaded(env));
    expect(err.context).toMatchObject({ gskills_copy: path.dirname(mine(env)), claude_code_copy: path.dirname(loaded(env)) });
    expect(watched(env)).toEqual(before);
  }
  fs.copyFileSync(loaded(env), mine(env));
  const same = install(v2, ['--harness', 'claude-code', '--keep-mine'], env);
  expect(same.status, same.out).toBe(0);
  expect(text(loaded(env))).toContain('My edit');
});

test('gskills add and remove treat an edit in the copy Claude Code loads as the user\'s edit', () => {
  const root = testDir('plugin-edit-sets');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1', { extraSkills: ['skills-sets/fixture-extra-one', 'skills-sets/fixture-other-one'] });
  const sets = { default: { description: 'Every install.', skills: V1 }, reading: { description: 'Optional set reading.', skills: ['fixture-extra-one'] }, travel: { description: 'Optional set travel.', skills: ['fixture-other-one'] } };
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets }, null, 2) + '\n');
  expect(install(src, ['--yes', '--harness', 'claude-code', '--set', 'reading'], env).status).toBe(0);
  fs.appendFileSync(loaded(env), EDIT);
  const add = gskills(['add', 'travel'], env);
  expect(add.status, add.out).toBe(0);
  expect(text(loaded(env))).toContain('My edit');
  expect(fs.existsSync(loaded(env, 'fixture-other-one'))).toBe(true);

  fs.appendFileSync(loaded(env, 'fixture-extra-one'), EDIT);
  expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
  const before = watched(env);
  const stop = gskills(['remove', 'reading', '--json'], env);
  expect(stop.status, stop.out).toBe(3);
  expect(jsonError(stop).code).toBe('GSKILLS_UPGRADE_CONFLICT');
  expect(jsonError(stop).message).toContain('in a set being removed');
  expect(watched(env)).toEqual(before);
  const keep = gskills(['remove', 'reading', '--keep-mine'], env);
  expect(keep.status, keep.out).toBe(0);
  expect(text(loaded(env, 'fixture-extra-one'))).toContain('My edit');
  expect(text(mine(env, 'fixture-extra-one'))).toContain('My edit');
  expect(text(loaded(env))).toContain('My edit');
});

test('uninstall keeps an edit made in the copy Claude Code loads', () => {
  const root = testDir('plugin-edit-uninstall');
  const env = makeEnv(root);
  expect(run('gbrain', ['init', '--pglite', '--no-embedding'], env).status).toBe(0);
  const own = path.join(env.HOME, '.claude', 'skills', 'my-notes');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
  expect(run('gbrain', ['setup', 'claude-code', '--skill-loading', 'resolve', '--json'], env).status).toBe(0);
  expect(install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'claude-code'], env).status).toBe(0);
  fs.appendFileSync(loaded(env), EDIT);
  const r = gskills(['uninstall', '--yes'], env);
  expect(r.status, r.out).toBe(0);
  const rel = path.join('claude-marketplace', 'plugins', 'gsk', 'skills', SKILL);
  expect(r.out).toContain(rel);
  const kept = fs.readdirSync(env.HOME).find((n) => n.startsWith('gskills-kept-'));
  expect(text(path.join(env.HOME, kept, rel, 'SKILL.md'))).toContain('My edit');
  expect(fs.existsSync(path.join(env.HOME, '.gskills', 'claude-marketplace'))).toBe(false);
});

test('uninstall saves a kept edit before it removes the copies, so a later edit in the other copy never loses it', () => {
  const { env, v2 } = setup('plugin-edit-uninstall-kept');
  fs.appendFileSync(loaded(env), EDIT);
  expect(install(v2, ['--harness', 'claude-code', '--keep-mine'], env).status).toBe(0);
  fs.copyFileSync(path.join(v2, 'skills', SKILL, 'SKILL.md'), mine(env));
  const r = gskills(['uninstall', '--yes'], env);
  expect(r.out).toContain('gskills is uninstalled');
  const log = spawnSync('git', ['-C', path.join(env.HOME, '.gskills', 'mine'), 'log', '--format=%H', '--', 'skills/' + SKILL], { encoding: 'utf8' }).stdout.trim().split('\n');
  const shown = log.map((c) => spawnSync('git', ['-C', path.join(env.HOME, '.gskills', 'mine'), 'show', c + ':skills/' + SKILL + '/SKILL.md'], { encoding: 'utf8' }).stdout);
  expect(shown[0]).not.toContain('My edit');
  expect(shown.slice(1).some((t) => t.includes('My edit'))).toBe(true);
});

test('an edit in the copy Claude Code loads goes to set-aside with the skill when another source now provides it', () => {
  const { env, v1 } = setup('plugin-edit-set-aside');
  fs.appendFileSync(loaded(env), EDIT);
  const own = path.join(env.HOME, '.claude', 'skills', SKILL);
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: ' + SKILL + '\ndescription: Claude\'s own copy.\n---\n');
  const r = install(v1, ['--harness', 'claude-code', '--json'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(path.join(env.HOME, '.gskills', 'set-aside', SKILL, 'SKILL.md'))).toContain('My edit');
  expect(fs.existsSync(loaded(env))).toBe(false);
});

test('an edit in the copy Claude Code loads goes to set-aside when another source provides the skill and ~/.gskills/skills no longer has it', () => {
  const { env, v1 } = setup('plugin-edit-set-aside-only-copy');
  fs.appendFileSync(loaded(env), EDIT);
  fs.rmSync(path.dirname(mine(env)), { recursive: true });
  const own = path.join(env.HOME, '.claude', 'skills', SKILL);
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: ' + SKILL + '\ndescription: Claude\'s own copy.\n---\n');
  const r = install(v1, ['--harness', 'claude-code', '--json'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(path.join(env.HOME, '.gskills', 'set-aside', SKILL, 'SKILL.md'))).toContain('My edit');
});

test('a kept skill holding a link, edited only in the copy Claude Code loads, is kept and not a two-copy conflict', () => {
  const { env, v1 } = setup('plugin-edit-linked');
  fs.symlinkSync(mine(env, 'fixture-recall-first'), path.join(path.dirname(mine(env, 'fixture-recall-first')), 'linked.md'));
  expect(install(v1, ['--harness', 'claude-code', '--keep-mine'], env).status).toBe(0);
  fs.appendFileSync(loaded(env, 'fixture-recall-first'), EDIT);
  const r = install(v1, ['--harness', 'claude-code', '--json'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(loaded(env, 'fixture-recall-first'))).toContain('My edit');
  expect(text(mine(env, 'fixture-recall-first'))).toContain('My edit');
  expect(fs.lstatSync(path.join(path.dirname(mine(env, 'fixture-recall-first')), 'linked.md')).isSymbolicLink()).toBe(true);
});

test('a --take-upstream upgrade that stopped before the plugin was rebuilt finishes when it is run again', () => {
  const { env, v2 } = setup('plugin-edit-again');
  fs.appendFileSync(loaded(env), EDIT);
  const killed = run(process.execPath, ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(v2, 'install.mjs'), '--harness', 'claude-code', '--take-upstream'], { ...env, GSKILLS_TEST_INTERRUPT_STEP: 'claude-plugin', GSKILLS_TEST_INTERRUPT_AT: 'start' });
  expect(killed.status, killed.out).not.toBe(0);
  expect(text(loaded(env))).toContain('My edit');
  const r = install(v2, ['--harness', 'claude-code', '--take-upstream'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(loaded(env))).toContain('Version 2.');
});

test('an edit to Claude Code\'s plugin cache copy, which Claude Code does not read, is not reported or carried; damage to the loaded copy is repaired; an unregistered plugin reads as missing', () => {
  const { env, v2 } = setup('plugin-cache-edit');
  fs.appendFileSync(path.join(cache(env), SKILL, 'SKILL.md'), EDIT);
  expect(doctor(gskillsPaths(env)).status).toBe('ok');
  const r = install(v2, ['--harness', 'claude-code', '--json'], env);
  expect(r.status, r.out).toBe(0);
  expect(text(loaded(env))).toContain('Version 2.');
  expect(text(loaded(env))).not.toContain('My edit');

  fs.rmSync(path.dirname(loaded(env)), { recursive: true });
  fs.writeFileSync(path.dirname(loaded(env)), 'a file where the skill folder should be\n');
  const repair = install(v2, ['--harness', 'claude-code', '--take-upstream', '--json'], env);
  expect(repair.status, repair.out).toBe(0);
  expect(text(loaded(env))).toContain('Version 2.');

  const records = path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json');
  const doc = readJson(records);
  delete doc.plugins['gsk@gsk-local'];
  fs.writeFileSync(records, JSON.stringify(doc));
  expect(outcome(env)).toBe('missing');
});
