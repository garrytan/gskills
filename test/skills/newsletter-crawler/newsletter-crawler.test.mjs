import { describe, expect, test } from "bun:test";
import { cleanUrl, extractLinks, linksFromEmail, looksLikeTracker, parseMax, readArticle } from "../../../skills/newsletter-crawler/scripts/crawl.mjs";

const HTML = `<html><body>
<a href="https://news.example.com/story-one?utm_source=nl&amp;utm_medium=email">A long read on battery chemistry</a>
<a href="https://news.example.com/story-one">Read more</a>
<a href="https://example.org/unsubscribe?u=1">Unsubscribe</a>
<a href="https://mail.example.com/view">View in browser</a>
<a href="https://x.com/somehandle">Follow us</a>
<a href="mailto:someone">Write to us</a>
<a href="https://click.example.net/t/abc">Why small teams win</a>
<a href="https://news.example.com/two?subscriber=123">Personal link</a>
<a href="https://cdn.example.com/banner.png"><img src="x"></a>
</body></html>`;

describe("newsletter-crawler", () => {
  test("keeps article links, strips tracking parameters and drops the rest", () => {
    expect(extractLinks(HTML)).toEqual([
      { url: "https://news.example.com/story-one", text: "A long read on battery chemistry" },
      { url: "https://click.example.net/t/abc", text: "Why small teams win" },
    ]);
    expect(cleanUrl("https://example.com/a?token=x")).toBe(null);
  });

  test("decodes quoted-printable, base64, nested multipart and plain-text emails", () => {
    const qp = 'From: News\nContent-Type: multipart/alternative; boundary="b"\n\n--b\nContent-Type: text/html; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n\n<a href=3D"https://news.example.com/a">Sto=\nry</a>\n--b--';
    expect(linksFromEmail(qp)).toEqual([{ url: "https://news.example.com/a", text: "Story" }]);
    const b64 = "Subject: x\nContent-Type: text/html\nContent-Transfer-Encoding: base64\n\n" + Buffer.from('<a href="https://news.example.com/b">B story</a>').toString("base64");
    expect(linksFromEmail(b64)).toEqual([{ url: "https://news.example.com/b", text: "B story" }]);
    const nested = 'Subject: x\nContent-Type: multipart/mixed; boundary="o"\n\n--o\nContent-Type: multipart/alternative; boundary="i"\n\n--i\nContent-Type: text/plain\n\nplain\n--i\nContent-Type: text/html\n\n<a href="https://news.example.com/c">C story</a>\n--i--\n--o\nContent-Type: text/html\nContent-Disposition: attachment; filename="a.html"\n\n<a href="https://evil.example.com/">Attachment</a>\n--o--';
    expect(linksFromEmail(nested)).toEqual([{ url: "https://news.example.com/c", text: "C story" }]);
    const plain = "From: News\nSubject: Weekly\n\nWhy batteries matter: https://news.example.com/d.\nUnsubscribe: https://example.org/unsubscribe";
    expect(linksFromEmail(plain)).toEqual([{ url: "https://news.example.com/d", text: "Why batteries matter" }]);
  });

  test("does not follow redirects to another site, and reports blocked pages", async () => {
    const page = "<html><title>Small teams</title><body>" + "word ".repeat(120) + "</body></html>";
    const fetchImpl = async (url) => url.includes("click.example.net") ? new Response("", { status: 302, headers: { location: "https://blog.example.org/small-teams" } })
      : url.includes("paywalled") ? new Response("Subscribe to keep reading", { status: 402 }) : new Response(page, { headers: { "content-type": "text/html" } });
    const lookup = async () => [{ address: "203.0.113.10", family: 4 }];
    const wrapped = await readArticle({ url: "https://click.example.net/t/abc", text: "x" }, { fetchImpl, lookup });
    expect(wrapped).toMatchObject({ ok: false, wrapper: true });
    expect(JSON.stringify(wrapped)).not.toContain("blog.example.org");
    const ok = await readArticle({ url: "https://blog.example.org/small-teams", text: "x" }, { fetchImpl, lookup });
    expect(ok).toMatchObject({ ok: true, url: "https://blog.example.org/small-teams", title: "Small teams", excerpt_only: false });
    const blocked = await readArticle({ url: "https://news.example.com/paywalled", text: "y" }, { fetchImpl, lookup });
    expect(blocked).toMatchObject({ ok: false, blocked: true, reason: "payment-required" });
  });

  test("--max is bounded", () => {
    expect(parseMax(undefined)).toBe(25);
    expect(() => parseMax("-3")).toThrow();
    expect(() => parseMax("1000")).toThrow();
  });

  test("click-tracker links are not requested unless the user allows it", async () => {
    let calls = 0;
    const page = "<html><title>T</title><body>" + "word ".repeat(120) + "</body></html>";
    const fetchImpl = async () => { calls++; return new Response(page, { headers: { "content-type": "text/html" } }); };
    const lookup = async () => [{ address: "203.0.113.10", family: 4 }];
    const tracked = await readArticle({ url: "https://click.example.net/t/abc", text: "Why small teams win" }, { fetchImpl, lookup });
    expect(tracked).toMatchObject({ ok: false, wrapper: true, requested: false });
    const mismatch = await readArticle({ url: "https://mail.example.org/x/1", text: "news.example.com/story" }, { fetchImpl, lookup });
    expect(mismatch).toMatchObject({ ok: false, wrapper: true, requested: false });
    expect(calls).toBe(0);
    expect((await readArticle({ url: "https://click.example.net/t/abc", text: "x" }, { fetchImpl, lookup, allowTrackers: true })).ok).toBe(true);
    expect(calls).toBe(1);
    expect(looksLikeTracker({ url: "https://news.example.com/story", text: "news.example.com/story" })).toBe(false);
    expect(looksLikeTracker({ url: "https://us1.list-manage.com/track/click?u=1", text: "Read" })).toBe(true);
  });

  test("a redirect from an ordinary host to another site is not followed", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response("", { status: 302, headers: { location: "https://elsewhere.example.org/a" } }); };
    const lookup = async () => [{ address: "203.0.113.10", family: 4 }];
    const r = await readArticle({ url: "https://news.example.com/a", text: "A story" }, { fetchImpl, lookup });
    expect(r).toMatchObject({ ok: false, wrapper: true });
    expect(calls).toBe(1);
  });

  test("7bit and 8bit bodies are decoded by their declared charset", () => {
    const utf8 = Buffer.concat([Buffer.from("Subject: x\nContent-Type: text/html; charset=utf-8\nContent-Transfer-Encoding: 8bit\n\n"), Buffer.from('<a href="https://news.example.com/c">Café — naïve über</a>', "utf8")]);
    expect(linksFromEmail(utf8)).toEqual([{ url: "https://news.example.com/c", text: "Café — naïve über" }]);
    const latin1 = Buffer.concat([Buffer.from("Subject: x\nContent-Type: text/html; charset=iso-8859-1\n\n"), Buffer.from('<a href="https://news.example.com/d">Caf', "latin1"), Buffer.from([0xe9]), Buffer.from(" noir</a>")]);
    expect(linksFromEmail(latin1)).toEqual([{ url: "https://news.example.com/d", text: "Café noir" }]);
    const asString = "Subject: x\nContent-Type: text/plain; charset=utf-8\n\nÜber batteries: https://news.example.com/e";
    expect(linksFromEmail(asString)).toEqual([{ url: "https://news.example.com/e", text: "Über batteries" }]);
  });
});

