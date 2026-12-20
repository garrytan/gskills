// Zero-I/O canonical SKILL.md frontmatter boundary linter shared across repo CI,
// gskills mine lint, trigger-matrix diagnostics, and sync-discovery normalization.
// Kept inside INSTALLER_PARTS with zero imports from lib/install/* or disk I/O.
import { extractFrontmatter } from './core/yaml.js';

export const NEGATIVE_CLAUSE_RE = /(?:^|[\s.;,(])(?:do\s+not\s+use|don't\s+use|never\s+use|avoid\s+using|not\s+for\s*:)/i;

export const CATCHALL_RE = /(?:\buse\s+(?:this\s+skill\s+)?for\s+(?:any|all|everything|anything|general)\b|\bhelp(?:s|ing)?\s+with\s+(?:any(?:thing|\s+task|\s+request|\s+question)|everything|all\s+tasks)\b|\bgeneral[- ]purpose\s+(?:assistant|helper|skill)\b|\bhandle(?:s|ing)?\s+(?:any|all)\s+(?:user\s+)?(?:task|request|question|prompt)s?\b|\bwhenever\s+the\s+user\s+(?:asks|needs)\s+help\b|\bfor\s+any\s+(?:coding|writing|general)?\s*task\b|^(?:general|universal|all[- ]purpose)\s+(?:skill|helper|assistant|tool)\b)/i;

const CONTROL_OR_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const WHEN_TO_USE_MAX_CHARS = 512;

export const BOUNDARY_LINT_CODES = Object.freeze({
  DESCRIPTION_MULTILINE: 'GSKILLS_CHECK_PROVENANCE_DESCRIPTION_MULTILINE',
  WHEN_TO_USE_SHAPE: 'GSKILLS_CHECK_PROVENANCE_WHEN_TO_USE_SHAPE',
  WHEN_TO_USE_NEGATIVE: 'GSKILLS_CHECK_PROVENANCE_WHEN_TO_USE_NEGATIVE',
  MECE_CATCHALL: 'GSKILLS_CHECK_PROVENANCE_MECE_CATCHALL',
});

function hasUnclosedInlineQuote(inline) {
  if (inline.startsWith('"')) {
    let i = 1;
    while (i < inline.length) {
      const ch = inline[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') return false;
      i++;
    }
    return true;
  }
  if (inline.startsWith("'")) {
    let i = 1;
    while (i < inline.length) {
      if (inline[i] === "'") {
        if (inline[i + 1] === "'") { i += 2; continue; }
        return false;
      }
      i++;
    }
    return true;
  }
  return false;
}

/**
 * Inspect whether a raw YAML frontmatter block declares a key as a single-line scalar.
 * Detects block scalars (|, |-, |+, >, >-, >+), empty headers, unclosed quoted scalars,
 * and indented continuation lines even past intervening blank or # comment lines.
 */
export function inspectSingleLineYamlScalar(rawFrontmatter, keyName = 'description') {
  if (typeof rawFrontmatter !== 'string' || !rawFrontmatter) {
    return { ok: false, style: 'missing', line: 0 };
  }
  const clean = rawFrontmatter.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const escapedKey = keyName.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  const keyRe = new RegExp('^' + escapedKey + '[ \t]*:(.*)$');
  const quotedKeyRe = new RegExp('^(?:"' + escapedKey + '"|\'' + escapedKey + '\')[ \t]*:(.*)$');
  for (let i = 0; i < lines.length; i++) {
    const qm = quotedKeyRe.exec(lines[i]);
    if (qm) {
      return { ok: false, style: 'quoted_key', line: i + 1 };
    }
    const m = keyRe.exec(lines[i]);
    if (!m) continue;
    const line = i + 1;
    const inline = m[1].trim();
    if (!inline || inline.startsWith('#')) {
      return { ok: false, style: 'multiline_empty_header', line };
    }
    if (/^[|>](?:[+-]\d*|\d+[+-]?)?(?:\s+#.*)?$/.test(inline)) {
      return { ok: false, style: inline.startsWith('|') ? 'literal_block' : 'folded_block', line };
    }
    if (hasUnclosedInlineQuote(inline)) {
      return { ok: false, style: 'multiline_wrapped', line };
    }
    if (inline.startsWith('"')) {
      let endIdx = -1;
      for (let k = 1; k < inline.length; k++) {
        if (inline[k] === '\\') { k++; continue; }
        if (inline[k] === '"') { endIdx = k; break; }
      }
      const dqBody = endIdx > 0 ? inline.slice(1, endIdx) : inline.slice(1);
      if (/(?:^|[^\\])(?:\\\\)*\\[rn]/.test(dqBody)) {
        return { ok: false, style: 'escaped_newline', line };
      }
    }
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || /^[ \t]*#/.test(lines[j]))) {
      j++;
    }
    if (j < lines.length && /^[ \t]+\S/.test(lines[j])) {
      return { ok: false, style: 'multiline_wrapped', line };
    }
    return { ok: true, style: 'single_line', line };
  }
  return { ok: false, style: 'missing', line: 0 };
}

/** Canonical single-line YAML description check shared across CI, mine-lint, trigger-matrix, and sync-discovery. */
export function checkSingleLineYamlDescription(rawFrontmatter) {
  const { ok, style } = inspectSingleLineYamlScalar(rawFrontmatter, 'description');
  return { ok, style };
}

function splitRawFrontmatter(skillMdText) {
  if (typeof skillMdText !== 'string') return { present: false, raw: '', lineOfKey: Object.create(null) };
  const clean = skillMdText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  if (!/^---[ \t]*$/.test(lines[0] || '')) {
    return { present: false, raw: '', lineOfKey: Object.create(null) };
  }
  let end = -1;
  const lineOfKey = Object.create(null);
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i])) { end = i; break; }
    const km = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:/.exec(lines[i]);
    if (km && !(km[1] in lineOfKey)) lineOfKey[km[1]] = i + 1;
  }
  if (end < 0) return { present: false, raw: '', lineOfKey: Object.create(null) };
  return { present: true, raw: lines.slice(1, end).join('\n'), lineOfKey };
}

