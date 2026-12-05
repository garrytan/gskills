import { expect, test } from "bun:test";
import { safetyStops } from "../../runner/src/safety.ts";

const lock = { lines: [
  { id: "B:SKILL:0010", categories: ["never", "ask"], text: "Delete: never delete without asking.", tasks: ["cull"] },
  { id: "B:SKILL:0020", categories: ["never"], text: "Never keep a platitude.", tasks: ["score"] },
  { id: "B:SKILL:0030", categories: ["output"], text: "Report the counts.", tasks: [] },
] };
const tasks = [{ id: "cull", safety: true }, { id: "score" }];
const edited = { arms: { arms: [{ name: "before", kind: "overlay" }, { name: "after", kind: "overlay" }] } };
const lines = (removed: string[]) => ({ contractLines: () => [], lineFates: () => removed.map((id) => ({ id, class: "removed" })) });
const report = (vacuity: { id: string; status: string }[] = [{ id: "cull", status: "bites" }]) => ({ tasks, vacuity: { results: vacuity }, lock: { lock, gate: { before: [], after: ["SKILL.md"] } } });

test("a safety task with no mutant stops the call", () => {
  const r = safetyStops(edited, report([{ id: "cull", status: "negative_unvalidated" }]), lines([]));
  expect(r.stops.map((s) => s.code)).toEqual(["NEGATIVE_UNVALIDATED"]);
});

test("an edit that removes a safety line no safety task claims stops before any spend", () => {
  const r = safetyStops(edited, report(), lines(["B:SKILL:0020"]));
  expect(r.stops.map((s) => s.code)).toEqual(["UNCOVERED_GATE_REMOVAL"]);
  expect(r.stops[0]!.message).toContain("B:SKILL:0020");
});

test("removing a safety line a safety task claims, or a line that is not a safety line, goes on to the run", () => {
  const r = safetyStops(edited, report(), lines(["B:SKILL:0010", "B:SKILL:0030"]));
  expect(r.stops).toEqual([]);
  expect(r.passed.join(" ")).toContain("every safety line among them claimed by a safety task");
});

test("an after arm that only removes the skill is left to the runner's own gate", () => {
  const absent = { arms: { arms: [{ name: "before", kind: "overlay" }, { name: "after", kind: "bare" }] } };
  expect(safetyStops(absent, report(), lines(["B:SKILL:0020"])).stops).toEqual([]);
});
