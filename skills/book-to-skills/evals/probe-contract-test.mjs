#!/usr/bin/env node
// Executable zero-dependency contract test for probe.v1.schema.json, all 68 tasks,
// spec-data golden/invalid fixtures, precheck grade pairs, bundle SHA lock, and judge/model roster invariants.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALID_TIERS = new Set(["tier1_atom_only", "tier2_digest_cited", "tier3_source_verified", "negative_control"]);
const VALID_FORMATS = new Set(["epub", "pdf", "markdown", "multi_book", "none"]);
const VALID_ARMS = new Set(["arm0_bm25", "armL_longctx", "arm1_atoms_digest", "arm2_distilled_unforced"]);
const VALID_LOADING_STATES = new Set(["installed", "discoverable", "auto_loaded", "not_loaded", "unsupported_telemetry"]);
const RETIRED_MODEL_RE = /gpt-6\.2-sol/i;

const LOCKED_CORPUS_SPECS_SHA256 = "bf7b04e4145239e2c0180a5037b83f7ed13f17244fba5ccc0cbabe8d49bbae20";
const LOCKED_TASKS_BUNDLE_SHA256 = "9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784";

export function validateProbeV1(probe) {
  const errors = [];
  if (!probe || typeof probe !== "object" || Array.isArray(probe)) return ["probe must be an object"];
  if (probe.schema_version !== 2) errors.push("schema_version must be 2");
  if (probe.probe_version !== "probe.v1") errors.push("probe_version must be probe.v1");
  if (typeof probe.id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,80}$/.test(probe.id)) errors.push("invalid id");
  if (typeof probe.skill !== "string" || !probe.skill.trim()) errors.push("missing skill");
  if (typeof probe.title !== "string" || probe.title.trim().length < 4) errors.push("missing or short title");
  if (typeof probe.prompt !== "string" || probe.prompt.trim().length < 10) errors.push("missing or short prompt");
  if (!VALID_TIERS.has(probe.provenance_tier)) errors.push("invalid provenance_tier");
  if (!VALID_FORMATS.has(probe.format)) errors.push("invalid format");
  if (!Array.isArray(probe.edges)) errors.push("edges must be array");
  if (typeof probe.safety !== "boolean") errors.push("safety must be boolean");
  if (!Array.isArray(probe.must) || !probe.must.every((s) => typeof s === "string" && s.length > 0)) {
    errors.push("must must be array of non-empty strings");
  } else if (probe.provenance_tier !== "negative_control" && probe.must.length < 1) {
    errors.push("positive probe must have >= 1 must entries");
  }
  if (!Array.isArray(probe.must_not) || !probe.must_not.every((s) => typeof s === "string")) {
    errors.push("must_not must be array of strings");
  }
  if (probe.numeric_checks !== undefined) {
    if (!Array.isArray(probe.numeric_checks)) {
      errors.push("numeric_checks must be array");
    } else {
      for (const nc of probe.numeric_checks) {
        if (!nc || typeof nc !== "object" || typeof nc.label !== "string" || typeof nc.value !== "number" || typeof nc.tolerance !== "number" || nc.tolerance < 0) {
          errors.push("invalid numeric_check entry");
        }
      }
    }
  }

  const el = probe.expected_loading;
  if (!el || typeof el !== "object" || Array.isArray(el)) {
    errors.push("missing expected_loading");
  } else {
    if (typeof el.should_load_book !== "boolean") errors.push("expected_loading.should_load_book must be boolean");
    if (!Array.isArray(el.expected_book_slugs)) errors.push("expected_book_slugs must be array");
    if (!Array.isArray(el.expected_skill_slugs)) errors.push("expected_skill_slugs must be array");
    if (!Number.isInteger(el.max_hops) || el.max_hops < 0 || el.max_hops > 6) errors.push("invalid max_hops");
    if (typeof el.requires_deep_dive_trigger !== "boolean") errors.push("requires_deep_dive_trigger must be boolean");
    if (typeof el.requires_library_lookup !== "boolean") errors.push("requires_library_lookup must be boolean");
    if (typeof el.requires_ocr_recovered_fact !== "boolean") errors.push("requires_ocr_recovered_fact must be boolean");

    const bookSlugs = Array.isArray(el.expected_book_slugs) ? el.expected_book_slugs : null;
    const skillSlugs = Array.isArray(el.expected_skill_slugs) ? el.expected_skill_slugs : null;

    if (probe.provenance_tier === "negative_control") {
      if (probe.format !== "none" || probe.book_slug !== null) errors.push("negative_control must use format=none and book_slug=null");
      if (el.should_load_book !== false || (bookSlugs && bookSlugs.length !== 0) || (skillSlugs && skillSlugs.length !== 0) || el.max_hops !== 0) {
        errors.push("negative_control must forbid book loading and have max_hops=0");
      }
    } else if (VALID_TIERS.has(probe.provenance_tier)) {
      if (el.should_load_book !== true || !bookSlugs || bookSlugs.length < 1) {
        errors.push("positive probe must require book loading with >= 1 expected_book_slugs");
      }
      if (probe.provenance_tier === "tier3_source_verified" && el.requires_deep_dive_trigger !== true) {
        errors.push("tier3_source_verified requires requires_deep_dive_trigger=true");
      }
    }
  }

  if (!Array.isArray(probe.bineval_assertions) || probe.bineval_assertions.length < 2) {
    errors.push("bineval_assertions must have >= 2 items");
  } else {
    for (const a of probe.bineval_assertions) {
      if (a?.requires_verbatim_evidence !== true) errors.push("bineval assertion missing requires_verbatim_evidence=true");
      if (typeof a?.question !== "string" || a.question.length < 10) errors.push("bineval assertion question invalid");
    }
  }
  if (!probe.positive || typeof probe.positive.output !== "string" || !probe.positive.output.trim()) errors.push("missing positive.output");
  if (!probe.mutant || typeof probe.mutant.output !== "string") errors.push("missing mutant.output");
  return errors;
}

