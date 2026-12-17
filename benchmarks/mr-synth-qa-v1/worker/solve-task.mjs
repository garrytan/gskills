import { createHash } from "node:crypto";

export async function solveTask(task, deps = {}) {
  if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error("task must be an object");
  const { mcpLookup, peerExchange } = deps && typeof deps === "object" ? deps : {};
  if (typeof mcpLookup !== "function" || typeof peerExchange !== "function") {
    throw new Error("mcpLookup and peerExchange functions are required");
  }
  const { run_id, question_id, assignment_id, worker_id, peer_worker_id, gbrain_lookup_key } = task;
  const req = [run_id, question_id, assignment_id, worker_id, peer_worker_id, gbrain_lookup_key];
  if (req.some((v) => typeof v !== "string" || v.trim().length === 0)) {
    throw new Error("task is missing required fields");
  }
  if (peer_worker_id === worker_id) {
    throw new Error("peer_worker_id must differ from worker_id");
  }

  const [mcpRes, peerRes] = await Promise.all([
    mcpLookup({ run_id, assignment_id, question_id, worker_id, gbrain_lookup_key }),
    peerExchange({ run_id, assignment_id, question_id, worker_id, peer_worker_id }),
  ]);

  if (!mcpRes || typeof mcpRes.fact_a_value !== "string" || mcpRes.fact_a_value.length === 0) {
    throw new Error("mcpLookup did not return a non-empty fact_a_value");
  }
  if (!peerRes || typeof peerRes.fact_b_value !== "string" || peerRes.fact_b_value.length === 0) {
    throw new Error("peerExchange did not return a non-empty fact_b_value");
  }

  const factA = mcpRes.fact_a_value;
  const factB = peerRes.fact_b_value;
  const sha256_8 = createHash("sha256").update(factA + ":" + factB, "utf8").digest("hex").slice(0, 8);
  return {
    question_id,
    answer: factA + ":" + factB + ":" + sha256_8,
  };
}
