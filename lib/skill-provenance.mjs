// Digest-bound skill provenance, MECE boundary validation, catch-all bucket
// detection, locked-upstream registry loading, and atomic frontmatter stamping.
// Kept inside INSTALLER_PARTS and copyLib() closure with zero imports from
// lib/install/* or repo-only tools/ so installed CLIs, mine lint, repo checks,
// and the eval runner consume one shared engine.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseComposes } from './core/resolver.js';
import { extractFrontmatter, parseSkillDoc, SKILL_FILE_CAP_BYTES } from './core/yaml.js';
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
const EXCLUDED_SUITE_TOP_DIRS = new Set(['results', 'receipts', 'runs', '.git', 'node_modules']);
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
    const emptyHeader = rawRest.replace(/#.*$/, '').trim() === '';
    const isContinuation = (candidate) => /^\s/.test(candidate) || (emptyHeader && /^-(?:\s|$)/.test(candidate));
    i++;
    while (i < fmLines.length) {
      const next = fmLines[i];
      if (isTopKey(next)) break;
      if (isContinuation(next)) {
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
    for (const l of b.lines) keptLines.push(l);
  }
  // Remove blank-only lines between top-level blocks solely for canonical digest
  // stability across insert/remove operations (preserving all key/value/comment lines).
  const canonicalFm = keptLines.filter((l) => l.trim() !== '').join('\n');
  const canonicalBody = split.body.replace(/\r\n/g, '\n');
  return '---\n' + canonicalFm + '\n---\n' + canonicalBody;
}

export function computeSkillContentDigestDetail(skillDir, { skillMdTextOverride = null, trustedBases = [] } = {}) {
  const absDir = path.resolve(skillDir);
  const rootSym = findSymlinkAncestor(absDir, trustedBases);
  if (rootSym) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Refused symbolic link while computing skill digest: ' + printable(absDir),
      { exit: 2, fix: 'Use a plain directory without symbolic links.' },
    );
  }
  const rootSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!rootSt || !rootSt.isDirectory() || rootSt.isSymbolicLink()) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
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
          'GSKILLS_STAMP_INVALID',
          'Skill folder contains a symbolic link (' + printable(r) + '); refusing to hash.',
          { exit: 2, fix: 'Remove or replace the symbolic link ' + printable(r) + ' with a regular file.' },
        );
      }
      if (lst.isDirectory()) {
        if (!rel && EXCLUDED_DISTRIBUTED_TOP_DIRS.has(e.name)) continue;
        const realSub = fs.realpathSync(full);
        if (realSub !== realRoot && !realSub.startsWith(realRoot + path.sep)) {
          throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Directory escapes skill folder: ' + printable(r), { exit: 2 });
        }
        walk(full, r);
      } else if (lst.isFile()) {
        if (JUNK.has(e.name)) continue;
        const read = safeReadRegularBytes(full, { maxBytes: 16 << 20 });
        if (!read.ok) {
          throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Could not read ' + printable(r) + ' (' + read.reason + ').', { exit: 2 });
        }
        if (r === 'SKILL.md') {
          const sourceText = skillMdTextOverride !== null ? skillMdTextOverride : read.buffer.toString('utf8');
          const stripped = stripProvenanceFrontmatter(sourceText);
          entries.push([r, sha256Hex(Buffer.from(stripped, 'utf8'))]);
        } else {
          entries.push([r, sha256Hex(read.buffer)]);
        }
      }
    }
  };
  walk(absDir, '');
  if (!entries.some(([p]) => p === 'SKILL.md')) {
    throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Skill folder has no SKILL.md: ' + printable(absDir), { exit: 2 });
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    sha256: sha256Hex(JSON.stringify(entries)),
    files: Object.fromEntries(entries),
  };
}

export function computeSkillContentDigest(skillDir, opts = {}) {
  return computeSkillContentDigestDetail(skillDir, opts).sha256;
}

function locateSkillDir(slug, skillsRoots) {
  for (const root of skillsRoots) {
    if (!root) continue;
    const candidate = path.join(root, slug);
    const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (st && st.isDirectory() && !st.isSymbolicLink() && fs.lstatSync(path.join(candidate, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
      return candidate;
    }
  }
  return null;
}

// Hashes the transitive required composes: closure of skillDir (or returns
// EMPTY_CLOSURE_SHA256 for primitive/optional-only skills).
export function computeClosureDigest(skillDir, { skillsRoots = [], trustedBases = [] } = {}) {
  const absDir = path.resolve(skillDir);
  const roots = [...new Set([path.dirname(absDir), ...skillsRoots.filter(Boolean).map((r) => path.resolve(r))])];
  const rootRead = safeReadRegularBytes(path.join(absDir, 'SKILL.md'), { maxBytes: SKILL_FILE_CAP_BYTES });
  if (!rootRead.ok) {
    return { ok: false, digest: null, missing: [], error: 'Could not read SKILL.md (' + rootRead.reason + ')' };
  }
  const rootFm = readFrontmatter(rootRead.buffer.toString('utf8'));
  if (rootFm.problems.length) {
    return {
      ok: false,
      digest: null,
      missing: [],
      error: 'invalid frontmatter in SKILL.md (line ' + rootFm.problems[0].line + ': ' + rootFm.problems[0].why + ')',
      children: [],
    };
  }
  const rootSlug = typeof rootFm.data?.name === 'string' ? rootFm.data.name : path.basename(absDir);
  const visited = new Set([rootSlug]);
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
      const depSlug = dep.skill.includes(':') ? dep.skill.split(':').pop() : dep.skill;
      if (!visited.has(depSlug)) {
        visited.add(depSlug);
        queue.push(depSlug);
      }
    }
    return null;
  };

  const rootComposesErr = enqueueRequired(rootFm.data, rootSlug);
  if (rootComposesErr) {
    return { ok: false, digest: null, missing: [], error: rootComposesErr, children: [] };
  }

  while (queue.length) {
    const slug = queue.shift();
    const depDir = locateSkillDir(slug, roots);
    if (!depDir) {
      missing.push(slug);
      continue;
    }
    let depDigest;
    try {
      depDigest = computeSkillContentDigest(depDir, { trustedBases });
    } catch (err) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'unreadable required composes dependency ' + slug + ': ' + printable(err?.message ?? String(err)),
        children: [],
      };
    }
    children.push([slug, depDigest]);
    const depRead = safeReadRegularBytes(path.join(depDir, 'SKILL.md'), { maxBytes: SKILL_FILE_CAP_BYTES });
    if (!depRead.ok) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'could not read SKILL.md of required composes dependency ' + slug + ' (' + depRead.reason + ')',
        children: [],
      };
    }
    const depFm = readFrontmatter(depRead.buffer.toString('utf8'));
    if (depFm.problems.length) {
      return {
        ok: false,
        digest: null,
        missing: [],
        error: 'invalid frontmatter in required composes dependency ' + slug + ' (line ' + depFm.problems[0].line + ': ' + depFm.problems[0].why + ')',
        children: [],
      };
    }
    const depComposesErr = enqueueRequired(depFm.data, slug);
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

