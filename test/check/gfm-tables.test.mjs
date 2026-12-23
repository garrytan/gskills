import { test, expect } from "bun:test";
import { skill, warnings } from "./_import.mjs";
import { checkMarkdownTables, delimiterColumnCount, findUnescapedCodeSpanPipes, splitGfmRow } from "../../tools/check/rules/gfm-tables.mjs";

const BT = String.fromCharCode(96);

test("well-formed GFM tables (including escaped pipes in code spans and pipe-less outer borders) pass cleanly", () => {
  const ref = [
    "# Reference",
    "",
    "| Class | Expression | Notes |",
    "|---|---|---|",
    "| Hysteresis | " + BT + "sum(abs(e_i,hyst))" + BT + " | Safe expression |",
    "| Enum | " + BT + '"public" \\| "private"' + BT + " | Escaped pipe inside code span |",
    "| Double ticks | " + BT + BT + "a " + BT + " b \\| c" + BT + BT + " | Escaped pipe inside double backticks |",
    "| Escaped tick | literal \\" + BT + " | " + BT + "ok" + BT + " |",
    "",
    "Col A | Col B",
    "--- | ---:",
    "val 1 | " + BT + "x \\| y" + BT,
    "",
    BT.repeat(3) + "md",
    "| Fenced | Table |",
    "|---|---|",
    "| " + BT + "sum(|x|)" + BT + " | ignored in code fence |",
    "| too | many | columns |",
    BT.repeat(3),
  ].join("\n") + "\n";

  const findings = warnings({
    "skills/demo/SKILL.md": skill("demo", "", "| Key | Value |\n|---|---|\n| Mode | " + BT + "fast \\| safe" + BT + " |\n"),
    "skills/demo/references/tables.md": ref,
  }, "gfm-tables");

  expect(findings).toEqual([]);
});

test("unescaped pipes inside inline code spans fire on both body and header rows", () => {
  const ref = [
    "# Error Budgets",
    "",
    "| Error Class | Rule |",
    "|---|---|",
    "| Hysteresis | " + BT + "sum(|e_i,hyst|)" + BT + " |",
    "",
    "| State | " + BT + "READBACK" + BT + " (" + BT + "|err|<=tol" + BT + ") |",
    "|---|---|",
    "| IDLE | No-op |",
    "",
    "| Expr | Notes |",
    "|---|---|",
    "| " + BT + BT + "a " + BT + " | b" + BT + BT + " | Double-backtick unescaped pipe |",
  ].join("\n") + "\n";

  const findings = warnings({
    "skills/demo/references/error-budgets.md": ref,
  }, "gfm-tables");

  expect(findings.map((f) => f.line)).toEqual([5, 7, 13]);
  expect(findings[0].message).toContain('unescaped "|" inside code span in GFM table row');
  expect(findings[0].message).toContain("parses as 4 columns, expected 2");
  expect(findings[1].message).toContain('unescaped "|" inside code span in GFM table header');
  expect(findings[1].message).toContain("parses as 4 columns, delimiter has 2");
  expect(findings[2].message).toContain('unescaped "|" inside code span in GFM table row');
});

test("pipe-free body rows inside a GFM table do not terminate validation prematurely", () => {
  const doc = [
    "| A | B |",
    "|---|---|",
    "only-one-cell",
    "| " + BT + "a|b" + BT + " | ok |",
  ].join("\n") + "\n";

  const findings = warnings({
    "skills/demo/references/pipe-free.md": doc,
  }, "gfm-tables");

  expect(findings.map((f) => f.line + " " + f.message)).toEqual([
    "3 GFM table row has 1 column(s), expected 2",
    '4 unescaped "|" inside code span in GFM table row (' + BT + "a|b" + BT + '; parses as 3 columns, expected 2); escape as "\\|" or rewrite without "|"',
  ]);
});

test("inconsistent column counts fire on header and body rows even without code-span pipes", () => {
  const doc = [
    "| A | B | C |",
    "|---|---|",
    "| 1 | 2 |",
    "| 1 | 2 | 3 |",
    "| 1 |",
  ].join("\n") + "\n";

  const findings = warnings({
    "skills/demo/SKILL.md": skill("demo", "", doc),
  }, "gfm-tables");

  expect(findings.map((f) => f.line + " " + f.message)).toEqual([
    "8 GFM table header has 3 column(s), delimiter row has 2",
    "11 GFM table row has 3 column(s), expected 2",
    "12 GFM table row has 1 column(s), expected 2",
  ]);
});

test("unescaped code-span pipe that coincidentally matches expected column count still fires", () => {
  const issues = checkMarkdownTables([
    "| A | B |",
    "|---|---|",
    "| " + BT + "a | b" + BT + " |",
  ].join("\n") + "\n");

  expect(issues.length).toBe(2);
  expect(issues[0].line).toBe(3);
  expect(issues[0].message).toContain("splits cell in GFM");
  expect(issues[1].line).toBe(3);
  expect(issues[1].message).toContain("1 column(s) excluding code-span pipes, expected 2");
});

test("locked upstream GBrain skills and skills/*/evals/ fixtures are skipped", () => {
  const brokenTable = "| A | B |\n|---|---|\n| x | " + BT + "|y|" + BT + " |\n";
  const coverage = JSON.stringify({
    skills: {
      "locked-skill": { disposition: "move", maintained_in: "gbrain" },
      "owned-skill": { disposition: "move", maintained_in: "gskills" },
    },
  });

  const findings = warnings({
    "coverage/gbrain-skills.json": coverage,
    "skills/locked-skill/SKILL.md": skill("locked-skill", "", brokenTable),
    "skills/locked-skill/references/doc.md": brokenTable,
    "skills/owned-skill/SKILL.md": skill("owned-skill", "", brokenTable),
    "skills/owned-skill/evals/fixtures/broken.md": brokenTable,
  }, "gfm-tables");

  expect(findings.map((f) => f.path)).toEqual(["skills/owned-skill/SKILL.md"]);
});

