import { posix } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

// Writer maxima for pure-Node OOXML packages (.xlsx, .pptx, .docx).
// Reader caps derive directly from these maxima so every valid file built by
// writeZip round-trips cleanly through readZip without false rejections.
export const WRITER_LIMITS = Object.freeze({
  maxEntries: 500,
  maxEntryBytes: 16 * 1024 * 1024,
  maxTotalUncompressedBytes: 96 * 1024 * 1024,
  maxXmlDepth: 64,
});

export const READER_LIMITS = Object.freeze({
  maxEntries: WRITER_LIMITS.maxEntries,
  maxEntryBytes: WRITER_LIMITS.maxEntryBytes,
  maxTotalUncompressedBytes: WRITER_LIMITS.maxTotalUncompressedBytes,
  maxRatio: 100,
  // Only enforce the compression-ratio cap on entries strictly larger than 1 MiB
  // so small/medium repetitive OOXML sheets (which often compress >100:1) pass.
  ratioMinEntryBytes: 1024 * 1024,
  maxXmlDepth: WRITER_LIMITS.maxXmlDepth,
});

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
const ILLEGAL_XML_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;
const FORBIDDEN_XML_DECL = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
const XML_NAME_RE = /^[A-Za-z_:][A-Za-z0-9._:-]*$/;
const ALLOWED_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);

export class OoxmlZipError extends Error {
  constructor(code, message, context = {}) {
    super(message);
    this.name = "OoxmlZipError";
    this.code = code;
    this.context = context;
  }
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(buf) {
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(String(buf), "utf8");
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Strict ZIP/OOXML member name check: rejects path traversal, absolute paths,
// drive prefixes, backslashes, NUL/control characters, and empty segments.
export function validateEntryName(name) {
  if (typeof name !== "string" || !name.length) {
    throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name must be a non-empty string.", { entry: String(name) });
  }
  if (name.length > 4096) {
    throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name is too long.", { length: name.length });
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name contains control characters.", { entry: name.replace(/[\x00-\x1f\x7f]/g, "?") });
  }
  if (name.includes("\\")) {
    throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name must not contain backslashes.", { entry: name });
  }
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) {
    throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name must be relative.", { entry: name });
  }
  if (name.endsWith("/")) {
    throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name must refer to a file, not a directory.", { entry: name });
  }
  const segs = name.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") {
      throw new OoxmlZipError("ZIP_PATH_TRAVERSAL", "Archive entry name contains an unsafe path segment.", { entry: name });
    }
  }
  return name;
}

function mergeLimits(base, overrides) {
  return overrides ? { ...base, ...overrides } : base;
}

// Builds a deterministic OOXML-compatible ZIP archive (method 8 DEFLATE or 0 STORE).
export function writeZip(entries, { limits, compress = "auto" } = {}) {
  const lim = mergeLimits(WRITER_LIMITS, limits);
  const items = entries instanceof Map ? [...entries.entries()] : [...entries];
  if (items.length > lim.maxEntries) {
    throw new OoxmlZipError("ZIP_LIMIT_ENTRIES", "Archive exceeds maxEntries (" + lim.maxEntries + ").", { count: items.length, maxEntries: lim.maxEntries });
  }

  const seenExact = new Set();
  const seenFolded = new Set();
  const locals = [];
  const central = [];
  let offset = 0;
  let totalUncompressed = 0;

  for (const item of items) {
    let name;
    let rawData;
    let entryCompress;
    if (Array.isArray(item)) {
      [name, rawData] = item;
    } else if (item && typeof item === "object") {
      name = item.name;
      rawData = item.data;
      entryCompress = item.compress;
    } else {
      throw new OoxmlZipError("ZIP_INVALID", "Each ZIP entry must be [name, data] or { name, data }.");
    }

    validateEntryName(name);
    const lower = name.toLowerCase();
    if (seenExact.has(name) || seenFolded.has(lower)) {
      throw new OoxmlZipError("ZIP_DUPLICATE_ENTRY", "Duplicate archive entry name: " + name, { entry: name });
    }
    seenExact.add(name);
    seenFolded.add(lower);

    const data = Buffer.isBuffer(rawData)
      ? rawData
      : (rawData instanceof Uint8Array ? Buffer.from(rawData) : Buffer.from(String(rawData ?? ""), "utf8"));

    if (data.length > lim.maxEntryBytes) {
      throw new OoxmlZipError("ZIP_LIMIT_ENTRY_BYTES", "Archive entry exceeds maxEntryBytes (" + lim.maxEntryBytes + "): " + name, { entry: name, bytes: data.length, maxEntryBytes: lim.maxEntryBytes });
    }
    totalUncompressed += data.length;
    if (totalUncompressed > lim.maxTotalUncompressedBytes) {
      throw new OoxmlZipError("ZIP_LIMIT_TOTAL_BYTES", "Archive exceeds maxTotalUncompressedBytes (" + lim.maxTotalUncompressedBytes + ").", { totalBytes: totalUncompressed, maxTotalUncompressedBytes: lim.maxTotalUncompressedBytes });
    }

    const useDeflate = entryCompress !== undefined
      ? Boolean(entryCompress)
      : (compress === "auto" ? !PRECOMPRESSED_EXT.test(name) : Boolean(compress));

    let method = METHOD_STORE;
    let packed = data;
    if (useDeflate && data.length > 0) {
      const deflated = deflateRawSync(data);
      if (deflated.length < data.length && (data.length <= READER_LIMITS.ratioMinEntryBytes || data.length <= deflated.length * READER_LIMITS.maxRatio)) {
        method = METHOD_DEFLATE;
        packed = deflated;
      }
    }

    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);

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
    if (offset > 0xfffffffe) {
      throw new OoxmlZipError("ZIP_INVALID", "Archive exceeds standard 32-bit ZIP offset limit.");
    }
  }

  const cdSize = central.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...central, eocd]);
}

