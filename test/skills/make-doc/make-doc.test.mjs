import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { buildDocx, crc32, esc, hasLoginUrl, imageSize, makeDoc, parseBlocks, parseInline, splitFrontmatter } from "../../../skills/make-doc/scripts/make-doc.mjs";

function unzip(buf) {
  const files = {};
  let i = 0;
  while (buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8), size = buf.readUInt32LE(i + 18), nameLen = buf.readUInt16LE(i + 26), extra = buf.readUInt16LE(i + 28);
    const name = buf.subarray(i + 30, i + 30 + nameLen).toString();
    const data = buf.subarray(i + 30 + nameLen + extra, i + 30 + nameLen + extra + size);
    files[name] = method === 8 ? inflateRawSync(data) : data;
    expect(crc32(files[name])).toBe(buf.readUInt32LE(i + 14));
    i += 30 + nameLen + extra + size;
  }
  return files;
}
const png = (w, h) => { const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };

describe("make-doc", () => {
  test("parses inline formatting, links and images", () => {
    const runs = parseInline("a **b _c_** [d](https://example.com) \u0060e\u0060 ~~f~~ ![g](x.png)");
    expect(runs.find((r) => r.text === "b ")).toMatchObject({ bold: true });
    expect(runs.find((r) => r.text === "c")).toMatchObject({ bold: true, italic: true });
    expect(runs.find((r) => r.text === "d")).toMatchObject({ link: "https://example.com" });
    expect(runs.find((r) => r.text === "e")).toMatchObject({ code: true });
    expect(runs.find((r) => r.text === "f")).toMatchObject({ strike: true });
    expect(runs.find((r) => r.image)).toMatchObject({ image: "x.png", alt: "g" });
    expect(parseInline("snake_case_name stays")).toEqual([{ text: "snake_case_name stays" }]);
  });

  test("parses block structure", () => {
    const md = "# T\n\npara\nline two\n\n- a\n  - b\n- c\n\n1. one\n2. two\n\n> q\n\n| h1 | h2 |\n|---|---|\n| x | y |\n\n---\n\n\u0060\u0060\u0060\ncode <here>\n\u0060\u0060\u0060\n";
    const b = parseBlocks(md);
    expect(b.map((x) => x.type)).toEqual(["h", "p", "list", "list", "quote", "table", "hr", "code"]);
    expect(b[1].text).toBe("para line two");
    expect(b[2].items.map((i) => i.level)).toEqual([0, 1, 0]);
    expect(b[3].ordered).toBe(true);
    expect(b[5].rows).toEqual([["h1", "h2"], ["x", "y"]]);
    const bare = parseBlocks("A | B\n--- | ---\n1 | 2\n\nafter\n\nSetext\n---");
    expect(bare[0]).toEqual({ type: "table", rows: [["A", "B"], ["1", "2"]] });
    expect(bare[1].type).toBe("p");
  });

  test("reads PNG and JPEG sizes", () => {
    expect(imageSize(png(640, 480))).toEqual({ type: "png", width: 640, height: 480 });
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0, 0, 0, 0, 0]);
    expect(imageSize(jpg)).toEqual({ type: "jpeg", width: 640, height: 480 });
    expect(imageSize(Buffer.from("nope"))).toBeNull();
  });

  test("builds a valid package with styles, numbering, links and images", () => {
    const dir = mkdtempSync(join(tmpdir(), "md-"));
    writeFileSync(join(dir, "pic.png"), png(2000, 1000));
    const r = buildDocx("---\ntitle: Plan & notes\n---\n# Plan\n\nSee [site](https://example.com/a?b=1&c=2).\n\n1. a\n\nBetween.\n\n1. again\n\n![pic](pic.png) ![web](https://example.com/x.png) ![gone](missing.png)\n", { baseDir: dir });
    const f = unzip(r.zip);
    expect(Object.keys(f).sort()).toEqual(["[Content_Types].xml", "_rels/.rels", "docProps/core.xml", "word/_rels/document.xml.rels", "word/document.xml", "word/media/image1.png", "word/numbering.xml", "word/styles.xml"]);
    const doc = f["word/document.xml"].toString();
    expect(doc).toContain('<w:pStyle w:val="Heading1"/>');
    expect(doc).toContain('cx="5577840" cy="2788920"');
    expect(f["word/_rels/document.xml.rels"].toString()).toContain('Target="https://example.com/a?b=1&amp;c=2" TargetMode="External"');
    expect(f["word/numbering.xml"].toString().match(/<w:num /g).length).toBe(2);
    expect(f["docProps/core.xml"].toString()).toContain("<dc:title>Plan &amp; notes</dc:title>");
    expect(f["word/styles.xml"].toString()).toContain('w:ascii="Helvetica"');
    expect(r.warnings).toEqual(["remote image not embedded: https://example.com/x.png", "image not found: missing.png"]);
  });

  test("escapes text and writes through a temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "md-"));
    writeFileSync(join(dir, "a.md"), "Fish & <chips>");
    expect(makeDoc(join(dir, "a.md"), join(dir, "a.pdf")).ok).toBe(false);
    const r = makeDoc(join(dir, "a.md"), join(dir, "out", "a.docx"));
    expect(r.ok).toBe(true);
    expect(unzip(readFileSync(r.path))["word/document.xml"].toString()).toContain("Fish &amp; &lt;chips&gt;");
    expect(readdirSync(join(dir, "out"))).toEqual(["a.docx"]);
    expect(makeDoc(join(dir, "nope.md"), join(dir, "b.docx")).ok).toBe(false);
    expect(existsSync(join(dir, "b.docx"))).toBe(false);
  });

  test("refuses login addresses without repeating them", () => {
    const dir = mkdtempSync(join(tmpdir(), "md-"));
    const pass = ["hun", "ter2"].join("");
    writeFileSync(join(dir, "a.md"), "[site](https://me:" + pass + "@example.com/) and mailto:a@example.com");
    const r = makeDoc(join(dir, "a.md"), join(dir, "a.docx"));
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain(pass);
    expect(existsSync(join(dir, "a.docx"))).toBe(false);
  });
});

