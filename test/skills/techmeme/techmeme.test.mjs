import { describe, expect, test } from "bun:test";
import { parseFeed, parseSince, select } from "../../../skills/techmeme/scripts/techmeme.mjs";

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
