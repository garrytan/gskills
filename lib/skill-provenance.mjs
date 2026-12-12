// Read-only digest-bound skill provenance schema, MECE boundary validation,
// catch-all bucket detection, freshness checks, and locked-upstream registry
// loading. Kept inside INSTALLER_PARTS and copyLib() closure with zero imports
// from lib/install/* or repo-only tools/ so installed CLIs, mine lint, and repo
// checks consume one shared read-only engine.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseComposes } from './core/resolver.js';
import { SKILL_FILE_CAP_BYTES } from './core/yaml.js';
import { printable, readFrontmatter } from './load-check.mjs';

export const PROVENANCE_FRONTMATTER_KEYS = Object.freeze(['authored_by', 'updated_at', 'eval']);
export const WAVE1_FRONTMATTER_KEYS = Object.freeze(['authored_by', 'updated_at', 'eval', 'do_not_use_when']);
export const EVAL_SOURCES = Object.freeze(['gskills-eval', 'cross-modal', 'deterministic', 'external']);
export const DEFAULT_PASS_THRESHOLD = 0.80;
export const MODEL_CROSSWALK_VERSION = 1;
export const EMPTY_CLOSURE_SHA256 = createHash('sha256').update('gskills-closure-v1\n').digest('hex');

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const BIDI_CHAR_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const ZERO_WIDTH_CHAR_RE = /[\u180e\u200b\u200c\u2060-\u2064\ufeff]|(?<!\p{Extended_Pictographic}[\ufe0e\ufe0f]?|\p{Emoji_Modifier})\u200d|\u200d(?!\p{Extended_Pictographic})/u;
export const hasUnsafeBoundaryChars = (s) => typeof s === 'string' && (CONTROL_CHAR_RE.test(s) || BIDI_CHAR_RE.test(s) || ZERO_WIDTH_CHAR_RE.test(s));
const HUMAN_AUTHOR_RE = /^human\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const JUNK = new Set(['.DS_Store', 'Thumbs.db']);
const EXCLUDED_DISTRIBUTED_TOP_DIRS = new Set(['evals']);
const FORBIDDEN_SUITE_ENTRIES = new Set(['.git', 'node_modules']);
const OPEN_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const LOCKED_REGISTRY_URL = new URL('../config/locked-upstream-skills.json', import.meta.url);

