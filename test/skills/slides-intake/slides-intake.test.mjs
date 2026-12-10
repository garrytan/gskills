import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { extractHeadings, matchesSectionAnchor, validateComposeGraph } from "../../../lib/compose-check.mjs";
import { parseCredentialRequirements } from "../../../lib/core/credentials.js";
import { parseFrontmatter } from "../../../tools/check/lib.mjs";
import { envReads } from "../../../tools/check/rules/env-keys.mjs";
import {
  CANVAS_EMU,
  CANVAS_PT,
  CANVAS_PX,
  DEFAULT_MARGIN_PT,
  EMU_PER_PT,
  FLOORS_PT,
  META_RE,
  PT_PER_PX,
  RAW_LABEL_RE,
  TOP_MARGIN_PT,
  buildPptx,
  checkLayout,
  copyHit,
  main,
  toEmu,
  toPt,
} from "../../../skills/google-slides-native-build/scripts/native-slides.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const CRAFT = "slide-craft-tufte";
const BUILD = "google-slides-native-build";
const skillPath = (slug, ...rest) => path.join(REPO, "skills", slug, ...rest);
const read = (slug, ...rest) => fs.readFileSync(skillPath(slug, ...rest), "utf8");
const front = (slug) => parseFrontmatter(read(slug, "SKILL.md"));
const example = () => JSON.parse(read(BUILD, "examples", "two-slides.json"));

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

// Reads a zip whose entries are all stored, checking each entry's CRC-32.
function unzipStored(buf) {
  const table = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const byte of b) c = table[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const end = buf.length - 22;
  expect(buf.readUInt32LE(end)).toBe(0x06054b50);
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = new Map();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(at)).toBe(0x02014b50);
    expect(buf.readUInt16LE(at + 10)).toBe(0);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    expect(buf.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    expect(crc(data)).toBe(buf.readUInt32LE(at + 16));
    out.set(name, data.toString("utf8"));
    at += 46 + nameLen;
  }
  return out;
}

