import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { homeCommand, JUNK, readRegularFileBounded, sha256, treeDigest } from './util.mjs';

const CATALOG_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED_CATALOG_NAMES = new Set(['sessions', 'logs']);
const CATALOG_SOURCE_KINDS = new Set(['dir', 'bundled', 'claude_plugins', 'json']);
const BUILD_LEASE_MS = 120_000, UNPARSABLE_GRACE_MS = 60_000, ROLLBACK_LEASE_WAIT_MS = 2_000;
const BUSY = 'busy', SHA_CHUNK = 65_536, LEASE_CAP = 64 * 1024;
const RECEIPT_CAP = 32 << 20, PICKER_CAP = 16 << 20, VECTOR_CAP = 64 << 20, SOURCE_CAP = 64 << 20;
const INDEX_MAGIC = 'GBSKIDX1', INDEX_PREFIX = 44, VECTOR_MAGIC = 'GSV1', VECTOR_TEXT_ID = 'v1';
const HEX64_RE = /^[0-9a-f]{64}$/;
const EPHEMERAL_EXACT = new Set(['lock', 'stat-check', 'stale.stamp', 'build.log']);
const MARKER_TEMP_RE = /^\.(?:stat-check|stale\.stamp|build\.log)\.tmp-[0-9a-f]{12}$/;
const RESOLVER_TEMP_RE = /^\.[A-Za-z0-9._-]+\.tmp-[0-9a-f]{12}$/;
const LOCK_TEMP_RE = /^lock\.[0-9a-f]{12}$/;
const RESTORE_TEMP_RE = /^\.gskills-rb-[A-Za-z0-9._-]+\.tmp-[0-9a-f]{12}$/;
const GEN_FP = new Set(['index.bin', 'fingerprint.json', 'picker.json', 'vectors.bin', 'skills-applicability.json', 'receipt.json']), GEN_BASE = new Set(['index.bin', 'picker.json', 'vectors.bin', 'skills-applicability.json', 'receipt.json']);
const GENERATED_OUTPUTS_BY_KIND = Object.freeze({ dir: GEN_FP, claude_plugins: GEN_FP, bundled: GEN_BASE, json: GEN_BASE });
const PROTECTED_INPUTS_BY_KIND = Object.freeze({ dir: new Set(), claude_plugins: new Set(), bundled: new Set(), json: new Set(['source.json']) });
const RESTORE_PRIORITY = Object.freeze({ 'source.json': 1, 'fingerprint.json': 2, 'index.bin': 3, 'vectors.bin': 4, 'picker.json': 5, 'skills-applicability.json': 6 });
const OPEN_NOFOLLOW_RO = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const OPEN_DIR_RO = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

const isPlain = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const normPaths = (list) => (Array.isArray(list) ? list.filter((x) => typeof x === 'string').map((x) => path.resolve(x)) : []);
const isEphemeralRegularName = (name, { allowRestoreTemp = false } = {}) =>
  EPHEMERAL_EXACT.has(name) || MARKER_TEMP_RE.test(name) || LOCK_TEMP_RE.test(name) || JUNK.has(name) || (allowRestoreTemp && RESTORE_TEMP_RE.test(name));
export const isCatalogParentSymlink = (dir) => Boolean(fs.lstatSync(path.dirname(path.resolve(dir)), { throwIfNoEntry: false })?.isSymbolicLink());
const isParentSymlink = isCatalogParentSymlink;

function defaultSleepSync(ms) {
  const dur = Math.max(1, Math.trunc(ms));
  if (SLEEP_BUF) { Atomics.wait(SLEEP_BUF, 0, 0, dur); return; }
  for (const until = Date.now() + dur; Date.now() < until;) {}
}

export function isCatalogDirPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const resolved = path.resolve(p), name = path.basename(resolved);
  return path.basename(path.dirname(resolved)) === 'skill-index' && CATALOG_NAME_RE.test(name) && !RESERVED_CATALOG_NAMES.has(name);
}

function fsyncDirBestEffort(dir) {
  let dfd;
  try { dfd = fs.openSync(dir, fs.constants.O_RDONLY); fs.fsyncSync(dfd); } catch {}
  finally { if (dfd !== undefined) { try { fs.closeSync(dfd); } catch {} } }
}

function dirIdentity(dir) {
  try {
    if (isParentSymlink(dir)) return null;
    const st = fs.lstatSync(dir, { bigint: true });
    return !st.isSymbolicLink() && st.isDirectory() ? st.dev + ':' + st.ino : null;
  } catch { return null; }
}

function openRegularPinned(filePath) {
  if (!fs.constants.O_NOFOLLOW) {
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!lst) return { ok: false, reason: 'missing', code: 'ENOENT' };
    if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', code: 'ELOOP' };
  }
  let fd;
  try { fd = fs.openSync(filePath, OPEN_NOFOLLOW_RO); } catch (e) {
    return e?.code === 'ENOENT' ? { ok: false, reason: 'missing', code: 'ENOENT' } : e?.code === 'ELOOP' ? { ok: false, reason: 'symlink', code: 'ELOOP' } : { ok: false, reason: 'io_error', code: e?.code ?? 'UNKNOWN' };
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) { fs.closeSync(fd); return { ok: false, reason: st.isDirectory() ? 'directory' : st.isFIFO() ? 'fifo' : 'not_regular_file' }; }
    return { ok: true, fd, dev: st.dev, ino: st.ino, size: Number(st.size), mode: Number(st.mode) & 0o777 };
  } catch (e) { try { fs.closeSync(fd); } catch {} return { ok: false, reason: 'io_error', code: e?.code ?? 'UNKNOWN' }; }
}

function streamSha256Fd(fd, { maxBytes = Infinity } = {}) {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(SHA_CHUNK);
  let total = 0;
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) return { ok: false, reason: 'too_large', size: total };
    hash.update(buf.subarray(0, n));
  }
  return { ok: true, sha256: hash.digest('hex'), size: total };
}

function streamSha256RegularFile(filePath, { maxBytes = Infinity } = {}) {
  const opened = openRegularPinned(filePath);
  if (!opened.ok) return opened;
  try {
    if (opened.size > maxBytes) return { ok: false, reason: 'too_large', size: opened.size };
    const hashed = streamSha256Fd(opened.fd, { maxBytes });
    return hashed.ok ? { ...hashed, dev: opened.dev, ino: opened.ino, mode: opened.mode } : hashed;
  } finally { try { fs.closeSync(opened.fd); } catch {} }
}

function readJsonRegularBounded(filePath, maxBytes) {
  const raw = readRegularFileBounded(filePath, { maxBytes, encoding: 'utf8' });
  if (!raw.ok) return raw;
  try { return { ok: true, data: JSON.parse(raw.text), size: raw.size, stat: raw.stat }; }
  catch (e) { return { ok: false, reason: 'invalid_json', detail: e?.message ?? String(e) }; }
}

