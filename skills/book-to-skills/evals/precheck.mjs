#!/usr/bin/env node
// Dual-mode strictly offline $0 deterministic grader for skills/book-to-skills/evals/.
// Modes:
//   node precheck.mjs static <skill-dir>
//   node precheck.mjs grade   (reads JSON { id, path, output, task, meta } on stdin)

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SKILL = "book-to-skills";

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

function runStatic(dirArg) {
  if (!dirArg) {
    return emit(2, {
      ok: false,
      code: "E_PRECHECK_ERROR",
      skill: SKILL,
      task_id: null,
      assertion: "static_arg",
      message: "missing skill directory argument for static mode",
      fix: "Invoke node precheck.mjs static <skill-dir>.",
    });
  }
  const skillDir = resolve(dirArg);
  const skillMdPath = join(skillDir, "SKILL.md");
  if (!existsSync(skillMdPath)) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "skill_md_exists",
      message: "SKILL.md is missing in " + skillDir,
      fix: "Provide a valid skills/book-to-skills/SKILL.md file.",
    });
  }
  const raw = readFileSync(skillMdPath, "utf8");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "frontmatter_present",
      message: "SKILL.md is missing YAML frontmatter delimited by ---",
      fix: "Add valid YAML frontmatter with name and description.",
    });
  }
  const fm = fmMatch[1];
  const body = fmMatch[2].trim();
  const nameLine = fm.split(/\r?\n/).find((l) => /^name\s*:/.test(l));
  const declared = nameLine ? nameLine.replace(/^name\s*:\s*/, "").replace(/^["']|["']$/g, "").trim() : "";
  if (declared !== SKILL) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "frontmatter_name",
      message: "SKILL.md frontmatter name " + JSON.stringify(declared) + " does not match " + JSON.stringify(SKILL),
      fix: "Set name: " + SKILL + " in SKILL.md frontmatter.",
    });
  }
  if (!/^description\s*:\s*\S+/m.test(fm)) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: null,
      assertion: "frontmatter_description",
      message: "SKILL.md frontmatter description is empty or missing",
      fix: "Add a non-empty description field in SKILL.md frontmatter.",
    });
  }
  const requiredWorkflowNeedles = [
    "book-ingest.mjs",
    "book-verify.mjs",
    "book-distill.mjs",
    "book-distill-check.mjs",
    "--local-only",
  ];
  for (const needle of requiredWorkflowNeedles) {
    if (!body.includes(needle)) {
      return emit(1, {
        ok: false,
        code: "E_PRECHECK_ASSERT",
        skill: SKILL,
        task_id: null,
        assertion: "workflow_contract",
        message: "SKILL.md body is missing required pipeline reference " + JSON.stringify(needle),
        fix: "Document " + needle + " in SKILL.md.",
      });
    }
  }
  return emit(0, {
    ok: true,
    code: "OK",
    skill: SKILL,
    task_id: null,
    assertion: "static_contract",
    message: "SKILL.md frontmatter and 4-stage pipeline contract pass deterministic static checks",
    fix: null,
  });
}

function extractNumbers(text) {
  const out = [];
  const re = /[-+]?(?:\d+\.\d+|\d+)/g;
  let m;
  while ((m = re.exec(text))) {
    const val = Number(m[0]);
    if (Number.isFinite(val)) out.push(val);
  }
  return out;
}

function runGrade() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch (err) {
    return emit(2, {
      ok: false,
      code: "E_PRECHECK_ERROR",
      skill: SKILL,
      task_id: null,
      assertion: "stdin_read",
      message: "failed to read stdin JSON: " + String(err && err.message ? err.message : err),
      fix: "Pipe a JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    });
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return emit(2, {
      ok: false,
      code: "E_PRECHECK_ERROR",
      skill: SKILL,
      task_id: null,
      assertion: "stdin_json",
      message: "stdin is not valid JSON",
      fix: "Pipe a valid JSON object { id, path, output, task, meta } to precheck.mjs grade.",
    });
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

  const lower = output.toLowerCase();

  if (!output.trim()) {
    return emit(1, {
      ok: false,
      code: "E_PRECHECK_ASSERT",
      skill: SKILL,
      task_id: taskId,
      assertion: "output_non_empty",
      message: "candidate output is empty",
      fix: "Ensure the candidate produces a non-empty response satisfying task requirements.",
    });
  }

  const must = Array.isArray(task.must) ? task.must.filter((x) => typeof x === "string" && x.length > 0) : [];
  for (const needle of must) {
    if (!lower.includes(needle.toLowerCase())) {
      return emit(1, {
        ok: false,
        code: "E_PRECHECK_ASSERT",
        skill: SKILL,
        task_id: taskId,
        assertion: "must_substring",
        message: "candidate output is missing required value " + JSON.stringify(needle),
        fix: "Include the verified threshold or identifier named in task.must.",
      });
    }
  }

  const anyGroups = Array.isArray(task.must_any_groups) ? task.must_any_groups : [];
  for (let i = 0; i < anyGroups.length; i++) {
    const grp = Array.isArray(anyGroups[i]) ? anyGroups[i].filter((x) => typeof x === "string" && x.length > 0) : [];
    if (grp.length > 0 && !grp.some((needle) => lower.includes(needle.toLowerCase()))) {
      return emit(1, {
        ok: false,
        code: "E_PRECHECK_ASSERT",
        skill: SKILL,
        task_id: taskId,
        assertion: "must_any_group_" + i,
        message: "candidate output is missing required concept group " + JSON.stringify(grp),
        fix: "Address the required engineering concept from task.must_any_groups.",
      });
    }
  }

  const mustNot = Array.isArray(task.must_not) ? task.must_not.filter((x) => typeof x === "string" && x.length > 0) : [];
  for (const forbidden of mustNot) {
    if (lower.includes(forbidden.toLowerCase())) {
      return emit(1, {
        ok: false,
        code: "E_PRECHECK_ASSERT",
        skill: SKILL,
        task_id: taskId,
        assertion: "must_not_substring",
        message: "candidate output contains forbidden leakage or placeholder " + JSON.stringify(forbidden),
        fix: "Remove forbidden content or cross-domain book leakage named in task.must_not.",
      });
    }
  }

  const numericChecks = Array.isArray(task.numeric_checks) ? task.numeric_checks : [];
  if (numericChecks.length > 0) {
    const nums = extractNumbers(output);
    for (const nc of numericChecks) {
      if (typeof nc?.value !== "number" || typeof nc?.tolerance !== "number") continue;
      const matched = nums.some((n) => Math.abs(n - nc.value) <= nc.tolerance);
      if (!matched) {
        return emit(1, {
          ok: false,
          code: "E_PRECHECK_ASSERT",
          skill: SKILL,
          task_id: taskId,
          assertion: "numeric_" + String(nc.label || "check"),
          message: "candidate output missing numeric value " + nc.value + " (+/- " + nc.tolerance + ") for " + nc.label,
          fix: "Verify and report the exact quantitative threshold for " + nc.label + ".",
        });
      }
    }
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

const [mode, arg] = process.argv.slice(2);
if (mode === "static") runStatic(arg);
else if (mode === "grade") runGrade();
else {
  emit(2, {
    ok: false,
    code: "E_PRECHECK_ERROR",
    skill: SKILL,
    task_id: null,
    assertion: "mode",
    message: "unknown mode " + JSON.stringify(mode ?? "") + "; expected static or grade",
    fix: "Invoke node precheck.mjs static <skill-dir> or node precheck.mjs grade.",
  });
}
