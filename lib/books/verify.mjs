#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NORMALIZER_VERSION,
  neutralizeExtractedMarkdownBody,
} from "../core/converters.js";
import {
  EXIT_CODES,
  SkillError,
  emitJson,
  runCli,
  writeJsonAtomic,
} from "../skill-cli.mjs";
import { BookPipelineError } from "./paths.mjs";
import { atomSlug } from "./slug.mjs";

export const ATOM_TYPES = Object.freeze([
  "insight",
  "anecdote",
  "quote",
  "framework",
  "statistic",
  "story_angle",
  "strategy_angle",
  "strategy",
  "endorsement",
  "critique",
  "collection",
]);

export const ATOM_TYPE_SET = new Set(ATOM_TYPES);

export const TECHNICAL_KINDS = Object.freeze([
  "principle",
  "heuristic",
  "framework",
  "failure_mode",
  "case_study",
  "quote",
]);

export const TECHNICAL_KIND_SET = new Set(TECHNICAL_KINDS);

const KEBAB_CONCEPT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const PROMPT_INJECTION_PATTERNS = [
  /\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions\b/i,
  /\bdisregard\s+(?:all\s+)?(?:previous|prior)\s+(?:rules|instructions|prompts)\b/i,
  /\boverride\s+(?:the\s+)?system\s+prompt\b/i,
  /\b(?:execute|run)\s+(?:this\s+)?(?:shell|bash|command)\s*:/i,
  /\bcall\s+(?:tool|function)\s+(?:put_page|bash|exec|mine)\b/i,
  /\bexfiltrate\s+(?:secrets?|tokens?|keys?|env)\b/i,
  /<\/?(?:system|assistant|tool_call|function_call)\b/i,
];

export function detectPromptInjection(text) {
  const s = String(text ?? "");
  const hits = [];
  for (const re of PROMPT_INJECTION_PATTERNS) {
    const m = s.match(re);
    if (m) hits.push(m[0]);
  }
  return hits;
}

export function parseBoundedFrontmatter(markdown, { maxBytes = 65_536, maxLines = 250 } = {}) {
  const raw = String(markdown ?? "").replace(/\r\n/g, "\n");
  if (!raw.startsWith("---\n")) {
    return { ok: false, error: "Missing opening YAML frontmatter delimiter", frontmatter: null, body: raw };
  }
  const closeIdx = raw.indexOf("\n---", 4);
  if (closeIdx === -1) {
    return { ok: false, error: "Missing closing YAML frontmatter delimiter", frontmatter: null, body: raw };
  }
  const fmText = raw.slice(4, closeIdx);
  if (Buffer.byteLength(fmText, "utf8") > maxBytes) {
    return { ok: false, error: "Frontmatter exceeds maxBytes", frontmatter: null, body: raw };
  }
  const lines = fmText.split("\n");
  if (lines.length > maxLines) {
    return { ok: false, error: "Frontmatter exceeds maxLines", frontmatter: null, body: raw };
  }

  const obj = Object.create(null);
  let currentListKey = null;

  const parseScalar = (v) => {
    const t = v.trim();
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null" || t === "~") return null;
    if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      try {
        if (t.startsWith('"')) return JSON.parse(t);
      } catch {}
      return t.slice(1, -1);
    }
    if (t.startsWith("[") && t.endsWith("]")) {
      try {
        return JSON.parse(t);
      } catch {
        const inner = t.slice(1, -1).trim();
        if (!inner) return [];
        return inner.split(",").map((x) => parseScalar(x));
      }
    }
    return t;
  };

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listMatch = line.match(/^\s+-\s+(.*)$/);
    if (listMatch && currentListKey) {
      if (!Array.isArray(obj[currentListKey])) obj[currentListKey] = [];
      obj[currentListKey].push(parseScalar(listMatch[1]));
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    const rest = kvMatch[2].trim();
    if (rest === "") {
      obj[key] = [];
      currentListKey = key;
    } else {
      obj[key] = parseScalar(rest);
      currentListKey = null;
    }
  }

  const afterClose = raw.slice(closeIdx + 4);
  const body = afterClose.startsWith("\n") ? afterClose.slice(1) : afterClose;
  return { ok: true, frontmatter: { ...obj }, body };
}

export function validateDigestDocument(markdown) {
  const parsed = parseBoundedFrontmatter(markdown);
  const errors = [];
  if (!parsed.ok || !parsed.frontmatter) {
    return { valid: false, errors: [parsed.error || "invalid frontmatter"], frontmatter: null };
  }
  const fm = parsed.frontmatter;
  if (fm.type !== "media") errors.push("Digest frontmatter must have type: media");
  if (fm.subtype !== "book-digest") errors.push("Digest frontmatter must have subtype: book-digest");
  if (fm.dream_generated !== true) errors.push("Digest frontmatter must set dream_generated: true");
  if (fm.extract_atoms !== false) errors.push("Digest frontmatter must set extract_atoms: false");
  if (!fm.title || typeof fm.title !== "string") errors.push("Digest frontmatter requires string title");
  return { valid: errors.length === 0, errors, frontmatter: fm };
}

