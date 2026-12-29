// Read-only static linter for user-owned and locally edited skills
// (gskills mine lint [name-or-path] [--json]). Checks duplicate paragraphs,
// always-loaded token budget against PIN_BLOCK_TOKEN_CAP, quiet-when-in-doubt
// broken local links / path & symlink escapes, and load-check safety rules
// by reusing lib/load-check.mjs directly. Never modifies user files and never
// follows symlinks or opens FIFOs/special files.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateTokens, loadLine, PIN_BLOCK_TOKEN_CAP } from '../../hooks/render.mjs';
import { lintSkillBoundaries } from '../boundary-lint.mjs';
import { loadSkillsFromDirs, parseSkillComposeMeta, validateComposeGraph } from '../compose-check.mjs';
import { checkSkill, printable, readFrontmatter, RULES as LOAD_CHECK_RULES } from '../load-check.mjs';
import { pluginSkills, skillId } from './claude.mjs';
import { GskillsError, scrubErrorText } from './errors.mjs';
import { pinLine, PINS_MAX } from './levels.mjs';
import { expandHome } from './mine-track.mjs';
import { assertNoSymlinkSegments, JUNK, parseFrontmatter } from './util.mjs';

export { estimateTokens, PIN_BLOCK_TOKEN_CAP };

export const TOKEN_WARN_RATIO = 0.8;
export const TOKEN_WARN_THRESHOLD = Math.floor(PIN_BLOCK_TOKEN_CAP * TOKEN_WARN_RATIO);

const READ_MAX = 2 << 20;
const TOTAL_READ_MAX = 16 << 20;
const MAX_WALK_ENTRIES = 10_000;
const MAX_WALK_DEPTH = 32;
const READABLE = /\.(?:md|markdown|mdx|txt|mjs|cjs|js|ts|sh|bash|py|json|ya?ml|toml)$/i;
const LOCAL_SUBDIRS = ['scripts', 'references', 'assets', 'templates', 'sections'];
const LOCAL_EXT = '(?:mjs|cjs|js|ts|mts|cts|sh|bash|py|rb|json|jsonl|ya?ml|md|txt|tsv|csv|toml|sql|html|css|svg|png|jpe?g|webp)';
const DOT_SLASH_RE = new RegExp('(?<![\\w@~$/:.-])((?:\\.\\.?/)+[\\w./-]+\\.' + LOCAL_EXT + ')(?![\\w/-])', 'g');
const SUBDIR_PATH_RE = new RegExp('(?<![\\w@~$/:.-])((?:' + LOCAL_SUBDIRS.join('|') + ')/[\\w./-]+\\.' + LOCAL_EXT + ')(?![\\w/-])', 'g');
const CLAUDE_SKILL_DIR_RE = /\$\{CLAUDE_SKILL_DIR\}\/([^\s"'`)<>[\]},;]+)/g;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const PLACEHOLDER_RE = /[<>{}$*?]|^\.\.\.|\/\.\.\.(?:\/|$)|%s/;
const CM_ESCAPABLE_RE = /\\([!"#$%&'()*+,\-.:;<=>?@[\\\]^_`{|}~])/g;
const OPEN_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const LINT_HELP = 'Usage: gskills mine lint [<skill | folder>] [--json]\n\n' +
  'Read-only static check over your own and locally edited skills (or one named skill or folder):\n' +
  '  - Duplicate paragraphs inside SKILL.md (warning)\n' +
  '  - Single-line YAML description, when_to_use boundaries, and broad catch-all phrasing (warning)\n' +
  '  - Always-loaded token estimate vs the ' + PIN_BLOCK_TOKEN_CAP + '-token pin cap (warning at ' + TOKEN_WARN_THRESHOLD + '+ tokens)\n' +
  '  - Broken local relative links, missing local asset/script paths, and path/symlink escapes (error)\n' +
  '  - Hidden command fences, inline commands, symlinks, and refused frontmatter keys via load-check (error)\n\n' +
  'Exit codes: 0 clean or warnings only, 1 lint errors, 2 usage error.\n' +
  'Never modifies files and never follows symbolic links or opens FIFOs.';

function writeScrubbedLintTrace(traceDir, err, context = {}) {
  if (!traceDir) return null;
  try {
    const absDir = path.resolve(traceDir);
    const parent = path.dirname(absDir);
    const st = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) return null;
    assertNoSymlinkSegments(parent, absDir);
    if (!st) fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
    const after = fs.lstatSync(absDir, { throwIfNoEntry: false });
    if (!after || after.isSymbolicLink() || !after.isDirectory()) return null;
    try { fs.chmodSync(absDir, 0o700); } catch {}
    const tracePath = path.join(absDir, 'mine-lint-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.txt');
    const safeStack = scrubErrorText(String(err?.stack ?? err ?? 'unexpected error'));
    const safeCtx = JSON.stringify({
      command: 'mine lint',
      skill: typeof context.skill === 'string' ? scrubErrorText(context.skill) : null,
      check: typeof context.check === 'string' ? context.check : null,
    }, null, 2);
    fs.writeFileSync(tracePath, [safeStack, '', 'context: ' + safeCtx].join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    try { fs.chmodSync(tracePath, 0o600); } catch {}
    return tracePath;
  } catch {
    return null;
  }
}

// Masks CommonMark inline backtick code spans on a single line with spaces of
// equal length so Markdown link and HTML comment scanners ignore inline code.
function maskInlineCode(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i++];
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
    const delim = '`'.repeat(ticks);
    let close = -1;
    let j = i + ticks;
    while (j < line.length) {
      if (line[j] === '`') {
        let k = 0;
        while (j + k < line.length && line[j + k] === '`') k++;
        if (k === ticks) { close = j; break; }
        j += k;
      } else {
        j++;
      }
    }
    if (close >= 0) {
      const end = close + ticks;
      out += ' '.repeat(end - i);
      i = end;
    } else {
      out += delim;
      i += ticks;
    }
  }
  return out;
}

// Single-pass O(N) inline Markdown link scanner for [label](dest) / ![alt](dest)
// on one masked line. Supports <angle-bracket> destinations, balanced nested
// parentheses (guide(1).md, foo_(v2).md), backslash escapes, and quoted titles,
// while guaranteeing linear worst-case time via an explicit open-bracket stack
// and per-line scan budget.
function extractMarkdownLinks(masked) {
  const links = [];
  const n = masked.length;
  if (!n || (!masked.includes('[') || !masked.includes(']('))) return links;

  // Remaining closing-paren count from each position so unclosed destinations
  // abort immediately instead of rescanning to end-of-line.
  const remClose = new Int32Array(n + 1);
  for (let idx = n - 1; idx >= 0; idx--) {
    remClose[idx] = remClose[idx + 1] + (masked[idx] === ')' ? 1 : 0);
  }

  const stack = [];
  let work = 0;
  const maxWork = n * 4 + 256;
  let i = 0;

  while (i < n && work < maxWork) {
    work++;
    const ch = masked[i];
    if (ch === '\\' && i + 1 < n) { i += 2; continue; }
    if (ch === '!' && masked[i + 1] === '[') {
      stack.push(i);
      i += 2;
      continue;
    }
    if (ch === '[') {
      stack.push(i);
      i++;
      continue;
    }
    if (ch !== ']') { i++; continue; }

    if (!stack.length) { i++; continue; }
    const start = stack.pop();
    if (masked[i + 1] !== '(') { i++; continue; }

    let k = i + 2;
    while (k < n && (masked[k] === ' ' || masked[k] === '\t')) { k++; work++; }
    if (k >= n || remClose[k] === 0) { i++; continue; }

    let rawTarget = '';
    let valid = true;
    if (masked[k] === '<') {
      const destStart = k + 1;
      let p = destStart;
      while (p < n && masked[p] !== '>' && masked[p] !== '\n' && work < maxWork) {
        work++;
        if (masked[p] === '\\' && p + 1 < n) { p += 2; continue; }
        p++;
      }
      if (p >= n || masked[p] !== '>') valid = false;
      else {
        rawTarget = masked.slice(destStart, p);
        k = p + 1;
      }
    } else {
      const destStart = k;
      let parenDepth = 0;
      while (k < n && work < maxWork) {
        work++;
        const c = masked[k];
        if (c === '\\' && k + 1 < n) { k += 2; continue; }
        if (c === ' ' || c === '\t' || c === '\n') break;
        if (c === '(') {
          parenDepth++;
          if (parenDepth + 1 > remClose[k + 1]) { valid = false; break; }
          k++;
          continue;
        }
        if (c === ')') {
          if (parenDepth === 0) break;
          parenDepth--;
          k++;
          continue;
        }
        k++;
      }
      if (parenDepth !== 0) valid = false;
      else rawTarget = masked.slice(destStart, k);
    }

    if (valid) {
      while (k < n && (masked[k] === ' ' || masked[k] === '\t')) { k++; work++; }
      if (k < n && (masked[k] === '"' || masked[k] === "'")) {
        const quote = masked[k++];
        while (k < n && masked[k] !== quote && work < maxWork) {
          work++;
          if (masked[k] === '\\' && k + 1 < n) { k += 2; continue; }
          k++;
        }
        if (k >= n || masked[k] !== quote) valid = false;
        else {
          k++;
          while (k < n && (masked[k] === ' ' || masked[k] === '\t')) { k++; work++; }
        }
      }
    }

    if (valid && masked[k] === ')') {
      const end = k + 1;
      if (rawTarget) links.push({ target: rawTarget, start, end });
      i = end;
      continue;
    }
    i++;
  }
  return links;
}

function maskSpans(text, spans) {
  if (!spans.length) return text;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const { start, end } of sorted) {
    const s = Math.max(cursor, start);
    const e = Math.min(text.length, end);
    if (s > cursor) out += text.slice(cursor, s);
    if (e > s) out += ' '.repeat(e - s);
    cursor = Math.max(cursor, e);
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

// Removes HTML comments on one line while ignoring <!-- inside inline backtick
// code spans so literal examples like `<!--` never swallow subsequent prose.
function stripHtmlCommentsLine(line, inComment) {
  let out = '';
  let pos = 0;
  let activeComment = inComment;
  const masked = maskInlineCode(line);

  while (pos < line.length) {
    if (activeComment) {
      const closeIdx = line.indexOf('-->', pos);
      if (closeIdx < 0) return { text: out, inComment: true };
      pos = closeIdx + 3;
      activeComment = false;
      continue;
    }
    const openIdx = masked.indexOf('<!--', pos);
    if (openIdx < 0) {
      out += line.slice(pos);
      break;
    }
    out += line.slice(pos, openIdx);
    const closeIdx = line.indexOf('-->', openIdx + 4);
    if (closeIdx < 0) return { text: out, inComment: true };
    pos = closeIdx + 3;
  }
  return { text: out, inComment: activeComment };
}

// Strips YAML frontmatter, CommonMark fenced code blocks (at any indentation,
// including inside list items), CommonMark 4-space/tab indented code blocks,
// and HTML comments while preserving 1-based line numbers for active prose.
export function stripFrontmatterAndFences(raw) {
  const clean = raw.startsWith('\ufeff') ? raw.slice(1) : raw;
  const lines = clean.split(/\r?\n/);
  let i = 0;
  let frontmatterEndLine = 0;
  if (lines[0] === '---') {
    let end = -1;
    for (let j = 1; j < lines.length; j++) {
      if (lines[j] === '---') { end = j; break; }
    }
    if (end !== -1) {
      i = end + 1;
      frontmatterEndLine = end + 1;
    }
  }
  const stripQuotePrefix = (l) => {
    let rest = l;
    let quotes = 0;
    for (;;) {
      const m = /^[ \t]*>[ \t]?/.exec(rest);
      if (!m) break;
      quotes++;
      rest = rest.slice(m[0].length);
    }
    return { quotes, rest };
  };

  const active = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceQuotes = 0;
  let inComment = false;
  let inIndentedCode = false;
  let prevWasBlank = true;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const { quotes, rest } = stripQuotePrefix(line);
      if (fenceQuotes > 0 && quotes < fenceQuotes) {
        inFence = false;
        fenceQuotes = 0;
        // Fall through to process this non-quoted line normally.
      } else {
        const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(rest);
        if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
          inFence = false;
          fenceQuotes = 0;
          prevWasBlank = false;
        }
        continue;
      }
    }

    const trimmed = line.trim();
    if (!trimmed) {
      prevWasBlank = true;
      if (!inComment) active.push({ line: i + 1, text: '' });
      continue;
    }

    if (!inComment) {
      const { quotes, rest } = stripQuotePrefix(line);
      const open = /^[ \t]*(`{3,})[^`]*$/.exec(rest) || /^[ \t]*(~{3,})/.exec(rest);
      if (open) {
        inFence = true;
        inIndentedCode = false;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        fenceQuotes = quotes;
        prevWasBlank = false;
        continue;
      }

      const isIndented4 = /^(?: {4}|\t)/.test(line);
      if (inIndentedCode) {
        if (isIndented4) {
          prevWasBlank = false;
          continue;
        }
        inIndentedCode = false;
      } else if (prevWasBlank && isIndented4 && !/^(?:[-*+]|\d+[.)])\s|^>|^#{1,6}(?:\s|$)/.test(trimmed)) {
        inIndentedCode = true;
        prevWasBlank = false;
        continue;
      }
    }

    prevWasBlank = false;
    const stripped = stripHtmlCommentsLine(line, inComment);
    inComment = stripped.inComment;
    if (stripped.text || !inComment) active.push({ line: i + 1, text: stripped.text });
  }
  return { frontmatterEndLine, lines: active };
}