function findEocd(buf) {
  if (buf.length < 22) {
    throw new OoxmlZipError("ZIP_INVALID", "Buffer is too small to be a valid ZIP archive.", { bytes: buf.length });
  }
  const minPos = Math.max(0, buf.length - 22 - MAX_COMMENT_BYTES);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) return pos;
    }
  }
  throw new OoxmlZipError("ZIP_INVALID", "End-of-central-directory signature not found.");
}

function readZip64Safe(buf, offset, label) {
  const v = buf.readBigUInt64LE(offset);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "ZIP64 " + label + " exceeds safe integer bounds.", { label });
  }
  return Number(v);
}

function parseZip64Extra(extra, needUncomp, needComp, needOffset) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extra.length) break;
    if (id === ZIP64_EXTRA_ID) {
      let cur = pos;
      const out = {};
      if (needUncomp && cur + 8 <= pos + size) { out.uncomp = readZip64Safe(extra, cur, "uncompressed size"); cur += 8; }
      if (needComp && cur + 8 <= pos + size) { out.comp = readZip64Safe(extra, cur, "compressed size"); cur += 8; }
      if (needOffset && cur + 8 <= pos + size) { out.offset = readZip64Safe(extra, cur, "local header offset"); }
      return out;
    }
    pos += size;
  }
  return {};
}

