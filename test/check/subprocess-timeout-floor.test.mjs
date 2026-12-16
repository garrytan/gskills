import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const REQUIRED_TIMEOUT_FLOORS = [
  { path: "test/harness-proof/proof.test.mjs", minMs: 60_000 },
  { path: "test/cases/cut.test.mjs", minMs: 30_000 },
  { path: "test/skills/hackathon-eval/hackathon-eval.test.mjs", minMs: 30_000 },
];

const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "^", "~", "<", ">"]);
const EXPR_KEYWORDS = new Set(["return", "throw", "typeof", "void", "await", "yield", "case", "in", "of", "new", "delete", "else"]);
const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function prevWord(out, endIdx) {
  let j = endIdx;
  while (j >= 0 && /\s/.test(out[j])) j--;
  if (j < 0) return "";
  let k = j;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(out[k])) k--;
  return out.slice(k + 1, j + 1).join("");
}

function canStartRegex(out, controlClosePos) {
  let j = out.length - 1;
  while (j >= 0 && /\s/.test(out[j])) j--;
  if (j < 0) return true;
  if (out[j] === ")") return controlClosePos.has(j);
  if ((out[j] === "+" && out[j - 1] === "+") || (out[j] === "-" && out[j - 1] === "-")) return false;
  if (REGEX_PREV.has(out[j])) return true;
  return EXPR_KEYWORDS.has(prevWord(out, j));
}

function stripSource(source, { blankStrings = true } = {}) {
  const out = [];
  const tplBraces = [];
  const parenStack = [];
  const controlClosePos = new Set();
  let i = 0;
  const n = source.length;
  const pushMasked = (ch) => out.push(ch === "\n" || ch === "\r" ? ch : " ");

  const scanTemplate = () => {
    while (i < n) {
      const ch = source[i];
      if (ch === "\\") {
        if (blankStrings) pushMasked(ch);
        else out.push(ch);
        i++;
        if (i < n) {
          if (blankStrings) pushMasked(source[i]);
          else out.push(source[i]);
          i++;
        }
        continue;
      }
      if (ch === "`") {
        out.push("`");
        i++;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        out.push("$", "{");
        i += 2;
        tplBraces.push(0);
        return;
      }
      if (blankStrings) pushMasked(ch);
      else out.push(ch);
      i++;
    }
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        pushMasked(source[i]);
        i++;
      }
      if (i < n) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      out.push(q);
      i++;
      while (i < n && source[i] !== q) {
        if (source[i] === "\\" && i + 1 < n) {
          if (blankStrings) {
            pushMasked(source[i]);
            pushMasked(source[i + 1]);
          } else {
            out.push(source[i], source[i + 1]);
          }
          i += 2;
        } else {
          if (blankStrings) pushMasked(source[i]);
          else out.push(source[i]);
          i++;
        }
      }
      if (i < n) {
        out.push(q);
        i++;
      }
      continue;
    }
    if (ch === "`") {
      out.push("`");
      i++;
      scanTemplate();
      continue;
    }
    if (ch === "/" && canStartRegex(out, controlClosePos)) {
      out.push("/");
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        if (c === "\\" && i + 1 < n) {
          if (blankStrings) out.push(" ", " ");
          else out.push(c, source[i + 1]);
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          out.push("/");
          i++;
          while (i < n && /[a-z]/i.test(source[i])) {
            out.push(source[i]);
            i++;
          }
          break;
        } else if (c === "\n") {
          out.push("\n");
          i++;
          break;
        }
        if (blankStrings) pushMasked(c);
        else out.push(c);
        i++;
      }
      continue;
    }
    if (ch === "(") {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(prevWord(out, out.length - 1)) ? "control" : "expr");
    } else if (ch === ")") {
      if (parenStack.pop() === "control") controlClosePos.add(out.length);
    }
    if (tplBraces.length > 0) {
      if (ch === "{") tplBraces[tplBraces.length - 1]++;
      else if (ch === "}") {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          out.push("}");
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

function parseNumericMs(raw) {
  const cleaned = String(raw || "").trim().replace(/_/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function checkBunTestImport(noComments, noStrings) {
  const re = /^\s*import\s*\{([^}]*)\}\s*from\s*["']bun:test["']\s*;?/gm;
  let foundDirect = false;
  let foundAlias = false;
  let m;
  while ((m = re.exec(noComments)) !== null) {
    const sliceInNoStrings = noStrings.slice(m.index, m.index + m[0].length);
    if (!/^\s*import\b/.test(sliceInNoStrings)) continue;
    const specs = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const spec of specs) {
      if (spec === "setDefaultTimeout") {
        foundDirect = true;
      } else if (/^setDefaultTimeout\s+as\s+/.test(spec)) {
        foundAlias = true;
      }
    }
  }
  return { foundDirect, foundAlias };
}

function findTopLevelIndices(noStrings) {
  const topLevel = new Set();
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < noStrings.length; i++) {
    const ch = noStrings[i];
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      topLevel.add(i);
    }
  }
  return topLevel;
}

const MIN_PER_TEST_TIMEOUT_MS = 30_000;

function extractCallArgs(noStrings, openParenIdx) {
  const args = [];
  let i = openParenIdx + 1;
  let depth = 1;
  let argStart = i;
  while (i < noStrings.length && depth > 0) {
    const ch = noStrings[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        args.push(noStrings.slice(argStart, i).trim());
        break;
      }
    } else if (ch === "," && depth === 1) {
      args.push(noStrings.slice(argStart, i).trim());
      argStart = i + 1;
    }
    i++;
  }
  return args;
}

