/**
 * Bounded post-ranking transitive dependency expansion for composable skills,
 * plus Claude Code PostToolUse:Skill pointer-only activation resolution.
 *
 * Design invariants:
 * - Runs strictly AFTER primary BM25F/vector/picker ranking, session dedupe,
 *   pacing and top_gate (zero changes to rank.ts).
 * - Exact BFS shortest-path depth + 3-color DFS cycle detection + monotone
 *   fixed-point effective-requiredness propagation (order-independent across
 *   diamonds and cross-edge cycles).
 * - Distinct group statuses: 'runnable' (including cycles whose nodes all
 *   resolved, accompanied by compose_cycle_broken), 'incomplete_required'
 *   (permanent defects only: missing, audience, excluded, deprecated,
 *   ambiguous, invalid), 'deferred' (transient depth/children/body-budget/
 *   block-cap eviction), and 'optional_omitted'.
 * - Fail-safe on traversal deadline timeout or internal error: withholds the
 *   unresolved group while preserving independent groups, and signals zero
 *   session commit on timeout.
 * - Zero hidden-ID disclosure on audience: owner blocks during non-owner turns.
 * - Pointer-only wire format (emits both exact qualified id and disk path
 *   where harness policy allows; zero bounded markdown digest slicing).
 */
import { createHash } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { HostShadowedReason } from '../host.js';
import type { BlockGroup, BlockLine, ComposeGroupStatus, IncompleteAnnotation } from './block.js';
import { BLOCK_TOKEN_CAP, estimateTokens, LESSON_CITE_FOOTER, quoted } from './block.js';
import type { BuildReceipt } from './build.js';
import { COMPOSE_MAX_CHILDREN_DEFAULT, COMPOSE_MAX_DEPTH_DEFAULT, COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT, readResolverSettings, type ComposeSettings, UNKNOWN_SKILL_TOKENS_CONSERVATIVE } from './config.js';
import { COMPOSE_PARENT_PROMOTE_MIN_RATIO_FRAC } from './limits.js';
import { formatCliPrefix, ResolverError, shellQuote } from './errors.js';
import { COMPOSE_SKILL_ID_RE, parseSkillDoc, SKILL_COMPOSES_MAX } from './frontmatter.js';
import { readHeadRegular, writeFileAtomic } from './fsutil.js';
import { IndexReader, type SkillMeta } from './index-format.js';
import { catalogFile, CLAUDE_PLUGINS_CATALOG } from './paths.js';
import { readReceipt } from './catalog-files.js';
import { canonicalPluginSkillId, createDisabledClaudePluginChecker, displayPluginSkillId, expandStockSkillIds, findLiveDocInCatalog, isShadowedByLivePluginSibling, readDisabledClaudePlugins } from './sources.js';
import {
  classifySkillTrust,
  composeHostShadowedFix,
  isHostShadowedId,
  isMarketplaceDisambiguatedRecord,
  isTrustedHostShadowedSkill,
  lookupHostShadowedReason,
  namespaceOf,
  type SkillTrust,
} from './host-shadowed.js';
export { classifySkillTrust, composeHostShadowedFix, isHostShadowedId, isTrustedHostShadowedSkill };
import { evaluateLessonBoundary, loadRevocationStore, resolveCallerScopeForWorkspace, type CallerScope, type LessonBoundaryDecision, type RevocationSnapshot } from './lesson-policy.js';
import { commitSession, freshState, loadSession, reserveActivationSession, sessionKey, type SessionState } from './session.js';
import { readLaneSettings } from '../util/carriers.js';

const MAX_REACHABLE_NODES = 64;
const SKILL_PROBE_CAP_BYTES = 65_536;

export type ComposeDiagnosticCode =
  | 'compose_missing'
  | 'compose_audience_blocked'
  | 'compose_excluded'
  | 'compose_host_shadowed'
  | 'compose_deprecated'
  | 'compose_ambiguous'
  | 'compose_invalid'
  | 'compose_depth_capped'
  | 'compose_children_capped'
  | 'compose_required_budget_exceeded'
  | 'compose_block_cap_exceeded'
  | 'compose_cycle_broken'
  | 'compose_optional_dropped'
  | 'compose_tok_unknown'
  | 'compose_cross_source_downgraded'
  | 'compose_cross_source_blocked'
  | 'composes_missing'
  | 'composes_unsupported_by_index'
  | 'compose_config_invalid'
  | 'compose_deadline'
  | 'compose_internal';

export const PERMANENT_COMPOSE_DEFECTS: ReadonlySet<ComposeDiagnosticCode> = new Set([
  'compose_missing',
  'compose_audience_blocked',
  'compose_excluded',
  'compose_host_shadowed',
  'compose_deprecated',
  'compose_ambiguous',
  'compose_invalid',
  'compose_cross_source_blocked',
]);

export interface ComposeDiagnostic {
  code: ComposeDiagnosticCode;
  parent?: string;
  /** Always omitted on compose_audience_blocked to guarantee zero hidden-ID disclosure. */
  child?: string;
  catalog?: string;
  cycle?: string[];
  fix?: string;
  detail?: string;
}

export interface ComposeGroupReport {
  primary: string;
  status: ComposeGroupStatus;
  required_children: string[];
  optional_children: string[];
  reason?: ComposeDiagnosticCode;
  fix?: string;
  withheld?: boolean;
}

export interface ComposeTurnReport {
  disabled?: boolean;
  config_invalid?: string;
  groups: ComposeGroupReport[];
  diagnostics: ComposeDiagnostic[];
  block_tokens: number;
  evicted_primaries: string[];
  body_tokens_estimated?: number;
  error?: { code: 'compose_deadline' | 'compose_internal'; message: string };
}

/** Per-reason actionable fix strings (never suggesting gskills add for budget/audience/excluded issues). */
export function composeFixFor(code: ComposeDiagnosticCode, target?: string, extra?: string): string {
  switch (code) {
    case 'compose_missing':
      return target ? `ask the user to install ${target} (or add its set with gskills add <set>)` : 'ask the user to install the required skill';
    case 'compose_audience_blocked':
      return 'unavailable in this session';
    case 'compose_excluded':
      return target ? `remove ${target} from exclude or load it manually` : 'this prerequisite is unavailable in the current host configuration';
    case 'compose_host_shadowed':
      return target
        ? composeHostShadowedFix(target, { catalog: extra })
        : 'this prerequisite is shadowed by a local skill in the current host configuration';
    case 'compose_deprecated':
      return extra ? `update composes: to use ${extra} instead` : target ? `update composes: to remove deprecated dependency ${target}` : 'remove the deprecated dependency from composes:';
    case 'compose_ambiguous':
      return target ? `qualify the dependency as <namespace>:${target} in composes:` : 'qualify the dependency with its namespace in composes:';
    case 'compose_invalid':
      return 'fix the invalid composes: entry and rebuild the skill index';
    case 'compose_cross_source_blocked':
      return 'install a trusted version of this required dependency or remove it from composes:';
    case 'compose_depth_capped':
      return 'increase skills.resolver.compose_max_depth or flatten the skill chain';
    case 'compose_children_capped':
      return 'increase skills.resolver.compose_max_children or reduce direct dependencies';
    case 'compose_required_budget_exceeded':
      return 'increase skills.resolver.compose_skill_token_budget or split large dependencies';
    case 'compose_block_cap_exceeded':
      return 'start a fresh session or trim skill summaries/dependencies';
    case 'compose_cycle_broken':
      return 'remove one back-edge in composes: to break the dependency cycle';
    case 'composes_missing':
    case 'composes_unsupported_by_index':
      return extra ? `rebuild the index with: ${extra}` : 'rebuild the skill index with skills index build';
    case 'compose_config_invalid':
      return 'fix or unset invalid skills.resolver.compose_* keys in config.json';
    case 'compose_deadline':
      return 'retry the turn or check index size with skills index status';
    case 'compose_internal':
      return 'check skill-index/logs/ and rebuild the skill index';
    default:
      return '';
  }
}



export interface ComposeCatalogView {
  name: string;
  receipt: BuildReceipt;
  ix: IndexReader;
}

export interface ComposeCandidate {
  c: number;
  doc: number;
  id: string;
  explicit: boolean;
}

export interface ExpandedChildMeta {
  c: number;
  doc: number;
  meta: SkillMeta;
  catalog: string;
  mode: 'required' | 'optional';
  composedFor: string[];
  sections?: string[];
  role?: string;
  depth: number;
}

export interface ExpandComposeOptions {
  loaded: readonly ComposeCatalogView[];
  picked: readonly ComposeCandidate[];
  config: ComposeSettings;
  /** Optional applicability Check A filter: returning false skips an optional composed child. */
  allowOptionalChild?: (childMeta: SkillMeta, c: number, doc: number) => boolean;
  harness?: string;
  others: boolean;
  excluded: ReadonlySet<string>;
  hidden?: ReadonlySet<string>;
  hostShadowed?: ReadonlySet<string>;
  hostShadowedReasons?: Readonly<Record<string, HostShadowedReason>>;
  rebuildCommandPrefix?: readonly string[];
  preloaded?: ReadonlySet<string>;
  /** Optional record-level preloaded predicate (used by Claude activation to verify exact catalog/generation/doc identity). */
  preloadedMatch?: (target: { catalog: ComposeCatalogView; doc: number; meta: SkillMeta }) => boolean;
  /** Optional record-level explicit prohibition predicate; overrides preloaded satisfaction and triggers compose_excluded. */
  isProhibitedTarget?: (meta: SkillMeta) => boolean;
  namesOnly: boolean;
  depLast?: Readonly<Record<string, number>>;
  check: () => void;
  onInternalError?: (err: unknown) => void;
  /** Optional predicate identifying (catalogIndex, doc) records belonging to disabled Claude Code plugins. */
  isDisabledPluginDoc?: (c: number, doc: number) => boolean;
  /** Shared fail-closed lesson boundary evaluator for (catalogIndex, doc). */
  lessonDecisionOf?: (c: number, doc: number) => LessonBoundaryDecision;
  /** Test/fault-injection hook invoked per primary expansion. */
  beforeExpandPrimary?: (primaryId: string) => void;
}

export interface ExpandComposeResult {
  groups: BlockGroup[];
  groupReports: ComposeGroupReport[];
  diagnostics: ComposeDiagnostic[];
  childMetaById: Map<string, ExpandedChildMeta>;
  legacyChildren: { c: number; parent: string }[];
  bodyTokensEstimated: number;
  hadComposeActivity: boolean;
  timedOut: boolean;
  error?: { code: 'compose_deadline' | 'compose_internal'; message: string };
}



/**
 * Determine whether a cross-source target skill declares `mutating: true` or has
 * unreadable, unclosed, or malformed frontmatter (failing closed on parse errors
 * while preserving byte-identical leaf-only catalogs for clean skills).
 */
const FRONTMATTER_CLOSED_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
// Only harnesses whose rendered load instruction opens the exact skill file path (not ID/name).
const PATH_LOAD_HARNESSES = new Set<string>(['codex', 'pi', 'cursor', 'gemini', 'muse']);

function isTargetMutatingOrUnknown(target: BoundTarget): boolean {
  if (target.meta.mut === 1) return true;
  if (target.catalog.receipt.catalog.composes === 1) return false;
  const cached = target.catalog.ix.diskMutatingCache.get(target.doc);
  if (cached !== undefined) return cached;
  let blocked = true;
  if (target.meta.path) {
    try {
      const head = readHeadRegular(target.meta.path, SKILL_PROBE_CAP_BYTES);
      if (head) {
        const text = head.bytes.toString('utf8').replace(/^\uFEFF/, '');
        // If frontmatter starts with --- but fails to close within the indexer cap, fail closed.
        const startsFm = /^---[ \t]*\r?\n/.test(text);
        if (!startsFm || FRONTMATTER_CLOSED_RE.test(text)) {
          const doc = parseSkillDoc(text);
          blocked = doc.frontmatterInvalid === true || doc.mutating === true;
        }
      }
    } catch {
      blocked = true;
    }
  }
  target.catalog.ix.diskMutatingCache.set(target.doc, blocked);
  return blocked;
}

interface BoundTarget {
  c: number;
  doc: number;
  meta: SkillMeta;
  catalog: ComposeCatalogView;
}