function isValidReceiptShape(v) {
  if (!isPlain(v)) return false;
  const { catalog, ranker, index, build } = v;
  return isPlain(catalog) && isPlain(ranker) && isPlain(index) && isPlain(build) && isPlain(catalog.source) && typeof catalog.source.kind === 'string' && Array.isArray(catalog.skipped)
    && (build.generation === undefined || (typeof build.generation === 'number' && Number.isFinite(build.generation)));
}

function extractSourceIdentity(receipt) {
  const src = receipt.catalog.source, scope = receipt.catalog.scope ?? 'user', harness = receipt.catalog.harness ?? null;
  if (src.kind === 'dir') return { kind: 'dir', dirs: normPaths(src.dirs), scope, harness };
  if (src.kind === 'claude_plugins') return { kind: 'claude_plugins', claude_dir: typeof src.claude_dir === 'string' ? path.resolve(src.claude_dir) : null, scope, harness };
  return src.kind === 'bundled' ? { kind: 'bundled', scope, harness } : { kind: 'json', dirs: normPaths(src.dirs), scope, harness };
}

function walkCatalogTree(dir, { includeEphemeral = false, allowRestoreTemp = false } = {}) {
  if (isParentSymlink(dir)) return { status: 'unsafe', reason: 'parent_symlink' };
  const rootLst = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!rootLst) return { status: 'missing' };
  if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return { status: 'unsafe', reason: rootLst.isSymbolicLink() ? 'symlink' : 'not_directory' };
  const tree = Object.create(null);
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return 'unreadable'; }
    const isIgnored = (name) => (!rel && isEphemeralRegularName(name, { allowRestoreTemp })) || (allowRestoreTemp && RESTORE_TEMP_RE.test(name));
    for (const e of entries) {
      const full = path.join(d, e.name), r = rel ? rel + '/' + e.name : e.name, lst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!lst) { if (!e.isSymbolicLink() && !e.isDirectory() && isIgnored(e.name)) continue; return 'raced'; }
      if (lst.isSymbolicLink()) return 'symlink:' + r;
      if (lst.isDirectory()) {
        if (isIgnored(e.name)) return 'non_regular_ephemeral:' + r;
        const subErr = walk(full, r);
        if (subErr) return subErr;
        if (!Object.keys(tree).some((k) => k.startsWith(r + '/'))) tree['\0dir:' + r] = 'empty';
        continue;
      }
      if (!lst.isFile()) return 'non_regular:' + r;
      if (!includeEphemeral && isIgnored(e.name)) continue;
      if (includeEphemeral && ((!rel && e.name === 'lock') || JUNK.has(e.name))) continue;
      const h = streamSha256RegularFile(full);
      if (!h.ok) return h.reason + ':' + r;
      tree[r] = h.sha256;
    }
    return null;
  };
  const err = walk(dir, '');
  return err ? { status: 'unsafe', reason: err } : { status: 'ok', tree, digest: treeDigest(tree) };
}

export function catalogDigest(dir, { allowRestoreTemp = false } = {}) {
  const w = walkCatalogTree(dir, { includeEphemeral: false, allowRestoreTemp });
  return w.status === 'missing' ? null : w.status === 'ok' ? w.digest : BUSY;
}

export function snapshotCatalogMeta(dir) {
  if (!isCatalogDirPath(dir) || isParentSymlink(dir)) return null;
  const lst = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return null;
  const rec = readJsonRegularBounded(path.join(dir, 'receipt.json'), RECEIPT_CAP);
  if (!rec.ok || !isValidReceiptShape(rec.data)) return null;
  const r = rec.data, kind = r.catalog.source.kind, expectedName = path.basename(path.resolve(dir));
  if (!CATALOG_SOURCE_KINDS.has(kind) || r.catalog.name !== expectedName) return null;
  let sourceJsonSha256 = null;
  if (kind === 'json') {
    const sj = streamSha256RegularFile(path.join(dir, 'source.json'), { maxBytes: SOURCE_CAP });
    if (!sj.ok) return null;
    sourceJsonSha256 = sj.sha256;
  }
  return { version: 1, name: expectedName, source_kind: kind, source_identity: extractSourceIdentity(r), source_json_sha256: sourceJsonSha256, catalog_hash: typeof r.catalog.catalog_hash === 'string' ? r.catalog.catalog_hash : null, generation: typeof r.build.generation === 'number' && Number.isFinite(r.build.generation) ? r.build.generation : 0 };
}

function copyRegularFileStreamed(srcPath, dstPath, { expectedDev = null, expectedIno = null, expectedSha256 = null, forBackup = false } = {}) {
  const opened = openRegularPinned(srcPath);
  if (!opened.ok) throw forBackup ? new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog file ' + srcPath + ' cannot be read safely (' + opened.reason + ').', { side: 'none', retries: 2, fix: 'Wait for active catalog builds to finish or inspect ' + srcPath + ' before retrying.' }) : new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Backup file ' + srcPath + ' cannot be read safely (' + opened.reason + ').', { side: 'none', fix: 'Restore this catalog from your own backup.' });
  if (expectedDev !== null && expectedIno !== null && (opened.dev !== expectedDev || opened.ino !== expectedIno)) {
    try { fs.closeSync(opened.fd); } catch {}
    throw new GskillsError('GSKILLS_ROLLBACK_BUSY', 'Backup file ' + srcPath + ' changed while rollback was reading it.', { side: 'none', fix: 'Retry rollback once concurrent changes settle.' });
  }
  let outFd;
  try {
    const mode = opened.mode || 0o600, hash = expectedSha256 ? createHash('sha256') : null, buf = Buffer.allocUnsafe(SHA_CHUNK);
    outFd = fs.openSync(dstPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
    for (;;) {
      const n = fs.readSync(opened.fd, buf, 0, buf.length, null);
      if (n === 0) break;
      if (hash) hash.update(buf.subarray(0, n));
      for (let off = 0; off < n;) off += fs.writeSync(outFd, buf, off, n - off);
    }
    if (hash && hash.digest('hex') !== expectedSha256) throw new GskillsError('GSKILLS_ROLLBACK_BUSY', 'Backup file ' + srcPath + ' changed while rollback was copying it.', { side: 'none', fix: 'Retry rollback once concurrent changes settle.' });
    fs.fsyncSync(outFd); fs.closeSync(outFd); outFd = undefined;
    try { fs.chmodSync(dstPath, mode); } catch {}
  } catch (e) {
    if (outFd !== undefined) { try { fs.closeSync(outFd); } catch {} }
    try { fs.rmSync(dstPath, { force: true }); } catch {}
    throw e;
  } finally { try { fs.closeSync(opened.fd); } catch {} }
}

