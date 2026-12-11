import { finding } from "../lib.mjs";
import { lockedUpstreamSkills } from "./page-types.mjs";

export const id = "gfm-tables";
export const description = "GFM tables in maintained skill Markdown files have matching header, delimiter, and body column counts and no unescaped pipe characters inside inline code spans";

const HTML_BLOCK_TAG_RE = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i;
const HTML_SPECIAL_BLOCK_RE = /^ {0,3}(?:<!--|<\?|#![A-Za-z]|<!\[CDATA\[)/;
const HTML_STANDALONE_TAG_RE = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)[ \t]*$/;

function isEscaped(str, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function isIndentedCode(line) {
  return /^(?: {4}|\t)/.test(line);
}

function openingFence(line) {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  if (m[1][0] === "`" && m[2].includes("`")) return null;
  return { ch: m[1][0], len: m[1].length };
}

function isClosingFence(line, fence) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m && m[1][0] === fence.ch && m[1].length >= fence.len);
}

function isHtmlBlockStart(line) {
  return HTML_SPECIAL_BLOCK_RE.test(line) || HTML_BLOCK_TAG_RE.test(line) || HTML_STANDALONE_TAG_RE.test(line);
}

export function delimiterColumnCount(line) {
  if (isIndentedCode(line)) return 0;
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return 0;
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  const cells = inner.split("|");
  if (cells.length === 0) return 0;
  for (const cell of cells) {
    if (!/^[ \t]*:?-{1,}:?[ \t]*$/.test(cell)) return 0;
  }
  return cells.length;
}

function isBlockStop(line) {
  if (!/\S/.test(line)) return true;
  if (isIndentedCode(line)) return true;
  if (openingFence(line)) return true;
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) return true;
  if (/^ {0,3}(?:[-*_][ \t]*){3,}$/.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]/.test(line)) return true;
  if (isHtmlBlockStart(line)) return true;
  return false;
}

function isCandidateHeaderLine(line) {
  if (isBlockStop(line)) return false;
  if (!line.includes("|")) return false;
  if (delimiterColumnCount(line) > 0) return false;
  return true;
}

export function splitGfmRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !isEscaped(s, s.length - 1)) s = s.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "|" && !isEscaped(s, i)) {
      cells.push(cur);
      cur = "";
    } else {
      cur += s[i];
    }
  }
  cells.push(cur);
  return cells;
}

export function findUnescapedCodeSpanPipes(line) {
  const hits = [];
  let count = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`" && !isEscaped(line, i)) {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
      const openStart = i;
      const contentStart = i + ticks;
      let j = contentStart;
      let closeStart = -1;
      while (j < line.length) {
        if (line[j] === "`") {
          let run = 0;
          while (j + run < line.length && line[j + run] === "`") run++;
          if (run === ticks) {
            closeStart = j;
            break;
          }
          j += run;
        } else {
          j++;
        }
      }
      if (closeStart !== -1) {
        const inner = line.slice(contentStart, closeStart);
        let spanPipes = 0;
        for (let k = 0; k < inner.length; k++) {
          if (inner[k] === "|" && !isEscaped(inner, k)) spanPipes++;
        }
        if (spanPipes > 0) {
          hits.push(line.slice(openStart, closeStart + ticks));
          count += spanPipes;
        }
        i = closeStart + ticks;
        continue;
      }
      i = contentStart;
      continue;
    }
    i++;
  }
  return { hits, count };
}

function checkRow(out, lineNo, role, line, expectedCols) {
  const gfmCols = splitGfmRow(line).length;
  const codePipes = findUnescapedCodeSpanPipes(line);
  if (codePipes.hits.length > 0) {
    const preview = codePipes.hits.slice(0, 3).join(", ");
    const colNote = gfmCols !== expectedCols
      ? "; parses as " + gfmCols + " columns, " + (role === "header" ? "delimiter has " : "expected ") + expectedCols
      : "; splits cell in GFM";
    out.push({
      line: lineNo,
      message: 'unescaped "|" inside code span in GFM table ' + role + " (" + preview + colNote + '); escape as "\\|" or rewrite without "|"',
    });
    const colsWithoutCodeSpanPipes = gfmCols - codePipes.count;
    if (colsWithoutCodeSpanPipes !== expectedCols) {
      out.push({
        line: lineNo,
        message: "GFM table " + role + " has " + colsWithoutCodeSpanPipes + " column(s) excluding code-span pipes, " + (role === "header" ? "delimiter row has " : "expected ") + expectedCols,
      });
    }
    return;
  }
  if (gfmCols !== expectedCols) {
    out.push({
      line: lineNo,
      message: role === "header"
        ? "GFM table header has " + gfmCols + " column(s), delimiter row has " + expectedCols
        : "GFM table row has " + gfmCols + " column(s), expected " + expectedCols,
    });
  }
}

function scanEntries(entries, out) {
  let fence = null;
  let i = 0;
  while (i < entries.length) {
    const { lineNo, text: line } = entries[i];
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
      i++;
      continue;
    }
    const open = openingFence(line);
    if (open) {
      fence = open;
      i++;
      continue;
    }

    if (/^ {0,3}>/.test(line)) {
      const quoted = [];
      let q = i;
      while (q < entries.length && /^ {0,3}>/.test(entries[q].text)) {
        quoted.push({ lineNo: entries[q].lineNo, text: entries[q].text.replace(/^ {0,3}> ?/, "") });
        q++;
      }
      scanEntries(quoted, out);
      i = q;
      continue;
    }

    if (i + 1 < entries.length && isCandidateHeaderLine(line)) {
      const expectedCols = delimiterColumnCount(entries[i + 1].text);
      if (expectedCols > 0) {
        checkRow(out, lineNo, "header", line, expectedCols);
        let r = i + 2;
        while (r < entries.length) {
          const rl = entries[r].text;
          if (isBlockStop(rl)) break;
          checkRow(out, entries[r].lineNo, "row", rl, expectedCols);
          r++;
        }
        i = r;
        continue;
      }
    }
    i++;
  }
}

export function checkMarkdownTables(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let start = 0;

  if (lines.length > 0 && /^---[ \t]*$/.test(lines[0].replace(/^\uFEFF/, ""))) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j])) {
        start = j + 1;
        break;
      }
    }
  }

  const entries = [];
  for (let i = start; i < lines.length; i++) {
    entries.push({ lineNo: i + 1, text: lines[i] });
  }
  scanEntries(entries, out);
  return out;
}

export function run(ctx) {
  const locked = lockedUpstreamSkills(ctx);
  const out = [];
  for (const rel of ctx.files) {
    if (!rel.startsWith("skills/") || !/\.mdx?$/i.test(rel)) continue;
    if (/^skills\/[^/]+\/evals\//.test(rel)) continue;
    const m = /^skills\/([^/]+)\//.exec(rel);
    if (m && locked.has(m[1])) continue;
    const raw = ctx.text(rel);
    if (raw == null) continue;
    for (const issue of checkMarkdownTables(raw)) {
      out.push(finding(id, rel, issue.line, issue.message));
    }
  }
  return out;
}
