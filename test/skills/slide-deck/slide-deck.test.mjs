import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { testDir } from "../../install/helpers.mjs";
import { lintSkillFolder } from "../../../lib/install/mine-lint.mjs";
import { checkBytes } from "../../../lib/privacy-check.mjs";
import { contrastRatio, parseColor } from "../../../lib/css-audit.mjs";
import { readZip, validateOoxmlPackage, writeZip } from "../../../lib/ooxml-zip.mjs";
import { brainMode } from "../../../tools/check/rules/brain-modes.mjs";
import { envReads } from "../../../tools/check/rules/env-keys.mjs";
import { parseRows } from "../../../bench/lib/rows.ts";
import { parseXml } from "../../../skills/diagram-design/scripts/svg-audit.mjs";
import { CANVAS, KINDS, SCALE, layoutDeck, resolveTheme, validateSpec } from "../../../skills/slide-deck/scripts/deck-layout.mjs";
import { writeHtml, writePptx } from "../../../skills/slide-deck/scripts/deck-write.mjs";
import { findBrowser } from "../../../lib/browser.mjs";
import { DEFAULT_CONFIG, RULES, checkFile, lintDeck, lintShape, loadImages, readPptx } from "../../../skills/slide-deck/scripts/deck-tool.mjs";

const REPO = path.resolve(import.meta.dirname, "..", "..", "..");
const SKILL = "slide-deck";
const SKILL_DIR = path.join(REPO, "skills", SKILL);
const CLI = path.join(SKILL_DIR, "scripts", "deck-tool.mjs");
const HELLO = path.join(SKILL_DIR, "examples", "hello-deck.json");
const hello = () => JSON.parse(fs.readFileSync(HELLO, "utf8"));

function run(args, { cwd = REPO, env = {} } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, GSKILLS_TRACES_DIR: path.join(cwd, ".traces"), ...env }, encoding: "utf8" });
  let json = null, err = null;
  try { json = JSON.parse(r.stdout); } catch {}
  try { err = JSON.parse(r.stderr.trim().split("\n").pop()).error; } catch {}
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json, err };
}
const write = (dir, rel, data) => { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
const ids = (findings) => [...new Set(findings.map((f) => f.rule_id))];
const build = (spec, images) => { const model = layoutDeck(validateSpec(spec), { images }); return { model, lint: lintDeck(lintShape(model)) }; };

// A valid PNG of the given size (one colour), built here so no binary fixture is committed.
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x88)]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}
const picture = (w = 1600, h = 1000) => new Map([["chart.png", { data: png(Math.min(w, 64), Math.min(h, 64)), ext: "png", width: w, height: h }]]);

const EVERY_KIND = {
  title: "All kinds", author: "Operations team", date: "Third quarter", footer: "All kinds", created: "2026-01-15T09:00:00Z",
  slides: [
    { kind: "title", kicker: "Operations", title: "Fewer late orders, at the same cost", subtitle: "What changed this quarter." },
    { kind: "section", kicker: "Part one", title: "What we changed" },
    { kind: "bullets", title: "Three changes did most of the work", bullets: [{ text: "**Picking by zone**, not by order", sub: ["One walk covers several orders"] }, "Weight check at the bench", "Later carrier cut-off"], notes: "Say why zone picking matters." },
    { kind: "two-column", title: "Where late orders come from", left: { heading: "Inside our control", bullets: ["Stock counts", "Monday backlog"] }, right: { heading: "Outside it", bullets: ["Suppliers", "Carriers"] } },
    { kind: "statement", text: "Count returned stock the day it arrives.", attribution: "The test we will run first" },
    { kind: "metrics", title: "The quarter in numbers", metrics: [{ value: "4.1%", label: "late" }, { value: "38 h", label: "to dispatch" }] },
    { kind: "image", title: "The north site", image: "chart.png", alt: "A chart of late orders by week", caption: "Figure 1. Late orders by week.", bullets: ["Falls after week six"] },
    { kind: "table", title: "Every site improved", columns: ["Site", "Before", "After"], rows: [["North", "12.4%", "4.0%"], ["South", "8.9%", "3.8%"]] },
    { kind: "closing", title: "Decision needed", text: "Two extra shifts for four weeks." },
  ],
};

