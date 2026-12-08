import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { absolutizeImages, hasLoginUrl, renderPdf, prepare, qcPdf, qcText, sanitize, splitFrontmatter } from "../../../skills/render-pdf/scripts/render-pdf.mjs";

describe("render-pdf", () => {
  test("splits frontmatter and reads simple fields", () => {
    const r = splitFrontmatter("---\ntitle: \"Q3 review\"\ntags: [a, b]\n---\n# Body\n");
    expect(r.meta.title).toBe("Q3 review");
    expect(r.body).toBe("# Body\n");
    expect(splitFrontmatter("no frontmatter").body).toBe("no frontmatter");
  });

  test("uses the frontmatter title only when the body has no heading", () => {
    expect(prepare("---\ntitle: T\n---\nText").title).toBe("T");
    expect(prepare("---\ntitle: T\n---\n\n# Own heading\nText").title).toBeUndefined();
  });

  test("replaces emoji the fonts can't draw", () => {
    expect(sanitize("Done \u2705 and \u274c\ufe0f, ship \u{1F680}!")).toBe("Done [yes] and [no], ship!");
    expect(prepare("Hi \u{1F680}", { keepEmoji: true }).markdown).toContain("\u{1F680}");
  });

  test("makes relative image paths absolute and leaves URLs alone", () => {
    expect(absolutizeImages("![a](img/x.png) ![b](https://example.com/y.png) ![c](/abs/z.png)", "/base")).toBe("![a](/base/img/x.png) ![b](https://example.com/y.png) ![c](/abs/z.png)");
  });

  test("flags raw markdown, boxes, blank pages and leaked frontmatter", () => {
    const w = qcText(["title: X\nHello **bold", "", "a \uFFFD b", "| a | b |\n|---|---|"]);
    expect(w).toEqual([
      "page 1 shows raw Markdown (** or ](link) or #)",
      "page 1 shows frontmatter fields as text",
      "page 2 has no text (blank, or only images)",
      "page 3 has missing-glyph boxes or replacement characters",
      "page 4 shows a table as raw text",
    ]);
  });

  test("reads pages and previews through poppler, and says when it is missing", async () => {
    const calls = [];
    const run = async (file, args) => { calls.push(file); if (file === "pdfinfo") return { code: 0, stdout: "Pages:          2\n" }; if (file === "pdftotext") return { code: 0, stdout: "One\fTwo\f" }; return { code: 0 }; };
    const r = await qcPdf("x.pdf", { run });
    expect(r).toEqual({ pages: 2, warnings: [], previews: [] });
    expect(calls).toEqual(["pdfinfo", "pdftotext"]);
    expect((await qcPdf("x.pdf", { run: async () => ({ code: "ENOENT" }) })).skipped).toContain("not installed");
  });

  test("renders through a temp file and never replaces the output on failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mp-"));
    writeFileSync(join(dir, "a.md"), "---\ntitle: A\n---\nHello \u{1F680}");
    writeFileSync(join(dir, "a.pdf"), "old");
    let seen;
    const fail = await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf: async (i) => { seen = readFileSync(i, "utf8"); return { ok: false, error: "pandoc is not installed", missing: "pandoc" }; }, qc: async () => ({}) });
    expect(fail).toMatchObject({ ok: false, missing: "pandoc" });
    expect(seen).toBe("Hello");
    expect(readFileSync(join(dir, "a.pdf"), "utf8")).toBe("old");
    const ok = await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf: async (_i, o, opts) => { writeFileSync(o, "%PDF-" + "x".repeat(600)); return { ok: true, engine: "typst", title: opts.title }; }, qc: async () => ({ pages: 1, warnings: [] }) });
    expect(ok).toMatchObject({ ok: true, title: "A", qc: { pages: 1 } });
    expect(readFileSync(join(dir, "a.pdf"), "utf8")).toStartWith("%PDF-");
    expect(readdirSync(dir).sort()).toEqual(["a.md", "a.pdf"]);
  });

  test("refuses login addresses and keeps the old file when the check cannot read the new one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mp-"));
    const pass = ["hun", "ter2"].join("");
    writeFileSync(join(dir, "a.md"), "See ![x](https://me:" + pass + "@example.com/a.png)");
    writeFileSync(join(dir, "a.pdf"), "old");
    const login = await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf: async () => { throw new Error("should not render"); } });
    expect(login.ok).toBe(false);
    expect(login.error).not.toContain(pass);
    expect(hasLoginUrl("mail me at mailto:a@example.com or see https://example.com/@team")).toBe(false);
    expect(hasLoginUrl("[x](//me@example.com/)")).toBe(true);
    expect(hasLoginUrl("clone ssh://" + "git" + "@" + "example.com/owner/repo.git")).toBe(false);
    expect(hasLoginUrl("https://" + "token" + "@" + "example.com/owner/repo.git")).toBe(true);
    expect(hasLoginUrl("ssh://git:pw@example.com/repo")).toBe(true);
    expect(prepare("![c](growth-50%.png)", { baseDir: "/d" }).markdown).toBe("![c](/d/growth-50%.png)");
    writeFileSync(join(dir, "a.md"), "fine");
    const bad = await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf: async (_i, o) => { writeFileSync(o, "%PDF-" + "x".repeat(600)); return { ok: true }; }, qc: async () => ({ error: "pdfinfo could not read the PDF" }) });
    expect(bad.ok).toBe(false);
    expect(readFileSync(join(dir, "a.pdf"), "utf8")).toBe("old");
    expect(readdirSync(dir).sort()).toEqual(["a.md", "a.pdf"]);
  });

  test("an empty render is an error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mp-"));
    writeFileSync(join(dir, "a.md"), "x");
    const r = await renderPdf(join(dir, "a.md"), join(dir, "b.pdf"), { toPdf: async (_i, o) => { writeFileSync(o, ""); return { ok: true }; } });
    expect(r.ok).toBe(false);
    expect(existsSync(join(dir, "b.pdf"))).toBe(false);
  });
});

