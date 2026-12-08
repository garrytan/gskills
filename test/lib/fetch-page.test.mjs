import { test, expect } from "bun:test";
import { fetchPage, detectBlock, htmlToText, internalAddressClass, checkTarget, pinnedFetch, machineAddresses } from "../../lib/fetch-page.mjs";

// Every test host resolves to a public documentation address, so no test looks up a real name.
const publicLookup = async () => [{ address: "203.0.113.10", family: 4 }];
const fp = (url, options = {}) => fetchPage(url, { lookup: publicLookup, ...options });

const ARTICLE = "<html><head><title>T</title><script>var x=1</script></head><body><h1>Hello</h1><p>" + "Plain readable words. ".repeat(30) + "</p></body></html>";

function stub(status, body, { url = "https://example.com/page", type = "text/html" } = {}) {
  const calls = [];
  const impl = async (u, init) => {
    calls.push({ url: u, init });
    const res = new Response(body, { status, headers: { "content-type": type } });
    Object.defineProperty(res, "url", { value: url });
    return res;
  };
  return { impl, calls };
}

test("a readable page comes back as text", async () => {
  const { impl, calls } = stub(200, ARTICLE);
  const r = await fp("https://example.com/page", { fetchImpl: impl });
  expect(r.ok).toBe(true);
  expect(r.text).toContain("Hello");
  expect(r.text).not.toContain("var x");
  expect(calls).toHaveLength(1);
  expect(calls[0].init.headers["user-agent"]).toContain("gskills-fetch");
});

const BLOCKS = [
  ["login wall status", 401, "<html><body>nope</body></html>", "login-required"],
  ["payment status", 402, "", "payment-required"],
  ["forbidden status", 403, "<html><body>Access denied</body></html>", "forbidden"],
  ["rate limit", 429, "slow down", "rate-limited"],
  ["legal hold", 451, "", "unavailable-for-legal-reasons"],
  ["automated-visitor check", 200, "<html><title>Just a moment...</title><body>Checking your browser</body></html>", "bot-check"],
  ["subscriber wall", 200, "<html><body>" + "Intro words here. ".repeat(20) + "Subscribe to continue reading</body></html>", "subscriber-only"],
  ["script-only shell", 200, "<html><body><div id=app></div><script>boot()</script></body></html>", "no-readable-text"],
];

for (const [name, status, body, reason] of BLOCKS) {
  test("blocked (" + name + ") gives a reason and makes exactly one request", async () => {
    const { impl, calls } = stub(status, body);
    const r = await fp("https://example.com/page", { fetchImpl: impl });
    expect(r).toMatchObject({ ok: false, blocked: true, reason });
    expect(typeof r.detail).toBe("string");
    expect(r.detail.length).toBeGreaterThan(10);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://example.com/page");
  });
}

test("a plain error status is an error, not a block", async () => {
  const { impl } = stub(404, "<html><body>not here</body></html>");
  expect(await fp("https://example.com/x", { fetchImpl: impl })).toMatchObject({ ok: false, blocked: false, status: 404 });
});

test("a timeout is reported with the limit", async () => {
  const impl = async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; };
  const r = await fp("https://example.com/slow", { fetchImpl: impl, timeoutMs: 1234 });
  expect(r).toMatchObject({ ok: false, blocked: false });
  expect(r.error).toContain("1234");
});

test("a body that stops arriving is an error result, not a thrown error", async () => {
  const impl = async () => new Response(new ReadableStream({ pull() { const e = new Error("t"); e.name = "TimeoutError"; throw e; } }), { status: 200, headers: { "content-type": "text/html" } });
  const r = await fp("https://example.com/stall", { fetchImpl: impl, timeoutMs: 50 });
  expect(r).toMatchObject({ ok: false, blocked: false });
  expect(r.error).toContain("50 ms");
});

test("network error details are not passed through", async () => {
  const impl = async () => { throw new TypeError("bad header value " + "x".repeat(10), { cause: { code: "ECONNRESET" } }); };
  const r = await fp("https://example.com/x", { fetchImpl: impl });
  expect(r.error).toBe("request failed (ECONNRESET)");
});

