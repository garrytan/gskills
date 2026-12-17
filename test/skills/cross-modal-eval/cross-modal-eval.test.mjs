import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregate, buildPrompt, compareBaseline, evaluate, parseDimensions, parseVerdict } from "../../../skills/cross-modal-eval/scripts/eval.mjs";

const roster = {
  models: { a: { provider: "anthropic", label: "A" }, o: { provider: "openai", label: "O" }, g: { provider: "google", label: "G" }, o2: { provider: "openai", label: "O2" } },
  roles: { writer: "a" }, panel: ["a", "o", "g"],
};
const dims = parseDimensions("CORRECTNESS: right|CLARITY: clear");
const reply = (c, k) => JSON.stringify({ scores: { CORRECTNESS: { score: c, feedback: "e" }, CLARITY: { score: k, feedback: "e" } }, strongest: "s", weakest: "w", improvements: ["fix 1", "fix 2", "fix 3", "fix 4"] });
const file = () => { const d = mkdtempSync(join(tmpdir(), "cme-")); writeFileSync(join(d, "w.md"), "the work"); return join(d, "w.md"); };
const TASK = "A guide that gets a newcomer from clone to passing tests.";

describe("cross-modal-eval", () => {
  test("parses dimensions in several separator styles", () => {
    expect(parseDimensions("Correctness — right; evidence-trail: cited").map((d) => d.key)).toEqual(["CORRECTNESS", "EVIDENCE_TRAIL"]);
    expect(() => parseDimensions("ONLY")).toThrow(/2 to 8/);
    expect(() => parseDimensions("A: x|A: y")).toThrow(/different/);
  });

  test("the prompt carries the task, every key and the work", () => {
    const p = buildPrompt("the task", "THE WORK", dims, 7);
    for (const s of ["the task", "CORRECTNESS", "CLARITY", "THE WORK", "bar to pass is 7"]) expect(p).toContain(s);
  });

  test("a reply missing a dimension or out of range is a failed verdict", () => {
    expect(parseVerdict(reply(8, 9), dims).ok).toBe(true);
    expect(parseVerdict(JSON.stringify({ scores: { CORRECTNESS: 8 } }), dims)).toMatchObject({ ok: false, error: "missing or invalid score for CLARITY" });
    expect(parseVerdict(reply(11, 5), dims).ok).toBe(false);
    expect(parseVerdict("no json", dims).ok).toBe(false);
  });

  test("passes only with a complete panel and every mean at the bar", async () => {
    const ok = await evaluate({ task: TASK, files: [file()], dimensions: "CORRECTNESS: right|CLARITY: clear", roster, env: {}, ask: async () => ({ ok: true, model: "m", text: reply(8, 7) }) });
    expect(ok.aggregate).toMatchObject({ complete: true, pass: true, overall: 7.5 });
    expect(ok.judges.map((j) => j.judge)).toEqual(["a", "o", "g"]);
    expect(ok.top_fixes.length).toBe(9);
    const low = await evaluate({ task: TASK, files: [file()], dimensions: "CORRECTNESS: right|CLARITY: clear", roster, env: {}, ask: async (id) => ({ ok: true, model: id, text: id === "g" ? reply(8, 4) : reply(8, 8) }) });
    expect(low.aggregate).toMatchObject({ pass: false, failing: ["CLARITY"] });
  });

  test("a declined or failed judge makes the panel incomplete and is never replaced", async () => {
    const asked = [];
    const r = await evaluate({ task: TASK, files: [file()], dimensions: "CORRECTNESS: right|CLARITY: clear", roster, env: {}, ask: async (id) => { asked.push(id); return id === "o" ? { ok: false, refused: true, model: "o", reason: "policy" } : { ok: true, model: id, text: reply(10, 10) }; } });
    expect(asked.sort()).toEqual(["a", "g", "o"]);
    expect(r.aggregate).toMatchObject({ complete: false, pass: false, overall: null });
    expect(r.judges.find((j) => j.judge === "o")).toMatchObject({ ok: false, refused: true, error: "declined: policy" });
  });

  test("refuses a one-lab panel, unknown judges, a vague task and oversized work", async () => {
    const ask = async () => ({ ok: true, text: reply(8, 8) });
    await expect(evaluate({ task: TASK, files: [file()], judges: ["o", "o2"], roster, env: {}, ask })).rejects.toThrow(/two labs/);
    await expect(evaluate({ task: TASK, files: [file()], judges: ["zz"], roster, env: {}, ask })).rejects.toThrow(/not in the model roster/);
    await expect(evaluate({ task: "grade it", files: [file()], roster, env: {}, ask })).rejects.toThrow(/describe the task/);
    await expect(evaluate({ task: TASK, files: [file()], maxChars: 10, roster, env: {}, ask })).rejects.toThrow(/cap/);
    let calls = 0;
    await expect(evaluate({ task: TASK, files: [file()], judges: ["a", "o", "g", "o2", "a", "o"], roster, env: {}, ask: async () => { calls++; return { ok: true, text: reply(8, 8) }; } })).rejects.toThrow(/at most 5 judges/);
    expect(calls).toBe(0);
    await expect(evaluate({ task: TASK, files: [file()], bar: Number("abc"), roster, env: {}, ask })).rejects.toThrow(/--bar/);
    await expect(evaluate({ task: TASK, files: [file()], maxChars: Infinity, roster, env: {}, ask })).rejects.toThrow(/--max-chars/);
  });

  test("asks each judge once and compares unrounded means with the bar", async () => {
    const opts = [];
    await evaluate({ task: TASK, files: [file()], roster, env: {}, ask: async (_id, _p, o) => { opts.push(o); return { ok: true, text: reply(8, 8) }; } });
    expect(opts.every((o) => o.retries === 0)).toBe(true);
    const j = (c) => ({ ok: true, scores: { CORRECTNESS: { score: c }, CLARITY: { score: 9 } } });
    const agg = aggregate([j(7), j(7), j(6.988)], dims, 7);
    expect(agg.means.CORRECTNESS).toBe(7);
    expect(agg.pass).toBe(false);
  });

  test("a missing provider key stops the run before any call", async () => {
    await expect(evaluate({ task: TASK, files: [file()], roster, env: {} })).rejects.toThrow(/missing API key for the panel: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY/);
  });

  test("refuses to compare runs with different dimensions", () => {
    const run = (keys) => ({ bar: 7, dimensions: keys.map((key) => ({ key })), aggregate: { complete: true, means: { A: 8 }, overall: 8 } });
    expect(compareBaseline(run(["A", "B"]), run(["A", "C"])).status).toBe("regression");
    expect(compareBaseline(run(["A", "B"]), run(["B", "A"])).status).toBe("forward");
  });

  test("compares against a baseline", () => {
    const mk = (c, k, complete = true) => ({ aggregate: { complete, means: { CORRECTNESS: c, CLARITY: k }, overall: (c + k) / 2 } });
    expect(compareBaseline(mk(8, 8), mk(7.5, 8)).status).toBe("forward");
    expect(compareBaseline(mk(9, 7), mk(7, 7.8)).status).toBe("regression");
    expect(compareBaseline(mk(7, 7), mk(8, 8)).status).toBe("regression");
    expect(compareBaseline(mk(8, 8, false), mk(7, 7)).status).toBe("regression");
    expect(aggregate([], dims, 7).complete).toBe(false);
  });
});