describe("render-pdf follow-up fixes", () => {
  test("keeps image links working when a folder or file name has a space", () => {
    expect(absolutizeImages("![a](my%20img.png)", "/tmp/My Docs")).toBe("![a](</tmp/My Docs/my img.png>)");
    expect(absolutizeImages("![a](<my img.png> \"cap\")", "/tmp/My Docs")).toBe("![a](</tmp/My Docs/my img.png> \"cap\")");
    expect(absolutizeImages("![a](https://example.com/x.png)", "/tmp")).toBe("![a](https://example.com/x.png)");
  });

  test("reads a leading horizontal rule as text, not frontmatter", () => {
    const md = "---\n# Intro\nSome text.\n---\nMore.\n";
    expect(splitFrontmatter(md)).toEqual({ meta: {}, body: md });
    expect(splitFrontmatter("---\ntitle: Real\ntags:\n  - a\n---\nBody\n").meta.title).toBe("Real");
  });

  test("keeps a frontmatter block with a comment, a dotted key or a key with a space out of the body", () => {
    const md = "---\ntitle: Real\n# kept private\nsource.url: https://example.com/a\nRelated People: someone\n---\nBody\n";
    const r = splitFrontmatter(md);
    expect(r.meta.title).toBe("Real");
    expect(r.body).toBe("Body\n");
  });

  test("keeps an opening section between two rules in the body when it starts with a heading", () => {
    const md = "---\n# Heading\n> Decision: Roll back\n---\nMore.\n";
    expect(splitFrontmatter(md)).toEqual({ meta: {}, body: md });
  });

  test("strips a leading block that starts with a comment or has keys like og:image", () => {
    const r = splitFrontmatter("---\n# owner notes\ntitle: Q3 plan\nog:image: https://example.com/x.png\nt\u00edtulo: plan\n---\nBody\n");
    expect(r.body).toBe("Body\n");
    expect(r.meta.title).toBe("Q3 plan");
    expect(r.commentFirst).toBe(true);
  });

  test("keeps the old PDF when a page check could not run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-fix-"));
    writeFileSync(join(dir, "a.md"), "# A\n\ntext\n");
    writeFileSync(join(dir, "a.pdf"), "OLD");
    const toPdf = async (_md, out) => { writeFileSync(out, "%PDF-" + "x".repeat(600)); return { ok: true, engine: "stub" }; };
    for (const qc of [async () => ({ error: "pdftotext could not read the PDF, so its text was not checked" }), async () => ({ skipped: "poppler is not installed" })]) {
      const r = await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf, qc, previews: false });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("existing output was left as it was");
      expect(readFileSync(join(dir, "a.pdf"), "utf8")).toBe("OLD");
    }
    const fresh = await renderPdf(join(dir, "a.md"), join(dir, "new.pdf"), { toPdf, qc: async () => ({ skipped: "poppler is not installed" }), previews: false });
    expect(fresh.ok).toBe(true);
    const info = { code: 0, stdout: "Pages: 1\n" };
    expect((await qcPdf("x.pdf", { run: async (f) => (f === "pdfinfo" ? info : { code: 1, stdout: "" }) })).error).toContain("pdftotext");
    expect((await qcPdf("x.pdf", { previews: join(dir, "pv"), run: async (f) => (f === "pdfinfo" ? info : f === "pdftotext" ? { code: 0, stdout: "text" } : { code: 1 }) })).error).toContain("pdftoppm");
  });

  test("finds a login behind a second @ or an encoded colon, and allows a plain git user", () => {
    const pw = ["p", "w"].join("");
    expect(hasLoginUrl("ssh://git@example.com:" + pw + "@evil.example/r")).toBe(true);
    expect(hasLoginUrl("ssh://git%3A" + pw + "@example.com/r")).toBe(true);
    expect(hasLoginUrl("sftp://deploy@example.com/r")).toBe(false);
    expect(hasLoginUrl("Use //@ts-check at the top")).toBe(false);
  });
});

