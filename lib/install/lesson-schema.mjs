// Zero-I/O validator for the additive provenance.v1 optional "lesson" block.
// Shared between tools/provenance/lib.mjs and lib/install/lesson-vet.mjs.
import { looksLikeSecret } from '../core/credentials.js';
import { scanLine } from '../privacy-check.mjs';

export const LESSON_VISIBILITIES = Object.freeze(['private', 'scoped', 'public']);
export const LESSON_TOP_KEYS = Object.freeze(new Set([
  'lesson_id',
  'content_sha256',
  'origin_digest',
  'vetted_by',
  'vetted_at',
  'source_receipt_sha256',
  'invariant',
  'counterexample',
  'compatibility',
  'access_scope',
]));
export const LESSON_COMPATIBILITY_KEYS = Object.freeze(new Set(['requires', 'incompatible_when']));
export const LESSON_ACCESS_SCOPE_KEYS = Object.freeze(new Set(['visibility', 'allowed_tenants', 'allowed_repos']));

const LESSON_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CAPABILITY_TAG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const TENANT_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const REPO_ID_RE = /^[a-z0-9][a-z0-9._/-]{0,126}[a-z0-9]$/;
const CONTROL_OR_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

const DEFAULT_CODES = Object.freeze({
  SCHEMA: 'GSKILLS_CHECK_PROVENANCE_SCHEMA',
  DATE: 'GSKILLS_CHECK_PROVENANCE_DATE',
  SENSITIVE: 'GSKILLS_CHECK_PROVENANCE_SENSITIVE',
});
const DEFAULT_RECOVERY = Object.freeze({ side_effects: 'none', retries_safe: 0 });

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const cmpPosix = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function isValidLessonId(v) {
  return typeof v === 'string' && LESSON_ID_RE.test(v);
}

export function isValidCapabilityTag(v) {
  return typeof v === 'string' && CAPABILITY_TAG_RE.test(v);
}

export function isValidTenantId(v) {
  return typeof v === 'string' && TENANT_ID_RE.test(v);
}

export function isValidRepoId(v) {
  if (typeof v !== 'string' || !REPO_ID_RE.test(v)) return false;
  if (v.includes('..') || v.includes('//')) return false;
  return true;
}

export function isValidSha256Hex(v) {
  return typeof v === 'string' && HEX64_RE.test(v);
}

function defaultIsCanonicalModelId(id) {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && MODEL_ID_RE.test(id) && id !== 'astra';
}

function defaultCheckDateNotFuture(dateStr, nowUtc = new Date()) {
  if (typeof dateStr !== 'string') return { ok: false, reason: 'must be a valid calendar date in YYYY-MM-DD format' };
  const m = DATE_RE.exec(dateStr);
  if (!m) return { ok: false, reason: 'must be a valid calendar date in YYYY-MM-DD format' };
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return { ok: false, reason: 'must be a valid calendar date in YYYY-MM-DD format' };
  }
  const nowDate = nowUtc instanceof Date ? nowUtc : new Date(nowUtc);
  if (Number.isNaN(nowDate.getTime())) return { ok: false, reason: 'invalid reference clock' };
  const maxDayMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()) + 86_400_000;
  if (Date.UTC(y, mo - 1, d) > maxDayMs) {
    return { ok: false, reason: 'date is more than 1 day ahead of UTC today' };
  }
  return { ok: true };
}

function defaultSensitiveKindsFor(text) {
  const kinds = new Set(scanLine(text).map((h) => h.kind));
  if (looksLikeSecret(text)) kinds.add('secret');
  return [...kinds].sort(cmpPosix);
}

function defaultIsRedactedKey(k) {
  return looksLikeSecret(k) || defaultSensitiveKindsFor(k).length > 0;
}

/**
 * Validate the additive optional provenance.v1 "lesson" object.
 * Performs zero disk I/O and never echoes sensitive values in error messages.
 */
