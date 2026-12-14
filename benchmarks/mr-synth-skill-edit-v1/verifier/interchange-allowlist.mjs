import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { normalizeLf, sha256Hex } from '../corpus/hash-utils.mjs';

// Bounded M2-only synthetic benchmark interchange character set (never a general GSkills restriction):
// - Printable 7-bit ASCII (0x20..0x7E) + LF (0x0A) everywhere in YAML frontmatter, editable body, and submission metadata.
// - Single enumerated U+2014 (em dash) exception restricted strictly to level-1 `# ` title heading lines (required by 200/200 unmodified corpus docs).
export const ALLOWED_ASCII_RE = /^[\x20-\x7E\n]*$/;
export const ALLOWED_DOC_CHARS_RE = /^[\x20-\x7E\n\u2014]*$/;
export const HTML_ENTITY_RE = /&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/;

const THEMATIC_OR_SETEXT_RE = /^(?:[-*_](?: *[-*_]){2,} *|=+ *|-+ *)$/;
const YAML_FORBIDDEN_RHS_RE = /^[&*!|>{[\]?@`%]/;

/** Uniform canonicalizer shared across privacy, canary, stale-value, and prompt-injection guards. */
export function canonicalizeGuardText(text, { foldCase = true, stripUnderscore = true } = {}) {
  let s = String(text ?? '')
    .replace(/\\\r?\n/g, ' ')
    .replace(/[\r\n\t\u00A0]+/g, ' ')
    .replace(/[^\x20-\x7E\u2014]/g, '')
    .replace(/\\/g, '')
    .replace(stripUnderscore ? /[*_`~]/g : /[*`~]/g, '');
  if (!stripUnderscore) s = s.replace(/(?<!\w)_+|_+(?!\w)/g, '');
  s = s.replace(/ +/g, ' ');
  return foldCase ? s.toLowerCase() : s;
}

/** Recursively collect every non-empty string leaf AND every object key (walk(k) and walk(v)). */
export function collectAllStrings(roots) {
  const out = [];
  const seen = new Set();
  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (node.length > 0) out.push(node);
      return;
    }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      walk(k);
      walk(v);
    }
  }
  for (const root of roots) walk(root);
  return out;
}

export function buildHaystackViews(strings) {
  const rawLower = strings.map((s) => s.toLowerCase()).join('\u0000');
  const canonLower = strings.map((s) => canonicalizeGuardText(s)).join('\u0000');
  return {
    includes(needle) {
      const nLower = String(needle || '').toLowerCase();
      const nCanon = canonicalizeGuardText(needle);
      return (nLower.length > 0 && rawLower.includes(nLower)) || (nCanon.length > 0 && canonLower.includes(nCanon));
    },
  };
}

export function normalizeHeadingText(raw) {
  return canonicalizeGuardText(String(raw || '').replace(/ +#+ *$/, '').trim()).trim();
}

function isSafeYamlScalar(rhs) {
  if (!rhs || YAML_FORBIDDEN_RHS_RE.test(rhs)) return false;
  if (rhs[0] === '"') return /^"[^"]*"$/.test(rhs);
  if (rhs[0] === "'") return /^'[^']*'$/.test(rhs);
  return !/(?:^| )#/.test(rhs);
}

/** Validate flat YAML frontmatter (--- ... ---, simple flat scalars & flat 2-space lists; no anchors/aliases/tags). */
export function validateFlatFrontmatter(rawDoc) {
  const raw = String(rawDoc ?? '');
  const lines = raw.split('\n');
  if (lines[0] !== '---') {
    return { ok: false, errors: [{ line: 1, reason: 'missing opening --- delimiter' }], keys: new Map(), body: raw };
  }
  const fmEnd = lines.indexOf('---', 1);
  if (fmEnd < 0) {
    return { ok: false, errors: [{ line: 1, reason: 'missing closing --- delimiter' }], keys: new Map(), body: '' };
  }

  const errors = [];
  const keys = new Map();
  let activeListKey = null;
  let activeListCount = 0;
  const closeList = (lineNo) => {
    if (activeListKey !== null && activeListCount === 0) {
      errors.push({ line: lineNo, reason: `frontmatter list key ${activeListKey} must contain at least one item` });
    }
    activeListKey = null;
    activeListCount = 0;
  };

  for (let i = 1; i < fmEnd; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (!ALLOWED_ASCII_RE.test(line) || /[<>\\~`]/.test(line) || HTML_ENTITY_RE.test(line)) {
      errors.push({ line: lineNo, reason: 'disallowed non-ASCII character or HTML entity in frontmatter' });
      continue;
    }
    const listItem = /^  - (\S.*)$/.exec(line);
    if (listItem) {
      if (
        activeListKey === null ||
        !isSafeYamlScalar(listItem[1]) ||
        listItem[1].includes(': ') ||
        listItem[1].endsWith(':') ||
        /^-(?: |$)/.test(listItem[1])
      ) {
        errors.push({ line: lineNo, reason: 'invalid or unexpected frontmatter list item' });
      } else {
        activeListCount += 1;
      }
      continue;
    }
    closeList(lineNo);
    const kv = /^([a-z][a-z0-9_-]*):(?: (\S.*))?$/.exec(line);
    if (!kv) {
      errors.push({ line: lineNo, reason: 'frontmatter must use flat key: value scalars or flat 2-space lists' });
      continue;
    }
    const [, key, rhs] = kv;
    if (keys.has(key)) {
      errors.push({ line: lineNo, reason: `duplicate frontmatter key: ${key}` });
      continue;
    }
    if (rhs === undefined) {
      keys.set(key, 'list');
      activeListKey = key;
      activeListCount = 0;
    } else if (!isSafeYamlScalar(rhs)) {
      errors.push({ line: lineNo, reason: `disallowed YAML scalar syntax on key ${key}` });
      keys.set(key, 'invalid');
    } else {
      keys.set(key, 'scalar');
    }
  }
  closeList(fmEnd + 1);
  return { ok: errors.length === 0, errors, keys, body: lines.slice(fmEnd + 1).join('\n') };
}

