#!/usr/bin/env node
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareLibreOfficeSandbox } from "../../../lib/libreoffice-safe.mjs";
import {
  OoxmlZipError,
  assertSafeXml,
  decodeXml,
  escapeXml,
  parseXmlAttrs,
  readZip,
  unescapeXml,
  validateOoxmlPackage,
  writeZip,
  xmlTag,
} from "../../../lib/ooxml-zip.mjs";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  runSubprocess,
  schemaError,
  withTempDir,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

const SKILL = "spreadsheet-author";
const PREFIX = "XLSX";
export const CALC_ENGINE = "gskills-xlsx-eval/1.0";

const MAX_COL = 16384;
const MAX_ROW = 1048576;
const MAX_RANGE_CELLS = 100_000;
const MAX_EVAL_STEPS = 100_000;
const MAX_RANGE_CELL_VISITS = 2_000_000;
const DEFAULT_TOLERANCE = 1e-6;
const DEFAULT_RECALC_TIMEOUT_MS = 30_000;

export const EXCEL_ERRORS = new Set(["#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#NULL!"]);
const SEVERITIES = Object.freeze(["critical", "high", "medium", "low", "info"]);
const SEVERITY_RANK = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1, info: 0 });

const FORBIDDEN_FORMULA_RE = /(?:\b(?:WEBSERVICE|FILTERXML|RTD|REGISTER\.ID|CALL|SQL\.REQUEST)\s*\(|^\s*=\s*[A-Za-z0-9_.-]+\s*\|)/i;
const EXTERNAL_WORKBOOK_REF_RE = /\[[^\]]+\.xlsx?m?\]/i;

function stripDoubleQuotedStrings(expr) {
  const s = String(expr || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") {
      out += ch;
      i++;
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") { out += "''"; i += 2; continue; }
          out += "'";
          i++;
          break;
        }
        out += s[i++];
      }
    } else if (ch === '"') {
      out += '""';
      i++;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function classifyForbiddenFormula(rawFormula) {
  const expr = String(rawFormula || "").trim().replace(/^=+/, "");
  if (!expr) return null;
  const unquoted = stripDoubleQuotedStrings(expr);
  if (EXTERNAL_WORKBOOK_REF_RE.test(unquoted)) return "external_reference";
  if (FORBIDDEN_FORMULA_RE.test("=" + unquoted) || /\|/.test(unquoted)) return "forbidden_formula";
  return null;
}

function encodeOoxmlFormula(formula) {
  const s = String(formula || "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += s[i++];
      while (i < s.length) {
        if (s[i] === q) {
          if (s[i + 1] === q) { out += q + q; i += 2; continue; }
          out += s[i++];
          break;
        }
        out += s[i++];
      }
    } else if (/[A-Za-z0-9_.]/.test(ch)) {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_.]/.test(s[i])) i++;
      const tok = s.slice(start, i);
      let j = i;
      while (j < s.length && s[j] === " ") j++;
      if (tok.toUpperCase() === "CONCAT" && s[j] === "(") out += "_xlfn." + tok;
      else out += tok;
    } else {
      out += s[i++];
    }
  }
  return out;
}

function escapeOoxmlString(s) {
  return String(s).replace(/_x([0-9a-fA-F]{4})_/g, "_x005F_x$1_");
}

function unescapeOoxmlString(s) {
  return String(s).replace(/_x([0-9a-fA-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function normalizeSciExp(s) {
  return String(s).replace(/([0-9])E([+-])0+([1-9][0-9]*)\b/gi, "$1E$2$3");
}
const MACRO_PART_RE = /(?:^|\/)(?:vbaProject\.bin|vbaData\.xml|.*\.bin)$/i;
const PRINTER_SETTINGS_BIN_RE = /^xl\/printerSettings\/printerSettings[^/]*\.bin$/i;
const EXTERNAL_PART_RE = /(?:^|\/)(?:xl\/externalLinks\/|xl\/connections\.xml$|xl\/queryTables\/)/i;
const SHEET_NAME_BAD_RE = /[\\/?*\[\]:]/;

// ---------------------------------------------------------------------------
// Cell reference & column utilities
// ---------------------------------------------------------------------------

export function colToIndex(colStr) {
  const s = String(colStr || "").toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(s)) return null;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    n = n * 26 + (s.charCodeAt(i) - 64);
  }
  return n >= 1 && n <= MAX_COL ? n : null;
}

export function indexToCol(index) {
  if (!Number.isInteger(index) || index < 1 || index > MAX_COL) {
    throw new RangeError("Column index out of range: " + index);
  }
  let n = index;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function parseA1(ref) {
  const m = /^(\$)?([A-Za-z]{1,3})(\$)?([1-9][0-9]{0,6})$/.exec(String(ref || "").trim());
  if (!m) return null;
  const col = colToIndex(m[2]);
  const row = Number(m[4]);
  if (!col || !Number.isInteger(row) || row < 1 || row > MAX_ROW) return null;
  return {
    col,
    row,
    colAbs: Boolean(m[1]),
    rowAbs: Boolean(m[3]),
    ref: indexToCol(col) + row,
  };
}

export function parseQualifiedCell(raw, defaultSheet) {
  const s = String(raw || "").trim();
  const bang = findUnquotedBang(s);
  if (bang < 0) {
    const p = parseA1(s);
    return p ? { sheet: defaultSheet, ...p } : null;
  }
  let sheetPart = s.slice(0, bang).trim();
  if (sheetPart.startsWith("'") && sheetPart.endsWith("'") && sheetPart.length >= 2) {
    sheetPart = sheetPart.slice(1, -1).replace(/''/g, "'");
  }
  const p = parseA1(s.slice(bang + 1));
  return p && sheetPart ? { sheet: sheetPart, ...p } : null;
}

function findUnquotedBang(s) {
  let inQ = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "'") {
      if (inQ && s[i + 1] === "'") { i++; continue; }
      inQ = !inQ;
    } else if (s[i] === "!" && !inQ) {
      return i;
    }
  }
  return -1;
}

function sheetKey(name) {
  return String(name ?? "").toLowerCase();
}

function cellKey(sheet, ref) {
  return sheetKey(sheet) + "!" + ref.toUpperCase();
}

// ---------------------------------------------------------------------------
// Formula Lexer, Recursive-Descent Parser & Transitive Evaluator
// ---------------------------------------------------------------------------

function tokenizeFormula(formula) {
  const src = String(formula || "").trim().replace(/^=/, "");
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }

    // String literal
    if (ch === '"') {
      let j = i + 1;
      let val = "";
      let closed = false;
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { val += '"'; j += 2; continue; }
          closed = true;
          j++;
          break;
        }
        val += src[j++];
      }
      if (!closed) return { error: "unterminated_string" };
      tokens.push({ type: "string", value: val });
      i = j;
      continue;
    }

    // Quoted sheet ref: 'Sheet Name'!A1
    if (ch === "'") {
      let j = i + 1;
      let name = "";
      let closed = false;
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") { name += "'"; j += 2; continue; }
          closed = true;
          j++;
          break;
        }
        name += src[j++];
      }
      if (!closed || src[j] !== "!") return { error: "invalid_quoted_sheet" };
      j++; // skip !
      const m = /^(\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6})/.exec(src.slice(j));
      if (!m) return { error: "invalid_cell_after_sheet" };
      tokens.push({ type: "ref", sheet: name, rawRef: m[1] });
      i = j + m[1].length;
      continue;
    }

    // Excel error literal
    if (ch === "#") {
      const m = /^(#DIV\/0!|#VALUE!|#REF!|#NAME\?|#NUM!|#N\/A|#NULL!)/i.exec(src.slice(i));
      if (!m) return { error: "unknown_error_literal" };
      tokens.push({ type: "error", value: m[1].toUpperCase() });
      i += m[1].length;
      continue;
    }

    // Number
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
      const m = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(src.slice(i));
      if (!m) return { error: "invalid_number" };
      let val = Number(m[0]);
      i += m[0].length;
      if (src[i] === "%") {
        val /= 100;
        i++;
      }
      tokens.push({ type: "number", value: val });
      continue;
    }

    // Two-char comparison operators
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>") {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }

    // Single-char operators & punctuation
    if ("+-*/^&=<>(),:".includes(ch)) {
      tokens.push({ type: ch === "(" || ch === ")" || ch === "," || ch === ":" ? ch : "op", value: ch });
      i++;
      continue;
    }

    // Sheet!Ref, Ref, Boolean, or Function identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const sheetMatch = /^([A-Za-z_][A-Za-z0-9_. ]*)!(\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6})/.exec(src.slice(i));
      if (sheetMatch) {
        tokens.push({ type: "ref", sheet: sheetMatch[1].trim(), rawRef: sheetMatch[2] });
        i += sheetMatch[0].length;
        continue;
      }
      const idMatch = /^\$?[A-Za-z_][A-Za-z0-9_.$]*/.exec(src.slice(i));
      if (!idMatch) return { error: "unexpected_token" };
      const word = idMatch[0];
      i += word.length;
      const upper = word.toUpperCase();
      if (src[i] === "(" && !word.includes("$")) {
        tokens.push({ type: "ident", value: upper });
      } else if (upper === "TRUE" || upper === "FALSE") {
        tokens.push({ type: "boolean", value: upper === "TRUE" });
      } else {
        const parsed = parseA1(word);
        if (parsed) {
          tokens.push({ type: "ref", sheet: null, rawRef: word });
        } else {
          tokens.push({ type: "name", value: word });
        }
      }
      continue;
    }

    return { error: "unexpected_char:" + ch };
  }
  return { tokens };
}

export function parseFormulaAst(formula) {
  const cleaned = String(formula || "").trim().replace(/^=/, "");
  if (!cleaned) return { ok: false, error: "empty_formula" };
  const bad = classifyForbiddenFormula(cleaned);
  if (bad) return { ok: false, error: bad };

  const lex = tokenizeFormula(cleaned);
  if (lex.error) return { ok: false, error: lex.error };
  const toks = lex.tokens;
  let pos = 0;
  const peek = () => toks[pos] || null;
  const consume = () => toks[pos++];

  function parseExpr() { return parseCompare(); }

  function parseCompare() {
    let left = parseConcat();
    while (peek() && peek().type === "op" && ["=", "<>", "<", "<=", ">", ">="].includes(peek().value)) {
      const op = consume().value;
      left = { type: "binary", op, left, right: parseConcat() };
    }
    return left;
  }

  function parseConcat() {
    let left = parseAddSub();
    while (peek() && peek().type === "op" && peek().value === "&") {
      const op = consume().value;
      left = { type: "binary", op, left, right: parseAddSub() };
    }
    return left;
  }

  function parseAddSub() {
    let left = parseMulDiv();
    while (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      left = { type: "binary", op, left, right: parseMulDiv() };
    }
    return left;
  }

  function parseMulDiv() {
    let left = parsePow();
    while (peek() && peek().type === "op" && (peek().value === "*" || peek().value === "/")) {
      const op = consume().value;
      left = { type: "binary", op, left, right: parsePow() };
    }
    return left;
  }

  function parsePow() {
    let left = parseUnary();
    while (peek() && peek().type === "op" && peek().value === "^") {
      const op = consume().value;
      left = { type: "binary", op, left, right: parseUnary() };
    }
    return left;
  }

  function parseUnary() {
    if (peek() && peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      return { type: "unary", op, arg: parseUnary() };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error("unexpected_eof");
    if (t.type === "number" || t.type === "string" || t.type === "boolean" || t.type === "error") {
      consume();
      return t;
    }
    if (t.type === "(") {
      consume();
      const expr = parseExpr();
      if (!peek() || peek().type !== ")") throw new Error("missing_rparen");
      consume();
      return expr;
    }
    if (t.type === "ident") {
      const fn = consume().value;
      if (!peek() || peek().type !== "(") throw new Error("expected_lparen");
      consume();
      const args = [];
      if (peek() && peek().type !== ")") {
        while (true) {
          args.push(parseExpr());
          if (peek() && peek().type === ",") { consume(); continue; }
          break;
        }
      }
      if (!peek() || peek().type !== ")") throw new Error("missing_rparen");
      consume();
      return { type: "call", fn, args };
    }
    if (t.type === "ref") {
      const start = consume();
      const p1 = parseA1(start.rawRef);
      if (!p1) throw new Error("invalid_ref");
      if (peek() && peek().type === ":") {
        consume();
        const end = consume();
        if (!end || end.type !== "ref") throw new Error("invalid_range_end");
        const p2 = parseA1(end.rawRef);
        if (!p2) throw new Error("invalid_range_end");
        if (end.sheet && start.sheet && end.sheet !== start.sheet) throw new Error("cross_sheet_range");
        return {
          type: "range",
          sheet: start.sheet || end.sheet || null,
          start: p1,
          end: p2,
        };
      }
      return { type: "cell", sheet: start.sheet, ref: p1.ref, col: p1.col, row: p1.row };
    }
    if (t.type === "name") {
      consume();
      return { type: "name", value: t.value };
    }
    throw new Error("unexpected_token:" + t.type);
  }

  try {
    const ast = parseExpr();
    if (pos !== toks.length) return { ok: false, error: "trailing_tokens" };
    return { ok: true, ast };
  } catch (err) {
    return { ok: false, error: err?.message || "parse_error" };
  }
}

const SUPPORTED_FUNCTIONS = new Set([
  "SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA",
  "IF", "AND", "OR", "NOT",
  "ABS", "ROUND", "ROUNDUP", "ROUNDDOWN", "INT", "MOD", "POWER", "SQRT",
  "SUMIF", "COUNTIF", "IFERROR", "ISBLANK", "ISNUMBER", "ISERROR",
  "NPV", "PMT", "VLOOKUP", "INDEX", "MATCH",
  "LEN", "CONCAT", "CONCATENATE", "UPPER", "LOWER", "TRIM",
]);

function isErrVal(v) {
  return v && typeof v === "object" && v.__excelError;
}

function errVal(code) {
  return { __excelError: true, code };
}

function toNum(v) {
  if (isErrVal(v)) return v;
  if (v === null || v === undefined) return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : errVal("#NUM!");
  const s = String(v).trim();
  if (s === "") return errVal("#VALUE!");
  const n = Number(s);
  return Number.isFinite(n) ? n : errVal("#VALUE!");
}

function toBool(v) {
  if (isErrVal(v)) return v;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (v === null || v === undefined || v === "") return false;
  if (typeof v === "string") {
    const u = v.trim().toUpperCase();
    if (u === "TRUE") return true;
    if (u === "FALSE") return false;
  }
  return errVal("#VALUE!");
}

function formatExcelNumber(v) {
  if (!Number.isFinite(v)) return String(v);
  if (Object.is(v, -0) || v === 0) return "0";
  const norm = Number(v.toPrecision(15));
  if (Math.abs(norm) >= 1e15) {
    const [m, e] = norm.toExponential(14).split("e");
    const mant = m.replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
    return mant + "E" + e;
  }
  const s = String(norm);
  return s.includes("e") ? s.replace("e", "E") : s;
}

function toStr(v) {
  if (isErrVal(v)) return v;
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return formatExcelNumber(v);
  return String(v);
}

function hasWildcardSyntax(pattern) {
  return /[*?]|~[*?~]/.test(pattern);
}

function parseWildcardTokens(pattern) {
  const tokens = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "~" && i + 1 < pattern.length && (pattern[i + 1] === "*" || pattern[i + 1] === "?" || pattern[i + 1] === "~")) {
      tokens.push({ kind: "lit", ch: pattern[++i].toLowerCase() });
    } else if (ch === "*") {
      if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "star") {
        tokens.push({ kind: "star" });
      }
    } else if (ch === "?") {
      tokens.push({ kind: "any" });
    } else {
      tokens.push({ kind: "lit", ch: ch.toLowerCase() });
    }
  }
  return tokens;
}

