import { test, expect } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { check, CONTRACT, run, skill, tree } from "./_import.mjs";
import { findGbrain } from "../../tools/check/rules/frontmatter.mjs";

test("a well-formed skill passes", () => {
  expect(run({ "skills/say-hello/SKILL.md": skill("say-hello") }, "frontmatter")).toEqual([]);
});

test("bad frontmatter fires", () => {
  const { findings, warnings } = check(tree({
    "gskills.json": CONTRACT,
    "skills/no-fence/SKILL.md": "# no frontmatter\n",
    "skills/unclosed/SKILL.md": "---\nname: unclosed\n",
    "skills/wrong-name/SKILL.md": skill("other-name"),
    "skills/Bad_Name/SKILL.md": skill("Bad_Name"),
    "skills/short/SKILL.md": "---\nname: short\ndescription: hi\n---\n",
    "skills/long-desc/SKILL.md": "---\nname: long-desc\ndescription: " + "a".repeat(1025) + "\nmutating: false\n---\n",
    "skills/empty-triggers/SKILL.md": "---\nname: empty-triggers\ndescription: Says hello to the user in a friendly way.\ntriggers: []\nmutating: false\n---\n",
    "skills/null-triggers/SKILL.md": "---\nname: null-triggers\ndescription: Says hello to the user in a friendly way.\ntriggers:\nmutating: false\n---\n",
    "skills/dup-triggers/SKILL.md": "---\nname: dup-triggers\ndescription: Says hello to the user in a friendly way.\ntriggers:\n  - hello\n  - Hello\n---\n",
    "skills/bad-env/SKILL.md": skill("bad-env", "env:\n  - lower_case\n"),
    "skills/empty-folder/notes.txt": "no skill file here\n",
  }), { only: ["frontmatter"] });
  const lines = (list) => list.map((x) => x.path + " " + x.message).join("\n");
  const msg = lines(findings);
  const reported = lines(warnings);
  expect(msg).toContain("skills/no-fence/SKILL.md the file does not start with a --- line");
  expect(msg).toContain("skills/unclosed/SKILL.md the frontmatter has no closing --- line");
  expect(msg).toContain("does not match its folder");
  expect(msg).toContain("lower-case words joined by hyphens");
  expect(reported).toContain("description of at least 20 characters");
  expect(reported).toContain("maximum 1024");
  expect(msg).toContain("skills/empty-triggers/SKILL.md triggers must be a non-empty list of non-empty strings");
  expect(msg).toContain("skills/null-triggers/SKILL.md triggers must be a non-empty list of non-empty strings");
  expect(reported).toContain("triggers has duplicates");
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

test("unlocked skills require boolean mutating and valid credentials schema", () => {
  const missingMut = run({
    "skills/no-mut/SKILL.md": "---\nname: no-mut\ndescription: A skill missing its mutating flag.\n---\n",
  }, "frontmatter");
  expect(missingMut.some((x) => x.message.includes("boolean mutating field"))).toBe(true);

  const lockedExempt = run({
    "coverage/gbrain-skills.json": JSON.stringify({ skills: { "locked-upstream": { disposition: "move", reason: "upstream" } } }),
    "skills/locked-upstream/SKILL.md": "---\nname: locked-upstream\ndescription: Locked upstream skill without mutating flag.\n---\n",
  }, "frontmatter");
  expect(lockedExempt).toEqual([]);

  const validCreds = run({
    "skills/cred-ok/SKILL.md": skill(
      "cred-ok",
      "env:\n  - X_BEARER_TOKEN\ncredentials:\n  - provider: x\n    kind: bearer\n    scopes:\n      - tweets:read\n      - token:read\n    mutating: false\n    offline_capable: true\n    via: direct\n    env_fallback: X_BEARER_TOKEN\n",
    ),
  }, "frontmatter");
  expect(validCreds).toEqual([]);

  const secretLit = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("-");
  const badCreds = run({
    "skills/cred-secret/SKILL.md": skill(
      "cred-secret",
      "credentials:\n  - provider: exa\n    kind: api_key\n    scopes:\n      - " + secretLit + "\n    mutating: false\n    offline_capable: true\n    env_fallback: EXA_API_KEY\n",
    ),
    "skills/cred-multi-no-fallback/SKILL.md": skill(
      "cred-multi-no-fallback",
      "credentials:\n  - provider: exa\n    kind: api_key\n    scopes:\n      - search:read\n    mutating: false\n    offline_capable: true\n  - provider: firecrawl\n    kind: api_key\n    scopes:\n      - scrape:read\n    mutating: false\n    offline_capable: true\n",
    ),
    "skills/cred-dup-group/SKILL.md": skill(
      "cred-dup-group",
      "credentials:\n  - provider: groq\n    kind: api_key\n    scopes:\n      - audio:transcribe\n    mutating: false\n    offline_capable: true\n    any_of_group: stt\n    env_fallback: GROQ_API_KEY\n  - provider: groq\n    kind: api_key\n    scopes:\n      - audio:transcribe\n    mutating: false\n    offline_capable: true\n    any_of_group: stt\n    env_fallback: GROQ_API_KEY\n",
    ),
  }, "frontmatter");
  const msgs = badCreds.map((x) => x.path + " " + x.message).join("\n");
  expect(msgs).toContain("skills/cred-secret/SKILL.md");
  expect(msgs).toContain("secret");
  expect(msgs).toContain("skills/cred-multi-no-fallback/SKILL.md");
  expect(msgs).toContain("explicit env_fallback");
  expect(msgs).toContain("skills/cred-dup-group/SKILL.md");
  expect(badCreds.filter((x) => x.path === "skills/cred-dup-group/SKILL.md" && x.message.includes("duplicate provider"))).toHaveLength(1);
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
