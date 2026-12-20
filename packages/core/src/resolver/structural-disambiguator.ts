/**
 * Opt-in calibrated zero-dependency structural disambiguator (veto-only).
 *
 * Operates strictly post-admission over already-open `IndexReader` statistics
 * (N, DF, IDF, field postings, trigger phrase IDF, reference postings, skill-name stems)
 * with zero external dependencies, zero phrase blacklists, and zero per-skill branches.
 *
 * Guarantees:
 * - Strictly opt-in across ALL hosts (default OFF on openclaw, claude-code, codex, and all others)
 * - Enabled only via `GSKILLS_STRUCTURAL_DISAMBIGUATOR=on` or explicit `structuralDisambiguator: true | 'on'`
 * - Strictly monotone: veto or abstention ONLY (`OptIn-ON ⊆ Default-OFF`, exact ordered subsequence)
 * - Instant rollback via `GSKILLS_APPLICABILITY_LAYER=off` or unsetting `GSKILLS_STRUCTURAL_DISAMBIGUATOR`
 */
import type { IndexReader } from './index-format.js';
import { NGRAM_FLOOR } from './ngram.js';
import { maxIdf, type CorpusStats } from './rank.js';
import { STOPWORDS, WORD_SPLIT, stem } from './tokenize.js';
import type { MatchStrength } from './resolve.js';

const CAMEL_PARTS_RE = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;
const FM_MATCHED_RE = /\[matched:\s*([^\]]+)\]/;

/**
 * Frozen general-principles, scale-invariant structural thresholds calibrated
 * across independent public corpora (zero hardcoded phrases, zero skill slugs).
 */
export const STRUCTURAL_DISAMBIGUATOR_CONFIG = Object.freeze({
  ambiguityBand: Object.freeze({
    /** Normalized BM25F score ratio (score / maxIdf(N)) strictly below 1.0 max-IDF unit. */
    maxScoreRatio: 1.0,
    /** Multi-signal failure-mode matches (>= 2 distinct signals) exempt a candidate as verified. */
    exemptFailureModeSignals: 2,
    /** Declared multi-word trigger phrase IDF coverage (>= 0.70) exempts a candidate as verified. */
    exemptMultiTermPhraseCov: 0.70,
  }),
  corroboration: Object.freeze({
    /** Candidates matching >= 3 distinct raw query word groups in metadata are corroborated. */
    maxWeakMetaWords: 2,
    /** Long-query multi-term breadth exemption: >= 2 metadata hits AND >= 4 full-doc hits. */
    corroboratedFullDocWordsWithMeta2: 4,
    /** Catalog-unique metadata anchor (df === 1) corroborated by >= 2 metadata & >= 3 full-doc hits. */
    corroboratedUniqueAnchorMinMeta: 2,
    corroboratedUniqueAnchorMinAny: 3,
    /** Dual high-specificity full-doc corroboration: >= 2 words, 2nd term >= 0.70*maxIdf, LOO >= 0.15. */
    dualRareSecondIdfNorm: 0.70,
    dualRareMinAllSupportCov: 0.15,
    /** Leave-one-out supporting metadata IDF / query IDF ceiling for weak support. */
    maxMetaSupportCov: 0.15,
    /** Total matched metadata (name + description + triggers) IDF / query IDF ceiling. */
    maxMetaQueryCov: 0.30,
    /** Total matched full-skill (metadata + body + refs) IDF / query IDF ceiling. */
    maxAllQueryCov: 0.35,
    /** Short/multi-word single-term uncorroborated collision ceiling (nQ >= 2 && nAny <= 1). */
    singleTermUncorroboratedMaxAllCov: 0.55,
  }),
});

export interface StructuralQueryGroup {
  raw: string;
  whole: string;
  stems: string[];
}

export interface StructuralCandidateFeatures {
  ratio: number;
  nQ: number;
  nMeta: number;
  nAny: number;
  fullNameHit: boolean;
  bestMultiPhraseCov: number;
  mSupCov: number;
  mCov: number;
  aCov: number;
  aSupCov: number;
  topMetaDf: number;
  secondAnyIdfNorm: number;
  fmSignals: number;
  ngramSim: number;
}

