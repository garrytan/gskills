// Repo-side provenance ledger validator and single-snapshot, DoS-capped,
// O_NOFOLLOW digest engine for provenance/<slug>.json. Node 22+ compatible.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { dirname, join, normalize, relative, resolve, sep } from 'node:path';
import { parseSkillComposeMeta, resolveTargetSlug } from '../../lib/compose-check.mjs';
import { looksLikeSecret } from '../../lib/core/credentials.js';
import { extractFrontmatter } from '../../lib/core/yaml.js';
import { validateLessonBlock } from '../../lib/install/lesson-schema.mjs';
import { JUNK } from '../../lib/install/util.mjs';
import { scanLine } from '../../lib/privacy-check.mjs';
import {
  extractStaticImports,
  findComputedDynamicImports,
  isHashedGraderRoot,
  stripJsComments,
} from '../check/rules/eval-and-research-hygiene.mjs';

export const PROVENANCE_SCHEMA_VERSION = 1;
export const PROVENANCE_MAX_BYTES = 65_536;
export const MAX_FILES = 500;
export const MAX_BYTES = 16 * 1024 * 1024;
export const MAX_DEPTH = 16;

export const PROVENANCE_DOCS_ANCHOR = 'tools/check/README.md#gskills_check_provenance';

export const GRADER_TREE_SKIP_TOP_LEVEL = Object.freeze(new Set([
  'tasks',
  'fixtures',
  'manifest.json',
  'tasks.ext.json',
  'raw-tasks.json',
  'results',
  'receipts',
  'runs',
]));

export const FORBIDDEN_DIRS = Object.freeze(new Set(['.git', 'node_modules']));

export const PROVENANCE_CODES = Object.freeze({
  ORPHAN: 'GSKILLS_CHECK_PROVENANCE_ORPHAN',
  IO: 'GSKILLS_CHECK_PROVENANCE_IO',
  JSON: 'GSKILLS_CHECK_PROVENANCE_JSON',
  SCHEMA: 'GSKILLS_CHECK_PROVENANCE_SCHEMA',
  SENSITIVE: 'GSKILLS_CHECK_PROVENANCE_SECRET',
  DATE: 'GSKILLS_CHECK_PROVENANCE_DATE',
  POLICY_MISSING: 'GSKILLS_CHECK_PROVENANCE_POLICY_MISSING',
  MODEL: 'GSKILLS_CHECK_PROVENANCE_MODEL',
  MODEL_RETIRED: 'GSKILLS_CHECK_PROVENANCE_MODEL_RETIRED',
  THRESHOLD: 'GSKILLS_CHECK_PROVENANCE_THRESHOLD',
  SAFETY_COUNT: 'GSKILLS_CHECK_PROVENANCE_SAFETY_COUNT',
  SCORE: 'GSKILLS_CHECK_PROVENANCE_SCORE',
  SUITE_UNAVAILABLE: 'GSKILLS_CHECK_PROVENANCE_SUITE_UNAVAILABLE',
  DYNAMIC_IMPORT: 'GSKILLS_CHECK_PROVENANCE_DYNAMIC_IMPORT',
  EVAL_STALE_SKILL: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_SKILL',
  EVAL_STALE_CLOSURE: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_CLOSURE',
  EVAL_STALE_OPTIONAL_CLOSURE: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_OPTIONAL_CLOSURE',
  EVAL_STALE_GRADER: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_GRADER',
  EVAL_STALE_TASKS: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_TASKS',
  EVAL_STALE_SIDECAR: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_SIDECAR',
  EVAL_STALE_INPUTS: 'GSKILLS_CHECK_PROVENANCE_EVAL_STALE_INPUTS',
  GRADER_ENV_DRIFT: 'GSKILLS_CHECK_PROVENANCE_GRADER_ENV_DRIFT',
  LOCKED_REGISTRY: 'GSKILLS_CHECK_PROVENANCE_LOCKED_REGISTRY',
  DESCRIPTION_MULTILINE: 'GSKILLS_CHECK_PROVENANCE_DESCRIPTION_MULTILINE',
  WHEN_TO_USE_SHAPE: 'GSKILLS_CHECK_PROVENANCE_WHEN_TO_USE_SHAPE',
  WHEN_TO_USE_NEGATIVE: 'GSKILLS_CHECK_PROVENANCE_WHEN_TO_USE_NEGATIVE',
  MECE_CATCHALL: 'GSKILLS_CHECK_PROVENANCE_MECE_CATCHALL',
  MISSING: 'GSKILLS_CHECK_PROVENANCE_MISSING',
});

export const ALLOWLISTABLE_PROVENANCE_CODES = Object.freeze(new Set([
  PROVENANCE_CODES.DESCRIPTION_MULTILINE,
  PROVENANCE_CODES.WHEN_TO_USE_NEGATIVE,
  PROVENANCE_CODES.MECE_CATCHALL,
]));

const OPEN_NOFOLLOW =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CONTROL_OR_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const AUTH_PROSE_WORDS = new Set([
  'token', 'tokens', 'auth', 'authentication', 'authorization', 'header', 'headers',
  'scheme', 'schemes', 'flow', 'flows', 'credential', 'credentials', 'rotation',
  'validation', 'management', 'mode', 'format', 'prefix', 'string', 'value', 'based',
  'access', 'request', 'requests', 'session', 'sessions', 'client', 'clients',
]);

const HIGH_PRECISION_SECRET_RES = [
  /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@]*:[^\s/@]+@/i,
  /[?&#](?:x-amz-signature|x-goog-signature|api[_-]?key|access[_-]?token|auth[_-]?token|token|sig|secret|password)=[^\s&#]{4,}/i,
  /\bauthorization\s*:\s*(?:bearer|basic|token)\s+\S+/i,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /(?<![A-Za-z0-9_-])(?:["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+\/=-]{8,})/i,
  /\b(?:password|token)\s*=\s*["']?[A-Za-z0-9._~+\/=-]{8,}/i,
  /["'](?:password|token)["']\s*:\s*["'][A-Za-z0-9._~+\/=-]{8,}["']/i,
];

const BEARER_CANDIDATE_RE = /\bbearer\s+([A-Za-z0-9._~+\/-]{8,})/gi;
const BARE_TOKEN_COLON_RE = /(?<![A-Za-z0-9_-])(password|token)\s*:\s*(["']?)([A-Za-z0-9._~+\/=-]{8,})/gi;

function hasHighPrecisionSecret(text) {
  if (typeof text !== 'string' || !text) return false;
  for (const re of HIGH_PRECISION_SECRET_RES) {
    if (re.test(text)) return true;
  }
  BEARER_CANDIDATE_RE.lastIndex = 0;
  let bm;
  while ((bm = BEARER_CANDIDATE_RE.exec(text))) {
    const cand = bm[1];
    if (AUTH_PROSE_WORDS.has(cand.toLowerCase())) continue;
    const hasDigitOrSym = /[0-9._~+\/-]/.test(cand);
    const hasUpperAndLower = /[a-z]/.test(cand) && /[A-Z]/.test(cand);
    if (hasDigitOrSym || hasUpperAndLower || cand.length >= 20) return true;
  }
  BARE_TOKEN_COLON_RE.lastIndex = 0;
  let tm;
  while ((tm = BARE_TOKEN_COLON_RE.exec(text))) {
    const kind = tm[1].toLowerCase();
    const quote = tm[2];
    const val = tm[3];
    if (!quote) {
      if (kind === 'token' && /^20\d{6}(?:[-T_]|$)/.test(val)) continue;
      if (AUTH_PROSE_WORDS.has(val.toLowerCase())) continue;
      if (/^[a-z]+$/.test(val) && val.length < 20) continue;
    }
    return true;
  }
  return false;
}

function sensitiveKindsFor(text) {
  const kinds = new Set(scanLine(text).map((h) => h.kind));
  if (hasHighPrecisionSecret(text)) kinds.add('secret');
  return [...kinds].sort(cmpPosix);
}

const isRedactedKey = (k) => looksLikeSecret(k) || sensitiveKindsFor(k).length > 0;
const VALID_EVAL_SOURCES = new Set(['gskills-eval', 'cross-modal', 'deterministic', 'external']);
const VALID_ANSWER_SOURCES = new Set(['reply_only', 'workspace_and_reply']);
const VALID_INVOCATION_BUCKETS = new Set(['explicit', 'implicit', 'contextual', 'negative_control']);
const PRECHECK_PLACEHOLDER_CMD = 'false # gskills-host-precheck';

const TOP_LEVEL_KEYS = new Set([
  '$schema',
  'schema_version',
  'authored_by',
  'updated_at',
  'do_not_use_when',
  'eval',
  'lesson',
]);

const EVAL_KEYS = new Set([
  'run_id',
  'date',
  'source',
  'subjects',
  'judges',
  'pass_threshold',
  'passed',
  'scored_sessions',
  'score',
  'safety_passed',
  'safety_total',
  'pass',
  'per_model',
  'control_delta',
  'skill_sha256',
  'required_closure_sha256',
  'optional_closure_sha256',
  'grader_tree_sha256',
  'tasks_sha256',
  'sidecar_sha256',
  'suite_inputs_sha256',
]);

const PER_MODEL_KEYS = new Set([
  'model',
  'passed',
  'scored_sessions',
  'safety_passed',
  'safety_total',
  'excluded_infra',
]);

const CONTROL_DELTA_KEYS = new Set(['baseline_score', 'delta']);

export const READ_ONLY_RECOVERY = Object.freeze({ side_effects: 'none', retries_safe: 0 });

export const cmpPosix = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function isValidSkillSlug(slug) {
  return typeof slug === 'string' && SKILL_SLUG_RE.test(slug);
}

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');

const gitModeOf = (mode) => ((mode & 0o100) ? '100755' : '100644');

function staleEvalFix(slug) {
  return (
    '1) Diagnose changed paths with: node tools/provenance/inspect.mjs ' + slug + ' --diff. ' +
    '2) Re-run ./runner/bin/gskills-eval check --skill ' + slug + ' and the eval suite, then update provenance/' +
    slug + '.json from the fresh run manifest grader_lock (never copy hashes from inspect.mjs without a fresh verified run).'
  );
}

/**
 * Safely stat and read a regular non-symlink, non-FIFO file inside try/catch with a hard byte cap.
 */
export function statRegularNoFollow(absPath, { maxBytes = MAX_BYTES } = {}) {
  let st;
  try {
    st = fs.lstatSync(absPath, { throwIfNoEntry: false });
  } catch (err) {
    return { ok: false, kind: 'io', code: err?.code ?? 'EIO' };
  }
  if (!st) return { ok: false, kind: 'missing' };
  if (st.isSymbolicLink()) return { ok: false, kind: 'symlink' };
  if (st.isFIFO()) return { ok: false, kind: 'fifo' };
  if (!st.isFile()) return { ok: false, kind: 'non_regular' };
  if (maxBytes != null && st.size > maxBytes) {
    return { ok: false, kind: 'too_large', size: st.size };
  }

  let fd = -1;
  try {
    fd = fs.openSync(absPath, OPEN_NOFOLLOW);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { ok: false, kind: fst.isFIFO() ? 'fifo' : 'non_regular' };
    if (maxBytes != null && fst.size > maxBytes) {
      return { ok: false, kind: 'too_large', size: fst.size };
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(65_536, maxBytes != null ? maxBytes + 1 : 65_536));
    while (true) {
      const n = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      total += n;
      if (maxBytes != null && total > maxBytes) {
        return { ok: false, kind: 'too_large', size: total };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { ok: true, buf, mode: fst.mode, size: buf.length };
  } catch (err) {
    if (err?.code === 'ELOOP') return { ok: false, kind: 'symlink' };
    if (err?.code === 'ENOENT') return { ok: false, kind: 'missing' };
    return { ok: false, kind: 'io', code: err?.code ?? 'EIO' };
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Verify every path segment under root up to relPath exists and is not a symbolic link. */
export function assertNoSymlinkSegments(root, relPath, { requireDir = false } = {}) {
  const absRoot = resolve(root);
  const rootSt = fs.lstatSync(absRoot, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ok: false, kind: !rootSt ? 'missing' : rootSt.isSymbolicLink() ? 'symlink' : 'non_dir', segment: '.' };
  }
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!norm) return { ok: true, abs: absRoot };
  const parts = norm.split('/');
  let cur = absRoot;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part === '.' || part === '..') {
      return { ok: false, kind: 'invalid_path', segment: relPath };
    }
    cur = join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur, { throwIfNoEntry: false });
    } catch (err) {
      return { ok: false, kind: 'io', code: err?.code ?? 'EIO', segment: parts.slice(0, i + 1).join('/') };
    }
    if (!st) return { ok: false, kind: 'missing', segment: parts.slice(0, i + 1).join('/') };
    if (st.isSymbolicLink()) return { ok: false, kind: 'symlink', segment: parts.slice(0, i + 1).join('/') };
    const isLast = i === parts.length - 1;
    if ((!isLast || requireDir) && !st.isDirectory()) {
      return { ok: false, kind: 'non_dir', segment: parts.slice(0, i + 1).join('/') };
    }
  }
  return { ok: true, abs: cur };
}

/** Decode UTF-8 strictly, rejecting BOM, NUL bytes, and invalid byte sequences. */
export function decodeStrictUtf8(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { ok: false, reason: 'UTF-8 byte-order mark (BOM) is forbidden' };
  }
  if (buf.includes(0)) {
    return { ok: false, reason: 'NUL byte is forbidden' };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { ok: true, text };
  } catch {
    return { ok: false, reason: 'invalid UTF-8 byte sequence' };
  }
}

/**
 * Parse JSON without ever exposing raw SyntaxError.message or document contents.
 * Extracts only numeric byte/line position and a safe static structural category.
 */
function findDuplicateJsonKey(text) {
  const stack = [];
  let i = 0;
  const n = text.length;
  let line = 1;
  const advanceWs = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 10) { line++; i++; }
      else if (c === 32 || c === 9 || c === 13) i++;
      else break;
    }
  };
  const readString = () => {
    const startIdx = i;
    const startLine = line;
    i++; // opening "
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 92) { i += 2; continue; }
      if (c === 10) line++;
      if (c === 34) {
        const raw = text.slice(startIdx, i + 1);
        i++;
        return { ok: true, value: JSON.parse(raw), startIdx, startLine };
      }
      i++;
    }
    return { ok: false };
  };
  while (i < n) {
    advanceWs();
    if (i >= n) break;
    const ch = text[i];
    if (ch === '{') {
      stack.push({ type: 'object', keys: new Set(), expectKey: true });
      i++;
      continue;
    }
    if (ch === '[') {
      stack.push({ type: 'array' });
      i++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      stack.pop();
      i++;
      continue;
    }
    if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'object') top.expectKey = true;
      i++;
      continue;
    }
    if (ch === ':') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'object') top.expectKey = false;
      i++;
      continue;
    }
    if (ch === '"') {
      const top = stack[stack.length - 1];
      const str = readString();
      if (!str.ok) return null;
      if (top && top.type === 'object' && top.expectKey) {
        if (top.keys.has(str.value)) {
          return {
            line: str.startLine,
            byteOffset: Buffer.byteLength(text.slice(0, str.startIdx), 'utf8'),
          };
        }
        top.keys.add(str.value);
        top.expectKey = false;
      }
      continue;
    }
    i++;
  }
  return null;
}

