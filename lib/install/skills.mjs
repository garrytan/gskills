import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pluginSkills } from './claude.mjs';
import { readGrokConfig } from './grok.mjs';
import { scanHermesCollisions } from './hermes.mjs';
import { GskillsError } from './errors.mjs';
import { digestAt } from './install-run.mjs';
import { loadedAs } from './loaded-name.mjs';
import { onlyCopies } from './plugin-bundle.mjs';
import { installedDigest } from './receipt.mjs';
import { EXCLUDED_REPO_SKILL_DIRS, gbrainCwd, hashTree, parseFrontmatter, readJson, repoSkillCopyFilter, run, shellQuote, treeDigest, which } from './util.mjs';

// User-facing aliases that resolve to an existing canonical skill folder so
// both names install and inspect the same skill with zero duplication.
export const SKILL_ALIASES = Object.freeze({
  crossfire: 'cross-modal-eval',
});

// User-facing display names for canonical skill folders that have an alias.
export const SKILL_DISPLAY_NAMES = Object.freeze({
  'cross-modal-eval': 'Crossfire',
});

function hasCatalogName(catalogNames, target) {
  if (!catalogNames) return false;
  if (typeof catalogNames.has === 'function' && catalogNames.has(target)) return true;
  const targetLower = target.toLowerCase();
  const entries = (typeof catalogNames.get === 'function' && typeof catalogNames.keys === 'function')
    ? catalogNames.keys()
    : catalogNames;
  for (const entry of entries) {
    if (typeof entry === 'string' && entry.toLowerCase() === targetLower) return true;
  }
  return false;
}

export function resolveSkillAlias(name, catalogNames = null) {
  if (typeof name !== 'string') return name;
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  const colon = trimmed.indexOf(':');
  if (colon > 0 && colon < trimmed.length - 1) {
    const ns = trimmed.slice(0, colon);
    const bare = trimmed.slice(colon + 1);
    if (ns.toLowerCase() !== 'gsk') return trimmed;
    if (catalogNames && (hasCatalogName(catalogNames, 'gsk:' + bare) || hasCatalogName(catalogNames, bare))) {
      return trimmed;
    }
    const bareLower = bare.toLowerCase();
    const canonical = Object.hasOwn(SKILL_ALIASES, bareLower) ? SKILL_ALIASES[bareLower] : null;
    if (!canonical) return trimmed;
    const namespacedCanonical = 'gsk:' + canonical;
    if (catalogNames && !hasCatalogName(catalogNames, namespacedCanonical)) {
      return trimmed;
    }
    return namespacedCanonical;
  }
  if (catalogNames && (hasCatalogName(catalogNames, trimmed) || hasCatalogName(catalogNames, 'gsk:' + trimmed))) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith(loadedAs('')) && hasCatalogName(catalogNames, lower.slice(loadedAs('').length))) return lower.slice(loadedAs('').length);
  const canonical = Object.hasOwn(SKILL_ALIASES, lower) ? SKILL_ALIASES[lower] : null;
  if (!canonical) return trimmed;
  if (!catalogNames) return canonical;
  if (hasCatalogName(catalogNames, canonical)) return canonical;
  if (hasCatalogName(catalogNames, 'gsk:' + canonical)) return 'gsk:' + canonical;
  return trimmed;
}

export function skillAliasesFor(canonicalName) {
  return Object.entries(SKILL_ALIASES)
    .filter(([, target]) => target === canonicalName)
    .map(([alias]) => alias)
    .sort();
}