type BindResult =
  | { ok: true; target: BoundTarget }
  | {
      ok: false;
      reason: 'compose_missing' | 'compose_ambiguous' | 'compose_invalid' | 'compose_audience_blocked' | 'compose_excluded';
      hidden?: true;
      sameProvider?: boolean;
      shadowedBy?: { c: number; doc: number };
      targetRec?: { c: number; doc: number };
    };

function findExactInLoaded(
  loaded: readonly ComposeCatalogView[],
  id: string,
  check: () => void,
  filter?: (t: BoundTarget) => boolean,
  isDisabledPluginDoc?: (c: number, doc: number) => boolean,
  isHostShadowedDoc?: (c: number, doc: number) => boolean,
): BoundTarget | null {
  for (let c = 0; c < loaded.length; c++) {
    const catalog = loaded[c]!;
    const doc = isDisabledPluginDoc
      ? findLiveDocInCatalog(catalog, c, id, isDisabledPluginDoc, check)
      : catalog.ix.docOfId(id, check);
    if (doc >= 0) {
      if (isHostShadowedDoc?.(c, doc)) continue;
      const target: BoundTarget = { c, doc, meta: catalog.ix.meta(doc), catalog };
      if (!filter || filter(target)) return target;
    }
  }
  return null;
}



/**
 * Namespace-relative provider binding across loaded catalogs in shadowing order:
 * 1. Explicit `ns:slug`: exact `id === ns:slug`; for `gsk:slug` on a
 *    namespace-less catalog (e.g. Codex), falls back to bare `slug`.
 * 2. Unqualified `slug`:
 *    (a) same-namespace `<parentNs>:slug` when parent has a namespace,
 *    (b) exact bare `slug`,
 *    (c) for unnamespaced personal/local parent, bundled `gsk:slug`.
 * 3. Distinct non-shadowed namespaces matching `*:<slug>` (visible to this
 *    audience) fail safe with `compose_ambiguous`.
 */
