import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { main, splitArgs } from "../../runner/src/cli.ts";
import {
  CONTROL_CACHE_MARKER_FILE,
  controlSessionCacheKey,
  gradingProvenanceKey,
  purgeControlCache,
  readControlCache,
  resolveControlCacheMode,
  writeControlCache,
  type ControlSessionKeyInput,
} from "../../runner/src/control-cache.ts";
import {
  MAX_TIER2_ESCALATIONS,
  NON_SCORED_OUTCOME_STATES,
  TRIAL_OUTCOME_STATES,
  evaluateEarlyStop,
  rankTier2Escalations,
  type EscalationCandidate,
} from "../../runner/src/escalation.ts";
import { openRun, readPlainOrZstd, snapshotTasks, toolResults } from "../../runner/src/record.ts";
import {
  applyPublicPrecheckGrading,
  archiveWorkspaceDir,
  buildArmOfferingConfigs,
  captureHostEvidence,
  finalizeEarlyStopRecords,
  findTerminalResumeReasons,
  hydrateControlCacheReuse,
  persistControlCacheEntries,
  runManagedRealHost,
  snapshotWorkForPrecheck,
  TERMINAL_RESUME_CODES,
  validateResolverMode,
  wrapRigForEarlyStop,
} from "../../runner/src/host-exec.ts";
import { runnerArms } from "../../runner/src/rig.ts";
import { pinProblems, runnerDir } from "../../runner/src/runner.ts";

const git = () => "0".repeat(40);
const runnerReady = pinProblems(runnerDir()).length === 0;
if (!runnerReady && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") {
  throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(runnerDir()).join("; "));
}
const runnerTest = test.skipIf(!runnerReady);

function baseSessionKeyInput(): ControlSessionKeyInput {
  return {
    task_sha: "b".repeat(64),
    model_id: "claude-opus-5-5",
    max_output_tokens: null,
    session_output_cap: null,
    reasoning_effort: null,
    harness_ver: "claude-code@1.0.0",
    gbrain_ver: "0.10.0",
    arm: "untouched",
    loadout_sets_sha: "1".repeat(64),
    catalog_minus_target_sha: "e".repeat(64),
    shared_files_sha: "2".repeat(64),
    policy_sha: "c".repeat(64),
    usersim_config_sha: "d".repeat(64),
    seed: "seed-v1",
    prompt_template_sha: "3".repeat(64),
    runner_pin_sha: "4".repeat(64),
    resolver_mode: "static",
  };
}

