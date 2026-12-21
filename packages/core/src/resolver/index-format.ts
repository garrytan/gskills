/**
 * The on-disk skill index (`index.bin`): a term dictionary plus flat
 * numeric postings for core skill fields, disjunctive trigger/routing
 * phrases, and per-file child reference docs, read lazily so a turn touches
 * only the postings of its own terms.
 *
 *   0   8 bytes  magic "GBSKIDX1"
 *   8   u32 LE   header length H
 *   12  32 bytes sha256 of the header JSON
 *   44  H bytes  header JSON (format, ranker, tokenizer, counts, sections)
 *   ... sections, each 8-byte aligned:
 *       avg            f64 x 3              mean core field length (name, description, body)
 *       lens           u32 x n x 3          core field lengths per skill
 *       termOff        u32 x (terms + 1)    offsets into the decoded term string
 *       termDf         u32 x terms          skill-level document frequency per term (core U phrases U refs)
 *       postOff        u32 x (terms + 1)    first core posting of each term
 *       postDoc        u32 x postings       skill number of each core posting
 *       postTf         u16 x postings x 3   core term frequency per field (name, description, body)
 *       docPhraseCount u32 x n              unique phrase count per skill (parent + child refs)
 *       phraseDoc      u32 x phrases        owning skill number per phrase unit
 *       phraseRef      u32 x phrases        0 for parent phrase, or (ref unit index + 1) for child-scoped phrase
 *       phraseKind     u8  x phrases        0 = triggers, 1 = routing
 *       phraseIdf      f64 x phrases        catalog IDF mass (sum of idf over unique terms in the phrase)
 *       phrasePostOff  u32 x (terms + 1)    first phrase posting of each term
 *       phrasePostId   u32 x phrasePosts    phrase unit index of each posting
 *       docRefCount    u32 x n              folded child reference doc count per skill
 *       refAvg         f64 x 2              mean child ref length (description, body)
 *       refDoc         u32 x refs           owning skill number per child ref unit
 *       refLens        u32 x refs x 2       child ref field lengths (description, body)
 *       refPostOff     u32 x (terms + 1)    first child ref posting of each term
 *       refPostId      u32 x refPosts       child ref unit index of each posting
 *       refPostTf      u16 x refPosts x 2   child ref term frequency per field (description, body)
 *       metaOff        u32 x (n + 1)        offsets into the meta blob
 *       terms          utf-8                terms joined by "\n", sorted by JS string order
 *       meta           utf-8                one JSON object per skill: {id, name, summary, path?, ns?, t, dep?, rep?, aud?, jobs?}
 *
 * The same records, variant and parameters always give the same bytes: no
 * clock, generation or path of the index itself goes in. The build receipt
 * (receipt.json) carries the build time, generation and the sha256 of these
 * bytes (index_hash). The turn path checks the magic, the header checksum
 * and the total size; the full hash is checked at build, status and doctor.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { formatCliPrefix, ResolverError, shellQuote, type ResolverContext } from './errors.js';
import { buildDocNgramBuckets, NGRAM_BUCKETS, ngramBucketIdf, ngramSkillText } from './ngram.js';
import { lexTerms, TOKENIZER_ID } from './tokenize.js';
import type { SkillRecord } from './sources.js';
import type { ReferenceDoc, SkillJob } from './frontmatter.js';
import type { LessonMeta } from './lesson-policy.js';

export const INDEX_FORMAT = 1;
export const RANKER_ID = 'bm25f-a5';
export const RANKER_VERSION = 4;
export const SUPPORTED_READ_RANKER_VERSIONS = [3, 4] as const;
export const INDEX_COMPATIBILITY_DOCS = 'docs/skill-resolver.md#index-compatibility';
export const DEFAULT_IN_MEM_MAX_BYTES = 16 * 1024 * 1024;
export const FIELDS = ['name', 'description', 'triggers', 'routing', 'body'] as const;
export type Field = (typeof FIELDS)[number];
export const CORE_FIELDS = ['name', 'description', 'body'] as const;
export type CoreField = (typeof CORE_FIELDS)[number];
export type Variant = 'D' | 'T';
export interface Bm25Params { k1: number; b: number; w: Record<Field, number> }

/**
 * BM25F v4 parameters: core fields (name, description, body at 0.20),
 * disjunctive per-phrase units (triggers, routing), per-file child reference
 * docs, and additive 4096-bucket 3/4-char metadata n-gram sections.
 */
export const VARIANT_PARAMS: Readonly<Record<Variant, Bm25Params>> = {
  D: { k1: 1.2, b: 0.35, w: { name: 2.2, description: 1.1, triggers: 2.2, routing: 2.2, body: 0.20 } },
  T: { k1: 1.2, b: 0.35, w: { name: 1.8, description: 1.1, triggers: 2.4, routing: 2.4, body: 0.20 } },
};
/** sha256 of the frozen 1,444-row dev split the v4 constants were verified on. */
export const CALIBRATION_SPLIT_SHA256 = '39afe9e106746247e9f8079fe515bc1edcfbd290911f3ba72158ca8b7bd721fe';
export const HINT_CHARS = 120;
/** Unique terms one skill may post; far above what a 4 KB body and a bounded description produce. */
export const MAX_TERMS_PER_SKILL = 4096;

const MAGIC = 'GBSKIDX1';
const PREFIX = 44;
/** Term-dictionary prefix for exact selector lookup of stopword-only or distinct-id skills (never emitted by lexTerms/queryTerms, excluded from lens/avg). */
export const EXACT_NAME_PREFIX = '\u0001';

export function summaryOf(description: string): string {
  if (description.length <= HINT_CHARS) return description;
  const c = description.slice(0, HINT_CHARS);
  const sp = c.lastIndexOf(' ');
  return `${(sp > 40 ? c.slice(0, sp) : c).replace(/[\s,.;:]+$/, '')}…`;
}

export function fieldText(s: SkillRecord, f: Field, _variant: Variant): string {
  if (f === 'name') return s.name.replace(/[-_:]/g, ' ');
  if (f === 'description') return [s.description, s.whenToUse, s.refDescription].filter(Boolean).join(' ');
  if (f === 'triggers') return [...s.triggers, ...(s.refTriggers ?? [])].join(' . ');
  if (f === 'routing') return s.routing.join(' . ');
  return s.refBody ? `${s.body}\n${s.refBody}` : s.body;
}

/** Split multi-phrase RESOLVER routing rows (e.g. '"check forecast", "rain today"') into individual disjunctive phrases. */
export function splitRoutingPhrases(raw: string): string[] {
  const s = raw.trim();
  if (!s) return [];
  const segments: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '"' && (inQuote || s.indexOf('"', i + 1) !== -1)) { inQuote = !inQuote; cur += ch; }
    else if (!inQuote && (ch === ';' || ch === '|')) {
      const t = cur.trim();
      if (t) segments.push(t);
      cur = '';
    } else cur += ch;
  }
  const tail = cur.trim();
  if (tail) segments.push(tail);
  const out: string[] = [];
  for (const part of segments) {
    if (part.includes('"')) {
      const quoted: string[] = [];
      const residual = part.replace(/"([^"]{2,})"/g, (_, inner: string) => {
        const t = inner.trim();
        if (t) quoted.push(t);
        return ' ';
      });
      if (quoted.length >= 2) {
        const residualTerms = lexTerms(residual);
        if (residualTerms.length === 0 || quoted.every(q => lexTerms(q).length >= 2)) {
          out.push(...quoted);
          if (residual.includes(',')) {
            for (const piece of residual.split(',')) {
              const extra = piece.replace(/\s+/g, ' ').trim();
              if (extra && lexTerms(extra).length >= 1) out.push(extra);
            }
          } else if (residualTerms.length >= 2) {
            const extra = residual.replace(/\s+/g, ' ').trim();
            if (extra) out.push(extra);
          }
          continue;
        }
      }
      if (/^"[^"]+"$/.test(part)) {
        const unwrapped = part.slice(1, -1).trim();
        if (unwrapped) { out.push(unwrapped); continue; }
      }
    }
    out.push(part);
  }
  return out;
}

export interface SkillMetaCompose { id: string; req: 0 | 1; sec?: string[]; role?: string }
/** aud: 1 marks an `audience: owner` skill, never offered outside its owner's sessions; jobs is its `gbrain_jobs`, written only when it declares some; cmp/tok/tok_trunc/mut/prov are additive fields emitted only in composable catalogs. */
export interface SkillMeta { id: string; name: string; summary: string; path?: string; ns?: string; t: 0 | 1; dep?: 1; rep?: string; aud?: 1; jobs?: SkillJob[]; cmp?: SkillMetaCompose[]; tok?: number; tok_trunc?: 1; mut?: 1; prov?: string; hdocs?: string[]; les?: LessonMeta }