// Bounded OOXML ZIP reader: handles STORE/DEFLATE, ZIP64 headers, selective
// entry inflation via optional include(entryName), and data descriptors (bit 3),
// rejecting traversal/duplicates/zip-bombs/CRC mismatches.
export function readZip(input, { limits, validateXml = false, include = null } = {}) {
  const buf = Buffer.isBuffer(input) ? input : (input instanceof Uint8Array ? Buffer.from(input) : null);
  if (!buf) throw new OoxmlZipError("ZIP_INVALID", "readZip requires a Buffer or Uint8Array.");
  const lim = mergeLimits(READER_LIMITS, limits);

  const eocdPos = findEocd(buf);
  let diskNum = buf.readUInt16LE(eocdPos + 4);
  let cdDisk = buf.readUInt16LE(eocdPos + 6);
  let diskEntries = buf.readUInt16LE(eocdPos + 8);
  let totalEntries = buf.readUInt16LE(eocdPos + 10);
  let cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  let isZip64 = false;

  const needsZip64 = totalEntries === 0xffff || diskEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || diskNum === 0xffff || cdDisk === 0xffff;
  const locPos = eocdPos - 20;
  if (needsZip64 || (locPos >= 0 && buf.readUInt32LE(locPos) === ZIP64_EOCD_LOCATOR_SIG)) {
    isZip64 = true;
    if (locPos < 0 || buf.readUInt32LE(locPos) !== ZIP64_EOCD_LOCATOR_SIG) {
      throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "ZIP64 archive is missing a valid ZIP64 EOCD locator.");
    }
    const z64Disk = buf.readUInt32LE(locPos + 4);
    const z64Off = readZip64Safe(buf, locPos + 8, "EOCD offset");
    const totalDisks = buf.readUInt32LE(locPos + 16);
    if (z64Disk !== 0 || totalDisks > 1) {
      throw new OoxmlZipError("ZIP_INVALID", "Multi-disk ZIP64 archives are not supported.");
    }
    if (z64Off + 56 > locPos || buf.readUInt32LE(z64Off) !== ZIP64_EOCD_SIG) {
      throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "ZIP64 EOCD record is invalid or truncated.");
    }
    diskNum = buf.readUInt32LE(z64Off + 16);
    cdDisk = buf.readUInt32LE(z64Off + 20);
    diskEntries = readZip64Safe(buf, z64Off + 24, "disk entries");
    totalEntries = readZip64Safe(buf, z64Off + 32, "total entries");
    cdSize = readZip64Safe(buf, z64Off + 40, "central directory size");
    cdOffset = readZip64Safe(buf, z64Off + 48, "central directory offset");
  }

  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new OoxmlZipError("ZIP_INVALID", "Multi-disk ZIP archives are not supported.");
  }
  const cdBound = isZip64 ? locPos : eocdPos;
  if (cdOffset + cdSize > cdBound) {
    throw new OoxmlZipError("ZIP_INVALID", "Central directory bounds exceed archive size.", { cdOffset, cdSize, eocdPos });
  }
  if (totalEntries > lim.maxEntries) {
    throw new OoxmlZipError("ZIP_LIMIT_ENTRIES", "Archive entry count exceeds maxEntries (" + lim.maxEntries + ").", { count: totalEntries, maxEntries: lim.maxEntries });
  }

  const entries = new Map();
  const names = [];
  const seenFolded = new Set();
  let totalBytes = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== CD_SIG) {
      throw new OoxmlZipError("ZIP_INVALID", "Corrupt central directory entry at index " + i + ".", { index: i });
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
      throw new OoxmlZipError("ZIP_INVALID", "Central directory entry exceeds central directory bounds.", { index: i });
    }

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const extraBuf = buf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
    pos = headerEnd;

    if (cdUncompSize === 0xffffffff || cdCompSize === 0xffffffff || lfhOffset === 0xffffffff) {
      const z64 = parseZip64Extra(extraBuf, cdUncompSize === 0xffffffff, cdCompSize === 0xffffffff, lfhOffset === 0xffffffff);
      if (cdUncompSize === 0xffffffff) {
        if (z64.uncomp === undefined) throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "Missing ZIP64 uncompressed size for entry: " + name, { entry: name });
        cdUncompSize = z64.uncomp;
      }
      if (cdCompSize === 0xffffffff) {
        if (z64.comp === undefined) throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "Missing ZIP64 compressed size for entry: " + name, { entry: name });
        cdCompSize = z64.comp;
      }
      if (lfhOffset === 0xffffffff) {
        if (z64.offset === undefined) throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "Missing ZIP64 offset for entry: " + name, { entry: name });
        lfhOffset = z64.offset;
      }
    }

    // Skip explicit directory entries safely (zero-byte entries ending in '/'),
    // while still checking their path segments for traversal.
    if (name.endsWith("/") && cdUncompSize === 0 && cdCompSize === 0) {
      const stripped = name.slice(0, -1);
      if (stripped) validateEntryName(stripped);
      continue;
    }

    validateEntryName(name);
    const lower = name.toLowerCase();
    if (entries.has(name) || seenFolded.has(lower)) {
      throw new OoxmlZipError("ZIP_DUPLICATE_ENTRY", "Duplicate archive entry name: " + name, { entry: name });
    }
    seenFolded.add(lower);

    if (typeof include === "function" && !include(name)) {
      continue;
    }

    if (flags & FLAG_ENCRYPTED) {
      throw new OoxmlZipError("ZIP_ENCRYPTED", "Encrypted ZIP entries are not supported: " + name, { entry: name });
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      throw new OoxmlZipError("ZIP_UNSUPPORTED_METHOD", "Unsupported ZIP compression method (" + method + ") for " + name, { entry: name, method });
    }
    if (cdUncompSize > lim.maxEntryBytes) {
      throw new OoxmlZipError("ZIP_LIMIT_ENTRY_BYTES", "Archive entry exceeds maxEntryBytes (" + lim.maxEntryBytes + "): " + name, { entry: name, bytes: cdUncompSize, maxEntryBytes: lim.maxEntryBytes });
    }
    if (totalBytes + cdUncompSize > lim.maxTotalUncompressedBytes) {
      throw new OoxmlZipError("ZIP_LIMIT_TOTAL_BYTES", "Archive exceeds maxTotalUncompressedBytes (" + lim.maxTotalUncompressedBytes + ").", { entry: name, maxTotalUncompressedBytes: lim.maxTotalUncompressedBytes });
    }
    if (cdUncompSize > lim.ratioMinEntryBytes && (cdCompSize === 0 || (cdUncompSize / cdCompSize) > lim.maxRatio)) {
      throw new OoxmlZipError("ZIP_BOMB_RATIO", "Entry compression ratio exceeds " + lim.maxRatio + ":1 for entry > " + lim.ratioMinEntryBytes + " bytes: " + name, {
        entry: name,
        compressedBytes: cdCompSize,
        uncompressedBytes: cdUncompSize,
        maxRatio: lim.maxRatio,
      });
    }

    if (lfhOffset + 30 > cdOffset || buf.readUInt32LE(lfhOffset) !== LFH_SIG) {
      throw new OoxmlZipError("ZIP_INVALID", "Invalid local file header for entry: " + name, { entry: name });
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
      throw new OoxmlZipError("ZIP_INVALID", "Local file data bounds exceed archive layout for entry: " + name, { entry: name });
    }
    const lfhName = buf.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen).toString("utf8");
    if (lfhName !== name || lfhMethod !== method) {
      throw new OoxmlZipError("ZIP_LFH_MISMATCH", "Local file header does not match central directory for entry: " + name, { entry: name });
    }
    const hasDataDesc = Boolean((flags & FLAG_DATA_DESC) || (lfhFlags & FLAG_DATA_DESC));
    if (!hasDataDesc && (lfhCompSize === 0xffffffff || lfhUncompSize === 0xffffffff)) {
      const lfhExtraBuf = buf.subarray(lfhOffset + 30 + lfhNameLen, dataStart);
      const lfhZ64 = parseZip64Extra(lfhExtraBuf, lfhUncompSize === 0xffffffff, lfhCompSize === 0xffffffff, false);
      if (lfhUncompSize === 0xffffffff) {
        if (lfhZ64.uncomp === undefined) throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "Missing ZIP64 local uncompressed size for entry: " + name, { entry: name });
        lfhUncompSize = lfhZ64.uncomp;
      }
      if (lfhCompSize === 0xffffffff) {
        if (lfhZ64.comp === undefined) throw new OoxmlZipError("ZIP_LIMIT_ZIP64", "Missing ZIP64 local compressed size for entry: " + name, { entry: name });
        lfhCompSize = lfhZ64.comp;
      }
    }
    if (!hasDataDesc && (lfhCrc !== cdCrc || lfhCompSize !== cdCompSize || lfhUncompSize !== cdUncompSize)) {
      throw new OoxmlZipError("ZIP_LFH_MISMATCH", "Local file header sizes/CRC disagree with central directory for entry: " + name, { entry: name });
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    const remainingBudget = lim.maxTotalUncompressedBytes - totalBytes;
    const hardCap = Math.min(lim.maxEntryBytes, remainingBudget);
    let data;
    if (method === METHOD_STORE) {
      if (cdCompSize !== cdUncompSize) {
        throw new OoxmlZipError("ZIP_SIZE_MISMATCH", "STORE entry compressed and uncompressed sizes differ: " + name, { entry: name });
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: hardCap });
      } catch (err) {
        if (err?.code === "ERR_BUFFER_TOO_LARGE" || /Cannot create a Buffer larger|maxOutputLength/i.test(String(err?.message))) {
          const isEntryCap = hardCap === lim.maxEntryBytes && lim.maxEntryBytes <= remainingBudget;
          throw new OoxmlZipError(
            isEntryCap ? "ZIP_LIMIT_ENTRY_BYTES" : "ZIP_LIMIT_TOTAL_BYTES",
            "Inflated entry exceeded byte limit (" + hardCap + "): " + name,
            { entry: name, limit: hardCap }
          );
        }
        throw new OoxmlZipError("ZIP_INVALID", "Failed to inflate entry " + name + ": " + (err?.message || "corrupt stream"), { entry: name });
      }
    }

    if (data.length !== cdUncompSize) {
      throw new OoxmlZipError("ZIP_SIZE_MISMATCH", "Inflated size disagrees with central directory for entry: " + name, { entry: name, expected: cdUncompSize, actual: data.length });
    }
    if (data.length > lim.ratioMinEntryBytes && (cdCompSize === 0 || (data.length / cdCompSize) > lim.maxRatio)) {
      throw new OoxmlZipError("ZIP_BOMB_RATIO", "Entry compression ratio exceeds " + lim.maxRatio + ":1 for entry > " + lim.ratioMinEntryBytes + " bytes: " + name, {
        entry: name,
        compressedBytes: cdCompSize,
        uncompressedBytes: data.length,
        maxRatio: lim.maxRatio,
      });
    }
    const actualCrc = crc32(data);
    if (actualCrc !== cdCrc) {
      throw new OoxmlZipError("ZIP_CRC_MISMATCH", "CRC-32 mismatch for archive entry: " + name, { entry: name, expected: cdCrc, actual: actualCrc });
    }

    totalBytes += data.length;
    if (totalBytes > lim.maxTotalUncompressedBytes) {
      throw new OoxmlZipError("ZIP_LIMIT_TOTAL_BYTES", "Archive exceeds maxTotalUncompressedBytes (" + lim.maxTotalUncompressedBytes + ").", { totalBytes, maxTotalUncompressedBytes: lim.maxTotalUncompressedBytes });
    }

    if (validateXml && /\.(?:xml|rels)$/i.test(name)) {
      assertSafeXml(decodeXml(data, name), { maxDepth: lim.maxXmlDepth, entryName: name });
    }

    entries.set(name, data);
    names.push(name);
  }

  if (pos !== cdEnd) throw new OoxmlZipError("ZIP_INVALID", "Entry count does not match the central directory size.");
  return { entries, names, totalBytes };
}

