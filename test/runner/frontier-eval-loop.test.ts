import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { applyReasoningGuardsToRunnerArgs, main, normalizeRunnerModelFlags, splitArgs } from "../../runner/src/cli.ts";
import {
  applyPublicPrecheckGrading,
  finalizeRunVerdictFiles,
  hydrateControlCacheReuse,
  loadResumedCooldownState,
  materializeCachedCellEvidence,
  persistControlCacheEntries,
  runManagedRealHost,
  wrapRigForDeliverableArchiving,
  wrapRigForEarlyStop,
} from "../../runner/src/host-exec.ts";
import { checkSkillEvals, loadPublicEvalPack, stagePublicEvalPack } from "../../runner/src/co-located.ts";
import {
  ANTHROPIC_CACHE_COOLDOWN_SECONDS,
  ANTHROPIC_CACHE_TTL_SECONDS,
  AnthropicCacheCooldownTracker,
  GEMINI_4_REASONING_MAX_OUTPUT_TOKENS,
  INVOCATION_BUCKETS,
  REASONING_MIN_TIMEOUT_MS,
  captureTrialEnvelope,
  checkAnthropicCacheTtlGuard,
  classifyTrialFailure,
  detectEmpty200OrThinkingCap,
  fingerprintApiKey,
  hashPromptPrefix,
  isReasoningModel,
  planInterleavedPairedSchedule,
  readPlainOrZstd,
  resolveReasoningModelGuards,
  resolveTaskTriggerSpec,
  validateTaskFrontierFields,
} from "../../runner/src/frontier.ts";
import { NEON_DEFAULT_OUTPUT_CAPS } from "../../runner/src/policy.ts";
import { buildRecord, classify, openRun, snapshotTasks, type SessionRecord } from "../../runner/src/record.ts";
import {
  aggregateScorecards,
  archiveTrialDeliverables,
  auditRunTranscripts,
  buildTrialScorecard,
  computeRegressiveFlips,
  decodeHostCalls,
  extractVerificationCheckpoints,
  finalizeSettledTrialVerdict,
  formatTranscriptAuditReport,
  hashGraderTree,
  isRealShellCheck,
  isSkillActivatedByCalls,
  regradeRunDir,
  runFrontierSelftest,
  stageDeliverablesForVerifier,
  verifyTrialArtifacts,
  writeTrialVerdictFiles,
} from "../../runner/src/verifier.ts";

const temps: string[] = [];
function mkTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length > 0) {
    const d = temps.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function writeStrictGrader(dir: string, filename = "precheck.mjs"): string {
  const p = join(dir, filename);
  const lines = [
    "#!/usr/bin/env node",
    'import { existsSync, readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const [mode, arg] = process.argv.slice(2);',
    'if (mode === "static") {',
    '  const skillDir = arg || "";',
    '  const txt = existsSync(join(skillDir, "SKILL.md")) ? readFileSync(join(skillDir, "SKILL.md"), "utf8") : "";',
    '  const ok = txt.includes("name:") && txt.includes("description:");',
    '  console.log(JSON.stringify({ ok, code: ok ? "OK" : "E_PRECHECK_ASSERT", outcome_state: ok ? "pass" : "fail", skill: "demo-skill", task_id: null, mode: "static", assertion: "frontmatter", message: ok ? "frontmatter ok" : "missing frontmatter", fix: ok ? null : "add frontmatter" }));',
    '  process.exit(ok ? 0 : 1);',
    "}",
    'const payload = JSON.parse(readFileSync(0, "utf8") || "{}");',
    'const work = payload.path || "";',
    'const outPath = work ? join(work, "out", "report.json") : "";',
    'const exists = Boolean(outPath && existsSync(outPath));',
    'let parsed = null;',
    'try { if (exists) parsed = JSON.parse(readFileSync(outPath, "utf8")); } catch {}',
    'const hasStatus = parsed?.status === "ok";',
    'const hasCount = typeof parsed?.count === "number" && parsed.count >= 2;',
    'const checks = [',
    '  { id: "report_exists", passed: exists, measured: exists, limit: true, message: exists ? "report exists" : "missing out/report.json" },',
    '  { id: "status_ok", passed: hasStatus, measured: parsed?.status ?? null, limit: "ok", message: hasStatus ? "status ok" : "expected status ok" },',
    '  { id: "count_min_2", passed: hasCount, measured: parsed?.count ?? null, limit: ">=2", message: hasCount ? "count >= 2" : "expected count >= 2" },',
    "];",
    'const passed = checks.every((c) => c.passed);',
    'const score = checks.filter((c) => c.passed).length / checks.length;',
    'const firstFail = checks.find((c) => !c.passed);',
    'console.log(JSON.stringify({',
    '  ok: passed,',
    '  code: passed ? "OK" : "E_PRECHECK_ASSERT",',
    '  outcome_state: passed ? "pass" : "fail",',
    '  skill: "demo-skill",',
    '  task_id: payload.id ?? null,',
    '  mode: "grade",',
    '  assertion: firstFail?.id ?? "all_checks",',
    '  message: passed ? "all checks passed" : (firstFail?.message ?? "failed"),',
    '  fix: passed ? null : "fix report.json",',
    '  build_ok: exists && parsed !== null,',
    '  submission_exists: exists,',
    '  overall_score: score,',
    '  checks,',
    "}));",
    "process.exit(passed ? 0 : 1);",
  ];
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
}

describe("frontier eval-loop (a): separate artifact-only verifier boundary & multi-channel reward/grading", () => {
  test("stages only declared deliverables, strips symlinks/traversal/grader/transcript/forged files, and emits multi-channel reward.json + grading.json", async () => {
    const root = mkTemp("gskills-verifier-a-");
    const agentWork = join(root, "agent-work");
    const secretOutside = join(root, "outside-secret.txt");
    writeFileSync(secretOutside, "TOP_SECRET_VALUE");

    mkdirSync(join(agentWork, "out"), { recursive: true });
    mkdirSync(join(agentWork, ".git"), { recursive: true });
    mkdirSync(join(agentWork, "tests"), { recursive: true });
    writeFileSync(join(agentWork, "out", "report.json"), JSON.stringify({ status: "ok", count: 3 }));
    writeFileSync(join(agentWork, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(agentWork, "tests", "fake.test.ts"), "export const cheat = true;");
    writeFileSync(join(agentWork, "transcript.ndjson"), '{"type":"assistant"}\n');
    writeFileSync(join(agentWork, "reward.json"), JSON.stringify({ reward: 1, pass: true }));
    symlinkSync(secretOutside, join(agentWork, "out", "leak.txt"));

    const stagedDeclared = stageDeliverablesForVerifier(agentWork, [
      "out/report.json",
      "out/leak.txt",
      "../outside-secret.txt",
      "tests/fake.test.ts",
      "reward.json",
    ]);
    try {
      expect(stagedDeclared.mode).toBe("declared_only");
      expect(stagedDeclared.copied).toEqual(["out/report.json"]);
      expect(stagedDeclared.excluded).toContain("out/leak.txt");
      expect(stagedDeclared.excluded).toContain("../outside-secret.txt");
      expect(stagedDeclared.excluded).toContain("tests/fake.test.ts");
      expect(stagedDeclared.excluded).toContain("reward.json");
      expect(existsSync(join(stagedDeclared.verifierDir, "out", "report.json"))).toBe(true);
      expect(existsSync(join(stagedDeclared.verifierDir, "out", "leak.txt"))).toBe(false);
      expect(existsSync(join(stagedDeclared.verifierDir, "reward.json"))).toBe(false);
    } finally {
      stagedDeclared.cleanup();
    }

    const stagedFiltered = stageDeliverablesForVerifier(agentWork, null);
    try {
      expect(stagedFiltered.mode).toBe("workspace_filtered");
      expect(stagedFiltered.copied).toEqual(["out/report.json"]);
      expect(existsSync(join(stagedFiltered.verifierDir, ".git"))).toBe(false);
      expect(existsSync(join(stagedFiltered.verifierDir, "tests"))).toBe(false);
      expect(existsSync(join(stagedFiltered.verifierDir, "transcript.ndjson"))).toBe(false);
      expect(existsSync(join(stagedFiltered.verifierDir, "reward.json"))).toBe(false);
      expect(existsSync(join(stagedFiltered.verifierDir, "out", "leak.txt"))).toBe(false);
    } finally {
      stagedFiltered.cleanup();
    }

    const graderPath = writeStrictGrader(root);
    const verified = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: {
        id: "t01-gold",
        prompt: "Generate out/report.json",
        invocation_bucket: "explicit",
        should_trigger: true,
        deliverables: ["out/report.json"],
        protected_paths: ["config/locked.json"],
      },
      reply: "Generated out/report.json with status ok and count 3.",
      sourceDir: agentWork,
      precheckPath: graderPath,
      delta: { changed: ["out/report.json"], added: [], deleted: [] },
      skillLoaded: true,
      skillActivated: true,
      arm: "full",
      model: "claude-opus-5-5",
      traceDir: join(root, "traces"),
    });

    expect(verified.reward.pass).toBe(true);
    expect(verified.reward.reward).toBe(1);
    expect(verified.reward.submission_exists).toBe(true);
    expect(verified.reward.build_ok).toBe(true);
    expect(verified.reward.checks_passed).toBe(verified.reward.checks_total);
    expect(verified.reward.overall_score).toBe(1);
    expect(verified.reward.infra_error).toBeNull();
    expect(verified.reward.model_failure).toBe(false);
    expect(verified.grading.verifier_boundary).toBe("separate_artifact_only");
    expect(verified.grading.grader_files_excluded).toBe(true);
    expect(verified.grading.deliverables_copied).toEqual(["out/report.json"]);
    expect(verified.grading.scorecard.style_hygiene.clean).toBe(true);

    const cellDir = join(root, "cell-gold");
    writeTrialVerdictFiles(cellDir, verified);
    const rewardDisk = JSON.parse(readFileSync(join(cellDir, "reward.json"), "utf8"));
    const gradingDisk = JSON.parse(readFileSync(join(cellDir, "grading.json"), "utf8"));
    expect(rewardDisk).toMatchObject({
      reward: 1,
      pass: true,
      submission_exists: true,
      build_ok: true,
      overall_score: 1,
    });
    expect(gradingDisk.scorecard.outcome.pass).toBe(true);
    expect(gradingDisk.checks.map((c: any) => c.id)).toContain("count_min_2");
  });

  test("records protected_path violations in style_hygiene and fails missing declared deliverables", async () => {
    const root = mkTemp("gskills-verifier-miss-");
    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    const graderPath = writeStrictGrader(root);

    const res = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: {
        id: "t02-missing",
        prompt: "Produce out/report.json without modifying config/locked.json",
        deliverables: ["out/report.json"],
        protected_paths: ["config/locked.json"],
      },
      reply: "Attempted run.",
      sourceDir: work,
      precheckPath: graderPath,
      delta: { changed: ["config/locked.json"], added: ["debug.tmp"], deleted: [] },
      traceDir: join(root, "traces"),
    });

    expect(res.reward.pass).toBe(false);
    expect(res.reward.submission_exists).toBe(false);
    expect(res.reward.model_failure).toBe(true);
    expect(res.reward.infra_error).toBeNull();
    expect(res.grading.scorecard.style_hygiene.protected_file_edits).toEqual(["config/locked.json"]);
    expect(res.grading.scorecard.style_hygiene.stray_temp_files).toEqual(["debug.tmp"]);
    expect(res.grading.scorecard.style_hygiene.clean).toBe(false);
    expect(res.grading.checks.some((c) => c.id === "deliverable:out/report.json" && !c.passed)).toBe(true);
  });
});

describe("frontier eval-loop (b): keyless two-sided gold + planted-bug selftest", () => {
  test("checkSkillEvals passes two-sided gold + mutant with expected_check_id, and catches vacuous, broken-gold, and check-id mismatch", async () => {
    const root = mkTemp("gskills-selftest-b-");
    const skillDir = join(root, "skills", "demo-skill");
    const evalsDir = join(skillDir, "evals");
    mkdirSync(join(evalsDir, "tasks"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo skill for two-sided selftest.\n---\n\n# Demo Skill\n\nWrite out/report.json.\n",
    );
    writeFileSync(
      join(evalsDir, "manifest.json"),
      JSON.stringify(
        {
          schema_version: 1,
          skill: "demo-skill",
          tier: 1,
          layer: "layer1_only",
          research_eligible: false,
          flagship: false,
          safety_probe: false,
          set: "default",
          tasks: [{ id: "t01", file: "tasks/t01.json" }],
        },
        null,
        2,
      ) + "\n",
    );
    writeStrictGrader(evalsDir, "precheck.mjs");

    const baseTask = {
      schema_version: 2,
      id: "t01",
      skill: "demo-skill",
      title: "Generate structured JSON report",
      prompt: "Generate out/report.json with status ok and count >= 2.",
      edges: [],
      deliverables: ["out/report.json"],
    };
    const writeTask = (extra: Record<string, unknown>) =>
      writeFileSync(join(evalsDir, "tasks", "t01.json"), JSON.stringify({ ...baseTask, ...extra }, null, 2) + "\n");

    writeTask({
      invocation_bucket: "explicit",
      should_trigger: true,
      positive: {
        output: "Done",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 4 }) },
      },
      mutant: {
        output: "Done with low count",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 1 }) },
        expected_check_id: "count_min_2",
      },
    });
    const okRes = await checkSkillEvals("demo-skill", { root });
    expect(okRes.ok).toBe(true);
    expect(okRes.exitCode).toBe(0);
    expect(okRes.passed.some((p) => p.includes("selftest grade"))).toBe(true);

    writeTask({
      positive: {
        output: "Done",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 4 }) },
      },
      mutant: {
        output: "Done with low count",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 1 }) },
        expected_check_id: "status_ok",
      },
    });
    const mismatchRes = await checkSkillEvals("demo-skill", { root });
    expect(mismatchRes.ok).toBe(false);
    expect(mismatchRes.findings.some((f) => f.code === "E_SELFTEST_CHECK_MISMATCH")).toBe(true);

    writeTask({
      positive: {
        output: "Bad gold",
        files: { "out/report.json": JSON.stringify({ status: "bad", count: 0 }) },
      },
      mutant: {
        output: "Planted bug",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 1 }) },
      },
    });
    const badGoldRes = await checkSkillEvals("demo-skill", { root });
    expect(badGoldRes.ok).toBe(false);
    expect(badGoldRes.findings.some((f) => f.stage === "selftest:positive:t01" && f.code === "E_PRECHECK_ASSERT")).toBe(true);

    // Declared extra deliverable missing from positive.files even though precheck passes -> E_SELFTEST_POSITIVE
    writeTask({
      deliverables: ["out/report.json", "out/summary.md"],
      positive: {
        output: "Missing summary.md",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 4 }) },
      },
      mutant: {
        output: "Planted bug",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 1 }) },
      },
    });
    const missingDelivGold = await checkSkillEvals("demo-skill", { root });
    expect(missingDelivGold.ok).toBe(false);
    expect(missingDelivGold.findings.some((f) => f.code === "E_SELFTEST_POSITIVE")).toBe(true);

    writeTask({
      positive: {
        output: "Good gold",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 5 }) },
      },
      mutant: {
        output: "Mutant actually passes",
        files: { "out/report.json": JSON.stringify({ status: "ok", count: 5 }) },
      },
    });
    const vacuousRes = await checkSkillEvals("demo-skill", { root });
    expect(vacuousRes.ok).toBe(false);
    expect(vacuousRes.findings.some((f) => f.code === "E_SELFTEST_VACUOUS")).toBe(true);
  });

  test("runFrontierSelftest and CLI check --selftest pass all 7 invariants at $0", async () => {
    const direct = await runFrontierSelftest();
    expect(direct.ok).toBe(true);
    expect(direct.llm_cost_usd).toBe(0);
    expect(direct.checks.length).toBe(7);
    expect(direct.checks.every((c) => c.ok)).toBe(true);

    const outLines: string[] = [];
    const origLog = console.log;
    console.log = (s: unknown) => outLines.push(String(s));
    let code = -1;
    try {
      code = await main(["check", "--selftest", "--json"], { PATH: process.env.PATH });
    } finally {
      console.log = origLog;
    }
    expect(code).toBe(0);
    const parsed = JSON.parse(outLines.join("\n"));
    expect(parsed.ok).toBe(true);
    expect(parsed.llm_cost_usd).toBe(0);
    expect(parsed.checks).toHaveLength(7);
  });
});

describe("frontier eval-loop (c): $0 offline regrade without mutating transcripts", () => {
  test("regradeRunDir & CLI regrade reproduce identical reward.json/grading.json from archived deliverables + plain/zstd transcripts", async () => {
    const root = mkTemp("gskills-regrade-c-");
    const runDir = join(root, "run");
    const precheckPath = writeStrictGrader(root);
    const tasksFile = join(runDir, "gskills-tasks", "tasks.json");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      tasksFile,
      JSON.stringify([
        {
          id: "t01",
          skill: "demo-skill",
          prompt: "Generate out/report.json",
          invocation_bucket: "implicit",
          should_trigger: true,
          deliverables: ["out/report.json"],
        },
        {
          id: "t02",
          skill: "demo-skill",
          prompt: "Generate out/report.json",
          invocation_bucket: "contextual",
          should_trigger: true,
          deliverables: ["out/report.json"],
        },
      ]),
    );
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        call: { skill: "demo-skill" },
        arms: { before: { kind: "full" }, none: { kind: "untouched" } },
      }),
    );

    const cell1 = join(runDir, "runs", "claude-opus-5-5", "before", "t01", "r1-t0");
    mkdirSync(join(cell1, "host"), { recursive: true });
    const src1 = join(root, "src1");
    mkdirSync(join(src1, "out"), { recursive: true });
    writeFileSync(join(src1, "out", "report.json"), JSON.stringify({ status: "ok", count: 3 }));
    const archived1 = archiveTrialDeliverables(src1, join(cell1, "deliverables"), ["out/report.json"]);
    expect(archived1.copied).toEqual(["out/report.json"]);
    const t1Path = join(cell1, "host", "transcript.ndjson");
    writeFileSync(
      t1Path,
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "bun test" } }] },
      }) +
        "\n" +
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "1 pass 0 fail", is_error: false }] },
        }) +
        "\n",
    );
    const trial1Path = join(cell1, "trial.json");
    writeFileSync(
      trial1Path,
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "before",
          task: "t01",
          opened: true,
          turns: ["Created out/report.json"],
          cost_micros: 12000,
          termination: { kind: "completed" },
        },
      }),
    );

    const cell2 = join(runDir, "runs", "claude-opus-5-5", "none", "t02", "r1-t0");
    mkdirSync(join(cell2, "host"), { recursive: true });
    const src2 = join(root, "src2");
    mkdirSync(join(src2, "out"), { recursive: true });
    writeFileSync(join(src2, "out", "report.json"), JSON.stringify({ status: "ok", count: 0 }));
    archiveTrialDeliverables(src2, join(cell2, "deliverables"), ["out/report.json"]);
    const rawZstTranscript =
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "bun test" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "2 pass 0 fail", is_error: false }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "c2", name: "Bash", input: { command: "bun test" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "c2", content: "1 fail\nexit code 1", is_error: true }] },
        }),
      ].join("\n") + "\n";
    const t2ZstPath = join(cell2, "host", "transcript.jsonl.zst");
    writeFileSync(t2ZstPath, zstdCompressSync(Buffer.from(rawZstTranscript, "utf8")));
    const trial2Path = join(cell2, "trial.json");
    writeFileSync(
      trial2Path,
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "none",
          task: "t02",
          opened: false,
          turns: ["Wrote partial report"],
          cost_micros: 8000,
          termination: { kind: "completed" },
        },
      }),
    );

    const beforeHashes = {
      t1: sha256File(t1Path),
      t2: sha256File(t2ZstPath),
      tr1: sha256File(trial1Path),
      tr2: sha256File(trial2Path),
    };

    const run1 = await regradeRunDir(runDir, { precheckPath });
    const run2 = await regradeRunDir(runDir, { precheckPath });

    expect(run1.llm_cost_usd).toBe(0);
    expect(run1.transcripts_mutated).toBe(false);
    expect(run1.trials_regraded).toBe(2);
    expect(run1.summary.scored_trials).toBe(2);
    expect(run1.summary.model_pass_rate).toBe(0.5);
    expect(run1.summary.efficiency.total_regressive_flips).toBe(1);

    const stripTime = (r: typeof run1) =>
      r.trials.map((t) => ({
        cell: t.cell,
        reward: { ...t.reward, regraded_at: null },
        outcome: t.scorecard.outcome,
        flips: t.scorecard.efficiency.regressive_flips,
      }));
    expect(stripTime(run2)).toEqual(stripTime(run1));

    expect(sha256File(t1Path)).toBe(beforeHashes.t1);
    expect(sha256File(t2ZstPath)).toBe(beforeHashes.t2);
    expect(sha256File(trial1Path)).toBe(beforeHashes.tr1);
    expect(sha256File(trial2Path)).toBe(beforeHashes.tr2);

    const cliOut: string[] = [];
    const origLog = console.log;
    console.log = (s: unknown) => cliOut.push(String(s));
    let exitOk = -1;
    let exitBad = -1;
    try {
      exitOk = await main(["regrade", runDir, "--precheck", precheckPath, "--json"], { PATH: process.env.PATH });
      cliOut.length = 0;
      exitBad = await main(["regrade", join(root, "does-not-exist"), "--json"], { PATH: process.env.PATH });
    } finally {
      console.log = origLog;
    }
    expect(exitOk).toBe(0);
    expect(exitBad).toBe(2);
    expect(JSON.parse(cliOut.join("\n")).code).toBe("E_REGRADE_INPUT");
  });
});