export type BaseSectionName =
  | 'avg' | 'lens' | 'termOff' | 'termDf' | 'postOff' | 'postDoc' | 'postTf'
  | 'docPhraseCount' | 'phraseDoc' | 'phraseRef' | 'phraseKind' | 'phraseIdf' | 'phrasePostOff' | 'phrasePostId'
  | 'docRefCount' | 'refAvg' | 'refDoc' | 'refLens' | 'refPostOff' | 'refPostId' | 'refPostTf'
  | 'metaOff' | 'terms' | 'meta';

export type NgramSectionName = 'ngramOff' | 'ngramDoc' | 'ngramTf' | 'ngramNorm';
export type SectionName = BaseSectionName | NgramSectionName;

export interface IndexHeader {
  format: number; endian: 'le'; ranker: { id: string; version: number; variant: Variant; params: Bm25Params }; tokenizer: string;
  n_skills: number; n_terms: number; n_postings: number;
  n_phrases: number; n_phrase_postings: number;
  n_refs: number; n_ref_postings: number;
  n_ngram_postings?: number;
  truncated_skills: number;
  ids_sorted?: false;
  sections: Record<BaseSectionName, [number, number]> & Partial<Record<NgramSectionName, [number, number]>>;
}

const align8 = (n: number) => (n + 7) & ~7;

function refDocsOf(s: SkillRecord): readonly ReferenceDoc[] {
  if (s.refs && s.refs.length > 0) return s.refs;
  if (s.refTriggers?.length || s.refDescription || s.refBody) {
    return [{ triggers: s.refTriggers ?? [], description: s.refDescription ?? '', body: s.refBody ?? '' }];
  }
  return [];
}

interface CollectedIndex {
  lens: Uint32Array;
  docPhraseCount: Uint32Array;
  docRefCount: Uint32Array;
  termDfMap: Map<string, number>;
  coreDocs: Map<string, number[]>;
  coreTfs: Map<string, number[]>;
  refPostIds: Map<string, number[]>;
  refPostTfs: Map<string, number[]>;
  rawPhrases: Array<{ doc: number; refPlus1: number; kind: 0 | 1; terms: string[] }>;
  rawRefs: Array<{ doc: number; descLen: number; bodyLen: number }>;
  truncatedSkills: number;
}

function collectIndexData(records: readonly SkillRecord[]): CollectedIndex {
  const n = records.length;
  const lens = new Uint32Array(n * 3);
  const docPhraseCount = new Uint32Array(n);
  const docRefCount = new Uint32Array(n);
  const termDfMap = new Map<string, number>();
  const coreDocs = new Map<string, number[]>();
  const coreTfs = new Map<string, number[]>();
  const refPostIds = new Map<string, number[]>();
  const refPostTfs = new Map<string, number[]>();
  const rawPhrases: Array<{ doc: number; refPlus1: number; kind: 0 | 1; terms: string[] }> = [];
  const rawRefs: Array<{ doc: number; descLen: number; bodyLen: number }> = [];
  let truncatedSkills = 0;

  records.forEach((s, doc) => {
    const skillTerms = new Set<string>();
    const perCore = new Map<string, [number, number, number]>();
    let truncated = false;

    const admitTerm = (t: string): boolean => {
      if (skillTerms.has(t)) return true;
      if (skillTerms.size >= MAX_TERMS_PER_SKILL) { truncated = true; return false; }
      skillTerms.add(t);
      return true;
    };

    const nameToks = lexTerms(s.name.replace(/[-_:]/g, ' '));
    const descToks = lexTerms([s.description, s.whenToUse].filter(Boolean).join(' '));
    const bodyToks = lexTerms(s.body);
    const nameTokenSet = new Set(nameToks);
    const coreToks: [string[], string[], string[]] = [nameToks, descToks, bodyToks];
    for (let fi = 0; fi < 3; fi++) {
      const toks = coreToks[fi]!;
      lens[doc * 3 + fi] = toks.length;
      for (const t of toks) {
        if (!admitTerm(t)) continue;
        let v = perCore.get(t);
        if (!v) { v = [0, 0, 0]; perCore.set(t, v); }
        if (v[fi]! < 0xffff) v[fi]!++;
      }
    }

    const seenPhraseScope = new Set<string>();
    const uniqueSkillPhrases = new Set<string>();
    const addPhrase = (raw: string, kind: 0 | 1, refPlus1: number) => {
      const toks = lexTerms(raw);
      if (toks.length === 0) return;
      const uniq: string[] = [];
      const localSeen = new Set<string>();
      for (const t of toks) {
        if (localSeen.has(t)) continue;
        localSeen.add(t);
        uniq.push(t);
      }
      let newNeeded = 0;
      for (const t of uniq) if (!skillTerms.has(t)) newNeeded++;
      if (skillTerms.size + newNeeded > MAX_TERMS_PER_SKILL) {
        truncated = true;
        return;
      }
      for (const t of uniq) skillTerms.add(t);
      const normKey = [...uniq].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(' ');
      uniqueSkillPhrases.add(normKey);
      const scopeKey = `${kind}:${refPlus1}:${normKey}`;
      if (seenPhraseScope.has(scopeKey)) return;
      seenPhraseScope.add(scopeKey);
      rawPhrases.push({ doc, refPlus1, kind, terms: uniq });
    };

    for (const tr of s.triggers) addPhrase(tr, 0, 0);
    for (const rt of s.routing) for (const sub of splitRoutingPhrases(rt)) addPhrase(sub, 1, 0);

    const refDocs = refDocsOf(s);
    docRefCount[doc] = refDocs.length;
    const baseRefIdx = rawRefs.length;
    const parsedRefToks: Array<{ refIdx: number; rdToks: string[]; rbToks: string[] }> = [];
    for (let ri = 0; ri < refDocs.length; ri++) {
      const r = refDocs[ri]!;
      const refIdx = baseRefIdx + ri;
      const rdToks = lexTerms(r.description);
      const rbToks = lexTerms(r.body);
      rawRefs.push({ doc, descLen: rdToks.length, bodyLen: rbToks.length });
      parsedRefToks.push({ refIdx, rdToks, rbToks });
      for (const tr of r.triggers) addPhrase(tr, 0, refIdx + 1);
    }
    for (const { refIdx, rdToks, rbToks } of parsedRefToks) {
      const perRef = new Map<string, [number, number]>();
      for (const t of rdToks) {
        if (!admitTerm(t)) continue;
        let v = perRef.get(t);
        if (!v) { v = [0, 0]; perRef.set(t, v); }
        if (v[0] < 0xffff) v[0]++;
      }
      for (const t of rbToks) {
        if (!admitTerm(t)) continue;
        let v = perRef.get(t);
        if (!v) { v = [0, 0]; perRef.set(t, v); }
        if (v[1] < 0xffff) v[1]++;
      }
      for (const [t, tf] of perRef) {
        let ids = refPostIds.get(t);
        if (!ids) { ids = []; refPostIds.set(t, ids); refPostTfs.set(t, []); }
        ids.push(refIdx);
        refPostTfs.get(t)!.push(tf[0], tf[1]);
      }
    }

    docPhraseCount[doc] = uniqueSkillPhrases.size;

    for (const raw of new Set([s.id.normalize('NFKC').toLowerCase(), s.name.normalize('NFKC').toLowerCase()])) {
      if (raw.length < 2 || raw.includes('\n')) continue;
      const rawTerms = lexTerms(raw);
      if (rawTerms.length === 0 || !rawTerms.some(t => nameTokenSet.has(t))) {
        const key = `${EXACT_NAME_PREFIX}${raw}`;
        if (!perCore.has(key)) {
          perCore.set(key, [1, 0, 0]);
          skillTerms.add(key);
        }
      }
    }

    if (truncated) truncatedSkills++;

    for (const t of skillTerms) termDfMap.set(t, (termDfMap.get(t) ?? 0) + 1);
    for (const [t, tf] of perCore) {
      let d = coreDocs.get(t);
      if (!d) { d = []; coreDocs.set(t, d); coreTfs.set(t, []); }
      d.push(doc);
      coreTfs.get(t)!.push(tf[0], tf[1], tf[2]);
    }
  });

  return { lens, docPhraseCount, docRefCount, termDfMap, coreDocs, coreTfs, refPostIds, refPostTfs, rawPhrases, rawRefs, truncatedSkills };
}

