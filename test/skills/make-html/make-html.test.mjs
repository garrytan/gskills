import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHtml, hasLoginUrl, prepareMarkdown, wrapPage } from "../../../skills/make-html/scripts/build.mjs";
import { checkHtml } from "../../../skills/make-html/scripts/check.mjs";

const css = readFileSync(new URL("../../../skills/make-html/assets/page.css", import.meta.url), "utf8");

describe("make-html", () => {
  test("embeds local images, links web images and never fetches", () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-"));
    writeFileSync(join(dir, "a.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const r = prepareMarkdown("---\ntitle: Report\n---\n![a](a.png) ![b](https://example.com/b.png) ![c](c.png) ![d](d.bmp)", dir);
    expect(r.title).toBe("Report");
    expect(r.markdown).toContain("![a](data:image/png;base64,iVBORw==)");
    expect(r.markdown).toContain("[b](https://example.com/b.png)");
    expect(r.warnings).toEqual(["web image not embedded (save it locally to include it): https://example.com/b.png", "image not found: c.png", "image not found: d.bmp"]);
    expect(prepareMarkdown("# Heading here\ntext", dir).title).toBe("Heading here");
  });

  test("the skill's own page passes its own check", () => {
    const page = wrapPage("T & co", "<h1>T</h1><table><tr><td>x</td></tr></table><img src=\"data:image/png;base64,AA\">", css);
    expect(page).toContain("<title>T &amp; co</title>");
    expect(checkHtml(page)).toEqual({ errors: [], warnings: [] });
  });

  test("catches anything that loads from outside the file", () => {
    const bad = '<html><head><link rel="stylesheet" href="https://cdn.example.com/x.css"><script src="app.js"></script><style>@import "x.css"; body{background:url(bg.png)}</style></head><body><img src="pic.png"><iframe src="https://example.com"></iframe></body></html>';
    const msgs = checkHtml(bad).errors.map((e) => e.message.split(" ")[0] + " " + e.message.split(" ")[1]);
    expect(msgs).toEqual(["external stylesheet;", "external script", "linked media", "iframe pulls", "CSS @import", "CSS url(bg.png)", "no <meta", "no viewport", "no <title>"]);
  });

  test("warns about design mistakes", () => {
    const html = '<meta charset="utf-8"><meta name="viewport" content="x"><title>t</title><style>body{text-align:center;font-family:Georgia} h1{font-family:Impact} p{font-family:Comic Sans MS}</style><h1>\u{1F680} Launch</h1><p>lorem ipsum</p><table></table>';
    const w = checkHtml(html).warnings.map((x) => x.message);
    expect(w.some((m) => m.startsWith("no @media print"))).toBe(true);
    expect(w.some((m) => m.startsWith("tables without"))).toBe(true);
    expect(w.some((m) => m.startsWith("centred body"))).toBe(true);
    expect(w.some((m) => m.startsWith("emoji in a heading"))).toBe(true);
    expect(w.some((m) => m.startsWith("placeholder"))).toBe(true);
    expect(w.some((m) => m.startsWith("more than two text typefaces"))).toBe(true);
  });

  test("builds through pandoc's sandbox and a temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-"));
    writeFileSync(join(dir, "a.md"), "# A\n\nHi");
    let args;
    const run = async (file, a) => { args = a; writeFileSync(a[a.indexOf("-o") + 1], "<h1>A</h1>\n<p>Hi</p>\n"); return { code: 0 }; };
    const r = await buildHtml(join(dir, "a.md"), join(dir, "a.html"), { run });
    expect(args).toContain("--sandbox");
    expect(r).toMatchObject({ ok: true, title: "A", check: { errors: [] } });
    expect(readFileSync(join(dir, "a.html"), "utf8")).toContain("<style>");
    expect(readdirSync(dir).sort()).toEqual(["a.html", "a.md"]);
    const missing = await buildHtml(join(dir, "a.md"), join(dir, "b.html"), { run: async () => ({ code: "ENOENT" }) });
    expect(missing).toMatchObject({ ok: false, missing: "pandoc" });
    writeFileSync(join(dir, "a.html"), "old");
    const leaky = await buildHtml(join(dir, "a.md"), join(dir, "a.html"), { run: async (_f, a) => { writeFileSync(a[a.indexOf("-o") + 1], '<img src="https://example.com/x.png">'); return { code: 0 }; } });
    expect(leaky.ok).toBe(false);
    expect(readFileSync(join(dir, "a.html"), "utf8")).toBe("old");
    expect(readdirSync(dir).sort()).toEqual(["a.html", "a.md"]);
  });

  test("refuses login addresses and never repeats them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-"));
    const pass = ["hun", "ter2"].join("");
    writeFileSync(join(dir, "a.md"), "![x](https://me:" + pass + "@example.com/a.png)");
    const r = await buildHtml(join(dir, "a.md"), join(dir, "a.html"), { run: async () => { throw new Error("should not run"); } });
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain(pass);
    const msgs = checkHtml('<img srcset="https://me:' + pass + '@example.com/a.png 2x"><video poster="p.png"></video>').errors.map((e) => e.message);
    expect(msgs.some((m) => m.startsWith("linked media in srcset"))).toBe(true);
    expect(msgs.some((m) => m.startsWith("linked poster"))).toBe(true);
    expect(msgs.join(" ")).not.toContain(pass);
  });

  test("spaces around =, later srcset candidates and any linked file are caught", () => {
    const head = '<meta charset="utf-8"><meta name="viewport" content="x"><title>t</title>';
    const count = (body) => checkHtml(head + body).errors.length;
    expect(count('<img src = "https://example.com/p.png">')).toBe(1);
    expect(count('<img srcset="data:image/png;base64,AAAA 1x, https://example.com/p.png 2x">')).toBe(1);
    expect(count('<img srcset="data:image/png;base64,AAAA 1x">')).toBe(0);
    expect(count('<link rel="icon" href="https://example.com/i.png">')).toBe(1);
    expect(count('<link rel="icon" href="data:image/png;base64,AAAA">')).toBe(0);
  });
});