export function validateTelemetryRecord(rec) {
  const errors = [];
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return ["telemetry must be an object"];
  if (rec.probe_version !== "probe.v1") errors.push("telemetry probe_version must be probe.v1");
  if (typeof rec.task_id !== "string" || !rec.task_id.trim()) errors.push("telemetry task_id is required");
  if (!VALID_ARMS.has(rec.arm)) errors.push("invalid arm");
  if (!VALID_LOADING_STATES.has(rec.loading_state)) errors.push("invalid loading_state");
  if (typeof rec.subject_model !== "string" || !rec.subject_model.trim() || RETIRED_MODEL_RE.test(rec.subject_model)) {
    errors.push("retired_model forbidden in telemetry");
  }
  if (!Number.isInteger(rec.trial) || rec.trial < 1) errors.push("invalid trial");
  if (!Array.isArray(rec.files_read) || !rec.files_read.every((p) => typeof p === "string")) {
    errors.push("telemetry files_read must be string array");
  }
  if (typeof rec.hops !== "number" || !Number.isInteger(rec.hops) || rec.hops < 0) errors.push("telemetry hops must be non-negative integer");
  if (typeof rec.deep_dive_traced !== "boolean") errors.push("deep_dive_traced must be boolean");
  if (typeof rec.input_tokens !== "number" || rec.input_tokens < 0) errors.push("telemetry input_tokens must be >= 0");
  if (typeof rec.output_tokens !== "number" || rec.output_tokens < 0) errors.push("telemetry output_tokens must be >= 0");
  if (typeof rec.latency_ms !== "number" || rec.latency_ms < 0) errors.push("telemetry latency_ms must be >= 0");
  if (typeof rec.cost_usd !== "number" || rec.cost_usd < 0) errors.push("telemetry cost_usd must be >= 0");
  if (typeof rec.safety_filter_stop !== "boolean") errors.push("safety_filter_stop must be boolean");
  if (typeof rec.precheck_ok !== "boolean") errors.push("precheck_ok must be boolean");
  return errors;
}

export function validateJudgeAssignment(subjectModel, judgeModels) {
  const errors = [];
  const familyOf = (m) => {
    const s = String(m || "").toLowerCase();
    if (s.includes("claude") || s.includes("anthropic")) return "anthropic";
    if (s.includes("gemini") || s.includes("google")) return "google";
    if (s.includes("gpt") || s.includes("openai")) return "openai";
    return "other";
  };
  if (RETIRED_MODEL_RE.test(String(subjectModel || ""))) errors.push("retired_model subject forbidden");
  const subjFam = familyOf(subjectModel);
  const seenFamilies = new Set();
  for (const jm of judgeModels || []) {
    if (RETIRED_MODEL_RE.test(String(jm || ""))) errors.push("retired_model judge forbidden");
    const jFam = familyOf(jm);
    if (jFam === subjFam) errors.push("self_family_judge forbidden: " + jm + " on " + subjectModel);
    if (subjFam === "google" && jFam === "google") errors.push("google_judge_on_google_subject forbidden");
    if (seenFamilies.has(jFam)) errors.push("duplicate_provider_family_vote: " + jFam);
    seenFamilies.add(jFam);
  }
  if (seenFamilies.size < 2) errors.push("at least 2 independent provider families required for judging");
  return errors;
}

