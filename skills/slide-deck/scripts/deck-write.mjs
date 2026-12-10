// Writers for deck-tool.mjs: a native .pptx (PresentationML with real title
// and body placeholders, so the outline and the slide master work) and one
// self-contained HTML file. Both draw the positioned model from
// deck-layout.mjs.
import { createHash } from "node:crypto";
import { escapeXml, writeZip } from "../../../lib/ooxml-zip.mjs";
import { CANVAS, paletteOf, runsOf } from "./deck-layout.mjs";

const EMU = 12700;
const emu = (pt) => String(Math.round(pt * EMU));
const hex = (c) => c.replace("#", "").toUpperCase();
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const CT = "application/vnd.openxmlformats-officedocument.presentationml.";
const rels = (list) => HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + list.map(([id, type, target]) => '<Relationship Id="' + id + '" Type="' + (type.includes("/") ? type : REL + type) + '" Target="' + escapeXml(target) + '"/>').join("") + "</Relationships>";
const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const xfrm = (el, tag = "a") => "<" + tag + ':xfrm><a:off x="' + emu(el.x) + '" y="' + emu(el.y) + '"/><a:ext cx="' + emu(el.w) + '" cy="' + emu(el.h) + '"/></' + tag + ":xfrm>";
const fill = (c) => '<a:solidFill><a:srgbClr val="' + hex(c) + '"/></a:solidFill>';
const BODY_PR = '<a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>';
const PH = { title: '<p:ph type="title"/>', ctrTitle: '<p:ph type="ctrTitle"/>', subTitle: '<p:ph type="subTitle" idx="1"/>', body1: '<p:ph idx="1"/>', body2: '<p:ph sz="half" idx="2"/>' };
const LAYOUTS = [
  { key: "title", name: "Title Slide", type: "title", ph: ["ctrTitle", "subTitle"] },
  { key: "content", name: "Title and Content", type: "obj", ph: ["title", "body1"] },
  { key: "two", name: "Two Content", type: "twoObj", ph: ["title", "body1half", "body2"] },
  { key: "only", name: "Title Only", type: "titleOnly", ph: ["title"] },
  { key: "blank", name: "Blank", type: "blank", ph: [] },
];
const layoutFor = (slide) => {
  const ph = new Set(slide.elements.map((e) => e.ph).filter(Boolean));
  if (ph.has("ctrTitle")) return 0;
  if (ph.has("body2")) return 2;
  if (ph.has("body1")) return 1;
  return ph.has("title") ? 3 : 4;
};

function paraXml(p, pal, lang, field) {
  const algn = p.align === "r" ? "r" : p.align === "ctr" ? "ctr" : "l";
  let pPr = '<a:pPr marL="' + emu(p.indent) + '" indent="' + emu(p.bullet ? -Math.min(p.indent, 24) : 0) + '" algn="' + algn + '"><a:lnSpc><a:spcPts val="' + Math.round(p.lh * 100) + '"/></a:lnSpc><a:spcBef><a:spcPts val="' + Math.round(p.before * 100) + '"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft>';
  pPr += p.bullet ? "<a:buClr>" + '<a:srgbClr val="' + hex(pal[p.bullet.color]) + '"/></a:buClr><a:buFont typeface="Arial"/><a:buChar char="' + escapeXml(p.bullet.char) + '"/>' : "<a:buNone/>";
  pPr += "</a:pPr>";
  const rPr = (bold) => '<a:rPr lang="' + lang + '" sz="' + Math.round(p.size * 100) + '" b="' + (bold || p.bold ? 1 : 0) + '" i="' + (p.italic ? 1 : 0) + '"' + (p.caps ? ' cap="all"' : "") + (p.tracking ? ' spc="' + Math.round(p.tracking * 100) + '"' : "") + ' dirty="0">' + fill(pal[p.color]) + '<a:latin typeface="' + (p.font === "heading" ? "+mj-lt" : "+mn-lt") + '"/></a:rPr>';
  const runs = field ? '<a:fld id="{7A2C4E91-5B3D-4F60-9C1A-2E8D6B4F0A13}" type="slidenum">' + rPr(false) + "<a:t>" + escapeXml(p.text) + "</a:t></a:fld>" : runsOf(p.text).map((r) => "<a:r>" + rPr(r.bold) + "<a:t>" + escapeXml(r.text) + "</a:t></a:r>").join("");
  return "<a:p>" + pPr + runs + "</a:p>";
}

