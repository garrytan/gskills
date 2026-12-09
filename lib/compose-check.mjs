// Shared static DAG, schema, section, closure, and token-budget verifier for
// composable skills (composes:). Kept inside copyLib closure and INSTALLER_PARTS
// with zero imports from lib/install/* so repo CI, gskills mine lint,
// gskills doctor, CLI inspection, and standalone skill scripts consume one engine.
import fs from 'node:fs';
import path from 'node:path';
import { extractFrontmatter, SKILL_FILE_CAP_BYTES, yamlFields } from './core/yaml.js';
import {
  COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  parseComposes,
  SKILL_COMPOSES_MAX,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
} from './core/resolver.js';

export { extractFrontmatter, parseComposes, yamlFields };

export const COMPOSE_CHECK_CODES = Object.freeze({
  'composes/alias-uses': 'deprecated uses: frontmatter key (rename uses: to composes:)',
  'composes/schema': 'invalid composes: schema or entry shape',
  'composes/duplicate': 'duplicate skill target in composes:',
  'composes/dangling': 'composed target skill does not exist',
  'composes/deprecated': 'composed target skill is marked deprecated: true',
  'composes/cycle': 'dependency cycle detected in composes: graph',
  'composes/depth': 'transitive composes: depth exceeds maximum',
  'composes/children': 'transitive composed dependency count exceeds maximum',
  'composes/tokens': 'required composed closure body token estimate exceeds budget',
  'composes/set-closure': 'required dependency crosses install set boundaries',
  'composes/brain-mode-closure': 'standalone skill requires a brain-backed dependency',
  'composes/audience-closure': 'non-owner skill requires an audience: owner dependency',
  'composes/trust-boundary': 'required dependency crosses a mutation or trust boundary',
  'composes/section-missing': 'declared composes: section anchor does not exist in target SKILL.md',
  'composes/prose-drift': '## Composed Skills fallback section does not match frontmatter composes:',
  'composes/duplication': 'parent skill duplicates normative rules already owned by its composed child',
});

export const ALLOWLISTABLE_COMPOSE_CODES = Object.freeze(new Set(['composes/duplication']));

export const DEFAULT_COMPOSE_LIMITS = Object.freeze({
  maxDepth: COMPOSE_MAX_DEPTH_DEFAULT,
  maxChildren: COMPOSE_MAX_CHILDREN_DEFAULT,
  tokenBudget: COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  maxDirect: SKILL_COMPOSES_MAX,
  unknownTokens: UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  duplicationOverlapThreshold: 0.15,
  duplicationMinChildNgrams: 25,
  duplicationNormativeLines: 3,
});

const CJK_G = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g;
const NORMATIVE_LINE_RE = /\b(?:must|never|shall|always|required|do not|don't|forbid|prohibit|mandatory|tolerance|datum)\b|±/i;

export function estimateTokens(text) {
  if (!text) return 0;
  const cjk = text.match(CJK_G)?.length ?? 0;
  return Math.ceil((text.length - cjk) / 4) + cjk;
}

export function estimateBodyTokens(body, { rawBytes = null, unknownTokens = DEFAULT_COMPOSE_LIMITS.unknownTokens } = {}) {
  if (typeof body !== 'string' || !body.trim()) {
    return { tokens: unknownTokens, estimated: true, truncated: false };
  }
  const bytes = rawBytes ?? Buffer.byteLength(body, 'utf8');
  if (bytes > SKILL_FILE_CAP_BYTES) {
    const sliced = Buffer.from(body, 'utf8').subarray(0, SKILL_FILE_CAP_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
    return { tokens: Math.max(estimateTokens(sliced), unknownTokens), estimated: true, truncated: true };
  }
  return { tokens: estimateTokens(body), estimated: false, truncated: false };
}

function slugifyHeading(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function stripLeadingSectionPrefix(text) {
  return String(text ?? '')
    .replace(/^(?:§\s*\d+(?:\.\d+)*|section\s+\d+(?:\.\d+)*|\d+(?:\.\d+)*)[.):–—-]?\s*/i, '')
    .trim();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Extract ATX Markdown headings outside fenced code blocks with 1-based line numbers. */
export function extractHeadings(body, { startLine = 1 } = {}) {
  const headings = [];
  if (typeof body !== 'string' || !body) return headings;
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line) || /^ {0,3}(~{3,})/.exec(line);
    if (open) {
      inFence = true;
      fenceChar = open[1][0];
      fenceLen = open[1].length;
      continue;
    }
    const hm = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (!hm) continue;
    const text = hm[2].trim();
    const strippedText = stripLeadingSectionPrefix(text);
    headings.push({
      level: hm[1].length,
      text,
      strippedText,
      slug: slugifyHeading(text),
      strippedSlug: slugifyHeading(strippedText),
      line: startLine + i,
    });
  }
  return headings;
}

/** Verify whether a declared sections: anchor resolves to a heading in target SKILL.md. */
export function matchesSectionAnchor(anchor, headings) {
  if (typeof anchor !== 'string' || !anchor.trim() || !Array.isArray(headings) || headings.length === 0) return false;
  const raw = anchor.trim();
  const lower = raw.toLowerCase().replace(/\s+/g, ' ');
  const anchorSlug = slugifyHeading(raw);
  const strippedAnchorSlug = slugifyHeading(stripLeadingSectionPrefix(raw));

  let secNum = null;
  const symMatch = /^§\s*(\d+(?:\.\d+)*)$/.exec(raw);
  if (symMatch) secNum = symMatch[1];
  else {
    const numMatch = /^(?:section[\s-]+)?(\d+(?:\.\d+)*)$/i.exec(raw);
    if (numMatch) secNum = numMatch[1];
  }
  const secSymRe = secNum ? new RegExp('(?<![0-9.])§\\s*' + escapeRegex(secNum) + '(?!\\.[0-9]|[0-9])', 'i') : null;
  const secLeadRe = secNum ? new RegExp('^(?:section\\s+)?' + escapeRegex(secNum) + '(?:\\.(?![0-9])|[:\\s–—-]|$)', 'i') : null;
  const secSlug = secNum ? 'section-' + secNum.replace(/\./g, '-') : null;

  for (const h of headings) {
    const hLower = h.text.toLowerCase().replace(/\s+/g, ' ');
    const hStrippedLower = h.strippedText.toLowerCase().replace(/\s+/g, ' ');
    if (hLower === lower || (hStrippedLower && hStrippedLower === lower)) return true;
    if (anchorSlug && (h.slug === anchorSlug || (h.strippedSlug && h.strippedSlug === anchorSlug))) return true;
    if (strippedAnchorSlug && strippedAnchorSlug === anchorSlug && h.strippedSlug === strippedAnchorSlug) return true;
    if (secNum) {
      if (secSymRe.test(h.text) || secLeadRe.test(h.text) || h.slug === secSlug) return true;
    }
  }
  return false;
}

/** Extract the markdown body under an explicit "## Composed Skills" heading, if present. */
export function extractComposedSkillsSection(body, { startLine = 1 } = {}) {
  if (typeof body !== 'string' || !body) return null;
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let start = -1;
  let startLevel = 2;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) inFence = false;
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line) || /^ {0,3}(~{3,})/.exec(line);
    if (open) { inFence = true; fenceChar = open[1][0]; fenceLen = open[1].length; continue; }
    const hm = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].trim().toLowerCase();
      if (start < 0) {
        if (title === 'composed skills') {
          start = i + 1;
          startLevel = level;
        }
      } else if (level <= startLevel) {
        return { text: lines.slice(start, i).join('\n'), headingLine: startLine + start - 1 };
      }
    }
  }
  if (start >= 0) return { text: lines.slice(start).join('\n'), headingLine: startLine + start - 1 };
  return null;
}

