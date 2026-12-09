import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  BOOK_CLI_CONVERSION_LIMITS,
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  DocumentConverterRegistry,
  EpubConverter,
  NORMALIZER_VERSION,
  PdfOcrConverter,
  PlainTextConverter,
  analyzePdfPages,
  clearCapabilityProbeCache,
  createDefaultConverterRegistry,
  decodeHtmlEntities,
  dehyphenatePageText,
  detectEpubFromZip,
  extractPdfWithOcr,
  hasActiveStructuredFence,
  hasPdfMagic,
  hasZipMagic,
  neutralizeExtractedMarkdownBody,
  probeIngestionTools,
  readZipSelective,
  resolveOpfRelativePath,
  runBoundedSubprocess,
  sanitizeAndStripSafeDoctype,
  sanitizeOriginalFilename,
  sniffStreamInfo,
  validateZipEntryName,
  writeZipArchive,
  xhtmlToMarkdown,
} from '@gskills/core/converters';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeShim(binDir, name, scriptBody) {
  const file = join(binDir, name);
  writeFileSync(file, '#!/bin/sh\n' + scriptBody + '\n', 'utf8');
  chmodSync(file, 0o755);
  return file;
}

function buildMinimalPdf(pageTexts) {
  const pages = Array.isArray(pageTexts) ? pageTexts : [pageTexts];
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds = [];
  for (const text of pages) {
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const lines = escaped.split('\n');
    const ops = ['BT', '/F1 12 Tf', '72 720 Td', '14 TL'];
    for (let i = 0; i < lines.length; i++) {
      ops.push((i === 0 ? '' : 'T* ') + '(' + lines[i] + ') Tj');
    }
    ops.push('ET');
    const stream = ops.join('\n');
    const contentId = addObj('<< /Length ' + Buffer.byteLength(stream, 'utf8') + ' >>\nstream\n' + stream + '\nendstream');
    const pageId = addObj('<< /Type /Page /Parent ' + pagesId + ' 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ' + fontId + ' 0 R >> >> /Contents ' + contentId + ' 0 R >>');
    pageIds.push(pageId);
  }
  objects[catalogId - 1] = '<< /Type /Catalog /Pages ' + pagesId + ' 0 R >>';
  objects[pagesId - 1] = '<< /Type /Pages /Kids [' + pageIds.map((id) => id + ' 0 R').join(' ') + '] /Count ' + pageIds.length + ' >>';

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += (i + 1) + ' 0 obj\n' + objects[i] + '\nendobj\n';
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  out += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root ' + catalogId + ' 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n';
  return Buffer.from(out, 'utf8');
}

function buildSyntheticEpub({
  title = 'Systems Craft',
  creator = 'Jordan Rivera',
  chapters = [
    { id: 'ch1', href: 'chapters/ch1.xhtml', title: 'Chapter 1: Foundations', body: '<h1>Chapter 1: Foundations</h1><p>Design small, clear invariants before scaling.</p><blockquote><p>Measure twice, cut once.</p></blockquote><ul><li>Validate inputs</li><li>Fail closed</li></ul>' },
    { id: 'ch2', href: 'chapters/ch2.xhtml', title: 'Chapter 2: Resilience', body: '<h1>Chapter 2: Resilience</h1><p>Keep recovery paths deterministic and idempotent.</p>' },
  ],
  useNcxOnly = false,
  extraEntries = [],
  includeMimetype = true,
  opfExtra = '',
  encryptionXml = null,
} = {}) {
  const containerXml = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
    '</container>';

  const manifestItems = chapters.map((c) =>
    '<item id="' + c.id + '" href="' + c.href + '" media-type="application/xhtml+xml"/>'
  );
  if (!useNcxOnly) {
    manifestItems.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
  } else {
    manifestItems.push('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>');
  }
  const spineItems = chapters.map((c) => '<itemref idref="' + c.id + '"/>');

  const opfXml = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<package xmlns="http://www.idpf.org/2007/opf" version="' + (useNcxOnly ? '2.0' : '3.0') + '">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:title>' + title + '</dc:title>' +
    '<dc:creator>' + creator + '</dc:creator>' +
    '<dc:language>en</dc:language>' +
    '</metadata>' +
    '<manifest>' + manifestItems.join('') + opfExtra + '</manifest>' +
    '<spine' + (useNcxOnly ? ' toc="ncx"' : '') + '>' + spineItems.join('') + '</spine>' +
    '</package>';

  const navXhtml = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
    '<body><nav epub:type="toc"><ol>' +
    chapters.map((c) => '<li><a href="' + c.href + '">' + c.title + '</a></li>').join('') +
    '</ol></nav></body></html>';

  const tocNcx = '<?xml version="1.0" encoding="UTF-8"?>' +
    '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">' +
    '<navMap>' +
    chapters.map((c, idx) =>
      '<navPoint id="np' + (idx + 1) + '" playOrder="' + (idx + 1) + '">' +
      '<navLabel><text>' + c.title + '</text></navLabel>' +
      '<content src="' + c.href + '"/>' +
      '</navPoint>'
    ).join('') +
    '</navMap></ncx>';

  const entries = [];
  if (includeMimetype) {
    entries.push({ name: 'mimetype', data: Buffer.from('application/epub+zip', 'utf8'), compress: false });
  }
  entries.push({ name: 'META-INF/container.xml', data: Buffer.from(containerXml, 'utf8') });
  if (encryptionXml) {
    entries.push({ name: 'META-INF/encryption.xml', data: Buffer.from(encryptionXml, 'utf8') });
  }
  entries.push({ name: 'OEBPS/content.opf', data: Buffer.from(opfXml, 'utf8') });
  if (!useNcxOnly) {
    entries.push({ name: 'OEBPS/nav.xhtml', data: Buffer.from(navXhtml, 'utf8') });
  } else {
    entries.push({ name: 'OEBPS/toc.ncx', data: Buffer.from(tocNcx, 'utf8') });
  }
  for (const ch of chapters) {
    const xhtml = '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body>' + ch.body + '</body></html>';
    entries.push({ name: 'OEBPS/' + ch.href, data: Buffer.from(xhtml, 'utf8') });
  }
  for (const extra of extraEntries) entries.push(extra);
  return writeZipArchive(entries);
}