// Check (a): normalized (trimmed, collapsed whitespace, case-folded)
// non-trivial paragraphs repeated within SKILL.md, ignoring code blocks
// and short structural headings/dividers/tables.
export function findDuplicateParagraphs(raw) {
  const { lines } = stripFrontmatterAndFences(raw);
  const paras = [];
  let cur = [];
  let startLine = 0;
  let prevLine = -1;
  const flush = () => {
    if (!cur.length) return;
    const compact = cur.join(' ').trim().replace(/\s+/g, ' ');
    const norm = compact.toLowerCase();
    const words = norm.split(' ').filter((w) => /[a-z0-9]/i.test(w));
    if (norm.length >= 40 && words.length >= 6) {
      paras.push({ line: startLine, norm, excerpt: printable(compact.slice(0, 120)) });
    }
    cur = [];
  };
  for (const { line, text } of lines) {
    const t = text.trim();
    if (
      !t ||
      /^#{1,6}(?:\s|$)/.test(t) ||
      /^(?:[-*_]\s*){3,}$/.test(t) ||
      /^\|?[-:\s|]+\|$/.test(t)
    ) {
      flush();
      prevLine = line;
      continue;
    }
    if (cur.length && line !== prevLine + 1) flush();
    if (!cur.length) startLine = line;
    cur.push(t);
    prevLine = line;
  }
  flush();

  const seen = new Map();
  const out = [];
  for (const p of paras) {
    const first = seen.get(p.norm);
    if (first !== undefined) {
      out.push({ line: p.line, first_line: first, excerpt: p.excerpt });
    } else {
      seen.set(p.norm, p.line);
    }
  }
  return out;
}

