import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { unifiedDiff } from '../gate/safety-diff.mjs';
import { pluginSkills } from './claude.mjs';
import { EXITS, GskillsError, scrubErrorText } from './errors.mjs';
import { FOLDER_HOST_DIGEST_V2, inventoryDigest } from './folder-host.mjs';
import { SHARED } from './gbrain.mjs';
import { classifyJournal, formatHostStepsFix, snapshotJournalFile } from './journal.mjs';
import { GBRAIN_ISSUES_URL, isLockedUpstreamGbrainSkill } from './locked-upstream.mjs';
import { validSkillName } from './merge-core.mjs';
import { hostKeepLocalFile } from './mine-host.mjs';
import { privateSourcesFile } from './mine-track.mjs';
import { RECEIPT_SCHEMA } from './receipt.mjs';
import { collectDiscoveryRootsDetailed, readSyncStateWithStatus } from './sync-discovery.mjs';
import { bunCommand, EXCLUDED_REPO_SKILL_DIRS, homeCommand, JUNK, parseFrontmatter, readRegularFileBounded, sha256, shellQuote, treeDigest } from './util.mjs';

export const MAX_SKILL_FILES = 200, MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024, MAX_SKILL_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_CHANGED_TEXT_FILE_BYTES = 48 * 1024, MAX_DIFF_CHARS = 52_000, MAX_EXTRA_DIR_DEPTH = 6, MAX_EXTRA_DIR_NODES = 2_000, MAX_ROOT_TOP_ENTRIES = 500;
const MAX_GIT_OBJ_BYTES = 16 << 20, SKIP_WALK_DIRS = new Set(['node_modules', '.venv', '__pycache__', '.cache']), SHARED_SET = new Set(SHARED);
export const MANAGED_MIRROR_ROOTS = new Set(['installed', 'claude-plugin', 'openclaw-workspace']);
export function isManagedMirrorGroup(differing) {
  if (!Array.isArray(differing) || differing.length <= 1) return true;
  const first = differing[0];
  if (!first?.digest || first.state === 'broken_or_symlinked') return false;
  return differing.every((r) =>
    MANAGED_MIRROR_ROOTS.has(r.root_kind) &&
    r.digest === first.digest &&
    r.state === first.state &&
    r.base_status === first.base_status &&
    r.kept_local_or_excluded === first.kept_local_or_excluded,
  );
}
const PACK_TYPES = { 1: 'commit', 2: 'tree', 3: 'blob' }, UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const RECONCILE_HELP =
  'Usage: gskills reconcile status [<skill>] [--diff] [--from <skill-dir>] [--root <dir>] [--json]\n' +
  'Pure read-only drift inspection comparing installed and harness skill copies against verified app/skills/.\n' +
  'Options: --diff (requires <skill>), --from <skill-dir>, --root <dir> (repeatable), --json, -h/--help.\n' +
  'Exits: 0 clean & complete, 2 usage, 4 partial/incoherent, 7 stale mid-scan change, 1 error.';

const tryRealPath = (p) => { if (!p) return null; try { return fs.realpathSync(p); } catch { return null; } };
const realPathOrResolve = (p) => tryRealPath(p) ?? path.resolve(p);
const isWithin = (parentReal, childReal) => Boolean(parentReal && childReal && (childReal === parentReal || childReal.startsWith(parentReal.endsWith(path.sep) ? parentReal : parentReal + path.sep)));
const decodeUtf8Strict = (buf) => { if (buf.includes(0)) return null; try { return UTF8_STRICT.decode(buf); } catch { return null; } };
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const lstatSafe = (p) => { try { return { ok: true, st: fs.lstatSync(p) }; } catch (e) { return e?.code === 'ENOENT' ? { ok: true, st: null } : { ok: false, st: null, code: e?.code ?? 'EACCES' }; } };

export function readSkillSnapshot(dir, { loadText = false, managedRootsReal = [], slug = null, excludeTopDirs = null } = {}) {
  const fail = (reason, extra = {}) => ({ ok: false, reason, dir, real: null, root_linked: false, files: {}, digest: null, ...extra });
  const rootRes = lstatSafe(dir);
  if (!rootRes.ok) return fail('unreadable_file', { code: rootRes.code });
  if (!rootRes.st) return fail('missing');
  let rootLinked = false, walkRoot;
  if (rootRes.st.isSymbolicLink()) {
    rootLinked = true; walkRoot = tryRealPath(dir);
    if (!walkRoot) return fail('root_is_symlink', { root_linked: true });
    if (managedRootsReal.some((m) => (slug ? walkRoot === path.join(m, slug) : isWithin(m, walkRoot)))) return { ok: true, skipped_managed_pointer: true, dir, real: walkRoot, root_linked: true, files: {}, digest: null };
    try { if (!fs.statSync(walkRoot).isDirectory()) return fail('root_is_symlink', { real: walkRoot, root_linked: true }); } catch { return fail('root_is_symlink', { real: walkRoot, root_linked: true }); }
  } else if (!rootRes.st.isDirectory()) return fail('not_a_directory');
  else if (!(walkRoot = tryRealPath(dir))) return fail('unreadable_file');

  const files = Object.create(null), dirs = [], symlinks = [], specialEntries = [], unreadableEntries = [];
  let fileCount = 0, dirCount = 0, totalBytes = 0, exceedsSizeCaps = false, capReason = null, frontmatterName = null;
  const walk = (cur, relPrefix) => {
    if (exceedsSizeCaps) return;
    if (++dirCount > MAX_SKILL_FILES * 4) { exceedsSizeCaps = true; capReason = capReason ?? 'too_many_dirs'; return; }
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (e) { unreadableEntries.push({ path: relPrefix || '.', code: e?.code ?? 'EACCES' }); return; }
    for (const e of entries) {
      if (exceedsSizeCaps) return;
      const full = path.join(cur, e.name), rel = relPrefix ? relPrefix + '/' + e.name : e.name, lstRes = lstatSafe(full);
      if (!lstRes.ok || !lstRes.st) { unreadableEntries.push({ path: rel, code: lstRes.code ?? 'ENOENT' }); continue; }
      const lst = lstRes.st;
      if (lst.isSymbolicLink()) { symlinks.push(rel); continue; }
      if (!relPrefix && !excludeTopDirs && e.name === '.git' && (lst.isDirectory() || lst.isFile())) continue;
      if (lst.isDirectory()) { if (!relPrefix && excludeTopDirs?.has(e.name)) continue; dirs.push(rel); walk(full, rel); continue; }
      if (!lst.isFile()) { specialEntries.push({ path: rel, kind: lst.isFIFO() ? 'fifo' : 'special' }); continue; }
      if (JUNK.has(e.name)) continue;
      if (++fileCount > MAX_SKILL_FILES) { exceedsSizeCaps = true; capReason = capReason ?? 'too_many_files'; return; }
      const raw = readRegularFileBounded(full, { maxBytes: MAX_SNAPSHOT_FILE_BYTES });
      if (!raw.ok) {
        if (raw.reason === 'symlink') symlinks.push(rel);
        else if (raw.reason === 'fifo' || raw.reason === 'not_regular_file' || raw.reason === 'directory') specialEntries.push({ path: rel, kind: raw.reason });
        else if (raw.reason === 'too_large') { exceedsSizeCaps = true; capReason = capReason ?? 'file_too_large'; return; }
        else unreadableEntries.push({ path: rel, code: raw.code ?? raw.reason });
        continue;
      }
      if ((totalBytes += raw.size) > MAX_SKILL_TOTAL_BYTES) { exceedsSizeCaps = true; capReason = capReason ?? 'total_too_large'; return; }
      const decoded = decodeUtf8Strict(raw.buffer), isBinary = decoded === null;
      if (rel === 'SKILL.md' && !isBinary) { const nm = parseFrontmatter(decoded.replace(/^\uFEFF/, '').slice(0, 8192)).name; frontmatterName = typeof nm === 'string' && nm.trim() ? nm.trim() : null; }
      files[rel] = { sha256: sha256(raw.buffer), bytes: raw.size, mode: (raw.stat?.mode ?? lst.mode) & 0o777, binary: isBinary, ...(loadText && !isBinary ? { text: decoded } : {}) };
    }
  };
  walk(walkRoot, '');
  const hasSkillMd = Object.prototype.hasOwnProperty.call(files, 'SKILL.md');
  const reason = symlinks.length ? 'contains_symlink' : specialEntries.length ? 'special_entry' : unreadableEntries.length ? 'unreadable_file' : exceedsSizeCaps ? 'exceeds_size_caps' : !hasSkillMd ? 'missing_skill_md' : null;
  const digest = reason === null ? treeDigest(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.sha256]))) : null;
  return { ok: reason === null, reason, dir, real: walkRoot, root_linked: rootLinked, files, dirs, file_count: fileCount, total_bytes: totalBytes, digest, has_skill_md: hasSkillMd, frontmatter_name: frontmatterName, has_symlink: symlinks.length > 0, symlinks, special_entries: specialEntries, unreadable_entries: unreadableEntries, exceeds_size_caps: exceedsSizeCaps, cap_reason: capReason };
}

