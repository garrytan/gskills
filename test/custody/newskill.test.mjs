import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { extractSkill, MAX_LISTING, newSkillCommit, newSkillProblem } from '../../tools/custody/newskill.mjs';
import { testDir } from './helpers.mjs';

const git = (repo, ...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
const write = (repo, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const commit = (repo, msg) => {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', msg);
  return git(repo, 'rev-parse', 'HEAD').stdout.trim();
};

// A base that has one skill, and a branch from it whose only skills/ change
// adds skills/new-one. The branch also changes files outside skills/, which a
// new-skill run never takes. Each other candidate is a branch of its own from
// the base, and the checkout is left on the base. The candidates with an
// attributes file in the folder are built only when asked for, since each
// branch adds to every test that builds the repository.
function repoWithBranches({ attributes = false } = {}) {
  const repo = path.join(testDir('newskill'), 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'README.md', 'base readme\n');
  write(repo, 'skills/old-one/SKILL.md', '---\nname: old-one\n---\nYou MUST keep the old line.\n');
  commit(repo, 'root');
  write(repo, 'README.md', 'base readme, second commit\n');
  const base = commit(repo, 'base');
  const branch = (name, files, from = base) => {
    git(repo, 'checkout', '-q', '-b', name, from);
    for (const [rel, text] of Object.entries(files)) {
      if (text === null) fs.rmSync(path.join(repo, rel), { recursive: true });
      else if (typeof text === 'object') {
        fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
        fs.symlinkSync(text.link, path.join(repo, rel));
      } else write(repo, rel, text);
    }
    const c = commit(repo, name);
    git(repo, 'checkout', '-q', 'main');
    return c;
  };
  const skill = { 'skills/new-one/SKILL.md': '---\nname: new-one\n---\nYou MUST write the new line.\n', 'skills/new-one/references/more.md': 'NEVER skip the check.\n' };
  const candidate = branch('candidate', { ...skill, 'README.md': 'changed on the branch\n', 'cases/new-one/contract-lines.json': '[]\n', 'tools/extra.mjs': 'export {};\n' });
  return {
    repo,
    base,
    candidate,
    other: branch('other', { ...skill, 'skills/old-one/SKILL.md': '---\nname: old-one\n---\nYou MUST keep the edited line.\n' }),
    removed: branch('removed', { ...skill, 'skills/old-one': null }),
    linked: branch('linked', { ...skill, 'skills/new-one/link.md': { link: '../old-one/SKILL.md' } }),
    noSkill: branch('no-skill', { 'skills/new-one/notes.md': 'no SKILL.md here\n' }),
    sibling: branch('sibling', skill, base + '~1'),
    big: branch('big', { ...skill, 'skills/new-one/assets/big.bin': 'x'.repeat(16 * 1024 * 1024 + 1) }),
    unicode: branch('unicode', { ...skill, 'skills/new-one/references/r\u00e9sum\u00e9.md': 'You MUST keep it.\n' }),
    attributes: branch('attributes', { ...skill, '.gitattributes': 'skills/new-one/references/more.md export-ignore\n' }),
    subst: branch('subst', { ...skill, 'skills/new-one/.gitattributes': '*.md export-subst\n' }),
    filtered: branch('filtered', { ...skill, 'skills/new-one/references/.gitattributes': '*.md filter=lfs diff=lfs\n' }),
    ident: branch('ident', { ...skill, 'skills/new-one/.gitattributes': '[attr]stamp ident\n*.md stamp\n' }),
    plainAttributes: branch('plain-attributes', { ...skill, 'skills/new-one/.gitattributes': '*.md text eol=lf\n' }),
    ...(attributes && {
      exportIgnore: branch('export-ignore', { ...skill, 'skills/new-one/.gitattributes': 'references/more.md export-ignore\n' }),
      emptyAttributes: branch('empty-attributes', { ...skill, 'skills/new-one/deep/er/.gitattributes': '' }),
      upperAttributes: branch('upper-attributes', { ...skill, 'skills/new-one/.GitAttributes': '* -text\n' }),
      tabAttributes: branch('tab-attributes', { ...skill, 'skills/new-one/a\tb/.gitattributes': '*.md export-ignore\n' }),
      attributesFolder: branch('attributes-folder', { ...skill, 'skills/new-one/.gitattributes/notes.md': 'a folder, not an attributes file\n' }),
    }),
    git: (...a) => git(repo, ...a),
  };
}

test('a new-skill candidate: missing at the base, present at the candidate, which descends from the base and changes no other skill', { timeout: 30000 }, () => {
  const r = repoWithBranches({ attributes: true });
  const req = (over = {}) => ({ skill: 'new-one', base_commit: r.base, candidate_commit: r.candidate, ...over });
  expect(newSkillProblem(r.repo, req())).toBe(null);
  // A file name git would quote is still inside the skill's folder.
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.unicode }))).toBe(null);
  // The skill is present at the base: that is a change to a skill, not a new one.
  expect(newSkillProblem(r.repo, req({ skill: 'old-one' }))).toBe('SKILL_AT_BASE');
  // Missing at both, or a folder with no SKILL.md.
  expect(newSkillProblem(r.repo, req({ skill: 'never-was' }))).toBe('SKILL_MISSING');
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.noSkill }))).toBe('SKILL_MISSING');
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.linked }))).toBe('SKILL_LINK');
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.big }))).toBe('SKILL_TOO_LARGE');
  // Any .gitattributes in the folder is refused, whatever it holds and at any
  // depth: git archive reads each one, and any attribute could change which
  // files the copy holds or what they contain (export-ignore drops a file,
  // eol and text rewrite one). A path that holds a tab, a name in other case
  // and a folder of that name count too. The candidate's root file is not in
  // the folder, and custody's commit never takes it.
  for (const c of ['subst', 'filtered', 'ident', 'plainAttributes', 'exportIgnore', 'emptyAttributes', 'upperAttributes', 'tabAttributes', 'attributesFolder']) expect([c, newSkillProblem(r.repo, req({ candidate_commit: r[c] }))]).toEqual([c, 'SKILL_ATTRIBUTES']);
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.attributes }))).toBe(null);
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.sibling }))).toBe('CANDIDATE_NOT_DESCENDANT');
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.other }))).toBe('CANDIDATE_OTHER_SKILLS');
  expect(newSkillProblem(r.repo, req({ candidate_commit: r.removed }))).toBe('CANDIDATE_OTHER_SKILLS');
  // Both commits must be full ids of commits in the checkout.
  expect(newSkillProblem(r.repo, req({ candidate_commit: 'f'.repeat(40) }))).toBe('COMMIT_MISSING');
  expect(newSkillProblem(r.repo, req({ base_commit: 'main' }))).toBe('COMMIT_MISSING');
  expect(newSkillProblem(r.repo, req({ base_commit: undefined }))).toBe('COMMIT_MISSING');
  const tree = r.git('rev-parse', r.base + '^{tree}').stdout.trim();
  expect(newSkillProblem(r.repo, req({ base_commit: tree }))).toBe('COMMIT_MISSING');
});

