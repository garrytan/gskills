import { finding, lineOf } from "../lib.mjs";

export const id = "harness-ternary";
export const description = "no binary codex harness ternaries in lib/install/ or lib/follow/ outside lib/install/harnesses.mjs";

const TARGET = /^(?:lib\/install|lib\/follow)\/.*\.m?js$/;
const REGISTRY = "lib/install/harnesses.mjs";
const COMPARE_OP = /(?:(===|==|!==|!=)\s*(['"])codex\2|(['"])codex\3\s*(===|==|!==|!=))/g;
const EMPTY_LITERAL = /^(?:\{\s*\}|\[\s*\]|''|""|``|null|undefined|false|0)$/;
const EXPR_KEYWORDS = new Set(["return", "throw", "typeof", "void", "await", "yield", "case", "in", "of", "new", "delete", "else"]);
const STOP_KEYWORDS = new Set(["return", "throw", "typeof", "void", "await", "yield", "case", "in", "of", "new", "delete", "else", "const", "let", "var", "if", "while", "for", "switch"]);
const STMT_START = /^(?:const|let|var|if|for|while|do|switch|try|catch|finally|return|throw|function|async|class|export|import|break|continue)\b/;
const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "^", "~", "<", ">"]);
const MUTATING_EXPR = /\+\+|--|(?<![=!<>])=(?![=>])/;
// mine.mjs uses 'codex' and 'claude-code' as editable-copy slot keys rather than general harness dispatch.
const LEGACY_MINE_COPY_SLOT = /^from\s*===\s*'codex'\s*\?\s*paths\.skills\s*:\s*pluginSkills\(paths\)$/;

function canStartRegex(out) {
  let j = out.length - 1;
  while (j >= 0 && /\s/.test(out[j])) j--;
  if (j < 0) return true;
  if (REGEX_PREV.has(out[j])) return true;
  let k = j;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(out[k])) k--;
  const word = out.slice(k + 1, j + 1).join("");
  return EXPR_KEYWORDS.has(word);
}