export function evaluateDiffability(baseSnap, copySnap, slug) {
  if (!validSkillName(slug)) return { ok: false, reason: 'invalid_slug', diff: null };
  if (!copySnap?.ok || copySnap.skipped_managed_pointer) return { ok: false, reason: copySnap?.reason ?? 'unreadable_file', diff: null };
  if (copySnap.frontmatter_name && copySnap.frontmatter_name !== slug) return { ok: false, reason: 'name_mismatch', diff: null };
  if (!baseSnap?.ok) return { ok: false, reason: 'upstream_unverified', diff: null };
  const baseText = Object.create(null), copyText = Object.create(null);
  for (const rel of [...new Set([...Object.keys(baseSnap.files), ...Object.keys(copySnap.files)])].sort()) {
    const b = baseSnap.files[rel], c = copySnap.files[rel];
    if (b && c && b.sha256 === c.sha256) continue;
    if (b?.binary || c?.binary) return { ok: false, reason: 'binary_file_changed', file: rel, diff: null };
    if ((b && b.bytes > MAX_CHANGED_TEXT_FILE_BYTES) || (c && c.bytes > MAX_CHANGED_TEXT_FILE_BYTES)) return { ok: false, reason: 'diff_too_large', file: rel, diff: null };
    if (b) { if (typeof b.text !== 'string') return { ok: false, reason: 'binary_file_changed', file: rel, diff: null }; baseText[rel] = b.text; }
    if (c) { if (typeof c.text !== 'string') return { ok: false, reason: 'binary_file_changed', file: rel, diff: null }; copyText[rel] = c.text; }
  }
  const diff = unifiedDiff(baseText, copyText);
  if (copySnap.digest !== baseSnap.digest && !diff.files.some((f) => f.status === 'added' || f.status === 'removed' || f.hunks.length > 0)) return { ok: false, reason: 'whitespace_or_eol_only', diff };
  if (diff.text.length > MAX_DIFF_CHARS) return { ok: false, reason: 'diff_too_large', diff: null };
  return { ok: true, reason: null, diff };
}

