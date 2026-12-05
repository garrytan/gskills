import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { markdownToPdf } from "../../lib/pdf.mjs";

const dir = mkdtempSync(join(tmpdir(), "gskills-pdf-"));
const md = join(dir, "in.md");
writeFileSync(md, "# Title\n\nBody.\n");

test("markdownToPdf runs pandoc once with the chosen engine", async () => {
  const calls = [];
  const run = async (file, args) => { calls.push({ file, args }); return { code: 0, stdout: "", stderr: "" }; };
  const r = await markdownToPdf(md, join(dir, "out.pdf"), { title: "Notes", env: {}, run });
  expect(r).toMatchObject({ ok: true, engine: "typst" });
  expect(calls).toHaveLength(1);
  expect(calls[0].file).toBe("pandoc");
  expect(calls[0].args).toContain("--pdf-engine=typst");
  expect(calls[0].args).toContain("title=Notes");
  expect(calls[0].args).toContain("--sandbox");
  await markdownToPdf(md, join(dir, "out.pdf"), { env: { GSKILLS_PDF_ENGINE: "weasyprint" }, run });
  expect(calls[1].args).toContain("--pdf-engine=weasyprint");
});

test("missing tools, unknown engines and missing input are clear results", async () => {
  expect(await markdownToPdf(md, join(dir, "o.pdf"), { env: {}, run: async () => ({ code: "ENOENT" }) })).toMatchObject({ ok: false, missing: "pandoc" });
  expect((await markdownToPdf(md, join(dir, "o.pdf"), { engine: "rm -rf", env: {}, run: async () => ({ code: 0 }) })).error).toContain("unknown PDF engine");
  expect((await markdownToPdf(join(dir, "absent.md"), join(dir, "o.pdf"), { env: {} })).error).toContain("not found");
  expect((await markdownToPdf(md, join(dir, "o.pdf"), { env: {}, run: async () => ({ code: 43, stderr: "bad font" }) })).error).toContain("bad font");
});

// What pandoc 3.1.3 (Ubuntu 24.04's package) prints with typst 0.14 or newer.
const OLD_PANDOC_STDERR = [
  "error: font fallback list must not be empty",
  "   ┌─ /tmp/input.typ:33:16",
  "   │",
  "33 │   set text(font: (),",
  "   │                  ^^",
  "",
  "Error producing PDF.",
  "   │                  ^^^^",
].join("\n");

test("a failed PDF keeps the line that says why, not only pandoc's last lines", async () => {
  const run = async (file, args) => (args[0] === "--version" ? { code: 0, stdout: "pandoc 3.1.3\nFeatures: +server +lua\n" } : { code: 83, stdout: "", stderr: OLD_PANDOC_STDERR });
  const r = await markdownToPdf(md, join(dir, "o.pdf"), { env: {}, run });
  expect(r).toMatchObject({ ok: false, pandocVersion: "3.1.3", needsPandoc: "3.8.3" });
  expect(r.error).toContain("font fallback list must not be empty");
  expect(r.error).toContain("pandoc 3.1.3");
  expect(r.error).toContain("pandoc 3.8.3 or newer");
  const latex = await markdownToPdf(md, join(dir, "o.pdf"), { env: {}, run: async () => ({ code: 43, stderr: "! LaTeX Error: File `unicode-math.sty' not found.\n" + "l.12 noise\n".repeat(40) + "Error producing PDF." }) });
  expect(latex.error).toContain("unicode-math.sty");
  expect(latex.pandocVersion).toBeUndefined();
});