/**
 * Strict fail-closed M2 interchange validator for synthetic skill bodies.
 * Zero CommonMark state machine, zero listStack, zero named-entity map, zero invisible-char blacklist.
 */
export function validatePlainMarkdown(bodyText) {
  const raw = String(bodyText ?? '');
  const errors = [];
  const allHeadings = [];
  const rawBodyLines = raw.split('\n');
  let blockTainted = false;
  let prevWasList = false;

  for (let i = 0; i < rawBodyLines.length; i++) {
    const line = rawBodyLines[i];
    const lineNo = i + 1;
    const lineErrors = [];

    const isH1Title = /^# [^\s#]/.test(line);
    if (isH1Title ? !ALLOWED_DOC_CHARS_RE.test(line) : !ALLOWED_ASCII_RE.test(line)) {
      lineErrors.push(
        isH1Title
          ? 'disallowed character outside bounded ASCII + H1 U+2014 allowlist'
          : 'disallowed non-ASCII character outside level-1 # title heading',
      );
    }
    if (/[<>\\~]/.test(line)) lineErrors.push('raw HTML, blockquotes, backslashes, and tildes are disallowed');
    if (line.includes('``')) lineErrors.push('code fences and multi-backtick spans are disallowed');
    if (HTML_ENTITY_RE.test(line)) lineErrors.push('HTML entities are disallowed');
    if (line.includes(']:') || line.includes('](')) lineErrors.push('Markdown links and link-reference definitions are disallowed');
    if (line.includes('`') && (line.split('`').length - 1) % 2 !== 0) lineErrors.push('unbalanced single-line inline backtick');
    if (/[<>~]/.test(line) || line.includes('``') || line.includes(']:') || line.includes('](')) blockTainted = true;

    if (line === '') {
      prevWasList = false;
      continue;
    }
    if (line[0] === ' ') {
      lineErrors.push('leading indentation is disallowed in flat M2 Markdown');
      if (line.startsWith('    ')) blockTainted = true;
    }

    const looseHeading = /^ {0,3}(#{1,6})(?: +(.*))?$/.exec(line);
    if (looseHeading) {
      const rawText = (looseHeading[2] || '').replace(/ +#+ *$/, '').trim();
      if (!blockTainted) {
        allHeadings.push({ lineIndex: i, level: looseHeading[1].length, rawText, normalizedText: normalizeHeadingText(rawText) });
      }
      if (!/^#{1,3} [^\s#]/.test(line) || / +#+ *$/.test(line) || / +$/.test(line) || /[*_`~]/.test(line)) {
        lineErrors.push('heading must be flat #, ##, or ### with single space and plain text');
      }
      prevWasList = false;
    } else if (THEMATIC_OR_SETEXT_RE.test(line.trim())) {
      lineErrors.push('Setext underlines and thematic breaks are disallowed');
      prevWasList = false;
    } else if (/^(?:- |[1-9]\d{0,2}\. )\S/.test(line)) {
      const content = line.replace(/^(?:- |[1-9]\d{0,2}\. )/, '');
      if (/^(?:#|[-*+](?: |$)|\d+[.)](?: |$))/.test(content) || THEMATIC_OR_SETEXT_RE.test(content.trim())) {
        lineErrors.push('nested lists, list-nested headings, and thematic markers are disallowed');
      }
      prevWasList = true;
    } else {
      if (prevWasList) lineErrors.push('unindented lazy list continuation is disallowed');
      if (/^[#\-+=]/.test(line) || /^[*+](?: |$)/.test(line) || /^\d+[.)](?: |$)/.test(line)) {
        lineErrors.push('disallowed Markdown block or list syntax');
      }
      prevWasList = false;
    }

    for (const reason of lineErrors) errors.push({ line: lineNo, reason });
  }

  return {
    ok: errors.length === 0,
    errors,
    operativeBody: errors.length === 0 ? raw : '',
    operativeHeadings: errors.length === 0 ? allHeadings : [],
    allHeadings,
    rawBodyLines,
  };
}

/** Extract a level-2 markdown section (## Heading), rejecting duplicates or shadows. */
export function extractMarkdownSection(markdownText, heading, options = {}) {
  const validation = options.validation
    ? options.validation
    : validatePlainMarkdown(options.alreadyBody ? String(markdownText ?? '') : extractFrontmatter(normalizeLf(markdownText)).body);
  const { rawBodyLines } = validation;
  const headings = validation.allHeadings || validation.operativeHeadings || [];
  const targetNorm = normalizeHeadingText(heading);
  const matches = headings.filter((h) => h.normalizedText === targetNorm);

  if (matches.length === 0) return { found: false, duplicate: false, text: null, sha256: null };
  if (matches.length > 1) return { found: true, duplicate: true, text: null, sha256: null };
  const start = matches[0].lineIndex;
  if (rawBodyLines[start] !== `## ${heading}`) return { found: true, duplicate: false, text: null, sha256: null };

  let end = rawBodyLines.length;
  for (const h of headings) {
    if (h.lineIndex > start && h.level <= 2) {
      end = h.lineIndex;
      break;
    }
  }
  const sectionLines = rawBodyLines.slice(start, end);
  while (sectionLines.length > 0 && sectionLines[sectionLines.length - 1] === '') sectionLines.pop();
  const sectionText = sectionLines.join('\n');
  return { found: true, duplicate: false, text: sectionText, sha256: sha256Hex(sectionText) };
}
