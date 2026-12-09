#!/usr/bin/env node
// Executable zero-dependency contract test for probe.v1.schema.json, all 68 tasks,
// golden/invalid fixtures, and judge/model roster policy invariants.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const VALID_TIERS = new Set(["tier1_atom_only", "tier2_digest_cited", "tier3_source_verified", "negative_control"]);
const VALID_FORMATS = new Set(["epub", "pdf", "markdown", "multi_book", "none"]);
const VALID_ARMS = new Set(["arm0_bm25", "armL_longctx", "arm1_atoms_digest", "arm2_distilled_unforced"]);
const VALID_LOADING_STATES = new Set(["installed", "discoverable", "auto_loaded", "not_loaded", "unsupported_telemetry"]);
const RETIRED_MODEL_RE = /gpt-6\.2-sol/i;

export function validateProbeV1(probe) {
  const errors = [];
  if (!probe || typeof probe !== "object" || Array.isArray(probe)) return ["probe must be an object"];
  if (probe.schema_version !== 2) errors.push("schema_version must be 2");
  if (probe.probe_version !== "probe.v1") errors.push("probe_version must be probe.v1");
  if (typeof probe.id !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(probe.id)) errors.push("invalid id");
  if (typeof probe.skill !== "string" || !probe.skill) errors.push("invalid skill");
  if (typeof probe.prompt !== "string" || probe.prompt.length < 20) errors.push("prompt too short");
  if (!VALID_TIERS.has(probe.provenance_tier)) errors.push("invalid provenance_tier");
  if (!VALID_FORMATS.has(probe.format)) errors.push("invalid format");
  if (!Array.isArray(probe.edges)) errors.push("edges must be array");
  if (typeof probe.safety !== "boolean") errors.push("safety must be boolean");

  const el = probe.expected_loading;
  if (!el || typeof el !== "object") {
    errors.push("missing expected_loading");
  } else {
    if (typeof el.should_load_book !== "boolean") errors.push("expected_loading.should_load_book must be boolean");
    if (!Array.isArray(el.expected_book_slugs)) errors.push("expected_book_slugs must be array");
    if (!Array.isArray(el.expected_skill_slugs)) errors.push("expected_skill_slugs must be array");
    if (!Number.isInteger(el.max_hops) || el.max_hops < 0 || el.max_hops > 6) errors.push("invalid max_hops");
    if (typeof el.requires_deep_dive_trigger !== "boolean") errors.push("requires_deep_dive_trigger must be boolean");
    if (typeof el.requires_library_lookup !== "boolean") errors.push("requires_library_lookup must be boolean");
    if (typeof el.requires_ocr_recovered_fact !== "boolean") errors.push("requires_ocr_recovered_fact must be boolean");

    if (probe.provenance_tier === "negative_control") {
      if (probe.format !== "none" || probe.book_slug !== null) errors.push("negative_control must use format=none and book_slug=null");
      if (el.should_load_book !== false || el.expected_book_slugs.length !== 0 || el.expected_skill_slugs.length !== 0 || el.max_hops !== 0) {
        errors.push("negative_control must forbid book loading and have max_hops=0");
      }
    } else if (VALID_TIERS.has(probe.provenance_tier)) {
      if (el.should_load_book !== true || el.expected_book_slugs.length < 1) {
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
  if (!rec || typeof rec !== "object") return ["telemetry must be an object"];
  if (rec.probe_version !== "probe.v1") errors.push("telemetry probe_version must be probe.v1");
  if (!VALID_ARMS.has(rec.arm)) errors.push("invalid arm");
  if (!VALID_LOADING_STATES.has(rec.loading_state)) errors.push("invalid loading_state");
  if (typeof rec.subject_model !== "string" || RETIRED_MODEL_RE.test(rec.subject_model)) {
    errors.push("retired_model forbidden in telemetry");
  }
  if (!Number.isInteger(rec.trial) || rec.trial < 1) errors.push("invalid trial");
  if (typeof rec.deep_dive_traced !== "boolean") errors.push("deep_dive_traced must be boolean");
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

const golden = JSON.parse(readFileSync(join(HERE, "fixtures", "probe-v1-golden.json"), "utf8"));
assert.deepEqual(validateProbeV1(golden.probe), [], "golden probe must pass");
assert.deepEqual(validateTelemetryRecord(golden.telemetry), [], "golden telemetry must pass");

const invalid = JSON.parse(readFileSync(join(HERE, "fixtures", "probe-v1-invalid.json"), "utf8"));
for (const c of invalid.cases) {
  const errs = c.kind === "probe" ? validateProbeV1(c.payload) : validateTelemetryRecord(c.payload);
  assert.ok(errs.length > 0, "invalid fixture " + c.name + " must fail closed");
  assert.ok(errs.some((e) => e.includes(c.expect_error)), "invalid fixture " + c.name + " expected " + c.expect_error + ", got " + errs.join("; "));
}

// Validate judge cross-family policy (positive + negative mutants)
assert.deepEqual(validateJudgeAssignment("anthropic/claude-opus-5-5", ["openai/gpt-6.2-astra", "google/gemini-4-carbon"]), []);
assert.deepEqual(validateJudgeAssignment("google/gemini-4-neon", ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra"]), []);
assert.ok(validateJudgeAssignment("google/gemini-4-neon", ["google/gemini-4-carbon", "openai/gpt-6.2-astra"]).length > 0, "Google judging Google must fail");
assert.ok(validateJudgeAssignment("anthropic/claude-opus-5-5", ["anthropic/claude-opus-5-5", "openai/gpt-6.2-astra"]).length > 0, "Anthropic judging Anthropic must fail");
assert.ok(validateJudgeAssignment("openai/gpt-6.2-sol", ["anthropic/claude-opus-5-5", "google/gemini-4-carbon"]).length > 0, "Retired model must fail");

// Validate manifest + all 68 tasks + tier counts + edge coverage
const manifest = JSON.parse(readFileSync(join(HERE, "manifest.json"), "utf8"));
const tierCounts = { tier1_atom_only: 0, tier2_digest_cited: 0, tier3_source_verified: 0, negative_control: 0 };
const edgesSeen = new Set();
let ocrTasks = 0;

for (const ref of manifest.tasks) {
  const task = JSON.parse(readFileSync(join(HERE, ref.file), "utf8"));
  const errs = validateProbeV1(task);
  assert.deepEqual(errs, [], "task " + ref.id + " failed probe.v1 contract: " + errs.join("; "));
  assert.equal(task.id, ref.id);
  tierCounts[task.provenance_tier]++;
  for (const e of task.edges) edgesSeen.add(e);
  if (task.expected_loading.requires_ocr_recovered_fact) ocrTasks++;
}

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
  tier_counts: tierCounts,
  ocr_fact_tasks: ocrTasks,
  edges_covered: [...edgesSeen].sort(),
  invalid_mutants_caught: invalid.cases.length,
}, null, 2));