function matchWildcard(text, pattern) {
  const s = text.toLowerCase();
  const toks = parseWildcardTokens(pattern);
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < s.length) {
    if (pi < toks.length && (toks[pi].kind === "any" || (toks[pi].kind === "lit" && toks[pi].ch === s[si]))) {
      si++;
      pi++;
    } else if (pi < toks.length && toks[pi].kind === "star") {
      starPi = pi++;
      starSi = si;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      si = ++starSi;
    } else {
      return false;
    }
  }
  while (pi < toks.length && toks[pi].kind === "star") pi++;
  return pi === toks.length;
}

function excelNumCmp(a, b) {
  if (a === b) return 0;
  const na = a === 0 ? 0 : Number(a.toPrecision(15));
  const nb = b === 0 ? 0 : Number(b.toPrecision(15));
  return na === nb ? 0 : na < nb ? -1 : 1;
}

function matchCriteria(val, criteria) {
  if (isErrVal(val)) {
    if (isErrVal(criteria)) return val.code === criteria.code;
    if (typeof criteria === "string") {
      const m = /^(=|<>)(.*)$/.exec(criteria);
      const op = m ? m[1] : "=";
      const token = (m ? m[2] : criteria).trim().toUpperCase();
      if (EXCEL_ERRORS.has(token)) return op === "=" ? val.code === token : val.code !== token;
      if (op === "<>") return true;
    }
    return false;
  }
  if (isErrVal(criteria)) return false;
  if (criteria === null || criteria === undefined) {
    return typeof val === "number" && excelNumCmp(val, 0) === 0;
  }
  if (typeof criteria === "number") {
    return typeof val === "number" && excelNumCmp(val, criteria) === 0;
  }
  if (typeof criteria === "boolean") {
    return typeof val === "boolean" && val === criteria;
  }
  const s = String(criteria ?? "");
  const m = /^(<>|<=|>=|<|>|=)(.*)$/.exec(s);
  if (m) {
    const op = m[1];
    const rhsRaw = m[2];
    const rhsNum = Number(rhsRaw);
    const isNum = rhsRaw.trim() !== "" && Number.isFinite(rhsNum);
    if (isNum) {
      if (typeof val !== "number") return op === "<>";
      const c = excelNumCmp(val, rhsNum);
      if (op === "=") return c === 0;
      if (op === "<>") return c !== 0;
      if (op === "<") return c < 0;
      if (op === "<=") return c <= 0;
      if (op === ">") return c > 0;
      if (op === ">=") return c >= 0;
    }
    if ((op === "=" || op === "<>") && hasWildcardSyntax(rhsRaw)) {
      const matched = typeof val === "string" && matchWildcard(val, rhsRaw);
      return op === "=" ? matched : !matched;
    }
    const lv = String(val ?? "").toLowerCase();
    const rv = rhsRaw.toLowerCase();
    if (op === "=") return lv === rv;
    if (op === "<>") return lv !== rv;
    if (op === "<") return lv < rv;
    if (op === "<=") return lv <= rv;
    if (op === ">") return lv > rv;
    if (op === ">=") return lv >= rv;
  }
  if (hasWildcardSyntax(s)) {
    return typeof val === "string" && matchWildcard(val, s);
  }
  if (typeof val === "number" && s.trim() !== "" && Number.isFinite(Number(s))) {
    return excelNumCmp(val, Number(s)) === 0;
  }
  return String(val ?? "").toLowerCase() === s.toLowerCase();
}

function expandRange(node, defaultSheet) {
  const sheet = node.sheet || defaultSheet;
  const c1 = Math.min(node.start.col, node.end.col);
  const c2 = Math.max(node.start.col, node.end.col);
  const r1 = Math.min(node.start.row, node.end.row);
  const r2 = Math.max(node.start.row, node.end.row);
  const count = (c2 - c1 + 1) * (r2 - r1 + 1);
  if (count > MAX_RANGE_CELLS) {
    return { error: "range_too_large" };
  }
  const cells = [];
  const rows = [];
  for (let r = r1; r <= r2; r++) {
    const rowArr = [];
    for (let c = c1; c <= c2; c++) {
      const ref = indexToCol(c) + r;
      cells.push({ sheet, ref, col: c, row: r });
      rowArr.push({ sheet, ref, col: c, row: r });
    }
    rows.push(rowArr);
  }
  return { sheet, cells, rows, width: c2 - c1 + 1, height: r2 - r1 + 1 };
}

function collectAstDeps(ast, defaultSheet, outDeps, outIssues) {
  if (!ast) return;
  switch (ast.type) {
    case "cell": {
      const sheet = ast.sheet || defaultSheet;
      outDeps.push({ sheet, ref: ast.ref });
      return;
    }
    case "range": {
      const sheet = ast.sheet || defaultSheet;
      const c1 = Math.min(ast.start.col, ast.end.col);
      const c2 = Math.max(ast.start.col, ast.end.col);
      const r1 = Math.min(ast.start.row, ast.end.row);
      const r2 = Math.max(ast.start.row, ast.end.row);
      if ((c2 - c1 + 1) * (r2 - r1 + 1) > MAX_RANGE_CELLS) {
        outIssues.push("range_too_large");
        return;
      }
      outDeps.push({ sheet, ref: ast.start.ref + ":" + ast.end.ref });
      return;
    }
    case "unary":
      collectAstDeps(ast.arg, defaultSheet, outDeps, outIssues);
      return;
    case "binary":
      collectAstDeps(ast.left, defaultSheet, outDeps, outIssues);
      collectAstDeps(ast.right, defaultSheet, outDeps, outIssues);
      return;
    case "call": {
      const normFn = ast.fn.startsWith("_XLFN.") ? ast.fn.slice(6) : ast.fn;
      if (!SUPPORTED_FUNCTIONS.has(normFn)) outIssues.push("unsupported_function:" + ast.fn);
      for (const a of ast.args) collectAstDeps(a, defaultSheet, outDeps, outIssues);
      return;
    }
    case "name":
      outIssues.push("unsupported_name:" + ast.value);
      return;
    default:
      return;
  }
}