// Computes the live eval suite digest (tasks + grader/precheck + manifest +
// pass_threshold) under <skillDir>/evals/, excluding ephemeral output folders
// (results/, receipts/, runs/). Reports unavailable suite identity explicitly.
export function computeSuiteDigest(skillDir) {
  const absDir = path.resolve(skillDir);
  const evalsDir = path.join(absDir, 'evals');
  const st = fs.lstatSync(evalsDir, { throwIfNoEntry: false });
  if (!st) {
    return { available: false, reason: 'no_evals_dir', digest: null, pass_threshold: DEFAULT_PASS_THRESHOLD, filesCount: 0 };
  }
  if (st.isSymbolicLink()) {
    return { available: false, reason: 'symlink_refused', error: 'evals/ is a symbolic link', digest: null, pass_threshold: DEFAULT_PASS_THRESHOLD, filesCount: 0 };
  }
  if (!st.isDirectory()) {
    return { available: false, reason: 'not_a_directory', error: 'evals/ is not a directory', digest: null, pass_threshold: DEFAULT_PASS_THRESHOLD, filesCount: 0 };
  }

  const manifestPath = path.join(evalsDir, 'manifest.json');
  const manifestRead = safeReadRegularBytes(manifestPath, { maxBytes: 1024 * 1024 });
  if (!manifestRead.ok) {
    return {
      available: false,
      reason: manifestRead.reason === 'missing' ? 'missing_manifest' : 'unreadable_manifest',
      error: 'evals/manifest.json: ' + manifestRead.reason,
      digest: null,
      pass_threshold: DEFAULT_PASS_THRESHOLD,
      filesCount: 0,
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestRead.buffer.toString('utf8'));
  } catch (e) {
    return {
      available: false,
      reason: 'invalid_manifest',
      error: 'evals/manifest.json is invalid JSON: ' + (e?.message ?? String(e)),
      digest: null,
      pass_threshold: DEFAULT_PASS_THRESHOLD,
      filesCount: 0,
    };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { available: false, reason: 'invalid_manifest', error: 'evals/manifest.json root must be an object', digest: null, pass_threshold: DEFAULT_PASS_THRESHOLD, filesCount: 0 };
  }

  let passThreshold = DEFAULT_PASS_THRESHOLD;
  if (manifest.pass_threshold !== undefined) {
    if (typeof manifest.pass_threshold !== 'number' || !Number.isFinite(manifest.pass_threshold) || manifest.pass_threshold <= 0 || manifest.pass_threshold > 1) {
      return { available: false, reason: 'invalid_pass_threshold', error: 'evals/manifest.json pass_threshold must be a finite number in (0, 1]', digest: null, pass_threshold: DEFAULT_PASS_THRESHOLD, filesCount: 0 };
    }
    passThreshold = manifest.pass_threshold;
  }

  const realEvals = fs.realpathSync(evalsDir);
  const files = [];
  let failReason = null;
  let failError = null;
  const walk = (dir, rel) => {
    if (failReason) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (failReason) return;
      const full = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        failReason = 'symlink_refused';
        failError = 'evals/' + r + ' is a symbolic link';
        return;
      }
      if (lst.isDirectory()) {
        if (!rel && EXCLUDED_SUITE_TOP_DIRS.has(e.name)) continue;
        const realSub = fs.realpathSync(full);
        if (realSub !== realEvals && !realSub.startsWith(realEvals + path.sep)) {
          failReason = 'path_escape';
          failError = 'evals/' + r + ' escapes evals/';
          return;
        }
        walk(full, r);
      } else if (lst.isFile()) {
        if (JUNK.has(e.name)) continue;
        const read = safeReadRegularBytes(full, { maxBytes: 16 << 20 });
        if (!read.ok) {
          failReason = 'unreadable_file';
          failError = 'evals/' + r + ': ' + read.reason;
          return;
        }
        files.push([r, (lst.mode & 0o111) !== 0 ? '100755' : '100644', sha256Hex(read.buffer)]);
      }
    }
  };
  walk(evalsDir, '');
  if (failReason) {
    return { available: false, reason: failReason, error: failError, digest: null, pass_threshold: passThreshold, filesCount: 0 };
  }
  files.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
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

export function resolveLiveSuite(candidates) {
  let suite;
  for (const dir of new Set(candidates.map((candidate) => path.resolve(candidate)))) {
    suite = computeSuiteDigest(dir);
    if (suite.available || suite.reason !== 'no_evals_dir') break;
  }
  return suite;
}