/**
 * Determine whether the structural disambiguator is active for this turn.
 *
 * Strictly OPT-IN across ALL hosts (`openclaw`, `claude-code`, `codex`, `hermes`,
 * `gemini`, `muse`, `pi`, `cursor`, `qm`, and unspecified harnesses) regardless of
 * `min_match_strength`:
 *
 * Precedence:
 * 1. `appActive === false` (`GSKILLS_APPLICABILITY_LAYER=off` or invalid config) -> ALWAYS OFF.
 * 2. Explicit caller option `explicitOption` (`true | 'on' | '1' | 'true'` -> ON;
 *    `false | 'off' | '0' | 'false'` -> OFF).
 * 3. `GSKILLS_STRUCTURAL_DISAMBIGUATOR=on|1|true` -> ON.
 * 4. Default (unset, empty, `off|0|false`, or any other value) -> OFF across ALL hosts.
 */
export function resolveStructuralDisambiguatorEnabled(opts: {
  appActive: boolean;
  explicitOption?: boolean | 'on' | 'off' | string;
  harness?: string;
  minMatchStrength?: MatchStrength;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (!opts.appActive) return false;
  if (opts.explicitOption !== undefined) {
    if (typeof opts.explicitOption === 'boolean') return opts.explicitOption;
    const optNorm = String(opts.explicitOption).trim().toLowerCase();
    return optNorm === 'on' || optNorm === '1' || optNorm === 'true';
  }
  const raw = (opts.env?.GSKILLS_STRUCTURAL_DISAMBIGUATOR ?? '').trim().toLowerCase();
  return raw === 'on' || raw === '1' || raw === 'true';
}

/**
 * Group cleaned query text into distinct raw content word groups, collapsing
 * CamelCase subtokens into their parent word group so one raw query word never
 * counts as two independent pieces of corroborating evidence.
 */
export function extractStructuralQueryGroups(cleanedText: string): StructuralQueryGroup[] {
  if (!cleanedText) return [];
  const pieces = cleanedText.split(WORD_SPLIT).filter(Boolean);
  const groups: StructuralQueryGroup[] = [];
  const seenWhole = new Set<string>();
  for (const raw of pieces) {
    const lower = raw.toLowerCase();
    if (lower.length < 2 || STOPWORDS.has(lower) || /^\d+$/.test(lower)) continue;
    const whole = stem(lower);
    if (seenWhole.has(whole)) continue;
    seenWhole.add(whole);
    const stems = new Set<string>([whole]);
    if (/^[A-Za-z0-9]+$/.test(raw) && /[a-z]/.test(raw) && /[A-Z]/.test(raw)) {
      const parts = raw.match(CAMEL_PARTS_RE);
      if (parts && parts.length >= 2) {
        for (const p of parts) {
          const pl = p.toLowerCase();
          if (pl.length >= 2 && !STOPWORDS.has(pl)) stems.add(stem(pl));
        }
      }
    }
    groups.push({ raw: lower, whole, stems: [...stems] });
  }
  return groups;
}

function extractFailureModeSignalCount(reason?: string): number {
  if (!reason) return 0;
  const m = FM_MATCHED_RE.exec(reason);
  if (!m) return 0;
  return m[1]!.split(',').map(s => s.trim()).filter(Boolean).length;
}

/**
 * Compute purely catalog-derived structural corroboration features for one
 * admitted candidate directly from the already-open `IndexReader`.
 */
export function inspectStructuralCandidate(
  ix: IndexReader,
  doc: number,
  queryGroups: readonly StructuralQueryGroup[],
  opts: { score: number; ratio?: number; reason?: string; corpus?: CorpusStats; ngramSim?: number },
): StructuralCandidateFeatures {
  const localN = ix.n;
  const globalN = opts.corpus ? opts.corpus.totalN : localN;
  const gMaxIdf = globalN > 0 ? maxIdf(globalN) : 0;

  const globalDfOf = (term: string): number => {
    if (opts.corpus) return opts.corpus.dfOf(term);
    const ti = ix.termIndex(term);
    return ti >= 0 ? ix.df(ti) : 0;
  };
  const globalIdfOf = (term: string): number => {
    const df = globalDfOf(term);
    if (df <= 0) return gMaxIdf;
    return Math.log(1 + (globalN - df + 0.5) / (df + 0.5));
  };

  const m = ix.meta(doc);
  const nameStems = new Set<string>();
  for (const piece of (m.name || m.id || '').split(WORD_SPLIT)) {
    const l = piece.toLowerCase();
    if (l.length >= 2 && !STOPWORDS.has(l)) nameStems.add(stem(l));
  }

  let qIdfTotal = 0;
  const matchedMeta: Array<{ effIdf: number; df: number }> = [];
  const matchedAny: Array<{ effIdf: number; df: number }> = [];
  const matchedNameStems = new Set<string>();
  const phraseHits = new Map<number, { count: number; idfSum: number }>();

  for (const g of queryGroups) {
    qIdfTotal += globalIdfOf(g.whole);
    let bestAny: { effIdf: number; df: number } | null = null;
    let bestMeta: { effIdf: number; df: number } | null = null;
    const docPhrasesForGroup = new Map<number, number>();

    for (const s of g.stems) {
      const ti = ix.termIndex(s);
      if (ti < 0) continue;
      let name = false;
      let desc = false;
      let body = false;
      let ref = false;
      const pv = ix._postingsView(ti);
      let lo = 0;
      let hi = pv.docs.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const v = pv.docs[mid]!;
        if (v === doc) {
          name = pv.tfs[mid * 3]! > 0;
          desc = pv.tfs[mid * 3 + 1]! > 0;
          body = pv.tfs[mid * 3 + 2]! > 0;
          break;
        }
        if (v < doc) lo = mid + 1;
        else hi = mid - 1;
      }

      const matchedPhrases: number[] = [];
      const pp = ix._phrasePostingsView(ti);
      for (let i = 0; i < pp.length; i++) {
        const pid = pp[i]!;
        if (ix.phraseDoc[pid] === doc) matchedPhrases.push(pid);
      }

      const rp = ix._refPostingsView(ti);
      if (rp?.refs) {
        for (let i = 0; i < rp.refs.length; i++) {
          if (ix.refDoc[rp.refs[i]!] === doc) {
            ref = true;
            break;
          }
        }
      }

      const inMeta = name || desc || matchedPhrases.length > 0;
      const inAny = inMeta || body || ref;
      if (!inAny) continue;

      const isWhole = s === g.whole;
      const weight = isWhole ? 1.0 : 0.5;
      const gDf = globalDfOf(s);
      const gIdf = gDf > 0 ? Math.log(1 + (globalN - gDf + 0.5) / (gDf + 0.5)) : gMaxIdf;
      const effIdf = gIdf * weight;

      if (!bestAny || effIdf > bestAny.effIdf) bestAny = { effIdf, df: gDf };
      if (inMeta && (!bestMeta || effIdf > bestMeta.effIdf)) bestMeta = { effIdf, df: gDf };
      if (name && nameStems.has(s)) matchedNameStems.add(s);

      if (matchedPhrases.length > 0) {
        const lDf = ix.df(ti);
        const lIdf = Math.log(1 + (localN - lDf + 0.5) / (lDf + 0.5));
        const effLocalIdf = lIdf * weight;
        for (const pid of matchedPhrases) {
          const prev = docPhrasesForGroup.get(pid) ?? 0;
          if (effLocalIdf > prev) docPhrasesForGroup.set(pid, effLocalIdf);
        }
      }
    }

    for (const [pid, effLocalIdf] of docPhrasesForGroup) {
      const cur = phraseHits.get(pid) ?? { count: 0, idfSum: 0 };
      cur.count += 1;
      cur.idfSum += effLocalIdf;
      phraseHits.set(pid, cur);
    }
    if (bestAny) matchedAny.push(bestAny);
    if (bestMeta) matchedMeta.push(bestMeta);
  }

  matchedMeta.sort((a, b) => b.effIdf - a.effIdf);
  matchedAny.sort((a, b) => b.effIdf - a.effIdf);

  const nameLen = nameStems.size;
  const fullNameHit = nameLen >= 2 && matchedNameStems.size === nameLen;

  let bestMultiPhraseCov = 0;
  for (const [pid, info] of phraseHits) {
    if (info.count >= 2) {
      const pIdf = ix.phraseIdf[pid] || 1;
      const cov = info.idfSum / pIdf;
      if (cov > bestMultiPhraseCov) bestMultiPhraseCov = cov;
    }
  }

  const mSupCov = qIdfTotal > 0 ? matchedMeta.slice(1).reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const mCov = qIdfTotal > 0 ? matchedMeta.reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const aCov = qIdfTotal > 0 ? matchedAny.reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const aSupCov = qIdfTotal > 0 ? matchedAny.slice(1).reduce((a, x) => a + x.effIdf, 0) / qIdfTotal : 0;
  const topMetaDf = matchedMeta[0]?.df ?? Number.MAX_SAFE_INTEGER;
  const secondAnyIdfNorm = matchedAny[1] && gMaxIdf > 0 ? matchedAny[1].effIdf / gMaxIdf : 0;
  const fmSignals = extractFailureModeSignalCount(opts.reason);
  const ratio = opts.ratio !== undefined ? opts.ratio : (gMaxIdf > 0 ? opts.score / gMaxIdf : 0);
  const ngramSim = opts.ngramSim ?? 0;

  return {
    ratio,
    nQ: queryGroups.length,
    nMeta: matchedMeta.length,
    nAny: matchedAny.length,
    fullNameHit,
    bestMultiPhraseCov,
    mSupCov,
    mCov,
    aCov,
    aSupCov,
    topMetaDf,
    secondAnyIdfNorm,
    fmSignals,
    ngramSim,
  };
}

