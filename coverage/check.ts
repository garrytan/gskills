#!/usr/bin/env bun
/**
 * GBrain coverage test: every skill name in a GBrain release's
 * skills/manifest.json should appear in coverage/gbrain-skills.json as "keep"
 * (stays in GBrain) or "move" (gskills carries it). Usage:
 *   bun coverage/check.ts --gbrain-root <GBrain checkout or package dir> [--map coverage/gbrain-skills.json]
 *
 * A name the map lacks is a warning: GBrain still ships that skill itself, and
 * an entry can be added later. It exits 1 on a malformed entry, or when gskills
 * carries an unlisted skill, because coverage/identity.ts compares only listed
 * ones and would skip it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export type Disposition = 'keep' | 'move';
export interface CoverageEntry { disposition: Disposition; reason: string; maintained_in?: 'gskills' }
export interface CoverageMap { schema_version: 1; skills: Record<string, CoverageEntry> }
export interface CoverageResult { ok: boolean; manifestNames: number; unmapped: string[]; notInManifest: string[]; unchecked: string[]; invalid: string[]; counts: Record<Disposition, number> }

export function loadMap(file: string): CoverageMap {
  const map = JSON.parse(readFileSync(file, 'utf8')) as CoverageMap;
  if (map.schema_version !== 1 || !map.skills || typeof map.skills !== 'object') throw new Error(`${file}: expected {schema_version: 1, skills: {...}}`);
  return map;
}

export function manifestNames(manifestFile: string): string[] {
  const m = JSON.parse(readFileSync(manifestFile, 'utf8')) as { skills?: Array<{ name?: unknown }> };
  if (!Array.isArray(m.skills)) throw new Error(`${manifestFile}: no skills list`);
  return m.skills.map((s, i) => {
    if (typeof s.name !== 'string' || !s.name) throw new Error(`${manifestFile}: skills[${i}] has no name`);
    return s.name;
  });
}

export function checkCoverage(names: string[], map: CoverageMap, skillsDir = join(import.meta.dir, '..', 'skills')): CoverageResult {
  const unmapped = [...new Set(names)].filter(n => !Object.hasOwn(map.skills, n)).sort();
  const unchecked = unmapped.filter(n => existsSync(join(skillsDir, n)));
  const notInManifest = Object.keys(map.skills).filter(n => !names.includes(n)).sort();
  const invalid = Object.entries(map.skills).filter(([, v]) => !v || (v.disposition !== 'keep' && v.disposition !== 'move') || typeof v.reason !== 'string' || !v.reason.trim() || (v.maintained_in !== undefined && (v.maintained_in !== 'gskills' || v.disposition !== 'move'))).map(([k]) => k).sort();
  const counts = { keep: 0, move: 0 } as Record<Disposition, number>;
  for (const v of Object.values(map.skills)) if (v && (v.disposition === 'keep' || v.disposition === 'move')) counts[v.disposition]++;
  return { ok: unmapped.length === 0 && invalid.length === 0, manifestNames: names.length, unmapped, notInManifest, unchecked, invalid, counts };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { 'gbrain-root': { type: 'string' }, map: { type: 'string', default: join(import.meta.dir, 'gbrain-skills.json') } } });
  if (!values['gbrain-root']) { console.error('usage: bun coverage/check.ts --gbrain-root <dir> [--map <file>]'); process.exit(2); }
  const root = resolve(values['gbrain-root']);
  const r = checkCoverage(manifestNames(join(root, 'skills', 'manifest.json')), loadMap(values.map!));
  let version = '';
  try { version = readFileSync(join(root, 'VERSION'), 'utf8').trim(); } catch { /* no VERSION file */ }
  console.log(`GBrain ${version || '(no VERSION file)'}: ${r.manifestNames} skills in the manifest; map has ${r.counts.keep} keep and ${r.counts.move} move.`);
  for (const n of r.unchecked) console.log(`UNCHECKED ${n}: gskills carries it without a map entry, so it is never compared with GBrain's copy; add it to coverage/gbrain-skills.json`);
  for (const n of r.unmapped) console.log(`::warning title=GBrain skill not mapped::${n}: add it to coverage/gbrain-skills.json as keep or move`);
  for (const n of r.invalid) console.log(`INVALID ${n}: needs disposition keep or move and a reason`);
  for (const n of r.notInManifest) console.log(`note: ${n} is mapped but not in this release's manifest`);
  const blocked = r.invalid.length + r.unchecked.length > 0;
  console.log(r.ok ? 'coverage: ok' : blocked ? 'coverage: FAIL' : `coverage: ${r.unmapped.length} not mapped yet, reported, does not block`);
  process.exit(blocked ? 1 : 0);
}
