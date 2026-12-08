import { describe, expect, test } from "bun:test";
import { randomFillSync } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import {
  OoxmlZipError,
  READER_LIMITS,
  WRITER_LIMITS,
  assertSafeXml,
  crc32,
  escapeXml,
  parseXmlAttrs,
  readZip,
  unescapeXml,
  validateEntryName,
  validateOoxmlPackage,
  writeZip,
  xmlTag,
} from "../../lib/ooxml-zip.mjs";

// Helper to craft raw/adversarial ZIP buffers bypassing writeZip's own checks.
function buildRawZip(rawEntries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of rawEntries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const lfhNameBuf = Buffer.from(e.lfhName ?? e.name, "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? "", "utf8");
    const method = e.method ?? 8;
    const packed = e.rawPacked ?? (method === 8 ? deflateRawSync(data) : data);
    const crc = e.crc ?? crc32(data);
    const compSize = e.compSize ?? packed.length;
    const uncompSize = e.uncompSize ?? data.length;
    const flags = e.flags ?? 0x0800;
    const hasDataDesc = Boolean(flags & 0x0008);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(e.lfhMethod ?? method, 8);
    lfh.writeUInt32LE(hasDataDesc ? 0 : (e.lfhCrc ?? crc), 14);
    lfh.writeUInt32LE(hasDataDesc ? 0 : (e.lfhCompSize ?? compSize), 18);
    lfh.writeUInt32LE(hasDataDesc ? 0 : (e.lfhUncompSize ?? uncompSize), 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    locals.push(lfh, lfhNameBuf, packed);

    let extraLen = 0;
    if (hasDataDesc) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compSize, 8);
      dd.writeUInt32LE(uncompSize, 12);
      locals.push(dd);
      extraLen = 16;
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compSize, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += 30 + lfhNameBuf.length + packed.length + extraLen;
  }
  const cdSize = central.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(rawEntries.length, 8);
  eocd.writeUInt16LE(rawEntries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, eocd]);
}

function expectZipError(fn, code) {
  let err;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(OoxmlZipError);
  expect(err.code).toBe(code);
  return err;
}