describe("make-html follow-up fixes", () => {
  const page = (body) => wrapPage("T", body, css);
  const messages = (html) => checkHtml(html).errors.map((e) => e.message);

  test("does not flag canonical or alternate links, which load nothing", () => {
    expect(messages(page('<link rel="canonical" href="https://example.com/a"><link rel="alternate" type="application/rss+xml" href="/feed.xml"><p>x</p>'))).toEqual([]);
    expect(messages(page('<link rel="icon" href="/favicon.ico"><p>x</p>')).join("\n")).toContain("linked file /favicon.ico");
    expect(messages(page('<link rel="alternate stylesheet" href="dark.css"><p>x</p>')).join("\n")).toContain("external stylesheet");
  });

  test("catches a quoted address with a leading space and SVG image links", () => {
    const all = messages(page('<img src=" https://example.com/a.png"><svg><image href="https://example.com/b.png"/><image xlink:href="c.png"/><use href="#local"/></svg>')).join("\n");
    expect(all).toContain("linked media https://example.com/a.png");
    expect(all).toContain("linked image https://example.com/b.png in SVG");
    expect(all).toContain("linked image c.png in SVG");
    expect(all).not.toContain("#local");
    expect(messages(page('<img src=" data:image/png;base64,AAAA">'))).toEqual([]);
  });

  test("reads a leading horizontal rule as text, not frontmatter", () => {
    const r = prepareMarkdown("---\n# Intro\nSome text.\n---\nMore.\n", tmpdir());
    expect(r.markdown).toContain("# Intro");
    expect(r.title).toBe("Intro");
    expect(prepareMarkdown("---\ntitle: Real\n---\nBody\n", tmpdir()).title).toBe("Real");
  });

  test("keeps a frontmatter block with a comment, a dotted key or a key with a space out of the body", () => {
    const md = "---\ntitle: Real\n# kept private\nsource.url: https://example.com/a\nRelated People: someone\n---\nBody\n";
    const r = prepareMarkdown(md, tmpdir());
    expect(r.title).toBe("Real");
    expect(r.markdown).not.toContain("kept private");
    expect(r.markdown).not.toContain("example.com/a");
  });

  test("keeps an opening section between two rules in the body when it starts with a heading", () => {
    const r = prepareMarkdown("---\n# Heading\n> Decision: Roll back\n---\nMore.\n", tmpdir());
    expect(r.markdown).toContain("Decision: Roll back");
  });

  test("strips a leading block that starts with a comment or has keys like og:image", () => {
    const r = prepareMarkdown("---\n# owner notes\ntitle: Q3 plan\nog:image: https://example.com/x.png\nt\u00edtulo: plan\n---\nBody\n", tmpdir());
    expect(r.markdown).not.toContain("og:image");
    expect(r.markdown).not.toContain("owner notes");
    expect(r.title).toBe("Q3 plan");
    expect(r.commentFirst).toBe(true);
  });

  test("finds a login behind a second @ or an encoded colon", () => {
    const pw = ["p", "w"].join("");
    expect(hasLoginUrl("ssh://git@example.com:" + pw + "@evil.example/r")).toBe(true);
    expect(hasLoginUrl("sftp://u%3A" + pw + "@example.com/r")).toBe(true);
    expect(hasLoginUrl("git+ssh://git@example.com/r")).toBe(false);
  });
});

