import { extname } from 'node:path';
import { EpubConverter } from './epub.js';
import { hasPdfMagic, PdfOcrConverter, type PdfOcrOptions } from './pdf.js';
import { neutralizeExtractedMarkdownBody, sanitizeOriginalFilename } from './sanitize.js';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  MIME_DOCX,
  MIME_EPUB,
  MIME_PDF,
  MIME_PPTX,
  MIME_XLSX,
  NORMALIZER_VERSION,
  PRIORITY_GENERIC_FORMAT,
  resolveConversionLimits,
  type ConversionBudgetLimits,
  type DetectedContainer,
  type DocumentConverter,
  type DocumentConverterResult,
  type OoxmlFormat,
  type StreamInfo,
} from './types.js';
import { detectEpubFromZip, detectOoxmlFormatFromEntries, hasZipMagic, readZipSelective } from './zip.js';

export interface ConvertDocumentHint {
  readonly filename?: string;
  readonly extension?: string;
  readonly mimetype?: string;
  readonly charset?: string;
}

const OOXML_EXT_TO_FORMAT: Readonly<Record<string, OoxmlFormat>> = {
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.pptx': 'pptx',
};

const OOXML_MIME_TO_FORMAT: Readonly<Record<string, OoxmlFormat>> = {
  [MIME_DOCX]: 'docx',
  [MIME_XLSX]: 'xlsx',
  [MIME_PPTX]: 'pptx',
};

function normalizeExtension(hint: ConvertDocumentHint): string | undefined {
  const raw = hint.extension ?? (hint.filename ? extname(hint.filename) : undefined);
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  return lower.startsWith('.') ? lower : `.${lower}`;
}

export function sniffStreamInfo(
  bytes: Buffer,
  hint: ConvertDocumentHint = {},
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
): StreamInfo {
  const filename = hint.filename ? sanitizeOriginalFilename(hint.filename) : undefined;
  const extension = normalizeExtension({ ...hint, ...(filename ? { filename } : {}) });
  let mimetype = hint.mimetype?.trim().toLowerCase() || undefined;

  let detectedContainer: DetectedContainer = null;
  let binaryLabel: string | null = null;
  let ooxmlFormat: OoxmlFormat | null = null;

  if (hasPdfMagic(bytes)) {
    detectedContainer = 'pdf';
    binaryLabel = 'PDF';
    mimetype = MIME_PDF;
    if (extension && extension !== '.pdf') {
      throw new DocumentConversionError(
        'document_unsupported',
        `File extension "${extension}" disagrees with detected PDF magic bytes (spoofed extension).`,
        'Rename the file to match its actual .pdf content.',
        'spoofed_extension',
      );
    }
  } else if (hasZipMagic(bytes)) {
    detectedContainer = 'zip';
    const isEpub = detectEpubFromZip(bytes, limits);
    if (isEpub) {
      binaryLabel = 'EPUB archive';
      ooxmlFormat = null;
      mimetype = MIME_EPUB;
      if (extension && extension !== '.epub' && extension !== '.zip') {
        throw new DocumentConversionError(
          'document_unsupported',
          `File extension "${extension}" disagrees with detected EPUB magic bytes (spoofed extension).`,
          'Rename the file to match its actual .epub content.',
          extension === '.pdf' ? 'zip_disguised_as_pdf' : 'spoofed_extension',
        );
      }
    } else {
      const scan = readZipSelective(bytes, { limits, include: () => false });
      ooxmlFormat = detectOoxmlFormatFromEntries(scan.allEntries);
      binaryLabel = ooxmlFormat ? `Office Open XML (${ooxmlFormat})` : 'ZIP archive';
      if (extension === '.pdf') {
        throw new DocumentConversionError(
          'document_unsupported',
          'ZIP archive disguised with .pdf extension is not supported.',
          'Provide an actual PDF file or rename the archive accurately.',
          'zip_disguised_as_pdf',
        );
      }
      if (ooxmlFormat) {
        if (extension && OOXML_EXT_TO_FORMAT[extension] && OOXML_EXT_TO_FORMAT[extension] !== ooxmlFormat) {
          throw new DocumentConversionError(
            'document_unsupported',
            `File extension "${extension}" disagrees with detected .${ooxmlFormat} Office archive.`,
            `Rename the file with the matching .${ooxmlFormat} extension.`,
            'spoofed_extension',
          );
        }
        const expectedMime = Object.entries(OOXML_MIME_TO_FORMAT).find(([, f]) => f === ooxmlFormat)?.[0];
        if (expectedMime) mimetype = expectedMime;
      }
    }
  } else {
    const sampleLen = Math.min(bytes.length, 8192);
    for (let i = 0; i < sampleLen; i++) {
      if (bytes[i] === 0x00) {
        detectedContainer = 'binary';
        binaryLabel = 'Binary data';
        break;
      }
    }
  }

  return {
    ...(filename ? { filename } : {}),
    ...(extension ? { extension } : {}),
    ...(mimetype ? { mimetype } : {}),
    ...(hint.charset ? { charset: hint.charset } : {}),
    detectedContainer,
    binaryLabel,
    ooxmlFormat,
  };
}

