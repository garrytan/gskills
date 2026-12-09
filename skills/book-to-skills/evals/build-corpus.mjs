#!/usr/bin/env node
// Deterministic clean-room multi-book synthetic corpus generator (zero network, zero undeclared env).
// Materializes 3 full-scale (168-180 page equivalent) engineering manuals from spec-data/corpus-specs.json:
//   1. cryo-manifold-ops.epub     (W3C EPUB 3.3 ZIP with <!DOCTYPE html>, &nbsp;, &mdash;, skipped raster entries)
//   2. vesper-pdn-handbook.pdf    (168-page mixed-layer PDF with 6 rasterized header-only OCR pages)
//   3. granite-kv-handbook.md     (CommonMark multi-chapter engineering handbook)

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { writeZipArchive } from "../../../lib/core/converters.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SPECS_PATH = join(HERE, "spec-data", "corpus-specs.json");

function sha256Buf(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapePdfText(str) {
  return String(str)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

// Deterministic domain-rich filler paragraphs (unique per manual/chapter/page/slot so verbatim quotes stay unique
// and BM25 lexical distribution reflects real 170-page engineering handbooks rather than repeated boilerplate).
function buildPageBody(manual, chapter, pageIndexInChapter, globalPageNum) {
  const lines = [];
  const subtopics = {
    "cryo-manifold-ops": [
      "cryogenic feedline cooldown profile", "vacuum-jacketed annular pressure monitoring",
      "austenitic weld-neck thermal contraction", "helium bleed manifold instrumentation",
      "subcooled propellant transfer staging", "cryostat bay purge verification",
      "relief header exhaust backpressure modeling", "elastomer vs fluoropolymer seat creep",
      "inlet strainer differential tracking", "chill-down acoustic emission logging"
    ],
    "vesper-pdn-handbook": [
      "multilayer copper plane impedance sweep", "power-stage switching node damping",
      "busbar bolted joint contact resistance", "thin-core dielectric breakdown margin",
      "high-current transient step response", "thermal via array heat spreading",
      "polymers versus ceramic decoupling impedance", "hot-swap gate drive slew shaping",
      "cold-plate manifold coolant delta-T", "reflow oven peak profile qualification"
    ],
    "granite-kv-handbook": [
      "write-ahead log segment rotation", "raft leader heartbeat round-trip tracking",
      "level-zero compaction backlog smoothing", "memtable arena allocation pacing",
      "nvme zoned namespace append alignment", "snapshot chunk checksum verification",
      "bloom filter probe cache locality", "follower catch-up backpressure gating",
      "quorum read-index barrier batching", "crash replay manifest recovery verification"
    ]
  }[manual.slug] || ["subsystem verification procedure"];

  const idx = (chapter.num * 31 + pageIndexInChapter * 7 + globalPageNum) % subtopics.length;
  const topicA = subtopics[idx];
  const topicB = subtopics[(idx + 3) % subtopics.length];
  const refCode = manual.slug.slice(0, 3).toUpperCase() + "-CH" + String(chapter.num).padStart(2, "0") + "-P" + String(globalPageNum).padStart(3, "0");
  const sampleVal1 = (12.5 + ((chapter.num * 13 + pageIndexInChapter * 5) % 40) * 0.35).toFixed(2);
  const sampleVal2 = (1.15 + ((chapter.num * 7 + pageIndexInChapter * 11) % 30) * 0.08).toFixed(2);
  const sampleCycles = 25 + ((chapter.num * 17 + globalPageNum * 3) % 90);

  lines.push(
    `Section ${chapter.num}.${pageIndexInChapter + 1} (${refCode}): Engineering review of ${topicA} within ${chapter.title}. ` +
    `Baseline verification records nominal operating observations across ${sampleCycles} test cycles, correlating ${topicB} behavior against acceptance window index ${sampleVal1} and margin ratio ${sampleVal2}. ` +
    `Field engineers log baseline telemetry prior to shifting steady-state operating points, cross-checking instrumentation zero drift, connector integrity, and ambient reference stability before signing off the shift sheet.`
  );
  lines.push(
    `Procedure ${refCode}-A: Confirm assembly revision markings, inspect sensor calibration certificates, and compare observed steady-state drift (${sampleVal2} nominal factor) against the qualification envelope established during factory acceptance runs for ${topicA}. ` +
    `Document any non-conformance tag alongside lot traceability codes and verify secondary interlock status before transitioning to the next verification stage.`
  );
  lines.push(
    `Checklist ${refCode}-B: (1) Confirm isolation boundary state and zero residual energy; (2) record pre-test ambient reference and instrument baseline offset; (3) execute stepped ramp observation for ${topicB} while logging peak excursion against target index ${sampleVal1}; (4) archive signed verification summary in the engineering release packet.`
  );
  return lines;
}

function buildEpubManual(manual, outPath) {
  const entries = [];
  entries.push({ name: "mimetype", data: Buffer.from("application/epub+zip", "utf8"), compress: false });
  entries.push({
    name: "META-INF/container.xml",
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`,
      "utf8"
    )
  });

  const manifestItems = [];
  const spineItems = [];
  let globalPage = 1;
  let totalWords = 0;

  for (const ch of manual.chapters) {
    const fname = `ch${String(ch.num).padStart(2, "0")}.xhtml`;
    manifestItems.push(`    <item id="ch${ch.num}" href="${fname}" media-type="application/xhtml+xml"/>`);
    spineItems.push(`    <itemref idref="ch${ch.num}"/>`);

    const blocks = [];
    blocks.push(`<h1>Chapter ${ch.num}: ${escapeXml(ch.title)}</h1>`);
    for (let p = 0; p < ch.pages; p++) {
      const pageNum = globalPage++;
      blocks.push(`<h2>Page ${pageNum} &mdash; ${escapeXml(ch.title)} (Part ${p + 1})</h2>`);
      if (p === 2 && ch.anchor_blocks[0]) {
        blocks.push(`<p class="invariant">${escapeXml(ch.anchor_blocks[0])}</p>`);
      }
      if (p === Math.min(ch.pages - 3, 8) && ch.anchor_blocks[1]) {
        blocks.push(`<p class="invariant">${escapeXml(ch.anchor_blocks[1])}</p>`);
      }
      for (const para of buildPageBody(manual, ch, p, pageNum)) {
        blocks.push(`<p>${escapeXml(para)}&nbsp;</p>`);
      }
    }

    const xhtml = `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
<head><title>Chapter ${ch.num}: ${escapeXml(ch.title)}</title></head>
<body>
${blocks.join("\n")}
</body>
</html>
`;
    totalWords += xhtml.replace(/<[^>]+>/g, " ").trim().split(/\s+/).length;
    entries.push({ name: "OEBPS/" + fname, data: Buffer.from(xhtml, "utf8") });
  }

  for (const asset of manual.epub_skipped_assets || []) {
    const buf = Buffer.alloc(asset.bytes, 0x5a);
    entries.push({ name: asset.path, data: buf });
    manifestItems.push(`    <item id="asset-${manifestItems.length}" href="${asset.path.replace(/^OEBPS\//, "")}" media-type="application/octet-stream"/>`);
  }

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:gskills:synthetic:${manual.slug}</dc:identifier>
    <dc:title>${escapeXml(manual.title)}</dc:title>
    <dc:language>en</dc:language>
    <dc:date>${manual.edition_year}-01-15</dc:date>
  </metadata>
  <manifest>
${manifestItems.join("\n")}
  </manifest>
  <spine>
${spineItems.join("\n")}
  </spine>
</package>
`;
  entries.push({ name: "OEBPS/content.opf", data: Buffer.from(opf, "utf8") });

  const zipBuf = writeZipArchive(entries);
  writeFileSync(outPath, zipBuf);
  return {
    slug: manual.slug,
    format: "epub",
    path: outPath,
    bytes: zipBuf.length,
    sha256: sha256Buf(zipBuf),
    pages_equivalent: globalPage - 1,
    words: totalWords,
    estimated_tokens: Math.round(totalWords * 1.33)
  };
}

// Render crisp high-contrast 200-DPI grayscale raster image for scanned PDF pages via Python PIL
// so real Stage-1 per-page OCR (pdftoppm + tesseract) recovers 100% of planted table invariants.
function renderOcrPageGrayscaleRaw(lines, width = 1650, height = 2100) {
  const pyCode = `
import sys, json
from PIL import Image, ImageDraw, ImageFont
payload = json.loads(sys.stdin.read())
w, h = payload["width"], payload["height"]
img = Image.new("L", (w, h), 255)
draw = ImageDraw.Draw(img)
font_paths = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
]
font = None
for fp in font_paths:
    try:
        font = ImageFont.truetype(fp, 30)
        break
    except Exception:
        pass
if font is None:
    raise RuntimeError("Pinned monospace TrueType font (DejaVuSansMono.ttf or LiberationMono-Regular.ttf) is required for deterministic OCR raster rendering")
y = 140
for line in payload["lines"]:
    draw.text((90, y), line, fill=0, font=font)
    y += 58
sys.stdout.buffer.write(img.tobytes())
`;
  const res = spawnSync("python3", ["-c", pyCode], {
    input: JSON.stringify({ width, height, lines }),
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.status !== 0) {
    throw new Error("PIL raster render failed: " + String(res.stderr || res.error));
  }
  return { width, height, raw: res.stdout };
}

function wrapLine(text, maxChars = 88) {
  const words = String(text).split(/\s+/);
  const out = [];
  let cur = "";
  for (const w of words) {
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= maxChars) cur += " " + w;
    else { out.push(cur); cur = w; }
  }
  if (cur) out.push(cur);
  return out;
}

function buildMixedPdfManual(manual, outPath) {
  // Build a genuine 168-page PDF where 162 pages have vector text streams and 6 critical pages
  // have ONLY an 18-char header in the text layer + a high-resolution rasterized Image XObject.
  const objects = [];
  const addObj = (bodyBuf) => {
    objects.push(Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(bodyBuf, "latin1"));
    return objects.length;
  };

  const catalogId = addObj(""); // 1
  const pagesId = addObj("");   // 2
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 3

  const ocrMap = new Map();
  for (const ch of manual.chapters) {
    if (ch.ocr_page) ocrMap.set(ch.ocr_page, ch);
  }

  const pageIds = [];
  let globalPage = 1;
  let totalWords = 0;

  for (const ch of manual.chapters) {
    for (let p = 0; p < ch.pages; p++) {
      const pageNum = globalPage++;
      if (ocrMap.has(pageNum)) {
        // Scanned page: ONLY a 16-char selectable text header ("Vesper-4 Rev 4.2") + full raster PNG image XObject!
        const ocrCh = ocrMap.get(pageNum);
        const { width, height, raw } = renderOcrPageGrayscaleRaw(ocrCh.ocr_lines);
        const compressed = deflateSync(raw, { level: 6 });
        const imgHeader = Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
          "latin1"
        );
        const imgFooter = Buffer.from("\nendstream", "latin1");
        const imgId = addObj(Buffer.concat([imgHeader, compressed, imgFooter]));

        // Keep raw text layer to exact 16-char header so naive skip-text OCR skips it while per-page gate flags it!
        const streamStr = [
          "q",
          "612 0 0 792 0 0 cm",
          "/Im0 Do",
          "Q",
          "BT",
          "/F1 9 Tf",
          "40 768 Td",
          "(Vesper-4 Rev 4.2) Tj",
          "ET"
        ].join("\n");
        const contentId = addObj(`<< /Length ${Buffer.byteLength(streamStr, "latin1")} >>\nstream\n${streamStr}\nendstream`);
        const pageId = addObj(
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`
        );
        pageIds.push(pageId);
        totalWords += ocrCh.ocr_lines.join(" ").split(/\s+/).length;
      } else {
        const textLines = [];
        textLines.push(`Vesper-4 Platform Handbook - Chapter ${ch.num}: ${ch.title} (Page ${pageNum})`);
        if (p === 2 && ch.anchor_blocks[0]) {
          textLines.push("");
          textLines.push(...wrapLine(ch.anchor_blocks[0], 86));
        }
        if (p === Math.min(ch.pages - 3, 7) && ch.anchor_blocks[1]) {
          textLines.push("");
          textLines.push(...wrapLine(ch.anchor_blocks[1], 86));
        }
        for (const para of buildPageBody(manual, ch, p, pageNum)) {
          textLines.push("");
          textLines.push(...wrapLine(para, 86));
        }

        const ops = ["BT", "/F1 10 Tf", "42 748 Td", "13 TL"];
        let first = true;
        for (const ln of textLines.slice(0, 50)) {
          const esc = escapePdfText(ln);
          if (first) { ops.push(`(${esc}) Tj`); first = false; }
          else ops.push(`T* (${esc}) Tj`);
        }
        ops.push("ET");
        const streamBuf = Buffer.from(ops.join("\n"), "latin1");
        const compressed = deflateSync(streamBuf, { level: 6 });
        const contentObj = Buffer.concat([
          Buffer.from(`<< /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`, "latin1"),
          compressed,
          Buffer.from("\nendstream", "latin1")
        ]);
        const contentId = addObj(contentObj);
        const pageId = addObj(
          `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`
        );
        pageIds.push(pageId);
        totalWords += textLines.join(" ").trim().split(/\s+/).length;
      }
    }
  }

  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, "latin1");
  objects[pagesId - 1] = Buffer.from(
    `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] >>`,
    "latin1"
  );

  const chunks = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "binary")];
  const offsets = [0];
  let bytePos = chunks[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(bytePos);
    const head = Buffer.from(`${i + 1} 0 obj\n`, "latin1");
    const tail = Buffer.from("\nendobj\n", "latin1");
    chunks.push(head, objects[i], tail);
    bytePos += head.length + objects[i].length + tail.length;
  }

  const xrefPos = bytePos;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(String(offsets[i]).padStart(10, "0") + " 00000 n \n");
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(Buffer.from(xrefLines.join("") + trailer, "latin1"));

  const pdfBuf = Buffer.concat(chunks);
  writeFileSync(outPath, pdfBuf);
  return {
    slug: manual.slug,
    format: "pdf",
    path: outPath,
    bytes: pdfBuf.length,
    sha256: sha256Buf(pdfBuf),
    pages_equivalent: pageIds.length,
    scanned_ocr_pages: manual.scanned_ocr_pages,
    words: totalWords,
    estimated_tokens: Math.round(totalWords * 1.33)
  };
}

function buildMarkdownManual(manual, outPath) {
  const parts = [`# ${manual.title}\n\nEdition: ${manual.edition_year}\n`];
  let globalPage = 1;
  let totalWords = 0;

  for (const ch of manual.chapters) {
    parts.push(`\n## Chapter ${ch.num}: ${ch.title}\n`);
    for (let p = 0; p < ch.pages; p++) {
      const pageNum = globalPage++;
      parts.push(`\n### Page ${pageNum} - ${ch.title} (Section ${ch.num}.${p + 1})\n`);
      if (p === 2 && ch.anchor_blocks[0]) parts.push(`\n${ch.anchor_blocks[0]}\n`);
      if (p === Math.min(ch.pages - 4, 6) && ch.anchor_blocks[1]) parts.push(`\n${ch.anchor_blocks[1]}\n`);
      if (p === Math.min(ch.pages - 2, 10) && ch.anchor_blocks[2]) parts.push(`\n${ch.anchor_blocks[2]}\n`);
      for (const para of buildPageBody(manual, ch, p, pageNum)) {
        parts.push(`\n${para}\n`);
      }
    }
  }
  const md = parts.join("");
  const buf = Buffer.from(md, "utf8");
  writeFileSync(outPath, buf);
  totalWords = md.trim().split(/\s+/).length;
  return {
    slug: manual.slug,
    format: "markdown",
    path: outPath,
    bytes: buf.length,
    sha256: sha256Buf(buf),
    pages_equivalent: globalPage - 1,
    words: totalWords,
    estimated_tokens: Math.round(totalWords * 1.33)
  };
}

export function buildCorpus(outDir) {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const specs = JSON.parse(readFileSync(SPECS_PATH, "utf8"));
  const results = [];
  for (const manual of specs.manuals) {
    if (manual.format === "epub") {
      results.push(buildEpubManual(manual, join(absOut, manual.slug + ".epub")));
    } else if (manual.format === "pdf") {
      results.push(buildMixedPdfManual(manual, join(absOut, manual.slug + ".pdf")));
    } else if (manual.format === "markdown") {
      results.push(buildMarkdownManual(manual, join(absOut, manual.slug + ".md")));
    }
  }
  const manifest = {
    schema_version: 1,
    specs_sha256: sha256Buf(readFileSync(SPECS_PATH)),
    manuals: results
  };
  writeFileSync(join(absOut, "corpus-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const idx = process.argv.indexOf("--out");
  const outDir = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
  if (!outDir) {
    console.error("Usage: node build-corpus.mjs --out <dir>");
    process.exit(2);
  }
  const manifest = buildCorpus(outDir);
  console.log(JSON.stringify(manifest, null, 2));
}
