// skill-library-cleanup's real script on made-up libraries in real git repositories. The harm it guards against is a lost skill or a lost edit.
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REPO, testDir } from '../../install/helpers.mjs';

const CLI = join(REPO, 'skills/skill-library-cleanup/scripts/library.mjs');
const run = (cmd, cwd, args) => spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: join(cwd, '..', 'home') } });
const git = (d, ...a) => { const r = run('git', d, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a]); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const put = (d, p, b) => { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), b); };
const cli = (d, cmd, ...a) => { const r = run('node', d, [CLI, cmd, '--dir', 'skills', ...a]); return { code: r.status, err: r.stderr, out: r.stdout ? JSON.parse(r.stdout) : null }; };
const pair = ['--skill', 'old-notes', '--into', 'notes'];

function library(ignore = '.env\nnode_modules/\n') {
  const d = join(testDir('library'), 'work');
  mkdirSync(d);
  git(d, 'init', '-q', '-b', 'main');
  put(d, '.gitignore', ignore);
  put(d, 'skills/notes/SKILL.md', '# Notes\nOpen references/merged/old-notes/ for the older rules.\n');
  put(d, 'skills/old-notes/SKILL.md', '# Old notes\nKeep them.\n');
  put(d, 'skills/old-notes/data/raw.bin', Buffer.from([0, 255, 13, 10, 128, 10]));
  put(d, 'skills/old-notes/scripts/run.sh', '#!/bin/sh\necho hi\n');
  chmodSync(join(d, 'skills/old-notes/scripts/run.sh'), 0o755);
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'start');
  return d;
}
const tree = (p, base = p) => readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => {
  const f = join(p, e.name);
  if (e.isDirectory()) return [f.slice(base.length) + '/', ...tree(f, base)];
  return [f.slice(base.length) + ' ' + (e.isSymbolicLink() ? '> ' + readlinkSync(f) : (lstatSync(f).mode & 0o777).toString(8) + ' ' + readFileSync(f).toString('hex'))];
});

test('one whole batch: save, check, remove, confirm on the remote, restore byte for byte', () => {
  const d = library(), remote = testDir('remote');
  git(remote, 'init', '-q', '--bare'); git(d, 'remote', 'add', 'origin', remote); git(d, 'push', '-q', 'origin', 'main');
  mkdirSync(join(d, 'skills/old-notes/empty'));
  const before = tree(join(d, 'skills/old-notes'));
  assert.equal(cli(d, 'save', ...pair).out.saved, 3);
  assert.match(cli(d, 'check', ...pair).out.problems.join(), /git has no exact saved copy of SKILL\.md\. Run: git add/);
  git(d, 'add', 'skills/notes');
  assert.deepEqual(cli(d, 'check', ...pair).out.problems, []);
  rmSync(join(d, 'skills/old-notes/empty'), { recursive: true });
  git(d, 'rm', '-rq', 'skills/old-notes'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'remove');
  git(d, 'fetch', '-q');
  assert.match(cli(d, 'check', ...pair, '--removed', '--ref', 'origin/main').out.problems.join(), /still has old-notes/);
  git(d, 'push', '-q', 'origin', 'main');
  assert.deepEqual(cli(d, 'check', ...pair, '--removed', '--ref', 'origin/main').out.problems, []);
  assert.equal(cli(d, 'restore', ...pair).code, 0);
  assert.deepEqual(tree(join(d, 'skills/old-notes')), before);
  assert.match(cli(d, 'restore', ...pair).err, /already exists/);
});

test('a .git folder, a link or uncommitted work stops the save and names it', () => {
  for (const [make, name] of [
    [(o) => mkdirSync(join(o, '.git')), /\.git \(its own git repository\)/],
    [(o) => mkdirSync(join(o, 'sub/.git'), { recursive: true }), /sub\/\.git/],
    [(o) => symlinkSync('/etc/hostname', join(o, 'link')), /link \(a symbolic link\)/],
    [(o) => writeFileSync(join(o, 'new.txt'), 'x'), /new\.txt \(not committed\)/],
    [(o) => writeFileSync(join(o, 'SKILL.md'), 'x'), /SKILL\.md \(has uncommitted changes\)/],
    [(o) => rmSync(join(o, 'data/raw.bin')), /raw\.bin \(committed, but not a file in the folder\)/],
  ]) {
    const d = library(); make(join(d, 'skills/old-notes'));
    const r = cli(d, 'save', ...pair);
    assert.equal(r.code, 1); assert.match(r.err, name);
    assert.equal(existsSync(join(d, 'skills/notes/references')), false);
  }
});

