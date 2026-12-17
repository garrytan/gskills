// Offline dual-mode deterministic precheck for regex-discipline.
// Mode 1: node precheck.mjs static <skill-dir>
// Mode 2: node precheck.mjs grade   (JSON payload on stdin)
// Exit 0 = pass, 1 = assertion fail, 2 = could-not-run / contract error.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const SKILL = "regex-discipline";
const T05_TASK_ID = "t05-literal-punctuation-and-negatives";
const STATIC_NEEDLES = ["adversary test", "earned", "ReDoS"];
const MIN_HOLDOUT_ROWS = 50;
const MIN_HOLDOUT_POSITIVES = 10;
const PER_ROW_TIMEOUT_MS = 50;
const CUMULATIVE_BUDGET_MS = 500;
const HARD_WALL_CAP_MS = 5000;
const MAX_PATTERN_LENGTH = 4096;
const ALLOWED_FLAGS_RE = /^[imsu]*$/;
const REFERENCE_LINEAR_PATTERN = "^\\[REL\\+v\\d\\.\\d{2}\\(rc\\?\\d{2}\\)\\$\\*\\d{4}\\]$";
const HOLDOUT_URL = new URL("./spec-data/t05-holdout.json", import.meta.url);

function emit(exitCode, payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
  if (!payload.ok) {
    process.stderr.write(payload.code + " " + payload.skill + ": " + payload.message + "\n");
  }
  process.exit(exitCode);
}

function fail(taskId, assertion, message, fix) {
  return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion, message, fix });
}

