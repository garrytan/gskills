import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateRun } from "../generator/generate-run.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

describe("strict answer-key isolation", () => {
  it("worker modules contain zero references to answer_keys, verifier, generator, or seed records", () => {
    const workerDir = join(ROOT, "worker");
    const files = readdirSync(workerDir).filter((f) => f.endsWith(".mjs"));
    assert.ok(files.length > 0);
    const forbidden = [
      /answer[_-]keys/i,
      /\.\.\/verifier/i,
      /\bverifier\//i,
      /\.\.\/generator/i,
      /gbrain_seed_records/i,
      /peer_seed_records/i,
    ];
    for (const f of files) {
      const src = readFileSync(join(workerDir, f), "utf8");
      for (const re of forbidden) {
        assert.equal(re.test(src), false, "worker/" + f + " must not match " + re);
      }
    }
  });

  it("generator has zero imports from verifier", () => {
    const genSrc = readFileSync(join(ROOT, "generator", "generate-run.mjs"), "utf8");
    assert.equal(/\.\.\/verifier/i.test(genSrc), false);
  });

  it("public_tasks, gbrain_seed_records, and peer_seed_records never leak cross-leg facts, expected answers, or seed", () => {
    const seed = "super-secret-isolation-seed-987654";
    for (const stage of [1, 5, 20, 100]) {
      const run = generateRun({ run_id: "iso-" + stage, stage, seed });
      const pubText = JSON.stringify(run.public_tasks);
      const gbText = JSON.stringify(run.gbrain_seed_records);
      const peerText = JSON.stringify(run.peer_seed_records);

      assert.equal(pubText.includes(seed), false);
      assert.equal(gbText.includes(seed), false);
      assert.equal(peerText.includes(seed), false);

      for (const ans of run.answer_keys.answers) {
        assert.equal(pubText.includes(ans.fact_a_value), false);
        assert.equal(pubText.includes(ans.fact_b_value), false);
        assert.equal(pubText.includes(ans.expected_answer), false);

        assert.equal(gbText.includes(ans.fact_b_value), false);
        assert.equal(gbText.includes(ans.expected_answer), false);

        assert.equal(peerText.includes(ans.fact_a_value), false);
        assert.equal(peerText.includes(ans.expected_answer), false);
      }
    }
  });

  it("worker/solve-task.mjs executes cleanly in an isolated temp dir with no verifier or answer_keys present", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "mr-synth-qa-worker-iso-"));
    try {
      const isolatedWorker = join(sandbox, "solve-task.mjs");
      copyFileSync(join(ROOT, "worker", "solve-task.mjs"), isolatedWorker);
      const mod = await import(pathToFileURL(isolatedWorker).href);

      const run = generateRun({ run_id: "iso-exec", stage: 1, seed: "iso-exec-seed" });
      const task = run.public_tasks.tasks[0];
      const expected = run.answer_keys.answers[0];

      const res = await mod.solveTask(task, {
        mcpLookup: async () => ({ fact_a_value: run.gbrain_seed_records.records[0].fact_a_value }),
        peerExchange: async () => ({ fact_b_value: run.peer_seed_records.by_peer_worker[task.peer_worker_id][0].fact_b_value }),
      });
      assert.deepEqual(res, { question_id: task.question_id, answer: expected.expected_answer });
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("solveTask rejects invalid task, omitted/missing callbacks, self-loop peers, and empty lookup values", async () => {
    const { solveTask } = await import("../worker/solve-task.mjs");
    const gbrain_lookup_key = "synth-qa/r1/q-001";
    const validTask = {
      run_id: "r1",
      question_id: "q-001",
      assignment_id: "r1:q-001:worker-001",
      worker_id: "worker-001",
      peer_worker_id: "responder-001",
      gbrain_lookup_key,
    };
    const okDeps = {
      mcpLookup: async () => ({ fact_a_value: "FA-1" }),
      peerExchange: async () => ({ fact_b_value: "FB-1" }),
    };
    await assert.rejects(() => solveTask(null, okDeps), /task must be an object/);
    await assert.rejects(() => solveTask([], okDeps), /task must be an object/);
    await assert.rejects(() => solveTask(validTask), /mcpLookup and peerExchange/);
    await assert.rejects(() => solveTask(validTask, {}), /mcpLookup and peerExchange/);
    await assert.rejects(() => solveTask({ ...validTask, gbrain_lookup_key: "  " }, okDeps), /missing required fields/);
    await assert.rejects(() => solveTask({ ...validTask, peer_worker_id: validTask.worker_id }, okDeps), /peer_worker_id must differ/);
    await assert.rejects(() => solveTask(validTask, { ...okDeps, mcpLookup: async () => ({ fact_a_value: "" }) }), /fact_a_value/);
    await assert.rejects(() => solveTask(validTask, { ...okDeps, peerExchange: async () => ({ fact_b_value: null }) }), /fact_b_value/);
  });
});
