#!/usr/bin/env node
// Checks a JSON slide layout and writes it as a small .pptx of native shapes on
// Google Slides' own 16:9 page (720 x 405 pt), so the deck stays editable after
// Google Drive converts it. Node built-ins only; the same layout always gives
// the same bytes.
import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EMU_PER_PT = 12700;
export const PT_PER_PX = 0.6;
export const CANVAS_PT = Object.freeze({ w: 720, h: 405 });
export const CANVAS_PX = Object.freeze({ w: 1200, h: 675 });
export const CANVAS_EMU = Object.freeze({ w: CANVAS_PT.w * EMU_PER_PT, h: CANVAS_PT.h * EMU_PER_PT });
// Side margins are 5% of the width (60 px on the audit canvas, half an inch);
// the top margin is 5% of the height. Both are floors in slide-craft-tufte.
export const DEFAULT_MARGIN_PT = 36;
export const TOP_MARGIN_PT = 20.25;

// Type floors in points by text role: the table in section 4 of slide-craft-tufte.
export const FLOORS_PT = Object.freeze({
  title: 24,
  kpi: 30,
  body: 18,
  "body-2col": 17,
  "body-dense": 14,
  "card-title": 16,
  label: 14,
  caption: 11,
});

// Audience-first copy: a slide face speaks to the audience, never about the
// making of the slide, and never shows a placeholder or a raw internal label.
// The check catches the obvious cases; the critics who read the render catch the rest.
export const META_RE = new RegExp(
  [
    "\\bspeaker notes\\b",
    "\\bthis slide (?:shows|is|was|will|covers)\\b",
    "\\bas you can see\\b",
    "^as (?:requested|discussed)\\b",
    "\\bper your (?:request|feedback|ask)\\b",
    "\\blorem ipsum\\b",
    "\\bclick to (?:add|edit) (?:a |the )?(?:title|subtitle|text|notes|master)\\b",
    "\\b(?:todo|tbd|fixme)\\b",
    "\\{\\{[^}]*\\}\\}",
  ].join("|"),
  "i",
);
// Raw labels: names joined by underscores (net_revenue_usd, Account_ID; x86_64
// passes because the part after its underscore has no letter) and SQL pasted
// with its keywords in capitals.
export const RAW_LABEL_RE = /\b[A-Za-z][A-Za-z0-9]*(?:_[0-9]*[A-Za-z][A-Za-z0-9]*)+(?:_[0-9]+)*\b|\bSELECT\s+(?:\*|[a-z_][\w.]*(?:\s*,\s*[a-z_][\w.]*)*)\s+FROM\s+[a-z_][\w.]*/;

// Returns the offending words, or null. Each paragraph is read on its own and
// then the text as a whole, with runs of white space collapsed.
export function copyHit(text) {
  for (const para of [...String(text).split("\n"), String(text)]) {
    const line = para.replace(/\s+/g, " ").trim();
    const hit = META_RE.exec(line) ?? RAW_LABEL_RE.exec(line);
    if (hit) return hit[0];
  }
  return null;
}

const SHAPES = new Set(["rect", "roundRect", "ellipse"]);
const ALIGN = { l: "l", left: "l", ctr: "ctr", center: "ctr", r: "r", right: "r" };
const ANCHOR = { t: "t", top: "t", ctr: "ctr", middle: "ctr", b: "b", bottom: "b" };
const isHex = (v) => typeof v === "string" && /^[0-9A-Fa-f]{6}$/.test(v);
const num = (v) => typeof v === "number" && Number.isFinite(v);

export function toPt(value, unit) {
  return unit === "px" ? value * PT_PER_PX : value;
}

export function toEmu(value, unit) {
  return Math.round(toPt(value, unit) * EMU_PER_PT);
}

function cellOf(cell) {
  return cell && typeof cell === "object" ? cell : { text: cell == null ? "" : String(cell) };
}