export function validateLibraryDocument(markdown) {
  const parsed = parseBoundedFrontmatter(markdown);
  const errors = [];
  if (!parsed.ok || !parsed.frontmatter) {
    return { valid: false, errors: [parsed.error || "invalid frontmatter"], frontmatter: null };
  }
  const fm = parsed.frontmatter;
  if (fm.type !== "note") errors.push("Library frontmatter must have type: note");
  if (fm.subtype !== "book-library") errors.push("Library frontmatter must have subtype: book-library");
  if (fm.dream_generated !== true) errors.push("Library frontmatter must set dream_generated: true");
  if (fm.extract_atoms !== false) errors.push("Library frontmatter must set extract_atoms: false");
  return { valid: errors.length === 0, errors, frontmatter: fm };
}

function countWords(s) {
  return String(s ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function nonWsLength(s) {
  return String(s ?? "").replace(/\s+/g, "").length;
}

function findAllOccurrences(haystack, needle) {
  const hits = [];
  if (!needle) return hits;
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    hits.push([idx, idx + needle.length]);
    pos = idx + 1;
  }
  return hits;
}

function findNormalizedWhitespaceOccurrences(chunkText, quote) {
  const normChars = [];
  const origIdx = [];
  let inWs = false;
  for (let i = 0; i < chunkText.length; i++) {
    const ch = chunkText[i];
    if (/\s/.test(ch)) {
      if (!inWs && normChars.length > 0) {
        normChars.push(" ");
        origIdx.push(i);
        inWs = true;
      }
    } else {
      normChars.push(ch);
      origIdx.push(i);
      inWs = false;
    }
  }
  const normChunk = normChars.join("");
  const normQuote = String(quote).trim().replace(/\s+/g, " ");
  if (!normQuote) return [];
  const normHits = findAllOccurrences(normChunk, normQuote);
  return normHits.map(([ns, ne]) => {
    const start = origIdx[ns];
    const lastNormIdx = ne - 1;
    const end = origIdx[lastNormIdx] + 1;
    return [start, end];
  });
}

export function verifyQuoteInChunk(quote, chunkText, { chunkStartOffset = 0 } = {}) {
  const rawQuote = String(quote ?? "").trim();
  const words = countWords(rawQuote);
  const chars = nonWsLength(rawQuote);
  if (words < 8 && chars < 40) {
    return {
      verified: false,
      reason: "quote_too_short",
      detail: { words, chars, min_words: 8, min_chars: 40 },
    };
  }

  let hits = findAllOccurrences(chunkText, rawQuote);
  if (hits.length === 0) {
    hits = findNormalizedWhitespaceOccurrences(chunkText, rawQuote);
  }
  if (hits.length === 0) {
    return { verified: false, reason: "quote_not_found" };
  }
  if (hits.length > 1) {
    return { verified: false, reason: "quote_ambiguous", detail: { match_count: hits.length } };
  }

  const [start, end] = hits[0];
  return {
    verified: true,
    verbatim_quote: chunkText.slice(start, end),
    book_quote_offset: [start, end],
    source_offset: [chunkStartOffset + start, chunkStartOffset + end],
  };
}

export function validateAtomRecord(atom, { mode = "book", format = null } = {}) {
  const errors = [];
  if (!atom || typeof atom !== "object") {
    return { valid: false, errors: ["Atom must be an object"] };
  }
  if (!atom.title || typeof atom.title !== "string" || atom.title.trim().length === 0) {
    errors.push("Atom requires non-empty string title");
  } else if (atom.title.trim().length > 80) {
    errors.push("Atom title must be <= 80 characters");
  }
  if (!ATOM_TYPE_SET.has(atom.atom_type)) {
    errors.push("Invalid atom_type: " + String(atom.atom_type));
  }
  if (atom.concepts !== undefined) {
    if (!Array.isArray(atom.concepts)) {
      errors.push("concepts must be an array of kebab-case strings");
    } else {
      for (const c of atom.concepts) {
        if (typeof c !== "string" || !KEBAB_CONCEPT_RE.test(c)) {
          errors.push("Invalid kebab-case concept: " + String(c));
        }
      }
    }
  }

  const textFields = [atom.title, atom.body, atom.lesson, atom.book_quote, atom.source_quote].filter(
    (x) => typeof x === "string",
  );
  for (const tf of textFields) {
    const inj = detectPromptInjection(tf);
    if (inj.length > 0) {
      errors.push("Prompt-injection pattern rejected: " + inj[0]);
    }
  }

  if (mode === "book") {
    if (!TECHNICAL_KIND_SET.has(atom.technical_kind)) {
      errors.push("Book atom requires valid technical_kind: " + String(atom.technical_kind));
    }
    if (atom.dream_generated !== true) {
      errors.push("Book atom must set dream_generated: true");
    }
    if (atom.source_quote_verified === true) {
      errors.push("Book atom must use namespaced book_quote_verified (not source_quote_verified: true)");
    }
    if (!atom.book_quote || typeof atom.book_quote !== "string") {
      errors.push("Book atom requires book_quote");
    }
    if (atom.book_quote_verified !== true) {
      errors.push("Book atom requires book_quote_verified: true");
    }
    if (
      !Array.isArray(atom.book_quote_offset) ||
      atom.book_quote_offset.length !== 2 ||
      !Number.isInteger(atom.book_quote_offset[0]) ||
      !Number.isInteger(atom.book_quote_offset[1])
    ) {
      errors.push("Book atom requires book_quote_offset: [start, end]");
    }
    if (!atom.book_chunk_sha256 || !/^[0-9a-f]{64}$/i.test(String(atom.book_chunk_sha256))) {
      errors.push("Book atom requires 64-hex book_chunk_sha256");
    }
    if (!atom.original_source_sha256 || !/^[0-9a-f]{64}$/i.test(String(atom.original_source_sha256))) {
      errors.push("Book atom requires 64-hex original_source_sha256");
    }
    if (!atom.normalizer_version) {
      errors.push("Book atom requires normalizer_version");
    }
    if (!atom.digest_slug || typeof atom.digest_slug !== "string") {
      errors.push("Book atom requires digest_slug");
    }
    if (!atom.original_source_ref || typeof atom.original_source_ref !== "string") {
      errors.push("Book atom requires original_source_ref");
    }
    if (
      !Array.isArray(atom.source_offset) ||
      atom.source_offset.length !== 2 ||
      !Number.isInteger(atom.source_offset[0]) ||
      !Number.isInteger(atom.source_offset[1])
    ) {
      errors.push("Book atom requires source_offset: [globalStart, globalEnd]");
    }
    if (format === "pdf") {
      if (
        !Array.isArray(atom.page_range) ||
        atom.page_range.length !== 2 ||
        !Number.isInteger(atom.page_range[0]) ||
        !Number.isInteger(atom.page_range[1])
      ) {
        errors.push("PDF book atom requires mandatory page_range: [startPage, endPage]");
      }
    }
  } else if (mode === "social") {
    if (!atom.body && !atom.lesson) {
      errors.push("Social atom requires body or lesson");
    }
    if (atom.virality_score !== undefined && atom.virality_score !== null) {
      if (typeof atom.virality_score !== "number" || atom.virality_score < 0 || atom.virality_score > 10) {
        errors.push("Social atom virality_score must be between 0 and 10");
      }
    }
  } else {
    errors.push("Unsupported validation mode: " + String(mode));
  }

  return { valid: errors.length === 0, errors };
}

const NEGATION_RE = /\b(?:never|avoid|do\s+not|don't|must\s+not|cannot|can't|forbid|prohibit|disable|without|prevent|not\s+recommended)\b/i;
const POSITIVE_RE = /\b(?:always|must|should|enable|require|prefer|recommend|ensure|use)\b/i;
const NUMERIC_TOKEN_RE = /(?:<=|>=|<|>|±)?\s*\d+(?:\.\d+)?\s*(?:%|ms|us|ns|s|sec|min|hr|kb|mb|gb|tb|mhz|ghz|hz|v|mv|a|ma|w|mw|ohm|k|m|deg|c|f|px|pt|mm|cm|in|x)?\b/gi;

function polarityOf(text) {
  const s = String(text ?? "");
  const hasNeg = NEGATION_RE.test(s);
  const hasPos = POSITIVE_RE.test(s);
  if (hasNeg && !hasPos) return -1;
  if (hasPos && !hasNeg) return 1;
  if (hasNeg && hasPos) return -1;
  return 0;
}

function numericSignatures(text) {
  const s = String(text ?? "").toLowerCase();
  const matches = s.match(NUMERIC_TOKEN_RE) ?? [];
  return [...new Set(matches.map((m) => m.replace(/\s+/g, "")))].sort();
}

function wordTrigrams(text) {
  const words =
    String(text ?? "")
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const set = new Set();
  if (words.length < 3) {
    if (words.length > 0) set.add(words.join(" "));
    return set;
  }
  for (let i = 0; i <= words.length - 3; i++) {
    set.add(words[i] + " " + words[i + 1] + " " + words[i + 2]);
  }
  return set;
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function hasContradiction(a, b) {
  const textA = [a.lesson, a.body, a.book_quote].filter(Boolean).join(" ");
  const textB = [b.lesson, b.body, b.book_quote].filter(Boolean).join(" ");
  const polA = polarityOf(textA);
  const polB = polarityOf(textB);
  if (polA !== 0 && polB !== 0 && polA !== polB) {
    return true;
  }
  const numA = numericSignatures(textA);
  const numB = numericSignatures(textB);
  if (numA.length > 0 && numB.length > 0 && JSON.stringify(numA) !== JSON.stringify(numB)) {
    return true;
  }
  return false;
}

export function deduplicateAtoms(atoms, { threshold = 0.75 } = {}) {
  const sorted = [...atoms].sort((a, b) => {
    const ca = String(a.chunk_id ?? "");
    const cb = String(b.chunk_id ?? "");
    if (ca !== cb) return ca.localeCompare(cb);
    const oa = Array.isArray(a.book_quote_offset) ? a.book_quote_offset[0] : 0;
    const ob = Array.isArray(b.book_quote_offset) ? b.book_quote_offset[0] : 0;
    if (oa !== ob) return oa - ob;
    return String(a.slug ?? a.title ?? "").localeCompare(String(b.slug ?? b.title ?? ""));
  });

  const n = sorted.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (x, y) => {
    const rx = find(x);
    const ry = find(y);
    if (rx !== ry) parent[ry] = rx;
  };

  const trigrams = sorted.map((a) =>
    wordTrigrams([a.book_quote, a.lesson, a.body].filter(Boolean).join(" ")),
  );
  const lessonTrigrams = sorted.map((a) =>
    wordTrigrams([a.title, a.lesson].filter(Boolean).join(" ")),
  );
  const tradeoffs = Array.from({ length: n }, () => new Set());

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const simFull = jaccard(trigrams[i], trigrams[j]);
      const simLesson = jaccard(lessonTrigrams[i], lessonTrigrams[j]);
      const sim = Math.max(simFull, simLesson);

      if (sim >= 0.4 && hasContradiction(sorted[i], sorted[j])) {
        tradeoffs[i].add(sorted[j].slug || sorted[j].title);
        tradeoffs[j].add(sorted[i].slug || sorted[i].title);
        continue;
      }

      if (sim >= threshold && !hasContradiction(sorted[i], sorted[j])) {
        union(i, j);
      }
    }
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(i);
  }

  const out = [];
  for (const indices of groups.values()) {
    indices.sort((ia, ib) => {
      const a = sorted[ia];
      const b = sorted[ib];
      const qa = String(a.book_quote ?? a.source_quote ?? "").length;
      const qb = String(b.book_quote ?? b.source_quote ?? "").length;
      if (qa !== qb) return qb - qa;
      const la = String(a.lesson ?? a.body ?? "").length;
      const lb = String(b.lesson ?? b.body ?? "").length;
      if (la !== lb) return lb - la;
      return String(a.slug ?? a.title ?? "").localeCompare(String(b.slug ?? b.title ?? ""));
    });

    const repIdx = indices[0];
    const rep = { ...sorted[repIdx] };
    const mergedFrom = indices
      .slice(1)
      .map((idx) => sorted[idx].slug || sorted[idx].title)
      .sort();
    const tradeSet = new Set();
    for (const idx of indices) {
      for (const t of tradeoffs[idx]) tradeSet.add(t);
    }
    if (mergedFrom.length > 0) rep.merged_from = mergedFrom;
    if (tradeSet.size > 0) rep.tradeoff_with = [...tradeSet].sort();
    out.push(rep);
  }

  out.sort((a, b) => {
    const ca = String(a.chunk_id ?? "");
    const cb = String(b.chunk_id ?? "");
    if (ca !== cb) return ca.localeCompare(cb);
    const oa = Array.isArray(a.book_quote_offset) ? a.book_quote_offset[0] : 0;
    const ob = Array.isArray(b.book_quote_offset) ? b.book_quote_offset[0] : 0;
    if (oa !== ob) return oa - ob;
    return String(a.slug ?? a.title ?? "").localeCompare(String(b.slug ?? b.title ?? ""));
  });

  return out;
}