test('sanitize helpers neutralize structured fences, bidi overrides, and unsafe filenames', () => {
  assert.equal(sanitizeOriginalFilename('  ../dir/my\x00book.epub  '), 'mybook.epub');
  const raw = 'Normal text\n\u202eHidden\n```json\n{"a":1}\n```\n<!-- comment -->';
  const clean = neutralizeExtractedMarkdownBody(raw);
  assert.equal(hasActiveStructuredFence(clean), false);
  assert.ok(clean.includes('Normal text'));
});

test('ZIP reader handles selective decompression, rejects traversal, bombs, and entry caps', () => {
  const archive = writeZipArchive([
    { name: 'a.txt', data: Buffer.from('alpha', 'utf8') },
    { name: 'dir/b.txt', data: Buffer.from('beta', 'utf8') },
  ]);
  assert.equal(hasZipMagic(archive), true);

  const selective = readZipSelective(archive, { include: (name) => name === 'dir/b.txt' });
  assert.equal(selective.entries.size, 1);
  assert.equal(selective.allEntries.size, 2);
  assert.equal(selective.entries.get('dir/b.txt')?.toString('utf8'), 'beta');

  assert.throws(() => validateZipEntryName('../etc/passwd'), DocumentConversionError);
  assert.throws(() => validateZipEntryName('/abs/path.txt'), DocumentConversionError);
  assert.throws(() => validateZipEntryName('a\\b.txt'), DocumentConversionError);

  const bomb = writeZipArchive([
    { name: 'bomb.txt', data: Buffer.alloc(2 * 1024 * 1024, 0x41) },
  ]);
  assert.throws(
    () => readZipSelective(bomb, {
      limits: { ...DEFAULT_CONVERSION_LIMITS, ratioGraceBytes: 1024, maxCompressionRatio: 20 },
    }),
    (err) => err instanceof DocumentConversionError && err.code === 'document_limit_exceeded',
  );

  const many = writeZipArchive(
    Array.from({ length: 12 }, (_, i) => ({ name: 'f' + i + '.txt', data: Buffer.from('x') })),
  );
  assert.throws(
    () => readZipSelective(many, { limits: { ...DEFAULT_CONVERSION_LIMITS, maxEntries: 5 } }),
    (err) => err instanceof DocumentConversionError && err.code === 'document_limit_exceeded',
  );
});

test('EPUB3 and EPUB2 conversion extracts chapters, metadata, TOC, and clean Markdown', () => {
  const epub3 = buildSyntheticEpub();
  assert.equal(detectEpubFromZip(epub3), true);
  const conv = new EpubConverter();
  const info = sniffStreamInfo(epub3, { filename: 'systems-craft.epub' });
  assert.equal(conv.accepts(epub3, info, DEFAULT_CONVERSION_LIMITS), true);

  const res = conv.convert(epub3, info);
  assert.equal(res.converterId, 'gskills-epub-override');
  assert.equal(res.title, 'Systems Craft');
  assert.equal(res.chapters?.length, 2);
  assert.equal(res.chapters?.[0]?.title, 'Chapter 1: Foundations');
  assert.equal(res.chapters?.[1]?.title, 'Chapter 2: Resilience');
  assert.ok(res.markdown.includes('Design small, clear invariants before scaling.'));
  assert.ok(res.markdown.includes('Measure twice, cut once.'));
  assert.ok(res.markdown.includes('- Validate inputs'));
  assert.equal(res.markdown.includes('<h1>'), false);

  const epub2 = buildSyntheticEpub({ useNcxOnly: true, title: 'Legacy Craft' });
  const res2 = conv.convert(epub2, info);
  assert.equal(res2.title, 'Legacy Craft');
  assert.equal(res2.chapters?.length, 2);
  assert.equal(res2.chapters?.[0]?.title, 'Chapter 1: Foundations');
});