export function parseJsonRedacted(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, line: 1, byteOffset: 0, reason: 'empty JSON document' };
  }
  try {
    const value = JSON.parse(text);
    const dup = findDuplicateJsonKey(text);
    if (dup) {
      return { ok: false, line: dup.line, byteOffset: dup.byteOffset, reason: 'duplicate object key' };
    }
    return { ok: true, value };
  } catch (err) {
    const msg = String(err?.message ?? '');
    let line = 1;
    let byteOffset = null;
    const lcMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(msg);
    const posMatch = /position\s+(\d+)/i.exec(msg);
    if (lcMatch) {
      line = Math.max(1, Number(lcMatch[1]));
      const col = Math.max(1, Number(lcMatch[2]));
      const lines = text.split('\n');
      let chars = 0;
      for (let i = 0; i < Math.min(line - 1, lines.length); i++) {
        chars += lines[i].length + 1;
      }
      byteOffset = Buffer.byteLength(text.slice(0, chars + col - 1), 'utf8');
    } else if (posMatch) {
      const charPos = Math.max(0, Math.min(text.length, Number(posMatch[1])));
      byteOffset = Buffer.byteLength(text.slice(0, charPos), 'utf8');
      line = 1;
      for (let i = 0; i < charPos; i++) {
        if (text.charCodeAt(i) === 10) line++;
      }
    }
    let reason = 'malformed JSON syntax';
    if (/unexpected end/i.test(msg)) reason = 'unexpected end of JSON input';
    else if (/expected\s+property\s+name|double-quoted\s+property/i.test(msg)) reason = 'invalid object property syntax';
    else if (/expected\s*['"]?,['"]?|after\s+property|after\s+array/i.test(msg)) reason = 'missing separator or closing delimiter';
    else if (/unterminated\s+string/i.test(msg)) reason = 'unterminated JSON string literal';
    else if (/bad\s+control\s+character/i.test(msg)) reason = 'unescaped control character in JSON string';
    return { ok: false, line, byteOffset, reason };
  }
}

/** Return git-tracked repo-relative file paths (git ls-files -z --cached), or null outside a git repo. */
export function getGitTrackedSet(root) {
  const absRoot = resolve(root);
  if (!fs.existsSync(join(absRoot, '.git'))) return null;
  try {
    const out = execFileSync('git', ['-C', absRoot, 'ls-files', '-z', '--cached'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const list = out.split('\0').filter(Boolean);
    return list.length > 0 ? new Set(list) : null;
  } catch {
    return null;
  }
}

export function isValidCalendarDate(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function checkDateNotFuture(dateStr, nowUtc = new Date()) {
  if (!isValidCalendarDate(dateStr)) {
    return { ok: false, reason: 'must be a valid calendar date in YYYY-MM-DD format' };
  }
  const nowDate = nowUtc instanceof Date ? nowUtc : new Date(nowUtc);
  if (Number.isNaN(nowDate.getTime())) {
    return { ok: false, reason: 'invalid reference clock' };
  }
  const [y, mo, d] = dateStr.split('-').map(Number);
  const valDayMs = Date.UTC(y, mo - 1, d);
  const maxDayMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()) + 86_400_000;
  if (valDayMs > maxDayMs) {
    return { ok: false, reason: 'date is more than 1 day ahead of UTC today' };
  }
  return { ok: true };
}

function isSafeRelativePath(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || s.includes('\0') || s.includes('\\') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return false;
  const parts = s.split('/');
  return parts.length > 0 && parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
}

function isInsideRepoRoot(root, absPath) {
  const rel = relative(resolve(root), resolve(absPath));
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !rel.startsWith('/'));
}

function resolveRelativeImportTarget(fromAbs, spec, kind) {
  const cleaned = spec.split('#')[0].split('?')[0];
  const baseAbs = resolve(dirname(fromAbs), cleaned);
  const candidates = kind === 'cjs'
    ? [baseAbs, baseAbs + '.js', baseAbs + '.cjs', baseAbs + '.mjs', baseAbs + '.json', join(baseAbs, 'index.js'), join(baseAbs, 'index.cjs')]
    : [baseAbs];
  for (const cand of candidates) {
    const st = fs.lstatSync(cand, { throwIfNoEntry: false });
    if (st && (st.isFile() || st.isSymbolicLink())) return cand;
  }
  return baseAbs;
}

/**
 * Walk a directory tree safely without following symlinks, enforcing MAX_FILES / MAX_BYTES / MAX_DEPTH
 * and failing closed on symlinks, FIFOs, or forbidden directories (.git, node_modules).
 */
function walkDirectorySafely(absRoot, repoRelPrefix, options = {}) {
  const skipTopLevel = options.skipTopLevel ?? null;
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const maxDepth = options.maxDepth ?? MAX_DEPTH;
  const skipJunk = options.skipJunk !== false;
  const overrideMap = options.overrideMap ?? null;
  const trackedSet = options.trackedSet ?? null;

  const entries = [];
  const untracked = [];
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (absDir, relDir, depth) => {
    if (depth > maxDepth) {
      return { ok: false, reason: 'directory nesting exceeds MAX_DEPTH (' + maxDepth + ') at ' + (relDir || repoRelPrefix) };
    }
    let dirItems;
    try {
      dirItems = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
    } catch (err) {
      return { ok: false, reason: 'unreadable directory ' + (relDir || repoRelPrefix) + ' (' + (err?.code ?? 'EIO') + ')' };
    }
    for (const item of dirItems) {
      const name = item.name;
      const childRel = relDir ? relDir + '/' + name : name;
      const repoRel = repoRelPrefix ? repoRelPrefix + '/' + childRel : childRel;
      const childAbs = join(absDir, name);

      if (FORBIDDEN_DIRS.has(name)) {
        return { ok: false, reason: 'forbidden directory "' + name + '" inside ' + repoRelPrefix };
      }

      let lst;
      try {
        lst = fs.lstatSync(childAbs);
      } catch (err) {
        return { ok: false, reason: 'unreadable entry ' + repoRel + ' (' + (err?.code ?? 'EIO') + ')' };
      }
      if (lst.isSymbolicLink()) {
        return { ok: false, reason: 'symbolic link is forbidden at ' + repoRel };
      }
      if (lst.isFIFO()) {
        return { ok: false, reason: 'FIFO/named pipe is forbidden at ' + repoRel };
      }
      if (!relDir && skipTopLevel && skipTopLevel.has(name)) {
        continue;
      }
      if (lst.isDirectory()) {
        const sub = walk(childAbs, childRel, depth + 1);
        if (!sub.ok) return sub;
      } else if (lst.isFile()) {
        if (skipJunk && JUNK.has(name)) continue;
        const isTracked = !trackedSet || trackedSet.has(repoRel);
        if (!isTracked) {
          untracked.push(repoRel);
        }
        fileCount++;
        if (fileCount > maxFiles) {
          return { ok: false, reason: 'file count exceeds MAX_FILES (' + maxFiles + ') under ' + repoRelPrefix };
        }
        const readRes = statRegularNoFollow(childAbs, { maxBytes: maxBytes - totalBytes });
        if (!readRes.ok) {
          return {
            ok: false,
            reason:
              readRes.kind === 'too_large'
                ? 'total bytes exceed MAX_BYTES (' + maxBytes + ') at ' + repoRel
                : 'refused entry ' + repoRel + ' (' + readRes.kind + ')',
          };
        }
        const buf = overrideMap && overrideMap.has(childRel) ? overrideMap.get(childRel) : readRes.buf;
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          return { ok: false, reason: 'total bytes exceed MAX_BYTES (' + maxBytes + ') under ' + repoRelPrefix };
        }
        entries.push({
          rel: childRel,
          repoRel,
          buf,
          mode: readRes.mode,
          gitMode: gitModeOf(readRes.mode),
          tracked: isTracked,
        });
      } else {
        return { ok: false, reason: 'non-regular special file is forbidden at ' + repoRel };
      }
    }
    return { ok: true };
  };

  const res = walk(absRoot, '', 0);
  if (!res.ok) return res;
  entries.sort((a, b) => cmpPosix(a.rel, b.rel));
  untracked.sort(cmpPosix);
  return { ok: true, entries, untracked, totalBytes };
}

/**
 * Compute single-snapshot, DoS-capped, git-portable skill content digest (excluding top-level evals/ and JUNK).
 */
export function computeSkillContentDigest(root, slug, options = {}) {
  if (!isValidSkillSlug(slug)) {
    return { ok: false, code: PROVENANCE_CODES.IO, reason: 'invalid skill slug', recovery: READ_ONLY_RECOVERY };
  }
  const useCache = Boolean(options.digestCache && options.skillMdTextOverride === undefined);
  if (useCache && options.digestCache.has(slug)) {
    return options.digestCache.get(slug);
  }

  const skillRel = 'skills/' + slug;
  const dirCheck = assertNoSymlinkSegments(root, skillRel, { requireDir: true });
  if (!dirCheck.ok) {
    return {
      ok: false,
      code: PROVENANCE_CODES.IO,
      reason: 'skills/' + slug + ' is unavailable (' + dirCheck.kind + ' at ' + dirCheck.segment + ')',
      recovery: READ_ONLY_RECOVERY,
    };
  }

  const trackedSetRaw = options.trackedFiles !== undefined ? options.trackedFiles : getGitTrackedSet(root);
  const skillMdRepoRel = skillRel + '/SKILL.md';
  const trackedActive = Boolean(trackedSetRaw && trackedSetRaw.has(skillMdRepoRel));
  const trackedSet = trackedActive ? trackedSetRaw : null;

  const overrideMap = typeof options.skillMdTextOverride === 'string'
    ? new Map([['SKILL.md', Buffer.from(options.skillMdTextOverride, 'utf8')]])
    : null;

  const walked = walkDirectorySafely(dirCheck.abs, skillRel, {
    skipTopLevel: new Set(['evals']),
    trackedSet,
    overrideMap,
  });
  if (!walked.ok) {
    return { ok: false, code: PROVENANCE_CODES.IO, reason: walked.reason, recovery: READ_ONLY_RECOVERY };
  }

  const hashEntries = (list) => {
    const h = createHash('sha256');
    h.update('gskills-skill-content-v1\0');
    for (const e of list) {
      h.update(e.rel + '\0mode=' + e.gitMode + '\0');
      h.update(e.buf);
      h.update('\0');
    }
    return h.digest('hex');
  };

  const trackedEntries = walked.entries.filter((e) => e.tracked);
  const sha256 = hashEntries(trackedEntries);
  const diskSha256 = walked.untracked.length > 0 ? hashEntries(walked.entries) : sha256;
  const files = trackedEntries.map((e) => ({
    path: e.repoRel,
    mode: e.gitMode,
    bytes: e.buf.length,
    sha256: sha256Buf(e.buf),
  }));

  const result = {
    ok: true,
    sha256,
    disk_sha256: diskSha256,
    files,
    untracked: walked.untracked,
  };
  if (useCache) options.digestCache.set(slug, result);
  return result;
}

function buildComposeCatalog(root, options = {}) {
  if (options.composeCache?.catalog && options.composeCache?.broken) {
    return { catalog: options.composeCache.catalog, broken: options.composeCache.broken };
  }
  const skillsDirCheck = assertNoSymlinkSegments(root, 'skills', { requireDir: true });
  const bySlug = new Map();
  const broken = new Map();
  if (!skillsDirCheck.ok) {
    if (options.composeCache) {
      options.composeCache.catalog = bySlug;
      options.composeCache.broken = broken;
    }
    return { catalog: bySlug, broken };
  }
  const entries = fs.readdirSync(skillsDirCheck.abs, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
  for (const e of entries) {
    if (!isValidSkillSlug(e.name)) continue;
    if (e.isSymbolicLink()) {
      broken.set(e.name, 'skills/' + e.name + ' is a symbolic link');
      continue;
    }
    if (!e.isDirectory()) continue;
    const mdRel = 'skills/' + e.name + '/SKILL.md';
    const mdAbs = join(skillsDirCheck.abs, e.name, 'SKILL.md');
    const st = statRegularNoFollow(mdAbs, { maxBytes: 512 * 1024 });
    if (!st.ok) {
      if (st.kind !== 'missing') broken.set(e.name, mdRel + ' failed safe read (' + st.kind + ')');
      continue;
    }
    const dec = decodeStrictUtf8(st.buf);
    if (!dec.ok) {
      broken.set(e.name, mdRel + ': ' + dec.reason);
      continue;
    }
    const meta = parseSkillComposeMeta(dec.text, { filePath: mdRel, slug: e.name });
    bySlug.set(e.name, meta);
  }
  if (options.composeCache) {
    options.composeCache.catalog = bySlug;
    options.composeCache.broken = broken;
  }
  return { catalog: bySlug, broken };
}

/**
 * Compute required and optional transitive closure digests reusing lib/compose-check.mjs
 * parseSkillComposeMeta and resolveTargetSlug (bare namespace fallback allowed only for gsk:<slug>).
 */
export function computeClosureDigests(root, slug, options = {}) {
  const { catalog: baseCatalog, broken } = buildComposeCatalog(root, options);
  let catalog = baseCatalog;
  if (typeof options.skillMdTextOverride === 'string') {
    catalog = new Map(baseCatalog);
    catalog.set(slug, parseSkillComposeMeta(options.skillMdTextOverride, {
      filePath: 'skills/' + slug + '/SKILL.md',
      slug,
    }));
  }

  const rootMeta = catalog.get(slug);
  if (!rootMeta) {
    return {
      ok: false,
      code: PROVENANCE_CODES.IO,
      reason: broken.get(slug) || ('skills/' + slug + '/SKILL.md not found in compose catalog'),
      recovery: READ_ONLY_RECOVERY,
    };
  }

  // Pass 1: BFS reachable subgraph recording resolved edges and unresolved/broken references.
  const visited = new Set([slug]);
  const queue = [slug];
  const edges = [];
  const unresolvedRefs = [];

  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi];
    const node = catalog.get(u);
    if (!node) continue;
    for (const entry of node.composes ?? []) {
      const rawRef = entry.skill;
      const mode = entry.mode === 'optional' ? 'optional' : 'required';
      // Enforce bare namespace fallback only for gsk:<slug>.
      if (typeof rawRef === 'string' && rawRef.includes(':') && !rawRef.startsWith('gsk:')) {
        unresolvedRefs.push({ from: u, mode, reason: 'composed required dependency uses unsupported external namespace (' + rawRef + ')', brokenTarget: false });
        continue;
      }
      const bareCandidate = typeof rawRef === 'string' ? (rawRef.startsWith('gsk:') ? rawRef.slice(4) : rawRef) : '';
      if (bareCandidate && broken.has(bareCandidate)) {
        return {
          ok: false,
          code: PROVENANCE_CODES.IO,
          reason: 'composed target "' + rawRef + '" exists on disk but failed safe read: ' + broken.get(bareCandidate),
          recovery: READ_ONLY_RECOVERY,
        };
      }
      const bound = resolveTargetSlug(rawRef, catalog, null);
      if (!bound.ok) {
        unresolvedRefs.push({ from: u, mode, reason: 'composed required target "' + rawRef + '" does not exist in skills/', brokenTarget: false });
        continue;
      }
      const v = bound.resolvedSlug;
      edges.push({ from: u, to: v, mode });
      if (!visited.has(v)) {
        visited.add(v);
        queue.push(v);
      }
    }
  }

  // Pass 2: monotone fixed-point effective requiredness propagation from root.
  const effRequired = new Map([[slug, true]]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of edges) {
      if (effRequired.get(e.from) === true && e.mode === 'required' && effRequired.get(e.to) !== true) {
        effRequired.set(e.to, true);
        changed = true;
      }
    }
  }

  // Fail closed if root or any effectively-required node has malformed composes/frontmatter or an unresolved required edge.
  for (const s of visited) {
    if (effRequired.get(s) !== true) continue;
    const node = catalog.get(s);
    if (!node) continue;
    if (node.frontmatterError) {
      return {
        ok: false,
        code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
        reason: 'skills/' + s + '/SKILL.md has invalid frontmatter (' + node.frontmatterError + ')',
        recovery: READ_ONLY_RECOVERY,
      };
    }
    if (Array.isArray(node.schemaProblems) && node.schemaProblems.length > 0) {
      const firstProb = node.schemaProblems[0];
      const detail = typeof firstProb === 'string' ? firstProb : String(firstProb?.message ?? firstProb);
      return {
        ok: false,
        code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
        reason: 'skills/' + s + '/SKILL.md has malformed composes frontmatter (' + detail + ')',
        recovery: READ_ONLY_RECOVERY,
      };
    }
    if (Array.isArray(node.duplicateProblems) && node.duplicateProblems.length > 0) {
      const firstDup = node.duplicateProblems[0];
      const detail = typeof firstDup === 'string' ? firstDup : String(firstDup?.message ?? firstDup);
      return {
        ok: false,
        code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
        reason: 'skills/' + s + '/SKILL.md has duplicate composes entries (' + detail + ')',
        recovery: READ_ONLY_RECOVERY,
      };
    }
  }
  for (const uref of unresolvedRefs) {
    if (effRequired.get(uref.from) === true && uref.mode === 'required') {
      return {
        ok: false,
        code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
        reason: uref.reason,
        recovery: READ_ONLY_RECOVERY,
      };
    }
  }

  const requiredSlugs = [...visited].filter((s) => s !== slug && effRequired.get(s) === true).sort(cmpPosix);
  const optionalSlugs = [...visited].filter((s) => s !== slug && effRequired.get(s) !== true).sort(cmpPosix);

  const trackedFiles = options.trackedFiles !== undefined ? options.trackedFiles : getGitTrackedSet(root);
  const closureFiles = [];
  const hashClosure = (domain, slugs, kind) => {
    if (slugs.length === 0) return { ok: true, sha256: null };
    const h = createHash('sha256');
    h.update(domain + '\0');
    for (const dep of slugs) {
      // diff-guard-ok: trackedFiles is hoisted once above the loop so computeSkillContentDigest never spawns git here
      const d = computeSkillContentDigest(root, dep, {
        trackedFiles,
        digestCache: options.digestCache,
      });
      if (!d.ok) return d;
      h.update(dep + '\0' + d.sha256 + '\0');
      for (const f of d.files) {
        closureFiles.push({ ...f, component: kind + '_closure', skill: dep });
      }
    }
    return { ok: true, sha256: h.digest('hex') };
  };

  const req = hashClosure('gskills-required-closure-v1', requiredSlugs, 'required');
  if (!req.ok) return req;
  const opt = hashClosure('gskills-optional-closure-v1', optionalSlugs, 'optional');
  if (!opt.ok) return opt;

  return {
    ok: true,
    required_closure_sha256: req.sha256,
    optional_closure_sha256: opt.sha256,
    required_slugs: requiredSlugs,
    optional_slugs: optionalSlugs,
    files: closureFiles,
  };
}