export function decodeXml(bytes, name) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le"
    : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new OoxmlZipError("XML_MALFORMED", "Invalid XML byte encoding.", { entry: name });
  }
}

// XML utilities for building and strictly validating OOXML parts (.xlsx, .pptx).
export function escapeXml(value) {
  return String(value ?? "")
    .replace(ILLEGAL_XML_CHARS, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function unescapeXml(text) {
  return String(text ?? "").replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ref) => {
    if (ref === "amp") return "&";
    if (ref === "lt") return "<";
    if (ref === "gt") return ">";
    if (ref === "quot") return '"';
    if (ref === "apos") return "'";
    const cp = ref.startsWith("#x") || ref.startsWith("#X")
      ? parseInt(ref.slice(2), 16)
      : parseInt(ref.slice(1), 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return "";
    try { return String.fromCodePoint(cp); } catch { return ""; }
  });
}

export function xmlTag(name, attrs = null, children = null) {
  if (!XML_NAME_RE.test(String(name))) {
    throw new OoxmlZipError("XML_MALFORMED", "Invalid XML element name: " + name, { name });
  }
  let attrStr = "";
  if (attrs && typeof attrs === "object") {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      if (!XML_NAME_RE.test(k)) {
        throw new OoxmlZipError("XML_MALFORMED", "Invalid XML attribute name: " + k, { name: k });
      }
      attrStr += " " + k + '="' + escapeXml(v) + '"';
    }
  }
  if (children === null || children === undefined) return "<" + name + attrStr + "/>";
  const body = Array.isArray(children) ? children.join("") : String(children);
  return "<" + name + attrStr + ">" + body + "</" + name + ">";
}