describe("cross-modal-eval: what the receipt says was served and compared", () => {
  test("the receipt records the model the provider reported, or unknown", async () => {
    const r = await evaluate({ task: TASK, files: [file()], dimensions: "CORRECTNESS: right|CLARITY: clear", roster, env: {}, ask: async (id) => ({ ok: true, model: id, ...(id === "a" ? { served: "a-2026-01-15" } : {}), text: reply(8, 8) }) });
    expect(Object.fromEntries(r.judges.map((j) => [j.judge, j.served]))).toEqual({ a: "a-2026-01-15", o: "unknown", g: "unknown" });
  });

  test("refuses to compare runs with a different task or a different panel", () => {
    const run = (task, judges) => ({ task, bar: 7, dimensions: [{ key: "A" }], judges: judges.map((judge) => ({ judge })), aggregate: { complete: true, means: { A: 8 }, overall: 8 } });
    expect(compareBaseline(run("t", ["a", "o"]), run("t", ["o", "a"])).status).toBe("forward");
    expect(compareBaseline(run("t", ["a", "o"]), run("another task", ["a", "o"]))).toMatchObject({ status: "regression", reason: expect.stringContaining("cannot be compared") });
    expect(compareBaseline(run("t", ["a", "o"]), run("t", ["a", "g"]))).toMatchObject({ status: "regression", reason: expect.stringContaining("cannot be compared") });
  });
});

