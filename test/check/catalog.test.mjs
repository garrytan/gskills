import { test, expect } from "bun:test";
import { run, skill } from "./_import.mjs";
import { renderCatalog } from "../../tools/catalog/build.mjs";

const LEVELS = JSON.stringify({
  classes: { "always-on": { min_level: 1 }, event: {}, "session-start": { min_level: 2 }, "on-request": { min_level: 0 } },
  levels: {
    "0": { name: "quiet", pin_classes: [], session_start_classes: [] },
    "1": { name: "assist", pin_classes: ["always-on"], session_start_classes: [] },
    "2": { name: "proactive", pin_classes: ["always-on"], session_start_classes: ["session-start"] },
    "3": { name: "chief of staff", pin_classes: ["always-on"], session_start_classes: ["session-start"] },
  },
});
const SETS = JSON.stringify({ sets: { default: { description: "Every install.", skills: ["clock", "brief", "late", "audit"] }, extra: { description: "Added on purpose.", skills: ["ask"] } } });
const FILES = {
  "levels.json": LEVELS,
  "sets.json": SETS,
  "skills/clock/SKILL.md": skill("clock", "proactive: always-on\n"),
  "skills/brief/SKILL.md": skill("brief", "proactive: session-start\n"),
  "skills/late/SKILL.md": skill("late", "proactive: session-start\nlevel: 3\n"),
  "skills/audit/SKILL.md": skill("audit", "proactive: event\n"),
  "skills/ask/SKILL.md": skill("ask"),
};
const render = (files) => renderCatalog({ files: Object.keys(files), text: (rel) => files[rel] ?? null });
const line = (md, name) => md.split("\n").find((l) => l.startsWith("| [" + name + "]"));

test("each skill gets one line with its set and when it acts unasked, from levels.json", () => {
  const md = render(FILES);
  expect(md).toContain("gskills has 5 skills: 4 in the default set for installations with GBrain, and 1 in 1 optional sets");
  expect(line(md, "clock")).toBe("| [clock](../skills/clock/SKILL.md) | default | Says hello to the user in a friendly way. | every turn, level 1 (assist) and up |");
  expect(line(md, "brief")).toEndWith("| at session start, level 2 (proactive) and up |");
  expect(line(md, "late")).toEndWith("| at session start, level 3 (chief of staff) |");
  expect(line(md, "audit")).toEndWith("| on a matching input, any level |");
  expect(line(md, "ask")).toBe("| [ask](../skills/ask/SKILL.md) | extra | Says hello to the user in a friendly way. | no |");
  expect(md.indexOf("[ask]")).toBeGreaterThan(md.indexOf("[late]"));
});

test("only the first sentence of a description is kept, with table characters escaped", () => {
  const files = { ...FILES, "skills/ask/SKILL.md": "---\nname: ask\ndescription: |\n  Turns a | b into <c>. Then does more.\n---\n" };
  expect(line(render(files), "ask")).toContain("| Turns a \\| b into &lt;c&gt;. |");
});

test("a missing or stale catalog fails the check, and the generated one passes", () => {
  expect(run(FILES, "catalog").map((f) => f.message)).toEqual(["docs/catalog.md is missing; run: node tools/catalog/build.mjs"]);
  const good = render(FILES);
  expect(run({ ...FILES, "docs/catalog.md": good }, "catalog")).toEqual([]);
  const stale = good.replace("level 3 (chief of staff)", "level 2");
  const f = run({ ...FILES, "docs/catalog.md": stale }, "catalog");
  expect(f).toHaveLength(1);
  expect(f[0].line).toBe(stale.split("\n").findIndex((l) => l.startsWith("| [late]")) + 1);
});

test("a second row, a hidden row or a changed heading that hides when a skill acts unasked blocks, and so does a wrong count", () => {
  const good = render(FILES), clock = line(good, "clock"), quiet = clock.replace(/\| [^|]+ \|$/, "| no |");
  for (const wrong of [
    good.replace(clock, quiet + "\n" + clock),
    good.replace(clock, quiet) + "\n<!--\n" + clock + "\n-->\n",
    good.replace("Acts unasked", "Only runs when asked"),
    good.replace("gskills has 5 skills", "gskills has 999 skills"),
  ]) {
    expect(wrong).not.toBe(good);
    expect(run({ ...FILES, "docs/catalog.md": wrong }, "catalog")).toHaveLength(1);
  }
});

test("a tree with no skills needs no catalog", () => {
  expect(run({ "README.md": "# x\n" }, "catalog")).toEqual([]);
});

test("the repository's own catalog matches its tree", async () => {
  const { check } = await import("../../tools/check/run.mjs");
  const root = new URL("../..", import.meta.url).pathname;
  expect(check(root, { only: ["catalog"] }).findings).toEqual([]);
});