// Returns { ok, findings }. Every finding is an error: build refuses to write.
export function checkLayout(layout) {
  const findings = [];
  const add = (code, where, message) => findings.push({ code, where, message });
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) {
    add("schema/layout", "layout", "the layout must be a JSON object");
    return { ok: false, findings };
  }
  const unit = layout.unit ?? "px";
  if (unit !== "px" && unit !== "pt") add("schema/unit", "unit", 'unit must be "px" (1200 x 675 audit canvas) or "pt" (720 x 405 slide)');
  if (layout.font !== undefined && (typeof layout.font !== "string" || !layout.font.trim())) add("schema/font", "font", "font must be a font family name");
  const marginPt = layout.margin === undefined ? DEFAULT_MARGIN_PT : toPt(layout.margin, unit);
  if (!num(marginPt) || marginPt < 0 || marginPt > CANVAS_PT.w / 4) add("schema/margin", "margin", "margin must be a length between 0 and a quarter of the slide width");
  if (!Array.isArray(layout.slides) || layout.slides.length === 0) {
    add("schema/slides", "slides", "the layout needs at least one slide");
    return { ok: false, findings };
  }
  const eps = 0.01;
  layout.slides.forEach((slide, si) => {
    const sw = "slide " + (si + 1);
    if (!slide || typeof slide !== "object" || !Array.isArray(slide.elements) || slide.elements.length === 0) {
      add("schema/elements", sw, "a slide needs a non-empty elements list");
      return;
    }
    if (slide.background !== undefined && !isHex(slide.background)) add("color/invalid", sw, "background must be a six-digit hex colour without #");
    let titles = 0;
    slide.elements.forEach((el, ei) => {
      const where = sw + ", element " + (ei + 1) + (el && el.name ? " (" + el.name + ")" : "");
      if (!el || typeof el !== "object") { add("schema/element", where, "an element must be an object"); return; }
      const colour = (key, value) => { if (value != null && !isHex(value)) add("color/invalid", where, key + " must be a six-digit hex colour, as a string without #"); };
      const box = (x, y, w, h, flat = false) => {
        if (![x, y, w, h].every(num) || w < 0 || h < 0 || (flat ? w + h === 0 : w === 0 || h === 0)) { add("schema/geometry", where, "x, y, w and h must be numbers, and the element must have a size"); return; }
        const [l, t, r, b] = [toPt(x, unit), toPt(y, unit), toPt(x + w, unit), toPt(y + h, unit)];
        if (l < -eps || t < -eps || r > CANVAS_PT.w + eps || b > CANVAS_PT.h + eps) add("canvas/out-of-bounds", where, "the element leaves the 720 x 405 pt page");
        else if (!el.bleed && (l < marginPt - eps || r > CANVAS_PT.w - marginPt + eps)) add("margin/outside-rail", where, "the element crosses the side margin; move it inside the rail or mark a deliberate full-width band with bleed: true");
        else if (!el.bleed && t < TOP_MARGIN_PT - eps) add("margin/top", where, "the element sits in the top 5% of the page; move it down or mark a deliberate band with bleed: true");
      };
      const fontOf = (value) => { if (value !== undefined && (typeof value !== "string" || !value.trim())) add("schema/font", where, "font must be a font family name"); };
      const type = (role, size, what) => {
        if (!Object.hasOwn(FLOORS_PT, role)) { add("type/unknown-role", where, "role must be one of " + Object.keys(FLOORS_PT).join(", ")); return; }
        if (!num(size) || size <= 0) { add("schema/size", where, what + " needs a size"); return; }
        const pt = toPt(size, unit);
        if (pt < FLOORS_PT[role] - eps) add("type/below-floor", where, what + " is " + +pt.toFixed(2) + " pt; the floor for " + role + " is " + FLOORS_PT[role] + " pt (cut words, never shrink type)");
      };
      const copy = (text) => {
        if (typeof text !== "string" || !text.trim()) { add("copy/empty", where, "text must be a non-empty string"); return; }
        const hit = copyHit(text);
        if (hit) add("copy/meta", where, 'slide copy reads as a note about the slide, a placeholder or a raw label: "' + hit + '"');
      };
      if (el.type === "text") {
        box(el.x, el.y, el.w, el.h);
        type(el.role, el.size, "text");
        copy(el.text);
        colour("color", el.color);
        fontOf(el.font);
        if (el.align !== undefined && !Object.hasOwn(ALIGN, el.align)) add("schema/align", where, "align must be left, center or right");
        if (el.anchor !== undefined && !Object.hasOwn(ANCHOR, el.anchor)) add("schema/anchor", where, "anchor must be top, middle or bottom");
        if (el.role === "title") titles++;
      } else if (SHAPES.has(el.type)) {
        box(el.x, el.y, el.w, el.h);
        colour("fill", el.fill);
        if (el.line != null && (typeof el.line !== "object" || !num(el.line.width) || el.line.width <= 0 || !isHex(el.line.color))) add("schema/line", where, "line needs a positive width and a six-digit hex color");
        if (el.fill == null && el.line == null) add("schema/shape", where, "a shape needs a fill or a line, or nobody can see it");
        if (el.radius !== undefined && (el.type !== "roundRect" || !num(el.radius) || el.radius < 0)) add("schema/radius", where, "radius is a non-negative length on a roundRect");
      } else if (el.type === "line") {
        if (![el.x1, el.y1, el.x2, el.y2].every(num)) add("schema/geometry", where, "a line needs x1, y1, x2 and y2");
        else box(Math.min(el.x1, el.x2), Math.min(el.y1, el.y2), Math.abs(el.x2 - el.x1), Math.abs(el.y2 - el.y1), true);
        if (!isHex(el.color)) add("color/invalid", where, "color must be a six-digit hex colour, as a string without #");
        if (!num(el.width) || el.width <= 0) add("schema/line", where, "a line needs a width");
      } else if (el.type === "table") {
        const cols = el.colWidths;
        const rows = el.rows;
        if (!Array.isArray(cols) || !cols.length || !cols.every((c) => num(c) && c > 0)) add("schema/table", where, "colWidths must list a positive width for every column");
        else if (!Array.isArray(rows) || !rows.length || rows.some((r) => !Array.isArray(r) || r.length !== cols.length)) add("schema/table", where, "every row needs one cell for each column");
        else if (!num(el.rowHeight) || el.rowHeight <= 0) add("schema/table", where, "rowHeight must be a positive length");
        else {
          box(el.x, el.y, cols.reduce((a, b) => a + b, 0), el.rowHeight * rows.length);
          type(el.role ?? "label", el.size, "table text");
          for (const row of rows) for (const raw of row) {
            const cell = cellOf(raw);
            if (String(cell.text ?? "").trim()) copy(String(cell.text));
            colour("cell color", cell.color);
            colour("cell fill", cell.fill);
            if (cell.align !== undefined && !Object.hasOwn(ALIGN, cell.align)) add("schema/align", where, "a cell's align must be left, center or right");
          }
          fontOf(el.font);
          colour("color", el.color);
          colour("rule", el.rule);
        }
      } else add("schema/type", where, "type must be text, rect, roundRect, ellipse, line or table");
    });
    if (titles > 1) add("copy/two-titles", sw, "a slide makes one claim, so it has one title");
  });
  return { ok: findings.length === 0, findings };
}

