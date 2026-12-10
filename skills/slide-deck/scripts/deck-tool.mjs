#!/usr/bin/env node
// Builds a slide deck from a JSON description as a native .pptx or as one
// offline HTML file, and checks any deck (.pptx, .html or the description)
// for text that overflows, type that is too small, crowded slides, weak
// contrast, soft images, outside resources and a broken package.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { findBrowser, printPdf } from "../../../lib/browser.mjs";
import { auditSources, contrastRatio, estimateTextWidth, parseColor, scanHtml, wrapText } from "../../../lib/css-audit.mjs";
import { prepareLibreOfficeSandbox } from "../../../lib/libreoffice-safe.mjs";
import { OoxmlZipError, decodeXml, readZip, unescapeXml, validateOoxmlPackage } from "../../../lib/ooxml-zip.mjs";
import { EXIT_CODES, SkillError, runCli, runSubprocess, schemaError, withTempDir, writeFileAtomic } from "../../../lib/skill-cli.mjs";
import { CANVAS, KINDS, SKILL, familyOf, layoutDeck, paletteOf, validateSpec } from "./deck-layout.mjs";
import { writeHtml, writePptx } from "./deck-write.mjs";

const HERE = import.meta.dirname;
export const LINT_VERSION = "2026-12-08";
const USAGE = [
  "usage: deck-tool.mjs build <deck.json> <out.pptx> [--assets-root <dir>] [--allow-findings] [--force] [--json]",
  "       deck-tool.mjs html  <deck.json> <out.html> [--assets-root <dir>] [--allow-findings] [--force] [--json]",
  "       deck-tool.mjs check <deck.pptx|deck.html|deck.json> [--fail-on high|medium|low|none] [--disable <rule,...>] [--config <json>] [--json]",
  "       deck-tool.mjs render <deck.pptx|deck.html> <out-dir> [--force] [--no-sandbox] [--json]",
  "       deck-tool.mjs kinds [--json]",
  "       deck-tool.mjs --selftest [--json]",
].join("\n");
const RANK = { low: 1, medium: 2, high: 3 };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DECK_BYTES = 64 * 1024 * 1024;

export const DEFAULT_CONFIG = Object.freeze({ maxWords: 80, maxBullets: 6, maxBulletWords: 28, maxTitleLines: 2, minBodyPt: 16, minSmallPt: 10, contrastNormal: 4.5, contrastLarge: 3, minImageDpi: 96, maxTableRows: 10, maxTableCols: 6 });
const R = (id, severity, title, fix) => Object.freeze({ id, severity, title, fix });
export const RULES = Object.freeze([
  R("deck/text-overflow", "high", "Text does not fit its box", "Cut words, split the slide in two, or move detail to the speaker notes."),
  R("deck/off-slide", "high", "Content runs off the slide", "Move or resize it inside the slide edges."),
  R("deck/font-floor", "high", "Type below the smallest readable size", "Raise it; if it will not fit, there is too much on the slide."),
  R("deck/body-small", "medium", "Body text smaller than the room can read", "Use 16pt or larger for body text; cut words to make room."),
  R("deck/density-words", "medium", "Too many words on one slide", "Keep the line the audience must read; put the rest in the notes or on another slide."),
  R("deck/too-many-bullets", "medium", "Too many points in one list", "Group them under two or three headings, or split the slide."),
  R("deck/long-bullet", "low", "A point that reads as a paragraph", "Cut it to one line of thought; say the rest aloud."),
  R("deck/title-missing", "medium", "Slide without a heading", "Give the slide a heading that states its point."),
  R("deck/title-long", "medium", "Heading longer than two lines", "Shorten the heading to one claim."),
  R("deck/contrast", "high", "Text contrast below WCAG AA", "Darken or lighten the text until it reaches 4.5:1 (3:1 for large type)."),
  R("deck/image-soft", "medium", "Image too small for the size it is shown at", "Use a larger image, or show it smaller."),
  R("deck/image-no-alt", "low", "Image without a description", "Add alt text that says what the picture shows."),
  R("deck/table-large", "medium", "Table too large to read on a slide", "Show the few rows that make the point; link or hand out the full table."),
  R("deck/empty-slide", "medium", "Slide with nothing on it", "Remove it, or add its content."),
  R("deck/external-url", "high", "The HTML file loads something from outside itself", "Embed the asset in the file; an offline deck must not need the network."),
  R("deck/ooxml-invalid", "high", "The .pptx package is damaged or incomplete", "Rebuild the file; do not hand-edit the package."),
]);
const RULE = new Map(RULES.map((r) => [r.id, r]));

const deckError = (reason, message, fix, extra = {}) => new SkillError("GSKILLS_DECK_" + reason, message, { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix, ...extra });

// ---------------------------------------------------------------- images