// The skills a gskills checkout ships: every folder under skills/ with a SKILL.md.
// Repo-side non-distributed subdirectories (such as evals/) are excluded from
// the distribution digest; user-installed folders remain hashed unfiltered.
export function sourceSkills(srcDir) {
  const root = path.join(srcDir, 'skills');
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, 'SKILL.md')))
    .map((e) => {
      const dir = path.join(root, e.name);
      return { name: e.name, dir, digest: treeDigest(hashTree(dir, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS })), meta: parseFrontmatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function skillMeta(dir) {
  try { return parseFrontmatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')); } catch { return {}; }
}

// Skills the user already has from another source, by name, each with the
// harness that loads it: same-name skill folders where Claude Code and Codex
// load skills (GBrain's skillpack scaffold writes there), and the skills of
// enabled GBrain plugins in Claude Code. A folder that resolves into gskills'
// own skills folder is gskills' copy, not another one.
export function existingSkills(paths, { ownPlugin, hermesHome = null, hermesConfigFile = null, env = process.env } = {}) {
  const found = new Map();
  let own = null;
  try { own = fs.realpathSync(paths.skills); } catch {}
  const add = (name, where, harness) => { if (!found.has(name)) found.set(name, []); found.get(name).push({ where, harness }); };
  const expandHome = (p) => (p === '~' ? paths.home : p.startsWith('~/') ? path.join(paths.home, p.slice(2)) : p);
  const scanDirs = [
    [path.join(paths.claude, 'skills'), 'claude-code'],
    [path.join(paths.home, '.agents', 'skills'), 'codex'],
    [path.join(paths.home, '.agents', 'skills'), 'grok'],
    [path.join(paths.home, '.agents', 'skills'), 'muse'],
    [path.join(paths.codex, 'skills'), 'codex'],
    ...(paths.grokSkills ? [[paths.grokSkills, 'grok']] : []),
    ...(paths.museSkills ? [[paths.museSkills, 'muse']] : []),
  ];
  if (paths.grokConfig) {
    const gcfg = readGrokConfig(paths);
    if (gcfg.ok) {
      for (const raw of gcfg.skillsPaths) {
        const dir = expandHome(String(raw));
        if (own) {
          let resolved = null;
          try { resolved = fs.realpathSync(dir); } catch {}
          if (resolved && isInside(resolved, own)) continue;
        }
        scanDirs.push([dir, 'grok']);
      }
    }
  }
  for (const [dir, harness] of scanDirs) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!(e.isDirectory() || e.isSymbolicLink()) || !fs.existsSync(path.join(dir, e.name, 'SKILL.md'))) continue;
      let real = null;
      try { real = fs.realpathSync(path.join(dir, e.name)); } catch {}
      if (own && real && isInside(real, own)) continue;
      add(e.name, path.join(dir, e.name), harness);
    }
  }
  let enabled = {};
  let installed = {};
  try { enabled = readJson(paths.claudeSettings).enabledPlugins ?? {}; } catch {}
  try { installed = readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins ?? {}; } catch {}
  for (const [id, raw] of Object.entries(installed)) {
    if (enabled[id] !== true || id === ownPlugin || !id.startsWith('gbrain')) continue;
    for (const inst of Array.isArray(raw) ? raw : [raw]) {
      const dir = inst?.installPath && path.join(inst.installPath, 'skills');
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink()) add(e.name, 'Claude Code plugin ' + id, 'claude-code');
    }
  }
  if (hermesHome) {
    const hc = scanHermesCollisions(hermesHome, paths.skills, { configFile: hermesConfigFile, env });
    for (const hit of hc.existingEntries) {
      if (hit.tier === 'local') add(hit.name, hit.where, 'hermes');
    }
  }
  return found;
}

const isInside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
export const isFolder = (p) => Boolean(fs.statSync(p, { throwIfNoEntry: false })?.isDirectory());