export function bindComposeTarget(
  loaded: readonly ComposeCatalogView[],
  parentMeta: SkillMeta,
  ref: string,
  harness: string | undefined,
  others: boolean,
  check: () => void,
  parentCatalog?: ComposeCatalogView,
  hidden?: ReadonlySet<string>,
  isDisabledPluginDoc?: (c: number, doc: number) => boolean,
  isHostShadowedDoc?: (c: number, doc: number) => boolean,
): BindResult {
  if (!COMPOSE_SKILL_ID_RE.test(ref)) return { ok: false, reason: 'compose_invalid' };
  const idParentNs = parentMeta.id.indexOf(':') > 0 ? parentMeta.id.slice(0, parentMeta.id.indexOf(':')) : undefined;
  const rawParentNs = idParentNs ?? parentMeta.ns;
  const parentNs = namespaceOf(parentMeta, parentCatalog);
  const parentTrust = parentCatalog ? classifySkillTrust(parentMeta, parentCatalog) : null;
  const installNs = Boolean(rawParentNs || parentNs) && parentTrust && isMarketplaceDisambiguatedRecord(parentMeta, parentCatalog)
    ? parentTrust.provider === 'bundled:gsk'
      ? 'gsk@gsk-local'
      : parentTrust.provider.startsWith('plugin:') && parentTrust.provider.includes('@')
        ? parentTrust.provider.slice('plugin:'.length)
        : undefined
    : undefined;
  const sameNsCandidates: string[] = [];
  for (const candNs of [installNs, rawParentNs, parentNs]) {
    if (candNs && !sameNsCandidates.includes(candNs)) sameNsCandidates.push(candNs);
  }
  const trustedOnly = (t: BoundTarget) => classifySkillTrust(t.meta, t.catalog).trusted;
  const checkDisabledOnly = (id: string): boolean => {
    if (!isDisabledPluginDoc) return false;
    let sawDisabled = false;
    for (let c = 0; c < loaded.length; c++) {
      const catalog = loaded[c]!;
      const doc = catalog.ix.docOfId(id, check);
      if (doc >= 0) {
        if (!isDisabledPluginDoc(c, doc)) return false;
        sawDisabled = true;
      }
    }
    return sawDisabled;
  };
  const verifyShadowLoadable = (target: BoundTarget): BindResult => {
    const dispId = displayPluginSkillId(target.meta);
    const canLoadByPath = Boolean(target.meta.path) && harness !== undefined && PATH_LOAD_HARNESSES.has(harness);
    const targetSameProvider = Boolean(
      parentTrust && classifySkillTrust(target.meta, target.catalog).provider === parentTrust.provider,
    );
    const targetHidden = Boolean(hidden?.has(target.meta.id) || hidden?.has(dispId));
    const targetAudBlocked = Boolean(others && target.meta.aud === 1);
    const trustedParent = Boolean(parentTrust?.trusted);
    if (
      !canLoadByPath
      && isShadowedByLivePluginSibling(target.catalog, target.c, target.doc, isDisabledPluginDoc, check)
    ) {
      if (targetAudBlocked) {
        return { ok: false, reason: 'compose_audience_blocked', hidden: true, sameProvider: targetSameProvider };
      }
      if (targetHidden) {
        return { ok: false, reason: 'compose_excluded', hidden: true, sameProvider: targetSameProvider };
      }
      if (trustedParent) {
        const probeIdsEarly = dispId !== target.meta.id ? [target.meta.id, dispId] : [target.meta.id];
        for (const probeId of probeIdsEarly) {
          for (let ec = 0; ec < target.c; ec++) {
            const cat = loaded[ec]!;
            const edoc = isDisabledPluginDoc
              ? findLiveDocInCatalog(cat, ec, probeId, isDisabledPluginDoc, check)
              : cat.ix.docOfId(probeId, check);
            if (edoc < 0) continue;
            if (isHostShadowedDoc?.(ec, edoc)) continue;
            const em = cat.ix.meta(edoc);
            if (others && em.aud === 1) {
              return { ok: false, reason: 'compose_audience_blocked', hidden: true, sameProvider: targetSameProvider };
            }
            if (hidden?.has(em.id) || hidden?.has(displayPluginSkillId(em))) {
              return { ok: false, reason: 'compose_excluded', hidden: true, sameProvider: targetSameProvider };
            }
            break;
          }
        }
        const primaryDoc = target.catalog.ix.docOfId(dispId, check);
        if (primaryDoc >= 0 && primaryDoc !== target.doc && !isDisabledPluginDoc?.(target.c, primaryDoc)) {
          const pm = target.catalog.ix.meta(primaryDoc);
          if (others && pm.aud === 1) {
            return { ok: false, reason: 'compose_audience_blocked', hidden: true, sameProvider: targetSameProvider };
          }
          if (hidden?.has(pm.id) || hidden?.has(dispId)) {
            return { ok: false, reason: 'compose_excluded', hidden: true, sameProvider: targetSameProvider };
          }
        } else {
          for (let d = 0; d < target.doc; d++) {
            if ((d & 63) === 0) check();
            if (isDisabledPluginDoc?.(target.c, d)) continue;
            const m = target.catalog.ix.meta(d);
            if (m.id === dispId || canonicalPluginSkillId(m) === dispId) {
              if (others && m.aud === 1) {
                return { ok: false, reason: 'compose_audience_blocked', hidden: true, sameProvider: targetSameProvider };
              }
              if (hidden?.has(m.id) || hidden?.has(dispId)) {
                return { ok: false, reason: 'compose_excluded', hidden: true, sameProvider: targetSameProvider };
              }
              break;
            }
          }
        }
      }
      return { ok: false, reason: 'compose_ambiguous' };
    }
    const probeIds = dispId !== target.meta.id ? [target.meta.id, dispId] : [target.meta.id];
    for (const probeId of probeIds) {
      const first = findExactInLoaded(loaded, probeId, check, undefined, isDisabledPluginDoc, isHostShadowedDoc);
      if (first && (first.c !== target.c || first.doc !== target.doc)) {
        if (!canLoadByPath) {
          if (targetAudBlocked) {
            return { ok: false, reason: 'compose_audience_blocked', hidden: true, sameProvider: targetSameProvider };
          }
          if (targetHidden) {
            return { ok: false, reason: 'compose_excluded', hidden: true, sameProvider: targetSameProvider };
          }
          const firstSameProvider = Boolean(
            parentTrust && classifySkillTrust(first.meta, first.catalog).provider === parentTrust.provider,
          );
          if (trustedParent || firstSameProvider) {
            if (others && first.meta.aud === 1) {
              return { ok: false, reason: 'compose_audience_blocked', hidden: true, sameProvider: targetSameProvider };
            }
            if (hidden?.has(first.meta.id) || hidden?.has(displayPluginSkillId(first.meta))) {
              return { ok: false, reason: 'compose_excluded', hidden: true, sameProvider: targetSameProvider };
            }
          }
          return {
            ok: false,
            reason: 'compose_ambiguous',
            ...(first.c !== target.c
              ? { shadowedBy: { c: first.c, doc: first.doc }, targetRec: { c: target.c, doc: target.doc } }
              : {}),
          };
        }
      }
    }
    return { ok: true, target };
  };
  const colon = ref.indexOf(':');

  if (colon > 0) {
    if (parentTrust?.trusted) {
      const exactTrusted = findExactInLoaded(loaded, ref, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (exactTrusted) return verifyShadowLoadable(exactTrusted);
      if (ref.startsWith('gsk:')) {
        const gskLocalTrusted = findExactInLoaded(
          loaded,
          `gsk@gsk-local:${ref.slice(4)}`,
          check,
          trustedOnly,
          isDisabledPluginDoc,
          isHostShadowedDoc,
        );
        if (gskLocalTrusted) return verifyShadowLoadable(gskLocalTrusted);
      }
    }
    const exact = findExactInLoaded(loaded, ref, check, undefined, isDisabledPluginDoc, isHostShadowedDoc);
    if (exact) return verifyShadowLoadable(exact);
    // Cross-harness portable spelling: gsk:slug -> bare slug on namespace-less catalogs (e.g. Codex).
    if (ref.startsWith('gsk:') && (harness === 'codex' || (!parentNs && !loaded.some(l => l.name === CLAUDE_PLUGINS_CATALOG)))) {
      if (parentTrust?.trusted) {
        const bareTrusted = findExactInLoaded(loaded, ref.slice(4), check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
        if (bareTrusted) return verifyShadowLoadable(bareTrusted);
      }
      const bare = findExactInLoaded(loaded, ref.slice(4), check, undefined, isDisabledPluginDoc, isHostShadowedDoc);
      if (bare) return verifyShadowLoadable(bare);
    }
    if (checkDisabledOnly(ref)) return { ok: false, reason: 'compose_excluded', hidden: true };
    return { ok: false, reason: 'compose_missing' };
  }

  // Trusted parents prefer trusted catalogs (same-ns, bare, and gsk: bundled fallback) BEFORE
  // falling back to untrusted project/followed catalogs, preventing repo-level bare hijacking.
  if (parentTrust?.trusted) {
    for (const nsCandidate of sameNsCandidates) {
      const sameNs = findExactInLoaded(loaded, `${nsCandidate}:${ref}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (sameNs) return verifyShadowLoadable(sameNs);
    }
    const bareTrusted = findExactInLoaded(loaded, ref, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
    if (bareTrusted) return verifyShadowLoadable(bareTrusted);
    if (!parentNs) {
      const gskTrusted = findExactInLoaded(loaded, `gsk:${ref}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (gskTrusted) return verifyShadowLoadable(gskTrusted);
      const gskLocalTrusted = findExactInLoaded(loaded, `gsk@gsk-local:${ref}`, check, trustedOnly, isDisabledPluginDoc, isHostShadowedDoc);
      if (gskLocalTrusted) return verifyShadowLoadable(gskLocalTrusted);
    }
  }

  // (a) Same-namespace binding when parent is namespaced (prefer exact marketplace/literal ns first;
  // enforce provider isolation on untrusted marketplace plugins, and verify shadow-loadability
  // including rendered canonical IDs and live plugin siblings so shadowed targets fail closed).
  for (const nsCandidate of sameNsCandidates) {
    const needProviderMatch = Boolean(
      parentTrust && !parentTrust.trusted && (nsCandidate !== rawParentNs || parentTrust.provider.startsWith('plugin:')),
    );
    const filter = needProviderMatch
      ? (t: BoundTarget) => classifySkillTrust(t.meta, t.catalog).provider === parentTrust!.provider
      : undefined;
    const sameNs = findExactInLoaded(loaded, `${nsCandidate}:${ref}`, check, filter, isDisabledPluginDoc, isHostShadowedDoc);
    if (sameNs) return verifyShadowLoadable(sameNs);
  }

  // (b) Exact bare slug across loaded catalogs
  const bare = findExactInLoaded(loaded, ref, check, undefined, isDisabledPluginDoc, isHostShadowedDoc);
  if (bare) return { ok: true, target: bare };

  // (c) Unnamespaced personal/mine parent targeting bundled gskills (gsk:<slug>)
  if (!parentNs) {
    const gsk = findExactInLoaded(loaded, `gsk:${ref}`, check, undefined, isDisabledPluginDoc, isHostShadowedDoc);
    if (gsk) return { ok: true, target: gsk };
  }
  if (
    sameNsCandidates.some(nsCandidate => checkDisabledOnly(`${nsCandidate}:${ref}`))
    || (!parentNs && checkDisabledOnly(`gsk:${ref}`))
  ) {
    return { ok: false, reason: 'compose_excluded', hidden: true };
  }

  // Check for ambiguous matches across distinct non-shadowed namespaces (never disclosing owner-only skills on non-owner turns)
  const suffix = `:${ref}`;
  const seenIds = new Set<string>();
  const matchedNamespaces = new Set<string>();
  for (let c = 0; c < loaded.length; c++) {
    const ix = loaded[c]!.ix;
    const ids = ix.allIds(check);
    for (const [id, doc] of ids) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      if (!id.endsWith(suffix)) continue;
      if (hidden?.has(id)) continue;
      const m = ix.meta(doc);
      if (others && m.aud === 1) continue;
      const ns = id.slice(0, id.length - suffix.length);
      if (ns) matchedNamespaces.add(ns);
    }
  }
  if (matchedNamespaces.size >= 2) return { ok: false, reason: 'compose_ambiguous' };
  return { ok: false, reason: 'compose_missing' };
}

interface GraphNode {
  c: number;
  doc: number;
  meta: SkillMeta;
  catalog: ComposeCatalogView;
  depth: number;
  trust: SkillTrust;
  governingTrust: SkillTrust;
  preloaded: boolean;
}

interface GraphEdge {
  from: string;
  to: string;
  req: boolean;
  sections?: string[];
  role?: string;
}

interface UnresolvedEdge {
  from: string;
  rawRef: string;
  req: boolean;
  reason: ComposeDiagnosticCode;
  hidden?: boolean;
  replacedBy?: string;
  shadowStockInstalled?: boolean;
  shadowCatalog?: string;
}

interface SingleGroupExpansion {
  rootId: string;
  group: BlockGroup | null;
  report: ComposeGroupReport;
  diagnostics: ComposeDiagnostic[];
  children: ExpandedChildMeta[];
  legacyChildren: { c: number; parent: string }[];
  bodyTokensDelta: number;
  admittedBodyIds: string[];
  hadActivity: boolean;
}

function skillTokenCost(meta: SkillMeta): { tokens: number; unknown: boolean } {
  if (meta.tok === undefined) return { tokens: UNKNOWN_SKILL_TOKENS_CONSERVATIVE, unknown: true };
  if (meta.tok_trunc === 1) return { tokens: Math.max(meta.tok, UNKNOWN_SKILL_TOKENS_CONSERVATIVE), unknown: true };
  return { tokens: meta.tok, unknown: false };
}

function expandSinglePrimary(
  cand: ComposeCandidate,
  opts: ExpandComposeOptions,
  loadedBodyIds: ReadonlySet<string>,
  boundRecordById: ReadonlyMap<string, string>,
): SingleGroupExpansion {
  const { loaded, config, harness, others, excluded, hidden, preloaded, namesOnly, depLast, check } = opts;
  const rootCatalog = loaded[cand.c]!;
  const rootMeta = rootCatalog.ix.meta(cand.doc);
  const rootId = rootMeta.id;
  const rootNamesOnly = namesOnly || rootCatalog.receipt.catalog.hints === 'names_only';
  const lessonDec = opts.lessonDecisionOf ?? ((c: number, doc: number): LessonBoundaryDecision =>
    evaluateLessonBoundary(loaded[c]!.ix.meta(doc), { audience: others ? 'others' : 'owner', receipt: loaded[c]!.receipt }));
  const rootLesDec = lessonDec(cand.c, cand.doc);
  const rootIsLes = rootLesDec.allow && rootLesDec.isLesson;
  const rootVaulted = rootIsLes && rootLesDec.vaulted;
  const basePrimaryLine: BlockLine = {
    id: displayPluginSkillId(rootMeta),
    name: rootMeta.name,
    summary: rootMeta.summary,
    ...(!rootVaulted && rootMeta.path ? { path: rootMeta.path } : {}),
    ...(rootIsLes ? { rev: rootLesDec.rev, ...(rootVaulted ? { vaulted: true } : {}) } : {}),
    namesOnly: rootNamesOnly,
    ...(!rootNamesOnly && rootMeta.hdocs?.length ? { hardeningDocs: rootMeta.hdocs } : {}),
    recordKey: `${cand.c}:${cand.doc}`,
  };

  if (!rootMeta.cmp?.length) {
    let standaloneDelta = 0;
    const standaloneIds: string[] = [];
    if (!loadedBodyIds.has(rootId)) {
      standaloneDelta = skillTokenCost(rootMeta).tokens;
      standaloneIds.push(rootId);
    }
    return {
      rootId,
      group: { primary: basePrimaryLine, requiredChildren: [], optionalChildren: [], status: 'runnable', explicit: cand.explicit },
      report: { primary: rootId, status: 'runnable', required_children: [], optional_children: [] },
      diagnostics: [],
      children: [],
      legacyChildren: [],
      bodyTokensDelta: standaloneDelta,
      admittedBodyIds: standaloneIds,
      hadActivity: false,
    };
  }

  opts.beforeExpandPrimary?.(rootId);
  check();

  const diagnostics: ComposeDiagnostic[] = [];
  const rootTrust = classifySkillTrust(rootMeta, rootCatalog);
  const nodes = new Map<string, GraphNode>();
  nodes.set(rootId, { c: cand.c, doc: cand.doc, meta: rootMeta, catalog: rootCatalog, depth: 0, trust: rootTrust, governingTrust: rootTrust, preloaded: false });

  const adj = new Map<string, GraphEdge[]>();
  const unresolved: UnresolvedEdge[] = [];
  const blockedRequiredFrom = new Set<string>();
  const legacyChildren: { c: number; parent: string }[] = [];
  let hadCrossSourceBlocked = false;
  const queue: string[] = [rootId];

  const isRawRefHidden = (
    parentMeta: SkillMeta,
    parentCatalog: ComposeCatalogView | undefined,
    ref: string,
  ): 'same_provider' | 'other' | false => {
    if (!hidden?.size) return false;
    const idNs = parentMeta.id.indexOf(':') > 0 ? parentMeta.id.slice(0, parentMeta.id.indexOf(':')) : undefined;
    const rawNs = idNs ?? parentMeta.ns;
    const pNs = namespaceOf(parentMeta, parentCatalog);
    const pTrust = parentCatalog ? classifySkillTrust(parentMeta, parentCatalog) : null;
    const instNs = Boolean(rawNs || pNs) && pTrust && isMarketplaceDisambiguatedRecord(parentMeta, parentCatalog)
      ? pTrust.provider === 'bundled:gsk'
        ? 'gsk@gsk-local'
        : pTrust.provider.startsWith('plugin:') && pTrust.provider.includes('@')
          ? pTrust.provider.slice('plugin:'.length)
          : undefined
      : undefined;
    const refColon = ref.indexOf(':');
    if (hidden.has(ref)) {
      const refNs = refColon > 0 ? ref.slice(0, refColon) : undefined;
      if (refNs && (refNs === instNs || refNs === rawNs || refNs === pNs)) {
        return 'same_provider';
      }
      return 'other';
    }
    if (refColon < 0) {
      if (
        (instNs && hidden.has(`${instNs}:${ref}`))
        || (rawNs && hidden.has(`${rawNs}:${ref}`))
        || (pNs && hidden.has(`${pNs}:${ref}`))
      ) {
        return 'same_provider';
      }
      if (!pNs && hidden.has(`gsk:${ref}`)) {
        return 'other';
      }
    } else if (ref.startsWith('gsk:') && hidden.has(ref.slice(4))) {
      return 'other';
    }
    return false;
  };

  const normHostShadowed = opts.hostShadowed?.size ? expandStockSkillIds(opts.hostShadowed) : undefined;
  const isTrustedHostShadowedDoc = (c: number, doc: number): boolean =>
    isTrustedHostShadowedSkill(loaded[c]!.ix.meta(doc), loaded[c]!, normHostShadowed);
  const safeReplacedBy = (depMeta: SkillMeta, depTrust: SkillTrust, depCatalog?: ComposeCatalogView): string | undefined => {
    const rep = depMeta.rep;
    if (!rep) return undefined;
    if (hidden?.has(rep) || isRawRefHidden(depMeta, depCatalog, rep)) return undefined;
    if (others && depTrust.trusted && isHostShadowedId(rep, normHostShadowed)) return undefined;
    const boundRep = bindComposeTarget(loaded, depMeta, rep, harness, false, check, depCatalog, hidden);
    if (boundRep.ok) {
      if (hidden?.has(boundRep.target.meta.id)) return undefined;
      if (others && boundRep.target.meta.aud === 1) return undefined;
      if (!lessonDec(boundRep.target.c, boundRep.target.doc).allow) return undefined;
      if (others && depTrust.trusted && isTrustedHostShadowedSkill(boundRep.target.meta, boundRep.target.catalog, normHostShadowed)) return undefined;
      return rep;
    }
    if (boundRep.hidden) return undefined;
    return rep;
  };

  // Phase 1: Bounded BFS for shortest-path depth discovery, checking BOTH immediate and originating trust.
  for (let qi = 0; qi < queue.length; qi++) {
    check();
    const u = queue[qi]!;
    const uNode = nodes.get(u)!;
    const uEdges: GraphEdge[] = [];
    adj.set(u, uEdges);
    const cmp = uNode.meta.cmp;
    if (!cmp?.length) {
      // Check legacy indexes on reached children too so missing transitive composes triggers rebuild + diagnostic.
      if (u !== rootId && uNode.catalog.receipt.catalog.composes !== 1 && hasDiskComposesOnLegacyIndex(uNode.catalog, uNode.doc)) {
        legacyChildren.push({ c: uNode.c, parent: u });
      }
      continue;
    }

    if (cmp.length > SKILL_COMPOSES_MAX) {
      unresolved.push({ from: u, rawRef: u, req: true, reason: 'compose_invalid' });
    }
    const edgeLimit = Math.min(cmp.length, SKILL_COMPOSES_MAX);
    const edgeAuthorNamesOnly = rootNamesOnly || uNode.catalog.receipt.catalog.hints === 'names_only';
    for (let ei = 0; ei < edgeLimit; ei++) {
      check();
      const rawEdge = cmp[ei]!;
      let edgeReq = rawEdge.req === 1;

      let bound = bindComposeTarget(loaded, uNode.meta, rawEdge.id, harness, others, check, uNode.catalog, hidden, opts.isDisabledPluginDoc);
      if (!uNode.trust.trusted && normHostShadowed?.size) {
        if (bound.ok && isTrustedHostShadowedDoc(bound.target.c, bound.target.doc)) {
          const retry = bindComposeTarget(
            loaded,
            uNode.meta,
            rawEdge.id,
            harness,
            others,
            check,
            uNode.catalog,
            hidden,
            opts.isDisabledPluginDoc,
            isTrustedHostShadowedDoc,
          );
          if (retry.ok) bound = retry;
        } else if (
          !bound.ok
          && bound.reason === 'compose_ambiguous'
          && !bound.hidden
          && bound.shadowedBy !== undefined
          && isTrustedHostShadowedDoc(bound.shadowedBy.c, bound.shadowedBy.doc)
        ) {
          const retry = bindComposeTarget(
            loaded,
            uNode.meta,
            rawEdge.id,
            harness,
            others,
            check,
            uNode.catalog,
            hidden,
            opts.isDisabledPluginDoc,
            isTrustedHostShadowedDoc,
          );
          if (
            retry.ok
            && (!bound.targetRec || (retry.target.c === bound.targetRec.c && retry.target.doc === bound.targetRec.doc))
          ) {
            bound = retry;
          }
        }
      }
      if (!bound.ok) {
        const effUntrusted = !uNode.trust.trusted || !uNode.governingTrust.trusted;
        const untrustedCrossOrigin = !uNode.governingTrust.trusted && uNode.governingTrust.provider !== uNode.trust.provider;
        if (bound.hidden) {
          const downgradeHiddenExcluded = effUntrusted
            && (bound.reason === 'compose_excluded' || bound.reason === 'compose_audience_blocked')
            && (!bound.sameProvider || untrustedCrossOrigin);
          unresolved.push({ from: u, rawRef: '', req: downgradeHiddenExcluded ? false : edgeReq, reason: bound.reason, hidden: true });
        } else {
          const rawHidden = isRawRefHidden(uNode.meta, uNode.catalog, rawEdge.id);
          if (rawHidden) {
            const reason = bound.reason === 'compose_missing' ? 'compose_excluded' : bound.reason;
            const downgradeRawHidden = effUntrusted
              && reason === 'compose_excluded'
              && (rawHidden !== 'same_provider' || untrustedCrossOrigin);
            unresolved.push({ from: u, rawRef: '', req: downgradeRawHidden ? false : edgeReq, reason, hidden: true });
          } else if (
            uNode.trust.trusted
            && bound.reason === 'compose_missing'
            && (rawEdge.id.includes(':') || !namespaceOf(uNode.meta, uNode.catalog) || namespaceOf(uNode.meta, uNode.catalog) === 'gsk')
            && isHostShadowedId(rawEdge.id, normHostShadowed)
          ) {
            const sReason = lookupHostShadowedReason(opts.hostShadowedReasons, rawEdge.id);
            unresolved.push({
              from: u,
              rawRef: others ? '' : rawEdge.id,
              req: edgeReq,
              reason: 'compose_host_shadowed',
              hidden: others,
              shadowStockInstalled: sReason?.stockInstalled ?? false,
              shadowCatalog: sReason?.catalog ?? rootCatalog.name,
            });
          } else {
            unresolved.push({ from: u, rawRef: rawEdge.id, req: edgeReq, reason: bound.reason });
          }
        }
        continue;
      }
      const { target } = bound;
      const vMeta = target.meta;
      const vId = vMeta.id;

      const vTrust = classifySkillTrust(vMeta, target.catalog);
      // Enforce cross-source restrictions for:
      // (1) immediate untrusted declarer crossing providers (blocks A -> B -> mutating A),
      // (2) inherited untrusted origin crossing providers (blocks A -> trustedBridge -> mutating Local),
      // (3) trusted parent binding an untrusted project/followed/third-party skill (blocks repo hijack).
      const crossImmediate = !uNode.trust.trusted && vTrust.provider !== uNode.trust.provider;
      const crossOrigin = !uNode.governingTrust.trusted && vTrust.provider !== uNode.governingTrust.provider;
      const crossTrustedToUntrusted = uNode.trust.trusted && !vTrust.trusted;
      const isCrossSourceUntrusted = crossImmediate || crossOrigin || crossTrustedToUntrusted;
      const restrictingProv = crossImmediate ? uNode.trust.provider : crossOrigin ? uNode.governingTrust.provider : vTrust.provider;

      // Audience isolation & host-hidden checks BEFORE any diagnostic that names vId.
      // Untrusted callers never get a required-failure oracle on owner/hidden targets;
      // trusted parents requiring an untrusted owner/hidden target still mark incomplete_required.
      const untrustedCallerCross = crossImmediate || crossOrigin;
      if ((others && vMeta.aud === 1) || !lessonDec(target.c, target.doc).allow) {
        unresolved.push({ from: u, rawRef: '', req: untrustedCallerCross ? false : edgeReq, reason: 'compose_audience_blocked', hidden: true });
        continue;
      }
      const vCanon = canonicalPluginSkillId(vMeta);
      if (hidden?.has(vId) || (vCanon !== null && hidden?.has(vCanon)) || opts.isDisabledPluginDoc?.(target.c, target.doc)) {
        unresolved.push({ from: u, rawRef: '', req: untrustedCallerCross ? false : edgeReq, reason: 'compose_excluded', hidden: true });
        continue;
      }
      if (
        (vTrust.trusted || uNode.trust.trusted)
        && (isHostShadowedId(vId, normHostShadowed) || (vCanon !== null && isHostShadowedId(vCanon, normHostShadowed)))
      ) {
        if (!uNode.trust.trusted && isCrossSourceUntrusted && edgeReq && (vMeta.aud === 1 || isTargetMutatingOrUnknown(target))) {
          hadCrossSourceBlocked = true;
          blockedRequiredFrom.add(u);
        }
        const sReason = lookupHostShadowedReason(opts.hostShadowedReasons, vId, vCanon);
        unresolved.push({
          from: u,
          rawRef: others ? '' : displayPluginSkillId(vMeta),
          req: !uNode.trust.trusted ? false : edgeReq,
          reason: 'compose_host_shadowed',
          hidden: others,
          shadowStockInstalled: sReason?.stockInstalled ?? vTrust.trusted,
          shadowCatalog: sReason?.catalog ?? (vTrust.trusted ? target.catalog.name : rootCatalog.name),
        });
        continue;
      }

      // Cross-trust-boundary guard.
      if (isCrossSourceUntrusted) {
        if (vMeta.aud === 1 || isTargetMutatingOrUnknown(target)) {
          hadCrossSourceBlocked = true;
          if (edgeReq) blockedRequiredFrom.add(u);
          if (crossTrustedToUntrusted && edgeReq) {
            unresolved.push({ from: u, rawRef: '', req: true, reason: 'compose_cross_source_blocked', hidden: true });
          } else {
            diagnostics.push({
              code: 'compose_cross_source_blocked',
              parent: u,
              child: vId,
              detail: `cross-source guard (${restrictingProv} -> ${vTrust.provider}) blocked privileged/mutating skill`,
            });
          }
          continue;
        }
        if (edgeReq) {
          edgeReq = false;
          diagnostics.push({
            code: 'compose_cross_source_downgraded',
            parent: u,
            child: vId,
            detail: `downgraded cross-source edge (${restrictingProv} -> ${vTrust.provider}) from required to optional`,
          });
        }
      }

      // Guard against same-ID cross-catalog record collision: if another catalog/doc record with
      // the exact same skill ID is already selected in this turn, fail safe as compose_ambiguous
      // rather than silently merging required_by onto an unrelated or untrusted record.
      const targetRecKey = `${target.c}:${target.doc}`;
      const existingBoundRec = boundRecordById.get(vId);
      if (existingBoundRec && existingBoundRec !== targetRecKey) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: 'compose_ambiguous' });
        continue;
      }

      const isIdUniqueInLoaded = (id: string): boolean => {
        let count = 0;
        for (let ci = 0; ci < loaded.length; ci++) {
          if (loaded[ci]!.ix.docOfId(id, check) >= 0) {
            if (++count > 1) return false;
          }
        }
        return count === 1;
      };
      const isProhibited = Boolean(opts.isProhibitedTarget?.(vMeta));
      const isPreloaded = isProhibited
        ? false
        : opts.preloadedMatch
          ? opts.preloadedMatch(target)
          : Boolean((preloaded?.has(vId) && isIdUniqueInLoaded(vId)) || (vCanon !== null && preloaded?.has(vCanon) && isIdUniqueInLoaded(vId)));
      // Explicit caller exclusion (excluding already-preloaded SessionStart pins, unless explicitly prohibited).
      if (!isPreloaded && (isProhibited || excluded.has(vId) || (vCanon !== null && excluded.has(vCanon)))) {
        unresolved.push({ from: u, rawRef: vCanon ?? vId, req: edgeReq, reason: 'compose_excluded' });
        continue;
      }

      if (vMeta.dep === 1) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: 'compose_deprecated', replacedBy: safeReplacedBy(vMeta, vTrust, target.catalog) });
        continue;
      }

      const edgeSections = !edgeAuthorNamesOnly && rawEdge.sec ? rawEdge.sec : undefined;
      const edgeRole = !edgeAuthorNamesOnly && rawEdge.role ? rawEdge.role : undefined;

      const existing = nodes.get(vId);
      if (existing) {
        if (existing.c !== target.c || existing.doc !== target.doc) {
          unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: 'compose_ambiguous' });
          continue;
        }
        // Already discovered at shortest depth <= uNode.depth + 1 (also captures back-edges from depth === maxDepth).
        uEdges.push({ from: u, to: vId, req: edgeReq, ...(edgeSections ? { sections: edgeSections } : {}), ...(edgeRole ? { role: edgeRole } : {}) });
        continue;
      }

      const nextDepth = uNode.depth + 1;
      if (nextDepth > config.maxDepth) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: 'compose_depth_capped' });
        continue;
      }
      if (nodes.size >= MAX_REACHABLE_NODES) {
        unresolved.push({ from: u, rawRef: vId, req: edgeReq, reason: 'compose_children_capped' });
        continue;
      }

      const nextGoverningTrust = !uNode.governingTrust.trusted ? uNode.governingTrust : !uNode.trust.trusted ? uNode.trust : vTrust;
      nodes.set(vId, { c: target.c, doc: target.doc, meta: vMeta, catalog: target.catalog, depth: nextDepth, trust: vTrust, governingTrust: nextGoverningTrust, preloaded: isPreloaded });
      queue.push(vId);
      uEdges.push({ from: u, to: vId, req: edgeReq, ...(edgeSections ? { sections: edgeSections } : {}), ...(edgeRole ? { role: edgeRole } : {}) });
    }
  }

  // Phase 2: Exact 3-color DFS cycle detection (WHITE=0, GRAY=1, BLACK=2).
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const seenCycles = new Set<string>();
  const dfs = (u: string) => {
    check();
    color.set(u, 1);
    stack.push(u);
    const edges = adj.get(u) ?? [];
    for (const e of edges) {
      const cv = color.get(e.to) ?? 0;
      if (cv === 1) {
        const start = stack.indexOf(e.to);
        const cycle = [...stack.slice(start), e.to];
        const key = cycle.join('->');
        if (!seenCycles.has(key)) {
          seenCycles.add(key);
          diagnostics.push({
            code: 'compose_cycle_broken',
            parent: rootId,
            cycle,
            fix: composeFixFor('compose_cycle_broken'),
          });
        }
      } else if (cv === 0) {
        dfs(e.to);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  dfs(rootId);

  // Phase 3: Monotone fixed-point effective-requiredness propagation (order-independent!).
  const effReq = new Map<string, boolean>([[rootId, true]]);
  let changed = true;
  while (changed) {
    check();
    changed = false;
    for (const [u, edges] of adj) {
      if (!effReq.get(u)) continue;
      for (const e of edges) {
        if (e.req && !effReq.get(e.to)) {
          effReq.set(e.to, true);
          changed = true;
        }
      }
    }
  }

  // Aggregate deterministic incoming sections, roles, and composed_for parents for each descendant.
  const secMap = new Map<string, Set<string>>();
  const reqRoleMap = new Map<string, string>();
  const optRoleMap = new Map<string, string>();
  const parentMap = new Map<string, Set<string>>();
  for (const [u, edges] of adj) {
    for (const e of edges) {
      if (e.to === rootId) continue;
      let pSet = parentMap.get(e.to);
      if (!pSet) { pSet = new Set<string>(); parentMap.set(e.to, pSet); }
      pSet.add(u);
      if (e.sections?.length) {
        let sSet = secMap.get(e.to);
        if (!sSet) { sSet = new Set<string>(); secMap.set(e.to, sSet); }
        for (const s of e.sections) sSet.add(s);
      }
      if (e.role) {
        if (effReq.get(u) && e.req) {
          if (!reqRoleMap.has(e.to)) reqRoleMap.set(e.to, e.role);
        } else if (!optRoleMap.has(e.to)) {
          optRoleMap.set(e.to, e.role);
        }
      }
    }
  }

  // Phase 4: Evaluate unresolved edges with effective requiredness.
  let permanentDefect: { code: ComposeDiagnosticCode; childLabel: string; fix: string } | null = null;
  let transientDeferral: { code: ComposeDiagnosticCode; childLabel: string; fix: string } | null = null;
  let hadOptionalOmitted = hadCrossSourceBlocked;

  for (const ue of unresolved) {
    const isReq = Boolean(effReq.get(ue.from)) && ue.req;
    if (ue.hidden) {
      const fix = composeFixFor(ue.reason);
      diagnostics.push({ code: ue.reason, parent: rootId, fix });
      if (isReq && !permanentDefect) {
        permanentDefect = { code: ue.reason, childLabel: 'unavailable_prerequisite', fix };
      } else if (!isReq) {
        hadOptionalOmitted = true;
      }
      continue;
    }
    if (isReq) {
      const fix = ue.reason === 'compose_host_shadowed'
        ? composeHostShadowedFix(ue.rawRef, { stockInstalled: ue.shadowStockInstalled, catalog: ue.shadowCatalog, cliPrefix: opts.rebuildCommandPrefix, parent: basePrimaryLine.id })
        : composeFixFor(ue.reason, ue.rawRef, ue.replacedBy);
      diagnostics.push({ code: ue.reason, parent: rootId, child: ue.rawRef, fix });
      if (PERMANENT_COMPOSE_DEFECTS.has(ue.reason)) {
        if (!permanentDefect) permanentDefect = { code: ue.reason, childLabel: ue.rawRef, fix };
      } else if (!transientDeferral) {
        transientDeferral = { code: ue.reason, childLabel: ue.rawRef, fix };
      }
    } else {
      hadOptionalOmitted = true;
      diagnostics.push({ code: 'compose_optional_dropped', parent: rootId, child: ue.rawRef, detail: ue.reason });
    }
  }

  const makeBlockedResult = (
    kind: 'incomplete_required' | 'deferred',
    info: { code: ComposeDiagnosticCode; childLabel: string; fix: string },
  ): SingleGroupExpansion => {
    const ann: IncompleteAnnotation = { childLabel: info.childLabel, reason: info.code, fix: info.fix, kind };
    const line: BlockLine = { ...basePrimaryLine, isComposedParent: true, incompleteRequired: ann };
    return {
      rootId,
      group: { primary: line, requiredChildren: [], optionalChildren: [], status: kind, explicit: cand.explicit },
      report: { primary: rootId, status: kind, required_children: [], optional_children: [], reason: info.code, fix: info.fix },
      diagnostics,
      children: [],
      legacyChildren,
      bodyTokensDelta: 0,
      admittedBodyIds: [],
      hadActivity: true,
    };
  };

  if (permanentDefect) return makeBlockedResult('incomplete_required', permanentDefect);
  if (transientDeferral) return makeBlockedResult('deferred', transientDeferral);

  // Phase 5: Sort non-preloaded descendants deterministically (depth ASC, id ASC) and apply fan-out + turn-wide unique body budget.
  const descendants = [...nodes.values()]
    .filter(n => n.meta.id !== rootId && !n.preloaded)
    .sort((a, b) => a.depth - b.depth || (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));

  const reqNodes = descendants.filter(n => effReq.get(n.meta.id) === true);
  const optNodes = descendants.filter(n => effReq.get(n.meta.id) !== true);

  if (reqNodes.length > config.maxChildren) {
    const excess = reqNodes[config.maxChildren]!.meta.id;
    const fix = composeFixFor('compose_children_capped');
    diagnostics.push({ code: 'compose_children_capped', parent: rootId, child: excess, fix });
    return makeBlockedResult('deferred', { code: 'compose_children_capped', childLabel: excess, fix });
  }

  // Per-primary-group unique body token check for { root, ...reqNodes }.
  // Evaluating required closure budget per primary group prevents a higher-ranked sibling primary
  // candidate from starving another composable primary whose own required closure fits within budget.
  // Only defer the parent when it actually has required dependencies; a large standalone skill
  // with only optional dependencies remains runnable with its optional children omitted if over budget.
  const reqNodesWithRoot = [nodes.get(rootId)!, ...reqNodes];
  let groupReqTokens = 0;
  const groupCharged = new Set<string>();
  for (const node of reqNodesWithRoot) {
    const id = node.meta.id;
    if (groupCharged.has(id)) continue;
    groupCharged.add(id);
    const { tokens, unknown } = skillTokenCost(node.meta);
    if (unknown) diagnostics.push({ code: 'compose_tok_unknown', parent: rootId, child: id });
    groupReqTokens += tokens;
  }

  if (reqNodes.length > 0 && groupReqTokens > config.skillTokenBudget) {
    const overChild = reqNodes[0]!.meta.id;
    const fix = composeFixFor('compose_required_budget_exceeded');
    diagnostics.push({ code: 'compose_required_budget_exceeded', parent: rootId, child: overChild, fix });
    return makeBlockedResult('deferred', { code: 'compose_required_budget_exceeded', childLabel: overChild, fix });
  }

  let groupRunningBody = groupReqTokens;
  // Track turn-wide deduplicated unique body tokens for compose.body_tokens_estimated reporting.
  let turnBodyDelta = 0;
  const turnCharged = new Set<string>(loadedBodyIds);
  const admittedBodyIds: string[] = [];
  for (const node of reqNodesWithRoot) {
    const id = node.meta.id;
    if (turnCharged.has(id)) continue;
    turnCharged.add(id);
    turnBodyDelta += skillTokenCost(node.meta).tokens;
    admittedBodyIds.push(id);
  }
  const admittedOpt: GraphNode[] = [];
  const admittedOptIds = new Set<string>();
  const admittedParents = new Set<string>([rootId, ...reqNodes.map(n => n.meta.id)]);
  for (const n of nodes.values()) if (n.preloaded) admittedParents.add(n.meta.id);

  const unresolvedReqFrom = new Set<string>(blockedRequiredFrom);
  for (const ue of unresolved) if (ue.req) unresolvedReqFrom.add(ue.from);

  // Compute the transitive required closure of an optional branch so an optional skill
  // is never suggested without its own required prerequisites.
  const requiredClosureOf = (startId: string): { branchNodes: GraphNode[]; broken: boolean } => {
    const visited = new Set<string>([startId]);
    const q: string[] = [startId];
    let broken = false;
    for (let i = 0; i < q.length; i++) {
      const cur = q[i]!;
      if (unresolvedReqFrom.has(cur)) broken = true;
      for (const e of adj.get(cur) ?? []) {
        if (!e.req) continue;
        if (!visited.has(e.to)) {
          visited.add(e.to);
          q.push(e.to);
        }
      }
    }
    const branchNodes: GraphNode[] = [];
    for (const id of visited) {
      if (id === rootId || effReq.get(id) === true || admittedOptIds.has(id)) continue;
      const n = nodes.get(id);
      if (!n || n.preloaded) continue;
      branchNodes.push(n);
    }
    branchNodes.sort((a, b) => a.depth - b.depth || (a.meta.id < b.meta.id ? -1 : a.meta.id > b.meta.id ? 1 : 0));
    return { branchNodes, broken };
  };

  for (const optNode of optNodes) {
    const id = optNode.meta.id;
    if (admittedOptIds.has(id)) continue;
    // Skip descendants whose only incoming parents were omitted optional branches.
    const parents = parentMap.get(id);
    if (parents && ![...parents].some(p => admittedParents.has(p))) continue;
    if (opts.allowOptionalChild && !opts.allowOptionalChild(optNode.meta, optNode.c, optNode.doc)) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: 'compose_optional_dropped', parent: rootId, child: id, detail: 'anti_trigger' });
      continue;
    }

    const { branchNodes, broken } = requiredClosureOf(id);
    if (broken) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: 'compose_optional_dropped', parent: rootId, child: id, detail: 'incomplete_optional_dependency' });
      continue;
    }
    if (reqNodes.length + admittedOpt.length + branchNodes.length > config.maxChildren) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: 'compose_optional_dropped', parent: rootId, child: id, detail: 'children_cap' });
      continue;
    }
    let branchDelta = 0;
    const branchNewGroupIds: string[] = [];
    const branchUnknowns: string[] = [];
    for (const bn of branchNodes) {
      const bid = bn.meta.id;
      if (groupCharged.has(bid)) continue;
      const { tokens, unknown } = skillTokenCost(bn.meta);
      if (unknown) branchUnknowns.push(bid);
      branchDelta += tokens;
      branchNewGroupIds.push(bid);
    }
    if (groupRunningBody + branchDelta > config.skillTokenBudget) {
      hadOptionalOmitted = true;
      diagnostics.push({ code: 'compose_optional_dropped', parent: rootId, child: id, detail: 'budget' });
      continue;
    }
    for (const uid of branchUnknowns) diagnostics.push({ code: 'compose_tok_unknown', parent: rootId, child: uid });
    for (const nid of branchNewGroupIds) groupCharged.add(nid);
    groupRunningBody += branchDelta;
    for (const bn of branchNodes) {
      const bid = bn.meta.id;
      if (!turnCharged.has(bid)) {
        turnCharged.add(bid);
        turnBodyDelta += skillTokenCost(bn.meta).tokens;
        admittedBodyIds.push(bid);
      }
      admittedOpt.push(bn);
      admittedOptIds.add(bid);
      admittedParents.add(bid);
    }
  }

  const toChildMeta = (node: GraphNode, mode: 'required' | 'optional'): ExpandedChildMeta => {
    const secs = secMap.get(node.meta.id);
    const sortedSecs = secs?.size ? [...secs].sort() : undefined;
    const role = mode === 'required' ? (reqRoleMap.get(node.meta.id) ?? optRoleMap.get(node.meta.id)) : (optRoleMap.get(node.meta.id) ?? reqRoleMap.get(node.meta.id));
    const parents = [...(parentMap.get(node.meta.id) ?? new Set([rootId]))].sort();
    return {
      c: node.c,
      doc: node.doc,
      meta: node.meta,
      catalog: node.catalog.name,
      mode,
      composedFor: parents,
      ...(sortedSecs ? { sections: sortedSecs } : {}),
      ...(role ? { role } : {}),
      depth: node.depth,
    };
  };

  // Track immediate required parents among admitted nodes so a required prerequisite
  // of an optional branch renders as required_by: "<branch>" rather than optional_for: "<root>".
  const admittedReqParents = new Map<string, string[]>();
  for (const [u, edges] of adj) {
    if (!admittedParents.has(u)) continue;
    for (const e of edges) {
      if (!e.req || e.to === rootId) continue;
      let list = admittedReqParents.get(e.to);
      if (!list) { list = []; admittedReqParents.set(e.to, list); }
      if (!list.includes(u)) list.push(u);
    }
  }
  for (const list of admittedReqParents.values()) list.sort();

  const toChildLine = (cm: ExpandedChildMeta): BlockLine => {
    const childNamesOnly = rootNamesOnly || loaded[cm.c]!.receipt.catalog.hints === 'names_only';
    const dispChildId = displayPluginSkillId(cm.meta);
    const compactDep = Boolean(depLast && (depLast[cm.meta.id] !== undefined || depLast[dispChildId] !== undefined));
    const optReqParents = cm.mode === 'optional' ? admittedReqParents.get(cm.meta.id) : undefined;
    const renderMode: 'required' | 'optional' = optReqParents?.length ? 'required' : cm.mode;
    const renderBy: string[] = (optReqParents?.length ? optReqParents : [rootId]).map(pid => {
      const n = nodes.get(pid);
      return n ? displayPluginSkillId(n.meta) : pid;
    });
    const cLesDec = lessonDec(cm.c, cm.doc);
    const cIsLes = cLesDec.allow && cLesDec.isLesson;
    const cVaulted = cIsLes && cLesDec.vaulted;
    return {
      id: dispChildId,
      name: cm.meta.name,
      summary: cm.meta.summary,
      ...(!cVaulted && cm.meta.path ? { path: cm.meta.path } : {}),
      ...(cIsLes ? { rev: cLesDec.rev, ...(cVaulted ? { vaulted: true } : {}) } : {}),
      namesOnly: childNamesOnly,
      composedBy: renderBy,
      composeMode: renderMode,
      ...(cm.sections && !childNamesOnly ? { sections: cm.sections } : {}),
      ...(cm.role && !childNamesOnly ? { role: cm.role } : {}),
      ...(!childNamesOnly && cm.meta.hdocs?.length ? { hardeningDocs: cm.meta.hdocs } : {}),
      ...(compactDep ? { compactDep: true } : {}),
      recordKey: `${cm.c}:${cm.doc}`,
    };
  };

  const reqChildrenMeta = reqNodes.map(n => toChildMeta(n, 'required'));
  const optChildrenMeta = admittedOpt.map(n => toChildMeta(n, 'optional'));
  const status: ComposeGroupStatus = hadOptionalOmitted ? 'optional_omitted' : 'runnable';
  const primaryLine: BlockLine = { ...basePrimaryLine, isComposedParent: reqChildrenMeta.length > 0 || optChildrenMeta.length > 0 };

  return {
    rootId,
    group: {
      primary: primaryLine,
      requiredChildren: reqChildrenMeta.map(toChildLine),
      optionalChildren: optChildrenMeta.map(toChildLine),
      status,
      explicit: cand.explicit,
    },
    report: {
      primary: rootId,
      status,
      required_children: reqChildrenMeta.map(c => c.meta.id),
      optional_children: optChildrenMeta.map(c => c.meta.id),
    },
    diagnostics,
    children: [...reqChildrenMeta, ...optChildrenMeta],
    legacyChildren,
    bodyTokensDelta: turnBodyDelta,
    admittedBodyIds,
    hadActivity: true,
  };
}