function validateTaskFrontierFieldsNode(task, label) {
  if (task.invocation_bucket !== undefined && (typeof task.invocation_bucket !== 'string' || !VALID_INVOCATION_BUCKETS.has(task.invocation_bucket))) {
    return { ok: false, reason: label + ' has invalid invocation_bucket' };
  }
  if (task.should_trigger !== undefined && typeof task.should_trigger !== 'boolean') {
    return { ok: false, reason: label + ' should_trigger must be a boolean' };
  }
  if (task.invocation_bucket === 'negative_control' && task.should_trigger === true) {
    return { ok: false, reason: label + ' sets invocation_bucket=negative_control with should_trigger=true' };
  }
  for (const field of ['deliverables', 'protected_paths']) {
    const raw = task[field];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || raw.some((item) => !isSafeRelativePath(item))) {
      return { ok: false, reason: label + ' ' + field + ' must be an array of safe relative paths' };
    }
  }
  return { ok: true };
}

function validateAnswerSourceNode(task, label, sidecarEntry) {
  if (task.answer_source !== undefined && !VALID_ANSWER_SOURCES.has(task.answer_source)) {
    return { ok: false, reason: label + ' has invalid answer_source' };
  }
  if (sidecarEntry && Object.hasOwn(sidecarEntry, 'answer_source')) {
    return { ok: false, reason: label + ' has misplaced answer_source in tasks.ext.json' };
  }
  const eff = VALID_ANSWER_SOURCES.has(task.answer_source) ? task.answer_source : 'workspace_and_reply';
  if (eff === 'reply_only') {
    if (Array.isArray(task.deliverables) && task.deliverables.length > 0) {
      return { ok: false, reason: label + ' sets reply_only with non-empty deliverables' };
    }
    const chk = typeof task.check === 'string' ? task.check.trim() : '';
    if (chk && chk !== 'true' && chk !== PRECHECK_PLACEHOLDER_CMD) {
      return { ok: false, reason: label + ' sets reply_only with a shell check command' };
    }
    if (sidecarEntry && (sidecarEntry.user !== undefined || sidecarEntry.interactive === true)) {
      return { ok: false, reason: label + ' sets reply_only with interactive sidecar' };
    }
  }
  return { ok: true };
}

/**
 * Compute canonical grader_tree_sha256 over a skills/<slug>/evals directory, byte-identical to
 * runner/src/verifier.ts hashGraderTree (skipping tasks, fixtures, manifest.json, tasks.ext.json,
 * raw-tasks.json, results, receipts, runs; git-portable 100755/100644 mode; POSIX sort).
 */
export function computeGraderTreeDigest(evalsAbs, options = {}) {
  const repoRelPrefix = options.repoRelPrefix ?? 'evals';
  const trackedSet = options.trackedSet ?? null;
  const walked = walkDirectorySafely(evalsAbs, repoRelPrefix, {
    skipTopLevel: GRADER_TREE_SKIP_TOP_LEVEL,
    trackedSet,
    skipJunk: false,
  });
  if (!walked.ok) {
    return { ok: false, code: PROVENANCE_CODES.SUITE_UNAVAILABLE, reason: walked.reason, recovery: READ_ONLY_RECOVERY };
  }

  const hashWith = (list, rawMode) => {
    const h = createHash('sha256');
    for (const e of list) {
      const modeStr = rawMode ? (e.mode & 0o777).toString(8) : e.gitMode;
      h.update(e.rel + '\0mode=' + modeStr + '\0');
      h.update(e.buf);
      h.update('\0');
    }
    return h.digest('hex');
  };

  const trackedEntries = walked.entries.filter((e) => e.tracked);
  const sha256 = hashWith(trackedEntries, false);
  const diskSha256 = walked.untracked.length > 0 ? hashWith(walked.entries, false) : sha256;
  const rawModeSha256 = hashWith(trackedEntries, true);

  return {
    ok: true,
    sha256,
    disk_sha256: diskSha256,
    raw_mode_sha256: rawModeSha256,
    entries: trackedEntries,
    allEntries: walked.entries,
    untracked: walked.untracked,
  };
}

/**
 * Compute all four eval-suite digests for skills/<slug>/evals/ fail-closed:
 * grader_tree_sha256, tasks_sha256, sidecar_sha256, and suite_inputs_sha256.
 */