const PRIVACY_RANK = Object.freeze({ public: 0, shared: 1, restricted: 2, "needs-review": 3, private: 4 });
function clampPrivacyLevel(candidateValue, floorValue) {
  const rawFloor = typeof floorValue === "string" && floorValue.trim() ? floorValue.trim().toLowerCase() : "private";
  const floor = Object.hasOwn(PRIVACY_RANK, rawFloor) ? rawFloor : "private";
  const floorRank = PRIVACY_RANK[floor];
  if (candidateValue === undefined || candidateValue === null || String(candidateValue).trim() === "") {
    return "private";
  }
  const rawCand = String(candidateValue).trim().toLowerCase();
  if (!Object.hasOwn(PRIVACY_RANK, rawCand)) {
    return "private";
  }
  const candRank = PRIVACY_RANK[rawCand];
  return candRank >= floorRank ? rawCand : floor;
}

export function verifyBookAtoms({
  candidates,
  manifest,
  chunksById,
  mode = "book",
  visibility = "private",
  sensitivity = undefined,
  editionDate = "undated",
} = {}) {
  const resolvedSensitivity = sensitivity ?? visibility;
  const verified = [];
  const rejected = [];

  for (const raw of candidates ?? []) {
    if (!raw || typeof raw !== "object") {
      rejected.push({ candidate: raw, reasons: ["not_an_object"] });
      continue;
    }

    if (mode === "social") {
      const sanitized = {
        ...raw,
        title: typeof raw.title === "string" ? neutralizeExtractedMarkdownBody(raw.title).trim() : raw.title,
        body: typeof raw.body === "string" ? neutralizeExtractedMarkdownBody(raw.body) : raw.body,
        lesson: typeof raw.lesson === "string" ? neutralizeExtractedMarkdownBody(raw.lesson) : raw.lesson,
      };
      const check = validateAtomRecord(sanitized, { mode: "social" });
      if (!check.valid) rejected.push({ candidate: raw, reasons: check.errors });
      else verified.push(sanitized);
      continue;
    }

    const chunkId = raw.chunk_id;
    const chunkInfo = manifest?.chunks?.find((c) => c.chunk_id === chunkId) ?? null;
    const chunkText = chunksById instanceof Map ? chunksById.get(chunkId) : chunksById?.[chunkId];

    if (!chunkInfo || typeof chunkText !== "string") {
      rejected.push({ candidate: raw, reasons: ["unknown_or_missing_chunk"] });
      continue;
    }

    const actualChunkSha = createHash("sha256").update(chunkText, "utf8").digest("hex");
    if (typeof chunkInfo.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(chunkInfo.sha256)) {
      rejected.push({ candidate: raw, reasons: ["missing_chunk_sha256"] });
      continue;
    }
    if (actualChunkSha !== chunkInfo.sha256) {
      rejected.push({ candidate: raw, reasons: ["chunk_sha256_mismatch"] });
      continue;
    }

    const quoteCheck = verifyQuoteInChunk(raw.book_quote ?? raw.quote, chunkText, {
      chunkStartOffset: chunkInfo.start_offset ?? 0,
    });
    if (!quoteCheck.verified) {
      rejected.push({ candidate: raw, reasons: [quoteCheck.reason], detail: quoteCheck.detail ?? null });
      continue;
    }

    const rawTitle = String(raw.title ?? "").trim();
    const digestSlug = manifest.canonical_source_slug;
    const computedSlug = atomSlug(rawTitle, digestSlug, digestSlug, editionDate);

    const { source_quote_verified: _ignoredSqv, source_quote: _ignoredSq, ...rest } = raw;

    const record = {
      ...rest,
      slug: computedSlug,
      type: "atom",
      title: neutralizeExtractedMarkdownBody(rawTitle).trim(),
      atom_type: raw.atom_type,
      technical_kind: raw.technical_kind,
      body: neutralizeExtractedMarkdownBody(String(raw.body ?? "")),
      lesson: neutralizeExtractedMarkdownBody(String(raw.lesson ?? "")),
      concepts: Array.isArray(raw.concepts)
        ? raw.concepts.map((c) =>
            typeof c === "string" && /^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(c.trim())
              ? c.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "")
              : c,
          )
        : [],
      visibility: clampPrivacyLevel(raw.visibility, visibility),
      sensitivity: clampPrivacyLevel(raw.sensitivity, resolvedSensitivity),
      dream_generated: true,
      chunk_id: chunkId,
      book_quote: neutralizeExtractedMarkdownBody(quoteCheck.verbatim_quote),
      book_quote_offset: quoteCheck.book_quote_offset,
      book_quote_verified: true,
      book_chunk_sha256: actualChunkSha,
      original_source_sha256: manifest.original_source_sha256,
      ...(manifest.normalized_sha256 ? { normalized_sha256: manifest.normalized_sha256 } : {}),
      normalizer_version: manifest.normalizer_version || NORMALIZER_VERSION,
      digest_slug: digestSlug,
      shelf_slug: manifest.shelf_slug,
      original_source_ref: manifest.original_source_ref,
      source_offset: quoteCheck.source_offset,
      ...(chunkInfo.chapter ? { chapter: chunkInfo.chapter } : raw.chapter ? { chapter: raw.chapter } : {}),
      ...(chunkInfo.page_range ? { page_range: chunkInfo.page_range } : raw.page_range ? { page_range: raw.page_range } : {}),
    };

    const check = validateAtomRecord(record, { mode: "book", format: manifest.format });
    if (!check.valid) {
      rejected.push({ candidate: raw, reasons: check.errors });
      continue;
    }

    verified.push(record);
  }

  const dedupedRaw = mode === "book" ? deduplicateAtoms(verified) : verified;
  // Prevent distinct surviving atoms with the same title from colliding on the same page slug
  const slugCounts = new Map();
  for (const a of dedupedRaw) slugCounts.set(a.slug, (slugCounts.get(a.slug) ?? 0) + 1);
  const usedSlugs = new Set();
  const deduped = dedupedRaw.map((a) => {
    if ((slugCounts.get(a.slug) ?? 0) <= 1 && !usedSlugs.has(a.slug)) {
      usedSlugs.add(a.slug);
      return a;
    }
    const suffix = createHash("sha256")
      .update(`${a.chunk_id ?? ""}\0${a.book_quote_offset ?? 0}\0${a.book_quote ?? ""}\0${a.body ?? ""}`)
      .digest("hex")
      .slice(0, 6);
    let uniqueSlug = a.slug + "-" + suffix;
    let n = 2;
    while (usedSlugs.has(uniqueSlug)) uniqueSlug = a.slug + "-" + suffix + "-" + n++;
    usedSlugs.add(uniqueSlug);
    return { ...a, slug: uniqueSlug };
  });
  const total = (candidates ?? []).length;
  const rejectionRate = total > 0 ? Math.round((rejected.length / total) * 1e4) / 1e4 : 0;

  const isPublicBook =
    String(visibility ?? "").trim().toLowerCase() === "public" &&
    String(resolvedSensitivity ?? "").trim().toLowerCase() === "public";
  const publicAtoms = isPublicBook
    ? deduped.filter(
        (a) =>
          String(a.visibility ?? "").trim().toLowerCase() === "public" &&
          String(a.sensitivity ?? "").trim().toLowerCase() === "public",
      )
    : [];
  const receiptConcepts = isPublicBook
    ? [...new Set(publicAtoms.flatMap((a) => a.concepts ?? []))].sort()
    : [...new Set(deduped.flatMap((a) => a.concepts ?? []))].sort();

  return {
    schema_version: 1,
    mode,
    shelf_slug: manifest?.shelf_slug ?? null,
    digest_slug: manifest?.canonical_source_slug ?? null,
    title: manifest?.title ?? null,
    original_source_sha256: manifest?.original_source_sha256 ?? null,
    ...(manifest?.normalized_sha256 ? { normalized_sha256: manifest.normalized_sha256 } : {}),
    normalizer_version: manifest?.normalizer_version ?? NORMALIZER_VERSION,
    visibility,
    sensitivity: resolvedSensitivity,
    total_candidates: total,
    atoms_verified: deduped.length,
    public_atoms_verified: publicAtoms.length,
    atoms_pre_dedup: verified.length,
    atoms_rejected: rejected.length,
    rejection_rate: rejectionRate,
    concepts: receiptConcepts,
    atoms: deduped,
    rejected,
  };
}