// Canonical <provider>/<model> registry mirrored from runner/policy.json and
// parity-tested in test/lib/skill-provenance.test.mjs so lib/ never imports
// TypeScript runner/src/.
export const CANONICAL_MODELS = Object.freeze({
  'anthropic/claude-opus-5-5': Object.freeze({
    policyKey: 'claude-opus-5-5',
    provider: 'anthropic',
    roles: Object.freeze(['subject', 'judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'google/gemini-4-carbon': Object.freeze({
    policyKey: 'google/gemini-4-carbon',
    provider: 'openrouter',
    roles: Object.freeze(['subject']),
    active: true,
    retired: false,
  }),
  'google/gemini-4-neon': Object.freeze({
    policyKey: 'google/gemini-4-neon',
    provider: 'openrouter',
    roles: Object.freeze(['subject']),
    active: true,
    retired: false,
  }),
  'particle-ai/particle-1': Object.freeze({
    policyKey: 'particle-ai/particle-1',
    provider: 'openrouter',
    roles: Object.freeze(['subject']),
    active: true,
    retired: false,
  }),
  'anthropic/claude-fable-5-2': Object.freeze({
    policyKey: 'claude-fable-5-2',
    provider: 'anthropic',
    roles: Object.freeze(['subject', 'judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'openai/gpt-6.3-astra': Object.freeze({
    policyKey: 'gpt-6.3-astra',
    provider: 'openai',
    roles: Object.freeze(['judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'google/gemini-4-hydrogen': Object.freeze({
    policyKey: 'gemini-4-hydrogen',
    provider: 'google',
    roles: Object.freeze(['fast']),
    active: true,
    retired: false,
  }),
  'openai/gpt-6.2-astra': Object.freeze({
    policyKey: 'gpt-6.2-astra',
    provider: 'openai',
    roles: Object.freeze(['subject', 'judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'x-ai/grok-4.7': Object.freeze({
    policyKey: 'x-ai/grok-4.7',
    provider: 'openrouter',
    roles: Object.freeze(['judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'meta/muse-spark-1.3': Object.freeze({
    policyKey: 'meta/muse-spark-1.3',
    provider: 'openrouter',
    roles: Object.freeze(['judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'deepseek/deepseek-v4-pro': Object.freeze({
    policyKey: 'deepseek/deepseek-v4-pro',
    provider: 'openrouter',
    roles: Object.freeze(['judge', 'adjudicator']),
    active: true,
    retired: false,
  }),
  'openai/gpt-6-luna': Object.freeze({
    policyKey: 'gpt-6-luna',
    provider: 'openai',
    roles: Object.freeze(['usersim']),
    active: true,
    retired: false,
  }),
  'openai/gpt-6.2-sol': Object.freeze({
    policyKey: 'gpt-6.2-sol',
    provider: 'openai',
    roles: Object.freeze(['subject']),
    active: false,
    retired: true,
  }),
});

export const MODEL_CROSSWALK = Object.freeze({
  'claude-opus-5-5': 'anthropic/claude-opus-5-5',
  'anthropic/claude-opus-5-5': 'anthropic/claude-opus-5-5',
  'opus-5-5': 'anthropic/claude-opus-5-5',
  'claude-fable-5-2': 'anthropic/claude-fable-5-2',
  'anthropic/claude-fable-5-2': 'anthropic/claude-fable-5-2',
  'fable-5-2': 'anthropic/claude-fable-5-2',
  'google/gemini-4-carbon': 'google/gemini-4-carbon',
  'gemini-4-carbon': 'google/gemini-4-carbon',
  'google/gemini-4-neon': 'google/gemini-4-neon',
  'gemini-4-neon': 'google/gemini-4-neon',
  'particle-ai/particle-1': 'particle-ai/particle-1',
  'particle-1': 'particle-ai/particle-1',
  'gpt-6.3-astra': 'openai/gpt-6.3-astra',
  'openai/gpt-6.3-astra': 'openai/gpt-6.3-astra',
  'gemini-4-hydrogen': 'google/gemini-4-hydrogen',
  'google/gemini-4-hydrogen': 'google/gemini-4-hydrogen',
  'gpt-6.2-astra': 'openai/gpt-6.2-astra',
  'openai/gpt-6.2-astra': 'openai/gpt-6.2-astra',
  'astra': 'openai/gpt-6.2-astra',
  'x-ai/grok-4.7': 'x-ai/grok-4.7',
  'grok-4.7': 'x-ai/grok-4.7',
  'meta/muse-spark-1.3': 'meta/muse-spark-1.3',
  'muse-spark-1.3': 'meta/muse-spark-1.3',
  'deepseek/deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
  'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
  'gpt-6-luna': 'openai/gpt-6-luna',
  'openai/gpt-6-luna': 'openai/gpt-6-luna',
  'luna': 'openai/gpt-6-luna',
  'gpt-6.2-sol': 'openai/gpt-6.2-sol',
  'openai/gpt-6.2-sol': 'openai/gpt-6.2-sol',
  'sol': 'openai/gpt-6.2-sol',
});

export class ProvenanceError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'ProvenanceError';
    this.code = code;
    this.exit = opts.exit ?? 1;
    this.side = opts.side ?? 'none';
    this.fix = opts.fix;
    this.context = opts.context ?? {};
    this.cause = opts.cause;
  }
}

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decodeUtf8Strict(buf) {
  try {
    return { ok: true, text: UTF8_FATAL.decode(buf) };
  } catch {
    return { ok: false, text: null };
  }
}

export function formatUtcDate(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

export function normalizeAuthorModel(raw, { allowHuman = true, allowPreProvenance = true } = {}) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'author model must be a non-empty string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'author model must not be empty' };
  if (trimmed === 'unknown/pre-provenance') {
    return allowPreProvenance
      ? { ok: true, canonical: 'unknown/pre-provenance', kind: 'pre-provenance' }
      : { ok: false, error: 'unknown/pre-provenance is not allowed in this context' };
  }
  if (HUMAN_AUTHOR_RE.test(trimmed)) {
    return allowHuman
      ? { ok: true, canonical: trimmed, kind: 'human' }
      : { ok: false, error: 'human/<slug> is not allowed as a model entry' };
  }
  const normalizedKey = trimmed.toLowerCase().replace(/^([a-z0-9._-]+):([a-z0-9._-]+)$/, '$1/$2');
  const mapped = Object.hasOwn(MODEL_CROSSWALK, normalizedKey) ? MODEL_CROSSWALK[normalizedKey] : null;
  if (mapped) {
    const info = CANONICAL_MODELS[mapped];
    return { ok: true, canonical: mapped, kind: 'model', retired: info.retired, info };
  }
  return {
    ok: false,
    error: 'unknown model ' + JSON.stringify(printable(trimmed)) + ' (expected canonical <provider>/<model> from crosswalk' + (allowHuman ? ', human/<slug>' : '') + (allowPreProvenance ? ', or unknown/pre-provenance' : '') + ')',
  };
}

export function validateCanonicalAuthoredBy(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, error: 'authored_by must be a non-empty string' };
  }
  const trimmed = value.trim();
  if (trimmed === 'unknown/pre-provenance') return { ok: true, canonical: trimmed };
  if (HUMAN_AUTHOR_RE.test(trimmed)) return { ok: true, canonical: trimmed };
  if (Object.hasOwn(CANONICAL_MODELS, trimmed)) return { ok: true, canonical: trimmed };
  const norm = normalizeAuthorModel(trimmed);
  if (norm.ok) {
    return {
      ok: false,
      error: 'authored_by must use canonical <provider>/<model> form ' + JSON.stringify(norm.canonical) + ' (got ' + JSON.stringify(printable(trimmed)) + ')',
    };
  }
  return { ok: false, error: norm.error };
}

export function validateCanonicalPanelModel(value) {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, error: 'eval.panel entries must be non-empty strings' };
  }
  const trimmed = value.trim();
  if (Object.hasOwn(CANONICAL_MODELS, trimmed)) return { ok: true, canonical: trimmed };
  const norm = normalizeAuthorModel(trimmed, { allowHuman: false, allowPreProvenance: false });
  if (norm.ok) {
    return {
      ok: false,
      error: 'eval.panel entry must use canonical <provider>/<model> form ' + JSON.stringify(norm.canonical) + ' (got ' + JSON.stringify(printable(trimmed)) + ')',
    };
  }
  return { ok: false, error: norm.error };
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

export function isValidCalendarIsoDate(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function isQuotedYamlDateToken(rawRest) {
  if (typeof rawRest !== 'string') return false;
  const trimmed = rawRest.trim().replace(/\s+#.*$/, '').trim();
  return /^"\d{4}-\d{2}-\d{2}"$/.test(trimmed) || /^'\d{4}-\d{2}-\d{2}'$/.test(trimmed);
}

// Zero-dependency strict Gregorian YYYY-MM-DD validator. Rejects Date coercions,
// unquoted YAML date literals (when rawYamlRest is supplied), impossible calendar
// dates such as 2026-02-30, and dates beyond UTC today + 1 day.
export function validateIsoDate(value, { nowUtc = Date.now(), rawYamlRest = null, minYear = 2020 } = {}) {
  if (value instanceof Date || typeof value !== 'string') {
    return { ok: false, error: 'date must be a quoted YYYY-MM-DD string (not an unquoted YAML date or non-string)' };
  }
  if (rawYamlRest !== null && !isQuotedYamlDateToken(rawYamlRest)) {
    return { ok: false, error: 'date must be a quoted YAML string like "YYYY-MM-DD" so YAML parsers never coerce it to a Date' };
  }
  const m = ISO_DATE_RE.exec(value);
  if (!m) {
    return { ok: false, error: 'date ' + JSON.stringify(printable(value)) + ' must match strict YYYY-MM-DD' };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < minYear) {
    return { ok: false, error: 'date ' + value + ' is before ' + minYear + '-01-01' };
  }
  if (month < 1 || month > 12) {
    return { ok: false, error: 'date ' + value + ' has invalid month ' + m[2] };
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    return { ok: false, error: 'date ' + value + ' is not a valid calendar date (month ' + m[2] + ' of ' + year + ' has ' + maxDay + ' days)' };
  }
  const parsedMs = Date.UTC(year, month - 1, day);
  const nowDate = new Date(nowUtc);
  const utcTodayMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
  const maxAllowedMs = utcTodayMs + 86_400_000;
  if (parsedMs > maxAllowedMs) {
    return { ok: false, error: 'date ' + value + ' is more than 1 day ahead of UTC today (' + formatUtcDate(nowUtc) + ')' };
  }
  return { ok: true, date: value };
}

function findSymlinkAncestor(targetPath, trustedBases = []) {
  const normalized = path.resolve(targetPath);
  const parsed = path.parse(normalized);
  const bases = [
    path.resolve(os.tmpdir()),
    ...trustedBases.filter(Boolean).map((b) => path.resolve(b)),
  ];
  const parts = normalized.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) {
      const isFinal = i === parts.length - 1;
      const isTrustedPrefix = !isFinal && (
        bases.some((b) => b === cur || b.startsWith(cur + path.sep)) ||
        (process.platform === 'darwin' && (cur === '/tmp' || cur === '/var' || cur === '/etc'))
      );
      if (!isTrustedPrefix) return cur;
    }
  }
  return null;
}

function statRegularNoFollow(absPath) {
  let fd;
  try {
    fd = fs.openSync(absPath, OPEN_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: st.isFIFO() ? 'fifo' : 'not-regular-file' };
    return { ok: true, mode: st.mode & 0o777 };
  } catch (e) {
    if (e?.code === 'ELOOP') return { ok: false, reason: 'symlink' };
    if (e?.code === 'ENOENT') return { ok: false, reason: 'missing' };
    return { ok: false, reason: e?.code ?? 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function safeReadRegularBytes(absPath, { maxBytes = SKILL_FILE_CAP_BYTES } = {}) {
  let fd;
  try {
    fd = fs.openSync(absPath, OPEN_NOFOLLOW);
  } catch (e) {
    if (e.code === 'ELOOP') return { ok: false, reason: 'symlink' };
    if (e.code === 'ENOENT') return { ok: false, reason: 'missing' };
    return { ok: false, reason: e.code ?? 'unreadable' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: st.isFIFO() ? 'fifo' : 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'too-large', size: st.size };
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(65_536, Math.max(1, maxBytes + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too-large', size: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, buffer: Buffer.concat(chunks, total), size: total, mode: st.mode & 0o777 };
  } catch (e) {
    return { ok: false, reason: e.code ?? 'unreadable' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// Loads config/locked-upstream-skills.json strictly fail-closed. Works with the
// repository checkout absent by resolving relative to this module's location.
export function loadLockedUpstreamSkills({ root = null, filePath = null } = {}) {
  const target = filePath
    ? path.resolve(filePath)
    : root
      ? path.resolve(root, 'config', 'locked-upstream-skills.json')
      : fileURLToPath(LOCKED_REGISTRY_URL);

  const trustedBases = root ? [path.resolve(root)] : [path.dirname(path.dirname(target))];
  const sym = findSymlinkAncestor(target, trustedBases);
  if (sym) {
    throw new ProvenanceError(
      'GSKILLS_LOCKED_REGISTRY_INVALID',
      'Locked upstream skill registry refuses symbolic links (' + printable(target) + ').',
      { fix: 'Replace the symbolic link at config/locked-upstream-skills.json with the shipped regular JSON file (or run gskills sync).' },
    );
  }

  const read = safeReadRegularBytes(target, { maxBytes: 1024 * 1024 });
  if (!read.ok) {
    throw new ProvenanceError(
      'GSKILLS_LOCKED_REGISTRY_INVALID',
      'Locked upstream skill registry is missing or unreadable (' + read.reason + '): ' + printable(target) + '.',
      { fix: 'Restore config/locked-upstream-skills.json or run gskills sync to repair your runtime.' },
    );
  }

  let doc;
  try {
    doc = JSON.parse(read.buffer.toString('utf8'));
  } catch (e) {
    throw new ProvenanceError(
      'GSKILLS_LOCKED_REGISTRY_INVALID',
      'Locked upstream skill registry contains invalid JSON: ' + (e?.message ?? String(e)),
      { fix: 'Restore valid JSON at config/locked-upstream-skills.json or run gskills sync.', cause: e },
    );
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schema_version !== 1) {
    throw new ProvenanceError(
      'GSKILLS_LOCKED_REGISTRY_INVALID',
      'Locked upstream skill registry must be a JSON object with schema_version: 1.',
      { fix: 'Restore config/locked-upstream-skills.json from the gskills release.' },
    );
  }
  if (!Array.isArray(doc.skills) || doc.skills.length === 0) {
    throw new ProvenanceError(
      'GSKILLS_LOCKED_REGISTRY_INVALID',
      'Locked upstream skill registry must contain a non-empty skills array.',
      { fix: 'Restore config/locked-upstream-skills.json from the gskills release.' },
    );
  }

  const set = new Set();
  for (const item of doc.skills) {
    if (typeof item !== 'string' || !SLUG_RE.test(item)) {
      throw new ProvenanceError(
        'GSKILLS_LOCKED_REGISTRY_INVALID',
        'Locked upstream skill registry contains an invalid skill slug: ' + JSON.stringify(printable(String(item))),
        { fix: 'Fix config/locked-upstream-skills.json to list only lowercase kebab-case skill slugs.' },
      );
    }
    if (set.has(item)) {
      throw new ProvenanceError(
        'GSKILLS_LOCKED_REGISTRY_INVALID',
        'Locked upstream skill registry contains duplicate skill slug: ' + item,
        { fix: 'Deduplicate config/locked-upstream-skills.json.' },
      );
    }
    set.add(item);
  }

  return {
    skills: set,
    list: [...set].sort(),
    path: target,
    sha256: sha256Hex(read.buffer),
  };
}

export function isLockedUpstreamSkill(slug, opts = {}) {
  if (typeof slug !== 'string' || !slug) return false;
  const reg = opts.lockedSkills instanceof Set ? opts.lockedSkills : loadLockedUpstreamSkills(opts).skills;
  return reg.has(slug);
}

// Fail-closed locked-upstream check across explicit slug candidates, directory
// basename, and SKILL.md frontmatter name: (throws GSKILLS_LOCKED_REGISTRY_INVALID
// if the registry file is missing or corrupt).
export function detectLockedUpstreamSkill(skillDir, candidateSlugs = [], opts = {}) {
  const reg = opts.lockedSkills instanceof Set ? opts.lockedSkills : loadLockedUpstreamSkills(opts).skills;
  const candidates = [];
  for (const s of candidateSlugs) {
    if (typeof s === 'string' && s.trim()) candidates.push(s.trim());
  }
  if (skillDir) {
    const absDir = path.resolve(skillDir);
    candidates.push(path.basename(absDir));
    const mdRead = safeReadRegularBytes(path.join(absDir, 'SKILL.md'), { maxBytes: SKILL_FILE_CAP_BYTES });
    if (mdRead.ok) {
      const fm = readFrontmatter(mdRead.buffer.toString('utf8'));
      if (typeof fm.data?.name === 'string' && fm.data.name.trim()) candidates.push(fm.data.name.trim());
    }
  }
  for (const c of candidates) {
    if (reg.has(c)) return c;
  }
  return null;
}

// Splits a SKILL.md into frontmatter lines, fence metadata, and exact body text.
export function splitSkillDocument(text) {
  const raw = String(text ?? '');
  const hasBom = raw.startsWith('\uFEFF');
  const clean = hasBom ? raw.slice(1) : raw;
  const lineRe = /[^\r\n]*(?:\r\n|\n|$)/g;
  const segments = [];
  let m;
  while ((m = lineRe.exec(clean)) !== null) {
    if (m[0] === '' && lineRe.lastIndex >= clean.length) break;
    const full = m[0];
    const lineEol = full.endsWith('\r\n') ? '\r\n' : full.endsWith('\n') ? '\n' : '';
    const content = lineEol ? full.slice(0, -lineEol.length) : full;
    segments.push({ content, eol: lineEol, endOffset: lineRe.lastIndex });
    if (lineRe.lastIndex >= clean.length) break;
  }
  if (!segments.length || !/^---[ \t]*$/.test(segments[0].content)) {
    const eol = clean.includes('\r\n') ? '\r\n' : '\n';
    return { hasFrontmatter: false, hasBom, eol, fmLines: [], body: clean, closingLineIndex: -1 };
  }
  let end = -1;
  for (let i = 1; i < segments.length; i++) {
    if (/^---[ \t]*$/.test(segments[i].content)) { end = i; break; }
  }
  if (end < 0) {
    const eol = segments.some((s) => s.eol === '\r\n') ? '\r\n' : '\n';
    return { hasFrontmatter: false, unclosed: true, hasBom, eol, fmLines: [], body: clean, closingLineIndex: -1 };
  }
  const fmSegments = segments.slice(0, end + 1);
  const eol = fmSegments.some((s) => s.eol === '\r\n') ? '\r\n' : '\n';
  const fmLines = segments.slice(1, end).map((s) => s.content);
  const body = clean.slice(segments[end].endOffset);
  return { hasFrontmatter: true, hasBom, eol, fmLines, body, closingLineIndex: end };
}

// Extracts top-level key blocks from frontmatter lines.
// Each block is { key, start, end, lines, rawRest }.
function parseTopLevelBlocks(fmLines) {
  const blocks = [];
  let i = 0;
  const isTopKey = (line) => /^[A-Za-z_][A-Za-z0-9_.-]*:/.test(line);
  while (i < fmLines.length) {
    const line = fmLines[i];
    const m = /^([A-Za-z_][A-Za-z0-9_.-]*):(.*)$/.exec(line);
    if (!m) {
      blocks.push({ key: null, start: i, end: i + 1, lines: [line], rawRest: '' });
      i++;
      continue;
    }
    const start = i;
    const key = m[1];
    const rawRest = m[2] ?? '';
    const headerVal = rawRest.replace(/#.*$/, '').trim();
    const emptyHeader = headerVal === '';
    const keepChomp = /^[|>](?:[1-9]?\+|\+[1-9]?)$/.test(headerVal);
    const isContinuation = (candidate) => /^\s/.test(candidate) || (emptyHeader && /^-(?:\s|$)/.test(candidate));
    i++;
    while (i < fmLines.length) {
      const next = fmLines[i];
      if (isTopKey(next)) break;
      if (isContinuation(next) || (keepChomp && next.trim() === '')) {
        i++;
        continue;
      }
      if (next.trim() === '' || /^#/.test(next)) {
        let look = i + 1;
        while (look < fmLines.length && (fmLines[look].trim() === '' || /^#/.test(fmLines[look]))) look++;
        if (look >= fmLines.length || isTopKey(fmLines[look]) || !isContinuation(fmLines[look])) break;
        i++;
        continue;
      }
      break;
    }
    blocks.push({ key, start, end: i, lines: fmLines.slice(start, i), rawRest });
  }
  return blocks;
}

// Strips ONLY authored_by, updated_at, and eval from SKILL.md frontmatter so
// stamping provenance/eval metadata never invalidates eval.skill_sha256, while
// any edit to description, triggers, when_to_use, do_not_use_when, composes,
// or body prose immediately changes the content digest.
export function stripProvenanceFrontmatter(skillMdText) {
  const split = splitSkillDocument(skillMdText);
  if (!split.hasFrontmatter) return String(skillMdText ?? '');
  const drop = new Set(PROVENANCE_FRONTMATTER_KEYS);
  const blocks = parseTopLevelBlocks(split.fmLines);
  const keptLines = [];
  for (const b of blocks) {
    if (b.key && drop.has(b.key)) continue;
    // Skip standalone blank-only separator lines between top-level blocks,
    // while preserving internal blank lines inside YAML block scalars (| / >)
    // and trailing blank lines on keep-chomping scalars (|+ / >+).
    if (b.key === null && b.lines.every((l) => l.trim() === '')) continue;
    const headerVal = b.rawRest.replace(/#.*$/, '').trim();
    const keepTrailingBlanks = /^[|>](?:[1-9]?\+|\+[1-9]?)$/.test(headerVal);
    let end = b.lines.length;
    if (!keepTrailingBlanks) {
      while (end > 0 && b.lines[end - 1].trim() === '') end--;
    }
    for (let idx = 0; idx < end; idx++) keptLines.push(b.lines[idx]);
  }
  const canonicalFm = keptLines.join('\n');
  const canonicalBody = split.body.replace(/\r\n/g, '\n');
  return '---\n' + canonicalFm + '\n---\n' + canonicalBody;
}

export function computeSkillContentDigestDetail(skillDir, { skillMdTextOverride = null, trustedBases = [] } = {}) {
  const absDir = path.resolve(skillDir);
  const rootSym = findSymlinkAncestor(absDir, trustedBases);
  if (rootSym) {
    throw new ProvenanceError(
      'GSKILLS_PROVENANCE_INVALID',
      'Refused symbolic link while computing skill digest: ' + printable(absDir),
      { exit: 2, fix: 'Use a plain directory without symbolic links.' },
    );
  }
  const rootSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!rootSt || !rootSt.isDirectory() || rootSt.isSymbolicLink()) {
    throw new ProvenanceError(
      'GSKILLS_PROVENANCE_INVALID',
      'Skill directory does not exist or is not a plain directory: ' + printable(absDir),
      { exit: 2, fix: 'Pass a valid skill folder containing SKILL.md.' },
    );
  }

  const realRoot = fs.realpathSync(absDir);
  const entries = [];
  const walk = (dir, rel) => {
    const children = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of children) {
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        if (!rel && EXCLUDED_DISTRIBUTED_TOP_DIRS.has(e.name)) continue;
        throw new ProvenanceError(
          'GSKILLS_PROVENANCE_INVALID',
          'Skill folder contains a symbolic link (' + printable(r) + '); refusing to hash.',
          { exit: 2, fix: 'Remove or replace the symbolic link ' + printable(r) + ' with a regular file.' },
        );
      }
      if (lst.isDirectory()) {
        if (!rel && EXCLUDED_DISTRIBUTED_TOP_DIRS.has(e.name)) continue;
        const realSub = fs.realpathSync(full);
        if (realSub !== realRoot && !realSub.startsWith(realRoot + path.sep)) {
          throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'Directory escapes skill folder: ' + printable(r), { exit: 2 });
        }
        walk(full, r);
      } else if (lst.isFile()) {
        if (JUNK.has(e.name)) continue;
        if (r === 'SKILL.md' && skillMdTextOverride !== null) {
          if (typeof skillMdTextOverride !== 'string' || skillMdTextOverride.includes('\0')) {
            throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'SKILL.md contains NUL bytes.', { exit: 2 });
          }
          const mdStat = statRegularNoFollow(full);
          if (!mdStat.ok) {
            throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'Could not read SKILL.md (' + mdStat.reason + ').', { exit: 2 });
          }
          const fileMode = (mdStat.mode & 0o111) !== 0 ? '100755' : '100644';
          const stripped = stripProvenanceFrontmatter(skillMdTextOverride);
          entries.push([r, fileMode, sha256Hex(Buffer.from(stripped, 'utf8'))]);
          continue;
        }
        const read = safeReadRegularBytes(full, { maxBytes: 16 << 20 });
        if (!read.ok) {
          throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'Could not read ' + printable(r) + ' (' + read.reason + ').', { exit: 2 });
        }
        const fileMode = (read.mode & 0o111) !== 0 ? '100755' : '100644';
        if (r === 'SKILL.md') {
          if (read.buffer.includes(0)) {
            throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'SKILL.md contains NUL bytes.', { exit: 2 });
          }
          const dec = decodeUtf8Strict(read.buffer);
          if (!dec.ok) {
            throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'SKILL.md contains invalid UTF-8 bytes.', { exit: 2 });
          }
          const stripped = stripProvenanceFrontmatter(dec.text);
          entries.push([r, fileMode, sha256Hex(Buffer.from(stripped, 'utf8'))]);
        } else {
          entries.push([r, fileMode, sha256Hex(read.buffer)]);
        }
      }
    }
  };
  walk(absDir, '');
  if (!entries.some(([p]) => p === 'SKILL.md')) {
    throw new ProvenanceError('GSKILLS_PROVENANCE_INVALID', 'Skill folder has no SKILL.md: ' + printable(absDir), { exit: 2 });
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    sha256: sha256Hex(JSON.stringify(entries)),
    files: Object.fromEntries(entries.map(([r, _mode, h]) => [r, h])),
  };
}

export function computeSkillContentDigest(skillDir, opts = {}) {
  return computeSkillContentDigestDetail(skillDir, opts).sha256;
}

function locateSkillDir(slug, skillsRoots) {
  if (!SLUG_RE.test(slug)) return null;
  for (const root of skillsRoots) {
    if (!root) continue;
    const candidate = path.join(root, slug);
    try {
      const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (st && st.isDirectory() && !st.isSymbolicLink() && fs.lstatSync(path.join(candidate, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function resolveComposesDepDir(depRef, skillsRoots) {
  const colon = depRef.indexOf(':');
  if (colon < 0) {
    return locateSkillDir(depRef, skillsRoots);
  }
  // Mirror compose.ts: bare fallback is permitted only for gsk: portable refs;
  // arbitrary namespaces (e.g. partner:helper) never bind to bare skills.
  const ns = depRef.slice(0, colon);
  const bare = depRef.slice(colon + 1);
  if (ns !== 'gsk' || !SLUG_RE.test(bare)) return null;
  return locateSkillDir(bare, skillsRoots);
}

// Hashes the transitive required composes: closure of skillDir (or returns
// EMPTY_CLOSURE_SHA256 for primitive/optional-only skills).
export function computeClosureDigest(skillDir, { skillsRoots = [], trustedBases = [], skillMdTextOverride = null } = {}) {
  const absDir = path.resolve(skillDir);
  let rootSym;
  try {
    rootSym = findSymlinkAncestor(absDir, trustedBases);
  } catch (err) {
    return { ok: false, digest: null, missing: [], error: 'Could not inspect skill directory: ' + printable(err?.message ?? String(err)), children: [] };
  }
  if (rootSym) {
    return { ok: false, digest: null, missing: [], error: 'Refused symbolic link while computing closure digest: ' + printable(absDir), children: [] };
  }
  let rootSt;
  try {
    rootSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  } catch (err) {
    return { ok: false, digest: null, missing: [], error: 'Could not inspect skill directory: ' + printable(err?.message ?? String(err)), children: [] };
  }
  if (!rootSt || !rootSt.isDirectory() || rootSt.isSymbolicLink()) {
    return { ok: false, digest: null, missing: [], error: 'Skill directory does not exist or is not a plain directory: ' + printable(absDir), children: [] };
  }
  const roots = [...new Set([path.dirname(absDir), ...skillsRoots.filter(Boolean).map((r) => path.resolve(r))])];
  const rootMdPath = path.join(absDir, 'SKILL.md');
  let rootText;
  if (skillMdTextOverride !== null) {
    if (typeof skillMdTextOverride !== 'string' || skillMdTextOverride.includes('\0')) {
      return { ok: false, digest: null, missing: [], error: 'SKILL.md contains NUL bytes', children: [] };
    }
    const mdStat = statRegularNoFollow(rootMdPath);
    if (!mdStat.ok) {
      return { ok: false, digest: null, missing: [], error: 'Could not read SKILL.md (' + mdStat.reason + ')', children: [] };
    }
    rootText = skillMdTextOverride;
  } else {
    const rootRead = safeReadRegularBytes(rootMdPath, { maxBytes: SKILL_FILE_CAP_BYTES });
    if (!rootRead.ok) {
      return { ok: false, digest: null, missing: [], error: 'Could not read SKILL.md (' + rootRead.reason + ')', children: [] };
    }
    if (rootRead.buffer.includes(0)) {
      return { ok: false, digest: null, missing: [], error: 'SKILL.md contains NUL bytes', children: [] };
    }
    const rootDec = decodeUtf8Strict(rootRead.buffer);
    if (!rootDec.ok) {
      return { ok: false, digest: null, missing: [], error: 'SKILL.md contains invalid UTF-8 bytes', children: [] };
    }
    rootText = rootDec.text;
  }
  const rootFm = readFrontmatter(rootText);
  if (rootFm.problems.length) {
    return {
      ok: false,
      digest: null,
      missing: [],
      error: 'invalid frontmatter in SKILL.md (line ' + rootFm.problems[0].line + ': ' + rootFm.problems[0].why + ')',
      children: [],
    };
  }
  let realRootDir;
  try {
    realRootDir = fs.realpathSync(absDir);
  } catch (err) {
    return { ok: false, digest: null, missing: [], error: 'Could not resolve skill directory: ' + printable(err?.message ?? String(err)), children: [] };
  }
  const rootSlug = typeof rootFm.data?.name === 'string' ? rootFm.data.name : path.basename(absDir);
  const visited = new Set([rootSlug]);
  const traversedDirs = new Set([realRootDir]);
  const queue = [];
  const missing = [];
  const children = [];

  const enqueueRequired = (fmData, ownerSlug) => {
    if (!fmData || !Object.hasOwn(fmData, 'composes')) return null;
    const parsed = parseComposes(fmData.composes);
    if (parsed.problems.length) {
      return 'invalid composes in ' + ownerSlug + ': ' + parsed.problems[0];
    }
    for (const dep of parsed.composes) {
      if (dep.mode !== 'required') continue;
      const depRef = dep.skill;
      if (!visited.has(depRef)) {
        visited.add(depRef);
        queue.push(depRef);
      }
    }
    return null;
  };

  const rootComposesErr = enqueueRequired(rootFm.data, rootSlug);
  if (rootComposesErr) {
    return { ok: false, digest: null, missing: [], error: rootComposesErr, children: [] };
  }

  while (queue.length) {
    const depRef = queue.shift();
    const depDir = resolveComposesDepDir(depRef, roots);
    if (!depDir) {
      missing.push(depRef);
      continue;
    }
    let realDepDir = depDir;
    try {
      realDepDir = fs.realpathSync(depDir);
    } catch (err) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'unreadable required composes dependency ' + depRef + ': ' + printable(err?.message ?? String(err)),
        children: [],
      };
    }
    if (realDepDir === realRootDir) continue;
    let depDigest;
    try {
      depDigest = computeSkillContentDigest(depDir, { trustedBases });
    } catch (err) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'unreadable required composes dependency ' + depRef + ': ' + printable(err?.message ?? String(err)),
        children: [],
      };
    }
    children.push([depRef, depDigest]);
    if (traversedDirs.has(realDepDir)) continue;
    traversedDirs.add(realDepDir);
    const depRead = safeReadRegularBytes(path.join(depDir, 'SKILL.md'), { maxBytes: SKILL_FILE_CAP_BYTES });
    if (!depRead.ok) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'could not read SKILL.md of required composes dependency ' + depRef + ' (' + depRead.reason + ')',
        children: [],
      };
    }
    if (depRead.buffer.includes(0)) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'required composes dependency ' + depRef + ' SKILL.md contains NUL bytes',
        children: [],
      };
    }
    const depDec = decodeUtf8Strict(depRead.buffer);
    if (!depDec.ok) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'required composes dependency ' + depRef + ' SKILL.md contains invalid UTF-8 bytes',
        children: [],
      };
    }
    const depFm = readFrontmatter(depDec.text);
    if (depFm.problems.length) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'invalid frontmatter in required composes dependency ' + depRef + ' (line ' + depFm.problems[0].line + ': ' + depFm.problems[0].why + ')',
        children: [],
      };
    }
    const depComposesErr = enqueueRequired(depFm.data, depRef);
    if (depComposesErr) {
      return { ok: false, digest: null, missing: [], error: depComposesErr, children: [] };
    }
  }

  if (missing.length) {
    return { ok: false, digest: null, missing: missing.sort(), children: [] };
  }
  if (!children.length) {
    return { ok: true, digest: EMPTY_CLOSURE_SHA256, children: [] };
  }
  children.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    ok: true,
    digest: sha256Hex('gskills-closure-v1\n' + JSON.stringify(children)),
    children,
  };
}

// Computes the live eval suite digest mirroring the co-located runner's exact
// staging contract under <skillDir>/evals/: validated manifest.json, ONLY the
// referenced manifest.tasks[].file entries (wherever placed inside evals/),
// optional tasks.ext.json sidecar, fixtures/**, and the complete staged grader
// tree (every other non-symlink regular file under evals/ outside top-level
// tasks, fixtures, manifest.json, tasks.ext.json). Unreferenced files inside
// evals/tasks/ and outputs outside evals/ stay inert.
export function computeSuiteDigest(skillDir, { slug = null, trustedBases = [] } = {}) {
  const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const unavailable = (reason, error = null, passThreshold = DEFAULT_PASS_THRESHOLD) => ({
    available: false,
    reason,
    ...(error ? { error } : {}),
    digest: null,
    pass_threshold: passThreshold,
    filesCount: 0,
  });

  const absDir = path.resolve(skillDir);
  const evalsDir = path.join(absDir, 'evals');
  let evalsSym;
  try {
    evalsSym = findSymlinkAncestor(evalsDir, trustedBases);
  } catch (err) {
    return unavailable('unreadable_file', 'evals/: ' + (err?.code ?? 'unreadable'));
  }
  if (evalsSym) {
    return unavailable('symlink_refused', 'evals/ has a symbolic link ancestor');
  }
  let st;
  try {
    st = fs.lstatSync(evalsDir, { throwIfNoEntry: false });
  } catch (err) {
    return unavailable('unreadable_file', 'evals/: ' + (err?.code ?? 'unreadable'));
  }
  if (!st) {
    return unavailable('no_evals_dir');
  }
  if (st.isSymbolicLink()) {
    return unavailable('symlink_refused', 'evals/ is a symbolic link');
  }
  if (!st.isDirectory()) {
    return unavailable('not_a_directory', 'evals/ is not a directory');
  }

  const manifestPath = path.join(evalsDir, 'manifest.json');
  const manifestRead = safeReadRegularBytes(manifestPath, { maxBytes: 1024 * 1024 });
  if (!manifestRead.ok) {
    const reason = manifestRead.reason === 'missing'
      ? 'missing_manifest'
      : manifestRead.reason === 'symlink'
        ? 'symlink_refused'
        : 'unreadable_manifest';
    return unavailable(reason, 'evals/manifest.json: ' + manifestRead.reason);
  }
  if (manifestRead.buffer.includes(0)) {
    return unavailable('invalid_manifest', 'evals/manifest.json contains NUL bytes');
  }
  const manifestDec = decodeUtf8Strict(manifestRead.buffer);
  if (!manifestDec.ok) {
    return unavailable('invalid_manifest', 'evals/manifest.json contains invalid UTF-8 bytes');
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestDec.text);
  } catch (e) {
    return unavailable('invalid_manifest', 'evals/manifest.json is invalid JSON: ' + (e?.message ?? String(e)));
  }
  if (!isPlainObj(manifest)) {
    return unavailable('invalid_manifest', 'evals/manifest.json root must be an object');
  }
  if (manifest.schema_version !== 1) {
    return unavailable('invalid_manifest', 'evals/manifest.json must have schema_version: 1');
  }
  const expectedSlug = typeof slug === 'string' && slug.trim() ? slug.trim() : path.basename(absDir);
  if (typeof manifest.skill !== 'string' || !SLUG_RE.test(manifest.skill)) {
    return unavailable('invalid_manifest', 'evals/manifest.json must declare a valid skill slug');
  }
  if (expectedSlug && manifest.skill !== expectedSlug) {
    return unavailable('invalid_manifest', 'evals/manifest.json skill (' + printable(manifest.skill) + ') does not match skill (' + printable(expectedSlug) + ')');
  }

  let passThreshold = DEFAULT_PASS_THRESHOLD;
  if (manifest.pass_threshold !== undefined) {
    if (typeof manifest.pass_threshold !== 'number' || !Number.isFinite(manifest.pass_threshold) || manifest.pass_threshold <= 0 || manifest.pass_threshold > 1) {
      return unavailable('invalid_pass_threshold', 'evals/manifest.json pass_threshold must be a finite number in (0, 1]');
    }
    passThreshold = manifest.pass_threshold;
  }
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    return unavailable('invalid_manifest', 'evals/manifest.json must contain a non-empty tasks array', passThreshold);
  }

  let realEvals;
  try {
    realEvals = fs.realpathSync(evalsDir);
  } catch (err) {
    return unavailable('unreadable_file', 'evals/: ' + (err?.code ?? 'unreadable'), passThreshold);
  }

  const fileMap = new Map();
  fileMap.set('manifest.json', ['manifest.json', (manifestRead.mode & 0o111) !== 0 ? '100755' : '100644', sha256Hex(manifestRead.buffer)]);

  // Validate and hash optional evals/tasks.ext.json sidecar (mirrors readAuthoredSidecar).
  const sidecarPath = path.join(evalsDir, 'tasks.ext.json');
  let sidecarSt;
  try {
    sidecarSt = fs.lstatSync(sidecarPath, { throwIfNoEntry: false });
  } catch (err) {
    return unavailable('unreadable_file', 'evals/tasks.ext.json: ' + (err?.code ?? 'unreadable'), passThreshold);
  }
  if (sidecarSt) {
    if (sidecarSt.isSymbolicLink()) {
      return unavailable('symlink_refused', 'evals/tasks.ext.json is a symbolic link', passThreshold);
    }
    if (!sidecarSt.isFile()) {
      return unavailable('invalid_sidecar', 'evals/tasks.ext.json is not a regular file', passThreshold);
    }
    const sidecarRead = safeReadRegularBytes(sidecarPath, { maxBytes: 16 << 20 });
    if (!sidecarRead.ok) {
      return unavailable(sidecarRead.reason === 'symlink' ? 'symlink_refused' : 'unreadable_file', 'evals/tasks.ext.json: ' + sidecarRead.reason, passThreshold);
    }
    if (sidecarRead.buffer.includes(0)) {
      return unavailable('invalid_sidecar', 'evals/tasks.ext.json contains NUL bytes', passThreshold);
    }
    const sidecarDec = decodeUtf8Strict(sidecarRead.buffer);
    if (!sidecarDec.ok) {
      return unavailable('invalid_sidecar', 'evals/tasks.ext.json contains invalid UTF-8 bytes', passThreshold);
    }
    let parsedSidecar;
    try {
      parsedSidecar = JSON.parse(sidecarDec.text);
    } catch (e) {
      return unavailable('invalid_sidecar', 'evals/tasks.ext.json is invalid JSON: ' + (e?.message ?? String(e)), passThreshold);
    }
    if (!isPlainObj(parsedSidecar) || !isPlainObj(parsedSidecar.tasks) || Object.values(parsedSidecar.tasks).some((v) => !isPlainObj(v))) {
      return unavailable('invalid_sidecar', 'evals/tasks.ext.json must be an object with a plain-object tasks map', passThreshold);
    }
    fileMap.set('tasks.ext.json', ['tasks.ext.json', (sidecarRead.mode & 0o111) !== 0 ? '100755' : '100644', sha256Hex(sidecarRead.buffer)]);
  }

  let failReason = null;
  let failError = null;
  const walkSubtree = (dir, rel) => {
    if (failReason) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (err) {
      failReason = 'unreadable_file';
      failError = 'evals/' + (rel || '.') + ': ' + (err?.code ?? 'unreadable');
      return;
    }
    for (const e of entries) {
      if (failReason) return;
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (FORBIDDEN_SUITE_ENTRIES.has(e.name)) {
        failReason = 'forbidden_suite_entry';
        failError = 'evals/' + r + ' is not allowed in an eval suite';
        return;
      }
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch (err) {
        failReason = 'unreadable_file';
        failError = 'evals/' + r + ': ' + (err?.code ?? 'unreadable');
        return;
      }
      if (lst.isSymbolicLink()) {
        failReason = 'symlink_refused';
        failError = 'evals/' + r + ' is a symbolic link';
        return;
      }
      if (lst.isDirectory()) {
        let realSub;
        try {
          realSub = fs.realpathSync(full);
        } catch (err) {
          failReason = 'unreadable_file';
          failError = 'evals/' + r + ': ' + (err?.code ?? 'unreadable');
          return;
        }
        if (realSub !== realEvals && !realSub.startsWith(realEvals + path.sep)) {
          failReason = 'path_escape';
          failError = 'evals/' + r + ' escapes evals/';
          return;
        }
        walkSubtree(full, r);
      } else if (lst.isFile()) {
        const read = safeReadRegularBytes(full, { maxBytes: 16 << 20 });
        if (!read.ok) {
          failReason = read.reason === 'symlink' ? 'symlink_refused' : 'unreadable_file';
          failError = 'evals/' + r + ': ' + read.reason;
          return;
        }
        fileMap.set(r, [r, (read.mode & 0o111) !== 0 ? '100755' : '100644', sha256Hex(read.buffer)]);
      } else {
        failReason = 'unreadable_file';
        failError = 'evals/' + r + ' is not a regular file or directory';
        return;
      }
    }
  };

  let topEntries;
  try {
    topEntries = fs.readdirSync(evalsDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch (err) {
    return unavailable('unreadable_file', 'evals/.: ' + (err?.code ?? 'unreadable'), passThreshold);
  }
  for (const e of topEntries) {
    if (failReason) break;
    const full = path.join(evalsDir, e.name);
    if (FORBIDDEN_SUITE_ENTRIES.has(e.name)) {
      failReason = 'forbidden_suite_entry';
      failError = 'evals/' + e.name + ' is not allowed in an eval suite';
      break;
    }
    let lst;
    try {
      lst = fs.lstatSync(full);
    } catch (err) {
      failReason = 'unreadable_file';
      failError = 'evals/' + e.name + ': ' + (err?.code ?? 'unreadable');
      break;
    }
    if (lst.isSymbolicLink()) {
      failReason = 'symlink_refused';
      failError = 'evals/' + e.name + ' is a symbolic link';
      break;
    }
    if (e.name === 'manifest.json' || e.name === 'tasks.ext.json') continue;
    // Top-level tasks/ is not staged into graderDir; only manifest-referenced tasks are hashed below.
    if (e.name === 'tasks') continue;
    if (e.name === 'fixtures') {
      if (!lst.isDirectory()) {
        failReason = 'invalid_fixtures';
        failError = 'evals/fixtures must be a directory';
        break;
      }
      let realSub;
      try {
        realSub = fs.realpathSync(full);
      } catch (err) {
        failReason = 'unreadable_file';
        failError = 'evals/fixtures: ' + (err?.code ?? 'unreadable');
        break;
      }
      if (realSub !== realEvals && !realSub.startsWith(realEvals + path.sep)) {
        failReason = 'path_escape';
        failError = 'evals/fixtures escapes evals/';
        break;
      }
      walkSubtree(full, 'fixtures');
      continue;
    }
    // Every other top-level entry under evals/ is staged into graderDir by stagePublicEvalPack.
    if (lst.isDirectory()) {
      let realSub;
      try {
        realSub = fs.realpathSync(full);
      } catch (err) {
        failReason = 'unreadable_file';
        failError = 'evals/' + e.name + ': ' + (err?.code ?? 'unreadable');
        break;
      }
      if (realSub !== realEvals && !realSub.startsWith(realEvals + path.sep)) {
        failReason = 'path_escape';
        failError = 'evals/' + e.name + ' escapes evals/';
        break;
      }
      walkSubtree(full, e.name);
    } else if (lst.isFile()) {
      const read = safeReadRegularBytes(full, { maxBytes: 16 << 20 });
      if (!read.ok) {
        failReason = read.reason === 'symlink' ? 'symlink_refused' : 'unreadable_file';
        failError = 'evals/' + e.name + ': ' + read.reason;
        break;
      }
      fileMap.set(e.name, [e.name, (read.mode & 0o111) !== 0 ? '100755' : '100644', sha256Hex(read.buffer)]);
    } else {
      failReason = 'unreadable_file';
      failError = 'evals/' + e.name + ' is not a regular file or directory';
      break;
    }
  }
  if (failReason) {
    return unavailable(failReason, failError, passThreshold);
  }

  // Validate and hash every task referenced by manifest.tasks[] wherever placed inside evals/.
  for (const ref of manifest.tasks) {
    if (!isPlainObj(ref)) {
      return unavailable('invalid_manifest', 'evals/manifest.json tasks entries must be objects', passThreshold);
    }
    const rawRel = typeof ref.file === 'string' ? ref.file.trim() : '';
    if (!rawRel || rawRel.startsWith('/') || rawRel.includes('\\') || rawRel.includes('\0') || rawRel.includes('..')) {
      return unavailable('invalid_task_path', 'evals/manifest.json has invalid task path: ' + JSON.stringify(ref.file), passThreshold);
    }
    const normRel = path.posix.normalize(rawRel).replace(/^\.\//, '');
    if (!normRel || normRel === '.' || normRel.startsWith('/') || normRel.startsWith('../') || normRel === '..') {
      return unavailable('invalid_task_path', 'evals/manifest.json has invalid task path: ' + JSON.stringify(ref.file), passThreshold);
    }
    const segs = normRel.split('/');
    if (segs.some((seg) => FORBIDDEN_SUITE_ENTRIES.has(seg))) {
      return unavailable('forbidden_suite_entry', 'evals/' + normRel + ' traverses a forbidden directory', passThreshold);
    }
    let cur = evalsDir;
    for (let i = 0; i < segs.length; i++) {
      cur = path.join(cur, segs[i]);
      const isLast = i === segs.length - 1;
      let segStat;
      try {
        segStat = fs.lstatSync(cur, { throwIfNoEntry: false });
      } catch (err) {
        return unavailable('unreadable_file', 'evals/' + normRel + ': ' + (err?.code ?? 'unreadable'), passThreshold);
      }
      if (!segStat) {
        return unavailable('missing_task', 'evals/' + normRel + ' is missing', passThreshold);
      }
      if (segStat.isSymbolicLink()) {
        return unavailable('symlink_refused', 'evals/' + normRel + ' is or traverses a symbolic link', passThreshold);
      }
      if (!isLast && !segStat.isDirectory()) {
        return unavailable('unreadable_file', 'evals/' + normRel + ' traverses a non-directory', passThreshold);
      }
      if (isLast && !segStat.isFile()) {
        return unavailable('unreadable_file', 'evals/' + normRel + ' is not a regular file', passThreshold);
      }
    }
    let realTask;
    try {
      realTask = fs.realpathSync(cur);
    } catch (err) {
      return unavailable('unreadable_file', 'evals/' + normRel + ': ' + (err?.code ?? 'unreadable'), passThreshold);
    }
    if (!realTask.startsWith(realEvals + path.sep)) {
      return unavailable('path_escape', 'evals/' + normRel + ' escapes evals/', passThreshold);
    }
    const taskRead = safeReadRegularBytes(cur, { maxBytes: 16 << 20 });
    if (!taskRead.ok) {
      const reason = taskRead.reason === 'missing'
        ? 'missing_task'
        : taskRead.reason === 'symlink'
          ? 'symlink_refused'
          : 'unreadable_file';
      return unavailable(reason, 'evals/' + normRel + ': ' + taskRead.reason, passThreshold);
    }
    if (taskRead.buffer.includes(0)) {
      return unavailable('invalid_task', 'evals/' + normRel + ' contains NUL bytes', passThreshold);
    }
    const taskDec = decodeUtf8Strict(taskRead.buffer);
    if (!taskDec.ok) {
      return unavailable('invalid_task', 'evals/' + normRel + ' contains invalid UTF-8 bytes', passThreshold);
    }
    let parsedTask;
    try {
      parsedTask = JSON.parse(taskDec.text);
    } catch (e) {
      return unavailable('invalid_task', 'evals/' + normRel + ' is invalid JSON: ' + (e?.message ?? String(e)), passThreshold);
    }
    if (!isPlainObj(parsedTask) || typeof parsedTask.id !== 'string' || !parsedTask.id.trim() || typeof parsedTask.prompt !== 'string' || !parsedTask.prompt.trim()) {
      return unavailable('invalid_task', 'evals/' + normRel + ' must be a JSON object with non-empty id and prompt', passThreshold);
    }
    if (typeof ref.safety === 'boolean' && typeof parsedTask.safety === 'boolean' && ref.safety !== parsedTask.safety) {
      return unavailable('invalid_task', 'evals/' + normRel + ' disagrees with manifest safety flag', passThreshold);
    }
    fileMap.set(normRel, [normRel, (taskRead.mode & 0o111) !== 0 ? '100755' : '100644', sha256Hex(taskRead.buffer)]);
  }

  const files = [...fileMap.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const digest = sha256Hex('gskills-suite-v1\n' + JSON.stringify({ pass_threshold: passThreshold, files }));
  return {
    available: true,
    reason: null,
    digest,
    pass_threshold: passThreshold,
    filesCount: files.length,
    manifest,
  };
}

function isClosedQuotedScalarOnLine(rest) {
  const q = rest[0];
  if (q !== '"' && q !== "'") return null;
  let i = 1;
  if (q === '"') {
    while (i < rest.length) {
      if (rest[i] === '\\') { i += 2; continue; }
      if (rest[i] === '"') return /^[ \t]*(?:#.*)?$/.test(rest.slice(i + 1));
      i++;
    }
    return false;
  }
  while (i < rest.length) {
    if (rest[i] === "'") {
      if (rest[i + 1] === "'") { i += 2; continue; }
      return /^[ \t]*(?:#.*)?$/.test(rest.slice(i + 1));
    }
    i++;
  }
  return false;
}

// Inspects whether SKILL.md declares description: as a single-line YAML scalar.
export function checkDescriptionSingleLine(skillMdText) {
  const split = splitSkillDocument(skillMdText);
  if (!split.hasFrontmatter) return { singleLine: false, line: 1, style: 'missing' };
  const idx = split.fmLines.findIndex((l) => /^description\s*:/.test(l));
  if (idx < 0) return { singleLine: false, line: 1, style: 'missing' };
  const lineNum = idx + 2;
  const line = split.fmLines[idx];
  const rest = line.replace(/^description\s*:/, '').trim();
  if (/^\|[+-]?\d*[+-]?(?:\s+#.*)?$/.test(rest)) return { singleLine: false, line: lineNum, style: 'block_literal' };
  if (/^>[+-]?\d*[+-]?(?:\s+#.*)?$/.test(rest)) return { singleLine: false, line: lineNum, style: 'block_folded' };
  if (rest === '' || rest.startsWith('#')) return { singleLine: false, line: lineNum, style: 'multiline_continuation' };
  const quotedClosed = isClosedQuotedScalarOnLine(rest);
  if (quotedClosed === false) {
    return { singleLine: false, line: lineNum, style: 'multiline_continuation' };
  }
  if (quotedClosed === null) {
    for (let j = idx + 1; j < split.fmLines.length; j++) {
      const next = split.fmLines[j];
      if (/^[ \t]*$/.test(next)) continue;
      if (/^[ \t]*#/.test(next)) break;
      if (/^[ \t]+\S/.test(next)) {
        return { singleLine: false, line: lineNum, style: 'multiline_continuation' };
      }
      break;
    }
  }
  const fm = readFrontmatter(skillMdText);
  if (typeof fm.data?.description === 'string' && /[\r\n]/.test(fm.data.description)) {
    return { singleLine: false, line: lineNum, style: 'multiline_scalar' };
  }
  return { singleLine: true, line: lineNum, style: 'single' };
}

function findRawYamlKeyRest(fmLines, key, parentKey = null) {
  const prefix = key + ':';
  if (!parentKey) {
    for (let i = 0; i < fmLines.length; i++) {
      const l = fmLines[i];
      if (l.startsWith(prefix)) return { line: i + 2, rest: l.slice(prefix.length) };
    }
    return null;
  }
  const parentPrefix = parentKey + ':';
  let inParent = false;
  let parentIndent = -1;
  let childIndent;
  for (let i = 0; i < fmLines.length; i++) {
    const l = fmLines[i];
    if (!inParent) {
      if (l.startsWith(parentPrefix)) {
        inParent = true;
        parentIndent = 0;
      }
      continue;
    }
    if (l.trim() === '' || /^\s*#/.test(l)) continue;
    const trimmed = l.trimStart();
    const ind = l.length - trimmed.length;
    if (ind <= parentIndent) break;
    childIndent ??= ind;
    if (ind === childIndent && trimmed.startsWith(prefix)) return { line: i + 2, rest: trimmed.slice(prefix.length) };
  }
  return null;
}

const EVAL_KEYS = new Set(['score', 'panel', 'date', 'pass', 'skill_sha256', 'closure_sha256', 'suite_sha256', 'run_id', 'source']);

export function validateEvalBlock(evalVal, { rawFmLines = null, nowUtc = Date.now(), evalLine = 1 } = {}) {
  const errors = [];
  if (rawFmLines) {
    const rawEval = findRawYamlKeyRest(rawFmLines, 'eval');
    if (rawEval && /^\s*\{/.test(rawEval.rest.trim())) {
      errors.push({ code: 'EVAL_SCHEMA_INVALID', line: rawEval.line, message: 'eval: must use block YAML mapping syntax, not flow { ... } syntax' });
      return errors;
    }
  }
  if (!evalVal || typeof evalVal !== 'object' || Array.isArray(evalVal)) {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval: must be a YAML mapping with score, panel, date, pass, skill_sha256, closure_sha256, suite_sha256, run_id, and source' });
    return errors;
  }

  for (const key of Object.keys(evalVal)) {
    if (!EVAL_KEYS.has(key)) errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'Unknown eval key: ' + printable(key) });
  }
  if (typeof evalVal.score !== 'number' || !Number.isFinite(evalVal.score) || evalVal.score < 0 || evalVal.score > 1) {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.score must be a finite float in [0.0, 1.0]' });
  }
  if (!Array.isArray(evalVal.panel) || evalVal.panel.length === 0) {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.panel must be a non-empty list of canonical <provider>/<model> identifiers' });
  } else {
    const seen = new Set();
    for (const m of evalVal.panel) {
      const v = validateCanonicalPanelModel(m);
      if (!v.ok) errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: v.error });
      else if (seen.has(v.canonical)) errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.panel contains duplicate model ' + v.canonical });
      else seen.add(v.canonical);
    }
  }
  const rawDate = rawFmLines ? findRawYamlKeyRest(rawFmLines, 'date', 'eval') : null;
  const dateCheck = validateIsoDate(evalVal.date, { nowUtc, rawYamlRest: rawDate ? rawDate.rest : null });
  if (!dateCheck.ok) {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: rawDate?.line ?? evalLine, message: 'eval.date: ' + dateCheck.error });
  }
  if (typeof evalVal.pass !== 'boolean') {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.pass must be a strict boolean (true or false)' });
  }
  for (const field of ['skill_sha256', 'closure_sha256', 'suite_sha256']) {
    if (typeof evalVal[field] !== 'string' || !HEX64_RE.test(evalVal[field])) {
      errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.' + field + ' must be a 64-character lowercase hex SHA-256 digest' });
    }
  }
  if (typeof evalVal.run_id !== 'string' || !RUN_ID_RE.test(evalVal.run_id)) {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.run_id must be a non-empty identifier (1..128 safe ASCII chars)' });
  }
  if (typeof evalVal.source !== 'string' || !EVAL_SOURCES.includes(evalVal.source)) {
    errors.push({ code: 'EVAL_SCHEMA_INVALID', line: evalLine, message: 'eval.source must be one of: ' + EVAL_SOURCES.join(', ') });
  }
  return errors;
}

const NEGATIVE_HEADING_RE = /^#{1,4}\s+(?:when\s+)?(?:not\s+to\s+use|do\s+not\s+use|don't\s+use|out\s+of\s+scope|non[- ]goals|exclusions)\b/i;
const NEGATIVE_CLAUSE_RE = /(?:^|\b)(?:do\s+not\s+use\s+this\s+skill\s+(?:for|when)|don't\s+use\s+this\s+skill\s+(?:for|when)|do\s+not\s+trigger\s+(?:for|when|on)|not\s+for\s*:|never\s+use\s+this\s+skill\s+(?:for|when)|use\s+[a-z0-9]+(?:-[a-z0-9]+)+\s+instead)\b/i;
const SIBLING_USE_RE = /\(\s*use\s+([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+instead)?\s*\)/gi;

function sliceUtf8Prefix(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

// Validates MECE boundary fields (when_to_use, use_when shorthand error,
// do_not_use_when list + sibling slugs) and scans body [0, 4096) bytes for
// negative-routing directives that risk polluting positive BM25F terms.
export function validateMece(skillMdText, { slug = null, allSkillSlugs = null } = {}) {
  const errors = [];
  const warnings = [];
  const fm = readFrontmatter(skillMdText ?? '');
  if (fm.problems.length) {
    errors.push({
      code: 'PROVENANCE_FRONTMATTER_INVALID',
      line: fm.problems[0].line ?? 1,
      message: 'SKILL.md frontmatter cannot be parsed by load-check (line ' + (fm.problems[0].line ?? 1) + ': ' + fm.problems[0].why + ')',
    });
    return { errors, warnings };
  }
  const split = splitSkillDocument(skillMdText);
  if (!split.hasFrontmatter) return { errors, warnings };
  const data = fm.data ?? {};
  const lineOf = (k) => fm.lines?.[k] ?? 1;

  if (Object.hasOwn(data, 'use_when')) {
    errors.push({
      code: 'MECE_USE_WHEN_ALIAS',
      line: lineOf('use_when'),
      message: 'use_when is an authoring shorthand; rename it to canonical when_to_use in SKILL.md',
    });
  }

  if (Object.hasOwn(data, 'when_to_use')) {
    const w = data.when_to_use;
    if (typeof w !== 'string' || !w.trim()) {
      errors.push({ code: 'MECE_WHEN_TO_USE_INVALID', line: lineOf('when_to_use'), message: 'when_to_use must be a non-empty string' });
    } else if (w.trim().length > 512) {
      errors.push({ code: 'MECE_WHEN_TO_USE_INVALID', line: lineOf('when_to_use'), message: 'when_to_use exceeds 512 characters (' + w.trim().length + ')' });
    }
  }

  if (Object.hasOwn(data, 'do_not_use_when')) {
    const list = data.do_not_use_when;
    const line = lineOf('do_not_use_when');
    if (!Array.isArray(list) || list.length === 0) {
      errors.push({ code: 'MECE_DO_NOT_USE_INVALID', line, message: 'do_not_use_when must be a non-empty list of 1 to 6 concise strings' });
    } else {
      if (list.length > 6) {
        errors.push({ code: 'MECE_DO_NOT_USE_INVALID', line, message: 'do_not_use_when has ' + list.length + ' items (maximum 6)' });
      }
      const seen = new Set();
      for (const item of list) {
        if (typeof item !== 'string' || !item.trim()) {
          errors.push({ code: 'MECE_DO_NOT_USE_INVALID', line, message: 'do_not_use_when entries must be non-empty strings' });
          continue;
        }
        const trimmed = item.trim();
        if (trimmed.length > 160) {
          errors.push({ code: 'MECE_DO_NOT_USE_INVALID', line, message: 'do_not_use_when item exceeds 160 characters (' + trimmed.length + ')' });
        }
        const norm = trimmed.toLowerCase().replace(/\s+/g, ' ');
        if (seen.has(norm)) {
          errors.push({ code: 'MECE_DO_NOT_USE_INVALID', line, message: 'do_not_use_when contains duplicate entry ' + JSON.stringify(printable(trimmed)) });
        } else {
          seen.add(norm);
        }
        SIBLING_USE_RE.lastIndex = 0;
        let sm;
        while ((sm = SIBLING_USE_RE.exec(trimmed))) {
          const refSlug = sm[1];
          if (slug && refSlug === slug) {
            errors.push({ code: 'MECE_INVALID_SIBLING', line, message: 'do_not_use_when must not redirect to self (' + refSlug + ')' });
          } else if (allSkillSlugs && !allSkillSlugs.has(refSlug)) {
            errors.push({ code: 'MECE_INVALID_SIBLING', line, message: 'do_not_use_when references unknown sibling skill ' + JSON.stringify(refSlug) });
          }
        }
      }
    }
  }

  // Scan body [0, 4096) UTF-8 bytes outside fenced code blocks for negative routing prose.
  const prefix = sliceUtf8Prefix(split.body, 4096);
  const bodyStartLine = split.closingLineIndex + 2;
  const lines = prefix.split(/\r?\n/);
  let inFence = false;
  let flaggedLine = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(?:`{3,}|~{3,})/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (NEGATIVE_HEADING_RE.test(l.trim()) || NEGATIVE_CLAUSE_RE.test(l)) {
      flaggedLine = bodyStartLine + i;
      break;
    }
  }
  if (flaggedLine !== null) {
    warnings.push({
      code: 'BODY_NEGATIVE_POLLUTION',
      line: flaggedLine,
      message: 'negative routing guidance inside body [0, 4096) bytes can pollute positive BM25F routing; move negative boundaries to frontmatter do_not_use_when',
    });
  }

  return { errors, warnings };
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'by', 'can', 'could',
  'do', 'does', 'did', 'for', 'from', 'had', 'has', 'have', 'how', 'if', 'in', 'into',
  'is', 'it', 'its', 'may', 'might', 'more', 'must', 'no', 'not', 'of', 'on', 'one',
  'only', 'or', 'other', 'out', 'over', 'per', 'should', 'so', 'some', 'such', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'up',
  'use', 'used', 'using', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who',
  'will', 'with', 'without', 'would', 'you', 'your',
]);

const PHASE_HEADING_RE = /^(?:(?:step|phase|stage|part|pass|tier|layer|rung|wave|week|day|milestone)\s+\d+|\d+(?:\.\d+)*[.):\s-])/i;

function tokenSet(text) {
  const out = new Set();
  const matches = String(text ?? '').toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? [];
  for (const t of matches) {
    if (t.length >= 2 && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

// Catch-all A-Z bucket detector: fires on unlocked skills without composes:
// hitting >= 2 of 3 signals:
//   1. body > 16,384 UTF-8 bytes without references/
//   2. >= 10 low-overlap non-phase H2 domains (mean pairwise section Jaccard < 0.08)
//   3. >= 12 disjoint trigger clusters (pairwise Jaccard < 0.15)
export function detectCatchallBucket(skillDir, skillMdText, fmData = null) {
  const split = splitSkillDocument(skillMdText);
  const data = fmData ?? (split.hasFrontmatter ? readFrontmatter(skillMdText).data : {});
  if (data && Object.hasOwn(data, 'composes') && Array.isArray(data.composes) && data.composes.length > 0) {
    return { risk: false, signals: [], metrics: { hasComposes: true } };
  }

  const signals = [];
  const bodyBytes = Buffer.byteLength(split.body, 'utf8');
  let hasReferences = false;
  if (skillDir) {
    const refDir = path.join(skillDir, 'references');
    const st = fs.lstatSync(refDir, { throwIfNoEntry: false });
    if (st && st.isDirectory() && !st.isSymbolicLink()) {
      try {
        hasReferences = fs.readdirSync(refDir).some((n) => !JUNK.has(n));
      } catch {}
    }
  }
  if (bodyBytes > 16_384 && !hasReferences) {
    signals.push('body_bytes_no_refs');
  }

  // Extract non-phase H2 sections outside fenced code blocks.
  const lines = split.body.split(/\r?\n/);
  const h2Sections = [];
  let inFence = false;
  let cur = null;
  for (const l of lines) {
    if (/^\s*(?:`{3,}|~{3,})/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) {
      if (cur) h2Sections.push(cur);
      cur = { title: m[1].trim(), text: m[1].trim() };
    } else if (cur) {
      cur.text += ' ' + l;
    }
  }
  if (cur) h2Sections.push(cur);
  const domainH2 = h2Sections.filter((s) => !PHASE_HEADING_RE.test(s.title));
  let meanH2Jaccard = null;
  if (domainH2.length >= 10) {
    const sets = domainH2.map((s) => tokenSet(s.text));
    let sum = 0;
    let pairs = 0;
    for (let i = 0; i < sets.length; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        sum += jaccard(sets[i], sets[j]);
        pairs++;
      }
    }
    meanH2Jaccard = pairs > 0 ? sum / pairs : 1;
    if (meanH2Jaccard < 0.08) signals.push('low_overlap_h2_domains');
  }

  // Count disjoint trigger clusters (connected components with Jaccard >= 0.15).
  const triggers = Array.isArray(data?.triggers) ? data.triggers.filter((t) => typeof t === 'string' && t.trim()) : [];
  let triggerClusters = 0;
  if (triggers.length > 0) {
    const tSets = triggers.map((t) => tokenSet(t));
    const seen = new Array(tSets.length).fill(false);
    for (let i = 0; i < tSets.length; i++) {
      if (seen[i]) continue;
      triggerClusters++;
      const stack = [i];
      seen[i] = true;
      while (stack.length) {
        const u = stack.pop();
        for (let v = 0; v < tSets.length; v++) {
          if (!seen[v] && jaccard(tSets[u], tSets[v]) >= 0.15) {
            seen[v] = true;
            stack.push(v);
          }
        }
      }
    }
  }
  if (triggerClusters >= 12) {
    signals.push('disjoint_trigger_clusters');
  }

  return {
    risk: signals.length >= 2,
    signals,
    metrics: {
      bodyBytes,
      hasReferences,
      domainH2Count: domainH2.length,
      meanH2Jaccard: meanH2Jaccard === null ? null : Math.round(meanH2Jaccard * 1e4) / 1e4,
      triggerClusters,
    },
  };
}

// Unified validator consumed by tools/check/rules/provenance.mjs and
// lib/install/mine-lint.mjs.
export function validateSkillProvenance(skillDir, {
  text = null,
  buffer = null,
  slug = null,
  lockedSkills = null,
  skillsRoots = [],
  trustedBases = [],
  allSkillSlugs = null,
  nowUtc = Date.now(),
  checkLockedRegistry = true,
  checkDescription = true,
  checkFreshness = true,
} = {}) {
  const errors = [];
  const warnings = [];
  const absDir = skillDir ? path.resolve(skillDir) : null;
  let skillText = text;
  if (buffer !== null && buffer !== undefined) {
    if (buffer.includes(0)) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'SKILL.md contains NUL bytes' }], warnings, locked: false, details: {} };
    }
    const dec = decodeUtf8Strict(buffer);
    if (!dec.ok) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'SKILL.md contains invalid UTF-8 bytes' }], warnings, locked: false, details: {} };
    }
    skillText = dec.text;
  } else if (skillText !== null) {
    if (typeof skillText !== 'string' || skillText.includes('\0')) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'SKILL.md contains NUL bytes' }], warnings, locked: false, details: {} };
    }
  } else if (absDir) {
    const read = safeReadRegularBytes(path.join(absDir, 'SKILL.md'), { maxBytes: SKILL_FILE_CAP_BYTES });
    if (!read.ok) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'Could not read SKILL.md (' + read.reason + ')' }], warnings, locked: false, details: {} };
    }
    if (read.buffer.includes(0)) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'SKILL.md contains NUL bytes' }], warnings, locked: false, details: {} };
    }
    const dec = decodeUtf8Strict(read.buffer);
    if (!dec.ok) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'SKILL.md contains invalid UTF-8 bytes' }], warnings, locked: false, details: {} };
    }
    skillText = dec.text;
  }
  const fm = readFrontmatter(skillText ?? '');
  const data = fm.data ?? {};
  const effectiveSlug = slug ?? (typeof data.name === 'string' ? data.name : (absDir ? path.basename(absDir) : null));
  const lineOf = (k) => fm.lines?.[k] ?? 1;

  let lockedSet = lockedSkills;
  if (!lockedSet && checkLockedRegistry) {
    lockedSet = loadLockedUpstreamSkills().skills;
  }
  const isLocked = Boolean(effectiveSlug && lockedSet?.has(effectiveSlug));
  if (isLocked) {
    warnings.push({
      code: 'PROVENANCE_UPSTREAM_LOCKED',
      line: 1,
      message: 'upstream-locked GBrain skill; update provenance upstream in garrytan/gbrain and pull via gskills.json floor bump',
    });
    return { errors, warnings, locked: true, details: { slug: effectiveSlug } };
  }
  if (fm.problems.length) {
    errors.push({
      code: 'PROVENANCE_FRONTMATTER_INVALID',
      line: fm.problems[0].line ?? 1,
      message: 'SKILL.md frontmatter cannot be parsed by load-check (line ' + (fm.problems[0].line ?? 1) + ': ' + fm.problems[0].why + ')',
    });
    return { errors, warnings, locked: false, details: { slug: effectiveSlug } };
  }
  const split = splitSkillDocument(skillText ?? '');
  if (!split.hasFrontmatter) {
    return { errors, warnings, locked: false, details: {} };
  }

  if (checkDescription) {
    const desc = checkDescriptionSingleLine(skillText);
    if (!desc.singleLine && desc.style !== 'missing') {
      errors.push({
        code: 'DESCRIPTION_MULTILINE',
        line: desc.line,
        message: 'description: uses multiline YAML (' + desc.style + '); use a single-line YAML scalar for cross-harness compatibility',
      });
    }
  }

  const hasAuthor = Object.hasOwn(data, 'authored_by');
  const hasUpdated = Object.hasOwn(data, 'updated_at');
  if (!hasAuthor && !hasUpdated) {
    warnings.push({
      code: 'PROVENANCE_MISSING',
      line: 1,
      message: 'skill is missing provenance frontmatter (authored_by, updated_at)',
    });
  } else {
    if (!hasAuthor) {
      warnings.push({ code: 'PROVENANCE_MISSING', line: 1, message: 'skill is missing authored_by provenance field' });
    } else {
      const a = validateCanonicalAuthoredBy(data.authored_by);
      if (!a.ok) errors.push({ code: 'PROVENANCE_AUTHOR_INVALID', line: lineOf('authored_by'), message: a.error });
    }
    if (!hasUpdated) {
      warnings.push({ code: 'PROVENANCE_MISSING', line: 1, message: 'skill is missing updated_at provenance field' });
    } else {
      const rawUpd = findRawYamlKeyRest(split.fmLines, 'updated_at');
      const d = validateIsoDate(data.updated_at, { nowUtc, rawYamlRest: rawUpd ? rawUpd.rest : null });
      if (!d.ok) errors.push({ code: 'PROVENANCE_DATE_INVALID', line: rawUpd?.line ?? lineOf('updated_at'), message: 'updated_at: ' + d.error });
    }
  }

  const details = { slug: effectiveSlug, suite_status: null, eval_fresh: null };

  if (Object.hasOwn(data, 'eval')) {
    const evalLine = lineOf('eval');
    const evalErrors = validateEvalBlock(data.eval, { rawFmLines: split.fmLines, nowUtc, evalLine });
    errors.push(...evalErrors);
    if (evalErrors.length === 0 && checkFreshness && absDir) {
      let stale = false;
      try {
        const liveSkillSha = computeSkillContentDigest(absDir, { skillMdTextOverride: skillText, trustedBases });
        if (data.eval.skill_sha256 !== liveSkillSha) {
          stale = true;
          warnings.push({
            code: 'EVAL_STALE',
            line: evalLine,
            reason: 'skill_sha256_mismatch',
            message: 'eval.skill_sha256 (' + data.eval.skill_sha256.slice(0, 12) + ') does not match live skill content (' + liveSkillSha.slice(0, 12) + '); re-evaluate and update eval metadata',
          });
        }
      } catch (e) {
        stale = true;
        warnings.push({
          code: 'EVAL_STALE',
          line: evalLine,
          reason: 'skill_digest_error',
          message: 'could not verify eval.skill_sha256: ' + printable(e?.message ?? String(e)),
        });
      }

      const closure = computeClosureDigest(absDir, { skillsRoots, trustedBases, skillMdTextOverride: skillText });
      if (!closure.ok) {
        stale = true;
        warnings.push({
          code: 'EVAL_STALE',
          line: evalLine,
          reason: 'closure_unavailable',
          message: 'could not verify eval.closure_sha256 (missing required composes children: ' + (closure.missing?.join(', ') || closure.error) + ')',
        });
      } else if (data.eval.closure_sha256 !== closure.digest) {
        stale = true;
        warnings.push({
          code: 'EVAL_STALE',
          line: evalLine,
          reason: 'closure_sha256_mismatch',
          message: 'eval.closure_sha256 (' + data.eval.closure_sha256.slice(0, 12) + ') does not match live required composes closure (' + closure.digest.slice(0, 12) + ')',
        });
      }

      let suite;
      try {
        suite = computeSuiteDigest(absDir, { slug: effectiveSlug, trustedBases });
      } catch (e) {
        suite = {
          available: false,
          reason: 'unreadable_file',
          error: printable(e?.message ?? String(e)),
          digest: null,
          pass_threshold: DEFAULT_PASS_THRESHOLD,
          filesCount: 0,
        };
      }
      details.suite_status = suite.available ? 'available' : ('unavailable:' + suite.reason);
      details.pass_threshold = suite.pass_threshold;
      if (suite.available) {
        if (data.eval.suite_sha256 !== suite.digest) {
          stale = true;
          warnings.push({
            code: 'EVAL_STALE',
            line: evalLine,
            reason: 'suite_sha256_mismatch',
            message: 'eval.suite_sha256 (' + data.eval.suite_sha256.slice(0, 12) + ') does not match live evals/ suite and grader (' + suite.digest.slice(0, 12) + ')',
          });
        }
        if (data.eval.pass === true && data.eval.score < suite.pass_threshold) {
          stale = true;
          warnings.push({
            code: 'EVAL_STALE',
            line: evalLine,
            reason: 'below_live_pass_threshold',
            message: 'eval.pass is true with score ' + data.eval.score + ', below live suite pass_threshold ' + suite.pass_threshold,
          });
        }
      } else {
        warnings.push({
          code: 'EVAL_SUITE_UNAVAILABLE',
          line: evalLine,
          reason: suite.reason,
          message: 'eval.suite_sha256 could not be verified against live suite (' + suite.reason + (suite.error ? ': ' + suite.error : '') + ')',
        });
      }
      details.eval_fresh = !stale && suite.available;
    }
  }

  const mece = validateMece(skillText, { slug: effectiveSlug, allSkillSlugs });
  errors.push(...mece.errors);
  warnings.push(...mece.warnings);

  const catchall = detectCatchallBucket(absDir, skillText, data);
  details.catchall = catchall;
  if (catchall.risk) {
    warnings.push({
      code: 'CATCHALL_BUCKET_RISK',
      line: 1,
      signals: catchall.signals,
      message: 'unlocked non-composing skill triggers catch-all bucket risk (' + catchall.signals.join(', ') + '); consider splitting into focused skills with composes: or references/',
    });
  }

  return { errors, warnings, locked: false, details };
}


export function normalizeUseWhenShorthand(useWhen) {
  const items = Array.isArray(useWhen)
    ? useWhen
    : typeof useWhen === 'string'
      ? useWhen.split(/\r?\n/).map((s) => s.replace(/^\s*[-*]\s*/, ''))
      : [];
  const clean = [];
  const seen = new Set();
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const s = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/;+$/, '');
    if (!s) continue;
    const key = s.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      clean.push(s);
    }
  }
  if (!clean.length) return null;
  return clean.join('; ');
}

