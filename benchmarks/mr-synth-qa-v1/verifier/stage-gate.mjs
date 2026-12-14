import { isFiniteNonNeg, isValidStage, roundUsd } from "./schema.mjs";

export const CUMULATIVE_5_20_100_CAP_USD = 87.04;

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

export function evaluateStageGate(metrics, options = {}) {
  const rule = getStageRule(metrics.stage);
  const haltReasons = [];

  if (metrics.two_source_participation_eligible !== true) {
    haltReasons.push("infra_smoke_excluded_from_two_source_verdict");
  }
  if (metrics.correct_but_unverified > 0) {
    haltReasons.push("correct_but_unverified=" + metrics.correct_but_unverified + " (>0)");
  }
  if (metrics.duplicates > 0) {
    haltReasons.push("duplicates=" + metrics.duplicates + " (>0)");
  }
  if (metrics.missing > 0) {
    haltReasons.push("missing=" + metrics.missing + " (>0)");
  }
  if ((metrics.unmatched_submissions ?? 0) > 0) {
    haltReasons.push("unmatched_submissions=" + metrics.unmatched_submissions + " (>0)");
  }
  if ((metrics.foreign_run_submissions ?? 0) > 0) {
    haltReasons.push("foreign_run_submissions=" + metrics.foreign_run_submissions + " (>0)");
  }
  if (typeof metrics.telemetry_coverage !== "number" || !Number.isFinite(metrics.telemetry_coverage) || metrics.telemetry_coverage < 1) {
    haltReasons.push("telemetry_coverage=" + String(metrics.telemetry_coverage) + " (<1)");
  }
  if ((metrics.invalid_telemetry_intervals ?? 0) > 0) {
    haltReasons.push("invalid_telemetry_intervals=" + metrics.invalid_telemetry_intervals + " (>0)");
  }
  if (metrics.concurrency_basis === "unverified") {
    haltReasons.push("concurrency_basis=unverified");
  }
  if (options.require_simultaneous_execution === true && metrics.simultaneous_model_execution_proven !== true) {
    haltReasons.push("simultaneous_model_execution_not_proven");
  }
  if (!isFiniteNonNeg(metrics.actual_cost_usd)) {
    haltReasons.push("invalid_actual_cost_usd");
  } else if (metrics.actual_cost_usd > rule.stage_cap_usd) {
    haltReasons.push("actual_cost_usd=" + metrics.actual_cost_usd + " (>cap " + rule.stage_cap_usd + ")");
  }

  const priorCum = options.prior_cumulative_5_20_100_cost_usd ?? 0;
  if (!isFiniteNonNeg(priorCum)) {
    haltReasons.push("invalid_prior_cumulative_cost_usd");
  } else if (metrics.stage >= 5 && isFiniteNonNeg(metrics.actual_cost_usd)) {
    const cumulative = roundUsd(priorCum + metrics.actual_cost_usd);
    if (cumulative > CUMULATIVE_5_20_100_CAP_USD) {
      haltReasons.push("cumulative_5_20_100_cost_usd=" + cumulative + " (>cap " + CUMULATIVE_5_20_100_CAP_USD + ")");
    }
  }

  if (!Number.isInteger(metrics.leaked_vms) || metrics.leaked_vms < 0) {
    haltReasons.push("invalid_leaked_vms");
  } else if (metrics.leaked_vms > 0) {
    haltReasons.push("leaked_vms=" + metrics.leaked_vms + " (>0)");
  }

  if (metrics.verified_correct < rule.min_verified_correct) {
    haltReasons.push("verified_correct=" + metrics.verified_correct + " (<floor " + rule.min_verified_correct + ")");
  }

  if (metrics.stage >= 5 && metrics.peak_overlapping_distinct_workers < rule.min_peak_overlapping_distinct_workers) {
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