export function renderAtomMarkdown(atom) {
  const fm = [
    "---",
    "title: " + JSON.stringify(atom.title),
    "type: atom",
    "atom_type: " + JSON.stringify(atom.atom_type),
    "technical_kind: " + JSON.stringify(atom.technical_kind),
    "visibility: " + JSON.stringify(atom.visibility || "private"),
    "sensitivity: " + JSON.stringify(atom.sensitivity || "private"),
    "dream_generated: true",
    "digest_slug: " + JSON.stringify(atom.digest_slug),
    "original_source_ref: " + JSON.stringify(atom.original_source_ref),
    "original_source_sha256: " + JSON.stringify(atom.original_source_sha256),
    ...(atom.normalized_sha256 ? ["normalized_sha256: " + JSON.stringify(atom.normalized_sha256)] : []),
    "normalizer_version: " + JSON.stringify(atom.normalizer_version || NORMALIZER_VERSION),
    "book_chunk_sha256: " + JSON.stringify(atom.book_chunk_sha256),
    "book_quote_verified: true",
    "book_quote_offset: " + JSON.stringify(atom.book_quote_offset),
    "source_offset: " + JSON.stringify(atom.source_offset),
    ...(atom.chapter ? ["chapter: " + JSON.stringify(atom.chapter)] : []),
    ...(atom.page_range ? ["page_range: " + JSON.stringify(atom.page_range)] : []),
    "concepts: " + JSON.stringify(atom.concepts ?? []),
    "book_quote: " + JSON.stringify(atom.book_quote),
    "---",
  ];
  const body = [
    "# " + atom.title,
    "",
    atom.lesson ? "**Lesson:** " + atom.lesson : "",
    "",
    atom.body || "",
    "",
    "> " + atom.book_quote,
    "",
  ]
    .filter((l, i, arr) => !(l === "" && arr[i - 1] === ""))
    .join("\n");
  return fm.join("\n") + "\n\n" + neutralizeExtractedMarkdownBody(body) + "\n";
}

