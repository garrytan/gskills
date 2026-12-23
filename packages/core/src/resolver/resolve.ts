/**
 * One turn: `resolveSkills(input)` reads the catalog index(es), ranks the
 * message, applies the session's no-repeat and budget rules and renders the
 * block. It never rebuilds and never opens a brain. It touches the network
 * only for the skill vectors and the model picker below; without them its
 * output outside `meta` is byte-identical for the same index, input and
 * session state. Committing the session state is the caller's
 * second step (`result.commit()`), taken only after the block was
 * delivered.
 *
 * Session rules (one state per session across every merged catalog):
 *  - k shrinks as the budget drains: top_k, then at most 3 once half is
 *    spent, then 1 once 80% is spent;
 *  - once half is spent, only a turn whose top result matched on name,
 *    triggers or routing (or names a skill explicitly) spends any of it;
 *  - a skill suggested once is not suggested again, except once more when
 *    it ranks first with a name, trigger or routing match at least 10 turns
 *    later, or whenever the turn names it explicitly;
 *  - when nothing new is in the top k the block is empty; when no new line
 *    fits what is left of the budget, budget_exhausted is true, but a skill
 *    the turn names explicitly still gets its line (its tokens still count).
 *
 * min_match_strength drops weaker matches before the cut to k, so a floor
 * never shrinks the block below what the stronger matches fill: it filters
 * candidates and does not gate the block. top_gate (TOP_GATE_DEFAULT unless
 * set; 0 turns it off) does: when the best skill the block would show (after exclude,
 * min_match_strength, session dedupe and pacing) scores below it over its
 * catalog's maxIdf, the block is empty (block_reason weak_top_match), unless
 * the turn names a skill. A message that matches no catalog word falls back to
 * previous_user_message.
 *
 * The model picker (router.ts) runs only when the caller passes
 * opts.router and skills.resolver.router is on: after the acknowledgement
 * check, it reads the catalog (every skill up to PICKER_FULL_CATALOG_MAX,
 * else the top PICKER_SHORTLIST ranked) and its picks fill the block in its
 * order, match_strength picked, under the same exclude, floor, dedupe,
 * pacing and budget rules (top_gate does not apply to them). Its "no skill"
 * answer empties the block (no_match). When it cannot answer, the turn is
 * the word matcher's. Only then is the output not byte-identical across
 * runs; `router` reports which answered and why.
 *
 * Skill vectors (vectors.ts): when a catalog has a vectors.bin made by the
 * brain's current embedder (config.json embedding_model) and its key is
 * configured, the turn embeds the message once (at most VECTOR_WAIT_MS, or
 * inside the picker's wait when the picker is on, and never closer to the
 * caller's deadline than VECTOR_DEADLINE_RESERVE_MS) and ranks that catalog by
 * the reciprocal rank fusion of its word ranking and its cosine list (skills
 * at or above the model's cosine floor). The fused order is what the block
 * shows when the picker is off or cannot answer, and the picker's shortlist
 * above PICKER_FULL_CATALOG_MAX (there, every skill's cosine counts). With
 * vectors the no-skill gate is the cosine floor: the block shows only when a
 * skill it holds from a catalog with vectors is at or above it (a skill from
 * a catalog without vectors keeps top_gate). A network result changes the
 * ranking, so the output is not byte-identical across runs either; `vectors`
 * reports whether they were used and why not.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { effectivePathRouted, type HostAdapters, type HostRuntimeData, type HostShadowedReason } from '../host.js';
import {
  ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS,
  APPLICABILITY_SIDECAR_FILE,
  classifyStandaloneAbstention,
  classifyTaskLifecycleIntent,
  evaluateCatalogDomainAndCommerceVeto,
  evaluateSkillApplicability,
  hasNonActionFraming,
  extractSkillGuardrails,
  extractTopicHashes,
  extractTurnConstraintLifts,
  extractTurnConstraints,
  TOPIC_HASHES_MAX,
  TURN_CONSTRAINTS_MAX,
  formatFailureModeReason,
  hasTopicHashOverlap,
  isAnaphoricContinuationAttempt,
  isConstraintViolatingImperative,
  isContextualAnaphoricFollowUp,
  isExplicitNewTaskIntent,
  isStatusFollowUpQuestion,
  isTransientInterruption,
  MANDATORY_CHECK_RESURFACE_CAP,
  manifestLabelForCheck,
  classifyTurnAct,
  isPurchaseOnly,
  matchOptInSetDescriptor,
  openAndVerifyApplicabilitySidecar,
  stripContrastiveNonActionClauses,
  stripInlineWorkspacePaths,
  wantsSkipChecks,
  type ApplicabilityMode,
  type ApplicabilitySidecar,
  type ApplicabilityVeto,
  type FailureModeMatch,
  type MandatoryCheckRenderItem,
  type ScoredTurn,
  type SkillApplicabilityEntry,
} from './applicability.js';
import type { TurnActResult } from './turn-act.js';
import { BLOCK_TOKEN_CAP, BLOCK_TOKENIZER, estimateTokens, HARNESSES, OPENCLAW_MANDATORY_TOKEN_TARGET, renderActiveTaskContextBlock, renderBlock, renderBlockGroups, renderMandatoryChecksBlock, renderOptInSetHintBlock, suggestionLine, type BlockGroup, type BlockLine } from './block.js';
import { catalogRebuildCommand, composeFixFor, expandComposedSkills, hasDiskComposesOnLegacyIndex, promoteComposingParents, type ComposeDiagnostic, type ComposeTurnReport } from './compose.js';
import { isTrustedHostShadowedSkill } from './host-shadowed.js';
import { evaluateLessonBoundary, loadRevocationStore, resolveEffectiveCatalogsWithVault, type CallerScope, type LessonBoundaryDecision, type RevocationSnapshot } from './lesson-policy.js';
import type { BuildReceipt } from './build.js';
import { bundledContentHash, bundledStaleness, canHostRebuild, hostVersionStale, pickerVersionMatches, dirFingerprintSlice, listCatalogs, readReceipt } from './catalog-files.js';
import { assertValidApplicabilitySettings, readResolverSettings, type ResolverSettings, validateSessionTokenBudget } from './config.js';
import { formatCliPrefix, ResolverError, shellQuote } from './errors.js';
import { appendDailyLogSync, RESOLVER_LOG } from './daily-log.js';
import { ensureDir, writeFileAtomic } from './fsutil.js';
import { EXCLUDE_MAX, MATCH_STRENGTHS, type MatchStrength, STRENGTH_FIELDS, TOP_GATE_DEFAULT, TOP_GATE_MAX, TOP_K_DEFAULT, TOP_K_MAX, V4_GATE_BASE, V4_GATE_BODY_ONLY_FLOOR, V4_GATE_CATALOG_REF, V4_GATE_CATALOG_SLOPE, V4_GATE_LEN_REF, V4_GATE_LEN_SLOPE, V4_GATE_NGRAM_WEIGHT, V4_GATE_SINGLE_TERM_FLOOR, V4_GATE_SINGLE_TERM_LONG_FLOOR, V4_GATE_SINGLE_TERM_LONG_LEN } from './limits.js';
import { lexTerms, queryTermsWithIntent, stripNegatedClausesDetailed, TOKENIZER_ID, type QueryTerm } from './tokenize.js';
import { corruptIndexError, EXACT_NAME_PREFIX, incompatibleIndexError, IndexReader, RANKER_ID, RANKER_VERSION, SUPPORTED_READ_RANKER_VERSIONS } from './index-format.js';
import { canonicalPluginSkillId, createDisabledClaudePluginChecker, displayPluginSkillId, expandStockSkillIds, findLiveDocInCatalog, isShadowedByLivePluginSibling } from './sources.js';
import { NGRAM_FLOOR } from './ngram.js';
import { assertCatalogName, catalogFile, logsDir } from './paths.js';
import { extractSelectorCandidates, isAcknowledgement, mentionsSkillNormalized, rankIndex, reasonText, type CorpusStats, type RankResult } from './rank.js';
import { actorDigest, commitSession, freshState, loadSession, sessionKey, type ActiveTaskState, type ActiveTaskStatus, type PendingTaskCandidate, type PendingTaskState, type SessionConstraintsState, type SessionState, type TurnDelta } from './session.js';
import { PICKER_FULL_CATALOG_MAX, PICKER_SHORTLIST, pickSkills, routerTimeoutMs, type PickerSkill, type PickOutcome, type RouterFallbackCode } from './router.js';
import { readBounded } from './fsutil.js';
import {
  extractStructuralQueryGroups,
  inspectStructuralCandidate,
  isStructurallyWeakSupport,
  resolveStructuralDisambiguatorEnabled,
  STRUCTURAL_DISAMBIGUATOR_CONFIG,
} from './structural-disambiguator.js';
import { cosine, embedQuery, readCatalogVectors, RRF_K, turnEmbedder, vectorFloor, vectorsOutdated, VECTOR_DEADLINE_RESERVE_MS, VECTOR_WAIT_MS, type CatalogVectors, type EmbedSkipCode, type QueryOutcome } from './vectors.js';

export const SCHEMA_VERSION = 1;

const MAX_PROHIB_CANDIDATES = 64;
const MAX_PROHIB_CANDIDATE_LEN = 256;
const MAX_PROHIB_DOC_INSPECTIONS = 4096;
const PROHIB_TARGET_RE = /(?:(?<![\p{L}\p{N}_-])(?:do\s+(?!\s)not|don['’]t|never|avoid|skip|without|no\s+(?!\s)need\s+(?!\s)to)\s+(?!\s)(?:(?:ever|also|automatically|silently|directly)\s+(?!\s))?(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|enable|activate|suggest|recommend|mention)\s+(?!\s))?|(?:(?<![\p{L}\p{N}_-])(?:rather\s+(?!\s)than|instead\s+(?!\s)of)\s+(?!\s)(?:just\s+(?!\s))?|(?:[,;—–(]\s*(?!\s)|(?<![\p{L}\p{N}_-])(?:and|or|nor)\s+(?!\s))not\s+(?!\s)(?:(?:via|with)\s+(?!\s))?)(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?)\s+(?!\s))?)(?:(?:the|a|an|this|that|my|your|any|our)\s+(?!\s))?(?:(?:built-in|builtin|bundled|stock|local|custom|default)\s+(?!\s))?(?:skills?\s+(?!\s))?[`"'‘’“”]?[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/giu;
const PROHIB_CHAIN_RE = /^(?:[ \t]+(?![ \t])skills?)?(?:[ \t]*(?![ \t]),[ \t]*(?![ \t])(?:(?:or|nor|and)[ \t]+(?![ \t]))?|[ \t]+(?![ \t])(?:or|nor|and)[ \t]+(?![ \t]))(?!(?:not|never|no|do|don['’]t|avoid|skip|without|rather|instead)\b)(?:(?:us(?:e|ing)|run(?:ning)?|invok(?:e|ing)|load(?:ing)?|call(?:ing)?|trigger(?:ing)?|enable|activate|suggest|recommend|mention)[ \t]+(?![ \t]))?(?:(?:the|a|an|this|that|my|your|any|our)[ \t]+(?![ \t]))?(?:(?:built-in|builtin|bundled|stock|local|custom|default)[ \t]+(?![ \t]))?(?:skills?[ \t]+(?![ \t]))?[`"'‘’“”]?[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/iu;
const PROHIB_QUOTED_RE = /(?:[`"]([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)[`"]|'([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)'|“([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)”|‘([$@\/]?[\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)’)/gu;
const PROHIB_SIGIL_RE = /(?<=^|[\s(,;'"`‘’“”—–])[$@]([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/gu;
const PROHIB_SKILL_POST_RE = /(?<=^|[\s(,;'"`‘’“”—–])[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])[`"'‘’“”]?[ \t]+(?![ \t])skills?\b/giu;
const PROHIB_SKILL_PRE_RE = /\bskills?[ \t]+(?![ \t])[`"'‘’“”]?[$@\/]?([\p{L}\p{N}_-][\p{L}\p{N}_:@.-]*)(?![\p{L}\p{N}_:@.\/\\-])/giu;
const LOCAL_NEG_BEFORE_INVOKE_RE = /\b(?:not|never|no|without|avoid|skip|cannot|can['’]t|won['’]t|wouldn['’]t|shouldn['’]t|mustn['’]t|don['’]t|doesn['’]t|didn['’]t|refuse(?:s|d|ing)?|rather\s+than|instead\s+of)\b(?![^.;!?]*\b(?:but|actually|instead(?!\s+of)|however)\b)/i;

function stripTrailingColonDot(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end) {
    const ch = raw.charCodeAt(start);
    if (ch !== 96 && ch !== 34 && ch !== 39 && ch !== 0x2018 && ch !== 0x2019 && ch !== 0x201c && ch !== 0x201d) break;
    start++;
  }
  while (end > start) {
    const ch = raw.charCodeAt(end - 1);
    if (ch !== 58 && ch !== 46 && ch !== 96 && ch !== 34 && ch !== 39 && ch !== 0x2018 && ch !== 0x2019 && ch !== 0x201c && ch !== 0x201d) break;
    end--;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

/**
 * Resolve explicit skill prohibitions and contrasts to catalog skill IDs with bounded
 * candidate count, O(k) trimming, deduplicated lowest-df posting scans, and deadline checks.
 */
export function extractProhibitedSkillIds(
  prohibitedText: string,
  positiveText: string,
  views: readonly { ix: IndexReader }[],
  check?: () => void,
  scopedDocs?: ReadonlyMap<number, ReadonlySet<number>>,
  isSuppressed?: (viewIdx: number, doc: number) => boolean | 'exact_only',
): Set<string> {
  const prohibitedIds = new Set<string>();
  if (!prohibitedText || views.length === 0) return prohibitedIds;
  const prohibNorm = prohibitedText.normalize('NFKC').toLowerCase();
  const posNorm = positiveText.normalize('NFKC').toLowerCase();
  const prohibCands: string[] = [];
  const candSeen = new Set<string>();
  const addCand = (raw: string) => {
    if (prohibCands.length >= MAX_PROHIB_CANDIDATES) return;
    const tok = stripTrailingColonDot(raw);
    if (tok.length < 2 || tok.length > MAX_PROHIB_CANDIDATE_LEN || candSeen.has(tok)) return;
    candSeen.add(tok);
    prohibCands.push(tok);
  };
  // Reserve slots for explicit prohibition targets (including coordinated lists & quoted targets) ahead of generic compound tokens.
  const isCloseQuote = (ch: number) =>
    ch === 96 || ch === 34 || ch === 39 || ch === 0x2019 || ch === 0x201d;
  PROHIB_TARGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROHIB_TARGET_RE.exec(prohibNorm)) !== null) {
    addCand(m[1] ?? '');
    let pos = PROHIB_TARGET_RE.lastIndex;
    while (prohibCands.length < MAX_PROHIB_CANDIDATES && pos < prohibNorm.length) {
      if (isCloseQuote(prohibNorm.charCodeAt(pos))) pos++;
      const cm = PROHIB_CHAIN_RE.exec(prohibNorm.slice(pos));
      if (!cm) break;
      addCand(cm[1] ?? '');
      pos += cm[0].length;
    }
    PROHIB_TARGET_RE.lastIndex = pos;
    if (prohibCands.length >= MAX_PROHIB_CANDIDATES) break;
  }
  if (prohibCands.length < MAX_PROHIB_CANDIDATES) {
    PROHIB_QUOTED_RE.lastIndex = 0;
    let qm: RegExpExecArray | null;
    while ((qm = PROHIB_QUOTED_RE.exec(prohibNorm)) !== null) {
      const rawTok = (qm[1] ?? qm[2] ?? qm[3] ?? qm[4] ?? '').replace(/^[$@\/]/, '');
      addCand(rawTok);
      if (prohibCands.length >= MAX_PROHIB_CANDIDATES) break;
    }
  }
  for (const re of [PROHIB_SIGIL_RE, PROHIB_SKILL_POST_RE, PROHIB_SKILL_PRE_RE]) {
    if (prohibCands.length >= MAX_PROHIB_CANDIDATES) break;
    re.lastIndex = 0;
    let sm: RegExpExecArray | null;
    while ((sm = re.exec(prohibNorm)) !== null) {
      addCand(sm[1] ?? '');
      if (prohibCands.length >= MAX_PROHIB_CANDIDATES) break;
    }
  }
  if (prohibCands.length === 0) return prohibitedIds;

  const hasPositiveInvoke = (tok: string): boolean => {
    const tokNorm = tok.normalize('NFKC').toLowerCase();
    if (!posNorm || tokNorm.length < 2 || tokNorm.length > MAX_PROHIB_CANDIDATE_LEN || !posNorm.includes(tokNorm)) return false;
    const esc = tokNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const trail = '(?=$|[\\s),;\'"`‘’“”!?]|[:.](?=\\s|$))';
    // Leading '/<tok>' matches only at start of turn (matching rank.ts isLeadingSlash), not paths like "under /mermaid".
    if (new RegExp('^(?:[\\s,;—–.!?:\\-]*(?![\\s,;—–.!?:\\-])(?<!\\.))\\/' + esc + trail, 'i').test(posNorm)) return true;
    const posRe = new RegExp(
      '(?<=^|[\\s(,;\'"`‘’“”—–])(?:[$@]|(?:use|run|invoke|load|call|apply|skill)\\s+(?!\\s)(?:the\\s+(?!\\s))?)[`"\'‘’“”]?'
      + esc
      + trail,
      'giu',
    );
    let pm: RegExpExecArray | null;
    while ((pm = posRe.exec(posNorm)) !== null) {
      const winStart = Math.max(0, pm.index - 64);
      const rawPrefix = posNorm.slice(winStart, pm.index);
      const boundary = Math.max(
        rawPrefix.lastIndexOf('.'),
        rawPrefix.lastIndexOf('!'),
        rawPrefix.lastIndexOf('?'),
        rawPrefix.lastIndexOf(';'),
        rawPrefix.lastIndexOf('\n'),
        rawPrefix.lastIndexOf('—'),
        rawPrefix.lastIndexOf('–'),
      );
      const clausePrefix = boundary >= 0 ? rawPrefix.slice(boundary + 1) : rawPrefix;
      if (!LOCAL_NEG_BEFORE_INVOKE_RE.test(clausePrefix)) return true;
    }
    return false;
  };
  const addProhibitedMeta = (vIdx: number, d: number, pm: ReturnType<IndexReader['meta']>, tok: string) => {
    const idLow = pm.id.normalize('NFKC').toLowerCase();
    const nameLow = pm.name.normalize('NFKC').toLowerCase();
    const disp = displayPluginSkillId(pm);
    const dispLow = disp.normalize('NFKC').toLowerCase();
    const idColon = pm.id.indexOf(':');
    const rawNs = pm.ns || (idColon > 0 ? pm.id.slice(0, idColon) : undefined);
    const effNs = rawNs ? (rawNs.includes('@') ? rawNs.slice(0, rawNs.indexOf('@')) : rawNs) : undefined;
    const isStockNs = !effNs || effNs === 'gsk';
    const bareFromGsk = tok.startsWith('gsk:') ? tok.slice(4) : null;
    const slugFromId = idColon > 0 ? idLow.slice(idColon + 1) : idLow;
    let matches = false;
    if (tok.includes(':')) {
      if (idLow === tok || dispLow === tok) {
        matches = true;
      } else if (bareFromGsk && isStockNs && (idLow === bareFromGsk || nameLow === bareFromGsk || dispLow === bareFromGsk || slugFromId === bareFromGsk)) {
        matches = true;
      }
    } else if (idLow === tok || dispLow === tok || idLow === `gsk:${tok}` || dispLow === `gsk:${tok}`) {
      matches = true;
    } else if (isStockNs && (nameLow === tok || slugFromId === tok)) {
      matches = true;
    }
    if (!matches) return;
    const sup = isSuppressed?.(vIdx, d);
    if (!tok.includes('@') && sup === true) return;
    if (tok.includes('@')) {
      if (hasPositiveInvoke(pm.id)) return;
    } else if (
      hasPositiveInvoke(pm.id)
      || hasPositiveInvoke(disp)
      || (isStockNs && (
        hasPositiveInvoke(pm.name)
        || hasPositiveInvoke(`gsk:${pm.name}`)
        || (slugFromId !== nameLow && (hasPositiveInvoke(slugFromId) || hasPositiveInvoke(`gsk:${slugFromId}`)))
      ))
    ) {
      return;
    }
    prohibitedIds.add(pm.id);
    if (!tok.includes('@') && sup !== 'exact_only') {
      const pc = canonicalPluginSkillId(pm);
      if (pc) prohibitedIds.add(pc);
      if (disp) prohibitedIds.add(disp);
    }
  };
  const addProhibitedDoc = (vIdx: number, ix: IndexReader, d: number, tok: string) => {
    addProhibitedMeta(vIdx, d, ix.meta(d), tok);
  };

  const activeCands = prohibCands.filter((tok) => !hasPositiveInvoke(tok));
  if (activeCands.length === 0) return prohibitedIds;

  const candSet = new Set<string>(activeCands);
  const bareToTok = new Map<string, string>();
  const candSlugs = new Set<string>();
  for (const tok of activeCands) {
    const col = tok.indexOf(':');
    if (col >= 0) {
      const s = tok.slice(col + 1);
      if (s.length >= 2) candSlugs.add(s);
    }
    if (tok.startsWith('gsk:')) {
      const bare = tok.slice(4);
      if (bare.length >= 2 && !bareToTok.has(bare)) bareToTok.set(bare, tok);
    }
  }
  const matchMetaAgainstSet = (vIdx: number, d: number, pm: ReturnType<IndexReader['meta']>, bucketToks?: readonly string[]) => {
    const idLow = pm.id.normalize('NFKC').toLowerCase();
    const nameLow = pm.name.normalize('NFKC').toLowerCase();
    const dispLow = displayPluginSkillId(pm).normalize('NFKC').toLowerCase();
    const bareDisp = dispLow.startsWith('gsk:') ? dispLow.slice(4) : null;
    if (bucketToks) {
      for (const tok of bucketToks) {
        if (
          tok === idLow
          || tok === dispLow
          || tok === nameLow
          || (bareDisp !== null && tok === bareDisp)
          || tok === `gsk:${nameLow}`
          || tok === `gsk:${idLow}`
          || (bareDisp !== null && tok === `gsk:${bareDisp}`)
        ) {
          addProhibitedMeta(vIdx, d, pm, tok);
        }
      }
      return;
    }
    const matched = new Set<string>();
    if (candSet.has(idLow)) matched.add(idLow);
    if (candSet.has(dispLow)) matched.add(dispLow);
    if (candSet.has(nameLow)) matched.add(nameLow);
    if (bareDisp && candSet.has(bareDisp)) matched.add(bareDisp);
    const bName = bareToTok.get(nameLow);
    if (bName) matched.add(bName);
    const bDisp = bareDisp ? bareToTok.get(bareDisp) : undefined;
    if (bDisp) matched.add(bDisp);
    const bDispFull = bareToTok.get(dispLow);
    if (bDispFull) matched.add(bDispFull);
    const bId = bareToTok.get(idLow);
    if (bId) matched.add(bId);
    for (const tok of matched) addProhibitedMeta(vIdx, d, pm, tok);
  };
  const matchDocAgainstSet = (vIdx: number, ix: IndexReader, d: number, bucketToks?: readonly string[]) => {
    matchMetaAgainstSet(vIdx, d, ix.meta(d), bucketToks);
  };

  for (let vIdx = 0; vIdx < views.length; vIdx++) {
    const l = views[vIdx]!;
    check?.();
    if (l.ix.isMetaOnly) {
      // Metadata-only readers (e.g. book-index surfacing) lack term dictionaries: when scopedDocs
      // is provided, inspect only those reachable docs (avoiding unbounded scans or loadIdMap blowups).
      if (scopedDocs) {
        const docs = scopedDocs.get(vIdx);
        if (docs) {
          let seen = 0;
          for (const d of docs) {
            if ((seen++ & 63) === 0) check?.();
            if (d >= 0 && d < l.ix.n) matchDocAgainstSet(vIdx, l.ix, d);
          }
        }
        continue;
      }
      for (const tok of activeCands) {
        const dExact = l.ix.docOfId(tok, check);
        if (dExact >= 0) addProhibitedDoc(vIdx, l.ix, dExact, tok);
        if (!tok.includes(':')) {
          const dGsk = l.ix.docOfId(`gsk:${tok}`, check);
          if (dGsk >= 0) addProhibitedDoc(vIdx, l.ix, dGsk, tok);
          const dGskLocal = l.ix.docOfId(`gsk@gsk-local:${tok}`, check);
          if (dGskLocal >= 0) addProhibitedDoc(vIdx, l.ix, dGskLocal, tok);
        } else if (tok.startsWith('gsk:')) {
          const bare = tok.slice(4);
          if (bare.length >= 2) {
            const dBare = l.ix.docOfId(bare, check);
            if (dBare >= 0) addProhibitedDoc(vIdx, l.ix, dBare, tok);
            const dGskLocal = l.ix.docOfId(`gsk@gsk-local:${bare}`, check);
            if (dGskLocal >= 0) addProhibitedDoc(vIdx, l.ix, dGskLocal, tok);
          }
        }
      }
      const ids = l.ix.allIds(check);
      let inspected = 0;
      let step = 0;
      for (const [idStr, d] of ids) {
        if ((step++ & 255) === 0) check?.();
        const low = idStr.normalize('NFKC').toLowerCase();
        const col = low.indexOf(':');
        const slug = col >= 0 ? low.slice(col + 1) : low;
        const at = col > 0 ? low.indexOf('@') : -1;
        const canon = at > 0 && at < col ? `${low.slice(0, at)}:${slug}` : null;
        if (
          !candSet.has(low)
          && !(canon && candSet.has(canon))
          && !candSet.has(slug)
          && !bareToTok.has(slug)
          && !(at > 0 && at < col && candSlugs.has(slug))
        ) {
          continue;
        }
        matchDocAgainstSet(vIdx, l.ix, d);
        if (++inspected >= MAX_PROHIB_DOC_INSPECTIONS) break;
      }
      continue;
    }

    const exactBuckets = new Map<number, string[]>();
    const lexBuckets = new Map<number, string[]>();
    const addBucket = (map: Map<number, string[]>, ti: number, tok: string) => {
      let arr = map.get(ti);
      if (!arr) { arr = []; map.set(ti, arr); }
      if (!arr.includes(tok)) arr.push(tok);
    };

    for (const tok of activeCands) {
      check?.();
      const bareFromGsk = tok.startsWith('gsk:') ? tok.slice(4) : null;
      const lookupTokens = bareFromGsk && bareFromGsk.length >= 2 ? [tok, bareFromGsk] : [tok];
      for (const lt of lookupTokens) {
        const dExact = l.ix.docOfId(lt, check);
        if (dExact >= 0) addProhibitedDoc(vIdx, l.ix, dExact, tok);
        if (!lt.includes(':')) {
          const dGsk = l.ix.docOfId(`gsk:${lt}`, check);
          if (dGsk >= 0) addProhibitedDoc(vIdx, l.ix, dGsk, tok);
          const dGskLocal = l.ix.docOfId(`gsk@gsk-local:${lt}`, check);
          if (dGskLocal >= 0) addProhibitedDoc(vIdx, l.ix, dGskLocal, tok);
        }
        const slugPart = lt.includes(':') ? lt.slice(lt.indexOf(':') + 1) : lt;
        const tiExact = l.ix.termIndex(`${EXACT_NAME_PREFIX}${lt}`);
        if (tiExact >= 0) addBucket(exactBuckets, tiExact, tok);
        if (slugPart !== lt && slugPart.length >= 2) {
          const tiSlug = l.ix.termIndex(`${EXACT_NAME_PREFIX}${slugPart}`);
          if (tiSlug >= 0) addBucket(exactBuckets, tiSlug, tok);
        }
        const lex = lexTerms(slugPart);
        if (lex.length > 0) {
          let bestTi = -1;
          let bestDf = Infinity;
          let allPresent = true;
          for (const term of lex) {
            const t = l.ix.termIndex(term);
            if (t < 0) { allPresent = false; break; }
            const df = l.ix.df(t);
            if (df < bestDf) { bestDf = df; bestTi = t; }
          }
          if (allPresent && bestTi >= 0) addBucket(lexBuckets, bestTi, tok);
        }
      }
    }

    let inspected = 0;
    let capHit = false;
    for (const [ti, toks] of exactBuckets) {
      if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) { capHit = true; break; }
      const docs = l.ix._postingsView(ti).docs;
      for (let i = 0; i < docs.length; i++) {
        if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) { capHit = true; break; }
        if ((i & 63) === 0) check?.();
        inspected++;
        matchDocAgainstSet(vIdx, l.ix, docs[i]!, toks);
      }
    }
    const sortedLex = [...lexBuckets.entries()].sort((a, b) => l.ix.df(a[0]) - l.ix.df(b[0]));
    for (const [ti, toks] of sortedLex) {
      if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) { capHit = true; break; }
      const { docs, tfs } = l.ix._postingsView(ti);
      for (let i = 0; i < docs.length; i++) {
        if ((i & 63) === 0) check?.();
        if (tfs[i * 3]! === 0) continue;
        if (inspected >= MAX_PROHIB_DOC_INSPECTIONS) { capHit = true; break; }
        inspected++;
        matchDocAgainstSet(vIdx, l.ix, docs[i]!, toks);
      }
    }
    if (capHit) {
      // Fall back to bounded ID-set filtering over allIds when a high-df name token clipped postings.
      const ids = l.ix.allIds(check);
      let matched = 0;
      let step = 0;
      for (const [idStr, d] of ids) {
        if ((step++ & 255) === 0) check?.();
        const low = idStr.normalize('NFKC').toLowerCase();
        const col = low.indexOf(':');
        const slug = col >= 0 ? low.slice(col + 1) : low;
        const at = col > 0 ? low.indexOf('@') : -1;
        const canon = at > 0 && at < col ? `${low.slice(0, at)}:${slug}` : null;
        if (
          !candSet.has(low)
          && !(canon && candSet.has(canon))
          && !candSet.has(slug)
          && !bareToTok.has(slug)
          && !(at > 0 && at < col && candSlugs.has(slug))
        ) {
          continue;
        }
        matchDocAgainstSet(vIdx, l.ix, d);
        if (++matched >= MAX_PROHIB_DOC_INSPECTIONS) break;
      }
    }
  }
  return prohibitedIds;
}

