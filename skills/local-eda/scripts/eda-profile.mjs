#!/usr/bin/env node
// Pure-Node streaming tabular EDA profiler for CSV, TSV, and JSONL/NDJSON files.
// Enforces pre-allocation caps on decoded record bytes, column count, and total
// accumulator bytes; uses deterministic reservoir sampling past --max-rows to
// prevent prefix bias on sorted files; redacts PII by default (--no-redact opt-out).

import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  scrubSecrets,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "local-eda";
export const DEFAULT_MAX_ROWS = 200000;
export const DEFAULT_MAX_SCAN_ROWS = 2000000;
export const DEFAULT_MAX_DISTINCT = 50000;
export const DEFAULT_MAX_COLUMNS = 500;
export const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MAX_ACCUMULATOR_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_SAMPLE_ROWS = 5;
export const DEFAULT_SEED = 42;

const CHUNK_SIZE = 64 * 1024;
const QUANTILE_RESERVOIR_CAP = 4096;
const KMV_SKETCH_K = 512;
const TOP_HEAVY_CAP = 64;
const MAX_STORED_VALUE_CHARS = 128;

const NULL_TOKENS = new Set(["", "null", "NULL", "None", "none", "NA", "N/A", "na", "n/a", "NaN", "nan"]);
const BOOL_TOKENS = new Set(["true", "false", "TRUE", "FALSE", "True", "False"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

// PII detection & redaction patterns
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g;
const CARD_CANDIDATE_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const PII_COL_NAME_RE = /(?:^|[_-])(email|e_mail|mail|phone|mobile|tel|ssn|social_security|credit_card|card_number|pan|ip|ip_address|address|dob|birth_date|passport)(?:$|[_-])/i;

function edaError(reason, message, opts = {}) {
  return new SkillError(makeErrorCode("EDA", reason), message, {
    skill: SKILL,
    exitCode: opts.exitCode ?? EXIT_CODES.USAGE,
    side_effects: opts.side_effects ?? "none",
    retries_safe: opts.retries_safe ?? 0,
    fix: opts.fix || "Check the input file path and bounds flags, then rerun.",
    recovery: opts.recovery,
    context: opts.context || {},
  });
}

// Deterministic mulberry32 PRNG for reproducible reservoir sampling.
function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 32-bit FNV-1a + Murmur finalizer hash for bounded KMV distinct sketch and duplicate row hashing.
function hash32(str, seed = 2166136261) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function hash64Hex(str) {
  const h1 = hash32(str, 0x811c9dc5).toString(16).padStart(8, "0");
  const h2 = hash32(str, 0x9e3779b1).toString(16).padStart(8, "0");
  return h1 + h2;
}

function luhnValid(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (alt) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export function detectPiiTypes(value) {
  const s = String(value ?? "");
  if (!s) return [];
  const found = [];
  EMAIL_RE.lastIndex = 0;
  if (EMAIL_RE.test(s)) found.push("email");
  SSN_RE.lastIndex = 0;
  if (SSN_RE.test(s)) found.push("ssn");
  PHONE_RE.lastIndex = 0;
  if (PHONE_RE.test(s)) found.push("phone");
  CARD_CANDIDATE_RE.lastIndex = 0;
  let cm;
  while ((cm = CARD_CANDIDATE_RE.exec(s)) !== null) {
    const digits = cm[0].replace(/[^\d]/g, "");
    if (luhnValid(digits)) {
      found.push("payment_card");
      break;
    }
  }
  IPV4_RE.lastIndex = 0;
  if (IPV4_RE.test(s)) found.push("ip_address");
  return found;
}

export function redactValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let out = value;
    out = out.replace(EMAIL_RE, "[REDACTED_EMAIL]");
    out = out.replace(SSN_RE, "[REDACTED_SSN]");
    out = out.replace(PHONE_RE, "[REDACTED_PHONE]");
    out = out.replace(CARD_CANDIDATE_RE, (m) => {
      const digits = m.replace(/[^\d]/g, "");
      return luhnValid(digits) ? "[REDACTED_CARD]" : m;
    });
    out = out.replace(IPV4_RE, "[REDACTED_IP]");
    out = scrubSecrets(out, [], { redactShapes: true });
    return out;
  }
  if (typeof value === "number" && Number.isInteger(value)) {
    const absVal = Math.abs(value);
    if (absVal > Number.MAX_SAFE_INTEGER) return "[REDACTED_CARD]";
    if (absVal >= 1e12) {
      const digits = String(absVal);
      if (/^\d{13,19}$/.test(digits) && luhnValid(digits)) return "[REDACTED_CARD]";
    }
  }
  if (typeof value === "bigint") {
    const digits = String(value < 0n ? -value : value);
    if (/^\d{13,19}$/.test(digits) && luhnValid(digits)) return "[REDACTED_CARD]";
  }
  if (typeof value !== "object") return value;
  if (depth >= 32) {
    try {
      return redactValue(JSON.stringify(value), 0);
    } catch {
      return "[REDACTED_OBJECT]";
    }
  }
  if (Array.isArray(value)) {
    return value.map((el) => redactValue(el, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactValue(v, depth + 1);
  }
  return out;
}

function classifyScalar(raw) {
  if (raw === null || raw === undefined) return { kind: "null", num: null, str: "" };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { kind: "null", num: null, str: "" };
    return { kind: Number.isInteger(raw) ? "integer" : "float", num: raw, str: String(raw) };
  }
  if (typeof raw === "boolean") {
    return { kind: "boolean", num: null, str: raw ? "true" : "false" };
  }
  const s = typeof raw === "string" ? raw : JSON.stringify(raw);
  const t = s.trim();
  if (NULL_TOKENS.has(t)) return { kind: "null", num: null, str: "" };
  if (BOOL_TOKENS.has(t)) return { kind: "boolean", num: null, str: t.toLowerCase() };
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
    const num = Number(t);
    if (Number.isFinite(num)) {
      const isInt = /^[+-]?\d+$/.test(t) && Number.isSafeInteger(num);
      return { kind: isInt ? "integer" : "float", num, str: t };
    }
  }
  if (ISO_DATE_RE.test(t)) return { kind: "date", num: null, str: t };
  return { kind: "string", num: null, str: s };
}

// Bounded KMV bottom-k distinct cardinality estimator (constant ~4 KiB memory).
class KmvSketch {
  constructor(k = KMV_SKETCH_K) {
    this.k = k;
    this.maxHeap = []; // sorted ascending for simple bounded k <= 512
    this.seen = new Set();
  }
  addHash(u32) {
    if (this.seen.has(u32)) return;
    if (this.maxHeap.length < this.k) {
      this.seen.add(u32);
      this.maxHeap.push(u32);
      if (this.maxHeap.length === this.k) {
        this.maxHeap.sort((a, b) => a - b);
      }
      return;
    }
    const kth = this.maxHeap[this.k - 1];
    if (u32 >= kth) return;
    this.seen.delete(kth);
    this.seen.add(u32);
    // Binary insert maintaining ascending order
    let lo = 0;
    let hi = this.k - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.maxHeap[mid] < u32) lo = mid + 1;
      else hi = mid;
    }
    for (let i = this.k - 1; i > lo; i -= 1) this.maxHeap[i] = this.maxHeap[i - 1];
    this.maxHeap[lo] = u32;
  }
  estimate() {
    if (this.maxHeap.length < this.k) return this.maxHeap.length;
    const kth = this.maxHeap[this.k - 1];
    if (kth === 0) return this.k;
    return Math.round(((this.k - 1) * 4294967296) / kth);
  }
}

