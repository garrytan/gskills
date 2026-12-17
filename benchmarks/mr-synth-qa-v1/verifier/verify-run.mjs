#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_MCP_TOOL_SET,
  SCHEMA_VERSION,
  isFiniteNonNeg,
  isNonEmptyString,
  isPlainObject,
  isSafeId,
  isValidStage,
  roundUsd,
  validateWorkerResponse,
} from "./schema.mjs";
import { evaluateTelemetry } from "./concurrency.mjs";
import { evaluateStageGate, formatStageSummaryTable, getStageRule, validateGateOptions } from "./stage-gate.mjs";

const COORD_NAME_RE = /^coordinator(?:[-_:]|$)/i;
const COORD_ROLE_RE = /coordinator/i;
const STAGE1_PEER_ROLES = new Set(["responding_agent"]);
const WORKER_PEER_ROLES = new Set(["worker", "participating_worker"]);

const isCoord = (id, coordSet) => typeof id === "string" && (coordSet.has(id) || COORD_NAME_RE.test(id));
const hasCoordRole = (v) => typeof v === "string" && COORD_ROLE_RE.test(v);
const inWindow = (ms, win, maxMs = win.end_ms) =>
  typeof ms === "number" && Number.isFinite(ms) && ms >= win.start_ms && ms <= win.end_ms && ms <= maxMs;

function validateRunWindow(win) {
  if (!isPlainObject(win)) throw new Error("run_window must be a plain object");
  const { start_ms, end_ms } = win;
  if (typeof start_ms !== "number" || typeof end_ms !== "number" || !Number.isFinite(start_ms) || !Number.isFinite(end_ms) || end_ms < start_ms) {
    throw new Error("run_window requires finite start_ms <= end_ms");
  }
  return { start_ms, end_ms, elapsed_wall_ms: end_ms - start_ms };
}

function validateAnswerKeys(keys, runMode) {
  if (!isPlainObject(keys) || keys.schema_version !== SCHEMA_VERSION) throw new Error("invalid answer_keys envelope");
  if (!isSafeId(keys.run_id) || !isValidStage(keys.stage)) throw new Error("invalid answer_keys run_id or stage");
  if (!isPlainObject(keys.roster) || !Array.isArray(keys.roster.evaluated_workers) || !Array.isArray(keys.roster.responding_agents)) {
    throw new Error("answer_keys.roster must define evaluated_workers and responding_agents");
  }
  const coordSet = new Set(["coordinator", ...(Array.isArray(keys.roster.coordinator_ids) ? keys.roster.coordinator_ids.filter((x) => isNonEmptyString(x)) : [])]);
  const evaluatedSet = new Set();
  for (const w of keys.roster.evaluated_workers) {
    if (!isSafeId(w) || evaluatedSet.has(w) || isCoord(w, coordSet)) throw new Error("invalid evaluated_worker: " + String(w));
    evaluatedSet.add(w);
  }
  const responderSet = new Set();
  for (const r of keys.roster.responding_agents) {
    if (!isSafeId(r) || responderSet.has(r) || evaluatedSet.has(r) || isCoord(r, coordSet)) throw new Error("invalid responding_agent: " + String(r));
    responderSet.add(r);
  }
  if (evaluatedSet.size !== keys.stage) throw new Error("evaluated_workers count must equal stage");
  if (keys.stage === 1 && runMode !== "infra_smoke" && responderSet.size > 1) throw new Error("stage 1 allows at most 1 responding agent");
  if (keys.stage >= 5 && responderSet.size !== 0) throw new Error("stages 5/20/100 forbid dedicated responding_agents");
  if (!Array.isArray(keys.answers) || keys.answers.length !== keys.stage) throw new Error("answer_keys.answers count must equal stage");

  const effectiveInfraSmoke = runMode === "infra_smoke" || (keys.stage === 1 && responderSet.size === 0);
  const byQuestion = new Map();
  const seenAssignments = new Set();
  const seenWorkers = new Set();
  for (const item of keys.answers) {
    if (!isPlainObject(item) || !isSafeId(item.question_id) || !isSafeId(item.assignment_id) || !isSafeId(item.worker_id)) {
      throw new Error("answer_keys entry has invalid ids");
    }
    if (!isNonEmptyString(item.gbrain_slug) || !isNonEmptyString(item.gbrain_lookup_key) || !isNonEmptyString(item.expected_answer, 4096)) {
      throw new Error("answer_keys entry has invalid lookup key or expected_answer");
    }
    if (byQuestion.has(item.question_id) || seenAssignments.has(item.assignment_id)) throw new Error("duplicate id in answer_keys");
    if (seenWorkers.has(item.worker_id)) throw new Error("duplicate worker_id in answer_keys: " + item.worker_id);
    if (!evaluatedSet.has(item.worker_id)) throw new Error("worker_id not in evaluated_workers: " + item.worker_id);
    if (!effectiveInfraSmoke) {
      if (!isSafeId(item.peer_worker_id) || item.peer_worker_id === item.worker_id || isCoord(item.peer_worker_id, coordSet)) {
        throw new Error("invalid peer_worker_id in answer_keys: " + String(item.peer_worker_id));
      }
      if (keys.stage === 1 && !responderSet.has(item.peer_worker_id)) throw new Error("stage 1 peer_worker_id must be in responding_agents");
      if (keys.stage >= 5 && !evaluatedSet.has(item.peer_worker_id)) throw new Error("stage >=5 peer_worker_id must be in evaluated_workers");
    }
    byQuestion.set(item.question_id, item);
    seenAssignments.add(item.assignment_id);
    seenWorkers.add(item.worker_id);
  }
  return { byQuestion, evaluatedSet, responderSet, coordSet, effectiveInfraSmoke };
}

