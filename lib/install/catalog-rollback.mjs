import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { IndexReader } from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { readJson, sha256, treeDigest } from './util.mjs';

const markers = new Set(['stat-check', 'stale.stamp', 'build.log']);
const ephemeral = /^(?:\.(?:stat-check|stale\.stamp|build\.log)\.tmp-|lock\.)[0-9a-f]{12}$/;
const orphanOutputTemp = /^\.(?:index\.bin|receipt\.json|fingerprint\.json|picker\.json|vectors\.bin)\.tmp-[0-9a-f]{12}$/;
const isMarker = name => markers.has(name) || ephemeral.test(name);
const outputs = new Set(['index.bin', 'receipt.json', 'fingerprint.json', 'picker.json', 'vectors.bin']);
export const catalogFiles = [...markers, ...outputs, 'source.json', 'lock'];

export function isCatalog(entry) {
  return path.basename(path.dirname(entry.path)) === 'skill-index'
    && !entry.external_restore_parent && Boolean(installedKind(entry) || entry.catalog_restore || entry.catalog_before);
}

export function checkCatalogParent(dir) {
  const parent = path.dirname(dir);
  const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw blocked(parent);
}

function blocked(file) {
  return new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `Cannot safely replace ${file}. Your changes are kept.`, {
    fix: 'Save a copy outside the catalog, move any added files out of it, then run gskills rollback --dry-run.',
  });
}

function filesIn(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw blocked(dir);
  return fs.readdirSync(dir).filter(name => {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && (name === 'lock' || isMarker(name))) return false;
    if (!stat?.isFile()) throw blocked(file);
    return name !== 'lock';
  });
}

function inspect(entry, files, dir = entry.path) {
  const hashes = snapshot(dir, files);
  let receipt;
  try { receipt = readJson(path.join(dir, 'receipt.json')); } catch {}
  const catalog = path.basename(entry.path);
  const kind = receipt?.catalog?.source?.kind;
  const valid = receipt?.schema_version === 1 && receipt.catalog?.name === catalog && ['dir', 'claude_plugins', 'bundled', 'json'].includes(kind)
    && typeof receipt.catalog.catalog_hash === 'string' && /^[a-f0-9]{64}$/.test(receipt.catalog.catalog_hash)
    && Number.isSafeInteger(receipt.build?.generation) && receipt.build.generation > 0
    && hashes['index.bin'] && hashes['index.bin'] === receipt.index?.index_hash;
  return { hashes, digest: treeDigest(hashes), receipt: valid ? receipt : null };
}

function installedKind(entry) {
  const name = path.basename(entry.path);
  if (name === 'claude-code-plugins') return 'claude_plugins';
  if (['codex-user', 'claude-code-user', 'hermes-user', 'gemini-user', 'gskills-pi-user', 'openclaw-user', 'muse-user'].includes(name)) return 'dir';
  return entry.catalog_kind;
}

export function catalogDigest(entry, stamp, dir = entry.path) {
  try {
    const { digest, receipt } = inspect(entry, filesIn(dir), dir);
    if (stamp && receipt) {
      entry.catalog_kind = installedKind(entry) ?? receipt.catalog.source.kind;
      entry.catalog_generation = receipt.build?.generation;
    }
    return digest;
  } catch { return 'busy'; }
}

function exactKeys(obj, keys) {
  return obj && typeof obj === 'object' && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
}

function validFingerprint(doc, receipt) {
  const stat = row => Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' && Number.isFinite(row[1]) && Number.isFinite(row[2]);
  const fp = doc?.fingerprint;
  return exactKeys(doc, ['fingerprint', 'routing']) && (doc.routing === null || stat(doc.routing))
    && exactKeys(fp, ['dirs', 'files']) && Array.isArray(fp.files) && fp.files.every(stat)
    && Array.isArray(fp.dirs) && fp.dirs.every(row => Array.isArray(row) && typeof row[0] === 'string'
      && Number.isFinite(row[1]) && (row.length === 2 || (row.length === 3 && typeof row[2] === 'string')))
    && (!receipt || sha256(JSON.stringify(fp)) === receipt.catalog.fingerprint_sha256);
}