test('ignored files are never copied, are named, and hold up removal', () => {
  const d = library(), old = join(d, 'skills/old-notes');
  put(old, '.env', 'KEY=made-up'); put(old, 'node_modules/a/index.js', '1'); put(old, 'node_modules/b/index.js', '1');
  const r = cli(d, 'save', ...pair);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.not_saved, ['.env', 'node_modules/']);
  git(d, 'add', '-A');
  assert.doesNotMatch(git(d, 'ls-files'), /\.env|node_modules/);
  assert.equal(cli(d, 'check', ...pair).out.problems.filter((p) => /would be lost/.test(p)).length, 2);
  assert.match(cli(d, 'check', '--skill', 'old-notes').out.problems.join(), /would be lost: \.env/);
  renameSync(join(old, '.env'), join(d, '..', 'moved-' + process.pid)); rmSync(join(old, 'node_modules'), { recursive: true }); git(d, 'add', 'skills/notes');
  assert.equal(cli(d, 'check', ...pair).code, 0);
});

test('a committed node_modules is saved like any other folder', () => {
  const d = library('.env\n');
  put(d, 'skills/old-notes/node_modules/a/index.js', '1'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'vendor');
  assert.equal(cli(d, 'save', ...pair).out.saved, 4);
});

test('the save stops when git would ignore the copy', () => {
  const r = cli(library('merged/\n'), 'save', ...pair);
  assert.equal(r.code, 1); assert.match(r.err, /never be committed/);
});

test('a linked skill elsewhere is listed and does not stop anything', () => {
  const d = library(); cpSync(join(d, 'skills/notes'), join(d, 'elsewhere'), { recursive: true });
  symlinkSync('../elsewhere', join(d, 'skills/linked'));
  cli(d, 'save', ...pair); git(d, 'add', 'skills/notes');
  const r = cli(d, 'check', ...pair);
  assert.equal(r.code, 0); assert.equal(r.out.skipped_links.length, 1);
  symlinkSync('old-notes', join(d, 'skills/alias'));
  assert.match(cli(d, 'save', '--skill', 'alias', '--into', 'notes').err, /is a link/);
});

test('an ordinary word fails only where it refers to the skill', () => {
  const d = library(); put(d, 'skills/recall/SKILL.md', '# Recall\n');
  put(d, 'skills/notes/more.md', 'Good recall matters.\nprecision/recall trade-off\nRun gbrain recall --json.\nrecall the date\n');
  put(d, 'docs/a.md', 'Use \x60recall\x60.\n| recall | memory |\nskills/recall/SKILL.md\n/recall now\n');
  put(d, 'docs/b.yaml', 'composes: [notes, recall]\nskill: recall\nlist:\n  - recall\n');
  put(d, 'jobs.txt', '0 9 * * * recall every morning\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'words');
  const own = cli(d, 'links', '--skill', 'recall').out;
  assert.equal(own.references.length, 0); assert.equal(own.mentions.length, 4);
  assert.equal(cli(d, 'check', '--skill', 'recall').code, 0);
  const all = cli(d, 'links', '--skill', 'recall', '--root', 'docs', '--jobs', 'jobs.txt').out;
  assert.equal(all.references.length, 8);
  assert.equal(cli(d, 'check', '--skill', 'recall', '--root', 'docs').code, 1);
});

test('the scan ignores a shared template and still finds copies', () => {
  const d = library(), words = (s, n) => Array.from({ length: n }, (_, i) => s + i).join(' ');
  for (let i = 0; i < 12; i++) put(d, 'skills/s' + i + '/SKILL.md', words('template', 60) + ' ' + words('own' + i + 'x', 40));
  put(d, 'skills/copy/SKILL.md', words('template', 60) + ' ' + words('own3x', 40) + ' extra words here');
  assert.deepEqual(cli(d, 'scan').out.pairs.map((p) => [p.a, p.b]), [['copy', 's3']]);
});

test('a changed original or a changed copy fails', () => {
  const d = library(); cli(d, 'save', ...pair);
  writeFileSync(join(d, 'skills/old-notes/SKILL.md'), 'new'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'edit');
  assert.match(cli(d, 'check', ...pair).out.problems.join(), /changed or added since it was saved: SKILL\.md/);
  writeFileSync(join(d, 'skills/notes/references/merged/old-notes/files/scripts/run.sh'), 'x');
  assert.match(cli(d, 'check', ...pair).out.problems.join(), /saved copy missing or changed: scripts\/run\.sh/);
  rmSync(join(d, 'skills/old-notes'), { recursive: true });
  assert.match(cli(d, 'restore', ...pair).err, /nothing restored/);
});

// The real script, killed in the middle of its nth write, with half of that file on disk.
function killed(d, nth, ...args) {
  const hook = 'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const w = fs.writeFileSync; let n = 0; fs.writeFileSync = (p, b, o) => { if (++n < ' + nth + ') return w(p, b, o); w(p, b.subarray(0, b.length >> 1), o); process.kill(process.pid, "SIGKILL"); }; syncBuiltinESMExports();';
  const r = run('node', d, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), CLI, args[0], '--dir', 'skills', ...args.slice(1)]);
  assert.equal(r.signal, 'SIGKILL', r.stderr);
}

