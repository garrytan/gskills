import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardHtml, fontSize, marked, render, validate } from "../../../skills/quote-card/scripts/card.mjs";

const SPEC = { lead: "On size, the court wrote:", quote: "The statute draws no line by size, and neither will we.", highlight: ["draws no line by size"], attribution: "Example Appeals Court", source: "Example v. Sample", url: "https://www.example.com/op/1" };

describe("quote-card", () => {
  test("highlights only exact pieces and escapes text", () => {
    expect(marked("a <b> & c", ["<b>"])).toBe('a <span class="hl">&lt;b&gt;</span> &amp; c');
    expect(marked("x y x", ["x"])).toBe('<span class="hl">x</span> y <span class="hl">x</span>');
  });

  test("refuses highlights that are not in the quote and missing attribution", () => {
    expect(validate({ ...SPEC, highlight: ["draws a line"] })).toEqual(["highlight is not in the quote: draws a line"]);
    expect(validate({ quote: "q" })).toContain("attribution is required: who said or wrote it");
    expect(validate({ ...SPEC, size: "tall" })).toContain("size is wide or square");
    expect(validate({ ...SPEC, size: "constructor" })).toContain("size is wide or square");
    expect(validate({ ...SPEC, highlight: [""] })).toContain("highlight pieces must be non-empty text");
    expect(validate({ ...SPEC, quote: 42 })).toEqual(["quote must be text"]);
    expect(validate({ ...SPEC, quote: "w".repeat(500) })[0]).toContain("quote is longer than 420");
  });

  test("the card carries the exact quote, attribution and source host", () => {
    const html = cardHtml(SPEC);
    expect(html).toContain("The statute <span class=\"hl\">draws no line by size</span>, and neither will we.");
    expect(html).toContain("— Example Appeals Court");
    expect(html).toContain("Example v. Sample · example.com");
    expect(html).toContain('<div class="lead">On size, the court wrote:</div>');
  });

  test("long quotes get smaller type, within bounds", () => {
    expect(fontSize("short")).toBe(56);
    expect(fontSize("word ".repeat(200))).toBeGreaterThanOrEqual(22);
    expect(fontSize("word ".repeat(60))).toBeLessThan(56);
  });

  test("render writes the HTML and calls the browser at the card size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-"));
    let seen;
    const measure = async (html) => ({ ok: true, html: readFileSync(html, "utf8").replace("<html>", '<html data-fit="ok">') });
    const r = await render({ ...SPEC, size: "square" }, join(dir, "q.png"), { measure, shoot: async (html, out, size) => { seen = { html: readFileSync(html, "utf8"), size }; writeFileSync(out, "png"); return { ok: true, path: out }; } });
    expect(r.ok).toBe(true);
    expect(seen.size).toEqual({ width: 1080, height: 1080 });
    expect(seen.html).toContain("neither will we");
    expect(readFileSync(r.html, "utf8")).toContain("neither will we");
    expect((await render({ quote: "" }, join(dir, "x.png"))).ok).toBe(false);
    const noImage = await render(SPEC, join(dir, "n.png"), { measure, shoot: async (h, out) => ({ ok: true, path: out }) });
    expect(noImage.error).toBe("the browser finished but wrote no image");
    const overflow = await render(SPEC, join(dir, "o.png"), { measure: async () => ({ ok: true, html: '<html data-fit="overflow">' }), shoot: async () => { throw new Error("should not shoot"); } });
    expect(overflow.error).toContain("does not fit");
  });
});

