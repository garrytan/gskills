import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extract, markings, parseInfo } from "../../../skills/pdf-ingest/scripts/extract.mjs";

const info = "Title:          Annual Report\nAuthor:         Field Team\nCreationDate:   Mon Jan  5 2026\nPages:          3\nEncrypted:      no\n";

describe("pdf-ingest", () => {
  test("reads pdfinfo output", () => {
    expect(parseInfo(info)).toEqual({ title: "Annual Report", author: "Field Team", created: "Mon Jan  5 2026", pages: 3, encrypted: false });
  });

  test("finds restriction markings at the top or bottom of a page", () => {
    const pages = ["CONFIDENTIAL\nQ3 results\n" + "body\n".repeat(20), "body text mentioning a confidential source in the middle\n".repeat(1).padStart(10) + "\n".repeat(10) + "x\n".repeat(10), "Do not distribute outside the board"];
    expect(markings(pages)).toEqual([{ page: 1, text: "CONFIDENTIAL" }, { page: 3, text: "Do not distribute" }]);
  });

  test("writes page-marked text, lists figures and notes scanned pages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-"));
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    const run = async (file, args) => {
      if (file === "pdfinfo") return { code: 0, stdout: info };
      if (file === "pdftotext") return { code: 0, stdout: "Page one has enough words to count as text.\fPage two also has plenty of text on it.\f  " };
      writeFileSync(args[args.length - 1] + "-001-000.png", "png");
      return { code: 0 };
    };
    const r = await extract(join(dir, "a.pdf"), join(dir, "out"), { run });
    expect(r).toMatchObject({ ok: true, pages: 3, scanned_pages: [3], markings: [] });
    expect(r.figures.length).toBe(1);
    expect(r.notes[0]).toContain("little or no text (3)");
    expect(readFileSync(r.text, "utf8")).toContain("<!-- page 2 -->\nPage two");
  });

  test("stops on unreadable files and over-long documents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-"));
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    expect((await extract(join(dir, "missing.pdf"), dir)).ok).toBe(false);
    expect((await extract(join(dir, "a.pdf"), dir, { run: async () => ({ code: 1 }) })).error).toContain("could not read");
    const long = await extract(join(dir, "a.pdf"), join(dir, "o"), { maxPages: 2, run: async () => ({ code: 0, stdout: info }) });
    expect(long.error).toContain("over the 2-page limit");
    expect(long.error).toContain("--max-pages");
    expect(long.error).not.toContain("--pages ");
    expect(existsSync(join(dir, "o"))).toBe(false);
  });

  test("refuses an output folder whose figures folder it did not make", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-"));
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    mkdirSync(join(dir, "out", "figures"), { recursive: true });
    writeFileSync(join(dir, "out", "figures", "keep.png"), "mine");
    const text = { code: 0, stdout: "Page one has enough words to count as text.\fPage two also has plenty of text on it.\fPage three is long enough as well here." };
    const r = await extract(join(dir, "a.pdf"), join(dir, "out"), { run: async (file) => file === "pdfinfo" ? { code: 0, stdout: info } : file === "pdftotext" ? text : { code: 0 } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(join(dir, "out", "figures") + " already exists");
    expect(readFileSync(join(dir, "out", "figures", "keep.png"), "utf8")).toBe("mine");
    expect(existsSync(join(dir, "out", "text.md"))).toBe(false);
  });

  test("starts each run with an empty figures folder and says when figures could not be extracted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-"));
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    const text = { code: 0, stdout: "Page one has enough words to count as text.\fPage two also has plenty of text on it.\fPage three is long enough as well here." };
    const first = async (file, args) => file === "pdfinfo" ? { code: 0, stdout: info } : file === "pdftotext" ? text : (writeFileSync(args[args.length - 1] + "-001-000.png", "png"), { code: 0 });
    await extract(join(dir, "a.pdf"), join(dir, "out"), { run: first });
    const second = async (file) => file === "pdfinfo" ? { code: 0, stdout: info } : file === "pdftotext" ? text : { code: "ENOENT" };
    const r = await extract(join(dir, "a.pdf"), join(dir, "out"), { run: second });
    expect(r.figures).toEqual([]);
    expect(r.notes.join(" ")).toContain("pdfimages could not extract the figures (it is not installed");
  });
});

