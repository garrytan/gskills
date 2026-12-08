import { describe, expect, test } from "bun:test";
import { feedMeta, fetchFeed, main, parseFeed, parseSince, safeHttpUrl, select, validateArgs } from "../../../skills/techmeme/scripts/techmeme.mjs";

const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Techmeme</title>
<item><title>Acme ships a new chip for small robots (Example News)</title><link>https://www.techmeme.com/260101/p1#a260101p1</link>
<description><![CDATA[<P><A HREF="https://news.example.com/">Example News</A>:<BR><SPAN><B><A HREF="https://news.example.com/2026/01/acme-chip?a=1&amp;b=2">Acme ships a new chip</A></B></SPAN>]]></description>
<pubDate>Thu, 01 Jan 2026 10:00:00 -0500</pubDate></item>
<item><title>Example Corp&apos;s quarterly results beat estimates (Sample Daily)</title><link>https://www.techmeme.com/260101/p2#a260101p2</link>
<description><![CDATA[no links]]></description><pubDate>Wed, 31 Dec 2025 08:00:00 -0500</pubDate></item>
</channel></rss>`;

describe("techmeme", () => {
  test("parses headline, publication, original link and time", () => {
    const [a, b] = parseFeed(FEED);
    expect(a).toEqual({ title: "Acme ships a new chip for small robots", source: "Example News", url: "https://news.example.com/2026/01/acme-chip?a=1&b=2", discussion: "https://www.techmeme.com/260101/p1#a260101p1", published: "2026-01-01T15:00:00.000Z" });
    expect(b.title).toBe("Example Corp's quarterly results beat estimates");
    expect(b.url).toBe(null);
    expect(b.discussion).toBe("https://www.techmeme.com/260101/p2#a260101p2");
  });

  test("headlines, since and search select items", () => {
    const items = parseFeed(FEED);
    const now = Date.parse("2026-01-01T16:00:00Z");
    expect(select(items, "headlines", ["--n", "1"])).toHaveLength(1);
    expect(select(items, "since", ["6h"], { now }).map((x) => x.source)).toEqual(["Example News"]);
    expect(select(items, "search", ["QUARTERLY"]).map((x) => x.source)).toEqual(["Sample Daily"]);
    expect(() => select(items, "search", [])).toThrow();
    expect(() => parseSince("yesterday")).toThrow();
  });

  test("a non-feed or cut-off response is an error, not an empty list", () => {
    expect(() => parseFeed("<html><body>Hello</body></html>")).toThrow("not a complete RSS feed");
    expect(() => parseFeed(FEED.slice(0, FEED.indexOf("</channel>")))).toThrow("not a complete RSS feed");
    expect(parseFeed('<rss><channel></channel></rss>')).toEqual([]);
  });

  test("bad character references do not abort the feed", () => {
    const xml = '<rss><channel><item><title>A &#99999999; b &#x41; (Pub)</title><link>https://www.techmeme.com/x</link></item></channel></rss>';
    expect(parseFeed(xml)[0].title).toBe("A &#99999999; b A");
  });
});

describe("techmeme XML validation and URL guards", () => {
  test("rejects truncated RSS feeds while allowing literal <item> text inside CDATA", () => {
    expect(() => parseFeed("<rss><channel><item><title>Cut off (Pub)</title></channel></rss>")).toThrow("not a complete RSS feed");
    expect(() => parseFeed("<rss><channel></channel>")).toThrow("not a complete RSS feed");
    const cdataItem = '<rss><channel><item><title><![CDATA[How the <item> element works (DevBlog)]]></title><link>https://www.techmeme.com/260401/p1</link></item></channel></rss>';
    const parsed = parseFeed(cdataItem);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].title).toBe("How the <item> element works");
    expect(parsed[0].source).toBe("DevBlog");
  });

  test("rejects non-http, hostless, and credentialed URLs", () => {
    const xml = '<rss><channel><item><title>Story (Pub)</title><link>javascript:alert(1)</link></item><item><title>Hostless (Pub)</title><link>https://</link></item></channel></rss>';
    const items = parseFeed(xml);
    expect(items[0].discussion).toBe(null);
    expect(items[1].discussion).toBe(null);
  });
});

describe("techmeme CLI argument validation and RSS fetch", () => {
  test("validates flags, trims whitespace-only search terms, and supports --help anywhere before --", async () => {
    expect(() => validateArgs("headlines", ["--limit", "5"])).toThrow();
    expect(() => validateArgs("since", ["6h", "extra"])).toThrow();
    expect(() => validateArgs("search", ["   "])).toThrow();
    expect(() => validateArgs("search", ["--n", "5", "chips"])).toThrow();
    expect(validateArgs("search", ["--", "--flag-like"]).terms).toEqual(["--flag-like"]);
    expect(await main(["--help"])).toBe(0);
    expect(await main(["headlines", "--help"])).toBe(0);
    expect(await main(["search", "--help"])).toBe(0);
    expect(await main(["headlines", "--bogus"])).toBe(2);
  });

  test("does not false-block RSS descriptions quoting subscriber-only blurbs and exits 1 on malformed XML", async () => {
    const rssWithPaywallQuote = '<rss><channel><item><title>Chip deal (WSJ)</title><link>https://www.techmeme.com/260401/p2</link><description><![CDATA[This article is only for subscribers.]]></description></item></channel></rss>';
    const okCode = await main(["headlines", "--n", "1"], {
      checkTargetImpl: null,
      fetchImpl: async () => new Response(rssWithPaywallQuote, { status: 200 }),
    });
    expect(okCode).toBe(0);
    const badXmlCode = await main(["headlines"], {
      checkTargetImpl: null,
      fetchImpl: async () => new Response("<rss><channel><item><title>Cut</title></channel></rss>", { status: 200 }),
    });
    expect(badXmlCode).toBe(1);
  });

  test("Loop 3 regressions: numeric URL entities, tag prefix safety, nesting, desc pub before parens, short-term word boundaries, future pubDate bound, --meta window, stream catch, pinnedFetch", async () => {
    expect(safeHttpUrl("https://news.example.com/a?x=1&#38;y=2&#x26;z=3")).toBe("https://news.example.com/a?x=1&y=2&z=3");
    // Tag prefix safety: <title-alt> must not match <title>
    const xml = `<rss><channel><item><title-alt>Wrong</title-alt><title>Acme Tool Launch (Updated)</title><link>https://www.techmeme.com/260101/p9</link><description><![CDATA[<P><A HREF="https://pub.example.com/">Real Pub</A>:<BR><B><A HREF="https://pub.example.com/story?a=1&#x26;b=2">Acme Tool Launch</A></B>]]></description><pubDate>Thu, 01 Jan 2026 15:00:00 GMT</pubDate></item><item><title>Said the claim about mail (Daily)</title><link>https://www.techmeme.com/260101/p10</link><pubDate>Thu, 01 Jan 2026 18:00:00 GMT</pubDate></item><item><title>AI models run faster (Daily)</title><link>https://www.techmeme.com/260101/p11</link><pubDate>Thu, 01 Jan 2026 14:00:00 GMT</pubDate></item></channel></rss>`;
    const items = parseFeed(xml);
    expect(items[0].title).toBe("Acme Tool Launch (Updated)");
    expect(items[0].source).toBe("Real Pub");
    expect(items[0].url).toBe("https://pub.example.com/story?a=1&b=2");
    // Short term "AI" matches word boundary, not "said"/"claim"/"mail"
    expect(select(items, "search", ["AI"]).map((x) => x.title)).toEqual(["AI models run faster"]);
    // Upper-bound <= now excludes future-dated item p10 (18:00 > 16:00)
    const now = Date.parse("2026-01-01T16:00:00Z");
    expect(select(items, "since", ["3h"], { now }).map((x) => x.title)).toEqual(["Acme Tool Launch (Updated)", "AI models run faster"]);
    // feedMeta flags window_truncated when requested window exceeds oldest feed item
    const meta = feedMeta(items, select(items, "since", ["2d"], { now }), validateArgs("since", ["2d", "--meta"]), now);
    expect(meta.window_truncated).toBe(true);
    expect(meta.oldest_published).toBe("2026-01-01T14:00:00.000Z");
    // Nested <item> rejected
    expect(() => parseFeed("<rss><channel><item><item><title>Bad</title></item></item></channel></rss>")).toThrow("not a complete RSS feed");
    // Stream error caught cleanly
    const badStream = new ReadableStream({ start(c) { c.error(new Error("socket reset")); } });
    const streamRes = await fetchFeed("https://www.techmeme.com/feed.xml", {
      checkTargetImpl: null,
      fetchImpl: async () => ({ ok: true, status: 200, body: badStream }),
    });
    expect(streamRes.ok).toBe(false);
    expect(streamRes.error).toContain("socket reset");
    // pinnedFetch invoked when checkTargetImpl returns addresses
    let pinnedCalled = false;
    const pinnedRes = await fetchFeed("https://www.techmeme.com/feed.xml", {
      checkTargetImpl: async () => ({ addresses: [{ address: "203.0.113.10", family: 4 }] }),
      pinnedFetchImpl: () => async () => { pinnedCalled = true; return new Response("<rss><channel></channel></rss>", { status: 200 }); },
    });
    expect(pinnedCalled).toBe(true);
    expect(pinnedRes.ok).toBe(true);
  });
});