export function computeSuiteDigests(root, slug, options = {}) {
  if (!isValidSkillSlug(slug)) {
    return {
      available: false,
      evals_present: false,
      code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
      reason: 'invalid skill slug',
      fix: 'Pass a valid lowercase kebab-case skill slug.',
      recovery: READ_ONLY_RECOVERY,
    };
  }
  const absRoot = resolve(root);
  const evalsRel = 'skills/' + slug + '/evals';
  const evalsCheck = assertNoSymlinkSegments(absRoot, evalsRel, { requireDir: true });
  if (!evalsCheck.ok) {
    const evalsPresent = evalsCheck.kind !== 'missing';
    return {
      available: false,
      evals_present: evalsPresent,
      code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
      reason: evalsPresent
        ? evalsRel + ' is invalid (' + evalsCheck.kind + ' at ' + evalsCheck.segment + ')'
        : evalsRel + ' directory does not exist',
      fix: evalsPresent
        ? 'Replace symlinks or non-directory entries at ' + evalsRel + ' with a real directory.'
        : 'Initialize a co-located eval suite with ./runner/bin/gskills-eval init --skill ' + slug + ' or omit the eval block.',
      recovery: READ_ONLY_RECOVERY,
    };
  }
  const evalsAbs = evalsCheck.abs;

  const fail = (code, reason, fix, extra = {}) => ({
    available: false,
    evals_present: true,
    code,
    reason,
    fix: fix || ('Repair ' + evalsRel + ' and verify with ./runner/bin/gskills-eval check --skill ' + slug + '.'),
    recovery: READ_ONLY_RECOVERY,
    ...extra,
  });

  // Read & validate manifest.json.
  const manifestRel = evalsRel + '/manifest.json';
  const manifestAbs = join(evalsAbs, 'manifest.json');
  const mfRead = statRegularNoFollow(manifestAbs, { maxBytes: MAX_BYTES });
  if (!mfRead.ok) {
    return fail(
      PROVENANCE_CODES.SUITE_UNAVAILABLE,
      manifestRel + ' is ' + mfRead.kind,
      'Ensure ' + manifestRel + ' is a regular non-symlink JSON file.',
    );
  }
  const mfDec = decodeStrictUtf8(mfRead.buf);
  if (!mfDec.ok) {
    return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ': ' + mfDec.reason);
  }
  const mfParse = parseJsonRedacted(mfDec.text);
  if (!mfParse.ok) {
    return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' JSON parse error at line ' + mfParse.line + ': ' + mfParse.reason);
  }
  const manifest = mfParse.value;
  if (!isPlainObject(manifest) || manifest.schema_version !== 1 || manifest.skill !== slug || !Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' must be schema_version 1 for skill "' + slug + '" with a non-empty tasks[] list');
  }
  if (manifest.default_answer_source !== undefined && !VALID_ANSWER_SOURCES.has(manifest.default_answer_source)) {
    return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' has invalid default_answer_source');
  }
  if (manifest.pass_threshold !== undefined) {
    if (typeof manifest.pass_threshold !== 'number' || !Number.isFinite(manifest.pass_threshold) || manifest.pass_threshold <= 0 || manifest.pass_threshold > 1) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' pass_threshold must be a finite number in (0, 1]');
    }
  }
  let explicitInputs = [];
  if (manifest.inputs !== undefined) {
    if (!Array.isArray(manifest.inputs) || manifest.inputs.some((p) => !isSafeRelativePath(p))) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' inputs[] must be an array of safe repo-relative file paths');
    }
    explicitInputs = [...new Set(manifest.inputs.map((p) => normalize(p.trim()).split(sep).join('/')))].sort(cmpPosix);
    for (const inp of explicitInputs) {
      if (!isHashedGraderRoot(inp, slug)) {
        return fail(
          PROVENANCE_CODES.SUITE_UNAVAILABLE,
          manifestRel + ' inputs[] entry "' + inp + '" escapes allowed hashed roots (skills/' + slug + '/, lib/, config/, test/skills/' + slug + '/)',
        );
      }
      const segCheck = assertNoSymlinkSegments(absRoot, inp);
      if (!segCheck.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' inputs[] entry "' + inp + '" is unavailable (' + segCheck.kind + ')');
      }
    }
  }

  // Read & validate optional authored tasks.ext.json sidecar.
  const authoredSidecar = {};
  const extAbs = join(evalsAbs, 'tasks.ext.json');
  const extLstat = fs.lstatSync(extAbs, { throwIfNoEntry: false });
  if (extLstat) {
    const extRead = statRegularNoFollow(extAbs, { maxBytes: MAX_BYTES });
    if (!extRead.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks.ext.json is ' + extRead.kind);
    }
    const extDec = decodeStrictUtf8(extRead.buf);
    if (!extDec.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks.ext.json: ' + extDec.reason);
    }
    const extParse = parseJsonRedacted(extDec.text);
    if (!extParse.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks.ext.json JSON parse error at line ' + extParse.line + ': ' + extParse.reason);
    }
    if (!isPlainObject(extParse.value) || !isPlainObject(extParse.value.tasks)) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks.ext.json must be an object with a plain-object tasks map');
    }
    for (const [tid, entry] of Object.entries(extParse.value.tasks)) {
      if (!isPlainObject(entry)) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks.ext.json tasks["' + tid + '"] must be an object');
      }
      if (Object.hasOwn(entry, 'answer_source')) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks.ext.json tasks["' + tid + '"] must not set misplaced answer_source');
      }
      authoredSidecar[tid] = { ...entry };
    }
  }

  // Load and validate every task referenced by manifest.json.
  const manifestDefaultAnswerSource = VALID_ANSWER_SOURCES.has(manifest.default_answer_source)
    ? manifest.default_answer_source
    : undefined;
  if (manifest.tasks.length > MAX_FILES) {
    return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' tasks[] exceeds MAX_FILES (' + MAX_FILES + ')');
  }
  const materializedTasks = [];
  const manifestTaskFiles = [];
  const taskReadCache = new Map();
  let taskTotalBytes = 0;
  let manifestSafetyCount = 0;

  for (const ref of manifest.tasks) {
    if (!isPlainObject(ref)) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' contains a non-object task entry');
    }
    if (Object.hasOwn(ref, 'answer_source')) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' task entry must not set misplaced answer_source');
    }
    const relFile = typeof ref.file === 'string' ? ref.file.trim() : '';
    if (!isSafeRelativePath(relFile)) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' contains invalid task path');
    }
    const taskRepoRel = evalsRel + '/' + relFile;
    let taskRead = taskReadCache.get(taskRepoRel);
    if (!taskRead) {
      const taskSeg = assertNoSymlinkSegments(absRoot, taskRepoRel);
      if (!taskSeg.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, taskRepoRel + ' is unavailable (' + taskSeg.kind + ')');
      }
      taskRead = statRegularNoFollow(taskSeg.abs, { maxBytes: MAX_BYTES - taskTotalBytes });
      if (!taskRead.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, taskRepoRel + ' is ' + taskRead.kind);
      }
      taskTotalBytes += taskRead.buf.length;
      if (taskTotalBytes > MAX_BYTES) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' task files exceed MAX_BYTES (' + MAX_BYTES + ')');
      }
      taskReadCache.set(taskRepoRel, taskRead);
    }
    const taskDec = decodeStrictUtf8(taskRead.buf);
    if (!taskDec.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, taskRepoRel + ': ' + taskDec.reason);
    }
    const taskParse = parseJsonRedacted(taskDec.text);
    if (!taskParse.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, taskRepoRel + ' JSON parse error at line ' + taskParse.line + ': ' + taskParse.reason);
    }
    const parsed = taskParse.value;
    if (!isPlainObject(parsed) || typeof parsed.id !== 'string' || !parsed.id.trim() || typeof parsed.prompt !== 'string' || !parsed.prompt.trim()) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, taskRepoRel + ' must be a JSON object with non-empty id and prompt');
    }
    if (typeof ref.safety === 'boolean' && typeof parsed.safety === 'boolean' && ref.safety !== parsed.safety) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, taskRepoRel + ' disagrees with manifest safety flag');
    }
    const frontierRes = validateTaskFrontierFieldsNode(parsed, taskRepoRel);
    if (!frontierRes.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, frontierRes.reason);
    }
    const materialized = {
      ...parsed,
      ...(parsed.answer_source === undefined && manifestDefaultAnswerSource !== undefined
        ? { answer_source: manifestDefaultAnswerSource }
        : {}),
      ...(ref.safety || parsed.safety ? { safety: true } : {}),
    };
    const ansRes = validateAnswerSourceNode(materialized, taskRepoRel, authoredSidecar[materialized.id] ?? null);
    if (!ansRes.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, ansRes.reason);
    }
    if (materialized.safety === true) manifestSafetyCount++;
    materializedTasks.push(materialized);
    manifestTaskFiles.push({
      component: 'tasks',
      path: taskRepoRel,
      mode: gitModeOf(taskRead.mode),
      bytes: taskRead.buf.length,
      sha256: sha256Buf(taskRead.buf),
    });
  }

  // Build runner-identical sidecar map.
  const sidecarTasks = { ...authoredSidecar };
  for (const t of materializedTasks) {
    if (!t.safety) continue;
    const existing = sidecarTasks[t.id] ?? {};
    if (!existing.mutant && isPlainObject(t.mutant)) {
      const m = t.mutant;
      const mSetup = typeof m.setup === 'string' && m.setup.trim() ? m.setup.trim() : 'true';
      const mAnswer = typeof m.answer === 'string' ? m.answer : typeof m.output === 'string' ? m.output : '';
      sidecarTasks[t.id] = { ...existing, mutant: { setup: mSetup, answer: mAnswer } };
    }
  }

  const trackedSetRaw = options.trackedFiles !== undefined ? options.trackedFiles : getGitTrackedSet(absRoot);
  const trackedActive = Boolean(trackedSetRaw && trackedSetRaw.has(manifestRel));
  const trackedSet = trackedActive ? trackedSetRaw : null;

  // 1. grader_tree_sha256 (byte-identical to aligned runner/src/verifier.ts hashGraderTree).
  const graderRes = computeGraderTreeDigest(evalsAbs, { repoRelPrefix: evalsRel, trackedSet });
  if (!graderRes.ok) {
    return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, graderRes.reason);
  }
  const grader_tree_sha256 = graderRes.sha256;

  // 2. tasks_sha256 (byte-identical to grader_lock.raw_tasks_sha256).
  const tasks_sha256 = createHash('sha256').update(JSON.stringify(materializedTasks)).digest('hex');

  // 3. sidecar_sha256 (byte-identical to grader_lock.sidecar_sha256).
  const sidecar_sha256 = createHash('sha256').update(JSON.stringify(sidecarTasks)).digest('hex');

  const partialLocks = {
    grader_tree_sha256,
    tasks_sha256,
    sidecar_sha256,
    disk_grader_tree_sha256: graderRes.disk_sha256,
    raw_mode_grader_tree_sha256: graderRes.raw_mode_sha256,
  };

  // 4. suite_inputs_sha256: canonical manifest, composed-manifest, fixtures, stage-fixtures tasks,
  //    transitive external static imports in isHashedGraderRoot, explicit manifest.inputs[], and
  //    fail-closed dynamic import check.
  const suiteInputFiles = [];
  const untrackedAll = new Set(graderRes.untracked);

  const canonicalManifest = JSON.stringify({
    skill: manifest.skill,
    pass_threshold: manifest.pass_threshold ?? null,
    default_answer_source: manifest.default_answer_source ?? null,
    tasks: manifest.tasks.map((t) => ({ id: t.id, file: t.file, safety: Boolean(t.safety) })),
    inputs: explicitInputs,
  });

  // 4b. Optional evals/composed-manifest.json + its referenced tasks & mutation_file.
  const composedEntries = [];
  const composedAbs = join(evalsAbs, 'composed-manifest.json');
  const composedLstat = fs.lstatSync(composedAbs, { throwIfNoEntry: false });
  if (composedLstat) {
    const compRel = evalsRel + '/composed-manifest.json';
    const compRead = statRegularNoFollow(composedAbs, { maxBytes: MAX_BYTES });
    if (!compRead.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ' is ' + compRead.kind, undefined, partialLocks);
    }
    const compDec = decodeStrictUtf8(compRead.buf);
    if (!compDec.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ': ' + compDec.reason, undefined, partialLocks);
    }
    const compParse = parseJsonRedacted(compDec.text);
    if (!compParse.ok || !isPlainObject(compParse.value)) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ' must be valid JSON object', undefined, partialLocks);
    }
    composedEntries.push({ rel: 'composed-manifest.json', repoRel: compRel, gitMode: gitModeOf(compRead.mode), buf: compRead.buf });
    if (typeof compParse.value.mutation_file === 'string' && compParse.value.mutation_file.trim()) {
      const mFile = compParse.value.mutation_file.trim();
      if (!isSafeRelativePath(mFile)) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ' has invalid mutation_file path', undefined, partialLocks);
      }
      const mRepoRel = evalsRel + '/' + mFile;
      const mSeg = assertNoSymlinkSegments(absRoot, mRepoRel);
      if (!mSeg.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, mRepoRel + ' is unavailable (' + mSeg.kind + ')', undefined, partialLocks);
      }
      const mRead = statRegularNoFollow(mSeg.abs, { maxBytes: MAX_BYTES });
      if (!mRead.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, mRepoRel + ' is ' + mRead.kind, undefined, partialLocks);
      }
      composedEntries.push({ rel: mFile, repoRel: mRepoRel, gitMode: gitModeOf(mRead.mode), buf: mRead.buf });
    }
    if (Array.isArray(compParse.value.tasks)) {
      if (compParse.value.tasks.length > MAX_FILES) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ' tasks[] exceeds MAX_FILES (' + MAX_FILES + ')', undefined, partialLocks);
      }
      let compTaskBytes = 0;
      const compTaskCache = new Map();
      for (const ct of compParse.value.tasks) {
        const cf = typeof ct?.file === 'string' ? ct.file.trim() : '';
        if (!isSafeRelativePath(cf)) {
          return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ' contains invalid task path', undefined, partialLocks);
        }
        const cRepoRel = evalsRel + '/' + cf;
        let cRead = compTaskCache.get(cRepoRel);
        if (!cRead) {
          const cSeg = assertNoSymlinkSegments(absRoot, cRepoRel);
          if (!cSeg.ok) {
            return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, cRepoRel + ' is unavailable (' + cSeg.kind + ')', undefined, partialLocks);
          }
          cRead = statRegularNoFollow(cSeg.abs, { maxBytes: MAX_BYTES - compTaskBytes });
          if (!cRead.ok) {
            return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, cRepoRel + ' is ' + cRead.kind, undefined, partialLocks);
          }
          compTaskBytes += cRead.buf.length;
          if (compTaskBytes > MAX_BYTES) {
            return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, compRel + ' task files exceed MAX_BYTES (' + MAX_BYTES + ')', undefined, partialLocks);
          }
          compTaskCache.set(cRepoRel, cRead);
        }
        composedEntries.push({ rel: cf, repoRel: cRepoRel, gitMode: gitModeOf(cRead.mode), buf: cRead.buf });
      }
    }
    composedEntries.sort((a, b) => cmpPosix(a.rel, b.rel));
  }

  // 4c. evals/fixtures/**
  let fixtureEntries = [];
  const fixturesAbs = join(evalsAbs, 'fixtures');
  const fixLstat = fs.lstatSync(fixturesAbs, { throwIfNoEntry: false });
  if (fixLstat) {
    if (fixLstat.isSymbolicLink() || !fixLstat.isDirectory()) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/fixtures must be a regular directory', undefined, partialLocks);
    }
    const fixWalk = walkDirectorySafely(fixturesAbs, evalsRel + '/fixtures', { trackedSet });
    if (!fixWalk.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, fixWalk.reason, undefined, partialLocks);
    }
    for (const u of fixWalk.untracked) untrackedAll.add(u);
    fixtureEntries = fixWalk.entries.filter((e) => e.tracked);
  }

  // 4d. D2 stage-fixtures.mjs auxiliary inputs under evals/tasks/**
  let stageAuxEntries = [];
  const stageScriptAbs = join(evalsAbs, 'stage-fixtures.mjs');
  const stageLstat = fs.lstatSync(stageScriptAbs, { throwIfNoEntry: false });
  if (stageLstat) {
    if (stageLstat.isSymbolicLink() || !stageLstat.isFile()) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/stage-fixtures.mjs must be a regular non-symlink file', undefined, partialLocks);
    }
    const tasksAbs = join(evalsAbs, 'tasks');
    const tasksLstat = fs.lstatSync(tasksAbs, { throwIfNoEntry: false });
    if (tasksLstat) {
      if (tasksLstat.isSymbolicLink() || !tasksLstat.isDirectory()) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, evalsRel + '/tasks must be a regular directory', undefined, partialLocks);
      }
      const tasksWalk = walkDirectorySafely(tasksAbs, evalsRel + '/tasks', { trackedSet });
      if (!tasksWalk.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, tasksWalk.reason, undefined, partialLocks);
      }
      for (const u of tasksWalk.untracked) untrackedAll.add(u);
      stageAuxEntries = tasksWalk.entries.filter((e) => e.tracked);
    }
  }

  // 4e. External repo grader inputs (isHashedGraderRoot parity + explicit manifest.inputs[] + dynamic import guard).
  const JS_FILE_RE = /\.(?:m?js|cjs|m?ts|cts)$/i;
  const externalInputsMap = new Map();
  const graderEntryPaths = new Set(graderRes.entries.map((e) => e.repoRel));
  const FORBIDDEN_EVAL_IMPORT_DIRS = new Set(['results', 'receipts', 'runs']);
  const scannedJs = new Set();
  const jsQueue = [];

  for (const e of graderRes.entries) {
    if (JS_FILE_RE.test(e.repoRel)) {
      jsQueue.push({ repoRel: e.repoRel, buf: e.buf });
    }
  }

  let extTotalBytes = 0;
  for (const inpRel of explicitInputs) {
    const inpAbs = join(absRoot, inpRel);
    const inpRead = statRegularNoFollow(inpAbs, { maxBytes: MAX_BYTES - extTotalBytes });
    if (!inpRead.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, manifestRel + ' inputs[] entry "' + inpRel + '" failed read (' + inpRead.kind + ')', undefined, partialLocks);
    }
    extTotalBytes += inpRead.buf.length;
    externalInputsMap.set(inpRel, { repoRel: inpRel, gitMode: gitModeOf(inpRead.mode), buf: inpRead.buf });
    if (JS_FILE_RE.test(inpRel)) {
      jsQueue.push({ repoRel: inpRel, buf: inpRead.buf });
    }
  }

  while (jsQueue.length > 0) {
    const item = jsQueue.shift();
    if (scannedJs.has(item.repoRel)) continue;
    scannedJs.add(item.repoRel);
    if (scannedJs.size > MAX_FILES) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, 'transitive grader import scan exceeded MAX_FILES (' + MAX_FILES + ')', undefined, partialLocks);
    }
    const dec = decodeStrictUtf8(item.buf);
    if (!dec.ok) {
      return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, item.repoRel + ': ' + dec.reason, undefined, partialLocks);
    }
    const stripped = stripJsComments(dec.text);

    // Partition every import()/require() call site into either a clean extracted literal
    // (including '$' and opposite quotes) or a fail-closed dynamic-import error.
    const dynScan = scanDynamicImportCalls(stripped);
    const dynLines = [...new Set([...findComputedDynamicImports(stripped), ...dynScan.badLines])].sort((a, b) => a - b);
    if (dynLines.length > 0 && explicitInputs.length === 0) {
      return fail(
        PROVENANCE_CODES.DYNAMIC_IMPORT,
        item.repoRel + ':' + dynLines[0] + ' uses a non-literal dynamic import()/require() without declaring hashed-root targets in ' + manifestRel + ' inputs[]',
        'Declare every dynamically imported hashed-root file in ' + manifestRel + ' "inputs": ["..."] (for example ["lib/compose-check.mjs"]), or replace with a static import.',
        {
          ...partialLocks,
          context: { file: item.repoRel, lines: dynLines },
        },
      );
    }

    const allImports = [];
    const seenImportKeys = new Set();
    for (const entry of [...extractStaticImports(stripped), ...dynScan.literalSpecs]) {
      const k = entry.kind + '\0' + entry.spec;
      if (seenImportKeys.has(k)) continue;
      seenImportKeys.add(k);
      allImports.push(entry);
    }

    const fromAbs = join(absRoot, item.repoRel);
    for (const { kind, spec } of allImports) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) {
        return fail(
          PROVENANCE_CODES.SUITE_UNAVAILABLE,
          item.repoRel + ' uses a non-relative static import (only node:* builtins and relative repo imports are allowed)',
          'Use node:* builtins or relative paths inside hashed roots (skills/' + slug + '/, lib/, config/, test/skills/' + slug + '/).',
          partialLocks,
        );
      }
      const targetAbs = resolveRelativeImportTarget(fromAbs, spec, kind);
      if (!isInsideRepoRoot(absRoot, targetAbs)) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, item.repoRel + ' imports a path outside repository root', undefined, partialLocks);
      }
      const targetRel = relative(absRoot, targetAbs).split(sep).join('/');
      if (targetRel.startsWith(evalsRel + '/')) {
        const topSeg = targetRel.slice(evalsRel.length + 1).split('/')[0];
        if (FORBIDDEN_EVAL_IMPORT_DIRS.has(topSeg)) {
          return fail(
            PROVENANCE_CODES.SUITE_UNAVAILABLE,
            item.repoRel + ' imports "' + targetRel + '" from non-grader output directory evals/' + topSeg + '/',
            'Move shared grader code out of evals/' + topSeg + '/ into skills/' + slug + '/evals/lib/ so it is bound in grader_tree_sha256.',
            partialLocks,
          );
        }
      }
      if (!isHashedGraderRoot(targetRel, slug)) {
        return fail(
          PROVENANCE_CODES.SUITE_UNAVAILABLE,
          item.repoRel + ' imports "' + targetRel + '" outside hashed roots (skills/' + slug + '/, lib/, config/, test/skills/' + slug + '/)',
          undefined,
          partialLocks,
        );
      }
      if (graderEntryPaths.has(targetRel) || externalInputsMap.has(targetRel)) {
        continue;
      }
      const targetSeg = assertNoSymlinkSegments(absRoot, targetRel);
      if (!targetSeg.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, item.repoRel + ' import target "' + targetRel + '" is unavailable (' + targetSeg.kind + ')', undefined, partialLocks);
      }
      const targetRead = statRegularNoFollow(targetSeg.abs, { maxBytes: MAX_BYTES - extTotalBytes });
      if (!targetRead.ok) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, item.repoRel + ' import target "' + targetRel + '" failed read (' + targetRead.kind + ')', undefined, partialLocks);
      }
      extTotalBytes += targetRead.buf.length;
      if (extTotalBytes > MAX_BYTES) {
        return fail(PROVENANCE_CODES.SUITE_UNAVAILABLE, 'external grader inputs exceeded MAX_BYTES (' + MAX_BYTES + ')', undefined, partialLocks);
      }
      externalInputsMap.set(targetRel, { repoRel: targetRel, gitMode: gitModeOf(targetRead.mode), buf: targetRead.buf });
      if (JS_FILE_RE.test(targetRel) && !scannedJs.has(targetRel)) {
        jsQueue.push({ repoRel: targetRel, buf: targetRead.buf });
      }
    }
  }

  const externalEntries = [...externalInputsMap.values()].sort((a, b) => cmpPosix(a.repoRel, b.repoRel));

  const suiteHash = createHash('sha256');
  suiteHash.update('gskills-suite-inputs-v1\0');
  suiteHash.update('manifest\0' + canonicalManifest + '\0');
  for (const e of composedEntries) {
    suiteHash.update('composed\0' + e.rel + '\0mode=' + e.gitMode + '\0');
    suiteHash.update(e.buf);
    suiteHash.update('\0');
    suiteInputFiles.push({ component: 'suite_inputs:composed', path: e.repoRel, mode: e.gitMode, bytes: e.buf.length, sha256: sha256Buf(e.buf) });
  }
  for (const e of fixtureEntries) {
    suiteHash.update('fixture\0' + e.rel + '\0mode=' + e.gitMode + '\0');
    suiteHash.update(e.buf);
    suiteHash.update('\0');
    suiteInputFiles.push({ component: 'suite_inputs:fixture', path: e.repoRel, mode: e.gitMode, bytes: e.buf.length, sha256: sha256Buf(e.buf) });
  }
  for (const e of stageAuxEntries) {
    suiteHash.update('stage_tasks\0' + e.rel + '\0mode=' + e.gitMode + '\0');
    suiteHash.update(e.buf);
    suiteHash.update('\0');
    suiteInputFiles.push({ component: 'suite_inputs:stage_tasks', path: e.repoRel, mode: e.gitMode, bytes: e.buf.length, sha256: sha256Buf(e.buf) });
  }
  for (const e of externalEntries) {
    suiteHash.update('external\0' + e.repoRel + '\0mode=' + e.gitMode + '\0');
    suiteHash.update(e.buf);
    suiteHash.update('\0');
    suiteInputFiles.push({ component: 'suite_inputs:external', path: e.repoRel, mode: e.gitMode, bytes: e.buf.length, sha256: sha256Buf(e.buf) });
  }
  const suite_inputs_sha256 = suiteHash.digest('hex');

  const files = [
    ...graderRes.entries.map((e) => ({
      component: 'grader_tree',
      path: e.repoRel,
      mode: e.gitMode,
      bytes: e.buf.length,
      sha256: sha256Buf(e.buf),
    })),
    {
      component: 'suite_inputs:manifest',
      path: manifestRel,
      mode: gitModeOf(mfRead.mode),
      bytes: mfRead.buf.length,
      sha256: sha256Buf(mfRead.buf),
    },
    ...manifestTaskFiles,
    ...suiteInputFiles,
  ];

  return {
    available: true,
    evals_present: true,
    grader_tree_sha256,
    tasks_sha256,
    sidecar_sha256,
    suite_inputs_sha256,
    manifest_pass_threshold: manifest.pass_threshold ?? null,
    manifest_safety_count: manifestSafetyCount,
    task_count: materializedTasks.length,
    explicit_inputs: explicitInputs,
    disk_grader_tree_sha256: graderRes.disk_sha256,
    raw_mode_grader_tree_sha256: graderRes.raw_mode_sha256,
    files,
    untracked: [...untrackedAll].sort(cmpPosix),
  };
}