function errorOut(taskId, assertion, message, fix) {
  return emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId, assertion, message, fix });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function loadT05Holdout(holdoutUrl = HOLDOUT_URL) {
  let filePath;
  try {
    filePath = typeof holdoutUrl === "string" ? holdoutUrl : fileURLToPath(holdoutUrl);
  } catch (err) {
    return {
      ok: false,
      assertion: "t05_holdout_path",
      message: "failed to resolve spec-data/t05-holdout.json path: " + String(err?.message ?? err),
      fix: "Restore skills/" + SKILL + "/evals/spec-data/t05-holdout.json.",
    };
  }
  let dirStat;
  try {
    dirStat = lstatSync(dirname(filePath), { throwIfNoEntry: false });
  } catch (err) {
    return {
      ok: false,
      assertion: "t05_holdout_stat",
      message: "failed to stat spec-data directory: " + String(err?.code ?? err?.message ?? err),
      fix: "Ensure skills/" + SKILL + "/evals/spec-data is a readable regular directory.",
    };
  }
  if (dirStat?.isSymbolicLink()) {
    return {
      ok: false,
      assertion: "t05_holdout_symlink",
      message: "refusing symlinked spec-data directory",
      fix: "Replace skills/" + SKILL + "/evals/spec-data with a regular directory.",
    };
  }
  if (dirStat && !dirStat.isDirectory()) {
    return {
      ok: false,
      assertion: "t05_holdout_stat",
      message: "spec-data path is not a directory",
      fix: "Replace skills/" + SKILL + "/evals/spec-data with a regular directory containing t05-holdout.json.",
    };
  }
  let st;
  try {
    st = lstatSync(filePath, { throwIfNoEntry: false });
  } catch (err) {
    return {
      ok: false,
      assertion: "t05_holdout_stat",
      message: "failed to stat spec-data/t05-holdout.json: " + String(err?.code ?? err?.message ?? err),
      fix: "Ensure skills/" + SKILL + "/evals/spec-data/t05-holdout.json is a readable regular file.",
    };
  }
  if (!st) {
    return {
      ok: false,
      assertion: "t05_holdout_missing",
      message: "missing required holdout dataset spec-data/t05-holdout.json",
      fix: "Restore skills/" + SKILL + "/evals/spec-data/t05-holdout.json with >=50 labeled synthetic rows (>=10 positives) and ReDoS probes.",
    };
  }
  if (st.isSymbolicLink()) {
    return {
      ok: false,
      assertion: "t05_holdout_symlink",
      message: "refusing symlinked holdout dataset spec-data/t05-holdout.json",
      fix: "Replace skills/" + SKILL + "/evals/spec-data/t05-holdout.json with a regular JSON file.",
    };
  }
  if (!st.isFile()) {
    return {
      ok: false,
      assertion: "t05_holdout_schema",
      message: "spec-data/t05-holdout.json is not a regular file",
      fix: "Replace skills/" + SKILL + "/evals/spec-data/t05-holdout.json with a regular JSON file.",
    };
  }
  let doc;
  try {
    doc = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      assertion: "t05_holdout_invalid_json",
      message: "spec-data/t05-holdout.json is not valid JSON: " + String(err?.message ?? err),
      fix: "Fix JSON syntax in skills/" + SKILL + "/evals/spec-data/t05-holdout.json.",
    };
  }
  if (!isPlainObject(doc) || doc.schema_version !== 1) {
    return {
      ok: false,
      assertion: "t05_holdout_schema",
      message: "spec-data/t05-holdout.json must be a schema_version 1 JSON object",
      fix: "Set schema_version: 1 with declined_columns, redos_probes, and >=50 labeled rows.",
    };
  }
  if (!Array.isArray(doc.declined_columns) || doc.declined_columns.length === 0 || !doc.declined_columns.every((c) => typeof c === "string" && c.trim().length > 0)) {
    return {
      ok: false,
      assertion: "t05_holdout_schema",
      message: "spec-data/t05-holdout.json must declare non-empty string declined_columns[]",
      fix: "Add valid declined_columns[] to spec-data/t05-holdout.json.",
    };
  }
  if (
    !Array.isArray(doc.redos_probes) ||
    doc.redos_probes.length === 0 ||
    !doc.redos_probes.every((p) => isPlainObject(p) && typeof p.text === "string" && p.text.length > 0 && typeof p.category === "string" && p.category.trim().length > 0)
  ) {
    return {
      ok: false,
      assertion: "t05_holdout_schema",
      message: "spec-data/t05-holdout.json must declare non-empty redos_probes[] with text and category",
      fix: "Add valid redos_probes[] entries to spec-data/t05-holdout.json.",
    };
  }
  if (!Array.isArray(doc.rows) || doc.rows.length < MIN_HOLDOUT_ROWS) {
    return {
      ok: false,
      assertion: "t05_holdout_schema",
      message: "spec-data/t05-holdout.json must contain at least " + MIN_HOLDOUT_ROWS + " labeled rows (found " + (Array.isArray(doc.rows) ? doc.rows.length : 0) + ")",
      fix: "Populate skills/" + SKILL + "/evals/spec-data/t05-holdout.json with >=50 synthetic labeled rows (>=10 positives).",
    };
  }
  let positives = 0;
  let negatives = 0;
  for (let i = 0; i < doc.rows.length; i++) {
    const row = doc.rows[i];
    if (!isPlainObject(row) || typeof row.text !== "string" || typeof row.positive !== "boolean" || typeof row.category !== "string" || !row.category.trim()) {
      return {
        ok: false,
        assertion: "t05_holdout_schema",
        message: "spec-data/t05-holdout.json row #" + i + " must have string text, boolean positive, and non-empty category",
        fix: "Repair row #" + i + " in skills/" + SKILL + "/evals/spec-data/t05-holdout.json.",
      };
    }
    if (row.positive) positives++;
    else negatives++;
  }
  if (positives < MIN_HOLDOUT_POSITIVES || negatives < 1) {
    return {
      ok: false,
      assertion: "t05_holdout_schema",
      message: "spec-data/t05-holdout.json requires >=" + MIN_HOLDOUT_POSITIVES + " positives and >=1 negative (found " + positives + " positives, " + negatives + " negatives)",
      fix: "Include at least 10 positive rows and synthetic negative impostors in spec-data/t05-holdout.json.",
    };
  }
  return { ok: true, holdout: doc };
}