function shapeXml(el, id, pal, lang, relId) {
  if (el.kind === "rect") return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="Rule ' + id + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>' + xfrm(el) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' + fill(pal[el.fill]) + "<a:ln><a:noFill/></a:ln></p:spPr></p:sp>";
  if (el.kind === "image") return '<p:pic><p:nvPicPr><p:cNvPr id="' + id + '" name="Picture ' + id + '" descr="' + escapeXml(el.alt || "") + '"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="' + relId + '"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>' + xfrm(el) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>';
  if (el.kind === "table") {
    const cell = (text, c, head, last) => {
      const p = { text, size: head ? 12 : el.size, lh: head ? 16 : el.lh, font: "body", bold: head, italic: false, color: head ? "muted" : "ink", align: el.align[c], before: 0, bullet: null, indent: 0, caps: head, tracking: head ? 1 : 0 };
      const edge = (tag, on, color, w) => "<a:" + tag + (on ? ' w="' + w + '" cap="flat" cmpd="sng" algn="ctr">' + fill(color) + '<a:prstDash val="solid"/>' : ' w="0"><a:noFill/>') + "</a:" + tag + ">";
      return '<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>' + paraXml(p, pal, lang) + '</a:txBody><a:tcPr marL="' + emu(el.pad) + '" marR="' + emu(el.pad) + '" marT="' + emu(head ? 8 : 7) + '" marB="' + emu(head ? 8 : 7) + '" anchor="' + (head ? "b" : "t") + '">' + edge("lnL", false) + edge("lnR", false) + edge("lnT", false) + edge("lnB", !last || head, head ? pal.ink : pal.rule, head ? 15875 : 9525) + "<a:noFill/></a:tcPr></a:tc>";
    };
    const row = (cells, h, head, last) => '<a:tr h="' + emu(h) + '">' + cells.map((t, c) => cell(t, c, head, last)).join("") + "</a:tr>";
    return '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="' + id + '" name="Table ' + id + '"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>' + xfrm(el, "p") + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>' + el.colW.map((w) => '<a:gridCol w="' + emu(w) + '"/>').join("") + "</a:tblGrid>" + row(el.columns, el.headH, true, false) + el.rows.map((r, i) => row(r, el.rowH[i], false, i === el.rows.length - 1)).join("") + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>";
  }
  const body = "<p:txBody>" + BODY_PR + el.paras.map((p) => paraXml(p, pal, lang, el.field)).join("") + "</p:txBody>";
  const box = { ...el, h: Math.max(el.h, 1) };
  if (el.ph) return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + (el.ph.startsWith("body") ? "Content " : el.ph === "subTitle" ? "Subtitle " : "Title ") + id + '"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>' + PH[el.ph] + "</p:nvPr></p:nvSpPr><p:spPr>" + xfrm(box) + "</p:spPr>" + body + "</p:sp>";
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="Text ' + id + '"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>' + xfrm(box) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' + body + "</p:sp>";
}

function themeXml(theme, name) {
  const n = theme.normal, tint = (c, k) => { const v = parseInt(hex(c), 16), ch = (s) => Math.round(((v >> s) & 255) * (1 - k) + 255 * k).toString(16).padStart(2, "0"); return (ch(16) + ch(8) + ch(0)).toUpperCase(); };
  const dark = parseInt(hex(n.bg).slice(0, 2), 16) < 128;
  const clr = (tag, v) => "<a:" + tag + '><a:srgbClr val="' + v + '"/></a:' + tag + ">";
  const font = (tag, face) => "<a:" + tag + '><a:latin typeface="' + escapeXml(face) + '"/><a:ea typeface=""/><a:cs typeface=""/></a:' + tag + ">";
  const three = (s) => s + s + s;
  return HEAD + '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="' + name + '"><a:themeElements><a:clrScheme name="' + name + '">'
    + clr("dk1", hex(dark ? n.bg : n.ink)) + clr("lt1", hex(dark ? n.ink : n.bg)) + clr("dk2", hex(dark ? theme.inverse.muted : n.muted)) + clr("lt2", hex(dark ? n.muted : n.rule))
    + clr("accent1", hex(n.accent)) + clr("accent2", hex(n.muted)) + clr("accent3", tint(n.accent, 0.35)) + clr("accent4", tint(n.accent, 0.6)) + clr("accent5", hex(n.rule)) + clr("accent6", hex(theme.inverse.accent)) + clr("hlink", hex(n.accent)) + clr("folHlink", hex(n.muted))
    + '</a:clrScheme><a:fontScheme name="' + name + '">' + font("majorFont", theme.heading) + font("minorFont", theme.body) + '</a:fontScheme><a:fmtScheme name="' + name + '"><a:fillStyleLst>' + three('<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>') + "</a:fillStyleLst><a:lnStyleLst>"
    + [6350, 12700, 19050].map((w) => '<a:ln w="' + w + '" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>').join("")
    + "</a:lnStyleLst><a:effectStyleLst>" + three("<a:effectStyle><a:effectLst/></a:effectStyle>") + "</a:effectStyleLst><a:bgFillStyleLst>" + three('<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>') + "</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>";
}