// What to do with each skill. User edits are found by comparing the installed
// folder with the digest recorded at the last install. notChosen holds the
// skills in sets this install does not include: an edited one is a conflict.
export function refuseLinkedSkills(paths) {
  if (!fs.lstatSync(paths.skills, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  throw new GskillsError('GSKILLS_USAGE', paths.skills + ' is a symbolic link (to ' + fs.readlinkSync(paths.skills) + '). The installer will not add, replace or remove skills inside a linked folder, because it could change files that belong to something else. Nothing was changed.', {
    fix: 'Replace the link with a plain folder: ' + replaceLinkCommand(paths.skills) + '   then run the same command again.',
  });
}

// The same for the folder the differences from an OpenClaw host's own skills
// go to: a link there would put those files, and their removal, wherever it
// leads, which can be a folder OpenClaw owns.
export function refuseLinkedDiffs(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  throw new GskillsError('GSKILLS_USAGE', dir + ' is a symbolic link (to ' + fs.readlinkSync(dir) + '). The installer will not write or remove the differences from the host\'s skills inside a linked folder, because they would land wherever it leads, which can be a folder OpenClaw owns. Nothing was changed.', {
    fix: 'Move the link aside and make a private plain folder in its place: ' + moveLinkAsideCommand(dir) + '   then run the same command again. The installer writes the differences afresh, so nothing needs copying over, and what the link led to stays where it is.',
  });
}

// A shell line that moves a linked folder aside as <folder>.link, refusing to
// overwrite one, and makes an empty folder only its owner can read in its place.
export const moveLinkAsideCommand = (dir) => {
  const [d, l] = [shellQuote(dir), shellQuote(dir + '.link')];
  return '[ ! -e ' + l + ' ] && mv ' + d + ' ' + l + ' && mkdir -m 700 ' + d;
};

// A shell line that swaps a linked folder for a plain copy of what it points
// to, keeping the link as <folder>.link and refusing to overwrite one.
export const replaceLinkCommand = (dir) => {
  const [d, l] = [shellQuote(dir), shellQuote(dir + '.link')];
  return '[ ! -e ' + l + ' ] && mv ' + d + ' ' + l + ' && mkdir ' + d + ' && cp -R ' + shellQuote(dir + '.link/.') + ' ' + shellQuote(dir + '/');
};

// A skill is skipped only when every harness being set up already has one.
export const hasSkill = (existing, name, harness) => (existing.get(name) ?? []).some((e) => e.harness === harness);

// What the last install built into the folder Claude Code loads, by skill, as
// it recorded when it built it. An install from before that record has none, so
// nothing there counts as an edit: a copy a later run left stale must never
// read as one and put an older version of the skill back.
export const builtDigests = (state) => state?.plugin_digests ?? {};

// The skills an install that stopped had already put in ~/.gskills/skills, by
// name and digest: what it noted it would write, and for a gskills up to v1.0.2,
// which noted nothing, folders that hold only files from the copy it left in
// app/skills.
export function halfInstalled(paths, unfinished) {
  const found = {};
  for (const e of unfinished && fs.existsSync(paths.skills) ? fs.readdirSync(paths.skills, { withFileTypes: true }) : []) {
    if (!e.isDirectory()) continue;
    const dir = path.join(paths.skills, e.name);
    const digest = treeDigest(hashTree(dir, { markLinks: true }));
    const shipped = path.join(paths.app, 'skills', e.name);
    if (unfinished.wrote?.[dir]?.includes(digest) || (unfinished.from_journal && isFolder(shipped) && onlyCopies(dir, shipped))) found[e.name] = digest;
  }
  return found;
}

// Skills edited in the folder Claude Code loads, each with that folder, found
// before an install rebuilds it. Such an edit is the user's edit of the skill.
// An edit there and a different edit in ~/.gskills/skills stops everything.
// The build copies what a link in ~/.gskills/skills leads to, so that copy is
// compared by what its links lead to. A file where the loaded skill's folder
// should be is damage, not an edit; the rebuild replaces it.
// After an install that stopped (unfinished), copies it had half replaced are
// passed over; what may be an edit there is kept aside when they are rebuilt.
// So is a copy without its SKILL.md, which no program loads: the skill comes
// back from ~/.gskills/skills, with the edits that are there.
export function pluginEdits(paths, state, { unfinished = false } = {}) {
  const edits = new Map();
  for (const [name, built] of Object.entries(builtDigests(state))) {
    const loaded = path.join(pluginSkills(paths), name);
    const now = installedDigest(loaded);
    if (now === null || now === built || !isFolder(loaded) || !fs.existsSync(path.join(loaded, 'SKILL.md'))) continue;
    // skills off or on stopped with this one, and finishes it when it runs again.
    if (state.toggling?.[name]) continue;
    const mine = path.join(paths.skills, name);
    const there = isFolder(mine) ? treeDigest(hashTree(mine)) : installedDigest(mine);
    if (there === now) continue;
    if (unfinished && (onlyCopies(loaded, mine, path.join(paths.app, 'skills', name)) || (there !== null && there !== built))) continue;
    if (there !== null && there !== built) {
      const [a, b] = [isFolder(mine) ? hashTree(mine) : { '.': there }, hashTree(loaded, { markLinks: true })];
      const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]).sort();
      throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'You edited "' + name + '" both in ' + mine + ' and in the copy Claude Code loads, ' + loaded + ', and the two differ (' + differ.map((f) => path.join(mine, f) + ' and ' + path.join(loaded, f)).join('; ') + '). gskills cannot tell which edit to keep, so nothing was changed.', {
        fix: 'Keep one of them: copy it over the other (to keep Claude Code\'s copy: rm -rf ' + shellQuote(mine) + ' && cp -R ' + shellQuote(loaded) + ' ' + shellQuote(mine) + '), then run the same command again',
        context: { skill: name, gskills_copy: mine, claude_code_copy: loaded },
      });
    }
    edits.set(name, loaded);
  }
  return edits;
}

