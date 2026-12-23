import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { inspectFolderInventory, inventoryDigest } from './folder-host.mjs';
import { editClaudeHooks, editGeminiHooks, editMuseHooks } from '../core/hooks.js';
import { editGeminiIncludeDir } from './gemini.mjs';
import {
  acquireCatalogLeasesForRollback,
  backupCatalogDir,
  catalogAlreadyMatchesBefore,
  catalogDigest,
  holdsCatalogLease,
  isCatalogDirPath,
  isCatalogParentSymlink,
  makeCatalogLeaseLostError,
  probeCatalogLease,
  restoreCatalogEntryUnderLease,
  snapshotCatalogAfter,
  validateCatalogBackup,
  validateCatalogEntryForRollback,
  waitForCatalogLeaseFreeReadOnly,
} from './catalog-rollback.mjs';
import { homeCommand, pathDigest, readJson, readRegularFileBounded, sha256, shellQuote, writeFileAtomic } from './util.mjs';

export const JOURNAL_OP_KINDS = Object.freeze(['openclaw_plugin', 'openclaw_plugin_detach', 'pi_extension', 'json_hooks', 'workspace_meta_skill']);
export const BUSY = 'busy';
export const JOURNAL_STATUSES = Object.freeze(['running', 'failed', 'complete', 'done', 'rolled_back']);
export const ROLLBACK_PHASES = Object.freeze({
  P0_PREFLIGHT: 'P0_PREFLIGHT',
  P1_MARK_ROLLING_BACK: 'P1_MARK_ROLLING_BACK',
  P2_HOST_OPS: 'P2_HOST_OPS',
  P3_CATALOG_AND_TOUCHED: 'P3_CATALOG_AND_TOUCHED',
  P4_OPENCLAW_PLAN: 'P4_OPENCLAW_PLAN',
  P5_HERMES: 'P5_HERMES',
  P6_POST_CLEANUP: 'P6_POST_CLEANUP',
  P7_COMMIT_ROLLED_BACK: 'P7_COMMIT_ROLLED_BACK',
});
export const JOURNAL_STATES = Object.freeze(['absent', 'complete', 'rolled_back', 'install_interrupted', 'rollback_in_progress', 'rollback_incomplete', 'untrusted']);
export const JOURNAL_LOCK_POLICIES = Object.freeze(['normal_write', 'rollback', 'auto_save', 'openclaw_host_save']);

const VALID_STATUS_SET = new Set(JOURNAL_STATUSES);
const VALID_ROLLBACK_PHASES = new Set(['in_progress', ...Object.values(ROLLBACK_PHASES)]);
const ROLLBACK_PHASE_RANK = Object.freeze({
  in_progress: 0,
  [ROLLBACK_PHASES.P0_PREFLIGHT]: 0,
  [ROLLBACK_PHASES.P1_MARK_ROLLING_BACK]: 1,
  [ROLLBACK_PHASES.P2_HOST_OPS]: 2,
  [ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED]: 3,
  [ROLLBACK_PHASES.P4_OPENCLAW_PLAN]: 4,
  [ROLLBACK_PHASES.P5_HERMES]: 5,
  [ROLLBACK_PHASES.P6_POST_CLEANUP]: 6,
  [ROLLBACK_PHASES.P7_COMMIT_ROLLED_BACK]: 7,
});
const advanceRollbackStage = (j, stage) => { if ((ROLLBACK_PHASE_RANK[stage] ?? 0) > (ROLLBACK_PHASE_RANK[j.rollback_stage] ?? -1)) j.rollback_stage = stage; };
const VALID_LOCK_POLICY_SET = new Set(JOURNAL_LOCK_POLICIES);
const BUILTIN_OP_KINDS = new Set(['json_hooks', 'pi_extension', 'workspace_meta_skill']);
const MAX_JOURNAL_BYTES = 16 << 20;

function fsyncDirBestEffort(dir) {
  let dfd;
  try { dfd = fs.openSync(dir, fs.constants.O_RDONLY); fs.fsyncSync(dfd); } catch {}
  finally { if (dfd !== undefined) { try { fs.closeSync(dfd); } catch {} } }
}

