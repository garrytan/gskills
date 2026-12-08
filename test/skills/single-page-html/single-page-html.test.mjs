import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carriesLogin, inspect, localImage, networkReferences, outputRunsScript, sanitize, tagRunsScript, toSingleHtml } from "../../../skills/single-page-html/scripts/single-html.mjs";

const fakeLogin = (user, pass) => [user, pass].join(":") + "@";
const param = (...parts) => parts.join("");

const img = (url) => ({ t: "Image", c: [["", [], []], [], [url, ""]] });
const link = (url) => ({ t: "Link", c: [["", [], []], [{ t: "Str", c: "x" }], [url, ""]] });
const ast = (...inlines) => ({ "pandoc-api-version": [1, 23], meta: {}, blocks: [{ t: "Para", c: inlines }] });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "sph-"));
  const dir = join(root, "doc");
  mkdirSync(join(dir, "img"), { recursive: true });
  writeFileSync(join(dir, "in.md"), "# Title\n");
  writeFileSync(join(dir, "img", "a.png"), "png");
  writeFileSync(join(root, "private.png"), "secret");
  return { root, dir };
}

function fakePandoc(doc, html = "<html><head></head><body><h1>Title</h1></body></html>") {
  const calls = [];
  const run = async (file, args, opts) => {
    calls.push({ file, args, opts });
    if (args.includes("--to=json")) return { code: 0, stdout: JSON.stringify(doc) };
    writeFileSync(args[args.indexOf("-o") + 1], html);
    return { code: 0 };
  };
  return { run, calls };
}

