import { test, expect } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { check, CONTRACT, run, skill, tree } from "./_import.mjs";

const BT = String.fromCharCode(96);

test("valid local links, cross-skill links, URLs, anchors, fenced code, and placeholders pass cleanly", () => {
  const findings = run({
    "skills/demo/SKILL.md": skill(
      "demo",
      "",
      [
        "# Demo",
        "",
        "Read [local guide](references/guide.md#intro) and [conventions](../conventions/brain-first.md).",
        "External [site](https://example.com) and [anchor](#demo) are ignored.",
        "Run " + BT + "node ./scripts/helper.mjs" + BT + " or " + BT + "scripts/helper.mjs" + BT + ".",
        "Also see " + BT + "${CLAUDE_SKILL_DIR}/references/guide.md" + BT + ".",
        "Placeholders stay quiet: [tpl](references/<name>.md), [cur](assets/{id}.json), [env](scripts/$RUN.sh), " + BT + "scripts/<file>.mjs" + BT + ".",
        "Inline code link is ignored: " + BT + "[nope](missing.md)" + BT + ".",
        "",
        "<!-- [commented](missing-comment.md) -->",
        "",
        BT.repeat(3) + "md",
        "[fenced](missing-in-fence.md)",
        "scripts/not-real.mjs",
        BT.repeat(3),
        "",
        "[ref]: references/guide.md",
      ].join("\n") + "\n",
    ),
    "skills/demo/references/guide.md": "# Guide\n\nSee [back](../SKILL.md).\n",
    "skills/demo/scripts/helper.mjs": "export const ok = true;\n",
  }, "skill-local-refs");

  expect(findings).toEqual([]);
});

test("broken local Markdown links and missing local asset or script paths fire with file and line", () => {
  const findings = run({
    "skills/demo/SKILL.md": skill(
      "demo",
      "",
      [
        "See [missing](references/missing.md).",
        "Run " + BT + "./scripts/missing.mjs" + BT + " and " + BT + "scripts/absent.sh" + BT + ".",
        "Load ${CLAUDE_SKILL_DIR}/assets/missing.json.",
        "",
        "[ref]: templates/missing.md",
      ].join("\n") + "\n",
    ),
    "skills/demo/scripts/present.sh": "echo ok\n",
  }, "skill-local-refs");

  expect(findings.map((f) => f.path + ":" + f.line + " " + f.message)).toEqual([
    "skills/demo/SKILL.md:8 Referenced local file does not exist inside this skill folder: references/missing.md",
    "skills/demo/SKILL.md:9 Referenced local file does not exist inside this skill folder: ./scripts/missing.mjs",
    "skills/demo/SKILL.md:9 Referenced local file does not exist inside this skill folder: scripts/absent.sh",
    "skills/demo/SKILL.md:10 Referenced local file does not exist inside this skill folder: ${CLAUDE_SKILL_DIR}/assets/missing.json",
    "skills/demo/SKILL.md:12 Referenced local file does not exist inside this skill folder: templates/missing.md",
  ]);
});

test("secondary Markdown docs stay quiet on bare subdir names when that subdir does not exist, and flag broken local Markdown links", () => {
  const clean = run({
    "skills/demo/SKILL.md": skill("demo", "", "See [pattern](PATTERN.md).\n"),
    "skills/demo/PATTERN.md": "In your repo, run " + BT + "scripts/user-repo-script.sh" + BT + ".\n",
  }, "skill-local-refs");
  expect(clean).toEqual([]);

  const broken = run({
    "skills/demo/SKILL.md": skill("demo", "", "See [pattern](PATTERN.md).\n"),
    "skills/demo/PATTERN.md": "See [missing](notes/missing.md) and " + BT + "scripts/missing.sh" + BT + ".\n",
    "skills/demo/scripts/present.sh": "echo ok\n",
  }, "skill-local-refs");
  expect(broken.map((f) => f.path + ":" + f.line)).toEqual([
    "skills/demo/PATTERN.md:1",
    "skills/demo/PATTERN.md:1",
  ]);
});

test("symbolic links inside a skill folder are refused by skill-local-refs", () => {
  const root = tree({
    "gskills.json": CONTRACT,
    "outside.md": "outside\n",
    "skills/demo/SKILL.md": skill("demo", "", "See [linked](references/link.md).\n"),
    "skills/demo/references/placeholder.md": "ok\n",
  });
  symlinkSync(join(root, "outside.md"), join(root, "skills/demo/references/link.md"));

  const { findings } = check(root, { only: ["skill-local-refs"] });
  expect(findings.length).toBe(1);
  expect(findings[0].path).toBe("skills/demo/SKILL.md");
  expect(findings[0].message).toContain("symbolic link");
});

test("nested docs links are not double-interpreted as skill-root paths, balanced parens work, and indented code stays quiet", () => {
  const findings = run({
    "skills/demo/SKILL.md": skill(
      "demo",
      "",
      [
        "See [howto](docs/howto.md) and [v2](references/guide(1).md).",
        "",
        "1. Example:",
        "    " + BT.repeat(3) + "sh",
        "    scripts/not-real.sh",
        "    " + BT.repeat(3),
        "",
        "Indented example:",
        "",
        "    ./scripts/also-not-real.sh",
      ].join("\n") + "\n",
    ),
    "skills/demo/assets/other.png": "png\n",
    "skills/demo/docs/howto.md": "See [logo](assets/logo.png).\n",
    "skills/demo/docs/assets/logo.png": "png\n",
    "skills/demo/references/guide(1).md": "# v1\n",
  }, "skill-local-refs");

  expect(findings).toEqual([]);
});

test("quiet when in doubt on user-repo subdir mentions, blockquote fences, angle-bracket spaces, emoji offsets, and non-existent intermediate .. segments", () => {
  const clean = run({
    "skills/demo/SKILL.md": skill(
      "demo",
      "",
      [
        "In your app repo, run " + BT + "scripts/deploy.sh" + BT + " before releasing.",
        "See [release][rel] and 🎉🎉 [note](references/note.md).",
        "",
        "> " + BT.repeat(3) + "sh",
        "> scripts/quoted-example.sh",
        "> ./scripts/also-quoted.sh",
        "> " + BT.repeat(3),
        "",
        "[rel]: <Release Notes.md>",
      ].join("\n") + "\n",
    ),
    "skills/demo/Release Notes.md": "# Notes\n",
    "skills/demo/references/note.md": "# Note\n",
  }, "skill-local-refs");
  expect(clean).toEqual([]);

  const broken = run({
    "skills/demo/SKILL.md": skill(
      "demo",
      "",
      [
        "🎉🎉 See [note](references/note.md) and " + BT + "./absent.md" + BT + ".",
        "Run " + BT + "./never-created/../README.md" + BT + ".",
      ].join("\n") + "\n",
    ),
    "skills/demo/README.md": "# Readme\n",
    "skills/demo/references/note.md": "# Note\n",
  }, "skill-local-refs");
  expect(broken.map((f) => f.line)).toEqual([8, 9]);
});