function validateOutputs(dir, files, receipt) {
  let file;
  try {
    if (files.includes('fingerprint.json')) {
      file = path.join(dir, 'fingerprint.json');
      if (!validFingerprint(readJson(file), receipt)) throw blocked(file);
    }
    let count = receipt?.catalog.skill_count;
    if (files.includes('index.bin')) {
      file = path.join(dir, 'index.bin');
      const reader = IndexReader.open(file);
      try {
        const end = Math.max(...Object.values(reader.header.sections).map(([offset, length]) => offset + length));
        if (fs.statSync(file).size !== Math.ceil(end / 8) * 8 || (receipt && count !== reader.header.n_skills)) throw blocked(file);
        count = reader.header.n_skills;
      } finally { reader.close(); }
    }
    let hash = receipt?.catalog.catalog_hash;
    if (files.includes('picker.json')) {
      file = path.join(dir, 'picker.json');
      const picker = readJson(file);
      if (!exactKeys(picker, ['v', 'catalog_hash', 'prompt_version', 'skills']) || picker.v !== 1
        || !Number.isInteger(picker.prompt_version) || picker.prompt_version < 1
        || !/^[a-f0-9]{64}$/.test(picker.catalog_hash) || (hash && picker.catalog_hash !== hash)
        || !Array.isArray(picker.skills) || picker.skills.length !== count
        || !picker.skills.every(row => Array.isArray(row) && row.length === 2 && row.every(s => typeof s === 'string'))) throw blocked(file);
      hash = picker.catalog_hash;
    }
    if (files.includes('vectors.bin')) {
      file = path.join(dir, 'vectors.bin');
      const b = fs.readFileSync(file);
      const end = 8 + b.readUInt32LE(4);
      const h = JSON.parse(b.subarray(8, end));
      if (b.subarray(0, 4).toString() !== 'GSV1' || !exactKeys(h, ['v', 'catalog_hash', 'model', 'dims', 'text', 'ids'])
        || h.v !== 1 || h.text !== 'v1' || !/^[a-f0-9]{64}$/.test(h.catalog_hash) || (hash && hash !== h.catalog_hash)
        || typeof h.model !== 'string' || !h.model || !Number.isInteger(h.dims) || h.dims < 1
        || (receipt && (h.model !== receipt.vectors?.model || h.dims !== receipt.vectors.dims))
        || !Array.isArray(h.ids) || h.ids.length !== count || !h.ids.every(id => typeof id === 'string')
        || b.length !== Math.ceil(end / 4) * 4 + h.ids.length * h.dims * 4) throw blocked(file);
    }
  } catch { throw blocked(file); }
}

function backupError(entry) {
  return new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `The saved catalog backup ${entry.backup ?? entry.path} changed or is incomplete.`, {
    fix: 'Recover the missing or changed backup files from a known good copy before retrying rollback.',
  });
}

function verifyBackup(entry) {
  if (!entry.existed) return {};
  if (!entry.backup || !fs.existsSync(entry.backup)) throw backupError(entry);
  const files = filesIn(entry.backup);
  const { hashes, digest, receipt } = inspect(entry, files, entry.backup);
  if (entry.catalog_before) {
    if (entry.catalog_before !== digest) throw backupError(entry);
  } else {
    if (!receipt || receipt.catalog.source.kind !== installedKind(entry) || !files.includes('picker.json')
        || (receipt.catalog.fingerprint_sha256 && !files.includes('fingerprint.json'))
        || (receipt.vectors?.model && !files.includes('vectors.bin'))) throw backupError(entry);
    try { validateOutputs(entry.backup, files, receipt); } catch { throw backupError(entry); }
  }
  return hashes;
}

function checkCatalog(entry, files, missing, prior, { force, status }) {
  if (files.every(isMarker) && (entry.existed || !missing || entry.after == null)) return treeDigest({});
  if (missing) {
    if (force) return treeDigest({});
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `The catalog folder ${entry.path} is missing.`, {
      fix: 'If you meant to remove it, run gskills rollback --force.',
    });
  }
  if (entry.after === null) throw blocked(entry.path);
  const { digest, receipt, hashes } = inspect(entry, files);
  const kind = installedKind(entry);
  for (const file of files) {
    if (isMarker(file) || outputs.has(file)) continue;
    if (file === 'source.json' && kind === 'json' && receipt?.catalog.source.kind === 'json') continue;
    const full = path.join(entry.path, file);
    if (orphanOutputTemp.test(file)) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `Cannot safely replace ${entry.path}: an incomplete temporary index file (${full}) was left in the catalog. Nothing was deleted.`, {
        fix: `Confirm no skill index build is running, inspect ${full} and move or remove it outside the catalog, then run gskills rollback --dry-run.`,
        context: { catalog: entry.path, file: full, reason: 'orphaned_builder_temp' },
      });
    }
    throw blocked(full);
  }
  const interrupted = entry.after === undefined && ['running', 'failed', 'rolling_back'].includes(status);
  const busyUpgrade = entry.existed && entry.after === 'busy';
  if (busyUpgrade && digest === treeDigest(prior)) return digest;
  if ((interrupted || busyUpgrade) && hashes['receipt.json'] === prior['receipt.json']) {
    if (!['dir', 'claude_plugins', 'bundled'].includes(kind)) throw blocked(entry.path);
    const published = files.filter(name => name === 'index.bin' || hashes[name] !== prior[name]);
    validateOutputs(entry.path, published, null);
    return digest;
  }
  if (!receipt || kind !== receipt.catalog.source.kind || (entry.after === 'busy' && !entry.existed)
      || (!busyUpgrade && entry.after !== digest && entry.after !== undefined && entry.catalog_generation != null && !(receipt.build.generation > entry.catalog_generation))) {
    throw blocked(entry.path);
  }
  validateOutputs(entry.path, files, receipt);
  return digest;
}