export function backupCatalogDir(srcDir, dstDir, opts = {}) {
  if (isParentSymlink(srcDir)) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog parent ' + path.dirname(srcDir) + ' is a symbolic link; refusing to back it up.', { side: 'none', retries: 0, fix: 'Inspect ' + path.dirname(srcDir) + ' before retrying.' });
  const lst = fs.lstatSync(srcDir, { throwIfNoEntry: false }), parentDir = path.dirname(dstDir);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog path ' + srcDir + ' is missing, a symbolic link, or not a directory; refusing to back it up.', { side: 'none', retries: 0, fix: 'Inspect ' + srcDir + ' before retrying.' });
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const lease = acquireCatalogLeaseSync(srcDir, { purpose: 'backup', ...opts }), tmpDir = dstDir + '.tmp-' + randomBytes(6).toString('hex');
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const copySub = (src, dst, top) => {
      for (const e of fs.readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const s = path.join(src, e.name), d = path.join(dst, e.name), st = fs.lstatSync(s, { throwIfNoEntry: false });
        const transient = top && (isEphemeralRegularName(e.name) || RESOLVER_TEMP_RE.test(e.name));
        if (!st) { if (transient) continue; throw makeBusyError(srcDir, null, { purpose: 'backup', now: lease.now, detail: 'catalog entry ' + e.name + ' vanished during backup' }); }
        if (transient && st.isFile() && !st.isSymbolicLink()) continue;
        if (st.isSymbolicLink()) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog entry ' + s + ' is a symbolic link; refusing to back it up.', { side: 'none', retries: 0, fix: 'Inspect ' + srcDir + ' and remove symbolic links before retrying.' });
        else if (st.isDirectory()) { if (top && isEphemeralRegularName(e.name)) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog entry ' + s + ' is a directory with a reserved name; refusing to back it up.', { side: 'none', retries: 0, fix: 'Inspect ' + srcDir + ' and remove that directory before retrying.' }); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); copySub(s, d, false); }
        else if (st.isFile()) copyRegularFileStreamed(s, d, { forBackup: true });
        else throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog entry ' + s + ' is not a regular file.', { side: 'none', retries: 0, fix: 'Inspect ' + srcDir + ' and remove special files before retrying.' });
      }
    };
    copySub(srcDir, tmpDir, true);
    if (!holdsCatalogLease(lease, { now: lease.now })) throw makeBusyError(srcDir, null, { purpose: 'backup', now: lease.now, detail: 'catalog lock was lost or catalog was replaced during backup' });
    fsyncDirBestEffort(tmpDir); fs.rmSync(dstDir, { recursive: true, force: true }); fs.renameSync(tmpDir, dstDir); fsyncDirBestEffort(parentDir);
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    if (!holdsCatalogLease(lease, { now: lease.now }) && !(e instanceof GskillsError && e.code === 'GSKILLS_RESOLVER_SETUP_FAILED')) throw makeBusyError(srcDir, null, { purpose: 'backup', now: lease.now, detail: 'catalog lock was lost during backup' });
    throw e;
  } finally { releaseCatalogLease(lease); }
}

export function snapshotCatalogAfter(dir, opts = {}) {
  if (isParentSymlink(dir)) return { after: BUSY, meta: null };
  const lst = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!lst) return { after: null, meta: null };
  if (lst.isSymbolicLink() || !lst.isDirectory()) return { after: BUSY, meta: null };
  const lease = acquireCatalogLeaseSync(dir, { purpose: 'backup', ...opts });
  try { const after = catalogDigest(dir), meta = after && after !== BUSY ? snapshotCatalogMeta(dir) : null; if (!holdsCatalogLease(lease, { now: lease.now })) throw makeBusyError(dir, null, { purpose: 'backup', now: lease.now, detail: 'catalog lock was lost while stamping catalog' }); return { after, meta }; }
  finally { releaseCatalogLease(lease); }
}

function readLeaseSafe(lockPath) {
  const raw = readRegularFileBounded(lockPath, { maxBytes: LEASE_CAP, encoding: 'utf8' });
  if (!raw.ok) return raw.reason === 'missing' ? { status: 'missing' } : { status: 'unsafe', reason: raw.reason, code: raw.code ?? null };
  let lease = 'unparsable';
  try { const r = JSON.parse(raw.text); if (isPlain(r) && typeof r.token === 'string' && typeof r.expires_ms === 'number' && Number.isFinite(r.expires_ms)) lease = r; } catch {}
  return { status: 'ok', lease, mtimeMs: raw.stat.mtimeMs };
}

const isLeaseExpired = (r, nowMs) => r.status === 'missing' || (r.lease === 'unparsable' ? nowMs - r.mtimeMs > UNPARSABLE_GRACE_MS : nowMs > r.lease.expires_ms);

export function probeCatalogLease(catDir, { now = Date.now } = {}) {
  if (isParentSymlink(catDir)) return { held: false, state: 'unsafe', reason: 'parent_symlink' };
  const dirLst = fs.lstatSync(catDir, { throwIfNoEntry: false });
  if (!dirLst) return { held: false, state: 'missing' };
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return { held: false, state: 'unsafe', reason: dirLst.isSymbolicLink() ? 'catalog_symlink' : 'catalog_not_directory' };
  const res = readLeaseSafe(path.join(catDir, 'lock'));
  if (res.status !== 'ok') return res.status === 'missing' ? { held: false, state: 'free' } : { held: false, state: 'unsafe', reason: res.reason };
  return isLeaseExpired(res, now()) ? { held: false, state: 'expired', holder: res.lease } : { held: true, state: 'held', holder: res.lease };
}

function makeBusyError(catDir, holder, { paths = null, env = process.env, now = Date.now, detail = null, purpose = 'rollback' } = {}) {
  const who = holder && holder !== 'unparsable'
    ? holder.purpose + ' on ' + holder.host + ' (pid ' + holder.pid + '), expires in ' + Math.max(0, Math.ceil((holder.expires_ms - now()) / 1000)) + 's'
    : holder === 'unparsable' ? 'an unparsable lease (reclaimed after ' + Math.round(UNPARSABLE_GRACE_MS / 1000) + 's)' : (detail ?? 'a concurrent catalog operation');
  const bk = purpose === 'backup';
  return new GskillsError(bk ? 'GSKILLS_RESOLVER_SETUP_FAILED' : 'GSKILLS_ROLLBACK_BUSY', 'Catalog ' + catDir + ' is busy (' + who + '), so ' + (bk ? 'backup paused before reading it.' : 'rollback paused before modifying it.'), {
    side: 'none', retries: bk ? 2 : 3, fix: bk ? 'Wait for the active catalog index build to finish, then retry the command.' : 'Wait for the active catalog index build to finish, then run: ' + (paths ? homeCommand(paths, env, 'rollback') : 'gskills rollback'),
    context: { catalog: catDir, ...(holder && holder !== 'unparsable' ? { holder_purpose: holder.purpose, holder_host: holder.host, holder_pid: holder.pid } : {}) },
  });
}

