#!/usr/bin/env node
// Deterministic $0 dual-mode precheck for skills/skill-author.
// Prefers hashed self-contained ./lib/validate-compose.mjs inside evals/ (with ../scripts/
// fallback only if ./lib/ is absent) and enforces offline canonical composes/duplication and
// composes/prose-drift parity so staged grading is never weaker than in-repo grading.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKILL = "skill-author";
const HERE = dirname(fileURLToPath(import.meta.url));
const STAGED_VALIDATOR = resolve(HERE, "lib", "validate-compose.mjs");
const IN_REPO_VALIDATOR = resolve(HERE, "..", "scripts", "validate-compose.mjs");
const NORMATIVE_LINE_RE = /\b(?:must|never|shall|always|required|do not|don't|forbid|prohibit|mandatory|tolerance|datum)\b|±/i;

const SKILL_ROOT_MARKER = resolve(HERE, "..", "SKILL.md");

function resolveValidator() {
  if (existsSync(SKILL_ROOT_MARKER) && existsSync(IN_REPO_VALIDATOR)) return IN_REPO_VALIDATOR;
  if (existsSync(STAGED_VALIDATOR)) return STAGED_VALIDATOR;
  return null;
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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

function splitFrontmatter(text) {
  const m = String(text || "").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!m) return null;
  return { fm: m[1], body: m[2] || "" };
}

const ALLOWED_COMPOSES_KEYS = new Set(["skill", "mode", "sections", "role"]);
const ALLOWED_COMPOSES_MODES = new Set(["required", "optional"]);
const QUALIFIED_SLUG_RE = /^(?:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseComposesStrictFromFm(fm) {
  const lines = String(fm || "").replace(/\r\n/g, "\n").split("\n");
  const entries = [];
  const schemaErrors = [];
  let inComposes = false;
  let baseIndent = 0;
  let itemIndent = -1;
  let inSectionsList = false;
  let sectionsIndent = -1;
  let entryCount = 0;
  let currentEntry = null;

  const flushEntry = () => {
    if (!currentEntry) return;
    if (!currentEntry.skill) {
      schemaErrors.push("composes/schema: entry " + currentEntry.index + " missing skill");
    } else if (!QUALIFIED_SLUG_RE.test(currentEntry.skill)) {
      schemaErrors.push("composes/schema: invalid skill slug " + currentEntry.skill);
    } else {
      entries.push({ skill: currentEntry.skill, mode: currentEntry.mode || "required" });
    }
    currentEntry = null;
  };

  for (const line of lines) {
    if (!inComposes) {
      const m = /^(\s*)composes\s*:\s*(.*)$/.exec(line);
      if (m) {
        inComposes = true;
        baseIndent = m[1].length;
        const inline = m[2].trim();
        if (inline.startsWith("[") && inline.endsWith("]")) {
          for (const part of inline.slice(1, -1).split(",")) {
            const s = part.trim().replace(/^["']|["']$/g, "");
            if (s) {
              entryCount++;
              if (!QUALIFIED_SLUG_RE.test(s)) schemaErrors.push("composes/schema: invalid skill slug " + s);
              else entries.push({ skill: s, mode: "required" });
            }
          }
          inComposes = false;
        } else if (inline && !inline.startsWith("#")) {
          schemaErrors.push("composes/schema: scalar value not allowed");
          inComposes = false;
        }
      }
      continue;
    }
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent && !/^\s*-/.test(line)) {
      flushEntry();
      inComposes = false;
      continue;
    }
    if (inSectionsList && indent > sectionsIndent && /^\s*-\s+/.test(line)) continue;
    if (inSectionsList && indent <= sectionsIndent) inSectionsList = false;

    const dashMatch = /^(\s*)-\s*(.*)$/.exec(line);
    if (dashMatch && (itemIndent < 0 || dashMatch[1].length <= itemIndent)) {
      flushEntry();
      itemIndent = dashMatch[1].length;
      entryCount++;
      const rest = dashMatch[2].trim();
      const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(rest);
      if (kv) {
        currentEntry = { index: entryCount, skill: null, mode: "required" };
        const key = kv[1];
        const val = kv[2].trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
        if (!ALLOWED_COMPOSES_KEYS.has(key)) {
          schemaErrors.push("composes/schema: unknown key " + key);
        } else if (key === "skill") {
          currentEntry.skill = val;
        } else if (key === "mode") {
          if (!ALLOWED_COMPOSES_MODES.has(val)) schemaErrors.push("composes/schema: invalid mode " + val);
          else currentEntry.mode = val;
        } else if (key === "sections" && !val) {
          inSectionsList = true;
          sectionsIndent = itemIndent + 2;
        }
      } else {
        const bare = rest.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
        if (!QUALIFIED_SLUG_RE.test(bare)) schemaErrors.push("composes/schema: invalid skill slug " + bare);
        else entries.push({ skill: bare, mode: "required" });
      }
      continue;
    }

    const kv = /^(\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (kv && currentEntry) {
      const key = kv[2];
      const val = kv[3].trim().replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
      if (!ALLOWED_COMPOSES_KEYS.has(key)) {
        schemaErrors.push("composes/schema: unknown key " + key);
      } else if (key === "skill") {
        currentEntry.skill = val;
      } else if (key === "mode") {
        if (!ALLOWED_COMPOSES_MODES.has(val)) schemaErrors.push("composes/schema: invalid mode " + val);
        else currentEntry.mode = val;
      } else if (key === "sections" && !val) {
        inSectionsList = true;
        sectionsIndent = kv[1].length;
      }
    }
  }
  flushEntry();
  if (entryCount > 8) schemaErrors.push("composes/schema: exceeds max 8 entries");
  const seenBare = new Set();
  for (const e of entries) {
    const bare = e.skill.includes(":") ? e.skill.slice(e.skill.indexOf(":") + 1) : e.skill;
    if (seenBare.has(bare)) schemaErrors.push("composes/duplicate: " + bare);
    seenBare.add(bare);
  }
  return { entries, schemaErrors };
}

function extractComposedSkillsSection(body) {
  if (typeof body !== "string" || !body) return null;
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let start = -1;
  let startLevel = 2;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) inFence = false;
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line) || /^ {0,3}(~{3,})/.exec(line);
    if (open) { inFence = true; fenceChar = open[1][0]; fenceLen = open[1].length; continue; }
    const hm = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].trim().toLowerCase();
      if (start < 0) {
        if (title === "composed skills") { start = i + 1; startLevel = level; }
      } else if (level <= startLevel) {
        return lines.slice(start, i).join("\n");
      }
    }
  }
  return start >= 0 ? lines.slice(start).join("\n") : null;
}