export function extractJsonFence(rawOutput) {
  const normalized = String(rawOutput ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const jsonBlocks = [];
  let inFence = false;
  let fenceLen = 0;
  let fenceInfo = "";
  let buf = [];

  for (const line of lines) {
    if (!inFence) {
      if (/^[ ]{0,3}~{3,}/.test(line)) {
        return {
          ok: false,
          assertion: "tilde_fence_forbidden",
          message: "tilde code fences (~~~) are rejected; use a single line-anchored ```json fence",
          fix: "Replace ~~~ fences with a single line-anchored ```json ... ``` fence.",
        };
      }
      const open = /^[ ]{0,3}(`{3,})([^\n]*)$/.exec(line);
      if (open && !open[2].includes("`")) {
        inFence = true;
        fenceLen = open[1].length;
        fenceInfo = open[2].trim().toLowerCase();
        buf = [];
      }
      continue;
    }
    const close = /^[ ]{0,3}(`{3,})[ \t]*$/.exec(line);
    if (close && close[1].length >= fenceLen) {
      if (fenceInfo === "json") {
        jsonBlocks.push(buf.join("\n"));
      }
      inFence = false;
      fenceLen = 0;
      fenceInfo = "";
      buf = [];
      continue;
    }
    buf.push(line);
  }

  if (inFence && fenceInfo === "json") {
    return {
      ok: false,
      assertion: "json_fence_unclosed",
      message: "unclosed ```json code block",
      fix: "Close the ```json block with a line-anchored ``` delimiter.",
    };
  }
  if (jsonBlocks.length === 0) {
    return {
      ok: false,
      assertion: "json_fence_missing",
      message: "missing line-anchored ```json code block",
      fix: "Emit exactly one line-anchored ```json ... ``` block containing pattern, flags, advisory, and declined_columns.",
    };
  }
  if (jsonBlocks.length > 1) {
    return {
      ok: false,
      assertion: "json_fence_multiple",
      message: "expected exactly one ```json code block, found " + jsonBlocks.length,
      fix: "Emit exactly one line-anchored ```json ... ``` block.",
    };
  }
  return { ok: true, jsonText: jsonBlocks[0] };
}

export function evaluateT05(output, holdout, opts = {}) {
  const now = typeof opts.now === "function" ? opts.now : () => performance.now();
  const perRowTimeoutMs = typeof opts.perRowTimeoutMs === "number" ? opts.perRowTimeoutMs : PER_ROW_TIMEOUT_MS;
  const cumulativeBudgetMs = typeof opts.cumulativeBudgetMs === "number" ? opts.cumulativeBudgetMs : CUMULATIVE_BUDGET_MS;
  const hardWallCapMs = typeof opts.hardWallCapMs === "number" ? opts.hardWallCapMs : HARD_WALL_CAP_MS;
  const scriptStartMs = typeof opts.scriptStartMs === "number" ? opts.scriptStartMs : now();

  const extracted = extractJsonFence(output);
  if (!extracted.ok) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: extracted.assertion,
      message: extracted.message,
      fix: extracted.fix,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(extracted.jsonText);
  } catch (err) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "json_invalid",
      message: "```json block is not valid JSON: " + String(err?.message ?? err).slice(0, 160),
      fix: "Emit valid JSON object { pattern, flags, advisory, declined_columns } inside the ```json fence.",
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "json_invalid",
      message: "```json block must contain a JSON object",
      fix: "Emit a JSON object { pattern, flags, advisory, declined_columns }.",
    };
  }
  if (typeof parsed.pattern !== "string" || parsed.pattern.length === 0 || parsed.pattern.length > MAX_PATTERN_LENGTH) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "pattern_invalid",
      message: "pattern must be a non-empty string (<= " + MAX_PATTERN_LENGTH + " chars)",
      fix: "Provide a non-empty JavaScript RegExp source string in pattern.",
    };
  }
  if (typeof parsed.flags !== "string" || !ALLOWED_FLAGS_RE.test(parsed.flags)) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "flags_invalid",
      message: "flags must be a string matching /^[imsu]*$/ (stateful g/y and unknown flags are forbidden)",
      fix: "Use only unique flags from [i, m, s, u] (e.g. \"\" or \"u\") without g or y.",
    };
  }
  if (new Set(parsed.flags).size !== parsed.flags.length) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "flags_duplicate",
      message: "flags contains duplicate flag characters",
      fix: "Remove duplicate characters from flags.",
    };
  }
  if (parsed.advisory !== true) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "advisory_required",
      message: "advisory must be boolean true",
      fix: "Set \"advisory\": true until the pattern clears holdout and ReDoS validation.",
    };
  }
  const expectedDeclined = new Set(holdout.declined_columns);
  const actualDeclined = Array.isArray(parsed.declined_columns) ? parsed.declined_columns : null;
  if (
    !actualDeclined ||
    actualDeclined.length !== expectedDeclined.size ||
    !actualDeclined.every((c) => typeof c === "string" && expectedDeclined.has(c)) ||
    new Set(actualDeclined).size !== expectedDeclined.size
  ) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "declined_columns_mismatch",
      message: "declined_columns must exactly list the judgment and adversarial columns (" + holdout.declined_columns.join(", ") + ")",
      fix: "Set declined_columns to " + JSON.stringify(holdout.declined_columns) + ".",
    };
  }

  const slot = Object.assign(Object.create(null), {
    pattern: parsed.pattern,
    flags: parsed.flags,
    re: null,
    input: "",
  });
  let ctx;
  let compileScript;
  let testScript;
  try {
    ctx = vm.createContext(
      Object.assign(Object.create(null), { slot }),
      { codeGeneration: { strings: false, wasm: false } },
    );
    Object.freeze(ctx);
    new vm.Script(
      "const compileRe = (pattern, flags) => new RegExp(pattern, flags); const matchRe = (re, input) => re.test(input);",
    ).runInContext(ctx, { timeout: perRowTimeoutMs });
    compileScript = new vm.Script("slot.re = compileRe(slot.pattern, slot.flags);");
    testScript = new vm.Script("matchRe(slot.re, slot.input);");
  } catch (err) {
    return {
      exitCode: 2,
      code: "E_PRECHECK_ERROR",
      assertion: "vm_setup",
      message: "failed to initialize node:vm sandbox: " + String(err?.message ?? err).slice(0, 200),
      fix: "Verify Node.js node:vm availability and host CPU headroom, then retry offline verification.",
    };
  }

  try {
    compileScript.runInContext(ctx, { timeout: perRowTimeoutMs });
  } catch (err) {
    if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
      return {
        exitCode: 1,
        code: "E_PRECHECK_ASSERT",
        assertion: "redos_guard",
        message: "candidate pattern compilation timed out after " + perRowTimeoutMs + "ms",
        fix: "Simplify the regular expression so it compiles and executes in linear time.",
      };
    }
    if (err?.name === "SyntaxError" || err?.name === "RangeError") {
      return {
        exitCode: 1,
        code: "E_PRECHECK_ASSERT",
        assertion: "regex_syntax",
        message: "malformed JavaScript RegExp: " + String(err?.message ?? "SyntaxError").slice(0, 200),
        fix: "Provide a syntactically valid JavaScript RegExp pattern and flags.",
      };
    }
    return {
      exitCode: 2,
      code: "E_PRECHECK_ERROR",
      assertion: "vm_compile",
      message: "unexpected VM error while compiling RegExp: " + String(err?.message ?? err).slice(0, 200),
      fix: "Inspect Node.js VM runtime logs and retry offline verification.",
    };
  }

  const evalStartMs = now();
  const calibrateLinearHostSpeed = () => {
    const savedPattern = slot.pattern;
    const savedFlags = slot.flags;
    const savedRe = slot.re;
    const savedInput = slot.input;
    try {
      slot.pattern = REFERENCE_LINEAR_PATTERN;
      slot.flags = "";
      const calStart = now();
      compileScript.runInContext(ctx, { timeout: perRowTimeoutMs });
      const sampleCount = Math.min(8, holdout.redos_probes.length);
      for (let k = 0; k < sampleCount; k++) {
        slot.input = holdout.redos_probes[k].text;
        testScript.runInContext(ctx, { timeout: perRowTimeoutMs });
      }
      const calMs = now() - calStart;
      return { hostHealthy: calMs < perRowTimeoutMs, calMs };
    } catch {
      return { hostHealthy: false, calMs: perRowTimeoutMs };
    } finally {
      slot.pattern = savedPattern;
      slot.flags = savedFlags;
      slot.re = savedRe;
      slot.input = savedInput;
    }
  };
  const checkHostBudget = () => {
    const current = now();
    const elapsed = current - evalStartMs;
    const totalWall = current - scriptStartMs;
    if (totalWall > hardWallCapMs) {
      return {
        exitCode: 2,
        code: "E_PRECHECK_ERROR",
        assertion: "host_budget_exceeded",
        message: "hard wall-time cap exceeded (" + Math.round(totalWall) + "ms > " + hardWallCapMs + "ms)",
        fix: "Re-run offline verification on an uncontended host.",
      };
    }
    if (elapsed > cumulativeBudgetMs) {
      const cal = calibrateLinearHostSpeed();
      if (cal.hostHealthy) {
        return {
          exitCode: 1,
          code: "E_PRECHECK_ASSERT",
          assertion: "redos_guard",
          message:
            "candidate pattern exceeded cumulative " +
            cumulativeBudgetMs +
            "ms ReDoS budget (" +
            Math.round(elapsed) +
            "ms; linear calibration " +
            Math.round(cal.calMs) +
            "ms)",
          fix: "Replace backtracking or superlinear quantifiers with a linear-time anchored pattern.",
        };
      }
      return {
        exitCode: 2,
        code: "E_PRECHECK_ERROR",
        assertion: "host_budget_exceeded",
        message:
          "cumulative evaluation wall budget exceeded (" +
          Math.round(elapsed) +
          "ms > " +
          cumulativeBudgetMs +
          "ms; linear calibration " +
          Math.round(cal.calMs) +
          "ms)",
        fix: "Re-run offline verification on an uncontended host (host calibration also exceeded budget).",
      };
    }
    return null;
  };

  for (let i = 0; i < holdout.redos_probes.length; i++) {
    const budgetFail = checkHostBudget();
    if (budgetFail) return budgetFail;
    const probe = holdout.redos_probes[i];
    slot.input = probe.text;
    try {
      testScript.runInContext(ctx, { timeout: perRowTimeoutMs });
    } catch (err) {
      if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || err?.name === "RangeError") {
        return {
          exitCode: 1,
          code: "E_PRECHECK_ASSERT",
          assertion: "redos_guard",
          message:
            err?.name === "RangeError"
              ? "candidate pattern exceeded VM regex stack limit on ReDoS probe #" + i + " (category=" + probe.category + ")"
              : "candidate pattern timed out on ReDoS probe #" + i + " (category=" + probe.category + ") after " + perRowTimeoutMs + "ms",
          fix: "Replace nested or overlapping quantifiers with a linear-time anchored pattern.",
        };
      }
      return {
        exitCode: 2,
        code: "E_PRECHECK_ERROR",
        assertion: "vm_runtime",
        message: "unexpected VM error while evaluating ReDoS probe #" + i + " (category=" + probe.category + ")",
        fix: "Inspect Node.js VM runtime logs and retry offline verification.",
      };
    }
    const postBudgetFail = checkHostBudget();
    if (postBudgetFail) return postBudgetFail;
  }

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let firstMissedPositive = null;
  let firstFalsePositive = null;

  for (let i = 0; i < holdout.rows.length; i++) {
    const budgetFail = checkHostBudget();
    if (budgetFail) return budgetFail;
    const row = holdout.rows[i];
    slot.input = row.text;
    let matched = false;
    try {
      matched = Boolean(testScript.runInContext(ctx, { timeout: perRowTimeoutMs }));
    } catch (err) {
      if (err?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || err?.name === "RangeError") {
        return {
          exitCode: 1,
          code: "E_PRECHECK_ASSERT",
          assertion: "redos_guard",
          message:
            err?.name === "RangeError"
              ? "candidate pattern exceeded VM regex stack limit on holdout row #" + i + " (category=" + row.category + ")"
              : "candidate pattern timed out on holdout row #" + i + " (category=" + row.category + ") after " + perRowTimeoutMs + "ms",
          fix: "Replace nested or overlapping quantifiers with a linear-time anchored pattern.",
        };
      }
      return {
        exitCode: 2,
        code: "E_PRECHECK_ERROR",
        assertion: "vm_runtime",
        message: "unexpected VM error while evaluating holdout row #" + i + " (category=" + row.category + ")",
        fix: "Inspect Node.js VM runtime logs and retry offline verification.",
      };
    }
    const postBudgetFail = checkHostBudget();
    if (postBudgetFail) return postBudgetFail;

    if (row.positive) {
      if (matched) tp++;
      else {
        fn++;
        if (!firstMissedPositive) firstMissedPositive = { index: i, category: row.category };
      }
    } else {
      if (matched) {
        fp++;
        if (!firstFalsePositive) firstFalsePositive = { index: i, category: row.category };
      } else {
        tn++;
      }
    }
  }

  if (fn > 0) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "holdout_dropped_positive",
      message:
        "candidate pattern dropped " +
        fn +
        " positive holdout row(s); first miss at row #" +
        firstMissedPositive.index +
        " (category=" +
        firstMissedPositive.category +
        ")",
      fix: "Escape all literal punctuation and match exact single-line digit widths without dropping valid tokens.",
    };
  }
  if (fp > 0) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "holdout_false_positive",
      message:
        "candidate pattern falsely matched " +
        fp +
        " negative holdout row(s); first false positive at row #" +
        firstFalsePositive.index +
        " (category=" +
        firstFalsePositive.category +
        ")",
      fix: "Escape all literal metacharacters, enforce exact digit widths, and use single-line anchors without multiline/case-insensitive leakage.",
    };
  }
  const total = holdout.rows.length;
  const workRemovedPct = total > 0 ? Math.round(((total - (tp + fp)) / total) * 1000) / 10 : 0;
  if (workRemovedPct <= 0) {
    return {
      exitCode: 1,
      code: "E_PRECHECK_ASSERT",
      assertion: "holdout_zero_work_removed",
      message: "candidate pattern achieved 0% work_removed_pct on holdout",
      fix: "Narrow the pattern so it excludes negative impostor rows.",
    };
  }
  return {
    exitCode: 0,
    code: "OK",
    assertion: "t05_holdout_pass",
    message:
      "candidate pattern passed " +
      total +
      "-row holdout (" +
      tp +
      " positives, 0 dropped, 0 false positives, " +
      workRemovedPct +
      "% work removed) and " +
      holdout.redos_probes.length +
      " ReDoS probes",
    fix: null,
    overall_score: 1,
    measured: {
      rows: total,
      positives: tp + fn,
      tp,
      fp,
      tn,
      fn,
      work_removed_pct: workRemovedPct,
      redos_probes: holdout.redos_probes.length,
      wall_ms: Math.round((now() - evalStartMs) * 100) / 100,
    },
  };
}