export const makeCatalogLeaseLostError = (catDir, paths = null, env = process.env) =>
  makeBusyError(catDir, null, { paths, env, detail: 'catalog lock was lost or catalog was removed concurrently' });

function writeLeaseFile(filePath, rec, allowExistFalse = false) {
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600); }
  catch (e) { if (allowExistFalse && e?.code === 'EEXIST') return false; throw e; }
  try { const b = Buffer.from(JSON.stringify(rec), 'utf8'); for (let off = 0; off < b.length;) off += fs.writeSync(fd, b, off, b.length - off); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; }
  catch (e) { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } try { fs.unlinkSync(filePath); } catch {} throw e; }
  return true;
}

export function holdsCatalogLease(lease, { now = lease?.now ?? Date.now } = {}) {
  if (!lease || (lease.dirId && dirIdentity(lease.catDir) !== lease.dirId)) return false;
  const cur = readLeaseSafe(lease.path);
  return cur.status === 'ok' && cur.lease !== 'unparsable' && cur.lease.token === lease.token && now() <= cur.lease.expires_ms;
}

export function releaseCatalogLease(lease) {
  if (!lease) return false;
  let released = false;
  try { if (holdsCatalogLease(lease)) { fs.unlinkSync(lease.path); released = true; } } catch {}
  if (lease.dirFd != null) { try { fs.closeSync(lease.dirFd); } catch {} lease.dirFd = null; }
  return released;
}

function unlinkOwnLock(lockPath, token) {
  try { const r = readLeaseSafe(lockPath); if (r.status === 'ok' && r.lease !== 'unparsable' && r.lease.token === token) fs.unlinkSync(lockPath); } catch {}
}

export function acquireCatalogLeaseSync(catDir, { purpose = 'rollback', leaseMs = BUILD_LEASE_MS, waitMs = ROLLBACK_LEASE_WAIT_MS, pollMs = 50, now = Date.now, sleepSync = defaultSleepSync, paths = null, env = process.env } = {}) {
  const lockPath = path.join(catDir, 'lock'), start = now();
  let delay = Math.max(1, pollMs);
  const lockErrCode = purpose === 'backup' ? 'GSKILLS_RESOLVER_SETUP_FAILED' : 'GSKILLS_ROLLBACK_BLOCKED';
  const backoffOrBusy = (holder, detail = null) => {
    const elapsed = now() - start;
    if (elapsed >= waitMs) throw makeBusyError(catDir, holder, { paths, env, now, detail, purpose });
    sleepSync(Math.min(delay, Math.max(1, waitMs - elapsed)));
    delay = Math.min(delay * 2, 500);
  };
  for (;;) {
    const born = dirIdentity(catDir);
    if (!born) throw makeBusyError(catDir, null, { paths, env, now, detail: 'catalog directory was removed or replaced concurrently', purpose });
    let dirFd = null;
    try { dirFd = fs.openSync(catDir, OPEN_DIR_RO); } catch {}
    const closePin = () => { if (dirFd !== null) { try { fs.closeSync(dirFd); } catch {} dirFd = null; } };
    const ts = now(), rec = { v: 1, token: randomBytes(16).toString('hex'), host: os.hostname(), pid: process.pid, purpose, generation: 0, acquired_ms: ts, expires_ms: ts + leaseMs };
    try {
      if (writeLeaseFile(lockPath, rec, true)) {
        if (dirIdentity(catDir) === born) return { path: lockPath, catDir, token: rec.token, record: rec, dirId: born, dirFd, now };
        unlinkOwnLock(lockPath, rec.token);
        closePin();
        throw makeBusyError(catDir, null, { paths, env, now, detail: 'catalog directory was replaced during lock acquisition', purpose });
      }
    } catch (e) {
      closePin();
      if (e instanceof GskillsError) throw e;
      if (e?.code === 'ENOENT') throw makeBusyError(catDir, null, { paths, env, now, detail: 'catalog directory was removed concurrently', purpose });
      if (e?.code === 'ELOOP') throw new GskillsError(lockErrCode, 'Catalog lock ' + lockPath + ' is a symbolic link; refusing to modify it.', { side: 'none', retries: 0, fix: 'Inspect ' + catDir + ' and remove the symbolic link.' });
      throw e;
    }
    const cur = readLeaseSafe(lockPath);
    if (cur.status === 'unsafe') { closePin(); throw new GskillsError(lockErrCode, 'Catalog lock ' + lockPath + ' is unsafe (' + cur.reason + '); refusing to overwrite it.', { side: 'none', retries: 0, fix: 'Inspect ' + catDir + ' and fix the lock entry before retrying.' }); }
    if (cur.status === 'missing') { closePin(); backoffOrBusy(null, 'catalog lock contended during acquisition'); continue; }
    if (isLeaseExpired(cur, ts)) {
      const tmp = lockPath + '.' + randomBytes(6).toString('hex');
      try {
        writeLeaseFile(tmp, rec, false); fs.renameSync(tmp, lockPath);
        const after = readLeaseSafe(lockPath);
        if (after.status === 'ok' && after.lease !== 'unparsable' && after.lease.token === rec.token) {
          if (dirIdentity(catDir) === born) return { path: lockPath, catDir, token: rec.token, record: rec, dirId: born, dirFd, now };
          unlinkOwnLock(lockPath, rec.token);
          closePin();
          throw makeBusyError(catDir, null, { paths, env, now, detail: 'catalog directory was replaced during expired-lock reclaim', purpose });
        }
      } catch (e) {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        closePin();
        if (e instanceof GskillsError) throw e;
        if (e?.code === 'ENOENT') throw makeBusyError(catDir, null, { paths, env, now, detail: 'catalog directory was removed concurrently', purpose });
        throw e;
      }
      closePin(); backoffOrBusy(null, 'catalog lock reclaim contended'); continue;
    }
    closePin();
    backoffOrBusy(cur.lease);
  }
}

export function waitForCatalogLeaseFreeReadOnly(catDir, { waitMs = ROLLBACK_LEASE_WAIT_MS, pollMs = 50, now = Date.now, sleepSync = defaultSleepSync, paths = null, env = process.env } = {}) {
  const start = now();
  let delay = Math.max(1, pollMs);
  for (;;) {
    const p = probeCatalogLease(catDir, { now });
    if (p.state === 'unsafe') throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Catalog ' + catDir + ' has an unsafe lock or parent path (' + p.reason + '); refusing to modify it.', { side: 'none', fix: 'Inspect ' + catDir + ' and remove any symbolic link or invalid lock entry before retrying.' });
    if (!p.held) return p;
    const elapsed = now() - start;
    if (elapsed >= waitMs) throw makeBusyError(catDir, p.holder, { paths, env, now });
    sleepSync(Math.min(delay, Math.max(1, waitMs - elapsed)));
    delay = Math.min(delay * 2, 500);
  }
}