// Escapes markup and drops what XML 1.0 cannot carry: control characters, U+FFFE, U+FFFF and unpaired surrogates.
const esc = (s) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const CT = "application/vnd.openxmlformats-officedocument.";
const solid = (hex) => '<a:solidFill><a:srgbClr val="' + hex.toUpperCase() + '"/></a:solidFill>';
const rels = (items) => HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + items.map(([id, type, target]) => '<Relationship Id="' + id + '" Type="' + REL + type + '" Target="' + target + '"/>').join("") + "</Relationships>";

function paragraphs(text, { sizePt, bold, italic, color, font, align }) {
  const rPr = '<a:rPr lang="en-US" sz="' + Math.round(sizePt * 100) + '" b="' + (bold ? 1 : 0) + '" i="' + (italic ? 1 : 0) + '" dirty="0">' + solid(color ?? "111111") + '<a:latin typeface="' + esc(font) + '"/><a:ea typeface="' + esc(font) + '"/><a:cs typeface="' + esc(font) + '"/></a:rPr>';
  return String(text).split("\n").map((line) => '<a:p><a:pPr algn="' + ALIGN[align ?? "l"] + '"/>' + (line ? "<a:r>" + rPr + "<a:t>" + esc(line) + "</a:t></a:r>" : "") + "</a:p>").join("");
}