/**
 * True ONLY for genuinely ambiguous non-explicit, non-composed candidates inside
 * the calibrated ambiguity band. Explicit mentions, composed children, multi-signal
 * failure-mode matches, full multi-token skill-name matches, strong multi-term
 * trigger phrases, and high-ratio matches (>= 1.0 * maxIdf) bypass disambiguation.
 */
export function isInStructuralAmbiguityBand(
  suggestion: { match_strength: string; reason?: string },
  features: StructuralCandidateFeatures,
): boolean {
  if (suggestion.match_strength === 'named' || suggestion.match_strength === 'composed' || suggestion.match_strength === 'picked') return false;
  if (typeof suggestion.reason === 'string' && suggestion.reason.startsWith('named in the turn')) return false;
  if (features.nQ === 0) return false;
  // Pure character n-gram match (e.g. compound-spacing "web hook" -> webhook, typo, or non-exact substring):
  // exact token postings cannot measure corroboration when BM25 had zero exact token overlap.
  if (features.nAny === 0 && features.ngramSim > NGRAM_FLOOR) return false;
  const band = STRUCTURAL_DISAMBIGUATOR_CONFIG.ambiguityBand;
  if (features.fmSignals >= band.exemptFailureModeSignals) return false;
  if (features.ratio >= band.maxScoreRatio) return false;
  if (features.fullNameHit) return false;
  if (features.bestMultiPhraseCov >= band.exemptMultiTermPhraseCov) return false;
  return true;
}

