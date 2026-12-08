import { describe, expect, test } from "bun:test";
import { buildSearchBody, callExa, contents, contentsFor, parseArgs, search, similar } from "../../../skills/exa/scripts/exa.mjs";

describe("exa", () => {
  test("search body uses highlights by default and camelCase fields", () => {
    const b = buildSearchBody("papers on retrieval", { n: 3, domains: ["example.com"], after: "2026-01-01" });
    expect(b).toEqual({ query: "papers on retrieval", type: "auto", numResults: 3, contents: { highlights: true }, includeDomains: ["example.com"], startPublishedDate: "2026-01-01T00:00:00.000Z" });
  });

  test("text replaces highlights, fresh sets maxAgeHours and is refused on lite", () => {
    expect(contentsFor({ text: true, fresh: true })).toEqual({ text: true, maxAgeHours: 0 });
    expect(() => contentsFor({ fresh: true }, "lite")).toThrow("lite");
  });

  test("rejects bad input", () => {
    expect(() => buildSearchBody("")).toThrow();
    expect(() => buildSearchBody("q", { type: "turbo" })).toThrow();
    expect(() => buildSearchBody("q", { after: "Jan 1" })).toThrow();
    expect(() => buildSearchBody("q", { after: "2026-02-30" })).toThrow();
    expect(() => buildSearchBody("q", { n: "0" })).toThrow();
    expect(() => buildSearchBody("q", { n: "2.5" })).toThrow();
    expect(() => similar("not a url")).toThrow();
    expect(() => contents([])).toThrow();
    expect(() => contents(["file:///etc/hosts"])).toThrow();
  });

  test("a URL carrying a login is refused before any request and never repeated", async () => {
    const withLogin = new URL("https://example.com/private");
    withLogin.username = "someone";
    withLogin.password = "hunter2";
    let called = false;
    const io = { env: { EXA_API_KEY: "k" }, fetchImpl: async () => { called = true; return new Response("{}"); } };
    for (const run of [() => similar(withLogin.href, {}, io), () => contents([withLogin.href], {}, io)]) {
      let message = "";
      try { await run(); } catch (e) { message = e.message; }
      expect(message).toContain("username or password");
      expect(message).not.toContain("hunter2");
      expect(message).not.toContain("someone");
    }
    expect(called).toBe(false);
  });

  test("a signed link or a URL with a token in it is refused before any request", async () => {
    let called = false;
    const io = { env: { EXA_API_KEY: "k" }, fetchImpl: async () => { called = true; return new Response("{}"); } };
    for (const url of ["https://bucket.example.com/f.pdf?X-Amz-Signature=abc&X-Amz-Expires=60", "https://example.com/doc?token=abc", "https://example.com/s?sig=abc"]) {
      let message = "";
      try { await contents([url], {}, io); } catch (e) { message = e.message; }
      expect(message).toContain("signed links");
    }
    expect(called).toBe(false);
    await similar("https://example.com/a?page=2", {}, io);
    expect(called).toBe(true);
    let sent;
    await contents(["https://example.com/cb#access_token=abc"], {}, { env: { EXA_API_KEY: "k" }, fetchImpl: async (_u, init) => { sent = JSON.parse(init.body); return new Response("{}"); } });
    expect(sent.urls).toEqual(["https://example.com/cb"]);
  });

  test("strips every fragment, page routes included, so a key in a share link never leaves the machine", async () => {
    const io = { env: { EXA_API_KEY: "k" }, fetchImpl: async (_u, init) => { sent = JSON.parse(init.body); return new Response("{}"); } };
    let sent;
    await contents(["https://app.example.com/#/send/abc123/k3yMaterialXYZ", "https://example.com/doc#section-2", "https://app.example.com/#/cb?token=abc", "https://example.com/cb#id_token=x&state=1", "https://example.com/cb#refresh_token=r", "https://example.com/cb#access_token=s?x=1"], {}, io);
    expect(sent.urls).toEqual(["https://app.example.com/", "https://example.com/doc", "https://app.example.com/", "https://example.com/cb", "https://example.com/cb", "https://example.com/cb"]);
  });

  test("a 2xx reply without results is an error, not an empty answer", async () => {
    const out = await callExa("/search", {}, { env: { EXA_API_KEY: "k" }, fetchImpl: async () => new Response("<html>oops</html>") });
    expect(out.ok).toBe(false);
  });

  test("contents keeps per-URL failures", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ results: [], statuses: [{ id: "https://example.com/x", status: "error", error: { tag: "CRAWL_NOT_FOUND" } }] }));
    const out = await contents(["https://example.com/x"], {}, { env: { EXA_API_KEY: "k" }, fetchImpl });
    expect(out.failed).toEqual([{ id: "https://example.com/x", status: "error", error: "CRAWL_NOT_FOUND" }]);
  });

  test("missing key names the variable and makes no request", async () => {
    let called = false;
    await expect(search("q", {}, { env: {}, fetchImpl: async () => { called = true; } })).rejects.toThrow("EXA_API_KEY");
    expect(called).toBe(false);
  });

  test("sends the key as a header and shapes the reply", async () => {
    let seen;
    const fetchImpl = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ requestId: "r1", results: [{ title: "T", url: "https://example.com/a", highlights: ["h"] }], notices: ["RESTRICTIONS_RELAXED"], costDollars: { total: 0.01 } })); };
    const out = await search("q", { n: 1 }, { env: { EXA_API_KEY: "test-value" }, fetchImpl });
    expect(seen.url).toBe("https://api.exa.ai/search");
    expect(seen.init.headers["x-api-key"]).toBe("test-value");
    expect(out.ok).toBe(true);
    expect(out.results[0].url).toBe("https://example.com/a");
    expect(out.notices).toEqual(["RESTRICTIONS_RELAXED"]);
    expect(out.costDollars).toBe(0.01);
  });

  test("an HTTP error is returned, not thrown", async () => {
    const out = await callExa("/search", {}, { env: { EXA_API_KEY: "k" }, fetchImpl: async () => new Response(JSON.stringify({ error: "bad request" }), { status: 400 }) });
    expect(out).toEqual({ ok: false, status: 400, error: "bad request" });
  });

  test("parses the command line", () => {
    const { command, opts } = parseArgs(["search", "a", "b", "--n", "2", "--fresh", "--domains", "x.com,y.com"]);
    expect(command).toBe("search");
    expect(opts).toMatchObject({ n: "2", fresh: true, domains: ["x.com", "y.com"], positional: ["a", "b"] });
  });
});

