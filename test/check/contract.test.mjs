import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { tree, check, CONTRACT } from "./_import.mjs";

test("a valid pre-release contract passes a development run", () => {
  expect(check(tree({ "gskills.json": CONTRACT }), { only: ["contract"] }).findings).toEqual([]);
});

test("a release run fails while the GBrain floor is a pre-release", () => {
  const f = check(tree({ "gskills.json": CONTRACT }), { only: ["contract"], release: true }).findings;
  expect(f.length).toBe(1);
  expect(f[0].message).toContain("release builds need a stable GBrain floor");
});

test("a release run passes once the floor is stable", () => {
  const stable = CONTRACT.replace('"pre-release"', '"stable"');
  expect(check(tree({ "gskills.json": stable }), { only: ["contract"], release: true }).findings).toEqual([]);
});

test("this repository's own GBrain floor is a stable release", () => {
  const own = readFileSync(new URL("../../gskills.json", import.meta.url), "utf8");
  expect(check(tree({ "gskills.json": own }), { only: ["contract"], release: true }).findings).toEqual([]);
});

test("a missing or malformed contract fails", () => {
  expect(check(tree({ "README.md": "hi\n" }), { only: ["contract"] }).findings[0].message).toContain("missing");
  const bad = JSON.stringify({ name: "gskills", requires: { gbrain: { version: "latest", tag: "v1", channel: "nightly", includes: ["#1"], floor: "" } } });
  expect(check(tree({ "gskills.json": bad }), { only: ["contract"] }).findings.length).toBe(5);
});
