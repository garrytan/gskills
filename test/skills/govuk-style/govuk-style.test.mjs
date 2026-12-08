import { describe, expect, test } from "bun:test";
import { checkText, summary } from "../../../skills/govuk-style/scripts/plain-check.mjs";

const kinds = (text) => checkText(text).map((f) => f.kind);

describe("govuk-style plain-check", () => {
  test("clean plain text has no flags", () => {
    expect(checkText("# What we found\n\nWe cut review time from two days to one. The team checked every figure.\n")).toEqual([]);
  });

  test("flags long sentences with their line number", () => {
    const long = "We " + "really ".repeat(30) + "checked it.";
    const flags = checkText("ok line.\n" + long);
    expect(flags[0].line).toBe(2);
    expect(flags[0].kind).toBe("long-sentence");
    expect(checkText(long, { maxWords: 40 }).filter((f) => f.kind === "long-sentence")).toEqual([]);
  });

  test("joins soft-wrapped lines into one sentence and reports the line it starts on", () => {
    const wrapped = "Intro line.\n\nThe council will review every application that arrives before the end of the month\nand will then write to each applicant with a decision, a reason and the date by which\nthey can appeal if they disagree.\n";
    const flags = checkText(wrapped).filter((f) => f.kind === "long-sentence");
    expect(flags.length).toBe(1);
    expect(flags[0].line).toBe(3);
    expect(checkText("- First item is short.\n- Second item is short too.\n").filter((f) => f.kind === "long-sentence")).toEqual([]);
  });

  test("flags passive voice, plain words, Latin, ampersands and emphasis", () => {
    const k = kinds("The data was reviewed. We will leverage tools in order to help, e.g. this & that. This is **very** important");
    for (const want of ["passive", "plain-words", "latin", "ampersand", "emphasis"]) expect(k).toContain(want);
  });

  test("flags title-case headings, heading punctuation, link text and exclamation marks", () => {
    expect(kinds("## How We Calculated The Totals")).toContain("title-case-heading");
    expect(kinds("## What we found:")).toContain("heading-punctuation");
    expect(kinds("See [click here](https://www.example.com).")).toContain("link-text");
    expect(kinds("We did it!")).toContain("exclamation");
    expect(kinds("## Use the API key")).toEqual([]);
  });

  test("skips frontmatter, code blocks, tables, quotes and inline code", () => {
    const text = "---\ntitle: The Data Was Reviewed\n---\n```\nthe data was reviewed & e.g.\n```\n| a & b | e.g. |\n> it was decided!\nRun `a & b` now.\n![chart](c.png)\n";
    expect(checkText(text)).toEqual([]);
  });

  test("summary counts flags by kind", () => {
    expect(summary([{ kind: "latin" }, { kind: "latin" }, { kind: "passive" }])).toEqual({ latin: 2, passive: 1 });
  });

  test("does not flag common non-participle words as passive and skips pipe-less tables", async () => {
    const { parseCliArgs } = await import("../../../skills/govuk-style/scripts/plain-check.mjs");
    expect(checkText("People are often busy. There are seven items. The door was open.\n")).toEqual([]);
    const pipeless = "Tool | Status\n--- | ---\nUtilise | Done!\n";
    expect(checkText(pipeless)).toEqual([]);
    expect(parseCliArgs(["--max-words", "30", "report.md", "--json"]).opts).toEqual({ file: "report.md", json: true, maxWords: 30 });
    expect(parseCliArgs(["--max-words", "--json", "report.md"]).error).toContain("requires a number");
  });
});

describe("govuk-style: loop-2 hardening (tilde fences, inline-code links, heading style, irregular passives, impact verb)", () => {
  test("skips tilde fences and inline-code brackets, checks headings and irregular passives", () => {
    expect(checkText("~~~\nWe will leverage robust tools.\n~~~\n")).toEqual([]);
    expect(checkText("Write `[click here](https://example.com)` or [here] as text.\n")).toEqual([]);
    expect(kinds("## We will utilise **bold** & e.g. tools!")).toEqual(expect.arrayContaining(["plain-words", "emphasis", "ampersand", "latin", "exclamation"]));
    expect(kinds("The data was sent to finance and the file was kept. It was built in 2020.")).toContain("passive");
    expect(kinds("It impacts users.")).toContain("plain-words");
  });

  test("loop-3 hardening: opening horizontal rule without closing delimiter is not treated as frontmatter", () => {
    const doc = "---\n# Monthly Summary:\nWe will leverage robust tools!\n";
    const found = kinds(doc);
    expect(found).toContain("heading-punctuation");
    expect(found).toContain("plain-words");
    expect(found).toContain("exclamation");
  });
});
