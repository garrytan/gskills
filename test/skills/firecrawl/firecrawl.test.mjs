import { describe, expect, test } from "bun:test";
import { buildRequest, call, parseArgs } from "../../../skills/firecrawl/scripts/firecrawl.mjs";

const req = (argv) => { const { command, opts } = parseArgs(argv); return buildRequest(command, opts); };

describe("firecrawl", () => {
  test("scrape defaults to main-content markdown", () => {
    expect(req(["scrape", "https://example.com/a"])).toEqual({ method: "POST", path: "/scrape", body: { url: "https://example.com/a", formats: ["markdown"], onlyMainContent: true } });
  });

  test("search adds page text only with --full", () => {
    expect(req(["search", "a", "b"]).body).toEqual({ query: "a b", limit: 5 });
    expect(req(["search", "q", "--full", "--limit", "2"]).body).toEqual({ query: "q", limit: 2, scrapeOptions: { formats: ["markdown"] } });
  });

  test("crawl refuses to run without a limit and keeps path filters", () => {
    expect(() => req(["crawl", "https://example.com"])).toThrow("--limit");
    expect(req(["crawl", "https://example.com", "--limit", "10", "--include", "/docs/*"]).body).toMatchObject({ limit: 10, includePaths: ["/docs/*"] });
  });

  test("rejects bad input", () => {
    expect(() => req(["scrape", "file:///etc/passwd"])).toThrow();
    expect(() => req(["scrape", "https://example.com", "--formats", "pdf"])).toThrow("unknown format");
    expect(() => req(["status", "../x"])).toThrow();
    expect(() => req(["extract", "https://example.com"])).toThrow();
    expect(() => req(["extract", "--prompt", "x"])).toThrow("at least one URL");
    expect(() => req(["extract", "https://example.com/*", "--prompt", "x"])).toThrow("wildcard");
    const many = Array.from({ length: 21 }, (_, i) => "https://example.com/p" + i);
    expect(() => req(["extract", ...many, "--prompt", "x"])).toThrow("at most 20");
    expect(req(["extract", ...many.slice(0, 20), "--prompt", "x"]).body.urls).toHaveLength(20);
    expect(() => req(["crawl", "https://example.com", "--limit", "-3"])).toThrow();
    expect(() => req(["crawl", "https://example.com", "--limit", "Infinity"])).toThrow();
    const withLogin = new URL("https://example.com/");
    withLogin.username = "user";
    withLogin.password = "pw";
    expect(() => req(["scrape", withLogin.href])).toThrow("credentials");
    expect(() => req(["scrape", "https://bucket.example.com/f.pdf?X-Amz-Signature=abc"])).toThrow("signed links");
    expect(() => req(["crawl", "https://example.com/?access_token=abc", "--limit", "5"])).toThrow("signed links");
    expect(req(["scrape", "https://example.com/a?page=2"]).body.url).toBe("https://example.com/a?page=2");
    expect(req(["scrape", "https://example.com/cb#access_token=abc"]).body.url).toBe("https://example.com/cb");
  });

  test("strips every fragment, page routes included, so a key in a share link never leaves the machine", () => {
    expect(req(["scrape", "https://app.example.com/#/settings"]).body.url).toBe("https://app.example.com/");
    expect(req(["scrape", "https://share.example.com/file/abc#k3yMaterialXYZ"]).body.url).toBe("https://share.example.com/file/abc");
    expect(req(["scrape", "https://app.example.com/#/cb?token=abc"]).body.url).toBe("https://app.example.com/");
    expect(req(["map", "https://example.com/cb#state=1&password=y"]).body.url).toBe("https://example.com/cb");
    expect(req(["scrape", "https://example.com/cb#id_token=j&state=1"]).body.url).toBe("https://example.com/cb");
    expect(req(["scrape", "https://example.com/cb#refresh_token=r"]).body.url).toBe("https://example.com/cb");
    expect(req(["scrape", "https://example.com/cb#access_token=s?x=1"]).body.url).toBe("https://example.com/cb");
  });

  test("status reads crawl or extract jobs, next follows only Firecrawl's own pages", () => {
    expect(req(["status", "abcd-1234-efgh"]).path).toBe("/crawl/abcd-1234-efgh");
    expect(req(["status", "abcd-1234-efgh", "--extract"]).path).toBe("/extract/abcd-1234-efgh");
    expect(req(["next", "https://api.firecrawl.dev/v2/crawl/abcd-1234?skip=10"]).path).toBe("/crawl/abcd-1234?skip=10");
    expect(() => req(["next", "https://example.com/v2/crawl/x"])).toThrow();
  });

  test("a non-JSON success is an error", async () => {
    const out = await call(req(["scrape", "https://example.com"]), { env: { FIRECRAWL_API_KEY: "k" }, fetchImpl: async () => new Response("<html>") });
    expect(out.ok).toBe(false);
  });

  test("sends a bearer header, never without a key", async () => {
    await expect(call({ method: "GET", path: "/crawl/x" }, { env: {}, fetchImpl: async () => { throw new Error("no"); } })).rejects.toThrow("FIRECRAWL_API_KEY");
    let seen;
    const out = await call(req(["scrape", "https://example.com"]), { env: { FIRECRAWL_API_KEY: "test-value" }, fetchImpl: async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ success: true, data: { markdown: "# Hi" } })); } });
    expect(seen.url).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(seen.init.headers.authorization).toBe("Bearer test-value");
    expect(out).toEqual({ ok: true, success: true, data: { markdown: "# Hi" } });
  });

  test("reports API failures as data", async () => {
    const out = await call(req(["scrape", "https://example.com"]), { env: { FIRECRAWL_API_KEY: "k" }, fetchImpl: async () => new Response(JSON.stringify({ success: false, error: "rate limited" }), { status: 429 }) });
    expect(out).toEqual({ ok: false, status: 429, error: "rate limited" });
  });
});

