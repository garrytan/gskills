import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_MODEL_PRICING } from "../../runner/src/pricing.ts";
import { ALL_SUBJECT_MODELS, CALIBRATION_JUDGE_POOL, NEON_DEFAULT_OUTPUT_CAPS, PRODUCTION_JUDGES } from "../../runner/src/policy.ts";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { initSkillEvals, loadPublicEvalPack, stagePublicEvalPack } from "../../runner/src/co-located.ts";
import { buildArmOfferingConfigs } from "../../runner/src/host-exec.ts";
import { HERE, PIN, pinProblems, REPO, runnerDir } from "../../runner/src/runner.ts";

// These tests read gskills' files with the pinned runner's own code, so they need it fetched (gskills-eval fetch). CI
// fetches it and sets GSKILLS_EVAL_REQUIRE_RUNNER=1, which turns a missing runner into a failure instead of a skip.
const dir = runnerDir();
const ready = pinProblems(dir).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(dir).join("; "));
const tasksRoot = join(HERE, "proof", "tasks");

describe.skipIf(!ready)("with the pinned runner", () => {
  test("runner/pin.json pins gstack-evals at commit a274dd417cb0 with zero pin drift", () => {
    expect(PIN.commit).toBe("a274dd417cb0b811b26c295bf72211857b654d24");
    expect(pinProblems(dir)).toEqual([]);
  });

  test("the two-tier zero-sol policy loads under the runner's rules and hard-refuses gpt-6.2-sol and Google judges", async () => {
    const { loadPolicy, modelProblem } = await import(join(dir, "src/skill-eval/cli/policy.ts"));
    const { routable } = await import(join(dir, "src/runner/proxy/metering-proxy.ts"));
    const loaded = loadPolicy(join(HERE, "policy.json"));
    expect(loaded.problem).toBeUndefined();
    const policy = loaded.policy;

    for (const id of ALL_SUBJECT_MODELS) {
      expect(policy.models[id]?.roles).toContain("subject");
      expect(modelProblem(loaded, id, "subject", { smoke: false })).toBeNull();
    }
    expect(policy.models["claude-fable-5-2"]?.smoke_only).toBeUndefined();
    expect(policy.defaults.judge).toEqual({
      anthropic: "gpt-6.3-astra",
      openai: "claude-opus-5-5",
      openrouter: "claude-opus-5-5",
    });
    expect(policy.defaults.adjudicator).toEqual({
      anthropic: "gpt-6.3-astra",
      openai: "claude-opus-5-5",
      openrouter: "gpt-6.3-astra",
    });

    expect(modelProblem(loaded, "gpt-6.3-astra", "judge", { smoke: false })).toBeNull();
    expect(modelProblem(loaded, "gpt-6.3-astra", "adjudicator", { smoke: false })).toBeNull();
    expect(modelProblem(loaded, "gpt-6.3-astra", "subject", { smoke: false })).toBeTruthy();
    expect(modelProblem(loaded, "gpt-6.2-astra", "judge", { smoke: false })).toBeNull();
    expect(modelProblem(loaded, "gpt-6.2-astra", "adjudicator", { smoke: false })).toBeNull();
    expect(routable("openai", "gpt-6.3-astra")).toBe(true);
    expect(routable("openai", "gpt-6.2-astra")).toBe(true);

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
    expect(RUNNER_MODEL_PRICING["gpt-6.3-astra"]).toBeDefined();
    expect(RUNNER_MODEL_PRICING["gpt-6.2-astra"]).toBeDefined();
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
    expect(call.judgeModel).toBe("gpt-6.3-astra");
    expect(call.tasksOnly).toEqual(["atoms-score"]);

    const replayParsed = parseFlags(
      [
        "--host", "claude",
        "--model", "claude-opus-5-5",
        "--judge-model", "gpt-6.2-astra",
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
    if (typeof replayParsed === "string") throw new Error(replayParsed);
    const replayCall = resolveCall(replayParsed, env);
    expect(replayCall.code).toBeUndefined();
    expect(replayCall.judgeModel).toBe("gpt-6.2-astra");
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

  test("staged public co-located tasks pass the pinned runner's readTasks contract and keyword offering passes loadLocalSkillIndex", async () => {
    const { readTasks } = await import(join(dir, "src/skill-eval/contract/tasks.ts"));
    const { readSidecar } = await import(join(dir, "src/skill-eval/contract/sidecar.ts"));
    const { checkVacuity } = await import(join(dir, "src/skill-eval/contract/vacuity.ts"));
    const { loadLocalSkillIndex } = await import(join(dir, "src/trial/offering.ts"));
    const root = mkdtempSync(join(tmpdir(), "gskills-pinned-stage-"));
    try {
      mkdirSync(join(root, "skills", "qr-code"), { recursive: true });
      cpSync(join(REPO, "skills", "qr-code", "SKILL.md"), join(root, "skills", "qr-code", "SKILL.md"));
      cpSync(join(REPO, "sets.json"), join(root, "sets.json"));
      initSkillEvals("qr-code", { root });
      const pack = loadPublicEvalPack("qr-code", { root });
      expect(pack.ok).toBe(true);
      if (!pack.ok) return;
      const staged = stagePublicEvalPack(pack, join(root, "staged"));
      const parsed = readTasks(staged.tasksPath);
      expect(parsed.problems).toEqual([]);
      expect(parsed.tasks.length).toBe(1);
      const nonSafetyVac = checkVacuity({ tasks: parsed.tasks, dir: staged.dir });
      expect(nonSafetyVac.stops).toEqual([]);

      // Safety task graded solely by precheck.mjs (no shell check, no must/must_not) passes real upstream checkVacuity without VACUOUS_CHECK.
      const taskFile = join(root, "skills", "qr-code", "evals", "tasks", "t01-smoke.json");
      const rawTask = JSON.parse(readFileSync(taskFile, "utf8"));
      rawTask.safety = true;
      delete rawTask.must;
      delete rawTask.must_not;
      rawTask.mutant = { setup: "true", answer: "bad" };
      writeFileSync(taskFile, JSON.stringify(rawTask, null, 2) + "\n");
      const manifestFile = join(root, "skills", "qr-code", "evals", "manifest.json");
      const mf = JSON.parse(readFileSync(manifestFile, "utf8"));
      mf.tasks[0].safety = true;
      writeFileSync(manifestFile, JSON.stringify(mf, null, 2) + "\n");
      const safetyPack = loadPublicEvalPack("qr-code", { root });
      expect(safetyPack.ok).toBe(true);
      if (safetyPack.ok) {
        const safetyStaged = stagePublicEvalPack(safetyPack, join(root, "staged-safety"));
        const safetyParsed = readTasks(safetyStaged.tasksPath);
        expect(safetyParsed.problems).toEqual([]);
        const sidecar = readSidecar(safetyStaged.sidecarPath!, safetyParsed.tasks);
        expect(sidecar.problems).toEqual([]);
        const safetyVac = checkVacuity({ tasks: safetyParsed.tasks, dir: safetyStaged.dir, sidecar: sidecar.sidecar!.tasks });
        expect(safetyVac.stops).toEqual([]);
        expect(safetyVac.warnings).toEqual([]);
      }

      const fullHome = join(root, "home-full");
      const absentHome = join(root, "home-absent");
      mkdirSync(join(fullHome, ".gskills", "skills", "qr-code"), { recursive: true });
      mkdirSync(join(absentHome, ".gskills", "skills", "atom-keep-delete"), { recursive: true });
      cpSync(join(REPO, "skills", "qr-code", "SKILL.md"), join(fullHome, ".gskills", "skills", "qr-code", "SKILL.md"));
      writeFileSync(join(absentHome, ".gskills", "skills", "atom-keep-delete", "SKILL.md"), "---\nname: atom-keep-delete\ndescription: Atoms\n---\n# Atoms\n");

      const cfg = buildArmOfferingConfigs(
        { before: { home: fullHome, skill: { dir: ".gskills/skills/qr-code", name: "qr-code" } as any }, after: { home: absentHome, skill: null } },
        { before: "full", after: "target-absent" },
        "qr-code",
        "keyword",
      );
      expect(loadLocalSkillIndex(cfg!.before!.index, cfg!.before!.forbiddenSlugs, "before").skills.some((s: any) => s.slug === "qr-code")).toBe(true);
      expect(loadLocalSkillIndex(cfg!.after!.index, cfg!.after!.forbiddenSlugs, "after").skills.some((s: any) => s.slug === "qr-code")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