export function validateLessonBlock(lesson, options = {}) {
  const {
    expectedSlug = null,
    expectedContentSha256 = null,
    nowUtc = new Date(),
    isCanonicalModelId = defaultIsCanonicalModelId,
    checkDateNotFuture = defaultCheckDateNotFuture,
    isRedactedKey = defaultIsRedactedKey,
    sensitiveKindsFor = defaultSensitiveKindsFor,
    codes = DEFAULT_CODES,
    recovery = DEFAULT_RECOVERY,
  } = options;

  const errors = [];
  const pushErr = (code, field, message, fix) => {
    errors.push({ code, field, line: 0, message, fix, recovery });
  };

  const checkSensitive = (value, field) => {
    const kinds = sensitiveKindsFor(value);
    if (kinds.length > 0) {
      pushErr(
        codes.SENSITIVE,
        field,
        'field ' + field + ' failed privacy/secret scan (kind: ' + kinds.join(', ') + ')',
        'Remove secrets, tokens, or private contact/path data from ' + field + '.',
      );
      return false;
    }
    return true;
  };

  if (!isPlainObject(lesson)) {
    pushErr(codes.SCHEMA, 'lesson', 'lesson must be a JSON object', 'Provide a valid lesson object matching docs/schemas/provenance.v1.schema.json or omit lesson.');
    return { ok: false, errors };
  }

  for (const key of Object.keys(lesson)) {
    if (!LESSON_TOP_KEYS.has(key)) {
      const safeKey = isRedactedKey(key) ? '<redacted-key>' : JSON.stringify(key);
      pushErr(
        codes.SCHEMA,
        'lesson',
        'unknown lesson property ' + safeKey + ' (additionalProperties: false)',
        'Remove unknown keys from lesson (see docs/schemas/provenance.v1.schema.json).',
      );
    }
  }

  // lesson_id
  if (!isValidLessonId(lesson.lesson_id)) {
    pushErr(codes.SCHEMA, 'lesson.lesson_id', 'lesson.lesson_id must be a lowercase slug (1-64 chars matching ^[a-z0-9][a-z0-9-]{0,63}$)', 'Set lesson.lesson_id to a clean lowercase skill slug.');
  } else if (checkSensitive(lesson.lesson_id, 'lesson.lesson_id') && expectedSlug && lesson.lesson_id !== expectedSlug) {
    pushErr(codes.SCHEMA, 'lesson.lesson_id', 'lesson.lesson_id must match the skill slug ' + JSON.stringify(expectedSlug), 'Set lesson.lesson_id to ' + JSON.stringify(expectedSlug) + '.');
  }

  // content_sha256
  if (!isValidSha256Hex(lesson.content_sha256)) {
    pushErr(codes.SCHEMA, 'lesson.content_sha256', 'lesson.content_sha256 must be a 64-character lowercase hex SHA-256 digest', 'Compute lesson.content_sha256 with gskills lesson vet.');
  } else if (expectedContentSha256 && lesson.content_sha256 !== expectedContentSha256) {
    pushErr(codes.SCHEMA, 'lesson.content_sha256', 'lesson.content_sha256 does not match the staged lesson content digest', 'Re-run gskills lesson vet to refresh lesson.content_sha256.');
  }

  // origin_digest (opaque SHA-256 only; never raw repo paths or hostnames)
  if (!isValidSha256Hex(lesson.origin_digest)) {
    pushErr(codes.SCHEMA, 'lesson.origin_digest', 'lesson.origin_digest must be an opaque 64-character lowercase hex SHA-256 digest', 'Store only an opaque SHA-256 digest in lesson.origin_digest, never raw repo paths or hosts.');
  }

  // vetted_by
  if (typeof lesson.vetted_by !== 'string' || !lesson.vetted_by || lesson.vetted_by.length > 128 || /[\r\n]/.test(lesson.vetted_by) || CONTROL_OR_BIDI_RE.test(lesson.vetted_by)) {
    pushErr(codes.SCHEMA, 'lesson.vetted_by', 'lesson.vetted_by must be a single-line string (1-128 chars) without control/bidi characters', 'Set lesson.vetted_by to "human", a canonical model ID, or "human+<model-id>".');
  } else if (checkSensitive(lesson.vetted_by, 'lesson.vetted_by')) {
    const vb = lesson.vetted_by;
    const okAuthor = vb === 'human' || (vb.startsWith('human+') && isCanonicalModelId(vb.slice(6))) || isCanonicalModelId(vb);
    if (!okAuthor) {
      pushErr(codes.SCHEMA, 'lesson.vetted_by', 'lesson.vetted_by must be "human", a canonical model ID, or "human+<model-id>"', 'Use "human", a canonical model ID, or "human+<model-id>".');
    }
  }

  // vetted_at
  const vetDate = checkDateNotFuture(lesson.vetted_at, nowUtc);
  if (!vetDate.ok) {
    pushErr(codes.DATE, 'lesson.vetted_at', 'lesson.vetted_at ' + vetDate.reason, 'Set lesson.vetted_at to a real UTC calendar date YYYY-MM-DD not more than 1 day ahead of UTC today.');
  }

  // source_receipt_sha256 (optional, nullable 64-hex)
  if (lesson.source_receipt_sha256 !== undefined && lesson.source_receipt_sha256 !== null && !isValidSha256Hex(lesson.source_receipt_sha256)) {
    pushErr(codes.SCHEMA, 'lesson.source_receipt_sha256', 'lesson.source_receipt_sha256 must be null or a 64-character lowercase hex SHA-256 digest', 'Set lesson.source_receipt_sha256 to a 64-hex SHA-256 digest, null, or omit it.');
  }

  // invariant & counterexample
  const normProse = {};
  for (const key of ['invariant', 'counterexample']) {
    const val = lesson[key];
    const field = 'lesson.' + key;
    if (typeof val !== 'string' || /[\r\n]/.test(val) || CONTROL_OR_BIDI_RE.test(val)) {
      pushErr(codes.SCHEMA, field, field + ' must be a single-line string (16-512 chars) without control/bidi characters', 'Write a concise single-line ' + key + ' (16-512 chars).');
      continue;
    }
    if (!checkSensitive(val, field)) continue;
    const trimmed = val.trim();
    if (trimmed.length < 16 || trimmed.length > 512) {
      pushErr(codes.SCHEMA, field, field + ' length must be between 16 and 512 characters (got ' + trimmed.length + ')', 'Keep ' + field + ' between 16 and 512 characters.');
      continue;
    }
    normProse[key] = trimmed.replace(/\s+/g, ' ').toLowerCase();
  }
  if (normProse.invariant && normProse.counterexample && normProse.invariant === normProse.counterexample) {
    pushErr(codes.SCHEMA, 'lesson.counterexample', 'lesson.counterexample must be distinct from lesson.invariant', 'State a concrete anti-overblocking or non-applicability counterexample distinct from the invariant.');
  }

  // compatibility
  const compat = lesson.compatibility;
  if (!isPlainObject(compat)) {
    pushErr(codes.SCHEMA, 'lesson.compatibility', 'lesson.compatibility must be a JSON object', 'Provide compatibility: { requires: [...], incompatible_when?: [...] }.');
  } else {
    for (const key of Object.keys(compat)) {
      if (!LESSON_COMPATIBILITY_KEYS.has(key)) {
        const safeKey = isRedactedKey(key) ? '<redacted-key>' : JSON.stringify(key);
        pushErr(codes.SCHEMA, 'lesson.compatibility', 'unknown lesson.compatibility property ' + safeKey + ' (additionalProperties: false)', 'Allowed compatibility keys are requires and incompatible_when.');
      }
    }
    const reqSet = new Set();
    if (!Array.isArray(compat.requires) || compat.requires.length < 1 || compat.requires.length > 16) {
      pushErr(codes.SCHEMA, 'lesson.compatibility.requires', 'lesson.compatibility.requires must be an array of 1-16 unique canonical runtime capability tags', 'Specify at least one capability tag such as ["durable_unique_key"].');
    } else {
      for (let i = 0; i < compat.requires.length; i++) {
        const tag = compat.requires[i];
        const f = 'lesson.compatibility.requires[' + i + ']';
        if (!isValidCapabilityTag(tag)) {
          pushErr(codes.SCHEMA, f, f + ' must match ^[a-z0-9][a-z0-9_-]{1,47}$', 'Use lowercase canonical capability tags (e.g. durable_unique_key, sqlite_wal).');
          continue;
        }
        if (!checkSensitive(tag, f)) continue;
        if (reqSet.has(tag)) {
          pushErr(codes.SCHEMA, f, f + ' duplicates an earlier capability tag', 'Keep compatibility.requires entries unique.');
        }
        reqSet.add(tag);
      }
    }
    if (compat.incompatible_when !== undefined) {
      if (!Array.isArray(compat.incompatible_when) || compat.incompatible_when.length > 16) {
        pushErr(codes.SCHEMA, 'lesson.compatibility.incompatible_when', 'lesson.compatibility.incompatible_when must be an array of 0-16 unique canonical runtime capability tags', 'Specify 0-16 canonical tags or omit incompatible_when.');
      } else {
        const incSet = new Set();
        for (let i = 0; i < compat.incompatible_when.length; i++) {
          const tag = compat.incompatible_when[i];
          const f = 'lesson.compatibility.incompatible_when[' + i + ']';
          if (!isValidCapabilityTag(tag)) {
            pushErr(codes.SCHEMA, f, f + ' must match ^[a-z0-9][a-z0-9_-]{1,47}$', 'Use lowercase canonical capability tags (e.g. stateless_no_storage).');
            continue;
          }
          if (!checkSensitive(tag, f)) continue;
          if (incSet.has(tag)) {
            pushErr(codes.SCHEMA, f, f + ' duplicates an earlier incompatible_when tag', 'Keep compatibility.incompatible_when entries unique.');
          }
          if (reqSet.has(tag)) {
            pushErr(codes.SCHEMA, f, f + ' overlaps lesson.compatibility.requires', 'Keep requires and incompatible_when strictly disjoint.');
          }
          incSet.add(tag);
        }
      }
    }
  }

  // access_scope
  const scope = lesson.access_scope;
  if (!isPlainObject(scope)) {
    pushErr(codes.SCHEMA, 'lesson.access_scope', 'lesson.access_scope must be a JSON object', 'Provide access_scope: { visibility: "private" | "scoped" | "public", ... }.');
  } else {
    for (const key of Object.keys(scope)) {
      if (!LESSON_ACCESS_SCOPE_KEYS.has(key)) {
        const safeKey = isRedactedKey(key) ? '<redacted-key>' : JSON.stringify(key);
        pushErr(codes.SCHEMA, 'lesson.access_scope', 'unknown lesson.access_scope property ' + safeKey + ' (additionalProperties: false)', 'Allowed access_scope keys are visibility, allowed_tenants, and allowed_repos.');
      }
    }
    const vis = scope.visibility;
    const validVis = typeof vis === 'string' && LESSON_VISIBILITIES.includes(vis);
    if (!validVis) {
      pushErr(codes.SCHEMA, 'lesson.access_scope.visibility', 'lesson.access_scope.visibility must be one of: private, scoped, public', 'Set visibility to "private", "scoped", or "public".');
    }

    let tenantsCount = 0;
    if (scope.allowed_tenants !== undefined) {
      if (!Array.isArray(scope.allowed_tenants) || scope.allowed_tenants.length > 32) {
        pushErr(codes.SCHEMA, 'lesson.access_scope.allowed_tenants', 'lesson.access_scope.allowed_tenants must be an array of 0-32 unique tenant IDs', 'Specify valid tenant IDs (^[a-z0-9][a-z0-9._-]{1,63}$).');
      } else {
        const seenTenants = new Set();
        for (let i = 0; i < scope.allowed_tenants.length; i++) {
          const t = scope.allowed_tenants[i];
          const f = 'lesson.access_scope.allowed_tenants[' + i + ']';
          if (!isValidTenantId(t)) {
            pushErr(codes.SCHEMA, f, f + ' must match ^[a-z0-9][a-z0-9._-]{1,63}$', 'Use lowercase tenant IDs such as org-alpha.');
            continue;
          }
          if (!checkSensitive(t, f)) continue;
          if (seenTenants.has(t)) {
            pushErr(codes.SCHEMA, f, f + ' duplicates an earlier tenant ID', 'Keep allowed_tenants unique.');
          }
          seenTenants.add(t);
        }
        tenantsCount = scope.allowed_tenants.length;
      }
    }

    let reposCount = 0;
    if (scope.allowed_repos !== undefined) {
      if (!Array.isArray(scope.allowed_repos) || scope.allowed_repos.length > 64) {
        pushErr(codes.SCHEMA, 'lesson.access_scope.allowed_repos', 'lesson.access_scope.allowed_repos must be an array of 0-64 unique repo IDs', 'Specify valid lowercase repo IDs or omit allowed_repos.');
      } else {
        const seenRepos = new Set();
        for (let i = 0; i < scope.allowed_repos.length; i++) {
          const r = scope.allowed_repos[i];
          const f = 'lesson.access_scope.allowed_repos[' + i + ']';
          if (!isValidRepoId(r)) {
            pushErr(codes.SCHEMA, f, f + ' must be a valid lowercase repo ID without traversal segments', 'Use clean lowercase repo IDs such as repo-shipping or org-alpha/repo-shipping.');
            continue;
          }
          if (!checkSensitive(r, f)) continue;
          if (seenRepos.has(r)) {
            pushErr(codes.SCHEMA, f, f + ' duplicates an earlier repo ID', 'Keep allowed_repos unique.');
          }
          seenRepos.add(r);
        }
        reposCount = scope.allowed_repos.length;
      }
    }

    if (validVis && vis === 'scoped' && tenantsCount === 0) {
      pushErr(codes.SCHEMA, 'lesson.access_scope.allowed_tenants', 'visibility "scoped" requires at least one entry in access_scope.allowed_tenants', 'Pass --allow-tenant <tenant-id> or set visibility to "private" or "public".');
    }
    if (validVis && vis === 'public' && (tenantsCount > 0 || reposCount > 0)) {
      pushErr(codes.SCHEMA, 'lesson.access_scope', 'visibility "public" cannot declare allowed_tenants or allowed_repos', 'Remove allowed_tenants/allowed_repos for public lessons, or set visibility to "scoped".');
    }
  }

  return { ok: errors.length === 0, errors };
}