function stripNonProseForDuplication(body) {
  if (typeof body !== 'string' || !body) return [];
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let skipComposedSection = false;
  let skipLevel = 2;

  for (const line of lines) {
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) inFence = false;
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line) || /^ {0,3}(~{3,})/.exec(line);
    if (open) { inFence = true; fenceChar = open[1][0]; fenceLen = open[1].length; continue; }
    const hm = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].trim().toLowerCase();
      if (title === 'composed skills') { skipComposedSection = true; skipLevel = level; continue; }
      if (skipComposedSection && level <= skipLevel) skipComposedSection = false;
      continue;
    }
    if (skipComposedSection) continue;
    const trimmed = line.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function tokenizeWords(lines) {
  return lines
    .join(' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s±-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

function ngramsOf(words, n = 5) {
  const set = new Set();
  for (let i = 0; i <= words.length - n; i++) {
    set.add(words.slice(i, i + n).join(' '));
  }
  return set;
}

function normalizeNormativeLine(line) {
  return line
    .replace(/^[-*+]\s+|^\d+[.)]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Detect rule duplication between a parent skill and its composed child skill. */
export function checkBodyDuplication(parentBody, childBody, limits = DEFAULT_COMPOSE_LIMITS) {
  const parentLines = stripNonProseForDuplication(parentBody);
  const childLines = stripNonProseForDuplication(childBody);
  if (!parentLines.length || !childLines.length) {
    return { duplicated: false, overlapRatio: 0, sharedNormativeLines: 0, sampleLine: null };
  }

  const childWords = tokenizeWords(childLines);
  const parentWords = tokenizeWords(parentLines);
  const childNgrams = ngramsOf(childWords, 5);
  const parentNgrams = ngramsOf(parentWords, 5);

  let overlapCount = 0;
  if (childNgrams.size >= (limits.duplicationMinChildNgrams ?? DEFAULT_COMPOSE_LIMITS.duplicationMinChildNgrams)) {
    for (const g of childNgrams) if (parentNgrams.has(g)) overlapCount++;
  }
  const overlapRatio = childNgrams.size > 0 ? overlapCount / childNgrams.size : 0;

  const childNorm = new Map();
  for (const line of childLines) {
    const norm = normalizeNormativeLine(line);
    if (norm.length >= 24 && NORMATIVE_LINE_RE.test(norm)) childNorm.set(norm, line);
  }
  let sharedNormativeLines = 0;
  let sampleLine = null;
  const seenNorm = new Set();
  for (const line of parentLines) {
    const norm = normalizeNormativeLine(line);
    if (childNorm.has(norm) && !seenNorm.has(norm)) {
      seenNorm.add(norm);
      sharedNormativeLines++;
      if (!sampleLine) sampleLine = line.slice(0, 120);
    }
  }

  const minNgrams = limits.duplicationMinChildNgrams ?? DEFAULT_COMPOSE_LIMITS.duplicationMinChildNgrams;
  const overlapThreshold = limits.duplicationOverlapThreshold ?? DEFAULT_COMPOSE_LIMITS.duplicationOverlapThreshold;
  const normThreshold = limits.duplicationNormativeLines ?? DEFAULT_COMPOSE_LIMITS.duplicationNormativeLines;
  const duplicated = (childNgrams.size >= minNgrams && overlapRatio >= overlapThreshold) || sharedNormativeLines >= normThreshold;
  return { duplicated, overlapRatio: Number(overlapRatio.toFixed(4)), sharedNormativeLines, sampleLine };
}

function scanFrontmatterLines(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const lineOfKey = Object.create(null);
  let endLine = 0;
  if (!/^---[ \t]*$/.test(lines[0] || '')) return { lineOfKey, endLine: 0 };
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i])) { endLine = i + 1; break; }
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(lines[i]);
    if (m && !(m[1] in lineOfKey)) lineOfKey[m[1]] = i + 1;
  }
  return { lineOfKey, endLine };
}

function isOwnerOnly(fm) {
  if (!fm || typeof fm !== 'object') return false;
  for (const [k, v] of Object.entries(fm)) {
    if (k.toLowerCase() !== 'audience') continue;
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') { if (v.trim() !== '') return true; }
    else if (Array.isArray(v)) { if (v.some((x) => typeof x === 'string' && x.trim() !== '')) return true; }
    else return true;
  }
  return false;
}

