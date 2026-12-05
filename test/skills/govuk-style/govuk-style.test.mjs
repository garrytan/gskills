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
});
