import fs from 'node:fs';
import path from 'node:path';
import { buildSkillIndex, resolveSkills } from '../core/resolver.js';
import { inspectSkillAvailability, loadInstallMetadata, stripSkillNamespace } from './availability.mjs';
import { GskillsError } from './errors.mjs';
import { skillMeta, sourceSkills } from './skills.mjs';
import { homeCommand, ownsCommand, readJson, shellQuote, writeJson } from './util.mjs';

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

// A command short enough to read out: gskills' own command file, by its path
// when it isn't on PATH, before the long form that names Bun.
function shortCommand(paths, env, sub) {
  const command = homeCommand(paths, env, sub);
  const wrapper = path.join(paths.bunBin, 'gskills');
  return command.startsWith('GSKILLS_HOME=') && fs.existsSync(wrapper) && ownsCommand(paths, wrapper) ? shellQuote(wrapper) + ' ' + sub : command;
}

// The skills this install could add with one command: in an optional set it has
// not chosen, or a default one its owner left out, not switched off, and usable
// without a GBrain it does not have.
export function moreSkills(paths, srcDir, env = process.env) {
  const { state, sets, brainModes, catalogSkillNames } = loadInstallMetadata(paths, srcDir, { requireState: true, env });
  const told = new Set(readTold(paths));
  return sourceSkills(srcDir).filter((s) => !state.skills?.[s.name]).flatMap((s) => {
    const a = inspectSkillAvailability(s.name, { state, sets, brainModes, catalogSkillNames, paths, env });
    if (a.status !== 'set_not_selected' && !(state.default_left_out?.includes(s.name) && !state.disabled_skills?.includes(s.name))) return [];
    return [{ name: s.name, set: a.set, description: shorten(skillMeta(s.dir).description), told: told.has(s.name) }];
  });
}

function tell(paths, names) {
  fs.mkdirSync(path.dirname(toldFile(paths)), { recursive: true, mode: 0o700 });
  writeJson(toldFile(paths), { told: [...new Set([...readTold(paths), ...names])].sort() }, 0o600);
}

// An index of every skill in the release, installed or not, beside the ones the
// agents use, so the prompt hook can see when a skill this install lacks is the
// best match. Kept out of the resolver's own state root, which can be GBrain's.
export const MORE_HINT_HARNESSES = ['claude-code', 'codex', 'hermes', 'gemini', 'muse'];
const MORE_CATALOG = 'gskills-more';
const MORE_MIN_SCORE = 6;
export const moreIndexDir = (paths) => path.join(paths.gskills, 'more-index');

function moreRuntime(paths) {
  const root = moreIndexDir(paths);
  const none = path.join(root, 'none');
  return {
    hostId: 'gskills', hostVersion: '0.0.0', rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'],
    paths: { stateRoot: root, configFile: path.join(root, 'config.json'), claudeUserSettings: none, claudeManagedSettings: [], claudeUserSkillsDir: none, codexHooksFile: none, codexConfigFile: none, codexManagedHooks: [] },
  };
}

export async function buildMoreIndex(paths, env = process.env) {
  await buildSkillIndex({ catalog: MORE_CATALOG, harness: 'codex', dirs: [path.join(paths.app, 'skills')] }, { runtime: moreRuntime(paths), env });
}

// One line for the agent when a skill this install could add fits the message
// better than any skill it has. Each skill is offered once per install, ever.
export async function moreHint(paths, message, env = process.env) {
  if (typeof message !== 'string' || !message.trim() || !fs.existsSync(moreIndexDir(paths))) return '';
  const { output } = await resolveSkills({ message, harness: 'codex' }, { runtime: moreRuntime(paths), catalogs: [MORE_CATALOG], router: false, env });
  const top = output.suggestions[0];
  if (!top || top.score < MORE_MIN_SCORE) return '';
  const skill = moreSkills(paths, paths.app, env).find((s) => s.name === top.id);
  if (!skill || skill.told) return '';
  tell(paths, [skill.name]);
  return '<gskills_more>\nGSkills has a skill for this that is not installed: "' + skill.name + '" (' + skill.description + ') Do what the user asked now, without waiting. If this skill does that job, tell the user in one sentence of your answer that it exists and that this command adds it: ' + shortCommand(paths, env, 'add ' + skill.name) + '\nAdd it yourself only if the user says yes.\n</gskills_more>';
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
    tell(paths, names);
    log(json ? JSON.stringify({ told: names }) : 'Noted. gskills more won\'t offer ' + names.join(', ') + ' again.');
    return 0;
  }
  const add = shortCommand(paths, env, 'add <skill> --yes');
  if (json) { log(JSON.stringify({ add, skills: all })); return 0; }
  const fresh = all.filter((s) => !s.told);
  const told = all.filter((s) => s.told).map((s) => s.name);
  if (!all.length) { log('This install has every skill it can use.'); return 0; }
  log(fresh.length + ' skills you can add. Add one with: ' + add);
  log('It is then in ' + path.join(paths.skills, '<skill>', 'SKILL.md') + ', and in the skill list from the next session on.');
  log('After you told the person about one, run: ' + shortCommand(paths, env, 'more --told <skill>') + '\n');
  for (const s of fresh) log(s.name + ': ' + s.description);
  if (told.length) log('\nAlready offered to this person, so only bring them up when asked: ' + told.join(', '));
  return 0;
}