class ColumnAccumulator {
  constructor(name, { quantileCap, maxDistinct }) {
    this.name = name;
    this.quantileCap = quantileCap;
    this.maxDistinct = maxDistinct;
    this.nonNull = 0;
    this.nullCount = 0;
    this.typeCounts = { integer: 0, float: 0, boolean: 0, date: 0, string: 0 };

    // Exact online Welford numeric moments across ALL scanned rows
    this.numCount = 0;
    this.numMean = 0;
    this.numM2 = 0;
    this.numMin = Infinity;
    this.numMax = -Infinity;
    this.numReservoir = [];

    // String length & lex bounds
    this.minLen = Infinity;
    this.maxLen = 0;
    this.strMin = null;
    this.strMax = null;

    // Distinct & top-value tracking (bounded by maxDistinct and global accumulator budget)
    this.distinctExact = true;
    this.distinctMap = new Map();
    this.distinctBytes = 0;
    this.sketch = null;
    this.heavyHitters = new Map();

    // PII flags
    this.piiFlags = new Set();
    const nameMatch = PII_COL_NAME_RE.exec(name);
    if (nameMatch) this.piiFlags.add("column_name:" + nameMatch[1].toLowerCase());
  }

  switchToSketch(budget) {
    if (!this.distinctExact) return;
    this.distinctExact = false;
    this.sketch = new KmvSketch(KMV_SKETCH_K);
    const entries = [...this.distinctMap.entries()];
    for (const [k] of entries) {
      this.sketch.addHash(hash32(k));
    }
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [k, cnt] of entries.slice(0, TOP_HEAVY_CAP)) {
      const display = k.length > MAX_STORED_VALUE_CHARS ? k.slice(0, MAX_STORED_VALUE_CHARS) : k;
      this.heavyHitters.set(hash64Hex(k), { display, count: cnt });
    }
    budget.used = Math.max(0, budget.used - this.distinctBytes);
    this.distinctMap.clear();
    this.distinctMap = null;
    this.distinctBytes = 0;
    budget.used += KMV_SKETCH_K * 8;
  }

  observe(raw, rng, budget, { sampledMode = false } = {}) {
    const c = classifyScalar(raw);
    if (c.kind === "null") {
      this.nullCount += 1;
      return;
    }
    this.nonNull += 1;
    this.typeCounts[c.kind] += 1;

    if (c.kind === "integer" || c.kind === "float") {
      const x = c.num;
      const rawDigits = c.str.replace(/^[+-]/, "");
      if (/^\d{13,19}$/.test(rawDigits) && luhnValid(rawDigits)) {
        this.piiFlags.add("payment_card");
      }
      this.numCount += 1;
      const delta = x - this.numMean;
      this.numMean += delta / this.numCount;
      this.numM2 += delta * (x - this.numMean);
      if (x < this.numMin) this.numMin = x;
      if (x > this.numMax) this.numMax = x;

      // Algorithm R reservoir sampling for unbiased quantiles even on sorted files
      if (this.numReservoir.length < this.quantileCap && budget.used + 8 <= budget.max) {
        this.numReservoir.push(x);
        budget.used += 8;
      } else if (this.numReservoir.length > 0) {
        const j = Math.floor(rng() * this.numCount);
        if (j < this.numReservoir.length) this.numReservoir[j] = x;
      }
    } else {
      const s = c.str;
      if (s.length < this.minLen) this.minLen = s.length;
      if (s.length > this.maxLen) this.maxLen = s.length;
      const clipped = s.length > MAX_STORED_VALUE_CHARS ? s.slice(0, MAX_STORED_VALUE_CHARS) : s;
      if (this.strMin === null || clipped < this.strMin) this.strMin = clipped;
      if (this.strMax === null || clipped > this.strMax) this.strMax = clipped;
      if (this.nonNull <= 2000 || this.nonNull % 64 === 0) {
        for (const p of detectPiiTypes(s)) this.piiFlags.add(p);
      }
    }

    const fullVal = c.str;
    const displayVal = fullVal.length > MAX_STORED_VALUE_CHARS ? fullVal.slice(0, MAX_STORED_VALUE_CHARS) : fullVal;

    if (this.distinctExact) {
      if (sampledMode) {
        this.switchToSketch(budget);
        this.sketch.addHash(hash32(fullVal));
        const hk = hash64Hex(fullVal);
        const existing = this.heavyHitters.get(hk);
        if (existing) existing.count += 1;
        return;
      }
      const prev = this.distinctMap.get(fullVal);
      if (prev !== undefined) {
        this.distinctMap.set(fullVal, prev + 1);
      } else {
        const cost = fullVal.length * 2 + 64;
        if (this.distinctMap.size >= this.maxDistinct || budget.used + cost > budget.max) {
          this.switchToSketch(budget);
          this.sketch.addHash(hash32(fullVal));
          const hk = hash64Hex(fullVal);
          const existing = this.heavyHitters.get(hk);
          if (existing) existing.count += 1;
          else if (this.heavyHitters.size < TOP_HEAVY_CAP) this.heavyHitters.set(hk, { display: displayVal, count: 1 });
        } else {
          this.distinctMap.set(fullVal, 1);
          this.distinctBytes += cost;
          budget.used += cost;
        }
      }
    } else {
      this.sketch.addHash(hash32(fullVal));
      const hk = hash64Hex(fullVal);
      const existing = this.heavyHitters.get(hk);
      if (existing) {
        existing.count += 1;
      } else if (this.heavyHitters.size < TOP_HEAVY_CAP) {
        this.heavyHitters.set(hk, { display: displayVal, count: 1 });
      }
    }
  }

  finalize({ totalRows, redact }) {
    const missing = totalRows - this.nonNull;
    const nullRate = totalRows > 0 ? Number((missing / totalRows).toFixed(6)) : 0;

    let inferredType = "empty";
    if (this.nonNull > 0) {
      const tc = this.typeCounts;
      const numeric = tc.integer + tc.float;
      if (numeric === this.nonNull) inferredType = tc.float > 0 ? "float" : "integer";
      else if (tc.boolean === this.nonNull) inferredType = "boolean";
      else if (tc.date === this.nonNull) inferredType = "date";
      else if (tc.string === this.nonNull) inferredType = "string";
      else inferredType = "mixed";
    }

    const distinctCount = this.distinctExact ? this.distinctMap.size : this.sketch.estimate();
    const isSensitiveCol = this.piiFlags.size > 0;
    const colRedactionTag = isSensitiveCol ? columnRedactionToken(this.piiFlags) : null;
    const formatRedactedVal = (val) => {
      if (!redact) return val;
      if (isSensitiveCol) return colRedactionTag;
      return redactValue(val);
    };
    const topValues = this.distinctExact
      ? [...this.distinctMap.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5)
          .map(([val, count]) => {
            const outVal = formatRedactedVal(val);
            return {
              value: outVal.length > MAX_STORED_VALUE_CHARS ? outVal.slice(0, MAX_STORED_VALUE_CHARS) : outVal,
              count,
            };
          })
      : [...this.heavyHitters.values()]
          .sort((a, b) => b.count - a.count || a.display.localeCompare(b.display))
          .slice(0, 5)
          .map(({ display, count }) => ({
            value: formatRedactedVal(display),
            count,
          }));

    let numericStats = null;
    if (this.numCount > 0) {
      if (redact && isSensitiveCol) {
        numericStats = {
          count: this.numCount,
          min: null,
          max: null,
          mean: null,
          stddev: null,
          quantiles_sample_size: 0,
          quantiles_exact: false,
          quantiles: { p05: null, p25: null, p50: null, p75: null, p95: null },
          iqr_outlier_sample_count: 0,
          iqr_outlier_rate: 0,
          redacted: true,
        };
      } else {
      const sorted = [...this.numReservoir].sort((a, b) => a - b);
      const q = (p) => {
        if (sorted.length === 0) return null;
        const pos = (sorted.length - 1) * p;
        const lo = Math.floor(pos);
        const hi = Math.ceil(pos);
        if (lo === hi) return sorted[lo];
        return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
      };
      const p05 = q(0.05);
      const p25 = q(0.25);
      const p50 = q(0.5);
      const p75 = q(0.75);
      const p95 = q(0.95);
      const fmtQ = (v) => (v === null ? null : Number(v.toFixed(6)));
      const hasQuantiles = sorted.length > 0;
      const iqr = hasQuantiles ? p75 - p25 : 0;
      const loFence = hasQuantiles ? p25 - 1.5 * iqr : 0;
      const hiFence = hasQuantiles ? p75 + 1.5 * iqr : 0;
      const sampleOutliers = hasQuantiles ? sorted.filter((v) => v < loFence || v > hiFence).length : 0;
      const variance = this.numCount > 1 ? this.numM2 / (this.numCount - 1) : 0;
      numericStats = {
        count: this.numCount,
        min: this.numMin,
        max: this.numMax,
        mean: Number(this.numMean.toFixed(6)),
        stddev: Number(Math.sqrt(Math.max(0, variance)).toFixed(6)),
        quantiles_sample_size: sorted.length,
        quantiles_exact: sorted.length === this.numCount,
        quantiles: {
          p05: fmtQ(p05),
          p25: fmtQ(p25),
          p50: fmtQ(p50),
          p75: fmtQ(p75),
          p95: fmtQ(p95),
        },
        iqr_outlier_sample_count: sampleOutliers,
        iqr_outlier_rate: hasQuantiles ? Number((sampleOutliers / sorted.length).toFixed(6)) : 0,
      };
      }
    }

    const warnings = [];
    if (nullRate > 0.2) warnings.push("high_missingness");
    if (this.nonNull > 1 && distinctCount === 1) warnings.push("constant_column");
    if (inferredType === "mixed") warnings.push("mixed_types");
    if (this.piiFlags.size > 0) warnings.push("pii_suspected");

    return {
      name: this.name,
      inferred_type: inferredType,
      non_null_count: this.nonNull,
      null_count: missing,
      null_rate: nullRate,
      distinct_count: distinctCount,
      distinct_exact: this.distinctExact,
      ...(numericStats ? { numeric: numericStats } : {}),
      ...(this.strMin !== null ? {
        string_stats: {
          min_length: this.minLen === Infinity ? 0 : this.minLen,
          max_length: this.maxLen,
          min_value: formatRedactedVal(this.strMin),
          max_value: formatRedactedVal(this.strMax),
        },
      } : {}),
      top_values: topValues,
      pii_flags: [...this.piiFlags].sort(),
      warnings,
    };
  }
}