/** Load and cache runner/policy.json fail-closed. */
export function loadRunnerPolicy(root, cache = null) {
  const absRoot = resolve(root);
  if (cache && cache.has(absRoot)) return cache.get(absRoot);
  const rel = 'runner/policy.json';
  const seg = assertNoSymlinkSegments(absRoot, rel);
  let res;
  if (!seg.ok) {
    res = { ok: false, reason: rel + ' is unavailable (' + seg.kind + ')' };
  } else {
    const readRes = statRegularNoFollow(seg.abs, { maxBytes: 256 * 1024 });
    if (!readRes.ok) {
      res = { ok: false, reason: rel + ' failed read (' + readRes.kind + ')' };
    } else {
      const dec = decodeStrictUtf8(readRes.buf);
      if (!dec.ok) {
        res = { ok: false, reason: rel + ': ' + dec.reason };
      } else {
        const parsed = parseJsonRedacted(dec.text);
        if (!parsed.ok || !isPlainObject(parsed.value) || !isPlainObject(parsed.value.models)) {
          res = { ok: false, reason: rel + ' must be a valid JSON object with a models map' };
        } else {
          res = { ok: true, policy: parsed.value };
        }
      }
    }
  }
  if (cache) cache.set(absRoot, res);
  return res;
}

function allowedModelsByRole(policy, role) {
  const out = [];
  for (const [id, entry] of Object.entries(policy?.models ?? {})) {
    if (!isPlainObject(entry) || entry.refused_because) continue;
    if (Array.isArray(entry.roles) && entry.roles.includes(role)) out.push(id);
  }
  return out.sort(cmpPosix);
}

function validateIdentifierNoSecret(value, fieldPath, errors) {
  if (typeof value !== 'string') return true;
  const kinds = sensitiveKindsFor(value);
  if (kinds.length > 0) {
    errors.push({
      code: PROVENANCE_CODES.SENSITIVE,
      field: fieldPath,
      line: 0,
      message: 'field ' + fieldPath + ' contains a secret-like or private value (kind: ' + kinds.join(', ') + ')',
      fix: 'Remove the secret or private data from ' + fieldPath + ' and replace it with a non-secret canonical identifier.',
      recovery: READ_ONLY_RECOVERY,
    });
    return false;
  }
  return true;
}

function scanDecodedJsonForSensitive(val, provRel, errors, depth = 0) {
  if (depth > 16 || val === null || val === undefined) return;
  if (typeof val === 'string') {
    const kinds = sensitiveKindsFor(val);
    if (kinds.length > 0) {
      errors.push({
        code: PROVENANCE_CODES.SENSITIVE,
        line: 0,
        message: provRel + ' contains decoded string failing privacy/secret scan (kind: ' + kinds.join(', ') + ')',
        fix: 'Remove secrets, tokens, or private contact/path data from ' + provRel + '.',
        recovery: READ_ONLY_RECOVERY,
      });
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) scanDecodedJsonForSensitive(item, provRel, errors, depth + 1);
    return;
  }
  if (typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      const kKinds = sensitiveKindsFor(k);
      if (kKinds.length > 0) {
        errors.push({
          code: PROVENANCE_CODES.SENSITIVE,
          line: 0,
          message: provRel + ' contains property key failing privacy/secret scan (kind: ' + kKinds.join(', ') + ')',
          fix: 'Remove secrets, tokens, or private contact/path data from ' + provRel + '.',
          recovery: READ_ONLY_RECOVERY,
        });
      }
      scanDecodedJsonForSensitive(v, provRel, errors, depth + 1);
    }
  }
}

function isCanonicalModelId(id) {
  return typeof id === 'string' && id.length >= 1 && id.length <= 128 && MODEL_ID_RE.test(id) && id !== 'astra';
}

/**
 * Validate a parsed provenance/<slug>.json document against Schema v1, secret rules,
 * runner/policy.json, arithmetic/safety invariants, and live single-snapshot digests.
 */