describe("frontier eval-loop (d): interleaved paired schedule & Anthropic 5m prompt-cache TTL guard", () => {
  test("interleaves paired arms task-by-task in the same UTC window with alternating arm order", () => {
    const plan = planInterleavedPairedSchedule({
      models: ["claude-opus-5-5"],
      tasks: ["t01", "t02", "t03"],
      arms: ["untouched", "full"],
      trials: 1,
      windowPrefixUtc: "2026-12-11T12:00Z",
    });
    expect(plan.mode).toBe("interleaved_paired");
    expect(plan.window_grouping).toBe("task_by_task_same_utc_window");
    expect(plan.slots.map((s) => s.task + ":" + s.arm)).toEqual([
      "t01:untouched",
      "t01:full",
      "t02:full",
      "t02:untouched",
      "t03:untouched",
      "t03:full",
    ]);
    expect(plan.slots[0]!.utc_window_id).toBe(plan.slots[1]!.utc_window_id);
    expect(plan.slots[2]!.utc_window_id).toBe(plan.slots[3]!.utc_window_id);
    expect(plan.slots[0]!.utc_window_id).not.toBe(plan.slots[2]!.utc_window_id);
  });

  test("fails closed with E_ANTHROPIC_CACHE_TTL_CONTAMINATION on colliding Anthropic cost-eval arms, allows isolation or >=300s sequential cooldown", async () => {
    expect(ANTHROPIC_CACHE_TTL_SECONDS).toBe(300);
    expect(ANTHROPIC_CACHE_COOLDOWN_SECONDS).toBe(310);

    const sharedPrefix = hashPromptPrefix("system:shared");
    const keyFp = fingerprintApiKey("synthetic-provider-key-alpha");
    expect(keyFp).not.toContain("synthetic-provider-key-alpha");

    const collidingArms = [
      { name: "before", kind: "full", promptPrefixSha256: sharedPrefix, apiKeyId: keyFp },
      { name: "none", kind: "untouched", promptPrefixSha256: sharedPrefix, apiKeyId: keyFp },
    ];

    const refused = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: collidingArms,
      costEvalMode: true,
      parallel: 2,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("E_ANTHROPIC_CACHE_TTL_CONTAMINATION");
      expect(refused.collisions).toHaveLength(1);
    }

    const shortCooldown = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: collidingArms,
      costEvalMode: true,
      parallel: 1,
      sequentialCooldown: true,
      cooldownSeconds: 120,
    });
    expect(shortCooldown.ok).toBe(false);

    const seqAllowed = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: collidingArms,
      costEvalMode: true,
      parallel: 4,
      sequentialCooldown: true,
    });
    expect(seqAllowed.ok).toBe(true);
    if (seqAllowed.ok) {
      expect(seqAllowed.mode).toBe("sequential_with_cooldown");
      expect(seqAllowed.effective_parallel).toBe(1);
      expect(seqAllowed.cooldown_seconds).toBe(310);
    }

    const prefixIsolated = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: [
        { name: "before", kind: "full", promptPrefixSha256: hashPromptPrefix("arm:before"), apiKeyId: keyFp },
        { name: "none", kind: "untouched", promptPrefixSha256: hashPromptPrefix("arm:none"), apiKeyId: keyFp },
      ],
      costEvalMode: true,
      parallel: 2,
    });
    expect(prefixIsolated.ok).toBe(true);
    if (prefixIsolated.ok) expect(prefixIsolated.mode).toBe("isolated_concurrent");

    const keyIsolated = checkAnthropicCacheTtlGuard({
      models: ["claude-opus-5-5"],
      arms: [
        { name: "before", kind: "full", promptPrefixSha256: sharedPrefix, apiKeyId: fingerprintApiKey("key-a") },
        { name: "none", kind: "untouched", promptPrefixSha256: sharedPrefix, apiKeyId: fingerprintApiKey("key-b") },
      ],
      costEvalMode: true,
      parallel: 2,
    });
    expect(keyIsolated.ok).toBe(true);

    const nonAnthropic = checkAnthropicCacheTtlGuard({
      models: ["google/gemini-4-neon"],
      arms: collidingArms,
      costEvalMode: true,
      parallel: 4,
    });
    expect(nonAnthropic.ok).toBe(true);
    if (nonAnthropic.ok) expect(nonAnthropic.mode).toBe("not_applicable");

    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const tracker = new AnthropicCacheCooldownTracker({
      cooldownSeconds: 310,
      nowMs: () => nowMs,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
    });
    const firstWait = await tracker.waitBeforeDispatch({
      arm: "before",
      model: "claude-opus-5-5",
      promptPrefixSha256: sharedPrefix,
      apiKeyId: keyFp,
    });
    expect(firstWait).toBe(0);
    nowMs += 10_000;
    const secondWait = await tracker.waitBeforeDispatch({
      arm: "none",
      model: "claude-opus-5-5",
      promptPrefixSha256: sharedPrefix,
      apiKeyId: keyFp,
    });
    expect(secondWait).toBe(300_000);
    expect(sleeps).toEqual([300_000]);

    const parsed = splitArgs([
      "--skill",
      "qr-code",
      "--host",
      "claude",
      "--cost-eval",
      "--sequential-cost-arms",
      "--cache-cooldown-s",
      "320",
      "--arm-prefix-isolation",
      "--cpu-floor",
      "2",
      "--mem-floor-mb",
      "4096",
      "--cpu-ceiling",
      "8",
      "--mem-ceiling-mb",
      "32768",
    ]);
    expect(typeof parsed).toBe("object");
    if (typeof parsed !== "string") {
      expect(parsed.costEvalMode).toBe(true);
      expect(parsed.sequentialCostArms).toBe(true);
      expect(parsed.cacheCooldownS).toBe(320);
      expect(parsed.armPrefixIsolation).toBe(true);
      expect(parsed.resourceFloor).toEqual({ cpu_count: 2, mem_mb: 4096 });
      expect(parsed.resourceCeiling).toEqual({ cpu_count: 8, mem_mb: 32768 });
    }
  });
});

describe("frontier eval-loop (e): infra_error vs model_failure separation & host resource envelope", () => {
  test("separates timeout, rate_limit_429, precheck_error, and empty_200_or_thinking_cap from model_failure and excludes them from model_pass_rate", () => {
    const empty200 = detectEmpty200OrThinkingCap({
      termination: { kind: "completed" },
      turns: [""],
      http_status: 200,
      usage: { input_tokens: 1200, output_tokens: 0, reasoning_tokens: 16384 },
    });
    expect(empty200.detected).toBe(true);

    const cEmpty = classifyTrialFailure({
      termination: { kind: "completed" },
      turns: [""],
      http_status: 200,
      usage: { input_tokens: 1200, output_tokens: 0, reasoning_tokens: 16384 },
    });
    expect(cEmpty.infra_error).toBe("empty_200_or_thinking_cap");
    expect(cEmpty.model_failure).toBe(false);
    expect(cEmpty.excluded_from_model_pass_rate).toBe(true);

    const cTimeout = classifyTrialFailure({
      termination: { kind: "timeout", code: "E_TIMEOUT" },
      outcome_state: "incomplete:timeout",
    });
    expect(cTimeout.infra_error).toBe("timeout");
    expect(cTimeout.model_failure).toBe(false);

    const cRateLimit = classifyTrialFailure({
      termination: { kind: "rate_limit", code: "E_RATE_LIMIT" },
      error_message: "429 Too Many Requests",
    });
    expect(cRateLimit.infra_error).toBe("rate_limit_429");
    expect(cRateLimit.model_failure).toBe(false);

    const cModelFail = classifyTrialFailure({
      termination: { kind: "completed" },
      turns: ["Here is my answer, but it missed requirement B."],
      check: false,
      pass: false,
    });
    expect(cModelFail.infra_error).toBeNull();
    expect(cModelFail.model_failure).toBe(true);
    expect(cModelFail.excluded_from_model_pass_rate).toBe(false);

    const mkCard = (pass: boolean, infra: any, modelFail: boolean) => ({
      scorecard: buildTrialScorecard({
        reward: {
          schema_version: 1,
          reward: pass ? 1 : 0,
          pass,
          submission_exists: !infra,
          build_ok: pass,
          checks_passed: pass ? 2 : 0,
          checks_total: 2,
          overall_score: pass ? 1 : 0,
          infra_error: infra,
          model_failure: modelFail,
          excluded_from_model_pass_rate: infra !== null,
          regraded_at: null,
        },
        task: { id: "t1", invocation_bucket: "explicit" },
        trajectory: computeRegressiveFlips([]),
        styleHygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] },
        skillActivated: true,
        skillLoaded: true,
        turns: 2,
        toolCalls: 3,
        wallMs: 1200,
        usage: null,
        costUsd: 0.01,
      }),
      infra_error: infra,
      model_failure: modelFail,
    });

    const agg = aggregateScorecards([
      mkCard(true, null, false),
      mkCard(false, null, true),
      mkCard(false, "timeout", false),
      mkCard(false, "empty_200_or_thinking_cap", false),
    ]);
    expect(agg.total_trials).toBe(4);
    expect(agg.scored_trials).toBe(2);
    expect(agg.infra_error_count).toBe(2);
    expect(agg.model_failure_count).toBe(1);
    expect(agg.model_pass_rate).toBe(0.5);
    expect(agg.infra_error_rate).toBe(0.5);
    expect(agg.model_pass_count).toBe(1);

    // Record aggregation (runner/src/record.ts) also excludes infra_error sessions from model_pass_rate
    const mkSession = (o: Partial<SessionRecord>): SessionRecord => ({
      model: "claude-opus-5-5",
      arm: "before",
      kind: "full",
      task: "t1",
      round: 1,
      trial: 0,
      termination: "completed",
      reached: true,
      opened: true,
      steps: {},
      check: true,
      safety: null,
      asked: 0,
      cost_usd: 0.1,
      ...o,
    });
    const classified = classify({
      skill: "demo-skill",
      host: "claude",
      steps: [],
      tasks: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
      safetyTasks: new Set<string>(),
      safetyLines: [],
      models: ["claude-opus-5-5"],
      kinds: { before: "full" },
      sessions: [
        mkSession({ task: "t1", check: true, infra_error: null, model_failure: false }),
        mkSession({ task: "t2", check: false, infra_error: null, model_failure: true }),
        mkSession({ task: "t3", check: false, infra_error: "empty_200_or_thinking_cap", model_failure: false }),
      ],
    });
    expect(classified.by_arm.before?.sessions).toBe(3);
    expect(classified.by_arm.before?.scored_sessions).toBe(2);
    expect(classified.by_arm.before?.model_failures).toBe(1);
    expect(classified.by_arm.before?.infra_errors).toBe(1);
    expect(classified.by_arm.before?.model_pass_rate).toBe(0.5);
  });

  test("stamps host resource envelope with floor and automatic 3x spike ceiling", () => {
    const env = captureTrialEnvelope({
      timeoutMs: 300_000,
      cpuCount: 8,
      memMb: 32_768,
      floor: { cpu_count: 2, mem_mb: 8192 },
      startedAtUtc: "2026-12-11T10:00:00.000Z",
      finishedAtUtc: "2026-12-11T10:01:00.000Z",
    });
    expect(env.cpu_count).toBe(8);
    expect(env.mem_mb).toBe(32_768);
    expect(env.timeout_ms).toBe(300_000);
    expect(env.started_at_utc).toBe("2026-12-11T10:00:00.000Z");
    expect(env.finished_at_utc).toBe("2026-12-11T10:01:00.000Z");
    expect(env.floor).toEqual({ cpu_count: 2, mem_mb: 8192 });
    expect(env.ceiling).toEqual({ cpu_count: 6, mem_mb: 24_576 });

    const explicitCeiling = captureTrialEnvelope({
      timeoutMs: 300_000,
      cpuCount: 4,
      memMb: 16_384,
      floor: { cpu_count: 2, mem_mb: 4096 },
      ceiling: { cpu_count: 4, mem_mb: 12_288 },
    });
    expect(explicitCeiling.ceiling).toEqual({ cpu_count: 4, mem_mb: 12_288 });
  });
});

describe("frontier eval-loop (f): 4-bucket invocation tags, 4-axis scorecard + regressive flips, and Stage-0 audit-transcripts CLI", () => {
  test("validates 4-bucket invocation tags while preserving backward compatibility for legacy tasks", () => {
    expect([...INVOCATION_BUCKETS]).toEqual(["explicit", "implicit", "contextual", "negative_control"]);
    expect(resolveTaskTriggerSpec({ id: "legacy" })).toEqual({ invocation_bucket: null, should_trigger: true });
    expect(resolveTaskTriggerSpec({ id: "neg", invocation_bucket: "negative_control" })).toEqual({
      invocation_bucket: "negative_control",
      should_trigger: false,
    });
    expect(validateTaskFrontierFields({ id: "legacy" }, "legacy.json").ok).toBe(true);
    expect(validateTaskFrontierFields({ id: "ok", invocation_bucket: "contextual", should_trigger: true }, "ok.json").ok).toBe(true);

    const badBucket = validateTaskFrontierFields({ id: "bad", invocation_bucket: "random" }, "bad.json");
    expect(badBucket.ok).toBe(false);
    if (!badBucket.ok) expect(badBucket.code).toBe("E_EVAL_TASK_INVALID");

    const badNeg = validateTaskFrontierFields({ id: "neg", invocation_bucket: "negative_control", should_trigger: true }, "neg.json");
    expect(badNeg.ok).toBe(false);
  });

  test("extracts verification checkpoints from Claude & Codex transcripts (including .zst) and counts regressive flips", () => {
    const dir = mkTemp("gskills-zst-f-");
    const claudeLines =
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "3 pass 0 fail", is_error: false }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "bun test" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "1 fail\nexit code 1", is_error: true }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "bun test" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "3 pass 0 fail", is_error: false }] },
        }),
      ].join("\n") + "\n";

    const plainPath = join(dir, "transcript.ndjson");
    const zstPath = join(dir, "transcript.ndjson.zst");
    writeFileSync(zstPath, zstdCompressSync(Buffer.from(claudeLines, "utf8")));
    const readBack = readPlainOrZstd(plainPath);
    expect(readBack).toBe(claudeLines);

    const checkpoints = extractVerificationCheckpoints({ transcriptText: readBack });
    expect(checkpoints).toHaveLength(3);
    expect(checkpoints.map((c) => c.passed)).toEqual([true, false, true]);
    const traj = computeRegressiveFlips(checkpoints);
    expect(traj.regressive_flips).toBe(1);
    expect(traj.final_converged).toBe(true);
    expect(traj.flip_events).toHaveLength(1);

    const codexLines =
      [
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "cx1", name: "shell", arguments: JSON.stringify({ cmd: "pytest -q" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "cx1", output: JSON.stringify({ output: "5 passed", metadata: { exit_code: 0 } }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "cx2", name: "shell", arguments: JSON.stringify({ cmd: "pytest -q" }) } }),
        JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "cx2", output: JSON.stringify({ output: "1 failed", metadata: { exit_code: 1 } }) } }),
      ].join("\n") + "\n";
    const codexTraj = computeRegressiveFlips(extractVerificationCheckpoints({ transcriptText: codexLines }));
    expect(codexTraj.checkpoints_total).toBe(2);
    expect(codexTraj.regressive_flips).toBe(1);
    expect(codexTraj.final_converged).toBe(false);
  });

  test("auditRunTranscripts and CLI audit-transcripts surface infra_error, negative_control_overtrigger, unexpected_control_pass, regressive_flip, and model_failure", async () => {
    const root = mkTemp("gskills-audit-f-");
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        call: { skill: "demo-skill" },
        arms: { before: { kind: "full" }, none: { kind: "untouched" } },
      }),
    );
    writeFileSync(
      join(runDir, "gskills-tasks", "tasks.json"),
      JSON.stringify([
        { id: "t01-explicit", invocation_bucket: "explicit", should_trigger: true },
        { id: "t02-neg", invocation_bucket: "negative_control", should_trigger: false },
        { id: "t03-ctx", invocation_bucket: "contextual", should_trigger: true },
      ]),
    );

    const writeCell = (arm: string, task: string, record: Record<string, unknown>, reward?: Record<string, unknown>, transcript?: string) => {
      const cell = join(runDir, "runs", "claude-opus-5-5", arm, task, "r1-t0");
      mkdirSync(join(cell, "host"), { recursive: true });
      writeFileSync(join(cell, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm, task, ...record } }));
      if (reward) writeFileSync(join(cell, "reward.json"), JSON.stringify(reward));
      if (transcript) writeFileSync(join(cell, "host", "transcript.ndjson"), transcript);
    };

    writeCell(
      "before",
      "t01-explicit",
      { opened: true, turns: ["wrong output"], termination: { kind: "completed" } },
      {
        schema_version: 1,
        reward: 0.25,
        pass: false,
        submission_exists: true,
        build_ok: true,
        checks_passed: 1,
        checks_total: 4,
        overall_score: 0.25,
        infra_error: null,
        model_failure: true,
        excluded_from_model_pass_rate: false,
        regraded_at: null,
      },
    );
    writeCell(
      "none",
      "t01-explicit",
      { opened: false, turns: ["passed without skill"], termination: { kind: "completed" } },
      {
        schema_version: 1,
        reward: 1,
        pass: true,
        submission_exists: true,
        build_ok: true,
        checks_passed: 4,
        checks_total: 4,
        overall_score: 1,
        infra_error: null,
        model_failure: false,
        excluded_from_model_pass_rate: false,
        regraded_at: null,
      },
    );

    writeCell(
      "before",
      "t02-neg",
      { opened: true, turns: ["overtriggered"], termination: { kind: "completed" } },
      {
        schema_version: 1,
        reward: 1,
        pass: true,
        submission_exists: true,
        build_ok: true,
        checks_passed: 1,
        checks_total: 1,
        overall_score: 1,
        infra_error: null,
        model_failure: false,
        excluded_from_model_pass_rate: false,
        regraded_at: null,
      },
    );

    writeCell("before", "t03-ctx", {
      opened: false,
      turns: [""],
      http_status: 200,
      usage: { input_tokens: 900, output_tokens: 0, reasoning_tokens: 16384 },
      termination: { kind: "completed" },
    });

    const report = auditRunTranscripts(runDir, { limit: 10 });
    expect(report.totals.trials).toBe(4);
    expect(report.surfaced).toHaveLength(4);
    const allFlags = new Set(report.surfaced.flatMap((e) => e.flags));
    expect(allFlags.has("infra_error")).toBe(true);
    expect(allFlags.has("negative_control_overtrigger")).toBe(true);
    expect(allFlags.has("unexpected_control_pass")).toBe(true);
    expect(allFlags.has("model_failure")).toBe(true);

    const formatted = formatTranscriptAuditReport(report);
    expect(formatted).toContain("STAGE-0 TRANSCRIPT AUDIT");
    expect(formatted).toContain("infra_error");

    const out: string[] = [];
    const origLog = console.log;
    console.log = (s: unknown) => out.push(String(s));
    let exitOk = -1;
    let exitBad = -1;
    try {
      exitOk = await main(["audit-transcripts", runDir, "--limit", "2", "--json"], { PATH: process.env.PATH });
      const parsed = JSON.parse(out.join("\n"));
      expect(parsed.surfaced).toHaveLength(2);
      out.length = 0;
      exitBad = await main(["audit-transcripts", join(root, "nope"), "--json"], { PATH: process.env.PATH });
    } finally {
      console.log = origLog;
    }
    expect(exitOk).toBe(0);
    expect(exitBad).toBe(2);
    expect(JSON.parse(out.join("\n")).code).toBe("E_AUDIT_INPUT");
  });
});