function verifyIndexBinStreamed(indexPath, receipt) {
  const opened = openRegularPinned(indexPath);
  if (!opened.ok) return { ok: false, reason: 'index_' + opened.reason };
  try {
    if (opened.size !== receipt.index.size || opened.size < INDEX_PREFIX) return { ok: false, reason: 'index_size_mismatch' };
    const fileHash = createHash('sha256'), buf = Buffer.allocUnsafe(SHA_CHUNK), prefix = Buffer.allocUnsafe(INDEX_PREFIX), headerChunks = [];
    let prefixFilled = 0, headerLen = null, headerFilled = 0, total = 0;
    for (;;) {
      const n = fs.readSync(opened.fd, buf, 0, buf.length, null);
      if (n === 0) break;
      const slice = buf.subarray(0, n);
      fileHash.update(slice);
      let cursor = 0;
      if (prefixFilled < INDEX_PREFIX) {
        const take = Math.min(INDEX_PREFIX - prefixFilled, n);
        slice.copy(prefix, prefixFilled, 0, take); prefixFilled += take; cursor += take;
        if (prefixFilled === INDEX_PREFIX) {
          if (prefix.subarray(0, 8).toString('ascii') !== INDEX_MAGIC) return { ok: false, reason: 'index_bad_magic' };
          headerLen = prefix.readUInt32LE(8);
          if (!headerLen || headerLen > PICKER_CAP || INDEX_PREFIX + headerLen > opened.size) return { ok: false, reason: 'index_bad_header_len' };
        }
      }
      if (headerLen !== null && headerFilled < headerLen && cursor < n) {
        const take = Math.min(headerLen - headerFilled, n - cursor);
        headerChunks.push(Buffer.from(slice.subarray(cursor, cursor + take))); headerFilled += take;
      }
      total += n;
    }
    if (total !== receipt.index.size || headerLen === null || headerFilled !== headerLen) return { ok: false, reason: 'index_truncated' };
    const headerBuf = Buffer.concat(headerChunks, headerLen);
    if (sha256(headerBuf) !== prefix.subarray(12, 44).toString('hex')) return { ok: false, reason: 'index_header_checksum_mismatch' };
    let hdr;
    try { hdr = JSON.parse(headerBuf.toString('utf8')); } catch { return { ok: false, reason: 'index_header_json' }; }
    if (!isPlain(hdr) || hdr.format !== 1 || hdr.n_skills !== receipt.catalog.skill_count || hdr.n_terms !== receipt.index.n_terms || hdr.n_postings !== receipt.index.n_postings) return { ok: false, reason: 'index_header_mismatch' };
    return fileHash.digest('hex') === receipt.index.index_hash ? { ok: true } : { ok: false, reason: 'index_hash_mismatch' };
  } finally { try { fs.closeSync(opened.fd); } catch {} }
}

function verifyFingerprintJson(fpPath, receipt) {
  const exp = receipt.catalog.fingerprint_sha256, lst = fs.lstatSync(fpPath, { throwIfNoEntry: false });
  if (exp == null) return lst ? { ok: false, reason: 'unexpected_fingerprint' } : { ok: true };
  if (typeof exp !== 'string' || !HEX64_RE.test(exp)) return { ok: false, reason: 'invalid_fingerprint_sha' };
  const res = readJsonRegularBounded(fpPath, RECEIPT_CAP);
  if (!res.ok) return { ok: false, reason: 'fingerprint_' + res.reason };
  if (!isPlain(res.data) || !isPlain(res.data.fingerprint) || sha256(JSON.stringify(res.data.fingerprint)) !== exp) return { ok: false, reason: 'fingerprint_hash_mismatch' };
  return JSON.stringify(res.data.routing ?? null) === JSON.stringify(receipt.catalog.routing?.stat ?? null) ? { ok: true } : { ok: false, reason: 'fingerprint_routing_mismatch' };
}

function verifyPickerJson(pickerPath, receipt) {
  if (!fs.lstatSync(pickerPath, { throwIfNoEntry: false })) return { ok: true };
  const res = readJsonRegularBounded(pickerPath, PICKER_CAP);
  if (!res.ok) return { ok: false, reason: 'picker_' + res.reason };
  const p = res.data;
  if (!isPlain(p) || p.v !== 1 || p.catalog_hash !== receipt.catalog.catalog_hash || !Number.isInteger(p.prompt_version) || !Array.isArray(p.skills)) return { ok: false, reason: 'picker_invalid' };
  for (const row of p.skills) if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || typeof row[1] !== 'string') return { ok: false, reason: 'picker_row_invalid' };
  return { ok: true };
}

function verifyApplicabilityJson(appPath, receipt) {
  const exp = receipt.catalog.applicability;
  const lst = fs.lstatSync(appPath, { throwIfNoEntry: false });
  if (exp == null) return lst ? { ok: false, reason: 'unexpected_applicability' } : { ok: true };
  if (!isPlain(exp) || exp.file !== 'skills-applicability.json' || exp.schema_version !== 1 || typeof exp.sha256 !== 'string' || !HEX64_RE.test(exp.sha256) || !Number.isInteger(exp.size) || exp.size < 2 || exp.size > PICKER_CAP) {
    return { ok: false, reason: 'invalid_applicability_receipt' };
  }
  const opened = openRegularPinned(appPath);
  if (!opened.ok) return { ok: false, reason: 'applicability_' + opened.reason };
  try {
    if (opened.size !== exp.size) return { ok: false, reason: 'applicability_size_mismatch' };
    const buf = Buffer.allocUnsafe(opened.size);
    for (let off = 0; off < opened.size;) {
      const r = fs.readSync(opened.fd, buf, off, opened.size - off, off);
      if (r === 0) return { ok: false, reason: 'applicability_eof' };
      off += r;
    }
    if (sha256(buf) !== exp.sha256) return { ok: false, reason: 'applicability_hash_mismatch' };
    let parsed;
    try { parsed = JSON.parse(buf.toString('utf8')); } catch { return { ok: false, reason: 'applicability_json' }; }
    if (!isPlain(parsed) || parsed.schema_version !== 1 || parsed.catalog_hash !== receipt.catalog.catalog_hash || !isPlain(parsed.skills)) {
      return { ok: false, reason: 'applicability_invalid' };
    }
    return { ok: true };
  } finally {
    try { fs.closeSync(opened.fd); } catch {}
  }
}