// A listing larger than git's output buffer is a folder over MAX_SKILL, never
// a missing commit or skill. The tree is built in the index alone, from one
// blob, so the test writes no files of that size.
test('a git listing too long for its buffer is SKILL_TOO_LARGE', { timeout: 60000 }, () => {
  const r = repoWithBranches();
  const blob = spawnSync('git', ['-C', r.repo, 'hash-object', '-w', '--stdin'], { input: 'x\n', encoding: 'utf8' }).stdout.trim();
  const index = path.join(testDir('newskill-long-index'), 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  spawnSync('git', ['-C', r.repo, 'read-tree', r.candidate], { env });
  const pad = 'p'.repeat(100);
  const lines = [];
  for (let i = 0; i < 150000; i++) lines.push('100644 ' + blob + '\tskills/new-one/many/' + pad + i + '.md');
  expect(spawnSync('git', ['-C', r.repo, 'update-index', '--index-info'], { env, input: lines.join('\n') + '\n' }).status).toBe(0);
  const tree = spawnSync('git', ['-C', r.repo, 'write-tree'], { env, encoding: 'utf8' }).stdout.trim();
  const long = spawnSync('git', ['-C', r.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit-tree', tree, '-p', r.candidate, '-m', 'long'], { encoding: 'utf8' }).stdout.trim();
  expect(long).toMatch(/^[0-9a-f]{40}$/);
  const listing = spawnSync('git', ['-C', r.repo, 'ls-tree', '-r', '-l', '-z', '--full-tree', long, '--', 'skills/new-one'], { maxBuffer: 1 << 30 }).stdout.length;
  expect(listing).toBeGreaterThan(MAX_LISTING);
  expect(newSkillProblem(r.repo, { skill: 'new-one', base_commit: r.base, candidate_commit: long })).toBe('SKILL_TOO_LARGE');
});

test("custody's commit is the base tree plus the candidate's skill folder only, with the base as parent, the same every time and named by no ref", () => {
  const r = repoWithBranches();
  const req = { skill: 'new-one', base_commit: r.base, candidate_commit: r.candidate };
  const scratch = testDir('newskill-scratch');
  const c = newSkillCommit(r.repo, req, scratch);
  expect(c).toMatch(/^[0-9a-f]{40}$/);
  expect(fs.existsSync(path.join(scratch, 'new-skill.index'))).toBe(false);
  // The same inputs give the same commit, from any scratch folder and later.
  expect(newSkillCommit(r.repo, req, testDir('newskill-scratch-2'))).toBe(c);
  expect(c).not.toBe(r.candidate);
  expect(r.git('rev-parse', c + '^@').stdout.trim()).toBe(r.base);
  expect(r.git('show', '-s', '--format=%ct %an %cn', c).stdout.trim()).toBe(r.git('show', '-s', '--format=%ct', r.base).stdout.trim() + ' custody custody');
  // Only the skill folder differs from the base; the branch's other changes
  // (README.md, cases/, tools/) are not in it.
  expect(r.git('diff', '--name-only', r.base, c).stdout.trim().split('\n')).toEqual(['skills/new-one/SKILL.md', 'skills/new-one/references/more.md']);
  expect(r.git('rev-parse', c + ':skills/new-one').stdout).toBe(r.git('rev-parse', r.candidate + ':skills/new-one').stdout);
  expect(r.git('show', c + ':README.md').stdout).toBe('base readme, second commit\n');
  // No branch or tag names it, and the wrapper's own lookups still find it:
  // gskills-eval resolves --gskills with rev-parse --verify <c>^{commit} and
  // installs from git archive <c> (runner/src/cli.ts, runner/src/arms.ts).
  expect(r.git('for-each-ref', '--contains', c).stdout).toBe('');
  expect(r.git('rev-parse', '--verify', c + '^{commit}').stdout.trim()).toBe(c);
  expect(r.git('rev-parse', c + '^{tree}').status).toBe(0);
  const files = spawnSync('sh', ['-c', 'git -C "$1" archive "$2" | tar -t', 'sh', r.repo, c], { encoding: 'utf8' }).stdout.split('\n');
  expect(files).toEqual(expect.arrayContaining(['skills/new-one/SKILL.md', 'skills/old-one/SKILL.md', 'README.md']));
  expect(files).not.toContain('tools/extra.mjs');
  // A candidate with no such folder makes no commit.
  expect(newSkillCommit(r.repo, { ...req, skill: 'never-was' }, scratch)).toBe(null);
});

test("extractSkill writes the skill's folder at a commit, and fails where the commit has none", () => {
  const r = repoWithBranches();
  const dest = path.join(testDir('newskill-extract'), 'skill');
  expect(extractSkill(r.repo, r.candidate, 'new-one', dest)).toBe(true);
  expect(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).toContain('You MUST write the new line.');
  expect(fs.readFileSync(path.join(dest, 'references', 'more.md'), 'utf8')).toBe('NEVER skip the check.\n');
  expect(extractSkill(r.repo, r.base, 'new-one', path.join(path.dirname(dest), 'none'))).toBe(false);
  // git archive applies the archived commit's .gitattributes, so the
  // candidate's own root file can drop part of its copy; custody's commit,
  // which the arms install, keeps the base's and the whole folder.
  const dropped = path.join(path.dirname(dest), 'dropped');
  expect(extractSkill(r.repo, r.attributes, 'new-one', dropped)).toBe(true);
  expect(fs.existsSync(path.join(dropped, 'references', 'more.md'))).toBe(false);
  const own = newSkillCommit(r.repo, { skill: 'new-one', base_commit: r.base, candidate_commit: r.attributes }, testDir('newskill-attributes'));
  expect(extractSkill(r.repo, own, 'new-one', path.join(path.dirname(dest), 'kept'))).toBe(true);
  expect(fs.existsSync(path.join(path.dirname(dest), 'kept', 'references', 'more.md'))).toBe(true);
});

test("extractSkill never reads the operator's own git config or attributes file", () => {
  const r = repoWithBranches();
  const home = testDir('newskill-operator-home');
  fs.writeFileSync(path.join(home, 'attributes'), 'skills/new-one/references/more.md export-ignore\n');
  fs.writeFileSync(path.join(home, '.gitconfig'), '[core]\n\tattributesFile = ' + path.join(home, 'attributes') + '\n');
  const env = { PATH: process.env.PATH, HOME: home };
  // Under that home a plain git archive drops the file.
  const listed = spawnSync('sh', ['-c', 'git -C "$1" archive "$2" skills/new-one | tar -t', 'sh', r.repo, r.candidate], { encoding: 'utf8', env }).stdout;
  expect(listed).not.toContain('references/more.md');
  const dest = path.join(testDir('newskill-extract-clean'), 'skill');
  expect(extractSkill(r.repo, r.candidate, 'new-one', dest, env)).toBe(true);
  expect(fs.readFileSync(path.join(dest, 'references', 'more.md'), 'utf8')).toBe('NEVER skip the check.\n');
});
