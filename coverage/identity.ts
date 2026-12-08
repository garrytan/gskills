#!/usr/bin/env bun
/**
 * Byte-identity check for skills that come from GBrain: each gskills skill
 * whose coverage disposition is "move" must hold exactly the files GBrain's
 * skills/<name>/ holds at the named release, byte for byte, and nothing else.
 * GBrain's shared files that gskills carries beside its skills (every file in
 * skills/conventions/ and every file directly in skills/) must each match
 * GBrain's file at the same path.
 * Usage:
 *   bun coverage/identity.ts --gbrain-root <GBrain checkout at the tag> --tag <tag> [--skills skills] [--map coverage/gbrain-skills.json] [--ignore <file name>]... [--ignore-dir <dir name>]...
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadMap, type CoverageMap } from './check.ts';

export interface SkillIdentity { skill: string; status: 'identical' | 'differs' | 'missing-upstream'; problems: string[] }

function files(dir: string, ignore: Set<string>, ignoreDirs: Set<string> = new Set()): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (depth === 0 && ignoreDirs.has(e.name)) continue;
        walk(p, depth + 1);
      } else if (!ignore.has(e.name)) {
        out.push(relative(dir, p).replaceAll('\\', '/'));
      }
    }
  };
  walk(dir, 0);
  return out.sort();
}

function firstDiff(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
}

/** Validate a single top-level directory name passed to --ignore-dir. */
export function isValidIgnoreDir(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

/**
 * Compare one gskills skill folder with GBrain's copy of the same skill.
 * ignoreDirs is intentionally asymmetric: matching top-level directories are
 * ignored ONLY on the local gskills side. If upstream GBrain ever ships files
 * inside an ignored directory name, comparison fails closed.
 */
export function compareSkill(
  skill: string,
  ours: string,
  upstream: string,
  ignore: Set<string> = new Set(),
  ignoreDirs: Set<string> = new Set(),
): SkillIdentity {
  if (!existsSync(upstream) || !statSync(upstream).isDirectory()) return { skill, status: 'missing-upstream', problems: [`GBrain has no skills/${skill}/ at this release`] };
  const problems: string[] = [];
  const mine = files(ours, ignore, ignoreDirs);
  const theirs = files(upstream, ignore);
  for (const f of theirs) {
    const slash = f.indexOf('/');
    const topDir = slash > 0 ? f.slice(0, slash) : '';
    if (topDir && ignoreDirs.has(topDir)) {
      problems.push(`upstream GBrain ships ${f} inside ignored dir "${topDir}" (--ignore-dir is gskills-only)`);
      continue;
    }
    if (!mine.includes(f)) { problems.push(`missing ${f}`); continue; }
    const a = readFileSync(join(ours, f));
    const b = readFileSync(join(upstream, f));
    if (!a.equals(b)) problems.push(`${f} differs at byte ${firstDiff(a, b)} (ours ${a.length} bytes, GBrain ${b.length})`);
  }
  for (const f of mine) if (!theirs.includes(f)) problems.push(`extra ${f} (not in GBrain's copy)`);
  return { skill, status: problems.length ? 'differs' : 'identical', problems };
}

/** Partition moving skills into those still byte-checked against GBrain and those explicitly maintained ahead of GBrain in gskills. */
export function partitionMoveNames(map: CoverageMap): { checked: string[]; maintainedInGskills: string[] } {
  const checked: string[] = [];
  const maintainedInGskills: string[] = [];
  for (const [name, entry] of Object.entries(map.skills)) {
    if (entry.disposition !== 'move') continue;
    if (entry.maintained_in === 'gskills') maintainedInGskills.push(name);
    else checked.push(name);
  }
  return { checked: checked.sort(), maintainedInGskills: maintainedInGskills.sort() };
}

/** Every skill folder in skillsDir that the map says moves from GBrain, compared with GBrain's skills/ folder. */
export function checkIdentity(
  skillsDir: string,
  gbrainSkills: string,
  moveNames: string[],
  ignore: Set<string> = new Set(),
  ignoreDirs: Set<string> = new Set(),
): SkillIdentity[] {
  if (!existsSync(skillsDir)) return [];
  const present = readdirSync(skillsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  return moveNames.filter(n => present.includes(n)).sort().map(n => compareSkill(n, join(skillsDir, n), join(gbrainSkills, n), ignore, ignoreDirs));
}

/** Every shared file gskills carries (each file in skillsDir/conventions/ and each file directly in skillsDir), compared with GBrain's file at the same path. */
export function checkShared(skillsDir: string, gbrainSkills: string, ignore: Set<string> = new Set()): SkillIdentity[] {
  if (!existsSync(skillsDir)) return [];
  const rels = readdirSync(skillsDir, { withFileTypes: true }).filter(e => e.isFile() && !ignore.has(e.name)).map(e => e.name);
  const conventions = join(skillsDir, 'conventions');
  if (existsSync(conventions)) rels.push(...files(conventions, ignore).map(f => join('conventions', f)));
  return rels.sort().map(rel => {
    const theirs = join(gbrainSkills, rel);
    if (!existsSync(theirs) || !statSync(theirs).isFile()) return { skill: rel, status: 'missing-upstream', problems: [`GBrain has no skills/${rel} at this release`] };
    const a = readFileSync(join(skillsDir, rel));
    const b = readFileSync(theirs);
    return a.equals(b) ? { skill: rel, status: 'identical', problems: [] } : { skill: rel, status: 'differs', problems: [`differs at byte ${firstDiff(a, b)} (ours ${a.length} bytes, GBrain ${b.length})`] };
  });
}

/** The check passes only when it compared at least one skill and every compared skill is identical; checking nothing proves nothing. */
export function identityVerdict(results: SkillIdentity[]): { ok: boolean; failing: SkillIdentity[]; reason: string | null } {
  const failing = results.filter(r => r.status !== 'identical');
  if (!results.length) return { ok: false, failing, reason: 'no GBrain-origin skills were found to check' };
  return { ok: failing.length === 0, failing, reason: failing.length ? `${failing.length} skill(s) differ from GBrain` : null };
}

export function treeDigest(dir: string): string {
  const h = createHash('sha256');
  for (const f of files(dir, new Set())) h.update(f).update('\0').update(readFileSync(join(dir, f))).update('\0');
  return h.digest('hex');
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'gbrain-root': { type: 'string' }, tag: { type: 'string' },
    skills: { type: 'string', default: join(import.meta.dir, '..', 'skills') },
    map: { type: 'string', default: join(import.meta.dir, 'gbrain-skills.json') },
    ignore: { type: 'string', multiple: true, default: [] },
    'ignore-dir': { type: 'string', multiple: true, default: [] },
  } });
  if (!values['gbrain-root'] || !values.tag) { console.error('usage: bun coverage/identity.ts --gbrain-root <dir> --tag <tag> [--skills <dir>] [--ignore-dir <dir>]...'); process.exit(2); }
  for (const d of values['ignore-dir']!) {
    if (!isValidIgnoreDir(d)) { console.error(`identity: invalid --ignore-dir value ${JSON.stringify(d)} (must be a single directory name)`); process.exit(2); }
  }
  const root = resolve(values['gbrain-root']);
  if (!existsSync(join(root, '.git'))) { console.error(`identity: ${root} is not a git checkout, so its tag can't be confirmed`); process.exit(2); }
  {
    const git = (a: string[]) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }).stdout.trim();
    const head = git(['rev-parse', 'HEAD']);
    const tagged = git(['rev-parse', `${values.tag}^{commit}`]);
    if (!tagged || head !== tagged) { console.error(`identity: ${root} is at ${head || 'unknown'}, not at ${values.tag} (${tagged || 'tag not found'})`); process.exit(2); }
  }
  const map = loadMap(values.map!);
  const { checked: move, maintainedInGskills } = partitionMoveNames(map);
  const ignoreDirs = new Set(values['ignore-dir']);
  const skills = checkIdentity(resolve(values.skills!), join(root, 'skills'), move, new Set(values.ignore), ignoreDirs);
  const shared = checkShared(resolve(values.skills!), join(root, 'skills'), new Set(values.ignore));
  const results = [...skills, ...shared];
  for (const r of results) {
    console.log(`${r.status === 'identical' ? 'ok' : 'FAIL'} ${r.skill}`);
    for (const p of r.problems) console.log(`  ${p}`);
  }
  if (maintainedInGskills.length) console.log(`maintained in gskills (not byte-checked against GBrain): ${maintainedInGskills.join(', ')}`);
  const absent = move.filter(n => !skills.some(r => r.skill === n)).sort();
  if (absent.length) console.log(`not checked (not in ${values.skills} yet): ${absent.join(', ')}`);
  const verdict = identityVerdict(results);
  console.log(`identity against GBrain ${values.tag}: ${skills.length} GBrain-origin skills and ${shared.length} shared files checked, ${verdict.failing.length} failing${verdict.ok ? '' : ` (FAIL: ${verdict.reason})`}`);
  process.exit(verdict.ok ? 0 : 1);
}
