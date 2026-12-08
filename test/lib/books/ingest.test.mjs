import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { writeZipArchive } from '../../../lib/core/converters.js';
import { chunkNormalizedText, estimateTokens, ingestBook } from '../../../lib/books/ingest.mjs';
import { testDir } from '../../install/helpers.mjs';

function writeEpub(destPath, title = 'Resilient Craft', chapters = 2) {
  const containerXml = '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
  const items = [];
  const spine = [];
  const navLis = [];
  const entries = [
    { name: 'mimetype', data: Buffer.from('application/epub+zip', 'utf8'), compress: false },
    { name: 'META-INF/container.xml', data: Buffer.from(containerXml, 'utf8') },
  ];
  for (let i = 1; i <= chapters; i++) {
    const id = 'ch' + i;
    const href = 'ch' + i + '.xhtml';
    items.push('<item id="' + id + '" href="' + href + '" media-type="application/xhtml+xml"/>');
    spine.push('<itemref idref="' + id + '"/>');
    navLis.push('<li><a href="' + href + '">Chapter ' + i + '</a></li>');
    const body = '<h1>Chapter ' + i + ': Principle ' + i + '</h1><p>' +
      ('Deterministic systems isolate failures and verify outputs before committing durable state. ').repeat(12) +
      '</p>';
    entries.push({
      name: 'OEBPS/' + href,
      data: Buffer.from('<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body>' + body + '</body></html>', 'utf8'),
    });
  }
  items.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
  const opf = '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + title + '</dc:title><dc:creator>Alex Mercer</dc:creator></metadata><manifest>' + items.join('') + '</manifest><spine>' + spine.join('') + '</spine></package>';
  const nav = '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>' + navLis.join('') + '</ol></nav></body></html>';
  entries.push({ name: 'OEBPS/content.opf', data: Buffer.from(opf, 'utf8') });
  entries.push({ name: 'OEBPS/nav.xhtml', data: Buffer.from(nav, 'utf8') });
  fs.writeFileSync(destPath, writeZipArchive(entries));
}

describe('lib/books/ingest EPUB/Markdown chunking and artifact writing', () => {
  test('estimates tokens and chunks long text with bounded overlap and offsets', () => {
    expect(estimateTokens('one two three four')).toBeGreaterThan(0);
    const big = Array.from({ length: 40 }, (_, i) => '## Section ' + (i + 1) + '\n\n' + ('Clear verifiable software architecture depends on small invariants. ').repeat(10)).join('\n\n');
    const chunks = chunkNormalizedText(big, { maxTokens: 600, overlapTokens: 80 });
    expect(chunks.length).toBeGreaterThan(2);
    for (let i = 0; i < chunks.length; i++) {
      expect(chunks[i].index).toBe(i + 1);
      expect(chunks[i].end_offset).toBeGreaterThan(chunks[i].start_offset);
      expect(chunks[i].text.length).toBeGreaterThan(0);
    }
  });

  test('ingests EPUB and Markdown into normalized text, chunks, manifest, and deterministic hashes', async () => {
    const root = testDir('books-ingest');
    const booksRoot = path.join(root, 'books');
    const stateRoot = path.join(root, 'gskills-home');
    fs.mkdirSync(path.join(booksRoot, 'inbox'), { recursive: true });
    fs.mkdirSync(stateRoot, { recursive: true });
    const env = { ...process.env, GSKILLS_HOME: stateRoot, GSKILLS_BOOKS_DIR: booksRoot };

    const epubPath = path.join(booksRoot, 'inbox', 'resilient-craft.epub');
    writeEpub(epubPath, 'Resilient Craft', 3);

    const res = await ingestBook({ file: epubPath, root: booksRoot, env });
    expect(res.manifest.format).toBe('epub');
    expect(res.manifest.original_source_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.manifest.chapters.length).toBe(3);
    expect(res.manifest.chunks.length).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(res.normalized_path)).toBe(true);
    expect(fs.existsSync(res.manifest_path)).toBe(true);

    // Re-ingesting identical file produces identical source_sha256 and normalized_sha256
    const res2 = await ingestBook({ file: epubPath, root: booksRoot, env });
    expect(res2.manifest.original_source_sha256).toBe(res.manifest.original_source_sha256);
    expect(res2.manifest.normalized_sha256).toBe(res.manifest.normalized_sha256);

    // Markdown file ingestion
    const mdPath = path.join(booksRoot, 'inbox', 'notes.md');
    fs.writeFileSync(mdPath, '# Field Notes\n\n## Part 1\n\nKeep every pipeline stage resumable and idempotent.\n\n## Part 2\n\nValidate outputs before committing state.\n');
    const mdRes = await ingestBook({ file: mdPath, root: booksRoot, env });
    expect(mdRes.manifest.format).toBe('markdown');
    expect(mdRes.manifest.chunks.length).toBeGreaterThanOrEqual(1);
  });

  test('PDF chunk page_range includes active prior page before mid-chunk page marker, and .gskills-books marker applies with --file', async () => {
    const { resolveBookRoot, isInsideTrackedGitWorktree } = await import('../../../lib/books/paths.mjs');
    const text = [
      '<!-- page 1 -->',
      'Opening page one detailed content with multiple sentences and words. '.repeat(200),
      '<!-- page 2 -->',
      'Second page detailed content with additional paragraphs and notes. '.repeat(200),
      '<!-- page 3 -->',
      'Third page concluding content with summary takeaways and lessons. '.repeat(200),
    ].join('\n');
    const chunks = chunkNormalizedText(text, { minTokens: 400, maxTokens: 800, overlapTokens: 40, isPdf: true });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // Chunk 0 starts on page 1; every chunk starting mid-page must include its active starting page
    expect(chunks[0].page_range[0]).toBe(1);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].page_range[0]).toBeLessThanOrEqual(chunks[i].page_range[1]);
      expect(chunks[i].page_range[0]).toBeLessThanOrEqual(chunks[i - 1].page_range[1]);
    }

    // Explicit ./books/.gskills-books marker is honored even when --file is supplied
    const ws = testDir('books-marker-with-file');
    const markerBooks = path.join(ws, 'books');
    fs.mkdirSync(markerBooks, { recursive: true });
    fs.writeFileSync(path.join(markerBooks, '.gskills-books'), '');
    const externalBook = path.join(ws, 'other', 'book.md');
    fs.mkdirSync(path.dirname(externalBook), { recursive: true });
    fs.writeFileSync(externalBook, '# External');
    expect(resolveBookRoot({ file: externalBook, cwd: ws, env: {} })).toBe(markerBooks);

    // .git ancestor with unusable PATH (missing git binary) fails closed as tracked git worktree
    const fakeRepo = path.join(ws, 'fake-repo');
    fs.mkdirSync(path.join(fakeRepo, '.git'), { recursive: true });
    expect(isInsideTrackedGitWorktree(fakeRepo, { PATH: '' })).toBe(true);
  });
});
