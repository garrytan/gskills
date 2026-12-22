import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { check, CONTRACT, skill, tree } from "./_import.mjs";
import { renderCatalog } from "../../tools/catalog/build.mjs";
import { renderJobs, EXTRACTION_OFF } from "../../tools/jobs/build.mjs";
import { FORM, PROPOSAL_FORM, renderForm, renderProposalForm } from "../../tools/issue-form/build.mjs";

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

const LEVELS = JSON.stringify({
  classes: { "always-on": { min_level: 1 }, "on-request": { min_level: 0 } },
  levels: { "0": { name: "quiet", pin_classes: [], session_start_classes: [] }, "1": { name: "assist", pin_classes: ["always-on"], session_start_classes: [] } },
});
const ASKS = "# Notes\n\nTell the user saving can cost money, turn it off with `" + EXTRACTION_OFF + "`, and ask once. Then use put_page.\n";
const TREE = {
  "levels.json": LEVELS,
  "sets.json": JSON.stringify({ sets: { default: { description: "Every install.", skills: ["clock", "notes"] }, extra: { description: "Added on purpose.", skills: ["ask"] } } }),
  "coverage/gbrain-skills.json": "{}",
  "tools/jobs/jobs.json": JSON.stringify({ jobs: [{ title: "Keep notes", say: "Save this note.", skill: "notes", needs: "A made-up note." }, { title: "Ask a question", say: "Ask me.", skill: "ask", needs: "Nothing." }] }),
  "skills/clock/SKILL.md": skill("clock", "proactive: always-on\n"),
  "skills/notes/SKILL.md": skill("notes", "", ASKS),
  "skills/ask/SKILL.md": skill("ask"),
};
const text = (rel) => TREE[rel] ?? null;
TREE["docs/catalog.md"] = renderCatalog({ files: Object.keys(TREE), text });
TREE["docs/jobs.md"] = renderJobs({ files: Object.keys(TREE), text }).markdown;
TREE[FORM] = renderForm({ text });
TREE[PROPOSAL_FORM] = renderProposalForm();

function edited(rel, from, to) {
  expect(TREE[rel]).toContain(from);
  return { ...TREE, [rel]: TREE[rel].replace(from, to) };
}

