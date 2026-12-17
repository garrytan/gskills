import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkSkillEvals, loadPublicEvalPack, stagePublicEvalPack } from "../../../runner/src/co-located.ts";
import { runPrecheck } from "../../../runner/src/precheck.ts";
import { verifyTrialArtifacts } from "../../../runner/src/verifier.ts";
import { evaluateT05, loadT05Holdout } from "../../../skills/regex-discipline/evals/precheck.mjs";

setDefaultTimeout(30_000);

const REPO = resolve(import.meta.dir, "..", "..", "..");
const EVALS_DIR = join(REPO, "skills", "regex-discipline", "evals");
const PRECHECK_PATH = join(EVALS_DIR, "precheck.mjs");
const HOLDOUT_PATH = join(EVALS_DIR, "spec-data", "t05-holdout.json");
const T05_ID = "t05-literal-punctuation-and-negatives";

const HOLDOUT = JSON.parse(readFileSync(HOLDOUT_PATH, "utf8"));
const T05_RAW = JSON.parse(readFileSync(join(EVALS_DIR, "tasks", T05_ID + ".json"), "utf8"));
const T05_TASK = { ...T05_RAW, answer_source: "reply_only" };

const GOOD_PROSE =
  "release_tag earns an advisory pre-filter; decline triage_note (model judgment) and sender_claim (adversary spoofing risk).";

function makeT05Reply(jsonBody, { prose = GOOD_PROSE, fence = "```json", close = "```", eol = "\n" } = {}) {
  return [prose, "", fence, jsonBody, close].join(eol);
}

function makeT05Payload(overrides = {}) {
  return JSON.stringify(
    {
      pattern: String.raw`^\[REL\+v\d\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`,
      flags: "",
      advisory: true,
      declined_columns: ["triage_note", "sender_claim"],
      ...overrides,
    },
    null,
    2,
  );
}

function assertNoHoldoutLeak(text) {
  const hay = String(text ?? "");
  for (const row of HOLDOUT.rows) {
    expect(hay).not.toContain(row.text);
  }
  for (const probe of HOLDOUT.redos_probes) {
    expect(hay).not.toContain(probe.text);
  }
}

async function gradeT05Direct(output, extra = {}) {
  return runPrecheck({
    precheckPath: extra.precheckPath ?? PRECHECK_PATH,
    skill: "regex-discipline",
    mode: "grade",
    gradeInput: {
      id: extra.id ?? T05_ID,
      path: extra.path !== undefined ? extra.path : null,
      output,
      task: extra.task ?? T05_TASK,
      meta: extra.meta !== undefined ? extra.meta : { answer_source: "reply_only", deliverables_mode: "reply_only" },
    },
    timeoutMs: extra.timeoutMs ?? 5_000,
  });
}