function validateCosts(costs, stage, evaluatedSet, responderSet, effectiveInfraSmoke) {
  if (!isPlainObject(costs)) return { valid: false, actual_cost_usd: null, breakdown: null };
  const evalCost = costs.evaluated_workers_cost_usd;
  const respCost = (stage === 1 && !effectiveInfraSmoke)
    ? costs.responding_agents_cost_usd
    : (costs.responding_agents_cost_usd === undefined ? 0 : costs.responding_agents_cost_usd);
  const overhead = costs.infra_and_overhead_cost_usd === undefined ? 0 : costs.infra_and_overhead_cost_usd;
  if (!isFiniteNonNeg(evalCost) || !isFiniteNonNeg(respCost) || !isFiniteNonNeg(overhead)) {
    return { valid: false, actual_cost_usd: null, breakdown: null };
  }
  if (costs.per_agent_cost_usd !== undefined) {
    if (!isPlainObject(costs.per_agent_cost_usd)) return { valid: false, actual_cost_usd: null, breakdown: null };
    const perAgent = costs.per_agent_cost_usd;
    if (Object.keys(perAgent).length !== evaluatedSet.size + responderSet.size) return { valid: false, actual_cost_usd: null, breakdown: null };
    let evalSum = 0;
    let respSum = 0;
    for (const w of evaluatedSet) {
      if (!isFiniteNonNeg(perAgent[w])) return { valid: false, actual_cost_usd: null, breakdown: null };
      evalSum += perAgent[w];
    }
    for (const r of responderSet) {
      if (!isFiniteNonNeg(perAgent[r])) return { valid: false, actual_cost_usd: null, breakdown: null };
      respSum += perAgent[r];
    }
    if (Math.abs(evalSum - evalCost) > 1e-6 || Math.abs(respSum - respCost) > 1e-6) {
      return { valid: false, actual_cost_usd: null, breakdown: null };
    }
  }
  return {
    valid: true,
    actual_cost_usd: roundUsd(evalCost + respCost + overhead),
    breakdown: {
      evaluated_workers_cost_usd: roundUsd(evalCost),
      responding_agents_cost_usd: roundUsd(respCost),
      infra_and_overhead_cost_usd: roundUsd(overhead),
    },
  };
}

