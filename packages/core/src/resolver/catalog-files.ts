import { PICKER_PROMPT_VERSION } from './router.js';
import { tryAcquireLease, releaseLease } from './lock.js';
/**
 * The catalog files the turn path reads: a catalog's receipt, the list of
 * built catalogs and the sliced stat freshness check over a directory
 * catalog's fingerprint. It imports no source parser (no SKILL.md
 * frontmatter, no YAML), so the hook lane's worker loads only what a turn
 * needs; build.ts and sources.ts take these from here.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { readBounded, readHead, writeFileDurable } from './fsutil.js';
import { catalogFile, skillIndexRoot, validCatalogName } from './paths.js';
import type { HostRuntimeData } from '../host.js';
import type { BuildReceipt } from './build.js';
import type { DirFingerprint, SkillRecord } from './sources.js';

export const RECEIPT_CAP_BYTES = 32 * 1024 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function isValidReceiptShape(value: unknown): value is BuildReceipt {
  if (!isRecord(value)) return false;
  const { catalog, ranker, index, build } = value;
  if (!isRecord(catalog) || !isRecord(ranker) || !isRecord(index) || !isRecord(build)) return false;
  return isRecord(catalog.source)
    && typeof catalog.source.kind === 'string'
    && Array.isArray(catalog.skipped)
    && (build.generation === undefined || (typeof build.generation === 'number' && Number.isFinite(build.generation)));
}

export function readReceipt(home: string, name: string): BuildReceipt | null {
  try {
    const b = readBounded(catalogFile(home, name, 'receipt.json'), RECEIPT_CAP_BYTES);
    if (b === 'too_large') return null;
    const r = JSON.parse(b.toString('utf8'));
    return isValidReceiptShape(r) ? r : null;
  } catch { return null; }
}

export function listCatalogs(home: string): string[] {
  try {
    return readdirSync(skillIndexRoot(home)).filter(n => validCatalogName(n) && existsSync(join(skillIndexRoot(home), n, 'receipt.json'))).sort();
  } catch { return []; }
}

/** Entries a skills scan never reads: dot-entries (harness-owned state such as Codex's .system/ or Hermes's .usage.json, and .git) and node_modules. */
export const skippedEntry = (name: string) => name.startsWith('.') || name === 'node_modules';

const isRefDir = (dir: string) => /(?:^|[\\/])references(?:[\\/][^\\/]+)?$/.test(dir);

/** A hash of the directory entries that can change a catalog: subdirectories, symlinks (with their targets, so a retarget in place counts), SKILL.md, and *.md inside references/, never a skipped entry. */
export function listingKey(dir: string, entries: readonly Dirent[]): string {
  const target = (name: string) => { try { return readlinkSync(join(dir, name)); } catch { return ''; } };
  const inRefs = isRefDir(dir);
  const names = entries.filter(e => !skippedEntry(e.name) && (e.isDirectory() || e.isSymbolicLink() || e.name === 'SKILL.md' || (inRefs && e.name.toLowerCase().endsWith('.md')))).map(e => e.isSymbolicLink() ? `${e.name}\u0001${target(e.name)}` : e.name).sort();
  return createHash('sha256').update(names.join('\0')).digest('hex').slice(0, 16);
}

/**
 * Recheck a directory fingerprint by stat only (the turn-path freshness
 * tier). A directory whose mtime moved is re-listed, and counts as changed
 * only when its listing key did (a fingerprint from before the key existed
 * counts any mtime move).
 */
export function fingerprintChanged(fp: DirFingerprint, routing?: [string, number, number]): boolean {
  try {
    for (const [d, m, key] of fp.dirs) if (statSync(d).mtimeMs !== m && (key === undefined || listingKey(d, readdirSync(d, { withFileTypes: true })) !== key)) return true;
    for (const [f, size, m] of fp.files) { const st = statSync(f); if (st.size !== size || st.mtimeMs !== m) return true; }
    if (routing) { const st = statSync(routing[0]); if (st.size !== routing[1] || st.mtimeMs !== routing[2]) return true; }
    return false;
  } catch {
    return true;
  }
}

export function dirFingerprintSlice(home: string, name: string, cursor: number, limit: number): { changed: boolean; next: number } {
  try {
    const f = JSON.parse(readFileSync(catalogFile(home, name, 'fingerprint.json'), 'utf8')) as { fingerprint: DirFingerprint; routing: [string, number, number] | null };
    const { dirs, files } = f.fingerprint;
    const total = dirs.length + files.length;
    const from = cursor > 0 && cursor < total ? cursor : 0;
    const to = Math.min(total, from + limit);
    const part: DirFingerprint = { dirs: dirs.slice(Math.min(from, dirs.length), Math.min(to, dirs.length)), files: files.slice(Math.max(0, from - dirs.length), Math.max(0, to - dirs.length)) };
    return { changed: fingerprintChanged(part, f.routing ?? undefined), next: to >= total ? 0 : to };
  } catch { return { changed: true, next: 0 }; }
}