// edits: skills the user edited in the folder Claude Code loads (pluginEdits),
// judged by that copy instead of the one in ~/.gskills/skills. seen holds what
// was there when it decided, for the check at the moment of writing.
export function planSkills(paths, state, source, existing, notChosen = new Map(), harnesses = ['claude-code', 'codex'], edits = new Map()) {
  refuseLinkedSkills(paths);
  const plan = { add: [], update: [], same: [], keep: [], conflict: [], remove: [], orphan: [], skipped: [], setAside: [], seen: new Map() };
  const sourceNames = new Set(source.map((s) => s.name));
  for (const name of new Set([...sourceNames, ...Object.keys(state?.skills ?? {}), ...edits.keys()])) plan.seen.set(name, digestAt(path.join(paths.skills, name)));
  for (const s of source) {
    if (harnesses.every((h) => hasSkill(existing, s.name, h))) {
      plan.skipped.push({ name: s.name, reason: 'already installed from another source', where: existing.get(s.name).map((e) => e.where) });
      if (fs.existsSync(path.join(paths.skills, s.name)) || edits.has(s.name)) plan.setAside.push(s.name);
      continue;
    }
    const inst = edits.get(s.name) ?? path.join(paths.skills, s.name);
    if (!fs.existsSync(inst)) { plan.add.push(s); continue; }
    const installed = treeDigest(hashTree(inst, { markLinks: true }));
    const recorded = state?.skills?.[s.name]?.digest;
    const entry = edits.has(s.name) ? { ...s, dest: inst } : s;
    if (installed === s.digest) plan.same.push(entry);
    // Without its SKILL.md no program loads it, so it isn't an edit to keep.
    else if (recorded && (installed === recorded || !fs.existsSync(path.join(inst, 'SKILL.md')))) plan.update.push(entry);
    else if (recorded && recorded === s.digest) plan.keep.push(entry);
    else plan.conflict.push(entry);
  }
  for (const name of Object.keys(state?.skills ?? {})) {
    if (sourceNames.has(name)) continue;
    const inst = edits.get(name) ?? path.join(paths.skills, name);
    if (!fs.existsSync(inst)) continue;
    if (treeDigest(hashTree(inst, { markLinks: true })) === state.skills[name].digest) plan.remove.push(name);
    else if (notChosen.has(name) && !state.skills[name].kept) plan.conflict.push({ ...notChosen.get(name), drop: true, ...(edits.has(name) ? { dest: inst } : {}) });
    else plan.orphan.push(name);
  }
  return plan;
}

// With a mode, the folder is made private (0700) and the patch is written with
// that mode, for a diff that may hold another program's private files.
export function writeDiff(paths, s, mode) {
  fs.mkdirSync(paths.diffs, { recursive: true });
  if (mode) fs.chmodSync(paths.diffs, 0o700);
  const out = path.join(paths.diffs, s.name.replaceAll('/', '-') + '.patch');
  const mine = s.dest ?? path.join(paths.skills, s.name);
  const isUpstreamDir = Boolean(fs.statSync(s.dir, { throwIfNoEntry: false })?.isDirectory());
  const hasExcludedRepoDir = isUpstreamDir && [...EXCLUDED_REPO_SKILL_DIRS].some((d) => fs.statSync(path.join(s.dir, d), { throwIfNoEntry: false })?.isDirectory());
  let tmp = null;
  let upstreamDir = s.dir;
  try {
    if (hasExcludedRepoDir) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-diff-'));
      upstreamDir = path.join(tmp, path.basename(s.dir));
      fs.cpSync(s.dir, upstreamDir, { recursive: true, dereference: true, filter: repoSkillCopyFilter(s.dir) });
    }
    let r = which('diff') ? run('diff', ['-ruN', mine, upstreamDir]) : null;
    if (!r || r.status > 1) r = run('git', ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', path.resolve(mine), path.resolve(upstreamDir)], { cwd: gbrainCwd() });
    const patch = (r.stdout || '').replaceAll(upstreamDir, s.dir);
    if (mode) fs.rmSync(out, { force: true });
    fs.writeFileSync(out, patch || '(no textual difference; binary files differ)\n', mode ? { mode } : undefined);
    return out;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}
