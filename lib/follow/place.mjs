import path from 'node:path';
import { PLUGIN_PARTS, printable } from '../load-check.mjs';

// Where each file of the chosen skills of one fetched source lands in the
// plugin gskills builds (and in Codex's followed folder): a skill's own files
// in skills/<name>/, and each file it references at the same place relative to
// the skill as in the source. This tree, of places, modes and blob ids, is what
// a follow approves and what a new version is compared with, so a change to a
// file an approved skill references counts and a change to anything else
// doesn't. users names the skills that need each place.
const PARTS = [...PLUGIN_PARTS, '.claude-plugin'].map((x) => x.toLowerCase());

export function placeFiles(fetched, names, others = []) {
  const files = new Map(); const users = new Map();
  const mayNot = []; const escapes = []; const clash = [];
  const all = fetched.skills.map((s) => s.name);
  const helperOf = new Map(fetched.helpers.map((h) => [h.path, h]));
  const put = (at, f, skill) => {
    const had = files.get(at);
    if (had && (had.oid !== f.oid || had.mode !== f.mode)) { clash.push({ place: at, skill, other: had.skill }); return; }
    if (!had) files.set(at, { oid: f.oid, mode: f.mode, skill });
    if (!users.has(at)) users.set(at, new Set());
    users.get(at).add(skill);
  };
  const sourceOf = (n) => fetched.skills[all.indexOf(n)];
  for (const n of names) {
    const s = sourceOf(n);
    for (const f of s.files) if (f.kind === 'file') put(path.posix.join('skills', n, s.dir ? f.path.slice(s.dir.length + 1) : f.path), f, n);
  }
  // A referenced file is copied only where it can't load as something of its
  // own: never as a plugin part, never as a SKILL.md, and never into another
  // skill's folder, which holds that skill's own files or nothing.
  const skillDirs = new Set([...all, ...others].map((n) => String(n).toLowerCase()));
  for (const n of names) {
    const s = sourceOf(n);
    for (const p of s.helpers ?? []) {
      const h = helperOf.get(p);
      if (!h) continue;
      if (h.kind !== 'file') { escapes.push({ skill: n, target: printable(p), why: h.kind === 'link' ? 'a symbolic link' : 'not a file' }); continue; }
      const at = path.posix.normalize(path.posix.join('skills', n, path.posix.relative(s.dir || '.', p)));
      const no = (why) => mayNot.push({ skill: n, file: printable(p), why });
      if (at === '..' || at.startsWith('../')) { no('above the plugin folder gskills builds, so a relative path to it can\'t resolve there'); continue; }
      const lc = at.toLowerCase();
      if (PARTS.some((x) => lc === x || lc.startsWith(x + '/'))) { no('a place where Claude Code would load it as a plugin part, so gskills does not copy it'); continue; }
      if (/(^|\/)skill\.md$/i.test(at)) { no('another skill\'s SKILL.md, which gskills loads only when that skill is chosen and passes the check'); continue; }
      const other = lc.startsWith('skills/') && lc.split('/').length > 2 && skillDirs.has(lc.split('/')[1]) ? at.split('/')[1] : null;
      if (other && other.toLowerCase() !== n.toLowerCase()) { if (!files.has(at)) no('inside the folder of ' + printable(other) + ', a skill this follow does not load'); continue; }
      put(at, h, n);
    }
  }
  const tree = [...files].map(([at, f]) => [at, f.mode, f.oid]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { tree, users, mayNot, escapes, clash };
}

// The skill names and Codex ids of every other followed source, which a
// referenced file may not land under.
export const otherSkillNames = (records, ...skip) => Object.entries(records.sources).filter(([k]) => !skip.includes(k)).flatMap(([, r]) => r.skills.flatMap((o) => [o.name, o.id]));
