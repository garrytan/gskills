import { test, expect } from "bun:test";
import { createCitations, normalizeUrl } from "../../lib/citations.mjs";

test("the same source gets the same number", () => {
  const c = createCitations();
  expect(c.add("https://www.example.com/a/?utm_source=x#top", { title: "A" })).toBe(1);
  expect(c.add("https://example.com/a")).toBe(1);
  expect(c.add("https://example.org/b")).toBe(2);
  expect(c.entries().map((e) => e.n)).toEqual([1, 2]);
});

test("a later title fills an untitled entry", () => {
  const c = createCitations();
  c.add("https://example.com/a");
  c.add("https://example.com/a", { title: "Later" });
  expect(c.entries()[0].title).toBe("Later");
});

test("footnotes render as Markdown", () => {
  const c = createCitations();
  c.add("https://example.com/a", { title: "A [draft]", accessed: "2026-01-02" });
  c.add("https://example.com/b");
  expect(c.footnotes()).toBe("[^1]: [A draft](https://example.com/a), accessed 2026-01-02\n[^2]: <https://example.com/b>");
});

test("characters that would break Markdown are encoded in footnotes", () => {
  const c = createCitations();
  c.add("https://example.com/a_(b) c", { title: "T" });
  c.add("https://example.com/x>y");
  expect(c.footnotes()).toBe("[^1]: [T](https://example.com/a_%28b%29%20c)\n[^2]: <https://example.com/x%3Ey>");
});

test("normalizeUrl keeps meaningful query parameters", () => {
  expect(normalizeUrl("https://Example.com:443/p?id=3&utm_medium=y")).toBe("https://example.com/p?id=3");
});
