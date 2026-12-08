import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokenAnchors, buildDocument, carriesLogin, exportCompendium, slugify, stripFrontmatter } from "../../../skills/compendium-export/scripts/export.mjs";

const fakeLogin = (user, pass) => [user, pass].join(":") + "@";
const param = (...parts) => parts.join("");

function folder() {
  const root = mkdtempSync(join(tmpdir(), "ce-"));
  const dir = join(root, "tool-sheds");
  mkdirSync(join(dir, "summaries"), { recursive: true });
  mkdirSync(join(dir, "sources"), { recursive: true });
  writeFileSync(join(dir, "compendium.md"), "---\ntitle: Shared tool sheds\n---\n# Shared tool sheds\n\nSee [the survey](summaries/01-survey.md) and [the guide](research/tool-sheds/summaries/02-guide), the [index](index) and [the web](https://www.example.com/a).\n\n## Findings\n\nThey work.\n");
  writeFileSync(join(dir, "summaries", "01-survey.md"), "---\ntitle: Neighbourhood survey\nsource_url: https://www.example.com/survey\n---\n# Neighbourhood survey\n\nBack to [the guide](../summaries/02-guide.md).\n\n## Method\n\nAsked people.\n");
  writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\nRules.\n");
  writeFileSync(join(dir, "sources", "01-survey.md"), "# Neighbourhood survey\n\nRaw text.\n");
  return dir;
}