function cleanRefTarget(rawTarget, { stripQuery = true, unescapeMarkdown = false } = {}) {
  let t = String(rawTarget ?? '').trim();
  if (!t) return null;
  if (unescapeMarkdown) t = t.replace(CM_ESCAPABLE_RE, '$1');
  if (URL_SCHEME_RE.test(t) || t.startsWith('#') || t.startsWith('//') || t.startsWith('/') || t.startsWith('~')) return null;
  if (stripQuery) t = t.split('#')[0].split('?')[0];
  if (!t) return null;
  try { t = decodeURI(t); } catch {}
  if (PLACEHOLDER_RE.test(t)) return null;
  if (t.includes('\0')) return null;
  return t.replaceAll('\\', '/');
}

// Extracts quiet-when-in-doubt local relative references from Markdown text
// (ignoring frontmatter, code blocks, HTML comments, URLs, #anchors, and
// template placeholders like <foo>, {bar}, $VAR, *). Parsed Markdown link
// destinations are masked before bare-path matching so nested-doc links are
// never double-interpreted relative to the skill root.
export function extractLocalSkillRefs(raw, { fromFile = 'SKILL.md', includeBareSubdirs = true, allowedBareSubdirs = null } = {}) {
  const { lines } = stripFrontmatterAndFences(raw);
  const fromDir = path.posix.dirname(fromFile);
  const baseDir = fromDir === '.' ? '' : fromDir;
  const refs = [];
  const seen = new Set();

  const add = (line, rawRef, cleaned, kind, anchorRoot) => {
    if (!cleaned) return;
    const joinedRaw = anchorRoot ? cleaned : (baseDir ? baseDir + '/' + cleaned : cleaned);
    const rawSegments = joinedRaw.split('/').filter((s) => s && s !== '.');
    const resolved = path.posix.normalize(joinedRaw).replace(/\/+$/, '');
    if (!resolved || resolved === '.') return;
    const escapes = resolved === '..' || resolved.startsWith('../');
    const dedupeKey = line + '\0' + (kind === 'markdown-link' ? resolved : rawSegments.join('/'));
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    refs.push({ line, raw: rawRef, target: cleaned, kind, resolved, rawSegments, escapes });
  };

  for (const { line, text } of lines) {
    if (!text) continue;
    const masked = maskInlineCode(text);
    const linkSpans = [];
    for (const link of extractMarkdownLinks(masked)) {
      linkSpans.push({ start: link.start, end: link.end });
      const cleaned = cleanRefTarget(link.target, { stripQuery: true, unescapeMarkdown: true });
      add(line, link.target, cleaned, 'markdown-link', false);
    }
    const refDef = /^\s{0,3}\[[^\]]+\]:\s*(?:<([^>\n]+)>|(\S+?))(?:\s|$)/.exec(masked);
    if (refDef) {
      const refRaw = refDef[1] ?? refDef[2];
      linkSpans.push({ start: 0, end: refDef[0].length });
      const cleaned = cleanRefTarget(refRaw, { stripQuery: true, unescapeMarkdown: true });
      add(line, refRaw, cleaned, 'markdown-link', false);
    }
    const bareText = maskSpans(text, linkSpans);
    for (const m of bareText.matchAll(CLAUDE_SKILL_DIR_RE)) {
      const rawTail = m[1].replace(/[.,;:]+$/, '');
      const cleaned = cleanRefTarget(rawTail, { stripQuery: false });
      add(line, '${CLAUDE_SKILL_DIR}/' + rawTail, cleaned, 'claude-skill-dir', true);
    }
    for (const m of bareText.matchAll(DOT_SLASH_RE)) {
      const cleaned = cleanRefTarget(m[1], { stripQuery: false });
      add(line, m[1], cleaned, 'local-path', false);
    }
    if (includeBareSubdirs) {
      for (const m of bareText.matchAll(SUBDIR_PATH_RE)) {
        const sub = m[1].split('/')[0];
        if (allowedBareSubdirs && !allowedBareSubdirs.has(sub)) continue;
        const cleaned = cleanRefTarget(m[1], { stripQuery: false });
        add(line, m[1], cleaned, 'local-path', true);
      }
    }
  }
  return refs;
}

// Verifies extracted local references against skillDir without ever following
// symlinks. Quiet on cross-skill ../ links when flagEscapes is false (used by
// tools/check/rules/skill-local-refs.mjs), strict on escapes when true (used
// by gskills mine lint).
export function checkSkillLocalRefs(
  skillDir,
  raw,
  { fromFile = 'SKILL.md', includeBareSubdirs = true, existingSubdirsOnly = false, flagEscapes = true } = {},
) {
  let allowedBareSubdirs = null;
  if (includeBareSubdirs && existingSubdirsOnly) {
    allowedBareSubdirs = new Set();
    for (const sub of LOCAL_SUBDIRS) {
      const st = fs.lstatSync(path.join(skillDir, sub), { throwIfNoEntry: false });
      if (st && (st.isDirectory() || st.isSymbolicLink())) allowedBareSubdirs.add(sub);
    }
  }
  const refs = extractLocalSkillRefs(raw, { fromFile, includeBareSubdirs, allowedBareSubdirs });
  const issues = [];
  for (const ref of refs) {
    if (ref.escapes) {
      if (flagEscapes) {
        issues.push({
          kind: 'path-escape',
          line: ref.line,
          target: printable(ref.raw),
          message: 'Local reference traverses outside the skill folder: ' + printable(ref.raw),
        });
      }
      continue;
    }
    // For bare filesystem paths (./... or ${CLAUDE_SKILL_DIR}/...), validate
    // every written path segment component-by-component without collapsing
    // missing-dir/.. first; Markdown link destinations keep URL normalization.
    const segs = ref.kind === 'markdown-link'
      ? ref.resolved.split('/').filter(Boolean)
      : (ref.rawSegments ?? ref.resolved.split('/').filter(Boolean));
    let cur = skillDir;
    let depth = 0;
    let bad = false;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg === '..') {
        if (depth === 0) {
          if (flagEscapes) {
            issues.push({
              kind: 'path-escape',
              line: ref.line,
              target: printable(ref.raw),
              message: 'Local reference traverses outside the skill folder: ' + printable(ref.raw),
            });
          }
          bad = true;
          break;
        }
        cur = path.dirname(cur);
        depth--;
        continue;
      }
      cur = path.join(cur, seg);
      depth++;
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st) {
        issues.push({
          kind: 'broken-local-link',
          line: ref.line,
          target: printable(ref.raw),
          message: 'Referenced local file does not exist inside this skill folder: ' + printable(ref.raw),
        });
        bad = true;
        break;
      }
      if (st.isSymbolicLink()) {
        issues.push({
          kind: 'symlink-escape',
          line: ref.line,
          target: printable(ref.raw),
          message: 'Local reference crosses or targets a symbolic link: ' + printable(ref.raw),
        });
        bad = true;
        break;
      }
      const isLast = i === segs.length - 1;
      if (!isLast && !st.isDirectory()) {
        issues.push({
          kind: 'broken-local-link',
          line: ref.line,
          target: printable(ref.raw),
          message: 'Referenced local file does not exist inside this skill folder: ' + printable(ref.raw),
        });
        bad = true;
        break;
      }
      if (isLast && !st.isFile() && !st.isDirectory()) {
        issues.push({
          kind: 'unsafe-file-type',
          line: ref.line,
          target: printable(ref.raw),
          message: 'Referenced local path is not a regular file or folder: ' + printable(ref.raw),
        });
        bad = true;
        break;
      }
    }
    if (bad) continue;
  }
  return issues;
}

function formatPinEntryLine(entry) {
  return '- id: ' + JSON.stringify(String(entry.id)) +
    (entry.line ? ' when: ' + JSON.stringify(String(entry.line)) : '') +
    (entry.path ? ' path: ' + JSON.stringify(String(entry.path)) : '');
}

