import {
  ALLOWED_CLOCK_DOMAINS,
  ALLOWED_INTERVAL_KINDS,
  ALLOWED_TELEMETRY_SOURCES,
  isFiniteNonNeg,
  isNonEmptyString,
  isPlainObject,
} from "./schema.mjs";

export const MAX_SINGLE_CLOCK_SKEW_MS = 100;

export function computeSweepLine(intervals) {
  if (!Array.isArray(intervals)) {
    return { peak_overlapping_distinct_workers: 0, peak_overlapping_requests: 0, interval_count: 0 };
  }
  const events = [];
  let validCount = 0;
  for (const iv of intervals) {
    if (
      !iv ||
      typeof iv.worker_id !== "string" ||
      iv.worker_id.length === 0 ||
      typeof iv.start_ms !== "number" ||
      typeof iv.end_ms !== "number" ||
      !Number.isFinite(iv.start_ms) ||
      !Number.isFinite(iv.end_ms) ||
      iv.end_ms <= iv.start_ms
    ) {
      continue;
    }
    validCount++;
    events.push({ time: iv.start_ms, delta: 1, worker_id: iv.worker_id });
    events.push({ time: iv.end_ms, delta: -1, worker_id: iv.worker_id });
  }
  // Half-open [start_ms, end_ms): process END (-1) before START (+1) at equal timestamps.
  events.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.delta - b.delta));

  let activeRequests = 0;
  let peakRequests = 0;
  let peakWorkers = 0;
  const activeByWorker = new Map();

  for (const ev of events) {
    activeRequests += ev.delta;
    const nextCount = (activeByWorker.get(ev.worker_id) ?? 0) + ev.delta;
    if (nextCount <= 0) activeByWorker.delete(ev.worker_id);
    else activeByWorker.set(ev.worker_id, nextCount);

    if (activeRequests > peakRequests) peakRequests = activeRequests;
    if (activeByWorker.size > peakWorkers) peakWorkers = activeByWorker.size;
  }

  return {
    peak_overlapping_distinct_workers: peakWorkers,
    peak_overlapping_requests: peakRequests,
    interval_count: validCount,
  };
}