function validateEntitiesInText(segment, entryName) {
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] !== "&") continue;
    const semi = segment.indexOf(";", i + 1);
    if (semi < 0) {
      throw new OoxmlZipError("XML_MALFORMED", "Unterminated XML entity reference.", { entry: entryName });
    }
    const ref = segment.slice(i + 1, semi);
    if (ALLOWED_ENTITIES.has(ref)) {
      i = semi;
      continue;
    }
    if (/^#\d+$/.test(ref) || /^#x[0-9a-fA-F]+$/.test(ref)) {
      const cp = ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      const validChar = cp === 0x9 || cp === 0xa || cp === 0xd
        || (cp >= 0x20 && cp <= 0xd7ff)
        || (cp >= 0xe000 && cp <= 0xfffd)
        || (cp >= 0x10000 && cp <= 0x10ffff);
      if (!validChar) {
        throw new OoxmlZipError("XML_MALFORMED", "Invalid numeric character reference in XML.", { entry: entryName });
      }
      i = semi;
      continue;
    }
    throw new OoxmlZipError("XML_ENTITY_FORBIDDEN", "Custom XML entity reference is forbidden: &" + ref + ";", { entry: entryName, entity: ref });
  }
}

export function parseXmlAttrs(rawAttrs, entryName) {
  const attrs = Object.create(null);
  let i = 0;
  const n = rawAttrs.length;
  while (i < n) {
    while (i < n && /\s/.test(rawAttrs[i])) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=]/.test(rawAttrs[i])) i++;
    const key = rawAttrs.slice(nameStart, i);
    if (!XML_NAME_RE.test(key)) {
      throw new OoxmlZipError("XML_MALFORMED", "Invalid attribute name in XML: " + key, { entry: entryName });
    }
    if (Object.hasOwn(attrs, key)) {
      throw new OoxmlZipError("XML_MALFORMED", "Duplicate attribute in XML element: " + key, { entry: entryName });
    }
    while (i < n && /\s/.test(rawAttrs[i])) i++;
    if (rawAttrs[i] !== "=") {
      throw new OoxmlZipError("XML_MALFORMED", "Expected '=' after attribute name: " + key, { entry: entryName });
    }
    i++;
    while (i < n && /\s/.test(rawAttrs[i])) i++;
    const quote = rawAttrs[i];
    if (quote !== '"' && quote !== "'") {
      throw new OoxmlZipError("XML_MALFORMED", "Attribute value must be quoted: " + key, { entry: entryName });
    }
    i++;
    const valStart = i;
    while (i < n && rawAttrs[i] !== quote) {
      if (rawAttrs[i] === "<") {
        throw new OoxmlZipError("XML_MALFORMED", "Unescaped '<' inside attribute value: " + key, { entry: entryName });
      }
      i++;
    }
    if (i >= n) {
      throw new OoxmlZipError("XML_MALFORMED", "Unterminated attribute value: " + key, { entry: entryName });
    }
    const rawVal = rawAttrs.slice(valStart, i);
    validateEntitiesInText(rawVal, entryName);
    attrs[key] = unescapeXml(rawVal);
    i++;
    if (i < n && !/\s/.test(rawAttrs[i])) {
      throw new OoxmlZipError("XML_MALFORMED", "Expected whitespace between XML attributes.", { entry: entryName });
    }
  }
  return attrs;
}