const CLR_MAP = (dark) => '<p:clrMap bg1="' + (dark ? "dk1" : "lt1") + '" tx1="' + (dark ? "lt1" : "dk1") + '" bg2="' + (dark ? "dk2" : "lt2") + '" tx2="' + (dark ? "lt2" : "dk2") + '" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const BOX = { title: { x: 64, y: 64, w: 832, h: 70 }, ctrTitle: { x: 64, y: 176, w: 736, h: 120 }, subTitle: { x: 64, y: 316, w: 672, h: 84 }, body1: { x: 64, y: 162, w: 784, h: 314 }, body1half: { x: 64, y: 162, w: 388, h: 314 }, body2: { x: 508, y: 162, w: 388, h: 314 } };
function phShape(key, id, prompt) {
  const tag = key === "body1half" ? '<p:ph sz="half" idx="1"/>' : key === "body1" ? '<p:ph idx="1"/>' : PH[key];
  const name = key.startsWith("body") ? "Content Placeholder " : key === "subTitle" ? "Subtitle " : "Title ";
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + name + id + '"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>' + tag + "</p:nvPr></p:nvSpPr><p:spPr>" + xfrm(BOX[key]) + '</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>' + prompt + "</a:t></a:r></a:p></p:txBody></p:sp>";
}

function masterXml(theme) {
  const n = theme.normal, dark = parseInt(hex(n.bg).slice(0, 2), 16) < 128;
  const lvl = (i, size, color, face, bold) => "<a:lvl" + i + 'pPr marL="' + emu((i - 1) * 24) + '" indent="0" algn="l" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:lnSpc><a:spcPct val="100000"/></a:lnSpc><a:spcBef><a:spcPts val="0"/></a:spcBef><a:buNone/><a:defRPr sz="' + size * 100 + '" b="' + (bold ? 1 : 0) + '" kern="1200">' + fill(color) + '<a:latin typeface="' + face + '"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl' + i + "pPr>";
  const master = (key, id, type) => '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + (type === "title" ? "Title" : "Text") + " Placeholder " + id + '"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="' + type + '"' + (type === "body" ? ' idx="1"' : "") + "/></p:nvPr></p:nvSpPr><p:spPr>" + xfrm(BOX[key]) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr vert="horz" lIns="0" tIns="0" rIns="0" bIns="0" rtlCol="0" anchor="t"><a:normAutofit/></a:bodyPr><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>' + (type === "title" ? "Click to edit the title" : "Click to edit text") + "</a:t></a:r></a:p></p:txBody></p:sp>";
  return HEAD + "<p:sldMaster " + NS + "><p:cSld><p:bg><p:bgPr>" + fill(n.bg) + "<a:effectLst/></p:bgPr></p:bg><p:spTree>" + GROUP + master("title", 2, "title") + master("body1", 3, "body") + "</p:spTree></p:cSld>" + CLR_MAP(dark)
    + "<p:sldLayoutIdLst>" + LAYOUTS.map((_, i) => '<p:sldLayoutId id="' + (2147483649 + i) + '" r:id="rId' + (i + 1) + '"/>').join("") + "</p:sldLayoutIdLst><p:txStyles><p:titleStyle>" + lvl(1, 30, n.ink, "+mj-lt", true) + "</p:titleStyle><p:bodyStyle>"
    + [1, 2, 3, 4, 5].map((i) => lvl(i, i === 1 ? 20 : 16, i === 1 ? n.ink : n.muted, "+mn-lt", false)).join("") + "</p:bodyStyle><p:otherStyle>" + lvl(1, 16, n.ink, "+mn-lt", false) + "</p:otherStyle></p:txStyles></p:sldMaster>";
}