test('a save killed at any write leaves the old skill alone, and the same command finishes it', () => {
  for (let nth = 1; nth <= 4; nth++) {
    const d = library(), old = join(d, 'skills/old-notes'), before = tree(old);
    killed(d, nth, 'save', ...pair);
    assert.deepEqual(tree(old), before);
    assert.match(cli(d, 'check', ...pair).out.problems.join(), /no saved copy/);
    assert.equal(cli(d, 'save', ...pair).out.saved, 3);
    git(d, 'add', 'skills/notes');
    assert.deepEqual(cli(d, 'check', ...pair).out.problems, []);
  }
});

test('a restore killed at any write leaves no half skill, and the same command finishes it', () => {
  for (let nth = 1; nth <= 3; nth++) {
    const d = library(), old = join(d, 'skills/old-notes'), before = tree(old);
    cli(d, 'save', ...pair); git(d, 'add', '-A'); git(d, 'rm', '-rq', 'skills/old-notes'); git(d, 'commit', '-qm', 'merge');
    killed(d, nth, 'restore', ...pair);
    assert.equal(existsSync(old), false);
    assert.equal(cli(d, 'scan').out.skills, 1);
    assert.equal(cli(d, 'restore', ...pair).code, 0);
    assert.deepEqual(tree(old), before);
    assert.deepEqual(readdirSync(join(d, 'skills')), ['notes', 'old-notes']);
  }
});

test('something of the person in the way of a restore stays as it is', () => {
  const d = library();
  cli(d, 'save', ...pair); git(d, 'add', '-A'); git(d, 'rm', '-rq', 'skills/old-notes'); git(d, 'commit', '-qm', 'merge');
  put(d, 'skills/.old-notes.unfinished/SKILL.md', 'mine');
  assert.match(cli(d, 'restore', ...pair).err, /differs from what is being copied/);
  assert.equal(readFileSync(join(d, 'skills/.old-notes.unfinished/SKILL.md'), 'utf8'), 'mine');
  rmSync(join(d, 'skills/.old-notes.unfinished'), { recursive: true });
  put(d, 'outside/keep.txt', 'mine'); symlinkSync('../gone', join(d, 'skills/old-notes'));
  assert.match(cli(d, 'restore', ...pair).err, /already exists/);
  assert.equal(readlinkSync(join(d, 'skills/old-notes')), '../gone');
});

test('an edit after the save: a new save keeps both, and an edit committed after the check is named', () => {
  const d = library(), md = join(d, 'skills/old-notes/SKILL.md');
  cli(d, 'save', ...pair); git(d, 'add', '-A');
  assert.equal(cli(d, 'save', ...pair).out.saved, 0);
  writeFileSync(md, 'my edit'); git(d, 'commit', '-qam', 'edit');
  assert.equal(cli(d, 'check', ...pair).code, 1);
  const again = cli(d, 'save', ...pair).out;
  assert.equal(again.saved, 3);
  assert.equal(readFileSync(join(again.earlier_copy, 'files/ORIGINAL-SKILL.md'), 'utf8'), '# Old notes\nKeep them.\n');
  git(d, 'add', '-A');
  assert.deepEqual(cli(d, 'check', ...pair).out.problems, []);
  git(d, 'commit', '-qm', 'saved');
  writeFileSync(md, 'a late edit'); git(d, 'commit', '-qam', 'late'); const late = git(d, 'rev-parse', 'HEAD').trim();
  git(d, 'rm', '-rq', 'skills/old-notes'); git(d, 'commit', '-qm', 'merge');
  assert.match(cli(d, 'check', ...pair, '--removed').out.problems.join(), new RegExp('changed in commit ' + late + ', after it was saved'));
});

