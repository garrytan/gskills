import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { IndexReader } from '../core/resolver.js';
import { GskillsError } from './errors.mjs';
import { readJson, sha256, treeDigest } from './util.mjs';

const markers = new Set(['stat-check', 'stale.stamp', 'build.log']);
const outputs = new Set(['index.bin', 'receipt.json', 'fingerprint.json', 'picker.json', 'vectors.bin']);
export const catalogFiles = [...markers, ...outputs, 'source.json', 'lock'];

export function isCatalog(entry) {
  return path.basename(path.dirname(entry.path)) === 'skill-index'
    && !entry.external_restore_parent && !['logs', 'sessions', 'router-spend.json', 'router-reservations.json'].includes(path.basename(entry.path));
}

function blocked(file) {
  return new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `Cannot safely replace ${file}. Your changes are kept.`, {
    fix: 'Save a copy outside the catalog, move any added files out of it, then run gskills rollback --dry-run.',
  });
}

function filesIn(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw blocked(dir);
  const files = fs.readdirSync(dir);
  for (const name of files) {
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) throw blocked(file);
  }
  return files.filter(name => name !== 'lock');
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
  return { digest: treeDigest(hashes), receipt: valid ? receipt : null };
}

function installedKind(entry) {
  const name = path.basename(entry.path);
  if (name === 'claude-code-plugins') return 'claude_plugins';
  if (['codex-user', 'claude-code-user', 'hermes-user', 'gemini-user', 'gskills-pi-user', 'openclaw-user', 'muse-user'].includes(name)) return 'dir';
  return entry.catalog_kind;
}

export function catalogDigest(entry, stamp) {
  try {
    const { digest, receipt } = inspect(entry, filesIn(entry.path));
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

function checkCatalog(entry, files, missing, { force, status }) {
  if (missing && (entry.after === null || entry.after === undefined)) return treeDigest({});
  if (missing) {
    if (!entry.existed && force) return treeDigest({});
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `The catalog folder ${entry.path} is missing.`, {
      fix: entry.existed ? 'Recover the missing folder before retrying rollback.' : 'If you meant to remove it, run gskills rollback --force.',
    });
  }
  if (entry.after === null || entry.after === 'busy') throw blocked(entry.path);
  const { digest, receipt } = inspect(entry, files);
  const kind = installedKind(entry);
  for (const file of files) {
    if (markers.has(file) || outputs.has(file)) continue;
    if (file === 'source.json' && kind === 'json' && receipt?.catalog.source.kind === 'json') continue;
    throw blocked(path.join(entry.path, file));
  }
  if (entry.after === digest && files.every(name => markers.has(name))) return digest;
  if (!entry.existed && entry.after === undefined && ['running', 'failed', 'rolling_back'].includes(status)
      && !files.includes('receipt.json')) {
    if (!files.every(name => markers.has(name)) && !['dir', 'claude_plugins', 'bundled'].includes(kind)) throw blocked(entry.path);
    validateOutputs(entry.path, files, null);
    return digest;
  }
  if (!receipt || kind !== receipt.catalog.source.kind
      || (entry.after !== digest && entry.after !== undefined && entry.catalog_generation != null && !(receipt.build.generation > entry.catalog_generation))) {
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
  const holder = readLease(lease.file);
  if (!holder || holder.token !== lease.token || Date.now() > holder.expires_ms) throw busy(lease.file, holder);
}

export function withCatalogLeases(entries, dryRun, run) {
  const leases = new Map();
  try {
    for (const entry of entries.filter(isCatalog)) {
      const dir = entry.path;
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw blocked(dir);
      if (!stat && !dryRun) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, 'lock');
      const token = acquire(file, dryRun);
      const lease = { file, token, missing: !stat, removeEmpty: !stat };
      leases.set(entry, lease);
      if (!dryRun) assertHeld(lease);
    }
    return run(leases);
  } finally {
    if (!dryRun) for (const [entry, lease] of leases) {
      if (readLease(lease.file)?.token !== lease.token) continue;
      fs.unlinkSync(lease.file);
      if (lease.removeEmpty) {
        try { fs.rmdirSync(entry.path); } catch {}
      }
    }
  }
}

export function validateCatalog(entry, lease, options) {
  const files = lease.missing && !lease.token ? [] : filesIn(entry.path);
  if (entry.catalog_restore) {
    checkRecovery(entry, files);
    return;
  }
  const digest = checkCatalog(entry, files, lease.missing && !files.length, options);
  if (lease.digest !== undefined && lease.digest !== digest) throw blocked(entry.path);
  lease.digest = digest;
  if (entry.existed && entry.backup && fs.existsSync(entry.backup)) filesIn(entry.backup);
}

function snapshot(dir, files) {
  return Object.fromEntries(files.filter(name => !markers.has(name)).map(name => [name, sha256(fs.readFileSync(path.join(dir, name)))]));
}

function withoutMarkers(hashes) {
  return Object.fromEntries(Object.entries(hashes).filter(([name]) => !markers.has(name)));
}

function checkedBackups(entry, prior) {
  if (!entry.existed) return [];
  const backups = entry.backup && fs.existsSync(entry.backup) ? filesIn(entry.backup).filter(name => !markers.has(name)) : null;
  if (!backups || treeDigest(snapshot(entry.backup, backups)) !== treeDigest(prior)) {
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', `The saved catalog backup ${entry.backup} changed or is incomplete.`, {
      fix: 'Recover the missing or changed backup files from a known good copy before retrying rollback.',
    });
  }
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
    if (!markers.has(name)) continue;
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) throw blocked(file);
    assertHeld(lease);
    fs.unlinkSync(file);
  }
}

export function restoreCatalog(entry, lease, save) {
  const dir = entry.path;
  const files = filesIn(dir);
  assertHeld(lease);
  if (!entry.catalog_restore) {
    const original = snapshot(dir, files);
    if (treeDigest(original) !== lease.digest) throw blocked(dir);
    entry.catalog_restore = {
      stage: randomBytes(12).toString('hex'),
      original,
      prior: entry.existed ? snapshot(entry.backup, filesIn(entry.backup)) : {},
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
    assertHeld(lease);
    fs.renameSync(path.join(dir, name), path.join(displaced, name));
    moved[name] = original[name];
  }
  for (const name of backups) {
    if (prior[name] === live[name]) continue;
    assertHeld(lease);
    fs.copyFileSync(path.join(entry.backup, name), path.join(dir, name), fs.constants.COPYFILE_EXCL);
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