test("loop2: rejects *_token URLs, Tailscale hosts, unsupported per-command flags, and extra scrape URLs", () => {
  expect(() => req(["scrape", "https://example.com/a?auth_token=secret"])).toThrow(/signed links/);
  expect(() => req(["scrape", "https://box." + "example-net.ts" + ".net/app"])).toThrow(/private or local/);
  expect(() => req(["scrape", "https://example.com/a", "https://example.com/b"])).toThrow(/exactly one URL/);
  expect(() => req(["scrape", "https://example.com/a", "--limit", "5"])).toThrow(/not valid with scrape/);
  expect(parseArgs(["--help"]).command).toBe("help");
});

test("loop3: preflight & cancel build cleanly, hash-routed SPAs & secret search queries are refused, and non-JSON 429 preserves retryAfter", async () => {
  const { buildRequest, call } = await import("../../../skills/firecrawl/scripts/firecrawl.mjs");
  expect(buildRequest("preflight", { positional: ["https://example.com/docs"] })).toMatchObject({ local: true, command: "preflight" });
  expect(buildRequest("cancel", { positional: ["job-12345678"] })).toEqual({ method: "DELETE", path: "/crawl/job-12345678" });
  expect(buildRequest("scrape", { positional: ["https://app.example.com/#/dashboard"] }).body.url).toBe("https://app.example.com/");
  expect(() => buildRequest("search", { positional: ["site:box.internal secrets"] })).toThrow(/private or internal/);
  const r429 = await call({ method: "GET", path: "/crawl/job-12345678" }, { env: { FIRECRAWL_API_KEY: "k" }, fetchImpl: async () => new Response("rate limited", { status: 429, headers: { "retry-after": "15" } }) });
  expect(r429).toMatchObject({ ok: false, status: 429, retryAfter: "15" });
});

test("review fix: search query with public URL builds cleanly; private or signed URL is refused", async () => {
  const { buildRequest } = await import("../../../skills/firecrawl/scripts/firecrawl.mjs");
  expect(buildRequest("search", { positional: ["compare", "https://example.com/page"] }).path).toBe("/search");
  expect(() => buildRequest("search", { positional: ["see", "http://" + [10, 0, 0, 5].join(".") + "/internal"] })).toThrow(/private or local/);
  expect(() => buildRequest("search", { positional: ["see", "https://example.com/p?api_key=secret"] })).toThrow(/signed links/);
});