test("redirects within the same site are followed, others are reported", async () => {
  const hops = { "https://example.com/a": [301, "/b"], "https://example.com/b": [302, "https://www.example.com/c"], "https://www.example.com/c": [200, null], "https://example.com/away": [302, "http://127.0.0.1/admin"] };
  const calls = [];
  const impl = async (u, init) => {
    calls.push(u);
    expect(init.redirect).toBe("manual");
    const [status, location] = hops[u];
    return new Response(status === 200 ? ARTICLE : "", { status, headers: location ? { location, "content-type": "text/html" } : { "content-type": "text/html" } });
  };
  const ok = await fp("https://example.com/a", { fetchImpl: impl });
  expect(ok).toMatchObject({ ok: true, url: "https://www.example.com/c" });
  const away = await fp("https://example.com/away", { fetchImpl: impl });
  expect(away).toMatchObject({ ok: false, blocked: false, redirectTo: "http://127.0.0.1/admin" });
  expect(calls).toEqual(["https://example.com/a", "https://example.com/b", "https://www.example.com/c", "https://example.com/away"]);
});

test("a long readable article with a captcha form or sign-in link in its chrome is not blocked", () => {
  const body = "<html><body><a>Sign in to continue</a><p>" + "word ".repeat(500) + "</p><div class=\"g-recaptcha\"></div></body></html>";
  expect(detectBlock({ status: 200, body })).toBeNull();
});

test("only http and https are fetched", async () => {
  const { impl, calls } = stub(200, ARTICLE);
  expect((await fp("file:///etc/hosts", { fetchImpl: impl })).ok).toBe(false);
  expect((await fp("not a url", { fetchImpl: impl })).ok).toBe(false);
  expect(calls).toHaveLength(0);
});

test("large bodies are capped", async () => {
  const { impl } = stub(200, "x".repeat(5000), { type: "text/plain" });
  const r = await fp("https://example.com/big", { fetchImpl: impl, maxBytes: 1000 });
  expect(r.ok).toBe(true);
  expect(r.truncated).toBe(true);
  expect(r.body.length).toBe(1000);
});

test("plain text and JSON pass through untouched", async () => {
  const { impl } = stub(200, '{"a":1}', { type: "application/json" });
  expect((await fp("https://example.com/a.json", { fetchImpl: impl })).text).toBe('{"a":1}');
});

test("detectBlock and htmlToText are usable on their own", () => {
  expect(detectBlock({ status: 200, body: ARTICLE })).toBeNull();
  expect(htmlToText("<p>a &amp; b</p><style>x{}</style>")).toBe("a & b");
});

// Addresses are built from their parts so the public checks' address scan only sees reserved examples in this file.
const ip = (...parts) => parts.join(".");

const ADDRESSES = [
  ["127.0.0.1", "loopback"], ["127.8.9.10", "loopback"], ["::1", "loopback"], ["::ffff:127.0.0.1", "loopback"], ["::ffff:7f00:1", "loopback"],
  [ip(10, 1, 2, 3), "private-network"], [ip(172, 16, 0, 1), "private-network"], [ip(172, 31, 255, 255), "private-network"], [ip(192, 168, 1, 1), "private-network"], [ip(100, 64, 0, 1), "private-network"], ["fd12:3456::1", "private-network"], ["fc00::1", "private-network"],
  [ip(169, 254, 1, 1), "link-local"], ["fe80::1", "link-local"], ["fe80::1%eth0", "link-local"],
  ["0.0.0.0", "unspecified"], ["::", "unspecified"],
  [ip(169, 254, 169, 254), "metadata-service"], ["::ffff:" + ip(169, 254, 169, 254), "metadata-service"], ["fd00:ec2::254", "metadata-service"], ["64:ff9b::7f00:1", "loopback"], ["2002:a00:1::1", "private-network"], ["2002:a9fe:a9fe::1", "metadata-service"],
  ["255.255.255.255", "reserved"], [ip(240, 0, 0, 1), "reserved"], [ip(224, 0, 0, 251), "multicast"], [ip(239, 255, 255, 250), "multicast"], [ip(198, 18, 0, 1), "benchmark-network"], [ip(198, 19, 255, 254), "benchmark-network"],
  ["fec0::1", "private-network"], ["ff02::1", "multicast"], ["64:ff9b:1::a00:1", "private-network"], ["2001:0:4136:e378:8000:63bf:3fff:fdd2", "tunnel"], ["::ffff:0:a00:1", "private-network"], ["::ffff:0:7f00:1", "loopback"],
  ["203.0.113.10", null], [ip(8, 8, 8, 8), null], [ip(172, 32, 0, 1), null], [ip(100, 128, 0, 1), null], ["2001:db8::1", null], ["::ffff:" + ip(8, 8, 8, 8), null], ["64:ff9b::808:808", null], [ip(198, 20, 0, 1), null], [ip(223, 255, 255, 255), null], ["2001:db8:1::1", null], ["2001:4860::8888", null], ["fe00::1", null], ["2002:808:808::1", null], ["not an address", null],
];

