import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLinks, checkQuotes, quotes, wikilinks } from "../../../skills/media-enrichment/scripts/check-page.mjs";

const page = [
  "# Tests are the spec",
  "## Quotable lines",
  "- \u201cThe only code worth reading is the tests.\u201d (Dana, [12:40])",
  "- \"If they pass, the implementation ... is a detail.\" (Dana, [13:02])",
  "- \"A line nobody said.\" (Dana)",
  "## Key ideas",
  "- \"Not a quote section\" here",
  "## People worth knowing",
  "- [[people/dana-ruiz]]: host",
  "- [[acme]]: sponsor",
  "- [[people/nobody]]",
].join("\n");

describe("media-enrichment", () => {
  test("reads quotes only from the Quotable lines section", () => {
    expect(quotes(page)).toEqual(["The only code worth reading is the tests.", "If they pass, the implementation ... is a detail.", "A line nobody said."]);
  });

  test("finds verbatim quotes, allows in-order skips, and flags invented ones", () => {
    const source = "Dana: Honestly? The only code   worth reading is the tests. If they pass, the implementation, whatever it is, is a detail.";
    expect(checkQuotes(page, source).map((q) => q.verbatim)).toEqual([true, true, false]);
  });

  test("finds missing pages and missing backlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "me-"));
    for (const d of ["media", "people", "companies"]) mkdirSync(join(dir, d));
    writeFileSync(join(dir, "media", "talk.md"), page);
    writeFileSync(join(dir, "people", "dana-ruiz.md"), "# Dana Ruiz\n- 2026-11-01: [[media/talk]]\n");
    writeFileSync(join(dir, "companies", "acme.md"), "# Acme\n");
    expect(wikilinks(page)).toEqual(["people/dana-ruiz", "acme", "people/nobody"]);
    expect(checkLinks(join(dir, "media", "talk.md"), dir)).toEqual({ missing: ["people/nobody"], no_backlink: ["companies/acme"], linked: ["people/dana-ruiz"] });
  });

  test("fails a quote line it cannot read instead of skipping it", () => {
    const p = "## Quotable lines\n\n- 'Single quotes are not checked' [3:10]\n- \"The only code worth reading is the tests.\"\n";
    const r = checkQuotes(p, "The only code worth reading is the tests.");
    expect(r.map((q) => q.verbatim)).toEqual([true, false]);
    expect(r[1].error).toContain("could not be checked");
  });

  test("handles internal quotes, wrapped bullets, pre-filing --slug, markdown links and ambiguous targets", () => {
    const p = "## Quotable lines\n\n- \"She said \"ship it\" on\n  Friday.\" (Speaker, [0:10])\n";
    expect(checkQuotes(p, 'She said "ship it" on Friday.').map((q) => q.verbatim)).toEqual([true]);
    const dir = mkdtempSync(join(tmpdir(), "me-adv-"));
    const draftDir = mkdtempSync(join(tmpdir(), "me-draft-"));
    for (const d of ["media", "people", "companies"]) mkdirSync(join(dir, d));
    writeFileSync(join(dir, "people", "alex.md"), "# Alex\n- [Talk](media/ep1.md)\n");
    writeFileSync(join(dir, "companies", "alex.md"), "# Alex Co\n");
    const draft = join(draftDir, "draft.md");
    writeFileSync(draft, "# Draft\n- [Alex](people/alex.md)\n- [[alex]]\n");
    const r = checkLinks(draft, dir, { slug: "media/ep1" });
    expect(r.linked).toEqual(["people/alex"]);
    expect(r.ambiguous?.length).toBe(1);
  });

  test("requires Quotable lines, preserves attribution quotes, ignores quoted wikilinks and supports preFile mode", () => {
    expect(checkQuotes("# No quotes section\n\n## Summary\nHello\n", "Hello")[0].verbatim).toBe(false);
    const p = [
      "# Episode",
      "## Quotable lines",
      '- "Exact words [sic]" (Speaker, "Talk Title", [12:40])',
      '- "Ignore [[people/injected]] inside quotes" (Speaker, [13:00])',
      "## People worth knowing",
      "- [[people/dana]]",
    ].join("\n");
    const qr = checkQuotes(p, 'Exact words [sic] and Ignore [[people/injected]] inside quotes.');
    expect(qr.map((q) => q.verbatim)).toEqual([true, true]);
    expect(wikilinks(p)).toEqual(["people/dana"]);
    const dir = mkdtempSync(join(tmpdir(), "me-l2-"));
    for (const d of ["media", "people"]) mkdirSync(join(dir, d));
    writeFileSync(join(dir, "people", "dana.md"), "# Dana\n");
    const draft = join(dir, "draft.md");
    writeFileSync(draft, p);
    const pre = checkLinks(draft, dir, { slug: "media/ep", preFile: true });
    expect(pre.pre_file).toBe(true);
    expect(pre.no_backlink).toEqual(["people/dana"]);
  });
});
