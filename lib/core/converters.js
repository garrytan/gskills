// dist/converters/types.js
var PRIORITY_OVERRIDE = -1;
var PRIORITY_SPECIFIC_FORMAT = 0;
var PRIORITY_GENERIC_FORMAT = 10;
var NORMALIZER_VERSION = "books-norm-v1";
var SERIALIZER_FRONTMATTER_HEADROOM_BYTES = 65536;
var DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024 - SERIALIZER_FRONTMATTER_HEADROOM_BYTES;
var DEFAULT_CONVERSION_LIMITS = Object.freeze({
  maxInputBytes: 32 * 1024 * 1024,
  maxMemberBytes: 16 * 1024 * 1024,
  maxTotalDecompressedBytes: 64 * 1024 * 1024,
  maxEntries: 5e3,
  maxCompressionRatio: 200,
  ratioGraceBytes: 1024 * 1024,
  maxXmlNodes: 25e4,
  maxXmlDepth: 64,
  maxXmlAttributes: 1e6,
  maxXmlTextBytes: 32 * 1024 * 1024,
  maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES
});
var BOOK_CLI_CONVERSION_LIMITS = Object.freeze({
  ...DEFAULT_CONVERSION_LIMITS,
  maxInputBytes: 256 * 1024 * 1024,
  maxOutputBytes: 64 * 1024 * 1024
});
function resolveConversionLimits(overrides) {
  if (!overrides)
    return DEFAULT_CONVERSION_LIMITS;
  return Object.freeze({
    ...DEFAULT_CONVERSION_LIMITS,
    ...overrides
  });
}
var DocumentConversionError = class extends Error {
  code;
  suggestion;
  contractVersion = 1;
  docReason;
  reason;
  docs;
  why;
  fix;
  detail;
  constructor(code, message, suggestion, reason, opts) {
    super(message);
    this.name = "DocumentConversionError";
    this.code = code;
    this.suggestion = suggestion;
    this.docReason = reason;
    this.reason = reason ?? opts?.reason;
    if (opts?.docs !== void 0)
      this.docs = opts.docs;
    if (opts?.why !== void 0)
      this.why = opts.why;
    if (opts?.fix !== void 0)
      this.fix = opts.fix;
    if (opts?.detail !== void 0)
      this.detail = opts.detail;
  }
};
function isDocumentConversionError(err) {
  return err instanceof DocumentConversionError;
}
var MIME_DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
var MIME_XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
var MIME_PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
var MIME_EPUB = "application/epub+zip";
var MIME_CSV = "text/csv";
var MIME_TSV = "text/tab-separated-values";
var MIME_SVG = "image/svg+xml";
var MIME_HTML = "text/html";
var MIME_PDF = "application/pdf";

// dist/converters/sanitize.js
import { basename } from "node:path";
function sanitizeOriginalFilename(raw) {
  if (!raw || typeof raw !== "string")
    return "document";
  const base = basename(raw.replace(/\\/g, "/"));
  const clean = base.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!clean || clean === "." || clean === "..")
    return "document";
  return clean.slice(0, 255);
}
var RESERVED_GBRAIN_FENCE_RE = /\bgbrain:(facts|takes|materialized|skills|skillpack|compiled-context|owner-card|brain-first|skill-pins|ambient-writeback|writeback-contract)\b/gi;
var GBRAIN_COMMENT_RE = /<!(-{2,})(\s*gbrain\b[\s\S]*?)(-{2,})>/gi;
function neutralizeExtractedMarkdownBody(rawBody) {
  let body = rawBody.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  body = body.replace(GBRAIN_COMMENT_RE, (_m, open, inner, close) => {
    const safeInner = String(inner).replace(/gbrain:/gi, "gbrain\\:");
    return `&lt;!${open}${safeInner}${close}&gt;`;
  });
  body = body.replace(RESERVED_GBRAIN_FENCE_RE, "gbrain\\:$1");
  body = body.replace(/^([ \t]*)(---+|\.\.\.)([ \t]*(?:\n|$))/, "$1\\$2$3");
  return body;
}
function hasActiveStructuredFence(markdown) {
  GBRAIN_COMMENT_RE.lastIndex = 0;
  RESERVED_GBRAIN_FENCE_RE.lastIndex = 0;
  return GBRAIN_COMMENT_RE.test(markdown) || RESERVED_GBRAIN_FENCE_RE.test(markdown);
}

