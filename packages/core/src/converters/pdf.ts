import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { neutralizeExtractedMarkdownBody } from './sanitize.js';
import {
  INGESTION_INSTALL_HINTS,
  probeIngestionTools,
  runBoundedSubprocess,
  type IngestionToolsProbe,
} from './subprocess.js';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  NORMALIZER_VERSION,
  PRIORITY_OVERRIDE,
  type ChapterSpan,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type GarbleMetrics,
  type PageGarbleMetrics,
  type PageOffsetSpan,
  type StreamInfo,
} from './types.js';

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]);

export function hasPdfMagic(bytes: Uint8Array): boolean {
  if (bytes.length < PDF_MAGIC.length) return false;
  for (let i = 0; i < PDF_MAGIC.length; i++) {
    if (bytes[i] !== PDF_MAGIC[i]) return false;
  }
  return true;
}

export interface GarbleThresholds {
  readonly minTotalChars: number;
  readonly minMedianChars: number;
  readonly minPageChars: number;
  readonly maxSparsePageRatio: number;
  readonly minPrintableRatio: number;
  readonly maxReplacementRatio: number;
  readonly maxSymbolGarbleScore: number;
  readonly minAlphaRatio: number;
}

export const DEFAULT_GARBLE_THRESHOLDS: GarbleThresholds = Object.freeze({
  minTotalChars: 500,
  minMedianChars: 150,
  minPageChars: 150,
  maxSparsePageRatio: 0.4,
  minPrintableRatio: 0.85,
  maxReplacementRatio: 0.02,
  maxSymbolGarbleScore: 0.03,
  minAlphaRatio: 0.45,
});

export interface PdfOcrOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly noOcr?: boolean;
  readonly maxOcrPages?: number;
  readonly ocrTimeoutMs?: number;
  readonly perPageTimeoutMs?: number;
  readonly dpi?: number;
  readonly lang?: string;
  readonly maxScratchBytes?: number;
  readonly cacheDir?: string;
  readonly sourceSha256?: string;
  readonly thresholds?: Partial<GarbleThresholds>;
  readonly scratchParentDir?: string;
}

export function dehyphenatePageText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Remove soft hyphen U+00AD and rejoin line-break hyphenated alphabetic words
  return normalized
    .replace(/\u00AD\n/g, '')
    .replace(/\u00AD/g, '')
    .replace(/([A-Za-z]{2,})-\n([a-z]{2,})/g, '$1$2')
    .trim();
}

function computePageMetrics(pageNum: number, text: string, t: GarbleThresholds): PageGarbleMetrics {
  const trimmed = text.trim();
  let nonWs = 0;
  let printable = 0;
  let replacementOrCtrl = 0;
  let pua = 0;

  for (let i = 0; i < trimmed.length; ) {
    const cp = trimmed.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    i += step;
    if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) continue;
    nonWs++;
    if (cp === 0xfffd || (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f) {
      replacementOrCtrl++;
    } else if (cp >= 0xe000 && cp <= 0xf8ff) {
      pua++;
    } else {
      printable++;
    }
  }

  const chars = nonWs;
  const printableRatio = chars > 0 ? printable / chars : 0;
  const replacementCharRatio = chars > 0 ? replacementOrCtrl / chars : 0;
  const symbolGarbleScore = chars > 0 ? pua / chars : 0;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  let alphaWords = 0;
  for (const tok of tokens) {
    if (/[\p{L}]/u.test(tok)) alphaWords++;
  }
  const alphaWordRatio = tokens.length > 0 ? alphaWords / tokens.length : 0;

  const reasons: string[] = [];
  if (chars < t.minPageChars) reasons.push(`chars_under_${t.minPageChars}`);
  if (chars > 0 && printableRatio < t.minPrintableRatio) reasons.push('low_printable_ratio');
  if (chars > 0 && replacementCharRatio > t.maxReplacementRatio) reasons.push('high_replacement_ratio');
  if (chars > 0 && symbolGarbleScore > t.maxSymbolGarbleScore) reasons.push('high_symbol_garble');
  if (chars >= 40 && alphaWordRatio < t.minAlphaRatio) reasons.push('low_alpha_word_ratio');

  return {
    page: pageNum,
    chars,
    printableRatio: Math.round(printableRatio * 1e4) / 1e4,
    replacementCharRatio: Math.round(replacementCharRatio * 1e4) / 1e4,
    symbolGarbleScore: Math.round(symbolGarbleScore * 1e4) / 1e4,
    alphaWordRatio: Math.round(alphaWordRatio * 1e4) / 1e4,
    flagged: reasons.length > 0,
    reasons,
  };
}