test('EPUB security: rejects DRM encryption, permits IDPF font obfuscation, blocks XXE and traversal', () => {
  const conv = new EpubConverter();

  const drmXml = '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">' +
    '<enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>' +
    '<enc:CipherData><enc:CipherReference URI="OEBPS/chapters/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>';
  const drmEpub = buildSyntheticEpub({ encryptionXml: drmXml });
  assert.throws(
    () => conv.convert(drmEpub, { filename: 'drm.epub', extension: '.epub' }),
    (err) => err instanceof DocumentConversionError && err.code === 'document_encrypted',
  );

  const fontXml = '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">' +
    '<enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>' +
    '<enc:CipherData><enc:CipherReference URI="OEBPS/fonts/serif.otf"/></enc:CipherData></enc:EncryptedData></encryption>';
  const fontEpub = buildSyntheticEpub({
    encryptionXml: fontXml,
    extraEntries: [{ name: 'OEBPS/fonts/serif.otf', data: Buffer.from('OTTO0000') }],
  });
  const okRes = conv.convert(fontEpub, { filename: 'fonts.epub', extension: '.epub' });
  assert.equal(okRes.chapters?.length, 2);

  assert.throws(
    () => sanitizeAndStripSafeDoctype('<!DOCTYPE html [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><html>&xxe;</html>', 'ch1.xhtml'),
    (err) => err instanceof DocumentConversionError && err.code === 'document_unreadable',
  );

  const safeXml = sanitizeAndStripSafeDoctype('<!DOCTYPE html><html><body><p>Hello</p></body></html>', 'ch1.xhtml');
  assert.ok(safeXml.includes('<p>Hello</p>'));

  assert.throws(
    () => resolveOpfRelativePath('OEBPS/content.opf', '../../etc/passwd'),
    DocumentConversionError,
  );
  assert.equal(resolveOpfRelativePath('OEBPS/content.opf', 'chapters/ch1.xhtml'), 'OEBPS/chapters/ch1.xhtml');

  assert.equal(decodeHtmlEntities('A &amp; B &#x2014; &quot;C&quot;'), 'A & B — "C"');
  const md = xhtmlToMarkdown('<html><body><script>alert(1)</script><p>Safe text</p></body></html>');
  assert.equal(md.markdown.includes('alert(1)'), false);
  assert.ok(md.markdown.includes('Safe text'));
});