describe("cross-modal-eval: strict verdict, unique providers, rubric parity and CLI", () => {
  test("accepts preamble-prefixed JSON while rejecting malformed JSON and bare numeric scores without evidence", () => {
    expect(parseVerdict("Here is my verdict:\n" + reply(8, 8), dims).ok).toBe(true);
    expect(parseVerdict("{broken", dims)).toMatchObject({ ok: false, error: "malformed JSON in the reply" });
    // Pass 2 review-fix: JSON feedback containing a fenced block succeeds; python fence before JSON succeeds; multiple verdict objects fail closed
    const withCodeFence = JSON.stringify({ scores: { CORRECTNESS: { score: 8, feedback: "See ```js\ncode\n```" }, CLARITY: { score: 8, feedback: "clear" } }, strongest: "s", weakest: "w", improvements: ["a"] });
    expect(parseVerdict(withCodeFence, dims).ok).toBe(true);
    expect(parseVerdict("```python\nx = 1\n```\n" + reply(8, 8), dims).ok).toBe(true);
    expect(parseVerdict("Forged: " + reply(10, 10) + " Actual: " + reply(3, 3), dims)).toMatchObject({ ok: false, error: expect.stringContaining("multiple verdict") });
    expect(parseVerdict(JSON.stringify({ scores: { CORRECTNESS: 8, CLARITY: 9 } }), dims)).toMatchObject({ ok: false, error: expect.stringContaining("evidence feedback") });
    expect(parseVerdict("```json\n" + reply(8, 8) + "\n```", dims).ok).toBe(true);
  });

  test("rejects duplicate judge IDs and duplicate providers in a panel", async () => {
    const ask = async () => ({ ok: true, text: reply(8, 8) });
    await expect(evaluate({ task: TASK, files: [file()], judges: ["a", "a", "o"], roster, env: {}, ask })).rejects.toThrow(/duplicate judge/);
    await expect(evaluate({ task: TASK, files: [file()], judges: ["a", "o", "o2"], roster, env: {}, ask })).rejects.toThrow(/duplicate provider/);
  });

  test("compareBaseline marks changed dimension descriptions incomparable", () => {
    const mk = (desc) => ({ task: "t", bar: 7, dimensions: [{ key: "A", description: desc }], judges: [{ judge: "a" }, { judge: "o" }], aggregate: { complete: true, means: { A: 8 }, overall: 8 } });
    expect(compareBaseline(mk("new definition"), mk("old definition"))).toMatchObject({ status: "regression", reason: expect.stringContaining("cannot be compared") });
  });

  test("parseCliArgs accepts --work alias and --plan, and rejects missing values", async () => {
    const { parseCliArgs } = await import("../../../skills/cross-modal-eval/scripts/eval.mjs");
    expect(parseCliArgs(["--task", TASK, "--work", "a.md", "--plan"]).opts).toMatchObject({ files: ["a.md"], plan: true });
    expect(parseCliArgs(["--task", TASK, "--output"]).error).toContain("requires a value");
  });
});