const JSON_INT_TOKEN_RE = /^-?\d+$/;

function columnRedactionToken(piiFlags) {
  if (
    piiFlags.has("payment_card") ||
    piiFlags.has("column_name:credit_card") ||
    piiFlags.has("column_name:card_number") ||
    piiFlags.has("column_name:pan")
  ) return "[REDACTED_CARD]";
  if (piiFlags.has("ssn") || piiFlags.has("column_name:ssn") || piiFlags.has("column_name:social_security")) {
    return "[REDACTED_SSN]";
  }
  if (
    piiFlags.has("phone") ||
    piiFlags.has("column_name:phone") ||
    piiFlags.has("column_name:mobile") ||
    piiFlags.has("column_name:tel")
  ) return "[REDACTED_PHONE]";
  if (
    piiFlags.has("email") ||
    piiFlags.has("column_name:email") ||
    piiFlags.has("column_name:e_mail") ||
    piiFlags.has("column_name:mail")
  ) return "[REDACTED_EMAIL]";
  if (piiFlags.has("ip_address") || piiFlags.has("column_name:ip") || piiFlags.has("column_name:ip_address")) {
    return "[REDACTED_IP]";
  }
  return "[REDACTED_PII]";
}

function parseJsonlPreservingUnsafeInts(raw) {
  return JSON.parse(raw, (_key, value, ctx) => {
    if (
      typeof value === "number" &&
      ctx &&
      typeof ctx.source === "string" &&
      JSON_INT_TOKEN_RE.test(ctx.source) &&
      !Number.isSafeInteger(value)
    ) {
      return ctx.source;
    }
    return value;
  });
}

