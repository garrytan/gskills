#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, realpathSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOK_CLI_CONVERSION_LIMITS,
  NORMALIZER_VERSION,
  createDefaultConverterRegistry,
  extractPdfWithOcr,
  hasPdfMagic,
  isDocumentConversionError,
  neutralizeExtractedMarkdownBody,
} from "../core/converters.js";
import {
  EXIT_CODES,
  SkillError,
  emitJson,
  runCli,
  writeFileAtomic,
  writeJsonAtomic,
} from "../skill-cli.mjs";
import {
  BookPipelineError,
  assertNotSourceCollision,
  assertNotTrackedGitWorktree,
  resolveBookRoot,
  storePaths,
} from "./paths.mjs";
import { canonicalBookSourceSlug, slugifySegment } from "./slug.mjs";

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g;

export function estimateTokens(text) {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkLen = text.length - cjkCount;
  return cjkCount + Math.ceil(nonCjkLen / 4);
}

function charsForTokens(text, startIdx, targetTokens) {
  let tokens = 0;
  let nonCjk = 0;
  let i = startIdx;
  const len = text.length;
  while (i < len && tokens < targetTokens) {
    const ch = text.charCodeAt(i);
    const isCjk =
      (ch >= 0x3040 && ch <= 0x30ff) ||
      (ch >= 0x3400 && ch <= 0x9fff) ||
      (ch >= 0xac00 && ch <= 0xd7af);
    if (isCjk) {
      tokens += 1;
    } else {
      nonCjk += 1;
      if (nonCjk === 4) {
        tokens += 1;
        nonCjk = 0;
      }
    }
    i++;
  }
  return Math.max(startIdx + 1, i);
}

function extractHeadingAt(text, offset) {
  const prefix = text.slice(0, offset + 1);
  let lastHeading = null;
  const re = /^#{1,4}\s+(.+)$/gm;
  let m;
  while ((m = re.exec(prefix))) {
    lastHeading = m[1].trim();
  }
  return lastHeading;
}

function extractPageRange(chunkText, fallbackPrevPage = null) {
  const pages = [];
  const re = /<!--\s*page\s+(\d+)\s*-->/g;
  let m;
  let firstMatchIdx = -1;
  while ((m = re.exec(chunkText))) {
    if (firstMatchIdx === -1) firstMatchIdx = m.index;
    pages.push(Number.parseInt(m[1], 10));
  }
  if (pages.length > 0) {
    // If non-whitespace text precedes the first page marker in this chunk, include the active prior page
    if (fallbackPrevPage !== null && firstMatchIdx > 0 && /\S/.test(chunkText.slice(0, firstMatchIdx))) {
      pages.push(fallbackPrevPage);
    }
    return [Math.min(...pages), Math.max(...pages)];
  }
  return fallbackPrevPage !== null ? [fallbackPrevPage, fallbackPrevPage] : null;
}

function activePageAtOffset(text, offset, isPdf) {
  if (!isPdf) return null;
  const prefix = text.slice(0, offset);
  let last = 1;
  const re = /<!--\s*page\s+(\d+)\s*-->/g;
  let m;
  while ((m = re.exec(prefix))) {
    last = Number.parseInt(m[1], 10);
  }
  return last;
}

function findHeadingBreakpoints(text) {
  const breaks = [];
  const re = /^#{1,4}\s+.+$/gm;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > 0) breaks.push(m.index);
  }
  return breaks;
}