export function buildGbrainWritePlan({ digestSlug, digestContent, atoms }) {
  const digestCheck = validateDigestDocument(digestContent);
  if (!digestCheck.valid) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_DIGEST",
      "Digest document failed frontmatter validation: " + digestCheck.errors.join("; "),
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Include valid YAML frontmatter with type: media, subtype: book-digest, dream_generated: true, extract_atoms: false, and string title.",
        detail: { digest_slug: digestSlug ?? null, errors: digestCheck.errors },
      },
    );
  }
  const orderedAtoms = [...atoms].sort((a, b) => String(a.slug).localeCompare(String(b.slug)));
  const orderedPages = [
    { slug: digestSlug, content: digestContent },
    ...orderedAtoms.map((a) => ({
      slug: a.slug,
      content: renderAtomMarkdown(a),
    })),
  ];

  const batchDigest = createHash("sha256")
    .update(JSON.stringify(orderedPages.map((p) => [p.slug, p.content])))
    .digest("hex");
  const batchRequestId = "books-put-pages-" + batchDigest.slice(0, 32);

  const links = orderedAtoms.map((a) => {
    const linkDigest = createHash("sha256")
      .update(`${digestSlug}\0${a.slug}\0atom-provenance`)
      .digest("hex");
    const reqId = "books-add-link-" + linkDigest.slice(0, 32);
    return {
      op: "add_link",
      request_id: reqId,
      params: {
        request_id: reqId,
        from: digestSlug,
        to: a.slug,
        link_source: "atom-provenance",
      },
    };
  });

  return {
    schema_version: 1,
    digest_slug: digestSlug,
    put_pages_batch: {
      op: "put_pages",
      request_id: batchRequestId,
      params: {
        request_id: batchRequestId,
        pages: orderedPages,
      },
    },
    links,
  };
}