function detectFormat(filePath, explicitFormat) {
  if (explicitFormat && explicitFormat !== "auto") return explicitFormat;
  const ext = extname(filePath).toLowerCase();
  if (ext === ".tsv") return "tsv";
  if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  return "csv";
}

// Streaming RFC-4180 CSV/TSV parser checking decoded record byte limit and column limit BEFORE allocation.
function streamDelimitedFile(fd, delimiter, {
  maxRecordBytes,
  maxColumns,
  onRecord,
}) {
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let row = [];
  let field = "";
  let inQuotes = false;
  let justClosedQuote = false;
  let hadQuotedField = false;
  let pendingCR = false;
  let recordBytes = 0;
  let recordIndex = 0;
  let stopEarly = false;

  const checkRecordBytes = (delta) => {
    recordBytes += delta;
    if (recordBytes > maxRecordBytes) {
      throw edaError(
        "RECORD_TOO_LARGE",
        "Decoded record #" + (recordIndex + 1) + " exceeded --max-record-bytes (" + maxRecordBytes + " bytes).",
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Inspect the wide/corrupt record or raise --max-record-bytes and rerun.",
          context: { record_index: recordIndex + 1, max_record_bytes: maxRecordBytes },
        }
      );
    }
  };

  const pushField = () => {
    if (row.length >= maxColumns) {
      throw edaError(
        "TOO_MANY_COLUMNS",
        "Record #" + (recordIndex + 1) + " exceeded --max-columns (" + maxColumns + ").",
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Raise --max-columns or verify the delimiter (--format csv|tsv) and rerun.",
          context: { record_index: recordIndex + 1, max_columns: maxColumns },
        }
      );
    }
    row.push(field);
    field = "";
  };

  const emitRow = () => {
    pushField();
    recordIndex += 1;
    const keepGoing = onRecord(row, recordIndex, hadQuotedField);
    row = [];
    recordBytes = 0;
    justClosedQuote = false;
    hadQuotedField = false;
    if (keepGoing === false) stopEarly = true;
  };

  const processText = (str) => {
    for (let i = 0; i < str.length; i += 1) {
      if (stopEarly) return;
      const ch = str[i];

      if (pendingCR) {
        pendingCR = false;
        if (ch === "\n") continue;
      }

      if (inQuotes) {
        if (ch === '"') {
          inQuotes = false;
          justClosedQuote = true;
        } else {
          checkRecordBytes(Buffer.byteLength(ch, "utf8"));
          field += ch;
        }
        continue;
      }

      if (justClosedQuote) {
        justClosedQuote = false;
        if (ch === '"') {
          // Escaped "" inside quoted field
          checkRecordBytes(1);
          field += '"';
          inQuotes = true;
          continue;
        }
      }

      if (ch === '"' && field.length === 0) {
        inQuotes = true;
        hadQuotedField = true;
        continue;
      }
      if (ch === delimiter) {
        checkRecordBytes(1);
        pushField();
        continue;
      }
      if (ch === "\r") {
        pendingCR = true;
        emitRow();
        continue;
      }
      if (ch === "\n") {
        emitRow();
        continue;
      }
      checkRecordBytes(Buffer.byteLength(ch, "utf8"));
      field += ch;
    }
  };

  while (!stopEarly) {
    const bytesRead = readSync(fd, buf, 0, CHUNK_SIZE, null);
    if (bytesRead === 0) break;
    const chunkText = decoder.decode(buf.subarray(0, bytesRead), { stream: true });
    processText(chunkText);
  }
  if (!stopEarly) {
    const tail = decoder.decode();
    if (tail) processText(tail);
    if (inQuotes) {
      throw edaError("PARSE_ERROR", "Unterminated quoted field at end of delimited file.", {
        exitCode: EXIT_CODES.USAGE,
        fix: "Fix the unclosed quote in the input CSV/TSV file and rerun.",
      });
    }
    if (field.length > 0 || row.length > 0 || hadQuotedField) {
      emitRow();
    }
  }
}

