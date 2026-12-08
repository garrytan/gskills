import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../runner/src/cli.ts";
import { checkSkillEvals, initSkillEvals, isLockedUpstreamSkill, loadPublicEvalPack, stagePublicEvalPack } from "../../runner/src/co-located.ts";
import { applyPublicPrecheckGrading } from "../../runner/src/host-exec.ts";
import { precheckEnv, runPrecheck } from "../../runner/src/precheck.ts";
import { REPO } from "../../runner/src/runner.ts";
import { run as runHygieneRule } from "../../tools/check/rules/eval-and-research-hygiene.mjs";

const synth = (...parts: string[]) => parts.join("-");

function makeTempSkillRepo(skillSlug = "qr-code"): string {
  const root = mkdtempSync(join(tmpdir(), "gskills-colocated-"));
  mkdirSync(join(root, "skills", skillSlug), { recursive: true });
  cpSync(join(REPO, "skills", skillSlug, "SKILL.md"), join(root, "skills", skillSlug, "SKILL.md"));
  cpSync(join(REPO, "sets.json"), join(root, "sets.json"));
  return root;
}

describe("co-located evals offline init/check and precheck.mjs contract", () => {
  test("gskills-eval init and check work offline before fetch with zero API keys and pass repo hygiene rules", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      const offlineEnv = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        GSKILLS_EVAL_RUNNER: join(root, "no-runner-fetched"),
      };
      const initExit = await main(["init", "--skill", "qr-code", "--root", root], offlineEnv);
      expect(initExit).toBe(0);

      const dup = initSkillEvals("qr-code", { root });
      expect(dup.ok).toBe(false);
      if (!dup.ok) expect(dup.code).toBe("E_EVAL_EXISTS");

      const checkRes = await checkSkillEvals("qr-code", { root, parentEnv: offlineEnv });
      expect(checkRes.ok).toBe(true);
      expect(checkRes.exitCode).toBe(0);
      expect(checkRes.findings).toEqual([]);
      expect(checkRes.selftest.static_mutant_caught).toBe(true);
      expect(checkRes.selftest.grade_mutants_caught).toBeGreaterThanOrEqual(1);
      expect(checkRes.selftest.positive_passed).toBeGreaterThanOrEqual(1);

      const cliCheckExit = await main(["check", "--skill", "qr-code", "--root", root], offlineEnv);
      expect(cliCheckExit).toBe(0);

      const pack = loadPublicEvalPack("qr-code", { root });
      expect(pack.ok).toBe(true);
      if (pack.ok) expect(pack.tasks.length).toBeGreaterThanOrEqual(1);

      const files = [
        "sets.json",
        "skills/qr-code/SKILL.md",
        "skills/qr-code/evals/manifest.json",
        "skills/qr-code/evals/precheck.mjs",
        "skills/qr-code/evals/tasks/t01-smoke.json",
        "skills/qr-code/evals/fixtures/sample.txt",
      ];
      const ctx = {
        root,
        files,
        text: (rel: string) => readFileSync(join(root, rel), "utf8"),
      };
      expect(runHygieneRule(ctx)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("strict allowlist env strips all secrets and parent API keys from precheck.mjs child processes", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root });
      const script = join(root, "skills", "qr-code", "evals", "precheck.mjs");
      writeFileSync(
        script,
        [
          "const seen = {",
          "  anthropic: process.env.ANTHROPIC_API_KEY ?? null,",
          "  openai: process.env.OPENAI_API_KEY ?? null,",
          "  openrouter: process.env.OPENROUTER_API_KEY ?? null,",
          "  custom: process.env.MY_PRIVATE_TOKEN ?? null,",
          "};",
          "const leaked = Object.values(seen).some(Boolean);",
          'process.stdout.write(JSON.stringify({ ok: !leaked, code: leaked ? "LEAK" : "OK", assertion: "env", message: leaked ? "leaked" : "clean" }) + "\\n");',
          "process.exit(leaked ? 1 : 0);",
          "",
        ].join("\n"),
      );

      const parentEnv = {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        ANTHROPIC_API_KEY: synth("sk", "ant", "synthetic", "unit", "value123456"),
        OPENAI_API_KEY: synth("sk", "proj", "synthetic", "unit", "value123456"),
        OPENROUTER_API_KEY: synth("sk", "or", "v1", "synthetic", "value123456"),
        MY_PRIVATE_TOKEN: "synthetic-custom-token",
      };
      const allowlisted = precheckEnv(parentEnv);
      expect(allowlisted.ANTHROPIC_API_KEY).toBeUndefined();
      expect(allowlisted.OPENAI_API_KEY).toBeUndefined();
      expect(allowlisted.OPENROUTER_API_KEY).toBeUndefined();
      expect(allowlisted.MY_PRIVATE_TOKEN).toBeUndefined();

      const res = await runPrecheck({
        precheckPath: script,
        skill: "qr-code",
        mode: "static",
        skillDir: join(root, "skills", "qr-code"),
        traceDir: join(root, "traces"),
        parentEnv,
      });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.outcomeState).toBe("pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parent synthesizes valid exit-2 JSON with redacted trace on crash, SIGKILL, malformed JSON, and timeout", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root });
      const script = join(root, "skills", "qr-code", "evals", "precheck.mjs");
      const skillDir = join(root, "skills", "qr-code");
      const traceDir = join(root, "traces");
      const fakeKey = synth("sk", "ant", "api03", "synthetic000000000000000");

      writeFileSync(
        script,
        "console.error(" + JSON.stringify("fatal boom " + fakeKey) + ");\nprocess.exit(17);\n",
      );
      const crash = await runPrecheck({ precheckPath: script, skill: "qr-code", mode: "static", skillDir, traceDir });
      expect(crash.ok).toBe(false);
      expect(crash.exitCode).toBe(2);
      expect(crash.outcomeState).toBe("incomplete:precheck_error");
      expect(crash.record.code).toBe("E_PRECHECK_ERROR");
      expect(crash.record.observed_exit).toBe(17);
      expect(crash.record.trace_path).toBeTruthy();
      const traceText = readFileSync(crash.record.trace_path!, "utf8");
      expect(traceText).toContain("[REDACTED]");
      expect(traceText).not.toContain(fakeKey);

      writeFileSync(script, 'process.kill(process.pid, "SIGKILL");\n');
      const killed = await runPrecheck({ precheckPath: script, skill: "qr-code", mode: "static", skillDir, traceDir });
      expect(killed.ok).toBe(false);
      expect(killed.exitCode).toBe(2);
      expect(killed.outcomeState).toBe("incomplete:precheck_error");
      expect(killed.record.observed_signal).toBe("SIGKILL");

      writeFileSync(script, 'process.stdout.write("not json at all\n");\n');
      const badJson = await runPrecheck({ precheckPath: script, skill: "qr-code", mode: "static", skillDir, traceDir });
      expect(badJson.ok).toBe(false);
      expect(badJson.exitCode).toBe(2);
      expect(badJson.outcomeState).toBe("incomplete:precheck_error");

      writeFileSync(script, 'setInterval(() => {}, 1000);\n');
      const timedOut = await runPrecheck({ precheckPath: script, skill: "qr-code", mode: "static", skillDir, traceDir, timeoutMs: 250 });
      expect(timedOut.ok).toBe(false);
      expect(timedOut.exitCode).toBe(2);
      expect(timedOut.outcomeState).toBe("incomplete:precheck_error");
      expect(timedOut.record.timed_out).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("planted-bug selftest catches vacuous graders and hygiene catches SKILL.md fixtures & symlinks", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root });
      const evalsDir = join(root, "skills", "qr-code", "evals");

      writeFileSync(
        join(evalsDir, "precheck.mjs"),
        'process.stdout.write(JSON.stringify({ ok: true, code: "OK", assertion: "vacuous", message: "always passes" }) + "\\n");\n',
      );
      const vacuous = await checkSkillEvals("qr-code", { root });
      expect(vacuous.ok).toBe(false);
      expect(vacuous.findings.some((f) => f.code === "E_SELFTEST_VACUOUS")).toBe(true);

      initSkillEvals("qr-code", { root, force: true });
      writeFileSync(join(evalsDir, "fixtures", "SKILL.md"), "# Bad fixture\n");
      symlinkSync(join(evalsDir, "fixtures", "sample.txt"), join(evalsDir, "fixtures", "link.txt"));
      const badHygiene = await checkSkillEvals("qr-code", { root });
      expect(badHygiene.ok).toBe(false);
      expect(badHygiene.findings.filter((f) => f.code === "E_EVAL_HYGIENE").length).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("isLockedUpstreamSkill honors keyed coverage/gbrain-skills.json entries and maintained_in: gskills", () => {
    expect(isLockedUpstreamSkill(REPO, "academic-verify")).toBe(true);
    expect(isLockedUpstreamSkill(REPO, "book-mirror")).toBe(false);
    expect(isLockedUpstreamSkill(REPO, "qr-code")).toBe(false);

    const root = mkdtempSync(join(tmpdir(), "gskills-upstream-lock-"));
    try {
      mkdirSync(join(root, "skills", "academic-verify"), { recursive: true });
      mkdirSync(join(root, "skills", "book-mirror"), { recursive: true });
      mkdirSync(join(root, "coverage"), { recursive: true });
      cpSync(join(REPO, "skills", "academic-verify", "SKILL.md"), join(root, "skills", "academic-verify", "SKILL.md"));
      cpSync(join(REPO, "skills", "book-mirror", "SKILL.md"), join(root, "skills", "book-mirror", "SKILL.md"));
      cpSync(join(REPO, "sets.json"), join(root, "sets.json"));
      cpSync(join(REPO, "coverage", "gbrain-skills.json"), join(root, "coverage", "gbrain-skills.json"));

      const lockedInit = initSkillEvals("academic-verify", { root });
      expect(lockedInit.ok).toBe(true);
      if (lockedInit.ok) expect(lockedInit.manifest.research_eligible).toBe(false);

      const maintainedInit = initSkillEvals("book-mirror", { root });
      expect(maintainedInit.ok).toBe(true);
      if (maintainedInit.ok) expect(maintainedInit.manifest.research_eligible).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stagePublicEvalPack copies fixtures & precheck.mjs, and applyPublicPrecheckGrading enforces pass/fail/exit-2 incomplete", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root });
      const pack = loadPublicEvalPack("qr-code", { root });
      expect(pack.ok).toBe(true);
      if (!pack.ok) return;

      const stagedDir = join(root, "staged");
      const staged = stagePublicEvalPack(pack, stagedDir);
      expect(staged.fixtures).toContain("sample.txt");
      expect(readFileSync(join(stagedDir, "fixtures", "sample.txt"), "utf8")).toContain("qr-code");
      expect(readFileSync(staged.precheckPath, "utf8")).toContain("runGrade");
      expect(staged.tasks[0]!.setup).toContain("SKILL_EVAL_FIXTURES/fixtures");
      expect(staged.tasks[0]!.check).toBeTruthy();

      const outDir = join(root, "out");
      mkdirSync(outDir, { recursive: true });
      const passRec: any = { model: "claude-opus-5-5", arm: "before", task_id: "t01-smoke", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["Valid qr-code response"], check: true };
      const failRec: any = { model: "claude-opus-5-5", arm: "before", task_id: "t01-smoke", round: 1, trial: 1, termination: { kind: "completed" }, turns: [""], check: true };
      const summary = await applyPublicPrecheckGrading({ records: [passRec, failRec], stagedPack: staged, skill: "qr-code", out: outDir, parentEnv: process.env });
      expect(summary).toEqual({ checked: 2, passed: 1, failed: 1, errored: 0 });
      expect(passRec.check).toBe(true);
      expect(failRec.check).toBe(false);
      expect(failRec.outcome_state).toBe("fail");

      // Exit-2 crash in precheck.mjs grade preserves incomplete:precheck_error (E_VERIFIER), never scored fail.
      writeFileSync(staged.precheckPath, "process.exit(17);\n");
      const errRec: any = { model: "claude-opus-5-5", arm: "before", task_id: "t01-smoke", round: 1, trial: 2, termination: { kind: "completed" }, turns: ["Some output"], check: true };
      const errSummary = await applyPublicPrecheckGrading({ records: [errRec], stagedPack: staged, skill: "qr-code", out: outDir, parentEnv: process.env });
      expect(errSummary).toEqual({ checked: 1, passed: 0, failed: 0, errored: 1 });
      expect(errRec.check).toBeNull();
      expect(errRec.termination).toEqual({ kind: "missing", code: "E_VERIFIER" });
      expect(errRec.outcome_state).toBe("incomplete:precheck_error");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
