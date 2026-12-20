/**
 * `gbrain skills index build|status|remove`: the only writer of a catalog's
 * index. A build reads the source, picks the ranker variant, encodes the
 * index and publishes it under the catalog's build lease: index.bin first,
 * receipt.json last, each a durable rename. A remove renames the catalog
 * directory away and deletes it, so a remove during a build wins (the
 * build's publication then fails with skill_index_removed).
 *
 * Variant choice: T (triggers and routing rows weigh most) when at least a
 * quarter of the skills carry triggers or routing rows, else D. A rebuild
 * keeps T until the share falls below a fifth, so adding or removing one
 * triggered skill near the line does not reorder a live session.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { BundledSkillsTrust, HostAdapters, HostRuntimeData } from '../host.js';
import {
  APPLICABILITY_SIDECAR_FILE,
  isValidApplicabilityReceipt,
  openAndVerifyApplicabilitySidecar,
  serializeApplicabilitySidecar,
  type ApplicabilityReceipt,
  type SkillApplicabilityEntry,
} from './applicability.js';
import { formatCliPrefix, ResolverError } from './errors.js';
import { ensureDir, readBounded, writeFileDurable } from './fsutil.js';
import { CALIBRATION_SPLIT_SHA256, encodeIndex, HINT_CHARS, RANKER_ID, RANKER_VERSION, SUPPORTED_READ_RANKER_VERSIONS, VARIANT_PARAMS, type Variant } from './index-format.js';
import { bundledContentHash, bundledStaleness, canHostRebuild, hostVersionStale, pickerVersionMatches, listCatalogs, readReceipt } from './catalog-files.js';
import { acquireLease, holdsLease, releaseLease, tryAcquireLease } from './lock.js';
import { catalogDir, skillIndexRoot, assertCatalogName } from './paths.js';
import { gcSessions, loadSession, sessionKey } from './session.js';
import { applyRouting, JSON_INPUT_CAP_BYTES, mergeSkillFolders, normalizeBundledSource, readClaudePluginSources, readDirSources, readJsonSource, type SkillRecord, type SkippedSkill, type SourceRead } from './sources.js';
import { TOKENIZER_ID } from './tokenize.js';
import { BLOCK_TOKEN_CAP, BLOCK_TOKENIZER, HARNESSES } from './block.js';
import { readResolverSettings } from './config.js';
import { PICKER_DESCRIPTION_CHARS, PICKER_PROMPT_VERSION } from './router.js';
import { embedCatalog, turnEmbedder, VECTOR_RETRY_CODES, vectorsIneligible, type VectorsReceipt, type VectorsSkip } from './vectors.js';

export const RECEIPT_SCHEMA_VERSION = 1;
export const T_SHARE_ON = 0.25;
export const T_SHARE_KEEP = 0.2;
const BUILD_LEASE_MS = 120_000;

export interface BuildInput {
  catalog: string;
  dirs?: string[];
  bundled?: boolean;
  /** A file path, or the JSON text itself when read from stdin (fromJsonStdin). */
  fromJson?: string;
  fromJsonStdin?: boolean;
  /** A Claude Code config directory (~/.claude): the skills of its enabled user-scope plugins. */
  claudePlugins?: string;
  routing?: string;
  harness?: string;
  /** project: a cloned repository's skills; its hints are never shown. */
  scope?: 'user' | 'project';
}

