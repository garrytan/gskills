// packages/core/src/resolver/fsutil.ts
import { closeSync as closeSync2, constants, fstatSync as fstatSync2, fsyncSync as fsyncSync2, lstatSync, mkdirSync, openSync as openSync2, readSync, renameSync, statSync as statSync2, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

// packages/core/src/util/fs-durable.ts
import { closeSync, fstatSync, fsyncSync, openSync, statSync } from "node:fs";
var WIN32_NO_DIRECTORY_FLUSH = new Set(["EISDIR", "EPERM", "EINVAL", "ENOTSUP"]);
var errorCode = (error) => error?.code ?? "";
function flushDirectory(path, options = {}) {
  let fd;
  try {
    fd = openSync(path, "r");
    if (!fstatSync(fd).isDirectory()) {
      throw Object.assign(new Error(`ENOTDIR: not a directory, fsync '${path}'`), { code: "ENOTDIR", syscall: "fsync", path });
    }
    fsyncSync(fd);
  } catch (error) {
    if (options.bestEffort)
      return;
    if (process.platform === "win32" && WIN32_NO_DIRECTORY_FLUSH.has(errorCode(error)))
      return;
    throw error;
  } finally {
    if (fd !== undefined)
      closeSync(fd);
  }
}

// packages/core/src/resolver/fsutil.ts
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 448 });
}
function writeFileDurable(path, data, mode = 384) {
  replaceFile(path, data, mode, true);
}
function writeFileAtomic(path, data, mode = 384) {
  replaceFile(path, data, mode, false);
}
function replaceFile(path, data, mode, sync) {
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.tmp-${randomBytes(6).toString("hex")}`);
  const fd = openSync2(tmp, "wx", mode);
  try {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    let off = 0;
    while (off < buf.length)
      off += writeSync(fd, buf, off, buf.length - off);
    if (sync)
      fsyncSync2(fd);
  } catch (e) {
    closeSync2(fd);
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  closeSync2(fd);
  try {
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  if (sync)
    flushDirectory(dir, { bestEffort: true });
}
function readHead(path, max) {
  const fd = openSync2(path, "r");
  try {
    const size = fstatSync2(fd).size;
    const n = Math.min(size, max);
    const bytes = Buffer.alloc(n);
    let off = 0;
    while (off < n) {
      const r = readSync(fd, bytes, off, n - off, off);
      if (r === 0)
        break;
      off += r;
    }
    return { bytes: off === n ? bytes : bytes.subarray(0, off), size };
  } finally {
    closeSync2(fd);
  }
}
function readHeadRegular(path, max, expected) {
  const fd = openSync2(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync2(fd);
    if (!st.isFile())
      return null;
    if (expected) {
      if (st.dev !== expected.dev || st.ino !== expected.ino)
        return null;
    } else {
      const cur = lstatSync(path);
      if (!cur.isFile() || cur.dev !== st.dev || cur.ino !== st.ino)
        return null;
    }
    const n = Math.min(st.size, max);
    const bytes = Buffer.alloc(n);
    let off = 0;
    while (off < n) {
      const r = readSync(fd, bytes, off, n - off, off);
      if (r === 0)
        break;
      off += r;
    }
    return { bytes: off === n ? bytes : bytes.subarray(0, off), size: st.size, mtimeMs: st.mtimeMs };
  } finally {
    closeSync2(fd);
  }
}
function readBounded(path, max) {
  if (statSync2(path).size > max)
    return "too_large";
  const { bytes, size } = readHead(path, max + 1);
  return size > max ? "too_large" : bytes;
}

export { ensureDir, writeFileDurable, writeFileAtomic, readHead, readHeadRegular, readBounded };