// dist/converters/zip.js
import { deflateRawSync, inflateRawSync } from "node:zlib";
var LFH_SIG = 67324752;
var CD_SIG = 33639248;
var EOCD_SIG = 101010256;
var ZIP64_EOCD_LOCATOR_SIG = 117853008;
var ZIP64_EOCD_SIG = 101075792;
var ZIP64_EXTRA_ID = 1;
var FLAG_ENCRYPTED = 1;
var FLAG_DATA_DESC = 8;
var FLAG_UTF8 = 2048;
var METHOD_STORE = 0;
var METHOD_DEFLATE = 8;
var MAX_COMMENT_BYTES = 65535;
var PRECOMPRESSED_EXT = /\.(?:png|jpe?g|webp|gif|mp4|m4a|mp3|zip)$/i;
var CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++)
    c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(String(buf), "utf8");
  let c = 4294967295;
  for (let i = 0; i < bytes.length; i++)
    c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ c >>> 8;
  return (c ^ 4294967295) >>> 0;
}
function hasZipMagic(bytes) {
  if (bytes.length < 4)
    return false;
  return bytes[0] === 80 && bytes[1] === 75 && (bytes[2] === 3 && bytes[3] === 4 || bytes[2] === 5 && bytes[3] === 6 || bytes[2] === 7 && bytes[3] === 8);
}
function validateZipEntryName(name) {
  if (typeof name !== "string" || !name.length) {
    throw new DocumentConversionError("document_unreadable", "Archive entry name must be a non-empty string.", "Provide a valid ZIP archive with relative POSIX entry paths.", "zip_path_traversal");
  }
  if (name.length > 4096) {
    throw new DocumentConversionError("document_unreadable", "Archive entry name exceeds maximum length.", "Provide a valid ZIP archive with standard path lengths.", "zip_path_traversal");
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new DocumentConversionError("document_unreadable", "Archive entry name contains control characters.", "Provide a valid ZIP archive without control characters in filenames.", "zip_path_traversal");
  }
  if (name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.endsWith("/")) {
    throw new DocumentConversionError("document_unreadable", `Archive entry name is not a safe relative file path: ${name}`, "Provide a valid archive without absolute paths or backslashes.", "zip_path_traversal");
  }
  const segs = name.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") {
      throw new DocumentConversionError("document_unreadable", `Archive entry name contains an unsafe path segment: ${name}`, "Provide a valid archive without path traversal segments.", "zip_path_traversal");
    }
  }
  return name;
}
function readBigUInt64Safe(buf, offset, label) {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DocumentConversionError("document_limit_exceeded", `ZIP64 ${label} exceeds safe integer bounds.`, "Split or re-pack the archive within supported ZIP bounds.", "zip64_limit_exceeded");
  }
  return Number(val);
}
function findEocd(buf) {
  if (buf.length < 22) {
    throw new DocumentConversionError("document_unreadable", "Buffer is too small to be a valid ZIP archive.", "Provide a complete, uncorrupted ZIP/EPUB archive.", "zip_invalid");
  }
  const minPos = Math.max(0, buf.length - 22 - MAX_COMMENT_BYTES);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length)
        return pos;
    }
  }
  throw new DocumentConversionError("document_unreadable", "End-of-central-directory signature not found in ZIP archive.", "Verify the file is a valid, uncorrupted ZIP/EPUB archive.", "zip_invalid");
}
function parseZip64Extra(extra, needUncomp, needComp, needOffset) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extra.length)
      break;
    if (id === ZIP64_EXTRA_ID) {
      let cur = pos;
      const out = {};
      if (needUncomp) {
        if (cur + 8 > pos + size)
          break;
        out.uncompressedSize = readBigUInt64Safe(extra, cur, "uncompressed size");
        cur += 8;
      }
      if (needComp) {
        if (cur + 8 > pos + size)
          break;
        out.compressedSize = readBigUInt64Safe(extra, cur, "compressed size");
        cur += 8;
      }
      if (needOffset) {
        if (cur + 8 > pos + size)
          break;
        out.lfhOffset = readBigUInt64Safe(extra, cur, "local header offset");
      }
      return out;
    }
    pos += size;
  }
  return {};
}
function readZipSelective(input, opts = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const lim = { ...DEFAULT_CONVERSION_LIMITS, ...opts.limits ?? {} };
  const include = opts.include;
  const eocdPos = findEocd(buf);
  let diskNum = buf.readUInt16LE(eocdPos + 4);
  let cdDisk = buf.readUInt16LE(eocdPos + 6);
  let diskEntries = buf.readUInt16LE(eocdPos + 8);
  let totalEntries = buf.readUInt16LE(eocdPos + 10);
  let cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  let isZip64 = false;
  const needsZip64 = totalEntries === 65535 || diskEntries === 65535 || cdSize === 4294967295 || cdOffset === 4294967295 || diskNum === 65535 || cdDisk === 65535;
  const locPos = eocdPos - 20;
  if (needsZip64 || locPos >= 0 && buf.readUInt32LE(locPos) === ZIP64_EOCD_LOCATOR_SIG) {
    isZip64 = true;
    if (locPos < 0 || buf.readUInt32LE(locPos) !== ZIP64_EOCD_LOCATOR_SIG) {
      throw new DocumentConversionError("document_limit_exceeded", "ZIP64 archive is missing a valid ZIP64 end-of-central-directory locator.", "Re-pack the archive as a standard ZIP or valid ZIP64 archive within size limits.", "zip64_invalid");
    }
    const zip64Disk = buf.readUInt32LE(locPos + 4);
    const zip64Offset = readBigUInt64Safe(buf, locPos + 8, "EOCD offset");
    const totalDisks = buf.readUInt32LE(locPos + 16);
    if (zip64Disk !== 0 || totalDisks > 1) {
      throw new DocumentConversionError("document_unsupported", "Multi-disk ZIP64 archives are not supported.", "Repack into a single-file archive.", "zip_multidisk");
    }
    if (zip64Offset + 56 > locPos || buf.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIG) {
      throw new DocumentConversionError("document_limit_exceeded", "ZIP64 end-of-central-directory record is invalid or truncated.", "Re-pack the archive within supported ZIP bounds.", "zip64_invalid");
    }
    diskNum = buf.readUInt32LE(zip64Offset + 16);
    cdDisk = buf.readUInt32LE(zip64Offset + 20);
    diskEntries = readBigUInt64Safe(buf, zip64Offset + 24, "disk entries");
    totalEntries = readBigUInt64Safe(buf, zip64Offset + 32, "total entries");
    cdSize = readBigUInt64Safe(buf, zip64Offset + 40, "central directory size");
    cdOffset = readBigUInt64Safe(buf, zip64Offset + 48, "central directory offset");
  }
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new DocumentConversionError("document_unsupported", "Multi-disk ZIP archives are not supported.", "Repack into a single-file archive.", "zip_multidisk");
  }
  const cdLimitEnd = isZip64 ? locPos : eocdPos;
  if (cdOffset + cdSize > cdLimitEnd) {
    throw new DocumentConversionError("document_unreadable", "Central directory bounds exceed archive size.", "Verify the archive is complete and uncorrupted.", "zip_invalid");
  }
  if (totalEntries > lim.maxEntries) {
    throw new DocumentConversionError("document_limit_exceeded", `Archive entry count (${totalEntries}) exceeds maxEntries (${lim.maxEntries}).`, "Reduce the number of files in the archive or raise maxEntries for local CLI use.", "zip_limit_entries", { detail: { count: totalEntries, maxEntries: lim.maxEntries } });
  }
  const entries = /* @__PURE__ */ new Map();
  const allEntries = /* @__PURE__ */ new Map();
  const names = [];
  const skippedNames = [];
  const seenFolded = /* @__PURE__ */ new Set();
  let totalBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new DocumentConversionError("document_unreadable", `Corrupt central directory entry at index ${i}.`, "Verify the archive is uncorrupted.", "zip_invalid");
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
      throw new DocumentConversionError("document_unreadable", `Central directory entry exceeds bounds at index ${i}.`, "Verify the archive is uncorrupted.", "zip_invalid");
    }
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    pos = headerEnd;
    if (cdUncompSize === 4294967295 || cdCompSize === 4294967295 || lfhOffset === 4294967295) {
      isZip64 = true;
      const z64 = parseZip64Extra(extraBuf, cdUncompSize === 4294967295, cdCompSize === 4294967295, lfhOffset === 4294967295);
      if (cdUncompSize === 4294967295) {
        if (z64.uncompressedSize === void 0) {
          throw new DocumentConversionError("document_limit_exceeded", `Missing ZIP64 uncompressed size extra field for entry: ${name}`, "Re-pack the archive with standard headers.", "zip64_invalid");
        }
        cdUncompSize = z64.uncompressedSize;
      }
      if (cdCompSize === 4294967295) {
        if (z64.compressedSize === void 0) {
          throw new DocumentConversionError("document_limit_exceeded", `Missing ZIP64 compressed size extra field for entry: ${name}`, "Re-pack the archive with standard headers.", "zip64_invalid");
        }
        cdCompSize = z64.compressedSize;
      }
      if (lfhOffset === 4294967295) {
        if (z64.lfhOffset === void 0) {
          throw new DocumentConversionError("document_limit_exceeded", `Missing ZIP64 offset extra field for entry: ${name}`, "Re-pack the archive with standard headers.", "zip64_invalid");
        }
        lfhOffset = z64.lfhOffset;
      }
    }
    if (name.endsWith("/") && cdUncompSize === 0 && cdCompSize === 0) {
      const stripped = name.slice(0, -1);
      if (stripped)
        validateZipEntryName(stripped);
      continue;
    }
    validateZipEntryName(name);
    const lower = name.toLowerCase();
    if (allEntries.has(name) || seenFolded.has(lower)) {
      throw new DocumentConversionError("document_unreadable", `Duplicate archive entry name: ${name}`, "Remove duplicate entries from the archive.", "zip_duplicate_entry");
    }
    seenFolded.add(lower);
    const meta = {
      name,
      method,
      flags,
      crc: cdCrc,
      compressedSize: cdCompSize,
      uncompressedSize: cdUncompSize,
      lfhOffset
    };
    allEntries.set(name, meta);
    if (include && !include(name, meta)) {
      skippedNames.push(name);
      continue;
    }
    if (flags & FLAG_ENCRYPTED) {
      throw new DocumentConversionError("document_encrypted", `Encrypted ZIP entry is not supported: ${name}`, "Provide an unencrypted, DRM-free copy.", "zip_encrypted");
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new DocumentConversionError("document_unsupported", `Unsupported ZIP compression method (${method}) for ${name}`, "Re-pack the archive using STORE or DEFLATE compression.", "zip_unsupported_method");
    }
    if (cdUncompSize > lim.maxMemberBytes) {
      throw new DocumentConversionError("document_limit_exceeded", `Archive entry exceeds maxMemberBytes (${lim.maxMemberBytes}): ${name}`, "Reduce entry size or split the archive.", "zip_limit_entry_bytes", { detail: { entry: name, bytes: cdUncompSize, maxMemberBytes: lim.maxMemberBytes } });
    }
    if (totalBytes + cdUncompSize > lim.maxTotalDecompressedBytes) {
      throw new DocumentConversionError("document_limit_exceeded", `Archive exceeds maxTotalDecompressedBytes (${lim.maxTotalDecompressedBytes}).`, "Reduce archive content size or split into smaller files.", "zip_limit_total_bytes", { detail: { entry: name, maxTotalDecompressedBytes: lim.maxTotalDecompressedBytes } });
    }
    if (cdUncompSize > lim.ratioGraceBytes && (cdCompSize === 0 || cdUncompSize / cdCompSize > lim.maxCompressionRatio)) {
      throw new DocumentConversionError("document_limit_exceeded", `Entry compression ratio exceeds ${lim.maxCompressionRatio}:1 for ${name}`, "Inspect the archive for suspicious compression ratios.", "zip_bomb_ratio");
    }
    if (lfhOffset + 30 > cdOffset || buf.readUInt32LE(lfhOffset) !== LFH_SIG) {
      throw new DocumentConversionError("document_unreadable", `Invalid local file header for entry: ${name}`, "Verify the archive is uncorrupted.", "zip_invalid");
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
      throw new DocumentConversionError("document_unreadable", `Local file data bounds exceed archive layout for entry: ${name}`, "Verify the archive is complete.", "zip_invalid");
    }
    const lfhName = buf.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen).toString("utf8");
    if (lfhName !== name || lfhMethod !== method) {
      throw new DocumentConversionError("document_unreadable", `Local file header disagrees with central directory for entry: ${name}`, "Verify the archive is uncorrupted.", "zip_lfh_mismatch");
    }
    const hasDataDesc = Boolean(flags & FLAG_DATA_DESC || lfhFlags & FLAG_DATA_DESC);
    if (!hasDataDesc && (lfhCompSize === 4294967295 || lfhUncompSize === 4294967295)) {
      const lfhExtraBuf = buf.subarray(lfhOffset + 30 + lfhNameLen, dataStart);
      const lfhZ64 = parseZip64Extra(lfhExtraBuf, lfhUncompSize === 4294967295, lfhCompSize === 4294967295, false);
      if (lfhUncompSize === 4294967295) {
        if (lfhZ64.uncompressedSize === void 0) {
          throw new DocumentConversionError("document_limit_exceeded", `Missing ZIP64 local uncompressed size extra field for entry: ${name}`, "Re-pack the archive with valid ZIP64 local headers.", "zip64_invalid");
        }
        lfhUncompSize = lfhZ64.uncompressedSize;
      }
      if (lfhCompSize === 4294967295) {
        if (lfhZ64.compressedSize === void 0) {
          throw new DocumentConversionError("document_limit_exceeded", `Missing ZIP64 local compressed size extra field for entry: ${name}`, "Re-pack the archive with valid ZIP64 local headers.", "zip64_invalid");
        }
        lfhCompSize = lfhZ64.compressedSize;
      }
    }
    if (!hasDataDesc && (lfhCrc !== cdCrc || lfhCompSize !== cdCompSize || lfhUncompSize !== cdUncompSize)) {
      throw new DocumentConversionError("document_unreadable", `Local file header sizes or CRC disagree with central directory for entry: ${name}`, "Verify the archive is uncorrupted.", "zip_lfh_mismatch");
    }
    const compressed = buf.subarray(dataStart, dataEnd);
    const remainingBudget = lim.maxTotalDecompressedBytes - totalBytes;
    const hardCap = Math.min(lim.maxMemberBytes, remainingBudget);
    let data;
    if (method === METHOD_STORE) {
      if (cdCompSize !== cdUncompSize) {
        throw new DocumentConversionError("document_unreadable", `STORE entry compressed and uncompressed sizes differ: ${name}`, "Verify the archive is uncorrupted.", "zip_size_mismatch");
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: hardCap });
      } catch (err) {
        const e = err;
        if (e?.code === "ERR_BUFFER_TOO_LARGE" || /Cannot create a Buffer larger|maxOutputLength/i.test(String(e?.message))) {
          throw new DocumentConversionError("document_limit_exceeded", `Inflated entry exceeded byte limit (${hardCap}): ${name}`, "Reduce entry size or split the archive.", "zip_limit_entry_bytes");
        }
        throw new DocumentConversionError("document_unreadable", `Failed to inflate entry ${name}: ${e?.message || "corrupt stream"}`, "Verify the archive is uncorrupted.", "zip_invalid");
      }
    }
    if (data.length !== cdUncompSize) {
      throw new DocumentConversionError("document_unreadable", `Inflated size disagrees with central directory for entry: ${name}`, "Verify the archive is uncorrupted.", "zip_size_mismatch");
    }
    if (data.length > lim.ratioGraceBytes && (cdCompSize === 0 || data.length / cdCompSize > lim.maxCompressionRatio)) {
      throw new DocumentConversionError("document_limit_exceeded", `Entry compression ratio exceeds ${lim.maxCompressionRatio}:1 for ${name}`, "Inspect the archive for suspicious compression ratios.", "zip_bomb_ratio");
    }
    const actualCrc = crc32(data);
    if (actualCrc !== cdCrc) {
      throw new DocumentConversionError("document_unreadable", `CRC-32 mismatch for archive entry: ${name}`, "Verify the archive is uncorrupted.", "zip_crc_mismatch");
    }
    totalBytes += data.length;
    if (totalBytes > lim.maxTotalDecompressedBytes) {
      throw new DocumentConversionError("document_limit_exceeded", `Archive exceeds maxTotalDecompressedBytes (${lim.maxTotalDecompressedBytes}).`, "Split the archive into smaller parts.", "zip_limit_total_bytes");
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
    totalInflatedBytes: totalBytes
  };
}
function detectOoxmlFormatFromEntries(allEntries) {
  if (!allEntries.has("[Content_Types].xml"))
    return null;
  for (const name of allEntries.keys()) {
    if (name.startsWith("word/"))
      return "docx";
    if (name.startsWith("xl/"))
      return "xlsx";
    if (name.startsWith("ppt/"))
      return "pptx";
  }
  return null;
}
function detectEpubFromZip(bytes, limits) {
  if (!hasZipMagic(bytes))
    return false;
  try {
    const res = readZipSelective(bytes, {
      limits,
      include: (name) => name === "mimetype" || name === "META-INF/container.xml"
    });
    const mt = res.entries.get("mimetype");
    if (mt && mt.toString("utf8").trim() === "application/epub+zip")
      return true;
    const container = res.entries.get("META-INF/container.xml");
    if (container && /application\/oebps-package\+xml/i.test(container.toString("utf8")))
      return true;
    return false;
  } catch {
    return false;
  }
}
function writeZipArchive(entries, opts = {}) {
  const mode = opts.compress ?? "auto";
  const locals = [];
  const central = [];
  const seenFolded = /* @__PURE__ */ new Set();
  let offset = 0;
  let count = 0;
  for (const item of entries) {
    let name;
    let raw;
    let entryCompress;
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
      throw new DocumentConversionError("document_unreadable", `Duplicate entry name while building ZIP: ${name}`, "Ensure each archive entry has a unique path.", "zip_duplicate_entry");
    }
    seenFolded.add(lower);
    const data = Buffer.isBuffer(raw) ? raw : raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(String(raw), "utf8");
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    let useDeflate;
    if (typeof entryCompress === "boolean")
      useDeflate = entryCompress;
    else if (mode === "store")
      useDeflate = false;
    else if (mode === "deflate")
      useDeflate = true;
    else
      useDeflate = data.length > 0 && !PRECOMPRESSED_EXT.test(name);
    let method = METHOD_STORE;
    let packed = data;
    if (useDeflate) {
      const deflated = deflateRawSync(data);
      if (deflated.length < data.length || mode === "deflate") {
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
    lfh.writeUInt16LE(33, 12);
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
    cd.writeUInt16LE(33, 14);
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

// dist/converters/subprocess.js
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
var DEFAULT_TIMEOUT_MS = 6e4;
var DEFAULT_MAX_OUTPUT_BYTES2 = 4 * 1024 * 1024;
function runBoundedSubprocess(command, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs ?? 500;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES2;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let quotaExceeded = false;
    let outBytes = 0;
    let errBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];
    let killTimer = null;
    let sigkillTimer = null;
    let quotaTimer = null;
    const finish = (result) => {
      if (settled)
        return;
      settled = true;
      if (killTimer)
        clearTimeout(killTimer);
      if (sigkillTimer)
        clearTimeout(sigkillTimer);
      if (quotaTimer)
        clearInterval(quotaTimer);
      resolve(result);
    };
    const useProcessGroup = process.platform !== "win32";
    let child;
    try {
      child = spawn(command, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: false,
        detached: useProcessGroup,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (err) {
      finish({
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        overflow: false,
        quotaExceeded: false,
        spawnError: err instanceof Error ? err.message : String(err)
      });
      return;
    }
    const sendSignal = (sig) => {
      if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
        }
      }
      try {
        child.kill(sig);
      } catch {
      }
    };
    let terminating = false;
    const terminate = () => {
      if (terminating)
        return;
      terminating = true;
      sendSignal("SIGTERM");
      sigkillTimer = setTimeout(() => {
        sendSignal("SIGKILL");
        try {
          child.stdout?.destroy();
        } catch {
        }
        try {
          child.stderr?.destroy();
        } catch {
        }
        if (!settled) {
          finish({
            code: null,
            signal: "SIGKILL",
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            timedOut,
            overflow,
            quotaExceeded
          });
        }
      }, killGraceMs);
      sigkillTimer.unref?.();
    };
    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      killTimer.unref?.();
    }
    if (typeof opts.quotaCheck === "function") {
      const pollMs = Math.max(20, opts.quotaPollMs ?? 100);
      const checkQuota = () => {
        if (settled || quotaExceeded)
          return;
        try {
          if (opts.quotaCheck()) {
            quotaExceeded = true;
            terminate();
          }
        } catch {
        }
      };
      quotaTimer = setInterval(checkQuota, pollMs);
      quotaTimer.unref?.();
    }
    child.stdout?.on("data", (chunk) => {
      if (overflow)
        return;
      if (outBytes + chunk.length > maxOutputBytes) {
        overflow = true;
        terminate();
        return;
      }
      outBytes += chunk.length;
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (overflow)
        return;
      if (errBytes + chunk.length > maxOutputBytes) {
        overflow = true;
        terminate();
        return;
      }
      errBytes += chunk.length;
      stderrChunks.push(chunk);
    });
    child.on("error", (err) => {
      finish({
        code: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        overflow,
        quotaExceeded,
        spawnError: err.message
      });
    });
    child.on("close", (code, signal) => {
      finish({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        overflow,
        quotaExceeded
      });
    });
    if (opts.input !== void 0 && child.stdin) {
      child.stdin.end(opts.input);
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}
function findExecutableOnPath(name, env = process.env) {
  if (!name)
    return null;
  if (isAbsolute(name)) {
    try {
      accessSync(name, fsConstants.X_OK);
      return name;
    } catch {
      return null;
    }
  }
  const pathVal = env.PATH ?? "";
  if (!pathVal)
    return null;
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""];
  for (const dir of pathVal.split(delimiter)) {
    if (!dir)
      continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
      }
    }
  }
  return null;
}
var INGESTION_INSTALL_HINTS = Object.freeze({
  darwin: "brew install poppler tesseract ocrmypdf",
  linux: "sudo apt-get install -y poppler-utils tesseract-ocr tesseract-ocr-eng ocrmypdf"
});
var probeCache = /* @__PURE__ */ new Map();
function clearCapabilityProbeCache() {
  probeCache.clear();
}
function probeSingleBinary(name, versionArgs, env, timeoutMs, disabled) {
  if (disabled) {
    return {
      name,
      present: false,
      runnable: false,
      status: "disabled",
      path: null,
      version: null
    };
  }
  const binPath = findExecutableOnPath(name, env);
  if (!binPath) {
    return {
      name,
      present: false,
      runnable: false,
      status: "missing",
      path: null,
      version: null
    };
  }
  const res = spawnSync(binPath, [...versionArgs], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    shell: false
  });
  const combined = ((res.stdout || "") + "\n" + (res.stderr || "")).trim();
  const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? null;
  if (res.error || res.status !== 0) {
    const errMsg = res.error ? res.error.message : firstLine || `exit ${res.status}`;
    return {
      name,
      present: true,
      runnable: false,
      status: "broken",
      path: binPath,
      version: firstLine,
      error: errMsg
    };
  }
  return {
    name,
    present: true,
    runnable: true,
    status: "ok",
    path: binPath,
    version: firstLine
  };
}
function probeTesseract(env, timeoutMs, disabled) {
  const base = probeSingleBinary("tesseract", ["--version"], env, timeoutMs, disabled);
  if (!base.runnable || !base.path) {
    return { ...base, langs: [], has_eng: false };
  }
  const res = spawnSync(base.path, ["--list-langs"], {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    shell: false
  });
  if (res.error || res.status !== 0) {
    return {
      ...base,
      runnable: false,
      status: "broken",
      langs: [],
      has_eng: false,
      error: res.error ? res.error.message : (res.stderr || res.stdout || "failed --list-langs").trim()
    };
  }
  const lines = ((res.stdout || "") + "\n" + (res.stderr || "")).split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.toLowerCase().startsWith("list of available"));
  const langs = [...new Set(lines)];
  const hasEng = langs.includes("eng");
  return {
    ...base,
    runnable: hasEng,
    status: hasEng ? "ok" : "broken",
    langs,
    has_eng: hasEng,
    ...hasEng ? {} : { error: "tesseract is missing eng language traineddata" }
  };
}
function probeIngestionTools(opts = {}) {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 3e3;
  const policyDisabled = opts.policyDisabled === true || env.GSKILLS_DISABLE_OCR === "1" || env.GSKILLS_BOOKS_DISABLE_OCR === "1" || env.GSKILLS_OCR_POLICY === "disabled";
  const textPolicyDisabled = env.GSKILLS_DISABLE_PDF_TOOLS === "1";
  const cacheKey = `${env.PATH ?? ""}|ocr=${policyDisabled ? 1 : 0}|pdf=${textPolicyDisabled ? 1 : 0}`;
  if (opts.cache !== false && probeCache.has(cacheKey)) {
    return probeCache.get(cacheKey);
  }
  const pdftotext = probeSingleBinary("pdftotext", ["-v"], env, timeoutMs, textPolicyDisabled);
  const pdfinfo = probeSingleBinary("pdfinfo", ["-v"], env, timeoutMs, textPolicyDisabled);
  const pdftoppm = probeSingleBinary("pdftoppm", ["-v"], env, timeoutMs, textPolicyDisabled);
  const tesseract = probeTesseract(env, timeoutMs, policyDisabled);
  const ocrmypdf = probeSingleBinary("ocrmypdf", ["--version"], env, timeoutMs, policyDisabled);
  const textReady = pdftotext.runnable;
  const ocrReady = !policyDisabled && (ocrmypdf.runnable || pdftoppm.runnable && tesseract.runnable && tesseract.has_eng === true);
  const runnableBackends = [];
  if (pdftotext.runnable)
    runnableBackends.push("pdftotext");
  if (pdfinfo.runnable)
    runnableBackends.push("pdfinfo");
  if (pdftoppm.runnable)
    runnableBackends.push("pdftoppm");
  if (tesseract.runnable)
    runnableBackends.push("tesseract");
  if (ocrmypdf.runnable)
    runnableBackends.push("ocrmypdf");
  const missing = [];
  if (!pdftotext.runnable && pdftotext.status !== "disabled")
    missing.push("pdftotext");
  if (!pdfinfo.runnable && pdfinfo.status !== "disabled")
    missing.push("pdfinfo");
  if (!policyDisabled && !ocrReady) {
    if (!ocrmypdf.runnable) {
      if (!pdftoppm.runnable && pdftoppm.status !== "disabled")
        missing.push("pdftoppm");
      if (!tesseract.runnable) {
        missing.push(tesseract.present && !tesseract.has_eng ? "tesseract-eng" : "tesseract");
      }
      missing.push("ocrmypdf");
    }
  }
  const result = {
    text_ready: textReady,
    ocr_ready: ocrReady,
    policy_disabled: policyDisabled,
    runnable_backends: runnableBackends,
    missing_prerequisites: [...new Set(missing)],
    backends: {
      pdftotext,
      pdfinfo,
      pdftoppm,
      tesseract,
      ocrmypdf
    },
    install_hints: INGESTION_INSTALL_HINTS
  };
  if (opts.cache !== false) {
    probeCache.set(cacheKey, result);
  }
  return result;
}

