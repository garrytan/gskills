#!/usr/bin/env node
// Deterministic $0 dual-mode precheck for skills/skill-author.
// Executes bundled ../scripts/validate-compose.mjs (in-repo) or ./lib/validate-compose.mjs
// (staged self-contained fallback) in an isolated temp dir; zero network calls, zero paid API keys.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = "skill-author";
const HERE = dirname(fileURLToPath(import.meta.url));
const IN_REPO_VALIDATOR = resolve(HERE, "..", "scripts", "validate-compose.mjs");
const STAGED_VALIDATOR = resolve(HERE, "lib", "validate-compose.mjs");

function resolveValidator() {
  if (existsSync(IN_REPO_VALIDATOR)) return IN_REPO_VALIDATOR;
  if (existsSync(STAGED_VALIDATOR)) return STAGED_VALIDATOR;
  return null;
}

function emit(code, payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
  process.exit(code);
}

function extractBundleJson(text) {
  const candidates = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            try {
              const parsed = JSON.parse(text.slice(i, j + 1));
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.skills)) {
                candidates.push(parsed);
                i = j;
              }
            } catch {}
            break;
          }
        }
      }
    }
  }
  return candidates.length ? candidates[candidates.length - 1] : null;
}

function runStatic(dirArg) {
  const dir = resolve(dirArg || ".");
  const skillMd = join(dir, "SKILL.md");
  if (!existsSync(skillMd)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "skill_md_exists", message: "missing SKILL.md", fix: "Restore skills/skill-author/SKILL.md." });
  }
  const raw = readFileSync(skillMd, "utf8");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!fmMatch) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_delimiters", message: "SKILL.md missing YAML frontmatter", fix: "Add valid YAML frontmatter." });
  }
  const [, fm, body] = fmMatch;
  if (!/^name\s*:\s*skill-author\b/m.test(fm)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_name", message: "frontmatter name mismatch", fix: "Set name: skill-author." });
  }
  for (const h of ["## Phase 1:", "## Phase 2:", "## Phase 3:", "## Phase 4:"]) {
    if (!body.includes(h)) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "phase_heading", message: "missing heading " + h, fix: "Restore " + h });
    }
  }
  if (!existsSync(join(dir, "scripts", "validate-compose.mjs"))) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "validator_exists", message: "missing scripts/validate-compose.mjs", fix: "Restore scripts/validate-compose.mjs." });
  }
  return emit(0, { ok: true, code: "OK", skill: SKILL, task_id: null, assertion: "static_contract", message: "skill-author SKILL.md and validator pass static contract", fix: null });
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
  const taskId = typeof input?.id === "string" ? input.id : null;
  const output = typeof input?.output === "string" ? input.output : "";
  const task = input?.task && typeof input.task === "object" ? input.task : {};
  const exp = task.expected && typeof task.expected === "object" ? task.expected : {};

  if (!output.trim()) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "output_non_empty", message: "candidate output is empty", fix: "Return a JSON bundle with decision, rationale, and skills[]." });
  }
  const bundle = extractBundleJson(output);
  if (!bundle) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "bundle_json", message: "missing JSON bundle with skills[] array", fix: "Emit a fenced json object with decision, rationale, skills[]." });
  }
  const decision = typeof bundle.decision === "string" ? bundle.decision.trim().toLowerCase() : "";
  if (exp.decision && decision !== exp.decision) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "decision_match", message: "expected decision=" + exp.decision + ", got " + JSON.stringify(bundle.decision), fix: "Apply Phase 1 factoring / repair rules accurately." });
  }
  if (typeof exp.skill_count === "number" && bundle.skills.length !== exp.skill_count) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "skill_count", message: "expected " + exp.skill_count + " skill(s), got " + bundle.skills.length, fix: "Return the exact required skill count." });
  }

  if (exp.forbid_composes) {
    const sk = bundle.skills[0];
    const content = typeof sk?.content === "string" ? sk.content : "";
    if (!/^---\r?\n[\s\S]*?\r?\n---/m.test(content) || /^\s*(?:composes|uses)\s*:/m.test(content)) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "inline_no_composes", message: "keep_inline skill must have valid frontmatter and zero composes:/uses: indirection", fix: "Keep the small utility as one inline skill without composes:." });
    }
    const rat = (String(bundle.rationale || "") + "\n" + output).toLowerCase();
    for (const pat of (exp.require_rationale_patterns || [])) {
      if (!rat.includes(String(pat).toLowerCase())) {
        return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "keep_inline_rationale", message: "rationale missing expected Phase 1 threshold concept: " + pat, fix: "Cite the <300-token single-use Phase 1 rule." });
      }
    }
    return emit(0, { ok: true, code: "OK", skill: SKILL, task_id: taskId, assertion: "keep_inline_contract", message: "small utility cleanly kept inline with valid Phase 1 rationale", fix: null });
  }

  const validatorPath = resolveValidator();
  if (!validatorPath) {
    return emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId, assertion: "validator_exists", message: "missing validate-compose.mjs in ../scripts/ or ./lib/", fix: "Restore scripts/validate-compose.mjs or evals/lib/validate-compose.mjs." });
  }

  // Materialize authored skills into an isolated temp directory and run validate-compose.mjs;
  // defer emit() until after finally so rmSync(scratch) always runs on both pass and fail paths.
  const scratch = mkdtempSync(join(tmpdir(), "gskills-author-grade-"));
  let result;
  try {
    const bySlug = new Map();
    for (const item of bundle.skills) {
      const slug = typeof item?.slug === "string" ? item.slug.trim() : "";
      const content = typeof item?.content === "string" ? item.content : "";
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !content.trim()) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "valid_skill_entry", message: "invalid slug or empty SKILL.md content: " + JSON.stringify(slug), fix: "Provide valid kebab-case slugs and complete SKILL.md bodies." } };
        break;
      }
      bySlug.set(slug, content);
      const dir = join(scratch, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), content);
    }
    if (!result && exp.leaf_slug && !bySlug.has(exp.leaf_slug)) {
      result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "leaf_slug_present", message: "missing expected leaf skill " + exp.leaf_slug, fix: "Include leaf skill " + exp.leaf_slug } };
    }
    if (!result && exp.parent_slug && !bySlug.has(exp.parent_slug)) {
      result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_slug_present", message: "missing expected parent skill " + exp.parent_slug, fix: "Include parent skill " + exp.parent_slug } };
    }
    const leafContent = exp.leaf_slug ? bySlug.get(exp.leaf_slug) : "";
    const parentContent = exp.parent_slug ? bySlug.get(exp.parent_slug) : "";
    if (!result && exp.leaf_slug) {
      if (!/^mutating\s*:\s*false\b/m.test(leafContent)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "leaf_readonly", message: "leaf skill must declare mutating: false", fix: "Set mutating: false on the domain-law leaf." } };
      } else if (!/^##\s+Composability Contract\b/m.test(leafContent)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "leaf_contract_section", message: "leaf skill missing ## Composability Contract", fix: "Add ## Composability Contract to leaf SKILL.md." } };
      }
    }
    if (!result && exp.parent_slug) {
      if (!/^composes\s*:/m.test(parentContent)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_composes", message: "parent skill missing canonical composes: frontmatter", fix: "Declare composes: on parent SKILL.md." } };
      } else if (!/^##\s+Composed Skills\b/m.test(parentContent)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_composed_section", message: "parent skill missing ## Composed Skills section", fix: "Add ## Composed Skills to parent SKILL.md." } };
      } else {
        for (const sec of (exp.required_sections || [])) {
          if (!parentContent.includes(sec)) {
            result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_section_pin", message: "parent does not pin required section " + sec, fix: "Pin section " + sec + " in composes[].sections." } };
            break;
          }
        }
      }
    }
    if (!result) {
      let stdout = "";
      let exitCode = 0;
      let execErr = null;
      try {
        stdout = execFileSync(process.execPath, [validatorPath, scratch, "--strict-alias", "--json"], { encoding: "utf8", timeout: 15000 });
      } catch (err) {
        execErr = err;
        exitCode = typeof err?.status === "number" ? err.status : 2;
        stdout = typeof err?.stdout === "string" ? err.stdout : "";
      }
      let report = null;
      try { report = JSON.parse(stdout); } catch {}
      if (execErr?.code === "ETIMEDOUT" || execErr?.signal || !report) {
        result = { code: 2, payload: { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId, assertion: "validator_exec", message: "validate-compose.mjs failed to produce valid JSON report (code=" + String(execErr?.code || exitCode) + ", signal=" + String(execErr?.signal || "none") + ")", fix: "Ensure validate-compose.mjs executes cleanly and emits JSON." } };
      } else if (exitCode !== 0 || (report.errors && report.errors.length > 0) || (report.warnings && report.warnings.length > 0)) {
        const errs = (report.errors || []).map((e) => e.code).join(", ");
        const warns = (report.warnings || []).map((w) => w.code).join(", ");
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "validate_compose_clean", message: "validate-compose.mjs failed (exit=" + exitCode + ", errors=[" + errs + "], warnings=[" + warns + "])", fix: "Fix all composes schema, anchor, prose-drift, and duplication findings." } };
      } else {
        result = { code: 0, payload: { ok: true, code: "OK", skill: SKILL, task_id: taskId, assertion: "grade_contract", message: "authored composable pair passed validate-compose.mjs (0 errors, 0 warnings, engine=" + report.canonical_engine + ")", fix: null } };
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return emit(result.code, result.payload);
}

const [mode, arg] = process.argv.slice(2);
if (mode === "static") runStatic(arg);
else if (mode === "grade") runGrade();
else emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: null, assertion: "mode", message: "unknown mode " + JSON.stringify(mode ?? ""), fix: "Use static <dir> or grade." });