const layoutXml = (l) => HEAD + "<p:sldLayout " + NS + ' type="' + l.type + '" preserve="1"><p:cSld name="' + l.name + '"><p:spTree>' + GROUP + l.ph.map((k, i) => phShape(k, i + 2, k.startsWith("body") ? "Click to edit text" : k === "subTitle" ? "Click to edit the subtitle" : "Click to edit the title")).join("") + "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>";

const NOTES_MASTER = (dark) => HEAD + "<p:notesMaster " + NS + '><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>' + GROUP
  + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp>'
  + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0"/><a:lstStyle/><a:p><a:pPr lvl="0"/><a:r><a:rPr lang="en-US" dirty="0"/><a:t>Click to edit notes</a:t></a:r></a:p></p:txBody></p:sp>'
  + "</p:spTree></p:cSld>" + CLR_MAP(dark) + '<p:notesStyle><a:lvl1pPr marL="0" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1200" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl1pPr></p:notesStyle></p:notesMaster>';

const notesXml = (text, lang) => HEAD + "<p:notes " + NS + "><p:cSld><p:spTree>" + GROUP
  + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
  + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>'
  + text.split(/\n+/).map((line) => '<a:p><a:r><a:rPr lang="' + lang + '" dirty="0"/><a:t>' + escapeXml(line) + "</a:t></a:r></a:p>").join("") + "</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>";

