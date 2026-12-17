#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateRun } from "../generator/generate-run.mjs";
import { solveTask } from "../worker/solve-task.mjs";
import { verifyRun } from "../verifier/verify-run.mjs";
import { formatStageSummaryTable } from "../verifier/stage-gate.mjs";

const WAVE_SIZE_BY_STAGE = Object.freeze({ 1: 1, 5: 5, 20: 10, 100: 20 });

export async function simulateStage({
  stage,
  run_id = "sim-stage-" + stage,
  seed = "deterministic-offline-seed-v1",
  telemetry_source = "provider_gateway_intervals",
  clock_domain = "single_coordinator_monotonic_utc",
  clock_skew_bound_ms = 0,
  evaluated_workers_cost_usd = 0,
  responding_agents_cost_usd = 0,
  infra_and_overhead_cost_usd = 0,
  prior_cumulative_5_20_100_cost_usd = 0,
} = {}) {
  const generated = generateRun({ run_id, stage, seed });
  const { public_tasks, gbrain_seed_records, peer_seed_records, answer_keys } = generated;

  const gbrainIndex = new Map(gbrain_seed_records.records.map((r) => [r.gbrain_lookup_key, r]));
  const peerIndex = new Map();
  for (const [peerId, entries] of Object.entries(peer_seed_records.by_peer_worker)) {
    for (const e of entries) {
      peerIndex.set(peerId + "|" + e.assignment_id, e);
    }
  }

  const baseMs = 1_760_000_000_000;
  const waveSize = WAVE_SIZE_BY_STAGE[stage] ?? 1;
  const waveDurationMs = 1_000;
  const numWaves = Math.ceil(stage / waveSize);
  const runWindow = { start_ms: baseMs, end_ms: baseMs + numWaves * waveDurationMs + 500 };

  const mcpLogs = [];
  const peerLogs = [];
  const intervals = [];
  const submissions = [];
  const responderSeen = new Set();

  for (let i = 0; i < public_tasks.tasks.length; i++) {
    const task = public_tasks.tasks[i];
    const wave = Math.floor(i / waveSize);
    const waveStart = baseMs + wave * waveDurationMs;
    const queuedStart = waveStart;
    const queuedEnd = waveStart + 50;
    const mcpTs = waveStart + 100;
    const peerSentTs = waveStart + 120;
    const peerReplyTs = waveStart + 220;
    const inferStart = waveStart + 250;
    const inferEnd = waveStart + 750;
    const submittedAt = waveStart + 800;

    intervals.push({
      run_id,
      worker_id: task.worker_id,
      request_id: "queue-" + task.question_id,
      kind: "queued",
      start_ms: queuedStart,
      end_ms: queuedEnd,
    });
    intervals.push({
      run_id,
      worker_id: task.worker_id,
      request_id: "wait-" + task.question_id,
      kind: "waiting_for_peer",
      start_ms: peerSentTs,
      end_ms: peerReplyTs,
    });
    intervals.push({
      run_id,
      worker_id: task.worker_id,
      request_id: "inf-" + task.question_id,
      kind: "inference",
      start_ms: inferStart,
      end_ms: inferEnd,
    });

    if (stage === 1 && !responderSeen.has(task.peer_worker_id)) {
      responderSeen.add(task.peer_worker_id);
      intervals.push({
        run_id,
        worker_id: task.peer_worker_id,
        request_id: "resp-inf-" + task.question_id,
        kind: "inference",
        start_ms: peerSentTs + 10,
        end_ms: peerReplyTs - 10,
      });
    }

    const response = await solveTask(task, {
      mcpLookup: async ({ gbrain_lookup_key, assignment_id, question_id, worker_id }) => {
        const rec = gbrainIndex.get(gbrain_lookup_key);
        if (!rec) throw new Error("GBrain record not found: " + gbrain_lookup_key);
        const { gbrain_slug } = rec;
        mcpLogs.push({
          trusted: true,
          run_id,
          assignment_id,
          question_id,
          worker_id,
          gbrain_slug,
          gbrain_lookup_key,
          tool: "get_page",
          ok: true,
          status: 200,
          byte_length: Buffer.byteLength(rec.content, "utf8"),
          timestamp_ms: mcpTs,
        });
        return { fact_a_value: rec.fact_a_value };
      },
      peerExchange: async ({ peer_worker_id, assignment_id, question_id, worker_id }) => {
        const rec = peerIndex.get(peer_worker_id + "|" + assignment_id);
        if (!rec) throw new Error("Peer fact not found for " + peer_worker_id);
        peerLogs.push({
          trusted: true,
          run_id,
          assignment_id,
          question_id,
          worker_id,
          peer_worker_id,
          responder_role: stage === 1 ? "responding_agent" : "participating_worker",
          ok: true,
          delivered: true,
          replied: true,
          reply_byte_length: Buffer.byteLength(rec.fact_b_value, "utf8"),
          sent_at_ms: peerSentTs,
          timestamp_ms: peerReplyTs,
        });
        return { fact_b_value: rec.fact_b_value };
      },
    });

    submissions.push({
      run_id,
      assignment_id: task.assignment_id,
      question_id: task.question_id,
      worker_id: task.worker_id,
      submitted_at_ms: submittedAt,
      response,
    });
  }

  const bundle = {
    answer_keys,
    run_window: runWindow,
    submissions,
    mcp_logs: mcpLogs,
    peer_logs: peerLogs,
    telemetry: {
      run_id,
      telemetry_source,
      clock_domain,
      clock_skew_bound_ms,
      intervals,
    },
    costs: {
      evaluated_workers_cost_usd,
      responding_agents_cost_usd,
      infra_and_overhead_cost_usd,
    },
    leaked_vms: 0,
  };

  const report = verifyRun(bundle, { prior_cumulative_5_20_100_cost_usd });
  return { generated, bundle, report };
}

export async function simulateAllStages({ seed = "deterministic-offline-seed-v1" } = {}) {
  const reports = [];
  for (const stage of [1, 5, 20, 100]) {
    const { report } = await simulateStage({ stage, run_id: "offline-stage-" + stage, seed });
    reports.push(report);
  }
  return {
    reports,
    summary_table: formatStageSummaryTable(reports),
    all_passed: reports.every((r) => r.stage_gate_pass),
  };
}

async function main(argv) {
  let stageArg = "all";
  let seed = "deterministic-offline-seed-v1";
  let format = "markdown";
  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length || !argv[i + 1].trim() || argv[i + 1].startsWith("--")) { console.error("missing value for " + flag); return null; }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--stage") { stageArg = nextVal(i, "--stage"); if (!stageArg) return 2; i++; }
    else if (argv[i] === "--seed") { seed = nextVal(i, "--seed"); if (!seed) return 2; i++; }
    else if (argv[i] === "--json") format = "json";
    else if (argv[i] === "--markdown") format = "markdown";
    else {
      console.error("usage: node harness/simulate-run.mjs [--stage 1|5|20|100|all] [--seed <seed>] [--json|--markdown]");
      return 2;
    }
  }
  if (stageArg === "all") {
    const res = await simulateAllStages({ seed });
    console.log(format === "json" ? JSON.stringify(res.reports, null, 2) : res.summary_table);
    return res.all_passed ? 0 : 1;
  }
  const stage = Number(stageArg);
  const { report } = await simulateStage({ stage, seed });
  console.log(format === "json" ? JSON.stringify(report, null, 2) : formatStageSummaryTable([report]));
  return report.stage_gate_pass ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
