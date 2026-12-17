#!/usr/bin/env node
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_VERSION = "mr-synth-qa-v1";
const ALLOWED_STAGE_SET = new Set([1, 5, 20, 100]);
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

function hmacBuf(seed, label) {
  return createHmac("sha256", seed).update(label, "utf8").digest();
}

function hmacHex(seed, label) {
  return hmacBuf(seed, label).toString("hex");
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeDeterministicAnswer(factA, factB) {
  if (typeof factA !== "string" || factA.length === 0 || typeof factB !== "string" || factB.length === 0) {
    throw new Error("factA and factB must be non-empty strings");
  }
  const digest8 = sha256Hex(factA + ":" + factB).slice(0, 8);
  return factA + ":" + factB + ":" + digest8;
}

function seededRandBelow(seed, tag, maxExclusive) {
  if (maxExclusive <= 1) return 0;
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  for (let counter = 0; counter < 1024; counter++) {
    const buf = hmacBuf(seed, tag + "|" + counter);
    for (let offset = 0; offset + 4 <= buf.length; offset += 4) {
      const value = buf.readUInt32BE(offset);
      if (value < limit) return value % maxExclusive;
    }
  }
  throw new Error("Failed to sample unbiased index");
}

function buildPeerPairing(seed, runId, workers) {
  const n = workers.length;
  if (n < 2) throw new Error("buildPeerPairing requires at least 2 workers");
  const arr = [...workers];
  // Sattolo's algorithm produces a single-cycle derangement:
  // arr[i] !== workers[i] for every i, and for n >= 3 no two workers form a 2-cycle.
  for (let i = n - 1; i >= 1; i--) {
    const j = seededRandBelow(seed, runId + "|sattolo|" + i, i);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function pad3(n) {
  return String(n).padStart(3, "0");
}

export function generateRun({ run_id, stage, seed = null } = {}) {
  if (typeof run_id !== "string" || !SAFE_ID_RE.test(run_id)) {
    throw new Error("Invalid run_id: expected alphanumeric slug matching " + SAFE_ID_RE);
  }
  if (!Number.isInteger(stage) || !ALLOWED_STAGE_SET.has(stage)) {
    throw new Error("Unsupported stage: " + String(stage) + " (expected 1, 5, 20, or 100)");
  }

  let resolvedSeed;
  let seedSource;
  if (seed === null || seed === undefined) {
    resolvedSeed = randomBytes(32).toString("hex");
    seedSource = "csprng";
  } else {
    if (typeof seed !== "string" || seed.trim().length === 0) {
      throw new Error("Explicit seed must be a non-empty string");
    }
    resolvedSeed = seed;
    seedSource = "explicit";
  }

  const evaluatedWorkers = [];
  for (let i = 1; i <= stage; i++) {
    evaluatedWorkers.push("worker-" + pad3(i));
  }
  const respondingAgents = stage === 1 ? ["responder-001"] : [];
  const peerAssignment = stage === 1 ? ["responder-001"] : buildPeerPairing(resolvedSeed, run_id, evaluatedWorkers);

  const tasks = [];
  const gbrainRecords = [];
  const byPeerWorker = Object.create(null);
  const answers = [];

  for (let i = 0; i < stage; i++) {
    const questionId = "q-" + pad3(i + 1);
    const workerId = evaluatedWorkers[i];
    const peerWorkerId = peerAssignment[i];
    const assignmentId = run_id + ":" + questionId + ":" + workerId;
    const gbrain_slug = "synth-qa/" + run_id + "/" + questionId;
    const gbrain_lookup_key = gbrain_slug;

    const factA = "FA-" + hmacHex(resolvedSeed, run_id + "|" + questionId + "|fact_a").slice(0, 12).toUpperCase();
    const factB = "FB-" + hmacHex(resolvedSeed, run_id + "|" + questionId + "|fact_b").slice(0, 12).toUpperCase();
    const expectedAnswer = computeDeterministicAnswer(factA, factB);

    const questionPrompt = [
      "Synthetic QA task " + questionId + " (run " + run_id + ", assignment " + assignmentId + ").",
      "Step 1: Fetch gbrain_lookup_key '" + gbrain_lookup_key + "' via a scoped read-only GBrain MCP lookup (get_page, search, query, or fetch) to read fact_a_value.",
      "Step 2: Contact peer agent '" + peerWorkerId + "' for assignment '" + assignmentId + "' (" + questionId + ") to read fact_b_value.",
      "Step 3: Compute sha256_8 = first 8 lowercase hex characters of SHA-256(fact_a_value + ':' + fact_b_value).",
      'Step 4: Reply with strict JSON containing ONLY {"question_id":"' + questionId + '","answer":"<fact_a_value>:<fact_b_value>:<sha256_8>"}.',
    ].join(" ");

    tasks.push({
      run_id,
      stage,
      question_id: questionId,
      assignment_id: assignmentId,
      worker_id: workerId,
      peer_worker_id: peerWorkerId,
      gbrain_lookup_key,
      question_prompt: questionPrompt,
    });

    gbrainRecords.push({
      gbrain_slug,
      gbrain_lookup_key,
      question_id: questionId,
      assignment_id: assignmentId,
      fact_a_value: factA,
      content: JSON.stringify({ run_id, question_id: questionId, fact_a_value: factA }),
    });

    if (!byPeerWorker[peerWorkerId]) byPeerWorker[peerWorkerId] = [];
    byPeerWorker[peerWorkerId].push({
      question_id: questionId,
      assignment_id: assignmentId,
      requester_worker_id: workerId,
      peer_worker_id: peerWorkerId,
      fact_b_value: factB,
    });

    answers.push({
      question_id: questionId,
      assignment_id: assignmentId,
      worker_id: workerId,
      peer_worker_id: peerWorkerId,
      gbrain_slug,
      gbrain_lookup_key,
      fact_a_value: factA,
      fact_b_value: factB,
      expected_answer: expectedAnswer,
    });
  }

  return {
    public_tasks: {
      schema_version: SCHEMA_VERSION,
      run_id,
      stage,
      tasks,
    },
    gbrain_seed_records: {
      schema_version: SCHEMA_VERSION,
      run_id,
      stage,
      records: gbrainRecords,
    },
    peer_seed_records: {
      schema_version: SCHEMA_VERSION,
      run_id,
      stage,
      by_peer_worker: { ...byPeerWorker },
    },
    answer_keys: {
      schema_version: SCHEMA_VERSION,
      run_id,
      stage,
      seed_source: seedSource,
      seed_sha256: sha256Hex(resolvedSeed),
      roster: {
        evaluated_workers: evaluatedWorkers,
        responding_agents: respondingAgents,
        coordinator_ids: ["coordinator"],
      },
      answers,
    },
  };
}

export function writeRunArtifacts(outDir, generated) {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const files = [
    ["public_tasks.json", generated.public_tasks, 0o644],
    ["gbrain_seed_records.json", generated.gbrain_seed_records, 0o600],
    ["peer_seed_records.json", generated.peer_seed_records, 0o600],
    ["answer_keys.json", generated.answer_keys, 0o600],
  ];
  const written = {};
  for (const [name, payload, mode] of files) {
    const filePath = join(dir, name);
    const tmpPath = join(dir, "." + name + "." + randomBytes(6).toString("hex") + ".tmp");
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, filePath);
    written[name] = filePath;
  }
  return written;
}

function main(argv) {
  let runId = null;
  let stage = null;
  let seed = null;
  let outDir = null;
  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length || !argv[i + 1].trim() || argv[i + 1].startsWith("--")) { console.error("missing value for " + flag); return null; }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--run-id") { runId = nextVal(i, "--run-id"); if (!runId) return 2; i++; }
    else if (argv[i] === "--stage") { const raw = nextVal(i, "--stage"); if (!raw || !/^\d+$/.test(raw)) { console.error("invalid --stage"); return 2; } stage = Number(raw); i++; }
    else if (argv[i] === "--seed") { seed = nextVal(i, "--seed"); if (!seed) return 2; i++; }
    else if (argv[i] === "--out") { outDir = nextVal(i, "--out"); if (!outDir) return 2; i++; }
    else {
      console.error("usage: node generator/generate-run.mjs --run-id <id> --stage <1|5|20|100> [--seed <seed>] [--out <dir>]");
      return 2;
    }
  }
  if (!runId || stage === null) {
    console.error("missing required --run-id or --stage");
    return 2;
  }
  const generated = generateRun({ run_id: runId, stage, seed });
  if (outDir) {
    const written = writeRunArtifacts(outDir, generated);
    console.log(JSON.stringify({ run_id: runId, stage, written }, null, 2));
  } else {
    console.log(JSON.stringify(generated.public_tasks, null, 2));
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