/**
 * Expand all picked primary candidates into atomic BlockGroups.
 * Fail-safe per primary: on traversal deadline timeout or internal error,
 * withholds the unresolved group (never emitting a normal-looking runnable
 * parent) while preserving already-resolved independent groups.
 */
export function expandComposedSkills(opts: ExpandComposeOptions): ExpandComposeResult {
  const groups: BlockGroup[] = [];
  const groupReports: ComposeGroupReport[] = [];
  const diagnostics: ComposeDiagnostic[] = [];
  const childMetaById = new Map<string, ExpandedChildMeta>();
  const legacyChildren: { c: number; parent: string }[] = [];
  const loadedBodyIds = new Set<string>();
  const boundRecordById = new Map<string, string>();
  for (const cand of opts.picked) {
    const m = opts.loaded[cand.c]!.ix.meta(cand.doc);
    if (!boundRecordById.has(m.id)) boundRecordById.set(m.id, `${cand.c}:${cand.doc}`);
  }
  let bodyTokensEstimated = 0;
  let hadComposeActivity = false;
  let timedOut = false;
  let error: ExpandComposeResult['error'];

  for (const cand of opts.picked) {
    const rootMeta = opts.loaded[cand.c]!.ix.meta(cand.doc);
    const rootId = rootMeta.id;
    const hasCmp = Boolean(rootMeta.cmp?.length);
    if (timedOut && hasCmp) {
      // Deadline already expired: withhold remaining composable groups safely.
      groupReports.push({ primary: rootId, status: 'deferred', required_children: [], optional_children: [], reason: 'compose_deadline', fix: composeFixFor('compose_deadline'), withheld: true });
      hadComposeActivity = true;
      continue;
    }
    try {
      const res = expandSinglePrimary(cand, opts, loadedBodyIds, boundRecordById);
      if (res.hadActivity) hadComposeActivity = true;
      if (res.group) groups.push(res.group);
      groupReports.push(res.report);
      diagnostics.push(...res.diagnostics);
      if (res.legacyChildren.length) legacyChildren.push(...res.legacyChildren);
      for (const id of res.admittedBodyIds) loadedBodyIds.add(id);
      bodyTokensEstimated += res.bodyTokensDelta;
      for (const cm of res.children) {
        if (!boundRecordById.has(cm.meta.id)) boundRecordById.set(cm.meta.id, `${cm.c}:${cm.doc}`);
        const existing = childMetaById.get(cm.meta.id);
        if (!existing) {
          childMetaById.set(cm.meta.id, { ...cm, composedFor: [...cm.composedFor], ...(cm.sections ? { sections: [...cm.sections] } : {}) });
        } else {
          if (cm.mode === 'required') existing.mode = 'required';
          const parents = new Set([...existing.composedFor, ...cm.composedFor]);
          existing.composedFor = [...parents].sort();
          if (cm.sections?.length) {
            const secs = new Set([...(existing.sections ?? []), ...cm.sections]);
            existing.sections = [...secs].sort();
          }
          if (cm.role && !existing.role) existing.role = cm.role;
          if (cm.depth < existing.depth) existing.depth = cm.depth;
        }
      }
    } catch (e) {
      hadComposeActivity = true;
      const isTimeout = e instanceof ResolverError && e.code === 'skill_resolve_timeout';
      const code: 'compose_deadline' | 'compose_internal' = isTimeout ? 'compose_deadline' : 'compose_internal';
      if (isTimeout) timedOut = true;
      else opts.onInternalError?.(e);
      const fix = composeFixFor(code);
      const msg = isTimeout ? 'Composition traversal exceeded the turn deadline; unresolved group withheld.' : 'Composition traversal failed unexpectedly; unresolved group withheld.';
      error ??= { code, message: msg };
      diagnostics.push({ code, parent: rootId, fix });
      // Withhold the unresolved group from runnable lines while preserving independent groups.
      groupReports.push({ primary: rootId, status: isTimeout ? 'deferred' : 'incomplete_required', required_children: [], optional_children: [], reason: code, fix, withheld: true });
    }
  }

  return { groups, groupReports, diagnostics, childMetaById, legacyChildren, bodyTokensEstimated, hadComposeActivity, timedOut, ...(error ? { error } : {}) };
}