describe("compendium-export", () => {
  test("strips frontmatter and makes GitHub-style anchors", () => {
    expect(stripFrontmatter("---\ntitle: \"X\"\n---\nbody")).toEqual({ data: { title: "X" }, body: "body" });
    expect(slugify("Source 01: Neighbourhood survey!")).toBe("source-01-neighbourhood-survey");
  });

  test("merges synthesis and summaries, rewrites internal links and keeps web links", () => {
    const d = buildDocument(folder());
    expect(d.ok).toBe(true);
    expect(d.title).toBe("Shared tool sheds");
    expect(d.sections).toBe(2);
    expect(d.markdown).toContain("[the survey](#source-01-neighbourhood-survey)");
    expect(d.markdown).toContain("[the guide](#source-02-lending-guide)");
    expect(d.markdown).toContain("[the web](https://www.example.com/a)");
    expect(d.markdown).toContain("Original: <https://www.example.com/survey>");
    expect(d.markdown).toContain("### Findings");
    expect(d.markdown).not.toContain("title: Shared");
    expect(d.delinked).toEqual(["compendium.md: index"]);
    expect(d.markdown).toContain("the index and");
    expect(d.broken).toEqual([]);
    expect(d.markdown).not.toContain("Raw text.");
    expect(buildDocument(folder(), { includeSources: true }).markdown).toContain("## Source text 01: Neighbourhood survey");
  });

  test("finds links to sections that do not exist, counting repeated headings", () => {
    expect(brokenAnchors("# A\n## A\n[x](#a-1) [y](#b)")).toEqual(["b"]);
  });

  test("renders PDF and Word through injected runners and keeps only finished files", async () => {
    const dir = folder();
    const calls = [];
    const toPdf = async (input, output) => { calls.push(["pdf", input]); writeFileSync(output, "%PDF"); return { ok: true, path: output }; };
    const run = async (file, args) => { if (file === "git") return { code: 0, stdout: "https://github.com/example/notes.git\n" }; calls.push([file, args[2]]); writeFileSync(args[args.indexOf("-o") + 1], "docx"); return { code: 0 }; };
    const r = await exportCompendium(dir, { toPdf, run });
    expect(r.ok).toBe(true);
    expect(Object.keys(r.files).sort()).toEqual(["docx", "markdown", "pdf"]);
    expect(readdirSync(join(dir, "export")).sort()).toEqual(["tool-sheds-compendium.docx", "tool-sheds-compendium.md", "tool-sheds-compendium.pdf"]);
    expect(calls[1]).toEqual(["pandoc", "--to=docx"]);
  });

  test("stops when it can't tell which notes repository to keep out, unless told", async () => {
    const dir = folder();
    const toPdf = async (input, output) => { writeFileSync(output, "%PDF"); return { ok: true }; };
    const run = async (file, args) => { if (file === "git") return { code: 1 }; writeFileSync(args[args.indexOf("-o") + 1], "docx"); return { code: 0 }; };
    const r = await exportCompendium(dir, { toPdf, run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("--notes-repo");
    expect(readdirSync(dir).includes("export")).toBe(false);
    expect((await exportCompendium(dir, { toPdf, run, notesRepo: "https://github.com/example/notes" })).ok).toBe(true);
    expect((await exportCompendium(dir, { toPdf, run, noNotesRepo: true, out: join(dir, "export", "second") })).ok).toBe(true);
  });

  test("a folder git doesn't track, or a remote it can't read, gets its own stop", async () => {
    const dir = folder();
    const toPdf = async (input, output) => { writeFileSync(output, "%PDF"); return { ok: true }; };
    const untracked = async (file, args) => file === "git" ? { code: 0, stdout: args.includes("ls-files") ? "" : "https://github.com/example/notes.git\n" } : { code: 0 };
    const a = await exportCompendium(dir, { toPdf, run: untracked });
    expect(a.ok).toBe(false);
    expect(a.error).toContain("isn't tracked");
    const odd = async (file, args) => file === "git" ? { code: 0, stdout: args.includes("ls-files") ? "index.md\n" : "/srv/notes.git\n" } : { code: 0 };
    const b = await exportCompendium(dir, { toPdf, run: odd });
    expect(b.ok).toBe(false);
    expect(b.error).toContain("isn't an address");
    expect(readdirSync(dir).includes("export")).toBe(false);
  });

  test("a failed format writes nothing, and an earlier export is never replaced unasked", async () => {
    const dir = folder();
    const r = await exportCompendium(dir, { formats: ["pdf", "docx"], toPdf: async () => ({ ok: false, error: "pandoc is not installed" }), run: async () => ({ code: "ENOENT" }), noNotesRepo: true });
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(["PDF: pandoc is not installed", "Word: pandoc is not installed"]);
    expect(readdirSync(join(dir, "export"))).toEqual([]);
    expect((await exportCompendium(join(dir, "nope"))).ok).toBe(false);
    const toPdf = async (input, output) => { writeFileSync(output, "%PDF-" + readFileSync(input, "utf8").length); return { ok: true }; };
    const run = async (file, args) => { if (file === "git") return { code: 0, stdout: "https://github.com/example/notes.git\n" }; writeFileSync(args[args.indexOf("-o") + 1], "docx"); return { code: 0 }; };
    expect((await exportCompendium(dir, { toPdf, run })).ok).toBe(true);
    const first = readFileSync(join(dir, "export", "tool-sheds-compendium.pdf"), "utf8");
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\nNew rules, longer text.\n");
    const again = await exportCompendium(dir, { toPdf, run });
    expect(again.ok).toBe(false);
    expect(again.error).toContain("already exists");
    expect((await exportCompendium(dir, { toPdf: async () => ({ ok: false, error: "boom" }), run, overwrite: true })).ok).toBe(false);
    expect(readFileSync(join(dir, "export", "tool-sheds-compendium.pdf"), "utf8")).toBe(first);
    expect((await exportCompendium(dir, { toPdf, run, overwrite: true })).ok).toBe(true);
    expect(readFileSync(join(dir, "export", "tool-sheds-compendium.pdf"), "utf8")).not.toBe(first);
    expect(readdirSync(join(dir, "export")).filter((f) => f.startsWith("."))).toEqual([]);
  });

  test("maps section links to the right page's heading, even when headings repeat", () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\n## Method\n\nBorrow. See [above](#method) and [the survey method](01-survey.md#method).\n");
    const d = buildDocument(dir);
    expect(d.markdown).toContain("[above](#method-1)");
    expect(d.markdown).toContain("[the survey method](#method)");
    expect(d.broken).toEqual([]);
  });

  test("refuses links that carry a login and delinks absolute links into the notes repository", () => {
    expect(carriesLogin("https://" + fakeLogin("user", "pw") + "example.com/x")).toBe(true);
    expect(carriesLogin("https://example.com/x?token=abc")).toBe(true);
    expect(carriesLogin("https://example.com/x?page=2")).toBe(false);
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "---\nsource_url: https://" + fakeLogin("me", "secret") + "example.com/guide\n---\n# Lending guide\n");
    const bad = buildDocument(dir);
    expect(bad.ok).toBe(false);
    expect(bad.error).not.toContain("secret");
    expect(bad.login).toEqual(["summaries/02-guide.md"]);
    const dir2 = folder();
    writeFileSync(join(dir2, "summaries", "02-guide.md"), "# Lending guide\n\nSee [my notes](https://github.com/acme/notes/blob/main/people/x.md).\n");
    const d = buildDocument(dir2, { notesBase: "https://github.com/acme/notes" });
    expect(d.markdown).toContain("See my notes.");
    expect(d.delinked).toContain("summaries/02-guide.md: https://github.com/acme/notes/blob/main/people/x.md");
  });

  test("drops notes repository links in reference links, autolinks, bare addresses and the Original line", () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "---\nsource_url: https://github.com/acme/notes/blob/main/people/b.md\n---\n# Lending guide\n\nSee [my notes][n] and [n], also <https://github.com/acme/notes/blob/main/people/c.md> and www.github.com/acme/notes/blob/main/people/d.md. Keep [the web](https://www.example.com/a) and <https://www.example.com/b>.\n\n[n]: https://github.com/acme/notes/blob/main/people/a.md \"Mine\"\n");
    const d = buildDocument(dir, { notesBase: "https://github.com/acme/notes" });
    expect(d.ok).toBe(true);
    expect(d.markdown).not.toContain("acme/notes");
    expect(d.markdown).toContain("See my notes and n, also  and .");
    expect(d.markdown).toContain("[the web](https://www.example.com/a) and <https://www.example.com/b>");
    expect(d.delinked).toEqual(expect.arrayContaining(["summaries/02-guide.md: https://github.com/acme/notes/blob/main/people/a.md", "summaries/02-guide.md: https://github.com/acme/notes/blob/main/people/b.md", "summaries/02-guide.md: https://github.com/acme/notes/blob/main/people/c.md", "summaries/02-guide.md: www.github.com/acme/notes/blob/main/people/d.md"]));
  });

  test("drops links to the notes repository root", () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "---\nsource_url: https://github.com/acme/notes\n---\n# Lending guide\n\nSee [the repo](https://github.com/acme/notes), <https://github.com/acme/notes/> and https://github.com/acme/notes.git. Keep [other](https://github.com/acme/notes-public/a.md).\n");
    const d = buildDocument(dir, { notesBase: "https://github.com/acme/notes" });
    expect(d.ok).toBe(true);
    expect(d.markdown).not.toMatch(/acme\/notes(?!-public)/);
    expect(d.markdown).toContain("See the repo,  and .");
    expect(d.markdown).toContain("[other](https://github.com/acme/notes-public/a.md)");
  });

  test("drops a notes repository reference definition written in angle brackets with a space", () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\nSee [spaced][s].\n\n[s]: <https://github.com/acme/notes/blob/main/my file.md> \"Mine\"\n");
    const d = buildDocument(dir, { notesBase: "https://github.com/acme/notes" });
    expect(d.markdown).not.toContain("my file");
    expect(d.markdown).toContain("See spaced.");
    expect(d.delinked).toContain("summaries/02-guide.md: https://github.com/acme/notes/blob/main/my file.md");
  });

  test("spots signed addresses and tokens after the # as logins", () => {
    expect(carriesLogin("https://b.example.com/f?X-Amz-Credential=a&" + param("X-Amz-", "Signature") + "=b")).toBe(true);
    expect(carriesLogin("https://s.example.com/f?" + param("X-Goog-", "Signature") + "=1")).toBe(true);
    expect(carriesLogin("https://app.example.com/cb#" + param("access_", "token") + "=abc")).toBe(true);
    expect(carriesLogin("https://example.com/?" + param("client_", "secret") + "=1")).toBe(true);
    expect(carriesLogin("https://example.com/?" + param("refresh_", "token") + "=1")).toBe(true);
    expect(carriesLogin("https://example.com/?page=2&monkey=1#top")).toBe(false);
    expect(carriesLogin("https://en.wikipedia.org/wiki/Public-key_cryptography#Digital_signature")).toBe(false);
    expect(carriesLogin("https://example.com/docs#api-key")).toBe(false);
    expect(carriesLogin("https://example.com/list?sort_key=name")).toBe(false);
    expect(carriesLogin("https://example.com/?" + param("to", "ken") + "=")).toBe(false);
  });

  test("refuses a login in an autolink or a reference definition, not only in inline links", () => {
    for (const body of ["See <https://example.com/x?" + param("to", "ken") + "=abc>.", "See [the doc][d].\n\n[d]: https://" + fakeLogin("me", "hunter2") + "example.com/doc"]) {
      const dir = folder();
      writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\n" + body + "\n");
      const r = buildDocument(dir);
      expect(r.ok).toBe(false);
      expect(r.login).toEqual(["summaries/02-guide.md"]);
      expect(JSON.stringify(r)).not.toContain("hunter2");
    }
  });

  test("replaces images with a visible note and lists them", () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\n![Shed floor plan](img/plan.png?w=2)\n\n![](https://www.example.com/x.png)\n\n![Map][m]\n\n[m]: img/map.png\n");
    const d = buildDocument(dir);
    expect(d.ok).toBe(true);
    expect(d.markdown).toContain("*[Image not included: Shed floor plan]*");
    expect(d.markdown).toContain("*[Image not included]*");
    expect(d.markdown).not.toContain("plan.png");
    expect(d.markdown).toContain("*[Image not included: Map]*");
    expect(d.images).toEqual(["summaries/02-guide.md: [m]", "summaries/02-guide.md: img/plan.png", "summaries/02-guide.md: https://www.example.com/x.png"]);
  });

  test("refuses a --notes-repo that isn't a repository address, and the command line refuses a missing one", async () => {
    const dir = folder();
    const toPdf = async (input, output) => { writeFileSync(output, "%PDF"); return { ok: true }; };
    const run = async () => ({ code: 0, stdout: "" });
    for (const notesRepo of ["--pdf", "", "notes"]) {
      const r = await exportCompendium(dir, { toPdf, run, notesRepo });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("--notes-repo");
    }
    expect(readdirSync(dir).includes("export")).toBe(false);
    const cli = spawnSync(process.execPath, [join(import.meta.dir, "../../../skills/compendium-export/scripts/export.mjs"), "--dir", dir, "--notes-repo", "--pdf"], { encoding: "utf8" });
    expect(cli.status).toBe(2);
    expect(readdirSync(dir).includes("export")).toBe(false);
  });
});

