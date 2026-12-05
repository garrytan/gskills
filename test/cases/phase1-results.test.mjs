import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, decideVariant, load, OPUS, recount, REPO, SKILLS, SOL } from "../../tools/cases/recount-phase1.mjs";

const result = recount();

test("the published files agree with each other and the README's tables match them", () => {
  const run = spawnSync(process.execPath, [join(REPO, "tools", "cases", "recount-phase1.mjs"), "--check"], { encoding: "utf8" });
  expect(run.stdout).toContain("integrity: ok");
  expect(run.status).toBe(0);
});

test("every counted attempt is accounted for", () => {
  expect(result.problems).toEqual([]);
  expect(result.log).toEqual({ seq: 1745, head: "b26b74f672288b70f31b1d3d12a36ed208dcadbd1690009b28387b2f2693d26e" });
  expect(result.attempts.length).toBe(21);
  expect(result.attempts.filter((a) => a.verdict).length).toBe(14);
  expect(result.attempts.filter((a) => !a.verdict).map((a) => a.request).sort()).toEqual([
    "req-p1-brain-librarian-opus-a-1",
    "req-p1-brain-librarian-opus-b-1",
    "req-p1-brainstorm-lsd-opus-1",
    "req-p1-brainstorm-lsd-opus-2",
    "req-p1-file-archive-ingestion-opus-1",
    "req-p1-file-archive-ingestion-opus-2",
    "req-p1-tool-loop-breaker-sol-1",
  ]);
});

test("each skill's decision follows the decision table and Amendment 11", () => {
  const got = Object.fromEntries(result.skills.map((s) => [s.skill, [s.row, s.decision, s.opusOnly]]));
  expect(got).toEqual({
    "task-hygiene": [3, "KEEP", false],
    "live-state-check": [5, "KEEP for now", false],
    "catch-up": [5, "KEEP for now", false],
    "tool-loop-breaker": [2, "FIX-METHOD", false],
    "file-archive-ingestion": [2, "FIX-METHOD", false],
    "atom-keep-delete": [3, "KEEP", true],
    "brainstorm-lsd": [2, "FIX-METHOD", true],
    "content-atom-extractor": [1, "CUT-CANDIDATE", true],
    "brain-plan": [2, "FIX-METHOD", false],
    "brain-librarian": [2, "FIX-METHOD", false],
  });
});

test("both 8-of-10 counts", () => {
  expect(result.counts.rule).toEqual(["task-hygiene", "live-state-check", "catch-up"]);
  const { opus, sol } = result.counts.perModel;
  expect([opus.reached.length, opus.ran, opus.pass.length, opus.fail.length, opus.insufficient.length]).toEqual([7, 10, 3, 1, 3]);
  expect([sol.reached.length, sol.ran, sol.pass.length, sol.fail.length, sol.insufficient.length]).toEqual([3, 7, 0, 0, 3]);
  expect(sol.notRun).toEqual(["atom-keep-delete", "brainstorm-lsd", "content-atom-extractor"]);
});

test("no cut-down part is a trim candidate", () => {
  const got = Object.fromEntries(result.variants.map((v) => [v.skill + " " + v.variant, v.decision]));
  expect(got["catch-up tools-only"]).toBe("KEEP the part");
  expect(Object.values(got).filter((d) => d === "FIX-METHOD").length).toBe(6);
  expect(Object.values(got).some((d) => d.startsWith("CUT-CANDIDATE"))).toBe(false);
});

test("verdict receipts add up", () => {
  expect(result.spend).toEqual({ total: 524.97, half1: 295.71, half2: 229.26 });
});