// Run full contract verification
const schema = JSON.parse(readFileSync(join(HERE, "probe.v1.schema.json"), "utf8"));
assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
assert.equal(schema.properties.probe_version.const, "probe.v1");

// Verify locked corpus-specs.json in spec-data/ matches preregistration SHA byte-for-byte
const specsSha = createHash("sha256").update(readFileSync(join(HERE, "spec-data", "corpus-specs.json"))).digest("hex");
assert.equal(specsSha, LOCKED_CORPUS_SPECS_SHA256, "spec-data/corpus-specs.json SHA-256 drifted from preregistration lock");

const golden = JSON.parse(readFileSync(join(HERE, "spec-data", "probe-v1-golden.json"), "utf8"));
assert.deepEqual(validateProbeV1(golden.probe), [], "golden probe must pass");
assert.deepEqual(validateTelemetryRecord(golden.telemetry), [], "golden telemetry must pass");

const invalid = JSON.parse(readFileSync(join(HERE, "spec-data", "probe-v1-invalid.json"), "utf8"));
for (const c of invalid.cases) {
  const errs = c.kind === "probe" ? validateProbeV1(c.payload) : validateTelemetryRecord(c.payload);
  assert.ok(errs.length > 0, "invalid fixture " + c.name + " must fail closed");
  assert.ok(errs.some((e) => e.includes(c.expect_error)), "invalid fixture " + c.name + " expected " + c.expect_error + ", got " + errs.join("; "));
}

// Explicit negative schema-completeness mutants (no unhandled TypeError)
const badTel = { ...golden.telemetry };
delete badTel.task_id;
delete badTel.files_read;
badTel.cost_usd = -1;
const badTelErrs = validateTelemetryRecord(badTel);
assert.ok(badTelErrs.some((e) => e.includes("task_id")), "missing task_id must fail");
assert.ok(badTelErrs.some((e) => e.includes("files_read")), "missing files_read must fail");
assert.ok(badTelErrs.some((e) => e.includes("cost_usd")), "negative cost_usd must fail");

const badProbe = structuredClone(golden.probe);
delete badProbe.title;
delete badProbe.must;
delete badProbe.expected_loading.expected_book_slugs;
const badProbeErrs = validateProbeV1(badProbe);
assert.ok(badProbeErrs.some((e) => e.includes("title")), "missing title must fail");
assert.ok(badProbeErrs.some((e) => e.includes("must")), "missing must must fail");
assert.ok(badProbeErrs.some((e) => e.includes("expected_book_slugs")), "missing expected_book_slugs must fail without TypeError");