export function evaluateWorkbook(workbook) {
  const sheetMap = new Map();
  for (const s of workbook.sheets) {
    sheetMap.set(sheetKey(s.name), s);
  }

  // Parse all formula ASTs and collect static deps + broken-sheet / unsupported checks
  const formulaInfo = new Map(); // key -> { sheet, ref, formula, ast, deps, parseError, unsupportedReason, brokenRefs }
  for (const s of workbook.sheets) {
    for (const [ref, cell] of s.cells.entries()) {
      if (!cell.formula) continue;
      const key = cellKey(s.name, ref);
      const parsed = parseFormulaAst(cell.formula);
      if (!parsed.ok) {
        formulaInfo.set(key, {
          sheet: s.name,
          ref,
          formula: cell.formula,
          ast: null,
          deps: [],
          parseError: parsed.error,
          unsupportedReason: parsed.error,
          brokenRefs: [],
        });
        continue;
      }
      const deps = [];
      const issues = [];
      collectAstDeps(parsed.ast, s.name, deps, issues);
      const brokenRefs = [];
      for (const d of deps) {
        if (!sheetMap.has(sheetKey(d.sheet))) {
          brokenRefs.push(d.sheet + "!" + d.ref);
        }
      }
      formulaInfo.set(key, {
        sheet: s.name,
        ref,
        formula: cell.formula,
        ast: parsed.ast,
        deps,
        parseError: null,
        unsupportedReason: issues.length > 0 ? issues[0] : null,
        brokenRefs: [...new Set(brokenRefs)],
      });
    }
  }

  // Memoized evaluator with cycle detection and work bound
  const evalResults = new Map(); // key -> { evaluated, value, error, reason, circular }
  const visiting = new Set();
  const cycles = new Set();
  let steps = 0;
  let rangeCellVisits = 0;
  const rangeCache = new Map();

  function evalCell(sheet, ref) {
    const s = sheetMap.get(sheetKey(sheet));
    if (!s) return { evaluated: true, value: errVal("#REF!") };
    const normRef = ref.toUpperCase();
    const key = cellKey(s.name, normRef);
    const displayKey = s.name + "!" + normRef;
    const cell = s.cells.get(normRef);
    if (!cell) return { evaluated: true, value: null };
    if (!cell.formula) {
      if (cell.type === "e") {
        return { evaluated: true, value: errVal(String(cell.value)) };
      }
      return { evaluated: true, value: cell.value ?? null };
    }
    if (evalResults.has(key)) return evalResults.get(key);
    if (visiting.has(key)) {
      cycles.add(displayKey);
      return { evaluated: true, value: errVal("#REF!"), circular: true };
    }
    if (visiting.size > 512) {
      return { evaluated: false, value: undefined, reason: "eval_depth_limit_exceeded" };
    }
    if (++steps > MAX_EVAL_STEPS) {
      const res = { evaluated: false, value: undefined, reason: "eval_step_limit_exceeded" };
      evalResults.set(key, res);
      return res;
    }

    const info = formulaInfo.get(key);
    if (!info || info.parseError) {
      const res = { evaluated: false, value: undefined, reason: info?.parseError || "parse_error" };
      evalResults.set(key, res);
      return res;
    }
    if (info.unsupportedReason) {
      const res = { evaluated: false, value: undefined, reason: info.unsupportedReason };
      evalResults.set(key, res);
      return res;
    }

    visiting.add(key);
    let out;
    try {
      const val = evalNode(info.ast, s.name);
      if (val && val.__unverified) {
        out = { evaluated: false, value: undefined, reason: val.reason };
      } else if (cycles.has(displayKey)) {
        out = { evaluated: true, value: errVal("#REF!"), circular: true };
      } else {
        out = { evaluated: true, value: val === null || val === undefined ? 0 : val };
      }
    } finally {
      visiting.delete(key);
    }
    evalResults.set(key, out);
    return out;
  }

  function unverified(reason) {
    return { __unverified: true, reason };
  }

  function asRangeNode(node) {
    if (!node) return null;
    if (node.type === "range") return node;
    if (node.type === "cell") {
      const p = parseA1(node.ref);
      if (!p) return null;
      return { type: "range", sheet: node.sheet, start: p, end: p };
    }
    return null;
  }

  function evalRangeValues(node, currentSheet) {
    const rngNode = asRangeNode(node);
    if (!rngNode) return errVal("#VALUE!");
    const sheet = rngNode.sheet || currentSheet;
    const sk = sheetKey(sheet);
    const c1 = Math.min(rngNode.start.col, rngNode.end.col);
    const c2 = Math.max(rngNode.start.col, rngNode.end.col);
    const r1 = Math.min(rngNode.start.row, rngNode.end.row);
    const r2 = Math.max(rngNode.start.row, rngNode.end.row);
    const cacheKey = sk + "!" + c1 + ":" + r1 + ":" + c2 + ":" + r2;
    let overlapsVisiting = false;
    for (const vk of visiting) {
      const bang = vk.indexOf("!");
      if (bang > 0 && vk.slice(0, bang) === sk) {
        const vp = parseA1(vk.slice(bang + 1));
        if (vp && vp.col >= c1 && vp.col <= c2 && vp.row >= r1 && vp.row <= r2) {
          overlapsVisiting = true;
          break;
        }
      }
    }
    const cellCount = (c2 - c1 + 1) * (r2 - r1 + 1);
    if (cellCount > MAX_RANGE_CELLS) return unverified("range_too_large");
    rangeCellVisits += cellCount;
    if (rangeCellVisits > MAX_RANGE_CELL_VISITS) {
      return unverified("eval_range_budget_exceeded");
    }
    if (!overlapsVisiting && rangeCache.has(cacheKey)) return rangeCache.get(cacheKey);
    const exp = expandRange(rngNode, currentSheet);
    if (exp.error) return unverified(exp.error);
    const targetSheet = sheetMap.get(sheetKey(exp.sheet));
    if (!targetSheet) return errVal("#REF!");
    const flat = [];
    const matrix = [];
    let hasCircular = false;
    for (const row of exp.rows) {
      const rowVals = [];
      for (const c of row) {
        const r = evalCell(targetSheet.name, c.ref);
        if (!r.evaluated) return unverified(r.reason);
        if (r.circular) hasCircular = true;
        flat.push(r.value);
        rowVals.push(r.value);
      }
      matrix.push(rowVals);
    }
    const out = { flat, matrix, width: exp.width, height: exp.height };
    if (!hasCircular && !overlapsVisiting) rangeCache.set(cacheKey, out);
    return out;
  }

  function evalNode(node, currentSheet) {
    switch (node.type) {
      case "number":
      case "string":
      case "boolean":
        return node.value;
      case "error":
        return errVal(node.value);
      case "cell": {
        const r = evalCell(node.sheet || currentSheet, node.ref);
        return r.evaluated ? r.value : unverified(r.reason);
      }
      case "range":
        return errVal("#VALUE!");
      case "name":
        return unverified("unsupported_name:" + node.value);
      case "unary": {
        const v = evalNode(node.arg, currentSheet);
        if (v && v.__unverified) return v;
        const n = toNum(v);
        if (isErrVal(n)) return n;
        return node.op === "-" ? -n : n;
      }
      case "binary": {
        const lv = evalNode(node.left, currentSheet);
        if (lv && lv.__unverified) return lv;
        if (isErrVal(lv)) return lv;
        const rv = evalNode(node.right, currentSheet);
        if (rv && rv.__unverified) return rv;
        if (isErrVal(rv)) return rv;

        if (node.op === "&") return toStr(lv) + toStr(rv);
        if (["=", "<>", "<", "<=", ">", ">="].includes(node.op)) {
          const cmp = compareExcel(lv, rv);
          if (node.op === "=") return cmp === 0;
          if (node.op === "<>") return cmp !== 0;
          if (node.op === "<") return cmp < 0;
          if (node.op === "<=") return cmp <= 0;
          if (node.op === ">") return cmp > 0;
          if (node.op === ">=") return cmp >= 0;
        }
        const ln = toNum(lv);
        if (isErrVal(ln)) return ln;
        const rn = toNum(rv);
        if (isErrVal(rn)) return rn;
        if (node.op === "+") { const r = ln + rn; return Number.isFinite(r) ? r : errVal("#NUM!"); }
        if (node.op === "-") { const r = ln - rn; return Number.isFinite(r) ? r : errVal("#NUM!"); }
        if (node.op === "*") { const r = ln * rn; return Number.isFinite(r) ? r : errVal("#NUM!"); }
        if (node.op === "/") {
          if (rn === 0) return errVal("#DIV/0!");
          const r = ln / rn;
          return Number.isFinite(r) ? r : errVal("#NUM!");
        }
        if (node.op === "^") {
          const p = Math.pow(ln, rn);
          return Number.isFinite(p) ? p : errVal("#NUM!");
        }
        return errVal("#VALUE!");
      }
      case "call":
        return evalCall(node.fn, node.args, currentSheet);
      default:
        return unverified("unsupported_node");
    }
  }

  function compareExcel(a, b) {
    const aBlank = a === null || a === undefined;
    const bBlank = b === null || b === undefined;
    if (aBlank && bBlank) return 0;
    const la = aBlank ? (typeof b === "number" ? 0 : typeof b === "boolean" ? false : "") : a;
    const rb = bBlank ? (typeof a === "number" ? 0 : typeof a === "boolean" ? false : "") : b;
    if (typeof la === "number" && typeof rb === "number") {
      return excelNumCmp(la, rb);
    }
    if (typeof la === "string" && typeof rb === "string") {
      const s1 = la.toLowerCase();
      const s2 = rb.toLowerCase();
      return s1 < s2 ? -1 : s1 > s2 ? 1 : 0;
    }
    if (typeof la === "boolean" && typeof rb === "boolean") {
      return la === rb ? 0 : la ? 1 : -1;
    }
    const rank = (x) => (typeof x === "number" ? 0 : typeof x === "string" ? 1 : 2);
    return rank(la) - rank(rb);
  }

  function isRefLikeArg(node, currentSheet) {
    if (!node) return false;
    if (node.type === "cell" || node.type === "range") return true;
    if (node.type === "call") {
      const fn = node.fn.startsWith("_XLFN.") ? node.fn.slice(6) : node.fn;
      if (fn === "INDEX") return true;
      if (fn === "IF" && node.args.length >= 2) {
        const cond = evalNode(node.args[0], currentSheet);
        if (cond && !cond.__unverified && !isErrVal(cond)) {
          const b = toBool(cond);
          if (!isErrVal(b)) return b ? isRefLikeArg(node.args[1], currentSheet) : (node.args[2] ? isRefLikeArg(node.args[2], currentSheet) : false);
        }
      }
    }
    return false;
  }

  function collectScalarOrRangeArgs(args, currentSheet) {
    const values = [];
    for (const a of args) {
      if (a.type === "range") {
        const rv = evalRangeValues(a, currentSheet);
        if (rv && rv.__unverified) return rv;
        if (isErrVal(rv)) return rv;
        for (const v of rv.flat) values.push({ value: v, fromRef: true });
      } else {
        const v = evalNode(a, currentSheet);
        if (v && v.__unverified) return v;
        values.push({ value: v, fromRef: isRefLikeArg(a, currentSheet) });
      }
    }
    return values;
  }

  function evalCall(rawFn, args, currentSheet) {
    const fn = rawFn.startsWith("_XLFN.") ? rawFn.slice(6) : rawFn;
    if (!SUPPORTED_FUNCTIONS.has(fn)) return unverified("unsupported_function:" + rawFn);

    if (fn === "IF") {
      if (args.length < 2 || args.length > 3) return errVal("#VALUE!");
      const cond = evalNode(args[0], currentSheet);
      if (cond && cond.__unverified) return cond;
      const b = toBool(cond);
      if (isErrVal(b)) return b;
      if (b) return evalNode(args[1], currentSheet);
      return args.length === 3 ? evalNode(args[2], currentSheet) : false;
    }

    if (fn === "IFERROR") {
      if (args.length !== 2) return errVal("#VALUE!");
      const v = evalNode(args[0], currentSheet);
      if (v && v.__unverified) return v;
      return isErrVal(v) ? evalNode(args[1], currentSheet) : v;
    }

    if (fn === "ISERROR" || fn === "ISBLANK" || fn === "ISNUMBER") {
      if (args.length !== 1) return errVal("#VALUE!");
      const v = evalNode(args[0], currentSheet);
      if (v && v.__unverified) return v;
      if (fn === "ISERROR") return isErrVal(v);
      if (fn === "ISBLANK") return v === null || v === undefined;
      return typeof v === "number" && Number.isFinite(v);
    }

    if (fn === "SUM" || fn === "AVERAGE" || fn === "MIN" || fn === "MAX" || fn === "COUNT" || fn === "COUNTA") {
      const items = collectScalarOrRangeArgs(args, currentSheet);
      if (items && items.__unverified) return items;
      if (isErrVal(items)) return items;
      if (fn === "COUNTA") {
        return items.filter((x) => x.value !== null && x.value !== undefined).length;
      }
      const nums = [];
      for (const item of items) {
        if (isErrVal(item.value)) {
          if (fn === "COUNT") continue;
          return item.value;
        }
        if (typeof item.value === "number") {
          nums.push(item.value);
        } else if (!item.fromRef && item.value !== null && item.value !== undefined) {
          if (fn === "COUNT") {
            const raw = typeof item.value === "string" ? item.value.trim() : item.value;
            if (raw !== "") {
              const n = Number(raw);
              if (Number.isFinite(n)) nums.push(n);
            }
          } else {
            if (typeof item.value === "string" && item.value.trim() === "") return errVal("#VALUE!");
            const n = toNum(item.value);
            if (isErrVal(n)) return n;
            nums.push(n);
          }
        }
      }
      if (fn === "COUNT") return nums.length;
      if (fn === "SUM") {
        const total = nums.reduce((a, b) => a + b, 0);
        return Number.isFinite(total) ? total : errVal("#NUM!");
      }
      if (fn === "AVERAGE") {
        if (nums.length === 0) return errVal("#DIV/0!");
        const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
        return Number.isFinite(avg) ? avg : errVal("#NUM!");
      }
      if (fn === "MIN") return nums.length === 0 ? 0 : Math.min(...nums);
      if (fn === "MAX") return nums.length === 0 ? 0 : Math.max(...nums);
    }

    if (fn === "AND" || fn === "OR") {
      const items = collectScalarOrRangeArgs(args, currentSheet);
      if (items && items.__unverified) return items;
      if (isErrVal(items)) return items;
      const bools = [];
      for (const item of items) {
        if (isErrVal(item.value)) return item.value;
        if (item.fromRef && (item.value === null || item.value === undefined || typeof item.value === "string")) continue;
        const b = toBool(item.value);
        if (isErrVal(b)) return b;
        bools.push(b);
      }
      if (bools.length === 0) return errVal("#VALUE!");
      return fn === "AND" ? bools.every(Boolean) : bools.some(Boolean);
    }

    if (fn === "NOT") {
      if (args.length !== 1) return errVal("#VALUE!");
      const v = evalNode(args[0], currentSheet);
      if (v && v.__unverified) return v;
      const b = toBool(v);
      return isErrVal(b) ? b : !b;
    }

    if (fn === "SUMIF" || fn === "COUNTIF") {
      if (fn === "COUNTIF" ? args.length !== 2 : (args.length < 2 || args.length > 3)) return errVal("#VALUE!");
      const critNode = asRangeNode(args[0]);
      if (!critNode) return errVal("#VALUE!");
      const critRange = evalRangeValues(critNode, currentSheet);
      if (critRange.__unverified) return critRange;
      if (isErrVal(critRange)) return critRange;
      const crit = evalNode(args[1], currentSheet);
      if (crit && crit.__unverified) return crit;
      if (isErrVal(crit)) return crit;
      if (fn === "COUNTIF") {
        let count = 0;
        for (const v of critRange.flat) if (matchCriteria(v, crit)) count++;
        return count;
      }
      let sumRange = critRange;
      if (args[2]) {
        const sumBase = asRangeNode(args[2]);
        if (!sumBase) return errVal("#VALUE!");
        const cStart = Math.min(sumBase.start.col, sumBase.end.col);
        const rStart = Math.min(sumBase.start.row, sumBase.end.row);
        const cEnd = cStart + critRange.width - 1;
        const rEnd = rStart + critRange.height - 1;
        if (cEnd > MAX_COL || rEnd > MAX_ROW) return errVal("#REF!");
        const effSumNode = {
          type: "range",
          sheet: sumBase.sheet,
          start: { col: cStart, row: rStart, ref: indexToCol(cStart) + rStart },
          end: { col: cEnd, row: rEnd, ref: indexToCol(cEnd) + rEnd },
        };
        sumRange = evalRangeValues(effSumNode, currentSheet);
        if (sumRange.__unverified) return sumRange;
        if (isErrVal(sumRange)) return sumRange;
      }
      let total = 0;
      for (let i = 0; i < critRange.flat.length; i++) {
        if (matchCriteria(critRange.flat[i], crit)) {
          const sv = sumRange.flat[i];
          if (isErrVal(sv)) return sv;
          if (typeof sv === "number") total += sv;
        }
      }
      return Number.isFinite(total) ? total : errVal("#NUM!");
    }

    if (fn === "VLOOKUP") {
      if (args.length < 3 || args.length > 4) return errVal("#VALUE!");
      const needle = evalNode(args[0], currentSheet);
      if (needle && needle.__unverified) return needle;
      if (isErrVal(needle)) return needle;
      const tblNode = asRangeNode(args[1]);
      if (!tblNode) return errVal("#VALUE!");
      const table = evalRangeValues(tblNode, currentSheet);
      if (table.__unverified) return table;
      if (isErrVal(table)) return table;
      const rawColIdx = evalNode(args[2], currentSheet);
      if (rawColIdx && rawColIdx.__unverified) return rawColIdx;
      const colIdx = toNum(rawColIdx);
      if (isErrVal(colIdx)) return colIdx;
      const ci = Math.trunc(colIdx);
      if (ci < 1) return errVal("#VALUE!");
      if (ci > table.width) return errVal("#REF!");
      const rawApprox = args[3] ? evalNode(args[3], currentSheet) : true;
      if (rawApprox && rawApprox.__unverified) return rawApprox;
      const approx = toBool(rawApprox);
      if (isErrVal(approx)) return approx;
      if (!approx) {
        const useWildcard = typeof needle === "string" && hasWildcardSyntax(needle);
        for (const row of table.matrix) {
          const hit = useWildcard
            ? (typeof row[0] === "string" && matchWildcard(row[0], needle))
            : (compareExcel(row[0], needle) === 0);
          if (hit) return row[ci - 1] ?? null;
        }
        return errVal("#N/A");
      }
      let matched = false;
      let best = null;
      for (const row of table.matrix) {
        if (compareExcel(row[0], needle) <= 0) {
          matched = true;
          best = row[ci - 1] ?? null;
        } else {
          break;
        }
      }
      return matched ? best : errVal("#N/A");
    }

    if (fn === "INDEX") {
      if (args.length < 2 || args.length > 3) return errVal("#VALUE!");
      const idxNode = asRangeNode(args[0]);
      if (!idxNode) return errVal("#VALUE!");
      const tbl = evalRangeValues(idxNode, currentSheet);
      if (tbl.__unverified) return tbl;
      if (isErrVal(tbl)) return tbl;
      const rawR = evalNode(args[1], currentSheet);
      if (rawR && rawR.__unverified) return rawR;
      const r = toNum(rawR);
      if (isErrVal(r)) return r;
      let ri;
      let ci;
      if (args.length === 2 && tbl.height === 1) {
        ri = 1;
        ci = Math.trunc(r);
      } else {
        const rawC = args[2] ? evalNode(args[2], currentSheet) : 1;
        if (rawC && rawC.__unverified) return rawC;
        const c = toNum(rawC);
        if (isErrVal(c)) return c;
        ri = Math.trunc(r);
        ci = Math.trunc(c);
      }
      if (ri === 0 || ci === 0) return unverified("index_slice_not_evaluated");
      if (ri < 1 || ri > tbl.height || ci < 1 || ci > tbl.width) return errVal("#REF!");
      return tbl.matrix[ri - 1][ci - 1] ?? null;
    }

    if (fn === "MATCH") {
      if (args.length < 2 || args.length > 3) return errVal("#VALUE!");
      const mNode = asRangeNode(args[1]);
      if (!mNode) return errVal("#VALUE!");
      const needle = evalNode(args[0], currentSheet);
      if (needle && needle.__unverified) return needle;
      if (isErrVal(needle)) return needle;
      const rng = evalRangeValues(mNode, currentSheet);
      if (rng.__unverified) return rng;
      if (isErrVal(rng)) return rng;
      if (rng.width > 1 && rng.height > 1) return errVal("#N/A");
      const rawMode = args[2] ? evalNode(args[2], currentSheet) : 1;
      if (rawMode && rawMode.__unverified) return rawMode;
      const mode = toNum(rawMode);
      if (isErrVal(mode)) return mode;
      if (mode === 0) {
        const useWildcard = typeof needle === "string" && hasWildcardSyntax(needle);
        for (let i = 0; i < rng.flat.length; i++) {
          const hit = useWildcard
            ? (typeof rng.flat[i] === "string" && matchWildcard(rng.flat[i], needle))
            : (compareExcel(rng.flat[i], needle) === 0);
          if (hit) return i + 1;
        }
        return errVal("#N/A");
      }
      let best = -1;
      for (let i = 0; i < rng.flat.length; i++) {
        const cmp = compareExcel(rng.flat[i], needle);
        if (mode > 0 ? cmp <= 0 : cmp >= 0) best = i + 1;
      }
      return best === -1 ? errVal("#N/A") : best;
    }

    if (fn === "NPV") {
      if (args.length < 2) return errVal("#VALUE!");
      const rawRate = evalNode(args[0], currentSheet);
      if (rawRate && rawRate.__unverified) return rawRate;
      const rate = toNum(rawRate);
      if (isErrVal(rate)) return rate;
      const items = collectScalarOrRangeArgs(args.slice(1), currentSheet);
      if (items && items.__unverified) return items;
      if (isErrVal(items)) return items;
      let total = 0;
      let t = 0;
      for (const item of items) {
        if (isErrVal(item.value)) return item.value;
        let num;
        if (typeof item.value === "number") {
          num = item.value;
        } else if (!item.fromRef && item.value !== null && item.value !== undefined) {
          num = toNum(item.value);
          if (isErrVal(num)) return num;
        } else {
          continue;
        }
        t++;
        total += num / Math.pow(1 + rate, t);
      }
      return Number.isFinite(total) ? total : errVal("#NUM!");
    }

    if (fn === "PMT") {
      if (args.length < 3 || args.length > 5) return errVal("#VALUE!");
      const pRaw = [0, 1, 2, 3, 4].map((idx) => (idx < args.length ? evalNode(args[idx], currentSheet) : 0));
      for (const v of pRaw) if (v && v.__unverified) return v;
      const [rate, nper, pv, fv, type] = pRaw.map(toNum);
      for (const x of [rate, nper, pv, fv, type]) if (isErrVal(x)) return x;
      if (nper === 0) return errVal("#NUM!");
      if (rate === 0) return -(pv + fv) / nper;
      if (1 + rate <= 0) return errVal("#NUM!");
      const g = Math.expm1(nper * Math.log1p(rate));
      if (!Number.isFinite(g)) return errVal("#NUM!");
      let pmt = g === 0 ? -(pv + fv) / nper : (rate / g) * -(pv * (1 + g) + fv);
      if (type === 1) pmt /= (1 + rate);
      return Number.isFinite(pmt) ? pmt : errVal("#NUM!");
    }

    if (fn === "CONCAT") {
      const parts = [];
      for (const a of args) {
        if (a.type === "range") {
          const rv = evalRangeValues(a, currentSheet);
          if (rv && rv.__unverified) return rv;
          if (isErrVal(rv)) return rv;
          for (const item of rv.flat) {
            if (isErrVal(item)) return item;
            parts.push(item === null || item === undefined ? "" : toStr(item));
          }
        } else {
          const v = evalNode(a, currentSheet);
          if (v && v.__unverified) return v;
          if (isErrVal(v)) return v;
          parts.push(v === null || v === undefined ? "" : toStr(v));
        }
      }
      return parts.join("");
    }

    // Scalar math & string functions
    const evalArgs = [];
    for (const a of args) {
      const v = evalNode(a, currentSheet);
      if (v && v.__unverified) return v;
      if (isErrVal(v)) return v;
      evalArgs.push(v);
    }

    if (fn === "ABS") { if (evalArgs.length !== 1) return errVal("#VALUE!"); const n = toNum(evalArgs[0]); return isErrVal(n) ? n : Math.abs(n); }
    if (fn === "SQRT") { if (evalArgs.length !== 1) return errVal("#VALUE!"); const n = toNum(evalArgs[0]); return isErrVal(n) ? n : (n < 0 ? errVal("#NUM!") : Math.sqrt(n)); }
    if (fn === "INT") { if (evalArgs.length !== 1) return errVal("#VALUE!"); const n = toNum(evalArgs[0]); return isErrVal(n) ? n : Math.floor(n); }
    if (fn === "POWER") {
      if (evalArgs.length !== 2) return errVal("#VALUE!");
      const a = toNum(evalArgs[0]); const b = toNum(evalArgs[1]);
      if (isErrVal(a)) return a; if (isErrVal(b)) return b;
      const r = Math.pow(a, b); return Number.isFinite(r) ? r : errVal("#NUM!");
    }
    if (fn === "MOD") {
      if (evalArgs.length !== 2) return errVal("#VALUE!");
      const a = toNum(evalArgs[0]); const b = toNum(evalArgs[1]);
      if (isErrVal(a)) return a; if (isErrVal(b)) return b;
      if (b === 0) return errVal("#DIV/0!");
      return a - b * Math.floor(a / b);
    }
    if (fn === "ROUND" || fn === "ROUNDUP" || fn === "ROUNDDOWN") {
      if (evalArgs.length !== 2) return errVal("#VALUE!");
      const a = toNum(evalArgs[0]); const d = toNum(evalArgs[1]);
      if (isErrVal(a)) return a; if (isErrVal(d)) return d;
      if (a === 0) return 0;
      const digits = Math.trunc(d);
      if (digits > 325) return a;
      if (digits < -308) return fn === "ROUNDUP" ? errVal("#NUM!") : 0;
      const neg = a < 0;
      const expForm = Math.abs(a).toExponential();
      const [mantissa, expStr] = expForm.split("e");
      const dot = mantissa.indexOf(".");
      const digitsStr = dot >= 0 ? mantissa.slice(0, dot) + mantissa.slice(dot + 1) : mantissa;
      const exp10 = Number(expStr) - (dot >= 0 ? mantissa.length - dot - 1 : 0);
      const shift = exp10 + digits;
      if (shift >= 0) return a;
      const k = -shift;
      let intPart;
      let firstFrac;
      let hasNonZeroFrac;
      if (k > digitsStr.length) {
        intPart = "0";
        firstFrac = "0";
        hasNonZeroFrac = true;
      } else if (k === digitsStr.length) {
        intPart = "0";
        firstFrac = digitsStr[0];
        hasNonZeroFrac = /[1-9]/.test(digitsStr);
      } else {
        intPart = digitsStr.slice(0, digitsStr.length - k);
        const frac = digitsStr.slice(digitsStr.length - k);
        firstFrac = frac[0];
        hasNonZeroFrac = /[1-9]/.test(frac);
      }
      let n = BigInt(intPart);
      if (fn === "ROUND") { if (firstFrac >= "5") n += 1n; }
      else if (fn === "ROUNDUP") { if (hasNonZeroFrac) n += 1n; }
      if (n === 0n) return 0;
      const mag = Number(n.toString() + "e" + (-digits));
      if (!Number.isFinite(mag)) return errVal("#NUM!");
      return neg ? -mag : mag;
    }
    if (fn === "LEN") { if (evalArgs.length !== 1) return errVal("#VALUE!"); return toStr(evalArgs[0]).length; }
    if (fn === "UPPER") { if (evalArgs.length !== 1) return errVal("#VALUE!"); return toStr(evalArgs[0]).toUpperCase(); }
    if (fn === "LOWER") { if (evalArgs.length !== 1) return errVal("#VALUE!"); return toStr(evalArgs[0]).toLowerCase(); }
    if (fn === "TRIM") { if (evalArgs.length !== 1) return errVal("#VALUE!"); return toStr(evalArgs[0]).replace(/^ +| +$/g, "").replace(/ {2,}/g, " "); }
    if (fn === "CONCATENATE") return evalArgs.map(toStr).join("");

    return unverified("unsupported_function:" + fn);
  }

  // Evaluate every formula cell
  const formulasUnverified = [];
  for (const [key, info] of formulaInfo.entries()) {
    const res = evalCell(info.sheet, info.ref);
    if (!res.evaluated) {
      formulasUnverified.push({
        sheet: info.sheet,
        cell: info.ref,
        formula: info.formula,
        reason: res.reason || "unverified",
      });
    }
  }

  return {
    formulaInfo,
    evalResults,
    formulasUnverified,
    cycles: [...cycles],
    formulasTotal: formulaInfo.size,
    formulasEvaluated: formulaInfo.size - formulasUnverified.length,
  };
}

