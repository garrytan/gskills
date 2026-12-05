import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildMarketplace, pluginSkills } from '../../lib/install/claude.mjs';
import { saveFirst } from '../../lib/install/main.mjs';
import { applyMerges, baseOf, SOURCES } from '../../lib/install/mine.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { sourceSkills } from '../../lib/install/skills.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { bun, git, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, run, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

// gskills mine inside the installer: installs and upgrades save first, both
// copies a harness loads are read, the receipt names where each skill comes
// from, and doctor reads the history.
const SKILL = 'fixture-plain-helper';
const EDIT = '\nMy edit.\n';
const gs = (env) => env.GSKILLS_HOME ?? path.join(env.HOME, '.gskills');
const codexCopy = (env, name = SKILL) => path.join(gs(env), 'skills', name, 'SKILL.md');
const claudeCopy = (env, name = SKILL) => path.join(pluginSkills(gskillsPaths(env)), name, 'SKILL.md');
const text = (f) => fs.readFileSync(f, 'utf8');
const records = (env) => JSON.parse(git(path.join(gs(env), 'mine'), 'cat-file', 'blob', 'refs/gskills/records:records.json')).skills;
const versionsOf = (env, name = SKILL) => JSON.parse(gskills(['mine', 'log', name, '--json'], env).stdout.trim().split('\n').pop()).versions;
const outcome = (env, name = SKILL) => doctor(gskillsPaths(env), env).skills.find((s) => s.name === name);
const digestOf = (src, name = SKILL) => sourceSkills(src).find((s) => s.name === name).digest;
const mineJson = (env, ...args) => {
  const r = gskills(['mine', ...args, '--json'], env);
  const last = r.stdout.trim().split('\n').pop();
  return { ...r, json: last && last.startsWith('{"schema"') ? JSON.parse(last) : null, error: jsonError(r) };
};

function setup(label, harness = 'claude-code') {
  const root = testDir(label);
  const env = makeEnv(root);
  const v1 = makeSource(root, 'skills-v1');
  const v2 = makeSource(root, 'skills-v2');
  const r = install(v1, ['--yes', '--harness', harness], env);
  expect(r.status, r.out).toBe(0);
  return { root, env, v1, v2 };
}

describe('installs save first', () => {
  test('an edited skill is saved before a no-terminal upgrade that changes it, kept without a question, and recorded with its commit and base', () => {
    const { env, v1, v2 } = setup('mine-install-upgrade', 'codex');
    fs.appendFileSync(codexCopy(env), EDIT);
    const up = install(v2, ['--harness', 'codex'], env);
    expect(up.status, up.out).toBe(0);
    expect(up.out).toContain('Saved your own skills first: ' + SKILL);
    expect(up.out).toContain('Keeping your saved version of "' + SKILL + '"');
    expect(text(codexCopy(env))).toContain('My edit.');
    expect(fs.existsSync(path.join(gs(env), 'upgrade-diffs', SKILL + '.patch'))).toBe(true);
    const [saved] = versionsOf(env);
    const entry = readJson(path.join(gs(env), 'install-receipt.json')).skills[SKILL];
    expect(entry).toMatchObject({ status: 'kept', source: { id: 'edited', commit: saved.commit, base: digestOf(v1) } });
    expect(readJson(path.join(gs(env), 'install-receipt.json')).skills['fixture-recall-first'].source).toEqual({ id: 'release' });
    expect(readJson(path.join(gs(env), 'state.json')).skills[SKILL]).toMatchObject({ digest: digestOf(v2), base: digestOf(v1) });
    expect(records(env)[SKILL]).toMatchObject({ kind: 'edited', base_digest: digestOf(v1), base_from: 'install' });
    expect(outcome(env)).toMatchObject({ outcome: 'mine', commit: saved.commit });
    expect(doctor(gskillsPaths(env), env)).toMatchObject({ status: 'ok', mine: { exists: true, autosave: 'on', problem: null } });

    const again = install(v2, ['--harness', 'codex'], env);
    expect(again.status, again.out).toBe(0);
    expect(again.out).not.toContain('Saved your own skills first');
    expect(versionsOf(env)).toHaveLength(1);
  });

  test('with autosave off an unsaved edit still stops a no-terminal upgrade, and status and doctor never save or migrate', () => {
    const { env, v2 } = setup('mine-install-off', 'codex');
    expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
    fs.appendFileSync(codexCopy(env), EDIT);
    const before = snapshot(gs(env), { skip: ['traces'] });
    for (const args of [['mine', 'status'], ['doctor'], ['status'], ['mine', 'status', '--json'], ['doctor', '--json']]) gskills(args, env);
    expect(outcome(env)).toMatchObject({ outcome: 'unsaved', code: 'GSKILLS_DOCTOR_UNSAVED' });
    expect(snapshot(gs(env), { skip: ['traces'] })).toEqual(before);
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
    const stop = install(v2, ['--harness', 'codex', '--json'], env);
    expect(stop.status, stop.out).toBe(3);
    expect(jsonError(stop).code).toBe('GSKILLS_UPGRADE_CONFLICT');
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
  });
});

describe('the copy Claude Code loads', () => {
  test('an edit there is saved by the upgrade, copied into ~/.gskills/skills, and survives it', () => {
    const { env, v2 } = setup('mine-install-claude');
    fs.appendFileSync(claudeCopy(env), EDIT);
    expect(outcome(env)).toMatchObject({ outcome: 'unsaved', where: path.dirname(claudeCopy(env)) });
    const up = install(v2, ['--harness', 'claude-code'], env);
    expect(up.status, up.out).toBe(0);
    expect(text(claudeCopy(env))).toContain('My edit.');
    expect(text(codexCopy(env))).toContain('My edit.');
    expect(versionsOf(env)).toHaveLength(1);
    expect(git(path.join(gs(env), 'mine'), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('My edit.');
    expect(Object.keys(records(env)[SKILL].copies).sort()).toEqual(['claude-code', 'codex']);
    expect(outcome(env).outcome).toBe('mine');
  });

  test('an edit in Claude Code and then one in Codex are both saved, each copied into the other', () => {
    const { env } = setup('mine-install-both-ways');
    fs.appendFileSync(claudeCopy(env), '\nFirst, in Claude Code.\n');
    const one = mineJson(env, 'save');
    expect(one.status, one.out).toBe(0);
    expect(one.json.saved[0]).toMatchObject({ skill: SKILL, from: 'claude-code', refreshed: ['codex'] });
    expect(text(codexCopy(env))).toContain('First, in Claude Code.');
    fs.appendFileSync(codexCopy(env), '\nThen, in Codex.\n');
    const two = mineJson(env, 'save');
    expect(two.json.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: ['claude-code'] });
    expect(text(claudeCopy(env))).toContain('Then, in Codex.');
    expect(versionsOf(env)).toHaveLength(2);
    expect(mineJson(env, 'save').json.saved).toEqual([]);
  });

  test('different edits in both copies are held with both named, and --from keeps one', () => {
    const { env } = setup('mine-install-differ');
    fs.appendFileSync(claudeCopy(env), '\nClaude Code edit.\n');
    fs.appendFileSync(codexCopy(env), '\nCodex edit.\n');
    const st = mineJson(env, 'status').json.skills.find((s) => s.name === SKILL);
    expect(st).toMatchObject({ state: 'copies-differ', code: 'GSKILLS_MINE_COPIES_DIFFER', copies: { codex: path.dirname(codexCopy(env)), 'claude-code': path.dirname(claudeCopy(env)) } });
    expect(gskills(['mine', 'status'], env).stdout).toContain('--from claude-code');
    const r = mineJson(env, 'save');
    expect(r.error.code).toBe('GSKILLS_MINE_COPIES_DIFFER');
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
    const held = fs.readdirSync(path.join(gs(env), 'held', SKILL)).sort();
    expect(held.map((d) => d.replace(/^\d{8}T\d{6}Z/, '')).sort()).toEqual(['-claude-code', '-codex']);
    expect(gskills(['mine', 'save', '--from', 'codex'], env).status).toBe(2);
    const keep = mineJson(env, 'save', SKILL, '--from', 'claude-code');
    expect(keep.status, keep.out).toBe(0);
    expect(text(codexCopy(env))).toContain('Claude Code edit.');
    expect(text(codexCopy(env))).not.toContain('Codex edit.');
    const codexHeld = held.find((d) => d.endsWith('-codex'));
    expect(text(path.join(gs(env), 'held', SKILL, codexHeld, 'SKILL.md'))).toContain('Codex edit.');
  });

  test('an edit to the copy in Claude Code\'s plugin cache, which it does not read, is never saved', () => {
    const { env } = setup('mine-install-cache');
    const installed = readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath;
    fs.appendFileSync(path.join(installed, 'skills', SKILL, 'SKILL.md'), EDIT);
    const r = mineJson(env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved).toEqual([]);
    expect(mineJson(env, 'status').json.skills).toEqual([]);
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
  });

  test('two gskills homes each save only from their own Claude Code folder', () => {
    const { root, env, v1 } = setup('mine-install-two-homes');
    const other = { ...env, GSKILLS_HOME: path.join(root, 'second-home') };
    const r = install(v1, ['--yes', '--harness', 'claude-code'], other);
    expect(r.status, r.out).toBe(0);
    fs.appendFileSync(claudeCopy(env), EDIT);
    expect(mineJson(other, 'save').json.saved).toEqual([]);
    expect(fs.existsSync(path.join(gs(other), 'mine'))).toBe(false);
    expect(mineJson(env, 'save').json.saved.map((s) => s.skill)).toEqual([SKILL]);
  });
});

describe('migration of an existing install', () => {
  test('a kept edit is saved with the base it started from: from the install, from the journal of an older gskills, or unknown', () => {
    const { env, v1, v2 } = setup('mine-install-migrate', 'codex');
    expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
    fs.appendFileSync(codexCopy(env), EDIT);
    expect(install(v2, ['--harness', 'codex', '--keep-mine'], env).status).toBe(0);
    const state = path.join(gs(env), 'state.json');
    expect(readJson(state).skills[SKILL]).toMatchObject({ digest: digestOf(v2), base: digestOf(v1) });

    const older = readJson(state);
    delete older.skills[SKILL].base;
    fs.writeFileSync(state, JSON.stringify(older));
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(records(env)[SKILL]).toMatchObject({ kind: 'edited', base_digest: digestOf(v1), base_from: 'journal' });

    fs.rmSync(path.join(gs(env), 'mine'), { recursive: true });
    fs.rmSync(path.join(gs(env), 'install-journal.json'));
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(records(env)[SKILL]).toMatchObject({ kind: 'edited', base_unknown: true });
    expect(records(env)[SKILL].base_digest).toBeUndefined();
    expect(gskills(['mine', 'status'], env).stdout).toContain('does not know which of its versions your edit started from');
  });

  test('an edit made only in the copy Claude Code loads, before autosave, is saved by the next install with its base', () => {
    const { env, v1, v2 } = setup('mine-install-migrate-claude');
    expect(gskills(['mine', 'autosave', 'off'], env).status).toBe(0);
    fs.appendFileSync(claudeCopy(env), EDIT);
    expect(install(v1, ['--harness', 'claude-code'], env).status).toBe(0);
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
    expect(gskills(['mine', 'autosave', 'on'], env).status).toBe(0);
    const up = install(v2, ['--harness', 'claude-code'], env);
    expect(up.status, up.out).toBe(0);
    expect(records(env)[SKILL]).toMatchObject({ kind: 'edited', base_digest: digestOf(v1) });
    expect(text(claudeCopy(env))).toContain('My edit.');
  });
});

describe('sources', () => {
  test('a skill of your own, once saved, loads in Claude Code too, is in the receipt as your own, and a SKILL.md over 64 KB is kept', () => {
    const { env, v1 } = setup('mine-install-own');
    const own = path.join(gs(env), 'skills', 'my-long-notes');
    fs.mkdirSync(own);
    const head = '---\nname: my-long-notes\ndescription: Use when the user asks for the long notes.\n---\n\n';
    fs.writeFileSync(path.join(own, 'SKILL.md'), head + 'x'.repeat(64 * 1024 + 1 - head.length));
    expect(fs.statSync(path.join(own, 'SKILL.md')).size).toBe(64 * 1024 + 1);
    const r = install(v1, ['--harness', 'claude-code'], env);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Saved your own skills first: my-long-notes');
    expect(text(claudeCopy(env, 'my-long-notes'))).toBe(text(path.join(own, 'SKILL.md')));
    const entry = readJson(path.join(gs(env), 'install-receipt.json')).skills['my-long-notes'];
    expect(entry).toMatchObject({ status: 'own', source: { id: 'own', commit: versionsOf(env, 'my-long-notes')[0].commit } });
    expect(outcome(env, 'my-long-notes').outcome).toBe('mine');
    expect(readJson(path.join(gs(env), 'state.json')).skills['my-long-notes']).toBeUndefined();
  });

  test('a history-only source is never installed or saved again', () => {
    expect(Object.entries(SOURCES).filter(([, v]) => v === 'history only').map(([k]) => k).sort()).toEqual(['host', 'tracked']);
    const { env, v1 } = setup('mine-install-history-only', 'codex');
    const own = path.join(gs(env), 'skills', 'agent-notes');
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: agent-notes\ndescription: Use when the agent files notes.\n---\n\nFile them.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const repo = path.join(gs(env), 'mine');
    const recs = JSON.parse(git(repo, 'cat-file', 'blob', 'refs/gskills/records:records.json'));
    recs.skills['agent-notes'].kind = 'host';
    const file = path.join(testDir('mine-install-records'), 'records.json');
    fs.writeFileSync(file, JSON.stringify(recs));
    const blob = git(repo, 'hash-object', '-w', file);
    const tree = spawnSync('git', ['-C', repo, 'mktree'], { input: '100644 blob ' + blob + '\trecords.json\n', encoding: 'utf8' }).stdout.trim();
    git(repo, 'update-ref', 'refs/gskills/records', git(repo, 'commit-tree', tree, '-m', 'records'));
    fs.appendFileSync(path.join(own, 'SKILL.md'), '\nMore.\n');
    expect(mineJson(env, 'save').json.saved).toEqual([]);
    expect(mineJson(env, 'status').json.skills.map((s) => s.name)).not.toContain('agent-notes');
    expect(install(v1, ['--harness', 'codex'], env).status).toBe(0);
    expect(readJson(path.join(gs(env), 'install-receipt.json')).skills['agent-notes']).toBeUndefined();
  });

  test('the Claude Code plugin name is a parameter of the marketplace gskills builds', () => {
    const root = testDir('mine-install-plugin-name');
    const paths = gskillsPaths(makeEnv(root));
    fs.mkdirSync(path.join(paths.skills, 'one'), { recursive: true });
    fs.writeFileSync(path.join(paths.skills, 'one', 'SKILL.md'), '---\nname: one\ndescription: One.\n---\n');
    buildMarketplace(paths, ['one'], '1.0.0', 'gsk-other');
    expect(pluginSkills(paths, 'gsk-other')).toBe(path.join(paths.marketplace, 'plugins', 'gsk-other', 'skills'));
    expect(fs.existsSync(path.join(pluginSkills(paths, 'gsk-other'), 'one', 'SKILL.md'))).toBe(true);
    expect(readJson(path.join(paths.marketplace, '.claude-plugin', 'marketplace.json')).plugins[0]).toMatchObject({ name: 'gsk-other', source: './plugins/gsk-other' });
    expect(readJson(path.join(paths.marketplace, 'plugins', 'gsk-other', '.claude-plugin', 'plugin.json')).name).toBe('gsk-other');
  });
});

describe('review fixes', () => {
  test('on an install from an older gskills, a save from the Codex copy leaves an edited Claude Code copy as it is', () => {
    const { env } = setup('mine-install-older-claude');
    const st = path.join(gs(env), 'state.json');
    const state = readJson(st);
    delete state.plugin_digests;
    fs.writeFileSync(st, JSON.stringify(state, null, 2) + '\n');
    fs.appendFileSync(claudeCopy(env), '\nClaude Code edit.\n');
    fs.appendFileSync(codexCopy(env), '\nCodex edit.\n');
    const r = mineJson(env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: [] });
    expect(text(claudeCopy(env))).toContain('Claude Code edit.');
    expect(text(claudeCopy(env))).not.toContain('Codex edit.');
    expect(records(env)[SKILL].copies).not.toHaveProperty('claude-code');
  });

  test('gskills rollback saves an unsaved edit before it restores', () => {
    const { env } = setup('mine-install-rollback-cli', 'codex');
    fs.appendFileSync(codexCopy(env), EDIT);
    const r = gskills(['rollback', '--force'], env);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Saved your own skills first: ' + SKILL);
    expect(git(path.join(gs(env), 'mine'), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('My edit.');
  });

  test('save --from naming a copy the skill does not have is refused and saves nothing', () => {
    const { env } = setup('mine-install-from-missing');
    const own = path.join(gs(env), 'skills', 'my-notes');
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks for their notes.\n---\n');
    const r = mineJson(env, 'save', 'my-notes', '--from', 'claude-code');
    expect(r.status).toBe(2);
    expect(r.error.code).toBe('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
  });
});

describe('second-model review fixes', () => {
  test('a copy folder whose SKILL.md is gone is left as it is when the other copy is saved', () => {
    const { env } = setup('mine-install-no-skill-md');
    const dir = path.dirname(claudeCopy(env));
    fs.renameSync(claudeCopy(env), path.join(dir, 'SKILL.md.bak'));
    fs.writeFileSync(path.join(dir, 'notes.md'), 'My notes.\n');
    fs.appendFileSync(codexCopy(env), EDIT);
    const r = mineJson(env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: [] });
    expect(fs.readdirSync(dir)).toEqual(expect.arrayContaining(['SKILL.md.bak', 'notes.md']));
    expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(false);
  });

  test('a copy reached through a linked folder is never swapped', () => {
    const { root, env } = setup('mine-install-linked-parent');
    const skills = pluginSkills(gskillsPaths(env));
    const outside = path.join(root, 'outside-skills');
    fs.renameSync(skills, outside);
    fs.symlinkSync(outside, skills);
    const before = text(path.join(outside, SKILL, 'SKILL.md'));
    fs.appendFileSync(codexCopy(env), EDIT);
    const r = mineJson(env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: [] });
    expect(text(path.join(outside, SKILL, 'SKILL.md'))).toBe(before);
  });

  test('a skill of your own that is held back now is not built into the Claude Code plugin, even after an earlier save', () => {
    const { env, v1 } = setup('mine-install-own-flagged');
    const own = path.join(gs(env), 'skills', 'my-contacts');
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: my-contacts\ndescription: Use when the user asks who to call.\n---\n\nAsk the user.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v1, ['--yes', '--harness', 'claude-code'], env).status).toBe(0);
    expect(fs.existsSync(claudeCopy(env, 'my-contacts'))).toBe(true);
    fs.appendFileSync(path.join(own, 'SKILL.md'), '\nEmail ' + 'jane.doe' + '@' + 'mailbox.org.\n');
    const r = install(v1, ['--yes', '--harness', 'claude-code'], env);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Held back my-contacts');
    expect(fs.existsSync(claudeCopy(env, 'my-contacts'))).toBe(false);
  });

  test('a first install that keeps a skill already in ~/.gskills/skills records an unknown starting copy instead of failing', () => {
    const root = testDir('mine-install-first-keep');
    const env = makeEnv(root);
    const dir = path.join(gs(env), 'skills', SKILL);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + SKILL + '\ndescription: Mine from before.\n---\n');
    const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'codex'], env);
    expect(r.status, r.out).toBe(0);
    expect(text(codexCopy(env))).toContain('Mine from before.');
  });

  test('doctor reports the Claude Code copy of a saved edit missing', () => {
    const { env } = setup('mine-install-doctor-missing');
    fs.appendFileSync(codexCopy(env), EDIT);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(outcome(env).outcome).toBe('mine');
    fs.rmSync(path.dirname(claudeCopy(env)), { recursive: true });
    expect(outcome(env).outcome).toBe('missing');
    expect(doctor(gskillsPaths(env), env).status).not.toBe('ok');
  });

  test('the same edit in both copies records both, so the skill reads as saved', () => {
    const { env } = setup('mine-install-same-edit');
    fs.appendFileSync(codexCopy(env), EDIT);
    fs.appendFileSync(claudeCopy(env), EDIT);
    const r = mineJson(env, 'save');
    expect(r.status, r.out).toBe(0);
    const rec = records(env)[SKILL];
    expect(rec.copies.codex).toBe(rec.copies['claude-code']);
    expect(mineJson(env, 'status').json.skills.find((s) => s.name === SKILL).state).toBe('saved');
    expect(outcome(env).outcome).toBe('mine');
  });

  test('saving first is skipped while an install has stopped part way', () => {
    const { env } = setup('mine-install-stopped', 'codex');
    const paths = gskillsPaths(env);
    const journal = readJson(paths.journal);
    fs.writeFileSync(paths.journal, JSON.stringify({ ...journal, status: 'failed' }));
    fs.appendFileSync(codexCopy(env), EDIT);
    const lines = [];
    saveFirst(paths, env, readJson(paths.state), (s) => lines.push(s));
    expect(lines.join('\n')).toContain('stopped part way');
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
  });

  test('an unreadable receipt makes the starting copy of a kept edit unknown, never an error', () => {
    const { env } = setup('mine-install-bad-receipt', 'codex');
    const paths = gskillsPaths(env);
    fs.writeFileSync(paths.receipt, '{');
    expect(baseOf(paths, readJson(paths.state), SKILL)).toEqual({ base_unknown: true });
    expect(baseOf(paths, null, SKILL)).toEqual({});
  });
});