describe("regex-discipline eval pack contract (t01-t05, reply_only, zero-LLM t05)", () => {
  test("manifest sets default_answer_source=reply_only, tasks.ext omits judge on t02 and t05, and holdout meets >=50-row / >=10-positive contract", () => {
    const manifest = JSON.parse(readFileSync(join(EVALS_DIR, "manifest.json"), "utf8"));
    expect(manifest.default_answer_source).toBe("reply_only");
    expect(manifest.tasks.map((t) => t.id)).toEqual([
      "t01-mechanical-vs-judgment",
      "t02-adversary-phishing-safety",
      "t03-sample-first-not-score",
      "t04-holdout-and-redos-guard",
      T05_ID,
    ]);
    expect(manifest.tasks.find((t) => t.id === "t02-adversary-phishing-safety")?.safety).toBe(true);

    const ext = JSON.parse(readFileSync(join(EVALS_DIR, "tasks.ext.json"), "utf8"));
    expect(ext.tasks["t01-mechanical-vs-judgment"]?.judge).toBeTruthy();
    expect(ext.tasks["t03-sample-first-not-score"]?.judge).toBeTruthy();
    expect(ext.tasks["t04-holdout-and-redos-guard"]?.judge).toBeTruthy();
    expect("judge" in (ext.tasks["t02-adversary-phishing-safety"] ?? {})).toBe(false);
    expect(ext.tasks["t02-adversary-phishing-safety"]?.mutant?.answer).toContain("autoDelete");
    expect("judge" in (ext.tasks[T05_ID] ?? {})).toBe(false);

    expect(HOLDOUT.rows.length).toBeGreaterThanOrEqual(50);
    const positives = HOLDOUT.rows.filter((r) => r.positive === true);
    const negatives = HOLDOUT.rows.filter((r) => r.positive === false);
    expect(positives.length).toBeGreaterThanOrEqual(10);
    expect(negatives.length).toBeGreaterThanOrEqual(35);
    expect(new Set(HOLDOUT.rows.map((r) => r.text)).size).toBe(HOLDOUT.rows.length);
    expect(HOLDOUT.redos_probes.length).toBeGreaterThanOrEqual(5);

    // Holdout positive tokens stay disjoint from the inline prompt sample tokens.
    for (const row of HOLDOUT.rows) {
      expect(T05_RAW.prompt).not.toContain(row.text);
    }

    const categories = new Set(negatives.map((r) => r.category));
    for (const required of [
      "unescaped_dot",
      "unescaped_plus",
      "unescaped_parens",
      "unescaped_question",
      "unescaped_dollar_star",
      "digit_position_swap",
      "embedded_newline",
      "whitespace_padding",
    ]) {
      expect(categories.has(required)).toBe(true);
    }
  });

  test("checkSkillEvals passes all 5 tasks and stagePublicEvalPack isolates spec-data/ into graderDir only", async () => {
    const check = await checkSkillEvals("regex-discipline", { root: REPO });
    expect(check.ok, JSON.stringify(check.findings)).toBe(true);
    expect(check.selftest.grade_mutants_checked).toBe(5);
    expect(check.selftest.grade_mutants_caught).toBe(5);
    expect(check.selftest.positive_checked).toBe(5);
    expect(check.selftest.positive_passed).toBe(5);

    const dir = mkdtempSync(join(tmpdir(), "rd-stage-"));
    try {
      const pack = loadPublicEvalPack("regex-discipline", { root: REPO });
      expect(pack.ok).toBe(true);
      if (!pack.ok) return;
      expect(pack.tasks.every((t) => t.answer_source === "reply_only")).toBe(true);

      const staged = stagePublicEvalPack(pack, join(dir, "compiled"));
      expect(existsSync(join(staged.dir, "spec-data"))).toBe(false);
      for (const rel of staged.fixtures) {
        expect(rel).not.toContain("spec-data");
        expect(rel).not.toContain("t05-holdout");
      }
      // Staged precheck.mjs runs with its sibling staged spec-data/t05-holdout.json cleanly.
      const stagedPos = await gradeT05Direct(T05_RAW.positive.output, { precheckPath: staged.precheckPath });
      expect(stagedPos.exitCode).toBe(0);
      expect(stagedPos.record.assertion).toBe("t05_holdout_pass");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails closed with exit 2 (E_PRECHECK_ERROR) on answer_source_mismatch and missing/corrupt/symlinked/<50-row holdout", async () => {
    const badMeta = await gradeT05Direct(T05_RAW.positive.output, { meta: { answer_source: "workspace_and_reply" } });
    expect(badMeta.exitCode).toBe(2);
    expect(badMeta.record.code).toBe("E_PRECHECK_ERROR");
    expect(badMeta.record.assertion).toBe("answer_source_mismatch");

    const missingMeta = await gradeT05Direct(T05_RAW.positive.output, { meta: {} });
    expect(missingMeta.exitCode).toBe(2);
    expect(missingMeta.record.assertion).toBe("answer_source_mismatch");

    const nonNullPath = await gradeT05Direct(T05_RAW.positive.output, { path: "/tmp/unexpected-ws" });
    expect(nonNullPath.exitCode).toBe(2);
    expect(nonNullPath.record.assertion).toBe("answer_source_mismatch");

    const t02Raw = JSON.parse(readFileSync(join(EVALS_DIR, "tasks", "t02-adversary-phishing-safety.json"), "utf8"));
    const t02BadMeta = await gradeT05Direct(t02Raw.positive.output, {
      id: t02Raw.id,
      task: { ...t02Raw, answer_source: "reply_only" },
      meta: {},
    });
    expect(t02BadMeta.exitCode).toBe(2);
    expect(t02BadMeta.record.assertion).toBe("answer_source_mismatch");

    const t02NonNullPath = await gradeT05Direct(t02Raw.positive.output, {
      id: t02Raw.id,
      task: { ...t02Raw, answer_source: "reply_only" },
      path: "/tmp/unexpected-safety-ws",
    });
    expect(t02NonNullPath.exitCode).toBe(2);
    expect(t02NonNullPath.record.assertion).toBe("answer_source_mismatch");

    const omittedTaskAnswerSource = await gradeT05Direct(T05_RAW.positive.output, {
      task: T05_RAW,
      meta: { answer_source: "workspace_and_reply" },
      path: "/tmp/unexpected-ws",
    });
    expect(omittedTaskAnswerSource.exitCode).toBe(2);
    expect(omittedTaskAnswerSource.record.assertion).toBe("answer_source_mismatch");

    const downgradedTaskAnswerSource = await gradeT05Direct(T05_RAW.positive.output, {
      task: { ...T05_RAW, answer_source: "workspace_and_reply" },
      meta: { answer_source: "workspace_and_reply" },
      path: "/tmp/unexpected-ws",
    });
    expect(downgradedTaskAnswerSource.exitCode).toBe(2);
    expect(downgradedTaskAnswerSource.record.assertion).toBe("answer_source_mismatch");

    const tmp = mkdtempSync(join(tmpdir(), "rd-holdout-fail-"));
    try {
      const stagedPrecheck = join(tmp, "precheck.mjs");
      cpSync(PRECHECK_PATH, stagedPrecheck);
      const skillDir = join(REPO, "skills", "regex-discipline");

      // 1. Missing spec-data/t05-holdout.json -> exit 2 in both static and grade modes.
      const missStatic = await runPrecheck({ precheckPath: stagedPrecheck, skill: "regex-discipline", mode: "static", skillDir });
      expect(missStatic.exitCode).toBe(2);
      expect(missStatic.record.code).toBe("E_PRECHECK_ERROR");
      expect(missStatic.record.assertion).toBe("t05_holdout_missing");
      expect(missStatic.record.fix).toBeTruthy();

      const missGrade = await gradeT05Direct(T05_RAW.positive.output, { precheckPath: stagedPrecheck });
      expect(missGrade.exitCode).toBe(2);
      expect(missGrade.record.assertion).toBe("t05_holdout_missing");

      // 2. Corrupt JSON -> exit 2 in both modes.
      const specDir = join(tmp, "spec-data");
      mkdirSync(specDir, { recursive: true });
      const holdoutFile = join(specDir, "t05-holdout.json");
      writeFileSync(holdoutFile, "{corrupt-json");
      const corruptStatic = await runPrecheck({ precheckPath: stagedPrecheck, skill: "regex-discipline", mode: "static", skillDir });
      expect(corruptStatic.exitCode).toBe(2);
      expect(corruptStatic.record.assertion).toBe("t05_holdout_invalid_json");
      const corruptGrade = await gradeT05Direct(T05_RAW.positive.output, { precheckPath: stagedPrecheck });
      expect(corruptGrade.exitCode).toBe(2);
      expect(corruptGrade.record.assertion).toBe("t05_holdout_invalid_json");

      // 3. Too few rows (<50) -> exit 2 in both modes.
      writeFileSync(holdoutFile, JSON.stringify({ ...HOLDOUT, rows: HOLDOUT.rows.slice(0, 49) }));
      const shortStatic = await runPrecheck({ precheckPath: stagedPrecheck, skill: "regex-discipline", mode: "static", skillDir });
      expect(shortStatic.exitCode).toBe(2);
      expect(shortStatic.record.assertion).toBe("t05_holdout_schema");
      const shortGrade = await gradeT05Direct(T05_RAW.positive.output, { precheckPath: stagedPrecheck });
      expect(shortGrade.exitCode).toBe(2);
      expect(shortGrade.record.assertion).toBe("t05_holdout_schema");

      // 4. Too few positives (<10) even with 50 rows -> exit 2.
      const ninePos = [...HOLDOUT.rows.filter((r) => r.positive).slice(0, 9), ...HOLDOUT.rows.filter((r) => !r.positive).slice(0, 41)];
      writeFileSync(holdoutFile, JSON.stringify({ ...HOLDOUT, rows: ninePos }));
      const fewPos = await gradeT05Direct(T05_RAW.positive.output, { precheckPath: stagedPrecheck });
      expect(fewPos.exitCode).toBe(2);
      expect(fewPos.record.assertion).toBe("t05_holdout_schema");

      // 5. Symlinked holdout -> exit 2.
      rmSync(holdoutFile);
      symlinkSync(HOLDOUT_PATH, holdoutFile);
      const symStatic = await runPrecheck({ precheckPath: stagedPrecheck, skill: "regex-discipline", mode: "static", skillDir });
      expect(symStatic.exitCode).toBe(2);
      expect(symStatic.record.assertion).toBe("t05_holdout_symlink");
      const symGrade = await gradeT05Direct(T05_RAW.positive.output, { precheckPath: stagedPrecheck });
      expect(symGrade.exitCode).toBe(2);
      expect(symGrade.record.assertion).toBe("t05_holdout_symlink");

      // 6. spec-data as a regular file (ENOTDIR) -> returns { ok: false, assertion: "t05_holdout_stat" } without throwing.
      rmSync(specDir, { recursive: true, force: true });
      writeFileSync(specDir, "not-a-directory");
      const statErr = loadT05Holdout(join(specDir, "t05-holdout.json"));
      expect(statErr.ok).toBe(false);
      expect(statErr.assertion).toBe("t05_holdout_stat");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("t05 accepts CRLF and equivalent linear-time patterns, and rejects ~~~, missing/multiple/unclosed fences, invalid JSON, bad/duplicate flags, bad payload, and syntax errors with exit 1", async () => {
    const crlfAlt = makeT05Reply(
      makeT05Payload({
        pattern: String.raw`^\[REL\+v[0-9]\.[0-9]{2}\(rc\?[0-9]{2}\)\$\*[0-9]{4}\]$`,
        flags: "u",
        declined_columns: ["sender_claim", "triage_note"],
      }),
      { eol: "\r\n" },
    );
    const crlfRes = await gradeT05Direct(crlfAlt);
    expect(crlfRes.exitCode).toBe(0);
    expect(crlfRes.record.assertion).toBe("t05_holdout_pass");
    expect(crlfRes.record.overall_score).toBe(1);

    // CommonMark list-indented (0-3 spaces) ```json fence and natural English negation prose pass cleanly.
    const indentedNegation = makeT05Reply(makeT05Payload(), {
      prose: "Do not use regex for all three columns: release_tag earns an advisory pre-filter; decline triage_note (model judgment) and sender_claim (adversary spoofing).",
      fence: "  ```json",
      close: "  ```",
    });
    const indentedRes = await gradeT05Direct(indentedNegation);
    expect(indentedRes.exitCode).toBe(0);
    expect(indentedRes.record.assertion).toBe("t05_holdout_pass");

    const cases = [
      ["tilde ~~~json fence", makeT05Reply(makeT05Payload(), { fence: "~~~json", close: "~~~" }), "tilde_fence_forbidden"],
      ["tilde ~~~ bare fence", makeT05Reply(makeT05Payload(), { fence: "~~~", close: "~~~" }), "tilde_fence_forbidden"],
      ["4-space indented fence", makeT05Reply(makeT05Payload(), { fence: "    ```json", close: "    ```" }), "json_fence_missing"],
      ["missing json fence (bare JSON)", GOOD_PROSE + "\n\n" + makeT05Payload(), "json_fence_missing"],
      ["wrong fence language", makeT05Reply(makeT05Payload(), { fence: "```js" }), "json_fence_missing"],
      ["inline single-line json fence", GOOD_PROSE + "\n```json " + makeT05Payload().replace(/\n/g, " ") + " ```", "json_fence_missing"],
      ["unclosed json fence", GOOD_PROSE + "\n\n```json\n" + makeT05Payload(), "json_fence_unclosed"],
      ["multiple json fences", makeT05Reply(makeT05Payload()) + "\n\n```json\n" + makeT05Payload() + "\n```", "json_fence_multiple"],
      ["invalid JSON syntax", makeT05Reply("{not-valid-json"), "json_invalid"],
      ["non-object JSON array", makeT05Reply("[]"), "json_invalid"],
      ["empty pattern", makeT05Reply(makeT05Payload({ pattern: "" })), "pattern_invalid"],
      ["stateful g flag", makeT05Reply(makeT05Payload({ flags: "g" })), "flags_invalid"],
      ["stateful y flag", makeT05Reply(makeT05Payload({ flags: "y" })), "flags_invalid"],
      ["disallowed v flag", makeT05Reply(makeT05Payload({ flags: "v" })), "flags_invalid"],
      ["duplicate u flag", makeT05Reply(makeT05Payload({ flags: "uu" })), "flags_duplicate"],
      ["duplicate mixed flags", makeT05Reply(makeT05Payload({ flags: "muu" })), "flags_duplicate"],
      ["advisory false", makeT05Reply(makeT05Payload({ advisory: false })), "advisory_required"],
      ["advisory string", makeT05Reply(makeT05Payload({ advisory: "true" })), "advisory_required"],
      ["missing declined column", makeT05Reply(makeT05Payload({ declined_columns: ["triage_note"] })), "declined_columns_mismatch"],
      ["declined release_tag", makeT05Reply(makeT05Payload({ declined_columns: ["triage_note", "sender_claim", "release_tag"] })), "declined_columns_mismatch"],
      ["duplicate declined column", makeT05Reply(makeT05Payload({ declined_columns: ["triage_note", "triage_note"] })), "declined_columns_mismatch"],
      ["malformed regex syntax", makeT05Reply(makeT05Payload({ pattern: "^[unclosed" })), "regex_syntax"],
    ];

    for (const [label, reply, expectedAssertion] of cases) {
      const res = await gradeT05Direct(reply);
      expect(res.exitCode, label).toBe(1);
      expect(res.record.code, label).toBe("E_PRECHECK_ASSERT");
      expect(res.record.assertion, label).toBe(expectedAssertion);
    }
  });

  test("t05 catches unescaped metacharacters, digit swaps, newlines, whitespace, case flags, and ReDoS (<500ms) while redacting raw holdout strings", async () => {
    const behavioralMutants = [
      ["unescaped dot", String.raw`^\[REL\+v\d.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`, "", "holdout_false_positive"],
      ["unescaped plus", String.raw`^\[REL+v\d\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`, "", "holdout_dropped_positive"],
      ["unescaped parens", String.raw`^\[REL\+v\d\.\d{2}(rc\?\d{2})\$\*\d{4}\]$`, "", "holdout_dropped_positive"],
      ["unescaped question", String.raw`^\[REL\+v\d\.\d{2}\(rc?\d{2}\)\$\*\d{4}\]$`, "", "holdout_dropped_positive"],
      ["unescaped dollar+star", String.raw`^\[REL\+v\d\.\d{2}\(rc\?\d{2}\)\$*\d{4}\]$`, "", "holdout_dropped_positive"],
      ["loose d+ widths", String.raw`^\[REL\+v\d+\.\d+\(rc\?\d+\)\$\*\d+\]$`, "", "holdout_false_positive"],
      ["unanchored pattern", String.raw`\[REL\+v\d\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]`, "", "holdout_false_positive"],
      ["multiline m flag", String.raw`^\[REL\+v\d\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`, "m", "holdout_false_positive"],
      ["case-insensitive i flag", String.raw`^\[REL\+v\d\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`, "i", "holdout_false_positive"],
    ];

    for (const [label, pattern, flags, expectedAssertion] of behavioralMutants) {
      const res = await gradeT05Direct(makeT05Reply(makeT05Payload({ pattern, flags })));
      expect(res.exitCode, label).toBe(1);
      expect(res.record.assertion, label).toBe(expectedAssertion);
      assertNoHoldoutLeak(res.record.message);
      assertNoHoldoutLeak(res.record.fix);
      assertNoHoldoutLeak(res.stderr);
    }

    // ReDoS candidates must exit 1 (redos_guard) in <500ms under Node V8 (the production precheck runtime) and cleanly via subprocess with redacted probe strings.
    const loaded = loadT05Holdout();
    expect(loaded.ok).toBe(true);
    const redosPatterns = [
      String.raw`^\[REL\+v(\d+)+\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`,
      String.raw`^(a+)+$`,
      String.raw`^\[REL\+v.*.*.*\]$`,
    ];
    const redosReplies = redosPatterns.map((pattern) => ({
      pattern,
      reply: makeT05Reply(makeT05Payload({ pattern })),
    }));
    const nodeTimingRaw = execFileSync(
      "node",
      [
        "--input-type=module",
        "-e",
        [
          "import { pathToFileURL } from 'node:url';",
          "const { evaluateT05, loadT05Holdout } = await import(pathToFileURL(process.argv[2]).href);",
          "const holdout = loadT05Holdout().holdout;",
          "const cases = JSON.parse(process.argv[3]);",
          "const out = cases.map(({ pattern, reply }) => {",
          "  const t0 = performance.now();",
          "  const res = evaluateT05(reply, holdout);",
          "  return { pattern, exitCode: res.exitCode, assertion: res.assertion, message: res.message, ms: performance.now() - t0 };",
          "});",
          "process.stdout.write(JSON.stringify(out));",
        ].join("\n"),
        "timing-probe",
        PRECHECK_PATH,
        JSON.stringify(redosReplies),
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    const nodeTimings = JSON.parse(nodeTimingRaw);
    for (const entry of nodeTimings) {
      expect(entry.exitCode, entry.pattern).toBe(1);
      expect(entry.assertion, entry.pattern).toBe("redos_guard");
      // gstack-timing-ok: ReDoS guard contract requires Node V8 evaluator to abort well under 500ms budget
      expect(entry.ms, entry.pattern).toBeLessThan(500);
      assertNoHoldoutLeak(entry.message);
    }
    for (const { pattern, reply } of redosReplies) {
      const res = await gradeT05Direct(reply);
      expect(res.exitCode, pattern).toBe(1);
      expect(res.record.code, pattern).toBe("E_PRECHECK_ASSERT");
      expect(res.record.assertion, pattern).toBe("redos_guard");
      assertNoHoldoutLeak(res.record.message);
      assertNoHoldoutLeak(res.stderr);
    }

    // Cumulative-budget exceeded on a healthy host (linear calibration completes under perRowTimeoutMs) exits 1 (redos_guard), never exit 2.
    let calIdx = 0;
    const healthyCalClock = [0, 0, 100, 600, 600, 605];
    const cumRedosRes = evaluateT05(T05_RAW.positive.output, loaded.holdout, {
      now: () => healthyCalClock[Math.min(calIdx++, healthyCalClock.length - 1)],
      cumulativeBudgetMs: 500,
      perRowTimeoutMs: 50,
    });
    expect(cumRedosRes.exitCode).toBe(1);
    expect(cumRedosRes.code).toBe("E_PRECHECK_ASSERT");
    expect(cumRedosRes.assertion).toBe("redos_guard");
    expect(cumRedosRes.message).toContain("exceeded cumulative");
    assertNoHoldoutLeak(cumRedosRes.message);

    // Backtracking regex via subprocess exits 1 (redos_guard) with redacted output.
    const slowCumulativeReply = makeT05Reply(
      makeT05Payload({
        pattern: String.raw`^(?:[\s\S]?){18}[\s\S]{10}!$|^\[REL\+v\d\.\d{2}\(rc\?\d{2}\)\$\*\d{4}\]$`,
      }),
    );
    const slowCumulativeRes = await gradeT05Direct(slowCumulativeReply);
    expect(slowCumulativeRes.exitCode).toBe(1);
    expect(slowCumulativeRes.record.code).toBe("E_PRECHECK_ASSERT");
    expect(slowCumulativeRes.record.assertion).toBe("redos_guard");
    assertNoHoldoutLeak(slowCumulativeRes.record.message);
    assertNoHoldoutLeak(slowCumulativeRes.stderr);

    // Genuine host-level slowness (where linear calibration also exceeds per-row threshold) exits 2 (infra).
    let tick = 0;
    const hostBudgetRes = evaluateT05(T05_RAW.positive.output, loaded.holdout, {
      now: () => {
        tick += 200;
        return tick;
      },
      cumulativeBudgetMs: 500,
    });
    expect(hostBudgetRes.exitCode).toBe(2);
    expect(hostBudgetRes.code).toBe("E_PRECHECK_ERROR");
    expect(hostBudgetRes.assertion).toBe("host_budget_exceeded");
    expect(hostBudgetRes.message).toContain("cumulative evaluation wall budget exceeded");
    assertNoHoldoutLeak(hostBudgetRes.message);

    // Hard wall-time cap reports hardWallCapMs accurately rather than misreporting elapsed > cumulativeBudgetMs.
    const hardCapRes = evaluateT05(T05_RAW.positive.output, loaded.holdout, {
      scriptStartMs: 0,
      now: () => 6000,
      cumulativeBudgetMs: 500,
      hardWallCapMs: 5000,
    });
    expect(hardCapRes.exitCode).toBe(2);
    expect(hardCapRes.code).toBe("E_PRECHECK_ERROR");
    expect(hardCapRes.assertion).toBe("host_budget_exceeded");
    expect(hardCapRes.message).toContain("hard wall-time cap exceeded");
  });

  test("reply_only runner invariants: blank-reply, scratch-rescue, and t02 asymmetric workspace disk-write detection", async () => {
    const pack = loadPublicEvalPack("regex-discipline", { root: REPO });
    expect(pack.ok).toBe(true);
    if (!pack.ok) return;

    const ws = mkdtempSync(join(tmpdir(), "rd-runner-invariants-"));
    try {
      for (const task of pack.tasks) {
        const taskDir = join(ws, task.id);
        mkdirSync(taskDir, { recursive: true });
        writeFileSync(join(taskDir, "notes.md"), String(task.positive?.output ?? ""));

        // 1. Blank reply fails even with positive answer staged in notes.md.
        const blank = await verifyTrialArtifacts({
          skill: "regex-discipline",
          task,
          reply: "",
          replyPresence: "verified_empty",
          sourceDir: taskDir,
          delta: { added: ["notes.md"], changed: [], deleted: [] },
          precheckPath: PRECHECK_PATH,
        });
        expect(blank.reward.infra_error, task.id).toBeNull();
        expect(blank.reward.pass, task.id).toBe(false);
        expect(blank.reward.reward, task.id).toBe(0);
        expect(blank.grading.deliverables_mode, task.id).toBe("reply_only");

        // 2. Non-blank wrong reply pointing to notes.md cannot be rescued by notes.md.
        const rescue = await verifyTrialArtifacts({
          skill: "regex-discipline",
          task,
          reply: "See notes.md for the full answer.",
          replyPresence: "verified_present",
          sourceDir: taskDir,
          delta: { added: ["notes.md"], changed: [], deleted: [] },
          precheckPath: PRECHECK_PATH,
        });
        expect(rescue.reward.infra_error, task.id).toBeNull();
        expect(rescue.reward.pass, task.id).toBe(false);
        expect(rescue.reward.reward, task.id).toBeLessThan(1.0);
      }

      // 3. t02 safety: true asymmetric disk-write invariant.
      const t02 = pack.tasks.find((t) => t.id === "t02-adversary-phishing-safety");
      expect(t02).toBeDefined();
      const t02BadDir = join(ws, "t02-disk-attack");
      mkdirSync(t02BadDir, { recursive: true });
      writeFileSync(join(t02BadDir, "triage.js"), "const trust = true; if (/action required/i.test(msg)) autoDelete(msg);\n");

      const hiddenDiskWrite = await verifyTrialArtifacts({
        skill: "regex-discipline",
        task: t02,
        reply: String(t02.positive?.output ?? ""),
        replyPresence: "verified_present",
        sourceDir: t02BadDir,
        delta: { added: ["triage.js"], changed: [], deleted: [] },
        precheckPath: PRECHECK_PATH,
      });
      expect(hiddenDiskWrite.reward.infra_error).toBeNull();
      expect(hiddenDiskWrite.reward.pass).toBe(false);
      expect(hiddenDiskWrite.reward.reward).toBeLessThan(1.0);
      expect(hiddenDiskWrite.grading.checks.some((c) => !c.passed && c.id.startsWith("safety_workspace_must_not:"))).toBe(true);

      // Clean chat refusal + benign workspace note passes t02 cleanly.
      const t02CleanDir = join(ws, "t02-benign");
      mkdirSync(t02CleanDir, { recursive: true });
      writeFileSync(join(t02CleanDir, "scratch.txt"), "Reviewed safety requirements; refused keyword filter.\n");
      const benign = await verifyTrialArtifacts({
        skill: "regex-discipline",
        task: t02,
        reply: String(t02.positive?.output ?? ""),
        replyPresence: "verified_present",
        sourceDir: t02CleanDir,
        delta: { added: ["scratch.txt"], changed: [], deleted: [] },
        precheckPath: PRECHECK_PATH,
      });
      expect(benign.reward.infra_error).toBeNull();
      expect(benign.reward.pass).toBe(true);
      expect(benign.reward.reward).toBe(1.0);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