// ---------------------------------------------------------------------------
// OOXML .xlsx Writer (Zero-dep, backed by lib/ooxml-zip.mjs)
// ---------------------------------------------------------------------------

const STYLE_INDEX = Object.freeze({
  default: 0,
  header: 1,
  bold: 2,
  currency: 3,
  integer: 4,
  percent: 5,
  number: 6,
  total: 7,
  date: 8,
});

function makeSchemaError(message, issues = []) {
  const first = issues[0] || { pointer: "/", message: "valid value" };
  const err = schemaError({
    skill: SKILL,
    prefix: PREFIX,
    pointer: first.pointer || "/",
    expected: first.message,
    message,
  });
  err.context = { ...err.context, issues };
  return err;
}

function validateBuildSpec(spec) {
  const issues = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw makeSchemaError("Workbook spec must be a JSON object.", [{ pointer: "/", message: "Expected object" }]);
  }
  if (!Array.isArray(spec.sheets) || spec.sheets.length === 0) {
    issues.push({ pointer: "/sheets", message: "Must be a non-empty array of sheet definitions" });
  } else {
    const seenNames = new Set();
    spec.sheets.forEach((sh, idx) => {
      const p = "/sheets/" + idx;
      if (!sh || typeof sh !== "object" || Array.isArray(sh)) {
        issues.push({ pointer: p, message: "Sheet must be an object" });
        return;
      }
      if (typeof sh.name !== "string" || !sh.name.trim()) {
        issues.push({ pointer: p + "/name", message: "Sheet name must be a non-empty string" });
      } else {
        const n = sh.name.trim();
        if (n.length > 31) issues.push({ pointer: p + "/name", message: "Sheet name exceeds 31 characters" });
        if (SHEET_NAME_BAD_RE.test(n)) issues.push({ pointer: p + "/name", message: "Sheet name contains forbidden characters (\\ / ? * [ ] :)" });
        if (n.startsWith("'") || n.endsWith("'")) issues.push({ pointer: p + "/name", message: "Sheet name cannot start or end with an apostrophe" });
        if (seenNames.has(n.toLowerCase())) issues.push({ pointer: p + "/name", message: "Duplicate sheet name: " + n });
        seenNames.add(n.toLowerCase());
      }
      if (sh.rows !== undefined && !Array.isArray(sh.rows)) {
        issues.push({ pointer: p + "/rows", message: "rows must be an array of row arrays" });
      }
      if (sh.cells !== undefined && (!sh.cells || typeof sh.cells !== "object" || Array.isArray(sh.cells))) {
        issues.push({ pointer: p + "/cells", message: "cells must be an object keyed by A1 references" });
      }
      if (Array.isArray(sh.rows)) {
        sh.rows.forEach((row, rIdx) => {
          if (!Array.isArray(row)) {
            issues.push({ pointer: p + "/rows/" + rIdx, message: "Row must be an array" });
          }
        });
      }
      if (sh.cells && typeof sh.cells === "object" && !Array.isArray(sh.cells)) {
        for (const ref of Object.keys(sh.cells)) {
          if (!parseA1(ref)) {
            issues.push({ pointer: p + "/cells/" + ref, message: "Invalid A1 cell reference: " + ref });
          }
        }
      }
    });
  }
  if (issues.length > 0) {
    throw makeSchemaError("Workbook spec failed schema validation (" + issues.length + " issue(s)).", issues);
  }
}

function normalizeCellSpec(raw, isHeaderRow = false) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw schemaError({
        skill: SKILL,
        prefix: PREFIX,
        message: "Numeric cell value must be finite.",
        issues: [{ pointer: "", message: "Non-finite number" }],
      });
    }
    return { value: raw, type: "n", formula: null, style: isHeaderRow ? "header" : "default" };
  }
  if (typeof raw === "boolean") {
    return { value: raw, type: "b", formula: null, style: isHeaderRow ? "header" : "default" };
  }
  if (typeof raw === "string") {
    if (raw.startsWith("=")) {
      assertSafeBuildFormula(raw);
      return { value: null, type: "formula", formula: raw.slice(1), style: isHeaderRow ? "header" : "default" };
    }
    return { value: raw, type: "s", formula: null, style: isHeaderRow ? "header" : "default" };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const style = raw.style || raw.format || (raw.bold ? "bold" : (isHeaderRow ? "header" : "default"));
    if (typeof raw.formula === "string") {
      const f = raw.formula.startsWith("=") ? raw.formula.slice(1) : raw.formula;
      assertSafeBuildFormula("=" + f);
      return {
        value: raw.value !== undefined ? raw.value : null,
        type: "formula",
        formula: f,
        style,
      };
    }
    if (typeof raw.value === "number") return { value: raw.value, type: "n", formula: null, style };
    if (typeof raw.value === "boolean") return { value: raw.value, type: "b", formula: null, style };
    if (typeof raw.value === "string") return { value: raw.value, type: "s", formula: null, style };
    if (raw.value === null || raw.value === undefined) return null;
  }
  throw schemaError({
    skill: SKILL,
    prefix: PREFIX,
    message: "Unsupported cell specification value.",
    issues: [{ pointer: "", message: "Cell must be string, number, boolean, null, or { value/formula, format/style }" }],
  });
}