export interface BuildReceipt {
  bundled_content_hash?: string;
  picker_prompt_version?: number;
  schema_version: 1;
  gbrain_version: string;
  gbrain_commit: string | null;
  catalog: {
    name: string;
    catalog_hash: string;
    source: { kind: 'dir' | 'bundled' | 'json' | 'claude_plugins'; dirs?: string[]; stdin?: boolean; file?: string; snapshot?: 'source.json'; bundled_skills?: number; claude_dir?: string };
    fingerprint_sha256: string | null;
    skill_count: number;
    skipped: SkippedSkill[];
    scope: 'user' | 'project';
    hints: 'shown' | 'names_only';
    harness: string | null;
    routing: { file: string; rows: number; unmatched: number; stat: [string, number, number] } | null;
    /** 1 when the index records each skill's `audience: owner` (a catalog built before that is treated as stale for a turn outside the owner's sessions). */
    audiences?: 1;
    /** 1 when the index records verified lesson provenance metadata (`SkillMeta.les`) for fail-closed boundary enforcement. */
    lesson_policy?: 1;
    /** How many skills declare `gbrain_jobs`; absent when none does (or the catalog was built before jobs were recorded). */
    declared_jobs?: number;
    /** 1 when the catalog contains composable skills and records `cmp`/`tok` metadata; absent on non-composable catalogs. */
    composes?: 1;
    /** Hash-bound offline applicability & negative-scope sidecar (absent on legacy/linked catalogs). */
    applicability?: ApplicabilityReceipt;
  };
  ranker: { id: string; version: number; variant: Variant; params: (typeof VARIANT_PARAMS)[Variant]; calibration_split_sha256: string; tokenizer: string; k: number; hint_chars: number; trigger_share: number };
  index: { file: 'index.bin'; index_hash: string; size: number; n_terms: number; n_postings: number; truncated_skills: number };
  block: { token_cap: number; tokenizer: string };
  /** The skill vectors beside the index (vectors.bin), or why the catalog has none. */
  vectors: VectorsReceipt | VectorsSkip;
  build: { args: string[]; rebuild_argv: string[] | null; ms: number; built_at: string; generation: number };
}

const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
/** A skill's description as the model picker reads it (picker.json): whitespace collapsed, at most PICKER_DESCRIPTION_CHARS. */
const pickerDescription = (d: string) => d.split(/\s+/).filter(Boolean).join(' ').slice(0, PICKER_DESCRIPTION_CHARS);
const bodyHash = (s: SkillRecord) => sha(s.body);

/** sha256 over every effective input that affects ranking, eligibility or loading. */
export function catalogHash(skills: readonly SkillRecord[], skipped: readonly SkippedSkill[], routingRows: number, scope: string): string {
  const hasComposes = skills.some(s => Boolean(s.composes?.length));
  const rows = skills.map(s => [s.id, s.name, s.description, s.whenToUse ?? '', s.triggers, s.routing, bodyHash(s), s.path ?? '', s.namespace ?? '',
    ...(s.refs?.length ? [{ refDocs: s.refs.map(r => [r.triggers, r.description, r.body ? sha(r.body) : '']) }] : s.refTriggers || s.refDescription || s.refBody ? [{ refs: [s.refTriggers ?? [], s.refDescription ?? '', s.refBody ? sha(s.refBody) : ''] }] : []),
    ...(s.deprecated ? [{ deprecated: s.replacedBy ?? true }] : []), ...(s.audience ? [{ audience: s.audience }] : []), ...(s.jobs ? [{ jobs: s.jobs }] : []),
    ...(s.composes?.length ? [{ composes: s.composes }] : []),
    ...(hasComposes && s.tok !== undefined ? [{ tok: s.tok, ...(s.tokTrunc ? { tokTrunc: true } : {}) }] : []),
    ...((hasComposes && s.mutating !== undefined) || s.mutating === true ? [{ mutating: s.mutating }] : []),
    ...(s.hardeningDocs?.length ? [{ hardeningDocs: s.hardeningDocs }] : []),
    ...(s.provider ? [{ provider: s.provider }] : []),
    ...(s.lesson ? [{ lesson: s.lesson }] : []),
    ...(s.failureModes?.length ? [{ failureModes: s.failureModes }] : []),
    ...(s.antiTriggers?.length ? [{ antiTriggers: s.antiTriggers }] : []),
    ...(s.checkProfile ? [{ checkProfile: s.checkProfile }] : [])]);
  const skips = skipped.map(k => (k.detail !== undefined ? [k.reason, k.id ?? '', k.path ?? '', k.kept ?? '', k.detail] : [k.reason, k.id ?? '', k.path ?? '', k.kept ?? ''])).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return sha(JSON.stringify({ v: 1, skills: rows, skipped: skips, routing_rows: routingRows, scope }));
}


