import { test, expect } from "bun:test";
import { run, seed } from "./_import.mjs";

test("owner-specific phrasing fires", () => {
  const f = run({ "skills/demo/SKILL.md": seed("Remind my wi", "fe") + " about dinner.\nCheck " + seed("Garry", "'s") + " calendar.\n" }, "owner-phrasing");
  expect(f.map((x) => x.line)).toEqual([1, 2]);
});

test("text written for any user, and the sanctioned source line, pass", () => {
  expect(run({ "skills/demo/SKILL.md": "Remind the user about dinner.\nAdapted from " + seed("Garry", " Tan's personal AI agent") + ".\n" }, "owner-phrasing")).toEqual([]);
});

test("a dated incident story fires", () => {
  const f = run({ "skills/demo/SKILL.md": "On " + seed("2026-03", "-14 the sync wi", "ped the notes folder.\n") }, "dated-incident");
  expect(f.length).toBe(1);
});

test("a rule without a story, and a changelog, pass", () => {
  expect(run({ "skills/demo/SKILL.md": "Back up the notes folder before a sync.\nRuns every Monday.\n", "CHANGELOG.md": "## " + seed("2026-03", "-14\n- Fixed a crash") + " in sync.\n" }, "dated-incident")).toEqual([]);
});

test("owner phrasing in a bench request row is skipped, and still fires in a skill", () => {
  const line = seed("Remind my wi", "fe") + " about dinner.\n";
  const f = run({ "bench/rows/demo.jsonl": line, "skills/demo/SKILL.md": line }, "owner-phrasing");
  expect(f.map((x) => x.path)).toEqual(["skills/demo/SKILL.md"]);
});

test("a dated incident in a bench request row is skipped, and still fires in a skill", () => {
  const line = "On " + seed("2026-03", "-14 the sync wi", "ped the notes folder.\n");
  const f = run({ "bench/rows/demo.jsonl": line, "skills/demo/SKILL.md": line }, "dated-incident");
  expect(f.map((x) => x.path)).toEqual(["skills/demo/SKILL.md"]);
});