describe("slide-deck: layout", () => {
  test("every kind lays out inside the slide, on the type scale, with nothing overflowing", () => {
    expect(EVERY_KIND.slides.map((s) => s.kind).sort()).toEqual(Object.keys(KINDS).sort());
    for (const theme of ["paper", "ink", "plain"]) {
      const { model, lint } = build({ ...EVERY_KIND, theme }, picture());
      expect(lint.findings, theme).toEqual([]);
      expect(lint.unmeasured).toBe(0);
      expect(model.slides.length).toBe(9);
      for (const s of model.slides) for (const el of s.elements) {
        expect(el.x).toBeGreaterThanOrEqual(0);
        expect(el.y).toBeGreaterThanOrEqual(0);
        expect(el.x + el.w).toBeLessThanOrEqual(CANVAS.w + 0.01);
        expect(el.y + el.h).toBeLessThanOrEqual(CANVAS.h + 0.01);
        if (el.kind === "text") for (const p of el.paras) expect(SCALE, "size " + p.size).toContain(p.size);
      }
    }
  });

  test("the same description gives the same layout and the same bytes", () => {
    const a = build(EVERY_KIND, picture()), b = build(EVERY_KIND, picture());
    expect(JSON.stringify(a.model)).toBe(JSON.stringify(b.model));
    expect(writePptx(a.model, { images: picture() }).equals(writePptx(b.model, { images: picture() }))).toBe(true);
    expect(writeHtml(a.model, { images: picture() })).toBe(writeHtml(b.model, { images: picture() }));
  });

  test("every theme, and any accent, keeps text at WCAG AA on its background", () => {
    for (const name of ["paper", "ink", "plain"]) for (const accent of [undefined, "#ffee00", "#101010", "#fafafa", "#1f4fd8", "#808080"]) {
      const theme = resolveTheme(name, { accent });
      for (const p of [theme.normal, theme.inverse]) for (const key of ["ink", "muted", "accent"]) expect(contrastRatio(parseColor(p[key]), parseColor(p.bg)), name + " " + key + " " + accent).toBeGreaterThanOrEqual(4.5);
      expect(build({ ...EVERY_KIND, theme: name, accent }, picture()).lint.findings.filter((f) => f.rule_id === "deck/contrast")).toEqual([]);
    }
  });

  test("a picture keeps its shape and is never stretched past its pixels without a finding", () => {
    const spec = { slides: [{ kind: "image", title: "Wide", image: "chart.png", alt: "A wide chart" }] };
    for (const [w, h] of [[1600, 400], [400, 1600], [1200, 1200]]) {
      const img = build(spec, picture(w, h)).model.slides[0].elements.find((e) => e.kind === "image");
      expect(img.w / img.h).toBeCloseTo(w / h, 2);
    }
    expect(ids(build(spec, picture(200, 120)).lint.findings)).toContain("deck/image-soft");
    expect(ids(build({ slides: [{ kind: "image", title: "No words", image: "chart.png" }] }, picture()).lint.findings)).toContain("deck/image-no-alt");
  });

  test("a word too long for its box is cut the way slide apps cut it, and counted", () => {
    const { lint } = build({ slides: [{ kind: "bullets", title: "Links", bullets: ["https://example.com/" + "a-very-long-path/".repeat(12)] }] });
    expect(lint.findings.filter((f) => f.severity === "high")).toEqual([]);
    const crowded = build({ slides: [{ kind: "bullets", title: "Links", bullets: Array.from({ length: 6 }, () => "https://example.com/" + "a-very-long-path/".repeat(14)) }] });
    expect(ids(crowded.lint.findings)).toContain("deck/text-overflow");
  });

  test("seeded descriptions: a deck is either refused by the lint or reads back whole", () => {
    let seed = 20261208;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = (a) => a[Math.floor(rnd() * a.length)], int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
    const WORDS = ["order", "payment", "reconciliation", "queue", "a", "of", "the", "**bold**", "retry", "customer", "ledger", "\u00dcberpr\u00fcfung", "\u30c7\u30fc\u30bf", "&", "<fast>", "\"quoted\"", "v2.1", "WWWW", "internationalisation", "\u00b10", "4.1%"];
    const words = (lo, hi, max) => Array.from({ length: int(lo, hi) }, () => pick(WORDS)).join(" ").slice(0, max).trim() || "x";
    const bullets = () => Array.from({ length: int(1, 6) }, () => (rnd() < 0.25 ? { text: words(1, 8, 200), sub: Array.from({ length: int(1, 2) }, () => words(1, 6, 120)) } : words(1, 14, 200)));
    const kinds = {
      title: () => ({ kind: "title", kicker: rnd() < 0.5 ? words(1, 3, 48) : undefined, title: words(1, 10, 120), subtitle: rnd() < 0.6 ? words(2, 20, 200) : undefined }),
      section: () => ({ kind: "section", title: words(1, 8, 120) }),
      bullets: () => ({ kind: "bullets", kicker: rnd() < 0.3 ? words(1, 3, 48) : undefined, title: words(1, 10, 120), bullets: bullets(), notes: rnd() < 0.3 ? words(3, 30, 400) : undefined }),
      "two-column": () => ({ kind: "two-column", title: words(1, 8, 120), left: { heading: rnd() < 0.7 ? words(1, 3, 60) : undefined, bullets: bullets().slice(0, 4) }, right: { heading: rnd() < 0.7 ? words(1, 3, 60) : undefined, bullets: bullets().slice(0, 4) } }),
      statement: () => ({ kind: "statement", text: words(3, 30, 260), attribution: rnd() < 0.5 ? words(1, 5, 100) : undefined }),
      metrics: () => ({ kind: "metrics", title: words(1, 8, 120), metrics: Array.from({ length: int(1, 4) }, () => ({ value: words(1, 2, 12), label: words(1, 10, 90) })) }),
      image: () => ({ kind: "image", title: words(1, 8, 120), image: "chart.png", alt: "alt", caption: rnd() < 0.5 ? words(2, 12, 200) : undefined, bullets: rnd() < 0.5 ? bullets().slice(0, 3) : undefined }),
      table: () => { const cols = int(2, 6); return { kind: "table", title: words(1, 8, 120), columns: Array.from({ length: cols }, () => words(1, 2, 40)), rows: Array.from({ length: int(1, 8) }, () => Array.from({ length: cols }, () => (rnd() < 0.5 ? String(int(0, 99999)) : words(1, 4, 80)))) }; },
      closing: () => ({ kind: "closing", title: words(1, 8, 120), text: rnd() < 0.6 ? words(2, 20, 300) : undefined }),
    };
    let written = 0, refused = 0;
    for (let i = 0; i < 60; i++) {
      const spec = { title: words(1, 4, 120), footer: rnd() < 0.5 ? words(1, 4, 80) : undefined, theme: pick(["paper", "ink", "plain"]), accent: rnd() < 0.3 ? pick(["#ffee00", "#1f4fd8", "#101010"]) : undefined, created: "2026-01-15T09:00:00Z", slides: Array.from({ length: int(1, 6) }, () => kinds[pick(Object.keys(kinds))]()) };
      const { model, lint } = build(spec, picture(int(300, 2000), int(300, 2000)));
      for (const s of model.slides) for (const el of s.elements) expect(el.x >= 0 && el.y >= 0 && el.x + el.w <= CANVAS.w + 0.01, "element inside the slide width").toBe(true);
      if (lint.findings.some((f) => f.severity === "high")) { refused++; continue; }
      written++;
      const bytes = writePptx(model, { images: picture() });
      const zip = readZip(bytes);
      validateOoxmlPackage(zip);
      for (const [name, data] of zip.entries) if (/\.(xml|rels)$/.test(name)) expect(parseXml(data.toString("utf8")).errors, name).toEqual([]);
      const back = readPptx(bytes);
      expect(back.findings).toEqual([]);
      const again = lintDeck(back.shape);
      expect(again.unmeasured).toBe(0);
      expect(again.findings.filter((f) => f.severity === "high").map((f) => f.rule_id + " slide " + f.slide + ": " + f.message)).toEqual([]);
      expect(back.shape.slides.length).toBe(model.slides.length);
      const html = writeHtml(model, { images: picture() });
      expect(html).not.toMatch(/(?:src|href)="https?:/);
      expect((html.match(/<section class="slide/g) ?? []).length).toBe(model.slides.length);
    }
    expect(written).toBeGreaterThan(20);
    expect(refused).toBeGreaterThan(0);
  });
});

describe("slide-deck: the .pptx file", () => {
  const { model } = build(EVERY_KIND, picture());
  const bytes = writePptx(model, { images: picture() });
  const zip = readZip(bytes);
  const part = (name) => zip.entries.get(name).toString("utf8");

  test("is a valid package whose every part is well-formed and declared", () => {
    validateOoxmlPackage(zip);
    const types = part("[Content_Types].xml");
    for (const [name, data] of zip.entries) {
      if (/\.(xml|rels)$/.test(name)) expect(parseXml(data.toString("utf8")).errors, name).toEqual([]);
      if (name !== "[Content_Types].xml") expect(types.includes('PartName="/' + name + '"') || types.includes('Extension="' + name.split(".").pop() + '"'), name).toBe(true);
    }
    for (const required of ["_rels/.rels", "docProps/core.xml", "docProps/app.xml", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels", "ppt/slideMasters/slideMaster1.xml", "ppt/theme/theme1.xml", "ppt/presProps.xml", "ppt/tableStyles.xml"]) expect(zip.entries.has(required), required).toBe(true);
    expect(part("ppt/presentation.xml")).toContain('<p:sldSz cx="12192000" cy="6858000"');
  });

  test("every relationship points at a part that exists, and every slide has a layout", () => {
    for (const [name, data] of zip.entries) {
      if (!name.endsWith(".rels")) continue;
      const base = path.posix.dirname(path.posix.dirname(name));
      for (const m of data.toString("utf8").matchAll(/<Relationship\b[^>]*Target="([^"]+)"[^>]*>/g)) {
        if (/TargetMode="External"/.test(m[0])) continue;
        const target = m[1].startsWith("/") ? m[1].slice(1) : path.posix.normalize(path.posix.join(base, m[1]));
        expect(zip.entries.has(target), name + " -> " + m[1]).toBe(true);
      }
    }
    for (let i = 1; i <= 9; i++) expect(part("ppt/slides/_rels/slide" + i + ".xml.rels")).toMatch(/slideLayouts\/slideLayout\d\.xml/);
    const idsUsed = [...part("ppt/presentation.xml").matchAll(/<p:sldId id="(\d+)"/g)].map((m) => Number(m[1]));
    expect(new Set(idsUsed).size).toBe(9);
    expect(Math.min(...idsUsed)).toBeGreaterThanOrEqual(256);
  });

  test("slides are native and editable: placeholders, a real table, a picture with alt text, speaker notes", () => {
    expect(part("ppt/slides/slide1.xml")).toMatch(/<p:ph type="ctrTitle"\/>|<p:ph type="title"\/>/);
    expect(part("ppt/slides/slide3.xml")).toContain('<p:ph type="title"/>');
    expect(part("ppt/slides/slide3.xml")).toMatch(/<p:ph (?:type="body" )?idx="1"\/>/);
    expect(part("ppt/slides/slide8.xml")).toContain("<a:tbl>");
    expect(part("ppt/slides/slide8.xml").match(/<a:tr /g).length).toBe(3);
    expect(part("ppt/slides/slide7.xml")).toContain('descr="A chart of late orders by week"');
    expect(zip.entries.has("ppt/media/image1.png")).toBe(true);
    expect(part("ppt/notesSlides/notesSlide3.xml")).toContain("Say why zone picking matters.");
    expect(part("ppt/slides/_rels/slide3.xml.rels")).toContain("notesSlides/notesSlide3.xml");
    expect(part("docProps/core.xml")).toContain("<dc:title>All kinds</dc:title>");
    expect(part("docProps/core.xml")).toContain("2026-01-15T09:00:00Z");
    expect(bytes.toString("latin1")).not.toMatch(/https?:\/\/(?!schemas\.openxmlformats\.org|schemas\.microsoft\.com|purl\.org|www\.w3\.org)/);
  });

  test("reads back with the same words, sizes and positions, and nothing unmeasured", () => {
    const back = readPptx(bytes);
    expect(back.findings).toEqual([]);
    expect(back.shape.canvas).toEqual({ w: 960, h: 540 });
    const lint = lintDeck(back.shape);
    // The stand-in picture is 64 pixels wide whatever size the layout was told, so the file is right to call it soft.
    expect(lint.findings.filter((f) => f.rule_id !== "deck/image-soft")).toEqual([]);
    expect(lint.unmeasured).toBe(0);
    const words = (shape) => shape.slides.map((s) => s.elements.filter((e) => e.kind === "text").flatMap((e) => e.paras.map((p) => p.text.replace(/\*\*/g, ""))).filter(Boolean).sort().join("|"));
    expect(words(back.shape)).toEqual(words(lintShape(model)));
    const title = back.shape.slides[2].elements.find((e) => e.role === "title");
    expect(title.paras[0]).toMatchObject({ size: 30, bold: true });
    expect(back.shape.slides[7].elements.find((e) => e.kind === "table").rows).toEqual([["North", "12.4%", "4.0%"], ["South", "8.9%", "3.8%"]]);
  });

  test("text with markup characters survives the round trip", () => {
    const spec = { title: "T & <b>", slides: [{ kind: "bullets", title: "Tom & Jerry <fast> \"quoted\"", bullets: ["a < b && c > d", "it's **bold & <i>**"], notes: "say <this> & that" }] };
    const m = build(spec).model, z = readZip(writePptx(m));
    validateOoxmlPackage(z);
    for (const [name, data] of z.entries) if (/\.(xml|rels)$/.test(name)) expect(parseXml(data.toString("utf8")).errors, name).toEqual([]);
    const back = readPptx(writePptx(m)).shape.slides[0].elements.flatMap((e) => e.paras?.map((p) => p.text) ?? []);
    expect(back).toEqual(expect.arrayContaining(["Tom & Jerry <fast> \"quoted\"", "a < b && c > d", "it's bold & <i>"]));
    const html = writeHtml(m);
    expect(html).toContain("Tom &amp; Jerry &lt;fast&gt;");
    expect(html).not.toContain("<fast>");
    expect(html).toContain("<strong>bold &amp; &lt;i&gt;</strong>");
  });
});

describe("slide-deck: the HTML file", () => {
  const { model } = build(EVERY_KIND, picture());
  const html = writeHtml(model, { images: picture() });

  test("is one offline file: no outside resource, picture embedded, layout carried inside", () => {
    expect(html.startsWith("<!doctype html>\n<html lang=\"en\">")).toBe(true);
    expect(html).not.toMatch(/(?:src|href)="(?!data:|#)/);
    expect(html).not.toMatch(/@import|url\(\s*["']?https?:/);
    expect(html).toContain('src="data:image/png;base64,');
    expect(html).toContain('alt="A chart of late orders by week"');
    expect(html).toContain('<script type="application/json" id="deck-model">');
    expect((html.match(/<section class="slide/g) ?? []).length).toBe(9);
    expect((html.match(/<h1[ >]/g) ?? []).length).toBe(1);
    expect(html).toContain('<aside class="notes">Say why zone picking matters.</aside>');
    expect(html).toContain("@page{size:960px 540px;margin:0}");
    expect(html).toContain("prefers-reduced-motion");
    expect(html).toMatch(/<th scope="col"/);
  });

  test("checks clean from the file alone, and an edited file is not trusted", () => {
    const dir = testDir("slide-deck");
    const file = write(dir, "deck.html", html);
    const clean = checkFile(file);
    expect(clean.rep.verdict).toBe("clean");
    expect(clean.rep.summary).toMatchObject({ slides: 9, text_boxes_unmeasured: 0, layout: "embedded" });
    const edited = checkFile(write(dir, "edited.html", html.replace(">Three changes did most of the work<", ">Three changes did most of the work, and here is a much longer heading someone typed in afterwards<")));
    expect(edited.rep.summary.layout).toBe("stale");
    expect(edited.rep.verdict).toBe("not_measured");
    expect(edited.rep.summary.text_boxes_unmeasured).toBeGreaterThan(0);
    const cssEdited = checkFile(write(dir, "css-edited.html", html.replace("</style>", "\n.slide .el{left:2000px}\n</style>")));
    expect(cssEdited.rep.summary.layout).toBe("stale");
    expect(cssEdited.rep.verdict).toBe("not_measured");
    expect(cssEdited.rep.summary.text_boxes_unmeasured).toBeGreaterThan(0);
    const outside = checkFile(write(dir, "cdn.html", html.replace("</head>", '<link rel="stylesheet" href="https://example.com/a.css"><script src="//example.com/a.js"></script></head>')));
    expect(outside.rep.findings.filter((f) => f.rule_id === "deck/external-url").length).toBe(2);
    expect(outside.rep.verdict).toBe("fail");
  });

  test("a deck made elsewhere is read by its sections, and says it was not measured", () => {
    const dir = testDir("slide-deck");
    const many = Array.from({ length: 9 }, (_, i) => "<li>Point number " + (i + 1) + "</li>").join("");
    const foreign = '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>d</title><style>body{font-family:system-ui,sans-serif}@import url("https://example.com/f.css");</style></head><body><section><h2>One</h2><ul>' + many + "</ul></section><section><p>No heading here</p></section></body></html>";
    const r = checkFile(write(dir, "foreign.html", foreign));
    expect(ids(r.rep.findings)).toEqual(expect.arrayContaining(["deck/too-many-bullets", "deck/title-missing", "deck/external-url"]));
    expect(r.rep.summary).toMatchObject({ slides: 2, layout: "none" });
    expect(r.rep.summary.text_boxes_unmeasured).toBeGreaterThan(0);
  });
});

describe("slide-deck: lint rules", () => {
  const text = (over = {}, paras = [{ text: "Some words", size: 20 }]) => ({ kind: "text", role: "body", x: 64, y: 100, w: 400, h: 200, paras, ...over });
  const slide = (elements, bg = "#ffffff") => ({ canvas: CANVAS, slides: [{ index: 1, bg, elements: [text({ role: "title", y: 40, h: 40 }, [{ text: "Heading", size: 30, bold: true }]), ...elements] }] });
  const FIRES = {
    "deck/text-overflow": slide([text({ h: 30 }, [{ text: "words ".repeat(60), size: 20 }])]),
    "deck/off-slide": slide([text({ x: 800, w: 300 })]),
    "deck/font-floor": slide([text({}, [{ text: "Tiny", size: 8 }])]),
    "deck/body-small": slide([text({}, [{ text: "Smallish body", size: 12 }])]),
    "deck/density-words": slide([text({ h: 400, w: 800 }, [{ text: "word ".repeat(120), size: 16 }])]),
    "deck/too-many-bullets": slide([text({ h: 400 }, Array.from({ length: 8 }, (_, i) => ({ text: "Point " + i, size: 20, bullet: true })))]),
    "deck/long-bullet": slide([text({ h: 400, w: 800 }, [{ text: "word ".repeat(40), size: 16, bullet: true }])]),
    "deck/title-missing": { canvas: CANVAS, slides: [{ index: 1, bg: "#ffffff", elements: [text()] }] },
    "deck/title-long": slide([text()]).slides[0].elements.splice(0, 1, text({ role: "title", y: 40, h: 200, w: 300 }, [{ text: "A heading that goes on and on well past what a heading should say", size: 30, bold: true }])) && null,
    "deck/contrast": slide([text({}, [{ text: "Grey on white", size: 20, hex: "#bbbbbb" }])]),
    "deck/image-soft": slide([{ kind: "image", x: 64, y: 100, w: 600, h: 300, alt: "x", px: { w: 300, h: 150 } }]),
    "deck/image-no-alt": slide([{ kind: "image", x: 64, y: 100, w: 300, h: 200, alt: "", px: { w: 1200, h: 800 } }]),
    "deck/table-large": slide([{ kind: "table", x: 64, y: 100, w: 800, h: 300, columns: ["A", "B"], rows: Array.from({ length: 14 }, () => ["1", "2"]) }]),
    "deck/empty-slide": { canvas: CANVAS, slides: [{ index: 1, bg: "#ffffff", elements: [] }] },
  };
  const longTitle = slide([text()]);
  longTitle.slides[0].elements[0] = text({ role: "title", y: 40, h: 200, w: 300 }, [{ text: "A heading that goes on and on well past what a heading should say", size: 30, bold: true }]);
  FIRES["deck/title-long"] = longTitle;

  test("every rule has a severity and a fix, and a slide that fires it", () => {
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
    for (const r of RULES) { expect(["low", "medium", "high"]).toContain(r.severity); expect(r.fix.length).toBeGreaterThan(10); }
    expect(RULES.map((r) => r.id).filter((id) => !Object.hasOwn(FIRES, id)).sort()).toEqual(["deck/external-url", "deck/ooxml-invalid"]);
  });
  for (const [id, shape] of Object.entries(FIRES)) {
    test("fires " + id, () => {
      const r = lintDeck(structuredClone(shape));
      expect(ids(r.findings), ids(r.findings).join(", ")).toContain(id);
      expect(r.findings.find((f) => f.rule_id === id)).toMatchObject({ slide: 1, fix: RULES.find((x) => x.id === id).fix });
    });
  }

  test("a tidy slide is clean; limits can be changed, rules switched off, unknown limits reported", () => {
    const tidy = slide([text({}, [{ text: "Readable body text", size: 20, hex: "#222222" }])]);
    expect(lintDeck(structuredClone(tidy)).findings).toEqual([]);
    const small = FIRES["deck/body-small"];
    expect(lintDeck(structuredClone(small), { config: { minBodyPt: 12 } }).findings).toEqual([]);
    expect(lintDeck(structuredClone(small), { disable: ["deck/body-small"] }).findings).toEqual([]);
    expect(lintDeck(structuredClone(small), { config: { disable: ["deck/body-small"] } }).findings).toEqual([]);
    expect(lintDeck(structuredClone(tidy), { config: { nonsense: 3 } }).unknown).toEqual(["nonsense"]);
    expect(lintDeck(structuredClone(tidy)).config).toEqual({ ...DEFAULT_CONFIG });
  });

  test("footers and slide numbers are not counted as content or judged as body text", () => {
    const withFooter = slide([text({}, [{ text: "Readable body text", size: 20 }]), text({ role: "text", y: 500, h: 16, footer: true }, [{ text: "Quarterly review", size: 12 }])]);
    const r = lintDeck(structuredClone(withFooter));
    expect(r.findings).toEqual([]);
    expect(r.perSlide[0].words).toBe(4);
    const onlyFooter = { canvas: CANVAS, slides: [{ index: 1, bg: "#ffffff", elements: [text({ y: 500, h: 16, footer: true }, [{ text: "Quarterly review", size: 12 }])] }] };
    expect(ids(lintDeck(onlyFooter).findings)).toEqual(["deck/empty-slide"]);
  });

  test("a statement or a divider may run long; a heading over body text may not", () => {
    const only = { canvas: CANVAS, slides: [{ index: 1, bg: "#ffffff", elements: [text({ role: "title", y: 100, h: 300, w: 500 }, [{ text: "One sentence that runs to three lines because it is the whole slide and nothing else", size: 40 }])] }] };
    expect(ids(lintDeck(only).findings)).not.toContain("deck/title-long");
  });
});

describe("slide-deck: decks made elsewhere", () => {
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const sp = (body, { ph = "", xfrm = "" } = {}) => "<p:sp><p:nvSpPr><p:cNvPr id=\"2\" name=\"s\"/><p:cNvSpPr/><p:nvPr>" + ph + "</p:nvPr></p:nvSpPr><p:spPr>" + xfrm + "</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>" + body + "</p:txBody></p:sp>";
  const para = (t, sz) => "<a:p><a:r><a:rPr lang=\"en-US\"" + (sz ? ' sz="' + sz * 100 + '"' : "") + "/><a:t>" + t + "</a:t></a:r></a:p>";
  const box = (x, y, w, h) => '<a:xfrm><a:off x="' + x * 12700 + '" y="' + y * 12700 + '"/><a:ext cx="' + w * 12700 + '" cy="' + h * 12700 + '"/></a:xfrm>';
  const pack = (slides) => writeZip([
    { name: "[Content_Types].xml", data: X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' + slides.map((_, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>').join("") + "</Types>" },
    { name: "_rels/.rels", data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>' },
    { name: "ppt/presentation.xml", data: X + "<p:presentation " + NS + "><p:sldIdLst>" + slides.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 1) + '"/>').join("") + '</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>' },
    { name: "ppt/_rels/presentation.xml.rels", data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + slides.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>').join("") + "</Relationships>" },
    ...slides.map((body, i) => ({ name: "ppt/slides/slide" + (i + 1) + ".xml", data: X + "<p:sld " + NS + "><p:cSld><p:spTree>" + body + "</p:spTree></p:cSld></p:sld>" })),
  ]);

  test("placeholders sized by the master are counted as not measured; text boxes are measured", () => {
    const deck = pack([
      sp(para("Inherited heading"), { ph: '<p:ph type="title"/>' }) + sp(para("First point") + para("Second point"), { ph: '<p:ph idx="1"/>' }),
      sp(para("This box is far too small for the long paragraph of wording that has been crammed into it by someone in a hurry.", 20), { xfrm: box(36, 36, 216, 43) }) + sp(para("Hanging off the edge", 8), { xfrm: box(648, 500, 216, 72) }),
    ]);
    const { shape, findings } = readPptx(deck);
    expect(findings).toEqual([]);
    expect(shape.canvas).toEqual({ w: 720, h: 540 });
    const lint = lintDeck(shape);
    expect(lint.unmeasured).toBe(2);
    expect(lint.measured).toBe(2);
    expect(ids(lint.findings)).toEqual(expect.arrayContaining(["deck/text-overflow", "deck/off-slide", "deck/font-floor", "deck/title-missing"]));
    expect(lint.findings.every((f) => f.slide === 2)).toBe(true);
    const dir = testDir("slide-deck");
    const clean = checkFile(write(dir, "inherited.pptx", pack([sp(para("Inherited heading"), { ph: '<p:ph type="title"/>' }) + sp(para("First point"), { ph: '<p:ph idx="1"/>' })])));
    expect(clean.rep.findings).toEqual([]);
    expect(clean.rep.verdict).toBe("not_measured");
  });

  test("a damaged or incomplete package is a finding, never a crash or a clean result", () => {
    for (const bad of [Buffer.from("not a zip at all"), Buffer.from("PK\u0003\u0004 truncated"), Buffer.alloc(0)]) expect(ids(readPptx(bad).findings)).toEqual(["deck/ooxml-invalid"]);
    const noSlides = writeZip([{ name: "[Content_Types].xml", data: X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>' }, { name: "_rels/.rels", data: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' }]);
    expect(ids(readPptx(noSlides).findings)).toEqual(["deck/ooxml-invalid"]);
    const good = readZip(writePptx(build(EVERY_KIND, picture()).model, { images: picture() }));
    const without = (name) => writeZip([...good.entries].filter(([n]) => n !== name).map(([n, data]) => ({ name: n, data })));
    expect(readPptx(without("ppt/slides/slide4.xml")).findings.map((f) => f.message).join(" ")).toMatch(/Slide 4 .* has no part/);
    const dir = testDir("slide-deck");
    const r = run(["check", write(dir, "broken.pptx", without("ppt/slides/slide4.xml")), "--json"], { cwd: dir });
    expect(r.status).toBe(5);
    expect(r.json.verdict).toBe("fail");
  });

  test("hostile slide markup finishes quickly", () => {
    const cases = [
      "<p:sp>".repeat(120000),
      sp("<a:p>".repeat(100000)),
      sp("<a:p>" + "<a:r>".repeat(100000) + "</a:p>"),
      sp("<a:p><a:r>" + "<a:rPr ".repeat(100000) + "</a:r></a:p>"),
      "<p:bg>".repeat(150000),
      sp(para("x"), { xfrm: "<a:xfrm " + "a".repeat(600000) + ">" }),
      "<p:graphicFrame><a:tbl>" + "<a:tr>".repeat(100000) + "</p:graphicFrame>",
    ];
    for (const body of cases) {
      const deck = pack([body]);
      const t = performance.now();
      const { shape } = readPptx(deck);
      lintDeck(shape);
      expect(performance.now() - t, body.slice(0, 30)).toBeLessThan(3000);
    }
    const huge = readPptx(pack([sp(para("x".repeat(4.5 * 1024 * 1024)))]));
    expect(huge.findings.map((f) => f.message).join(" ")).toContain("was not read");
  });
});

describe("slide-deck: pictures", () => {
  test("a picture must be a PNG or JPEG inside the description's folder, by a plain relative path", () => {
    const dir = testDir("slide-deck"), outside = testDir("slide-deck-outside");
    write(dir, "chart.png", png(40, 20));
    write(dir, "notes.txt", "not a picture");
    write(outside, "secret.png", png(4, 4));
    fs.symlinkSync(path.join(outside, "secret.png"), path.join(dir, "link.png"));
    fs.symlinkSync(outside, path.join(dir, "linked-dir"));
    const spec = (image) => validateSpec({ slides: [{ kind: "image", title: "P", image, alt: "a" }] });
    expect(loadImages(spec("chart.png"), dir).get("chart.png")).toMatchObject({ ext: "png", width: 40, height: 20 });
    for (const image of ["../" + path.basename(outside) + "/secret.png", path.join(outside, "secret.png"), "link.png", "linked-dir/secret.png", "notes.txt", "missing.png", "https://example.com/a.png", "//example.com/a.png", "file:///etc/hostname", "."]) {
      let err;
      try { loadImages(spec(image), dir); } catch (e) { err = e; }
      expect(err?.code, image).toBe("GSKILLS_DECK_ASSET_REFUSED");
      expect(err.exitCode).toBe(2);
    }
    expect(loadImages(spec("secret.png"), dir, outside).get("secret.png").width).toBe(4);
    write(dir, "big.png", Buffer.concat([png(4, 4), Buffer.alloc(10 * 1024 * 1024)]));
    expect(() => loadImages(spec("big.png"), dir)).toThrow(/larger than 10 MiB/);
  });
});

describe("slide-deck: descriptions that are refused", () => {
  const bad = [
    [null, "/"],
    [{ slides: [] }, "/slides"],
    [{ slides: [{ kind: "poem", title: "x" }] }, "/slides/0/kind"],
    [{ slides: [{ kind: "bullets", title: "x" }] }, "/slides/0/bullets"],
    [{ slides: [{ kind: "bullets", title: "", bullets: ["a"] }] }, "/slides/0/title"],
    [{ slides: [{ kind: "bullets", title: "x", bullets: Array.from({ length: 13 }, () => "a") }] }, "/slides/0/bullets"],
    [{ slides: [{ kind: "statement" }] }, "/slides/0/text"],
    [{ slides: [{ kind: "metrics", title: "x", metrics: [{ value: "1" }] }] }, "/slides/0/metrics/0/label"],
    [{ slides: [{ kind: "metrics", title: "x", metrics: Array.from({ length: 5 }, () => ({ value: "1", label: "a" })) }] }, "/slides/0/metrics"],
    [{ slides: [{ kind: "table", title: "x", columns: ["A", "B"], rows: [["1"]] }] }, "/slides/0/rows/0"],
    [{ slides: [{ kind: "two-column", title: "x", left: { bullets: ["a"] } }] }, "/slides/0/right"],
    [{ slides: [{ kind: "image", title: "x" }] }, "/slides/0/image"],
    [{ theme: "neon", slides: [{ kind: "section", title: "x" }] }, "/theme"],
    [{ accent: "blue", slides: [{ kind: "section", title: "x" }] }, "/accent"],
    [{ fonts: { heading: "Bad;Font" }, slides: [{ kind: "section", title: "x" }] }, "/fonts/heading"],
    [{ lang: "english!", slides: [{ kind: "section", title: "x" }] }, "/lang"],
    [{ created: "yesterday", slides: [{ kind: "section", title: "x" }] }, "/created"],
    [{ slides: Array.from({ length: 61 }, () => ({ kind: "section", title: "x" })) }, "/slides"],
  ];
  for (const [spec, pointer] of bad) {
    test("refuses " + pointer + " in " + JSON.stringify(spec).slice(0, 70), () => {
      let err;
      try { validateSpec(spec); } catch (e) { err = e; }
      expect(err?.code).toBe("GSKILLS_DECK_SCHEMA_INVALID");
      expect(err.exitCode).toBe(2);
      expect(JSON.stringify(err.context ?? {}) + err.message).toContain(pointer);
    });
  }
});

describe("slide-deck: command line", () => {
  test("build and html write once, refuse to overwrite, and the files check clean", () => {
    const dir = testDir("slide-deck");
    const b = run(["build", HELLO, "out/deck.pptx", "--json"], { cwd: dir });
    expect(b.status).toBe(0);
    expect(b.json).toMatchObject({ ok: true, slides: 8, theme: "paper" });
    expect(b.json.lint.verdict).toBe("clean");
    const bytes = fs.readFileSync(path.join(dir, "out", "deck.pptx"));
    const again = run(["build", HELLO, "out/deck.pptx", "--json"], { cwd: dir });
    expect(again.status).toBe(2);
    expect(again.err.code).toBe("GSKILLS_DECK_DEST_EXISTS");
    expect(again.err.docs).toBe("skills/slide-deck/ERRORS.md#gskills_deck_dest_exists");
    expect(run(["build", HELLO, "out/deck.pptx", "--force"], { cwd: dir }).status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "out", "deck.pptx")).equals(bytes)).toBe(true);
    expect(run(["html", HELLO, "out/deck.html"], { cwd: dir }).status).toBe(0);
    for (const f of ["deck.pptx", "deck.html"]) { const c = run(["check", path.join("out", f), "--json"], { cwd: dir }); expect(c.status).toBe(0); expect(c.json).toMatchObject({ ok: true, verdict: "clean" }); expect(c.json.summary.slides).toBe(8); }
    expect(run(["check", HELLO], { cwd: dir }).status).toBe(0);
    expect(fs.readdirSync(path.join(dir, "out")).sort()).toEqual(["deck.html", "deck.pptx"]);
  });

  test("an overfull deck is not written unless asked, and the report names the slide", () => {
    const dir = testDir("slide-deck");
    const spec = write(dir, "crowded.json", JSON.stringify({ slides: [{ kind: "section", title: "Fine" }, { kind: "bullets", title: "Too much", bullets: Array.from({ length: 12 }, (_, i) => "Point " + (i + 1) + " goes on at length about a matter that belongs in the notes and not on the slide at all, ever") }] }));
    const r = run(["build", spec, "crowded.pptx", "--json"], { cwd: dir });
    expect(r.status).toBe(5);
    expect(r.err.code).toBe("GSKILLS_DECK_BUILD_FAILED_LINT");
    expect(r.err.message).toContain("deck/text-overflow  slide 2");
    expect(r.err.context).toMatchObject({ slides: "2" });
    expect(fs.existsSync(path.join(dir, "crowded.pptx"))).toBe(false);
    expect(run(["check", spec], { cwd: dir }).status).toBe(5);
    expect(run(["build", spec, "crowded.pptx", "--allow-findings"], { cwd: dir }).status).toBe(5);
    expect(fs.existsSync(path.join(dir, "crowded.pptx"))).toBe(true);
    expect(run(["check", "crowded.pptx"], { cwd: dir }).status).toBe(5);
    expect(run(["check", "crowded.pptx", "--fail-on", "none"], { cwd: dir }).status).toBe(3);
  });

  test("warnings are exit 3, and --fail-on, --disable and --config move the line", () => {
    const dir = testDir("slide-deck");
    const spec = write(dir, "warn.json", JSON.stringify({ slides: [{ kind: "image", title: "No alt", image: "chart.png" }] }));
    write(dir, "chart.png", png(1600, 1000));
    expect(run(["build", spec, "warn.pptx"], { cwd: dir }).status).toBe(3);
    expect(run(["check", "warn.pptx"], { cwd: dir }).status).toBe(3);
    expect(run(["check", "warn.pptx", "--fail-on", "low"], { cwd: dir }).status).toBe(5);
    expect(run(["check", "warn.pptx", "--disable", "deck/image-no-alt"], { cwd: dir }).status).toBe(0);
    expect(run(["check", "warn.pptx", "--config", write(dir, "cfg.json", JSON.stringify({ disable: ["deck/image-no-alt"] }))], { cwd: dir }).status).toBe(0);
    for (const body of ["[1]", JSON.stringify({ nonsense: 1 })]) expect(run(["check", "warn.pptx", "--config", write(dir, "bad.json", body), "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_CONFIG_INVALID");
    expect(run(["check", "warn.pptx", "--fail-on", "maybe", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_USAGE");
  });

  test("wrong commands, endings and files are exit 2 with a code", () => {
    const dir = testDir("slide-deck");
    expect(run(["build", HELLO, "deck.html", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_USAGE");
    expect(run(["html", HELLO, "deck.pptx", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_USAGE");
    expect(run(["present", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_USAGE");
    expect(run(["--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_USAGE");
    expect(run(["build", "nope.json", "deck.pptx", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_NOT_FOUND");
    expect(run(["check", "nope.pptx", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_NOT_FOUND");
    expect(run(["check", write(dir, "deck.key", "x"), "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_UNSUPPORTED_FILE");
    expect(run(["check", dir, "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_TOO_LARGE");
    const broken = run(["build", write(dir, "bad.json", "{nope"), "deck.pptx", "--json"], { cwd: dir });
    expect(broken.status).toBe(2);
    expect(broken.err.code).toBe("GSKILLS_DECK_SCHEMA_INVALID");
    const esc = run(["build", write(dir, "esc.json", JSON.stringify({ slides: [{ kind: "image", title: "x", image: "../x.png", alt: "a" }] })), "deck.pptx", "--json"], { cwd: dir });
    expect(esc.err.code).toBe("GSKILLS_DECK_ASSET_REFUSED");
    expect(fs.existsSync(path.join(dir, "deck.pptx"))).toBe(false);
  });

  test("render says what is missing and exits 4 instead of passing", () => {
    const dir = testDir("slide-deck");
    expect(run(["build", HELLO, "deck.pptx"], { cwd: dir }).status).toBe(0);
    const r = run(["render", "deck.pptx", "png", "--json"], { cwd: dir, env: { PATH: path.dirname(process.execPath) } });
    expect(r.status).toBe(4);
    expect(r.err.code).toBe("GSKILLS_DECK_RENDER_UNAVAILABLE");
    expect(r.err.message).toContain("LibreOffice");
    expect(r.err.fix).toContain("Ask the user before installing");
    expect(fs.existsSync(path.join(dir, "png"))).toBe(false);
    expect(run(["render", "deck.key", "png", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_USAGE");
    expect(run(["render", "nope.pptx", "png", "--json"], { cwd: dir }).err.code).toBe("GSKILLS_DECK_NOT_FOUND");
  });

  test("render --force removes obsolete higher-numbered slide PNGs while keeping non-slide files", () => {
    const dir = testDir("slide-deck-render-force");
    expect(run(["build", HELLO, "deck.pptx"], { cwd: dir }).status).toBe(0);
    const fakeBin = path.join(dir, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const soffice = path.join(fakeBin, "soffice");
    fs.writeFileSync(soffice, [
      "#!/bin/sh",
      "outdir=''",
      "while [ $# -gt 0 ]; do",
      '  if [ "$1" = "--outdir" ]; then outdir="$2"; shift 2; continue; fi',
      "  shift",
      "done",
      'printf "%s" "%PDF-1.4" > "$outdir/deck.pdf"',
    ].join("\n") + "\n", { mode: 0o755 });
    const pdftoppm = path.join(fakeBin, "pdftoppm");
    fs.writeFileSync(pdftoppm, [
      "#!/bin/sh",
      "prefix=''",
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "PNG1" > "${prefix}-1.png"',
      'printf "PNG2" > "${prefix}-2.png"',
    ].join("\n") + "\n", { mode: 0o755 });

    const outDir = path.join(dir, "png");
    fs.mkdirSync(outDir, { recursive: true });
    for (const f of ["slide-01.png", "slide-02.png", "slide-03.png", "slide-04.png", "slide-1.png", "slide-001.png", "slide-00.png", "keep.txt"]) {
      fs.writeFileSync(path.join(outDir, f), "old-" + f);
    }
    fs.mkdirSync(path.join(outDir, "slide-09.png"), { recursive: true });

    const noForce = run(["render", "deck.pptx", "png", "--json"], {
      cwd: dir,
      env: { PATH: fakeBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(noForce.status).toBe(2);
    expect(noForce.err.code).toBe("GSKILLS_DECK_DEST_EXISTS");

    const forced = run(["render", "deck.pptx", "png", "--force", "--json"], {
      cwd: dir,
      env: { PATH: fakeBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(forced.status).toBe(0);
    expect(forced.json.images.length).toBe(2);
    expect(fs.readdirSync(outDir).sort()).toEqual(["keep.txt", "slide-00.png", "slide-001.png", "slide-01.png", "slide-02.png", "slide-09.png", "slide-1.png"]);
    expect(fs.readFileSync(path.join(outDir, "slide-01.png"), "utf8")).toBe("PNG1");
    expect(fs.readFileSync(path.join(outDir, "slide-02.png"), "utf8")).toBe("PNG2");
  });

  test("render refuses .pptx with external relationships or macros without invoking soffice", () => {
    const dir = testDir("slide-deck");
    const good = readZip(writePptx(build(EVERY_KIND, picture()).model, { images: picture() }));
    const marker = path.join(dir, "soffice-ran.txt");
    const fakeBin = path.join(dir, "fake-bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "soffice"), "#!/bin/sh\necho RAN > " + JSON.stringify(marker) + "\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, "pdftoppm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const slideRelsKey = "ppt/slides/_rels/slide1.xml.rels";
    const extEntries = [...good.entries].map(([name, data]) => {
      if (name === slideRelsKey) {
        const xml = data.toString("utf8").replace(
          "</Relationships>",
          '<Relationship Id="rIdExt99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://user:secret@example.invalid/ssrf.png" TargetMode="External"/></Relationships>',
        );
        return { name, data: Buffer.from(xml, "utf8") };
      }
      return { name, data };
    });
    const extPptx = write(dir, "ext.pptx", writeZip(extEntries));
    const extRes = run(["render", extPptx, "out-ext", "--json"], {
      cwd: dir,
      env: { PATH: fakeBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(extRes.status).toBe(2);
    expect(extRes.err.code).toBe("GSKILLS_DECK_UNSAFE_PACKAGE");
    expect(extRes.stderr).not.toContain("secret");
    expect(extRes.stderr).not.toContain("example.invalid");
    expect(fs.existsSync(marker)).toBe(false);

    const macroEntries = [...good.entries].map(([name, data]) => ({ name, data }));
    macroEntries.push({ name: "ppt/vbaProject.bin", data: Buffer.from("VBA") });
    const macroPptx = write(dir, "macro.pptx", writeZip(macroEntries));
    const macroRes = run(["render", macroPptx, "out-macro", "--json"], {
      cwd: dir,
      env: { PATH: fakeBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(macroRes.status).toBe(2);
    expect(macroRes.err.code).toBe("GSKILLS_DECK_UNSAFE_PACKAGE");
    expect(fs.existsSync(marker)).toBe(false);
  });

  test("render passes isolated LibreOffice sandbox profile and proxy env, and handles symlinked slide-NN.png on precheck and --force", () => {
    const dir = testDir("slide-deck");
    expect(run(["build", HELLO, "deck.pptx"], { cwd: dir }).status).toBe(0);
    const fakeBin = path.join(dir, "fake-bin");
    const envLog = path.join(dir, "lo-env.txt");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "soffice"), [
      "#!/bin/sh",
      "printf '%s\\n' \"$*\" > " + JSON.stringify(envLog),
      "printf 'PROXY=%s\\nVCL=%s\\n' \"$http_proxy\" \"$SAL_USE_VCLPLUGIN\" >> " + JSON.stringify(envLog),
      "out=''",
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--outdir" ]; then out="$2"; shift 2; else shift; fi',
      "done",
      'printf "%s\\n" "%PDF-1.4" > "$out/deck.pdf"',
    ].join("\n") + "\n", { mode: 0o755 });
    fs.writeFileSync(path.join(fakeBin, "pdftoppm"), [
      "#!/bin/sh",
      "prefix=''",
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "PNG1" > "${prefix}-1.png"',
    ].join("\n") + "\n", { mode: 0o755 });

    const outDir = path.join(dir, "png-sym");
    fs.mkdirSync(outDir, { recursive: true });
    fs.symlinkSync(path.join(dir, "does-not-exist.png"), path.join(outDir, "slide-03.png"));

    const noForce = run(["render", "deck.pptx", "png-sym", "--json"], {
      cwd: dir,
      env: { PATH: fakeBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(noForce.status).toBe(2);
    expect(noForce.err.code).toBe("GSKILLS_DECK_DEST_EXISTS");

    const forced = run(["render", "deck.pptx", "png-sym", "--force", "--json"], {
      cwd: dir,
      env: { PATH: fakeBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(forced.status).toBe(0);
    expect(fs.readdirSync(outDir).sort()).toEqual(["slide-01.png"]);
    const logged = fs.readFileSync(envLog, "utf8");
    expect(logged).toContain("-env:UserInstallation=file://");
    expect(logged).toContain("PROXY=http://127.0.0.1:1");
    expect(logged).toContain("VCL=svp");

    const raceDir = path.join(dir, "png-race");
    fs.mkdirSync(raceDir, { recursive: true });
    const raceBin = path.join(dir, "race-bin");
    fs.mkdirSync(raceBin, { recursive: true });
    fs.writeFileSync(path.join(raceBin, "soffice"), fs.readFileSync(path.join(fakeBin, "soffice")), { mode: 0o755 });
    fs.writeFileSync(path.join(raceBin, "pdftoppm"), [
      "#!/bin/sh",
      "prefix=''",
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "EXISTING" > ' + JSON.stringify(path.join(raceDir, "slide-01.png")),
      'printf "PNG1" > "${prefix}-1.png"',
    ].join("\n") + "\n", { mode: 0o755 });
    const raced = run(["render", "deck.pptx", "png-race", "--json"], {
      cwd: dir,
      env: { PATH: raceBin + path.delimiter + (process.env.PATH || "") },
    });
    expect(raced.status).toBe(2);
    expect(raced.err.code).toBe("GSKILLS_DECK_DEST_EXISTS");
    expect(fs.readFileSync(path.join(raceDir, "slide-01.png"), "utf8")).toBe("EXISTING");
  });

  test("kinds lists every slide kind, and the selftest passes", () => {
    const k = run(["kinds", "--json"]);
    expect(Object.keys(k.json.kinds)).toEqual(Object.keys(KINDS));
    expect(k.json.rules.map((r) => r.rule_id)).toEqual(RULES.map((r) => r.id));
    expect(run(["kinds"]).stdout).toContain("two-column");
    const s = run(["--selftest"]);
    expect(s.status).toBe(0);
    expect(s.stdout).toMatch(/selftest: PASS \(\d+ passed, 0 failed/);
  });
});

describe("slide-deck: gskills checks", () => {
  test("the skill folder lints clean, is lean, and documents every error it can raise", () => {
    expect(lintSkillFolder(SKILL_DIR).errors).toBe(0);
    const skillMd = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(skillMd.split("\n").length - 1).toBeLessThanOrEqual(80);
    expect(skillMd.match(/\]\(ERRORS\.md\)/g)?.length).toBe(1);
    expect(skillMd).toMatch(/^name: slide-deck$/m);
    for (const kind of Object.keys(KINDS)) expect(skillMd).toContain("`" + kind + "`");
    const errors = fs.readFileSync(path.join(SKILL_DIR, "ERRORS.md"), "utf8");
    const documented = new Set([...errors.matchAll(/^## (GSKILLS_DECK_[A-Z_]+)$/gm)].map((m) => m[1]));
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(SKILL_DIR);
    expect(files.filter((f) => path.basename(f) === "SKILL.md")).toEqual([path.join(SKILL_DIR, "SKILL.md")]);
    const raised = new Set(["GSKILLS_DECK_DEST_EXISTS", "GSKILLS_DECK_DEST_IS_DIR", "GSKILLS_DECK_INTERNAL", "GSKILLS_DECK_SCHEMA_INVALID"]);
    const env = new Set();
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8");
      expect(brainMode(text), f).toBe("none");
      expect(checkBytes(path.relative(REPO, f), Buffer.from(text)), f).toEqual([]);
      for (const k of envReads(path.relative(REPO, f), text)) env.add(k);
      if (f.endsWith(".mjs")) {
        for (const m of text.matchAll(/"(GSKILLS_DECK_[A-Z_]+)"/g)) raised.add(m[1]);
        for (const m of text.matchAll(/\bdeckError\("([A-Z_]+)"/g)) raised.add("GSKILLS_DECK_" + m[1]);
      }
    }
    expect([...env]).toEqual([]);
    expect([...raised].filter((c) => !documented.has(c))).toEqual([]);
    expect([...documented].filter((c) => !raised.has(c))).toEqual([]);
    expect(validateSpec(hello()).slides.length).toBe(8);
  });

  test("external URL findings redact credentials/query strings and mixed 20pt+6pt PPTX runs trigger deck/font-floor", () => {
    const dir = testDir("slide-deck-sec-");
    const html = '<!doctype html><html><head><style>@import url("https://user:pass@fonts.example.com/css?key=SYNTHETIC_CSS_SECRET");</style></head><body><section><h1>Hi</h1><img src="https://cdn.example.com/p.png?token=SYNTHETIC_IMG_SECRET"></section></body></html>';
    const htmlPath = path.join(dir, "cred-redact.html");
    fs.writeFileSync(htmlPath, html);
    const chk = run(["check", htmlPath, "--json"], { cwd: dir });
    expect(chk.status).toBe(5);
    const out = chk.stdout + chk.stderr;
    expect(out).not.toContain("SYNTHETIC_CSS_SECRET");
    expect(out).not.toContain("SYNTHETIC_IMG_SECRET");
    expect(out).not.toContain("user:pass");
    expect(out).toContain("cdn.example.com");
    expect(out).toContain("fonts.example.com");

    // Mixed 20pt and 6pt runs in one paragraph must still trigger deck/font-floor
    const builtPath = path.join(dir, "mixed-run-src.pptx");
    const editedPath = path.join(dir, "mixed-run-edit.pptx");
    const bRes = run(["build", HELLO, builtPath, "--force", "--json"], { cwd: dir });
    expect(bRes.status).toBe(0);
    const zip = readZip(fs.readFileSync(builtPath));
    const entries = [...zip.entries].map(([name, data]) => {
      if (name === "ppt/slides/slide2.xml") {
        const xml = data.toString("utf8").replace(
          new RegExp('(<a:r><a:rPr[^>]*sz=")(\\d+)("[^>]*>[\\s\\S]*?</a:r>)'),
          '$12000$3<a:r><a:rPr lang="en-US" sz="600"/><a:t> tiny</a:t></a:r>',
        );
        return { name, data: Buffer.from(xml, "utf8") };
      }
      return { name, data };
    });
    fs.writeFileSync(editedPath, writeZip(entries));
    const pptxChk = run(["check", editedPath, "--json"], { cwd: dir });
    expect(pptxChk.status).toBe(5);
    expect(pptxChk.json.findings.some((f) => f.rule_id === "deck/font-floor")).toBe(true);

    // HTML render refuses decks with external URLs or file:// iframes BEFORE checking pdftoppm/browser
    const extOut = path.join(dir, "ext-pngs");
    const extRender = run(["render", htmlPath, extOut, "--no-sandbox", "--json"], { cwd: dir, env: { PATH: "" } });
    expect(extRender.status).toBe(2);
    expect(extRender.err?.code).toBe("GSKILLS_DECK_UNSAFE_PACKAGE");
    expect(fs.existsSync(extOut)).toBe(false);

    for (const [idx, badHtml] of [
      '<body><header>h</header><iframe src="file:///etc/hosts"></iframe></body>',
      '<!-- <head> --><html><head></head><body><iframe src="file:///etc/hosts"></iframe></body></html>',
    ].entries()) {
      const fPath = path.join(dir, "file-ref-" + idx + ".html");
      fs.writeFileSync(fPath, badHtml);
      const r = run(["render", fPath, path.join(dir, "file-out-" + idx), "--no-sandbox", "--json"], { cwd: dir, env: { PATH: "" } });
      expect(r.status, badHtml).toBe(2);
      expect(r.err?.code, badHtml).toBe("GSKILLS_DECK_UNSAFE_PACKAGE");
    }

    // UTF-16LE BOM slide XML preserves full PPTX audit shape
    const utf16Pptx = path.join(dir, "utf16-slide.pptx");
    const u16Entries = [...zip.entries].map(([name, data]) => {
      if (name === "ppt/slides/slide1.xml") {
        return { name, data: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(data.toString("utf8"), "utf16le")]) };
      }
      return { name, data };
    });
    fs.writeFileSync(utf16Pptx, writeZip(u16Entries));
    expect(readPptx(fs.readFileSync(utf16Pptx)).shape).toEqual(readPptx(fs.readFileSync(builtPath)).shape);

    // Live Chromium + pdftoppm smoke: clean HTML deck built from hello-deck.json renders all 8 slides
    const hasPdfToPpm = spawnSync("pdftoppm", ["-v"], { encoding: "utf8" }).error == null;
    if (findBrowser() && hasPdfToPpm) {
      const cleanHtml = path.join(dir, "hello.html");
      const pngDir = path.join(dir, "hello-pngs");
      expect(run(["html", HELLO, cleanHtml, "--force", "--json"], { cwd: dir }).status).toBe(0);
      const rendered = run(["render", cleanHtml, pngDir, "--no-sandbox", "--json"], { cwd: dir });
      expect(rendered.status, rendered.stderr).toBe(0);
      expect(rendered.json?.images?.length).toBe(8);
      for (const img of rendered.json.images) expect(fs.statSync(img).size).toBeGreaterThan(1000);
    }
  }, 60000);

  test("routing rows are strict: ten for the skill, ten against, both halves", () => {
    const text = fs.readFileSync(path.join(SKILL_DIR, "routing-eval.jsonl"), "utf8");
    expect(text.startsWith("{")).toBe(true);
    const rows = parseRows(text);
    expect(rows.length).toBe(20);
    expect(new Set(rows.map((r) => r.id)).size).toBe(20);
    for (const half of ["dev", "heldout"]) {
      expect(rows.filter((r) => r.half === half && r.expected_skill === SKILL).length).toBe(5);
      expect(rows.filter((r) => r.half === half && r.expected_skill !== SKILL).length).toBe(5);
    }
    for (const r of rows) if (r.expected_skill && r.expected_skill !== SKILL) expect(fs.existsSync(path.join(REPO, "skills", r.expected_skill, "SKILL.md")), r.expected_skill).toBe(true);
  });
});