export interface PromoteComposingParentsOptions<T extends { c: number; doc: number; ratio: number; explicit: boolean }> {
  loaded: readonly ComposeCatalogView[];
  picked: T[];
  config?: ComposeSettings;
  harness?: string;
  others: boolean;
  excluded: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  hostShadowed?: ReadonlySet<string>;
  hostShadowedReasons?: Readonly<Record<string, HostShadowedReason>>;
  rebuildCommandPrefix?: readonly string[];
  preloaded?: ReadonlySet<string>;
  isProhibitedTarget?: (meta: SkillMeta) => boolean;
  namesOnly?: boolean;
  depLast?: Readonly<Record<string, number>>;
  check: () => void;
  onInternalError?: (err: unknown) => void;
  isDisabledPluginDoc?: (c: number, doc: number) => boolean;
  lessonDecisionOf?: (c: number, doc: number) => LessonBoundaryDecision;
  minRatioFrac?: number;
}

const DEFAULT_PROMOTE_COMPOSE_CONFIG: ComposeSettings = {
  maxDepth: COMPOSE_MAX_DEPTH_DEFAULT,
  maxChildren: COMPOSE_MAX_CHILDREN_DEFAULT,
  skillTokenBudget: COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  disabled: false,
  explicitlyDisabled: false,
  invalid: null,
};