describe("make-html: an opening block of labels", () => {
  test("says so when a block of Label: text lines is left out as frontmatter", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-labels-"));
    writeFileSync(join(dir, "a.md"), "---\nNote: this is prose\nOwner: Jane\n---\nBody\n");
    const run = async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], "<p>Body</p>\n"); return { code: 0 }; };
    const r = await buildHtml(join(dir, "a.md"), join(dir, "a.html"), { run });
    expect(r.ok).toBe(true);
    expect(r.note).toContain("read as frontmatter");
    expect(r.note).not.toContain("Owner");
    writeFileSync(join(dir, "b.md"), "---\ntitle: Real\n---\nBody\n");
    expect((await buildHtml(join(dir, "b.md"), join(dir, "b.html"), { run })).note).toBeUndefined();
  });

  test("prose @import/curl/Mastodon do not false-fail, unsafe SVGs and escaping images are rejected, and overwrite is opt-in", async () => {
    const clean = wrapPage("Notes", "<p>Use curl(https://example.com) or @import in CSS; Mastodon is fine.</p>", "@media print {}");
    expect(checkHtml(clean)).toEqual({ errors: [], warnings: [] });
    const dir = mkdtempSync(join(tmpdir(), "mh-guard-"));
    const sub = join(dir, "in");
    mkdirSync(sub);
    writeFileSync(join(dir, "secret.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(sub, "bad.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const prep = prepareMarkdown("![a](../secret.png)\n![b](bad.svg)", sub);
    expect(prep.warnings.length).toBe(2);
    expect(prep.warnings[0]).toContain("escapes");
    expect(prep.warnings[1]).toContain("SVG not embedded");
    writeFileSync(join(sub, "doc.md"), "# Doc\n\nHi");
    const run = async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], "<h1>Doc</h1><p>Hi</p>"); return { code: 0 }; };
    const out = join(sub, "doc.html");
    expect((await buildHtml(join(sub, "doc.md"), out, { run })).ok).toBe(true);
    expect((await buildHtml(join(sub, "doc.md"), out, { run })).ok).toBe(false);
    expect((await buildHtml(join(sub, "doc.md"), out, { run, overwrite: true })).ok).toBe(true);
  });

  test("preserves code-block image syntax, rejects directories, strips signed queries and blocks meta-refresh/base/inline-fetch", () => {
    const dir = mkdtempSync(join(tmpdir(), "mh-l2-"));
    mkdirSync(join(dir, "dir.png"));
    const md = "```md\n![inside](missing.png)\n```\nInline `![code](missing.png)` and ![dir](dir.png) and ![web](https://cdn.example.com/x.png?token=abc)\n";
    const prep = prepareMarkdown(md, dir);
    expect(prep.markdown).toContain("![inside](missing.png)");
    expect(prep.markdown).toContain("`![code](missing.png)`");
    expect(prep.markdown).not.toContain("token=abc");
    expect(prep.warnings.join(" ")).toContain("not a regular file");
    expect(prep.warnings.join(" ")).not.toContain("token=abc");
    const bad = wrapPage("T", '<meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><table background="https://evil.example/bg.png"></table><svg><script href="https://evil.example/s.js"/></svg><script>fetch("https://evil.example")</script>', "@media print {}");
    const errs = checkHtml(bad).errors.map((e) => e.message).join("\n");
    expect(errs).toContain("meta refresh");
    expect(errs).toContain("<base href=");
    expect(errs).toContain("legacy background");
    expect(errs).toContain("external script");
    expect(errs).toContain("external network request");
    const svgBad = wrapPage("T", '<svg><rect fill="url(https://evil.example/p.svg#g)" filter="url(https://evil.example/f.svg#x)"/><rect fill=url(https://evil.example/u.svg#a) mask="url(https://evil.example/m.svg#m)" clip-path="url(https://evil.example/c.svg#c)" marker-end="url(https://evil.example/k.svg#k)"/></svg>', "@media print {}");
    const svgErrs = checkHtml(svgBad).errors.map((e) => e.message).join("\n");
    expect(svgErrs).toContain("https://evil.example/p.svg");
    expect(svgErrs).toContain("https://evil.example/f.svg");
    expect(svgErrs).toContain("https://evil.example/u.svg");
    expect(svgErrs).toContain("https://evil.example/m.svg");
    expect(svgErrs).toContain("https://evil.example/c.svg");
    expect(svgErrs).toContain("https://evil.example/k.svg");
    const signedMeta = checkHtml(wrapPage("T", '<meta http-equiv="refresh" content="0;url=https://evil.example/go?token=TOPSECRET99#frag=HIDE">', "@media print {}")).errors.map((e) => e.message).join("\n");
    expect(signedMeta).toContain("https://evil.example/go");
    expect(signedMeta).not.toContain("TOPSECRET99");
    expect(signedMeta).not.toContain("HIDE");
    const pw = ["p", "w"].join("");
    expect(hasLoginUrl("```\ngit clone https://deploy:" + pw + "@git.example.com/repo\n```")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/r.pdf?X-Amz-Signature=abc123&access_token=zzz")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?accessToken=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?clientSecret=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?sessionToken=abc")).toBe(true);
    expect(hasLoginUrl("https://files.example.com/cb?access%5Ftoken=abc")).toBe(true);
    expect(hasLoginUrl("```\ncurl https://files.example.com/r.pdf?access_token=zzz\n```")).toBe(true);
    expect(hasLoginUrl("https://example.com/page?sort=asc&page=2")).toBe(false);

    const checkScript = fileURLToPath(new URL("../../../skills/make-html/scripts/check.mjs", import.meta.url));
    const cliDir = mkdtempSync(join(tmpdir(), "mh-cli-"));
    const badPath = join(cliDir, "bad.html");
    const warnPath = join(cliDir, "warn.html");
    const okPath = join(cliDir, "ok.html");
    writeFileSync(badPath, wrapPage("T", '<img src="https://evil.example/a.png">', "@media print {}"));
    writeFileSync(warnPath, wrapPage("T", "<p>TODO</p>", ""));
    writeFileSync(okPath, wrapPage("T", "<p>Clean page</p>", "@media print {}"));
    expect(spawnSync("node", [checkScript, badPath]).status).toBe(3);
    expect(spawnSync("node", [checkScript, warnPath]).status).toBe(0);
    expect(spawnSync("node", [checkScript, okPath]).status).toBe(0);
  });
});
