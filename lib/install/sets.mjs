import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { readJson } from './util.mjs';

// sets.json names the default set every install gets and the optional sets a
// user adds on purpose. A checkout without it, or a skill it does not list,
// counts as the default set.
export function loadSets(srcDir) {
  const file = path.join(srcDir, 'sets.json');
  if (!fs.existsSync(file)) return { default: { description: 'The skills every install gets.', skills: [] } };
  return readJson(file).sets;
}

export function setOf(sets, name) {
  for (const [set, s] of Object.entries(sets)) if (set !== 'default' && s.skills.includes(name)) return set;
  return 'default';
}

// The line the installer and gskills updates print for a skill an install keeps
// after the release moved it to a set the install has not chosen.
export function keptLine(name, { from, to, release }, when = 'in this release') {
  const was = from === null ? '' : ' from ' + (from === 'default' ? 'the default set' : 'the "' + from + '" set');
  return 'Kept "' + name + '": it moved' + was + ' to the "' + to + '" set ' + (when ?? (!release ? 'in an earlier release' : /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(release) ? 'in commit ' + release.slice(0, 12) : 'in release ' + release)) + '. It stays installed and keeps getting updates. To remove it: gskills remove ' + to + '. To adopt the set: gskills add ' + to + '.';
}

// The sets this install ends with: the default set, the sets installed before,
// and the ones asked for now, less the ones asked to be removed.
export function chooseSets(sets, prior, { sets: add = [], removeSets = [], all = false, profile } = {}) {
  const known = Object.keys(sets);
  const unknown = [...add, ...removeSets].filter((n) => !known.includes(n));
  if (unknown.length) {
    throw new GskillsError('GSKILLS_USAGE', 'There is no set named ' + unknown.map((n) => '"' + n + '"').join(', ') + '. The sets are: ' + known.join(', ') + '.', { fix: 'gskills sets   (lists every set and what it holds)' });
  }
  if (removeSets.includes('default')) throw new GskillsError('GSKILLS_USAGE', 'The default set cannot be removed.', { fix: 'gskills rollback   (undoes the whole install instead)' });
  const everything = all || (!prior && profile === 'standalone' && !add.length && !removeSets.length) || (prior?.all_sets === true && !removeSets.length);
  const names = known.filter((n) => !removeSets.includes(n) && (everything || n === 'default' || add.includes(n) || (prior?.sets ?? []).includes(n)));
  return { names, all: everything };
}