function writeBytesAtomicDurable(filePath, buf, mode = 0o600) {
  const existing = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new GskillsError('GSKILLS_UNEXPECTED', 'The install journal ' + filePath + ' is not a regular file.', { side: 'none', retries: 0, context: { journal: filePath, reason: existing.isSymbolicLink() ? 'symlink' : 'not_regular_file' } });
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = filePath + '.gskills-tmp-' + process.pid + '-' + randomBytes(6).toString('hex');
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf8');
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode);
    for (let off = 0; off < bytes.length;) off += fs.writeSync(fd, bytes, off, bytes.length - off);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, filePath);
    fsyncDirBestEffort(dir);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export const writeJournal = (paths, data) => writeBytesAtomicDurable(paths.journal, Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8'), 0o600);
export function removeJournalFile(paths) { if (!paths?.journal) return; fs.rmSync(paths.journal, { force: true }); fsyncDirBestEffort(path.dirname(paths.journal)); }
export const journalExists = (paths) => Boolean(paths?.journal && fs.lstatSync(paths.journal, { throwIfNoEntry: false }));

export function journalStatSignature(paths) {
  if (!paths?.journal) return 'journal:none';
  const st = fs.lstatSync(paths.journal, { throwIfNoEntry: false });
  if (!st) return 'journal:absent';
  const kind = st.isSymbolicLink() ? 'L' : st.isFile() ? 'F' : st.isDirectory() ? 'D' : 'O';
  return 'journal:' + kind + ':' + st.size + ':' + Math.trunc(st.mtimeMs);
}

export function snapshotJournalFile(paths) {
  const filePath = paths?.journal ?? null;
  if (!filePath) return { existed: false, path: null, bytes: null, sha256: null, untrusted: false, reason: 'missing' };
  const raw = readRegularFileBounded(filePath, { maxBytes: MAX_JOURNAL_BYTES });
  if (!raw.ok) return { existed: raw.reason !== 'missing', path: filePath, bytes: null, sha256: null, untrusted: raw.reason !== 'missing', reason: raw.reason };
  return { existed: true, path: filePath, bytes: raw.buffer, sha256: sha256(raw.buffer), untrusted: false, reason: null };
}

export function restoreJournalSnapshot(paths, snap) {
  if (!paths?.journal || !snap) return;
  if (snap.existed && snap.bytes !== null) writeBytesAtomicDurable(paths.journal, snap.bytes, 0o600);
  else if (!snap.existed) removeJournalFile(paths);
}

export function isValidJournalShape(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  if (typeof doc.status !== 'string' || !VALID_STATUS_SET.has(doc.status)) return false;
  if (typeof doc.id !== 'string' || !doc.id.trim()) return false;
  if (doc.schema_version !== undefined && (!Number.isInteger(doc.schema_version) || doc.schema_version < 1)) return false;
  if (doc.steps !== undefined && (!Array.isArray(doc.steps) || !doc.steps.every((s) => typeof s === 'string'))) return false;
  if (doc.touched !== undefined && (!Array.isArray(doc.touched) || !doc.touched.every((t) => t && typeof t === 'object' && !Array.isArray(t) && typeof t.path === 'string' && t.path.length > 0 && (t.catalog_restore_state === undefined || t.catalog_restore_state === 'in_progress') && (t.catalog_restore_before === undefined || (t.catalog_restore_before && typeof t.catalog_restore_before === 'object' && !Array.isArray(t.catalog_restore_before) && Object.values(t.catalog_restore_before).every((v) => typeof v === 'string')))))) return false;
  if (doc.ops !== undefined && (!Array.isArray(doc.ops) || !doc.ops.every((o) => o && typeof o === 'object' && !Array.isArray(o) && typeof o.id === 'string' && o.id.length > 0 && typeof o.kind === 'string'))) return false;
  if (doc.rollback_phase !== undefined && (typeof doc.rollback_phase !== 'string' || !VALID_ROLLBACK_PHASES.has(doc.rollback_phase))) return false;
  if (doc.rollback_stage !== undefined && (typeof doc.rollback_stage !== 'string' || !VALID_ROLLBACK_PHASES.has(doc.rollback_stage))) return false;
  if (doc.rollback_incomplete !== undefined && typeof doc.rollback_incomplete !== 'boolean') return false;
  if (doc.rollback_saved_steps !== undefined && (!Array.isArray(doc.rollback_saved_steps) || !doc.rollback_saved_steps.every((s) => typeof s === 'string'))) return false;
  if (doc.rollback_cleanup !== undefined) {
    if (!doc.rollback_cleanup || typeof doc.rollback_cleanup !== 'object' || Array.isArray(doc.rollback_cleanup)) return false;
    if (doc.rollback_cleanup.done_steps !== undefined && (!Array.isArray(doc.rollback_cleanup.done_steps) || !doc.rollback_cleanup.done_steps.every((s) => typeof s === 'string'))) return false;
  }
  if (doc.unhandled_ops !== undefined && (!Array.isArray(doc.unhandled_ops) || !doc.unhandled_ops.every((u) => u && typeof u === 'object' && !Array.isArray(u) && typeof u.id === 'string' && u.id.trim().length > 0 && (u.inverse_argv === undefined || (Array.isArray(u.inverse_argv) && u.inverse_argv.every((a) => typeof a === 'string')))))) return false;
  if ((doc.status === 'complete' || doc.status === 'done') && !Array.isArray(doc.touched)) return false;
  if (doc.status === 'rolled_back' && doc.rollback_incomplete === true) return false;
  if ((doc.status === 'complete' || doc.status === 'done') && doc.rollback_incomplete === true && (doc.rollback_phase !== undefined || doc.rollback_stage !== undefined)) return false;
  return true;
}

export function classifyJournal(paths) {
  const filePath = paths?.journal ?? null;
  if (!filePath) return { state: 'absent', journal: null, reason: 'missing', path: null };
  const raw = readRegularFileBounded(filePath, { maxBytes: MAX_JOURNAL_BYTES, encoding: 'utf8' });
  if (!raw.ok) {
    return raw.reason === 'missing'
      ? { state: 'absent', journal: null, reason: 'missing', path: filePath }
      : { state: 'untrusted', journal: null, reason: raw.reason, code: raw.code ?? null, path: filePath };
  }
  let doc;
  try { doc = JSON.parse(raw.text); } catch (e) {
    return { state: 'untrusted', journal: null, reason: 'invalid_json', detail: e?.message ?? String(e), path: filePath };
  }
  if (!isValidJournalShape(doc)) return { state: 'untrusted', journal: null, reason: 'invalid_shape', path: filePath };
  if (doc.status === 'rolled_back') return { state: 'rolled_back', journal: doc, reason: 'rolled_back', path: filePath };
  if (doc.rollback_incomplete === true) return { state: 'rollback_incomplete', journal: doc, reason: 'rollback_incomplete', path: filePath };
  if (doc.status === 'complete' || doc.status === 'done') return { state: 'complete', journal: doc, reason: doc.status, path: filePath };
  if (doc.rollback_phase !== undefined || doc.rollback_stage !== undefined) return { state: 'rollback_in_progress', journal: doc, reason: doc.rollback_stage ?? doc.rollback_phase, path: filePath };
  return { state: 'install_interrupted', journal: doc, reason: doc.status, path: filePath };
}

export const readJournalTrusted = (paths) => classifyJournal(paths).journal;

export function updateJournalIfComplete(paths, mutateFn) {
  const cl = classifyJournal(paths);
  if (cl.state !== 'complete' || !cl.journal || !mutateFn(cl.journal)) return false;
  writeJournal(paths, cl.journal);
  return true;
}

export function canRecoverInterruptedCodexMigration(classified, activeMig) {
  if (!activeMig || !classified) return false;
  if (classified.state === 'absent' || classified.state === 'rolled_back') return true;
  return classified.state === 'complete' && classified.journal?.codex_migration?.id !== activeMig.migration_id;
}

const formatInverseCommand = (argv) => (Array.isArray(argv) && argv.length ? argv.map((a) => shellQuote(String(a))).join(' ') : null);

export function formatHostStepsFix(unhandledOps, paths, env = process.env) {
  const ops = Array.isArray(unhandledOps) ? unhandledOps : [];
  const manualCmds = ops.map((u) => formatInverseCommand(u?.inverse_argv)).filter(Boolean);
  const ackFlags = ops.map((u) => '--host-steps-done ' + shellQuote(String(u.id))).join(' ');
  const rbCmd = homeCommand(paths, env, ackFlags ? 'rollback ' + ackFlags : 'rollback');
  return manualCmds.length
    ? 'Run the remaining host step(s) (' + manualCmds.join(' && ') + '), then finish with: ' + rbCmd
    : 'Complete the remaining manual host step(s) for ' + ops.map((u) => u.id).join(', ') + ', then finish with: ' + rbCmd;
}

export function makeRollbackIncompleteError(source, paths, env = process.env, { side = 'partial' } = {}) {
  const unhandled = Array.isArray(source?.unhandled_ops) ? source.unhandled_ops : Array.isArray(source?.unhandledOps) ? source.unhandledOps : [];
  const id = source?.id ?? 'unknown';
  return new GskillsError('GSKILLS_PARTIAL_INSTALL', 'Rollback of install ' + id + ' could not run ' + unhandled.length + ' host operation(s) automatically (' + unhandled.map((u) => u.id).join(', ') + ').', {
    side,
    retries: 0,
    fix: formatHostStepsFix(unhandled, paths, env),
    recovery: side === 'none'
      ? 'Nothing was changed by this command. Complete the pending manual host step(s) and finish rollback before running other commands.'
      : 'Earlier rollback steps were recorded in the install journal. Complete the manual host step(s) above and re-run rollback with --host-steps-done <op-id>; do not run install.mjs --resume.',
    context: { reason: 'rollback_incomplete', journal: paths?.journal ?? null, journal_id: id, unhandled_ops: unhandled },
  });
}

export function makeUntrustedJournalError(paths, classified, env = process.env, { dryRun = false, code = 'GSKILLS_UNEXPECTED' } = {}) {
  const detail = classified?.reason ?? 'invalid';
  return new GskillsError(code, 'The install journal ' + paths.journal + ' is unreadable or invalid (' + detail + ').', {
    side: 'none',
    retries: 0,
    fix: dryRun
      ? 'Inspect ' + paths.journal + ' and your local metadata files, then retry.'
      : 'Inspect ' + paths.journal + ', or quarantine it (permanently clearing undo history) with: ' + homeCommand(paths, env, 'rollback --quarantine-journal --yes'),
    recovery: dryRun ? 'Nothing was changed; this command only reads.' : 'Nothing was changed. Repair or quarantine the journal before modifying this gskills home.',
    context: { reason: 'journal_untrusted', journal: paths.journal, detail, ...(classified?.code ? { fs_code: classified.code } : {}) },
  });
}

function makeNormalWriteBlockedError(paths, classified, env = process.env) {
  if (classified.state === 'rollback_incomplete') return makeRollbackIncompleteError(classified.journal, paths, env, { side: 'none' });
  if (classified.state === 'rollback_in_progress') {
    const j = classified.journal;
    const phase = j.rollback_stage ?? j.rollback_phase ?? 'in_progress';
    return new GskillsError('GSKILLS_PARTIAL_INSTALL', 'A rollback of install ' + j.id + ' stopped part way (phase ' + phase + '), so this command cannot modify the gskills home yet.', {
      side: 'none',
      retries: 0,
      fix: 'Finish the interrupted rollback first: ' + homeCommand(paths, env, 'rollback'),
      recovery: 'Nothing was changed by this command. Finish the interrupted rollback before retrying; do not run install.mjs --resume.',
      context: { reason: 'rollback_in_progress', journal: paths.journal, journal_id: j.id, phase },
    });
  }
  return makeUntrustedJournalError(paths, classified, env, { code: 'GSKILLS_PARTIAL_INSTALL' });
}

function makeOpenclawHostSaveBlockDescriptor(paths, classified, env = process.env) {
  if (classified.state === 'install_interrupted') {
    return { code: 'GSKILLS_PARTIAL_INSTALL', message: 'Install ' + (classified.journal?.id ?? 'unknown') + ' stopped part way, so installed skills in ' + paths.skills + ' were not saved as your edits.', fix: 'Run "install.mjs --resume" from your gskills checkout or "' + homeCommand(paths, env, 'rollback') + '"', reason: 'install_interrupted' };
  }
  if (classified.state === 'rollback_in_progress') {
    const phase = classified.journal?.rollback_stage ?? classified.journal?.rollback_phase ?? 'in_progress';
    return { code: 'GSKILLS_PARTIAL_INSTALL', message: 'Rollback of install ' + (classified.journal?.id ?? 'unknown') + ' is in progress (phase ' + phase + '), so installed skills in ' + paths.skills + ' were not saved as your edits.', fix: 'Finish the rollback with "' + homeCommand(paths, env, 'rollback') + '"', reason: 'rollback_in_progress' };
  }
  if (classified.state === 'rollback_incomplete') {
    return { code: 'GSKILLS_PARTIAL_INSTALL', message: 'Rollback of install ' + (classified.journal?.id ?? 'unknown') + ' left manual host steps unfinished, so installed skills in ' + paths.skills + ' were not saved as your edits.', fix: formatHostStepsFix(classified.journal?.unhandled_ops ?? [], paths, env), reason: 'rollback_incomplete' };
  }
  const notRegular = ['symlink', 'fifo', 'directory', 'not_regular_file'].includes(classified.reason);
  const msg = notRegular
    ? 'The install journal ' + paths.journal + ' is not a regular file, so installed skills were not saved as your edits.'
    : classified.reason === 'io_error' || classified.reason === 'permission_denied'
      ? 'The install journal ' + paths.journal + ' could not be read (' + (classified.code ?? classified.reason) + '), so installed skills were not saved as your edits.'
      : 'The install journal ' + paths.journal + ' is incomplete or unreadable, so installed skills were not saved as your edits.';
  return { code: 'GSKILLS_PARTIAL_INSTALL', message: msg, fix: 'Inspect ' + paths.journal + ' or run ' + homeCommand(paths, env, 'rollback --quarantine-journal --yes') + ' (permanently clears undo history)', reason: 'journal_untrusted' };
}

export function evaluateJournalLockPolicy(paths, policy = 'normal_write', { env = process.env, allowUntrusted = false } = {}) {
  if (!VALID_LOCK_POLICY_SET.has(policy)) throw new GskillsError('GSKILLS_USAGE', 'Unknown journal lock policy: ' + String(policy) + '.');
  const classified = classifyJournal(paths);
  const { state, journal } = classified;
  const settled = state === 'absent' || state === 'complete' || state === 'rolled_back';
  if (policy === 'auto_save') return { allow: settled, action: settled ? 'allow' : 'skip', state, journal, classified, error: null };
  if (policy === 'openclaw_host_save') {
    return settled
      ? { allow: true, action: 'allow', state, journal, classified, error: null }
      : { allow: true, action: 'host_only', state, journal, classified, error: makeOpenclawHostSaveBlockDescriptor(paths, classified, env) };
  }
  if (policy === 'rollback') {
    if (state === 'untrusted' && !allowUntrusted) return { allow: false, action: 'block', state, journal, classified, error: makeUntrustedJournalError(paths, classified, env) };
    return { allow: true, action: 'allow', state, journal, classified, error: null };
  }
  if (state === 'rollback_in_progress' || state === 'rollback_incomplete' || state === 'untrusted') {
    return { allow: false, action: 'block', state, journal, classified, error: makeNormalWriteBlockedError(paths, classified, env) };
  }
  return { allow: true, action: 'allow', state, journal, classified, error: null };
}

export function quarantineJournal(paths, { dryRun = false, log = () => {} } = {}) {
  const filePath = paths?.journal;
  const st = filePath ? fs.lstatSync(filePath, { throwIfNoEntry: false }) : null;
  if (!st) return { quarantined: false, dry_run: dryRun, reason: 'absent', source: filePath ?? null, destination: null };
  const classified = classifyJournal(paths);
  const qDir = path.join(paths.journalDir ?? path.join(path.dirname(filePath), 'journal'), 'quarantine');
  const dest = path.join(qDir, 'install-journal-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.json');
  if (dryRun) {
    log('  would quarantine ' + filePath + ' to ' + dest + ' (permanently clearing undo history)');
    return { quarantined: false, dry_run: true, source: filePath, destination: dest, prior_state: classified.state, prior_reason: classified.reason };
  }
  fs.mkdirSync(qDir, { recursive: true, mode: 0o700 });
  fs.renameSync(filePath, dest);
  fsyncDirBestEffort(qDir);
  fsyncDirBestEffort(path.dirname(filePath));
  return { quarantined: true, dry_run: false, source: filePath, destination: dest, prior_state: classified.state, prior_reason: classified.reason };
}

export function safePathDigest(p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) return BUSY;
  try { return pathDigest(p); } catch { return BUSY; }
}

