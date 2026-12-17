import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CUMULATIVE_5_20_100_CAP_USD, STAGE_RULES, evaluateStageGate, formatStageSummaryTable } from "../verifier/stage-gate.mjs";

function baseMetrics(stage, overrides = {}) {
  const rule = STAGE_RULES[stage];
  return {
    stage,
    assigned: stage,
    completed: stage,
    verified_correct: rule.min_verified_correct,
    missing: 0,
    duplicates: 0,
    incorrect: stage - rule.min_verified_correct,
    correct_but_unverified: 0,
    unmatched_submissions: 0,
    foreign_run_submissions: 0,
    out_of_window_submissions: 0,
    telemetry_errors: [],
    unique_peer_relationships: rule.min_verified_correct,
    peak_overlapping_distinct_workers: Math.max(1, rule.min_peak_overlapping_distinct_workers),
    peak_overlapping_requests: Math.max(1, rule.min_peak_overlapping_distinct_workers),
    concurrency_basis: "simultaneous_inference_intervals",
    simultaneous_model_execution_proven: true,
    telemetry_source: "provider_gateway_intervals",
    clock_domain: "single_coordinator_monotonic_utc",
    telemetry_coverage: 1,
    invalid_telemetry_intervals: 0,
    elapsed_wall_ms: 1000,
    actual_cost_usd: rule.stage_cap_usd,
    cost_per_verified_correct_usd: Number((rule.stage_cap_usd / rule.min_verified_correct).toFixed(6)),
    leaked_vms: 0,
    two_source_participation_eligible: true,
    ...overrides,
  };
}

