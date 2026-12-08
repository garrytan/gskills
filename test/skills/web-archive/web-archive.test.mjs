import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveOne, blockScripts, monolithArgs, NO_SCRIPT_CSP, slugFor, stripScripts } from "../../../skills/web-archive/scripts/archive.mjs";

const when = new Date("2026-01-02T03:04:05Z");
const okPage = async (url) => ({ ok: true, url, body: "<html><body>hello</body></html>" });
const stubGuard = (refused = []) => async () => ({ url: "http://127.0.0.1:9", refused, close: async () => {} });

describe("web-archive", () => {
  test("slug is filesystem-safe, timestamped and differs by query", () => {
    expect(slugFor("https://example.com/a/b?x=1", when)).toMatch(/^example-com-a-b-[0-9a-f]{8}-20260102T030405000Z$/);
    expect(slugFor("https://example.com/a/b?x=1", when)).not.toBe(slugFor("https://example.com/a/b?x=2", when));
  });

  test("strips scripts and inline handlers", () => {
    expect(stripScripts('<p onclick="x()">hi</p><script>alert(1)</script><script src="a.js"/>')).toBe("<p>hi</p>");
  });

  test("two captures in the same instant never overwrite each other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const io = { fetchPage: okPage, findMonolith: () => null, renderedHtml: async () => ({ ok: true, html: "<html>dom</html>" }), screenshot: async () => ({ ok: false, error: "x" }) };
    const a = await archiveOne("https://example.com/p", { outDir: dir, now: when, io });
    const b = await archiveOne("https://example.com/p", { outDir: dir, now: when, io });
    expect(a.files.html.path).not.toBe(b.files.html.path);
  });

  test("two captures of one address started together get different names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const io = { fetchPage: okPage, findMonolith: () => null, renderedHtml: async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: true, html: "<html>dom</html>" }; }, screenshot: async () => ({ ok: false, error: "x" }) };
    const [a, b] = await Promise.all([archiveOne("https://example.com/p", { outDir: dir, now: when, io }), archiveOne("https://example.com/p", { outDir: dir, now: when, io })]);
    expect(a.ok && b.ok).toBe(true);
    expect(a.files.html.path).not.toBe(b.files.html.path);
  });

  test("a script-only page is rendered, and no-js removes scripts in the fallback too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const io = { fetchPage: async () => ({ ok: false, blocked: true, reason: "no-readable-text", url: "https://example.com/app" }), findMonolith: () => null, renderedHtml: async () => ({ ok: true, html: "<html><script>x()</script>app</html>" }), screenshot: async () => ({ ok: false, error: "x" }) };
    const out = await archiveOne("https://example.com/app", { outDir: dir, now: when, noJs: true, io });
    expect(out.ok).toBe(true);
    expect(readFileSync(out.files.html.path, "utf8")).toBe("<html><head>" + NO_SCRIPT_CSP + "</head>app</html>");
    expect(out.partial).toBe(true);
  });

  test("a no-script copy blocks scripts with a policy tag at the top of head", async () => {
    expect(NO_SCRIPT_CSP).toContain("script-src 'none'");
    expect(blockScripts('<html><head lang="en"><title>t</title></head></html>')).toBe('<html><head lang="en">' + NO_SCRIPT_CSP + "<title>t</title></head></html>");
    expect(blockScripts("plain")).toBe("<head>" + NO_SCRIPT_CSP + "</head>plain");
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const io = { fetchPage: okPage, findMonolith: () => "/bin/monolith", startGuard: stubGuard(), run: async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], "<html><head></head><body>m</body></html>"); return { ok: true }; }, screenshot: async () => ({ ok: false, error: "x" }) };
    const out = await archiveOne("https://example.com/m", { outDir: dir, now: when, noJs: true, io });
    const saved = readFileSync(out.files.html.path, "utf8");
    expect(saved.startsWith("<html><head>" + NO_SCRIPT_CSP)).toBe(true);
    expect(out.files.html.sha256).toBe(createHash("sha256").update(saved).digest("hex"));
  });

  test("monolith gets argv, never a shell string", () => {
    expect(monolithArgs("https://example.com", "/o.html", { noJs: true })).toEqual(["-j", "-t", "60", "-o", "/o.html", "https://example.com"]);
  });

  test("monolith fetches the page and everything it loads through the internal-address guard", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    let seen;
    const io = {
      fetchPage: okPage,
      findMonolith: () => "/bin/monolith",
      startGuard: stubGuard([{ host: "intranet.example.com", shown: "intranet.example.com:80", kind: "private-network" }]),
      run: async (_f, args, env) => { seen = env; writeFileSync(args[args.indexOf("-o") + 1], "<html>m</html>"); return { ok: true }; },
      screenshot: async (_u, out) => { writeFileSync(out, "png"); return { ok: true }; },
    };
    const prev = process.env.NO_PROXY;
    process.env.NO_PROXY = "*";
    try {
      const out = await archiveOne("https://example.com/g", { outDir: dir, now: when, io });
      for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) expect(seen?.[name]).toBe("http://127.0.0.1:9");
      expect(seen.NO_PROXY).toBeUndefined();
      expect(out.blockedRequests).toEqual(["intranet.example.com:80 (private-network)"]);
      expect(out.partial).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = prev;
    }
  });

  test("a page whose own address the guard refused is skipped, not archived", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const io = {
      fetchPage: okPage,
      findMonolith: () => "/bin/monolith",
      startGuard: stubGuard([{ host: "example.com", shown: "example.com:443", kind: "private-network" }]),
      run: async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], "not fetched"); return { ok: true }; },
      screenshot: async () => ({ ok: false, error: "x" }),
    };
    const out = await archiveOne("https://example.com/r", { outDir: dir, now: when, io });
    expect(out).toMatchObject({ ok: false, skipped: true, reason: "private-network" });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("skips a page that asks for a login", async () => {
    const out = await archiveOne("https://example.com/x", { outDir: mkdtempSync(join(tmpdir(), "wa-")), io: { fetchPage: async () => ({ ok: false, blocked: true, reason: "login-required", detail: "d" }) } });
    expect(out).toMatchObject({ ok: false, skipped: true, reason: "login-required" });
  });

  test("writes the archive and a receipt whose hash matches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const io = {
      fetchPage: okPage,
      findMonolith: () => "/usr/bin/monolith",
      startGuard: stubGuard(),
      run: async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], "<html>archived</html>"); return { ok: true }; },
      screenshot: async (_u, out) => { writeFileSync(out, "png"); return { ok: true }; },
    };
    const out = await archiveOne("https://example.com/terms", { outDir: dir, now: when, io });
    expect(out.ok).toBe(true);
    expect(out.method).toBe("monolith");
    const meta = JSON.parse(readFileSync(out.files.html.path.replace(/\.html$/, ".meta.json"), "utf8"));
    expect(meta.files.html.sha256).toBe(createHash("sha256").update("<html>archived</html>").digest("hex"));
    expect(meta.files.screenshot.bytes).toBe(3);
  });

  test("without monolith it saves the rendered page and says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-"));
    const out = await archiveOne("https://example.com/p", { outDir: dir, now: when, io: { fetchPage: okPage, findMonolith: () => null, renderedHtml: async () => ({ ok: true, html: "<html>dom</html>" }), screenshot: async () => ({ ok: false, error: "no browser" }) } });
    expect(out.method).toBe("browser-dom");
    expect(out.note).toContain("monolith not installed");
    expect(out.screenshotError).toBe("no browser");
  });
});

