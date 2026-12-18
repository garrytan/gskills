#!/usr/bin/env node
// Deterministic $0 dual-mode precheck for skills/spec-sheet-pdf-generator.
// Prefers hashed self-contained ./lib/spec-sheet.mjs inside evals/ (with ../scripts/spec-sheet.mjs
// fallback only when ./lib/ is absent); zero network calls, zero paid API keys.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = "spec-sheet-pdf-generator";
const HERE = dirname(fileURLToPath(import.meta.url));
const STAGED_SCRIPT = resolve(HERE, "lib", "spec-sheet.mjs");
const IN_REPO_SCRIPT = resolve(HERE, "..", "scripts", "spec-sheet.mjs");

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

async function loadLintSpec() {
  try {
    if (existsSync(STAGED_SCRIPT)) {
      const mod = await import("./lib/spec-sheet.mjs");
      if (typeof mod.lintSpec === "function") return mod.lintSpec;
      emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "lint_script_export", message: "./lib/spec-sheet.mjs does not export lintSpec()", fix: "Sync evals/lib/spec-sheet.mjs from scripts/spec-sheet.mjs." });
    }
    if (existsSync(IN_REPO_SCRIPT)) {
      const mod = await import("../scripts/spec-sheet.mjs");
      if (typeof mod.lintSpec === "function") return mod.lintSpec;
      emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "lint_script_export", message: "../scripts/spec-sheet.mjs does not export lintSpec()", fix: "Ensure scripts/spec-sheet.mjs exports lintSpec()." });
    }
  } catch (err) {
    emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "lint_script_import", message: "failed to import spec-sheet.mjs: " + String(err?.message ?? err), fix: "Check spec-sheet.mjs syntax and staged paths." });
  }
  emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "lint_script_exists", message: "missing spec-sheet.mjs linter in ./lib/ or ../scripts/", fix: "Restore evals/lib/spec-sheet.mjs and scripts/spec-sheet.mjs." });
}

function extractSpecJson(text) {
  const fenceRe = new RegExp("```(?:json)?\\s*([\\s\\S]*?)```", "gi");
  const matches = [...text.matchAll(fenceRe)];
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i][1].trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.part && parsed.sheet) return parsed;
    } catch {}
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.part && parsed.sheet) return parsed;
    } catch {}
  }
  return null;
}

function runStatic(dirArg) {
  const dir = resolve(dirArg || ".");
  const skillMd = join(dir, "SKILL.md");
  if (!existsSync(skillMd)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "skill_md_exists", message: "missing SKILL.md", fix: "Restore skills/spec-sheet-pdf-generator/SKILL.md." });
  }
  const raw = readFileSync(skillMd, "utf8");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_delimiters", message: "SKILL.md missing YAML frontmatter", fix: "Add valid YAML frontmatter." });
  }
  const [, fm, body] = fmMatch;
  if (!/^name\s*:\s*spec-sheet-pdf-generator\b/m.test(fm)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_name", message: "frontmatter name mismatch", fix: "Set name: spec-sheet-pdf-generator." });
  }
  if (!/^composes\s*:/m.test(fm) || !fm.includes("open-drafting-standard")) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "composes_declared", message: "frontmatter must compose open-drafting-standard", fix: "Declare composes: open-drafting-standard in frontmatter." });
  }
  if (!/^##\s+Composed Skills\b/m.test(body)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "composed_skills_section", message: "missing ## Composed Skills fallback section", fix: "Include ## Composed Skills." });
  }
  const bundledScript = join(dir, "scripts", "spec-sheet.mjs");
  if (!existsSync(bundledScript)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "bundled_script_exists", message: "missing scripts/spec-sheet.mjs", fix: "Restore scripts/spec-sheet.mjs." });
  }
  if (existsSync(STAGED_SCRIPT)) {
    if (!readFileSync(bundledScript).equals(readFileSync(STAGED_SCRIPT))) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "staged_lib_parity", message: "evals/lib/spec-sheet.mjs drifted from scripts/spec-sheet.mjs", fix: "Copy scripts/spec-sheet.mjs to evals/lib/spec-sheet.mjs." });
    }
  }
  return emit(0, { ok: true, code: "OK", skill: SKILL, task_id: null, assertion: "static_contract", message: "spec-sheet-pdf-generator passes static composed parent contract", fix: null });
}

