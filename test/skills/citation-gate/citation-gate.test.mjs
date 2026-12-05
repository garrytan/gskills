import { describe, expect, test } from "bun:test";
import { addSource, check, render, trimUrl } from "../../../skills/citation-gate/scripts/cite.mjs";

const empty = { sources: [] };

describe("citation-gate", () => {
  test("adds sources, reuses the key for a repeated URL, refuses key reuse", () => {
    let { reg } = addSource(empty, "pricing", "https://example.com/pricing?utm_source=x", "Pricing");
    const again = addSource(reg, "other", "https://example.com/pricing");
    expect(again).toMatchObject({ key: "pricing", existed: true });
    expect(addSource(reg, "anchor", "https://example.com/pricing#team").existed).toBe(false);
    expect(() => addSource(reg, "pricing", "https://example.org/")).toThrow("already names");
    expect(() => addSource(reg, "bad key", "https://example.org/")).toThrow();
    expect(() => addSource(reg, "js", "javascript:alert(1)")).toThrow();
  });

  test("renders footnotes, numbering repeats once", () => {
    let { reg } = addSource(empty, "a", "https://example.com/a", "Page A");
    ({ reg } = addSource(reg, "b", "https://example.com/b"));
    const r = render("One {{cite:a}}. Two {{cite:b}}. Again {{cite:a}}.", reg);
    expect(r.text).toBe("One [^1]. Two [^2]. Again [^1].\n\n[^1]: [Page A](https://example.com/a)\n[^2]: <https://example.com/b>\n");
    expect(r.missing).toEqual([]);
  });

  test("renders inline links and reports unknown keys", () => {
    const { reg } = addSource(empty, "a", "https://example.com/a", "Page A");
    expect(render("See {{cite:a}}", reg, { inline: true }).text).toBe("See [Page A](https://example.com/a)");
    expect(render("See {{cite:nope}}", reg).missing).toEqual(["nope"]);
  });

  test("distinct anchors and hosts are distinct sources", () => {
    const { reg } = addSource(empty, "a", "https://example.com/a#one");
    expect(check("See https://example.com/a#two", reg).ok).toBe(false);
    expect(check("See https://www.example.com/a#one", reg).ok).toBe(false);
  });

  test("parenthesised URLs survive extraction and inline rendering", () => {
    expect(trimUrl("https://en.example.org/wiki/Thing_(idea)).")).toBe("https://en.example.org/wiki/Thing_(idea)");
    const { reg } = addSource(empty, "w", "https://en.example.org/wiki/Thing_(idea)", "Thing [draft]");
    const out = render("See {{cite:w}}", reg, { inline: true }).text;
    expect(out).toBe("See [Thing \\[draft\\]](https://en.example.org/wiki/Thing_%28idea%29)");
    expect(check(out, reg).ok).toBe(true);
    expect(check("(see https://en.example.org/wiki/Thing_(idea))", reg).ok).toBe(true);
  });

  test("check fails on unresolved placeholders and uncaptured URLs", () => {
    const { reg } = addSource(empty, "a", "https://example.com/a");
    expect(check("Fine: https://example.com/a.", reg).ok).toBe(true);
    const r = check("Bad {{cite:x}} and https://example.net/made-up", reg);
    expect(r).toEqual({ ok: false, unresolved: ["x"], uncaptured: ["https://example.net/made-up"] });
  });
});

describe("citation-gate: logins and tokens", () => {
  test("refuses an address that carries a login or a token, and never records it", () => {
    const secret = "s3cr3t" + "value";
    for (const url of [
      "https://" + ["reader", secret].join(":") + "@example.com/report",
      "https://example.com/report.pdf?X-Amz-Signature=" + secret + "&X-Amz-Expires=600",
      "https://example.com/api/items?access_token=" + secret,
      "https://example.com/feed?key=" + secret,
      "https://example.com/callback#id_token=" + secret,
      "https://example.com/a?private_key=" + secret,
      "https://example.com/a?access_key=" + secret,
      "https://example.com/a?x-api-key=" + secret,
      "https://example.com/a?jwt=" + secret,
      "https://example.com/callback?code=" + secret + "&state=xyz",
    ]) {
      expect(() => addSource(empty, "src", url)).toThrow(/carries .*citations get published/);
      try { addSource(empty, "src", url); } catch (e) { expect(e.message).not.toContain(secret); }
    }
    expect(addSource(empty, "ok", "https://example.com/pricing?plan=team&utm_source=x#faq").existed).toBe(false);
    expect(addSource(empty, "anchor", "https://example.com/docs#token-limits").existed).toBe(false);
  });

  test("a token link already in a registry is never rendered and fails the check", () => {
    const secret = "s3cr3t" + "value";
    const url = "https://example.com/report?access_token=" + secret;
    const reg = { sources: [{ key: "old", url, title: "" }] };
    const r = render("See {{cite:old}}.", reg);
    expect(r.refused).toEqual(["old"]);
    expect(r.text).not.toContain(secret);
    const c = check("See " + url + ".", reg);
    expect(c.ok).toBe(false);
    expect(JSON.stringify(c)).not.toContain(secret);
  });
});