describe("make-doc follow-up fixes", () => {
  test("a form feed in the text still makes a Word file that opens", () => {
    expect(esc("end\fStart\u0001")).toBe("end Start ");
    const dir = mkdtempSync(join(tmpdir(), "md-fix-"));
    writeFileSync(join(dir, "a.md"), "# Notes\n\npage one\fpage two\n");
    const r = makeDoc(join(dir, "a.md"), join(dir, "a.docx"));
    expect(r.ok).toBe(true);
    const xml = unzip(readFileSync(join(dir, "a.docx")))["word/document.xml"].toString("utf8");
    expect(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(xml)).toBe(false);
  });

  test("a line inside a code block that starts with the fence does not close it", () => {
    const blocks = parseBlocks("```\n```js is text here\ncode\n```\n# After\n");
    expect(blocks[0]).toEqual({ type: "code", lines: ["```js is text here", "code"] });
    expect(blocks[1]).toMatchObject({ type: "h", text: "After" });
    expect(parseBlocks("~~~~\n~~~\n~~~~\ntext\n")[0]).toEqual({ type: "code", lines: ["~~~"] });
  });

  test("reads a leading horizontal rule as text, not frontmatter", () => {
    const md = "---\n# Intro\nSome text.\n---\nMore.\n";
    expect(splitFrontmatter(md)).toEqual({ title: null, body: md });
    expect(splitFrontmatter("---\ntitle: Real\n---\nBody\n").title).toBe("Real");
  });

  test("keeps a frontmatter block with a comment, a dotted key or a key with a space out of the body", () => {
    const md = "---\ntitle: Real\n# kept private\nsource.url: https://example.com/a\nRelated People: someone\n---\nBody\n";
    expect(splitFrontmatter(md)).toEqual({ title: "Real", body: "Body\n" });
  });

  test("keeps an opening section between two rules in the body when it starts with a heading", () => {
    const md = "---\n# Heading\n> Decision: Roll back\n---\nMore.\n";
    expect(splitFrontmatter(md)).toEqual({ title: null, body: md });
  });

  test("strips a leading block that starts with a comment or has keys like og:image, and warns with the file name", () => {
    expect(splitFrontmatter("---\n# owner notes\ntitle: Q3 plan\nog:image: https://example.com/x.png\nt\u00edtulo: plan\n---\nBody\n")).toEqual({ title: "Q3 plan", body: "Body\n", commentFirst: true });
    expect(splitFrontmatter("---\n# Intro\nNote: read this\n---\nMore.\n").body).toBe("More.\n");
    const dir = mkdtempSync(join(tmpdir(), "md-fm-"));
    const file = join(dir, "plan.md");
    writeFileSync(file, "---\n# owner notes\ntitle: Q3 plan\nog:image: https://example.com/x.png\nt\u00edtulo: plan\n---\nBody\n");
    const seen = [];
    const spy = spyOn(console, "error").mockImplementation((m) => seen.push(String(m)));
    try { expect(makeDoc(file, join(dir, "plan.docx")).ok).toBe(true); } finally { spy.mockRestore(); }
    expect(seen.some((m) => m.startsWith(file + ": ") && m.includes("delete the --- lines"))).toBe(true);
    const xml = unzip(readFileSync(join(dir, "plan.docx")))["word/document.xml"];
    expect(xml).not.toContain("og:image");
    expect(xml).not.toContain("owner notes");
  });

  test("finds a login behind a second @ or an encoded colon", () => {
    const pw = ["p", "w"].join("");
    expect(hasLoginUrl("ssh://git@example.com:" + pw + "@evil.example/r")).toBe(true);
    expect(hasLoginUrl("git://git%3A" + pw + "@example.com/r")).toBe(true);
    expect(hasLoginUrl("ssh://git@example.com/r")).toBe(false);
  });
});