function renderUncappedPinnedBlock(pins, harness, level, ruleText) {
  const head = 'Always-available skills, chosen by this agent\'s operator, whether or not a skill list shows them. ' + loadLine(harness);
  const rule = 'gskills level ' + level + ': ' + ruleText;
  return ['<pinned_skills>', head, rule, ...pins.map(formatPinEntryLine), '</pinned_skills>'].join('\n');
}

const scalarString = (v) => (typeof v === 'string' ? v : (typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''));

// Check (b): always-loaded metadata tokens (frontmatter name + description)
// and, when actively pinned in the recorded per-harness pin plan, uncapped
// pinned-block size against PIN_BLOCK_TOKEN_CAP (600). Uses only validated
// scalar frontmatter fields so malformed YAML mappings never throw. When
// state.pins exists, uses the recorded per-harness pin plan directly (honoring
// level 0, left_out, follow_overrides, and PINS_MAX) and reports hypothetical
// estimates separately for unpinned always-on skills.
export function estimateAlwaysLoadedTokens(skillName, fmData = {}, { state = null, levels = null, skillDir = null } = {}) {
  const safeFm = {
    name: scalarString(fmData?.name).trim(),
    description: scalarString(fmData?.description).trim(),
    'pin-line': scalarString(fmData?.['pin-line']).trim(),
    proactive: scalarString(fmData?.proactive).trim(),
    level: scalarString(fmData?.level).trim(),
  };
  const nameStr = safeFm.name || skillName;
  const descStr = safeFm.description;
  const metaText = [nameStr, descStr].filter(Boolean).join('\n');
  const metadata = estimateTokens(metaText);

  const hasRecordedPins = Boolean(state && state.pins && typeof state.pins === 'object');
  const statePins = hasRecordedPins ? state.pins : {};
  const harnessesWithPin = Object.entries(statePins)
    .filter(([, list]) => Array.isArray(list) && list.some((p) => p?.name === skillName))
    .map(([h]) => h);

  const activeLevel = state && Number.isInteger(state.level)
    ? state.level
    : (levels?.default ?? 2);
  const levelDef = levels?.levels?.[String(activeLevel)] ?? null;
  const proactiveClass = levels?.classes?.[safeFm.proactive] ? safeFm.proactive : (safeFm.proactive || 'on-request');
  const minLevel = /^\d+$/.test(safeFm.level)
    ? Number(safeFm.level)
    : (levels?.classes?.[proactiveClass]?.min_level ?? (proactiveClass === 'always-on' ? 1 : 99));

  const shippedRec = state?.skills?.[skillName] ?? null;
  const levelPinsClass = levelDef
    ? Array.isArray(levelDef.pin_classes) && levelDef.pin_classes.includes(proactiveClass)
    : (activeLevel > 0 && proactiveClass === 'always-on');

  let activeHarnesses = harnessesWithPin;
  if (!hasRecordedPins && shippedRec && activeLevel > 0 && levelPinsClass && minLevel <= activeLevel) {
    const leftOut = Array.isArray(shippedRec.left_out) ? shippedRec.left_out : [];
    const candidates = Object.keys(state?.harnesses ?? {}).filter((h) => {
      if (h === 'openclaw') return false;
      if (leftOut.includes(h)) return false;
      if (h === 'codex' && state.follow_overrides?.[skillName]) return false;
      return true;
    });
    activeHarnesses = candidates;
  }

  const pinned = activeLevel > 0 && activeHarnesses.length > 0;

  let pinnedBlock = null;
  let pinnedCount = 0;
  let pinnedHarness = null;
  let pinnedCut = false;
  let hypotheticalPinnedBlock = null;

  const ruleText = levels?.rule ?? 'Ask the user before an action that cannot be undone (sending, spending, deleting, publishing), unless they asked for it or set up the job that does it.';
  const liveLine = pinLine(safeFm);

  if (pinned) {
    const blockLevel = activeLevel > 0 ? activeLevel : (levels?.default ?? 2);
    for (const h of activeHarnesses) {
      const existing = Array.isArray(statePins[h]) ? statePins[h].slice(0, PINS_MAX).map((p) => ({ ...p })) : [];
      const idx = existing.findIndex((p) => p?.name === skillName);
      const entry = {
        name: skillName,
        id: h === 'claude-code' ? skillId(skillName) : skillName,
        line: liveLine,
        ...(h === 'codex' && skillDir ? { path: path.join(skillDir, 'SKILL.md') } : {}),
      };
      if (idx >= 0) existing[idx] = { ...existing[idx], line: liveLine ?? existing[idx].line };
      else if (existing.length < PINS_MAX) existing.push(entry);

      const block = renderUncappedPinnedBlock(existing, h, blockLevel, ruleText);
      const tokens = estimateTokens(block);
      if (pinnedBlock === null || tokens > pinnedBlock) {
        pinnedBlock = tokens;
        pinnedCount = existing.length;
        pinnedHarness = h;
        pinnedCut = tokens > PIN_BLOCK_TOKEN_CAP;
      }
    }
  } else if (proactiveClass === 'always-on') {
    const simEntry = { name: skillName, id: skillId(skillName), line: liveLine };
    hypotheticalPinnedBlock = estimateTokens(renderUncappedPinnedBlock([simEntry], 'claude-code', levels?.default ?? 2, ruleText));
  }

  const warnings = [];
  const effectiveMax = Math.max(metadata, pinnedBlock ?? 0);
  const status = effectiveMax > PIN_BLOCK_TOKEN_CAP
    ? 'over'
    : effectiveMax >= TOKEN_WARN_THRESHOLD
      ? 'approaching'
      : 'ok';

  if (metadata > PIN_BLOCK_TOKEN_CAP) {
    warnings.push({
      scope: 'metadata',
      status: 'over',
      tokens: metadata,
      message: 'Always-loaded metadata (name + description) is ~' + metadata + ' tokens, exceeding the ' + PIN_BLOCK_TOKEN_CAP + '-token pin cap.',
    });
  } else if (metadata >= TOKEN_WARN_THRESHOLD) {
    warnings.push({
      scope: 'metadata',
      status: 'approaching',
      tokens: metadata,
      message: 'Always-loaded metadata (name + description) is ~' + metadata + ' tokens, approaching the ' + PIN_BLOCK_TOKEN_CAP + '-token pin cap.',
    });
  }

  if (pinned && pinnedBlock !== null) {
    const label = pinnedCount === 1 ? '1 pinned skill' : pinnedCount + ' pinned skills';
    if (pinnedBlock > PIN_BLOCK_TOKEN_CAP) {
      warnings.push({
        scope: 'pinned_block',
        status: 'over',
        tokens: pinnedBlock,
        message: 'Pinned block (' + label + (pinnedHarness ? ' on ' + pinnedHarness : '') + ') is ~' + pinnedBlock + ' tokens, exceeding the ' + PIN_BLOCK_TOKEN_CAP + '-token pin cap; pins past the cap will be dropped.',
      });
    } else if (pinnedBlock >= TOKEN_WARN_THRESHOLD) {
      warnings.push({
        scope: 'pinned_block',
        status: 'approaching',
        tokens: pinnedBlock,
        message: 'Pinned block (' + label + (pinnedHarness ? ' on ' + pinnedHarness : '') + ') is ~' + pinnedBlock + ' tokens, approaching the ' + PIN_BLOCK_TOKEN_CAP + '-token pin cap.',
      });
    }
  }

  return {
    metadata,
    pinned,
    pinned_block: pinnedBlock,
    pinned_count: pinned ? pinnedCount : 0,
    pinned_cut: pinnedCut,
    ...(hypotheticalPinnedBlock !== null ? { hypothetical_pinned_block: hypotheticalPinnedBlock } : {}),
    pin_cap: PIN_BLOCK_TOKEN_CAP,
    warn_threshold: TOKEN_WARN_THRESHOLD,
    status,
    warnings,
  };
}