export function chooseVariant(skills: readonly SkillRecord[], previous: Variant | undefined): { variant: Variant; share: number } {
  const share = skills.length ? skills.filter(s => s.triggers.length || s.routing.length).length / skills.length : 0;
  return { variant: share >= T_SHARE_ON || (previous === 'T' && share >= T_SHARE_KEEP) ? 'T' : 'D', share: Math.round(share * 1e4) / 1e4 };
}

/** The --routing table a receipt's rebuild argv names, so a rebuild keeps it (gbrain#9332). */
export function routingFromArgv(argv: readonly string[] | null | undefined): { routing?: string } {
  const at = argv?.indexOf('--routing') ?? -1;
  const routing = at >= 0 ? argv![at + 1] : undefined;
  return routing ? { routing } : {};
}

/** The argv that rebuilds a catalog from what the receipt recorded (null for a stdin source: the adapter owns it). */
export function buildArgs(input: BuildInput, prefix: readonly string[]): { args: string[]; fix: string[] | null } {
  const args = [...prefix, 'skills', 'index', 'build', '--catalog', input.catalog];
  for (const d of input.dirs ?? []) args.push('--dir', resolve(d));
  if (input.bundled) args.push('--bundled');
  if (input.fromJson !== undefined) args.push('--from-json', input.fromJsonStdin ? '-' : resolve(input.fromJson));
  if (input.claudePlugins !== undefined) args.push('--claude-plugins', resolve(input.claudePlugins));
  if (input.routing) args.push('--routing', resolve(input.routing));
  if (input.harness) args.push('--harness', input.harness);
  if (input.scope === 'project') args.push('--scope', 'project');
  return { args, fix: input.fromJsonStdin ? null : args };
}

function validateBuild(input: BuildInput, prefix?: readonly string[]): void {
  assertCatalogName(input.catalog);
  const json = input.fromJson !== undefined;
  const kinds = [input.dirs?.length && !json ? 1 : 0, input.bundled ? 1 : 0, json ? 1 : 0, input.claudePlugins !== undefined ? 1 : 0].reduce((a, b) => a + b, 0);
  if (kinds !== 1) throw new ResolverError('skill_resolve_invalid_input', 'Pass exactly one source: --dir <d> (repeatable), --bundled, --from-json <file|-> (optionally with --dir folders to take bodies from) or --claude-plugins <dir>.', { suggestion: `Example: ${formatCliPrefix(prefix)}skills index build --catalog claude-user --dir ~/.claude/skills` });
  if (input.harness !== undefined && !(HARNESSES as readonly string[]).includes(input.harness)) {
    throw new ResolverError('skill_resolve_invalid_input', `Unknown harness "${input.harness}".`, { suggestion: `Use one of: ${HARNESSES.join(', ')}.` });
  }
  if (input.scope !== undefined && input.scope !== 'user' && input.scope !== 'project') throw new ResolverError('skill_resolve_invalid_input', 'The scope is user or project.', { suggestion: 'Pass --scope user (the default) or --scope project.' });
}

async function readSource(input: BuildInput, adapters?: HostAdapters): Promise<SourceRead> {
  if (input.claudePlugins !== undefined) return readClaudePluginSources(input.claudePlugins);
  if (input.fromJson === undefined && input.dirs?.length) return readDirSources(input.dirs, [], input.harness);
  if (input.bundled) {
    if (!adapters?.bundledSource) throw new ResolverError('skill_source_invalid', 'No bundled source is registered.', { suggestion: 'Register a bundled source or pass a catalog directory.' });
    return normalizeBundledSource(await adapters.bundledSource());
  }
  const text = input.fromJsonStdin ? input.fromJson! : (() => {
    const b = readBounded(input.fromJson!, JSON_INPUT_CAP_BYTES);
    if (b === 'too_large') throw new ResolverError('skill_source_invalid', 'The JSON catalog is over 64 MB.', { suggestion: 'Pass at most 10,000 skills in at most 64 MB; bodies past 4 KB are trimmed.' });
    return b.toString('utf8');
  })();
  const json = readJsonSource(text);
  return input.dirs?.length ? mergeSkillFolders(json, readDirSources(input.dirs)) : json;
}

interface Prepared { bundledHash?:string; records: SkillRecord[]; skipped: SkippedSkill[]; source: SourceRead; routing: BuildReceipt['catalog']['routing']; catalog_hash: string; applicabilityMap: Map<string, SkillApplicabilityEntry> }