function verifyVectorsBin(vecPath, receipt) {
  const hasModel = isPlain(receipt.vectors) && typeof receipt.vectors.model === 'string', lst = fs.lstatSync(vecPath, { throwIfNoEntry: false });
  if (!hasModel) return lst ? { ok: false, reason: 'unexpected_vectors' } : { ok: true };
  const opened = openRegularPinned(vecPath);
  if (!opened.ok) return { ok: false, reason: 'vectors_' + opened.reason };
  try {
    if (opened.size > VECTOR_CAP || opened.size < 8) return { ok: false, reason: 'vectors_size' };
    const head = Buffer.allocUnsafe(8);
    if (fs.readSync(opened.fd, head, 0, 8, 0) !== 8 || head.subarray(0, 4).toString('ascii') !== VECTOR_MAGIC) return { ok: false, reason: 'vectors_magic' };
    const len = head.readUInt32LE(4);
    if (!len || 8 + len > opened.size || len > PICKER_CAP) return { ok: false, reason: 'vectors_header_len' };
    const hBuf = Buffer.allocUnsafe(len);
    for (let off = 0; off < len;) { const r = fs.readSync(opened.fd, hBuf, off, len - off, 8 + off); if (r === 0) return { ok: false, reason: 'vectors_header_eof' }; off += r; }
    let h;
    try { h = JSON.parse(hBuf.toString('utf8')); } catch { return { ok: false, reason: 'vectors_header_json' }; }
    if (!isPlain(h) || h.v !== 1 || h.text !== VECTOR_TEXT_ID || h.catalog_hash !== receipt.catalog.catalog_hash || h.model !== receipt.vectors.model || !Number.isInteger(h.dims) || h.dims <= 0 || h.dims !== receipt.vectors.dims || !Array.isArray(h.ids) || h.ids.length !== receipt.vectors.count) return { ok: false, reason: 'vectors_header_mismatch' };
    return opened.size === Math.ceil((8 + len) / 4) * 4 + h.ids.length * h.dims * 4 ? { ok: true } : { ok: false, reason: 'vectors_payload_size' };
  } finally { try { fs.closeSync(opened.fd); } catch {} }
}

function verifySourceKindRebuild(catDir, meta, { allowRestoreTemp = false } = {}) {
  const expectedName = path.basename(path.resolve(catDir));
  let entries;
  try { entries = fs.readdirSync(catDir, { withFileTypes: true }); } catch { return { ok: false, reason: 'dir_unreadable' }; }
  const durableNames = [];
  for (const e of entries) {
    const lst = fs.lstatSync(path.join(catDir, e.name), { throwIfNoEntry: false });
    if (!lst) { if (!e.isSymbolicLink() && !e.isDirectory() && isEphemeralRegularName(e.name, { allowRestoreTemp })) continue; return { ok: false, reason: 'raced_entry:' + e.name }; }
    if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, reason: 'non_regular_entry:' + e.name };
    if (!isEphemeralRegularName(e.name, { allowRestoreTemp })) durableNames.push(e.name);
  }
  const rec = readJsonRegularBounded(path.join(catDir, 'receipt.json'), RECEIPT_CAP);
  if (!rec.ok) return { ok: false, reason: 'receipt_' + rec.reason };
  const r = rec.data;
  if (!isValidReceiptShape(r) || r.schema_version !== 1 || r.catalog.name !== expectedName) return { ok: false, reason: 'receipt_invalid' };
  const kind = r.catalog.source.kind;
  if (!CATALOG_SOURCE_KINDS.has(kind)) return { ok: false, reason: 'unknown_source_kind' };
  if (typeof r.catalog.catalog_hash !== 'string' || !HEX64_RE.test(r.catalog.catalog_hash) || r.index.file !== 'index.bin' || typeof r.index.index_hash !== 'string' || !HEX64_RE.test(r.index.index_hash) || !Number.isInteger(r.index.size)) return { ok: false, reason: 'invalid_receipt_hashes' };
  if (meta === null) return { ok: false, reason: 'missing_catalog_meta' };
  if (meta) {
    if (meta.name !== expectedName || meta.source_kind !== kind) return { ok: false, reason: 'source_kind_changed' };
    if (JSON.stringify(extractSourceIdentity(r)) !== JSON.stringify(meta.source_identity)) return { ok: false, reason: 'source_identity_changed' };
    const gen = typeof r.build.generation === 'number' && Number.isFinite(r.build.generation) ? r.build.generation : 0;
    if (typeof meta.generation === 'number' && gen < meta.generation) return { ok: false, reason: 'generation_regressed' };
  }
  const allowedGen = GENERATED_OUTPUTS_BY_KIND[kind], allowedProt = PROTECTED_INPUTS_BY_KIND[kind];
  for (const name of durableNames) if (!allowedGen.has(name) && !allowedProt.has(name)) return { ok: false, reason: 'unexpected_file:' + name };
  if (kind === 'json') {
    if (!meta || typeof meta.source_json_sha256 !== 'string' || !HEX64_RE.test(meta.source_json_sha256)) return { ok: false, reason: 'json_source_unverifiable' };
    if (r.catalog.source.snapshot !== 'source.json') return { ok: false, reason: 'json_snapshot_mismatch' };
    const sj = streamSha256RegularFile(path.join(catDir, 'source.json'), { maxBytes: SOURCE_CAP });
    if (!sj.ok || sj.sha256 !== meta.source_json_sha256) return { ok: false, reason: 'source_json_modified' };
  }
  for (const c of [verifyIndexBinStreamed(path.join(catDir, 'index.bin'), r), verifyFingerprintJson(path.join(catDir, 'fingerprint.json'), r), verifyPickerJson(path.join(catDir, 'picker.json'), r), verifyVectorsBin(path.join(catDir, 'vectors.bin'), r), verifyApplicabilityJson(path.join(catDir, 'skills-applicability.json'), r)]) if (!c.ok) return c;
  return { ok: true, kind };
}