// Verifies no path component below trustedBase (or OS tmp/system aliases) up
// through targetPath is a symbolic link. Allows symlinked OS mount roots such
// as Fedora Atomic /home -> /var/home or macOS /var -> /private/var when they
// sit above the user's trust root (paths.home / paths.gskills / os.tmpdir()),
// while refusing any symlink component inside the trust root or explicit target.
export function findSymlinkUnderRoot(targetPath, trustedBases = []) {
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

// Opens a regular file without following symlinks and without blocking on
// FIFOs/devices. Enforces a bounded byte cap during the read itself and
// confirms dev/ino identity against the prior lstat when provided.
export function safeReadRegularFile(absPath, { maxBytes = READ_MAX, expectedStat = null } = {}) {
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
    if (expectedStat && (st.dev !== expectedStat.dev || st.ino !== expectedStat.ino)) {
      return { ok: false, reason: 'changed-during-read' };
    }
    if (st.size > maxBytes) return { ok: false, reason: 'too-large', size: st.size };
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxBytes + 1)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too-large', size: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, buffer: Buffer.concat(chunks, total), size: total };
  } catch (e) {
    return { ok: false, reason: e.code ?? 'unreadable' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

const sameInode = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);

function walkSkillDirSafely(rootDir, rootStatExpected = null) {
  const files = [];
  const tree = new Map();
  const bytes = new Map();
  const unsafe = [];
  let entriesSeen = 0;
  let totalReadBytes = 0;
  let truncated = false;

  let realRoot;
  let rootSt;
  try {
    rootSt = fs.lstatSync(rootDir);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink() || (rootStatExpected && !sameInode(rootSt, rootStatExpected))) {
      unsafe.push({ file: '.', reason: 'root directory changed during inspection' });
      return { files, tree, bytes, unsafe };
    }
    realRoot = fs.realpathSync(rootDir);
  } catch (e) {
    unsafe.push({ file: '.', reason: e.code ?? 'unreadable' });
    return { files, tree, bytes, unsafe };
  }

  const verifyDirUnchanged = (absDir, expectedSt, expectedReal) => {
    try {
      const curSt = fs.lstatSync(absDir);
      if (!curSt.isDirectory() || curSt.isSymbolicLink() || !sameInode(curSt, expectedSt)) return false;
      const curReal = fs.realpathSync(absDir);
      return curReal === expectedReal && (curReal === realRoot || curReal.startsWith(realRoot + path.sep));
    } catch {
      return false;
    }
  };

  const walk = (absDir, relDir, depth, expectedDirStat) => {
    if (depth > MAX_WALK_DEPTH) {
      unsafe.push({ file: printable(relDir || '.'), reason: 'folder depth exceeds ' + MAX_WALK_DEPTH });
      return;
    }
    let dirSt;
    let realDir;
    try {
      dirSt = fs.lstatSync(absDir);
      if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || (expectedDirStat && !sameInode(dirSt, expectedDirStat))) {
        unsafe.push({ file: printable(relDir || '.'), reason: 'directory changed during inspection' });
        return;
      }
      realDir = fs.realpathSync(absDir);
    } catch (e) {
      unsafe.push({ file: printable(relDir || '.'), reason: e.code ?? 'unreadable' });
      return;
    }
    if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
      unsafe.push({ file: printable(relDir || '.'), reason: 'directory escapes skill root' });
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => {
        if (depth === 0) {
          if (a.name === 'SKILL.md' && b.name !== 'SKILL.md') return -1;
          if (b.name === 'SKILL.md' && a.name !== 'SKILL.md') return 1;
        }
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
    } catch (e) {
      unsafe.push({ file: printable(relDir || '.'), reason: e.code ?? 'unreadable' });
      return;
    }
    if (!verifyDirUnchanged(absDir, dirSt, realDir)) {
      unsafe.push({ file: printable(relDir || '.'), reason: 'directory changed during enumeration' });
      return;
    }
    for (const ent of entries) {
      if (++entriesSeen > MAX_WALK_ENTRIES) {
        truncated = true;
        return;
      }
      if (!verifyDirUnchanged(absDir, dirSt, realDir)) {
        unsafe.push({ file: printable(relDir || '.'), reason: 'directory changed during traversal' });
        return;
      }
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      const full = path.join(absDir, ent.name);
      let st;
      try { st = fs.lstatSync(full); } catch (e) {
        unsafe.push({ file: printable(rel), reason: e.code ?? 'unreadable' });
        continue;
      }
      if (st.isSymbolicLink()) {
        tree.set(rel, { type: 'link' });
        files.push({ path: rel, kind: 'link', size: st.size });
        continue;
      }
      if (st.isDirectory()) {
        tree.set(rel, { type: 'folder' });
        // Do not descend into .git internals; record a marker so load-check flags b/admission.
        if (ent.name.toLowerCase() === '.git') {
          files.push({ path: rel + '/HEAD', kind: 'file', size: 0 });
          continue;
        }
        walk(full, rel, depth + 1, st);
        continue;
      }
      if (!st.isFile()) {
        unsafe.push({ file: printable(rel), reason: st.isFIFO() ? 'FIFO (named pipe)' : 'special file' });
        continue;
      }
      // Only skip OS junk metadata when it is an ordinary regular file, never a
      // directory or symlink sharing that name.
      if (JUNK.has(ent.name)) continue;

      tree.set(rel, { type: 'file' });
      files.push({ path: rel, kind: 'file', size: st.size });
      if (rel === 'SKILL.md' || READABLE.test(rel)) {
        const remaining = TOTAL_READ_MAX - totalReadBytes;
        const limit = Math.min(READ_MAX, remaining);
        if (st.size <= limit && limit > 0) {
          const read = safeReadRegularFile(full, { maxBytes: limit, expectedStat: st });
          if (!verifyDirUnchanged(absDir, dirSt, realDir)) {
            unsafe.push({ file: printable(rel), reason: 'directory changed during read' });
            return;
          }
          if (read.ok) {
            totalReadBytes += read.size;
            bytes.set(rel, read.buffer);
          } else if (read.reason !== 'too-large') {
            unsafe.push({ file: printable(rel), reason: read.reason });
          }
        }
      }
    }
  };

  walk(rootDir, '', 0, rootSt);
  if (truncated) unsafe.push({ file: '.', reason: 'more than ' + MAX_WALK_ENTRIES + ' entries' });
  return { files, tree, bytes, unsafe };
}

function buildSkillResult(name, kind, dir, findings, tokens, harness = null) {
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  return {
    name: printable(name),
    kind,
    ...(harness ? { harness } : {}),
    path: printable(dir),
    ok: errors === 0,
    errors,
    warnings,
    tokens,
    findings,
  };
}

const EMPTY_TOKENS = Object.freeze({
  metadata: 0,
  pinned: false,
  pinned_block: null,
  pinned_count: 0,
  pinned_cut: false,
  pin_cap: PIN_BLOCK_TOKEN_CAP,
  warn_threshold: TOKEN_WARN_THRESHOLD,
  status: 'ok',
});

