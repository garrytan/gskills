import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { simulateAllStages, simulateStage } from "../harness/simulate-run.mjs";
import { verifyRun } from "../verifier/verify-run.mjs";
import { ALLOWED_MCP_TOOLS } from "../verifier/schema.mjs";

const VERIFY_CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../verifier/verify-run.mjs");

function clone(obj) {
  return structuredClone(obj);
}

describe("verifyRun end-to-end & fault injection", () => {
  it("passes stages 1, 5, 20, and 100 end-to-end at $0 spend", async () => {
    const { reports, summary_table, all_passed } = await simulateAllStages({ seed: "test-seed-all-stages" });
    assert.equal(all_passed, true);
    assert.equal(reports.length, 4);
    assert.deepEqual(reports.map((r) => r.stage), [1, 5, 20, 100]);
    assert.deepEqual(reports.map((r) => r.verified_correct), [1, 5, 20, 100]);
    assert.deepEqual(reports.map((r) => r.unique_peer_relationships), [1, 5, 20, 100]);
    assert.deepEqual(reports.map((r) => r.actual_cost_usd), [0, 0, 0, 0]);
    assert.deepEqual(reports.map((r) => r.cost_per_verified_correct_usd), [0, 0, 0, 0]);
    assert.equal(reports[0].evaluated_worker_concurrency.peak_overlapping_distinct_workers, 1);
    assert.equal(reports[0].responding_agent_concurrency.peak_overlapping_distinct_workers, 1);
    assert.ok(summary_table.includes("simultaneous_inference_intervals"));
  });

  it("classifies exact answer with missing MCP receipt as correct_but_unverified and halts", async () => {
    const { bundle } = await simulateStage({ stage: 1, run_id: "f-no-mcp", seed: "s" });
    bundle.mcp_logs = [];
    const r = verifyRun(bundle);
    assert.equal(r.verified_correct, 0);
    assert.equal(r.correct_but_unverified, 1);
    assert.equal(r.cost_per_verified_correct_usd, null);
    assert.equal(r.stage_gate_pass, false);
    assert.ok(r.halt_reasons.some((x) => x.includes("correct_but_unverified")));
  });

  it("classifies exact answer with missing peer receipt as correct_but_unverified and halts", async () => {
    const { bundle } = await simulateStage({ stage: 1, run_id: "f-no-peer", seed: "s" });
    bundle.peer_logs = [];
    const r = verifyRun(bundle);
    assert.equal(r.verified_correct, 0);
    assert.equal(r.correct_but_unverified, 1);
    assert.equal(r.unique_peer_relationships, 0);
    assert.equal(r.stage_gate_pass, false);
  });

  it("rejects self-loop peer logs and self-loop answer_keys", async () => {
    const { bundle } = await simulateStage({ stage: 5, run_id: "f-self-loop", seed: "s" });
    const spoofed = clone(bundle);
    spoofed.peer_logs[0].peer_worker_id = spoofed.peer_logs[0].worker_id;
    const r = verifyRun(spoofed);
    assert.equal(r.verified_correct, 4);
    assert.equal(r.correct_but_unverified, 1);
    assert.equal(r.stage_gate_pass, false);

    const badKeys = clone(bundle);
    badKeys.answer_keys.answers[0].peer_worker_id = badKeys.answer_keys.answers[0].worker_id;
    assert.throws(() => verifyRun(badKeys), /invalid peer_worker_id/);
  });

  it("rejects coordinator-as-peer impersonation and non-participating Stage 5 peers", async () => {
    const { bundle } = await simulateStage({ stage: 5, run_id: "f-coord-peer", seed: "s" });

    // Variant 1: peer_worker_id = "coordinator"
    const v1 = clone(bundle);
    v1.peer_logs[0].peer_worker_id = "coordinator";
    const r1 = verifyRun(v1);
    assert.equal(r1.verified_correct, 4);
    assert.equal(r1.correct_but_unverified, 1);
    assert.equal(r1.stage_gate_pass, false);

    // Variant 2: responder_role = "coordinator"
    const v2 = clone(bundle);
    v2.peer_logs[0].responder_role = "coordinator";
    const r2 = verifyRun(v2);
    assert.equal(r2.verified_correct, 4);
    assert.equal(r2.correct_but_unverified, 1);
    assert.equal(r2.stage_gate_pass, false);

    // Variant 3: impersonated_by = "coordinator" alongside a valid peer log -> taints assignment fail-closed
    const v3 = clone(bundle);
    v3.peer_logs.push({ ...clone(v3.peer_logs[0]), impersonated_by: "coordinator" });
    const r3 = verifyRun(v3);
    assert.equal(r3.verified_correct, 4);
    assert.equal(r3.correct_but_unverified, 1);
    assert.equal(r3.stage_gate_pass, false);

    // Variant 4: non-participating responder-001 in Stage 5 peer_logs
    const v4 = clone(bundle);
    v4.peer_logs[0].peer_worker_id = "responder-001";
    const r4 = verifyRun(v4);
    assert.equal(r4.verified_correct, 4);
    assert.equal(r4.correct_but_unverified, 1);
    assert.equal(r4.stage_gate_pass, false);

    // Variant 5: coordinator or non-participating peer directly in answer_keys -> throws fail-closed
    const v5 = clone(bundle);
    v5.answer_keys.answers[0].peer_worker_id = "coordinator";
    assert.throws(() => verifyRun(v5), /invalid peer_worker_id/);

    const v6 = clone(bundle);
    v6.answer_keys.answers[0].peer_worker_id = "responder-001";
    assert.throws(() => verifyRun(v6), /peer_worker_id must be in evaluated_workers/);
  });

  it("explicitly excludes 1-worker infra smoke tests from two-source participation verdicts", async () => {
    const { bundle } = await simulateStage({ stage: 1, run_id: "f-smoke", seed: "s" });

    // Explicit run_mode: "infra_smoke"
    const explicitSmoke = clone(bundle);
    explicitSmoke.run_mode = "infra_smoke";
    const r1 = verifyRun(explicitSmoke);
    assert.equal(r1.two_source_participation_eligible, false);
    assert.equal(r1.participation_verdict, "excluded_infra_smoke");
    assert.equal(r1.verified_correct, 0);
    assert.equal(r1.correct_but_unverified, 1);
    assert.equal(r1.unique_peer_relationships, 0);
    assert.equal(r1.stage_gate_pass, false);
    assert.ok(r1.halt_reasons.includes("infra_smoke_excluded_from_two_source_verdict"));

    // Implicit 1-worker Stage 1 with no responding agent
    const implicitSmoke = clone(bundle);
    implicitSmoke.answer_keys.roster.responding_agents = [];
    implicitSmoke.answer_keys.answers[0].peer_worker_id = null;
    implicitSmoke.peer_logs = [];
    implicitSmoke.telemetry.intervals = implicitSmoke.telemetry.intervals.filter((iv) => iv.worker_id === "worker-001");
    const r2 = verifyRun(implicitSmoke);
    assert.equal(r2.two_source_participation_eligible, false);
    assert.equal(r2.participation_verdict, "excluded_infra_smoke");
    assert.equal(r2.verified_correct, 0);
    assert.equal(r2.stage_gate_pass, false);
  });

  it("counts both Stage 1 agents in actual_cost_usd and cost_per_verified_correct_usd and rejects missing responder cost", async () => {
    const { bundle } = await simulateStage({
      stage: 1,
      run_id: "f-s1-cost",
      seed: "s",
      evaluated_workers_cost_usd: 0.24,
      responding_agents_cost_usd: 0.14,
    });
    const r = verifyRun(bundle);
    assert.equal(r.stage_gate_pass, true);
    assert.equal(r.actual_cost_usd, 0.38);
    assert.equal(r.cost_per_verified_correct_usd, 0.38);

    const missingRespCost = clone(bundle);
    delete missingRespCost.costs.responding_agents_cost_usd;
    const rMissing = verifyRun(missingRespCost);
    assert.equal(rMissing.actual_cost_usd, null);
    assert.equal(rMissing.cost_per_verified_correct_usd, null);
    assert.equal(rMissing.stage_gate_pass, false);
    assert.ok(rMissing.halt_reasons.includes("invalid_actual_cost_usd"));

    const exactPerAgent = clone(bundle);
    exactPerAgent.costs.per_agent_cost_usd = { "worker-001": 0.24, "responder-001": 0.14 };
    assert.equal(verifyRun(exactPerAgent).stage_gate_pass, true);

    const hiddenExtraAgent = clone(bundle);
    hiddenExtraAgent.costs.per_agent_cost_usd = { "worker-001": 0.24, "responder-001": 0.14, "ghost-agent": 1.0 };
    assert.equal(verifyRun(hiddenExtraAgent).stage_gate_pass, false);

    const extraResponder = clone(bundle);
    extraResponder.answer_keys.roster.responding_agents.push("responder-002");
    assert.throws(() => verifyRun(extraResponder), /at most 1 responding agent/);
  });

  it("accepts all 8 read-only MCP allowlist tools and rejects MCP log spoofing vectors", async () => {
    const { bundle } = await simulateStage({ stage: 1, run_id: "f-mcp-spoof", seed: "s" });

    for (const tool of ALLOWED_MCP_TOOLS) {
      const okBundle = clone(bundle);
      okBundle.mcp_logs[0].tool = tool;
      assert.equal(verifyRun(okBundle).verified_correct, 1, "expected allowlist tool to pass: " + tool);
    }

    const mutations = [
      (b) => { b.mcp_logs[0].trusted = false; },
      (b) => { b.mcp_logs[0].run_id = "other-run"; },
      (b) => { b.mcp_logs[0].worker_id = "worker-999"; },
      (b) => { b.mcp_logs[0].gbrain_slug = "synth-qa/other/q-001"; },
      (b) => { b.mcp_logs[0].gbrain_lookup_key = "synth-qa/other/q-001"; },
      (b) => { b.mcp_logs[0].ok = false; },
      (b) => { b.mcp_logs[0].status = 404; },
      (b) => { b.mcp_logs[0].tool = "put_page"; },
      (b) => { b.mcp_logs[0].tool = "edit_page"; },
      (b) => { b.mcp_logs[0].byte_length = 0; },
      (b) => { b.mcp_logs[0].timestamp_ms = b.submissions[0].submitted_at_ms + 1; },
      (b) => { b.mcp_logs[0].timestamp_ms = b.run_window.start_ms - 1; },
    ];
    for (let i = 0; i < mutations.length; i++) {
      const bad = clone(bundle);
      mutations[i](bad);
      const res = verifyRun(bad);
      assert.equal(res.verified_correct, 0, "MCP spoof mutation #" + i + " should not verify");
      assert.equal(res.correct_but_unverified, 1, "MCP spoof mutation #" + i + " should be correct_but_unverified");
      assert.equal(res.stage_gate_pass, false);
    }
  });

  it("rejects peer log spoofing vectors (untrusted, undelivered, unreplied, zero bytes, causality)", async () => {
    const { bundle } = await simulateStage({ stage: 1, run_id: "f-peer-spoof", seed: "s" });
    const mutations = [
      (b) => { b.peer_logs[0].trusted = false; },
      (b) => { b.peer_logs[0].run_id = "other-run"; },
      (b) => { b.peer_logs[0].ok = false; },
      (b) => { b.peer_logs[0].delivered = false; },
      (b) => { b.peer_logs[0].replied = false; },
      (b) => { b.peer_logs[0].reply_byte_length = 0; },
      (b) => { b.peer_logs[0].timestamp_ms = b.submissions[0].submitted_at_ms + 1; },
      (b) => { b.peer_logs[0].sent_at_ms = b.peer_logs[0].timestamp_ms + 5; },
    ];
    for (let i = 0; i < mutations.length; i++) {
      const bad = clone(bundle);
      mutations[i](bad);
      const res = verifyRun(bad);
      assert.equal(res.verified_correct, 0, "Peer spoof mutation #" + i + " should not verify");
      assert.equal(res.correct_but_unverified, 1);
      assert.equal(res.stage_gate_pass, false);
    }
  });

  it("halts on missing answers and handles both conflicting and identical duplicate submissions fail-closed", async () => {
    const { bundle } = await simulateStage({ stage: 5, run_id: "f-dup-miss", seed: "s" });

    // Missing answer
    const miss = clone(bundle);
    miss.submissions.pop();
    const rMiss = verifyRun(miss);
    assert.equal(rMiss.missing, 1);
    assert.equal(rMiss.completed, 4);
    assert.equal(rMiss.stage_gate_pass, false);

    // Conflicting duplicate (wrong attempt + passing attempt): never cherry-pick!
    const conflict = clone(bundle);
    conflict.submissions.push({
      ...clone(conflict.submissions[0]),
      response: { question_id: conflict.submissions[0].question_id, answer: "WRONG:ANSWER:00000000" },
    });
    const rConf = verifyRun(conflict);
    assert.equal(rConf.duplicates, 1);
    assert.equal(rConf.incorrect, 1);
    assert.equal(rConf.verified_correct, 4);
    assert.equal(rConf.stage_gate_pass, false);

    // Identical duplicate: still increments duplicates and halts stage gate
    const identical = clone(bundle);
    identical.submissions.push(clone(identical.submissions[0]));
    const rIdent = verifyRun(identical);
    assert.equal(rIdent.duplicates, 1);
    assert.equal(rIdent.stage_gate_pass, false);
    assert.ok(rIdent.halt_reasons.some((x) => x.includes("duplicates=1")));
  });

  it("handles raw JSON string responses, malformed payloads, and foreign/unmatched submissions", async () => {
    const { bundle } = await simulateStage({ stage: 1, run_id: "f-json-sub", seed: "s" });
    const rawOk = clone(bundle);
    rawOk.submissions[0].response = JSON.stringify(rawOk.submissions[0].response);
    assert.equal(verifyRun(rawOk).stage_gate_pass, true);

    const malformed = clone(bundle);
    malformed.submissions[0].response = { ...malformed.submissions[0].response, extra: "bad" };
    const rMal = verifyRun(malformed);
    assert.equal(rMal.incorrect, 1);
    assert.equal(rMal.verified_correct, 0);
    assert.equal(rMal.stage_gate_pass, false);

    const foreign = clone(bundle);
    foreign.submissions.push({ ...clone(foreign.submissions[0]), run_id: "other-run" });
    const rFor = verifyRun(foreign);
    assert.equal(rFor.foreign_run_submissions, 1);
    assert.equal(rFor.stage_gate_pass, false);

    const unmatched = clone(bundle);
    unmatched.submissions.push({ ...clone(unmatched.submissions[0]), question_id: "q-999" });
    const rUnm = verifyRun(unmatched);
    assert.equal(rUnm.unmatched_submissions, 1);
    assert.equal(rUnm.stage_gate_pass, false);
  });

  it("blocks Stage 20 missing-worker masking, out-of-window bypasses, duplicate worker_id keys, and case-insensitive role spoofing", async () => {
    const { bundle: s20 } = await simulateStage({ stage: 20, run_id: "s20-sec", seed: "s" });

    // Rogue submission with wrong worker_id/assignment_id cannot mask missing q-020 on Stage 20
    const masked = clone(s20);
    masked.submissions[19] = {
      run_id: "s20-sec",
      question_id: "q-020",
      assignment_id: "bogus",
      worker_id: "rogue-999",
      submitted_at_ms: -1,
      response: "bad",
    };
    const rMask = verifyRun(masked);
    assert.equal(rMask.unmatched_submissions, 1);
    assert.equal(rMask.missing, 1);
    assert.equal(rMask.stage_gate_pass, false);

    // Out-of-window submission on Stage 20 triggers zero-tolerance halt (not tolerable incorrect)
    const late = clone(s20);
    late.submissions[19].submitted_at_ms = late.run_window.end_ms + 1;
    const rLate = verifyRun(late);
    assert.equal(rLate.out_of_window_submissions, 1);
    assert.equal(rLate.stage_gate_pass, false);

    // Duplicate worker_id across answer_keys.answers rejected fail-closed
    const { bundle: s5 } = await simulateStage({ stage: 5, run_id: "s5-sec", seed: "s" });
    const dupWorkers = clone(s5);
    for (const a of dupWorkers.answer_keys.answers) {
      a.worker_id = "worker-001";
      a.peer_worker_id = "worker-002";
    }
    assert.throws(() => verifyRun(dupWorkers), /duplicate worker_id/i);

    // Case-insensitive peer_role coordinator & MCP impersonated_by rejected
    const badPeerRole = clone(s5);
    badPeerRole.peer_logs[0].peer_role = "Coordinator";
    assert.equal(verifyRun(badPeerRole).correct_but_unverified, 1);
    assert.equal(verifyRun(badPeerRole).stage_gate_pass, false);

    const mcpImpersonated = clone(s5);
    mcpImpersonated.mcp_logs[0].impersonated_by = "coordinator";
    assert.equal(verifyRun(mcpImpersonated).correct_but_unverified, 1);
    assert.equal(verifyRun(mcpImpersonated).stage_gate_pass, false);

    // Unknown clock_domain halts verifyRun fail-closed
    const badClock = clone(s5);
    badClock.telemetry.clock_domain = "unknown_clock";
    const rClock = verifyRun(badClock);
    assert.equal(rClock.concurrency_basis, "unverified");
    assert.equal(rClock.telemetry_coverage, 0);
    assert.equal(rClock.stage_gate_pass, false);
  });

  it("enforces fail-closed options, JSON null costs, per_agent sum checks, duplicate causality, and CLI cumulative cost flags", async () => {
    const { bundle } = await simulateStage({ stage: 5, run_id: "s5-opts", seed: "s", evaluated_workers_cost_usd: 3.0 });

    assert.throws(() => verifyRun(bundle, Object.create({ prior_cumulative_5_20_100_cost_usd: 86 })), /plain object/);
    assert.throws(() => verifyRun(bundle, null), /plain object/);

    const zeroPrior = { prior_cumulative_5_20_100_cost_usd: 0 };
    const nullInfra = clone(bundle);
    nullInfra.costs.infra_and_overhead_cost_usd = null;
    assert.equal(verifyRun(nullInfra, zeroPrior).stage_gate_pass, false);

    assert.equal(verifyRun(bundle).stage_gate_pass, false);
    assert.ok(verifyRun(bundle).halt_reasons.includes("missing_prior_cumulative_5_20_100_cost_usd"));
    assert.equal(verifyRun(bundle, { prior_cumulative_5_20_100_cost_usd: null }).stage_gate_pass, false);
    assert.equal(verifyRun(bundle, { prior_cumulative_5_20_100_cost_usd: 85.0 }).stage_gate_pass, false);

    const reqSim = clone(bundle);
    reqSim.telemetry.telemetry_source = "worker_request_intervals";
    assert.equal(verifyRun(reqSim, { ...zeroPrior, require_simultaneous_execution: true }).stage_gate_pass, false);

    const badSum = clone(bundle);
    badSum.costs.per_agent_cost_usd = { "worker-001": 1.0, "worker-002": 1.0, "worker-003": 1.0, "worker-004": 1.0, "worker-005": 1.0 };
    assert.equal(verifyRun(badSum, zeroPrior).stage_gate_pass, false);

    // Duplicate earliestSubmittedAt causality: earlier duplicate predating MCP receipt -> correct_but_unverified
    const dupEarly = clone(bundle);
    dupEarly.submissions.push({ ...clone(dupEarly.submissions[0]), submitted_at_ms: dupEarly.mcp_logs[0].timestamp_ms - 1 });
    const rDupEarly = verifyRun(dupEarly, zeroPrior);
    assert.equal(rDupEarly.duplicates, 1);
    assert.equal(rDupEarly.correct_but_unverified, 1);
    assert.equal(rDupEarly.stage_gate_pass, false);

    // CLI enforces --prior-cumulative-cost and --require-simultaneous-execution
    const dir = mkdtempSync(join(tmpdir(), "mr-synth-cli-"));
    try {
      const bPath = join(dir, "bundle.json");
      writeFileSync(bPath, JSON.stringify(bundle), "utf8");
      const okOut = execFileSync(process.execPath, [VERIFY_CLI, "--bundle", bPath, "--prior-cumulative-cost", "10.0", "--require-simultaneous-execution"], { encoding: "utf8" });
      assert.equal(JSON.parse(okOut).stage_gate_pass, true);
      assert.throws(() => execFileSync(process.execPath, [VERIFY_CLI, "--bundle", bPath], { stdio: "pipe" }));
      assert.throws(() => execFileSync(process.execPath, [VERIFY_CLI, "--bundle", bPath, "--prior-cumulative-cost", "85.0"], { stdio: "pipe" }));
      assert.throws(() => execFileSync(process.execPath, [VERIFY_CLI, "--bundle", bPath, "--prior-cumulative-cost"], { stdio: "pipe" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks actor/responder impersonation in peer and MCP logs and fails closed when prior cumulative cost is omitted", async () => {
    const zeroPrior = { prior_cumulative_5_20_100_cost_usd: 0 };
    const { bundle } = await simulateStage({ stage: 5, run_id: "s5-actor-impersonation", seed: "s" });

    // Valid actor_id / actor_role / responder_id fields still verify cleanly
    const validTagged = clone(bundle);
    validTagged.mcp_logs[0].actor_id = validTagged.mcp_logs[0].worker_id;
    validTagged.mcp_logs[0].actor_role = "participating_worker";
    validTagged.peer_logs[0].actor_id = validTagged.peer_logs[0].worker_id;
    validTagged.peer_logs[0].actor_role = "worker";
    validTagged.peer_logs[0].responder_id = validTagged.peer_logs[0].peer_worker_id;
    assert.equal(verifyRun(validTagged, zeroPrior).stage_gate_pass, true);

    // 1a: peer_logs coordinator actor_id/actor_role/responder_id + non-coordinator mismatch
    for (const mutate of [
      (b) => { b.peer_logs[0].actor_id = "coordinator"; b.peer_logs[0].actor_role = "coordinator"; b.peer_logs[0].responder_id = "coordinator"; },
      (b) => { b.peer_logs[0].actor_id = "worker-002"; },
      (b) => { b.peer_logs[0].responder_id = "worker-003"; },
      (b) => { b.peer_logs[0].actor_role = "harness_proxy"; },
    ]) {
      const bad = clone(bundle);
      mutate(bad);
      const r = verifyRun(bad, zeroPrior);
      assert.equal(r.verified_correct, 4);
      assert.equal(r.correct_but_unverified, 1);
      assert.equal(r.stage_gate_pass, false);
    }

    // 1b: mcp_logs cross-worker actor_id / proxy actor_role spoofing (overwrite and append)
    for (const mutate of [
      (b) => { b.mcp_logs[0].actor_id = "worker-002"; b.mcp_logs[0].actor_role = "harness_proxy"; },
      (b) => { b.mcp_logs[0].actor_id = "worker-002"; },
      (b) => { b.mcp_logs[0].actor_role = "harness_proxy"; },
      (b) => { b.mcp_logs.push({ ...clone(b.mcp_logs[0]), actor_id: "worker-002", actor_role: "harness_proxy" }); },
    ]) {
      const bad = clone(bundle);
      mutate(bad);
      const r = verifyRun(bad, zeroPrior);
      assert.equal(r.verified_correct, 4);
      assert.equal(r.correct_but_unverified, 1);
      assert.equal(r.stage_gate_pass, false);
    }

    // 1c: appended peer_logs record with coordinator worker_id poisons assignment fail-closed
    const poisoned = clone(bundle);
    poisoned.peer_logs.push({ ...clone(poisoned.peer_logs[0]), worker_id: "coordinator" });
    const rPoison = verifyRun(poisoned, zeroPrior);
    assert.equal(rPoison.verified_correct, 4);
    assert.equal(rPoison.correct_but_unverified, 1);
    assert.equal(rPoison.stage_gate_pass, false);

    // 2: omitted prior_cumulative_5_20_100_cost_usd fails closed on Stage 20
    const { bundle: s20 } = await simulateStage({ stage: 20, run_id: "s20-omit-prior", seed: "s", evaluated_workers_cost_usd: 13.93 });
    const rOmit = verifyRun(s20);
    assert.equal(rOmit.stage_gate_pass, false);
    assert.ok(rOmit.halt_reasons.includes("missing_prior_cumulative_5_20_100_cost_usd"));
    assert.equal(verifyRun(s20, { prior_cumulative_5_20_100_cost_usd: 3.48 }).stage_gate_pass, true);
  });
});