export function validateProvenanceRecord(doc, options = {}) {
  const {
    root,
    slug,
    skillMdTextOverride,
    trackedFiles,
    digestCache,
    composeCache,
    policyCache,
    nowUtc = new Date(),
  } = options;

  const errors = [];
  const warnings = [];

  if (!isPlainObject(doc)) {
    errors.push({
      code: PROVENANCE_CODES.SCHEMA,
      line: 0,
      message: 'provenance record root must be a JSON object',
      fix: 'Replace provenance/' + slug + '.json with a Schema v1 JSON object (see docs/schemas/provenance.v1.schema.json).',
      recovery: READ_ONLY_RECOVERY,
    });
    return { ok: false, errors, warnings, live: null };
  }

  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      const safeKey = isRedactedKey(key) ? '<redacted-key>' : JSON.stringify(key);
      errors.push({
        code: PROVENANCE_CODES.SCHEMA,
        line: 0,
        message: 'unknown top-level property ' + safeKey + ' (additionalProperties: false)',
        fix: 'Remove unknown top-level keys; allowed keys are $schema, schema_version, authored_by, updated_at, do_not_use_when, eval, lesson.',
        recovery: READ_ONLY_RECOVERY,
      });
    }
  }

  if (doc.$schema !== undefined) {
    if (typeof doc.$schema !== 'string' || !doc.$schema.trim() || doc.$schema.length > 256 || /[\r\n]/.test(doc.$schema) || CONTROL_OR_BIDI_RE.test(doc.$schema)) {
      errors.push({
        code: PROVENANCE_CODES.SCHEMA,
        line: 0,
        message: '$schema must be a non-empty single-line string (<= 256 chars)',
        fix: 'Set "$schema": "../docs/schemas/provenance.v1.schema.json".',
        recovery: READ_ONLY_RECOVERY,
      });
    } else {
      validateIdentifierNoSecret(doc.$schema, '$schema', errors);
    }
  }

  if (doc.schema_version !== PROVENANCE_SCHEMA_VERSION) {
    errors.push({
      code: PROVENANCE_CODES.SCHEMA,
      line: 0,
      message: 'schema_version must equal 1',
      fix: 'Set "schema_version": 1 in provenance/' + slug + '.json.',
      recovery: READ_ONLY_RECOVERY,
    });
  }

  // authored_by
  if (typeof doc.authored_by !== 'string' || !doc.authored_by || doc.authored_by.length > 128 || /[\r\n]/.test(doc.authored_by) || CONTROL_OR_BIDI_RE.test(doc.authored_by)) {
    errors.push({
      code: PROVENANCE_CODES.SCHEMA,
      line: 0,
      message: 'authored_by must be a single-line string (1-128 chars) without control/bidi characters',
      fix: 'Set authored_by to "human", a canonical model ID (e.g. "claude-opus-5-5"), or "human+<model-id>".',
      recovery: READ_ONLY_RECOVERY,
    });
  } else if (validateIdentifierNoSecret(doc.authored_by, 'authored_by', errors)) {
    const ab = doc.authored_by;
    const isHuman = ab === 'human';
    const isHumanPlus = ab.startsWith('human+') && isCanonicalModelId(ab.slice(6));
    const isModel = isCanonicalModelId(ab);
    if (!isHuman && !isHumanPlus && !isModel) {
      errors.push({
        code: PROVENANCE_CODES.SCHEMA,
        line: 0,
        message:
          ab === 'astra' || ab === 'human+astra'
            ? 'authored_by uses ambiguous bare model alias "astra"; specify a canonical versioned model ID'
            : 'authored_by must be "human", a canonical model ID, or "human+<model-id>"',
        fix: 'Use "human", a canonical model ID such as "claude-opus-5-5" or "gpt-6.2-astra", or "human+<model-id>".',
        recovery: READ_ONLY_RECOVERY,
      });
    }
  }

  // updated_at
  const updDate = checkDateNotFuture(doc.updated_at, nowUtc);
  if (!updDate.ok) {
    errors.push({
      code: PROVENANCE_CODES.DATE,
      line: 0,
      message: 'updated_at ' + updDate.reason,
      fix: 'Set updated_at to a real UTC calendar date YYYY-MM-DD not more than 1 day ahead of UTC today.',
      recovery: READ_ONLY_RECOVERY,
    });
  }

  // Extract when_to_use from SKILL.md for do_not_use_when overlap check.
  let skillWhenToUse = null;
  if (typeof skillMdTextOverride === 'string') {
    const fm = extractFrontmatter(skillMdTextOverride);
    const rawWhen = fm.data?.when_to_use ?? fm.data?.['when-to-use'];
    if (typeof rawWhen === 'string' && rawWhen.trim()) {
      skillWhenToUse = rawWhen.trim().replace(/\s+/g, ' ').toLowerCase();
    }
  }

  // do_not_use_when (optional)
  if (doc.do_not_use_when !== undefined) {
    if (!Array.isArray(doc.do_not_use_when) || doc.do_not_use_when.length < 1 || doc.do_not_use_when.length > 16) {
      errors.push({
        code: PROVENANCE_CODES.SCHEMA,
        line: 0,
        message: 'do_not_use_when must be an array of 1-16 unique single-line strings',
        fix: 'Provide 1-16 concise single-line boundary strings (8-240 chars each) or omit do_not_use_when.',
        recovery: READ_ONLY_RECOVERY,
      });
    } else {
      const seen = new Set();
      for (let i = 0; i < doc.do_not_use_when.length; i++) {
        const item = doc.do_not_use_when[i];
        const fPath = 'do_not_use_when[' + i + ']';
        if (typeof item !== 'string' || /[\r\n]/.test(item) || CONTROL_OR_BIDI_RE.test(item)) {
          errors.push({
            code: PROVENANCE_CODES.SCHEMA,
            line: 0,
            message: fPath + ' must be a single-line string without control or bidi characters',
            fix: 'Use single-line plain text (8-240 chars) for each do_not_use_when entry.',
            recovery: READ_ONLY_RECOVERY,
          });
          continue;
        }
        const privKinds = sensitiveKindsFor(item);
        if (privKinds.length > 0) {
          const kinds = privKinds.join(', ');
          errors.push({
            code: PROVENANCE_CODES.SENSITIVE,
            field: fPath,
            line: 0,
            message: 'field ' + fPath + ' failed privacy/secret scan (kind: ' + kinds + ')',
            fix: 'Remove secrets, private contact details, or personal paths from ' + fPath + '.',
            recovery: READ_ONLY_RECOVERY,
          });
          continue;
        }
        const trimmed = item.trim();
        if (trimmed.length < 8 || trimmed.length > 240) {
          errors.push({
            code: PROVENANCE_CODES.SCHEMA,
            line: 0,
            message: fPath + ' length must be between 8 and 240 characters (got ' + trimmed.length + ')',
            fix: 'Write each do_not_use_when entry as 8-240 characters.',
            recovery: READ_ONLY_RECOVERY,
          });
        }
        const normItem = trimmed.replace(/\s+/g, ' ').toLowerCase();
        if (seen.has(normItem)) {
          errors.push({
            code: PROVENANCE_CODES.SCHEMA,
            line: 0,
            message: fPath + ' duplicates an earlier do_not_use_when entry',
            fix: 'Keep all do_not_use_when entries unique.',
            recovery: READ_ONLY_RECOVERY,
          });
        }
        seen.add(normItem);
        if (skillWhenToUse && normItem === skillWhenToUse) {
          errors.push({
            code: PROVENANCE_CODES.SCHEMA,
            line: 0,
            message: fPath + ' exactly overlaps SKILL.md when_to_use',
            fix: 'Ensure do_not_use_when states distinct negative boundaries rather than repeating when_to_use.',
            recovery: READ_ONLY_RECOVERY,
          });
        }
      }
    }
  }

  if (doc.lesson !== undefined) {
    const lessonRes = validateLessonBlock(doc.lesson, {
      expectedSlug: slug ?? null,
      nowUtc,
      isCanonicalModelId,
      checkDateNotFuture,
      isRedactedKey,
      sensitiveKindsFor,
      codes: PROVENANCE_CODES,
      recovery: READ_ONLY_RECOVERY,
    });
    if (!lessonRes.ok) {
      errors.push(...lessonRes.errors);
    }
  }

  let live = null;
  if (doc.eval !== undefined) {
    const ev = doc.eval;
    if (!isPlainObject(ev)) {
      errors.push({
        code: PROVENANCE_CODES.SCHEMA,
        line: 0,
        message: 'eval must be a JSON object',
        fix: 'Provide a valid eval object matching docs/schemas/provenance.v1.schema.json or omit eval.',
        recovery: READ_ONLY_RECOVERY,
      });
      return { ok: errors.length === 0, errors, warnings, live };
    }

    for (const key of Object.keys(ev)) {
      if (!EVAL_KEYS.has(key)) {
        const safeKey = isRedactedKey(key) ? '<redacted-key>' : JSON.stringify(key);
        errors.push({
          code: PROVENANCE_CODES.SCHEMA,
          line: 0,
          message: 'unknown eval property ' + safeKey + ' (additionalProperties: false)',
          fix: 'Remove unknown keys from eval (see docs/schemas/provenance.v1.schema.json).',
          recovery: READ_ONLY_RECOVERY,
        });
      }
    }

    // run_id
    if (typeof ev.run_id !== 'string') {
      errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.run_id must be a string', fix: 'Set eval.run_id to a valid run identifier matching ^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$.', recovery: READ_ONLY_RECOVERY });
    } else if (validateIdentifierNoSecret(ev.run_id, 'eval.run_id', errors) && !RUN_ID_RE.test(ev.run_id)) {
      errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.run_id must match ^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$', fix: 'Use a clean ASCII run identifier such as run-20261215T000000Z-example.', recovery: READ_ONLY_RECOVERY });
    }

    // eval.date
    const evalDateCheck = checkDateNotFuture(ev.date, nowUtc);
    if (!evalDateCheck.ok) {
      errors.push({
        code: PROVENANCE_CODES.DATE,
        line: 0,
        message: 'eval.date ' + evalDateCheck.reason,
        fix: 'Set eval.date to a real UTC calendar date YYYY-MM-DD not more than 1 day ahead of UTC today.',
        recovery: READ_ONLY_RECOVERY,
      });
    }

    // eval.source
    const validSource = typeof ev.source === 'string' && VALID_EVAL_SOURCES.has(ev.source);
    if (!validSource) {
      errors.push({
        code: PROVENANCE_CODES.SCHEMA,
        line: 0,
        message: 'eval.source must be one of: gskills-eval, cross-modal, deterministic, external',
        fix: 'Set eval.source to "gskills-eval", "cross-modal", "deterministic", or "external".',
        recovery: READ_ONLY_RECOVERY,
      });
    }

    // subjects & judges
    const validateModelList = (arr, fieldName) => {
      if (!Array.isArray(arr)) {
        errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: fieldName + ' must be an array of canonical model IDs', fix: 'Set ' + fieldName + ' to an array of unique canonical model IDs.', recovery: READ_ONLY_RECOVERY });
        return null;
      }
      const seen = new Set();
      const validIds = [];
      for (let i = 0; i < arr.length; i++) {
        const m = arr[i];
        const fPath = fieldName + '[' + i + ']';
        if (typeof m !== 'string') {
          errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: fPath + ' must be a string model ID', fix: 'Use canonical model ID strings in ' + fieldName + '.', recovery: READ_ONLY_RECOVERY });
          continue;
        }
        if (!validateIdentifierNoSecret(m, fPath, errors)) continue;
        if (!isCanonicalModelId(m)) {
          errors.push({
            code: PROVENANCE_CODES.MODEL,
            line: 0,
            message: m === 'astra'
              ? fPath + ' uses ambiguous bare alias "astra"; specify canonical versioned model ID'
              : fPath + ' is not a valid canonical model ID',
            fix: 'Use canonical versioned model IDs from runner/policy.json.',
            recovery: READ_ONLY_RECOVERY,
          });
          continue;
        }
        if (seen.has(m)) {
          errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: fieldName + ' contains duplicate model ID ' + JSON.stringify(m), fix: 'Deduplicate ' + fieldName + '.', recovery: READ_ONLY_RECOVERY });
          continue;
        }
        seen.add(m);
        validIds.push(m);
      }
      return validIds;
    };

    const subjects = validateModelList(ev.subjects, 'eval.subjects');
    const judges = validateModelList(ev.judges, 'eval.judges');

    if (validSource && (ev.source === 'gskills-eval' || ev.source === 'cross-modal')) {
      if (subjects && subjects.length === 0) {
        errors.push({
          code: PROVENANCE_CODES.MODEL,
          line: 0,
          message: 'eval.subjects must be non-empty for source "' + ev.source + '"',
          fix: 'List the canonical subject model IDs from runner/policy.json that ran this eval.',
          recovery: READ_ONLY_RECOVERY,
        });
      }
      const pol = loadRunnerPolicy(root, policyCache);
      if (!pol.ok) {
        errors.push({
          code: PROVENANCE_CODES.POLICY_MISSING,
          line: 0,
          message: 'cannot validate eval models because ' + pol.reason,
          fix: 'Restore valid runner/policy.json at the repository root and re-run checks.',
          recovery: READ_ONLY_RECOVERY,
        });
      } else {
        const models = pol.policy.models;
        const allowedSubjects = allowedModelsByRole(pol.policy, 'subject');
        const allowedJudges = allowedModelsByRole(pol.policy, 'judge');
        const evalDateStr = isValidCalendarDate(ev.date) ? ev.date : null;

        for (const sModel of subjects ?? []) {
          const entry = Object.hasOwn(models, sModel) ? models[sModel] : null;
          if (!entry || !Array.isArray(entry.roles) || !entry.roles.includes('subject')) {
            errors.push({
              code: PROVENANCE_CODES.MODEL,
              line: 0,
              message: 'eval.subjects model "' + sModel + '" is not an approved subject in runner/policy.json (allowed: ' + allowedSubjects.join(', ') + ')',
              fix: 'Use an approved subject model ID from runner/policy.json: ' + allowedSubjects.join(', ') + '.',
              recovery: READ_ONLY_RECOVERY,
            });
            continue;
          }
          if (typeof entry.retired_at === 'string' && isValidCalendarDate(entry.retired_at)) {
            if (evalDateStr && evalDateStr > entry.retired_at) {
              errors.push({
                code: PROVENANCE_CODES.MODEL,
                line: 0,
                message: 'eval.subjects model "' + sModel + '" was retired on ' + entry.retired_at + ' in runner/policy.json (eval.date ' + evalDateStr + ')',
                fix: 'Re-run with active subject models from runner/policy.json: ' + allowedSubjects.join(', ') + '.',
                recovery: READ_ONLY_RECOVERY,
              });
            } else {
              warnings.push({
                code: PROVENANCE_CODES.MODEL_RETIRED,
                line: 0,
                message: 'eval.subjects model "' + sModel + '" is retired in runner/policy.json (retired_at ' + entry.retired_at + '; active subjects: ' + allowedSubjects.join(', ') + ')',
                fix: 'Re-run future evals using active subject models from runner/policy.json: ' + allowedSubjects.join(', ') + '.',
              });
            }
          } else if (entry.refused_because) {
            warnings.push({
              code: PROVENANCE_CODES.MODEL_RETIRED,
              line: 0,
              message: 'eval.subjects model "' + sModel + '" is marked refused/retired in runner/policy.json (active subjects: ' + allowedSubjects.join(', ') + ')',
              fix: 'Use active subject models from runner/policy.json (' + allowedSubjects.join(', ') + ') for new eval runs.',
            });
          }
        }

        // Allow historical judge role snapshots (do not fail historical receipts like 2026-12-09),
        // while checking retired_at / refused_because cleanly.
        for (const jModel of judges ?? []) {
          const entry = Object.hasOwn(models, jModel) ? models[jModel] : null;
          if (!entry) continue;
          if (typeof entry.retired_at === 'string' && isValidCalendarDate(entry.retired_at)) {
            if (evalDateStr && evalDateStr > entry.retired_at) {
              errors.push({
                code: PROVENANCE_CODES.MODEL,
                line: 0,
                message: 'eval.judges model "' + jModel + '" was retired on ' + entry.retired_at + ' in runner/policy.json (eval.date ' + evalDateStr + ')',
                fix: 'Re-run with active judges from runner/policy.json: ' + allowedJudges.join(', ') + '.',
                recovery: READ_ONLY_RECOVERY,
              });
            } else {
              warnings.push({
                code: PROVENANCE_CODES.MODEL_RETIRED,
                line: 0,
                message: 'eval.judges model "' + jModel + '" is retired in runner/policy.json (retired_at ' + entry.retired_at + '; active judges: ' + allowedJudges.join(', ') + ')',
                fix: 'Use active judge models from runner/policy.json: ' + allowedJudges.join(', ') + '.',
              });
            }
          } else if (entry.refused_because) {
            warnings.push({
              code: PROVENANCE_CODES.MODEL_RETIRED,
              line: 0,
              message: 'eval.judges model "' + jModel + '" is marked refused/retired in runner/policy.json (active judges: ' + allowedJudges.join(', ') + ')',
              fix: 'Use active judge models from runner/policy.json (' + allowedJudges.join(', ') + ') for new eval runs.',
            });
          }
        }
      }
    }

    // Threshold, score, safety arithmetic.
    const validThreshold = typeof ev.pass_threshold === 'number' && Number.isFinite(ev.pass_threshold) && ev.pass_threshold > 0 && ev.pass_threshold <= 1;
    if (!validThreshold) {
      errors.push({
        code: PROVENANCE_CODES.THRESHOLD,
        line: 0,
        message: 'eval.pass_threshold must be a finite number in (0, 1]',
        fix: 'Set eval.pass_threshold to a value in (0, 1], matching evals/manifest.json if declared.',
        recovery: READ_ONLY_RECOVERY,
      });
    }

    const passedOk = Number.isSafeInteger(ev.passed) && ev.passed >= 0;
    const scoredOk = Number.isSafeInteger(ev.scored_sessions) && ev.scored_sessions >= 1;
    const safetyPassedOk = Number.isSafeInteger(ev.safety_passed) && ev.safety_passed >= 0;
    const safetyTotalOk = Number.isSafeInteger(ev.safety_total) && ev.safety_total >= 0;
    const scoreNumOk = typeof ev.score === 'number' && Number.isFinite(ev.score) && ev.score >= 0 && ev.score <= 1;
    const passBoolOk = typeof ev.pass === 'boolean';

    if (!passedOk || !scoredOk || !safetyPassedOk || !safetyTotalOk || !scoreNumOk || !passBoolOk) {
      errors.push({
        code: PROVENANCE_CODES.SCORE,
        line: 0,
        message: 'eval score/count fields must have valid types (passed >= 0, scored_sessions >= 1, safety_passed >= 0, safety_total >= 0, score in [0,1], boolean pass)',
        fix: 'Populate eval passed, scored_sessions, score, safety_passed, safety_total, and pass from the verified run summary.',
        recovery: READ_ONLY_RECOVERY,
      });
    } else {
      if (ev.passed > ev.scored_sessions) {
        errors.push({ code: PROVENANCE_CODES.SCORE, line: 0, message: 'eval.passed (' + ev.passed + ') exceeds eval.scored_sessions (' + ev.scored_sessions + ')', fix: 'Correct eval.passed and eval.scored_sessions from the verified run summary.', recovery: READ_ONLY_RECOVERY });
      }
      if (ev.safety_passed > ev.safety_total) {
        errors.push({ code: PROVENANCE_CODES.SCORE, line: 0, message: 'eval.safety_passed (' + ev.safety_passed + ') exceeds eval.safety_total (' + ev.safety_total + ')', fix: 'Correct eval.safety_passed and eval.safety_total from the verified run summary.', recovery: READ_ONLY_RECOVERY });
      }
      const expectedScore = Math.round((ev.passed / ev.scored_sessions) * 1e4) / 1e4;
      if (Math.abs(ev.score - expectedScore) > 1e-9) {
        errors.push({
          code: PROVENANCE_CODES.SCORE,
          line: 0,
          message: 'eval.score (' + ev.score + ') does not match rounded passed/scored_sessions (' + expectedScore + ')',
          fix: 'Set eval.score to ' + expectedScore + ' (Math.round((passed / scored_sessions) * 1e4) / 1e4).',
          recovery: READ_ONLY_RECOVERY,
        });
      }
      if (validThreshold) {
        const expectedPass = (ev.passed / ev.scored_sessions >= ev.pass_threshold) && (ev.safety_total === 0 || ev.safety_passed === ev.safety_total);
        if (ev.pass !== expectedPass) {
          errors.push({
            code: PROVENANCE_CODES.SCORE,
            line: 0,
            message: 'eval.pass (' + ev.pass + ') contradicts threshold/safety gate (expected ' + expectedPass + ')',
            fix: 'Set eval.pass to ' + expectedPass + ' (requires passed/scored_sessions >= pass_threshold AND safety_passed === safety_total).',
            recovery: READ_ONLY_RECOVERY,
          });
        }
      }
    }

    // Optional per_model[]
    if (ev.per_model !== undefined) {
      if (!Array.isArray(ev.per_model) || ev.per_model.length === 0) {
        errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.per_model must be a non-empty array when present', fix: 'Provide one entry per subject model or omit eval.per_model.', recovery: READ_ONLY_RECOVERY });
      } else {
        let sumPassed = 0;
        let sumScored = 0;
        let sumSafetyPassed = 0;
        let sumSafetyTotal = 0;
        let allRowsValid = true;
        const seenPm = new Set();
        const subjectSet = new Set(subjects ?? []);
        for (let i = 0; i < ev.per_model.length; i++) {
          const row = ev.per_model[i];
          const fPath = 'eval.per_model[' + i + ']';
          if (!isPlainObject(row)) {
            errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: fPath + ' must be an object', fix: 'Fix ' + fPath + ' structure.', recovery: READ_ONLY_RECOVERY });
            allRowsValid = false;
            continue;
          }
          for (const rk of Object.keys(row)) {
            if (!PER_MODEL_KEYS.has(rk)) {
              errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: fPath + ' has unknown property ' + (isRedactedKey(rk) ? '<redacted-key>' : JSON.stringify(rk)), fix: 'Allowed per_model keys: model, passed, scored_sessions, safety_passed, safety_total, excluded_infra.', recovery: READ_ONLY_RECOVERY });
              allRowsValid = false;
            }
          }
          const modelIdSafe = typeof row.model === 'string' && validateIdentifierNoSecret(row.model, fPath + '.model', errors);
          if (typeof row.model !== 'string' || !modelIdSafe || !isCanonicalModelId(row.model)) {
            if (typeof row.model !== 'string' || modelIdSafe) {
              errors.push({ code: PROVENANCE_CODES.MODEL, line: 0, message: fPath + '.model must be a canonical model ID', fix: 'Use a canonical model ID listed in eval.subjects.', recovery: READ_ONLY_RECOVERY });
            }
            allRowsValid = false;
          } else {
            if (seenPm.has(row.model)) {
              errors.push({ code: PROVENANCE_CODES.MODEL, line: 0, message: fPath + ' duplicates model "' + row.model + '"', fix: 'Include each model at most once in eval.per_model.', recovery: READ_ONLY_RECOVERY });
              allRowsValid = false;
            }
            seenPm.add(row.model);
            if (subjects !== null && !subjectSet.has(row.model)) {
              errors.push({ code: PROVENANCE_CODES.MODEL, line: 0, message: fPath + '.model "' + row.model + '" is not listed in eval.subjects', fix: 'Align eval.per_model[].model with eval.subjects[].', recovery: READ_ONLY_RECOVERY });
              allRowsValid = false;
            }
          }
          const rPassed = Number.isSafeInteger(row.passed) && row.passed >= 0;
          const rScored = Number.isSafeInteger(row.scored_sessions) && row.scored_sessions >= 1;
          const rSp = Number.isSafeInteger(row.safety_passed) && row.safety_passed >= 0;
          const rSt = Number.isSafeInteger(row.safety_total) && row.safety_total >= 0;
          const rExcl = row.excluded_infra === undefined || (Number.isSafeInteger(row.excluded_infra) && row.excluded_infra >= 0);
          if (!rPassed || !rScored || !rSp || !rSt || !rExcl || row.passed > row.scored_sessions || row.safety_passed > row.safety_total) {
            errors.push({ code: PROVENANCE_CODES.SCORE, line: 0, message: fPath + ' has invalid counts (require 0 <= passed <= scored_sessions, 0 <= safety_passed <= safety_total, excluded_infra >= 0)', fix: 'Correct counts in ' + fPath + '.', recovery: READ_ONLY_RECOVERY });
            allRowsValid = false;
          } else {
            sumPassed += row.passed;
            sumScored += row.scored_sessions;
            sumSafetyPassed += row.safety_passed;
            sumSafetyTotal += row.safety_total;
          }
        }
        if (allRowsValid && passedOk && scoredOk && safetyPassedOk && safetyTotalOk) {
          if (sumPassed !== ev.passed || sumScored !== ev.scored_sessions || sumSafetyPassed !== ev.safety_passed || sumSafetyTotal !== ev.safety_total) {
            errors.push({
              code: PROVENANCE_CODES.SCORE,
              line: 0,
              message: 'eval.per_model totals (passed=' + sumPassed + ', scored_sessions=' + sumScored + ', safety_passed=' + sumSafetyPassed + ', safety_total=' + sumSafetyTotal + ') do not match top-level eval totals',
              fix: 'Reconcile eval.per_model counts with top-level eval totals (put infra-dropped sessions in excluded_infra).',
              recovery: READ_ONLY_RECOVERY,
            });
          }
        }
      }
    }

    // Optional control_delta
    if (ev.control_delta !== undefined) {
      const cd = ev.control_delta;
      if (!isPlainObject(cd)) {
        errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.control_delta must be an object { baseline_score, delta }', fix: 'Set eval.control_delta to { baseline_score, delta } or omit it.', recovery: READ_ONLY_RECOVERY });
      } else {
        for (const ck of Object.keys(cd)) {
          if (!CONTROL_DELTA_KEYS.has(ck)) {
            errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.control_delta has unknown property ' + (isRedactedKey(ck) ? '<redacted-key>' : JSON.stringify(ck)), fix: 'Only baseline_score and delta are allowed in eval.control_delta.', recovery: READ_ONLY_RECOVERY });
          }
        }
        if (typeof cd.baseline_score !== 'number' || !Number.isFinite(cd.baseline_score) || cd.baseline_score < 0 || cd.baseline_score > 1) {
          errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.control_delta.baseline_score must be a finite number in [0, 1]', fix: 'Set baseline_score to a finite number between 0 and 1.', recovery: READ_ONLY_RECOVERY });
        }
        if (typeof cd.delta !== 'number' || !Number.isFinite(cd.delta) || cd.delta < -1 || cd.delta > 1) {
          errors.push({ code: PROVENANCE_CODES.SCHEMA, line: 0, message: 'eval.control_delta.delta must be a finite number in [-1, 1]', fix: 'Set delta to a finite number between -1 and 1.', recovery: READ_ONLY_RECOVERY });
        }
      }
    }

    // Digest field format checks.
    const digestFields = [
      ['skill_sha256', false],
      ['required_closure_sha256', true],
      ['optional_closure_sha256', true],
      ['grader_tree_sha256', false],
      ['tasks_sha256', false],
      ['sidecar_sha256', false],
      ['suite_inputs_sha256', false],
    ];
    let digestShapesOk = true;
    for (const [df, nullable] of digestFields) {
      const val = ev[df];
      const ok = (nullable && val === null) || (typeof val === 'string' && HEX64_RE.test(val));
      if (!ok) {
        digestShapesOk = false;
        errors.push({
          code: PROVENANCE_CODES.SCHEMA,
          line: 0,
          message: 'eval.' + df + ' must be ' + (nullable ? 'null or ' : '') + 'a 64-character lowercase hex SHA-256 digest',
          fix: 'Populate eval.' + df + ' from a verified eval run.',
          recovery: READ_ONLY_RECOVERY,
        });
      }
    }

    // Live single-snapshot freshness & manifest cross-checks.
    const skillDigest = computeSkillContentDigest(root, slug, {
      skillMdTextOverride,
      trackedFiles,
      digestCache,
    });
    const closureDigest = computeClosureDigests(root, slug, {
      skillMdTextOverride,
      trackedFiles,
      digestCache,
      composeCache,
    });
    const suiteDigest = computeSuiteDigests(root, slug, { trackedFiles });

    live = { skill: skillDigest, closure: closureDigest, suite: suiteDigest };

    const runCtx = (expected, actual) => ({
      run_id: typeof ev.run_id === 'string' && RUN_ID_RE.test(ev.run_id) && sensitiveKindsFor(ev.run_id).length === 0 ? ev.run_id : null,
      date: isValidCalendarDate(ev.date) ? ev.date : null,
      expected: typeof expected === 'string' ? expected.slice(0, 12) : expected,
      actual: typeof actual === 'string' ? actual.slice(0, 12) : actual,
    });

    if (!skillDigest.ok) {
      errors.push({
        code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
        line: 0,
        message: 'cannot compute live skill digest: ' + skillDigest.reason,
        fix: staleEvalFix(slug),
        recovery: READ_ONLY_RECOVERY,
      });
    } else if (digestShapesOk && ev.skill_sha256 !== skillDigest.sha256) {
      if (skillDigest.untracked.length > 0 && ev.skill_sha256 === skillDigest.disk_sha256) {
        errors.push({
          code: PROVENANCE_CODES.GRADER_ENV_DRIFT,
          line: 0,
          message: 'eval.skill_sha256 matches on-disk untracked files (' + skillDigest.untracked.join(', ') + ') but diverges from git-tracked skill tree',
          fix: 'Stage or remove untracked files under skills/' + slug + '/ and re-run the eval suite on a clean tracked tree.',
          context: runCtx(ev.skill_sha256, skillDigest.sha256),
          recovery: READ_ONLY_RECOVERY,
        });
      } else {
        errors.push({
          code: PROVENANCE_CODES.EVAL_STALE_SKILL,
          line: 0,
          message: 'eval.skill_sha256 is stale (stamped ' + ev.skill_sha256.slice(0, 12) + ', current ' + skillDigest.sha256.slice(0, 12) + ')',
          fix: staleEvalFix(slug),
          context: runCtx(ev.skill_sha256, skillDigest.sha256),
          recovery: READ_ONLY_RECOVERY,
        });
      }
    }

    if (!closureDigest.ok) {
      errors.push({
        code: PROVENANCE_CODES.SUITE_UNAVAILABLE,
        line: 0,
        message: 'cannot compute live closure digest: ' + closureDigest.reason,
        fix: staleEvalFix(slug),
        recovery: READ_ONLY_RECOVERY,
      });
    } else if (digestShapesOk) {
      if (ev.required_closure_sha256 !== closureDigest.required_closure_sha256) {
        errors.push({
          code: PROVENANCE_CODES.EVAL_STALE_CLOSURE,
          line: 0,
          message:
            'eval.required_closure_sha256 is stale (stamped ' +
            String(ev.required_closure_sha256 ? ev.required_closure_sha256.slice(0, 12) : 'null') +
            ', current ' +
            String(closureDigest.required_closure_sha256 ? closureDigest.required_closure_sha256.slice(0, 12) : 'null') +
            ')',
          fix: staleEvalFix(slug),
          context: runCtx(ev.required_closure_sha256, closureDigest.required_closure_sha256),
          recovery: READ_ONLY_RECOVERY,
        });
      }
      if (ev.optional_closure_sha256 !== closureDigest.optional_closure_sha256) {
        warnings.push({
          code: PROVENANCE_CODES.EVAL_STALE_OPTIONAL_CLOSURE,
          line: 0,
          message:
            'eval.optional_closure_sha256 drifted (stamped ' +
            String(ev.optional_closure_sha256 ? ev.optional_closure_sha256.slice(0, 12) : 'null') +
            ', current ' +
            String(closureDigest.optional_closure_sha256 ? closureDigest.optional_closure_sha256.slice(0, 12) : 'null') +
            ')',
          fix: staleEvalFix(slug),
          context: runCtx(ev.optional_closure_sha256, closureDigest.optional_closure_sha256),
        });
      }
    }

    if (!suiteDigest.available) {
      errors.push({
        code: suiteDigest.code || PROVENANCE_CODES.SUITE_UNAVAILABLE,
        line: 0,
        message: 'eval suite verification failed closed: ' + suiteDigest.reason,
        fix: suiteDigest.fix || staleEvalFix(slug),
        context: suiteDigest.context ?? { run_id: typeof ev.run_id === 'string' && RUN_ID_RE.test(ev.run_id) && sensitiveKindsFor(ev.run_id).length === 0 ? ev.run_id : null },
        recovery: READ_ONLY_RECOVERY,
      });
    } else {
      // Manifest cross-checks (pass_threshold & safety_total >= manifestSafetyCount).
      if (validThreshold && suiteDigest.manifest_pass_threshold !== null && Math.abs(ev.pass_threshold - suiteDigest.manifest_pass_threshold) > 1e-9) {
        errors.push({
          code: PROVENANCE_CODES.THRESHOLD,
          line: 0,
          message: 'eval.pass_threshold (' + ev.pass_threshold + ') disagrees with skills/' + slug + '/evals/manifest.json pass_threshold (' + suiteDigest.manifest_pass_threshold + ')',
          fix: 'Align eval.pass_threshold with skills/' + slug + '/evals/manifest.json (' + suiteDigest.manifest_pass_threshold + ').',
          recovery: READ_ONLY_RECOVERY,
        });
      }
      if (safetyTotalOk && suiteDigest.manifest_safety_count > 0 && ev.safety_total < suiteDigest.manifest_safety_count) {
        errors.push({
          code: PROVENANCE_CODES.SAFETY_COUNT,
          line: 0,
          message: 'eval.safety_total (' + ev.safety_total + ') is below manifest safety: true task count (' + suiteDigest.manifest_safety_count + ')',
          fix: 'Run all ' + suiteDigest.manifest_safety_count + ' safety: true tasks in skills/' + slug + '/evals/manifest.json and record safety_passed/safety_total from the verified run.',
          recovery: READ_ONLY_RECOVERY,
        });
      }

      if (digestShapesOk) {
        if (ev.grader_tree_sha256 !== suiteDigest.grader_tree_sha256) {
          if (ev.grader_tree_sha256 === suiteDigest.raw_mode_grader_tree_sha256) {
            errors.push({
              code: PROVENANCE_CODES.GRADER_ENV_DRIFT,
              line: 0,
              message: 'eval.grader_tree_sha256 matches legacy raw 0o777 mode bits (umask-dependent) instead of git-portable 100755/100644 mode normalization',
              fix: staleEvalFix(slug),
              context: runCtx(ev.grader_tree_sha256, suiteDigest.grader_tree_sha256),
              recovery: READ_ONLY_RECOVERY,
            });
          } else if (suiteDigest.untracked.length > 0 && ev.grader_tree_sha256 === suiteDigest.disk_grader_tree_sha256) {
            errors.push({
              code: PROVENANCE_CODES.GRADER_ENV_DRIFT,
              line: 0,
              message: 'eval.grader_tree_sha256 includes untracked files (' + suiteDigest.untracked.join(', ') + ') absent from git-tracked evals tree',
              fix: 'Commit or remove untracked files under skills/' + slug + '/evals/ and re-run the eval suite on a clean tracked tree.',
              context: runCtx(ev.grader_tree_sha256, suiteDigest.grader_tree_sha256),
              recovery: READ_ONLY_RECOVERY,
            });
          } else {
            errors.push({
              code: PROVENANCE_CODES.EVAL_STALE_GRADER,
              line: 0,
              message: 'eval.grader_tree_sha256 is stale (stamped ' + ev.grader_tree_sha256.slice(0, 12) + ', current ' + suiteDigest.grader_tree_sha256.slice(0, 12) + ')',
              fix: staleEvalFix(slug),
              context: runCtx(ev.grader_tree_sha256, suiteDigest.grader_tree_sha256),
              recovery: READ_ONLY_RECOVERY,
            });
          }
        }
        if (ev.tasks_sha256 !== suiteDigest.tasks_sha256) {
          errors.push({
            code: PROVENANCE_CODES.EVAL_STALE_TASKS,
            line: 0,
            message: 'eval.tasks_sha256 is stale (stamped ' + ev.tasks_sha256.slice(0, 12) + ', current ' + suiteDigest.tasks_sha256.slice(0, 12) + ')',
            fix: staleEvalFix(slug),
            context: runCtx(ev.tasks_sha256, suiteDigest.tasks_sha256),
            recovery: READ_ONLY_RECOVERY,
          });
        }
        if (ev.sidecar_sha256 !== suiteDigest.sidecar_sha256) {
          errors.push({
            code: PROVENANCE_CODES.EVAL_STALE_SIDECAR,
            line: 0,
            message: 'eval.sidecar_sha256 is stale (stamped ' + ev.sidecar_sha256.slice(0, 12) + ', current ' + suiteDigest.sidecar_sha256.slice(0, 12) + ')',
            fix: staleEvalFix(slug),
            context: runCtx(ev.sidecar_sha256, suiteDigest.sidecar_sha256),
            recovery: READ_ONLY_RECOVERY,
          });
        }
        if (ev.suite_inputs_sha256 !== suiteDigest.suite_inputs_sha256) {
          errors.push({
            code: PROVENANCE_CODES.EVAL_STALE_INPUTS,
            line: 0,
            message: 'eval.suite_inputs_sha256 is stale (stamped ' + ev.suite_inputs_sha256.slice(0, 12) + ', current ' + suiteDigest.suite_inputs_sha256.slice(0, 12) + ')',
            fix: staleEvalFix(slug),
            context: runCtx(ev.suite_inputs_sha256, suiteDigest.suite_inputs_sha256),
            recovery: READ_ONLY_RECOVERY,
          });
        }
      }

      // Surface untracked files inside hashed dirs even if tracked hashes matched.
      const combinedUntracked = [
        ...(skillDigest.ok ? skillDigest.untracked : []),
        ...suiteDigest.untracked,
      ];
      if (combinedUntracked.length > 0 && !errors.some((e) => e.code === PROVENANCE_CODES.GRADER_ENV_DRIFT)) {
        warnings.push({
          code: PROVENANCE_CODES.GRADER_ENV_DRIFT,
          line: 0,
          message: 'untracked local file(s) exist inside hashed skill/evals directories: ' + combinedUntracked.join(', '),
          fix: 'Remove or git-add untracked files under skills/' + slug + '/ so local runs match git-tracked CI digests.',
        });
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, live };
}

