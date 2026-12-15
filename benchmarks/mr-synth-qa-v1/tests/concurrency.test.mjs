import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeSweepLine, evaluateTelemetry } from "../verifier/concurrency.mjs";

const WIN = { start_ms: 1000, end_ms: 5000 };
const ROSTER_5 = {
  evaluated_workers: ["worker-001", "worker-002", "worker-003", "worker-004", "worker-005"],
  responding_agents: [],
  coordinator_ids: ["coordinator"],
};

describe("computeSweepLine & evaluateTelemetry", () => {
  it("uses half-open [start_ms, end_ms) boundaries and separates distinct workers from overlapping requests", () => {
    const touching = computeSweepLine([
      { worker_id: "worker-001", start_ms: 1000, end_ms: 2000 },
      { worker_id: "worker-002", start_ms: 2000, end_ms: 3000 },
    ]);
    assert.equal(touching.peak_overlapping_distinct_workers, 1);
    assert.equal(touching.peak_overlapping_requests, 1);

    const sameWorkerMulti = computeSweepLine([
      { worker_id: "worker-001", start_ms: 1000, end_ms: 3000 },
      { worker_id: "worker-001", start_ms: 1200, end_ms: 2500 },
      { worker_id: "worker-001", start_ms: 1400, end_ms: 2000 },
      { worker_id: "worker-002", start_ms: 1500, end_ms: 1800 },
    ]);
    assert.equal(sameWorkerMulti.peak_overlapping_distinct_workers, 2);
    assert.equal(sameWorkerMulti.peak_overlapping_requests, 4);
  });

  it("excludes queued, waiting_for_peer, and launched_workers from inference concurrency", () => {
    const intervals = [
      { worker_id: "worker-001", request_id: "q1", kind: "queued", start_ms: 1000, end_ms: 4000 },
      { worker_id: "worker-002", request_id: "q2", kind: "queued", start_ms: 1000, end_ms: 4000 },
      { worker_id: "worker-003", request_id: "w3", kind: "waiting_for_peer", start_ms: 1000, end_ms: 4000 },
      { worker_id: "worker-004", request_id: "w4", kind: "waiting_for_peer", start_ms: 1000, end_ms: 4000 },
      { worker_id: "worker-005", request_id: "w5", kind: "waiting_for_peer", start_ms: 1000, end_ms: 4000 },
      // Sequential non-overlapping inference intervals across all 5 workers -> peak MUST be 1
      { worker_id: "worker-001", request_id: "i1", kind: "inference", start_ms: 1000, end_ms: 1500 },
      { worker_id: "worker-002", request_id: "i2", kind: "inference", start_ms: 1500, end_ms: 2000 },
      { worker_id: "worker-003", request_id: "i3", kind: "inference", start_ms: 2000, end_ms: 2500 },
      { worker_id: "worker-004", request_id: "i4", kind: "inference", start_ms: 2500, end_ms: 3000 },
      { worker_id: "worker-005", request_id: "i5", kind: "inference", start_ms: 3000, end_ms: 3500 },
    ];
    const res = evaluateTelemetry({
      telemetry: {
        run_id: "r1",
        telemetry_source: "provider_gateway_intervals",
        clock_domain: "single_coordinator_monotonic_utc",
        clock_skew_bound_ms: 0,
        launched_workers: 5,
        intervals,
      },
      run_id: "r1",
      run_window: WIN,
      roster: ROSTER_5,
    });
    assert.equal(res.peak_overlapping_distinct_workers, 1);
    assert.equal(res.peak_overlapping_requests, 1);
    assert.equal(res.excluded_non_inference_intervals, 5);
    assert.equal(res.telemetry_coverage, 1);
    assert.equal(res.concurrency_basis, "simultaneous_inference_intervals");
    assert.equal(res.simultaneous_model_execution_proven, true);
  });

  it("reports Stage 1 evaluated-worker and responding-agent concurrency separately", () => {
    const roster1 = {
      evaluated_workers: ["worker-001"],
      responding_agents: ["responder-001"],
      coordinator_ids: ["coordinator"],
    };
    const res = evaluateTelemetry({
      telemetry: {
        run_id: "r-s1",
        telemetry_source: "provider_gateway_intervals",
        clock_domain: "single_coordinator_monotonic_utc",
        clock_skew_bound_ms: 0,
        intervals: [
          { worker_id: "worker-001", request_id: "w-inf-1", kind: "inference", start_ms: 1100, end_ms: 2000 },
          { worker_id: "responder-001", request_id: "r-inf-1", kind: "inference", start_ms: 1200, end_ms: 1800 },
        ],
      },
      run_id: "r-s1",
      run_window: WIN,
      roster: roster1,
    });
    assert.equal(res.evaluated_worker_concurrency.peak_overlapping_distinct_workers, 1);
    assert.equal(res.responding_agent_concurrency.peak_overlapping_distinct_workers, 1);
    assert.equal(res.peak_overlapping_distinct_workers, 1);
    assert.equal(res.telemetry_coverage, 1);
    assert.equal(res.concurrency_basis, "simultaneous_inference_intervals");
  });

  it("labels concurrency_basis honestly without over-claiming simultaneous model execution", () => {
    const intervals = ROSTER_5.evaluated_workers.map((w, i) => ({
      worker_id: w,
      request_id: "req-" + i,
      kind: "inference",
      start_ms: 1100,
      end_ms: 2000,
    }));

    const workerLevel = evaluateTelemetry({
      telemetry: {
        run_id: "r1",
        telemetry_source: "worker_request_intervals",
        clock_domain: "single_coordinator_monotonic_utc",
        clock_skew_bound_ms: 0,
        intervals,
      },
      run_id: "r1",
      run_window: WIN,
      roster: ROSTER_5,
    });
    assert.equal(workerLevel.concurrency_basis, "request_level_only");
    assert.equal(workerLevel.simultaneous_model_execution_proven, false);
    assert.equal(workerLevel.peak_overlapping_distinct_workers, 5);

    const unsynced = evaluateTelemetry({
      telemetry: {
        run_id: "r1",
        telemetry_source: "provider_gateway_intervals",
        clock_domain: "distributed_unsynced",
        clock_skew_bound_ms: 250,
        intervals,
      },
      run_id: "r1",
      run_window: WIN,
      roster: ROSTER_5,
    });
    assert.equal(unsynced.concurrency_basis, "request_level_only");
    assert.equal(unsynced.simultaneous_model_execution_proven, false);

    const hugeSkew = evaluateTelemetry({
      telemetry: {
        run_id: "r1",
        telemetry_source: "provider_gateway_intervals",
        clock_domain: "single_coordinator_monotonic_utc",
        clock_skew_bound_ms: 500,
        intervals,
      },
      run_id: "r1",
      run_window: WIN,
      roster: ROSTER_5,
    });
    assert.equal(hugeSkew.concurrency_basis, "request_level_only");
    assert.equal(hugeSkew.simultaneous_model_execution_proven, false);

    const unverified = evaluateTelemetry({
      telemetry: {
        run_id: "r1",
        telemetry_source: "unverified",
        clock_domain: "single_coordinator_monotonic_utc",
        clock_skew_bound_ms: 0,
        intervals,
      },
      run_id: "r1",
      run_window: WIN,
      roster: ROSTER_5,
    });
    assert.equal(unverified.concurrency_basis, "unverified");
    assert.equal(unverified.simultaneous_model_execution_proven, false);
    assert.equal(unverified.telemetry_coverage, 0);
  });

  it("rejects invalid, duplicate, out-of-window, cross-run, and unrostered intervals", () => {
    const res = evaluateTelemetry({
      telemetry: {
        run_id: "r1",
        telemetry_source: "provider_gateway_intervals",
        clock_domain: "single_coordinator_monotonic_utc",
        clock_skew_bound_ms: 0,
        intervals: [
          { worker_id: "worker-001", request_id: "dup", kind: "inference", start_ms: 1100, end_ms: 1500 },
          { worker_id: "worker-002", request_id: "dup", kind: "inference", start_ms: 1100, end_ms: 1500 },
          { worker_id: "worker-003", request_id: "inv", kind: "inference", start_ms: 2000, end_ms: 1500 },
          { worker_id: "coordinator", request_id: "coord", kind: "inference", start_ms: 1100, end_ms: 1500 },
          { worker_id: "worker-004", request_id: "oow", kind: "inference", start_ms: 500, end_ms: 1500 },
          { worker_id: "worker-005", request_id: "badk", kind: "launched_workers", start_ms: 1100, end_ms: 1500 },
        ],
      },
      run_id: "r1",
      run_window: WIN,
      roster: ROSTER_5,
    });
    assert.equal(res.invalid_intervals, 5);
    assert.equal(res.peak_overlapping_distinct_workers, 1);
    assert.equal(res.concurrency_basis, "unverified");
  });

  it("guards computeSweepLine against empty, zero-length, and inverted intervals without leaking workers", () => {
    assert.equal(computeSweepLine([]).peak_overlapping_distinct_workers, 0);
    assert.equal(computeSweepLine(null).peak_overlapping_distinct_workers, 0);
    const res = computeSweepLine([
      { worker_id: "worker-001", start_ms: 1000, end_ms: 1000 },
      { worker_id: "worker-003", start_ms: 1800, end_ms: 1200 },
      { worker_id: "worker-002", start_ms: 2000, end_ms: 3000 },
    ]);
    assert.equal(res.peak_overlapping_distinct_workers, 1);
    assert.equal(res.peak_overlapping_requests, 1);
    assert.equal(res.interval_count, 1);
  });

  it("fails closed on missing/unknown clock_domain, cross-run telemetry, skew boundaries, window overflow, and partial coverage", () => {
    const roster1 = { evaluated_workers: ["worker-001"], responding_agents: ["responder-001"], coordinator_ids: ["coordinator"] };
    const goodIntervals = [
      { run_id: "r1", worker_id: "worker-001", request_id: "i1", kind: "inference", start_ms: 1100, end_ms: 1500 },
      { run_id: "r1", worker_id: "responder-001", request_id: "r1", kind: "inference", start_ms: 1150, end_ms: 1450 },
    ];
    const base = {
      run_id: "r1",
      telemetry_source: "provider_gateway_intervals",
      clock_domain: "single_coordinator_monotonic_utc",
      clock_skew_bound_ms: 100,
      intervals: goodIntervals,
    };

    // Exact boundary clock_skew_bound_ms: 100 proves simultaneous, 101 downgrades to request_level_only
    assert.equal(evaluateTelemetry({ telemetry: base, run_id: "r1", run_window: WIN, roster: roster1 }).concurrency_basis, "simultaneous_inference_intervals");
    assert.equal(evaluateTelemetry({ telemetry: { ...base, clock_skew_bound_ms: 101 }, run_id: "r1", run_window: WIN, roster: roster1 }).concurrency_basis, "request_level_only");
    assert.equal(evaluateTelemetry({ telemetry: { ...base, clock_skew_bound_ms: -1 }, run_id: "r1", run_window: WIN, roster: roster1 }).concurrency_basis, "unverified");
    assert.equal(evaluateTelemetry({ telemetry: { ...base, clock_skew_bound_ms: Number.NaN }, run_id: "r1", run_window: WIN, roster: roster1 }).concurrency_basis, "unverified");

    // Missing or unknown clock_domain MUST fail closed (coverage 0, unverified)
    const badClock = evaluateTelemetry({ telemetry: { ...base, clock_domain: "unknown_clock" }, run_id: "r1", run_window: WIN, roster: roster1 });
    assert.equal(badClock.clock_domain, "unverified");
    assert.equal(badClock.telemetry_coverage, 0);
    assert.equal(badClock.concurrency_basis, "unverified");
    assert.ok(badClock.telemetry_errors.includes("telemetry_unknown_clock_domain"));

    // Cross-run top-level telemetry.run_id and per-interval iv.run_id
    const crossRunTop = evaluateTelemetry({ telemetry: { ...base, run_id: "other-run" }, run_id: "r1", run_window: WIN, roster: roster1 });
    assert.equal(crossRunTop.telemetry_coverage, 0);
    assert.equal(crossRunTop.concurrency_basis, "unverified");

    const crossRunIv = evaluateTelemetry({
      telemetry: { ...base, intervals: [{ ...goodIntervals[0], run_id: "other-run" }, goodIntervals[1]] },
      run_id: "r1",
      run_window: WIN,
      roster: roster1,
    });
    assert.equal(crossRunIv.invalid_intervals, 1);
    assert.equal(crossRunIv.concurrency_basis, "unverified");

    // Upper run_window overflow and zero-length interval
    const overflow = evaluateTelemetry({
      telemetry: { ...base, intervals: [{ ...goodIntervals[0], end_ms: 5001 }, { ...goodIntervals[1], start_ms: 1200, end_ms: 1200 }] },
      run_id: "r1",
      run_window: WIN,
      roster: roster1,
    });
    assert.equal(overflow.invalid_intervals, 2);

    // Partial coverage (Stage 1 missing responder telemetry)
    const partial = evaluateTelemetry({
      telemetry: { ...base, intervals: [goodIntervals[0]] },
      run_id: "r1",
      run_window: WIN,
      roster: roster1,
    });
    assert.equal(partial.telemetry_coverage, 0.5);
    assert.equal(partial.concurrency_basis, "request_level_only");

    // Null telemetry and non-array intervals
    assert.equal(evaluateTelemetry({ telemetry: null, run_id: "r1", run_window: WIN, roster: roster1 }).concurrency_basis, "unverified");
    assert.equal(evaluateTelemetry({ telemetry: { ...base, intervals: "bad" }, run_id: "r1", run_window: WIN, roster: roster1 }).concurrency_basis, "unverified");
  });
});