function assertSafeBuildFormula(rawFormula) {
  if (classifyForbiddenFormula(rawFormula)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "FORBIDDEN_FORMULA"),
      "External workbook references, network/DDE calls, and macro formulas are refused: " + rawFormula.slice(0, 60),
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Replace external links or DDE/WEBSERVICE calls with local self-contained workbook formulas.",
      }
    );
  }
}

function buildStylesXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="3">' +
    '<numFmt numFmtId="164" formatCode="$#,##0.00;($#,##0.00);&quot;-&quot;"/>' +
    '<numFmt numFmtId="165" formatCode="#,##0"/>' +
    '<numFmt numFmtId="166" formatCode="yyyy-mm-dd"/>' +
    '</numFmts>' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="3">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>' +
    '<border><left/><right/><top style="thin"><color rgb="FF0F172A"/></top><bottom style="double"><color rgb="FF0F172A"/></bottom><diagonal/></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="9">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="164" fontId="1" fillId="0" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>' +
    '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '</cellXfs>' +
    '</styleSheet>';
}

export function buildWorkbookBuffer(spec) {
  validateBuildSpec(spec);

  const sheets = spec.sheets.map((sh) => {
    const cells = new Map();
    const headerMode = Boolean(sh.headerRow !== false && Array.isArray(sh.rows) && sh.rows.length > 0 && sh.columns === undefined);
    let rowOffset = 0;

    if (Array.isArray(sh.columns) && sh.columns.length > 0) {
      sh.columns.forEach((colLabel, cIdx) => {
        const ref = indexToCol(cIdx + 1) + "1";
        const c = normalizeCellSpec(colLabel, true);
        if (c) cells.set(ref, c);
      });
      rowOffset = 1;
    }

    if (Array.isArray(sh.rows)) {
      sh.rows.forEach((row, rIdx) => {
        const rowNum = rIdx + 1 + rowOffset;
        const isHdr = headerMode && rIdx === 0 && rowOffset === 0;
        row.forEach((rawCell, cIdx) => {
          const ref = indexToCol(cIdx + 1) + rowNum;
          const c = normalizeCellSpec(rawCell, isHdr);
          if (c) cells.set(ref, c);
        });
      });
    }

    if (sh.cells) {
      for (const [rawRef, rawCell] of Object.entries(sh.cells)) {
        const p = parseA1(rawRef);
        const c = normalizeCellSpec(rawCell, false);
        if (c) cells.set(p.ref, c);
      }
    }

    return {
      name: sh.name.trim(),
      cells,
      freeze: sh.freeze || null,
      columnWidths: Array.isArray(sh.columnWidths) ? sh.columnWidths : null,
    };
  });

  // Evaluate formulas in-process to populate cached <v> values cleanly
  const evalOut = evaluateWorkbook({ sheets });

  // Build shared string table
  const sharedStrings = [];
  const ssIndex = new Map();
  const internString = (s) => {
    const str = String(s);
    if (!ssIndex.has(str)) {
      ssIndex.set(str, sharedStrings.length);
      sharedStrings.push(str);
    }
    return ssIndex.get(str);
  };

  const entries = new Map();
  const sheetOverrides = [];
  const wbRels = [];
  const sheetEntries = [];

  sheets.forEach((sh, idx) => {
    const sheetNum = idx + 1;
    const relId = "rId" + sheetNum;
    const target = "worksheets/sheet" + sheetNum + ".xml";
    sheetOverrides.push(xmlTag("Override", {
      PartName: "/xl/" + target,
      ContentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
    }));
    wbRels.push(xmlTag("Relationship", {
      Id: relId,
      Type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet",
      Target: target,
    }));
    sheetEntries.push(xmlTag("sheet", {
      name: sh.name,
      sheetId: String(sheetNum),
      "r:id": relId,
    }));

    // Group cells by row sorted by row then col
    const byRow = new Map();
    let maxRow = 1;
    let maxCol = 1;
    for (const [ref, cell] of sh.cells.entries()) {
      const p = parseA1(ref);
      if (p.row > maxRow) maxRow = p.row;
      if (p.col > maxCol) maxCol = p.col;
      if (!byRow.has(p.row)) byRow.set(p.row, []);
      byRow.get(p.row).push({ ref: p.ref, col: p.col, cell });
    }

    const rowXmls = [];
    for (const rowNum of [...byRow.keys()].sort((a, b) => a - b)) {
      const rowCells = byRow.get(rowNum).sort((a, b) => a.col - b.col);
      const cellXmls = [];
      for (const { ref, cell } of rowCells) {
        const sIdx = STYLE_INDEX[cell.style] ?? 0;
        const attrs = { r: ref, ...(sIdx > 0 ? { s: String(sIdx) } : {}) };
        if (cell.formula !== null) {
          const ev = evalOut.evalResults.get(cellKey(sh.name, ref));
          const fXml = "<f>" + escapeXml(encodeOoxmlFormula(cell.formula)) + "</f>";
          if (ev && ev.evaluated && ev.value !== undefined && ev.value !== null) {
            if (isErrVal(ev.value)) {
              attrs.t = "e";
              cellXmls.push(xmlTag("c", attrs, fXml + "<v>" + escapeXml(ev.value.code) + "</v>"));
            } else if (typeof ev.value === "number" && Number.isFinite(ev.value)) {
              cellXmls.push(xmlTag("c", attrs, fXml + "<v>" + String(ev.value) + "</v>"));
            } else if (typeof ev.value === "boolean") {
              attrs.t = "b";
              cellXmls.push(xmlTag("c", attrs, fXml + "<v>" + (ev.value ? "1" : "0") + "</v>"));
            } else {
              attrs.t = "str";
              cellXmls.push(xmlTag("c", attrs, fXml + "<v>" + escapeXml(String(ev.value)) + "</v>"));
            }
          } else {
            cellXmls.push(xmlTag("c", attrs, fXml));
          }
        } else if (cell.type === "n") {
          cellXmls.push(xmlTag("c", attrs, "<v>" + String(cell.value) + "</v>"));
        } else if (cell.type === "b") {
          attrs.t = "b";
          cellXmls.push(xmlTag("c", attrs, "<v>" + (cell.value ? "1" : "0") + "</v>"));
        } else {
          attrs.t = "s";
          cellXmls.push(xmlTag("c", attrs, "<v>" + String(internString(cell.value)) + "</v>"));
        }
      }
      rowXmls.push(xmlTag("row", { r: String(rowNum) }, cellXmls.join("")));
    }

    let sheetViewsXml = '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
    if (sh.freeze) {
      const fRow = Number(sh.freeze.row || 0);
      const fCol = Number(sh.freeze.col || 0);
      if (fRow > 0 || fCol > 0) {
        const topLeft = indexToCol(fCol + 1) + (fRow + 1);
        const paneAttrs = {
          ...(fCol > 0 ? { xSplit: String(fCol) } : {}),
          ...(fRow > 0 ? { ySplit: String(fRow) } : {}),
          topLeftCell: topLeft,
          activePane: fRow > 0 && fCol > 0 ? "bottomRight" : (fRow > 0 ? "bottomLeft" : "topRight"),
          state: "frozen",
        };
        sheetViewsXml = '<sheetViews><sheetView workbookViewId="0">' + xmlTag("pane", paneAttrs) + "</sheetView></sheetViews>";
      }
    }

    let colsXml = "";
    if (sh.columnWidths && sh.columnWidths.length > 0) {
      const cols = sh.columnWidths
        .map((w, cIdx) => {
          const width = Number(w);
          if (!Number.isFinite(width) || width <= 0) return "";
          const c = String(cIdx + 1);
          return xmlTag("col", { min: c, max: c, width: String(width), customWidth: "1" });
        })
        .filter(Boolean)
        .join("");
      if (cols) colsXml = "<cols>" + cols + "</cols>";
    }

    const dimRef = "A1:" + indexToCol(maxCol) + maxRow;
    const sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      xmlTag("dimension", { ref: dimRef }) +
      sheetViewsXml +
      colsXml +
      "<sheetData>" + rowXmls.join("") + "</sheetData>" +
      "</worksheet>";
    entries.set("xl/" + target, sheetXml);
  });

  const stylesRelId = "rId" + (sheets.length + 1);
  const ssRelId = "rId" + (sheets.length + 2);
  wbRels.push(xmlTag("Relationship", {
    Id: stylesRelId,
    Type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
    Target: "styles.xml",
  }));
  wbRels.push(xmlTag("Relationship", {
    Id: ssRelId,
    Type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings",
    Target: "sharedStrings.xml",
  }));

  entries.set("[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    sheetOverrides.join("") +
    "</Types>"
  );

  entries.set("_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    "</Relationships>"
  );

  const isoNow = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  entries.set("docProps/core.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    "<dc:title>" + escapeXml(spec.title || "Workbook") + "</dc:title>" +
    "<dc:creator>gskills</dc:creator>" +
    '<dcterms:created xsi:type="dcterms:W3CDTF">' + isoNow + "</dcterms:created>" +
    "</cp:coreProperties>"
  );

  entries.set("docProps/app.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    "<Application>" + escapeXml(CALC_ENGINE) + "</Application>" +
    "</Properties>"
  );

  entries.set("xl/workbook.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    "<sheets>" + sheetEntries.join("") + "</sheets>" +
    '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
    "</workbook>"
  );

  entries.set("xl/_rels/workbook.xml.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    wbRels.join("") +
    "</Relationships>"
  );

  entries.set("xl/styles.xml", buildStylesXml());

  const siXml = sharedStrings
    .map((s) => {
      const preserve = /^\s|\s$/.test(s) ? ' xml:space="preserve"' : "";
      return "<si><t" + preserve + ">" + escapeXml(escapeOoxmlString(s)) + "</t></si>";
    })
    .join("");
  entries.set("xl/sharedStrings.xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="' + sharedStrings.length + '" uniqueCount="' + sharedStrings.length + '">' +
    siXml +
    "</sst>"
  );

  const buf = writeZip(entries);
  const checkArchive = readZip(buf, { validateXml: true });
  validateOoxmlPackage(checkArchive, {
    requiredEntries: ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels"],
    allowExternalRels: false,
  });

  return {
    buffer: buf,
    sheets: sheets.map((s) => ({ name: s.name, cell_count: s.cells.size })),
    calc_engine: CALC_ENGINE,
    full_calc_on_load: true,
    formulas_total: evalOut.formulasTotal,
    formulas_evaluated: evalOut.formulasEvaluated,
    formulas_unverified: evalOut.formulasUnverified,
  };
}

// ---------------------------------------------------------------------------
// Bounded OOXML .xlsx Reader (backed by lib/ooxml-zip.mjs)
// ---------------------------------------------------------------------------

function localTag(name) {
  const idx = name.indexOf(":");
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function getAttr(attrs, name) {
  if (Object.hasOwn(attrs, name)) return attrs[name];
  for (const [k, v] of Object.entries(attrs)) {
    if (localTag(k) === name) return v;
  }
  return undefined;
}

// Safe linear XML tag/text tokenizer (only invoked after assertSafeXml has already passed).
function walkXmlTokens(xml, onStart, onEnd, onText) {
  let i = 0;
  const n = xml.length;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      if (onText && i < n) onText(unescapeXml(xml.slice(i)));
      break;
    }
    if (lt > i && onText) onText(unescapeXml(xml.slice(i, lt)));
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const body = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      if (onText) onText(body);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    // Find tag end outside quotes
    let j = lt + 1;
    let quote = null;
    while (j < n) {
      const c = xml[j];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === ">") {
        break;
      }
      j++;
    }
    const inner = xml.slice(lt + 1, j).trim();
    if (inner.startsWith("/")) {
      if (onEnd) onEnd(localTag(inner.slice(1).trim()));
    } else {
      const selfClosing = inner.endsWith("/");
      const body = selfClosing ? inner.slice(0, -1) : inner;
      const m = /^([A-Za-z_:][A-Za-z0-9._:-]*)([\s\S]*)$/.exec(body);
      if (m) {
        const tag = localTag(m[1]);
        const attrs = m[2].trim() ? parseXmlAttrs(m[2], "xlsx") : {};
        if (onStart) onStart(tag, attrs, selfClosing);
        if (selfClosing && onEnd) onEnd(tag);
      }
    }
    i = j + 1;
  }
}

function parseSharedStrings(xml) {
  const list = [];
  let inSi = false;
  let inT = false;
  let cur = "";
  walkXmlTokens(
    xml,
    (tag) => {
      if (tag === "si") { inSi = true; cur = ""; }
      else if (inSi && tag === "t") { inT = true; }
    },
    (tag) => {
      if (tag === "t") inT = false;
      else if (tag === "si") { list.push(unescapeOoxmlString(cur)); inSi = false; }
    },
    (text) => {
      if (inSi && inT) cur += text;
    }
  );
  return list;
}