function slideXml(slide, unit, font) {
  let id = 1;
  const emu = (v) => toEmu(v, unit);
  const xfrm = (x, y, w, h, attrs = "") => "<a:xfrm" + attrs + '><a:off x="' + emu(x) + '" y="' + emu(y) + '"/><a:ext cx="' + emu(w) + '" cy="' + emu(h) + '"/></a:xfrm>';
  const stroke = (line) => (line ? '<a:ln w="' + emu(line.width) + '">' + solid(line.color) + "</a:ln>" : "<a:ln><a:noFill/></a:ln>");
  const parts = slide.elements.map((el) => {
    id++;
    const nv = '<p:cNvPr id="' + id + '" name="' + esc(el.name ?? el.type + " " + (id - 1)) + '"/>';
    if (el.type === "text") {
      return "<p:sp><p:nvSpPr>" + nv + '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>' + xfrm(el.x, el.y, el.w, el.h) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="' + ANCHOR[el.anchor ?? "t"] + '"><a:noAutofit/></a:bodyPr><a:lstStyle/>' + paragraphs(el.text, { sizePt: toPt(el.size, unit), bold: el.bold, italic: el.italic, color: el.color, font: el.font ?? font, align: el.align }) + "</p:txBody></p:sp>";
    }
    if (SHAPES.has(el.type)) {
      const adj = el.type === "roundRect" && el.radius !== undefined && Math.min(el.w, el.h) > 0 ? '<a:gd name="adj" fmla="val ' + Math.min(50000, Math.round((el.radius / Math.min(el.w, el.h)) * 100000)) + '"/>' : "";
      return "<p:sp><p:nvSpPr>" + nv + "<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>" + xfrm(el.x, el.y, el.w, el.h) + '<a:prstGeom prst="' + el.type + '"><a:avLst>' + adj + "</a:avLst></a:prstGeom>" + (el.fill ? solid(el.fill) : "<a:noFill/>") + stroke(el.line) + "</p:spPr></p:sp>";
    }
    if (el.type === "line") {
      const flip = (el.x2 - el.x1) * (el.y2 - el.y1) < 0 ? ' flipV="1"' : "";
      return "<p:cxnSp><p:nvCxnSpPr>" + nv + "<p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>" + xfrm(Math.min(el.x1, el.x2), Math.min(el.y1, el.y2), Math.abs(el.x2 - el.x1), Math.abs(el.y2 - el.y1), flip) + '<a:prstGeom prst="line"><a:avLst/></a:prstGeom>' + stroke(el) + "</p:spPr></p:cxnSp>";
    }
    const width = el.colWidths.reduce((a, b) => a + b, 0);
    const pad = emu(unit === "px" ? 8 : 4.8);
    const header = el.header !== false;
    const edge = (side, on) => "<a:ln" + side + (on ? ' w="' + Math.round(0.5 * EMU_PER_PT) + '">' + solid(el.rule ?? "BFBFBF") : "><a:noFill/>") + "</a:ln" + side + ">";
    const ruled = header && el.rule !== null;
    const last = el.colWidths.length - 1;
    const rowsXml = el.rows.map((row, ri) => '<a:tr h="' + emu(el.rowHeight) + '">' + row.map((raw, ci) => {
      const cell = cellOf(raw);
      const text = paragraphs(String(cell.text ?? ""), { sizePt: toPt(el.size, unit), bold: cell.bold ?? (ri === 0 && header), color: cell.color ?? el.color, font: el.font ?? font, align: cell.align });
      return "<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>" + text + '</a:txBody><a:tcPr marL="' + (ci === 0 ? 0 : pad) + '" marR="' + (ci === last ? 0 : pad) + '" marT="0" marB="0" anchor="ctr">' + edge("L", false) + edge("R", false) + edge("T", ruled && ri === 1) + edge("B", ruled && ri === 0) + (cell.fill ? solid(cell.fill) : "<a:noFill/>") + "</a:tcPr></a:tc>";
    }).join("") + "</a:tr>").join("");
    return "<p:graphicFrame><p:nvGraphicFramePr>" + nv + '<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="' + emu(el.x) + '" y="' + emu(el.y) + '"/><a:ext cx="' + emu(width) + '" cy="' + emu(el.rowHeight * el.rows.length) + '"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>' + el.colWidths.map((w) => '<a:gridCol w="' + emu(w) + '"/>').join("") + "</a:tblGrid>" + rowsXml + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>";
  });
  const bg = '<p:bg><p:bgPr>' + solid(slide.background ?? "FFFFFF") + "<a:effectLst/></p:bgPr></p:bg>";
  return HEAD + "<p:sld " + NS + "><p:cSld>" + bg + '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' + parts.join("") + "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>";
}

