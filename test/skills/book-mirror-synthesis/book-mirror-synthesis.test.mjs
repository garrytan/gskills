import { describe, expect, test } from "bun:test";
import { check, extractTitle, parseArgs, sections } from "../../../skills/book-mirror-synthesis/scripts/check.mjs";

const para = (n) => Array.from({ length: n }, (_, i) => "word" + (i % 7)).join(" ");
const doc = (counts, extra = "") => "---\ntype: media\nsubtype: book\n---\n# What Example Book tells you about your life\n\n" + counts.map((c, i) => "## " + (i + 1) + ". Pattern " + (i + 1) + "\n\n" + para(c) + "\n").join("\n---\n\n") + extra;

describe("book-mirror-synthesis", () => {
  test("a well-formed ten-section draft passes", () => {
    const r = check(doc(Array(10).fill(240)));
    expect(r.problems).toEqual([]);
    expect(r.total).toBe(2400);
    expect(sections(doc(Array(10).fill(200)))[9]).toMatchObject({ n: 10, title: "Pattern 10", words: 200 });
  });

  test("wrong section count and lengths fail", () => {
    const r = check(doc(Array(9).fill(240).concat([100])));
    expect(r.problems).toContain("section 10 has 100 words (150 to 400)");
    expect(check(doc(Array(9).fill(250))).problems).toContain("needs exactly 10 numbered sections, found 9");
    expect(check(doc(Array(10).fill(150))).problems).toContain("total is 1500 words (1,800 to 3,200)");
  });

  test("hedging and flattery are flagged", () => {
    const r = check(doc(Array(10).fill(240), "\nPerhaps this is an invitation to rest."));
    expect(r.problems).toContain("hedging or flattery phrase: perhaps this is an invitation");
  });

  test("numbering must run in order", () => {
    const md = doc(Array(10).fill(240)).replace("## 3. Pattern 3", "## 4. Pattern 3");
    expect(check(md).problems).toContain("section 3 is numbered 4");
  });

  test("a heading with no title is reported, not a crash", () => {
    const md = doc(Array(10).fill(240)).replace("## 5. Pattern 5", "## 5.");
    expect(check(md).problems).toContain("section 5 has no title");
  });

  test("headings inside fenced examples are not counted", () => {
    const md = doc(Array(10).fill(240)) + "\n```markdown\n## 11. Example heading\n```\n";
    expect(check(md).problems).toEqual([]);
  });

  test("a YAML frontmatter comment cannot satisfy or hijack the # title", () => {
    const md = "---\n# frontmatter comment\ntype: media\n---\n" + Array.from({ length: 10 }, (_, i) => "## " + (i + 1) + ". Pattern " + (i + 1) + "\n\n" + para(240) + "\n").join("\n");
    expect(check(md).problems).toContain("missing the # title line");
    expect(extractTitle(md)).toBe(null);
    const withTitle = md.replace("---\n## 1.", "---\n# Real Title\n\n## 1.");
    expect(extractTitle(withTitle)).toBe("Real Title");
  });

  test("parseArgs accepts --pdf in any position and rejects bad flags", () => {
    expect(parseArgs(["--pdf", "/tmp/out.pdf", "/tmp/synthesis.md"])).toEqual({ file: "/tmp/synthesis.md", pdf: "/tmp/out.pdf", requireFooters: false, overwrite: false });
    expect(parseArgs(["/tmp/synthesis.md", "--require-footers", "--pdf", "/tmp/out.pdf"])).toEqual({ file: "/tmp/synthesis.md", pdf: "/tmp/out.pdf", requireFooters: true, overwrite: false });
    expect(() => parseArgs(["--pdf", "not-a-pdf", "/tmp/synthesis.md"])).toThrow(/\.pdf/);
    expect(() => parseArgs(["--unknown", "/tmp/synthesis.md"])).toThrow(/unknown option/);
  });

  test("unnumbered trailing ## headings and missing chapter footers are caught", () => {
    const withTrailing = doc(Array(10).fill(240)) + "\n## Appendix\n\nExtra words here.\n";
    expect(check(withTrailing).problems.some((p) => p.includes("not numbered") || p.includes("found 11"))).toBe(true);
    expect(check(doc(Array(10).fill(240)), { requireFooters: true }).problems.length).toBe(10);
    const withFooters = "---\ntype: media\n---\n# Title\n\n" + Array.from({ length: 10 }, (_, i) => "## " + (i + 1) + ". Pattern " + (i + 1) + "\n\n" + para(220) + "\n\nChapters 1, 3\n").join("\n");
    expect(check(withFooters, { requireFooters: true }).problems).toEqual([]);
  });
});

describe("book-mirror-synthesis: saving never overwrites a page", () => {
  test("the save step checks the dated fallback slug too, and never puts onto an existing slug", async () => {
    const text = await Bun.file(new URL("../../../skills/book-mirror-synthesis/SKILL.md", import.meta.url)).text();
    const save = text.slice(text.indexOf("**Save.**"), text.indexOf("**Link it**"));
    expect(save).toMatch(/Check that dated slug with `get_page` too/);
    expect(save).toMatch(/Never\s+`put_page` onto a slug that already exists/);
  });
});

test("accepts Oxford-comma, bold, and em-dash chapter footers", () => {
  const para = Array.from({ length: 185 }, (_, i) => "word" + i).join(" ");
  const footers = ["Chapters 2, 5, and 9", "**Chapters 1, 4, 8**", "Chapters 2—5", "Chapter 3 & Chapter 7", "Chapters 1, 2, 3", "Chapters 4, 5, and 6", "Chapters 7-9", "*Chapters 1, 10*", "Chapter 6", "Chapters 1, 8, and 12"];
  const md = "# Title\n\n" + footers.map((f, i) => "## " + (i + 1) + ". Pattern " + (i + 1) + "\n\n" + para + "\n\n" + f).join("\n\n");
  expect(check(md, { requireFooters: true }).ok).toBe(true);
});