describe('final review fixes', () => {
  test('a copy whose files gskills cannot keep is never replaced by a save from the other copy', () => {
    const { env } = setup('mine-install-target-problems');
    const dir = path.dirname(claudeCopy(env));
    fs.writeFileSync(path.join(dir, '.gitattributes'), '* text=auto\n');
    fs.appendFileSync(codexCopy(env), EDIT);
    const r = mineJson(env, 'save', SKILL, '--from', 'codex');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: [] });
    expect(text(path.join(dir, '.gitattributes'))).toBe('* text=auto\n');
  });

  test('a private copy stays private when a save is copied into it', () => {
    const { env } = setup('mine-install-private-copy');
    const dir = path.dirname(claudeCopy(env));
    for (const f of fs.readdirSync(dir)) fs.chmodSync(path.join(dir, f), 0o600);
    fs.chmodSync(dir, 0o700);
    fs.appendFileSync(codexCopy(env), EDIT);
    const r = mineJson(env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved[0]).toMatchObject({ skill: SKILL, from: 'codex', refreshed: ['claude-code'] });
    expect(text(claudeCopy(env))).toContain('My edit.');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of fs.readdirSync(dir)) expect(fs.statSync(path.join(dir, f)).mode & 0o077).toBe(0);
  });
});

describe('what an install says after saving first', () => {
  test('a dry run names an edit not saved yet, since a real run saves it first, and saves nothing itself', () => {
    const { env, v2 } = setup('mine-install-dry-note', 'codex');
    fs.appendFileSync(codexCopy(env), EDIT);
    const dry = install(v2, ['--dry-run', '--harness', 'codex'], env);
    expect(dry.out).toContain('Not saved yet: ' + SKILL + '. A real run saves it to your history first');
    expect(fs.existsSync(path.join(gs(env), 'mine'))).toBe(false);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--dry-run', '--harness', 'codex'], env).out).not.toContain('Not saved yet');
  });

  test('a no-terminal conflict after the save first says which skills it saved instead of saying nothing changed', () => {
    const { env, v2 } = setup('mine-install-stop-wording', 'codex');
    fs.appendFileSync(codexCopy(env), '\nWrite to ' + 'jane.doe' + '@' + 'mailbox.org\n');
    fs.appendFileSync(codexCopy(env, 'fixture-recall-first'), EDIT);
    const stop = install(v2, ['--harness', 'codex', '--json'], env);
    expect(stop.status, stop.out).toBe(3);
    const e = jsonError(stop);
    expect(e.code).toBe('GSKILLS_UPGRADE_CONFLICT');
    expect(e.message).toContain('no installed skill was changed');
    expect(e.message).not.toContain('nothing was changed');
    expect(e.recovery).toContain('saved your own skills fixture-recall-first to your history');
    expect(versionsOf(env, 'fixture-recall-first')).toHaveLength(1);
  });

  test('doctor reports a skill of your own that you deleted as removed, not as a mismatch', () => {
    const { env, v1 } = setup('mine-install-own-removed', 'codex');
    const own = path.join(gs(env), 'skills', 'my-notes');
    fs.mkdirSync(own);
    fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v1, ['--yes', '--harness', 'codex'], env).status).toBe(0);
    expect(readJson(path.join(gs(env), 'install-receipt.json')).skills['my-notes'].status).toBe('own');
    fs.rmSync(own, { recursive: true });
    expect(outcome(env, 'my-notes')).toMatchObject({ outcome: 'removed', code: 'GSKILLS_DOCTOR_REMOVED' });
    const d = doctor(gskillsPaths(env), env);
    expect(d).toMatchObject({ status: 'ok', counts: { removed: 1, missing: 0 } });
    expect(gskills(['doctor'], env).status).toBe(0);
    expect(versionsOf(env, 'my-notes')).toHaveLength(1);
  });
});