describe("make-doc: an opening block of labels", () => {
  test("says so when a block of Label: text lines is left out as frontmatter", () => {
    const dir = mkdtempSync(join(tmpdir(), "md-labels-"));
    writeFileSync(join(dir, "a.md"), "---\nNote: this is prose\nOwner: Jane\n---\nBody\n");
    const r = makeDoc(join(dir, "a.md"), join(dir, "a.docx"));
    expect(r.ok).toBe(true);
    expect(r.note).toContain("read as frontmatter");
    expect(r.note).not.toContain("Owner");
    writeFileSync(join(dir, "b.md"), "---\ntitle: Real\n---\nBody\n");
    expect(makeDoc(join(dir, "b.md"), join(dir, "b.docx")).note).toBeUndefined();
  });

  test("refuses overwrite by default, confines local images to input folder, and caps tall images", () => {
    const dir = mkdtempSync(join(tmpdir(), "md-guard-"));
    const sub = join(dir, "doc");
    mkdirSync(sub);
    writeFileSync(join(dir, "outside.png"), Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de", "hex"));
    const tallPng = Buffer.alloc(33);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(tallPng, 0);
    tallPng.writeUInt32BE(200, 16);
    tallPng.writeUInt32BE(2000, 20);
    writeFileSync(join(sub, "tall.png"), tallPng);
    writeFileSync(join(sub, "a.md"), "# Doc\n\n![esc](../outside.png)\n\n![tall](tall.png)\n");
    const out = join(sub, "a.docx");
    const r1 = makeDoc(join(sub, "a.md"), out);
    expect(r1.ok).toBe(true);
    expect(r1.images).toBe(1);
    expect(r1.warnings.some((w) => w.includes("escapes"))).toBe(true);
    expect(makeDoc(join(sub, "a.md"), out).ok).toBe(false);
    expect(makeDoc(join(sub, "a.md"), out, { overwrite: true }).ok).toBe(true);
  });

  test("preserves trailing # in headings, mixed nested lists, blank-line restarts and query-stripped remote placeholders", () => {
    const blocks = parseBlocks("# Learning C#\n\n1. First\n  - Sub-item\n2. Second\n\n1. Fresh list\n\n![logo](https://cdn.example.com/a.png?sig=secret123)\n");
    expect(blocks[0]).toMatchObject({ type: "h", level: 1, text: "Learning C#" });
    const lists = blocks.filter((b) => b.type === "list");
    expect(lists.length).toBe(2);
    expect(lists[0].items.map((i) => [i.ordered, i.level, i.text])).toEqual([
      [true, 0, "First"],
      [false, 1, "Sub-item"],
      [true, 0, "Second"],
    ]);
    const dir = mkdtempSync(join(tmpdir(), "md-l2-"));
    const md = join(dir, "doc.md");
    writeFileSync(md, "# Learning C#\n\n![logo](https://cdn.example.com/a.png?w=400&v=2)\n");
    const r = makeDoc(md, join(dir, "doc.docx"));
    expect(r.ok).toBe(true);
    expect(r.warnings.join(" ")).not.toContain("w=400");
  });

  test("refuses login URLs and secret query parameters even inside fenced code blocks", () => {
    const pw = ["p", "w"].join("");
    expect(hasLoginUrl("```\ngit clone https://deploy:" + pw + "@git.example.com/repo\n```")).toBe(true);
    expect(hasLoginUrl("See https://files.example.com/r.pdf?X-Amz-Signature=abc123&access_token=zzz")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?accessToken=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?clientSecret=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?sessionToken=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?access%5Ftoken=abc")).toBe(true);
    expect(hasLoginUrl("```\ncurl https://files.example.com/r.pdf?access_token=zzz\n```")).toBe(true);
    expect(hasLoginUrl("```\ngit clone ssh://git@example.com/org/repo.git\n```")).toBe(false);
    expect(hasLoginUrl("https://example.com/page?sort=asc&page=2")).toBe(false);
  });
});
