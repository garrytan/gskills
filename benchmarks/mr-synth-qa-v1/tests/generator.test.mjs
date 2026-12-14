import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDeterministicAnswer, generateRun, writeRunArtifacts } from "../generator/generate-run.mjs";

describe("generateRun", () => {
  it("is deterministic with an explicit seed and fresh with CSPRNG seed", () => {
    const a = generateRun({ run_id: "det-001", stage: 5, seed: "fixed-seed-42" });
    const b = generateRun({ run_id: "det-001", stage: 5, seed: "fixed-seed-42" });
    assert.deepEqual(a, b);
    assert.equal(a.answer_keys.seed_source, "explicit");

    const c = generateRun({ run_id: "live-001", stage: 5 });
    const d = generateRun({ run_id: "live-001", stage: 5 });
    assert.equal(c.answer_keys.seed_source, "csprng");
    assert.notEqual(c.answer_keys.seed_sha256, d.answer_keys.seed_sha256);
    assert.notEqual(c.answer_keys.answers[0].expected_answer, d.answer_keys.answers[0].expected_answer);
  });

  it("pairs Stage 1 worker with an independent responding agent (peer_worker_id !== worker_id)", () => {
    const run = generateRun({ run_id: "s1-run", stage: 1, seed: "seed-s1" });
    assert.deepEqual(run.answer_keys.roster.evaluated_workers, ["worker-001"]);
    assert.deepEqual(run.answer_keys.roster.responding_agents, ["responder-001"]);
    assert.equal(run.public_tasks.tasks.length, 1);
    assert.equal(run.public_tasks.tasks[0].worker_id, "worker-001");
    assert.equal(run.public_tasks.tasks[0].peer_worker_id, "responder-001");
    assert.notEqual(run.public_tasks.tasks[0].worker_id, run.public_tasks.tasks[0].peer_worker_id);
  });

  it("builds distinct participating-worker single-cycle pairings for stages 5, 20, and 100", () => {
    for (const stage of [5, 20, 100]) {
      const run = generateRun({ run_id: "stage-" + stage, stage, seed: "seed-" + stage });
      const evalSet = new Set(run.answer_keys.roster.evaluated_workers);
      assert.equal(evalSet.size, stage);
      assert.equal(run.answer_keys.roster.responding_agents.length, 0);
      assert.equal(run.public_tasks.tasks.length, stage);

      const directed = new Set();
      const unordered = new Set();
      const peerLoad = new Map();
      for (const task of run.public_tasks.tasks) {
        assert.ok(evalSet.has(task.worker_id));
        assert.ok(evalSet.has(task.peer_worker_id), "peer must be an actual participating worker");
        assert.notEqual(task.peer_worker_id, task.worker_id, "self-loop forbidden");
        directed.add(task.worker_id + "->" + task.peer_worker_id);
        unordered.add([task.worker_id, task.peer_worker_id].sort().join("<->"));
        peerLoad.set(task.peer_worker_id, (peerLoad.get(task.peer_worker_id) ?? 0) + 1);
      }
      assert.equal(directed.size, stage);
      assert.equal(unordered.size, stage);
      assert.equal(peerLoad.size, stage);

      for (const ans of run.answer_keys.answers) {
        assert.equal(ans.expected_answer, computeDeterministicAnswer(ans.fact_a_value, ans.fact_b_value));
      }
    }
  });

  it("rejects invalid stage, run_id, and empty seed", () => {
    assert.throws(() => generateRun({ run_id: "bad-stage", stage: 3, seed: "x" }), /Unsupported stage/);
    assert.throws(() => generateRun({ run_id: "../escape", stage: 1, seed: "x" }), /Invalid run_id/);
    assert.throws(() => generateRun({ run_id: "ok-run", stage: 1, seed: "   " }), /non-empty string/);
  });

  it("writes all four isolated JSON artifacts with restricted mode on answer_keys.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "mr-synth-qa-gen-"));
    try {
      const generated = generateRun({ run_id: "disk-001", stage: 5, seed: "disk-seed" });
      const written = writeRunArtifacts(dir, generated);
      assert.deepEqual(
        Object.keys(written).sort(),
        ["answer_keys.json", "gbrain_seed_records.json", "peer_seed_records.json", "public_tasks.json"]
      );
      const pub = JSON.parse(readFileSync(written["public_tasks.json"], "utf8"));
      assert.equal(pub.tasks.length, 5);
      const mode = statSync(written["answer_keys.json"]).mode & 0o777;
      assert.equal(mode, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