test("loop1: redacts secret query params, skips comment-masked <head>, detects SPA login wall even with monolith, and propagates browser blockedRequests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-l1-"));
  const sec = "s3cr3t999";
  const out = await archiveOne("https://example.com/doc?access_token=" + sec, { outDir: dir, now: when, io: { fetchPage: okPage, findMonolith: () => null, renderedHtml: async () => ({ ok: true, html: "<html><!-- <head> --><head></head><body>ok</body></html>", blockedRequests: ["127.0.0.1:80 (loopback)"] }), screenshot: async () => ({ ok: true }) } });
  expect(out.ok).toBe(true);
  expect(JSON.stringify(out)).not.toContain(sec);
  expect(out.blockedRequests).toEqual(["127.0.0.1:80 (loopback)"]);
  expect(out.partial).toBe(true);
  expect(blockScripts("<html><!-- <head> --><head></head></html>")).toBe("<html><!-- <head> --><head>" + NO_SCRIPT_CSP + "</head></html>");
  const spaWall = await archiveOne("https://example.com/app", { outDir: dir, now: when, io: { fetchPage: async () => ({ ok: false, blocked: true, reason: "no-readable-text", url: "https://example.com/app" }), findMonolith: () => "/usr/bin/monolith", renderedHtml: async () => ({ ok: true, html: "<html><title>Sign in</title><form><input type=\"password\">Sign in to continue</form></html>" }), screenshot: async () => ({ ok: true }) } });
  expect(spaWall).toMatchObject({ ok: false, skipped: true, reason: "login-required" });
});