// dist/converters/epub.js
import { posix } from "node:path";
var FONT_OBFUSCATION_ALGORITHMS = /* @__PURE__ */ new Set([
  "http://www.idpf.org/2008/embedding",
  "http://ns.adobe.com/pdf/enc#rc"
]);
var FORBIDDEN_DTD_DECL_RE = /<!\s*(?:ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
var DOCTYPE_RE = /<!\s*DOCTYPE\b([^>]*)>/gi;
var BENIGN_W3C_PUBLIC_RE = new RegExp(`^\\s*html\\s+PUBLIC\\s+["']-//W3C//DTD\\s+(?:XHTML|HTML)[^"']*["'](?:\\s+["']https?://www\\.w3\\.org/[^"']*["'])?\\s*$`, "i");
var BENIGN_HTML5_RE = new RegExp(`^\\s*html(?:\\s+SYSTEM\\s+["']about:legacy-compat["'])?\\s*$`, "i");
var BENIGN_NCX_RE = new RegExp(`^\\s*ncx\\s+PUBLIC\\s+["']-//NISO//DTD\\s+ncx[^"']*["'](?:\\s+["'][^"']*["'])?\\s*$`, "i");
var HTML5_ENTITIES = Object.freeze({
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  shy: "",
  zwj: "",
  zwnj: "",
  mdash: "\u2014",
  ndash: "\u2013",
  minus: "\u2212",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  sbquo: "\u201A",
  ldquo: "\u201C",
  rdquo: "\u201D",
  bdquo: "\u201E",
  laquo: "\xAB",
  raquo: "\xBB",
  bull: "\u2022",
  middot: "\xB7",
  copy: "\xA9",
  reg: "\xAE",
  trade: "\u2122",
  sect: "\xA7",
  para: "\xB6",
  deg: "\xB0",
  plusmn: "\xB1",
  times: "\xD7",
  divide: "\xF7",
  micro: "\xB5",
  le: "\u2264",
  ge: "\u2265",
  ne: "\u2260",
  approx: "\u2248",
  equiv: "\u2261",
  infin: "\u221E",
  larr: "\u2190",
  uarr: "\u2191",
  rarr: "\u2192",
  darr: "\u2193",
  harr: "\u2194",
  euro: "\u20AC",
  pound: "\xA3",
  yen: "\xA5",
  cent: "\xA2",
  frac12: "\xBD",
  frac14: "\xBC",
  frac34: "\xBE",
  alpha: "\u03B1",
  beta: "\u03B2",
  gamma: "\u03B3",
  delta: "\u03B4",
  epsilon: "\u03B5",
  theta: "\u03B8",
  lambda: "\u03BB",
  mu: "\u03BC",
  pi: "\u03C0",
  sigma: "\u03C3",
  tau: "\u03C4",
  phi: "\u03C6",
  omega: "\u03C9",
  Delta: "\u0394",
  Sigma: "\u03A3",
  Omega: "\u03A9"
});
function decodeHtmlEntities(text) {
  if (!text.includes("&"))
    return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (full, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 1114111 || code >= 55296 && code <= 57343) {
        return "";
      }
      return String.fromCodePoint(code);
    }
    if (Object.hasOwn(HTML5_ENTITIES, body)) {
      return HTML5_ENTITIES[body];
    }
    return full;
  });
}
function sanitizeAndStripSafeDoctype(xml, entryName) {
  if (FORBIDDEN_DTD_DECL_RE.test(xml)) {
    throw new DocumentConversionError("document_unreadable", `Forbidden DTD/entity declaration in ${entryName}.`, "Remove DTD entity declarations from the EPUB XML/XHTML content.", "xxe_forbidden");
  }
  DOCTYPE_RE.lastIndex = 0;
  return xml.replace(DOCTYPE_RE, (_m, inner) => {
    if (inner.includes("[")) {
      throw new DocumentConversionError("document_unreadable", `Forbidden internal DTD subset in DOCTYPE of ${entryName}.`, "Remove internal DTD subsets from the EPUB XML/XHTML content.", "xxe_forbidden");
    }
    if (BENIGN_HTML5_RE.test(inner) || BENIGN_W3C_PUBLIC_RE.test(inner) || BENIGN_NCX_RE.test(inner)) {
      return "";
    }
    if (/\b(?:SYSTEM|PUBLIC)\b/i.test(inner)) {
      throw new DocumentConversionError("document_unreadable", `Forbidden external DTD reference in DOCTYPE of ${entryName}.`, "Remove external DTD references from the EPUB XML/XHTML content.", "xxe_forbidden");
    }
    if (/^\s*html\b/i.test(inner)) {
      return "";
    }
    throw new DocumentConversionError("document_unreadable", `Unsupported DOCTYPE declaration in ${entryName}.`, "Use standard HTML5/XHTML markup without custom DTDs.", "xxe_forbidden");
  });
}
var VOID_HTML_TAGS = /* @__PURE__ */ new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
]);
function parseAttributes(rawAttrs, maxAttrs, attrCount, entryName) {
  const attrs = {};
  const attrRe = /([A-Za-z_:][A-Za-z0-9._:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
  let m;
  while (m = attrRe.exec(rawAttrs)) {
    attrCount.n++;
    if (attrCount.n > maxAttrs) {
      throw new DocumentConversionError("document_limit_exceeded", `XML attribute count exceeded limit in ${entryName}.`, "Split the EPUB or simplify oversized XHTML markup.", "xml_limit_attributes");
    }
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}
function tokenizeBoundedXhtml(rawInput, entryName, limits = DEFAULT_CONVERSION_LIMITS) {
  const cleaned = sanitizeAndStripSafeDoctype(rawInput.replace(/^\uFEFF/, ""), entryName);
  const tokens = [];
  const stack = [];
  let nodeCount = 0;
  let textBytes = 0;
  const attrCount = { n: 0 };
  let i = 0;
  const len = cleaned.length;
  while (i < len) {
    const lt = cleaned.indexOf("<", i);
    if (lt === -1) {
      const text = cleaned.slice(i);
      if (text) {
        textBytes += Buffer.byteLength(text, "utf8");
        if (textBytes > limits.maxXmlTextBytes) {
          throw new DocumentConversionError("document_limit_exceeded", `XML text size exceeded limit in ${entryName}.`, "Split oversized chapter files.", "xml_limit_text");
        }
        tokens.push({ kind: "text", text: decodeHtmlEntities(text) });
      }
      break;
    }
    if (lt > i) {
      const text = cleaned.slice(i, lt);
      textBytes += Buffer.byteLength(text, "utf8");
      if (textBytes > limits.maxXmlTextBytes) {
        throw new DocumentConversionError("document_limit_exceeded", `XML text size exceeded limit in ${entryName}.`, "Split oversized chapter files.", "xml_limit_text");
      }
      tokens.push({ kind: "text", text: decodeHtmlEntities(text) });
    }
    if (cleaned.startsWith("<!--", lt)) {
      const end = cleaned.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (cleaned.startsWith("<![CDATA[", lt)) {
      const end = cleaned.indexOf("]]>", lt + 9);
      const body2 = end === -1 ? cleaned.slice(lt + 9) : cleaned.slice(lt + 9, end);
      textBytes += Buffer.byteLength(body2, "utf8");
      if (textBytes > limits.maxXmlTextBytes) {
        throw new DocumentConversionError("document_limit_exceeded", `XML text size exceeded limit in ${entryName}.`, "Split oversized chapter files.", "xml_limit_text");
      }
      tokens.push({ kind: "text", text: body2 });
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (cleaned.startsWith("<?", lt)) {
      const end = cleaned.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (cleaned.startsWith("<!", lt)) {
      const end = cleaned.indexOf(">", lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }
    let gt = -1;
    let quote = null;
    for (let k = lt + 1; k < len; k++) {
      const ch = cleaned[k];
      if (quote) {
        if (ch === quote)
          quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        gt = k;
        break;
      }
    }
    if (gt === -1)
      break;
    const rawTag = cleaned.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag)
      continue;
    nodeCount++;
    if (nodeCount > limits.maxXmlNodes) {
      throw new DocumentConversionError("document_limit_exceeded", `XML node count exceeded limit (${limits.maxXmlNodes}) in ${entryName}.`, "Simplify or split oversized chapter markup.", "xml_limit_nodes");
    }
    if (rawTag[0] === "/") {
      const nameMatch2 = rawTag.slice(1).trim().match(/^([A-Za-z_:][A-Za-z0-9._:-]*)/);
      if (!nameMatch2)
        continue;
      const rawName2 = nameMatch2[1].toLowerCase();
      const tag2 = rawName2.includes(":") ? rawName2.split(":").pop() : rawName2;
      const idx = stack.lastIndexOf(tag2);
      if (idx >= 0)
        stack.splice(idx);
      tokens.push({ kind: "close", tag: tag2 });
      continue;
    }
    const selfClosing = rawTag.endsWith("/");
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const nameMatch = body.match(/^([A-Za-z_:][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/);
    if (!nameMatch)
      continue;
    const rawName = nameMatch[1].toLowerCase();
    const tag = rawName.includes(":") ? rawName.split(":").pop() : rawName;
    const attrs = nameMatch[2] ? parseAttributes(nameMatch[2], limits.maxXmlAttributes, attrCount, entryName) : {};
    if (selfClosing || VOID_HTML_TAGS.has(tag)) {
      tokens.push({ kind: "self", tag, attrs });
    } else {
      stack.push(tag);
      if (stack.length > limits.maxXmlDepth) {
        throw new DocumentConversionError("document_limit_exceeded", `XML nesting depth exceeded limit (${limits.maxXmlDepth}) in ${entryName}.`, "Flatten deeply nested XHTML content.", "xml_limit_depth");
      }
      tokens.push({ kind: "open", tag, attrs });
    }
  }
  return tokens;
}
function resolveOpfRelativePath(opfPath, rawHref) {
  const noFragment = rawHref.split("#")[0].split("?")[0].trim();
  if (!noFragment) {
    throw new DocumentConversionError("document_unreadable", "Empty href in EPUB OPF manifest.", "Fix empty manifest href entries.", "epub_invalid_href");
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/i.test(noFragment) || noFragment.startsWith("/") || noFragment.includes("\\")) {
    throw new DocumentConversionError("document_unreadable", `Unsafe EPUB href outside archive root: ${rawHref}`, "Ensure all EPUB manifest hrefs are relative POSIX paths inside the archive.", "epub_href_traversal");
  }
  let decoded;
  try {
    decoded = decodeURIComponent(noFragment);
  } catch {
    decoded = noFragment;
  }
  if (decoded.includes("\\") || decoded.startsWith("/") || /[\x00-\x1f\x7f]/.test(decoded)) {
    throw new DocumentConversionError("document_unreadable", `Unsafe decoded EPUB href: ${rawHref}`, "Ensure EPUB manifest hrefs contain no path traversal or control characters.", "epub_href_traversal");
  }
  const opfDir = posix.dirname(opfPath);
  const combined = opfDir === "." ? decoded : posix.join(opfDir, decoded);
  const normalized = posix.normalize(combined);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    throw new DocumentConversionError("document_unreadable", `EPUB href escapes archive root: ${rawHref}`, "Remove parent-directory traversal from EPUB manifest hrefs.", "epub_href_traversal");
  }
  return normalized;
}
function checkEpubDrm(entries, limits) {
  if (entries.has("META-INF/rights.xml")) {
    throw new DocumentConversionError("document_encrypted", "EPUB contains META-INF/rights.xml DRM metadata and cannot be ingested.", "Provide a DRM-free EPUB copy.", "epub_drm_encrypted", { fix: "Provide a DRM-free EPUB copy." });
  }
  const encBuf = entries.get("META-INF/encryption.xml");
  if (!encBuf)
    return;
  const tokens = tokenizeBoundedXhtml(encBuf.toString("utf8"), "META-INF/encryption.xml", limits);
  let sawEncryptedData = false;
  let hasNonFontEncryption = false;
  let currentAlgo = null;
  for (const tok of tokens) {
    if ((tok.kind === "open" || tok.kind === "self") && tok.tag === "encrypteddata") {
      sawEncryptedData = true;
      currentAlgo = null;
    } else if ((tok.kind === "open" || tok.kind === "self") && tok.tag === "encryptionmethod") {
      const algo = (tok.attrs?.algorithm ?? "").trim().toLowerCase();
      currentAlgo = algo;
      if (!algo || !FONT_OBFUSCATION_ALGORITHMS.has(algo)) {
        hasNonFontEncryption = true;
      }
    } else if (tok.kind === "close" && tok.tag === "encrypteddata") {
      if (!currentAlgo)
        hasNonFontEncryption = true;
    }
  }
  if (sawEncryptedData && hasNonFontEncryption) {
    throw new DocumentConversionError("document_encrypted", "EPUB spine content is DRM-encrypted (META-INF/encryption.xml).", "Provide a DRM-free EPUB copy.", "epub_drm_encrypted", { fix: "Provide a DRM-free EPUB copy." });
  }
}
function parseContainerOpfPath(containerXml, limits) {
  const tokens = tokenizeBoundedXhtml(containerXml, "META-INF/container.xml", limits);
  for (const tok of tokens) {
    if ((tok.kind === "open" || tok.kind === "self") && tok.tag === "rootfile") {
      const fullPath = tok.attrs?.["full-path"]?.trim();
      if (fullPath) {
        return resolveOpfRelativePath("container.xml", fullPath);
      }
    }
  }
  throw new DocumentConversionError("document_unreadable", "EPUB META-INF/container.xml does not declare a rootfile full-path.", "Verify the EPUB archive is valid.", "epub_missing_opf");
}
function parseOpf(opfXml, opfPath, limits) {
  const tokens = tokenizeBoundedXhtml(opfXml, opfPath, limits);
  const manifest = /* @__PURE__ */ new Map();
  const spineIds = [];
  let inTitle = false;
  let titleText = "";
  let tocId;
  for (const tok of tokens) {
    if (tok.kind === "open" && tok.tag === "title") {
      if (!titleText)
        inTitle = true;
    } else if (tok.kind === "close" && tok.tag === "title") {
      inTitle = false;
    } else if (tok.kind === "text" && inTitle && tok.text) {
      titleText += tok.text;
    } else if ((tok.kind === "open" || tok.kind === "self") && tok.tag === "item") {
      const id = tok.attrs?.id?.trim();
      const href = tok.attrs?.href?.trim();
      if (id && href) {
        manifest.set(id, {
          href,
          mediaType: (tok.attrs?.["media-type"] ?? "").trim().toLowerCase(),
          properties: (tok.attrs?.properties ?? "").trim().toLowerCase()
        });
      }
    } else if ((tok.kind === "open" || tok.kind === "self") && tok.tag === "spine") {
      if (tok.attrs?.toc)
        tocId = tok.attrs.toc.trim();
    } else if ((tok.kind === "open" || tok.kind === "self") && tok.tag === "itemref") {
      const idref = tok.attrs?.idref?.trim();
      const linear = (tok.attrs?.linear ?? "yes").trim().toLowerCase();
      if (idref && linear !== "no")
        spineIds.push(idref);
    }
  }
  const spinePaths = [];
  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) {
      throw new DocumentConversionError("document_unreadable", `EPUB spine references unknown manifest item "${idref}".`, "Verify the EPUB OPF manifest and spine are intact and uncorrupted.", "epub_missing_spine_manifest_item", { detail: { idref, opfPath } });
    }
    const isHtml = item.mediaType === "application/xhtml+xml" || item.mediaType === "text/html" || /\.x?html?$/i.test(item.href);
    if (!isHtml)
      continue;
    spinePaths.push(resolveOpfRelativePath(opfPath, item.href));
  }
  let navPath;
  let ncxPath;
  for (const [id, item] of manifest) {
    if (item.properties.split(/\s+/).includes("nav")) {
      try {
        navPath = resolveOpfRelativePath(opfPath, item.href);
      } catch {
      }
    }
    if (tocId && id === tocId || item.mediaType === "application/x-dtbncx+xml") {
      try {
        ncxPath = resolveOpfRelativePath(opfPath, item.href);
      } catch {
      }
    }
  }
  return {
    title: titleText.replace(/\s+/g, " ").trim() || void 0,
    spinePaths,
    navPath,
    ncxPath
  };
}
var SKIP_SUBTREE_TAGS = /* @__PURE__ */ new Set(["script", "style", "nav", "noscript", "template", "head"]);
function xhtmlToMarkdown(xhtml, entryName, limits = DEFAULT_CONVERSION_LIMITS) {
  const tokens = tokenizeBoundedXhtml(xhtml, entryName, limits);
  const out = [];
  let tableTruncated = false;
  let skipDepth = 0;
  let preDepth = 0;
  let codeInline = false;
  let headingLevel = 0;
  let headingBuf = "";
  let firstHeading;
  const listStack = [];
  let inTable = false;
  let tableRows = [];
  let currentRow = null;
  let currentCell = "";
  let inCell = false;
  let blockquoteDepth = 0;
  const trailingNewlines = () => {
    let count = 0;
    for (let i = out.length - 1; i >= 0 && count < 2; i--) {
      const s = out[i];
      for (let j = s.length - 1; j >= 0 && count < 2; j--) {
        if (s[j] === "\n")
          count++;
        else
          return count;
      }
    }
    return count;
  };
  const pushBreak = (double = true) => {
    if (out.length === 0)
      return;
    const nl = trailingNewlines();
    if (double) {
      if (nl < 2)
        out.push(nl === 1 ? "\n" : "\n\n");
    } else if (nl < 1) {
      out.push("\n");
    }
  };
  const emitTable = () => {
    if (!tableRows.length)
      return;
    const maxCols = 128;
    const rawMaxCols = Math.max(...tableRows.map((r) => r.length));
    const cols = Math.min(maxCols, rawMaxCols);
    if (rawMaxCols > maxCols)
      tableTruncated = true;
    if (cols === 0) {
      tableRows = [];
      return;
    }
    const maxTableBytes = Math.min(limits.maxOutputBytes, 2 * 1024 * 1024);
    let tableBytes = 0;
    const padRow = (r) => {
      const cells = [];
      for (let i = 0; i < cols; i++) {
        cells.push((r[i] ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim());
      }
      return "| " + cells.join(" | ") + " |";
    };
    pushBreak(true);
    const header = padRow(tableRows[0]) + "\n";
    const sep = "| " + Array.from({ length: cols }, () => "---").join(" | ") + " |\n";
    out.push(header, sep);
    tableBytes += header.length + sep.length;
    for (let r = 1; r < tableRows.length; r++) {
      const line = padRow(tableRows[r]) + "\n";
      if (tableBytes + line.length > maxTableBytes) {
        tableTruncated = true;
        break;
      }
      out.push(line);
      tableBytes += line.length;
    }
    out.push("\n");
    tableRows = [];
  };
  for (const tok of tokens) {
    if (tok.kind === "open" && tok.tag && SKIP_SUBTREE_TAGS.has(tok.tag)) {
      skipDepth++;
      continue;
    }
    if (tok.kind === "close" && tok.tag && SKIP_SUBTREE_TAGS.has(tok.tag)) {
      if (skipDepth > 0)
        skipDepth--;
      continue;
    }
    if (skipDepth > 0)
      continue;
    if (tok.kind === "open" || tok.kind === "self") {
      const tag = tok.tag ?? "";
      if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") {
        headingLevel = Math.min(4, Number(tag[1]));
        headingBuf = "";
      } else if (tag === "p" || tag === "div" || tag === "section" || tag === "article") {
        if (!inCell)
          pushBreak(tag === "p");
      } else if (tag === "br") {
        if (inCell)
          currentCell += " ";
        else if (headingLevel > 0)
          headingBuf += " ";
        else
          out.push("\n");
      } else if (tag === "hr") {
        if (!inCell) {
          pushBreak(true);
          out.push("---\n\n");
        }
      } else if (tag === "ul") {
        pushBreak(listStack.length === 0);
        listStack.push({ ordered: false, index: 0 });
      } else if (tag === "ol") {
        pushBreak(listStack.length === 0);
        listStack.push({ ordered: true, index: 0 });
      } else if (tag === "li") {
        pushBreak(false);
        const indent = "  ".repeat(Math.max(0, listStack.length - 1));
        const top = listStack[listStack.length - 1];
        if (top) {
          top.index++;
          out.push(indent + (top.ordered ? `${top.index}. ` : "- "));
        } else {
          out.push("- ");
        }
      } else if (tag === "blockquote") {
        pushBreak(true);
        blockquoteDepth++;
        out.push("> ".repeat(blockquoteDepth));
      } else if (tag === "pre") {
        pushBreak(true);
        preDepth++;
        out.push("```\n");
      } else if (tag === "code") {
        if (preDepth === 0) {
          codeInline = true;
          if (inCell)
            currentCell += "`";
          else if (headingLevel > 0)
            headingBuf += "`";
          else
            out.push("`");
        }
      } else if (tag === "table") {
        inTable = true;
        tableRows = [];
      } else if (tag === "tr" && inTable) {
        currentRow = [];
      } else if ((tag === "td" || tag === "th") && inTable) {
        inCell = true;
        currentCell = "";
      }
      continue;
    }
    if (tok.kind === "close") {
      const tag = tok.tag ?? "";
      if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") {
        const cleanHeading = headingBuf.replace(/\s+/g, " ").trim();
        if (cleanHeading) {
          if (!firstHeading)
            firstHeading = cleanHeading;
          pushBreak(true);
          out.push("#".repeat(Math.max(1, headingLevel)) + " " + cleanHeading + "\n\n");
        }
        headingLevel = 0;
        headingBuf = "";
      } else if (tag === "p") {
        if (!inCell)
          pushBreak(true);
      } else if (tag === "ul" || tag === "ol") {
        listStack.pop();
        if (listStack.length === 0)
          pushBreak(true);
      } else if (tag === "li") {
        pushBreak(false);
      } else if (tag === "blockquote") {
        if (blockquoteDepth > 0)
          blockquoteDepth--;
        pushBreak(true);
      } else if (tag === "pre") {
        if (preDepth > 0)
          preDepth--;
        const joined = out.join("");
        if (!joined.endsWith("\n"))
          out.push("\n");
        out.push("```\n\n");
      } else if (tag === "code") {
        if (preDepth === 0 && codeInline) {
          codeInline = false;
          if (inCell)
            currentCell += "`";
          else if (headingLevel > 0)
            headingBuf += "`";
          else
            out.push("`");
        }
      } else if ((tag === "td" || tag === "th") && inTable) {
        if (currentRow)
          currentRow.push(currentCell.trim());
        inCell = false;
        currentCell = "";
      } else if (tag === "tr" && inTable) {
        if (currentRow && currentRow.some((c) => c.length > 0))
          tableRows.push(currentRow);
        currentRow = null;
      } else if (tag === "table" && inTable) {
        emitTable();
        inTable = false;
      }
      continue;
    }
    if (tok.kind === "text" && tok.text) {
      const raw = tok.text;
      if (preDepth > 0) {
        out.push(raw);
      } else if (headingLevel > 0) {
        headingBuf += raw;
      } else if (inCell) {
        currentCell += raw;
      } else {
        const collapsed = raw.replace(/[ \t\r\n]+/g, " ");
        if (collapsed === " ") {
          const prev = out[out.length - 1] ?? "";
          if (prev && !/[\s\n]$/.test(prev))
            out.push(" ");
        } else if (collapsed) {
          out.push(collapsed);
        }
      }
    }
  }
  const md = out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { markdown: md, heading: firstHeading, tableTruncated };
}
var EpubConverter = class {
  id = "gskills-epub-override";
  priority = PRIORITY_OVERRIDE;
  accepts(bytes, info, limits) {
    if (!hasZipMagic(bytes))
      return false;
    if (info.mimetype === MIME_EPUB || info.extension === ".epub") {
      return detectEpubFromZip(bytes, limits);
    }
    return detectEpubFromZip(bytes, limits);
  }
  convert(bytes, _info, limits = DEFAULT_CONVERSION_LIMITS) {
    if (bytes.length > limits.maxInputBytes) {
      throw new DocumentConversionError("document_limit_exceeded", `EPUB input size (${bytes.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`, "Increase maxInputBytes for local CLI book ingestion or split the EPUB.", "input_size_limit");
    }
    const metaZip = readZipSelective(bytes, {
      limits,
      include: (name) => name === "mimetype" || name === "META-INF/container.xml" || name === "META-INF/encryption.xml" || name === "META-INF/rights.xml"
    });
    checkEpubDrm(metaZip.entries, limits);
    const containerBuf = metaZip.entries.get("META-INF/container.xml");
    if (!containerBuf) {
      throw new DocumentConversionError("document_unreadable", "EPUB archive is missing META-INF/container.xml.", "Provide a valid EPUB 2 or EPUB 3 archive.", "epub_missing_container");
    }
    const opfPath = parseContainerOpfPath(containerBuf.toString("utf8"), limits);
    const opfZip = readZipSelective(bytes, {
      limits,
      include: (name) => name === opfPath
    });
    const opfBuf = opfZip.entries.get(opfPath);
    if (!opfBuf) {
      throw new DocumentConversionError("document_unreadable", `EPUB OPF package not found in archive: ${opfPath}`, "Verify the EPUB archive is complete.", "epub_missing_opf");
    }
    const opf = parseOpf(opfBuf.toString("utf8"), opfPath, limits);
    if (!opf.spinePaths.length) {
      throw new DocumentConversionError("document_unreadable", "EPUB OPF spine contains no readable XHTML/HTML items.", "Verify the EPUB contains text chapters.", "epub_empty_spine");
    }
    const wanted = new Set(opf.spinePaths);
    if (opf.navPath)
      wanted.add(opf.navPath);
    if (opf.ncxPath)
      wanted.add(opf.ncxPath);
    const contentZip = readZipSelective(bytes, {
      limits,
      include: (name) => wanted.has(name)
    });
    const parts = [];
    const chapters = [];
    let cursor = 0;
    let truncated = false;
    let truncatedReason;
    for (let idx = 0; idx < opf.spinePaths.length; idx++) {
      const spinePath = opf.spinePaths[idx];
      const itemBuf = contentZip.entries.get(spinePath);
      if (!itemBuf) {
        throw new DocumentConversionError("document_unreadable", `EPUB spine references missing archive member: ${spinePath}`, "Verify the EPUB archive is complete and uncorrupted.", "epub_missing_spine_member");
      }
      const { markdown: rawMd, heading, tableTruncated: chTableTrunc } = xhtmlToMarkdown(itemBuf.toString("utf8"), spinePath, limits);
      if (chTableTrunc) {
        truncated = true;
        truncatedReason = truncatedReason ?? "table_output_limit";
      }
      const safeMd = neutralizeExtractedMarkdownBody(rawMd);
      if (!safeMd)
        continue;
      const sep = parts.length > 0 ? "\n\n" : "";
      const nextBytes = Buffer.byteLength(parts.join("") + sep + safeMd, "utf8");
      if (nextBytes > limits.maxOutputBytes) {
        truncated = true;
        truncatedReason = "max_output_bytes";
        break;
      }
      if (sep) {
        parts.push(sep);
        cursor += sep.length;
      }
      const startOffset = cursor;
      parts.push(safeMd);
      cursor += safeMd.length;
      chapters.push({
        index: chapters.length,
        title: heading || `Section ${chapters.length + 1}`,
        href: spinePath,
        startOffset,
        endOffset: cursor
      });
    }
    const fullMarkdown = parts.join("");
    if (!fullMarkdown.trim()) {
      throw new DocumentConversionError("document_unreadable", "EPUB contained no extractable chapter text.", "Verify the EPUB has non-empty XHTML chapters.", "epub_empty_text");
    }
    return {
      markdown: fullMarkdown,
      title: opf.title,
      converterId: this.id,
      convertedFrom: "epub",
      ...truncated ? { truncated: true, truncatedReason } : {},
      chapters,
      ocrApplied: false,
      ocrPages: [],
      normalizerVersion: NORMALIZER_VERSION
    };
  }
};

// dist/converters/pdf.js
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join as join2 } from "node:path";
var PDF_MAGIC = Buffer.from([37, 80, 68, 70, 45]);
function hasPdfMagic(bytes) {
  if (bytes.length < PDF_MAGIC.length)
    return false;
  for (let i = 0; i < PDF_MAGIC.length; i++) {
    if (bytes[i] !== PDF_MAGIC[i])
      return false;
  }
  return true;
}
var DEFAULT_GARBLE_THRESHOLDS = Object.freeze({
  minTotalChars: 500,
  minMedianChars: 150,
  minPageChars: 150,
  maxSparsePageRatio: 0.4,
  minPrintableRatio: 0.85,
  maxReplacementRatio: 0.02,
  maxSymbolGarbleScore: 0.03,
  minAlphaRatio: 0.45
});
function dehyphenatePageText(raw) {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.replace(/\u00AD\n/g, "").replace(/\u00AD/g, "").replace(/([A-Za-z]{2,})-\n([a-z]{2,})/g, "$1$2").trim();
}
function computePageMetrics(pageNum, text, t) {
  const trimmed = text.trim();
  let nonWs = 0;
  let printable = 0;
  let replacementOrCtrl = 0;
  let pua = 0;
  for (let i = 0; i < trimmed.length; ) {
    const cp = trimmed.codePointAt(i);
    const step = cp > 65535 ? 2 : 1;
    i += step;
    if (cp === 32 || cp === 9 || cp === 10 || cp === 13)
      continue;
    nonWs++;
    if (cp === 65533 || cp < 32 && cp !== 9 && cp !== 10 && cp !== 13 || cp === 127) {
      replacementOrCtrl++;
    } else if (cp >= 57344 && cp <= 63743) {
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
    if (/[\p{L}]/u.test(tok))
      alphaWords++;
  }
  const alphaWordRatio = tokens.length > 0 ? alphaWords / tokens.length : 0;
  const reasons = [];
  if (chars < t.minPageChars)
    reasons.push(`chars_under_${t.minPageChars}`);
  if (chars > 0 && printableRatio < t.minPrintableRatio)
    reasons.push("low_printable_ratio");
  if (chars > 0 && replacementCharRatio > t.maxReplacementRatio)
    reasons.push("high_replacement_ratio");
  if (chars > 0 && symbolGarbleScore > t.maxSymbolGarbleScore)
    reasons.push("high_symbol_garble");
  if (chars >= 40 && alphaWordRatio < t.minAlphaRatio)
    reasons.push("low_alpha_word_ratio");
  return {
    page: pageNum,
    chars,
    printableRatio: Math.round(printableRatio * 1e4) / 1e4,
    replacementCharRatio: Math.round(replacementCharRatio * 1e4) / 1e4,
    symbolGarbleScore: Math.round(symbolGarbleScore * 1e4) / 1e4,
    alphaWordRatio: Math.round(alphaWordRatio * 1e4) / 1e4,
    flagged: reasons.length > 0,
    reasons
  };
}
function analyzePdfPages(pages, overrides) {
  const t = { ...DEFAULT_GARBLE_THRESHOLDS, ...overrides ?? {} };
  const perPage = pages.map((text, idx) => computePageMetrics(idx + 1, text, t));
  const counts = perPage.map((p) => p.chars).sort((a, b) => a - b);
  const totalChars = counts.reduce((sum, n) => sum + n, 0);
  const pageCount = perPage.length;
  const mid = Math.floor(counts.length / 2);
  const medianChars = counts.length === 0 ? 0 : counts.length % 2 === 1 ? counts[mid] : (counts[mid - 1] + counts[mid]) / 2;
  const under150 = perPage.filter((p) => p.chars < t.minPageChars).length;
  const pctUnder150 = pageCount > 0 ? under150 / pageCount : 1;
  const allText = pages.join("\n");
  const docAgg = computePageMetrics(0, allText, t);
  const documentReasons = [];
  if (totalChars < t.minTotalChars)
    documentReasons.push(`total_chars_under_${t.minTotalChars}`);
  if (pageCount >= 5 && medianChars < t.minMedianChars) {
    documentReasons.push(`median_chars_under_${t.minMedianChars}`);
  }
  if (pageCount >= 5 && pctUnder150 > t.maxSparsePageRatio) {
    documentReasons.push(`pct_pages_under_${t.minPageChars}_over_${t.maxSparsePageRatio}`);
  }
  if (totalChars > 0 && docAgg.printableRatio < t.minPrintableRatio) {
    documentReasons.push("low_printable_ratio");
  }
  if (totalChars > 0 && docAgg.replacementCharRatio > t.maxReplacementRatio) {
    documentReasons.push("high_replacement_ratio");
  }
  if (totalChars > 0 && docAgg.symbolGarbleScore > t.maxSymbolGarbleScore) {
    documentReasons.push("high_symbol_garble");
  }
  if (totalChars > 0 && docAgg.alphaWordRatio < t.minAlphaRatio) {
    documentReasons.push("low_alpha_word_ratio");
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
    per_page: perPage
  };
}
function splitFormFeedPages(raw, expectedPages) {
  const parts = raw.split("\f");
  if (parts.length > 1 && parts[parts.length - 1].trim() === "") {
    parts.pop();
  }
  const cleaned = parts.map((p) => dehyphenatePageText(p));
  if (expectedPages && expectedPages > cleaned.length) {
    while (cleaned.length < expectedPages)
      cleaned.push("");
  }
  return cleaned.length > 0 ? cleaned : [""];
}
function parsePdfInfo(stdout) {
  let title;
  let pages;
  let encrypted = false;
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m)
      continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (key === "title" && val)
      title = val;
    else if (key === "pages") {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n) && n > 0)
        pages = n;
    } else if (key === "encrypted") {
      encrypted = /^yes\b/i.test(val);
    }
  }
  return { title, pages, encrypted };
}
function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join2(dir, entry.name);
      if (entry.isFile())
        total += statSync(full).size;
      else if (entry.isDirectory())
        total += dirSizeBytes(full);
    }
  } catch {
  }
  return total;
}
function formatPageRanges(pages) {
  if (!pages.length)
    return "";
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const ranges = [];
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
  return ranges.join(",");
}
function ocrCacheFile(cacheDir, sourceSha256, page, dpi, lang, engineVer) {
  const key = createHash("sha256").update(`${sourceSha256}:${page}:${dpi}:${lang}:${engineVer}`).digest("hex");
  return join2(cacheDir, `${key}.txt`);
}
function assemblePagesMarkdown(pages, ocrPageSet) {
  const parts = [];
  const pageOffsets = [];
  const chapters = [];
  let cursor = 0;
  for (let i = 0; i < pages.length; i++) {
    const pageNum = i + 1;
    const body = neutralizeExtractedMarkdownBody(pages[i]);
    const block = `<!-- page ${pageNum} -->
${body}`;
    const sep = parts.length > 0 ? "\n\n" : "";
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
      ocrApplied: ocrPageSet.has(pageNum)
    });
    const headingMatch = body.match(/^#{1,4}\s+(.+)$/m);
    if (headingMatch) {
      chapters.push({
        index: chapters.length,
        title: headingMatch[1].trim(),
        startOffset,
        endOffset: cursor,
        startPage: pageNum,
        endPage: pageNum
      });
    }
  }
  return { markdown: parts.join(""), pageOffsets, chapters };
}
function ocrUnavailableError(metrics, probe, reason) {
  const hint = process.platform === "darwin" ? INGESTION_INSTALL_HINTS.darwin : INGESTION_INSTALL_HINTS.linux;
  return new DocumentConversionError("document_unreadable", `GSKILLS_BOOKS_OCR_UNAVAILABLE: PDF failed text-layer quality gate (${metrics.document_reasons.join(", ") || "sparse/garbled pages"}) and OCR is unavailable (${reason}).`, `Install OCR tools (${hint}) or pass --no-ocr / adjust density thresholds.`, reason, {
    fix: `macOS: ${INGESTION_INSTALL_HINTS.darwin} | Debian/Ubuntu: ${INGESTION_INSTALL_HINTS.linux}`,
    detail: {
      error_code: "GSKILLS_BOOKS_OCR_UNAVAILABLE",
      metrics,
      missing_prerequisites: probe.missing_prerequisites,
      install_hints: INGESTION_INSTALL_HINTS
    }
  });
}
async function extractPdfWithOcr(input, opts = {}, limits = DEFAULT_CONVERSION_LIMITS) {
  const env = opts.env ?? process.env;
  const probe = probeIngestionTools({ env, policyDisabled: opts.noOcr });
  if (!probe.backends.pdftotext.runnable || !probe.backends.pdftotext.path) {
    throw new DocumentConversionError("document_unreadable", "pdftotext is not available on PATH.", `Install poppler tools (${process.platform === "darwin" ? "brew install poppler" : "sudo apt-get install -y poppler-utils"}).`, "pdftotext_missing");
  }
  const scratchBase = opts.scratchParentDir ?? tmpdir();
  mkdirSync(scratchBase, { recursive: true });
  const scratchDir = mkdtempSync(join2(scratchBase, "gskills-pdf-"));
  chmodSync(scratchDir, 448);
  try {
    let pdfPath;
    let sourceSha256 = opts.sourceSha256;
    if (Buffer.isBuffer(input)) {
      if (input.length > limits.maxInputBytes) {
        throw new DocumentConversionError("document_limit_exceeded", `PDF input size (${input.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`, "Split the PDF or raise maxInputBytes for local CLI book ingestion.", "input_size_limit");
      }
      if (!hasPdfMagic(input)) {
        throw new DocumentConversionError("document_unsupported", "Input does not start with %PDF- magic bytes.", "Provide a valid PDF document.", "invalid_pdf_magic");
      }
      sourceSha256 = sourceSha256 ?? createHash("sha256").update(input).digest("hex");
      pdfPath = join2(scratchDir, "input.pdf");
      writeFileSync(pdfPath, input, { mode: 384 });
    } else {
      pdfPath = input;
      const st = statSync(pdfPath);
      if (st.size > limits.maxInputBytes) {
        throw new DocumentConversionError("document_limit_exceeded", `PDF file size (${st.size} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`, "Split the PDF or raise maxInputBytes for local CLI book ingestion.", "input_size_limit");
      }
      if (!sourceSha256) {
        sourceSha256 = createHash("sha256").update(readFileSync(pdfPath)).digest("hex");
      }
    }
    let title;
    let infoPages;
    let encryptedFlag = false;
    if (probe.backends.pdfinfo.runnable && probe.backends.pdfinfo.path) {
      const infoRes = await runBoundedSubprocess(probe.backends.pdfinfo.path, [pdfPath], {
        env,
        timeoutMs: 15e3
      });
      if (infoRes.code !== 0) {
        if (/password|encrypt/i.test(infoRes.stderr)) {
          throw new DocumentConversionError("document_encrypted", "GSKILLS_BOOKS_ENCRYPTED: PDF is encrypted and requires a password.", "Provide a decrypted, DRM-free PDF copy.", "pdf_encrypted", { fix: "Provide a decrypted, DRM-free PDF copy." });
        }
      } else {
        const parsed = parsePdfInfo(infoRes.stdout);
        title = parsed.title;
        infoPages = parsed.pages;
        encryptedFlag = parsed.encrypted;
      }
    }
    const maxRawTxtBytes = Math.max(limits.maxOutputBytes * 4, 32 * 1024 * 1024);
    const txtRes = await runBoundedSubprocess(probe.backends.pdftotext.path, [pdfPath, "-"], { env, timeoutMs: 12e4, maxOutputBytes: maxRawTxtBytes });
    if (txtRes.overflow) {
      throw new DocumentConversionError("document_limit_exceeded", `pdftotext output exceeded extraction budget (${maxRawTxtBytes} bytes) during streaming extraction.`, "Split the PDF into smaller volumes or raise maxOutputBytes.", "pdftotext_output_limit", { detail: { max_bytes: maxRawTxtBytes } });
    }
    if (txtRes.timedOut) {
      throw new DocumentConversionError("document_limit_exceeded", "pdftotext timed out while extracting text.", "Split the PDF into smaller volumes.", "pdftotext_timeout");
    }
    if (txtRes.code !== 0) {
      if (encryptedFlag || /password|encrypt|permission/i.test(txtRes.stderr)) {
        throw new DocumentConversionError("document_encrypted", "GSKILLS_BOOKS_ENCRYPTED: PDF is encrypted and cannot be extracted without a password.", "Provide a decrypted, DRM-free PDF copy.", "pdf_encrypted", { fix: "Provide a decrypted, DRM-free PDF copy." });
      }
      throw new DocumentConversionError("document_unreadable", `pdftotext failed to extract text: ${(txtRes.stderr || txtRes.spawnError || "exit " + txtRes.code).trim()}`, "Verify the PDF is valid and uncorrupted.", "pdftotext_failed");
    }
    const rawTxt = txtRes.stdout;
    const pages = splitFormFeedPages(rawTxt, infoPages);
    const initialMetrics = analyzePdfPages(pages, opts.thresholds);
    const ocrPagesApplied = /* @__PURE__ */ new Set();
    let finalMetrics = initialMetrics;
    const HARD_GARBLE_REASONS = /* @__PURE__ */ new Set(["high_replacement_ratio", "high_symbol_garble", "low_printable_ratio"]);
    const hasGarbledPage = initialMetrics.per_page.some((p) => p.reasons.some((r) => HARD_GARBLE_REASONS.has(r)));
    const needsOcrHard = initialMetrics.document_triggered || hasGarbledPage;
    const flaggedPages = needsOcrHard && initialMetrics.flagged_pages.length === 0 ? pages.map((_, i) => i + 1) : [...initialMetrics.flagged_pages];
    if (flaggedPages.length > 0) {
      const maxOcrPages = opts.maxOcrPages ?? 500;
      const totalBudgetMs = opts.ocrTimeoutMs ?? 6e5;
      const perPageTimeoutMs = opts.perPageTimeoutMs ?? 6e4;
      const dpi = opts.dpi ?? 200;
      const lang = opts.lang ?? "eng";
      const maxScratchBytes = opts.maxScratchBytes ?? 256 * 1024 * 1024;
      if (opts.noOcr || probe.policy_disabled) {
        if (needsOcrHard) {
          throw ocrUnavailableError(initialMetrics, probe, opts.noOcr ? "ocr_disabled_by_flag" : "ocr_policy_disabled");
        }
      } else if (!probe.ocr_ready) {
        if (needsOcrHard) {
          throw ocrUnavailableError(initialMetrics, probe, "ocr_binaries_missing");
        }
      } else {
        if (flaggedPages.length > maxOcrPages) {
          throw new DocumentConversionError("document_limit_exceeded", `PDF requires OCR on ${flaggedPages.length} pages, exceeding maxOcrPages (${maxOcrPages}).`, `Raise --max-ocr-pages or split the PDF into smaller volumes.`, "ocr_page_limit_exceeded");
        }
        const cacheDir = opts.cacheDir;
        if (cacheDir)
          mkdirSync(cacheDir, { recursive: true, mode: 448 });
        const useOcrmypdf = probe.backends.ocrmypdf.runnable && Boolean(probe.backends.ocrmypdf.path);
        const engineVer = useOcrmypdf ? `ocrmypdf:${probe.backends.ocrmypdf.version ?? "unknown"}` : `tesseract:${probe.backends.tesseract.version ?? "unknown"}`;
        const uncachedFlagged = [];
        for (const p of flaggedPages) {
          if (cacheDir && sourceSha256) {
            const cf = ocrCacheFile(cacheDir, sourceSha256, p, dpi, lang, engineVer);
            if (existsSync(cf)) {
              pages[p - 1] = dehyphenatePageText(readFileSync(cf, "utf8"));
              ocrPagesApplied.add(p);
              continue;
            }
          }
          uncachedFlagged.push(p);
        }
        const ocrDeadline = Date.now() + totalBudgetMs;
        const scratchEnv = {
          ...env,
          TMPDIR: scratchDir,
          TEMP: scratchDir,
          TMP: scratchDir
        };
        if (uncachedFlagged.length > 0) {
          if (useOcrmypdf && probe.backends.ocrmypdf.path) {
            const pageSpec = formatPageRanges(uncachedFlagged);
            const ocrPdfPath = join2(scratchDir, "ocr.pdf");
            const jobs = String(Math.max(1, Math.min(4, cpus().length || 1)));
            const remainingMs = Math.max(1e3, Math.min(totalBudgetMs, uncachedFlagged.length * perPageTimeoutMs));
            const ocrRes = await runBoundedSubprocess(probe.backends.ocrmypdf.path, [
              "--force-ocr",
              "--pages",
              pageSpec,
              "--output-type",
              "pdf",
              "--jobs",
              jobs,
              "-l",
              lang,
              pdfPath,
              ocrPdfPath
            ], {
              env: scratchEnv,
              timeoutMs: remainingMs,
              quotaCheck: () => dirSizeBytes(scratchDir) > maxScratchBytes,
              quotaPollMs: 50
            });
            if (ocrRes.quotaExceeded || dirSizeBytes(scratchDir) > maxScratchBytes) {
              throw new DocumentConversionError("document_limit_exceeded", `OCR scratch directory exceeded disk cap (${maxScratchBytes} bytes).`, "Split the PDF or lower OCR DPI.", "ocr_disk_limit");
            }
            if (ocrRes.timedOut) {
              throw new DocumentConversionError("document_limit_exceeded", `ocrmypdf exceeded timeout (${remainingMs}ms) on pages ${pageSpec}.`, "Raise --ocr-timeout-ms or process fewer pages per run.", "ocr_timeout");
            }
            if (ocrRes.code !== 0 || !existsSync(ocrPdfPath)) {
              throw new DocumentConversionError("document_unreadable", `ocrmypdf failed on pages ${pageSpec}: ${(ocrRes.stderr || ocrRes.spawnError || "exit " + ocrRes.code).trim()}`, "Verify ocrmypdf and tesseract language data are installed properly.", "ocr_failed");
            }
            chmodSync(ocrPdfPath, 384);
            const reTxtRes = await runBoundedSubprocess(probe.backends.pdftotext.path, [ocrPdfPath, "-"], { env, timeoutMs: 12e4, maxOutputBytes: maxRawTxtBytes });
            if (reTxtRes.overflow) {
              throw new DocumentConversionError("document_limit_exceeded", `Post-OCR extracted text exceeded extraction budget (${maxRawTxtBytes} bytes) during streaming extraction.`, "Split the PDF into smaller volumes before OCR.", "ocr_output_limit", { detail: { max_bytes: maxRawTxtBytes } });
            }
            if (reTxtRes.timedOut) {
              throw new DocumentConversionError("document_limit_exceeded", "pdftotext timed out on OCR output PDF.", "Split the PDF into smaller volumes before OCR.", "ocr_pdftotext_timeout");
            }
            if (reTxtRes.code !== 0) {
              throw new DocumentConversionError("document_unreadable", "pdftotext failed on OCR output PDF.", "Inspect the PDF and OCR installation.", "ocr_pdftotext_failed");
            }
            const ocrExtractedPages = splitFormFeedPages(reTxtRes.stdout, pages.length);
            for (const p of uncachedFlagged) {
              const recovered = ocrExtractedPages[p - 1] ?? "";
              pages[p - 1] = recovered;
              ocrPagesApplied.add(p);
              if (cacheDir && sourceSha256) {
                const cf = ocrCacheFile(cacheDir, sourceSha256, p, dpi, lang, engineVer);
                writeFileSync(cf, recovered, { mode: 384 });
              }
            }
          } else if (probe.backends.pdftoppm.runnable && probe.backends.pdftoppm.path && probe.backends.tesseract.runnable && probe.backends.tesseract.path) {
            for (const p of uncachedFlagged) {
              const remaining = ocrDeadline - Date.now();
              if (remaining <= 0) {
                throw new DocumentConversionError("document_limit_exceeded", `PDF OCR exceeded total timeout budget (${totalBudgetMs}ms) at page ${p}.`, "Raise --ocr-timeout-ms or split the PDF.", "ocr_timeout");
              }
              const pageTimeout = Math.min(perPageTimeoutMs, remaining);
              const prefix = join2(scratchDir, `page-${p}`);
              const ppmRes = await runBoundedSubprocess(probe.backends.pdftoppm.path, ["-png", "-r", String(dpi), "-f", String(p), "-l", String(p), pdfPath, prefix], {
                env: scratchEnv,
                timeoutMs: pageTimeout,
                quotaCheck: () => dirSizeBytes(scratchDir) > maxScratchBytes,
                quotaPollMs: 50
              });
              if (ppmRes.quotaExceeded || dirSizeBytes(scratchDir) > maxScratchBytes) {
                throw new DocumentConversionError("document_limit_exceeded", `OCR scratch directory exceeded disk cap (${maxScratchBytes} bytes) at page ${p}.`, "Lower DPI or split the PDF.", "ocr_disk_limit");
              }
              if (ppmRes.timedOut) {
                throw new DocumentConversionError("document_limit_exceeded", `pdftoppm timed out rendering page ${p}.`, "Raise --ocr-timeout-ms or lower DPI.", "ocr_timeout");
              }
              if (ppmRes.code !== 0) {
                throw new DocumentConversionError("document_unreadable", `pdftoppm failed on page ${p}: ${(ppmRes.stderr || "exit " + ppmRes.code).trim()}`, "Verify the PDF page is renderable.", "ocr_render_failed");
              }
              const pngs = readdirSync(scratchDir).filter((f) => f.startsWith(`page-${p}`) && f.endsWith(".png")).sort();
              if (!pngs.length) {
                throw new DocumentConversionError("document_unreadable", `pdftoppm produced no PNG output for page ${p}.`, "Verify the PDF page count and structure.", "ocr_render_empty");
              }
              const imgPath = join2(scratchDir, pngs[0]);
              chmodSync(imgPath, 384);
              try {
                const tessRes = await runBoundedSubprocess(probe.backends.tesseract.path, [imgPath, "stdout", "-l", lang], { env: scratchEnv, timeoutMs: pageTimeout });
                if (tessRes.timedOut) {
                  throw new DocumentConversionError("document_limit_exceeded", `tesseract timed out on page ${p}.`, "Raise --ocr-timeout-ms or simplify page layout.", "ocr_timeout");
                }
                if (tessRes.code !== 0) {
                  throw new DocumentConversionError("document_unreadable", `tesseract failed on page ${p}: ${(tessRes.stderr || "exit " + tessRes.code).trim()}`, "Verify tesseract and eng language pack are installed.", "ocr_failed");
                }
                const recovered = dehyphenatePageText(tessRes.stdout);
                pages[p - 1] = recovered;
                ocrPagesApplied.add(p);
                if (cacheDir && sourceSha256) {
                  const cf = ocrCacheFile(cacheDir, sourceSha256, p, dpi, lang, engineVer);
                  writeFileSync(cf, recovered, { mode: 384 });
                }
              } finally {
                for (const png of pngs) {
                  rmSync(join2(scratchDir, png), { force: true });
                }
              }
            }
          }
        }
        finalMetrics = analyzePdfPages(pages, opts.thresholds);
        const postOcrHardGarbledPages = finalMetrics.per_page.filter((p) => p.reasons.some((r) => HARD_GARBLE_REASONS.has(r))).map((p) => p.page);
        if (finalMetrics.document_triggered || postOcrHardGarbledPages.length > 0) {
          const affectedList = finalMetrics.flagged_pages.length > 0 ? finalMetrics.flagged_pages : postOcrHardGarbledPages;
          const affected = formatPageRanges(affectedList);
          const reasons = [
            ...finalMetrics.document_reasons,
            ...postOcrHardGarbledPages.length > 0 ? [`garbled_pages_${postOcrHardGarbledPages.join(",")}`] : []
          ];
          throw new DocumentConversionError("document_unreadable", `GSKILLS_BOOKS_GARBLE_AFTER_OCR: PDF output remained sparse or garbled after OCR (pages: ${affected || "all"}; reasons: ${reasons.join(", ")}).`, "Inspect scan quality or provide a cleaner source PDF.", "garble_after_ocr", {
            detail: {
              error_code: "GSKILLS_BOOKS_GARBLE_AFTER_OCR",
              affected_pages: finalMetrics.flagged_pages,
              metrics: finalMetrics
            }
          });
        }
      }
    }
    const { markdown, pageOffsets, chapters } = assemblePagesMarkdown(pages, ocrPagesApplied);
    let finalMarkdown = markdown;
    let truncated = false;
    let truncatedReason;
    let finalPageOffsets = pageOffsets;
    let finalChapters = chapters;
    if (Buffer.byteLength(finalMarkdown, "utf8") > limits.maxOutputBytes) {
      finalMarkdown = Buffer.from(finalMarkdown, "utf8").subarray(0, limits.maxOutputBytes).toString("utf8");
      truncated = true;
      truncatedReason = "max_output_bytes";
      const maxLen = finalMarkdown.length;
      finalPageOffsets = pageOffsets.filter((po) => po.startOffset < maxLen).map((po) => ({ ...po, endOffset: Math.min(po.endOffset, maxLen) }));
      finalChapters = chapters.filter((ch) => ch.startOffset < maxLen).map((ch) => ({ ...ch, endOffset: Math.min(ch.endOffset, maxLen) }));
    }
    const ocrPages = [...ocrPagesApplied].sort((a, b) => a - b);
    return {
      markdown: finalMarkdown,
      title,
      converterId: "gskills-pdf-ocr-override",
      convertedFrom: "pdf",
      ...truncated ? { truncated: true, truncatedReason } : {},
      pdfPages: pages.length,
      pdfTextLayer: ocrPages.length > 0 ? ocrPages.length === pages.length ? "ocr" : "mixed-ocr" : "text",
      chapters: finalChapters,
      pageOffsets: finalPageOffsets,
      ocrApplied: ocrPages.length > 0,
      ocrPages,
      normalizerVersion: NORMALIZER_VERSION,
      garbleMetrics: finalMetrics
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
var PdfOcrConverter = class {
  id = "gskills-pdf-ocr-override";
  priority = PRIORITY_OVERRIDE;
  options;
  constructor(options = {}) {
    this.options = options;
  }
  accepts(bytes, info, _limits) {
    const isPdf = info.detectedContainer === "pdf" || hasPdfMagic(bytes);
    if (!isPdf)
      return false;
    const probe = probeIngestionTools({
      env: this.options.env,
      policyDisabled: this.options.noOcr
    });
    return probe.text_ready;
  }
  convert(bytes, _info, limits = DEFAULT_CONVERSION_LIMITS) {
    return extractPdfWithOcr(bytes, this.options, limits);
  }
};

// dist/converters/registry.js
import { extname } from "node:path";
var OOXML_EXT_TO_FORMAT = {
  ".docx": "docx",
  ".xlsx": "xlsx",
  ".pptx": "pptx"
};
var OOXML_MIME_TO_FORMAT = {
  [MIME_DOCX]: "docx",
  [MIME_XLSX]: "xlsx",
  [MIME_PPTX]: "pptx"
};
function normalizeExtension(hint) {
  const raw = hint.extension ?? (hint.filename ? extname(hint.filename) : void 0);
  if (!raw)
    return void 0;
  const lower = raw.trim().toLowerCase();
  if (!lower)
    return void 0;
  return lower.startsWith(".") ? lower : `.${lower}`;
}
function sniffStreamInfo(bytes, hint = {}, limits = DEFAULT_CONVERSION_LIMITS) {
  const filename = hint.filename ? sanitizeOriginalFilename(hint.filename) : void 0;
  const extension = normalizeExtension({ ...hint, ...filename ? { filename } : {} });
  let mimetype = hint.mimetype?.trim().toLowerCase() || void 0;
  let detectedContainer = null;
  let binaryLabel = null;
  let ooxmlFormat = null;
  if (hasPdfMagic(bytes)) {
    detectedContainer = "pdf";
    binaryLabel = "PDF";
    mimetype = MIME_PDF;
    if (extension && extension !== ".pdf") {
      throw new DocumentConversionError("document_unsupported", `File extension "${extension}" disagrees with detected PDF magic bytes (spoofed extension).`, "Rename the file to match its actual .pdf content.", "spoofed_extension");
    }
  } else if (hasZipMagic(bytes)) {
    detectedContainer = "zip";
    const isEpub = detectEpubFromZip(bytes, limits);
    if (isEpub) {
      binaryLabel = "EPUB archive";
      ooxmlFormat = null;
      mimetype = MIME_EPUB;
      if (extension && extension !== ".epub" && extension !== ".zip") {
        throw new DocumentConversionError("document_unsupported", `File extension "${extension}" disagrees with detected EPUB magic bytes (spoofed extension).`, "Rename the file to match its actual .epub content.", extension === ".pdf" ? "zip_disguised_as_pdf" : "spoofed_extension");
      }
    } else {
      const scan = readZipSelective(bytes, { limits, include: () => false });
      ooxmlFormat = detectOoxmlFormatFromEntries(scan.allEntries);
      binaryLabel = ooxmlFormat ? `Office Open XML (${ooxmlFormat})` : "ZIP archive";
      if (extension === ".pdf") {
        throw new DocumentConversionError("document_unsupported", "ZIP archive disguised with .pdf extension is not supported.", "Provide an actual PDF file or rename the archive accurately.", "zip_disguised_as_pdf");
      }
      if (ooxmlFormat) {
        if (extension && OOXML_EXT_TO_FORMAT[extension] && OOXML_EXT_TO_FORMAT[extension] !== ooxmlFormat) {
          throw new DocumentConversionError("document_unsupported", `File extension "${extension}" disagrees with detected .${ooxmlFormat} Office archive.`, `Rename the file with the matching .${ooxmlFormat} extension.`, "spoofed_extension");
        }
        const expectedMime = Object.entries(OOXML_MIME_TO_FORMAT).find(([, f]) => f === ooxmlFormat)?.[0];
        if (expectedMime)
          mimetype = expectedMime;
      }
    }
  } else {
    const sampleLen = Math.min(bytes.length, 8192);
    for (let i = 0; i < sampleLen; i++) {
      if (bytes[i] === 0) {
        detectedContainer = "binary";
        binaryLabel = "Binary data";
        break;
      }
    }
  }
  return {
    ...filename ? { filename } : {},
    ...extension ? { extension } : {},
    ...mimetype ? { mimetype } : {},
    ...hint.charset ? { charset: hint.charset } : {},
    detectedContainer,
    binaryLabel,
    ooxmlFormat
  };
}
var PlainTextConverter = class {
  id = "gskills-plaintext-generic";
  priority = PRIORITY_GENERIC_FORMAT;
  accepts(_bytes, info, _limits) {
    if (info.detectedContainer === "pdf" || info.detectedContainer === "zip" || info.detectedContainer === "binary") {
      return false;
    }
    return true;
  }
  convert(bytes, info, limits = DEFAULT_CONVERSION_LIMITS) {
    if (bytes.length > limits.maxInputBytes) {
      throw new DocumentConversionError("document_limit_exceeded", `Text input size (${bytes.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`, "Split the document into smaller files.", "input_size_limit");
    }
    const raw = bytes.toString("utf8").replace(/^\uFEFF/, "");
    let markdown = neutralizeExtractedMarkdownBody(raw);
    let truncated = false;
    let truncatedReason;
    if (Buffer.byteLength(markdown, "utf8") > limits.maxOutputBytes) {
      markdown = Buffer.from(markdown, "utf8").subarray(0, limits.maxOutputBytes).toString("utf8");
      truncated = true;
      truncatedReason = "max_output_bytes";
    }
    const ext = info.extension === ".md" || info.extension === ".markdown" ? "markdown" : "text";
    const heading = markdown.match(/^#\s+(.+)$/m)?.[1]?.trim();
    return {
      markdown,
      ...heading ? { title: heading } : {},
      converterId: this.id,
      convertedFrom: ext,
      passthrough: true,
      ...truncated ? { truncated: true, truncatedReason } : {},
      ocrApplied: false,
      ocrPages: [],
      normalizerVersion: NORMALIZER_VERSION
    };
  }
};
var DocumentConverterRegistry = class {
  converters = [];
  seq = 0;
  register(converter) {
    this.converters.push({ converter, registrationOrder: this.seq++ });
    this.converters.sort((a, b) => {
      if (a.converter.priority !== b.converter.priority) {
        return a.converter.priority - b.converter.priority;
      }
      return a.registrationOrder - b.registrationOrder;
    });
    return this;
  }
  list() {
    return this.converters.map((r) => r.converter);
  }
  async convert(input, hint = {}, limitOverrides) {
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const limits = resolveConversionLimits(limitOverrides);
    if (bytes.length > limits.maxInputBytes) {
      throw new DocumentConversionError("document_limit_exceeded", `Document size (${bytes.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`, "Split the document or raise maxInputBytes for local CLI book ingestion.", "input_size_limit");
    }
    const info = sniffStreamInfo(bytes, hint, limits);
    for (const { converter } of this.converters) {
      let accepted = false;
      try {
        accepted = converter.accepts(bytes, info, limits);
      } catch {
        accepted = false;
      }
      if (!accepted)
        continue;
      const result = await converter.convert(bytes, info, limits);
      const safeMarkdown = neutralizeExtractedMarkdownBody(result.markdown);
      return {
        ...result,
        markdown: safeMarkdown
      };
    }
    throw new DocumentConversionError("document_unsupported", `No registered converter accepted ${info.filename ?? "document"} (container: ${info.detectedContainer ?? "none"}, mimetype: ${info.mimetype ?? "unknown"}).`, "Convert the file to EPUB, PDF, Markdown, or plain text.", "no_matching_converter");
  }
};
function createDefaultConverterRegistry(opts = {}) {
  return new DocumentConverterRegistry().register(new EpubConverter()).register(new PdfOcrConverter(opts.pdf)).register(new PlainTextConverter());
}
export {
  BOOK_CLI_CONVERSION_LIMITS,
  DEFAULT_CONVERSION_LIMITS,
  DEFAULT_GARBLE_THRESHOLDS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DocumentConversionError,
  DocumentConverterRegistry,
  EpubConverter,
  INGESTION_INSTALL_HINTS,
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
  PdfOcrConverter,
  PlainTextConverter,
  SERIALIZER_FRONTMATTER_HEADROOM_BYTES,
  analyzePdfPages,
  clearCapabilityProbeCache,
  crc32,
  createDefaultConverterRegistry,
  decodeHtmlEntities,
  dehyphenatePageText,
  detectEpubFromZip,
  detectOoxmlFormatFromEntries,
  extractPdfWithOcr,
  findExecutableOnPath,
  hasActiveStructuredFence,
  hasPdfMagic,
  hasZipMagic,
  isDocumentConversionError,
  neutralizeExtractedMarkdownBody,
  probeIngestionTools,
  readZipSelective,
  resolveConversionLimits,
  resolveOpfRelativePath,
  runBoundedSubprocess,
  sanitizeAndStripSafeDoctype,
  sanitizeOriginalFilename,
  sniffStreamInfo,
  tokenizeBoundedXhtml,
  validateZipEntryName,
  writeZipArchive,
  xhtmlToMarkdown
};