export const MESSAGE_CAP_BYTES = 8192;
export { EXCLUDE_MAX, MATCH_STRENGTHS, TOP_K_DEFAULT, TOP_K_MAX, type MatchStrength };
export const RESUGGEST_AFTER_TURNS = 10;
export const STAT_CHECK_INTERVAL_MS = 60_000;
/** Stat calls one turn may spend on the freshness sweep; a larger catalog is swept over several turns. */
export const STAT_CHECK_SLICE = 1024;

export interface TurnInput {
  message: string;
  previous_user_message?: string;
  session_id?: string;
  harness?: string;
  top_k?: number;
  exclude?: string[];
  shadow?: boolean;
  expected_catalog_hash?: string;
  reset_session?: boolean;
  min_match_strength?: MatchStrength;
  top_gate?: number;
  /** True when invoked by a scheduled timer/cron wake (NEVER auto-resumes paused or cancelled tasks). */
  scheduled_resume?: boolean;
  /** Optional explicit host lifecycle signal for the session's active task. */
  task_lifecycle?: 'pause' | 'cancel' | 'retry';
  /** Optional override for active-task TTL in milliseconds (bounded to SESSION_TTL_MS). */
  active_task_ttl_ms?: number;
  /** Optional actor/sender identifier when multiple users share one session (host opts.actorId takes precedence). */
  actor_id?: string;
}

/** Structured active-task continuity report (advisory only — NEVER grants execution authority). */
export interface ActiveTaskReport {
  id: string;
  catalog: string | null;
  status: ActiveTaskStatus;
  continuity_applied: boolean;
  advisory_only: true;
  grants_execution_authority: false;
  read_confirmed: boolean;
  guardrails?: string[];
  /** Normalized non-PII turn-scoped user constraints carried forward (omitted when empty). */
  constraints?: string[];
  reason:
    | 'established'
    | 'refreshed'
    | 'status_followup'
    | 'contextual_followup'
    | 'retry_continuity'
    | 'paused'
    | 'paused_no_auto_resume'
    | 'cancelled'
    | 'cancelled_no_auto_resume'
    | 'expired'
    | 'topic_switched';
}

export interface Suggestion {
  id: string;
  name: string;
  score: number;
  summary: string;
  reason: string;
  match_strength: MatchStrength | 'composed';
  path?: string;
  catalog: string;
  composed_for?: string[];
  compose_mode?: 'required' | 'optional';
  sections?: string[];
  role?: string;
  hardening_docs?: string[];
  /** Short 8-hex revision prefix of a verified lesson's canonical content_sha256. */
  rev?: string;
}
export interface TurnError { code: string; message: string; fix: { suggestion: string; command?: string } }
/** Why a block is empty; null when it has a suggestion. */
export type BlockReason = 'ack' | 'no_match' | 'filtered' | 'weak_top_match' | 'domain_abstained' | 'deduped' | 'paced' | 'budget_exhausted' | 'shadow' | 'error';
/** Set when the model picker was on for the turn: who answered, with which model, how long it waited, its estimated cost, and why it did not answer. */
export interface RouterReport { mode: 'picker'; answered_by: 'picker' | 'words'; model: string | null; ms: number; est_usd: number; fallback: { code: RouterFallbackCode } | null }
/** Set when a catalog of the turn has skill vectors: whether the turn ranked with them, the embedder, how long it waited for the message's vector, and why it did without. */
export interface VectorsReport { used: boolean; model: string | null; ms: number; fallback: { code: EmbedSkipCode } | null }
export interface TurnOutput {
  schema_version: 1;
  gbrain_version: string;
  catalog: string | null;
  catalog_hash: string | null;
  index_hash: string | null;
  ranker: { id: string; version: number; variant: string | null; k: number };
  no_skill: boolean;
  no_skill_reason: 'ack' | 'no_match' | 'domain_abstained' | null;
  budget_exhausted: boolean;
  block_reason: BlockReason | null;
  suggestions: Suggestion[];
  block: string;
  block_tokens: number;
  tokenizer: string;
  deduped: string[];
  shadow: boolean;
  error?: TurnError;
  router?: RouterReport;
  vectors?: VectorsReport;
  compose?: ComposeTurnReport;
  /** Vetoed candidates when the applicability layer is on (omitted when empty or off). */
  vetoes?: ApplicabilityVeto[];
  /** Owner-gated opt-in set hint emitted on dead-end no_match / weak_top_match (omitted when absent). */
  opt_in_hint?: { set: string; representative_skill: string; command: string; preview_command?: string };
  /** Bounded active-task continuity & lifecycle state (advisory only; omitted when applicability is off or no task transition). */
  active_task?: ActiveTaskReport;
  /** Normalized non-PII turn-scoped user constraints active for this session turn (omitted when empty or off). */
  active_constraints?: string[];
  /** Advisory execution authority ceiling for this turn ('none' | 'inspect_only'; NEVER 'execute' or 'authorized'; omitted when off or unscoped). */
  execution_authority?: 'none' | 'inspect_only';
  meta: { timing_ms: number; index_age_s: number | null; index_stale: boolean; applicability_config_invalid?: string };
}

export interface ResolveOptions {
  runtime: HostRuntimeData;
  adapters?: HostAdapters;
  catalogs?: string[];
  failOpen?: boolean;
  deadlineMs?: number;
  sessionTokenBudget?: number;
  loadHint?: string;
  /** OpenClaw: the only directory the agent may read files from by path; a suggestion outside it leads the load line with skills_read. */
  readRoot?: string;
  /** Force path-routed block rendering (emits path: pointers and Hermes read_file load line under BLOCK_TOKEN_CAP). */
  pathRouted?: boolean;
  /** OpenClaw: 'others' for a turn outside the agent owner's own sessions. An `audience: owner` skill is never offered then, and a catalog built before audiences were recorded offers nothing until it is rebuilt. */
  audience?: 'owner' | 'others';
  /** Trusted host-derived actor/sender id for shared-session user isolation (hashed before persisting; never leaks raw PII). */
  actorId?: string;
  /** When true, an unidentified caller (missing actorId) cannot lift or clear stored session constraints. */
  disallowUnidentifiedConstraintLift?: boolean;
  /** Trusted host-derived caller scope (from 0600 scope-bindings.json + auto-detected runtime_tags). Never accepted from TurnInput. */
  callerScope?: CallerScope;
  /** Optional pre-loaded or stat-cached revocation snapshot (supplied by warm CatalogHandle). */
  revocations?: RevocationSnapshot;
  /** Skill ids the host hides from the agent (the caller's own list, not the turn's, so EXCLUDE_MAX does not cut it). Never disclosed in composition output. */
  hidden?: readonly string[];
  /** Host-scoped skills suppressed because a personal skill shadows the stock duplicate (never satisfies compose prerequisites). */
  hostShadowed?: readonly string[];
  /** Per-skill shadowing metadata used for branching compose_host_shadowed remediation. */
  hostShadowedReasons?: Readonly<Record<string, HostShadowedReason>>;
  /** Skill ids already loaded by the host (e.g. SessionStart pins); excluded as standalone primaries but satisfied as composed prerequisites. */
  preloaded?: readonly string[];
  /** Claude Code plugin install ids (`plugin@marketplace`) disabled via project/local/managed settings for this turn. */
  disabledClaudePlugins?: readonly string[];
  namesOnly?: boolean;
  explainTarget?: string;
  /** Let the turn call the model picker. Pass true for global skills.resolver.router (CLI and Claude Code/Codex hook lanes) or 'openclaw' for the separate skills.resolver.per_harness.openclaw.router opt-in (OpenClaw plugin worker only). */
  router?: boolean | 'openclaw';
  /** Word matching only, whatever the settings say: no skill vectors (so the message never goes to the embedding provider), no model picker and no rebuild stamp. gbrain propose passes it (d14). */
  offline?: boolean;
  /** Authenticate each opened index.bin against receipt.index.index_hash via IndexReader.fileDigest() (always enforced when input.expected_catalog_hash is set). */
  verifyDigest?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Explicit CLI/caller override for applicability_layer ("on" | "off"); highest precedence. */
  applicabilityLayer?: ApplicabilityMode | string;
  /** Explicit opt-in override for the zero-dependency structural disambiguator (default OFF across all hosts unless enabled here or via GSKILLS_STRUCTURAL_DISAMBIGUATOR=on). */
  structuralDisambiguator?: boolean | 'on' | 'off';
  /** Host-authenticated gate for owner-only opt-in set discovery hints (defaults to true for owner, false for others). */
  allowOptInHint?: boolean;
  /** Explicit caller confirmation that skill instructions are already read/active for this turn (enables imperative <mandatory_checks> when no prior confirmed active_task exists). */
  confirmedRead?: boolean;
  /** Canonical skill ids already confirmed-read in this turn/context (enables imperative <mandatory_checks> only for those confirmed skills). */
  confirmedSkills?: readonly string[];
  /** Test/fault-injection hook invoked before expanding each composable primary. */
  beforeExpandCompose?: (primaryId: string) => void;
}

export interface Explain {
  target: string;
  indexed: boolean;
  catalog: string | null;
  rank: number | null;
  score: number | null;
  fields: Record<string, string[]>;
  excluded: boolean;
  deduped: boolean;
  in_block: boolean;
  skip_reason: string | null;
  session: { turn: number; spent: number; budget: number; remaining: number } | null;
  /** With skill vectors in the turn: the target's cosine with the message and its catalog's floor. `rank` and `score` stay the word ranking's. */
  vector?: { cosine: number; floor: number };
  /** Applicability verdict when the target was vetoed or matched a failure mode. */
  veto?: ApplicabilityVeto;
  failure_mode?: { id: string; invariant: string; matched: string[] };
}

export interface ResolveResult {
  output: TurnOutput;
  /** Shadow mode: the output the on arm would have produced (block included); `output` injects nothing. */
  shadowOutput?: TurnOutput;
  explain?: Explain;
  /** Set when a runtime error was turned into an empty result (failOpen). */
  failOpen?: boolean;
  /** Commit this turn's session state; call only after the block was delivered. */
  commit(): Promise<boolean>;
  /** What commit() would apply, for a caller that commits on another thread (the hook lane): null when there is no session to commit. */
  pending?: { key: string; delta: TurnDelta } | null;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;

function invalid(message: string, suggestion: string): ResolverError {
  return new ResolverError('skill_resolve_invalid_input', message, { suggestion });
}

export function capUtf8(s: string, max: number): string {
  const b = Buffer.from(s, 'utf8');
  return b.length <= max ? s : b.subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '');
}

export function normalizeTurnInput(raw: unknown): Required<Pick<TurnInput, 'message' | 'top_k' | 'exclude' | 'shadow' | 'reset_session'>> & TurnInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('The turn input must be a JSON object.', 'Send {"message": "..."} (see docs/schemas/skill-resolver.v1.turn-input.json).');
  const o = raw as Record<string, unknown>;
  const known = new Set(['message', 'previous_user_message', 'session_id', 'harness', 'top_k', 'exclude', 'shadow', 'expected_catalog_hash', 'reset_session', 'min_match_strength', 'top_gate', 'scheduled_resume', 'task_lifecycle', 'active_task_ttl_ms', 'actor_id']);
  const extra = Object.keys(o).find(k => !known.has(k));
  if (extra) throw invalid(`Unknown turn input field "${extra}".`, 'Use only the fields in docs/schemas/skill-resolver.v1.turn-input.json.');
  if (typeof o.message !== 'string') throw invalid('message is required and must be a string.', 'Send the user message as "message".');
  if (o.previous_user_message !== undefined && typeof o.previous_user_message !== 'string') throw invalid('previous_user_message must be a string.', 'Send a string or omit it.');
  if (o.session_id !== undefined && (typeof o.session_id !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(o.session_id))) throw invalid('session_id must be 1-256 visible ASCII characters.', "Pass the harness's session id.");
  if (o.harness !== undefined && !(HARNESSES as readonly unknown[]).includes(o.harness)) throw invalid(`harness must be one of ${HARNESSES.join(', ')}.`, 'Pass a supported harness, or omit it and use --load-hint.');
  if (o.top_k !== undefined && (!Number.isInteger(o.top_k) || (o.top_k as number) < 1 || (o.top_k as number) > TOP_K_MAX)) throw invalid(`top_k must be an integer from 1 to ${TOP_K_MAX}.`, 'Omit it for the default of 5.');
  if (o.exclude !== undefined && (!Array.isArray(o.exclude) || o.exclude.length > EXCLUDE_MAX || o.exclude.some(x => typeof x !== 'string' || x.length > 256))) throw invalid(`exclude must be at most ${EXCLUDE_MAX} skill ids.`, 'Pass the ids already loaded this turn.');
  if (o.shadow !== undefined && typeof o.shadow !== 'boolean') throw invalid('shadow must be a boolean.', 'Pass true or false.');
  if (o.reset_session !== undefined && typeof o.reset_session !== 'boolean') throw invalid('reset_session must be a boolean.', 'Pass true on the first turn after a compaction.');
  if (o.min_match_strength !== undefined && !(MATCH_STRENGTHS as readonly unknown[]).includes(o.min_match_strength)) throw invalid(`min_match_strength must be one of ${MATCH_STRENGTHS.join(', ')}.`, 'Omit it to keep every match, or pass description to drop body-only matches.');
  if (o.top_gate !== undefined && (typeof o.top_gate !== 'number' || !Number.isFinite(o.top_gate) || o.top_gate < 0 || o.top_gate > TOP_GATE_MAX)) throw invalid(`top_gate must be a number from 0 to ${TOP_GATE_MAX}.`, 'Omit it for the default gate, or pass 0 to turn the gate off.');
  if (o.expected_catalog_hash !== undefined && (typeof o.expected_catalog_hash !== 'string' || !/^[0-9a-f]{64}$/.test(o.expected_catalog_hash))) throw invalid('expected_catalog_hash must be a sha256 hex string.', 'Pass the catalog_hash from the build receipt.');
  if (o.scheduled_resume !== undefined && typeof o.scheduled_resume !== 'boolean') throw invalid('scheduled_resume must be a boolean.', 'Pass true or false.');
  if (o.actor_id !== undefined && (typeof o.actor_id !== 'string' || o.actor_id.length > 256)) throw invalid('actor_id must be a string up to 256 characters.', 'Pass the host actor/sender identifier or omit it.');
  if (o.task_lifecycle !== undefined && o.task_lifecycle !== 'pause' && o.task_lifecycle !== 'cancel' && o.task_lifecycle !== 'retry') throw invalid('task_lifecycle must be pause, cancel, or retry.', 'Omit it or pass pause, cancel, or retry.');
  if (o.active_task_ttl_ms !== undefined && (typeof o.active_task_ttl_ms !== 'number' || !Number.isFinite(o.active_task_ttl_ms) || o.active_task_ttl_ms <= 0)) throw invalid('active_task_ttl_ms must be a positive number of milliseconds.', 'Omit it for the 30-minute default.');
  return {
    message: capUtf8(o.message, MESSAGE_CAP_BYTES),
    ...(typeof o.previous_user_message === 'string' ? { previous_user_message: capUtf8(o.previous_user_message, MESSAGE_CAP_BYTES) } : {}),
    ...(o.session_id !== undefined ? { session_id: o.session_id as string } : {}),
    ...(o.harness !== undefined ? { harness: o.harness as string } : {}),
    top_k: (o.top_k as number | undefined) ?? TOP_K_DEFAULT,
    exclude: (o.exclude as string[] | undefined) ?? [],
    shadow: o.shadow === true,
    reset_session: o.reset_session === true,
    ...(o.scheduled_resume === true ? { scheduled_resume: true } : {}),
    ...(o.task_lifecycle !== undefined ? { task_lifecycle: o.task_lifecycle as 'pause' | 'cancel' | 'retry' } : {}),
    ...(o.active_task_ttl_ms !== undefined ? { active_task_ttl_ms: o.active_task_ttl_ms as number } : {}),
    ...(typeof o.actor_id === 'string' && o.actor_id.trim() ? { actor_id: o.actor_id.trim().slice(0, 256) } : {}),
    ...(o.expected_catalog_hash !== undefined ? { expected_catalog_hash: o.expected_catalog_hash as string } : {}),
    ...(o.min_match_strength !== undefined ? { min_match_strength: o.min_match_strength as MatchStrength } : {}),
    ...(o.top_gate === undefined ? { top_gate: TOP_GATE_DEFAULT } : o.top_gate ? { top_gate: o.top_gate as number } : {}),
  };
}

/** A catalog's receipt and open index: what a turn reads once per catalog, and what a warm handle keeps between turns. */
export interface OpenedCatalog { name: string; receipt: BuildReceipt; ix: IndexReader; publishing: boolean; applicability?: ApplicabilitySidecar | null }
interface Loaded extends OpenedCatalog { stale: string | null }

/** Where a turn gets its settings and catalogs: the cold path reads them every turn, a warm handle (handle.ts) keeps them. */
export interface TurnSource {
  settings(home: string, env?: NodeJS.ProcessEnv, harness?: string, composeHarness?: string, cliApplicability?: unknown): ResolverSettings;
  open(home: string, name: string, prefix?: readonly string[]): OpenedCatalog;
  /** Called once per turn with every catalog it opened. */
  done(opened: OpenedCatalog[]): void;
}

const COLD: TurnSource = { settings: readResolverSettings, open: openCatalogIndex, done: opened => { for (const c of opened) c.ix.close(); } };
const STAT_TIER_KINDS: readonly string[] = ['dir', 'claude_plugins'];

function defaultCatalogs(home: string, prefix: readonly string[]): string[] {
  const all = listCatalogs(home);
  if (all.length === 1) return all;
  const cli = formatCliPrefix(prefix);
  if (all.length === 0) throw new ResolverError('skill_index_missing', 'No skill catalog has been built yet.', { suggestion: `Build one: ${cli}skills index build --catalog <name> --dir <skills dir> (or --bundled, or --from-json <file>).`, argv: [...prefix, 'skills', 'index', 'build', '--help'] });
  throw new ResolverError('skill_catalog_unknown', `Several catalogs exist (${all.join(', ')}); pick one with --catalog.`, { suggestion: `Pass --catalog with one of: ${all.join(', ')}.` }, { catalogs: all.join(',') });
}

/** Read a catalog's receipt and open its index; throws the turn's refusal when either is missing or incompatible. */
export function openCatalogIndex(home: string, name: string, prefix?: readonly string[]): OpenedCatalog {
  const cli = formatCliPrefix(prefix);
  let receipt = readReceipt(home, name);
  if (!receipt) {
    if (existsSync(catalogFile(home, name, 'index.bin'))) {
      throw corruptIndexError('index exists without a readable receipt (version unknown)', { catalog: name, prefix });
    }
    throw new ResolverError('skill_index_missing', `The catalog "${name}" has not been built.`, { suggestion: `Build it: ${cli}skills index build --catalog ${name} --dir <skills dir> (or --bundled, or --from-json <file>).` }, { catalog: name });
  }
  const fix = receipt.build?.rebuild_argv ?? undefined;
  const hintCmd = !fix && receipt.catalog?.source?.kind === 'json' && receipt.catalog.source.stdin === true
    ? (receipt.build?.args?.length && receipt.build.args.includes('--from-json')
        ? receipt.build.args.map(shellQuote).join(' ')
        : `${cli}skills index build --catalog ${shellQuote(name)} --from-json -`)
    : undefined;
  if (
    receipt.schema_version !== 1
    || receipt.ranker?.id !== RANKER_ID
    || !(SUPPORTED_READ_RANKER_VERSIONS as readonly number[]).includes(receipt.ranker?.version)
  ) {
    const why = receipt.schema_version !== 1
      ? `receipt.schema_version=${String(receipt.schema_version)} (expected 1)`
      : receipt.ranker?.id !== RANKER_ID
        ? `ranker.id="${String(receipt.ranker?.id)}" (expected "${RANKER_ID}")`
        : `ranker.version=${String(receipt.ranker?.version)}`;
    throw incompatibleIndexError(why, {
      catalog: name,
      foundVersion: typeof receipt.ranker?.version === 'number' ? receipt.ranker.version : 'unknown',
      fixArgv: fix,
      ...(hintCmd ? { hintCmd } : {}),
      prefix,
    });
  }
  const ix = IndexReader.open(catalogFile(home, name, 'index.bin'), fix, prefix, undefined, name, hintCmd);
  let publishing = false;
  try {
    const size = ix.fileSize;
    if (size !== receipt.index.size || ix.header.ranker.version !== receipt.ranker.version) {
      const again = readReceipt(home, name);
      if (again && again.index.size === size && again.ranker?.version === ix.header.ranker.version) receipt = again;
      else publishing = true;
    }
  } catch (e) { ix.close(); throw e; }
  return { name, receipt, ix, publishing };
}

/** Load & verify skills-applicability.json fd-pinned (O_NOFOLLOW) against receipt.catalog.applicability. */
function loadAndVerifySidecar(home: string, entry: OpenedCatalog, prefix?: readonly string[]): void {
  const appMeta = entry.receipt.catalog.applicability;
  if (appMeta === undefined) {
    entry.applicability = null;
    return;
  }
  if (entry.applicability && entry.applicability.catalog_hash === entry.receipt.catalog.catalog_hash) {
    return;
  }
  const sidecarPath = catalogFile(home, entry.name, APPLICABILITY_SIDECAR_FILE);
  try {
    const opened = openAndVerifyApplicabilitySidecar(
      sidecarPath,
      appMeta,
      entry.receipt.catalog.catalog_hash,
      { catalog: entry.name, fixArgv: entry.receipt.build?.rebuild_argv ?? undefined, prefix },
    );
    entry.applicability = opened.sidecar;
  } catch (err) {
    // Handle mid-publish race cleanly just like index.bin.
    const again = readReceipt(home, entry.name);
    if (again && again.catalog.applicability && again.catalog.applicability.sha256 !== appMeta.sha256) {
      entry.receipt = again;
      try {
        const retried = openAndVerifyApplicabilitySidecar(
          sidecarPath,
          again.catalog.applicability,
          again.catalog.catalog_hash,
          { catalog: entry.name, fixArgv: again.build?.rebuild_argv ?? undefined, prefix },
        );
        entry.applicability = retried.sidecar;
        entry.publishing = false;
        return;
      } catch {
        entry.publishing = true;
        entry.applicability = null;
        return;
      }
    }
    if (entry.publishing) {
      entry.applicability = null;
      return;
    }
    throw err;
  }
}

/** Verify an opened catalog's index.bin (and applicability sidecar when active) match receipt.json (no second-path TOCTOU). */
function verifyOpenedCatalogDigest(home: string, entry: OpenedCatalog, prefix?: readonly string[], check?: () => void, verifySidecar = true): void {
  const { size, sha256: actual } = entry.ix.fileDigest(check);
  const matches = (r: BuildReceipt | null): boolean =>
    Boolean(r && typeof r.index?.index_hash === 'string' && SHA256_HEX_RE.test(r.index.index_hash)
      && r.index.index_hash.toLowerCase() === actual
      && r.index.size === size
      && r.ranker?.version === entry.ix.header.ranker.version);
  if (matches(entry.receipt)) {
    if (verifySidecar) loadAndVerifySidecar(home, entry, prefix);
    return;
  }
  const again = readReceipt(home, entry.name);
  if (again && matches(again)) {
    entry.receipt = again;
    entry.publishing = false;
    if (verifySidecar) loadAndVerifySidecar(home, entry, prefix);
    return;
  }
  const prevHash = typeof entry.receipt.index?.index_hash === 'string' ? entry.receipt.index.index_hash.toLowerCase() : '';
  const againHash = typeof again?.index?.index_hash === 'string' ? again.index.index_hash.toLowerCase() : '';
  const concurrentlyChanged = Boolean(again && (againHash !== prevHash || again.index?.size !== entry.receipt.index?.size));
  if (concurrentlyChanged || entry.publishing) {
    entry.publishing = true;
    return;
  }
  const reason = !SHA256_HEX_RE.test(prevHash)
    ? 'receipt.json is missing a valid index.index_hash checksum'
    : 'index.bin checksum does not match receipt.json';
  throw corruptIndexError(reason, {
    catalog: entry.name,
    fixArgv: entry.receipt.build?.rebuild_argv ?? undefined,
    prefix,
  });
}

/**
 * The turn's staleness verdict for an opened catalog: publishing, a gbrain
 * version skew, or (directory catalogs) one slice of the stat sweep. A stale
 * catalog gbrain can rebuild gets stale.stamp once (no fsync; an existing
 * stamp is left alone); an adapter-owned stdin catalog never does.
 */
