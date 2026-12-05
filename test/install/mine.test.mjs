import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inventory, setAutosave } from '../../lib/install/mine.mjs';
import { hashTree, treeDigest } from '../../lib/install/util.mjs';
import { bun, FIXTURES, git, gskills, install, jsonError, makeEnv, makeLinkedEnv, makeSource, REPO, run, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const EMAIL = 'jane.doe' + '@' + 'mailbox.org';
const KEY_SHAPE = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const mine = (env, ...args) => run(bun(), [CLI, 'mine', ...args], env);
const mineJson = (env, ...args) => {
  const r = mine(env, ...args, '--json');
  const last = r.stdout.trim().split('\n').pop();
  return { ...r, json: last ? JSON.parse(last) : null, error: jsonError(r) };
};
const bytes = (dir, ...args) => spawnSync('git', ['-C', dir, ...args]).stdout;
const branchFiles = (dir) => git(dir, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(Boolean);

// A gskills home as an install leaves it, without running the installer: the
// fixture skills in ~/.gskills/skills and state.json with each one's digest.
function home(root, { harness = 'codex', extra = {} } = {}) {
  const env = makeEnv(root, extra);
  const gs = path.join(env.HOME, '.gskills');
  const skills = path.join(gs, 'skills');
  fs.cpSync(path.join(FIXTURES, 'skills-v1'), skills, { recursive: true });
  const recorded = Object.fromEntries(fs.readdirSync(skills).filter((n) => fs.existsSync(path.join(skills, n, 'SKILL.md'))).map((n) => [n, { digest: treeDigest(hashTree(path.join(skills, n), { markLinks: true })) }]));
  fs.writeFileSync(path.join(gs, 'state.json'), JSON.stringify({ level: 1, skills: recorded, harnesses: { [harness]: {} } }));
  return { env, gs, skills, repo: path.join(gs, 'mine'), held: path.join(gs, 'held') };
}

const edit = (h, skill, text, file = 'SKILL.md') => {
  fs.mkdirSync(path.dirname(path.join(h.skills, skill, file)), { recursive: true });
  fs.appendFileSync(path.join(h.skills, skill, file), text);
};
const ownSkill = (h, name, files = {}) => {
  fs.mkdirSync(path.join(h.skills, name), { recursive: true });
  fs.writeFileSync(path.join(h.skills, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Use when the user asks for ' + name + '.\n---\n\nDo it.\n');
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(h.skills, name, f)), { recursive: true });
    fs.writeFileSync(path.join(h.skills, name, f), body);
  }
};

describe('gskills mine with a real install', () => {
  test('the repository is made on the first edit, never at install, and holds only the user\'s own skills', () => {
    const root = testDir('mine-install');
    const env = makeLinkedEnv(root);
    const src = makeSource(root, 'skills-v1');
    const r = install(src, ['--yes', '--harness', 'codex'], env);
    expect(r.status, r.out).toBe(0);
    const gs = path.join(env.HOME, '.gskills');
    const repo = path.join(gs, 'mine');
    expect(fs.existsSync(repo)).toBe(false);

    const st = gskills(['status', '--json'], env);
    expect(st.status, st.out).toBe(0);
    expect(JSON.parse(st.stdout).mine).toMatchObject({ exists: false, git: true, skills: [] });
    expect(gskills(['status'], env).stdout).toContain('your skills: none yet');
    expect(gskills(['mine', 'status'], env).status).toBe(0);
    expect(gskills(['mine', 'save'], env).stdout).toContain('Nothing to save');
    expect(fs.existsSync(repo)).toBe(false);

    const skills = path.join(gs, 'skills');
    fs.appendFileSync(path.join(skills, 'fixture-plain-helper', 'SKILL.md'), '\nAlways answer in French.\n');
    fs.mkdirSync(path.join(skills, 'my-notes'));
    fs.writeFileSync(path.join(skills, 'my-notes', 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');

    const saved = gskills(['mine', 'save', '--json'], env);
    expect(saved.status, saved.out).toBe(0);
    const out = JSON.parse(saved.stdout);
    expect(out.created).toBe(true);
    expect(out.saved.map((s) => [s.skill, s.kind, s.subject])).toEqual([['fixture-plain-helper', 'edited', 'Save fixture-plain-helper'], ['my-notes', 'own', 'Add my-notes']]);
    expect(fs.statSync(repo).mode & 0o777).toBe(0o700);
    expect(branchFiles(repo).every((f) => f.startsWith('skills/fixture-plain-helper/') || f.startsWith('skills/my-notes/'))).toBe(true);
    expect(bytes(repo, 'cat-file', 'blob', 'main:skills/fixture-plain-helper/SKILL.md').equals(fs.readFileSync(path.join(skills, 'fixture-plain-helper', 'SKILL.md')))).toBe(true);
    expect(git(repo, 'log', '--format=%an <%ae> %cn <%ce>', 'main').split('\n')).toEqual(Array(2).fill('gskills <gskills@localhost.invalid> gskills <gskills@localhost.invalid>'));
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(fs.readFileSync(path.join(repo, 'skills', 'my-notes', 'SKILL.md'), 'utf8')).toContain('File the note.');
    expect(gskills(['status'], env).stdout).toContain('your skills: 2 saved in ' + repo);

    expect(gskills(['mine', 'save'], env).stdout).toContain('Nothing to save');
    fs.appendFileSync(path.join(skills, 'fixture-plain-helper', 'SKILL.md'), 'And keep it short.\n');
    expect(JSON.parse(gskills(['mine', 'status', '--json'], env).stdout).skills.find((s) => s.name === 'fixture-plain-helper').state).toBe('unsaved');
    const unsaved = JSON.parse(gskills(['mine', 'diff', 'fixture-plain-helper', '--json'], env).stdout);
    expect(unsaved.files).toEqual([{ status: 'M', path: 'SKILL.md' }]);
    expect(unsaved.patch).toContain('+And keep it short.');
    expect(gskills(['mine', 'save', 'fixture-plain-helper'], env).status).toBe(0);
    const log = JSON.parse(gskills(['mine', 'log', 'fixture-plain-helper', '--json'], env).stdout).versions;
    expect(log.map((v) => v.subject)).toEqual(['Save fixture-plain-helper', 'Save fixture-plain-helper']);
    expect(log.every((v) => !Number.isNaN(Date.parse(v.date)))).toBe(true);
    const since = JSON.parse(gskills(['mine', 'diff', 'fixture-plain-helper', log[1].commit.slice(0, 12), '--json'], env).stdout);
    expect(since.patch).toContain('+And keep it short.');
    expect(since.patch).not.toContain('+Always answer in French.');
  });

  test('without git, nothing is saved and installs still work', () => {
    const root = testDir('mine-nogit');
    const bin = path.join(root, 'bin-without-git');
    fs.mkdirSync(bin);
    for (const dir of (process.env.PATH ?? '').split(':')) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) if (!n.startsWith('git') && !fs.existsSync(path.join(bin, n))) try { fs.symlinkSync(path.join(dir, n), path.join(bin, n)); } catch {}
    }
    const env = makeLinkedEnv(root, { PATH: bin });
    const src = makeSource(root, 'skills-v1');
    const r = install(src, ['--yes', '--harness', 'codex'], env);
    expect(r.status, r.out).toBe(0);
    fs.appendFileSync(path.join(env.HOME, '.gskills', 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nMine.\n');
    const s = run(bun(), [CLI, 'mine', 'save', '--json'], env);
    expect(s.status).toBe(1);
    expect(jsonError(s).code).toBe('GSKILLS_MINE_NO_GIT');
    expect(fs.existsSync(path.join(env.HOME, '.gskills', 'mine'))).toBe(false);
    const st = run(bun(), [CLI, 'status'], env);
    expect(st.status, st.out).toBe(0);
    expect(st.stdout).toContain('because git is not installed');
    expect(JSON.parse(run(bun(), [CLI, 'mine', 'status', '--json'], env).stdout)).toMatchObject({ git: false, exists: false });
  });
});

describe('gskills mine', () => {
  test('a token or an email address holds back only that skill, in a verified private copy, and its text is never printed or kept', () => {
    const h = home(testDir('mine-flag'));
    edit(h, 'fixture-plain-helper', '\nSend the summary to ' + EMAIL + ' every week.\n');
    edit(h, 'fixture-recall-first', 'export API_TOKEN=' + KEY_SHAPE + '\n', 'scripts/run.sh');
    edit(h, 'fixture-meeting-prep', '\nList the open questions first.\n');
    const line = fs.readFileSync(path.join(h.skills, 'fixture-plain-helper', 'SKILL.md'), 'utf8').split('\n').findIndex((l) => l.includes('every week')) + 1;

    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.error.code).toBe('GSKILLS_MINE_FLAGGED');
    expect(r.json.saved.map((s) => s.skill)).toEqual(['fixture-meeting-prep']);
    expect(r.json.held.map((s) => [s.skill, s.findings])).toEqual([
      ['fixture-plain-helper', [{ file: 'SKILL.md', line, kind: 'email' }]],
      ['fixture-recall-first', [{ file: 'scripts/run.sh', line: 1, kind: 'secret' }]],
    ]);
    for (const held of r.json.held) {
      expect(fs.statSync(path.dirname(held.copy)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(h.held).mode & 0o777).toBe(0o700);
      expect(inventory(held.copy, held.skill).fingerprint).toBe(inventory(path.join(h.skills, held.skill), held.skill).fingerprint);
    }
    const text = mine(h.env, 'save').out + mine(h.env, 'status').out + mine(h.env, 'status', '--json').out + run(bun(), [CLI, 'status', '--json'], h.env).out;
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain(KEY_SHAPE);
    expect(mine(h.env, 'status').stdout).toContain('fixture-plain-helper: held back from the repository, because of SKILL.md line ' + line + ' (email)');
    const objects = spawnSync('git', ['-C', h.repo, 'cat-file', '--batch-all-objects', '--batch']).stdout.toString('latin1');
    expect(objects).not.toContain(EMAIL);
    expect(objects).not.toContain(KEY_SHAPE);
    expect(branchFiles(h.repo).some((f) => f.includes('plain-helper') || f.includes('recall-first'))).toBe(false);
    expect(fs.readdirSync(path.join(h.held, 'fixture-plain-helper'))).toHaveLength(1);

    const skill = path.join(h.skills, 'fixture-plain-helper', 'SKILL.md');
    fs.writeFileSync(skill, fs.readFileSync(skill, 'utf8').replace(EMAIL, 'the team'));
    const again = mineJson(h.env, 'save', 'fixture-plain-helper');
    expect(again.status, again.out).toBe(0);
    expect(again.json.saved.map((s) => s.skill)).toEqual(['fixture-plain-helper']);
  });

  test('global git settings and git variables do not change a save', () => {
    const root = testDir('mine-gitconfig');
    const h = home(root, { extra: { GIT_AUTHOR_EMAIL: 'person@example.com', GIT_COMMITTER_EMAIL: 'person@example.com', GIT_DIR: path.join(root, 'elsewhere') } });
    const hooks = path.join(root, 'hooks');
    const marker = path.join(root, 'hook-ran');
    fs.mkdirSync(path.join(root, 'template', 'hooks'), { recursive: true });
    fs.mkdirSync(hooks);
    for (const dir of [hooks, path.join(root, 'template', 'hooks')]) for (const hook of ['reference-transaction', 'pre-commit', 'post-checkout', 'post-index-change']) fs.writeFileSync(path.join(dir, hook), '#!/bin/sh\ntouch ' + marker + '\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'attributes'), '* text eol=crlf\n');
    fs.writeFileSync(path.join(h.env.HOME, '.gitconfig'), [
      '[user]', '\tname = Person', '\temail = person@example.com',
      '[commit]', '\tgpgsign = true', '[gpg]', '\tprogram = /bin/false',
      '[core]', '\thooksPath = ' + hooks, '\tautocrlf = true', '\tattributesFile = ' + path.join(root, 'attributes'),
      '[init]', '\ttemplateDir = ' + path.join(root, 'template'), '\tdefaultBranch = trunk', '',
    ].join('\n'));
    fs.writeFileSync(path.join(h.skills, 'fixture-plain-helper', 'SKILL.md'), '---\r\nname: fixture-plain-helper\r\ndescription: Mixed endings.\r\n---\n\nLF line\nCRLF line\r\n');
    const r = mineJson(h.env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved.map((s) => s.skill)).toEqual(['fixture-plain-helper']);
    const installed = fs.readFileSync(path.join(h.skills, 'fixture-plain-helper', 'SKILL.md'));
    expect(bytes(h.repo, 'cat-file', 'blob', 'main:skills/fixture-plain-helper/SKILL.md').equals(installed)).toBe(true);
    expect(fs.readFileSync(path.join(h.repo, 'skills', 'fixture-plain-helper', 'SKILL.md')).equals(installed)).toBe(true);
    expect(git(h.repo, 'log', '-1', '--format=%ae %ce', 'main')).toBe('gskills@localhost.invalid gskills@localhost.invalid');
    expect(git(h.repo, 'cat-file', 'commit', 'main')).not.toContain('gpgsig');
    expect(git(h.repo, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(h.repo, '.git', 'hooks', 'reference-transaction'))).toBe(false);
  });

  test('a killed save leaves no lock or half-made ref, and the next save finishes the job', () => {
    const h = home(testDir('mine-kill'));
    edit(h, 'fixture-plain-helper', '\nFirst.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    const first = git(h.repo, 'rev-parse', 'main');
    const killed = (at) => run(bun(), ['--preload', path.join(import.meta.dir, 'mine-interrupt.mjs'), CLI, 'mine', 'save'], { ...h.env, GSKILLS_TEST_KILL_AT: 'update-ref:' + at });
    const locks = () => spawnSync('find', [path.join(h.repo, '.git'), '-name', '*.lock']).stdout.toString().trim();

    edit(h, 'fixture-plain-helper', 'Second.\n');
    expect(killed('before').status).not.toBe(0);
    expect(git(h.repo, 'rev-parse', 'main')).toBe(first);
    expect(locks()).toBe('');
    expect(mineJson(h.env, 'status').json.skills[0].state).toBe('unsaved');
    const r = mineJson(h.env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved.map((s) => s.skill)).toEqual(['fixture-plain-helper']);
    expect(fs.existsSync(path.join(h.gs, 'mine.lock'))).toBe(false);

    edit(h, 'fixture-plain-helper', 'Third.\n');
    expect(killed('after').status).not.toBe(0);
    const moved = git(h.repo, 'rev-parse', 'main');
    const after = mineJson(h.env, 'save');
    expect(after.status, after.out).toBe(0);
    expect(after.json.saved).toEqual([]);
    expect(after.json.unchanged).toEqual([]);
    expect(git(h.repo, 'rev-parse', 'main')).toBe(moved);
    expect(git(h.repo, 'rev-list', '--count', 'main')).toBe('3');
    expect(git(h.repo, 'status', '--porcelain')).toBe('');
    expect(mineJson(h.env, 'status').json.skills[0].state).toBe('saved');

    edit(h, 'fixture-plain-helper', 'Fourth.\n');
    const refLock = path.join(h.repo, '.git', 'refs', 'heads', 'main.lock');
    fs.writeFileSync(refLock, '');
    const busy = mineJson(h.env, 'save');
    expect(busy.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(busy.error.fix).toContain(refLock);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(refLock, old, old);
    expect(mineJson(h.env, 'save').error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(fs.existsSync(refLock)).toBe(true);
    fs.writeFileSync(path.join(h.gs, 'mine.lock'), '999999999\n');
    expect(mineJson(h.env, 'save').error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(fs.existsSync(refLock)).toBe(true);
    fs.rmSync(refLock);
    expect(mine(h.env, 'save').status).toBe(0);

    fs.writeFileSync(path.join(h.gs, 'mine.lock'), process.pid + '\n');
    edit(h, 'fixture-plain-helper', 'Fifth.\n');
    expect(mineJson(h.env, 'save').error.code).toBe('GSKILLS_MINE_BUSY');
    fs.writeFileSync(path.join(h.gs, 'mine.lock'), '999999999\n');
    expect(mine(h.env, 'save').status).toBe(0);

    const fresh = home(testDir('mine-kill-first'));
    edit(fresh, 'fixture-plain-helper', '\nFirst.\n');
    expect(run(bun(), ['--preload', path.join(import.meta.dir, 'mine-interrupt.mjs'), CLI, 'mine', 'save'], { ...fresh.env, GSKILLS_TEST_KILL_AT: 'update-ref:after' }).status).not.toBe(0);
    const done = mineJson(fresh.env, 'save');
    expect(done.status, done.out).toBe(0);
    expect(done.json.saved).toEqual([]);
    expect(git(fresh.repo, 'status', '--porcelain')).toBe('');
    expect(fs.readFileSync(path.join(fresh.repo, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('First.');
  });

  test('a save stopped between any two of its steps leaves one consistent state that the next save completes', () => {
    for (const at of ['init:after', 'rename-mine:before', 'hash-object:after', 'mktree:after', 'commit-tree:after', 'update-ref:before', 'update-ref:after', 'read-tree:before', 'read-tree:after', 'rename-held:before']) {
      const h = home(testDir('mine-step'));
      edit(h, 'fixture-plain-helper', '\nStopped at ' + at + '.\n');
      ownSkill(h, 'private-notes', { 'notes.md': 'Write to ' + EMAIL + '\n' });
      const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'mine-interrupt.mjs'), CLI, 'mine', 'save'], { ...h.env, GSKILLS_TEST_KILL_AT: at });
      expect(killed.status, at).not.toBe(0);
      const r = mineJson(h.env, 'save');
      expect(r.error?.code, at + ' ' + r.out).toBe('GSKILLS_MINE_FLAGGED');
      expect(git(h.repo, 'rev-list', '--count', 'main'), at).toBe('1');
      expect(bytes(h.repo, 'cat-file', 'blob', 'main:skills/fixture-plain-helper/SKILL.md').equals(fs.readFileSync(path.join(h.skills, 'fixture-plain-helper', 'SKILL.md'))), at).toBe(true);
      expect(git(h.repo, 'status', '--porcelain'), at).toBe('');
      expect(mineJson(h.env, 'status').json.skills.map((s) => [s.name, s.state]), at).toEqual([['fixture-plain-helper', 'saved'], ['private-notes', 'flagged']]);
      expect(spawnSync('find', [h.gs, '-name', '*.lock', '-o', '-name', 'mine.new-*', '-o', '-name', '.new-*']).stdout.toString().trim(), at).toBe('');
      const copies = fs.readdirSync(path.join(h.held, 'private-notes'));
      expect(copies, at).toHaveLength(1);
      expect(inventory(path.join(h.held, 'private-notes', copies[0]), 'private-notes').fingerprint, at).toBe(inventory(path.join(h.skills, 'private-notes'), 'private-notes').fingerprint);
    }
  });

  test('a skill as large as the largest one gskills ships is kept, and a group-writable file is kept as git stores it', () => {
    const h = home(testDir('mine-large'));
    fs.cpSync(path.join(REPO, 'skills', 'page-layout'), path.join(h.skills, 'page-layout'), { recursive: true });
    const state = JSON.parse(fs.readFileSync(path.join(h.gs, 'state.json'), 'utf8'));
    state.skills['page-layout'] = { digest: treeDigest(hashTree(path.join(h.skills, 'page-layout'), { markLinks: true })) };
    fs.writeFileSync(path.join(h.gs, 'state.json'), JSON.stringify(state));
    edit(h, 'page-layout', '\nUse A5 for programmes.\n');
    fs.chmodSync(path.join(h.skills, 'page-layout', 'SKILL.md'), 0o664);
    const r = mineJson(h.env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(r.json.saved.map((s) => s.skill)).toEqual(['page-layout']);
    expect(branchFiles(h.repo).length).toBe(inventory(path.join(h.skills, 'page-layout'), 'page-layout').files.length);
    expect(git(h.repo, 'ls-tree', 'main:skills/page-layout', 'SKILL.md')).toStartWith('100644 blob');
  });

  test('odd file names are kept byte for byte, and a control character keeps that one skill out', () => {
    const h = home(testDir('mine-names'));
    const odd = { 'with space.md': 'a\n', 'ünïcödé.md': 'b\n', '-dash.md': 'c\n', 'quote"s.md': 'd\n', "it's.md": 'e\n', 'dir with space/inner file.md': 'f\n', '__proto__': 'g\n', 'scripts/run.sh': '#!/bin/sh\necho hi\n' };
    ownSkill(h, 'odd-names', odd);
    fs.chmodSync(path.join(h.skills, 'odd-names', 'scripts', 'run.sh'), 0o755);
    ownSkill(h, 'bad-names', { 'new\nline.md': 'x\n' });
    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.json.saved.map((s) => s.skill)).toEqual(['odd-names']);
    expect(r.json.refused).toMatchObject([{ skill: 'bad-names', code: 'GSKILLS_MINE_ADMISSION' }]);
    expect(r.json.refused[0].reasons[0]).toContain('control character');
    for (const [f, body] of Object.entries(odd)) expect(bytes(h.repo, 'cat-file', 'blob', 'main:skills/odd-names/' + f).toString()).toBe(body);
    expect(git(h.repo, 'ls-tree', 'main:skills/odd-names/scripts')).toStartWith('100755 blob');
    expect(git(h.repo, 'status', '--porcelain')).toBe('');
    fs.appendFileSync(path.join(h.skills, 'odd-names', 'dir with space', 'inner file.md'), 'more\n');
    expect(mineJson(h.env, 'diff', 'odd-names').json.files).toEqual([{ status: 'M', path: 'dir with space/inner file.md' }]);
  });

  test('a linked file or folder is refused, and nothing it points to is kept', () => {
    const root = testDir('mine-links');
    const h = home(root);
    fs.writeFileSync(path.join(root, 'outside.md'), 'private\n');
    ownSkill(h, 'linked');
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(h.skills, 'linked', 'notes.md'));
    fs.mkdirSync(path.join(root, 'far-skill'));
    fs.writeFileSync(path.join(root, 'far-skill', 'SKILL.md'), '---\nname: far-skill\ndescription: x\n---\n');
    fs.symlinkSync(path.join(root, 'far-skill'), path.join(h.skills, 'far-skill'));
    edit(h, 'fixture-meeting-prep', '\nMine.\n');
    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.error.code).toBe('GSKILLS_MINE_ADMISSION');
    expect(r.json.saved.map((s) => s.skill)).toEqual(['fixture-meeting-prep']);
    expect(Object.fromEntries(r.json.refused.map((s) => [s.skill, s.reasons.join(' ')]))).toMatchObject({ linked: expect.stringContaining('notes.md is a link'), 'far-skill': expect.stringContaining('skill folder is a link') });
    expect(branchFiles(h.repo).filter((f) => !f.startsWith('skills/fixture-meeting-prep/'))).toEqual([]);
  });

  test('hand-made git states stop saves with a fix, and a hand edit is never saved over', () => {
    const h = home(testDir('mine-git-states'));
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    edit(h, 'fixture-meeting-prep', '\nOne.\n');
    expect(mine(h.env, 'save').status).toBe(0);

    git(h.repo, 'checkout', '-q', '--detach');
    edit(h, 'fixture-plain-helper', 'Two.\n');
    const detached = mineJson(h.env, 'save');
    expect(detached.error.code).toBe('GSKILLS_MINE_DETACHED');
    expect(detached.error.fix).toContain('switch main');
    expect(mineJson(h.env, 'status').json.head.state).toBe('detached');
    git(h.repo, 'switch', '-q', 'main');

    fs.writeFileSync(path.join(h.repo, '.git', 'MERGE_HEAD'), git(h.repo, 'rev-parse', 'main') + '\n');
    expect(mineJson(h.env, 'save').error.code).toBe('GSKILLS_MINE_MERGE_IN_PROGRESS');
    expect(mineJson(h.env, 'status').json.skills.find((s) => s.name === 'fixture-meeting-prep').state).toBe('saved');
    fs.rmSync(path.join(h.repo, '.git', 'MERGE_HEAD'));

    fs.appendFileSync(path.join(h.repo, 'skills', 'fixture-meeting-prep', 'SKILL.md'), 'Edited by hand.\n');
    edit(h, 'fixture-meeting-prep', 'Two.\n');
    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.json.saved.map((s) => s.skill)).toEqual(['fixture-plain-helper']);
    expect(r.json.refused).toMatchObject([{ skill: 'fixture-meeting-prep', code: 'GSKILLS_MINE_DIRTY' }]);
    expect(fs.readFileSync(path.join(h.repo, 'skills', 'fixture-meeting-prep', 'SKILL.md'), 'utf8')).toContain('Edited by hand.');
    expect(fs.readFileSync(path.join(h.repo, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).toContain('Two.');

    git(h.repo, 'add', '-A');
    edit(h, 'fixture-plain-helper', 'Three.\n');
    expect(mineJson(h.env, 'save').json.saved.map((s) => s.skill)).toEqual(['fixture-plain-helper']);
    git(h.repo, 'commit', '-qam', 'Keep the hand edit');
    expect(git(h.repo, 'show', 'main:skills/fixture-plain-helper/SKILL.md')).toContain('Three.');
    expect(git(h.repo, 'show', 'main:skills/fixture-meeting-prep/SKILL.md')).toContain('Edited by hand.');

    git(h.repo, 'reset', '-q', '--hard', 'HEAD~2');
    expect(git(h.repo, 'show', 'main:skills/fixture-plain-helper/SKILL.md')).not.toContain('Three.');
    expect(mineJson(h.env, 'status').json.skills.find((s) => s.name === 'fixture-plain-helper').state).toBe('unsaved');
    const again = mineJson(h.env, 'save', 'fixture-plain-helper');
    expect(again.status, again.out).toBe(0);
    expect(git(h.repo, 'show', 'main:skills/fixture-plain-helper/SKILL.md')).toContain('Three.');
  });

  test('a save from inside the repository folder keeps every skill, and only scratch folders gskills made are removed', () => {
    const h = home(testDir('mine-cwd'));
    fs.mkdirSync(path.join(h.gs, 'mine.new-backup'));
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    edit(h, 'fixture-meeting-prep', '\nOne.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    expect(fs.existsSync(path.join(h.gs, 'mine.new-backup'))).toBe(true);
    edit(h, 'fixture-plain-helper', 'Two.\n');
    const r = run(bun(), [CLI, 'mine', 'save'], h.env, { cwd: path.join(h.repo, 'skills', 'fixture-plain-helper') });
    expect(r.status, r.out).toBe(0);
    expect(branchFiles(h.repo).some((f) => f.startsWith('skills/fixture-meeting-prep/'))).toBe(true);
    expect(git(h.repo, 'show', 'main:skills/fixture-plain-helper/SKILL.md')).toContain('Two.');

    edit(h, 'fixture-recall-first', '\nWrite to ' + EMAIL + '\n');
    fs.mkdirSync(path.join(h.held, 'fixture-recall-first', '.new-keep'), { recursive: true });
    expect(mine(h.env, 'save').status).toBe(1);
    expect(fs.existsSync(path.join(h.held, 'fixture-recall-first', '.new-keep'))).toBe(true);
  });

  test('a link or private-looking name added to a saved skill is reported, never shown as saved, and the folder name is checked too', () => {
    const root = testDir('mine-admission-order');
    const h = home(root);
    ownSkill(h, 'linked');
    expect(mine(h.env, 'save').status).toBe(0);
    fs.writeFileSync(path.join(root, 'outside.md'), 'x\n');
    fs.symlinkSync(path.join(root, 'outside.md'), path.join(h.skills, 'linked', EMAIL + '.md'));
    const st = mineJson(h.env, 'status');
    expect(st.json.skills.find((s) => s.name === 'linked')).toMatchObject({ state: 'refused', code: 'GSKILLS_MINE_ADMISSION' });
    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.json.refused.map((s) => s.skill)).toEqual(['linked']);
    expect(r.out + st.out + mine(h.env, 'status').out).not.toContain(EMAIL);

    const phoneName = '415-' + '867-5309';
    ownSkill(h, phoneName);
    const held = mineJson(h.env, 'save', phoneName);
    expect(held.json.held.map((s) => [s.skill, s.findings[0]])).toEqual([[phoneName, { file: null, line: 0, kind: 'phone' }]]);
    expect(branchFiles(h.repo).some((f) => f.includes(phoneName))).toBe(false);
  });

  test('a skill with more files than the limit is refused before its files are read', () => {
    const h = home(testDir('mine-many-files'));
    ownSkill(h, 'many', Object.fromEntries(Array.from({ length: 205 }, (_, i) => ['f' + i + '.md', 'x\n'])));
    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.json.refused[0].reasons.join(' ')).toContain('206 files, more than 200');
    expect(inventory(path.join(h.skills, 'many'), 'many').files).toHaveLength(200);
  });

  test('the install lock and a just-made empty save lock stop a save; an old empty one does not', () => {
    const h = home(testDir('mine-locks'));
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    fs.writeFileSync(path.join(h.gs, 'install.lock'), process.pid + '\n');
    const busy = mine(h.env, 'save');
    expect(busy.status).not.toBe(0);
    expect(busy.out).toContain('Another gskills command');
    expect(fs.existsSync(h.repo)).toBe(false);
    fs.rmSync(path.join(h.gs, 'install.lock'));

    fs.writeFileSync(h.repo + '.lock', '');
    expect(mineJson(h.env, 'save').error.code).toBe('GSKILLS_MINE_BUSY');
    fs.utimesSync(h.repo + '.lock', new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const r = mine(h.env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(h.repo + '.lock')).toBe(false);
    expect(mine(h.env, 'status').stdout).not.toContain('autosave off');
  });

  test('a refresh after a hand-staged change removes files a saved skill no longer has', () => {
    const h = home(testDir('mine-no-overlay'));
    ownSkill(h, 'alpha', { 'extra.md': 'extra\n' });
    ownSkill(h, 'beta');
    expect(mine(h.env, 'save').status).toBe(0);
    fs.rmSync(path.join(h.skills, 'alpha', 'extra.md'));
    fs.appendFileSync(path.join(h.repo, 'skills', 'beta', 'SKILL.md'), 'Staged by hand.\n');
    git(h.repo, 'add', '-A');
    const r = mineJson(h.env, 'save');
    expect(r.json.saved.map((s) => s.skill)).toEqual(['alpha']);
    expect(r.json.working_folder).toBe('refreshed');
    expect(fs.existsSync(path.join(h.repo, 'skills', 'alpha', 'extra.md'))).toBe(false);
    expect(fs.readFileSync(path.join(h.repo, 'skills', 'beta', 'SKILL.md'), 'utf8')).toContain('Staged by hand.');
  });

  test('a revert staged by hand is kept, and a diff takes only a saved version of that skill', () => {
    const h = home(testDir('mine-staged-revert'));
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    edit(h, 'fixture-meeting-prep', '\nOne.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    const first = git(h.repo, 'rev-parse', 'main').trim();
    edit(h, 'fixture-plain-helper', 'Two.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    git(h.repo, 'checkout', 'HEAD~1', '--', 'skills/fixture-plain-helper');
    const r = mineJson(h.env, 'save');
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(path.join(h.repo, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'utf8')).not.toContain('Two.');
    expect(mineJson(h.env, 'status').json.skills.find((s) => s.name === 'fixture-plain-helper').state).toBe('saved');
    expect(git(h.repo, 'diff', '--cached', '--name-only')).toContain('skills/fixture-plain-helper/SKILL.md');

    expect(mineJson(h.env, 'diff', 'fixture-plain-helper', first).status).toBe(0);
    expect(git(h.repo, 'log', '-1', '--format=%s', 'main~2')).toContain('fixture-meeting-prep');
    expect(mineJson(h.env, 'diff', 'fixture-plain-helper', 'main~2').error.code).toBe('GSKILLS_USAGE');
  });

  test('a link added to an installed skill is refused without following it, and a private-looking subfolder name holds the skill back', () => {
    const root = testDir('mine-installed-link');
    const h = home(root);
    fs.mkdirSync(path.join(root, 'big'));
    fs.symlinkSync(path.join(root, 'big'), path.join(h.skills, 'fixture-meeting-prep', 'big'));
    ownSkill(h, 'phone-folder', { ['notes/415-' + '867-5309.md']: 'fine\n' });
    const r = mineJson(h.env, 'save');
    expect(r.status).toBe(1);
    expect(r.json.refused).toMatchObject([{ skill: 'fixture-meeting-prep', reasons: [expect.stringContaining('big is a link')] }]);
    expect(r.json.held.map((s) => [s.skill, s.findings])).toEqual([['phone-folder', [{ file: null, line: 0, kind: 'phone' }]]]);
  });

  test('a global author or committer setting never reaches a commit, by a save or by hand', () => {
    const h = home(testDir('mine-author'));
    fs.writeFileSync(path.join(h.env.HOME, '.gitconfig'), '[author]\n\tname = Real Person\n\temail = real@corp.invalid\n[committer]\n\tname = Real Person\n\temail = real@corp.invalid\n');
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    fs.appendFileSync(path.join(h.repo, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'By hand.\n');
    expect(run('git', ['-C', h.repo, 'commit', '-qam', 'By hand'], h.env).status).toBe(0);
    expect(run('git', ['-C', h.repo, 'log', '--format=%an <%ae> %cn <%ce>', 'main'], h.env).stdout.trim().split('\n')).toEqual(Array(2).fill('gskills <gskills@localhost.invalid> gskills <gskills@localhost.invalid>'));
  });

  test('a repository made before gskills set its own author and committer gets them on the next save, status changes nothing, and its hand-edit advice keeps the global identity out', () => {
    const h = home(testDir('mine-author-old'));
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    for (const key of ['author.name', 'author.email', 'committer.name', 'committer.email']) git(h.repo, 'config', '--unset', key);
    fs.writeFileSync(path.join(h.env.HOME, '.gitconfig'), '[author]\n\tname = Real Person\n\temail = real@corp.invalid\n[committer]\n\tname = Real Person\n\temail = real@corp.invalid\n');
    fs.appendFileSync(path.join(h.repo, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'Kept by hand.\n');
    edit(h, 'fixture-plain-helper', 'Two.\n');
    const advice = mine(h.env, 'status').stdout.match(/Keep the hand edit with (env -u .*? commit -a), then/);
    expect(run('git', ['-C', h.repo, 'config', '--local', '--get', 'author.name'], h.env).status).toBe(1);
    expect(run('sh', ['-c', advice[1] + ' -qm Kept'], { ...h.env, GIT_AUTHOR_NAME: 'Real Person', GIT_AUTHOR_EMAIL: 'real@corp.invalid', GIT_COMMITTER_NAME: 'Real Person', GIT_COMMITTER_EMAIL: 'real@corp.invalid' }).status).toBe(0);
    expect(run('git', ['-C', h.repo, 'log', '-1', '--format=%an <%ae> %cn <%ce>', 'main'], h.env).stdout.trim()).toBe('gskills <gskills@localhost.invalid> gskills <gskills@localhost.invalid>');
    expect(mine(h.env, 'save').status).toBe(0);
    fs.appendFileSync(path.join(h.repo, 'skills', 'fixture-plain-helper', 'SKILL.md'), 'By hand.\n');
    expect(run('git', ['-C', h.repo, 'commit', '-qam', 'By hand'], h.env).status).toBe(0);
    expect(run('git', ['-C', h.repo, 'log', '-1', '--format=%an <%ae> %cn <%ce>', 'main'], h.env).stdout.trim()).toBe('gskills <gskills@localhost.invalid> gskills <gskills@localhost.invalid>');
  });

  test('a linked repository folder or off switch is never written through', () => {
    const root = testDir('mine-linked-repo');
    const h = home(root);
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    git(other, 'init', '-q', '-b', 'main');
    git(other, 'commit', '-q', '--allow-empty', '-m', 'Theirs');
    const before = git(other, 'rev-parse', 'main');
    fs.symlinkSync(other, h.repo);
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    const r = mineJson(h.env, 'save');
    expect(r.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(r.error.fix).toContain('Remove the link');
    expect(git(other, 'rev-parse', 'main')).toBe(before);
    fs.rmSync(h.repo);
    expect(mine(h.env, 'save').status).toBe(0);
    const shared = path.join(root, 'shared.gitconfig');
    fs.writeFileSync(shared, '[core]\n\tbare = false\n');
    fs.renameSync(path.join(h.repo, '.git', 'config'), path.join(root, 'own.gitconfig'));
    fs.copyFileSync(path.join(root, 'own.gitconfig'), shared);
    fs.symlinkSync(shared, path.join(h.repo, '.git', 'config'));
    for (const key of ['author.name', 'author.email']) run('git', ['config', '--file', shared, '--unset', key], h.env);
    const kept = fs.readFileSync(shared, 'utf8');
    edit(h, 'fixture-plain-helper', 'Two.\n');
    const linkedConfig = mineJson(h.env, 'save');
    expect(linkedConfig.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(fs.readFileSync(shared, 'utf8')).toBe(kept);
    fs.rmSync(path.join(h.repo, '.git', 'config'));
    fs.renameSync(path.join(root, 'own.gitconfig'), path.join(h.repo, '.git', 'config'));
    fs.renameSync(path.join(h.repo, '.git', 'objects'), path.join(root, 'objects'));
    fs.symlinkSync(path.join(root, 'objects'), path.join(h.repo, '.git', 'objects'));
    const objects = spawnSync('find', [path.join(root, 'objects')]).stdout.toString();
    expect(mineJson(h.env, 'save').error.fix).toContain('Remove the link');
    expect(spawnSync('find', [path.join(root, 'objects')]).stdout.toString()).toBe(objects);
    fs.rmSync(path.join(h.repo, '.git', 'objects'));
    fs.renameSync(path.join(root, 'objects'), path.join(h.repo, '.git', 'objects'));
    fs.renameSync(path.join(h.repo, '.git'), path.join(root, 'gitdir'));
    fs.writeFileSync(path.join(h.repo, '.git'), 'gitdir: ' + path.join(root, 'gitdir') + '\n');
    const worktree = mineJson(h.env, 'save');
    expect(worktree.error.code).toBe('GSKILLS_MINE_COMMIT_FAILED');
    expect(worktree.error.fix).toContain('Move it aside');
    fs.rmSync(path.join(h.repo, '.git'));
    fs.renameSync(path.join(root, 'gitdir'), path.join(h.repo, '.git'));
    expect(mine(h.env, 'save').status).toBe(0);
    fs.writeFileSync(path.join(root, 'notes.txt'), 'mine\n');
    fs.symlinkSync(path.join(root, 'notes.txt'), h.repo + '.off');
    expect(mine(h.env, 'autosave', 'off').status).toBe(0);
    expect(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8')).toBe('mine\n');
    expect(fs.lstatSync(h.repo + '.off').isSymbolicLink()).toBe(false);
    fs.rmSync(h.repo + '.off');
    fs.symlinkSync(path.join(root, 'notes.txt'), h.repo + '.off.new-' + process.pid);
    expect(setAutosave({ mine: h.repo }, false)).toMatchObject({ autosave: 'off' });
    expect(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8')).toBe('mine\n');
    expect(fs.lstatSync(h.repo + '.off').isSymbolicLink()).toBe(false);
    expect(fs.existsSync(h.repo + '.off.new-' + process.pid)).toBe(false);
  });

  test('an unreadable skills folder is an error, not an empty list', () => {
    const h = home(testDir('mine-unreadable'));
    edit(h, 'fixture-plain-helper', '\nOne.\n');
    fs.chmodSync(h.skills, 0o000);
    try {
      expect(mine(h.env, 'save').status).not.toBe(0);
      expect(run(bun(), [CLI, 'status'], h.env).stdout).toContain('your skills: unreadable');
    } finally { fs.chmodSync(h.skills, 0o755); }
  });

  test('autosave off and on switch whether gskills saves on its own, and an OpenClaw home is left alone', () => {
    const h = home(testDir('mine-switch'));
    expect(mineJson(h.env, 'autosave', 'off').json.autosave).toBe('off');
    expect(mineJson(h.env, 'status').json.autosave).toBe('off');
    expect(mineJson(h.env, 'off').error.code).toBe('GSKILLS_USAGE');
    edit(h, 'fixture-plain-helper', '\nMine.\n');
    expect(mine(h.env, 'save').status).toBe(0);
    expect(mine(h.env, 'status').stdout).toContain('autosave off');
    expect(mineJson(h.env, 'autosave', 'on').json.autosave).toBe('on');
    expect(run(bun(), [CLI, 'help'], h.env).stdout).toContain('gskills mine save');

    const oc = home(testDir('mine-openclaw'), { harness: 'openclaw' });
    edit(oc, 'fixture-plain-helper', '\nMine.\n');
    const stOc = mineJson(oc.env, 'status');
    expect(stOc.status, stOc.out).toBe(0);
    expect(stOc.json.openclaw).toBe(true);
    for (const sub of ['undo', 'restore', 'drop', 'add']) {
      const r = mineJson(oc.env, sub, 'fixture-plain-helper');
      expect(r.status, sub).toBe(2);
      expect(r.error.code, sub).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    }
  });
});