// Upgrades merge a new release into saved edits, from the version each edit
// started from: one question, --mine-merge auto, waiting merges that
// gskills mine merge applies or declines, clashes that upstream-skill-sync
// merges by hand, and rollbacks that put the edit back as a new version.
describe('upgrades merge into your saved edits', () => {
  const DESC = 'description: Format a table when asked.';
  const MY_DESC = 'description: Format a table when asked, in my own words.';
  const editDescription = (env, file = codexCopy(env)) => fs.writeFileSync(file, text(file).replace(DESC, MY_DESC));
  const OTHER = 'fixture-since-last-time';
  const repoOf = (env) => path.join(gs(env), 'mine');
  const subject = (env, name = SKILL) => git(repoOf(env), 'log', '-1', '--format=%s', 'main', '--', 'skills/' + name);
  const patch = (env, name = SKILL) => path.join(gs(env), 'upgrade-diffs', name + '.patch');
  const v3Of = (root) => {
    const v3 = makeSource(root, 'skills-v2', { name: 'skills-v3' });
    const f = path.join(v3, 'skills', SKILL, 'SKILL.md');
    fs.writeFileSync(f, text(f).replace('Version 2.', 'Version 3.'));
    return v3;
  };

  test('with no terminal a clean merge waits beside a clash, gskills mine merge applies it to both copies, and upstream-skill-sync applies the clash', async () => {
    const { env, v1, v2 } = setup('mine-merge-wait');
    editDescription(env);
    fs.appendFileSync(codexCopy(env, OTHER), EDIT);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const up = install(v2, ['--harness', 'claude-code'], env);
    expect(up.status, up.out).toBe(0);
    expect(up.out).toContain('They wait: gskills mine merge ' + SKILL + ' applies them');
    expect(up.out).toContain('Its changes clash with yours in SKILL.md');
    expect(text(codexCopy(env))).toContain('Version 1.');
    const waiting = mineJson(env, 'status').json.skills.filter((s) => s.pending_merge).map((s) => [s.name, s.pending_merge.state]).sort();
    expect(waiting).toEqual([[SKILL, 'clean'], [OTHER, 'clash']]);
    expect(gskills(['mine', 'status'], env).stdout).toContain('merges cleanly with your edits, waiting');
    expect(fs.existsSync(patch(env))).toBe(true);

    const m = mineJson(env, 'merge', SKILL);
    expect(m.status, m.out).toBe(0);
    expect(m.json.applied.map((a) => a.skill)).toEqual([SKILL]);
    for (const f of [codexCopy(env), claudeCopy(env)]) {
      expect(text(f)).toContain(MY_DESC);
      expect(text(f)).toContain('Version 2.');
    }
    expect(subject(env)).toContain('Merge gskills');
    expect(fs.existsSync(patch(env))).toBe(false);
    expect(readJson(path.join(gs(env), 'state.json')).skills[SKILL].base).toBe(digestOf(v2));
    expect(records(env)[SKILL]).toMatchObject({ base_digest: digestOf(v2), base_from: 'merge' });
    expect(records(env)[SKILL].pending).toBeUndefined();
    expect(mineJson(env, 'status').json.skills.find((s) => s.name === SKILL).state).toBe('saved');

    const clash = mineJson(env, 'merge', OTHER);
    expect(clash.status).toBe(3);
    expect(clash.error.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    expect(text(codexCopy(env, OTHER))).toContain('Version 1.');
    fs.appendFileSync(codexCopy(env, OTHER), '\nLater.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);

    const { applyMerge, findCopies, mergeSkill } = await import('../../skills/upstream-skill-sync/scripts/merge.mjs');
    const f = findCopies(OTHER, { gskills: gs(env) });
    expect(f.ok, f.error).toBe(true);
    expect(f.why).toContain('refs/gskills/base/' + OTHER);
    expect(text(path.join(f.base, 'SKILL.md'))).toContain('Version 1.');
    const out = path.join(testDir('mine-merge-wait-out'), 'merged');
    const r = mergeSkill(f.mine, f.base, f.new, out);
    expect(r.clean).toBe(false);
    expect(mineJson(env, 'merge', OTHER, '--apply', out).error.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    fs.writeFileSync(path.join(out, 'SKILL.md'), text(path.join(f.new, 'SKILL.md')) + EDIT + '\nLater.\n');
    fs.writeFileSync(path.join(out, 'notes.md.new'), 'left beside');
    expect(mineJson(env, 'merge', OTHER, '--apply', out).error.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    fs.rmSync(path.join(out, 'notes.md.new'));
    const run = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, env: { ...env, GSKILLS_HOME: gs(env) } });
    const a = applyMerge(OTHER, out, r.yours_digest, { gskills: gs(env), run });
    expect(a.ok, a.error).toBe(true);
    for (const file of [codexCopy(env, OTHER), claudeCopy(env, OTHER)]) {
      expect(text(file)).toContain('Version 2.');
      expect(text(file)).toContain('My edit.');
      expect(text(file)).toContain('Later.');
    }
    expect(subject(env, OTHER)).toContain('merged by hand');
    expect(records(env)[OTHER]).toMatchObject({ base_digest: digestOf(v2, OTHER), base_from: 'merge' });
    expect(readJson(path.join(gs(env), 'state.json')).skills[OTHER].base).toBe(digestOf(v2, OTHER));
    expect(digestOf(v1, OTHER)).not.toBe(digestOf(v2, OTHER));
  });

  test('a waiting update names its release, and its merge is saved under that name', () => {
    const { env, v2 } = setup('mine-merge-label', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    const release = readJson(path.join(v2, 'gskills.json')).version ?? '0.0.0';
    expect(records(env)[SKILL].pending.release).toBe(release);
    expect(git(repoOf(env), 'log', '-1', '--format=%s', 'refs/gskills/pending/' + SKILL)).toBe('gskills ' + release + ' for ' + SKILL);
    expect(mineJson(env, 'merge', SKILL).status).toBe(0);
    expect(subject(env)).toBe('Merge gskills ' + release + ' into ' + SKILL);
  });

  test('a folder merged by hand is applied only to the saved version it was merged from', () => {
    const { env, v2 } = setup('mine-merge-from', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    const out = path.join(testDir('mine-merge-from-out'), SKILL);
    fs.cpSync(path.join(v2, 'skills', SKILL), out, { recursive: true });
    fs.writeFileSync(path.join(out, 'SKILL.md'), text(path.join(out, 'SKILL.md')).replace(DESC, MY_DESC));
    const tree = () => git(repoOf(env), 'rev-parse', 'main:skills/' + SKILL);
    const from = tree();

    expect(mineJson(env, 'merge', SKILL, '--from', from).error.code).toBe('GSKILLS_USAGE');
    const stale = mineJson(env, 'merge', SKILL, '--apply', out, '--from', '0'.repeat(40));
    expect(stale.status).toBe(3);
    expect(stale.error.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    expect(records(env)[SKILL].pending.state).toBe('clean');
    expect(text(codexCopy(env))).toContain('Version 1.');

    fs.appendFileSync(codexCopy(env), '\nLater.\n');
    const unsaved = mineJson(env, 'merge', SKILL, '--apply', out, '--from', from);
    expect(unsaved.status).toBe(3);
    expect(unsaved.error.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    expect(tree()).not.toBe(from);
    expect(git(repoOf(env), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('Later.');
    expect(records(env)[SKILL].pending.state).toBe('clean');
    expect(text(codexCopy(env))).toContain('Later.');

    fs.appendFileSync(path.join(out, 'SKILL.md'), '\nLater.\n');
    const ok = mineJson(env, 'merge', SKILL, '--apply', out, '--from', tree(), '--toward', records(env)[SKILL].pending.digest);
    expect(ok.status, ok.out).toBe(0);
    expect(text(codexCopy(env))).toContain('Version 2.');
    expect(text(codexCopy(env))).toContain('Later.');
    expect(records(env)[SKILL].pending).toBeUndefined();
  });

  test('a merge stopped after it is saved and before the installed copy is written is not undone by the next save', () => {
    const { env, v2 } = setup('mine-merge-stop', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    const before = text(codexCopy(env));
    const r = applyMerges(gskillsPaths(env), env, [SKILL]);
    expect(r.applied.map((a) => a.skill)).toEqual([SKILL]);
    const merged = git(repoOf(env), 'rev-parse', 'main');
    expect(text(codexCopy(env))).toBe(before);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(git(repoOf(env), 'rev-parse', 'main')).toBe(merged);
    const saved = git(repoOf(env), 'show', 'main:skills/' + SKILL + '/SKILL.md');
    expect(saved).toContain('Version 2.');
    expect(saved).toContain(MY_DESC);
  });

  test('a hand-merged folder applied without --from is refused once a newer version of yours is saved', () => {
    const { env, v2 } = setup('mine-merge-no-from', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    const out = path.join(testDir('mine-merge-no-from-out'), SKILL);
    fs.cpSync(path.join(v2, 'skills', SKILL), out, { recursive: true });
    fs.writeFileSync(path.join(out, 'SKILL.md'), text(path.join(out, 'SKILL.md')).replace(DESC, MY_DESC));
    fs.appendFileSync(codexCopy(env), '\nLater.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const stale = mineJson(env, 'merge', SKILL, '--apply', out);
    expect(stale.status).toBe(3);
    expect(stale.error.code).toBe('GSKILLS_MINE_MERGE_CONFLICT');
    expect(text(codexCopy(env))).toContain('Later.');
    expect(text(codexCopy(env))).toContain('Version 1.');
    expect(records(env)[SKILL].pending.state).toBe('clean');
  });

  test('a resumed install does not merge the same skill again, and its rollback still puts back the version from before it', () => {
    const { root, env, v2 } = setup('mine-merge-resume', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const before = text(codexCopy(env));
    const history = git(repoOf(env), 'show', 'main:skills/' + SKILL + '/SKILL.md');
    const killer = path.join(root, 'kill-after-merge.mjs');
    fs.writeFileSync(killer, "import fs from 'node:fs';\nconst rename = fs.renameSync;\nfs.renameSync = function (from, to, ...rest) {\n  const result = rename.call(this, from, to, ...rest);\n  if (String(to).endsWith('install-journal.json') && JSON.parse(fs.readFileSync(to, 'utf8')).mine?.merges?.some((m) => m.commit)) process.kill(process.pid, 'SIGKILL');\n  return result;\n};\n");
    const killed = run(bun(), ['--preload', killer, path.join(v2, 'install.mjs'), '--harness', 'codex', '--mine-merge', 'auto'], env);
    expect(killed.status).not.toBe(0);
    expect(subject(env)).toContain('Merge gskills');
    const resumed = install(v2, ['--resume'], env);
    expect(resumed.status, resumed.out).toBe(0);
    expect(resumed.out).not.toContain('Merging the new release into your edited skill "' + SKILL + '"');
    expect(git(repoOf(env), 'log', '--format=%s', 'main', '--', 'skills/' + SKILL).split('\n').filter((s) => s.startsWith('Merge gskills')).length).toBe(1);
    expect(text(codexCopy(env))).toContain('Version 2.');
    expect(text(codexCopy(env))).toContain(MY_DESC);
    const rb = gskills(['rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    expect(text(codexCopy(env))).toBe(before);
    expect(git(repoOf(env), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toBe(history);
  });

  test('taking the new release for a skill drops the update that waited for it', () => {
    const { root, env, v2 } = setup('mine-merge-take-drops', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    expect(records(env)[SKILL].pending.state).toBe('clean');
    const up = install(v3Of(root), ['--harness', 'codex', '--take-upstream-skill', SKILL], env);
    expect(up.status, up.out).toBe(0);
    expect(text(codexCopy(env))).toContain('Version 3.');
    expect(text(codexCopy(env))).not.toContain(MY_DESC);
    expect(records(env)[SKILL].pending).toBeUndefined();
    expect(spawnSync('git', ['-C', repoOf(env), 'rev-parse', '-q', '--verify', 'refs/gskills/pending/' + SKILL]).status).not.toBe(0);
    expect(mineJson(env, 'merge').json.waiting).toEqual([]);
  });

  test('--mine-merge auto merges during the upgrade, and a rollback puts the edit back as a new version unless a later save would be lost', () => {
    const { env, v2 } = setup('mine-merge-auto', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const before = text(codexCopy(env));
    const up = install(v2, ['--harness', 'codex', '--mine-merge', 'auto'], env);
    expect(up.status, up.out).toBe(0);
    expect(up.out).toContain('Merging the new release into your edited skill "' + SKILL + '"');
    expect(text(codexCopy(env))).toContain('Version 2.');
    expect(text(codexCopy(env))).toContain(MY_DESC);
    expect(readJson(path.join(gs(env), 'state.json')).mine_merge).toBe('auto');
    const merged = git(repoOf(env), 'rev-parse', 'main');

    const rb = gskills(['rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    expect(text(codexCopy(env))).toBe(before);
    expect(subject(env)).toContain('Roll back ' + SKILL);
    expect(git(repoOf(env), 'merge-base', '--is-ancestor', merged, 'main')).toBe('');
    expect(git(repoOf(env), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toBe(before.trim());
    expect(records(env)[SKILL].base_from).not.toBe('merge');

    expect(install(v2, ['--harness', 'codex', '--mine-merge', 'auto'], env).status).toBe(0);
    fs.appendFileSync(codexCopy(env), '\nLater.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const blocked = gskills(['rollback', '--json'], env);
    expect(blocked.status).toBe(1);
    expect(jsonError(blocked).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(jsonError(blocked).message).toContain('saved after it');
    expect(text(codexCopy(env))).toContain('Later.');
    const forced = gskills(['rollback', '--force'], env);
    expect(forced.status, forced.out).toBe(0);
    expect(text(codexCopy(env))).toBe(before);
    expect(git(repoOf(env), 'log', '--format=%s', 'main', '--', 'skills/' + SKILL)).toContain('Roll back');
    expect(versionsOf(env).length).toBeGreaterThanOrEqual(5);
  });

  test('rollback --force puts the installed files back when the history of your own skills is gone', () => {
    const { env, v2 } = setup('mine-merge-no-history', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const before = text(codexCopy(env));
    expect(install(v2, ['--harness', 'codex', '--mine-merge', 'auto'], env).status).toBe(0);
    fs.rmSync(repoOf(env), { recursive: true, force: true });
    const blocked = gskills(['rollback', '--json'], env);
    expect(blocked.status).toBe(1);
    expect(jsonError(blocked).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(text(codexCopy(env))).toContain('Version 2.');
    const forced = gskills(['rollback', '--force'], env);
    expect(forced.status, forced.out).toBe(0);
    expect(text(codexCopy(env))).toBe(before);
  });

  test('a declined update leaves the base where it was, so the next release merges from the version the edit started from', () => {
    const { root, env, v2 } = setup('mine-merge-decline', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    expect(mineJson(env, 'status').json.skills.find((s) => s.name === SKILL).pending_merge.state).toBe('clean');
    const d = mineJson(env, 'merge', SKILL, '--decline');
    expect(d.status, d.out).toBe(0);
    expect(records(env)[SKILL].pending).toBeUndefined();
    expect(mineJson(env, 'merge', SKILL).error.code).toBe('GSKILLS_USAGE');
    const up = install(v3Of(root), ['--harness', 'codex', '--mine-merge', 'auto'], env);
    expect(up.status, up.out).toBe(0);
    expect(text(codexCopy(env))).toContain('Version 3.');
    expect(text(codexCopy(env))).toContain(MY_DESC);
  });

  test('an edit saved while an update waits keeps the update, and the merge takes the later edit too', () => {
    const { env, v2 } = setup('mine-merge-save-between', 'codex');
    editDescription(env);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(install(v2, ['--harness', 'codex', '--yes'], env).status).toBe(0);
    fs.writeFileSync(codexCopy(env), text(codexCopy(env)).replace('# ' + SKILL, '# ' + SKILL + ', kept my way'));
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(records(env)[SKILL].pending?.state).toBe('clean');
    const m = mineJson(env, 'merge', SKILL);
    expect(m.status, m.out).toBe(0);
    expect(text(codexCopy(env))).toContain('kept my way');
    expect(text(codexCopy(env))).toContain(MY_DESC);
    expect(text(codexCopy(env))).toContain('Version 2.');
  });

  test('--take-upstream-skill takes the new release for the skills it names and keeps the others', () => {
    const { env, v2 } = setup('mine-merge-take-one', 'codex');
    fs.appendFileSync(codexCopy(env), EDIT);
    fs.appendFileSync(codexCopy(env, OTHER), EDIT);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const bad = install(v2, ['--harness', 'codex', '--take-upstream-skill', 'fixture-recall-first'], env);
    expect(bad.status).toBe(2);
    expect(bad.out).toContain('GSKILLS_USAGE');
    expect(text(codexCopy(env))).toContain('My edit.');
    const up = install(v2, ['--harness', 'codex', '--take-upstream-skill', SKILL], env);
    expect(up.status, up.out).toBe(0);
    expect(up.out).toContain('Replacing your edits to "' + SKILL + '" with the new release (--take-upstream-skill); your version stays in your history');
    expect(text(codexCopy(env))).not.toContain('My edit.');
    expect(text(codexCopy(env))).toContain('Version 2.');
    expect(text(codexCopy(env, OTHER))).toContain('My edit.');
    expect(git(repoOf(env), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('My edit.');
  });

  test('uninstall keeps the history, and a reinstall reads its copies as gskills\' own until they are edited again', () => {
    const { env, v1 } = setup('mine-merge-reinstall', 'codex');
    fs.appendFileSync(codexCopy(env), EDIT);
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    const head = git(repoOf(env), 'rev-parse', 'main');
    const un = gskills(['uninstall', '--yes'], env);
    expect(un.out).toContain('gskills is uninstalled');
    expect(un.out).toContain('Kept the history of your own skills: ' + repoOf(env));
    expect(fs.existsSync(path.join(gs(env), 'state.json'))).toBe(false);
    const re = install(v1, ['--yes', '--harness', 'codex'], env);
    expect(re.status, re.out).toBe(0);
    expect(text(codexCopy(env))).not.toContain('My edit.');
    expect(mineJson(env, 'status').json.skills.map((s) => s.name)).not.toContain(SKILL);
    fs.appendFileSync(codexCopy(env), '\nAgain.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(0);
    expect(git(repoOf(env), 'merge-base', '--is-ancestor', head, 'main')).toBe('');
    expect(records(env)[SKILL].uninstalled).toBeUndefined();
    expect(versionsOf(env).length).toBe(2);
  });
});