export async function applyGbrainWritePlan(
  plan,
  { ledgerPath, client, verifyReadBack = true } = {},
) {
  if (!client || typeof client.putPages !== "function" || typeof client.addLink !== "function") {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "applyGbrainWritePlan requires a GBrain client with putPages and addLink.", {
      exitCode: EXIT_CODES.USAGE,
    });
  }

  const planPages = plan?.put_pages_batch?.params?.pages;
  const digestPage = Array.isArray(planPages) ? planPages.find((p) => p && p.slug === plan?.digest_slug) : null;
  const digestCheck = validateDigestDocument(digestPage?.content ?? "");
  if (!digestPage || !digestCheck.valid) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_INVALID_DIGEST",
      "Refusing put_pages: digest document failed validation (" +
        (digestPage ? digestCheck.errors.join("; ") : "missing digest page for " + String(plan?.digest_slug ?? "")) +
        ").",
      {
        exitCode: EXIT_CODES.USAGE,
        fix: "Rebuild write plan with valid digest YAML frontmatter (type: media, subtype: book-digest, dream_generated: true, extract_atoms: false, title).",
        detail: { digest_slug: plan?.digest_slug ?? null, errors: digestCheck.errors },
      },
    );
  }

  let ledger = null;
  if (ledgerPath && existsSync(ledgerPath)) {
    ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  }
  if (
    !ledger ||
    ledger.digest_slug !== plan.digest_slug ||
    ledger.batch?.request_id !== plan.put_pages_batch.request_id
  ) {
    const prevLinks = ledger?.links && typeof ledger.links === "object" ? ledger.links : {};
    ledger = {
      schema_version: 1,
      digest_slug: plan.digest_slug,
      batch: {
        request_id: plan.put_pages_batch.request_id,
        status: "pending",
        attempts: 0,
      },
      links: Object.fromEntries(
        plan.links.map((l) => [
          l.request_id,
          prevLinks[l.request_id]?.status === "confirmed"
            ? prevLinks[l.request_id]
            : { request_id: l.request_id, from: l.params.from, to: l.params.to, status: "pending", attempts: 0 },
        ]),
      ),
      read_back_verified: false,
      conflicts: [],
    };
  }

  const persist = () => {
    if (!ledgerPath) return;
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    writeJsonAtomic(ledgerPath, ledger, { mode: 0o600, force: true });
  };

  if (ledger.batch.status !== "confirmed") {
    ledger.batch.status = "dispatched";
    ledger.batch.attempts = (ledger.batch.attempts ?? 0) + 1;
    ledger.batch.last_dispatched_at = new Date().toISOString();
    persist();

    try {
      const res = await client.putPages(plan.put_pages_batch.params);
      if (res?.conflict || res?.code === "revision_conflict") {
        ledger.batch.status = "conflict";
        ledger.conflicts.push({
          op: "put_pages",
          request_id: plan.put_pages_batch.request_id,
          slug: res.slug ?? plan.digest_slug,
          reason: res.reason || "human_edit_conflict",
        });
        persist();
        return { ok: false, status: "conflict", ledger };
      }
      const expectedPages = plan.put_pages_batch.params.pages.length;
      const pagesWritten = res?.pages_written;
      const acknowledged = Boolean(
        res &&
        res.ok === true &&
        !res.error &&
        (pagesWritten === undefined || Number(pagesWritten) >= expectedPages),
      );
      if (!acknowledged) {
        ledger.batch.status = "failed";
        ledger.batch.last_error = res?.error || res?.reason || "put_pages did not return ok:true";
        persist();
        return { ok: false, status: "failed", error: ledger.batch.last_error, ledger };
      }
      ledger.batch.status = "confirmed";
      ledger.batch.confirmed_at = new Date().toISOString();
      persist();
    } catch (err) {
      if (err?.code === "revision_conflict" || /conflict/i.test(String(err?.message))) {
        ledger.batch.status = "conflict";
        ledger.conflicts.push({
          op: "put_pages",
          request_id: plan.put_pages_batch.request_id,
          reason: err.message,
        });
        persist();
        return { ok: false, status: "conflict", ledger };
      }
      persist();
      throw err;
    }
  }

  for (const link of plan.links) {
    const row = ledger.links[link.request_id] ?? {
      request_id: link.request_id,
      from: link.params.from,
      to: link.params.to,
      status: "pending",
      attempts: 0,
    };
    ledger.links[link.request_id] = row;
    if (row.status === "confirmed") continue;

    row.status = "dispatched";
    row.attempts = (row.attempts ?? 0) + 1;
    persist();

    const linkRes = await client.addLink(link.params);
    if (!linkRes || linkRes.ok !== true || linkRes.error) {
      row.status = "failed";
      row.last_error = linkRes?.error || linkRes?.reason || "add_link did not return ok";
      persist();
      return { ok: false, status: "link_failed", request_id: link.request_id, error: row.last_error, ledger };
    }
    row.status = "confirmed";
    row.confirmed_at = new Date().toISOString();
    persist();
  }

  if (verifyReadBack) {
    if (typeof client.getPage !== "function") {
      ledger.read_back_verified = false;
      persist();
      return { ok: false, status: "read_back_unavailable", ledger };
    }
    for (const page of plan.put_pages_batch.params.pages) {
      const fetched = await client.getPage({ slug: page.slug });
      if (!fetched || fetched.slug !== page.slug) {
        ledger.read_back_verified = false;
        persist();
        return { ok: false, status: "read_back_missing", missing_slug: page.slug, ledger };
      }
      if (typeof fetched.content !== "string") {
        ledger.read_back_verified = false;
        persist();
        return { ok: false, status: "read_back_mismatch", mismatch_slug: page.slug, ledger };
      }
      const expectedSha = createHash("sha256").update(page.content, "utf8").digest("hex");
      const actualSha = createHash("sha256").update(fetched.content, "utf8").digest("hex");
      if (actualSha !== expectedSha) {
        ledger.read_back_verified = false;
        persist();
        return { ok: false, status: "read_back_mismatch", mismatch_slug: page.slug, expected_sha256: expectedSha, actual_sha256: actualSha, ledger };
      }
    }
    ledger.read_back_verified = true;
    persist();
  }

  return { ok: true, status: "confirmed", ledger };
}

