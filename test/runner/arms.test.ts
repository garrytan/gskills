import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copiesOf, frontmatterName, loadedCopy, loadoutFor, treeSha256 } from "../../runner/src/arms.ts";
import { runnerNames, splitArgs } from "../../runner/src/cli.ts";

const o = { skill: "tidy-notes", host: "claude" as const, gbrain: "v0.60.766.0", gskills: "abc", seed: "/seed" };

describe("loadouts", () => {
  test("each arm installs what its name says", () => {
    expect(loadoutFor("untouched", o)).toMatchObject({ gskills: null, sets: [], remove: [], mask: [], told: null });
    expect(loadoutFor("full", o)).toMatchObject({ gskills: "abc", sets: ["default"], remove: [], mask: [] });
    expect(loadoutFor("told", o)).toMatchObject({ told: "tidy-notes", remove: [], mask: [] });
    expect(loadoutFor("told", { ...o, edited: "/e" })).toMatchObject({ told: "tidy-notes", mask: ["tidy-notes"] });
    expect(loadoutFor("target-absent", o)).toMatchObject({ remove: ["tidy-notes"], mask: ["tidy-notes"] });
    expect(loadoutFor("unmasked", o)).toMatchObject({ remove: ["tidy-notes"], mask: [] });
    expect(() => loadoutFor("edited", o)).toThrow(/--edited/);
    expect(loadoutFor("edited", { ...o, edited: "/e" }).replace).toEqual({ skill: "tidy-notes", dir: "/e" });
  });

  test("the edited arm masks GBrain's own copy, so the original cannot stand in for the edit", () => {
    expect(loadoutFor("edited", { ...o, edited: "/e" })).toMatchObject({ remove: [], mask: ["tidy-notes"], replace: { skill: "tidy-notes", dir: "/e" } });
    expect(loadoutFor("full", { ...o, edited: "/e" }).mask).toEqual(["tidy-notes"]);
    expect(loadoutFor("full", o).mask).toEqual([]);
  });

  test("--mask-gbrain masks GBrain's own copy in full and told without an edited arm, for a skill new to gskills", () => {
    const m = { ...o, maskGbrain: true };
    expect(loadoutFor("full", m)).toMatchObject({ gskills: "abc", sets: ["default"], remove: [], mask: ["tidy-notes"], replace: null });
    expect(loadoutFor("told", m)).toMatchObject({ told: "tidy-notes", mask: ["tidy-notes"] });
    expect(loadoutFor("target-absent", m)).toMatchObject({ remove: ["tidy-notes"], mask: ["tidy-notes"] });
    expect(loadoutFor("untouched", m)).toMatchObject({ gskills: null, mask: [] });
    expect(loadoutFor("unmasked", m)).toMatchObject({ remove: ["tidy-notes"], mask: [] });
    expect(loadoutFor("full", { ...o, maskGbrain: false }).mask).toEqual([]);
  });

  test("the runner's names: full is before, edited or target-absent is after, untouched is none", () => {
    expect(runnerNames(["untouched", "full", "told", "target-absent"])).toEqual({ before: "full", after: "target-absent", none: "untouched", told: "told" });
    expect(runnerNames(["full", "edited", "target-absent", "unmasked"])).toEqual({ before: "full", after: "edited", absent: "target-absent", unmasked: "unmasked" });
  });
});

