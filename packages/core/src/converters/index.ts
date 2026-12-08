export {
  BOOK_CLI_CONVERSION_LIMITS,
  DEFAULT_CONVERSION_LIMITS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DocumentConversionError,
  MIME_CSV,
  MIME_DOCX,
  MIME_EPUB,
  MIME_HTML,
  MIME_PDF,
  MIME_PPTX,
  MIME_SVG,
  MIME_TSV,
  MIME_XLSX,
  NORMALIZER_VERSION,
  PRIORITY_GENERIC_FORMAT,
  PRIORITY_OVERRIDE,
  PRIORITY_SPECIFIC_FORMAT,
  SERIALIZER_FRONTMATTER_HEADROOM_BYTES,
  isDocumentConversionError,
  resolveConversionLimits,
  type ChapterSpan,
  type ConversionBudgetLimits,
  type DetectedContainer,
  type DocumentConversionErrorOpts,
  type DocumentConverter,
  type DocumentConverterResult,
  type DocumentErrorCode,
  type GarbleMetrics,
  type OoxmlFormat,
  type PageGarbleMetrics,
  type PageOffsetSpan,
  type StreamInfo,
} from './types.js';

export {
  hasActiveStructuredFence,
  neutralizeExtractedMarkdownBody,
  sanitizeOriginalFilename,
} from './sanitize.js';

export {
  crc32,
  detectEpubFromZip,
  detectOoxmlFormatFromEntries,
  hasZipMagic,
  readZipSelective,
  validateZipEntryName,
  writeZipArchive,
  type ZipEntryMeta,
  type ZipReadOptions,
  type ZipReadResult,
  type ZipWriteItem,
} from './zip.js';

export {
  INGESTION_INSTALL_HINTS,
  clearCapabilityProbeCache,
  findExecutableOnPath,
  probeIngestionTools,
  runBoundedSubprocess,
  type BoundedSubprocessOptions,
  type BoundedSubprocessResult,
  type IngestionToolBackend,
  type IngestionToolsProbe,
  type ProbeIngestionToolsOptions,
  type ToolBackendStatus,
} from './subprocess.js';

export {
  EpubConverter,
  decodeHtmlEntities,
  resolveOpfRelativePath,
  sanitizeAndStripSafeDoctype,
  tokenizeBoundedXhtml,
  xhtmlToMarkdown,
} from './epub.js';

export {
  DEFAULT_GARBLE_THRESHOLDS,
  PdfOcrConverter,
  analyzePdfPages,
  dehyphenatePageText,
  extractPdfWithOcr,
  hasPdfMagic,
  type GarbleThresholds,
  type PdfOcrOptions,
} from './pdf.js';

export {
  DocumentConverterRegistry,
  PlainTextConverter,
  createDefaultConverterRegistry,
  sniffStreamInfo,
  type ConvertDocumentHint,
} from './registry.js';