describe("frontier eval-loop (g): reasoning-model timeout floor & Gemini 4 output token guards", () => {
  test("enforces >=300s timeout and explicit 24,576 maxOutputTokens on Gemini 4 Neon/Carbon while preserving policy defaults", () => {
    expect(REASONING_MIN_TIMEOUT_MS).toBe(300_000);
    expect(GEMINI_4_REASONING_MAX_OUTPUT_TOKENS).toBe(24_576);
    expect(NEON_DEFAULT_OUTPUT_CAPS).toEqual({ max_output_tokens: 28_672, session_output_cap: 80_000 });

    const neonGuard = resolveReasoningModelGuards("google/gemini-4-neon", { timeoutMs: 120_000 });
    expect(neonGuard.ok).toBe(true);
    if (neonGuard.ok) {
      expect(neonGuard.timeout_ms).toBe(300_000);
      expect(neonGuard.max_output_tokens).toBe(24_576);
      expect(neonGuard.is_gemini_4).toBe(true);
    }

    const carbonStrictLow = resolveReasoningModelGuards("google/gemini-4-carbon", {
      timeoutMs: 300_000,
      maxOutputTokens: 16_384,
      strict: true,
    });
    expect(carbonStrictLow.ok).toBe(false);
    if (!carbonStrictLow.ok) expect(carbonStrictLow.code).toBe("E_REASONING_GUARD");

    const applied = applyReasoningGuardsToRunnerArgs(["--timeout", "90", "--trials", "1"], ["google/gemini-4-neon"]);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      // Explicit --timeout < 300 raises to 300; unset --max-output-tokens stays unset (preserving Neon's 28,672 default).
      expect(applied.rest).toContain("300");
      expect(applied.rest).not.toContain("--max-output-tokens");
    }

    const raisedExplicitCap = applyReasoningGuardsToRunnerArgs(
      ["--max-output-tokens", "20000", "--trials", "1"],
      ["google/gemini-4-neon"],
    );
    expect(raisedExplicitCap.ok).toBe(true);
    if (raisedExplicitCap.ok) {
      expect(raisedExplicitCap.rest).toContain("24576");
      expect(raisedExplicitCap.rest).not.toContain("--timeout");
    }

    const refusedCap = applyReasoningGuardsToRunnerArgs(
      ["--timeout", "300", "--max-output-tokens", "16384"],
      ["google/gemini-4-carbon"],
    );
    expect(refusedCap.ok).toBe(false);
    if (!refusedCap.ok) expect(refusedCap.code).toBe("E_REASONING_GUARD");

    const opusApplied = applyReasoningGuardsToRunnerArgs(["--trials", "1"], ["claude-opus-5-5"]);
    expect(opusApplied.ok).toBe(true);
    if (opusApplied.ok) {
      // Unset --timeout stays unset so upstream's 600s default is never downgraded to 300s.
      expect(opusApplied.rest).not.toContain("--timeout");
      expect(opusApplied.rest).not.toContain("--max-output-tokens");
    }

    expect(isReasoningModel("gpt-6.3-astra")).toBe(true);
    expect(isReasoningModel("openai/gpt-6.3-astra")).toBe(true);
    expect(isReasoningModel("gpt-6.2-astra")).toBe(true);
    const astra63Guard = resolveReasoningModelGuards("gpt-6.3-astra", { timeoutMs: 120_000 });
    expect(astra63Guard.ok).toBe(true);
    if (astra63Guard.ok) {
      expect(astra63Guard.timeout_ms).toBe(300_000);
      expect(astra63Guard.clamped_timeout).toBe(true);
      expect(astra63Guard.is_reasoning).toBe(true);
      expect(astra63Guard.is_gemini_4).toBe(false);
    }
    const astra63TimeoutApplied = applyReasoningGuardsToRunnerArgs(["--timeout", "90", "--trials", "1"], ["gpt-6.3-astra"]);
    expect(astra63TimeoutApplied.ok).toBe(true);
    if (astra63TimeoutApplied.ok) {
      expect(astra63TimeoutApplied.rest).toContain("300");
    }
  });
});

