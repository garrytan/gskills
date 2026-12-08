import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { align, blocks, buildDiff, coverage, renderHtml, similarity, wordDiff } from "../../../skills/redline-diff/scripts/diff.mjs";

const OLD = "---\ntitle: x\n---\n# Plan\n\nWe open the shed on Saturdays.\n\nMembers pay five dollars a year.\n\nOld paragraph that goes away entirely here.\n\n```\ncode\n\nblock\n```\n";
const NEW = "# Plan\n\nWe open the shed on Saturdays and Sundays.\n\nMembers pay five dollars a year.\n\nA brand new section about insurance.\n\n```\ncode\n\nblock\n```\n";

describe("redline-diff", () => {
  test("splits into paragraphs, headings and whole code blocks, without frontmatter", () => {
    expect(blocks(OLD)).toEqual(["# Plan", "We open the shed on Saturdays.", "Members pay five dollars a year.", "Old paragraph that goes away entirely here.", "```\ncode\n\nblock\n```"]);
  });

  test("keeps a title between separator rules and honours the opening fence", () => {
    expect(blocks("---\nQuarterly plan\n---\n\nBody.\n")).toEqual(["---\nQuarterly plan\n---", "Body."]);
    expect(blocks("````\na\n```\nstill code\n````\n\nAfter.\n")).toEqual(["````\na\n```\nstill code\n````", "After."]);
    expect(blocks("~~~\nx\n```\ny\n~~~\nAfter.\n")).toEqual(["~~~\nx\n```\ny\n~~~", "After."]);
  });

  test("pairs an edit with its most similar new paragraph, not the first one that qualifies", () => {
    const o = ["The budget for the garden project is ten thousand dollars this year."];
    const n = ["The garden project will hire two people this year for the budget work.", "The budget for the garden project is twelve thousand dollars this year."];
    const rows = align(o, n);
    expect(rows).toEqual([{ type: "added", new: 0 }, { type: "changed", old: 0, new: 1 }]);
  });

  test("similarity is high for edits and low for unrelated text", () => {
    expect(similarity("We open the shed on Saturdays.", "We open the shed on Saturdays and Sundays.")).toBeGreaterThan(0.7);
    expect(similarity("Old paragraph that goes away", "A brand new section about insurance")).toBeLessThan(0.2);
  });

  test("aligns in order, pairing edits and keeping every paragraph exactly once", () => {
    const o = blocks(OLD), n = blocks(NEW);
    const rows = align(o, n);
    expect(rows.map((r) => r.type)).toEqual(["same", "changed", "same", "deleted", "added", "same"]);
    expect(coverage(rows, o.length, n.length)).toBe(true);
    expect(coverage([{ type: "same", old: 0, new: 0 }, { type: "same", old: 0, new: 1 }], 1, 2)).toBe(false);
  });

  test("word diff marks only the changed words and escapes html", () => {
    const d = wordDiff("pay <five> dollars", "pay <six> dollars");
    expect(d.left).toBe("pay &lt;<del>five</del>&gt; dollars");
    expect(d.right).toBe("pay &lt;<ins>six</ins>&gt; dollars");
  });

  test("the page is self-contained with labels, counts and a landscape print size", () => {
    const o = blocks(OLD), n = blocks(NEW);
    const html = renderHtml(o, n, align(o, n), { oldLabel: "Draft 1", newLabel: "Draft 2" });
    expect(html).toContain("<th>Draft 1</th>");
    expect(html).toContain("1 changed, 1 added, 1 deleted, 3 unchanged");
    expect(html).toContain("size:A3 landscape");
    expect(html).not.toMatch(/src=|<link|https?:\/\//);
  });

  test("writes html, manifest and pdf, keeping no partial pdf on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dp-"));
    writeFileSync(join(dir, "a.md"), OLD); writeFileSync(join(dir, "b.md"), NEW);
    const ok = await buildDiff({ oldPath: join(dir, "a.md"), newPath: join(dir, "b.md"), out: join(dir, "out"), oldLabel: "A", newLabel: "B", pdf: true, print: async (h, p) => { writeFileSync(p, "%PDF"); return { ok: true }; } });
    expect(ok.ok).toBe(true);
    expect(readdirSync(join(dir, "out")).sort()).toEqual(["diff.html", "diff.pdf", "manifest.json"]);
    expect(JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8"))).toMatchObject({ coverage: true, rows: 6 });
    const bad = await buildDiff({ oldPath: join(dir, "a.md"), newPath: join(dir, "b.md"), out: join(dir, "out2"), pdf: true, print: async () => ({ ok: false, error: "no browser" }) });
    expect(bad.ok).toBe(false);
    expect(bad.pdf_error).toBe("no browser");
    expect(existsSync(join(dir, "out2", "diff.tmp.pdf"))).toBe(false);
    expect((await buildDiff({ oldPath: join(dir, "a.md"), newPath: join(dir, "b.md"), out: join(dir, "out") })).error).toContain("already has files");
    expect((await buildDiff({ oldPath: join(dir, "x.md"), newPath: join(dir, "b.md"), out: join(dir, "o3") })).error).toContain("not found");
    // Require exact closing --- line for frontmatter, split list items, and allow --pdf-only recovery
    expect(blocks("---\nTitle: Roadmap\n--- next section\nBudget is final\n")).toEqual(["---\nTitle: Roadmap\n--- next section\nBudget is final"]);
    expect(blocks("- item one\n- item two\n- item three\n")).toEqual(["- item one", "- item two", "- item three"]);
    const retry = await buildDiff({ out: join(dir, "out2"), pdfOnly: true, noSandbox: true, print: async (_h, p, opts) => { expect(opts.noSandbox).toBe(true); writeFileSync(p, "%PDF"); return { ok: true }; } });
    expect(retry.ok).toBe(true);
    expect(existsSync(join(dir, "out2", "diff.pdf"))).toBe(true);

    // Large 2500-row table with 1 changed row aligns fast via patience anchors without OOM; huge unanchored diffs refuse cleanly
    const tOld = Array.from({ length: 2500 }, (_, i) => "| row " + i + " | val " + i + " |");
    const tNew = [...tOld];
    tNew[1200] = "| row 1200 | UPDATED |";
    const alignedLarge = align(tOld, tNew);
    expect(alignedLarge.filter((r) => r.type === "changed").length).toBe(1);
    const hugeA = Array.from({ length: 2100 }, (_, i) => "alpha " + i);
    const hugeB = Array.from({ length: 2100 }, (_, i) => "beta " + i);
    expect(() => align(hugeA, hugeB)).toThrow(/too large/);
    expect(readFileSync(join(dir, "out2", "diff.html"), "utf8")).toContain("only-changes");
  });
});