describe("single-page-html", () => {
  test("finds images, links and raw html that would load files", () => {
    const r = inspect({ blocks: [{ t: "Para", c: [img("a.png"), link("https://www.example.com"), { t: "RawInline", c: ["html", "<img src='x.png'>"] }, { t: "RawInline", c: ["html", "<b>"] }] }] });
    expect(r.images.length).toBe(1);
    expect(r.links).toEqual(["https://www.example.com", "https://document.invalid/x.png"]);
    expect(r.raw).toEqual(["raw HTML item 1"]);
  });

  test("accepts only real files inside the document folder, symlinks resolved", () => {
    const { root, dir } = setup();
    symlinkSync(join(root, "private.png"), join(dir, "img", "link.png"));
    expect(localImage("img/a.png", dir).ok).toBe(true);
    expect(localImage("../private.png", dir).reason).toBe("outside the document's folder");
    expect(localImage("img/link.png", dir).reason).toBe("outside the document's folder");
    expect(localImage("https://www.example.com/a.png", dir).ok).toBe(false);
    expect(localImage("/etc/hosts", dir).ok).toBe(false);
    expect(localImage("img/none.png", dir).reason).toBe("file not found");
    expect(localImage("img/%E0%A4%A.png", dir)).toEqual({ ok: false, reason: "not a valid file path" });
  });

  test("spots logins in addresses and never repeats them", () => {
    expect(carriesLogin("https://" + fakeLogin("me", "pw") + "www.example.com/a.png")).toBe(true);
    expect(carriesLogin("https://www.example.com/a?token=x")).toBe(true);
    expect(carriesLogin("https://www.example.com/a?page=2")).toBe(false);
    expect(carriesLogin("https://b.example.com/a.png?" + param("X-Amz-", "Signature") + "=1")).toBe(true);
    expect(carriesLogin("https://app.example.com/#" + param("access_", "token") + "=1")).toBe(true);
    expect(carriesLogin("https://en.wikipedia.org/wiki/Public-key_cryptography#Digital_signature")).toBe(false);
    expect(sanitize("https://" + fakeLogin("me", "pw") + "www.example.com/a.png?sig=1")).toBe("https://www.example.com/a.png");
  });

  test("refuses remote images (reference-style included) before rendering anything", async () => {
    const { dir } = setup();
    const { run, calls } = fakePandoc(ast(img("https://www.example.com/x.png?w=2")));
    const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run });
    expect(r.ok).toBe(false);
    expect(r.remote).toEqual(["https://www.example.com/x.png (not a local file next to the document)"]);
    expect(calls.map((c) => c.args.includes("--to=json"))).toEqual([true]);
  });

  test("refuses a login in any link or image without printing it", async () => {
    const { dir } = setup();
    for (const doc of [ast(link("https://" + fakeLogin("me", "hunter2") + "www.example.com/")), ast(img("https://" + fakeLogin("me", "hunter2") + "www.example.com/x.png"))]) {
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(doc).run });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain("hunter2");
    }
  });

  test("refuses a login inside raw html and reports refused tags by position only", async () => {
    const { dir } = setup();
    const token = param("to", "ken") + "=SYNTH123";
    for (const html of ['<a href="https://www.example.com/x?' + token + '">x</a>', '<img src="https://www.example.com/x.png?' + token + '">']) {
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast({ t: "RawInline", c: ["html", html] })).run });
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain("SYNTH123");
    }
    const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast({ t: "RawInline", c: ["html", "<b>x</b>"] }, { t: "RawInline", c: ["html", "<img src='a.png'>"] })).run });
    expect(r.raw).toEqual(["raw HTML item 2"]);
  });

  test("refuses anything that would run script in the page", async () => {
    for (const doc of [ast({ t: "RawInline", c: ["html", '<b onclick="go()">x</b>'] }), ast({ t: "RawBlock", c: ["html", "<script>go()</script>"] }), ast(link("javascript:go()"))]) {
      const { dir } = setup();
      const { run, calls } = fakePandoc(doc);
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("runs script");
      expect(calls.length).toBe(1);
    }
    const { dir } = setup();
    const after = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast(), "<html><head></head><body><script>go()</script></body></html>").run });
    expect(after.ok).toBe(false);
    expect(existsSync(join(dir, "out.html"))).toBe(false);
  });

  test("refuses a script address hidden by html entities or control characters", async () => {
    for (const doc of [ast({ t: "RawInline", c: ["html", '<a href="&#106;avascript:go()">x</a>'] }), ast({ t: "RawInline", c: ["html", '<a href="java&#x09;script&colon;go()">x</a>'] }), ast(link("java\tscript:go()"))]) {
      const { dir } = setup();
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(doc).run });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("runs script");
    }
  });

  test("does not mistake a query name starting with on for an event handler", async () => {
    for (const html of ['<a href="https://www.example.com/start?onboarding=1">start</a>', "<a href='https://www.example.com/?online=yes'>x</a>", "<a href=https://www.example.com/?onload=1>x</a>"]) {
      const { dir } = setup();
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast({ t: "RawInline", c: ["html", html] }), "<html><head></head><body>" + html + "</body></html>").run });
      expect(r.ok).toBe(true);
      expect(existsSync(join(dir, "out.html"))).toBe(true);
    }
    const { dir } = setup();
    const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast({ t: "RawInline", c: ["html", "<b/onmouseover=go()>x</b>"] })).run });
    expect(r.error).toContain("runs script");
  });

  test("a handler glued to a quoted value or after an odd attribute name is still found", () => {
    for (const h of ['<div title="t"onmouseover="go()">y</div>\n', "<div>\n<a x'y onclick=\"go()\">t</a>\n</div>\n", '<a =x onclick=go()>t</a>']) {
      expect(inspect({ blocks: [{ t: "RawBlock", c: ["html", h] }] }).script.length).toBe(1);
      expect(outputRunsScript("<body>" + h + "</body>")).toBe(true);
    }
    expect(outputRunsScript('<body><p title="on click = go">x</p><pre>el.onclick = go</pre></body>')).toBe(false);
  });

  test("the tag scan stays fast on unclosed tags", () => {
    const t0 = Date.now();
    for (const s of ["<a" + " a=".repeat(50000), "<a".repeat(50000), "<a " + 'x="'.repeat(20000)]) tagRunsScript(s);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("an apostrophe in prose or a quoted > can't hide an event handler", async () => {
    for (const html of ["<pre>it's <b onclick=go()>x</b> isn't</pre>", '<a title="a>b" onclick="go()">x</a>']) {
      const { dir } = setup();
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast({ t: "RawInline", c: ["html", html] })).run });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("runs script");
    }
    const { dir } = setup();
    const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast(), '<html><head></head><body><a title="a>b" onclick="go()">x</a></body></html>').run });
    expect(r.ok).toBe(false);
  });

  test("checks the rendered page's attributes, not just its script tags", async () => {
    for (const html of ['<a href="&#106;avascript:go()">x</a>', "<a href='java&#x09;script:go()'>x</a>", '<div onclick="go()">x</div>']) {
      const { dir } = setup();
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast(), "<html><head></head><body>" + html + "</body></html>").run });
      expect(r.ok).toBe(false);
      expect(existsSync(join(dir, "out.html"))).toBe(false);
    }
    const { dir } = setup();
    const prose = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast(), "<html><head></head><body><p>Never paste javascript: addresses into a link.</p></body></html>").run });
    expect(prose.ok).toBe(true);
  });

  test("refuses raw html that loads through an attribute, before rendering", async () => {
    for (const html of ['<td background="https://www.example.com/x.png">', '<div style="background:image-set(\'https://www.example.com/x.png\' 1x)">', '<video poster="https://www.example.com/p.png">']) {
      const { dir } = setup();
      const { run, calls } = fakePandoc(ast({ t: "RawInline", c: ["html", html] }));
      const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run });
      expect(r.ok).toBe(false);
      expect(r.raw.length).toBe(1);
      expect(calls.length).toBe(1);
    }
  });

  test("renders from staged copies of the approved images only", async () => {
    const { dir } = setup();
    const { run, calls } = fakePandoc(ast(img("img/a.png"), link("https://www.example.com")));
    const r = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { title: "Q3", run });
    expect(r.ok).toBe(true);
    const render = calls[1];
    expect(render.args).toContain("--embed-resources");
    expect(render.args).toContain("title=Q3");
    expect(render.args).toContain("--resource-path=" + render.opts.cwd);
    expect(render.opts.cwd).not.toBe(dir);
    expect(readFileSync(join(dir, "out.html"), "utf8")).toContain("<style>body{max-width");
    expect(readdirSync(dir).sort()).toEqual(["img", "in.md", "out.html"]);
    expect(existsSync(render.opts.cwd)).toBe(false);
    const again = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run });
    expect(again.error).toContain("already exists");
    expect((await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run, overwrite: true })).ok).toBe(true);
  });

  test("finds leftover network loads in html, including protocol-relative and css urls", () => {
    const html = '<a href="https://www.example.com">x</a><script src="//cdn.example.com/x.js"></script><style>@import "https://www.example.com/f.css"; .a{background:url(https://www.example.com/i.png)}</style><img src="data:image/png;base64,AA">';
    expect(networkReferences(html)).toEqual(["//cdn.example.com/x.js", "https://www.example.com/i.png", "https://www.example.com/f.css"]);
    expect(networkReferences('<table background="https://www.example.com/t.png"><div style="background:image-set(\'//cdn.example.com/s.png\' 1x)">')).toEqual(["https://www.example.com/t.png", "//cdn.example.com/s.png"]);
  });

  test("leaves no file when the result still loads from the network or pandoc fails", async () => {
    const { dir } = setup();
    const bad = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: fakePandoc(ast(), '<html><head></head><img src="https://www.example.com/x.png"></html>').run });
    expect(bad.ok).toBe(false);
    expect(bad.network).toEqual(["https://www.example.com/x.png"]);
    const failed = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: async (f, a) => (a.includes("--to=json") ? { code: 0, stdout: JSON.stringify(ast()) } : { code: 1, stderr: "boom at https://" + fakeLogin("me", "pw") + "x.example/y" }) });
    expect(failed.error).toContain("boom");
    expect(failed.error).not.toContain("pw@");
    const missing = await toSingleHtml(join(dir, "in.md"), join(dir, "out.html"), { run: async () => ({ code: "ENOENT" }) });
    expect(missing.missing).toBe("pandoc");
    expect(existsSync(join(dir, "out.html"))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["img", "in.md"]);
    expect((await toSingleHtml(join(dir, "nope.md"), join(dir, "o.html"))).ok).toBe(false);
    expect((await toSingleHtml(join(dir, "in.md"), join(dir, "o.txt"))).error).toContain(".html");
  });

  test("catches secrets in relative/protocol-relative links, strips YAML frontmatter, uses pagetitle for H1 docs, and creates parent dirs", async () => {
    expect(carriesLogin("/download?token=abc")).toBe(true);
    expect(carriesLogin("//user:pw@example.com/a")).toBe(true);
    const { dir } = setup();
    writeFileSync(join(dir, "fm.md"), "---\ntitle: Board Memo\n---\n# Heading\n\nBody\n");
    const { run, calls } = fakePandoc(ast());
    const out = join(dir, "nested", "out.html");
    const r = await toSingleHtml(join(dir, "fm.md"), out, { run });
    expect(r.ok).toBe(true);
    expect(calls[1].args).toContain("pagetitle=Board Memo");
    expect(existsSync(out)).toBe(true);
  });
});

