import { ALLOWED_CONCURRENCY_BASES, isFiniteNonNeg, isNonNegInt, isPlainObject, isValidStage, roundUsd } from "./schema.mjs";

export const CUMULATIVE_5_20_100_CAP_USD = 87.04;
const ALLOWED_GATE_OPTION_KEYS = new Set(["prior_cumulative_5_20_100_cost_usd", "require_simultaneous_execution"]);

export const STAGE_RULES = Object.freeze({
  1: Object.freeze({
    stage: 1,
    min_verified_correct: 1,
    min_verified_rate: 1.0,
    min_peak_overlapping_distinct_workers: 0,
    stage_cap_usd: 2.24,
  }),
  5: Object.freeze({
    stage: 5,
    min_verified_correct: 5,
    min_verified_rate: 1.0,
    min_peak_overlapping_distinct_workers: 2,
    stage_cap_usd: 3.48,
  }),
  20: Object.freeze({
    stage: 20,
    min_verified_correct: 19,
    min_verified_rate: 0.95,
    min_peak_overlapping_distinct_workers: 5,
    stage_cap_usd: 13.93,
  }),
  100: Object.freeze({
    stage: 100,
    min_verified_correct: 95,
    min_verified_rate: 0.95,
    min_peak_overlapping_distinct_workers: 10,
    stage_cap_usd: 69.63,
  }),
});

export function getStageRule(stage) {
  if (!isValidStage(stage)) {
    throw new Error("Unsupported stage: " + String(stage) + " (expected 1, 5, 20, or 100)");
  }
  return STAGE_RULES[stage];
}

export function validateGateOptions(options) {
  if (options === undefined) return {};
  if (!isPlainObject(options)) throw new Error("options must be a plain object");
  for (const key of Object.keys(options)) {
    if (!ALLOWED_GATE_OPTION_KEYS.has(key)) throw new Error("Unknown option key: " + key);
  }
  if (options.require_simultaneous_execution !== undefined && typeof options.require_simultaneous_execution !== "boolean") {
    throw new Error("options.require_simultaneous_execution must be a boolean");
  }
  return options;
}