describe("pdf-ingest: figures folders from before", () => {
  test("reuses a figures folder an earlier version made, or an empty one", async () => {
    const text = { code: 0, stdout: "Page one has enough words to count as text.\fPage two also has plenty of text on it.\fPage three is long enough as well here." };
    const run = async (file) => file === "pdfinfo" ? { code: 0, stdout: info } : file === "pdftotext" ? text : { code: 0 };
    for (const seed of [["fig-001-000.png", "fig-002-001.png"], []]) {
      const dir = mkdtempSync(join(tmpdir(), "pi-old-"));
      writeFileSync(join(dir, "a.pdf"), "%PDF");
      mkdirSync(join(dir, "out", "figures"), { recursive: true });
      for (const f of seed) writeFileSync(join(dir, "out", "figures", f), "old");
      const r = await extract(join(dir, "a.pdf"), join(dir, "out"), { run });
      expect(r.ok).toBe(true);
      expect(existsSync(join(dir, "out", "figures", ".pdf-ingest"))).toBe(true);
      const kept = readdirSync(join(dir, "out")).filter((f) => f.startsWith("figures.before-"));
      expect(kept.length).toBe(seed.length ? 1 : 0);
      for (const f of seed) expect(readFileSync(join(dir, "out", kept[0], f), "utf8")).toBe("old");
    }
  });

  test("refuses a figures folder that mixes old figures with other files, and a figures path that is a file", async () => {
    const run = async (file) => file === "pdfinfo" ? { code: 0, stdout: info } : file === "pdftotext" ? { code: 0, stdout: "Page one has enough words to count as text." } : { code: 0 };
    const mixed = mkdtempSync(join(tmpdir(), "pi-mixed-"));
    writeFileSync(join(mixed, "a.pdf"), "%PDF");
    mkdirSync(join(mixed, "out", "figures"), { recursive: true });
    for (const f of ["fig-001-000.png", "keep.png"]) writeFileSync(join(mixed, "out", "figures", f), "old");
    const r1 = await extract(join(mixed, "a.pdf"), join(mixed, "out"), { run });
    expect(r1.ok).toBe(false);
    expect(existsSync(join(mixed, "out", "figures", "keep.png"))).toBe(true);
    const file = mkdtempSync(join(tmpdir(), "pi-file-"));
    writeFileSync(join(file, "a.pdf"), "%PDF");
    mkdirSync(join(file, "out"), { recursive: true });
    writeFileSync(join(file, "out", "figures"), "x");
    const r2 = await extract(join(file, "a.pdf"), join(file, "out"), { run });
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain("already exists");
  });

  test("protects unowned text.md, ignores paper titles like Confidential Computing, and handles zero-figure scans", async () => {
    expect(markings(["Confidential Computing: A Survey\nbody", "Privileged access management\nbody"])).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "pi-txt-"));
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    mkdirSync(join(dir, "out"), { recursive: true });
    writeFileSync(join(dir, "out", "text.md"), "existing notes");
    const run = async (f) => f === "pdfinfo" ? { code: 0, stdout: info } : f === "pdftotext" ? { code: 0, stdout: "   \f   \f   " } : { code: 0 };
    const refused = await extract(join(dir, "a.pdf"), join(dir, "out"), { images: false, run });
    expect(refused.ok).toBe(false);
    expect(readFileSync(join(dir, "out", "text.md"), "utf8")).toBe("existing notes");
    const ok = await extract(join(dir, "a.pdf"), join(dir, "fresh"), { images: false, run });
    expect(ok.ok).toBe(true);
    expect(ok.notes.some((n) => n.includes("no embedded raster figures"))).toBe(true);
  });

  test("catches wide -layout padded restriction headers and rejects unowned files inside owned figures dir", async () => {
    const padded = "Q3 2026 Financial Review" + " ".repeat(50) + "CONFIDENTIAL - DO NOT DISTRIBUTE\nBody text here.";
    expect(markings([padded]).length).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "pi-l2-"));
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    mkdirSync(join(dir, "out", "figures"), { recursive: true });
    writeFileSync(join(dir, "out", "figures", ".pdf-ingest"), "made by pdf-ingest\n");
    writeFileSync(join(dir, "out", "figures", "user-keep.txt"), "keep");
    const run = async (f) => f === "pdfinfo" ? { code: 0, stdout: info } : f === "pdftotext" ? { code: 0, stdout: "Hello world text content" } : { code: 0 };
    const r = await extract(join(dir, "a.pdf"), join(dir, "out"), { run });
    expect(r.ok).toBe(false);
    expect(existsSync(join(dir, "out", "figures", "user-keep.txt"))).toBe(true);
    const sdir = mkdtempSync(join(tmpdir(), "pi-sym-"));
    writeFileSync(join(sdir, "a.pdf"), "%PDF");
    const victim = join(sdir, "victim.txt");
    writeFileSync(victim, "DO-NOT-TRUNCATE");
    mkdirSync(join(sdir, "out"), { recursive: true });
    writeFileSync(join(sdir, "out", ".pdf-ingest-out"), "made by pdf-ingest\n");
    symlinkSync(victim, join(sdir, "out", "text.md"));
    const sr = await extract(join(sdir, "a.pdf"), join(sdir, "out"), { images: false, run });
    expect(sr.ok).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("DO-NOT-TRUNCATE");
    expect(lstatSync(join(sdir, "out", "text.md")).isSymbolicLink()).toBe(false);
  });
});