describe("quote-card: a re-render never loses a card or someone else's page", () => {
  const measure = async (html) => ({ ok: true, html: readFileSync(html, "utf8").replace("<html>", '<html data-fit="ok">') });

  test("a failed screenshot leaves the earlier card in place", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-keep-"));
    const out = join(dir, "q.png");
    expect((await render(SPEC, out, { measure, shoot: async (h, o) => { writeFileSync(o, "first card"); return { ok: true, path: o }; } })).ok).toBe(true);
    expect(readFileSync(out, "utf8")).toBe("first card");
    const failed = await render({ ...SPEC, attribution: "A Different Court" }, out, { measure, shoot: async () => ({ ok: false, error: "browser crashed" }) });
    expect(failed).toMatchObject({ ok: false, error: "browser crashed" });
    expect(readFileSync(out, "utf8")).toBe("first card");
    expect(readFileSync(join(dir, "q.html"), "utf8")).toContain("Example Appeals Court");
    const empty = await render(SPEC, out, { measure, shoot: async (h, o) => { writeFileSync(o, ""); return { ok: true, path: o }; } });
    expect(empty.ok).toBe(false);
    expect(readFileSync(out, "utf8")).toBe("first card");
    expect(readdirSync(dir).sort()).toEqual(["q.html", "q.png"]);
  });

  test("a browser that throws leaves the earlier card and no staged files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-throw-"));
    const out = join(dir, "q.png");
    expect((await render(SPEC, out, { measure, shoot: async (h, o) => { writeFileSync(o, "first card"); return { ok: true, path: o }; } })).ok).toBe(true);
    await expect(render({ ...SPEC, attribution: "A Different Court" }, out, { measure, shoot: async () => { throw new Error("browser died"); } })).rejects.toThrow("browser died");
    expect(readdirSync(dir).sort()).toEqual(["q.html", "q.png"]);
    expect(readFileSync(out, "utf8")).toBe("first card");
    expect(readFileSync(join(dir, "q.html"), "utf8")).toContain("Example Appeals Court");
  });

  test("an existing .html that is not this skill's card page is refused, not overwritten", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-html-"));
    writeFileSync(join(dir, "talk.html"), "<html><body>my slides</body></html>");
    const r = await render(SPEC, join(dir, "talk.png"), { measure, shoot: async () => { throw new Error("should not shoot"); } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("not a card page");
    expect(readFileSync(join(dir, "talk.html"), "utf8")).toBe("<html><body>my slides</body></html>");
  });
});

describe("quote-card: output safety, parent dir creation and --no-sandbox", () => {
  const measure = async (html) => ({ ok: true, html: readFileSync(html, "utf8").replace("<html>", '<html data-fit="ok">') });

  test("rejects non-.png outputs without touching existing HTML files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-ext-"));
    const existing = join(dir, "talk.html");
    writeFileSync(existing, "<html><body>keep me</body></html>");
    const r = await render(SPEC, existing, { measure, shoot: async () => { throw new Error("should not shoot"); } });
    expect(r).toEqual({ ok: false, error: "output path must end with .png" });
    expect(readFileSync(existing, "utf8")).toBe("<html><body>keep me</body></html>");
  });

  test("creates missing output parent directory and forwards noSandbox when enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-nested-"));
    const out = join(dir, "nested", "sub", "card.png");
    let seenMeasure;
    let seenShoot;
    const r = await render(SPEC, out, {
      noSandbox: true,
      measure: async (html, opts) => { seenMeasure = opts; return measure(html); },
      shoot: async (html, o, opts) => { seenShoot = opts; writeFileSync(o, "png"); return { ok: true, path: o }; },
    });
    expect(r.ok).toBe(true);
    expect(seenMeasure).toEqual({ noSandbox: true });
    expect(seenShoot).toEqual({ width: 1200, height: 675, noSandbox: true });
    const { parseCliArgs } = await import("../../../skills/quote-card/scripts/card.mjs");
    expect(parseCliArgs(["a.json", "b.png", "--no-sandbox"]).opts).toEqual({ specPath: "a.json", outPng: "b.png", noSandbox: true });
    expect(parseCliArgs(["a.json", "b.png", "--bad"]).error).toContain("unknown option");
  });
});