function chooseChunkEnd(text, start, minEnd, maxEnd, headingBreaks) {
  if (maxEnd >= text.length) return text.length;

  // 1. Prefer h1..h4 heading boundary within [minEnd, maxEnd]
  for (let i = headingBreaks.length - 1; i >= 0; i--) {
    const bp = headingBreaks[i];
    if (bp <= maxEnd && bp >= minEnd) return bp;
  }

  // 2. Fall back to paragraph boundary (\n\n) within [minEnd, maxEnd]
  const paraIdx = text.lastIndexOf("\n\n", maxEnd);
  if (paraIdx >= minEnd && paraIdx > start) return paraIdx + 2;

  // 3. Fall back to single newline within [minEnd, maxEnd]
  const nlIdx = text.lastIndexOf("\n", maxEnd);
  if (nlIdx >= minEnd && nlIdx > start) return nlIdx + 1;

  // 4. Fall back to whitespace within [minEnd, maxEnd]
  for (let i = maxEnd; i >= minEnd && i > start; i--) {
    if (/\s/.test(text[i])) return i + 1;
  }

  // 5. Hard character boundary — guarantees forward progress on unsplittable giant blocks!
  return Math.max(start + 1, Math.min(text.length, maxEnd));
}

function computeOverlapStart(text, chunkStart, chunkEnd, overlapTokens) {
  if (overlapTokens <= 0 || chunkEnd >= text.length) return chunkEnd;
  let tokens = 0;
  let nonCjk = 0;
  let i = chunkEnd;
  while (i > chunkStart + 1 && tokens < overlapTokens) {
    i--;
    const ch = text.charCodeAt(i);
    const isCjk =
      (ch >= 0x3040 && ch <= 0x30ff) ||
      (ch >= 0x3400 && ch <= 0x9fff) ||
      (ch >= 0xac00 && ch <= 0xd7af);
    if (isCjk) {
      tokens += 1;
    } else {
      nonCjk += 1;
      if (nonCjk === 4) {
        tokens += 1;
        nonCjk = 0;
      }
    }
  }
  // Never move backward or fail to make forward progress!
  const candidate = Math.max(chunkStart + 1, i);
  if (candidate <= chunkStart) return chunkEnd;
  return candidate;
}

export function chunkNormalizedText(
  normalizedText,
  {
    minTokens = 8000,
    maxTokens = 16000,
    overlapTokens = 300,
    isPdf = false,
  } = {},
) {
  const text = String(normalizedText ?? "");
  if (!text.length) return [];
  const effMin = Math.max(1, Math.min(minTokens, maxTokens));
  const effMax = Math.max(effMin, maxTokens);
  const effOverlap = Math.max(0, Math.min(overlapTokens, Math.floor(effMax / 4)));

  const headingBreaks = findHeadingBreakpoints(text);
  const chunks = [];
  let start = 0;
  let lastPage = isPdf ? 1 : null;

  while (start < text.length) {
    const minEnd = charsForTokens(text, start, effMin);
    const maxEnd = charsForTokens(text, start, effMax);
    const end = chooseChunkEnd(text, start, Math.min(minEnd, text.length), Math.min(maxEnd, text.length), headingBreaks);
    const safeEnd = Math.max(start + 1, Math.min(text.length, end));
    const slice = text.slice(start, safeEnd);
    const startPage = isPdf ? activePageAtOffset(text, start, true) : null;
    const pageRange = isPdf ? extractPageRange(slice, startPage ?? lastPage) : extractPageRange(slice, null);
    if (pageRange) lastPage = pageRange[1];
    const chapter = extractHeadingAt(text, start) || extractHeadingAt(slice, slice.length) || null;
    const idx = chunks.length + 1;

    chunks.push({
      chunk_id: "chunk-" + String(idx).padStart(4, "0"),
      index: idx,
      start_offset: start,
      end_offset: safeEnd,
      sha256: createHash("sha256").update(slice, "utf8").digest("hex"),
      tokens: estimateTokens(slice),
      chapter,
      page_range: pageRange,
      text: slice,
    });

    if (safeEnd >= text.length) break;
    const nextStart = computeOverlapStart(text, start, safeEnd, effOverlap);
    start = nextStart > start ? nextStart : safeEnd;
  }

  return chunks;
}