/**
 * Calibrated, purely catalog-derived weak-support veto predicate.
 * Returns true when an ambiguity-band candidate lacks multi-term corroborating
 * context across the skill's metadata and document content.
 */
export function isStructurallyWeakSupport(
  suggestion: { match_strength: string; reason?: string },
  features: StructuralCandidateFeatures,
): boolean {
  if (!isInStructuralAmbiguityBand(suggestion, features)) return false;
  const c = STRUCTURAL_DISAMBIGUATOR_CONFIG.corroboration;

  // Short or multi-word query with only a single matched word and zero corroboration anywhere in the skill.
  if (features.nQ >= 2 && features.nAny <= 1 && features.aCov <= c.singleTermUncorroboratedMaxAllCov) {
    return true;
  }

  // Corroborated exemptions (all scale-invariant, catalog-derived):
  // 1. Metadata-anchored multi-term full-document breadth (protects long queries from denominator compression).
  if (features.nMeta >= 2 && features.nAny >= c.corroboratedFullDocWordsWithMeta2) return false;
  // 2. Catalog-unique metadata anchor (df === 1) corroborated by additional metadata & full-doc terms.
  if (
    features.topMetaDf === 1
    && features.nMeta >= c.corroboratedUniqueAnchorMinMeta
    && features.nAny >= c.corroboratedUniqueAnchorMinAny
  ) {
    return false;
  }
  // 3. Dual rare-term full-document corroboration (two independent high-specificity catalog terms co-occur).
  if (
    features.nAny >= 2
    && features.secondAnyIdfNorm >= c.dualRareSecondIdfNorm
    && features.aSupCov >= c.dualRareMinAllSupportCov
  ) {
    return false;
  }

  return (
    features.nMeta <= c.maxWeakMetaWords
    && features.mSupCov <= c.maxMetaSupportCov
    && features.mCov <= c.maxMetaQueryCov
    && features.aCov <= c.maxAllQueryCov
  );
}