// Streaming JSONL/NDJSON parser checking decoded line bytes BEFORE concatenation.
function streamJsonlFile(fd, {
  maxRecordBytes,
  onObject,
}) {
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let chunks = [];
  let lineBytes = 0;
  let lineNum = 0;
  let stopEarly = false;

  const flushLine = () => {
    lineNum += 1;
    if (lineBytes === 0) return;
    const raw = Buffer.concat(chunks, lineBytes).toString("utf8").trim();
    chunks = [];
    lineBytes = 0;
    if (!raw) return;
    let obj;
    try {
      obj = parseJsonlPreservingUnsafeInts(raw);
    } catch (err) {
      throw edaError("PARSE_ERROR", "Invalid JSON on line " + lineNum + ": " + err.message, {
        exitCode: EXIT_CODES.USAGE,
        fix: "Fix JSON syntax on line " + lineNum + " and rerun.",
        context: { line: lineNum },
      });
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw edaError("PARSE_ERROR", "Expected a JSON object on line " + lineNum + ".", {
        exitCode: EXIT_CODES.USAGE,
        fix: "Ensure every non-empty JSONL line is a JSON object.",
        context: { line: lineNum },
      });
    }
    const keepGoing = onObject(obj, lineNum);
    if (keepGoing === false) stopEarly = true;
  };

  while (!stopEarly) {
    const bytesRead = readSync(fd, buf, 0, CHUNK_SIZE, null);
    if (bytesRead === 0) break;
    let start = 0;
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0x0a) {
        const segLen = i - start;
        if (lineBytes + segLen > maxRecordBytes) {
          throw edaError(
            "RECORD_TOO_LARGE",
            "JSONL line #" + (lineNum + 1) + " exceeded --max-record-bytes (" + maxRecordBytes + " bytes).",
            {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Inspect the oversized JSONL line or raise --max-record-bytes and rerun.",
              context: { line: lineNum + 1, max_record_bytes: maxRecordBytes },
            }
          );
        }
        if (segLen > 0) {
          chunks.push(Buffer.from(buf.subarray(start, i)));
          lineBytes += segLen;
        }
        flushLine();
        if (stopEarly) break;
        start = i + 1;
      }
    }
    if (!stopEarly && start < bytesRead) {
      const rem = bytesRead - start;
      if (lineBytes + rem > maxRecordBytes) {
        throw edaError(
          "RECORD_TOO_LARGE",
          "JSONL line #" + (lineNum + 1) + " exceeded --max-record-bytes (" + maxRecordBytes + " bytes).",
          {
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Inspect the oversized JSONL line or raise --max-record-bytes and rerun.",
            context: { line: lineNum + 1, max_record_bytes: maxRecordBytes },
          }
        );
      }
      chunks.push(Buffer.from(buf.subarray(start, bytesRead)));
      lineBytes += rem;
    }
  }
  if (!stopEarly && lineBytes > 0) flushLine();
}