const DISABLE_MODEL_INVOCATION_LINE = /^\s*["']?disable-model-invocation["']?\s*:\s*["']?true["']?\s*(?:#.*)?$/im;
const INELIGIBLE_LINE = /^\s*["']?eligible["']?\s*:\s*["']?false["']?\s*(?:#.*)?$/im;
const COMPOSES_RAW_LINE = /^\s*["']?composes["']?\s*:/im;
const USES_RAW_LINE = /^\s*["']?uses["']?\s*:/im;

/** Parse one SKILL.md document into normalized composition metadata. */
export function parseSkillComposeMeta(text, { filePath = 'SKILL.md', slug = '' } = {}) {
  const { lineOfKey, endLine } = scanFrontmatterLines(text);
  const extracted = extractFrontmatter(text);
  const data = extracted.data && typeof extracted.data === 'object' ? extracted.data : null;
  const rawFm = typeof extracted.raw === 'string' ? extracted.raw : '';
  const hasComposes = Boolean((data && Object.hasOwn(data, 'composes')) || (!data && extracted.error && COMPOSES_RAW_LINE.test(rawFm)));
  const hasUses = Boolean((data && Object.hasOwn(data, 'uses')) || (!data && extracted.error && !hasComposes && USES_RAW_LINE.test(rawFm)));

  const composesRaw = data && Object.hasOwn(data, 'composes') ? data.composes : data && Object.hasOwn(data, 'uses') ? data.uses : undefined;
  const parsed = composesRaw !== undefined ? parseComposes(composesRaw) : { composes: [], problems: [], present: false };
  const duplicateProblems = [];
  const schemaProblems = [];
  for (const p of parsed.problems) {
    if (p.startsWith('composes/duplicate:')) duplicateProblems.push(p);
    else schemaProblems.push(p);
  }
  if (!data && extracted.error && (hasComposes || hasUses) && schemaProblems.length === 0) {
    schemaProblems.push('composes frontmatter failed YAML parsing (malformed YAML, alias, or unclosed frontmatter fence); fix composes: syntax.');
  }

  const modelInvocable = data
    ? !(data['disable-model-invocation'] === true || data['disable-model-invocation'] === 'true')
    : !DISABLE_MODEL_INVOCATION_LINE.test(rawFm);
  const eligible = data
    ? !(data.eligible === false || data.eligible === 'false')
    : !INELIGIBLE_LINE.test(rawFm);
  const indexSkipReason =
    schemaProblems.length > 0 || duplicateProblems.length > 0
      ? 'invalid_composes'
      : !modelInvocable
        ? 'not_model_invocable'
        : !eligible
          ? 'ineligible'
          : null;

  const body = extracted.body ?? '';
  const bodyStartLine = endLine > 0 ? endLine + 1 : 1;
  const headings = extractHeadings(body, { startLine: bodyStartLine });
  const tokenInfo = body.trim() ? estimateBodyTokens(text) : estimateBodyTokens(body);
  const name = typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : slug;

  return {
    slug: slug || name,
    name,
    path: filePath,
    frontmatterError: extracted.error ? (extracted.error.message || String(extracted.error)) : null,
    data,
    lineOfKey,
    composesLine: lineOfKey.composes ?? lineOfKey.uses ?? 1,
    usesLine: lineOfKey.uses ?? 1,
    hasComposes,
    hasUses,
    composes: parsed.composes,
    schemaProblems,
    duplicateProblems,
    modelInvocable,
    eligible,
    indexSkipReason,
    deprecated: data?.deprecated === true || data?.deprecated === 'true',
    replacedBy: typeof data?.replaced_by === 'string' && data.replaced_by.trim() ? data.replaced_by.trim() : null,
    ownerOnly: isOwnerOnly(data),
    mutating: typeof data?.mutating === 'boolean' ? data.mutating : null,
    description: typeof data?.description === 'string' ? data.description.trim() : '',
    body,
    headings,
    bodyTokens: tokenInfo.tokens,
    bodyTokensEstimated: tokenInfo.estimated,
    bodyTokensTruncated: tokenInfo.truncated,
    hasComposabilityContract: /^ {0,3}##[ \t]+Composability Contract\b/im.test(body),
    composedSkillsSection: extractComposedSkillsSection(body, { startLine: bodyStartLine }),
  };
}

/** Resolve a bare or namespaced target reference against a catalog map. */
export function resolveTargetSlug(rawRef, skillsBySlug, parentNamespace = null) {
  if (typeof rawRef !== 'string' || !rawRef) return { ok: false, target: null, resolvedSlug: null };
  if (parentNamespace && !rawRef.includes(':')) {
    const nsQualified = parentNamespace + ':' + rawRef;
    if (skillsBySlug.has(nsQualified)) return { ok: true, target: skillsBySlug.get(nsQualified), resolvedSlug: nsQualified };
  }
  if (skillsBySlug.has(rawRef)) return { ok: true, target: skillsBySlug.get(rawRef), resolvedSlug: rawRef };
  if (rawRef.startsWith('gsk:')) {
    const bare = rawRef.slice(4);
    if (skillsBySlug.has(bare)) return { ok: true, target: skillsBySlug.get(bare), resolvedSlug: bare };
  } else if (!rawRef.includes(':')) {
    const qualified = 'gsk:' + rawRef;
    if (skillsBySlug.has(qualified)) return { ok: true, target: skillsBySlug.get(qualified), resolvedSlug: qualified };
  }
  return { ok: false, target: null, resolvedSlug: null };
}

function buildSetLookup(sets) {
  if (!sets || typeof sets !== 'object') return null;
  const map = new Map();
  for (const [setName, def] of Object.entries(sets)) {
    if (!Array.isArray(def?.skills)) continue;
    for (const s of def.skills) map.set(s, setName);
  }
  return map;
}

function makeFinding({ code, severity = 'error', path: filePath, line = 1, skill, child, section, mode, actual, expected, fix, message }) {
  return {
    code,
    severity,
    path: filePath,
    line,
    skill,
    ...(child !== undefined ? { child } : {}),
    ...(section !== undefined ? { section } : {}),
    ...(mode !== undefined ? { mode } : {}),
    actual: String(actual ?? ''),
    expected: String(expected ?? ''),
    fix: String(fix ?? ''),
    message: message || (code + ': actual=' + actual + ' expected=' + expected + ' fix=' + fix),
  };
}

export function formatComposeFinding(f) {
  const parts = [f.code + ': ' + f.message];
  if (f.actual) parts.push('actual: ' + f.actual);
  if (f.expected) parts.push('expected: ' + f.expected);
  if (f.fix) parts.push('fix: ' + f.fix);
  return (f.line ? f.path + ':' + f.line : f.path) + '  ' + parts.join(' | ');
}

/**
 * Validate a set of skills for composable dependency schema, DAG acyclicity,
 * missing/deprecated targets, section anchors, set & brain-mode closure,
 * audience & trust boundaries, depth/children/token budgets, duplication, and
 * prose fallback drift.
 */
export function validateComposeGraph(rawSkills, options = {}) {
  const limits = { ...DEFAULT_COMPOSE_LIMITS, ...(options.limits ?? {}) };
  const aliasMode = options.aliasMode ?? 'warn';
  const checkSections = options.checkSections !== false;
  const checkDuplication = options.checkDuplication !== false;
  const checkProseDrift = options.checkProseDrift !== false;
  const mirrorIndexerEligibility = options.mirrorIndexerEligibility === true;
  const setLookup = buildSetLookup(options.sets);
  const brainModes = options.brainModes && typeof options.brainModes === 'object' ? options.brainModes : null;
  const targetSlugs = options.targetSlugs ? new Set(options.targetSlugs) : null;

  const skillsBySlug = new Map();
  const primarySlugs = new Set();

  const register = (entry, isPrimary) => {
    const slug = entry.slug || entry.name;
    if (!slug) return;
    const meta = entry.meta ?? parseSkillComposeMeta(entry.text ?? '', { filePath: entry.path ?? ('skills/' + slug + '/SKILL.md'), slug });
    const record = {
      ...meta,
      slug,
      set: entry.set ?? (setLookup ? (setLookup.get(slug) ?? null) : null),
      brainMode: entry.brainMode ?? (brainModes ? (brainModes[slug]?.brain_mode ?? null) : null),
      trusted: entry.trusted !== false,
      source: entry.source ?? null,
      namespace: entry.namespace ?? (slug.includes(':') ? slug.slice(0, slug.indexOf(':')) : null),
      primary: isPrimary,
    };
    if (!skillsBySlug.has(slug) || isPrimary) skillsBySlug.set(slug, record);
    if (isPrimary) primarySlugs.add(slug);
  };

  for (const s of options.externalTargets ?? []) register(s, false);
  for (const s of rawSkills ?? []) register(s, true);

  const shouldReport = (slug) => (!targetSlugs ? primarySlugs.has(slug) : targetSlugs.has(slug));
  const findings = [];
  const adj = new Map();
  const sortedSlugs = [...skillsBySlug.keys()].sort();

  // 1. Schema, alias-uses, duplicate, direct edge, section, closure, trust, duplication & prose checks.
  for (const slug of sortedSlugs) {
    const node = skillsBySlug.get(slug);
    const report = shouldReport(slug);

    if (node.hasUses && report) {
      findings.push(makeFinding({
        code: 'composes/alias-uses',
        severity: aliasMode === 'error' ? 'error' : 'warning',
        path: node.path,
        line: node.usesLine,
        skill: slug,
        actual: 'uses:',
        expected: 'composes:',
        fix: 'rename uses: to composes:',
        message: 'deprecated frontmatter key "uses:" used instead of canonical "composes:"',
      }));
    }

    if (report) {
      for (const p of node.duplicateProblems) {
        const m = /repeats skill "([^"]+)"/.exec(p);
        const dupChild = m ? m[1] : undefined;
        findings.push(makeFinding({
          code: 'composes/duplicate',
          severity: 'error',
          path: node.path,
          line: node.composesLine,
          skill: slug,
          child: dupChild,
          actual: dupChild ?? 'duplicate entry',
          expected: 'each composed target listed at most once',
          fix: dupChild ? 'remove the duplicate "' + dupChild + '" entry from composes:' : 'remove duplicate entries from composes:',
          message: p.replace(/^composes\/duplicate:\s*/, ''),
        }));
      }
      for (const p of node.schemaProblems) {
        findings.push(makeFinding({
          code: 'composes/schema',
          severity: 'error',
          path: node.path,
          line: node.composesLine,
          skill: slug,
          actual: p,
          expected: 'list of up to ' + limits.maxDirect + ' skill slugs or { skill, mode?, sections?, role? } objects',
          fix: 'fix the invalid composes: entry in ' + node.path,
          message: p,
        }));
      }
    }

    const edges = [];
    const seenResolved = new Set();
    for (const entry of node.composes) {
      const bound = resolveTargetSlug(entry.skill, skillsBySlug, node.namespace);
      if (!bound.ok) {
        if (report) {
          findings.push(makeFinding({
            code: 'composes/dangling',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: entry.skill,
            mode: entry.mode,
            actual: entry.skill,
            expected: 'an existing skill slug in the catalog',
            fix: 'create or install "' + entry.skill + '", or remove it from composes:',
            message: 'composed target "' + entry.skill + '" does not exist',
          }));
        }
        edges.push({ raw: entry.skill, to: null, mode: entry.mode, sections: entry.sections ?? [], role: entry.role ?? null, status: 'missing' });
        continue;
      }

      const target = bound.target;
      const targetSlug = bound.resolvedSlug;
      if (mirrorIndexerEligibility && target.indexSkipReason) {
        if (report) {
          const skipFix =
            target.indexSkipReason === 'not_model_invocable'
              ? 'remove disable-model-invocation: true from ' + target.path + ' or remove "' + targetSlug + '" from composes:'
              : target.indexSkipReason === 'ineligible'
                ? 'remove eligible: false from ' + target.path + ' or remove "' + targetSlug + '" from composes:'
                : 'fix invalid composes: frontmatter in ' + target.path;
          findings.push(makeFinding({
            code: 'composes/dangling',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            mode: entry.mode,
            actual: targetSlug + ' (skipped by indexer: ' + target.indexSkipReason + ')',
            expected: 'an indexed, model-invocable skill in the catalog',
            fix: skipFix,
            message: 'composed target "' + targetSlug + '" is skipped by the indexer (' + target.indexSkipReason + ')',
          }));
        }
        edges.push({ raw: entry.skill, to: null, mode: entry.mode, sections: entry.sections ?? [], role: entry.role ?? null, status: 'missing' });
        continue;
      }
      if (seenResolved.has(targetSlug)) {
        if (report) {
          findings.push(makeFinding({
            code: 'composes/duplicate',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            actual: entry.skill,
            expected: 'each composed target listed at most once',
            fix: 'remove the duplicate reference to "' + targetSlug + '" from composes:',
            message: 'composes: references "' + targetSlug + '" more than once',
          }));
        }
        continue;
      }
      seenResolved.add(targetSlug);
      const crossTrustedToUntrusted = Boolean(node.trusted && !target.trusted);
      const crossSourceUntrusted = (!node.trusted && Boolean(node.source && target.source && node.source !== target.source)) || crossTrustedToUntrusted;
      const crossSourceDowngraded = entry.mode === 'required' && crossSourceUntrusted && target.mutating !== true && !target.ownerOnly;
      edges.push({
        raw: entry.skill,
        to: targetSlug,
        mode: entry.mode,
        ...(crossSourceDowngraded ? { downgraded: true } : {}),
        sections: entry.sections ?? [],
        role: entry.role ?? null,
        status: target.deprecated ? 'deprecated' : 'resolved',
      });

      if (!report) continue;

      if (target.deprecated) {
        findings.push(makeFinding({
          code: 'composes/deprecated',
          severity: 'error',
          path: node.path,
          line: node.composesLine,
          skill: slug,
          child: targetSlug,
          mode: entry.mode,
          actual: targetSlug + ' (deprecated: true)',
          expected: 'non-deprecated target skill',
          fix: target.replacedBy ? 'update composes: to use "' + target.replacedBy + '" instead of "' + targetSlug + '"' : 'remove deprecated dependency "' + targetSlug + '" from composes:',
          message: 'composed target "' + targetSlug + '" is deprecated' + (target.replacedBy ? ' (replaced by "' + target.replacedBy + '")' : ''),
        }));
      }

      if (checkSections && entry.sections?.length && Array.isArray(target.headings)) {
        const available = target.headings.map((h) => h.text).slice(0, 8);
        for (const sec of entry.sections) {
          if (!matchesSectionAnchor(sec, target.headings)) {
            findings.push(makeFinding({
              code: 'composes/section-missing',
              severity: 'error',
              path: node.path,
              line: node.composesLine,
              skill: slug,
              child: targetSlug,
              section: sec,
              mode: entry.mode,
              actual: sec,
              expected: available.length ? available.join(', ') : 'a matching Markdown heading in ' + target.path,
              fix: 'update sections: for "' + targetSlug + '" to match an existing heading in ' + target.path,
              message: 'section anchor "' + sec + '" does not exist in "' + targetSlug + '" (' + target.path + ')',
            }));
          }
        }
      }

      if (entry.mode === 'required') {
        if (setLookup) {
          const pSet = node.set;
          const cSet = target.set;
          if (!cSet) {
            findings.push(makeFinding({
              code: 'composes/set-closure',
              severity: 'error',
              path: node.path,
              line: node.composesLine,
              skill: slug,
              child: targetSlug,
              actual: targetSlug + ' (unlisted in sets.json)',
              expected: 'skill listed in sets.json',
              fix: 'add "' + targetSlug + '" to sets.json in the same set as "' + slug + '" or to "default"',
              message: 'required dependency "' + targetSlug + '" is not listed in sets.json',
            }));
          } else if (pSet === 'default' && cSet !== 'default') {
            findings.push(makeFinding({
              code: 'composes/set-closure',
              severity: 'error',
              path: node.path,
              line: node.composesLine,
              skill: slug,
              child: targetSlug,
              actual: slug + ' (set: default) -> ' + targetSlug + ' (set: ' + cSet + ')',
              expected: 'default-set skills may only require default-set skills',
              fix: 'move "' + targetSlug + '" to "default", move "' + slug + '" to "' + cSet + '", or change mode to optional',
              message: 'default-set skill "' + slug + '" requires optional-set skill "' + targetSlug + '" (set "' + cSet + '")',
            }));
          } else if (pSet && pSet !== 'default' && cSet !== 'default' && cSet !== pSet) {
            findings.push(makeFinding({
              code: 'composes/set-closure',
              severity: 'error',
              path: node.path,
              line: node.composesLine,
              skill: slug,
              child: targetSlug,
              actual: slug + ' (set: ' + pSet + ') -> ' + targetSlug + ' (set: ' + cSet + ')',
              expected: 'required target in set "' + pSet + '" or "default"',
              fix: 'place "' + slug + '" and "' + targetSlug + '" in the same set, move "' + targetSlug + '" to "default", or change mode to optional',
              message: 'optional-set skill "' + slug + '" (set "' + pSet + '") requires skill "' + targetSlug + '" from a different optional set "' + cSet + '"',
            }));
          }
        }

        if (brainModes) {
          const pMode = node.brainMode;
          const cMode = target.brainMode;
          if ((pMode === 'none' || pMode === 'optional') && cMode === 'required') {
            findings.push(makeFinding({
              code: 'composes/brain-mode-closure',
              severity: 'error',
              path: node.path,
              line: node.composesLine,
              skill: slug,
              child: targetSlug,
              actual: slug + ' (brain_mode: ' + pMode + ') -> ' + targetSlug + ' (brain_mode: required)',
              expected: 'brain_mode: none or optional on required dependency',
              fix: 'change "' + targetSlug + '" to mode: optional, remove brain dependency from "' + targetSlug + '", or mark "' + slug + '" brain_mode: required',
              message: 'standalone-eligible skill "' + slug + '" (brain_mode: ' + pMode + ') requires brain-only skill "' + targetSlug + '"',
            }));
          }
        }

        if (!node.ownerOnly && target.ownerOnly) {
          findings.push(makeFinding({
            code: 'composes/audience-closure',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            actual: slug + ' (general audience) -> ' + targetSlug + ' (audience: owner)',
            expected: 'audience: owner on parent or non-owner target',
            fix: 'add audience: owner to "' + slug + '", change "' + targetSlug + '" to mode: optional, or remove it from composes:',
            message: 'non-owner skill "' + slug + '" requires audience: owner skill "' + targetSlug + '"',
          }));
        }

        if (node.mutating === false && target.mutating === true) {
          findings.push(makeFinding({
            code: 'composes/trust-boundary',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            actual: slug + ' (mutating: false) -> ' + targetSlug + ' (mutating: true)',
            expected: 'read-only (mutating: false) required dependency or mutating: true on parent',
            fix: 'set mutating: true on "' + slug + '", change "' + targetSlug + '" to mode: optional, or factor shared read-only rules into a mutating: false base skill',
            message: 'read-only skill "' + slug + '" (mutating: false) requires mutating skill "' + targetSlug + '"',
          }));
        }

        if (!node.trusted && node.source && target.source && node.source !== target.source && (target.mutating === true || target.ownerOnly)) {
          findings.push(makeFinding({
            code: 'composes/trust-boundary',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            actual: slug + ' (untrusted ' + node.source + ') -> ' + targetSlug + ' (' + target.source + ')',
            expected: 'same-source target or mode: optional for privileged targets',
            fix: 'change "' + targetSlug + '" to mode: optional or bundle the dependency inside the same source',
            message: 'untrusted skill "' + slug + '" requires cross-source privileged skill "' + targetSlug + '"',
          }));
        }

        if (node.trusted && !target.trusted && (target.mutating === true || target.ownerOnly)) {
          findings.push(makeFinding({
            code: 'composes/trust-boundary',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            actual: slug + ' (trusted' + (node.source ? ' ' + node.source : '') + ') -> ' + targetSlug + ' (untrusted' + (target.source ? ' ' + target.source : '') + ')',
            expected: 'trusted target or mode: optional for untrusted privileged/mutating targets',
            fix: 'install a trusted version of "' + targetSlug + '", change "' + targetSlug + '" to mode: optional, or remove it from composes:',
            message: 'trusted skill "' + slug + '" requires untrusted privileged skill "' + targetSlug + '"',
          }));
        }
      }

      if (checkDuplication && targetSlug !== slug) {
        const dup = checkBodyDuplication(node.body, target.body, limits);
        if (dup.duplicated) {
          findings.push(makeFinding({
            code: 'composes/duplication',
            severity: 'error',
            path: node.path,
            line: node.composesLine,
            skill: slug,
            child: targetSlug,
            actual: Math.round(dup.overlapRatio * 100) + '% 5-gram overlap, ' + dup.sharedNormativeLines + ' shared normative lines',
            expected: '<' + Math.round(limits.duplicationOverlapThreshold * 100) + '% overlap and <' + limits.duplicationNormativeLines + ' duplicated normative lines',
            fix: 'remove duplicated rules from "' + slug + '" and reference "' + targetSlug + '" sections via composes:',
            message: 'parent "' + slug + '" duplicates rules from composed child "' + targetSlug + '" (' + Math.round(dup.overlapRatio * 100) + '% 5-gram overlap, ' + dup.sharedNormativeLines + ' shared normative lines)',
          }));
        }
      }
    }

    adj.set(slug, edges);

    if (report && checkProseDrift && node.composedSkillsSection) {
      const proseText = node.composedSkillsSection.text;
      for (const entry of node.composes) {
        if (entry.mode !== 'required') continue;
        const bare = entry.skill.startsWith('gsk:') ? entry.skill.slice(4) : entry.skill;
        const escaped = escapeRegex(bare);
        const present = new RegExp('(?<![a-z0-9-])' + escaped + '(?![a-z0-9-])', 'i').test(proseText);
        if (!present) {
          findings.push(makeFinding({
            code: 'composes/prose-drift',
            severity: 'error',
            path: node.path,
            line: node.composedSkillsSection.headingLine,
            skill: slug,
            child: bare,
            actual: 'missing "' + bare + '" in ## Composed Skills',
            expected: 'every required composes: target named in ## Composed Skills',
            fix: 'add "' + bare + '" to the ## Composed Skills section of ' + node.path,
            message: '## Composed Skills section omits required dependency "' + bare + '" declared in frontmatter',
          }));
        }
      }
    }
  }

  // 2. Exact 3-color DFS cycle detection (WHITE=0, GRAY=1, BLACK=2).
  // Bound start roots to targetSlugs when scoped so 10k-skill synthetic chains stay O(reachable).
  const dfsOrder = targetSlugs
    ? sortedSlugs.filter((s) => targetSlugs.has(s))
    : sortedSlugs;
  const color = new Map();
  const stack = [];
  const stackIndex = new Map();
  const reportedCycles = new Set();
  const cyclesBySkill = new Map();

  const recordCycle = (u, v, cyclePath) => {
    const key = u + '->' + v + ':' + cyclePath.join('->');
    if (reportedCycles.has(key)) return;
    reportedCycles.add(key);
    for (const member of cyclePath) {
      if (!cyclesBySkill.has(member)) cyclesBySkill.set(member, []);
      cyclesBySkill.get(member).push(cyclePath);
    }
    const reportNode = shouldReport(u)
      ? skillsBySlug.get(u)
      : (targetSlugs ? skillsBySlug.get(cyclePath.find((m) => targetSlugs.has(m)) ?? stack.find((m) => targetSlugs.has(m)) ?? '') : null);
    if (!reportNode) return;
    findings.push(makeFinding({
      code: 'composes/cycle',
      severity: 'error',
      path: reportNode.path,
      line: reportNode.composesLine,
      skill: reportNode.slug,
      child: v,
      actual: cyclePath.join(' -> '),
      expected: 'acyclic dependency graph (DAG)',
      fix: 'remove "' + v + '" from composes: in "' + u + '" to break cycle ' + cyclePath.join(' -> '),
      message: 'dependency cycle detected: ' + cyclePath.join(' -> '),
    }));
  };

  const dfs = (u) => {
    color.set(u, 1);
    stackIndex.set(u, stack.length);
    stack.push(u);
    for (const edge of adj.get(u) ?? []) {
      const v = edge.to;
      if (!v) continue;
      const c = color.get(v) ?? 0;
      if (c === 1) {
        const start = stackIndex.get(v);
        recordCycle(u, v, [...stack.slice(start), v]);
      } else if (c === 0) {
        dfs(v);
      }
    }
    stack.pop();
    stackIndex.delete(u);
    color.set(u, 2);
  };

  for (const s of dfsOrder) {
    if ((color.get(s) ?? 0) === 0) dfs(s);
  }

  // 3. Per-root shortest-path BFS + monotone fixed-point effective requiredness + budgets.
  const graphs = {};
  const graphRoots = targetSlugs ? sortedSlugs.filter((s) => targetSlugs.has(s)) : sortedSlugs;
  for (const rootSlug of graphRoots) {
    const rootNode = skillsBySlug.get(rootSlug);
    const directEdges = adj.get(rootSlug) ?? [];
    const depths = new Map([[rootSlug, 0]]);
    const bfsQueue = [rootSlug];
    const subgraphEdges = [];

    for (let qi = 0; qi < bfsQueue.length; qi++) {
      const u = bfsQueue[qi];
      const uDepth = depths.get(u);
      for (const e of adj.get(u) ?? []) {
        subgraphEdges.push({ from: u, ...e });
        if (e.to && !depths.has(e.to)) {
          depths.set(e.to, uDepth + 1);
          bfsQueue.push(e.to);
        }
      }
    }

    // Monotone fixed-point effective requiredness propagation (order-independent across diamonds).
    const effRequired = new Map([[rootSlug, true]]);
    const mergedSections = new Map();
    for (const e of subgraphEdges) {
      if (!e.to) continue;
      if (!mergedSections.has(e.to)) mergedSections.set(e.to, []);
      for (const sec of e.sections) {
        if (!mergedSections.get(e.to).includes(sec)) mergedSections.get(e.to).push(sec);
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of subgraphEdges) {
        if (!e.to) continue;
        const edgeEffectiveMode = e.downgraded ? 'optional' : e.mode;
        if (effRequired.get(e.from) === true && edgeEffectiveMode === 'required' && effRequired.get(e.to) !== true) {
          effRequired.set(e.to, true);
          changed = true;
        }
      }
    }

    const descendants = [...depths.entries()]
      .filter(([s]) => s !== rootSlug)
      .map(([s, depth]) => {
        const n = skillsBySlug.get(s);
        return {
          slug: s,
          depth,
          effectiveMode: effRequired.get(s) === true ? 'required' : 'optional',
          sections: mergedSections.get(s) ?? [],
          tokens: n.bodyTokens,
          tokensEstimated: n.bodyTokensEstimated,
          deprecated: n.deprecated,
          ownerOnly: n.ownerOnly,
          set: n.set,
          brainMode: n.brainMode,
        };
      })
      .sort((a, b) => a.depth - b.depth || (a.effectiveMode === 'required' ? 0 : 1) - (b.effectiveMode === 'required' ? 0 : 1) || a.slug.localeCompare(b.slug));

    const maxReachedDepth = descendants.reduce((m, d) => Math.max(m, d.depth), 0);
    const requiredDescendants = descendants.filter((d) => d.effectiveMode === 'required');
    const requiredTokens = rootNode.bodyTokens + requiredDescendants.reduce((sum, d) => sum + d.tokens, 0);
    const totalTokens = rootNode.bodyTokens + descendants.reduce((sum, d) => sum + d.tokens, 0);

    graphs[rootSlug] = {
      slug: rootSlug,
      path: rootNode.path,
      ownTokens: rootNode.bodyTokens,
      directCount: directEdges.length,
      descendants,
      edges: subgraphEdges,
      maxDepth: maxReachedDepth,
      requiredClosureTokens: requiredTokens,
      totalClosureTokens: totalTokens,
      tokenBudget: limits.tokenBudget,
      cycles: cyclesBySkill.get(rootSlug) ?? [],
    };

    if (!shouldReport(rootSlug) || directEdges.length === 0) continue;

    if (maxReachedDepth > limits.maxDepth) {
      const maxReqDepth = requiredDescendants.reduce((m, d) => Math.max(m, d.depth), 0);
      const depthMode = maxReqDepth > limits.maxDepth ? 'required' : 'optional';
      const deepest = (depthMode === 'required' ? requiredDescendants : descendants).find(
        (d) => d.depth === (depthMode === 'required' ? maxReqDepth : maxReachedDepth),
      );
      findings.push(makeFinding({
        code: 'composes/depth',
        severity: 'error',
        path: rootNode.path,
        line: rootNode.composesLine,
        skill: rootSlug,
        child: deepest?.slug,
        mode: depthMode,
        actual: 'depth ' + maxReachedDepth + (deepest ? ' (' + deepest.slug + ')' : ''),
        expected: 'depth <= ' + limits.maxDepth,
        fix: 'flatten the composes: chain from "' + rootSlug + '" so transitive depth is <= ' + limits.maxDepth,
        message: 'transitive composes: depth for "' + rootSlug + '" is ' + maxReachedDepth + ' (maximum ' + limits.maxDepth + ')',
      }));
    }

    if (descendants.length > limits.maxChildren) {
      const childrenMode = requiredDescendants.length > limits.maxChildren ? 'required' : 'optional';
      findings.push(makeFinding({
        code: 'composes/children',
        severity: 'error',
        path: rootNode.path,
        line: rootNode.composesLine,
        skill: rootSlug,
        mode: childrenMode,
        actual: descendants.length + ' transitive dependencies (' + requiredDescendants.length + ' required)',
        expected: '<= ' + limits.maxChildren + ' transitive dependencies',
        fix: 'reduce transitive composed dependencies of "' + rootSlug + '" to <= ' + limits.maxChildren,
        message: '"' + rootSlug + '" expands to ' + descendants.length + ' unique transitive dependencies (maximum ' + limits.maxChildren + ')',
      }));
    }

    if (requiredTokens > limits.tokenBudget) {
      findings.push(makeFinding({
        code: 'composes/tokens',
        severity: 'error',
        path: rootNode.path,
        line: rootNode.composesLine,
        skill: rootSlug,
        actual: requiredTokens + ' estimated required closure tokens',
        expected: '<= ' + limits.tokenBudget + ' tokens',
        fix: 'trim skill bodies or change non-essential dependencies to mode: optional so required closure stays <= ' + limits.tokenBudget + ' tokens',
        message: 'required closure for "' + rootSlug + '" estimates ' + requiredTokens + ' body tokens (budget ' + limits.tokenBudget + ')',
      }));
    }
  }

  findings.sort((a, b) =>
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    a.line - b.line ||
    (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
    ((a.child ?? '') < (b.child ?? '') ? -1 : (a.child ?? '') > (b.child ?? '') ? 1 : 0),
  );

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity !== 'error');
  return {
    ok: errors.length === 0,
    findings,
    errors,
    warnings,
    skills: skillsBySlug,
    graphs,
    limits,
  };
}

export const MAX_COMPOSE_FILE_BYTES = 1024 * 1024;
export const MAX_COMPOSE_SCAN_BYTES = 32 * 1024 * 1024;
export const MAX_COMPOSE_SCAN_DEPTH = 6;
const SAFE_DECLARED_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OPEN_FLAGS_SAFE = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function readSkillFileBounded(mdPath, budget, skipped = null) {
  const recordSkip = (reason) => {
    if (Array.isArray(skipped)) skipped.push({ path: mdPath, reason });
  };
  let lst;
  try {
    lst = fs.lstatSync(mdPath, { throwIfNoEntry: false });
  } catch (err) {
    recordSkip('unreadable SKILL.md (' + (err?.code || 'error') + ')');
    return null;
  }
  if (!lst) return null;
  if (lst.isSymbolicLink() || !lst.isFile()) {
    recordSkip(lst.isSymbolicLink() ? 'symlinked SKILL.md refused' : 'non-regular SKILL.md refused');
    return null;
  }
  if (budget.remaining <= 0) {
    recordSkip('aggregate scan byte cap exceeded');
    return null;
  }
  let fd;
  try {
    fd = fs.openSync(mdPath, OPEN_FLAGS_SAFE);
  } catch (err) {
    recordSkip('unreadable SKILL.md (' + (err?.code || 'error') + ')');
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      recordSkip('non-regular SKILL.md refused');
      return null;
    }
    const cap = Math.min(MAX_COMPOSE_FILE_BYTES, budget.remaining);
    if (st.size > cap) {
      recordSkip(st.size > MAX_COMPOSE_FILE_BYTES ? 'exceeds ' + MAX_COMPOSE_FILE_BYTES + '-byte file cap' : 'exceeds remaining aggregate scan byte cap');
      return null;
    }
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, cap + 1)));
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      budget.remaining = Math.max(0, budget.remaining - n);
      total += n;
      if (total > cap) {
        recordSkip('exceeded byte cap while reading');
        return null;
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch (err) {
    recordSkip('read error (' + (err?.code || 'error') + ')');
    return null;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function declaredSlugOrFolder(text, fallbackSlug, preferFrontmatterName) {
  if (!preferFrontmatterName) return fallbackSlug;
  try {
    const fm = extractFrontmatter(text);
    const fields = fm.data && typeof fm.data === 'object' ? fm.data : (fm.raw ? yamlFields(fm.raw) : null);
    const rawName = typeof fields?.name === 'string' ? fields.name.trim() : '';
    if (rawName && SAFE_DECLARED_SLUG_RE.test(rawName)) return rawName;
  } catch {}
  return fallbackSlug;
}

/** Safely read skill directories from disk (O_NOFOLLOW/O_NONBLOCK regular-file reads with per-file and aggregate caps). */
export function loadSkillsFromDirs(
  dirs,
  {
    rootDir = null,
    sourceLabel = null,
    trusted = true,
    recursive = false,
    preferFrontmatterName = false,
    maxBytes = MAX_COMPOSE_SCAN_BYTES,
    maxDepth = MAX_COMPOSE_SCAN_DEPTH,
    skipped = null,
  } = {},
) {
  const list = Array.isArray(dirs) ? dirs : [dirs];
  const records = [];
  const seenSlugs = new Set();
  const budget = { remaining: Math.max(0, Number(maxBytes) || MAX_COMPOSE_SCAN_BYTES) };
  const depthLimit = recursive ? Math.max(1, Number(maxDepth) || MAX_COMPOSE_SCAN_DEPTH) : 1;

  const visitDir = (dir, depth, originDir) => {
    let st;
    try { st = fs.lstatSync(dir); } catch { return; }
    if (!st.isDirectory() || st.isSymbolicLink()) return;

    const directMd = path.join(dir, 'SKILL.md');
    const directText = readSkillFileBounded(directMd, budget, skipped);
    if (directText !== null) {
      const slug = declaredSlugOrFolder(directText, path.basename(dir), preferFrontmatterName);
      if (!seenSlugs.has(slug)) {
        seenSlugs.add(slug);
        const rel = rootDir ? path.relative(rootDir, directMd).split(path.sep).join('/') : directMd;
        records.push({ slug, path: rel, text: directText, trusted, source: sourceLabel ?? originDir });
      }
      if (!recursive) return;
    }

    if (depth >= depthLimit) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const ent of entries) {
      if (budget.remaining <= 0 && !Array.isArray(skipped)) break;
      if (ent.name === 'conventions' || ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      const childDir = path.join(dir, ent.name);
      visitDir(childDir, depth + 1, originDir);
    }
  };

  for (const dir of list) {
    if (!dir) continue;
    visitDir(dir, 0, dir);
  }
  return records;
}

/** Load skills from one or more directories and run validateComposeGraph. */
export function validateComposeDirs(dirs, options = {}) {
  const records = loadSkillsFromDirs(dirs, { rootDir: options.rootDir ?? null, trusted: options.trusted !== false });
  return validateComposeGraph(records, options);
}