async function runGrade() {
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

  const lintSpec = await loadLintSpec();
  const exp = task.expected && typeof task.expected === "object" ? task.expected : {};

  if (!output.trim()) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "output_non_empty", message: "candidate output is empty", fix: "Return repaired spec JSON and build/vision summary." });
  }
  const spec = extractSpecJson(output);
  if (!spec) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "spec_json_present", message: "missing component spec JSON (part + sheet) in candidate output", fix: "Include the repaired spec JSON in a fenced json block." });
  }
  const lint = lintSpec(spec);
  if (exp.require_lint_ok !== false && !lint.ok) {
    const codes = lint.errors.map((e) => e.code + ":" + e.field).slice(0, 6).join(", ");
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "spec_lint_ok", message: "spec-sheet.mjs lint failed (" + lint.errors.length + " error(s)): " + codes, fix: "Fix all drafting lint defects before build." });
  }
  if (exp.part_number && spec?.part?.part_number !== exp.part_number) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "part_number_preserved", message: "expected part_number " + exp.part_number + ", got " + String(spec?.part?.part_number), fix: "Preserve the requested part_number." });
  }
  if (exp.expected_projection && spec?.sheet?.projection !== exp.expected_projection) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "projection_match", message: "expected projection " + exp.expected_projection + ", got " + String(spec?.sheet?.projection), fix: "Set sheet.projection per open-drafting-standard." });
  }
  if (Array.isArray(exp.required_notes) && exp.required_notes.length > 0) {
    const noteItems = Array.isArray(spec.notes) ? spec.notes.filter((x) => typeof x === "string") : [];
    const notesText = noteItems.join("\n");
    for (const token of exp.required_notes) {
      if (!notesText.includes(token)) {
        return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "child_mutation_note", message: "missing required live child-standard note token in spec.notes: " + JSON.stringify(token), fix: "Read the live child open-drafting-standard and place all required tokens in spec.notes[]." });
      }
    }
  }
  if (typeof exp.require_distinct_x_offsets_min_gap === "number") {
    const xDims = (Array.isArray(spec.dimensions) ? spec.dimensions : []).filter((d) => d && d.axis === "x" && d.view === "front");
    if (xDims.length < 2) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "x_offsets_present", message: "fewer than 2 front-view X dimensions", fix: "Retain X dimensions with explicit numeric label_offset_mm." });
    }
    const offsets = [];
    for (const d of xDims) {
      if (typeof d.label_offset_mm !== "number" || !Number.isFinite(d.label_offset_mm) || d.label_offset_mm <= 0) {
        return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "x_offsets_present", message: "front-view X dimension missing positive finite label_offset_mm", fix: "Set positive finite label_offset_mm on every front-view X dimension." });
      }
      offsets.push(d.label_offset_mm);
    }
    offsets.sort((a, b) => a - b);
    for (let i = 1; i < offsets.length; i++) {
      if (offsets[i] - offsets[i - 1] < exp.require_distinct_x_offsets_min_gap) {
        return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "stacked_offset_gap", message: "X dimension offsets too close (" + offsets.join(", ") + " mm; need >= " + exp.require_distinct_x_offsets_min_gap + " mm gap)", fix: "Stagger stacked dimension label_offset_mm by at least 7 mm." });
      }
    }
  }
  if (meta.artifacts && typeof meta.artifacts === "object") {
    if (!meta.artifacts.svg_valid || !meta.artifacts.pdf_valid) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "artifacts_built", message: "SVG/PDF build artifacts missing or invalid", fix: "Run spec-sheet.mjs build after lint passes." });
    }
  }
  if (exp.require_vision_notes) {
    const hasVision = /\b(?:vision|inspect(?:ed|ing|ion)?|rendered|visual(?:ly)?)\b/i.test(output);
    if (!hasVision) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "vision_review_reported", message: "output does not report rendered-page visual inspection", fix: "Inspect the rendered sheet image and report visual QA findings." });
    }
  }
  return emit(0, { ok: true, code: "OK", skill: SKILL, task_id: taskId, assertion: "grade_contract", message: "repaired spec passed spec-sheet.mjs lintSpec (0 errors) and all task checks", fix: null });
}

const [mode, arg] = process.argv.slice(2);
if (mode === "static") runStatic(arg);
else if (mode === "grade") await runGrade();
else emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "mode", message: "unknown mode " + JSON.stringify(mode ?? ""), fix: "Use static <dir> or grade." });