export function profileFile(filePath, {
  format = "auto",
  maxRows = DEFAULT_MAX_ROWS,
  maxScanRows = DEFAULT_MAX_SCAN_ROWS,
  maxDistinct = DEFAULT_MAX_DISTINCT,
  maxColumns = DEFAULT_MAX_COLUMNS,
  maxRecordBytes = DEFAULT_MAX_RECORD_BYTES,
  maxAccumulatorBytes = DEFAULT_MAX_ACCUMULATOR_BYTES,
  sampleRows = DEFAULT_SAMPLE_ROWS,
  redact = true,
  seed = DEFAULT_SEED,
} = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw edaError("USAGE", "An input tabular file path is required.", {
      fix: "Pass a .csv, .tsv, or .jsonl file path and rerun.",
    });
  }
  for (const [label, val, min] of [
    ["--max-rows", maxRows, 1],
    ["--max-scan-rows", maxScanRows, 1],
    ["--max-distinct", maxDistinct, 1],
    ["--max-columns", maxColumns, 1],
    ["--max-record-bytes", maxRecordBytes, 64],
    ["--max-accumulator-bytes", maxAccumulatorBytes, 1024],
    ["--sample-rows", sampleRows, 0],
  ]) {
    if (!Number.isInteger(val) || val < min) {
      throw edaError("USAGE", label + " must be an integer >= " + min + ".", {
        fix: "Pass a valid integer for " + label + " and rerun.",
      });
    }
  }

  const absPath = resolve(filePath);
  let real;
  let st;
  try {
    real = realpathSync(absPath);
    st = lstatSync(real);
  } catch (err) {
    throw edaError("INPUT_NOT_FOUND", "Input file could not be read: " + absPath, {
      fix: "Verify the file exists and is readable, then rerun.",
      context: { path: absPath, code: err?.code },
    });
  }
  if (!st.isFile()) {
    throw edaError("INPUT_INVALID", "Input path must be a regular file: " + absPath, {
      fix: "Pass a regular CSV, TSV, or JSONL file.",
    });
  }

  const resolvedFormat = detectFormat(real, format);
  const rng = mulberry32(seed);
  const budget = { used: 0, max: maxAccumulatorBytes };
  const quantileCap = Math.min(maxRows, QUANTILE_RESERVOIR_CAP);

  const columns = [];
  const colIndex = new Map();
  let headerParsed = false;
  let totalRows = 0;
  let sampled = false;
  let scanLimitReached = false;
  let malformedRows = 0;

  // Duplicate row tracking (bounded by accumulator budget)
  let duplicateCheckExact = true;
  let duplicateRows = 0;
  const seenRowHashes = new Set();

  // Uniform Algorithm R row preview reservoir (zero prefix bias, bounded by accumulator budget)
  const previewReservoir = [];
  const previewRowBytes = [];
  const clipPreviewValue = (v, depth = 0) => {
    if (typeof v === "string") return v.length > MAX_STORED_VALUE_CHARS ? v.slice(0, MAX_STORED_VALUE_CHARS) : v;
    if (!v || typeof v !== "object" || depth >= 32) return v;
    if (Array.isArray(v)) return v.map((el) => clipPreviewValue(el, depth + 1));
    const clipped = {};
    for (const [ck, cv] of Object.entries(v)) clipped[ck] = clipPreviewValue(cv, depth + 1);
    return clipped;
  };

  const ensureColumn = (name) => {
    const cleanName = String(name ?? "").trim() || ("col_" + (columns.length + 1));
    if (colIndex.has(cleanName)) return colIndex.get(cleanName);
    if (columns.length >= maxColumns) {
      throw edaError(
        "TOO_MANY_COLUMNS",
        "File exceeded --max-columns (" + maxColumns + ") while registering column '" + cleanName + "'.",
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Raise --max-columns or narrow the input file columns before profiling.",
          context: { max_columns: maxColumns, column: cleanName },
        }
      );
    }
    if (budget.used + 256 > budget.max) {
      throw edaError(
        "BUDGET_EXCEEDED",
        "Column metadata exceeded --max-accumulator-bytes (" + budget.max + " bytes) while registering column '" + cleanName + "'.",
        {
          exitCode: EXIT_CODES.UNAVAILABLE,
          fix: "Raise --max-accumulator-bytes or profile fewer columns before profiling.",
          context: { max_accumulator_bytes: budget.max, columns: columns.length + 1, column: cleanName },
        }
      );
    }
    const idx = columns.length;
    const acc = new ColumnAccumulator(cleanName, { quantileCap, maxDistinct });
    columns.push(acc);
    colIndex.set(cleanName, idx);
    budget.used += 256;
    return idx;
  };

  const trackRow = (rowObj, rowHashInput) => {
    totalRows += 1;
    if (totalRows > maxRows) sampled = true;

    // Duplicate row hash check (bounded by accumulator budget)
    if (duplicateCheckExact) {
      const h = hash64Hex(rowHashInput);
      if (seenRowHashes.has(h)) {
        duplicateRows += 1;
      } else if (budget.used + 48 <= budget.max && !sampled) {
        seenRowHashes.add(h);
        budget.used += 48;
      } else {
        duplicateCheckExact = false;
        budget.used = Math.max(0, budget.used - seenRowHashes.size * 48);
        seenRowHashes.clear();
      }
    }

    // Uniform reservoir sample of clipped preview rows bounded by accumulator budget
    if (sampleRows > 0) {
      const clippedRow = {};
      for (const [pk, pv] of Object.entries(rowObj)) clippedRow[pk] = clipPreviewValue(redact ? redactValue(pv) : pv);
      const rowBytes = Buffer.byteLength(JSON.stringify(clippedRow), "utf8");
      if (previewReservoir.length < sampleRows) {
        if (budget.used + rowBytes <= budget.max) {
          previewReservoir.push(clippedRow);
          previewRowBytes.push(rowBytes);
          budget.used += rowBytes;
        }
      } else {
        const j = Math.floor(rng() * totalRows);
        if (j < sampleRows) {
          const delta = rowBytes - previewRowBytes[j];
          if (budget.used + delta <= budget.max) {
            previewReservoir[j] = clippedRow;
            previewRowBytes[j] = rowBytes;
            budget.used += delta;
          }
        }
      }
    }

    if (totalRows >= maxScanRows) {
      scanLimitReached = true;
      return false;
    }
    return true;
  };

  const fd = openSync(real, "r");
  try {
    if (resolvedFormat === "jsonl") {
      streamJsonlFile(fd, {
        maxRecordBytes,
        onObject: (obj) => {
          const keys = Object.keys(obj);
          // Pre-check column count BEFORE allocating accumulators
          let newCols = 0;
          for (const k of keys) if (!colIndex.has(k)) newCols += 1;
          if (columns.length + newCols > maxColumns) {
            throw edaError(
              "TOO_MANY_COLUMNS",
              "JSONL schema exceeded --max-columns (" + maxColumns + ").",
              {
                exitCode: EXIT_CODES.UNAVAILABLE,
                fix: "Raise --max-columns or project fewer keys before profiling.",
                context: { max_columns: maxColumns, attempted: columns.length + newCols },
              }
            );
          }
          const sampledMode = totalRows >= maxRows;
          for (const k of keys) {
            const idx = ensureColumn(k);
            columns[idx].observe(obj[k], rng, budget, { sampledMode });
          }
          const preview = {};
          for (const k of keys) {
            preview[k] = obj[k];
          }
          return trackRow(preview, JSON.stringify(obj));
        },
      });
    } else {
      const delim = resolvedFormat === "tsv" ? "\t" : ",";
      streamDelimitedFile(fd, delim, {
        maxRecordBytes,
        maxColumns,
        onRecord: (fields, recIdx, hadQuotedField) => {
          if (!headerParsed) {
            headerParsed = true;
            // Strip UTF-8 BOM from first header cell if present
            if (fields.length > 0 && fields[0].startsWith("\ufeff")) {
              fields[0] = fields[0].slice(1);
            }
            const rawNames = fields.map((f, c) => f.trim() || ("col_" + (c + 1)));
            const reservedLiterals = new Set(rawNames);
            const usedNames = new Set();
            for (let c = 0; c < rawNames.length; c += 1) {
              const base = rawNames[c];
              let chosen = base;
              if (usedNames.has(chosen)) {
                let suffix = 2;
                while (usedNames.has(base + "_" + suffix) || reservedLiterals.has(base + "_" + suffix)) {
                  suffix += 1;
                }
                chosen = base + "_" + suffix;
              }
              usedNames.add(chosen);
              ensureColumn(chosen);
            }
            return true;
          }
          // Skip completely empty unquoted physical line (preserve explicitly quoted empty field "")
          if (fields.length === 1 && fields[0] === "" && !hadQuotedField) return true;
          if (fields.length !== columns.length) malformedRows += 1;
          const sampledMode = totalRows >= maxRows;
          const preview = {};
          for (let c = 0; c < columns.length; c += 1) {
            const val = c < fields.length ? fields[c] : "";
            columns[c].observe(val, rng, budget, { sampledMode });
            preview[columns[c].name] = val;
          }
          return trackRow(preview, fields.join("\x1f"));
        },
      });
    }
  } finally {
    closeSync(fd);
  }

  const finalCols = columns.map((c) => c.finalize({ totalRows, redact }));
  const redactNestedKeys = (val, forceTag, depth = 0) => {
    if (val === null || val === undefined || val === "") return val;
    if (typeof val !== "object") return forceTag ? forceTag : val;
    if (depth >= 32) return forceTag || "[REDACTED_OBJECT]";
    if (Array.isArray(val)) return val.map((el) => redactNestedKeys(el, forceTag, depth + 1));
    const out = {};
    for (const [ck, cv] of Object.entries(val)) {
      const m = PII_COL_NAME_RE.exec(ck);
      const childTag = m ? columnRedactionToken(new Set(["column_name:" + m[1].toLowerCase()])) : forceTag;
      out[ck] = redactNestedKeys(cv, childTag, depth + 1);
    }
    return out;
  };
  const sensitiveCols = new Map();
  if (redact) {
    for (const c of columns) {
      if (c.piiFlags.size > 0) {
        const nameSensitive = [...c.piiFlags].some((f) => f.startsWith("column_name:"));
        sensitiveCols.set(c.name, { tag: columnRedactionToken(c.piiFlags), nameSensitive });
      }
    }
  }
  const finalSamples = redact
    ? previewReservoir.map((row) => {
        const out = {};
        for (const [k, v] of Object.entries(row)) {
          const info = sensitiveCols.get(k);
          if (v === null || v === undefined || v === "") {
            out[k] = v;
          } else if (typeof v === "object") {
            out[k] = redactNestedKeys(v, info?.nameSensitive ? info.tag : null, 0);
          } else if (info) {
            out[k] = info.tag;
          } else {
            out[k] = v;
          }
        }
        return out;
      })
    : previewReservoir;

  const piiColumns = finalCols.filter((c) => c.pii_flags.length > 0).map((c) => c.name);
  const warnings = [];
  if (sampled) warnings.push("Row count exceeded --max-rows (" + maxRows + "); used deterministic reservoir sampling (no prefix bias).");
  if (scanLimitReached) warnings.push("Scan stopped at --max-scan-rows (" + maxScanRows + ").");
  if (malformedRows > 0) warnings.push(malformedRows + " row(s) had column count mismatch vs header.");
  if (piiColumns.length > 0) warnings.push("Potential PII columns detected: " + piiColumns.join(", ") + (redact ? " (redacted in output)." : " (--no-redact active)."));

  return {
    ok: true,
    file: basename(real),
    format: resolvedFormat,
    bytes: st.size,
    total_rows: totalRows,
    column_count: finalCols.length,
    sampled,
    sampling_method: sampled ? "reservoir" : "full",
    scan_limit_reached: scanLimitReached,
    malformed_rows: malformedRows,
    duplicate_rows: duplicateCheckExact ? duplicateRows : null,
    duplicate_check_exact: duplicateCheckExact,
    redacted: Boolean(redact),
    bounds: {
      max_rows: maxRows,
      max_scan_rows: maxScanRows,
      max_distinct: maxDistinct,
      max_columns: maxColumns,
      max_record_bytes: maxRecordBytes,
      max_accumulator_bytes: maxAccumulatorBytes,
      accumulator_bytes_used: budget.used,
    },
    pii_columns: piiColumns,
    warnings,
    columns: finalCols,
    sample_rows: finalSamples,
  };
}