export async function main(argv = process.argv.slice(2)) {
  return runCli({
    skill: "book-to-skills",
    argv,
    spec: {
      manifest: { type: "string" },
      candidates: { type: "string" },
      out: { type: "string" },
      mode: { type: "string", default: "book" },
      visibility: { type: "string", default: "private" },
      sensitivity: { type: "string" },
      json: { type: "boolean", default: false },
    },
    usage: "node lib/books/verify.mjs --candidates <file.json> [--manifest <manifest.json>] [--mode book|social] [--visibility private|public] [--sensitivity private|public] [--out <receipt.json>] [--json]",
    main: async ({ flags }) => {
      if (!flags.candidates) {
        throw new SkillError("GSKILLS_BOOKS_USAGE", "--candidates <file.json> is required.", {
          exitCode: EXIT_CODES.USAGE,
          fix: "Pass --candidates <file.json> and rerun.",
        });
      }
      const candidates = JSON.parse(readFileSync(resolve(flags.candidates), "utf8"));
      let manifest = null;
      const chunksById = new Map();
      if (flags.manifest) {
        manifest = JSON.parse(readFileSync(resolve(flags.manifest), "utf8"));
        for (const c of manifest.chunks ?? []) {
          if (c.path && existsSync(c.path)) {
            chunksById.set(c.chunk_id, readFileSync(c.path, "utf8"));
          }
        }
      }
      const res = verifyBookAtoms({
        candidates: Array.isArray(candidates) ? candidates : candidates.atoms ?? [],
        manifest,
        chunksById,
        mode: flags.mode,
        visibility: flags.visibility,
        sensitivity: flags.sensitivity || flags.visibility,
      });
      if (flags.out) {
        writeJsonAtomic(resolve(flags.out), res, { mode: 0o600, force: true });
      }
      if (flags.json) emitJson(res);
      else process.stdout.write(`Verified ${res.atoms_verified}/${res.total_candidates} atoms (rejected: ${res.atoms_rejected}).\n`);
      return EXIT_CODES.OK;
    },
  });
}

if (
  process.argv[1] &&
  (() => {
    const a = resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    if (a === b) return true;
    try { return realpathSync(a) === realpathSync(b); } catch { return false; }
  })()
) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