function readLease(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw blocked(file);
  let record;
  try { record = readJson(file); } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (!(e instanceof SyntaxError)) throw e;
  }
  if (typeof record?.token === 'string' && typeof record.expires_ms === 'number') return record;
  return { expires_ms: stat.mtimeMs + 60_000 };
}

function busy(file, holder) {
  const seconds = Math.max(0, Math.ceil(((holder?.expires_ms ?? Date.now()) - Date.now()) / 1000));
  const purpose = holder?.purpose ?? 'unidentified writer';
  const pid = holder?.pid ?? 'unknown';
  return new GskillsError('GSKILLS_ROLLBACK_BUSY', `Catalog ${path.dirname(file)} is busy (${purpose}, pid ${pid}, lease expires in ${seconds} s).`, {
    fix: `Wait for the writer to finish, then run gskills rollback --dry-run. Retry up to 3 times. Do not delete the lock.`,
    context: { purpose, pid, expires_in_seconds: seconds },
  });
}

function acquire(file, dryRun) {
  const holder = readLease(file);
  const now = Date.now();
  if (holder && now <= holder.expires_ms) throw busy(file, holder);
  if (dryRun) return;
  const token = randomBytes(16).toString('hex');
  const record = { v: 1, token, host: hostname(), pid: process.pid, purpose: 'rollback', generation: 0, acquired_ms: now, expires_ms: now + 120_000 };
  const target = holder ? file + '.' + randomBytes(6).toString('hex') : file;
  try {
    fs.writeFileSync(target, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
  } catch (e) {
    if (e.code === 'EEXIST') throw busy(file, readLease(file));
    throw e;
  }
  if (holder) {
    try {
      const current = readLease(file);
      if (current?.token !== holder.token || current?.expires_ms !== holder.expires_ms) throw busy(file, current);
      fs.renameSync(target, file);
    } finally { fs.rmSync(target, { force: true }); }
  }
  return token;
}

export function assertHeld(lease) {
  checkCatalogParent(path.dirname(lease.file));
  const holder = readLease(lease.file);
  if (!holder || holder.token !== lease.token || Date.now() > holder.expires_ms) throw busy(lease.file, holder);
  return holder;
}

export function renewLease(lease) {
  const holder = assertHeld(lease);
  const now = Date.now();
  if (holder.expires_ms - now > 60_000) return;
  const tmp = lease.file + '.' + randomBytes(6).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify({ ...holder, expires_ms: now + 120_000 }), { flag: 'wx', mode: 0o600, flush: true });
  try {
    assertHeld(lease);
    fs.renameSync(tmp, lease.file);
    assertHeld(lease);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function withCatalogLeases(entries, dryRun, run) {
  const leases = new Map();
  try {
    for (const entry of entries.filter(isCatalog)) {
      const dir = entry.path;
      checkCatalogParent(dir);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw blocked(dir);
      if (!stat && !dryRun) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, 'lock');
      let token;
      try { token = acquire(file, dryRun); } catch (e) {
        if (!stat && !dryRun) { try { fs.rmdirSync(dir); } catch {} }
        throw e;
      }
      const lease = { file, token, missing: !stat, removeEmpty: !stat };
      leases.set(entry, lease);
      if (!dryRun) assertHeld(lease);
    }
    return run(leases);
  } finally {
    if (!dryRun) for (const [entry, lease] of leases) {
      try {
        checkCatalogParent(entry.path);
        if (readLease(lease.file)?.token !== lease.token) continue;
        fs.unlinkSync(lease.file);
        if (lease.removeEmpty) fs.rmdirSync(entry.path);
      } catch {}
    }
  }
}

export function validateCatalog(entry, lease, options = {}) {
  checkCatalogParent(entry.path);
  const files = lease.missing && !lease.token ? [] : filesIn(entry.path);
  if (entry.catalog_restore) {
    checkRecovery(entry, files);
    return;
  }
  const prior = verifyBackup(entry);
  if (lease.prior && treeDigest(lease.prior) !== treeDigest(prior)) throw backupError(entry);
  lease.prior = prior;
  const digest = checkCatalog(entry, files, lease.missing && !files.length, prior, options);
  if (lease.digest !== undefined && lease.digest !== digest) throw blocked(entry.path);
  lease.digest = digest;
}

function snapshot(dir, files) {
  return Object.fromEntries(files.filter(name => !isMarker(name)).map(name => [name, sha256(fs.readFileSync(path.join(dir, name)))]));
}

function withoutMarkers(hashes) {
  return Object.fromEntries(Object.entries(hashes).filter(([name]) => !isMarker(name)));
}

function checkedBackups(entry, prior) {
  if (!entry.existed) return [];
  const backups = entry.backup && fs.existsSync(entry.backup) ? filesIn(entry.backup).filter(name => !isMarker(name)) : null;
  if (!backups || treeDigest(snapshot(entry.backup, backups)) !== treeDigest(prior)) throw backupError(entry);
  return backups;
}

function checkRecovery(entry, files) {
  const { original, stage } = entry.catalog_restore;
  const prior = withoutMarkers(entry.catalog_restore.prior);
  const live = snapshot(entry.path, files);
  if (stage === null) {
    if (treeDigest(live) !== treeDigest(prior)) throw blocked(entry.path);
    return;
  }
  if (!/^[0-9a-f]{24}$/.test(stage)) throw blocked(entry.path);
  const dir = path.join(path.dirname(entry.path), '.gskills-restore-' + stage);
  const moved = fs.lstatSync(dir, { throwIfNoEntry: false }) ? snapshot(dir, filesIn(dir)) : {};
  for (const [name, hash] of Object.entries(moved)) {
    if (original[name] !== hash) throw blocked(dir);
  }
  for (const [name, hash] of Object.entries(live)) {
    if (prior[name] !== hash && (Object.hasOwn(moved, name) || original[name] !== hash)) throw blocked(path.join(entry.path, name));
  }
  return { dir, live, moved, prior, backups: checkedBackups(entry, prior) };
}

function discardMarkers(dir, files, lease) {
  for (const name of files) {
    if (!isMarker(name)) continue;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) throw blocked(file);
    assertHeld(lease);
    try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function restoreCatalog(entry, lease, save) {
  const dir = entry.path;
  renewLease(lease);
  const files = filesIn(dir);
  if (!entry.catalog_restore) {
    const original = snapshot(dir, files);
    if (treeDigest(original) !== lease.digest) throw blocked(dir);
    entry.catalog_restore = {
      stage: randomBytes(12).toString('hex'),
      original,
      prior: lease.prior,
    };
    save();
  }
  const recovery = checkRecovery(entry, files);
  if (!recovery) {
    discardMarkers(dir, files, lease);
    lease.removeEmpty = !entry.existed;
    return;
  }
  const { dir: displaced, live, moved, prior, backups } = recovery;
  const { original } = entry.catalog_restore;
  if (!fs.existsSync(displaced)) fs.mkdirSync(displaced, { mode: 0o700 });
  for (const name of Object.keys(live)) {
    if (prior[name] === live[name]) continue;
    renewLease(lease);
    fs.renameSync(path.join(dir, name), path.join(displaced, name));
    moved[name] = original[name];
  }
  if (backups.length) {
    const staging = fs.mkdtempSync(path.join(path.dirname(dir), '.gskills-copy-'));
    try {
      for (const name of backups) {
        if (prior[name] === live[name]) continue;
        const staged = path.join(staging, name);
        const target = path.join(dir, name);
        fs.copyFileSync(path.join(entry.backup, name), staged, fs.constants.COPYFILE_EXCL);
        if (sha256(fs.readFileSync(staged)) !== prior[name]) throw backupError(entry);
        renewLease(lease);
        if (fs.lstatSync(target, { throwIfNoEntry: false })) throw blocked(target);
        fs.renameSync(staged, target);
      }
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
  }
  assertHeld(lease);
  const finalFiles = filesIn(dir);
  if (treeDigest(snapshot(dir, finalFiles)) !== treeDigest(prior)) throw blocked(dir);
  discardMarkers(dir, finalFiles, lease);
  discardMarkers(displaced, filesIn(displaced), lease);
  for (const name of Object.keys(moved)) {
    const file = path.join(displaced, name);
    if (!fs.lstatSync(file).isFile() || sha256(fs.readFileSync(file)) !== original[name]) throw blocked(file);
    assertHeld(lease);
    fs.unlinkSync(file);
  }
  fs.rmdirSync(displaced);
  entry.catalog_restore.stage = null;
  save();
  lease.removeEmpty = !entry.existed;
}