// Lints one skill folder completely read-only, refusing symlinks (including
// symlinked ancestors under the trust root) and FIFOs/special files.
export function lintSkillFolder(dir, { name = null, kind = 'path', harness = null, state = null, levels = null, trustedBases = [], traceDir = null, boundaryLinter = lintSkillBoundaries } = {}) {
  const skillName = name ?? path.basename(dir);
  const emptyTokens = { ...EMPTY_TOKENS };

  const symlinkAncestor = findSymlinkUnderRoot(dir, trustedBases);
  if (symlinkAncestor) {
    const isSelf = path.resolve(symlinkAncestor) === path.resolve(dir);
    return buildSkillResult(skillName, kind, dir, [{
      check: 'admission',
      rule: 'symlink-refused',
      severity: 'error',
      file: '.',
      line: 0,
      message: isSelf
        ? 'Refused symbolic link skill folder; gskills mine lint only reads plain folders.'
        : 'Refused skill folder reached through symbolic link ancestor (' + printable(path.basename(symlinkAncestor)) + '); gskills mine lint only reads plain folders.',
    }], emptyTokens, harness);
  }

  let rootStat;
  try {
    rootStat = fs.lstatSync(dir);
  } catch (e) {
    return buildSkillResult(skillName, kind, dir, [{
      check: 'admission',
      rule: 'unreadable-target',
      severity: 'error',
      file: '.',
      line: 0,
      message: 'Could not inspect skill folder (' + (e.code ?? 'unreadable') + ').',
    }], emptyTokens, harness);
  }

  if (rootStat.isSymbolicLink()) {
    return buildSkillResult(skillName, kind, dir, [{
      check: 'admission',
      rule: 'symlink-refused',
      severity: 'error',
      file: '.',
      line: 0,
      message: 'Refused symbolic link skill folder; gskills mine lint only reads plain folders.',
    }], emptyTokens, harness);
  }
  if (!rootStat.isDirectory()) {
    return buildSkillResult(skillName, kind, dir, [{
      check: 'admission',
      rule: 'unsafe-file-type',
      severity: 'error',
      file: '.',
      line: 0,
      message: 'Refused target that is not a plain folder (' + (rootStat.isFIFO() ? 'FIFO / named pipe' : 'not a directory') + ').',
    }], emptyTokens, harness);
  }

  const { files, tree, bytes, unsafe } = walkSkillDirSafely(dir, rootStat);
  const findings = [];

  for (const u of unsafe) {
    findings.push({
      check: 'admission',
      rule: 'unsafe-file-type',
      severity: 'error',
      file: u.file,
      line: 0,
      message: 'Refused unsafe or unreadable entry: ' + u.reason + '.',
    });
  }

  const skillMdBuf = bytes.get('SKILL.md');
  const skillMdEntry = tree.get('SKILL.md');
  if (!skillMdEntry) {
    findings.push({
      check: 'admission',
      rule: 'missing-skill-md',
      severity: 'error',
      file: 'SKILL.md',
      line: 0,
      message: 'Skill folder has no SKILL.md.',
    });
  } else if (skillMdEntry.type === 'link') {
    findings.push({
      check: 'admission',
      rule: 'symlink-refused',
      severity: 'error',
      file: 'SKILL.md',
      line: 0,
      message: 'Refused symbolic link SKILL.md.',
    });
  } else if (skillMdEntry.type !== 'file') {
    findings.push({
      check: 'admission',
      rule: 'unsafe-file-type',
      severity: 'error',
      file: 'SKILL.md',
      line: 0,
      message: 'SKILL.md must be a regular file, not a ' + (skillMdEntry.type === 'folder' ? 'directory' : 'special file') + '.',
    });
  }

  // Check (d): reuse lib/load-check.mjs directly (hidden fences, inline
  // commands, symlinks, refused/unknown frontmatter keys, content policy).
  const lookup = (p) => tree.get(p) ?? null;
  const loadCheckEscapeLines = new Set();
  const loadCheckLinkLines = new Set();
  let loadCheck = { refusals: [] };
  const isVerifiedBundledPkgSkill = (() => {
    try {
      const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
      const bundledRoot = path.join(pkgRoot, 'skills');
      const expectedDir = path.join(bundledRoot, skillName);
      if (path.resolve(dir) !== expectedDir) return false;
      const setsRaw = fs.readFileSync(path.join(pkgRoot, 'sets.json'), 'utf8');
      const setsDoc = JSON.parse(setsRaw);
      const bundledNames = new Set();
      for (const s of Object.values(setsDoc?.sets ?? {})) {
        for (const sk of s?.skills ?? []) bundledNames.add(sk);
      }
      if (!bundledNames.has(skillName)) return false;
      return fs.realpathSync(dir) === fs.realpathSync(expectedDir);
    } catch {
      return false;
    }
  })();
  try {
    loadCheck = checkSkill({ name: skillName, dir: '', files }, { bytes, lookup, bundled: isVerifiedBundledPkgSkill });
  } catch (e) {
    findings.push({
      check: 'load-check',
      rule: 'load-check/internal-error',
      severity: 'error',
      file: 'SKILL.md',
      line: 0,
      message: 'load-check could not parse skill safely (' + printable(e?.message ?? 'unexpected error') + ').',
    });
  }

  for (const r of loadCheck.refusals) {
    if (r.rule === 'b/reference-escape') loadCheckEscapeLines.add(r.file + ':' + r.line);
    if (r.rule === 'b/reference-link') loadCheckLinkLines.add(r.file + ':' + r.line);
    // Avoid duplicating symlink-refused on SKILL.md if already reported above.
    if (r.rule === 'b/link' && r.file === 'SKILL.md' && skillMdEntry?.type === 'link') continue;
    if (r.rule.startsWith('c/')) continue;
    findings.push({
      check: 'load-check',
      rule: 'load-check/' + r.rule,
      load_check_rule: r.rule,
      severity: 'error',
      file: r.file,
      line: r.line,
      ...(r.fix ? { fix: r.fix } : {}),
      message: r.detail ? (LOAD_CHECK_RULES[r.rule] ?? r.rule) + ': ' + r.detail : (LOAD_CHECK_RULES[r.rule] ?? r.rule),
    });
  }

  // What a person's own skill is about is their call: one note, never an error.
  const about = loadCheck.refusals.filter((r) => r.rule.startsWith('c/'));
  if (about.length) {
    const rules = [...new Set(about.map((r) => r.rule))];
    findings.push({
      check: 'load-check',
      rule: 'load-check/content-note',
      load_check_rules: rules,
      severity: 'warning',
      file: about[0].file,
      line: about[0].line,
      message: 'This skill is about: ' + rules.map((r) => LOAD_CHECK_RULES[r] ?? r).join('; ') + '. Only a note: it is your skill, and it works as you wrote it.',
    });
  }

  let tokens = emptyTokens;
  if (skillMdBuf) {
    const skillMdText = skillMdBuf.toString('utf8');

    // Check (c): quiet-when-in-doubt broken local links & path/symlink escapes.
    const refIssues = checkSkillLocalRefs(dir, skillMdText, {
      fromFile: 'SKILL.md',
      includeBareSubdirs: true,
      existingSubdirsOnly: true,
      flagEscapes: true,
    });
    for (const issue of refIssues) {
      const key = 'SKILL.md:' + issue.line;
      if (issue.kind === 'path-escape' && loadCheckEscapeLines.has(key)) continue;
      if (issue.kind === 'symlink-escape' && loadCheckLinkLines.has(key)) continue;
      findings.push({
        check: 'local-ref',
        rule: issue.kind,
        severity: 'error',
        file: 'SKILL.md',
        line: issue.line,
        target: issue.target,
        message: issue.message,
      });
    }

    // Check (a): duplicate normalized non-trivial paragraphs.
    for (const dup of findDuplicateParagraphs(skillMdText)) {
      findings.push({
        check: 'duplicate-paragraph',
        rule: 'duplicate-paragraph',
        severity: 'warning',
        file: 'SKILL.md',
        line: dup.line,
        first_line: dup.first_line,
        excerpt: dup.excerpt,
        message: 'Paragraph repeats line ' + dup.first_line + ' (' + JSON.stringify(dup.excerpt) + ').',
      });
    }

    // Check (e): static composes: DAG, section, cycle, and budget checks via lib/compose-check.mjs.
    const composeMeta = parseSkillComposeMeta(skillMdText, { filePath: 'SKILL.md', slug: skillName });
    if (composeMeta.hasComposes || composeMeta.hasUses) {
      const siblingRoot = path.dirname(dir);
      const externalDirs = [siblingRoot, state?.skills_dir].filter(Boolean);
      const externalTargets = loadSkillsFromDirs(externalDirs).filter((s) => s.slug !== skillName);
      const compRes = validateComposeGraph(
        [{ slug: skillName, path: 'SKILL.md', text: skillMdText }],
        { externalTargets, targetSlugs: [skillName], aliasMode: 'warn' },
      );
      const lcRules = new Set(loadCheck.refusals.map((r) => r.rule));
      const seenTransitive = new Set();
      for (const cf of compRes.findings) {
        if ((cf.code === 'composes/schema' || cf.code === 'composes/alias-uses') && lcRules.has(cf.code)) continue;
        findings.push({
          check: 'compose-check',
          rule: cf.code,
          severity: cf.severity,
          file: 'SKILL.md',
          line: cf.line,
          ...(cf.child ? { child: cf.child } : {}),
          actual: cf.actual,
          expected: cf.expected,
          fix: cf.fix,
          message: cf.message,
        });
      }
      // Attribute reachable required-edge failures on transitive dependencies to the linted skill
      // without surfacing unrelated sibling skills.
      const reqDescSlugs = (compRes.graphs[skillName]?.descendants ?? [])
        .filter((d) => d.effectiveMode === 'required')
        .map((d) => d.slug);
      if (reqDescSlugs.length > 0) {
        const transRes = validateComposeGraph(
          [{ slug: skillName, path: 'SKILL.md', text: skillMdText }],
          { externalTargets, targetSlugs: reqDescSlugs, aliasMode: 'warn', checkDuplication: false },
        );
        const TRANSITIVE_CODES = new Set([
          'composes/dangling',
          'composes/deprecated',
          'composes/section-missing',
          'composes/audience-closure',
          'composes/trust-boundary',
          'composes/schema',
          'composes/duplicate',
        ]);
        for (const tf of transRes.findings) {
          if (tf.severity !== 'error' || !TRANSITIVE_CODES.has(tf.code)) continue;
          if (tf.mode === 'optional') continue;
          const tKey = [tf.code, tf.skill, tf.child ?? '', tf.section ?? ''].join('\0');
          if (seenTransitive.has(tKey)) continue;
          seenTransitive.add(tKey);
          findings.push({
            check: 'compose-check',
            rule: tf.code,
            severity: tf.severity,
            file: 'SKILL.md',
            line: composeMeta.composesLine,
            via: tf.skill,
            ...(tf.child ? { child: tf.child } : {}),
            actual: tf.actual,
            expected: tf.expected,
            fix: tf.fix,
            message: 'Transitive required dependency "' + tf.skill + '": ' + tf.message,
          });
        }
      }
    }

    // Check (f): single-line description, when_to_use boundaries, and catch-all phrasing (warning-only).
    try {
      const boundaryIssues = boundaryLinter(skillMdText, {
        surface: 'mine-lint',
        openclawLocalOnly: Boolean(state?.harnesses?.openclaw) && kind === 'path',
        targetPath: dir,
        slug: skillName,
      });
      for (const bf of boundaryIssues) {
        findings.push({
          check: 'boundary-lint',
          rule: bf.rule,
          code: bf.code,
          severity: 'warning',
          file: 'SKILL.md',
          line: bf.line,
          ...(bf.fix ? { fix: bf.fix } : {}),
          message: bf.message,
        });
      }
    } catch (err) {
      const trace = writeScrubbedLintTrace(traceDir, err, { skill: skillName, check: 'boundary-lint' });
      findings.push({
        check: 'boundary-lint',
        rule: 'boundary-lint/internal-error',
        severity: 'warning',
        file: 'SKILL.md',
        line: 0,
        ...(trace ? { trace } : {}),
        fix: trace
          ? 'Inspect the scrubbed trace file and report this bug; your skill files were not modified.'
          : 'Check SKILL.md frontmatter syntax and retry; your skill files were not modified.',
        message: 'boundary-lint hit an unexpected internal error' + (trace ? ' (trace: ' + trace + ')' : '') + '.',
      });
    }

    // Check (b): always-loaded token budget against PIN_BLOCK_TOKEN_CAP (600).
    const fm = readFrontmatter(skillMdText);
    const fmData = Object.keys(fm.data).length ? fm.data : parseFrontmatter(skillMdText);
    const est = estimateAlwaysLoadedTokens(skillName, fmData, { state, levels, skillDir: dir });
    const { warnings: tokenWarnings, ...tokenSummary } = est;
    tokens = tokenSummary;
    const descLine = fm.lines?.description ?? fm.lines?.name ?? 1;
    for (const w of tokenWarnings) {
      findings.push({
        check: 'token-budget',
        rule: 'token-budget',
        severity: 'warning',
        file: 'SKILL.md',
        line: descLine,
        scope: w.scope,
        budget_status: w.status,
        tokens: w.tokens,
        cap: PIN_BLOCK_TOKEN_CAP,
        message: w.message,
      });
    }
  }

  findings.sort((a, b) => {
    const sev = (s) => (s === 'error' ? 0 : 1);
    return sev(a.severity) - sev(b.severity) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0);
  });

  return buildSkillResult(skillName, kind, dir, findings, tokens, harness);
}