test('PDF text analysis, dehyphenation, and born-digital PDF extraction', async () => {
  assert.equal(dehyphenatePageText('architec-\ntural systems'), 'architectural systems');
  assert.equal(dehyphenatePageText('self-contained\nsystem'), 'self-contained\nsystem');

  const cleanText = 'This chapter explains how resilient software systems decompose complexity into verifiable layers. '.repeat(8);
  const cleanMetrics = analyzePdfPages([cleanText, cleanText]);
  assert.equal(cleanMetrics.document_triggered, false);
  assert.equal(cleanMetrics.flagged_pages.length, 0);

  const scannedMetrics = analyzePdfPages(['  ', 'x', '  ']);
  assert.equal(scannedMetrics.document_triggered, true);

  const garbledText = '\uFFFD\uFFFD\uFFFD @#$%^ &*()_+ ~`[]{} '.repeat(20);
  const garbledMetrics = analyzePdfPages([garbledText]);
  assert.equal(garbledMetrics.document_triggered, true);
  assert.deepEqual(garbledMetrics.flagged_pages, [1]);

  const dir = makeTempDir('conv-pdf-born-');
  try {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeShim(binDir, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Title: Born Digital Guide"\necho "Pages: 2"\necho "Encrypted: no"');
    writeShim(binDir, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\nif [ "$out" = "-" ]; then printf "Chapter 1: Overview\n' + cleanText.trim() + '\fChapter 2: Practice\n' + cleanText.trim() + '"; else printf "Chapter 1: Overview\n' + cleanText.trim() + '\fChapter 2: Practice\n' + cleanText.trim() + '" > "$out"; fi');

    const pdfBytes = buildMinimalPdf(['Page 1 body', 'Page 2 body']);
    assert.equal(hasPdfMagic(pdfBytes), true);

    clearCapabilityProbeCache();
    const conv = new PdfOcrConverter({ env: { ...process.env, PATH: binDir + ':/usr/bin:/bin' } });
    const res = await conv.convert(pdfBytes, { filename: 'guide.pdf', extension: '.pdf' });
    assert.equal(res.converterId, 'gskills-pdf-ocr-override');
    assert.equal(res.title, 'Born Digital Guide');
    assert.equal(res.pdfPages, 2);
    assert.equal(res.ocrApplied, false);
    assert.equal(res.pdfTextLayer, 'text');
    assert.ok(res.markdown.includes('Chapter 1: Overview'));
    assert.ok(res.markdown.includes('Chapter 2: Practice'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PDF converter handles encrypted PDF, scanned OCR fallback (tesseract & ocrmypdf), and OCR policy disabled', async () => {
  const dir = makeTempDir('conv-pdf-ocr-');
  try {
    const pdfBytes = buildMinimalPdf(['']);

    const encBin = join(dir, 'bin-enc');
    mkdirSync(encBin, { recursive: true });
    writeShim(encBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 10"\necho "Encrypted: yes (print:no copy:no)"');
    writeShim(encBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nexit 3');
    clearCapabilityProbeCache();
    await assert.rejects(
      () => extractPdfWithOcr(pdfBytes, { env: { ...process.env, PATH: encBin + ':/usr/bin:/bin' } }),
      (err) => err instanceof DocumentConversionError && err.code === 'document_encrypted',
    );

    const canaryPath = join(dir, 'canary-must-not-exist');
    const tessBin = join(dir, 'bin-tess');
    mkdirSync(tessBin, { recursive: true });
    writeShim(tessBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 2"\necho "Encrypted: no"');
    writeShim(tessBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\nif [ "$out" = "-" ]; then printf "\f"; else printf "\f" > "$out"; fi');
    writeShim(tessBin, 'pdftoppm', [
      'if [ "$1" = "-v" ]; then echo "pdftoppm version 24.02.0" >&2; exit 0; fi',
      'prefix=""',
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "PNGDATA" > "${prefix}-1.png"',
      'printf "PNGDATA" > "${prefix}-2.png"',
    ].join('\n'));
    writeShim(tessBin, 'tesseract', [
      'if [ "$1" = "--version" ]; then echo "tesseract 5.3.4"; exit 0; fi',
      'if [ "$1" = "--list-langs" ]; then printf "List of available languages (1):\neng\n"; exit 0; fi',
      'printf "Recovered OCR paragraph with clean English prose and verifiable concepts for indexing and synthesis across multiple sentences and ideas. "',
      'printf "Every page has enough clean English words and printable characters to clear all quality thresholds without flagging garble. "',
      'printf "Adding additional clean prose lines so two pages together exceed the five hundred character total text density floor reliably."',
    ].join('\n'));

    const evilPdf = join(dir, "bad $(touch canary) ; 'file'.pdf");
    writeFileSync(evilPdf, pdfBytes);
    clearCapabilityProbeCache();
    const tessRes = await extractPdfWithOcr(evilPdf, {
      env: { ...process.env, PATH: tessBin + ':/usr/bin:/bin' },
    });
    assert.equal(existsSync(canaryPath), false);
    assert.equal(tessRes.ocrApplied, true);
    assert.ok(tessRes.markdown.includes('Recovered OCR paragraph'));

    const ocrmyBin = join(dir, 'bin-ocrmy');
    mkdirSync(ocrmyBin, { recursive: true });
    writeShim(ocrmyBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 1"\necho "Encrypted: no"');
    writeShim(ocrmyBin, 'pdftotext', [
      'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi',
      'out=""',
      'for arg in "$@"; do out="$arg"; done',
      'emit() { if [ "$out" = "-" ]; then printf "%s" "$1"; else printf "%s" "$1" > "$out"; fi; }',
      'case "$*" in',
      '  *ocr*.pdf*) emit "Clean text produced by ocrmypdf pipeline with complete readable sentences for book synthesis and verification. Every page carries rich readable English prose exceeding minimum length and printable character quality thresholds comfortably. Adding more clean sentences so total extracted text clears the five hundred character document density floor reliably for deterministic test execution across every platform and environment. Furthermore, engineering systems that preserve invariants across retries, interruptions, and offline boundaries require explicit checksums, atomic writes, and clear diagnostic messages for every failure mode." ;;',
      '  *) emit " " ;;',
      'esac',
    ].join('\n'));
    writeShim(ocrmyBin, 'ocrmypdf', [
      'if [ "$1" = "--version" ]; then echo "16.1.0"; exit 0; fi',
      'out=""',
      'for arg in "$@"; do out="$arg"; done',
      'printf "%%PDF-1.4\n%%EOF\n" > "$out"',
    ].join('\n'));

    clearCapabilityProbeCache();
    const ocrmyRes = await extractPdfWithOcr(pdfBytes, {
      env: { ...process.env, PATH: ocrmyBin + ':/usr/bin:/bin' },
    });
    assert.equal(ocrmyRes.ocrApplied, true);
    assert.ok(ocrmyRes.markdown.includes('Clean text produced by ocrmypdf'));

    clearCapabilityProbeCache();
    await assert.rejects(
      () => extractPdfWithOcr(pdfBytes, {
        env: { ...process.env, PATH: tessBin + ':/usr/bin:/bin', GSKILLS_OCR_POLICY: 'disabled' },
      }),
      (err) => err instanceof DocumentConversionError && err.code === 'document_unreadable',
    );

    // Post-OCR validation must reject a multi-page PDF if ANY page stays garbled after OCR,
    // even when other pages produce abundant clean text that clears whole-document averages.
    const mixedGarbleBin = join(dir, 'bin-mixed-garble');
    mkdirSync(mixedGarbleBin, { recursive: true });
    writeShim(mixedGarbleBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 2"\necho "Encrypted: no"');
    writeShim(mixedGarbleBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\nif [ "$out" = "-" ]; then printf "\f"; else printf "\f" > "$out"; fi');
    writeShim(mixedGarbleBin, 'pdftoppm', [
      'if [ "$1" = "-v" ]; then echo "pdftoppm version 24.02.0" >&2; exit 0; fi',
      'prefix=""',
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "PNGDATA" > "${prefix}-1.png"',
      'printf "PNGDATA" > "${prefix}-2.png"',
    ].join('\n'));
    writeShim(mixedGarbleBin, 'tesseract', [
      'if [ "$1" = "--version" ]; then echo "tesseract 5.3.4"; exit 0; fi',
      'if [ "$1" = "--list-langs" ]; then printf "List of available languages (1):\neng\n"; exit 0; fi',
      'case "$1" in',
      '  *page-1*.png) printf "Clean page one prose with abundant readable English sentences and plenty of verified words so the whole document average looks healthy across six hundred characters of well-formed engineering guidance about verification, determinism, rollback safety, atomic storage, checksums, and clear failure contracts for production software systems. Furthermore, reliable distributed workflows require explicit invariants, replay-safe ledgers, bounded subprocess execution, and strict validation before writing durable state to disk across every supported platform and runtime environment without exception. " ;;',
      '  *) printf "' + '\uFFFD'.repeat(20) + '" ;;',
      'esac',
    ].join('\n'));
    clearCapabilityProbeCache();
    await assert.rejects(
      () => extractPdfWithOcr(pdfBytes, {
        env: { ...process.env, PATH: mixedGarbleBin + ':/usr/bin:/bin' },
      }),
      (err) => err instanceof DocumentConversionError && err.code === 'document_unreadable' && err.message.includes('garbled_pages_2') && !err.message.includes('total_chars_under_500'),
    );

    // A book PDF whose second page is a legitimate numeric back-of-book index (low_alpha_word_ratio only)
    // must NOT fail post-OCR when whole-document metrics are clean.
    const indexPageBin = join(dir, 'bin-index-page');
    mkdirSync(indexPageBin, { recursive: true });
    writeShim(indexPageBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 2"\necho "Encrypted: no"');
    writeShim(indexPageBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\nif [ "$out" = "-" ]; then printf "\f"; else printf "\f" > "$out"; fi');
    writeShim(indexPageBin, 'pdftoppm', [
      'if [ "$1" = "-v" ]; then echo "pdftoppm version 24.02.0" >&2; exit 0; fi',
      'prefix=""',
      'for arg in "$@"; do prefix="$arg"; done',
      'printf "PNGDATA" > "${prefix}-1.png"',
    ].join('\n'));
    writeShim(indexPageBin, 'tesseract', [
      'if [ "$1" = "--version" ]; then echo "tesseract 5.3.4"; exit 0; fi',
      'if [ "$1" = "--list-langs" ]; then printf "List of available languages (1):\neng\n"; exit 0; fi',
      'case "$1" in',
      '  *page-1*.png) printf "Clean chapter one prose with abundant readable English sentences and plenty of verified words so the whole document average looks healthy across six hundred characters of well-formed engineering guidance about verification, determinism, rollback safety, atomic storage, checksums, and clear failure contracts for production software systems. Furthermore, reliable distributed workflows require explicit invariants, replay-safe ledgers, bounded subprocess execution, and strict validation before writing durable state to disk across every supported platform and runtime environment without exception. " ;;',
      '  *) printf "Adams, John, 12, 44, 120, 300, 315, 402\nBaker, Jane, 18, 29, 77, 101, 204, 288\nClark, Alan, 5, 19, 63, 88, 145, 299\nDavis, Nora, 11, 23, 51, 90, 174, 310\n" ;;',
      'esac',
    ].join('\n'));
    clearCapabilityProbeCache();
    const idxOk = await extractPdfWithOcr(pdfBytes, {
      env: { ...process.env, PATH: indexPageBin + ':/usr/bin:/bin' },
    });
    assert.equal(idxOk.ocrApplied, true);
    assert.ok(idxOk.markdown.includes('Adams, John, 12'));

    // Fix 3 (single-page low-char hard gate): a single 216-char prose page triggers document_triggered=true with flagged_pages=[]
    // and MUST still enter the OCR/hard-gate check (failing closed when OCR is disabled) instead of silently passing.
    const sparseSingleBin = join(dir, 'bin-sparse-single');
    mkdirSync(sparseSingleBin, { recursive: true });
    writeShim(sparseSingleBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 1"\necho "Encrypted: no"');
    const sparse216 = 'Clean readable English sentences forming a short page above one hundred fifty characters yet below the five hundred character document density minimum for reliable book ingestion without OCR recovery support.';
    writeShim(sparseSingleBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nprintf "%s" "' + sparse216 + '"');
    clearCapabilityProbeCache();
    await assert.rejects(
      () => extractPdfWithOcr(pdfBytes, { env: { ...process.env, PATH: sparseSingleBin + ':/usr/bin:/bin', GSKILLS_OCR_POLICY: 'disabled' } }),
      (err) => err instanceof DocumentConversionError && err.code === 'document_unreadable' && err.message.includes('total_chars_under_500'),
    );

    // Fix 8f: streaming pdftotext exceeding extraction byte budget is killed mid-stream with document_limit_exceeded
    const bombBin = join(dir, 'bin-bomb');
    mkdirSync(bombBin, { recursive: true });
    writeShim(bombBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Pages: 1"\necho "Encrypted: no"');
    writeShim(bombBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\ndd if=/dev/zero bs=65536 count=600 2>/dev/null | tr "\\0" "A"');
    clearCapabilityProbeCache();
    await assert.rejects(
      () => extractPdfWithOcr(pdfBytes, { env: { ...process.env, PATH: bombBin + ':/usr/bin:/bin' } }),
      (err) => err instanceof DocumentConversionError && err.code === 'document_limit_exceeded',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EPUB spine referencing a missing OPF manifest item fails closed as document_unreadable', () => {
  const opfMissing = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">',
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Broken Spine Book</dc:title></metadata>',
    '<manifest><item id="ch1" href="chapters/ch1.xhtml" media-type="application/xhtml+xml"/></manifest>',
    '<spine><itemref idref="ch1"/><itemref idref="missing_ch2"/></spine>',
    '</package>',
  ].join('');
  const brokenEpub = writeZipArchive([
    { name: 'mimetype', data: Buffer.from('application/epub+zip'), compress: false },
    { name: 'META-INF/container.xml', data: Buffer.from('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>') },
    { name: 'OEBPS/content.opf', data: Buffer.from(opfMissing) },
    { name: 'OEBPS/chapters/ch1.xhtml', data: Buffer.from('<html><body><h1>Ch 1</h1><p>Valid chapter text.</p></body></html>') },
  ]);
  const conv = new EpubConverter();
  assert.throws(
    () => conv.convert(brokenEpub, { filename: 'broken.epub', extension: '.epub' }),
    (err) => err instanceof DocumentConversionError && err.code === 'document_unreadable' && err.message.includes('missing_ch2'),
  );
});

test('probeIngestionTools accurately classifies full, text-only, empty, and policy-disabled environments', () => {
  const dir = makeTempDir('conv-probe-');
  try {
    const fullBin = join(dir, 'full');
    const textBin = join(dir, 'text');
    const emptyBin = join(dir, 'empty');
    mkdirSync(fullBin, { recursive: true });
    mkdirSync(textBin, { recursive: true });
    mkdirSync(emptyBin, { recursive: true });

    for (const d of [fullBin, textBin]) {
      writeShim(d, 'pdfinfo', 'echo "pdfinfo version 24.02.0" >&2');
      writeShim(d, 'pdftotext', 'echo "pdftotext version 24.02.0" >&2');
    }
    writeShim(fullBin, 'pdftoppm', 'echo "pdftoppm version 24.02.0" >&2');
    writeShim(fullBin, 'tesseract', 'if [ "$1" = "--list-langs" ]; then printf "List:\neng\n"; else echo "tesseract 5.3.4"; fi');
    writeShim(fullBin, 'ocrmypdf', 'echo "16.1.0"');

    clearCapabilityProbeCache();
    const pFull = probeIngestionTools({ env: { PATH: fullBin }, cache: false });
    assert.equal(pFull.text_ready, true);
    assert.equal(pFull.ocr_ready, true);
    assert.equal(pFull.policy_disabled, false);
    assert.ok(pFull.runnable_backends.includes('ocrmypdf'));
    assert.ok(pFull.runnable_backends.includes('tesseract'));
    assert.ok(pFull.runnable_backends.includes('pdftoppm'));
    assert.equal(pFull.missing_prerequisites.length, 0);

    const pText = probeIngestionTools({ env: { PATH: textBin }, cache: false });
    assert.equal(pText.text_ready, true);
    assert.equal(pText.ocr_ready, false);
    assert.ok(pText.missing_prerequisites.length > 0);
    assert.ok(pText.install_hints.darwin.includes('brew'));
    assert.ok(pText.install_hints.linux.includes('apt'));

    const pEmpty = probeIngestionTools({ env: { PATH: emptyBin }, cache: false });
    assert.equal(pEmpty.text_ready, false);
    assert.equal(pEmpty.ocr_ready, false);

    const pDisabled = probeIngestionTools({ env: { PATH: fullBin, GSKILLS_OCR_POLICY: 'disabled' }, cache: false });
    assert.equal(pDisabled.policy_disabled, true);
    assert.equal(pDisabled.ocr_ready, false);
    assert.equal(pDisabled.runnable_backends.includes('tesseract'), false);
    assert.equal(pDisabled.runnable_backends.includes('ocrmypdf'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBoundedSubprocess enforces timeout and maxOutputBytes without leaking hung child groups', async () => {
  const dir = makeTempDir('conv-subproc-');
  try {
    const sleeper = writeShim(dir, 'sleeper', 'sleep 30');
    const started = Date.now();
    const timed = await runBoundedSubprocess(sleeper, [], { timeoutMs: 150, killGraceMs: 100 });
    assert.equal(timed.timedOut, true);
    assert.ok(Date.now() - started < 4000, 'process-group kill should complete promptly');

    const flood = writeShim(dir, 'flood', 'head -c 65536 /dev/zero | tr "\\0" "a"');
    const capped = await runBoundedSubprocess(flood, [], { timeoutMs: 5000, maxOutputBytes: 1024, killGraceMs: 100 });
    assert.equal(capped.overflow, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DocumentConverterRegistry dispatches by extension/magic and supports priority override', async () => {
  const registry = createDefaultConverterRegistry();
  assert.ok(NORMALIZER_VERSION);
  assert.ok(BOOK_CLI_CONVERSION_LIMITS.maxInputBytes > DEFAULT_CONVERSION_LIMITS.maxInputBytes);

  const mdRes = await registry.convert(Buffer.from('# Hello\n\nWorld.\n', 'utf8'), { filename: 'notes.md' });
  assert.equal(mdRes.converterId, 'gskills-plaintext-generic');
  assert.ok(mdRes.markdown.includes('# Hello'));

  const epub = buildSyntheticEpub({ title: 'Magic Dispatch' });
  await assert.rejects(
    () => registry.convert(epub, { filename: 'upload.bin' }),
    (err) => err instanceof DocumentConversionError && err.reason === 'spoofed_extension',
  );
  const epubRes = await registry.convert(epub, { filename: 'magic-dispatch' });
  assert.equal(epubRes.converterId, 'gskills-epub-override');
  assert.equal(epubRes.title, 'Magic Dispatch');

  const custom = new DocumentConverterRegistry([new PlainTextConverter()]);
  custom.register({
    id: 'override-md',
    priority: -1,
    accepts: (_bytes, info) => info.extension === '.md',
    convert: async () => ({ markdown: 'OVERRIDDEN', converterId: 'override-md', convertedFrom: '.md' }),
  });
  const over = await custom.convert(Buffer.from('# orig'), { filename: 'x.md' });
  assert.equal(over.converterId, 'override-md');
  assert.equal(over.markdown, 'OVERRIDDEN');
});

test('ZIP64 LFH 0xFFFFFFFF sentinel resolves via LFH extra field and rejects mismatches; ragged EPUB tables stay bounded', async () => {
  // Build a valid single-entry ZIP64 archive where BOTH LFH and CD use 0xFFFFFFFF sentinels + 0x0001 extra fields
  function buildZip64LfhArchive(name, payload, { lfhUncompOverride = null } = {}) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(payload, 'utf8');
    const crc32 = (() => {
      let c = 0xffffffff;
      for (const b of data) {
        c ^= b;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
      }
      return (c ^ 0xffffffff) >>> 0;
    })();
    const lfhExtra = Buffer.alloc(20);
    lfhExtra.writeUInt16LE(0x0001, 0);
    lfhExtra.writeUInt16LE(16, 2);
    lfhExtra.writeBigUInt64LE(BigInt(lfhUncompOverride ?? data.length), 4);
    lfhExtra.writeBigUInt64LE(BigInt(data.length), 12);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(crc32, 14);
    lfh.writeUInt32LE(0xffffffff, 18);
    lfh.writeUInt32LE(0xffffffff, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);

    const cdOffset = lfh.length + nameBuf.length + lfhExtra.length + data.length;
    const cdExtra = Buffer.alloc(20);
    cdExtra.writeUInt16LE(0x0001, 0);
    cdExtra.writeUInt16LE(16, 2);
    cdExtra.writeBigUInt64LE(BigInt(data.length), 4);
    cdExtra.writeBigUInt64LE(BigInt(data.length), 12);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(45, 4);
    cd.writeUInt16LE(45, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc32, 16);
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

    return Buffer.concat([lfh, nameBuf, lfhExtra, data, cd, nameBuf, cdExtra, eocd]);
  }

  const goodArchive = buildZip64LfhArchive('hello.txt', 'zip64 lfh ok');
  const parsed = readZipSelective(goodArchive, () => true);
  assert.equal(parsed.entries.get('hello.txt').toString('utf8'), 'zip64 lfh ok');

  const mismatchArchive = buildZip64LfhArchive('hello.txt', 'zip64 lfh ok', { lfhUncompOverride: 999 });
  assert.throws(
    () => readZipSelective(mismatchArchive, () => true),
    (err) => err instanceof DocumentConversionError && err.code === 'document_unreadable' && err.reason === 'zip_lfh_mismatch',
  );

  // Ragged EPUB table with one huge row + many normal rows must stay bounded without OOM
  const wideRow = '<tr>' + '<td>x</td>'.repeat(200) + '</tr>';
  const bodyRows = '<tr><td>a</td><td>b</td></tr>'.repeat(80);
  const raggedEpub = buildSyntheticEpub({
    title: 'Ragged Table',
    chapters: [{ id: 'c1', href: 'chapters/c1.xhtml', title: 'Table', body: `<h1>Table</h1><table>${wideRow}${bodyRows}</table>` }],
  });
  const epubConv = new EpubConverter();
  const res = await epubConv.convert(raggedEpub, { filename: 'ragged.epub' }, { ...DEFAULT_CONVERSION_LIMITS, maxOutputBytes: 64 * 1024 });
  assert.ok(Buffer.byteLength(res.markdown, 'utf8') <= 64 * 1024);
  assert.equal(res.truncated, true);
  assert.equal(res.truncatedReason, 'table_output_limit');

  // PDF bounded raw.txt read & truncated pageOffsets/chapters clamping
  const tmpPdf = mkdtempSync(join(tmpdir(), 'gskills-pdf-trunc-'));
  try {
    const fakeBin = join(tmpPdf, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeShim(fakeBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Title: Huge PDF"\necho "Pages: 3"\necho "Encrypted: no"');
    writeShim(fakeBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\npython3 -c "import sys; s=(\'Chapter 1: Big\\n\' + \'Alpha beta gamma \'*300 + \'\\f\')*3; (sys.stdout.write(s) if sys.argv[1] == \'-\' else open(sys.argv[1], \'w\').write(s))" "$out"');
    const fakePdfBytes = Buffer.from('%PDF-1.4\n%EOF\n', 'utf8');
    const env = { ...process.env, PATH: fakeBin + ':' + (process.env.PATH || '') };
    clearCapabilityProbeCache();
    const pdfRes = await extractPdfWithOcr(fakePdfBytes, { env, noOcr: true }, { maxOutputBytes: 2048 });
    assert.equal(pdfRes.truncated, true);
    assert.ok(Buffer.byteLength(pdfRes.markdown, 'utf8') <= 2048);
    for (const po of pdfRes.pageOffsets) {
      assert.ok(po.startOffset >= 0 && po.endOffset <= pdfRes.markdown.length && po.startOffset <= po.endOffset);
    }
    for (const ch of pdfRes.chapters) {
      assert.ok(ch.startOffset >= 0 && ch.endOffset <= pdfRes.markdown.length && ch.startOffset <= ch.endOffset);
    }
  } finally {
    clearCapabilityProbeCache();
    rmSync(tmpPdf, { recursive: true, force: true });
  }
});

test('ocrmypdf live scratch directory quota kills runaway OCR subprocess immediately (PR-1 deferred note #7)', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gskills-pdf-quota-'));
  try {
    const fakeBin = join(tmpDir, 'bin');
    mkdirSync(fakeBin, { recursive: true });
    writeShim(fakeBin, 'pdfinfo', 'if [ "$1" = "-v" ]; then echo "pdfinfo version 24.02.0" >&2; exit 0; fi\necho "Title: Scan"\necho "Pages: 1"\necho "Encrypted: no"');
    writeShim(fakeBin, 'pdftotext', 'if [ "$1" = "-v" ]; then echo "pdftotext version 24.02.0" >&2; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\nif [ "$out" = "-" ]; then printf "   \f"; else printf "   \f" > "$out"; fi');
    // Mock ocrmypdf: writes 64 KiB into the scratch dir (dirname of last arg) then sleeps 15s
    writeShim(fakeBin, 'ocrmypdf', 'if [ "$1" = "--version" ]; then echo "16.0.0"; exit 0; fi\nout=""\nfor arg in "$@"; do out="$arg"; done\ndir=$(dirname "$out")\ndd if=/dev/zero of="$dir/runaway.tmp" bs=1024 count=64 2>/dev/null\nsleep 15\nexit 0');
    writeShim(fakeBin, 'tesseract', 'if [ "$1" = "--version" ]; then echo "tesseract 5.3.0"; exit 0; fi\nif [ "$1" = "--list-langs" ]; then printf "List of available languages\neng\n"; exit 0; fi\nexit 0');

    const fakePdfBytes = Buffer.from('%PDF-1.4\n%EOF\n', 'utf8');
    const env = { ...process.env, PATH: fakeBin + ':' + (process.env.PATH || '') };
    clearCapabilityProbeCache();
    const t0 = Date.now();
    await assert.rejects(
      () => extractPdfWithOcr(fakePdfBytes, { env, maxScratchBytes: 16 * 1024, perPageTimeoutMs: 10_000 }),
      (err) => err instanceof DocumentConversionError && err.code === 'document_limit_exceeded' && err.reason === 'ocr_disk_limit',
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 5000, 'Expected live quota kill well before 10s timeout, took ' + elapsedMs + 'ms');
  } finally {
    clearCapabilityProbeCache();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