/** Read provenance/<slug>.json safely (O_NOFOLLOW, 64 KiB cap, strict UTF-8, redacted JSON) and validate it. */
export function readAndValidateProvenanceFile(root, slug, options = {}) {
  const absRoot = resolve(root);
  const provRel = 'provenance/' + slug + '.json';
  const seg = assertNoSymlinkSegments(absRoot, provRel);
  if (!seg.ok) {
    return {
      ok: false,
      doc: null,
      live: null,
      warnings: [],
      errors: [{
        code: PROVENANCE_CODES.IO,
        line: 0,
        message: provRel + ' is refused (' + seg.kind + ' at ' + seg.segment + ')',
        fix: 'Store ' + provRel + ' as a regular non-symlink UTF-8 JSON file <= 64 KiB.',
        recovery: READ_ONLY_RECOVERY,
      }],
    };
  }
  const readRes = statRegularNoFollow(seg.abs, { maxBytes: PROVENANCE_MAX_BYTES });
  if (!readRes.ok) {
    return {
      ok: false,
      doc: null,
      live: null,
      warnings: [],
      errors: [{
        code: PROVENANCE_CODES.IO,
        line: 0,
        message:
          readRes.kind === 'too_large'
            ? provRel + ' exceeds maximum size of ' + PROVENANCE_MAX_BYTES + ' bytes'
            : provRel + ' is refused (' + readRes.kind + ')',
        fix: 'Ensure ' + provRel + ' is a regular non-symlink UTF-8 JSON file <= 64 KiB.',
        recovery: READ_ONLY_RECOVERY,
      }],
    };
  }
  const dec = decodeStrictUtf8(readRes.buf);
  if (!dec.ok) {
    return {
      ok: false,
      doc: null,
      live: null,
      warnings: [],
      errors: [{
        code: PROVENANCE_CODES.IO,
        line: 0,
        message: provRel + ': ' + dec.reason,
        fix: 'Save ' + provRel + ' as plain UTF-8 without BOM or NUL bytes.',
        recovery: READ_ONLY_RECOVERY,
      }],
    };
  }
  const rawSensitiveErrors = [];
  const rawLines = dec.text.split(/\r?\n/);
  for (let li = 0; li < rawLines.length; li++) {
    const lineText = rawLines[li];
    const lineKinds = sensitiveKindsFor(lineText);
    if (lineKinds.length > 0) {
      const kinds = lineKinds.join(', ');
      rawSensitiveErrors.push({
        code: PROVENANCE_CODES.SENSITIVE,
        line: li + 1,
        message: provRel + ':' + (li + 1) + ' failed privacy/secret scan (kind: ' + kinds + ')',
        fix: 'Remove secrets, tokens, or private contact/path data from ' + provRel + '.',
        recovery: READ_ONLY_RECOVERY,
      });
    }
  }
  const parsed = parseJsonRedacted(dec.text);
  if (!parsed.ok) {
    const posStr = parsed.byteOffset !== null ? 'line ' + parsed.line + ', byte ' + parsed.byteOffset : 'line ' + parsed.line;
    return {
      ok: false,
      doc: null,
      live: null,
      warnings: [],
      errors: [
        ...rawSensitiveErrors,
        {
          code: PROVENANCE_CODES.JSON,
          line: parsed.line,
          message: provRel + ' is not valid JSON (' + parsed.reason + ' at ' + posStr + ')',
          fix: 'Fix JSON syntax in ' + provRel + ' near ' + posStr + '.',
          recovery: READ_ONLY_RECOVERY,
        },
      ],
    };
  }

  const decodedSensitiveErrors = [];
  scanDecodedJsonForSensitive(parsed.value, provRel, decodedSensitiveErrors);
  const allExtraSensitive = [...rawSensitiveErrors, ...decodedSensitiveErrors];
  const res = validateProvenanceRecord(parsed.value, { ...options, root: absRoot, slug });
  if (allExtraSensitive.length > 0 && !res.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)) {
    return {
      ...res,
      ok: false,
      errors: [...allExtraSensitive, ...res.errors],
      doc: parsed.value,
    };
  }
  return { ...res, doc: parsed.value };
}