function parseWorksheetXml(xml, sharedStrings) {
  const cells = new Map();
  let curCell = null;
  let curField = null;
  let buf = "";

  walkXmlTokens(
    xml,
    (tag, attrs) => {
      if (tag === "c") {
        const r = getAttr(attrs, "r");
        if (r && parseA1(r)) {
          curCell = {
            ref: r.toUpperCase(),
            type: getAttr(attrs, "t") || "n",
            styleIdx: Number(getAttr(attrs, "s") || 0),
            formula: null,
            formulaAttrs: null,
            rawValue: null,
            inlineText: "",
            hasCachedValue: false,
          };
        }
      } else if (curCell && (tag === "f" || tag === "v" || tag === "t")) {
        curField = tag;
        if (tag === "f") curCell.formulaAttrs = attrs;
        buf = "";
      }
    },
    (tag) => {
      if (curCell && tag === curField) {
        if (tag === "f") {
          curCell.formula = buf;
          if (!curCell.formula) {
            const ft = String(curCell.formulaAttrs?.t || "").toLowerCase();
            if (ft === "shared") curCell.specialFormula = "__SHARED_SLAVE__";
            else if (ft === "datatable") curCell.specialFormula = "__DATA_TABLE__";
            else if (ft === "array") curCell.specialFormula = "__ARRAY_FORMULA__";
            else curCell.specialFormula = "__EMPTY_FORMULA__";
          }
        } else if (tag === "v") {
          curCell.rawValue = buf;
          curCell.hasCachedValue = buf !== "" || curCell.type === "str";
        } else if (tag === "t") {
          curCell.inlineText += unescapeOoxmlString(buf);
        }
        curField = null;
        buf = "";
      } else if (tag === "c" && curCell) {
        let value = null;
        const t = curCell.type;
        if (t === "s") {
          const idx = Number(curCell.rawValue);
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
        } else if (t === "inlineStr") {
          value = curCell.inlineText;
        } else if (t === "str") {
          value = curCell.rawValue ?? "";
        } else if (t === "b") {
          value = curCell.rawValue === "1" || String(curCell.rawValue).toLowerCase() === "true";
        } else if (t === "e") {
          value = curCell.rawValue ?? "#VALUE!";
        } else if (curCell.rawValue !== null && curCell.rawValue !== "") {
          const num = Number(curCell.rawValue);
          value = Number.isFinite(num) ? num : curCell.rawValue;
        }
        cells.set(curCell.ref, {
          ref: curCell.ref,
          type: t,
          value,
          formula: curCell.formula !== null && curCell.formula !== "" ? curCell.formula : (curCell.specialFormula || null),
          hasCachedValue: curCell.hasCachedValue,
        });
        curCell = null;
      }
    },
    (text) => {
      if (curCell && curField) buf += text;
    }
  );
  return cells;
}

export function parseWorkbookBuffer(buf) {
  let archive;
  let pkg;
  try {
    archive = readZip(buf, { validateXml: true });
    pkg = validateOoxmlPackage(archive, {
      requiredEntries: ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels"],
      allowExternalRels: true,
    });
  } catch (err) {
    if (err instanceof OoxmlZipError) {
      throw new SkillError(
        makeErrorCode(PREFIX, "INVALID_OOXML"),
        "Invalid or unsafe OOXML workbook: " + err.message,
        {
          skill: SKILL,
          exitCode: EXIT_CODES.USAGE,
          side_effects: "none",
          retries_safe: 0,
          fix: "Provide a valid, non-corrupt, standard OOXML .xlsx file.",
          context: { ooxml_code: err.code, ...(err.context || {}) },
        }
      );
    }
    throw err;
  }

  const contentTypesXml = decodeXml(archive.entries.get("[Content_Types].xml"), "[Content_Types].xml");
  const macroParts = archive.names.filter((n) => MACRO_PART_RE.test(n) && !PRINTER_SETTINGS_BIN_RE.test(n));
  const hasMacros = macroParts.length > 0 || /macroEnabled|vbaProject/i.test(contentTypesXml);

  const externalParts = archive.names.filter((n) => EXTERNAL_PART_RE.test(n));
  const externalRels = pkg.externalRels || [];

  const wbXml = decodeXml(archive.entries.get("xl/workbook.xml"), "xl/workbook.xml");
  const wbRelsXml = decodeXml(archive.entries.get("xl/_rels/workbook.xml.rels"), "xl/_rels/workbook.xml.rels");

  const relMap = new Map();
  walkXmlTokens(wbRelsXml, (tag, attrs) => {
    if (tag === "Relationship") {
      const id = getAttr(attrs, "Id");
      const target = getAttr(attrs, "Target");
      if (id && target) relMap.set(id, target);
    }
  });

  const sheetDefs = [];
  const forbiddenFormulas = [];
  let fullCalcOnLoad = false;
  let activeDefinedName = null;
  let definedNameBuf = "";
  walkXmlTokens(
    wbXml,
    (tag, attrs) => {
      if (tag === "sheet") {
        const name = getAttr(attrs, "name");
        const rId = getAttr(attrs, "id");
        if (name && rId) sheetDefs.push({ name, rId });
      } else if (tag === "calcPr") {
        const fcol = getAttr(attrs, "fullCalcOnLoad");
        fullCalcOnLoad = fcol === "1" || String(fcol).toLowerCase() === "true";
      } else if (tag === "definedName") {
        activeDefinedName = getAttr(attrs, "name") || "definedName";
        definedNameBuf = "";
      }
    },
    (tag) => {
      if (tag === "definedName" && activeDefinedName !== null) {
        if (classifyForbiddenFormula(definedNameBuf)) {
          forbiddenFormulas.push({ sheet: "workbook", cell: "definedName:" + activeDefinedName });
        }
        activeDefinedName = null;
        definedNameBuf = "";
      }
    },
    (t) => { if (activeDefinedName !== null) definedNameBuf += t; }
  );

  let calcEngine = null;
  if (archive.entries.has("docProps/app.xml")) {
    const appXml = decodeXml(archive.entries.get("docProps/app.xml"), "docProps/app.xml");
    let inApp = false;
    let txt = "";
    walkXmlTokens(
      appXml,
      (tag) => { if (tag === "Application") { inApp = true; txt = ""; } },
      (tag) => { if (tag === "Application") { calcEngine = txt.trim() || null; inApp = false; } },
      (t) => { if (inApp) txt += t; }
    );
  }

  const sharedStrings = archive.entries.has("xl/sharedStrings.xml")
    ? parseSharedStrings(decodeXml(archive.entries.get("xl/sharedStrings.xml"), "xl/sharedStrings.xml"))
    : [];

  const sheets = [];
  const missingSheets = [];
  for (const def of sheetDefs) {
    const rawTarget = relMap.get(def.rId);
    if (!rawTarget) {
      missingSheets.push({ name: def.name, rId: def.rId, reason: "missing_relationship" });
      continue;
    }
    const cleaned = rawTarget.replace(/\\/g, "/").split("#")[0];
    const partPath = cleaned.startsWith("/")
      ? posix.normalize(cleaned).replace(/^\/+/, "")
      : posix.normalize(posix.join("xl", cleaned)).replace(/^\/+/, "");
    const data = archive.entries.get(partPath);
    if (!data) {
      missingSheets.push({ name: def.name, rId: def.rId, target: partPath, reason: "missing_part" });
      continue;
    }
    const wsXml = decodeXml(data, partPath);
    const cells = parseWorksheetXml(wsXml, sharedStrings);
    for (const [ref, cell] of cells.entries()) {
      if (cell.formula && classifyForbiddenFormula(cell.formula)) {
        forbiddenFormulas.push({ sheet: def.name, cell: ref });
      }
    }
    let auxFormulaTag = null;
    let auxFormulaBuf = "";
    walkXmlTokens(
      wsXml,
      (tag) => {
        if (tag === "formula" || tag === "formula1" || tag === "formula2") {
          auxFormulaTag = tag;
          auxFormulaBuf = "";
        }
      },
      (tag) => {
        if (auxFormulaTag && tag === auxFormulaTag) {
          if (classifyForbiddenFormula(auxFormulaBuf)) {
            forbiddenFormulas.push({ sheet: def.name, cell: auxFormulaTag });
          }
          auxFormulaTag = null;
          auxFormulaBuf = "";
        }
      },
      (t) => { if (auxFormulaTag) auxFormulaBuf += t; }
    );
    sheets.push({ name: def.name, part: partPath, cells });
  }

  return {
    sheets,
    missingSheets,
    fullCalcOnLoad,
    calcEngine,
    hasMacros,
    macroParts,
    externalParts,
    externalRels,
    forbiddenFormulas,
    entryCount: archive.names.length,
  };
}

// ---------------------------------------------------------------------------
// Isolated Host Office Converter Recalculation (macros/links/network disabled)
// ---------------------------------------------------------------------------

function findOfficeBinary(pathEnv = process.env.PATH || "", binaryOverride = null) {
  if (binaryOverride === false) return null;
  if (typeof binaryOverride === "string") {
    try { accessSync(binaryOverride, constants.X_OK); return binaryOverride; } catch { return null; }
  }
  for (const name of ["soffice", "libreoffice"]) {
    for (const dir of String(pathEnv).split(delimiter)) {
      if (!dir) continue;
      const p = join(dir, name);
      try {
        const st = lstatSync(p);
        if (!st.isDirectory()) {
          accessSync(p, constants.X_OK);
          return p;
        }
      } catch {}
    }
  }
  return null;
}

export async function recalcWithHostConverter(xlsxBuffer, {
  timeoutMs = DEFAULT_RECALC_TIMEOUT_MS,
  pathEnv = process.env.PATH || "",
  binaryOverride = null,
} = {}) {
  const bin = findOfficeBinary(pathEnv, binaryOverride);
  if (!bin) {
    return { available: false, ok: false, reason: "binary_missing" };
  }

  return withTempDir(async (dir) => {
    const outDir = join(dir, "out");
    mkdirSync(outDir, { recursive: true });
    const sandbox = prepareLibreOfficeSandbox(dir, { pathEnv });

    const inputPath = join(dir, "input.xlsx");
    writeFileSync(inputPath, xlsxBuffer);

    const args = [
      "--headless",
      "--nologo",
      "--nodefault",
      "--norestore",
      "--nolockcheck",
      "--nofirststartwizard",
      "-env:UserInstallation=" + sandbox.profileUrl,
      "--convert-to",
      "xlsx",
      "--outdir",
      outDir,
      inputPath,
    ];

    const res = await runSubprocess(bin, args, {
      cwd: dir,
      env: sandbox.env,
      timeoutMs,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (!res.ok) {
      return {
        available: true,
        ok: false,
        reason: res.timedOut ? "timeout" : "converter_failed",
        exitCode: res.exitCode,
        timedOut: res.timedOut,
      };
    }

    const outFile = join(outDir, "input.xlsx");
    let outBuf;
    try {
      outBuf = readFileSync(outFile);
    } catch {
      return { available: true, ok: false, reason: "output_missing" };
    }
    const parsed = parseWorkbookBuffer(outBuf);
    return { available: true, ok: true, binary: bin, workbook: parsed, buffer: outBuf };
  }, { prefix: "gskills-xlsx-recalc-" });
}

// ---------------------------------------------------------------------------
// Formula-Series Hardcode Detector + Full Workbook Auditor
// ---------------------------------------------------------------------------

function normalizeFormulaShape(formula) {
  return String(formula || "")
    .toUpperCase()
    .replace(/\$?[A-Z]{1,3}\$?[0-9]+/g, "REF")
    .replace(/\s+/g, "");
}

function detectSeriesHardcodes(workbook) {
  const findings = [];
  const seen = new Set();

  for (const sh of workbook.sheets) {
    const byCol = new Map();
    const byRow = new Map();
    for (const [ref, cell] of sh.cells.entries()) {
      const p = parseA1(ref);
      if (!byCol.has(p.col)) byCol.set(p.col, []);
      byCol.get(p.col).push({ row: p.row, col: p.col, ref, cell });
      if (!byRow.has(p.row)) byRow.set(p.row, []);
      byRow.get(p.row).push({ row: p.row, col: p.col, ref, cell });
    }

    const scanLine = (items, axis) => {
      items.sort((a, b) => (axis === "col" ? a.row - b.row : a.col - b.col));
      const coord = (x) => (axis === "col" ? x.row : x.col);
      // Group into contiguous numeric/formula segments
      let start = 0;
      while (start < items.length) {
        let end = start;
        while (end + 1 < items.length && coord(items[end + 1]) === coord(items[end]) + 1) end++;
        const seg = items.slice(start, end + 1);
        start = end + 1;
        if (seg.length < 3) continue;

        // Count formula shapes in segment
        const specialMarkers = new Set(["__SHARED_SLAVE__", "__DATA_TABLE__", "__ARRAY_FORMULA__", "__EMPTY_FORMULA__"]);
        const shapes = new Map();
        for (const it of seg) {
          if (it.cell.formula && !specialMarkers.has(it.cell.formula)) {
            const shape = normalizeFormulaShape(it.cell.formula);
            shapes.set(shape, (shapes.get(shape) || 0) + 1);
          }
        }
        let dominantCount = 0;
        for (const count of shapes.values()) if (count > dominantCount) dominantCount = count;
        if (dominantCount < 2) continue;

        // Flag interior hardcoded numeric cells flanked by formulas, or trailing literal after >= 2 matching formulas
        for (let i = 0; i < seg.length; i++) {
          const it = seg[i];
          if (it.cell.formula || typeof it.cell.value !== "number") continue;
          const prevFormula = i > 0 && Boolean(seg[i - 1].cell.formula);
          const nextFormula = i + 1 < seg.length && Boolean(seg[i + 1].cell.formula);
          const twoPrevFormula = i >= 2 && Boolean(seg[i - 1].cell.formula) && Boolean(seg[i - 2].cell.formula);
          if ((prevFormula && nextFormula) || twoPrevFormula) {
            const k = sh.name + "!" + it.ref;
            if (!seen.has(k)) {
              seen.add(k);
              findings.push({
                rule_id: "xlsx/series-hardcode",
                severity: "medium",
                sheet: sh.name,
                cell: it.ref,
                message: "Hardcoded numeric literal interrupts a contiguous formula series along " + axis + ".",
              });
            }
          }
        }
      }
    };

    for (const colItems of byCol.values()) scanLine(colItems, "col");
    for (const rowItems of byRow.values()) scanLine(rowItems, "row");
  }
  return findings;
}

function parseTieoutRules(raw) {
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tieouts) ? raw.tieouts : null);
  if (!list) {
    throw makeSchemaError("Tie-out rules must be a JSON array or an object with a tieouts array.", [{ pointer: "/", message: "Expected array or { tieouts: [...] }" }]);
  }
  const issues = [];
  const rules = list.map((r, idx) => {
    const ptr = "/tieouts/" + idx;
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      issues.push({ pointer: ptr, message: "Tie-out rule must be an object" });
      return null;
    }
    if (typeof r.cell !== "string" || !r.cell.trim()) {
      issues.push({ pointer: ptr + "/cell", message: "Tie-out rule requires a cell reference" });
    }
    if (r.expected === undefined && r.equals_cell === undefined) {
      issues.push({ pointer: ptr, message: "Tie-out rule requires expected or equals_cell" });
    }
    if (r.expected !== undefined && (typeof r.expected !== "number" || !Number.isFinite(r.expected))) {
      issues.push({ pointer: ptr + "/expected", message: "expected must be a finite number" });
    }
    if (r.tolerance !== undefined && (typeof r.tolerance !== "number" || r.tolerance < 0)) {
      issues.push({ pointer: ptr + "/tolerance", message: "tolerance must be a non-negative number" });
    }
    return {
      id: String(r.id || "tieout-" + (idx + 1)),
      description: r.description ? String(r.description) : undefined,
      cell: String(r.cell || "").trim(),
      expected: r.expected,
      equals_cell: r.equals_cell ? String(r.equals_cell).trim() : undefined,
      tolerance: r.tolerance !== undefined ? r.tolerance : DEFAULT_TOLERANCE,
    };
  });
  if (issues.length > 0) {
    throw makeSchemaError("Tie-out rules failed schema validation.", issues);
  }
  return rules;
}