test("helper edge cases: delimiter detection, escaped trailing pipes, and YAML frontmatter", () => {
  expect(delimiterColumnCount("---")).toBe(0);
  expect(delimiterColumnCount("|---|---|")).toBe(2);
  expect(delimiterColumnCount("    |---|---|")).toBe(0);
  expect(delimiterColumnCount("| :--- | :---: | ---: |")).toBe(3);
  expect(splitGfmRow("| a | b \\|")).toEqual([" a ", " b \\|"]);
  expect(splitGfmRow("| a | b \\\\|")).toEqual([" a ", " b \\\\"]);
  expect(findUnescapedCodeSpanPipes("| " + BT + "a \\| b" + BT + " |").count).toBe(0);
  expect(findUnescapedCodeSpanPipes("| " + BT + "a | b" + BT + " |").count).toBe(1);
  expect(checkMarkdownTables("---\nname: demo\ndescription: |\n  a | b\n  ---|---\n  x | y | z\n---\n\n| Ok | Table |\n|---|---|\n| 1 | 2 |\n")).toEqual([]);
  expect(checkMarkdownTables("\uFEFF---\nname: demo\ndescription: |\n  a | b\n  ---|---\n  x | y | z\n---\n\n| Ok | Table |\n|---|---|\n| 1 | 2 |\n")).toEqual([]);
});

test("adjacent tables without a blank line keep validating against the first table delimiter", () => {
  const doc = [
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |",
    "| X | Y | Z |",
    "|---|---|---|",
    "| 4 | 5 | 6 |",
  ].join("\n") + "\n";

  const issues = checkMarkdownTables(doc);
  expect(issues.map((x) => x.line + " " + x.message)).toEqual([
    "4 GFM table row has 3 column(s), expected 2",
    "5 GFM table row has 3 column(s), expected 2",
    "6 GFM table row has 3 column(s), expected 2",
  ]);
});

test("tables inside blockquotes (single and nested) are validated with accurate file line numbers", () => {
  const doc = [
    "# Quoted",
    "",
    "> | A | B |",
    "> |---|---|",
    "> | 1 | 2 | 3 |",
    "",
    "> > | K | V |",
    "> > |---|---|",
    "> > | " + BT + "x|y" + BT + " | ok |",
  ].join("\n") + "\n";

  const issues = checkMarkdownTables(doc);
  expect(issues.map((x) => x.line + " " + x.message)).toEqual([
    "5 GFM table row has 3 column(s), expected 2",
    '9 unescaped "|" inside code span in GFM table row (' + BT + "x|y" + BT + '; parses as 3 columns, expected 2); escape as "\\|" or rewrite without "|"',
  ]);
});

test("HTML blocks immediately after a table cleanly close the table without false positives", () => {
  const doc = [
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |",
    "<div>Notes</div>",
    "",
    "| C | D |",
    "|---|---|",
    "| 3 | 4 |",
    "<!-- comment -->",
    "",
    "<details>",
    "",
    "| E | F |",
    "|---|---|",
    "| 5 | 6 |",
    "</details>",
  ].join("\n") + "\n";

  expect(checkMarkdownTables(doc)).toEqual([]);
});

test("HTML declarations (<!DOCTYPE>) close tables while #! lines stay body rows, and multiline HTML blocks are skipped until their terminator", () => {
  const doctypeAndComment = [
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |",
    "<!DOCTYPE html>",
    "",
    "<!--",
    "| X | Y |",
    "|---|---|",
    "| 1 | 2 | 3 |",
    "-->",
    "",
    "<script>",
    "| P | Q |",
    "|---|---|",
    "| 1 | 2 | 3 |",
    "",
    "| R | S |",
    "|---|---|",
    "| 4 | 5 | 6 |",
    "</script>",
    "",
    "<div>",
    "| D | E |",
    "|---|---|",
    "| 1 | 2 | 3 |",
    "</div>",
  ].join("\n") + "\n";
  expect(checkMarkdownTables(doctypeAndComment)).toEqual([]);

  const shebangAndPostBlank = [
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |",
    "#!Title",
    "",
    "<div>",
    "hi",
    "",
    "| C | D |",
    "|---|---|",
    "| 3 | 4 | 5 |",
  ].join("\n") + "\n";
  expect(checkMarkdownTables(shebangAndPostBlank).map((x) => x.line + " " + x.message)).toEqual([
    "4 GFM table row has 1 column(s), expected 2",
    "11 GFM table row has 3 column(s), expected 2",
  ]);
});

test("blockquoted tables with tab after > and deeply nested blockquotes work iteratively", () => {
  const tabQuoted = [
    ">\t| A | B |",
    ">\t|---|---|",
    ">\t| 1 | 2 | 3 |",
    "",
    "   >\t| C | D |",
    "   >\t|---|---|",
    "   >\t| 4 | 5 | 6 |",
    "",
    ">\t\t| E | F |",
    ">\t\t|---|---|",
    ">\t\t| 7 | 8 | 9 |",
  ].join("\n") + "\n";
  expect(checkMarkdownTables(tabQuoted).map((x) => x.line + " " + x.message)).toEqual([
    "3 GFM table row has 3 column(s), expected 2",
    "7 GFM table row has 3 column(s), expected 2",
  ]);

  const deepQuote = ">".repeat(5000) + " plain text\n";
  expect(checkMarkdownTables(deepQuote)).toEqual([]);
});