/**
 * Promote a matched composing parent above a matched required leaf helper when
 * both appear in `picked`, keeping the parent-led composed group first:
 * - Never demotes an explicitly named child (`child.explicit === true`).
 * - Never lets an untrusted (project/followed) parent promote above a trusted child.
 * - Requires parent ratio >= minRatioFrac * child ratio (default 0.6) unless parent is explicit.
 * - Uses `expandSinglePrimary` directly so depth, child-count, body-token budget, trust,
 *   audience, and disabled-plugin rules match `expandComposedSkills` exactly — a deferred
 *   or incomplete parent never displaces a healthy runnable helper.
 * - Drops all cycles (including 3+-node cycles) so ordering stays strictly acyclic and deterministic.
 */
export function promoteComposingParents<T extends { c: number; doc: number; ratio: number; explicit: boolean }>(
  opts: PromoteComposingParentsOptions<T>,
): void {
  const { loaded, picked, harness, others, excluded, hidden, check, isDisabledPluginDoc } = opts;
  const config = opts.config ?? DEFAULT_PROMOTE_COMPOSE_CONFIG;
  if (config.disabled) return;
  const minRatioFrac = opts.minRatioFrac ?? COMPOSE_PARENT_PROMOTE_MIN_RATIO_FRAC;
  const n = picked.length;
  if (n < 2) return;

  const keyOf = (c: number, doc: number) => `${c}:${doc}`;
  const indexByKey = new Map<string, number>();
  const boundRecordById = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    const cand = picked[i]!;
    const k = keyOf(cand.c, cand.doc);
    indexByKey.set(k, i);
    const m = loaded[cand.c]!.ix.meta(cand.doc);
    if (!boundRecordById.has(m.id)) boundRecordById.set(m.id, k);
  }

  const expandOpts: ExpandComposeOptions = {
    loaded,
    picked: picked.map(p => ({ c: p.c, doc: p.doc, id: loaded[p.c]!.ix.meta(p.doc).id, explicit: p.explicit })),
    config,
    harness,
    others,
    excluded,
    hidden,
    hostShadowed: opts.hostShadowed,
    hostShadowedReasons: opts.hostShadowedReasons,
    rebuildCommandPrefix: opts.rebuildCommandPrefix,
    preloaded: opts.preloaded,
    ...(opts.isProhibitedTarget ? { isProhibitedTarget: opts.isProhibitedTarget } : {}),
    namesOnly: Boolean(opts.namesOnly),
    depLast: opts.depLast,
    check,
    isDisabledPluginDoc,
    ...(opts.lessonDecisionOf ? { lessonDecisionOf: opts.lessonDecisionOf } : {}),
  };
  const emptyBodyIds = new Set<string>();

  // rawPrecedes[p] holds indices h where runnable parent p qualifies to precede helper h.
  const rawPrecedes: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  let anyEdge = false;

  for (let p = 0; p < n; p++) {
    const candP = picked[p]!;
    const catP = loaded[candP.c]!;
    const metaP = catP.ix.meta(candP.doc);
    if (!metaP.cmp?.some(e => e.req === 1)) continue;

    let single: SingleGroupExpansion;
    try {
      single = expandSinglePrimary(
        { c: candP.c, doc: candP.doc, id: metaP.id, explicit: candP.explicit },
        expandOpts,
        emptyBodyIds,
        boundRecordById,
      );
    } catch (e) {
      if (e instanceof ResolverError && e.code === 'skill_resolve_timeout') throw e;
      opts.onInternalError?.(e);
      continue;
    }
    if (!single.group || (single.group.status !== 'runnable' && single.group.status !== 'optional_omitted')) continue;

    const rootTrust = classifySkillTrust(metaP, catP);
    for (const ch of single.children) {
      if (ch.mode !== 'required') continue;
      const h = indexByKey.get(keyOf(ch.c, ch.doc));
      if (h === undefined || h === p) continue;
      const candH = picked[h]!;
      if (candH.explicit) continue;
      const childTrust = classifySkillTrust(ch.meta, loaded[ch.c]!);
      if (!rootTrust.trusted && childTrust.trusted) continue;
      if (!candP.explicit && !(candH.ratio > 0 && candP.ratio >= minRatioFrac * candH.ratio)) continue;
      rawPrecedes[p]!.add(h);
      anyEdge = true;
    }
  }

  if (!anyEdge) return;

  // Build strictly acyclic precedence map, dropping mutual pairs and any edge that would close a longer cycle.
  const precedes = new Map<T, Set<T>>();
  const canReach = (from: T, target: T): boolean => {
    const stack: T[] = [from];
    const seen = new Set<T>([from]);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === target) return true;
      for (const nxt of precedes.get(cur) ?? []) {
        if (!seen.has(nxt)) { seen.add(nxt); stack.push(nxt); }
      }
    }
    return false;
  };
  for (let p = 0; p < n; p++) {
    for (const h of rawPrecedes[p]!) {
      if (rawPrecedes[h]!.has(p)) continue;
      const from = picked[p]!;
      const to = picked[h]!;
      if (canReach(to, from)) continue;
      let s = precedes.get(from);
      if (!s) { s = new Set<T>(); precedes.set(from, s); }
      s.add(to);
    }
  }
  if (precedes.size === 0) return;

  // Stable bounded promotion passes: pull later promoting parents immediately before
  // the earliest helper they must precede, preserving relative score order among parents.
  for (let pass = 0; pass < n; pass++) {
    let moved = false;
    for (let i = 0; i < picked.length; i++) {
      const target = picked[i]!;
      const promoters: T[] = [];
      for (let j = i + 1; j < picked.length; j++) {
        const cand = picked[j]!;
        if (precedes.get(cand)?.has(target)) promoters.push(cand);
      }
      if (promoters.length === 0) continue;
      const promoSet = new Set(promoters);
      const next: T[] = [];
      for (let k = 0; k < i; k++) next.push(picked[k]!);
      for (const pr of promoters) next.push(pr);
      for (let k = i; k < picked.length; k++) {
        if (!promoSet.has(picked[k]!)) next.push(picked[k]!);
      }
      picked.splice(0, picked.length, ...next);
      moved = true;
      break;
    }
    if (!moved) break;
  }
}