export function analyzePdfPages(
  pages: readonly string[],
  overrides?: Partial<GarbleThresholds>,
): GarbleMetrics {
  const t: GarbleThresholds = { ...DEFAULT_GARBLE_THRESHOLDS, ...(overrides ?? {}) };
  const perPage: PageGarbleMetrics[] = pages.map((text, idx) => computePageMetrics(idx + 1, text, t));
  const counts = perPage.map((p) => p.chars).sort((a, b) => a - b);
  const totalChars = counts.reduce((sum, n) => sum + n, 0);
  const pageCount = perPage.length;
  const mid = Math.floor(counts.length / 2);
  const medianChars =
    counts.length === 0
      ? 0
      : counts.length % 2 === 1
        ? counts[mid]
        : (counts[mid - 1] + counts[mid]) / 2;
  const under150 = perPage.filter((p) => p.chars < t.minPageChars).length;
  const pctUnder150 = pageCount > 0 ? under150 / pageCount : 1;

  // Document-level aggregate ratios weighted by chars
  const allText = pages.join('\n');
  const docAgg = computePageMetrics(0, allText, t);

  const documentReasons: string[] = [];
  if (totalChars < t.minTotalChars) documentReasons.push(`total_chars_under_${t.minTotalChars}`);
  if (pageCount >= 5 && medianChars < t.minMedianChars) {
    documentReasons.push(`median_chars_under_${t.minMedianChars}`);
  }
  if (pageCount >= 5 && pctUnder150 > t.maxSparsePageRatio) {
    documentReasons.push(`pct_pages_under_${t.minPageChars}_over_${t.maxSparsePageRatio}`);
  }
  if (totalChars > 0 && docAgg.printableRatio < t.minPrintableRatio) {
    documentReasons.push('low_printable_ratio');
  }
  if (totalChars > 0 && docAgg.replacementCharRatio > t.maxReplacementRatio) {
    documentReasons.push('high_replacement_ratio');
  }
  if (totalChars > 0 && docAgg.symbolGarbleScore > t.maxSymbolGarbleScore) {
    documentReasons.push('high_symbol_garble');
  }
  if (totalChars > 0 && docAgg.alphaWordRatio < t.minAlphaRatio) {
    documentReasons.push('low_alpha_word_ratio');
  }

  const flaggedPages = perPage.filter((p) => p.flagged).map((p) => p.page);

  return {
    total_chars: totalChars,
    pages: pageCount,
    median_chars_per_page: medianChars,
    pct_pages_under_150_chars: Math.round(pctUnder150 * 1e4) / 1e4,
    printable_ratio: docAgg.printableRatio,
    replacement_char_ratio: docAgg.replacementCharRatio,
    symbol_garble_score: docAgg.symbolGarbleScore,
    alpha_word_ratio: docAgg.alphaWordRatio,
    document_triggered: documentReasons.length > 0,
    document_reasons: documentReasons,
    flagged_pages: flaggedPages,
    per_page: perPage,
  };
}

function splitFormFeedPages(raw: string, expectedPages?: number): string[] {
  const parts = raw.split('\f');
  // pdftotext appends a trailing form-feed after the last page
  if (parts.length > 1 && parts[parts.length - 1].trim() === '') {
    parts.pop();
  }
  const cleaned = parts.map((p) => dehyphenatePageText(p));
  if (expectedPages && expectedPages > cleaned.length) {
    while (cleaned.length < expectedPages) cleaned.push('');
  }
  return cleaned.length > 0 ? cleaned : [''];
}

