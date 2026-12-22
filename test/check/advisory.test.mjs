import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { check, CONTRACT, skill, tree } from "./_import.mjs";

const RUN = join(import.meta.dirname, "..", "..", "tools", "check", "run.mjs");
const cli = (files, only, ...args) => spawnSync(process.execPath, [RUN, "--root", tree({ "gskills.json": CONTRACT, ...files }), ...(only ? ["--only", only] : []), ...args], { encoding: "utf8" });
const one = (extra, body) => ({ "skills/demo/SKILL.md": skill("demo", extra, body) });

function reports(files, only, text) {
  const r = cli(files, only);
  expect(r.stderr).toContain("warning: ");
  expect(r.stderr).toContain(text);
  expect(r.stdout).toBe("");
  expect(r.status).toBe(0);
}

function blocks(files, only, text) {
  const r = cli(files, only);
  expect(r.stdout).toContain(text);
  expect(r.status).toBe(1);
}

describe("a problem that can be undone is printed in full and exits 0; one that can't, or a missing file a skill needs, exits 1", () => {
  test("links: a broken link in a document reports, a missing script, a broken link in a skill or a link to a file outside the repository blocks", () => {
    const files = { "README.md": "# Demo\n\n[guide](docs/missing.md)\n" };
    reports(files, "", "warning: README.md:3  link-closure  link target does not exist: docs/missing.md");
    blocks({ ...files, ...one("", "Run `scripts/missing.mjs`.\n") }, "link-closure,helper-closure", "helper-closure  referenced file is missing from the tree: scripts/missing.mjs");
    blocks({ "README.md": "# Demo\n\n[notes](../private-notes/plan.md)\n" }, "link-closure", "link leaves the repository: ../private-notes/plan.md");
    blocks({ "README.md": "# Demo\n\n[notes](/srv/private-notes/plan.md)\n" }, "link-closure", "link target does not exist: /srv/private-notes/plan.md");
    blocks(one("", "[run](/tools/missing.mjs)\n"), "link-closure", "link target does not exist: /tools/missing.mjs");
  });

  test("tables: a misaligned table reports, and a missing file named in the same table blocks", () => {
    const table = (cell) => "| A | B |\n|---|---|\n| " + cell + " |\n";
    reports(one("", table("only one cell")), "gfm-tables", "GFM table row has 1 column(s), expected 2");
    blocks(one("", table("`scripts/missing.mjs`")), "gfm-tables,helper-closure", "scripts/missing.mjs");
  });

  test("frontmatter: description length and repeated triggers report, and a missing description, wrong name or opened-up owner skill blocks", () => {
    const fm = (description, extra = "") => ({ "skills/demo/SKILL.md": "---\nname: demo\ndescription: " + description + "\nmutating: false\n" + extra + "---\n\n# Demo\n" });
    reports(fm("a".repeat(1025)), "frontmatter", "description is 1025 characters (maximum 1024)");
    reports(fm("Says hi."), "frontmatter", "description of at least 20 characters");
    reports(fm("Says hello to the user in a friendly way.", "triggers: [hello, Hello]\n"), "frontmatter", "triggers has duplicates");
    blocks(fm('""'), "frontmatter", "frontmatter needs a description");
    blocks(fm("Says hi.", "proactive: session-start\n"), "frontmatter", "needs audience: owner");
    blocks({ "skills/demo/SKILL.md": skill("other") }, "frontmatter", "does not match its folder");
  });

  test("composes: repeated text reports, and a dependency that is missing, owner-only or past the limits the resolver enforces blocks", () => {
    const shared = "Every drawing must declare projection angle explicitly in the title block.\nNever omit the primary, secondary, and tertiary datum reference frames.\nAll linear dimensions shall specify tolerance to two decimal places in mm.\n";
    const pair = (composes, base = "", body = "# Base\n", own = "# Demo\n") => ({ "skills/base/SKILL.md": skill("base", base, body), "skills/demo/SKILL.md": skill("demo", "composes:\n  - " + composes + "\n", own) });
    reports(pair("base", "", shared, shared), "composes", "composes/duplication: ");
    blocks(pair("ghost"), "composes", "composes/dangling: ");
    blocks(pair("base", "audience: owner\n"), "composes", "composes/audience-closure: ");
    blocks(pair("base", "", "word ".repeat(6000)), "composes", "composes/tokens: ");
    const chain = Object.fromEntries(["a", "b", "c", "d"].map((n, i, all) => ["skills/" + n + "/SKILL.md", skill(n, all[i + 1] ? "composes:\n  - " + all[i + 1] + "\n" : "")]));
    blocks(chain, "composes", "composes/depth: ");
  });

  test("provenance: a negative clause reports, and a multi-line description, hidden characters or a secret in the record block", () => {
    const files = (lines, record) => ({
      "coverage/gbrain-skills.json": JSON.stringify({ skills: { locked: { disposition: "move" } } }),
      "skills/demo/SKILL.md": "---\nname: demo\n" + lines + "---\n\n# Demo\n",
      ...(record ? { "provenance/demo.json": JSON.stringify({ schema_version: 1, authored_by: "human", updated_at: "2026-12-17", ...record }) } : {}),
    });
    blocks(files("description: >-\n  Two line\n  description.\n"), "provenance", "GSKILLS_CHECK_PROVENANCE_DESCRIPTION_MULTILINE");
    reports(files("description: Demo.\nwhen_to_use: Use for demos; do not use for prod.\n"), "provenance", "GSKILLS_CHECK_PROVENANCE_WHEN_TO_USE_NEGATIVE");
    blocks(files("description: Demo.\nwhen_to_use: Use for \u202edemos.\n"), "provenance", "GSKILLS_CHECK_PROVENANCE_WHEN_TO_USE_SHAPE");
    blocks(files("description: >-\n  Two line\n  description.\n", { do_not_use_when: [["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("-")] }), "provenance", "GSKILLS_CHECK_PROVENANCE_SECRET");
  });

  test("clean-room: size and heading order report, and a missing safety heading, source record or licence problem blocks", () => {
    const H = ["Trigger & Negative Scope", "Physical Invariant", "Governing Equation", "Validity Limits", "Synthetic Counterexample"];
    const mech = (heads, body = "x\n", extra = "") => ({
      "provenance/mech-demo.json": "{}",
      "skills/mech-demo/SKILL.md": "---\nname: mech-demo\ndescription: Checks a made-up linkage for binding.\n" + extra + "mutating: false\n---\n\n" + heads.map((h) => "## " + h + "\n" + body).join("\n"),
    });
    reports(mech([...H].reverse()), "mech-clean-room", "5 clean-room ## headings in order");
    reports(mech(H, "word ".repeat(400)), "mech-clean-room", "(maximum 1800)");
    reports(mech(H, "x\n", "triggers:\n" + Array.from({ length: 15 }, (_, i) => "  - phrase " + i + "\n").join("")), "mech-clean-room", "15 triggers (maximum 14");
    blocks(mech(H.filter((h) => h !== "Validity Limits")), "mech-clean-room", "5 clean-room ## headings in order");
    blocks(mech(H, "Copied under CC BY-NC-SA.\n"), "mech-clean-room", "CC BY-NC-SA");
    const { "provenance/mech-demo.json": _, ...unrecorded } = mech(H);
    blocks(unrecorded, "mech-clean-room", "missing required public provenance ledger");
  });
});

test("a reported problem stays in --json, and a blocking one next to it still sets the exit code", () => {
  const files = { "README.md": "[guide](missing.md)\n", ...one("audience: everyone\n") };
  const r = cli(files, "link-closure,frontmatter", "--json");
  const out = JSON.parse(r.stdout);
  expect(r.status).toBe(1);
  expect(out.ok).toBe(false);
  expect(out.findings.map((f) => f.rule)).toEqual(["frontmatter"]);
  expect(out.warnings.map((f) => [f.rule, f.path, f.line, f.advisory])).toEqual([["link-closure", "README.md", 1, true]]);
});

test("allow.json still silences the one repeated-text pair it names", () => {
  const shared = "Every part must be measured twice before the first cut is made.\nNever skip the second measurement, even for a short run.\nAll readings shall be written down in millimetres to two places.\n";
  const files = { "gskills.json": CONTRACT, "skills/base/SKILL.md": skill("base", "", shared), "skills/demo/SKILL.md": skill("demo", "composes:\n  - base\n", shared) };
  const codes = (root) => check(root, { only: ["composes"] }).warnings.map((w) => w.code);
  expect(codes(tree(files))).toEqual(["composes/duplication"]);
  const allow = [{ rule: "composes", code: "composes/duplication", path: "skills/demo/SKILL.md", child: "base", reason: "a synthetic pair repeated on purpose" }];
  expect(codes(tree({ ...files, "tools/check/allow.json": JSON.stringify(allow) }))).toEqual([]);
});
