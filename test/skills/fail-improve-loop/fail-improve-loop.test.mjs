import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases, handledThrough, isoWeek, logCodeHit, logFallback, markHandled, readCalls, stats } from "../../../skills/fail-improve-loop/scripts/fallback-log.mjs";

describe("fail-improve-loop", () => {
  test("logs hits and fallbacks, clipping and redacting inputs", () => {
    const dir = mkdtempSync(join(tmpdir(), "fil-"));
    const t = new Date(Date.UTC(2026, 0, 6));
    logCodeHit({ skill: "receipts", fn: "extractAmount" }, { dir, now: t });
    logFallback({ skill: "receipts", fn: "extractAmount", input: "Total reached $188K for jane@example.com " + "x".repeat(900), modelResult: { amount: "188K", payer: "jane@example.com" }, reason: "no pattern for jane@example.com" }, { dir, now: t, redact: (s) => s.replace(/[\w.]+@[\w.]+/g, "[email]") });
    const calls = readCalls(dir, "receipts");
    expect(calls.length).toBe(2);
    expect(calls[1].input.length).toBe(500);
    expect(calls[1].input).toContain("[email]");
    expect(JSON.stringify(calls[1])).not.toContain("example.com");
    expect(statSync(dir + "/receipts/calls.jsonl").mode & 0o077).toBe(0);
    expect(() => logCodeHit({ skill: "../x", fn: "f" }, { dir })).toThrow();
  });

  test("weekly stats and distinct cases", () => {
    const calls = [
      { t: "2026-01-05T10:00:00Z", fn: "f", by: "code" },
      { t: "2026-01-05T11:00:00Z", fn: "f", by: "model", input: "a", modelResult: 1 },
      { t: "2026-01-06T11:00:00Z", fn: "f", by: "model", input: "a", modelResult: 1 },
      { t: "2026-01-13T11:00:00Z", fn: "f", by: "code" },
    ];
    expect(stats(calls)).toEqual([
      { fn: "f", week: "2026-W02", calls: 3, code: 1, model: 2, sampled: false, codeShare: 33.3 },
      { fn: "f", week: "2026-W03", calls: 1, code: 1, model: 0, sampled: false, codeShare: 100 },
    ]);
    expect(stats([{ t: "2026-01-05T10:00:00Z", fn: "f", by: "code", w: 10 }, { t: "2026-01-05T10:00:00Z", fn: "f", by: "model" }])[0]).toMatchObject({ calls: 11, code: 10, sampled: true });
    expect(cases(calls, "f").length).toBe(1);
    expect(isoWeek("2027-01-01T00:00:00Z")).toBe("2026-W53");
  });

  test("handled markers hide old cases without rewriting the log", () => {
    const dir = mkdtempSync(join(tmpdir(), "fil-"));
    logFallback({ skill: "s", fn: "f", input: "old" }, { dir, now: new Date("2026-01-01T00:00:00Z") });
    logFallback({ skill: "s", fn: "f", input: "new" }, { dir, now: new Date("2026-02-01T00:00:00Z") });
    markHandled(dir, "s", "f", "2026-01-15T00:00:00Z");
    const through = handledThrough(dir, "s").f;
    expect(cases(readCalls(dir, "s"), "f", through).map((c) => c.input)).toEqual(["new"]);
    expect(readCalls(dir, "s").length).toBe(2);
    expect(() => markHandled(dir, "s", "f", "yesterday")).toThrow();
  });
});

describe("cases marked handled", () => {
  test("says how many older cases are hidden and lists them with --all", () => {
    const dir = mkdtempSync(join(tmpdir(), "fil-all-"));
    logFallback({ skill: "s", fn: "f", input: "one", modelResult: "1" }, { dir, now: new Date("2026-03-01T00:00:00Z") });
    logFallback({ skill: "s", fn: "f", input: "two", modelResult: "2" }, { dir, now: new Date("2026-03-02T00:00:00Z") });
    markHandled(dir, "s", "f", "2026-03-02T00:00:00Z");
    const CLI = join(import.meta.dir, "../../../skills/fail-improve-loop/scripts/fallback-log.mjs");
    const env = { ...process.env, GSKILLS_FALLBACK_LOG_DIR: dir };
    const plain = spawnSync("node", [CLI, "cases", "--skill", "s", "--fn", "f"], { encoding: "utf8", env });
    expect(JSON.parse(plain.stdout)).toEqual([]);
    expect(plain.stderr).toContain("2 older cases");
    const all = spawnSync("node", [CLI, "cases", "--skill", "s", "--fn", "f", "--all"], { encoding: "utf8", env });
    expect(JSON.parse(all.stdout).map((c) => c.input)).toEqual(["one", "two"]);
  });
});