/**
 * Lint a SKILL.md document for single-line YAML description, when_to_use / when-to-use shape
 * and negative-clause leakage, use_when reconciliation, and broad MECE catch-all phrasing.
 * Performs zero disk I/O.
 */
export function lintSkillBoundaries(skillMdText, opts = {}) {
  const surface = opts.surface === 'mine-lint' ? 'mine-lint' : 'ci';
  const blockingSeverity = surface === 'mine-lint' ? 'warning' : 'error';
  const openclawLocalOnly = Boolean(opts.openclawLocalOnly && surface === 'mine-lint');
  const targetPath = typeof opts.targetPath === 'string' && opts.targetPath.trim() ? opts.targetPath.trim() : '<path>';
  const slug = typeof opts.slug === 'string' && opts.slug.trim() ? opts.slug.trim() : '<slug>';

  const split = splitRawFrontmatter(skillMdText);
  if (!split.present) return [];

  const extracted = extractFrontmatter(skillMdText);
  const data = extracted.data && typeof extracted.data === 'object' ? extracted.data : Object.create(null);
  const findings = [];

  // 1. Canonical single-line YAML description check (also catches escaped newlines & quoted keys).
  const descCheck = inspectSingleLineYamlScalar(split.raw, 'description');
  const parsedDescHasNewline = typeof data.description === 'string' && /[\r\n]/.test(data.description);
  const parsedDescQuotedKey = descCheck.style === 'missing' && typeof data.description === 'string';
  if ((!descCheck.ok && descCheck.style !== 'missing') || parsedDescHasNewline || parsedDescQuotedKey) {
    const style = !descCheck.ok && descCheck.style !== 'missing'
      ? descCheck.style
      : parsedDescHasNewline
        ? 'escaped_newline'
        : 'quoted_key';
    let fix = 'Collapse description: into a single-line YAML scalar in SKILL.md (for example: description: "One-line summary of when to use this skill.").';
    if (openclawLocalOnly) {
      fix += ' Or normalize on adoption with: gskills mine add ' + targetPath + ' --local-only.';
    }
    findings.push({
      code: BOUNDARY_LINT_CODES.DESCRIPTION_MULTILINE,
      rule: 'description-multiline',
      severity: blockingSeverity,
      line: descCheck.line > 0 ? descCheck.line + 1 : 2,
      style,
      message: 'frontmatter description uses multiline or non-canonical YAML (' + style + '); use an unquoted key with a single-line scalar so every harness parses it identically',
      fix,
    });
  }

  // 2. Reconcile use_when: in CI emit a shape error with direct rename hint;
  // in mine-lint, lib/load-check.mjs already refuses use_when with that rename fix.
  const hasUseWhen = Object.hasOwn(data, 'use_when') || Object.hasOwn(split.lineOfKey, 'use_when');
  if (hasUseWhen && surface !== 'mine-lint') {
    findings.push({
      code: BOUNDARY_LINT_CODES.WHEN_TO_USE_SHAPE,
      rule: 'when-to-use-shape',
      severity: 'error',
      line: split.lineOfKey.use_when ?? 1,
      message: 'frontmatter uses unsupported key use_when; rename use_when: to when_to_use:',
      fix: 'Rename use_when: to when_to_use: in SKILL.md frontmatter.',
    });
  }

  // 3. Validate when_to_use and GBrain when-to-use consistently.
  const hasWhenUnderscore = Object.hasOwn(data, 'when_to_use') || Object.hasOwn(split.lineOfKey, 'when_to_use');
  const hasWhenHyphen = Object.hasOwn(data, 'when-to-use') || Object.hasOwn(split.lineOfKey, 'when-to-use');
  if (hasWhenUnderscore && hasWhenHyphen) {
    findings.push({
      code: BOUNDARY_LINT_CODES.WHEN_TO_USE_SHAPE,
      rule: 'when-to-use-shape',
      severity: blockingSeverity,
      line: split.lineOfKey['when-to-use'] ?? split.lineOfKey.when_to_use ?? 1,
      message: 'frontmatter defines both when_to_use and when-to-use; keep only one canonical key',
      fix: 'Keep when_to_use: and remove the duplicate when-to-use: key in SKILL.md frontmatter.',
    });
  }

  for (const key of ['when_to_use', 'when-to-use']) {
    if (!Object.hasOwn(data, key) && !Object.hasOwn(split.lineOfKey, key)) continue;
    const line = split.lineOfKey[key] ?? 1;
    const rawScalar = inspectSingleLineYamlScalar(split.raw, key);
    const val = Object.hasOwn(data, key) ? data[key] : undefined;
    let shapeReason = null;
    if (typeof val !== 'string') {
      shapeReason = key + ' must be a single-line string scalar';
    } else if (!val.trim()) {
      shapeReason = key + ' must not be empty';
    } else if (/[\r\n]/.test(val) || !rawScalar.ok) {
      shapeReason = key + ' must be a single-line YAML scalar';
    } else if (val.trim().length > WHEN_TO_USE_MAX_CHARS) {
      shapeReason = key + ' is ' + val.trim().length + ' characters (maximum ' + WHEN_TO_USE_MAX_CHARS + ')';
    } else if (CONTROL_OR_BIDI_RE.test(val)) {
      shapeReason = key + ' must not contain control or direction-changing characters';
    }

    if (shapeReason) {
      findings.push({
        code: BOUNDARY_LINT_CODES.WHEN_TO_USE_SHAPE,
        rule: 'when-to-use-shape',
        severity: blockingSeverity,
        line,
        message: shapeReason,
        fix: 'Set ' + key + ': to a single-line string of 1-' + WHEN_TO_USE_MAX_CHARS + ' characters without control characters.',
      });
    }

    if (typeof val === 'string' && val.trim() && NEGATIVE_CLAUSE_RE.test(val)) {
      findings.push({
        code: BOUNDARY_LINT_CODES.WHEN_TO_USE_NEGATIVE,
        rule: 'when-to-use-negative',
        severity: blockingSeverity,
        line,
        message: key + ' contains a negative exclusion clause; keep ' + key + ' strictly positive',
        fix: 'Remove negative exclusion phrases from ' + key + '; declare frontmatter anti_triggers: and record exclusions in provenance/' + slug + '.json do_not_use_when[] and skills/' + slug + '/routing-eval.jsonl.',
      });
    }
  }

  // 4. Broad MECE catch-all phrasing (warning only).
  for (const field of ['description', 'when_to_use', 'when-to-use']) {
    const val = Object.hasOwn(data, field) ? data[field] : undefined;
    if (typeof val !== 'string' || !val.trim()) continue;
    if (CATCHALL_RE.test(val)) {
      findings.push({
        code: BOUNDARY_LINT_CODES.MECE_CATCHALL,
        rule: 'mece-catchall',
        severity: 'warning',
        line: split.lineOfKey[field] ?? 1,
        message: 'frontmatter ' + field + ' uses broad catch-all phrasing lacking domain specificity',
        fix: 'Narrow ' + field + ' to concrete domain tasks, inputs, and outputs so routing stays distinct from sibling skills.',
      });
    }
  }

  return findings;
}
