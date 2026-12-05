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
    expect(main(["--today", "2026-03-10"], { run: () => ({ code: 127, out: "" }), write: (s) => out.push(s) })).toBe(1);
    expect(JSON.parse(out[0]).problem).toBe("GBrain is not installed");
    expect(main(["--today", "March 10"], { run: () => ({ code: 0, out: PAGE }), write: (s) => out.push(s) })).toBe(2);
  });
});