function hasValidMcpReceipt(mcpLogs, runId, expected, win, submittedAt, coordSet) {
  let foundValid = false;
  for (const r of mcpLogs) {
    if (!isPlainObject(r) || r.trusted !== true || r.run_id !== runId) continue;
    if (r.assignment_id !== expected.assignment_id || r.question_id !== expected.question_id) continue;
    if (r.impersonated_by || isCoord(r.worker_id, coordSet) || isCoord(r.actor_id, coordSet) || hasCoordRole(r.actor_role)) return false;
    if (r.actor_id !== undefined && r.actor_id !== expected.worker_id) return false;
    if (r.actor_role !== undefined && (typeof r.actor_role !== "string" || !WORKER_PEER_ROLES.has(r.actor_role))) return false;
    if (r.worker_id !== expected.worker_id) continue;
    const hasSlug = typeof r.gbrain_slug === "string";
    const hasKey = typeof r.gbrain_lookup_key === "string";
    if ((!hasSlug && !hasKey) || (hasSlug && r.gbrain_slug !== expected.gbrain_slug) || (hasKey && r.gbrain_lookup_key !== expected.gbrain_lookup_key)) continue;
    if (r.ok !== true || r.status !== 200 || typeof r.tool !== "string" || !ALLOWED_MCP_TOOL_SET.has(r.tool)) continue;
    if (!Number.isInteger(r.byte_length) || r.byte_length <= 0 || !inWindow(r.timestamp_ms, win, submittedAt)) continue;
    foundValid = true;
  }
  return foundValid;
}

function hasValidPeerReceipt(peerLogs, runId, stage, expected, win, submittedAt, sets) {
  const { evaluatedSet, responderSet, coordSet } = sets;
  const allowedRoles = stage === 1 ? STAGE1_PEER_ROLES : WORKER_PEER_ROLES;
  let foundValid = false;
  for (const r of peerLogs) {
    if (!isPlainObject(r) || r.trusted !== true || r.run_id !== runId) continue;
    if (r.assignment_id !== expected.assignment_id || r.question_id !== expected.question_id) continue;
    if (r.impersonated_by || isCoord(r.worker_id, coordSet) || isCoord(r.peer_worker_id, coordSet) || isCoord(r.actor_id, coordSet) || isCoord(r.responder_id, coordSet) || hasCoordRole(r.actor_role) || hasCoordRole(r.responder_role) || hasCoordRole(r.peer_role)) return false;
    if (r.actor_id !== undefined && r.actor_id !== expected.worker_id) return false;
    if (r.responder_id !== undefined && r.responder_id !== expected.peer_worker_id) return false;
    if (r.actor_role !== undefined && (typeof r.actor_role !== "string" || !WORKER_PEER_ROLES.has(r.actor_role))) return false;
    if (r.worker_id !== expected.worker_id || r.peer_worker_id !== expected.peer_worker_id || r.peer_worker_id === r.worker_id) continue;
    if (stage === 1 ? !responderSet.has(r.peer_worker_id) : !evaluatedSet.has(r.peer_worker_id)) continue;
    if (r.responder_role !== undefined && (typeof r.responder_role !== "string" || !allowedRoles.has(r.responder_role))) continue;
    if (r.peer_role !== undefined && (typeof r.peer_role !== "string" || !allowedRoles.has(r.peer_role))) continue;
    if (r.ok !== true || r.delivered !== true || r.replied !== true) continue;
    if (!Number.isInteger(r.reply_byte_length) || r.reply_byte_length <= 0 || !inWindow(r.timestamp_ms, win, submittedAt)) continue;
    if (r.sent_at_ms !== undefined && !inWindow(r.sent_at_ms, win, r.timestamp_ms)) continue;
    foundValid = true;
  }
  return foundValid;
}

