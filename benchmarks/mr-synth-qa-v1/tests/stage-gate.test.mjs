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
      const res = evaluateStageGate(baseMetrics(stage));
      assert.equal(res.stage_gate_pass, true, "expected pass on stage " + stage + ": " + res.halt_reasons.join(", "));
      assert.deepEqual(res.halt_reasons, []);
    }
  });

  it("halts on verified_correct below floor, concurrency below floor, and budget overrun", () => {
    assert.equal(evaluateStageGate(baseMetrics(1, { verified_correct: 0, incorrect: 1 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5, { verified_correct: 4, incorrect: 1 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(20, { verified_correct: 18, incorrect: 2 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(100, { verified_correct: 94, incorrect: 6 })).stage_gate_pass, false);

    assert.equal(evaluateStageGate(baseMetrics(5, { peak_overlapping_distinct_workers: 1 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(20, { peak_overlapping_distinct_workers: 4 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(100, { peak_overlapping_distinct_workers: 9 })).stage_gate_pass, false);

    assert.equal(evaluateStageGate(baseMetrics(1, { actual_cost_usd: 2.25 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(5, { actual_cost_usd: 3.49 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(20, { actual_cost_usd: 13.94 })).stage_gate_pass, false);
    assert.equal(evaluateStageGate(baseMetrics(100, { actual_cost_usd: 69.64 })).stage_gate_pass, false);

    const cumFail = evaluateStageGate(baseMetrics(100, { actual_cost_usd: 69.63 }), { prior_cumulative_5_20_100_cost_usd: 17.42 });
    assert.equal(cumFail.stage_gate_pass, false);
    assert.ok(cumFail.halt_reasons.some((r) => r.includes("cumulative_5_20_100_cost_usd")));
  });

  it("enforces zero-tolerance halts on unverified, duplicates, missing, coverage, leaked VMs, and infra smoke", () => {
    const zeroTolCases = [
      { correct_but_unverified: 1 },
      { duplicates: 1 },
      { missing: 1 },
      { telemetry_coverage: 0.99 },
      { leaked_vms: 1 },
      { leaked_vms: undefined },
      { two_source_participation_eligible: false },
      { concurrency_basis: "unverified" },
    ];
    for (const override of zeroTolCases) {
      const res = evaluateStageGate(baseMetrics(5, override));
      assert.equal(res.stage_gate_pass, false, "expected halt for " + JSON.stringify(override));
    }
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