function cleanHashText(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
}

function canonicalizeComposesForHash(raw: unknown): unknown {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: { skill: string; mode: string; sections?: string[]; role?: string }[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const skill = item.trim();
      if (skill) out.push({ skill, mode: 'required' });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      const skill = typeof o.skill === 'string' ? o.skill.trim() : '';
      if (!skill) continue;
      const mode = o.mode === 'optional' ? 'optional' : 'required';
      const entry: { skill: string; mode: string; sections?: string[]; role?: string } = { skill, mode };
      if (Array.isArray(o.sections) && o.sections.length > 0) {
        const seen = new Set<string>();
        const secs: string[] = [];
        for (const x of o.sections) {
          if (typeof x !== 'string') continue;
          const cleaned = cleanHashText(x);
          if (cleaned && !seen.has(cleaned)) {
            seen.add(cleaned);
            secs.push(cleaned);
          }
        }
        if (secs.length > 0) entry.sections = secs;
      }
      if (typeof o.role === 'string') {
        const role = cleanHashText(o.role);
        if (role) entry.role = role;
      }
      out.push(entry);
    }
  }
  return out.length > 0 ? out : null;
}

export function bundledContentHash(skills: readonly SkillRecord[]): string {
  const normalized = skills.map(s => canonicalizeComposesForHash(s.composes));
  const hasComposes = normalized.some(c => c !== null);
  const rows = skills.map((s, idx) => [s.name, createHash('sha256').update(JSON.stringify([
    s.id,s.description,s.whenToUse,s.triggers,s.body,s.refs,s.refTriggers,s.refDescription,s.refBody,s.deprecated,s.replacedBy,s.audience,s.jobs,s.routing,
    ...(hasComposes ? [normalized[idx], s.tok ?? null, s.tokTrunc ?? null, s.mutating ?? null, s.provider ?? null] : []),
  ])).digest('hex')]);
  rows.sort(([a,h],[b,j]) => a<b?-1:a>b?1:h<j?-1:h>j?1:0);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function sameHostBuilder(args: readonly string[] | undefined, prefix: readonly string[]): boolean {
  if (!args?.length) return true;
  if (prefix.length > 0 && prefix.every((part, i) => args[i] === part)) return true;
  return args[0] === 'gbrain';
}

export function hostVersionStale(
  receipt: BuildReceipt,
  runtime: Pick<HostRuntimeData, 'hostId' | 'hostVersion' | 'rebuildCommandPrefix'>,
): boolean {
  if (receipt?.catalog?.source?.kind === 'bundled') return false;
  if (runtime.hostId !== 'gbrain') return false;
  if (!sameHostBuilder(receipt?.build?.args, runtime.rebuildCommandPrefix)) return false;
  return receipt?.gbrain_version !== runtime.hostVersion;
}

export function bundledStaleness(home:string, name:string, receipt:BuildReceipt, version:string, current?:string):string|null {
  if(receipt?.catalog?.source?.kind!=='bundled') return null;
  if(receipt.bundled_content_hash) return current && receipt.bundled_content_hash!==current ? 'bundled_content_changed' : null;
  if(receipt.gbrain_version!==version) return 'gbrain_version_changed';
  if(!current) return null;
  try {
  const lock=tryAcquireLease(catalogFile(home,name,'lock'),{purpose:'receipt-backfill',leaseMs:2000});
  if('token' in lock) try {
    const disk=readReceipt(home,name);
    if(disk && disk.build?.generation!==undefined && disk.build.generation===receipt.build?.generation && disk.catalog?.catalog_hash!==undefined && disk.catalog.catalog_hash===receipt.catalog?.catalog_hash && !disk.bundled_content_hash) {
      disk.bundled_content_hash=current;
      writeFileDurable(catalogFile(home,name,'receipt.json'),JSON.stringify(disk,null,2)+'\n');
      receipt.bundled_content_hash=current;
    }
  } finally {releaseLease(lock);}
  } catch(e) {if(!['EACCES','EROFS','EPERM','ENOENT'].includes((e as NodeJS.ErrnoException).code??''))throw e;}
  return null;
}

export function pickerVersionMatches(home:string,name:string,r:BuildReceipt):boolean {
  if(r.picker_prompt_version!==undefined) return r.picker_prompt_version===PICKER_PROMPT_VERSION;
  try {
    const {bytes} = readHead(catalogFile(home,name,'picker.json'),256);
    const version = /^\s*\{\s*"v":1,"catalog_hash":"[a-f0-9]{64}","prompt_version":(\d+),/.exec(bytes.toString('utf8'));
    if(version)return Number(version[1])===PICKER_PROMPT_VERSION;
    const b=readBounded(catalogFile(home,name,'picker.json'),RECEIPT_CAP_BYTES);
    return b!=='too_large' && JSON.parse(b.toString('utf8')).prompt_version===PICKER_PROMPT_VERSION;
  }
  catch {return false;}
}