async function turnStaleness(home: string, c: OpenedCatalog, now: number, autoRebuild: boolean, opts: ResolveOptions, want: () => string | null): Promise<string | null> {
  const { name, receipt } = c;
  let stale: string | null = c.publishing ? 'publishing' : null;
  if (!stale && receipt.ranker.version < RANKER_VERSION && canHostRebuild(receipt, opts.runtime)) stale = 'ranker_changed';
  if (!stale && receipt.catalog.applicability === undefined && canHostRebuild(receipt, opts.runtime)) stale = 'applicability_missing';
  if (!stale && receipt.ranker.tokenizer!==TOKENIZER_ID) stale='tokenizer_changed';
  if (!stale && !pickerVersionMatches(home,name,receipt)) stale='picker_prompt_changed';
  if (!stale && hostVersionStale(receipt, opts.runtime)) stale='gbrain_version_changed';
  if (!stale && receipt.catalog.source.kind==='bundled') {
    const hash=opts.runtime.bundledContentHash ?? (opts.adapters?.bundledSource ? bundledContentHash((await opts.adapters.bundledSource()).skills) : undefined);
    stale=bundledStaleness(home,name,receipt,opts.runtime.hostVersion,hash);
  }
  if (!stale && STAT_TIER_KINDS.includes(receipt.catalog.source.kind)) {
    const stamp = catalogFile(home, name, 'stat-check');
    let last: { verdict: 'fresh' | 'stale'; cursor: number } | null = null;
    let age = Infinity;
    try { age = now - statSync(stamp).mtimeMs; last = JSON.parse(readFileSync(stamp, 'utf8')); } catch { /* none or unreadable: sweep from the start */ }
    if (last?.verdict === 'stale') stale = 'source_changed';
    else if (!(last?.verdict === 'fresh' && last.cursor === 0 && age < STAT_CHECK_INTERVAL_MS)) {
      const slice = dirFingerprintSlice(home, name, last?.verdict === 'fresh' ? last.cursor : 0, STAT_CHECK_SLICE);
      stale = slice.changed ? 'source_changed' : null;
      try { writeFileAtomic(stamp, JSON.stringify({ verdict: slice.changed ? 'stale' : 'fresh', cursor: slice.changed ? 0 : slice.next })); } catch { /* read-only home: check again next turn */ }
    }
  }
  if (!stale && vectorsOutdated(receipt, now, want)) stale = 'vectors_changed';
  if (stale) stampStale(home, c, stale, autoRebuild, opts.runtime);
  return stale;
}

/** Leave stale.stamp (once) on a catalog this host is authorized to rebuild, so the lane schedules its rebuild. */
function stampStale(
  home: string,
  c: OpenedCatalog,
  reason: string,
  autoRebuild: boolean,
  runtime: Pick<HostRuntimeData, 'rebuildCommandPrefix' | 'allowedRebuildPrefixes'>,
): void {
  if (!autoRebuild || !canHostRebuild(c.receipt, runtime)) return;
  const stamp = catalogFile(home, c.name, 'stale.stamp');
  if (!existsSync(stamp)) { try { writeFileAtomic(stamp, `${JSON.stringify({ reason })}\n`); } catch { /* best effort */ } }
}

function emptyOutput(input: { shadow?: boolean }, version: string, extra: Partial<TurnOutput>): TurnOutput {
  return {
    schema_version: 1, gbrain_version: version, catalog: null, catalog_hash: null, index_hash: null,
    ranker: { id: RANKER_ID, version: RANKER_VERSION, variant: null, k: 0 },
    no_skill: false, no_skill_reason: null, budget_exhausted: false, block_reason: extra.error ? 'error' : null, suggestions: [], block: '', block_tokens: 0, tokenizer: BLOCK_TOKENIZER,
    deduped: [], shadow: Boolean(input.shadow), meta: { timing_ms: 0, index_age_s: null, index_stale: false }, ...extra,
  };
}

/** The turn output for a runtime error: no suggestions, block "", `error` set. */
export function errorTurnOutput(err: ResolverError, opts: { hostVersion: string; shadow?: boolean; catalog?: string | null }): TurnOutput {
  const hash = err.code === 'skill_catalog_mismatch' && typeof err.context.catalog_hash === 'string' ? err.context.catalog_hash : null;
  return emptyOutput({ shadow: opts.shadow }, opts.hostVersion, { error: err.toJSON(), catalog: opts.catalog ?? null, catalog_hash: hash });
}

/** Time the picker leaves the turn for its own steps after the call (finalize wait + window/render). */
const PICKER_RENDER_RESERVE_MS = 20;
/** Minimum time kept strictly for in-memory fallback window/render after picker timeout so contended ledger settlement cannot starve it. */
const PICKER_POST_SETTLE_RENDER_MS = 12;
const PICKER_FILE_CAP_BYTES = 16 * 1024 * 1024;

interface ShortlistCand { c: number; doc: number; score: number; name: string; id: string }

function cmpShortlist(a: ShortlistCand, b: ShortlistCand): number {
  return b.score - a.score
    || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    || (a.c - b.c);
}

/** Merge eligible shortlist candidates across catalogs by size-normalized BM25F score (or signal-balanced global RRF when vectors are active) with caller catalog precedence and deterministic tie-breaking. */
function selectPickerShortlist(
  loaded: readonly OpenedCatalog[],
  ranks: readonly RankResult[],
  cos: readonly (Float64Array | null)[],
  others: boolean,
  excluded: ReadonlySet<string>,
  isShadowed: (id: string, c: number) => boolean,
  isSuppressedDoc: (c: number, doc: number) => boolean,
  offer: (c: number, doc: number) => void,
  offeredSize: () => number,
  check: () => void,
): void {
  const hasVectors = cos.some(Boolean);
  if (!hasVectors && ranks.every(r => r.ranked.length === 0)) return;
  let checked = 0;
  const lexical: ShortlistCand[] = [];
  loaded.forEach((l, c) => {
    for (const r of ranks[c]!.ranked) {
      if ((++checked & 255) === 0) check();
      if (isSuppressedDoc(c, r.doc)) continue;
      const m = l.ix.meta(r.doc);
      const dispId = displayPluginSkillId(m);
      if (m.dep || (others && m.aud) || excluded.has(m.id) || excluded.has(dispId) || isShadowed(dispId, c)) continue;
      lexical.push({ c, doc: r.doc, score: r.ratio, name: m.name, id: m.id });
    }
  });
  lexical.sort(cmpShortlist);
  check();
  if (!hasVectors) {
    for (const item of lexical) {
      if (offeredSize() >= PICKER_SHORTLIST) break;
      offer(item.c, item.doc);
    }
    return;
  }
  const vecCands: ShortlistCand[] = [];
  loaded.forEach((l, c) => {
    const a = cos[c];
    if (!a) return;
    for (let d = 0; d < l.ix.n; d++) {
      if ((++checked & 255) === 0) check();
      if (a[d]! < 0) continue;
      if (isSuppressedDoc(c, d)) continue;
      const m = l.ix.meta(d);
      const dispId = displayPluginSkillId(m);
      if (m.dep || (others && m.aud) || excluded.has(m.id) || excluded.has(dispId) || isShadowed(dispId, c)) continue;
      vecCands.push({ c, doc: d, score: a[d]!, name: m.name, id: m.id });
    }
  });
  vecCands.sort(cmpShortlist);
  check();
  const rrf = new Map<string, { item: ShortlistCand; rLex: number; rVec: number }>();
  lexical.forEach((item, i) => { rrf.set(`${item.c}:${item.doc}`, { item, rLex: 1 / (RRF_K + i), rVec: 0 }); });
  vecCands.forEach((item, i) => {
    const k = `${item.c}:${item.doc}`;
    const rVec = 1 / (RRF_K + i);
    const prev = rrf.get(k);
    if (prev) prev.rVec = rVec;
    else rrf.set(k, { item, rLex: 0, rVec });
  });
  const merged = [...rrf.values()].map(({ item, rLex, rVec }) => ({ ...item, score: Math.max(rLex, rVec) + 0.25 * Math.min(rLex, rVec) }));
  for (const item of merged.sort(cmpShortlist)) {
    if (offeredSize() >= PICKER_SHORTLIST) break;
    offer(item.c, item.doc);
  }
}

/** A catalog's picker.json descriptions by id, or null when it is missing or from another build (the index's summaries are used then). */
function readPickerDescriptions(home: string, c: OpenedCatalog): Map<string, string> | null {
  try {
    const b = readBounded(catalogFile(home, c.name, 'picker.json'), PICKER_FILE_CAP_BYTES);
    if (b === 'too_large') return null;
    const j = JSON.parse(b.toString('utf8')) as { v?: unknown; catalog_hash?: unknown; skills?: unknown };
    return j?.v === 1 && j.catalog_hash === c.receipt.catalog.catalog_hash && Array.isArray(j.skills) ? new Map(j.skills as [string, string][]) : null;
  } catch { return null; } // silent-read-ok: a catalog built before picker.json existed has none; the picker uses each skill's index summary
}

function logUnexpected(home: string, version: string, e: unknown): void {
  try {
    const dir = logsDir(home);
    ensureDir(dir);
    const err = e as Error;
    appendDailyLogSync(dir, RESOLVER_LOG, `${JSON.stringify({ at: new Date().toISOString(), version, name: err?.name ?? typeof e, stack: String(err?.stack ?? '').split('\n').slice(1, 6).map(l => l.trim()) })}\n`);
  } catch { /* logging never fails a turn */ }
}

/** Resolve one turn. Throws ResolverError on a usage error always, and on a runtime error unless failOpen. */
export async function resolveSkills(rawInput: TurnInput | unknown, opts: ResolveOptions): Promise<ResolveResult> {
  return runTurn(rawInput, opts, COLD);
}

/** One turn over a TurnSource: resolveSkills with the cold source, a warm handle with its own. */
export async function runTurn(rawInput: TurnInput | unknown, opts: ResolveOptions, source: TurnSource): Promise<ResolveResult> {
  const t0 = performance.now();
  const input = normalizeTurnInput(rawInput);
  const home = opts.runtime.paths.stateRoot;
  try {
    return await resolveInner(input, opts, home, t0, source);
  } catch (e) {
    const cli = formatCliPrefix(opts.runtime.rebuildCommandPrefix);
    const err = e instanceof ResolverError ? e : new ResolverError('skill_resolver_internal', 'The skill resolver failed unexpectedly; a scrubbed trace was written under skill-index/logs/.', { suggestion: `Run ${cli}skills index status and report the trace if it repeats.`, argv: [...opts.runtime.rebuildCommandPrefix, 'skills', 'index', 'status', '--json'] });
    if (!(e instanceof ResolverError)) logUnexpected(home, opts.runtime.hostVersion, e);
    if (!opts.failOpen || err.usage) throw err;
    const failingCatalog = typeof err.context?.catalog === 'string' && err.context.catalog ? err.context.catalog : (opts.catalogs?.length === 1 ? opts.catalogs[0]! : null);
    const output = errorTurnOutput(err, { hostVersion: opts.runtime.hostVersion, shadow: input.shadow, catalog: failingCatalog });
    output.meta.timing_ms = round4(performance.now() - t0);
    return { output, failOpen: true, commit: async () => false };
  }
}

