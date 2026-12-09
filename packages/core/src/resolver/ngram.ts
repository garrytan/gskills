/**
 * Clean-room FNV-1a 4096-bucket stopword-filtered 3/4-character n-gram engine
 * for morphological and compound-spacing recall across skill metadata.
 *
 * Leaf module: imports only STOPWORDS, WORD_SPLIT, and HAS_CJK from tokenize.ts.
 */
import type { SkillRecord } from './sources.js';
import { HAS_CJK, STOPWORDS, WORD_SPLIT } from './tokenize.js';

export const NGRAM_BUCKETS = 4096;
export const NGRAM_BUCKET_MASK = NGRAM_BUCKETS - 1;
export const NGRAM_BETA = 2.0;
export const NGRAM_FLOOR = 0.15;
export const MAX_NGRAM_TEXT_CHARS = 32_768;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const UNDERSCORE_CP = 0x5f;

/** Slice a string to at most maxCodePoints Unicode code points without bisecting a UTF-16 surrogate pair. */
export function sliceCodePoints(text: string, maxCodePoints: number): { text: string; truncated: boolean } {
  if (maxCodePoints <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= maxCodePoints) return { text, truncated: false };
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxCodePoints) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    count++;
  }
  return i < text.length ? { text: text.slice(0, i), truncated: true } : { text, truncated: false };
}

/** Build the n-gram indexed text from parent skill metadata only (never body or child reference bodies) in strict priority order. */
export function ngramSkillText(
  s: Pick<SkillRecord, 'name' | 'triggers' | 'routing' | 'description' | 'whenToUse'>,
): { text: string; truncated: boolean } {
  const parts: string[] = [];
  if (s.name) parts.push(s.name);
  for (const tr of s.triggers) if (tr) parts.push(tr);
  for (const rt of s.routing) if (rt) parts.push(rt);
  if (s.description) parts.push(s.description);
  if (s.whenToUse) parts.push(s.whenToUse);
  return sliceCodePoints(parts.join(' '), MAX_NGRAM_TEXT_CHARS);
}

/** Exact 32-bit FNV-1a over the UTF-8 bytes of a code-point slice (matching TextEncoder byte-for-byte). */
export function fnv1aUtf8CodePoints(cps: readonly number[], start: number, len: number): number {
  let h = FNV_OFFSET;
  for (let i = start, end = start + len; i < end; i++) {
    let cp = cps[i]!;
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp <= 0x7f) {
      h = Math.imul(h ^ cp, FNV_PRIME) >>> 0;
    } else if (cp <= 0x7ff) {
      h = Math.imul(h ^ (0xc0 | (cp >> 6)), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (0x80 | (cp & 0x3f)), FNV_PRIME) >>> 0;
    } else if (cp <= 0xffff) {
      h = Math.imul(h ^ (0xe0 | (cp >> 12)), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (0x80 | ((cp >> 6) & 0x3f)), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (0x80 | (cp & 0x3f)), FNV_PRIME) >>> 0;
    } else {
      h = Math.imul(h ^ (0xf0 | (cp >> 18)), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (0x80 | ((cp >> 12) & 0x3f)), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (0x80 | ((cp >> 6) & 0x3f)), FNV_PRIME) >>> 0;
      h = Math.imul(h ^ (0x80 | (cp & 0x3f)), FNV_PRIME) >>> 0;
    }
  }
  return h;
}

function toCodePoints(word: string): number[] {
  const cps: number[] = [];
  for (let i = 0; i < word.length;) {
    const cp = word.codePointAt(i)!;
    cps.push(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return cps;
}

/**
 * Emit all 3/4-code-point hashed n-gram buckets for text:
 *  1. Surrogate-safe 32,768 code-point cap, NFKC normalize + lowercase, split on WORD_SPLIT.
 *  2. Drop empty tokens, STOPWORDS, and 1-code-point non-CJK tokens.
 *  3. Per kept word: pad with single '_' boundaries and emit all 3- and 4-code-point windows.
 *  4. Per adjacent pair of kept words: join tail(w_i, 3) + head(w_{i+1}, 3) and emit 3- and 4-code-point windows spanning the join boundary.
 */
export function emitNgramBuckets(text: string, onBucket: (bucket: number) => void): void {
  if (!text) return;
  const capped = sliceCodePoints(text, MAX_NGRAM_TEXT_CHARS).text;
  const normalized = capped.normalize('NFKC').toLowerCase();
  const kept: number[][] = [];
  for (const w of normalized.split(WORD_SPLIT)) {
    if (!w || STOPWORDS.has(w)) continue;
    const cps = toCodePoints(w);
    if (cps.length < 2 && !HAS_CJK.test(w)) continue;
    kept.push(cps);
  }
  if (kept.length === 0) return;

  const padded: number[] = [];
  for (let wi = 0; wi < kept.length; wi++) {
    const cps = kept[wi]!;
    padded.length = cps.length + 2;
    padded[0] = UNDERSCORE_CP;
    for (let i = 0; i < cps.length; i++) padded[i + 1] = cps[i]!;
    padded[cps.length + 1] = UNDERSCORE_CP;
    const plen = padded.length;
    for (let i = 0; i + 3 <= plen; i++) {
      onBucket(fnv1aUtf8CodePoints(padded, i, 3) & NGRAM_BUCKET_MASK);
    }
    for (let i = 0; i + 4 <= plen; i++) {
      onBucket(fnv1aUtf8CodePoints(padded, i, 4) & NGRAM_BUCKET_MASK);
    }
  }

  const joinBuf: number[] = [];
  for (let wi = 0; wi + 1 < kept.length; wi++) {
    const prev = kept[wi]!;
    const next = kept[wi + 1]!;
    const tLen = Math.min(3, prev.length);
    const hLen = Math.min(3, next.length);
    const jLen = tLen + hLen;
    joinBuf.length = jLen;
    const prevStart = prev.length - tLen;
    for (let i = 0; i < tLen; i++) joinBuf[i] = prev[prevStart + i]!;
    for (let i = 0; i < hLen; i++) joinBuf[tLen + i] = next[i]!;
    for (let winLen = 3; winLen <= 4; winLen++) {
      const minStart = Math.max(0, tLen - winLen + 1);
      const maxStart = Math.min(tLen - 1, jLen - winLen);
      for (let i = minStart; i <= maxStart; i++) {
        onBucket(fnv1aUtf8CodePoints(joinBuf, i, winLen) & NGRAM_BUCKET_MASK);
      }
    }
  }
}

/** BM25-style bucket IDF over a catalog of N skills (unseen bucket bdf=0 gets max bucket IDF). */
export function ngramBucketIdf(bdf: number, totalDocs: number): number {
  if (totalDocs <= 0) return 0;
  return Math.log(1 + (totalDocs - bdf + 0.5) / (bdf + 0.5));
}

/** Build-time vector accumulation helper (saturated Uint16 per-bucket raw tf). */
export function buildDocNgramBuckets(
  text: string,
  counts: Uint16Array,
  touched: Uint32Array,
): { count: number; norm: number } {
  let count = 0;
  emitNgramBuckets(text, (b) => {
    const prev = counts[b]!;
    if (prev === 0) {
      counts[b] = 1;
      touched[count++] = b;
    } else if (prev < 0xffff) {
      counts[b] = prev + 1;
    }
  });
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const v = counts[touched[i]!]!;
    sumSq += v * v;
  }
  return { count, norm: count > 0 ? Math.fround(Math.sqrt(sumSq)) : 0 };
}