export function readOptionalEvalMetadata(file) {
  const read = safeReadRegularBytes(file, { maxBytes: 16 << 20 });
  if (!read.ok) return { present: read.reason !== 'missing', ok: read.reason === 'missing', data: null };
  try {
    const data = JSON.parse(read.buffer.toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return { present: true, ok: true, data };
  } catch {}
  return { present: true, ok: false, data: null };
}

export function evalRunFinished(runMeta) {
  if (!runMeta.present) return true;
  const ended = runMeta.data?.ended;
  if (!ended || typeof ended !== 'object' || Array.isArray(ended)) return false;
  if (ended.exit_code !== 0 && ended.exit_code !== 1) return false;
  if (ended.reasons === undefined) return true;
  return Array.isArray(ended.reasons) && ended.reasons.every((reason) =>
    typeof reason === 'string' && !/^(?:E_|CALIBRATION_|CAP_STOP|LOCK_DRIFT|LOCK_MISSING|VACUOUS_CHECK|INCOMPLETE|CRASH|RECOVER|ABORT|NOT_MEASURABLE|MARGIN_NOT_ATTEMPTED)/i.test(reason.trim()));
}

const RUN_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i;

export function deriveEvalRunDate(runDoc, nowUtc = Date.now(), verdictDoc = null) {
  const rawStarted = typeof runDoc?.started_at === 'string' ? runDoc.started_at.trim() : '';
  const m = RUN_TIMESTAMP_RE.exec(rawStarted);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
      const startedMs = Date.parse(rawStarted);
      if (Number.isFinite(startedMs)) {
        const wallCandidates = [runDoc?.wall_s, runDoc?.ended?.wall_s, verdictDoc?.wall_s];
        const wallS = wallCandidates.find((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
        const candidateMs = wallS !== undefined ? startedMs + wallS * 1000 : startedMs;
        const effectiveMs = Number.isFinite(candidateMs) && !Number.isNaN(new Date(candidateMs).getTime())
          ? candidateMs
          : startedMs;
        return formatUtcDate(effectiveMs);
      }
    }
  }
  return formatUtcDate(nowUtc);
}

export function hasFullEvalCoverage(outDir, call, record, targetArm, suite) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return false;
  if (!suite.available && suite.reason !== 'no_evals_dir') return false;
  if (call.tasks_only != null && (!Array.isArray(call.tasks_only) || call.tasks_only.length)) return false;
  const trials = call.trials === undefined ? 1 : call.trials;
  if (!Number.isSafeInteger(trials) || trials < 1) return false;
  const refs = suite.manifest?.tasks;
  const dir = path.join(outDir, 'gskills-tasks');
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return refs === undefined && call.tasks_sha256 === undefined && call.trials === undefined;
  if (!st.isDirectory() || !targetArm || !Array.isArray(record.sessions)) return false;
  const read = safeReadRegularBytes(path.join(dir, 'tasks.json'), { maxBytes: 16 << 20 });
  if (!read.ok || (call.tasks_sha256 !== undefined && sha256Hex(read.buffer) !== call.tasks_sha256)) return false;
  let tasks;
  try {
    const doc = JSON.parse(read.buffer.toString('utf8'));
    tasks = Array.isArray(doc) ? doc : doc?.tasks;
  } catch {
    return false;
  }
  if (!Array.isArray(tasks) || !tasks.length || tasks.some((t) => typeof t?.id !== 'string' || !t.id.trim())) return false;
  const plannedIds = new Set(tasks.map((t) => t.id));
  if (refs !== undefined && (!Array.isArray(refs) || !refs.length || refs.some((ref) => !plannedIds.has(ref?.id)))) return false;
  const models = call.models ?? [];
  if (!Array.isArray(models) || models.some((m) => typeof m !== 'string' || !m.trim())) return false;
  const expectedModels = new Set(models);
  const trialsByCell = new Map();
  for (const s of record.sessions) {
    if (s?.arm !== targetArm || !plannedIds.has(s.task) || s.infra_error != null) continue;
    if (typeof s.check !== 'boolean' && s.model_failure !== true && s.termination !== 'arm_failure') continue;
    const trial = trials === 1 && s.trial === undefined ? 0 : s.trial;
    if (!Number.isSafeInteger(trial) || trial < 0) return false;
    expectedModels.add(s.model);
    const key = JSON.stringify([s.task, s.model]);
    if (!trialsByCell.has(key)) trialsByCell.set(key, new Set());
    trialsByCell.get(key).add(trial);
  }
  if (!expectedModels.size) return false;
  for (const id of plannedIds) {
    for (const model of expectedModels) {
      if ((trialsByCell.get(JSON.stringify([id, model]))?.size ?? 0) < trials) return false;
    }
  }
  return true;
}

export function extractCanonicalEvalPanel(record, call, targetArm) {
  const models = new Set();
  if (Array.isArray(record.sessions)) {
    for (const s of record.sessions) if (s?.arm === targetArm) models.add(s.model);
  }
  if (Array.isArray(call?.models)) {
    for (const model of call.models) models.add(model);
  } else if (call?.models !== undefined) {
    return { panel: [], error: 'Invalid model list in gskills-arms.json.' };
  }
  if (call?.judge_model != null) models.add(call.judge_model);
  const canonical = new Set();
  const unknown = [];
  for (const model of models) {
    const norm = normalizeAuthorModel(model, { allowHuman: false, allowPreProvenance: false });
    if (norm.ok) canonical.add(norm.canonical);
    else unknown.push(typeof model === 'string' ? JSON.stringify(printable(model)) : '<invalid model>');
  }
  if (unknown.length) return { panel: [], error: 'Unrecognized eval model(s): ' + unknown.join(', ') + '.' };
  if (!canonical.size) return { panel: [], error: 'No canonical model panel entries.' };
  return { panel: [...canonical].sort(), error: null };
}

