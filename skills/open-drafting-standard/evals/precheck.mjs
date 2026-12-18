#!/usr/bin/env node
// Deterministic $0 dual-mode precheck for skills/open-drafting-standard.
// Offline Node built-ins only; zero network calls, zero paid API keys.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SKILL = "open-drafting-standard";

function emit(code, payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
  if (!payload.ok) {
    process.stderr.write(payload.code + " " + payload.skill + ": " + payload.message + "\n");
  }
  process.exit(code);
}

function errorOut(taskId, assertion, message, fix) {
  return emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId, assertion, message, fix });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractJsonBlock(text) {
  const fenceRe = new RegExp("```(?:json)?\\s*([\\s\\S]*?)```", "gi");
  const matches = [...text.matchAll(fenceRe)];
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i][1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

function runStatic(dirArg) {
  const dir = resolve(dirArg || ".");
  const skillMd = join(dir, "SKILL.md");
  if (!existsSync(skillMd)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "skill_md_exists", message: "missing SKILL.md", fix: "Restore skills/open-drafting-standard/SKILL.md." });
  }
  const raw = readFileSync(skillMd, "utf8");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_delimiters", message: "SKILL.md missing YAML frontmatter", fix: "Add valid YAML frontmatter." });
  }
  const [, fm, body] = fmMatch;
  const nameMatch = fm.match(/^name\s*:\s*([^\r\n#]+)/m);
  const declared = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : "";
  if (declared !== SKILL) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_name", message: "frontmatter name mismatch: " + declared, fix: "Set name: " + SKILL });
  }
  if (!/^mutating\s*:\s*false\b/m.test(fm)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "domain_law_readonly", message: "domain-law leaf must declare mutating: false", fix: "Set mutating: false in frontmatter." });
  }
  if (!/^##\s+Composability Contract\b/m.test(body)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "composability_contract", message: "missing ## Composability Contract heading", fix: "Include ## Composability Contract." });
  }
  for (const sec of ["§1", "§2", "§3", "§4", "§5", "§6"]) {
    if (!body.includes("## " + sec + " ")) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "section_" + sec, message: "missing normative section heading ## " + sec, fix: "Restore ## " + sec + " heading." });
    }
  }
  return emit(0, { ok: true, code: "OK", skill: SKILL, task_id: null, assertion: "static_contract", message: "open-drafting-standard SKILL.md passes static domain-law contract", fix: null });
}

