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
import { parseComposes, type SkillCompose } from './composes-schema.js';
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
    for (const [f, size, m] of fp.files) {
      if (size === -2 && m === -2) {
        if (existsSync(f)) return true;
        continue;
      }
      const st = statSync(f);
      if (st.size !== size || st.mtimeMs !== m) return true;
    }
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

export function bundledContentHash(skills: readonly SkillRecord[]): string {
  const validSkills: SkillRecord[] = [];
  const normalized: (SkillCompose[] | null)[] = [];
  for (const s of skills) {
    const raw = s as SkillRecord & { composesProblems?: string[] };
    if (Array.isArray(raw.composesProblems) && raw.composesProblems.length > 0) continue;
    if (Object.hasOwn(s, 'composes') && s.composes !== undefined) {
      const parsed = parseComposes(s.composes);
      if (parsed.problems.length > 0) continue;
      validSkills.push(s);
      normalized.push(parsed.composes.length > 0 ? parsed.composes : null);
    } else {
      validSkills.push(s);
      normalized.push(null);
    }
  }
  const hasComposes = normalized.some(c => c !== null);
  const rows = validSkills.map((s, idx) => [s.name, createHash('sha256').update(JSON.stringify([
    s.id,s.description,s.whenToUse,s.triggers,s.body,s.refs,s.refTriggers,s.refDescription,s.refBody,s.deprecated,s.replacedBy,s.audience,s.jobs,s.routing,
    ...(hasComposes ? [normalized[idx], s.tok ?? null, s.tokTrunc ?? null, s.mutating ?? null, s.provider ?? null] : s.mutating === true || s.provider ? [s.mutating ?? null, s.provider ?? null] : []),
    ...(s.hardeningDocs?.length ? [{ hardeningDocs: s.hardeningDocs }] : []),
    ...(s.failureModes?.length ? [{ failureModes: s.failureModes }] : []),
    ...(s.antiTriggers?.length ? [{ antiTriggers: s.antiTriggers }] : []),
    ...(s.checkProfile ? [{ checkProfile: s.checkProfile }] : []),
  ])).digest('hex')]);
  rows.sort(([a,h],[b,j]) => a<b?-1:a>b?1:h<j?-1:h>j?1:0);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function sameHostBuilder(args: readonly string[] | undefined, prefix: readonly string[]): boolean {
  if (!args?.length) return true;
  if (prefix.length > 0 && prefix.every((part, i) => args[i] === part)) return true;
  return args[0] === 'gbrain';
}

/** Extract the 'skills index build ...' subcommand if this host runtime is authorized to run receipt.build.rebuild_argv. */
export function extractRebuildSubcommand(
  receipt: unknown,
  runtime: Pick<HostRuntimeData, 'rebuildCommandPrefix' | 'allowedRebuildPrefixes'>,
): string[] | null {
  if (!isRecord(receipt)) return null;
  const buildObj = receipt.build;
  if (!isRecord(buildObj)) return null;
  const argv = buildObj.rebuild_argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a): a is never => typeof a !== 'string')) return null;
  const prefix = runtime.rebuildCommandPrefix.length && runtime.rebuildCommandPrefix.every((part, i) => argv[i] === part)
    ? runtime.rebuildCommandPrefix
    : runtime.allowedRebuildPrefixes.includes(argv[0] as string) ? [argv[0] as string] : [];
  if (!prefix.length) return null;
  if (argv.slice(prefix.length, prefix.length + 3).join(' ') !== 'skills index build') return null;
  return (argv as string[]).slice(prefix.length);
}

/** True when this host runtime is allowed to spawn/stamp rebuilds for the given catalog receipt. */
export function canHostRebuild(
  receipt: unknown,
  runtime: Pick<HostRuntimeData, 'rebuildCommandPrefix' | 'allowedRebuildPrefixes'>,
): boolean {
  return extractRebuildSubcommand(receipt, runtime) !== null;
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