describe("compendium-export: links to sections that don't exist", () => {
  test("a missing section on a known page, or on the same page, is a broken link and the export stops", async () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\nSee [the survey's costs](01-survey.md#costs) and [below](#fees).\n");
    const d = buildDocument(dir);
    expect(d.broken).toEqual(["summaries/01-survey#costs", "summaries/02-guide#fees"]);
    const r = await exportCompendium(dir, { noNotesRepo: true, run: () => { throw new Error("should not render"); }, toPdf: async () => { throw new Error("should not render"); } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("summaries/01-survey#costs");
  });

  test("a section written with capitals, percent-encoding or a bare # still resolves, and a malformed one is reported", () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\nSee [method](01-survey.md#Method), [encoded](01-survey.md#%4Dethod), [top](#), [rules](#Lending%20Rules) and [bad](#%E0%A4%A).\n\n## Lending rules\n\nBe kind.\n");
    const d = buildDocument(dir);
    expect(d.broken).toEqual(["summaries/02-guide#%E0%A4%A"]);
    expect(d.markdown).not.toContain("01-survey.md#");
  });

  test("preserves # comments inside code fences, rewrites links back to compendium.md, screens titles for logins, and rolls back on partial publish failure", async () => {
    const dir = folder();
    writeFileSync(join(dir, "summaries", "02-guide.md"), "# Lending guide\n\nBack to [synthesis](../compendium.md#findings).\n\n```python\n# python comment\nx = 1\n```\n");
    const d = buildDocument(dir);
    expect(d.ok).toBe(true);
    expect(d.broken).toEqual([]);
    expect(d.markdown).toContain("[synthesis](#findings)");
    expect(d.markdown).toContain("# python comment");
    expect(d.markdown).not.toContain("## python comment");
    const badTitle = buildDocument(dir, { title: "Notes https://example.com/?to" + "ken=abc" });
    expect(badTitle.ok).toBe(false);
    expect(badTitle.login).toEqual(["--title"]);
    const toPdf = async (_i, output) => { writeFileSync(output, "%PDF-v1"); return { ok: true }; };
    const run = async (file, args) => { if (file === "git") return { code: 0, stdout: "https://github.com/example/notes.git\n" }; writeFileSync(args[args.indexOf("-o") + 1], "docx-v1"); return { code: 0 }; };
    expect((await exportCompendium(dir, { toPdf, run })).ok).toBe(true);
    let moves = 0;
    const failSecond = (src, dest) => {
      moves++;
      if (moves === 2) throw new Error("simulated disk error");
      return renameSync(src, dest);
    };
    const toPdf2 = async (_i, output) => { writeFileSync(output, "%PDF-v2"); return { ok: true }; };
    const failed = await exportCompendium(dir, { toPdf: toPdf2, run, overwrite: true, rename: failSecond });
    expect(failed.ok).toBe(false);
    expect(readFileSync(join(dir, "export", "tool-sheds-compendium.pdf"), "utf8")).toBe("%PDF-v1");
  });

  test("preserves fenced code expressions, sanitizes summary titles, handles reference links, and preserves backups on restore failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ce-l2-"));
    mkdirSync(join(dir, "summaries"), { recursive: true });
    writeFileSync(join(dir, "compendium.md"), "---\ntitle: |\n  Block Scalar Title\n---\n# Block Scalar Title\n\nSee [ref][s1].\n\n[s1]: summaries/01-note.md\n\n```sql\nSELECT '![keep](x.png)', handlers[key](req) FROM t;\n```\n");
    writeFileSync(join(dir, "summaries", "01-note.md"), "# Note https://github.com/org/private-notes/blob/main/a.md\n\nBody text.\n");
    const doc = buildDocument(dir, { notesBase: "https://github.com/org/private-notes" });
    expect(doc.ok).toBe(true);
    expect(doc.title).toBe("Block Scalar Title");
    expect(doc.markdown).toContain("SELECT '![keep](x.png)', handlers[key](req) FROM t;");
    expect(doc.markdown).not.toContain("private-notes");
    expect(doc.broken).toEqual([]);
    expect(doc.markdown).toContain("[s1]: #source-01-note");

    const outBase = join(dir, "out", "pack");
    mkdirSync(join(dir, "out"), { recursive: true });
    writeFileSync(outBase + ".md", "old md");
    writeFileSync(outBase + ".pdf", "old pdf");
    let calls = 0;
    const res = await exportCompendium(dir, {
      out: outBase,
      formats: ["pdf"],
      overwrite: true,
      noNotesRepo: true,
      toPdf: async (_i, o) => { writeFileSync(o, "new pdf"); return { ok: true, path: o }; },
      rename: (a, b) => { calls++; if (calls === 2) throw new Error("disk full"); renameSync(a, b); },
      restoreRename: () => { throw new Error("restore denied"); },
    });
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(false);
    expect(existsSync(res.recoveryDir)).toBe(true);

    // Colliding external reference labels [1] across concatenated pages are namespaced per page
    const dir2 = mkdtempSync(join(tmpdir(), "ce-refs-"));
    mkdirSync(join(dir2, "summaries"), { recursive: true });
    writeFileSync(join(dir2, "compendium.md"), "# Comp\n\nMain text.\n");
    writeFileSync(join(dir2, "summaries", "01-a.md"), "# Page A\n\nSee [src A][1].\n\n[1]: https://example.com/a\n");
    writeFileSync(join(dir2, "summaries", "02-b.md"), "# Page B\n\nSee [src B][1].\n\n[1]: https://example.com/b\n");
    const doc2 = buildDocument(dir2);
    expect(doc2.ok).toBe(true);
    expect(doc2.markdown).toContain("[src A][p1-1]");
    expect(doc2.markdown).toContain("[p1-1]: https://example.com/a");
    expect(doc2.markdown).toContain("[src B][p2-1]");
    expect(doc2.markdown).toContain("[p2-1]: https://example.com/b");
  });
});
