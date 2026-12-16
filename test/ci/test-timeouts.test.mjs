import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discover } from "../../tools/ci/install-shards.mjs";

setDefaultTimeout(120_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIN_SUBPROCESS_TIMEOUT_MS = 30_000;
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

function stripSource(source, { blankStrings = false } = {}) {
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

const SUBPROCESS_HELPERS = new Set(["install", "gskills", "run", "shimBin", "fireHook", "git", "commitAll", "publish"]);

function hasNamedImportFrom(codeWithoutComments, specifierPattern, names) {
  const re = /import\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(codeWithoutComments)) !== null) {
    if (!specifierPattern.test(m[2])) continue;
    const imported = m[1]
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
      .filter(Boolean);
    if (imported.some((name) => names.has(name))) return true;
  }
  return false;
}

function spawnsSubprocess(source) {
  const noComments = stripSource(source, { blankStrings: false });
  const noStrings = stripSource(source, { blankStrings: true });
  if (/from\s*["'](?:node:)?child_process["']/.test(noComments)) return true;
  if (hasNamedImportFrom(noComments, /(?:^|\/)helpers\.mjs$/, SUBPROCESS_HELPERS)) return true;
  if (hasNamedImportFrom(noComments, /lib\/install\/main\.mjs$/, new Set(["detectHarnesses"]))) return true;
  if (hasNamedImportFrom(noComments, /lib\/install\/cli\.mjs$/, new Set(["cli"]))) return true;
  if (hasNamedImportFrom(noComments, /runner\/src\/precheck\.ts$/, new Set(["runPrecheck"]))) return true;
  if (/\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/.test(noStrings)) return true;
  return false;
}

function parseTimeoutMs(raw) {
  const cleaned = raw.trim().replace(/_/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function auditTestTimeout(relPath, source) {
  const noComments = stripSource(source, { blankStrings: false });
  const noStrings = stripSource(source, { blankStrings: true });
  const calls = [...noStrings.matchAll(/\bsetDefaultTimeout\s*\(([^)]*)\)/g)].map((m) => m[1]);
  const issues = [];

  if (calls.length > 1) {
    issues.push(relPath + ": duplicate setDefaultTimeout calls (" + calls.length + ")");
  }

  if (!spawnsSubprocess(source)) return issues;

  if (!hasNamedImportFrom(noComments, /^bun:test$/, new Set(["setDefaultTimeout"]))) {
    issues.push(relPath + ": subprocess-spawning test does not import setDefaultTimeout from bun:test");
  }
  if (calls.length === 0) {
    issues.push(relPath + ": subprocess-spawning test is missing setDefaultTimeout(>=" + MIN_SUBPROCESS_TIMEOUT_MS + ")");
    return issues;
  }
  for (const arg of calls) {
    const ms = parseTimeoutMs(arg);
    if (ms === null || ms < MIN_SUBPROCESS_TIMEOUT_MS) {
      issues.push(relPath + ": setDefaultTimeout(" + arg.trim() + ") must be at least " + MIN_SUBPROCESS_TIMEOUT_MS + "ms");
    }
  }
  return issues;
}

describe("subprocess test timeout coverage", () => {
  test("every subprocess-spawning test/install, test/ci, and composable-evals-parity test declares explicit setDefaultTimeout >= 30s without duplication", () => {
    const installFiles = discover(REPO_ROOT);
    const ciDir = path.join(REPO_ROOT, "test", "ci");
    const ciFiles = fs
      .readdirSync(ciDir)
      .filter((f) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(f))
      .sort()
      .map((f) => "test/ci/" + f);
    const targets = [...installFiles, ...ciFiles, "test/skills/composable-evals-parity.test.mjs"];

    const checkedSubprocess = [];
    const findings = [];
    for (const rel of targets) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (spawnsSubprocess(src)) checkedSubprocess.push(rel);
      findings.push(...auditTestTimeout(rel, src));
    }

    expect(findings).toEqual([]);
    expect(checkedSubprocess.length).toBeGreaterThanOrEqual(56);
    expect(checkedSubprocess).toContain("test/install/grok-bot.test.mjs");
    expect(checkedSubprocess).toContain("test/install/hermes.test.mjs");
    expect(checkedSubprocess).toContain("test/install/resolver-only-claude-muse.test.mjs");
    expect(checkedSubprocess).toContain("test/install/resolver-only-foundation.test.mjs");
    expect(checkedSubprocess).toContain("test/install/load-check.test.mjs");
    expect(checkedSubprocess).toContain("test/install/hook.test.mjs");
    expect(checkedSubprocess).toContain("test/install/harnesses.test.mjs");
    expect(checkedSubprocess).toContain("test/install/rollback-options.test.mjs");
    expect(checkedSubprocess).toContain("test/ci/install-plan.test.mjs");
    expect(checkedSubprocess).toContain("test/ci/install-shards.test.mjs");
    expect(checkedSubprocess).toContain("test/skills/composable-evals-parity.test.mjs");
  });

  test("negative controls: catches missing, commented-out, string-only, too-short, duplicate, nested-helper, and git-helper subprocess tests while handling regex/division edge cases and allowing pure unit tests", () => {
    const missing = [
      "import { describe, expect, test } from 'bun:test';",
      "import { install } from './helpers.mjs';",
      "test('spawns installer', () => { install(); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/missing.test.mjs", missing).length).toBeGreaterThan(0);

    for (const helper of ["git", "commitAll", "publish"]) {
      const viaHelper = [
        "import { expect, test } from 'bun:test';",
        "import { " + helper + ", testDir } from '../helpers.mjs';",
        "test('spawns git helper', () => { " + helper + "(testDir('x')); });",
      ].join("\n");
      expect(auditTestTimeout("synthetic/" + helper + ".test.mjs", viaHelper).length, helper).toBeGreaterThan(0);
    }

    const commented = [
      "import { describe, expect, setDefaultTimeout, test } from 'bun:test';",
      "import { spawnSync } from 'node:child_process';",
      "// setDefaultTimeout(120_000);",
      "/* setDefaultTimeout(120_000); */",
      "const fake = 'setDefaultTimeout(120_000)';",
      "test('spawns', () => { spawnSync('true'); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/commented.test.mjs", commented)).toEqual([
      "synthetic/commented.test.mjs: subprocess-spawning test is missing setDefaultTimeout(>=30000)",
    ]);

    const afterRegexWithQuote = [
      "import { expect, test } from 'bun:test';",
      "const re = /'/g;",
      "test('spawns after regex quote', () => { spawnSync('true'); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/regex.test.mjs", afterRegexWithQuote).length).toBeGreaterThan(0);

    const afterControlParenRegex = [
      "import { expect, test } from 'bun:test';",
      "if (ok) /'/g.test(s);",
      "test('spawns after control paren regex', () => { spawnSync('true'); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/control-regex.test.mjs", afterControlParenRegex).length).toBeGreaterThan(0);

    const betweenPostfixDivisions = [
      "import { expect, setDefaultTimeout, test } from 'bun:test';",
      "import { spawnSync } from 'node:child_process';",
      "let a = 4, b = 6;",
      "const x = a++ / 2;",
      "setDefaultTimeout(120_000);",
      "const y = b-- / 2;",
      "test('spawns', () => { expect(x + y).toBeGreaterThan(0); spawnSync('true'); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/postfix-div.test.mjs", betweenPostfixDivisions)).toEqual([]);

    const tooShort = [
      "import { expect, setDefaultTimeout, test } from 'bun:test';",
      "import { runPrecheck } from '../../runner/src/precheck.ts';",
      "setDefaultTimeout(5_000);",
      "test('runs precheck', () => { runPrecheck(); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/too-short.test.mjs", tooShort)).toEqual([
      "synthetic/too-short.test.mjs: setDefaultTimeout(5_000) must be at least 30000ms",
    ]);

    const duplicated = [
      "import { expect, setDefaultTimeout, test } from 'bun:test';",
      "import { gskills } from './helpers.mjs';",
      "setDefaultTimeout(120_000);",
      "setDefaultTimeout(120_000);",
      "test('runs cli', () => { gskills(['status']); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/dup.test.mjs", duplicated)).toEqual([
      "synthetic/dup.test.mjs: duplicate setDefaultTimeout calls (2)",
    ]);

    const valid = [
      "import { expect, setDefaultTimeout, test } from 'bun:test';",
      "import { install } from './helpers.mjs';",
      "setDefaultTimeout(120_000);",
      "test('spawns installer', () => { install(); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/valid.test.mjs", valid)).toEqual([]);

    const pureUnit = [
      "import { expect, test } from 'bun:test';",
      "import { testDir } from './helpers.mjs';",
      "test('pure unit', () => { expect(testDir('x')).toBeTruthy(); });",
    ].join("\n");
    expect(auditTestTimeout("synthetic/pure-unit.test.mjs", pureUnit)).toEqual([]);
  });
});