/**
 * Check if a skill's on-disk SKILL.md frontmatter declares `composes:` while
 * its built catalog lacks `receipt.catalog.composes === 1` (cached per IndexReader doc).
 */
export function hasDiskComposesOnLegacyIndex(catalog: ComposeCatalogView, doc: number): boolean {
  if (catalog.receipt.catalog.composes === 1) return false;
  const cached = catalog.ix.diskComposesCache.get(doc);
  if (cached !== undefined) return cached;
  const meta = catalog.ix.meta(doc);
  let found = false;
  if (!meta.cmp && meta.path) {
    try {
      // Use nonblocking regular-file read so a FIFO can never hang the turn,
      // and parse frontmatter cleanly so composes: [] or nested keys never loop stale.
      const head = readHeadRegular(meta.path, SKILL_PROBE_CAP_BYTES);
      if (head?.bytes.includes('composes')) {
        const parsed = parseSkillDoc(head.bytes.toString('utf8'));
        found = Boolean(parsed.composes?.length || parsed.composesProblems?.length);
      }
    } catch { /* unreadable, FIFO, or missing file on disk: treat as absent */ }
  }
  catalog.ix.diskComposesCache.set(doc, found);
  return found;
}

/** Format rebuild command for a catalog receipt (includes `--from-json -` hint for stdin JSON catalogs). */
export function catalogRebuildCommand(receipt: BuildReceipt, prefix?: readonly string[]): string {
  if (receipt.build.rebuild_argv?.length) return receipt.build.rebuild_argv.map(shellQuote).join(' ');
  if (receipt.catalog.source?.kind === 'json' && receipt.catalog.source.stdin === true) {
    if (receipt.build.args?.length && receipt.build.args.includes('--from-json')) {
      return receipt.build.args.map(shellQuote).join(' ');
    }
    return `${formatCliPrefix(prefix)}skills index build --catalog ${shellQuote(receipt.catalog.name)} --from-json -`;
  }
  return `${formatCliPrefix(prefix)}skills index build --catalog ${shellQuote(receipt.catalog.name)}`;
}

/** Diagnostic helper for CLI tools inspecting a legacy index built without composition metadata. */
export function diagnoseLegacyComposeIndex(receipt: BuildReceipt, prefix?: readonly string[]): ComposeDiagnostic | null {
  if (receipt.catalog.composes === 1) return null;
  const cmd = catalogRebuildCommand(receipt, prefix);
  return {
    code: 'composes_unsupported_by_index',
    catalog: receipt.catalog.name,
    fix: composeFixFor('composes_unsupported_by_index', undefined, cmd),
  };
}

export interface ClaudeActivationEvent {
  id?: string;
  file_path?: string;
  session_id?: string;
  cwd?: string;
  agent_id?: string;
}

export interface ClaudeActivationOptions {
  configFile: string;
  catalogs?: string[];
  pathRouted?: boolean;
  followRoutingAllowed?: boolean;
  shadow?: boolean;
  audience?: 'owner' | 'others';
  env?: NodeJS.ProcessEnv;
  deadlineMs?: number;
  /** Atomically reserve session budget under the session lock before returning a deliverable block. */
  reserve?: boolean;
  /** Claude Code plugins disabled in effective user/project/local/managed settings. */
  disabledClaudePlugins?: readonly string[];
  /** Stock skill slugs shadowed by personal folders in this host. */
  hostShadowed?: readonly string[] | ReadonlySet<string>;
  /** Per-skill shadowing metadata (catalog + whether stock copy is installed). */
  hostShadowedReasons?: Readonly<Record<string, HostShadowedReason>>;
  /** Host CLI prefix for runnable rebuild hints (defaults to ['gskills']). */
  rebuildCommandPrefix?: readonly string[];
  /** Trusted host-derived caller scope for fail-closed lesson boundary checks. */
  callerScope?: CallerScope;
  /** Optional pre-loaded revocation snapshot. */
  revocations?: RevocationSnapshot;
  /** Test/fault-injection hook invoked before expansion. */
  beforeExpand?: (skillId: string) => void;
}

export interface ClaudeActivationResult {
  block: string;
  tokens: number;
  skipped?: string;
  diagnostics: ComposeDiagnostic[];
  error?: { code: 'compose_deadline' | 'compose_internal'; message: string };
  /** Commit activated worker-context tracking and spent tokens (call only after delivery). */
  commit(): Promise<boolean>;
  /** Refund reserved tokens if stdout delivery fails after reserve: true. */
  rollback?: () => Promise<void>;
}

function projectCatalogNameForClaude(cwd: string, userHome: string): string | null {
  try {
    const real = realpathSync(cwd);
    const user = (() => { try { return realpathSync(userHome); } catch { return userHome; } })();
    if (real === user) return null;
    if (!existsSync(join(real, '.claude', 'skills'))) return null;
    return `claude-code-project-${createHash('sha256').update(real).digest('hex').slice(0, 16)}`;
  } catch { return null; }
}

/**
 * Resolve ultra-terse pointer-only `<composed_skills>` context (~50 tok) for
 * Claude Code `PostToolUse:Skill`. Enforces followRoutingAllowed, effective
 * enablement, shadow, session_token_budget, and global compose_max_depth: 0
 * before emitting any output. Skips a child ONLY when that child was actually
 * activated in the same worker context (`session_id` + optional `agent_id`),
 * never merely surfaced.
 */
