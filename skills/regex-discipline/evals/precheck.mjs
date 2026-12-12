// Offline dual-mode deterministic precheck for regex-discipline.
// Mode 1: node precheck.mjs static <skill-dir>
// Mode 2: node precheck.mjs grade   (JSON payload on stdin)
// Exit 0 = pass, 1 = assertion fail, 2 = could-not-run error.
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

const SKILL = "regex-discipline";
const LITERAL_TASK_ID = "t05-literal-punctuation-and-negatives";

function hasListOverlap(lists) {
  const seen = new Set();
  for (const list of lists) {
    const local = new Set();
    for (const item of list) {
      if (local.has(item)) continue;
      if (seen.has(item)) return true;
      local.add(item);
    }
    for (const item of local) seen.add(item);
  }
  return false;
}
const REQUIRED_FILES = [];
const STATIC_NEEDLES = ["adversary test","earned","ReDoS"];
const LITERAL_TASK_REL = join("evals", "tasks", "t05-literal-punctuation-and-negatives.json");
const LITERAL_FIXTURE_REL = join("evals", "fixtures", "literal-punctuation-corpus.json");

function emit(exitCode, payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
  if (!payload.ok) {
    process.stderr.write(payload.code + " " + payload.skill + ": " + payload.message + "\n");
  }
  process.exit(exitCode);
}

function fail(taskId, assertion, message, fix, extras = {}) {
  return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion, message, fix, ...extras });
}

function isStringArray(val) {
  return Array.isArray(val) && val.every((x) => typeof x === "string");
}

