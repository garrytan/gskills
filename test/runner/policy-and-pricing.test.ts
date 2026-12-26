import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, normalizeRunnerModelFlags, splitArgs } from "../../runner/src/cli.ts";
import {
  ALL_SUBJECT_MODELS,
  CALIBRATION_JUDGE_POOL,
  MIXED_FAMILY_FALLBACK_JUDGES,
  NEON_DEFAULT_OUTPUT_CAPS,
  PRODUCTION_JUDGES,
  TIER1_MODELS,
  TIER2_MODELS,
  calibrationJudgesFor,
  canonicalModelId,
  checkRequiredEvalKeys,
  defaultProductionJudgeFor,
  isRetiredModel,
  modelFamily,
  readGskillsPolicy,
  requiredProviderKeys,
  resolveDefaultProductionJudge,
  resolveSubjectModels,
  validateJudgeAssignment,
} from "../../runner/src/policy.ts";
import {
  RUNNER_MODEL_PRICING,
  estimateSessionCostUsd,
  priceForModel,
} from "../../runner/src/pricing.ts";
import { HERE } from "../../runner/src/runner.ts";

const git = () => "0".repeat(40);

describe("two-tier zero-sol policy and cross-family judges", () => {
  test("runner/policy.json seats the exact 2-tier 6-model + particle-1 roster with zero gpt-6.2-sol", () => {
    const { policy } = readGskillsPolicy(join(HERE, "policy.json"));
    expect(TIER1_MODELS).toEqual([
      "claude-opus-5-6",
      "google/gemini-4-carbon",
      "google/gemini-4-neon",
      "particle-ai/particle-1",
    ]);
    expect(TIER2_MODELS).toEqual(["claude-fable-5-2", "gpt-6.3-astra"]);
    expect(ALL_SUBJECT_MODELS).toEqual([...TIER1_MODELS, ...TIER2_MODELS]);

    for (const id of ALL_SUBJECT_MODELS) {
      expect(policy.models[id]?.roles).toContain("subject");
      expect(policy.models[id]?.refused_because).toBeUndefined();
    }
    expect(policy.models["claude-fable-5-2"]?.smoke_only).toBeUndefined();
    expect(policy.models["claude-opus-5-6"]).toEqual({ provider: "anthropic", roles: ["subject", "judge", "adjudicator"] });
    expect(policy.models["gpt-6.3-astra"]).toEqual({ provider: "openai", roles: ["subject", "judge", "adjudicator"] });
    expect(policy.models["gpt-6.2-astra"]).toEqual({ provider: "openai", roles: ["subject", "judge", "adjudicator"] });
    expect(policy.defaults.judge).toEqual({
      anthropic: "gpt-6.3-astra",
      openai: "claude-opus-5-6",
      openrouter: "claude-opus-5-6",
    });
    expect(policy.defaults.adjudicator).toEqual({
      anthropic: "gpt-6.3-astra",
      openai: "claude-opus-5-6",
      openrouter: "gpt-6.3-astra",
    });
    expect(policy.models["gpt-6.2-sol"]?.refused_because).toBeTruthy();
    expect(policy.models["gpt-6.1-sol"]).toBeUndefined();
    expect(NEON_DEFAULT_OUTPUT_CAPS).toEqual({ max_output_tokens: 28672, session_output_cap: 80000 });
  });

  test("retired models are rejected everywhere (resolveSubjectModels, normalizeRunnerModelFlags, splitArgs)", () => {
    for (const retired of ["gpt-6.2-sol", "openai/gpt-6.2-sol", "gpt-6.1-sol"]) {
      expect(isRetiredModel(retired)).toBe(true);
      const r = resolveSubjectModels({ models: retired });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("E_MODEL_POLICY");

      const n = normalizeRunnerModelFlags(["--model", retired]);
      expect(n.ok).toBe(false);
      if (!n.ok) expect(n.code).toBe("E_MODEL_POLICY");

      const s = splitArgs(["--skill", "qr-code", "--host", "claude", "--models", retired], git);
      expect(typeof s).toBe("string");
      expect(s as string).toContain("E_MODEL_POLICY");
    }
  });

  test("tier resolution expands --tier 1, --tier 2, and --tier all, and rejects --lane", () => {
    expect(resolveSubjectModels({ tier: "1" })).toEqual({ ok: true, models: [...TIER1_MODELS] });
    expect(resolveSubjectModels({ tier: "2" })).toEqual({ ok: true, models: [...TIER2_MODELS] });
    expect(resolveSubjectModels({ tier: "all" })).toEqual({ ok: true, models: [...ALL_SUBJECT_MODELS] });

    const s1 = splitArgs(["--skill", "qr-code", "--host", "claude", "--tier", "1"], git);
    expect(typeof s1).toBe("object");
    if (typeof s1 !== "string") {
      expect(s1.rest).toContain("--model");
      expect(s1.rest).toContain(TIER1_MODELS.join(","));
    }

    const lane = splitArgs(["--skill", "qr-code", "--host", "claude", "--lane", "custody"], git);
    expect(typeof lane).toBe("string");
    expect(lane as string).toContain("--custody");
  });

  test("production judges are strictly non-Google and cross-family; calibration prefers Grok + Muse Spark ahead of DeepSeek", () => {
    expect(PRODUCTION_JUDGES).toEqual(["claude-opus-5-6", "gpt-6.3-astra"]);
    expect(CALIBRATION_JUDGE_POOL).toEqual(["claude-opus-5-6", "gpt-6.3-astra", "x-ai/grok-4.7", "meta/muse-spark-1.3", "deepseek/deepseek-v4-pro"]);
    expect(canonicalModelId("xai/grok-4.7")).toBe("x-ai/grok-4.7");
    for (const id of ["opus", "opus-5-6", "anthropic/claude-opus-5-6", "anthropic:claude-opus-5-6"]) expect(canonicalModelId(id)).toBe("claude-opus-5-6");
    expect(canonicalModelId("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(canonicalModelId("astra")).toBe("gpt-6.3-astra");
    expect(canonicalModelId("openai/gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(canonicalModelId("openai:gpt-6.3-astra")).toBe("gpt-6.3-astra");
    expect(canonicalModelId("openai/gpt-6.2-astra")).toBe("gpt-6.2-astra");
    expect(canonicalModelId("openai:gpt-6.2-astra")).toBe("gpt-6.2-astra");
    expect(modelFamily("gpt-6.3-astra")).toBe("openai");

    expect(resolveSubjectModels({ models: "opus,gpt-6.3-astra" })).toEqual({ ok: true, models: ["claude-opus-5-6", "gpt-6.3-astra"] });

    for (const gJudge of ["google/gemini-4-carbon", "google/gemini-4-neon"]) {
      const check = validateJudgeAssignment(["claude-opus-5-5"], gJudge);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.code).toBe("E_JUDGE_POLICY");
    }

    const selfAnthropic = validateJudgeAssignment(["claude-opus-5-5"], "claude-opus-5-5");
    expect(selfAnthropic.ok).toBe(false);
    if (!selfAnthropic.ok) expect(selfAnthropic.code).toBe("E_JUDGE_POLICY");

    const selfOpenAI = validateJudgeAssignment(["gpt-6.2-astra"], "gpt-6.2-astra");
    expect(selfOpenAI.ok).toBe(false);
    if (!selfOpenAI.ok) expect(selfOpenAI.code).toBe("E_JUDGE_POLICY");

    // Cross-version OpenAI subject/judge pairing is still same-family and must be refused.
    const crossVersionOpenAI = validateJudgeAssignment(["gpt-6.2-astra"], "gpt-6.3-astra");
    expect(crossVersionOpenAI.ok).toBe(false);
    if (!crossVersionOpenAI.ok) expect(crossVersionOpenAI.code).toBe("E_JUDGE_POLICY");

    expect(validateJudgeAssignment(["google/gemini-4-carbon", "google/gemini-4-neon", "particle-ai/particle-1"], "claude-opus-5-5")).toEqual({
      ok: true,
      judge: "claude-opus-5-5",
    });
    expect(validateJudgeAssignment(["claude-opus-5-5", "claude-fable-5-2"], "gpt-6.3-astra")).toEqual({
      ok: true,
      judge: "gpt-6.3-astra",
    });
    expect(validateJudgeAssignment(["claude-opus-5-5", "claude-fable-5-2"], "openai/gpt-6.3-astra")).toEqual({
      ok: true,
      judge: "gpt-6.3-astra",
    });
    // Explicit historical gpt-6.2-astra judge selections remain valid for replay.
    expect(validateJudgeAssignment(["claude-opus-5-5", "claude-fable-5-2"], "gpt-6.2-astra")).toEqual({
      ok: true,
      judge: "gpt-6.2-astra",
    });
    expect(defaultProductionJudgeFor(["google/gemini-4-carbon"])).toBe("claude-opus-5-6");
    expect(defaultProductionJudgeFor(["claude-opus-5-6"])).toBe("gpt-6.3-astra");
    expect(defaultProductionJudgeFor(["gpt-6.3-astra"])).toBe("claude-opus-5-6");
    expect(defaultProductionJudgeFor(["claude-opus-5-5"])).toBe("gpt-6.3-astra");
    expect(defaultProductionJudgeFor(["gpt-6.2-astra"])).toBe("claude-opus-5-6");

    const forCarbon = calibrationJudgesFor("google/gemini-4-carbon");
    expect(forCarbon).toEqual(["claude-opus-5-6", "gpt-6.3-astra", "x-ai/grok-4.7", "meta/muse-spark-1.3"]);
    expect(forCarbon.every((m) => modelFamily(m) !== "google")).toBe(true);

    const forOpus = calibrationJudgesFor("claude-opus-5-5");
    expect(forOpus).toEqual(["gpt-6.3-astra", "x-ai/grok-4.7", "meta/muse-spark-1.3", "deepseek/deepseek-v4-pro"]);
    expect(forOpus.every((m) => modelFamily(m) !== "anthropic")).toBe(true);
    expect(forOpus.indexOf("x-ai/grok-4.7")).toBeLessThan(forOpus.indexOf("deepseek/deepseek-v4-pro"));
    expect(forOpus.indexOf("meta/muse-spark-1.3")).toBeLessThan(forOpus.indexOf("deepseek/deepseek-v4-pro"));
  });

  test("live pricing table reflects verified OpenRouter & direct rates and estimates token cost accurately", () => {
    expect(priceForModel("particle-ai/particle-1")).toMatchObject({ input: 0.07, output: 0.5, cache_read: 0.03, verified_on: "2026-12-08" });
    expect(priceForModel("google/gemini-4-carbon")).toMatchObject({ input: 4.0, output: 20.0, cache_read: 0.2 });
    expect(priceForModel("google/gemini-4-neon")).toMatchObject({ input: 3.0, output: 15.0, cache_read: 0.15 });
    expect(priceForModel("anthropic/claude-opus-5-6")).toMatchObject({ price_id: "anthropic:claude-opus-5-6", input: 4.0, output: 20.0, cache_read: 0.2 });
    expect(priceForModel("gpt-6.3-astra")).toMatchObject({ price_id: "openai:gpt-6.3-astra", input: 8.0, output: 40.0, cache_read: 0.4, verified_on: "2026-12-11" });
    expect(priceForModel("openai/gpt-6.3-astra")).toEqual(RUNNER_MODEL_PRICING["gpt-6.3-astra"]);
    expect(priceForModel("openai:gpt-6.3-astra")).toEqual(RUNNER_MODEL_PRICING["gpt-6.3-astra"]);
    expect(priceForModel("gpt-6.2-astra")).toMatchObject({ price_id: "openai:gpt-6.2-astra", input: 8.0, output: 40.0, cache_read: 0.4, verified_on: "2026-12-08" });
    expect(priceForModel("openai/gpt-6.2-astra")).toEqual(RUNNER_MODEL_PRICING["gpt-6.2-astra"]);
    expect(priceForModel("xai/grok-4.7")).toEqual(RUNNER_MODEL_PRICING["x-ai/grok-4.7"]);

    expect(estimateSessionCostUsd("particle-ai/particle-1", { freshInput: 1_000_000, cachedInput: 1_000_000, output: 1_000_000 })).toBeCloseTo(0.6, 6);
    expect(estimateSessionCostUsd("gpt-6.3-astra", { freshInput: 1000, cachedInput: 400, output: 120 })).toBeCloseTo(0.01296, 6);
    expect(estimateSessionCostUsd("openai/gpt-6.3-astra", { freshInput: 1000, cachedInput: 400, output: 120 })).toBeCloseTo(0.01296, 6);
    expect(estimateSessionCostUsd("unknown-model", { freshInput: 1000, output: 1000 })).toBeNull();
  });

  test("check-keys fails closed with E_EVAL_KEYS_MISSING when required env vars are absent and passes when present", async () => {
    const reqTier1 = requiredProviderKeys(TIER1_MODELS, { judgeModel: "gpt-6.3-astra" });
    expect(reqTier1).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);

    const missing = checkRequiredEvalKeys(TIER1_MODELS, {}, { judgeModel: "gpt-6.3-astra" });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe("E_EVAL_KEYS_MISSING");
      expect(missing.missing).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
    }

    const emptyExit = await main(["check-keys", "--tier", "1"], {});
    expect(emptyExit).toBe(2);

    const syntheticEnv = Object.fromEntries(reqTier1.map((name) => [name, "present"]));
    const okExit = await main(["check-keys", "--tier", "1"], syntheticEnv);
    expect(okExit).toBe(0);

    // Explicit historical gpt-6.2-astra judge replay still passes check-keys.
    const replayExit = await main(
      ["check-keys", "--model", "claude-opus-5-5", "--judge-model", "gpt-6.2-astra"],
      { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
    );
    expect(replayExit).toBe(0);
  });

  test("mixed-family auto-judge policy explicitly documents x-ai/grok-4.7 fallback, honors policy refusals, and never seats Google or gpt-6.2-sol", () => {
    expect(MIXED_FAMILY_FALLBACK_JUDGES).toEqual([
      "x-ai/grok-4.7",
      "meta/muse-spark-1.3",
      "deepseek/deepseek-v4-pro",
    ]);

    const tier1Sel = resolveDefaultProductionJudge(TIER1_MODELS);
    expect(tier1Sel).toMatchObject({ judge: "gpt-6.3-astra", tier: "production" });

    const googleSel = resolveDefaultProductionJudge(["google/gemini-4-carbon", "google/gemini-4-neon"]);
    expect(googleSel).toMatchObject({ judge: "claude-opus-5-6", tier: "production" });

    const tier2Sel = resolveDefaultProductionJudge(TIER2_MODELS);
    expect(tier2Sel).toMatchObject({ judge: "x-ai/grok-4.7", tier: "mixed_family_fallback" });
    expect(tier2Sel?.reason).toContain("mixed Anthropic+OpenAI");

    const allSel = resolveDefaultProductionJudge(ALL_SUBJECT_MODELS);
    expect(allSel).toMatchObject({ judge: "x-ai/grok-4.7", tier: "mixed_family_fallback" });
    expect(modelFamily(allSel!.judge)).not.toBe("google");
    expect(isRetiredModel(allSel!.judge)).toBe(false);

    // Respects policy.models refused_because on fallback judges.
    const { policy } = readGskillsPolicy(join(HERE, "policy.json"));
    const customPolicy = structuredClone(policy);
    customPolicy.models["x-ai/grok-4.7"]!.refused_because = "temporarily unavailable";
    const nextFallback = resolveDefaultProductionJudge(TIER2_MODELS, { policy: customPolicy });
    expect(nextFallback).toMatchObject({ judge: "meta/muse-spark-1.3", tier: "mixed_family_fallback" });

    // normalizeRunnerModelFlags injects documented x-ai/grok-4.7 on mixed Anthropic+OpenAI calls.
    const normMixed = normalizeRunnerModelFlags(["--model", "claude-fable-5-2,gpt-6.2-astra"]);
    expect(normMixed.ok).toBe(true);
    if (normMixed.ok) {
      expect(normMixed.rest).toContain("--judge-model");
      expect(normMixed.rest[normMixed.rest.indexOf("--judge-model") + 1]).toBe("x-ai/grok-4.7");
    }

    // Explicit gpt-6.3-astra normalizes to canonical id; historical gpt-6.2-astra replay stays intact; cross-version OpenAI fails closed.
    const normAstra63 = normalizeRunnerModelFlags(["--model", "claude-opus-5-5", "--judge-model", "openai/gpt-6.3-astra"]);
    expect(normAstra63.ok).toBe(true);
    if (normAstra63.ok) expect(normAstra63.rest[normAstra63.rest.indexOf("--judge-model") + 1]).toBe("gpt-6.3-astra");

    const normReplay62 = normalizeRunnerModelFlags(["--model", "claude-opus-5-5", "--judge-model", "gpt-6.2-astra"]);
    expect(normReplay62.ok).toBe(true);
    if (normReplay62.ok) expect(normReplay62.rest[normReplay62.rest.indexOf("--judge-model") + 1]).toBe("gpt-6.2-astra");

    const normCrossOpenAI = normalizeRunnerModelFlags(["--model", "gpt-6.2-astra", "--judge-model", "gpt-6.3-astra"]);
    expect(normCrossOpenAI.ok).toBe(false);
    if (!normCrossOpenAI.ok) expect(normCrossOpenAI.code).toBe("E_JUDGE_POLICY");

    // Fails closed with E_JUDGE_POLICY if subjects occupy every non-Google judge family.
    const noFallbackPolicy = structuredClone(policy);
    noFallbackPolicy.models["x-ai/grok-4.7"]!.refused_because = "disabled";
    noFallbackPolicy.models["meta/muse-spark-1.3"]!.refused_because = "disabled";
    noFallbackPolicy.models["deepseek/deepseek-v4-pro"]!.refused_because = "disabled";
    const exhausted = normalizeRunnerModelFlags(
      ["--model", "claude-fable-5-2,gpt-6.2-astra"],
      { policy: noFallbackPolicy },
    );
    expect(exhausted.ok).toBe(false);
    if (!exhausted.ok) expect(exhausted.code).toBe("E_JUDGE_POLICY");
  });

  test("normalizeRunnerModelFlags and check-keys honor --policy overrides", async () => {
    const { policy } = readGskillsPolicy(join(HERE, "policy.json"));
    const customPolicy = structuredClone(policy);
    customPolicy.models["x-ai/grok-4.7"]!.refused_because = "disabled in custom policy";
    const tmpDir = mkdtempSync(join(tmpdir(), "gskills-custom-policy-"));
    try {
      const customPolPath = join(tmpDir, "policy.json");
      writeFileSync(customPolPath, JSON.stringify(customPolicy, null, 2) + "\n");

      const normCustom = normalizeRunnerModelFlags([
        "--policy",
        customPolPath,
        "--model",
        "claude-fable-5-2,gpt-6.2-astra",
      ]);
      expect(normCustom.ok).toBe(true);
      if (normCustom.ok) {
        expect(normCustom.rest[normCustom.rest.indexOf("--judge-model") + 1]).toBe("meta/muse-spark-1.3");
      }

      const normCustomEq = normalizeRunnerModelFlags([
        "--policy=" + customPolPath,
        "--model=claude-fable-5-2,gpt-6.2-astra",
        "--judge-model=x-ai/grok-4.7",
      ]);
      expect(normCustomEq.ok).toBe(false);
      if (!normCustomEq.ok) expect(normCustomEq.code).toBe("E_MODEL_POLICY");

      const missingPol = normalizeRunnerModelFlags([
        "--policy",
        join(tmpDir, "missing.json"),
        "--model",
        "claude-fable-5-2,gpt-6.2-astra",
      ]);
      expect(missingPol.ok).toBe(false);
      if (!missingPol.ok) expect(missingPol.code).toBe("E_MODEL_POLICY");

      let captured = "";
      const origLog = console.log;
      console.log = (s: unknown) => { captured += String(s); };
      try {
        const code = await main(
          ["check-keys", "--tier", "2", "--policy", customPolPath, "--json"],
          { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", OPENROUTER_API_KEY: "r" },
        );
        expect(code).toBe(0);
        const parsed = JSON.parse(captured);
        expect(parsed.judge).toBe("meta/muse-spark-1.3");
      } finally {
        console.log = origLog;
      }

      // p2/outside-voice#6: --tier 2 and splitArgs reject a custom policy that refuses claude-fable-5-2.
      const noFablePol = structuredClone(policy);
      noFablePol.models["claude-fable-5-2"]!.refused_because = "disabled for test";
      const noFablePolPath = join(tmpDir, "no-fable.json");
      writeFileSync(noFablePolPath, JSON.stringify(noFablePol, null, 2) + "\n");

      const tierRefused = resolveSubjectModels({ tier: "2" }, noFablePol);
      expect(tierRefused.ok).toBe(false);
      if (!tierRefused.ok) expect(tierRefused.code).toBe("E_MODEL_POLICY");

      const checkKeysTierRefused = await main(["check-keys", "--tier", "2", "--policy", noFablePolPath], {});
      expect(checkKeysTierRefused).toBe(2);

      const splitTierRefused = splitArgs(
        ["--skill", "qr-code", "--host", "claude", "--policy", noFablePolPath, "--tier", "2"],
        git,
      );
      expect(typeof splitTierRefused).toBe("string");
      expect(String(splitTierRefused)).toContain("E_MODEL_POLICY");

      const splitModelsRefused = splitArgs(
        ["--skill", "qr-code", "--host", "claude", "--policy", noFablePolPath, "--models", "claude-fable-5-2"],
        git,
      );
      expect(typeof splitModelsRefused).toBe("string");
      expect(String(splitModelsRefused)).toContain("E_MODEL_POLICY");

      // p2/outside-voice#7: single-subject call whose policy disables all eligible judges fails closed unless --no-judge is passed.
      const noJudgePol = structuredClone(policy);
      for (const id of Object.keys(noJudgePol.models)) {
        if (id !== "claude-opus-5-5") noJudgePol.models[id]!.refused_because = "disabled";
      }
      const noJudgePolPath = join(tmpDir, "no-judge.json");
      writeFileSync(noJudgePolPath, JSON.stringify(noJudgePol, null, 2) + "\n");

      const singleExhausted = await main(
        ["check-keys", "--model", "claude-opus-5-5", "--policy", noJudgePolPath],
        { ANTHROPIC_API_KEY: "a" },
      );
      expect(singleExhausted).toBe(2);

      const singleJudgeFree = await main(
        ["check-keys", "--model", "claude-opus-5-5", "--policy", noJudgePolPath, "--no-judge"],
        { ANTHROPIC_API_KEY: "a" },
      );
      expect(singleJudgeFree).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("legacy --policy lacking gpt-6.3-astra and claude-opus-5-6 preserves single OpenAI judge seat and role-aware astra shorthand across CLI paths", async () => {
    const { policy } = readGskillsPolicy(join(HERE, "policy.json"));
    const legacyPolicy = structuredClone(policy);
    delete legacyPolicy.models["gpt-6.3-astra"];
    delete legacyPolicy.models["claude-opus-5-6"];
    legacyPolicy.defaults.judge.openai = legacyPolicy.defaults.judge.openrouter = "claude-opus-5-5";
    legacyPolicy.defaults.adjudicator.openai = "claude-opus-5-5";
    legacyPolicy.defaults.judge.anthropic = "gpt-6.2-astra";
    legacyPolicy.defaults.adjudicator.anthropic = "gpt-6.2-astra";
    legacyPolicy.defaults.adjudicator.openrouter = "gpt-6.2-astra";

    // Also test a legacy policy with OpenRouter fallback judges disabled so OpenAI seat preservation never relies on Grok.
    const legacyNoOpenRouter = structuredClone(legacyPolicy);
    for (const id of ["x-ai/grok-4.7", "meta/muse-spark-1.3", "deepseek/deepseek-v4-pro"]) {
      if (legacyNoOpenRouter.models[id]) legacyNoOpenRouter.models[id]!.refused_because = "not in legacy policy";
    }

    // Current policy selects gpt-6.3-astra for Anthropic subjects and calibration; legacy preserves gpt-6.2-astra (never shifting to Grok).
    expect(resolveDefaultProductionJudge(["claude-opus-5-5"], { policy })).toMatchObject({ judge: "gpt-6.3-astra", tier: "production" });
    expect(resolveDefaultProductionJudge(["claude-opus-5-5", "claude-fable-5-2"], { policy })).toMatchObject({ judge: "gpt-6.3-astra", tier: "production" });
    expect(resolveDefaultProductionJudge(["claude-opus-5-5"], { policy: legacyPolicy })).toMatchObject({ judge: "gpt-6.2-astra", tier: "production" });
    expect(resolveDefaultProductionJudge(["claude-opus-5-5", "claude-fable-5-2"], { policy: legacyPolicy })).toMatchObject({ judge: "gpt-6.2-astra", tier: "production" });
    expect(resolveDefaultProductionJudge(["claude-opus-5-5", "claude-fable-5-2"], { policy: legacyNoOpenRouter })).toMatchObject({ judge: "gpt-6.2-astra", tier: "production" });

    // A legacy policy keeps claude-opus-5-5 as judge, on panels and behind the opus shorthand.
    for (const [pol, opus] of [[policy, "claude-opus-5-6"], [legacyPolicy, "claude-opus-5-5"]] as const) {
      expect(resolveDefaultProductionJudge(["google/gemini-4-carbon"], { policy: pol })).toMatchObject({ judge: opus, tier: "production" });
      expect(calibrationJudgesFor("google/gemini-4-carbon", { policy: pol })[0]).toBe(opus);
      expect(calibrationJudgesFor("google/gemini-4-carbon", { policy: pol }).filter((j) => modelFamily(j) === "anthropic")).toEqual([opus]);
      expect(resolveSubjectModels({ models: "opus" }, pol)).toEqual({ ok: true, models: [opus] });
      expect(canonicalModelId("opus", "judge", pol)).toBe(opus);
    }

    // Calibration panel seats exactly 4 families with one OpenAI seat (6.3 on current, 6.2 on legacy, never both).
    const currentCal = calibrationJudgesFor("claude-opus-5-5", { policy });
    const legacyCal = calibrationJudgesFor("claude-opus-5-5", { policy: legacyPolicy });
    expect(currentCal).toEqual(["gpt-6.3-astra", "x-ai/grok-4.7", "meta/muse-spark-1.3", "deepseek/deepseek-v4-pro"]);
    expect(legacyCal).toEqual(["gpt-6.2-astra", "x-ai/grok-4.7", "meta/muse-spark-1.3", "deepseek/deepseek-v4-pro"]);
    expect(currentCal.filter((j) => modelFamily(j) === "openai")).toEqual(["gpt-6.3-astra"]);
    expect(legacyCal.filter((j) => modelFamily(j) === "openai")).toEqual(["gpt-6.2-astra"]);

    // Role-aware astra shorthand: subject and judge resolve to 6.3 on current and 6.2 on legacy.
    expect(canonicalModelId("astra", "subject", policy)).toBe("gpt-6.3-astra");
    expect(canonicalModelId("astra", "subject", legacyPolicy)).toBe("gpt-6.2-astra");
    expect(canonicalModelId("astra", "judge", policy)).toBe("gpt-6.3-astra");
    expect(canonicalModelId("astra", "judge", legacyPolicy)).toBe("gpt-6.2-astra");
    expect(canonicalModelId("gpt-6.2-astra", "judge", policy)).toBe("gpt-6.2-astra");
    expect(canonicalModelId("gpt-6.3-astra", "judge", policy)).toBe("gpt-6.3-astra");
    // Unary Array.prototype.map(canonicalModelId) passes (item, index, array); guard ignores non-role/array args.
    expect(["astra", "claude-opus-5-5", "gpt-6.2-astra"].map(canonicalModelId)).toEqual(["gpt-6.3-astra", "claude-opus-5-5", "gpt-6.2-astra"]);
    // Self-family rejection message reports the canonical subject id.
    const astraSelfFam = validateJudgeAssignment(["astra"], "gpt-6.3-astra", policy);
    expect(astraSelfFam.ok).toBe(false);
    if (!astraSelfFam.ok) {
      expect(astraSelfFam.code).toBe("E_JUDGE_POLICY");
      expect(astraSelfFam.message).toContain("subject gpt-6.3-astra");
    }

    // Subject-side astra succeeds on both current and legacy policies; an explicit gpt-6.3-astra subject fails closed on legacy.
    expect(resolveSubjectModels({ models: "astra" }, policy)).toEqual({ ok: true, models: ["gpt-6.3-astra"] });
    expect(resolveSubjectModels({ models: "astra" }, legacyPolicy)).toEqual({ ok: true, models: ["gpt-6.2-astra"] });
    for (const badSubject of ["gpt-6.3-astra", "openai/gpt-6.3-astra"]) {
      const rejected = resolveSubjectModels({ models: badSubject }, legacyPolicy);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.code).toBe("E_MODEL_POLICY");
    }

    const tmpDir = mkdtempSync(join(tmpdir(), "gskills-legacy-policy-"));
    try {
      const legacyPath = join(tmpDir, "legacy-policy.json");
      writeFileSync(legacyPath, JSON.stringify(legacyPolicy, null, 2) + "\n");

      // Multi-subject Anthropic call under legacy policy injects gpt-6.2-astra (not x-ai/grok-4.7).
      const normLegacyAnth = normalizeRunnerModelFlags(["--policy", legacyPath, "--model", "claude-opus-5-5,claude-fable-5-2"]);
      expect(normLegacyAnth.ok).toBe(true);
      if (normLegacyAnth.ok) {
        expect(normLegacyAnth.rest[normLegacyAnth.rest.indexOf("--judge-model") + 1]).toBe("gpt-6.2-astra");
      }

      // Subject-side --model astra normalizes to gpt-6.3-astra on current; judge-side --judge-model astra tracks policy.
      const normSubjCur = normalizeRunnerModelFlags(["--model", "astra"]);
      expect(normSubjCur.ok).toBe(true);
      if (normSubjCur.ok) {
        expect(normSubjCur.rest[normSubjCur.rest.indexOf("--model") + 1]).toBe("gpt-6.3-astra");
      }
      expect(resolveDefaultProductionJudge(["astra"], { policy })).toMatchObject({ judge: "claude-opus-5-6", tier: "production" });
      expect(resolveDefaultProductionJudge(["astra"], { policy: legacyPolicy })).toMatchObject({ judge: "claude-opus-5-5", tier: "production" });
      const normJudgeCur = normalizeRunnerModelFlags(["--model", "claude-opus-5-5", "--judge-model", "astra"]);
      expect(normJudgeCur.ok).toBe(true);
      if (normJudgeCur.ok) expect(normJudgeCur.rest[normJudgeCur.rest.indexOf("--judge-model") + 1]).toBe("gpt-6.3-astra");

      const normJudgeLeg = normalizeRunnerModelFlags(["--policy", legacyPath, "--model", "claude-opus-5-5", "--judge-model", "astra"]);
      expect(normJudgeLeg.ok).toBe(true);
      if (normJudgeLeg.ok) expect(normJudgeLeg.rest[normJudgeLeg.rest.indexOf("--judge-model") + 1]).toBe("gpt-6.2-astra");

      // Family-conflict controls fail closed across astra shorthands and Google judges on both policies.
      for (const args of [
        ["--model", "astra", "--judge-model", "gpt-6.3-astra"],
        ["--model", "astra", "--judge-model", "gpt-6.2-astra"],
        ["--model", "gpt-6.2-astra", "--judge-model", "astra"],
        ["--policy", legacyPath, "--model", "astra", "--judge-model", "astra"],
        ["--model", "claude-opus-5-5", "--judge-model", "google/gemini-4-carbon"],
        ["--policy", legacyPath, "--model", "claude-opus-5-5", "--judge-model", "google/gemini-4-neon"],
      ]) {
        const res = normalizeRunnerModelFlags(args);
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.code).toBe("E_JUDGE_POLICY");
      }

      // check-keys under legacy policy requires ANTHROPIC_API_KEY + OPENAI_API_KEY (never OPENROUTER_API_KEY) and reports canonical judge.
      const runCheckKeys = async (args: string[], env: Record<string, string>) => {
        let out = "";
        const origLog = console.log;
        console.log = (s: unknown) => { out += String(s); };
        try {
          const code = await main(["check-keys", ...args, "--json"], env);
          return { code, json: out ? JSON.parse(out) : null };
        } finally {
          console.log = origLog;
        }
      };

      const legacyMulti = await runCheckKeys(
        ["--policy", legacyPath, "--model", "claude-opus-5-5,claude-fable-5-2"],
        { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
      );
      expect(legacyMulti.code).toBe(0);
      expect(legacyMulti.json).toMatchObject({
        ok: true,
        models: ["claude-opus-5-5", "claude-fable-5-2"],
        judge: "gpt-6.2-astra",
        required: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
      });

      const currentAstraSubj = await runCheckKeys(
        ["--model", "astra"],
        { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
      );
      expect(currentAstraSubj.code).toBe(0);
      expect(currentAstraSubj.json).toMatchObject({
        ok: true,
        models: ["gpt-6.3-astra"],
        judge: "claude-opus-5-6",
        required: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"],
      });

      const currentAstraJudge = await runCheckKeys(
        ["--model", "claude-opus-5-5", "--judge-model", "astra"],
        { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
      );
      expect(currentAstraJudge.code).toBe(0);
      expect(currentAstraJudge.json).toMatchObject({ ok: true, judge: "gpt-6.3-astra" });

      const legacyAstraJudge = await runCheckKeys(
        ["--policy", legacyPath, "--model", "claude-opus-5-5", "--judge-model", "astra"],
        { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" },
      );
      expect(legacyAstraJudge.code).toBe(0);
      expect(legacyAstraJudge.json).toMatchObject({ ok: true, judge: "gpt-6.2-astra" });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
