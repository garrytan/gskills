export const PRIORITY_OVERRIDE = -1.0;
export const PRIORITY_SPECIFIC_FORMAT = 0.0;
export const PRIORITY_GENERIC_FORMAT = 10.0;

export const NORMALIZER_VERSION = 'books-norm-v1';

export const SERIALIZER_FRONTMATTER_HEADROOM_BYTES = 65_536;
export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024 - SERIALIZER_FRONTMATTER_HEADROOM_BYTES;

export type DocumentErrorCode =
  | 'document_limit_exceeded'
  | 'document_encrypted'
  | 'document_unreadable'
  | 'document_unsupported'
  | 'svg_active_content';

export type DetectedContainer = 'zip' | 'pdf' | 'binary' | null;
export type OoxmlFormat = 'docx' | 'xlsx' | 'pptx';

export interface StreamInfo {
  readonly filename?: string;
  readonly extension?: string;
  readonly mimetype?: string;
  readonly charset?: string;
  readonly detectedContainer?: DetectedContainer;
  readonly binaryLabel?: string | null;
  readonly ooxmlFormat?: OoxmlFormat | null;
}

export interface ConversionBudgetLimits {
  readonly maxInputBytes: number;
  readonly maxMemberBytes: number;
  readonly maxTotalDecompressedBytes: number;
  readonly maxEntries: number;
  readonly maxCompressionRatio: number;
  readonly ratioGraceBytes: number;
  readonly maxXmlNodes: number;
  readonly maxXmlDepth: number;
  readonly maxXmlAttributes: number;
  readonly maxXmlTextBytes: number;
  readonly maxOutputBytes: number;
}

export const DEFAULT_CONVERSION_LIMITS: ConversionBudgetLimits = Object.freeze({
  maxInputBytes: 32 * 1024 * 1024,
  maxMemberBytes: 16 * 1024 * 1024,
  maxTotalDecompressedBytes: 64 * 1024 * 1024,
  maxEntries: 5000,
  maxCompressionRatio: 200.0,
  ratioGraceBytes: 1024 * 1024,
  maxXmlNodes: 250_000,
  maxXmlDepth: 64,
  maxXmlAttributes: 1_000_000,
  maxXmlTextBytes: 32 * 1024 * 1024,
  maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
});

export const BOOK_CLI_CONVERSION_LIMITS: ConversionBudgetLimits = Object.freeze({
  ...DEFAULT_CONVERSION_LIMITS,
  maxInputBytes: 256 * 1024 * 1024,
  maxOutputBytes: 64 * 1024 * 1024,
});

export function resolveConversionLimits(
  overrides?: Partial<ConversionBudgetLimits>,
): ConversionBudgetLimits {
  if (!overrides) return DEFAULT_CONVERSION_LIMITS;
  return Object.freeze({
    ...DEFAULT_CONVERSION_LIMITS,
    ...overrides,
  });
}

export interface DocumentConversionErrorOpts {
  readonly docs?: string;
  readonly reason?: string;
  readonly why?: string;
  readonly fix?: string;
  readonly detail?: Record<string, unknown>;
}

export class DocumentConversionError extends Error {
  readonly code: DocumentErrorCode;
  readonly suggestion: string;
  readonly contractVersion = 1;
  readonly docReason?: string;
  readonly reason?: string;
  readonly docs?: string;
  readonly why?: string;
  readonly fix?: string;
  readonly detail?: Record<string, unknown>;

  constructor(
    code: DocumentErrorCode,
    message: string,
    suggestion: string,
    reason?: string,
    opts?: DocumentConversionErrorOpts,
  ) {
    super(message);
    this.name = 'DocumentConversionError';
    this.code = code;
    this.suggestion = suggestion;
    this.docReason = reason;
    this.reason = reason ?? opts?.reason;
    if (opts?.docs !== undefined) this.docs = opts.docs;
    if (opts?.why !== undefined) this.why = opts.why;
    if (opts?.fix !== undefined) this.fix = opts.fix;
    if (opts?.detail !== undefined) this.detail = opts.detail;
  }
}

export function isDocumentConversionError(err: unknown): err is DocumentConversionError {
  return err instanceof DocumentConversionError;
}

export interface ChapterSpan {
  readonly index: number;
  readonly title: string;
  readonly href?: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startPage?: number;
  readonly endPage?: number;
}

export interface PageOffsetSpan {
  readonly page: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly chars: number;
  readonly ocrApplied: boolean;
}

export interface PageGarbleMetrics {
  readonly page: number;
  readonly chars: number;
  readonly printableRatio: number;
  readonly replacementCharRatio: number;
  readonly symbolGarbleScore: number;
  readonly alphaWordRatio: number;
  readonly flagged: boolean;
  readonly reasons: readonly string[];
}

export interface GarbleMetrics {
  readonly total_chars: number;
  readonly pages: number;
  readonly median_chars_per_page: number;
  readonly pct_pages_under_150_chars: number;
  readonly printable_ratio: number;
  readonly replacement_char_ratio: number;
  readonly symbol_garble_score: number;
  readonly alpha_word_ratio: number;
  readonly document_triggered: boolean;
  readonly document_reasons: readonly string[];
  readonly flagged_pages: readonly number[];
  readonly per_page: readonly PageGarbleMetrics[];
}

export interface DocumentConverterResult {
  readonly markdown: string;
  readonly title?: string;
  readonly converterId: string;
  readonly convertedFrom: string;
  readonly truncated?: boolean;
  readonly truncatedReason?: string;
  readonly passthrough?: boolean;
  readonly strippedActiveConstructs?: readonly string[];
  readonly pdfPages?: number;
  readonly pdfTextLayer?: string;
  readonly chapters?: readonly ChapterSpan[];
  readonly pageOffsets?: readonly PageOffsetSpan[];
  readonly ocrApplied?: boolean;
  readonly ocrPages?: readonly number[];
  readonly normalizerVersion?: string;
  readonly garbleMetrics?: GarbleMetrics;
}

export interface DocumentConverter {
  readonly id: string;
  readonly priority: number;
  accepts(bytes: Buffer, info: StreamInfo, limits: ConversionBudgetLimits): boolean;
  convert(
    bytes: Buffer,
    info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): Promise<DocumentConverterResult> | DocumentConverterResult;
}

export const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const MIME_EPUB = 'application/epub+zip';
export const MIME_CSV = 'text/csv';
export const MIME_TSV = 'text/tab-separated-values';
export const MIME_SVG = 'image/svg+xml';
export const MIME_HTML = 'text/html';
export const MIME_PDF = 'application/pdf';
