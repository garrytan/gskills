import fs from 'node:fs';
import path from 'node:path';
import { inspectSkillAvailability, loadInstallMetadata, stripSkillNamespace } from './availability.mjs';
import { GskillsError } from './errors.mjs';
import { skillMeta, sourceSkills } from './skills.mjs';
import { homeCommand, readJson, writeJson } from './util.mjs';

const NAME_THEN_TEXT = 150;

export const toldFile = (paths) => path.join(paths.gskills, 'private', 'skills-told.json');

function readTold(paths) {
  try {
    const doc = readJson(toldFile(paths), null);
    return Array.isArray(doc?.told) ? doc.told.filter((n) => typeof n === 'string') : [];
  } catch { return []; }
}

const shorten = (text) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= NAME_THEN_TEXT ? t : t.slice(0, NAME_THEN_TEXT).replace(/\s+\S*$/, '') + '…';
};

// The skills this install could add with one command: in an optional set it has
// not chosen, not switched off, and usable without a GBrain it does not have.
export function moreSkills(paths, srcDir, env = process.env) {
  const { state, sets, brainModes, catalogSkillNames } = loadInstallMetadata(paths, srcDir, { requireState: true, env });
  const told = new Set(readTold(paths));
  return sourceSkills(srcDir).filter((s) => !state.skills?.[s.name]).flatMap((s) => {
    const a = inspectSkillAvailability(s.name, { state, sets, brainModes, catalogSkillNames, paths, env });
    if (a.status !== 'set_not_selected') return [];
    return [{ name: s.name, set: a.set, description: shorten(skillMeta(s.dir).description), told: told.has(s.name) }];
  });
}

export function moreCommand(args, { paths, srcDir, env, json, log }) {
  const at = args.indexOf('--told');
  if (args.length && (at !== 0 || args.length < 2 || args.slice(1).some((a) => a.startsWith('-')))) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills more takes nothing, or --told <skill>.', { side: 'none', fix: homeCommand(paths, env, 'more') });
  }
  const all = moreSkills(paths, srcDir, env);
  if (at === 0) {
    const names = args.slice(1).map(stripSkillNamespace);
    const unknown = names.filter((n) => !all.some((s) => s.name === n));
    if (unknown.length) throw new GskillsError('GSKILLS_USAGE', 'Not a skill this install could add: ' + unknown.join(', ') + '.', { side: 'none', fix: homeCommand(paths, env, 'more') });
    fs.mkdirSync(path.dirname(toldFile(paths)), { recursive: true, mode: 0o700 });
    writeJson(toldFile(paths), { told: [...new Set([...readTold(paths), ...names])].sort() }, 0o600);
    log(json ? JSON.stringify({ told: names }) : 'Noted. gskills more won\'t offer ' + names.join(', ') + ' again.');
    return 0;
  }
  const add = homeCommand(paths, env, 'add <skill> --yes');
  if (json) { log(JSON.stringify({ add, skills: all })); return 0; }
  const fresh = all.filter((s) => !s.told);
  const told = all.filter((s) => s.told).map((s) => s.name);
  if (!all.length) { log('This install has every skill it can use.'); return 0; }
  log(fresh.length + ' skills you can add. Add one with: ' + add);
  log('It is then in ' + path.join(paths.skills, '<skill>', 'SKILL.md') + ', and in the skill list from the next session on.');
  log('After you told the person about one, run: ' + homeCommand(paths, env, 'more --told <skill>') + '\n');
  for (const s of fresh) log(s.name + ': ' + s.description);
  if (told.length) log('\nAlready offered to this person, so only bring them up when asked: ' + told.join(', '));
  return 0;
}
