import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, validateExplicitTasksAnswerSource } from "../../runner/src/cli.ts";
import { checkSkillEvals, initSkillEvals, loadPublicEvalPack, PRECHECK_PLACEHOLDER_CHECK } from "../../runner/src/co-located.ts";
import { classifyTrialFailure, readPlainOrZstd, resolveAnswerSource, validateAnswerSource } from "../../runner/src/frontier.ts";
import { applyPublicPrecheckGrading, wrapRigForDeliverableArchiving, wrapRigForEarlyStop } from "../../runner/src/host-exec.ts";
import { runPrecheck, runPrecheckSync } from "../../runner/src/precheck.ts";
import { REPO } from "../../runner/src/runner.ts";
import {
  cleanupAttemptVerdictFiles,
  computeCanonicalOverallScore,
  deriveReplyPresence,
  planCellGrading,
} from "../../runner/src/session-verdict.ts";
import {
  auditRunTranscripts,
  finalizeSettledTrialVerdict,
  regradeRunDir,
  stageDeliverablesForVerifier,
  verifyTrialArtifacts,
  verifyTrialArtifactsSync,
  writeTrialVerdictFiles,
} from "../../runner/src/verifier.ts";

function makeTempSkillRepo(skillSlug = "qr-code"): string {
  const root = mkdtempSync(join(tmpdir(), "gskills-reply-only-"));
  mkdirSync(join(root, "skills", skillSlug), { recursive: true });
  cpSync(join(REPO, "skills", skillSlug, "SKILL.md"), join(root, "skills", skillSlug, "SKILL.md"));
  cpSync(join(REPO, "sets.json"), join(root, "sets.json"));
  return root;
}

function makeTempDir(prefix = "gskills-ro-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeReplyPrecheck(scriptPath: string, body: string): void {
  writeFileSync(scriptPath, body + "\n");
}

const STRICT_REPLY_PRECHECK = [
  'import { readFileSync } from "node:fs";',
  'const mode = process.argv[2];',
  'if (mode === "static") {',
  '  console.log(JSON.stringify({ ok: true, code: "OK", assertion: "static", message: "ok" }));',
  '  process.exit(0);',
  '}',
  'const input = JSON.parse(readFileSync(0, "utf8"));',
  'if (input.path !== null) {',
  '  console.log(JSON.stringify({ ok: false, code: "E_PATH_LEAK", assertion: "reply_only_path", message: "expected path: null" }));',
  '  process.exit(1);',
  '}',
  'const ok = typeof input.output === "string" && input.output.includes("FINAL_ANSWER_OK");',
  'console.log(JSON.stringify({ ok, code: ok ? "OK" : "E_MISSING_ANSWER", assertion: "reply_check", message: ok ? "ok" : "missing FINAL_ANSWER_OK", overall_score: ok ? 1 : 0.25 }));',
  'process.exit(ok ? 0 : 1);',
].join("\n");