describe("render-pdf: an opening block of labels", () => {
  test("says so when a block of Label: text lines is left out as frontmatter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rp-labels-"));
    writeFileSync(join(dir, "a.md"), "---\nNote: this is prose\nOwner: Jane\n---\nBody\n");
    const toPdf = async (_md, out) => { writeFileSync(out, "%PDF-" + "x".repeat(600)); return { ok: true, engine: "stub" }; };
    const r = await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf, qc: async () => ({ pages: 1, warnings: [] }), previews: false });
    expect(r.ok).toBe(true);
    expect(r.note).toContain("read as frontmatter");
    expect(r.note).not.toContain("Owner");
    const plain = await renderPdf((writeFileSync(join(dir, "b.md"), "---\ntitle: Real\n---\nBody\n"), join(dir, "b.md")), join(dir, "b.pdf"), { toPdf, qc: async () => ({ pages: 1, warnings: [] }), previews: false });
    expect(plain.note).toBeUndefined();
  });
});

describe("render-pdf: symbols that are not emoji", () => {
  test("keeps the copyright, registered and trademark signs", () => {
    expect(sanitize("Acme\u00ae Widget\u2122 \u00a9 2026 \ud83d\ude80")).toBe("Acme\u00ae Widget\u2122 \u00a9 2026");
  });

  test("preserves fenced code blocks and hard line breaks, skips code lines in QC, and protects existing PDFs without --overwrite", async () => {
    expect(sanitize("line one  \n```py\n# ok ✅\ndef f(**kwargs): pass\n```")).toBe("line one  \n```py\n# ok ✅\ndef f(**kwargs): pass\n```");
    expect(qcText(["# install deps\ndef f(**kwargs): pass"], { codeLines: new Set(["# install deps", "def f(**kwargs): pass"]) })).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "rp-over-"));
    writeFileSync(join(dir, "a.md"), "# A\n\ntext\n");
    writeFileSync(join(dir, "a.pdf"), "OLD");
    const toPdf = async (_md, out) => { writeFileSync(out, "%PDF-" + "x".repeat(600)); return { ok: true, engine: "stub" }; };
    const qc = async () => ({ pages: 1, warnings: [] });
    expect((await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf, qc, previews: false, overwrite: false })).ok).toBe(false);
    expect(readFileSync(join(dir, "a.pdf"), "utf8")).toBe("OLD");
    expect((await renderPdf(join(dir, "a.md"), join(dir, "a.pdf"), { toPdf, qc, previews: false, overwrite: true })).ok).toBe(true);
  });
});

describe("render-pdf loop-2 hardening", () => {
  test("preserves math arrows and inline code in sanitize, strips orphan skin-tone modifiers, and enforces same-file/PDF-ext/image confinement", async () => {
    expect(sanitize("A \u2194 B and `x \u2194 y` \u25b6 play \u2139 info \u{1F44D}\u{1F3FD} 1\ufe0f\u20e3")).toBe("A \u2194 B and `x \u2194 y` \u25b6 play \u2139 info 1");
    expect(absolutizeImages("```md\n![a](pic.png)\n```\n", "/base")).toBe("```md\n![a](pic.png)\n```\n");
    const dir = mkdtempSync(join(tmpdir(), "rp-l2-"));
    const md = join(dir, "doc.md");
    writeFileSync(md, "# Hi\n");
    expect((await renderPdf(md, md)).ok).toBe(false);
    expect((await renderPdf(md, join(dir, "doc.txt"))).ok).toBe(false);
    writeFileSync(md, "# Hi\n\n![esc](../secret.png)\n");
    expect((await renderPdf(md, join(dir, "doc.pdf"))).ok).toBe(false);
    const pw = ["p", "w"].join("");
    expect(hasLoginUrl("```\ngit clone https://deploy:" + pw + "@git.example.com/repo\n```")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/r.pdf?X-Amz-Signature=abc123&access_token=zzz")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?accessToken=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?clientSecret=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?sessionToken=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?access%5Ftoken=abc")).toBe(true);
    const b1 = [];
    absolutizeImages("![pic][r1]\n\n[r1]:\n  https://evil.example/a.png\n", dir, { confine: true, blocked: b1 });
    expect(b1.length).toBe(1);
    const b2 = [];
    absolutizeImages("![pic]( https://evil.example/b.png )\n", dir, { confine: true, blocked: b2 });
    expect(b2.length).toBe(1);
    const b3 = [];
    absolutizeImages('<img\n  src="https://evil.example/c.png"\n  srcset="https://evil.example/d.png 2x">\n', dir, { confine: true, blocked: b3 });
    expect(b3.length).toBe(2);
    expect(hasLoginUrl("```\ncurl https://files.example.com/r.pdf?access_token=zzz\n```")).toBe(true);
    expect(hasLoginUrl("https://example.com/page?sort=asc&page=2")).toBe(false);
  });
});