/**
 * Layer 2 bundled-only trust boundary for `check_profile`:
 * Hard-strips `check_profile` on EVERY project, json, followed, third-party plugin,
 * user-dropped, and unverified --dir skill. Admits `mandatory_check` ONLY when verified
 * against bundled source, host-verified `bundled:gsk`, or an explicit installed-package
 * root (+ optional SHA-256) allowlist — NEVER `local:<catalog>` fallback.
 */
function isVerifiedBundledCheckProfile(
  s: SkillRecord,
  sourceKind: SourceRead['kind'],
  scope: 'user' | 'project',
  trust?: BundledSkillsTrust,
): boolean {
  if (scope === 'project' || sourceKind === 'json') return false;
  if (s.provider?.startsWith('followed:') || s.provider?.startsWith('plugin:')) return false;
  if (s.path) {
    const norm = s.path.replace(/\\/g, '/');
    if (/(?:^|\/)((?:hermes-)?followed\/skills\/|follow\/claude-marketplace\/)/.test(norm)) return false;
  }
  if (sourceKind === 'bundled' || s.provider === 'bundled:gsk') return true;
  if (sourceKind !== 'dir' || !s.path || !trust?.roots?.length) return false;
  let realPath: string;
  try { realPath = realpathSync(s.path); } catch { return false; }
  let inRoot = false;
  for (const r of trust.roots) {
    try {
      const rr = realpathSync(r);
      if (realPath === rr || realPath.startsWith(rr + sep)) { inRoot = true; break; }
    } catch { /* ignore unreadable root */ }
  }
  if (!inRoot) return false;
  if (trust.skillSha256) {
    const bare = s.id.includes(':') ? s.id.slice(s.id.indexOf(':') + 1) : s.id;
    const want = trust.skillSha256[s.name] ?? trust.skillSha256[bare] ?? trust.skillSha256[s.id];
    if (!want || !s.skillSha256 || want.toLowerCase() !== s.skillSha256.toLowerCase()) return false;
  }
  return true;
}

function sanitizeAndCollectApplicability(
  records: readonly SkillRecord[],
  sourceKind: SourceRead['kind'],
  scope: 'user' | 'project',
  trust?: BundledSkillsTrust,
): { sanitized: SkillRecord[]; applicabilityMap: Map<string, SkillApplicabilityEntry> } {
  const applicabilityMap = new Map<string, SkillApplicabilityEntry>();
  const sanitized = records.map((s) => {
    const trustedCheck = Boolean(s.checkProfile && isVerifiedBundledCheckProfile(s, sourceKind, scope, trust));
    const entry: SkillApplicabilityEntry = {};
    if (s.failureModes?.length) entry.failure_modes = s.failureModes;
    if (s.antiTriggers?.length) entry.anti_triggers = s.antiTriggers;
    if (s.guardrails?.length) entry.guardrails = s.guardrails;
    if (trustedCheck && s.checkProfile) {
      entry.check_profile = s.checkProfile;
      entry.trusted_bundled = true;
      if (s.skillSha256) entry.skill_sha256 = s.skillSha256;
    }
    if (entry.failure_modes || entry.anti_triggers || entry.guardrails || entry.check_profile) {
      applicabilityMap.set(s.id, entry);
    }
    if (s.checkProfile && !trustedCheck) {
      const copy = { ...s };
      delete copy.checkProfile;
      return copy;
    }
    return s;
  });
  return { sanitized, applicabilityMap };
}

/**
 * File mtimes come from a coarse clock (one kernel tick, 4 ms on most Linux
 * hosts), so an edit in the tick a build stats an entry keeps that entry's
 * mtime and the stat tier never sees it. A build whose newest stat is under
 * this old waits it out and reads the source again, so every published stat
 * predates the tick any later edit lands in.
 */
export const RACY_MTIME_MS = 25;
const RACY_REREADS = 2;