function themeXml(font) {
  const f = esc(font);
  const fonts = (tag) => "<a:" + tag + '><a:latin typeface="' + f + '"/><a:ea typeface=""/><a:cs typeface=""/></a:' + tag + ">";
  const ph = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const ln = (w) => '<a:ln w="' + w + '" cap="flat" cmpd="sng" algn="ctr">' + ph + '<a:prstDash val="solid"/></a:ln>';
  const fx = "<a:effectStyle><a:effectLst/></a:effectStyle>";
  const colours = [["dk1", "111111"], ["lt1", "FFFFFF"], ["dk2", "444444"], ["lt2", "F2F2F2"], ["accent1", "D94E1F"], ["accent2", "595959"], ["accent3", "7F7F7F"], ["accent4", "A6A6A6"], ["accent5", "BFBFBF"], ["accent6", "D9D9D9"], ["hlink", "1155CC"], ["folHlink", "6611CC"]];
  return HEAD + '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Native"><a:themeElements><a:clrScheme name="Native">' + colours.map(([k, v]) => "<a:" + k + '><a:srgbClr val="' + v + '"/></a:' + k + ">").join("") + '</a:clrScheme><a:fontScheme name="Native">' + fonts("majorFont") + fonts("minorFont") + '</a:fontScheme><a:fmtScheme name="Native"><a:fillStyleLst>' + ph + ph + ph + "</a:fillStyleLst><a:lnStyleLst>" + ln(6350) + ln(12700) + ln(19050) + "</a:lnStyleLst><a:effectStyleLst>" + fx + fx + fx + "</a:effectStyleLst><a:bgFillStyleLst>" + ph + ph + ph + "</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>";
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Stored (uncompressed) entries with a fixed timestamp: byte-identical output on every runtime.
export function zipStore(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x0021, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x0800, 8); head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0, 12); head.writeUInt16LE(0x0021, 14); head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20); head.writeUInt32LE(data.length, 24); head.writeUInt16LE(nameBuf.length, 28);
    head.writeUInt32LE(offset, 42);
    chunks.push(local, nameBuf, data);
    central.push(head, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, dir, end]);
}

// Returns the .pptx as a Buffer, or throws an Error whose findings list says why not.
export function buildPptx(layout) {
  const { ok, findings } = checkLayout(layout);
  if (!ok) throw Object.assign(new Error("the layout has " + findings.length + " finding(s); nothing was written"), { findings });
  const unit = layout.unit ?? "px";
  const font = layout.font ?? "Arial";
  const n = layout.slides.length;
  const slideIds = layout.slides.map((_, i) => i + 1);
  const entries = [
    ["[Content_Types].xml", HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="' + CT + 'presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="' + CT + 'presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="' + CT + 'presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="' + CT + 'theme+xml"/>' + slideIds.map((i) => '<Override PartName="/ppt/slides/slide' + i + '.xml" ContentType="' + CT + 'presentationml.slide+xml"/>').join("") + "</Types>"],
    ["_rels/.rels", rels([["rId1", "officeDocument", "ppt/presentation.xml"]])],
    ["ppt/presentation.xml", HEAD + "<p:presentation " + NS + '><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>' + slideIds.map((i) => '<p:sldId id="' + (255 + i) + '" r:id="rId' + (i + 2) + '"/>').join("") + '</p:sldIdLst><p:sldSz cx="' + CANVAS_EMU.w + '" cy="' + CANVAS_EMU.h + '" type="screen16x9"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>'],
    ["ppt/_rels/presentation.xml.rels", rels([["rId1", "slideMaster", "slideMasters/slideMaster1.xml"], ["rId2", "theme", "theme/theme1.xml"], ...slideIds.map((i) => ["rId" + (i + 2), "slide", "slides/slide" + i + ".xml"])])],
    ["ppt/slideMasters/slideMaster1.xml", HEAD + "<p:sldMaster " + NS + '><p:cSld><p:bg><p:bgPr>' + solid("FFFFFF") + '<a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>'],
    ["ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["rId2", "theme", "../theme/theme1.xml"]])],
    ["ppt/slideLayouts/slideLayout1.xml", HEAD + "<p:sldLayout " + NS + ' type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'],
    ["ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]])],
    ["ppt/theme/theme1.xml", themeXml(font)],
  ];
  for (let i = 0; i < n; i++) {
    entries.push(["ppt/slides/slide" + (i + 1) + ".xml", slideXml(layout.slides[i], unit, font)]);
    entries.push(["ppt/slides/_rels/slide" + (i + 1) + ".xml.rels", rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]])]);
  }
  return zipStore(entries);
}