describe("evaluateStageGate", () => {
  it("freezes budget caps matching Stage 1 $2.24 and cumulative 5/20/100 $87.04", () => {
    assert.equal(STAGE_RULES[1].stage_cap_usd, 2.24);
    const sum5_20_100 = Number((STAGE_RULES[5].stage_cap_usd + STAGE_RULES[20].stage_cap_usd + STAGE_RULES[100].stage_cap_usd).toFixed(2));
    assert.equal(sum5_20_100, CUMULATIVE_5_20_100_CAP_USD);
    assert.equal(CUMULATIVE_5_20_100_CAP_USD, 87.04);
  });

  it("passes exact boundary values on stages 1, 5, 20, and 100", () => {
    for (const stage of [1, 5, 20, 100]) {
      const opts = stage >= 5 ? { prior_cumulative_5_20_100_cost_usd: 0 } : undefined;
      const res = evaluateStageGate(baseMetrics(stage), opts);
      assert.equal(res.stage_gate_pass, true, "expected pass on stage " + stage + ": " + res.halt_reasons.join(", "));
      assert.deepEqual(res.halt_reasons, []);
    }
  });

  it("halts on verified_correct below floor, concurrency below floor, and budget overrun", () => {
    const zeroPrior = { prior_cumulative_5_20_100_cost_usd: 0 };
    assert.equal(evaluateStageGate(baseMetrics(1, { verified_correct: 0, incorrect: 1 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5, { verified_correct: 4, incorrect: 1 }), zeroPrior).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(20, { verified_correct: 18, incorrect: 2 }), zeroPrior).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(100, { verified_correct: 94, incorrect: 6 }), zeroPrior).stage_gate_pass, false);

    assert.equal(evaluateStageGate(baseMetrics(5, { peak_overlapping_distinct_workers: 1 }), zeroPrior).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(20, { peak_overlapping_distinct_workers: 4 }), zeroPrior).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(100, { peak_overlapping_distinct_workers: 9 }), zeroPrior).stage_gate_pass, false);

    assert.equal(evaluateStageGate(baseMetrics(1, { actual_cost_usd: 2.25 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5, { actual_cost_usd: 3.49 }), zeroPrior).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(20, { actual_cost_usd: 13.94 }), zeroPrior).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(100, { actual_cost_usd: 69.64 }), zeroPrior).stage_gate_pass, false);

    const cumFail = evaluateStageGate(baseMetrics(100, { actual_cost_usd: 69.63 }), { prior_cumulative_5_20_100_cost_usd: 17.42 });
    assert.equal(cumFail.stage_gate_pass, false);
    assert.ok(cumFail.halt_reasons.some((r) => r.includes("cumulative_5_20_100_cost_usd")));
  });

  it("enforces zero-tolerance halts on unverified, duplicates, missing, coverage, leaked VMs, and infra smoke", () => {
    const zeroTolCases = [
      { correct_but_unverified: 1 },
      { duplicates: 1 },
      { missing: 1 },
      { unmatched_submissions: 1 },
      { foreign_run_submissions: 1 },
      { out_of_window_submissions: 1 },
      { invalid_telemetry_intervals: 1 },
      { telemetry_errors: ["telemetry_unknown_clock_domain"] },
      { telemetry_coverage: 0.99 },
      { telemetry_coverage: 1.5 },
      { leaked_vms: 1 },
      { leaked_vms: undefined },
      { two_source_participation_eligible: false },
      { concurrency_basis: "unverified" },
      { concurrency_basis: "bogus" },
      { unique_peer_relationships: 1 },
    ];
    for (const override of zeroTolCases) {
      const res = evaluateStageGate(baseMetrics(5, override), { prior_cumulative_5_20_100_cost_usd: 0 });
      assert.equal(res.stage_gate_pass, false, "expected halt for " + JSON.stringify(override));
    }
  });

  it("fails closed on omitted/NaN/negative counters, invalid options, and omitted/invalid prior cumulative cost", () => {
    const sparse = evaluateStageGate({ stage: 100, two_source_participation_eligible: true, telemetry_coverage: 1, actual_cost_usd: 0, leaked_vms: 0 });
    assert.equal(sparse.stage_gate_pass, false);

    const nanMetrics = evaluateStageGate(baseMetrics(5, {
      verified_correct: Number.NaN,
      peak_overlapping_distinct_workers: Number.NaN,
      correct_but_unverified: Number.NaN,
      duplicates: Number.NaN,
      missing: Number.NaN,
    }), { prior_cumulative_5_20_100_cost_usd: 0 });
    assert.equal(nanMetrics.stage_gate_pass, false);

    for (const stage of [5, 20, 100]) {
      const omitted = evaluateStageGate(baseMetrics(stage));
      assert.equal(omitted.stage_gate_pass, false);
      assert.ok(omitted.halt_reasons.includes("missing_prior_cumulative_5_20_100_cost_usd"));
      assert.equal(evaluateStageGate(baseMetrics(stage), {}).stage_gate_pass, false);
    }
    assert.equal(evaluateStageGate(baseMetrics(1), { prior_cumulative_5_20_100_cost_usd: -1 }).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5), { prior_cumulative_5_20_100_cost_usd: null }).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5), { prior_cumulative_5_20_100_cost_usd: Number.NaN }).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5), { prior_cumulative_5_20_100_cost_usd: -1 }).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5, { simultaneous_model_execution_proven: false }), { prior_cumulative_5_20_100_cost_usd: 0, require_simultaneous_execution: true }).stage_gate_pass, false);
    assert.throws(() => evaluateStageGate(baseMetrics(5), null), /plain object/);
    assert.throws(() => evaluateStageGate(baseMetrics(5), { unknown_flag: true }), /Unknown option/);
    assert.throws(() => evaluateStageGate(baseMetrics(5), { require_simultaneous_execution: "yes" }), /boolean/);
  });

  it("formats a Markdown summary table with required metrics and null cost_per_verified_correct_usd", () => {
    const r = { ...baseMetrics(1, { verified_correct: 0, cost_per_verified_correct_usd: null }), stage_gate_pass: false, halt_reasons: ["verified_correct=0 (<floor 1)"] };
    const table = formatStageSummaryTable([r]);
    assert.ok(table.includes("unique_peer_relationships"));
    assert.ok(table.includes("cost_per_verified_usd"));
    assert.ok(table.includes("| null |"));
    assert.ok(table.includes("| HALT |"));
  });
});