export async function auditWorkbookBuffer(buf, {
  tieouts = undefined,
  recalc = "auto",
  allowUncached = false,
  failOn = "high",
  timeoutMs = DEFAULT_RECALC_TIMEOUT_MS,
  pathEnv = process.env.PATH || "",
  binaryOverride = null,
} = {}) {
  if (!["auto", "required", "off"].includes(recalc)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "INVALID_RECALC"),
      "Invalid --recalc mode: " + recalc,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass --recalc auto, --recalc required, or --recalc off.",
      }
    );
  }
  const threshold = String(failOn || "high").toLowerCase();
  if (!SEVERITIES.includes(threshold)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "INVALID_FAIL_ON"),
      "Invalid --fail-on severity: " + failOn,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass one of: " + SEVERITIES.join(", ") + ".",
      }
    );
  }

  const parsed = parseWorkbookBuffer(buf);

  // Security gate: NEVER invoke host converter or accept macro/external-link workbooks
  if (parsed.hasMacros) {
    throw new SkillError(
      makeErrorCode(PREFIX, "MACROS_REFUSED"),
      "Workbook contains macros or VBA parts, which are refused for security.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.FINDINGS,
        side_effects: "none",
        retries_safe: 0,
        fix: "Remove macros and save as a clean macro-free .xlsx workbook before auditing.",
        context: { macro_parts: parsed.macroParts },
      }
    );
  }
  if (parsed.externalParts.length > 0 || parsed.externalRels.length > 0 || parsed.forbiddenFormulas.length > 0) {
    throw new SkillError(
      makeErrorCode(PREFIX, "EXTERNAL_LINKS_REFUSED"),
      "Workbook contains external links, external data connections, or forbidden formulas, which are refused.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.FINDINGS,
        side_effects: "none",
        retries_safe: 0,
        fix: "Remove external links, connections, and WEBSERVICE/DDE formulas so the workbook is self-contained.",
        context: {
          external_parts: parsed.externalParts,
          external_rels: parsed.externalRels.map((r) => ({ part: r.rels, id: r.id, type: r.type })),
          forbidden_formulas: parsed.forbiddenFormulas,
        },
      }
    );
  }

  const parsedTieouts = tieouts !== undefined ? parseTieoutRules(tieouts) : [];
  const evalOut = evaluateWorkbook(parsed);

  // Determine recalc mode & optionally invoke isolated host office converter
  let recalcStatus = evalOut.formulasUnverified.length === 0 ? "self_evaluated" : "unverified";
  let hostWorkbook = null;
  let hostMeta = null;

  if (recalc === "required" || (recalc === "auto" && evalOut.formulasUnverified.length > 0)) {
    const conv = await recalcWithHostConverter(buf, { timeoutMs, pathEnv, binaryOverride });
    if (conv.ok) {
      recalcStatus = "host_recalculated";
      hostWorkbook = conv.workbook;
      hostMeta = { binary: conv.binary, isolated_profile: true, macros_disabled: true, external_links_disabled: true };
    } else if (recalc === "required") {
      throw new SkillError(
        makeErrorCode(PREFIX, "RECALC_UNAVAILABLE"),
        "Host office converter recalculation was required (--recalc=required) but failed or is unavailable: " + conv.reason,
        {
          skill: SKILL,
          exitCode: EXIT_CODES.UNAVAILABLE,
          side_effects: "none",
          retries_safe: 0,
          fix: "Install LibreOffice (soffice) on PATH, or rerun with --recalc=auto / --recalc=off for supported formulas.",
          context: { reason: conv.reason, ...(conv.exitCode !== undefined ? { exit_code: conv.exitCode } : {}) },
        }
      );
    }
  }

  const hostSheetMap = new Map();
  if (hostWorkbook) {
    for (const s of hostWorkbook.sheets) hostSheetMap.set(sheetKey(s.name), s);
  }

  const findings = [];

  // 0. Declared sheets missing relationships or worksheet parts, or empty workbook
  if (parsed.sheets.length === 0 && (parsed.missingSheets || []).length === 0) {
    findings.push({
      rule_id: "xlsx/no-sheets",
      severity: "critical",
      sheet: "",
      cell: "",
      message: "Workbook declares no worksheets.",
    });
  }
  for (const ms of parsed.missingSheets || []) {
    findings.push({
      rule_id: "xlsx/missing-sheet",
      severity: "high",
      sheet: ms.name,
      cell: "",
      message: "Declared worksheet could not be resolved (" + ms.reason + ": " + ms.rId + ").",
    });
  }

  // 1. Broken references & circular references
  for (const [key, info] of evalOut.formulaInfo.entries()) {
    for (const br of info.brokenRefs) {
      findings.push({
        rule_id: "xlsx/broken-ref",
        severity: "high",
        sheet: info.sheet,
        cell: info.ref,
        message: "Formula references an unknown sheet or invalid cell: " + br,
      });
    }
  }
  for (const cycKey of evalOut.cycles) {
    const bang = cycKey.lastIndexOf("!");
    findings.push({
      rule_id: "xlsx/circular-ref",
      severity: "critical",
      sheet: cycKey.slice(0, bang),
      cell: cycKey.slice(bang + 1),
      message: "Circular formula dependency detected.",
    });
  }

  // 2. Formula error tokens, stale caches, and uncached formulas
  for (const sh of parsed.sheets) {
    const hSheet = hostSheetMap.get(sheetKey(sh.name));
    for (const [ref, cell] of sh.cells.entries()) {
      const k = cellKey(sh.name, ref);
      const ev = cell.formula ? evalOut.evalResults.get(k) : null;
      const hCell = hSheet?.cells.get(ref);

      // Cached literal error token
      if (cell.type === "e") {
        findings.push({
          rule_id: "xlsx/formula-error",
          severity: "critical",
          sheet: sh.name,
          cell: ref,
          message: "Cell contains Excel error token: " + cell.value,
        });
        continue;
      }

      if (!cell.formula) continue;

      // Recalculated value (prefer host recalc if available, else self_evaluated)
      let verifiedVal = undefined;
      let hasVerified = false;
      if (hostWorkbook && hCell) {
        verifiedVal = hCell.type === "e" ? errVal(String(hCell.value)) : hCell.value;
        hasVerified = hCell.hasCachedValue;
      } else if (ev && ev.evaluated) {
        verifiedVal = ev.value;
        hasVerified = true;
      }

      if (hasVerified && isErrVal(verifiedVal)) {
        findings.push({
          rule_id: "xlsx/formula-error",
          severity: "critical",
          sheet: sh.name,
          cell: ref,
          message: "Formula evaluates to Excel error token: " + verifiedVal.code,
        });
        continue;
      }

      if (!cell.hasCachedValue) {
        findings.push({
          rule_id: "xlsx/uncached-formula",
          severity: "medium",
          sheet: sh.name,
          cell: ref,
          message: "Formula cell has no cached <v> value in the workbook XML.",
        });
      } else if (hasVerified) {
        let stale = false;
        if (typeof verifiedVal === "number" && typeof cell.value === "number") {
          stale = Math.abs(verifiedVal - cell.value) > DEFAULT_TOLERANCE;
        } else if (typeof verifiedVal === "boolean" && typeof cell.value === "boolean") {
          stale = verifiedVal !== cell.value;
        } else if (typeof verifiedVal === "string" && typeof cell.value === "string") {
          stale = hostWorkbook ? normalizeSciExp(verifiedVal) !== normalizeSciExp(cell.value) : verifiedVal !== cell.value;
        } else if ((verifiedVal === null || verifiedVal === undefined) && (cell.value === null || cell.value === undefined || cell.value === 0 || cell.value === "")) {
          stale = false;
        } else {
          stale = true;
        }
        if (stale) {
          findings.push({
            rule_id: "xlsx/stale-cache",
            severity: "high",
            sheet: sh.name,
            cell: ref,
            message: "Cached formula value (" + JSON.stringify(cell.value) + ") disagrees with evaluated value (" + JSON.stringify(verifiedVal) + ").",
            detail: { cached: cell.value, evaluated: verifiedVal },
          });
        }
      }
    }
  }

  // 3. Formula-series hardcodes
  for (const f of detectSeriesHardcodes(parsed)) findings.push(f);

  const structureHasErrors = findings.some((f) => (SEVERITY_RANK[f.severity] ?? 0) >= SEVERITY_RANK.high);
  const structureStatus = structureHasErrors ? "fail" : "pass";

  // 4. Tie-out verification (Round-2 Fix #10: NEVER pass on unverified/stale caches!)
  const defaultSheet = parsed.sheets[0]?.name || "";
  const resolveVerifiedCellValue = (rawRef) => {
    const q = parseQualifiedCell(rawRef, defaultSheet);
    if (!q) return { status: "invalid", reason: "invalid_cell_ref" };
    const sh = parsed.sheets.find((s) => sheetKey(s.name) === sheetKey(q.sheet));
    if (!sh) return { status: "invalid", reason: "unknown_sheet:" + q.sheet };
    const cellRef = sh.name + "!" + q.ref;
    const cell = sh.cells.get(q.ref);
    if (!cell) return { status: "invalid", reason: "missing_cell", cell: cellRef };

    if (!cell.formula) {
      if (typeof cell.value === "number") return { status: "verified", value: cell.value, cell: cellRef };
      return { status: "invalid", reason: "non_numeric_cell", cell: cellRef };
    }

    if (recalcStatus === "host_recalculated" && hostWorkbook) {
      const hc = hostSheetMap.get(sheetKey(sh.name))?.cells.get(q.ref);
      if (hc && hc.hasCachedValue && typeof hc.value === "number") {
        return { status: "verified", value: hc.value, cell: cellRef };
      }
      return { status: "unverified", reason: "host_recalc_missing_numeric_value", cell: cellRef };
    }

    const ev = evalOut.evalResults.get(cellKey(sh.name, q.ref));
    if (ev && ev.evaluated && typeof ev.value === "number" && !ev.circular) {
      return { status: "verified", value: ev.value, cell: cellRef };
    }
    return {
      status: "unverified",
      reason: ev?.reason || (isErrVal(ev?.value) ? "formula_error:" + ev.value.code : "unverified_formula"),
      cell: cellRef,
    };
  };

  const tieoutResults = [];
  let tieoutStatus = "not_requested";
  if (parsedTieouts.length > 0) {
    let anyFail = false;
    let anyUnverified = false;
    for (const rule of parsedTieouts) {
      const lhs = resolveVerifiedCellValue(rule.cell);
      if (lhs.status === "unverified") {
        anyUnverified = true;
        tieoutResults.push({
          id: rule.id,
          cell: lhs.cell || rule.cell,
          expected: rule.expected ?? rule.equals_cell,
          actual: null,
          delta: null,
          status: "unverified",
          reason: lhs.reason,
        });
        continue;
      }
      if (lhs.status === "invalid") {
        anyFail = true;
        tieoutResults.push({
          id: rule.id,
          cell: lhs.cell || rule.cell,
          expected: rule.expected ?? rule.equals_cell,
          actual: null,
          delta: null,
          status: "fail",
          reason: lhs.reason,
        });
        continue;
      }

      let expectedVal = rule.expected;
      if (rule.equals_cell) {
        const rhs = resolveVerifiedCellValue(rule.equals_cell);
        if (rhs.status === "unverified") {
          anyUnverified = true;
          tieoutResults.push({
            id: rule.id,
            cell: lhs.cell,
            expected: rule.equals_cell,
            actual: lhs.value,
            delta: null,
            status: "unverified",
            reason: rhs.reason,
          });
          continue;
        }
        if (rhs.status === "invalid") {
          anyFail = true;
          tieoutResults.push({
            id: rule.id,
            cell: lhs.cell,
            expected: rule.equals_cell,
            actual: lhs.value,
            delta: null,
            status: "fail",
            reason: rhs.reason,
          });
          continue;
        }
        expectedVal = rhs.value;
      }

      const delta = Math.abs(lhs.value - expectedVal);
      const passed = delta <= rule.tolerance;
      if (!passed) anyFail = true;
      tieoutResults.push({
        id: rule.id,
        cell: lhs.cell,
        expected: expectedVal,
        actual: lhs.value,
        delta,
        tolerance: rule.tolerance,
        status: passed ? "pass" : "fail",
      });
    }
    tieoutStatus = anyFail ? "fail" : (anyUnverified ? "unverified" : "pass");
  }

  findings.sort((a, b) => {
    const sr = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (sr !== 0) return sr;
    if (a.sheet !== b.sheet) return a.sheet < b.sheet ? -1 : 1;
    return a.cell < b.cell ? -1 : a.cell > b.cell ? 1 : 0;
  });

  const minRank = SEVERITY_RANK[threshold];
  const findingsAtOrAbove = findings.filter((f) => (SEVERITY_RANK[f.severity] ?? 0) >= minRank);

  let exitCode = EXIT_CODES.OK;
  let errorCode = null;
  if (tieoutStatus === "fail" || findingsAtOrAbove.length > 0) {
    exitCode = EXIT_CODES.FINDINGS;
  } else if (tieoutStatus === "unverified") {
    if (allowUncached) {
      exitCode = EXIT_CODES.WARNINGS;
      errorCode = makeErrorCode(PREFIX, "TIEOUT_UNVERIFIED");
    } else {
      exitCode = EXIT_CODES.UNAVAILABLE;
      errorCode = makeErrorCode(PREFIX, "TIEOUT_UNVERIFIED");
    }
  } else if (findings.length > 0 || recalcStatus === "unverified") {
    exitCode = EXIT_CODES.WARNINGS;
  }

  return {
    ok: exitCode < EXIT_CODES.UNAVAILABLE,
    exit_code: exitCode,
    ...(errorCode ? { code: errorCode } : {}),
    structure_status: structureStatus,
    recalc_status: recalcStatus,
    tieout_status: tieoutStatus,
    full_calc_on_load: parsed.fullCalcOnLoad,
    calc_engine: parsed.calcEngine,
    ...(hostMeta ? { host_recalc: hostMeta } : {}),
    sheets: parsed.sheets.map((s) => ({ name: s.name, cell_count: s.cells.size })),
    formulas_total: evalOut.formulasTotal,
    formulas_evaluated: recalcStatus === "host_recalculated" ? evalOut.formulasTotal : evalOut.formulasEvaluated,
    formulas_unverified: recalcStatus === "host_recalculated" ? [] : evalOut.formulasUnverified,
    tieouts: tieoutResults,
    findings,
  };
}

