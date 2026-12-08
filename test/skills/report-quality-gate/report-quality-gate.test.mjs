import { describe, expect, test } from "bun:test";
import { classify, gate, missingLinks } from "../../../skills/report-quality-gate/scripts/check-links.mjs";

const status = (u, o) => classify(u, o).status;

describe("report-quality-gate", () => {
  test("direct links pass", () => {
    expect(status("https://news.example-site.org/2026/01/story-title")).toBe("ok");
    expect(status("https://x.com/somehandle/status/1234567890")).toBe("ok");
    expect(status("https://www.youtube.com/watch?v=abc123")).toBe("ok");
    expect(status("https://github.com/owner/repo/blob/main/README.md")).toBe("ok");
  });

  test("placeholders and local addresses are broken", () => {
    expect(status("https://example.com/page")).toBe("broken");
    expect(status("http://localhost:3000/x")).toBe("broken");
    expect(status("https://realsite.org/TODO-find-link")).toBe("broken");
  });

  test("homepages, profiles, channels, searches and shorteners are indirect", () => {
    expect(status("https://nytimes.com")).toBe("indirect");
    expect(status("https://x.com/somehandle")).toBe("indirect");
    expect(status("https://www.linkedin.com/in/someone")).toBe("indirect");
    expect(status("https://www.youtube.com/@somechannel")).toBe("indirect");
    expect(status("https://www.google.com/search?q=thing")).toBe("indirect");
    expect(status("https://bit.ly/abc")).toBe("indirect");
  });

  test("a profile is allowed when it is the subject", () => {
    expect(status("https://x.com/somehandle", { allowProfiles: ["SomeHandle"] })).toBe("ok");
  });

  test("bullets that mention a source without a link are warnings", () => {
    const w = missingLinks("- The clip got 800K views\n- The post https://x.com/a/status/1\n- Plain bullet\nThe article prose line");
    expect(w).toEqual([{ line: 1, text: "- The clip got 800K views", status: "missing", why: "mentions a source but has no link" }]);
  });

  test("live mode marks 404 as dead and a login page as unconfirmed", async () => {
    const text = "- a https://realsite.org/gone\n- b https://realsite.org/members";
    const fetchImpl = async (url) => new Response("x", { status: url.endsWith("gone") ? 404 : 401 });
    const lookup = async () => [{ address: "203.0.113.10", family: 4 }];
    const r = await gate(text, { live: true, fetchImpl, lookup });
    expect(r.pass).toBe(false);
    expect(r.blocking).toHaveLength(1);
    expect(r.blocking[0]).toMatchObject({ status: "dead" });
    expect(r.unconfirmed).toHaveLength(1);
    expect(r.unconfirmed[0].url).toBe("https://realsite.org/members");
  });

  test("markdown placeholders, private addresses and credentials block", async () => {
    const withLogin = "https://" + "u:p" + String.fromCharCode(64) + "realsite.org/a";
    const r = await gate("- the article [here](TODO)\n- see [x](http://intranet.test/a)\n- [y](" + withLogin + ")");
    expect(r.pass).toBe(false);
    expect(r.blocking.map((b) => b.status)).toEqual(["broken", "broken", "broken"]);
    expect(JSON.stringify(r)).not.toContain("u:p@");
  });

  test("parenthesised paths are kept whole", async () => {
    expect((await gate("See https://en.realsite.org/wiki/Thing_(idea).")).blocking).toEqual([]);
  });

  test("gate passes a clean report", async () => {
    expect((await gate("See https://realsite.org/a/b and https://x.com/h/status/9.")).pass).toBe(true);
  });
});

