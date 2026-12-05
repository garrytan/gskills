import { test, expect } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { run, skill, tree } from "./_import.mjs";
import { findGbrain } from "../../tools/check/rules/frontmatter.mjs";

test("a well-formed skill passes", () => {
  expect(run({ "skills/say-hello/SKILL.md": skill("say-hello") }, "frontmatter")).toEqual([]);
});

test("bad frontmatter fires", () => {
  const f = run({
    "skills/no-fence/SKILL.md": "# no frontmatter\n",
    "skills/unclosed/SKILL.md": "---\nname: unclosed\n",
    "skills/wrong-name/SKILL.md": skill("other-name"),
    "skills/Bad_Name/SKILL.md": skill("Bad_Name"),
    "skills/short/SKILL.md": "---\nname: short\ndescription: hi\n---\n",
    "skills/dup-triggers/SKILL.md": "---\nname: dup-triggers\ndescription: Says hello to the user in a friendly way.\ntriggers:\n  - hello\n  - Hello\n---\n",
    "skills/bad-env/SKILL.md": skill("bad-env", "env:\n  - lower_case\n"),
    "skills/empty-folder/notes.txt": "no skill file here\n",
  }, "frontmatter");
  const msg = f.map((x) => x.path + " " + x.message).join("\n");
  expect(msg).toContain("skills/no-fence/SKILL.md the file does not start with a --- line");
  expect(msg).toContain("skills/unclosed/SKILL.md the frontmatter has no closing --- line");
  expect(msg).toContain("does not match its folder");
  expect(msg).toContain("lower-case words joined by hyphens");
  expect(msg).toContain("description of at least 20 characters");
  expect(msg).toContain("triggers has duplicates");
  expect(msg).toContain("env must be a list");
  expect(msg).toContain("skills/empty-folder skill folder has no SKILL.md");
});

test("a session-start skill must be owner-only", () => {
  const f = run({
    "skills/open-brief/SKILL.md": skill("open-brief", "proactive: session-start\n"),
    "skills/owner-brief/SKILL.md": skill("owner-brief", "proactive: session-start\naudience: owner\n"),
    "skills/odd-audience/SKILL.md": skill("odd-audience", "audience: everyone\n"),
  }, "frontmatter");
  expect(f.map((x) => x.path + " " + x.message).sort()).toEqual([
    "skills/odd-audience/SKILL.md audience must be owner when it is set",
    "skills/open-brief/SKILL.md a session-start skill reads the owner's own data, so it needs audience: owner",
  ]);
});

test("--require-gbrain fails when GBrain cannot be found", () => {
  const f = run({ "skills/say-hello/SKILL.md": skill("say-hello") }, "frontmatter", { requireGbrain: true, gbrain: false });
  expect(f.some((x) => x.message.includes("no gbrain command was found"))).toBe(true);
});

const gbrain = findGbrain({});
test.skipIf(!gbrain)("GBrain's own frontmatter validator runs and fires on nested quotes", () => {
  const good = run({ "skills/say-hello/SKILL.md": skill("say-hello") }, "frontmatter", { requireGbrain: true });
  expect(good).toEqual([]);
  const bad = run({ "skills/say-hello/SKILL.md": "---\nname: say-hello\ndescription: \"Says \"hello\" to the user nicely\"\n---\n" }, "frontmatter", { requireGbrain: true });
  expect(bad.some((x) => x.message.includes("GBrain frontmatter validator: NESTED_QUOTES"))).toBe(true);
});

test("a gbrain that fails without reporting validation errors fails the check", () => {
  const stubs = tree({ "error-json.sh": "#!/bin/sh\necho '{\"error\":\"unknown command\"}'\nexit 1\n", "not-json.sh": "#!/bin/sh\necho boom\nexit 1\n" });
  for (const s of ["error-json.sh", "not-json.sh"]) {
    chmodSync(join(stubs, s), 0o755);
    const f = run({ "skills/say-hello/SKILL.md": skill("say-hello") }, "frontmatter", { requireGbrain: true, gbrain: join(stubs, s) });
    expect(f.length).toBe(1);
    expect(f[0].path).toBe("skills");
  }
});