// Returns the .pptx bytes. images maps an image path to { data, ext }.
export function writePptx(model, { images = new Map(), now = new Date() } = {}) {
  const lang = /^[a-z]{2,3}-[A-Za-z0-9-]+$/.test(model.meta.lang) ? model.meta.lang : model.meta.lang === "en" ? "en-US" : model.meta.lang;
  const dark = parseInt(hex(model.theme.normal.bg).slice(0, 2), 16) < 128;
  const parts = new Map();
  const overrides = [];
  const add = (name, body, type) => { parts.set(name, body); if (type) overrides.push([name, type]); };
  const media = new Map();
  let noteCount = 0;
  model.slides.forEach((slide, i) => {
    const n = i + 1, pal = paletteOf(model, slide);
    const slideRels = [["rId1", "slideLayout", "../slideLayouts/slideLayout" + (layoutFor(slide) + 1) + ".xml"]];
    let id = 2;
    const shapes = slide.elements.map((el) => {
      let relId = null;
      if (el.kind === "image") {
        const img = images.get(el.src);
        if (!media.has(el.src)) media.set(el.src, "image" + (media.size + 1) + "." + img.ext);
        relId = "rId" + (slideRels.length + 1);
        slideRels.push([relId, "image", "../media/" + media.get(el.src)]);
      }
      return shapeXml(el, id++, pal, lang, relId);
    }).join("");
    if (slide.notes) {
      noteCount++;
      slideRels.push(["rId" + (slideRels.length + 1), "notesSlide", "../notesSlides/notesSlide" + n + ".xml"]);
      add("ppt/notesSlides/notesSlide" + n + ".xml", notesXml(slide.notes, lang), CT + "notesSlide+xml");
      add("ppt/notesSlides/_rels/notesSlide" + n + ".xml.rels", rels([["rId1", "notesMaster", "../notesMasters/notesMaster1.xml"], ["rId2", "slide", "../slides/slide" + n + ".xml"]]));
    }
    const bg = slide.inverse ? "<p:bg><p:bgPr>" + fill(pal.bg) + "<a:effectLst/></p:bgPr></p:bg>" : "";
    add("ppt/slides/slide" + n + ".xml", HEAD + "<p:sld " + NS + "><p:cSld>" + bg + "<p:spTree>" + GROUP + shapes + "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>", CT + "slide+xml");
    add("ppt/slides/_rels/slide" + n + ".xml.rels", rels(slideRels));
  });
  for (const [src, name] of media) add("ppt/media/" + name, images.get(src).data);
  LAYOUTS.forEach((l, i) => {
    add("ppt/slideLayouts/slideLayout" + (i + 1) + ".xml", layoutXml(l), CT + "slideLayout+xml");
    add("ppt/slideLayouts/_rels/slideLayout" + (i + 1) + ".xml.rels", rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]));
  });
  add("ppt/slideMasters/slideMaster1.xml", masterXml(model.theme), CT + "slideMaster+xml");
  add("ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([...LAYOUTS.map((_, i) => ["rId" + (i + 1), "slideLayout", "../slideLayouts/slideLayout" + (i + 1) + ".xml"]), ["rId" + (LAYOUTS.length + 1), "theme", "../theme/theme1.xml"]]));
  add("ppt/notesMasters/notesMaster1.xml", NOTES_MASTER(dark), CT + "notesMaster+xml");
  add("ppt/notesMasters/_rels/notesMaster1.xml.rels", rels([["rId1", "theme", "../theme/theme2.xml"]]));
  add("ppt/theme/theme1.xml", themeXml(model.theme, "Deck"), "application/vnd.openxmlformats-officedocument.theme+xml");
  add("ppt/theme/theme2.xml", themeXml(model.theme, "Notes"), "application/vnd.openxmlformats-officedocument.theme+xml");
  add("ppt/presProps.xml", HEAD + "<p:presentationPr " + NS + "/>", CT + "presProps+xml");
  add("ppt/tableStyles.xml", HEAD + '<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BB5E4F1B9C}"/>', CT + "tableStyles+xml");
  const count = model.slides.length;
  const presRels = [["rId1", "slideMaster", "slideMasters/slideMaster1.xml"], ...model.slides.map((_, i) => ["rId" + (i + 2), "slide", "slides/slide" + (i + 1) + ".xml"]), ["rId" + (count + 2), "notesMaster", "notesMasters/notesMaster1.xml"], ["rId" + (count + 3), "presProps", "presProps.xml"], ["rId" + (count + 4), "tableStyles", "tableStyles.xml"], ["rId" + (count + 5), "theme", "theme/theme1.xml"]];
  add("ppt/presentation.xml", HEAD + "<p:presentation " + NS + ' saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rId' + (count + 2) + '"/></p:notesMasterIdLst><p:sldIdLst>'
    + model.slides.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>').join("") + '</p:sldIdLst><p:sldSz cx="' + emu(CANVAS.w) + '" cy="' + emu(CANVAS.h) + '"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:defPPr><a:defRPr lang="' + lang + '"/></a:defPPr></p:defaultTextStyle></p:presentation>', CT + "presentation.main+xml");
  add("ppt/_rels/presentation.xml.rels", rels(presRels));
  const stamp = (model.meta.created ? new Date(model.meta.created) : now).toISOString().replace(/\.\d+Z$/, "Z");
  add("docProps/core.xml", HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>' + escapeXml(model.meta.title) + "</dc:title><dc:creator>" + escapeXml(model.meta.author || "") + "</dc:creator><cp:lastModifiedBy>" + escapeXml(model.meta.author || "") + '</cp:lastModifiedBy><cp:revision>1</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">' + stamp + '</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">' + stamp + "</dcterms:modified></cp:coreProperties>", "application/vnd.openxmlformats-package.core-properties+xml");
  add("docProps/app.xml", HEAD + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><TotalTime>0</TotalTime><Application>gskills slide-deck</Application><PresentationFormat>Widescreen</PresentationFormat><Slides>' + count + "</Slides><Notes>" + noteCount + "</Notes><HiddenSlides>0</HiddenSlides></Properties>", "application/vnd.openxmlformats-officedocument.extended-properties+xml");
  const exts = new Set([...media.values()].map((n) => n.split(".").pop()));
  const types = HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + [...exts].sort().map((e) => '<Default Extension="' + e + '" ContentType="image/' + (e === "png" ? "png" : "jpeg") + '"/>').join("") + overrides.map(([name, type]) => '<Override PartName="/' + name + '" ContentType="' + type + '"/>').join("") + "</Types>";
  const root = rels([["rId1", "officeDocument", "ppt/presentation.xml"], ["rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"], ["rId3", "extended-properties", "docProps/app.xml"]]);
  return writeZip([["[Content_Types].xml", types], ["_rels/.rels", root], ...[...parts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))]);
}

// ------------------------------------------------------------------ HTML

const h = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const inline = (text) => runsOf(text).map((r) => (r.bold ? "<strong>" + h(r.text) + "</strong>" : h(r.text))).join("");
const stack = (face, family) => (/^[A-Za-z]+$/.test(face) ? face : '"' + face + '"') + (family === "serif" ? ', "Iowan Old Style", "Palatino Linotype", Palatino, ui-serif, serif' : ', "Helvetica Neue", Helvetica, ui-sans-serif, system-ui, sans-serif');

// Returns the HTML text. images maps an image path to { data, ext }.
export function writeHtml(model, { images = new Map() } = {}) {
  const t = model.theme, vars = (p) => "--bg:" + p.bg + ";--ink:" + p.ink + ";--muted:" + p.muted + ";--rule:" + p.rule + ";--accent:" + p.accent;
  const css = [], classes = new Map();
  const cls = (decl, prefix) => { if (!classes.has(decl)) { classes.set(decl, prefix + classes.size.toString(36)); css.push("." + classes.get(decl) + "{" + decl + "}"); } return classes.get(decl); };
  const typeCls = (p) => cls("font-family:var(--" + p.font + ");font-size:" + p.size + "px;line-height:" + p.lh + "px;font-weight:" + (p.bold ? 700 : 400) + ";color:var(--" + p.color + ")" + (p.italic ? ";font-style:italic" : "") + (p.align === "r" ? ";text-align:right" : "") + (p.caps ? ";text-transform:uppercase;letter-spacing:" + p.tracking + "px" : ""), "t");
  const gap = (n) => (n ? " " + cls("--gap:" + n, "g") : "");
  const at = (el, extra = "") => cls("--x:" + Math.round(el.x) + ";--y:" + Math.round(el.y) + ";--w:" + Math.round(el.w) + extra, "b");
  const sections = model.slides.map((slide) => {
    let firstHeading = true;
    const body = slide.elements.map((el) => {
      if (el.kind === "rect") return '<div class="el ' + at(el, ";--h:" + el.h + ";background:var(--" + el.fill + ")") + '"></div>';
      if (el.kind === "image") { const img = images.get(el.src); return '<img class="el ' + at(el, ";--h:" + Math.round(el.h)) + '" alt="' + h(el.alt || "") + '" src="data:image/' + (img.ext === "png" ? "png" : "jpeg") + ";base64," + img.data.toString("base64") + '">'; }
      if (el.kind === "table") {
        const head = { font: "body", size: 12, lh: 16, bold: true, color: "muted", caps: true, tracking: 1 }, cell = { font: "body", size: el.size, lh: el.lh, bold: false, color: "ink" };
        return '<table class="el ' + at(el) + '"><thead><tr>' + el.columns.map((c, i) => '<th scope="col" class="' + typeCls({ ...head, align: el.align[i] }) + " " + cls("width:" + Math.round(el.colW[i]) + "px", "w") + '">' + h(c) + "</th>").join("") + "</tr></thead><tbody>" + el.rows.map((r) => "<tr>" + r.map((c, i) => '<td class="' + typeCls({ ...cell, align: el.align[i] }) + '">' + inline(c) + "</td>").join("") + "</tr>").join("") + "</tbody></table>";
      }
      const tag = el.role === "title" || el.role === "statement" ? (slide.index === 1 && firstHeading ? "h1" : "h2") : "p";
      if (tag !== "p") firstHeading = false;
      let out = "", open = false;
      el.paras.forEach((p, i) => {
        const c = typeCls(p) + gap(i ? p.before : 0);
        if (p.bullet) { if (!open) { out += "<ul>"; open = true; } out += '<li class="' + (p.indent > 28 ? "sub " : "") + c + '">' + inline(p.text) + "</li>"; }
        else { if (open) { out += "</ul>"; open = false; } out += "<" + tag + ' class="' + c + '">' + inline(p.text) + "</" + tag + ">"; }
      });
      return '<div class="el ' + at(el) + '">' + out + (open ? "</ul>" : "") + "</div>";
    }).join("\n");
    return '<section class="slide' + (slide.inverse ? " inv" : "") + '" id="s' + slide.index + '" aria-label="Slide ' + slide.index + (slide.title ? ": " + h(slide.title) : "") + '">\n' + body + (slide.notes ? '\n<aside class="notes">' + h(slide.notes) + "</aside>" : "") + "\n</section>";
  });
  const prefix = '<!doctype html>\n<html lang="' + h(model.meta.lang) + '">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' + h(model.meta.title) + "</title>\n<style>\n"
    + ":root{" + vars(t.normal) + ";--frame:#0e0e0d;--frame-ink:#e9e6df;--stage-w:" + CANVAS.w + "px;--stage-h:" + CANVAS.h + "px;--heading:" + stack(t.heading, t.headingFamily) + ";--body:" + stack(t.body, t.bodyFamily) + "}\n"
    + "*{box-sizing:border-box}\nhtml,body{height:100%;margin:0}\nbody{background:var(--frame);color:var(--frame-ink);font-family:var(--body);line-height:1.4;overflow:hidden}\n"
    + ".deck{position:fixed;inset:0}\n.stage{position:absolute;left:50%;top:50%;width:var(--stage-w);height:var(--stage-h);margin:calc(var(--stage-h) / -2) 0 0 calc(var(--stage-w) / -2);transform-origin:center;transform:scale(var(--fit,1))}\n"
    + ".slide{position:absolute;inset:0;overflow:hidden;background:var(--bg);color:var(--ink);visibility:hidden;opacity:0;transition:opacity 160ms ease-out}\n.slide.inv{" + vars(t.inverse) + "}\n.slide.is-current{visibility:visible;opacity:1}\n"
    + ".el{position:absolute;margin:0;left:calc(var(--x) * 1px);top:calc(var(--y) * 1px);width:calc(var(--w) * 1px);overflow-wrap:anywhere}\ndiv.el:empty,img.el{height:calc(var(--h) * 1px)}\n.el h1,.el h2,.el p,.el ul,.el li{margin:calc(var(--gap,0) * 1px) 0 0;padding:0}\n.el ul{--gap:0}\n.el ul{list-style:none}\n.el li{position:relative;padding-left:28px}\n.el li::before{content:\"\\2013\";position:absolute;left:0;color:var(--accent)}\n.el li.sub{padding-left:52px}\n.el li.sub::before{content:\"\\00b7\";left:32px;color:var(--muted)}\n"
    + "table.el{border-collapse:collapse;table-layout:fixed}\nth{text-align:left}\n.el th{padding:8px 12px;vertical-align:bottom;border-bottom:1.25px solid var(--ink)}\n.el td{padding:7px 12px;vertical-align:top;border-bottom:0.75px solid var(--rule)}\n.el tr:last-child td{border-bottom:0}\nimg.el{display:block;object-fit:contain}\n"
    + ".notes{display:none}\n.chrome{position:fixed;left:0;right:0;bottom:0;display:flex;align-items:center;justify-content:flex-end;gap:0.5rem;padding:0.5rem 0.75rem;opacity:0;transition:opacity 160ms ease-out}\n.chrome:hover,.chrome:focus-within{opacity:1}\n"
    + ".chrome button{min-width:2.75rem;min-height:2.75rem;font:inherit;font-size:1rem;color:var(--frame-ink);background:#2a2927;border:1px solid #5c5952;border-radius:0.25rem}\n.chrome button:hover{background:#3a3835}\n.count{min-width:4rem;font-size:0.875rem;text-align:center}\n"
    + ":focus-visible{outline:3px solid #ffb38f;outline-offset:2px}\n.bar{position:fixed;left:0;right:0;top:0;height:3px}\n.bar i{display:block;height:100%;background:var(--accent);transform-origin:left;transform:scaleX(var(--p,0));transition:transform 160ms ease-out}\n"
    + ".notes-panel{position:fixed;left:0;right:0;bottom:0;max-height:40%;overflow:auto;margin:0;padding:1rem 1.5rem 4rem;font-size:1rem;line-height:1.5;white-space:pre-wrap;color:var(--frame-ink);background:#1c1b19;border-top:1px solid #5c5952}\n.notes-panel[hidden]{display:none}\n"
    + css.join("\n") + "\n"
    + "@media (prefers-reduced-motion: reduce){.slide,.chrome,.bar i{transition:none}}\n"
    + "@media print{@page{size:" + CANVAS.w + "px " + CANVAS.h + "px;margin:0}html,body{height:auto;overflow:visible;background:none}body{-webkit-print-color-adjust:exact;print-color-adjust:exact}.deck{position:static}.stage{position:static;height:auto;margin:0;transform:none}.slide{position:relative;visibility:visible;opacity:1;height:var(--stage-h);break-after:page}.chrome,.bar,.notes-panel{display:none}}\n"
    + "</style>\n<noscript><style>body{overflow:auto}.deck{position:static}.stage{position:static;height:auto;margin:0 auto;max-width:100%}.slide{position:relative;visibility:visible;opacity:1;height:var(--stage-h);margin-bottom:1rem}</style></noscript>\n</head>\n<body>\n"
    + '<div class="bar" aria-hidden="true"><i></i></div>\n<main class="deck"><div class="stage">\n' + sections.join("\n") + "\n</div></main>\n"
    + '<pre class="notes-panel" hidden></pre>\n<nav class="chrome" aria-label="Slides"><button type="button" data-go="-1" aria-label="Previous slide">\u2190</button><span class="count" aria-live="polite"></span><button type="button" data-go="1" aria-label="Next slide">\u2192</button><button type="button" data-notes aria-label="Show or hide speaker notes">N</button></nav>\n';
  const suffix = "\n<script>\n(function(){var d=document,S=[].slice.call(d.querySelectorAll('.slide')),stage=d.querySelector('.stage'),bar=d.querySelector('.bar i'),count=d.querySelector('.count'),panel=d.querySelector('.notes-panel'),i=0,x0=null;\n"
    + "function fit(){stage.style.setProperty('--fit',Math.min(innerWidth/" + CANVAS.w + ",innerHeight/" + CANVAS.h + "));}\n"
    + "function show(n){i=Math.max(0,Math.min(S.length-1,n));S.forEach(function(s,k){s.classList.toggle('is-current',k===i);s.setAttribute('aria-hidden',k===i?'false':'true');});bar.style.setProperty('--p',(i+1)/S.length);count.textContent=(i+1)+' / '+S.length;var a=S[i].querySelector('.notes');panel.textContent=a?a.textContent:'No notes for this slide.';try{history.replaceState(null,'','#'+(i+1));}catch(e){}}\n"
    + "d.addEventListener('keydown',function(e){if(e.metaKey||e.ctrlKey||e.altKey)return;var k=e.key;if(k==='ArrowRight'||k==='PageDown'||k===' '||k==='Enter'){if(e.target.tagName==='BUTTON'&&(k===' '||k==='Enter'))return;show(i+1);e.preventDefault();}else if(k==='ArrowLeft'||k==='PageUp'||k==='Backspace'){show(i-1);e.preventDefault();}else if(k==='Home')show(0);else if(k==='End')show(S.length-1);else if(k==='n'||k==='N')panel.hidden=!panel.hidden;else if(k==='f'||k==='F'){if(d.fullscreenElement)d.exitFullscreen();else if(d.documentElement.requestFullscreen)d.documentElement.requestFullscreen();}});\n"
    + "d.querySelector('.chrome').addEventListener('click',function(e){var b=e.target.closest('button');if(!b)return;if(b.hasAttribute('data-notes'))panel.hidden=!panel.hidden;else show(i+Number(b.getAttribute('data-go')));});\n"
    + "stage.addEventListener('click',function(e){var r=stage.getBoundingClientRect();show(i+(e.clientX-r.left<r.width/3?-1:1));});\n"
    + "d.addEventListener('touchstart',function(e){x0=e.changedTouches[0].clientX;},{passive:true});d.addEventListener('touchend',function(e){if(x0===null)return;var dx=e.changedTouches[0].clientX-x0;x0=null;if(Math.abs(dx)>40)show(i+(dx<0?1:-1));},{passive:true});\n"
    + "addEventListener('resize',fit);addEventListener('hashchange',function(){show((parseInt(location.hash.slice(1),10)||1)-1);});fit();show((parseInt(location.hash.slice(1),10)||1)-1);})();\n</script>\n</body>\n</html>\n";
  const renderHash = createHash("sha256").update(prefix + "\0" + suffix).digest("hex");
  const embed = JSON.stringify({ format: "gskills-deck-model", version: 1, renderHash, canvas: model.canvas, theme: model.theme, meta: model.meta, slides: model.slides }).replace(/</g, "\\u003c");
  return prefix + '<script type="application/json" id="deck-model">' + embed + "</script>" + suffix;
}