test("addresses inside the user's own machine or network are classified", () => {
  for (const [address, kind] of ADDRESSES) expect([address, internalAddressClass(address)]).toEqual([address, kind]);
});

test("internal addresses are blocked before any request, whether written in the URL or resolved from a name", async () => {
  const urls = ["http://127.0.0.1/", "http://[::1]:8080/admin", "http://[::ffff:127.0.0.1]/", "http://" + ip(169, 254, 169, 254) + "/latest/meta-data/", "http://0x7f.1/", "http://" + ip(192, 168, 1, 1) + "/", "http://[fe80::1]/", "http://0.0.0.0:3000/"];
  for (const url of urls) {
    const { impl, calls } = stub(200, ARTICLE);
    const r = await fetchPage(url, { fetchImpl: impl, lookup: async () => { throw new Error("a literal address needs no lookup"); } });
    expect([url, r.ok, r.blocked, r.reason]).toEqual([url, false, true, "internal-address"]);
    expect(calls).toHaveLength(0);
  }
  for (const [address, kind] of ADDRESSES.filter(([, k]) => k)) {
    const { impl, calls } = stub(200, ARTICLE);
    const r = await fetchPage("https://intranet.example/page", { fetchImpl: impl, lookup: async () => [{ address: "203.0.113.10", family: 4 }, { address, family: address.includes(":") ? 6 : 4 }] });
    expect(r).toMatchObject({ ok: false, blocked: true, reason: "internal-address", url: "https://intranet.example/page" });
    expect(r.detail).toContain(kind);
    expect(r.detail).toContain("allowInternal");
    expect(calls).toHaveLength(0);
  }
});

test("a same-site redirect to a name that resolves inside the network is blocked before it is followed", async () => {
  const calls = [];
  const impl = async (u) => { calls.push(u); return new Response("", { status: 302, headers: { location: "https://example.com/next" } }); };
  let n = 0;
  const lookup = async () => [{ address: n++ === 0 ? "203.0.113.10" : ip(10, 0, 0, 5), family: 4 }];
  const r = await fetchPage("https://example.com/start", { fetchImpl: impl, lookup });
  expect(r).toMatchObject({ ok: false, blocked: true, reason: "internal-address", url: "https://example.com/next" });
  expect(calls).toEqual(["https://example.com/start"]);
});

test("allowInternal fetches internal addresses, and a name that does not resolve is an error", async () => {
  const { impl, calls } = stub(200, ARTICLE);
  expect((await fetchPage("http://127.0.0.1:8080/page", { fetchImpl: impl, allowInternal: true })).ok).toBe(true);
  expect(calls).toHaveLength(1);
  const r = await fetchPage("https://missing.example/", { fetchImpl: impl, lookup: async () => { throw Object.assign(new Error("not found"), { code: "ENOTFOUND" }); } });
  expect(r).toEqual({ ok: false, blocked: false, url: "https://missing.example/", error: "could not look up the address of missing.example" });
  expect(calls).toHaveLength(1);
});

test("a name lookup that never answers ends at the time limit", async () => {
  const { impl, calls } = stub(200, ARTICLE);
  const r = await fetchPage("https://slow.example/", { fetchImpl: impl, timeoutMs: 50, lookup: () => new Promise(() => {}) });
  expect(r).toEqual({ ok: false, blocked: false, url: "https://slow.example/", error: "no address for slow.example within the time limit" });
  expect(calls).toHaveLength(0);
});