describe("report-quality-gate edge cases", () => {
  test("extracts Slack labelled links and balanced-paren Markdown links accurately", async () => {
    const md = [
      "- Read <https://realsite.io/posts/launch|TODO launch review>",
      "- Profile <https://x.com/somehandle|@somehandle>",
      "- Wiki [Thing](https://en.realsite.org/wiki/Thing_(idea))",
      "- Home <https://company.io|Company Co.>",
    ].join("\n");
    const r = await gate(md, { allowProfiles: ["somehandle"], allowHomes: ["company.io"] });
    expect(r.pass).toBe(true);
    expect(r.blocking).toEqual([]);
  });

  test("allows relative local file links and tel links while blocking placeholders", async () => {
    const r = await gate("- Notes [Q3](notes/q3-report.md)\n- Call [desk](tel:+15551234567)\n- Bad [x](TODO)");
    expect(r.pass).toBe(false);
    expect(r.blocking).toHaveLength(1);
    expect(r.blocking[0].url).toBe("TODO");
  });

  test("blocks secret query params and scrubs credentials in invalid URLs", async () => {
    const tokenUrl = "https://realsite.io/doc?api_key=SUPERSECRET123";
    const badLogin = "https://" + "alice:pw99" + String.fromCharCode(64) + "realsite.io:99999/bad";
    const r = await gate("- " + tokenUrl + "\n- " + badLogin);
    expect(r.pass).toBe(false);
    expect(r.blocking).toHaveLength(2);
    expect(JSON.stringify(r)).not.toContain("SUPERSECRET123");
    expect(JSON.stringify(r)).not.toContain("alice:pw99");
  });

  test("catches Bluesky profiles, YouTube/X search routes, hash routes, and footnote-linked bullets", async () => {
    expect(status("https://bsky.app/profile/alice.bsky.social")).toBe("indirect");
    expect(status("https://bsky.app/profile/alice.bsky.social", { allowProfiles: ["alice.bsky.social"] })).toBe("ok");
    expect(status("https://bsky.app/profile/alice.bsky.social/post/3abc")).toBe("ok");
    expect(status("https://www.youtube.com/results?search_query=test")).toBe("indirect");
    expect(status("https://x.com/search?q=test")).toBe("indirect");
    expect(status("https://app.realsite.io/#/post/123")).toBe("ok");
    expect(status("https://company.io", { allowHomes: ["company.io"] })).toBe("ok");
    const w = missingLinks("- The study showed a 2x gain [^1]\n\n[^1]: https://realsite.org/study");
    expect(w).toEqual([]);
  });

  test("live mode skips one-click action links instead of fetching them", async () => {
    let fetched = 0;
    const r = await gate("- Opt out https://realsite.org/mail/unsubscribe?id=9", {
      live: true,
      fetchImpl: async () => { fetched++; return new Response("ok", { status: 200 }); },
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
    });
    expect(fetched).toBe(0);
    expect(r.pass).toBe(true);
    expect(r.unconfirmed).toHaveLength(1);
    expect(r.unconfirmed[0].why).toContain("action link");
  });
});