function newestStat(source: SourceRead, routing: [string, number, number] | undefined, nowMs: number): number {
  let newest = routing && routing[2] <= nowMs ? routing[2] : -Infinity;
  for (const [, m] of source.fingerprint?.dirs ?? []) if (m > newest && m <= nowMs) newest = m;
  for (const [, , m] of source.fingerprint?.files ?? []) if (m > newest && m <= nowMs) newest = m;
  return newest;
}

async function prepare(input: BuildInput, adapters?: HostAdapters, trust?: BundledSkillsTrust): Promise<Prepared> {
  let source = await readSource(input, adapters);
  const bundledHash = source.kind === 'bundled' ? bundledContentHash(source.skills) : undefined;
  let routingInfo = input.routing ? applyRouting(source.skills, input.routing) : null;
  for (let reread = 0; source.fingerprint && reread < RACY_REREADS; reread++) {
    const nowMs = Date.now();
    const wait = newestStat(source, routingInfo?.stat, nowMs) + RACY_MTIME_MS - nowMs;
    if (wait <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(wait, RACY_MTIME_MS)));
    source = await readSource(input, adapters);
    routingInfo = input.routing ? applyRouting(source.skills, input.routing) : null;
  }
  const scope = input.scope ?? 'user';
  const sorted = [...source.skills].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const { sanitized: records, applicabilityMap } = sanitizeAndCollectApplicability(sorted, source.kind, scope, trust);
  return {
    bundledHash, records, skipped: source.skipped, source, applicabilityMap,
    routing: routingInfo ? { file: routingInfo.stat[0], rows: routingInfo.rows, unmatched: routingInfo.unmatched, stat: routingInfo.stat } : null,
    catalog_hash: catalogHash(records, source.skipped, routingInfo?.rows ?? 0, scope),
  };
}

const removedError = () => new ResolverError('skill_index_removed', 'The catalog was removed while this build ran, so nothing was published.', { suggestion: 'Run the build again if the catalog should exist.' });