// Strict XML safety & structure check: forbids DOCTYPE/ENTITY (XXE), custom
// entities, malformed tags, illegal XML chars, and nesting deeper than maxDepth.
export function assertSafeXml(xmlText, { maxDepth = READER_LIMITS.maxXmlDepth, entryName = "", onElement } = {}) {
  let s = String(xmlText ?? "");
  if (s.startsWith("\ufeff")) s = s.slice(1);
  if (ILLEGAL_XML_CHARS.test(s)) {
    ILLEGAL_XML_CHARS.lastIndex = 0;
    throw new OoxmlZipError("XML_MALFORMED", "XML contains illegal control characters.", { entry: entryName });
  }
  ILLEGAL_XML_CHARS.lastIndex = 0;

  const stack = [];
  let rootCount = 0;
  let maxSeenDepth = 0;
  let i = 0;
  const n = s.length;

  while (i < n) {
    const lt = s.indexOf("<", i);
    if (lt < 0) {
      const tail = s.slice(i);
      if (stack.length === 0) {
        if (tail.trim()) throw new OoxmlZipError("XML_MALFORMED", "Unexpected character data outside XML root element.", { entry: entryName });
      } else {
        if (tail.includes("]]>")) throw new OoxmlZipError("XML_MALFORMED", "Unexpected ']]>' in XML text.", { entry: entryName });
        validateEntitiesInText(tail, entryName);
      }
      break;
    }

    if (lt > i) {
      const text = s.slice(i, lt);
      if (stack.length === 0) {
        if (text.trim()) throw new OoxmlZipError("XML_MALFORMED", "Unexpected character data outside XML root element.", { entry: entryName });
      } else {
        if (text.includes("]]>")) throw new OoxmlZipError("XML_MALFORMED", "Unexpected ']]>' in XML text.", { entry: entryName });
        validateEntitiesInText(text, entryName);
      }
    }

    if (s.startsWith("<!--", lt)) {
      const end = s.indexOf("-->", lt + 4);
      if (end < 0) throw new OoxmlZipError("XML_MALFORMED", "Unterminated XML comment.", { entry: entryName });
      const inner = s.slice(lt + 4, end);
      if (inner.includes("--") || inner.endsWith("-")) {
        throw new OoxmlZipError("XML_MALFORMED", "Invalid '--' sequence inside XML comment.", { entry: entryName });
      }
      i = end + 3;
      continue;
    }

    if (s.startsWith("<![CDATA[", lt)) {
      if (stack.length === 0) throw new OoxmlZipError("XML_MALFORMED", "CDATA section outside root element.", { entry: entryName });
      const end = s.indexOf("]]>", lt + 9);
      if (end < 0) throw new OoxmlZipError("XML_MALFORMED", "Unterminated CDATA section.", { entry: entryName });
      i = end + 3;
      continue;
    }

    if (s.startsWith("<?", lt)) {
      const end = s.indexOf("?>", lt + 2);
      if (end < 0) throw new OoxmlZipError("XML_MALFORMED", "Unterminated XML processing instruction.", { entry: entryName });
      i = end + 2;
      continue;
    }

    if (s.startsWith("<!", lt)) {
      const head = s.slice(lt, lt + 32);
      if (FORBIDDEN_XML_DECL.test(head)) {
        throw new OoxmlZipError("XML_XXE_FORBIDDEN", "XML DTD/ENTITY declarations are forbidden for XXE safety.", { entry: entryName });
      }
      throw new OoxmlZipError("XML_MALFORMED", "Unsupported XML declaration.", { entry: entryName });
    }

    // Find tag end '>' respecting quoted attribute values.
    let j = lt + 1;
    let quote = null;
    while (j < n) {
      const ch = s[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      } else if (ch === "<") {
        throw new OoxmlZipError("XML_MALFORMED", "Unexpected '<' inside XML tag.", { entry: entryName });
      }
      j++;
    }
    if (j >= n || quote) {
      throw new OoxmlZipError("XML_MALFORMED", "Unterminated XML tag.", { entry: entryName });
    }

    const inner = s.slice(lt + 1, j);
    if (inner.startsWith("/")) {
      const closeName = inner.slice(1).trim();
      if (!XML_NAME_RE.test(closeName)) {
        throw new OoxmlZipError("XML_MALFORMED", "Invalid XML closing tag: </" + closeName + ">", { entry: entryName });
      }
      const expected = stack.pop();
      if (expected !== closeName) {
        throw new OoxmlZipError("XML_MALFORMED", "Mismatched XML closing tag: expected </" + (expected || "none") + ">, got </" + closeName + ">.", { entry: entryName });
      }
    } else {
      const selfClosing = inner.endsWith("/");
      const body = selfClosing ? inner.slice(0, -1) : inner;
      const m = /^([A-Za-z_:][A-Za-z0-9._:-]*)([\s\S]*)$/.exec(body);
      if (!m) {
        throw new OoxmlZipError("XML_MALFORMED", "Invalid XML opening tag.", { entry: entryName });
      }
      const tagName = m[1];
      const rest = m[2];
      if (rest && !/^\s/.test(rest)) {
        throw new OoxmlZipError("XML_MALFORMED", "Expected whitespace after tag name: " + tagName, { entry: entryName });
      }
      const attrs = rest.trim() ? parseXmlAttrs(rest, entryName) : {};
      if (onElement) onElement(tagName, attrs);

      if (stack.length === 0) {
        rootCount++;
        if (rootCount > 1) {
          throw new OoxmlZipError("XML_MALFORMED", "XML document must have a single root element.", { entry: entryName });
        }
      }
      const depth = stack.length + 1;
      if (depth > maxDepth) {
        throw new OoxmlZipError("XML_DEPTH_EXCEEDED", "XML nesting depth exceeds maxXmlDepth (" + maxDepth + ").", { entry: entryName, depth, maxDepth });
      }
      if (depth > maxSeenDepth) maxSeenDepth = depth;
      if (!selfClosing) stack.push(tagName);
    }

    i = j + 1;
  }

  if (rootCount !== 1 || stack.length !== 0) {
    throw new OoxmlZipError("XML_MALFORMED", stack.length ? "Unclosed XML tag: <" + stack.at(-1) + ">." : "XML document has no root element.", { entry: entryName });
  }
  return { ok: true, maxDepth: maxSeenDepth };
}