export function evaluateStageGate(metrics, options) {
  if (!isPlainObject(metrics)) throw new Error("metrics must be a plain object");
  const opts = validateGateOptions(options);
  const rule = getStageRule(metrics.stage);
  const haltReasons = [];

  if (metrics.two_source_participation_eligible !== true) {
    haltReasons.push("infra_smoke_excluded_from_two_source_verdict");
  }

  const zeroFields = [
    "correct_but_unverified",
    "duplicates",
    "missing",
    "unmatched_submissions",
    "foreign_run_submissions",
    "out_of_window_submissions",
    "invalid_telemetry_intervals",
    "leaked_vms",
  ];
  for (const field of zeroFields) {
    const val = metrics[field];
    if (!isNonNegInt(val)) haltReasons.push("invalid_" + field);
    else if (val > 0) haltReasons.push(field + "=" + val + " (>0)");
  }

  if (metrics.telemetry_coverage !== 1) {
    haltReasons.push("telemetry_coverage=" + String(metrics.telemetry_coverage) + " (!=1)");
  }
  if (metrics.telemetry_errors !== undefined && (!Array.isArray(metrics.telemetry_errors) || metrics.telemetry_errors.length > 0)) {
    haltReasons.push("telemetry_errors=" + (Array.isArray(metrics.telemetry_errors) ? metrics.telemetry_errors.join(",") : "invalid"));
  }
  if (typeof metrics.concurrency_basis !== "string" || !ALLOWED_CONCURRENCY_BASES.has(metrics.concurrency_basis)) {
    haltReasons.push("concurrency_basis=" + String(metrics.concurrency_basis));
  }
  if (opts.require_simultaneous_execution === true && metrics.simultaneous_model_execution_proven !== true) {
    haltReasons.push("simultaneous_model_execution_not_proven");
  }

  if (!isFiniteNonNeg(metrics.actual_cost_usd)) {
    haltReasons.push("invalid_actual_cost_usd");
  } else if (metrics.actual_cost_usd > rule.stage_cap_usd) {
    haltReasons.push("actual_cost_usd=" + metrics.actual_cost_usd + " (>cap " + rule.stage_cap_usd + ")");
  }

  const priorCum = opts.prior_cumulative_5_20_100_cost_usd;
  if (metrics.stage >= 5) {
    if (!isFiniteNonNeg(priorCum)) {
      haltReasons.push(priorCum === undefined ? "missing_prior_cumulative_5_20_100_cost_usd" : "invalid_prior_cumulative_cost_usd");
    } else if (isFiniteNonNeg(metrics.actual_cost_usd)) {
      const cumulative = roundUsd(priorCum + metrics.actual_cost_usd);
      if (cumulative > CUMULATIVE_5_20_100_CAP_USD) {
        haltReasons.push("cumulative_5_20_100_cost_usd=" + cumulative + " (>cap " + CUMULATIVE_5_20_100_CAP_USD + ")");
      }
    }
  } else if (priorCum !== undefined && !isFiniteNonNeg(priorCum)) {
    haltReasons.push("invalid_prior_cumulative_cost_usd");
  }

  if (!isNonNegInt(metrics.verified_correct) || metrics.verified_correct > rule.stage) {
    haltReasons.push("invalid_verified_correct");
  } else if (metrics.verified_correct < rule.min_verified_correct) {
    haltReasons.push("verified_correct=" + metrics.verified_correct + " (<floor " + rule.min_verified_correct + ")");
  }

  if (!isNonNegInt(metrics.unique_peer_relationships)) {
    haltReasons.push("invalid_unique_peer_relationships");
  } else if (metrics.unique_peer_relationships < rule.min_verified_correct) {
    haltReasons.push("unique_peer_relationships=" + metrics.unique_peer_relationships + " (<floor " + rule.min_verified_correct + ")");
  }

  if (!isNonNegInt(metrics.peak_overlapping_distinct_workers)) {
    haltReasons.push("invalid_peak_overlapping_distinct_workers");
  } else if (metrics.stage >= 5 && metrics.peak_overlapping_distinct_workers < rule.min_peak_overlapping_distinct_workers) {
    haltReasons.push(
      "peak_overlapping_distinct_workers=" +
        metrics.peak_overlapping_distinct_workers +
        " (<floor " +
        rule.min_peak_overlapping_distinct_workers +
        ")"
    );
  }

  return {
    stage_cap_usd: rule.stage_cap_usd,
    min_verified_correct: rule.min_verified_correct,
    min_peak_overlapping_distinct_workers: rule.min_peak_overlapping_distinct_workers,
    stage_gate_pass: haltReasons.length === 0,
    halt_reasons: haltReasons,
  };
}

export function formatStageSummaryTable(reports) {
  const headers = [
    "stage",
    "assigned",
    "completed",
    "verified_correct",
    "missing",
    "duplicates",
    "incorrect",
    "correct_but_unverified",
    "unique_peer_relationships",
    "peak_workers",
    "peak_requests",
    "concurrency_basis",
    "telemetry_source",
    "clock_domain",
    "coverage",
    "wall_ms",
    "cost_usd",
    "cost_per_verified_usd",
    "gate_pass",
    "halt_reasons",
  ];
  const lines = [
    "| " + headers.join(" | ") + " |",
    "| " + headers.map(() => "---").join(" | ") + " |",
  ];
  for (const r of reports) {
    const costUsd = typeof r.actual_cost_usd === "number" && Number.isFinite(r.actual_cost_usd) ? "$" + r.actual_cost_usd.toFixed(4) : "null";
    const costPer = r.cost_per_verified_correct_usd === null ? "null" : "$" + r.cost_per_verified_correct_usd.toFixed(4);
    const row = [
      String(r.stage),
      String(r.assigned),
      String(r.completed),
      String(r.verified_correct),
      String(r.missing),
      String(r.duplicates),
      String(r.incorrect),
      String(r.correct_but_unverified),
      String(r.unique_peer_relationships),
      String(r.peak_overlapping_distinct_workers),
      String(r.peak_overlapping_requests),
      r.concurrency_basis,
      r.telemetry_source,
      r.clock_domain,
      String(r.telemetry_coverage),
      String(r.elapsed_wall_ms),
      costUsd,
      costPer,
      r.stage_gate_pass ? "PASS" : "HALT",
      r.halt_reasons.length ? r.halt_reasons.join("; ") : "none",
    ];
    lines.push("| " + row.join(" | ") + " |");
  }
  return lines.join("\n");
}