describe("report-quality-gate loop-2 hardening", () => {
  test("skips fenced/inline code, ignores non-link brackets, flags protocol-relative URLs and tracking-only homepages", async () => {
    const md = [
      "```bash",
      "curl http://localhost:3000/v1/status",
      "```",
      "Inline `https://bit.ly/demo` and code handlers[0](payload).",
      "Real post [guide](https://realsite.org/blog/the-todo-list-app) and [css](https://realsite.org/placeholder-text-in-css).",
    ].join("\n");
    expect((await gate(md)).pass).toBe(true);
    const protoRel = await gate("See [short](//bit.ly/synthetic)");
    expect(protoRel.pass).toBe(false);
    expect(protoRel.blocking[0].status).toBe("indirect");
    expect(status("https://nytimes.com/?utm_source=letter")).toBe("indirect");
    expect(status("https://x.com/somehandle", { allowProfiles: ["@somehandle"] })).toBe("ok");
    expect(status("https://realsite.org/doc?bearer=abc123&PHPSESSID=xyz")).toBe("broken");
    expect(status("http://[::1]/x")).toBe("broken");
    expect(status("https://amzn.to/abc")).toBe("indirect");
  });

  test("redacts malformed URLs without leaking anchored secret params and guards redirect hops", async () => {
    const r = await gate("Bad https://realsite.org:99999/x?api_key=sk_live_998877&session_id=sid_5");
    expect(r.pass).toBe(false);
    expect(JSON.stringify(r)).not.toContain("sk_live_998877");
    expect(JSON.stringify(r)).not.toContain("sid_5");
    const visited = [];
    const redir = await gate("See https://realsite.org/go", {
      live: true,
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      fetchImpl: async (url) => {
        visited.push(url);
        return new Response("", { status: 302, headers: { location: "https://realsite.org/unsubscribe?id=9" } });
      },
    });
    expect(visited).toEqual(["https://realsite.org/go"]);
    expect(redir.unconfirmed[0].why).toContain("action link");
  });

  test("loop-3: blocks SPA hash secrets, non-overridable allowUrls creds, code-block creds, www. bare hosts, and anchored params", async () => {
    expect(status("https://app.realsite.org/#/dash?api_key=sk_123")).toBe("broken");
    expect(status("https://app.realsite.org/doc?token=tok_abc", { allowUrls: ["https://app.realsite.org/doc?token=tok_abc"] })).toBe("broken");
    expect(status("https://app.realsite.org/page?author_key=alice")).toBe("ok");
    expect(status("https://medium.com/")).toBe("indirect");
    expect(status("https://medium.com/", { allowHomes: ["medium.com"] })).toBe("ok");
    const fenced = await gate("```\ncurl https://realsite.org/api?api_key=sk_live_s3cr3t99\n```\n");
    expect(fenced.pass).toBe(false);
    expect(fenced.blocking[0].status).toBe("broken");
    expect(JSON.stringify(fenced)).not.toContain("sk_live_s3cr3t99");
    const bareWww = await gate("Visit www.realsite.org/post for details");
    expect(bareWww.pass).toBe(false);
    expect(bareWww.blocking[0].why).toContain("scheme");
    // Post-L3: IPv4-mapped IPv6, unspecified ::, RFC 6598 CGNAT, parenthesized code creds, https->http downgrade
    expect(status("http://[::ffff:127.0.0.1]/admin")).toBe("broken");
    expect(status("http://[::]/")).toBe("broken");
    expect(status("http://" + ["100", "64", "0", "5"].join(".") + "/doc")).toBe("broken");
    const parenCred = await gate("`https://api.realsite.org/v1/(item)?api_key=sk_live_p9`");
    expect(parenCred.pass).toBe(false);
    const downgrade = await gate("See https://realsite.org/secure", {
      live: true,
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      fetchImpl: async () => new Response("", { status: 302, headers: { location: "http://realsite.org/secure" } }),
    });
    expect(downgrade.unconfirmed.length).toBe(1);

    // Review-fix: redacts www. token in warnings[].text, detects HTTP 200 login walls, reads bounded prefix, flags body-read errors, allows real /todo repo URLs
    const wwwTok = await gate("- Read the article at www.realsite.org/doc?access_token=SECRET_WWW_999");
    expect(wwwTok.pass).toBe(false);
    expect(JSON.stringify(wwwTok)).not.toContain("SECRET_WWW_999");
    const loginWall = await gate("See https://realsite.org/story", {
      live: true,
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      fetchImpl: async () => new Response("<html><body>Please sign in to continue reading this page.</body></html>", { status: 200 }),
    });
    expect(loginWall.unconfirmed.length).toBe(1);
    let bodyCancelled = false;
    const bigStream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(32768).fill(65)); },
      cancel() { bodyCancelled = true; },
    });
    const bigResp = await gate("See https://realsite.org/big", {
      live: true,
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      fetchImpl: async () => new Response(bigStream, { status: 200 }),
    });
    expect(bodyCancelled).toBe(true);
    expect(bigResp.pass).toBe(true);
    const brokenBody = await gate("See https://realsite.org/timeout", {
      live: true,
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      fetchImpl: async () => ({ status: 200, ok: true, headers: new Headers(), text: async () => { throw new Error("read aborted"); } }),
    });
    expect(brokenBody.unconfirmed.length).toBe(1);
    expect(status("https://github.com/acme/todo")).toBe("ok");
    // Pass 2 review-fix: /placeholder/article blocks, //token@host is redacted in warnings, JS SPA is not flagged unconfirmed
    expect(status("https://realsite.org/placeholder/article")).toBe("broken");
    const protoTok = await gate("- Read the article at //SECRET_PROTO_77@example.org/post");
    expect(protoTok.pass).toBe(false);
    expect(JSON.stringify(protoTok)).not.toContain("SECRET_PROTO_77");
    const spa = await gate("See https://realsite.org/app", {
      live: true,
      lookup: async () => [{ address: "203.0.113.10", family: 4 }],
      fetchImpl: async () => new Response("<html><head><script>var x=1</script></head><body><div id=root></div></body></html>", { status: 200 }),
    });
    expect(spa.unconfirmed).toEqual([]);
  });
});