test("refuses private/local hosts, inverted dates, and malformed CLI flags", async () => {
  let called = false;
  const io = { env: { EXA_API_KEY: "k" }, fetchImpl: async () => { called = true; return new Response("{}"); } };
  const loopback = [127, 0, 0, 1].join(".");
  const meta = [169, 254, 169, 254].join(".");
  for (const url of ["http://localhost:3000/secret", "http://" + loopback + "/admin", "http://" + meta + "/latest/meta-data/", "https://intranet.internal/doc"]) {
    expect(() => contents([url], {}, io)).toThrow(/private or local/);
  }
  expect(called).toBe(false);
  expect(() => buildSearchBody("q", { after: "2026-06-01", before: "2026-01-01" })).toThrow(/on or before/);
  expect(() => parseArgs(["search", "q", "--domains"])).toThrow(/requires a value/);
  expect(() => parseArgs(["search", "q", "--bogus"])).toThrow(/unknown option/);
  const netErr = await callExa("/search", {}, { env: { EXA_API_KEY: "k" }, fetchImpl: async () => { throw new Error("socket closed"); } });
  expect(netErr).toEqual({ ok: false, status: 0, error: "socket closed" });
});

test("loop2: hex IPv4-mapped IPv6, trailing-dot localhost, single-label hosts, and unsupported per-command flags are refused", () => {
  const io = { env: { EXA_API_KEY: "k" }, fetchImpl: async () => new Response("{}") };
  for (const url of ["http://[::ffff:7f00:1]/x", "http://localhost./x", "http://intranet/doc", "https://example.com/a?auth_token=abc"]) {
    expect(() => contents([url], {}, io)).toThrow();
  }
  expect(() => parseArgs(["similar", "https://example.com", "--domains", "example.com"])).toThrow(/only valid with search/);
  expect(() => parseArgs(["contents", "https://example.com", "--n", "5"])).toThrow(/not valid with contents/);
  expect(parseArgs(["--help"]).command).toBe("help");
});

test("loop3: public domains starting with fc/fd/fe pass, IPv6 ULA/link-local blocked, --before is end-of-day, and body stream errors return ok:false", async () => {
  let seen;
  const io = { env: { EXA_API_KEY: "k" }, fetchImpl: async (_u, init) => { seen = JSON.parse(init.body); return new Response(JSON.stringify({ results: [] })); } };
  await contents(["https://fda.gov/drugs", "https://fcc.gov/rules", "https://fdic.gov/banks", "https://feast.dev/docs", "https://february.example.com/a"], {}, io);
  expect(seen.urls).toEqual(["https://fda.gov/drugs", "https://fcc.gov/rules", "https://fdic.gov/banks", "https://feast.dev/docs", "https://february.example.com/a"]);
  for (const blocked of ["http://[fc00::1]/a", "http://[fd12:3456::1]/a", "http://[fe80::1]/a", "http://[febf::1]/a"]) {
    expect(() => contents([blocked], {}, io)).toThrow(/private or local/);
  }
  const b = buildSearchBody("q", { after: "2026-01-01", before: "2026-01-01" });
  expect(b.startPublishedDate).toBe("2026-01-01T00:00:00.000Z");
  expect(b.endPublishedDate).toBe("2026-01-01T23:59:59.999Z");
  const badBody = await callExa("/search", {}, { env: { EXA_API_KEY: "k" }, fetchImpl: async () => ({ ok: true, status: 200, text: async () => { throw new Error("body stream reset"); } }) });
  expect(badBody).toEqual({ ok: false, status: 0, error: "body stream reset" });
});