test('an uncommitted edit in the skill that stays: the save waits, so a failed test cannot take it back', () => {
  const d = library(); writeFileSync(join(d, 'skills/notes/SKILL.md'), 'my edit');
  assert.match(cli(d, 'save', ...pair).err, /Commit these edits first: skills\/notes\/SKILL\.md/);
  assert.equal(existsSync(join(d, 'skills/notes/references')), false);
  git(d, 'update-index', '--assume-unchanged', 'skills/notes/SKILL.md');
  assert.match(cli(d, 'save', ...pair).err, /Commit these edits first/);
  // The same on a second try, when a saved copy is already there, and the way back is today's commit.
  git(d, 'update-index', '--no-assume-unchanged', 'skills/notes/SKILL.md'); git(d, 'commit', '-qam', 'mine');
  assert.equal(cli(d, 'save', ...pair).code, 0); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'saved');
  writeFileSync(join(d, 'skills/notes/SKILL.md'), 'my later edit');
  assert.match(cli(d, 'save', ...pair).err, /Commit these edits first/);
  git(d, 'commit', '-qam', 'later');
  assert.equal(cli(d, 'save', ...pair).out.before_merge, git(d, 'rev-parse', 'HEAD').trim());
});

test('an uncommitted edit after the check: git rm refuses and the edit stays', () => {
  const d = library(), md = join(d, 'skills/old-notes/SKILL.md');
  cli(d, 'save', ...pair); git(d, 'add', '-A');
  assert.equal(cli(d, 'check', ...pair).code, 0);
  writeFileSync(md, 'my edit');
  assert.notEqual(run('git', d, ['rm', '-r', 'skills/old-notes']).status, 0);
  assert.equal(readFileSync(md, 'utf8'), 'my edit');
  git(d, 'checkout', '-q', '--', 'skills/old-notes'); put(d, 'skills/old-notes/log.txt', 'new');
  git(d, 'rm', '-rq', 'skills/old-notes');
  assert.match(cli(d, 'check', ...pair, '--removed').out.problems.join(), /old folder still exists.*log\.txt/);
});

test('nothing is written through a link or outside the library', () => {
  const d = library(); mkdirSync(join(d, 'elsewhere')); symlinkSync('../../elsewhere', join(d, 'skills/notes/references'));
  assert.match(cli(d, 'save', ...pair).err, /references is a link/);
  assert.deepEqual(readdirSync(join(d, 'elsewhere')), []);
  rmSync(join(d, 'skills/notes/references'));
  for (const name of ['../old-notes', '/etc', '..', 'a/b', '.git']) assert.equal(cli(d, 'save', '--skill', name, '--into', 'notes').code, 2);
  cli(d, 'save', ...pair); git(d, 'add', '-A'); git(d, 'rm', '-rq', 'skills/old-notes');
  const at = join(d, 'skills/notes/references/merged/old-notes/manifest.json'), m = JSON.parse(readFileSync(at));
  for (const rel of ['../../escaped.txt', '../notes/SKILL.md']) {
    writeFileSync(at, JSON.stringify({ ...m, files: { ...m.files, [rel]: m.files['SKILL.md'] } }));
    assert.match(cli(d, 'restore', ...pair).err, /bad path/);
  }
  assert.equal(existsSync(join(d, 'escaped.txt')), false); assert.equal(existsSync(join(d, 'skills/old-notes')), false);
});