function parsePdfInfo(stdout: string): { title?: string; pages?: number; encrypted: boolean } {
  let title: string | undefined;
  let pages: number | undefined;
  let encrypted = false;
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (key === 'title' && val) title = val;
    else if (key === 'pages') {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n) && n > 0) pages = n;
    } else if (key === 'encrypted') {
      encrypted = /^yes\b/i.test(val);
    }
  }
  return { title, pages, encrypted };
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isFile()) total += statSync(full).size;
      else if (entry.isDirectory()) total += dirSizeBytes(full);
    }
  } catch {}
  return total;
}

function formatPageRanges(pages: readonly number[]): string {
  if (!pages.length) return '';
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      ranges.push(start === prev ? String(start) : `${start}-${prev}`);
      start = prev = sorted[i];
    }
  }
  ranges.push(start === prev ? String(start) : `${start}-${prev}`);
  return ranges.join(',');
}

function ocrCacheFile(
  cacheDir: string,
  sourceSha256: string,
  page: number,
  dpi: number,
  lang: string,
  engineVer: string,
): string {
  const key = createHash('sha256')
    .update(`${sourceSha256}:${page}:${dpi}:${lang}:${engineVer}`)
    .digest('hex');
  return join(cacheDir, `${key}.txt`);
}

function assemblePagesMarkdown(
  pages: readonly string[],
  ocrPageSet: ReadonlySet<number>,
): { markdown: string; pageOffsets: PageOffsetSpan[]; chapters: ChapterSpan[] } {
  const parts: string[] = [];
  const pageOffsets: PageOffsetSpan[] = [];
  const chapters: ChapterSpan[] = [];
  let cursor = 0;

  for (let i = 0; i < pages.length; i++) {
    const pageNum = i + 1;
    const body = neutralizeExtractedMarkdownBody(pages[i]);
    const block = `<!-- page ${pageNum} -->\n${body}`;
    const sep = parts.length > 0 ? '\n\n' : '';
    if (sep) {
      parts.push(sep);
      cursor += sep.length;
    }
    const startOffset = cursor;
    parts.push(block);
    cursor += block.length;
    pageOffsets.push({
      page: pageNum,
      startOffset,
      endOffset: cursor,
      chars: body.length,
      ocrApplied: ocrPageSet.has(pageNum),
    });

    const headingMatch = body.match(/^#{1,4}\s+(.+)$/m);
    if (headingMatch) {
      chapters.push({
        index: chapters.length,
        title: headingMatch[1].trim(),
        startOffset,
        endOffset: cursor,
        startPage: pageNum,
        endPage: pageNum,
      });
    }
  }

  return { markdown: parts.join(''), pageOffsets, chapters };
}

function ocrUnavailableError(metrics: GarbleMetrics, probe: IngestionToolsProbe, reason: string): DocumentConversionError {
  const hint =
    process.platform === 'darwin'
      ? INGESTION_INSTALL_HINTS.darwin
      : INGESTION_INSTALL_HINTS.linux;
  return new DocumentConversionError(
    'document_unreadable',
    `GSKILLS_BOOKS_OCR_UNAVAILABLE: PDF failed text-layer quality gate (${metrics.document_reasons.join(', ') || 'sparse/garbled pages'}) and OCR is unavailable (${reason}).`,
    `Install OCR tools (${hint}) or pass --no-ocr / adjust density thresholds.`,
    reason,
    {
      fix: `macOS: ${INGESTION_INSTALL_HINTS.darwin} | Debian/Ubuntu: ${INGESTION_INSTALL_HINTS.linux}`,
      detail: {
        error_code: 'GSKILLS_BOOKS_OCR_UNAVAILABLE',
        metrics,
        missing_prerequisites: probe.missing_prerequisites,
        install_hints: INGESTION_INSTALL_HINTS,
      },
    },
  );
}

export async function extractPdfWithOcr(
  input: Buffer | string,
  opts: PdfOcrOptions = {},
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
): Promise<DocumentConverterResult> {
  const env = opts.env ?? process.env;
  const probe = probeIngestionTools({ env, policyDisabled: opts.noOcr });
  if (!probe.backends.pdftotext.runnable || !probe.backends.pdftotext.path) {
    throw new DocumentConversionError(
      'document_unreadable',
      'pdftotext is not available on PATH.',
      `Install poppler tools (${process.platform === 'darwin' ? 'brew install poppler' : 'sudo apt-get install -y poppler-utils'}).`,
      'pdftotext_missing',
    );
  }

  const scratchBase = opts.scratchParentDir ?? tmpdir();
  mkdirSync(scratchBase, { recursive: true });
  const scratchDir = mkdtempSync(join(scratchBase, 'gskills-pdf-'));
  chmodSync(scratchDir, 0o700);

  try {
    let pdfPath: string;
    let sourceSha256 = opts.sourceSha256;
    if (Buffer.isBuffer(input)) {
      if (input.length > limits.maxInputBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `PDF input size (${input.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`,
          'Split the PDF or raise maxInputBytes for local CLI book ingestion.',
          'input_size_limit',
        );
      }
      if (!hasPdfMagic(input)) {
        throw new DocumentConversionError(
          'document_unsupported',
          'Input does not start with %PDF- magic bytes.',
          'Provide a valid PDF document.',
          'invalid_pdf_magic',
        );
      }
      sourceSha256 = sourceSha256 ?? createHash('sha256').update(input).digest('hex');
      pdfPath = join(scratchDir, 'input.pdf');
      writeFileSync(pdfPath, input, { mode: 0o600 });
    } else {
      pdfPath = input;
      const st = statSync(pdfPath);
      if (st.size > limits.maxInputBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `PDF file size (${st.size} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`,
          'Split the PDF or raise maxInputBytes for local CLI book ingestion.',
          'input_size_limit',
        );
      }
      if (!sourceSha256) {
        sourceSha256 = createHash('sha256').update(readFileSync(pdfPath)).digest('hex');
      }
    }

    // 1. Encryption & metadata check via pdfinfo (15s timeout)
    let title: string | undefined;
    let infoPages: number | undefined;
    let encryptedFlag = false;
    if (probe.backends.pdfinfo.runnable && probe.backends.pdfinfo.path) {
      const infoRes = await runBoundedSubprocess(probe.backends.pdfinfo.path, [pdfPath], {
        env,
        timeoutMs: 15_000,
      });
      if (infoRes.code !== 0) {
        if (/password|encrypt/i.test(infoRes.stderr)) {
          throw new DocumentConversionError(
            'document_encrypted',
            'GSKILLS_BOOKS_ENCRYPTED: PDF is encrypted and requires a password.',
            'Provide a decrypted, DRM-free PDF copy.',
            'pdf_encrypted',
            { fix: 'Provide a decrypted, DRM-free PDF copy.' },
          );
        }
      } else {
        const parsed = parsePdfInfo(infoRes.stdout);
        title = parsed.title;
        infoPages = parsed.pages;
        encryptedFlag = parsed.encrypted;
      }
    }

    // 2. Streamed reading-order pdftotext over bounded stdout pipe (NO -layout, live byte-cap termination)
    const maxRawTxtBytes = Math.max(limits.maxOutputBytes * 4, 32 * 1024 * 1024);
    const txtRes = await runBoundedSubprocess(
      probe.backends.pdftotext.path,
      [pdfPath, '-'],
      { env, timeoutMs: 120_000, maxOutputBytes: maxRawTxtBytes },
    );
    if (txtRes.overflow) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `pdftotext output exceeded extraction budget (${maxRawTxtBytes} bytes) during streaming extraction.`,
        'Split the PDF into smaller volumes or raise maxOutputBytes.',
        'pdftotext_output_limit',
        { detail: { max_bytes: maxRawTxtBytes } },
      );
    }
    if (txtRes.timedOut) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        'pdftotext timed out while extracting text.',
        'Split the PDF into smaller volumes.',
        'pdftotext_timeout',
      );
    }
    if (txtRes.code !== 0) {
      if (encryptedFlag || /password|encrypt|permission/i.test(txtRes.stderr)) {
        throw new DocumentConversionError(
          'document_encrypted',
          'GSKILLS_BOOKS_ENCRYPTED: PDF is encrypted and cannot be extracted without a password.',
          'Provide a decrypted, DRM-free PDF copy.',
          'pdf_encrypted',
          { fix: 'Provide a decrypted, DRM-free PDF copy.' },
        );
      }
      throw new DocumentConversionError(
        'document_unreadable',
        `pdftotext failed to extract text: ${(txtRes.stderr || txtRes.spawnError || 'exit ' + txtRes.code).trim()}`,
        'Verify the PDF is valid and uncorrupted.',
        'pdftotext_failed',
      );
    }
    const rawTxt = txtRes.stdout;
    const pages = splitFormFeedPages(rawTxt, infoPages);

    // 3. Per-page AND document-level OR-based garble / density gate
    const initialMetrics = analyzePdfPages(pages, opts.thresholds);
    const ocrPagesApplied = new Set<number>();
    let finalMetrics = initialMetrics;

    const HARD_GARBLE_REASONS = new Set(['high_replacement_ratio', 'high_symbol_garble', 'low_printable_ratio']);
    const hasGarbledPage = initialMetrics.per_page.some((p) =>
      p.reasons.some((r) => HARD_GARBLE_REASONS.has(r)),
    );
    const needsOcrHard = initialMetrics.document_triggered || hasGarbledPage;
    const flaggedPages =
      needsOcrHard && initialMetrics.flagged_pages.length === 0
        ? pages.map((_, i) => i + 1)
        : [...initialMetrics.flagged_pages];

    if (flaggedPages.length > 0) {
      const maxOcrPages = opts.maxOcrPages ?? 500;
      const totalBudgetMs = opts.ocrTimeoutMs ?? 600_000;
      const perPageTimeoutMs = opts.perPageTimeoutMs ?? 60_000;
      const dpi = opts.dpi ?? 200;
      const lang = opts.lang ?? 'eng';
      const maxScratchBytes = opts.maxScratchBytes ?? 256 * 1024 * 1024;

      if (opts.noOcr || probe.policy_disabled) {
        if (needsOcrHard) {
          throw ocrUnavailableError(
            initialMetrics,
            probe,
            opts.noOcr ? 'ocr_disabled_by_flag' : 'ocr_policy_disabled',
          );
        }
      } else if (!probe.ocr_ready) {
        if (needsOcrHard) {
          throw ocrUnavailableError(initialMetrics, probe, 'ocr_binaries_missing');
        }
      } else {
        if (flaggedPages.length > maxOcrPages) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `PDF requires OCR on ${flaggedPages.length} pages, exceeding maxOcrPages (${maxOcrPages}).`,
            `Raise --max-ocr-pages or split the PDF into smaller volumes.`,
            'ocr_page_limit_exceeded',
          );
        }

        const cacheDir = opts.cacheDir;
        if (cacheDir) mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

        const useOcrmypdf = probe.backends.ocrmypdf.runnable && Boolean(probe.backends.ocrmypdf.path);
        const engineVer = useOcrmypdf
          ? `ocrmypdf:${probe.backends.ocrmypdf.version ?? 'unknown'}`
          : `tesseract:${probe.backends.tesseract.version ?? 'unknown'}`;

        const uncachedFlagged: number[] = [];
        for (const p of flaggedPages) {
          if (cacheDir && sourceSha256) {
            const cf = ocrCacheFile(cacheDir, sourceSha256, p, dpi, lang, engineVer);
            if (existsSync(cf)) {
              pages[p - 1] = dehyphenatePageText(readFileSync(cf, 'utf8'));
              ocrPagesApplied.add(p);
              continue;
            }
          }
          uncachedFlagged.push(p);
        }

        const ocrDeadline = Date.now() + totalBudgetMs;
        const scratchEnv: NodeJS.ProcessEnv = {
          ...env,
          TMPDIR: scratchDir,
          TEMP: scratchDir,
          TMP: scratchDir,
        };

        if (uncachedFlagged.length > 0) {
          if (useOcrmypdf && probe.backends.ocrmypdf.path) {
            const pageSpec = formatPageRanges(uncachedFlagged);
            const ocrPdfPath = join(scratchDir, 'ocr.pdf');
            const jobs = String(Math.max(1, Math.min(4, cpus().length || 1)));
            const remainingMs = Math.max(1000, Math.min(totalBudgetMs, uncachedFlagged.length * perPageTimeoutMs));

            // Targeted --force-ocr --pages <flagged> (NEVER --skip-text on flagged pages!)
            const ocrRes = await runBoundedSubprocess(
              probe.backends.ocrmypdf.path,
              [
                '--force-ocr',
                '--pages',
                pageSpec,
                '--output-type',
                'pdf',
                '--jobs',
                jobs,
                '-l',
                lang,
                pdfPath,
                ocrPdfPath,
              ],
              {
                env: scratchEnv,
                timeoutMs: remainingMs,
                quotaCheck: () => dirSizeBytes(scratchDir) > maxScratchBytes,
                quotaPollMs: 50,
              },
            );
            if (ocrRes.quotaExceeded || dirSizeBytes(scratchDir) > maxScratchBytes) {
              throw new DocumentConversionError(
                'document_limit_exceeded',
                `OCR scratch directory exceeded disk cap (${maxScratchBytes} bytes).`,
                'Split the PDF or lower OCR DPI.',
                'ocr_disk_limit',
              );
            }
            if (ocrRes.timedOut) {
              throw new DocumentConversionError(
                'document_limit_exceeded',
                `ocrmypdf exceeded timeout (${remainingMs}ms) on pages ${pageSpec}.`,
                'Raise --ocr-timeout-ms or process fewer pages per run.',
                'ocr_timeout',
              );
            }
            if (ocrRes.code !== 0 || !existsSync(ocrPdfPath)) {
              throw new DocumentConversionError(
                'document_unreadable',
                `ocrmypdf failed on pages ${pageSpec}: ${(ocrRes.stderr || ocrRes.spawnError || 'exit ' + ocrRes.code).trim()}`,
                'Verify ocrmypdf and tesseract language data are installed properly.',
                'ocr_failed',
              );
            }
            chmodSync(ocrPdfPath, 0o600);

            const reTxtRes = await runBoundedSubprocess(
              probe.backends.pdftotext.path,
              [ocrPdfPath, '-'],
              { env, timeoutMs: 120_000, maxOutputBytes: maxRawTxtBytes },
            );
            if (reTxtRes.overflow) {
              throw new DocumentConversionError(
                'document_limit_exceeded',
                `Post-OCR extracted text exceeded extraction budget (${maxRawTxtBytes} bytes) during streaming extraction.`,
                'Split the PDF into smaller volumes before OCR.',
                'ocr_output_limit',
                { detail: { max_bytes: maxRawTxtBytes } },
              );
            }
            if (reTxtRes.timedOut) {
              throw new DocumentConversionError(
                'document_limit_exceeded',
                'pdftotext timed out on OCR output PDF.',
                'Split the PDF into smaller volumes before OCR.',
                'ocr_pdftotext_timeout',
              );
            }
            if (reTxtRes.code !== 0) {
              throw new DocumentConversionError(
                'document_unreadable',
                'pdftotext failed on OCR output PDF.',
                'Inspect the PDF and OCR installation.',
                'ocr_pdftotext_failed',
              );
            }
            const ocrExtractedPages = splitFormFeedPages(reTxtRes.stdout, pages.length);
            for (const p of uncachedFlagged) {
              const recovered = ocrExtractedPages[p - 1] ?? '';
              pages[p - 1] = recovered;
              ocrPagesApplied.add(p);
              if (cacheDir && sourceSha256) {
                const cf = ocrCacheFile(cacheDir, sourceSha256, p, dpi, lang, engineVer);
                writeFileSync(cf, recovered, { mode: 0o600 });
              }
            }
          } else if (
            probe.backends.pdftoppm.runnable &&
            probe.backends.pdftoppm.path &&
            probe.backends.tesseract.runnable &&
            probe.backends.tesseract.path
          ) {
            for (const p of uncachedFlagged) {
              const remaining = ocrDeadline - Date.now();
              if (remaining <= 0) {
                throw new DocumentConversionError(
                  'document_limit_exceeded',
                  `PDF OCR exceeded total timeout budget (${totalBudgetMs}ms) at page ${p}.`,
                  'Raise --ocr-timeout-ms or split the PDF.',
                  'ocr_timeout',
                );
              }
              const pageTimeout = Math.min(perPageTimeoutMs, remaining);
              const prefix = join(scratchDir, `page-${p}`);
              const ppmRes = await runBoundedSubprocess(
                probe.backends.pdftoppm.path,
                ['-png', '-r', String(dpi), '-f', String(p), '-l', String(p), pdfPath, prefix],
                {
                  env: scratchEnv,
                  timeoutMs: pageTimeout,
                  quotaCheck: () => dirSizeBytes(scratchDir) > maxScratchBytes,
                  quotaPollMs: 50,
                },
              );
              if (ppmRes.quotaExceeded || dirSizeBytes(scratchDir) > maxScratchBytes) {
                throw new DocumentConversionError(
                  'document_limit_exceeded',
                  `OCR scratch directory exceeded disk cap (${maxScratchBytes} bytes) at page ${p}.`,
                  'Lower DPI or split the PDF.',
                  'ocr_disk_limit',
                );
              }
              if (ppmRes.timedOut) {
                throw new DocumentConversionError(
                  'document_limit_exceeded',
                  `pdftoppm timed out rendering page ${p}.`,
                  'Raise --ocr-timeout-ms or lower DPI.',
                  'ocr_timeout',
                );
              }
              if (ppmRes.code !== 0) {
                throw new DocumentConversionError(
                  'document_unreadable',
                  `pdftoppm failed on page ${p}: ${(ppmRes.stderr || 'exit ' + ppmRes.code).trim()}`,
                  'Verify the PDF page is renderable.',
                  'ocr_render_failed',
                );
              }
              const pngs = readdirSync(scratchDir)
                .filter((f) => f.startsWith(`page-${p}`) && f.endsWith('.png'))
                .sort();
              if (!pngs.length) {
                throw new DocumentConversionError(
                  'document_unreadable',
                  `pdftoppm produced no PNG output for page ${p}.`,
                  'Verify the PDF page count and structure.',
                  'ocr_render_empty',
                );
              }
              const imgPath = join(scratchDir, pngs[0]);
              chmodSync(imgPath, 0o600);
              try {
                const tessRes = await runBoundedSubprocess(
                  probe.backends.tesseract.path,
                  [imgPath, 'stdout', '-l', lang],
                  { env: scratchEnv, timeoutMs: pageTimeout },
                );
                if (tessRes.timedOut) {
                  throw new DocumentConversionError(
                    'document_limit_exceeded',
                    `tesseract timed out on page ${p}.`,
                    'Raise --ocr-timeout-ms or simplify page layout.',
                    'ocr_timeout',
                  );
                }
                if (tessRes.code !== 0) {
                  throw new DocumentConversionError(
                    'document_unreadable',
                    `tesseract failed on page ${p}: ${(tessRes.stderr || 'exit ' + tessRes.code).trim()}`,
                    'Verify tesseract and eng language pack are installed.',
                    'ocr_failed',
                  );
                }
                const recovered = dehyphenatePageText(tessRes.stdout);
                pages[p - 1] = recovered;
                ocrPagesApplied.add(p);
                if (cacheDir && sourceSha256) {
                  const cf = ocrCacheFile(cacheDir, sourceSha256, p, dpi, lang, engineVer);
                  writeFileSync(cf, recovered, { mode: 0o600 });
                }
              } finally {
                for (const png of pngs) {
                  rmSync(join(scratchDir, png), { force: true });
                }
              }
            }
          }
        }

        // Re-run garble gate on post-OCR output (both document-level and hard per-page encoding garble)
        finalMetrics = analyzePdfPages(pages, opts.thresholds);
        const postOcrHardGarbledPages = finalMetrics.per_page
          .filter((p) => p.reasons.some((r) => HARD_GARBLE_REASONS.has(r)))
          .map((p) => p.page);
        if (finalMetrics.document_triggered || postOcrHardGarbledPages.length > 0) {
          const affectedList = finalMetrics.flagged_pages.length > 0 ? finalMetrics.flagged_pages : postOcrHardGarbledPages;
          const affected = formatPageRanges(affectedList);
          const reasons = [
            ...finalMetrics.document_reasons,
            ...(postOcrHardGarbledPages.length > 0 ? [`garbled_pages_${postOcrHardGarbledPages.join(',')}`] : []),
          ];
          throw new DocumentConversionError(
            'document_unreadable',
            `GSKILLS_BOOKS_GARBLE_AFTER_OCR: PDF output remained sparse or garbled after OCR (pages: ${affected || 'all'}; reasons: ${reasons.join(', ')}).`,
            'Inspect scan quality or provide a cleaner source PDF.',
            'garble_after_ocr',
            {
              detail: {
                error_code: 'GSKILLS_BOOKS_GARBLE_AFTER_OCR',
                affected_pages: finalMetrics.flagged_pages,
                metrics: finalMetrics,
              },
            },
          );
        }
      }
    }

    const { markdown, pageOffsets, chapters } = assemblePagesMarkdown(pages, ocrPagesApplied);
    let finalMarkdown = markdown;
    let truncated = false;
    let truncatedReason: string | undefined;
    let finalPageOffsets = pageOffsets;
    let finalChapters = chapters;
    if (Buffer.byteLength(finalMarkdown, 'utf8') > limits.maxOutputBytes) {
      finalMarkdown = Buffer.from(finalMarkdown, 'utf8').subarray(0, limits.maxOutputBytes).toString('utf8');
      truncated = true;
      truncatedReason = 'max_output_bytes';
      const maxLen = finalMarkdown.length;
      finalPageOffsets = pageOffsets
        .filter((po) => po.startOffset < maxLen)
        .map((po) => ({ ...po, endOffset: Math.min(po.endOffset, maxLen) }));
      finalChapters = chapters
        .filter((ch) => ch.startOffset < maxLen)
        .map((ch) => ({ ...ch, endOffset: Math.min(ch.endOffset, maxLen) }));
    }

    const ocrPages = [...ocrPagesApplied].sort((a, b) => a - b);

    return {
      markdown: finalMarkdown,
      title,
      converterId: 'gskills-pdf-ocr-override',
      convertedFrom: 'pdf',
      ...(truncated ? { truncated: true, truncatedReason } : {}),
      pdfPages: pages.length,
      pdfTextLayer: ocrPages.length > 0 ? (ocrPages.length === pages.length ? 'ocr' : 'mixed-ocr') : 'text',
      chapters: finalChapters,
      pageOffsets: finalPageOffsets,
      ocrApplied: ocrPages.length > 0,
      ocrPages,
      normalizerVersion: NORMALIZER_VERSION,
      garbleMetrics: finalMetrics,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export class PdfOcrConverter implements DocumentConverter {
  readonly id = 'gskills-pdf-ocr-override';
  readonly priority = PRIORITY_OVERRIDE;
  private readonly options: PdfOcrOptions;

  constructor(options: PdfOcrOptions = {}) {
    this.options = options;
  }

  accepts(bytes: Buffer, info: StreamInfo, _limits: ConversionBudgetLimits): boolean {
    const isPdf = info.detectedContainer === 'pdf' || hasPdfMagic(bytes);
    if (!isPdf) return false;
    const probe = probeIngestionTools({
      env: this.options.env,
      policyDisabled: this.options.noOcr,
    });
    return probe.text_ready;
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
  ): Promise<DocumentConverterResult> {
    return extractPdfWithOcr(bytes, this.options, limits);
  }
}
