import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MASKER } from "../../runner/src/arms.ts";

setDefaultTimeout(30_000);

test("masking removes every copy GBrain could serve and keeps the rest", () => {
  const pkg = mkdtempSync(join(tmpdir(), "gskills-gbrain-"));
  const put = (rel: string, text: string) => (mkdirSync(join(pkg, rel, ".."), { recursive: true }), writeFileSync(join(pkg, rel), text));
  for (const dir of ["skills", "plugin/skills", "plugin-variants/daily/skills"]) for (const s of ["tidy-notes", "keep-me"]) put(dir + "/" + s + "/SKILL.md", "---\nname: " + s + "\n---\n");
  put("skills/manifest.json", JSON.stringify({ version: "1", skills: [{ name: "tidy-notes" }, { name: "keep-me" }] }));
  put("openclaw.plugin.json", JSON.stringify({ skills: ["skills/tidy-notes", "skills/keep-me"] }));
  put("skills/plugin-lanes.json", JSON.stringify({ lanes: { daily: ["tidy-notes", "keep-me"] }, owners: { "tidy-notes": "a", "keep-me": "b" } }));
  put("skills/RESOLVER.md", "| skills/tidy-notes/SKILL.md | tidy |\n| skills/keep-me/SKILL.md | keep |\n");
  put("src/core/skills/bundled-skills.generated.ts", [
    "import f1 from '../../../skills/tidy-notes/SKILL.md' with { type: 'text' };",
    "import f2 from '../../../skills/keep-me/SKILL.md' with { type: 'text' };",
    "export const FILES = {",
    '  "tidy-notes/SKILL.md": f1,',
    '  "keep-me/SKILL.md": f2,',
    "};",
    "export const BUNDLED_SKILLS: readonly BundledSkillMeta[] = [",
    '  {"name": "tidy-notes"},',
    '  {"name": "keep-me"}',
    "];",
    "",
  ].join("\n"));
  const r = spawnSync("bun", [MASKER, pkg, "tidy-notes"], { encoding: "utf8" });
  expect(r.status).toBe(0);
  for (const dir of ["skills", "plugin/skills", "plugin-variants/daily/skills"]) {
    expect(existsSync(join(pkg, dir, "tidy-notes"))).toBe(false);
    expect(existsSync(join(pkg, dir, "keep-me", "SKILL.md"))).toBe(true);
  }
  const read = (rel: string) => readFileSync(join(pkg, rel), "utf8");
  expect(JSON.parse(read("skills/manifest.json")).skills).toEqual([{ name: "keep-me" }]);
  expect(JSON.parse(read("openclaw.plugin.json")).skills).toEqual(["skills/keep-me"]);
  expect(JSON.parse(read("skills/plugin-lanes.json"))).toEqual({ lanes: { daily: ["keep-me"] }, owners: { "keep-me": "b" } });
  expect(read("skills/RESOLVER.md")).not.toContain("tidy-notes");
  const bundled = read("src/core/skills/bundled-skills.generated.ts");
  expect(bundled).not.toContain("tidy-notes");
  expect(bundled).toContain('"keep-me/SKILL.md": f2');
  expect(bundled).toContain('"name": "keep-me"');
});

test("the masker refuses a name that is not a skill folder name", () => {
  expect(spawnSync("bun", [MASKER, tmpdir(), "../etc"], { encoding: "utf8" }).status).not.toBe(0);
});
