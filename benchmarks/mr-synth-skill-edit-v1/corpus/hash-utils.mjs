import { createHash } from 'node:crypto';

/** Normalize UTF-8 text to LF line endings and strip any leading UTF-8 BOM. */
export function normalizeLf(text) {
  if (typeof text !== 'string') {
    throw new TypeError('normalizeLf requires a string');
  }
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Lowercase 64-character hexadecimal SHA-256 digest of a UTF-8 string or Buffer. */
export function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return createHash('sha256').update(buf).digest('hex');
}

/** Split LF-normalized text into 1-based lines (stripping one trailing LF if present). */
export function splitLinesLf(text) {
  const norm = normalizeLf(text);
  const trimmed = norm.endsWith('\n') ? norm.slice(0, -1) : norm;
  return trimmed.length === 0 ? [] : trimmed.split('\n');
}

/** Extract 1-based inclusive line range [lineStart..lineEnd] joined by LF and hash it. */
export function extractExcerptLf(text, lineStart, lineEnd) {
  if (!Number.isInteger(lineStart) || !Number.isInteger(lineEnd) || lineStart < 1 || lineEnd < lineStart) {
    throw new RangeError(`Invalid 1-based line range: ${lineStart}..${lineEnd}`);
  }
  const lines = splitLinesLf(text);
  if (lineEnd > lines.length) {
    throw new RangeError(`line_end ${lineEnd} exceeds document line count ${lines.length}`);
  }
  const excerpt = lines.slice(lineStart - 1, lineEnd).join('\n');
  return {
    excerpt,
    line_start: lineStart,
    line_end: lineEnd,
    byte_length: Buffer.byteLength(excerpt, 'utf8'),
    excerpt_sha256: sha256Hex(excerpt),
  };
}

/** Deterministic UTF-16 codepoint comparator (locale-independent). */
function compareCodepoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Canonical lock SHA-256 across sorted pinned reference skill records. */
export function computeLockSha256(references) {
  const sorted = [...references].sort((a, b) => compareCodepoint(String(a.qualified_id), String(b.qualified_id)));
  const payload = sorted
    .map((r) => `${r.qualified_id}\t${r.revision}\t${r.byte_length}\t${r.sha256}`)
    .join('\n') + '\n';
  return sha256Hex(payload);
}

/** Server-derived Relay idempotency key over unambiguously framed [namespace_id, logical_task_id, step_id]. */
export function computeIdempotencyKey(namespaceId, logicalTaskId, stepId) {
  return sha256Hex(canonicalJson([String(namespaceId), String(logicalTaskId), String(stepId)]));
}

/** Deterministic canonical JSON serialization with recursively sorted object keys and JSON.stringify undefined semantics. */
export function canonicalJson(value) {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => {
      const serialized = canonicalJson(item);
      return serialized === undefined ? 'null' : serialized;
    }).join(',') + ']';
  }
  const keys = Object.keys(value).sort(compareCodepoint);
  const parts = [];
  for (const k of keys) {
    const serialized = canonicalJson(value[k]);
    if (serialized !== undefined) {
      parts.push(JSON.stringify(k) + ':' + serialized);
    }
  }
  return '{' + parts.join(',') + '}';
}

/** SHA-256 of an A2A-v1 reply envelope using canonical key order. */
export function hashReplyEnvelope(envelope) {
  return sha256Hex(canonicalJson(envelope));
}
