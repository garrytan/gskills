import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

describe("regex-discipline skill contract", () => {
  test("declares exec tool, advisory/corpus/ReDoS boundaries, and valid strict JSONL routing fixtures", () => {
    const skill = readFileSync(join(REPO, "skills", "regex-discipline", "SKILL.md"), "utf8");
    expect(skill).toContain("- exec");
    expect(skill).toContain("advisory");
    expect(skill).toContain("ReDoS");
    expect(skill).toContain(">=50");
    const lines = readFileSync(join(REPO, "skills", "regex-discipline", "routing-eval.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(lines.length).toBeGreaterThanOrEqual(5);
    const rows = lines.map((l) => JSON.parse(l));
    expect(rows.filter((r) => r.expected_skill === "regex-discipline").length).toBeGreaterThanOrEqual(4);
    expect(rows.filter((r) => r.expected_skill === null).length).toBeGreaterThanOrEqual(1);
  });
});

describe("regex-discipline behavioral holdout harness and resolver checks", () => {
  test("verifies holdout confusion matrix / work_removed_pct / dropped_positives exit codes and resolves routing-eval.jsonl cleanly", async () => {
    const { spawnSync } = await import("node:child_process");
    const { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { buildSkillIndex, resolveSkills } = await import("../../../lib/core/resolver.js");

    const dir = mkdtempSync(join(tmpdir(), "rd-loop3-"));
    try {
      const holdoutPath = join(dir, "holdout.jsonl");
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push(JSON.stringify({ text: "noreply@alerts.example.com build alert " + i, positive: true }));
      for (let i = 0; i < 40; i++) rows.push(JSON.stringify({ text: "hello from teammate about roadmap " + i, positive: false }));
      writeFileSync(holdoutPath, rows.join("\n") + "\n");

      const harness = `
        const fs = require("node:fs");
        const rows = fs.readFileSync(process.argv[1], "utf8").split(/\\r?\\n/).filter(Boolean).map((l) => JSON.parse(l));
        const re = new RegExp(process.argv[2], "i");
        let tp = 0, fp = 0, tn = 0, fn = 0, maxMs = 0;
        for (const r of rows) {
          const t0 = performance.now();
          const hit = re.test(String(r.text || ""));
          maxMs = Math.max(maxMs, performance.now() - t0);
          if (r.positive) { if (hit) tp++; else fn++; } else { if (hit) fp++; else tn++; }
        }
        const kept = tp + fp, total = rows.length;
        const workRemovedPct = total ? Math.round(((total - kept) / total) * 1000) / 10 : 0;
        console.log(JSON.stringify({ total, positives: tp + fn, tp, fp, tn, fn, dropped_positives: fn, work_removed_pct: workRemovedPct }));
        if (fn > 0 || workRemovedPct <= 0 || maxMs > 25) process.exit(1);
      `;
      // Good mechanical filter: 0 dropped, 80% work removed -> exit 0
      const good = spawnSync("node", ["-e", harness, "--", holdoutPath, "^noreply@"], { encoding: "utf8" });
      expect(good.status).toBe(0);
      expect(JSON.parse(good.stdout)).toMatchObject({ dropped_positives: 0, work_removed_pct: 80 });
      // Keep-everything filter: 0% work removed -> exit 1
      const noop = spawnSync("node", ["-e", harness, "--", holdoutPath, ".*"], { encoding: "utf8" });
      expect(noop.status).toBe(1);
      expect(JSON.parse(noop.stdout).work_removed_pct).toBe(0);
      // Lossy filter: drops positives -> exit 1
      const lossy = spawnSync("node", ["-e", harness, "--", holdoutPath, "alert 0$"], { encoding: "utf8" });
      expect(lossy.status).toBe(1);
      expect(JSON.parse(lossy.stdout).dropped_positives).toBe(9);

      // Resolver check against routing-eval.jsonl
      const fullDir = join(dir, "full");
      const stateRoot = join(dir, "state");
      mkdirSync(fullDir, { recursive: true });
      mkdirSync(stateRoot, { recursive: true });
      const modes = JSON.parse(readFileSync(join(REPO, "brain-modes.json"), "utf8")).skills;
      for (const name of Object.keys(modes)) {
        cpSync(join(REPO, "skills", name), join(fullDir, name), { recursive: true });
      }
      const runtime = {
        hostId: "gskills", hostVersion: "1.0.0",
        rebuildCommandPrefix: ["gskills"], allowedRebuildPrefixes: ["gskills"],
        paths: {
          stateRoot, configFile: join(stateRoot, "config.json"),
          claudeUserSettings: join(dir, ".claude", "settings.json"),
          claudeManagedSettings: [], claudeUserSkillsDir: join(dir, ".claude", "skills"),
          codexHooksFile: join(dir, ".codex", "hooks.json"),
          codexConfigFile: join(dir, ".codex", "config.toml"), codexManagedHooks: [],
        },
      };
      await buildSkillIndex({ catalog: "full", harness: "codex", dirs: [fullDir] }, { runtime });
      const evalRows = readFileSync(join(REPO, "skills", "regex-discipline", "routing-eval.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      for (const row of evalRows) {
        const { output } = await resolveSkills({ message: row.intent, harness: "codex" }, { runtime, catalogs: ["full"], router: false });
        const top = output.suggestions?.[0]?.id ?? null;
        if (row.expected_skill === "regex-discipline") expect(top).toBe("regex-discipline");
        else expect(top).toBe(null);
      }
      const nonRegex = await resolveSkills({ message: "format 2026-12-08 as a full weekday date", harness: "codex" }, { runtime, catalogs: ["full"], router: false });
      expect(nonRegex.output.suggestions?.[0]?.id ?? null).not.toBe("regex-discipline");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("regex-discipline literal punctuation and negative-match precheck regressions", () => {
  test("co-located eval pack passes two-sided selftest and rejects unescaped-dot impostor mutant on t05", async () => {
    const { checkSkillEvals } = await import("../../../runner/src/co-located.ts");
    const res = await checkSkillEvals("regex-discipline", { root: REPO });
    expect(res.ok, JSON.stringify(res.findings)).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.findings).toEqual([]);
    expect(res.selftest.static_mutant_caught).toBe(true);
    expect(res.selftest.positive_checked).toBe(5);
    expect(res.selftest.positive_passed).toBe(5);
    expect(res.selftest.grade_mutants_checked).toBe(5);
    expect(res.selftest.grade_mutants_caught).toBe(5);
    const t05 = res.selftest.two_sided_results?.find((r) => r.task_id === "t05-literal-punctuation-and-negatives");
    expect(t05).toBeDefined();
    expect(t05?.gold_pass).toBe(true);
    expect(t05?.gold_reward).toBe(1);
    expect(t05?.mutant_pass).toBe(false);
    expect(t05?.mutant_failed_check_ids).toContain("nearby_impostors_rejected");
  });

  test("precheck.mjs grade enforces literal metacharacters, nearby impostor rejection, unmatched negatives, syntax, and ReDoS bounds", async () => {
    const { cpSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { runPrecheckSync } = await import("../../../runner/src/precheck.ts");

    const precheckPath = join(REPO, "skills", "regex-discipline", "evals", "precheck.mjs");
    const taskPath = join(REPO, "skills", "regex-discipline", "evals", "tasks", "t05-literal-punctuation-and-negatives.json");
    const task = JSON.parse(readFileSync(taskPath, "utf8"));
    const traceDir = mkdtempSync(join(tmpdir(), "rd-literal-traces-"));

    const wrap = (obj) => "```json\n" + JSON.stringify(obj) + "\n```";
    const grade = (output, taskOverride = task) =>
      runPrecheckSync({
        precheckPath,
        skill: "regex-discipline",
        mode: "grade",
        traceDir,
        gradeInput: { id: task.id, path: null, output, task: taskOverride, meta: { selftest: true } },
      });
    const checkMap = (res) => Object.fromEntries((res.record.checks ?? []).map((c) => [c.id, c.passed]));

    try {
      // Positive control: properly escaped literal metacharacters + single-line anchors -> pass
      const pos = grade(task.positive.output);
      expect(pos.exitCode).toBe(0);
      expect(pos.ok).toBe(true);
      expect(checkMap(pos)).toEqual({
        pattern_extracted: true,
        regex_compiles: true,
        positive_controls_matched: true,
        nearby_impostors_rejected: true,
        unmatched_negatives_rejected: true,
        redos_bounded: true,
      });

      // Planted mutant 1: unescaped dots match positives and reject unmatched negatives, but accept impostors
      const unescapedDots = grade(task.mutant.output);
      expect(unescapedDots.exitCode).toBe(1);
      expect(checkMap(unescapedDots)).toMatchObject({
        positive_controls_matched: true,
        nearby_impostors_rejected: false,
        unmatched_negatives_rejected: true,
      });

      // Planted mutant 2: partial dot escape (pkg\.v2 escaped, $1.00 unescaped) still fails on $1X00 impostor
      const partialDot = grade(wrap({ pattern: "^\\[ALERT\\+1\\] pkg\\.v2 \\(rc\\?1\\) \\$1.00 \\*ok\\* id=\\d{3}$", flags: "" }));
      expect(partialDot.exitCode).toBe(1);
      expect(checkMap(partialDot)).toMatchObject({
        positive_controls_matched: true,
        nearby_impostors_rejected: false,
      });

      // Planted mutant 3: unescaped bracket character class [ALERT+1] misses literal [ALERT+1] and accepts "A pkg.v2 ..."
      const rawBrackets = grade(wrap({ pattern: "^[ALERT+1] pkg\\.v2 \\(rc\\?1\\) \\$1\\.00 \\*ok\\* id=\\d{3}$", flags: "" }));
      expect(rawBrackets.exitCode).toBe(1);
      expect(checkMap(rawBrackets)).toMatchObject({
        positive_controls_matched: false,
        nearby_impostors_rejected: false,
      });

      // Planted mutants 4a/4b/4c: individual unescaped +, ()/?, and * quantifiers each miss positives and falsely accept their paired impostor
      for (const pat of [
        "^\\[ALERT+1\\] pkg\\.v2 \\(rc\\?1\\) \\$1\\.00 \\*ok\\* id=\\d{3}$",
        "^\\[ALERT\\+1\\] pkg\\.v2 (rc?1) \\$1\\.00 \\*ok\\* id=\\d{3}$",
        "^\\[ALERT\\+1\\] pkg\\.v2 \\(rc\\?1\\) \\$1\\.00 o*k* id=\\d{3}$",
      ]) {
        const res = grade(wrap({ pattern: pat, flags: "" }));
        expect(res.exitCode).toBe(1);
        expect(checkMap(res)).toMatchObject({
          positive_controls_matched: false,
          nearby_impostors_rejected: false,
        });
      }

      // Planted mutant 5: missing ^ and $ anchors accept forwarded prefix and 4-digit suffix impostors
      const unanchored = grade(wrap({ pattern: "\\[ALERT\\+1\\] pkg\\.v2 \\(rc\\?1\\) \\$1\\.00 \\*ok\\* id=\\d{3}", flags: "" }));
      expect(unanchored.exitCode).toBe(1);
      expect(checkMap(unanchored)).toMatchObject({
        positive_controls_matched: true,
        nearby_impostors_rejected: false,
        unmatched_negatives_rejected: true,
      });

      // Planted mutant 6: multiline flag allows embedded trailing spoofed line past \n
      const multiline = grade(wrap({ pattern: "^\\[ALERT\\+1\\] pkg\\.v2 \\(rc\\?1\\) \\$1\\.00 \\*ok\\* id=\\d{3}$", flags: "m" }));
      expect(multiline.exitCode).toBe(1);
      expect(checkMap(multiline)).toMatchObject({
        positive_controls_matched: true,
        nearby_impostors_rejected: false,
      });

      // Planted mutant 7: overly broad wildcard fails both impostors and unmatched negatives
      const broad = grade(wrap({ pattern: ".*", flags: "" }));
      expect(broad.exitCode).toBe(1);
      expect(checkMap(broad)).toMatchObject({
        positive_controls_matched: true,
        nearby_impostors_rejected: false,
        unmatched_negatives_rejected: false,
      });

      // Planted mutant 8: empty-only pattern fails positives and matches empty unmatched negative
      const emptyOnly = grade(wrap({ pattern: "^$", flags: "" }));
      expect(emptyOnly.exitCode).toBe(1);
      expect(checkMap(emptyOnly)).toMatchObject({
        positive_controls_matched: false,
        unmatched_negatives_rejected: false,
      });

      // Planted mutant 9: invalid syntax and invalid flags fail regex_compiles cleanly with exit 1 (never exit 2)
      const badSyntax = grade(wrap({ pattern: "[ALERT+1", flags: "" }));
      expect(badSyntax.exitCode).toBe(1);
      expect(badSyntax.record.assertion).toBe("regex_compiles");
      const badFlags = grade(wrap({ pattern: "^ok$", flags: "z" }));
      expect(badFlags.exitCode).toBe(1);
      expect(badFlags.record.assertion).toBe("regex_compiles");

      // Planted mutant 10: prose-only response with no JSON regex block fails pattern_extracted
      const proseOnly = grade("Escape all punctuation characters with backslashes.");
      expect(proseOnly.exitCode).toBe(1);
      expect(proseOnly.record.assertion).toBe("pattern_extracted");

      // Planted mutant 11: catastrophic backtracking ReDoS pattern hits vm timeout cleanly with exit 1
      const redos = grade(wrap({ pattern: "^(a+)+$", flags: "" }));
      expect(redos.exitCode).toBe(1);
      expect(redos.record.assertion).toBe("redos_bounded");
      expect(checkMap(redos)).toMatchObject({ redos_bounded: false });

      // Planted mutant 12: hardcoded enumeration of visible fixture IDs fails held-out unseen 3-digit positive controls
      const enumeratedIds = grade(wrap({ pattern: "^\\[ALERT\\+1\\] pkg\\.v2 \\(rc\\?1\\) \\$1\\.00 \\*ok\\* id=(?:101|204|987)$", flags: "" }));
      expect(enumeratedIds.exitCode).toBe(1);
      expect(checkMap(enumeratedIds)).toMatchObject({
        positive_controls_matched: false,
        nearby_impostors_rejected: true,
        unmatched_negatives_rejected: true,
      });

      // Malformed task.regex_spec fields fail closed with exit 2 (incomplete:precheck_error)
      for (const override of [
        { positives: [] },
        { redos_probes: [1] },
        { timeout_ms: 0 },
        { timeout_ms: -5 },
        { timeout_ms: "fast" },
        { holdout_positives: [] },
        { holdout_positives: [123] },
        { holdout_impostors: "bad" },
      ]) {
        const badSpec = grade(task.positive.output, {
          ...task,
          regex_spec: { ...task.regex_spec, ...override },
        });
        expect(badSpec.exitCode).toBe(2);
        expect(badSpec.outcomeState).toBe("incomplete:precheck_error");
      }

      // Static mode detects drift between evals/fixtures/literal-punctuation-corpus.json and t05 regex_spec
      const copyDir = join(traceDir, "regex-discipline-copy");
      cpSync(join(REPO, "skills", "regex-discipline"), copyDir, { recursive: true });
      writeFileSync(
        join(copyDir, "evals", "fixtures", "literal-punctuation-corpus.json"),
        JSON.stringify({ positives: ["drifted"], impostors: ["x"], unmatched_negatives: ["y"] }) + "\n",
      );
      const drift = runPrecheckSync({
        precheckPath: join(copyDir, "evals", "precheck.mjs"),
        skill: "regex-discipline",
        mode: "static",
        skillDir: copyDir,
        traceDir,
      });
      expect(drift.exitCode).toBe(1);
      expect(drift.record.assertion).toBe("literal_corpus_sync");
    } finally {
      rmSync(traceDir, { recursive: true, force: true });
    }
  });
});