const USAGE = "usage:\n  native-slides.mjs check <layout.json>\n  native-slides.mjs build <layout.json> <out.pptx> [--force]\nexit: 0 clean or written, 2 usage, existing output without --force, or unreadable input, 3 findings (nothing written)";

export function main(argv, io = { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") }) {
  let force = false;
  const pos = [];
  for (const arg of argv) {
    if (arg === "--force") { force = true; continue; }
    if (arg.startsWith("-")) { io.err(USAGE); return 2; }
    pos.push(arg);
  }
  const [command, layoutPath, outPath, ...rest] = pos;
  if ((command !== "check" && command !== "build") || !layoutPath || rest.length || (command === "build") !== Boolean(outPath) || (command === "check" && force)) { io.err(USAGE); return 2; }
  if (command === "build" && (!/\.pptx$/i.test(outPath) || resolve(outPath) === resolve(layoutPath))) { io.err("the output must be a .pptx file, and never the layout itself"); return 2; }
  let layout;
  try { layout = JSON.parse(readFileSync(layoutPath, "utf8")); } catch (e) { io.err("cannot read " + layoutPath + " as JSON: " + e.message); return 2; }
  const { ok, findings } = checkLayout(layout);
  for (const f of findings) io.err(f.code + "  " + f.where + ": " + f.message);
  if (!ok) { io.err(findings.length + " finding(s); nothing was written. Fix the layout, never the check."); return 3; }
  if (command === "check") { io.out("clean: " + layout.slides.length + " slide(s) on the 720 x 405 pt page"); return 0; }
  const bytes = buildPptx(layout);
  const target = resolve(outPath);
  let existing = null;
  try { existing = lstatSync(target); } catch (e) {
    if (e?.code !== "ENOENT") { io.err("cannot inspect " + target + ": " + e.message); return 2; }
  }
  if (existing?.isDirectory()) { io.err("cannot write " + target + ": destination is a directory"); return 2; }
  if (existing && !force) { io.err("cannot write " + target + ": destination already exists (pass --force to overwrite)"); return 2; }
  const temp = target + "." + randomBytes(6).toString("hex") + ".partial";
  let created = false;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(temp, bytes, { flag: "wx" });
    created = true;
    if (!force) {
      try {
        linkSync(temp, target);
      } catch (le) {
        if (!["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"].includes(le?.code)) throw le;
        try {
          writeFileSync(target, bytes, { flag: "wx" });
        } catch (we) {
          if (we?.code !== "EEXIST") rmSync(target, { force: true });
          throw we;
        }
      }
      rmSync(temp, { force: true });
      created = false;
    } else {
      renameSync(temp, target);
      created = false;
    }
  } catch (e) {
    if (created) rmSync(temp, { force: true });
    io.err("cannot write " + target + ": " + e.message);
    return 2;
  }
  io.out("wrote " + target + " (" + bytes.length + " bytes, " + layout.slides.length + " slide(s), page " + CANVAS_EMU.w + " x " + CANVAS_EMU.h + " EMU)");
  return 0;
}

const invoked = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) process.exitCode = main(process.argv.slice(2));