export function verifyRun(input, options) {
  if (!isPlainObject(input)) throw new Error("verifyRun input must be a plain object");
  const opts = validateGateOptions(options);
  if (input.run_mode !== undefined && input.run_mode !== "benchmark" && input.run_mode !== "infra_smoke") {
    throw new Error("run_mode must be 'benchmark' or 'infra_smoke'");
  }
  const runMode = input.run_mode ?? "benchmark";
  const win = validateRunWindow(input.run_window);
  const { byQuestion, evaluatedSet, responderSet, coordSet, effectiveInfraSmoke } = validateAnswerKeys(input.answer_keys, runMode);
  const { run_id, stage, roster } = input.answer_keys;
  if (!Array.isArray(input.submissions) || !Array.isArray(input.mcp_logs) || !Array.isArray(input.peer_logs)) {
    throw new Error("submissions, mcp_logs, and peer_logs must be arrays");
  }

  const isInfraSmoke = effectiveInfraSmoke;
  const twoSourceEligible = !isInfraSmoke;
  const grouped = new Map();
  let foreignRunSubmissions = 0;
  let unmatchedSubmissions = 0;

  for (const sub of input.submissions) {
    if (!isPlainObject(sub)) { unmatchedSubmissions++; continue; }
    if (sub.run_id !== run_id) { foreignRunSubmissions++; continue; }
    const exp = typeof sub.question_id === "string" ? byQuestion.get(sub.question_id) : null;
    if (!exp || sub.assignment_id !== exp.assignment_id || sub.worker_id !== exp.worker_id) {
      unmatchedSubmissions++;
      continue;
    }
    const list = grouped.get(exp.question_id) ?? [];
    list.push(sub);
    grouped.set(exp.question_id, list);
  }

  let verifiedCorrect = 0;
  let correctButUnverified = 0;
  let incorrect = 0;
  let missing = 0;
  let duplicates = 0;
  let outOfWindowSubmissions = 0;
  const directedPeers = new Set();
  const unorderedPeers = new Set();
  const assignments = [];

  for (const [qid, expected] of byQuestion.entries()) {
    const subs = grouped.get(qid) ?? [];
    if (subs.length === 0) {
      missing++;
      assignments.push({ question_id: qid, assignment_id: expected.assignment_id, status: "missing", reasons: ["no_submission"] });
      continue;
    }
    if (subs.length > 1) duplicates += subs.length - 1;

    const reasons = [];
    let allExact = true;
    let earliestSubmittedAt = Infinity;
    let firstAnswer = null;

    for (const sub of subs) {
      if (!inWindow(sub.submitted_at_ms, win)) {
        outOfWindowSubmissions++;
        allExact = false;
        reasons.push("submitted_at_out_of_window");
      } else if (sub.submitted_at_ms < earliestSubmittedAt) {
        earliestSubmittedAt = sub.submitted_at_ms;
      }
      const parsed = validateWorkerResponse(sub.response, qid);
      if (!parsed.ok) { allExact = false; reasons.push(parsed.error); continue; }
      if (firstAnswer === null) firstAnswer = parsed.value.answer;
      else if (parsed.value.answer !== firstAnswer) { allExact = false; reasons.push("duplicate_submission_conflict"); }
      if (parsed.value.answer !== expected.expected_answer) { allExact = false; reasons.push("answer_mismatch"); }
    }

    if (!allExact) {
      incorrect++;
      assignments.push({ question_id: qid, assignment_id: expected.assignment_id, status: "incorrect", reasons: [...new Set(reasons)] });
      continue;
    }

    const mcpOk = hasValidMcpReceipt(input.mcp_logs, run_id, expected, win, earliestSubmittedAt, coordSet);
    const peerOk = twoSourceEligible && hasValidPeerReceipt(input.peer_logs, run_id, stage, expected, win, earliestSubmittedAt, { evaluatedSet, responderSet, coordSet });
    if (peerOk) {
      directedPeers.add(expected.worker_id + "->" + expected.peer_worker_id);
      const pair = [expected.worker_id, expected.peer_worker_id].sort();
      unorderedPeers.add(pair[0] + "<->" + pair[1]);
    }
    if (!twoSourceEligible) reasons.push("infra_smoke_excluded_from_two_source_verdict");
    if (!mcpOk) reasons.push("missing_or_invalid_mcp_receipt");
    if (twoSourceEligible && !peerOk) reasons.push("missing_or_invalid_peer_receipt");

    if (twoSourceEligible && mcpOk && peerOk) {
      verifiedCorrect++;
      assignments.push({ question_id: qid, assignment_id: expected.assignment_id, status: "verified_correct", reasons: [] });
    } else {
      correctButUnverified++;
      assignments.push({ question_id: qid, assignment_id: expected.assignment_id, status: "correct_but_unverified", reasons });
    }
  }

  const telemetryResult = evaluateTelemetry({ telemetry: input.telemetry, run_id, run_window: win, roster });
  const costResult = validateCosts(input.costs, stage, evaluatedSet, responderSet, isInfraSmoke);
  const rule = getStageRule(stage);
  const completed = verifiedCorrect + correctButUnverified + incorrect;
  const costPerVerified = verifiedCorrect === 0 || !costResult.valid ? null : roundUsd(costResult.actual_cost_usd / verifiedCorrect);
  const participationVerdict = isInfraSmoke
    ? "excluded_infra_smoke"
    : (verifiedCorrect >= rule.min_verified_correct && correctButUnverified === 0 ? "verified" : "unverified");

  const metrics = {
    schema_version: SCHEMA_VERSION,
    run_id,
    stage,
    assigned: stage,
    completed,
    verified_correct: verifiedCorrect,
    missing,
    duplicates,
    incorrect,
    correct_but_unverified: correctButUnverified,
    unmatched_submissions: unmatchedSubmissions,
    foreign_run_submissions: foreignRunSubmissions,
    out_of_window_submissions: outOfWindowSubmissions,
    unique_peer_relationships: directedPeers.size,
    unique_peer_relationships_unordered: unorderedPeers.size,
    peak_overlapping_distinct_workers: telemetryResult.peak_overlapping_distinct_workers,
    peak_overlapping_requests: telemetryResult.peak_overlapping_requests,
    evaluated_worker_concurrency: telemetryResult.evaluated_worker_concurrency,
    responding_agent_concurrency: telemetryResult.responding_agent_concurrency,
    concurrency_basis: telemetryResult.concurrency_basis,
    simultaneous_model_execution_proven: telemetryResult.simultaneous_model_execution_proven,
    telemetry_source: telemetryResult.telemetry_source,
    clock_domain: telemetryResult.clock_domain,
    clock_skew_bound_ms: telemetryResult.clock_skew_bound_ms,
    telemetry_coverage: telemetryResult.telemetry_coverage,
    invalid_telemetry_intervals: telemetryResult.invalid_intervals,
    excluded_non_inference_intervals: telemetryResult.excluded_non_inference_intervals,
    telemetry_errors: telemetryResult.telemetry_errors,
    elapsed_wall_ms: win.elapsed_wall_ms,
    actual_cost_usd: costResult.actual_cost_usd,
    cost_breakdown: costResult.breakdown,
    cost_per_verified_correct_usd: costPerVerified,
    leaked_vms: input.leaked_vms,
    two_source_participation_eligible: twoSourceEligible,
    participation_verdict: participationVerdict,
  };

  const gate = evaluateStageGate(metrics, opts);
  return { ...metrics, ...gate, assignments };
}