test("loop2: parses unquoted hrefs, drops Sponsored labels, keeps privacy-policy news headlines, and avoids go.dev tracker false positives", () => {
  const h = "<a href=https://news.example.com/unquoted>New privacy policy debate at EU</a><a href=\"https://ad.example.com/x\">Sponsored: Try Acme</a>";
  expect(extractLinks(h)).toEqual([{ url: "https://news.example.com/unquoted", text: "New privacy policy debate at EU" }]);
  expect(looksLikeTracker({ url: "https://go.dev/blog/go1.24", text: "Go 1.24" })).toBe(false);
  expect(looksLikeTracker({ url: "https://link.springer.com/article/10.1007/s1", text: "Paper" })).toBe(false);
});

test("loop3: decodes multi-KB ARC/DKIM email headers, strips fragments and secret labels, splits pipe-separated links, and enforces cleanUrl in readArticle", async () => {
  const { fetchGuardedUrl } = await import("../../../skills/newsletter-crawler/scripts/crawl.mjs");
  const bigArc = "ARC-Seal: i=1; " + "a".repeat(2500) + "\nSubject: Digest\nContent-Type: text/html\nContent-Transfer-Encoding: base64\n\n" + Buffer.from('<a href="https://news.example.com/arc#frag">ARC Story</a>').toString("base64");
  expect(linksFromEmail(bigArc)).toEqual([{ url: "https://news.example.com/arc", text: "ARC Story" }]);
  expect(extractLinks('<a href="https://news.example.com/x?utm_source=n">https://news.example.com/x?utm_source=n</a>')).toEqual([{ url: "https://news.example.com/x", text: "https://news.example.com/x" }]);
  expect(linksFromEmail("Good read https://news.example.com/good | Unsubscribe https://news.example.com/unsubscribe")).toEqual([{ url: "https://news.example.com/good", text: "Good read" }]);
  const badRead = await readArticle({ url: "https://news.example.com/a?x-amz-signature=abc", text: "Signed" });
  expect(badRead).toMatchObject({ ok: false, wrapper: true, requested: false });
  const r = await fetchGuardedUrl("https://news.example.com/a?api_key=secret");
  expect(r.ok).toBe(false);
});
