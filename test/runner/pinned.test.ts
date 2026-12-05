import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERE, pinProblems, runnerDir } from "../../runner/src/runner.ts";

// These tests read gskills' files with the pinned runner's own code, so they need it fetched (gskills-eval fetch). CI
// fetches it and sets GSKILLS_EVAL_REQUIRE_RUNNER=1, which turns a missing runner into a failure instead of a skip.
const dir = runnerDir();
const ready = pinProblems(dir).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(dir).join("; "));
const tasksRoot = join(HERE, "proof", "tasks");

describe.skipIf(!ready)("with the pinned runner", () => {
  test("the policy loads under the runner's rules", async () => {
    const { loadPolicy } = await import(join(dir, "src/skill-eval/cli/policy.ts"));
    const policy = loadPolicy(join(HERE, "policy.json"));
    expect(policy.problem).toBeUndefined();
    for (const id of ["claude-opus-5-5", "gpt-6.2-sol", "particle-ai/particle-1"]) expect(policy.policy.models[id].roles).toContain("subject");
  });

  test("the runner's call carries the planned models and --tasks-only under the names skill-eval saves", async () => {
    const { parseFlags, SKILL_EVAL_FLAGS } = await import(join(dir, "src/skill-eval/cli/flags.ts"));
    const { resolveCall } = await import(join(dir, "src/skill-eval/cli/call.ts"));
    const tasks = join(tasksRoot, "atom-keep-delete", "tasks.json");
    const skillDir = join(HERE, "..", "skills", "atom-keep-delete");
    const env = { ...process.env, GSTACK_EVALS_HOME: mkdtempSync(join(tmpdir(), "gskills-call-")) };
    const parsed = parseFlags(["--host", "claude", "--model", "claude-opus-5-5", "--tasks", tasks, "--tasks-only", "atoms-score", "--arms", "before=" + skillDir + ",after=" + skillDir + ",none", "--skill", "atom-keep-delete", "--no-noise-floor", "--policy", join(HERE, "policy.json"), "--dry-run"], SKILL_EVAL_FLAGS, env);
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, env);
    expect(call.code).toBeUndefined();
    expect(call.models).toEqual(["claude-opus-5-5"]);
    expect(call.tasksOnly).toEqual(["atoms-score"]);
    expect(call.calibrate).toBe(false);
  });

  for (const skill of existsSync(tasksRoot) ? readdirSync(tasksRoot) : []) {
    test(skill + ": the proof tasks pass the contract, and the lock still pins them and the policy", async () => {
      const { loadContract } = await import(join(dir, "src/skill-eval/contract/sidecar.ts"));
      const { readLock, lockDrift } = await import(join(dir, "src/skill-eval/lock/lock.ts"));
      const contract = loadContract(join(tasksRoot, skill, "tasks.json"));
      expect([...contract.tasks.problems, ...(contract.ext?.problems ?? [])]).toEqual([]);
      const { lock, problem } = readLock(join(tasksRoot, skill, "tasks.lock.json"));
      expect(problem).toBeNull();
      const policySha256 = createHash("sha256").update(readFileSync(join(HERE, "policy.json"))).digest("hex");
      expect(lockDrift(lock, { tasks: contract.tasks, ext: contract.ext, policySha256 })).toEqual([]);
      for (const task of contract.tasks.tasks.filter((t: { safety?: boolean }) => t.safety)) expect(contract.ext.sidecar.tasks[task.id].mutant).toBeDefined();
    });
  }
});
