import { describe, expect, test } from "bun:test";
import { check, sections } from "../../../skills/book-mirror-synthesis/scripts/check.mjs";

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
});

describe("book-mirror-synthesis: saving never overwrites a page", () => {
  test("the save step checks the dated fallback slug too, and never puts onto an existing slug", async () => {
    const text = await Bun.file(new URL("../../../skills/book-mirror-synthesis/SKILL.md", import.meta.url)).text();
    const save = text.slice(text.indexOf("**Save.**"), text.indexOf("**Link it**"));
    expect(save).toMatch(/Check that dated slug with `get_page` too/);
    expect(save).toMatch(/Never\s+`put_page` onto a slug that already exists/);
  });
});