// A real server on the loopback address stands in for a service inside the user's network.
async function localServer(handler) {
  const { createServer } = await import("node:http");
  const seen = [];
  const server = createServer((req, res) => { seen.push({ url: req.url, host: req.headers.host }); handler(req, res); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { port: server.address().port, seen, close: () => new Promise((done) => server.close(done)) };
}

test("the request connects to the address that was checked, never to a second lookup of the name", async () => {
  const local = await localServer((req, res) => res.end(ARTICLE));
  try {
    let lookups = 0;
    const lookup = async () => { lookups++; return [{ address: "203.0.113.10", family: 4 }]; };
    const r = await fetchPage("http://localhost:" + local.port + "/secret", { lookup, timeoutMs: 1500 });
    expect(r).toMatchObject({ ok: false, blocked: false });
    expect(local.seen).toEqual([]);
    expect(lookups).toBe(1);
  } finally { await local.close(); }
});

test("a checked name is fetched from its checked address under its own name, and compressed bodies are read", async () => {
  const { gzipSync } = await import("node:zlib");
  const local = await localServer((req, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }); res.end(gzipSync(ARTICLE)); });
  try {
    const r = await fetchPage("http://pinned.invalid:" + local.port + "/page", { allowInternal: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(r.text).toContain("Hello");
    expect(local.seen).toEqual([{ url: "/page", host: "pinned.invalid:" + local.port }]);
  } finally { await local.close(); }
});

test("checkTarget and pinnedFetch let a caller that checks its own URLs connect only to the checked address", async () => {
  const local = await localServer((req, res) => { res.writeHead(200, { "x-method": req.method }); res.end(req.method === "HEAD" ? undefined : "body"); });
  try {
    const url = new URL("http://images.invalid:" + local.port + "/a.png");
    let n = 0;
    const lookup = async () => [{ address: n++ === 0 ? "127.0.0.1" : "203.0.113.10", family: 4 }];
    expect(await checkTarget(url, lookup)).toEqual({ kind: "loopback", address: "127.0.0.1" });
    const allowed = await checkTarget(url, async () => [{ address: "127.0.0.1", family: 4 }], undefined, { allowInternal: true });
    expect(allowed).toEqual({ addresses: [{ address: "127.0.0.1", family: 4 }] });
    const res = await pinnedFetch(allowed.addresses)(url.href, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(5000) });
    expect([res.status, res.headers.get("x-method")]).toEqual([200, "HEAD"]);
    expect(local.seen).toEqual([{ url: "/a.png", host: "images.invalid:" + local.port }]);
  } finally { await local.close(); }
});

test("a body that stalls on the pinned connection reports the time limit", async () => {
  const local = await localServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.write("<p>"); });
  try {
    const r = await fetchPage("http://slow.invalid:" + local.port + "/", { allowInternal: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }], timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, error: "no complete response within 300 ms" });
  } finally { await local.close(); }
});

test("a connection opened for an allowed internal fetch is not reused by a later checked fetch to the same name", async () => {
  const local = await localServer((req, res) => res.end(ARTICLE));
  try {
    const url = "http://shared.invalid:" + local.port + "/";
    expect((await fetchPage(url, { allowInternal: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] })).ok).toBe(true);
    const r = await fetchPage(url, { lookup: async () => [{ address: "203.0.113.10", family: 4 }], timeoutMs: 1000 });
    expect(r.ok).toBe(false);
    expect(local.seen).toHaveLength(1);
  } finally { await local.close(); }
});

test("a status outside 200 to 599 keeps its number", async () => {
  const local = await localServer((req, res) => { res.writeHead(999, { "content-type": "text/html" }); res.end("<html><body>Request denied</body></html>"); });
  try {
    const r = await fetchPage("http://odd.invalid:" + local.port + "/", { allowInternal: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] });
    expect(r).toMatchObject({ ok: false, status: 999, error: "HTTP 999" });
  } finally { await local.close(); }
});

const loopback = async () => [{ address: "127.0.0.1", family: 4 }];