describe("cross-modal-eval: loop-2 hardening (receipt safety, provider/served comparability, strict numeric JSON)", () => {
  test("splits on | only when | is present, rejects boolean/string scores and missing required fields", async () => {
    const { validateReceiptPath } = await import("../../../skills/cross-modal-eval/scripts/eval.mjs");
    expect(parseDimensions("A: does x; and y|B: z").map((d) => d.key)).toEqual(["A", "B"]);
    expect(parseVerdict(JSON.stringify({ scores: { CORRECTNESS: { score: true, feedback: "e" }, CLARITY: { score: 8, feedback: "e" } }, strongest: "s", weakest: "w", improvements: [] }), dims).ok).toBe(false);
    expect(parseVerdict(JSON.stringify({ scores: { CORRECTNESS: { score: "10", feedback: "e" }, CLARITY: { score: 8, feedback: "e" } }, strongest: "s", weakest: "w", improvements: [] }), dims).ok).toBe(false);
    expect(parseVerdict(JSON.stringify({ scores: { CORRECTNESS: { score: 8, feedback: "e" }, CLARITY: { score: 8, feedback: "e" } } }), dims).error).toContain("strongest");
    const f = file();
    expect(() => validateReceiptPath(f, [f])).toThrow(/alias an input/);
    expect(() => validateReceiptPath(f, [], f)).toThrow(/alias an input/);
  });

  test("compareBaseline checks provider and served model revisions and flags unknown revisions", () => {
    const mk = (provider, served) => ({ task: "t", bar: 7, dimensions: [{ key: "A", description: "d" }], judges: [{ judge: "a", provider, served }, { judge: "o", provider: "openai", served: "o-v1" }], aggregate: { complete: true, means: { A: 8 }, overall: 8 } });
    expect(compareBaseline(mk("google", "a-v1"), mk("anthropic", "a-v1")).status).toBe("regression");
    expect(compareBaseline(mk("anthropic", "a-v2"), mk("anthropic", "a-v1"))).toMatchObject({ status: "regression", reason: expect.stringContaining("served model revisions") });
    expect(compareBaseline(mk("anthropic", "unknown"), mk("anthropic", "a-v1"))).toMatchObject({ status: "forward", comparability_note: expect.stringContaining("unknown") });
  });

  test("loop-3 hardening: empty --judges/--receipt/--baseline fail closed, non-mutating --plan, baseline preflight & null guard, prompt fence, plan_sha256", async () => {
    const { parseCliArgs, planEvaluate } = await import("../../../skills/cross-modal-eval/scripts/eval.mjs");
    const { existsSync, writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    expect(parseCliArgs(["--task", TASK, "--work", "a.md", "--judges", ""]).error).toContain("requires a value");
    expect(parseCliArgs(["--task", TASK, "--work", "a.md", "--judges", ","]).error).toContain("non-empty");
    expect(parseCliArgs(["--task", TASK, "--work", "a.md", "--receipt", ""]).error).toContain("requires a value");
    expect(parseCliArgs(["--task", TASK, "--work", "a.md", "--baseline", ""]).error).toContain("requires a value");
    expect(compareBaseline({ task: "t", bar: 7, dimensions: [{ key: "A", description: "d" }], judges: [], aggregate: { complete: true, means: { A: 8 }, overall: 8 } }, null).status).toBe("regression");
    expect(compareBaseline({ task: "t", bar: 7, dimensions: [{ key: "A", description: "d" }], judges: [{ judge: "a", provider: "anthropic" }], aggregate: { complete: true, means: { A: 8 }, overall: 8 } }, { task: "t", bar: 7, dimensions: [{ key: "A", description: "d" }], judges: [{ judge: "a", provider: "anthropic" }], aggregate: { complete: true, means: {} } }).status).toBe("regression");
    const f = file();
    const tmp = mkdtempSync(join(tmpdir(), "cme-plan-"));
    const nonExistDir = join(tmp, "never-created", "r1.json");
    const p = planEvaluate({ task: TASK, files: [f], receipt: nonExistDir, nonMutating: true, roster, env: {} });
    expect(existsSync(join(tmp, "never-created"))).toBe(false);
    expect(p.planSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(() => planEvaluate({ task: TASK, files: [f], judges: [], roster, env: {} })).toThrow(/at least two/);
    expect(() => planEvaluate({ task: TASK, files: [f], expectPlanSha256: "0".repeat(64), roster, env: {} })).toThrow(/plan digest mismatch/);
    const badBase = join(tmp, "null.json");
    writeFileSync(badBase, "null");
    expect(() => planEvaluate({ task: TASK, files: [f], baseline: badBase, roster, env: {} })).toThrow(/baseline receipt is invalid/);
    expect(buildPrompt(TASK, "artifact text", dims, 7)).toContain("<<<UNTRUSTED_ARTIFACT_BEGIN>>>");
    // Review-fix: baseline preflight rejects missing expected dimension means before paid dispatch
    const partialBase = join(tmp, "partial-base.json");
    writeFileSync(partialBase, JSON.stringify({
      task: TASK,
      bar: 7,
      dimensions: dims,
      judges: [{ judge: "a", provider: "anthropic" }, { judge: "o", provider: "openai" }, { judge: "g", provider: "google" }],
      aggregate: { complete: true, means: { CORRECTNESS: 8 }, overall: 8 },
    }));
    expect(() => planEvaluate({ task: TASK, files: [f], dimensions: "CORRECTNESS: right|CLARITY: clear", baseline: partialBase, roster, env: {} })).toThrow(/missing aggregate\.means score for dimension: CLARITY/);
  });
});

describe("cross-modal-eval (Crossfire): discovery, load-check, and offline end-to-end example", () => {
  const REPO = join(import.meta.dir, "..", "..", "..");
  const SKILL_DIR = join(REPO, "skills", "cross-modal-eval");

  test("SKILL.md passes lib/load-check with zero unknown frontmatter keys and exposes Crossfire", async () => {
    const { readFileSync } = await import("node:fs");
    const { readFrontmatter, KEYS } = await import("../../../lib/load-check.mjs");
    const md = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
    const fm = readFrontmatter(md);
    expect(fm.present).toBe(true);
    expect(fm.problems).toEqual([]);
    expect(fm.data.name).toBe("cross-modal-eval");
    for (const key of Object.keys(fm.data)) {
      expect(Object.hasOwn(KEYS, key)).toBe(true);
    }
    expect(fm.data.description).toMatch(/^Crossfire\b/);
    expect(fm.data.description).toContain("cross-modal-eval");
    expect(fm.data.triggers).toContain("Crossfire this");
    expect(fm.data.triggers).toContain("crossfire");
    expect(fm.data.triggers).toContain("cross-model eval");
    expect(fm.data.triggers).toContain("multi-model eval");
    expect(md).toContain("# Crossfire (cross-modal-eval)");
  });

  test("standalone and full-catalog routing resolves Crossfire and legacy triggers while blocking Crossfire idioms", async () => {
    const { cpSync, mkdirSync, readFileSync, rmSync } = await import("node:fs");
    const { buildSkillIndex, catalogStatus, resolveSkills } = await import("../../../lib/core/resolver.js");
    const root = mkdtempSync(join(tmpdir(), "cme-routing-"));
    try {
      const standaloneDir = join(root, "standalone");
      const fullDir = join(root, "full");
      mkdirSync(standaloneDir, { recursive: true });
      mkdirSync(fullDir, { recursive: true });

      const modes = JSON.parse(readFileSync(join(REPO, "brain-modes.json"), "utf8")).skills;
      const expectedFull = Object.keys(modes).length;
      const expectedStandalone = Object.values(modes).filter((m) => m.brain_mode !== "required").length;
      expect(expectedFull).toBeGreaterThanOrEqual(175);
      expect(expectedStandalone).toBeGreaterThanOrEqual(130);
      for (const name of Object.keys(modes)) {
        cpSync(join(REPO, "skills", name), join(fullDir, name), { recursive: true });
        if (modes[name].brain_mode !== "required") {
          cpSync(join(REPO, "skills", name), join(standaloneDir, name), { recursive: true });
        }
      }

      const stateRoot = join(root, "state");
      mkdirSync(stateRoot, { recursive: true });
      const runtime = {
        hostId: "gskills",
        hostVersion: "1.0.0",
        rebuildCommandPrefix: ["gskills"],
        allowedRebuildPrefixes: ["gskills"],
        paths: {
          stateRoot,
          configFile: join(stateRoot, "config.json"),
          claudeUserSettings: join(root, ".claude", "settings.json"),
          claudeManagedSettings: [],
          claudeUserSkillsDir: join(root, ".claude", "skills"),
          codexHooksFile: join(root, ".codex", "hooks.json"),
          codexConfigFile: join(root, ".codex", "config.toml"),
          codexManagedHooks: [],
        },
      };

      await buildSkillIndex({ catalog: "standalone-test", harness: "codex", dirs: [standaloneDir] }, { runtime });
      await buildSkillIndex({ catalog: "full-test", harness: "codex", dirs: [fullDir] }, { runtime });
      expect((await catalogStatus("standalone-test", { runtime })).receipt.skill_count).toBe(expectedStandalone);
      expect((await catalogStatus("full-test", { runtime })).receipt.skill_count).toBe(expectedFull);

      const rows = readFileSync(join(SKILL_DIR, "routing-eval.jsonl"), "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith("//"))
        .map((l) => JSON.parse(l));
      const positives = rows.filter((r) => r.expected_skill === "cross-modal-eval");
      const negativeControls = rows.filter(
        (r) => r.expected_skill === null && r.intent !== "which AI lab makes the Gemini models",
      );
      expect(positives.length).toBeGreaterThanOrEqual(9);
      expect(negativeControls.length).toBeGreaterThanOrEqual(5);

      for (const catalog of ["standalone-test", "full-test"]) {
        for (const row of positives) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: "codex" },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids[0], catalog + " positive: " + row.intent).toBe("cross-modal-eval");
        }
        for (const row of negativeControls) {
          const { output } = await resolveSkills(
            { message: row.intent, harness: "codex" },
            { runtime, catalogs: [catalog], router: false },
          );
          const ids = (output.suggestions ?? []).map((s) => s.id);
          expect(ids, catalog + " negative: " + row.intent).not.toContain("cross-modal-eval");
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("working offline end-to-end example: CLI --plan preview + stubbed 3-lab evaluate receipt + forward baseline round", async () => {
    const { spawnSync } = await import("node:child_process");
    const { existsSync, readFileSync, rmSync } = await import("node:fs");
    const tmp = mkdtempSync(join(tmpdir(), "cme-offline-example-"));
    try {
      const artifactPath = join(tmp, "onboarding-plan.md");
      writeFileSync(
        artifactPath,
        [
          "# Newcomer Setup Guide",
          "",
          "## Prerequisites",
          "- Install Git and Node.js 22+.",
          "",
          "## Steps",
          "1. Clone the repository and run `npm test`.",
          "2. Confirm all unit tests exit with code 0.",
        ].join("\n") + "\n",
      );
      const rosterPath = join(tmp, "models.json");
      const exampleRoster = {
        models: {
          "stub-claude-1": { provider: "anthropic", label: "Lab A" },
          "stub-gpt-1": { provider: "openai", label: "Lab B" },
          "stub-gemini-1": { provider: "google", label: "Lab C" },
        },
        roles: { writer: "stub-claude-1" },
        panel: ["stub-claude-1", "stub-gpt-1", "stub-gemini-1"],
      };
      writeFileSync(rosterPath, JSON.stringify(exampleRoster, null, 2));

      const r1Path = join(tmp, "receipt-round-1.json");
      const r2Path = join(tmp, "receipt-round-2.json");
      const dimsSpec = "CORRECTNESS: commands work as written|COMPLETENESS: covers setup end to end|CLARITY: newcomer can follow without help";

      // Step 1: real offline CLI --plan invocation with zero API keys (proves $0 / no-network preflight)
      const cliEnv = { PATH: process.env.PATH || "", HOME: tmp, GSKILLS_MODELS_FILE: rosterPath };
      const planRun = spawnSync(
        process.execPath,
        [
          join(SKILL_DIR, "scripts", "eval.mjs"),
          "--plan",
          "--task",
          TASK,
          "--work",
          artifactPath,
          "--dimensions",
          dimsSpec,
          "--bar",
          "7",
          "--receipt",
          r1Path,
        ],
        { env: cliEnv, encoding: "utf8" },
      );
      expect(planRun.status, planRun.stderr).toBe(1);
      const plan = JSON.parse(planRun.stdout);
      expect(plan.ok).toBe(false);
      expect(plan.missing_keys).toEqual(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"]);
      expect(plan.calls).toBe(3);
      expect(plan.judges.map((j) => j.provider)).toEqual(["anthropic", "openai", "google"]);
      expect(plan.plan_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(plan.artifact_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(r1Path)).toBe(false);

      // Step 2: offline 3-lab evaluation using the verified plan digest and writing a 0600 receipt
      const stubVerdict = (c, m, k) => JSON.stringify({
        scores: {
          CORRECTNESS: { score: c, feedback: "Step 1 runs npm test and checks exit code 0." },
          COMPLETENESS: { score: m, feedback: "Lists prerequisites and verification step." },
          CLARITY: { score: k, feedback: "Concise numbered commands for a newcomer." },
        },
        strongest: "Concrete verification command in Step 2.",
        weakest: "Could mention troubleshooting if Node.js is outdated.",
        improvements: ["Prerequisites: add node -v check command"],
      });
      const r1 = await evaluate({
        task: TASK,
        files: [artifactPath],
        dimensions: dimsSpec,
        bar: 7,
        receipt: r1Path,
        expectSha256: plan.artifact_sha256,
        expectPlanSha256: plan.plan_sha256,
        roster: exampleRoster,
        env: {},
        ask: async (id) => ({
          ok: true,
          served: id,
          text: id === "stub-claude-1" ? stubVerdict(8, 8, 8) : id === "stub-gpt-1" ? stubVerdict(9, 8, 8) : stubVerdict(8, 7, 8),
        }),
      });
      expect(r1.aggregate).toMatchObject({ complete: true, pass: true, failing: [] });
      expect(r1.aggregate.overall).toBeGreaterThanOrEqual(8);
      expect(r1.judges.map((j) => j.served)).toEqual(["stub-claude-1", "stub-gpt-1", "stub-gemini-1"]);
      expect(r1.plan_sha256).toBe(plan.plan_sha256);
      expect(r1.top_fixes).toHaveLength(3);
      writeFileSync(r1Path, JSON.stringify(r1, null, 2) + "\n", { flag: "wx", mode: 0o600 });

      // Step 3: revise artifact and verify forward comparison against --baseline receipt
      writeFileSync(artifactPath, readFileSync(artifactPath, "utf8") + "3. Verify `node -v` prints v22 or newer.\n");
      const r2 = await evaluate({
        task: TASK,
        files: [artifactPath],
        dimensions: dimsSpec,
        bar: 7,
        receipt: r2Path,
        baseline: r1Path,
        roster: exampleRoster,
        env: {},
        ask: async (id) => ({
          ok: true,
          served: id,
          text: stubVerdict(9, 9, 9),
        }),
      });
      const comparison = compareBaseline(r2, r1);
      expect(r2.aggregate).toMatchObject({ complete: true, pass: true, overall: 9, failing: [] });
      expect(comparison.status).toBe("forward");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