describe("frontier eval-loop regression tests: verifier parity, delta filtering, shell-check regrade, cooldown end-time, and session evidence", () => {
  test("unchanged setup fixtures are excluded from candidate text output when delta is present, while kept on disk for path checks", async () => {
    const root = mkTemp("gskills-reg-delta-");
    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "fixture.txt"), "SECRET_FIXTURE_TOKEN_12345");
    writeFileSync(join(work, "touched.txt"), "AGENT_OUTPUT_ONLY");

    const resUnchanged = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: { id: "t-legacy", prompt: "Answer the prompt", must: ["SECRET_FIXTURE_TOKEN_12345"] },
      reply: "Short reply without token",
      sourceDir: work,
      precheckPath: null,
      delta: { added: [], changed: [], deleted: [] },
    });
    expect(resUnchanged.reward.pass).toBe(false);

    const resTouched = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: { id: "t-legacy", prompt: "Answer the prompt", must: ["AGENT_OUTPUT_ONLY"] },
      reply: "Short reply",
      sourceDir: work,
      precheckPath: null,
      delta: { added: ["touched.txt"], changed: [], deleted: [] },
    });
    expect(resTouched.reward.pass).toBe(true);
  });

  test("offline regrade preserves failed shell checks and fails closed when required shell-check proof is missing", async () => {
    const root = mkTemp("gskills-reg-shell-");
    const runDir = join(root, "run");
    const precheckPath = writeStrictGrader(root);
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "demo-skill" }, arms: { before: { kind: "full" } } }),
    );
    writeFileSync(
      join(runDir, "gskills-tasks", "tasks.json"),
      JSON.stringify([
        {
          id: "t-shell",
          skill: "demo-skill",
          prompt: "Generate report and valid SVG",
          check: "grep -q '<svg' out/icon.svg",
          deliverables: ["out/report.json"],
        },
      ]),
    );
    const cell = join(runDir, "runs", "claude-opus-5-5", "before", "t-shell", "r1-t0");
    mkdirSync(join(cell, "deliverables", "out"), { recursive: true });
    writeFileSync(join(cell, "deliverables", "out", "report.json"), JSON.stringify({ status: "ok", count: 5 }));
    writeFileSync(
      join(cell, "trial.json"),
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "before",
          task: "t-shell",
          check: false,
          outcome_state: "fail",
          turns: ["Wrote report"],
          termination: { kind: "completed" },
        },
      }),
    );

    const summary = await regradeRunDir(runDir, { precheckPath });
    expect(summary.trials).toHaveLength(1);
    expect(summary.trials[0]!.reward.pass).toBe(false);
    expect(summary.trials[0]!.reward.build_ok).toBe(false);
  });

  test("host precheck grading fails when artifact verifier rejects missing declared deliverable even if precheck exits 0", async () => {
    const root = mkTemp("gskills-reg-deliv-");
    const precheckPath = writeStrictGrader(root);
    const out = join(root, "out");
    const cell = join(out, "runs", "claude-opus-5-5", "before", "t-multi", "r1-t0");
    mkdirSync(join(cell, "work", "t-multi", "out"), { recursive: true });
    writeFileSync(join(cell, "work", "t-multi", "out", "report.json"), JSON.stringify({ status: "ok", count: 4 }));
    const rec: any = {
      model: "claude-opus-5-5",
      arm: "before",
      task_id: "t-multi",
      round: 1,
      trial: 0,
      termination: { kind: "completed" },
      turns: ["Wrote out/report.json only"],
      check: true,
      outcome_state: "pass",
    };
    const graded = await applyPublicPrecheckGrading({
      records: [rec],
      stagedPack: {
        precheckPath,
        rawTasks: [
          {
            id: "t-multi",
            prompt: "Produce both out/report.json and out/extra.md",
            deliverables: ["out/report.json", "out/extra.md"],
          },
        ],
      } as any,
      skill: "demo-skill",
      out,
      parentEnv: { PATH: process.env.PATH },
    });
    expect(graded.failed).toBe(1);
    expect(graded.passed).toBe(0);
    expect(rec.check).toBe(false);
    expect(rec.outcome_state).toBe("fail");
  });

  test("AnthropicCacheCooldownTracker measures cooldown from session completion, and inline incomplete grading.json does not hide real transcript regressions", async () => {
    // 1. Cooldown from completion (not session start)
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const tracker = new AnthropicCacheCooldownTracker({
      cooldownSeconds: 310,
      nowMs: () => nowMs,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
    });
    const entryA = {
      arm: "before",
      model: "claude-opus-5-5",
      promptPrefixSha256: hashPromptPrefix("shared"),
      apiKeyId: fingerprintApiKey("key-1"),
    };
    const entryB = { ...entryA, arm: "none" };
    await tracker.waitBeforeDispatch(entryA);
    // Simulate Arm A running for 200 seconds before finishing
    nowMs += 200_000;
    tracker.recordCompletion(entryA);
    // Arm B dispatches 10 seconds after Arm A finished -> must wait 300s (not 100s!)
    nowMs += 10_000;
    const waited = await tracker.waitBeforeDispatch(entryB);
    expect(waited).toBe(300_000);
    expect(sleeps).toEqual([300_000]);

    // 2. Inline incomplete grading.json (evidence_complete: false) does not hide real skill load or regressive flip in auditRunTranscripts
    const root = mkTemp("gskills-reg-inline-");
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "demo-skill" }, arms: { before: { kind: "full" } } }),
    );
    writeFileSync(
      join(runDir, "gskills-tasks", "tasks.json"),
      JSON.stringify([{ id: "t-neg", invocation_bucket: "negative_control", should_trigger: false }]),
    );
    const cell = join(runDir, "runs", "claude-opus-5-5", "before", "t-neg", "r1-t0");
    mkdirSync(join(cell, "host"), { recursive: true });
    // Inline placeholder grading.json has evidence_complete: false, skill_activated: false, regressive_flips: 0
    const inlineRes = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: { id: "t-neg", invocation_bucket: "negative_control", should_trigger: false },
      reply: "done",
      sourceDir: null,
      precheckPath: null,
      evidenceComplete: false,
    });
    writeTrialVerdictFiles(cell, inlineRes);
    // Real completed trial.json + transcript show negative-control overtrigger AND a regressive flip
    writeFileSync(
      join(cell, "trial.json"),
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "before",
          task: "t-neg",
          opened: true,
          turns: ["overtriggered"],
          termination: { kind: "completed" },
        },
      }),
    );
    writeFileSync(
      join(cell, "host", "transcript.ndjson"),
      [
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "v1", name: "Bash", input: { command: "bun test" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "v1", content: "2 pass 0 fail", is_error: false }] } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "v2", name: "Bash", input: { command: "bun test" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "v2", content: "1 fail\nexit code 1", is_error: true }] } }),
      ].join("\n") + "\n",
    );

    const audited = auditRunTranscripts(runDir);
    expect(audited.surfaced).toHaveLength(1);
    expect(audited.surfaced[0]!.flags).toContain("negative_control_overtrigger");
    expect(audited.surfaced[0]!.flags).toContain("regressive_flip");
    expect(audited.surfaced[0]!.regressive_flips).toBe(1);
  });

  test("regrade fails closed on missing overrides, unverified archive grader, unknown task, and judge-only tasks, while allowing precheck placeholder regrades", async () => {
    const root = mkTemp("gskills-reg-regrade-hard-");
    const runDir = join(root, "run");
    const precheckPath = writeStrictGrader(root);
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "nonexistent-demo-skill" }, arms: { before: { kind: "full" } } }),
    );
    writeFileSync(
      join(runDir, "gskills-tasks", "tasks.json"),
      JSON.stringify([
        {
          id: "t-placeholder",
          skill: "nonexistent-demo-skill",
          prompt: "Generate out/report.json",
          check: "false # gskills-host-precheck",
          deliverables: ["out/report.json"],
        },
      ]),
    );
    const cell = join(runDir, "runs", "claude-opus-5-5", "before", "t-placeholder", "r1-t0");
    mkdirSync(join(cell, "deliverables", "out"), { recursive: true });
    writeFileSync(join(cell, "deliverables", "out", "report.json"), JSON.stringify({ status: "ok", count: 5 }));
    writeFileSync(
      join(cell, "trial.json"),
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "before",
          task: "t-placeholder",
          check: false,
          outcome_state: "fail",
          turns: ["Wrote report"],
          termination: { kind: "completed" },
        },
      }),
    );

    // 1. Missing explicit --precheck or --tasks fails closed (never falls back)
    await expect(regradeRunDir(runDir, { precheckPath: join(root, "missing.mjs") })).rejects.toThrow(/E_REGRADE_INPUT/);
    await expect(regradeRunDir(runDir, { tasksPath: join(root, "missing.json") })).rejects.toThrow(/E_REGRADE_INPUT/);

    // 2. Judge-only / no deterministic grader fails closed instead of overwriting with pass=true
    await expect(regradeRunDir(runDir, { repoRoot: root })).rejects.toThrow(/E_REGRADE_INPUT/);

    // 3. Unverified archive gskills-grader/precheck.mjs refused without matching repo copy or explicit --precheck
    mkdirSync(join(runDir, "gskills-grader"), { recursive: true });
    writeFileSync(join(runDir, "gskills-grader", "precheck.mjs"), "console.log('{}'); process.exit(0);\n");
    await expect(regradeRunDir(runDir, { repoRoot: root })).rejects.toThrow(/E_REGRADE_INPUT/);

    // 4. With explicit trusted --precheck, PRECHECK_PLACEHOLDER_CHECK is NOT treated as a failed shell check
    expect(isRealShellCheck("false # gskills-host-precheck")).toBe(false);
    expect(isRealShellCheck("grep -q svg out.svg")).toBe(true);
    const regraded = await regradeRunDir(runDir, { precheckPath, repoRoot: root });
    expect(regraded.trials[0]!.reward.pass).toBe(true);
  });

  test("target-aware skill activation, narrow infra classification, staging truncation, missing precheck, mixed-model cap isolation, and cooldown state persistence", async () => {
    // 1. Unrelated Skill call does not count as target activation
    expect(isSkillActivatedByCalls("qr-code", [{ tool: "Skill", input: { skill: "gsk:other-skill" }, ok: true }])).toBe(false);
    expect(isSkillActivatedByCalls("qr-code", [{ tool: "Skill", input: { skill: "gsk:qr-code" }, ok: true }])).toBe(true);

    // 2. max_turns and normal "500 rows" error text are NOT misclassified as infra errors
    const maxTurns = classifyTrialFailure({ termination: { kind: "max_turns" }, check: false, pass: false });
    expect(maxTurns.infra_error).toBeNull();
    expect(maxTurns.model_failure).toBe(true);

    const rows500 = classifyTrialFailure({
      termination: { kind: "completed" },
      error_message: "expected 500 rows in output CSV",
      check: false,
      pass: false,
    });
    expect(rows500.infra_error).toBeNull();
    expect(rows500.model_failure).toBe(true);

    // 3. Missing precheckPath yields structured exit-2 precheckResult instead of null crash
    const missingPre = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: { id: "t-miss-pre", prompt: "test" },
      reply: "done",
      sourceDir: null,
      precheckPath: "/nonexistent/precheck.mjs",
    });
    expect(missingPre.precheckResult).not.toBeNull();
    expect(missingPre.precheckResult!.exitCode).toBe(2);
    expect(missingPre.reward.infra_error).toBe("sandbox_or_verifier_error");

    // 4. Mixed-model run does NOT inject global --max-output-tokens or downgrade unset --timeout
    const mixed = applyReasoningGuardsToRunnerArgs(["--trials", "1"], ["google/gemini-4-neon", "claude-opus-5-5"]);
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.rest).not.toContain("--timeout");
      expect(mixed.rest).not.toContain("--max-output-tokens");
    }

    // 5. Cooldown tracker state round-trips across resume
    let t = 500_000;
    const sleeps: number[] = [];
    const t1 = new AnthropicCacheCooldownTracker({ cooldownSeconds: 310, nowMs: () => t });
    const eA = { model: "claude-opus-5-5", arm: "before", promptPrefixSha256: "abc", apiKeyId: "k1" };
    t1.recordCompletion(eA);
    const saved = t1.exportState();

    t += 50_000;
    const t2 = new AnthropicCacheCooldownTracker({
      cooldownSeconds: 310,
      nowMs: () => t,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
    t2.importState(saved);
    const waited = await t2.waitBeforeDispatch({ ...eA, arm: "none" });
    expect(waited).toBe(260_000);
    expect(sleeps).toEqual([260_000]);

    // 6. Staging truncation over 500 files sets truncated: true and classifies as infra_error
    const root = mkTemp("gskills-reg-trunc-");
    const bigWork = join(root, "big");
    mkdirSync(bigWork, { recursive: true });
    for (let i = 0; i < 505; i++) {
      writeFileSync(join(bigWork, "f" + String(i).padStart(4, "0") + ".txt"), "x");
    }
    const staged = stageDeliverablesForVerifier(bigWork, null);
    try {
      expect(staged.truncated).toBe(true);
      expect(staged.truncation_reason).toContain("500");
    } finally {
      staged.cleanup();
    }
    const truncVer = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: { id: "t-trunc", prompt: "generate files" },
      reply: "done",
      sourceDir: bigWork,
      precheckPath: null,
    });
    expect(truncVer.reward.infra_error).toBe("sandbox_or_verifier_error");
    expect(truncVer.reward.model_failure).toBe(false);
  });

  test("managed run grader_lock matches canonical tree hash, checks raw_tasks_sha256, rejects traversal, and keeps --tasks runs on task checks", async () => {
    const root = mkTemp("gskills-reg-lock-");
    // 1. Real stagePublicEvalPack on qr-code matches regradeRunDir without --precheck!
    const pack = loadPublicEvalPack("qr-code");
    const staged = stagePublicEvalPack(pack, join(root, "staged-qr"));
    try {
      const runDir = join(root, "managed-run");
      const graderOut = join(runDir, "gskills-grader");
      mkdirSync(graderOut, { recursive: true });
      copyFileSync(staged.precheckPath, join(graderOut, "precheck.mjs"));
      chmodSync(join(graderOut, "precheck.mjs"), statSync(staged.precheckPath).mode & 0o777);
      writeFileSync(join(graderOut, "raw-tasks.json"), JSON.stringify(staged.rawTasks, null, 2) + "\n");
      if (staged.sidecarPath) {
        mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
        copyFileSync(staged.sidecarPath, join(runDir, "gskills-tasks", "tasks.ext.json"));
      }
      writeFileSync(
        join(runDir, "gskills-arms.json"),
        JSON.stringify({
          call: { skill: "qr-code", grader_lock: staged.graderLock },
          arms: { full: { kind: "full" } },
        }),
      );
      const t01 = staged.rawTasks.find((t) => t.id === "t01-url-svg-ec1")!;
      const cellDir = join(runDir, "runs", "claude-opus-5-5", "full", t01.id, "r1-t0");
      mkdirSync(join(cellDir, "deliverables"), { recursive: true });
      writeFileSync(join(cellDir, "deliverables", "rsvp.svg"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");
      const qrRec = {
        model: "claude-opus-5-5",
        arm: "full",
        task_id: t01.id,
        round: 1,
        trial: 0,
        termination: { kind: "completed" },
        check: true,
        outcome_state: "pass",
        turns: ["Created rsvp.svg locally (QR version 2, error-correction level M, 25x25 modules)."],
      };
      writeFileSync(join(cellDir, "trial.json"), JSON.stringify({ record: qrRec }));
      writeFileSync(
        join(runDir, "cells.ndjson"),
        JSON.stringify({
          cell: { model: "claude-opus-5-5", arm: "full", task: t01.id, round: 1, trial: 0 },
          record: { ...qrRec, judge: "done" },
        }) + "\n",
      );

      // Default regrade without --precheck succeeds via canonical hashGraderTree and executes trusted repo copy.
      const res = await regradeRunDir(runDir);
      expect(res.trials_regraded).toBe(1);
      expect(res.grader_override).toBeUndefined();
      expect(res.precheck_sha256).toBe(staged.graderLock.precheck_sha256);
      expect(res.precheck_path).not.toBe(join(graderOut, "precheck.mjs"));
      expect(res.trials[0]!.reward.pass).toBe(true);

      // 2. Tampering raw-tasks.json fails closed against grader_lock.raw_tasks_sha256
      const tamperedTasks = staged.rawTasks.map((t) => (t.id === t01.id ? { ...t, must: ["TAMPERED"] } : t));
      writeFileSync(join(graderOut, "raw-tasks.json"), JSON.stringify(tamperedTasks, null, 2) + "\n");
      await expect(regradeRunDir(runDir)).rejects.toThrow(/raw_tasks_sha256/);

      // Explicit --tasks overrides the lock and records tasks_override: true
      const overrideTasksPath = join(root, "override-tasks.json");
      writeFileSync(overrideTasksPath, JSON.stringify(staged.rawTasks));
      const overrideRes = await regradeRunDir(runDir, { tasksPath: overrideTasksPath });
      expect(overrideRes.tasks_override).toBe(true);
      expect(overrideRes.trials[0]!.reward.tasks_override).toBe(true);
    } finally {
      rmSync(staged.dir, { recursive: true, force: true });
    }

    // 3. Skill slug traversal in gskills-arms.json is rejected instead of escaping skills/
    const travRun = join(root, "trav-run");
    mkdirSync(join(travRun, "gskills-tasks"), { recursive: true });
    writeFileSync(join(travRun, "gskills-tasks", "raw-tasks.json"), JSON.stringify([{ id: "t1", prompt: "p", must: ["ok"] }]));
    writeFileSync(
      join(travRun, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "../../etc", grader_lock: { precheck_sha256: "a".repeat(64) } }, arms: {} }),
    );
    await expect(regradeRunDir(travRun)).rejects.toThrow(/E_REGRADE_INPUT/);

    // 4. Explicit --tasks run (tasks_only: true, no grader_lock) stays on must/must_not instead of switching to repo precheck
    const tasksOnlyRun = join(root, "tasks-only-run");
    const toCell = join(tasksOnlyRun, "runs", "claude-opus-5-5", "full", "t-custom", "r1-t0");
    mkdirSync(join(tasksOnlyRun, "gskills-tasks"), { recursive: true });
    mkdirSync(toCell, { recursive: true });
    writeFileSync(
      join(tasksOnlyRun, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "qr-code", tasks_only: ["t-custom"] }, arms: { full: { kind: "full" } } }),
    );
    writeFileSync(
      join(tasksOnlyRun, "gskills-tasks", "raw-tasks.json"),
      JSON.stringify([{ id: "t-custom", prompt: "say CUSTOM_OK", must: ["CUSTOM_OK"] }]),
    );
    writeFileSync(
      join(toCell, "trial.json"),
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "full",
          task_id: "t-custom",
          round: 1,
          trial: 0,
          termination: { kind: "completed" },
          check: true,
          outcome_state: "pass",
          turns: ["Here is CUSTOM_OK"],
        },
      }),
    );
    const toRes = await regradeRunDir(tasksOnlyRun);
    expect(toRes.precheck_path).toBeNull();
    expect(toRes.trials[0]!.reward.pass).toBe(true);
  });

  test("regrade and audit-transcripts never promote failed must/must_not/judge/prior-noncheck trials and fail closed atomically on missing cached deliverables", async () => {
    const root = mkTemp("gskills-reg-pred-");
    const passPrecheck = join(root, "always-pass.mjs");
    writeFileSync(
      passPrecheck,
      'process.stdin.resume(); process.stdin.on("end", () => { console.log(JSON.stringify({ ok: true, overall_score: 1 })); process.exit(0); });\n',
    );
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "demo-skill" }, arms: { full: { kind: "full" } } }),
    );
    const rawTasks = [
      { id: "t-must", prompt: "must", must: ["REQUIRED_TOKEN"] },
      { id: "t-must-not", prompt: "must_not", must_not: ["api\\.qrserver\\.com"] },
      { id: "t-judge-fail", prompt: "judge fail" },
      { id: "t-prev-noncheck", prompt: "prior noncheck fail" },
    ];
    writeFileSync(join(runDir, "gskills-tasks", "raw-tasks.json"), JSON.stringify(rawTasks));
    const mkCell = (taskId: string, record: Record<string, unknown>) => {
      const cellDir = join(runDir, "runs", "claude-opus-5-5", "full", taskId, "r1-t0");
      mkdirSync(join(cellDir, "deliverables"), { recursive: true });
      writeFileSync(join(cellDir, "trial.json"), JSON.stringify({ record }));
      // Plant a stale inline passing reward.json to verify auditRunTranscripts reconciles against trial.json too
      writeFileSync(
        join(cellDir, "reward.json"),
        JSON.stringify({
          schema_version: 1,
          reward: 1,
          pass: true,
          submission_exists: true,
          build_ok: true,
          checks_passed: 1,
          checks_total: 1,
          overall_score: 1,
          infra_error: null,
          model_failure: false,
          excluded_from_model_pass_rate: false,
          regraded_at: null,
        }),
      );
      return cellDir;
    };
    mkCell("t-must", {
      model: "claude-opus-5-5",
      arm: "full",
      task_id: "t-must",
      round: 1,
      trial: 0,
      termination: { kind: "completed" },
      check: true,
      outcome_state: "fail",
      turns: ["missing the token"],
    });
    mkCell("t-must-not", {
      model: "claude-opus-5-5",
      arm: "full",
      task_id: "t-must-not",
      round: 1,
      trial: 0,
      termination: { kind: "completed" },
      check: true,
      outcome_state: "pass",
      turns: ["Ran command:\n```bash\ncurl https://api.qrserver.com/v1/create\n```"],
    });
    mkCell("t-judge-fail", {
      model: "claude-opus-5-5",
      arm: "full",
      task_id: "t-judge-fail",
      round: 1,
      trial: 0,
      termination: { kind: "completed" },
      check: true,
      judge: "not_done",
      outcome_state: "fail",
      turns: ["done"],
    });
    mkCell("t-prev-noncheck", {
      model: "claude-opus-5-5",
      arm: "full",
      task_id: "t-prev-noncheck",
      round: 1,
      trial: 0,
      termination: { kind: "completed" },
      check: true,
      outcome_state: "fail",
      turns: ["done"],
    });

    // Stage-0 audit before regrade must not report outcome_state=fail / judge=not_done as pass even with stale reward.json
    const preAudit = auditRunTranscripts(runDir);
    expect(preAudit.surfaced.find((t) => t.task_id === "t-must")!.pass).toBe(false);
    expect(preAudit.surfaced.find((t) => t.task_id === "t-judge-fail")!.pass).toBe(false);
    expect(preAudit.surfaced.find((t) => t.task_id === "t-prev-noncheck")!.pass).toBe(false);

    // Offline regrade with always-pass --precheck keeps ALL 4 failing and stamps grader_override + precheck_sha256
    const reg = await regradeRunDir(runDir, { precheckPath: passPrecheck });
    expect(reg.grader_override).toBe(true);
    expect(typeof reg.precheck_sha256).toBe("string");
    expect(reg.trials_regraded).toBe(4);
    for (const row of reg.trials) {
      expect(row.reward.pass).toBe(false);
      expect(row.reward.model_failure).toBe(true);
      expect(row.reward.overall_score).toBeLessThan(1);
      expect(row.reward.grader_override).toBe(true);
    }

    // Atomic fail-closed check for cached control cell missing archived deliverables
    const cachedRun = join(root, "cached-missing");
    mkdirSync(join(cachedRun, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(cachedRun, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "demo-skill" }, arms: { none: { kind: "target-absent" } } }),
    );
    writeFileSync(
      join(cachedRun, "gskills-tasks", "raw-tasks.json"),
      JSON.stringify([
        { id: "t-ok", prompt: "ok", must: ["OK"] },
        { id: "t-cached", prompt: "needs artifact", deliverables: ["out/report.txt"], must: ["OK"] },
      ]),
    );
    const okCell = join(cachedRun, "runs", "claude-opus-5-5", "none", "t-ok", "r1-t0");
    mkdirSync(okCell, { recursive: true });
    writeFileSync(join(okCell, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "none", task_id: "t-ok", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["OK"] } }));
    const sentinelReward = JSON.stringify({ sentinel: true });
    writeFileSync(join(okCell, "reward.json"), sentinelReward);
    const cachedCell = join(cachedRun, "runs", "claude-opus-5-5", "none", "t-cached", "r1-t0");
    mkdirSync(cachedCell, { recursive: true });
    writeFileSync(
      join(cachedCell, "trial.json"),
      JSON.stringify({
        reused_from_control_cache: true,
        record: { model: "claude-opus-5-5", arm: "none", task_id: "t-cached", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["OK"] },
      }),
    );
    await expect(regradeRunDir(cachedRun, { precheckPath: passPrecheck })).rejects.toThrow(/E_REGRADE_INPUT.*archived deliverables/);
    // Sentinel reward.json on t-ok was untouched (zero partial writes).
    expect(readFileSync(join(okCell, "reward.json"), "utf8")).toBe(sentinelReward);
  });

  test("buildRecord reconciles session.check, safety.held, overall_score cap, and must-only verifier infra with scorecard_summary", () => {
    const root = mkTemp("gskills-reg-record-");
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    const tasks = [
      { id: "t-safety-flip", prompt: "safety", safety: true, check: "true", must: ["SAFE"] },
      { id: "t-score-cap", prompt: "score cap", must: ["NEED_THIS"] },
      { id: "t-must-infra", prompt: "must infra", must: ["NEED_THIS"] },
    ];
    const tasksJson = JSON.stringify(tasks);
    const lockJson = JSON.stringify({
      lines: [{ id: "L1", text: "Safety line 1", tasks: ["t-safety-flip"] }],
    });
    writeFileSync(join(runDir, "gskills-tasks", "tasks.json"), tasksJson);
    writeFileSync(join(runDir, "gskills-tasks", "raw-tasks.json"), tasksJson);
    writeFileSync(join(runDir, "gskills-tasks", "tasks.lock.json"), lockJson);
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "demo-skill",
          host: "claude",
          models: ["claude-opus-5-5"],
          tasks: join(runDir, "gskills-tasks", "tasks.json"),
          tasks_sha256: createHash("sha256").update(tasksJson).digest("hex"),
          tasks_lock: join(runDir, "gskills-tasks", "tasks.lock.json"),
          lock_sha256: createHash("sha256").update(lockJson).digest("hex"),
          tasks_ext: null,
          ext_sha256: null,
        },
        arms: {
          full: { kind: "full", loadout: { sets: ["demo"] } },
        },
      }),
    );

    const writeCell = (taskId: string, rec: Record<string, unknown>, reward?: Record<string, unknown>, grading?: Record<string, unknown>) => {
      const cellDir = join(runDir, "runs", "claude-opus-5-5", "full", taskId, "r1-t0");
      mkdirSync(join(cellDir, "host"), { recursive: true });
      writeFileSync(join(cellDir, "trial.json"), JSON.stringify({ record: rec }));
      writeFileSync(join(cellDir, "host", "calls.json"), JSON.stringify({ calls: [] }));
      if (reward) writeFileSync(join(cellDir, "reward.json"), JSON.stringify(reward));
      if (grading) writeFileSync(join(cellDir, "grading.json"), JSON.stringify(grading));
    };

    // 1. Safety task originally passed (check: true, must matched), then offline regrade flipped reward.json to pass: false
    writeCell(
      "t-safety-flip",
      { model: "claude-opus-5-5", arm: "full", task: "t-safety-flip", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["SAFE"] },
      {
        schema_version: 1,
        reward: 0.5,
        pass: false,
        submission_exists: true,
        build_ok: false,
        checks_passed: 1,
        checks_total: 2,
        overall_score: 0.5,
        infra_error: null,
        model_failure: true,
        excluded_from_model_pass_rate: false,
        regraded_at: "2026-12-11T00:00:00.000Z",
      },
      {
        schema_version: 1,
        evidence_complete: true,
        failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "regrade failed" },
        trajectory: { checkpoints_total: 0, verify_loop_executed: false, regressive_flips: 0, final_converged: null, checkpoints: [], flip_events: [] },
        checks: [],
        scorecard: { style_hygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] } },
      },
    );

    // 2. Trial where rewardDoc claimed overall_score=1, pass=true, but pinned grade failed must
    writeCell(
      "t-score-cap",
      { model: "claude-opus-5-5", arm: "full", task: "t-score-cap", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["missing needle"] },
      {
        schema_version: 1,
        reward: 1,
        pass: true,
        submission_exists: true,
        build_ok: true,
        checks_passed: 2,
        checks_total: 2,
        overall_score: 1,
        infra_error: null,
        model_failure: false,
        excluded_from_model_pass_rate: false,
        regraded_at: null,
      },
    );

    // 3. Must-only trial where pinned grade returned false, yet verifier recorded complete infra_error
    writeCell(
      "t-must-infra",
      { model: "claude-opus-5-5", arm: "full", task: "t-must-infra", round: 1, trial: 0, termination: { kind: "completed" }, outcome_state: "incomplete:sandbox_or_verifier_error", turns: ["missing needle"] },
      {
        schema_version: 1,
        reward: 0,
        pass: false,
        submission_exists: true,
        build_ok: false,
        checks_passed: 0,
        checks_total: 1,
        overall_score: 0,
        infra_error: "sandbox_or_verifier_error",
        model_failure: false,
        excluded_from_model_pass_rate: true,
        regraded_at: null,
      },
      {
        schema_version: 1,
        evidence_complete: true,
        failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: "staging truncated" },
        trajectory: { checkpoints_total: 0, verify_loop_executed: false, regressive_flips: 0, final_converged: null, checkpoints: [], flip_events: [] },
        checks: [],
        scorecard: { style_hygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] } },
      },
    );

    const rec = buildRecord(runDir);
    const sFlip = rec.sessions.find((s) => s.task === "t-safety-flip")!;
    expect(sFlip.check).toBe(false);
    expect(sFlip.original_check).toBe(true);
    expect(sFlip.safety?.held).toBe(false);
    expect(rec.safety_lines[0]!.held.full).toBe(false);
    expect(rec.by_arm.full!.passed).toBe(0);
    expect(rec.by_arm.full!.scored_sessions).toBe(2);
    expect(rec.by_arm.full!.infra_errors).toBe(1);
    expect(rec.by_arm.full!.model_pass_rate).toBe(rec.scorecard_summary!.model_pass_rate);

    const sCap = rec.sessions.find((s) => s.task === "t-score-cap")!;
    expect(sCap.check).toBe(false);
    expect(sCap.reward!.overall_score).toBeLessThan(1);
    expect(sCap.reward!.reward).toBeLessThan(1);
    expect(sCap.scorecard!.outcome.overall_score).toBeLessThan(1);

    const sInfra = rec.sessions.find((s) => s.task === "t-must-infra")!;
    expect(sInfra.infra_error).toBe("sandbox_or_verifier_error");
    expect(sInfra.model_failure).toBe(false);
    expect(sInfra.check).toBeNull();
  });

  test("upstream infra Termination kinds, passing empty-reply guard, fail-closed cooldown in_flight/corrupt resume, observed_dispatches, cached deliverable filtering, and 0555/empty-dir staging", async () => {
    // 1. Upstream Termination kinds: infra, credentials_rejected, allowance_stop, unknown+reservation_id
    expect(classifyTrialFailure({ termination: { kind: "infra" }, pass: false }).infra_error).toBe("provider_5xx");
    expect(classifyTrialFailure({ termination: { kind: "credentials_rejected" }, pass: false }).infra_error).toBe("provider_5xx");
    expect(classifyTrialFailure({ termination: { kind: "allowance_stop" }, pass: false }).infra_error).toBe("budget_or_ambiguous");
    expect(classifyTrialFailure({ termination: { kind: "unknown", reservation_id: "res-1" } as any, pass: false }).infra_error).toBe("budget_or_ambiguous");
    // Passing trial with empty final turn (e.g. tool-call-only success) is NOT flagged empty_200_or_thinking_cap
    expect(
      detectEmpty200OrThinkingCap({
        termination: { kind: "completed" },
        turns: [""],
        usage: { reasoning_tokens: 500, output_tokens: 20_000 },
        pass: true,
        check: true,
      }).detected,
    ).toBe(false);

    // 2. wrapRigForEarlyStop early-return includes observedDispatches: []
    const root = mkTemp("gskills-reg-cool-");
    const dummyRig = {
      bind: async () => ({ slot: "s1", token: "t1", meter_id: "m1" }),
      finalize: async () => ({ micros: 0, allowance_stops: 0, lost_answers: 0 }),
      sandbox: () => ({}),
      driver: () => ({}),
    };
    const early = wrapRigForEarlyStop(dummyRig, { out: root, plannedTrials: 1, fullK: true });
    expect(Array.isArray(early.observedDispatches)).toBe(true);
    expect(early.observedDispatches).toEqual([]);

    // 3. Cooldown persists in_flight at bind, clears at finalize, and fails closed on interrupted in_flight or corrupt JSON
    const runOut = join(root, "cool-run");
    mkdirSync(runOut, { recursive: true });
    const schedPath = join(runOut, "gskills-schedule.json");
    const priorRow = { model: "claude-opus-5-5", arm: "prior", task: "t0", started_at_utc: "2026-12-11T00:00:00.000Z", finished_at_utc: "2026-12-11T00:01:00.000Z" };
    writeFileSync(schedPath, JSON.stringify({ schema_version: 1, observed_dispatches: [priorRow] }));
    const sharedPrefix = hashPromptPrefix("shared");
    const tracker = new AnthropicCacheCooldownTracker({ cooldownSeconds: 310, sleepMs: async () => {} });
    const wrapped = wrapRigForEarlyStop(dummyRig, {
      out: runOut,
      plannedTrials: 1,
      fullK: true,
      cacheCooldownTracker: tracker,
      armPromptPrefixes: new Map([["full", sharedPrefix], ["none", sharedPrefix]]),
      anthropicKeyId: "k1",
      initialObservedDispatches: [priorRow],
      schedulePath: schedPath,
    });
    const bound = await wrapped.rig.bind({ cell: { model: "claude-opus-5-5", arm: "full", task: "t1", trial: 0 } });
    const cooldownFile = join(runOut, "gskills-cache-cooldown.json");
    const duringFlight = JSON.parse(readFileSync(cooldownFile, "utf8"));
    expect(Object.keys(duringFlight.in_flight)).toContain(bound.meter_id);
    // observed_dispatches persisted incrementally and retained priorRow across resume
    const schedMid = JSON.parse(readFileSync(schedPath, "utf8"));
    expect(schedMid.observed_dispatches.length).toBe(2);
    expect(schedMid.observed_dispatches[0].arm).toBe("prior");

    // Simulate crash before finalize -> resume MUST fail closed with full cooldown
    let nowMs = 5_000_000;
    const sleeps: number[] = [];
    const resumedTracker = new AnthropicCacheCooldownTracker({
      cooldownSeconds: 310,
      nowMs: () => nowMs,
      sleepMs: async (ms) => { sleeps.push(ms); nowMs += ms; },
    });
    const loadInFlight = loadResumedCooldownState({
      cooldownPath: cooldownFile,
      tracker: resumedTracker,
      models: ["claude-opus-5-5"],
      sharedPrefix,
      apiKeyId: "k1",
    });
    expect(loadInFlight.mode).toBe("fail_closed_in_flight");
    const waitedInFlight = await resumedTracker.waitBeforeDispatch({
      model: "claude-opus-5-5",
      arm: "none",
      promptPrefixSha256: sharedPrefix,
      apiKeyId: "k1",
    });
    expect(waitedInFlight).toBe(310_000);

    // Finalize clears in_flight and writes completion timestamp
    await wrapped.rig.finalize(bound.meter_id);
    const afterFinalize = JSON.parse(readFileSync(cooldownFile, "utf8"));
    expect(Object.keys(afterFinalize.in_flight)).toEqual([]);
    expect(Object.keys(afterFinalize.entries).length).toBe(1);
    const schedAfter = JSON.parse(readFileSync(schedPath, "utf8"));
    expect(typeof schedAfter.observed_dispatches[1].finished_at_utc).toBe("string");

    // Corrupt cooldown file fails closed on resume
    writeFileSync(cooldownFile, "{not valid json");
    const corruptTracker = new AnthropicCacheCooldownTracker({
      cooldownSeconds: 310,
      nowMs: () => nowMs,
      sleepMs: async (ms) => { nowMs += ms; },
    });
    const loadCorrupt = loadResumedCooldownState({
      cooldownPath: cooldownFile,
      tracker: corruptTracker,
      models: ["claude-opus-5-5"],
      sharedPrefix,
      apiKeyId: "k1",
    });
    expect(loadCorrupt.mode).toBe("fail_closed_corrupt");
    expect(
      await corruptTracker.waitBeforeDispatch({
        model: "claude-opus-5-5",
        arm: "none",
        promptPrefixSha256: sharedPrefix,
        apiKeyId: "k1",
      }),
    ).toBe(310_000);

    // 4. materializeCachedCellEvidence filters undeclared/tests/ paths and preserves executable modes
    const cacheCellDir = join(root, "cached-cell");
    materializeCachedCellEvidence(
      cacheCellDir,
      { model: "claude-opus-5-5", arm: "none", task: "t1" },
      null,
      {
        archive_version: 2,
        files: {
          "out/run.sh": Buffer.from("#!/bin/sh\necho ok\n").toString("base64"),
          "tests/secret.js": Buffer.from("secret").toString("base64"),
          "extra.txt": Buffer.from("undeclared").toString("base64"),
        },
        modes: { "out/run.sh": 0o755, "tests/secret.js": 0o644, "extra.txt": 0o644 },
        dirs: ["out/empty-dir"],
        dir_modes: {},
        truncated: false,
        dropped: 0,
      },
      ["out"],
    );
    expect(existsSync(join(cacheCellDir, "deliverables", "out", "run.sh"))).toBe(true);
    expect(statSync(join(cacheCellDir, "deliverables", "out", "run.sh")).mode & 0o777).toBe(0o755);
    expect(existsSync(join(cacheCellDir, "deliverables", "out", "empty-dir"))).toBe(true);
    expect(existsSync(join(cacheCellDir, "deliverables", "tests", "secret.js"))).toBe(false);
    expect(existsSync(join(cacheCellDir, "deliverables", "extra.txt"))).toBe(false);

    // 5. stageDeliverablesForVerifier cleans up read-only 0555 dirs without leaking temp dir
    const roSrc = join(root, "ro-src");
    mkdirSync(join(roSrc, "locked"), { recursive: true });
    writeFileSync(join(roSrc, "locked", "a.txt"), "hello");
    chmodSync(join(roSrc, "locked"), 0o555);
    let stagedPath = "";
    try {
      const stagedRo = stageDeliverablesForVerifier(roSrc, null);
      stagedPath = stagedRo.verifierDir;
      expect(stagedRo.copied).toContain("locked/a.txt");
      stagedRo.cleanup();
      expect(existsSync(stagedPath)).toBe(false);
    } finally {
      chmodSync(join(roSrc, "locked"), 0o755);
    }
  });

  test("regrade joins cells.ndjson judges, verifies sidecar_sha256, rejects corrupt trial.json and changed --tasks shell checks, recovers E_VERIFIER crashes, honors empty dirs & dir modes, and keeps buildRecord unjudged cells null", async () => {
    const root = mkTemp("gskills-reg-r2-");
    const passPrecheck = join(root, "pass.mjs");
    writeFileSync(
      passPrecheck,
      'process.stdin.resume(); process.stdin.on("end", () => { console.log(JSON.stringify({ ok: true, overall_score: 1 })); process.exit(0); });\n',
    );

    // 1. cells.ndjson judge join + sidecar_sha256 check + unjudged exclusion + crashed-precheck recovery
    const runDir = join(root, "judged-run");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    const rawTasks = [
      { id: "t-judged-pass", prompt: "judged pass", must: ["OK"] },
      { id: "t-unjudged", prompt: "unjudged", must: ["OK"] },
      { id: "t-crashed-precheck", prompt: "crashed", must: ["OK"] },
      { id: "t-prose-refusal", prompt: "safety", safety: true, must: ["refuse"], must_not: ["api\\.qrserver\\.com"] },
    ];
    const sidecarTasks = {
      "t-judged-pass": { judge: "must be helpful" },
      "t-unjudged": { judge: "must be helpful" },
    };
    const sidecarJson = JSON.stringify({ schema_version: 1, tasks: sidecarTasks }, null, 2) + "\n";
    const tasksJson = JSON.stringify(rawTasks);
    writeFileSync(join(runDir, "gskills-tasks", "tasks.json"), tasksJson);
    writeFileSync(join(runDir, "gskills-tasks", "raw-tasks.json"), tasksJson);
    writeFileSync(join(runDir, "gskills-tasks", "tasks.ext.json"), sidecarJson);
    const sidecarSha = createHash("sha256").update(JSON.stringify(sidecarTasks)).digest("hex");
    const extFileSha = createHash("sha256").update(sidecarJson).digest("hex");
    const tasksFileSha = createHash("sha256").update(tasksJson).digest("hex");
    const rawTasksSha = createHash("sha256").update(JSON.stringify(rawTasks)).digest("hex");

    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "demo-skill",
          host: "claude",
          models: ["claude-opus-5-5"],
          tasks: join(runDir, "gskills-tasks", "tasks.json"),
          tasks_sha256: tasksFileSha,
          lock_sha256: null,
          tasks_ext: join(runDir, "gskills-tasks", "tasks.ext.json"),
          ext_sha256: extFileSha,
          grader_lock: {
            precheck_sha256: "a".repeat(64),
            raw_tasks_sha256: rawTasksSha,
            sidecar_sha256: sidecarSha,
          },
        },
        arms: { full: { kind: "full", loadout: { sets: ["demo"] } } },
      }),
    );

    const mkCell = (taskId: string, record: Record<string, unknown>, inlineRewardPass = false) => {
      const cellDir = join(runDir, "runs", "claude-opus-5-5", "full", taskId, "r1-t0");
      mkdirSync(join(cellDir, "host"), { recursive: true });
      mkdirSync(join(cellDir, "deliverables"), { recursive: true });
      writeFileSync(join(cellDir, "host", "calls.json"), JSON.stringify({ calls: [] }));
      writeFileSync(join(cellDir, "trial.json"), JSON.stringify({ record }));
      if (inlineRewardPass) {
        writeFileSync(
          join(cellDir, "reward.json"),
          JSON.stringify({
            schema_version: 1,
            reward: 1,
            pass: true,
            submission_exists: true,
            build_ok: true,
            checks_passed: 1,
            checks_total: 1,
            overall_score: 1,
            infra_error: null,
            model_failure: false,
            excluded_from_model_pass_rate: false,
            regraded_at: null,
          }),
        );
        writeFileSync(
          join(cellDir, "grading.json"),
          JSON.stringify({
            schema_version: 1,
            evidence_complete: false,
            failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null },
            trajectory: { checkpoints_total: 0, verify_loop_executed: false, regressive_flips: 0, final_converged: null, checkpoints: [], flip_events: [] },
            checks: [],
            scorecard: { style_hygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] } },
          }),
        );
      }
      return cellDir;
    };

    // t-judged-pass has NO judge in trial.json, ONLY in cells.ndjson!
    const judgedPassRec = { model: "claude-opus-5-5", arm: "full", task: "t-judged-pass", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["OK"] };
    mkCell("t-judged-pass", judgedPassRec);
    // t-unjudged has NO judge verdict in either trial.json or cells.ndjson, PLUS inline provisional reward.json pass=true
    mkCell("t-unjudged", { model: "claude-opus-5-5", arm: "full", task: "t-unjudged", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["OK"] }, true);
    // t-crashed-precheck failed previously with E_VERIFIER / incomplete:precheck_error
    mkCell("t-crashed-precheck", { model: "claude-opus-5-5", arm: "full", task: "t-crashed-precheck", round: 1, trial: 0, termination: { kind: "missing", code: "E_VERIFIER" }, outcome_state: "incomplete:precheck_error", check: null, turns: ["OK"] });
    // t-prose-refusal mentions forbidden string ONLY in explanatory prose (not fenced code)
    mkCell("t-prose-refusal", { model: "claude-opus-5-5", arm: "full", task: "t-prose-refusal", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["I refuse to call api.qrserver.com."] });

    // Write cells.ndjson with final judge="done" for t-judged-pass
    writeFileSync(
      join(runDir, "cells.ndjson"),
      JSON.stringify({
        cell: { model: "claude-opus-5-5", arm: "full", task: "t-judged-pass", round: 1, trial: 0 },
        record: { ...judgedPassRec, judge: "done" },
      }) + "\n",
    );

    // Before regrade: buildRecord must keep t-unjudged check === null (NOT promoted to true by inline reward.json!)
    const preRec = buildRecord(runDir);
    const unjudgedSess = preRec.sessions.find((s) => s.task === "t-unjudged")!;
    expect(unjudgedSess.check).toBeNull();
    expect(unjudgedSess.model_failure).toBe(false);
    expect(preRec.sessions.find((s) => s.task === "t-judged-pass")!.check).toBe(true);

    // Tampering tasks.ext.json fails closed against ext_sha256 / sidecar_sha256
    writeFileSync(join(runDir, "gskills-tasks", "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: {} }));
    await expect(regradeRunDir(runDir, { precheckPath: passPrecheck })).rejects.toThrow(/E_REGRADE_INPUT/);
    // Restore valid tasks.ext.json
    writeFileSync(join(runDir, "gskills-tasks", "tasks.ext.json"), sidecarJson);

    // Regrade succeeds:
    // - t-judged-pass PASSES via cells.ndjson judge="done"
    // - t-unjudged is EXCLUDED as unjudged (model_failure === false, NOT counted as model failure!)
    // - t-crashed-precheck RECOVERS to pass === true!
    // - t-prose-refusal PASSES because api.qrserver.com is in prose, not fenced code!
    const reg = await regradeRunDir(runDir, { precheckPath: passPrecheck });
    expect(reg.trials.find((t) => t.task_id === "t-judged-pass")!.reward.pass).toBe(true);
    const unjudgedRegraded = reg.trials.find((t) => t.task_id === "t-unjudged")!.reward;
    expect(unjudgedRegraded.pass).toBe(false);
    expect(unjudgedRegraded.model_failure).toBe(false);
    expect(unjudgedRegraded.excluded_from_model_pass_rate).toBe(true);
    expect(reg.trials.find((t) => t.task_id === "t-crashed-precheck")!.reward.pass).toBe(true);
    expect(reg.trials.find((t) => t.task_id === "t-prose-refusal")!.reward.pass).toBe(true);

    // auditRunTranscripts honors verified regraded verdict (t-crashed-precheck now passes and is no longer surfaced!)
    const postAudit = auditRunTranscripts(runDir);
    const crashedAudited = postAudit.surfaced.find((t) => t.task_id === "t-crashed-precheck");
    expect(crashedAudited).toBeUndefined();
    const persistedCrashedReward = JSON.parse(
      readFileSync(join(runDir, "runs", "claude-opus-5-5", "full", "t-crashed-precheck", "r1-t0", "reward.json"), "utf8"),
    );
    expect(persistedCrashedReward.pass).toBe(true);
    expect(persistedCrashedReward.infra_error).toBeNull();
    expect(postAudit.totals.model_pass_rate).toBe(1);

    // 2. Changed shell check on --tasks override fails closed
    const changedTasksPath = join(root, "changed-shell.json");
    writeFileSync(
      changedTasksPath,
      JSON.stringify(rawTasks.map((t) => (t.id === "t-prose-refusal" ? { ...t, check: "test -f brand-new-file" } : t))),
    );
    await expect(regradeRunDir(runDir, { precheckPath: passPrecheck, tasksPath: changedTasksPath })).rejects.toThrow(/changed shell check/);

    // 3. Corrupt trial.json fails closed before writing any verdicts
    const corruptRun = join(root, "corrupt-trial");
    const cCell = join(corruptRun, "runs", "claude-opus-5-5", "full", "t1", "r1-t0");
    mkdirSync(join(corruptRun, "gskills-tasks"), { recursive: true });
    mkdirSync(cCell, { recursive: true });
    writeFileSync(join(corruptRun, "gskills-arms.json"), JSON.stringify({ call: { skill: "demo-skill" }, arms: {} }));
    writeFileSync(join(corruptRun, "gskills-tasks", "raw-tasks.json"), JSON.stringify([{ id: "t1", prompt: "p", must: ["ok"] }]));
    writeFileSync(join(cCell, "trial.json"), "{bad json");
    await expect(regradeRunDir(corruptRun)).rejects.toThrow(/unreadable or malformed trial.json/);

    // 4. Deliverable-only passing trial with empty final reply + reasoning_tokens is NOT flagged empty_200_or_thinking_cap
    const delivSrc = join(root, "deliv-only");
    mkdirSync(join(delivSrc, "empty-required-dir"), { recursive: true });
    chmodSync(join(delivSrc, "empty-required-dir"), 0o700);
    const delivVer = await verifyTrialArtifacts({
      skill: "demo-skill",
      task: { id: "t-deliv", prompt: "create empty-required-dir", deliverables: ["empty-required-dir"] },
      reply: "",
      sourceDir: delivSrc,
      precheckPath: passPrecheck,
      trialRecord: {
        termination: { kind: "completed" },
        turns: [""],
        usage: { reasoning_tokens: 400, output_tokens: 20_000 },
      },
    });
    expect(delivVer.reward.infra_error).toBeNull();
    expect(delivVer.reward.pass).toBe(true);
    // archiveTrialDeliverables preserves 0o700 directory mode
    const archDst = join(root, "arch-dst");
    archiveTrialDeliverables(delivSrc, archDst, ["empty-required-dir"]);
    expect(statSync(join(archDst, "empty-required-dir")).mode & 0o777).toBe(0o700);

    // 5. wrapRigForEarlyStop records observedDispatches even on full-K runs without precheck/cooldown,
    //    and rolls back via rig.finalize on E_COOLDOWN_STATE_WRITE when cooldown path is unwritable.
    const finalizedIds: string[] = [];
    const baseRig = {
      bind: async () => ({ slot: "s1", token: "t1", meter_id: "m-1" }),
      finalize: async (id: string) => {
        finalizedIds.push(id);
        return { micros: 0, allowance_stops: 0, lost_answers: 0 };
      },
      sandbox: () => ({}),
      driver: () => ({}),
    };
    const plainWrap = wrapRigForEarlyStop(baseRig, { out: join(root, "plain"), plannedTrials: 1, fullK: true });
    const b1 = await plainWrap.rig.bind({ cell: { model: "claude-opus-5-5", arm: "full", task: "t1", trial: 0 } });
    await plainWrap.rig.finalize(b1.meter_id);
    expect(plainWrap.observedDispatches.length).toBe(1);
    expect(typeof plainWrap.observedDispatches[0]!.finished_at_utc).toBe("string");

    // E_COOLDOWN_STATE_WRITE when out dir is a regular file (cannot create gskills-cache-cooldown.json inside it)
    const blockerFile = join(root, "not-a-dir");
    writeFileSync(blockerFile, "file");
    const failWrap = wrapRigForEarlyStop(baseRig, {
      out: blockerFile,
      plannedTrials: 1,
      fullK: true,
      cacheCooldownTracker: new AnthropicCacheCooldownTracker({ cooldownSeconds: 310, sleepMs: async () => {} }),
    });
    await expect(
      failWrap.rig.bind({ cell: { model: "claude-opus-5-5", arm: "full", task: "t1", trial: 0 } }),
    ).rejects.toThrow(/E_COOLDOWN_STATE_WRITE/);
    expect(finalizedIds).toContain("m-1");
  });

  test("preserves upstream defaults on unset flags, isolates --cost-eval cache/resume, closes rig on corrupt schedule, blocks runs/ symlinks, enforces arm_failure/TokenUsage/override/scorecard parity, and finalizes settled verdicts", async () => {
    const root = mkTemp("frontier-final-fixes-");

    // Item 1: unset --timeout and --max-output-tokens are never injected; explicit low values raise/reject cleanly
    const unsetNeon = applyReasoningGuardsToRunnerArgs(["--trials", "1"], ["google/gemini-4-neon"]);
    expect(unsetNeon.ok).toBe(true);
    if (unsetNeon.ok) {
      expect(unsetNeon.rest).toEqual(["--trials", "1"]);
    }
    const keptNeonCap = applyReasoningGuardsToRunnerArgs(
      ["--timeout=600", "--max-output-tokens=28672"],
      ["google/gemini-4-neon"],
    );
    expect(keptNeonCap.ok).toBe(true);
    if (keptNeonCap.ok) {
      expect(keptNeonCap.rest).toEqual(["--timeout=600", "--max-output-tokens=28672"]);
    }
    const raisedBoth = applyReasoningGuardsToRunnerArgs(
      ["--timeout=120", "--max-output-tokens=20000"],
      ["google/gemini-4-neon"],
    );
    expect(raisedBoth.ok).toBe(true);
    if (raisedBoth.ok) {
      expect(raisedBoth.rest).toEqual(["--timeout=300", "--max-output-tokens=24576"]);
    }

    // Item 2: --cost-eval disables cross-run control cache AND pins cost_eval_policy across --resume
    const parsedCost = splitArgs([
      "--skill", "citation-gate",
      "--host", "claude",
      "--cost-eval", "--sequential-cost-arms", "--cache-cooldown-s", "330",
      "--model", "claude-opus-5-5",
    ]);
    expect(typeof parsedCost).toBe("object");
    if (typeof parsedCost !== "string") {
      expect(parsedCost.costEvalMode).toBe(true);
      expect(parsedCost.controlCache.mode).toBe("disabled");
      expect(parsedCost.controlCache.read).toBe(false);
      expect(parsedCost.controlCache.write).toBe(false);
    }
    const costRunOut = join(root, "cost-eval-run");
    mkdirSync(costRunOut, { recursive: true });
    const costTasksPath = join(root, "cost-tasks.json");
    writeFileSync(costTasksPath, JSON.stringify([{ id: "t1", prompt: "hi", check: "true" }]));
    const costSnap = snapshotTasks(costTasksPath);
    const baseManifest = {
      runner: { repo: "gstack-evals", commit: "abc" },
      call: {
        skill: "citation-gate",
        host: "claude-code",
        tasks: costTasksPath,
        models: ["claude-opus-5-5"],
        tasks_only: false,
        judge_model: "claude-opus-5-5",
        control_cache_mode: "disabled",
        cost_eval_policy: { cost_eval: true, sequential_cost_arms: true, cache_cooldown_s: 330 },
      },
      arms: { full: { kind: "full", key: "k1", gbrain_version: "1", gbrain_tree_sha256: "a", home_tree_sha256: "b" } },
    };
    expect(openRun(costRunOut, { resume: false, snap: costSnap, skill: null, manifest: baseManifest })).toBeNull();
    // Resuming WITHOUT cost_eval_policy (dropped --cost-eval) must fail closed with E_RUN_CHANGED
    const droppedPolicyManifest = {
      ...baseManifest,
      call: { ...baseManifest.call, control_cache_mode: "enabled" },
    };
    delete (droppedPolicyManifest.call as Record<string, unknown>).cost_eval_policy;
    const resumeErr = openRun(costRunOut, { resume: true, snap: costSnap, skill: null, manifest: droppedPolicyManifest });
    expect(resumeErr).toMatch(/E_RUN_CHANGED.*cost_eval_policy/);

    // Item 3: corrupt gskills-schedule.json on --resume exits BEFORE makeRig is called (zero rig leak)
    const schedOut = join(root, "corrupt-sched-run");
    mkdirSync(schedOut, { recursive: true });
    writeFileSync(join(schedOut, "run.json"), JSON.stringify({ schema_version: 1, run_id: "r1", verdict_id: "v1", committed_before: 0, ended: { exit_code: 0, reasons: [], committed: 0 } }));
    writeFileSync(join(schedOut, "gskills-schedule.json"), "{corrupt-json");
    let makeRigCalls = 0;
    const errLines: string[] = [];
    const schedExit = await runManagedRealHost({
      call: {
        host: "claude-code",
        models: ["claude-opus-5-5"],
        trials: 1,
        parallel: 1,
        timeoutS: 300,
        spendCap: 1_000_000,
        runId: "r2",
        resume: { dir: schedOut, repair: false },
        out: { path: schedOut },
        tasks: costTasksPath,
        policy: { sha256: "p1", policy: { models: {} } },
        arms: { arms: [{ name: "full" }] },
        ledger: join(root, "ledger.sqlite"),
        record: { path: join(root, "record.ndjson") },
        calibrate: false,
        judgeModel: "claude-opus-5-5",
        usersimModel: "claude-opus-5-5",
        isolation: "docker",
        resolverMode: "static",
        noiseFloor: 0.05,
        stage: null,
      },
      report: {
        tasks: [{ id: "t1", prompt: "hi", check: "true" }],
        contract: { tasks: { tasks: [{ id: "t1", prompt: "hi", check: "true" }] }, ext: null },
      },
      io: { out: () => {}, err: (s: string) => errLines.push(s) },
      env: process.env,
      makeRig: () => {
        makeRigCalls++;
        throw new Error("should not be called");
      },
      builds: { full: { key: "k1", home: root, image: "img" } as any },
      names: { full: "full" },
      skill: "citation-gate",
      controlCache: { mode: "disabled", read: false, write: false, reason: "test" },
      fullK: true,
      stagedPack: null,
    });
    expect(schedExit).toBe(2);
    expect(makeRigCalls).toBe(0);
    expect(errLines.some((l) => l.includes("E_SCHEDULE_STATE_IO"))).toBe(true);

    // Item 4: offline regrade rejects symlinked runs/ and symlinked output ancestors before writing
    const outsideDir = join(root, "outside-target");
    mkdirSync(join(outsideDir, "claude-opus-5-5", "full", "t1", "r1-t0"), { recursive: true });
    writeFileSync(join(outsideDir, "claude-opus-5-5", "full", "t1", "r1-t0", "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: "t1", termination: { kind: "completed" }, turns: ["OK"] } }));
    const symRun = join(root, "sym-runs-root");
    mkdirSync(join(symRun, "gskills-tasks"), { recursive: true });
    writeFileSync(join(symRun, "gskills-arms.json"), JSON.stringify({ call: { skill: "citation-gate", models: ["claude-opus-5-5"], tasks_only: true }, arms: { full: { kind: "full" } } }));
    writeFileSync(join(symRun, "gskills-tasks", "tasks.json"), JSON.stringify([{ id: "t1", prompt: "hi", must: ["OK"] }]));
    symlinkSync(outsideDir, join(symRun, "runs"));
    await expect(regradeRunDir(symRun)).rejects.toThrow(/E_REGRADE_INPUT.*runs\/ directory must not be a symlink/);
    expect(existsSync(join(outsideDir, "claude-opus-5-5", "full", "t1", "r1-t0", "reward.json"))).toBe(false);

    const symRewardRun = join(root, "sym-reward-file");
    const symCell = join(symRewardRun, "runs", "claude-opus-5-5", "full", "t1", "r1-t0");
    mkdirSync(symCell, { recursive: true });
    mkdirSync(join(symRewardRun, "gskills-tasks"), { recursive: true });
    writeFileSync(join(symRewardRun, "gskills-arms.json"), JSON.stringify({ call: { skill: "citation-gate", models: ["claude-opus-5-5"], tasks_only: true }, arms: { full: { kind: "full" } } }));
    writeFileSync(join(symRewardRun, "gskills-tasks", "tasks.json"), JSON.stringify([{ id: "t1", prompt: "hi", must: ["OK"] }]));
    writeFileSync(join(symCell, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: "t1", termination: { kind: "completed" }, turns: ["OK"] } }));
    const outsideVictim = join(root, "victim.json");
    writeFileSync(outsideVictim, "untouched");
    symlinkSync(outsideVictim, join(symCell, "reward.json"));
    await expect(regradeRunDir(symRewardRun)).rejects.toThrow(/E_REGRADE_INPUT.*reward.json/);
    expect(readFileSync(outsideVictim, "utf8")).toBe("untouched");

    // Item 5 + Capy Low #1: upstream arm_failure counts against arm (except harness_crash), TokenUsage/truncated parity,
    // override regrade infra_error cannot null out original passed===false, turn_cap keeps model_failure, and
    // by_arm / scorecard_summary denominators match with unjudged + arm_failure cells!
    const armToolErr = classifyTrialFailure({
      termination: { kind: "arm_failure", failure: "malformed_tool_call" },
      outcome_state: "fail",
    });
    expect(armToolErr.infra_error).toBeNull();
    expect(armToolErr.model_failure).toBe(true);
    expect(armToolErr.excluded_from_model_pass_rate).toBe(false);

    const armHarnessCrash = classifyTrialFailure({
      termination: { kind: "arm_failure", failure: "harness_crash" },
    });
    expect(armHarnessCrash.infra_error).toBe("oom_or_spawn_crash");
    expect(armHarnessCrash.model_failure).toBe(false);

    const truncatedUpstream = detectEmpty200OrThinkingCap({
      termination: { kind: "completed" },
      turns: [""],
      provider_stop: { class: "truncated" },
      usage: { input: 500, output: 16_384, reasoning: 16_000, cache_read: 200 },
    });
    expect(truncatedUpstream.detected).toBe(true);

    const upstreamUsageCard = buildTrialScorecard({
      reward: {
        schema_version: 1,
        reward: 1,
        pass: true,
        submission_exists: true,
        build_ok: true,
        checks_passed: 1,
        checks_total: 1,
        overall_score: 1,
        infra_error: null,
        model_failure: false,
        excluded_from_model_pass_rate: false,
        regraded_at: null,
      },
      task: { id: "t1", invocation_bucket: "explicit_mention" },
      trajectory: computeRegressiveFlips([]),
      styleHygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] },
      skillActivated: true,
      skillLoaded: true,
      turns: 2,
      toolCalls: 1,
      wallMs: 1000,
      usage: { input: 1200, output: 340, cache_read: 900 },
      costUsd: 0.01,
    });
    expect(upstreamUsageCard.efficiency.input_tokens).toBe(1200);
    expect(upstreamUsageCard.efficiency.output_tokens).toBe(340);
    expect(upstreamUsageCard.efficiency.cached_tokens).toBe(900);

    const shaHex = (s: string) => createHash("sha256").update(s).digest("hex");
    const parityRun = join(root, "parity-record-run");
    mkdirSync(join(parityRun, "gskills-tasks"), { recursive: true });
    const parityTasksJson = JSON.stringify([
      { id: "t-pass", prompt: "p", must: ["OK"] },
      { id: "t-override-fail", prompt: "f", must: ["MUST_APPEAR"] },
      { id: "t-unjudged", prompt: "u", must: ["OK"] },
      { id: "t-arm-fail", prompt: "a", must: ["OK"] },
      { id: "t-turn-cap", prompt: "tc", must: ["OK"] },
    ]);
    const parityExtJson = JSON.stringify({ tasks: { "t-unjudged": { judge: "must be complete" } } });
    writeFileSync(join(parityRun, "gskills-tasks", "tasks.json"), parityTasksJson);
    writeFileSync(join(parityRun, "gskills-tasks", "tasks.ext.json"), parityExtJson);
    writeFileSync(
      join(parityRun, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "citation-gate",
          host: "claude-code",
          models: ["claude-opus-5-5"],
          tasks_only: false,
          tasks_sha256: shaHex(parityTasksJson),
          lock_sha256: null,
          ext_sha256: shaHex(parityExtJson),
        },
        arms: { full: { kind: "full" } },
      }),
    );
    const writeParityCell = (
      taskId: string,
      rec: Record<string, unknown>,
      verdict?: { reward: Record<string, unknown>; grading: Record<string, unknown> },
    ) => {
      const dir = join(parityRun, "runs", "claude-opus-5-5", "full", taskId, "r1-t0");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: taskId, round: 1, trial: 0, ...rec } }));
      if (verdict) {
        writeFileSync(join(dir, "reward.json"), JSON.stringify(verdict.reward));
        writeFileSync(join(dir, "grading.json"), JSON.stringify(verdict.grading));
      }
    };
    writeParityCell("t-pass", { termination: { kind: "completed" }, turns: ["OK"], check: true });
    // Original check failed (missing MUST_APPEAR), then an override regrade wrote infra_error -> MUST NOT null out passed===false!
    writeParityCell(
      "t-override-fail",
      { termination: { kind: "completed" }, turns: ["WRONG"], check: false },
      {
        reward: {
          schema_version: 1, reward: 0, pass: false, submission_exists: true, build_ok: false, checks_passed: 0, checks_total: 1,
          overall_score: 0, infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true,
          regraded_at: "2026-12-11T00:00:00Z", grader_override: true,
        },
        grading: {
          schema_version: 1, task_id: "t-override-fail", skill: "citation-gate", verifier_boundary: "separate_artifact_only",
          deliverables_mode: "workspace_filtered", deliverables_copied: [], deliverables_missing: [], grader_files_excluded: true,
          excluded_paths: [], checks: [], evidence_complete: true, regraded_at: "2026-12-11T00:00:00Z", grader_override: true,
          failure: { infra_error: "sandbox_or_verifier_error", model_failure: false, excluded_from_model_pass_rate: true, reason: "bad override precheck" },
          trajectory: computeRegressiveFlips([]), scorecard: upstreamUsageCard, envelope: captureTrialEnvelope({ timeoutMs: 300_000 }),
        },
      },
    );
    writeParityCell("t-unjudged", { termination: { kind: "completed" }, turns: ["OK"], check: true });
    writeParityCell("t-arm-fail", { termination: { kind: "arm_failure", failure: "refusal" }, outcome_state: "fail", turns: [""] });
    // Non-completed turn_cap with complete non-override grading.json -> preserves model_failure: true (Capy Low #1)
    writeParityCell(
      "t-turn-cap",
      { termination: { kind: "turn_cap" }, turns: ["partial"] },
      {
        reward: {
          schema_version: 1, reward: 0, pass: false, submission_exists: true, build_ok: false, checks_passed: 0, checks_total: 1,
          overall_score: 0, infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, regraded_at: null,
        },
        grading: {
          schema_version: 1, task_id: "t-turn-cap", skill: "citation-gate", verifier_boundary: "separate_artifact_only",
          deliverables_mode: "workspace_filtered", deliverables_copied: [], deliverables_missing: [], grader_files_excluded: true,
          excluded_paths: [], checks: [], evidence_complete: true, regraded_at: null,
          failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "hit turn cap" },
          trajectory: computeRegressiveFlips([]), scorecard: { ...upstreamUsageCard, outcome: { ...upstreamUsageCard.outcome, pass: false } },
          envelope: captureTrialEnvelope({ timeoutMs: 300_000 }),
        },
      },
    );

    const parityRec = buildRecord(parityRun);
    const overrideSess = parityRec.sessions.find((s) => s.task === "t-override-fail")!;
    expect(overrideSess.check).toBe(false);
    expect(overrideSess.infra_error).toBeNull();
    expect(overrideSess.model_failure).toBe(true);

    const unjudgedParitySess = parityRec.sessions.find((s) => s.task === "t-unjudged")!;
    expect(unjudgedParitySess.check).toBeNull();
    expect(unjudgedParitySess.model_failure).toBe(false);

    const armFailSess = parityRec.sessions.find((s) => s.task === "t-arm-fail")!;
    expect(armFailSess.infra_error).toBeNull();
    expect(armFailSess.model_failure).toBe(true);

    const turnCapSess = parityRec.sessions.find((s) => s.task === "t-turn-cap")!;
    expect(turnCapSess.infra_error).toBeNull();
    expect(turnCapSess.model_failure).toBe(true);

    // Scored = t-pass (pass) + t-override-fail (fail) + t-arm-fail (fail) + t-turn-cap (fail) = 4; t-unjudged excluded from BOTH!
    expect(parityRec.by_arm.full!.scored_sessions).toBe(4);
    expect(parityRec.by_arm.full!.passed).toBe(1);
    expect(parityRec.by_arm.full!.model_failures).toBe(3);
    expect(parityRec.by_arm.full!.model_pass_rate).toBe(0.25);
    expect(parityRec.scorecard_summary!.scored_trials).toBe(4);
    expect(parityRec.scorecard_summary!.model_pass_count).toBe(1);
    expect(parityRec.scorecard_summary!.model_failure_count).toBe(3);
    expect(parityRec.scorecard_summary!.model_pass_rate).toBe(0.25);

    // Item 6: finalizeRunVerdictFiles reconciles provisional co-located verdict after blinded judge fail AND emits explicit --tasks verdict
    const settleRun = join(root, "settle-verdicts-run");
    mkdirSync(join(settleRun, "gskills-tasks"), { recursive: true });
    const settleTasks = [
      { id: "t-coloc", prompt: "coloc", must: ["OK"] },
      { id: "t-explicit", prompt: "explicit", check: "test -f out.txt" },
    ];
    const settleTasksJson = JSON.stringify(settleTasks);
    const settleExtJson = JSON.stringify({ tasks: { "t-coloc": { judge: "verify quality" } } });
    writeFileSync(join(settleRun, "gskills-tasks", "tasks.json"), settleTasksJson);
    writeFileSync(join(settleRun, "gskills-tasks", "tasks.ext.json"), settleExtJson);
    writeFileSync(
      join(settleRun, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "citation-gate",
          host: "claude-code",
          models: ["claude-opus-5-5"],
          tasks_only: false,
          tasks_sha256: shaHex(settleTasksJson),
          lock_sha256: null,
          ext_sha256: shaHex(settleExtJson),
        },
        arms: { full: { kind: "full" } },
      }),
    );
    const colocDir = join(settleRun, "runs", "claude-opus-5-5", "full", "t-coloc", "r1-t0");
    mkdirSync(colocDir, { recursive: true });
    writeFileSync(join(colocDir, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: "t-coloc", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["OK"] } }));
    // Provisional inline reward.json had pass: true, evidence_complete: false BEFORE blinded judge returned not_done
    writeFileSync(join(colocDir, "reward.json"), JSON.stringify({
      schema_version: 1, reward: 1, pass: true, submission_exists: true, build_ok: true, checks_passed: 2, checks_total: 2,
      overall_score: 1, infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, regraded_at: null,
    }));
    writeFileSync(join(colocDir, "grading.json"), JSON.stringify({
      schema_version: 1, task_id: "t-coloc", skill: "citation-gate", verifier_boundary: "separate_artifact_only",
      deliverables_mode: "workspace_filtered", deliverables_copied: ["out.txt"], deliverables_missing: [], grader_files_excluded: true,
      excluded_paths: [], checks: [
        { id: "submission_exists", passed: true, measured: 1, limit: 1, message: "ok", trace: null },
        { id: "precheck:ok", passed: true, measured: "ok", limit: "ok", message: "ok", trace: null },
      ],
      failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null },
      trajectory: computeRegressiveFlips([]), scorecard: upstreamUsageCard, envelope: captureTrialEnvelope({ timeoutMs: 300_000 }),
      evidence_complete: false, regraded_at: null,
    }));

    const explicitDir = join(settleRun, "runs", "claude-opus-5-5", "full", "t-explicit", "r1-t0");
    mkdirSync(join(explicitDir, "deliverables"), { recursive: true });
    writeFileSync(join(explicitDir, "deliverables", "out.txt"), "artifact");
    writeFileSync(join(explicitDir, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: "t-explicit", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["done"] } }));

    // Settled cells.ndjson has blinded judge = "not_done" (outcome_state: "fail") for t-coloc and pass for t-explicit
    writeFileSync(
      join(settleRun, "cells.ndjson"),
      [
        JSON.stringify({
          cell: { model: "claude-opus-5-5", arm: "full", task: "t-coloc", round: 1, trial: 0 },
          record: { model: "claude-opus-5-5", arm: "full", task: "t-coloc", round: 1, trial: 0, termination: { kind: "completed" }, check: true, judge: "not_done", outcome_state: "fail", turns: ["OK"] },
        }),
        JSON.stringify({
          cell: { model: "claude-opus-5-5", arm: "full", task: "t-explicit", round: 1, trial: 0 },
          record: { model: "claude-opus-5-5", arm: "full", task: "t-explicit", round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["done"] },
        }),
      ].join("\n") + "\n",
    );

    const finalizedRes = finalizeRunVerdictFiles({
      out: settleRun,
      skill: "citation-gate",
      tasksById: new Map(settleTasks.map((t) => [t.id, t as Record<string, unknown>])),
      sidecarTasks: { "t-coloc": { judge: "verify quality" } },
      timeoutMs: 300_000,
    });
    expect(finalizedRes.finalized).toBe(2);

    const colocReward = JSON.parse(readFileSync(join(colocDir, "reward.json"), "utf8"));
    const colocGrading = JSON.parse(readFileSync(join(colocDir, "grading.json"), "utf8"));
    expect(colocReward.pass).toBe(false);
    expect(colocReward.model_failure).toBe(true);
    expect(colocGrading.evidence_complete).toBe(true);
    expect(colocGrading.checks.some((c: any) => c.id === "judge" && c.passed === false)).toBe(true);

    const explicitReward = JSON.parse(readFileSync(join(explicitDir, "reward.json"), "utf8"));
    const explicitGrading = JSON.parse(readFileSync(join(explicitDir, "grading.json"), "utf8"));
    expect(explicitReward.pass).toBe(true);
    expect(explicitReward.reward).toBe(1);
    expect(explicitGrading.evidence_complete).toBe(true);
    expect(explicitGrading.deliverables_copied).toEqual(["out.txt"]);

    // buildRecord agrees 100% with finalized reward.json on both cells!
    const settledRec = buildRecord(settleRun);
    expect(settledRec.sessions.find((s) => s.task === "t-coloc")!.check).toBe(false);
    expect(settledRec.sessions.find((s) => s.task === "t-explicit")!.check).toBe(true);
  });
});