/** Encode records (in the given order) into v4 index bytes. */
export function encodeIndex(records: readonly SkillRecord[], variant: Variant): { bytes: Uint8Array; truncatedSkills: number; ngramTruncatedSkills: number } {
  const n = records.length;
  const { lens, docPhraseCount, docRefCount, termDfMap, coreDocs, coreTfs, refPostIds, refPostTfs, rawPhrases, rawRefs, truncatedSkills } = collectIndexData(records);

  const avg = new Float64Array(3);
  for (let fi = 0; fi < 3; fi++) {
    let sum = 0;
    let count = 0;
    for (let d = 0; d < n; d++) {
      const l = lens[d * 3 + fi]!;
      if (l > 0) { sum += l; count++; }
    }
    avg[fi] = Math.max(1e-9, count ? sum / count : 0);
  }

  const nRefs = rawRefs.length;
  const refDoc = new Uint32Array(nRefs);
  const refLens = new Uint32Array(nRefs * 2);
  let rdSum = 0, rdCnt = 0, rbSum = 0, rbCnt = 0;
  for (let c = 0; c < nRefs; c++) {
    const r = rawRefs[c]!;
    refDoc[c] = r.doc;
    refLens[c * 2] = r.descLen;
    refLens[c * 2 + 1] = r.bodyLen;
    if (r.descLen > 0) { rdSum += r.descLen; rdCnt++; }
    if (r.bodyLen > 0) { rbSum += r.bodyLen; rbCnt++; }
  }
  const refAvg = new Float64Array([
    Math.max(1e-9, rdCnt ? rdSum / rdCnt : 1),
    Math.max(1e-9, rbCnt ? rbSum / rbCnt : 1),
  ]);

  const nPhrases = rawPhrases.length;
  const phraseDoc = new Uint32Array(nPhrases);
  const phraseRef = new Uint32Array(nPhrases);
  const phraseKind = new Uint8Array(nPhrases);
  const phraseIdf = new Float64Array(nPhrases);
  const phrasePostMap = new Map<string, number[]>();
  for (let u = 0; u < nPhrases; u++) {
    const rp = rawPhrases[u]!;
    phraseDoc[u] = rp.doc;
    phraseRef[u] = rp.refPlus1;
    phraseKind[u] = rp.kind;
    let idfTotal = 0;
    for (const t of rp.terms) {
      const df = termDfMap.get(t)!;
      idfTotal += Math.log(1 + (n - df + 0.5) / (df + 0.5));
      let arr = phrasePostMap.get(t);
      if (!arr) { arr = []; phrasePostMap.set(t, arr); }
      arr.push(u);
    }
    phraseIdf[u] = idfTotal;
  }

  const terms = [...termDfMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const termStr = terms.join('\n');
  const termOff = new Uint32Array(terms.length + 1);
  const termDf = new Uint32Array(terms.length);
  const postOff = new Uint32Array(terms.length + 1);
  const phrasePostOff = new Uint32Array(terms.length + 1);
  const refPostOff = new Uint32Array(terms.length + 1);

  let pos = 0;
  let nPost = 0;
  let nPhrasePost = 0;
  let nRefPost = 0;
  terms.forEach((t, i) => {
    termOff[i] = pos;
    pos += t.length + 1;
    termDf[i] = termDfMap.get(t)!;
    postOff[i] = nPost;
    nPost += coreDocs.get(t)?.length ?? 0;
    phrasePostOff[i] = nPhrasePost;
    nPhrasePost += phrasePostMap.get(t)?.length ?? 0;
    refPostOff[i] = nRefPost;
    nRefPost += refPostIds.get(t)?.length ?? 0;
  });
  termOff[terms.length] = pos;
  postOff[terms.length] = nPost;
  phrasePostOff[terms.length] = nPhrasePost;
  refPostOff[terms.length] = nRefPost;

  const postDoc = new Uint32Array(nPost);
  const postTf = new Uint16Array(nPost * 3);
  const phrasePostId = new Uint32Array(nPhrasePost);
  const refPostId = new Uint32Array(nRefPost);
  const refPostTf = new Uint16Array(nRefPost * 2);

  let kc = 0;
  let kp = 0;
  let kr = 0;
  for (const t of terms) {
    const cd = coreDocs.get(t);
    if (cd) {
      const ct = coreTfs.get(t)!;
      for (let j = 0; j < cd.length; j++, kc++) {
        postDoc[kc] = cd[j]!;
        postTf[kc * 3] = ct[j * 3]!;
        postTf[kc * 3 + 1] = ct[j * 3 + 1]!;
        postTf[kc * 3 + 2] = ct[j * 3 + 2]!;
      }
    }
    const pp = phrasePostMap.get(t);
    if (pp) {
      for (let j = 0; j < pp.length; j++, kp++) phrasePostId[kp] = pp[j]!;
    }
    const rp = refPostIds.get(t);
    if (rp) {
      const rt = refPostTfs.get(t)!;
      for (let j = 0; j < rp.length; j++, kr++) {
        refPostId[kr] = rp[j]!;
        refPostTf[kr * 2] = rt[j * 2]!;
        refPostTf[kr * 2 + 1] = rt[j * 2 + 1]!;
      }
    }
  }

  const hasComposes = records.some(s => Boolean(s.composes?.length));
  const metaLines = records.map(s => JSON.stringify({
    id: s.id,
    name: s.name,
    summary: summaryOf(s.description),
    ...(s.path ? { path: s.path } : {}),
    ...(s.namespace ? { ns: s.namespace } : {}),
    t: s.triggers.length || s.routing.length ? 1 : 0,
    ...(s.deprecated ? { dep: 1, ...(s.replacedBy ? { rep: s.replacedBy } : {}) } : {}),
    ...(s.audience === 'owner' ? { aud: 1 } : {}),
    ...(s.jobs ? { jobs: s.jobs } : {}),
    ...(s.composes?.length ? { cmp: s.composes.map(c => ({ id: c.skill, req: c.mode === 'required' ? 1 as const : 0 as const, ...(c.sections?.length ? { sec: c.sections } : {}), ...(c.role ? { role: c.role } : {}) })) } : {}),
    ...(hasComposes && s.tok !== undefined ? { tok: s.tok } : {}),
    ...(hasComposes && s.tokTrunc ? { tok_trunc: 1 as const } : {}),
    ...(s.mutating === true ? { mut: 1 as const } : {}),
    ...(s.provider ? { prov: s.provider } : {}),
    ...(s.hardeningDocs?.length ? { hdocs: s.hardeningDocs } : {}),
    ...(s.lesson ? { les: s.lesson } : {}),
  }));
  const enc = new TextEncoder();
  const metaParts = metaLines.map(l => enc.encode(l));
  const metaOff = new Uint32Array(n + 1);
  let mpos = 0;
  metaParts.forEach((p, i) => { metaOff[i] = mpos; mpos += p.length; });
  metaOff[n] = mpos;
  const meta = new Uint8Array(mpos);
  mpos = 0;
  for (const p of metaParts) { meta.set(p, mpos); mpos += p.length; }
  const termBytes = enc.encode(termStr);

  const ngramBucketDocs: number[][] = Array.from({ length: NGRAM_BUCKETS }, () => []);
  const ngramBucketTfs: number[][] = Array.from({ length: NGRAM_BUCKETS }, () => []);
  const ngramNorm = new Float32Array(n);
  const ngramNormSq = new Float64Array(n);
  const ngCounts = new Uint16Array(NGRAM_BUCKETS);
  const ngTouched = new Uint32Array(NGRAM_BUCKETS);
  let ngramTruncatedSkills = 0;
  for (let doc = 0; doc < n; doc++) {
    const { text, truncated } = ngramSkillText(records[doc]!);
    if (truncated) ngramTruncatedSkills++;
    const { count } = buildDocNgramBuckets(text, ngCounts, ngTouched);
    for (let i = 0; i < count; i++) {
      const b = ngTouched[i]!;
      ngramBucketDocs[b]!.push(doc);
      ngramBucketTfs[b]!.push(ngCounts[b]!);
      ngCounts[b] = 0;
    }
  }
  const ngramOff = new Uint32Array(NGRAM_BUCKETS + 1);
  let nNgramPost = 0;
  for (let b = 0; b < NGRAM_BUCKETS; b++) {
    ngramOff[b] = nNgramPost;
    nNgramPost += ngramBucketDocs[b]!.length;
  }
  ngramOff[NGRAM_BUCKETS] = nNgramPost;
  const ngramDoc = new Uint32Array(nNgramPost);
  const ngramTf = new Uint16Array(nNgramPost);
  let kn = 0;
  for (let b = 0; b < NGRAM_BUCKETS; b++) {
    const docs = ngramBucketDocs[b]!;
    const tfs = ngramBucketTfs[b]!;
    const bdf = docs.length;
    if (bdf === 0) continue;
    const idf = ngramBucketIdf(bdf, n);
    const idfSq = idf * idf;
    for (let j = 0; j < bdf; j++, kn++) {
      const d = docs[j]!;
      const tf = tfs[j]!;
      ngramDoc[kn] = d;
      ngramTf[kn] = tf;
      ngramNormSq[d] = ngramNormSq[d]! + tf * idfSq;
    }
  }
  for (let doc = 0; doc < n; doc++) {
    const sq = ngramNormSq[doc]!;
    ngramNorm[doc] = sq > 0 ? Math.fround(Math.sqrt(sq)) : 0;
  }

  const parts: [SectionName, Uint8Array][] = [
    ['avg', new Uint8Array(avg.buffer)],
    ['lens', new Uint8Array(lens.buffer)],
    ['termOff', new Uint8Array(termOff.buffer)],
    ['termDf', new Uint8Array(termDf.buffer)],
    ['postOff', new Uint8Array(postOff.buffer)],
    ['postDoc', new Uint8Array(postDoc.buffer)],
    ['postTf', new Uint8Array(postTf.buffer)],
    ['docPhraseCount', new Uint8Array(docPhraseCount.buffer)],
    ['phraseDoc', new Uint8Array(phraseDoc.buffer)],
    ['phraseRef', new Uint8Array(phraseRef.buffer)],
    ['phraseKind', phraseKind],
    ['phraseIdf', new Uint8Array(phraseIdf.buffer)],
    ['phrasePostOff', new Uint8Array(phrasePostOff.buffer)],
    ['phrasePostId', new Uint8Array(phrasePostId.buffer)],
    ['docRefCount', new Uint8Array(docRefCount.buffer)],
    ['refAvg', new Uint8Array(refAvg.buffer)],
    ['refDoc', new Uint8Array(refDoc.buffer)],
    ['refLens', new Uint8Array(refLens.buffer)],
    ['refPostOff', new Uint8Array(refPostOff.buffer)],
    ['refPostId', new Uint8Array(refPostId.buffer)],
    ['refPostTf', new Uint8Array(refPostTf.buffer)],
    ['metaOff', new Uint8Array(metaOff.buffer)],
    ['terms', termBytes],
    ['meta', meta],
    ['ngramOff', new Uint8Array(ngramOff.buffer)],
    ['ngramDoc', new Uint8Array(ngramDoc.buffer)],
    ['ngramTf', new Uint8Array(ngramTf.buffer)],
    ['ngramNorm', new Uint8Array(ngramNorm.buffer)],
  ];
  const rel: Record<string, [number, number]> = {};
  let off = 0;
  for (const [name, b] of parts) { rel[name] = [off, b.length]; off = align8(off + b.length); }
  const bodyLen = off;

  let idsSorted = true;
  for (let i = 1; i < n; i++) if (records[i - 1]!.id > records[i]!.id) { idsSorted = false; break; }
  let headerJson = '';
  let base = 0;
  for (let i = 0; i < 4; i++) {
    const sections = Object.fromEntries(Object.entries(rel).map(([k2, [o, l]]) => [k2, [base + o, l]])) as IndexHeader['sections'];
    const header: IndexHeader = {
      format: INDEX_FORMAT, endian: 'le',
      ranker: { id: RANKER_ID, version: RANKER_VERSION, variant, params: VARIANT_PARAMS[variant] },
      tokenizer: TOKENIZER_ID,
      n_skills: n, n_terms: terms.length, n_postings: nPost,
      n_phrases: nPhrases, n_phrase_postings: nPhrasePost,
      n_refs: nRefs, n_ref_postings: nRefPost,
      n_ngram_postings: nNgramPost,
      truncated_skills: truncatedSkills,
      ...(idsSorted ? {} : { ids_sorted: false }),
      sections,
    };
    headerJson = JSON.stringify(header);
    const nextBase = align8(PREFIX + enc.encode(headerJson).length);
    if (nextBase === base) break;
    base = nextBase;
  }
  const hb = enc.encode(headerJson);
  const out = new Uint8Array(base + bodyLen);
  out.set(enc.encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(8, hb.length, true);
  out.set(createHash('sha256').update(hb).digest(), 12);
  out.set(hb, PREFIX);
  for (const [name, b] of parts) out.set(b, base + rel[name]![0]);
  return { bytes: out, truncatedSkills, ngramTruncatedSkills };
}

interface IndexErrOpts {
  catalog?: string;
  foundVersion?: number | string;
  fixArgv?: string[];
  hintCmd?: string;
  prefix?: readonly string[];
}

function buildIndexFix(opts: IndexErrOpts, isCorrupt: boolean): { suggestion: string; argv?: string[] } {
  const cli = formatCliPrefix(opts.prefix);
  const catFlag = opts.catalog ? ` --catalog ${shellQuote(opts.catalog)}` : '';
  if (opts.fixArgv) {
    return {
      suggestion: `Rebuild the index with the recorded build command (see ${INDEX_COMPATIBILITY_DOCS}).`,
      argv: opts.fixArgv,
    };
  }
  const cmd = opts.hintCmd || `${cli}skills index build${catFlag}`;
  return {
    suggestion: isCorrupt
      ? `Preserve existing files and rebuild the damaged index with ${cmd}, or ask the owning tool to rebuild it (see ${INDEX_COMPATIBILITY_DOCS}).`
      : `Rebuild the index with ${cmd} (see ${INDEX_COMPATIBILITY_DOCS}).`,
  };
}

export function incompatibleIndexError(why: string, opts: IndexErrOpts = {}): ResolverError {
  const catLabel = opts.catalog ? ` for catalog "${opts.catalog}"` : '';
  const supported = SUPPORTED_READ_RANKER_VERSIONS.join(', ');
  const cli = formatCliPrefix(opts.prefix);
  const catFlag = opts.catalog ? ` --catalog ${shellQuote(opts.catalog)}` : '';
  const rebuildCmd = opts.fixArgv?.length ? opts.fixArgv.map(shellQuote).join(' ') : (opts.hintCmd || `${cli}skills index build${catFlag}`);
  const ctx: ResolverContext = {
    reason: 'unsupported_version',
    supported_versions: SUPPORTED_READ_RANKER_VERSIONS,
    docs: INDEX_COMPATIBILITY_DOCS,
    ...(opts.catalog ? { catalog: opts.catalog } : {}),
    ...(opts.foundVersion !== undefined ? { found_version: opts.foundVersion } : {}),
  };
  return new ResolverError(
    'skill_index_incompatible',
    `The skill index${catLabel} uses an unsupported format or ranker (${why}; supported ranker versions: [${supported}]; rebuild with: ${rebuildCmd}; see ${INDEX_COMPATIBILITY_DOCS}).`,
    buildIndexFix(opts, false),
    ctx,
  );
}

export function corruptIndexError(why: string, opts: IndexErrOpts = {}): ResolverError {
  const catLabel = opts.catalog ? ` for catalog "${opts.catalog}"` : '';
  const ctx: ResolverContext = {
    reason: 'corrupt',
    supported_versions: SUPPORTED_READ_RANKER_VERSIONS,
    docs: INDEX_COMPATIBILITY_DOCS,
    ...(opts.catalog ? { catalog: opts.catalog } : {}),
    ...(opts.foundVersion !== undefined ? { found_version: opts.foundVersion } : {}),
  };
  return new ResolverError(
    'skill_index_incompatible',
    `The skill index${catLabel} is damaged or corrupt (${why}; see ${INDEX_COMPATIBILITY_DOCS}).`,
    buildIndexFix(opts, true),
    ctx,
  );
}

const RANK_SECTIONS: readonly BaseSectionName[] = [
  'avg', 'lens', 'termOff', 'termDf', 'postOff', 'postDoc', 'postTf',
  'docPhraseCount', 'phraseDoc', 'phraseRef', 'phraseKind', 'phraseIdf', 'phrasePostOff', 'phrasePostId',
  'docRefCount', 'refAvg', 'refDoc', 'refLens', 'refPostOff', 'refPostId', 'refPostTf',
  'terms',
];

const NGRAM_SECTIONS: readonly NgramSectionName[] = ['ngramOff', 'ngramDoc', 'ngramTf', 'ngramNorm'];

const ALIGN8_SECTIONS: readonly BaseSectionName[] = ['avg', 'phraseIdf', 'refAvg'];
const ALIGN4_BASE_SECTIONS: readonly BaseSectionName[] = [
  'lens', 'termOff', 'termDf', 'postOff', 'postDoc',
  'docPhraseCount', 'phraseDoc', 'phraseRef', 'phrasePostOff', 'phrasePostId',
  'docRefCount', 'refDoc', 'refLens', 'refPostOff', 'refPostId', 'metaOff',
];
const ALIGN2_BASE_SECTIONS: readonly BaseSectionName[] = ['postTf', 'refPostTf'];

const EMPTY_U32 = new Uint32Array(0);
const EMPTY_U16 = new Uint16Array(0);
const EMPTY_F32 = new Float32Array(0);

function readExactFd(fd: number, offset: number, length: number, errOpts: IndexErrOpts, label: string): Uint8Array {
  const b = new Uint8Array(length);
  let got = 0;
  while (got < length) {
    const r = readSync(fd, b, got, length - got, offset + got);
    if (r === 0) throw corruptIndexError(`short read on ${label} (expected ${length} bytes at offset ${offset}, got ${got})`, errOpts);
    got += r;
  }
  return b;
}

/**
 * Skill index reader supporting dual v3|v4 formats:
 * - Full opens <= inMemMaxBytes (default 16 MiB) load into a single 8-byte aligned Uint8Array
 *   and close the fd immediately; internal _*View() helpers return zero-copy views while public
 *   postings methods always return detached copies.
 * - Full opens > inMemMaxBytes stay on fd + pread.
 * - openMeta() always stays strictly lazy on fd + pread (reading only prefix, header, metaOff,
 *   and requested meta slices).
 */
export class IndexReader {
  readonly header: IndexHeader;
  readonly n: number;
  readonly hasNgrams: boolean;
  readonly avg: Float64Array;
  readonly lens: Uint32Array;
  readonly docPhraseCount: Uint32Array;
  readonly docParentPhraseCount: Uint32Array;
  readonly phraseDoc: Uint32Array;
  readonly phraseRef: Uint32Array;
  readonly phraseKind: Uint8Array;
  readonly phraseIdf: Float64Array;
  readonly docRefCount: Uint32Array;
  readonly refAvg: Float64Array;
  readonly refDoc: Uint32Array;
  readonly refLens: Uint32Array;
  readonly ngramNorm: Float32Array;
  /** Package-internal in-memory n-gram arrays (null on pread or v3); callers MUST NOT mutate. */
  readonly _ngramOff: Uint32Array;
  readonly _ngramDocMem: Uint32Array | null;
  readonly _ngramTfMem: Uint16Array | null;
  readonly _ngramBucketIdf: Float32Array;
  private readonly termOff: Uint32Array;
  private readonly termDf: Uint32Array;
  private readonly postOff: Uint32Array;
  private readonly phrasePostOff: Uint32Array;
  private readonly refPostOff: Uint32Array;
  private readonly ngramOff: Uint32Array;
  private readonly terms: string;
  private readonly metaOff: Uint32Array;
  private fd: number;
  private readonly buf: Uint8Array | null;
  private readonly metaOnly: boolean;
  private readonly errOpts: IndexErrOpts;
  private readonly validatedNgramBuckets: Uint8Array | null;
  private readonly metaCache = new Map<number, SkillMeta>();
  private readonly decoder = new TextDecoder();
  private idMap: Map<string, number> | null = null;
  private idLookups = 0;
  private _readBytes = 0;
  private _digest: { size: number; sha256: string } | null = null;
  /** Warm per-doc cache for legacy `composes_missing` disk probe (cleared when the index reloads). */
  readonly diskComposesCache = new Map<number, boolean>();
  readonly diskMutatingCache = new Map<number, boolean>();
  claudePluginProvidersCache?: Array<{ realRoot: string; provider: string }> | null;
  claudePluginInstallRootsCache?: Array<{ realRoot: string; installId: string }> | null;

  private constructor(
    fd: number,
    buf: Uint8Array | null,
    header: IndexHeader,
    metaOnly: boolean,
    errOpts: IndexErrOpts,
    initialBytesRead: number,
  ) {
    this.fd = fd;
    this.buf = buf;
    this.header = header;
    this.n = header.n_skills;
    this.metaOnly = metaOnly;
    this.hasNgrams = !metaOnly && header.ranker.version === 4;
    this.errOpts = { ...errOpts, foundVersion: header.ranker?.version };
    this._readBytes = initialBytesRead;
    const s = header.sections;
    this.metaOff = this.viewU32(...s.metaOff);
    if (metaOnly) {
      this.avg = new Float64Array(0);
      this.lens = EMPTY_U32;
      this.docPhraseCount = EMPTY_U32;
      this.docParentPhraseCount = EMPTY_U32;
      this.phraseDoc = EMPTY_U32;
      this.phraseRef = EMPTY_U32;
      this.phraseKind = new Uint8Array(0);
      this.phraseIdf = new Float64Array(0);
      this.docRefCount = EMPTY_U32;
      this.refAvg = new Float64Array(0);
      this.refDoc = EMPTY_U32;
      this.refLens = EMPTY_U32;
      this.termOff = EMPTY_U32;
      this.termDf = EMPTY_U32;
      this.postOff = EMPTY_U32;
      this.phrasePostOff = EMPTY_U32;
      this.refPostOff = EMPTY_U32;
      this.ngramOff = EMPTY_U32;
      this._ngramOff = EMPTY_U32;
      this.ngramNorm = EMPTY_F32;
      this._ngramDocMem = null;
      this._ngramTfMem = null;
      this._ngramBucketIdf = EMPTY_F32;
      this.validatedNgramBuckets = null;
      this.terms = '';
    } else {
      this.avg = this.viewF64(...s.avg);
      this.lens = this.viewU32(...s.lens);
      this.termOff = this.viewU32(...s.termOff);
      this.termDf = this.viewU32(...s.termDf);
      this.postOff = this.viewU32(...s.postOff);
      this.docPhraseCount = this.viewU32(...s.docPhraseCount);
      this.phraseDoc = this.viewU32(...s.phraseDoc);
      this.phraseRef = this.viewU32(...s.phraseRef);
      this.phraseKind = this.viewU8(...s.phraseKind);
      this.phraseIdf = this.viewF64(...s.phraseIdf);
      this.phrasePostOff = this.viewU32(...s.phrasePostOff);
      this.docRefCount = this.viewU32(...s.docRefCount);
      this.refAvg = this.viewF64(...s.refAvg);
      this.refDoc = this.viewU32(...s.refDoc);
      this.refLens = this.viewU32(...s.refLens);
      this.refPostOff = this.viewU32(...s.refPostOff);
      this.terms = this.decoder.decode(this.viewU8(...s.terms));
      for (let f = 0; f < this.avg.length; f++) {
        if (!Number.isFinite(this.avg[f]!) || this.avg[f]! <= 0) throw corruptIndexError('damaged avg field-length table (non-positive or non-finite)', this.errOpts);
      }
      for (let f = 0; f < this.refAvg.length; f++) {
        if (!Number.isFinite(this.refAvg[f]!) || this.refAvg[f]! <= 0) throw corruptIndexError('damaged refAvg table (non-positive or non-finite)', this.errOpts);
      }
      for (let c = 0; c < header.n_refs; c++) {
        if (this.refDoc[c]! >= this.n) throw corruptIndexError(`damaged refDoc[${c}]=${this.refDoc[c]} >= n_skills=${this.n}`, this.errOpts);
      }
      const parentPhraseCount = new Uint32Array(this.n);
      for (let u = 0; u < header.n_phrases; u++) {
        const doc = this.phraseDoc[u]!;
        const rp = this.phraseRef[u]!;
        if (doc >= this.n || rp > header.n_refs || this.phraseKind[u]! > 1 || (rp > 0 && this.refDoc[rp - 1]! !== doc)) {
          throw corruptIndexError(`damaged phrase metadata at unit ${u}`, this.errOpts);
        }
        if (rp === 0) parentPhraseCount[doc] = parentPhraseCount[doc]! + 1;
      }
      for (let d = 0; d < this.n; d++) {
        if (parentPhraseCount[d]! > this.docPhraseCount[d]!) parentPhraseCount[d] = this.docPhraseCount[d]!;
      }
      this.docParentPhraseCount = parentPhraseCount;
      if (this.hasNgrams) {
        this.ngramOff = this.viewU32(...s.ngramOff!);
        this.ngramNorm = this.viewF32(...s.ngramNorm!);
        const nNgramPost = header.n_ngram_postings!;
        if (this.ngramOff[0] !== 0 || this.ngramOff[NGRAM_BUCKETS] !== nNgramPost) {
          throw corruptIndexError(`damaged ngramOff endpoints (start=${this.ngramOff[0]}, end=${this.ngramOff[NGRAM_BUCKETS]}, expected 0..${nNgramPost})`, this.errOpts);
        }
        for (let b = 0; b < NGRAM_BUCKETS; b++) {
          if (this.ngramOff[b]! > this.ngramOff[b + 1]!) {
            throw corruptIndexError(`non-monotonic ngramOff at bucket ${b} (${this.ngramOff[b]} > ${this.ngramOff[b + 1]})`, this.errOpts);
          }
        }
        for (let d = 0; d < this.n; d++) {
          const norm = this.ngramNorm[d]!;
          if (!Number.isFinite(norm) || norm < 0) {
            throw corruptIndexError(`damaged ngramNorm[${d}]=${norm} (must be finite >= 0)`, this.errOpts);
          }
        }
        this._ngramOff = this.ngramOff;
        this._ngramDocMem = buf ? this.viewU32(...s.ngramDoc!) : null;
        this._ngramTfMem = buf ? this.viewU16(...s.ngramTf!) : null;
        const bIdf = new Float32Array(NGRAM_BUCKETS);
        for (let b = 0; b < NGRAM_BUCKETS; b++) {
          bIdf[b] = ngramBucketIdf(this.ngramOff[b + 1]! - this.ngramOff[b]!, this.n);
        }
        this._ngramBucketIdf = bIdf;
        this.validatedNgramBuckets = buf ? new Uint8Array(NGRAM_BUCKETS) : null;
      } else {
        this.ngramOff = EMPTY_U32;
        this._ngramOff = EMPTY_U32;
        this.ngramNorm = EMPTY_F32;
        this._ngramDocMem = null;
        this._ngramTfMem = null;
        this._ngramBucketIdf = EMPTY_F32;
        this.validatedNgramBuckets = null;
      }
    }
  }

  /** Package-internal diagnostic: bytes read from disk via readSync. */
  get _diskBytesRead(): number { return this._readBytes; }

  /** Package-internal diagnostic: true when serving from an in-memory buffer rather than fd pread. */
  get _isInMemory(): boolean { return this.buf !== null; }

  /** Byte length of the opened index file (from the in-memory buffer or opened fd, never re-opening by path). */
  get fileSize(): number { return this.buf !== null ? this.buf.byteLength : fstatSync(this.fd).size; }

  static open(
    path: string,
    fixArgv?: string[],
    prefix?: readonly string[],
    inMemMaxBytes = DEFAULT_IN_MEM_MAX_BYTES,
    catalog?: string,
    hintCmd?: string,
  ): IndexReader {
    return IndexReader.openInternal(path, true, fixArgv, prefix, inMemMaxBytes, catalog, hintCmd);
  }

  /** Open for SkillMeta reads only (pins, doctor, moved-skill checks): accepts any INDEX_FORMAT=1 ranker version while keeping lazy fd reads, checksum, and alignment validation. */
  static openMeta(path: string, fixArgv?: string[], prefix?: readonly string[], catalog?: string, hintCmd?: string): IndexReader {
    return IndexReader.openInternal(path, false, fixArgv, prefix, 0, catalog, hintCmd);
  }

  /** Authenticate the index bytes against its receipt without TOCTOU (caches immutable in-memory buffer snapshots only; revalidates live fd-backed readers; honors optional deadline check callback). */
  fileDigest(check?: () => void): { size: number; sha256: string } {
    check?.();
    if (this.buf !== null) {
      if (this._digest === null) {
        this._digest = { size: this.buf.byteLength, sha256: createHash('sha256').update(this.buf).digest('hex') };
      }
      return this._digest;
    }
    const size = fstatSync(this.fd).size;
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    while (pos < size) {
      check?.();
      const n = readSync(this.fd, chunk, 0, Math.min(chunk.length, size - pos), pos);
      if (n <= 0) throw corruptIndexError(`short read during fileDigest (expected ${size} bytes, got ${pos})`, this.errOpts);
      this._readBytes += n;
      hash.update(chunk.subarray(0, n));
      pos += n;
    }
    return { size, sha256: hash.digest('hex') };
  }

  private static openInternal(
    path: string,
    requireSupportedRanker: boolean,
    fixArgv?: string[],
    prefix?: readonly string[],
    inMemMaxBytes = DEFAULT_IN_MEM_MAX_BYTES,
    catalog?: string,
    hintCmd?: string,
  ): IndexReader {
    let fd: number;
    try { fd = openSync(path, 'r'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ResolverError('skill_index_missing', 'The skill index file is missing.', {
          suggestion: `Build it with ${hintCmd || `${formatCliPrefix(prefix)}skills index build`}.`,
          ...(fixArgv ? { argv: fixArgv } : {}),
        }, catalog ? { catalog } : {});
      }
      throw e;
    }
    const baseErr: IndexErrOpts = { catalog, fixArgv, ...(hintCmd ? { hintCmd } : {}), prefix };
    let bytesRead = 0;
    try {
      const size = fstatSync(fd).size;
      if (size < PREFIX) throw corruptIndexError(`file too small (${size} bytes < ${PREFIX} byte prefix; version unknown)`, baseErr);
      const pre = readExactFd(fd, 0, PREFIX, baseErr, 'prefix');
      bytesRead += PREFIX;
      if (new TextDecoder().decode(pre.subarray(0, 8)) !== MAGIC) {
        throw corruptIndexError('invalid magic prefix (not a skill index; version unknown)', baseErr);
      }
      const hl = new DataView(pre.buffer).getUint32(8, true);
      if (hl === 0 || hl > size - PREFIX || hl > 16 * 1024 * 1024) {
        throw corruptIndexError(`invalid header length ${hl} for file size ${size} (version unknown)`, baseErr);
      }
      const hb = readExactFd(fd, PREFIX, hl, baseErr, 'header');
      bytesRead += hl;
      if (!Buffer.from(createHash('sha256').update(hb).digest()).equals(Buffer.from(pre.subarray(12, 44)))) {
        throw corruptIndexError('header sha256 checksum mismatch (version unknown)', baseErr);
      }
      let header: IndexHeader;
      try {
        header = JSON.parse(new TextDecoder().decode(hb)) as IndexHeader;
      } catch {
        throw corruptIndexError('header is not valid JSON (version unknown)', baseErr);
      }
      if (!header || typeof header !== 'object' || Array.isArray(header)) {
        throw corruptIndexError('header JSON is not an object (version unknown)', baseErr);
      }
      const foundVer = typeof header.ranker?.version === 'number' ? header.ranker.version : 'unknown';
      const errWithVer: IndexErrOpts = { ...baseErr, foundVersion: foundVer };
      if (header.format !== INDEX_FORMAT || header.endian !== 'le') {
        throw incompatibleIndexError(`format=${String(header.format)}, endian=${String(header.endian)}`, errWithVer);
      }
      if (requireSupportedRanker) {
        if (header.ranker?.id !== RANKER_ID) {
          throw incompatibleIndexError(`ranker.id="${String(header.ranker?.id)}" (expected "${RANKER_ID}")`, errWithVer);
        }
        if (header.tokenizer !== TOKENIZER_ID) {
          throw incompatibleIndexError(`tokenizer="${String(header.tokenizer)}" (expected "${TOKENIZER_ID}")`, errWithVer);
        }
        if (!(SUPPORTED_READ_RANKER_VERSIONS as readonly number[]).includes(header.ranker.version)) {
          throw incompatibleIndexError(`ranker.version=${String(header.ranker.version)}`, errWithVer);
        }
      }
      const validRange = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && v[0] >= 0 && Number.isSafeInteger(v[1]) && v[1] >= 0;
      const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      const s = header.sections as Record<string, unknown> | undefined;
      const sectionEntries = s && typeof s === 'object' && !Array.isArray(s) ? Object.entries(s) : [];
      if (
        !nonNegInt(header.n_skills)
        || sectionEntries.length === 0
        || !sectionEntries.every(([, v]) => validRange(v))
        || !validRange(s?.metaOff)
        || !validRange(s?.meta)
        || s.metaOff[1] !== (header.n_skills + 1) * 4
      ) {
        throw corruptIndexError(`damaged metadata section bounds (n_skills=${String(header.n_skills)})`, errWithVer);
      }
      if (s.metaOff[0] % 4 !== 0) {
        throw corruptIndexError(`misaligned metaOff offset ${s.metaOff[0]} (must be 4-byte aligned)`, errWithVer);
      }
      const minSectionOff = PREFIX + hl;
      for (const [secName, span] of sectionEntries as Array<[string, [number, number]]>) {
        if (span[0] < minSectionOff || span[0] + span[1] > size) {
          throw corruptIndexError(`section "${secName}" span [${span[0]}, ${span[0] + span[1]}] outside valid body [${minSectionOff}, ${size}]`, errWithVer);
        }
      }
      if (requireSupportedRanker) {
        if (
          !nonNegInt(header.n_terms) || !nonNegInt(header.n_postings)
          || !nonNegInt(header.n_phrases) || !nonNegInt(header.n_phrase_postings)
          || !nonNegInt(header.n_refs) || !nonNegInt(header.n_ref_postings)
          || !RANK_SECTIONS.every(k => validRange(s?.[k]))
        ) {
          throw corruptIndexError('missing or invalid ranker section descriptors', errWithVer);
        }
        const sec = header.sections;
        if (
          sec.avg[1] !== 24 || sec.lens[1] !== header.n_skills * 12
          || sec.termOff[1] !== (header.n_terms + 1) * 4 || sec.termDf[1] !== header.n_terms * 4
          || sec.postOff[1] !== (header.n_terms + 1) * 4 || sec.postDoc[1] !== header.n_postings * 4 || sec.postTf[1] !== header.n_postings * 6
          || sec.docPhraseCount[1] !== header.n_skills * 4
          || sec.phraseDoc[1] !== header.n_phrases * 4 || sec.phraseRef[1] !== header.n_phrases * 4
          || sec.phraseKind[1] !== header.n_phrases || sec.phraseIdf[1] !== header.n_phrases * 8
          || sec.phrasePostOff[1] !== (header.n_terms + 1) * 4 || sec.phrasePostId[1] !== header.n_phrase_postings * 4
          || sec.docRefCount[1] !== header.n_skills * 4 || sec.refAvg[1] !== 16
          || sec.refDoc[1] !== header.n_refs * 4 || sec.refLens[1] !== header.n_refs * 8
          || sec.refPostOff[1] !== (header.n_terms + 1) * 4 || sec.refPostId[1] !== header.n_ref_postings * 4 || sec.refPostTf[1] !== header.n_ref_postings * 4
        ) {
          throw corruptIndexError('index section byte lengths do not match header counts', errWithVer);
        }
        for (const k of ALIGN8_SECTIONS) {
          if (sec[k][0] % 8 !== 0) throw corruptIndexError(`misaligned 8-byte section "${k}" at offset ${sec[k][0]}`, errWithVer);
        }
        for (const k of ALIGN4_BASE_SECTIONS) {
          if (sec[k][0] % 4 !== 0) throw corruptIndexError(`misaligned 4-byte section "${k}" at offset ${sec[k][0]}`, errWithVer);
        }
        for (const k of ALIGN2_BASE_SECTIONS) {
          if (sec[k][0] % 2 !== 0) throw corruptIndexError(`misaligned 2-byte section "${k}" at offset ${sec[k][0]}`, errWithVer);
        }
        if (header.ranker.version === 4) {
          if (!nonNegInt(header.n_ngram_postings) || !NGRAM_SECTIONS.every(k => validRange(s?.[k]))) {
            throw corruptIndexError('missing required v4 n-gram section descriptors', errWithVer);
          }
          const nOff = sec.ngramOff!;
          const nDoc = sec.ngramDoc!;
          const nTf = sec.ngramTf!;
          const nNorm = sec.ngramNorm!;
          if (
            nOff[1] !== (NGRAM_BUCKETS + 1) * 4
            || nDoc[1] !== header.n_ngram_postings * 4
            || nTf[1] !== header.n_ngram_postings * 2
            || nNorm[1] !== header.n_skills * 4
          ) {
            throw corruptIndexError(`v4 n-gram section lengths mismatch (n_ngram_postings=${header.n_ngram_postings}, n_skills=${header.n_skills})`, errWithVer);
          }
          if (nOff[0] % 4 !== 0 || nDoc[0] % 4 !== 0 || nNorm[0] % 4 !== 0 || nTf[0] % 2 !== 0) {
            throw corruptIndexError(`misaligned v4 n-gram section offsets (off=${nOff[0]}, doc=${nDoc[0]}, tf=${nTf[0]}, norm=${nNorm[0]})`, errWithVer);
          }
        }
      }
      const end = Math.max(...(sectionEntries as Array<[string, [number, number]]>).map(([, [o, l]]) => o + l));
      if (!Number.isFinite(end) || end > size || size - end > 8) {
        throw corruptIndexError(`truncated or oversized file (sections end at ${end}, file size ${size})`, errWithVer);
      }

      if (requireSupportedRanker && size <= inMemMaxBytes) {
        const buf = new Uint8Array(size);
        let got = 0;
        while (got < size) {
          const r = readSync(fd, buf, got, size - got, got);
          if (r === 0) throw corruptIndexError(`short read while loading index into memory (expected ${size} bytes, got ${got})`, errWithVer);
          got += r;
        }
        bytesRead += got;
        const openFd = fd;
        fd = -1;
        closeSync(openFd);
        return new IndexReader(-1, buf, header, false, errWithVer, bytesRead);
      }

      return new IndexReader(fd, null, header, !requireSupportedRanker, errWithVer, bytesRead);
    } catch (e) {
      if (fd >= 0) { try { closeSync(fd); } catch { /* closed */ } }
      throw e;
    }
  }

  close(): void {
    if (this.fd >= 0) {
      const fd = this.fd;
      this.fd = -1;
      try { closeSync(fd); } catch { /* closed */ }
    }
  }

  private read(offset: number, length: number): Uint8Array {
    if (this.buf !== null) {
      if (offset < 0 || length < 0 || offset + length > this.buf.byteLength) {
        throw corruptIndexError(`section read [${offset}, ${offset + length}] out of bounds for buffer size ${this.buf.byteLength}`, this.errOpts);
      }
      return this.buf.subarray(offset, offset + length);
    }
    const b = new Uint8Array(length);
    let got = 0;
    while (got < length) {
      const r = readSync(this.fd, b, got, length - got, offset + got);
      if (r === 0) throw corruptIndexError(`short read at offset ${offset} (expected ${length} bytes, got ${got})`, this.errOpts);
      this._readBytes += r;
      got += r;
    }
    return b;
  }

  private viewU8(offset: number, length: number): Uint8Array {
    return this.read(offset, length);
  }

  private viewU16(offset: number, length: number): Uint16Array {
    if (this.buf !== null) return new Uint16Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 1);
    return new Uint16Array(this.read(offset, length).buffer);
  }

  private viewU32(offset: number, length: number): Uint32Array {
    if (this.buf !== null) return new Uint32Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 2);
    return new Uint32Array(this.read(offset, length).buffer);
  }

  private viewF32(offset: number, length: number): Float32Array {
    if (this.buf !== null) return new Float32Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 2);
    return new Float32Array(this.read(offset, length).buffer);
  }

  private viewF64(offset: number, length: number): Float64Array {
    if (this.buf !== null) return new Float64Array(this.buf.buffer, this.buf.byteOffset + offset, length >>> 3);
    return new Float64Array(this.read(offset, length).buffer);
  }

  /** Whether this reader was opened via openMeta (no term/posting sections). */
  get isMetaOnly(): boolean { return this.metaOnly; }

  /**
   * Term string at dictionary index ti for cross-shard global IDF aggregation.
   * Preserves native single-catalog limits (MAX_SKILLS = 10,000; 64 MiB JSON/vector caps)
   * while enabling exact monolithic-equivalent scoring across sharded catalogs (e.g. 10 x 10k = 100k).
   */
  termAt(ti: number): string {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    return this.terms.slice(this.termOff[ti]!, this.termOff[ti + 1]! - 1);
  }

  /** Index of a term in the sorted dictionary, or -1. */
  termIndex(term: string): number {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    let lo = 0;
    let hi = this.header.n_terms - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const t = this.terms.slice(this.termOff[mid]!, this.termOff[mid + 1]! - 1);
      if (t === term) return mid;
      if (t < term) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  df(ti: number): number {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    const d = this.termDf[ti]!;
    if (d < 1 || d > this.n) throw corruptIndexError(`damaged termDf=${d} (expected 1..${this.n}) at term index ${ti}`, this.errOpts);
    return d;
  }

  /** Package-internal zero-copy read-only view of core-field postings; callers MUST NOT mutate returned arrays. */
  _postingsView(ti: number): { docs: Uint32Array; tfs: Uint16Array } {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    const a = this.postOff[ti]!;
    const b = this.postOff[ti + 1]!;
    if (a > b || b > this.header.n_postings) throw corruptIndexError(`damaged core posting offset [${a}, ${b}] > ${this.header.n_postings}`, this.errOpts);
    const c = b - a;
    if (c === 0) return { docs: EMPTY_U32, tfs: EMPTY_U16 };
    const s = this.header.sections;
    const docs = this.viewU32(s.postDoc[0] + a * 4, c * 4);
    for (let i = 0; i < docs.length; i++) if (docs[i]! >= this.n) throw corruptIndexError(`damaged core posting doc id ${docs[i]} >= n_skills=${this.n}`, this.errOpts);
    return {
      docs,
      tfs: this.viewU16(s.postTf[0] + a * 6, c * 6),
    };
  }

  /** Core-field postings (stride 3: name, description, body) and exact-name selector postings. Always returns detached arrays. */
  postings(ti: number): { docs: Uint32Array; tfs: Uint16Array } {
    const view = this._postingsView(ti);
    if (view.docs.length === 0) return { docs: new Uint32Array(0), tfs: new Uint16Array(0) };
    return this.buf !== null ? { docs: view.docs.slice(), tfs: view.tfs.slice() } : view;
  }

  /** Package-internal zero-copy read-only view of phrase unit postings; callers MUST NOT mutate returned arrays. */
  _phrasePostingsView(ti: number): Uint32Array {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    const a = this.phrasePostOff[ti]!;
    const b = this.phrasePostOff[ti + 1]!;
    if (a > b || b > this.header.n_phrase_postings) throw corruptIndexError(`damaged phrase posting offset [${a}, ${b}] > ${this.header.n_phrase_postings}`, this.errOpts);
    const c = b - a;
    if (c === 0) return EMPTY_U32;
    const ids = this.viewU32(this.header.sections.phrasePostId[0] + a * 4, c * 4);
    for (let i = 0; i < ids.length; i++) if (ids[i]! >= this.header.n_phrases) throw corruptIndexError(`damaged phrase posting id ${ids[i]} >= n_phrases=${this.header.n_phrases}`, this.errOpts);
    return ids;
  }

  /** Phrase unit postings for term ti. Always returns a detached array. */
  phrasePostings(ti: number): Uint32Array {
    const view = this._phrasePostingsView(ti);
    if (view.length === 0) return new Uint32Array(0);
    return this.buf !== null ? view.slice() : view;
  }

  /** Package-internal zero-copy read-only view of child reference doc postings; callers MUST NOT mutate returned arrays. */
  _refPostingsView(ti: number): { refs: Uint32Array; tfs: Uint16Array } {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    const a = this.refPostOff[ti]!;
    const b = this.refPostOff[ti + 1]!;
    if (a > b || b > this.header.n_ref_postings) throw corruptIndexError(`damaged ref posting offset [${a}, ${b}] > ${this.header.n_ref_postings}`, this.errOpts);
    const c = b - a;
    if (c === 0) return { refs: EMPTY_U32, tfs: EMPTY_U16 };
    const s = this.header.sections;
    const refs = this.viewU32(s.refPostId[0] + a * 4, c * 4);
    for (let i = 0; i < refs.length; i++) if (refs[i]! >= this.header.n_refs) throw corruptIndexError(`damaged ref posting id ${refs[i]} >= n_refs=${this.header.n_refs}`, this.errOpts);
    return {
      refs,
      tfs: this.viewU16(s.refPostTf[0] + a * 4, c * 4),
    };
  }

  /** Child reference doc postings (stride 2: description, body) for term ti. Always returns detached arrays. */
  refPostings(ti: number): { refs: Uint32Array; tfs: Uint16Array } {
    const view = this._refPostingsView(ti);
    if (view.refs.length === 0) return { refs: new Uint32Array(0), tfs: new Uint16Array(0) };
    return this.buf !== null ? { refs: view.refs.slice(), tfs: view.tfs.slice() } : view;
  }

  /** Package-internal lazy validator for an in-memory n-gram bucket range [a, b). */
  _validateNgramBucketMem(bucket: number, a: number, b: number): void {
    if (!this.validatedNgramBuckets || this.validatedNgramBuckets[bucket] !== 0) return;
    const docs = this._ngramDocMem!;
    const tfs = this._ngramTfMem!;
    for (let k = a; k < b; k++) {
      const d = docs[k]!;
      const tf = tfs[k]!;
      if (d >= this.n) throw corruptIndexError(`damaged n-gram posting doc id ${d} >= n_skills=${this.n} in bucket ${bucket}`, this.errOpts);
      if (k > a && d <= docs[k - 1]!) throw corruptIndexError(`duplicate or unsorted n-gram posting doc id ${d} in bucket ${bucket}`, this.errOpts);
      if (tf === 0) throw corruptIndexError(`zero n-gram posting tf at doc ${d} in bucket ${bucket}`, this.errOpts);
      const norm = this.ngramNorm[d]!;
      if (!Number.isFinite(norm) || norm <= 0) throw corruptIndexError(`posted n-gram doc ${d} has non-positive or non-finite ngramNorm=${norm}`, this.errOpts);
    }
    this.validatedNgramBuckets[bucket] = 1;
  }

  /** Package-internal zero-copy read-only view of v4 n-gram postings for one bucket; callers MUST NOT mutate returned arrays. */
  _ngramPostingsView(bucket: number): { docs: Uint32Array; tfs: Uint16Array } {
    if (this.metaOnly) throw corruptIndexError('metadata-only index reader', this.errOpts);
    if (!this.hasNgrams) return { docs: EMPTY_U32, tfs: EMPTY_U16 };
    if (!Number.isInteger(bucket) || bucket < 0 || bucket >= NGRAM_BUCKETS) {
      throw corruptIndexError(`invalid n-gram bucket ${bucket} (expected 0..${NGRAM_BUCKETS - 1})`, this.errOpts);
    }
    const a = this.ngramOff[bucket]!;
    const b = this.ngramOff[bucket + 1]!;
    const maxP = this.header.n_ngram_postings!;
    if (a > b || b > maxP) throw corruptIndexError(`damaged n-gram posting offset [${a}, ${b}] > ${maxP}`, this.errOpts);
    const c = b - a;
    if (c === 0) return { docs: EMPTY_U32, tfs: EMPTY_U16 };
    if (this._ngramDocMem !== null && this._ngramTfMem !== null) {
      this._validateNgramBucketMem(bucket, a, b);
      return { docs: this._ngramDocMem.subarray(a, b), tfs: this._ngramTfMem.subarray(a, b) };
    }
    const s = this.header.sections;
    const docs = this.viewU32(s.ngramDoc![0] + a * 4, c * 4);
    const tfs = this.viewU16(s.ngramTf![0] + a * 2, c * 2);
    for (let i = 0; i < c; i++) {
      const d = docs[i]!;
      const tf = tfs[i]!;
      if (d >= this.n) throw corruptIndexError(`damaged n-gram posting doc id ${d} >= n_skills=${this.n} in bucket ${bucket}`, this.errOpts);
      if (i > 0 && d <= docs[i - 1]!) throw corruptIndexError(`duplicate or unsorted n-gram posting doc id ${d} in bucket ${bucket}`, this.errOpts);
      if (tf === 0) throw corruptIndexError(`zero n-gram posting tf at doc ${d} in bucket ${bucket}`, this.errOpts);
      const norm = this.ngramNorm[d]!;
      if (!Number.isFinite(norm) || norm <= 0) throw corruptIndexError(`posted n-gram doc ${d} has non-positive or non-finite ngramNorm=${norm}`, this.errOpts);
    }
    return { docs, tfs };
  }

  /** Number of skills containing n-gram bucket b (0 on v3 indexes or empty buckets). */
  ngramDf(bucket: number): number {
    if (!this.hasNgrams || bucket < 0 || bucket >= NGRAM_BUCKETS) return 0;
    const a = this.ngramOff[bucket]!;
    const b = this.ngramOff[bucket + 1]!;
    const maxP = this.header.n_ngram_postings!;
    if (a > b || b > maxP) throw corruptIndexError(`damaged n-gram posting offset [${a}, ${b}] > ${maxP}`, this.errOpts);
    const bdf = b - a;
    if (bdf > this.n) throw corruptIndexError(`damaged n-gram bucket df ${bdf} > n_skills=${this.n} in bucket ${bucket}`, this.errOpts);
    return bdf;
  }

  /** v4 n-gram postings for one bucket (empty on v3 indexes). Always returns detached arrays. */
  ngramPostings(bucket: number): { docs: Uint32Array; tfs: Uint16Array } {
    const view = this._ngramPostingsView(bucket);
    if (view.docs.length === 0) return { docs: new Uint32Array(0), tfs: new Uint16Array(0) };
    return this.buf !== null ? { docs: view.docs.slice(), tfs: view.tfs.slice() } : view;
  }

  meta(doc: number): SkillMeta {
    let m = this.metaCache.get(doc);
    if (!m) {
      const a = this.metaOff[doc]!;
      const b = this.metaOff[doc + 1]!;
      if (a > b || b > this.header.sections.meta[1]) {
        throw corruptIndexError(`damaged metadata offsets [${a}, ${b}] for doc ${doc}`, this.errOpts);
      }
      try {
        m = JSON.parse(this.decoder.decode(this.read(this.header.sections.meta[0] + a, b - a))) as SkillMeta;
      } catch {
        throw corruptIndexError(`malformed metadata JSON for doc ${doc}`, this.errOpts);
      }
      this.metaCache.set(doc, m);
    }
    return m;
  }

  /** Document index of a skill by id, or -1 when absent. Binary-searches id-sorted indexes and switches to a single bulk meta read on heavy scans or unsorted indexes. */
  docOfId(id: string, check?: () => void): number {
    if (this.n === 0) return -1;
    if (this.idMap) return this.idMap.get(id) ?? -1;
    if (this.header.ids_sorted === false || ++this.idLookups > 64) return this.loadIdMap(check).get(id) ?? -1;
    let lo = 0;
    let hi = this.n - 1;
    let loId: string | null = null;
    let hiId: string | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const midId = this.meta(mid).id;
      if ((loId !== null && midId < loId) || (hiId !== null && midId > hiId)) return this.loadIdMap(check).get(id) ?? -1;
      if (midId === id) return mid;
      if (midId < id) { lo = mid + 1; loId = midId; } else { hi = mid - 1; hiId = midId; }
    }
    return -1;
  }

  /** True when this index contains a skill with the given id. */
  hasId(id: string, check?: () => void): boolean {
    return this.docOfId(id, check) >= 0;
  }

  /** Full id -> doc map (lazily populated in one bulk meta read when needed). */
  allIds(check?: () => void): ReadonlyMap<string, number> {
    return this.idMap ?? this.loadIdMap(check);
  }

  private loadIdMap(check?: () => void): Map<string, number> {
    const ids = new Map<string, number>();
    const [off, len] = this.header.sections.meta;
    const raw = this.read(off, len);
    for (let d = 0; d < this.n; d++) {
      if ((d & 255) === 0) check?.();
      let m = this.metaCache.get(d);
      if (!m) {
        const a = this.metaOff[d]!;
        const b = this.metaOff[d + 1]!;
        if (a > b || b > len) throw corruptIndexError(`damaged metadata offsets [${a}, ${b}] for doc ${d}`, this.errOpts);
        try {
          m = JSON.parse(this.decoder.decode(raw.subarray(a, b))) as SkillMeta;
        } catch {
          throw corruptIndexError(`malformed metadata JSON for doc ${d}`, this.errOpts);
        }
        this.metaCache.set(d, m);
      }
      if (!ids.has(m.id)) ids.set(m.id, d);
    }
    this.idMap = ids;
    return ids;
  }
}