function mapConverterError(err) {
  if (err instanceof BookPipelineError) return err;
  if (isDocumentConversionError(err)) {
    if (err.code === "document_encrypted") {
      return new BookPipelineError("GSKILLS_BOOKS_ENCRYPTED", err.message, {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: err.fix || err.suggestion || "Provide a DRM-free, unencrypted copy.",
        detail: err.detail,
      });
    }
    if (err.reason === "ocr_unavailable" || err.reason === "ocr_binaries_missing" || err.reason === "ocr_disabled_by_flag" || err.reason === "ocr_policy_disabled" || err.message.includes("GSKILLS_BOOKS_OCR_UNAVAILABLE")) {
      return new BookPipelineError("GSKILLS_BOOKS_OCR_UNAVAILABLE", err.message, {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: err.fix || err.suggestion,
        detail: err.detail,
      });
    }
    if (err.reason === "garble_after_ocr" || err.message.includes("GSKILLS_BOOKS_GARBLE_AFTER_OCR")) {
      return new BookPipelineError("GSKILLS_BOOKS_GARBLE_AFTER_OCR", err.message, {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: err.fix || err.suggestion,
        detail: err.detail,
      });
    }
    if (err.code === "document_limit_exceeded") {
      return new BookPipelineError("GSKILLS_BOOKS_LIMIT_EXCEEDED", err.message, {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: err.fix || err.suggestion,
        detail: err.detail,
      });
    }
    return new BookPipelineError("GSKILLS_BOOKS_UNREADABLE", err.message, {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: err.fix || err.suggestion,
      detail: err.detail,
    });
  }
  return new BookPipelineError("GSKILLS_BOOKS_INGEST_FAILED", err instanceof Error ? err.message : String(err), {
    exitCode: EXIT_CODES.RUNTIME,
  });
}

