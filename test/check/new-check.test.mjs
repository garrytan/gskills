import { expect, test } from "bun:test";
import { check, CONTRACT, tree } from "./_import.mjs";
import { EARLIER_CHECKS, HARMS, RULES } from "../../tools/check/run.mjs";

const root = tree({ "gskills.json": CONTRACT, "README.md": "# Demo\n" });
const rule = (extra = {}, id = "made-up") => ({ id, description: "a made-up check", run: () => [{ rule: id, path: "README.md", line: 1, message: "a made-up problem" }], ...extra });
const counts = (r) => { const res = check(root, { rules: [r] }); return [res.findings.length, res.warnings.filter((w) => w.advisory).length]; };

test("a new check only warns until it names the permanent harm it prevents", () => {
  expect(counts(rule())).toEqual([0, 1]);
  for (const prevents of HARMS) expect(counts(rule({ prevents }))).toEqual([1, 0]);
});

test("a harm that isn't on the list stops the run, so a typo can't turn a safety check into a warning", () => {
  for (const prevents of ["style", "Data loss or corruption", "", null]) expect(() => check(root, { rules: [rule({ prevents })] })).toThrow(/unknown harm/);
});

test("a check that crashes stops the run, whether or not it names a harm", () => {
  const run = () => { throw new Error("made-up crash"); };
  for (const extra of [{ run }, { run, prevents: "security" }]) expect(() => check(root, { rules: [rule(extra)] })).toThrow("made-up crash");
});

test("the 27 earlier checks still block without naming a harm, and every later check is held to the rule", () => {
  expect(EARLIER_CHECKS.size).toBe(27);
  expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
  for (const id of EARLIER_CHECKS) {
    expect(RULES.some((r) => r.id === id)).toBe(true);
    expect(counts(rule({}, id))).toEqual([1, 0]);
  }
});