function entryDigest(p, entry) {
  if (isCatalogDirPath(p)) return catalogDigest(p);
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (entry?.external_restore_parent) {
    if (st.isSymbolicLink()) return BUSY;
    if (st.isDirectory()) {
      const inv = inspectFolderInventory(p);
      return inv.hasSymlink || inv.unreadable ? BUSY : inventoryDigest(inv);
    }
  }
  if (st.isSymbolicLink() && (entry?.allow_symlink || entry?.is_symlink || (typeof entry?.after === 'string' && entry.after.startsWith('symlink:')))) {
    return 'symlink:' + fs.readlinkSync(p);
  }
  return pathDigest(p);
}

export class Journal {
  constructor(paths, data, { dryRun = false, log = () => {} } = {}) {
    this.paths = paths; this.data = data; this.dryRun = dryRun; this.log = log; this.planned = [];
  }

  static open(paths, { argv = [], fromInstalled = false, dryRun = false, resume = false, source = null, openclaw = null, roots = null, selectedHarnesses = null, syncId = null, stage1Policy = null, codexMigration = null, installProfile = null, standaloneExplicit = false, log } = {}) {
    const classified = classifyJournal(paths);
    if (classified.state === 'untrusted' && (!dryRun || resume)) throw makeUntrustedJournalError(paths, classified, process.env, { dryRun, code: 'GSKILLS_PARTIAL_INSTALL' });
    if ((classified.state === 'rollback_in_progress' || classified.state === 'rollback_incomplete') && (!dryRun || resume)) throw makeNormalWriteBlockedError(paths, classified, process.env);
    const prior = classified.journal;
    const unfinished = classified.state === 'install_interrupted';
    if (resume) {
      if (!unfinished) throw new GskillsError('GSKILLS_USAGE', 'There is no unfinished install to resume.', { fix: 'Run the installer without --resume.' });
      const j = new Journal(paths, {
        ...prior,
        steps: Array.isArray(prior.steps) ? prior.steps : [],
        touched: Array.isArray(prior.touched) ? prior.touched : [],
        status: 'running',
        resumed_at: new Date().toISOString(),
      }, { dryRun, log });
      j.save();
      return j;
    }
    if (unfinished && !dryRun) {
      throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'An earlier install (' + prior.id + ') stopped before it finished, at step "' + (prior.failed_step ?? 'unknown') + '".', { fix: 'Run "install.mjs --resume" to finish it, or "install.mjs --rollback" to undo it.', context: { journal: paths.journal } });
    }
    const id = new Date().toISOString().replace(/[:.]/g, '-');
    const j = new Journal(paths, {
      schema_version: 1, id, status: 'running', started_at: new Date().toISOString(), argv,
      ...(fromInstalled ? { from_installed: true } : {}), ...(syncId ? { sync_id: syncId } : {}),
      ...(stage1Policy ? { stage1_policy: stage1Policy } : {}), ...(source ? { source } : {}),
      ...(openclaw ? { openclaw } : {}), ...(roots ? { roots } : {}),
      ...(selectedHarnesses ? { selected_harnesses: selectedHarnesses } : {}), ...(codexMigration ? { codex_migration: codexMigration } : {}),
      ...(installProfile ? { install_profile: installProfile } : {}), ...(standaloneExplicit ? { standalone_explicit: true } : {}),
      steps: [], touched: [],
    }, { dryRun, log });
    j.save();
    return j;
  }

  static resumeSource(paths, { release = null, origin = null, expectCommit = null, expectManifest = null, srcDir }) {
    const classified = classifyJournal(paths);
    if (classified.state === 'untrusted') throw makeUntrustedJournalError(paths, classified, process.env, { code: 'GSKILLS_PARTIAL_INSTALL' });
    if (classified.state === 'rollback_in_progress' || classified.state === 'rollback_incomplete') throw makeNormalWriteBlockedError(paths, classified, process.env);
    if (classified.state !== 'install_interrupted') return null;
    const prior = classified.journal;
    const src = prior?.source;
    if (!src) return null;
    const recordedLabel = src.kind === 'release' ? src.tag + ' from ' + src.origin : src.kind === 'branch' ? 'branch ' + (src.branch ?? 'main') + ' from ' + src.origin : src.path;
    const fixLine = src.kind === 'release'
      ? 'install.mjs --resume   (with no --release, or with --release ' + src.tag + '), or install.mjs --rollback'
      : src.kind === 'branch'
        ? 'install.mjs --resume   (re-fetches branch ' + (src.branch ?? 'main') + ' at ' + src.commit + '), or install.mjs --rollback'
        : 'Run install.mjs --resume from ' + src.path + ', or install.mjs --rollback';
    const refuse = (what) => new GskillsError('GSKILLS_PARTIAL_INSTALL', 'The unfinished install (' + prior.id + ') was ' + what + ', so --resume cannot finish it from here.', { fix: fixLine, context: { journal: paths.journal, recorded: recordedLabel } });
    if (src.kind === 'release') {
      if ((release && release !== src.tag) || (origin && origin !== src.origin)) throw refuse('of release ' + src.tag + ' from ' + src.origin);
      if ((expectCommit && expectCommit !== src.commit) || (expectManifest && expectManifest !== src.manifest_sha256)) throw refuse('of release ' + src.tag + ' at commit ' + src.commit + ' with manifest sha256 ' + src.manifest_sha256 + ', not the one --expect-commit or --expect-manifest names');
      return src;
    }
    if (src.kind === 'branch') {
      if (release || (origin && origin !== src.origin)) throw refuse('of branch ' + (src.branch ?? 'main') + ' from ' + src.origin);
      if (expectCommit && expectCommit !== src.commit) throw refuse('of branch ' + (src.branch ?? 'main') + ' at commit ' + src.commit + ', not the one --expect-commit names');
      if (expectManifest) throw refuse('of branch ' + (src.branch ?? 'main') + ', not a release with a manifest');
      return src;
    }
    if (release) throw refuse('from ' + src.path + ', not a release');
    const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    if (src.kind === 'checkout' && real(src.path) !== real(srcDir)) throw refuse('from ' + src.path);
    return null;
  }

  save() { if (!this.dryRun) writeJournal(this.paths, this.data); }

  touch(p, { protectUnstamped = false, removeEmptyParent = false, allowSymlink = false, externalRestoreParent = null } = {}) {
    if (this.dryRun) { if (!this.planned.includes(p)) { this.planned.push(p); this.log('  would change ' + p); } return; }
    const lst = fs.lstatSync(p, { throwIfNoEntry: false }), isSym = Boolean(lst?.isSymbolicLink());
    if (isCatalogDirPath(p)) {
      if (isCatalogParentSymlink(p)) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog parent ' + path.dirname(p) + ' is a symbolic link; refusing to modify it.', { side: 'none', retries: 0, fix: 'Inspect ' + path.dirname(p) + ' before retrying.' });
      if (lst && (isSym || !lst.isDirectory())) throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Catalog path ' + p + ' is ' + (isSym ? 'a symbolic link' : 'not a directory') + '; refusing to modify it.', { side: 'none', retries: 0, fix: 'Inspect ' + p + ' before retrying.' });
    }
    const seen = this.data.touched.find((t) => t.path === p);
    if (seen) {
      let dirty = false;
      if (protectUnstamped && !seen.protect_unstamped) { seen.protect_unstamped = true; dirty = true; }
      if (allowSymlink && !seen.allow_symlink) { seen.allow_symlink = true; dirty = true; }
      if (externalRestoreParent && !seen.external_restore_parent) { seen.external_restore_parent = externalRestoreParent; dirty = true; }
      if (seen.after !== undefined && seen.after !== BUSY) {
        if (lst && !isSym && !lst.isFile() && !lst.isDirectory()) seen.after = BUSY;
        else {
          let now;
          try { now = entryDigest(p, seen); } catch { now = BUSY; }
          if (now !== seen.after) seen.after = BUSY; else delete seen.after;
        }
        delete seen.catalog_meta;
        dirty = true;
      } else if (seen.after === undefined && seen.protect_unstamped) {
        const before = !seen.existed ? null : seen.backup && fs.lstatSync(seen.backup, { throwIfNoEntry: false }) ? safePathDigest(seen.backup) : BUSY;
        if (safePathDigest(p) !== before) { seen.after = BUSY; delete seen.catalog_meta; dirty = true; }
      }
      if (dirty) this.save();
      return;
    }
    const existed = allowSymlink ? Boolean(lst) : fs.existsSync(p);
    const entry = {
      path: p, existed,
      ...(allowSymlink ? { allow_symlink: true } : {}),
      ...(protectUnstamped ? { protect_unstamped: true } : {}),
      ...(externalRestoreParent ? { external_restore_parent: externalRestoreParent } : {}),
      ...(removeEmptyParent && !fs.existsSync(path.dirname(p)) ? { remove_empty_parent: true } : {}),
    };
    if (existed && allowSymlink && isSym) { entry.is_symlink = true; entry.symlink_target = fs.readlinkSync(p); }
    else if (existed) {
      entry.backup = path.join(this.paths.journalDir, this.data.id, 'backup', String(this.data.touched.length));
      fs.mkdirSync(path.dirname(entry.backup), { recursive: true, mode: 0o700 });
      if (isCatalogDirPath(p)) backupCatalogDir(p, entry.backup);
      else fs.cpSync(p, entry.backup, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    }
    this.data.touched.push(entry);
    this.save();
  }

  recordOp({ id = null, kind, target = null, harness = null, before = null, applied = null, inverse_argv = null, digest = null, meta = null }) {
    if (!JOURNAL_OP_KINDS.includes(kind)) throw new GskillsError('GSKILLS_USAGE', 'Unknown journal operation kind: ' + String(kind) + '.');
    const opId = id ?? (kind + ':' + String((this.data.ops?.length ?? 0) + 1));
    const entry = {
      id: opId, kind, ...(target ? { target } : {}), ...(harness ? { harness } : {}),
      before, before_sha256: target ? safePathDigest(target) : null, applied,
      ...(Array.isArray(inverse_argv) ? { inverse_argv } : {}), digest, ...(meta ? { meta } : {}),
      status: 'pending', recorded_at: new Date().toISOString(),
    };
    if (this.dryRun) { this.planned.push(entry); return opId; }
    this.data.ops ??= [];
    const idx = this.data.ops.findIndex((o) => o.id === opId);
    if (idx >= 0) {
      const prev = this.data.ops[idx];
      if (prev.target === entry.target) {
        entry.before = prev.before;
        entry.before_sha256 = prev.before_sha256;
        if (prev.recorded_at) entry.recorded_at = prev.recorded_at;
        if (!entry.inverse_argv && Array.isArray(prev.inverse_argv)) entry.inverse_argv = prev.inverse_argv;
        if (prev.meta || entry.meta) {
          const pm = prev.meta ?? {};
          entry.meta = { ...(entry.meta ?? {}), ...(pm.had_prior_hooks !== undefined ? { had_prior_hooks: pm.had_prior_hooks } : {}), ...(pm.prior_hook_target !== undefined ? { prior_hook_target: pm.prior_hook_target } : {}), ...(pm.include_dir_added_by_tx !== undefined ? { include_dir_added_by_tx: pm.include_dir_added_by_tx } : {}) };
        }
      }
      this.data.ops[idx] = entry;
    } else this.data.ops.push(entry);
    this.save();
    return opId;
  }

  commitOp(id, { applied = undefined, digest = undefined, inverse_argv = undefined, meta = undefined } = {}) {
    if (this.dryRun) return;
    const op = (this.data.ops ?? []).find((o) => o.id === id);
    if (!op) return;
    if (applied !== undefined) op.applied = applied;
    if (digest !== undefined) op.digest = digest;
    if (inverse_argv !== undefined) op.inverse_argv = inverse_argv;
    if (meta !== undefined) op.meta = { ...(op.meta ?? {}), ...meta };
    op.status = 'applied';
    op.committed_at = new Date().toISOString();
    this.save();
  }

  // Copies the user's edits at p before gskills replaces it, or deletes it itself.
  keep(p, at = p) {
    if (this.dryRun || !p) return;
    const n = this.data.kept?.length ?? 0;
    keepEdits(this.paths, this.data, { late: p, lateAt: at, code: 'GSKILLS_PARTIAL_INSTALL', log: this.log, hosts: Object.values(this.data.plugin_hosts ?? {}).map((tx) => ({ at: tx.prior_installed_path, backup: tx.prior_backup })) });
    if (this.data.kept.length > n) this.save();
  }
  discard(p) { discardAfter(p, (old) => this.keep(p, old), 'GSKILLS_PARTIAL_INSTALL'); }

  hasTouched(p) { return Boolean(this.data.touched.some((t) => t.path === p)); }
  untouch(p) { if (this.dryRun) return; const i = this.data.touched.findIndex((t) => t.path === p && !t.existed && t.after === undefined); if (i >= 0) { this.data.touched.splice(i, 1); this.save(); } }
  stamp(p, after = undefined) { if (this.dryRun) return; const t = this.data.touched.find((x) => x.path === p); if (!t || t.after === BUSY) return; if (isCatalogDirPath(p)) { if (after === BUSY || after === null) { t.after = after; delete t.catalog_meta; } else { const s = snapCatalogAfterSafe(p); if (after === undefined) { t.after = s.after; if (s.after !== BUSY && s.after !== null) t.catalog_meta = s.meta; else delete t.catalog_meta; } else if (s.after !== after) { t.after = BUSY; delete t.catalog_meta; } else { t.after = after; t.catalog_meta = s.meta; } } } else t.after = after !== undefined ? after : entryDigest(p, t); this.save(); }
  isDone(step) { return this.data.steps.includes(step); }
  async step(step, fn) { if (this.isDone(step)) { this.log('  done already: ' + step); return; } this.data.current_step = step; this.save(); const fin = await fn(); if (!this.dryRun && fin !== false) { this.data.steps.push(step); this.save(); } }
  fail(err) { if (this.dryRun) return; this.data.status = 'failed'; this.data.failed_step = this.data.current_step; this.data.error = err?.code ?? 'GSKILLS_UNEXPECTED'; this.save(); }
  finish() { if (this.dryRun) return; const snaps = this.data.touched.filter((t) => t.after === undefined).map((t) => (isCatalogDirPath(t.path) ? { t, cat: true, ...snapCatalogAfterSafe(t.path) } : { t, cat: false, after: entryDigest(t.path, t) })); for (const u of snaps) { u.t.after = u.after; if (u.cat) { if (u.after !== BUSY && u.after !== null) u.t.catalog_meta = u.meta; else delete u.t.catalog_meta; } } this.data.status = 'complete'; this.data.finished_at = new Date().toISOString(); delete this.data.current_step; this.save(); }
}