test("loop2: strips monolith metadata comment and base-tag query secrets, blocks remote assets in offline CSP, sanitizes errors, and fails closed on SPA render failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-l2-"));
  const sec = "topsecret999";
  expect(NO_SCRIPT_CSP).toContain("default-src 'none'");
  const mOut = await archiveOne("https://example.com/doc?token=" + sec, {
    outDir: dir, now: when, noJs: true,
    io: {
      fetchPage: okPage,
      findMonolith: () => "/usr/bin/monolith",
      startGuard: stubGuard(),
      run: async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], "<!doctype html><!-- Saved from https://example.com/doc?token=" + sec + " --><html><head></head><body>ok</body></html>"); return { ok: true }; },
      screenshot: async () => ({ ok: true }),
    },
  });
  expect(mOut.ok).toBe(true);
  expect(readFileSync(mOut.files.html.path, "utf8")).not.toContain(sec);
  const keepJsOut = await archiveOne("https://example.com/page?api_key=" + sec, {
    outDir: dir, now: when, noJs: false,
    io: { fetchPage: okPage, findMonolith: () => null, renderedHtml: async () => ({ ok: true, html: "<html><head></head><body>ok</body></html>" }), screenshot: async () => ({ ok: true }) },
  });
  expect(keepJsOut.ok).toBe(true);
  expect(readFileSync(keepJsOut.files.html.path, "utf8")).not.toContain(sec);
  const errOut = await archiveOne("https://example.com/fail?sig=" + sec, {
    outDir: dir, now: when, noJs: true,
    io: { fetchPage: okPage, findMonolith: () => "/usr/bin/monolith", startGuard: stubGuard(), run: async () => ({ ok: false, error: "failed fetching https://example.com/fail?sig=" + sec }), screenshot: async () => ({ ok: false }) },
  });
  expect(errOut.ok).toBe(false);
  expect(JSON.stringify(errOut)).not.toContain(sec);
  const spaFail = await archiveOne("https://example.com/spa", {
    outDir: dir, now: when, noJs: true,
    io: { fetchPage: async () => ({ ok: false, blocked: true, reason: "no-readable-text", url: "https://example.com/spa", body: "<html><body></body></html>" }), findMonolith: () => null, renderedHtml: async () => ({ ok: false, error: "chrome crashed" }), screenshot: async () => ({ ok: false }) },
  });
  expect(spaFail.ok).toBe(false);
  expect(spaFail.error).toContain("chrome crashed");
});

test("loop3: strips meta-refresh, handles commented scripts & unspaced onerror, sanitizes existing <base href>, preserves DOCTYPE, redacts authkey, detects monolith block, rejects empty flags", async () => {
  const { parseArgs, redactUrl } = await import("../../../skills/web-archive/scripts/archive.mjs");
  expect(() => parseArgs(["--out", "", "https://example.com"])).toThrow();
  expect(() => parseArgs(["--file", ""])).toThrow();
  expect(redactUrl("https://example.com/s?authkey=secret123")).not.toContain("secret123");
  expect(redactUrl("https://" + "user" + ":" + "pw" + "@not a url?tok=secret123")).not.toContain("secret123");
  const stripped = stripScripts('<!-- <script> --><p>keep</p><meta http-equiv="refresh" content="0;url=https://evil.test"><img src="x"onerror="alert(1)"><script>bad()</script>');
  expect(stripped).toContain("<p>keep</p>");
  expect(stripped).not.toContain("refresh");
  expect(stripped).not.toContain("onerror");
  const blocked = blockScripts("<!DOCTYPE html><title>about <head> tags</title><p>hi</p>");
  expect(blocked.startsWith("<!DOCTYPE html><head>")).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "wa-l3-"));
  const baseOut = await archiveOne("https://example.com/doc", {
    outDir: dir, now: when, noJs: false,
    io: { fetchPage: okPage, findMonolith: () => null, renderedHtml: async () => ({ ok: true, html: '<html><head><base href="https://' + 'u' + ':' + 'p' + '@example.com/doc?authkey=tok999"></head><body>ok</body></html>' }), screenshot: async () => ({ ok: false, error: "no chrome" }) },
  });
  expect(baseOut.ok).toBe(true);
  expect(readFileSync(baseOut.files.html.path, "utf8")).not.toContain("tok999");
  expect(baseOut.note || "").not.toContain("use the PNG");
  const monoWall = await archiveOne("https://example.com/wall", {
    outDir: dir, now: when, noJs: true,
    io: {
      fetchPage: okPage, findMonolith: () => "/usr/bin/monolith", startGuard: stubGuard(),
      run: async (_f, args) => { writeFileSync(args[args.indexOf("-o") + 1], '<html><title>Sign in</title><form><input type="password">Sign in to continue</form></html>'); return { ok: true }; },
      screenshot: async () => ({ ok: true }),
    },
  });
  expect(monoWall).toMatchObject({ ok: false, skipped: true, reason: "login-required" });
});