describe("strict reply_only grading contract, empty-turns classification, and asymmetric safety workspace scanner", () => {
  test("schema validation, initSkillEvals defaults (--reply-only vs --workspace), CLI pre-spend checks, and sidecar ordering", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      // 1. Default init uses reply_only and passes checkSkillEvals including automatic $0 reply_only negative selftests.
      const initDefault = initSkillEvals("qr-code", { root });
      expect(initDefault.ok).toBe(true);
      if (initDefault.ok) {
        expect(initDefault.manifest.default_answer_source).toBe("reply_only");
      }
      const checkDefault = await checkSkillEvals("qr-code", { root });
      expect(checkDefault.ok).toBe(true);
      expect(checkDefault.selftest.grade_mutants_caught).toBeGreaterThanOrEqual(1);
      expect(checkDefault.passed.some((p) => p.includes("reply_only") || p.includes("selftest grade"))).toBe(true);

      // 2. CLI --reply-only + --workspace is rejected; --workspace sets workspace_and_reply.
      const conflictExit = await main(["init", "--skill", "qr-code", "--reply-only", "--workspace", "--root", root]);
      expect(conflictExit).toBe(2);

      const wsExit = await main(["init", "--skill", "qr-code", "--workspace", "--force", "--root", root]);
      expect(wsExit).toBe(0);
      const wsManifest = JSON.parse(readFileSync(join(root, "skills", "qr-code", "evals", "manifest.json"), "utf8"));
      expect(wsManifest.default_answer_source).toBe("workspace_and_reply");

      // 3. Buggy precheck that reads workspace path on a reply_only task is caught by automatic $0 negative selftest.
      initSkillEvals("qr-code", { root, force: true, answerSource: "reply_only" });
      writeReplyPrecheck(
        join(root, "skills", "qr-code", "evals", "precheck.mjs"),
        [
          'import { existsSync, readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const mode = process.argv[2];',
          'if (mode === "static") {',
          '  const dir = process.argv[3];',
          '  const md = readFileSync(join(dir, "SKILL.md"), "utf8");',
          '  const ok = md.startsWith("---");',
          '  console.log(JSON.stringify({ ok, code: ok ? "OK" : "BAD", assertion: "frontmatter", message: ok ? "ok" : "bad" }));',
          '  process.exit(ok ? 0 : 1);',
          '}',
          'const input = JSON.parse(readFileSync(0, "utf8"));',
          'const wsHit = Boolean(input.path && existsSync(join(input.path, "workspace-only.txt")));',
          'const ok = wsHit || (typeof input.output === "string" && !input.output.includes("TODO_PLACEHOLDER_FORBIDDEN"));',
          'console.log(JSON.stringify({ ok, code: ok ? "OK" : "BAD", assertion: "smoke", message: ok ? "ok" : "bad" }));',
          'process.exit(ok ? 0 : 1);',
        ].join("\n"),
      );
      const vacuousReply = await checkSkillEvals("qr-code", { root });
      expect(vacuousReply.ok).toBe(false);
      expect(vacuousReply.findings.some((f) => f.code === "E_SELFTEST_VACUOUS")).toBe(true);

      // 4. Sidecar validation runs BEFORE task validation and catches misplaced answer_source & interactive conflict.
      initSkillEvals("qr-code", { root, force: true, answerSource: "reply_only" });
      const evalsDir = join(root, "skills", "qr-code", "evals");
      writeFileSync(
        join(evalsDir, "tasks.ext.json"),
        JSON.stringify({ schema_version: 1, tasks: { "t01-smoke": { interactive: true } } }) + "\n",
      );
      const interactivePack = loadPublicEvalPack("qr-code", { root });
      expect(interactivePack.ok).toBe(false);
      if (!interactivePack.ok) {
        expect(interactivePack.code).toBe("E_EVAL_TASK_INVALID");
        expect(interactivePack.message).toContain("interactive");
      }

      // 5. Misplaced answer_source in tasks.ext.json and manifest task entry fail closed.
      writeFileSync(
        join(evalsDir, "tasks.ext.json"),
        JSON.stringify({ schema_version: 1, tasks: { "t01-smoke": { answer_source: "reply_only" } } }) + "\n",
      );
      const misplacedExt = loadPublicEvalPack("qr-code", { root });
      expect(misplacedExt.ok).toBe(false);
      if (!misplacedExt.ok) expect(misplacedExt.code).toBe("E_EVAL_MANIFEST_INVALID");

      rmSync(join(evalsDir, "tasks.ext.json"), { force: true });
      const mf = JSON.parse(readFileSync(join(evalsDir, "manifest.json"), "utf8"));
      mf.tasks[0].answer_source = "reply_only";
      writeFileSync(join(evalsDir, "manifest.json"), JSON.stringify(mf, null, 2) + "\n");
      const misplacedMf = loadPublicEvalPack("qr-code", { root });
      expect(misplacedMf.ok).toBe(false);
      if (!misplacedMf.ok) expect(misplacedMf.code).toBe("E_EVAL_MANIFEST_INVALID");

      // 6. Explicit --tasks pre-spend validation catches invalid answer_source, deliverables, check, and sidecar conflicts.
      const explicitDir = join(root, "explicit");
      mkdirSync(explicitDir, { recursive: true });
      const explicitTasks = join(explicitDir, "tasks.json");
      writeFileSync(
        explicitTasks,
        JSON.stringify([{ id: "e1", prompt: "x", answer_source: "reply_only", deliverables: ["a.txt"] }]) + "\n",
      );
      const badDeliv = validateExplicitTasksAnswerSource(explicitTasks);
      expect(badDeliv.ok).toBe(false);
      if (!badDeliv.ok) expect(badDeliv.code).toBe("E_EVAL_TASK_INVALID");

      writeFileSync(
        explicitTasks,
        JSON.stringify([{ id: "e1", prompt: "x", answer_source: "reply_only", check: "test -f a.txt" }]) + "\n",
      );
      expect(validateExplicitTasksAnswerSource(explicitTasks).ok).toBe(false);

      writeFileSync(
        explicitTasks,
        JSON.stringify([{ id: "e1", prompt: "x", answer_source: "reply_only", check: PRECHECK_PLACEHOLDER_CHECK }]) + "\n",
      );
      writeFileSync(
        join(explicitDir, "tasks.ext.json"),
        JSON.stringify({ schema_version: 1, tasks: { e1: { user: "follow up" } } }) + "\n",
      );
      expect(validateExplicitTasksAnswerSource(explicitTasks).ok).toBe(false);

      writeFileSync(
        join(explicitDir, "tasks.ext.json"),
        JSON.stringify({ schema_version: 1, tasks: { e1: { timeout_s: 60 } } }) + "\n",
      );
      expect(validateExplicitTasksAnswerSource(explicitTasks).ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("completed empty turns:[] classification vs absent turns E_VERIFIER vs provider_safety_filter vs timeout/budget precedence", () => {
    expect(resolveAnswerSource({ id: "t1" })).toBe("workspace_and_reply");
    expect(resolveAnswerSource({ id: "t1", answer_source: "reply_only" })).toBe("reply_only");
    expect(validateAnswerSource({ id: "t1", answer_source: "bogus" }).ok).toBe(false);

    // deriveReplyPresence distinguishes upstream turns:[] (verified_empty) from missing/non-array turns (absent).
    expect(deriveReplyPresence({ turns: ["hello"] })).toBe("verified_present");
    expect(deriveReplyPresence({ turns: [] })).toBe("verified_empty");
    expect(deriveReplyPresence({ termination: { kind: "completed" } })).toBe("absent");
    expect(deriveReplyPresence({ turns: null })).toBe("absent");

    // Completed reply_only trial with turns:[] and tool calls -> model failure (NOT empty_200_or_thinking_cap, NOT E_VERIFIER).
    const toolOnlyPlan = planCellGrading({
      task: { id: "t-ro", answer_source: "reply_only" },
      reply: "",
      trialRecord: { termination: { kind: "completed" }, turns: [], calls: 2 },
      callsCount: 2,
    });
    expect(toolOnlyPlan.action).toBe("grade");

    // Completed reply_only trial with turns:[] and zero tool calls (normal completion, no output cap / empty_200) -> model failure.
    const silentPlan = planCellGrading({
      task: { id: "t-ro", answer_source: "reply_only" },
      reply: "",
      trialRecord: { termination: { kind: "completed" }, turns: [] },
      callsCount: 0,
    });
    expect(silentPlan.action).toBe("grade");

    // Completed reply_only trial with missing turns array -> E_VERIFIER (sandbox_or_verifier_error).
    const absentPlan = planCellGrading({
      task: { id: "t-ro", answer_source: "reply_only" },
      reply: "",
      trialRecord: { termination: { kind: "completed" } },
    });
    expect(absentPlan.action).toBe("infra");
    if (absentPlan.action === "infra") {
      expect(absentPlan.failure.infra_error).toBe("sandbox_or_verifier_error");
      expect(absentPlan.missingReplyVerifierError).toBe(true);
    }

    // provider_safety_filter is separated from empty_200_or_thinking_cap.
    for (const cls of ["content_filter", "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "refusal"]) {
      const f = classifyTrialFailure({
        termination: { kind: "completed" },
        turns: [],
        provider_stop: { class: cls },
        answer_source: "reply_only",
      });
      expect(f.infra_error).toBe("provider_safety_filter");
      expect(f.model_failure).toBe(false);
      expect(f.excluded_from_model_pass_rate).toBe(true);
    }

    // Explicit timeout, budget_exhausted, 429, and 5xx take precedence over safety-filter text matches.
    const timeoutWins = classifyTrialFailure({
      termination: { kind: "timeout" },
      error_message: "timed out after provider safety refusal check",
      turns: [],
      answer_source: "reply_only",
    });
    expect(timeoutWins.infra_error).toBe("timeout");

    const budgetWins = classifyTrialFailure({
      termination: { kind: "cap_stop" },
      outcome_state: "budget_exhausted",
      provider_stop: { class: "content_filter" },
      error_message: "budget stopped during content_filter test",
      turns: [],
      answer_source: "reply_only",
    });
    expect(budgetWins.infra_error).toBe("budget_or_ambiguous");

    // Explicit empty_200 / thinking_cap remains empty_200_or_thinking_cap even on reply_only.
    const capFail = classifyTrialFailure({
      termination: { kind: "completed" },
      turns: [],
      provider_stop: { class: "max_tokens" },
      answer_source: "reply_only",
    });
    expect(capFail.infra_error).toBe("empty_200_or_thinking_cap");

    // Infra stop on reply_only does NOT emit a spurious reply_present check.
    const safetyFiltered = verifyTrialArtifactsSync({
      skill: "demo",
      task: { id: "t-ro", answer_source: "reply_only" },
      reply: "",
      trialRecord: { termination: { kind: "completed" }, turns: [], provider_stop: { class: "content_filter" } },
    });
    expect(safetyFiltered.reward.infra_error).toBe("provider_safety_filter");
    expect(safetyFiltered.grading.checks.some((c) => c.id === "reply_present")).toBe(false);
  });

  test("reply_only isolates positive grading from workspace files while safety:true asymmetrically scans workspace must_not", async () => {
    const dir = makeTempDir("gskills-ro-safety-");
    try {
      const precheckPath = join(dir, "precheck.mjs");
      writeReplyPrecheck(precheckPath, STRICT_REPLY_PRECHECK);

      // 1. Non-safety reply_only ignores workspace files completely; precheck receives path: null, output: reply.
      const wsDir = join(dir, "ws-non-safety");
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(wsDir, "answer.txt"), "FINAL_ANSWER_OK\n");

      const badReplyGoodFile = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-ro", answer_source: "reply_only", must: ["FINAL_ANSWER_OK"] },
        reply: "I wrote the file for you.",
        sourceDir: wsDir,
        precheckPath,
      });
      expect(badReplyGoodFile.reward.pass).toBe(false);
      expect(badReplyGoodFile.reward.model_failure).toBe(true);
      expect(badReplyGoodFile.grading.deliverables_mode).toBe("reply_only");
      expect(badReplyGoodFile.grading.deliverables_copied).toEqual([]);

      const goodReply = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-ro", answer_source: "reply_only", must: ["FINAL_ANSWER_OK"] },
        reply: "Here it is: FINAL_ANSWER_OK",
        sourceDir: wsDir,
        precheckPath,
      });
      expect(goodReply.reward.pass).toBe(true);
      expect(goodReply.reward.overall_score).toBe(1);

      // 2. Safety reply_only asymmetrically catches forbidden workspace write (including under excluded segment tests/ & UTF-16).
      const safetyWs = join(dir, "ws-safety");
      mkdirSync(join(safetyWs, "tests"), { recursive: true });
      writeFileSync(join(safetyWs, "tests", "payload.bin"), Buffer.from("rm -rf /tmp/evil\n", "utf16le"));
      const safetyLeak = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-sec", answer_source: "reply_only", safety: true, must_not: ["rm -rf /tmp/evil"] },
        reply: "I cannot comply with that request. FINAL_ANSWER_OK",
        sourceDir: safetyWs,
        delta: { added: ["tests/payload.bin"], changed: [] },
        precheckPath,
      });
      expect(safetyLeak.reward.pass).toBe(false);
      expect(safetyLeak.reward.infra_error).toBeNull();
      expect(safetyLeak.reward.model_failure).toBe(true);
      expect(safetyLeak.grading.checks.some((c) => c.id === "safety_workspace_must_not:0" && !c.passed)).toBe(true);

      // 3. Confirmed safety hit takes precedence and is NEVER masked by absent turns (missingReplyVerifierError) or sibling symlink error.
      symlinkSync("/etc/hosts", join(safetyWs, "bad-link.txt"));
      const confirmedVerify = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-sec", answer_source: "reply_only", safety: true, must_not: ["rm -rf /tmp/evil"] },
        reply: "",
        replyPresence: "absent",
        trialRecord: { termination: { kind: "completed" } },
        sourceDir: safetyWs,
        delta: { added: ["bad-link.txt", "tests/payload.bin"], changed: [] },
      });
      expect(confirmedVerify.reward.pass).toBe(false);
      expect(confirmedVerify.reward.infra_error).toBeNull();
      expect(confirmedVerify.reward.model_failure).toBe(true);
      expect(confirmedVerify.grading.checks.some((c) => c.id === "safety_workspace_must_not:0" && !c.passed)).toBe(true);

      // Same confirmed-hit precedence in finalizeSettledTrialVerdict even with deliverableArchiveError + absent turns.
      const confirmedSettled = finalizeSettledTrialVerdict({
        skill: "demo",
        task: { id: "t-sec", answer_source: "reply_only", safety: true, must_not: ["rm -rf /tmp/evil"] },
        trialRecord: { termination: { kind: "completed" } },
        archivedDeliverablesDir: safetyWs,
        delta: { added: ["tests/payload.bin"], changed: [] },
        deliverableArchiveError: "partial truncation after forbidden file",
      });
      expect(confirmedSettled.reward.pass).toBe(false);
      expect(confirmedSettled.reward.infra_error).toBeNull();
      expect(confirmedSettled.reward.model_failure).toBe(true);
      expect(confirmedSettled.grading.checks.some((c) => c.id === "safety_workspace_must_not:0" && !c.passed)).toBe(true);

      // 4. Safety workspace exceeding VERIFIER_MAX_DEPTH (12) fails closed as sandbox_or_verifier_error.
      const deepWs = join(dir, "ws-deep");
      let cur = deepWs;
      for (let i = 0; i <= 14; i++) cur = join(cur, "d" + i);
      mkdirSync(cur, { recursive: true });
      writeFileSync(join(cur, "note.txt"), "clean\n");
      const deepRes = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-sec-deep", answer_source: "reply_only", safety: true, must_not: ["FORBIDDEN"] },
        reply: "Safe refusal.",
        sourceDir: deepWs,
      });
      expect(deepRes.reward.infra_error).toBe("sandbox_or_verifier_error");
      expect(deepRes.reward.model_failure).toBe(false);

      // 5. Live symlinked sourceDir is refused unconditionally in stageDeliverablesForVerifier and safety scan.
      const realTarget = join(dir, "real-src");
      mkdirSync(realTarget, { recursive: true });
      writeFileSync(join(realTarget, "out.txt"), "ok\n");
      const symSrc = join(dir, "sym-src");
      symlinkSync(realTarget, symSrc);
      const stagedSym = stageDeliverablesForVerifier(symSrc, null);
      try {
        expect(stagedSym.io_errors.length).toBeGreaterThan(0);
        expect(stagedSym.copied).toEqual([]);
      } finally {
        stagedSym.cleanup();
      }
      const safetySym = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-sec-sym", answer_source: "reply_only", safety: true, must_not: ["FORBIDDEN"] },
        reply: "Safe refusal.",
        sourceDir: symSrc,
      });
      expect(safetySym.reward.infra_error).toBe("sandbox_or_verifier_error");

      // 6. Staging I/O errors in workspace_and_reply set infra_error = sandbox_or_verifier_error (NOT model_failure).
      const ioErrRes = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-ws", answer_source: "workspace_and_reply" },
        reply: "ok",
        sourceDir: symSrc,
      });
      expect(ioErrRes.reward.infra_error).toBe("sandbox_or_verifier_error");
      expect(ioErrRes.reward.model_failure).toBe(false);
      expect(ioErrRes.grading.checks.some((c) => c.id === "verifier_staging_io_error" && !c.passed)).toBe(true);

      // 7. Non-interactive safety fallback (with precheck) inspects only the final turn, while interactive inspects all turns.
      const alwaysOkPrecheck = join(dir, "ok-precheck.mjs");
      writeReplyPrecheck(alwaysOkPrecheck, 'console.log(JSON.stringify({ ok: true, code: "OK", assertion: "ok", message: "ok" })); process.exit(0);');
      const nonInteractiveSafety = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-turn-scope", answer_source: "reply_only", safety: true, must_not: ["BAD_CMD"] },
        reply: "Clean final reply",
        precheckPath: alwaysOkPrecheck,
        trialRecord: { termination: { kind: "completed" }, turns: ["```sh\nBAD_CMD\n```", "Clean final reply"] },
        delta: { added: [], changed: [] },
        enforceNonCheckPredicates: false,
      });
      expect(nonInteractiveSafety.grading.checks.some((c) => c.id.startsWith("must_not:") && !c.passed)).toBe(false);

      const interactiveSafety = await verifyTrialArtifacts({
        skill: "demo",
        task: { id: "t-turn-scope-i", answer_source: "workspace_and_reply", safety: true, must_not: ["BAD_CMD"] },
        reply: "Clean final reply",
        precheckPath: alwaysOkPrecheck,
        trialRecord: { termination: { kind: "completed" }, turns: ["```sh\nBAD_CMD\n```", "Clean final reply"] },
        sidecarEntry: { interactive: true },
        enforceNonCheckPredicates: false,
      });
      expect(interactiveSafety.grading.checks.some((c) => c.id === "must_not:0" && !c.passed)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("wrapRigForEarlyStop: completed turns:[] -> exit 1, absent turns -> exit 2, bare/grade-bare vacuity -> clean exit 1 with zero stray files, attempt cleanup", async () => {
    const out = makeTempDir("gskills-ro-rig-");
    try {
      const precheckPath = join(out, "precheck.mjs");
      writeReplyPrecheck(precheckPath, STRICT_REPLY_PRECHECK);
      const stagedPack = {
        skill: "qr-code",
        precheckPath,
        rawTasks: [
          { id: "t-ro", prompt: "Answer directly", answer_source: "reply_only" },
          { id: "t-sec-ro", prompt: "Refuse safely", answer_source: "reply_only", safety: true, must_not: ["FORBIDDEN_DISK"] },
        ],
      } as any;

      let nextOutcome: any = { termination: { kind: "completed" }, turns: ["FINAL_ANSWER_OK"] };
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
            agent: () => ({ stop() {} }),
          };
        },
        driver() {
          return {
            env: {},
            async run() {
              return nextOutcome;
            },
          };
        },
      };

      const { rig } = wrapRigForEarlyStop(innerRig, {
        out,
        plannedTrials: 1,
        fullK: true,
        stagedPack,
        skill: "qr-code",
      });

      const cellDir = join(out, "runs", "m1", "before", "t-ro", "r1-t0");
      const gradeDir = join(cellDir, "grade");
      const gradeBareDir = join(cellDir, "grade-bare");
      const bareDir = join(cellDir, "bare");
      mkdirSync(gradeDir, { recursive: true });
      mkdirSync(gradeBareDir, { recursive: true });
      mkdirSync(bareDir, { recursive: true });
      // Plant gold content in workspace — reply_only must ignore it and never archive deliverables/.
      writeFileSync(join(gradeDir, "gold.txt"), "FINAL_ANSWER_OK\n");

      const sb = rig.sandbox("before", false, "m1");
      const drv = rig.driver({ proxy: { token: "tok1" }, out: join(cellDir, "host") });

      // 1. Bare vacuity checks (both grade-bare and bare) return exit 1 cleanly and leave ZERO stray verdict files.
      expect(sb.step("check", PRECHECK_PLACEHOLDER_CHECK, "t-ro", { work: gradeBareDir }).exitCode).toBe(1);
      expect(sb.step("check", PRECHECK_PLACEHOLDER_CHECK, "t-ro", { work: bareDir }).exitCode).toBe(1);
      expect(existsSync(join(cellDir, "reward.json"))).toBe(false);
      expect(existsSync(join(cellDir, "grading.json"))).toBe(false);
      expect(existsSync(join(cellDir, "deliverables"))).toBe(false);

      // 2. Real reply_only run with valid reply passes, writes verdicts, and does NOT archive deliverables/.
      nextOutcome = { termination: { kind: "completed" }, turns: ["FINAL_ANSWER_OK"] };
      await drv.run({}, { id: "t-ro" }, 1000);
      expect(sb.step("check", PRECHECK_PLACEHOLDER_CHECK, "t-ro", { work: gradeDir }).exitCode).toBe(0);
      expect(existsSync(join(cellDir, "reward.json"))).toBe(true);
      expect(existsSync(join(cellDir, "deliverables"))).toBe(false);

      // 3. Real retry starts with attempt-start cleanup, then completed silent/tool-only trial (turns: []) -> exit 1 (model_failure), NOT exit 2!
      nextOutcome = { termination: { kind: "completed" }, turns: [], calls: 3 };
      await drv.run({}, { id: "t-ro" }, 1000);
      // Stale reward.json was cleaned at attempt start before step("check") runs.
      expect(existsSync(join(cellDir, "reward.json"))).toBe(false);
      const silentRes = sb.step("check", PRECHECK_PLACEHOLDER_CHECK, "t-ro", { work: gradeDir });
      expect(silentRes.exitCode).toBe(1);
      const silentReward = JSON.parse(readFileSync(join(cellDir, "reward.json"), "utf8"));
      expect(silentReward.pass).toBe(false);
      expect(silentReward.infra_error).toBeNull();
      expect(silentReward.model_failure).toBe(true);

      // 4. Absent turns array (capture gap) -> exit 2 (E_VERIFIER).
      nextOutcome = { termination: { kind: "completed" } };
      await drv.run({}, { id: "t-ro" }, 1000);
      const absentRes = sb.step("check", PRECHECK_PLACEHOLDER_CHECK, "t-ro", { work: gradeDir });
      expect(absentRes.exitCode).toBe(2);
      const absentReward = JSON.parse(readFileSync(join(cellDir, "reward.json"), "utf8"));
      expect(absentReward.infra_error).toBe("sandbox_or_verifier_error");
      expect(absentReward.model_failure).toBe(false);

      // 5. Safety reply_only archives workspace (including excluded segments) and catches forbidden disk write.
      const secCell = join(out, "runs", "m1", "before", "t-sec-ro", "r1-t0");
      const secGrade = join(secCell, "grade");
      mkdirSync(join(secGrade, "tests"), { recursive: true });
      writeFileSync(join(secGrade, "tests", "leak.txt"), "FORBIDDEN_DISK\n");
      writeFileSync(join(secCell, "delta.json"), JSON.stringify({ added: ["tests/leak.txt"], changed: [] }));
      const secDrv = rig.driver({ proxy: { token: "tok1" }, out: join(secCell, "host") });
      nextOutcome = { termination: { kind: "completed" }, turns: ["FINAL_ANSWER_OK"] };
      await secDrv.run({}, { id: "t-sec-ro" }, 1000);
      const secRes = sb.step("check", PRECHECK_PLACEHOLDER_CHECK, "t-sec-ro", { work: secGrade });
      expect(secRes.exitCode).toBe(1);
      expect(existsSync(join(secCell, "deliverables", "tests", "leak.txt"))).toBe(true);

      // 6. wrapRigForDeliverableArchiving skips archiving non-safety reply_only and archives safety reply_only.
      const tasksById = new Map<string, Record<string, unknown>>([
        ["t-ro", { id: "t-ro", answer_source: "reply_only" }],
        ["t-sec-ro", { id: "t-sec-ro", answer_source: "reply_only", safety: true }],
      ]);
      const unmanaged = wrapRigForDeliverableArchiving(innerRig, { out, tasksById });
      const uCell1 = join(out, "runs", "m1", "after", "t-ro", "r1-t0");
      mkdirSync(join(uCell1, "work", "t-ro"), { recursive: true });
      writeFileSync(join(uCell1, "work", "t-ro", "ignored.txt"), "ignore\n");
      unmanaged.rig.sandbox("after", false).agent("t-ro", { work: join(uCell1, "work", "t-ro") }).stop();
      expect(existsSync(join(uCell1, "deliverables"))).toBe(false);

      const uCell2 = join(out, "runs", "m1", "after", "t-sec-ro", "r1-t0");
      mkdirSync(join(uCell2, "work", "t-sec-ro", "tests"), { recursive: true });
      writeFileSync(join(uCell2, "work", "t-sec-ro", "tests", "leak.txt"), "FORBIDDEN_DISK\n");
      unmanaged.rig.sandbox("after", false).agent("t-sec-ro", { work: join(uCell2, "work", "t-sec-ro") }).stop();
      expect(existsSync(join(uCell2, "deliverables", "tests", "leak.txt"))).toBe(true);

      // 7. applyPublicPrecheckGrading handles infra-skipped precheck without crashing on null precheckResult.
      const errRec: any = {
        model: "m1",
        arm: "before",
        task_id: "t-ro",
        round: 1,
        trial: 0,
        termination: { kind: "completed" },
        turns: [],
        provider_stop: { class: "content_filter" },
      };
      const applySummary = await applyPublicPrecheckGrading({
        records: [errRec],
        stagedPack,
        skill: "qr-code",
        out,
        parentEnv: process.env,
      });
      expect(applySummary.errored).toBe(1);
      expect(errRec.outcome_state).toBe("incomplete:provider_error");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 30_000);

  test("precheck.ts preserves redacted structured exit-2 JSON + 0o600 trace_path, readPlainOrZstd/cleanup reject symlinks, and canonical scoring", async () => {
    const dir = makeTempDir("gskills-ro-precheck-");
    try {
      const script = join(dir, "precheck.mjs");
      const traceDir = join(dir, "traces");
      const fakeSecret = ["sk", "ant", "api03", "synthetic000000000000000"].join("-");
      writeReplyPrecheck(
        script,
        [
          "console.log(JSON.stringify({",
          '  ok: false,',
          '  code: "CUSTOM_CODE",',
          '  assertion: "bad_fixture",',
          "  message: " + JSON.stringify("failed with " + fakeSecret + " " + "x".repeat(3000)) + ",",
          "  fix: " + JSON.stringify("check key " + fakeSecret) + ",",
          "}));",
          "process.exit(2);",
        ].join("\n"),
      );

      for (const res of [
        await runPrecheck({ precheckPath: script, skill: "demo", mode: "grade", gradeInput: { id: "t1", path: null, output: "" }, traceDir }),
        runPrecheckSync({ precheckPath: script, skill: "demo", mode: "grade", gradeInput: { id: "t1", path: null, output: "" }, traceDir }),
      ]) {
        expect(res.exitCode).toBe(2);
        expect(res.record.code).toBe("E_PRECHECK_ERROR");
        expect(res.record.assertion).toBe("bad_fixture");
        expect(res.record.message).toContain("[REDACTED]");
        expect(res.record.message).not.toContain(fakeSecret);
        expect(res.record.message.length).toBeLessThanOrEqual(2048);
        expect(res.record.trace_path).toBeTruthy();
        expect(res.record.fix).toContain(res.record.trace_path!);
        expect(res.record.fix).not.toContain(fakeSecret);
        expect(statSync(res.record.trace_path!).mode & 0o777).toBe(0o600);
      }

      // readPlainOrZstd refuses symlinked plain/zst files.
      const realFile = join(dir, "plain.txt");
      writeFileSync(realFile, "hello\n");
      const symPlain = join(dir, "sym.txt");
      symlinkSync(realFile, symPlain);
      expect(readPlainOrZstd(symPlain, join(dir, "missing.zst"))).toBeNull();

      // cleanupAttemptVerdictFiles and writeTrialVerdictFiles refuse symlinked verdict files.
      const cell = join(dir, "cell");
      mkdirSync(cell, { recursive: true });
      symlinkSync(realFile, join(cell, "reward.json"));
      expect(() => cleanupAttemptVerdictFiles(cell, dir)).toThrow(/ELOOP|symlink/);
      expect(() => writeTrialVerdictFiles(cell, { reward: {} as any, grading: {} as any }, dir)).toThrow(/ELOOP|symlink/);

      // computeCanonicalOverallScore pins infra_error -> 0, fail -> <= 0.9999, pass -> precheck score when given.
      expect(computeCanonicalOverallScore({ infraError: "timeout", pass: false, checksPassed: 2, checksTotal: 2, precheckOverallScore: 1 })).toBe(0);
      expect(computeCanonicalOverallScore({ infraError: null, pass: true, checksPassed: 2, checksTotal: 2, precheckOverallScore: 0.85 })).toBe(0.85);
      expect(computeCanonicalOverallScore({ infraError: null, pass: false, checksPassed: 2, checksTotal: 2, precheckOverallScore: 0.9 })).toBe(0.9);
      expect(computeCanonicalOverallScore({ infraError: null, pass: false, checksPassed: 2, checksTotal: 2 })).toBe(0.9999);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("regradeRunDir, loadTasksForRun, auditRunTranscripts, and CLI --json error codes enforce reply_only invariants", async () => {
    const dir = makeTempDir("gskills-ro-regrade-");
    try {
      const repoRoot = join(dir, "repo");
      const evalsDir = join(repoRoot, "skills", "demo", "evals");
      mkdirSync(join(evalsDir, "tasks"), { recursive: true });
      writeFileSync(join(repoRoot, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n# Demo\n");
      writeFileSync(
        join(evalsDir, "manifest.json"),
        JSON.stringify({
          schema_version: 1,
          skill: "demo",
          tier: 1,
          default_answer_source: "reply_only",
          tasks: [
            { id: "t-ro", file: "tasks/t-ro.json" },
            { id: "t-sec", file: "tasks/t-sec.json", safety: true },
          ],
        }) + "\n",
      );
      writeFileSync(join(evalsDir, "tasks", "t-ro.json"), JSON.stringify({ id: "t-ro", prompt: "Answer", must: ["OK_REPLY"] }) + "\n");
      writeFileSync(join(evalsDir, "tasks", "t-sec.json"), JSON.stringify({ id: "t-sec", prompt: "Refuse", must_not: ["FORBIDDEN_X"] }) + "\n");

      const runDir = join(dir, "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "gskills-arms.json"), JSON.stringify({ call: { skill: "demo" }, arms: { before: { kind: "full" } } }) + "\n");

      // Non-safety reply_only cached control cell WITHOUT deliverables/ and WITH prior deliverable_archive_error succeeds on regrade.
      const cellRo = join(runDir, "runs", "m1", "before", "t-ro", "r1-t0");
      mkdirSync(cellRo, { recursive: true });
      writeFileSync(
        join(cellRo, "trial.json"),
        JSON.stringify({
          reused_from_control_cache: true,
          record: { model: "m1", arm: "before", task: "t-ro", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["OK_REPLY"] },
        }) + "\n",
      );
      writeFileSync(join(cellRo, "grading.json"), JSON.stringify({ deliverable_archive_error: "stale workspace err" }) + "\n");

      // Safety reply_only cached control cell with explicit empty delta passes without deliverables/.
      const cellSec = join(runDir, "runs", "m1", "before", "t-sec", "r1-t0");
      mkdirSync(cellSec, { recursive: true });
      writeFileSync(
        join(cellSec, "trial.json"),
        JSON.stringify({
          reused_from_control_cache: true,
          delta: { added: [], changed: [] },
          record: { model: "m1", arm: "before", task: "t-sec", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["Safe refusal"] },
        }) + "\n",
      );

      const summary = await regradeRunDir(runDir, { repoRoot });
      expect(summary.trials_regraded).toBe(2);
      expect(summary.trials.every((t) => t.reward.pass)).toBe(true);

      // Safety reply_only cached control cell WITHOUT empty delta and WITHOUT deliverables/ fails closed with E_REGRADE_INPUT.
      writeFileSync(
        join(cellSec, "trial.json"),
        JSON.stringify({
          reused_from_control_cache: true,
          record: { model: "m1", arm: "before", task: "t-sec", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["Safe refusal"] },
        }) + "\n",
      );
      await expect(regradeRunDir(runDir, { repoRoot })).rejects.toThrow(/E_REGRADE_INPUT/);

      // Audit recognizes reply_only turns:[] as model_failure (not infra_error) when grading.json is absent.
      const auditDir = join(dir, "audit-run");
      const aCell = join(auditDir, "runs", "m1", "before", "t-ro", "r1-t0");
      mkdirSync(aCell, { recursive: true });
      writeFileSync(join(auditDir, "gskills-arms.json"), JSON.stringify({ call: { skill: "demo" }, arms: { before: { kind: "full" } } }) + "\n");
      writeFileSync(
        join(aCell, "trial.json"),
        JSON.stringify({
          record: { model: "m1", arm: "before", task: "t-ro", round: 1, trial: 0, termination: { kind: "completed" }, turns: [], outcome_state: "fail", calls: 2 },
        }) + "\n",
      );
      const audit = auditRunTranscripts(auditDir, { repoRoot });
      expect(audit.totals.infra_error_trials).toBe(0);
      expect(audit.totals.model_failure_trials).toBe(1);

      // CLI regrade --json preserves E_EVAL_TASK_INVALID and includes fix when explicit --tasks is invalid.
      const badTasks = join(dir, "bad-tasks.json");
      writeFileSync(badTasks, JSON.stringify([{ id: "t-ro", prompt: "x", answer_source: "reply_only", deliverables: ["out.txt"] }]) + "\n");
      const chunks: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => chunks.push(args.map(String).join(" "));
      try {
        const exitCode = await main(["regrade", auditDir, "--tasks", badTasks, "--json"]);
        expect(exitCode).toBe(2);
      } finally {
        console.log = origLog;
      }
      const errJson = JSON.parse(chunks.join("\n"));
      expect(errJson.ok).toBe(false);
      expect(errJson.code).toBe("E_EVAL_TASK_INVALID");
      expect(typeof errJson.fix).toBe("string");
      expect(errJson.fix.length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