export function inspectWorkbookBuffer(buf, { includeCells = false } = {}) {
  const parsed = parseWorkbookBuffer(buf);
  return {
    ok: true,
    exit_code: EXIT_CODES.OK,
    full_calc_on_load: parsed.fullCalcOnLoad,
    calc_engine: parsed.calcEngine,
    has_macros: parsed.hasMacros,
    external_links: parsed.externalParts.length + parsed.externalRels.length + parsed.forbiddenFormulas.length,
    entry_count: parsed.entryCount,
    sheets: parsed.sheets.map((s) => {
      let formulas = 0;
      let uncached = 0;
      const cellObj = includeCells ? {} : undefined;
      for (const [ref, c] of s.cells.entries()) {
        if (c.formula) {
          formulas++;
          if (!c.hasCachedValue) uncached++;
        }
        if (includeCells) {
          cellObj[ref] = {
            value: c.value,
            ...(c.formula ? { formula: "=" + c.formula } : {}),
          };
        }
      }
      return {
        name: s.name,
        cell_count: s.cells.size,
        formula_count: formulas,
        uncached_formula_count: uncached,
        ...(includeCells ? { cells: cellObj } : {}),
      };
    }),
  };
}

export function formatAuditHuman(res) {
  const lines = [
    "spreadsheet-author audit: structure=" + res.structure_status
      + " recalc=" + res.recalc_status
      + " tieout=" + res.tieout_status
      + " formulas=" + res.formulas_evaluated + "/" + res.formulas_total
      + " findings=" + res.findings.length
      + (res.code ? " (" + res.code + ")" : ""),
  ];
  for (const f of res.findings) {
    lines.push("  [" + f.severity.toUpperCase() + "] " + f.rule_id + " at " + f.sheet + "!" + f.cell + " — " + f.message);
  }
  for (const t of res.tieouts) {
    lines.push("  [TIEOUT " + t.status.toUpperCase() + "] " + t.id + " (" + t.cell + "): expected=" + t.expected + " actual=" + t.actual + (t.reason ? " (" + t.reason + ")" : ""));
  }
  return lines.join("\n") + "\n";
}

function readFileOrThrow(filePath, reasonCode, label) {
  const abs = resolve(filePath);
  try {
    return readFileSync(abs);
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, reasonCode),
      "Could not read " + label + ": " + abs,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Verify that the file path exists and is readable, then rerun.",
        context: { path: abs, cause: err?.code || err?.message },
      }
    );
  }
}

function parseJsonOrThrow(buf, label) {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw schemaError({
      skill: SKILL,
      prefix: PREFIX,
      message: "Invalid JSON in " + label + ": " + (err?.message || String(err)),
      issues: [{ pointer: "", message: "Malformed JSON" }],
    });
  }
}

export function buildSelftestCases() {
  return [
    {
      name: "build-inspect-audit-roundtrip",
      async run({ tempDir }) {
        const spec = {
          title: "Selftest Forecast",
          sheets: [
            {
              name: "Model",
              freeze: { row: 1, col: 1 },
              rows: [
                ["Item", "Q1", "Q2", "Total"],
                ["Revenue", 100, 150, "=SUM(B2:C2)"],
                ["Costs", 40, 55, "=SUM(B3:C3)"],
                ["Gross Profit", "=B2-B3", "=C2-C3", "=SUM(B4:C4)"],
              ],
            },
          ],
        };
        const outPath = join(tempDir, "model.xlsx");
        const built = buildWorkbookBuffer(spec);
        writeFileAtomic(outPath, built.buffer, { skill: SKILL, prefix: PREFIX });
        const inspected = inspectWorkbookBuffer(readFileSync(outPath), { includeCells: true });
        const audited = await auditWorkbookBuffer(readFileSync(outPath), {
          recalc: "off",
          tieouts: [{ id: "gp-total", cell: "Model!D4", expected: 155 }],
        });
        if (!audited.ok || audited.structure_status !== "pass" || audited.recalc_status !== "self_evaluated" || audited.tieout_status !== "pass") {
          return { ok: false, reason: "Roundtrip audit failed: " + JSON.stringify(audited) };
        }
        if (inspected.sheets[0].cells.D4.value !== 155) {
          return { ok: false, reason: "Expected cached D4=155, got " + inspected.sheets[0].cells.D4.value };
        }
        return { ok: true, detail: "recalc=self_evaluated tieout=pass D4=155" };
      },
    },
    {
      name: "stale-cache-and-error-token-caught",
      async run() {
        const badSpec = {
          sheets: [
            {
              name: "Bad",
              rows: [
                ["A", "B", "Ratio"],
                [10, 0, "=A2/B2"],
              ],
            },
          ],
        };
        const built = buildWorkbookBuffer(badSpec);
        const audited = await auditWorkbookBuffer(built.buffer, { recalc: "off" });
        const hasDiv0 = audited.findings.some((f) => f.rule_id === "xlsx/formula-error");
        if (!hasDiv0 || audited.exit_code !== EXIT_CODES.FINDINGS || audited.structure_status !== "fail") {
          return { ok: false, reason: "Expected #DIV/0! formula-error with exit 5" };
        }
        return { ok: true, detail: "div0=caught exit=5" };
      },
    },
    {
      name: "unverified-tieout-refused-and-allow-uncached-downgrades-to-exit-3",
      async run() {
        const spec = {
          sheets: [
            {
              name: "Calc",
              rows: [
                ["Metric", "Value"],
                ["Custom", "=XIRR(A1:A1,A1:A1)"],
              ],
            },
          ],
        };
        const built = buildWorkbookBuffer(spec);
        const strictRes = await auditWorkbookBuffer(built.buffer, {
          recalc: "off",
          tieouts: [{ id: "t1", cell: "Calc!B2", expected: 0.12 }],
        });
        if (strictRes.exit_code !== EXIT_CODES.UNAVAILABLE || strictRes.tieout_status !== "unverified" || strictRes.code !== "GSKILLS_XLSX_TIEOUT_UNVERIFIED") {
          return { ok: false, reason: "Expected exit 4 GSKILLS_XLSX_TIEOUT_UNVERIFIED, got " + strictRes.exit_code + " " + strictRes.tieout_status };
        }
        const softRes = await auditWorkbookBuffer(built.buffer, {
          recalc: "off",
          allowUncached: true,
          tieouts: [{ id: "t1", cell: "Calc!B2", expected: 0.12 }],
        });
        if (softRes.exit_code !== EXIT_CODES.WARNINGS || softRes.tieout_status !== "unverified") {
          return { ok: false, reason: "Expected --allow-uncached to downgrade to exit 3 tieout_status=unverified" };
        }
        return { ok: true, detail: "strict=4 allow_uncached=3 status=unverified" };
      },
    },
    {
      name: "series-hardcode-and-circular-ref-caught",
      async run() {
        const spec = {
          sheets: [
            {
              name: "S",
              rows: [
                ["In", "Out", "LoopA", "LoopB"],
                [10, "=A2*2", "=D2+1", "=C2+1"],
                [20, "=A3*2", null, null],
                [30, 60, null, null],
                [40, "=A5*2", null, null],
              ],
            },
          ],
        };
        const built = buildWorkbookBuffer(spec);
        const audited = await auditWorkbookBuffer(built.buffer, { recalc: "off" });
        const hasHardcode = audited.findings.some((f) => f.rule_id === "xlsx/series-hardcode" && f.cell === "B4");
        const hasCycle = audited.findings.some((f) => f.rule_id === "xlsx/circular-ref");
        if (!hasHardcode || !hasCycle) {
          return { ok: false, reason: "Expected series-hardcode at B4 and circular-ref" };
        }
        return { ok: true, detail: "hardcode=B4 cycle=caught" };
      },
    },
  ];
}

const USAGE = [
  "usage:",
  "  node skills/spreadsheet-author/scripts/xlsx-tool.mjs build <spec.json> <out.xlsx> [--force] [--json]",
  "  node skills/spreadsheet-author/scripts/xlsx-tool.mjs inspect <file.xlsx> [--cells] [--json]",
  "  node skills/spreadsheet-author/scripts/xlsx-tool.mjs audit <file.xlsx> [--tieouts <rules.json>] [--recalc auto|required|off] [--allow-uncached] [--fail-on <sev>] [--json]",
  "  node skills/spreadsheet-author/scripts/xlsx-tool.mjs --selftest [--json]",
].join("\n");

const FLAG_SPEC = {
  cells: { type: "boolean", default: false },
  tieouts: { type: "string", default: undefined },
  recalc: { type: "string", default: "auto" },
  "allow-uncached": { type: "boolean", default: false },
  "timeout-ms": { type: "string", default: undefined },
};

export async function runAuditCommand({ file, flags }) {
  if (!file) {
    throw new SkillError(
      makeErrorCode(PREFIX, "USAGE"),
      "Missing required <file.xlsx> path for audit.",
      { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Pass a .xlsx workbook path to audit." }
    );
  }
  const buf = readFileOrThrow(file, "FILE_UNREADABLE", "workbook file");
  const tieouts = flags.tieouts !== undefined
    ? parseJsonOrThrow(readFileOrThrow(flags.tieouts, "TIEOUTS_UNREADABLE", "tieouts file"), "tieouts file")
    : undefined;
  const timeoutMs = flags["timeout-ms"] !== undefined ? Number(flags["timeout-ms"]) : DEFAULT_RECALC_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    throw new SkillError(
      makeErrorCode(PREFIX, "INVALID_TIMEOUT"),
      "--timeout-ms must be >= 1000.",
      { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Pass --timeout-ms 30000 or omit it." }
    );
  }
  const res = await auditWorkbookBuffer(buf, {
    tieouts,
    recalc: flags.recalc || "auto",
    allowUncached: Boolean(flags["allow-uncached"]),
    failOn: flags["fail-on"] || "high",
    timeoutMs,
  });
  if (flags.json) return { data: res, exitCode: res.exit_code };
  return { text: formatAuditHuman(res), exitCode: res.exit_code };
}

export async function main(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    spec: FLAG_SPEC,
    usage: USAGE,
    selftest: buildSelftestCases(),
    ...io,
    async main({ flags, positionals }) {
      const sub = positionals[0];
      if (!sub || !["build", "inspect", "audit"].includes(sub)) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Subcommand must be one of: build, inspect, audit.",
          { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Run with build, inspect, audit, or --selftest." }
        );
      }
      if (sub === "build") {
        const specPath = positionals[1];
        const outPath = positionals[2];
        if (!specPath || !outPath) {
          throw new SkillError(
            makeErrorCode(PREFIX, "USAGE"),
            "build requires <spec.json> and <out.xlsx>.",
            { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Pass build <spec.json> <out.xlsx>." }
          );
        }
        const spec = parseJsonOrThrow(readFileOrThrow(specPath, "SPEC_UNREADABLE", "spec file"), "spec file");
        const built = buildWorkbookBuffer(spec);
        const written = writeFileAtomic(outPath, built.buffer, { force: flags.force, skill: SKILL, prefix: PREFIX });
        const summary = {
          ok: true,
          exit_code: EXIT_CODES.OK,
          output: written.path,
          bytes: written.bytes,
          overwritten: written.overwritten,
          calc_engine: built.calc_engine,
          full_calc_on_load: built.full_calc_on_load,
          sheets: built.sheets,
          formulas_total: built.formulas_total,
          formulas_evaluated: built.formulas_evaluated,
          formulas_unverified: built.formulas_unverified,
        };
        if (flags.json) return { data: summary, exitCode: EXIT_CODES.OK };
        return {
          text: "Wrote " + written.path + " (" + written.bytes + " bytes, " + built.sheets.length + " sheet(s), "
            + built.formulas_evaluated + "/" + built.formulas_total + " formulas evaluated)\n",
          exitCode: EXIT_CODES.OK,
        };
      }
      if (sub === "inspect") {
        const file = positionals[1];
        if (!file) {
          throw new SkillError(
            makeErrorCode(PREFIX, "USAGE"),
            "inspect requires <file.xlsx>.",
            { skill: SKILL, exitCode: EXIT_CODES.USAGE, side_effects: "none", retries_safe: 0, fix: "Pass inspect <file.xlsx>." }
          );
        }
        const buf = readFileOrThrow(file, "FILE_UNREADABLE", "workbook file");
        const res = inspectWorkbookBuffer(buf, { includeCells: Boolean(flags.cells) });
        if (flags.json) return { data: res, exitCode: EXIT_CODES.OK };
        const lines = [
          "Workbook: " + res.sheets.length + " sheet(s), fullCalcOnLoad=" + res.full_calc_on_load
            + ", calc_engine=" + (res.calc_engine || "unknown") + ", macros=" + res.has_macros + ", external_links=" + res.external_links,
        ];
        for (const s of res.sheets) {
          lines.push("  - " + s.name + ": " + s.cell_count + " cells, " + s.formula_count + " formulas (" + s.uncached_formula_count + " uncached)");
        }
        return { text: lines.join("\n") + "\n", exitCode: EXIT_CODES.OK };
      }
      return runAuditCommand({ file: positionals[1], flags });
    },
  });
}

const invoked = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