function main(argv) {
  let bundlePath = null;
  let format = "json";
  const opts = {};
  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length || !argv[i + 1].trim() || argv[i + 1].startsWith("--")) { console.error("missing value for " + flag); return null; }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--bundle") { bundlePath = nextVal(i, "--bundle"); if (!bundlePath) return 2; i++; }
    else if (argv[i] === "--markdown") format = "markdown";
    else if (argv[i] === "--require-simultaneous-execution") opts.require_simultaneous_execution = true;
    else if (argv[i] === "--prior-cumulative-cost") {
      const raw = nextVal(i, "--prior-cumulative-cost");
      if (!raw) return 2;
      const val = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
      if (!isFiniteNonNeg(val)) { console.error("invalid --prior-cumulative-cost: " + raw); return 2; }
      opts.prior_cumulative_5_20_100_cost_usd = val;
      i++;
    } else {
      console.error("usage: node verifier/verify-run.mjs --bundle <path> [--markdown] [--prior-cumulative-cost <usd>] [--require-simultaneous-execution]");
      return 2;
    }
  }
  if (!bundlePath) { console.error("missing --bundle <path>"); return 2; }
  const report = verifyRun(JSON.parse(readFileSync(resolve(bundlePath), "utf8")), opts);
  console.log(format === "markdown" ? formatStageSummaryTable([report]) : JSON.stringify(report, null, 2));
  return report.stage_gate_pass ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