describe("single-page-html loop-2 hardening", () => {
  test("ignores # comments in fenced code, ignores HTML comments, allows ?key=, rejects non-image files and catches SVG/meta-refresh/srcset refs", async () => {
    expect(carriesLogin("https://tracker.example.com/issues?key=ENG-42")).toBe(false);
    const { dir } = setup();
    writeFileSync(join(dir, "secret.txt"), "not an image");
    expect(localImage("secret.txt", dir).ok).toBe(false);
    writeFileSync(join(dir, "bad.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>');
    expect(localImage("bad.svg", dir).ok).toBe(false);
    expect(networkReferences('<svg><use xlink:href="https://evil.example/a.svg#x"/></svg><meta http-equiv="refresh" content="0;url=https://evil.example/r">')).toEqual(["https://evil.example/a.svg", "https://evil.example/r"]);
    writeFileSync(join(dir, "code.md"), "---\ntitle: Code Doc\n---\n```bash\n# not an H1\necho hi\n```\n");
    const { run, calls } = fakePandoc(ast({ t: "RawBlock", c: ["html", "<!-- style = clean -->"] }));
    const r = await toSingleHtml(join(dir, "code.md"), join(dir, "code.html"), { run });
    expect(r.ok).toBe(true);
    expect(calls[1].args).toContain("title=Code Doc");
    expect(networkReferences('<!--><img src="https://evil.example/p.png">-->')).toEqual(["https://evil.example/p.png"]);
    expect(networkReferences('<!---><img src="https://evil.example/q.png">-->')).toEqual(["https://evil.example/q.png"]);
    const badRaw = await toSingleHtml(join(dir, "code.md"), join(dir, "abrupt.html"), {
      run: fakePandoc(ast({ t: "RawBlock", c: ["html", '<!--><img src="https://evil.example/p.png">-->'] })).run,
    });
    expect(badRaw.ok).toBe(false);
    const srcHtml = join(dir, "src.html");
    writeFileSync(srcHtml, "# Source\n");
    const aliasRes = await toSingleHtml(srcHtml, srcHtml, { overwrite: true, run });
    expect(aliasRes.ok).toBe(false);
    expect(aliasRes.error).toContain("points to the input file");
  });
});
