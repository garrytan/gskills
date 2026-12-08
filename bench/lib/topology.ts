import { cpSync, lstatSync, mkdirSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { listSkills } from './skills.ts';

export type Harness = 'claude-code' | 'codex' | 'openclaw';
export type Origin = 'gbrain' | 'gskills' | 'gstack' | 'project' | 'distractor';

export interface SetupId { harness: Harness; gstack: boolean; crowded?: boolean }
export const setupName = (s: SetupId) => `${s.harness}${s.gstack ? '+gstack' : ''}${s.crowded ? '+crowded' : ''}`;
export const ALL_SETUPS: SetupId[] = [
  { harness: 'claude-code', gstack: false },
  { harness: 'claude-code', gstack: true },
  { harness: 'codex', gstack: false },
  { harness: 'codex', gstack: true },
];
/** Measured only when named with --setups (Amendment 15): OpenClaw's resolver plugin, alone and with the distractor skills. */
export const OPENCLAW_SETUPS: SetupId[] = [
  { harness: 'openclaw', gstack: false },
  { harness: 'openclaw', gstack: false, crowded: true },
];
/** What GBrain's OpenClaw plugin sends the resolver each turn (Amendment 15): top_k 3 and the description floor; the no-skill gate stays at the resolver's default. */
export const OPENCLAW_TURN = { top_k: 3, min_match_strength: 'description' } as const;
export function parseSetup(s: string): SetupId {
  if (s === 'openclaw' || s === 'openclaw+crowded') return { harness: 'openclaw', gstack: false, ...(s === 'openclaw+crowded' ? { crowded: true } : {}) };
  const m = /^(claude-code|codex)(\+gstack)?$/.exec(s);
  if (!m) throw new Error(`unknown setup "${s}": use claude-code, claude-code+gstack, codex, codex+gstack, openclaw or openclaw+crowded`);
  return { harness: m[1] as Harness, gstack: !!m[2] };
}

export interface CatalogSpec {
  /** GBrain's own skills/ folder at the measured release. */
  gbrainSkills: string;
  /** Names GBrain keeps; every other GBrain skill is expected to come from gskills. */
  gbrainKeep: string[];
  /** Folders holding the gskills catalog as <name>/SKILL.md. */
  gskills: string[];
  /** gskills folders left out of the catalog: the skills in optional sets this catalog does not include. */
  gskillsExclude?: string[];
  /** A public gstack install's Claude Code and Codex skill folders. */
  gstackClaude?: string;
  gstackCodex?: string;
  /** Project skills the user's repository carries (.claude/skills, .agents/skills). */
  project?: string;
  /** Claude Code plugin name gskills installs under. */
  gskillsPlugin: string;
  /**
   * installed: lay gstack out as its installer does, symlinks kept, so the
   * resolver sees what it sees on a real machine (it skips symlinks that leave
   * the folder). copied: every gstack SKILL.md as a plain file, the case where
   * the resolver indexes all of gstack.
   */
  gstackMode?: 'installed' | 'copied';
  /** The crowded condition's distractor skills: a folder of root-* folders, each holding <name>/SKILL.md (bench/distractors). */
  distractors?: string;
}

export interface Catalog { name: string; build: string[] }

export interface Materialized {
  setup: SetupId;
  gbrainHome: string;
  catalogs: Catalog[];
  /** Origin of each suggestion: by catalog for single-origin catalogs, by name for Codex's merged user catalog. */
  catalogOrigin: Record<string, Origin | 'by-name' | 'by-namespace'>;
  nameOrigin: Record<string, Origin>;
  namespaceOrigin: Record<string, Origin>;
  /** Skill names present per origin, after duplicate ids were dropped. */
  present: Record<Origin, string[]>;
  duplicates: string[];
  /** Every skill Claude Code itself lists natively (for the listing estimate). */
  nativeListing: Array<{ id: string; description: string }>;
}

function placeGstack(from: string, to: string, mode: 'installed' | 'copied') {
  mkdirSync(to, { recursive: true });
  if (mode === 'installed') {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    return;
  }
  for (const s of listSkills(from)) {
    mkdirSync(join(to, s.folder), { recursive: true });
    cpSync(join(from, s.folder, 'SKILL.md'), join(to, s.folder, 'SKILL.md'), { dereference: true });
  }
}

function copySkills(from: string, to: string, only?: Set<string>, excludeEvals = false) {
  mkdirSync(to, { recursive: true });
  for (const s of listSkills(from)) {
    if (only && !only.has(s.folder)) continue;
    const skillSrc = join(from, s.folder);
    const evalsDir = join(skillSrc, 'evals');
    const evalsLst = excludeEvals ? lstatSync(evalsDir, { throwIfNoEntry: false }) : undefined;
    const skipEvals = Boolean(evalsLst && (evalsLst.isSymbolicLink() || statSync(evalsDir, { throwIfNoEntry: false })?.isDirectory()));
    cpSync(skillSrc, join(to, s.folder), {
      recursive: true,
      dereference: true,
      ...(skipEvals ? { filter: (src) => src !== evalsDir && !src.startsWith(`${evalsDir}/`) && !src.startsWith(`${evalsDir}\\`) } : {}),
    });
  }
}

/**
 * Lay out one harness setup in a fresh folder the way a real user's machine
 * looks after installing GBrain (its kept skills), gskills and, optionally,
 * gstack, and return the catalogs GBrain's skill-resolver hook would rank for it.
 *
 * Claude Code: claude-code-user (~/.claude/skills, where gstack installs),
 * claude-code-plugins (GBrain's plugin with its kept skills, and the gskills
 * plugin) and the project's .claude/skills. Codex: codex-user
 * (~/.agents/skills with GBrain's scaffolded skills, $CODEX_HOME/skills with
 * gstack, plus gskills' folder through per_harness.codex.dirs) and the
 * project's .agents/skills. OpenClaw: one openclaw-main catalog over GBrain's
 * kept skills, gskills and, crowded, each distractor folder, as the resolver
 * would index them if all were in its folders (Amendment 15).
 */
export function materialize(root: string, setup: SetupId, spec: CatalogSpec): Materialized {
  const home = join(root, 'home');
  const gbrainHome = join(root, 'gbrain-home');
  const proj = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(gbrainHome, '.gbrain'), { recursive: true });
  mkdirSync(join(proj, '.git'), { recursive: true });
  const keep = new Set(spec.gbrainKeep);
  const gbrainKept = listSkills(spec.gbrainSkills).filter(s => keep.has(s.folder));
  const leaveOut = new Set(spec.gskillsExclude ?? []);
  const gskills = spec.gskills.flatMap(listSkills).filter(s => !leaveOut.has(s.folder));
  const gstackDir = setup.harness === 'claude-code' ? spec.gstackClaude : spec.gstackCodex;
  if (setup.gstack && (!gstackDir || !existsSync(gstackDir))) throw new Error(`setup ${setupName(setup)} needs a gstack ${setup.harness} skills folder`);
  const gstack = setup.gstack ? listSkills(gstackDir!) : [];
  const project = spec.project ? listSkills(spec.project) : [];
  const h = setup.harness;
  const catalogs: Catalog[] = [];
  const catalogOrigin: Materialized['catalogOrigin'] = {};
  const nameOrigin: Record<string, Origin> = {};
  const namespaceOrigin: Record<string, Origin> = {};
  const present: Record<Origin, string[]> = { gbrain: [], gskills: [], gstack: [], project: [], distractor: [] };
  const duplicates: string[] = [];
  const nativeListing: Materialized['nativeListing'] = [];

  if (h === 'claude-code') {
    const claude = join(home, '.claude');
    const userSkills = join(claude, 'skills');
    mkdirSync(userSkills, { recursive: true });
    if (setup.gstack) {
      placeGstack(gstackDir!, userSkills, spec.gstackMode ?? 'installed');
      catalogs.push({ name: 'claude-code-user', build: ['--catalog', 'claude-code-user', '--dir', userSkills, '--harness', h] });
      catalogOrigin['claude-code-user'] = 'gstack';
      present.gstack = gstack.map(s => s.name);
      for (const s of gstack) nativeListing.push({ id: s.name, description: s.description });
    }
    const plugins: Record<string, { installPath: string; scope: string; version: string }[]> = {};
    const enabled: Record<string, boolean> = {};
    const addPlugin = (name: string, skills: { from: string; folders: string[] }[], origin: Origin) => {
      const dir = join(home, 'plugins', name);
      mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
      writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name, version: '0.0.0' }) + '\n');
      for (const g of skills) copySkills(g.from, join(dir, 'skills'), new Set(g.folders), origin === 'gskills');
      plugins[`${name}@bench`] = [{ installPath: dir, scope: 'user', version: '0.0.0' }];
      enabled[`${name}@bench`] = true;
      namespaceOrigin[name] = origin;
    };
    addPlugin('gbrain', [{ from: spec.gbrainSkills, folders: gbrainKept.map(s => s.folder) }], 'gbrain');
    const byDir = new Map<string, string[]>();
    for (const s of gskills) byDir.set(s.dir, [...(byDir.get(s.dir) ?? []), s.folder]);
    if (namespaceOrigin[spec.gskillsPlugin]) throw new Error(`gskills plugin name "${spec.gskillsPlugin}" collides with GBrain's plugin`);
    addPlugin(spec.gskillsPlugin, [...byDir].map(([from, folders]) => ({ from, folders })), 'gskills');
    mkdirSync(join(claude, 'plugins'), { recursive: true });
    writeFileSync(join(claude, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }, null, 2) + '\n');
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: enabled }, null, 2) + '\n');
    catalogs.push({ name: 'claude-code-plugins', build: ['--catalog', 'claude-code-plugins', '--claude-plugins', claude, '--harness', h] });
    catalogOrigin['claude-code-plugins'] = 'by-namespace';
    present.gbrain = gbrainKept.map(s => s.name);
    const seen = new Set<string>();
    for (const s of gskills) {
      if (seen.has(s.name)) { duplicates.push(`gskills:${s.name}`); continue; }
      seen.add(s.name);
      present.gskills.push(s.name);
    }
    for (const s of gbrainKept) nativeListing.push({ id: `gbrain:${s.name}`, description: s.description });
    for (const s of gskills.filter(x => present.gskills.includes(x.name))) nativeListing.push({ id: `${spec.gskillsPlugin}:${s.name}`, description: s.description });
    if (project.length) {
      copySkills(spec.project!, join(proj, '.claude', 'skills'));
      catalogs.push({ name: 'claude-code-project-bench', build: ['--catalog', 'claude-code-project-bench', '--dir', join(proj, '.claude', 'skills'), '--scope', 'project', '--harness', h] });
      catalogOrigin['claude-code-project-bench'] = 'project';
      present.project = project.map(s => s.name);
      for (const s of project) nativeListing.push({ id: s.name, description: s.description });
    }
  } else if (h === 'openclaw') {
    const state = join(home, '.openclaw');
    const kept = join(state, 'gbrain-skills');
    const extra = join(state, 'gskills');
    copySkills(spec.gbrainSkills, kept, new Set(gbrainKept.map(s => s.folder)));
    for (const s of gskills) copySkills(s.dir, extra, new Set([s.folder]), true);
    const sources: Array<[Origin, string]> = [['gbrain', kept], ['gskills', extra]];
    if (setup.crowded) {
      if (!spec.distractors || !existsSync(spec.distractors)) throw new Error(`setup ${setupName(setup)} needs the distractor folder (--distractors)`);
      const roots = readdirSync(spec.distractors).filter(f => f.startsWith('root-')).sort();
      if (!roots.some(r => listSkills(join(spec.distractors!, r)).length)) throw new Error(`setup ${setupName(setup)} found no distractor skills in ${spec.distractors} (it needs root-*/<name>/SKILL.md)`);
      for (const r of roots) {
        const to = join(state, 'distractors', r);
        copySkills(join(spec.distractors, r), to);
        sources.push(['distractor', to]);
      }
    }
    catalogs.push({ name: 'openclaw-main', build: ['--catalog', 'openclaw-main', ...sources.flatMap(([, d]) => ['--dir', d]), '--harness', h] });
    catalogOrigin['openclaw-main'] = 'by-name';
    for (const [origin, dir] of sources) for (const s of listSkills(dir)) {
      if (nameOrigin[s.name]) { duplicates.push(`${origin}:${s.name} (kept ${nameOrigin[s.name]})`); continue; }
      nameOrigin[s.name] = origin;
      present[origin].push(s.name);
    }
  } else {
    const agents = join(home, '.agents', 'skills');
    const codexHome = join(home, '.codex', 'skills');
    copySkills(spec.gbrainSkills, agents, new Set(gbrainKept.map(s => s.folder)));
    mkdirSync(codexHome, { recursive: true });
    if (setup.gstack) placeGstack(gstackDir!, codexHome, spec.gstackMode ?? 'installed');
    const extra = join(home, '.gskills', 'skills');
    for (const s of gskills) copySkills(s.dir, extra, new Set([s.folder]), true);
    catalogs.push({ name: 'codex-user', build: ['--catalog', 'codex-user', '--dir', agents, '--dir', codexHome, '--dir', extra, '--harness', h] });
    catalogOrigin['codex-user'] = 'by-name';
    const order: Array<[Origin, { name: string }[]]> = [['gbrain', gbrainKept], ['gstack', gstack], ['gskills', listSkills(extra)]];
    for (const [origin, list] of order) for (const s of list) {
      if (nameOrigin[s.name]) { duplicates.push(`${origin}:${s.name} (kept ${nameOrigin[s.name]})`); continue; }
      nameOrigin[s.name] = origin;
      present[origin].push(s.name);
    }
    if (project.length) {
      copySkills(spec.project!, join(proj, '.agents', 'skills'));
      catalogs.push({ name: 'codex-project-bench', build: ['--catalog', 'codex-project-bench', '--dir', join(proj, '.agents', 'skills'), '--scope', 'project', '--harness', h] });
      catalogOrigin['codex-project-bench'] = 'project';
      present.project = project.map(s => s.name);
    }
  }
  return { setup, gbrainHome, catalogs, catalogOrigin, nameOrigin, namespaceOrigin, present, duplicates, nativeListing };
}

export interface SuggestionLike { id: string; name: string; catalog: string }

export function originOf(m: Materialized, s: SuggestionLike): Origin | 'unknown' {
  const c = m.catalogOrigin[s.catalog];
  if (!c) return 'unknown';
  if (c === 'by-name') return m.nameOrigin[s.name] ?? 'unknown';
  if (c === 'by-namespace') {
    const ns = s.id.includes(':') ? s.id.slice(0, s.id.indexOf(':')) : '';
    return m.namespaceOrigin[ns] ?? 'unknown';
  }
  return c;
}
