import { describe, expect, test } from "bun:test";
import { audit, parseTasks, main } from "../../../skills/task-hygiene/scripts/audit.mjs";

const PAGE = `---
type: tasks
---
# Tasks

## P0 — Urgent
- [ ] <!-- id: t-20260301-01 --> Send the signed lease back (due: 2026-03-05)

## P1 — Today
- [ ] <!-- id: t-20260309-01 --> Book the venue for the spring meetup

## P2 — This Week
- [ ] <!-- id: t-20260305-02 --> Book the venue for the spring meetup (due: 2026-03-20)
- [ ] Review the draft budget

## P3 — Backlog
- [ ] <!-- id: t-20260101-01 --> Learn the new bookkeeping tool

## Deferred
- [ ] <!-- id: t-20260201-03 --> Repaint the shed (deferred until: 2026-03-01; reason: weather)

## Completed
- [x] <!-- id: t-20260302-01 --> Pay the water bill (completed: 2026-03-03)
- [x] <!-- id: t-20260301-01 --> Call the plumber
`;

describe("task-hygiene audit", () => {
  test("parses ids, sections, dates and line numbers", () => {
    const t = parseTasks(PAGE);
    expect(t).toHaveLength(8);
    expect(t[0]).toMatchObject({ line: 7, id: "t-20260301-01", priority: "P0", done: false, due: "2026-03-05", created: "2026-03-01", text: "Send the signed lease back (due: 2026-03-05)" });
    expect(t[4]).toMatchObject({ priority: "P3", created: "2026-01-01" });
    expect(t[5]).toMatchObject({ section: "Deferred", deferred_until: "2026-03-01" });
  });

  test("flags what needs a look and nothing else", () => {
    const r = audit(PAGE, { today: "2026-03-10" });
    expect(r.counts).toEqual({ open: 6, done: 2, by_priority: { P0: 1, P1: 1, P2: 2, P3: 1 } });
    expect(r.flags.map((f) => [f.line, f.reason])).toEqual([
      [7, "overdue by 5 days"],
      [7, "P0 task added 9 days ago"],
      [13, "duplicate of line 10"],
      [14, "has no id"],
      [17, "backlog task added 68 days ago"],
      [20, "deferral ended 2026-03-01"],
      [24, "done with no completion date"],
      [24, "id also used on line 7"],
    ]);
  });

  test("reads ops/tasks from GBrain by default and never writes", () => {
    const calls = [];
    const out = [];
    const run = (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, out: PAGE }; };
    expect(main(["--today", "2026-03-10"], { run, write: (s) => out.push(s) })).toBe(0);
    expect(calls).toEqual([["gbrain", "get", "ops/tasks"]]);
    expect(JSON.parse(out[0]).ok).toBe(true);
  });

  test("a missing page or GBrain is a clear problem, and bad dates are refused", () => {
    const out = [];
    const err = [];
    expect(main(["--today", "2026-03-10"], { run: () => ({ code: 127, out: "" }), write: (s) => out.push(s), writeErr: (s) => err.push(s) })).toBe(4);
    expect(JSON.parse(out[0]).problem).toBe("GBrain is not installed");
    expect(err[0]).toContain("gbrain connect");
    expect(main(["--today", "March 10"], { run: () => ({ code: 0, out: PAGE }), write: (s) => out.push(s) })).toBe(2);
  });
});