export class PlainTextConverter implements DocumentConverter {
  readonly id = 'gskills-plaintext-generic';
  readonly priority = PRIORITY_GENERIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo, _limits: ConversionBudgetLimits): boolean {
    if (info.detectedContainer === 'pdf' || info.detectedContainer === 'zip' || info.detectedContainer === 'binary') {
      return false;
    }
    return true;
  }

  convert(
    bytes: Buffer,
    info: StreamInfo,
    limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
  ): DocumentConverterResult {
    if (bytes.length > limits.maxInputBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Text input size (${bytes.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`,
        'Split the document into smaller files.',
        'input_size_limit',
      );
    }
    const raw = bytes.toString('utf8').replace(/^\uFEFF/, '');
    let markdown = neutralizeExtractedMarkdownBody(raw);
    let truncated = false;
    let truncatedReason: string | undefined;
    if (Buffer.byteLength(markdown, 'utf8') > limits.maxOutputBytes) {
      markdown = Buffer.from(markdown, 'utf8').subarray(0, limits.maxOutputBytes).toString('utf8');
      truncated = true;
      truncatedReason = 'max_output_bytes';
    }
    const ext = info.extension === '.md' || info.extension === '.markdown' ? 'markdown' : 'text';
    const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
    return {
      markdown,
      ...(heading ? { title: heading } : {}),
      converterId: this.id,
      convertedFrom: ext,
      passthrough: true,
      ...(truncated ? { truncated: true, truncatedReason } : {}),
      ocrApplied: false,
      ocrPages: [],
      normalizerVersion: NORMALIZER_VERSION,
    };
  }
}

interface RegisteredConverter {
  readonly converter: DocumentConverter;
  readonly registrationOrder: number;
}

export class DocumentConverterRegistry {
  private readonly converters: RegisteredConverter[] = [];
  private seq = 0;

  register(converter: DocumentConverter): this {
    this.converters.push({ converter, registrationOrder: this.seq++ });
    this.converters.sort((a, b) => {
      if (a.converter.priority !== b.converter.priority) {
        return a.converter.priority - b.converter.priority;
      }
      return a.registrationOrder - b.registrationOrder;
    });
    return this;
  }

  list(): readonly DocumentConverter[] {
    return this.converters.map((r) => r.converter);
  }

  async convert(
    input: Buffer | Uint8Array,
    hint: ConvertDocumentHint = {},
    limitOverrides?: Partial<ConversionBudgetLimits>,
  ): Promise<DocumentConverterResult> {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const limits = resolveConversionLimits(limitOverrides);
    if (bytes.length > limits.maxInputBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Document size (${bytes.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`,
        'Split the document or raise maxInputBytes for local CLI book ingestion.',
        'input_size_limit',
      );
    }

    const info = sniffStreamInfo(bytes, hint, limits);

    for (const { converter } of this.converters) {
      let accepted = false;
      try {
        accepted = converter.accepts(bytes, info, limits);
      } catch {
        accepted = false;
      }
      if (!accepted) continue;

      const result = await converter.convert(bytes, info, limits);
      const safeMarkdown = neutralizeExtractedMarkdownBody(result.markdown);
      return {
        ...result,
        markdown: safeMarkdown,
      };
    }

    throw new DocumentConversionError(
      'document_unsupported',
      `No registered converter accepted ${info.filename ?? 'document'} (container: ${info.detectedContainer ?? 'none'}, mimetype: ${info.mimetype ?? 'unknown'}).`,
      'Convert the file to EPUB, PDF, Markdown, or plain text.',
      'no_matching_converter',
    );
  }
}

export function createDefaultConverterRegistry(opts: { pdf?: PdfOcrOptions } = {}): DocumentConverterRegistry {
  return new DocumentConverterRegistry()
    .register(new EpubConverter())
    .register(new PdfOcrConverter(opts.pdf))
    .register(new PlainTextConverter());
}