function looksLikePath(arg) {
  return arg === '.' ||
    arg === '..' ||
    arg.startsWith('./') ||
    arg.startsWith('../') ||
    arg.startsWith('/') ||
    arg.startsWith('~/') ||
    arg.includes('/') ||
    (path.sep !== '/' && arg.includes(path.sep));
}

function resolveSingleTarget(target, { paths, state }) {
  if (looksLikePath(target)) {
    const resolved = path.resolve(expandHome(target, paths.home));
    const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!st) {
      throw new GskillsError('GSKILLS_USAGE', 'Path not found: ' + printable(target) + '. Nothing was changed.', {
        fix: 'Pass an existing skill folder path, or a skill name from gskills mine status.',
      });
    }
    return [{ name: path.basename(resolved), dir: resolved, kind: 'path', harness: null }];
  }

  // Bare skill name: inspect active store copies directly using lstatSync
  // without touching unrelated skills. Lint every distinct active copy so a
  // clean Codex copy never hides a broken Claude Code copy.
  const matched = [];
  const seenDirs = new Set();
  const baseHarness = state?.harnesses?.openclaw ? 'openclaw' : 'codex';
  const defaultKind = state?.skills?.[target] ? 'installed' : 'own';
  const trustBases = [paths.home, paths.gskills];

  const inSkills = path.join(paths.skills, target);
  if (findSymlinkUnderRoot(paths.skills, trustBases)) {
    seenDirs.add(paths.skills);
    matched.push({ name: path.basename(paths.skills), dir: paths.skills, kind: 'store', harness: baseHarness });
  } else if (fs.lstatSync(inSkills, { throwIfNoEntry: false })) {
    seenDirs.add(inSkills);
    matched.push({ name: target, dir: inSkills, kind: defaultKind, harness: baseHarness });
  }

  if (state?.harnesses?.['claude-code']) {
    const pluginRoot = pluginSkills(paths);
    if (findSymlinkUnderRoot(pluginRoot, trustBases)) {
      if (!seenDirs.has(pluginRoot)) {
        seenDirs.add(pluginRoot);
        matched.push({ name: path.basename(pluginRoot), dir: pluginRoot, kind: 'store', harness: 'claude-code' });
      }
    } else {
      const inPlugin = path.join(pluginRoot, target);
      if (!seenDirs.has(inPlugin) && fs.lstatSync(inPlugin, { throwIfNoEntry: false })) {
        seenDirs.add(inPlugin);
        matched.push({ name: target, dir: inPlugin, kind: defaultKind, harness: 'claude-code' });
      }
    }
  }

  if (matched.length) return matched;

  const inCwd = path.resolve(target);
  if (fs.lstatSync(inCwd, { throwIfNoEntry: false })) {
    return [{ name: path.basename(inCwd), dir: inCwd, kind: 'path', harness: null }];
  }

  throw new GskillsError('GSKILLS_USAGE', 'No skill or folder named ' + JSON.stringify(printable(target)) + ' was found in ' + paths.skills + ' or the current directory. Nothing was changed.', {
    fix: 'gskills mine lint   (lints all your own and edited skills) or pass a path like ./my-skill',
  });
}

