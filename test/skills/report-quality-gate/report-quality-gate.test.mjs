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