function isInstallLockAlive(paths) {
  const raw = readRegularFileBounded(path.join(paths.gskills, 'install.lock'), { maxBytes: 4096, encoding: 'utf8' });
  const first = raw.ok ? (raw.text.trim().split('\n')[0]?.trim() ?? '') : '', pid = /^\d+$/.test(first) ? Number(first) : 0;
  if (pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function interruptedInstallNextAction(paths, env, receipt) {
  const srcPath = typeof receipt?.source?.path === 'string' && receipt.source.path.trim() ? receipt.source.path.trim() : null;
  if (srcPath && !isWithin(realPathOrResolve(paths.gskills), realPathOrResolve(srcPath)) && fs.existsSync(path.join(srcPath, 'install.mjs'))) {
    const custom = realPathOrResolve(paths.gskills) !== realPathOrResolve(path.join(paths.home, '.gskills'));
    return (custom ? 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' ' : '') + bunCommand('bun', path.join(srcPath, 'install.mjs')) + ' --resume';
  }
  return homeCommand(paths, env, 'rollback --dry-run') + ' (or re-run install.mjs --resume from a gskills checkout or release tarball)';
}

function tryReadJsonBounded(filePath, maxBytes) {
  const raw = readRegularFileBounded(filePath, { maxBytes, encoding: 'utf8' });
  if (!raw.ok) return { ok: false, reason: raw.reason, raw: null, value: null };
  try {
    const value = JSON.parse(raw.text);
    return value && typeof value === 'object' && !Array.isArray(value) ? { ok: true, reason: null, raw: raw.text, value } : { ok: false, reason: 'invalid_shape', raw: raw.text, value: null };
  } catch { return { ok: false, reason: 'invalid_json', raw: raw.text, value: null }; }
}

export function verifyInstallCoherence(paths, env = process.env) {
  const [stateRead, receiptRead, manifestRead] = [tryReadJsonBounded(paths.state, 8 << 20), tryReadJsonBounded(paths.receipt, 16 << 20), tryReadJsonBounded(paths.manifest, 32 << 20)];
  const [state, receipt, manifest] = [stateRead, receiptRead, manifestRead].map((r) => (r.ok ? r.value : null));
  const fail = (coherence_reason, coherence_next_action, doctor_code, retries_safe = 0) => ({ install_coherent: false, coherence_reason, coherence_next_action, doctor_code, retries_safe, state, receipt, manifest });

  const jCl = classifyJournal(paths);
  if (jCl.state === 'install_interrupted') return jCl.journal?.status === 'running' && isInstallLockAlive(paths)
    ? fail('install_running_now', 'Wait for the active gskills install to finish, then re-run.', 'GSKILLS_PARTIAL_INSTALL', 3)
    : fail('install_in_progress', interruptedInstallNextAction(paths, env, receipt), 'GSKILLS_PARTIAL_INSTALL');
  if (jCl.state === 'rollback_in_progress') return fail('rollback_in_progress', homeCommand(paths, env, 'rollback'), 'GSKILLS_PARTIAL_INSTALL');
  if (jCl.state === 'rollback_incomplete') return fail('rollback_incomplete', formatHostStepsFix(jCl.journal?.unhandled_ops ?? [], paths, env), 'GSKILLS_PARTIAL_INSTALL');
  if (jCl.state === 'untrusted') return fail('journal_untrusted', 'Inspect ' + paths.journal + ' or run ' + homeCommand(paths, env, 'rollback --quarantine-journal --yes'), 'GSKILLS_PARTIAL_INSTALL');
  if (!stateRead.ok && stateRead.reason === 'missing') throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', { side: 'none', fix: 'Run install.mjs from a gskills checkout.' });
  if (!stateRead.ok) return fail('state_unreadable', homeCommand(paths, env, 'rollback --dry-run') + ' (or run install.mjs again from your gskills checkout)', 'GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
  if (!receiptRead.ok) return fail(receiptRead.reason === 'missing' ? 'receipt_missing' : 'receipt_unreadable', 'Run install.mjs again from your gskills checkout to write a receipt.', receiptRead.reason === 'missing' ? 'GSKILLS_DOCTOR_NO_RECEIPT' : 'GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
  const { receipt_sha256: sealed, ...body } = receipt;
  if (receipt.schema_version !== RECEIPT_SCHEMA || sealed !== sha256(JSON.stringify(body))) return fail('receipt_seal_invalid', 'Run install.mjs again from your gskills checkout to write a new receipt.', 'GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
  if (state.receipt_id !== receipt.id) return fail('receipt_id_mismatch', 'Run install.mjs again from your gskills checkout to write a receipt for what is installed.', 'GSKILLS_DOCTOR_WRONG_RELEASE');
  if (!manifestRead.ok) return fail('manifest_unreadable', 'Run install.mjs again from your gskills checkout.', 'GSKILLS_DOCTOR_MANIFEST_UNREADABLE');
  const recordedCommit = receipt.source?.manifest_origin === 'release' ? receipt.source?.release_commit : receipt.source?.commit;
  if (sha256(manifestRead.raw) !== receipt.source?.manifest_sha256 || (recordedCommit && manifest.commit && manifest.commit !== recordedCommit)) return fail('manifest_mismatch', 'Run install.mjs again from your gskills checkout.', 'GSKILLS_DOCTOR_WRONG_RELEASE');
  return { install_coherent: true, coherence_reason: null, coherence_next_action: null, doctor_code: null, retries_safe: 0, state, receipt, manifest };
}

function applyGitDelta(base, delta) {
  let pos = 0, totalOut = 0;
  const readVar = () => { let v = 0, s = 0; while (pos < delta.length) { if (s >= 28) return -1; const b = delta[pos++]; v |= (b & 0x7f) << s; s += 7; if (!(b & 0x80)) return v; } return -1; };
  const baseLen = readVar(), resLen = readVar();
  if (baseLen !== base.length || resLen < 0 || resLen > MAX_GIT_OBJ_BYTES) return null;
  const chunks = [];
  while (pos < delta.length) {
    const cmd = delta[pos++];
    if (cmd & 0x80) {
      let off = 0, sz = 0;
      for (let i = 0; i < 4; i++) if (cmd & (1 << i)) { if (pos >= delta.length) return null; off |= delta[pos++] << (i * 8); }
      for (let i = 0; i < 3; i++) if (cmd & (16 << i)) { if (pos >= delta.length) return null; sz |= delta[pos++] << (i * 8); }
      if (sz === 0) sz = 0x10000;
      if (off < 0 || off + sz > base.length || (totalOut += sz) > MAX_GIT_OBJ_BYTES) return null;
      chunks.push(base.subarray(off, off + sz));
    } else if (cmd > 0 && pos + cmd <= delta.length && (totalOut += cmd) <= MAX_GIT_OBJ_BYTES) { chunks.push(delta.subarray(pos, pos + cmd)); pos += cmd; }
    else return null;
  }
  const out = Buffer.concat(chunks);
  return out.length === resLen ? out : null;
}

function readGitObject(gitDir, sha, depth = 0) {
  if (!/^[0-9a-f]{40}$/.test(sha) || depth > 256) return null;
  const fanRes = lstatSafe(path.join(gitDir, 'objects', sha.slice(0, 2)));
  if (!fanRes.ok || (fanRes.st && (fanRes.st.isSymbolicLink() || !fanRes.st.isDirectory()))) return null;
  const loose = readRegularFileBounded(path.join(gitDir, 'objects', sha.slice(0, 2), sha.slice(2)), { maxBytes: MAX_GIT_OBJ_BYTES });
  if (loose.ok) { try { const inf = zlib.inflateSync(loose.buffer, { maxOutputLength: MAX_GIT_OBJ_BYTES }), nul = inf.indexOf(0); return nul < 0 ? null : { type: inf.subarray(0, nul).toString('utf8').split(' ')[0], data: inf.subarray(nul + 1) }; } catch { return null; } }
  const packDir = path.join(gitDir, 'objects', 'pack');
  let idxs = [];
  try { idxs = fs.readdirSync(packDir).filter((n) => n.endsWith('.idx')).sort(); } catch { return null; }
  const shaBuf = Buffer.from(sha, 'hex');
  const readPackAt = (pack, offset, d) => {
    if (d > 256 || offset < 12 || offset >= pack.length) return null;
    let p = offset, c = pack[p++]; const typeCode = (c >> 4) & 7;
    while (c & 0x80) { if (p >= pack.length) return null; c = pack[p++]; }
    if (PACK_TYPES[typeCode]) return { type: PACK_TYPES[typeCode], data: zlib.inflateSync(pack.subarray(p), { maxOutputLength: MAX_GIT_OBJ_BYTES }) };
    if (typeCode === 6 || typeCode === 7) {
      let base;
      if (typeCode === 6) { if (p >= pack.length) return null; let b = pack[p++], neg = b & 0x7f; while (b & 0x80) { if (p >= pack.length) return null; b = pack[p++]; neg = ((neg + 1) << 7) | (b & 0x7f); } if (neg <= 0 || neg > offset) return null; base = readPackAt(pack, offset - neg, d + 1); }
      else { if (p + 20 > pack.length) return null; base = readGitObject(gitDir, pack.subarray(p, p + 20).toString('hex'), d + 1); p += 20; }
      const patched = base ? applyGitDelta(base.data, zlib.inflateSync(pack.subarray(p), { maxOutputLength: MAX_GIT_OBJ_BYTES })) : null;
      return patched ? { type: base.type, data: patched } : null;
    }
    return null;
  };
  for (const idxName of idxs) {
    const idxRaw = readRegularFileBounded(path.join(packDir, idxName), { maxBytes: 32 << 20 });
    if (!idxRaw.ok || idxRaw.buffer.length < 1032 || idxRaw.buffer.readUInt32BE(0) !== 0xff744f63 || idxRaw.buffer.readUInt32BE(4) !== 2) continue;
    let off = -1;
    try {
      const idx = idxRaw.buffer, total = idx.readUInt32BE(1028), f = shaBuf[0];
      if (idx.length < 1032 + total * 28) continue;
      let lo = f === 0 ? 0 : idx.readUInt32BE(8 + (f - 1) * 4), hi = idx.readUInt32BE(8 + f * 4) - 1;
      if (lo > total || hi >= total) continue;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1, cmp = idx.subarray(1032 + mid * 20, 1052 + mid * 20).compare(shaBuf);
        if (cmp === 0) { const o = idx.readUInt32BE(1032 + total * 24 + mid * 4); off = (o & 0x80000000) === 0 ? o : Number(idx.readBigUInt64BE(1032 + total * 28 + (o & 0x7fffffff) * 8)); break; }
        if (cmp < 0) lo = mid + 1; else hi = mid - 1;
      }
    } catch { continue; }
    if (off < 0) continue;
    const packRaw = readRegularFileBounded(path.join(packDir, idxName.slice(0, -4) + '.pack'), { maxBytes: 64 << 20 });
    if (packRaw.ok) { try { return readPackAt(packRaw.buffer, off, depth); } catch { return null; } }
  }
  return null;
}

function readGitRefBounded(gitDir, refName) {
  const rt = lstatSafe(path.join(gitDir, 'reftable'));
  if (!rt.ok || rt.st) return undefined;
  const loose = readRegularFileBounded(path.join(gitDir, refName), { maxBytes: 4096, encoding: 'utf8' });
  if (loose.ok) { const s = loose.text.trim(); return /^[0-9a-f]{40}$/.test(s) ? s : undefined; }
  if (loose.reason !== 'missing') return undefined;
  const packed = readRegularFileBounded(path.join(gitDir, 'packed-refs'), { maxBytes: 4 << 20, encoding: 'utf8' });
  if (!packed.ok) return packed.reason === 'missing' ? null : undefined;
  let found = null;
  for (const line of packed.text.split(/\r?\n/)) {
    if (!line || line[0] === '#' || /^\^[0-9a-f]{40}$/.test(line)) continue;
    const m = /^([0-9a-f]{40}) ([^\s\0]+)$/.exec(line);
    if (!m) return undefined;
    if (m[2] === refName) found = m[1];
  }
  return found;
}

function readMineRecordsReadOnly(paths) {
  const mineDirRes = lstatSafe(paths.mine);
  if (!mineDirRes.ok || (mineDirRes.st && (mineDirRes.st.isSymbolicLink() || !mineDirRes.st.isDirectory()))) return { ok: false, reason: 'mine_repo_unreadable', path: paths.mine, records: null };
  if (!mineDirRes.st) return { ok: true, records: null };
  const gitDir = path.join(paths.mine, '.git'), stRes = lstatSafe(gitDir);
  if (!stRes.ok || !stRes.st || stRes.st.isSymbolicLink() || !stRes.st.isDirectory()) return { ok: false, reason: 'mine_repo_unreadable', path: gitDir, records: null };
  for (const sub of ['refs', 'refs/gskills', 'objects', 'objects/pack']) { const subPath = path.join(gitDir, sub), subRes = lstatSafe(subPath); if (!subRes.ok || (subRes.st && (subRes.st.isSymbolicLink() || !subRes.st.isDirectory()))) return { ok: false, reason: 'mine_repo_unreadable', path: subPath, records: null }; }
  const commitSha = readGitRefBounded(gitDir, 'refs/gskills/records');
  if (commitSha === null) return { ok: true, records: null };
  const bad = () => ({ ok: false, reason: 'mine_records_unreadable', path: gitDir, records: null });
  const commit = commitSha ? readGitObject(gitDir, commitSha) : null;
  const treeSha = commit?.type === 'commit' ? /^tree ([0-9a-f]{40})$/m.exec(commit.data.toString('utf8'))?.[1] : null;
  const tree = treeSha ? readGitObject(gitDir, treeSha) : null;
  if (!tree || tree.type !== 'tree') return bad();
  let blobSha = null;
  for (let pos = 0; pos < tree.data.length;) {
    const sp = tree.data.indexOf(0x20, pos), nul = tree.data.indexOf(0x00, sp + 1);
    if (sp < 0 || nul < 0 || nul + 21 > tree.data.length) return bad();
    if (tree.data.subarray(sp + 1, nul).toString('utf8') === 'records.json') { blobSha = tree.data.subarray(nul + 1, nul + 21).toString('hex'); break; }
    pos = nul + 21;
  }
  if (!blobSha) return { ok: true, records: { skills: {}, sources: {} } };
  const blob = readGitObject(gitDir, blobSha);
  if (!blob || blob.type !== 'blob') return bad();
  try {
    const parsed = JSON.parse(blob.data.toString('utf8'));
    if (!isPlainObj(parsed) || (parsed.skills !== undefined && !isPlainObj(parsed.skills)) || (parsed.sources !== undefined && !isPlainObj(parsed.sources))) return bad();
    return { ok: true, records: { skills: parsed.skills ?? {}, sources: parsed.sources ?? {} } };
  } catch { return bad(); }
}

function loadPrivacyOptOuts(paths, state, hostRootsRes, noteUnread, privBlocked = false) {
  let optOutsUnverified = privBlocked || hostRootsRes.status === 'corrupt';
  const followOverrides = new Set(Object.entries(state?.follow_overrides ?? {}).filter(([, v]) => Boolean(v)).map(([k]) => k));
  const disabledSkills = new Set([...(Array.isArray(state?.disabled_skills) ? state.disabled_skills : []), ...(Array.isArray(state?.harnesses?.openclaw?.workspace_disabled_skills) ? state.harnesses.openclaw.workspace_disabled_skills : [])]);
  const readPrivMap = (file, key, prefix, checkEntry) => {
    if (privBlocked) return {};
    const raw = tryReadJsonBounded(file, 4 << 20);
    if (!raw.ok) { if (raw.reason !== 'missing') { optOutsUnverified = true; noteUnread(file, prefix + raw.reason); } return {}; }
    const map = raw.value[key];
    if (map !== undefined && (!isPlainObj(map) || !Object.values(map).every((v) => isPlainObj(v) && checkEntry(v)))) { optOutsUnverified = true; noteUnread(file, prefix + 'invalid_shape'); return {}; }
    return map ?? {};
  };
  const hostKeepLocal = readPrivMap(hostKeepLocalFile(paths), 'skills', 'host_keep_local_', (v) => (v.dir_real === undefined || typeof v.dir_real === 'string') && (v.root_real === undefined || typeof v.root_real === 'string'));
  const privateSources = readPrivMap(privateSourcesFile(paths), 'sources', 'private_sources_', (v) => (v.path === undefined || typeof v.path === 'string') && (v.loaded_copies === undefined || isPlainObj(v.loaded_copies)));
  const mineRecsRes = readMineRecordsReadOnly(paths);
  if (!mineRecsRes.ok) { optOutsUnverified = true; noteUnread(mineRecsRes.path, mineRecsRes.reason); }
  const mineRecords = mineRecsRes.records ?? { skills: {}, sources: {} };
  const hostRootByLabel = new Map((hostRootsRes.doc?.roots ?? []).map((r) => [r.label, r.real ?? realPathOrResolve(r.path)]));
  const flaggedRec = (r) => Boolean(r && (r.local_only === true || r.export === 'excluded' || r.export_excluded_at || r['local']));
  for (const [srcId, srcRec] of Object.entries(mineRecords.sources ?? {})) {
    if (!flaggedRec(srcRec) || srcRec.kind !== 'linked') continue;
    const pe = privateSources[srcId], hasPath = typeof pe?.path === 'string' && pe.path.trim().length > 0;
    if (!hasPath) { optOutsUnverified = true; noteUnread(privateSourcesFile(paths), 'private_sources_unmapped'); break; }
  }

  const isKeptLocalOrExcluded = (slug, copyReal, isInstalled) => {
    if (followOverrides.has(slug) || disabledSkills.has(slug) || flaggedRec(mineRecords.skills?.[slug])) return true;
    for (const [srcId, srcRec] of Object.entries(mineRecords.sources ?? {})) {
      if (!flaggedRec(srcRec)) continue;
      const privEntry = privateSources[srcId], privPathStr = typeof privEntry?.path === 'string' && privEntry.path ? privEntry.path : null;
      if ((srcRec.kind === 'linked' || privEntry?.kind === 'linked') && copyReal) {
        if ((privPathStr && isWithin(realPathOrResolve(privPathStr), copyReal)) || Object.keys(privEntry?.loaded_copies ?? {}).some((p) => realPathOrResolve(p) === copyReal)) return true;
        continue;
      }
      if (privPathStr) { if (copyReal && realPathOrResolve(privPathStr) === copyReal) return true; continue; }
      if (srcRec.skill === slug && !isInstalled) return true;
    }
    for (const [key, entry] of Object.entries(hostKeepLocal)) {
      if (typeof entry?.dir_real === 'string' && entry.dir_real) { if (copyReal && realPathOrResolve(entry.dir_real) === copyReal) return true; continue; }
      const parts = key.split('/');
      if (parts[0] === 'host' && parts.length >= 3) {
        const rootReal = typeof entry?.root_real === 'string' && entry.root_real ? realPathOrResolve(entry.root_real) : hostRootByLabel.get(parts[1]);
        if (rootReal) { if (copyReal && (entry?.is_root_skill ? rootReal : realPathOrResolve(path.join(rootReal, parts.slice(2).join('/')))) === copyReal) return true; }
        else if (parts[parts.length - 1] === slug && !isInstalled) return true;
      }
    }
    return false;
  };
  return { isKeptLocalOrExcluded, optOutsUnverified };
}

function scanExtraDirBounded(rootDir, forbiddenSubtreesReal, managedRootsReal, noteUnread) {
  const found = [];
  let rootReal;
  try { rootReal = fs.realpathSync(rootDir); } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') noteUnread(rootDir, 'unreadable_root', { code: e?.code ?? 'EACCES' }); return found; }
  if (forbiddenSubtreesReal.some((m) => isWithin(m, rootReal))) return found;
  const seenSib = new Set(), queue = [{ dir: rootDir, depth: 0, ancestors: new Set([rootReal]) }];
  for (let nodes = 0; queue.length > 0;) {
    const cur = queue.shift();
    if (++nodes > MAX_EXTRA_DIR_NODES) { noteUnread(rootDir, 'extra_dir_node_cap_exceeded', { limit: MAX_EXTRA_DIR_NODES }); break; }
    const smRes = lstatSafe(path.join(cur.dir, 'SKILL.md'));
    if (!smRes.ok) { noteUnread(cur.dir, 'unreadable_root', { code: smRes.code }); continue; }
    if (smRes.st) { found.push({ slug: path.basename(cur.dir), dir: cur.dir, root_kind: 'openclaw-extra' }); continue; }
    if (cur.depth >= MAX_EXTRA_DIR_DEPTH) continue;
    let entries;
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') noteUnread(cur.dir, 'unreadable_root', { code: e?.code ?? 'EACCES' }); continue; }
    for (const e of entries) {
      if (e.name === '.git' || SKIP_WALK_DIRS.has(e.name)) continue;
      const child = path.join(cur.dir, e.name), lstRes = lstatSafe(child);
      if (!lstRes.ok) { noteUnread(child, 'unreadable_root', { code: lstRes.code }); continue; }
      if (!lstRes.st || (!lstRes.st.isDirectory() && !lstRes.st.isSymbolicLink())) continue;
      if (lstRes.st.isSymbolicLink()) { try { if (!fs.statSync(child).isDirectory()) continue; } catch (err) { if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') found.push({ slug: e.name, dir: child, root_kind: 'openclaw-extra' }); else noteUnread(child, 'unreadable_root', { code: err?.code ?? 'EACCES' }); continue; } }
      const childReal = tryRealPath(child), sibKey = e.name + '\0' + childReal;
      if (!childReal || cur.ancestors.has(childReal) || seenSib.has(sibKey)) continue;
      if (lstRes.st.isSymbolicLink() && managedRootsReal.some((m) => path.dirname(childReal) === m && childReal !== path.join(m, e.name))) { seenSib.add(sibKey); found.push({ slug: e.name, dir: child, root_kind: 'openclaw-extra' }); continue; }
      if (forbiddenSubtreesReal.some((m) => isWithin(m, childReal))) continue;
      seenSib.add(sibKey); queue.push({ dir: child, depth: cur.depth + 1, ancestors: new Set([...cur.ancestors, childReal]) });
    }
  }
  return found;
}

function scanFlatRoot(rootDir, rootKind, noteUnread, skipShared = false) {
  const found = [];
  let entries;
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (e) { if (e?.code !== 'ENOENT') noteUnread(rootDir, 'unreadable_root', { code: e?.code ?? 'EACCES' }); return found; }
  let count = 0;
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules' || (skipShared && SHARED_SET.has(e.name))) continue;
    if (++count > MAX_ROOT_TOP_ENTRIES) { noteUnread(rootDir, 'root_entry_cap_exceeded', { limit: MAX_ROOT_TOP_ENTRIES }); break; }
    const full = path.join(rootDir, e.name), lstRes = lstatSafe(full);
    if (!lstRes.ok) { noteUnread(full, 'unreadable_root', { code: lstRes.code }); continue; }
    if (lstRes.st && (lstRes.st.isDirectory() || lstRes.st.isSymbolicLink())) found.push({ slug: e.name, dir: full, root_kind: rootKind });
  }
  return found;
}

export function takeScanBracket(paths) {
  const manifestRaw = readRegularFileBounded(paths.manifest, { maxBytes: 32 << 20 }), jSnap = snapshotJournalFile(paths);
  return { appReal: tryRealPath(paths.app), manifestSha: manifestRaw.ok ? sha256(manifestRaw.buffer) : 'err:' + manifestRaw.reason, journalSig: [jSnap.existed, jSnap.untrusted, jSnap.sha256 ?? jSnap.reason].join(':') };
}

function resolveInstalledBase(paths, state, receipt, slug, journalBackupCache) {
  const rec = state?.skills?.[slug];
  if (!rec) return receipt?.skills?.[slug]?.source?.base ?? null;
  if ('base' in rec) return rec.base || null;
  if (!receipt) return null;
  if (receipt.skills?.[slug]?.status !== 'kept') return rec.digest ?? null;
  if (!journalBackupCache.loaded) {
    journalBackupCache.loaded = true;
    const jCl = classifyJournal(paths);
    const bPath = (jCl.state === 'complete' && jCl.journal?.id === receipt.id) ? jCl.journal?.touched?.find((t) => t.path === paths.state)?.backup : null;
    journalBackupCache.doc = bPath ? tryReadJsonBounded(bPath, 8 << 20).value : null;
  }
  const before = journalBackupCache.doc?.skills?.[slug];
  return (before && ('base' in before ? before.base : before.digest)) || null;
}

function resolveBaseline({ slug, copyDir, copyReal, copySnap, rootKind, paths, state, receipt, upstreamDir, upstreamSnap, upstreamDigest, getRoot2a, journalBackupCache }) {
  const known = (d) => ({ base_digest: d || null, base_status: d ? 'known' : 'unknown' });
  if (copySnap?.root_linked) return known(null);
  const realNonLink = (p) => { const r = lstatSafe(p); return r.ok && r.st && !r.st.isSymbolicLink() && r.st.isDirectory() ? tryRealPath(p) : null; };
  const installedReal = realNonLink(path.join(paths.skills, slug)), pluginReal = realNonLink(path.join(pluginSkills(paths), slug));
  const ocWs = state?.harnesses?.openclaw?.standalone_workspace ?? null, ocWsSkillReal = typeof ocWs === 'string' && ocWs.trim() ? realNonLink(path.join(ocWs.trim(), 'skills', slug)) : null;
  const keptEdit = Boolean((state?.skills?.[slug]?.base && state.skills[slug].base !== state.skills[slug].digest) || receipt?.skills?.[slug]?.status === 'kept');
  const r2aOk = (r2a) => Boolean(r2a?.snap?.ok && !r2a.snap.root_linked);

  if (rootKind === 'installed' || (copyReal && installedReal && copyReal === installedReal)) return known(resolveInstalledBase(paths, state, receipt, slug, journalBackupCache));
  if (rootKind === 'claude-plugin' || (copyReal && pluginReal && copyReal === pluginReal)) {
    const pd = state?.plugin_digests?.[slug], r2a = getRoot2a(slug);
    if (typeof pd === 'string' && pd) {
      if (upstreamDigest && pd === upstreamDigest) return known(pd);
      if (r2aOk(r2a) && pd === r2a.snap.digest) return known(r2a.base_digest);
      if (!keptEdit) return known(pd);
    }
    return r2aOk(r2a) && copySnap?.ok && r2a.snap.digest === copySnap.digest ? known(r2a.base_digest) : known(null);
  }
  if (rootKind === 'openclaw-workspace' || (copyReal && ocWsSkillReal && copyReal === ocWsSkillReal)) {
    const oc = state?.harnesses?.openclaw, recD = oc?.workspace_skill_digests?.[slug], r2a = getRoot2a(slug);
    if (typeof recD === 'string' && recD) {
      const isV2 = oc?.digest_v === FOLDER_HOST_DIGEST_V2 && !oc?.workspace_skill_digest_v1?.[slug];
      if (!isV2) {
        if (upstreamDigest && recD === upstreamDigest) return known(recD);
        if (r2aOk(r2a) && recD === r2a.snap.digest) return known(r2a.base_digest);
        return keptEdit ? known(null) : known(recD);
      }
      const v2Dig = (snap) => { if (!snap?.ok) return null; const e = Object.create(null); for (const d of snap.dirs ?? []) e[d] = { type: 'dir' }; for (const [k, f] of Object.entries(snap.files ?? {})) e[k] = { type: 'file', sha256: f.sha256, mode: f.mode }; return inventoryDigest({ kind: 'directory', entries: e, hasSymlink: false, unreadable: false }); };
      if (upstreamSnap?.ok && v2Dig(upstreamSnap) === recD) return known(upstreamSnap.digest);
      if (r2aOk(r2a) && v2Dig(r2a.snap) === recD) return known(r2a.base_digest);
      if (!keptEdit && copySnap?.ok && v2Dig(copySnap) === recD) return known(copySnap.digest);
    }
  }
  return known(null);
}

export function reconcileStatus(paths, env = process.env, opts = {}) {
  const { skill = null, diff = false, from = null, roots: extraRoots = [], _afterStartHook = null } = opts;
  const startBracket = takeScanBracket(paths), coherence = verifyInstallCoherence(paths, env);
  if (typeof _afterStartHook === 'function') _afterStartHook();

  const { state, receipt, manifest, install_coherent, coherence_reason, coherence_next_action } = coherence;
  const unreadRoots = [], warnings = [];
  const noteUnread = (p, reason, extra = {}) => { unreadRoots.push({ path: p, reason, ...extra }); warnings.push({ code: reason, path: p, ...extra }); };
  if (!startBracket.appReal) noteUnread(paths.app, 'upstream_app_unreadable');
  const manifestByName = new Map((Array.isArray(manifest?.skills) ? manifest.skills : []).filter((s) => s && typeof s.name === 'string').map((s) => [s.name, s]));
  const managedRootsReal = [tryRealPath(paths.skills), startBracket.appReal ? tryRealPath(path.join(startBracket.appReal, 'skills')) : null].filter(Boolean);
  const forbiddenSubtreesReal = [...new Set([paths.gskills, paths.mine, paths.app, paths.held, ...managedRootsReal].map(tryRealPath).filter(Boolean))];

  const privDir = path.dirname(hostKeepLocalFile(paths)), privRes = lstatSafe(privDir);
  const privBlocked = !privRes.ok || Boolean(privRes.st && (privRes.st.isSymbolicLink() || !privRes.st.isDirectory()));
  if (privBlocked) noteUnread(privDir, 'private_dir_unreadable', privRes.ok ? {} : { code: privRes.code });
  const readHostRootsBounded = () => {
    const raw = tryReadJsonBounded(path.join(privDir, 'host-roots.json'), 4 << 20);
    if (!raw.ok) return raw.reason === 'missing' ? { status: 'missing', doc: null } : { status: 'corrupt', doc: null };
    const d = raw.value;
    if (d.schema !== 1 || !Array.isArray(d.roots) || !isPlainObj(d.setup) || !d.roots.every((r) => isPlainObj(r) && typeof r.path === 'string' && path.isAbsolute(r.path) && (r.real === undefined || (typeof r.real === 'string' && path.isAbsolute(r.real))))) return { status: 'corrupt', doc: null };
    return { status: 'ok', doc: d };
  };
  const hostRootsRes = privBlocked ? { status: 'corrupt', doc: null } : readHostRootsBounded();
  if (!privBlocked && hostRootsRes.status === 'corrupt') noteUnread(path.join(privDir, 'host-roots.json'), 'host_roots_corrupt');
  const { isKeptLocalOrExcluded, optOutsUnverified } = loadPrivacyOptOuts(paths, state, hostRootsRes, noteUnread, privBlocked);

  const discovered = [];
  if (from) { const fromAbs = path.resolve(from); discovered.push({ slug: skill ?? path.basename(fromAbs), dir: fromAbs, root_kind: 'explicit-from' }); }
  else {
    const seenRootReals = new Set();
    const takeRoot = (dir, required = false) => {
      let r;
      try { r = fs.realpathSync(dir); if (!fs.statSync(r).isDirectory()) { noteUnread(dir, 'unreadable_root', { code: 'ENOTDIR' }); return false; } }
      catch (e) { if (required || (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR')) noteUnread(dir, 'unreadable_root', { code: e?.code ?? 'EACCES' }); return false; }
      if (seenRootReals.has(r)) return false;
      seenRootReals.add(r); return true;
    };
    const scanManaged = (dir, kind, expectNonEmpty = false) => { const st = lstatSafe(dir); if (!st.ok) noteUnread(dir, 'unreadable_root', { code: st.code }); else if (!st.st) { if (expectNonEmpty) noteUnread(dir, 'unreadable_root', { code: 'ENOENT' }); } else if (takeRoot(dir, true)) discovered.push(...scanFlatRoot(dir, kind, noteUnread, true)); };
    scanManaged(paths.skills, 'installed', isPlainObj(state?.skills) && Object.keys(state.skills).length > 0);
    if (!state?.harnesses?.['claude-code']?.resolver_only) scanManaged(pluginSkills(paths), 'claude-plugin', Boolean(state?.harnesses?.['claude-code'] && isPlainObj(state?.plugin_digests) && Object.keys(state.plugin_digests).length > 0));
    const ocRec = state?.harnesses?.openclaw, ocWsSkills = typeof ocRec?.standalone_workspace === 'string' && ocRec.standalone_workspace.trim() ? path.resolve(ocRec.standalone_workspace.trim(), 'skills') : null;
    if (ocWsSkills && ((isPlainObj(ocRec.workspace_skill_digests) && Object.keys(ocRec.workspace_skill_digests).length > 0) || (Array.isArray(ocRec.workspace_skills) && ocRec.workspace_skills.length > 0))) { const st = lstatSafe(ocWsSkills); if (st.ok && !st.st) noteUnread(ocWsSkills, 'unreadable_root', { code: 'ENOENT' }); }
    const det = collectDiscoveryRootsDetailed(paths, state, env, readSyncStateWithStatus(paths, env), { spawn: false });
    const hostExtraReals = new Set(hostRootsRes.status === 'ok' ? (hostRootsRes.doc.roots ?? []).filter((r) => r?.kind === 'extra' && r?.path).map((r) => realPathOrResolve(r.path)) : []);
    unreadRoots.push(...det.unread_roots); warnings.push(...det.warnings);
    for (const r of det.roots) if (takeRoot(r.dir, true)) {
      const isExtra = Boolean(r.extraDir || hostExtraReals.has(r.real));
      if (!isExtra) { discovered.push(...scanFlatRoot(r.dir, r.kind, noteUnread, r.kind === 'brain')); continue; }
      const extraItems = scanExtraDirBounded(r.dir, forbiddenSubtreesReal, managedRootsReal, noteUnread);
      if (r.kind !== 'openclaw-extra' && !extraItems.some((e) => e.dir === r.dir)) {
        for (const f of scanFlatRoot(r.dir, r.kind, noteUnread, r.kind === 'brain')) {
          if (!extraItems.some((e) => e.dir.startsWith(f.dir + path.sep))) discovered.push(f);
        }
      }
      discovered.push(...extraItems);
    }
    if (hostRootsRes.status === 'ok') for (const r of hostRootsRes.doc.roots ?? []) {
      if (!r?.path) continue;
      const hrSt = lstatSafe(r.path);
      if (!hrSt.ok) noteUnread(r.path, 'unreadable_root', { code: hrSt.code });
      else if (hrSt.st && takeRoot(r.path, true)) discovered.push(...(r.kind === 'extra' ? scanExtraDirBounded(r.path, forbiddenSubtreesReal, managedRootsReal, noteUnread) : scanFlatRoot(r.path, 'openclaw-host', noteUnread)));
    }
    for (const [hDir, hKind] of [[path.join(paths.home, '.agents', 'skills'), 'agents'], [path.join(paths.claude, 'skills'), 'harness-claude'], [path.join(paths.codex, 'skills'), 'harness-codex'], [paths.hermesSkills, 'harness-hermes'], [paths.grokSkills, 'harness-grok'], [paths.museSkills, 'harness-muse'], [paths.geminiSkills, 'harness-gemini'], [paths.piSkills, 'harness-pi']]) {
      if (!hDir) continue;
      const hSt = lstatSafe(hDir);
      if (!hSt.ok) noteUnread(hDir, 'unreadable_root', { code: hSt.code });
      else if (hSt.st && takeRoot(hDir, true)) discovered.push(...scanFlatRoot(hDir, hKind, noteUnread));
    }
    for (const rawRoot of extraRoots) { const absRoot = path.resolve(rawRoot); if (takeRoot(absRoot, true)) discovered.push(...scanFlatRoot(absRoot, 'explicit-root', noteUnread)); }
  }

  const upstreamCache = new Map(), root2aMemo = new Map(), journalBackupCache = { loaded: false, doc: null };
  const getUpstreamSnap = (slug, loadText = false) => {
    const key = slug + ':' + (loadText ? '1' : '0');
    if (!upstreamCache.has(key)) { const dir = startBracket.appReal ? path.join(startBracket.appReal, 'skills', slug) : null; upstreamCache.set(key, { dir, snap: dir ? readSkillSnapshot(dir, { loadText, excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS }) : { ok: false, reason: 'missing', files: {}, digest: null } }); }
    return upstreamCache.get(key);
  };
  const staleErr = (changed) => new GskillsError('GSKILLS_RECONCILE_STALE', 'The gskills install (' + changed.join(', ') + ') changed while reconcile status was scanning, so results could not be verified.', { side: 'none', retries: 1, exit: EXITS.stale, outcome: 'stale', recovery: 'Nothing was changed; this command only reads.', fix: 'Wait for the active install or update to finish, then re-run ' + homeCommand(paths, env, 'reconcile status'), context: { complete: false, changed } });
  const loadVerifiedDiff = (sSlug, dir, copyManaged, expUpDig, expCopyDig) => {
    const upText = getUpstreamSnap(sSlug, true).snap, copyText = readSkillSnapshot(dir, { loadText: true, managedRootsReal: copyManaged, slug: sSlug });
    if (!upText?.ok || upText.digest !== expUpDig || copyText.skipped_managed_pointer || !copyText.ok || copyText.digest !== expCopyDig) throw staleErr(['skill_tree']);
    return evaluateDiffability(upText, copyText, sSlug);
  };
  const getRoot2a = (slug) => { if (!root2aMemo.has(slug)) root2aMemo.set(slug, { snap: readSkillSnapshot(path.join(paths.skills, slug)), base_digest: resolveInstalledBase(paths, state, receipt, slug, journalBackupCache) }); return root2aMemo.get(slug); };

  const seenCopyReals = new Set(), seenUnverifiedUp = new Set(), rows = [], diffablesByRow = new Map();
  for (const item of discovered) {
    if (skill && item.slug !== skill) continue;
    const copyManaged = (item.root_kind === 'explicit-from' || item.root_kind === 'installed') ? [] : managedRootsReal;
    const copySnap = readSkillSnapshot(item.dir, { managedRootsReal: copyManaged, slug: item.slug });
    if (copySnap.skipped_managed_pointer) continue;
    const ck = item.slug + '\0' + (copySnap.real ?? path.join(realPathOrResolve(path.dirname(item.dir)), path.basename(item.dir)));
    if (seenCopyReals.has(ck)) continue;
    seenCopyReals.add(ck);

    const slug = item.slug, isExternal = item.root_kind !== 'installed', lockedUpstream = isLockedUpstreamGbrainSkill(slug);
    const instSlot = lstatSafe(path.join(paths.skills, slug)), instSlotReal = instSlot.ok && instSlot.st && !instSlot.st.isSymbolicLink() && instSlot.st.isDirectory() ? tryRealPath(path.join(paths.skills, slug)) : null;
    const isInstalledCopy = !copySnap.root_linked && (item.root_kind === 'installed' || Boolean(copySnap.real && instSlotReal && copySnap.real === instSlotReal));
    const keptLocal = isKeptLocalOrExcluded(slug, copySnap.real, isInstalledCopy);
    const manifestSkill = manifestByName.get(slug) ?? null, up = manifestSkill ? getUpstreamSnap(slug, false) : { dir: null, snap: null };
    const upstreamVerified = Boolean(install_coherent && manifestSkill && up.snap?.ok && up.snap.digest === manifestSkill.distribution_digest);
    const upstreamDigest = manifestSkill?.distribution_digest ?? null;
    if (manifestSkill && !upstreamVerified && !seenUnverifiedUp.has(slug)) { seenUnverifiedUp.add(slug); noteUnread(up.dir ?? path.join(paths.app, 'skills', slug), 'upstream_unverified'); }
    const { base_digest, base_status } = resolveBaseline({ slug, copyDir: item.dir, copyReal: copySnap.real, copySnap, rootKind: item.root_kind, paths, state, receipt, upstreamDir: up.dir, upstreamSnap: up.snap, upstreamDigest, getRoot2a, journalBackupCache });
    const brokenReason = !validSkillName(slug) ? 'invalid_slug' : !copySnap.ok ? copySnap.reason : (copySnap.frontmatter_name && copySnap.frontmatter_name !== slug) ? 'name_mismatch' : null;
    const lockedAction = lockedUpstream ? 'Report upstream at ' + GBRAIN_ISSUES_URL : null;

    let rowState, proposable = false, nonProposableReason = null, nextAction = null;
    if (brokenReason) { rowState = 'broken_or_symlinked'; nonProposableReason = brokenReason; nextAction = 'Inspect and repair ' + item.dir + ' (' + brokenReason + ').'; }
    else if (!manifestSkill) { rowState = 'untracked_local'; nonProposableReason = 'not_in_upstream_catalog'; }
    else if (upstreamDigest !== null && copySnap.digest === upstreamDigest) { rowState = 'in_sync'; nonProposableReason = lockedUpstream ? 'locked_upstream_gbrain' : keptLocal ? 'kept_local_or_excluded' : null; nextAction = lockedAction; }
    else if (base_digest !== null && base_digest === upstreamDigest) {
      rowState = 'local_ahead';
      const diffable = upstreamVerified ? loadVerifiedDiff(slug, item.dir, copyManaged, manifestSkill.distribution_digest, copySnap.digest) : { ok: false, reason: 'upstream_unverified', diff: null };
      diffablesByRow.set(rows.length, diffable);
      if (lockedUpstream) { nonProposableReason = 'locked_upstream_gbrain'; nextAction = lockedAction; }
      else if (keptLocal) nonProposableReason = 'kept_local_or_excluded';
      else if (optOutsUnverified) nonProposableReason = 'privacy_opt_outs_unverified';
      else if (!install_coherent) { nonProposableReason = 'install_incoherent'; nextAction = coherence_next_action; }
      else if (!upstreamVerified) { nonProposableReason = 'upstream_unverified'; nextAction = homeCommand(paths, env, 'doctor'); }
      else if (!diffable.ok) nonProposableReason = diffable.reason;
      else { proposable = true; nextAction = homeCommand(paths, env, 'propose ' + shellQuote(slug) + (isExternal ? ' --from ' + shellQuote(item.dir) : '') + ' --summary "<what changed and why>"'); }
    } else if (base_digest !== null && copySnap.digest === base_digest) { rowState = 'upstream_ahead'; nonProposableReason = lockedUpstream ? 'locked_upstream_gbrain' : keptLocal ? 'kept_local_or_excluded' : 'upstream_ahead'; nextAction = lockedAction ?? homeCommand(paths, env, 'sync'); }
    else {
      rowState = 'diverged'; nonProposableReason = lockedUpstream ? 'locked_upstream_gbrain' : keptLocal ? 'kept_local_or_excluded' : base_digest === null ? 'base_unknown' : 'upstream_also_changed';
      nextAction = lockedAction ?? (isExternal ? homeCommand(paths, env, 'reconcile status ' + shellQuote(slug) + ' --diff --from ' + shellQuote(item.dir)) : homeCommand(paths, env, 'reconcile status ' + shellQuote(slug) + ' --diff') + ' (or ' + homeCommand(paths, env, 'mine merge ' + shellQuote(slug)) + ')');
    }
    rows.push({ slug, state: rowState, root_kind: item.root_kind, path: item.dir, root_linked: Boolean(copySnap.root_linked), digest: copySnap.digest, upstream_digest: upstreamDigest, upstream_verified: upstreamVerified, base_digest, base_status, locked_upstream: lockedUpstream, kept_local_or_excluded: keptLocal, proposable, non_proposable_reason: nonProposableReason, next_action: nextAction });
  }

  const diffBySlug = new Map();
  for (const r of rows) if (r.state !== 'in_sync') { if (!diffBySlug.has(r.slug)) diffBySlug.set(r.slug, []); diffBySlug.get(r.slug).push(r); }
  const isSameHealthyDiff = (list) => list.length <= 1 || (list.every((r) => r.digest && r.state !== 'broken_or_symlinked') && new Set(list.map((r) => r.digest)).size === 1);
  for (const r of rows) if (r.root_kind === 'installed' && r.next_action && !r.next_action.includes(' --from ')) {
    const group = diffBySlug.get(r.slug) ?? [];
    if (r.next_action.includes(' --diff') && !isSameHealthyDiff(group)) r.next_action = r.next_action.replace(' --diff', () => ' --diff --from ' + shellQuote(r.path));
    else if (r.proposable && !isManagedMirrorGroup(group)) r.next_action = r.next_action + ' --from ' + shellQuote(r.path);
  }

  let diffTarget = null, diffRes = null, diffUsageErr = null;
  if (diff) {
    const differing = rows.filter((r) => r.state !== 'in_sync');
    if (!rows.length) {
      if (install_coherent && unreadRoots.length === 0) diffUsageErr = new GskillsError('GSKILLS_USAGE', 'Skill "' + skill + '" was not found in any scanned root.', { side: 'none', fix: homeCommand(paths, env, 'reconcile status') });
      else diffRes = { ok: false, reason: !install_coherent ? 'install_incoherent' : 'scan_incomplete', diff: null };
    } else if (!from && !isSameHealthyDiff(differing)) diffUsageErr = new GskillsError('GSKILLS_USAGE', 'Found ' + differing.length + ' differing copies of "' + skill + '" (' + differing.map((r) => r.path).join(', ') + '); pass --from <skill-dir> to pick one.', { side: 'none', fix: homeCommand(paths, env, 'reconcile status ' + shellQuote(skill) + ' --diff --from ' + shellQuote(differing[0].path)), context: { copies: differing.map((r) => r.path) } });
    else {
      diffTarget = differing.find((r) => r.root_kind === 'installed') ?? differing[0] ?? rows[0];
      diffRes = (diffTarget.state === 'broken_or_symlinked' || diffTarget.state === 'untracked_local') ? { ok: false, reason: diffTarget.non_proposable_reason, diff: null }
        : !diffTarget.upstream_verified ? { ok: false, reason: 'upstream_unverified', diff: null }
        : diffablesByRow.get(rows.indexOf(diffTarget)) ?? (diffTarget.state === 'in_sync' ? { ok: true, reason: null, diff: { text: '', files: [] } }
          : loadVerifiedDiff(diffTarget.slug, diffTarget.path, (diffTarget.root_kind === 'explicit-from' || diffTarget.root_kind === 'installed') ? [] : managedRootsReal, diffTarget.upstream_digest, diffTarget.digest));
    }
  }
  const endBracket = takeScanBracket(paths);
  const changed = [startBracket.appReal !== endBracket.appReal && 'app', startBracket.manifestSha !== endBracket.manifestSha && 'manifest', startBracket.journalSig !== endBracket.journalSig && 'journal'].filter(Boolean);
  if (changed.length) throw staleErr(changed);

  const complete = Boolean(install_coherent && unreadRoots.length === 0);
  if (diff) {
    if (diffUsageErr) throw diffUsageErr;
    const target = diffTarget, diffable = diffRes;
    const diffComplete = Boolean(target && complete && (target.upstream_verified || target.state === 'untracked_local' || target.state === 'broken_or_symlinked'));
    return { mode: 'diff', schema_version: 1, outcome: diffComplete ? 'success' : 'partial', exit_code: diffComplete ? EXITS.success : EXITS.partial, complete: diffComplete, install_coherent, coherence_reason, coherence_next_action, unread_roots: unreadRoots, warnings, skill: target, diffable: diffable.ok, diff_reason: diffable.ok ? null : diffable.reason, diff: diffable.diff?.text ?? '', files: (diffable.diff?.files ?? []).map((f) => ({ path: f.path, status: f.status, hunks: f.hunks.length })) };
  }
  const summary = { total: rows.length, in_sync: 0, local_ahead: 0, upstream_ahead: 0, diverged: 0, untracked_local: 0, broken_or_symlinked: 0, proposable: 0, locked_upstream: 0, kept_local_or_excluded: 0 };
  for (const r of rows) { summary[r.state]++; if (r.proposable) summary.proposable++; if (r.locked_upstream) summary.locked_upstream++; if (r.kept_local_or_excluded) summary.kept_local_or_excluded++; }
  return { mode: 'status', schema_version: 1, outcome: complete ? 'success' : 'partial', exit_code: complete ? EXITS.success : EXITS.partial, complete, install_coherent, coherence_reason, coherence_next_action, unread_roots: unreadRoots, warnings, summary, skills: rows };
}

function parseReconcileArgs(argv, paths, env) {
  const usage = (msg, fix = homeCommand(paths, env, 'reconcile status --help')) => new GskillsError('GSKILLS_USAGE', msg, { side: 'none', fix });
  if (!argv.length) throw usage('gskills reconcile expects a subcommand (status).', homeCommand(paths, env, 'reconcile status'));
  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') return { help: true };
  if (argv[0] !== 'status') throw usage('Unknown reconcile subcommand "' + argv[0] + '".', homeCommand(paths, env, 'reconcile status'));
  const rest = argv.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) return { help: true };
  let diff = false, from = null;
  const roots = [], positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') continue;
    if (a === '--diff') { diff = true; continue; }
    if (a === '--from' || a.startsWith('--from=')) { if (from !== null) throw usage('--from may only be passed once.'); const v = a === '--from' ? rest[++i] : a.slice(7); if (!v || v.startsWith('-')) throw usage('--from requires a skill directory path.'); from = v; continue; }
    if (a === '--root' || a.startsWith('--root=')) { const v = a === '--root' ? rest[++i] : a.slice(7); if (!v || v.startsWith('-')) throw usage('--root requires a directory path.'); roots.push(v); continue; }
    if (a.startsWith('-')) throw usage('Unknown option "' + a + '" for gskills reconcile status.');
    positionals.push(a);
  }
  if (positionals.length > 1) throw usage('Too many arguments to gskills reconcile status.');
  const skill = positionals[0] ?? null;
  if (skill !== null && !validSkillName(skill)) throw usage('"' + skill + '" is not a valid skill name.', 'Pass a lowercase kebab-case skill slug.');
  if (diff && !skill) throw usage('--diff requires a <skill> name.', homeCommand(paths, env, 'reconcile status <skill> --diff'));
  if (from !== null && roots.length > 0) throw usage('--from cannot be combined with --root.');
  if (from !== null) {
    const absFrom = path.resolve(from);
    let st;
    try { st = fs.statSync(absFrom); } catch { throw usage('--from path "' + from + '" does not exist or cannot be opened.', 'Pass an existing skill folder containing SKILL.md.'); }
    const smRes = lstatSafe(path.join(absFrom, 'SKILL.md'));
    if (!st.isDirectory() || !smRes.ok || !smRes.st) throw usage('--from path "' + from + '" must be a readable skill directory containing SKILL.md.', 'Pass a single skill folder containing SKILL.md, or use --root <dir> for a parent folder of skills.');
    if (!skill && !validSkillName(path.basename(absFrom))) throw usage('Folder basename "' + path.basename(absFrom) + '" is not a valid skill name.', 'Pass an explicit <skill> name alongside --from.');
  }
  for (const r of roots) {
    let st;
    try { st = fs.statSync(path.resolve(r)); } catch (e) { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw usage('--root path "' + r + '" does not exist.', 'Pass an existing directory containing skill folders.'); continue; }
    if (!st.isDirectory()) throw usage('--root path "' + r + '" is not a directory.', 'Pass a directory containing skill folders.');
  }
  return { help: false, skill, diff, from, roots };
}

export function reconcileCommand(argv, { paths, env = process.env, json = false, log = (s) => process.stdout.write(s + '\n') } = {}) {
  try {
    const parsed = parseReconcileArgs(argv, paths, env);
    if (parsed.help) { log(RECONCILE_HELP); return 0; }
    const res = reconcileStatus(paths, env, parsed);
    if (json) { const { mode: _m, ...payload } = res; log(JSON.stringify(payload)); return res.exit_code; }
    if (res.mode === 'diff') {
      if (!res.install_coherent) log('Install coherence issue (' + res.coherence_reason + '): ' + res.coherence_next_action);
      if (res.unread_roots.length) { log('Incomplete scan (' + res.unread_roots.length + ' unread or unverified):'); for (const u of res.unread_roots) log('  - ' + u.path + ' (' + u.reason + ')'); }
      log(!res.skill ? 'Cannot diff ' + parsed.skill + ': ' + (res.diff_reason ?? 'scan_incomplete') : !res.diffable ? 'Cannot diff ' + res.skill.slug + ' at ' + res.skill.path + ': ' + (res.diff_reason ?? 'unverified') : (res.diff || 'No differences between ' + res.skill.path + ' and verified upstream ' + res.skill.slug + '.'));
      return res.exit_code;
    }
    const s = res.summary;
    log('gskills reconcile status: ' + s.total + ' copies (' + s.in_sync + ' in sync, ' + s.local_ahead + ' local ahead, ' + s.upstream_ahead + ' upstream ahead, ' + s.diverged + ' diverged, ' + s.untracked_local + ' untracked, ' + s.broken_or_symlinked + ' broken)');
    if (!res.install_coherent) log('Install coherence issue (' + res.coherence_reason + '): ' + res.coherence_next_action);
    if (res.unread_roots.length) { log('Incomplete scan (' + res.unread_roots.length + ' unread or unverified):'); for (const u of res.unread_roots) log('  - ' + u.path + ' (' + u.reason + ')'); }
    for (const r of (parsed.skill || parsed.from) ? res.skills : res.skills.filter((x) => x.state !== 'in_sync')) {
      log('  ' + r.state + '  ' + r.slug + '  [' + r.root_kind + ']  ' + r.path);
      if (r.proposable) log('    proposable: yes'); else if (r.non_proposable_reason) log('    reason: ' + r.non_proposable_reason);
      if (r.next_action) log('    next: ' + r.next_action);
    }
    return res.exit_code;
  } catch (err) {
    if (err instanceof GskillsError) throw err;
    const excerpt = scrubErrorText(String(err?.stack ?? err?.message ?? err ?? '')).split(/\r?\n/).slice(0, 5).join('\n');
    throw new GskillsError('GSKILLS_RECONCILE_UNEXPECTED', 'gskills reconcile status hit an unexpected read-only error.', { cause: err, side: 'none', retries: 0, recovery: 'Nothing was changed; this command only reads.', fix: 'Inspect the error detail and your local config or metadata files, then retry.', context: excerpt ? { trace_excerpt: excerpt } : {} });
  }
}