// Lint all user-owned / locally edited skills in the mine store, or one named
// skill / explicit folder path. Strictly read-only.
export function lintMine({ paths, state = null, target = null, levels = null, discoverTargets = null, stateError = null } = {}) {
  const trustBases = [paths?.home, paths?.gskills].filter(Boolean);
  let targets;
  if (target !== null && target !== undefined) {
    targets = resolveSingleTarget(target, { paths, state });
    // If the user passed a bare skill name (not an explicit folder path) and
    // state.json was unreadable/malformed/refused, include the state admission
    // error so a clean primary copy never certifies a skill while active
    // harnesses (such as the Claude Code plugin copy) cannot be determined.
    const isStoreName = !looksLikePath(target) && targets.some((t) => t.kind !== 'path');
    if (stateError && isStoreName) {
      targets = [
        { name: 'state.json', dir: paths.state, kind: 'store', harness: null, metadataError: { ...stateError, file: 'state.json' } },
        ...targets,
      ];
    }
  } else {
    if (stateError) {
      return summarizeLint([buildSkillResult('state.json', 'store', paths.state, [{
        check: 'admission',
        rule: stateError.rule,
        severity: 'error',
        file: 'state.json',
        line: 0,
        message: stateError.message,
      }], { ...EMPTY_TOKENS })]);
    }
    const skillsSymlink = findSymlinkUnderRoot(paths.skills, trustBases);
    if (skillsSymlink) {
      const result = lintSkillFolder(paths.skills, { name: path.basename(paths.skills), kind: 'store', state, levels, trustedBases: trustBases });
      return summarizeLint([result]);
    }
    const skillsStat = fs.lstatSync(paths.skills, { throwIfNoEntry: false });
    if (!state && !skillsStat) {
      throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', {
        fix: 'Run install.mjs from a gskills checkout, or pass a folder path: gskills mine lint <path>',
      });
    }
    targets = discoverTargets ? discoverTargets() : [];
  }

  const results = targets.map((t) => {
    if (t.metadataError) {
      return buildSkillResult(t.name, t.kind ?? 'store', t.dir, [{
        check: 'admission',
        rule: t.metadataError.rule,
        severity: 'error',
        file: t.metadataError.file ?? t.name,
        line: 0,
        message: t.metadataError.message,
      }], { ...EMPTY_TOKENS }, t.harness ?? null);
    }
    return lintSkillFolder(t.dir, {
      name: t.name,
      kind: t.kind,
      harness: t.harness ?? null,
      state,
      levels,
      trustedBases: trustBases,
      traceDir: paths?.traces ?? null,
    });
  });
  return summarizeLint(results);
}

function summarizeLint(skills) {
  const errors = skills.reduce((n, s) => n + s.errors, 0);
  const warnings = skills.reduce((n, s) => n + s.warnings, 0);
  const withErrors = skills.filter((s) => s.errors > 0).length;
  const withWarnings = skills.filter((s) => s.errors === 0 && s.warnings > 0).length;
  const clean = skills.filter((s) => s.errors === 0 && s.warnings === 0).length;
  return {
    ok: errors === 0,
    read_only: true,
    pin_token_cap: PIN_BLOCK_TOKEN_CAP,
    token_warn_threshold: TOKEN_WARN_THRESHOLD,
    summary: {
      skills: skills.length,
      clean,
      with_warnings: withWarnings,
      with_errors: withErrors,
      errors,
      warnings,
    },
    skills,
  };
}

export function formatLintLines(report, { paths } = {}) {
  const { summary, skills } = report;
  if (summary.skills === 0) {
    return ['gskills mine lint: no user-owned or locally edited skills found in ' + (paths?.skills ?? '~/.gskills/skills') + '.'];
  }
  const sWord = summary.skills === 1 ? 'skill' : 'skills';
  const eWord = summary.errors === 1 ? 'error' : 'errors';
  const wWord = summary.warnings === 1 ? 'warning' : 'warnings';
  const headline = summary.errors > 0
    ? 'gskills mine lint: failed — ' + summary.skills + ' ' + sWord + ' checked, ' + summary.errors + ' ' + eWord + ', ' + summary.warnings + ' ' + wWord + '.'
    : summary.warnings > 0
      ? 'gskills mine lint: ok with warnings — ' + summary.skills + ' ' + sWord + ' checked, 0 errors, ' + summary.warnings + ' ' + wWord + '.'
      : 'gskills mine lint: ok — ' + summary.skills + ' ' + sWord + ' checked, 0 errors, 0 warnings.';

  const nameCounts = new Map();
  for (const s of skills) nameCounts.set(s.name, (nameCounts.get(s.name) ?? 0) + 1);

  const lines = [headline];
  for (const s of skills) {
    const tokPart = s.tokens.pinned && s.tokens.pinned_block !== null
      ? '~' + s.tokens.metadata + ' meta / ~' + s.tokens.pinned_block + ' pinned tokens, cap ' + s.tokens.pin_cap
      : '~' + s.tokens.metadata + ' tokens, cap ' + s.tokens.pin_cap;
    const statusPart = s.errors === 0 && s.warnings === 0
      ? 'ok'
      : s.errors + ' ' + (s.errors === 1 ? 'error' : 'errors') + ', ' + s.warnings + ' ' + (s.warnings === 1 ? 'warning' : 'warnings');
    const showHarness = s.harness && ((nameCounts.get(s.name) ?? 0) > 1 || s.harness === 'claude-code');
    const label = showHarness ? s.kind + ', ' + s.harness : s.kind;
    lines.push('  ' + s.name + ' (' + label + '): ' + statusPart + ' (' + tokPart + ')');
    for (const f of s.findings) {
      const loc = f.line > 0 ? f.file + ':' + f.line : f.file;
      lines.push('    ' + f.severity.padEnd(7) + '  ' + loc + '  ' + f.rule + '  ' + f.message);
      if (f.fix) lines.push('      fix: ' + f.fix);
    }
  }
  return lines;
}

export function lintCommand(rest, { paths, state = null, json = false, log, levels = null, discoverTargets = null, stateError = null } = {}) {
  if (rest.includes('--help') || rest.includes('-h')) {
    log(LINT_HELP);
    return 0;
  }
  const flags = rest.filter((a) => a.startsWith('-'));
  if (flags.length) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine lint does not take ' + flags.join(' ') + '.', {
      fix: 'gskills mine lint [<skill | folder>] [--json]',
    });
  }
  if (rest.length > 1) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine lint takes at most one skill name or folder path.', {
      fix: 'gskills mine lint [<skill | folder>] [--json]',
    });
  }
  const target = rest[0] ?? null;
  const report = lintMine({ paths, state, target, levels, discoverTargets, stateError });
  if (json) {
    log(JSON.stringify({ ...report, command: 'mine lint' }));
  } else {
    for (const line of formatLintLines(report, { paths })) log(line);
  }
  return report.ok ? 0 : 1;
}