const snapCatalogAfterSafe = (p) => { try { return snapshotCatalogAfter(p); } catch { return { after: BUSY, meta: null }; } };
const opBeforeDigest = (op) => ('before_sha256' in op ? op.before_sha256 : op.before == null ? null : typeof op.before === 'string' ? sha256(op.before) : sha256(JSON.stringify(op.before, null, 2) + '\n'));

function validateJsonHooksDoc(target, op) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(target, 'utf8')); }
  catch { throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Concurrent edit left ' + target + ' unreadable or invalid JSON; refusing to overwrite it during json_hooks rollback.', { side: 'none', fix: 'Fix the JSON syntax in ' + target + ' or re-run rollback with --force.' }); }
  const isPlain = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const blocked = (why) => new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Concurrent edit left ' + target + ' incompatible with surgical json_hooks rollback (' + why + ').', { side: 'none', fix: 'Fix ' + target + ' or re-run rollback with --force.' });
  if (!isPlain(doc)) throw blocked('root is not a JSON object');
  if (op.harness === 'muse' && doc.schema_version !== undefined && doc.schema_version !== 1) throw blocked('unsupported Muse schema_version ' + String(doc.schema_version));
  if (op.harness === 'gemini' && op.meta?.had_prior_hooks) return;
  if (doc.hooks !== undefined && !isPlain(doc.hooks)) throw blocked('hooks is not an object');
  for (const ev of op.harness === 'gemini' ? ['BeforeAgent', 'SessionStart', 'AfterTool'] : ['UserPromptSubmit', 'SessionStart', 'PostToolUse']) {
    const groups = doc.hooks?.[ev];
    if (groups !== undefined && (!Array.isArray(groups) || groups.some((g) => !isPlain(g) || (g.hooks !== undefined && !Array.isArray(g.hooks))))) throw blocked('malformed hooks.' + ev);
  }
}

function undoBuiltInOp(op, paths, { force = false, dryRun = false, log = () => {}, resuming = false, onBeforeMutate = null }) {
  const target = op.target;
  const isResuming = Boolean(resuming || op?.rollback_state === 'in_progress');
  if (op.kind === 'json_hooks' && target) {
    const lst = fs.lstatSync(target, { throwIfNoEntry: false });
    const nonRegular = Boolean(lst && (lst.isSymbolicLink() || !lst.isFile()));
    const currentDigest = nonRegular ? BUSY : safePathDigest(target);
    const beforeDig = opBeforeDigest(op);
    if ((op.status === 'pending' || isResuming) && beforeDig !== BUSY && currentDigest === beforeDig) {
      if (dryRun) { log('  would skip ' + (isResuming ? 'already-restored' : 'pending') + ' json_hooks on ' + target + ' (file matches before-state)'); return { status: 'dry_run' }; }
      return { status: 'restored', surgical: false, noop: op.status === 'pending' && !isResuming, ...(isResuming ? { reconciled: true } : {}) };
    }
    const matchesApplied = op.digest != null && op.digest !== BUSY && currentDigest === op.digest;
    if (!force && (nonRegular || currentDigest === BUSY)) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Path ' + target + ' is a symbolic link, non-regular file, or unreadable; refusing to modify it during json_hooks rollback.', { side: 'none', fix: 'Replace ' + target + ' with a regular JSON file, or re-run with --force.' });
    if (!matchesApplied && !force) {
      if (!['claude-code', 'gemini', 'muse'].includes(op.harness)) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Concurrent edit detected in ' + target + ' during json_hooks rollback; refusing to overwrite foreign edits.', { side: 'none', fix: 'Run install.mjs --rollback --force to restore the prior file, or remove gskills hooks manually.' });
      if (lst) validateJsonHooksDoc(target, op);
    }
    if (dryRun) { log('  would undo json_hooks on ' + target + (matchesApplied ? ' (exact restore)' : ' (surgical hook removal preserving concurrent edits)')); return { status: 'dry_run' }; }
    if (matchesApplied || force) {
      onBeforeMutate?.();
      if (op.before == null) fs.rmSync(target, { recursive: true, force: true });
      else { if (nonRegular) fs.rmSync(target, { recursive: true, force: true }); writeFileAtomic(target, typeof op.before === 'string' ? op.before : JSON.stringify(op.before, null, 2) + '\n'); }
      return { status: 'restored', surgical: false };
    }
    const hookTarget = op.meta?.hook_target ?? { home: paths.gskills, app: paths.app, bun: '' };
    onBeforeMutate?.();
    if (op.harness === 'claude-code') { editClaudeHooks(target, hookTarget, true); return { status: 'restored', surgical: true }; }
    if (op.harness === 'gemini') {
      if (!op.meta?.had_prior_hooks) editGeminiHooks(target, hookTarget, true);
      if (op.meta?.include_dir_added_by_tx) { try { editGeminiIncludeDir(target, op.meta.include_dir_added_by_tx, true, { homeDir: op.meta?.gemini_home ?? paths.geminiHome ?? paths.home }); } catch {} }
      return { status: 'restored', surgical: true };
    }
    editMuseHooks(target, hookTarget, true);
    return { status: 'restored', surgical: true };
  }
  if ((op.kind === 'pi_extension' || op.kind === 'workspace_meta_skill') && target) {
    const currentDigest = safePathDigest(target);
    const beforeDig = opBeforeDigest(op);
    if ((op.status === 'pending' || isResuming) && ((op.before == null && currentDigest === null) || (typeof op.before === 'string' && beforeDig !== BUSY && currentDigest === beforeDig))) {
      if (dryRun) { log('  ' + op.kind + ' at ' + target + ' already matches before-state'); return { status: 'dry_run' }; }
      return { status: 'restored', surgical: false, noop: op.status === 'pending' && !isResuming, ...(isResuming ? { reconciled: true } : {}) };
    }
    const matchesApplied = op.digest != null && op.digest !== BUSY && currentDigest === op.digest;
    if (!matchesApplied && currentDigest !== null && !force) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Path ' + target + ' changed after gskills wrote it (' + op.kind + '); refusing to overwrite concurrent edits.', { fix: 'Run install.mjs --rollback --force to overwrite, or remove ' + target + ' manually.' });
    }
    if (dryRun) { log('  would undo ' + op.kind + ' at ' + target); return { status: 'dry_run' }; }
    onBeforeMutate?.();
    if (op.before == null) {
      fs.rmSync(target, { recursive: true, force: true });
      if (op.kind === 'pi_extension') { try { fs.rmdirSync(path.dirname(target)); } catch {} }
    } else if (typeof op.before === 'string') { const tl = fs.lstatSync(target, { throwIfNoEntry: false }); if (tl && (tl.isSymbolicLink() || !tl.isFile())) fs.rmSync(target, { recursive: true, force: true }); writeFileAtomic(target, op.before); }
    return { status: 'restored', surgical: false };
  }
  return { status: 'unhandled', inverse_argv: Array.isArray(op.inverse_argv) ? op.inverse_argv : null };
}