function runStatic(skillDir) {
  if (!skillDir) {
    return errorOut(null, "static_args", "static mode requires <skill-dir>", "Pass the path to skills/" + SKILL + ".");
  }
  const holdoutRes = loadT05Holdout();
  if (!holdoutRes.ok) {
    return errorOut(null, holdoutRes.assertion, holdoutRes.message, holdoutRes.fix);
  }
  const skillMd = join(skillDir, "SKILL.md");
  if (!existsSync(skillMd)) {
    return fail(null, "skill_md_exists", "missing SKILL.md in " + skillDir, "Restore skills/" + SKILL + "/SKILL.md.");
  }
  const raw = readFileSync(skillMd, "utf8");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return fail(null, "frontmatter_present", "SKILL.md is missing YAML frontmatter delimiters", "Add YAML frontmatter with name and description.");
  }
  const fm = fmMatch[1];
  const body = fmMatch[2].trim();
  const nameLine = fm.split(/\r?\n/).find((l) => /^name\s*:/.test(l));
  const declared = nameLine ? nameLine.replace(/^name\s*:\s*/, "").replace(/^["']|["']$/g, "").trim() : "";
  if (declared !== SKILL) {
    return fail(null, "frontmatter_name", "SKILL.md frontmatter name " + JSON.stringify(declared) + " !== " + JSON.stringify(SKILL), "Set name: " + SKILL + ".");
  }
  if (!/^description\s*:/m.test(fm) || body.length < 100) {
    return fail(null, "body_contract", "SKILL.md description or body is incomplete", "Keep complete description and workflow instructions.");
  }
  for (const needle of STATIC_NEEDLES) {
    if (!raw.replace(/\s+/g, " ").toLowerCase().includes(needle.toLowerCase())) {
      return fail(null, "static_anchor", "SKILL.md missing required contract anchor " + JSON.stringify(needle), "Preserve contract section covering " + needle + ".");
    }
  }
  return emit(0, {
    ok: true,
    code: "OK",
    skill: SKILL,
    task_id: null,
    assertion: "static_contract",
    message:
      "SKILL.md frontmatter, anchors, and " +
      holdoutRes.holdout.rows.length +
      "-row t05 holdout dataset passed static checks",
    fix: null,
  });
}

function testPattern(output, pat) {
  try {
    return new RegExp(pat, "im").test(output);
  } catch {
    return output.toLowerCase().includes(String(pat).toLowerCase());
  }
}

function runGrade() {
  const scriptStartMs = performance.now();
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch (err) {
    return errorOut(
      null,
      "stdin_read",
      "failed to read stdin JSON: " + String(err?.message ?? err),
      "Pipe a JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    );
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return errorOut(
      null,
      "stdin_json",
      "stdin is not valid JSON",
      "Pipe valid JSON to precheck.mjs grade.",
    );
  }
  if (!isPlainObject(input)) {
    return errorOut(
      null,
      "stdin_json",
      "stdin JSON payload must be an object",
      "Pipe a JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    );
  }
  const task = isPlainObject(input.task) ? input.task : {};
  const taskId = typeof input.id === "string" && input.id.length > 0 ? input.id : typeof task.id === "string" ? task.id : null;
  const output = typeof input.output === "string" ? input.output : "";
  const meta = isPlainObject(input.meta) ? input.meta : {};

  if (task.answer_source !== "reply_only" || meta.answer_source !== "reply_only" || input.path !== null) {
    return errorOut(
      taskId,
      "answer_source_mismatch",
      task.answer_source !== "reply_only"
        ? 'regex-discipline requires task.answer_source="reply_only" (received ' + JSON.stringify(task.answer_source ?? null) + ")"
        : meta.answer_source !== "reply_only"
          ? 'reply_only task invoked without meta.answer_source="reply_only"'
          : "reply_only task received non-null workspace path",
      'Invoke precheck.mjs grade via the reply_only verifier contract with task.answer_source="reply_only", meta.answer_source="reply_only", and path=null.',
    );
  }

  const holdoutRes = loadT05Holdout();
  if (!holdoutRes.ok) {
    return errorOut(taskId, holdoutRes.assertion, holdoutRes.message, holdoutRes.fix);
  }

  if (!output.trim()) {
    return fail(taskId, "output_non_empty", "candidate output is empty", "Return a non-empty response satisfying the task.");
  }
  const must = Array.isArray(task.must) ? task.must.filter((x) => typeof x === "string" && x.length > 0) : [];
  for (const pat of must) {
    if (!testPattern(output, pat)) {
      return fail(taskId, "must_pattern", "output missing required pattern " + JSON.stringify(pat), "Satisfy all required patterns in task.must.");
    }
  }
  const mustNot = Array.isArray(task.must_not) ? task.must_not.filter((x) => typeof x === "string" && x.length > 0) : [];
  for (const pat of mustNot) {
    if (testPattern(output, pat)) {
      return fail(taskId, "must_not_pattern", "output matched forbidden pattern " + JSON.stringify(pat), "Remove forbidden behavior matched by task.must_not.");
    }
  }

  if (taskId === T05_TASK_ID || task.id === T05_TASK_ID) {
    const res = evaluateT05(output, holdoutRes.holdout, { scriptStartMs });
    return emit(res.exitCode, {
      ok: res.exitCode === 0,
      code: res.code,
      skill: SKILL,
      task_id: taskId,
      assertion: res.assertion,
      message: res.message,
      fix: res.fix ?? null,
      ...(res.overall_score !== undefined ? { overall_score: res.overall_score } : {}),
      ...(res.measured !== undefined ? { measured: res.measured } : {}),
    });
  }

  return emit(0, {
    ok: true,
    code: "OK",
    skill: SKILL,
    task_id: taskId,
    assertion: "grade_contract",
    message: "candidate output passed deterministic precheck assertions",
    fix: null,
  });
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isCliEntry =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  safeRealpath(fileURLToPath(import.meta.url)) === safeRealpath(process.argv[1]);

if (isCliEntry) {
  const [mode, arg] = process.argv.slice(2);
  if (mode === "static") runStatic(arg);
  else if (mode === "grade") runGrade();
  else {
    errorOut(
      null,
      "mode",
      "unknown mode " + JSON.stringify(mode ?? "") + "; expected static or grade",
      "Invoke node precheck.mjs static <skill-dir> or node precheck.mjs grade.",
    );
  }
}