describe("lib/ooxml-zip.mjs", () => {
  test("reader limits derive directly from writer limits with 1 MiB ratio threshold", () => {
    expect(READER_LIMITS.maxEntries).toBe(WRITER_LIMITS.maxEntries);
    expect(READER_LIMITS.maxEntryBytes).toBe(WRITER_LIMITS.maxEntryBytes);
    expect(READER_LIMITS.maxTotalUncompressedBytes).toBe(WRITER_LIMITS.maxTotalUncompressedBytes);
    expect(READER_LIMITS.maxXmlDepth).toBe(WRITER_LIMITS.maxXmlDepth);
    expect(READER_LIMITS.maxRatio).toBe(100);
    expect(READER_LIMITS.ratioMinEntryBytes).toBe(1024 * 1024);
  });

  test("writeZip and readZip round-trip DEFLATE, STORE, binary media, empty entries, and UTF-8 names deterministically", () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const entries = [
      ["[Content_Types].xml", '<?xml version="1.0"?><Types/>'],
      ["xl/worksheets/sheet1.xml", "<worksheet>" + "<row/>".repeat(50) + "</worksheet>"],
      ["ppt/media/image1.png", pngBytes],
      ["notes/café.txt", "héllo world"],
      ["empty.txt", ""],
    ];
    const zip1 = writeZip(entries);
    const zip2 = writeZip(entries);
    expect(zip1.equals(zip2)).toBe(true);

    const parsed = readZip(zip1, { validateXml: true });
    expect(parsed.names).toEqual(entries.map(([n]) => n));
    expect(parsed.entries.get("ppt/media/image1.png").equals(pngBytes)).toBe(true);
    expect(parsed.entries.get("notes/café.txt").toString("utf8")).toBe("héllo world");
    expect(parsed.entries.get("empty.txt").length).toBe(0);
    expect(parsed.totalBytes).toBeGreaterThan(0);
  });

  test("readZip properly handles ZIP data-descriptor flag (bit 3) archives", () => {
    const body = "<worksheet><sheetData><row r=\"1\"/></sheetData></worksheet>";
    const zip = buildRawZip([{ name: "xl/sheet1.xml", data: body, flags: 0x0808, method: 8 }]);
    const parsed = readZip(zip, { validateXml: true });
    expect(parsed.entries.get("xl/sheet1.xml").toString("utf8")).toBe(body);
  });

  test("rejects zip-slip path traversal, backslashes, absolute paths, drive letters, and duplicates in writer and reader", () => {
    const badNames = [
      "../escape.txt",
      "a/../../escape.txt",
      "/etc/hosts",
      "C:evil.txt",
      "xl\\workbook.xml",
      "xl/./workbook.xml",
      "xl//workbook.xml",
      "bad\x00name.xml",
      "dir/",
      "",
    ];
    for (const bad of badNames) {
      expectZipError(() => validateEntryName(bad), "ZIP_PATH_TRAVERSAL");
      expectZipError(() => writeZip([[bad, "x"]]), "ZIP_PATH_TRAVERSAL");
    }

    // Crafted raw ZIPs with traversal and duplicates rejected by readZip.
    expectZipError(() => readZip(buildRawZip([{ name: "../slip.txt", data: "x" }])), "ZIP_PATH_TRAVERSAL");
    expectZipError(() => readZip(buildRawZip([{ name: "a\\b.txt", data: "x" }])), "ZIP_PATH_TRAVERSAL");
    expectZipError(() => readZip(buildRawZip([{ name: "/abs.txt", data: "x" }])), "ZIP_PATH_TRAVERSAL");
    expectZipError(
      () => readZip(buildRawZip([{ name: "xl/workbook.xml", data: "<a/>" }, { name: "xl/workbook.xml", data: "<b/>" }])),
      "ZIP_DUPLICATE_ENTRY"
    );
    expectZipError(
      () => readZip(buildRawZip([{ name: "xl/workbook.xml", data: "<a/>" }, { name: "xl/Workbook.xml", data: "<b/>" }])),
      "ZIP_DUPLICATE_ENTRY"
    );
    expectZipError(
      () => writeZip([["xl/sheet1.xml", "<a/>"], ["xl/SHEET1.xml", "<b/>"]]),
      "ZIP_DUPLICATE_ENTRY"
    );
  });

  test("rejects CRC mismatch, LFH/CD mismatch, encrypted entries, unsupported methods, and corrupt buffers", () => {
    expectZipError(() => readZip(Buffer.from("not a zip")), "ZIP_INVALID");
    expectZipError(() => readZip(buildRawZip([{ name: "a.txt", data: "hello", crc: 0x12345678 }])), "ZIP_CRC_MISMATCH");
    expectZipError(() => readZip(buildRawZip([{ name: "a.txt", lfhName: "b.txt", data: "hello" }])), "ZIP_LFH_MISMATCH");
    expectZipError(() => readZip(buildRawZip([{ name: "a.txt", data: "hello", flags: 0x0001 }])), "ZIP_ENCRYPTED");
    expectZipError(() => readZip(buildRawZip([{ name: "a.txt", data: "hello", method: 99, rawPacked: Buffer.from("hello") }])), "ZIP_UNSUPPORTED_METHOD");
  });

  test("100:1 compression ratio cap applies ONLY to entries > 1 MiB: repetitive <=1 MiB sheet XML passes, >1 MiB zip bomb is rejected", () => {
    // Highly repetitive 768 KiB OOXML sheet compresses > 200:1, MUST pass because <= 1 MiB!
    const rowXml = '<row r="1"><c r="A1" t="n"><v>0</v></c></row>';
    const repeats = Math.floor((768 * 1024) / rowXml.length);
    const sheetXml = '<?xml version="1.0"?><worksheet><sheetData>' + rowXml.repeat(repeats) + "</sheetData></worksheet>";
    expect(Buffer.byteLength(sheetXml)).toBeLessThanOrEqual(1024 * 1024);
    const compressedRatio = Buffer.byteLength(sheetXml) / deflateRawSync(Buffer.from(sheetXml)).length;
    expect(compressedRatio).toBeGreaterThan(150);

    const sheetZip = writeZip([["xl/worksheets/sheet1.xml", sheetXml]]);
    const back = readZip(sheetZip, { validateXml: true });
    expect(back.entries.get("xl/worksheets/sheet1.xml").toString("utf8")).toBe(sheetXml);

    // > 1 MiB highly compressible entry (2 MiB of zeros, ratio > 1000:1) MUST be rejected with ZIP_BOMB_RATIO!
    const bombPayload = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const bombZip = buildRawZip([{ name: "sheet.xml", data: bombPayload }]);
    expectZipError(() => readZip(bombZip), "ZIP_BOMB_RATIO");
    const stored = writeZip([["sheet.xml", bombPayload]]);
    expect(stored.readUInt16LE(8)).toBe(0);
    expect(readZip(stored).entries.get("sheet.xml").equals(bombPayload)).toBe(true);

    // Forged small CD header hiding a large deflated payload is stopped by inflateRawSync maxOutputLength!
    const huge = Buffer.alloc(512 * 1024, 0x42);
    const packedHuge = deflateRawSync(huge);
    const forgedBomb = buildRawZip([{
      name: "forged.xml",
      data: huge,
      rawPacked: packedHuge,
      compSize: packedHuge.length,
      uncompSize: 1024, // lies about uncompressed size
      crc: crc32(huge),
    }]);
    expectZipError(() => readZip(forgedBomb, { limits: { maxEntryBytes: 64 * 1024 } }), "ZIP_LIMIT_ENTRY_BYTES");
  });

  test("round-trips valid archives built at max writer limits (500 entries and multi-10-MiB assets) and rejects limit + 1", () => {
    // 1. Exact maxEntries (500 entries) round-trips cleanly; 501 entries is refused.
    const maxCountEntries = Array.from({ length: WRITER_LIMITS.maxEntries }, (_, i) => [
      "part-" + String(i).padStart(4, "0") + ".xml",
      "<p id=\"" + i + "\"/>",
    ]);
    const zip500 = writeZip(maxCountEntries);
    const back500 = readZip(zip500, { validateXml: true });
    expect(back500.names).toHaveLength(WRITER_LIMITS.maxEntries);

    expectZipError(
      () => writeZip([...maxCountEntries, ["part-extra.xml", "<p/>"]]),
      "ZIP_LIMIT_ENTRIES"
    );

    // 2. Multi-asset deck exceeding the old 32 MiB cap (4 x 10 MiB binary assets = 40 MiB) round-trips cleanly!
    const asset10M = Buffer.alloc(10 * 1024 * 1024);
    randomFillSync(asset10M);
    const deckEntries = [
      ["[Content_Types].xml", '<?xml version="1.0"?><Types/>'],
      ["ppt/media/img1.png", asset10M],
      ["ppt/media/img2.png", asset10M],
      ["ppt/media/img3.png", asset10M],
      ["ppt/media/img4.png", asset10M],
    ];
    const bigDeck = writeZip(deckEntries);
    const bigBack = readZip(bigDeck, { validateXml: true });
    expect(bigBack.totalBytes).toBeGreaterThan(40 * 1024 * 1024);
    expect(bigBack.entries.get("ppt/media/img4.png").subarray(0, 64).equals(asset10M.subarray(0, 64))).toBe(true);

    // 3. Exact custom maxTotalUncompressedBytes passes; max + 1 fails on both writer and reader.
    const customLimits = { maxEntries: 10, maxEntryBytes: 4096, maxTotalUncompressedBytes: 8192 };
    const exactZip = writeZip([["a.bin", Buffer.alloc(4096, 1)], ["b.bin", Buffer.alloc(4096, 2)]], { limits: customLimits, compress: false });
    expect(readZip(exactZip, { limits: customLimits }).totalBytes).toBe(8192);
    expectZipError(
      () => writeZip([["a.bin", Buffer.alloc(4096, 1)], ["b.bin", Buffer.alloc(4097, 2)]], { limits: customLimits, compress: false }),
      "ZIP_LIMIT_ENTRY_BYTES"
    );
    expectZipError(
      () => writeZip([["a.bin", Buffer.alloc(4096, 1)], ["b.bin", Buffer.alloc(4096, 2)], ["c.bin", Buffer.alloc(1, 3)]], { limits: customLimits, compress: false }),
      "ZIP_LIMIT_TOTAL_BYTES"
    );
  });

  test("assertSafeXml rejects XXE, DOCTYPE, custom entities, deep nesting >64, and malformed XML while accepting valid OOXML", () => {
    expectZipError(
      () => assertSafeXml('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/hosts">]><root>&xxe;</root>'),
      "XML_XXE_FORBIDDEN"
    );
    expectZipError(
      () => assertSafeXml('<!ENTITY lol "lol"><root/>'),
      "XML_XXE_FORBIDDEN"
    );
    expectZipError(
      () => assertSafeXml("<root>&customEntity;</root>"),
      "XML_ENTITY_FORBIDDEN"
    );
    expectZipError(() => assertSafeXml("<root><a></b></root>"), "XML_MALFORMED");
    expectZipError(() => assertSafeXml("<root><a/></root><extra/>"), "XML_MALFORMED");
    expectZipError(() => assertSafeXml('<root a="1" a="2"/>'), "XML_MALFORMED");
    expectZipError(() => assertSafeXml("<root>\x00</root>"), "XML_MALFORMED");

    // Depth 64 passes; depth 65 fails.
    const nest = (d) => "<a>".repeat(d) + "ok" + "</a>".repeat(d);
    expect(assertSafeXml(nest(64))).toEqual({ ok: true, maxDepth: 64 });
    expectZipError(() => assertSafeXml(nest(65)), "XML_DEPTH_EXCEEDED");

    // Valid OOXML with comments, CDATA, quotes containing '>', predefined & numeric entities.
    const valid = '<?xml version="1.0" encoding="UTF-8"?><!-- ok --><root expr="a > b &amp; c" n="&#x20AC;"><![CDATA[<raw>&notanentity;]]><t>hi &lt;world&gt;</t></root>';
    expect(assertSafeXml(valid).ok).toBe(true);

    // XML builder and attribute helpers.
    const built = xmlTag("c", { r: "A1", t: "inlineStr", empty: undefined }, xmlTag("is", null, xmlTag("t", null, escapeXml('A & B < "C">'))));
    expect(assertSafeXml(built).ok).toBe(true);
    expect(parseXmlAttrs('r="A1" label="1 &amp; 2"')).toEqual({ r: "A1", label: "1 & 2" });
    expect(unescapeXml("1 &amp; 2 &lt; 3 &#x20AC;")).toBe("1 & 2 < 3 €");

    // readZip with validateXml: true rejects XXE inside an archive entry.
    const xxeZip = writeZip([["xl/workbook.xml", '<!DOCTYPE x><workbook/>']]);
    expectZipError(() => readZip(xxeZip, { validateXml: true }), "XML_XXE_FORBIDDEN");
  });

  test("validateOoxmlPackage verifies required parts, internal .rels resolution, and external link refusal", () => {
    const contentTypes = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>';
    const rootRels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
    const wbRels = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
    const pkg = readZip(writeZip([
      ["[Content_Types].xml", contentTypes],
      ["_rels/.rels", rootRels],
      ["xl/workbook.xml", "<workbook/>"],
      ["xl/_rels/workbook.xml.rels", wbRels],
      ["xl/worksheets/sheet1.xml", "<worksheet/>"],
    ]));
    expect(validateOoxmlPackage(pkg)).toEqual({ ok: true, xmlCount: 5, entryCount: 5, externalRels: [] });

    // Missing required part rejected.
    expectZipError(() => validateOoxmlPackage(readZip(writeZip([["xl/workbook.xml", "<workbook/>"]]))), "OOXML_MISSING_PART");

    // Broken internal relationship target rejected.
    const brokenRels = '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="t" Target="xl/missing.xml"/></Relationships>';
    expectZipError(
      () => validateOoxmlPackage(readZip(writeZip([["[Content_Types].xml", contentTypes], ["_rels/.rels", brokenRels]]))),
      "OOXML_BROKEN_REL"
    );

    // External relationship refused by default, allowed when allowExternalRels: true.
    const extRels = '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="t" Target="https://example.com/sheet.xlsx" TargetMode="External"/></Relationships>';
    const extPkg = readZip(writeZip([["[Content_Types].xml", contentTypes], ["_rels/.rels", extRels]]));
    expectZipError(() => validateOoxmlPackage(extPkg), "OOXML_EXTERNAL_REL");
    const allowed = validateOoxmlPackage(extPkg, { allowExternalRels: true });
    expect(allowed.externalRels).toHaveLength(1);
    expect(allowed.externalRels[0].target).toBe("https://example.com/sheet.xlsx");

    // Namespace-prefixed <r:Relationship> external target is also caught.
    const prefixedRels = '<?xml version="1.0"?><r:Relationships xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships"><r:Relationship Id="rId1" Type="t" Target="https://remote.invalid/tpl.dotx" TargetMode="External"/></r:Relationships>';
    const prefixedPkg = readZip(writeZip([
      ["[Content_Types].xml", contentTypes],
      ["_rels/.rels", rootRels],
      ["xl/workbook.xml", "<workbook/>"],
      ["xl/_rels/workbook.xml.rels", prefixedRels],
    ]));
    expectZipError(() => validateOoxmlPackage(prefixedPkg), "OOXML_EXTERNAL_REL");
    expect(validateOoxmlPackage(prefixedPkg, { allowExternalRels: true }).externalRels).toHaveLength(1);

    // Uppercase .RELS part name is also inspected case-insensitively.
    const upperPkg = readZip(writeZip([
      ["[Content_Types].xml", contentTypes],
      ["_rels/.rels", rootRels],
      ["xl/workbook.xml", "<workbook/>"],
      ["xl/_rels/workbook.xml.RELS", extRels],
    ]));
    expectZipError(() => validateOoxmlPackage(upperPkg), "OOXML_EXTERNAL_REL");
    expect(validateOoxmlPackage(upperPkg, { allowExternalRels: true }).externalRels).toHaveLength(1);

    // Comment opener '<!--' inside a PI or CDATA must never mask a following external Relationship.
    const piSmuggleRels = '<?xml version="1.0"?><?pi <!-- ?><Relationships><Relationship Id="rId1" Type="t" Target="https://remote.invalid/pi.dotx" TargetMode="External"/><!-- close --></Relationships>';
    const piPkg = readZip(writeZip([
      ["[Content_Types].xml", contentTypes],
      ["_rels/.rels", rootRels],
      ["xl/workbook.xml", "<workbook/>"],
      ["xl/_rels/workbook.xml.rels", piSmuggleRels],
    ]));
    expectZipError(() => validateOoxmlPackage(piPkg), "OOXML_EXTERNAL_REL");

    const cdataSmuggleRels = '<?xml version="1.0"?><Relationships><![CDATA[<!--]]><Relationship Id="rId1" Type="t" Target="https://remote.invalid/cdata.dotx" TargetMode="External"/><!-- close --></Relationships>';
    const cdataPkg = readZip(writeZip([
      ["[Content_Types].xml", contentTypes],
      ["_rels/.rels", rootRels],
      ["xl/workbook.xml", "<workbook/>"],
      ["xl/_rels/workbook.xml.rels", cdataSmuggleRels],
    ]));
    expectZipError(() => validateOoxmlPackage(cdataPkg), "OOXML_EXTERNAL_REL");
  });

  test("central directory counts must describe all records", () => {
    const archive = writeZip([["a", "a"], ["b", "b"]]);
    const eocd = archive.length - 22;
    archive.writeUInt16LE(1, eocd + 8);
    archive.writeUInt16LE(1, eocd + 10);
    expectZipError(() => readZip(archive), "ZIP_INVALID");
  });

  test("both XML validators read UTF-16 BOMs and reject invalid text", () => {
    const le = Buffer.from("\ufeff<Relationships/>", "utf16le");
    for (const data of [le, Buffer.from(le).swap16()]) {
      const zip = writeZip([["_rels/.rels", data], ["[Content_Types].xml", "<Types/>"]]);
      expect(validateOoxmlPackage(readZip(zip, { validateXml: true })).ok).toBe(true);
    }
    const invalid = writeZip([["part.xml", Buffer.from([60, 97, 62, 255, 60, 47, 97, 62])]]);
    expectZipError(() => readZip(invalid, { validateXml: true }), "XML_MALFORMED");
    expectZipError(() => validateOoxmlPackage(readZip(invalid), { requiredEntries: [] }), "XML_MALFORMED");
  });

  test("relationships need a nonempty target even with external references enabled", () => {
    for (const attrs of ["", ' Target=""', ' Target=" " TargetMode="External"']) {
      const rels = Buffer.from("<Relationships><Relationship" + attrs + "/></Relationships>");
      expectZipError(() => validateOoxmlPackage(new Map([["_rels/.rels", rels]]), {
        requiredEntries: [], allowExternalRels: true,
      }), "OOXML_BROKEN_REL");
    }
  });

  test("relationship paths decode individual URI segments but never encoded separators or dot segments", () => {
    const check = (target, mode = "") => validateOoxmlPackage(new Map([
      ["docs/_rels/main.xml.rels", Buffer.from(`<Relationships><Relationship Target="${target}" TargetMode="${mode}"/></Relationships>`)],
      ["docs/café notes.xml", Buffer.from("<doc/>")],
    ]), { requiredEntries: [] });
    expect(check(" caf%C3%A9%20notes.xml#intro ").ok).toBe(true);
    expectZipError(() => check("caf%C3%A9%20notes.xml", " External "), "OOXML_EXTERNAL_REL");
    for (const target of ["%2e%2e/notes.xml", "docs%2Fnotes.xml", "%00", "%zz", "%5c"]) {
      expectZipError(() => check(target), "OOXML_BROKEN_REL");
    }
  });

  test("readZip parses valid ZIP64 archives and rejects malformed or overflowing ZIP64 records", () => {
    function buildZip64Single(name, content, opts = {}) {
      const nameBuf = Buffer.from(name, "utf8");
      const data = Buffer.from(content, "utf8");
      const packed = deflateRawSync(data);
      const crc = crc32(data);

      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(45, 4);
      lfh.writeUInt16LE(0x0800, 6);
      lfh.writeUInt16LE(8, 8);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(packed.length, 18);
      lfh.writeUInt32LE(data.length, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);

      const z64Extra = opts.omitEntryExtra
        ? Buffer.alloc(0)
        : (() => {
            const b = Buffer.alloc(4 + 24);
            b.writeUInt16LE(0x0001, 0);
            b.writeUInt16LE(24, 2);
            b.writeBigUInt64LE(opts.entryUncomp ?? BigInt(data.length), 4);
            b.writeBigUInt64LE(BigInt(packed.length), 12);
            b.writeBigUInt64LE(0n, 20);
            return b;
          })();

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(45, 4);
      cd.writeUInt16LE(45, 6);
      cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(0xffffffff, 20);
      cd.writeUInt32LE(0xffffffff, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt16LE(z64Extra.length, 30);
      cd.writeUInt32LE(0xffffffff, 42);

      const cdOffset = lfh.length + nameBuf.length + packed.length;
      const cdSize = cd.length + nameBuf.length + z64Extra.length;
      const z64EocdOffset = cdOffset + cdSize;

      const z64Eocd = opts.truncateEocd
        ? Buffer.alloc(20)
        : (() => {
            const b = Buffer.alloc(56);
            b.writeUInt32LE(0x06064b50, 0);
            b.writeBigUInt64LE(44n, 4);
            b.writeUInt16LE(45, 12);
            b.writeUInt16LE(45, 14);
            b.writeUInt32LE(0, 16);
            b.writeUInt32LE(0, 20);
            b.writeBigUInt64LE(1n, 24);
            b.writeBigUInt64LE(1n, 32);
            b.writeBigUInt64LE(BigInt(cdSize), 40);
            b.writeBigUInt64LE(BigInt(cdOffset), 48);
            return b;
          })();

      const z64Loc = opts.omitLocator
        ? Buffer.alloc(0)
        : (() => {
            const b = Buffer.alloc(20);
            b.writeUInt32LE(0x07064b50, 0);
            b.writeUInt32LE(0, 4);
            b.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
            b.writeUInt32LE(1, 16);
            return b;
          })();

      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0xffff, 8);
      eocd.writeUInt16LE(0xffff, 10);
      eocd.writeUInt32LE(0xffffffff, 12);
      eocd.writeUInt32LE(0xffffffff, 16);

      return Buffer.concat([lfh, nameBuf, packed, cd, nameBuf, z64Extra, z64Eocd, z64Loc, eocd]);
    }

    // Valid ZIP64 archive parses cleanly
    const valid = buildZip64Single("META-INF/container.xml", "<container/>");
    const parsed = readZip(valid, { validateXml: true });
    expect(parsed.entries.get("META-INF/container.xml").toString("utf8")).toBe("<container/>");

    // Missing ZIP64 EOCD locator rejected
    expectZipError(() => readZip(buildZip64Single("a.txt", "hi", { omitLocator: true })), "ZIP_LIMIT_ZIP64");
    // Truncated ZIP64 EOCD record rejected
    expectZipError(() => readZip(buildZip64Single("a.txt", "hi", { truncateEocd: true })), "ZIP_LIMIT_ZIP64");
    // Over-MAX_SAFE_INTEGER 64-bit integer rejected
    expectZipError(() => readZip(buildZip64Single("a.txt", "hi", { entryUncomp: BigInt(Number.MAX_SAFE_INTEGER) + 10n })), "ZIP_LIMIT_ZIP64");
    // Missing per-entry ZIP64 extra field for 0xffffffff sentinel rejected
    expectZipError(() => readZip(buildZip64Single("a.txt", "hi", { omitEntryExtra: true })), "ZIP_LIMIT_ZIP64");

    // ZIP64 LFH with 0xFFFFFFFF sentinels + matching 0x0001 LFH extra field parses cleanly; mismatched LFH extra fails closed
    function buildZip64WithLfhSentinel(name, text, { lfhUncompOverride = null } = {}) {
      const nameBuf = Buffer.from(name, "utf8");
      const raw = Buffer.from(text, "utf8");
      let crc = 0xffffffff;
      for (const b of raw) {
        crc ^= b;
        for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
      crc = (crc ^ 0xffffffff) >>> 0;

      const lfhExtra = Buffer.alloc(20);
      lfhExtra.writeUInt16LE(0x0001, 0);
      lfhExtra.writeUInt16LE(16, 2);
      lfhExtra.writeBigUInt64LE(BigInt(lfhUncompOverride ?? raw.length), 4);
      lfhExtra.writeBigUInt64LE(BigInt(raw.length), 12);

      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(45, 4);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(0xffffffff, 18);
      lfh.writeUInt32LE(0xffffffff, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(lfhExtra.length, 28);

      const cdOffset = lfh.length + nameBuf.length + lfhExtra.length + raw.length;
      const cdExtra = Buffer.alloc(20);
      cdExtra.writeUInt16LE(0x0001, 0);
      cdExtra.writeUInt16LE(16, 2);
      cdExtra.writeBigUInt64LE(BigInt(raw.length), 4);
      cdExtra.writeBigUInt64LE(BigInt(raw.length), 12);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(45, 4);
      cd.writeUInt16LE(45, 6);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(0xffffffff, 20);
      cd.writeUInt32LE(0xffffffff, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt16LE(cdExtra.length, 30);
      cd.writeUInt32LE(0, 42);

      const cdSize = cd.length + nameBuf.length + cdExtra.length;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cdSize, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      return Buffer.concat([lfh, nameBuf, lfhExtra, raw, cd, nameBuf, cdExtra, eocd]);
    }

    const lfhOk = readZip(buildZip64WithLfhSentinel("doc.xml", "<ok/>"));
    expect(lfhOk.entries.get("doc.xml")?.toString("utf8")).toBe("<ok/>");
    expectZipError(() => readZip(buildZip64WithLfhSentinel("doc.xml", "<ok/>", { lfhUncompOverride: 123 })), "ZIP_LFH_MISMATCH");
  });
});