const isOpHandled = (op, opHandlers) => typeof opHandlers?.[op.kind] === 'function' || (BUILTIN_OP_KINDS.has(op.kind) && Boolean(op.target));

export function rollbackOps(journalData, paths, { force = false, dryRun = false, preflight = false, log = () => {}, opHandlers = {}, hostStepsDone = [], onPersist = null, beforeChange = () => {} } = {}) {
  const ops = Array.isArray(journalData?.ops) ? journalData.ops : [];
  const ackSet = new Set(Array.isArray(hostStepsDone) ? hostStepsDone : []);
  const results = [];
  for (const op of [...ops].reverse()) {
    if (op.status !== 'applied' && op.status !== 'pending') continue;
    const handler = opHandlers?.[op.kind];
    if (!isOpHandled(op, opHandlers) && ackSet.has(op.id)) {
      if (dryRun) { log('  would mark manual host step ' + op.id + ' as done'); results.push({ id: op.id, kind: op.kind, target: op.target ?? null, status: 'dry_run', manual_ack: true }); continue; }
      op.status = 'rolled_back'; op.rolled_back_at = new Date().toISOString(); op.manual_ack = true; delete op.rollback_state;
      onPersist?.();
      results.push({ id: op.id, kind: op.kind, target: op.target ?? null, status: 'undone', manual_ack: true });
      continue;
    }
    const resuming = op.rollback_state === 'in_progress';
    let markedInProgress = resuming;
    const onBeforeMutate = () => { if (!dryRun && !markedInProgress) { markedInProgress = true; op.rollback_state = 'in_progress'; onPersist?.(); } if (!dryRun) beforeChange(op.target); };
    const res = typeof handler === 'function'
      ? handler(op, { paths, force, dryRun, preflight, log, currentDigest: op.target ? safePathDigest(op.target) : null, resuming, onBeforeMutate })
      : undoBuiltInOp(op, paths, { force, dryRun, log, resuming, onBeforeMutate });
    if (!dryRun && (res?.status === 'restored' || res?.status === 'undone' || res?.status === 'noop')) {
      op.status = 'rolled_back'; op.rolled_back_at = new Date().toISOString(); delete op.rollback_state;
      onPersist?.();
    }
    results.push({ id: op.id, kind: op.kind, target: op.target ?? null, ...res });
  }
  return results;
}

function validateHostStepsDone(j, hostStepsDone, opHandlers) {
  if (!Array.isArray(hostStepsDone) || hostStepsDone.length === 0) return;
  const ops = Array.isArray(j?.ops) ? j.ops : [];
  for (const rawId of hostStepsDone) {
    if (typeof rawId !== 'string' || !rawId.trim() || rawId.includes(',')) {
      throw new GskillsError('GSKILLS_USAGE', '--host-steps-done takes one operation id per flag (got ' + JSON.stringify(rawId) + ').', { fix: 'Repeat --host-steps-done <op-id> once per completed manual host step.' });
    }
    const op = ops.find((o) => o.id === rawId);
    if (!op) throw new GskillsError('GSKILLS_USAGE', 'Unknown host step id "' + rawId + '" in --host-steps-done (not found in install journal ' + j.id + ').', { fix: 'Pass only operation ids listed in unhandled_ops from the incomplete rollback output.' });
    if (op.status === 'rolled_back' && op.manual_ack) continue;
    if (isOpHandled(op, opHandlers)) throw new GskillsError('GSKILLS_USAGE', 'Operation "' + rawId + '" (' + op.kind + ') is rolled back automatically and cannot be skipped with --host-steps-done.', { fix: 'Drop --host-steps-done ' + shellQuote(rawId) + ' and re-run rollback.' });
  }
}

function annotatePartialRollbackError(err, j, paths, env = process.env, { p1Persisted = true } = {}) {
  const out = err instanceof GskillsError
    ? err
    : new GskillsError('GSKILLS_UNEXPECTED', err?.message ?? String(err), { cause: err, side: 'partial', retries: 0 });
  const phase = j?.rollback_stage ?? j?.rollback_phase ?? 'in_progress';
  out.side = 'partial';
  if (typeof out.message === 'string') {
    out.message = out.message
      .replace(/\s*Nothing was restored; your changes are kept\./g, ' Earlier rollback steps already ran and remain recorded in the journal.')
      .replace(/\s*Nothing was changed\./g, p1Persisted ? ' Earlier rollback steps already ran and remain recorded in the journal.' : ' OpenClaw config was already unregistered before persisting rollback state failed.')
      .replace(/so nothing was restored:/g, 'so remaining paths could not be restored:');
  }
  if (p1Persisted && typeof out.fix === 'string') {
    out.fix = out.fix.replace(/;\s*the rollback changed nothing\./g, '; earlier rollback steps remain recorded in the journal.');
  }
  out.recovery = p1Persisted
    ? 'Rollback stopped part way at phase ' + phase + '. Earlier rollback steps are recorded in the install journal; do not run install.mjs --resume. Fix the issue above and re-run "' + homeCommand(paths, env, 'rollback') + '" to finish.'
    : 'Rollback unregistered OpenClaw config before failing to persist ' + phase + ' to the install journal; do not run install.mjs --resume. Fix the issue above and re-run "' + homeCommand(paths, env, 'rollback') + '" to finish.';
  if (!out.fix || (typeof out.fix === 'string' && /--resume\b/.test(out.fix))) {
    out.fix = 'Resolve the issue above and re-run "' + homeCommand(paths, env, 'rollback') + '" (do not run --resume).';
  }
  out.context = { ...(out.context ?? {}), rollback_phase: phase, journal_id: j?.id ?? null, ...(p1Persisted ? {} : { p1_persisted: false }) };
  return out;
}

function collectIntentEditedPaths(j) {
  const out = new Set();
  for (const intent of Object.values(j.folder_host_intents ?? {})) {
    const targetPath = intent?.dest ?? intent?.target_path;
    if (!targetPath) continue;
    const res = path.resolve(targetPath);
    const inv = inspectFolderInventory(targetPath);
    const cleanDir = inv.kind === 'directory' && !inv.hasSymlink && !inv.unreadable;
    if (intent?.state === 'prepared') {
      if (cleanDir) { const d = inventoryDigest(inv); if (d !== intent.before_digest && d !== intent.desired_digest) out.add(res); }
      else if (inv.kind === 'symlink' || inv.hasSymlink || inv.unreadable) out.add(res);
    } else if (intent?.state === 'committed' || intent?.state === 'claimed') {
      const exp = intent.state === 'committed' ? (intent.final_digest ?? intent.desired_digest ?? null) : (intent.desired_digest ?? null);
      if (cleanDir) { if (!exp || inventoryDigest(inv) !== exp) out.add(res); }
      else if (inv.kind !== 'missing') out.add(res);
    } else if (intent?.state === 'claiming') {
      if (inv.kind === 'symlink' || inv.hasSymlink || inv.unreadable) out.add(res);
      else if (inv.kind === 'directory') { if (Object.keys(inv.entries ?? {}).length > 0 && (!intent.desired_digest || inventoryDigest(inv) !== intent.desired_digest)) out.add(res); }
      else if (inv.kind !== 'missing') out.add(res);
    }
  }
  return out;
}

const mayHoldEdits = (paths, p) => ![paths.app, paths.bunBin && path.join(paths.bunBin, 'gskills'), paths.state, paths.receipt, paths.manifest].includes(p) && !path.basename(p).startsWith('.gbrain-connection-') && !isCatalogDirPath(p);
const keptLine = (k) => 'Kept a copy of ' + (k.changed_files ? 'your changed files in ' : '') + k.path + ': ' + k.copy;

// The files at or below p. A linked file at p itself counts as the file it leads to.
function filesAt(p) {
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return st?.isFile() ? [p] : [];
  if (fs.lstatSync(p).isSymbolicLink()) return [];
  return fs.readdirSync(p, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesAt(path.join(p, e.name)) : e.isFile() || e.isSymbolicLink() ? [path.join(p, e.name)] : []));
}

function sameFile(a, b) {
  const [x, y] = [a, b].map((p) => fs.lstatSync(p, { throwIfNoEntry: false }));
  if (x?.isSymbolicLink() && y?.isSymbolicLink()) return fs.readlinkSync(a) === fs.readlinkSync(b);
  return Boolean(x?.isFile() && y?.isFile() && (x.ino !== y.ino || x.dev !== y.dev) && x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b)));
}