describe("quote-card: loop-2 hardening (foreign PNG guard, overlapping highlights, URL parsing, lyrics cap)", () => {
  const measure = async (html) => ({ ok: true, html: readFileSync(html, "utf8").replace("<html>", '<html data-fit="ok">') });

  test("merges overlapping and prefix-sharing highlight spans and validates URLs + lyrics cap", () => {
    expect(marked("The statute draws no line by size", ["draws no line", "line by size"])).toBe('The statute <span class="hl">draws no line by size</span>');
    expect(marked("The statute draws no line", ["The statute", "The statute draws no line"])).toBe('<span class="hl">The statute draws no line</span>');
    expect(validate({ ...SPEC, url: "https://" })).toContain("url is not a valid address");
    expect(validate({ quote: "Short line here", attribution: "Artist", kind: "lyrics" })).toEqual([]);
    expect(validate({ quote: "One two three four five six seven eight nine ten eleven", attribution: "Artist", kind: "lyrics" })[0]).toContain("10 words");
  });

  test("refuses overwriting an unrelated existing PNG or generic HTML unless --overwrite is passed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qc-foreign-"));
    const pngPath = join(dir, "photo.png");
    writeFileSync(pngPath, "foreign-image-bytes");
    const blocked = await render(SPEC, pngPath, { measure, shoot: async () => { throw new Error("should not shoot"); } });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("without a companion card page");
    expect(readFileSync(pngPath, "utf8")).toBe("foreign-image-bytes");
    const allowed = await render(SPEC, pngPath, { overwrite: true, measure, shoot: async (_h, o) => { writeFileSync(o, "new-card"); return { ok: true, path: o }; } });
    expect(allowed.ok).toBe(true);
    const genericHtml = join(dir, "other.html");
    writeFileSync(genericHtml, '<html><body><div class="card" id="card">foreign</div></body></html>');
    const blockedHtml = await render(SPEC, join(dir, "other.png"), { measure, shoot: async () => { throw new Error("should not shoot"); } });
    expect(blockedHtml.ok).toBe(false);
    expect(blockedHtml.error).toContain("not a card page");

    // Loop-3 hardening: replacing a previously rendered PNG behind a stamped companion HTML fails closed without --overwrite
    const ownedPng = join(dir, "owned.png");
    const first = await render(SPEC, ownedPng, { measure, shoot: async (_h, o) => { writeFileSync(o, "card-bytes-v1"); return { ok: true, path: o }; } });
    expect(first.ok).toBe(true);
    const sameRerender = await render(SPEC, ownedPng, { measure, shoot: async (_h, o) => { writeFileSync(o, "card-bytes-v2"); return { ok: true, path: o }; } });
    expect(sameRerender.ok).toBe(true);
    writeFileSync(ownedPng, "swapped-foreign-png-bytes");
    const swappedBlocked = await render(SPEC, ownedPng, { measure, shoot: async () => { throw new Error("should not shoot"); } });
    expect(swappedBlocked.ok).toBe(false);
    expect(swappedBlocked.error).toContain("bytes do not match");
    // Review-fix: concurrent file created while rendering is never clobbered or deleted without --overwrite
    const racePng = join(dir, "race.png");
    const raceRes = await render(SPEC, racePng, {
      measure,
      shoot: async (_h, o) => {
        writeFileSync(racePng, "concurrent-foreign-png");
        writeFileSync(o, "rendered-card");
        return { ok: true, path: o };
      },
    });
    expect(raceRes.ok).toBe(false);
    expect(readFileSync(racePng, "utf8")).toBe("concurrent-foreign-png");
    // Pass 2 review-fix: existing owned card concurrently replaced during re-render is preserved intact
    const ownedRacePng = join(dir, "owned-race.png");
    const initOwned = await render(SPEC, ownedRacePng, { measure, shoot: async (_h, o) => { writeFileSync(o, "v1"); return { ok: true, path: o }; } });
    expect(initOwned.ok).toBe(true);
    const raceExisting = await render(SPEC, ownedRacePng, {
      measure,
      shoot: async (_h, o) => {
        writeFileSync(ownedRacePng, "concurrent-other-writer");
        writeFileSync(o, "v2");
        return { ok: true, path: o };
      },
    });
    expect(raceExisting.ok).toBe(false);
    expect(readFileSync(ownedRacePng, "utf8")).toBe("concurrent-other-writer");
  });
});