export function evaluateTelemetry({ telemetry, run_id, run_window, roster }) {
  const evaluatedSet = new Set(roster.evaluated_workers);
  const responderSet = new Set(roster.responding_agents);
  const requiredAgents = [...evaluatedSet, ...responderSet];

  const emptySweep = { peak_overlapping_distinct_workers: 0, peak_overlapping_requests: 0, interval_count: 0 };
  const fallback = (reason, extra = {}) => ({
    telemetry_source: "unverified",
    clock_domain: "unverified",
    clock_skew_bound_ms: null,
    telemetry_coverage: 0,
    peak_overlapping_distinct_workers: 0,
    peak_overlapping_requests: 0,
    evaluated_worker_concurrency: { ...emptySweep },
    responding_agent_concurrency: { ...emptySweep },
    concurrency_basis: "unverified",
    simultaneous_model_execution_proven: false,
    invalid_intervals: 0,
    excluded_non_inference_intervals: 0,
    telemetry_errors: [reason],
    ...extra,
  });

  if (!isPlainObject(telemetry)) return fallback("telemetry_missing_or_invalid");

  const errors = [];
  const sourceValid = typeof telemetry.telemetry_source === "string" && ALLOWED_TELEMETRY_SOURCES.has(telemetry.telemetry_source);
  const source = sourceValid ? telemetry.telemetry_source : "unverified";
  if (!sourceValid) errors.push("telemetry_unknown_source");

  const clockDomainValid = typeof telemetry.clock_domain === "string" && ALLOWED_CLOCK_DOMAINS.has(telemetry.clock_domain);
  const clockDomain = clockDomainValid ? telemetry.clock_domain : "unverified";
  if (!clockDomainValid) errors.push("telemetry_unknown_clock_domain");

  const skewValid = isFiniteNonNeg(telemetry.clock_skew_bound_ms);
  const clockSkewBoundMs = skewValid ? telemetry.clock_skew_bound_ms : null;
  if (!skewValid) errors.push("telemetry_invalid_clock_skew_bound_ms");

  const runIdValid = telemetry.run_id === run_id;
  if (!runIdValid) errors.push("telemetry_run_id_mismatch");

  if (!Array.isArray(telemetry.intervals)) {
    return fallback("telemetry_intervals_not_array", {
      telemetry_source: source,
      clock_domain: clockDomain,
      clock_skew_bound_ms: clockSkewBoundMs,
      telemetry_errors: [...errors, "telemetry_intervals_not_array"],
    });
  }

  let invalidIntervals = 0;
  let excludedNonInference = 0;
  const seenInferenceRequestIds = new Set();
  const evalIntervals = [];
  const responderIntervals = [];
  const coveredAgents = new Set();

  for (const iv of telemetry.intervals) {
    if (!isPlainObject(iv)) {
      invalidIntervals++;
      continue;
    }
    if (iv.run_id !== undefined && iv.run_id !== run_id) {
      invalidIntervals++;
      continue;
    }
    if (!isNonEmptyString(iv.worker_id) || !isNonEmptyString(iv.request_id)) {
      invalidIntervals++;
      continue;
    }
    if (typeof iv.kind !== "string" || !ALLOWED_INTERVAL_KINDS.has(iv.kind)) {
      invalidIntervals++;
      continue;
    }
    if (
      typeof iv.start_ms !== "number" ||
      typeof iv.end_ms !== "number" ||
      !Number.isFinite(iv.start_ms) ||
      !Number.isFinite(iv.end_ms) ||
      iv.end_ms <= iv.start_ms ||
      iv.start_ms < run_window.start_ms ||
      iv.end_ms > run_window.end_ms
    ) {
      invalidIntervals++;
      continue;
    }
    const isEval = evaluatedSet.has(iv.worker_id);
    const isResp = responderSet.has(iv.worker_id);
    if (!isEval && !isResp) {
      invalidIntervals++;
      continue;
    }

    if (iv.kind !== "inference") {
      excludedNonInference++;
      continue;
    }

    if (seenInferenceRequestIds.has(iv.request_id)) {
      invalidIntervals++;
      continue;
    }
    seenInferenceRequestIds.add(iv.request_id);

    if (runIdValid) {
      coveredAgents.add(iv.worker_id);
      if (isEval) evalIntervals.push(iv);
      else responderIntervals.push(iv);
    }
  }

  if (invalidIntervals > 0) errors.push("telemetry_invalid_intervals");

  const evalConcurrency = computeSweepLine(evalIntervals);
  const respConcurrency = computeSweepLine(responderIntervals);
  const metaValid = sourceValid && source !== "unverified" && clockDomainValid && skewValid && runIdValid;

  const coverage = metaValid && requiredAgents.length > 0
    ? Math.round((coveredAgents.size / requiredAgents.length) * 1e6) / 1e6
    : 0;

  let concurrencyBasis = "unverified";
  let simultaneousProven = false;

  if (
    metaValid &&
    clockSkewBoundMs <= MAX_SINGLE_CLOCK_SKEW_MS &&
    invalidIntervals === 0 &&
    source === "provider_gateway_intervals" &&
    clockDomain === "single_coordinator_monotonic_utc" &&
    coverage === 1
  ) {
    concurrencyBasis = "simultaneous_inference_intervals";
    simultaneousProven = true;
  } else if (
    metaValid &&
    invalidIntervals === 0 &&
    coverage > 0 &&
    (source === "worker_request_intervals" || source === "provider_gateway_intervals")
  ) {
    concurrencyBasis = "request_level_only";
    simultaneousProven = false;
  }

  return {
    telemetry_source: source,
    clock_domain: clockDomain,
    clock_skew_bound_ms: clockSkewBoundMs,
    telemetry_coverage: coverage,
    peak_overlapping_distinct_workers: evalConcurrency.peak_overlapping_distinct_workers,
    peak_overlapping_requests: evalConcurrency.peak_overlapping_requests,
    evaluated_worker_concurrency: evalConcurrency,
    responding_agent_concurrency: respConcurrency,
    concurrency_basis: concurrencyBasis,
    simultaneous_model_execution_proven: simultaneousProven,
    invalid_intervals: invalidIntervals,
    excluded_non_inference_intervals: excludedNonInference,
    telemetry_errors: errors,
  };
}