function scanJs(text, { maskStrings }) {
  const out = [];
  const tplBraces = [];
  let i = 0;
  const n = text.length;
  const pushMasked = (ch) => out.push(ch === "\n" || ch === "\r" ? ch : " ");

  const scanTemplate = () => {
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        if (maskStrings) pushMasked(ch); else out.push(ch);
        i++;
        if (i < n) { if (maskStrings) pushMasked(text[i]); else out.push(text[i]); i++; }
        continue;
      }
      if (ch === "`") { out.push("`"); i++; return; }
      if (ch === "$" && text[i + 1] === "{") {
        if (maskStrings) out.push(" ", " "); else out.push("$", "{");
        i += 2;
        tplBraces.push(0);
        return;
      }
      if (maskStrings) pushMasked(ch); else out.push(ch);
      i++;
    }
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && text[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " "); i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) { pushMasked(text[i]); i++; }
      if (i < n) { out.push(" ", " "); i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i;
      const q = ch;
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === "\\" && i + 1 < n) i += 2;
        else i++;
      }
      if (i < n) i++;
      const lit = text.slice(start, i);
      if (!maskStrings || lit === "'codex'" || lit === '"codex"') {
        for (let k = 0; k < lit.length; k++) out.push(lit[k]);
      } else {
        out.push(q);
        for (let k = 1; k < lit.length - 1; k++) pushMasked(lit[k]);
        if (lit.length > 1) out.push(lit[lit.length - 1] === q ? q : " ");
      }
      continue;
    }
    if (ch === "`") {
      out.push("`");
      i++;
      scanTemplate();
      continue;
    }
    if (ch === "/" && canStartRegex(out)) {
      if (maskStrings) out.push(" "); else out.push("/");
      i++;
      let inClass = false;
      while (i < n && text[i] !== "\n") {
        const c = text[i];
        if (c === "\\") {
          if (maskStrings) pushMasked(c); else out.push(c);
          i++;
          if (i < n) { if (maskStrings) pushMasked(text[i]); else out.push(text[i]); i++; }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { if (maskStrings) out.push(" "); else out.push("/"); i++; break; }
        if (maskStrings) pushMasked(c); else out.push(c);
        i++;
      }
      continue;
    }
    if (tplBraces.length) {
      if (ch === "{") tplBraces[tplBraces.length - 1]++;
      else if (ch === "}") {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          out.push(maskStrings ? " " : "}");
          i++;
          scanTemplate();
          continue;
        }
        tplBraces[tplBraces.length - 1]--;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

export const maskJs = (text) => scanJs(text, { maskStrings: true });

function isTernaryQuestion(masked, i) {
  if (masked[i] !== "?") return false;
  if (masked[i + 1] === "." || masked[i + 1] === "?" || masked[i - 1] === "?") return false;
  return true;
}

function startsNewStatementAfterNewline(masked, nlIdx) {
  let j = nlIdx + 1;
  while (j < masked.length && (masked[j] === " " || masked[j] === "\t" || masked[j] === "\r")) j++;
  return STMT_START.test(masked.slice(j, j + 16));
}

function countOpenGroupParens(masked, matchStart) {
  let groups = 0;
  let innerClose = 0;
  for (let i = matchStart - 1; i >= 0; i--) {
    const ch = masked[i];
    if (ch === ")") { innerClose++; continue; }
    if (ch === "(") {
      if (innerClose > 0) { innerClose--; continue; }
      let j = i - 1;
      while (j >= 0 && /\s/.test(masked[j])) j--;
      if (j >= 0 && (masked[j] === ")" || masked[j] === "]")) break;
      if (j >= 0 && /[A-Za-z0-9_$]/.test(masked[j])) {
        let k = j;
        while (k >= 0 && /[A-Za-z0-9_$]/.test(masked[k])) k--;
        const word = masked.slice(k + 1, j + 1);
        if (!EXPR_KEYWORDS.has(word)) break;
      }
      groups++;
      continue;
    }
    if (innerClose === 0) {
      if (ch === ";" || ch === "{" || ch === "}" || ch === "," || ch === "?" || ch === ":") break;
      if (ch === ">" && masked[i - 1] === "=") break;
    }
  }
  return groups;
}

function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length - 1; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") { depth--; if (depth === 0) { wraps = false; break; } }
    }
    if (!wraps) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isAllowedNonCodexBranch(maskedBranch, rawBranch, rawCompared) {
  if (EMPTY_LITERAL.test(stripOuterParens(maskedBranch))) return true;
  const cleanCompared = stripOuterParens(rawCompared);
  const cleanBranch = stripOuterParens(rawBranch);
  if (cleanCompared && cleanBranch === cleanCompared && !MUTATING_EXPR.test(cleanCompared)) return true;
  return false;
}

function extractLeftOperand(masked, opStart) {
  let i = opStart - 1;
  while (i >= 0 && /\s/.test(masked[i])) i--;
  const end = i + 1;
  while (i >= 0) {
    const ch = masked[i];
    if (ch === ")" || ch === "]") {
      const savedI = i;
      const open = ch === ")" ? "(" : "[";
      let d = 1;
      i--;
      while (i >= 0 && d > 0) {
        if (masked[i] === ch) d++;
        else if (masked[i] === open) d--;
        i--;
      }
      if (d !== 0) { i = savedI; break; }
      while (i >= 0 && /\s/.test(masked[i])) i--;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let k = i;
      while (k >= 0 && /[A-Za-z0-9_$]/.test(masked[k])) k--;
      const word = masked.slice(k + 1, i + 1);
      let prev = k;
      while (prev >= 0 && /\s/.test(masked[prev])) prev--;
      const isMemberProp = prev >= 0 && masked[prev] === ".";
      if (!isMemberProp && STOP_KEYWORDS.has(word)) break;
      i = k;
      while (i >= 0 && /\s/.test(masked[i])) i--;
      if (i >= 0 && masked[i] === ".") {
        i--;
        if (i >= 0 && masked[i] === "?") i--;
        while (i >= 0 && /\s/.test(masked[i])) i--;
        continue;
      }
      break;
    }
    if (ch === ".") {
      i--;
      if (i >= 0 && masked[i] === "?") i--;
      while (i >= 0 && /\s/.test(masked[i])) i--;
      continue;
    }
    break;
  }
  let start = i + 1;
  while (start < end && /\s/.test(masked[start])) start++;
  return { start, end };
}

function extractRightOperand(masked, opEnd) {
  let i = opEnd;
  while (i < masked.length && /\s/.test(masked[i])) i++;
  const start = i;
  while (i < masked.length) {
    const ch = masked[i];
    if (ch === "(" || ch === "[") {
      const savedI = i;
      const close = ch === "(" ? ")" : "]";
      let d = 1;
      i++;
      while (i < masked.length && d > 0) {
        if (masked[i] === ch) d++;
        else if (masked[i] === close) d--;
        i++;
      }
      if (d !== 0) { i = savedI; break; }
      let j = i;
      while (j < masked.length && /\s/.test(masked[j])) j++;
      if (masked[j] === "." || (masked[j] === "?" && masked[j + 1] === ".") || masked[j] === "(" || masked[j] === "[") {
        i = j;
        continue;
      }
      break;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      while (i < masked.length && /[A-Za-z0-9_$]/.test(masked[i])) i++;
      let j = i;
      while (j < masked.length && /\s/.test(masked[j])) j++;
      if (masked[j] === "." || (masked[j] === "?" && masked[j + 1] === ".") || masked[j] === "(" || masked[j] === "[") {
        i = j;
        continue;
      }
      break;
    }
    if (ch === ".") {
      i++;
      while (i < masked.length && /\s/.test(masked[i])) i++;
      continue;
    }
    if (ch === "?" && masked[i + 1] === ".") {
      i += 2;
      while (i < masked.length && /\s/.test(masked[i])) i++;
      continue;
    }
    break;
  }
  return { start, end: i };
}

export function scanSource(text, rel) {
  const masked = maskJs(text);
  const uncommented = scanJs(text, { maskStrings: false });
  const findings = [];
  COMPARE_OP.lastIndex = 0;
  let lastOpEnd = -1;
  let m;
  while ((m = COMPARE_OP.exec(masked)) !== null) {
    if (m.index < lastOpEnd) continue;
    lastOpEnd = m.index + m[0].length;
    let matchStart;
    let matchEnd;
    let comparedRaw;
    let op;
    if (m[1]) {
      op = m[1];
      const left = extractLeftOperand(masked, m.index);
      matchStart = left.start;
      matchEnd = m.index + m[0].length;
      comparedRaw = uncommented.slice(left.start, left.end).trim();
    } else {
      op = m[4];
      const right = extractRightOperand(masked, m.index + m[0].length);
      matchStart = m.index;
      matchEnd = right.end;
      comparedRaw = uncommented.slice(right.start, right.end).trim();
    }

    let depth = 0;
    let remainingGroups = countOpenGroupParens(masked, matchStart);
    let qIdx = -1;
    for (let i = matchEnd; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
      if (ch === "]" || ch === "}") {
        if (depth === 0) break;
        depth--;
        continue;
      }
      if (ch === ")") {
        if (depth > 0) { depth--; continue; }
        if (remainingGroups > 0) { remainingGroups--; continue; }
        break;
      }
      if (depth === 0) {
        if (ch === ";" || ch === "," || ch === ":") break;
        if (ch === "\n" && startsNewStatementAfterNewline(masked, i)) break;
        if (ch === "=" && masked[i + 1] === ">") break;
        if (ch === "=" && !/[=!<>]/.test(masked[i - 1] ?? "") && masked[i + 1] !== "=") break;
        if (isTernaryQuestion(masked, i)) { qIdx = i; break; }
      }
    }
    if (qIdx < 0) continue;

    let colonIdx = -1;
    depth = 0;
    let nestedQ = 0;
    for (let i = qIdx + 1; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
      if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) break;
        depth--;
        continue;
      }
      if (depth === 0) {
        if (isTernaryQuestion(masked, i)) { nestedQ++; continue; }
        if (ch === ":") {
          if (nestedQ > 0) { nestedQ--; continue; }
          colonIdx = i;
          break;
        }
        if (ch === ";") break;
      }
    }
    if (colonIdx < 0) continue;

    let falseEnd = masked.length;
    depth = 0;
    for (let i = colonIdx + 1; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "(" || ch === "[" || ch === "{") { depth++; continue; }
      if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) { falseEnd = i; break; }
        depth--;
        continue;
      }
      if (depth === 0) {
        if (ch === "," || ch === ";") { falseEnd = i; break; }
        if (ch === "\n" && startsNewStatementAfterNewline(masked, i)) { falseEnd = i; break; }
      }
    }

    const fullExpr = text.slice(matchStart, falseEnd).trim();
    if (rel === "lib/install/mine.mjs" && LEGACY_MINE_COPY_SLOT.test(fullExpr)) continue;

    const nonCodexStart = op.startsWith("!") ? qIdx + 1 : colonIdx + 1;
    const nonCodexEnd = op.startsWith("!") ? colonIdx : falseEnd;
    const maskedBranch = masked.slice(nonCodexStart, nonCodexEnd).trim();
    const rawBranch = uncommented.slice(nonCodexStart, nonCodexEnd).trim();
    if (isAllowedNonCodexBranch(maskedBranch, rawBranch, comparedRaw)) continue;

    findings.push(finding(
      id,
      rel,
      lineOf(text, matchStart),
      "GSKILLS_CHECK_HARNESS_TERNARY: binary codex harness ternary assumes every other harness uses the fallback branch; route through lib/install/harnesses.mjs instead",
    ));
  }
  return findings;
}

export function run(ctx) {
  const out = [];
  for (const rel of ctx.files) {
    if (!TARGET.test(rel) || rel === REGISTRY) continue;
    const text = ctx.text(rel);
    if (text == null) continue;
    out.push(...scanSource(text, rel));
  }
  return out;
}