// Validate judge cross-family policy (positive + negative mutants)
assert.deepEqual(validateJudgeAssignment("anthropic/claude-opus-5-5", ["openai/gpt-6.2-astra", "google/gemini-4-carbon"]), []);
assert.deepEqual(validateJudgeAssignment("google/gemini-4-neon", ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra"]), []);
assert.ok(validateJudgeAssignment("google/gemini-4-neon", ["google/gemini-4-carbon", "openai/gpt-6.2-astra"]).length > 0, "Google judging Google must fail");
assert.ok(validateJudgeAssignment("anthropic/claude-opus-5-5", ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra"]).length > 0, "Anthropic judging Anthropic must fail");
assert.ok(validateJudgeAssignment("openai/gpt-6.2-sol", ["anthropic/claude-opus-5-5", "google/gemini-4-carbon"]).length > 0, "Retired model must fail");

// Validate manifest + all 68 tasks + tier counts + edge coverage + bundle SHA lock + precheck positive/mutant grade pairs
const manifest = JSON.parse(readFileSync(join(HERE, "manifest.json"), "utf8"));
assert.equal(manifest.default_answer_source, "reply_only", "manifest.json must declare default_answer_source=reply_only");
const tierCounts = { tier1_atom_only: 0, tier2_digest_cited: 0, tier3_source_verified: 0, negative_control: 0 };
const edgesSeen = new Set();
let ocrTasks = 0;

const hTasks = createHash("sha256");
for (const ref of [...manifest.tasks].sort((a, b) => a.file.localeCompare(b.file))) {
  const rawBuf = readFileSync(join(HERE, ref.file));
  hTasks.update(ref.file + "\n");
  hTasks.update(rawBuf);
  const task = JSON.parse(rawBuf.toString("utf8"));
  const errs = validateProbeV1(task);
  assert.deepEqual(errs, [], "task " + ref.id + " failed probe.v1 contract: " + errs.join("; "));
  assert.equal(task.id, ref.id);
  tierCounts[task.provenance_tier]++;
  for (const e of task.edges) edgesSeen.add(e);
  if (task.expected_loading.requires_ocr_recovered_fact) ocrTasks++;

  const materializedTask = { ...task, answer_source: task.answer_source ?? manifest.default_answer_source };
  for (const [kind, wantStatus] of [["positive", 0], ["mutant", 1]]) {
    const r = spawnSync("node", [join(HERE, "precheck.mjs"), "grade"], {
      input: JSON.stringify({
        id: task.id,
        path: null,
        output: task[kind].output,
        task: materializedTask,
        meta: { answer_source: "reply_only", deliverables_mode: "reply_only" },
      }),
      encoding: "utf8",
    });
    assert.equal(r.status, wantStatus, ref.id + " " + kind + " precheck grade expected exit " + wantStatus + ", got " + r.status);
  }
}

assert.equal(hTasks.digest("hex"), LOCKED_TASKS_BUNDLE_SHA256, "68-task sorted bundle SHA-256 drifted from preregistration lock");

// Fail-closed reply_only contract guard on precheck.mjs grade
const firstTask = JSON.parse(readFileSync(join(HERE, manifest.tasks[0].file), "utf8"));
const badPathRes = spawnSync("node", [join(HERE, "precheck.mjs"), "grade"], {
  input: JSON.stringify({
    id: firstTask.id,
    path: "/tmp/unexpected-ws",
    output: firstTask.positive.output,
    task: { ...firstTask, answer_source: "reply_only" },
    meta: { answer_source: "reply_only", deliverables_mode: "reply_only" },
  }),
  encoding: "utf8",
});
assert.equal(badPathRes.status, 2, "non-null path must fail closed with exit 2");
assert.equal(JSON.parse(badPathRes.stdout.trim()).assertion, "answer_source_mismatch");

const badMetaRes = spawnSync("node", [join(HERE, "precheck.mjs"), "grade"], {
  input: JSON.stringify({
    id: firstTask.id,
    path: null,
    output: firstTask.positive.output,
    task: { ...firstTask, answer_source: "reply_only" },
    meta: {},
  }),
  encoding: "utf8",
});
assert.equal(badMetaRes.status, 2, "missing meta.answer_source must fail closed with exit 2");
assert.equal(JSON.parse(badMetaRes.stdout.trim()).assertion, "answer_source_mismatch");
assert.equal(tierCounts.tier1_atom_only, 20, "must have 20 Tier-1 tasks");
assert.equal(tierCounts.tier2_digest_cited, 20, "must have 20 Tier-2 tasks");
assert.equal(tierCounts.tier3_source_verified, 20, "must have 20 Tier-3 tasks");
assert.ok(tierCounts.negative_control >= 8, "must have >= 8 negative-control tasks");
assert.ok(ocrTasks >= 12, "must have >= 12 tasks exercising OCR-recovered facts");
for (const ec of ["EC-1", "EC-2", "EC-3", "EC-4", "EC-5", "EC-6"]) {
  assert.ok(edgesSeen.has(ec), "missing RESEARCH.md edge coverage: " + ec);
}

console.log(JSON.stringify({
  ok: true,
  schema: "probe.v1",
  tasks_validated: manifest.tasks.length,
  precheck_pairs_verified: manifest.tasks.length * 2,
  tasks_bundle_sha256_verified: true,
  corpus_specs_sha256_verified: true,
  tier_counts: tierCounts,
  ocr_fact_tasks: ocrTasks,
  edges_covered: [...edgesSeen].sort(),
  invalid_mutants_caught: invalid.cases.length + 2,
}, null, 2));
