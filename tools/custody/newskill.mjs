// A new-skill run measures a skill the pinned base commit doesn't have, from
// the copy of its folder at a candidate commit on a branch that descends from
// the base, against the none and absent controls. Only that folder is taken
// from the candidate: custody makes a commit of its own, the base tree with the
// candidate's folder added and nothing else, and the arms install from it.
// run.mjs makes the checks here before OPEN and the bridge makes them again
// before any key. The request shape is in docs/custody.md ("New-skill runs").
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const NEW_SKILL = 'new-skill';
// The arms of a new-skill run, by name and kind: the candidate's copy of the
// skill and the two controls that hold no copy of it.
export const NEW_SKILL_ARMS = { new: 'target', absent: 'product', none: 'product' };
// The most a candidate's skill folder may hold, checked from git's listing
// before custody writes any copy of it out. The largest skill today is under
// 5 MiB in 35 files.
export const MAX_SKILL = { bytes: 16 * 1024 * 1024, files: 2000 };

// Git's answer, or null when it failed. A listing that doesn't fit in
// MAX_LISTING is TOO_LONG, so a caller can tell an oversized folder from a
// failed command. MAX_LISTING holds the listing of any folder within
// MAX_SKILL: 2,000 entries of at most a 4,096-byte path and 80 bytes of mode,
// type, object id and size each come to under 9 MiB.
export const MAX_LISTING = 16 * 1024 * 1024;
const TOO_LONG = Symbol('too long');
const git = (repo, argv, env) => {
  const r = spawnSync('git', ['-C', repo, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_LISTING, ...(env ? { env } : {}) });
  if (r.error?.code === 'ENOBUFS') return TOO_LONG;
  return r.status === 0 ? r.stdout : null;
};
const ok = (out) => (out === TOO_LONG ? null : out);

// Why a new-skill request can't run, or null: both commits are in the
// checkout, the base has no skills/<skill>, the candidate has its SKILL.md and
// no link or submodule in that folder, which is within MAX_SKILL and holds no
// .gitattributes file anywhere (git archive reads every one of them, and any
// attribute could change which files the copy holds or what they contain),
// the candidate
// descends from the base, and no other skill's folder differs between them, so
// every other skill the arms install is the one the candidate ships.
export function newSkillProblem(repo, { skill, base_commit: base, candidate_commit: candidate }) {
  if ([base, candidate].some((c) => !/^[0-9a-f]{40}$/.test(c ?? '') || ok(git(repo, ['cat-file', '-e', c + '^{commit}'])) === null)) return 'COMMIT_MISSING';
  const dir = 'skills/' + skill;
  const atBase = git(repo, ['ls-tree', base, '--', dir]);
  if (atBase === null) return 'COMMIT_MISSING';
  if (atBase === TOO_LONG || atBase.trim()) return 'SKILL_AT_BASE';
  const tree = git(repo, ['ls-tree', '-r', '-l', '-z', '--full-tree', candidate, '--', dir]);
  if (tree === TOO_LONG) return 'SKILL_TOO_LARGE';
  if (tree === null) return 'COMMIT_MISSING';
  // Each entry is "<mode> <type> <object> <size>", a tab, then the path,
  // which may itself hold tabs.
  const entries = tree.split('\0').filter(Boolean).map((l) => ({ meta: l.slice(0, l.indexOf('\t')).trim().split(/\s+/), file: l.slice(l.indexOf('\t') + 1) }));
  if (!entries.some((e) => e.file === dir + '/SKILL.md')) return 'SKILL_MISSING';
  if (entries.some((e) => ['120000', '160000'].includes(e.meta[0]))) return 'SKILL_LINK';
  if (entries.length > MAX_SKILL.files || entries.reduce((n, e) => n + Number(e.meta[3]), 0) > MAX_SKILL.bytes) return 'SKILL_TOO_LARGE';
  if (entries.some((e) => e.file.split('/').some((part) => part.toLowerCase() === '.gitattributes'))) return 'SKILL_ATTRIBUTES';
  if (spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', base, candidate], { stdio: 'ignore' }).status !== 0) return 'CANDIDATE_NOT_DESCENDANT';
  const changed = ok(git(repo, ['diff', '--name-only', '-z', '--no-renames', base, candidate, '--', 'skills']));
  if (changed === null || changed.split('\0').some((f) => f && !f.startsWith(dir + '/'))) return 'CANDIDATE_OTHER_SKILLS';
  return null;
}

// Custody's commit for a new-skill run: the base tree with the candidate's
// skills/<skill> folder added, the base as its only parent, and a fixed author,
// committer and date (the base's), so one base, candidate and skill always give
// the same commit. A folder no set in sets.json names is in the default set, so
// a plain install of this commit installs the skill. Its objects go into the
// checkout's object store, the way a fetch's do; no branch or tag names it.
export function newSkillCommit(repo, { skill, base_commit: base, candidate_commit: candidate }, scratch, env = process.env) {
  const index = path.join(scratch, 'new-skill.index');
  const date = (ok(git(repo, ['show', '-s', '--format=%ct', base])) ?? '').trim();
  if (!/^[0-9]+$/.test(date)) return null;
  const genv = { PATH: env.PATH, LANG: 'C.UTF-8', HOME: scratch, GIT_INDEX_FILE: index, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'custody', GIT_AUTHOR_EMAIL: 'custody@localhost', GIT_COMMITTER_NAME: 'custody', GIT_COMMITTER_EMAIL: 'custody@localhost', GIT_AUTHOR_DATE: date + ' +0000', GIT_COMMITTER_DATE: date + ' +0000' };
  try {
    if (ok(git(repo, ['read-tree', base], genv)) === null) return null;
    if (ok(git(repo, ['read-tree', '--prefix=skills/' + skill + '/', candidate + ':skills/' + skill], genv)) === null) return null;
    const tree = (ok(git(repo, ['write-tree'], genv)) ?? '').trim();
    if (!/^[0-9a-f]{40}$/.test(tree)) return null;
    const commit = (ok(git(repo, ['commit-tree', '--no-gpg-sign', tree, '-p', base, '-m', 'custody new-skill run: skills/' + skill + ' from ' + candidate + ' on ' + base], genv)) ?? '').trim();
    return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
  } finally {
    fs.rmSync(index, { force: true });
  }
}

// The skill's folder at a commit, written under dest with git archive. Git
// runs with HOME and XDG_CONFIG_HOME in dest's parent folder and no other
// variable from env but PATH, the way the bridge and the runner archive it
// inside a run, so the operator's own git config and attributes never apply.
export function extractSkill(repo, commit, skill, dest, env = process.env) {
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const tar = dest + '.tar';
  const home = path.dirname(dest);
  const a = spawnSync('git', ['-C', repo, 'archive', '--format=tar', '-o', tar, commit, 'skills/' + skill], { stdio: 'ignore', env: { PATH: env.PATH, LANG: 'C.UTF-8', HOME: home, XDG_CONFIG_HOME: path.join(home, 'config') } });
  const x = a.status === 0 && spawnSync('tar', ['-xf', tar, '-C', dest, '--strip-components=2'], { stdio: 'ignore' });
  fs.rmSync(tar, { force: true });
  return !!x && x.status === 0 && fs.existsSync(path.join(dest, 'SKILL.md'));
}