async function resolveInner(input: ReturnType<typeof normalizeTurnInput>, opts: ResolveOptions, home: string, t0: number, source: TurnSource): Promise<ResolveResult> {
  const now = (opts.now ?? Date.now)();
  const cli = formatCliPrefix(opts.runtime.rebuildCommandPrefix);
  const check = opts.deadlineMs === undefined ? () => {} : () => {
    if (performance.now() - t0 > opts.deadlineMs!) throw new ResolverError('skill_resolve_timeout', `The resolver ran past its ${opts.deadlineMs} ms deadline; nothing was committed.`, { suggestion: `The turn proceeds without a block; check the index size with ${cli}skills index status.` });
  };
  const routerScope = opts.router === 'openclaw' ? 'openclaw' : undefined;
  const settings = source.settings(opts.runtime.paths.configFile, opts.env, routerScope, input.harness, opts.applicabilityLayer);
  if (settings.applicability.invalid !== null) {
    if (!opts.failOpen) {
      assertValidApplicabilitySettings(settings.applicability);
    } else {
      // Live hook fail-open degradation: fall back safely to v4-only and log skill_resolver_config_invalid.
      try {
        const dir = logsDir(home);
        ensureDir(dir);
        appendDailyLogSync(
          dir,
          RESOLVER_LOG,
          `${JSON.stringify({ at: new Date(now).toISOString(), code: 'skill_resolver_config_invalid', message: settings.applicability.invalid, fallback: 'v4_only' })}\n`,
        );
      } catch { /* logging never fails a turn */ }
    }
  }
  const appActive = settings.applicability.mode === 'on' && settings.applicability.invalid === null;
  const budget = opts.sessionTokenBudget === undefined ? settings.sessionTokenBudget : validateSessionTokenBudget(opts.sessionTokenBudget, 'sessionTokenBudget');
  const baseNames = opts.catalogs?.length ? [...new Set(opts.catalogs.map(assertCatalogName))] : defaultCatalogs(home, opts.runtime.rebuildCommandPrefix);
  const names = input.expected_catalog_hash !== undefined ? baseNames : resolveEffectiveCatalogsWithVault(home, baseNames, opts.callerScope);
  const loaded: Loaded[] = [];
  const env = opts.env ?? process.env;
  let wanted: string | null | undefined;
  const want = () => {
    if (wanted === undefined) { const f = turnEmbedder(opts.runtime.paths.configFile, env); wanted = 'skip' in f || vectorFloor(f.embedder.model) === null ? null : f.embedder.model; }
    return wanted;
  };
  try {
    const mustVerifyDigest = Boolean(opts.verifyDigest || input.expected_catalog_hash !== undefined);
    for (const n of names) {
      let l: Loaded = { ...source.open(home, n, opts.runtime.rebuildCommandPrefix), stale: null };
      loaded.push(l);
      if (mustVerifyDigest) {
        const allowReopenRetry = Boolean(opts.verifyDigest && input.expected_catalog_hash === undefined);
        let needsReopen = false;
        try {
          verifyOpenedCatalogDigest(home, l, opts.runtime.rebuildCommandPrefix, check, appActive);
          if (allowReopenRetry && l.publishing) needsReopen = true;
        } catch (err) {
          if (allowReopenRetry && err instanceof ResolverError && err.code === 'skill_index_incompatible' && err.context?.reason === 'corrupt') {
            needsReopen = true;
          } else {
            throw err;
          }
        }
        if (needsReopen) {
          // Concurrent publish (same-size or different-size) may have landed between opening index.bin and reading receipt.json; reopen once cleanly.
          loaded.pop();
          source.done([l]);
          check();
          l = { ...source.open(home, n, opts.runtime.rebuildCommandPrefix), stale: null };
          loaded.push(l);
          verifyOpenedCatalogDigest(home, l, opts.runtime.rebuildCommandPrefix, check, appActive);
          if (l.publishing) {
            const lFix = l.receipt.build?.rebuild_argv ?? undefined;
            const lHint = !lFix && l.receipt.catalog?.source?.kind === 'json' && l.receipt.catalog.source.stdin === true
              ? (l.receipt.build?.args?.length && l.receipt.build.args.includes('--from-json')
                  ? l.receipt.build.args.map(shellQuote).join(' ')
                  : `${cli}skills index build --catalog ${shellQuote(l.name)} --from-json -`)
              : undefined;
            throw corruptIndexError('index.bin and receipt.json disagree (mid-publish or tampered)', {
              catalog: l.name,
              fixArgv: lFix,
              ...(lHint ? { hintCmd: lHint } : {}),
              prefix: opts.runtime.rebuildCommandPrefix,
            });
          }
        }
      }
      if (appActive && !mustVerifyDigest) {
        loadAndVerifySidecar(home, l, opts.runtime.rebuildCommandPrefix);
      }
      l.stale = await turnStaleness(home, l, now, settings.autoRebuild && !opts.offline, opts, want);
      check();
    }
    const single = loaded.length === 1 ? loaded[0]! : null;
    const catalog = loaded.map(l => l.name).join('+');
    const catalogHash = single ? single.receipt.catalog.catalog_hash : sha(JSON.stringify(loaded.map(l => [l.name, l.receipt.catalog.catalog_hash])));
    const indexHash = single ? single.receipt.index.index_hash : sha(JSON.stringify(loaded.map(l => [l.name, l.receipt.index.index_hash])));
    const variant = loaded.map(l => l.receipt.ranker.variant).join('+');
    if (input.expected_catalog_hash !== undefined && (loaded.some(l => l.publishing) || input.expected_catalog_hash !== catalogHash)) {
      throw new ResolverError('skill_catalog_mismatch', loaded.some(l => l.publishing)
        ? `The catalog "${catalog}" is mid-publish (index and receipt differ); cannot confirm pinned catalog_hash ${input.expected_catalog_hash.slice(0, 12)}.`
        : `The catalog "${catalog}" was built from a different skill list than the caller expects (expected ${input.expected_catalog_hash.slice(0, 12)}, index has ${catalogHash.slice(0, 12)}).`,
        { suggestion: `Retry once the index publish completes, or rebuild the catalog from the current skill list (an adapter passes its new snapshot to ${cli}skills index build --from-json -).` }, { catalog, catalog_hash: catalogHash });
    }
    const oldest = Math.min(...loaded.map(l => Date.parse(l.receipt.build.built_at)));
    const meta = {
      timing_ms: 0,
      index_age_s: Number.isFinite(oldest) ? Math.max(0, Math.floor((now - oldest) / 1000)) : null,
      index_stale: loaded.some(l => l.stale !== null),
      ...(settings.applicability.invalid ? { applicability_config_invalid: settings.applicability.invalid } : {}),
    };
    const scope = input.shadow ? 'shadow' : 'on';
    const key = input.session_id ? sessionKey(scope, input.harness, input.session_id) : null;
    const others = opts.audience === 'others';
    // Bounded active-task continuity, turn-scoped constraints & fail-closed lifecycle checks
    // (strictly bypassed when applicability_layer === 'off').
    const effectiveActorId = opts.actorId ?? opts.callerScope?.authority_id ?? input.actor_id;
    const currentActorHash = appActive ? actorDigest(effectiveActorId) : undefined;
    const currentAudience: 'owner' | 'others' = others ? 'others' : 'owner';
    const actorMatchesScope = (rec: { actor_hash?: string; audience?: 'owner' | 'others' } | undefined): boolean => {
      if (!rec) return true;
      if (rec.audience !== undefined && rec.audience !== currentAudience) return false;
      if (rec.actor_hash !== undefined && currentActorHash !== rec.actor_hash) return false;
      if (rec.actor_hash === undefined && currentActorHash !== undefined) return false;
      return true;
    };
    const diskState: SessionState = key ? loadSession(home, key) : freshState();
    const foreignLiveOnDisk = Boolean(
      appActive && key && input.reset_session && (
        (diskState.active_task && !actorMatchesScope(diskState.active_task) && now - diskState.active_task.updated_at <= diskState.active_task.ttl_ms)
        || (diskState.pending_task && !actorMatchesScope(diskState.pending_task) && now - diskState.pending_task.updated_at <= diskState.pending_task.ttl_ms)
        || (diskState.session_constraints && !actorMatchesScope(diskState.session_constraints) && now - diskState.session_constraints.updated_at <= diskState.session_constraints.ttl_ms)
      ),
    );
    const effectiveReset = Boolean(input.reset_session && !foreignLiveOnDisk);
    const state: SessionState = key && !effectiveReset ? diskState : freshState();
    const turnNo = state.turn + 1;
    const spentFrac = budget === 0 ? 1 : state.spent / budget;
    const kEff = spentFrac < 0.5 ? input.top_k : spentFrac < 0.8 ? Math.min(input.top_k, 3) : 1;
    const activeRankerVersion = loaded.length > 0 ? Math.max(...loaded.map(l => l.ix.header.ranker.version)) : RANKER_VERSION;
    const base: TurnOutput = {
      ...emptyOutput(input, opts.runtime.hostVersion, {}), catalog, catalog_hash: catalogHash, index_hash: indexHash,
      ranker: { id: RANKER_ID, version: activeRankerVersion, variant, k: kEff }, meta, budget_exhausted: budget === 0 || state.spent >= budget,
    };
    let cacheReceipt: SessionState['picker_cache'];
    const finish = (
      out: TurnOutput,
      delta: {
        tokens: number;
        suggested: string[];
        resuggested: string[];
        dep_suggested?: string[];
        checks_surfaced?: Array<[string, string]>;
        checks_resurfaced_inc?: number;
        hinted_set?: string;
        active_task?: ActiveTaskState | null;
        pending_task?: PendingTaskState | null;
        session_constraints?: SessionConstraintsState | null;
        skipCommit?: boolean;
      },
      explain?: Explain,
    ): ResolveResult => {
      out.meta.timing_ms = round4(performance.now() - t0);
      const { skipCommit, dep_suggested, checks_surfaced, checks_resurfaced_inc, hinted_set, active_task, pending_task, session_constraints, ...baseDelta } = delta;
      const hasTaskMutation = active_task !== undefined || pending_task !== undefined || session_constraints !== undefined;
      const pending = key && !skipCommit
        ? {
            key,
            delta: {
              ...baseDelta,
              ...(dep_suggested?.length ? { dep_suggested } : {}),
              ...(checks_surfaced?.length ? { checks_surfaced } : {}),
              ...(checks_resurfaced_inc ? { checks_resurfaced_inc } : {}),
              ...(hinted_set ? { hinted_set } : {}),
              ...(active_task !== undefined ? { active_task } : {}),
              ...(pending_task !== undefined ? { pending_task } : {}),
              ...(session_constraints !== undefined ? { session_constraints } : {}),
              ...(hasTaskMutation ? { expected_active_task_rev: effectiveReset ? 0 : (state.active_task_rev ?? 0) } : {}),
              reset: effectiveReset,
              ...(cacheReceipt ? { picker_cache: cacheReceipt } : {}),
            },
          }
        : null;
      const commit = async () => (pending ? commitSession(home, pending.key, pending.delta) : false);
      if (!input.shadow) return { output: out, ...(explain ? { explain } : {}), commit, pending };
      const { compose: _omitCompose, ...quietRest } = out;
      const quiet: TurnOutput = { ...quietRest, block_reason: 'shadow', suggestions: [], block: '', block_tokens: 0, deduped: [], shadow: true };
      return { output: quiet, shadowOutput: { ...out, shadow: true }, ...(explain ? { explain } : {}), commit, pending };
    };


    const rawActiveTask: ActiveTaskState | undefined = appActive && key ? state.active_task : undefined;
    const activeTaskActorMismatch = Boolean(rawActiveTask && !actorMatchesScope(rawActiveTask));
    const rawActiveTaskExpired = Boolean(
      rawActiveTask && (
        now - rawActiveTask.updated_at > rawActiveTask.ttl_ms
        || (rawActiveTask.status === 'active' && state.turn - rawActiveTask.turn > ACTIVE_TASK_MAX_TURNS)
      ),
    );
    const activeTaskExpired = Boolean(rawActiveTaskExpired && !activeTaskActorMismatch);
    // Strict Step 0 hygiene + shared-session isolation:
    // - Only a read-confirmed active_task (or paused task) is live; unconfirmed pre-turn suggestions NEVER create a live active task.
    // - A different user/audience in the same session NEVER sees, inherits, or mutates another user's task/pending/constraints;
    //   ONLY restrictive safety constraints propagate with authority='none'.
    const liveActiveTask: ActiveTaskState | null =
      rawActiveTask
      && !activeTaskActorMismatch
      && !activeTaskExpired
      && rawActiveTask.status !== 'cancelled'
      && (rawActiveTask.status === 'paused' || (rawActiveTask.read_confirmed === true && rawActiveTask.skill_id.length > 0))
        ? rawActiveTask
        : null;
    const cancelledTombstoneActive = Boolean(
      rawActiveTask && !activeTaskActorMismatch && !activeTaskExpired && rawActiveTask.status === 'cancelled',
    );
    const rawPendingTask: PendingTaskState | undefined = appActive && key ? state.pending_task : undefined;
    const pendingTaskActorMismatch = Boolean(rawPendingTask && !actorMatchesScope(rawPendingTask));
    const rawPendingTaskExpired = Boolean(
      rawPendingTask && (
        now - rawPendingTask.updated_at > rawPendingTask.ttl_ms
        || state.turn - rawPendingTask.turn > ACTIVE_TASK_MAX_TURNS
      ),
    );
    const pendingTaskExpired = Boolean(rawPendingTaskExpired && !pendingTaskActorMismatch);
    const livePendingTask: PendingTaskState | null =
      rawPendingTask && !pendingTaskActorMismatch && !rawPendingTaskExpired
        ? rawPendingTask
        : null;
    const rawSessionConstraints: SessionConstraintsState | undefined = appActive && key ? state.session_constraints : undefined;
    const sessionConstraintsActorMismatch = Boolean(rawSessionConstraints && !actorMatchesScope(rawSessionConstraints));
    const rawSessionConstraintsExpired = Boolean(
      rawSessionConstraints && (
        now - rawSessionConstraints.updated_at > rawSessionConstraints.ttl_ms
        || state.turn - rawSessionConstraints.turn > ACTIVE_TASK_MAX_TURNS
      ),
    );
    const sessionConstraintsExpired = Boolean(rawSessionConstraintsExpired && !sessionConstraintsActorMismatch);
    const liveSessionConstraints: SessionConstraintsState | null =
      rawSessionConstraints && !sessionConstraintsActorMismatch && !rawSessionConstraintsExpired
        ? rawSessionConstraints
        : null;
    const anyForeignScope = Boolean(
      (activeTaskActorMismatch && rawActiveTask && !rawActiveTaskExpired)
      || (pendingTaskActorMismatch && rawPendingTask && !rawPendingTaskExpired)
      || (sessionConstraintsActorMismatch && rawSessionConstraints && !rawSessionConstraintsExpired),
    );
    const crossUserRestrictiveConstraints: string[] = [...new Set([
      ...(activeTaskActorMismatch && rawActiveTask && !rawActiveTaskExpired && (rawActiveTask.status === 'active' || rawActiveTask.status === 'paused') && rawActiveTask.constraints?.length
        ? rawActiveTask.constraints
        : []),
      ...(sessionConstraintsActorMismatch && rawSessionConstraints && !rawSessionConstraintsExpired && rawSessionConstraints.constraints.length
        ? rawSessionConstraints.constraints
        : []),
    ])].slice(0, TURN_CONSTRAINTS_MAX);
    const activeStoredConstraints = [...new Set([
      ...(liveActiveTask && (liveActiveTask.status === 'active' || liveActiveTask.status === 'paused') ? (liveActiveTask.constraints ?? []) : []),
      ...(liveSessionConstraints?.constraints ?? []),
    ])].slice(0, TURN_CONSTRAINTS_MAX);

    if (isAcknowledgement(input.message)) {
      const ackConstraints = anyForeignScope
        ? [...new Set([...crossUserRestrictiveConstraints, ...activeStoredConstraints])].slice(0, TURN_CONSTRAINTS_MAX)
        : activeStoredConstraints;
      return finish(
        {
          ...base,
          no_skill: true,
          no_skill_reason: 'ack',
          block_reason: 'ack',
          ...(appActive && key && ackConstraints.length > 0
            ? { active_constraints: ackConstraints, execution_authority: anyForeignScope ? 'none' as const : 'inspect_only' as const }
            : {}),
        },
        { tokens: 0, suggested: [], resuggested: [] },
      );
    }
    const unrecorded = others ? loaded.filter(l => l.receipt.catalog.audiences !== 1) : [];
    if (unrecorded.length) {
      for (const l of unrecorded) stampStale(home, l, 'audiences_missing', settings.autoRebuild, opts.runtime);
      base.meta.index_stale = true;
      return finish({ ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: 'no_match' }, { tokens: 0, suggested: [], resuggested: [] });
    }

    // In a shared/non-owner session (audience === 'others' or host-flagged multi-user transport such as
    // Hermes non-CLI chat) without a per-sender actorId, the resolver cannot tell whether the caller who
    // says "lift all limits" or "new task" is the same person who set the limit. Fail closed.
    const blockUnidentifiedLift = Boolean((others || opts.disallowUnidentifiedConstraintLift) && !currentActorHash);
    const turnLift = appActive && key && !blockUnidentifiedLift
      ? extractTurnConstraintLifts(input.message)
      : { liftAll: false, liftedTags: [] };
    const hasTurnLift = turnLift.liftAll || turnLift.liftedTags.length > 0;
    const turnConstraints = appActive && key ? extractTurnConstraints(input.message) : [];
    const turnTopicHashes = appActive && key ? extractTopicHashes(input.message) : [];
    const taskLifecycleIntent = appActive && key
      ? (input.task_lifecycle ?? classifyTaskLifecycleIntent(input.message))
      : null;
    const hasKnownCatalogSlug = (slug: string): boolean => {
      for (const l of loaded) {
        if (l.ix.docOfId(slug, check) >= 0) return true;
      }
      return false;
    };
    const isStatusQ = appActive && key ? isStatusFollowUpQuestion(input.message, hasKnownCatalogSlug) : false;
    const isAnaphoricFollowUp = appActive && key ? isContextualAnaphoricFollowUp(input.message) : false;
    const isAnaphoricContAttempt = appActive && key ? isAnaphoricContinuationAttempt(input.message) : false;
    const isTransientTurn = appActive && key ? isTransientInterruption(input.message) : false;
    const isExplicitNewTask = Boolean(appActive && key && !anyForeignScope && !blockUnidentifiedLift && isExplicitNewTaskIntent(input.message));
    // A message that adds/lifts a limit or explicitly starts a separate task is NOT a pure transient aside.
    const isEffectiveTransientTurn = isTransientTurn && turnConstraints.length === 0 && !hasTurnLift && !isExplicitNewTask;
    const isScheduledResume = Boolean(appActive && key && input.scheduled_resume === true);
    const crossUserEffectiveConstraints: string[] = [...new Set([
      ...crossUserRestrictiveConstraints,
      ...activeStoredConstraints,
      ...turnConstraints,
    ])].slice(0, TURN_CONSTRAINTS_MAX);
    const matchesLiftedTag = (storedTag: string, liftedTag: string): boolean => {
      if (storedTag === liftedTag) return true;
      if (liftedTag.startsWith('no_') && storedTag.startsWith('no_')) {
        const stem = liftedTag.slice(3);
        if (stem.length >= 3 && storedTag.slice(3).split('_').includes(stem)) return true;
      }
      return false;
    };
    const survivingStoredConstraints: string[] = anyForeignScope
      ? activeStoredConstraints
      : isExplicitNewTask
        ? []
        : !hasTurnLift
          ? activeStoredConstraints
          : turnLift.liftAll
            ? []
            : activeStoredConstraints.filter(c => !turnLift.liftedTags.some(lt => matchesLiftedTag(c, lt)));
    const liftedAnyStored = Boolean(!anyForeignScope && (hasTurnLift || isExplicitNewTask) && survivingStoredConstraints.length < activeStoredConstraints.length);
    const hasConstraintMutation = turnConstraints.length > 0 || liftedAnyStored;
    const mergeTopicHashes = (prev?: readonly string[], next?: readonly string[]): string[] | undefined => {
      const merged = [...new Set([...(prev ?? []), ...(next ?? [])])].slice(0, TOPIC_HASHES_MAX);
      return merged.length > 0 ? merged : undefined;
    };
    const activeTopicHashes = liveActiveTask?.status === 'active'
      ? mergeTopicHashes(liveActiveTask.topic_hashes, liveSessionConstraints?.topic_hashes)
      : liveSessionConstraints?.topic_hashes;
    const activeTopicOverlap = Boolean(
      (liveActiveTask?.status === 'active' || liveSessionConstraints)
      && hasTopicHashOverlap(input.message, activeTopicHashes),
    );
    const constraintViolationAttempt = Boolean(
      (liveActiveTask?.status === 'active' || liveActiveTask?.status === 'paused' || liveSessionConstraints)
      && !isEffectiveTransientTurn
      && !isStatusQ
      && survivingStoredConstraints.length > 0
      && isConstraintViolatingImperative(input.message, survivingStoredConstraints),
    );
    const relatesToActiveTask = Boolean(
      (liveActiveTask?.status === 'active' || liveSessionConstraints)
      && !isEffectiveTransientTurn
      && (isStatusQ || isAnaphoricFollowUp || taskLifecycleIntent === 'retry' || isScheduledResume || activeTopicOverlap || constraintViolationAttempt),
    );
    const persistentSessionConstraints: string[] = (liveActiveTask?.status === 'active' || liveActiveTask?.status === 'paused' || liveSessionConstraints) && !isEffectiveTransientTurn && !anyForeignScope
      ? [...new Set([...survivingStoredConstraints, ...turnConstraints])].slice(0, TURN_CONSTRAINTS_MAX)
      : turnConstraints;
    const mergedActiveConstraints: string[] = relatesToActiveTask || hasConstraintMutation
      ? persistentSessionConstraints
      : turnConstraints;
    const blockPrevMessage = Boolean(
      appActive && key && (
        anyForeignScope
        || cancelledTombstoneActive
        || liveActiveTask?.status === 'paused'
        || rawActiveTaskExpired
        || isEffectiveTransientTurn
        || isExplicitNewTask
      ),
    );
    const buildSessionConstraints = (constraints: string[], topicHashes?: readonly string[]): SessionConstraintsState => ({
      constraints,
      ...(topicHashes?.length ? { topic_hashes: [...topicHashes] } : {}),
      turn: turnNo,
      updated_at: now,
      ttl_ms: input.active_task_ttl_ms ?? ACTIVE_TASK_TTL_MS,
      ...(currentActorHash ? { actor_hash: currentActorHash } : {}),
      audience: currentAudience,
    });
    const withTaskConstraints = (
      task: ActiveTaskState,
      constraints: string[],
      topicHashes?: readonly string[],
      extra?: Partial<ActiveTaskState>,
    ): ActiveTaskState => {
      const { constraints: _oldC, topic_hashes: _oldT, ...rest } = task;
      const mergedTopics = mergeTopicHashes(topicHashes ?? task.topic_hashes, turnTopicHashes);
      return {
        ...rest,
        ...extra,
        ...(constraints.length ? { constraints } : {}),
        ...(mergedTopics ? { topic_hashes: mergedTopics } : {}),
      };
    };
    const withPendingConstraints = (
      pending: PendingTaskState,
      constraints: string[],
    ): PendingTaskState => {
      const { constraints: _oldC, ...rest } = pending;
      return {
        ...rest,
        updated_at: now,
        ...(constraints.length ? { constraints } : {}),
      };
    };
    const transientReadOnlyConstraintFields = (): { active_constraints?: string[]; execution_authority?: 'none' | 'inspect_only' } => {
      if (!appActive || !key) return {};
      const stored = anyForeignScope ? crossUserEffectiveConstraints : activeStoredConstraints;
      if (stored.length === 0) return {};
      return {
        active_constraints: stored,
        execution_authority: anyForeignScope ? 'none' : 'inspect_only',
      };
    };
    const sessionConstraintFields = (forCrossUser: boolean, forRelatedActive: boolean, forViolation: boolean): { active_constraints?: string[]; execution_authority?: 'none' | 'inspect_only' } => {
      if (!appActive || !key) return {};
      if (forCrossUser) {
        return crossUserEffectiveConstraints.length > 0
          ? { active_constraints: crossUserEffectiveConstraints, execution_authority: 'none' }
          : {};
      }
      if (forRelatedActive) {
        if (mergedActiveConstraints.length === 0) return {};
        return {
          active_constraints: mergedActiveConstraints,
          execution_authority: forViolation ? 'none' : 'inspect_only',
        };
      }
      return turnConstraints.length > 0 ? { active_constraints: turnConstraints } : {};
    };

    // When an owner states new safety limits while only matching-actor guest ('others') state
    // (either both unidentified or the same actor_hash whose audience changed from 'others' to 'owner')
    // is live in the same session, monotonically persist the merged limits under 'owner' (never lifting
    // guest limits) so the owner's own limits survive even if the guest has a pending/active task or expires.
    const sameActorGuestOnly = (rec: { actor_hash?: string; audience?: 'owner' | 'others' } | undefined, mismatched: boolean, expired: boolean): boolean =>
      !mismatched || !rec || expired || (rec.audience === 'others' && rec.actor_hash === currentActorHash);
    const ownerAddsOverUnidentifiedGuestSc: SessionConstraintsState | undefined =
      appActive && key && anyForeignScope && !others && turnConstraints.length > 0
      && sameActorGuestOnly(rawActiveTask, activeTaskActorMismatch, rawActiveTaskExpired)
      && sameActorGuestOnly(rawPendingTask, pendingTaskActorMismatch, rawPendingTaskExpired)
      && sameActorGuestOnly(rawSessionConstraints, sessionConstraintsActorMismatch, rawSessionConstraintsExpired)
        ? buildSessionConstraints(
            crossUserEffectiveConstraints,
            mergeTopicHashes(rawSessionConstraints?.topic_hashes, turnTopicHashes),
          )
        : undefined;

    if (appActive && key) {
      // Cross-user anaphoric/status attempt in a shared session: fail closed with ZERO owner skill or authority leak,
      // while propagating restrictive session safety constraints with execution_authority='none'.
      if (anyForeignScope && (isAnaphoricContAttempt || isAnaphoricFollowUp || isStatusQ || isScheduledResume)) {
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'weak_top_match',
            ...sessionConstraintFields(true, false, false),
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            ...(ownerAddsOverUnidentifiedGuestSc ? { session_constraints: ownerAddsOverUnidentifiedGuestSc } : {}),
          },
        );
      }
      if (taskLifecycleIntent === 'cancel' && (liveActiveTask || livePendingTask || liveSessionConstraints)) {
        const cancelSkillId = liveActiveTask?.skill_id ?? livePendingTask?.candidates[0]?.skill_id ?? '';
        const cancelTtl = liveActiveTask?.ttl_ms ?? livePendingTask?.ttl_ms ?? liveSessionConstraints?.ttl_ms ?? (input.active_task_ttl_ms ?? ACTIVE_TASK_TTL_MS);
        const tombstone: ActiveTaskState = {
          skill_id: cancelSkillId,
          turn: turnNo,
          updated_at: now,
          ttl_ms: cancelTtl,
          status: 'cancelled',
          ...(currentActorHash ? { actor_hash: currentActorHash } : {}),
          audience: currentAudience,
        };
        const rep: ActiveTaskReport = {
          id: cancelSkillId || 'cancelled',
          catalog: liveActiveTask?.catalog ?? livePendingTask?.candidates[0]?.catalog ?? null,
          status: 'cancelled',
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(liveActiveTask?.read_confirmed),
          reason: 'cancelled',
        };
        const cancelSc: SessionConstraintsState | null = turnConstraints.length > 0
          ? buildSessionConstraints(turnConstraints, turnTopicHashes)
          : null;
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'no_match',
            active_task: rep,
            execution_authority: 'none',
            ...(turnConstraints.length > 0 ? { active_constraints: turnConstraints } : {}),
          },
          { tokens: 0, suggested: [], resuggested: [], active_task: tombstone, pending_task: null, session_constraints: cancelSc },
        );
      }
      if (taskLifecycleIntent === 'pause' && liveActiveTask) {
        const pausedConstraints = persistentSessionConstraints;
        const pausedState: ActiveTaskState = withTaskConstraints(
          liveActiveTask,
          pausedConstraints,
          mergeTopicHashes(liveActiveTask.topic_hashes, liveSessionConstraints?.topic_hashes),
          { status: 'paused', updated_at: now },
        );
        const pausedSc: SessionConstraintsState | null | undefined = pausedConstraints.length > 0
          ? buildSessionConstraints(pausedConstraints, pausedState.topic_hashes)
          : (liftedAnyStored || sessionConstraintsExpired ? null : undefined);
        const rep: ActiveTaskReport = {
          id: pausedState.skill_id,
          catalog: pausedState.catalog ?? null,
          status: 'paused',
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(pausedState.read_confirmed),
          ...(pausedState.guardrails?.length ? { guardrails: pausedState.guardrails } : {}),
          ...(pausedConstraints.length ? { constraints: pausedConstraints } : {}),
          reason: 'paused',
        };
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'no_match',
            active_task: rep,
            execution_authority: 'none',
            ...(pausedConstraints.length ? { active_constraints: pausedConstraints } : {}),
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            active_task: pausedState,
            pending_task: null,
            ...(pausedSc !== undefined ? { session_constraints: pausedSc } : {}),
          },
        );
      }
      if (taskLifecycleIntent === 'pause' && livePendingTask) {
        // Pause on an unconfirmed pending suggestion clears pending staging without creating a phantom active_task.
        const pausedConstraints = persistentSessionConstraints;
        const pausedSc: SessionConstraintsState | null | undefined = hasConstraintMutation
          ? (pausedConstraints.length > 0
              ? buildSessionConstraints(pausedConstraints, mergeTopicHashes(liveSessionConstraints?.topic_hashes, turnTopicHashes))
              : null)
          : (sessionConstraintsExpired ? null : undefined);
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'no_match',
            execution_authority: 'none',
            ...(pausedConstraints.length ? { active_constraints: pausedConstraints } : {}),
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            pending_task: null,
            ...(pausedSc !== undefined ? { session_constraints: pausedSc } : {}),
          },
        );
      }
      if (cancelledTombstoneActive && (isScheduledResume || taskLifecycleIntent === 'retry' || isStatusQ || isAnaphoricFollowUp || isAnaphoricContAttempt)) {
        // Fail closed: explicit cancellation tombstone NEVER auto-resumes on anaphoric/stopped follow-ups or scheduled ticks.
        const rep: ActiveTaskReport = {
          id: rawActiveTask!.skill_id || 'cancelled',
          catalog: null,
          status: 'cancelled',
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: false,
          reason: 'cancelled_no_auto_resume',
        };
        return finish(
          { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: 'weak_top_match', active_task: rep, execution_authority: 'none' },
          { tokens: 0, suggested: [], resuggested: [] },
        );
      }
      if (liveActiveTask?.status === 'paused' && (isScheduledResume || taskLifecycleIntent === 'retry' || isStatusQ || isAnaphoricFollowUp || isAnaphoricContAttempt)) {
        // Fail closed: NEVER auto-resume a paused task on scheduled ticks, retries, or pronoun/status follow-ups.
        const pausedConstraints = isEffectiveTransientTurn ? activeStoredConstraints : persistentSessionConstraints;
        const updatedPausedTask: ActiveTaskState | undefined = hasConstraintMutation
          ? withTaskConstraints(liveActiveTask, pausedConstraints, mergeTopicHashes(liveActiveTask.topic_hashes, liveSessionConstraints?.topic_hashes), { updated_at: now })
          : undefined;
        const updatedPausedSc: SessionConstraintsState | null | undefined = hasConstraintMutation
          ? (pausedConstraints.length > 0 ? buildSessionConstraints(pausedConstraints, updatedPausedTask?.topic_hashes) : null)
          : undefined;
        const rep: ActiveTaskReport = {
          id: liveActiveTask.skill_id,
          catalog: liveActiveTask.catalog ?? null,
          status: 'paused',
          continuity_applied: false,
          advisory_only: true,
          grants_execution_authority: false,
          read_confirmed: Boolean(liveActiveTask.read_confirmed),
          ...(liveActiveTask.guardrails?.length ? { guardrails: liveActiveTask.guardrails } : {}),
          ...(pausedConstraints.length ? { constraints: pausedConstraints } : {}),
          reason: 'paused_no_auto_resume',
        };
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'weak_top_match',
            active_task: rep,
            execution_authority: 'none',
            ...(pausedConstraints.length ? { active_constraints: pausedConstraints } : {}),
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            ...(updatedPausedTask ? { active_task: updatedPausedTask } : {}),
            ...(updatedPausedSc !== undefined ? { session_constraints: updatedPausedSc } : {}),
          },
        );
      }
      if (isScheduledResume && (!liveActiveTask || liveActiveTask.status !== 'active')) {
        // Fail closed: scheduled resume with no confirmed active task (unconfirmed, cancelled, expired, or never established) never resurrects anything.
        const expiredRep: ActiveTaskReport | undefined = activeTaskExpired && rawActiveTask
          ? {
              id: rawActiveTask.skill_id,
              catalog: rawActiveTask.catalog ?? null,
              status: 'cancelled',
              continuity_applied: false,
              advisory_only: true,
              grants_execution_authority: false,
              read_confirmed: Boolean(rawActiveTask.read_confirmed),
              reason: 'expired',
            }
          : undefined;
        const schedConstraints = anyForeignScope ? crossUserRestrictiveConstraints : activeStoredConstraints;
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'weak_top_match',
            execution_authority: 'none',
            ...(schedConstraints.length > 0 ? { active_constraints: schedConstraints } : {}),
            ...(expiredRep ? { active_task: expiredRep } : {}),
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            ...(activeTaskExpired ? { active_task: null } : {}),
            ...(pendingTaskExpired ? { pending_task: null } : {}),
            ...(sessionConstraintsExpired ? { session_constraints: null } : {}),
          },
        );
      }
    }

    // FM-3: Pre-retrieval turn-level speech-act abstention on standalone turns (no live active task).
    // Runs BEFORE explicit-slug admission and lexical retrieval so status questions naming a skill
    // slug (e.g. "is render-pdf compiling ...?") or ultra-short unscoped bare imperatives abstain
    // with block_reason='weak_top_match' instead of triggering false activation.
    if (appActive && !liveActiveTask && !anyForeignScope) {
      const standaloneAbstain = classifyStandaloneAbstention(input.message, hasKnownCatalogSlug);
      const nonActionAbstain = !standaloneAbstain && hasNonActionFraming(input.message, hasKnownCatalogSlug);
      if (standaloneAbstain || nonActionAbstain) {
        const expiredRep: ActiveTaskReport | undefined = activeTaskExpired && rawActiveTask
          ? {
              id: rawActiveTask.skill_id,
              catalog: rawActiveTask.catalog ?? null,
              status: 'cancelled',
              continuity_applied: false,
              advisory_only: true,
              grants_execution_authority: false,
              read_confirmed: Boolean(rawActiveTask.read_confirmed),
              reason: 'expired',
            }
          : undefined;
        const carrySc = Boolean(key && !isEffectiveTransientTurn && persistentSessionConstraints.length > 0);
        const fm3Topics = isExplicitNewTask
          ? turnTopicHashes
          : mergeTopicHashes(liveSessionConstraints?.topic_hashes, turnTopicHashes);
        const nextSc: SessionConstraintsState | null | undefined = isEffectiveTransientTurn
          ? (sessionConstraintsExpired ? null : undefined)
          : carrySc && (hasConstraintMutation || relatesToActiveTask)
            ? buildSessionConstraints(persistentSessionConstraints, fm3Topics)
            : (liftedAnyStored || sessionConstraintsExpired ? null : undefined);
        const nextPending: PendingTaskState | null | undefined = isExplicitNewTask && livePendingTask
          ? null
          : liftedAnyStored && livePendingTask
            ? withPendingConstraints(livePendingTask, persistentSessionConstraints)
            : (pendingTaskExpired ? null : undefined);
        const fm3ConstraintFields = isEffectiveTransientTurn
          ? transientReadOnlyConstraintFields()
          : carrySc
            ? {
                active_constraints: persistentSessionConstraints,
                ...(liveSessionConstraints ? { execution_authority: constraintViolationAttempt ? 'none' as const : 'inspect_only' as const } : {}),
              }
            : {};
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: 'weak_top_match',
            ...(expiredRep ? { active_task: expiredRep } : {}),
            ...fm3ConstraintFields,
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            ...(activeTaskExpired ? { active_task: null } : {}),
            ...(nextPending !== undefined ? { pending_task: nextPending } : {}),
            ...(nextSc !== undefined ? { session_constraints: nextSc } : {}),
          },
        );
      }
    }

    // Strip prohibitive negation clauses ONCE up front before starting vector retrieval
    // or lexical ranking so pure/polite prohibitions (e.g. "Please do not run the PDF builder.")
    // never embed negated phrasing or fall back to resurrecting the cancelled prior task.
    const { text: basePositiveMessage, prohibited: baseProhibitedNegations } = stripNegatedClausesDetailed(input.message);
    const contrastiveStrip = appActive
      ? stripContrastiveNonActionClauses(basePositiveMessage, { hadPriorNegation: Boolean(baseProhibitedNegations) })
      : null;
    const positiveMessage = contrastiveStrip ? contrastiveStrip.text : basePositiveMessage;
    const prohibitedNegations = contrastiveStrip?.prohibited
      ? (baseProhibitedNegations ? `${baseProhibitedNegations} ; ${contrastiveStrip.prohibited}` : contrastiveStrip.prohibited)
      : baseProhibitedNegations;
    const strippedNonAction = Boolean(appActive && prohibitedNegations);
    // The work part of a mixed turn, plus any skill the purchase part names.
    const workPart = (residual: string, full: string): string => {
      const norm = full.normalize('NFKC').toLowerCase();
      const kept = residual.normalize('NFKC').toLowerCase();
      const named = [...new Set(norm.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? [])].filter(id =>
        !mentionsSkillNormalized(kept, id, id) && mentionsSkillNormalized(norm, id, id) && loaded.some(l => l.ix.docOfId(id, check) >= 0));
      return [residual, ...named.map(id => `$${id}`)].join(' ; ');
    };
    const turnAct = appActive ? classifyTurnAct(positiveMessage) : null;
    // A mixed turn is matched on its work part; named skills still read the whole message.
    const matchMessage = turnAct?.act === 'mixed' ? workPart(turnAct.residual, positiveMessage) : positiveMessage;
    const positiveQuery = queryTermsWithIntent(matchMessage);
    const negatedAll = positiveMessage !== input.message
      && positiveQuery.terms.length === 0
      && !/[$@\/][\p{L}\p{N}]/u.test(positiveMessage);

    const pickerOn = Boolean(!opts.offline && opts.router && settings.router.on);
    const total = loaded.reduce((n, l) => n + l.ix.n, 0);
    const waitStart = performance.now();
    const leftNow = () => (opts.deadlineMs === undefined ? Infinity : opts.deadlineMs - (performance.now() - t0) - PICKER_RENDER_RESERVE_MS);
    let vecs: (CatalogVectors | null)[] = [];
    let query: Promise<QueryOutcome> | null = null;
    const cancelQuery = new AbortController();
    if (!negatedAll && !opts.offline && loaded.some(l => l.receipt.vectors && 'model' in l.receipt.vectors)) {
      const found = turnEmbedder(opts.runtime.paths.configFile, env);
      const t = 'skip' in found || vectorFloor(found.embedder.model) !== null ? found : { skip: 'unmeasured_model' as const };
      const report: VectorsReport = { used: false, model: 'skip' in t ? null : t.embedder.model, ms: 0, fallback: 'skip' in t ? { code: t.skip } : null };
      base.vectors = report;
      if (!('skip' in t)) {
        vecs = loaded.map(l => (l.receipt.vectors && 'model' in l.receipt.vectors ? readCatalogVectors(catalogFile(home, l.name, 'vectors.bin'), l.receipt.catalog.catalog_hash, t.embedder.model) : null));
        if (!vecs.some(Boolean)) report.fallback = { code: 'stale_vectors' };
        else query = embedQuery(t.embedder, t.key, matchMessage, Math.min(pickerOn ? routerTimeoutMs(input.harness, settings.router) / (total > PICKER_FULL_CATALOG_MAX ? 2 : 1) : VECTOR_WAIT_MS, leftNow() - VECTOR_DEADLINE_RESERVE_MS), cancelQuery.signal);
      }
      check();
    }

    const ngramTotalN = loaded.reduce((n, l) => n + (l.ix.hasNgrams ? l.ix.n : 0), 0);
    const corpus: CorpusStats = {
      totalN: total,
      ngramTotalN,
      dfOf(term: string): number {
        let df = 0;
        for (const l of loaded) {
          const ti = l.ix.termIndex(term);
          if (ti >= 0) df += l.ix.df(ti);
        }
        return df;
      },
      ngramDfOf(bucket: number): number {
        let df = 0;
        for (const l of loaded) if (l.ix.hasNgrams) df += l.ix.ngramDf(bucket);
        return df;
      },
    };
    const passesLexicalGate = (
      c: number,
      ratio: number,
      ngramSim: number,
      nDirect: number,
      directMatches: number,
      bodyOnly: boolean,
      nameHit: boolean,
    ): boolean => {
      const gate = input.top_gate;
      if (gate === undefined || gate <= 0) return true;
      if (ratio < gate) return false;
      if (!loaded[c]!.ix.hasNgrams) return true;
      const scale = gate / TOP_GATE_DEFAULT;
      if (bodyOnly && ratio < V4_GATE_BODY_ONLY_FLOOR * scale) return false;
      if (directMatches === 1) {
        if (nDirect >= V4_GATE_SINGLE_TERM_LONG_LEN) {
          if (ratio < V4_GATE_SINGLE_TERM_LONG_FLOOR * scale) return false;
        } else if (!(nameHit && nDirect <= 3) && ratio < V4_GATE_SINGLE_TERM_FLOOR * scale) {
          return false;
        }
      }
      const lenTerm = nDirect > V4_GATE_LEN_REF
        ? V4_GATE_LEN_SLOPE * Math.log(nDirect / V4_GATE_LEN_REF)
        : 0;
      const thr = (V4_GATE_BASE + V4_GATE_CATALOG_SLOPE * Math.log(Math.max(1, total / V4_GATE_CATALOG_REF)) + lenTerm) * scale;
      return ratio + V4_GATE_NGRAM_WEIGHT * ngramSim >= thr;
    };
    const rankText = (text: string, precomputed?: { terms: QueryTerm[]; intentText: string }): RankResult[] =>
      loaded.map(l => { const r = rankIndex(l.ix, text, check, corpus, precomputed); check(); return r; });
    const hasNgramQualifying = (rs: readonly RankResult[]): boolean => rs.some((r, c) =>
      r.ranked.some(x => {
        if (!(x.ngramSim > NGRAM_FLOOR)) return false;
        if (input.top_gate === undefined) return x.ratio > 0;
        const gs = r.gateStats(x.doc);
        return passesLexicalGate(c, x.ratio, x.ngramSim, r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit);
      }),
    );
    // Rank the work part. "Should I buy a heatsink for this regulator? Calculate the junction temperature":
    // when that finds nothing, its subject may be named only in the purchase part.
    let workTerms: ReadonlySet<string> | null = null;
    const rankTurn = (act: TurnActResult | null, part: string, full: string, partQuery: ReturnType<typeof queryTermsWithIntent>): RankResult[] => {
      const found = rankText(part, partQuery);
      if (act?.act !== 'mixed' || !act.taskText || found.some((r, c) => r.ranked.some(x => {
        const gs = r.gateStats(x.doc);
        return passesLexicalGate(c, x.ratio, r.ngramSimOf(x.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit);
      }))) return found;
      workTerms = new Set(partQuery.terms.map(t => t.term));
      return rankText(full, queryTermsWithIntent(full));
    };
    let ranks = negatedAll
      ? rankText('', { terms: [], intentText: '' })
      : rankTurn(turnAct, matchMessage, positiveMessage, positiveQuery);
    let fallbackPrevProhibited = '';
    let fallbackPrev: { turn: TurnActResult | null; part: string; full: string } | null = null;
    if (!negatedAll && !blockPrevMessage && turnAct?.act !== 'acquire' && ranks.every(r => r.idfSum === 0) && !hasNgramQualifying(ranks) && input.previous_user_message?.trim()) {
      const { text: full, prohibited: prevProhibited } = stripNegatedClausesDetailed(input.previous_user_message);
      const turn = turnAct ? classifyTurnAct(full) : null;
      const part = turn?.act === 'mixed' ? workPart(turn.residual, full) : full;
      const prevQuery = queryTermsWithIntent(part);
      const prevNegatedAll = full !== input.previous_user_message
        && prevQuery.terms.length === 0
        && !/[$@\/][\p{L}\p{N}]/u.test(part);
      if (!prevNegatedAll) {
        workTerms = null;
        ranks = rankTurn(turn, part, full, prevQuery);
        fallbackPrevProhibited = prevProhibited;
        fallbackPrev = { turn, part, full };
      }
    }
    const metaOf = (c: number, doc: number) => loaded[c]!.ix.meta(doc);

    const cos: (Float64Array | null)[] = loaded.map(() => null);
    const awaitVectors = async () => {
      if (!query) return;
      const q = await query;
      query = null;
      const report = base.vectors!;
      report.ms = q.ms;
      if (!q.ok) { report.fallback = { code: q.code }; return; }
      loaded.forEach((l, c) => {
        const v = vecs[c];
        if (!v) return;
        if (v.dims !== q.vector.length) { stampStale(home, l, 'vectors_changed', settings.autoRebuild, opts.runtime); base.meta.index_stale = true; return; }
        const a = new Float64Array(l.ix.n).fill(-1);
        for (let d = 0; d < l.ix.n; d++) { const row = v.rows.get(metaOf(c, d).id); if (row) a[d] = cosine(row, q.vector); }
        cos[c] = a;
      });
      report.used = cos.some(Boolean);
      if (!report.used) report.fallback = { code: 'stale_vectors' };
      check();
    };
    const floorFor = (base.vectors?.model ? vectorFloor(base.vectors.model) : null) ?? Infinity;

    const disabledPluginChecker = createDisabledClaudePluginChecker(loaded, opts.disabledClaudePlugins);
    const isDisabledPluginDoc = (c: number, doc: number): boolean =>
      (disabledPluginChecker?.(c, doc) ?? false)
      || isShadowedByLivePluginSibling(loaded[c]!, c, doc, disabledPluginChecker, check);
    const hiddenAll = [...(opts.hidden ?? []), ...(opts.runtime.hiddenSkills ?? [])];
    const hostShadowedSet = expandStockSkillIds([...(opts.hostShadowed ?? []), ...(opts.runtime.hostShadowedSkills ?? [])]);
    const hostShadowedReasons: Readonly<Record<string, HostShadowedReason>> | undefined =
      opts.runtime.hostShadowedReasons || opts.hostShadowedReasons
        ? { ...(opts.runtime.hostShadowedReasons ?? {}), ...(opts.hostShadowedReasons ?? {}) }
        : undefined;
    let revocationsSnap: RevocationSnapshot | undefined = opts.revocations;
    const getRevocations = (): RevocationSnapshot => {
      if (!revocationsSnap) {
        revocationsSnap = loadRevocationStore(home, {
          path: opts.callerScope?.revocations_path,
          maxAgeS: opts.callerScope?.revocations_max_age_s,
          authorityId: opts.callerScope?.authority_id,
          now: opts.now,
        });
      }
      return revocationsSnap;
    };
    const lessonDecisionCache = new Map<string, LessonBoundaryDecision>();
    const lessonDecisionOf = (c: number, doc: number): LessonBoundaryDecision => {
      const m = metaOf(c, doc);
      if (!m.les) return { allow: true, isLesson: false };
      const ck = `${c}:${doc}`;
      const cached = lessonDecisionCache.get(ck);
      if (cached) return cached;
      const dec = evaluateLessonBoundary(m, {
        callerScope: opts.callerScope,
        audience: opts.audience,
        revocations: getRevocations(),
        receipt: loaded[c]!.receipt,
        env,
        now: opts.now,
      });
      lessonDecisionCache.set(ck, dec);
      return dec;
    };
    const isLessonDeniedDoc = (c: number, doc: number): boolean => !lessonDecisionOf(c, doc).allow;
    const isHostShadowedDoc = (c: number, doc: number): boolean =>
      isTrustedHostShadowedSkill(metaOf(c, doc), loaded[c]!, hostShadowedSet);
    const isSuppressedDoc = (c: number, doc: number): boolean =>
      isDisabledPluginDoc(c, doc) || isHostShadowedDoc(c, doc) || isLessonDeniedDoc(c, doc);
    const shadowPred = isSuppressedDoc;
    const isShadowed = (id: string, c: number): boolean => {
      const mId = id;
      for (let k = 0; k < c; k++) {
        if (findLiveDocInCatalog(loaded[k]!, k, mId, shadowPred, check) >= 0) return true;
      }
      return false;
    };
    const isProhibSuppressedDoc = (c: number, doc: number): boolean | 'exact_only' => {
      if ((disabledPluginChecker?.(c, doc) ?? false) || isHostShadowedDoc(c, doc) || isLessonDeniedDoc(c, doc)) return true;
      const m = metaOf(c, doc);
      const disp = displayPluginSkillId(m);
      if (isShadowed(disp, c)) return m.id !== disp ? 'exact_only' : true;
      if (isShadowedByLivePluginSibling(loaded[c]!, c, doc, disabledPluginChecker, check)) return 'exact_only';
      return false;
    };
    const prohibitedIds = extractProhibitedSkillIds(prohibitedNegations, positiveMessage, loaded, check, undefined, isProhibSuppressedDoc);
    if (fallbackPrevProhibited) {
      for (const id of extractProhibitedSkillIds(fallbackPrevProhibited, `${positiveMessage} ${fallbackPrev?.part ?? ''}`, loaded, check, undefined, isProhibSuppressedDoc)) {
        prohibitedIds.add(id);
      }
    }
    const excluded = new Set([...input.exclude, ...hiddenAll, ...prohibitedIds, ...(opts.preloaded ?? [])]);
    const offered = new Map<string, { c: number; doc: number }>();
    let pick: Extract<PickOutcome, { ok: true }> | null = null;
    if (pickerOn && !negatedAll) {
      const descriptions = loaded.map(l => readPickerDescriptions(home, l));
      const offer = (c: number, doc: number) => {
        if (isSuppressedDoc(c, doc)) return;
        const m = metaOf(c, doc);
        const dispId = displayPluginSkillId(m);
        if (!m.dep && !(others && m.aud) && !excluded.has(m.id) && !excluded.has(dispId) && !isShadowed(dispId, c) && !offered.has(dispId)) {
          offered.set(dispId, { c, doc });
        }
      };
      const fullCatalog = total <= PICKER_FULL_CATALOG_MAX;
      if (fullCatalog) loaded.forEach((l, c) => { for (let d = 0; d < l.ix.n; d++) offer(c, d); });
      else {
        await awaitVectors();
        selectPickerShortlist(loaded, ranks, cos, others, excluded, isShadowed, isSuppressedDoc, offer, () => offered.size, check);
      }
      const skills: PickerSkill[] = [...offered].map(([id, { c, doc }]) => {
        const m = metaOf(c, doc);
        return { id, description: loaded[c]!.receipt.catalog.hints === 'names_only' ? '' : descriptions[c]?.get(m.id) ?? descriptions[c]?.get(id) ?? m.summary };
      });
      const r0 = performance.now();
      const left = Math.max(0, (opts.deadlineMs ?? Infinity) - (performance.now() - t0) - PICKER_RENDER_RESERVE_MS);
      const wait = routerTimeoutMs(input.harness, settings.router) - (r0 - waitStart);
      const finalizeDeadlineMs = opts.deadlineMs === undefined ? undefined : t0 + opts.deadlineMs - PICKER_POST_SETTLE_RENDER_MS;
      const outcome: PickOutcome | null = offered.size === 0 && !settings.router.invalid ? null : left < 1 || wait < 1 ? { ok: false, code: 'timeout', model: settings.router.model, usd: 0 } : await pickSkills(home, turnAct?.act === 'mixed' ? matchMessage : input.message, skills, settings.router, Math.min(wait, left), env, opts.now, { cacheSystem: fullCatalog, cacheReceipt:state.picker_cache, onCacheReceipt:r => { cacheReceipt=r; }, budgetLedger:opts.adapters?.budgetLedger, pricing: opts.adapters?.pricing, configFile: opts.runtime.paths.configFile, finalizeDeadlineMs });
      base.router = !outcome ? { mode: 'picker', answered_by: 'words', model: settings.router.model, ms: 0, est_usd: 0, fallback: null }
        : { mode: 'picker', answered_by: outcome.ok ? 'picker' : 'words', model: outcome.model, ms: Math.round(performance.now() - r0), est_usd: outcome.usd, fallback: outcome.ok ? null : { code: outcome.code } };
      check();
      if (outcome?.ok) pick = outcome;
    }
    if (pick && query) {
      cancelQuery.abort();
      query = null;
      base.vectors!.fallback = { code: 'not_needed' };
    }
    await awaitVectors();
    const nearHit = cos.some(a => a?.some(x => x >= floorFor));
    const normMsg = positiveMessage.normalize('NFKC').toLowerCase();
    const selectorCands = extractSelectorCandidates(normMsg);
    const exactDocs: number[][] = loaded.map(l => {
      if (selectorCands.length === 0) return [];
      const docs: number[] = [];
      const hitDocs = new Set<number>();
      for (const tok of selectorCands) {
        const ti = l.ix.termIndex(`${EXACT_NAME_PREFIX}${tok}`);
        if (ti < 0) continue;
        for (const d of l.ix._postingsView(ti).docs) if (!hitDocs.has(d)) { hitDocs.add(d); docs.push(d); }
      }
      return docs;
    });
    // Applicability layer: the work part of the text the ranker scored (stripped of passive inline workspace paths)
    const scoredText = appActive ? stripInlineWorkspacePaths(fallbackPrev?.part ?? matchMessage) : '';
    const domainAct = fallbackPrev ? fallbackPrev.turn : turnAct;
    const domainText = domainAct?.act === 'mixed' ? stripInlineWorkspacePaths(fallbackPrev?.full ?? positiveMessage) : scoredText;
    // The current message decides the act. Only an unsure one defers to the previous message it fell back to.
    const actTurn = turnAct?.act === 'unknown' && fallbackPrev?.turn ? fallbackPrev.turn : turnAct;
    const scoredTurn: ScoredTurn | undefined = actTurn
      ? { ...actTurn, taskText: stripInlineWorkspacePaths(actTurn.taskText), ...(actTurn.subject ? { subject: stripInlineWorkspacePaths(actTurn.subject) } : {}), subjectOnly: Boolean(fallbackPrev) && actTurn === turnAct }
      : undefined;
    const purchase = scoredTurn && { only: isPurchaseOnly(scoredTurn, scoredText), weak: scoredTurn.weak };
    const userSkipChecks = appActive ? wantsSkipChecks(input.message) : false;
    const appEntryOf = (c: number, id: string): SkillApplicabilityEntry | undefined => {
      if (!appActive) return undefined;
      const sc = loaded[c]!.applicability;
      if (!sc) return undefined;
      return Object.prototype.hasOwnProperty.call(sc.skills, id) ? sc.skills[id] : undefined;
    };
    const tryBuildOptInHint = (
      reason: BlockReason | null,
      remBudget: number,
    ): { block: string; tokens: number; hint: NonNullable<TurnOutput['opt_in_hint']> } | null => {
      if (!appActive || others || opts.allowOptInHint === false || !scoredText || negatedAll) return null;
      if (reason !== 'no_match' && reason !== 'weak_top_match') return null;
      if (budget === 0 || remBudget < 16) return null;
      const desc = opts.runtime.optInSetsDescriptor;
      if (!desc) return null;
      const hit = matchOptInSetDescriptor(desc, scoredText, {
        installedSets: new Set(opts.runtime.installedSets ?? []),
        alreadyHinted: new Set(state.hinted_sets ?? []),
        ...(scoredTurn ? { turn: scoredTurn } : {}),
      });
      if (!hit) return null;
      const cmdInfo = opts.runtime.optInSetCommands?.[hit.set];
      if (!cmdInfo?.command) return null;
      const rendered = renderOptInSetHintBlock({ set: hit.set, command: cmdInfo.command }, Math.min(BLOCK_TOKEN_CAP, remBudget));
      if (!rendered.block || rendered.tokens <= 0) return null;
      return {
        block: rendered.block,
        tokens: rendered.tokens,
        hint: {
          set: hit.set,
          representative_skill: hit.representative_skill,
          command: cmdInfo.command,
          ...(cmdInfo.previewCommand ? { preview_command: cmdInfo.previewCommand } : {}),
        },
      };
    };

    const fmByDoc = new Map<string, FailureModeMatch>();
    const vetoes: ApplicabilityVeto[] = [];
    const vetoByDoc = new Map<string, ApplicabilityVeto>();
    const rescueByDoc = new Map<string, { c: number; doc: number; id: string; name: string; fm: FailureModeMatch }>();
    let hadGatePassingVeto = false;

    if (appActive && !negatedAll && !pick && scoredText) {
      loaded.forEach((l, c) => {
        const sc = l.applicability;
        if (!sc) return;
        if (l.receipt.catalog.scope === 'project' || l.receipt.catalog.hints === 'names_only') return;
        for (const [skillId, entry] of Object.entries(sc.skills)) {
          if (!entry.failure_modes?.length) continue;
          if (!entry.trusted_bundled && entry.check_profile?.class === 'mandatory_check') continue;
          const doc = l.ix.docOfId(skillId, check);
          if (doc < 0 || isSuppressedDoc(c, doc)) continue;
          const m = metaOf(c, doc);
          const canon = canonicalPluginSkillId(m);
          if (m.dep || (others && m.aud) || excluded.has(m.id) || (canon && excluded.has(canon)) || isShadowed(displayPluginSkillId(m), c)) continue;
          const ev = evaluateSkillApplicability(entry, scoredText, {
            explicit: false,
            directNameOrTriggerHit: false,
            userSkipChecks,
            ...(scoredTurn ? { turn: scoredTurn } : {}),
          });
          if (!ev.vetoed && ev.failureMode?.rescueEligible) {
            rescueByDoc.set(`${c}:${doc}`, { c, doc, id: m.id, name: m.name, fm: ev.failureMode });
          }
        }
      });
    }

    const findLiveActiveSkill = (skillId: string, preferredCatalog?: string): { c: number; doc: number; meta: ReturnType<IndexReader['meta']>; catalog: string; guardrails: string[] } | null => {
      if (!appActive) return null;
      const hiddenAndExcluded = new Set([...input.exclude, ...hiddenAll, ...prohibitedIds]);
      const order: number[] = [];
      if (preferredCatalog) {
        const prefIdx = loaded.findIndex(l => l.name === preferredCatalog);
        if (prefIdx >= 0) order.push(prefIdx);
      }
      for (let c = 0; c < loaded.length; c++) if (!order.includes(c)) order.push(c);
      for (const c of order) {
        const l = loaded[c]!;
        for (let d = 0; d < l.ix.n; d++) {
          if (isSuppressedDoc(c, d)) continue;
          const m = metaOf(c, d);
          const dispId = displayPluginSkillId(m);
          if (dispId !== skillId && m.id !== skillId) continue;
          if (others && m.aud === 1) return null;
          if (hiddenAndExcluded.has(m.id) || hiddenAndExcluded.has(dispId)) return null;
          if (isShadowed(dispId, c)) continue;
          const entry = appEntryOf(c, m.id);
          const guardrails = extractSkillGuardrails(entry);
          return { c, doc: d, meta: m, catalog: l.name, guardrails };
        }
      }
      return null;
    };

    const tryBuildActiveTaskContinuity = (
      reason: 'status_followup' | 'contextual_followup' | 'retry_continuity',
      remBudget: number,
    ): { out: TurnOutput; delta: { tokens: number; suggested: string[]; resuggested: string[]; active_task: ActiveTaskState; session_constraints?: SessionConstraintsState | null } } | null => {
      if (!appActive || !key || !liveActiveTask || liveActiveTask.status !== 'active' || liveActiveTask.read_confirmed !== true || negatedAll) return null;
      const live = findLiveActiveSkill(liveActiveTask.skill_id, liveActiveTask.catalog);
      if (!live) return null;
      const guardrails = live.guardrails.length ? live.guardrails : (liveActiveTask.guardrails ?? []);
      const dispId = displayPluginSkillId(live.meta);
      const namesOnly = Boolean(opts.namesOnly) || loaded[live.c]!.receipt.catalog.hints === 'names_only';
      const lDec = lessonDecisionOf(live.c, live.doc);
      const vaulted = lDec.allow && lDec.isLesson && lDec.vaulted;
      const pathRoutedLocal = opts.pathRouted ?? effectivePathRouted(input.harness, opts.runtime);
      const rendered = renderActiveTaskContextBlock(
        {
          id: dispId,
          ...(!vaulted && live.meta.path ? { path: live.meta.path } : {}),
          ...(guardrails.length ? { guardrails } : {}),
          readConfirmed: Boolean(liveActiveTask.read_confirmed),
          namesOnly,
        },
        {
          harness: input.harness,
          loadHint: opts.loadHint,
          readRoot: opts.readRoot,
          pathRouted: pathRoutedLocal,
          omitPaths: others,
          cap: Math.min(BLOCK_TOKEN_CAP, Math.max(0, remBudget)),
        },
      );
      if (!rendered.block) return null;
      const sug: Suggestion = {
        id: dispId,
        name: live.meta.name,
        score: 0,
        summary: namesOnly ? '' : live.meta.summary,
        reason: `active_task_continuity (${reason}; advisory only; does not grant execution authority)`,
        match_strength: 'triggers',
        ...(!vaulted && live.meta.path ? { path: live.meta.path } : {}),
        ...(lDec.allow && lDec.isLesson ? { rev: lDec.rev } : {}),
        catalog: live.catalog,
        ...(!namesOnly && live.meta.hdocs?.length ? { hardening_docs: live.meta.hdocs } : {}),
      };
      const carriedConstraints = liftedAnyStored
        ? persistentSessionConstraints
        : (mergedActiveConstraints.length ? mergedActiveConstraints : (liveActiveTask.constraints ?? []));
      const contTopics = mergeTopicHashes(liveActiveTask.topic_hashes, liveSessionConstraints?.topic_hashes);
      const nextTask: ActiveTaskState = withTaskConstraints(liveActiveTask, carriedConstraints, contTopics, {
        skill_id: dispId,
        catalog: live.catalog,
        turn: turnNo,
        updated_at: now,
        status: 'active',
        ...(guardrails.length ? { guardrails } : {}),
        ...(currentActorHash ? { actor_hash: currentActorHash } : {}),
        audience: currentAudience,
      });
      const rep: ActiveTaskReport = {
        id: dispId,
        catalog: live.catalog,
        status: 'active',
        continuity_applied: true,
        advisory_only: true,
        grants_execution_authority: false,
        read_confirmed: Boolean(liveActiveTask.read_confirmed),
        ...(guardrails.length ? { guardrails } : {}),
        ...(carriedConstraints.length ? { constraints: carriedConstraints } : {}),
        reason,
      };
      return {
        out: {
          ...base,
          budget_exhausted: false,
          block_reason: null,
          suggestions: [sug],
          block: rendered.block,
          block_tokens: rendered.tokens,
          deduped: [],
          active_task: rep,
          ...(carriedConstraints.length ? { active_constraints: carriedConstraints, execution_authority: constraintViolationAttempt ? 'none' as const : 'inspect_only' as const } : {}),
        },
        delta: {
          tokens: rendered.tokens,
          suggested: [],
          resuggested: [],
          active_task: nextTask,
          ...(carriedConstraints.length
            ? { session_constraints: buildSessionConstraints(carriedConstraints, nextTask.topic_hashes) }
            : liftedAnyStored
              ? { session_constraints: null }
              : {}),
        },
      };
    };

    const finishNoMatch = (rem0: number): ResolveResult => {
      const noMatchBlockReason: BlockReason = strippedNonAction ? 'weak_top_match' : 'no_match';
      if (isExplicitNewTask && (liveActiveTask || livePendingTask || liveSessionConstraints)) {
        const newSc: SessionConstraintsState | null = turnConstraints.length > 0
          ? buildSessionConstraints(turnConstraints, turnTopicHashes)
          : null;
        const switchRep: ActiveTaskReport | undefined = liveActiveTask?.status === 'active'
          ? {
              id: liveActiveTask.skill_id,
              catalog: liveActiveTask.catalog ?? null,
              status: 'cancelled',
              continuity_applied: false,
              advisory_only: true,
              grants_execution_authority: false,
              read_confirmed: true,
              reason: 'topic_switched',
            }
          : undefined;
        return finish(
          {
            ...base,
            no_skill: true,
            no_skill_reason: 'no_match',
            block_reason: noMatchBlockReason,
            ...(switchRep ? { active_task: switchRep } : {}),
            ...(turnConstraints.length > 0 ? { active_constraints: turnConstraints } : {}),
          },
          {
            tokens: 0,
            suggested: [],
            resuggested: [],
            ...(liveActiveTask ? { active_task: null } : {}),
            ...(livePendingTask ? { pending_task: null } : {}),
            session_constraints: newSc,
          },
        );
      }
      if (liveActiveTask?.status === 'active') {
        if (isEffectiveTransientTurn) {
          // Transient unrelated side-question: preserve active_task and inherited constraints untouched on disk,
          // while still reporting active limits on this turn.
          return finish(
            { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: noMatchBlockReason, ...transientReadOnlyConstraintFields() },
            { tokens: 0, suggested: [], resuggested: [] },
          );
        }
        if (!negatedAll) {
          const contReason = taskLifecycleIntent === 'retry'
            ? 'retry_continuity'
            : isStatusQ
              ? 'status_followup'
              : (isAnaphoricFollowUp || isScheduledResume)
                ? 'contextual_followup'
                : null;
          if (contReason && liveActiveTask.skill_id) {
            const cont = tryBuildActiveTaskContinuity(contReason, rem0);
            if (cont) return finish(cont.out, cont.delta);
            if (persistentSessionConstraints.length > 0 || liftedAnyStored) {
              const keepTask = withTaskConstraints(liveActiveTask, persistentSessionConstraints, activeTopicHashes, { turn: turnNo, updated_at: now });
              return finish(
                {
                  ...base,
                  no_skill: true,
                  no_skill_reason: 'no_match',
                  block_reason: noMatchBlockReason,
                  ...(persistentSessionConstraints.length > 0
                    ? {
                        active_constraints: persistentSessionConstraints,
                        execution_authority: constraintViolationAttempt ? 'none' as const : 'inspect_only' as const,
                      }
                    : {}),
                },
                {
                  tokens: 0,
                  suggested: [],
                  resuggested: [],
                  active_task: keepTask,
                  session_constraints: persistentSessionConstraints.length > 0
                    ? buildSessionConstraints(persistentSessionConstraints, keepTask.topic_hashes)
                    : null,
                  ...(liftedAnyStored && livePendingTask ? { pending_task: withPendingConstraints(livePendingTask, persistentSessionConstraints) } : {}),
                },
              );
            }
            // Continuity follow-up could not render (e.g. remBudget < 16 or skill unavailable):
            // preserve active_task unchanged rather than falling through to a topic_switched drop.
            return finish(
              { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: noMatchBlockReason },
              { tokens: 0, suggested: [], resuggested: [] },
            );
          }
        }
        if (persistentSessionConstraints.length > 0 || liftedAnyStored) {
          // General persistent session-constraint carry across same-session unmatched turns (including
          // natural follow-ups without narrow phrase triggers, constraint-bound imperatives, explicit lifts,
          // and negated constraint-adding turns). Refresh turn/updated_at only on related or constraint-mutating
          // turns so TTL and ACTIVE_TASK_MAX_TURNS expiry remain strictly enforced.
          const shouldRefresh = relatesToActiveTask || hasConstraintMutation;
          const keepTask: ActiveTaskState | undefined = shouldRefresh
            ? withTaskConstraints(liveActiveTask, persistentSessionConstraints, activeTopicHashes, { turn: turnNo, updated_at: now })
            : undefined;
          const keepSc: SessionConstraintsState | null | undefined = shouldRefresh
            ? (persistentSessionConstraints.length > 0
                ? buildSessionConstraints(persistentSessionConstraints, keepTask?.topic_hashes)
                : null)
            : undefined;
          const keepPending: PendingTaskState | undefined = liftedAnyStored && livePendingTask
            ? withPendingConstraints(livePendingTask, persistentSessionConstraints)
            : undefined;
          return finish(
            {
              ...base,
              no_skill: true,
              no_skill_reason: 'no_match',
              block_reason: noMatchBlockReason,
              ...(persistentSessionConstraints.length > 0
                ? {
                    active_constraints: persistentSessionConstraints,
                    execution_authority: (constraintViolationAttempt || negatedAll) ? 'none' as const : 'inspect_only' as const,
                  }
                : {}),
            },
            {
              tokens: 0,
              suggested: [],
              resuggested: [],
              ...(keepTask ? { active_task: keepTask } : {}),
              ...(keepPending ? { pending_task: keepPending } : {}),
              ...(keepSc !== undefined ? { session_constraints: keepSc } : {}),
            },
          );
        }
        // Unmatched side remark / non-matching turn without stored constraints: return empty block
        // non-destructively while preserving active_task (cleared only on cancel, pause, expiry, or replacement).
        const hintRes = strippedNonAction ? null : tryBuildOptInHint('no_match', rem0);
        if (hintRes) {
          return finish(
            { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: noMatchBlockReason, block: hintRes.block, block_tokens: hintRes.tokens, opt_in_hint: hintRes.hint },
            { tokens: hintRes.tokens, suggested: [], resuggested: [], hinted_set: hintRes.hint.set },
          );
        }
        return finish(
          { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: noMatchBlockReason },
          { tokens: 0, suggested: [], resuggested: [] },
        );
      }
      // Cross-user turn in shared session with another actor's task or constraints: propagate restrictive constraints ONLY with authority='none'.
      const crossFields = sessionConstraintFields(anyForeignScope, false, false);
      // Turn-scoped explicit user constraints without a confirmed active_task persist in decoupled
      // session_constraints (NEVER creating a phantom active_task).
      const clearExpiredTask: ActiveTaskState | null | undefined = activeTaskExpired ? null : undefined;
      const nextPending: PendingTaskState | null | undefined = liftedAnyStored && livePendingTask
        ? withPendingConstraints(livePendingTask, persistentSessionConstraints)
        : (pendingTaskExpired ? null : undefined);
      let nextSc: SessionConstraintsState | null | undefined = sessionConstraintsExpired ? null : undefined;
      let nextPausedTask: ActiveTaskState | undefined;
      let constraintFields: { active_constraints?: string[]; execution_authority?: 'none' | 'inspect_only' } = {};
      if (ownerAddsOverUnidentifiedGuestSc) {
        nextSc = ownerAddsOverUnidentifiedGuestSc;
      } else if (appActive && key && !anyForeignScope && isEffectiveTransientTurn) {
        constraintFields = transientReadOnlyConstraintFields();
      } else if (appActive && key && !anyForeignScope && !isScheduledResume && (persistentSessionConstraints.length > 0 || liftedAnyStored)) {
        const carried = Boolean(liveSessionConstraints || liveActiveTask?.status === 'paused');
        const mergedTopics = mergeTopicHashes(liveActiveTask?.topic_hashes ?? liveSessionConstraints?.topic_hashes, turnTopicHashes);
        if (hasConstraintMutation || (carried && relatesToActiveTask)) {
          nextSc = persistentSessionConstraints.length > 0
            ? buildSessionConstraints(persistentSessionConstraints, mergedTopics)
            : null;
          if (liveActiveTask?.status === 'paused' && hasConstraintMutation) {
            nextPausedTask = withTaskConstraints(liveActiveTask, persistentSessionConstraints, mergedTopics, { updated_at: now });
          }
        }
        if (persistentSessionConstraints.length > 0) {
          constraintFields = {
            active_constraints: persistentSessionConstraints,
            ...(carried || negatedAll
              ? { execution_authority: (constraintViolationAttempt || negatedAll) ? 'none' : 'inspect_only' }
              : {}),
          };
        }
      }
      const expiredRep: ActiveTaskReport | undefined = activeTaskExpired && rawActiveTask
        ? {
            id: rawActiveTask.skill_id,
            catalog: rawActiveTask.catalog ?? null,
            status: 'cancelled',
            continuity_applied: false,
            advisory_only: true,
            grants_execution_authority: false,
            read_confirmed: Boolean(rawActiveTask.read_confirmed),
            reason: 'expired',
          }
        : undefined;
      const hintRes = strippedNonAction ? null : tryBuildOptInHint('no_match', rem0);
      if (hintRes) {
        return finish(
          { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: noMatchBlockReason, block: hintRes.block, block_tokens: hintRes.tokens, opt_in_hint: hintRes.hint, ...crossFields, ...constraintFields, ...(expiredRep ? { active_task: expiredRep } : {}) },
          {
            tokens: hintRes.tokens,
            suggested: [],
            resuggested: [],
            hinted_set: hintRes.hint.set,
            ...(nextPausedTask ? { active_task: nextPausedTask } : clearExpiredTask !== undefined ? { active_task: clearExpiredTask } : {}),
            ...(nextPending !== undefined ? { pending_task: nextPending } : {}),
            ...(nextSc !== undefined ? { session_constraints: nextSc } : {}),
          },
        );
      }
      return finish(
        { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: noMatchBlockReason, ...crossFields, ...constraintFields, ...(expiredRep ? { active_task: expiredRep } : {}) },
        {
          tokens: 0,
          suggested: [],
          resuggested: [],
          ...(nextPausedTask ? { active_task: nextPausedTask } : clearExpiredTask !== undefined ? { active_task: clearExpiredTask } : {}),
          ...(nextPending !== undefined ? { pending_task: nextPending } : {}),
          ...(nextSc !== undefined ? { session_constraints: nextSc } : {}),
        },
      );
    };

    const noLexOrNgram = ranks.every(r => r.idfSum === 0) && !hasNgramQualifying(ranks);
    if (!pick && noLexOrNgram && !nearHit && exactDocs.every(d => d.length === 0) && rescueByDoc.size === 0) {
      return finishNoMatch(Math.max(0, budget - state.spent));
    }

    interface Cand { c: number; doc: number; score: number; ratio: number; id: string; explicit: boolean; picked?: boolean; rescued?: boolean }
    const cmpMetaTie = (a: { c: number; name: string; id: string }, b: { c: number; name: string; id: string }): number =>
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      || (a.c - b.c);
    const near = (x: { c: number; doc: number }) => (cos[x.c] ? cos[x.c]![x.doc]! >= floorFor : false);
    const strengthOf = (x: Cand): MatchStrength => {
      if (x.explicit) return 'named';
      if (x.picked) return 'picked';
      const fields = ranks[x.c]!.matchedFields(x.doc).fields;
      return STRENGTH_FIELDS.find(f => f !== 'body' && fields[f]?.length) ?? (x.rescued ? 'triggers' : near(x) ? 'vector' : 'body');
    };
    const floor = MATCH_STRENGTHS.indexOf(input.min_match_strength ?? 'body');
    const window: Cand[] = [];
    const seen = new Set<string>();
    const admit = (x: Cand) => {
      if (isSuppressedDoc(x.c, x.doc)) return;
      const m = metaOf(x.c, x.doc);
      const canon = canonicalPluginSkillId(m);
      if (seen.has(x.id) || (canon && seen.has(canon))) return;
      if (window.length < kEff && !excluded.has(x.id) && (!canon || !excluded.has(canon)) && (x.explicit || !m.dep) && !(others && m.aud) && MATCH_STRENGTHS.indexOf(strengthOf(x)) <= floor) {
        seen.add(x.id);
        if (canon) seen.add(canon);
        window.push(x);
      }
    };
    loaded.forEach((_, c) => {
      let checked = 0;
      for (const r of ranks[c]!.ranked) {
        if (window.length >= kEff) break;
        if (!ranks[c]!.nameHits.has(r.doc)) continue;
        if ((++checked & 63) === 0) check();
        if (isSuppressedDoc(c, r.doc)) continue;
        const m = metaOf(c, r.doc);
        if (!seen.has(m.id) && !isShadowed(displayPluginSkillId(m), c) && mentionsSkillNormalized(normMsg, m.id, m.name, m.ns)) admit({ c, doc: r.doc, score: r.score, ratio: r.ratio, id: m.id, explicit: true });
      }
      for (const d of exactDocs[c]!) {
        if (window.length >= kEff) break;
        if ((++checked & 63) === 0) check();
        if (isSuppressedDoc(c, d)) continue;
        const m = metaOf(c, d);
        if (!seen.has(m.id) && !isShadowed(displayPluginSkillId(m), c) && mentionsSkillNormalized(normMsg, m.id, m.name, m.ns)) admit({ c, doc: d, score: 0, ratio: 0, id: m.id, explicit: true });
      }
    });
    if (!pick && noLexOrNgram && !nearHit && window.length === 0 && rescueByDoc.size === 0) {
      return finishNoMatch(Math.max(0, budget - state.spent));
    }
    const checkApplicabilityForCandidate = (
      item: { c: number; doc: number; score: number; ratio: number; id: string; rescued?: boolean },
      isPicker = false,
    ): boolean => {
      if (!appActive) return true;
      const dk = `${item.c}:${item.doc}`;
      const r = ranks[item.c]!;
      const m = metaOf(item.c, item.doc);
      const gsPre = r.gateStats(item.doc);
      const directHit = r.nameHits.has(item.doc) || gsPre.nameOrTrigger;
      const weakBodyOnlyHit = isPicker ? false : (!directHit && gsPre.bodyOnly && gsPre.directMatches <= 1);
      const appEntry = appEntryOf(item.c, item.id);
      let vetoReason: ApplicabilityVeto['reason'] | undefined;
      let vetoMatched: string[] | undefined;
      let mixedPreserved = false;
      if (appEntry) {
        const ev = evaluateSkillApplicability(appEntry, scoredText, {
          explicit: false,
          directNameOrTriggerHit: directHit,
          weakBodyOnlyHit,
          userSkipChecks,
          ...(scoredTurn ? { turn: scoredTurn } : {}),
        });
        if (ev.failureMode) fmByDoc.set(dk, ev.failureMode);
        if (ev.mixedIntentPreserved) mixedPreserved = true;
        if (ev.vetoed) {
          vetoReason = ev.vetoReason;
          vetoMatched = ev.vetoMatched;
        }
      }
      if (!vetoReason && !mixedPreserved && scoredText) {
        const mf = isPicker ? null : r.matchedFields(item.doc);
        const matchedTerms = mf
          ? [...new Set(Object.values(mf.fields).flat())]
          : undefined;
        const isNear = Boolean(cos[item.c]) && near(item);
        const nameOrTriggerTerms = mf
          ? [...new Set([...(mf.fields.name ?? []), ...(mf.fields.triggers ?? [])])]
          : undefined;
        if (workTerms && matchedTerms && !isNear && !matchedTerms.some(t => workTerms!.has(t))) return false;
        const dc = evaluateCatalogDomainAndCommerceVeto(
          { id: displayPluginSkillId(m), name: m.name, summary: m.summary },
          domainText,
          {
            explicit: false,
            hasNameOrTriggerHit: isPicker ? true : directHit,
            ...(nameOrTriggerTerms ? { nameOrTriggerTerms } : {}),
            semanticOnly: isNear && !nameOrTriggerTerms?.length,
            ...(!isPicker ? { matchRatio: item.ratio } : {}),
            hasFailureModeMatch: Boolean(fmByDoc.get(dk)?.strong),
            ...(matchedTerms ? { matchedTerms } : {}),
            ...(purchase ? { purchase } : {}),
          },
        );
        if (dc.vetoed) {
          vetoReason = dc.reason;
          vetoMatched = dc.matched;
        }
      }
      if (!vetoReason) return true;
      const gs = r.gateStats(item.doc);
      const wouldPassGate = Boolean(
        isPicker
        || item.rescued
        || (cos[item.c] ? near(item) : passesLexicalGate(item.c, item.ratio, r.ngramSimOf(item.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit)),
      );
      if (wouldPassGate) hadGatePassingVeto = true;
      const veto: ApplicabilityVeto = {
        id: displayPluginSkillId(m),
        catalog: loaded[item.c]!.name,
        reason: vetoReason,
        ...(vetoMatched?.length ? { matched: vetoMatched } : {}),
        score: round4(item.score),
      };
      if (!vetoByDoc.has(dk)) {
        vetoByDoc.set(dk, veto);
        if (vetoes.length < 16) vetoes.push(veto);
      }
      return false;
    };

    if (appActive && scoredText) {
      for (const x of window) {
        if (!x.explicit) continue;
        const entry = appEntryOf(x.c, x.id);
        if (!entry) continue;
        const ev = evaluateSkillApplicability(entry, scoredText, { explicit: true });
        if (ev.failureMode) fmByDoc.set(`${x.c}:${x.doc}`, ev.failureMode);
      }
    }
    for (const id of pick?.ids ?? []) {
      const at = offered.get(id)!;
      const m = metaOf(at.c, at.doc);
      if (!seen.has(id) && !seen.has(m.id)) {
        const hit = ranks[at.c]!.ranked.find(r => r.doc === at.doc);
        const cand = { ...at, score: hit?.score ?? 0, ratio: hit?.ratio ?? 0, id: m.id };
        if (!checkApplicabilityForCandidate(cand, true)) continue;
        admit({ ...cand, explicit: false, picked: true });
      }
    }
    if (pick && window.length === 0 && pick.ids.length === 0) {
      let pickTaskDelta: ActiveTaskState | null | undefined = activeTaskExpired ? null : undefined;
      let pickPendingDelta: PendingTaskState | null | undefined = isExplicitNewTask && livePendingTask
        ? null
        : liftedAnyStored && livePendingTask
          ? withPendingConstraints(livePendingTask, persistentSessionConstraints)
          : (pendingTaskExpired ? null : undefined);
      let pickScDelta: SessionConstraintsState | null | undefined = sessionConstraintsExpired ? null : undefined;
      let pickConstraintFields: { active_constraints?: string[]; execution_authority?: 'none' | 'inspect_only' } = {};
      if (appActive && key) {
        if (anyForeignScope) {
          if (ownerAddsOverUnidentifiedGuestSc) pickScDelta = ownerAddsOverUnidentifiedGuestSc;
          pickConstraintFields = sessionConstraintFields(true, false, false);
        } else if (isEffectiveTransientTurn) {
          pickConstraintFields = transientReadOnlyConstraintFields();
        } else if (isExplicitNewTask && (liveActiveTask || livePendingTask || liveSessionConstraints)) {
          if (liveActiveTask) pickTaskDelta = null;
          if (livePendingTask) pickPendingDelta = null;
          pickScDelta = turnConstraints.length > 0 ? buildSessionConstraints(turnConstraints, turnTopicHashes) : null;
          if (turnConstraints.length > 0) pickConstraintFields = { active_constraints: turnConstraints };
        } else if (persistentSessionConstraints.length > 0 || liftedAnyStored) {
          const carried = Boolean(liveActiveTask?.status === 'active' || liveActiveTask?.status === 'paused' || liveSessionConstraints);
          const mergedTopics = mergeTopicHashes(liveActiveTask?.topic_hashes ?? liveSessionConstraints?.topic_hashes, turnTopicHashes);
          if (hasConstraintMutation || (carried && relatesToActiveTask)) {
            if (liveActiveTask?.status === 'active') {
              pickTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, mergedTopics, { turn: turnNo, updated_at: now });
            } else if (liveActiveTask?.status === 'paused' && hasConstraintMutation) {
              pickTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, mergedTopics, { updated_at: now });
            }
            pickScDelta = persistentSessionConstraints.length > 0
              ? buildSessionConstraints(persistentSessionConstraints, mergedTopics)
              : null;
          }
          if (persistentSessionConstraints.length > 0) {
            pickConstraintFields = {
              active_constraints: persistentSessionConstraints,
              ...(carried || negatedAll
                ? { execution_authority: (constraintViolationAttempt || negatedAll) ? 'none' : 'inspect_only' }
                : {}),
            };
          }
        }
      }
      return finish(
        { ...base, no_skill: true, no_skill_reason: 'no_match', block_reason: 'no_match', ...pickConstraintFields },
        {
          tokens: 0,
          suggested: [],
          resuggested: [],
          ...(pickTaskDelta !== undefined ? { active_task: pickTaskDelta } : {}),
          ...(pickPendingDelta !== undefined ? { pending_task: pickPendingDelta } : {}),
          ...(pickScDelta !== undefined ? { session_constraints: pickScDelta } : {}),
        },
      );
    }
    const hasVectors = cos.some(Boolean);
    if (!pick && window.length < kEff) {
      let mergeChecked = 0;
      interface LexEntry { c: number; doc: number; score: number; ratio: number; id: string; name: string; rescued?: boolean }
      const lexEntries: LexEntry[] = [];
      const lexByKey = new Map<string, LexEntry>();
      loaded.forEach((_, c) => {
        for (const r of ranks[c]!.ranked) {
          if ((++mergeChecked & 255) === 0) check();
          if (isSuppressedDoc(c, r.doc)) continue;
          const m = metaOf(c, r.doc);
          if (isShadowed(displayPluginSkillId(m), c)) continue;
          const entry: LexEntry = { c, doc: r.doc, score: r.score, ratio: r.ratio, id: m.id, name: m.name };
          lexEntries.push(entry);
          lexByKey.set(`${c}:${r.doc}`, entry);
        }
      });
      if (appActive && rescueByDoc.size > 0) {
        const gateBase = Math.max(input.top_gate ?? TOP_GATE_DEFAULT, TOP_GATE_DEFAULT);
        for (const [dk, rc] of rescueByDoc) {
          const rescueRatio = round4(gateBase + 0.0001 + 0.0001 * Math.min(Math.max(0, rc.fm.matched.length - 2), 3));
          const rescueScore = round4(rescueRatio * 10);
          const existing = lexByKey.get(dk);
          if (existing) {
            if (existing.ratio < gateBase) {
              existing.ratio = rescueRatio;
              existing.score = Math.max(existing.score, rescueScore);
              existing.rescued = true;
            }
          } else {
            const added: LexEntry = { c: rc.c, doc: rc.doc, score: rescueScore, ratio: rescueRatio, id: rc.id, name: rc.name, rescued: true };
            lexEntries.push(added);
            lexByKey.set(dk, added);
          }
          fmByDoc.set(dk, rc.fm);
        }
      }
      if (loaded.length > 1 || loaded[0]?.ix.hasNgrams || (appActive && rescueByDoc.size > 0)) {
        const gateFloor = Math.max(input.top_gate ?? TOP_GATE_DEFAULT, TOP_GATE_DEFAULT);
        let maxNativeGateRatio = 0;
        if (appActive && rescueByDoc.size > 0) {
          for (const e of lexEntries) {
            if (e.rescued) continue;
            const r = ranks[e.c]!;
            const gs = r.gateStats(e.doc);
            if (cos[e.c] ? near(e) : passesLexicalGate(e.c, e.ratio, r.ngramSimOf(e.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit)) {
              if (e.ratio > maxNativeGateRatio) maxNativeGateRatio = e.ratio;
            }
          }
        }
        const nativePriorityFloor = maxNativeGateRatio > 0
          ? Math.max(maxNativeGateRatio * 0.28, (input.top_gate ?? TOP_GATE_DEFAULT) * 0.25)
          : gateFloor;
        lexEntries.sort((a, b) => {
          const aNativePrio = !a.rescued && a.ratio >= nativePriorityFloor ? 1 : 0;
          const bNativePrio = !b.rescued && b.ratio >= nativePriorityFloor ? 1 : 0;
          if (bNativePrio !== aNativePrio) return bNativePrio - aNativePrio;
          return b.ratio - a.ratio || cmpMetaTie(a, b);
        });
      }
      check();

      const checkApplicabilityForItem = (item: LexEntry): boolean => checkApplicabilityForCandidate(item, false);

      if (!hasVectors) {
        for (const item of lexEntries) {
          if (window.length >= kEff) break;
          if (seen.has(item.id)) continue;
          if (!checkApplicabilityForItem(item)) continue;
          admit({ c: item.c, doc: item.doc, score: item.score, ratio: item.ratio, id: item.id, explicit: false, ...(item.rescued ? { rescued: true } : {}) });
        }
      } else {
        interface VecEntry { c: number; doc: number; cosVal: number; id: string; name: string }
        const vecEntries: VecEntry[] = [];
        loaded.forEach((l, c) => {
          const a = cos[c];
          if (!a) return;
          for (let d = 0; d < l.ix.n; d++) {
            if ((++mergeChecked & 255) === 0) check();
            if (a[d]! < floorFor) continue;
            if (isSuppressedDoc(c, d)) continue;
            const m = metaOf(c, d);
            if (isShadowed(displayPluginSkillId(m), c)) continue;
            vecEntries.push({ c, doc: d, cosVal: a[d]!, id: m.id, name: m.name });
          }
        });
        vecEntries.sort((a, b) => b.cosVal - a.cosVal || cmpMetaTie(a, b));
        check();
        const rrfMap = new Map<string, { c: number; doc: number; score: number; ratio: number; id: string; name: string; rescued?: boolean; rrf: number }>();
        lexEntries.forEach((item, i) => {
          rrfMap.set(`${item.c}:${item.doc}`, { ...item, rrf: 1 / (RRF_K + i) });
        });
        vecEntries.forEach((item, i) => {
          const k = `${item.c}:${item.doc}`;
          const add = 1 / (RRF_K + i);
          const prev = rrfMap.get(k);
          if (prev) prev.rrf += add;
          else rrfMap.set(k, { c: item.c, doc: item.doc, score: 0, ratio: 0, id: item.id, name: item.name, rrf: add });
        });
        const merged = [...rrfMap.values()].sort((a, b) => b.rrf - a.rrf || cmpMetaTie(a, b));
        for (const item of merged) {
          if (window.length >= kEff) break;
          if (seen.has(item.id)) continue;
          if (!checkApplicabilityForItem(item)) continue;
          admit({ c: item.c, doc: item.doc, score: item.score, ratio: item.ratio, id: item.id, explicit: false, ...(item.rescued ? { rescued: true } : {}) });
        }
      }
    }
    const explicitConfirmedSet = opts.confirmedSkills?.length
      ? new Set(opts.confirmedSkills.map(s => s.trim()).filter(Boolean))
      : null;
    const isSkillReadConfirmed = (x: Cand): boolean => {
      if (opts.confirmedRead === true) return true;
      const dispId = displayPluginSkillId(metaOf(x.c, x.doc));
      if (explicitConfirmedSet && (explicitConfirmedSet.has(dispId) || explicitConfirmedSet.has(x.id))) return true;
      if (liveActiveTask?.status === 'active' && liveActiveTask.read_confirmed === true && !activeTaskActorMismatch) {
        if (liveActiveTask.skill_id === dispId || liveActiveTask.skill_id === x.id) return true;
        if (liveActiveTask.confirmed_skills?.includes(dispId) || liveActiveTask.confirmed_skills?.includes(x.id)) return true;
      }
      return false;
    };
    const isTrustedMandatoryCand = (x: Cand): boolean => {
      if (!appActive) return false;
      const entry = appEntryOf(x.c, x.id);
      if (!entry?.trusted_bundled || entry.check_profile?.class !== 'mandatory_check') return false;
      const namesOnly = Boolean(opts.namesOnly) || loaded[x.c]!.receipt.catalog.hints === 'names_only';
      if (namesOnly || loaded[x.c]!.receipt.catalog.scope === 'project') return false;
      return x.explicit || fmByDoc.has(`${x.c}:${x.doc}`);
    };
    const isConfirmedMandatoryCand = (x: Cand): boolean => isTrustedMandatoryCand(x) && isSkillReadConfirmed(x);
    const strong = (x: Cand) => x.explicit || x.picked === true || x.rescued === true || ranks[x.c]!.matchedFields(x.doc).strong;
    const picked: Cand[] = [];
    const resuggested: string[] = [];
    const deduped: string[] = [];
    const dedupedDocs = new Set<string>();
    const dedupedCands: Cand[] = [];
    let checksResurfacedThisTurn = 0;
    let suppressedChecksCount = 0;
    let paced = false;
    if (budget > 0 && window.length && spentFrac >= 0.5 && !strong(window[0]!)) paced = true;
    if (!paced) {
      window.forEach((x, i) => {
        const dispId = displayPluginSkillId(metaOf(x.c, x.doc));
        const last = state.last[dispId] ?? state.last[x.id];
        if (last !== undefined) {
          let again = x.explicit || (i === 0 && strong(x) && turnNo - last >= RESUGGEST_AFTER_TURNS && !state.again[dispId] && !state.again[x.id]);
          let checkResurface = false;
          if (!again && isConfirmedMandatoryCand(x)) {
            const fm = fmByDoc.get(`${x.c}:${x.doc}`);
            const seenFms = state.checks_seen?.[dispId] ?? state.checks_seen?.[x.id] ?? [];
            if (fm && !seenFms.includes(fm.id)) {
              if (seenFms.length === 0) {
                again = true;
                checkResurface = true;
              } else if ((state.checks_resurfaced ?? 0) + checksResurfacedThisTurn < MANDATORY_CHECK_RESURFACE_CAP) {
                again = true;
                checkResurface = true;
                checksResurfacedThisTurn += 1;
              } else {
                suppressedChecksCount += 1;
              }
            }
          }
          if (!again) { deduped.push(dispId); dedupedDocs.add(`${x.c}:${x.doc}`); dedupedCands.push(x); return; }
          if (!x.explicit && !checkResurface) resuggested.push(dispId);
        }
        picked.push(x);
      });
    }
    const passesGate = (x: Cand) => {
      if (x.rescued) return true;
      if (cos[x.c]) return near(x);
      const r = ranks[x.c]!;
      const gs = r.gateStats(x.doc);
      return passesLexicalGate(x.c, x.ratio, r.ngramSimOf(x.doc), r.nDirect, gs.directMatches, gs.bodyOnly, gs.nameHit);
    };
    let gated = false;
    if (!pick && input.top_gate !== undefined && input.top_gate > 0 && picked.length > 0) {
      const hasExplicit = picked.some(x => x.explicit);
      const primaryPassing = picked.filter(x => x.explicit || passesGate(x));
      if (primaryPassing.length === 0) {
        gated = true;
        picked.length = 0;
      } else {
        const topRatio = Math.max(...primaryPassing.map(x => x.ratio));
        const secFloor = Math.max(topRatio * 0.28, input.top_gate * 0.25);
        const kept = picked.filter(x => x.explicit || passesGate(x) || (!hasExplicit && x.ratio >= secFloor));
        picked.splice(0, picked.length, ...kept);
      }
    }
    const isEligibleProject = (x: Cand) => loaded[x.c]!.receipt.catalog.scope === 'project' && x.ratio >= 0.25;
    if (!gated && !pick && !hasVectors && picked.some(isEligibleProject)) {
      const boostKey = (x: Cand) => x.ratio + (isEligibleProject(x) ? 0.25 : 0);
      picked.sort((a, b) => {
        if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
        if (a.explicit && b.explicit) return 0;
        const d = boostKey(b) - boostKey(a);
        if (d !== 0) return d;
        const ma = metaOf(a.c, a.doc);
        const mb = metaOf(b.c, b.doc);
        return cmpMetaTie({ c: a.c, name: ma.name, id: ma.id }, { c: b.c, name: mb.name, id: mb.id });
      });
    }
    const remaining = Math.max(0, budget - state.spent);
    const buildPrimarySuggestion = (x: Cand, namesOnly: boolean, extraComposedFor?: string[]): Suggestion => {
      const m = metaOf(x.c, x.doc);
      const fields = ranks[x.c]!.matchedFields(x.doc).fields;
      const match_strength = strengthOf(x);
      const ngramSim = ranks[x.c]!.ngramSimOf(x.doc);
      const words = [
        reasonText(fields),
        ngramSim > NGRAM_FLOOR ? `ngram: ${ngramSim.toFixed(2)}` : '',
        near(x) ? `meaning: cosine ${cos[x.c]![x.doc]!.toFixed(3)}` : '',
      ].filter(Boolean).join('; ');
      const lDec = lessonDecisionOf(x.c, x.doc);
      const vaulted = lDec.allow && lDec.isLesson && lDec.vaulted;
      const baseReason = x.explicit
        ? `named in the turn; ${m.dep ? `deprecated${m.rep ? `, use ${m.rep} instead` : ''}; ` : ''}${words}`
        : x.picked
          ? 'picked by the model picker'
          : words;
      const fm = appActive ? fmByDoc.get(`${x.c}:${x.doc}`) : undefined;
      const reason = fm ? formatFailureModeReason(fm, baseReason) : baseReason;
      return {
        id: displayPluginSkillId(m),
        name: m.name,
        score: round4(x.score),
        summary: namesOnly ? '' : m.summary,
        reason,
        match_strength,
        ...(!vaulted && m.path ? { path: m.path } : {}),
        ...(lDec.allow && lDec.isLesson ? { rev: lDec.rev } : {}),
        catalog: loaded[x.c]!.name,
        ...(extraComposedFor?.length ? { composed_for: extraComposedFor } : {}),
        ...(!namesOnly && m.hdocs?.length ? { hardening_docs: m.hdocs } : {}),
      };
    };

    const composeExcluded = new Set([...input.exclude, ...prohibitedIds]);
    const composePreloaded = new Set((opts.preloaded ?? []).filter(id => !prohibitedIds.has(id)));
    const isProhibitedTarget = prohibitedIds.size > 0
      ? (m: ReturnType<IndexReader['meta']>) => prohibitedIds.has(m.id) || prohibitedIds.has(displayPluginSkillId(m))
      : undefined;
    if (!gated && !pick && !settings.compose.disabled && picked.length >= 2) {
      promoteComposingParents({
        loaded,
        picked,
        config: settings.compose,
        harness: input.harness,
        others,
        excluded: composeExcluded,
        hidden: new Set(hiddenAll),
        ...(hostShadowedSet.size ? { hostShadowed: hostShadowedSet } : {}),
        ...(hostShadowedReasons ? { hostShadowedReasons } : {}),
        rebuildCommandPrefix: opts.runtime.rebuildCommandPrefix,
        preloaded: composePreloaded,
        ...(isProhibitedTarget ? { isProhibitedTarget } : {}),
        namesOnly: Boolean(opts.namesOnly),
        depLast: state.dep_last,
        check,
        onInternalError: (e) => logUnexpected(home, opts.runtime.hostVersion, e),
        ...(disabledPluginChecker ? { isDisabledPluginDoc: disabledPluginChecker } : {}),
        lessonDecisionOf,
      });
    }

    const legacyDiagnostics: ComposeDiagnostic[] = [];
    if (!settings.compose.disabled && picked.length > 0) {
      for (const x of picked) {
        const l = loaded[x.c]!;
        if (hasDiskComposesOnLegacyIndex(l, x.doc)) {
          l.stale = l.stale ?? 'composes_missing';
          stampStale(home, l, 'composes_missing', settings.autoRebuild && !opts.offline, opts.runtime);
          base.meta.index_stale = true;
          const cmd = catalogRebuildCommand(l.receipt, opts.runtime.rebuildCommandPrefix);
          legacyDiagnostics.push({
            code: 'composes_missing',
            catalog: l.name,
            parent: x.id,
            fix: composeFixFor('composes_missing', undefined, cmd),
          });
        }
      }
    }

    const allowOptionalChild = appActive && scoredText
      ? (childMeta: ReturnType<IndexReader['meta']>, c: number) => {
          const entry = appEntryOf(c, childMeta.id);
          if (!entry?.anti_triggers?.length) return true;
          const ev = evaluateSkillApplicability(entry, scoredText, { explicit: false, directNameOrTriggerHit: false, userSkipChecks, ...(scoredTurn ? { turn: scoredTurn } : {}) });
          return !ev.vetoed;
        }
      : undefined;

    const mandatoryPicked = appActive ? picked.filter(isConfirmedMandatoryCand) : [];
    const advisoryPicked = mandatoryPicked.length > 0 ? picked.filter(x => !isConfirmedMandatoryCand(x)) : picked;
    const checksSurfaced: Array<[string, string]> = [];
    let mandatoryBlock = '';
    let mandatoryTokens = 0;
    let mandatoryKeptSuggestions: Suggestion[] = [];
    const pathRouted = opts.pathRouted ?? effectivePathRouted(input.harness, opts.runtime);

    let block = '';
    let blockTokens = 0;
    let exhausted = false;
    let suggestions: Suggestion[] = [];
    let keptPrimaryIds: string[] = [];
    let keptDepOnlyIds: string[] = [];
    const keptDocs = new Set<string>();
    let skipCommit = false;
    let composeReport: ComposeTurnReport | undefined;
    let advRenderedComposed: {
      groups: BlockGroup[];
      keptLines: BlockLine[];
      childMetaById: ReturnType<typeof expandComposedSkills>['childMetaById'];
      groupReports: ComposeTurnReport['groups'];
      diagnostics: ComposeDiagnostic[];
      bodyTokensEstimated: number;
      error?: ComposeTurnReport['error'];
      cap: number;
      pickedById: Map<string, Cand>;
      pickedByKey: Map<string, Cand>;
    } | null = null;
    let advRenderedFlat: { kept: Cand[]; lines: BlockLine[]; cap: number } | null = null;

    if (mandatoryPicked.length > 0) {
      const mItems: MandatoryCheckRenderItem[] = mandatoryPicked.map((x) => {
        const m = metaOf(x.c, x.doc);
        const entry = appEntryOf(x.c, x.id)!;
        const fm = fmByDoc.get(`${x.c}:${x.doc}`);
        const namesOnly = Boolean(opts.namesOnly) || loaded[x.c]!.receipt.catalog.hints === 'names_only';
        return {
          id: displayPluginSkillId(m),
          label: manifestLabelForCheck(entry, fm?.id),
          ...(m.path ? { path: m.path } : {}),
          ...(entry.check_profile?.gate_ids?.length ? { gate_ids: entry.check_profile.gate_ids } : {}),
          trusted_bundled: Boolean(entry.trusted_bundled),
          namesOnly,
          scope: loaded[x.c]!.receipt.catalog.scope,
          readConfirmed: true,
        };
      });
      const mCap = Math.min(BLOCK_TOKEN_CAP, remaining);
      let mRes = renderMandatoryChecksBlock(mItems, {
        harness: input.harness,
        loadHint: opts.loadHint,
        readRoot: opts.readRoot,
        pathRouted,
        omitPaths: others,
        cap: mCap,
        suppressedCount: suppressedChecksCount,
        confirmed: true,
      });
      const namedMandatory = mandatoryPicked.filter(x => x.explicit);
      if (budget > 0 && mRes.keptIds.length === 0 && namedMandatory.length > 0) {
        const namedSet = new Set(namedMandatory.map(x => displayPluginSkillId(metaOf(x.c, x.doc))));
        mRes = renderMandatoryChecksBlock(mItems.filter(it => namedSet.has(it.id)), {
          harness: input.harness,
          loadHint: opts.loadHint,
          readRoot: opts.readRoot,
          pathRouted,
          omitPaths: others,
          cap: BLOCK_TOKEN_CAP,
          suppressedCount: suppressedChecksCount,
          confirmed: true,
        });
      }
      if (budget === 0 || remaining === 0 || (mandatoryPicked.length > 0 && mRes.keptIds.length === 0 && remaining < BLOCK_TOKEN_CAP)) {
        exhausted = true;
      }
      mandatoryBlock = mRes.block;
      mandatoryTokens = mRes.tokens;
      const keptMSet = new Set(mRes.keptIds);
      for (const x of mandatoryPicked) {
        const dispId = displayPluginSkillId(metaOf(x.c, x.doc));
        if (!keptMSet.has(dispId)) continue;
        keptDocs.add(`${x.c}:${x.doc}`);
        keptPrimaryIds.push(dispId);
        mandatoryKeptSuggestions.push(buildPrimarySuggestion(x, false));
        const fm = fmByDoc.get(`${x.c}:${x.doc}`);
        const entry = appEntryOf(x.c, x.id);
        const fmId = fm?.id ?? entry?.failure_modes?.[0]?.id ?? 'default';
        checksSurfaced.push([dispId, fmId]);
      }
    }

    const advisoryCap = mandatoryTokens > 0
      ? Math.max(0, (input.harness === 'openclaw' ? Math.min(BLOCK_TOKEN_CAP, remaining, OPENCLAW_MANDATORY_TOKEN_TARGET) : Math.min(BLOCK_TOKEN_CAP, remaining)) - mandatoryTokens - 2)
      : Math.min(BLOCK_TOKEN_CAP, remaining);
    const hasComposablePicked = !settings.compose.disabled && advisoryPicked.some(x => Boolean(metaOf(x.c, x.doc).cmp?.length));

    if (hasComposablePicked && (advisoryCap > 0 || mandatoryTokens === 0)) {
      const exp = expandComposedSkills({
        loaded,
        picked: advisoryPicked,
        config: settings.compose,
        harness: input.harness,
        others,
        excluded: composeExcluded,
        hidden: new Set(hiddenAll),
        ...(hostShadowedSet.size ? { hostShadowed: hostShadowedSet } : {}),
        ...(hostShadowedReasons ? { hostShadowedReasons } : {}),
        rebuildCommandPrefix: opts.runtime.rebuildCommandPrefix,
        preloaded: composePreloaded,
        ...(isProhibitedTarget ? { isProhibitedTarget } : {}),
        namesOnly: Boolean(opts.namesOnly),
        depLast: state.dep_last,
        check,
        onInternalError: (e) => logUnexpected(home, opts.runtime.hostVersion, e),
        ...(disabledPluginChecker ? { isDisabledPluginDoc: disabledPluginChecker } : {}),
        lessonDecisionOf,
        ...(allowOptionalChild ? { allowOptionalChild } : {}),
        beforeExpandPrimary: opts.beforeExpandCompose,
      });
      skipCommit = exp.timedOut;
      if (exp.legacyChildren.length > 0) {
        const seenLegacy = new Set<string>();
        for (const lc of exp.legacyChildren) {
          const l = loaded[lc.c]!;
          const lk = `${l.name}:${lc.parent}`;
          if (seenLegacy.has(lk)) continue;
          seenLegacy.add(lk);
          l.stale = l.stale ?? 'composes_missing';
          stampStale(home, l, 'composes_missing', settings.autoRebuild && !opts.offline, opts.runtime);
          base.meta.index_stale = true;
          const cmd = catalogRebuildCommand(l.receipt, opts.runtime.rebuildCommandPrefix);
          legacyDiagnostics.push({
            code: 'composes_missing',
            catalog: l.name,
            parent: lc.parent,
            fix: composeFixFor('composes_missing', undefined, cmd),
          });
        }
      }
      let usedGroups = exp.groups;
      let usedComposedCap = advisoryCap;
      let rg = renderBlockGroups(usedGroups, { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedComposedCap, canonicalPathBudget: appActive });
      if (mandatoryTokens === 0) {
        exhausted = budget === 0 || remaining === 0 || (exp.groups.length > 0 && rg.keptGroups === 0 && remaining < BLOCK_TOKEN_CAP);
        const namedGroups = exp.groups.filter(g => g.explicit);
        if (budget > 0 && rg.keptGroups === 0 && namedGroups.length > 0) {
          usedGroups = namedGroups;
          usedComposedCap = BLOCK_TOKEN_CAP;
          rg = renderBlockGroups(usedGroups, { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedComposedCap, canonicalPathBudget: appActive });
        }
      }
      block = mandatoryBlock && rg.block ? `${mandatoryBlock}\n\n${rg.block}` : (mandatoryBlock || rg.block);
      blockTokens = block ? estimateTokens(block) : 0;

      const renderDiagnostics: ComposeDiagnostic[] = [];
      const groupReports = exp.groupReports.map(gr => ({ ...gr, required_children: [...gr.required_children], optional_children: [...gr.optional_children] }));
      for (const deferredId of rg.blockCapDeferredPrimaries) {
        const rep = groupReports.find(gr => gr.primary === deferredId);
        const fix = composeFixFor('compose_block_cap_exceeded');
        if (rep) {
          rep.status = 'deferred';
          rep.required_children = [];
          rep.optional_children = [];
          rep.reason = 'compose_block_cap_exceeded';
          rep.fix = fix;
        }
        renderDiagnostics.push({ code: 'compose_block_cap_exceeded', parent: deferredId, fix });
      }
      if (rg.droppedOptionalIds.length > 0) {
        const droppedSet = new Set(rg.droppedOptionalIds);
        for (const rep of groupReports) {
          const removed = rep.optional_children.filter(id => droppedSet.has(id));
          if (removed.length > 0) {
            rep.optional_children = rep.optional_children.filter(id => !droppedSet.has(id));
            if (rep.status === 'runnable') rep.status = 'optional_omitted';
            for (const id of removed) renderDiagnostics.push({ code: 'compose_optional_dropped', parent: rep.primary, child: id, detail: 'block_cap' });
          }
        }
      }

      const pickedById = new Map(advisoryPicked.map(x => [x.id, x]));
      const pickedByKey = new Map(advisoryPicked.map(x => [`${x.c}:${x.doc}`, x]));
      const advSuggestions = rg.keptLines.map(line => {
        const primary = line.recordKey ? pickedByKey.get(line.recordKey) : pickedById.get(line.id);
        if (primary) {
          keptPrimaryIds.push(displayPluginSkillId(metaOf(primary.c, primary.doc)));
          keptDocs.add(`${primary.c}:${primary.doc}`);
          return buildPrimarySuggestion(primary, line.namesOnly, line.composedBy);
        }
        const cm = exp.childMetaById.get(line.id)
          ?? [...exp.childMetaById.values()].find(v => line.recordKey === `${v.c}:${v.doc}`)!;
        const dispChildId = displayPluginSkillId(cm.meta);
        keptDepOnlyIds.push(dispChildId);
        keptDocs.add(`${cm.c}:${cm.doc}`);
        const parents = line.composedBy ?? cm.composedFor;
        const mode = line.composeMode ?? cm.mode;
        const cDec = lessonDecisionOf(cm.c, cm.doc);
        const cVaulted = cDec.allow && cDec.isLesson && cDec.vaulted;
        return {
          id: dispChildId,
          name: cm.meta.name,
          score: 0,
          summary: line.namesOnly ? '' : cm.meta.summary,
          reason: `composed (${mode}) by ${parents.join(', ')}`,
          match_strength: 'composed' as const,
          ...(!cVaulted && cm.meta.path ? { path: cm.meta.path } : {}),
          ...(cDec.allow && cDec.isLesson ? { rev: cDec.rev } : {}),
          catalog: cm.catalog,
          composed_for: parents,
          compose_mode: mode,
          ...(!line.namesOnly && line.sections?.length ? { sections: line.sections } : {}),
          ...(!line.namesOnly && line.role ? { role: line.role } : {}),
          ...(!line.namesOnly && cm.meta.hdocs?.length ? { hardening_docs: cm.meta.hdocs } : {}),
        };
      });
      suggestions = [...mandatoryKeptSuggestions, ...advSuggestions];

      const depLinesText = rg.keptLines
        .filter(l => !(l.recordKey ? pickedByKey.has(l.recordKey) : pickedById.has(l.id)))
        .map(l => suggestionLine(l, input.harness, undefined, pathRouted ? { includePath: true } : undefined))
        .join('\n');
      const composeBlockTokens = depLinesText ? Math.min(rg.tokens, estimateTokens(depLinesText)) : 0;
      composeReport = {
        groups: groupReports,
        diagnostics: [...legacyDiagnostics, ...exp.diagnostics, ...renderDiagnostics],
        block_tokens: composeBlockTokens,
        evicted_primaries: rg.evictedPrimaries,
        body_tokens_estimated: exp.bodyTokensEstimated,
        ...(exp.error ? { error: exp.error } : {}),
      };
      advRenderedComposed = {
        groups: usedGroups.slice(0, rg.keptGroups),
        keptLines: rg.keptLines,
        childMetaById: exp.childMetaById,
        groupReports,
        diagnostics: [...legacyDiagnostics, ...exp.diagnostics, ...renderDiagnostics],
        bodyTokensEstimated: exp.bodyTokensEstimated,
        ...(exp.error ? { error: exp.error } : {}),
        cap: usedComposedCap,
        pickedById,
        pickedByKey,
      };
    } else {
      const lines: BlockLine[] = advisoryPicked.map(x => {
        const m = metaOf(x.c, x.doc);
        const namesOnly = Boolean(opts.namesOnly) || loaded[x.c]!.receipt.catalog.hints === 'names_only';
        const lDec = lessonDecisionOf(x.c, x.doc);
        const isLes = lDec.allow && lDec.isLesson;
        const vaulted = isLes && lDec.vaulted;
        return { id: displayPluginSkillId(m), name: m.name, summary: m.summary, ...(!vaulted && m.path ? { path: m.path } : {}), ...(isLes ? { rev: lDec.rev, ...(vaulted ? { vaulted: true } : {}) } : {}), namesOnly, ...(!namesOnly && m.hdocs?.length ? { hardeningDocs: m.hdocs } : {}), recordKey: `${x.c}:${x.doc}` };
      });
      let usedFlatCap = advisoryCap;
      let r = usedFlatCap > 0 && lines.length > 0
        ? renderBlock(lines, { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedFlatCap, canonicalPathBudget: appActive })
        : { block: '', tokens: 0, kept: 0 };
      if (mandatoryTokens === 0) {
        exhausted = budget === 0 || remaining === 0 || (advisoryPicked.length > 0 && r.kept === 0 && remaining < BLOCK_TOKEN_CAP);
        const named = advisoryPicked.filter(x => x.explicit).length;
        if (budget > 0 && r.kept === 0 && named > 0) {
          usedFlatCap = BLOCK_TOKEN_CAP;
          r = renderBlock(lines.slice(0, named), { harness: input.harness, loadHint: opts.loadHint, readRoot: opts.readRoot, pathRouted, cap: usedFlatCap, canonicalPathBudget: appActive });
        }
      }
      const kept = advisoryPicked.slice(0, r.kept);
      block = mandatoryBlock && r.block ? `${mandatoryBlock}\n\n${r.block}` : (mandatoryBlock || r.block);
      blockTokens = block ? estimateTokens(block) : 0;
      for (const x of kept) keptDocs.add(`${x.c}:${x.doc}`);
      keptPrimaryIds = [...keptPrimaryIds, ...kept.map(x => displayPluginSkillId(metaOf(x.c, x.doc)))];
      suggestions = [...mandatoryKeptSuggestions, ...kept.map((x, idx) => buildPrimarySuggestion(x, lines[idx]!.namesOnly))];
      if (kept.length > 0) {
        advRenderedFlat = { kept, lines: lines.slice(0, kept.length), cap: usedFlatCap };
      }
      if (settings.compose.explicitlyDisabled || settings.compose.invalid !== null) {
        composeReport = {
          disabled: true,
          ...(settings.compose.invalid ? { config_invalid: settings.compose.invalid } : {}),
          groups: [],
          diagnostics: settings.compose.invalid
            ? [{ code: 'compose_config_invalid', fix: composeFixFor('compose_config_invalid'), detail: settings.compose.invalid }]
            : [],
          block_tokens: 0,
          evicted_primaries: [],
        };
      } else {
        const keptComposable = !settings.compose.disabled
          ? kept.filter(x => (loaded[x.c]!.receipt.catalog.composes ?? 0) > 0)
          : [];
        const evictedComposable = !settings.compose.disabled
          ? advisoryPicked.slice(r.kept).filter(x => (loaded[x.c]!.receipt.catalog.composes ?? 0) > 0)
          : [];
        if (legacyDiagnostics.length > 0 || keptComposable.length > 0 || evictedComposable.length > 0) {
          composeReport = {
            groups: keptComposable.map(x => ({
              primary: displayPluginSkillId(metaOf(x.c, x.doc)),
              status: 'runnable' as const,
              required_children: [],
              optional_children: [],
            })),
            diagnostics: legacyDiagnostics,
            block_tokens: 0,
            evicted_primaries: evictedComposable.map(x => displayPluginSkillId(metaOf(x.c, x.doc))),
          };
        }
      }
    }

    const domainAbstainedBeforeStructural = suggestions.length === 0 && appActive && hadGatePassingVeto && !exhausted;
    const preStructuralHadStrongNewSkill = Boolean(
      suggestions.length > 0
      && liveActiveTask?.skill_id
      && suggestions[0]!.id !== liveActiveTask.skill_id
      && (suggestions[0]!.match_strength === 'named' || suggestions[0]!.match_strength === 'name' || suggestions[0]!.match_strength === 'triggers'),
    );
    const willApplyContinuity = Boolean(
      appActive
      && key
      && !anyForeignScope
      && !negatedAll
      && !mandatoryTokens
      && liveActiveTask?.status === 'active'
      && liveActiveTask.read_confirmed === true
      && !isTransientTurn
      && liveActiveTask.skill_id
      && !window.some(x => x.explicit && displayPluginSkillId(metaOf(x.c, x.doc)) !== liveActiveTask.skill_id)
      && (
        taskLifecycleIntent === 'retry'
        || isStatusQ
        || ((isAnaphoricFollowUp || isScheduledResume)
          && !domainAbstainedBeforeStructural
          && !preStructuralHadStrongNewSkill)
      ),
    );
    let structuralPrunedAny = false;

    const structuralEnabled = resolveStructuralDisambiguatorEnabled({
      appActive,
      explicitOption: opts.structuralDisambiguator,
      harness: input.harness,
      minMatchStrength: input.min_match_strength,
      env,
    });
    if (
      structuralEnabled
      && !pick
      && scoredText
      && !willApplyContinuity
      && (advRenderedFlat !== null || advRenderedComposed !== null)
    ) {
      const advStart = mandatoryKeptSuggestions.length;
      const advPairs: Array<{ cand: Cand; sug: Suggestion; dk: string }> = [];
      if (advRenderedFlat) {
        for (let i = 0; i < advRenderedFlat.kept.length; i++) {
          const cand = advRenderedFlat.kept[i]!;
          const sug = suggestions[advStart + i];
          if (sug) advPairs.push({ cand, sug, dk: `${cand.c}:${cand.doc}` });
        }
      } else if (advRenderedComposed) {
        for (let i = 0; i < advRenderedComposed.keptLines.length; i++) {
          const line = advRenderedComposed.keptLines[i]!;
          const cand = line.recordKey
            ? advRenderedComposed.pickedByKey.get(line.recordKey)
            : advRenderedComposed.pickedById.get(line.id);
          const sug = suggestions[advStart + i];
          if (cand && sug) advPairs.push({ cand, sug, dk: `${cand.c}:${cand.doc}` });
        }
      }

      const maxBandRatio = STRUCTURAL_DISAMBIGUATOR_CONFIG.ambiguityBand.maxScoreRatio;
      const needInspect = advPairs.some(({ cand, sug }) => (
        !cand.explicit
        && !cand.picked
        && !cand.rescued
        && sug.match_strength !== 'named'
        && sug.match_strength !== 'composed'
        && sug.match_strength !== 'picked'
        && cand.ratio < maxBandRatio
      ));
      if (needInspect) {
        const structuralQueryGroups = extractStructuralQueryGroups(scoredText);
        const droppedAdvKeys = new Set<string>();
        const droppedAdvIds = new Set<string>();
        for (const { cand, sug, dk } of advPairs) {
          if (cand.explicit || cand.picked || cand.rescued) continue;
          if (sug.match_strength === 'named' || sug.match_strength === 'composed' || sug.match_strength === 'picked') continue;
          if (cand.ratio >= maxBandRatio) continue;
          const feat = inspectStructuralCandidate(loaded[cand.c]!.ix, cand.doc, structuralQueryGroups, {
            score: cand.score,
            ratio: cand.ratio,
            reason: sug.reason,
            corpus,
            ngramSim: ranks[cand.c]!.ngramSimOf(cand.doc),
          });
          if (isStructurallyWeakSupport(sug, feat)) {
            droppedAdvKeys.add(dk);
            droppedAdvIds.add(sug.id);
            const veto: ApplicabilityVeto = {
              id: sug.id,
              catalog: loaded[cand.c]!.name,
              reason: 'structural_weak_support',
              matched: [
                `ratio=${round4(feat.ratio)}`,
                `meta=${feat.nMeta}/${feat.nQ}`,
                `any=${feat.nAny}/${feat.nQ}`,
                `mCov=${round4(feat.mCov)}`,
                `aCov=${round4(feat.aCov)}`,
              ],
            };
            if (!vetoByDoc.has(dk)) {
              vetoByDoc.set(dk, veto);
              if (vetoes.length < 16) vetoes.push(veto);
            }
            hadGatePassingVeto = true;
          }
        }

        if (droppedAdvKeys.size > 0) {
          structuralPrunedAny = true;
          const mandatoryDocKeys = new Set<string>();
          if (mandatoryKeptSuggestions.length > 0) {
            const keptMIdSet = new Set(mandatoryKeptSuggestions.map(s => s.id));
            for (const x of mandatoryPicked) {
              if (keptMIdSet.has(displayPluginSkillId(metaOf(x.c, x.doc)))) {
                mandatoryDocKeys.add(`${x.c}:${x.doc}`);
              }
            }
          }

          if (advRenderedFlat) {
            const survivingKept: Cand[] = [];
            const survivingLines: BlockLine[] = [];
            const survivingAdvSuggestions: Suggestion[] = [];
            for (let i = 0; i < advRenderedFlat.kept.length; i++) {
              const x = advRenderedFlat.kept[i]!;
              if (droppedAdvKeys.has(`${x.c}:${x.doc}`)) continue;
              survivingKept.push(x);
              survivingLines.push(advRenderedFlat.lines[i]!);
              survivingAdvSuggestions.push(suggestions[advStart + i]!);
            }
            const r2 = survivingLines.length > 0
              ? renderBlock(survivingLines, {
                  harness: input.harness,
                  loadHint: opts.loadHint,
                  readRoot: opts.readRoot,
                  pathRouted,
                  cap: advRenderedFlat.cap,
                  canonicalPathBudget: appActive,
                })
              : { block: '', tokens: 0, kept: 0 };
            const kept2 = survivingKept.slice(0, r2.kept);
            block = mandatoryBlock && r2.block ? `${mandatoryBlock}\n\n${r2.block}` : (mandatoryBlock || r2.block);
            blockTokens = block ? estimateTokens(block) : 0;
            keptDocs.clear();
            for (const mk of mandatoryDocKeys) keptDocs.add(mk);
            for (const x of kept2) keptDocs.add(`${x.c}:${x.doc}`);
            keptPrimaryIds = [
              ...mandatoryKeptSuggestions.map(s => s.id),
              ...kept2.map(x => displayPluginSkillId(metaOf(x.c, x.doc))),
            ];
            suggestions = [...mandatoryKeptSuggestions, ...survivingAdvSuggestions.slice(0, r2.kept)];
            if (composeReport && !composeReport.disabled) {
              const keptIdSet = new Set(keptPrimaryIds);
              composeReport = {
                ...composeReport,
                groups: composeReport.groups.filter(g => keptIdSet.has(g.primary)),
              };
              if (
                composeReport.groups.length === 0
                && composeReport.diagnostics.length === 0
                && composeReport.evicted_primaries.length === 0
              ) {
                composeReport = undefined;
              }
            }
          } else if (advRenderedComposed) {
            const lineKeyOf = (l: BlockLine) => (l.recordKey ? `${l.id}\0${l.recordKey}` : l.id);
            const origRenderedLineKeys = new Set<string>();
            const origKeptChildForParent = new Set<string>();
            for (const l of advRenderedComposed.keptLines) {
              const lk = lineKeyOf(l);
              origRenderedLineKeys.add(lk);
              if (!l.composedBy?.length) continue;
              for (const parentId of l.composedBy) {
                origKeptChildForParent.add(`${parentId}\0${lk}`);
              }
            }
            const pruneGroupChildren = (
              children: readonly BlockLine[],
              reachableIds: Set<string>,
              allowDropOptional: boolean,
            ): BlockLine[] => {
              const keptIdx = new Set<number>();
              const keptParents = new Map<number, string[]>();
              let changed = true;
              while (changed) {
                changed = false;
                for (let i = 0; i < children.length; i++) {
                  if (keptIdx.has(i)) continue;
                  const c = children[i]!;
                  const lk = lineKeyOf(c);
                  if (!origRenderedLineKeys.has(lk)) continue;
                  if (
                    allowDropOptional
                    && c.composeMode === 'optional'
                    && ((c.recordKey && droppedAdvKeys.has(c.recordKey)) || droppedAdvIds.has(c.id))
                  ) {
                    continue;
                  }
                  const parents = (c.composedBy ?? []).filter(
                    p => reachableIds.has(p) && origKeptChildForParent.has(`${p}\0${lk}`),
                  );
                  if (parents.length === 0) continue;
                  keptIdx.add(i);
                  keptParents.set(i, parents);
                  reachableIds.add(c.id);
                  changed = true;
                }
              }
              const out: BlockLine[] = [];
              for (let i = 0; i < children.length; i++) {
                if (!keptIdx.has(i)) continue;
                const c = children[i]!;
                const parents = keptParents.get(i)!;
                out.push(parents.length === (c.composedBy?.length ?? 0) ? c : { ...c, composedBy: parents });
              }
              return out;
            };
            const survivingGroups: BlockGroup[] = [];
            for (const g of advRenderedComposed.groups) {
              const pk = g.primary.recordKey;
              if (pk && droppedAdvKeys.has(pk)) continue;
              if (!pk && droppedAdvIds.has(g.primary.id)) continue;
              const reachableIds = new Set<string>([g.primary.id]);
              const requiredChildren = pruneGroupChildren(g.requiredChildren, reachableIds, false);
              const optionalChildren = pruneGroupChildren(g.optionalChildren, reachableIds, true);
              survivingGroups.push({
                ...g,
                requiredChildren,
                optionalChildren,
              });
            }
            const rg2 = survivingGroups.length > 0
              ? renderBlockGroups(survivingGroups, {
                  harness: input.harness,
                  loadHint: opts.loadHint,
                  readRoot: opts.readRoot,
                  pathRouted,
                  cap: advRenderedComposed.cap,
                  canonicalPathBudget: appActive,
                })
              : { block: '', tokens: 0, keptGroups: 0, keptLines: [], evictedPrimaries: [], droppedOptionalIds: [], blockCapDeferredPrimaries: [] };
            block = mandatoryBlock && rg2.block ? `${mandatoryBlock}\n\n${rg2.block}` : (mandatoryBlock || rg2.block);
            blockTokens = block ? estimateTokens(block) : 0;
            keptDocs.clear();
            for (const mk of mandatoryDocKeys) keptDocs.add(mk);
            keptPrimaryIds = mandatoryKeptSuggestions.map(s => s.id);
            keptDepOnlyIds = [];
            const advSuggestions2 = rg2.keptLines.map(line => {
              const rawPrimary = line.recordKey
                ? advRenderedComposed!.pickedByKey.get(line.recordKey)
                : advRenderedComposed!.pickedById.get(line.id);
              const primary = rawPrimary && !droppedAdvKeys.has(`${rawPrimary.c}:${rawPrimary.doc}`) && !droppedAdvIds.has(line.id)
                ? rawPrimary
                : undefined;
              if (primary) {
                keptPrimaryIds.push(displayPluginSkillId(metaOf(primary.c, primary.doc)));
                keptDocs.add(`${primary.c}:${primary.doc}`);
                return buildPrimarySuggestion(primary, line.namesOnly, line.composedBy);
              }
              const cm = advRenderedComposed!.childMetaById.get(line.id)
                ?? [...advRenderedComposed!.childMetaById.values()].find(v => line.recordKey === `${v.c}:${v.doc}`)!;
              const dispChildId = displayPluginSkillId(cm.meta);
              keptDepOnlyIds.push(dispChildId);
              keptDocs.add(`${cm.c}:${cm.doc}`);
              const parents = line.composedBy ?? cm.composedFor;
              const mode = line.composeMode ?? cm.mode;
              const cDec = lessonDecisionOf(cm.c, cm.doc);
              const cVaulted = cDec.allow && cDec.isLesson && cDec.vaulted;
              return {
                id: dispChildId,
                name: cm.meta.name,
                score: 0,
                summary: line.namesOnly ? '' : cm.meta.summary,
                reason: `composed (${mode}) by ${parents.join(', ')}`,
                match_strength: 'composed' as const,
                ...(!cVaulted && cm.meta.path ? { path: cm.meta.path } : {}),
                ...(cDec.allow && cDec.isLesson ? { rev: cDec.rev } : {}),
                catalog: cm.catalog,
                composed_for: parents,
                compose_mode: mode,
                ...(!line.namesOnly && line.sections?.length ? { sections: line.sections } : {}),
                ...(!line.namesOnly && line.role ? { role: line.role } : {}),
                ...(!line.namesOnly && cm.meta.hdocs?.length ? { hardening_docs: cm.meta.hdocs } : {}),
              };
            });
            suggestions = [...mandatoryKeptSuggestions, ...advSuggestions2];
            const survivingGroupByPrimary = new Map(survivingGroups.slice(0, rg2.keptGroups).map(g => [g.primary.id, g]));
            const depLinesText2 = rg2.keptLines
              .filter(l => {
                const rawP = l.recordKey ? advRenderedComposed!.pickedByKey.get(l.recordKey) : advRenderedComposed!.pickedById.get(l.id);
                const isSurvivingP = Boolean(rawP && !droppedAdvKeys.has(`${rawP.c}:${rawP.doc}`) && !droppedAdvIds.has(l.id));
                return !isSurvivingP;
              })
              .map(l => suggestionLine(l, input.harness, undefined, pathRouted ? { includePath: true } : undefined))
              .join('\n');
            const composeBlockTokens2 = depLinesText2 ? Math.min(rg2.tokens, estimateTokens(depLinesText2)) : 0;
            const keptPrimaryIdSet = new Set(keptPrimaryIds);
            const droppedOptSet2 = new Set(rg2.droppedOptionalIds);
            const keptGroupReports = advRenderedComposed.groupReports
              .filter(gr => keptPrimaryIdSet.has(gr.primary))
              .map(gr => {
                const sg = survivingGroupByPrimary.get(gr.primary);
                if (!sg) return gr;
                const keepReqIds = new Set(sg.requiredChildren.map(c => c.id));
                const keepOptIds = new Set(sg.optionalChildren.filter(c => !droppedOptSet2.has(c.id)).map(c => c.id));
                return {
                  ...gr,
                  required_children: gr.required_children.filter(id => keepReqIds.has(id)),
                  optional_children: gr.optional_children.filter(id => keepOptIds.has(id)),
                };
              });
            if (keptGroupReports.length > 0 || advRenderedComposed.diagnostics.length > 0 || rg2.evictedPrimaries.length > 0) {
              composeReport = {
                groups: keptGroupReports,
                diagnostics: advRenderedComposed.diagnostics,
                block_tokens: composeBlockTokens2,
                evicted_primaries: rg2.evictedPrimaries,
                body_tokens_estimated: advRenderedComposed.bodyTokensEstimated,
                ...(advRenderedComposed.error ? { error: advRenderedComposed.error } : {}),
              };
            } else {
              composeReport = undefined;
            }
          }
        }
      }
    }

    const domainAbstained = suggestions.length === 0 && appActive && hadGatePassingVeto && !exhausted;
    let activeTaskReport: ActiveTaskReport | undefined;
    let nextActiveTaskDelta: ActiveTaskState | null | undefined;
    let nextPendingTaskDelta: PendingTaskState | null | undefined;
    let nextSessionConstraintsDelta: SessionConstraintsState | null | undefined;
    let turnActiveConstraints: string[] | undefined;
    let turnExecutionAuthority: 'none' | 'inspect_only' | undefined;

    const buildPendingTask = (constraintsForPending: string[], topicHashesForPending: readonly string[] | undefined = turnTopicHashes): PendingTaskState | null => {
      const candidates: PendingTaskCandidate[] = [];
      const seenIds = new Set<string>();
      for (const sug of suggestions) {
        if (candidates.length >= 8) break;
        if (seenIds.has(sug.id)) continue;
        seenIds.add(sug.id);
        const live = findLiveActiveSkill(sug.id, sug.catalog);
        const isMand = live
          ? Boolean(
              appEntryOf(live.c, live.meta.id)?.trusted_bundled
              && appEntryOf(live.c, live.meta.id)?.check_profile?.class === 'mandatory_check'
              && loaded[live.c]!.receipt.catalog.scope !== 'project'
              && !(Boolean(opts.namesOnly) || loaded[live.c]!.receipt.catalog.hints === 'names_only'),
            )
          : false;
        candidates.push({
          skill_id: sug.id,
          ...(sug.catalog ? { catalog: sug.catalog } : {}),
          ...(live?.guardrails.length ? { guardrails: live.guardrails } : {}),
          ...(isMand ? { mandatory_check: true } : {}),
        });
      }
      if (candidates.length === 0) return null;
      return {
        candidates,
        turn: turnNo,
        updated_at: now,
        ttl_ms: input.active_task_ttl_ms ?? ACTIVE_TASK_TTL_MS,
        ...(constraintsForPending.length ? { constraints: constraintsForPending } : {}),
        ...(topicHashesForPending?.length ? { topic_hashes: [...topicHashesForPending] } : {}),
        ...(currentActorHash ? { actor_hash: currentActorHash } : {}),
        audience: currentAudience,
      };
    };

    if (appActive && key) {
      if (anyForeignScope) {
        // Strict cross-user isolation in shared session: propagate restrictive constraints ONLY with authority='none'; never mutate owner state.
        if (ownerAddsOverUnidentifiedGuestSc) {
          nextSessionConstraintsDelta = ownerAddsOverUnidentifiedGuestSc;
        }
        if (crossUserEffectiveConstraints.length > 0) {
          turnActiveConstraints = crossUserEffectiveConstraints;
          turnExecutionAuthority = 'none';
        }
      } else if (!negatedAll) {
        const explicitOtherSkill = window.some(x => x.explicit && displayPluginSkillId(metaOf(x.c, x.doc)) !== liveActiveTask?.skill_id);
        const hasStrongNewSkill = suggestions.length > 0
          && suggestions[0]!.id !== liveActiveTask?.skill_id
          && (suggestions[0]!.match_strength === 'named' || suggestions[0]!.match_strength === 'name' || suggestions[0]!.match_strength === 'triggers');

        if (liveActiveTask?.status === 'active') {
          if (isEffectiveTransientTurn) {
            // Brief unrelated/transient interruption: keep confirmed active_task and constraints intact without clearing or refreshing.
            nextActiveTaskDelta = undefined;
            if (activeStoredConstraints.length > 0) {
              turnActiveConstraints = activeStoredConstraints;
              turnExecutionAuthority = 'inspect_only';
            }
          } else {
            const contReason: 'status_followup' | 'contextual_followup' | 'retry_continuity' | null =
              !isExplicitNewTask && !mandatoryTokens && !explicitOtherSkill && liveActiveTask.skill_id
                ? (taskLifecycleIntent === 'retry'
                    ? 'retry_continuity'
                    : isStatusQ
                      ? 'status_followup'
                      : ((isAnaphoricFollowUp || isScheduledResume) && !domainAbstained && !hasStrongNewSkill && !preStructuralHadStrongNewSkill && !structuralPrunedAny)
                        ? 'contextual_followup'
                        : null)
                : null;

            const isGenuineTopicChange = Boolean(
              isExplicitNewTask
              || (
                suggestions.length > 0
                && suggestions[0]!.id !== liveActiveTask.skill_id
                && !liveActiveTask.confirmed_skills?.includes(suggestions[0]!.id)
                && !isStatusQ
                && (
                  explicitOtherSkill
                  || (
                    hasStrongNewSkill
                    && !constraintViolationAttempt
                    && !isAnaphoricFollowUp
                    && !isAnaphoricContAttempt
                    && !activeTopicOverlap
                  )
                )
              ),
            );
            if (contReason) {
              const cont = tryBuildActiveTaskContinuity(contReason, remaining);
              if (cont) {
                suggestions = cont.out.suggestions;
                block = cont.out.block;
                blockTokens = cont.out.block_tokens;
                deduped.length = 0;
                exhausted = false;
                keptPrimaryIds = [];
                keptDepOnlyIds = [];
                activeTaskReport = cont.out.active_task;
                nextActiveTaskDelta = cont.delta.active_task;
                if (cont.delta.session_constraints !== undefined) nextSessionConstraintsDelta = cont.delta.session_constraints;
                if (cont.out.active_constraints?.length) {
                  turnActiveConstraints = cont.out.active_constraints;
                  turnExecutionAuthority = cont.out.execution_authority;
                }
              } else if (persistentSessionConstraints.length > 0 || liftedAnyStored) {
                if (persistentSessionConstraints.length > 0) {
                  turnActiveConstraints = persistentSessionConstraints;
                  turnExecutionAuthority = constraintViolationAttempt ? 'none' : 'inspect_only';
                }
                nextActiveTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, activeTopicHashes, { turn: turnNo, updated_at: now });
                nextSessionConstraintsDelta = persistentSessionConstraints.length > 0
                  ? buildSessionConstraints(persistentSessionConstraints, nextActiveTaskDelta.topic_hashes)
                  : null;
              }
            } else if (isGenuineTopicChange) {
              // Genuine distinct-domain topic change: clear previous confirmed active_task and cross-topic
              // constraints, and stage the new candidates in pending_task until read-confirmed.
              nextActiveTaskDelta = null;
              nextPendingTaskDelta = buildPendingTask(turnConstraints, turnTopicHashes) ?? null;
              nextSessionConstraintsDelta = turnConstraints.length > 0
                ? buildSessionConstraints(turnConstraints, turnTopicHashes)
                : (liveSessionConstraints ? null : undefined);
              if (turnConstraints.length) turnActiveConstraints = turnConstraints;
              activeTaskReport = {
                id: liveActiveTask.skill_id,
                catalog: liveActiveTask.catalog ?? null,
                status: 'cancelled',
                continuity_applied: false,
                advisory_only: true,
                grants_execution_authority: false,
                read_confirmed: true,
                reason: 'topic_switched',
              };
            } else if (
              suggestions.length > 0
              && (suggestions[0]!.id === liveActiveTask.skill_id || liveActiveTask.confirmed_skills?.includes(suggestions[0]!.id))
            ) {
              const topSug = suggestions[0]!;
              const topLive = findLiveActiveSkill(topSug.id, topSug.catalog);
              const gr = topLive?.guardrails ?? [];
              const keepC = persistentSessionConstraints;
              const mergedCohort = [...new Set([...(liveActiveTask.cohort_skills ?? []), ...suggestions.map(s => s.id)])].slice(0, 8);
              nextActiveTaskDelta = withTaskConstraints(liveActiveTask, keepC, activeTopicHashes, {
                turn: turnNo,
                updated_at: now,
                ...(gr.length ? { guardrails: gr } : {}),
                ...(mergedCohort.length ? { cohort_skills: mergedCohort } : {}),
              });
              if (keepC.length) {
                nextSessionConstraintsDelta = buildSessionConstraints(keepC, nextActiveTaskDelta.topic_hashes);
                turnActiveConstraints = keepC;
                if (constraintViolationAttempt || isStatusQ) {
                  turnExecutionAuthority = constraintViolationAttempt ? 'none' : 'inspect_only';
                }
              } else if (liftedAnyStored) {
                nextSessionConstraintsDelta = null;
              }
            } else if (persistentSessionConstraints.length > 0 || liftedAnyStored) {
              // General persistent session-constraint carry across same-session turns (including
              // natural follow-ups without narrow phrase triggers, constraint-bound imperatives, explicit lifts,
              // and non-topic-changing turns). Refresh active_task only on related or constraint-mutating turns
              // so TTL and ACTIVE_TASK_MAX_TURNS expiry remain strictly effective.
              if (persistentSessionConstraints.length > 0) {
                turnActiveConstraints = persistentSessionConstraints;
                turnExecutionAuthority = constraintViolationAttempt ? 'none' : 'inspect_only';
              }
              if (relatesToActiveTask || hasConstraintMutation) {
                nextActiveTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, activeTopicHashes, { turn: turnNo, updated_at: now });
                nextSessionConstraintsDelta = persistentSessionConstraints.length > 0
                  ? buildSessionConstraints(persistentSessionConstraints, nextActiveTaskDelta.topic_hashes)
                  : null;
              }
              if (suggestions.length > 0 && !isScheduledResume) {
                nextPendingTaskDelta = buildPendingTask(persistentSessionConstraints, mergeTopicHashes(activeTopicHashes, turnTopicHashes)) ?? undefined;
              } else if (liftedAnyStored && livePendingTask) {
                nextPendingTaskDelta = withPendingConstraints(livePendingTask, persistentSessionConstraints);
              }
            } else if (suggestions.length > 0 && !isScheduledResume) {
              // Unconfirmed suggestion alongside a confirmed active_task: stage in pending_task without clobbering active_task.
              nextPendingTaskDelta = buildPendingTask(turnConstraints, turnTopicHashes) ?? undefined;
              if (turnConstraints.length) {
                turnActiveConstraints = turnConstraints;
                nextSessionConstraintsDelta = buildSessionConstraints(turnConstraints, turnTopicHashes);
              }
            }
          }
        } else {
          // No confirmed active task (empty, expired, cancelled tombstone, or paused):
          // NEVER persist an unconfirmed active_task; stage suggestions in pending_task and persist
          // explicit user constraints in decoupled session_constraints.
          if (activeTaskExpired && rawActiveTask) {
            nextActiveTaskDelta = null;
            activeTaskReport = {
              id: rawActiveTask.skill_id,
              catalog: rawActiveTask.catalog ?? null,
              status: 'cancelled',
              continuity_applied: false,
              advisory_only: true,
              grants_execution_authority: false,
              read_confirmed: Boolean(rawActiveTask.read_confirmed),
              reason: 'expired',
            };
          }
          if (pendingTaskExpired) nextPendingTaskDelta = null;
          if (sessionConstraintsExpired) nextSessionConstraintsDelta = null;
          if (isEffectiveTransientTurn) {
            if (activeStoredConstraints.length > 0) {
              turnActiveConstraints = activeStoredConstraints;
              turnExecutionAuthority = 'inspect_only';
            }
          } else if (!isScheduledResume) {
            const topSug = suggestions[0];
            const hasPriorTaskContext = Boolean(
              livePendingTask
              || (liveSessionConstraints?.topic_hashes && liveSessionConstraints.topic_hashes.length > 0),
            );
            const isConstraintTopicChange = Boolean(
              (liveSessionConstraints || livePendingTask || liveActiveTask)
              && (
                isExplicitNewTask
                || (
                  liveSessionConstraints
                  && hasPriorTaskContext
                  && topSug
                  && !isStatusQ
                  && topSug.id !== livePendingTask?.candidates[0]?.skill_id
                  && (topSug.match_strength === 'named' || topSug.match_strength === 'name' || topSug.match_strength === 'triggers')
                  && !constraintViolationAttempt
                  && !isAnaphoricFollowUp
                  && !isAnaphoricContAttempt
                  && !activeTopicOverlap
                )
              ),
            );
            if (isConstraintTopicChange) {
              if (isExplicitNewTask && liveActiveTask) nextActiveTaskDelta = null;
              nextPendingTaskDelta = buildPendingTask(turnConstraints, turnTopicHashes) ?? (isExplicitNewTask && livePendingTask ? null : nextPendingTaskDelta);
              nextSessionConstraintsDelta = turnConstraints.length > 0
                ? buildSessionConstraints(turnConstraints, turnTopicHashes)
                : null;
              if (turnConstraints.length) turnActiveConstraints = turnConstraints;
            } else {
              const mergedTopics = mergeTopicHashes(liveActiveTask?.topic_hashes ?? liveSessionConstraints?.topic_hashes, turnTopicHashes);
              if (suggestions.length > 0) {
                nextPendingTaskDelta = buildPendingTask(persistentSessionConstraints, mergedTopics) ?? nextPendingTaskDelta;
              } else if (liftedAnyStored && livePendingTask) {
                nextPendingTaskDelta = withPendingConstraints(livePendingTask, persistentSessionConstraints);
              }
              if (persistentSessionConstraints.length > 0) {
                turnActiveConstraints = persistentSessionConstraints;
                if (liveSessionConstraints || liveActiveTask?.status === 'paused') {
                  turnExecutionAuthority = constraintViolationAttempt ? 'none' : 'inspect_only';
                }
                if (hasConstraintMutation || relatesToActiveTask || (!hasPriorTaskContext && suggestions.length > 0)) {
                  nextSessionConstraintsDelta = buildSessionConstraints(persistentSessionConstraints, mergedTopics);
                  if (liveActiveTask?.status === 'paused' && hasConstraintMutation) {
                    nextActiveTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, mergedTopics, { updated_at: now });
                  }
                }
              } else if (liftedAnyStored) {
                nextSessionConstraintsDelta = null;
                if (liveActiveTask?.status === 'paused') {
                  nextActiveTaskDelta = withTaskConstraints(liveActiveTask, [], mergedTopics, { updated_at: now });
                }
              }
            }
          }
        }
      } else if (!isEffectiveTransientTurn && (persistentSessionConstraints.length > 0 || liftedAnyStored)) {
        if (persistentSessionConstraints.length > 0) {
          turnActiveConstraints = persistentSessionConstraints;
          turnExecutionAuthority = 'none';
        }
        const mergedTopics = mergeTopicHashes(liveActiveTask?.topic_hashes ?? liveSessionConstraints?.topic_hashes, turnTopicHashes);
        if (liveActiveTask?.status === 'active') {
          if (hasConstraintMutation) {
            nextActiveTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, mergedTopics, { turn: turnNo, updated_at: now });
            nextSessionConstraintsDelta = persistentSessionConstraints.length > 0
              ? buildSessionConstraints(persistentSessionConstraints, nextActiveTaskDelta.topic_hashes)
              : null;
          }
        } else if (!isScheduledResume && (hasConstraintMutation || relatesToActiveTask)) {
          nextSessionConstraintsDelta = persistentSessionConstraints.length > 0
            ? buildSessionConstraints(persistentSessionConstraints, mergedTopics)
            : null;
          if (liveActiveTask?.status === 'paused' && hasConstraintMutation) {
            nextActiveTaskDelta = withTaskConstraints(liveActiveTask, persistentSessionConstraints, mergedTopics, { updated_at: now });
          }
        }
        if (liftedAnyStored && livePendingTask && nextPendingTaskDelta === undefined) {
          nextPendingTaskDelta = withPendingConstraints(livePendingTask, persistentSessionConstraints);
        }
      } else if (isEffectiveTransientTurn && activeStoredConstraints.length > 0) {
        turnActiveConstraints = activeStoredConstraints;
        turnExecutionAuthority = 'inspect_only';
      }
    }

    const blockReason: BlockReason | null = suggestions.length
      ? null
      : exhausted
        ? 'budget_exhausted'
        : domainAbstained
          ? 'domain_abstained'
          : gated
            ? 'weak_top_match'
            : paced
              ? 'paced'
              : composeReport?.error
                ? 'error'
                : window.length
                  ? 'deduped'
                  : 'filtered';
    let optInHint: TurnOutput['opt_in_hint'];
    let hintedSet: string | undefined;
    if (suggestions.length === 0 && !block && blockReason === 'weak_top_match') {
      const hintRes = tryBuildOptInHint(blockReason, remaining);
      if (hintRes) {
        block = hintRes.block;
        blockTokens = hintRes.tokens;
        optInHint = hintRes.hint;
        hintedSet = hintRes.hint.set;
      }
    }
    const out: TurnOutput = {
      ...base,
      ...(domainAbstained ? { no_skill: true, no_skill_reason: 'domain_abstained' as const } : {}),
      budget_exhausted: exhausted,
      block_reason: blockReason,
      suggestions,
      block,
      block_tokens: blockTokens,
      deduped,
      ...(composeReport ? { compose: composeReport } : {}),
      ...(appActive && vetoes.length > 0 ? { vetoes } : {}),
      ...(optInHint ? { opt_in_hint: optInHint } : {}),
      ...(activeTaskReport ? { active_task: activeTaskReport } : {}),
      ...(turnActiveConstraints?.length ? { active_constraints: turnActiveConstraints } : {}),
      ...(turnExecutionAuthority ? { execution_authority: turnExecutionAuthority } : {}),
    };
    let explain: Explain | undefined;
    if (opts.explainTarget !== undefined) {
      const target = opts.explainTarget;
      let found: { c: number; doc: number } | null = null;
      let displayFallback: { c: number; doc: number } | null = null;
      let suppressedFallback: { c: number; doc: number } | null = null;
      loaded.forEach((l, c) => {
        if (found || displayFallback) return;
        for (let d = 0; d < l.ix.n; d++) {
          const m = l.ix.meta(d);
          if ((others && m.aud === 1) || isLessonDeniedDoc(c, d)) continue;
          if (m.id === target) {
            if (!isSuppressedDoc(c, d)) { found = { c, doc: d }; break; }
            if (!suppressedFallback) suppressedFallback = { c, doc: d };
          } else if (!displayFallback && l.receipt.catalog.source.kind === 'claude_plugins' && !isSuppressedDoc(c, d) && displayPluginSkillId(m) === target) {
            displayFallback = { c, doc: d };
          }
        }
      });
      if (!found) found = displayFallback ?? suppressedFallback;
      const f = found as { c: number; doc: number } | null;
      const pos = f ? ranks[f.c]!.ranked.findIndex(x => x.doc === f.doc) : -1;
      const skip = loaded.map(l => l.receipt.catalog.skipped.find(s => s.id === target && !(s.path && /[\\/]lessons[\\/]vault[\\/]/.test(s.path)))).find(Boolean);
      const fKey = f ? `${f.c}:${f.doc}` : null;
      let explainVeto = fKey ? vetoByDoc.get(fKey) : undefined;
      let explainFm = fKey ? fmByDoc.get(fKey) : undefined;
      if (appActive && f && scoredText && !explainVeto && !explainFm) {
        const entry = appEntryOf(f.c, metaOf(f.c, f.doc).id);
        if (entry) {
          const fGs = ranks[f.c]!.gateStats(f.doc);
          const fDirectHit = ranks[f.c]!.nameHits.has(f.doc) || fGs.nameOrTrigger;
          const ev = evaluateSkillApplicability(entry, scoredText, {
            explicit: false,
            directNameOrTriggerHit: fDirectHit,
            weakBodyOnlyHit: !fDirectHit && fGs.bodyOnly && fGs.directMatches <= 1,
            userSkipChecks,
            ...(scoredTurn ? { turn: scoredTurn } : {}),
          });
          if (ev.failureMode) explainFm = ev.failureMode;
          if (ev.vetoed) {
            explainVeto = {
              id: displayPluginSkillId(metaOf(f.c, f.doc)),
              catalog: loaded[f.c]!.name,
              reason: ev.vetoReason!,
              ...(ev.vetoMatched?.length ? { matched: ev.vetoMatched } : {}),
            };
          }
        }
      }
      explain = {
        target, indexed: Boolean(f), catalog: f ? loaded[f.c]!.name : null, rank: pos >= 0 ? pos + 1 : null, score: pos >= 0 ? round4(ranks[f!.c]!.ranked[pos]!.score) : null,
        fields: f ? ranks[f.c]!.matchedFields(f.doc).fields : {}, excluded: excluded.has(target) || Boolean(f && (excluded.has(metaOf(f.c, f.doc).id) || isHostShadowedDoc(f.c, f.doc) || (() => { const c = canonicalPluginSkillId(metaOf(f.c, f.doc)); return c !== null && excluded.has(c); })())), deduped: deduped.includes(target) || Boolean(f && dedupedDocs.has(`${f.c}:${f.doc}`)), in_block: suggestions.some(s => s.id === target) || Boolean(f && keptDocs.has(`${f.c}:${f.doc}`)),
        skip_reason: skip?.reason ?? null, session: key ? { turn: state.turn, spent: state.spent, budget, remaining } : null,
        ...(f && cos[f.c] ? { vector: { cosine: round4(cos[f.c]![f.doc]!), floor: floorFor } } : {}),
        ...(explainVeto ? { veto: explainVeto } : {}),
        ...(explainFm ? { failure_mode: { id: explainFm.id, invariant: explainFm.invariant, matched: explainFm.matched } } : {}),
      };
    }
    return finish(out, {
      tokens: blockTokens,
      suggested: keptPrimaryIds,
      resuggested: resuggested.filter(id => keptPrimaryIds.includes(id)),
      ...(keptDepOnlyIds.length ? { dep_suggested: keptDepOnlyIds } : {}),
      ...(checksSurfaced.length ? { checks_surfaced: checksSurfaced } : {}),
      ...(checksResurfacedThisTurn > 0 ? { checks_resurfaced_inc: checksResurfacedThisTurn } : {}),
      ...(hintedSet ? { hinted_set: hintedSet } : {}),
      ...(nextActiveTaskDelta !== undefined ? { active_task: nextActiveTaskDelta } : {}),
      ...(nextPendingTaskDelta !== undefined ? { pending_task: nextPendingTaskDelta } : {}),
      ...(nextSessionConstraintsDelta !== undefined ? { session_constraints: nextSessionConstraintsDelta } : {}),
      ...(skipCommit ? { skipCommit: true } : {}),
    }, explain);
  } finally {
    source.done(loaded);
  }
}