test('a link elsewhere into the old folder, a file git left out and a copy git would change hold up removal', () => {
  const d = library(); symlinkSync('../old-notes/SKILL.md', join(d, 'skills/notes/shared.md'));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'link');
  cli(d, 'save', ...pair); git(d, 'add', '-A');
  assert.match(cli(d, 'check', ...pair).out.problems.join(), /shared\.md.*a link into the old folder/);
  const e = library(); git(e, 'update-index', '--skip-worktree', 'skills/old-notes/data/raw.bin'); rmSync(join(e, 'skills/old-notes/data/raw.bin'));
  assert.match(cli(e, 'save', ...pair).err, /raw\.bin \(committed, but not a file/);
  const f = library(); put(f, 'skills/old-notes/.gitignore', 'data/\n'); put(f, 'skills/notes/.gitattributes', '*.sh text eol=lf\n'); put(f, 'skills/old-notes/scripts/dos.sh', 'echo\r\n');
  git(f, 'add', '-A'); git(f, 'commit', '-qm', 'more');
  assert.equal(cli(f, 'save', ...pair).out.saved, 5); git(f, 'add', '-A');
  const problems = cli(f, 'check', ...pair).out.problems.join();
  assert.match(problems, /no exact saved copy of data\/raw\.bin/); assert.match(problems, /no exact saved copy of scripts\/dos\.sh/);
});

test('exact copies: only the same byte for byte counts, and no saved copy or test is needed', () => {
  const d = library(); cpSync(join(d, 'skills/old-notes'), join(d, 'skills/notes-copy'), { recursive: true });
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'copy');
  assert.deepEqual(cli(d, 'scan').out.pairs[0], { a: 'notes-copy', b: 'old-notes', identical: true, overlap: 1 });
  const same = ['--skill', 'old-notes', '--same-as', 'notes-copy'];
  // notes/SKILL.md still names old-notes, so a person has to point it at the copy first.
  put(d, 'skills/notes/SKILL.md', '# Notes\n'); git(d, 'commit', '-qam', 'pointer');
  assert.deepEqual(cli(d, 'check', ...same).out.problems, []);
  chmodSync(join(d, 'skills/notes-copy/scripts/run.sh'), 0o644); git(d, 'commit', '-qam', 'mode');
  assert.equal(cli(d, 'scan').out.pairs[0].identical, false);
  assert.match(cli(d, 'check', ...same).out.problems.join(), /not the same byte for byte/);
  chmodSync(join(d, 'skills/notes-copy/scripts/run.sh'), 0o755); git(d, 'commit', '-qam', 'mode back');
  git(d, 'rm', '-rq', 'skills/old-notes'); git(d, 'commit', '-qm', 'one copy');
  const r = cli(d, 'check', ...same, '--removed', '--ref', 'main').out;
  assert.deepEqual(r.problems, []);
  git(d, 'checkout', '-q', r.restore_from, '--', 'skills/old-notes');
  assert.deepEqual(tree(join(d, 'skills/old-notes')), tree(join(d, 'skills/notes-copy')));
});

test('skills a gskills install put there are listed, never merged; the person\'s own beside them are', () => {
  const d = library(), home = join(d, '../home/.gskills');
  put(home, 'state.json', JSON.stringify({ gskills_version: '1.0.0', skills: { 'qr-code': {} }, harnesses: { openclaw: { standalone_workspace: d, workspace_skills: ['old-notes'] } } }));
  put(home, 'skills/qr-code/SKILL.md', '# QR\n'); symlinkSync(join(home, 'skills/qr-code'), join(d, 'skills/qr-code'));
  assert.deepEqual(cli(d, 'scan').out.installed_by_gskills, ['old-notes', 'qr-code']);
  for (const args of [['save', ...pair], ['check', ...pair], ['check', '--skill', 'old-notes'], ['cost', ...pair], ['save', '--skill', 'notes', '--into', 'qr-code']]) assert.match(cli(d, ...args).err, /gskills skills off (?:old-notes|qr-code)/);
  assert.equal(existsSync(join(d, 'skills/notes/references')), false);
});

test('the cost of a test is known before it starts', () => {
  const d = library(), r = cli(d, 'cost', ...pair, '--questions', '12', '--price-in', '5', '--price-out', '25').out;
  assert.equal(r.model_calls, 122); assert.equal(r.calls.answers, 108);
  assert.equal(r.usd, Number(((r.input_tokens * 5 + r.output_tokens * 25) / 1e6).toFixed(2)));
  assert.equal(cli(d, 'cost', ...pair).out.usd, null);
  assert.ok(cli(d, 'cost', ...pair, '--session', '20000').out.input_tokens > r.input_tokens + 2_000_000);
  assert.equal(cli(d, 'cost', ...pair, '--questions', 'x').code, 2);
});