function stripNonProseForDuplication(body) {
  if (typeof body !== "string" || !body) return [];
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let skipComposed = false;
  let skipLevel = 2;
  for (const line of lines) {
    if (inFence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) inFence = false;
      continue;
    }
    const open = /^ {0,3}(`{3,})[^`]*$/.exec(line) || /^ {0,3}(~{3,})/.exec(line);
    if (open) { inFence = true; fenceChar = open[1][0]; fenceLen = open[1].length; continue; }
    const hm = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      const title = hm[2].trim().toLowerCase();
      if (title === "composed skills") { skipComposed = true; skipLevel = level; continue; }
      if (skipComposed && level <= skipLevel) skipComposed = false;
      continue;
    }
    if (skipComposed) continue;
    const trimmed = line.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function tokenizeWords(lines) {
  return lines.join(" ").toLowerCase().replace(/[^\p{L}\p{N}\s±-]/gu, " ").split(/\s+/).filter((w) => w.length > 0);
}

function ngramsOf(words, n = 5) {
  const set = new Set();
  for (let i = 0; i <= words.length - n; i++) set.add(words.slice(i, i + n).join(" "));
  return set;
}

function normalizeNormativeLine(line) {
  return line.replace(/^[-*+]\s+|^\d+[.)]\s+/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function checkBodyDuplication(parentBody, childBody) {
  const parentLines = stripNonProseForDuplication(parentBody);
  const childLines = stripNonProseForDuplication(childBody);
  if (!parentLines.length || !childLines.length) return { duplicated: false, overlapRatio: 0, sharedNormativeLines: 0 };
  const childNgrams = ngramsOf(tokenizeWords(childLines), 5);
  const parentNgrams = ngramsOf(tokenizeWords(parentLines), 5);
  let overlapCount = 0;
  if (childNgrams.size >= 25) {
    for (const g of childNgrams) if (parentNgrams.has(g)) overlapCount++;
  }
  const overlapRatio = childNgrams.size > 0 ? overlapCount / childNgrams.size : 0;
  const childNorm = new Set();
  for (const line of childLines) {
    const norm = normalizeNormativeLine(line);
    if (norm.length >= 24 && NORMATIVE_LINE_RE.test(norm)) childNorm.add(norm);
  }
  const seen = new Set();
  for (const line of parentLines) {
    const norm = normalizeNormativeLine(line);
    if (childNorm.has(norm)) seen.add(norm);
  }
  const duplicated = (childNgrams.size >= 25 && overlapRatio >= 0.15) || seen.size >= 3;
  return { duplicated, overlapRatio: Number(overlapRatio.toFixed(4)), sharedNormativeLines: seen.size };
}

function mentionsSlugWithBoundary(text, slug) {
  if (!text || !slug) return false;
  const re = new RegExp("(?<![a-z0-9-])" + escapeRegex(slug) + "(?![a-z0-9-])", "i");
  return re.test(text);
}

function checkCanonicalPairParity(bySlug) {
  const errors = [];
  for (const [slug, rawContent] of bySlug.entries()) {
    const split = splitFrontmatter(rawContent);
    if (!split) continue;
    const { entries, schemaErrors } = parseComposesStrictFromFm(split.fm);
    for (const se of schemaErrors) errors.push(se);
    if (!entries.length) continue;
    const secText = extractComposedSkillsSection(split.body);
    for (const entry of entries) {
      const rawTarget = entry.skill;
      const bare = rawTarget.includes(":") ? rawTarget.slice(rawTarget.indexOf(":") + 1) : rawTarget;
      if (entry.mode === "required") {
        if (!secText || (!mentionsSlugWithBoundary(secText, bare) && !mentionsSlugWithBoundary(secText, rawTarget))) {
          errors.push("composes/prose-drift:" + slug + "->" + bare);
        }
      }
      const childRaw = bySlug.get(bare);
      if (childRaw) {
        const childSplit = splitFrontmatter(childRaw);
        if (childSplit) {
          const dup = checkBodyDuplication(split.body, childSplit.body);
          if (dup.duplicated) {
            errors.push("composes/duplication:" + slug + "->" + bare + "(norm=" + dup.sharedNormativeLines + ",overlap=" + dup.overlapRatio + ")");
          }
        }
      }
    }
  }
  return errors;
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
  const split = splitFrontmatter(raw);
  if (!split) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_delimiters", message: "SKILL.md missing YAML frontmatter", fix: "Add valid YAML frontmatter." });
  }
  if (!/^name\s*:\s*skill-author\b/m.test(split.fm)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "frontmatter_name", message: "frontmatter name mismatch", fix: "Set name: skill-author." });
  }
  for (const h of ["## Phase 1:", "## Phase 2:", "## Phase 3:", "## Phase 4:"]) {
    if (!split.body.includes(h)) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "phase_heading", message: "missing heading " + h, fix: "Restore " + h });
    }
  }
  const bundledValidator = join(dir, "scripts", "validate-compose.mjs");
  if (!existsSync(bundledValidator)) {
    return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "validator_exists", message: "missing scripts/validate-compose.mjs", fix: "Restore scripts/validate-compose.mjs." });
  }
  if (existsSync(STAGED_VALIDATOR)) {
    if (!readFileSync(bundledValidator).equals(readFileSync(STAGED_VALIDATOR))) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: null, assertion: "staged_lib_parity", message: "evals/lib/validate-compose.mjs drifted from scripts/validate-compose.mjs", fix: "Copy scripts/validate-compose.mjs to evals/lib/validate-compose.mjs." });
    }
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
    const slug = typeof sk?.slug === "string" ? sk.slug.trim() : "";
    const content = typeof sk?.content === "string" ? sk.content : "";
    const split = splitFrontmatter(content);
    if (!slug || slug.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !split || !split.body.trim()) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "inline_valid_skill", message: "keep_inline skill must have a valid kebab-case slug, leading YAML frontmatter, and non-empty body", fix: "Provide a valid slug and complete SKILL.md with leading frontmatter." });
    }
    if (/^\s*(?:composes|uses)\s*:/m.test(split.fm)) {
      return emit(1, { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "inline_no_composes", message: "keep_inline skill must have zero composes:/uses: indirection in frontmatter", fix: "Keep the small utility as one inline skill without composes:." });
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
    return emit(2, { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId, assertion: "validator_exists", message: "missing validate-compose.mjs in ./lib/ or ../scripts/", fix: "Restore evals/lib/validate-compose.mjs and scripts/validate-compose.mjs." });
  }

  // Materialize authored skills into an isolated temp directory and run validate-compose.mjs
  // plus canonical offline prose-drift and duplication parity checks; defer emit() until after finally.
  const scratch = mkdtempSync(join(tmpdir(), "gskills-author-grade-"));
  let result;
  try {
    const bySlug = new Map();
    for (const item of bundle.skills) {
      const slug = typeof item?.slug === "string" ? item.slug.trim() : "";
      const content = typeof item?.content === "string" ? item.content : "";
      if (!slug || slug.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !content.trim()) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "valid_skill_entry", message: "invalid slug or empty SKILL.md content: " + JSON.stringify(slug), fix: "Provide valid kebab-case slugs (<=128 chars) and complete SKILL.md bodies." } };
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
    const leafSplit = exp.leaf_slug ? splitFrontmatter(bySlug.get(exp.leaf_slug)) : null;
    const parentSplit = exp.parent_slug ? splitFrontmatter(bySlug.get(exp.parent_slug)) : null;
    if (!result && exp.leaf_slug) {
      if (!leafSplit || !/^mutating\s*:\s*false\b/m.test(leafSplit.fm)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "leaf_readonly", message: "leaf skill must declare mutating: false in YAML frontmatter", fix: "Set mutating: false on the domain-law leaf." } };
      } else if (!/^##\s+Composability Contract\b/m.test(leafSplit.body)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "leaf_contract_section", message: "leaf skill missing ## Composability Contract", fix: "Add ## Composability Contract to leaf SKILL.md." } };
      }
    }
    if (!result && exp.parent_slug) {
      if (!parentSplit || !/^composes\s*:/m.test(parentSplit.fm)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_composes", message: "parent skill missing canonical composes: frontmatter", fix: "Declare composes: on parent SKILL.md." } };
      } else if (!/^##\s+Composed Skills\b/m.test(parentSplit.body)) {
        result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_composed_section", message: "parent skill missing ## Composed Skills section", fix: "Add ## Composed Skills to parent SKILL.md." } };
      } else {
        for (const sec of (exp.required_sections || [])) {
          if (!parentSplit.fm.includes(sec)) {
            result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "parent_section_pin", message: "parent frontmatter does not pin required section " + sec, fix: "Pin section " + sec + " in composes[].sections." } };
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
      const validReportObj = report && typeof report === "object" && !Array.isArray(report);
      const isInfraCode = validReportObj && typeof report.code === "string" && report.code !== "OK" && report.code !== "SA_COMPOSE_FAILED";
      if (execErr?.code === "ETIMEDOUT" || execErr?.signal || !validReportObj || exitCode === 2 || isInfraCode) {
        result = { code: 2, payload: { ok: false, code: "E_PRECHECK_ERROR", skill: SKILL, task_id: taskId, assertion: "validator_exec", message: "validate-compose.mjs infra/usage error (exit=" + exitCode + ", code=" + String(report?.code || execErr?.code || "invalid_json") + ", signal=" + String(execErr?.signal || "none") + ")", fix: "Ensure validate-compose.mjs executes cleanly and emits a valid validation report." } };
      } else {
        const parityErrors = checkCanonicalPairParity(bySlug);
        const allErrs = [...(report.errors || []).map((e) => e.code), ...parityErrors];
        const allWarns = (report.warnings || []).map((w) => w.code);
        if (exitCode !== 0 || allErrs.length > 0 || allWarns.length > 0) {
          result = { code: 1, payload: { ok: false, code: "E_PRECHECK_ASSERT", skill: SKILL, task_id: taskId, assertion: "validate_compose_clean", message: "validate-compose.mjs / canonical parity failed (exit=" + exitCode + ", errors=[" + allErrs.join(", ") + "], warnings=[" + allWarns.join(", ") + "])", fix: "Fix all composes schema, anchor, prose-drift, and duplication findings." } };
        } else {
          const engineTag = report.canonical_engine === "unavailable" ? "portable+offline-parity" : report.canonical_engine;
          result = { code: 0, payload: { ok: true, code: "OK", skill: SKILL, task_id: taskId, assertion: "grade_contract", message: "authored composable pair passed validate-compose.mjs and canonical parity checks (0 errors, 0 warnings, engine=" + engineTag + ")", fix: null } };
        }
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