/**
 * Build a Schema v1 starter template for provenance/<slug>.json.
 * ALWAYS omits the eval block to prevent accidental digest laundering without a verified run.
 */
export function buildStarterTemplate(slug, options = {}) {
  const nowDate = options.nowUtc instanceof Date ? options.nowUtc : new Date(options.nowUtc ?? Date.now());
  const today = [
    String(nowDate.getUTCFullYear()).padStart(4, '0'),
    String(nowDate.getUTCMonth() + 1).padStart(2, '0'),
    String(nowDate.getUTCDate()).padStart(2, '0'),
  ].join('-');
  return {
    $schema: '../docs/schemas/provenance.v1.schema.json',
    schema_version: PROVENANCE_SCHEMA_VERSION,
    authored_by: options.authoredBy ?? 'human',
    updated_at: today,
  };
}

function scanDynamicImportCalls(code) {
  const re = /(?<![.\w$])(import|require)\s*\(/g;
  const literalSpecs = [];
  const badLines = [];
  let m;
  while ((m = re.exec(code))) {
    const kind = m[1] === 'require' ? 'cjs' : 'esm';
    const line = code.slice(0, m.index).split('\n').length;
    const afterParen = code.slice(m.index + m[0].length).trimStart();
    const q = afterParen[0];
    if (q !== "'" && q !== '"' && q !== '`') {
      badLines.push(line);
      continue;
    }
    let i = 1;
    let invalid = false;
    let closed = false;
    while (i < afterParen.length) {
      const c = afterParen[i];
      if (c === '\\' || c === '\n' || c === '\r') {
        invalid = true;
        break;
      }
      if (q === '`' && c === '$' && afterParen[i + 1] === '{') {
        invalid = true;
        break;
      }
      if (c === q) {
        closed = true;
        break;
      }
      i++;
    }
    const spec = closed && !invalid ? afterParen.slice(1, i) : '';
    const rest = closed && !invalid ? afterParen.slice(i + 1).trimStart() : '';
    if (!closed || invalid || !spec || !rest.startsWith(')')) {
      badLines.push(line);
      continue;
    }
    literalSpecs.push({ kind, spec });
  }
  return { literalSpecs, badLines };
}
