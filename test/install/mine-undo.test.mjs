import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pluginSkills } from '../../lib/install/claude.mjs';
import { saveLocal } from '../../lib/install/mine.mjs';
import { doctor } from '../../lib/install/receipt.mjs';
import { gskillsPaths } from '../../lib/install/util.mjs';
import { git, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

// gskills mine undo, restore, drop, add and keep-local on a real install: each
// writes a new version, the copies Claude Code and Codex load both get it, and
// gskills rollback puts everything back.
const SKILL = 'fixture-plain-helper';
const gs = (env) => path.join(env.HOME, '.gskills');
const codexCopy = (env, name = SKILL) => path.join(gs(env), 'skills', name, 'SKILL.md');
const claudeCopy = (env, name = SKILL) => path.join(pluginSkills(gskillsPaths(env)), name, 'SKILL.md');
const text = (f) => fs.readFileSync(f, 'utf8');
const repo = (env) => path.join(gs(env), 'mine');
const mine = (env, ...args) => {
  const r = gskills(['mine', ...args, '--json'], env);
  const last = r.stdout.trim().split('\n').pop();
  return { ...r, json: last && last.startsWith('{"schema"') ? JSON.parse(last) : null, error: jsonError(r) };
};
const log = (env, name = SKILL) => mine(env, 'log', name).json.versions;
const both = (env, name = SKILL) => [codexCopy(env, name), claudeCopy(env, name)].map(text);
const statusOf = (env, name = SKILL) => mine(env, 'status').json.skills.find((s) => s.name === name);

function setup(label) {
  const root = testDir(label);
  const env = makeEnv(root);
  const v1 = makeSource(root, 'skills-v1');
  const r = install(v1, ['--yes', '--harness', 'claude-code'], env);
  expect(r.status, r.out).toBe(0);
  return { root, env, v1 };
}
const edit = (env, line) => { fs.appendFileSync(codexCopy(env), '\n' + line + '\n'); expect(gskills(['mine', 'save'], env).status).toBe(0); };
const ownFolder = (root, name, body = 'Do it.') => {
  const dir = path.join(root, 'from', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Use when the user asks for ' + name + '.\n---\n\n' + body + '\n');
  return dir;
};

describe('undo and restore', () => {
  test('undo puts the earlier version into both copies a harness loads, the undone version stays in the log, and rollback brings it back', () => {
    const { env } = setup('mine-undo');
    edit(env, 'First edit.');
    edit(env, 'Second edit.');
    const [second, first] = log(env);
    const u = mine(env, 'undo', SKILL);
    expect(u.status, u.out).toBe(0);
    expect(u.json).toMatchObject({ skill: SKILL, undone: second.commit, version: first.commit });
    expect(u.json.written.sort()).toEqual(['claude-code', 'codex']);
    for (const t of both(env)) {
      expect(t).toContain('First edit.');
      expect(t).not.toContain('Second edit.');
    }
    const versions = log(env);
    expect(versions).toHaveLength(3);
    expect(versions[0].subject).toBe('Undo ' + SKILL + ': back to ' + first.commit.slice(0, 12));
    expect(versions[0].skill).toBe(SKILL);
    expect(versions.map((v) => v.commit)).toContain(second.commit);
    expect(git(repo(env), 'show', second.commit + ':skills/' + SKILL + '/SKILL.md')).toContain('Second edit.');
    expect(statusOf(env).state).toBe('saved');
    expect(gskills(['mine', 'save'], env).stdout).toContain('Nothing to save');

    const back = gskills(['rollback'], env);
    expect(back.status, back.out).toBe(0);
    for (const t of both(env)) expect(t).toContain('Second edit.');
    expect(git(repo(env), 'show', 'main:skills/' + SKILL + '/SKILL.md')).toContain('Second edit.');
    expect(log(env)[0].subject).toContain('Roll back ' + SKILL);
    expect(statusOf(env).state).toBe('saved');
  });

  test('undo with one version says drop goes back to gskills\' copy, and an unsaved edit is saved before an undo', () => {
    const { env } = setup('mine-undo-one');
    edit(env, 'Only edit.');
    const one = mine(env, 'undo', SKILL);
    expect(one.status).toBe(2);
    expect(one.error.code).toBe('GSKILLS_USAGE');
    expect(one.error.fix).toContain('gskills mine drop ' + SKILL);
    fs.appendFileSync(codexCopy(env), '\nNot saved yet.\n');
    const u = mine(env, 'undo', SKILL);
    expect(u.status, u.out).toBe(0);
    expect(text(codexCopy(env))).not.toContain('Not saved yet.');
    expect(log(env).some((v) => git(repo(env), 'show', v.commit + ':skills/' + SKILL + '/SKILL.md').includes('Not saved yet.'))).toBe(true);
  });

  test('an undo that fails before it changes anything leaves the last install\'s journal as it was', () => {
    const { env } = setup('mine-undo-fail');
    edit(env, 'First edit.');
    edit(env, 'Second edit.');
    const journal = path.join(gs(env), 'install-journal.json');
    const was = fs.readFileSync(journal);
    const lock = path.join(repo(env), '.git', 'refs', 'gskills', 'records.lock');
    fs.writeFileSync(lock, '');
    const u = mine(env, 'undo', SKILL);
    expect(u.status).not.toBe(0);
    expect(fs.readFileSync(journal)).toEqual(was);
    for (const t of both(env)) expect(t).toContain('Second edit.');
    fs.rmSync(lock);
    expect(mine(env, 'undo', SKILL).status).toBe(0);
  });

  test('restore puts back a named version, and rollback undoes the restore', () => {
    const { env } = setup('mine-restore');
    edit(env, 'First edit.');
    edit(env, 'Second edit.');
    edit(env, 'Third edit.');
    const first = log(env).at(-1).commit;
    const r = mine(env, 'restore', SKILL, first.slice(0, 12));
    expect(r.status, r.out).toBe(0);
    for (const t of both(env)) {
      expect(t).toContain('First edit.');
      expect(t).not.toContain('Second edit.');
    }
    expect(log(env)[0].subject).toBe('Restore ' + SKILL + ' to ' + first.slice(0, 12));
    expect(mine(env, 'restore', SKILL, first).json.unchanged).toBe(true);
    expect(mine(env, 'restore', SKILL, 'deadbeef').error.code).toBe('GSKILLS_USAGE');
    expect(gskills(['rollback'], env).status).toBe(0);
    for (const t of both(env)) expect(t).toContain('Third edit.');
  });
});

describe('drop', () => {
  test('without a terminal and without --yes it exits 2 naming --yes and restore; with --yes gskills\' copy is back and recorded, and restore and rollback bring yours back', () => {
    const { env, v1 } = setup('mine-drop');
    edit(env, 'My edit.');
    const release = text(path.join(v1, 'skills', SKILL, 'SKILL.md'));
    const no = mine(env, 'drop', SKILL);
    expect(no.status).toBe(2);
    expect(no.error.code).toBe('GSKILLS_USAGE');
    expect(no.error.fix).toContain('gskills mine drop ' + SKILL + ' --yes');
    expect(no.error.fix).toContain('gskills mine restore ' + SKILL);
    expect(text(codexCopy(env))).toContain('My edit.');

    const yes = mine(env, 'drop', SKILL, '--yes');
    expect(yes.status, yes.out).toBe(0);
    for (const t of both(env)) expect(t).toBe(release);
    expect(log(env)[0].subject).toBe('Drop ' + SKILL + ': back to gskills\' copy');
    expect(statusOf(env)).toBeUndefined();
    expect(doctor(gskillsPaths(env), env).skills.find((s) => s.name === SKILL).outcome).toBe('ok');
    expect(gskills(['mine', 'save'], env).stdout).toContain('Nothing to save');

    const back = gskills(['rollback'], env);
    expect(back.status, back.out).toBe(0);
    for (const t of both(env)) expect(t).toContain('My edit.');
    expect(statusOf(env).state).toBe('saved');

    expect(mine(env, 'drop', SKILL, '--yes').status).toBe(0);
    const mineVersion = log(env).find((v) => v.subject.startsWith('Save')).commit;
    const r = mine(env, 'restore', SKILL, mineVersion);
    expect(r.status, r.out).toBe(0);
    for (const t of both(env)) expect(t).toContain('My edit.');
    expect(statusOf(env).state).toBe('saved');
  });
});

describe('add', () => {
  test('a plain skill folder is copied in as your own and loads in both harnesses; a flagged one is held; a name gskills ships is refused unless renamed', () => {
    const { root, env } = setup('mine-add');
    const plain = ownFolder(root, 'my-notes');
    const a = mine(env, 'add', plain);
    expect(a.status, a.out).toBe(0);
    for (const t of both(env, 'my-notes')) expect(t).toContain('Do it.');
    expect(log(env, 'my-notes')[0].subject).toBe('Add my-notes');
    expect(statusOf(env, 'my-notes')).toMatchObject({ kind: 'own', state: 'saved' });
    expect(fs.existsSync(plain)).toBe(true);
    expect(mine(env, 'add', plain).error.code).toBe('GSKILLS_MINE_ADMISSION');

    const email = 'jo.person' + '@' + 'fastmail.com';
    const flagged = ownFolder(root, 'private-notes', 'Write to ' + email + '.');
    const f = mine(env, 'add', flagged);
    expect(f.status).toBe(1);
    expect(f.error.code).toBe('GSKILLS_MINE_FLAGGED');
    expect(f.error.message).not.toContain(email);
    expect(f.error.fix).toContain('gskills mine keep-local private-notes');
    expect(fs.existsSync(path.join(gs(env), 'skills', 'private-notes'))).toBe(false);
    expect(fs.readdirSync(path.join(gs(env), 'held', 'private-notes'))).toHaveLength(1);

    const same = ownFolder(root, SKILL, 'Mine, not gskills\'.');
    const s = mine(env, 'add', same);
    expect(s.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(s.error.message).toContain('gskills ships a skill named ' + SKILL);
    expect(s.error.fix).toContain('--as <another-name>');
    expect(text(codexCopy(env))).not.toContain('Mine, not');
    const renamed = mine(env, 'add', same, '--as', 'my-helper');
    expect(renamed.status, renamed.out).toBe(0);
    for (const t of both(env, 'my-helper')) {
      expect(t).toContain('Mine, not');
      expect(t).toMatch(/^name: my-helper$/m);
      expect(t).not.toMatch(new RegExp('^name: ' + SKILL + '$', 'm'));
    }
    expect(text(path.join(same, 'SKILL.md'))).toMatch(new RegExp('^name: ' + SKILL + '$', 'm'));

    expect(gskills(['rollback'], env).status).toBe(0);
    expect(fs.existsSync(path.join(gs(env), 'skills', 'my-helper'))).toBe(false);
    expect(fs.existsSync(claudeCopy(env, 'my-helper'))).toBe(false);
    expect(fs.existsSync(codexCopy(env, 'my-notes'))).toBe(true);
  });

  test('re-adding after removed copies succeeds without crashing, and new subdirectories are not world-writable', () => {
    const { root, env } = setup('mine-readd');
    const dir = ownFolder(root, 'nested-notes');
    const sub = path.join(dir, 'references');
    fs.mkdirSync(sub, { recursive: true });
    fs.chmodSync(sub, 0o777);
    fs.writeFileSync(path.join(sub, 'guide.md'), 'Guide.\n');
    const first = mine(env, 'add', dir);
    expect(first.status, first.out).toBe(0);
    for (const copyDir of [path.join(gs(env), 'skills', 'nested-notes'), path.join(pluginSkills(gskillsPaths(env)), 'nested-notes')]) {
      const mode = fs.statSync(path.join(copyDir, 'references')).mode & 0o777;
      expect(mode & 0o022).toBe(0);
    }
    fs.rmSync(path.join(gs(env), 'skills', 'nested-notes'), { recursive: true, force: true });
    fs.rmSync(path.join(pluginSkills(gskillsPaths(env)), 'nested-notes'), { recursive: true, force: true });
    const again = mine(env, 'add', dir);
    expect(again.status, again.out).toBe(0);
    expect(again.json.commit).toBeNull();
    for (const t of both(env, 'nested-notes')) expect(t).toContain('Do it.');
  });
});

describe('keep-local', () => {
  test('a held skill goes on a local-only ref, status and the next save leave it there, it says what GBrain sends, and rollback takes it out', () => {
    const { root, env } = setup('mine-keep-local');
    const email = 'jo.person' + '@' + 'fastmail.com';
    const flagged = ownFolder(root, 'private-notes', 'Write to ' + email + '.');
    expect(mine(env, 'add', flagged).error.code).toBe('GSKILLS_MINE_FLAGGED');
    const held = mine(env, 'keep-local', 'private-notes');
    expect(held.status, held.out).toBe(0);
    expect(held.json).toMatchObject({ ref: 'refs/gskills/local/skills/private-notes', loaded: false });
    expect(held.stdout).not.toContain(email);
    expect(git(repo(env), 'show', 'refs/gskills/local/skills/private-notes:skills/private-notes/SKILL.md')).toContain('Write to');
    expect(git(repo(env), 'log', '--format=%H', '--branches', '--', 'skills/private-notes')).toBe('');
    expect(git(repo(env), 'branch', '--contains', 'refs/gskills/local/skills/private-notes')).toBe('');

    fs.appendFileSync(codexCopy(env), '\nCall ' + email + '.\n');
    fs.appendFileSync(claudeCopy(env), '\nCall ' + email + '.\n');
    expect(gskills(['mine', 'save'], env).status).toBe(1);
    const cfg = gskillsPaths(env).gbrainConfig;
    const off = mine(env, 'keep-local', SKILL);
    expect(off.status, off.out).toBe(0);
    expect(off.json.loaded).toBe(true);
    expect(off.json.gbrain).toContain('skill router and skill vectors are off');
    expect(statusOf(env)).toMatchObject({ state: 'local' });
    const doc = doctor(gskillsPaths(env), env);
    expect(doc.status).toBe('ok');
    expect(doc.skills.find((s) => s.name === SKILL)).toMatchObject({ outcome: 'mine', local: true });
    const saved = gskills(['mine', 'save'], env);
    expect(saved.status, saved.out).toBe(0);
    expect(saved.stdout).not.toContain('Held back');
    expect(mine(env, 'keep-local', SKILL).json.unchanged).toBe(true);

    fs.writeFileSync(cfg, JSON.stringify({ ...(fs.existsSync(cfg) ? readJson(cfg) : {}), embedding_model: 'openai:text-embedding-3-large', embedding_disabled: false }));
    fs.appendFileSync(codexCopy(env), '\nMore.\n');
    fs.appendFileSync(claudeCopy(env), '\nMore.\n');
    const on = gskills(['mine', 'keep-local', SKILL], env);
    expect(on.status, on.out).toBe(0);
    expect(on.stdout).toContain('to the embedder for skill vectors (openai:text-embedding-3-large)');

    expect(gskills(['rollback'], env).status).toBe(0);
    const local = git(repo(env), 'rev-parse', 'refs/gskills/local/skills/' + SKILL);
    expect(off.json.commit).toBe(local);
  });

  test('a skill named followed can be kept local alongside refs/gskills/local/followed/...', () => {
    const { root, env } = setup('mine-followed-ref');
    edit(env, 'Seed repo.');
    const seed = git(repo(env), 'rev-parse', 'main');
    git(repo(env), 'update-ref', 'refs/gskills/local/followed/demo/unit', seed);
    const email = 'jo.person' + '@' + 'fastmail.com';
    const flagged = ownFolder(root, 'followed', 'Write to ' + email + '.');
    expect(mine(env, 'add', flagged).error.code).toBe('GSKILLS_MINE_FLAGGED');
    const kept = mine(env, 'keep-local', 'followed');
    expect(kept.status, kept.out).toBe(0);
    expect(kept.json).toMatchObject({ ref: 'refs/gskills/local/skills/followed', loaded: false });
    expect(git(repo(env), 'rev-parse', 'refs/gskills/local/followed/demo/unit')).toBe(seed);
    expect(git(repo(env), 'rev-parse', 'refs/gskills/local/skills/followed')).toBe(kept.json.commit);
  });

  test('undo, restore and drop do not recreate an omitted copy and refuse to overwrite a save-refused edit', () => {
    const { env } = setup('mine-omitted-refused');
    edit(env, 'First edit.');
    edit(env, 'Second edit.');
    const [second, first] = log(env);

    // Mark claude-code copy as left_out and remove it from disk.
    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    st.skills[SKILL].left_out = ['claude-code'];
    fs.writeFileSync(paths.state, JSON.stringify(st, null, 2) + '\n');
    fs.rmSync(path.dirname(claudeCopy(env)), { recursive: true, force: true });

    const u = mine(env, 'undo', SKILL);
    expect(u.status, u.out).toBe(0);
    expect(u.json.written).toEqual(['codex']);
    expect(fs.existsSync(path.dirname(claudeCopy(env)))).toBe(false);

    const r = mine(env, 'restore', SKILL, second.commit);
    expect(r.status, r.out).toBe(0);
    expect(r.json.written).toEqual(['codex']);
    expect(fs.existsSync(path.dirname(claudeCopy(env)))).toBe(false);

    // Add a symlink inside the installed copy so save refuses it (GSKILLS_MINE_ADMISSION).
    const link = path.join(path.dirname(codexCopy(env)), 'bad-link');
    fs.symlinkSync(codexCopy(env), link);
    const refusedUndo = mine(env, 'undo', SKILL);
    expect(refusedUndo.status).not.toBe(0);
    expect(refusedUndo.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(text(codexCopy(env))).toContain('Second edit.');
    fs.rmSync(link, { force: true });

    const d = mine(env, 'drop', SKILL, '--yes');
    expect(d.status, d.out).toBe(0);
    expect(d.json.written).toEqual(['codex']);
    expect(fs.existsSync(path.dirname(claudeCopy(env)))).toBe(false);
    expect(first.commit).toBeTruthy();
  });

  test('follow_overrides keeps save and undo from recreating the codex copy, and add --as handles CRLF, block scalars, missing name and size overflow', () => {
    const { root, env } = setup('mine-follow-and-as');
    edit(env, 'First edit.');
    const paths = gskillsPaths(env);
    const st = readJson(paths.state);
    st.follow_overrides = { [SKILL]: { source: 'other' } };
    fs.writeFileSync(paths.state, JSON.stringify(st, null, 2) + '\n');
    fs.rmSync(path.dirname(codexCopy(env)), { recursive: true, force: true });

    fs.appendFileSync(claudeCopy(env), '\nClaude-only edit.\n');
    const saved = gskills(['mine', 'save'], env);
    expect(saved.status, saved.out).toBe(0);
    expect(fs.existsSync(path.dirname(codexCopy(env)))).toBe(false);

    const u = mine(env, 'undo', SKILL);
    expect(u.status, u.out).toBe(0);
    expect(u.json.written).toEqual(['claude-code']);
    expect(fs.existsSync(path.dirname(codexCopy(env)))).toBe(false);

    // add --as with CRLF and block-scalar name
    const blockDir = path.join(root, 'from', 'orig-block');
    fs.mkdirSync(blockDir, { recursive: true });
    fs.writeFileSync(path.join(blockDir, 'SKILL.md'), '---\r\nname: >-\r\n  orig-block\r\ndescription: Use it.\r\n---\r\n\r\nBody.\r\n');
    const rBlock = mine(env, 'add', blockDir, '--as', 'renamed-block');
    expect(rBlock.status, rBlock.out).toBe(0);
    expect(text(codexCopy(env, 'renamed-block'))).toContain('name: renamed-block\r\ndescription: Use it.');
    expect(text(codexCopy(env, 'renamed-block'))).not.toContain('orig-block');

    // add --as replaces a quoted YAML key ("name":) without leaving duplicate keys
    const quotedDir = path.join(root, 'from', 'quoted-orig');
    fs.mkdirSync(quotedDir, { recursive: true });
    fs.writeFileSync(path.join(quotedDir, 'SKILL.md'), '---\n"name": quoted-orig\ndescription: Use it.\n---\n\nBody.\n');
    const rQuoted = mine(env, 'add', quotedDir, '--as', 'quoted-alias');
    expect(rQuoted.status, rQuoted.out).toBe(0);
    expect(text(codexCopy(env, 'quoted-alias'))).toMatch(/^name: quoted-alias$/m);
    expect(text(codexCopy(env, 'quoted-alias'))).not.toContain('quoted-orig');

    // add --as replaces multi-line plain scalar and quotes numeric aliases
    const numDir = path.join(root, 'from', 'plain-multi');
    fs.mkdirSync(numDir, { recursive: true });
    fs.writeFileSync(path.join(numDir, 'SKILL.md'), '---\nname:\n  plain-multi\ndescription: Use it.\n---\n\nBody.\n');
    const rNum = mine(env, 'add', numDir, '--as', '123');
    expect(rNum.status, rNum.out).toBe(0);
    expect(text(codexCopy(env, '123'))).toMatch(/^name: "123"$/m);
    expect(text(codexCopy(env, '123'))).not.toContain('plain-multi');

    for (const kw of ['true', '0x42']) {
      const rKw = mine(env, 'add', numDir, '--as', kw);
      expect(rKw.status, rKw.out).toBe(0);
      expect(text(codexCopy(env, kw))).toMatch(new RegExp('^name: "' + kw + '"$', 'm'));
    }

    // add --as with missing name key inserts it
    const noNameDir = path.join(root, 'from', 'no-name');
    fs.mkdirSync(noNameDir, { recursive: true });
    fs.writeFileSync(path.join(noNameDir, 'SKILL.md'), '---\ndescription: Use it.\n---\n\nBody.\n');
    const rNoName = mine(env, 'add', noNameDir, '--as', 'given-name');
    expect(rNoName.status, rNoName.out).toBe(0);
    expect(text(codexCopy(env, 'given-name'))).toMatch(/^name: given-name$/m);

    // add --as rejects a SKILL.md that exceeds 256 KB after expanding name:
    const bigDir = path.join(root, 'from', 'a');
    fs.mkdirSync(bigDir, { recursive: true });
    const header = '---\nname: a\ndescription: Big.\n---\n\n';
    fs.writeFileSync(path.join(bigDir, 'SKILL.md'), header + 'x'.repeat(256 * 1024 - header.length));
    const rBig = mine(env, 'add', bigDir, '--as', 'a-much-longer-renamed-skill-name-exceeding-limit');
    expect(rBig.status).not.toBe(0);
    expect(rBig.error.code).toBe('GSKILLS_MINE_ADMISSION');
  });

  test('legacy refs/gskills/local/<name> and refs/gskills/local/skills migrate cleanly on keep-local and rollback', () => {
    const { root, env } = setup('mine-legacy-local');
    const email = 'jo.person' + '@' + 'fastmail.com';
    fs.appendFileSync(codexCopy(env), '\nCall ' + email + '.\n');
    fs.appendFileSync(claudeCopy(env), '\nCall ' + email + '.\n');
    const first = mine(env, 'keep-local', SKILL);
    expect(first.status, first.out).toBe(0);
    // Simulate a legacy repo layout: move ref back to refs/gskills/local/<SKILL> and add a legacy refs/gskills/local/skills ref.
    git(repo(env), 'update-ref', 'refs/gskills/local/' + SKILL, first.json.commit);
    git(repo(env), 'update-ref', '-d', 'refs/gskills/local/skills/' + SKILL);
    git(repo(env), 'update-ref', 'refs/gskills/local/skills', first.json.commit);

    expect(statusOf(env)).toMatchObject({ state: 'local', local: { ref: 'refs/gskills/local/' + SKILL } });
    const unchanged = mine(env, 'keep-local', SKILL);
    expect(unchanged.status, unchanged.out).toBe(0);
    expect(unchanged.json).toMatchObject({ unchanged: true, ref: 'refs/gskills/local/' + SKILL });

    fs.appendFileSync(codexCopy(env), '\nSecond local line.\n');
    fs.appendFileSync(claudeCopy(env), '\nSecond local line.\n');
    const second = mine(env, 'keep-local', SKILL);
    expect(second.status, second.out).toBe(0);
    expect(second.json.ref).toBe('refs/gskills/local/skills/' + SKILL);
    expect(git(repo(env), 'rev-parse', 'refs/gskills/local/skills/skills')).toBe(first.json.commit);
    expect(git(repo(env), 'rev-list', '--count', 'refs/gskills/local/skills/' + SKILL)).toBe('2');

    expect(gskills(['rollback'], env).status).toBe(0);
    expect(git(repo(env), 'rev-parse', 'refs/gskills/local/' + SKILL)).toBe(first.json.commit);

    // Legacy refs/gskills/local/followed migrates automatically before saveLocal writes refs/gskills/local/followed/<key>/<unit>
    git(repo(env), 'update-ref', 'refs/gskills/local/followed', first.json.commit);
    const fol = saveLocal(gskillsPaths(env), env, 'refs/gskills/local/followed/demo/unit', [{ path: 'SKILL.md', mode: '100644', data: Buffer.from('---\nname: demo\ndescription: Demo.\n---\n') }], 'test followed edit');
    expect(fol.saved).toBe(true);
    expect(git(repo(env), 'rev-parse', 'refs/gskills/local/skills/followed')).toBe(first.json.commit);

    // Crash recovery: HEAD temporarily left on refs/gskills/records restores to refs/heads/main on next mutating command
    git(repo(env), 'symbolic-ref', 'HEAD', 'refs/gskills/records');
    const recSave = mine(env, 'save');
    expect(recSave.error?.code).not.toBe('GSKILLS_MINE_DETACHED');
    expect(git(repo(env), 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
  });
});