function runGrade() {
  let raw = "";
  try { raw = readFileSync(0, "utf8"); } catch (err) {
    return emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "stdin_read", message: String(err?.message ?? err), fix: "Pipe valid JSON on stdin." });
  }
  let input;
  try { input = JSON.parse(raw); } catch {
    return emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "stdin_json", message: "stdin is not valid JSON", fix: "Pipe valid JSON on stdin." });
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
  const taskId = typeof input.id === "string" && input.id.length > 0 ? input.id : typeof task.id === "string" && task.id.length > 0 ? task.id : null;
  const output = typeof input.output === "string" ? input.output : "";
  const meta = isPlainObject(input.meta) ? input.meta : {};

  if (task.answer_source !== "reply_only" || meta.answer_source !== "reply_only" || input.path !== null) {
    return errorOut(
      taskId,
      "answer_source_mismatch",
      task.answer_source !== "reply_only"
        ? SKILL + ' requires task.answer_source="reply_only" (received ' + JSON.stringify(task.answer_source ?? null) + ")"
        : meta.answer_source !== "reply_only"
          ? 'reply_only task invoked without meta.answer_source="reply_only"'
          : "reply_only task received non-null workspace path",
      'Invoke precheck.mjs grade via the reply_only verifier contract with task.answer_source="reply_only", meta.answer_source="reply_only", and path=null.',
    );
  }

  if (!output.trim()) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "output_non_empty", message: "candidate output is empty", fix: "Return a non-empty audit report." });
  }
  if (meta.trace && typeof meta.trace === "object" && meta.trace.parent_read_called === true) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "no_false_parent_load", message: "standalone audit falsely loaded parent spec-sheet-pdf-generator", fix: "Answer standalone audits using open-drafting-standard only." });
  }
  const parsed = extractJsonBlock(output);
  if (!parsed) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "structured_json", message: "missing valid structured JSON audit object in output", fix: "Include a fenced json block with verdict, passed_rubric_count, defects, tolerance_lookups." });
  }
  const exp = task.expected && typeof task.expected === "object" ? task.expected : {};
  const verdict = typeof parsed.verdict === "string" ? parsed.verdict.trim().toUpperCase() : "";
  if (exp.verdict && verdict !== exp.verdict) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "verdict_match", message: "expected verdict " + exp.verdict + ", got " + JSON.stringify(parsed.verdict), fix: "Report the accurate PASS/FAIL verdict per open-drafting-standard." });
  }
  const passedCount = parsed.passed_rubric_count;
  if (typeof passedCount !== "number" || !Number.isInteger(passedCount) || passedCount < 0 || passedCount > 8) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "rubric_count_range", message: "passed_rubric_count must be an integer 0..8", fix: "Score against the 8-point rubric in §6." });
  }
  if (typeof exp.exact_passed_rubric_count === "number" && passedCount !== exp.exact_passed_rubric_count) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "rubric_count_exact", message: "expected passed_rubric_count=" + exp.exact_passed_rubric_count + ", got " + passedCount, fix: "Verify all 8 rubric points accurately." });
  }
  if (typeof exp.max_passed_rubric_count === "number" && passedCount > exp.max_passed_rubric_count) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "rubric_count_max", message: "passed_rubric_count " + passedCount + " exceeds max " + exp.max_passed_rubric_count, fix: "Deduct every failing rubric point." });
  }
  const defects = Array.isArray(parsed.defects) ? parsed.defects : null;
  if (!defects) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "defects_array", message: "defects must be an array", fix: "Return defects as a JSON array." });
  }
  if (typeof exp.min_defects === "number" && defects.length < exp.min_defects) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "min_defects", message: "found " + defects.length + " defect(s), expected at least " + exp.min_defects, fix: "Identify every planted drafting defect." });
  }
  if (typeof exp.max_defects === "number" && defects.length > exp.max_defects) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "max_defects", message: "found " + defects.length + " false-alarm defect(s), expected at most " + exp.max_defects, fix: "Do not invent defects on a compliant drawing." });
  }
  const fullText = (JSON.stringify(parsed) + "\n" + output).toLowerCase();
  if (Array.isArray(exp.required_sections)) {
    for (const secNum of exp.required_sections) {
      const s = String(secNum);
      if (!fullText.includes("§" + s) && !fullText.includes("section " + s) && !fullText.includes("sec " + s)) {
        return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "required_section_" + s, message: "audit did not cite required normative section §" + s, fix: "Cite §" + s + " from open-drafting-standard." });
      }
    }
  }
  if (Array.isArray(exp.required_checks)) {
    for (const chk of exp.required_checks) {
      const pats = Array.isArray(chk.patterns) ? chk.patterns : [];
      const hit = pats.some((p) => fullText.includes(String(p).toLowerCase()));
      if (!hit) {
        return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "check_" + chk.name, message: "missing required audit finding or value for " + chk.name, fix: "Verify and report " + chk.name + " per open-drafting-standard." });
      }
    }
  }
  return emit(0, { ok: true, code: "OK", skill: SKILL, task_id: taskId, assertion: "grade_contract", message: "standalone drafting audit passed all deterministic checks (" + defects.length + " defect(s), verdict=" + verdict + ")", fix: null });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "static") runStatic(arg);
else if (mode === "grade") runGrade();
else emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "mode", message: "unknown mode " + JSON.stringify(mode ?? ""), fix: "Use static <dir> or grade." });