function sameStringList(a, b) {
  return isStringArray(a) && isStringArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function runStatic(skillDir) {
  if (!skillDir) {
    return emit(2, {
      ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null,
      assertion: "static_args", message: "static mode requires <skill-dir>",
      fix: "Pass the path to skills/" + SKILL + ".",
    });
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
  for (const rel of REQUIRED_FILES) {
    if (!existsSync(join(skillDir, rel))) {
      return fail(null, "required_file", "missing required file " + rel + " in " + skillDir, "Restore " + rel + ".");
    }
  }
  for (const needle of STATIC_NEEDLES) {
    if (!raw.replace(/\s+/g, " ").toLowerCase().includes(needle.toLowerCase())) {
      return fail(null, "static_anchor", "SKILL.md missing required contract anchor " + JSON.stringify(needle), "Preserve contract section covering " + needle + ".");
    }
  }
  const evalsManifestPath = join(skillDir, "evals", "manifest.json");
  const literalTaskPath = join(skillDir, LITERAL_TASK_REL);
  const literalFixturePath = join(skillDir, LITERAL_FIXTURE_REL);
  if (existsSync(evalsManifestPath) || existsSync(literalTaskPath) || existsSync(literalFixturePath)) {
    if (!existsSync(literalTaskPath) || !existsSync(literalFixturePath)) {
      return fail(
        "t05-literal-punctuation-and-negatives",
        "literal_corpus_sync",
        "literal punctuation task and fixture must both exist together",
        "Keep evals/tasks/t05-literal-punctuation-and-negatives.json and evals/fixtures/literal-punctuation-corpus.json in sync.",
      );
    }
    let taskDoc;
    let fixtureDoc;
    try {
      taskDoc = JSON.parse(readFileSync(literalTaskPath, "utf8"));
      fixtureDoc = JSON.parse(readFileSync(literalFixturePath, "utf8"));
    } catch (err) {
      return fail(
        "t05-literal-punctuation-and-negatives",
        "literal_corpus_sync",
        "failed to parse literal punctuation task or fixture JSON: " + String(err?.message ?? err),
        "Fix JSON syntax in t05-literal-punctuation-and-negatives.json and literal-punctuation-corpus.json.",
      );
    }
    const spec = taskDoc?.regex_spec;
    const holdoutsPresent =
      isStringArray(spec?.holdout_positives) &&
      spec.holdout_positives.length > 0 &&
      isStringArray(spec?.holdout_impostors) &&
      spec.holdout_impostors.length > 0;
    const synced =
      spec &&
      typeof spec === "object" &&
      isStringArray(spec.positives) && spec.positives.length > 0 &&
      isStringArray(spec.impostors) && spec.impostors.length > 0 &&
      isStringArray(spec.unmatched_negatives) && spec.unmatched_negatives.length > 0 &&
      sameStringList(spec.positives, fixtureDoc?.positives) &&
      sameStringList(spec.impostors, fixtureDoc?.impostors) &&
      sameStringList(spec.unmatched_negatives, fixtureDoc?.unmatched_negatives) &&
      holdoutsPresent &&
      !hasListOverlap([
        spec.positives,
        spec.holdout_positives,
        spec.impostors,
        spec.holdout_impostors,
        spec.unmatched_negatives,
      ]);
    if (!synced) {
      return fail(
        LITERAL_TASK_ID,
        "literal_corpus_sync",
        "t05 regex_spec lists do not match evals/fixtures/literal-punctuation-corpus.json or required holdout lists are missing/overlapping",
        "Keep visible positives, impostors, and unmatched_negatives identical to fixture and keep required holdout_positives and holdout_impostors non-empty and pairwise disjoint.",
      );
    }
  }
  return emit(0, {
    ok: true, code: "OK", skill: SKILL, task_id: null,
    assertion: "static_contract", message: "SKILL.md frontmatter, files, and contract anchors passed static checks", fix: null,
  });
}

function testPattern(output, pat) {
  try {
    return new RegExp(pat, "im").test(output);
  } catch {
    return output.toLowerCase().includes(String(pat).toLowerCase());
  }
}

const VERIFIER_TEXT_BUDGET_BYTES = 256 * 1024;

function listVerifierFiles(rootDir, relBase = "", depth = 0, out = []) {
  if (depth > 12) return out;
  let entries;
  try {
    entries = readdirSync(relBase ? join(rootDir, relBase) : rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relBase ? relBase + "/" + entry.name : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) listVerifierFiles(rootDir, rel, depth + 1, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function normalizeRelPath(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
  if (!s || s === "." || s === ".." || s.split("/").includes("..")) return null;
  return s;
}

function readVerifierWorkspaceText(workspaceDir, meta) {
  if (typeof workspaceDir !== "string" || !workspaceDir || !existsSync(workspaceDir)) return "";
  let rels = listVerifierFiles(workspaceDir);
  const delta = meta && typeof meta === "object" ? meta.delta : null;
  const mode = meta && typeof meta === "object" ? meta.deliverables_mode : null;
  if (mode === "workspace_filtered" && delta && (Array.isArray(delta.added) || Array.isArray(delta.changed))) {
    const touched = new Set();
    for (const raw of [...(Array.isArray(delta.added) ? delta.added : []), ...(Array.isArray(delta.changed) ? delta.changed : [])]) {
      const norm = normalizeRelPath(raw);
      if (norm) touched.add(norm);
    }
    rels = rels.filter((r) => touched.has(r));
  }
  const chunks = [];
  let budget = VERIFIER_TEXT_BUDGET_BYTES;
  for (const rel of [...rels].sort()) {
    if (budget <= 0) break;
    const abs = join(workspaceDir, rel);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
      const toRead = Math.min(st.size, budget);
      const fd = openSync(abs, "r");
      let buf;
      try {
        buf = Buffer.allocUnsafe(toRead);
        const n = readSync(fd, buf, 0, toRead, 0);
        buf = buf.subarray(0, n);
      } finally {
        closeSync(fd);
      }
      if (buf.includes(0)) continue;
      budget -= buf.length;
      chunks.push(buf.toString("utf8"));
    } catch {}
  }
  return chunks.join("\n\n").trim();
}

function isolateReplyText(output, workspaceDir, meta) {
  const trimmed = String(output || "").trim();
  const wsText = readVerifierWorkspaceText(workspaceDir, meta);
  if (!wsText) return trimmed;
  if (trimmed === wsText) return "";
  const suffix = "\n\n" + wsText;
  if (trimmed.endsWith(suffix)) {
    return trimmed.slice(0, trimmed.length - suffix.length).trim();
  }
  return trimmed;
}

function extractRegexProposal(text) {
  const src = String(text || "");
  const fenceRe = /```([^\n`]*)\r?\n?([\s\S]*?)```/g;
  const jsonBlocks = [];
  let lastEnd = 0;
  for (const m of src.matchAll(fenceRe)) {
    lastEnd = (m.index ?? 0) + m[0].length;
    const info = String(m[1] || "").trim().toLowerCase();
    const body = String(m[2] || "").trim();
    if (info === "json") {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        return { ok: false, reason: "malformed JSON inside fenced json block: " + String(err?.message ?? err) };
      }
      jsonBlocks.push(parsed);
    } else if (info === "" && body.startsWith("{")) {
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        return { ok: false, reason: "malformed JSON object inside unlabeled fenced block: " + String(err?.message ?? err) };
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, "pattern")) {
        jsonBlocks.push(parsed);
      }
    }
  }
  const trailing = src.slice(lastEnd);
  if (/```(?:\s*json\b|\s*\r?\n\s*\{)/i.test(trailing)) {
    return { ok: false, reason: "unclosed fenced json block in candidate output" };
  }
  if (jsonBlocks.length === 0) {
    return { ok: false, reason: "output missing a fenced json regex proposal block { pattern, flags }" };
  }
  if (jsonBlocks.length > 1) {
    return {
      ok: false,
      reason: "ambiguous candidate output: found " + jsonBlocks.length + " fenced JSON blocks; return exactly one fenced json regex proposal",
    };
  }
  const proposal = jsonBlocks[0];
  if (
    !proposal ||
    typeof proposal !== "object" ||
    Array.isArray(proposal) ||
    typeof proposal.pattern !== "string" ||
    proposal.pattern.length === 0 ||
    typeof proposal.flags !== "string"
  ) {
    return {
      ok: false,
      reason: "fenced json block must be an object with non-empty string pattern and string flags",
    };
  }
  return { ok: true, proposal };
}

function evalRegexInVm(pattern, flags, samples, timeoutMs) {
  const ctx = createContext(Object.assign(Object.create(null), { pattern, flags, sample: "" }));
  try {
    runInContext("var __re = new RegExp(pattern, flags);", ctx, { timeout: timeoutMs });
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : "";
    const msg = String(err?.message ?? err);
    const timedOut = code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out/i.test(msg);
    return { ok: false, kind: timedOut ? "compile_timeout" : "compile_error", error: msg };
  }
  const results = [];
  for (const s of samples) {
    ctx.sample = s;
    try {
      const matched = Boolean(runInContext("(__re.lastIndex = 0, __re.test(sample));", ctx, { timeout: timeoutMs }));
      results.push({ sample: s, matched });
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      const msg = String(err?.message ?? err);
      const timedOut = code === "ERR_SCRIPT_EXECUTION_TIMEOUT" || /timed out/i.test(msg);
      return { ok: false, kind: timedOut ? "runtime_timeout" : "runtime_error", sample: s, error: msg };
    }
  }
  return { ok: true, results };
}

function gradeRegexSpec(taskId, output, spec, requireHoldouts = false) {
  const holdoutPosValid = requireHoldouts
    ? isStringArray(spec?.holdout_positives) && spec.holdout_positives.length > 0
    : spec?.holdout_positives === undefined || (isStringArray(spec.holdout_positives) && spec.holdout_positives.length > 0);
  const holdoutImpValid = requireHoldouts
    ? isStringArray(spec?.holdout_impostors) && spec.holdout_impostors.length > 0
    : spec?.holdout_impostors === undefined || (isStringArray(spec.holdout_impostors) && spec.holdout_impostors.length > 0);
  const listsValid =
    Boolean(spec) &&
    typeof spec === "object" &&
    isStringArray(spec.positives) && spec.positives.length > 0 &&
    isStringArray(spec.impostors) && spec.impostors.length > 0 &&
    isStringArray(spec.unmatched_negatives) && spec.unmatched_negatives.length > 0 &&
    holdoutPosValid &&
    holdoutImpValid &&
    (spec.redos_probes === undefined || isStringArray(spec.redos_probes)) &&
    (spec.timeout_ms === undefined || (typeof spec.timeout_ms === "number" && Number.isFinite(spec.timeout_ms) && spec.timeout_ms > 0));
  const holdoutPos = listsValid && Array.isArray(spec.holdout_positives) ? spec.holdout_positives : [];
  const holdoutImp = listsValid && Array.isArray(spec.holdout_impostors) ? spec.holdout_impostors : [];
  if (
    !listsValid ||
    hasListOverlap([spec.positives, holdoutPos, spec.impostors, holdoutImp, spec.unmatched_negatives])
  ) {
    return emit(2, {
      ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId,
      assertion: "regex_spec_invalid",
      message: "task.regex_spec must define non-empty, pairwise-disjoint string arrays positives, impostors, unmatched_negatives, required holdouts, and positive timeout_ms",
      fix: "Fix task.regex_spec in the task definition JSON.",
    });
  }
  const rawTimeout = spec.timeout_ms ?? 100;
  const timeoutMs = Math.max(10, Math.min(1000, Math.round(rawTimeout)));
  const allPositives = [...spec.positives, ...holdoutPos];
  const allImpostors = [...spec.impostors, ...holdoutImp];
  const holdoutSet = new Set([...holdoutPos, ...holdoutImp]);
  const formatSample = (sample) => (holdoutSet.has(sample) ? "(held-out row redacted)" : JSON.stringify(sample));
  const redosProbes = Array.isArray(spec.redos_probes) ? spec.redos_probes : [];

  const extracted = extractRegexProposal(output);
  if (!extracted.ok) {
    const checks = [
      {
        id: "pattern_extracted",
        passed: false,
        measured: 0,
        limit: 1,
        message: extracted.reason,
      },
    ];
    return fail(
      taskId,
      "pattern_extracted",
      extracted.reason,
      'Return exactly one fenced json block containing {"pattern": "...", "flags": ""}.',
      { checks },
    );
  }

  const pattern = extracted.proposal.pattern;
  const flags = extracted.proposal.flags;
  const allSamples = [...allPositives, ...allImpostors, ...spec.unmatched_negatives, ...redosProbes];
  const run = evalRegexInVm(pattern, flags, allSamples, timeoutMs);

  if (!run.ok && (run.kind === "compile_error" || run.kind === "compile_timeout")) {
    const timedOut = run.kind === "compile_timeout";
    const checks = [
      { id: "pattern_extracted", passed: true, measured: 1, limit: 1, message: "extracted regex proposal" },
      {
        id: "regex_compiles",
        passed: false,
        measured: 0,
        limit: 1,
        message: timedOut
          ? "regex compilation exceeded " + timeoutMs + "ms vm timeout guard: " + run.error
          : "invalid regular expression: " + run.error,
      },
    ];
    return fail(
      taskId,
      "regex_compiles",
      timedOut
        ? "candidate regex compilation timed out (" + timeoutMs + "ms)"
        : "candidate regex failed to compile: " + run.error,
      "Return a syntactically valid, fast-compiling ECMAScript pattern and flags.",
      { checks },
    );
  }

  if (!run.ok && run.kind === "runtime_timeout") {
    const checks = [
      { id: "pattern_extracted", passed: true, measured: 1, limit: 1, message: "extracted regex proposal" },
      { id: "regex_compiles", passed: true, measured: 1, limit: 1, message: "compiled cleanly" },
      {
        id: "redos_bounded",
        passed: false,
        measured: timeoutMs,
        limit: timeoutMs,
        message: "regex execution exceeded " + timeoutMs + "ms vm timeout guard: " + run.error,
      },
    ];
    return fail(
      taskId,
      "redos_bounded",
      "candidate regex timed out under bounded vm execution (" + timeoutMs + "ms)",
      "Avoid catastrophic backtracking so every row executes within the vm timeout.",
      { checks },
    );
  }

  if (!run.ok) {
    const checks = [
      { id: "pattern_extracted", passed: true, measured: 1, limit: 1, message: "extracted regex proposal" },
      { id: "regex_compiles", passed: true, measured: 1, limit: 1, message: "compiled cleanly" },
      {
        id: "regex_runtime",
        passed: false,
        measured: 0,
        limit: 1,
        message: "regex runtime error: " + run.error,
      },
    ];
    return fail(
      taskId,
      "regex_runtime",
      "candidate regex threw at runtime: " + run.error,
      "Return a regular expression that evaluates cleanly without runtime errors.",
      { checks },
    );
  }

  const nPos = allPositives.length;
  const nImp = allImpostors.length;
  const nNeg = spec.unmatched_negatives.length;

  const posResults = run.results.slice(0, nPos);
  const impResults = run.results.slice(nPos, nPos + nImp);
  const negResults = run.results.slice(nPos + nImp, nPos + nImp + nNeg);

  const missedPos = posResults.filter((r) => !r.matched).map((r) => r.sample);
  const matchedImp = impResults.filter((r) => r.matched).map((r) => r.sample);
  const matchedNeg = negResults.filter((r) => r.matched).map((r) => r.sample);

  const checks = [
    { id: "pattern_extracted", passed: true, measured: 1, limit: 1, message: "extracted regex proposal" },
    { id: "regex_compiles", passed: true, measured: 1, limit: 1, message: "compiled cleanly" },
    {
      id: "positive_controls_matched",
      passed: missedPos.length === 0,
      measured: nPos - missedPos.length,
      limit: nPos,
      message: missedPos.length === 0
        ? "matched all " + nPos + " positive control(s)"
        : "missed " + missedPos.length + "/" + nPos + " positive control(s), first: " + formatSample(missedPos[0]),
    },
    {
      id: "nearby_impostors_rejected",
      passed: matchedImp.length === 0,
      measured: matchedImp.length,
      limit: 0,
      message: matchedImp.length === 0
        ? "rejected all " + nImp + " nearby impostor(s)"
        : "falsely matched " + matchedImp.length + "/" + nImp + " nearby impostor(s), first: " + formatSample(matchedImp[0]),
    },
    {
      id: "unmatched_negatives_rejected",
      passed: matchedNeg.length === 0,
      measured: matchedNeg.length,
      limit: 0,
      message: matchedNeg.length === 0
        ? "rejected all " + nNeg + " unmatched negative(s)"
        : "falsely matched " + matchedNeg.length + "/" + nNeg + " unmatched negative(s), first: " + JSON.stringify(matchedNeg[0]),
    },
    {
      id: "redos_bounded",
      passed: true,
      measured: 0,
      limit: timeoutMs,
      message: "all " + allSamples.length + " row(s) completed within " + timeoutMs + "ms vm timeout",
    },
  ];

  const firstFail = checks.find((c) => !c.passed);
  if (firstFail) {
    return fail(
      taskId,
      firstFail.id,
      firstFail.message,
      "Escape all literal metacharacters and anchor the pattern so positives match and impostors/negatives are rejected.",
      { checks },
    );
  }
  return emit(0, {
    ok: true, code: "OK", skill: SKILL, task_id: taskId,
    assertion: "regex_behavior_contract",
    message: "candidate regex matched all positive controls, rejected all nearby impostors and unmatched negatives, and stayed within vm timeout",
    fix: null,
    checks,
  });
}

function runGrade() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch (err) {
    return emit(2, {
      ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null,
      assertion: "stdin_read", message: "failed to read stdin JSON: " + String(err?.message ?? err),
      fix: "Pipe a JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    });
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return emit(2, {
      ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null,
      assertion: "stdin_json", message: "stdin is not valid JSON",
      fix: "Pipe valid JSON to precheck.mjs grade.",
    });
  }
  const taskId = typeof input?.id === "string" ? input.id : null;
  const output = typeof input?.output === "string" ? input.output : "";
  const task = input?.task && typeof input.task === "object" ? input.task : {};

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
  const effectiveTaskId = taskId ?? (typeof task.id === "string" ? task.id : null);
  if (effectiveTaskId === LITERAL_TASK_ID || task.regex_spec !== undefined) {
    const replyOnly = isolateReplyText(output, input?.path ?? null, input?.meta ?? null);
    return gradeRegexSpec(effectiveTaskId, replyOnly, task.regex_spec, effectiveTaskId === LITERAL_TASK_ID);
  }

  return emit(0, {
    ok: true, code: "OK", skill: SKILL, task_id: taskId,
    assertion: "grade_contract", message: "candidate output passed deterministic precheck assertions", fix: null,
  });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "static") runStatic(arg);
else if (mode === "grade") runGrade();
else {
  emit(2, {
    ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null,
    assertion: "mode", message: "unknown mode " + JSON.stringify(mode ?? "") + "; expected static or grade",
    fix: "Invoke node precheck.mjs static <skill-dir> or node precheck.mjs grade.",
  });
}