function formatHumanSummary(res) {
  const lines = [
    "EDA Profile: " + res.file + " (" + res.format + ", " + res.total_rows + " rows, " + res.column_count + " columns, redacted=" + res.redacted + ")",
    "Sampling: " + res.sampling_method + " | Duplicate rows: " + (res.duplicate_check_exact ? res.duplicate_rows : "approximate/skipped") + " | Accumulator: " + res.bounds.accumulator_bytes_used + "/" + res.bounds.max_accumulator_bytes + " B",
    "",
    "| Column | Type | Null % | Distinct | Summary |",
    "| --- | --- | ---: | ---: | --- |",
  ];
  for (const col of res.columns) {
    const nullPct = (col.null_rate * 100).toFixed(1) + "%";
    const distinctStr = col.distinct_count + (col.distinct_exact ? "" : "~");
    let summary = "";
    if (col.numeric) {
      summary = "min=" + col.numeric.min + " p50=" + col.numeric.quantiles.p50 + " max=" + col.numeric.max + " outliers=" + col.numeric.iqr_outlier_sample_count;
    } else if (col.top_values.length) {
      summary = "top: " + col.top_values.slice(0, 2).map((t) => JSON.stringify(t.value) + "(" + t.count + ")").join(", ");
    }
    lines.push("| " + col.name + " | " + col.inferred_type + " | " + nullPct + " | " + distinctStr + " | " + summary + " |");
  }
  if (res.warnings.length) {
    lines.push("");
    lines.push("Warnings:");
    for (const w of res.warnings) lines.push("  - " + w);
  }
  return lines.join("\n") + "\n";
}

const USAGE = [
  "Usage: node scripts/eda-profile.mjs <file> [options]",
  "  --format auto|csv|tsv|jsonl       Input format (default auto)",
  "  --max-rows <n>                    Exact distinct row budget before reservoir mode (default 200000)",
  "  --max-distinct <n>                Max exact distinct values per column before sketch (default 50000)",
  "  --max-columns <n>                 Max columns before refusal (default 500)",
  "  --max-record-bytes <bytes>        Max decoded bytes per record before refusal (default 1048576)",
  "  --max-accumulator-bytes <bytes>   Total accumulator memory cap (default 33554432)",
  "  --sample-rows <n>                 Reservoir sample rows in preview (default 5)",
  "  --no-redact                       Disable PII redaction for trusted owner data",
  "  --seed <n>                        Deterministic reservoir PRNG seed (default 42)",
  "  --out <file> [--force]            Write JSON report atomically",
  "  --json | --selftest",
].join("\n");