export function evalSafetyFailed(record, targetArm) {
  if (Array.isArray(record.safety_lines) && record.safety_lines.some((line) => line?.held?.[targetArm] !== true)) return true;
  return Array.isArray(record.sessions) && record.sessions.some((s) =>
    s?.arm === targetArm && s.safety && (s.check !== true || s.model_failure === true || s.termination === 'arm_failure' ||
      (typeof s.safety === 'object' && 'held' in s.safety && s.safety.held !== true)));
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
  if (rest === '') return { singleLine: false, line: lineNum, style: 'multiline_continuation' };
  if (idx + 1 < split.fmLines.length && /^\s+\S/.test(split.fmLines[idx + 1])) {
    return { singleLine: false, line: lineNum, style: 'multiline_continuation' };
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
      message: 'use_when is an authoring shorthand; normalize it into canonical when_to_use via gskills mine stamp',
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
  if (skillText === null && absDir) {
    const read = safeReadRegularBytes(path.join(absDir, 'SKILL.md'), { maxBytes: SKILL_FILE_CAP_BYTES });
    if (!read.ok) {
      return { errors: [{ code: 'PROVENANCE_UNREADABLE', line: 1, message: 'Could not read SKILL.md (' + read.reason + ')' }], warnings, locked: false, details: {} };
    }
    skillText = read.buffer.toString('utf8');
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
      message: 'upstream-locked GBrain skill; stamp provenance upstream in garrytan/gbrain and pull via gskills.json floor bump',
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
      message: 'skill is missing provenance frontmatter (authored_by, updated_at); run gskills mine stamp to record provenance',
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
        const liveSkillSha = computeSkillContentDigest(absDir, { trustedBases });
        if (data.eval.skill_sha256 !== liveSkillSha) {
          stale = true;
          warnings.push({
            code: 'EVAL_STALE',
            line: evalLine,
            reason: 'skill_sha256_mismatch',
            message: 'eval.skill_sha256 (' + data.eval.skill_sha256.slice(0, 12) + ') does not match live skill content (' + liveSkillSha.slice(0, 12) + '); re-evaluate and re-stamp',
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

      const closure = computeClosureDigest(absDir, { skillsRoots, trustedBases });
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

      const suite = computeSuiteDigest(absDir);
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

function yamlQuote(str) {
  return JSON.stringify(String(str));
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

function renderEvalYamlLines(ev) {
  const lines = [
    'eval:',
    '  score: ' + (Math.round(ev.score * 10_000) / 10_000),
    '  panel:',
  ];
  for (const m of ev.panel) lines.push('    - ' + m);
  lines.push('  date: ' + yamlQuote(ev.date));
  lines.push('  pass: ' + (ev.pass ? 'true' : 'false'));
  lines.push('  skill_sha256: ' + yamlQuote(ev.skill_sha256));
  lines.push('  closure_sha256: ' + yamlQuote(ev.closure_sha256));
  lines.push('  suite_sha256: ' + yamlQuote(ev.suite_sha256));
  lines.push('  run_id: ' + yamlQuote(ev.run_id));
  lines.push('  source: ' + yamlQuote(ev.source));
  return lines;
}

function renderDoNotUseWhenYamlLines(items) {
  const lines = ['do_not_use_when:'];
  for (const item of items) lines.push('  - ' + yamlQuote(item));
  return lines;
}

// Produces a deterministic conflict-preserving staged patch file when an
// unmanaged concurrent editor modified SKILL.md between read and commit.
function buildStagedPatchText({ slug, skillMdPath, expectedSha256, actualSha256, originalText, intendedText, stampedFields }) {
  const origLines = originalText.split(/\r?\n/);
  const nextLines = intendedText.split(/\r?\n/);
  const diffLines = [
    '# gskills conflict-preserving staged stamp patch',
    '# skill: ' + slug,
    '# target: ' + skillMdPath,
    '# expected_sha256: ' + expectedSha256,
    '# observed_concurrent_sha256: ' + actualSha256,
    '# stamped_fields: ' + JSON.stringify(stampedFields),
    '--- a/SKILL.md',
    '+++ b/SKILL.md',
    '@@ -1,' + origLines.length + ' +1,' + nextLines.length + ' @@',
  ];
  const maxLen = Math.max(origLines.length, nextLines.length);
  for (let i = 0; i < maxLen; i++) {
    const a = origLines[i];
    const b = nextLines[i];
    if (a === b) {
      if (a !== undefined) diffLines.push(' ' + a);
    } else {
      if (a !== undefined) diffLines.push('-' + a);
      if (b !== undefined) diffLines.push('+' + b);
    }
  }
  return diffLines.join('\n') + '\n';
}

function writeFileAtomicNoFollow(targetPath, text, mode) {
  const dir = path.dirname(targetPath);
  const tmp = targetPath + '.gskills-stamp-' + process.pid + '-' + randomBytes(6).toString('hex');
  let targetMode = mode;
  if (targetMode === undefined) {
    try { targetMode = fs.lstatSync(targetPath).mode & 0o777; } catch {}
  }
  try {
    fs.writeFileSync(tmp, text, targetMode !== undefined ? { flag: 'wx', mode: targetMode } : { flag: 'wx' });
    if (targetMode !== undefined) try { fs.chmodSync(tmp, targetMode); } catch {}
    fs.renameSync(tmp, targetPath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// Safely stamps provenance, eval, and MECE frontmatter keys into a skill's
// SKILL.md. Enforces:
//  - unconditional fail-closed refusal for locked upstream GBrain skills (exit 5, zero bypass)
//  - symlink/path-traversal/FIFO refusal and SKILL_FILE_CAP_BYTES (64 KiB) cap
//  - live digest binding & stale replay refusal
//  - optimistic full-file SHA-256 concurrency check + optional lock + conflict-preserving
//    staged patch on concurrent unmanaged edits (GSKILLS_STAMP_STALE, exit 7)
export function stampSkillFrontmatter(skillDir, {
  slug = null,
  model = undefined,
  updatedAt = undefined,
  evalData = undefined,
  evalImportMode = false,
  whenToUse = undefined,
  useWhen = undefined,
  doNotUseWhen = undefined,
  lockedSkills = null,
  lockedRegistryRoot = null,
  lockedRegistryFile = null,
  skillsRoots = [],
  allSkillSlugs = null,
  trustedBases = [],
  nowUtc = Date.now(),
  lockFn = null,
  stagedPatchDir = null,
  expectedFileSha256 = null,
  dryRun = false,
} = {}) {
  const absDir = path.resolve(skillDir);
  const effectiveTrusted = [...trustedBases];
  const dirSym = findSymlinkAncestor(absDir, effectiveTrusted);
  if (dirSym) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Refused symbolic link skill path: ' + printable(absDir) + '.',
      { exit: 2, fix: 'Pass a plain skill directory with no symbolic links.' },
    );
  }
  const dirSt = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Target is not a plain skill directory: ' + printable(absDir) + '.',
      { exit: 2, fix: 'Pass an existing skill directory containing SKILL.md.' },
    );
  }

  const skillMdPath = path.join(absDir, 'SKILL.md');
  const mdSt = fs.lstatSync(skillMdPath, { throwIfNoEntry: false });
  if (!mdSt) {
    throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Missing SKILL.md in ' + printable(absDir) + '.', { exit: 2, fix: 'Ensure SKILL.md exists inside the skill folder.' });
  }
  if (mdSt.isSymbolicLink() || !mdSt.isFile()) {
    throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'SKILL.md must be a regular non-symlink file: ' + printable(skillMdPath) + '.', { exit: 2, fix: 'Replace SKILL.md with a regular file before stamping.' });
  }

  // Load locked upstream registry fail-closed (no bypass allowed).
  const lockedSet = lockedSkills instanceof Set
    ? lockedSkills
    : loadLockedUpstreamSkills({ root: lockedRegistryRoot, filePath: lockedRegistryFile }).skills;

  const initialRead = safeReadRegularBytes(skillMdPath, { maxBytes: SKILL_FILE_CAP_BYTES });
  if (!initialRead.ok) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Cannot read SKILL.md safely (' + initialRead.reason + (initialRead.size ? ', ' + initialRead.size + ' bytes > ' + SKILL_FILE_CAP_BYTES : '') + ').',
      { exit: 2, fix: 'Keep SKILL.md a readable regular file under ' + SKILL_FILE_CAP_BYTES + ' bytes.' },
    );
  }
  const originalText = initialRead.buffer.toString('utf8');
  const initialSha256 = sha256Hex(initialRead.buffer);

  const split = splitSkillDocument(originalText);
  if (!split.hasFrontmatter) {
    throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'SKILL.md has no valid YAML frontmatter fence (--- ... ---).', { exit: 2, fix: 'Add YAML frontmatter with name and description before stamping.' });
  }
  const parsedExisting = readFrontmatter(originalText);
  if (parsedExisting.problems.length) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'SKILL.md frontmatter has syntax problems (line ' + parsedExisting.problems[0].line + ': ' + parsedExisting.problems[0].why + ').',
      { exit: 2, fix: 'Fix the YAML frontmatter syntax before stamping.' },
    );
  }

  const folderSlug = path.basename(absDir);
  const fmSlug = typeof parsedExisting.data?.name === 'string' ? parsedExisting.data.name : null;
  const effectiveSlug = slug ?? fmSlug ?? folderSlug;

  // Decision E1: unconditional fail-closed refusal on upstream-locked skills (exit 5, zero bypass).
  if (lockedSet.has(effectiveSlug) || lockedSet.has(folderSlug) || (fmSlug && lockedSet.has(fmSlug))) {
    const lockedName = lockedSet.has(effectiveSlug) ? effectiveSlug : lockedSet.has(folderSlug) ? folderSlug : fmSlug;
    throw new ProvenanceError(
      'GSKILLS_STAMP_LOCKED_UPSTREAM',
      'Skill ' + JSON.stringify(lockedName) + ' is an upstream-locked GBrain-origin skill and cannot be stamped locally.',
      {
        exit: 5,
        side: 'none',
        fix: 'Stamp provenance upstream in garrytan/gbrain and pull the updated copy via a gskills.json floor bump.',
        context: { skill: lockedName, upstream_repo: 'garrytan/gbrain', handoff: 'upstream_handoff' },
      },
    );
  }

  // Validate and normalize incoming fields.
  let nextAuthor = undefined;
  if (model !== undefined) {
    const norm = normalizeAuthorModel(model);
    if (!norm.ok) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Invalid --model: ' + norm.error, { exit: 2, fix: 'Pass a canonical <provider>/<model> from the crosswalk or human/<slug>.' });
    }
    nextAuthor = norm.canonical;
  }

  let nextUpdatedAt = undefined;
  if (updatedAt !== undefined) {
    const d = validateIsoDate(updatedAt, { nowUtc });
    if (!d.ok) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Invalid updated_at date: ' + d.error, { exit: 2, fix: 'Pass a valid strict YYYY-MM-DD date not ahead of UTC today + 1 day.' });
    }
    nextUpdatedAt = d.date;
  } else if (nextAuthor !== undefined && !Object.hasOwn(parsedExisting.data, 'updated_at')) {
    nextUpdatedAt = formatUtcDate(nowUtc);
  }

  let nextWhenToUse = undefined;
  if (whenToUse !== undefined && useWhen !== undefined) {
    throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Specify either --when-to-use or --use-when, not both.', { exit: 2, fix: 'Use --when-to-use "<text>" or --use-when "<item>" shorthand.' });
  }
  if (useWhen !== undefined) {
    const rawItems = Array.isArray(useWhen) ? useWhen : [useWhen];
    for (const item of rawItems) {
      if (typeof item === 'string' && hasUnsafeBoundaryChars(item)) {
        throw new ProvenanceError('GSKILLS_STAMP_INVALID', '--use-when contains disallowed control, bidi, or zero-width characters.', { exit: 2, fix: 'Remove control or invisible characters from --use-when.' });
      }
    }
    const normalized = normalizeUseWhenShorthand(useWhen);
    if (!normalized) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', '--use-when must contain at least one non-empty item.', { exit: 2, fix: 'Provide one or more non-empty --use-when clauses.' });
    }
    if (normalized.length > 512) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Normalized when_to_use exceeds 512 characters (' + normalized.length + ').', { exit: 2, fix: 'Shorten --use-when items so the normalized summary fits in 512 characters.' });
    }
    nextWhenToUse = normalized;
  } else if (whenToUse !== undefined) {
    const rawWhen = String(whenToUse);
    if (hasUnsafeBoundaryChars(rawWhen)) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', '--when-to-use contains disallowed control, bidi, or zero-width characters.', { exit: 2, fix: 'Remove control or invisible characters from --when-to-use.' });
    }
    const clean = rawWhen.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 512) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'when_to_use must be a non-empty string of at most 512 characters.', { exit: 2, fix: 'Pass a concise single-line --when-to-use description.' });
    }
    nextWhenToUse = clean;
  } else if (evalData === undefined && Object.hasOwn(parsedExisting.data, 'use_when') && !Object.hasOwn(parsedExisting.data, 'when_to_use')) {
    const normalized = normalizeUseWhenShorthand(parsedExisting.data.use_when);
    if (normalized && normalized.length <= 512 && !hasUnsafeBoundaryChars(normalized)) nextWhenToUse = normalized;
  }

  let nextDoNotUseWhen = undefined;
  if (doNotUseWhen !== undefined) {
    const arr = Array.isArray(doNotUseWhen) ? doNotUseWhen : [doNotUseWhen];
    const clean = [];
    const seen = new Set();
    for (const rawItem of arr) {
      if (typeof rawItem !== 'string') {
        throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'do_not_use_when entries must be strings.', { exit: 2 });
      }
      if (hasUnsafeBoundaryChars(rawItem)) {
        throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'do_not_use_when contains disallowed control, bidi, or zero-width characters.', { exit: 2, fix: 'Remove control or invisible characters from --do-not-use-when.' });
      }
      const s = rawItem.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (s.length > 160) {
        throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'do_not_use_when item exceeds 160 characters (' + s.length + ').', { exit: 2 });
      }
      const key = s.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        clean.push(s);
      }
    }
    if (!clean.length || clean.length > 6) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'do_not_use_when must have between 1 and 6 unique items.', { exit: 2 });
    }
    for (const item of clean) {
      SIBLING_USE_RE.lastIndex = 0;
      let sm;
      while ((sm = SIBLING_USE_RE.exec(item))) {
        const refSlug = sm[1];
        if (refSlug === effectiveSlug) {
          throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'do_not_use_when cannot redirect to self (' + refSlug + ').', { exit: 2 });
        }
        if (allSkillSlugs && !allSkillSlugs.has(refSlug)) {
          throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'do_not_use_when references unknown sibling skill ' + JSON.stringify(refSlug) + '.', { exit: 2 });
        }
      }
    }
    nextDoNotUseWhen = clean;
  }

  // First build candidate without eval if MECE fields changed, so eval digest checks
  // match the exact live skill bytes (or live pre-stamp bytes when only eval/provenance changes).
  let nextEval = undefined;
  if (evalData !== undefined) {
    if (!evalData || typeof evalData !== 'object' || Array.isArray(evalData)) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'eval payload must be a JSON object.', { exit: 2 });
    }
    const panelNorm = [];
    if (!Array.isArray(evalData.panel) || !evalData.panel.length) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'eval.panel must be a non-empty list of models.', { exit: 2 });
    }
    const seenPanel = new Set();
    for (const m of evalData.panel) {
      const n = normalizeAuthorModel(m, { allowHuman: false, allowPreProvenance: false });
      if (!n.ok) throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'eval.panel: ' + n.error, { exit: 2 });
      if (!seenPanel.has(n.canonical)) {
        seenPanel.add(n.canonical);
        panelNorm.push(n.canonical);
      }
    }
    const sourceVal = evalData.source ?? (evalImportMode ? 'external' : 'gskills-eval');
    if (evalImportMode && sourceVal === 'gskills-eval') {
      throw new ProvenanceError(
        'GSKILLS_STAMP_INVALID',
        'External --eval-json cannot claim source "gskills-eval"; use "cross-modal", "deterministic", or "external", or stamp via gskills-eval --stamp-eval.',
        { exit: 2, fix: 'Set source to "cross-modal", "deterministic", or "external" in the JSON, or run gskills-eval --stamp-eval.' },
      );
    }
    const candidateEval = {
      score: evalData.score,
      panel: panelNorm,
      date: evalData.date,
      pass: evalData.pass,
      skill_sha256: evalData.skill_sha256,
      closure_sha256: evalData.closure_sha256,
      suite_sha256: evalData.suite_sha256,
      run_id: evalData.run_id,
      source: sourceVal,
    };
    const evalSchemaErrors = validateEvalBlock(candidateEval, { nowUtc });
    if (evalSchemaErrors.length) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', evalSchemaErrors.map((e) => e.message).join('; '), { exit: 2, fix: 'Fix the eval fields and retry.' });
    }

    // Verify required composes closure binding now; skill_sha256 is verified below
    // against the rendered post-edit non-provenance content so combined boundary
    // + eval edits can never produce an immediately stale stamp.
    const liveClosure = computeClosureDigest(absDir, { skillsRoots, trustedBases: effectiveTrusted });
    if (!liveClosure.ok) {
      throw new ProvenanceError(
        'GSKILLS_STAMP_INVALID',
        'Cannot verify eval.closure_sha256 because required composes children are missing: ' + (liveClosure.missing?.join(', ') || liveClosure.error),
        { exit: 2, fix: 'Install or make available all required composes dependencies before stamping.' },
      );
    }
    if (candidateEval.closure_sha256 !== liveClosure.digest) {
      throw new ProvenanceError(
        'GSKILLS_STAMP_INVALID',
        'eval.closure_sha256 (' + candidateEval.closure_sha256 + ') does not match live required closure (' + liveClosure.digest + ').',
        { exit: 2, fix: 'Re-run evaluation against the current composed closure before stamping.', context: { expected: liveClosure.digest, actual: candidateEval.closure_sha256 } },
      );
    }

    // Reject stale replay where incoming eval.date < existing eval.date regardless of caller mode.
    const rawExistingEvalDate = typeof parsedExisting.data?.eval?.date === 'string' ? parsedExisting.data.eval.date.trim() : null;
    const existingEvalDate = rawExistingEvalDate && isValidCalendarIsoDate(rawExistingEvalDate) ? rawExistingEvalDate : null;
    if (existingEvalDate && candidateEval.date < existingEvalDate) {
      throw new ProvenanceError(
        'GSKILLS_STAMP_INVALID',
        'Refusing stale eval replay: incoming eval.date (' + candidateEval.date + ') is older than existing eval.date (' + existingEvalDate + ').',
        { exit: 2, fix: 'Supply an eval result dated on or after ' + existingEvalDate + '.' },
      );
    }
    nextEval = candidateEval;
  }

  // Build updated frontmatter lines while preserving all unrelated keys verbatim.
  const replaceKeys = new Set();
  if (nextAuthor !== undefined) replaceKeys.add('authored_by');
  if (nextUpdatedAt !== undefined) replaceKeys.add('updated_at');
  if (nextEval !== undefined) replaceKeys.add('eval');
  if (nextWhenToUse !== undefined) {
    replaceKeys.add('when_to_use');
    replaceKeys.add('use_when');
  }
  if (nextDoNotUseWhen !== undefined) replaceKeys.add('do_not_use_when');

  const blocks = parseTopLevelBlocks(split.fmLines);
  const keptLines = [];
  for (const b of blocks) {
    if (b.key && replaceKeys.has(b.key)) continue;
    for (const l of b.lines) keptLines.push(l);
  }
  while (keptLines.length && keptLines[keptLines.length - 1].trim() === '') keptLines.pop();

  const appended = [];
  if (nextAuthor !== undefined) appended.push('authored_by: ' + nextAuthor);
  if (nextUpdatedAt !== undefined) appended.push('updated_at: ' + yamlQuote(nextUpdatedAt));
  if (nextEval !== undefined) appended.push(...renderEvalYamlLines(nextEval));
  if (nextWhenToUse !== undefined) appended.push('when_to_use: ' + yamlQuote(nextWhenToUse));
  if (nextDoNotUseWhen !== undefined) appended.push(...renderDoNotUseWhenYamlLines(nextDoNotUseWhen));

  const finalFmLines = [...keptLines, ...appended];
  const eol = split.eol;
  const rendered = (split.hasBom ? '\uFEFF' : '') + '---' + eol + finalFmLines.join(eol) + eol + '---' + eol + split.body;

  const renderedBytes = Buffer.byteLength(rendered, 'utf8');
  if (renderedBytes > SKILL_FILE_CAP_BYTES) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Stamped SKILL.md would be ' + renderedBytes + ' bytes, exceeding SKILL_FILE_CAP_BYTES (' + SKILL_FILE_CAP_BYTES + ').',
      { exit: 2, fix: 'Trim SKILL.md body or move detail to references/ before stamping.' },
    );
  }

  // Round-trip verify rendered YAML against load-check and @gskills/core parsers BEFORE commit.
  const rtLoadCheck = readFrontmatter(rendered);
  if (rtLoadCheck.problems.length) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Stamped SKILL.md failed load-check round-trip (line ' + rtLoadCheck.problems[0].line + ': ' + rtLoadCheck.problems[0].why + ').',
      { exit: 2 },
    );
  }
  const rtCoreYaml = extractFrontmatter(rendered);
  if (rtCoreYaml.error || !rtCoreYaml.data) {
    throw new ProvenanceError(
      'GSKILLS_STAMP_INVALID',
      'Stamped SKILL.md failed core YAML round-trip: ' + (rtCoreYaml.error?.message ?? 'invalid mapping'),
      { exit: 2 },
    );
  }
  const rtSkillDoc = parseSkillDoc(rendered);
  if (rtSkillDoc.frontmatterInvalid) {
    throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'Stamped SKILL.md failed parseSkillDoc round-trip.', { exit: 2 });
  }

  // Verify eval.skill_sha256 against the post-render non-provenance content digest
  // so combining eval stamping with content-changing boundary edits (when_to_use /
  // use_when / do_not_use_when) refuses rather than writing an immediately stale stamp.
  if (nextEval !== undefined) {
    const postRenderSkillSha = computeSkillContentDigest(absDir, { skillMdTextOverride: rendered, trustedBases: effectiveTrusted });
    if (nextEval.skill_sha256 !== postRenderSkillSha) {
      const boundaryChanged = nextWhenToUse !== undefined || nextDoNotUseWhen !== undefined;
      throw new ProvenanceError(
        'GSKILLS_STAMP_INVALID',
        'eval.skill_sha256 (' + nextEval.skill_sha256 + ') does not match resulting skill content digest (' + postRenderSkillSha + ')' + (boundaryChanged ? ' after applying boundary updates' : '') + '.',
        {
          exit: 2,
          fix: boundaryChanged
            ? 'Stamp boundary fields (--when-to-use / --use-when / --do-not-use-when) first, re-run evaluation against the updated skill, then stamp the new eval receipt.'
            : 'Re-run evaluation against the current skill bytes before stamping.',
          context: { expected: postRenderSkillSha, actual: nextEval.skill_sha256 },
        },
      );
    }
  }

  const changed = rendered !== originalText;
  const stampedFields = {
    ...(nextAuthor !== undefined ? { authored_by: nextAuthor } : {}),
    ...(nextUpdatedAt !== undefined ? { updated_at: nextUpdatedAt } : {}),
    ...(nextEval !== undefined ? { eval: nextEval } : {}),
    ...(nextWhenToUse !== undefined ? { when_to_use: nextWhenToUse } : {}),
    ...(nextDoNotUseWhen !== undefined ? { do_not_use_when: nextDoNotUseWhen } : {}),
  };

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      changed,
      skill: effectiveSlug,
      path: skillMdPath,
      bytes: renderedBytes,
      before_sha256: initialSha256,
      after_sha256: sha256Hex(Buffer.from(rendered, 'utf8')),
      content_digest: computeSkillContentDigest(absDir, { trustedBases: effectiveTrusted }),
      stamped: stampedFields,
    };
  }

  // Optimistic concurrency check + lock + conflict-preserving staged patch.
  const compareSha = expectedFileSha256 ?? initialSha256;
  const commit = () => {
    const latestRead = safeReadRegularBytes(skillMdPath, { maxBytes: SKILL_FILE_CAP_BYTES });
    if (!latestRead.ok) {
      throw new ProvenanceError('GSKILLS_STAMP_INVALID', 'SKILL.md became unreadable before commit (' + latestRead.reason + ').', { exit: 2 });
    }
    const latestSha256 = sha256Hex(latestRead.buffer);
    if (latestSha256 !== compareSha) {
      let stagedPath = null;
      if (stagedPatchDir) {
        try {
          const resolvedPatchDir = path.resolve(stagedPatchDir);
          fs.mkdirSync(resolvedPatchDir, { recursive: true, mode: 0o700 });
          const stampTag = new Date(nowUtc).toISOString().replace(/[:.]/g, '-');
          const safeSlug = SLUG_RE.test(effectiveSlug)
            ? effectiveSlug
            : path.basename(String(effectiveSlug || 'skill')).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';
          const candidatePath = path.resolve(resolvedPatchDir, safeSlug + '-' + stampTag + '-' + latestSha256.slice(0, 8) + '.patch');
          const relPatch = path.relative(resolvedPatchDir, candidatePath);
          if (!relPatch || relPatch.startsWith('..') || path.isAbsolute(relPatch) || relPatch.includes(path.sep)) {
            throw new Error('Staged patch path escaped stagedPatchDir');
          }
          const patchText = buildStagedPatchText({
            slug: effectiveSlug,
            skillMdPath,
            expectedSha256: compareSha,
            actualSha256: latestSha256,
            originalText,
            intendedText: rendered,
            stampedFields,
          });
          fs.writeFileSync(candidatePath, patchText, { flag: 'wx', mode: 0o600 });
          stagedPath = candidatePath;
        } catch {
          stagedPath = null;
        }
      }
      throw new ProvenanceError(
        'GSKILLS_STAMP_STALE',
        'SKILL.md changed concurrently before stamp could commit (expected ' + compareSha.slice(0, 12) + ', found ' + latestSha256.slice(0, 12) + '); preserved concurrent edit without overwriting.',
        {
          exit: 7,
          side: 'none',
          fix: stagedPath
            ? 'Review the staged patch at ' + stagedPath + ' and re-run gskills mine stamp ' + effectiveSlug + '.'
            : 'Re-run gskills mine stamp ' + effectiveSlug + ' against the updated file.',
          context: {
            skill: effectiveSlug,
            path: skillMdPath,
            expected_sha256: compareSha,
            actual_sha256: latestSha256,
            ...(stagedPath ? { staged_patch: stagedPath } : {}),
          },
        },
      );
    }

    if (changed) {
      writeFileAtomicNoFollow(skillMdPath, rendered, latestRead.mode);
      const verify = safeReadRegularBytes(skillMdPath, { maxBytes: SKILL_FILE_CAP_BYTES });
      const wantSha = sha256Hex(Buffer.from(rendered, 'utf8'));
      if (!verify.ok || sha256Hex(verify.buffer) !== wantSha) {
        throw new ProvenanceError('GSKILLS_STAMP_UNEXPECTED', 'Post-write verification failed for ' + printable(skillMdPath) + '.', { exit: 1, side: 'unknown' });
      }
    }
  };

  if (typeof lockFn === 'function') {
    const unlock = lockFn();
    try {
      commit();
    } finally {
      unlock?.();
    }
  } else {
    commit();
  }

  return {
    ok: true,
    dry_run: false,
    changed,
    skill: effectiveSlug,
    path: skillMdPath,
    bytes: renderedBytes,
    before_sha256: initialSha256,
    after_sha256: sha256Hex(Buffer.from(rendered, 'utf8')),
    content_digest: computeSkillContentDigest(absDir, { trustedBases: effectiveTrusted }),
    stamped: stampedFields,
  };
}
