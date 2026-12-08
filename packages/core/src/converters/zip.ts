import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  type ConversionBudgetLimits,
  type OoxmlFormat,
} from './types.js';

const LFH_SIG = 0x04034b50;
const CD_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EXTRA_ID = 0x0001;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESC = 0x0008;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const MAX_COMMENT_BYTES = 65535;
const PRECOMPRESSED_EXT = /\.(?:png|jpe?g|webp|gif|mp4|m4a|mp3|zip)$/i;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(buf: Uint8Array | string): number {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(String(buf), 'utf8');
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function hasZipMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

export function validateZipEntryName(name: string): string {
  if (typeof name !== 'string' || !name.length) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Archive entry name must be a non-empty string.',
      'Provide a valid ZIP archive with relative POSIX entry paths.',
      'zip_path_traversal',
    );
  }
  if (name.length > 4096) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Archive entry name exceeds maximum length.',
      'Provide a valid ZIP archive with standard path lengths.',
      'zip_path_traversal',
    );
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Archive entry name contains control characters.',
      'Provide a valid ZIP archive without control characters in filenames.',
      'zip_path_traversal',
    );
  }
  if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.endsWith('/')) {
    throw new DocumentConversionError(
      'document_unreadable',
      `Archive entry name is not a safe relative file path: ${name}`,
      'Provide a valid archive without absolute paths or backslashes.',
      'zip_path_traversal',
    );
  }
  const segs = name.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') {
      throw new DocumentConversionError(
        'document_unreadable',
        `Archive entry name contains an unsafe path segment: ${name}`,
        'Provide a valid archive without path traversal segments.',
        'zip_path_traversal',
      );
    }
  }
  return name;
}

export interface ZipEntryMeta {
  readonly name: string;
  readonly method: number;
  readonly flags: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly lfhOffset: number;
}

export interface ZipReadResult {
  readonly entries: Map<string, Buffer>;
  readonly allEntries: Map<string, ZipEntryMeta>;
  readonly names: string[];
  readonly skippedNames: string[];
  readonly isZip64: boolean;
  readonly totalInflatedBytes: number;
}

export interface ZipReadOptions {
  readonly limits?: Partial<ConversionBudgetLimits>;
  readonly include?: (entryName: string, meta: ZipEntryMeta) => boolean;
}

function readBigUInt64Safe(buf: Buffer, offset: number, label: string): number {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DocumentConversionError(
      'document_limit_exceeded',
      `ZIP64 ${label} exceeds safe integer bounds.`,
      'Split or re-pack the archive within supported ZIP bounds.',
      'zip64_limit_exceeded',
    );
  }
  return Number(val);
}

function findEocd(buf: Buffer): number {
  if (buf.length < 22) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Buffer is too small to be a valid ZIP archive.',
      'Provide a complete, uncorrupted ZIP/EPUB archive.',
      'zip_invalid',
    );
  }
  const minPos = Math.max(0, buf.length - 22 - MAX_COMMENT_BYTES);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) return pos;
    }
  }
  throw new DocumentConversionError(
    'document_unreadable',
    'End-of-central-directory signature not found in ZIP archive.',
    'Verify the file is a valid, uncorrupted ZIP/EPUB archive.',
    'zip_invalid',
  );
}

function parseZip64Extra(
  extra: Buffer,
  needUncomp: boolean,
  needComp: boolean,
  needOffset: boolean,
): { uncompressedSize?: number; compressedSize?: number; lfhOffset?: number } {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extra.length) break;
    if (id === ZIP64_EXTRA_ID) {
      let cur = pos;
      const out: { uncompressedSize?: number; compressedSize?: number; lfhOffset?: number } = {};
      if (needUncomp) {
        if (cur + 8 > pos + size) break;
        out.uncompressedSize = readBigUInt64Safe(extra, cur, 'uncompressed size');
        cur += 8;
      }
      if (needComp) {
        if (cur + 8 > pos + size) break;
        out.compressedSize = readBigUInt64Safe(extra, cur, 'compressed size');
        cur += 8;
      }
      if (needOffset) {
        if (cur + 8 > pos + size) break;
        out.lfhOffset = readBigUInt64Safe(extra, cur, 'local header offset');
      }
      return out;
    }
    pos += size;
  }
  return {};
}