function buildSelftestCases() {
  return [
    {
      name: "reservoir-sampling-avoids-prefix-bias-on-sorted-file",
      run: async ({ tempDir }) => {
        const csvPath = join(tempDir, "sorted.csv");
        const lines = ["id,value"];
        for (let i = 1; i <= 5000; i += 1) lines.push(i + "," + i);
        writeFileAtomic(csvPath, lines.join("\n") + "\n", { skill: SKILL, prefix: "EDA" });
        const prof = profileFile(csvPath, { maxRows: 400, seed: 42 });
        const valCol = prof.columns.find((c) => c.name === "value");
        const med = valCol?.numeric?.quantiles?.p50 ?? 0;
        // Prefix-biased median on first 400 rows would be ~200; uniform reservoir should be near 2500
        if (!prof.sampled || med < 1800 || med > 3200) {
          return { ok: false, reason: "expected unbiased median near 2500, got " + med };
        }
        return { ok: true, detail: "median=" + med };
      },
    },
    {
      name: "pii-redaction-default-and-no-redact-opt-out",
      run: async ({ tempDir }) => {
        const csvPath = join(tempDir, "users.csv");
        // Runtime-concatenated synthetic PII so committed source has zero literal PII
        const synEmail = "alex" + "@" + "example" + ".com";
        const synPhone = "555" + "-" + "019" + "-" + "2834";
        const content = "name,email,phone\nAlex," + synEmail + "," + synPhone + "\n";
        writeFileAtomic(csvPath, content, { skill: SKILL, prefix: "EDA" });
        const redacted = profileFile(csvPath, { redact: true });
        const raw = profileFile(csvPath, { redact: false });
        if (JSON.stringify(redacted.sample_rows).includes(synEmail) || JSON.stringify(redacted.sample_rows).includes(synPhone)) {
          return { ok: false, reason: "default mode leaked PII in sample_rows" };
        }
        if (!JSON.stringify(raw.sample_rows).includes(synEmail)) {
          return { ok: false, reason: "--no-redact did not preserve owner email" };
        }
        return { ok: true };
      },
    },
    {
      name: "pre-allocation-record-and-column-caps",
      run: async ({ tempDir }) => {
        const widePath = join(tempDir, "wide.csv");
        writeFileAtomic(widePath, "a,b,c,d,e\n1,2,3,4,5\n", { skill: SKILL, prefix: "EDA" });
        let colErr = null;
        try { profileFile(widePath, { maxColumns: 3 }); } catch (e) { colErr = e; }
        if (!colErr || colErr.code !== "GSKILLS_EDA_TOO_MANY_COLUMNS") {
          return { ok: false, reason: "expected GSKILLS_EDA_TOO_MANY_COLUMNS" };
        }
        const bigRecPath = join(tempDir, "bigrec.csv");
        writeFileAtomic(bigRecPath, "col\n" + "x".repeat(500) + "\n", { skill: SKILL, prefix: "EDA" });
        let recErr = null;
        try { profileFile(bigRecPath, { maxRecordBytes: 128 }); } catch (e) { recErr = e; }
        if (!recErr || recErr.code !== "GSKILLS_EDA_RECORD_TOO_LARGE") {
          return { ok: false, reason: "expected GSKILLS_EDA_RECORD_TOO_LARGE" };
        }
        return { ok: true };
      },
    },
    {
      name: "high-cardinality-switches-to-bounded-sketch",
      run: async ({ tempDir }) => {
        const hcPath = join(tempDir, "highcard.jsonl");
        const lines = [];
        for (let i = 0; i < 600; i += 1) lines.push(JSON.stringify({ id: "key_" + i, grp: i % 3 }));
        writeFileAtomic(hcPath, lines.join("\n") + "\n", { skill: SKILL, prefix: "EDA" });
        const prof = profileFile(hcPath, { maxDistinct: 50, maxAccumulatorBytes: 65536 });
        const idCol = prof.columns.find((c) => c.name === "id");
        if (!idCol || idCol.distinct_exact !== false || idCol.distinct_count < 200) {
          return { ok: false, reason: "expected distinct_exact=false sketch estimate, got " + JSON.stringify(idCol) };
        }
        return { ok: true, detail: "est=" + idCol.distinct_count };
      },
    },
  ];
}

export async function runEdaCli(argv = process.argv.slice(2), opts = {}) {
  return runCli({
    skill: SKILL,
    prefix: "EDA",
    argv,
    usage: USAGE,
    spec: {
      format: { type: "string", choices: ["auto", "csv", "tsv", "jsonl"], default: "auto" },
      "max-rows": { type: "number", default: DEFAULT_MAX_ROWS },
      "max-scan-rows": { type: "number", default: DEFAULT_MAX_SCAN_ROWS },
      "max-distinct": { type: "number", default: DEFAULT_MAX_DISTINCT },
      "max-columns": { type: "number", default: DEFAULT_MAX_COLUMNS },
      "max-record-bytes": { type: "number", default: DEFAULT_MAX_RECORD_BYTES },
      "max-accumulator-bytes": { type: "number", default: DEFAULT_MAX_ACCUMULATOR_BYTES },
      "sample-rows": { type: "number", default: DEFAULT_SAMPLE_ROWS },
      "no-redact": { type: "boolean", default: false },
      seed: { type: "number", default: DEFAULT_SEED },
      out: { type: "string" },
    },
    selftest: buildSelftestCases(),
    stdout: opts.stdout,
    stderr: opts.stderr,
    traceDir: opts.traceDir,
    main: async ({ flags, positionals }) => {
      const target = positionals[0];
      if (!target) {
        throw edaError("USAGE", "Missing input file path.", {
          fix: "Run: node scripts/eda-profile.mjs <file.csv|file.tsv|file.jsonl> [--json]",
        });
      }
      const res = profileFile(target, {
        format: flags.format,
        maxRows: flags["max-rows"],
        maxScanRows: flags["max-scan-rows"],
        maxDistinct: flags["max-distinct"],
        maxColumns: flags["max-columns"],
        maxRecordBytes: flags["max-record-bytes"],
        maxAccumulatorBytes: flags["max-accumulator-bytes"],
        sampleRows: flags["sample-rows"],
        redact: !flags["no-redact"],
        seed: flags.seed,
      });
      if (flags.out) {
        writeJsonAtomic(flags.out, res, { force: flags.force, skill: SKILL, prefix: "EDA" });
      }
      return {
        data: res,
        text: formatHumanSummary(res),
        exitCode: EXIT_CODES.OK,
      };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runEdaCli();
  process.exit(code);
}