describe("task-hygiene CLI validation, deferred handling, and completed-task IDs", () => {
  test("rejects missing --file value, supports --stdin, skips overdue on actively deferred tasks, and flags missing IDs on completed tasks", () => {
    const out = [];
    let calledBrain = false;
    const run = () => { calledBrain = true; return { code: 0, out: PAGE }; };
    expect(main(["--file"], { run, write: (s) => out.push(s) })).toBe(2);
    expect(calledBrain).toBe(false);

    const md = [
      "---",
      "type: tasks",
      "---",
      "## Deferred",
      "- [ ] <!-- id: t-20260301-09 --> Future deferred task (due: 2026-03-01) (deferred until: 2026-04-01; reason: waiting)",
      "## Completed",
      "- [x] Completed without id (completed: 2026-03-05)",
    ].join("\n");
    const r = audit(md, { today: "2026-03-10" });
    expect(r.flags.some((f) => f.reason.includes("overdue"))).toBe(false);
    expect(r.flags.some((f) => f.reason === "has no id" && f.text.includes("Completed without id"))).toBe(true);
    expect(r.open[0].deferred).toBe(true);

    const stdinOut = [];
    expect(main(["--stdin", "--today", "2026-03-10"], { readStdin: () => md, write: (s) => stdinOut.push(s) })).toBe(0);
    expect(JSON.parse(stdinOut[0]).source).toBe("stdin");
  });

  test("handles Unicode dedupe, real calendar validation, fenced blocks, Completed unchecked tasks, resume-on deferral date, and --source-label", () => {
    expect(main(["--stdin", "--today", "2026-02-31"], { readStdin: () => "", write: () => {} })).toBe(2);
    const md = [
      "## P1 — Today",
      "- [ ] <!-- id: t-20260309-01 --> 2026年の予算を確認する",
      "- [ ] <!-- id: t-20260309-02 --> 2026年の旅行を予約する",
      "```md",
      "- [ ] example checkbox inside fence",
      "```",
      "## Deferred",
      "- [ ] <!-- id: t-20260301-03 --> Resume today task (deferred until: 2026-03-10; reason: wait)",
      "## Completed",
      "- [ ] <!-- id: t-20260301-04 --> Left unchecked under completed",
    ].join("\n");
    const r = audit(md, { today: "2026-03-10" });
    expect(r.flags.some((f) => f.reason.includes("duplicate"))).toBe(false);
    expect(r.open.some((t) => t.text.includes("example checkbox"))).toBe(false);
    expect(r.flags.some((f) => f.reason === "deferral ended 2026-03-10")).toBe(true);
    expect(r.open.find((t) => t.id === "t-20260301-03")?.deferred).toBeUndefined();
    expect(r.flags.some((f) => f.reason === "unchecked task under Completed")).toBe(true);

    const out = [];
    expect(main(["--stdin", "--source-label", "ops/tasks", "--today", "2026-03-10"], { readStdin: () => md, write: (s) => out.push(s) })).toBe(0);
    expect(JSON.parse(out[0]).source).toBe("ops/tasks");
  });
});

describe("task-hygiene Loop 3 regression guards", () => {
  test("captures full invalid deferred fields, preserves parenthetical disambiguators in dedupe, tracks fence length, handles ####/+ /1. lists, emits immutable provenance, and distinguishes gbrain stderr errors", () => {
    const md = [
      "## P1 — Today",
      "#### Sub-group",
      "+ [ ] <!-- id: t-20260309-01 --> File quarterly report (Q1)",
      "1. [ ] <!-- id: t-20260309-02 --> File quarterly report (Q2)",
      "````md",
      "```",
      "- [ ] still inside 4-backtick fence",
      "````",
      "## Deferred",
      "- [ ] <!-- id: t-20260301-05 --> Call accountant (due: 2026-03-05) (deferred until: next quarter)",
    ].join("\n");
    const r = audit(md, { today: "2026-03-10" });
    // (Q1) and (Q2) are distinct tasks, not duplicates
    expect(r.flags.some((f) => f.reason.includes("duplicate"))).toBe(false);
    // 4-backtick fence not prematurely closed by 3-backtick inner line
    expect(r.open.some((t) => t.text.includes("still inside 4-backtick fence"))).toBe(false);
    // #### subheading and + / 1. list markers parsed
    expect(r.open.filter((t) => t.priority === "P1")).toHaveLength(2);
    // Invalid deferred_until value captured and flagged; NOT silently exempt from overdue
    const defTask = r.open.find((t) => t.id === "t-20260301-05");
    expect(defTask?.deferred).toBeUndefined();
    expect(r.flags.some((f) => f.id === "t-20260301-05" && f.reason.includes("invalid deferred date"))).toBe(true);
    expect(r.flags.some((f) => f.id === "t-20260301-05" && f.reason.includes("overdue"))).toBe(true);

    // Immutable source_kind / source_locator provenance independent of --source-label
    const out = [];
    expect(main(["--stdin", "--source-label", "ops/tasks", "--today", "2026-03-10"], { readStdin: () => md, write: (s) => out.push(s) })).toBe(0);
    const parsed = JSON.parse(out[0]);
    expect(parsed.source_kind).toBe("stdin");
    expect(parsed.source_locator).toBe("stdin");
    expect(parsed.source).toBe("ops/tasks");

    // Auth/network error stderr on gbrain get is distinguished from "not found" and normalized to exit 4
    const errOut = [];
    const errStderr = [];
    expect(main(["--today", "2026-03-10"], { run: () => ({ code: 1, out: "", err: "Error: 401 unauthorized token" }), write: (s) => errOut.push(s), writeErr: (s) => errStderr.push(s) })).toBe(4);
    expect(JSON.parse(errOut[0]).problem).toContain("401 unauthorized");
    expect(errStderr[0]).toContain("authentication failed");
  });
});