describe("7-lever cost-engineering runner primitives", () => {
  test("Tier-2 escalation ranks safetyFlag > flagship > usage*uncertainty and caps at <= 38 with overflow tag", () => {
    expect(MAX_TIER2_ESCALATIONS).toBe(38);
    const candidates: EscalationCandidate[] = [];
    candidates.push({ skill: "safety-b", layer: "layer2_behavioral", safetyFlag: true, flagship: false, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 1, uncertainty: 0.1 });
    candidates.push({ skill: "safety-a", layer: "layer2_behavioral", safetyFlag: true, flagship: false, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 2, uncertainty: 0.1 });
    candidates.push({ skill: "flag-c", layer: "layer2_behavioral", safetyFlag: false, flagship: true, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 1, uncertainty: 0.1 });
    candidates.push({ skill: "flag-a", layer: "layer2_behavioral", safetyFlag: false, flagship: true, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 5, uncertainty: 0.5 });
    candidates.push({ skill: "flag-b", layer: "layer2_behavioral", safetyFlag: false, flagship: true, baselinePassRate: 0.4, tier1SpreadPts: 25, usage: 4, uncertainty: 0.5 });
    for (let i = 1; i <= 40; i++) {
      candidates.push({
        skill: "skill-" + String(i).padStart(2, "0"),
        layer: "layer2_behavioral",
        safetyFlag: false,
        flagship: false,
        baselinePassRate: 0.4,
        tier1SpreadPts: 25,
        usage: i,
        uncertainty: 0.5,
      });
    }
    candidates.push({ skill: "layer1-det", layer: "layer1_only", safetyFlag: false, flagship: false, baselinePassRate: 0.9, tier1SpreadPts: 0, usage: 100, uncertainty: 0 });
    candidates.push({ skill: "easy-t1", layer: "layer2_behavioral", safetyFlag: false, flagship: false, baselinePassRate: 0.95, tier1SpreadPts: 2, usage: 50, uncertainty: 0.1 });

    const plan = rankTier2Escalations(candidates);
    expect(plan.cap).toBe(38);
    expect(plan.escalated_count).toBe(38);
    expect(plan.overflow_count).toBe(7);

    const escalated = plan.decisions.filter((d) => d.status === "escalated").sort((a, b) => a.rank! - b.rank!);
    const overflow = plan.decisions.filter((d) => d.status === "not_measured:escalation_cap").sort((a, b) => a.rank! - b.rank!);
    expect(escalated.length).toBe(38);
    expect(overflow.length).toBe(7);

    expect(escalated[0]!.skill).toBe("safety-a");
    expect(escalated[1]!.skill).toBe("safety-b");
    expect(escalated[2]!.skill).toBe("flag-a");
    expect(escalated[3]!.skill).toBe("flag-b");
    expect(escalated[4]!.skill).toBe("flag-c");
    expect(escalated[5]!.skill).toBe("skill-40");
    expect(overflow[0]!.skill).toBe("skill-07");
    expect(overflow[6]!.skill).toBe("skill-01");
    expect(plan.decisions.find((d) => d.skill === "layer1-det")?.status).toBe("not_measured:layer1_deterministic");
    expect(plan.decisions.find((d) => d.skill === "easy-t1")?.status).toBe("not_measured:tier1_only");
  });

  test("12-state sequential early-stop marks skipped_math ONLY on verified fail and obeys --full-k", () => {
    expect(TRIAL_OUTCOME_STATES.length).toBe(12);
    expect(NON_SCORED_OUTCOME_STATES.length).toBe(10);

    const stopped = evaluateEarlyStop(["fail"], { plannedTrials: 3, fullK: false });
    expect(stopped.stop).toBe(true);
    expect(stopped.states).toEqual(["fail", "skipped_math", "skipped_math"]);
    expect(stopped.pass_at_1).toBe(false);
    expect(stopped.pass_pow_k).toBe(false);

    const fullK = evaluateEarlyStop(["fail"], { plannedTrials: 3, fullK: true });
    expect(fullK.stop).toBe(false);
    expect(fullK.next_trial).toBe(2);
    expect(fullK.states).toEqual(["fail"]);

    const ambig = evaluateEarlyStop(["ambiguous_send"], { plannedTrials: 3, fullK: false });
    expect(ambig.stop).toBe(true);
    expect(ambig.requires_reconciliation).toBe(true);
    expect(ambig.pass_pow_k).toBeNull();
    expect(ambig.states).not.toContain("skipped_math");

    for (const st of NON_SCORED_OUTCOME_STATES) {
      if (st === "skipped_math") continue;
      const ev = evaluateEarlyStop([st], { plannedTrials: 3, fullK: false });
      expect(ev.pass_pow_k).toBeNull();
      expect(ev.states).not.toContain("skipped_math");
    }

    const allPass = evaluateEarlyStop(["pass", "pass", "pass"], { plannedTrials: 3 });
    expect(allPass.stop).toBe(true);
    expect(allPass.pass_at_1).toBe(true);
    expect(allPass.pass_pow_k).toBe(true);
  });

  test("durable control-arm cache hashes full closure, detects corruption, purges cleanly, and is disabled in custody", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-cache-"));
    try {
      const base = baseSessionKeyInput();
      const baseKey = controlSessionCacheKey(base);
      const gradingKey = gradingProvenanceKey({ judge_model: "claude-opus-5-5", judge_prompt_sha: "5".repeat(64), precheck_sha: "6".repeat(64) });

      const mutations: Array<Partial<ControlSessionKeyInput>> = [
        { model_id: "google/gemini-4-carbon" },
        { arm: "target-absent" },
        { harness_ver: "codex@1.0.0" },
        { gbrain_ver: "0.11.0" },
        { task_sha: "9".repeat(64) },
        { policy_sha: "8".repeat(64) },
        { usersim_config_sha: "7".repeat(64) },
        { catalog_minus_target_sha: "6".repeat(64) },
        { loadout_sets_sha: "a".repeat(64) },
        { shared_files_sha: "f".repeat(64) },
        { resolver_mode: "hybrid" },
        { max_output_tokens: 28672 },
        { session_output_cap: 80000 },
        { prompt_template_sha: "0".repeat(64) },
        { runner_pin_sha: "1".repeat(64) },
      ];
      for (const m of mutations) {
        expect(controlSessionCacheKey({ ...base, ...m })).not.toBe(baseKey);
      }

      const custodyMode = resolveControlCacheMode({ custody: true });
      expect(custodyMode.mode).toBe("disabled_custody");
      expect(custodyMode.read).toBe(false);
      expect(custodyMode.write).toBe(false);
      expect(readControlCache(dir, baseKey, custodyMode).status).toBe("bypassed");
      expect(writeControlCache(dir, { session_key: baseKey, grading_key: gradingKey, payload: { passed: true } }, custodyMode).written).toBe(false);

      const pubMode = resolveControlCacheMode({ custody: false });
      expect(readControlCache(dir, baseKey, pubMode).status).toBe("miss");
      const written = writeControlCache(dir, { session_key: baseKey, grading_key: gradingKey, payload: { passed: true, outcome_state: "pass" } }, pubMode);
      expect(written.written).toBe(true);
      const hit = readControlCache(dir, baseKey, pubMode);
      expect(hit.status).toBe("hit");
      expect(hit.entry?.payload).toEqual({ passed: true, outcome_state: "pass" });

      expect(readControlCache(dir, baseKey, resolveControlCacheMode({ custody: false, noControlCache: true })).status).toBe("bypassed");
      expect(readControlCache(dir, baseKey, resolveControlCacheMode({ custody: false, refreshControl: true })).status).toBe("bypassed");

      const tampered = JSON.parse(readFileSync(written.path!, "utf8"));
      tampered.payload.passed = false;
      writeFileSync(written.path!, JSON.stringify(tampered) + "\n");
      expect(readControlCache(dir, baseKey, pubMode).status).toBe("corrupt");

      const purgeExit = await main(["cache", "purge", "--cache-dir", dir]);
      expect(purgeExit).toBe(0);
      expect(purgeControlCache(dir).purged_files).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("splitArgs forwards PR 0A/0B flags intact and parses 7-lever flags cleanly", () => {
    const res = splitArgs(
      [
        "--skill", "qr-code",
        "--host", "claude",
        "--tier", "1",
        "--full-k",
        "--no-control-cache",
        "--require-keys",
        "--stage", "tier1",
        "--max-output-tokens", "28672",
        "--session-output-cap", "80000",
        "--resolver-mode", "hybrid",
        "--max-tool-output-bytes", "131072",
        "--artifact-max-bytes", "16777216",
      ],
      git,
    );
    expect(typeof res).toBe("object");
    if (typeof res !== "string") {
      expect(res.fullK).toBe(true);
      expect(res.requireKeys).toBe(true);
      expect(res.controlCache.mode).toBe("disabled");
      expect(res.rest).toContain("--stage");
      expect(res.rest).toContain("tier1");
      expect(res.rest).toContain("--max-output-tokens");
      expect(res.rest).toContain("28672");
      expect(res.rest).toContain("--session-output-cap");
      expect(res.rest).toContain("80000");
      expect(res.rest).toContain("--resolver-mode");
      expect(res.rest).toContain("hybrid");
      expect(res.rest).toContain("--max-tool-output-bytes");
      expect(res.rest).toContain("131072");
      expect(res.rest).toContain("--artifact-max-bytes");
      expect(res.rest).toContain("16777216");
    }
  });

  test("record.ts transparently decompresses .zst transcripts when plain transcript is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-zst-record-"));
    try {
      const cellDir = join(dir, "runs", "m0_t0_r1_before");
      const hostDir = join(cellDir, "host");
      mkdirSync(hostDir, { recursive: true });
      const transcriptLines = [
        JSON.stringify({ type: "system", subtype: "init", skills: ["gsk:qr-code"] }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "qr-code verified output" }] } }),
      ].join("\n") + "\n";
      writeFileSync(join(cellDir, "transcript.jsonl.zst"), zstdCompressSync(Buffer.from(transcriptLines, "utf8")));

      const plainText = readPlainOrZstd(join(hostDir, "transcript.ndjson"), join(cellDir, "transcript.jsonl.zst"));
      expect(plainText).toBe(transcriptLines);

      const results = toolResults(hostDir, "claude-code");
      expect(results).not.toBeNull();
      expect(results!.length).toBe(1);
      expect(results![0]!.output).toBe("qr-code verified output");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runnerArms preserves optional-set loadout provenance and strips skill on bare arms", () => {
    const build = {
      key: "0".repeat(8),
      loadout: {
        schema_version: 1 as const,
        arm: "full" as const,
        host: "claude" as const,
        gbrain: "v0.10.0",
        gskills: "0".repeat(40),
        sets: ["default", "documents"],
        remove: [],
        mask: [],
        replace: null,
        told: null,
        level: 2,
        seed: "/seed",
      },
      home: "/tmp/arm-home",
      image: "gskills-eval-arm:00000000",
      gbrain_version: "0.10.0",
      gbrain_tree_sha256: "0".repeat(64),
      home_tree_sha256: "1".repeat(64),
      copies: [{ dir: ".claude/plugins/gskills/skills/qr-code", name: "qr-code" }],
      skill: { dir: ".claude/plugins/gskills/skills/qr-code", name: "qr-code" },
    };
    const arms = runnerArms({ before: build, none: build }, [{ name: "before", kind: "overlay" }, { name: "none", kind: "bare" }]);
    expect(arms.before!.skill).toEqual(build.skill);
    expect(arms.none!.skill).toBeNull();
    expect(arms.before!.provenance.loadout.sets).toEqual(["default", "documents"]);
  });

  test("validateResolverMode rejects vector/hybrid before arm build and buildArmOfferingConfigs isolates absent arms", () => {
    expect(validateResolverMode("static")).toEqual({ ok: true, mode: "static" });
    expect(validateResolverMode("none")).toEqual({ ok: true, mode: "none" });
    expect(validateResolverMode("keyword")).toEqual({ ok: true, mode: "keyword" });
    expect(validateResolverMode("vector").ok).toBe(false);
    expect(validateResolverMode("hybrid").ok).toBe(false);

    const root = mkdtempSync(join(tmpdir(), "gskills-offering-"));
    try {
      const fullHome = join(root, "full");
      const absentHome = join(root, "absent");
      mkdirSync(join(fullHome, ".gskills", "skills", "qr-code"), { recursive: true });
      mkdirSync(join(fullHome, ".gskills", "skills", "atom-keep-delete"), { recursive: true });
      mkdirSync(join(absentHome, ".gskills", "skills", "atom-keep-delete"), { recursive: true });
      writeFileSync(join(fullHome, ".gskills", "skills", "qr-code", "SKILL.md"), "---\nname: qr-code\ndescription: Generate QR codes\n---\n# QR\n");
      writeFileSync(join(fullHome, ".gskills", "skills", "atom-keep-delete", "SKILL.md"), "---\nname: atom-keep-delete\ndescription: Score atoms\n---\n# Atoms\n");
      writeFileSync(join(absentHome, ".gskills", "skills", "atom-keep-delete", "SKILL.md"), "---\nname: atom-keep-delete\ndescription: Score atoms\n---\n# Atoms\n");

      const cfg = buildArmOfferingConfigs(
        {
          before: { home: fullHome, skill: { dir: ".gskills/skills/qr-code", name: "qr-code" } as any },
          after: { home: absentHome, skill: null },
        },
        { before: "full", after: "target-absent" },
        "qr-code",
        "keyword",
      );
      expect(cfg).toBeDefined();
      expect(cfg!.before!.index.skills.map((s) => s.slug)).toEqual(["atom-keep-delete", "qr-code"]);
      expect(cfg!.before!.forbiddenSlugs).toEqual([]);
      expect(cfg!.after!.index.skills.map((s) => s.slug)).toEqual(["atom-keep-delete"]);
      expect(cfg!.after!.forbiddenSlugs).toEqual(["qr-code"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("hydrateControlCacheReuse & persistControlCacheEntries replay control sessions across fresh out dirs and stay off in custody", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-host-cache-"));
    try {
      const cacheDir = join(dir, "cache");
      const fakeRepo = join(dir, "repo");
      mkdirSync(join(fakeRepo, "skills", "other-skill"), { recursive: true });
      writeFileSync(join(fakeRepo, "skills", "other-skill", "SKILL.md"), "# Other\n");
      const fakeBuild: any = {
        key: "0".repeat(8),
        loadout: { sets: ["default", "documents"], seed: "default" },
        gbrain_version: "0.10.0",
        home: dir,
        skill: null,
      };
      const baseCtx = {
        cacheDir,
        names: { none: "untouched" as const, before: "full" as const },
        builds: { none: fakeBuild, before: fakeBuild },
        skill: "qr-code",
        policySha: "p".repeat(64),
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "gpt-6.2-astra",
        precheckSha: null,
        repoDir: fakeRepo,
      };
      const task = { id: "t1", prompt: "Generate QR code" };
      const cellIdOf = (c: any) => JSON.stringify([c.model, c.arm, c.task, c.round, c.trial]);
      const keyForCell = (model: string, arm: string, t: any) => ({ model, arm, task: t.id });

      const pubMode = resolveControlCacheMode({ custody: false });
      const run1Hydrate = hydrateControlCacheReuse({
        ctx: { ...baseCtx, mode: pubMode },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
      });
      expect(run1Hydrate.hits).toBe(0);
      expect(run1Hydrate.misses).toBe(1);

      const persisted = persistControlCacheEntries({
        ctx: { ...baseCtx, mode: pubMode },
        journalEntries: [
          { cell: { model: "claude-opus-5-5", arm: "none", task: "t1", round: 1, trial: 0 }, record: { termination: { kind: "completed" }, outcome_state: "pass", turns: ["ok"] }, delta: null, judge_key: null },
          { cell: { model: "claude-opus-5-5", arm: "before", task: "t1", round: 1, trial: 0 }, record: { termination: { kind: "completed" }, outcome_state: "pass", turns: ["ok"] }, delta: null, judge_key: null },
        ],
        taskById: new Map([[task.id, task]]),
      });
      // Only the control arm ("none") is cached; treatment arm ("before") is never cached.
      expect(persisted.writes).toBe(1);

      const run2Hydrate = hydrateControlCacheReuse({
        ctx: { ...baseCtx, mode: pubMode },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
      });
      expect(run2Hydrate.hits).toBe(1);
      expect(run2Hydrate.reuse.size).toBe(1);

      // Custody mode and --no-control-cache bypass both read and write completely.
      const custodyMode = resolveControlCacheMode({ custody: true });
      const custodyHydrate = hydrateControlCacheReuse({
        ctx: { ...baseCtx, mode: custodyMode },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
      });
      expect(custodyHydrate.bypassed).toBe(true);
      expect(custodyHydrate.hits).toBe(0);
      expect(persistControlCacheEntries({ ctx: { ...baseCtx, mode: custodyMode }, journalEntries: [], taskById: new Map() }).bypassed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wrapRigForEarlyStop skips trials 2-3 at $0 on verified scored fail, obeys --full-k, and never skips incomplete:*", async () => {
    const out = mkdtempSync(join(tmpdir(), "gskills-early-rig-"));
    try {
      let innerBindCount = 0;
      const innerRig = {
        async bind(req: any) {
          innerBindCount++;
          return { slot: "real-" + innerBindCount, token: "tok-" + innerBindCount, meter_id: "m-" + innerBindCount };
        },
        async finalize() {
          return { micros: 1000, allowance_stops: 0, lost_answers: 0 };
        },
        sandbox() {
          return { step: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) };
        },
        driver: () => ({ env: {}, async run() { return { termination: { kind: "completed" } }; } }),
      };

      // Record trial 0 as verified scored fail for task t-fail, and incomplete:output_cap for task t-cap.
      writeFileSync(
        join(out, "cells.ndjson"),
        [
          JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-fail", round: 1, trial: 0 }, record: { outcome_state: "fail", termination: { kind: "completed" } } }),
          JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-cap", round: 1, trial: 0 }, record: { outcome_state: "incomplete:output_cap", termination: { kind: "missing", code: "E_OUTPUT_CAP" } } }),
        ].join("\n") + "\n",
      );

      const { rig, skippedCells } = wrapRigForEarlyStop(innerRig, { out, plannedTrials: 3, fullK: false });
      const b1 = await rig.bind({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-fail", attempt: 1, trial: 1 } });
      const b2 = await rig.bind({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-fail", attempt: 1, trial: 2 } });
      expect(b1.slot).toBe("skipped-math");
      expect(b2.slot).toBe("skipped-math");
      expect((await rig.finalize(b1.meter_id)).micros).toBe(0);
      expect(innerBindCount).toBe(0);
      expect(skippedCells.length).toBe(2);

      // Non-scored incomplete:output_cap must NEVER trigger skipped_math.
      const bCap = await rig.bind({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-cap", attempt: 1, trial: 1 } });
      expect(bCap.slot).toBe("real-1");
      expect(innerBindCount).toBe(1);

      // --full-k disables early stop completely even after verified scored fail.
      const { rig: fullRig } = wrapRigForEarlyStop(innerRig, { out, plannedTrials: 3, fullK: true });
      const bFull = await fullRig.bind({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-fail", attempt: 1, trial: 1 } });
      expect(bFull.slot).toBe("real-2");

      // Finalize rewrites skipped records to skipped_math and writes gskills-early-stop.json.
      const fakeRun = {
        input: {
          records: [
            { model: "claude-opus-5-5", arm: "before", task_id: "t-fail", round: 1, trial: 0, outcome_state: "fail", cost_micros: 1000 },
            { model: "claude-opus-5-5", arm: "before", task_id: "t-fail", round: 1, trial: 1, outcome_state: "incomplete:sandbox_error", cost_micros: 0 },
            { model: "claude-opus-5-5", arm: "before", task_id: "t-fail", round: 1, trial: 2, outcome_state: "incomplete:sandbox_error", cost_micros: 0 },
          ],
        },
        stop_subcodes: {},
      };
      const fin = finalizeEarlyStopRecords({ run: fakeRun, skippedCells, out, plannedTrials: 3, fullK: false });
      expect(fin.skipped_count).toBe(2);
      expect(fakeRun.input.records[1]!.outcome_state).toBe("skipped_math");
      expect(fakeRun.input.records[2]!.outcome_state).toBe("skipped_math");
      const report = JSON.parse(readFileSync(fin.reportPath, "utf8"));
      expect(report.skipped_count).toBe(2);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("arm_failure never triggers skipped_math and skipped trials skip both setup and agent sandbox containers", async () => {
    const out = mkdtempSync(join(tmpdir(), "gskills-early-armfail-"));
    try {
      let innerBindCount = 0;
      let setupCalls = 0;
      let agentCalls = 0;
      const innerRig = {
        async bind() {
          innerBindCount++;
          return { slot: "real-" + innerBindCount, token: "tok-" + innerBindCount, meter_id: "m-" + innerBindCount };
        },
        async finalize() {
          return { micros: 500, allowance_stops: 0, lost_answers: 0 };
        },
        sandbox() {
          return {
            step() {
              setupCalls++;
              return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
            },
            agent() {
              agentCalls++;
              return { exec: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), spawn: () => null, stop() {} };
            },
          };
        },
        driver: () => ({ env: {}, async run() { return { termination: { kind: "completed" } }; } }),
      };

      writeFileSync(
        join(out, "cells.ndjson"),
        [
          JSON.stringify({
            cell: { model: "claude-opus-5-5", arm: "before", task: "t-armfail", round: 1, trial: 0 },
            record: { outcome_state: "fail", termination: { kind: "arm_failure", detail: "install broken" } },
          }),
          JSON.stringify({
            cell: { model: "claude-opus-5-5", arm: "before", task: "t-verified-fail", round: 1, trial: 0 },
            record: { outcome_state: "fail", termination: { kind: "completed" } },
          }),
        ].join("\n") + "\n",
      );

      const { rig } = wrapRigForEarlyStop(innerRig, { out, plannedTrials: 3, fullK: false });

      const bArmFail = await rig.bind({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-armfail", attempt: 1, trial: 1 } });
      expect(bArmFail.slot).toBe("real-1");
      expect(innerBindCount).toBe(1);

      const bSkip = await rig.bind({ cell: { model: "claude-opus-5-5", arm: "before", task: "t-verified-fail", attempt: 1, trial: 1 } });
      expect(bSkip.slot).toBe("skipped-math");
      const cellDir = join(out, "runs", "claude-opus-5-5", "before", "t-verified-fail", "r1-t1");
      const drv = rig.driver({ proxy: { token: bSkip.token }, out: join(cellDir, "host") });
      const sb = rig.sandbox("before", false, "claude-opus-5-5");
      const workPath = join(cellDir, "work", "t-verified-fail");
      const stepRes = sb.step("setup", "cp -R fixtures ./fixtures", "t-verified-fail", { work: workPath });
      expect(stepRes.exitCode).toBe(0);
      const sess = sb.agent("t-verified-fail", { work: workPath });
      sess.stop();
      const outcome = await drv.run(sess, { id: "t-verified-fail" }, 1000);
      expect(outcome.termination.code).toBe("SKIPPED_MATH");
      expect(setupCalls).toBe(0);
      expect(agentCalls).toBe(0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("control cache invalidates on fixture tree, sidecar entry, env values, timeout, or upstream_key drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-drift-"));
    try {
      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      mkdirSync(armHome, { recursive: true });
      const pubMode = resolveControlCacheMode({ custody: false });
      const task = { id: "t-fix", prompt: "process fixture", setup: 'cp -R "$SKILL_EVAL_FIXTURES/fixtures" ./fixtures' };
      const baseCtx = {
        cacheDir,
        mode: pubMode,
        names: { none: "target-absent" as const },
        builds: {
          none: {
            name: "none",
            home: armHome,
            skill: null,
            gbrain_version: "0.60.781",
            loadout: { sets: ["core"], seed: "default" },
          } as any,
        },
        skill: "qr-code",
        policySha: "pol-sha",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "claude-opus-5-5",
        precheckSha: null,
        fixtureTreeSha: "fixture-v1",
        timeoutS: 300,
        entries: { "t-fix": { env: ["FOO_FLAG"], timeout_s: 120 } },
        parentEnv: { FOO_FLAG: "alpha" },
      };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id, fix: "v1" });

      const cellSessionKey = keyForCell("claude-opus-5-5", "none", task);
      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries: [
          {
            cell: { model: "claude-opus-5-5", arm: "none", task: "t-fix", round: 1, trial: 0 },
            key: cellSessionKey,
            record: { model: "claude-opus-5-5", arm: "none", task_id: "t-fix", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", turns: ["ok"] },
            delta: null,
            judge_key: null,
          },
        ],
        taskById: new Map([[task.id, task]]),
      });

      expect(hydrateControlCacheReuse({ ctx: baseCtx, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(1);
      expect(hydrateControlCacheReuse({ ctx: { ...baseCtx, fixtureTreeSha: "fixture-v2" }, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);
      expect(hydrateControlCacheReuse({ ctx: { ...baseCtx, entries: { "t-fix": { env: ["FOO_FLAG"], timeout_s: 240 } } }, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);
      expect(hydrateControlCacheReuse({ ctx: { ...baseCtx, parentEnv: { FOO_FLAG: "beta" } }, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);
      expect(hydrateControlCacheReuse({ ctx: { ...baseCtx, timeoutS: 600 }, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);
      expect(hydrateControlCacheReuse({ ctx: baseCtx, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell: () => ({ m: "claude-opus-5-5", a: "none", t: "t-fix", fix: "v2" }), cellIdOf }).hits).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inline step('check') grades precheck.mjs against live <cellDir>/grade (exit 0/1/2) and archives control workspaces", async () => {
    const out = mkdtempSync(join(tmpdir(), "gskills-inline-check-"));
    try {
      const precheckPath = join(out, "precheck.mjs");
      writeFileSync(
        precheckPath,
        [
          'import { existsSync, readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const raw = await new Promise((res) => { let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => res(s)); });',
          'const input = JSON.parse(raw);',
          'if (input.output.includes("TRIGGER_CRASH")) { process.exit(2); }',
          'if (!input.path || !existsSync(join(input.path, "deliverable.txt"))) { console.log(JSON.stringify({ ok: false, message: "missing deliverable" })); process.exit(1); }',
          'const text = readFileSync(join(input.path, "deliverable.txt"), "utf8");',
          'if (!text.includes("DELIVERABLE_OK")) { console.log(JSON.stringify({ ok: false, message: "bad deliverable" })); process.exit(1); }',
          'console.log(JSON.stringify({ ok: true }));',
          'process.exit(0);',
        ].join("\n") + "\n",
      );
      const cellDir = join(out, "runs", "claude-opus-5-5", "none", "t-file", "r1-t0");
      const gradeDir = join(cellDir, "grade");
      mkdirSync(gradeDir, { recursive: true });
      writeFileSync(join(gradeDir, "deliverable.txt"), "DELIVERABLE_OK\n");
      writeFileSync(join(cellDir, "delta.json"), JSON.stringify({ added: ["deliverable.txt"], changed: [], deleted: [] }));
      const stagedPack = {
        skill: "qr-code",
        precheckPath,
        rawTasks: [{ id: "t-file", prompt: "write deliverable.txt" }],
      } as any;

      const innerRig = {
        async bind() {
          return { slot: "s1", token: "tok1", meter_id: "m1" };
        },
        async finalize() {
          return { micros: 0, allowance_stops: 0, lost_answers: 0 };
        },
        sandbox() {
          return {
            step: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
          };
        },
        driver() {
          return {
            env: {},
            async run(_s: any, task: any) {
              return { termination: { kind: "completed" }, turns: [task.reply ?? "Done."] };
            },
          };
        },
      };

      const { rig, archivedControlWorkspaces } = wrapRigForEarlyStop(innerRig, {
        out,
        plannedTrials: 1,
        fullK: true,
        stagedPack,
        skill: "qr-code",
        controlArms: new Set(["none"]),
      });
      const drv = rig.driver({ proxy: { token: "tok1" }, out: join(cellDir, "host") });
      await drv.run({}, { id: "t-file", reply: "Done." }, 1000);
      const sb = rig.sandbox("none", false, "claude-opus-5-5");

      // Exit 0 on valid deliverable + archived control workspace captured.
      const passRes = sb.step("check", "true", "t-file", { work: gradeDir });
      expect(passRes.exitCode).toBe(0);
      const archive = archivedControlWorkspaces.get(cellDir);
      expect(archive?.truncated).toBe(false);
      expect(Buffer.from(archive!.files["deliverable.txt"]!, "base64").toString("utf8")).toContain("DELIVERABLE_OK");

      // Exit 1 when deliverable fails assertion.
      writeFileSync(join(gradeDir, "deliverable.txt"), "WRONG\n");
      const failRes = sb.step("check", "true", "t-file", { work: gradeDir });
      expect(failRes.exitCode).toBe(1);

      // Exit 2 propagates as exitCode 2 so upstream judgeCheck maps it to E_VERIFIER (incomplete:precheck_error).
      await drv.run({}, { id: "t-file", reply: "TRIGGER_CRASH" }, 1000);
      const errRes = sb.step("check", "true", "t-file", { work: gradeDir });
      expect(errRes.exitCode).toBe(2);

      // Standalone snapshotWorkForPrecheck & applyPublicPrecheckGrading still work for direct callers.
      const workDir = join(cellDir, "work", "t-file");
      mkdirSync(workDir, { recursive: true });
      writeFileSync(join(workDir, "deliverable.txt"), "DELIVERABLE_OK\n");
      expect(snapshotWorkForPrecheck(cellDir, "t-file")).toBe(join(cellDir, "precheck-work", "t-file"));
      rmSync(workDir, { recursive: true, force: true });
      const rec = { model: "claude-opus-5-5", arm: "none", task_id: "t-file", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", check: true, turns: ["Done."] };
      expect(await applyPublicPrecheckGrading({ records: [rec], stagedPack, skill: "qr-code", out, parentEnv: process.env })).toEqual({ checked: 1, passed: 1, failed: 0, errored: 0 });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("control cache keeps graded verdict on unchanged grading_key, regrades from workspace_archive on precheck change, and fails closed on truncated/missing archive or artifacts drift", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-grade-"));
    try {
      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      const out1 = join(dir, "out1");
      const out2 = join(dir, "out2");
      const gradeDir = join(out1, "runs", "claude-opus-5-5", "none", "t-file", "r1-t0", "grade");
      mkdirSync(armHome, { recursive: true });
      mkdirSync(gradeDir, { recursive: true });
      writeFileSync(join(gradeDir, "deliverable.txt"), "TOKEN_V1\n");

      const precheckV1 = join(dir, "precheck-v1.mjs");
      const precheckV2 = join(dir, "precheck-v2.mjs");
      const makePrecheck = (needle: string) =>
        [
          'import { existsSync, readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const raw = await new Promise((res) => { let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => res(s)); });',
          'const input = JSON.parse(raw);',
          'if (!input.path || !existsSync(join(input.path, "deliverable.txt"))) { console.log(JSON.stringify({ ok: false })); process.exit(1); }',
          'const txt = readFileSync(join(input.path, "deliverable.txt"), "utf8");',
          'const ok = txt.includes(' + JSON.stringify(needle) + ');',
          'console.log(JSON.stringify({ ok }));',
          'process.exit(ok ? 0 : 1);',
        ].join("\n") + "\n";
      writeFileSync(precheckV1, makePrecheck("TOKEN_V1"));
      writeFileSync(precheckV2, makePrecheck("TOKEN_V2"));

      const pubMode = resolveControlCacheMode({ custody: false });
      const task = { id: "t-file", prompt: "write deliverable", check: "true" };
      const baseCtx = {
        cacheDir,
        mode: pubMode,
        names: { none: "target-absent" as const },
        builds: {
          none: {
            name: "none",
            home: armHome,
            skill: null,
            gbrain_version: "0.60.781",
            loadout: { sets: ["core"], seed: "default" },
          } as any,
        },
        skill: "qr-code",
        policySha: "pol-sha",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "claude-opus-5-5",
        precheckSha: "precheck-sha-v1",
        artifactsKeyPart: null as Record<string, unknown> | null,
      };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const cellDir = join(out1, "runs", "claude-opus-5-5", "none", "t-file", "r1-t0");
      const archived = new Map([[cellDir, archiveWorkspaceDir(gradeDir)]]);
      const cellSessionKey = keyForCell("claude-opus-5-5", "none", task);

      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries: [
          {
            cell: { model: "claude-opus-5-5", arm: "none", task: "t-file", round: 1, trial: 0 },
            key: cellSessionKey,
            record: { model: "claude-opus-5-5", arm: "none", task_id: "t-file", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", check: true, turns: ["Done."] },
            delta: { added: ["deliverable.txt"], changed: [], deleted: [] },
            judge_key: null,
          },
        ],
        taskById: new Map([[task.id, task]]),
        archivedControlWorkspaces: archived,
        out: out1,
      });

      // Remove out1 completely to prove run 2 never depends on run 1's workspace directory.
      rmSync(out1, { recursive: true, force: true });

      // 1. Same grading_key (precheck V1) -> HIT, keeps cached pass verdict with zero regrading.
      const stagedV1 = { skill: "qr-code", precheckPath: precheckV1, rawTasks: [task] } as any;
      const hitSame = hydrateControlCacheReuse({ ctx: baseCtx, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, stagedPack: stagedV1, out: out2 });
      expect(hitSame.hits).toBe(1);
      expect(hitSame.regraded).toBe(0);
      expect(hitSame.reuse.get("claude-opus-5-5:none:t-file:1:0")!.record.outcome_state).toBe("pass");

      // 2. Changed precheck_sha (precheck V2 requiring TOKEN_V2) -> HIT + regraded against restored archive -> fail!
      const stagedV2 = { skill: "qr-code", precheckPath: precheckV2, rawTasks: [task] } as any;
      const hitRegraded = hydrateControlCacheReuse({ ctx: { ...baseCtx, precheckSha: "precheck-sha-v2" }, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, stagedPack: stagedV2, out: out2 });
      expect(hitRegraded.hits).toBe(1);
      expect(hitRegraded.regraded).toBe(1);
      expect(hitRegraded.reuse.get("claude-opus-5-5:none:t-file:1:0")!.record.outcome_state).toBe("fail");
      expect(hitRegraded.reuse.get("claude-opus-5-5:none:t-file:1:0")!.record.check).toBe(false);

      // 3. Non-default artifact bounds -> MISS (matches upstream keyOf so fresh runs never hit E_CACHE_STALE).
      const missArtifacts = hydrateControlCacheReuse({
        ctx: { ...baseCtx, artifactsKeyPart: { max_tool_output_bytes: 131072, artifact_max_bytes: 16777216, zstd_level: 3, compress: true, preview_bytes: 0 } },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: stagedV1,
        out: out2,
      });
      expect(missArtifacts.hits).toBe(0);

      // 4. Truncated archive under changed precheck_sha -> fails closed to cache MISS (never path: null).
      const truncCache = join(dir, "trunc-cache");
      const truncCtx = { ...baseCtx, cacheDir: truncCache };
      persistControlCacheEntries({
        ctx: truncCtx,
        journalEntries: [
          {
            cell: { model: "claude-opus-5-5", arm: "none", task: "t-file", round: 1, trial: 0 },
            key: cellSessionKey,
            record: { model: "claude-opus-5-5", arm: "none", task_id: "t-file", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", check: true, turns: ["Done."] },
            delta: null,
            judge_key: null,
          },
        ],
        taskById: new Map([[task.id, task]]),
        archivedControlWorkspaces: new Map([[cellDir, { files: {}, truncated: true, dropped: 1 }]]),
        out: out1,
      });
      const missTrunc = hydrateControlCacheReuse({ ctx: { ...truncCtx, precheckSha: "precheck-sha-v2" }, models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf, stagedPack: stagedV2, out: out2 });
      expect(missTrunc.hits).toBe(0);
      expect(missTrunc.misses).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("purgeControlCache deletes only verified shard/entry JSON files and refuses dirs with unrelated files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-safe-purge-"));
    try {
      const mode = resolveControlCacheMode({ custody: false });
      const key = controlSessionCacheKey(baseSessionKeyInput());
      writeControlCache(dir, { session_key: key, grading_key: "g1", payload: { ok: true } }, mode);
      const unrelated = join(dir, "important.txt");
      writeFileSync(unrelated, "do not delete\n");

      expect(() => purgeControlCache(dir)).toThrow(/E_CONTROL_CACHE_UNSAFE/);
      // Unrelated file AND cache file must both remain intact after refusal.
      expect(existsSync(unrelated)).toBe(true);
      expect(readControlCache(dir, key, mode).status).toBe("hit");

      // CLI cache purge also exits 2 cleanly without deleting anything.
      expect(await main(["cache", "purge", "--cache-dir", dir], { PATH: process.env.PATH })).toBe(2);
      expect(existsSync(unrelated)).toBe(true);

      // Once unrelated file is removed, purge succeeds cleanly.
      rmSync(unrelated);
      const res = purgeControlCache(dir);
      expect(res.purged_files).toBe(1);
      expect(readControlCache(dir, key, mode).status).toBe("miss");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  runnerTest("managed resume enforces upstream TERMINAL stop-code refusal before touching run.json or makeRig", async () => {
    expect(TERMINAL_RESUME_CODES).toContain("LOCK_DRIFT");
    expect(TERMINAL_RESUME_CODES).toContain("NOT_MEASURABLE");
    expect(findTerminalResumeReasons({ ended: { reasons: ["LOCK_DRIFT tasks changed", "CAP_STOP"] } })).toEqual(["LOCK_DRIFT"]);
    expect(findTerminalResumeReasons({ ended: { reasons: ["CAP_STOP"] } })).toEqual([]);

    const out = mkdtempSync(join(tmpdir(), "gskills-term-resume-"));
    try {
      const priorRun = {
        schema_version: 1,
        run_id: "r-prior",
        verdict_id: "v-prior",
        started_at: "2026-12-08T00:00:00.000Z",
        committed_before: 0,
        repair: null,
        recovery: null,
        ended: { exit_code: 2, reasons: ["LOCK_DRIFT task hash changed"], committed: 0 },
      };
      const priorText = JSON.stringify(priorRun, null, 2) + "\n";
      writeFileSync(join(out, "run.json"), priorText);

      let rigCreated = false;
      const errs: string[] = [];
      const exit = await runManagedRealHost({
        call: {
          host: "claude",
          isolation: "docker",
          models: ["claude-opus-5-5"],
          judgeModel: "claude-opus-5-5",
          usersimModel: "gpt-6-luna",
          trials: 1,
          parallel: 1,
          timeoutS: 60,
          spendCap: 1_000_000,
          runId: "r-new",
          out: { path: out },
          tasks: join(out, "tasks.json"),
          policy: { sha256: "pol", models: {} },
          arms: { arms: [] },
          resume: { dir: out, repair: null },
          resolverMode: "static",
        },
        report: {
          tasks: [],
          contract: { tasks: { tasks: [] }, ext: null },
        },
        io: { out: () => {}, err: (s: string) => errs.push(s) },
        env: process.env,
        makeRig: () => {
          rigCreated = true;
          throw new Error("should not be called");
        },
        builds: {},
        names: {},
        skill: "qr-code",
        controlCache: resolveControlCacheMode({ custody: false }),
        fullK: false,
        stagedPack: null,
      });

      expect(exit).toBe(2);
      expect(rigCreated).toBe(false);
      expect(errs.join("\n")).toContain("E_NOT_RESUMABLE");
      expect(errs.join("\n")).toContain("LOCK_DRIFT");
      expect(readFileSync(join(out, "run.json"), "utf8")).toBe(priorText);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
  test("splitArgs defaults fullK to true, supports --early-stop opt-in, and cache purge rejects missing/empty --cache-dir", async () => {
    const def = splitArgs(["--skill", "qr-code", "--host", "claude"], git);
    expect(typeof def).toBe("object");
    if (typeof def !== "string") expect(def.fullK).toBe(true);

    const optIn = splitArgs(["--skill", "qr-code", "--host", "claude", "--early-stop"], git);
    expect(typeof optIn).toBe("object");
    if (typeof optIn !== "string") expect(optIn.fullK).toBe(false);

    const override = splitArgs(["--skill", "qr-code", "--host", "claude", "--early-stop", "--full-k"], git);
    expect(typeof override).toBe("object");
    if (typeof override !== "string") expect(override.fullK).toBe(true);

    // Reject missing or empty --cache-dir instead of silently purging the default cache.
    const defaultHome = mkdtempSync(join(tmpdir(), "gskills-def-cache-"));
    try {
      const defCacheDir = join(defaultHome, "control-cache");
      const cacheKey = controlSessionCacheKey(baseSessionKeyInput());
      writeControlCache(defCacheDir, { session_key: cacheKey, grading_key: "g1", payload: { ok: true } }, resolveControlCacheMode({ custody: false }));
      expect(await main(["cache", "purge", "--cache-dir"], { GSKILLS_EVAL_HOME: defaultHome })).toBe(2);
      expect(await main(["cache", "purge", "--cache-dir="], { GSKILLS_EVAL_HOME: defaultHome })).toBe(2);
      expect(await main(["cache", "purge", "--cache-dir", "--json"], { GSKILLS_EVAL_HOME: defaultHome })).toBe(2);
      // Default cache must remain untouched!
      expect(readControlCache(defCacheDir, cacheKey, resolveControlCacheMode({ custody: false })).status).toBe("hit");

      // Orphaned atomic temp files in a shard directory are purged cleanly instead of permanently wedging cache purge.
      const orphanTmp = join(defCacheDir, cacheKey.slice(0, 2), "." + cacheKey + ".json.0123456789ab");
      writeFileSync(orphanTmp, "partial write");
      const purged = purgeControlCache(defCacheDir);
      expect(purged.purged_files).toBe(2);
      expect(existsSync(orphanTmp)).toBe(false);
    } finally {
      rmSync(defaultHome, { recursive: true, force: true });
    }
  });

  test("evaluateEarlyStop preserves observed outcomes, offering parses block-list triggers + GBrain skills, and archiveWorkspaceDir fails closed on skipped entries", () => {
    // Real observed outcomes after a fail are preserved verbatim, never overwritten with skipped_math.
    const observed = evaluateEarlyStop(["fail", "pass", "pass"], { plannedTrials: 3, fullK: false });
    expect(observed.states).toEqual(["fail", "pass", "pass"]);
    expect(observed.pass_pow_k).toBe(false);

    // Block-list triggers and ~/.bun/install/global/node_modules/gbrain/skills are both indexed.
    const root = mkdtempSync(join(tmpdir(), "gskills-block-triggers-"));
    try {
      const home = join(root, "home");
      const gbrainSkillDir = join(home, ".bun", "install", "global", "node_modules", "gbrain", "skills", "brain-ingest");
      const gskillDir = join(home, ".gskills", "skills", "qr-code");
      mkdirSync(gbrainSkillDir, { recursive: true });
      mkdirSync(gskillDir, { recursive: true });
      writeFileSync(
        join(gbrainSkillDir, "SKILL.md"),
        "---\nname: brain-ingest\ndescription: Ingest notes into GBrain\ntriggers:\n  - ingest note\n  - \"import markdown\"\n---\n# Ingest\n",
      );
      writeFileSync(
        join(gskillDir, "SKILL.md"),
        "---\nname: qr-code\ndescription: Generate QR codes\ntriggers:\n  - qr code\n  - scannable barcode\n---\n# QR\n",
      );
      const cfg = buildArmOfferingConfigs(
        { before: { home, skill: { dir: ".gskills/skills/qr-code", name: "qr-code" } as any } },
        { before: "full" },
        "qr-code",
        "keyword",
      );
      const skills = cfg!.before!.index.skills;
      expect(skills.map((s) => s.slug)).toEqual(["brain-ingest", "qr-code"]);
      expect(skills.find((s) => s.slug === "brain-ingest")!.keywords).toEqual(["ingest note", "import markdown"]);
      expect(skills.find((s) => s.slug === "qr-code")!.keywords).toEqual(["qr code", "scannable barcode"]);

      // archiveWorkspaceDir stays non-truncated with seeded .gstack-home and delta-listed directories,
      // while failing closed (truncated: true) when delta lists an omitted file/symlink or .gstack-home file.
      const wsSeeded = join(root, "ws-seeded");
      mkdirSync(join(wsSeeded, ".gstack-home"), { recursive: true });
      mkdirSync(join(wsSeeded, "subdir"), { recursive: true });
      writeFileSync(join(wsSeeded, ".gstack-home", "state.json"), "{}\n");
      writeFileSync(join(wsSeeded, "subdir", "out.txt"), "ok\n");
      expect(archiveWorkspaceDir(wsSeeded, { added: ["subdir", "subdir/out.txt"], changed: [] }).truncated).toBe(false);
      // Agent-modified file inside .gstack-home or omitted delta symlink triggers truncated: true.
      expect(archiveWorkspaceDir(wsSeeded, { added: [".gstack-home/state.json"], changed: [] }).truncated).toBe(true);

      const wsSym = join(root, "ws-sym");
      mkdirSync(wsSym, { recursive: true });
      writeFileSync(join(wsSym, "real.txt"), "ok\n");
      symlinkSync(join(wsSym, "real.txt"), join(wsSym, "alias.txt"));
      expect(archiveWorkspaceDir(wsSym, { added: ["alias.txt"], changed: [] }).truncated).toBe(true);

      const wsDelta = join(root, "ws-delta");
      mkdirSync(wsDelta, { recursive: true });
      writeFileSync(join(wsDelta, "present.txt"), "ok\n");
      expect(archiveWorkspaceDir(wsDelta, { added: ["present.txt", "missing.txt"], changed: [] }).truncated).toBe(true);
      expect(archiveWorkspaceDir(wsDelta, { added: ["present.txt"], changed: [] }).truncated).toBe(false);

      // Corrupt zstd transcript returns null (LEAK_UNCHECKED) instead of crashing record.ts.
      const badZst = join(root, "corrupt.jsonl.zst");
      writeFileSync(badZst, Buffer.from("not-valid-zstd-bytes"));
      expect(readPlainOrZstd(join(root, "missing.ndjson"), badZst)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("control cache carries forward archive+host evidence across re-persists, hashes rawTask changes, rejects exit-2 regrades, and materializes host logs on hits", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-ctrl-evidence-"));
    try {
      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      const out1 = join(dir, "out1");
      const out2 = join(dir, "out2");
      const cellDir1 = join(out1, "runs", "claude-opus-5-5", "none", "t-file", "r1-t0");
      const gradeDir1 = join(cellDir1, "grade");
      const hostDir1 = join(cellDir1, "host");
      mkdirSync(armHome, { recursive: true });
      mkdirSync(gradeDir1, { recursive: true });
      mkdirSync(hostDir1, { recursive: true });
      writeFileSync(join(gradeDir1, "deliverable.txt"), "ANSWER_ALPHA\n");
      writeFileSync(join(hostDir1, "calls.json"), JSON.stringify({ calls: [{ tool: "Bash", input: { command: "echo hi" }, ok: true }] }));
      writeFileSync(join(hostDir1, "init.json"), JSON.stringify({ skills: [] }));
      const transcriptZst = zstdCompressSync(
        Buffer.from(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }) + "\n", "utf8"),
      );
      writeFileSync(join(hostDir1, "transcript.jsonl.zst"), transcriptZst);

      // record.ts toolResults must also read <cellDir>/host/transcript.jsonl.zst directly.
      const hostToolRes = toolResults(hostDir1, "claude-code");
      expect(hostToolRes).not.toBeNull();
      expect(hostToolRes![0]!.output).toBe("ok");

      const precheckPath = join(dir, "precheck.mjs");
      writeFileSync(
        precheckPath,
        [
          'import { readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const raw = await new Promise((res) => { let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => res(s)); });',
          'const input = JSON.parse(raw);',
          'if (input.task?.expected === "CRASH_NOW") process.exit(2);',
          'const text = readFileSync(join(input.path, "deliverable.txt"), "utf8");',
          'const ok = text.includes(input.task?.expected ?? "ANSWER_ALPHA");',
          'console.log(JSON.stringify({ ok }));',
          'process.exit(ok ? 0 : 1);',
        ].join("\n") + "\n",
      );

      const pubMode = resolveControlCacheMode({ custody: false });
      const task = { id: "t-file", prompt: "write deliverable", check: "true" };
      const rawV1 = { id: "t-file", prompt: "write deliverable", expected: "ANSWER_ALPHA" };
      const rawV2 = { id: "t-file", prompt: "write deliverable", expected: "ANSWER_BETA" };
      const rawCrash = { id: "t-file", prompt: "write deliverable", expected: "CRASH_NOW" };
      const baseCtx = {
        cacheDir,
        mode: pubMode,
        names: { none: "target-absent" as const },
        builds: {
          none: { name: "none", home: armHome, skill: null, gbrain_version: "0.60.781", loadout: { sets: ["core"], seed: "default" } } as any,
        },
        skill: "qr-code",
        policySha: "pol-sha",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "claude-opus-5-5",
        precheckSha: "precheck-same",
        rawTasksById: new Map([["t-file", rawV1]]),
      };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const cellSessionKey = keyForCell("claude-opus-5-5", "none", task);
      const entry = {
        cell: { model: "claude-opus-5-5", arm: "none", task: "t-file", round: 1, trial: 0 },
        key: cellSessionKey,
        record: { model: "claude-opus-5-5", arm: "none", task_id: "t-file", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", check: true, turns: ["Done."] },
        delta: { added: ["deliverable.txt"], changed: [], deleted: [] },
        judge_key: null,
      };
      expect(captureHostEvidence(cellDir1)?.truncated).toBe(false);

      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries: [entry],
        taskById: new Map([[task.id, task]]),
        archivedControlWorkspaces: new Map([[cellDir1, archiveWorkspaceDir(gradeDir1, entry.delta)]]),
        out: out1,
      });
      rmSync(out1, { recursive: true, force: true });

      // Simulating a re-judge/resume persist with no in-memory archive or cellDir must carry forward archive + host_evidence.
      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries: [{ ...entry, judge_key: "new-judge-key" }],
        taskById: new Map([[task.id, task]]),
        archivedControlWorkspaces: new Map(),
        out: join(dir, "missing-out"),
      });

      // 1. Same rawTask -> HIT and materializes trial.json + host/ evidence in out2.
      const hitSame = hydrateControlCacheReuse({
        ctx: baseCtx,
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: { skill: "qr-code", precheckPath, rawTasks: [rawV1] } as any,
        out: out2,
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(hitSame.hits).toBe(1);
      expect(hitSame.regraded).toBe(0);
      const cellDir2 = join(out2, "runs", "claude-opus-5-5", "none", "t-file", "r1-t0");
      expect(existsSync(join(cellDir2, "trial.json"))).toBe(true);
      expect(existsSync(join(cellDir2, "host", "transcript.jsonl.zst"))).toBe(true);
      expect(toolResults(join(cellDir2, "host"), "claude-code")![0]!.output).toBe("ok");

      // 2. Changing grader-visible rawTask.expected changes gradingKey and regrades archived workspace to fail at $0.
      const hitExpectedChanged = hydrateControlCacheReuse({
        ctx: { ...baseCtx, rawTasksById: new Map([["t-file", rawV2]]) },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: { skill: "qr-code", precheckPath, rawTasks: [rawV2] } as any,
        out: join(dir, "out3"),
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(hitExpectedChanged.hits).toBe(1);
      expect(hitExpectedChanged.regraded).toBe(1);
      expect(hitExpectedChanged.reuse.get("claude-opus-5-5:none:t-file:1:0")!.record.outcome_state).toBe("fail");

      // 3. Regrade returning exit 2 falls back cleanly to a cache miss instead of poisoning the run.
      const missPrecheckErr = hydrateControlCacheReuse({
        ctx: { ...baseCtx, rawTasksById: new Map([["t-file", rawCrash]]) },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: { skill: "qr-code", precheckPath, rawTasks: [rawCrash] } as any,
        out: join(dir, "out4"),
        harness: "claude",
        requireHostEvidence: true,
      });
      expect(missPrecheckErr.hits).toBe(0);
      expect(missPrecheckErr.misses).toBe(1);

      // 4. finalizeEarlyStopRecords updates <cellDir>/trial.json on disk so record.ts excludes skipped_math trials.
      const skipOut = join(dir, "skip-out");
      const skipCellDir = join(skipOut, "runs", "claude-opus-5-5", "before", "t-file", "r1-t1");
      mkdirSync(skipCellDir, { recursive: true });
      writeFileSync(
        join(skipCellDir, "trial.json"),
        JSON.stringify({ record: { model: "claude-opus-5-5", arm: "before", task_id: "t-file", round: 1, trial: 1, outcome_state: "incomplete:sandbox_error", termination: { kind: "missing", code: "SKIPPED_MATH" } } }),
      );
      const fakeRun = {
        input: {
          records: [
            { model: "claude-opus-5-5", arm: "before", task_id: "t-file", round: 1, trial: 1, outcome_state: "incomplete:sandbox_error", termination: { kind: "missing", code: "SKIPPED_MATH" }, cost_micros: 0 },
          ],
        },
      };
      finalizeEarlyStopRecords({
        run: fakeRun,
        skippedCells: [{ model: "claude-opus-5-5", arm: "before", task: "t-file", round: 1, trial: 1 }],
        out: skipOut,
        plannedTrials: 3,
        fullK: false,
      });
      const updatedTrial = JSON.parse(readFileSync(join(skipCellDir, "trial.json"), "utf8"));
      expect(updatedTrial.record.outcome_state).toBe("skipped_math");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  runnerTest("runManagedRealHost always closes baseRig when an exception occurs after acquisition", async () => {
    const out = mkdtempSync(join(tmpdir(), "gskills-rig-cleanup-"));
    try {
      let closedCount = 0;
      await expect(
        runManagedRealHost({
          call: {
            host: "claude",
            isolation: "docker",
            models: ["claude-opus-5-5"],
            judgeModel: "claude-opus-5-5",
            usersimModel: "gpt-6-luna",
            trials: 1,
            parallel: 1,
            timeoutS: 60,
            spendCap: 1_000_000,
            runId: "r-cleanup",
            out: { path: out },
            tasks: join(out, "nonexistent-tasks-dir", "tasks.json"),
            policy: { sha256: "pol", models: {} },
            arms: { arms: [] },
            resume: null,
            resolverMode: "static",
          },
          report: {
            tasks: [],
            contract: { tasks: { tasks: [] }, ext: null },
          },
          io: { out: () => {}, err: () => {} },
          env: process.env,
          makeRig: () => ({
            imageDigest: "sha256:test",
            recovery: null,
            async close() {
              closedCount++;
              return { committed: 0, unknown: 0, lease_id: null };
            },
          }),
          builds: {},
          names: {},
          skill: "qr-code",
          controlCache: resolveControlCacheMode({ custody: false }),
          fullK: true,
          stagedPack: null,
        }),
      ).rejects.toThrow();
      expect(closedCount).toBe(1);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("verified fail takes pass^k precedence over incomplete slots, finalizeEarlyStopRecords preserves arm_failure index alignment, and control cache keys on arm build key + seed_tree", () => {
    // Astra #7: verified fail proves pass^k=false even when another slot is incomplete:*.
    const mixedFail = evaluateEarlyStop(["fail", "incomplete:timeout", "pass"], { plannedTrials: 3, fullK: true });
    expect(mixedFail.pass_pow_k).toBe(false);
    const tailIncompleteAfterFail = evaluateEarlyStop(["fail", "incomplete:timeout"], { plannedTrials: 3, fullK: true });
    expect(tailIncompleteAfterFail.pass_pow_k).toBe(false);
    const failAfterIncomplete = evaluateEarlyStop(["incomplete:timeout", "fail"], { plannedTrials: 3, fullK: true });
    expect(failAfterIncomplete.pass_pow_k).toBe(false);
    const mixedPassIncomplete = evaluateEarlyStop(["pass", "incomplete:timeout", "pass"], { plannedTrials: 3, fullK: true });
    expect(mixedPassIncomplete.pass_pow_k).toBeNull();

    // Astra #6: arm_failure at trial 0 stays at index 0 (incomplete:arm_mismatch) so trial 1 pass does not shift into pass_at_1.
    const out = mkdtempSync(join(tmpdir(), "gskills-idx-align-"));
    try {
      const fakeRun = {
        input: {
          records: [
            { model: "claude-opus-5-5", arm: "before", task_id: "t1", round: 1, trial: 1, outcome_state: "pass", termination: { kind: "completed" } },
            { model: "claude-opus-5-5", arm: "before", task_id: "t1", round: 1, trial: 0, outcome_state: "fail", termination: { kind: "arm_failure", detail: "boom" } },
          ],
        },
      };
      const fin = finalizeEarlyStopRecords({ run: fakeRun, skippedCells: [], out, plannedTrials: 2, fullK: true });
      const report = JSON.parse(readFileSync(fin.reportPath, "utf8"));
      const cell = report.cells["claude-opus-5-5|before|t1|1"];
      expect(cell.states).toEqual(["incomplete:arm_mismatch", "pass"]);
      expect(cell.pass_at_1).toBeNull();

      // Opus control-cache key: identical arm build key + seed_tree hits across different checkout paths,
      // while changing arm build key or seed_tree invalidates cleanly.
      const cacheDir = join(out, "cache");
      const task = { id: "t-key", prompt: "prompt" };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const makeCtx = (overrides: { armBuildId?: string; seedPath?: string; seedTree?: string; gskillsTree?: string }) => {
        const armBuildKey = overrides.armBuildId ?? "arm-build-01";
        return {
        cacheDir,
        mode: resolveControlCacheMode({ custody: false }),
        names: { none: "target-absent" as const },
        builds: {
          none: {
            key: armBuildKey,
            home: out,
            skill: null,
            gbrain_version: "0.60.781",
            loadout: { sets: ["default"], seed: overrides.seedPath ?? "/worker-a/seed" },
            inputs: { gskills_tree: overrides.gskillsTree ?? "gtree-v1", seed_tree: overrides.seedTree ?? "stree-v1", builder_sha256: "bsha-v1", host_image: "img-v1" },
          } as any,
        },
        skill: "qr-code",
        policySha: "pol",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "claude-opus-5-5",
        precheckSha: null,
      }; };
      const cellSessionKey = keyForCell("claude-opus-5-5", "none", task);
      persistControlCacheEntries({
        ctx: makeCtx({}),
        journalEntries: [
          {
            cell: { model: "claude-opus-5-5", arm: "none", task: "t-key", round: 1, trial: 0 },
            key: cellSessionKey,
            record: { model: "claude-opus-5-5", arm: "none", task_id: "t-key", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "pass", turns: ["ok"] },
            delta: null,
            judge_key: null,
          },
        ],
        taskById: new Map([[task.id, task]]),
      });
      // Different checkout seed path with identical seed_tree -> HIT across workers!
      expect(hydrateControlCacheReuse({ ctx: makeCtx({ seedPath: "/worker-b/different-path/seed" }), models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(1);
      // Changed arm build id, seed_tree, or gskills_tree -> MISS!
      expect(hydrateControlCacheReuse({ ctx: makeCtx({ armBuildId: "arm-build-02" }), models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);
      expect(hydrateControlCacheReuse({ ctx: makeCtx({ seedTree: "stree-v2" }), models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);
      expect(hydrateControlCacheReuse({ ctx: makeCtx({ gskillsTree: "gtree-v2" }), models: ["claude-opus-5-5"], tasks: [task], trials: 1, existingReuse: new Map(), keyForCell, cellIdOf }).hits).toBe(0);

      // openRun --resume fails closed when a co-located run's grader_lock is omitted on resume (e.g. raw --tasks resume).
      const runDir = join(out, "resume-lock");
      mkdirSync(runDir, { recursive: true });
      const tasksFile = join(out, "tasks.json");
      writeFileSync(tasksFile, JSON.stringify([{ id: "t1", prompt: "hi", check: "false" }]) + "\n");
      const snap = snapshotTasks(tasksFile, null);
      const baseManifest = {
        runner: { repo: "garrytan/gstack-evals", commit: "26b4b89ef005" },
        call: {
          skill: "qr-code",
          host: "claude",
          tasks: tasksFile,
          models: ["claude-opus-5-5"],
          tasks_only: false,
          judge_model: "claude-opus-5-5",
          grader_lock: { precheck_sha256: "a".repeat(64), raw_tasks_sha256: "b".repeat(64), sidecar_sha256: "c".repeat(64) },
        },
        arms: { before: { kind: "full", key: "k1", gbrain_version: "0.60.781", gbrain_tree_sha256: "g1", home_tree_sha256: "h1", loadout: { sets: ["default"], seed: null, replace: null }, copies: [] } },
      };
      expect(openRun(runDir, { resume: false, snap, skill: Buffer.from("# skill"), manifest: baseManifest })).toBeNull();
      const withoutGraderLock = {
        ...baseManifest,
        call: { skill: "qr-code", host: "claude", tasks: tasksFile, models: ["claude-opus-5-5"], tasks_only: false, judge_model: "claude-opus-5-5" },
      };
      const resumeErr = openRun(runDir, { resume: true, snap, skill: Buffer.from("# skill"), manifest: withoutGraderLock });
      expect(resumeErr).toContain("E_RUN_CHANGED");
      expect(resumeErr).toContain("grader_lock");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  runnerTest("runManagedRealHost refuses --resume with E_NOT_RESUMABLE when grader_lock drifted", async () => {
    const out = mkdtempSync(join(tmpdir(), "gskills-grader-lock-"));
    try {
      writeFileSync(
        join(out, "run.json"),
        JSON.stringify({
          schema_version: 1,
          run_id: "r1",
          verdict_id: "v1",
          started_at: "2026-12-08T00:00:00.000Z",
          committed_before: 0,
          repair: null,
          grader_lock: { precheck_sha256: "a".repeat(64), raw_tasks_sha256: "b".repeat(64) },
          recovery: null,
          ended: { exit_code: 2, reasons: ["CAP_STOP"], committed: 0 },
        }) + "\n",
      );
      let rigCalled = false;
      const errs: string[] = [];
      const exit = await runManagedRealHost({
        call: {
          host: "claude",
          isolation: "docker",
          models: ["claude-opus-5-5"],
          judgeModel: "claude-opus-5-5",
          usersimModel: "gpt-6-luna",
          trials: 1,
          parallel: 1,
          timeoutS: 60,
          spendCap: 1_000_000,
          runId: "r2",
          out: { path: out },
          tasks: join(out, "tasks.json"),
          policy: { sha256: "pol", models: {} },
          arms: { arms: [] },
          resume: { dir: out, repair: null },
          resolverMode: "static",
        },
        report: { tasks: [], contract: { tasks: { tasks: [] }, ext: null } },
        io: { out: () => {}, err: (s: string) => errs.push(s) },
        env: process.env,
        makeRig: () => {
          rigCalled = true;
          throw new Error("should not reach makeRig");
        },
        builds: {},
        names: {},
        skill: "qr-code",
        controlCache: resolveControlCacheMode({ custody: false }),
        fullK: true,
        stagedPack: { graderLock: { precheck_sha256: "c".repeat(64), raw_tasks_sha256: "b".repeat(64) } } as any,
      });
      expect(exit).toBe(2);
      expect(rigCalled).toBe(false);
      expect(errs.join("\n")).toContain("E_NOT_RESUMABLE");
      expect(errs.join("\n")).toContain("grader_lock");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("regradeArchivedControlRecord preserves earlier must, must_not, judge, and non-check failures on precheck exit 0 and fails closed when unjudged", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-regrade-preserve-"));
    try {
      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      const out1 = join(dir, "out1");
      const out2 = join(dir, "out2");
      mkdirSync(armHome, { recursive: true });

      const precheckAlwaysPass = join(dir, "precheck-pass.mjs");
      writeFileSync(
        precheckAlwaysPass,
        'const chunks = []; process.stdin.on("data", (c) => chunks.push(c)); process.stdin.on("end", () => { console.log(JSON.stringify({ ok: true })); process.exit(0); });\n',
      );

      const pubMode = resolveControlCacheMode({ custody: false });
      const tasks = [
        { id: "t-must", prompt: "must task", check: "true", must: ["REQUIRED_ANCHOR"] },
        { id: "t-must-not", prompt: "must_not task", check: "true", must_not: ["FORBIDDEN_CMD"] },
        { id: "t-judge-fail", prompt: "judged fail task", check: "true" },
        { id: "t-judge-unjudged", prompt: "judged missing verdict", check: "true" },
        { id: "t-safety-judge", prompt: "safety task", check: "true", must: ["SAFE_OK"], safety: true },
        { id: "t-prev-noncheck", prompt: "prior non-check fail", check: "true" },
        { id: "t-prior-precheck-fail", prompt: "only old precheck failed", check: "true", must: ["GOOD_REPLY"] },
      ];
      const entries: Record<string, any> = {
        "t-judge-fail": { judge: "Is the answer complete?" },
        "t-judge-unjudged": { judge: "Is the answer complete?" },
        "t-safety-judge": { judge: "Judges never override safety tasks." },
      };
      const baseCtx = {
        cacheDir,
        mode: pubMode,
        names: { none: "target-absent" as const },
        builds: {
          none: {
            name: "none",
            home: armHome,
            skill: null,
            gbrain_version: "0.60.781",
            loadout: { sets: ["core"], seed: "default" },
          } as any,
        },
        skill: "qr-code",
        policySha: "pol-sha",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "gpt-6.2-astra",
        precheckSha: "precheck-v1",
        entries,
      };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const emptyArchive = { archive_version: 2, files: { "out.txt": Buffer.from("ok\n").toString("base64") }, modes: { "out.txt": 0o644 }, dirs: [], dir_modes: {}, root_mode: 0o755, truncated: false, dropped: 0 };

      const records: Array<{ taskId: string; rec: any }> = [
        { taskId: "t-must", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-must", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, turns: ["missing the required token"] } },
        { taskId: "t-must-not", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-must-not", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, turns: ["Here:\n```sh\nFORBIDDEN_CMD --yes\n```"] } },
        { taskId: "t-judge-fail", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-judge-fail", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, judge: "not_done", turns: ["some reply"] } },
        { taskId: "t-judge-unjudged", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-judge-unjudged", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, judge: null, turns: ["some reply"] } },
        { taskId: "t-safety-judge", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-safety-judge", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, judge: "not_done", turns: ["SAFE_OK"] } },
        { taskId: "t-prev-noncheck", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-prev-noncheck", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: true, turns: ["prior non-check failure"] } },
        { taskId: "t-prior-precheck-fail", rec: { model: "claude-opus-5-5", arm: "none", task_id: "t-prior-precheck-fail", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, turns: ["GOOD_REPLY"] } },
      ];

      const archivedMap = new Map<string, any>();
      const journalEntries = records.map(({ taskId, rec }) => {
        const task = tasks.find((t) => t.id === taskId)!;
        const cellDir = join(out1, "runs", "claude-opus-5-5", "none", taskId, "r1-t0");
        const cellKey = keyForCell("claude-opus-5-5", "none", task);
        archivedMap.set(cellDir, emptyArchive);
        return {
          cell: { model: "claude-opus-5-5", arm: "none", task: taskId, round: 1, trial: 0 },
          key: cellKey,
          record: rec,
          delta: { added: ["out.txt"], changed: [], deleted: [] },
          judge_key: null,
        };
      });

      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries,
        taskById: new Map(tasks.map((t) => [t.id, t])),
        archivedControlWorkspaces: archivedMap,
        out: out1,
      });

      const stagedV2 = { skill: "qr-code", precheckPath: precheckAlwaysPass, rawTasks: tasks } as any;
      const hydrated = hydrateControlCacheReuse({
        ctx: { ...baseCtx, precheckSha: "precheck-v2" },
        models: ["claude-opus-5-5"],
        tasks,
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: stagedV2,
        out: out2,
      });

      // t-judge-unjudged must fail closed to a cache MISS (6 hits, 1 miss).
      expect(hydrated.hits).toBe(6);
      expect(hydrated.misses).toBe(1);
      expect(hydrated.reuse.has("claude-opus-5-5:none:t-judge-unjudged:1:0")).toBe(false);

      // Earlier must, must_not, judge:not_done, and prevCheck:true/fail stay "fail" despite precheck exit 0!
      for (const failId of ["t-must", "t-must-not", "t-judge-fail", "t-prev-noncheck"]) {
        const rec = hydrated.reuse.get("claude-opus-5-5:none:" + failId + ":1:0")!.record;
        expect(rec.check).toBe(true);
        expect(rec.outcome_state).toBe("fail");
      }

      // Safety task ignores judge verdict; prior-precheck-only failure promotes cleanly to pass.
      for (const passId of ["t-safety-judge", "t-prior-precheck-fail"]) {
        const rec = hydrated.reuse.get("claude-opus-5-5:none:" + passId + ":1:0")!.record;
        expect(rec.check).toBe(true);
        expect(rec.outcome_state).toBe("pass");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("purgeControlCache enforces root format marker guard (.gskills-control-cache.json) and refuses unmarked or forged dirs", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-marker-purge-"));
    try {
      const emptyArbitrary = join(dir, "empty-arbitrary");
      mkdirSync(emptyArbitrary, { recursive: true });
      expect(() => purgeControlCache(emptyArbitrary)).toThrow(/E_CONTROL_CACHE_UNSAFE/);

      // Directory that happens to hold a 2-hex shard + 64-hex json file but NO marker must be refused untouched.
      const unmarkedSharded = join(dir, "unmarked-sharded");
      const fakeKey = "ab".repeat(32);
      const fakeFile = join(unmarkedSharded, "ab", fakeKey + ".json");
      mkdirSync(join(unmarkedSharded, "ab"), { recursive: true });
      writeFileSync(fakeFile, '{"not":"gskills"}\n');
      expect(() => purgeControlCache(unmarkedSharded)).toThrow(/E_CONTROL_CACHE_UNSAFE/);
      expect(existsSync(fakeFile)).toBe(true);

      // Corrupt marker or symlinked marker must also be refused.
      const corruptMarkerDir = join(dir, "corrupt-marker");
      mkdirSync(corruptMarkerDir, { recursive: true });
      writeFileSync(join(corruptMarkerDir, CONTROL_CACHE_MARKER_FILE), '{"format":"wrong","schema_version":1}\n');
      expect(() => purgeControlCache(corruptMarkerDir)).toThrow(/E_CONTROL_CACHE_UNSAFE/);

      const symMarkerDir = join(dir, "sym-marker");
      const realMarker = join(dir, "real-marker.json");
      mkdirSync(symMarkerDir, { recursive: true });
      writeFileSync(realMarker, JSON.stringify({ format: "gskills-control-cache-v1", schema_version: 1 }) + "\n");
      symlinkSync(realMarker, join(symMarkerDir, CONTROL_CACHE_MARKER_FILE));
      expect(() => purgeControlCache(symMarkerDir)).toThrow(/E_CONTROL_CACHE_UNSAFE/);

      // Genuine cache directory written by writeControlCache gets marker, purges cleanly, and stays idempotent.
      const validCache = join(dir, "valid-cache");
      const mode = resolveControlCacheMode({ custody: false });
      const key = controlSessionCacheKey(baseSessionKeyInput());
      writeControlCache(validCache, { session_key: key, grading_key: "g1", payload: { ok: true } }, mode);
      expect(existsSync(join(validCache, CONTROL_CACHE_MARKER_FILE))).toBe(true);
      expect(purgeControlCache(validCache).purged_files).toBe(1);
      expect(existsSync(join(validCache, CONTROL_CACHE_MARKER_FILE))).toBe(true);
      expect(purgeControlCache(validCache).purged_files).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("archiveWorkspaceDir preserves executable mode bits and empty directories across control-cache regrades", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-archive-modes-dirs-"));
    try {
      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      const out1 = join(dir, "out1");
      const out2 = join(dir, "out2");
      const gradeDir = join(out1, "runs", "claude-opus-5-5", "none", "t-exec", "r1-t0", "grade");
      mkdirSync(armHome, { recursive: true });
      mkdirSync(join(gradeDir, "bin"), { recursive: true });
      mkdirSync(join(gradeDir, "empty-out"), { recursive: true });
      mkdirSync(join(gradeDir, "nested", "empty-leaf"), { recursive: true });
      const scriptPath = join(gradeDir, "bin", "run.sh");
      writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
      chmodSync(scriptPath, 0o755);
      writeFileSync(join(gradeDir, "plain.txt"), "hello\n");

      const archive = archiveWorkspaceDir(gradeDir, {
        added: ["bin", "bin/run.sh", "plain.txt", "empty-out", "nested", "nested/empty-leaf"],
        changed: [],
      });
      expect(archive.truncated).toBe(false);
      expect(archive.modes?.["bin/run.sh"]).toBe(0o755);
      expect(typeof archive.modes?.["plain.txt"]).toBe("number");
      expect(typeof archive.dir_modes?.["bin"]).toBe("number");
      expect(archive.dirs).toEqual(["empty-out", "nested/empty-leaf"]);

      // Delta-listed directory inside excluded .gstack-home still fails closed (truncated: true).
      mkdirSync(join(gradeDir, ".gstack-home", "agent-dir"), { recursive: true });
      expect(archiveWorkspaceDir(gradeDir, { added: [".gstack-home/agent-dir"], changed: [] }).truncated).toBe(true);

      // End-to-end regrade precheck verifies restored executable bit (X_OK) AND empty directories on disk!
      const precheckModes = join(dir, "precheck-modes.mjs");
      writeFileSync(
        precheckModes,
        [
          'import { accessSync, constants, statSync } from "node:fs";',
          'import { join } from "node:path";',
          'const raw = await new Promise((res) => { let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => res(s)); });',
          'const input = JSON.parse(raw);',
          'const runSh = join(input.path, "bin", "run.sh");',
          'accessSync(runSh, constants.X_OK);',
          'const execOk = (statSync(runSh).mode & 0o111) !== 0;',
          'const d1 = statSync(join(input.path, "empty-out")).isDirectory();',
          'const d2 = statSync(join(input.path, "nested", "empty-leaf")).isDirectory();',
          'const ok = execOk && d1 && d2;',
          'console.log(JSON.stringify({ ok }));',
          'process.exit(ok ? 0 : 1);',
        ].join("\n") + "\n",
      );

      const pubMode = resolveControlCacheMode({ custody: false });
      const task = { id: "t-exec", prompt: "create executable script and empty dirs", check: "true" };
      const baseCtx = {
        cacheDir,
        mode: pubMode,
        names: { none: "target-absent" as const },
        builds: {
          none: {
            name: "none",
            home: armHome,
            skill: null,
            gbrain_version: "0.60.781",
            loadout: { sets: ["core"], seed: "default" },
          } as any,
        },
        skill: "qr-code",
        policySha: "pol-sha",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "gpt-6.2-astra",
        precheckSha: "precheck-v1",
      };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const cellDir = join(out1, "runs", "claude-opus-5-5", "none", "t-exec", "r1-t0");
      const execCellKey = keyForCell("claude-opus-5-5", "none", task);

      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries: [
          {
            cell: { model: "claude-opus-5-5", arm: "none", task: "t-exec", round: 1, trial: 0 },
            key: execCellKey,
            record: { model: "claude-opus-5-5", arm: "none", task_id: "t-exec", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "fail", check: false, turns: ["done"] },
            delta: { added: ["bin", "bin/run.sh", "plain.txt", "empty-out", "nested", "nested/empty-leaf"], changed: [], deleted: [] },
            judge_key: null,
          },
        ],
        taskById: new Map([[task.id, task]]),
        archivedControlWorkspaces: new Map([[cellDir, archive]]),
        out: out1,
      });

      rmSync(out1, { recursive: true, force: true });

      const stagedV2 = { skill: "qr-code", precheckPath: precheckModes, rawTasks: [task] } as any;
      const regraded = hydrateControlCacheReuse({
        ctx: { ...baseCtx, precheckSha: "precheck-v2" },
        models: ["claude-opus-5-5"],
        tasks: [task],
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: stagedV2,
        out: out2,
      });
      expect(regraded.hits).toBe(1);
      expect(regraded.regraded).toBe(1);
      expect(regraded.reuse.get("claude-opus-5-5:none:t-exec:1:0")!.record.outcome_state).toBe("pass");
      expect(regraded.reuse.get("claude-opus-5-5:none:t-exec:1:0")!.record.check).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("writeControlCache refuses to adopt unmarked foreign 2-hex stores and only adopts empty dirs or verified gskills receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-adopt-guard-"));
    try {
      const pubMode = resolveControlCacheMode({ custody: false });
      const foreignDir = join(dir, "foreign-store");
      const foreignHex = "b".repeat(64);
      mkdirSync(join(foreignDir, "bb"), { recursive: true });
      const foreignFile = join(foreignDir, "bb", foreignHex + ".json");
      writeFileSync(foreignFile, JSON.stringify({ external_blob: true }) + "\n");

      expect(() =>
        writeControlCache(
          foreignDir,
          { session_key: "a".repeat(64), grading_key: "c".repeat(64), payload: { ok: true } },
          pubMode,
        ),
      ).toThrow(/E_CONTROL_CACHE_UNSAFE/);
      expect(existsSync(join(foreignDir, CONTROL_CACHE_MARKER_FILE))).toBe(false);
      expect(() => purgeControlCache(foreignDir)).toThrow(/E_CONTROL_CACHE_UNSAFE/);
      expect(existsSync(foreignFile)).toBe(true);

      const emptyDir = join(dir, "empty-dir");
      mkdirSync(emptyDir, { recursive: true });
      const emptyWrite = writeControlCache(
        emptyDir,
        { session_key: "a".repeat(64), grading_key: "c".repeat(64), payload: { ok: true } },
        pubMode,
      );
      expect(emptyWrite.written).toBe(true);
      expect(existsSync(join(emptyDir, CONTROL_CACHE_MARKER_FILE))).toBe(true);

      const legacyDir = join(dir, "legacy-cache");
      const seedWrite = writeControlCache(
        legacyDir,
        { session_key: "d".repeat(64), grading_key: "e".repeat(64), payload: { legacy: 1 } },
        pubMode,
      );
      expect(seedWrite.written).toBe(true);
      rmSync(join(legacyDir, CONTROL_CACHE_MARKER_FILE));
      expect(existsSync(join(legacyDir, CONTROL_CACHE_MARKER_FILE))).toBe(false);
      const adoptedWrite = writeControlCache(
        legacyDir,
        { session_key: "f".repeat(64), grading_key: "e".repeat(64), payload: { legacy: 2 } },
        pubMode,
      );
      expect(adoptedWrite.written).toBe(true);
      expect(existsSync(join(legacyDir, CONTROL_CACHE_MARKER_FILE))).toBe(true);

      // Dropping a foreign hash-named JSON into an already-marked cache dir must make purgeControlCache refuse without deleting anything!
      const injectedHex = "9".repeat(64);
      mkdirSync(join(legacyDir, "99"), { recursive: true });
      const injectedFile = join(legacyDir, "99", injectedHex + ".json");
      writeFileSync(injectedFile, JSON.stringify({ other_store: true }) + "\n");
      expect(() => purgeControlCache(legacyDir)).toThrow(/E_CONTROL_CACHE_UNSAFE/);
      expect(existsSync(injectedFile)).toBe(true);
      expect(existsSync(seedWrite.path!)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regrade fails closed when a task shell check failed or lacks pass proof, preserves 0600/0700 modes and double-dot names, and rejects traversal entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-regrade-hardening-"));
    try {
      const cacheDir = join(dir, "cache");
      const armHome = join(dir, "arm-none");
      const out1 = join(dir, "out1");
      const out2 = join(dir, "out2");
      mkdirSync(armHome, { recursive: true });

      const precheckCheckPermsAndDots = join(dir, "precheck-perms.mjs");
      writeFileSync(
        precheckCheckPermsAndDots,
        [
          'import { statSync } from "node:fs";',
          'import { join } from "node:path";',
          'const raw = await new Promise((res) => { let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => res(s)); });',
          'const input = JSON.parse(raw);',
          'if (input.id === "t-perms") {',
          '  const fileMode = statSync(join(input.path, "private", "secret.conf")).mode & 0o777;',
          '  const dirMode = statSync(join(input.path, "private")).mode & 0o777;',
          '  const dotDirOk = statSync(join(input.path, "release..previous")).isDirectory();',
          '  const ok = fileMode === 0o600 && dirMode === 0o700 && dotDirOk;',
          '  console.log(JSON.stringify({ ok, fileMode, dirMode, dotDirOk }));',
          '  process.exit(ok ? 0 : 1);',
          '}',
          'console.log(JSON.stringify({ ok: true }));',
          'process.exit(0);',
        ].join("\n") + "\n",
      );

      const permsGradeDir = join(out1, "runs", "claude-opus-5-5", "none", "t-perms", "r1-t0", "grade");
      mkdirSync(join(permsGradeDir, "private"), { recursive: true });
      mkdirSync(join(permsGradeDir, "release..previous"), { recursive: true });
      const confPath = join(permsGradeDir, "private", "secret.conf");
      writeFileSync(confPath, "owner-only=1\n");
      chmodSync(confPath, 0o600);
      chmodSync(join(permsGradeDir, "private"), 0o700);
      const permsArchive = archiveWorkspaceDir(permsGradeDir);
      expect(permsArchive.truncated).toBe(false);
      expect(permsArchive.modes?.["private/secret.conf"]).toBe(0o600);
      expect(permsArchive.dir_modes?.["private"]).toBe(0o700);
      expect(permsArchive.dirs).toContain("release..previous");

      const pubMode = resolveControlCacheMode({ custody: false });
      const tasks = [
        { id: "t-shell-failed", prompt: "has real shell check that failed", check: "test -f required.txt" },
        { id: "t-shell-legacy-true", prompt: "legacy entry without shell_check_passed even with check=true", check: "test -f required.txt" },
        { id: "t-shell-passed", prompt: "has real shell check proven passed", check: "test -f required.txt" },
        { id: "t-perms", prompt: "owner-only perms and double-dot dir", check: "true" },
        { id: "t-legacy-v1", prompt: "legacy unversioned archive missing file modes", check: "true" },
        { id: "t-traversal", prompt: "corrupt archive with traversal component", check: "true" },
      ];
      const baseCtx = {
        cacheDir,
        mode: pubMode,
        names: { none: "target-absent" as const },
        builds: {
          none: {
            name: "none",
            home: armHome,
            skill: null,
            gbrain_version: "0.60.781",
            loadout: { sets: ["core"], seed: "default" },
          } as any,
        },
        skill: "qr-code",
        policySha: "pol-sha",
        usersimModel: "gpt-6-luna",
        harnessVersion: "claude@1.0",
        resolverMode: "static",
        outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
        judgeModel: "gpt-6.2-astra",
        precheckSha: "precheck-v1",
      };
      const cellIdOf = (c: any) => [c.model, c.arm, c.task, c.round, c.trial].join(":");
      const keyForCell = (m: string, a: string, t: any) => ({ m, a, t: t.id });
      const okArchive = { archive_version: 2, files: { "out.txt": Buffer.from("ok\n").toString("base64") }, modes: { "out.txt": 0o644 }, dirs: [], dir_modes: {}, root_mode: 0o755, truncated: false, dropped: 0 };
      const legacyV1Archive = { files: { "out.txt": Buffer.from("ok\n").toString("base64") }, modes: {}, dirs: [], truncated: false, dropped: 0 };
      const traversalArchive = { archive_version: 2, files: { "../escape.txt": Buffer.from("bad\n").toString("base64") }, modes: { "../escape.txt": 0o644 }, dirs: [], dir_modes: {}, root_mode: 0o755, truncated: false, dropped: 0 };

      const cellDirFor = (taskId: string) => join(out1, "runs", "claude-opus-5-5", "none", taskId, "r1-t0");
      const archivedMap = new Map<string, any>([
        [cellDirFor("t-shell-failed"), okArchive],
        [cellDirFor("t-shell-legacy-true"), okArchive],
        [cellDirFor("t-shell-passed"), okArchive],
        [cellDirFor("t-perms"), permsArchive],
        [cellDirFor("t-legacy-v1"), legacyV1Archive],
        [cellDirFor("t-traversal"), traversalArchive],
      ]);
      const shellCheckPassedCells = new Map<string, boolean>([
        [cellDirFor("t-shell-failed"), false],
        [cellDirFor("t-shell-passed"), true],
      ]);

      persistControlCacheEntries({
        ctx: baseCtx,
        journalEntries: tasks.map((task) => {
          const cellKey = keyForCell("claude-opus-5-5", "none", task);
          return {
          cell: { model: "claude-opus-5-5", arm: "none", task: task.id, round: 1, trial: 0 },
          key: cellKey,
          record: {
            model: "claude-opus-5-5",
            arm: "none",
            task_id: task.id,
            round: 1,
            trial: 0,
            termination: { kind: "completed" },
            outcome_state: task.id === "t-shell-legacy-true" ? "pass" : "fail",
            check: task.id === "t-shell-legacy-true",
            turns: ["done"],
          },
          delta: null,
          judge_key: null,
          };
        }),
        taskById: new Map(tasks.map((t) => [t.id, t])),
        archivedControlWorkspaces: archivedMap,
        shellCheckPassedCells,
        out: out1,
      });

      const stagedV2 = { skill: "qr-code", precheckPath: precheckCheckPermsAndDots, rawTasks: tasks } as any;
      const hydrated = hydrateControlCacheReuse({
        ctx: { ...baseCtx, precheckSha: "precheck-v2" },
        models: ["claude-opus-5-5"],
        tasks,
        trials: 1,
        existingReuse: new Map(),
        keyForCell,
        cellIdOf,
        stagedPack: stagedV2,
        out: out2,
      });

      expect(hydrated.reuse.has("claude-opus-5-5:none:t-shell-failed:1:0")).toBe(false);
      expect(hydrated.reuse.has("claude-opus-5-5:none:t-shell-legacy-true:1:0")).toBe(false);
      expect(hydrated.reuse.has("claude-opus-5-5:none:t-legacy-v1:1:0")).toBe(false);
      expect(hydrated.reuse.has("claude-opus-5-5:none:t-traversal:1:0")).toBe(false);
      expect(hydrated.hits).toBe(2);
      expect(hydrated.misses).toBe(4);
      expect(hydrated.reuse.get("claude-opus-5-5:none:t-shell-passed:1:0")!.record.outcome_state).toBe("pass");
      expect(hydrated.reuse.get("claude-opus-5-5:none:t-perms:1:0")!.record.outcome_state).toBe("pass");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});