function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return { ext: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { ext: "jpeg", width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

// Reads every image the description names. A path must stay inside the folder
// of the description (or --assets-root), must not be or pass through a
// symbolic link, and must be a PNG or JPEG of 10 MiB or less.
export function loadImages(spec, baseDir, assetsRoot) {
  const root = realpathSync(resolve(assetsRoot ?? baseDir));
  const out = new Map();
  spec.slides.forEach((s, i) => {
    if (s.kind !== "image" || out.has(s.image)) return;
    const refuse = (why) => deckError("ASSET_REFUSED", "Slide " + (i + 1) + " image refused: " + why, "Use a PNG or JPEG of 10 MiB or less inside " + root + ", named by a relative path with no symbolic links.", { context: { slide: i + 1, image: s.image } });
    if (/^[a-z][a-z0-9+.-]*:/i.test(s.image) || s.image.startsWith("//")) throw refuse("a URL is not a local file");
    const abs = resolve(root, s.image);
    if (abs !== root && !abs.startsWith(root + sep)) throw refuse("the path leaves the assets folder");
    let st;
    try { st = lstatSync(abs); } catch { throw refuse("no such file: " + s.image); }
    if (st.isSymbolicLink() || !st.isFile()) throw refuse("not a regular file");
    const real = realpathSync(abs);
    if (real !== abs && !real.startsWith(root + sep)) throw refuse("the path passes through a symbolic link");
    if (st.size > MAX_IMAGE_BYTES) throw refuse("larger than 10 MiB");
    const data = readFileSync(abs);
    const size = imageSize(data);
    if (!size || !size.width || !size.height) throw refuse("not a PNG or JPEG");
    out.set(s.image, { data, ...size });
  });
  return out;
}

// ------------------------------------------------------------------ lint

const words = (t) => (String(t).trim().match(/\S+/g) ?? []).length;

// Turns a laid-out deck into the plain shape the linter reads.
export function lintShape(model) {
  return {
    canvas: model.canvas,
    slides: model.slides.map((s) => {
      const pal = paletteOf(model, s);
      return { index: s.index, bg: pal.bg, elements: s.elements.map((el) => (el.kind !== "text" ? { ...el } : { kind: "text", role: el.role, x: el.x, y: el.y, w: el.w, h: el.h, textH: el.textH, textW: el.textW, footer: Boolean(el.field) || el.y >= CANVAS.h - 48, paras: el.paras.map((p) => ({ text: p.text, size: p.size, lh: p.lh, before: p.before, indent: p.indent, bullet: Boolean(p.bullet), bold: p.bold, hex: pal[p.color], lines: p.lines, family: p.font === "heading" ? model.theme.headingFamily : model.theme.bodyFamily })) })) };
    }),
  };
}

export function lintDeck(shape, { config = {}, disable = [] } = {}) {
  const T = { ...DEFAULT_CONFIG };
  const unknown = [];
  for (const [k, v] of Object.entries(config ?? {})) { if (k === "disable") continue; if (Object.hasOwn(DEFAULT_CONFIG, k) && typeof v === "number" && Number.isFinite(v)) T[k] = v; else unknown.push(k); }
  const off = new Set([...(config?.disable ?? []), ...disable]);
  const findings = [];
  const add = (id, slide, message, evidence = {}, severity) => { if (!off.has(id)) findings.push({ rule_id: id, severity: severity ?? RULE.get(id).severity, slide, message, fix: RULE.get(id).fix, ...(Object.keys(evidence).length ? { evidence } : {}) }); };
  const clip = (s, n = 48) => (s.length > n ? s.slice(0, n - 1) + "\u2026" : s);
  let measured = 0, unmeasured = 0;
  const W = shape.canvas.w, H = shape.canvas.h;
  const perSlide = [];
  for (const s of shape.slides) {
    if (s.unread) continue;
    let count = 0, topBullets = 0, hasTitle = false, content = false, titleLines = 0, titleText = "", hasBody = false;
    const bg = s.bg ? parseColor(s.bg) : null;
    for (const el of s.elements) {
      if (el.kind === "image") {
        content = true; hasBody = true;
        if (el.x < -0.5 || el.y < -0.5 || el.x + el.w > W + 0.5 || el.y + el.h > H + 0.5) add("deck/off-slide", s.index, "An image runs off the slide.", { box: { x: el.x, y: el.y, w: el.w, h: el.h } });
        if (el.px) { const dpi = Math.min(el.px.w / (el.w / 72), el.px.h / (el.h / 72)); if (dpi < T.minImageDpi) add("deck/image-soft", s.index, "The image is " + el.px.w + "\u00d7" + el.px.h + " pixels, " + Math.round(dpi) + " per inch at the size it is shown.", { dpi: Math.round(dpi) }); }
        if (!el.alt) add("deck/image-no-alt", s.index, "The image has no alt text.");
        continue;
      }
      if (el.kind === "table") {
        content = true; hasBody = true;
        count += [...el.columns, ...el.rows.flat()].reduce((a, c) => a + words(c), 0);
        if (el.rows.length > T.maxTableRows || el.columns.length > T.maxTableCols) add("deck/table-large", s.index, "The table has " + el.rows.length + " rows and " + el.columns.length + " columns.", { rows: el.rows.length, columns: el.columns.length });
        if (el.room !== undefined && el.h > el.room + 0.5) add("deck/text-overflow", s.index, "The table is " + Math.round(el.h) + "pt tall in " + Math.round(el.room) + "pt of space.", { height: Math.round(el.h), room: Math.round(el.room) });
        if (el.size !== undefined && el.size < T.minSmallPt) add("deck/font-floor", s.index, "Table text is " + el.size + "pt.", { pt: el.size });
        continue;
      }
      if (el.kind !== "text") continue;
      const text = el.paras.map((p) => p.text).join(" ").trim();
      if (!text) continue;
      let boxBullets = 0;
      const small = el.role === "small" || el.footer;
      if (el.role === "title" || el.role === "statement") hasTitle = true;
      if (!el.footer) { count += words(text); content = true; }
      const known = el.w != null && el.h != null && el.paras.every((p) => p.size);
      let textH = el.textH, textW = el.textW;
      if (known && textH === undefined) {
        textH = 0; textW = 0;
        el.paras.forEach((p, i) => {
          const opts = { family: p.family ?? "sans", weight: p.bold || p.heavy ? 700 : 400, letterSpacing: p.tracking ?? 0, breakLong: true };
          const lines = wrapText(p.caps ? p.text.toUpperCase() : p.text, (el.w - (p.indent ?? 0)) / 1.08, p.size, opts);
          p.lines = lines.length;
          textH += (i ? p.before ?? 0 : 0) + lines.length * (p.lh ?? p.size * 1.2);
          textW = Math.max(textW, ...lines.map((l) => estimateTextWidth(l, p.size, opts) * 1.08 + (p.indent ?? 0)));
        });
      }
      if (known) {
        measured++;
        if (textH > el.h + 1 || textW > el.w + 1) add("deck/text-overflow", s.index, "\"" + clip(text) + "\" needs " + Math.round(textH) + "pt of height in a " + Math.round(el.h) + "pt box" + (textW > el.w + 1 ? " and is wider than the box" : "") + ".", { text: clip(text), needs: Math.round(textH), box: Math.round(el.h) });
        if (el.x < -0.5 || el.y < -0.5 || el.x + el.w > W + 0.5 || el.y + Math.max(el.h, textH) > H + 0.5) add("deck/off-slide", s.index, "\"" + clip(text) + "\" runs off the slide.", { text: clip(text) });
      } else unmeasured++;
      el.paras.forEach((p) => {
        if (!p.text.trim()) return;
        if (p.bullet && (p.indent ?? 0) <= 30) { boxBullets++; if (words(p.text) > T.maxBulletWords || (p.lines ?? 0) > 3) add("deck/long-bullet", s.index, "\"" + clip(p.text) + "\" runs to " + words(p.text) + " words.", { words: words(p.text) }); }
        const floorPt = p.minSize ?? p.size;
        if (floorPt) {
          if (floorPt < T.minSmallPt) add("deck/font-floor", s.index, "\"" + clip(p.text) + "\" is set at " + floorPt + "pt; the floor is " + T.minSmallPt + "pt.", { pt: floorPt });
          else if (!small && el.role === "body" && (p.indent ?? 0) <= 30 && floorPt < T.minBodyPt) add("deck/body-small", s.index, "\"" + clip(p.text) + "\" is set at " + floorPt + "pt; body text needs " + T.minBodyPt + "pt.", { pt: floorPt });
        }
        const fg = p.hex ? parseColor(p.hex) : null;
        if (fg && bg) { const ratio = contrastRatio(fg, bg), need = p.size >= 24 || (p.size >= 18.66 && p.bold) ? T.contrastLarge : T.contrastNormal; if (ratio < need) add("deck/contrast", s.index, "\"" + clip(p.text) + "\" is " + p.hex + " on " + s.bg + ": " + ratio.toFixed(2) + ":1, needs " + need + ":1.", { ratio: Number(ratio.toFixed(2)) }); }
      });
      topBullets = Math.max(topBullets, boxBullets);
      if (el.role === "title" && !titleText) { titleLines = el.paras.reduce((a, p) => a + (p.lines ?? 1), 0); titleText = text; }
      if (el.role === "body" || el.role === "subtitle") hasBody = true;
    }
    // A slide that is only its heading (a statement, a divider) may run long.
    if (titleLines > T.maxTitleLines && hasBody) add("deck/title-long", s.index, "The heading runs to " + titleLines + " lines.", { text: clip(titleText) });
    if (!content) add("deck/empty-slide", s.index, "Slide " + s.index + " has no content.");
    else if (!hasTitle) add("deck/title-missing", s.index, "Slide " + s.index + " has no heading.");
    if (count > T.maxWords) add("deck/density-words", s.index, count + " words on the slide; the limit is " + T.maxWords + ".", { words: count });
    if (topBullets > T.maxBullets) add("deck/too-many-bullets", s.index, topBullets + " points in one list; the limit is " + T.maxBullets + ".", { bullets: topBullets });
    perSlide.push({ slide: s.index, words: count, bullets: topBullets });
  }
  return { findings, measured, unmeasured, perSlide, config: T, unknown };
}

function report(kind, file, findings, extra = {}) {
  findings.sort((a, b) => RANK[b.severity] - RANK[a.severity] || (a.slide ?? 0) - (b.slide ?? 0));
  const count = (s) => findings.filter((f) => f.severity === s).length;
  const summary = { high: count("high"), medium: count("medium"), low: count("low"), ...extra };
  // "clean" is only said of a deck whose every text box was measured.
  return { lint_version: LINT_VERSION, file, format: kind, verdict: summary.high ? "fail" : summary.medium || summary.low ? "warn" : summary.text_boxes_unmeasured ? "not_measured" : "clean", summary, findings };
}

export function formatReport(r) {
  const s = r.summary;
  const lines = [r.file + ": " + r.verdict + " (" + s.high + " high, " + s.medium + " medium, " + s.low + " low; " + (s.slides ?? 0) + " slides" + (s.text_boxes_unmeasured ? ", " + s.text_boxes_unmeasured + " text boxes not measured" : "") + ")"];
  for (const f of r.findings) lines.push("  " + f.severity.toUpperCase().padEnd(6) + " " + f.rule_id + (f.slide ? "  slide " + f.slide : "") + (f.line ? "  line " + f.line : "") + "\n         " + f.message + "\n         Fix: " + f.fix);
  if (s.layout === "stale") lines.push("  The file was edited after it was built, so its stored layout no longer matches the slides and was not used.");
  if (s.text_boxes_unmeasured) lines.push("  Not measured: " + s.text_boxes_unmeasured + " text boxes have no size in the file (it comes from the slide master or the browser), so overflow there was not checked. Render the deck and look.");
  return lines.join("\n") + "\n";
}

// ------------------------------------------------------------- .pptx read

const attrs = (tag) => Object.fromEntries([...String(tag).matchAll(/(?:^|[\s<])([\w:]+)="([^"]*)"/g)].map((m) => [m[1], unescapeXml(m[2])]));
const pt = (v) => Number(v) / 12700;
const MAX_PART_BYTES = 4 * 1024 * 1024;

// Yields each <name ...>...</name> element of the given names, left to right,
// in one forward pass; stops at the first element that is never closed.
function* blocks(xml, names) {
  const re = new RegExp("<(" + names.join("|") + ")(?=[\\s>/])", "g");
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const openEnd = xml.indexOf(">", m.index);
    if (openEnd < 0) return;
    const open = xml.slice(m.index, openEnd + 1);
    if (xml[openEnd - 1] === "/") { yield { name: m[1], open, inner: "" }; re.lastIndex = openEnd + 1; continue; }
    const close = "</" + m[1] + ">", end = xml.indexOf(close, openEnd);
    if (end < 0) return;
    yield { name: m[1], open, inner: xml.slice(openEnd + 1, end) };
    re.lastIndex = end + close.length;
  }
}
const first = (xml, name) => blocks(xml, [name]).next().value ?? null;
const textOf = (xml) => [...blocks(xml, ["a:t"])].map((t) => unescapeXml(t.inner)).join("");
const fillOf = (xml) => /<a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(first(xml ?? "", "p:bg")?.inner ?? "")?.[1] ?? null;

export function readPptx(buf) {
  const findings = [];
  const broken = (message, evidence = {}) => findings.push({ rule_id: "deck/ooxml-invalid", severity: "high", message, fix: RULE.get("deck/ooxml-invalid").fix, ...(Object.keys(evidence).length ? { evidence } : {}) });
  let zip;
  try { zip = readZip(buf); validateOoxmlPackage(zip); } catch (e) {
    if (!(e instanceof OoxmlZipError)) throw e;
    broken(e.code + ": " + e.message, { code: e.code });
    if (!zip) return { shape: { canvas: CANVAS, slides: [] }, findings };
  }
  const part = (name) => { const raw = zip.entries.get(name); return raw ? decodeXml(raw, name) : null; };
  const types = part("[Content_Types].xml") ?? "";
  const defaults = new Set([...types.matchAll(/<Default\b[^>]*>/g)].map((m) => (attrs(m[0]).Extension ?? "").toLowerCase()));
  const overrides = new Set([...types.matchAll(/<Override\b[^>]*>/g)].map((m) => attrs(m[0]).PartName));
  for (const name of zip.entries.keys()) if (name !== "[Content_Types].xml" && !overrides.has("/" + name) && !defaults.has((/\.([^./]+)$/.exec(name)?.[1] ?? "").toLowerCase())) broken("No content type is declared for " + name + ".", { part: name });
  const relsOf = (name) => { const dir = dirname(name), text = part(dir + "/_rels/" + name.slice(dir.length + 1) + ".rels") ?? ""; return new Map([...text.matchAll(/<Relationship\b[^>]*>/g)].map((m) => { const a = attrs(m[0]); const target = a.Target?.startsWith("/") ? a.Target.slice(1) : join(dir, a.Target ?? "").split(sep).join("/"); return [a.Id, { target, type: a.Type ?? "" }]; })); };
  const pres = part("ppt/presentation.xml");
  if (!pres) { broken("ppt/presentation.xml is missing."); return { shape: { canvas: CANVAS, slides: [] }, findings }; }
  const size = attrs(/<p:sldSz\b[^>]*>/.exec(pres)?.[0] ?? "");
  const canvas = size.cx && size.cy ? { w: pt(size.cx), h: pt(size.cy) } : CANVAS;
  const presRels = relsOf("ppt/presentation.xml");
  const ids = new Set();
  const masterBg = fillOf(part("ppt/slideMasters/slideMaster1.xml"));
  // The theme names the two faces that "+mj-lt" and "+mn-lt" stand for.
  const themeXml = part([...zip.entries.keys()].filter((n) => /^ppt\/theme\/theme\d+\.xml$/.test(n)).sort()[0] ?? "") ?? "";
  const themeFace = (tag) => attrs(/<a:latin\b[^>]*>/.exec(first(themeXml.slice(0, MAX_PART_BYTES), tag)?.inner ?? "")?.[0] ?? "").typeface ?? "";
  const fonts = { major: themeFace("a:majorFont"), minor: themeFace("a:minorFont") };
  const slides = [];
  for (const m of pres.matchAll(/<p:sldId\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (ids.has(a.id)) broken("Two slides share the id " + a.id + ".");
    ids.add(a.id);
    const target = presRels.get(a["r:id"])?.target;
    const xml = target ? part(target) : null;
    if (!xml) { broken("Slide " + (slides.length + 1) + " (" + (a["r:id"] ?? "no relationship") + ") has no part in the package."); continue; }
    if (xml.length > MAX_PART_BYTES) { broken("Slide " + (slides.length + 1) + " is larger than " + MAX_PART_BYTES + " bytes of markup and was not read.", { part: target }); slides.push({ index: slides.length + 1, bg: null, elements: [], unread: true }); continue; }
    const rel = relsOf(target);
    const bg = fillOf(xml) ?? masterBg;
    const elements = [];
    for (const sh of blocks(xml, ["p:sp", "p:pic", "p:graphicFrame"])) {
      const body = sh.open + sh.inner, kind = sh.name.slice(2);
      const xf = /<(?:a|p):xfrm\b[^>]*>\s*<a:off x="(-?\d+)" y="(-?\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(body);
      const box = xf ? { x: pt(xf[1]), y: pt(xf[2]), w: pt(xf[3]), h: pt(xf[4]) } : { x: null, y: null, w: null, h: null };
      if (kind === "pic") {
        const media = rel.get(attrs(/<a:blip\b[^>]*>/.exec(body)?.[0] ?? "")["r:embed"])?.target;
        const data = media ? zip.entries.get(media) : null;
        const px = data ? imageSize(data) : null;
        elements.push({ kind: "image", ...box, alt: attrs(/<p:cNvPr\b[^>]*>/.exec(body)?.[0] ?? "").descr ?? "", px: px ? { w: px.width, h: px.height } : null });
        continue;
      }
      if (kind === "graphicFrame") {
        if (!body.includes("<a:tbl>")) continue;
        const rows = [...blocks(body, ["a:tr"])].map((r) => [...blocks(r.inner, ["a:tc"])].map((c) => textOf(c.inner)));
        const sizes = [...body.matchAll(/\bsz="(\d+)"/g)].map((z) => Number(z[1]) / 100);
        elements.push({ kind: "table", ...box, columns: rows[0] ?? [], rows: rows.slice(1), size: sizes.length ? Math.min(...sizes.slice(rows[0]?.length ?? 0), 999) : undefined });
        continue;
      }
      const ph = /<p:ph\b[^>]*>/.exec(body);
      const pa = ph ? attrs(ph[0]) : null;
      const role = !pa ? "text" : /title/i.test(pa.type ?? "") && pa.type !== "subTitle" ? "title" : pa.type === "subTitle" ? "subtitle" : /sldNum|ftr|dt/.test(pa.type ?? "") ? "small" : "body";
      const bp = attrs(/<a:bodyPr\b[^>]*>/.exec(body)?.[0] ?? "");
      const ins = { l: pt(bp.lIns ?? 91440), r: pt(bp.rIns ?? 91440), t: pt(bp.tIns ?? 45720), b: pt(bp.bIns ?? 45720) };
      let footer = role === "small";
      const paras = [...blocks(body, ["a:p"])].map(({ inner }) => {
        const pPr = attrs(/<a:pPr\b[^>]*>/.exec(inner)?.[0] ?? "");
        let text = "", size = null, minSize = null, runs = 0, boldRuns = 0, color = null, caps = false, tracking = 0, face = null;
        for (const r of blocks(inner, ["a:r", "a:fld", "a:br"])) {
          if (r.name === "a:br") { text += " "; continue; }
          if (r.name === "a:fld" && /type="slidenum"/.test(r.open)) footer = true;
          const rp = first(r.inner, "a:rPr");
          const ra = attrs(rp?.open ?? "");
          const runText = textOf(r.inner);
          if (ra.sz) {
            const ptSz = Number(ra.sz) / 100;
            size = Math.max(size ?? 0, ptSz);
            if (runText.trim()) minSize = minSize === null ? ptSz : Math.min(minSize, ptSz);
          }
          runs++;
          if (ra.b === "1") boldRuns++;
          if (ra.cap === "all") caps = true;
          if (ra.spc) tracking = Math.max(tracking, Number(ra.spc) / 100 || 0);
          face ??= attrs(/<a:latin\b[^>]*>/.exec(rp?.inner ?? "")?.[0] ?? "").typeface ?? null;
          color ??= /<a:solidFill>\s*<a:srgbClr val="([0-9A-Fa-f]{6})"/.exec(rp?.inner ?? "")?.[1] ?? null;
          text += runText;
        }
        const ptsLh = /<a:lnSpc>\s*<a:spcPts val="(\d+)"/.exec(inner)?.[1], pctLh = /<a:lnSpc>\s*<a:spcPct val="(\d+)"/.exec(inner)?.[1];
        const lh = ptsLh ? Number(ptsLh) / 100 : size ? size * 1.2 * (pctLh ? Number(pctLh) / 100000 : 1) : null;
        return { text, size, minSize, lh, before: Number(/<a:spcBef>\s*<a:spcPts val="(\d+)"/.exec(inner)?.[1] ?? 0) / 100, indent: pt(pPr.marL ?? 0), bullet: /<a:bu(Char|AutoNum)\b/.test(inner) || (role === "body" && !inner.includes("<a:buNone") && !inner.includes("<a:pPr")), bold: runs > 0 && boldRuns === runs, heavy: boldRuns > 0, caps, tracking, family: familyOf(face === "+mj-lt" || (!face && role === "title") ? fonts.major : !face || face === "+mn-lt" ? fonts.minor : face), hex: color ? "#" + color.toLowerCase() : null };
      });
      if (!paras.some((p) => p.text.trim())) continue;
      const inner = box.w == null ? box : { x: box.x, y: box.y, w: box.w - ins.l - ins.r, h: box.h - ins.t - ins.b };
      elements.push({ kind: "text", role, ...inner, footer: footer || (inner.y != null && inner.y >= canvas.h * 0.9 && role !== "body"), paras });
    }
    slides.push({ index: slides.length + 1, bg: bg ? "#" + bg.toLowerCase() : null, elements });
  }
  if (!slides.length && !findings.length) broken("The presentation has no slides.");
  return { shape: { canvas, slides }, findings };
}

// -------------------------------------------------------------- HTML read

function checkHtmlText(text, opts) {
  const findings = [];
  const doc = scanHtml(text);
  const outside = (v) => /^\s*(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(v ?? "") && !/^\s*data:/i.test(v ?? "");
  const redactHost = (raw) => {
    const s = String(raw ?? "").trim();
    try {
      const u = new URL(s.startsWith("//") ? "https:" + s : s);
      return u.hostname || "an external host";
    } catch {
      return "an external host";
    }
  };
  for (const el of doc.elements) {
    const a = el.attrs;
    const refs = [];
    if (/^(script|img|iframe|embed|video|audio|source|track|input)$/.test(el.tag)) refs.push(a.src, a.poster, ...(a.srcset ?? "").split(",").map((p) => p.trim().split(/\s+/)[0]));
    if (el.tag === "link" && !/^(canonical|author|license|help|alternate|me)$/i.test(a.rel ?? "")) refs.push(a.href);
    if (el.tag === "object") refs.push(a.data);
    if (a.style) refs.push(...[...a.style.matchAll(/url\(\s*["']?([^)"']+)/g)].map((m) => m[1]));
    for (const ref of refs) if (outside(ref)) findings.push({ rule_id: "deck/external-url", severity: "high", line: el.line, message: "<" + el.tag + "> loads external resource from " + redactHost(ref) + ".", fix: RULE.get("deck/external-url").fix });
  }
  for (const s of doc.styles) for (const m of s.css.matchAll(/@import\s+(?:url\(\s*)?["']?([^"');\s]+)|url\(\s*["']?([^)"'\s]+)/g)) if (outside(m[1] ?? m[2])) findings.push({ rule_id: "deck/external-url", severity: "high", line: s.line, message: "The stylesheet loads external resource from " + redactHost(m[1] ?? m[2]) + ".", fix: RULE.get("deck/external-url").fix });
  // A deck this tool built carries its layout, so its boxes can be measured.
  // The layout is used only while it still matches the words on the slides.
  const sections = doc.elements.filter((e) => e.tag === "section");
  const owner = (el) => { for (let e = el; e; e = e.parentEl) if (e.tag === "section") return e; return null; };
  const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
  const plain = (t) => t.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (m, e) => (e[0] !== "#" ? NAMED[e.toLowerCase()] ?? m : String.fromCodePoint(Math.min(0x10ffff, e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))))));
  const shown = (sec) => doc.texts.filter((t) => owner(t.el) === sec && t.parent !== "aside").map((t) => ({ ...t, text: plain(t.text) }));
  const squash = (parts) => parts.join("").replace(/[\s*]/g, "");
  let shape = null, lint = null, layout = "none";
  const mark = '<script type="application/json" id="deck-model">', from = text.indexOf(mark), to = from < 0 ? -1 : text.indexOf("</script>", from);
  if (to > 0) {
    try {
      const model = JSON.parse(text.slice(from + mark.length, to));
      if (model.format === "gskills-deck-model") {
        const actualHash = createHash("sha256").update(text.slice(0, from) + "\0" + text.slice(to + "</script>".length)).digest("hex");
        const hashOk = typeof model.renderHash === "string" && model.renderHash === actualHash;
        const same = hashOk && model.slides.length === sections.length && model.slides.every((sl, i) => squash(sl.elements.flatMap((el) => (el.kind === "text" ? el.paras.map((p) => p.text) : el.kind === "table" ? [...el.columns, ...el.rows.flat()] : []))) === squash(shown(sections[i]).map((t) => t.text)));
        if (same) { shape = lintShape(model); lint = lintDeck(shape, opts); layout = "embedded"; } else layout = "stale";
      }
    } catch { shape = null; lint = null; layout = "unreadable"; }
  }
  if (!lint) {
    // One text box per list, one paragraph per list item, so a long list is counted as one list.
    const up = (el, tags) => { for (let e = el; e && e.tag !== "section"; e = e.parentEl) if (tags.includes(e.tag)) return e; return null; };
    const boxes = (sec) => {
      const out = [], lists = new Map(), items = new Map();
      for (const t of shown(sec)) {
        const li = up(t.el, ["li"]), list = li ? up(li.parentEl, ["ul", "ol"]) ?? li : null;
        if (!li) { out.push({ kind: "text", role: /^h[1-3]$/.test(t.parent) ? "title" : "body", x: null, y: null, w: null, h: null, paras: [{ text: t.text, size: null, bullet: false, indent: 0 }] }); continue; }
        if (!lists.has(list)) { lists.set(list, { kind: "text", role: "body", x: null, y: null, w: null, h: null, paras: [] }); out.push(lists.get(list)); }
        if (!items.has(li)) { items.set(li, { text: t.text, size: null, bullet: true, indent: 0 }); lists.get(list).paras.push(items.get(li)); } else items.get(li).text += " " + t.text;
      }
      return out;
    };
    shape = { canvas: CANVAS, slides: sections.map((sec, i) => ({ index: i + 1, bg: null, elements: boxes(sec) })) };
    lint = lintDeck(shape, opts);
  }
  const craft = auditSources([{ path: "deck.html", text, kind: "html" }], { disable: opts.disable });
  for (const f of craft.findings) if (RANK[f.severity] >= RANK.medium) findings.push({ rule_id: f.rule_id, severity: f.severity, line: f.line, message: f.message, fix: f.fix });
  return { shape, lint, layout, findings: [...findings, ...lint.findings] };
}

// --------------------------------------------------------------- commands

function readJson(path) {
  let raw;
  try { raw = readFileSync(resolve(path), "utf8"); } catch { throw deckError("NOT_FOUND", "No such file: " + path, "Pass the path of a deck description (.json). Run `deck-tool.mjs kinds` for the slide kinds."); }
  try { return JSON.parse(raw); } catch (e) { throw schemaError({ skill: SKILL, pointer: "/", expected: "valid JSON", received: e.message.slice(0, 80) }); }
}

function loadConfig(path) {
  if (!path) return {};
  try { const c = JSON.parse(readFileSync(resolve(path), "utf8")); if (c && typeof c === "object" && !Array.isArray(c)) return c; } catch { /* reported below */ }
  throw deckError("CONFIG_INVALID", "Cannot read a JSON object from the config file: " + path, "Pass --config a JSON file of limits, such as {\"maxWords\": 60}. --json output lists the limits under config.");
}

export function prepare(specPath, flags = {}) {
  const spec = validateSpec(readJson(specPath));
  const images = loadImages(spec, dirname(resolve(specPath)), flags["assets-root"]);
  const model = layoutDeck(spec, { images });
  return { spec, images, model };
}

function runBuild(kind, [specPath, outPath, ...rest], flags) {
  const ext = kind === "build" ? /\.pptx$/i : /\.html?$/i;
  if (!specPath || !outPath || rest.length || !ext.test(outPath)) throw deckError("USAGE", kind + " takes a deck description and an output file ending in " + (kind === "build" ? ".pptx" : ".html") + ".", USAGE);
  const { images, model } = prepare(specPath, flags);
  const lint = lintDeck(lintShape(model), { config: loadConfig(flags.config), disable: flags.disable });
  const rep = report(kind === "build" ? "pptx" : "html", outPath, lint.findings, { slides: model.slides.length });
  if (rep.summary.high && !flags["allow-findings"]) throw new SkillError("GSKILLS_DECK_BUILD_FAILED_LINT", "The deck was not written: " + rep.summary.high + " slide fault(s) must be fixed first.\n" + formatReport(rep).trimEnd(), { skill: SKILL, exitCode: EXIT_CODES.FINDINGS, fix: "Fix the slides named above in the description and build again. --allow-findings writes the file anyway.", context: { slides: [...new Set(rep.findings.filter((f) => f.severity === "high").map((f) => f.slide))].join(", "), rules: [...new Set(rep.findings.filter((f) => f.severity === "high").map((f) => f.rule_id))].join(", ") } });
  const bytes = kind === "build" ? writePptx(model, { images }) : writeHtml(model, { images });
  const byteLen = Buffer.isBuffer(bytes) ? bytes.length : Buffer.byteLength(bytes, "utf8");
  if (byteLen > MAX_DECK_BYTES) throw deckError("TOO_LARGE", "The built deck exceeds the 64 MiB limit (" + byteLen + " bytes).", "Resize or compress embedded images so the deck stays within 64 MiB.");
  const wrote = writeFileAtomic(resolve(outPath), bytes, { force: flags.force, skill: SKILL });
  const exitCode = rep.summary.high ? EXIT_CODES.FINDINGS : rep.findings.length ? EXIT_CODES.WARNINGS : EXIT_CODES.OK;
  return { data: { ok: !rep.summary.high, skill: SKILL, path: wrote.path, bytes: wrote.bytes, slides: model.slides.length, theme: model.theme.name, lint: rep, per_slide: lint.perSlide }, text: "Wrote " + wrote.path + " (" + model.slides.length + " slides, " + wrote.bytes + " bytes)\n" + formatReport(rep), exitCode };
}

export function checkFile(path, opts = {}) {
  let st;
  try { st = statSync(path); } catch { throw deckError("NOT_FOUND", "No such file: " + path, "Pass a .pptx, .html or .json deck that exists."); }
  if (!st.isFile() || st.size > MAX_DECK_BYTES) throw deckError("TOO_LARGE", "Not a file of 64 MiB or less: " + path, "Pass one deck file.");
  if (/\.pptx$/i.test(path)) {
    const { shape, findings } = readPptx(readFileSync(path));
    const lint = lintDeck(shape, opts);
    return { rep: report("pptx", path, [...findings, ...lint.findings], { slides: shape.slides.length, text_boxes_measured: lint.measured, text_boxes_unmeasured: lint.unmeasured }), lint };
  }
  if (/\.html?$/i.test(path)) {
    const r = checkHtmlText(readFileSync(path, "utf8"), opts);
    return { rep: report("html", path, r.findings, { slides: r.shape.slides.length, text_boxes_measured: r.lint.measured, text_boxes_unmeasured: r.lint.unmeasured, layout: r.layout }), lint: r.lint };
  }
  if (/\.json$/i.test(path)) {
    const { model } = prepare(path, opts.flags);
    const lint = lintDeck(lintShape(model), opts);
    return { rep: report("description", path, lint.findings, { slides: model.slides.length }), lint };
  }
  throw deckError("UNSUPPORTED_FILE", "check reads .pptx, .html and .json files: " + path, USAGE);
}

function runCheck([path, ...rest], flags) {
  if (!path || rest.length) throw deckError("USAGE", "check takes one deck file.", USAGE);
  const failOn = flags["fail-on"] ?? "high";
  if (!["high", "medium", "low", "none"].includes(failOn)) throw deckError("USAGE", "--fail-on takes high, medium, low or none.", USAGE);
  const { rep, lint } = checkFile(path, { config: loadConfig(flags.config), disable: flags.disable, flags });
  if (lint.unknown.length) throw deckError("CONFIG_INVALID", "Unknown config keys: " + lint.unknown.join(", "), "Use the limit names listed under config in --json output.");
  const hit = failOn !== "none" && rep.findings.some((f) => RANK[f.severity] >= RANK[failOn]);
  return { data: { ok: !hit, skill: SKILL, ...rep, fail_on: failOn, per_slide: lint.perSlide, config: lint.config }, text: formatReport(rep), exitCode: hit ? EXIT_CODES.FINDINGS : rep.verdict !== "clean" ? EXIT_CODES.WARNINGS : EXIT_CODES.OK };
}

const onPath = (names) => { for (const dir of (process.env.PATH || "").split(delimiter).filter(Boolean)) for (const n of names) if (existsSync(join(dir, n))) return join(dir, n); return null; };

const PPTX_MACRO_PART_RE = /(?:^|\/)(?:vbaProject\.bin|vbaData\.xml|.*\.bin)$/i;

function assertSafePptxForRender(file) {
  const st = statSync(file);
  if (!st.isFile() || st.size > MAX_DECK_BYTES) throw deckError("TOO_LARGE", "Refusing to render " + file + " (not a regular file or larger than 64 MiB).", "Pass one .pptx file under 64 MiB.");
  const buf = readFileSync(file);
  let zip, pkg;
  try {
    zip = readZip(buf, { validateXml: true });
    pkg = validateOoxmlPackage(zip, { allowExternalRels: true });
  } catch (e) {
    if (e instanceof OoxmlZipError) {
      throw deckError("UNSAFE_PACKAGE", "Refusing to render invalid or unsafe .pptx package (" + e.code + "): " + e.message, "Fix or rebuild the .pptx without invalid OOXML structure before rendering.", { ooxml_code: e.code });
    }
    throw e;
  }
  const externalRels = pkg.externalRels || [];
  if (externalRels.length > 0) {
    throw deckError("UNSAFE_PACKAGE", "Refusing to render .pptx with " + externalRels.length + " external relationship(s).", "Embed all media locally and remove external relationships before rendering.", {
      external_rels: externalRels.map((r) => ({ part: r.rels, id: r.id, type: r.type })),
    });
  }
  const ctRaw = zip.entries.get("[Content_Types].xml");
  const contentTypes = ctRaw ? decodeXml(ctRaw, "[Content_Types].xml") : "";
  const macroParts = zip.names.filter((n) => PPTX_MACRO_PART_RE.test(n));
  if (macroParts.length > 0 || /macroEnabled|vbaProject/i.test(contentTypes)) {
    throw deckError("UNSAFE_PACKAGE", "Refusing to render macro-enabled .pptx package.", "Remove macros and save as a clean macro-free .pptx before rendering.", {
      macro_parts: macroParts,
    });
  }
  return buf;
}

async function runRender([file, outDir, ...rest], flags) {
  if (!file || !outDir || rest.length || !/\.(pptx|html?)$/i.test(file)) throw deckError("USAGE", "render takes a .pptx or .html deck and an output folder.", USAGE);
  if (!existsSync(file)) throw deckError("NOT_FOUND", "No such file: " + file, "Pass a deck that exists.");
  const isPptx = /\.pptx$/i.test(file);
  const validatedPptx = isPptx ? assertSafePptxForRender(file) : null;
  const validatedHtml = !isPptx ? (() => {
    const rawHtml = readFileSync(resolve(file), "utf8");
    const extFindings = checkHtmlText(rawHtml, {}).findings.filter((f) => f.rule_id === "deck/external-url");
    if (extFindings.length) throw new SkillError("GSKILLS_DECK_UNSAFE_PACKAGE", "The HTML deck references external resources (" + extFindings.length + " found).", { skill: SKILL, exitCode: EXIT_CODES.USAGE, fix: "Remove external scripts, stylesheets, images, and network URLs so the HTML deck is self-contained." });
    return rawHtml;
  })() : null;
  const office = onPath(["soffice", "libreoffice"]), raster = onPath(["pdftoppm"]), browser = findBrowser();
  const missing = [];
  if (isPptx && !office) missing.push("LibreOffice (soffice) to turn the .pptx into a PDF");
  if (!isPptx && !browser) missing.push("Chrome, Chromium or Edge to print the HTML deck");
  if (!raster) missing.push("pdftoppm (poppler-utils) to turn PDF pages into PNG images");
  if (missing.length) throw new SkillError("GSKILLS_DECK_RENDER_UNAVAILABLE", "Cannot render on this machine. Missing: " + missing.join("; ") + ".", { skill: SKILL, exitCode: EXIT_CODES.UNAVAILABLE, fix: "Ask the user before installing anything. macOS: brew install --cask libreoffice && brew install poppler. Debian or Ubuntu: sudo apt-get install libreoffice-impress poppler-utils. Or open the deck and look at it by hand.", context: { missing } });
  const slideName = (n) => "slide-" + String(n).padStart(2, "0") + ".png";
  const canonicalSlideNumber = (name) => {
    const m = /^slide-(\d+)\.png$/.exec(name);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isInteger(n) && n >= 1 && name === slideName(n) ? n : null;
  };
  const isCanonicalSlideEntry = (dir, name) => {
    if (canonicalSlideNumber(name) === null) return false;
    try {
      const st = lstatSync(join(dir, name));
      return st.isFile() || st.isSymbolicLink();
    } catch { return false; }
  };
  const dest = resolve(outDir);
  if (existsSync(dest)) {
    const destSt = statSync(dest);
    if (!destSt.isDirectory()) throw deckError("DEST_EXISTS", "The output path is not a folder: " + dest, "Pass a folder path for rendered slide images.");
    if (readdirSync(dest).some((f) => isCanonicalSlideEntry(dest, f)) && !flags.force) throw deckError("DEST_EXISTS", "The folder already holds slide images: " + dest, "Pass --force to replace them, or name a new folder.");
  }
  const made = await withTempDir(async (tmp) => {
    const pdf = join(tmp, "deck.pdf");
    if (isPptx) {
      const sandbox = prepareLibreOfficeSandbox(tmp);
      const stagedInput = join(tmp, "input.pptx");
      writeFileSync(stagedInput, validatedPptx);
      const r = await runSubprocess(office, ["--headless", "--norestore", "--nolockcheck", "--nofirststartwizard", "-env:UserInstallation=" + sandbox.profileUrl, "--convert-to", "pdf", "--outdir", tmp, stagedInput], { cwd: tmp, env: sandbox.env, timeoutMs: 180000 });
      const produced = readdirSync(tmp).find((f) => f.endsWith(".pdf"));
      if (!r.ok || !produced) throw new SkillError("GSKILLS_DECK_RENDER_FAILED", "The office converter did not produce a PDF" + (r.timedOut ? " within 180 seconds." : "."), { skill: SKILL, exitCode: EXIT_CODES.RUNTIME, fix: "Open the .pptx by hand to see whether it opens; run `deck-tool.mjs check` on it.", retries_safe: 1 });
      renameSync(join(tmp, produced), pdf);
    } else {
      const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; font-src data:; style-src \'unsafe-inline\';">';
      const stagedHtml = join(tmp, "deck.html");
      const cleanHtml = validatedHtml.replace(/^\uFEFF/, "");
      const dt = /^\s*<!doctype\b[^>]*>/i.exec(cleanHtml);
      const withCsp = dt ? cleanHtml.slice(0, dt[0].length) + "\n" + csp + cleanHtml.slice(dt[0].length) : csp + "\n" + cleanHtml;
      writeFileSync(stagedHtml, withCsp, "utf8");
      const r = await printPdf(stagedHtml, pdf, { noSandbox: Boolean(flags["no-sandbox"]), timeoutMs: 120000, denyAll: true });
      if (!r.ok) throw new SkillError("GSKILLS_DECK_RENDER_FAILED", "The browser could not print the deck: " + r.error, { skill: SKILL, exitCode: EXIT_CODES.RUNTIME, fix: /sandbox/i.test(r.error ?? "") ? "Chrome's sandbox cannot start here (common in containers); run again with --no-sandbox." : "Open the HTML file in a browser by hand.", retries_safe: 1 });
    }
    const r = await runSubprocess(raster, ["-png", "-r", isPptx ? "110" : "96", pdf, join(tmp, "page")], { timeoutMs: 120000 });
    const pages = readdirSync(tmp).filter((f) => /^page-\d+\.png$/.test(f)).sort((a, b) => parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10));
    if (!r.ok || !pages.length) throw new SkillError("GSKILLS_DECK_RENDER_FAILED", "No page images were produced.", { skill: SKILL, exitCode: EXIT_CODES.RUNTIME, fix: "Check that pdftoppm runs on this machine.", retries_safe: 1 });
    mkdirSync(dest, { recursive: true });
    const outFiles = pages.map((p, i) => {
      const out = join(dest, slideName(i + 1));
      writeFileAtomic(out, readFileSync(join(tmp, p)), { force: Boolean(flags.force), skill: SKILL });
      return out;
    });
    if (flags.force) {
      for (const existing of readdirSync(dest)) {
        const pageNum = canonicalSlideNumber(existing);
        if (pageNum !== null && pageNum > pages.length) {
          const p = join(dest, existing);
          try {
            const st = lstatSync(p);
            if (st.isFile() || st.isSymbolicLink()) unlinkSync(p);
          } catch {}
        }
      }
    }
    return outFiles;
  });
  return { data: { ok: true, skill: SKILL, images: made, via: isPptx ? "office converter" : "browser print" }, text: "Wrote " + made.length + " slide images to " + dest + "\nLook at every one before you hand the deck over.\n" };
}

async function main({ flags, positionals }) {
  const [command, ...rest] = positionals;
  if (command === "build" || command === "html") return runBuild(command, rest, flags);
  if (command === "check") return runCheck(rest, flags);
  if (command === "render") return runRender(rest, flags);
  if (command === "kinds") return { data: { ok: true, skill: SKILL, kinds: KINDS, themes: ["paper", "ink", "plain"], rules: RULES.map((r) => ({ rule_id: r.id, severity: r.severity, title: r.title })) }, text: Object.entries(KINDS).map(([k, d]) => k.padEnd(12) + d).join("\n") + "\nDeck fields: title, author?, date?, footer?, theme? (paper, ink, plain), accent? (#rrggbb), fonts? {heading, body}, lang?, slides[].\nEvery slide also takes notes? (speaker notes) and kicker?. **bold** marks bold words.\n" };
  throw deckError("USAGE", command ? "Unknown command: " + command : "Name a command: build, html, check, render or kinds.", USAGE);
}

const hello = join(HERE, "..", "examples", "hello-deck.json");
const SELFTEST = [
  { name: "the example builds a clean .pptx that reads back whole", run: ({ tempDir }) => {
    const out = join(tempDir, "hello.pptx");
    const b = runBuild("build", [hello, out], { disable: [] });
    const c = checkFile(out);
    return b.exitCode === 0 && c.rep.verdict === "clean" && c.rep.summary.slides === b.data.slides && c.lint.unmeasured === 0 ? { detail: b.data.slides + " slides, " + b.data.bytes + " bytes" } : { ok: false, reason: "build exit " + b.exitCode + "; check " + c.rep.verdict + " " + JSON.stringify(c.rep.findings.slice(0, 3)) };
  } },
  { name: "the example builds a clean offline HTML deck", run: ({ tempDir }) => {
    const out = join(tempDir, "hello.html");
    const b = runBuild("html", [hello, out], { disable: [] });
    const text = readFileSync(out, "utf8");
    const c = checkFile(out);
    return b.exitCode === 0 && c.rep.verdict === "clean" && !/(src|href)="https?:/.test(text) ? { detail: text.length + " characters, no outside resource" } : { ok: false, reason: c.rep.verdict + " " + JSON.stringify(c.rep.findings.slice(0, 3)) };
  } },
  { name: "an overfull slide stops the build", run: ({ tempDir }) => {
    const spec = join(tempDir, "crowded.json");
    writeFileAtomic(spec, JSON.stringify({ slides: [{ kind: "bullets", title: "Too much", bullets: Array.from({ length: 12 }, (_, i) => "Point " + (i + 1) + " goes on at length about a matter that belongs in the notes and not on the slide at all, ever") }] }), { skill: SKILL });
    try { runBuild("build", [spec, join(tempDir, "crowded.pptx")], { disable: [] }); } catch (e) { return e.code === "GSKILLS_DECK_BUILD_FAILED_LINT" && !existsSync(join(tempDir, "crowded.pptx")) ? { detail: e.code } : { ok: false, reason: String(e.code) }; }
    return { ok: false, reason: "the crowded deck was written" };
  } },
  { name: "an image outside the assets folder is refused", run: ({ tempDir }) => {
    const spec = join(tempDir, "esc.json");
    writeFileAtomic(spec, JSON.stringify({ slides: [{ kind: "image", title: "Escape", image: "../outside.png", alt: "x" }] }), { skill: SKILL });
    try { prepare(spec); } catch (e) { return e.code === "GSKILLS_DECK_ASSET_REFUSED" ? { detail: e.code } : { ok: false, reason: String(e.code) }; }
    return { ok: false, reason: "accepted" };
  } },
  { name: "a damaged package is reported, not opened", run: () => {
    const r = readPptx(Buffer.from("PK\u0003\u0004 not a real archive"));
    return r.findings.some((f) => f.rule_id === "deck/ooxml-invalid") ? { detail: "deck/ooxml-invalid" } : { ok: false, reason: "no finding" };
  } },
  { name: "an existing file is not overwritten", run: ({ tempDir }) => {
    const out = join(tempDir, "twice.pptx");
    runBuild("build", [hello, out], { disable: [] });
    try { runBuild("build", [hello, out], { disable: [] }); } catch (e) { return e.code === "GSKILLS_DECK_DEST_EXISTS" ? { detail: e.code } : { ok: false, reason: String(e.code) }; }
    return { ok: false, reason: "overwrote" };
  } },
  { name: "render reports what is missing instead of passing", run: async ({ tempDir }) => {
    const out = join(tempDir, "r.html");
    runBuild("html", [hello, out], { disable: [] });
    if (!findBrowser() || !onPath(["pdftoppm"])) { try { await runRender([out, join(tempDir, "png")], {}); } catch (e) { return e.code === "GSKILLS_DECK_RENDER_UNAVAILABLE" ? { skipped: "host_binary_missing", reason: "no browser or pdftoppm; render exits 4" } : { ok: false, reason: String(e.code) }; } return { ok: false, reason: "render passed with tools missing" }; }
    return { skipped: "not_run", reason: "browser and pdftoppm are present; run `render` to use them" };
  } },
];

const invoked = (() => { try { return process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (invoked) process.exitCode = await runCli({ skill: SKILL, spec: { "assets-root": { type: "string" }, "allow-findings": { type: "boolean" }, "no-sandbox": { type: "boolean" } }, usage: USAGE, main, selftest: SELFTEST });
