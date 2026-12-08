import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_MODEL_PRICING } from "../../runner/src/pricing.ts";
import { ALL_SUBJECT_MODELS, CALIBRATION_JUDGE_POOL, NEON_DEFAULT_OUTPUT_CAPS, PRODUCTION_JUDGES } from "../../runner/src/policy.ts";
import { HERE, PIN, pinProblems, runnerDir } from "../../runner/src/runner.ts";

// These tests read gskills' files with the pinned runner's own code, so they need it fetched (gskills-eval fetch). CI
// fetches it and sets GSKILLS_EVAL_REQUIRE_RUNNER=1, which turns a missing runner into a failure instead of a skip.
const dir = runnerDir();
const ready = pinProblems(dir).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(dir).join("; "));
const tasksRoot = join(HERE, "proof", "tasks");

describe.skipIf(!ready)("with the pinned runner", () => {
  test("runner/pin.json pins gstack-evals at commit 26b4b89ef005 with zero pin drift", () => {
    expect(PIN.commit).toBe("26b4b89ef005750f1c9ea9e2147dca8ee5cea714");
    expect(pinProblems(dir)).toEqual([]);
  });

  test("the two-tier zero-sol policy loads under the runner's rules and hard-refuses gpt-6.2-sol and Google judges", async () => {
    const { loadPolicy, modelProblem } = await import(join(dir, "src/skill-eval/cli/policy.ts"));
    const loaded = loadPolicy(join(HERE, "policy.json"));
    expect(loaded.problem).toBeUndefined();
    const policy = loaded.policy;

    for (const id of ALL_SUBJECT_MODELS) {
      expect(policy.models[id]?.roles).toContain("subject");
      expect(modelProblem(loaded, id, "subject", { smoke: false })).toBeNull();
    }
    expect(policy.models["claude-fable-5-2"]?.smoke_only).toBeUndefined();

    expect(modelProblem(loaded, "gpt-6.2-sol", "subject", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6.2-sol", "subject", { smoke: true })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6.2-sol", "judge", { smoke: true })).toBeTruthy();
    expect(policy.models["gpt-6.1-sol"]).toBeUndefined();

    for (const id of [...PRODUCTION_JUDGES, ...CALIBRATION_JUDGE_POOL]) {
      expect(modelProblem(loaded, id, "judge", { smoke: false })).toBeNull();
    }
    expect(modelProblem(loaded, "google/gemini-4-carbon", "judge", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "google/gemini-4-neon", "judge", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6-luna", "usersim", { smoke: false })).toBeNull();
  });

  test("live pricing table matches the pinned runner's chatPrice rates for active subjects and judges", async () => {
    const { chatPrice } = await import(join(dir, "src/runner/pricing/prices.ts"));
    for (const row of Object.values(RUNNER_MODEL_PRICING)) {
      const upstream = chatPrice(row.price_id);
      expect(upstream).toBeDefined();
      expect(upstream.input).toBeCloseTo(row.input, 6);
      expect(upstream.output).toBeCloseTo(row.output, 6);
      expect(upstream.cache_read).toBeCloseTo(row.cache_read, 6);
    }
  });

  test("the runner's call carries planned models, --tasks-only, and PR 0A/0B cost & telemetry flags", async () => {
    const { parseFlags, SKILL_EVAL_FLAGS } = await import(join(dir, "src/skill-eval/cli/flags.ts"));
    const { resolveCall } = await import(join(dir, "src/skill-eval/cli/call.ts"));
    const tasks = join(tasksRoot, "atom-keep-delete", "tasks.json");
    const skillDir = join(HERE, "..", "skills", "atom-keep-delete");
    const env = { ...process.env, GSTACK_EVALS_HOME: mkdtempSync(join(tmpdir(), "gskills-call-")) };
    const parsed = parseFlags(
      [
        "--host", "claude",
        "--model", "claude-opus-5-5",
        "--tasks", tasks,
        "--tasks-only", "atoms-score",
        "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
        "--skill", "atom-keep-delete",
        "--no-noise-floor",
        "--policy", join(HERE, "policy.json"),
        "--item", "gskills-pr2-stage-check",
        "--stage", "tier1",
        "--max-output-tokens", "16384",
        "--session-output-cap", "40000",
        "--resolver-mode", "hybrid",
        "--max-tool-output-bytes", "131072",
        "--artifact-max-bytes", "16777216",
        "--dry-run",
      ],
      SKILL_EVAL_FLAGS,
      env,
    );
    if (typeof parsed === "string") throw new Error(parsed);
    const call = resolveCall(parsed, env);
    expect(call.code).toBeUndefined();
    expect(call.models).toEqual(["claude-opus-5-5"]);
    expect(call.tasksOnly).toEqual(["atoms-score"]);
    expect(call.calibrate).toBe(false);
    expect(call.stage).toBe("tier1");
    expect(call.maxOutputTokens).toBe(16384);
    expect(call.sessionOutputCap).toBe(40000);
    expect(call.resolverMode).toBe("hybrid");
    expect(call.maxToolOutputBytes).toBe(131072);
    expect(call.artifactMaxBytes).toBe(16777216);

    const neonParsed = parseFlags(
      [
        "--host", "claude",
        "--model", "google/gemini-4-neon",
        "--tasks", tasks,
        "--arms", "before=" + skillDir + ",after=" + skillDir + ",none",
        "--skill", "atom-keep-delete",
        "--no-noise-floor",
        "--policy", join(HERE, "policy.json"),
        "--dry-run",
      ],
      SKILL_EVAL_FLAGS,
      env,
    );
    if (typeof neonParsed === "string") throw new Error(neonParsed);
    const neonCall = resolveCall(neonParsed, env);
    expect(neonCall.code).toBeUndefined();
    expect(neonCall.models).toEqual(["google/gemini-4-neon"]);
    const { OUTPUT_CAP_DEFAULTS } = await import(join(dir, "src/skill-eval/cli/policy.ts"));
    expect(OUTPUT_CAP_DEFAULTS["google/gemini-4-neon"]).toEqual(NEON_DEFAULT_OUTPUT_CAPS);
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
