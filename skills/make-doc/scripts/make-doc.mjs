#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const FONT = "Helvetica";
const MONO = "Courier New";
const EMU_PER_PX = 9525;
const MAX_IMAGE_EMU = Math.round(6.1 * 914400);

export const esc = (s) => String(s).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const isMetadata = (block) => {
  const lines = block.split(/\r?\n/).filter((l) => l.trim());
  const key = /^(?:"[^"]*"|'[^']*'|[^\s#].*?):(\s|$)/;
  const markdown = /^(?:[>*+|`!\[]|\d+[.)]\s)/;
  return lines.some((l) => !l.startsWith("#") && key.test(l)) && lines.every((l) => l.startsWith("#") || /^\s+\S/.test(l) || /^-\s/.test(l) || (key.test(l) && !markdown.test(l)));
};

export const FRONTMATTER_NOTE = "the block between the opening --- lines starts with a # line, so it was read as frontmatter and left out; if that line is a heading, delete the --- lines to keep the block";

export function frontmatterNote(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  if (!m || !isMetadata(m[1])) return null;
  if (m[1].trimStart().startsWith("#")) return FRONTMATTER_NOTE;
  const labels = m[1].split(/\r?\n/).map((l) => l.match(/^([^\s#"'][^:]*):(?:\s|$)/)?.[1]).filter((k) => k && /^\p{Lu}|\s/u.test(k));
  return labels.length ? "the block between the opening --- lines was read as frontmatter and left out; if it is part of the text, delete the --- lines to keep it" : null;
}

export function splitFrontmatter(text) {
  const m = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n?/);
  if (!m || !isMetadata(m[1])) return { title: null, body: String(text) };
  const t = m[1].match(/^title:\s*(.+)$/m);
  return { title: t ? t[1].replace(/^["']|["']$/g, "").trim() : null, body: String(text).slice(m[0].length), ...(m[1].trimStart().startsWith("#") ? { commentFirst: true } : {}) };
}

export function parseInline(text, fmt = {}) {
  const out = [];
  const re = /(\x60+)([\s\S]+?)\1|!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|(?<![\w*])\*(?!\s)([\s\S]+?)(?<!\s)\*(?!\*)|(?<![\w_])_(?!\s)([\s\S]+?)(?<!\s)_(?![\w_])/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ ...fmt, text: text.slice(last, m.index) });
    if (m[1]) out.push({ ...fmt, text: m[2], code: true });
    else if (m[4] !== undefined) out.push({ ...fmt, image: m[4], alt: m[3] });
    else if (m[6] !== undefined) out.push(...parseInline(m[5], { ...fmt, link: m[6] }));
    else if (m[7] !== undefined || m[8] !== undefined) out.push(...parseInline(m[7] ?? m[8], { ...fmt, bold: true }));
    else if (m[9] !== undefined) out.push(...parseInline(m[9], { ...fmt, strike: true }));
    else out.push(...parseInline(m[10] ?? m[11], { ...fmt, italic: true }));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ ...fmt, text: text.slice(last) });
  return out.filter((r) => r.image || r.text);
}

const isTableRow = (l) => l.trim() !== "" && /(?<!\\)\|/.test(l);
const isTableSep = (l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);
const cells = (l) => l.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));

export function parseBlocks(md) {
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) { blocks.push({ type: "p", text: para.join(" ") }); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(\x60{3,}|~{3,})/);
    if (fence) {
      flush();
      const body = [];
      const closer = new RegExp("^\\s*" + (fence[1][0] === "~" ? "~" : "\\x60") + "{" + fence[1].length + ",}\\s*$");
      for (i++; i < lines.length && !closer.test(lines[i]); i++) body.push(lines[i]);
      blocks.push({ type: "code", lines: body });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) { flush(); blocks.push({ type: "h", level: Math.min(h[1].length, 4), text: h[2] }); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); blocks.push({ type: "hr" }); continue; }
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1]) && lines[i + 1].includes("|")) {
      flush();
      const rows = [cells(line)];
      for (i += 2; i < lines.length && isTableRow(lines[i]); i++) rows.push(cells(lines[i]));
      i--;
      blocks.push({ type: "table", rows });
      continue;
    }
    const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      flush();
      const ordered = /\d/.test(li[2]);
      const prev = blocks[blocks.length - 1];
      const item = { level: Math.min(Math.floor(li[1].replace(/\t/g, "    ").length / 2), 8), text: li[3] };
      if (prev && prev.type === "list" && prev.ordered === ordered && !prev.closed) prev.items.push(item);
      else blocks.push({ type: "list", ordered, items: [item] });
      continue;
    }
    if (/^\s*>/.test(line)) { flush(); const prev = blocks[blocks.length - 1]; const t = line.replace(/^\s*>\s?/, ""); if (prev && prev.type === "quote") prev.text += " " + t; else blocks.push({ type: "quote", text: t }); continue; }
    const prev = blocks[blocks.length - 1];
    if (!para.length && prev && prev.type === "list" && /^\s{2,}\S/.test(line)) { prev.items[prev.items.length - 1].text += " " + line.trim(); continue; }
    para.push(line.trim());
  }
  flush();
  return blocks;
}

export function imageSize(buf) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { type: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 9 < buf.length;) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { type: "jpeg", width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

export function buildDocx(markdown, { baseDir = ".", title } = {}) {
  const fm = splitFrontmatter(markdown);
  const docTitle = title || fm.title || null;
  const rels = [];
  const media = [];
  const warnings = [];
  const nums = [];
  const relId = (type, target, external) => { const id = "rId" + (rels.length + 10); rels.push({ id, type, target, external }); return id; };

  const runXml = (r) => {
    if (r.image) return imageXml(r);
    const props = [r.code ? '<w:rFonts w:ascii="' + MONO + '" w:hAnsi="' + MONO + '" w:cs="' + MONO + '"/>' : "", r.bold ? "<w:b/>" : "", r.italic ? "<w:i/>" : "", r.strike ? "<w:strike/>" : "", r.link ? '<w:rStyle w:val="Hyperlink"/>' : "", r.code ? '<w:sz w:val="20"/>' : ""].join("");
    const pieces = r.text.split("\n").map((t) => '<w:t xml:space="preserve">' + esc(t) + "</w:t>").join("<w:br/>");
    const run = "<w:r>" + (props ? "<w:rPr>" + props + "</w:rPr>" : "") + pieces + "</w:r>";
    if (r.link && /^(https?:|mailto:)/i.test(r.link)) return '<w:hyperlink r:id="' + relId("hyperlink", r.link, true) + '">' + run + "</w:hyperlink>";
    if (r.link) return run + '<w:r><w:t xml:space="preserve"> (' + esc(r.link) + ")</w:t></w:r>";
    return run;
  };
  const imageXml = (r) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(r.image)) { warnings.push("remote image not embedded: " + r.image); return '<w:r><w:t xml:space="preserve">[image: ' + esc(r.alt || r.image) + " (" + esc(r.image) + ")]</w:t></w:r>"; }
    const path = isAbsolute(r.image) ? r.image : resolve(baseDir, safeDecode(r.image));
    const buf = existsSync(path) ? readFileSync(path) : null;
    const size = buf && imageSize(buf);
    if (!size) { warnings.push(buf ? "unsupported image type (use PNG or JPEG): " + r.image : "image not found: " + r.image); return '<w:r><w:t xml:space="preserve">[image: ' + esc(r.alt || r.image) + "]</w:t></w:r>"; }
    const n = media.length + 1;
    const name = "image" + n + "." + (size.type === "png" ? "png" : "jpeg");
    media.push({ name, data: buf });
    const rid = relId("image", "media/" + name);
    let cx = size.width * EMU_PER_PX, cy = size.height * EMU_PER_PX;
    if (cx > MAX_IMAGE_EMU) { cy = Math.round(cy * MAX_IMAGE_EMU / cx); cx = MAX_IMAGE_EMU; }
    return '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="' + cx + '" cy="' + cy + '"/><wp:docPr id="' + n + '" name="Picture ' + n + '" descr="' + esc(r.alt || "") + '"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="' + n + '" name="' + name + '"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="' + rid + '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  };
  const para = (text, pPr = "") => "<w:p>" + (pPr ? "<w:pPr>" + pPr + "</w:pPr>" : "") + parseInline(text).map(runXml).join("") + "</w:p>";

  const body = [];
  for (const b of parseBlocks(fm.body)) {
    if (b.type === "h") body.push(para(b.text, '<w:pStyle w:val="Heading' + b.level + '"/>'));
    else if (b.type === "p") body.push(para(b.text));
    else if (b.type === "quote") body.push(para(b.text, '<w:pStyle w:val="Quote"/>'));
    else if (b.type === "hr") body.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="000000"/></w:pBdr></w:pPr></w:p>');
    else if (b.type === "code") body.push(...(b.lines.length ? b.lines : [""]).map((l) => '<w:p><w:pPr><w:pStyle w:val="Code"/></w:pPr><w:r><w:t xml:space="preserve">' + esc(l) + "</w:t></w:r></w:p>"));
    else if (b.type === "list") {
      const numId = nums.length + 1;
      nums.push(b.ordered ? 2 : 1);
      for (const it of b.items) body.push(para(it.text, '<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="' + it.level + '"/><w:numId w:val="' + numId + '"/></w:numPr>'));
    } else if (b.type === "table") {
      const width = Math.max(...b.rows.map((r) => r.length));
      const border = (s) => "<w:" + s + ' w:val="single" w:sz="4" w:space="0" w:color="000000"/>';
      const rows = b.rows.map((r, ri) => "<w:tr>" + (ri === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : "") + Array.from({ length: width }, (_, ci) => "<w:tc><w:tcPr><w:vAlign w:val=\"top\"/></w:tcPr>" + "<w:p>" + parseInline(r[ci] ?? "").map((x) => runXml(ri === 0 ? { ...x, bold: true } : x)).join("") + "</w:p></w:tc>").join("") + "</w:tr>");
      body.push('<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>' + ["top", "bottom", "insideH"].map(border).join("") + '</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>' + ('<w:gridCol w:w="' + Math.floor(8784 / width) + '"/>').repeat(width) + "</w:tblGrid>" + rows.join("") + "</w:tbl>");
      body.push("<w:p/>");
    }
  }

  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
  const document = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ' + NS + "><w:body>" + body.join("") + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1728" w:bottom="1440" w:left="1728" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>';
  const rPr = (sz, bold) => '<w:rPr><w:rFonts w:ascii="' + FONT + '" w:hAnsi="' + FONT + '" w:cs="' + FONT + '"/>' + (bold ? "<w:b/>" : "") + '<w:color w:val="000000"/><w:sz w:val="' + sz + '"/><w:szCs w:val="' + sz + '"/></w:rPr>';
  const heading = (n, sz, before) => '<w:style w:type="paragraph" w:styleId="Heading' + n + '"><w:name w:val="heading ' + n + '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="' + before + '" w:after="120"/><w:jc w:val="left"/><w:outlineLvl w:val="' + (n - 1) + '"/></w:pPr>' + rPr(sz, true) + "</w:style>";
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault>' + rPr(22, false) + '</w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/><w:jc w:val="left"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>' + rPr(22, false) + "</w:style>" +
    heading(1, 44, 360) + heading(2, 32, 320) + heading(3, 26, 280) + heading(4, 22, 240) +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="80"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="567"/></w:pPr><w:rPr><w:i/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="284"/></w:pPr><w:rPr><w:rFonts w:ascii="' + MONO + '" w:hAnsi="' + MONO + '" w:cs="' + MONO + '"/><w:sz w:val="20"/></w:rPr></w:style>' +
    '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="000000"/><w:u w:val="single"/></w:rPr></w:style></w:styles>';
  const level = (i, fmt, text) => '<w:lvl w:ilvl="' + i + '"><w:start w:val="1"/><w:numFmt w:val="' + fmt + '"/><w:lvlText w:val="' + text + '"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="' + (360 * (i + 1) + 360) + '" w:hanging="360"/></w:pPr>' + (fmt === "bullet" ? '<w:rPr><w:rFonts w:ascii="' + FONT + '" w:hAnsi="' + FONT + '"/></w:rPr>' : "") + "</w:lvl>";
  const bullets = ["\u2022", "\u25e6", "\u25aa"];
  const numbering = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:abstractNum w:abstractNumId="1">' + Array.from({ length: 9 }, (_, i) => level(i, "bullet", bullets[i % 3])).join("") + "</w:abstractNum>" +
    '<w:abstractNum w:abstractNumId="2">' + Array.from({ length: 9 }, (_, i) => level(i, ["decimal", "lowerLetter", "lowerRoman"][i % 3], "%" + (i + 1) + ".")).join("") + "</w:abstractNum>" +
    nums.map((abs, i) => '<w:num w:numId="' + (i + 1) + '"><w:abstractNumId w:val="' + abs + '"/>' + (abs === 2 ? '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride>' : "") + "</w:num>").join("") + "</w:numbering>";
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
  const docRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + R + 'styles" Target="styles.xml"/><Relationship Id="rId2" Type="' + R + 'numbering" Target="numbering.xml"/>' +
    rels.map((r) => '<Relationship Id="' + r.id + '" Type="' + R + r.type + '" Target="' + esc(r.target) + '"' + (r.external ? ' TargetMode="External"' : "") + "/>").join("") + "</Relationships>";
  const files = [
    ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'],
    ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="' + R + 'officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>'],
    ["docProps/core.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">' + (docTitle ? "<dc:title>" + esc(docTitle) + "</dc:title>" : "") + "</cp:coreProperties>"],
    ["word/document.xml", document],
    ["word/styles.xml", styles],
    ["word/numbering.xml", numbering],
    ["word/_rels/document.xml.rels", docRels],
    ...media.map((m) => ["word/media/" + m.name, m.data]),
  ];
  return { zip: zip(files), warnings, title: docTitle, images: media.length };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
export function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

export function zip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const packed = deflateRawSync(data);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0, 10); head.writeUInt16LE(0x21, 12); head.writeUInt32LE(crc, 14); head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26); head.writeUInt16LE(0, 28);
    locals.push(head, nameBuf, packed);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0x21, 14); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(packed.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cenSize = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cenSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

export function hasLoginUrl(text) {
  const s = String(text).replace(/\bmailto:\S+/gi, "");
  for (const m of s.matchAll(/(?:\b([a-z][a-z0-9+.-]*):)?\/\/([^\s/?#()<>"'\]]+)/gi)) {
    const at = m[2].lastIndexOf("@");
    if (at <= 0) continue;
    let user = m[2].slice(0, at);
    try { user = decodeURIComponent(user); } catch {}
    if (!/^(ssh|git|git\+ssh|sftp)$/i.test(m[1] || "") || !/^[\w.-]+$/.test(user)) return true;
  }
  return false;
}

const safeDecode = (p) => { try { return decodeURI(p); } catch { return p; } };

export function makeDoc(input, output, { title } = {}) {
  if (!existsSync(input)) return { ok: false, error: "input file not found: " + input };
  if (extname(output).toLowerCase() !== ".docx") return { ok: false, error: "the output file name must end in .docx" };
  const source = readFileSync(input, "utf8");
  if (hasLoginUrl(source)) return { ok: false, error: "a link or image address in the file carries a login (a name or password before the @); remove it before making a document someone else will open" };
  const note = frontmatterNote(source);
  if (note) console.error(input + ": " + note);
  const r = buildDocx(source, { baseDir: dirname(resolve(input)), title });
  const out = resolve(output);
  mkdirSync(dirname(out), { recursive: true });
  const tmp = out + ".tmp-" + process.pid;
  try { writeFileSync(tmp, r.zip); renameSync(tmp, out); } finally { rmSync(tmp, { force: true }); }
  return { ok: true, path: out, bytes: r.zip.length, title: r.title, images: r.images, warnings: r.warnings, ...(note ? { note } : {}) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--title");
  const title = i >= 0 ? args.splice(i, 2)[1] : undefined;
  if (args.length !== 2) { console.error("usage: make-doc.mjs <input.md> <output.docx> [--title <document title>]"); process.exit(2); }
  try {
    const r = makeDoc(args[0], args[1], { title });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? (r.warnings?.length ? 3 : 0) : 1);
  } catch (e) { console.error(e.message); process.exit(1); }
}