export async function ingestBook({
  file,
  root = null,
  shelf = "inbox",
  slug = null,
  env = process.env,
  cwd = process.cwd(),
  noOcr = false,
  maxOcrPages = 500,
  ocrTimeoutMs = 600_000,
  perPageTimeoutMs = 60_000,
  minTokens = 8000,
  maxTokens = 16000,
  overlapTokens = 300,
  thresholds = undefined,
} = {}) {
  if (!file) {
    throw new BookPipelineError("GSKILLS_BOOKS_USAGE", "ingestBook requires a --file path.", {
      exitCode: EXIT_CODES.USAGE,
      fix: "Pass --file <path-to-book>",
    });
  }
  const sourcePath = resolve(cwd, file);
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new BookPipelineError("GSKILLS_BOOKS_SOURCE_MISSING", "Source book file not found: " + sourcePath, {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Verify the file path exists and is readable.",
    });
  }
  const sourceSize = statSync(sourcePath).size;
  if (sourceSize > BOOK_CLI_CONVERSION_LIMITS.maxInputBytes) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LIMIT_EXCEEDED",
      `Source book file exceeds maxInputBytes (${sourceSize} > ${BOOK_CLI_CONVERSION_LIMITS.maxInputBytes} bytes): ${sourcePath}`,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Split the source volume into files within the 256 MiB input limit.",
        detail: { bytes: sourceSize, max_input_bytes: BOOK_CLI_CONVERSION_LIMITS.maxInputBytes },
      },
    );
  }

  const bookRoot = resolveBookRoot({ root, file: sourcePath, env, cwd });
  const paths = storePaths(bookRoot, env);
  assertNotTrackedGitWorktree(paths.stateDir, env);

  const cleanShelf = slugifySegment(shelf).replace(/^[.-]+/, "") || "inbox";
  const rawSlug = slug || basename(sourcePath, extname(sourcePath));
  const cleanSlug = slugifySegment(rawSlug).replace(/^[.-]+/, "") || "untitled";
  const canonicalSlug = canonicalBookSourceSlug(cleanShelf, cleanSlug);

  // Open source strictly read-only once and convert that exact buffer (eliminates TOCTOU)
  const rawBytes = readFileSync(sourcePath);
  if (rawBytes.length > BOOK_CLI_CONVERSION_LIMITS.maxInputBytes) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LIMIT_EXCEEDED",
      `Source book bytes exceed maxInputBytes (${rawBytes.length} > ${BOOK_CLI_CONVERSION_LIMITS.maxInputBytes} bytes).`,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Split the source volume into files within the 256 MiB input limit.",
      },
    );
  }
  const originalSourceSha256 = createHash("sha256").update(rawBytes).digest("hex");

  const pdfOpts = {
    env,
    noOcr,
    maxOcrPages,
    ocrTimeoutMs,
    perPageTimeoutMs,
    cacheDir: paths.ocrCacheDir,
    sourceSha256: originalSourceSha256,
    thresholds,
    scratchParentDir: paths.stateDir,
  };

  let convResult;
  try {
    if (hasPdfMagic(rawBytes)) {
      convResult = await extractPdfWithOcr(rawBytes, pdfOpts, BOOK_CLI_CONVERSION_LIMITS);
    } else {
      const reg = createDefaultConverterRegistry({ pdf: pdfOpts });
      convResult = await reg.convert(
        rawBytes,
        { filename: basename(sourcePath), extension: extname(sourcePath).toLowerCase() },
        BOOK_CLI_CONVERSION_LIMITS,
      );
    }
  } catch (err) {
    throw mapConverterError(err);
  }

  if (convResult.truncated) {
    throw new BookPipelineError(
      "GSKILLS_BOOKS_LIMIT_EXCEEDED",
      `Converted book text was truncated (${convResult.truncatedReason || "max_output_bytes"}); refusing incomplete ingest.`,
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Split the source volume into smaller parts so every chapter fits within the 64 MiB normalized output budget.",
        detail: { truncated: true, truncated_reason: convResult.truncatedReason ?? "max_output_bytes" },
      },
    );
  }

  const normalizedText = neutralizeExtractedMarkdownBody(convResult.markdown);
  const normalizedSha256 = createHash("sha256").update(normalizedText, "utf8").digest("hex");
  const isPdf = convResult.convertedFrom === "pdf";

  const chunks = chunkNormalizedText(normalizedText, {
    minTokens,
    maxTokens,
    overlapTokens,
    isPdf,
  });

  const bookNormDir = join(paths.normalizedDir, cleanShelf, cleanSlug);
  const bookChunksDir = join(paths.chunksDir, cleanShelf, cleanSlug);
  const normalizedFile = join(bookNormDir, "normalized.txt");
  const manifestFile = join(bookChunksDir, "manifest.json");

  assertNotSourceCollision(normalizedFile, [sourcePath]);
  assertNotSourceCollision(manifestFile, [sourcePath]);

  mkdirSync(bookNormDir, { recursive: true, mode: 0o700 });
  mkdirSync(bookChunksDir, { recursive: true, mode: 0o700 });

  writeFileAtomic(normalizedFile, normalizedText, { mode: 0o600, force: true });

  const chunkEntries = [];
  for (const ch of chunks) {
    const chunkPath = join(bookChunksDir, ch.chunk_id + ".txt");
    assertNotSourceCollision(chunkPath, [sourcePath]);
    writeFileAtomic(chunkPath, ch.text, { mode: 0o600, force: true });
    chunkEntries.push({
      chunk_id: ch.chunk_id,
      index: ch.index,
      path: chunkPath,
      start_offset: ch.start_offset,
      end_offset: ch.end_offset,
      sha256: ch.sha256,
      tokens: ch.tokens,
      chapter: ch.chapter,
      page_range: ch.page_range,
    });
  }

  const manifest = {
    schema_version: 1,
    store_id: paths.storeId,
    shelf: cleanShelf,
    slug: cleanSlug,
    shelf_slug: cleanShelf + "/" + cleanSlug,
    canonical_source_slug: canonicalSlug,
    title: convResult.title || cleanSlug,
    format: convResult.convertedFrom,
    converter_id: convResult.converterId,
    normalizer_version: convResult.normalizerVersion || NORMALIZER_VERSION,
    original_source_ref: sourcePath,
    original_source_sha256: originalSourceSha256,
    original_bytes: rawBytes.length,
    normalized_path: normalizedFile,
    normalized_sha256: normalizedSha256,
    normalized_bytes: Buffer.byteLength(normalizedText, "utf8"),
    truncated: Boolean(convResult.truncated),
    truncated_reason: convResult.truncatedReason ?? null,
    total_tokens: chunks.reduce((s, c) => s + c.tokens, 0),
    chunk_count: chunkEntries.length,
    pdf_pages: convResult.pdfPages ?? null,
    pdf_text_layer: convResult.pdfTextLayer ?? null,
    ocr_applied: Boolean(convResult.ocrApplied),
    ocr_pages: convResult.ocrPages ?? [],
    chapters: convResult.chapters ?? [],
    page_offsets: convResult.pageOffsets ?? [],
    garble_metrics: convResult.garbleMetrics ?? null,
    chunks: chunkEntries,
    ingested_at: new Date().toISOString(),
  };

  writeJsonAtomic(manifestFile, manifest, { mode: 0o600, force: true });

  return {
    manifest_path: manifestFile,
    normalized_path: normalizedFile,
    manifest,
  };
}