describe("arguments", () => {
  const git = (args: string[]) => (args.includes("nope^{commit}") ? "" : "0123456789abcdef0123456789abcdef01234567");
  test("our flags are split from the runner's", () => {
    const r = splitArgs(["--skill", "tidy-notes", "--host", "codex", "--model", "gpt-6.2-sol", "--arms", "full,target-absent"], git);
    if (typeof r === "string") throw new Error(r);
    expect(r.arms).toMatchObject({ skill: "tidy-notes", host: "codex", arms: ["full", "target-absent"], gskills: "0123456789abcdef0123456789abcdef01234567" });
    expect(r.rest).toEqual(["--host", "codex", "--model", "gpt-6.2-sol"]);
    expect(r.arms.maskGbrain).toBe(false);
    const masked = splitArgs(["--skill", "tidy-notes", "--host", "codex", "--mask-gbrain", "--model", "gpt-6.2-sol"], git);
    if (typeof masked === "string") throw new Error(masked);
    expect(masked.arms.maskGbrain).toBe(true);
    expect(masked.rest).toEqual(["--host", "codex", "--model", "gpt-6.2-sol"]);
  });

  test("a call without a before and an after arm, or with a bad commit, is refused", () => {
    expect(splitArgs(["--skill", "x", "--host", "claude", "--arms", "untouched,told,target-absent"], git)).toContain("needs full");
    expect(splitArgs(["--skill", "x", "--host", "claude", "--arms", "full,told"], git)).toContain("edited or target-absent");
    expect(splitArgs(["--skill", "x", "--host", "claude", "--arms", "full,edited"], git)).toContain("--edited");
    expect(splitArgs(["--skill", "x", "--host", "claude", "--gskills", "nope"], git)).toContain("not a commit");
    expect(splitArgs(["--skill", "x", "--host", "claude", "--arms", "full,placebo"], git)).toContain("unknown arm placebo");
    for (const bad of ["../..", "Tidy", "a b", "-x"]) expect(splitArgs(["--skill", bad, "--host", "claude"], git)).toContain("skill folder name");
  });

  test("custody mode's flags and --plan-json stay with gskills-eval, and custody takes all three of its flags or none", () => {
    const root = mkdtempSync(join(tmpdir(), "gskills-custody-"));
    writeFileSync(join(root, "max-sends.json"), JSON.stringify({ "gpt-6.2-sol": { t1: 4 } }));
    const call = ["--skill", "tidy-notes", "--host", "codex", "--model", "gpt-6.2-sol", "--dry-run"];
    const r = splitArgs([...call, "--custody", root, "--max-sends", join(root, "max-sends.json"), "--budget=12.5", "--plan-json"], git);
    if (typeof r === "string") throw new Error(r);
    expect(r.rest).toEqual(["--host", "codex", "--model", "gpt-6.2-sol", "--dry-run"]);
    expect(r).toMatchObject({ custody: { maxSends: { "gpt-6.2-sol": { t1: 4 } }, budgetUsd: 12.5 }, planJson: true });
    expect(splitArgs(call, git)).toMatchObject({ custody: null, planJson: false });
    expect(splitArgs([...call, "--custody", root, "--budget", "5"], git)).toContain("--max-sends");
    expect(splitArgs([...call, "--budget", "5"], git)).toContain("--custody");
  });
});

describe("copies", () => {
  test("every copy under a home is found, and the host's own copy is the one it loads", () => {
    const home = mkdtempSync(join(tmpdir(), "gskills-home-"));
    const put = (rel: string, name: string) => (mkdirSync(join(home, rel), { recursive: true }), writeFileSync(join(home, rel, "SKILL.md"), "---\nname: " + name + "\n---\n"));
    put(".bun/install/global/node_modules/gbrain/skills/tidy-notes", "tidy-notes");
    put(".claude/plugins/cache/gsk-local/gsk/1/skills/tidy-notes", "tidy-notes");
    put(".gskills/skills/renamed", "tidy-notes");
    put(".gskills/skills/other", "other");
    const copies = copiesOf(home, "tidy-notes");
    expect(copies.map((c) => c.dir)).toEqual([".bun/install/global/node_modules/gbrain/skills/tidy-notes", ".claude/plugins/cache/gsk-local/gsk/1/skills/tidy-notes", ".gskills/skills/renamed"]);
    expect(loadedCopy("claude", copies)!.dir).toBe(".claude/plugins/cache/gsk-local/gsk/1/skills/tidy-notes");
    expect(loadedCopy("codex", copies)!.dir).toBe(".gskills/skills/renamed");
    expect(loadedCopy("codex", copies.slice(0, 1))!.dir).toContain("/gbrain/skills/");
    const before = treeSha256(home);
    writeFileSync(join(home, ".gskills/skills/other/SKILL.md"), "changed");
    expect(treeSha256(home)).not.toBe(before);
  });

  test("front matter names are read with or without quotes", () => {
    expect(frontmatterName("---\nname: \"tidy-notes\"\n---\n")).toBe("tidy-notes");
    expect(frontmatterName("no front matter")).toBeNull();
  });
});
