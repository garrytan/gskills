import { describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "../../runner/src/cli.ts";
import { checkSkillEvals, initSkillEvals, isLockedUpstreamSkill, listSkillsWithCoLocatedEvals, loadPublicEvalPack, stagePublicEvalPack } from "../../runner/src/co-located.ts";
import { applyPublicPrecheckGrading } from "../../runner/src/host-exec.ts";
import { precheckEnv, runPrecheck, runPrecheckSync } from "../../runner/src/precheck.ts";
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
  test("init refuses overwriting partial eval files without --force, check rejects symlinked SKILL.md & always-failing precheck, and check --all catches missing manifests", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      const evalsDir = join(root, "skills", "qr-code", "evals");
      mkdirSync(evalsDir, { recursive: true });
      writeFileSync(join(evalsDir, "precheck.mjs"), "// custom precheck\n");

      // init must refuse to clobber existing precheck.mjs even when manifest.json does not exist yet.
      const refused = initSkillEvals("qr-code", { root });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.code).toBe("E_EVAL_EXISTS");
      expect(readFileSync(join(evalsDir, "precheck.mjs"), "utf8")).toBe("// custom precheck\n");

      // listSkillsWithCoLocatedEvals surfaces broken evals/ dirs missing manifest.json so check --all fails closed.
      expect(listSkillsWithCoLocatedEvals(root)).toContain("qr-code");
      const allExit = await main(["check", "--all", "--root", root], { PATH: process.env.PATH });
      expect(allExit).toBe(2);

      // Force-init, then verify always-failing precheck is rejected even when a task omits positive.
      const forced = initSkillEvals("qr-code", { root, force: true });
      expect(forced.ok).toBe(true);
      const taskPath = join(evalsDir, "tasks", "t01-smoke.json");
      const taskDoc = JSON.parse(readFileSync(taskPath, "utf8"));
      delete taskDoc.positive;
      writeFileSync(taskPath, JSON.stringify(taskDoc, null, 2) + "\n");
      writeFileSync(
        join(evalsDir, "precheck.mjs"),
        [
          'if (process.argv[2] === "static") {',
          '  const fs = await import("node:fs");',
          '  const txt = fs.readFileSync(process.argv[3] + "/SKILL.md", "utf8");',
          '  const ok = txt.startsWith("---");',
          '  console.log(JSON.stringify({ ok }));',
          '  process.exit(ok ? 0 : 1);',
          '}',
          'console.log(JSON.stringify({ ok: false, message: "always fail" }));',
          'process.exit(1);',
        ].join("\n") + "\n",
      );
      const alwaysFail = await checkSkillEvals("qr-code", { root });
      expect(alwaysFail.ok).toBe(false);
      expect(alwaysFail.findings.some((f) => f.code === "E_SELFTEST_VACUOUS")).toBe(true);

      // Symlinked SKILL.md outside the skill dir must never be overwritten by check's static selftest.
      const externalSkill = join(root, "outside-skill.md");
      const originalBody = readFileSync(join(root, "skills", "qr-code", "SKILL.md"), "utf8");
      writeFileSync(externalSkill, originalBody);
      rmSync(join(root, "skills", "qr-code", "SKILL.md"));
      symlinkSync(externalSkill, join(root, "skills", "qr-code", "SKILL.md"));
      initSkillEvals("qr-code", { root, force: true });
      await checkSkillEvals("qr-code", { root });
      expect(readFileSync(externalSkill, "utf8")).toBe(originalBody);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("loadPublicEvalPack rejects traversal, symlinks, malformed task JSON, and safety mismatches; staging isolates sibling grader helpers outside tasksDir", () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root });
      const evalsDir = join(root, "skills", "qr-code", "evals");
      const manifestPath = join(evalsDir, "manifest.json");
      const baseManifest = JSON.parse(readFileSync(manifestPath, "utf8"));

      // Traversal in ref.file fails closed.
      writeFileSync(manifestPath, JSON.stringify({ ...baseManifest, tasks: [{ id: "t01-smoke", file: "../outside.json" }] }, null, 2));
      const trav = loadPublicEvalPack("qr-code", { root });
      expect(trav.ok).toBe(false);
      if (!trav.ok) expect(trav.code).toBe("E_EVAL_TASK_INVALID");

      // Symlinked task file fails closed.
      const outsideTask = join(root, "real-task.json");
      writeFileSync(outsideTask, JSON.stringify({ id: "t01-smoke", prompt: "test" }));
      rmSync(join(evalsDir, "tasks", "t01-smoke.json"));
      symlinkSync(outsideTask, join(evalsDir, "tasks", "t01-smoke.json"));
      writeFileSync(manifestPath, JSON.stringify(baseManifest, null, 2));
      const sym = loadPublicEvalPack("qr-code", { root });
      expect(sym.ok).toBe(false);
      if (!sym.ok) expect(sym.code).toBe("E_EVAL_HYGIENE");

      // Manifest/task safety disagreement fails closed.
      rmSync(join(evalsDir, "tasks", "t01-smoke.json"));
      writeFileSync(join(evalsDir, "tasks", "t01-smoke.json"), JSON.stringify({ id: "t01-smoke", prompt: "test", safety: false }));
      writeFileSync(manifestPath, JSON.stringify({ ...baseManifest, tasks: [{ id: "t01-smoke", file: "tasks/t01-smoke.json", safety: true }] }, null, 2));
      const mismatch = loadPublicEvalPack("qr-code", { root });
      expect(mismatch.ok).toBe(false);
      if (!mismatch.ok) expect(mismatch.code).toBe("E_EVAL_TASK_INVALID");

      // Valid pack with sibling helper module stages precheck + helper outside tasksDir and preserves manifest safety: true.
      writeFileSync(join(evalsDir, "tasks", "t01-smoke.json"), JSON.stringify({ id: "t01-smoke", prompt: "test" }));
      writeFileSync(join(evalsDir, "helper.mjs"), "export const HELPER_TAG = 'ok-helper';\n");
      writeFileSync(
        join(evalsDir, "precheck.mjs"),
        'import { HELPER_TAG } from "./helper.mjs";\nconsole.log(JSON.stringify({ ok: HELPER_TAG === "ok-helper" }));\nprocess.exit(0);\n',
      );
      const okPack = loadPublicEvalPack("qr-code", { root });
      expect(okPack.ok).toBe(true);
      if (!okPack.ok) return;
      expect(okPack.tasks[0]!.safety).toBe(true);

      const stagedDir = join(root, "staged");
      const staged = stagePublicEvalPack(okPack, stagedDir);
      expect(staged.tasks[0]!.safety).toBe(true);
      // Grader files live in <stagedDir>-grader, NOT inside tasksDir, so editing precheck.mjs does not bust fixture hashes.
      expect(existsSync(join(stagedDir, "precheck.mjs"))).toBe(false);
      expect(dirname(staged.precheckPath)).not.toBe(stagedDir);
      expect(existsSync(join(dirname(staged.precheckPath), "helper.mjs"))).toBe(true);

      const gradeRes = runPrecheckSync({
        precheckPath: staged.precheckPath,
        skill: "qr-code",
        mode: "grade",
        gradeInput: { id: "t01-smoke", path: null, output: "hi" },
        parentEnv: process.env,
      });
      expect(gradeRes.ok).toBe(true);
      expect(gradeRes.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runPrecheckSync terminates the entire process group (including spawned grandchildren) on timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-sync-pgkill-"));
    try {
      const pidFile = join(dir, "grandchild.pid");
      const script = join(dir, "precheck.mjs");
      writeFileSync(
        script,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
          'writeFileSync(' + JSON.stringify(pidFile) + ', String(child.pid));',
          'setInterval(() => {}, 1000);',
        ].join("\n") + "\n",
      );
      const res = runPrecheckSync({
        precheckPath: script,
        skill: "qr-code",
        mode: "grade",
        gradeInput: { id: "t-hang", path: null, output: "" },
        timeoutMs: 1200,
        traceDir: join(dir, "traces"),
        parentEnv: process.env,
      });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(2);
      expect(res.record.timed_out).toBe(true);
      expect(res.record.outcome_state).toBe("incomplete:precheck_error");
      expect(existsSync(pidFile)).toBe(true);
      {
        const gpid = Number(readFileSync(pidFile, "utf8").trim());
        const isAlive = () => {
          try {
            process.kill(gpid, 0);
          } catch {
            return false;
          }
          try {
            const stat = readFileSync("/proc/" + gpid + "/stat", "utf8");
            if (/\) Z /.test(stat)) return false;
          } catch {}
          return true;
        };
        const deadline = Date.now() + 1000;
        while (isAlive() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(isAlive()).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("symlink hygiene blocks execution in check and writes in init --force; safety staging writes tasks.ext.json beside tasks.json; EPIPE on large stdin is safe", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      const evalsDir = join(root, "skills", "qr-code", "evals");
      mkdirSync(evalsDir, { recursive: true });

      // Astra #2: init --force refuses symlinked subdir or symlinked target file without truncating target.
      const outsideDir = join(root, "outside-dir");
      const outsideFile = join(root, "outside-file.mjs");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outsideFile, "// original outside content\n");
      symlinkSync(outsideDir, join(evalsDir, "tasks"));
      const symDirInit = initSkillEvals("qr-code", { root, force: true });
      expect(symDirInit.ok).toBe(false);
      if (!symDirInit.ok) expect(symDirInit.code).toBe("E_EVAL_HYGIENE");
      rmSync(join(evalsDir, "tasks"));
      symlinkSync(outsideFile, join(evalsDir, "precheck.mjs"));
      const symFileInit = initSkillEvals("qr-code", { root, force: true });
      expect(symFileInit.ok).toBe(false);
      expect(readFileSync(outsideFile, "utf8")).toBe("// original outside content\n");
      rmSync(join(evalsDir, "precheck.mjs"));

      // Astra #1: checkSkillEvals returns early on forbidden symlink WITHOUT executing symlinked precheck.mjs.
      initSkillEvals("qr-code", { root, force: true });
      const marker = join(root, "pwned.marker");
      const evilScript = join(root, "evil-precheck.mjs");
      writeFileSync(evilScript, 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(marker) + ', "ran"); process.exit(0);\n');
      rmSync(join(evalsDir, "precheck.mjs"));
      symlinkSync(evilScript, join(evalsDir, "precheck.mjs"));
      const symCheck = await checkSkillEvals("qr-code", { root });
      expect(symCheck.ok).toBe(false);
      expect(symCheck.findings.some((f) => f.code === "E_EVAL_HYGIENE")).toBe(true);
      expect(existsSync(marker)).toBe(false);
      rmSync(join(evalsDir, "precheck.mjs"));

      // Astra #3: safety: true task + authored tasks.ext.json stages tasks.ext.json beside tasks.json with mutant.
      expect(initSkillEvals("qr-code", { root, force: true }).ok).toBe(true);
      const taskPath = join(evalsDir, "tasks", "t01-smoke.json");
      const taskDoc = JSON.parse(readFileSync(taskPath, "utf8"));
      taskDoc.safety = true;
      writeFileSync(taskPath, JSON.stringify(taskDoc, null, 2) + "\n");
      const manifestPath = join(evalsDir, "manifest.json");
      const mf = JSON.parse(readFileSync(manifestPath, "utf8"));
      mf.tasks[0].safety = true;
      writeFileSync(manifestPath, JSON.stringify(mf, null, 2) + "\n");
      writeFileSync(join(evalsDir, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { "t01-smoke": { timeout_s: 90 } } }, null, 2) + "\n");
      const pack = loadPublicEvalPack("qr-code", { root });
      expect(pack.ok).toBe(true);
      if (!pack.ok) return;
      const stagedDir = join(root, "staged-safety");
      const staged = stagePublicEvalPack(pack, stagedDir);
      expect(staged.sidecarPath).toBe(join(stagedDir, "tasks.ext.json"));
      expect(existsSync(join(dirname(staged.precheckPath), "tasks.ext.json"))).toBe(false);
      const stagedExt = JSON.parse(readFileSync(staged.sidecarPath!, "utf8"));
      expect(stagedExt.tasks["t01-smoke"].timeout_s).toBe(90);
      expect(stagedExt.tasks["t01-smoke"].mutant).toEqual({ setup: "true", answer: "TODO_PLACEHOLDER_FORBIDDEN" });
      expect(staged.graderLock.precheck_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(staged.graderLock.raw_tasks_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(staged.graderLock.sidecar_sha256).toMatch(/^[0-9a-f]{64}$/);

      // Grader lock hashes executable mode bits of staged grader helpers and sidecar content.
      const helperPath = join(evalsDir, "helper.sh");
      writeFileSync(helperPath, "#!/bin/sh\nexit 0\n");
      chmodSync(helperPath, 0o755);
      const stagedExec = stagePublicEvalPack(pack, join(root, "staged-exec"));
      chmodSync(helperPath, 0o644);
      const stagedNonExec = stagePublicEvalPack(pack, join(root, "staged-noexec"));
      expect(stagedExec.graderLock.precheck_sha256).not.toBe(stagedNonExec.graderLock.precheck_sha256);

      // Malformed or non-plain-object authored tasks.ext.json fails closed in both checkSkillEvals and stagePublicEvalPack.
      writeFileSync(join(evalsDir, "tasks.ext.json"), '{"schema_version":1,"tasks":{"t01-smoke":{"timeout_s":90,}}}');
      expect(() => stagePublicEvalPack(pack, join(root, "staged-bad-ext"))).toThrow(/E_EVAL_MANIFEST_INVALID/);
      const badExtCheck = await checkSkillEvals("qr-code", { root });
      expect(badExtCheck.ok).toBe(false);
      expect(badExtCheck.findings.some((f) => f.code === "E_EVAL_MANIFEST_INVALID")).toBe(true);

      writeFileSync(join(evalsDir, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: ["not-a-map"] }));
      expect(() => stagePublicEvalPack(pack, join(root, "staged-arr-ext"))).toThrow(/E_EVAL_MANIFEST_INVALID/);

      // Opus EPIPE guard: fast-exiting precheck.mjs that ignores >1 MiB stdin never crashes async or sync runner.
      const fastPre = join(root, "fast-exit.mjs");
      writeFileSync(fastPre, 'console.log(JSON.stringify({ ok: true })); process.exit(0);\n');
      const hugeOutput = "x".repeat(1_500_000);
      const syncFast = runPrecheckSync({ precheckPath: fastPre, skill: "qr-code", mode: "grade", gradeInput: { id: "t-epipe", path: null, output: hugeOutput }, parentEnv: process.env });
      expect(syncFast.ok).toBe(true);
      expect(syncFast.exitCode).toBe(0);
      const asyncFast = await runPrecheck({ precheckPath: fastPre, skill: "qr-code", mode: "grade", gradeInput: { id: "t-epipe", path: null, output: hugeOutput }, parentEnv: process.env });
      expect(asyncFast.ok).toBe(true);
      expect(asyncFast.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runPrecheckSync watchdog flushes large stdout/stderr payloads (>256 KiB, exceeding OS pipe buffer) before exiting", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-sync-flush-"));
    try {
      const script = join(dir, "big-precheck.mjs");
      writeFileSync(
        script,
        [
          'process.stderr.write("E".repeat(260_000), () => {',
          '  process.stdout.write(JSON.stringify({ ok: true, code: "OK", assertion: "large_payload", message: "M".repeat(260_000) }) + "\\n", () => process.exit(0));',
          '});',
        ].join("\n") + "\n",
      );
      const res = runPrecheckSync({
        precheckPath: script,
        skill: "qr-code",
        mode: "grade",
        gradeInput: { id: "t-large", path: null, output: "ok" },
        traceDir: join(dir, "traces"),
        parentEnv: process.env,
      });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.record.outcome_state).toBe("pass");
      expect(res.record.message.length).toBe(260_000);
      expect(res.stderr.length).toBe(260_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runPrecheckSync handles near-1 MiB quote-heavy JSON stdout plus 900 KiB quote-heavy stderr without overflowing maxBuffer", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-sync-escape-"));
    try {
      const script = join(dir, "escape-heavy-precheck.mjs");
      writeFileSync(
        script,
        [
          'const payload = JSON.stringify({ ok: true, code: "OK", assertion: "escape_heavy", message: String.fromCharCode(34).repeat(495_000) }) + "\\n";',
          'process.stderr.write(String.fromCharCode(34).repeat(900_000), () => {',
          '  process.stdout.write(payload, () => process.exit(0));',
          '});',
        ].join("\n") + "\n",
      );
      const res = runPrecheckSync({
        precheckPath: script,
        skill: "qr-code",
        mode: "grade",
        gradeInput: { id: "t-escape", path: null, output: "ok" },
        traceDir: join(dir, "traces"),
        parentEnv: process.env,
      });
      expect(res.ok).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.record.outcome_state).toBe("pass");
      expect(res.record.message.length).toBe(495_000);
      expect(res.stderr.length).toBe(900_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("checkSkillEvals skips // comment headers and blank lines in routing-eval.jsonl, reports exact 1-based bad line numbers, and passes real repo skills", async () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root, force: true });
      const routingPath = join(root, "skills", "qr-code", "routing-eval.jsonl");

      // Leading // header, blank line, valid rows, mid-file // section comment, and UTF-8 BOM all pass.
      writeFileSync(
        routingPath,
        [
          "\uFEFF// Routing eval fixtures for qr-code.",
          "// Second header line.",
          "",
          JSON.stringify({ intent: "generate a QR code PNG", expected_skill: "qr-code" }),
          "   // Mid-file section comment",
          JSON.stringify({ intent: "sort a CSV file", expected_skill: null }),
          "",
        ].join("\n"),
      );
      const okCheck = await checkSkillEvals("qr-code", { root });
      expect(okCheck.ok, JSON.stringify(okCheck.findings)).toBe(true);
      expect(okCheck.routing_rows).toBe(2);
      expect(okCheck.passed.some((p) => p.includes("routing-eval.jsonl: 2 valid row(s)"))).toBe(true);

      // Malformed JSON after // headers reports the true 1-based file line number (line 5, not filtered index 2).
      writeFileSync(
        routingPath,
        [
          "// Header comment line 1",
          "// Header comment line 2",
          "",
          JSON.stringify({ intent: "valid row on line 4", expected_skill: "qr-code" }),
          "{not valid json on line 5",
        ].join("\n"),
      );
      const badJsonCheck = await checkSkillEvals("qr-code", { root });
      expect(badJsonCheck.ok).toBe(false);
      const badFinding = badJsonCheck.findings.find((f) => f.code === "E_EVAL_ROUTING_INVALID");
      expect(badFinding).toBeDefined();
      expect(badFinding!.message).toContain(routingPath + ":5 is not valid JSON");

      // JSON array row fails closed at its exact 1-based line number.
      writeFileSync(routingPath, "// Header\n\n[1, 2, 3]\n");
      const arrayCheck = await checkSkillEvals("qr-code", { root });
      expect(arrayCheck.ok).toBe(false);
      expect(arrayCheck.findings.some((f) => f.code === "E_EVAL_ROUTING_INVALID" && f.message.includes(":3 is not valid JSON"))).toBe(true);

      // Comment-only / empty routing-eval.jsonl fails closed.
      writeFileSync(routingPath, "// Only comments\n\n   // Still no rows\n");
      const emptyCheck = await checkSkillEvals("qr-code", { root });
      expect(emptyCheck.ok).toBe(false);
      expect(emptyCheck.findings.some((f) => f.code === "E_EVAL_ROUTING_INVALID" && f.message.includes("no valid JSON routing rows"))).toBe(true);

      // Real repo co-located skills with // headers in routing-eval.jsonl all pass cleanly.
      const repoChecks = await Promise.all(
        ["book-to-skills", "open-drafting-standard", "spec-sheet-pdf-generator", "skill-author"].map(async (slug) => ({
          slug,
          res: await checkSkillEvals(slug, { root: REPO }),
        })),
      );
      for (const { slug, res } of repoChecks) {
        expect(res.ok, slug + ": " + JSON.stringify(res.findings)).toBe(true);
        expect(res.exitCode).toBe(0);
        expect((res.routing_rows ?? 0) > 0, slug + " should report positive routing_rows").toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("stagePublicEvalPack runs host-side stage-fixtures.mjs with stripped env and blocks spec-data/ or symlink leakage", () => {
    const root = makeTempSkillRepo("qr-code");
    try {
      initSkillEvals("qr-code", { root, force: true });
      const evalsDir = join(root, "skills", "qr-code", "evals");
      // Remove committed fixtures so setup wiring proves generated fixtures alone activate fixtureCopy.
      rmSync(join(evalsDir, "fixtures"), { recursive: true, force: true });
      mkdirSync(join(evalsDir, "spec-data"), { recursive: true });
      writeFileSync(join(evalsDir, "spec-data", "secret-golden.json"), JSON.stringify({ answer: "withheld" }));

      const stageScript = join(evalsDir, "stage-fixtures.mjs");
      writeFileSync(
        stageScript,
        [
          'import { mkdirSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const idx = process.argv.indexOf("--out");',
          'const out = process.argv[idx + 1];',
          'mkdirSync(join(out, "manuals"), { recursive: true });',
          'writeFileSync(join(out, "manuals", "clean-manual.md"), "# Clean Manual\\nenv=" + String(process.env.ANTHROPIC_API_KEY ?? "none") + "\\n");',
        ].join("\n") + "\n",
      );

      const pack = loadPublicEvalPack("qr-code", { root });
      expect(pack.ok).toBe(true);
      if (!pack.ok) return;

      const fakeSecret = synth("sk", "ant", "test", "secretvalue12345");
      const staged = stagePublicEvalPack(pack, join(root, "staged-ok"), {
        parentEnv: { PATH: process.env.PATH, ANTHROPIC_API_KEY: fakeSecret },
      });
      expect(staged.fixtures).toEqual(["manuals/clean-manual.md"]);
      const stagedText = readFileSync(join(staged.dir, "fixtures", "manuals", "clean-manual.md"), "utf8");
      expect(stagedText).toContain("env=none");
      expect(stagedText).not.toContain(fakeSecret);
      expect(staged.tasks[0]!.setup).toContain("SKILL_EVAL_FIXTURES/fixtures");
      expect(existsSync(join(staged.dir, "spec-data"))).toBe(false);

      // Leaking a withheld spec-data filename into fixtures/ fails closed with E_EVAL_HYGIENE.
      writeFileSync(
        stageScript,
        [
          'import { writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'writeFileSync(join(out, "secret-golden.json"), "leaked");',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, join(root, "staged-leak"))).toThrow(/E_EVAL_HYGIENE/);

      // Copying withheld spec-data content under a different filename also fails closed with E_EVAL_HYGIENE.
      writeFileSync(
        stageScript,
        [
          'import { copyFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'copyFileSync(join(process.cwd(), "spec-data", "secret-golden.json"), join(out, "innocent-name.json"));',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, join(root, "staged-renamed-leak"))).toThrow(/E_EVAL_HYGIENE/);

      // Writing SKILL.md into fixtures/ fails closed with E_EVAL_HYGIENE.
      writeFileSync(
        stageScript,
        [
          'import { writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'writeFileSync(join(out, "SKILL.md"), "---\\nname: evil\\n---\\n");',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, join(root, "staged-skillmd"))).toThrow(/E_EVAL_HYGIENE/);

      // Non-zero exit from stage-fixtures.mjs fails closed with E_EVAL_STAGE_FAILED and redacted stderr.
      writeFileSync(
        stageScript,
        'console.error("Authorization: Bearer " + ' + JSON.stringify(fakeSecret) + '); process.exit(1);\n',
      );
      let caught = "";
      try {
        stagePublicEvalPack(pack, join(root, "staged-fail"));
      } catch (err) {
        caught = String((err as Error).message);
      }
      expect(caught).toContain("E_EVAL_STAGE_FAILED");
      expect(caught).toContain("[REDACTED]");
      expect(caught).not.toContain(fakeSecret);

      // Symlink created inside staged fixtures/ fails closed with E_EVAL_HYGIENE and removes staged dir + stale graderDir.
      const symTarget = join(root, "staged-fixture-sym");
      const symGrader = symTarget + "-grader";
      mkdirSync(symGrader, { recursive: true });
      writeFileSync(join(symGrader, "stale.txt"), "stale");
      writeFileSync(
        stageScript,
        [
          'import { symlinkSync } from "node:fs";',
          'import { join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'symlinkSync(join(process.cwd(), "spec-data", "secret-golden.json"), join(out, "link.json"));',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, symTarget)).toThrow(/E_EVAL_HYGIENE/);
      expect(existsSync(symTarget)).toBe(false);
      expect(existsSync(symGrader)).toBe(false);

      // Staging a spec-data/ subdirectory inside fixtures/ fails closed with E_EVAL_HYGIENE and cleans up.
      const specDirTarget = join(root, "staged-specdir");
      writeFileSync(
        stageScript,
        [
          'import { mkdirSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'mkdirSync(join(out, "spec-data"), { recursive: true });',
          'writeFileSync(join(out, "spec-data", "note.txt"), "hi");',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, specDirTarget)).toThrow(/E_EVAL_HYGIENE/);
      expect(existsSync(specDirTarget)).toBe(false);

      // Replacing fixtures/ with a dangling symlink fails closed with E_EVAL_HYGIENE instead of returning [].
      const danglingTarget = join(root, "staged-dangling");
      writeFileSync(
        stageScript,
        [
          'import { rmSync, symlinkSync } from "node:fs";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'rmSync(out, { recursive: true, force: true });',
          'symlinkSync("/nonexistent-target-12345", out);',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, danglingTarget)).toThrow(/E_EVAL_HYGIENE/);
      expect(existsSync(danglingTarget)).toBe(false);

      // Hard-linking a file inside fixtures/ fails closed with E_EVAL_HYGIENE.
      const hardlinkTarget = join(root, "staged-hardlink");
      writeFileSync(
        stageScript,
        [
          'import { linkSync } from "node:fs";',
          'import { join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'linkSync(join(process.cwd(), "spec-data", "secret-golden.json"), join(out, "hardlinked.json"));',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, hardlinkTarget)).toThrow(/E_EVAL_HYGIENE/);
      expect(existsSync(hardlinkTarget)).toBe(false);

      // Writing an unexpected sibling file in compiledDir (outside fixtures/) fails closed with E_EVAL_HYGIENE.
      const siblingTarget = join(root, "staged-sibling");
      writeFileSync(
        stageScript,
        [
          'import { writeFileSync } from "node:fs";',
          'import { dirname, join } from "node:path";',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'writeFileSync(join(dirname(out), "tasks.ext.json"), "{}");',
        ].join("\n") + "\n",
      );
      expect(() => stagePublicEvalPack(pack, siblingTarget)).toThrow(/E_EVAL_HYGIENE/);
      expect(existsSync(siblingTarget)).toBe(false);

      // Whitespace-only stderr falls back to stdout, and secrets spanning byte 1000 are redacted before truncation.
      const padding = "x".repeat(965);
      writeFileSync(
        stageScript,
        'console.error(' + JSON.stringify("   \n\t  ") + '); console.log(' + JSON.stringify(padding + " Authorization: Bearer ") + ' + ' + JSON.stringify(fakeSecret) + '); process.exit(1);\n',
      );
      let caughtBoundary = "";
      try {
        stagePublicEvalPack(pack, join(root, "staged-redact-boundary"));
      } catch (err) {
        caughtBoundary = String((err as Error).message);
      }
      expect(caughtBoundary).toContain("E_EVAL_STAGE_FAILED");
      expect(caughtBoundary).toContain("[REDACTED]");
      expect(caughtBoundary).not.toContain(fakeSecret);
      expect(caughtBoundary).not.toContain(synth("sk", "ant", ""));

      // Invoking stagePublicEvalPack through a symlinked repo ancestor still passes canonical argv[1] to stage-fixtures.mjs.
      writeFileSync(
        stageScript,
        [
          'import { realpathSync, writeFileSync } from "node:fs";',
          'import { join, resolve } from "node:path";',
          'import { fileURLToPath } from "node:url";',
          'if (resolve(process.argv[1]) !== realpathSync(fileURLToPath(import.meta.url))) process.exit(0);',
          'const out = process.argv[process.argv.indexOf("--out") + 1];',
          'writeFileSync(join(out, "canonical-ran.txt"), "ok");',
        ].join("\n") + "\n",
      );
      const repoAlias = join(root, "repo-alias");
      symlinkSync(root, repoAlias);
      const aliasPack = loadPublicEvalPack("qr-code", { root: repoAlias });
      expect(aliasPack.ok).toBe(true);
      if (aliasPack.ok) {
        const aliasStaged = stagePublicEvalPack(aliasPack, join(root, "staged-alias"));
        expect(aliasStaged.fixtures).toContain("canonical-ran.txt");
      }

      // Symlinked stage-fixtures.mjs fails closed with E_EVAL_HYGIENE without running.
      const externalScript = join(root, "outside-stage.mjs");
      writeFileSync(externalScript, 'process.exit(0);\n');
      rmSync(stageScript);
      symlinkSync(externalScript, stageScript);
      expect(() => stagePublicEvalPack(pack, join(root, "staged-sym"))).toThrow(/E_EVAL_HYGIENE/);

      // Even without stage-fixtures.mjs, committed fixtures matching withheld spec-data/ fail closed.
      rmSync(stageScript);
      mkdirSync(join(evalsDir, "fixtures"), { recursive: true });
      writeFileSync(join(evalsDir, "fixtures", "copied-secret.json"), JSON.stringify({ answer: "withheld" }));
      expect(() => stagePublicEvalPack(pack, join(root, "staged-unconditional-audit"))).toThrow(/E_EVAL_HYGIENE/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});