const FLAG_SPEC = {
  file: { type: "string" },
  root: { type: "string" },
  shelf: { type: "string", default: "inbox" },
  slug: { type: "string" },
  "no-ocr": { type: "boolean", default: false },
  "max-ocr-pages": { type: "number", default: 500 },
  "ocr-timeout-ms": { type: "number", default: 600000 },
  "min-median-chars": { type: "number" },
  "max-sparse-page-ratio": { type: "number" },
  "min-printable-ratio": { type: "number" },
  "min-alpha-ratio": { type: "number" },
  "min-tokens": { type: "number", default: 8000 },
  "max-tokens": { type: "number", default: 16000 },
  "overlap-tokens": { type: "number", default: 300 },
  json: { type: "boolean", default: false },
};

export async function main(argv = process.argv.slice(2)) {
  return runCli({
    skill: "book-to-skills",
    argv,
    spec: FLAG_SPEC,
    usage: "node lib/books/ingest.mjs --file <path> [--root <dir>] [--shelf <name>] [--slug <name>] [--no-ocr] [--json]",
    main: async ({ flags }) => {
      const thresholds = {};
      if (flags["min-median-chars"] !== undefined) thresholds.minMedianChars = flags["min-median-chars"];
      if (flags["max-sparse-page-ratio"] !== undefined) thresholds.maxSparsePageRatio = flags["max-sparse-page-ratio"];
      if (flags["min-printable-ratio"] !== undefined) thresholds.minPrintableRatio = flags["min-printable-ratio"];
      if (flags["min-alpha-ratio"] !== undefined) thresholds.minAlphaRatio = flags["min-alpha-ratio"];

      try {
        const res = await ingestBook({
          file: flags.file,
          root: flags.root,
          shelf: flags.shelf,
          slug: flags.slug,
          noOcr: flags["no-ocr"],
          maxOcrPages: flags["max-ocr-pages"],
          ocrTimeoutMs: flags["ocr-timeout-ms"],
          minTokens: flags["min-tokens"],
          maxTokens: flags["max-tokens"],
          overlapTokens: flags["overlap-tokens"],
          thresholds: Object.keys(thresholds).length ? thresholds : undefined,
        });
        if (flags.json) {
          emitJson(res);
        } else {
          process.stdout.write(
            `Ingested ${res.manifest.shelf_slug} (${res.manifest.format}): ${res.manifest.chunk_count} chunk(s), ${res.manifest.total_tokens} tokens -> ${res.manifest_path}\n`,
          );
        }
        return EXIT_CODES.OK;
      } catch (err) {
        if (err instanceof BookPipelineError) {
          throw new SkillError(err.code, err.message, {
            exitCode: err.exitCode,
            fix: err.fix,
            context: err.detail,
          });
        }
        throw err;
      }
    },
  });
}

if (
  process.argv[1] &&
  (() => {
    const a = resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    if (a === b) return true;
    try { return realpathSync(a) === realpathSync(b); } catch { return false; }
  })()
) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