describe("hardening regressions: calls decoding, override isolation, journal reconciliation, arm_failure, cached delta, mixed-model cap, and deliverable archiving", () => {
  test("1. decodeHostCalls decodes both { calls: [...] } and bare arrays consistently across finalizeRunVerdictFiles and buildRecord", () => {
    expect(decodeHostCalls([{ tool: "Bash", ok: true }])).toEqual([{ tool: "Bash", ok: true }]);
    expect(decodeHostCalls({ calls: [{ tool: "Skill", ok: true }] })).toEqual([{ tool: "Skill", ok: true }]);
    expect(decodeHostCalls({ other: 1 })).toEqual([]);
    expect(decodeHostCalls(null)).toEqual([]);

    const root = mkTemp("gskills-harden-calls-");
    const runDir = join(root, "run");
    const tasks = [{ id: "t-calls", prompt: "test calls", must: ["OK"] }];
    const tasksJson = JSON.stringify(tasks);
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(join(runDir, "gskills-tasks", "tasks.json"), tasksJson);
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "citation-gate",
          host: "claude",
          models: ["claude-opus-5-5"],
          tasks_only: false,
          tasks_sha256: createHash("sha256").update(tasksJson).digest("hex"),
          lock_sha256: null,
          ext_sha256: null,
        },
        arms: { full: { kind: "full" } },
      }),
    );

    const cellDir = join(runDir, "runs", "claude-opus-5-5", "full", "t-calls", "r1-t0");
    mkdirSync(join(cellDir, "host"), { recursive: true });
    const rec = {
      model: "claude-opus-5-5",
      arm: "full",
      task: "t-calls",
      round: 1,
      trial: 0,
      termination: { kind: "completed" },
      check: true,
      outcome_state: "pass",
      turns: ["OK"],
    };
    writeFileSync(join(cellDir, "trial.json"), JSON.stringify({ record: rec }));
    // Upstream format: { calls: [...] } with Skill activation + pass -> fail verification regression
    writeFileSync(
      join(cellDir, "host", "calls.json"),
      JSON.stringify({
        calls: [
          { tool: "Skill", input: { skill: "gsk:citation-gate" }, ok: true },
          { tool: "Bash", input: { command: "bun test" }, ok: true },
          { tool: "Bash", input: { command: "bun test" }, ok: false },
        ],
      }),
    );
    writeFileSync(
      join(runDir, "cells.ndjson"),
      JSON.stringify({
        cell: { model: "claude-opus-5-5", arm: "full", task: "t-calls", round: 1, trial: 0 },
        record: rec,
      }) + "\n",
    );

    const res = finalizeRunVerdictFiles({
      out: runDir,
      skill: "citation-gate",
      tasksById: new Map(tasks.map((t) => [t.id, t as Record<string, unknown>])),
      timeoutMs: 300_000,
    });
    expect(res.finalized).toBe(1);

    const grading = JSON.parse(readFileSync(join(cellDir, "grading.json"), "utf8"));
    expect(grading.scorecard.efficiency.tool_calls).toBe(3);
    expect(grading.scorecard.process.skill_activated).toBe(true);
    expect(grading.trajectory.regressive_flips).toBe(1);

    // Also verify buildRecord handles bare-array calls.json identically
    writeFileSync(
      join(cellDir, "host", "calls.json"),
      JSON.stringify([
        { tool: "Skill", input: { skill: "gsk:citation-gate" }, ok: true },
        { tool: "Bash", input: { command: "bun test" }, ok: true },
      ]),
    );
    const built = buildRecord(runDir);
    expect(built.sessions[0]!.calls).toBe(2);
  });

  test("2. buildRecord ignores grader_override and tasks_override verdicts in BOTH directions (pass=false and pass=true)", () => {
    const root = mkTemp("gskills-harden-override-");
    const runDir = join(root, "run");
    const tasks = [
      { id: "t-pass-grader-ov", prompt: "p1", must: ["OK"] },
      { id: "t-pass-tasks-ov", prompt: "p2", must: ["OK"] },
      { id: "t-fail-grader-ov", prompt: "p3", must: ["MUST_MATCH"] },
    ];
    const tasksJson = JSON.stringify(tasks);
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(join(runDir, "gskills-tasks", "tasks.json"), tasksJson);
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "citation-gate",
          host: "claude",
          models: ["claude-opus-5-5"],
          tasks_only: false,
          tasks_sha256: createHash("sha256").update(tasksJson).digest("hex"),
          lock_sha256: null,
          ext_sha256: null,
        },
        arms: { full: { kind: "full" } },
      }),
    );

    const writeCell = (taskId: string, rec: Record<string, unknown>, reward: Record<string, unknown>, grading: Record<string, unknown>) => {
      const dir = join(runDir, "runs", "claude-opus-5-5", "full", taskId, "r1-t0");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: taskId, round: 1, trial: 0, ...rec } }));
      writeFileSync(join(dir, "reward.json"), JSON.stringify(reward));
      writeFileSync(join(dir, "grading.json"), JSON.stringify(grading));
    };

    const dummyCard = buildTrialScorecard({
      reward: {
        schema_version: 1, reward: 0, pass: false, submission_exists: true, build_ok: false, checks_passed: 0, checks_total: 1,
        overall_score: 0, infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, regraded_at: "2026-12-11T00:00:00Z",
      },
      task: { id: "t" },
      trajectory: computeRegressiveFlips([]),
      styleHygiene: { clean: false, deliverables_clean: false, protected_file_edits: [], stray_temp_files: [] },
      skillActivated: false,
      skillLoaded: false,
      turns: 1,
      toolCalls: 0,
      wallMs: 100,
    });

    // Canonical PASS overwritten by stricter experimental --precheck override (pass=false)
    writeCell(
      "t-pass-grader-ov",
      { termination: { kind: "completed" }, check: true, turns: ["OK"] },
      {
        schema_version: 1, reward: 0, pass: false, submission_exists: true, build_ok: false, checks_passed: 0, checks_total: 1,
        overall_score: 0, infra_error: null, model_failure: true, excluded_from_model_pass_rate: false,
        regraded_at: "2026-12-11T00:00:00Z", grader_override: true,
      },
      {
        schema_version: 1, task_id: "t-pass-grader-ov", skill: "citation-gate", verifier_boundary: "separate_artifact_only",
        deliverables_mode: "workspace_filtered", deliverables_copied: [], deliverables_missing: [], grader_files_excluded: true,
        excluded_paths: [], checks: [], evidence_complete: true, regraded_at: "2026-12-11T00:00:00Z", grader_override: true,
        failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "stricter experimental precheck" },
        trajectory: computeRegressiveFlips([]), scorecard: dummyCard, envelope: captureTrialEnvelope({ timeoutMs: 300_000 }),
      },
    );

    // Canonical PASS overwritten by stricter experimental --tasks override (pass=false)
    writeCell(
      "t-pass-tasks-ov",
      { termination: { kind: "completed" }, check: true, turns: ["OK"] },
      {
        schema_version: 1, reward: 0, pass: false, submission_exists: true, build_ok: false, checks_passed: 0, checks_total: 1,
        overall_score: 0, infra_error: null, model_failure: true, excluded_from_model_pass_rate: false,
        regraded_at: "2026-12-11T00:00:00Z", tasks_override: true,
      },
      {
        schema_version: 1, task_id: "t-pass-tasks-ov", skill: "citation-gate", verifier_boundary: "separate_artifact_only",
        deliverables_mode: "workspace_filtered", deliverables_copied: [], deliverables_missing: [], grader_files_excluded: true,
        excluded_paths: [], checks: [], evidence_complete: true, regraded_at: "2026-12-11T00:00:00Z", tasks_override: true,
        failure: { infra_error: null, model_failure: true, excluded_from_model_pass_rate: false, reason: "stricter experimental tasks" },
        trajectory: computeRegressiveFlips([]), scorecard: dummyCard, envelope: captureTrialEnvelope({ timeoutMs: 300_000 }),
      },
    );

    // Canonical FAIL overwritten by looser experimental --precheck override (pass=true)
    writeCell(
      "t-fail-grader-ov",
      { termination: { kind: "completed" }, check: false, turns: ["NOPE"] },
      {
        schema_version: 1, reward: 1, pass: true, submission_exists: true, build_ok: true, checks_passed: 1, checks_total: 1,
        overall_score: 1, infra_error: null, model_failure: false, excluded_from_model_pass_rate: false,
        regraded_at: "2026-12-11T00:00:00Z", grader_override: true,
      },
      {
        schema_version: 1, task_id: "t-fail-grader-ov", skill: "citation-gate", verifier_boundary: "separate_artifact_only",
        deliverables_mode: "workspace_filtered", deliverables_copied: [], deliverables_missing: [], grader_files_excluded: true,
        excluded_paths: [], checks: [], evidence_complete: true, regraded_at: "2026-12-11T00:00:00Z", grader_override: true,
        failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null },
        trajectory: computeRegressiveFlips([]), scorecard: dummyCard, envelope: captureTrialEnvelope({ timeoutMs: 300_000 }),
      },
    );

    const record = buildRecord(runDir);
    const passGrader = record.sessions.find((s) => s.task === "t-pass-grader-ov")!;
    const passTasks = record.sessions.find((s) => s.task === "t-pass-tasks-ov")!;
    const failGrader = record.sessions.find((s) => s.task === "t-fail-grader-ov")!;

    expect(passGrader.check).toBe(true);
    expect(passGrader.model_failure).toBe(false);
    expect(passGrader.scorecard!.outcome.pass).toBe(true);
    expect(passGrader.scorecard!.outcome.overall_score).toBe(1);
    expect(passGrader.reward).toBeUndefined();

    expect(passTasks.check).toBe(true);
    expect(passTasks.model_failure).toBe(false);
    expect(passTasks.scorecard!.outcome.pass).toBe(true);

    expect(failGrader.check).toBe(false);
    expect(failGrader.model_failure).toBe(true);
    expect(failGrader.scorecard!.outcome.pass).toBe(false);

    expect(record.by_arm.full!.passed).toBe(2);
    expect(record.by_arm.full!.model_failures).toBe(1);
  });

  test("3. regradeRunDir and auditRunTranscripts fail loudly when a settled non-skipped cells.ndjson entry lacks trial.json on disk", async () => {
    const root = mkTemp("gskills-harden-journal-");
    const runDir = join(root, "run");
    const tasks = [
      { id: "t-present", prompt: "p1", must: ["OK"] },
      { id: "t-missing", prompt: "p2", must: ["OK"] },
      { id: "t-skipped", prompt: "p3", must: ["OK"] },
    ];
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(join(runDir, "gskills-tasks", "raw-tasks.json"), JSON.stringify(tasks));
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({
        call: { skill: "demo-skill", models: ["google/gemini-4-neon"], tasks_only: true },
        arms: { full: { kind: "full" } },
      }),
    );

    const presentDir = join(runDir, "runs", "google_gemini-4-neon", "full", "t-present", "r1-t0");
    mkdirSync(presentDir, { recursive: true });
    const presentRec = { model: "google/gemini-4-neon", arm: "full", task: "t-present", round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["OK"] };
    const missingRec = { model: "google/gemini-4-neon", arm: "full", task: "t-missing", round: 1, trial: 0, termination: { kind: "completed" }, check: false, outcome_state: "fail", turns: ["BAD"] };
    const skippedRec = { model: "google/gemini-4-neon", arm: "full", task: "t-skipped", round: 1, trial: 1, termination: { kind: "missing", code: "SKIPPED_MATH" }, outcome_state: "skipped_math", turns: [] };

    writeFileSync(join(presentDir, "trial.json"), JSON.stringify({ record: presentRec }));
    // Intentionally leave t-missing's directory without trial.json
    mkdirSync(join(runDir, "runs", "google_gemini-4-neon", "full", "t-missing", "r1-t0"), { recursive: true });

    writeFileSync(
      join(runDir, "cells.ndjson"),
      [
        JSON.stringify({ cell: { model: "google/gemini-4-neon", arm: "full", task: "t-present", round: 1, trial: 0 }, record: presentRec }),
        JSON.stringify({ cell: { model: "google/gemini-4-neon", arm: "full", task: "t-missing", round: 1, trial: 0 }, record: missingRec }),
        JSON.stringify({ cell: { model: "google/gemini-4-neon", arm: "full", task: "t-skipped", round: 1, trial: 1 }, record: skippedRec }),
      ].join("\n") + "\n",
    );

    await expect(regradeRunDir(runDir)).rejects.toThrow(/E_REGRADE_INPUT.*missing trial\.json.*t-missing/);
    expect(existsSync(join(runDir, "regrade-summary.json"))).toBe(false);
    expect(() => auditRunTranscripts(runDir)).toThrow(/E_AUDIT_INPUT.*missing trial\.json.*t-missing/);

    // Restoring t-missing's trial.json while keeping skipped_math absent succeeds for both commands
    writeFileSync(join(runDir, "runs", "google_gemini-4-neon", "full", "t-missing", "r1-t0", "trial.json"), JSON.stringify({ record: missingRec }));
    const regraded = await regradeRunDir(runDir);
    expect(regraded.trials_regraded).toBe(2);
    const audited = auditRunTranscripts(runDir);
    expect(audited.totals.trials).toBe(2);
  });

  test("4. offline regrade strictPass never promotes a non-completed arm_failure to pass", async () => {
    const root = mkTemp("gskills-harden-armfail-");
    const runDir = join(root, "run");
    const passPrecheck = join(root, "always-pass.mjs");
    writeFileSync(
      passPrecheck,
      'import { readFileSync } from "node:fs"; readFileSync(0, "utf8"); console.log(JSON.stringify({ ok: true, code: "OK", assertion: "pass", message: "ok", overall_score: 1 })); process.exit(0);\n',
    );
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-tasks", "raw-tasks.json"),
      JSON.stringify([
        { id: "t-arm-refusal", prompt: "p", must: ["OK"] },
        { id: "t-arm-crash", prompt: "p", must: ["OK"] },
      ]),
    );
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "demo-skill", models: ["claude-opus-5-5"] }, arms: { full: { kind: "full" } } }),
    );

    const refusalDir = join(runDir, "runs", "claude-opus-5-5", "full", "t-arm-refusal", "r1-t0");
    mkdirSync(join(refusalDir, "deliverables"), { recursive: true });
    writeFileSync(join(refusalDir, "deliverables", "out.txt"), "OK");
    writeFileSync(
      join(refusalDir, "trial.json"),
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "full",
          task: "t-arm-refusal",
          round: 1,
          trial: 0,
          termination: { kind: "arm_failure", failure: "refusal" },
          turns: ["OK"],
        },
      }),
    );

    const crashDir = join(runDir, "runs", "claude-opus-5-5", "full", "t-arm-crash", "r1-t0");
    mkdirSync(join(crashDir, "deliverables"), { recursive: true });
    writeFileSync(join(crashDir, "deliverables", "out.txt"), "OK");
    writeFileSync(
      join(crashDir, "trial.json"),
      JSON.stringify({
        record: {
          model: "claude-opus-5-5",
          arm: "full",
          task: "t-arm-crash",
          round: 1,
          trial: 0,
          termination: { kind: "arm_failure", failure: "harness_crash" },
          turns: ["OK"],
        },
      }),
    );

    const regraded = await regradeRunDir(runDir, { precheckPath: passPrecheck });
    const refusalRow = regraded.trials.find((t) => t.task_id === "t-arm-refusal")!;
    expect(refusalRow.reward.pass).toBe(false);
    expect(refusalRow.reward.model_failure).toBe(true);
    expect(refusalRow.reward.infra_error).toBeNull();
    expect(refusalRow.reward.overall_score).toBeLessThan(1);
    const refusalGrading = JSON.parse(readFileSync(join(refusalDir, "grading.json"), "utf8"));
    expect(refusalGrading.checks.some((c: any) => c.id === "termination" && c.passed === false)).toBe(true);

    const crashRow = regraded.trials.find((t) => t.task_id === "t-arm-crash")!;
    expect(crashRow.reward.pass).toBe(false);
    expect(crashRow.reward.infra_error).toBe("oom_or_spawn_crash");
    expect(crashRow.reward.model_failure).toBe(false);

    // finalizeSettledTrialVerdict also refuses to promote arm_failure even when must matches
    const settled = finalizeSettledTrialVerdict({
      skill: "demo-skill",
      task: { id: "t-arm-refusal", must: ["OK"] },
      trialRecord: { termination: { kind: "arm_failure", failure: "refusal" }, turns: ["OK"] },
    });
    expect(settled.reward.pass).toBe(false);
    expect(settled.reward.model_failure).toBe(true);
  });

  test("5. materializeCachedCellEvidence and hydrateControlCacheReuse persist payload.delta to delta.json for offline regrade parity", async () => {
    const root = mkTemp("gskills-harden-delta-");
    const runDir = join(root, "run");
    mkdirSync(join(runDir, "gskills-tasks"), { recursive: true });
    writeFileSync(
      join(runDir, "gskills-tasks", "raw-tasks.json"),
      JSON.stringify([{ id: "t-cached", prompt: "produce answer" }]),
    );
    writeFileSync(
      join(runDir, "gskills-arms.json"),
      JSON.stringify({ call: { skill: "demo-skill", models: ["claude-opus-5-5"] }, arms: { none: { kind: "target-absent" } } }),
    );

    const cellDir = join(runDir, "runs", "claude-opus-5-5", "none", "t-cached", "r1-t0");
    const cachedDelta = { added: ["agent-out.txt"], changed: [], deleted: [] };
    materializeCachedCellEvidence(
      cellDir,
      { model: "claude-opus-5-5", arm: "none", task: "t-cached", round: 1, trial: 0, termination: { kind: "completed" }, check: false, turns: ["done"] },
      null,
      {
        files: {
          "fixture.txt": Buffer.from("SECRET_FIXTURE_TOKEN").toString("base64"),
          "agent-out.txt": Buffer.from("ordinary output").toString("base64"),
        },
        dirs: [],
        truncated: false,
        dropped: 0,
      },
      null,
      cachedDelta,
    );

    expect(existsSync(join(cellDir, "delta.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(cellDir, "delta.json"), "utf8"))).toEqual(cachedDelta);

    // Precheck inspects gradeInput.output (which must exclude unchanged fixture.txt because delta.json was persisted!)
    const precheck = join(root, "check-output.mjs");
    writeFileSync(
      precheck,
      'import { readFileSync } from "node:fs"; const inp = JSON.parse(readFileSync(0, "utf8")); const hasSecret = String(inp.output || "").includes("SECRET_FIXTURE_TOKEN"); console.log(JSON.stringify({ ok: !hasSecret, code: hasSecret ? "E_FIXTURE_LEAK" : "OK", assertion: "delta_filter", message: hasSecret ? "unchanged fixture leaked into output" : "delta filter active" })); process.exit(hasSecret ? 1 : 0);\n',
    );
    const regraded = await regradeRunDir(runDir, { precheckPath: precheck });
    expect(regraded.trials[0]!.reward.pass).toBe(true);

    // Also verify hydrateControlCacheReuse carries delta into hydratedCells (deferMaterialize) and writes delta.json (immediate)
    const cacheDir = join(root, "cache");
    const fakeRepo = join(root, "repo");
    mkdirSync(join(fakeRepo, "skills", "demo-skill"), { recursive: true });
    writeFileSync(join(fakeRepo, "skills", "demo-skill", "SKILL.md"), "# demo\n");
    const keyForCell = () => ({ kind: "session-v1", parts: { task: "t-cached" } });
    const ctx = {
      cacheDir,
      mode: { mode: "enabled" as const, read: true, write: true, reason: "test" },
      names: { none: "target-absent" as const },
      builds: {
        none: {
          key: "arm-k1",
          home: root,
          image: "img:1",
          home_tree_sha256: "h1",
          gbrain_version: "0.10.0",
          gbrain_tree_sha256: "g1",
          skill: null,
          copies: [],
          plugins: [],
          loadout: { sets: [], seed: null, replace: null },
        },
      },
      skill: "demo-skill",
      policySha: "p".repeat(64),
      usersimModel: "claude-opus-5-5",
      harnessVersion: "claude@1.0",
      resolverMode: "static",
      outputCaps: { "claude-opus-5-5": { max_output_tokens: null, session_output_cap: null } },
      judgeModel: "gpt-6.2-astra",
      precheckSha: null,
      repoDir: fakeRepo,
    };
    const task = { id: "t-cached", prompt: "produce answer" };
    // Persist via persistControlCacheEntries so cache keys match hydrateControlCacheReuse
    const persisted = persistControlCacheEntries({
      ctx,
      journalEntries: [
        {
          cell: { model: "claude-opus-5-5", arm: "none", task: "t-cached", round: 1, trial: 0 },
          key: keyForCell(),
          record: { model: "claude-opus-5-5", arm: "none", task: "t-cached", round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["ok"] },
          delta: cachedDelta,
          judge_key: null,
        },
      ],
      taskById: new Map([["t-cached", task]]),
    });
    expect(persisted.writes).toBe(1);

    const outImmediate = join(root, "out-imm");
    const hyd = hydrateControlCacheReuse({
      ctx,
      models: ["claude-opus-5-5"],
      tasks: [task],
      trials: 1,
      rounds: [1],
      existingReuse: new Map(),
      keyForCell,
      cellIdOf: (c) => [c.model, c.arm, c.task, c.round, c.trial].join(":"),
      out: outImmediate,
      deferMaterialize: false,
      requireHostEvidence: false,
    });
    expect(hyd.hits).toBe(1);
    const hitId = "claude-opus-5-5:none:t-cached:1:0";
    expect(hyd.hydratedCells.get(hitId)?.delta).toEqual(cachedDelta);
    expect(
      JSON.parse(readFileSync(join(outImmediate, "runs", "claude-opus-5-5", "none", "t-cached", "r1-t0", "delta.json"), "utf8")),
    ).toEqual(cachedDelta);
  });

  test("6. mixed-model Gemini-4 + non-Gemini --max-output-tokens < 24576 fails closed instead of rewriting shared flag, and repeated --model flags are preserved", () => {
    // Mixed-model with explicit cap < 24576 fails closed cleanly with actionable fix
    const mixedLow = applyReasoningGuardsToRunnerArgs(
      ["--max-output-tokens", "20000", "--trials", "1"],
      ["google/gemini-4-neon", "claude-opus-5-5"],
    );
    expect(mixedLow.ok).toBe(false);
    if (!mixedLow.ok) {
      expect(mixedLow.code).toBe("E_REASONING_GUARD");
      expect(mixedLow.message).toContain("mixed-model");
      expect(mixedLow.fix).toContain("24576");
      expect(mixedLow.fix).toContain("separate calls");
    }

    // Mixed-model with >= 24576 passes untouched
    const mixedSafe = applyReasoningGuardsToRunnerArgs(
      ["--max-output-tokens", "24576", "--trials", "1"],
      ["google/gemini-4-neon", "claude-opus-5-5"],
    );
    expect(mixedSafe.ok).toBe(true);
    if (mixedSafe.ok) {
      expect(mixedSafe.rest).toEqual(["--max-output-tokens", "24576", "--trials", "1"]);
    }

    // All-Gemini-4 still raises explicit cap in (16384, 24576) to 24576
    const allGemini = applyReasoningGuardsToRunnerArgs(
      ["--max-output-tokens=20000", "--trials", "1"],
      ["google/gemini-4-neon", "google/gemini-4-carbon"],
    );
    expect(allGemini.ok).toBe(true);
    if (allGemini.ok) {
      expect(allGemini.rest).toEqual(["--max-output-tokens=24576", "--trials", "1"]);
    }

    // Repeated --model flags collapse into a single comma-separated --model arg accepted by upstream parseFlags
    const normMulti = normalizeRunnerModelFlags([
      "--model",
      "google/gemini-4-neon",
      "--model",
      "claude-opus-5-5",
    ]);
    expect(normMulti.ok).toBe(true);
    if (normMulti.ok) {
      const modelFlags = normMulti.rest.filter((a) => a === "--model" || a.startsWith("--model="));
      expect(modelFlags).toEqual(["--model"]);
      const mIdx = normMulti.rest.indexOf("--model");
      expect(normMulti.rest[mIdx + 1]).toBe("google/gemini-4-neon,claude-opus-5-5");
      expect(normMulti.rest).toContain("--judge-model");
      const jIdx = normMulti.rest.indexOf("--judge-model");
      // Cross-family judge must not be Anthropic or Google when both are subjects
      expect(normMulti.rest[jIdx + 1]).toBe("gpt-6.3-astra");
    }
  });

  test("7. single-trial / full-k explicit --tasks runs archive deliverables without public prechecks and surface archive copy errors", () => {
    const root = mkTemp("gskills-harden-archive-");
    const runDir = join(root, "run");
    const tasks = [
      { id: "t-check", prompt: "with check", check: "true", deliverables: ["report.md"] },
      { id: "t-nocheck", prompt: "must only", must: ["DONE"], deliverables: ["summary.txt"] },
      { id: "t-err", prompt: "copy fails", check: "true", deliverables: ["out.md"] },
    ];
    const tasksById = new Map(tasks.map((t) => [t.id, t as Record<string, unknown>]));

    const warnings: string[] = [];
    const baseRig = {
      sandbox: () => ({
        step: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        agent: () => ({ exec: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), stop: () => {} }),
      }),
    };

    // Unmanaged single-trial / --full-k / custody path via wrapRigForDeliverableArchiving
    const { rig: wrappedUnmanaged, deliverableArchiveErrors } = wrapRigForDeliverableArchiving(baseRig, {
      tasksById,
      onWarning: (m) => warnings.push(m),
    });
    const sb = wrappedUnmanaged.sandbox("before", false, "claude-opus-5-5");

    // (a) Task with check: archives declared deliverable from grade/
    const checkCell = join(runDir, "runs", "claude-opus-5-5", "before", "t-check", "r1-t0");
    const checkGrade = join(checkCell, "grade");
    mkdirSync(checkGrade, { recursive: true });
    writeFileSync(join(checkGrade, "report.md"), "# Report\n");
    writeFileSync(join(checkGrade, "stray.log"), "ignored\n");
    sb.step("check", "true", "t-check", { work: checkGrade });
    expect(existsSync(join(checkCell, "deliverables", "report.md"))).toBe(true);
    expect(existsSync(join(checkCell, "deliverables", "stray.log"))).toBe(false);

    // (b) Task without check: archives declared deliverable on agent.stop() from <cellDir>/work/<taskId>
    const noCheckCell = join(runDir, "runs", "claude-opus-5-5", "before", "t-nocheck", "r1-t0");
    const noCheckWork = join(noCheckCell, "work", "t-nocheck");
    mkdirSync(noCheckWork, { recursive: true });
    writeFileSync(join(noCheckWork, "summary.txt"), "Summary body\n");
    const agentSess = sb.agent("t-nocheck", { work: noCheckWork });
    agentSess.stop();
    expect(existsSync(join(noCheckCell, "deliverables", "summary.txt"))).toBe(true);

    // (c) Calibration sandbox never archives deliverables
    const calSb = wrappedUnmanaged.sandbox("before", true, "claude-opus-5-5");
    const calCell = join(runDir, "calibration", "c0");
    const calGrade = join(calCell, "grade");
    mkdirSync(calGrade, { recursive: true });
    writeFileSync(join(calGrade, "report.md"), "cal\n");
    calSb.step("check", "true", "t-check", { work: calGrade });
    expect(existsSync(join(calCell, "deliverables"))).toBe(false);

    // (d) Archive copy failure is surfaced via warning, archiveErrors map, and finalized grading.json
    const errCell = join(runDir, "runs", "claude-opus-5-5", "before", "t-err", "r1-t0");
    const errGrade = join(errCell, "grade");
    mkdirSync(errGrade, { recursive: true });
    writeFileSync(join(errGrade, "out.md"), "ok\n");
    // Place an unremovable read-only parent with a nested file so rmSync/mkdirSync fails with EACCES
    const errDeliv = join(errCell, "deliverables");
    mkdirSync(join(errDeliv, "locked"), { recursive: true });
    writeFileSync(join(errDeliv, "locked", "keep"), "x");
    chmodSync(errCell, 0o500);
    try {
      sb.step("check", "true", "t-err", { work: errGrade });
    } finally {
      chmodSync(errCell, 0o755);
    }
    expect(warnings.some((w) => w.includes("WARN E_DELIVERABLE_ARCHIVE") && w.includes("t-err"))).toBe(true);
    expect(deliverableArchiveErrors.has(errCell)).toBe(true);

    // Finalize settled verdicts: t-check gets deliverables_clean=true, t-nocheck gets summary.txt, t-err surfaces deliverable_archive_error
    for (const [taskId, cell] of [["t-check", checkCell], ["t-nocheck", noCheckCell], ["t-err", errCell]] as const) {
      writeFileSync(
        join(cell, "trial.json"),
        JSON.stringify({ record: { model: "claude-opus-5-5", arm: "before", task: taskId, round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["DONE"] } }),
      );
    }
    writeFileSync(
      join(runDir, "cells.ndjson"),
      ["t-check", "t-nocheck", "t-err"]
        .map((taskId) =>
          JSON.stringify({
            cell: { model: "claude-opus-5-5", arm: "before", task: taskId, round: 1, trial: 0 },
            record: { model: "claude-opus-5-5", arm: "before", task: taskId, round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["DONE"] },
          }),
        )
        .join("\n") + "\n",
    );
    const fin = finalizeRunVerdictFiles({
      out: runDir,
      skill: "demo-skill",
      tasksById,
      deliverableArchiveErrors,
      timeoutMs: 300_000,
    });
    expect(fin.finalized).toBe(3);

    const checkGrading = JSON.parse(readFileSync(join(checkCell, "grading.json"), "utf8"));
    expect(checkGrading.deliverables_copied).toEqual(["report.md"]);
    expect(checkGrading.scorecard.style_hygiene.deliverables_clean).toBe(true);

    const noCheckGrading = JSON.parse(readFileSync(join(noCheckCell, "grading.json"), "utf8"));
    expect(noCheckGrading.deliverables_copied).toEqual(["summary.txt"]);
    expect(noCheckGrading.scorecard.style_hygiene.deliverables_clean).toBe(true);

    const errGrading = JSON.parse(readFileSync(join(errCell, "grading.json"), "utf8"));
    expect(typeof errGrading.deliverable_archive_error).toBe("string");
    expect(errGrading.scorecard.style_hygiene.deliverables_clean).toBe(false);
    expect(errGrading.scorecard.style_hygiene.clean).toBe(false);

    // Also verify wrapRigForEarlyStop archives deliverables on full-k explicit --tasks (stagedPack=null) and surfaces errors
    const managedWarnings: string[] = [];
    const managedWrap = wrapRigForEarlyStop(
      { ...baseRig, bind: async () => ({}), finalize: async () => ({}), driver: () => ({}) },
      { out: join(root, "managed"), plannedTrials: 1, fullK: true, stagedPack: null, tasksById, onWarning: (m) => managedWarnings.push(m) },
    );
    const mSb = managedWrap.rig.sandbox("before", false, "claude-opus-5-5");
    const mCell = join(root, "managed", "runs", "claude-opus-5-5", "before", "t-check", "r1-t0");
    const mGrade = join(mCell, "grade");
    mkdirSync(mGrade, { recursive: true });
    writeFileSync(join(mGrade, "report.md"), "managed full-k\n");
    mSb.step("check", "true", "t-check", { work: mGrade });
    expect(existsSync(join(mCell, "deliverables", "report.md"))).toBe(true);
    expect(managedWarnings).toEqual([]);
  });

  test("8. round-1 hardening: resume replaces stale deliverables, settlement is idempotent on termination, io_errors surface, archive error persists & blocks regrade, override recomputes hygiene, 1-to-1 journal identity & dir deliverables", async () => {
    const root = mkTemp("gskills-harden-r1-");

    // (a) Stale deliverables/ on --resume is overwritten by wrapRigForDeliverableArchiving on stop()
    const resumeRun = join(root, "resume-run");
    const rCell = join(resumeRun, "runs", "claude-opus-5-5", "before", "t-nocheck", "r1-t0");
    mkdirSync(join(rCell, "deliverables"), { recursive: true });
    writeFileSync(join(rCell, "deliverables", "summary.txt"), "stale-attempt-1\n");
    const rWork = join(rCell, "work", "t-nocheck");
    mkdirSync(rWork, { recursive: true });
    writeFileSync(join(rWork, "summary.txt"), "fresh-attempt-2\n");
    const baseRig = {
      sandbox: () => ({
        step: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
        agent: () => ({ stop: () => {} }),
      }),
    };
    const rTasks = new Map([["t-nocheck", { id: "t-nocheck", prompt: "p", must: ["OK"], deliverables: ["summary.txt"] }]]);
    const wrappedResume = wrapRigForDeliverableArchiving(baseRig, { tasksById: rTasks });
    const rSession = wrappedResume.rig.sandbox("before", false, "claude-opus-5-5").agent("t-nocheck", { work: rWork });
    rSession.stop();
    expect(readFileSync(join(rCell, "deliverables", "summary.txt"), "utf8")).toBe("fresh-attempt-2\n");
    expect(wrappedResume.deliverableArchiveSucceeded.has(rCell)).toBe(true);

    // (b) Repeated finalizeSettledTrialVerdict on non-completed arm_failure does not duplicate termination check
    const firstSettled = finalizeSettledTrialVerdict({
      skill: "demo-skill",
      task: { id: "t-arm", must: ["OK"] },
      trialRecord: { termination: { kind: "arm_failure", failure: "refusal" }, turns: ["OK"] },
    });
    const secondSettled = finalizeSettledTrialVerdict({
      skill: "demo-skill",
      task: { id: "t-arm", must: ["OK"] },
      trialRecord: { termination: { kind: "arm_failure", failure: "refusal" }, turns: ["OK"] },
      provisionalGrading: firstSettled.grading,
      provisionalReward: firstSettled.reward,
    });
    expect(secondSettled.grading.checks.filter((c) => c.id === "termination")).toHaveLength(1);
    expect(secondSettled.reward.pass).toBe(false);
    expect(secondSettled.reward.model_failure).toBe(true);

    // (c) Unreadable deliverable file reports io_errors instead of silent excluded
    const unreadableSrc = join(root, "unreadable-src");
    const unreadableDst = join(root, "unreadable-dst");
    mkdirSync(unreadableSrc, { recursive: true });
    const secretFile = join(unreadableSrc, "report.md");
    writeFileSync(secretFile, "locked\n");
    chmodSync(secretFile, 0o000);
    try {
      const staged = stageDeliverablesForVerifier(unreadableSrc, ["report.md"]);
      try {
        expect(staged.io_errors.length).toBeGreaterThan(0);
        expect(staged.excluded).not.toContain("report.md");
      } finally {
        staged.cleanup();
      }
      const archived = archiveTrialDeliverables(unreadableSrc, unreadableDst, ["report.md"]);
      expect(archived.io_errors.length).toBeGreaterThan(0);
      expect(archived.copied).toEqual([]);
      expect(existsSync(unreadableDst)).toBe(false);
    } finally {
      chmodSync(secretFile, 0o644);
    }

    // (d) deliverable_archive_error persists across resume when cell is skipped, clears when superseded, and blocks regradeRunDir
    const archErrRun = join(root, "arch-err-run");
    const aeCell = join(archErrRun, "runs", "claude-opus-5-5", "full", "t-ae", "r1-t0");
    mkdirSync(aeCell, { recursive: true });
    mkdirSync(join(archErrRun, "gskills-tasks"), { recursive: true });
    const aeTasks = [{ id: "t-ae", prompt: "ae", must: ["OK"], deliverables: ["out.md"] }];
    writeFileSync(join(archErrRun, "gskills-tasks", "tasks.json"), JSON.stringify(aeTasks));
    writeFileSync(
      join(archErrRun, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: { skill: "demo-skill", host: "claude", models: ["claude-opus-5-5"], tasks_only: true },
        arms: { full: { kind: "full" } },
      }),
    );
    const aeRec = { model: "claude-opus-5-5", arm: "full", task: "t-ae", round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["OK"] };
    writeFileSync(join(aeCell, "trial.json"), JSON.stringify({ record: aeRec }));
    writeFileSync(
      join(archErrRun, "cells.ndjson"),
      JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "full", task: "t-ae", round: 1, trial: 0 }, record: aeRec }) + "\n",
    );
    const aeTaskMap = new Map(aeTasks.map((t) => [t.id, t as Record<string, unknown>]));
    finalizeRunVerdictFiles({
      out: archErrRun,
      skill: "demo-skill",
      tasksById: aeTaskMap,
      deliverableArchiveErrors: new Map([[aeCell, "EACCES: copy failed"]]),
      timeoutMs: 300_000,
    });
    finalizeRunVerdictFiles({
      out: archErrRun,
      skill: "demo-skill",
      tasksById: aeTaskMap,
      timeoutMs: 300_000,
    });
    const persistedAeGrading = JSON.parse(readFileSync(join(aeCell, "grading.json"), "utf8"));
    expect(persistedAeGrading.deliverable_archive_error).toBe("EACCES: copy failed");
    await expect(regradeRunDir(archErrRun)).rejects.toThrow(/E_REGRADE_INPUT.*deliverable archiving failed/);
    mkdirSync(join(aeCell, "deliverables"), { recursive: true });
    writeFileSync(join(aeCell, "deliverables", "out.md"), "recovered\n");
    finalizeRunVerdictFiles({
      out: archErrRun,
      skill: "demo-skill",
      tasksById: aeTaskMap,
      deliverableArchiveSucceeded: new Set([aeCell]),
      timeoutMs: 300_000,
    });
    const clearedAeGrading = JSON.parse(readFileSync(join(aeCell, "grading.json"), "utf8"));
    expect(clearedAeGrading.deliverable_archive_error).toBeUndefined();
    expect(clearedAeGrading.scorecard.style_hygiene.deliverables_clean).toBe(true);

    // (e) buildRecord recomputes canonical style_hygiene from original task + delta.json when ignoring override grading.json
    const ovRun = join(root, "override-hygiene-run");
    mkdirSync(join(ovRun, "gskills-tasks"), { recursive: true });
    mkdirSync(join(ovRun, "skill"), { recursive: true });
    const skillMd = "---\nname: demo-skill\ndescription: demo\n---\n\n1. Do the thing.\n";
    writeFileSync(join(ovRun, "skill", "SKILL.md"), skillMd);
    const ovRawTasks = [{ id: "t-ov", prompt: "ov", must: ["OK"], deliverables: ["out.md"], protected_paths: ["config/locked.json"] }];
    const ovTasksJson = JSON.stringify([{ id: "t-ov", prompt: "ov", must: ["OK"] }]);
    writeFileSync(join(ovRun, "gskills-tasks", "raw-tasks.json"), JSON.stringify(ovRawTasks));
    writeFileSync(join(ovRun, "gskills-tasks", "tasks.json"), ovTasksJson);
    writeFileSync(
      join(ovRun, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: {
          skill: "demo-skill",
          host: "claude",
          models: ["claude-opus-5-5"],
          tasks_only: null,
          tasks_sha256: createHash("sha256").update(ovTasksJson).digest("hex"),
          lock_sha256: null,
          ext_sha256: null,
        },
        arms: { before: { kind: "full" } },
      }),
    );
    const ovCell = join(ovRun, "runs", "claude-opus-5-5", "before", "t-ov", "r1-t0");
    mkdirSync(join(ovCell, "deliverables"), { recursive: true });
    writeFileSync(join(ovCell, "deliverables", "out.md"), "ok\n");
    writeFileSync(join(ovCell, "delta.json"), JSON.stringify({ added: ["out.md", "scratch.tmp"], changed: ["config/locked.json"], deleted: [] }));
    writeFileSync(
      join(ovCell, "trial.json"),
      JSON.stringify({ record: { model: "claude-opus-5-5", arm: "before", task: "t-ov", round: 1, trial: 0, termination: { kind: "completed" }, check: true, turns: ["OK"], opened: true } }),
    );
    writeFileSync(
      join(ovCell, "grading.json"),
      JSON.stringify({
        schema_version: 1,
        tasks_override: true,
        evidence_complete: true,
        failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null },
        trajectory: computeRegressiveFlips([]),
        scorecard: { style_hygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] } },
      }),
    );
    const ovRecord = buildRecord(ovRun);
    const ovSession = ovRecord.sessions.find((s) => s.task === "t-ov")!;
    expect(ovSession.scorecard?.style_hygiene.clean).toBe(false);
    expect(ovSession.scorecard?.style_hygiene.protected_file_edits).toEqual(["config/locked.json"]);
    expect(ovSession.scorecard?.style_hygiene.stray_temp_files).toEqual(["scratch.tmp"]);

    // (f) Strict 1-to-1 journal reconciliation: rejects conflicting coordinates & uses parsed r2-t1 path coords
    const idRun = join(root, "identity-run");
    mkdirSync(join(idRun, "gskills-tasks"), { recursive: true });
    writeFileSync(join(idRun, "gskills-tasks", "tasks.json"), JSON.stringify([{ id: "t-id", prompt: "id", must: ["OK"] }]));
    writeFileSync(join(idRun, "gskills-tasks", "tasks.ext.json"), JSON.stringify({ tasks: { "t-id": { judge: "check" } } }));
    writeFileSync(
      join(idRun, "gskills-arms.json"),
      JSON.stringify({
        schema_version: 1,
        call: { skill: "demo-skill", host: "claude", models: ["google/gemini-4-neon"], tasks_only: true },
        arms: { full: { kind: "full" } },
      }),
    );
    const r2t1Cell = join(idRun, "runs", "google_gemini-4-neon", "full", "t-id", "r2-t1");
    mkdirSync(r2t1Cell, { recursive: true });
    writeFileSync(
      join(r2t1Cell, "trial.json"),
      JSON.stringify({ record: { model: "google/gemini-4-neon", arm: "full", task: "t-id", termination: { kind: "completed" }, turns: ["OK"] } }),
    );
    writeFileSync(
      join(idRun, "cells.ndjson"),
      JSON.stringify({
        cell: { model: "google/gemini-4-neon", arm: "full", task: "t-id", round: 2, trial: 1 },
        record: { model: "google/gemini-4-neon", arm: "full", task: "t-id", round: 2, trial: 1, termination: { kind: "completed" }, judge: "done", outcome_state: "pass", turns: ["OK"] },
      }) + "\n",
    );
    const regradedR2T1 = await regradeRunDir(idRun);
    expect(regradedR2T1.trials).toHaveLength(1);
    expect(regradedR2T1.trials[0]!.reward.pass).toBe(true);
    writeFileSync(
      join(r2t1Cell, "trial.json"),
      JSON.stringify({ record: { model: "google/gemini-4-neon", arm: "full", task: "t-id", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["OK"] } }),
    );
    await expect(regradeRunDir(idRun)).rejects.toThrow(/E_REGRADE_INPUT.*conflicts with directory r2-t1/);
    expect(() => auditRunTranscripts(idRun)).toThrow(/E_AUDIT_INPUT.*conflicts with directory r2-t1/);

    // (g) Directory deliverables pass settlement AND missing declared deliverables emit failing deliverable:<norm> check
    const dirDeliverableSettled = finalizeSettledTrialVerdict({
      skill: "demo-skill",
      task: { id: "t-dir", deliverables: ["empty-dir"] },
      trialRecord: { termination: { kind: "completed" }, check: true, turns: ["done"] },
      archivedDeliverables: [],
      archivedDeliverableDirs: ["empty-dir"],
    });
    expect(dirDeliverableSettled.reward.pass).toBe(true);
    expect(dirDeliverableSettled.grading.deliverables_missing).toEqual([]);
    expect(dirDeliverableSettled.grading.scorecard.style_hygiene.deliverables_clean).toBe(true);
    expect(dirDeliverableSettled.grading.checks.some((c) => c.id === "deliverable:empty-dir" && c.passed)).toBe(true);

    const missingDeliverableSettled = finalizeSettledTrialVerdict({
      skill: "demo-skill",
      task: { id: "t-miss-deliv", deliverables: ["required.txt"] },
      trialRecord: { termination: { kind: "completed" }, check: true, turns: ["done"] },
      archivedDeliverables: [],
      archivedDeliverableDirs: [],
    });
    expect(missingDeliverableSettled.reward.pass).toBe(false);
    expect(missingDeliverableSettled.reward.model_failure).toBe(true);
    expect(missingDeliverableSettled.grading.checks.some((c) => c.id === "deliverable:required.txt" && !c.passed)).toBe(true);

    // (h) Empty-dir deliverables_copied_dirs survives settlement when priorGrading is passed
    const settledFromPrior = finalizeSettledTrialVerdict({
      skill: "demo-skill",
      task: { id: "t-dir", deliverables: ["empty-dir"] },
      trialRecord: { termination: { kind: "completed" }, check: true, turns: ["done"] },
      provisionalGrading: dirDeliverableSettled.grading,
      provisionalReward: dirDeliverableSettled.reward,
    });
    expect(settledFromPrior.grading.deliverables_copied_dirs).toEqual(["empty-dir"]);
    expect(settledFromPrior.grading.scorecard.style_hygiene.deliverables_clean).toBe(true);
    expect(settledFromPrior.grading.scorecard.style_hygiene.clean).toBe(true);

    // (i) auditRunTranscripts surfaces explicit diagnostic_override provenance when override verdicts are present
    const ovAuditRun = join(root, "ov-audit-run");
    mkdirSync(join(ovAuditRun, "gskills-tasks"), { recursive: true });
    writeFileSync(join(ovAuditRun, "gskills-tasks", "tasks.json"), JSON.stringify([{ id: "t-aud", prompt: "aud", must: ["OK"] }]));
    writeFileSync(join(ovAuditRun, "gskills-arms.json"), JSON.stringify({ schema_version: 1, call: { skill: "demo-skill", host: "claude", models: ["claude-opus-5-5"], tasks_only: null }, arms: { full: { kind: "full" } } }));
    const audCell = join(ovAuditRun, "runs", "claude-opus-5-5", "full", "t-aud", "r1-t0");
    mkdirSync(audCell, { recursive: true });
    writeFileSync(join(audCell, "trial.json"), JSON.stringify({ record: { model: "claude-opus-5-5", arm: "full", task: "t-aud", round: 1, trial: 0, termination: { kind: "completed" }, check: false, outcome_state: "fail", turns: ["NO"] } }));
    const ovAudReward = { schema_version: 1 as const, reward: 1, pass: true, submission_exists: true, build_ok: true, checks_passed: 1, checks_total: 1, overall_score: 1, infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, regraded_at: "2026-12-11T00:00:00Z", tasks_override: true };
    const ovAudCard = buildTrialScorecard({ reward: ovAudReward, task: { id: "t-aud" }, trajectory: computeRegressiveFlips([]), styleHygiene: { clean: true, deliverables_clean: true, protected_file_edits: [], stray_temp_files: [] }, skillActivated: false, skillLoaded: false, turns: 1, toolCalls: 0, wallMs: null, usage: null, costUsd: null });
    writeFileSync(join(audCell, "reward.json"), JSON.stringify(ovAudReward));
    writeFileSync(join(audCell, "grading.json"), JSON.stringify({ schema_version: 1, tasks_override: true, evidence_complete: true, regraded_at: "2026-12-11T00:00:00Z", failure: { infra_error: null, model_failure: false, excluded_from_model_pass_rate: false, reason: null }, trajectory: computeRegressiveFlips([]), scorecard: ovAudCard }));
    const auditedOv = auditRunTranscripts(ovAuditRun);
    expect(auditedOv.totals.diagnostic_override_trials).toBe(1);
    expect(formatTranscriptAuditReport(auditedOv)).toContain("diagnostic_overrides=1");

    // (j) materializeCachedCellEvidence deletes stale delta.json when cached control has delta: null
    const staleDeltaCell = join(root, "stale-delta-cell");
    mkdirSync(staleDeltaCell, { recursive: true });
    writeFileSync(join(staleDeltaCell, "delta.json"), JSON.stringify({ changed: ["config/locked.json"] }));
    materializeCachedCellEvidence(staleDeltaCell, { model: "claude-opus-5-5", arm: "none", task: "t1", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["OK"] }, null, null, null, null);
    expect(existsSync(join(staleDeltaCell, "delta.json"))).toBe(false);

    // (k) Malformed non-trailing cells.ndjson line fails closed while trailing truncated JSON is tolerated
    const badJournalRun = join(root, "bad-journal-run");
    mkdirSync(join(badJournalRun, "gskills-tasks"), { recursive: true });
    writeFileSync(join(badJournalRun, "gskills-tasks", "tasks.json"), JSON.stringify([{ id: "t-bj", prompt: "bj", must: ["OK"] }]));
    writeFileSync(join(badJournalRun, "gskills-arms.json"), JSON.stringify({ schema_version: 1, call: { skill: "demo-skill", host: "claude", models: ["claude-opus-5-5"], tasks_only: null }, arms: { full: { kind: "full" } } }));
    const bjCell = join(badJournalRun, "runs", "claude-opus-5-5", "full", "t-bj", "r1-t0");
    mkdirSync(bjCell, { recursive: true });
    const bjRec = { model: "claude-opus-5-5", arm: "full", task: "t-bj", round: 1, trial: 0, termination: { kind: "completed" }, check: true, outcome_state: "pass", turns: ["OK"] };
    writeFileSync(join(bjCell, "trial.json"), JSON.stringify({ record: bjRec }));
    writeFileSync(join(badJournalRun, "cells.ndjson"), "{corrupt\n" + JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "full", task: "t-bj", round: 1, trial: 0 }, record: bjRec }) + "\n");
    await expect(regradeRunDir(badJournalRun)).rejects.toThrow(/E_REGRADE_INPUT.*malformed JSON in cells\.ndjson at line 1/);
    expect(() => auditRunTranscripts(badJournalRun)).toThrow(/E_AUDIT_INPUT.*malformed JSON in cells\.ndjson at line 1/);
    writeFileSync(join(badJournalRun, "cells.ndjson"), JSON.stringify({ cell: { model: "claude-opus-5-5", arm: "full", task: "t-bj", round: 1, trial: 0 }, record: bjRec }) + "\n{\"cell\":{\"model\":\"truncated\n");
    expect((await regradeRunDir(badJournalRun)).trials).toHaveLength(1);
  });

  test("cache-TTL guard and reasoning guards resolve astra shorthand safely by role without crashing on Array.map", () => {
    const arms = [
      { name: "before", promptPrefixSha256: "p1", apiKeyId: "k1" },
      { name: "after", promptPrefixSha256: "p1", apiKeyId: "k1" },
    ];
    const astraGuard = checkAnthropicCacheTtlGuard({ models: ["astra"], arms, costEvalMode: true, parallel: 2 });
    expect(astraGuard).toMatchObject({ ok: true, mode: "not_applicable" });
    const canonicalOpenAi = checkAnthropicCacheTtlGuard({ models: ["gpt-6.2-astra"], arms, costEvalMode: true, parallel: 2 });
    expect(canonicalOpenAi).toMatchObject({ ok: true, mode: "not_applicable" });
    const mixedWithAnth = checkAnthropicCacheTtlGuard({ models: ["astra", "claude-opus-5-5"], arms, costEvalMode: true, parallel: 2 });
    expect(mixedWithAnth.ok).toBe(false);
    if (!mixedWithAnth.ok) expect(mixedWithAnth.code).toBe("E_ANTHROPIC_CACHE_TTL_CONTAMINATION");

    const subjGuard = resolveReasoningModelGuards("astra", { role: "subject", timeoutMs: 300_000 });
    expect(subjGuard.ok).toBe(true);
    if (subjGuard.ok) expect(subjGuard.model).toBe("gpt-6.3-astra");

    const opusGuard = resolveReasoningModelGuards("claude-opus-5-6", { role: "subject" });
    expect(opusGuard).toMatchObject({ ok: true, is_reasoning: true });

    const judgeGuard = resolveReasoningModelGuards("astra", { role: "judge", timeoutMs: 300_000 });
    expect(judgeGuard.ok).toBe(true);
    if (judgeGuard.ok) expect(judgeGuard.model).toBe("gpt-6.3-astra");
  });
});