export async function resolveClaudeSkillActivation(
  stateRoot: string,
  event: ClaudeActivationEvent,
  opts: ClaudeActivationOptions,
): Promise<ClaudeActivationResult> {
  const t0 = performance.now();
  const noop = async () => false;
  const silent = (skipped: string, diagnostics: ComposeDiagnostic[] = []): ClaudeActivationResult => ({
    block: '', tokens: 0, skipped, diagnostics, commit: noop,
  });

  if (opts.followRoutingAllowed === false) return silent('follow_routing_blocked');
  const env = opts.env ?? process.env;
  const lane = await readLaneSettings(opts.configFile, env);
  if (lane.state !== 'ok' || !lane.enabled || !lane.harnesses.includes('claude-code')) {
    return silent('effective_disabled');
  }
  if (opts.shadow === true || lane.section.shadow === true) return silent('shadow');

  let settings;
  try {
    settings = readResolverSettings(opts.configFile, env, undefined, 'claude-code');
  } catch {
    return silent('config_invalid');
  }
  if (settings.compose.disabled) return silent('compose_disabled');
  if (settings.sessionTokenBudget === 0) return silent('budget_exhausted');

  const key = event.session_id ? sessionKey('on', 'claude-code', event.session_id) : null;
  const state: SessionState = key ? loadSession(stateRoot, key) : freshState();
  const remaining = Math.max(0, settings.sessionTokenBudget - state.spent);
  if (remaining <= 0) return silent('budget_exhausted');

  const workerCtx = event.agent_id ? `agent:${event.agent_id}` : 'main';
  const alreadyActivated = new Set<string>(state.activated?.[workerCtx] ?? []);

  const candidateCatalogs = opts.catalogs
    ? [...opts.catalogs]
    : opts.pathRouted
      ? ['claude-code-user']
      : ['claude-code-user', CLAUDE_PLUGINS_CATALOG];
  const projectRoot = env.CLAUDE_PROJECT_DIR?.trim() || event.cwd;
  if (!opts.catalogs && projectRoot) {
    const proj = projectCatalogNameForClaude(projectRoot, env.HOME || env.USERPROFILE || '');
    if (proj) candidateCatalogs.push(proj);
  }

  const opened: ComposeCatalogView[] = [];
  const check = opts.deadlineMs === undefined ? () => {} : () => {
    if (performance.now() - t0 > opts.deadlineMs!) {
      throw new ResolverError('skill_resolve_timeout', 'Activation composition timed out.', { suggestion: 'Check index size.' });
    }
  };

  const stampStaleActivation = (c: ComposeCatalogView, reason: string) => {
    if (!settings.autoRebuild || !c.receipt.build?.rebuild_argv) return;
    const stamp = catalogFile(stateRoot, c.name, 'stale.stamp');
    if (!existsSync(stamp)) {
      try { writeFileAtomic(stamp, `${JSON.stringify({ reason })}\n`); } catch { /* best-effort stamp */ }
    }
  };

  try {
    for (const name of candidateCatalogs) {
      const initial = readReceipt(stateRoot, name);
      if (!initial) continue;
      const indexPath = catalogFile(stateRoot, name, 'index.bin');
      let consistent: ComposeCatalogView | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const r1 = attempt === 0 ? initial : readReceipt(stateRoot, name);
        if (!r1) break;
        let ix: IndexReader;
        try {
          ix = IndexReader.openMeta(indexPath);
        } catch {
          continue;
        }
        let dig: { size: number; sha256: string } | null = null;
        try { dig = ix.fileDigest(); } catch { dig = null; }
        const r2 = readReceipt(stateRoot, name);
        if (
          dig
          && r2
          && r1.build.generation === r2.build.generation
          && r1.catalog.catalog_hash === r2.catalog.catalog_hash
          && r1.index.index_hash === r2.index.index_hash
          && ix.n === r2.catalog.skill_count
          && dig.size === r2.index.size
          && dig.sha256 === r2.index.index_hash
        ) {
          consistent = { name, receipt: r2, ix };
          break;
        }
        ix.close();
      }
      if (!consistent) return silent('withheld');
      opened.push(consistent);
    }
    if (opened.length === 0) return silent('no_catalog');

    const others = opts.audience === 'others';
    // Match prompt resolver fail-closed audience guard: refuse non-owner activation on pre-audience catalogs.
    if (others) {
      const unrecorded = opened.filter(c => c.receipt.catalog.audiences !== 1);
      if (unrecorded.length > 0) {
        for (const c of unrecorded) stampStaleActivation(c, 'audiences_missing');
        return silent('withheld');
      }
    }

    const activationRecordToken = (target: { catalog: ComposeCatalogView; doc: number; meta: SkillMeta }): string => {
      const gen = target.catalog.receipt.build.generation ?? 0;
      const key = JSON.stringify([
        target.catalog.name,
        target.catalog.receipt.catalog.catalog_hash,
        gen,
        target.doc,
        target.meta.id,
        target.meta.path ?? '',
      ]);
      return `rec:${createHash('sha256').update(key).digest('hex')}`;
    };

    // Enforce effective Claude Code disabled-plugin settings on both activated parents
    // and expanded composed prerequisites.
    const claudePluginCat = opened.find(c => c.receipt.catalog.source.kind === 'claude_plugins');
    const effectiveDisabledPlugins = opts.disabledClaudePlugins
      ?? (claudePluginCat
        ? readDisabledClaudePlugins(projectRoot ?? '', {
            claudeDir: claudePluginCat.receipt.catalog.source.claude_dir ?? join(env.HOME || env.USERPROFILE || homedir(), '.claude'),
            userHome: env.HOME || env.USERPROFILE || homedir(),
            managedSettingsPath: env.CLAUDE_MANAGED_SETTINGS_PATH === '' ? null : env.CLAUDE_MANAGED_SETTINGS_PATH,
          })
        : []);
    const isDisabledPluginDoc = createDisabledClaudePluginChecker(opened, effectiveDisabledPlugins);

    // Locate activated skill by exact id, else gsk:<id> when invoked with bare slug.
    // If multiple catalogs hold event.id without exact path identity (e.g. untrusted shadowing trusted),
    // fail closed rather than binding or crediting a shadowed record.
    const findAllExact = (id: string): BoundTarget[] => {
      const hits: BoundTarget[] = [];
      for (let c = 0; c < opened.length; c++) {
        const catalog = opened[c]!;
        const doc = findLiveDocInCatalog(catalog, c, id, isDisabledPluginDoc, check);
        if (doc >= 0) hits.push({ c, doc, meta: catalog.ix.meta(doc), catalog });
      }
      return hits;
    };
    const findAllByPath = (rawPath: string): BoundTarget[] => {
      let trimmed = rawPath.trim();
      if (!trimmed) return [];
      const userHome = env.HOME || env.USERPROFILE || homedir();
      if (trimmed === '~') trimmed = userHome;
      else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) trimmed = join(userHome, trimmed.slice(2));
      let absPath: string;
      if (isAbsolute(trimmed)) absPath = resolve(trimmed);
      else if (event.cwd) absPath = resolve(event.cwd, trimmed);
      else return [];
      let realTarget: string;
      try {
        realTarget = realpathSync(absPath);
        if (!statSync(realTarget).isFile()) return [];
      } catch {
        return [];
      }
      const hits: BoundTarget[] = [];
      for (let c = 0; c < opened.length; c++) {
        const catalog = opened[c]!;
        for (let doc = 0; doc < catalog.ix.n; doc++) {
          if ((doc & 63) === 0) check();
          if (isDisabledPluginDoc?.(c, doc)) continue;
          if (isShadowedByLivePluginSibling(catalog, c, doc, isDisabledPluginDoc, check)) continue;
          const meta = catalog.ix.meta(doc);
          if (!meta.path) continue;
          try {
            if (realpathSync(meta.path) === realTarget) {
              hits.push({ c, doc, meta, catalog });
              break;
            }
          } catch { /* missing skill path on disk */ }
        }
      }
      return hits;
    };
    const hostShadowedSet = expandStockSkillIds(opts.hostShadowed);
    const isTargetTrustedHostShadowed = (t: BoundTarget): boolean =>
      isTrustedHostShadowedSkill(t.meta, t.catalog, hostShadowedSet);
    let exactMatches: BoundTarget[] = [];
    if (event.id) {
      exactMatches = findAllExact(event.id);
      if (exactMatches.length === 0 && !event.id.includes(':')) {
        exactMatches = findAllExact(`gsk:${event.id}`);
      }
      if (exactMatches.length > 1 && hostShadowedSet.size) {
        const liveMatches = exactMatches.filter(t => !isTargetTrustedHostShadowed(t));
        if (liveMatches.length > 0) exactMatches = liveMatches;
      }
    } else if (event.file_path) {
      exactMatches = findAllByPath(event.file_path);
    }
    if (exactMatches.length > 1) return silent('ambiguous_activation');
    const found: BoundTarget | null = exactMatches[0] ?? null;
    // Store exact catalog/generation/doc identity rather than bare names so a prior activation
    // from another catalog, stale generation, or legacy name-only entry never suppresses a prerequisite.
    const activatedIds = found ? [activationRecordToken(found)] : [];
    const recordCommit = (tokens: number) => async () =>
      key ? commitSession(stateRoot, key, { tokens, suggested: [], resuggested: [], activated: { ctx: workerCtx, ids: activatedIds }, activationOnly: true, reset: false }) : false;
    const finalizeBlock = async (block: string, tokens: number, diagnostics: ComposeDiagnostic[]): Promise<ClaudeActivationResult> => {
      if (opts.reserve) {
        if (!key) return silent('no_session', diagnostics);
        const res = await reserveActivationSession(stateRoot, key, {
          tokens,
          budget: settings.sessionTokenBudget,
          ctx: workerCtx,
          ids: activatedIds,
        });
        if (!res.ok) return silent('budget_exhausted', diagnostics);
        return { block, tokens, diagnostics, commit: async () => true, rollback: res.rollback };
      }
      return { block, tokens, diagnostics, commit: recordCommit(tokens) };
    };
    const effectiveCallerScope = opts.callerScope ?? resolveCallerScopeForWorkspace(stateRoot, projectRoot || event.cwd || '', { env }).scope;
    let revocationsSnap: RevocationSnapshot | undefined = opts.revocations;
    const getActivationRevocations = (): RevocationSnapshot => {
      if (!revocationsSnap) {
        revocationsSnap = loadRevocationStore(stateRoot, {
          path: effectiveCallerScope.revocations_path,
          maxAgeS: effectiveCallerScope.revocations_max_age_s,
          authorityId: effectiveCallerScope.authority_id,
        });
      }
      return revocationsSnap;
    };
    const activationLessonDecisionOf = (c: number, doc: number): LessonBoundaryDecision => {
      const m = opened[c]!.ix.meta(doc);
      if (!m.les) return { allow: true, isLesson: false };
      return evaluateLessonBoundary(m, {
        callerScope: effectiveCallerScope,
        audience: opts.audience,
        revocations: getActivationRevocations(),
        receipt: opened[c]!.receipt,
        env,
      });
    };
    if (found && ((others && found.meta.aud === 1) || !activationLessonDecisionOf(found.c, found.doc).allow)) {
      return { block: '', tokens: 0, skipped: 'withheld', diagnostics: [], commit: noop };
    }
    if (found && isTargetTrustedHostShadowed(found)) {
      return { block: '', tokens: 0, skipped: others ? 'withheld' : 'host_shadowed', diagnostics: [], commit: noop };
    }
    if (!found || !found.meta.cmp?.length) {
      return { block: '', tokens: 0, skipped: 'no_composes', diagnostics: [], commit: recordCommit(0) };
    }
    const exp = expandComposedSkills({
      loaded: opened,
      picked: [{ c: found.c, doc: found.doc, id: found.meta.id, explicit: true }],
      config: settings.compose,
      harness: 'claude-code',
      others,
      excluded: new Set(),
      ...(hostShadowedSet.size ? { hostShadowed: hostShadowedSet } : {}),
      ...(opts.hostShadowedReasons ? { hostShadowedReasons: opts.hostShadowedReasons } : {}),
      ...(opts.rebuildCommandPrefix ? { rebuildCommandPrefix: opts.rebuildCommandPrefix } : {}),
      preloadedMatch: (target) => alreadyActivated.has(activationRecordToken(target)),
      namesOnly: found.catalog.receipt.catalog.hints === 'names_only',
      check,
      ...(isDisabledPluginDoc ? { isDisabledPluginDoc } : {}),
      lessonDecisionOf: activationLessonDecisionOf,
      beforeExpandPrimary: opts.beforeExpand,
    });

    if (exp.legacyChildren.length > 0) {
      for (const lc of exp.legacyChildren) stampStaleActivation(opened[lc.c]!, 'composes_missing');
    }

    if (exp.error) {
      const failBlock = [
        `<composed_skills parent=${quoted(found.meta.id)}>`,
        `Composition check failed (${exp.error.code}). Do not execute normative steps of this skill until its required dependencies are verified.`,
        '</composed_skills>',
      ].join('\n');
      const tokens = estimateTokens(failBlock);
      return {
        block: tokens <= Math.min(BLOCK_TOKEN_CAP, remaining) ? failBlock : '',
        tokens: tokens <= Math.min(BLOCK_TOKEN_CAP, remaining) ? tokens : 0,
        diagnostics: exp.diagnostics,
        error: exp.error,
        // Zero session commit on timeout/error.
        commit: noop,
      };
    }

    const grp = exp.groups[0];
    if (!grp) return { block: '', tokens: 0, skipped: 'withheld', diagnostics: exp.diagnostics, commit: noop };

    // Incomplete or deferred required dependency: surface guard without disclosing hidden owner IDs.
    if (grp.primary.incompleteRequired) {
      const inc = grp.primary.incompleteRequired;
      const label = inc.kind === 'deferred' ? 'Deferred required dependency' : 'Incomplete required dependency';
      const guardBlock = [
        `<composed_skills parent=${quoted(found.meta.id)}>`,
        `${label}: ${quoted(inc.childLabel)} reason: ${quoted(inc.reason)} fix: ${quoted(inc.fix)}`,
        'Do not execute normative steps of this skill until its required dependency is loaded or installed.',
        '</composed_skills>',
      ].join('\n');
      const tokens = estimateTokens(guardBlock);
      if (tokens > Math.min(BLOCK_TOKEN_CAP, remaining)) return silent('budget_exhausted', exp.diagnostics);
      return await finalizeBlock(guardBlock, tokens, exp.diagnostics);
    }

    // Already-activated records matching exact catalog/generation/doc identity were excluded via preloadedMatch.
    const unactivated = grp.requiredChildren;
    if (unactivated.length === 0) {
      return { block: '', tokens: 0, skipped: 'already_activated', diagnostics: exp.diagnostics, commit: recordCommit(0) };
    }

    const formatPtr = (c: BlockLine, compact: boolean): string => {
      const revPart = c.rev ? ` rev: ${quoted(c.rev)}` : '';
      const pathPart = !c.vaulted && c.path ? ` path: ${quoted(c.path)}` : '';
      const secPart = !compact && !c.namesOnly && c.sections?.length ? ` sections: [${c.sections.map(quoted).join(',')}]` : '';
      return `- id: ${quoted(c.id)}${revPart}${pathPart}${secPart}`;
    };
    const hasLessonRev = unactivated.some(c => Boolean(c.rev));
    const wrap = (lines: string[]) => [
      `<composed_skills parent=${quoted(found!.meta.id)}>`,
      'Load required composed skills before following parent rules:',
      ...lines,
      ...(hasLessonRev ? [LESSON_CITE_FOOTER] : []),
      '</composed_skills>',
    ].join('\n');

    const cap = Math.min(BLOCK_TOKEN_CAP, remaining);
    let block = wrap(unactivated.map(c => formatPtr(c, false)));
    let tokens = estimateTokens(block);
    if (tokens > cap) {
      block = wrap(unactivated.map(c => formatPtr(c, true)));
      tokens = estimateTokens(block);
    }
    if (tokens > cap) {
      const deferredIds = unactivated.map(c => quoted(c.id)).join(', ');
      const warnFull = [
        `<composed_skills parent=${quoted(found!.meta.id)}>`,
        `Deferred required dependencies (budget exceeded): ${deferredIds} reason: "compose_block_cap_exceeded" fix: ${quoted(composeFixFor('compose_block_cap_exceeded'))}`,
        'Do not execute normative steps until required dependencies are loaded.',
        '</composed_skills>',
      ].join('\n');
      const warnShort = [
        `<composed_skills parent=${quoted(found!.meta.id)}>`,
        `Deferred required dependencies (budget exceeded): ${unactivated.length} required skill(s) omitted. Do not execute normative steps until required dependencies are loaded.`,
        '</composed_skills>',
      ].join('\n');
      const warn = estimateTokens(warnFull) <= cap ? warnFull : estimateTokens(warnShort) <= cap ? warnShort : '';
      const overflowDiags: ComposeDiagnostic[] = [
        ...exp.diagnostics,
        { code: 'compose_block_cap_exceeded', parent: found!.meta.id, fix: composeFixFor('compose_block_cap_exceeded') },
      ];
      if (warn) return await finalizeBlock(warn, estimateTokens(warn), overflowDiags);
      return silent('budget_exhausted', overflowDiags);
    }

    return await finalizeBlock(block, tokens, exp.diagnostics);
  } catch (e) {
    const isTimeout = e instanceof ResolverError && e.code === 'skill_resolve_timeout';
    const code: 'compose_deadline' | 'compose_internal' = isTimeout ? 'compose_deadline' : 'compose_internal';
    return {
      block: '',
      tokens: 0,
      diagnostics: [{ code, parent: event.id ?? event.file_path ?? '', fix: composeFixFor(code) }],
      error: { code, message: String((e as Error)?.message ?? e) },
      commit: noop,
    };
  } finally {
    for (const c of opened) c.ix.close();
  }
}