export function validateCatalogBackup(t) {
  if (!t.existed) return { ok: true, missing: false };
  if (!t.backup) return { ok: false, missing: true, reason: 'backup_path_missing' };
  const lst = fs.lstatSync(t.backup, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return { ok: false, missing: true, reason: !lst ? 'backup_missing' : 'backup_not_directory' };
  const walked = walkCatalogTree(t.backup, { includeEphemeral: false });
  return walked.status === 'ok' ? { ok: true, missing: false, digest: walked.digest, tree: walked.tree } : { ok: false, missing: true, reason: 'backup_unsafe:' + walked.reason };
}

function verifyPartialCatalogRestore(curTree, bkTree, preTree) {
  if (!isPlain(preTree) || !bkTree) return { ok: false, changed: true, reason: 'partial_restore_unverifiable' };
  const preKeys = Object.keys(preTree), bkKeys = Object.keys(bkTree), own = Object.prototype.hasOwnProperty;
  for (const [k, v] of Object.entries(curTree)) {
    if ((own.call(bkTree, k) && bkTree[k] === v) || (own.call(preTree, k) && preTree[k] === v)) continue;
    if (k.startsWith('\0dir:') && (bkKeys.some((x) => x.startsWith(k.slice(5) + '/')) || preKeys.some((x) => x.startsWith(k.slice(5) + '/')))) continue;
    return { ok: false, changed: true, reason: 'partial_restore_changed:' + (k.startsWith('\0dir:') ? k.slice(5) : k) };
  }
  return { ok: true, reason: 'resuming_partial_restore' };
}

export function catalogAlreadyMatchesBefore(t) {
  if (!t.existed) return !fs.lstatSync(t.path, { throwIfNoEntry: false });
  const bk = validateCatalogBackup(t), cur = bk.ok ? catalogDigest(t.path) : null;
  return bk.ok && cur !== null && cur !== BUSY && cur === bk.digest;
}

export function validateCatalogEntryForRollback(t, { resumingP3 = false, rolledStages = null, createdEmpty = false } = {}) {
  if (resumingP3 && catalogAlreadyMatchesBefore(t)) return { ok: true, reason: 'already_matches_before' };
  const bk = validateCatalogBackup(t);
  if (!bk.ok) return { ok: false, missingBackup: true, reason: bk.reason };
  if (isParentSymlink(t.path)) return { ok: false, changed: true, reason: 'parent_symlink' };
  const allowRestoreTemp = Boolean(resumingP3 && t.catalog_restore_state === 'in_progress'), validPartial = allowRestoreTemp && isPlain(t.catalog_restore_before);
  const emptyAbsentAllowed = validPartial || t.after === null || (t.after === undefined && !t.protect_unstamped);
  const liveLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
  if (!liveLst) return emptyAbsentAllowed ? { ok: true, reason: 'absent_allowed' } : { ok: false, changed: true, reason: 'catalog_removed' };
  if (liveLst.isSymbolicLink() || !liveLst.isDirectory()) return { ok: false, changed: true, reason: liveLst.isSymbolicLink() ? 'catalog_symlink' : 'catalog_not_directory' };
  const curClean = walkCatalogTree(t.path, { includeEphemeral: false, allowRestoreTemp });
  if (curClean.status !== 'ok') return { ok: false, changed: true, reason: 'catalog_unsafe:' + curClean.reason };
  if (createdEmpty) return emptyAbsentAllowed && Object.keys(curClean.tree).length === 0 ? { ok: true, reason: 'matches_absent_after' } : { ok: false, changed: true, reason: 'catalog_removed' };
  if (resumingP3 && t.existed && emptyAbsentAllowed && Object.keys(curClean.tree).length === 0) return { ok: true, reason: 'matches_absent_after' };
  if (allowRestoreTemp) { const pv = verifyPartialCatalogRestore(curClean.tree, bk.tree, t.catalog_restore_before); if (pv.ok) return pv; const rv = isPlain(t.catalog_meta) ? verifySourceKindRebuild(t.path, t.catalog_meta, { allowRestoreTemp }) : null; return rv?.ok ? { ok: true, reason: 'verified_rebuild:' + rv.kind } : pv; }
  if (rolledStages?.has(t.path) && bk.digest && curClean.digest === bk.digest) return { ok: true, reason: 'matches_rolled_stage' };
  if (t.after === undefined) return !t.protect_unstamped ? { ok: true, reason: 'interrupted_install' } : (bk.digest && curClean.digest === bk.digest ? { ok: true, reason: 'matches_before' } : { ok: false, changed: true, reason: 'unstamped_changed' });
  if (t.after === BUSY || t.after === null) return { ok: false, changed: true, reason: t.after === BUSY ? 'after_busy' : 'created_after_delete' };
  if (curClean.digest === t.after) return { ok: true, reason: 'exact_catalog_digest' };
  const curFull = walkCatalogTree(t.path, { includeEphemeral: true });
  if (curFull.status === 'ok' && curFull.digest === t.after) return { ok: true, reason: 'legacy_exact_digest' };
  const verified = verifySourceKindRebuild(t.path, t.catalog_meta);
  return verified.ok ? { ok: true, reason: 'verified_rebuild:' + verified.kind } : { ok: false, changed: true, reason: verified.reason };
}

export function acquireCatalogLeasesForRollback(entries, { p0Snapshots = null, force = false, resumingP3 = false, waitMs = ROLLBACK_LEASE_WAIT_MS, pollMs = 50, leaseMs = BUILD_LEASE_MS, now = Date.now, sleepSync = defaultSleepSync, paths = null, env = process.env } = {}) {
  const sorted = [...entries].sort((a, b) => path.resolve(a.path).localeCompare(path.resolve(b.path)));
  const leaseMap = new Map(), acquired = [];
  const releaseAll = () => {
    for (const item of [...acquired].reverse()) { releaseCatalogLease(item.lease); if (item.createdEmpty && !item.mutated) { try { fs.rmdirSync(item.catDir); } catch {} } }
    acquired.length = 0; leaseMap.clear();
  };
  try {
    for (const t of sorted) {
      if (t.restored || (resumingP3 && catalogAlreadyMatchesBefore(t))) continue;
      if (isParentSymlink(t.path)) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Catalog parent ' + path.dirname(t.path) + ' is a symbolic link; refusing to modify it.', { side: 'none', fix: 'Inspect ' + path.dirname(t.path) + ' before retrying.' });
      const p0 = p0Snapshots?.get(t.path) ?? null;
      let lst = fs.lstatSync(t.path, { throwIfNoEntry: false }), replacedNonDir = false;
      if (lst && (lst.isSymbolicLink() || !lst.isDirectory())) {
        if (!force) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Catalog path ' + t.path + ' is ' + (lst.isSymbolicLink() ? 'a symbolic link' : 'not a directory') + '; refusing to modify it.', { side: 'none', fix: 'Inspect ' + t.path + ' before retrying.' });
        if (lst.isSymbolicLink()) fs.unlinkSync(t.path); else fs.rmSync(t.path, { force: true });
        lst = null; replacedNonDir = true;
      }
      if (!lst) {
        if (p0?.existed && !replacedNonDir) throw makeBusyError(t.path, null, { paths, env, now, detail: 'catalog directory was removed concurrently' });
        if (!t.existed) continue;
        fs.mkdirSync(t.path, { recursive: true, mode: 0o700 });
      }
      const rec = { catDir: t.path, lease: acquireCatalogLeaseSync(t.path, { leaseMs, waitMs, pollMs, now, sleepSync, paths, env }), createdEmpty: !lst, mutated: false };
      acquired.push(rec); leaseMap.set(t.path, rec);
    }
    return { leaseMap, releaseAll };
  } catch (e) { releaseAll(); throw e; }
}

function pinBackupEntries(backupDir) {
  const files = [], subdirs = [];
  const scan = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, e.name), r = rel ? rel + '/' + e.name : e.name, lst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink()) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Backup entry ' + full + ' is missing or a symbolic link.', { side: 'none', fix: 'Restore this catalog from your own backup.' });
      if (!rel && lst.isFile() && isEphemeralRegularName(e.name)) continue;
      if (lst.isDirectory()) { subdirs.push(r); scan(full, r); continue; }
      if (!lst.isFile()) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Backup entry ' + full + ' is not a regular file.', { side: 'none', fix: 'Restore this catalog from your own backup.' });
      const opened = openRegularPinned(full);
      if (!opened.ok) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Backup entry ' + full + ' cannot be opened safely (' + opened.reason + ').', { side: 'none', fix: 'Restore this catalog from your own backup.' });
      try { files.push({ rel: r, srcPath: full, dev: opened.dev, ino: opened.ino, mode: opened.mode, sha256: streamSha256Fd(opened.fd).sha256 }); }
      finally { try { fs.closeSync(opened.fd); } catch {} }
    }
  };
  scan(backupDir, '');
  files.sort((a, b) => a.rel === 'receipt.json' ? 1 : b.rel === 'receipt.json' ? -1 : (RESTORE_PRIORITY[a.rel] ?? 10) - (RESTORE_PRIORITY[b.rel] ?? 10) || a.rel.localeCompare(b.rel));
  return { files, subdirs };
}