// Copies the user's possible edits before an install that stopped part way is
// finished or rolled back, or before --force goes over them. After such a stop
// (stopped) no record tells an edit from what gskills wrote, so this copies every
// file that differs from its backup, the release and gskills' last recorded
// write. For skills and settings it does so after a finished install too, because an edit made while that install ran is part of
// its record. The copies go to a new folder in the user's home, each at its full
// path, and the journal lists them, one entry a skill, so that every later run
// names them. With late, it only looks at that path, which is about to be
// replaced and is now at lateAt.
export function keepEdits(paths, j, { stopped = false, force = false, changed = [], hosts = [], late = null, lateAt = late, code = 'GSKILLS_ROLLBACK_BLOCKED', log = () => {} } = {}) {
  // What a resumed install recorded can already include an edit.
  const recorded = (p, digest) => !j.resumed_at && typeof digest === 'string' && digest !== BUSY && safePathDigest(p) === digest;
  const inside = (p, dir) => p === dir || p.startsWith(dir + path.sep);
  const isFile = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile();
  const places = [];
  if (late) {
    const t = (j.touched ?? []).find((x) => inside(late, x.path));
    places.push({ at: lateAt, path: late, backup: t?.backup ? path.join(t.backup, path.relative(t.path, late)) : hosts.find((h) => h.at === late)?.backup });
  } else for (const t of j.touched ?? []) {
    if ((t.restored && !changed.includes(t.path)) || !mayHoldEdits(paths, t.path)) continue;
    const own = !changed.includes(t.path) && (!stopped || recorded(t.path, t.after));
    if (own && isFile(t.path) && [paths.gskills, paths.claudePlugins].some((d) => inside(t.path, d))) continue;
    places.push({ at: t.path, backup: t.backup, skillsOnly: own && !isFile(t.path) && t.path !== paths.config });
  }
  if (!late) {
    if (stopped || force) places.push(...hosts);
    for (const op of j.ops ?? []) if (op.target && ['applied', 'pending'].includes(op.status) && !recorded(op.target, op.digest) && !recorded(op.target, opBeforeDigest(op))) places.push({ at: op.target });
    if ((stopped || force) && !j.hermes_rolled_back) places.push(...[...(j.hermes_files ?? []), j.hermes_tx?.config_file, j.hermes_tx?.allowlist_file].filter(Boolean).map((at) => ({ at })));
  }
  // The same file in the installed app or, for a plugin copy, in gskills' own
  // folder sits under some end of its path.
  const released = (file) => file.split(path.sep).flatMap((_, i, parts) => [paths.app, paths.gskills].filter(Boolean).map((d) => path.join(d, ...parts.slice(i + 1)))).filter((p) => p !== file);
  const home = paths.home ?? path.dirname(paths.journal);
  let folder = null;
  j.kept ??= [];
  const first = late ? j.kept.length : 0;
  try {
    for (const { at, path: root = at, backup, skillsOnly } of places) for (const from of filesAt(at)) {
      const rel = path.relative(at, from);
      const file = path.join(root, rel);
      const parts = file.split(path.sep);
      const inSkill = from === at ? 0 : parts.indexOf('skills', root.split(path.sep).length - 2) + 1;
      if (skillsOnly && !inSkill) continue;
      const earlier = j.kept.filter((k) => file === k.path || file.startsWith(k.path + path.sep)).map((k) => path.join(k.copy, path.relative(k.path, file))).filter((p) => fs.lstatSync(p, { throwIfNoEntry: false })).slice(-1);
      if ([...(backup ? [path.join(backup, rel)] : []), ...released(file), ...earlier].some((p) => sameFile(from, p))) continue;
      folder ??= fs.mkdtempSync(path.join(home, 'gskills-kept-'));
      const inFolder = (p) => path.join(folder, path.resolve(p));
      fs.mkdirSync(path.dirname(inFolder(file)), { recursive: true });
      if (from === at) fs.copyFileSync(from, inFolder(file)); else fs.cpSync(from, inFolder(file), { verbatimSymlinks: true });
      const item = inSkill ? parts.slice(0, inSkill + 1).join(path.sep) : file;
      if (!j.kept.some((k) => k.copy === inFolder(item))) j.kept.push({ path: item, copy: inFolder(item), ...(item === file ? {} : { changed_files: true }) });
    }
  } catch (e) {
    throw new GskillsError(code, 'A copy of files that may hold your edits could not be made in ' + (folder ?? home) + ' (' + e.message + '), so ' + (late ?? 'nothing') + ' was ' + (late ? 'left as it is.' : 'changed.'), { fix: 'Make sure ' + home + ' is writable and has free space, and that you can read the file named above, then run the same command again.' });
  }
  for (const k of j.kept.slice(first, first + 50)) log(keptLine(k));
  if (j.kept.length > first + 50) log('Kept copies of ' + (j.kept.length - first - 50) + ' more in ' + [...new Set(j.kept.map((k) => k.copy.slice(0, -path.resolve(k.path).length)))].join(' and ') + '.');
}

// Deletes p, but first moves it out of the way and hands it to keep, so that no
// edit can come between the look and the delete. A save may put p back meanwhile,
// or land in the moved folder from a program that had it open, so it looks
// again. If the saves don't stop, it stops and leaves everything there. A folder
// that can't be moved, such as one from a container image, is checked in place.
function discardAfter(p, keep, code) {
  const there = () => fs.lstatSync(p, { throwIfNoEntry: false });
  for (let looks = 0; there();) {
    let old = path.join(path.dirname(p), '.' + path.basename(p) + '.gskills-old-' + randomBytes(4).toString('hex'));
    try { fs.renameSync(p, old); } catch { old = p; }
    try {
      for (let seen; seen !== (seen = safePathDigest(old));) {
        if (looks++ === 10) throw new GskillsError(code, 'Another program keeps saving to ' + p + ', so gskills left it as it is.', { fix: 'Close the program that writes there, then run the same command again.' });
        keep(old);
      }
    } catch (e) { if (!there()) fs.renameSync(old, p); throw e; }
    fs.rmSync(old, { recursive: true, force: true });
  }
}