describe("a problem that can be undone is printed in full and exits 0; one that can't, or a missing file a skill needs, exits 1", () => {
  test("links: a broken link in a document reports, a missing script or a broken link in a skill blocks", () => {
    const files = { "README.md": "# Demo\n\n[guide](docs/missing.md)\n" };
    reports(files, "", "warning: README.md:3  link-closure  link target does not exist: docs/missing.md");
    blocks({ ...files, ...one("", "Run `scripts/missing.mjs`.\n") }, "link-closure,helper-closure", "helper-closure  referenced file is missing from the tree: scripts/missing.mjs");
    blocks(one("", "[run](/tools/missing.mjs)\n"), "link-closure", "link target does not exist: /tools/missing.mjs");
  });

  test("tables: a misaligned table reports, and a missing file named in the same table blocks", () => {
    const table = (cell) => "| A | B |\n|---|---|\n| " + cell + " |\n";
    reports(one("", table("only one cell")), "gfm-tables", "GFM table row has 1 column(s), expected 2");
    blocks(one("", table("`scripts/missing.mjs`")), "gfm-tables,helper-closure", "scripts/missing.mjs");
  });

  test("catalog: old wording reports, and wrong or missing text about acting unasked blocks", () => {
    expect(cli(TREE, "catalog,jobs,issue-form").stderr).not.toContain("warning: ");
    reports(edited("docs/catalog.md", "gskills has 3 skills", "gskills has 2 skills"), "catalog", "docs/catalog.md:5  catalog  docs/catalog.md does not match the tree");
    reports(edited("docs/catalog.md", "Added on purpose.", "Old words."), "catalog", "catalog  docs/catalog.md does not match");
    blocks(edited("docs/catalog.md", "| every turn, level 1 (assist) |", "| no |"), "catalog", "catalog  docs/catalog.md does not match");
    const row = TREE["docs/catalog.md"].split("\n").find((l) => l.startsWith("| [clock]"));
    blocks(edited("docs/catalog.md", row + "\n", ""), "catalog", "catalog  docs/catalog.md does not match");
  });

  test("jobs: old wording reports, and wrong text about saving, cost, needs or commands blocks", () => {
    reports(edited("docs/jobs.md", "Say something like: \"Ask me.\"", "Say something like: \"Old words.\""), "jobs", "jobs  docs/jobs.md does not match the tree");
    reports(edited("docs/jobs.md", "rather than adding on top of", "instead of adding on top of"), "jobs", "jobs  docs/jobs.md does not match the tree");
    for (const [from, to] of [
      ["- **Already installed:** upgrade, then run `gskills add extra`", "- **Already installed:** upgrade, then run `gskills add extar`"],
      ["- **Already installed:** upgrade, then run `gskills add extra`", "- **Already installed:** upgrade, then run npx gskills add extra"],
      ["yes, after asking you once", "no"],
      ["Saving can cost money: ", ""],
      ["## Before your first save", "## Notes"],
      ["- **It needs:** A made-up note.", "- **It needs:** Nothing."],
      ["### Keep notes\n", "### Keep notes\n\n- **Saves to your brain:** no.\n\n### Keep notes\n"],
      ["git clone https://github.com/garrytan/gskills.git", "git clone https://example.com/other.git"],
    ]) blocks(edited("docs/jobs.md", from, to), "jobs", "jobs  docs/jobs.md does not match the tree");
  });

  test("issue forms: an old list of choices reports, and a field that could collect private text blocks", () => {
    reports(edited(FORM, '        - "clock"\n', ""), "issue-form", "issue-form  " + FORM + " does not match the tree");
    blocks(edited(FORM, '  - type: "textarea"\n', '  - type: "textarea"\n    id: "session"\n    attributes:\n      label: "Paste your session"\n  - type: "textarea"\n'), "issue-form", FORM + " does not match the tree");
    const harness = '        - "Claude Code"\n        - "Codex"\n        - "Both"\n';
    reports(edited(FORM, harness, '        - "Codex"\n'), "issue-form", FORM + " does not match the tree");
    for (const broken of ["", '        - ""\n', '        - "Codex"\n        - " "\n', '        - "Codex"\n        - "Codex"\n', '    - "Codex"\n']) blocks(edited(FORM, harness, broken), "issue-form", FORM + " does not match the tree");
    blocks(edited(FORM, "required: true", "required: false"), "issue-form", FORM + " does not match the tree");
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

  test("composes: size limits and repeated text report, and a missing or owner-only dependency blocks", () => {
    const shared = "Every drawing must declare projection angle explicitly in the title block.\nNever omit the primary, secondary, and tertiary datum reference frames.\nAll linear dimensions shall specify tolerance to two decimal places in mm.\n";
    const pair = (composes, base = "", body = "# Base\n") => ({ "skills/base/SKILL.md": skill("base", base, body), "skills/demo/SKILL.md": skill("demo", "composes:\n  - " + composes + "\n", body) });
    reports(pair("base", "", shared), "composes", "composes/duplication: ");
    reports(pair("base", "", "word ".repeat(6000)), "composes", "composes/tokens: ");
    const chain = Object.fromEntries(["a", "b", "c", "d"].map((n, i, all) => ["skills/" + n + "/SKILL.md", skill(n, all[i + 1] ? "composes:\n  - " + all[i + 1] + "\n" : "")]));
    reports(chain, "composes", "composes/depth: ");
    const leaves = ["b", "c", "d", "e", "f", "g", "h"];
    const wide = Object.fromEntries([["skills/a/SKILL.md", skill("a", "composes:\n" + leaves.map((n) => "  - " + n + "\n").join(""))], ...leaves.map((n) => ["skills/" + n + "/SKILL.md", skill(n)])]);
    reports(wide, "composes", "composes/children: ");
    blocks(pair("ghost"), "composes", "composes/dangling: ");
    blocks(pair("base", "audience: owner\n"), "composes", "composes/audience-closure: ");
  });

  test("provenance: text style reports, and hidden characters or a secret in the record block", () => {
    const files = (lines, record) => ({
      "coverage/gbrain-skills.json": JSON.stringify({ skills: { locked: { disposition: "move" } } }),
      "skills/demo/SKILL.md": "---\nname: demo\n" + lines + "---\n\n# Demo\n",
      ...(record ? { "provenance/demo.json": JSON.stringify({ schema_version: 1, authored_by: "human", updated_at: "2026-12-17", ...record }) } : {}),
    });
    reports(files("description: >-\n  Two line\n  description.\n"), "provenance", "GSKILLS_CHECK_PROVENANCE_DESCRIPTION_MULTILINE");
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