describe("frontmatter", () => {
  test("the craft skill is a read-only rule book with no credentials, env or composes", () => {
    const { data, error } = front(CRAFT);
    expect(error).toBeUndefined();
    expect(data.name).toBe(CRAFT);
    expect(data.version).toBe("1.0.0");
    expect(data.mutating).toBe(false);
    expect(data.proactive).toBe("on-request");
    expect(data.tools).toEqual(["exec", "read", "write"]);
    expect(data.description.length).toBeGreaterThan(200);
    expect(data.description.length).toBeLessThanOrEqual(1024);
    for (const key of ["credentials", "env", "composes", "audience"]) expect(key in data).toBe(false);
  });

  test("the build skill is mutating, on request, and runs its script through exec", () => {
    const { data, error } = front(BUILD);
    expect(error).toBeUndefined();
    expect(data.name).toBe(BUILD);
    expect(data.version).toBe("1.0.0");
    expect(data.mutating).toBe(true);
    expect(data.proactive).toBe("on-request");
    expect(data.tools).toEqual(["exec", "read", "write"]);
    expect(data.description.length).toBeLessThanOrEqual(1024);
  });

  test("triggers are distinct within and across the two skills", () => {
    const all = [CRAFT, BUILD].flatMap((slug) => front(slug).data.triggers.map((t) => t.toLowerCase()));
    expect(all.length).toBeGreaterThanOrEqual(10);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("credentials and environment", () => {
  test("the build skill's credentials pass the strict parser and are all optional with a named fallback", () => {
    const { data } = front(BUILD);
    const { credentials, problems } = parseCredentialRequirements(data.credentials, { skillEnv: [], strict: true });
    expect(problems).toEqual([]);
    expect(credentials.map((c) => [c.provider, c.kind, c.optional, c.via, c.env_fallback])).toEqual([
      ["google_drive", "oauth2", true, "direct", "GOOGLE_DRIVE_ACCESS_TOKEN"],
      ["anthropic", "api_key", true, "direct", "ANTHROPIC_API_KEY"],
      ["openai", "api_key", true, "direct", "OPENAI_API_KEY"],
    ]);
    expect(credentials[0].scopes).toEqual(["drive.file"]);
    expect(credentials[0].mutating).toBe(true);
  });

  test("no code in either skill reads the environment, so neither declares env", () => {
    for (const slug of [CRAFT, BUILD]) {
      expect("env" in front(slug).data).toBe(false);
      for (const file of filesUnder(skillPath(slug))) {
        const rel = path.relative(REPO, file).split(path.sep).join("/");
        expect(envReads(rel, fs.readFileSync(file, "utf8"))).toEqual([]);
      }
    }
    expect(read(BUILD, "scripts", "native-slides.mjs")).not.toMatch(/process\.env|from "node:(?:child_process|net|http|https)"/);
  });
});

describe("composition", () => {
  test("the build skill requires the craft skill's sections 2 to 5 and names it in Composed Skills", () => {
    const { data, body } = front(BUILD);
    const craft = data.composes.find((c) => c.skill === CRAFT);
    expect(craft).toEqual({ skill: CRAFT, mode: "required", sections: ["2", "3", "4", "5"], role: "Assertion-Evidence copy, Tufte chart rules, typography floors, and QA" });
    expect(data.composes.find((c) => c.skill === "visual-design-eval")?.mode).toBe("optional");
    const headings = extractHeadings(front(CRAFT).body);
    for (const anchor of craft.sections) expect([anchor, matchesSectionAnchor(anchor, headings)]).toEqual([anchor, true]);
    expect(body).toMatch(/^## Composed Skills$/m);
  });

  test("the compose graph has no findings once both skills sit in the documents set", () => {
    const sets = structuredClone(JSON.parse(fs.readFileSync(path.join(REPO, "sets.json"), "utf8")).sets);
    const brainModes = structuredClone(JSON.parse(fs.readFileSync(path.join(REPO, "brain-modes.json"), "utf8")).skills);
    for (const slug of [CRAFT, BUILD]) {
      const listed = Object.values(sets).some((s) => s.skills.includes(slug));
      if (!listed) sets.documents.skills.push(slug);
      brainModes[slug] ??= { brain_mode: "none" };
      expect(brainModes[slug].brain_mode).toBe("none");
      expect(sets.default.skills).not.toContain(slug);
    }
    const skills = fs.readdirSync(path.join(REPO, "skills"))
      .filter((slug) => fs.existsSync(skillPath(slug, "SKILL.md")))
      .map((slug) => ({ slug, path: "skills/" + slug + "/SKILL.md", text: read(slug, "SKILL.md") }));
    const res = validateComposeGraph(skills, { aliasMode: "error", sets, brainModes });
    const ours = res.findings.filter((f) => f.skill === CRAFT || f.skill === BUILD || f.child === CRAFT || f.child === BUILD);
    expect(ours).toEqual([]);
  });
});

describe("the type-floor table in the craft skill", () => {
  const rows = () => front(CRAFT).body.split("\n")
    .filter((line) => /^\| [A-Z][^|]+\| \d+ \|/.test(line))
    .map((line) => line.split("|").slice(1, -1).map((c) => c.trim()));

  test("every pixel floor is the point floor divided by the canvas scale, rounded up", () => {
    const table = rows();
    expect(table.length).toBe(8);
    const up = (pt, scale) => Math.ceil(pt / scale - 1e-9) + " px";
    for (const [role, floor, , render, html, cutout] of table) {
      const pt = Number(floor);
      expect([role, render]).toEqual([role, up(pt, 720 / 1200)]);
      expect([role, html]).toEqual([role, up(pt, 720 / 1920)]);
      if (role === "Slide title") expect(cutout).toBe("native text");
      else expect([role, cutout]).toEqual([role, up(pt, 648 / 1798)]);
    }
  });

  test("the build script's floors are the table's floors", () => {
    const byRole = Object.fromEntries(rows().map(([role, floor]) => [role, Number(floor)]));
    expect(FLOORS_PT).toEqual({
      title: byRole["Slide title"],
      kpi: byRole["Hero number on a KPI card"],
      body: byRole["Body and callouts, one column"],
      "body-2col": byRole["Body in two cards or two columns"],
      "body-dense": byRole["Body in three or more dense cards"],
      "card-title": byRole["Card titles and section headers"],
      label: byRole["Chart, bar and table labels"],
      caption: byRole["Kickers, badges, footers and source lines"],
    });
  });

  test("the critic's pixel thresholds match the table's 1200 px column", () => {
    const body = front(CRAFT).body;
    const block = body.slice(body.indexOf("> Hard-fail rules."), body.indexOf("Then score each slide"));
    const flat = block.replace(/\n>\s*/g, " ");
    expect(flat).toContain("one-column body text under 30 px");
    expect(flat).toContain("any other body text or any chart, bar or table label under 24 px");
    expect(FLOORS_PT.body / PT_PER_PX).toBe(30);
    expect(flat).toContain("any kicker, badge, footer or source line under 19 px");
    expect(flat).toContain("within 48 px");
    expect(flat).toContain("gap of more than 45 px");
    expect(Math.ceil(FLOORS_PT["body-dense"] / PT_PER_PX)).toBe(24);
    expect(Math.ceil(FLOORS_PT.label / PT_PER_PX)).toBe(24);
    expect(Math.ceil(FLOORS_PT.caption / PT_PER_PX)).toBe(19);
    expect(27 / PT_PER_PX).toBe(45);
    expect(Math.round(29 / PT_PER_PX)).toBe(48);
    expect(body).toContain("`pdftoppm -png -r 120`");
    expect(120 * 10).toBe(CANVAS_PX.w);
    expect(120 * 5.625).toBe(CANVAS_PX.h);
  });
});

describe("page geometry", () => {
  test("the page is Google Slides' 16:9 page, never PowerPoint widescreen", () => {
    expect(CANVAS_PT).toEqual({ w: 720, h: 405 });
    expect(CANVAS_PX).toEqual({ w: 1200, h: 675 });
    expect(EMU_PER_PT).toBe(12700);
    expect(CANVAS_EMU).toEqual({ w: 9144000, h: 5143500 });
    expect(CANVAS_EMU.w).toBe(10 * 914400);
    expect(CANVAS_EMU.h).toBe(5.625 * 914400);
    expect(CANVAS_PX.w * PT_PER_PX).toBe(CANVAS_PT.w);
    expect(CANVAS_PX.h * PT_PER_PX).toBe(CANVAS_PT.h);
  });

  test("pixels and points convert to whole EMU", () => {
    expect(toEmu(1, "px")).toBe(7620);
    expect(toEmu(1, "pt")).toBe(12700);
    expect(toPt(60, "px")).toBe(DEFAULT_MARGIN_PT);
    expect(DEFAULT_MARGIN_PT / CANVAS_PT.w).toBe(0.05);
    expect(TOP_MARGIN_PT / CANVAS_PT.h).toBe(0.05);
    expect(toEmu(60, "px")).toBe(457200);
    expect(toEmu(1200 - 60, "px")).toBe(684 * 12700);
    expect(toEmu(1080, "px")).toBe(648 * 12700);
    expect(toEmu(1200, "px")).toBe(CANVAS_EMU.w);
    expect(toEmu(675, "px")).toBe(CANVAS_EMU.h);
  });

  test("the numbers in the build skill's unit table are the script's numbers", () => {
    const body = front(BUILD).body;
    for (const fact of ["720 x 405 pt = 9,144,000 x 5,143,500 EMU", "12,700 EMU", "0.6 pt = 7,620 EMU", "60 px each (5% of the width) = 36 pt = 457,200 EMU", "1080 px = 648 pt, from x = 36 pt to x = 684 pt", "5% of the height = 20.25 pt (33.75 px)", "960 x 540 pt", "`pdftoppm -png -r 120 staging.pdf slide`"]) expect(body).toContain(fact);
    expect(body).not.toMatch(/-r 150/);
    expect(front(CRAFT).body).not.toMatch(/-r 150/);
    expect(front(CRAFT).body).toContain("across a 648 pt content rail");
  });
});

describe("building the .pptx", () => {
  test("the example layout is clean and builds a deck on the right page", () => {
    const layout = example();
    expect(checkLayout(layout)).toEqual({ ok: true, findings: [] });
    const parts = unzipStored(buildPptx(layout));
    expect([...parts.keys()]).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "ppt/presentation.xml",
      "ppt/_rels/presentation.xml.rels",
      "ppt/slideMasters/slideMaster1.xml",
      "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      "ppt/slideLayouts/slideLayout1.xml",
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      "ppt/theme/theme1.xml",
      "ppt/slides/slide1.xml",
      "ppt/slides/_rels/slide1.xml.rels",
      "ppt/slides/slide2.xml",
      "ppt/slides/_rels/slide2.xml.rels",
    ]);
    expect(parts.get("[Content_Types].xml")).toContain('PartName="/ppt/slides/slide2.xml"');
    expect(parts.get("ppt/_rels/presentation.xml.rels")).toContain('Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"');
    expect(parts.get("ppt/presentation.xml")).toContain('<p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId4"/>');
    expect(parts.get("ppt/presentation.xml")).toContain('<p:sldSz cx="9144000" cy="5143500" type="screen16x9"/>');
    expect(parts.get("ppt/presentation.xml")).not.toContain("12192000");
    const slide = parts.get("ppt/slides/slide1.xml");
    expect(slide).toContain('<a:off x="457200" y="365760"/><a:ext cx="8229600" cy="457200"/>');
    expect(slide).toContain('sz="2760" b="1"');
    expect(slide).toContain('txBox="1"');
    expect(slide).toContain('lIns="0" tIns="0" rIns="0" bIns="0"');
    expect(slide).toContain('prst="roundRect"');
    expect(slide).toContain("<p:cxnSp>");
    expect(slide).toContain("<a:t>New accounts file 38% fewer support tickets</a:t>");
    const table = parts.get("ppt/slides/slide2.xml");
    expect(table).toContain("<a:tbl>");
    expect(table).toContain('<a:gridCol w="3200400"/><a:gridCol w="1676400"/><a:gridCol w="1676400"/><a:gridCol w="1676400"/>');
    expect(table).toContain('<a:pPr algn="r"/>');
    expect(table.match(/<a:tr /g).length).toBe(5);
    expect(table.match(/<a:lnB w="6350">/g).length).toBe(4);
    expect(table.match(/<a:lnT w="6350">/g).length).toBe(4);
    expect(table).toContain('<a:tcPr marL="0" ');
    for (const [name, xml] of parts) {
      expect(xml.startsWith("<?xml")).toBe(true);
      expect([name, xml.includes("undefined") || xml.includes("NaN") || xml.includes("<p:pic>")]).toEqual([name, false]);
    }
  });

  test("the same layout gives the same bytes, and text is escaped", () => {
    const layout = example();
    expect(buildPptx(layout).equals(buildPptx(structuredClone(layout)))).toBe(true);
    layout.slides[0].elements[1].text = 'Costs < revenue & "margin" held' + String.fromCharCode(0xfffe, 0xd800, 0x0b);
    const slide = unzipStored(buildPptx(layout)).get("ppt/slides/slide1.xml");
    expect(slide).toContain("<a:t>Costs &lt; revenue &amp; &quot;margin&quot; held</a:t>");
  });

  test("a points layout places the same shapes as its pixel twin", () => {
    const px = { unit: "px", slides: [{ elements: [{ type: "text", role: "title", x: 60, y: 40, w: 1080, h: 60, size: 40, text: "Late orders fell by half" }] }] };
    const pt = { unit: "pt", slides: [{ elements: [{ type: "text", role: "title", x: 36, y: 24, w: 648, h: 36, size: 24, text: "Late orders fell by half" }] }] };
    expect(buildPptx(px).equals(buildPptx(pt))).toBe(true);
  });

  test("a diagonal line that rises to the right is flipped, not given a negative size", () => {
    const layout = { slides: [{ elements: [{ type: "line", x1: 100, y1: 300, x2: 400, y2: 200, color: "111111", width: 2 }] }] };
    const slide = unzipStored(buildPptx(layout)).get("ppt/slides/slide1.xml");
    expect(slide).toContain('<a:xfrm flipV="1"><a:off x="762000" y="1524000"/><a:ext cx="2286000" cy="762000"/></a:xfrm>');
  });
});

describe("the layout check refuses what the rules forbid", () => {
  const codes = (layout) => checkLayout(layout).findings.map((f) => f.code);
  const withElement = (el) => ({ unit: "px", slides: [{ elements: [el] }] });
  const text = (over) => ({ type: "text", role: "body", x: 60, y: 100, w: 600, h: 60, size: 30, text: "Churn fell 31% after the pricing change", ...over });

  test("type below the floor for its role, in pixels and in points", () => {
    expect(codes(withElement(text({})))).toEqual([]);
    expect(codes(withElement(text({ size: 29 })))).toEqual(["type/below-floor"]);
    expect(codes(withElement(text({ role: "title", size: 39 })))).toEqual(["type/below-floor"]);
    expect(codes(withElement(text({ role: "caption", size: 19 })))).toEqual([]);
    expect(codes(withElement(text({ role: "caption", size: 18 })))).toEqual(["type/below-floor"]);
    expect(codes(withElement(text({ role: "small", size: 30 })))).toEqual(["type/unknown-role"]);
    expect(codes({ unit: "pt", slides: [{ elements: [text({ x: 40, y: 60, w: 300, h: 40, size: 17.9 })] }] })).toEqual(["type/below-floor"]);
    const table = { type: "table", x: 60, y: 100, colWidths: [300, 300], rowHeight: 40, size: 23, rows: [["Plan", "Tickets"], ["Team", "1.7"]] };
    expect(codes(withElement(table))).toEqual(["type/below-floor"]);
    expect(codes(withElement({ ...table, size: 24 }))).toEqual([]);
  });

  test("elements off the page or across a margin", () => {
    expect(codes(withElement(text({ x: 900, w: 400 })))).toEqual(["canvas/out-of-bounds"]);
    expect(codes(withElement(text({ y: 640, h: 60 })))).toEqual(["canvas/out-of-bounds"]);
    expect(codes(withElement(text({ x: 57 })))).toEqual(["margin/outside-rail"]);
    expect(codes(withElement(text({ x: 600, w: 560 })))).toEqual(["margin/outside-rail"]);
    expect(codes(withElement(text({ y: 33 })))).toEqual(["margin/top"]);
    expect(codes(withElement(text({ y: 34 })))).toEqual([]);
    expect(codes(withElement(text({ w: 0 })))).toEqual(["schema/geometry"]);
    expect(codes(withElement({ type: "line", x1: 60, y1: 300, x2: 60, y2: 300, color: "111111", width: 1 }))).toEqual(["schema/geometry"]);
    expect(codes(withElement({ type: "line", x1: 60, y1: 300, x2: 1140, y2: 300, color: "111111", width: 1 }))).toEqual([]);
    expect(codes(withElement({ type: "rect", x: 0, y: 0, w: 1200, h: 10, fill: "D94E1F" }))).toEqual(["margin/outside-rail"]);
    expect(codes(withElement({ type: "rect", x: 0, y: 0, w: 1200, h: 10, fill: "D94E1F", bleed: true }))).toEqual([]);
    expect(codes({ unit: "px", margin: 30, slides: [{ elements: [text({ x: 40 })] }] })).toEqual([]);
  });

  test("copy that talks about the slide, placeholders and raw labels", () => {
    for (const bad of ["See speaker notes for the cost maths", "Detail is in the speaker\n notes", "Cost maths: see  speaker   notes", "This slide shows our Q3 numbers", "Margins held\nAs requested, the updated chart", "Per your feedback we cut two bullets", "Lorem ipsum dolor sit amet", "Click to add title", "Revenue TBD", "Hello {{name}}", "net_revenue_usd by region", "Churn by Account_ID", "SELECT plan, seats FROM accounts"]) {
      expect([bad, copyHit(bad) !== null]).toEqual([bad, true]);
      expect(codes(withElement(text({ text: bad })))).toEqual(["copy/meta"]);
    }
    for (const good of ["Churn fell 31% after the pricing change", "Net IRR 18% est. interim, not audited", "Select customers moved from annual to monthly plans", "Notes from 40 customer calls point to setup time", "4 min median time to first report", "See notes 4 to 6 in the accounts", "Users see the notes they pinned", "Orders ship as requested in 9 of 10 cases", "One click to add teammates", "Builds for x86_64 are 30% faster", "SELECT HIGHLIGHTS FROM Q3"]) {
      expect([good, copyHit(good)]).toEqual([good, null]);
    }
    expect(META_RE.test("see the speaker notes")).toBe(true);
    expect(RAW_LABEL_RE.test("NET_REVENUE_USD")).toBe(true);
    expect(copyHit("Select a plan from the list")).toBeNull();
    expect(copyHit("growth in net_revenue_2026")).toBe("net_revenue_2026");
    const started = performance.now();
    expect(copyHit("a_" + "b1".repeat(400) + "_" + "7".repeat(400) + "!")).not.toBeNull();
    expect(copyHit("x" + "_1".repeat(2000) + " and " + "a1".repeat(2000) + "_")).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(codes(withElement(text({ text: "  " })))).toEqual(["copy/empty"]);
  });

  test("two titles, bad colours, invisible shapes and broken tables", () => {
    const two = { slides: [{ elements: [text({ role: "title", size: 40 }), text({ role: "title", size: 40, y: 200 })] }] };
    expect(codes(two)).toEqual(["copy/two-titles"]);
    expect(codes(withElement(text({ color: "#111111" })))).toEqual(["color/invalid"]);
    expect(codes(withElement(text({ color: 111111 })))).toEqual(["color/invalid"]);
    expect(codes(withElement(text({ font: 7 })))).toEqual(["schema/font"]);
    expect(codes(withElement(text({ align: "centre" })))).toEqual(["schema/align"]);
    expect(codes(withElement({ type: "rect", x: 60, y: 100, w: 100, h: 100 }))).toEqual(["schema/shape"]);
    expect(codes(withElement({ type: "rect", x: 60, y: 100, w: 100, h: 100, line: { width: 2 } }))).toEqual(["schema/line"]);
    expect(codes(withElement({ type: "rect", x: 60, y: 100, w: 100, h: 100, fill: 123456 }))).toEqual(["color/invalid"]);
    expect(codes(withElement({ type: "rect", x: 60, y: 100, w: 100, h: 100, line: { width: 2, color: "111111" } }))).toEqual([]);
    expect(codes(withElement({ type: "table", x: 60, y: 100, colWidths: [300, 300], rowHeight: 40, size: 24, rows: [["Plan"]] }))).toEqual(["schema/table"]);
    expect(codes(withElement({ type: "table", x: 60, y: 100, colWidths: [300, 300], rowHeight: 40, size: 24, rows: [["Plan", { text: "Tickets", align: "middle" }]] }))).toEqual(["schema/align"]);
    expect(codes(withElement({ type: "image", x: 60, y: 100, w: 100, h: 100 }))).toEqual(["schema/type"]);
    expect(codes({ unit: "em", slides: [{ elements: [text({})] }] })).toEqual(["schema/unit"]);
    expect(codes({ slides: [] })).toEqual(["schema/slides"]);
    expect(() => buildPptx(two)).toThrow(/nothing was written/);
  });
});

describe("the command line", () => {
  const run = (args) => {
    const out = [];
    const err = [];
    const code = main(args, { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  test("check and build exit 0 on the example and write the file atomically", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slides-intake-"));
    try {
      const layout = skillPath(BUILD, "examples", "two-slides.json");
      expect(run(["check", layout])).toMatchObject({ code: 0, err: "" });
      const target = path.join(dir, "nested", "staging.pptx");
      const built = run(["build", layout, target]);
      expect(built.code).toBe(0);
      expect(built.out).toContain("9144000 x 5143500 EMU");
      expect(fs.readFileSync(target).equals(buildPptx(example()))).toBe(true);
      expect(fs.readdirSync(path.dirname(target))).toEqual(["staging.pptx"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("build refuses to overwrite an existing .pptx without --force and replaces it with --force", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slides-intake-clobber-"));
    try {
      const layout = skillPath(BUILD, "examples", "two-slides.json");
      const target = path.join(dir, "existing.pptx");
      fs.writeFileSync(target, "SENTINEL-DO-NOT-CLOBBER");
      const refused = run(["build", layout, target]);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("--force");
      expect(fs.readFileSync(target, "utf8")).toBe("SENTINEL-DO-NOT-CLOBBER");

      const forced = run(["build", layout, target, "--force"]);
      expect(forced.code).toBe(0);
      expect(fs.readFileSync(target).equals(buildPptx(example()))).toBe(true);
      expect(run(["check", layout, "--force"]).code).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a finding exits 3 and writes nothing; bad usage and unreadable input exit 2", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slides-intake-"));
    try {
      const bad = example();
      bad.slides[0].elements[1].size = 20;
      const layout = path.join(dir, "bad.json");
      fs.writeFileSync(layout, JSON.stringify(bad));
      const target = path.join(dir, "out.pptx");
      const res = run(["build", layout, target]);
      expect(res.code).toBe(3);
      expect(res.err).toContain("type/below-floor");
      expect(res.err).toContain("nothing was written");
      expect(fs.existsSync(target)).toBe(false);
      expect(run(["check", layout]).code).toBe(3);
      expect(run([]).code).toBe(2);
      expect(run(["build", layout]).code).toBe(2);
      expect(run(["check", layout, target]).code).toBe(2);
      const before = fs.readFileSync(layout, "utf8");
      expect(run(["build", layout, layout]).code).toBe(2);
      expect(run(["build", layout, path.join(dir, "out.json")]).code).toBe(2);
      expect(fs.readFileSync(layout, "utf8")).toBe(before);
      expect(fs.readdirSync(dir)).toEqual(["bad.json"]);
      fs.writeFileSync(layout, "{ not json");
      expect(run(["check", layout]).code).toBe(2);
      expect(run(["check", path.join(dir, "missing.json")]).code).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("routing fixtures", () => {
  const catalog = new Set(fs.readdirSync(path.join(REPO, "skills")));
  for (const slug of [CRAFT, BUILD]) {
    test(slug + " has 20 well-formed rows split across both halves", () => {
      const rows = read(slug, "routing-eval.jsonl").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
      expect(rows.length).toBe(20);
      expect(rows.map((r) => r.id)).toEqual([...Array(10).keys()].map((i) => slug + "-d" + String(i + 1).padStart(2, "0")).concat([...Array(10).keys()].map((i) => slug + "-h" + String(i + 1).padStart(2, "0"))));
      expect(new Set(rows.map((r) => r.intent.toLowerCase())).size).toBe(20);
      for (const row of rows) {
        expect(Object.keys(row)).toEqual(["id", "intent", "expected_skill", "source", "half", "writer"]);
        expect(row.intent.trim().length).toBeGreaterThanOrEqual(20);
        expect(row.source).toBe("skill-text");
        expect(row.half).toBe(row.id.includes("-d") ? "dev" : "heldout");
        expect(typeof row.writer === "string" && /^[a-z]+\/[a-z0-9.-]+$/.test(row.writer)).toBe(true);
        if (row.expected_skill !== null) expect([row.id, catalog.has(row.expected_skill)]).toEqual([row.id, true]);
      }
      for (const half of ["dev", "heldout"]) {
        const part = rows.filter((r) => r.half === half);
        expect(part.filter((r) => r.expected_skill === slug).length).toBe(5);
        expect(part.filter((r) => r.expected_skill === null).length).toBeGreaterThanOrEqual(2);
        expect(part.filter((r) => r.expected_skill && r.expected_skill !== slug).length).toBeGreaterThanOrEqual(2);
      }
    });
  }
});

describe("nothing private or machine-specific ships", () => {
  const LEAKS = [
    ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
    ["uuid", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
    ["account selector in a link", /[?&]authuser=/i],
    ["browser profile id", /profile[_-]?id/i],
    ["absolute machine path", /(?:^|[\s"'`(])\/(?:data|home|Users|root|mnt|srv|var|opt)\//],
    ["calendar date", /\b20\d\d-[01]\d-[0-3]\d\b/],
    ["vendor model id", /\b(?:anthropic|openai|google|xai|meta|mistral)\/[a-z0-9][a-z0-9.-]+/i],
    ["tool namespace call", /\bMCP\.[a-z]/i],
    ["document id in a link", /docs\.google\.com\/presentation\/d\/[A-Za-z0-9_-]{20,}/],
  ];
  const scan = (text) => LEAKS.filter(([, re]) => re.test(text)).map(([name]) => name);

  test("the scanner fires on planted samples", () => {
    const at = "@";
    expect(scan("write to sam" + at + "example.com")).toEqual(["email address"]);
    expect(scan("profile " + ["0a1b2c3d", "0a1b", "4c3d", "8e9f", "0a1b2c3d4e5f"].join("-"))).toEqual(["uuid"]);
    expect(scan("open the deck with ?auth" + "user=1")).toEqual(["account selector in a link"]);
    expect(scan("see /da" + "ta/tmp/deck.pdf")).toEqual(["absolute machine path"]);
    expect(scan("proven 20" + "26-01-05")).toEqual(["calendar date"]);
    expect(scan("ask open" + "ai/some-model-1 to look")).toEqual(["vendor model id"]);
    expect(scan("Titles state a claim at 24 pt on a 720 x 405 pt page.")).toEqual([]);
  });

  test("no file in either skill carries one", () => {
    for (const slug of [CRAFT, BUILD]) {
      for (const file of filesUnder(skillPath(slug))) {
        const raw = fs.readFileSync(file, "utf8");
        const text = file.endsWith(".jsonl") ? raw.split("\n").filter((l) => l.trim()).map((l) => JSON.stringify({ ...JSON.parse(l), writer: undefined })).join("\n") : raw;
        expect([path.relative(REPO, file), scan(text)]).toEqual([path.relative(REPO, file), []]);
      }
    }
  });
});