function restoreOneTouchedEntry(t, j, paths, discard) {
  if (t.existed && t.is_symlink) {
    fs.mkdirSync(path.dirname(t.path), { recursive: true });
    const curLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
    const tmpLink = path.join(path.dirname(t.path), '.' + path.basename(t.path) + '.gskills-restore-' + process.pid + '-' + randomBytes(4).toString('hex'));
    fs.symlinkSync(t.symlink_target, tmpLink);
    try {
      if (curLst && !curLst.isSymbolicLink()) discard(t.path);
      fs.renameSync(tmpLink, t.path);
    } catch (e) { fs.rmSync(tmpLink, { force: true }); throw e; }
    return;
  }
  if (t.existed && t.legacy_migrated_generation) {
    const legacyDir = path.join(path.dirname(t.path), 'app-generations', t.legacy_migrated_generation);
    if (fs.existsSync(legacyDir)) {
      const curLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
      if (curLst?.isSymbolicLink()) fs.unlinkSync(t.path); else if (curLst) fs.rmSync(t.path, { recursive: true, force: true });
      fs.renameSync(legacyDir, t.path);
      return;
    }
    fs.mkdirSync(path.dirname(t.path), { recursive: true });
    const stageDir = fs.mkdtempSync(path.join(path.dirname(t.path), '.gskills-restore-'));
    const staged = path.join(stageDir, path.basename(t.path));
    fs.cpSync(t.backup, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    fs.rmSync(t.path, { recursive: true, force: true });
    fs.renameSync(staged, t.path);
    fs.rmdirSync(stageDir);
    return;
  }
  if (t.existed) {
    fs.mkdirSync(path.dirname(t.path), { recursive: true });
    const preferredParent = t.external_restore_parent ?? path.dirname(t.path);
    let stageDir;
    try { fs.mkdirSync(preferredParent, { recursive: true }); stageDir = fs.mkdtempSync(path.join(preferredParent, '.gskills-restore-')); }
    catch { fs.mkdirSync(paths.gskills, { recursive: true, mode: 0o700 }); stageDir = fs.mkdtempSync(path.join(paths.gskills, '.gskills-restore-')); }
    const staged = path.join(stageDir, path.basename(t.path));
    try {
      fs.cpSync(t.backup, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      discard(t.path);
      try { fs.renameSync(staged, t.path); }
      catch (renameErr) { if (renameErr.code !== 'EXDEV') throw renameErr; fs.cpSync(staged, t.path, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true }); }
    } finally { fs.rmSync(stageDir, { recursive: true, force: true }); }
    return;
  }
  discard(t.path);
  if (t.allow_symlink && j.app_generation_created && j.app_generation_after?.generation) {
    const genRoot = path.join(path.dirname(t.path), 'app-generations');
    fs.rmSync(path.join(genRoot, j.app_generation_after.generation), { recursive: true, force: true });
    try { fs.rmdirSync(genRoot); } catch {}
  }
  if (t.remove_empty_parent) { try { fs.rmdirSync(path.dirname(t.path)); } catch {} }
}

export function rollback(paths, { force = false, dryRun = false, log = () => {}, checked, preflightUnregister, unregister, openclawPluginPlan, mine, preflightPluginHosts, pluginHosts, hermesRollback, postCleanup, postCleanupMeta = null, opHandlers = {}, hostStepsDone = [], onPhase = null, env = process.env, catalogOpts = null } = {}) {
  // P0_PREFLIGHT (strictly read-only: zero writes to disk or journal)
  const classified = classifyJournal(paths);
  if (classified.state === 'absent') throw new GskillsError('GSKILLS_NOT_INSTALLED', 'There is no install journal to roll back.', { context: { journal: paths.journal } });
  if (classified.state === 'untrusted') throw makeUntrustedJournalError(paths, classified, env, { dryRun });
  const j = classified.journal;
  if (classified.state === 'rolled_back') throw new GskillsError('GSKILLS_USAGE', 'The last install (' + j.id + ') was already rolled back.', { fix: 'Nothing to do.' });
  if (checked !== undefined && j.id !== checked) throw new GskillsError('GSKILLS_USAGE', 'Another gskills command finished while this rollback was checking OpenClaw\'s folders, so the change it would undo is not the one it checked. Nothing was changed.', { fix: 'Run the rollback again' });
  const isResumingRollback = classified.state === 'rollback_in_progress' || classified.state === 'rollback_incomplete';
  const wasInterruptedInstall = classified.state === 'install_interrupted';
  const touchedList = Array.isArray(j.touched) ? j.touched : [];
  if (!isResumingRollback) {
    delete j.touched_restored;
    delete j.plugin_hosts_restored;
    delete j.restored_plugin_hosts;
    delete j.openclaw_config_unregistered;
    delete j.openclaw_plugin_plan_done;
    delete j.hermes_rolled_back;
    delete j.rollback_cleanup;
    delete j.rollback_started_at;
    delete j.rollback_phase;
    delete j.rollback_stage;
    delete j.rollback_incomplete;
    delete j.unhandled_ops;
    for (const t of touchedList) { delete t.restored; delete t.catalog_restore_state; delete t.catalog_restore_before; }
    for (const op of Array.isArray(j.ops) ? j.ops : []) delete op.rollback_state;
    if (j.mine && typeof j.mine === 'object') delete j.mine.rolled_back;
  }
  const maybeAnnotate = (err) => (isResumingRollback ? annotatePartialRollbackError(err, j, paths, env) : err);
  validateHostStepsDone(j, hostStepsDone, opHandlers);
  const merges = j.mine?.rolled_back ? [] : j.mine?.merges ?? [];
  const pending = j.mine?.rolled_back ? [] : j.mine?.pending ?? [];
  let history = null;
  try { history = (merges.length || pending.length) && mine ? mine(merges, { id: j.id, force, pending, what: j.mine?.command ? 'gskills mine ' + j.mine.command : 'install ' + j.id }) : null; }
  catch (e) { throw maybeAnnotate(e); }

  let dryOpsResult = [];
  if (Array.isArray(j.ops) && j.ops.length) {
    try { dryOpsResult = rollbackOps(j, paths, { force, dryRun: true, preflight: !dryRun, log: dryRun ? log : () => {}, opHandlers, hostStepsDone }); }
    catch (e) { throw maybeAnnotate(e); }
  }

  const safeEntryDigest = (p, t, { allowSymlink = true } = {}) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) {
      const symAllowed = allowSymlink && Boolean(t?.allow_symlink || t?.is_symlink || (typeof t?.after === 'string' && t.after.startsWith('symlink:')));
      if (!symAllowed) return BUSY;
    } else if (!st.isFile() && !st.isDirectory()) return BUSY;
    try { return entryDigest(p, t); } catch { return BUSY; }
  };
  const beforeDigest = (t) => (!t.existed ? null : t.is_symlink ? 'symlink:' + t.symlink_target : t.backup && fs.lstatSync(t.backup, { throwIfNoEntry: false }) ? safeEntryDigest(t.backup, t, { allowSymlink: false }) : BUSY);
  const alreadyMatchesBefore = (t) => (!t.existed ? !fs.lstatSync(t.path, { throwIfNoEntry: false }) : beforeDigest(t) !== BUSY && safeEntryDigest(t.path, t) === beforeDigest(t));
  const rolledStages = new Set(Object.values(j.plugin_hosts ?? {}).map((tx) => tx?.rollback_stage_path).filter(Boolean));
  const resumingP3 = isResumingRollback && (ROLLBACK_PHASE_RANK[j.rollback_stage] ?? -1) >= ROLLBACK_PHASE_RANK[ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED];
  const pendingTouched = j.touched_restored ? [] : touchedList.filter((t) => !t.restored);

  let changed = [];
  const p0CatalogSnapshots = new Map();
  const catOpts = catalogOpts && typeof catalogOpts === 'object' ? catalogOpts : {};
  if (pendingTouched.length) {
    const missing = pendingTouched.filter((t) => {
      if (isCatalogDirPath(t.path)) {
        if (resumingP3 && catalogAlreadyMatchesBefore(t)) return false;
        return !validateCatalogBackup(t).ok;
      }
      if (!t.existed || (resumingP3 && alreadyMatchesBefore(t))) return false;
      if (t.is_symlink) return !t.symlink_target || !fs.existsSync(path.resolve(path.dirname(t.path), t.symlink_target));
      if (t.legacy_migrated_generation && fs.existsSync(path.join(path.dirname(t.path), 'app-generations', t.legacy_migrated_generation))) return false;
      return !t.backup || !fs.lstatSync(t.backup, { throwIfNoEntry: false });
    }).map((t) => t.path);
    if (missing.length) throw maybeAnnotate(new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The backups of these paths are missing, so nothing was restored: ' + missing.join(', '), { fix: 'Restore those files by hand or from your own backup; the rollback changed nothing.' }));
    for (const t of pendingTouched) {
      if (!isCatalogDirPath(t.path) || (resumingP3 && catalogAlreadyMatchesBefore(t))) continue;
      if (isCatalogParentSymlink(t.path)) throw maybeAnnotate(new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Catalog parent ' + path.dirname(t.path) + ' is a symbolic link; refusing to modify it.', { fix: 'Inspect ' + path.dirname(t.path) + ' and replace the symbolic link with a real directory before retrying.' }));
      const liveLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
      p0CatalogSnapshots.set(t.path, { existed: Boolean(liveLst) });
      if (liveLst && !liveLst.isSymbolicLink() && liveLst.isDirectory()) {
        try { waitForCatalogLeaseFreeReadOnly(t.path, { paths, env, ...catOpts }); } catch (e) { throw maybeAnnotate(e); }
      }
    }
    const intentEditedPaths = collectIntentEditedPaths(j);
    changed = pendingTouched.filter((t) => {
      if (isCatalogDirPath(t.path)) {
        let unlockedRetried = false;
        for (let waits = 0; ; ) {
          const v = validateCatalogEntryForRollback(t, { resumingP3, rolledStages });
          if (v.ok) return false;
          if (v.missingBackup) throw maybeAnnotate(new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The backups of these paths are missing, so nothing was restored: ' + t.path, { fix: 'Restore those files by hand or from your own backup; the rollback changed nothing.' }));
          const lp = probeCatalogLease(t.path, { now: catOpts.now ?? Date.now });
          if (lp.held || (lp.state === 'unsafe' && lp.reason !== 'catalog_symlink' && lp.reason !== 'catalog_not_directory')) {
            if (lp.held && waits >= 3) throw maybeAnnotate(makeCatalogLeaseLostError(t.path, paths, env));
            try { waitForCatalogLeaseFreeReadOnly(t.path, { paths, env, ...catOpts }); } catch (e) { throw maybeAnnotate(e); }
            waits++;
            continue;
          }
          if (!unlockedRetried) { unlockedRetried = true; continue; }
          return true;
        }
      }
      if (resumingP3 && alreadyMatchesBefore(t)) return false;
      if (intentEditedPaths.has(path.resolve(t.path))) return true;
      const cur = safeEntryDigest(t.path, t);
      const b = beforeDigest(t);
      if (rolledStages.has(t.path) && b !== BUSY && cur === b) return false;
      return (t.after !== undefined && (t.after === BUSY || cur === BUSY || cur !== t.after))
        || (t.after === undefined && t.protect_unstamped && (b === BUSY || cur === BUSY || cur !== b));
    }).map((t) => t.path);
    if (changed.length && !force) {
      let guarded = [];
      try { guarded = Object.values(readJson(paths.state).guard?.entries ?? {}).map((e) => e.file); } catch {}
      const hit = changed.some((p) => guarded.includes(p));
      throw maybeAnnotate(new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'These paths changed after gskills last wrote them, so restoring them would lose those changes: ' + changed.join(', ') + '. Nothing was restored; your changes are kept.', {
        fix: hit ? 'To take out only gskills\' ask-first rules and keep everything else in those files, run: gskills guard off. To undo the rest of the install too, and put those files back as they were before it (losing your changes to them), run: gskills rollback --force.' : 'Run the rollback again with --force to restore them anyway.',
      }));
    }
  }

  let pluginPreflight = null;
  if (preflightPluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length && !j.plugin_hosts_restored) {
    try { pluginPreflight = preflightPluginHosts(j, { force, dryRun }); } catch (e) { throw maybeAnnotate(e); }
  }

  const legacyPluginPlan = j.openclaw_plan && !Array.isArray(j.openclaw_plan.after) ? j.openclaw_plan : null;
  const pluginPlan = j.openclaw_plugin_plan ?? legacyPluginPlan;
  const extraDirsPlan = j.openclaw_plan && Array.isArray(j.openclaw_plan.after) ? j.openclaw_plan : null;
  const change = j.openclaw_config ?? extraDirsPlan;
  const declined = Boolean(j.openclaw_config?.declined);
  const planned = !j.openclaw_config?.applied;

  if (pluginPlan && !j.openclaw_plugin_plan_done) {
    if (typeof openclawPluginPlan === 'function') {
      try {
        const prePlan = openclawPluginPlan(pluginPlan, { force, dryRun: true, log: dryRun ? log : () => {}, preflight: !dryRun });
        if (!dryRun && prePlan?.blocked) openclawPluginPlan(pluginPlan, { force, dryRun: false, log });
      } catch (e) { throw maybeAnnotate(e); }
    } else if (dryRun) log('  would leave OpenClaw plugin plan (' + (pluginPlan.plugin_id ?? 'gskills-skill-resolver') + ') host config untouched');
  }

  const needsUnregister = Boolean(change && Array.isArray(change.after) && !j.openclaw_config_unregistered && typeof unregister === 'function');
  const unregisterExpect = declined ? [] : planned ? change?.after : undefined;
  const unregisterBeforeP1 = needsUnregister && !isResumingRollback && !wasInterruptedInstall;
  if (!dryRun && needsUnregister && !unregisterBeforeP1 && typeof preflightUnregister === 'function') {
    try { preflightUnregister(change, { expect: unregisterExpect }); }
    catch (e) { throw maybeAnnotate(e); }
  }

  onPhase?.(ROLLBACK_PHASES.P0_PREFLIGHT, j);
  const hasOpenclaw = Boolean(j.openclaw || j.openclaw_config || j.openclaw_plan || j.openclaw_plugin_plan || (Array.isArray(j.ops) && j.ops.some((o) => o.kind === 'openclaw_plugin')));

  if (dryRun) {
    if (change && Array.isArray(change.after) && !j.openclaw_config_unregistered) {
      if (declined) log('  would leave OpenClaw\'s ' + change.setting + ' as it is, since OpenClaw refused the install\'s write; while the list names ' + change.after.at(-1) + ', it changes nothing and prints the command that takes it out');
      else log('  would remove ' + change.after.at(-1) + ' from OpenClaw\'s ' + change.setting + (planned ? ' only if the list is still exactly the one ' + (j.openclaw_config ? 'the install\'s unfinished write' : 'the printed command') + ' makes; while the list names that folder in any other way, it changes nothing and prints the command that takes it out' : ' if it is still there'));
    }
    if (history?.skipped) log('  would leave the history of your own skills as it is: it no longer holds the merges install ' + j.id + ' made into ' + merges.map((m) => m.skill).join(', ') + ' (--force).');
    else if (history) log(merges.length ? '  would add a version of ' + merges.map((m) => m.skill).join(', ') + ' from before the ' + (j.mine?.command ? 'change' : 'install') + ' to the history of your own skills' : '  would put back the updates from gskills that waited for ' + pending.map((p) => p.skill).join(', ') + ' before the install');
    const dryPluginHosts = pluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length && !j.plugin_hosts_restored ? pluginHosts(j, { force, dryRun: true, log, preflight: pluginPreflight }) : [];
    for (const t of [...pendingTouched].reverse()) log('  would restore ' + t.path);
    const dryHermes = hermesRollback && j.hermes_tx && !j.hermes_rolled_back ? hermesRollback(j.hermes_tx, { force, dryRun: true, log }) : null;
    const dryUnhandled = dryOpsResult.filter((r) => r.status === 'unhandled');
    return { id: j.id, restored: [], restoredPluginHosts: dryPluginHosts, ops: dryOpsResult, incomplete: dryUnhandled.length > 0, unhandledOps: dryUnhandled, hermes: Boolean(dryHermes?.rolledBack), openclaw: hasOpenclaw, mine: Boolean(j.mine) };
  }
  const fileTargets = [...(j.ops ?? []).map((o) => o.target), j.hermes_tx?.config_file, j.hermes_tx?.allowlist_file].filter(Boolean);
  const hosts = (pluginPreflight ?? []).filter((a) => !a.alreadyDone && a.info.entry && a.info.installedPath).map((a) => ({ at: a.info.installedPath, backup: a.tx.prior_backup, before: a.before }));
  const seen = new Map([...pendingTouched.map((t) => t.path), ...fileTargets, ...hosts.map((h) => h.at)].filter((p) => mayHoldEdits(paths, p)).map((p) => [p, hosts.find((h) => h.at === p)?.before ?? safePathDigest(p)]));
  try {
    keepEdits(paths, j, {
      stopped: wasInterruptedInstall || isResumingRollback || Boolean(j.resumed_at), force, changed, hosts, log,
    });
  } catch (e) { throw maybeAnnotate(e); }
  const keepLate = (p, at = p) => { if (seen.has(p) && safePathDigest(at) !== seen.get(p)) { keepEdits(paths, j, { late: p, lateAt: at, hosts, log }); writeJournal(paths, j); } };
  const discard = (p) => (seen.has(p) ? discardAfter(p, (old) => keepLate(p, old), 'GSKILLS_ROLLBACK_BLOCKED') : fs.rmSync(p, { recursive: true, force: true }));
  let unregisteredNow = false;
  if (unregisterBeforeP1) {
    try { unregister(change, { expect: unregisterExpect }); unregisteredNow = true; }
    catch (e) { throw maybeAnnotate(e); }
  }

  // P1_MARK_ROLLING_BACK (v1.0.2 --resume downgrade-safe checkpoint)
  if (!isResumingRollback) {
    j.rollback_saved_steps = Array.isArray(j.steps) ? [...j.steps] : [];
    j.rollback_stage = ROLLBACK_PHASES.P1_MARK_ROLLING_BACK;
  } else {
    if (!Array.isArray(j.rollback_saved_steps)) j.rollback_saved_steps = Array.isArray(j.steps) ? [...j.steps] : [];
    advanceRollbackStage(j, ROLLBACK_PHASES.P1_MARK_ROLLING_BACK);
  }
  j.steps = [];
  j.status = 'failed';
  j.rollback_phase = 'in_progress';
  j.rollback_started_at ??= new Date().toISOString();
  if (unregisteredNow) j.openclaw_config_unregistered = true;
  if (postCleanupMeta && !j.rollback_cleanup?.meta) j.rollback_cleanup = { done_steps: Array.isArray(j.rollback_cleanup?.done_steps) ? j.rollback_cleanup.done_steps : [], meta: postCleanupMeta };
  try { writeJournal(paths, j); }
  catch (e) { throw unregisteredNow ? annotatePartialRollbackError(e, j, paths, env, { p1Persisted: false }) : e; }
  onPhase?.(ROLLBACK_PHASES.P1_MARK_ROLLING_BACK, j);

  const persist = () => writeJournal(paths, j);
  let opsResult = [];
  let restoredPluginHosts = Array.isArray(j.restored_plugin_hosts) ? [...j.restored_plugin_hosts] : [];
  let hermesResult = null;

  try {
    // P2_HOST_OPS
    advanceRollbackStage(j, ROLLBACK_PHASES.P2_HOST_OPS); persist(); onPhase?.(ROLLBACK_PHASES.P2_HOST_OPS, j);
    if (needsUnregister && !unregisterBeforeP1 && !j.openclaw_config_unregistered) {
      unregister(change, { expect: declined ? [] : planned ? change.after : undefined });
      j.openclaw_config_unregistered = true; persist();
    }
    opsResult = Array.isArray(j.ops) && j.ops.length ? rollbackOps(j, paths, { force, dryRun: false, log, opHandlers, hostStepsDone, onPersist: persist, beforeChange: keepLate }) : [];
    for (const { target: p } of j.ops ?? []) if (seen.has(p)) seen.set(p, safePathDigest(p));
    const unhandledOps = opsResult.filter((r) => r.status === 'unhandled').map((r) => ({ id: r.id, kind: r.kind, target: r.target ?? null, ...(Array.isArray(r.inverse_argv) ? { inverse_argv: r.inverse_argv } : {}) }));
    if (unhandledOps.length > 0) {
      j.rollback_incomplete = true; j.unhandled_ops = unhandledOps; persist();
      return { id: j.id, restored: touchedList.filter((t) => t.restored).map((t) => t.path), restoredPluginHosts, ops: opsResult, incomplete: true, unhandledOps, hermes: Boolean(j.hermes_rolled_back), openclaw: hasOpenclaw, mine: Boolean(j.mine) };
    }
    if (j.rollback_incomplete !== undefined || j.unhandled_ops !== undefined) { delete j.rollback_incomplete; delete j.unhandled_ops; persist(); }

    // P3_CATALOG_AND_TOUCHED: mine/pluginHosts first, then acquire catalog O_EXCL leases & re-validate right before touched restore
    advanceRollbackStage(j, ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED); persist(); onPhase?.(ROLLBACK_PHASES.P3_CATALOG_AND_TOUCHED, j);
    if (history?.skipped) log('Left the history of your own skills as it is: it no longer holds the merges install ' + j.id + ' made into ' + merges.map((m) => m.skill).join(', ') + ' (--force).');
    else if (history) {
      const r = history.apply(); j.mine.rolled_back = r.commit ?? true; persist();
      if (r.commit) log('Put back ' + r.skills.join(', ') + ' as before ' + (j.mine?.command ? 'gskills mine ' + j.mine.command : 'install ' + j.id) + ', as a new version in your history (' + r.commit.slice(0, 12) + ').');
      if (r.base_lost?.length) log('The version ' + r.base_lost.join(', ') + ' started from was no longer in your history (a git gc removed it), so gskills finds it again from the installed release at the next upgrade.');
    }
    if (pluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length && !j.plugin_hosts_restored) {
      restoredPluginHosts = pluginHosts(j, { force, dryRun: false, log, preflight: pluginPreflight, beforeChange: keepLate });
      j.plugin_hosts_restored = true; j.restored_plugin_hosts = restoredPluginHosts; persist();
    }
    if (!j.touched_restored) {
      const pendingCatalogs = touchedList.filter((t) => !t.restored && isCatalogDirPath(t.path));
      const catalogLeases = pendingCatalogs.length
        ? acquireCatalogLeasesForRollback(pendingCatalogs, { p0Snapshots: p0CatalogSnapshots, force, resumingP3, paths, env, ...catOpts })
        : { leaseMap: new Map(), releaseAll: () => {} };
      try {
        if (pendingCatalogs.length) {
          const postMissing = [], postBlocked = [], leaseNow = catOpts.now ?? Date.now;
          for (const t of pendingCatalogs) {
            const leaseRec = catalogLeases.leaseMap.get(t.path);
            if (leaseRec && !holdsCatalogLease(leaseRec.lease, { now: leaseNow })) throw makeCatalogLeaseLostError(t.path, paths, env);
            const v = validateCatalogEntryForRollback(t, { resumingP3, rolledStages, createdEmpty: Boolean(leaseRec?.createdEmpty) });
            if (!v.ok && !v.missingBackup && leaseRec && !holdsCatalogLease(leaseRec.lease, { now: leaseNow })) throw makeCatalogLeaseLostError(t.path, paths, env);
            if (v.missingBackup) postMissing.push(t.path);
            else if (!v.ok && !force) postBlocked.push(t.path);
          }
          if (postMissing.length) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The backups of these paths are missing, so remaining paths could not be restored: ' + postMissing.join(', '), { fix: 'Restore those files by hand or from your own backup.' });
          if (postBlocked.length) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'These paths changed after gskills last wrote them, so restoring them would lose those changes: ' + postBlocked.join(', ') + '.', { fix: 'Run the rollback again with --force to restore them anyway.' });
        }
        for (const t of [...touchedList].reverse()) {
          if (t.restored) continue;
          if (isCatalogDirPath(t.path)) {
            if (!(resumingP3 && catalogAlreadyMatchesBefore(t))) {
              restoreCatalogEntryUnderLease(t, catalogLeases.leaseMap.get(t.path), {
                onBeforeMutate: (before) => { t.catalog_restore_state = 'in_progress'; if (!t.catalog_restore_before && before) t.catalog_restore_before = before; persist(); },
                paths, env, ...catOpts,
              });
            }
            delete t.catalog_restore_state; delete t.catalog_restore_before;
          } else if (!(resumingP3 && alreadyMatchesBefore(t))) {
            restoreOneTouchedEntry(t, j, paths, discard);
          }
          t.restored = true; persist();
        }
        j.touched_restored = true; persist();
      } finally { catalogLeases.releaseAll(); }
    }

    // P4_OPENCLAW_PLAN
    advanceRollbackStage(j, ROLLBACK_PHASES.P4_OPENCLAW_PLAN); persist(); onPhase?.(ROLLBACK_PHASES.P4_OPENCLAW_PLAN, j);
    if (pluginPlan && !j.openclaw_plugin_plan_done && typeof openclawPluginPlan === 'function') {
      openclawPluginPlan(pluginPlan, { force, dryRun: false, log });
      j.openclaw_plugin_plan_done = true; persist();
    }

    // P5_HERMES
    advanceRollbackStage(j, ROLLBACK_PHASES.P5_HERMES); persist(); onPhase?.(ROLLBACK_PHASES.P5_HERMES, j);
    if (hermesRollback && j.hermes_tx && !j.hermes_rolled_back) {
      for (const p of [j.hermes_tx.config_file, j.hermes_tx.allowlist_file]) keepLate(p);
      hermesResult = hermesRollback(j.hermes_tx, { force, dryRun: false, log });
      j.hermes_rolled_back = Boolean(hermesResult?.rolledBack ?? true); persist();
    }

    // P6_POST_CLEANUP
    advanceRollbackStage(j, ROLLBACK_PHASES.P6_POST_CLEANUP);
    j.rollback_cleanup ??= { done_steps: [] };
    if (!Array.isArray(j.rollback_cleanup.done_steps)) j.rollback_cleanup.done_steps = [];
    persist(); onPhase?.(ROLLBACK_PHASES.P6_POST_CLEANUP, j);

    const partialResult = { id: j.id, restored: touchedList.filter((t) => t.restored).map((t) => t.path), restoredPluginHosts, ops: opsResult, incomplete: false, unhandledOps: [], hermes: Boolean(hermesResult?.rolledBack || j.hermes_rolled_back), openclaw: hasOpenclaw, mine: Boolean(j.mine), kept: j.kept };
    const cleanupSteps = typeof postCleanup === 'function' ? postCleanup(partialResult, j) : Array.isArray(postCleanup) ? postCleanup : [];
    for (const step of cleanupSteps) {
      if (!step || typeof step.id !== 'string' || typeof step.run !== 'function' || j.rollback_cleanup.done_steps.includes(step.id)) continue;
      step.run(partialResult, j);
      j.rollback_cleanup.done_steps.push(step.id);
      persist();
    }

    // P7_COMMIT_ROLLED_BACK
    delete j.rollback_phase; delete j.rollback_stage; delete j.rollback_incomplete; delete j.unhandled_ops;
    j.status = 'rolled_back'; j.rolled_back_at = new Date().toISOString(); persist();
    onPhase?.(ROLLBACK_PHASES.P7_COMMIT_ROLLED_BACK, j);
    return partialResult;
  } catch (err) {
    throw annotatePartialRollbackError(err, j, paths, env);
  }
}
