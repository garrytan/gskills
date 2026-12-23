import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXCLUDED_REPO_SKILL_DIRS, hashTree, parseFrontmatter, readRegularFileBounded, repoSkillCopyFilter, sha256, treeDigest } from './util.mjs';

// OpenClaw loads one skill per name. When the host has a different skill under
// the name of one of gskills', gskills installs its own as gskills-<name>: the
// folder keeps its name, so links from other skills still work, and only the
// name: line of its SKILL.md changes.
export const loadedAs = (name) => 'gskills-' + name;

const renameText = (text, as) => {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---/);
  return m ? m[0].replace(/^name:.*$/m, 'name: ' + as) + text.slice(m[0].length) : text;
};

const shippedTree = (dir) => hashTree(dir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });

export function renamedDigest(dir, as) {
  return treeDigest({ ...shippedTree(dir), 'SKILL.md': sha256(renameText(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), as)) });
}

let staging = null;

// A copy of gskills' skill in dir under the name as, in a temporary folder that
// goes when this process ends.
export function renamedCopy(dir, as) {
  if (!staging) {
    staging = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-renamed-'));
    const mine = staging;
    process.once('exit', () => { try { fs.rmSync(mine, { recursive: true, force: true }); } catch {} });
  }
  const to = path.join(fs.mkdtempSync(path.join(staging, 'copy-')), path.basename(dir));
  fs.cpSync(dir, to, { recursive: true, dereference: true, filter: repoSkillCopyFilter(dir) });
  const file = path.join(to, 'SKILL.md');
  fs.writeFileSync(file, renameText(fs.readFileSync(file, 'utf8'), as));
  return to;
}

// The folder holding gskills' copy of a skill whose digest is digest: dir
// itself, or that copy under its other name, or null when it is neither.
export function shippedCopy(dir, name, digest) {
  try {
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) return null;
    if (treeDigest(shippedTree(dir)) === digest) return dir;
    return renamedDigest(dir, loadedAs(name)) === digest ? renamedCopy(dir, loadedAs(name)) : null;
  } catch { return null; }
}

// The other name of gskills' skill when the copy in dir declares it, or null.
// The file decides, because edits, merges, undo and turning a skill off and on
// all move it around.
export function otherName(dir, name) {
  const raw = readRegularFileBounded(path.join(dir, 'SKILL.md'), { encoding: 'utf8' });
  return raw.ok && parseFrontmatter(raw.text).name === loadedAs(name) ? loadedAs(name) : null;
}

// The skills this install loads under another name, by their own name.
export const renamedSkills = (paths, state) => Object.fromEntries(Object.keys(state?.skills ?? {}).map((name) => [name, otherName(path.join(paths.skills, name), name)]).filter(([, as]) => as));

// A snapshot of a skill's files (readSkillSnapshot) with the name gskills
// ships, so the other name never reads as an edit.
export function underOwnName(snap, name) {
  const file = snap?.files?.['SKILL.md'];
  if (snap?.frontmatter_name !== loadedAs(name) || typeof file?.text !== 'string') return snap;
  const text = renameText(file.text, name);
  const files = Object.assign(Object.create(null), snap.files, { 'SKILL.md': { ...file, text, sha256: sha256(text), bytes: Buffer.byteLength(text) } });
  return { ...snap, files, frontmatter_name: name, digest: snap.digest && treeDigest(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.sha256]))) };
}

export const renamedLine = (name, as, where = '') => 'This server already has a different skill named "' + name + '"' + (where && ' (' + where + ')') + ', which stays as it is. gskills\' own is called "' + as + '" here.';

export const calledLine = (name, as) => '"' + as + '" is gskills\' own "' + name + '", under another name because a different skill already had that one.';