describe("fail-improve-loop: sampled code hits", () => {
  test("every: 10 only weights, so a caller that already samples is not sampled twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "fil-"));
    const t = new Date(Date.UTC(2026, 0, 6));
    for (const d of [0.05, 0.5, 0.95]) logCodeHit({ skill: "receipts", fn: "extractAmount", every: 10 }, { dir, now: t, random: () => d });
    const calls = readCalls(dir, "receipts");
    expect(calls.length).toBe(3);
    expect(stats(calls)[0]).toMatchObject({ calls: 30, code: 30, sampled: true });
  });

  test("sample: 10 logs about one call in ten and weights it, so the count stays true", () => {
    const dir = mkdtempSync(join(tmpdir(), "fil-"));
    const t = new Date(Date.UTC(2026, 0, 6));
    const draws = [0.05, 0.5, 0.95, 0.2, 0.7, 0.3, 0.6, 0.4, 0.8, 0.9];
    for (const d of draws) logCodeHit({ skill: "receipts", fn: "extractAmount", sample: 10 }, { dir, now: t, random: () => d });
    const calls = readCalls(dir, "receipts");
    expect(calls.length).toBe(1);
    expect(stats(calls)[0]).toMatchObject({ calls: 10, code: 10, sampled: true });
  });

  test("aggregates latest timestamp and count per case, handles circular objects and unwritable dirs fail-open, and supports prune", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fil-enh-"));
    const cyc = { a: 1 }; cyc.self = cyc;
    expect(() => logFallback({ skill: "s", fn: "f", input: cyc, modelResult: 1 }, { dir, now: new Date("2026-03-01T00:00:00Z") })).not.toThrow();
    expect(() => logCodeHit({ skill: "s", fn: "f" }, { dir: "/dev/null/no-dir" })).not.toThrow();
    const calls = [
      { t: "2026-03-01T00:00:00Z", fn: "f", by: "model", input: "rare", modelResult: "r1" },
      { t: "2026-03-01T01:00:00Z", fn: "f", by: "model", input: "common", modelResult: "a" },
      { t: "2026-03-02T01:00:00Z", fn: "f", by: "model", input: "common", modelResult: "b" },
      { t: "2026-03-03T01:00:00Z", fn: "f", by: "model", input: "common", modelResult: "a" },
    ];
    const grouped = cases(calls, "f");
    expect(grouped[0]).toMatchObject({ input: "common", count: 3, at: "2026-03-03T01:00:00Z", conflictingAnswers: 2 });
    expect(cases(calls, "f", grouped[0].at)).toEqual([]);
    logFallback({ skill: "s2", fn: "f", input: "contact bob@example.com with token Bearer supersecretvalue12345" }, { dir, now: new Date("2026-03-01T00:00:00Z") });
    logFallback({ skill: "s2", fn: "f", input: "raw secret payload" }, { dir, now: new Date("2026-03-02T00:00:00Z"), redact: () => { throw new Error("boom"); } });
    const s2 = readCalls(dir, "s2");
    expect(s2[0].input).not.toContain("bob@example.com");
    expect(s2[0].input).not.toContain("supersecretvalue12345");
    expect(s2[1].input).toBe("[redaction failed]");
    const tzCalls = [{ t: "2026-01-01T10:00:00+02:00", fn: "f", by: "model", input: "tz", modelResult: 1 }];
    expect(cases(tzCalls, "f", "2026-01-01T09:00:00.000Z")).toEqual([]);
    const CLI = join(import.meta.dir, "../../../skills/fail-improve-loop/scripts/fallback-log.mjs");
    const dryPrune = spawnSync("node", [CLI, "prune", "--skill", "s2", "--before", "2026-03-01T12:00:00Z", "--dry-run", "--dir", dir], { encoding: "utf8" });
    expect(dryPrune.status).toBe(0);
    expect(JSON.parse(dryPrune.stdout)).toMatchObject({ dryRun: true, removed: 1, kept: 1 });
    expect(readCalls(dir, "s2").length).toBe(2);

    // Real prune preserves malformed JSON and undated lines verbatim
    const { appendFileSync, readFileSync: rf } = await import("node:fs");
    appendFileSync(join(dir, "s2", "calls.jsonl"), "not-json-line\n" + JSON.stringify({ fn: "f", by: "model", input: "no-date" }) + "\n");
    const pruned = spawnSync("node", [CLI, "prune", "--skill", "s2", "--before", "2026-03-01T12:00:00Z", "--dir", dir], { encoding: "utf8" });
    expect(pruned.status).toBe(0);
    expect(JSON.parse(pruned.stdout)).toMatchObject({ removed: 1, kept: 3, malformed: 1, undated: 1 });
    const rawAfter = rf(join(dir, "s2", "calls.jsonl"), "utf8");
    expect(rawAfter).toContain("not-json-line");
    expect(rawAfter).toContain("no-date");

    // CLI append exits non-zero when the log destination is unwritable
    const badAppend = spawnSync("node", [CLI, "append", "--dir", "/dev/null/unwritable", "--skill", "s2", "--record", JSON.stringify({ fn: "f", by: "code" })], { encoding: "utf8" });
    expect(badAppend.status).toBe(2);
  });
});