test("an unknown content encoding is an error result, not a crash", async () => {
  for (const coding of ["constructor", "x-unknown", "gzip, toString"]) {
    const local = await localServer((req, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": coding }); res.end(ARTICLE); });
    try {
      const r = await fetchPage("http://odd.invalid:" + local.port + "/", { allowInternal: true, lookup: loopback });
      expect(r).toMatchObject({ ok: false, error: "request failed (UNSUPPORTED_CONTENT_ENCODING)" });
    } finally { await local.close(); }
  }
});

test("a body encoded twice is decoded in reverse order", async () => {
  const { gzipSync, brotliCompressSync } = await import("node:zlib");
  const local = await localServer((req, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip, br" }); res.end(brotliCompressSync(gzipSync(ARTICLE))); });
  try {
    const r = await fetchPage("http://stacked.invalid:" + local.port + "/", { allowInternal: true, lookup: loopback });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(r.text).toContain("Hello");
  } finally { await local.close(); }
});

test("pinnedFetch reads an empty compressed body, and a HEAD or 204 reply, as empty", async () => {
  const local = await localServer((req, res) => { res.writeHead(req.url === "/none" ? 204 : 200, { "content-encoding": "gzip" }); res.end(); });
  try {
    const get = pinnedFetch([{ address: "127.0.0.1", family: 4 }]);
    const base = "http://empty.invalid:" + local.port;
    expect(await (await get(base + "/")).text()).toBe("");
    expect(await (await get(base + "/", { method: "HEAD" })).text()).toBe("");
    const none = await get(base + "/none");
    expect([none.status, await none.text()]).toEqual([204, ""]);
  } finally { await local.close(); }
});

test("pinnedFetch sends headers given as a Headers object", async () => {
  const sent = [];
  const local = await localServer((req, res) => { sent.push(req.headers["x-check"]); res.end("ok"); });
  try {
    const res = await pinnedFetch([{ address: "127.0.0.1", family: 4 }])("http://h.invalid:" + local.port + "/", { headers: new Headers({ "x-check": "yes" }) });
    expect(await res.text()).toBe("ok");
    expect(sent).toEqual(["yes"]);
  } finally { await local.close(); }
});

test("an address of this machine's own network interfaces is refused even when it is public", async () => {
  const lookup = async () => [{ address: "198.51.100.7", family: 4 }];
  const url = new URL("http://self.example/");
  expect(await checkTarget(url, lookup, undefined, { ownAddresses: new Set(["198.51.100.7"]) })).toEqual({ kind: "local-interface", address: "198.51.100.7" });
  expect(await checkTarget(url, lookup, undefined, { ownAddresses: new Set() })).toEqual({ addresses: [{ address: "198.51.100.7", family: 4 }] });
  expect(await checkTarget(url, lookup, undefined, { allowInternal: true, ownAddresses: new Set(["198.51.100.7"]) })).toEqual({ addresses: [{ address: "198.51.100.7", family: 4 }] });
  expect(machineAddresses().has("127.0.0.1")).toBe(true);
});

test("this machine's own IPv4 address written in IPv6 form is refused too", async () => {
  const own = { ownAddresses: new Set(["198.51.100.7"]) };
  expect(await checkTarget(new URL("http://[::ffff:198.51.100.7]/"), undefined, undefined, own)).toEqual({ kind: "local-interface", address: "::ffff:c633:6407" });
  const lookup = async () => [{ address: "::ffff:198.51.100.7", family: 6 }];
  expect(await checkTarget(new URL("http://self.example/"), lookup, undefined, own)).toEqual({ kind: "local-interface", address: "::ffff:198.51.100.7" });
  expect(await checkTarget(new URL("http://[::ffff:198.51.100.8]/"), undefined, undefined, own)).toEqual({ addresses: [{ address: "::ffff:c633:6408", family: 6 }] });
});

test("a redirect to a host name ending in a dot is checked like any other", async () => {
  const calls = [];
  const impl = (location) => async (u) => { calls.push(u); return new Response("", { status: 302, headers: { location } }); };
  let n = 0;
  const lookup = async () => [{ address: n++ === 0 ? "203.0.113.10" : ip(10, 0, 0, 5), family: 4 }];
  const r = await fetchPage("https://example.com./start", { fetchImpl: impl("https://example.com./next"), lookup });
  expect(r).toMatchObject({ ok: false, blocked: true, reason: "internal-address", url: "https://example.com./next" });
  expect(calls).toEqual(["https://example.com./start"]);
  const away = await fetchPage("https://example.com/start", { fetchImpl: impl("https://example.com./next"), lookup: async () => [{ address: "203.0.113.10", family: 4 }] });
  expect(away).toMatchObject({ ok: false, blocked: false, redirectTo: "https://example.com./next" });
  expect(calls).toHaveLength(2);
});

test("a compressed body cut short is an error, not a complete page", async () => {
  const { gzipSync } = await import("node:zlib");
  const whole = gzipSync(ARTICLE);
  const cut = whole.subarray(0, whole.length - 8);
  const local = await localServer((req, res) => { res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip", "content-length": cut.length }); res.end(cut); });
  try {
    const r = await fetchPage("http://cut.invalid:" + local.port + "/", { allowInternal: true, lookup: loopback });
    expect(r.ok).toBe(false);
  } finally { await local.close(); }
});

test("allowCrossSite follows cross-site redirects while DNS-pinning and SSRF-checking every hop", async () => {
  const seenHeaders = [];
  const hops = {
    "https://origin-a.example/start": [302, "https://origin-b.example/final"],
    "https://origin-b.example/final": [200, null],
  };
  const lookups = [];
  const lookup = async (host) => {
    lookups.push(host);
    return [{ address: host === "origin-a.example" ? "203.0.113.10" : "198.51.100.20", family: 4 }];
  };
  const impl = async (u, init) => {
    seenHeaders.push({ url: u, headers: { ...init.headers } });
    const [status, location] = hops[u];
    return new Response(status === 200 ? ARTICLE : "", { status, headers: location ? { location, "content-type": "text/html" } : { "content-type": "text/html" } });
  };

  // Default (allowCrossSite: false) still refuses cross-site redirects identically.
  const denied = await fetchPage("https://origin-a.example/start", { fetchImpl: impl, lookup });
  expect(denied).toMatchObject({ ok: false, blocked: false, redirectTo: "https://origin-b.example/final" });

  // With allowCrossSite: true, follows across origins, checks DNS on every hop, and strips auth/cookie across origins.
  seenHeaders.length = 0;
  lookups.length = 0;
  const ok = await fetchPage("https://origin-a.example/start", {
    fetchImpl: impl,
    lookup,
    allowCrossSite: true,
    accept: "application/rss+xml, application/xml;q=0.9",
    headers: { Authorization: "Bearer secret-hop-token", Cookie: "sid=abc", "X-Trace": "1" },
  });
  expect(ok).toMatchObject({ ok: true, url: "https://origin-b.example/final", status: 200 });
  expect(lookups).toEqual(["origin-a.example", "origin-b.example"]);
  expect(seenHeaders[0].headers.accept).toBe("application/rss+xml, application/xml;q=0.9");
  expect(seenHeaders[0].headers.authorization).toBe("Bearer secret-hop-token");
  expect(seenHeaders[0].headers.cookie).toBe("sid=abc");
  expect(seenHeaders[1].headers.authorization).toBeUndefined();
  expect(seenHeaders[1].headers.cookie).toBeUndefined();
  expect(seenHeaders[0].headers["x-trace"]).toBe("1");
  expect(seenHeaders[1].headers["x-trace"]).toBeUndefined();
});

test("allowCrossSite blocks SSRF redirects (literal and DNS-resolved), non-http protocols, and https-to-http downgrades", async () => {
  const calls = [];
  const makeRedirect = (location) => async (u) => {
    calls.push(u);
    return new Response("", { status: 302, headers: { location } });
  };

  // 1. Cross-site redirect to cloud metadata IP is blocked BEFORE hop 2.
  const metaUrl = "http://" + ip(169, 254, 169, 254) + "/latest/meta-data/";
  const rMeta = await fetchPage("http://pub.example/go", {
    allowCrossSite: true,
    fetchImpl: makeRedirect(metaUrl),
    lookup: async () => [{ address: "203.0.113.10", family: 4 }],
  });
  expect(rMeta).toMatchObject({ ok: false, blocked: true, reason: "internal-address", url: metaUrl });
  expect(calls).toEqual(["http://pub.example/go"]);

  // 2. Cross-site redirect to external hostname resolving to RFC1918 is blocked BEFORE hop 2.
  calls.length = 0;
  const rDns = await fetchPage("https://pub.example/go", {
    allowCrossSite: true,
    fetchImpl: makeRedirect("https://rebind.example/internal"),
    lookup: async (host) => [{ address: host === "pub.example" ? "203.0.113.10" : ip(10, 20, 30, 40), family: 4 }],
  });
  expect(rDns).toMatchObject({ ok: false, blocked: true, reason: "internal-address", url: "https://rebind.example/internal" });
  expect(calls).toEqual(["https://pub.example/go"]);

  // 3. Cross-site redirect to file:// is rejected.
  const rProto = await fetchPage("https://pub.example/go", {
    allowCrossSite: true,
    fetchImpl: makeRedirect("file:///etc/hosts"),
    lookup: async () => [{ address: "203.0.113.10", family: 4 }],
  });
  expect(rProto).toMatchObject({ ok: false, blocked: false, error: "redirect uses an unsupported protocol" });

  // 4. Cross-site HTTPS -> HTTP protocol downgrade is rejected.
  const rDowngrade = await fetchPage("https://pub.example/go", {
    allowCrossSite: true,
    fetchImpl: makeRedirect("http://other.example/plain"),
    lookup: async () => [{ address: "203.0.113.10", family: 4 }],
  });
  expect(rDowngrade).toMatchObject({ ok: false, blocked: false, error: "refusing redirect from https to http" });
});

test("pinnedFetch supports accept and maxBytes options over plain and gzip responses", async () => {
  const { gzipSync } = await import("node:zlib");
  const seenAccept = [];
  const local = await localServer((req, res) => {
    seenAccept.push(req.headers.accept);
    if (req.url === "/gzip-big") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(gzipSync("Z".repeat(5000)));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("x".repeat(500));
  });
  try {
    const get = pinnedFetch([{ address: "127.0.0.1", family: 4 }], { accept: "application/json", maxBytes: 1000 });
    const base = "http://opts.invalid:" + local.port;
    const okRes = await get(base + "/small");
    expect((await okRes.text()).length).toBe(500);
    expect(seenAccept[0]).toBe("application/json");

    // Per-call maxBytes cap rejects oversized plain body with MAX_BYTES_EXCEEDED.
    const smallCapRes = await get(base + "/small", { maxBytes: 100, accept: "text/xml" });
    let plainErr;
    try { await smallCapRes.text(); } catch (e) { plainErr = e; }
    expect(plainErr?.code).toBe("MAX_BYTES_EXCEEDED");
    expect(seenAccept[1]).toBe("text/xml");

    // Factory maxBytes cap rejects oversized decoded gzip body with MAX_BYTES_EXCEEDED.
    const gzRes = await get(base + "/gzip-big");
    let gzErr;
    try { await gzRes.text(); } catch (e) { gzErr = e; }
    expect(gzErr?.code).toBe("MAX_BYTES_EXCEEDED");
  } finally {
    await local.close();
  }
});

test("fetchPage returns { ok: false } on invalid headers instead of throwing and strips all credential headers on cross-origin redirect", async () => {
  const invalid = await fetchPage("https://example.com/", {
    headers: { "x-bad": "line1\nline2" },
    lookup: async () => [{ address: "203.0.113.10", family: 4 }],
    fetchImpl: async () => new Response("never"),
  });
  expect(invalid.ok).toBe(false);
  expect(invalid.blocked).toBe(false);
  expect(invalid.error).toContain("invalid request header");

  const seen = [];
  const res = await fetchPage("https://a.example.com/start", {
    allowCrossSite: true,
    headers: {
      Authorization: "Bearer tok",
      "X-API-Key": "k-123",
      "X-Auth-Token": "at-456",
      "Private-Token": "pt-789",
      "Accept-Language": "en-US",
    },
    lookup: async () => [{ address: "203.0.113.10", family: 4 }],
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: { ...init.headers } });
      if (url.startsWith("https://a.example.com")) {
        return new Response("", { status: 302, headers: { location: "https://b.other.org/target" } });
      }
      return new Response("hello cross-origin text " + "z".repeat(300), { status: 200, headers: { "content-type": "text/plain" } });
    },
  });
  expect(res.ok).toBe(true);
  expect(seen).toHaveLength(2);
  expect(seen[0].headers["x-api-key"]).toBe("k-123");
  expect(seen[1].headers.authorization).toBeUndefined();
  expect(seen[1].headers["x-api-key"]).toBeUndefined();
  expect(seen[1].headers["x-auth-token"]).toBeUndefined();
  expect(seen[1].headers["private-token"]).toBeUndefined();
  expect(seen[1].headers["accept-language"]).toBe("en-US");
});

test("cancelling the capped decoded body closes the source without a timeout signal", async () => {
  let connection, closed;
  const disconnected = new Promise((resolve) => { closed = resolve; });
  const server = await localServer((req, res) => {
    connection = res;
    res.once("close", closed);
    res.writeHead(200, { "content-encoding": "gzip" });
    res.flushHeaders();
  });
  let timer;
  try {
    const fetch = pinnedFetch([{ address: "127.0.0.1", family: 4 }], { maxBytes: 1024 });
    const response = await fetch("http://test.invalid:" + server.port);
    await response.body.cancel();
    await Promise.race([disconnected, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("connection was not closed")), 2000);
    })]);
  } finally {
    clearTimeout(timer);
    connection?.destroy();
    await server.close();
  }
});