export function readZipSelective(input: Buffer | Uint8Array, opts: ZipReadOptions = {}): ZipReadResult {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const lim: ConversionBudgetLimits = { ...DEFAULT_CONVERSION_LIMITS, ...(opts.limits ?? {}) };
  const include = opts.include;

  const eocdPos = findEocd(buf);
  let diskNum = buf.readUInt16LE(eocdPos + 4);
  let cdDisk = buf.readUInt16LE(eocdPos + 6);
  let diskEntries = buf.readUInt16LE(eocdPos + 8);
  let totalEntries = buf.readUInt16LE(eocdPos + 10);
  let cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  let isZip64 = false;

  const needsZip64 =
    totalEntries === 0xffff ||
    diskEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    diskNum === 0xffff ||
    cdDisk === 0xffff;

  const locPos = eocdPos - 20;
  if (needsZip64 || (locPos >= 0 && buf.readUInt32LE(locPos) === ZIP64_EOCD_LOCATOR_SIG)) {
    isZip64 = true;
    if (locPos < 0 || buf.readUInt32LE(locPos) !== ZIP64_EOCD_LOCATOR_SIG) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        'ZIP64 archive is missing a valid ZIP64 end-of-central-directory locator.',
        'Re-pack the archive as a standard ZIP or valid ZIP64 archive within size limits.',
        'zip64_invalid',
      );
    }
    const zip64Disk = buf.readUInt32LE(locPos + 4);
    const zip64Offset = readBigUInt64Safe(buf, locPos + 8, 'EOCD offset');
    const totalDisks = buf.readUInt32LE(locPos + 16);
    if (zip64Disk !== 0 || totalDisks > 1) {
      throw new DocumentConversionError(
        'document_unsupported',
        'Multi-disk ZIP64 archives are not supported.',
        'Repack into a single-file archive.',
        'zip_multidisk',
      );
    }
    if (zip64Offset + 56 > locPos || buf.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIG) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        'ZIP64 end-of-central-directory record is invalid or truncated.',
        'Re-pack the archive within supported ZIP bounds.',
        'zip64_invalid',
      );
    }
    diskNum = buf.readUInt32LE(zip64Offset + 16);
    cdDisk = buf.readUInt32LE(zip64Offset + 20);
    diskEntries = readBigUInt64Safe(buf, zip64Offset + 24, 'disk entries');
    totalEntries = readBigUInt64Safe(buf, zip64Offset + 32, 'total entries');
    cdSize = readBigUInt64Safe(buf, zip64Offset + 40, 'central directory size');
    cdOffset = readBigUInt64Safe(buf, zip64Offset + 48, 'central directory offset');
  }

  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new DocumentConversionError(
      'document_unsupported',
      'Multi-disk ZIP archives are not supported.',
      'Repack into a single-file archive.',
      'zip_multidisk',
    );
  }
  const cdLimitEnd = isZip64 ? locPos : eocdPos;
  if (cdOffset + cdSize > cdLimitEnd) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Central directory bounds exceed archive size.',
      'Verify the archive is complete and uncorrupted.',
      'zip_invalid',
    );
  }
  if (totalEntries > lim.maxEntries) {
    throw new DocumentConversionError(
      'document_limit_exceeded',
      `Archive entry count (${totalEntries}) exceeds maxEntries (${lim.maxEntries}).`,
      'Reduce the number of files in the archive or raise maxEntries for local CLI use.',
      'zip_limit_entries',
      { detail: { count: totalEntries, maxEntries: lim.maxEntries } },
    );
  }

  const entries = new Map<string, Buffer>();
  const allEntries = new Map<string, ZipEntryMeta>();
  const names: string[] = [];
  const skippedNames: string[] = [];
  const seenFolded = new Set<string>();
  let totalBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Corrupt central directory entry at index ${i}.`,
        'Verify the archive is uncorrupted.',
        'zip_invalid',
      );
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const cdCrc = buf.readUInt32LE(pos + 16);
    let cdCompSize = buf.readUInt32LE(pos + 20);
    let cdUncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let lfhOffset = buf.readUInt32LE(pos + 42);

    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Central directory entry exceeds bounds at index ${i}.`,
        'Verify the archive is uncorrupted.',
        'zip_invalid',
      );
    }

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    pos = headerEnd;

    if (cdUncompSize === 0xffffffff || cdCompSize === 0xffffffff || lfhOffset === 0xffffffff) {
      isZip64 = true;
      const z64 = parseZip64Extra(
        extraBuf,
        cdUncompSize === 0xffffffff,
        cdCompSize === 0xffffffff,
        lfhOffset === 0xffffffff,
      );
      if (cdUncompSize === 0xffffffff) {
        if (z64.uncompressedSize === undefined) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `Missing ZIP64 uncompressed size extra field for entry: ${name}`,
            'Re-pack the archive with standard headers.',
            'zip64_invalid',
          );
        }
        cdUncompSize = z64.uncompressedSize;
      }
      if (cdCompSize === 0xffffffff) {
        if (z64.compressedSize === undefined) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `Missing ZIP64 compressed size extra field for entry: ${name}`,
            'Re-pack the archive with standard headers.',
            'zip64_invalid',
          );
        }
        cdCompSize = z64.compressedSize;
      }
      if (lfhOffset === 0xffffffff) {
        if (z64.lfhOffset === undefined) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `Missing ZIP64 offset extra field for entry: ${name}`,
            'Re-pack the archive with standard headers.',
            'zip64_invalid',
          );
        }
        lfhOffset = z64.lfhOffset;
      }
    }

    if (name.endsWith('/') && cdUncompSize === 0 && cdCompSize === 0) {
      const stripped = name.slice(0, -1);
      if (stripped) validateZipEntryName(stripped);
      continue;
    }

    validateZipEntryName(name);
    const lower = name.toLowerCase();
    if (allEntries.has(name) || seenFolded.has(lower)) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Duplicate archive entry name: ${name}`,
        'Remove duplicate entries from the archive.',
        'zip_duplicate_entry',
      );
    }
    seenFolded.add(lower);

    const meta: ZipEntryMeta = {
      name,
      method,
      flags,
      crc: cdCrc,
      compressedSize: cdCompSize,
      uncompressedSize: cdUncompSize,
      lfhOffset,
    };
    allEntries.set(name, meta);

    if (include && !include(name, meta)) {
      skippedNames.push(name);
      continue;
    }

    if (flags & FLAG_ENCRYPTED) {
      throw new DocumentConversionError(
        'document_encrypted',
        `Encrypted ZIP entry is not supported: ${name}`,
        'Provide an unencrypted, DRM-free copy.',
        'zip_encrypted',
      );
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new DocumentConversionError(
        'document_unsupported',
        `Unsupported ZIP compression method (${method}) for ${name}`,
        'Re-pack the archive using STORE or DEFLATE compression.',
        'zip_unsupported_method',
      );
    }
    if (cdUncompSize > lim.maxMemberBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Archive entry exceeds maxMemberBytes (${lim.maxMemberBytes}): ${name}`,
        'Reduce entry size or split the archive.',
        'zip_limit_entry_bytes',
        { detail: { entry: name, bytes: cdUncompSize, maxMemberBytes: lim.maxMemberBytes } },
      );
    }
    if (totalBytes + cdUncompSize > lim.maxTotalDecompressedBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Archive exceeds maxTotalDecompressedBytes (${lim.maxTotalDecompressedBytes}).`,
        'Reduce archive content size or split into smaller files.',
        'zip_limit_total_bytes',
        { detail: { entry: name, maxTotalDecompressedBytes: lim.maxTotalDecompressedBytes } },
      );
    }
    if (
      cdUncompSize > lim.ratioGraceBytes &&
      (cdCompSize === 0 || cdUncompSize / cdCompSize > lim.maxCompressionRatio)
    ) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Entry compression ratio exceeds ${lim.maxCompressionRatio}:1 for ${name}`,
        'Inspect the archive for suspicious compression ratios.',
        'zip_bomb_ratio',
      );
    }

    if (lfhOffset + 30 > cdOffset || buf.readUInt32LE(lfhOffset) !== LFH_SIG) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Invalid local file header for entry: ${name}`,
        'Verify the archive is uncorrupted.',
        'zip_invalid',
      );
    }
    const lfhFlags = buf.readUInt16LE(lfhOffset + 6);
    const lfhMethod = buf.readUInt16LE(lfhOffset + 8);
    const lfhCrc = buf.readUInt32LE(lfhOffset + 14);
    let lfhCompSize = buf.readUInt32LE(lfhOffset + 18);
    let lfhUncompSize = buf.readUInt32LE(lfhOffset + 22);
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + cdCompSize;

    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Local file data bounds exceed archive layout for entry: ${name}`,
        'Verify the archive is complete.',
        'zip_invalid',
      );
    }
    const lfhName = buf.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen).toString('utf8');
    if (lfhName !== name || lfhMethod !== method) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Local file header disagrees with central directory for entry: ${name}`,
        'Verify the archive is uncorrupted.',
        'zip_lfh_mismatch',
      );
    }
    const hasDataDesc = Boolean(flags & FLAG_DATA_DESC || lfhFlags & FLAG_DATA_DESC);
    if (!hasDataDesc && (lfhCompSize === 0xffffffff || lfhUncompSize === 0xffffffff)) {
      const lfhExtraBuf = buf.subarray(lfhOffset + 30 + lfhNameLen, dataStart);
      const lfhZ64 = parseZip64Extra(lfhExtraBuf, lfhUncompSize === 0xffffffff, lfhCompSize === 0xffffffff, false);
      if (lfhUncompSize === 0xffffffff) {
        if (lfhZ64.uncompressedSize === undefined) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `Missing ZIP64 local uncompressed size extra field for entry: ${name}`,
            'Re-pack the archive with valid ZIP64 local headers.',
            'zip64_invalid',
          );
        }
        lfhUncompSize = lfhZ64.uncompressedSize;
      }
      if (lfhCompSize === 0xffffffff) {
        if (lfhZ64.compressedSize === undefined) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `Missing ZIP64 local compressed size extra field for entry: ${name}`,
            'Re-pack the archive with valid ZIP64 local headers.',
            'zip64_invalid',
          );
        }
        lfhCompSize = lfhZ64.compressedSize;
      }
    }
    if (
      !hasDataDesc &&
      (lfhCrc !== cdCrc || lfhCompSize !== cdCompSize || lfhUncompSize !== cdUncompSize)
    ) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Local file header sizes or CRC disagree with central directory for entry: ${name}`,
        'Verify the archive is uncorrupted.',
        'zip_lfh_mismatch',
      );
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    const remainingBudget = lim.maxTotalDecompressedBytes - totalBytes;
    const hardCap = Math.min(lim.maxMemberBytes, remainingBudget);
    let data: Buffer;
    if (method === METHOD_STORE) {
      if (cdCompSize !== cdUncompSize) {
        throw new DocumentConversionError(
          'document_unreadable',
          `STORE entry compressed and uncompressed sizes differ: ${name}`,
          'Verify the archive is uncorrupted.',
          'zip_size_mismatch',
        );
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: hardCap });
      } catch (err: unknown) {
        const e = err as { code?: string; message?: string };
        if (
          e?.code === 'ERR_BUFFER_TOO_LARGE' ||
          /Cannot create a Buffer larger|maxOutputLength/i.test(String(e?.message))
        ) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `Inflated entry exceeded byte limit (${hardCap}): ${name}`,
            'Reduce entry size or split the archive.',
            'zip_limit_entry_bytes',
          );
        }
        throw new DocumentConversionError(
          'document_unreadable',
          `Failed to inflate entry ${name}: ${e?.message || 'corrupt stream'}`,
          'Verify the archive is uncorrupted.',
          'zip_invalid',
        );
      }
    }

    if (data.length !== cdUncompSize) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Inflated size disagrees with central directory for entry: ${name}`,
        'Verify the archive is uncorrupted.',
        'zip_size_mismatch',
      );
    }
    if (
      data.length > lim.ratioGraceBytes &&
      (cdCompSize === 0 || data.length / cdCompSize > lim.maxCompressionRatio)
    ) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Entry compression ratio exceeds ${lim.maxCompressionRatio}:1 for ${name}`,
        'Inspect the archive for suspicious compression ratios.',
        'zip_bomb_ratio',
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== cdCrc) {
      throw new DocumentConversionError(
        'document_unreadable',
        `CRC-32 mismatch for archive entry: ${name}`,
        'Verify the archive is uncorrupted.',
        'zip_crc_mismatch',
      );
    }

    totalBytes += data.length;
    if (totalBytes > lim.maxTotalDecompressedBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Archive exceeds maxTotalDecompressedBytes (${lim.maxTotalDecompressedBytes}).`,
        'Split the archive into smaller parts.',
        'zip_limit_total_bytes',
      );
    }

    entries.set(name, data);
    names.push(name);
  }

  return {
    entries,
    allEntries,
    names,
    skippedNames,
    isZip64,
    totalInflatedBytes: totalBytes,
  };
}

export function detectOoxmlFormatFromEntries(allEntries: ReadonlyMap<string, ZipEntryMeta>): OoxmlFormat | null {
  if (!allEntries.has('[Content_Types].xml')) return null;
  for (const name of allEntries.keys()) {
    if (name.startsWith('word/')) return 'docx';
    if (name.startsWith('xl/')) return 'xlsx';
    if (name.startsWith('ppt/')) return 'pptx';
  }
  return null;
}

export function detectEpubFromZip(bytes: Buffer, limits?: Partial<ConversionBudgetLimits>): boolean {
  if (!hasZipMagic(bytes)) return false;
  try {
    const res = readZipSelective(bytes, {
      limits,
      include: (name) => name === 'mimetype' || name === 'META-INF/container.xml',
    });
    const mt = res.entries.get('mimetype');
    if (mt && mt.toString('utf8').trim() === 'application/epub+zip') return true;
    const container = res.entries.get('META-INF/container.xml');
    if (container && /application\/oebps-package\+xml/i.test(container.toString('utf8'))) return true;
    return false;
  } catch {
    return false;
  }
}

export interface ZipWriteItem {
  readonly name: string;
  readonly data: Buffer | Uint8Array | string;
  readonly compress?: boolean;
}

export function writeZipArchive(
  entries: Iterable<[string, Buffer | Uint8Array | string] | ZipWriteItem>,
  opts: { compress?: 'auto' | 'store' | 'deflate' } = {},
): Buffer {
  const mode = opts.compress ?? 'auto';
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  const seenFolded = new Set<string>();
  let offset = 0;
  let count = 0;

  for (const item of entries) {
    let name: string;
    let raw: Buffer | Uint8Array | string;
    let entryCompress: boolean | undefined;
    if (Array.isArray(item)) {
      [name, raw] = item;
    } else {
      name = item.name;
      raw = item.data;
      entryCompress = item.compress;
    }
    validateZipEntryName(name);
    const lower = name.toLowerCase();
    if (seenFolded.has(lower)) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Duplicate entry name while building ZIP: ${name}`,
        'Ensure each archive entry has a unique path.',
        'zip_duplicate_entry',
      );
    }
    seenFolded.add(lower);

    const data = Buffer.isBuffer(raw)
      ? raw
      : raw instanceof Uint8Array
        ? Buffer.from(raw)
        : Buffer.from(String(raw), 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    let useDeflate: boolean;
    if (typeof entryCompress === 'boolean') useDeflate = entryCompress;
    else if (mode === 'store') useDeflate = false;
    else if (mode === 'deflate') useDeflate = true;
    else useDeflate = data.length > 0 && !PRECOMPRESSED_EXT.test(name);

    let method = METHOD_STORE;
    let packed = data;
    if (useDeflate) {
      const deflated = deflateRawSync(data);
      if (deflated.length < data.length || mode === 'deflate') {
        method = METHOD_DEFLATE;
        packed = deflated;
      }
    }

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(FLAG_UTF8, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x21, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(packed.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    locals.push(lfh, nameBuf, packed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(CD_SIG, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(FLAG_UTF8, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x21, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(packed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += 30 + nameBuf.length + packed.length;
    count++;
  }

  const cdSize = central.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...central, eocd]);
}