export async function buildSkillIndex(input: BuildInput, opts: { runtime: HostRuntimeData; adapters?: HostAdapters; now?: () => number; env?: NodeJS.ProcessEnv }): Promise<BuildReceipt> {
  const started = performance.now();
  validateBuild(input, opts.runtime.rebuildCommandPrefix);
  const home = opts.runtime.paths.stateRoot;
  const dir = catalogDir(home, input.catalog);
  ensureDir(dir);
  const dirId = (): string | null => { try { const s = statSync(dir, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } };
  let pin: number | null = null;
  try { pin = openSync(dir, 'r'); } catch { /* a platform that cannot open a directory compares the path's identity alone */ }
  const unpin = () => { if (pin !== null) { try { closeSync(pin); } catch { /* closed */ } pin = null; } };
  const born = dirId();
  const previous = readReceipt(home, input.catalog);
  const scope = input.scope ?? 'user';
  const env = opts.env ?? process.env;
  const ineligible = vectorsIneligible(input.harness, scope);
  let early: Prepared | null = null;
  let earlyVectors: Awaited<ReturnType<typeof embedCatalog>> | null = null;
  let lease: Awaited<ReturnType<typeof acquireLease>>;
  try {
    early = ineligible === null && !('skip' in turnEmbedder(opts.runtime.paths.configFile, env)) ? await prepare(input, opts.adapters, opts.runtime.bundledSkillsTrust).catch(() => null) : null;
    earlyVectors = early ? await embedCatalog(early.records, early.catalog_hash, ineligible, opts.runtime.paths.configFile, env) : null;
    lease = await acquireLease(join(dir, 'lock'), { purpose: 'build', leaseMs: BUILD_LEASE_MS, generation: (previous?.build.generation ?? 0) + 1, retries: 3, waitMs: 250, now: opts.now });
  } catch (e) {
    unpin();
    throw (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? removedError() : e;
  }
  if (dirId() !== born) { releaseLease(lease); unpin(); throw removedError(); }
  const { args, fix } = buildArgs(input, opts.runtime.rebuildCommandPrefix);
  try {
    const p = await prepare(input, opts.adapters, opts.runtime.bundledSkillsTrust);
    const { variant, share } = chooseVariant(p.records, previous?.ranker.variant);
    const { bytes, truncatedSkills } = encodeIndex(p.records, variant);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(44, 44 + new DataView(bytes.buffer).getUint32(8, true))));
    const vectors = earlyVectors && early!.catalog_hash === p.catalog_hash ? earlyVectors : await embedCatalog(p.records, p.catalog_hash, ineligible, opts.runtime.paths.configFile, env);
    const appSidecar = serializeApplicabilitySidecar(p.catalog_hash, p.applicabilityMap);
    const receipt: BuildReceipt = {
      ...(p.bundledHash ? {bundled_content_hash:p.bundledHash, picker_prompt_version:PICKER_PROMPT_VERSION}:{}),
      schema_version: RECEIPT_SCHEMA_VERSION, gbrain_version: opts.runtime.hostVersion, gbrain_commit: opts.runtime.hostCommit ?? null,
      catalog: {
        name: input.catalog, catalog_hash: p.catalog_hash,
        source: p.source.kind === 'dir' ? { kind: 'dir', dirs: input.dirs!.map(d => resolve(d)) }
          : p.source.kind === 'bundled' ? { kind: 'bundled', bundled_skills: p.records.length }
          : p.source.kind === 'claude_plugins' ? { kind: 'claude_plugins', claude_dir: resolve(input.claudePlugins!) }
          : { kind: 'json', snapshot: 'source.json', ...(input.fromJsonStdin ? { stdin: true } : { file: resolve(input.fromJson!) }), ...(input.dirs?.length ? { dirs: input.dirs.map(d => resolve(d)) } : {}) },
        fingerprint_sha256: p.source.fingerprint ? sha(JSON.stringify(p.source.fingerprint)) : null,
        skill_count: p.records.length, skipped: p.skipped, scope, hints: scope === 'project' ? 'names_only' : 'shown', harness: input.harness ?? null, routing: p.routing, audiences: 1, lesson_policy: 1,
        ...(p.records.some(s => s.jobs) ? { declared_jobs: p.records.filter(s => s.jobs).length } : {}),
        ...(p.records.some(s => Boolean(s.composes?.length)) ? { composes: 1 as const } : {}),
        applicability: appSidecar.receipt,
      },
      ranker: { id: RANKER_ID, version: RANKER_VERSION, variant, params: VARIANT_PARAMS[variant], calibration_split_sha256: CALIBRATION_SPLIT_SHA256, tokenizer: TOKENIZER_ID, k: 5, hint_chars: HINT_CHARS, trigger_share: share },
      index: { file: 'index.bin', index_hash: sha(bytes), size: bytes.length, n_terms: header.n_terms, n_postings: header.n_postings, truncated_skills: truncatedSkills },
      block: { token_cap: BLOCK_TOKEN_CAP, tokenizer: BLOCK_TOKENIZER },
      vectors: 'bytes' in vectors ? vectors.receipt : VECTOR_RETRY_CODES.includes(vectors.skipped) ? { ...vectors, attempts: (previous?.vectors && 'skipped' in previous.vectors && VECTOR_RETRY_CODES.includes(previous.vectors.skipped) ? previous.vectors.attempts ?? 1 : 0) + 1 } : vectors,
      build: { args, rebuild_argv: fix, ms: 0, built_at: new Date((opts.now ?? Date.now)()).toISOString(), generation: lease.record.generation },
    };
    if (!holdsLease(lease) || dirId() !== born) throw removedError();
    try {
      if (p.source.kind === 'json') writeFileDurable(join(dir, 'source.json'), p.source.snapshot!);
      if (p.source.fingerprint) writeFileDurable(join(dir, 'fingerprint.json'), JSON.stringify({ fingerprint: p.source.fingerprint, routing: p.routing?.stat ?? null }));
      writeFileDurable(join(dir, 'index.bin'), bytes);
      if ('bytes' in vectors) writeFileDurable(join(dir, 'vectors.bin'), vectors.bytes); else rmSync(join(dir, 'vectors.bin'), { force: true });
      writeFileDurable(join(dir, 'picker.json'), `${JSON.stringify({ v: 1, catalog_hash: p.catalog_hash, prompt_version: PICKER_PROMPT_VERSION, skills: p.records.map(s => [s.id, pickerDescription(s.description)]) })}\n`);
      writeFileDurable(join(dir, APPLICABILITY_SIDECAR_FILE), appSidecar.bytes);
      receipt.build.ms = Math.round(performance.now() - started);
      writeFileDurable(join(dir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw removedError();
      throw e;
    }
    for (const f of ['stale.stamp', 'stat-check', 'build.log']) { try { rmSync(join(dir, f), { force: true }); } catch { /* none */ } }
    gcSessions(home, (opts.now ?? Date.now)());
    return receipt;
  } catch (e) {
    try {
      if (dirId() === born) writeFileDurable(join(dir, 'build.log'), `${JSON.stringify({ at: new Date().toISOString(), code: e instanceof ResolverError ? e.code : 'skill_resolver_internal', message: e instanceof ResolverError ? e.message : (e as Error).name })}\n`);
    } catch { /* best effort */ }
    throw e;
  } finally {
    releaseLease(lease);
    unpin();
  }
}


export async function removeSkillIndex(name: string, opts: { runtime: HostRuntimeData }): Promise<{ catalog: string; removed: boolean }> {
  const home = opts.runtime.paths.stateRoot;
  const dir = catalogDir(home, name);
  if (!existsSync(dir)) return { catalog: name, removed: false };
  const trash = join(skillIndexRoot(home), `.removed-${name}-${randomBytes(6).toString('hex')}`);
  renameSync(dir, trash);
  rmSync(trash, { recursive: true, force: true });
  return { catalog: name, removed: true };
}

export interface CatalogStatus {
  catalog: string;
  present: boolean;
  fresh: boolean | null;
  stale_reason: string | null;
  index_verified: boolean;
  receipt: Pick<BuildReceipt, 'gbrain_version'> & { catalog_hash: string; index_hash: string; skill_count: number; skipped: number; variant: Variant; source: BuildReceipt['catalog']['source']; built_at: string; generation: number; rebuild_argv: string[] | null } | null;
  rebuild: { running: boolean; holder: string | null; stale_stamp: boolean; last_error: { code: string; message: string; at: string } | null; log_path: string | null };
}

/** Full (content-tier) status of one catalog: re-reads the source and re-hashes the index. */
export async function catalogStatus(name: string, opts: { runtime: HostRuntimeData; adapters?: HostAdapters }): Promise<CatalogStatus> {
  const home = opts.runtime.paths.stateRoot;
  const dir = catalogDir(home, name);
  const r = readReceipt(home, name);
  const logPath = join(dir, 'build.log');
  let lastError: CatalogStatus['rebuild']['last_error'] = null;
  try { lastError = JSON.parse(readFileSync(logPath, 'utf8')); } catch { /* none */ }
  const probe = existsSync(dir) ? tryAcquireLease(join(dir, 'lock'), { purpose: 'status-probe', leaseMs: 1 }) : null;
  let running = false;
  let holder: string | null = null;
  if (probe && 'token' in probe) releaseLease(probe);
  else if (probe && 'held' in probe) { running = true; holder = probe.held === 'unparsable' ? 'unknown' : `${probe.held.purpose} on ${probe.held.host} (pid ${probe.held.pid})`; }
  const rebuild = { running, holder, stale_stamp: existsSync(join(dir, 'stale.stamp')), last_error: lastError, log_path: lastError ? logPath : null };
  if (!r) return { catalog: name, present: false, fresh: null, stale_reason: existsSync(join(dir, 'index.bin')) ? 'receipt_missing' : 'index_missing', index_verified: false, receipt: null, rebuild };
  let indexVerified = false;
  try { indexVerified = sha(readFileSync(join(dir, 'index.bin'))) === r.index.index_hash; } catch { /* missing */ }
  let staleReason: string | null = indexVerified ? null : 'index_hash_mismatch';
  const supportedRankerVersion = (SUPPORTED_READ_RANKER_VERSIONS as readonly number[]).includes(r.ranker?.version);
  const hostOwnsCatalog = r.build?.rebuild_argv
    ? canHostRebuild(r, opts.runtime)
    : Boolean(r.build?.args?.length && opts.runtime.rebuildCommandPrefix.length && opts.runtime.rebuildCommandPrefix.every((part, i) => r.build.args[i] === part));
  if (
    !staleReason
    && (
      r.schema_version !== RECEIPT_SCHEMA_VERSION
      || r.ranker?.id !== RANKER_ID
      || !supportedRankerVersion
      || (r.ranker.version < RANKER_VERSION && hostOwnsCatalog)
      || r.ranker?.tokenizer !== TOKENIZER_ID
    )
  ) staleReason = 'ranker_changed';
  if (!staleReason && r.catalog.applicability !== undefined) {
    if (!isValidApplicabilityReceipt(r.catalog.applicability)) {
      staleReason = 'applicability_corrupt';
      indexVerified = false;
    } else {
      try {
        openAndVerifyApplicabilitySidecar(
          join(dir, APPLICABILITY_SIDECAR_FILE),
          r.catalog.applicability,
          r.catalog.catalog_hash,
          { catalog: name, fixArgv: r.build?.rebuild_argv ?? undefined, prefix: opts.runtime.rebuildCommandPrefix },
        );
      } catch {
        staleReason = 'applicability_corrupt';
        indexVerified = false;
      }
    }
  } else if (!staleReason && hostOwnsCatalog && r.catalog.applicability === undefined) {
    staleReason = 'applicability_missing';
  }
  if (!staleReason && !pickerVersionMatches(home,name,r)) staleReason = 'picker_prompt_changed';
  if (!staleReason && hostVersionStale(r, opts.runtime)) staleReason = 'gbrain_version_changed';
  if (!staleReason) {
    try {
      const src = r.catalog.source;
      const input: BuildInput = { catalog: name, ...(src.kind === 'dir' ? { dirs: src.dirs } : src.kind === 'bundled' ? { bundled: true } : src.kind === 'claude_plugins' ? { claudePlugins: src.claude_dir } : { fromJson: join(dir, 'source.json'), ...(src.dirs?.length ? { dirs: src.dirs } : {}) }), ...(r.catalog.routing ? { routing: r.catalog.routing.file } : {}), ...(r.catalog.harness ? { harness: r.catalog.harness } : {}), scope: r.catalog.scope };
      const p = await prepare(input, opts.adapters, opts.runtime.bundledSkillsTrust);
      staleReason = bundledStaleness(home,name,r,opts.runtime.hostVersion,p.bundledHash);
      if (!staleReason && p.catalog_hash !== r.catalog.catalog_hash) staleReason = src.kind === 'json' ? 'snapshot_changed' : 'source_changed';
    } catch (e) {
      staleReason = e instanceof ResolverError ? e.code : 'source_unreadable';
    }
  }
  gcSessions(home);
  return {
    catalog: name, present: true, fresh: staleReason === null, stale_reason: staleReason, index_verified: indexVerified,
    receipt: { gbrain_version: r.gbrain_version, catalog_hash: r.catalog.catalog_hash, index_hash: r.index.index_hash, skill_count: r.catalog.skill_count, skipped: r.catalog.skipped.length, variant: r.ranker.variant, source: r.catalog.source, built_at: r.build.built_at, generation: r.build.generation, rebuild_argv: r.build.rebuild_argv },
    rebuild,
  };
}

/** A session's budget and turn counters (for status --session). */
export function sessionStatus(sessionId: string, opts: { runtime: HostRuntimeData; harness?: string; shadow?: boolean }) {
  const home = opts.runtime.paths.stateRoot;
  const s = loadSession(home, sessionKey(opts.shadow ? 'shadow' : 'on', opts.harness, sessionId));
  const budget = readResolverSettings(opts.runtime.paths.configFile).sessionTokenBudget;
  return { session_id: sessionId, harness: opts.harness ?? null, shadow: Boolean(opts.shadow), turn: s.turn, spent: s.spent, budget, remaining: Math.max(0, budget - s.spent), suggested: Object.keys(s.last).length, reset: 'Only a compaction (or reset_session / --reset-session on the next turn) resets a session.' };
}

/**
 * The stat-tier check a turn runs: up to `limit` of the fingerprint's
 * directory and file entries from `cursor` (the routing file every time).
 * `next` is 0 once the sweep has covered every entry.
 */

export { listCatalogs, readReceipt };