function findLowerPerTestTimeouts(noStrings, floorMs = MIN_PER_TEST_TIMEOUT_MS) {
  const hits = [];
  const testCallRe = /(?<![.\w$])(?:test|it)(?:\.(?:only|skip|todo|concurrent|serial))?\s*\(/g;
  let m;
  while ((m = testCallRe.exec(noStrings)) !== null) {
    const openParen = m.index + m[0].length - 1;
    const args = extractCallArgs(noStrings, openParen);
    for (const arg of [args[1], args[2]]) {
      if (!arg) continue;
      const numeric = parseNumericMs(arg);
      if (numeric !== null && numeric < floorMs) {
        hits.push(numeric);
        continue;
      }
      if (arg.startsWith("{") && arg.endsWith("}")) {
        const tm = /\btimeout\s*:\s*(\d[\d_]*)/.exec(arg);
        if (tm) {
          const ms = parseNumericMs(tm[1]);
          if (ms !== null && ms < floorMs) hits.push(ms);
        }
      }
    }
  }
  return hits;
}

export function parseDefaultTimeoutMs(source, perTestFloorMs = MIN_PER_TEST_TIMEOUT_MS) {
  const noComments = stripSource(source, { blankStrings: false });
  const noStrings = stripSource(source, { blankStrings: true });

  const { foundDirect, foundAlias } = checkBunTestImport(noComments, noStrings);
  if (foundAlias || !foundDirect) return null;

  const allCalls = [...noStrings.matchAll(/\bsetDefaultTimeout\s*\(/g)];
  if (allCalls.length !== 1) return null;

  const topLevel = findTopLevelIndices(noStrings);
  const callMatch = allCalls[0];
  if (!topLevel.has(callMatch.index)) return null;

  const lineStart = noStrings.lastIndexOf("\n", callMatch.index) + 1;
  const lineEndIdx = noStrings.indexOf("\n", callMatch.index);
  const line = noStrings.slice(lineStart, lineEndIdx === -1 ? noStrings.length : lineEndIdx).trim();
  const stmtMatch = /^setDefaultTimeout\(\s*(\d[\d_]*)\s*\);?$/.exec(line);
  if (!stmtMatch) return null;

  const ms = parseNumericMs(stmtMatch[1]);
  if (ms === null) return null;

  if (findLowerPerTestTimeouts(noStrings, perTestFloorMs).length > 0) return null;
  return ms;
}

describe("non-install subprocess test timeout floor", () => {
  for (const { path: relPath, minMs } of REQUIRED_TIMEOUT_FLOORS) {
    test(`${relPath} declares top-level setDefaultTimeout >= ${minMs}ms`, () => {
      const absPath = path.join(REPO_ROOT, relPath);
      const source = fs.readFileSync(absPath, "utf8");
      const timeoutMs = parseDefaultTimeoutMs(source);
      expect(timeoutMs).not.toBeNull();
      expect(timeoutMs).toBeGreaterThanOrEqual(minMs);
    });
  }

  test("negative controls reject missing, too-low, commented, string/template, dead-code, aliased, duplicate, and low per-test timeout bypasses", () => {
    const valid = [
      'import { describe, expect, setDefaultTimeout, test } from "bun:test";',
      "setDefaultTimeout(30_000);",
      'test("ok", () => { expect(1).toBe(1); });',
    ].join("\n");
    expect(parseDefaultTimeoutMs(valid, 30_000)).toBe(30_000);

    const cases = {
      missing: 'import { test } from "bun:test";\ntest("x", () => {});',
      commented: 'import { setDefaultTimeout, test } from "bun:test";\n// setDefaultTimeout(30_000);\ntest("x", () => {});',
      inString: 'import { setDefaultTimeout, test } from "bun:test";\nconst s = "\nsetDefaultTimeout(30_000);\n";',
      inTemplate: 'import { setDefaultTimeout, test } from "bun:test";\nconst s = `\nsetDefaultTimeout(30_000);\n`;',
      deadIfFalse: 'import { setDefaultTimeout, test } from "bun:test";\nif (false) {\nsetDefaultTimeout(30_000);\n}',
      uncalledFn: 'import { setDefaultTimeout, test } from "bun:test";\nfunction dead() {\nsetDefaultTimeout(30_000);\n}',
      secondLowerCall: 'import { setDefaultTimeout, test } from "bun:test";\nsetDefaultTimeout(30_000);\nsetDefaultTimeout(1000);',
      objectCommentTrick: 'import { setDefaultTimeout, test } from "bun:test";\nconst x = { a: 1 }; // setDefaultTimeout(30_000)',
      aliasedImport: 'import { setDefaultTimeout as sdt, test } from "bun:test";\nsdt(1000);',
      importInsideString: 'const s = \'import { setDefaultTimeout } from "bun:test";\';\nsetDefaultTimeout(30_000);',
      lowPerTestNumericArg: 'import { setDefaultTimeout, test } from "bun:test";\nsetDefaultTimeout(30_000);\ntest("fast", () => {}, 1000);',
      lowPerTestObjOption: 'import { setDefaultTimeout, test } from "bun:test";\nsetDefaultTimeout(30_000);\ntest("fast", { timeout: 1000 }, () => {});',
      expressionArg: 'import { setDefaultTimeout, test } from "bun:test";\nsetDefaultTimeout(30 * 1000);',
      tooLow: 'import { setDefaultTimeout, test } from "bun:test";\nsetDefaultTimeout(5_000);',
    };

    for (const [name, sample] of Object.entries(cases)) {
      const parsed = parseDefaultTimeoutMs(sample, 30_000);
      if (name === "tooLow") {
        expect(parsed).toBe(5_000);
        expect(parsed).toBeLessThan(30_000);
      } else {
        expect(parsed, name).toBeNull();
      }
    }
  });
});
