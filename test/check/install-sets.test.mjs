import { test, expect } from "bun:test";
import { run, skill } from "./_import.mjs";

const sets = (obj) => JSON.stringify({ schema_version: 1, sets: obj });
const LEVELS = JSON.stringify({ levels: { "1": { pin_classes: ["always-on"] }, "2": { pin_classes: ["always-on"] } } });
const messages = (f) => f.map((x) => x.message);

test("every skill in exactly one set passes", () => {
  const f = run({ "skills/a/SKILL.md": skill("a"), "skills/b/SKILL.md": skill("b"), "sets.json": sets({ default: { description: "Every install.", skills: ["a"] }, extra: { description: "Added on purpose.", skills: ["b"] } }) }, "install-sets");
  expect(f).toEqual([]);
});

test("a tree with skills and no sets.json fails; a tree with no skills needs none", () => {
  expect(messages(run({ "skills/a/SKILL.md": skill("a") }, "install-sets"))).toEqual(["sets.json is missing; every folder under skills/ must be in exactly one set"]);
  expect(run({ "README.md": "# x\n" }, "install-sets")).toEqual([]);
});

test("a skill in no set, in two sets, or a set naming a missing skill fails", () => {
  const f = run({
    "skills/a/SKILL.md": skill("a"), "skills/b/SKILL.md": skill("b"), "skills/c/SKILL.md": skill("c"),
    "sets.json": sets({ default: { description: "Every install.", skills: ["a", "b"] }, extra: { description: "Added on purpose.", skills: ["b", "ghost"] } }),
  }, "install-sets");
  expect(messages(f).sort()).toEqual(["set extra names a skill that does not exist: ghost", "skill b is in more than one set: default, extra", "skill c is in no set"]);
  expect(f.every((x) => x.path === "sets.json")).toBe(true);
});

test("a set needs a default set, a one-line description and a plain name", () => {
  expect(messages(run({ "skills/a/SKILL.md": skill("a"), "sets.json": sets({ extra: { description: "x", skills: ["a"] } }) }, "install-sets"))).toEqual(['"sets" must be an object with a "default" set']);
  const f = run({ "skills/a/SKILL.md": skill("a"), "sets.json": sets({ default: { description: "Every install.", skills: ["a"] }, "Bad Name": { description: "", skills: [] } }) }, "install-sets");
  expect(messages(f).sort()).toEqual(['set Bad Name needs a one-line description', 'set name "Bad Name" must be lowercase letters, digits and dashes']);
});

test("a skill levels.json pins, or a skill copied from GBrain, must stay in the default set", () => {
  const files = {
    "levels.json": LEVELS,
    "coverage/gbrain-skills.json": JSON.stringify({ skills: { copied: { disposition: "move" }, kept: { disposition: "keep" } } }),
    "skills/base/SKILL.md": skill("base"),
    "skills/pinned/SKILL.md": skill("pinned", "proactive: always-on\n"),
    "skills/asked/SKILL.md": skill("asked", "proactive: on-request\n"),
    "skills/copied/SKILL.md": skill("copied"),
    "sets.json": sets({ default: { description: "Every install.", skills: ["base"] }, extra: { description: "Added on purpose.", skills: ["pinned", "asked", "copied"] } }),
  };
  expect(messages(run(files, "install-sets")).sort()).toEqual(["skill copied is copied from GBrain and must be in the default set", "skill pinned is pinned by levels.json (class always-on) and must be in the default set"]);
});

test("a set may hold skills copied from GBrain when it says so, and without_gbrain names each existing skill once and never moves a pinned one out", () => {
  const files = {
    "levels.json": LEVELS,
    "coverage/gbrain-skills.json": JSON.stringify({ skills: { copied: { disposition: "move" } } }),
    "skills/pinned/SKILL.md": skill("pinned", "proactive: always-on\n"),
    "skills/copied/SKILL.md": skill("copied"),
    "skills/plain/SKILL.md": skill("plain"),
  };
  const at = (base, extra) => messages(run({ ...files, "sets.json": sets({ default: { description: "Every install.", skills: ["pinned"], ...base }, extra: { description: "Added on purpose.", skills: ["copied", "plain"], holds_gbrain_copies: true, ...extra } }) }, "install-sets")).sort();
  expect(at({ without_gbrain: ["plain"] }, {})).toEqual([]);
  expect(at({}, { holds_gbrain_copies: false })).toEqual(["skill copied is copied from GBrain and must be in the default set"]);
  expect(at({ without_gbrain: ["plain", "ghost"] }, { without_gbrain: ["plain", "pinned"] })).toEqual([
    "set default names a skill that does not exist: ghost",
    "skill pinned is pinned by levels.json (class always-on) and must be in the default set",
    "skill plain is in more than one without_gbrain list: default, extra",
  ]);
});

test("the repository's own sets.json passes", async () => {
  const { check } = await import("../../tools/check/run.mjs");
  const root = new URL("../..", import.meta.url).pathname;
  expect(check(root, { only: ["install-sets"] }).findings).toEqual([]);
});
