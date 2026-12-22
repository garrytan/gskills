import { advise, finding } from "../lib.mjs";
import { lockedUpstreamSkills } from "./page-types.mjs";

export const id = "gfm-tables";
export const description = "GFM tables in maintained skill Markdown files have matching header, delimiter, and body column counts and no unescaped pipe characters inside inline code spans (reported without blocking)";

const HTML_TYPE1_START_RE = /^ {0,3}<(?:pre|script|style|textarea)(?:[\s>]|$)/i;
const HTML_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_TYPE2_START_RE = /^ {0,3}<!--/;
const HTML_TYPE2_END_RE = /-->/;
const HTML_TYPE3_START_RE = /^ {0,3}<\?/;
const HTML_TYPE3_END_RE = /\?>/;
const HTML_TYPE4_START_RE = /^ {0,3}<![A-Za-z]/;
const HTML_TYPE4_END_RE = />/;
const HTML_TYPE5_START_RE = /^ {0,3}<!\[CDATA\[/;
const HTML_TYPE5_END_RE = /\]\]>/;
const HTML_TYPE6_START_RE = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?:[\s/>]|$)/i;
const HTML_TYPE7_START_RE = /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)[ \t]*$/;

function isEscaped(str, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function leadingIndentColumns(line) {
  let col = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") col++;
    else if (line[i] === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

function isIndentedCode(line) {
  return leadingIndentColumns(line) >= 4;
}

function stripBlockquotePrefix(line) {
  const m = /^( {0,3})>(.*)$/.exec(line);
  if (!m) return null;
  const afterCol = m[1].length + 1;
  const rest = m[2];
  if (rest.startsWith(" ")) return rest.slice(1);
  if (rest.startsWith("\t")) {
    const expanded = 4 - (afterCol % 4);
    return " ".repeat(expanded - 1) + rest.slice(1);
  }
  return rest;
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

function matchHtmlBlockStart(line) {
  if (HTML_TYPE1_START_RE.test(line)) return { kind: "regex", end: HTML_TYPE1_END_RE };
  if (HTML_TYPE2_START_RE.test(line)) return { kind: "regex", end: HTML_TYPE2_END_RE };
  if (HTML_TYPE3_START_RE.test(line)) return { kind: "regex", end: HTML_TYPE3_END_RE };
  if (HTML_TYPE4_START_RE.test(line)) return { kind: "regex", end: HTML_TYPE4_END_RE };
  if (HTML_TYPE5_START_RE.test(line)) return { kind: "regex", end: HTML_TYPE5_END_RE };
  if (HTML_TYPE6_START_RE.test(line)) return { kind: "blank" };
  if (HTML_TYPE7_START_RE.test(line)) return { kind: "blank" };
  return null;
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
  if (matchHtmlBlockStart(line)) return true;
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

function scanEntries(rootEntries, out) {
  const stack = [{ entries: rootEntries, idx: 0, fence: null, htmlBlock: null }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (frame.idx >= frame.entries.length) {
      stack.pop();
      continue;
    }

    const { lineNo, text: line } = frame.entries[frame.idx];

    if (frame.fence) {
      if (isClosingFence(line, frame.fence)) frame.fence = null;
      frame.idx++;
      continue;
    }

    if (frame.htmlBlock) {
      if (frame.htmlBlock.kind === "blank") {
        if (!/\S/.test(line)) frame.htmlBlock = null;
      } else if (frame.htmlBlock.end.test(line)) {
        frame.htmlBlock = null;
      }
      frame.idx++;
      continue;
    }

    const openFence = openingFence(line);
    if (openFence) {
      frame.fence = openFence;
      frame.idx++;
      continue;
    }

    const htmlStart = matchHtmlBlockStart(line);
    if (htmlStart) {
      if (htmlStart.kind === "blank" || !htmlStart.end.test(line)) {
        frame.htmlBlock = htmlStart;
      }
      frame.idx++;
      continue;
    }

    if (/^ {0,3}>/.test(line)) {
      const quoted = [];
      let q = frame.idx;
      while (q < frame.entries.length && /^ {0,3}>/.test(frame.entries[q].text)) {
        quoted.push({
          lineNo: frame.entries[q].lineNo,
          text: stripBlockquotePrefix(frame.entries[q].text),
        });
        q++;
      }
      frame.idx = q;
      stack.push({ entries: quoted, idx: 0, fence: null, htmlBlock: null });
      continue;
    }

    if (frame.idx + 1 < frame.entries.length && isCandidateHeaderLine(line)) {
      const expectedCols = delimiterColumnCount(frame.entries[frame.idx + 1].text);
      if (expectedCols > 0) {
        checkRow(out, lineNo, "header", line, expectedCols);
        let r = frame.idx + 2;
        while (r < frame.entries.length) {
          const rl = frame.entries[r].text;
          if (isBlockStop(rl)) break;
          checkRow(out, frame.entries[r].lineNo, "row", rl, expectedCols);
          r++;
        }
        frame.idx = r;
        continue;
      }
    }

    frame.idx++;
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
  for (const rel of ctx.files) {
    if (!rel.startsWith("skills/") || !/\.mdx?$/i.test(rel)) continue;
    if (/^skills\/[^/]+\/evals\//.test(rel)) continue;
    const m = /^skills\/([^/]+)\//.exec(rel);
    if (m && locked.has(m[1])) continue;
    const raw = ctx.text(rel);
    if (raw == null) continue;
    for (const issue of checkMarkdownTables(raw)) {
      advise(ctx, finding(id, rel, issue.line, issue.message));
    }
  }
  return [];
}