function ownerBaseDirForRels(relsPath) {
  const lower = relsPath.toLowerCase();
  if (lower === "_rels/.rels") return "";
  const idx = lower.lastIndexOf("/_rels/");
  if (idx < 0) return "";
  return relsPath.slice(0, idx);
}

function getAttrByLocalName(attrs, want) {
  if (Object.hasOwn(attrs, want)) return attrs[want];
  for (const [k, v] of Object.entries(attrs)) {
    const colon = k.indexOf(":");
    if (colon > 0 && k.slice(colon + 1) === want) return v;
  }
  return undefined;
}

// Validates OOXML package structure: required parts, XML safety on every .xml/.rels,
// and relationship target integrity (plus external-link detection/refusal).
export function validateOoxmlPackage(archive, {
  requiredEntries = ["[Content_Types].xml", "_rels/.rels"],
  allowExternalRels = false,
  maxXmlDepth = READER_LIMITS.maxXmlDepth,
} = {}) {
  const entries = archive instanceof Map ? archive : archive?.entries;
  if (!(entries instanceof Map)) {
    throw new OoxmlZipError("ZIP_INVALID", "validateOoxmlPackage requires a readZip result or Map.");
  }

  for (const req of requiredEntries) {
    if (!entries.has(req)) {
      throw new OoxmlZipError("OOXML_MISSING_PART", "Required OOXML part is missing: " + req, { entry: req });
    }
  }

  const entriesLower = new Map();
  for (const name of entries.keys()) {
    const lower = name.toLowerCase();
    if (entriesLower.has(lower)) {
      throw new OoxmlZipError("ZIP_DUPLICATE_ENTRY", "Case-colliding OOXML part entry: " + name, { entry: name });
    }
    entriesLower.set(lower, name);
  }

  const externalRels = [];
  let xmlCount = 0;

  for (const [name, data] of entries.entries()) {
    if (!/\.(?:xml|rels)$/i.test(name)) continue;
    xmlCount++;
    const text = decodeXml(data, name);
    const isRels = /\.rels$/i.test(name);
    const relElements = isRels ? [] : null;
    assertSafeXml(text, {
      maxDepth: maxXmlDepth,
      entryName: name,
      onElement: relElements ? (tagName, attrs) => relElements.push({ tagName, attrs }) : undefined,
    });

    if (isRels) {
      const baseDir = ownerBaseDirForRels(name);
      for (const { tagName, attrs } of relElements) {
        const localName = tagName.includes(":") ? tagName.slice(tagName.indexOf(":") + 1) : tagName;
        const target = getAttrByLocalName(attrs, "Target")?.trim();
        const targetMode = getAttrByLocalName(attrs, "TargetMode");
        if (localName === "Relationship" && !target?.trim()) {
          throw new OoxmlZipError("OOXML_BROKEN_REL", "Relationship needs a non-empty Target.", { entry: name });
        }
        if (localName !== "Relationship" && target === undefined && targetMode === undefined) continue;
        const mode = String(targetMode || "").trim().toLowerCase();
        if (mode === "external" || (target && /^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(target))) {
          externalRels.push({
            rels: name,
            id: getAttrByLocalName(attrs, "Id") || "",
            type: getAttrByLocalName(attrs, "Type") || "",
            target: target || "",
          });
          if (!allowExternalRels) {
            throw new OoxmlZipError("OOXML_EXTERNAL_REL", "External relationship target is forbidden: " + (target || "(external)"), { entry: name, target: target || "" });
          }
          continue;
        }
        if (!target) continue;
        const stripped = target.split("#")[0];
        if (!stripped) continue;
        const segments = stripped.split("/").map((part) => {
          let decoded;
          try { decoded = decodeURIComponent(part); } catch {}
          if (decoded === undefined || /[/\\\x00-\x1f\x7f]/.test(decoded)
              || (decoded !== part && (decoded === "." || decoded === ".."))) {
            throw new OoxmlZipError("OOXML_BROKEN_REL", "Invalid encoded relationship path.", { entry: name });
          }
          return decoded;
        });
        const path = segments.join("/");
        const resolved = path.startsWith("/")
          ? posix.normalize(path.slice(1))
          : posix.normalize(baseDir ? baseDir + "/" + path : path);
        if (resolved === ".." || resolved.startsWith("../") || (!entries.has(resolved) && !entriesLower.has(resolved.toLowerCase()))) {
          throw new OoxmlZipError("OOXML_BROKEN_REL", "Relationship target does not resolve to a package entry: " + target, { entry: name, target, resolved });
        }
      }
    }
  }

  return { ok: true, xmlCount, entryCount: entries.size, externalRels };
}
