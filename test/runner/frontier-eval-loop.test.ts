import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { applyReasoningGuardsToRunnerArgs, main, splitArgs } from "../../runner/src/cli.ts";
import {
  applyPublicPrecheckGrading,
  loadResumedCooldownState,
  materializeCachedCellEvidence,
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
  planInterleavedPairedSchedule,
  readPlainOrZstd,
  resolveReasoningModelGuards,
  resolveTaskTriggerSpec,
  validateTaskFrontierFields,
} from "../../runner/src/frontier.ts";
import { NEON_DEFAULT_OUTPUT_CAPS } from "../../runner/src/policy.ts";
import { buildRecord, classify, type SessionRecord } from "../../runner/src/record.ts";
import {
  aggregateScorecards,
  archiveTrialDeliverables,
  auditRunTranscripts,
  buildTrialScorecard,
  computeRegressiveFlips,
  extractVerificationCheckpoints,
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
      expect(applied.rest).toContain("300");
      expect(applied.rest).toContain("--max-output-tokens");
      expect(applied.rest).toContain("24576");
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
      expect(opusApplied.rest).toContain("--timeout");
      expect(opusApplied.rest).toContain("300");
      expect(opusApplied.rest).not.toContain("--max-output-tokens");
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

    // 4. Mixed-model run does NOT inject global --max-output-tokens 24576 onto non-Gemini subjects
    const mixed = applyReasoningGuardsToRunnerArgs(["--trials", "1"], ["google/gemini-4-neon", "claude-opus-5-5"]);
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.rest).toContain("--timeout");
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

    // auditRunTranscripts honors verified regraded verdict (t-crashed-precheck now passes!)
    const postAudit = auditRunTranscripts(runDir);
    const crashedAudited = postAudit.surfaced.find((t) => t.task_id === "t-crashed-precheck");
    expect(crashedAudited?.pass ?? true).toBe(true);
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
});