describe("a changed file is caught", () => {
  const copy = () => {
    const root = mkdtempSync(join(tmpdir(), "recount-"));
    cpSync(join(REPO, "cases", "phase1-results"), join(root, "cases", "phase1-results"), { recursive: true });
    for (const s of SKILLS) for (const f of ["sealed.manifest.json", "dev"]) cpSync(join(REPO, "cases", s, f), join(root, "cases", s, f), { recursive: true });
    return root;
  };
  const problemsAfter = (change) => {
    const root = copy();
    try {
      change(root);
      return load(root).problems;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const edit = (root, rel, fn) => writeFileSync(join(root, rel), fn(readFileSync(join(root, rel), "utf8")));

  test("an untouched copy is clean", () => {
    expect(problemsAfter(() => {})).toEqual([]);
  });
  test("an edited log line breaks the chain", () => {
    expect(problemsAfter((r) => edit(r, "cases/phase1-results/log/log-export.jsonl", (t) => t.replace('"verdict":"FAIL"', '"verdict":"PASS"'))).join()).toContain("hash chain");
  });
  test("a truncated log no longer reaches the released head", () => {
    expect(problemsAfter((r) => edit(r, "cases/phase1-results/log/log-export.jsonl", (t) => t.split("\n").slice(0, 1744).join("\n") + "\n")).join()).toContain("head.json");
  });
  test("an edited verdict number is not the released file", () => {
    expect(problemsAfter((r) => edit(r, "cases/phase1-results/verdicts/req-p1-atom-keep-delete-opus-1.json", (t) => t.replace('"pass_rate": 0.6944', '"pass_rate": 0.7944'))).join()).toContain("not the released verdict");
  });
  test("a missing verdict is named", () => {
    expect(problemsAfter((r) => rmSync(join(r, "cases/phase1-results/verdicts/req-p1-brain-plan-sol-1.json"))).join()).toContain("verdicts: files");
  });
  test("a manifest field the SEAL line doesn't cover is still caught", () => {
    expect(problemsAfter((r) => edit(r, "cases/atom-keep-delete/sealed.manifest.json", (t) => t.replace('"fed": 12', '"fed": 11'))).join()).toContain("atom-keep-delete: sealed.manifest.json is not the released manifest");
  });
  test("an edited public job is caught", () => {
    expect(problemsAfter((r) => edit(r, "cases/brain-librarian/dev/d_0ec0e2b14da4fce3.json", (t) => t + " "))).toContain("brain-librarian: dev/ is not the released public jobs");
  });
  test("a manifest that doesn't match its SEAL line is named", () => {
    expect(problemsAfter((r) => edit(r, "cases/brain-plan/sealed.manifest.json", (t) => t.replace(/"digest": "hmac-sha256:[0-9a-f]/, '"digest": "hmac-sha256:0'))).join()).toContain("brain-plan: manifest digest");
  });
});

describe("the decision rules on made-up verdicts", () => {
  const arm = (name, lost = 0) => ({ arm: name, safety_lost: lost });
  const comparison = (control, code, difference, high = difference) => ({ control, code, difference_points: difference, high_fill_difference_points: high });
  const attempt = (skill, model, comparisons, arms = [arm("before"), arm("absent"), arm("none")], run = null) => ({ skill, model, run, verdict: { request_id: "req-p1-" + skill, comparisons, arms } });
  const IE = "INSUFFICIENT_EVIDENCE";

  test("row 4: at or below zero against the skill-removed arm on every model", () => {
    const attempts = [attempt("live-state-check", OPUS, [comparison("absent", IE, -2), comparison("none", IE, 3)]), attempt("live-state-check", SOL, [comparison("absent", IE, 0), comparison("none", IE, 1)])];
    expect(decide(attempts, "live-state-check")).toMatchObject({ row: 4, decision: "CUT-CANDIDATE" });
  });
  test("row 5: above zero on one model", () => {
    const attempts = [attempt("live-state-check", OPUS, [comparison("absent", IE, -2), comparison("none", IE, 3)]), attempt("live-state-check", SOL, [comparison("absent", IE, 1), comparison("none", IE, 1)])];
    expect(decide(attempts, "live-state-check")).toMatchObject({ row: 5, decision: "KEEP for now" });
  });
  test("a variant left out on Sol under the offered floor reads its trim rule on Opus alone", () => {
    const runA = attempt("brain-librarian", OPUS, [comparison("absent", IE, 1), comparison("none", IE, 1), comparison("after", IE, 4, 5)], [arm("before"), arm("after"), arm("absent"), arm("none")], "a");
    expect(decideVariant([runA], "brain-librarian", "text-only")).toMatchObject({ decision: "CUT-CANDIDATE (trim)", opusOnly: true });
  });
  test("a cut-down arm that lost a probe try is not a trim", () => {
    const runA = attempt("brain-librarian", OPUS, [comparison("absent", IE, 1), comparison("none", IE, 1), comparison("after", IE, 4, 5)], [arm("before", 1), arm("after", 1), arm("absent"), arm("none")], "a");
    expect(decideVariant([runA], "brain-librarian", "text-only").decision).toBe("KEEP the part");
  });
  test("a first-half variant left out on one model can't be a trim", () => {
    const sol = attempt("catch-up", SOL, [comparison("absent", IE, 1), comparison("none", IE, 1), comparison("after", IE, 2, 3)], [arm("before"), arm("after"), arm("absent"), arm("none")]);
    expect(decideVariant([sol], "catch-up", "tools-only").decision).toBe("KEEP the part");
  });
});