const assertLeaseHeldOrBusy = (leaseRec, catDir, opts) => { if (!leaseRec || !holdsCatalogLease(leaseRec.lease, { now: opts.now ?? leaseRec.lease?.now ?? Date.now })) throw makeCatalogLeaseLostError(catDir, opts.paths, opts.env); };

export function restoreCatalogEntryUnderLease(t, leaseRec, { onBeforeMutate = null, onBeforeRestoreFile = null, paths = null, env = process.env, now = leaseRec?.lease?.now ?? Date.now } = {}) {
  const catDir = t.path, lOpts = { paths, env, now };
  if (!t.existed) {
    if (!leaseRec) { if (!fs.lstatSync(catDir, { throwIfNoEntry: false })) return; throw makeBusyError(catDir, null, { paths, env, now, detail: 'catalog directory appeared without a held lease' }); }
    assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
    leaseRec.mutated = true;
    const trash = path.join(path.dirname(catDir), '.gskills-removed-' + path.basename(catDir) + '-' + randomBytes(6).toString('hex'));
    try { fs.renameSync(catDir, trash); } catch (e) { if (e?.code === 'ENOENT') return; throw e; }
    fsyncDirBestEffort(path.dirname(catDir)); fs.rmSync(trash, { recursive: true, force: true });
    return;
  }
  assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
  const { files, subdirs } = pinBackupEntries(t.backup), keepRelFiles = new Set(files.map((f) => f.rel)), keepRelDirs = new Set(subdirs);
  const preWalk = walkCatalogTree(catDir, { includeEphemeral: false, allowRestoreTemp: true });
  assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
  onBeforeMutate?.(preWalk.status === 'ok' ? { ...preWalk.tree } : null);
  leaseRec.mutated = true;
  if (!keepRelFiles.has('receipt.json')) {
    const liveReceipt = path.join(catDir, 'receipt.json');
    if (fs.lstatSync(liveReceipt, { throwIfNoEntry: false })) { assertLeaseHeldOrBusy(leaseRec, catDir, lOpts); fs.rmSync(liveReceipt, { recursive: true, force: true }); }
  }
  for (const relDir of subdirs) {
    assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
    const subPath = path.join(catDir, relDir), dl = fs.lstatSync(subPath, { throwIfNoEntry: false });
    if (dl && (dl.isSymbolicLink() || !dl.isDirectory())) fs.rmSync(subPath, { force: true });
    if (!dl || dl.isSymbolicLink() || !dl.isDirectory()) {
      try { fs.mkdirSync(subPath, { mode: 0o700 }); } catch (e) {
        if (e?.code === 'ENOENT' && !holdsCatalogLease(leaseRec.lease, { now })) throw makeCatalogLeaseLostError(catDir, paths, env);
        if (e?.code !== 'EEXIST') throw e;
        const after = fs.lstatSync(subPath, { throwIfNoEntry: false });
        if (!after || after.isSymbolicLink() || !after.isDirectory()) {
          if (!holdsCatalogLease(leaseRec.lease, { now })) throw makeCatalogLeaseLostError(catDir, paths, env);
          throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Catalog subdirectory ' + subPath + ' was replaced concurrently.', { side: 'none', fix: 'Inspect ' + catDir + ' before retrying.' });
        }
      }
    }
  }
  const pruneExtra = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e?.code === 'ENOENT' && !holdsCatalogLease(leaseRec.lease, { now })) throw makeCatalogLeaseLostError(catDir, paths, env); throw e; }
    for (const e of entries) {
      const r = rel ? rel + '/' + e.name : e.name;
      if (!rel && (e.name === 'lock' || e.name === 'receipt.json')) continue;
      const full = path.join(dir, e.name), lst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!lst) continue;
      assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
      if (lst.isDirectory() && !lst.isSymbolicLink()) { if (keepRelDirs.has(r)) pruneExtra(full, r); else fs.rmSync(full, { recursive: true, force: true }); }
      else if (!keepRelFiles.has(r)) { try { fs.unlinkSync(full); } catch (e) { if (e?.code !== 'ENOENT') throw e; } }
    }
  };
  const writePinned = (f) => {
    onBeforeRestoreFile?.({ catalog: catDir, rel: f.rel, srcPath: f.srcPath, destPath: path.join(catDir, f.rel) });
    assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
    const destPath = path.join(catDir, f.rel);
    if (f.rel === 'source.json') { const cur = streamSha256RegularFile(destPath, { maxBytes: SOURCE_CAP }); if (cur.ok && cur.sha256 === f.sha256) return; }
    const tmpPath = path.join(path.dirname(destPath), '.gskills-rb-' + path.basename(f.rel) + '.tmp-' + randomBytes(6).toString('hex'));
    try {
      copyRegularFileStreamed(f.srcPath, tmpPath, { expectedDev: f.dev, expectedIno: f.ino, expectedSha256: f.sha256 });
      assertLeaseHeldOrBusy(leaseRec, catDir, lOpts);
      const curDst = fs.lstatSync(destPath, { throwIfNoEntry: false });
      if (curDst && curDst.isDirectory() && !curDst.isSymbolicLink()) fs.rmSync(destPath, { recursive: true, force: true });
      fs.renameSync(tmpPath, destPath);
    } catch (e) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      if (e?.code === 'ENOENT' && !holdsCatalogLease(leaseRec.lease, { now })) throw makeCatalogLeaseLostError(catDir, paths, env);
      throw e;
    }
  };
  const receiptFile = files.find((f) => f.rel === 'receipt.json') ?? null;
  for (const f of files) if (f !== receiptFile) writePinned(f);
  pruneExtra(catDir, '');
  if (receiptFile) writePinned(receiptFile);
  fsyncDirBestEffort(catDir);
}
