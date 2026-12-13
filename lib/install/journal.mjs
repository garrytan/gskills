import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { catalogDigest, checkCatalogParent, isCatalog, renewLease, restoreCatalog, validateCatalog, withCatalogLeases } from './catalog-rollback.mjs';
import { inspectFolderInventory, inventoryDigest } from './folder-host.mjs';
import { editClaudeHooks, editGeminiHooks, editMuseHooks } from '../core/hooks.js';
import { editGeminiIncludeDir } from './gemini.mjs';
import { pathDigest, readJson, sha256, writeFileAtomic, writeJson } from './util.mjs';

export const JOURNAL_OP_KINDS = Object.freeze([
  'openclaw_plugin', 'openclaw_plugin_detach',
  'pi_extension',
  'json_hooks',
  'muse_plugin_detach',
  'workspace_meta_skill',
]);

export const BUSY = 'busy';

export function rollbackInProgress(journal) {
  return journal?.status === 'rolling_back'
    || (journal?.status !== 'rolled_back' && !rollbackIncomplete(journal) && Boolean(journal?.touched?.some(t => t.catalog_restore)));
}

export function rollbackIncomplete(journal) {
  return journal?.status === 'rollback_incomplete' || (journal?.status !== 'rolled_back' && Boolean(journal?.rollback_incomplete));
}

export function journalUnsettled(journal) {
  return journal?.status === 'running' || journal?.status === 'failed' || rollbackInProgress(journal) || rollbackIncomplete(journal);
}

const KNOWN_JOURNAL_STATUSES = new Set(['running', 'failed', 'rolling_back', 'rollback_incomplete', 'complete', 'done', 'rolled_back']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isValidJournalShape(j) {
  if (!isPlainObject(j)) return false;
  if (typeof j.status !== 'string' || !KNOWN_JOURNAL_STATUSES.has(j.status)) return false;
  if (j.id !== undefined && typeof j.id !== 'string') return false;
  if (j.touched !== undefined && (!Array.isArray(j.touched) || j.touched.some(t => !isPlainObject(t) || typeof t.path !== 'string' || !t.path.trim()))) return false;
  for (const t of j.touched ?? []) {
    if (t.restored !== undefined && typeof t.restored !== 'boolean') return false;
    const c = t.catalog_restore;
    if (c !== undefined && (!isPlainObject(c) || !isPlainObject(c.prior)
      || (c.stage !== null && (typeof c.stage !== 'string' || !isPlainObject(c.original))))) return false;
  }
  if (j.touched_restored !== undefined && typeof j.touched_restored !== 'boolean') return false;
  if ((['complete', 'done', 'rolling_back', 'rollback_incomplete'].includes(j.status) || j.rollback_incomplete) && !j.touched_restored && !Array.isArray(j.touched)) return false;
  if (j.hermes_rolled_back !== undefined && typeof j.hermes_rolled_back !== 'boolean') return false;
  if (j.rollback_steps !== undefined && !isPlainObject(j.rollback_steps)) return false;
  if (j.steps !== undefined && (!Array.isArray(j.steps) || j.steps.some(s => typeof s !== 'string'))) return false;
  if (j.unhandled_ops !== undefined && (!Array.isArray(j.unhandled_ops) || j.unhandled_ops.some(op => !isPlainObject(op)))) return false;
  if (j.ops !== undefined && (!Array.isArray(j.ops) || j.ops.some(op => !isPlainObject(op) || (op.rollback_state !== undefined && op.rollback_state !== 'in_progress')))) return false;
  if (j.rollback_cleanup !== undefined && j.rollback_cleanup !== null && !isPlainObject(j.rollback_cleanup)) return false;
  for (const list of [j.rollback_cleanup?.done_steps, j.rollback_cleanup?.restored_plugin_hosts]) {
    if (list !== undefined && (!Array.isArray(list) || list.some(key => typeof key !== 'string'))) return false;
  }
  return true;
}

export function classifyJournal(journal) {
  if (journal === null) return 'missing';
  if (!isValidJournalShape(journal)) return 'untrusted';
  if (rollbackInProgress(journal)) return 'rolling_back';
  if (rollbackIncomplete(journal)) return 'rollback_incomplete';
  return journal.status === 'done' ? 'complete' : journal.status;
}

export function inspectJournal(paths) {
  if (!paths.journal) return null;
  try {
    const stat = fs.lstatSync(paths.journal, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) return undefined;
    const j = readJson(paths.journal);
    return isValidJournalShape(j) ? j : undefined;
  } catch { return undefined; }
}

const untrustedToken = Symbol('untrusted journal');

export function journalSeenToken(inspected) {
  if (inspected === undefined) return untrustedToken;
  if (inspected === null) return null;
  return inspected.id ?? { idless: sha256(JSON.stringify(inspected)) };
}

export function readRollbackJournal(paths, seen) {
  const inspected = inspectJournal(paths);
  if (inspected === undefined) return undefined;
  const token = journalSeenToken(inspected);
  if (seen !== undefined && seen !== token && !(seen?.idless && seen.idless === token?.idless)) {
    throw new GskillsError('GSKILLS_USAGE', 'Another gskills command finished while this rollback was checking OpenClaw\'s folders, so the change it would undo is not the one it checked. Nothing was changed.', { fix: 'Run the rollback again' });
  }
  return inspected;
}

export function canRecoverInterruptedCodexMigration(inspectedJournal, activeMig, { hostStepsDone = false } = {}) {
  if (hostStepsDone || inspectedJournal === undefined || !activeMig) return false;
  if (inspectedJournal && journalUnsettled(inspectedJournal)) return false;
  return !inspectedJournal
    || inspectedJournal.status === 'rolled_back'
    || ((inspectedJournal.status === 'complete' || inspectedJournal.status === 'done') && inspectedJournal.codex_migration?.id !== activeMig.migration_id);
}

export function skipAutomaticWrites(paths) {
  return !evaluateJournalLockPolicy(inspectJournal(paths), paths, 'auto_save').allowInstalledWrite;
}

export function pendingHostSteps(ops, side = 'none') {
  const steps = ops.map(op => `${op.kind} at ${op.target ?? op.id}` + (op.inverse_argv?.length ? ` (undo arguments: ${JSON.stringify(op.inverse_argv)})` : ''));
  return new GskillsError('GSKILLS_PARTIAL_INSTALL', `Rollback still needs these host changes undone: ${steps.join('; ')}.`, {
    side, context: { unhandled_ops: ops },
    recovery: 'The journal keeps the outstanding host changes. A newer installer may be able to undo them with --rollback.',
    fix: 'Review and undo the listed changes in the host. Only after completing them, run install.mjs --rollback --host-steps-done.',
  });
}

export function assertRollbackComplete(result, dryRun) {
  if (result.incomplete) throw pendingHostSteps(result.ops.filter(op => op.status === 'unhandled'), dryRun ? 'none' : 'partial');
}

export function untrustedJournalError(paths, what = 'This command') {
  const target = paths?.journal ?? 'install-journal.json';
  return new GskillsError(
    'GSKILLS_PARTIAL_INSTALL',
    `The install journal (${target}) cannot be trusted (unreadable, corrupted, not a regular file, or unrecognized status). ${what} stopped so nothing is overwritten.`,
    {
      side: 'none',
      fix: `Inspect ${target} and restore it from a known good copy (or move the damaged file aside after verifying your installed files), then run gskills doctor.`,
      context: { journal: target, reason: 'untrusted_journal' },
    },
  );
}

export function evaluateJournalLockPolicy(journal, paths, policy = 'mutate') {
  const state = classifyJournal(journal);
  let blocker = null;
  if (state === 'untrusted') blocker = untrustedJournalError(paths, 'Nothing was changed; this command');
  if (state === 'rollback_incomplete') blocker = pendingHostSteps(journal.unhandled_ops ?? []);
  if (state === 'rolling_back') {
    blocker = new GskillsError('GSKILLS_PARTIAL_INSTALL', `Rollback of install ${journal.id ?? 'unknown'} is unfinished. Nothing was changed.`, {
      side: 'none', fix: 'Run gskills rollback (or install.mjs --rollback) to finish restoring your files first.',
    });
  }
  const lockError = ['rollback', 'auto_save', 'openclaw_host_save'].includes(policy) ? null : blocker;
  let installedBlock = null;
  if (state === 'running' || state === 'failed' || state === 'rolling_back') {
    const rolling = state === 'rolling_back';
    installedBlock = {
      code: 'GSKILLS_PARTIAL_INSTALL',
      message: (rolling ? 'Rollback of install ' : 'Install ') + (journal.id ?? 'unknown') + (rolling ? ' is unfinished' : ' stopped part way') + ', so installed skills in ' + paths?.skills + ' were not saved as your edits.',
      fix: rolling ? 'Run "gskills rollback" (or "install.mjs --rollback") to finish restoring your files first.' : 'Run "install.mjs --resume" from your gskills checkout or "gskills rollback"',
    };
  } else if (blocker) {
    const { code, message, fix } = state === 'untrusted' ? untrustedJournalError(paths, 'Installed-skill save') : blocker;
    installedBlock = { code, message, fix };
  }
  return { state, allowLock: !lockError, lockError, allowInstalledWrite: !installedBlock, installedBlock };
}

export function assertNoRollback(journal, paths = null) {
  const { lockError } = evaluateJournalLockPolicy(journal, paths);
  if (lockError) throw lockError;
}

function safePathDigest(p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) return BUSY;
  try { return pathDigest(p); } catch { return BUSY; }
}

function entryDigest(p, entry, stamp = false) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (isCatalog(entry)) return st.isDirectory() ? catalogDigest(entry, stamp) : BUSY;
  if (entry?.external_restore_parent) {
    if (st.isSymbolicLink()) return BUSY;
    if (st.isDirectory()) {
      const inv = inspectFolderInventory(p);
      if (inv.hasSymlink || inv.unreadable) return BUSY;
      return inventoryDigest(inv);
    }
  }
  if (st.isSymbolicLink()) {
    if (entry?.allow_symlink || entry?.is_symlink || (typeof entry?.after === 'string' && entry.after.startsWith('symlink:'))) {
      return 'symlink:' + fs.readlinkSync(p);
    }
    return pathDigest(p);
  }
  return pathDigest(p);
}

// The install journal (~/.gskills/install-journal.json) records, before the first
// change to each file or folder, whether it existed and where its backup is, and
// which steps finished. That is enough to resume an interrupted install or to put
// every recorded path back the way it was.
export class Journal {
  constructor(paths, data, { dryRun = false, log = () => {} } = {}) {
    this.paths = paths;
    this.data = data;
    this.dryRun = dryRun;
    this.log = log;
    this.planned = [];
  }

  static open(paths, { argv = [], fromInstalled = false, dryRun = false, resume = false, source = null, openclaw = null, roots = null, selectedHarnesses = null, syncId = null, stage1Policy = null, codexMigration = null, installProfile = null, standaloneExplicit = false, log } = {}) {
    const prior = inspectJournal(paths);
    assertNoRollback(prior, paths);
    const unfinished = prior && (prior.status === 'running' || prior.status === 'failed');
    if (resume) {
      if (!unfinished) throw new GskillsError('GSKILLS_USAGE', 'There is no unfinished install to resume.', { fix: 'Run the installer without --resume.' });
      if (!Array.isArray(prior.touched) || !Array.isArray(prior.steps)) throw untrustedJournalError(paths, 'Resume');
      const j = new Journal(paths, { ...prior, status: 'running', resumed_at: new Date().toISOString() }, { dryRun, log });
      j.save();
      return j;
    }
    if (unfinished && !dryRun) {
      throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'An earlier install (' + prior.id + ') stopped before it finished, at step "' + (prior.failed_step ?? 'unknown') + '".', {
        fix: 'Run "install.mjs --resume" to finish it, or "install.mjs --rollback" to undo it.',
        context: { journal: paths.journal },
      });
    }
    const id = new Date().toISOString().replace(/[:.]/g, '-');
    const j = new Journal(paths, {
      schema_version: 1,
      id,
      status: 'running',
      started_at: new Date().toISOString(),
      argv,
      ...(fromInstalled ? { from_installed: true } : {}),
      ...(syncId ? { sync_id: syncId } : {}),
      ...(stage1Policy ? { stage1_policy: stage1Policy } : {}),
      ...(source ? { source } : {}),
      ...(openclaw ? { openclaw } : {}),
      ...(roots ? { roots } : {}),
      ...(selectedHarnesses ? { selected_harnesses: selectedHarnesses } : {}),
      ...(codexMigration ? { codex_migration: codexMigration } : {}),
      ...(installProfile ? { install_profile: installProfile } : {}),
      ...(standaloneExplicit ? { standalone_explicit: true } : {}),
      steps: [],
      touched: [],
    }, { dryRun, log });
    j.save();
    return j;
  }

  // What --resume installs from: the source the unfinished install recorded when
  // it began. A release or branch is fetched again and must match the commit
  // (and manifest digest for releases) recorded then; a resume that names
  // another source is refused.
  static resumeSource(paths, { release = null, origin = null, expectCommit = null, expectManifest = null, srcDir }) {
    const prior = inspectJournal(paths);
    assertNoRollback(prior, paths);
    if (prior && (prior.status === 'running' || prior.status === 'failed') && (!Array.isArray(prior.touched) || !Array.isArray(prior.steps))) {
      throw untrustedJournalError(paths, 'Resume');
    }
    const src = prior?.source;
    if (!src || !(prior.status === 'running' || prior.status === 'failed')) return null;
    const recordedLabel = src.kind === 'release'
      ? src.tag + ' from ' + src.origin
      : src.kind === 'branch'
        ? 'branch ' + (src.branch ?? 'main') + ' from ' + src.origin
        : src.path;
    const fixLine = src.kind === 'release'
      ? 'install.mjs --resume   (with no --release, or with --release ' + src.tag + '), or install.mjs --rollback'
      : src.kind === 'branch'
        ? 'install.mjs --resume   (re-fetches branch ' + (src.branch ?? 'main') + ' at ' + src.commit + '), or install.mjs --rollback'
        : 'Run install.mjs --resume from ' + src.path + ', or install.mjs --rollback';
    const refuse = (what) => new GskillsError('GSKILLS_PARTIAL_INSTALL', 'The unfinished install (' + prior.id + ') was ' + what + ', so --resume cannot finish it from here.', {
      fix: fixLine,
      context: { journal: paths.journal, recorded: recordedLabel },
    });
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

  save() {
    if (!this.dryRun) writeJson(this.paths.journal, this.data, 0o600);
  }

  // Record a path before the first change to it.
  touch(p, { protectUnstamped = false, removeEmptyParent = false, allowSymlink = false, externalRestoreParent = null } = {}) {
    if (this.dryRun) {
      if (!this.planned.includes(p)) { this.planned.push(p); this.log('  would change ' + p); }
      return;
    }
    const seen = this.data.touched.find((t) => t.path === p);
    if (isCatalog(seen ?? { path: p, external_restore_parent: externalRestoreParent })) checkCatalogParent(p);
    if (seen) {
      let dirty = false;
      if (protectUnstamped && !seen.protect_unstamped) { seen.protect_unstamped = true; dirty = true; }
      if (allowSymlink && !seen.allow_symlink) { seen.allow_symlink = true; dirty = true; }
      if (externalRestoreParent && !seen.external_restore_parent) { seen.external_restore_parent = externalRestoreParent; dirty = true; }
      if (seen.after !== undefined && seen.after !== BUSY) {
        const st = fs.lstatSync(p, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && !st.isFile() && !st.isDirectory()) seen.after = BUSY;
        else {
          let now;
          try { now = entryDigest(p, seen); } catch { now = BUSY; }
          if (now !== seen.after) seen.after = BUSY;
          else delete seen.after;
        }
        dirty = true;
      } else if (seen.after === undefined && seen.protect_unstamped) {
        const before = !seen.existed ? null : seen.backup && fs.lstatSync(seen.backup, { throwIfNoEntry: false }) ? safePathDigest(seen.backup) : BUSY;
        if (safePathDigest(p) !== before) { seen.after = BUSY; dirty = true; }
      }
      if (dirty) this.save();
      return;
    }
    const lst = fs.lstatSync(p, { throwIfNoEntry: false });
    const isSym = Boolean(lst?.isSymbolicLink());
    const existed = allowSymlink ? Boolean(lst) : fs.existsSync(p);
    const entry = {
      path: p,
      existed,
      ...(allowSymlink ? { allow_symlink: true } : {}),
      ...(protectUnstamped ? { protect_unstamped: true } : {}),
      ...(externalRestoreParent ? { external_restore_parent: externalRestoreParent } : {}),
      ...(removeEmptyParent && !fs.existsSync(path.dirname(p)) ? { remove_empty_parent: true } : {}),
    };
    if (existed && allowSymlink && isSym) {
      entry.is_symlink = true;
      entry.symlink_target = fs.readlinkSync(p);
    } else if (existed) {
      entry.backup = path.join(this.paths.journalDir, this.data.id, 'backup', String(this.data.touched.length));
      fs.mkdirSync(path.dirname(entry.backup), { recursive: true, mode: 0o700 });
      fs.cpSync(p, entry.backup, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      if (isCatalog(entry)) entry.catalog_before = catalogDigest(entry, false, entry.backup);
    }
    this.data.touched.push(entry);
    this.save();
  }

  // Record what gskills just left at a path, before the install finishes, so a
  // rollback of an install that stops later refuses to undo a change someone
  // makes to that path in between. Touching the path again clears a non-busy
  // stamp. An after of BUSY says another program was changing the path while
  // gskills wrote it, so gskills can't tell what is its own: touch, stamp and
  // finish keep it, and rollback then restores that path only with --force.
  // (null is the explicit digest of a missing path, so finish keeps it too.)
  // Drop a touch entry created during this run for a path that did not exist
  // before and was skipped without writing (e.g., an exclusive-claim race).
  // Record a durable compare-and-swap operation (openclaw_plugin, pi_extension,
  // json_hooks, muse_plugin_detach, workspace_meta_skill) BEFORE mutating the target.
  recordOp({ id = null, kind, target = null, harness = null, before = null, applied = null, inverse_argv = null, digest = null, meta = null }) {
    if (!JOURNAL_OP_KINDS.includes(kind)) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown journal operation kind: ' + String(kind) + '.');
    }
    const opId = id ?? (kind + ':' + String((this.data.ops?.length ?? 0) + 1));
    const beforeSha256 = target ? safePathDigest(target) : null;
    const entry = {
      id: opId,
      kind,
      ...(target ? { target } : {}),
      ...(harness ? { harness } : {}),
      before,
      before_sha256: beforeSha256,
      applied,
      ...(Array.isArray(inverse_argv) ? { inverse_argv } : {}),
      digest,
      ...(meta ? { meta } : {}),
      status: 'pending',
      recorded_at: new Date().toISOString(),
    };
    if (this.dryRun) {
      this.planned.push(entry);
      return opId;
    }
    this.data.ops ??= [];
    const idx = this.data.ops.findIndex((o) => o.id === opId);
    if (idx >= 0) {
      const prev = this.data.ops[idx];
      if (prev.target === entry.target) {
        entry.before = prev.before;
        entry.before_sha256 = prev.before_sha256;
        if (prev.recorded_at) entry.recorded_at = prev.recorded_at;
        if (prev.meta || entry.meta) {
          const prevMeta = prev.meta ?? {};
          const nextMeta = entry.meta ?? {};
          entry.meta = {
            ...nextMeta,
            ...(prevMeta.had_prior_hooks !== undefined ? { had_prior_hooks: prevMeta.had_prior_hooks } : {}),
            ...(prevMeta.prior_hook_target !== undefined ? { prior_hook_target: prevMeta.prior_hook_target } : {}),
            ...(prevMeta.include_dir_added_by_tx !== undefined ? { include_dir_added_by_tx: prevMeta.include_dir_added_by_tx } : {}),
          };
        }
      }
      this.data.ops[idx] = entry;
    } else {
      this.data.ops.push(entry);
    }
    this.save();
    return opId;
  }

  // Commit the post-write digest/applied payload of a previously recorded op.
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

  hasTouched(p) {
    return Boolean(this.data.touched.some((t) => t.path === p));
  }

  untouch(p) {
    if (this.dryRun) return;
    const idx = this.data.touched.findIndex((t) => t.path === p && !t.existed && t.after === undefined);
    if (idx >= 0) {
      this.data.touched.splice(idx, 1);
      this.save();
    }
  }

  stamp(p, after = undefined) {
    if (this.dryRun) return;
    const t = this.data.touched.find((x) => x.path === p);
    if (!t || t.after === BUSY) return;
    t.after = after !== undefined ? after : entryDigest(p, t, true);
    this.save();
  }

  isDone(step) { return this.data.steps.includes(step); }

  // A step whose fn returns false is not recorded as done, so a resume runs it
  // again.
  async step(step, fn) {
    if (this.isDone(step)) { this.log('  done already: ' + step); return; }
    this.data.current_step = step;
    this.save();
    const finished = await fn();
    if (!this.dryRun && finished !== false) { this.data.steps.push(step); this.save(); }
  }

  fail(err) {
    if (this.dryRun) return;
    this.data.status = 'failed';
    this.data.failed_step = this.data.current_step;
    this.data.error = err?.code ?? 'GSKILLS_UNEXPECTED';
    this.save();
  }

  finish() {
    if (this.dryRun) return;
    for (const t of this.data.touched) if (t.after === undefined) t.after = entryDigest(t.path, t, true);
    this.data.status = 'complete';
    this.data.finished_at = new Date().toISOString();
    delete this.data.current_step;
    this.save();
  }
}

// Put every recorded path back as it was before the install began. A path that
// changed after the install finished is left alone unless force is set.
export function reconcileRollbackOp(op, { dryRun, resuming, log = () => {} }, matches) {
  if (!(resuming || op.rollback_state === 'in_progress' || op.status === 'pending') || !matches()) return null;
  log('  already restored ' + op.kind + ' at ' + op.target);
  return { status: dryRun ? 'dry_run' : 'restored', reconciled: true, noop: true };
}

export function reconcileRollbackFile(op, ctx) {
  return reconcileRollbackOp(op, ctx, () => {
    const st = fs.lstatSync(op.target, { throwIfNoEntry: false });
    if (!st) return op.before == null && !op.meta?.detached;
    if (!st.isFile() || op.before == null) return false;
    const expected = typeof op.before === 'string' ? op.before : JSON.stringify(op.before, null, 2) + '\n';
    const digest = sha256(fs.readFileSync(op.target));
    return digest === sha256(expected) && (op.before_sha256 === undefined || op.before_sha256 === digest);
  });
}

function undoBuiltInOp(op, paths, ctx) {
  const { force, dryRun, log, onBeforeMutate } = ctx;
  const target = op.target;
  if (!target || !['json_hooks', 'pi_extension', 'workspace_meta_skill'].includes(op.kind)) {
    return { status: 'unhandled', inverse_argv: op.inverse_argv ?? null };
  }
  const reconciled = reconcileRollbackFile(op, ctx);
  if (reconciled) return reconciled;
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  const currentDigest = stat?.isFile() ? sha256(fs.readFileSync(target)) : stat ? BUSY : null;
  const matchesApplied = currentDigest !== BUSY && op.digest != null && currentDigest === op.digest;
  if (op.kind === 'json_hooks') {
    if (!matchesApplied && !force) {
      let doc;
      if (stat?.isFile()) {
        try { doc = readJson(target); } catch {}
      }
      if (!isPlainObject(doc) || !['claude-code', 'gemini', 'muse'].includes(op.harness)) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot safely remove hooks from ' + target + '; refusing to overwrite concurrent edits.');
      }
      const added = op.meta?.include_dir_added_by_tx;
      const surgical = reconcileRollbackOp(op, ctx, () =>
        (!added || !doc.context?.includeDirectories?.includes(added))
        && ((op.harness === 'gemini' && op.meta?.had_prior_hooks) || !JSON.stringify(doc.hooks ?? {}).includes('gskills-hook.mjs')));
      if (surgical) return { ...surgical, surgical: true };
    }
    if (dryRun) {
      log('  would undo json_hooks on ' + target + (matchesApplied ? ' (exact restore)' : ' (surgical hook removal preserving concurrent edits)'));
      return { status: 'dry_run' };
    }
    onBeforeMutate();
    if (matchesApplied || force) {
      if (op.before == null) {
        fs.rmSync(target, { force: true });
      } else if (typeof op.before === 'string') {
        writeFileAtomic(target, op.before);
      } else {
        writeFileAtomic(target, JSON.stringify(op.before, null, 2) + '\n');
      }
      return { status: 'restored', surgical: false };
    }
    // Concurrent foreign edit detected: NEVER clobber! Remove ONLY owned gskills hooks surgically.
    const hookTarget = op.meta?.hook_target ?? { home: paths.gskills, app: paths.app, bun: '' };
    if (op.harness === 'claude-code') {
      editClaudeHooks(target, hookTarget, true);
      return { status: 'restored', surgical: true };
    }
    if (op.harness === 'gemini') {
      if (!op.meta?.had_prior_hooks) {
        editGeminiHooks(target, hookTarget, true);
      }
      const addedThisTx = op.meta?.include_dir_added_by_tx;
      if (addedThisTx) {
        try {
          editGeminiIncludeDir(target, addedThisTx, true, { homeDir: op.meta?.gemini_home ?? paths.geminiHome ?? paths.home });
        } catch {}
      }
      return { status: 'restored', surgical: true };
    }
    editMuseHooks(target, hookTarget, true);
    return { status: 'restored', surgical: true };
  }
  if (!matchesApplied && (currentDigest !== null || (op.before != null && !op.meta?.detached)) && !force) {
    throw new GskillsError(
      'GSKILLS_ROLLBACK_BLOCKED',
      'Path ' + target + ' changed after gskills wrote it (' + op.kind + '); refusing to overwrite concurrent edits.',
      { fix: 'Run install.mjs --rollback --force to overwrite, or remove ' + target + ' manually.' },
    );
  }
  if (dryRun) {
    log('  would undo ' + op.kind + ' at ' + target);
    return { status: 'dry_run' };
  }
  onBeforeMutate();
  if (op.before == null) {
    fs.rmSync(target, { recursive: true, force: true });
    if (op.kind === 'pi_extension') {
      try { fs.rmdirSync(path.dirname(target)); } catch {}
    }
  } else if (typeof op.before === 'string') {
    writeFileAtomic(target, op.before);
  }
  return { status: 'restored', surgical: false };
}

export function rollbackOps(journalData, paths, { force = false, dryRun = false, log = () => {}, opHandlers = {}, resuming = false } = {}) {
  const ops = Array.isArray(journalData?.ops) ? journalData.ops : [];
  const results = [];
  for (const op of [...ops].reverse()) {
    if (op.status !== 'applied' && op.status !== 'pending') continue;
    const handler = opHandlers?.[op.kind];
    const onBeforeMutate = () => {
      if (dryRun || op.rollback_state === 'in_progress') return;
      op.rollback_state = 'in_progress';
      if (paths?.journal) writeJson(paths.journal, journalData, 0o600);
    };
    const ctx = { paths, force, dryRun, log, resuming, onBeforeMutate };
    if (typeof handler === 'function' && op.kind !== 'openclaw_plugin' && op.kind !== 'openclaw_plugin_detach') {
      ctx.currentDigest = op.target ? safePathDigest(op.target) : null;
    }
    const res = typeof handler === 'function' ? handler(op, ctx) : undoBuiltInOp(op, paths, ctx);
    if (!dryRun && ['restored', 'undone', 'noop'].includes(res?.status)) {
      op.status = 'rolled_back';
      op.rolled_back_at = new Date().toISOString();
      delete op.rollback_state;
      if (paths?.journal) writeJson(paths.journal, journalData, 0o600);
    }
    results.push({ id: op.id, kind: op.kind, target: op.target ?? null, ...res,
      ...(res?.status === 'unhandled' ? { inverse_argv: res.inverse_argv ?? op.inverse_argv ?? null } : {}) });
  }
  return results;
}

export function rollback(paths, options = {}) {
  const { checked, dryRun = false } = options;
  if (options.hostStepsDone && dryRun) {
    throw new GskillsError('GSKILLS_USAGE', '--host-steps-done cannot be used with --dry-run.', { fix: 'Run install.mjs --rollback --dry-run to check the remaining changes, then rerun with --host-steps-done after completing them.' });
  }
  const j = readRollbackJournal(paths, checked);
  if (j === undefined) throw untrustedJournalError(paths, 'Rollback');
  if (options.hostStepsDone && (!j || j.status === 'rolled_back' || rollbackInProgress(j) || !rollbackIncomplete(j) || !j.touched_restored || !j.unhandled_ops?.length)) {
    throw new GskillsError('GSKILLS_USAGE', '--host-steps-done only confirms manual host steps listed by an incomplete rollback.', { fix: 'Run install.mjs --rollback --dry-run to check the remaining changes.' });
  }
  if (j === null) throw new GskillsError('GSKILLS_NOT_INSTALLED', 'There is no install journal to roll back.', { context: { journal: paths.journal } });
  if (!j.touched_restored && !Array.isArray(j.touched)) throw untrustedJournalError(paths, 'Rollback');
  if (j.status === 'rolled_back') throw new GskillsError('GSKILLS_USAGE', 'The last install (' + j.id + ') was already rolled back.', { fix: 'Nothing to do.' });
  try {
    const leaseEntries = j.touched_restored ? [] : j.touched.filter(t => !t.restored || t.catalog_restore?.stage === null);
    return withCatalogLeases(leaseEntries, dryRun, leases => restoreJournal(paths, j, leases, options));
  } catch (error) {
    if (dryRun) {
      if (error instanceof GskillsError) error.side = 'none';
      throw error;
    }
    if (!rollbackInProgress(j) && !rollbackIncomplete(j)) throw error;
    const cause = error instanceof GskillsError ? error : null;
    throw new GskillsError(cause?.code ?? 'GSKILLS_ROLLBACK_BLOCKED', `Rollback is incomplete. ${error?.message ?? 'A file could not be restored.'}`, {
      side: 'partial', cause: cause ? cause.cause : error,
      context: cause?.context ?? { code: error?.code, path: error?.path },
      recovery: 'Some paths may already be restored. The journal retains the recovery steps.',
      fix: cause?.fix ?? 'Resolve the file error, then run gskills rollback --dry-run before retrying.',
    });
  }
}

function restoreJournal(paths, j, leases, { force = false, dryRun = false, hostStepsDone = false, log = () => {}, captureCleanup, postCleanup, saveFirst, unregister, openclawPluginPlan, mine, preflightPluginHosts, pluginHosts, hermesRollback, opHandlers = {} }) {
  const save = () => writeJson(paths.journal, j, 0o600);
  const touched = j.touched_restored ? [] : j.touched.filter(t => !t.restored);
  const completed = new Set((j.touched ?? []).filter(t => t.restored).map(t => path.resolve(t.path)));
  const merges = j.mine?.rolled_back ? [] : j.mine?.merges ?? [];
  const pending = j.mine?.rolled_back ? [] : j.mine?.pending ?? [];
  const beforeDigest = (t) => (!t.existed ? null : t.is_symlink ? 'symlink:' + t.symlink_target : t.backup && fs.lstatSync(t.backup, { throwIfNoEntry: false }) ? safePathDigest(t.backup) : BUSY);
  const rolledStages = new Set(Object.values(j.plugin_hosts ?? {}).map((tx) => tx?.rollback_stage_path).filter(Boolean));
  const retry = rollbackInProgress(j) || rollbackIncomplete(j);
  const renew = () => {
    if (!dryRun) for (const lease of leases.values()) renewLease(lease);
  };
  const restoredBefore = new Set();
  function preflight() {
    if (j.touched_restored) return [];
    restoredBefore.clear();
    for (const [t, lease] of leases) {
      if (t.restored) validateCatalog(t, lease, { force, status: j.status });
    }
    const intentEditedPaths = new Set();
    for (const intent of Object.values(j.folder_host_intents ?? {})) {
      const targetPath = intent?.dest ?? intent?.target_path;
      if (!targetPath || completed.has(path.resolve(targetPath))) continue;
      const resolvedTarget = path.resolve(targetPath);
      if (intent?.state === 'prepared') {
        const inv = inspectFolderInventory(targetPath);
        if (inv.kind === 'directory' && !inv.hasSymlink && !inv.unreadable) {
          const d = inventoryDigest(inv);
          if (d !== intent.before_digest && d !== intent.desired_digest) {
            intentEditedPaths.add(resolvedTarget);
          }
        } else if (inv.kind === 'symlink' || inv.hasSymlink || inv.unreadable) {
          intentEditedPaths.add(resolvedTarget);
        }
      } else if (intent?.state === 'committed') {
        const expectedDigest = intent.final_digest ?? intent.desired_digest ?? null;
        const inv = inspectFolderInventory(targetPath);
        if (inv.kind === 'directory' && !inv.hasSymlink && !inv.unreadable) {
          const d = inventoryDigest(inv);
          if (!expectedDigest || d !== expectedDigest) {
            intentEditedPaths.add(resolvedTarget);
          }
        } else if (inv.kind !== 'missing') {
          intentEditedPaths.add(resolvedTarget);
        }
      } else if (intent?.state === 'claimed') {
        const inv = inspectFolderInventory(targetPath);
        if (inv.kind === 'directory' && !inv.hasSymlink && !inv.unreadable) {
          const d = inventoryDigest(inv);
          if (!intent.desired_digest || d !== intent.desired_digest) {
            intentEditedPaths.add(resolvedTarget);
          }
        } else if (inv.kind !== 'missing') {
          intentEditedPaths.add(resolvedTarget);
        }
      } else if (intent?.state === 'claiming') {
        const inv = inspectFolderInventory(targetPath);
        if (inv.kind === 'symlink' || inv.hasSymlink || inv.unreadable) {
          intentEditedPaths.add(resolvedTarget);
        } else if (inv.kind === 'directory') {
          const d = inventoryDigest(inv);
          const count = Object.keys(inv.entries ?? {}).length;
          if (count > 0 && (!intent.desired_digest || d !== intent.desired_digest)) {
            intentEditedPaths.add(resolvedTarget);
          }
        } else if (inv.kind !== 'missing') {
          intentEditedPaths.add(resolvedTarget);
        }
      }
    }
    let catalogError;
    const changed = touched.filter((t) => {
      if (leases.has(t)) {
        try { validateCatalog(t, leases.get(t), { force, status: j.status }); } catch (e) {
          if (e.code !== 'GSKILLS_ROLLBACK_BLOCKED') throw e;
          catalogError ??= e;
          return true;
        }
        return false;
      }
      if (retry || rolledStages.has(t.path)) {
        const before = beforeDigest(t);
        if (before !== BUSY && (t.is_symlink ? entryDigest(t.path, t) : safePathDigest(t.path)) === before) {
          if (retry && t.existed) restoredBefore.add(t);
          return false;
        }
        if (retry && j.restoring_path === t.path && !fs.lstatSync(t.path, { throwIfNoEntry: false })) return false;
      }
      if (intentEditedPaths.has(path.resolve(t.path))) return true;
      if (!dryRun && t.after === undefined && !t.protect_unstamped) {
        t.after = entryDigest(t.path, t);
        return false;
      }
      return (t.after !== undefined && entryDigest(t.path, t) !== t.after) || (t.after === undefined && t.protect_unstamped && safePathDigest(t.path) !== beforeDigest(t));
    }).map((t) => t.path);
    const missing = touched.filter((t) => {
      if (!t.existed) return false;
      if (t.is_symlink) {
        if (!t.symlink_target) return true;
        const resolved = path.resolve(path.dirname(t.path), t.symlink_target);
        return !fs.existsSync(resolved);
      }
      if (t.legacy_migrated_generation) {
        const genDir = path.join(path.dirname(t.path), 'app-generations', t.legacy_migrated_generation);
        if (fs.existsSync(genDir)) return false;
      }
      return !t.backup || !fs.lstatSync(t.backup, { throwIfNoEntry: false });
    }).map((t) => t.path);
    if (missing.length) {
      const missingSet = new Set(missing);
      const extraChanged = changed.filter((p) => !missingSet.has(p));
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The backups of these paths are missing, so nothing was restored: ' + missing.join(', ') + (extraChanged.length ? '. Also edited: ' + extraChanged.join(', ') : ''), {
        fix: 'Save your edits separately. Recover the missing files by hand from a known good copy or your own backup.',
      });
    }
    if (catalogError) throw catalogError;
    return changed;
  }
  let changed = preflight();
  renew();
  if (!dryRun && !j.rollback_cleanup && captureCleanup) j.rollback_cleanup = captureCleanup();
  if (!dryRun && !retry && saveFirst) {
    saveFirst();
    renew();
  }
  const history = (merges.length || pending.length) && mine ? mine(merges, { id: j.id, force, pending, what: j.mine?.command ? 'gskills mine ' + j.mine.command : 'install ' + j.id }) : null;
  renew();
  if (!dryRun && ((!retry && saveFirst) || mine)) changed = preflight();
  if (changed.length && !force) {
    let guarded = [];
    try { guarded = Object.values(readJson(paths.state).guard?.entries ?? {}).map((e) => e.file); } catch {}
    const hit = changed.some((p) => guarded.includes(p));
    throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'These paths changed after gskills last wrote them, so restoring them would lose those changes: ' + changed.join(', ') + '. Nothing was restored; your changes are kept.', {
      fix: 'Copy your edits outside the install first, then preview with gskills rollback --dry-run. '
        + (hit ? 'To take out only the ask-first rules and keep other edits, run gskills guard off. ' : '')
        + 'Only if you want to discard the changes, run gskills rollback --force.',
    });
  }
  const pluginPreflight = !j.touched_restored && preflightPluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length
    ? preflightPluginHosts(j, { force, dryRun })
    : null;
  renew();
  const legacyPluginPlan = j.openclaw_plan && !Array.isArray(j.openclaw_plan.after) ? j.openclaw_plan : null;
  const pluginPlan = j.openclaw_plugin_plan ?? legacyPluginPlan;
  const extraDirsPlan = j.openclaw_plan && Array.isArray(j.openclaw_plan.after) ? j.openclaw_plan : null;
  const change = j.openclaw_config ?? extraDirsPlan;
  const declined = Boolean(j.openclaw_config?.declined);
  const planned = !j.openclaw_config?.applied;
  let pluginPlanDone = false;
  if (!j.touched_restored && pluginPlan && !j.rollback_steps?.openclaw_plugin_plan) {
    if (typeof openclawPluginPlan === 'function') {
      openclawPluginPlan(pluginPlan, { force, dryRun, log });
      pluginPlanDone = !dryRun;
    } else if (dryRun) {
      log('  would leave OpenClaw plugin plan (' + (pluginPlan.plugin_id ?? 'gskills-skill-resolver') + ') host config untouched');
    }
  }
  let openclawUnregistered = false;
  if (!j.touched_restored && !j.rollback_steps?.openclaw_unregistered && change && Array.isArray(change.after)) {
    if (dryRun && declined) log('  would leave OpenClaw\'s ' + change.setting + ' as it is, since OpenClaw refused the install\'s write; while the list names ' + change.after.at(-1) + ', it changes nothing and prints the command that takes it out');
    else if (dryRun) log('  would remove ' + change.after.at(-1) + ' from OpenClaw\'s ' + change.setting + (planned ? ' only if the list is still exactly the one ' + (j.openclaw_config ? 'the install\'s unfinished write' : 'the printed command') + ' makes; while the list names that folder in any other way, it changes nothing and prints the command that takes it out' : ' if it is still there'));
    else {
      unregister(change, { expect: declined ? [] : planned ? change.after : undefined });
      openclawUnregistered = true;
    }
  }
  if (!dryRun) {
    j.rollback_steps ??= {};
    if (pluginPlanDone) j.rollback_steps.openclaw_plugin_plan = true;
    if (openclawUnregistered) j.rollback_steps.openclaw_unregistered = true;
    if (hostStepsDone) {
      for (const op of j.ops ?? []) {
        if (!j.unhandled_ops.some(pending => pending.id === op.id)) continue;
        op.status = 'rolled_back';
        op.rolled_back_at = op.manually_confirmed_at = new Date().toISOString();
        delete op.rollback_state;
      }
      delete j.unhandled_ops;
      delete j.rollback_incomplete;
    }
    if ((j.status !== 'rolling_back' && !rollbackIncomplete(j)) || pluginPlanDone || openclawUnregistered || hostStepsDone) {
      j.status = 'rolling_back';
      save();
    }
  }
  renew();
  if (history?.skipped) log((dryRun ? '  would leave' : 'Left') + ' the history of your own skills as it is: it no longer holds the merges install ' + j.id + ' made into ' + merges.map((m) => m.skill).join(', ') + ' (--force).');
  else if (history && dryRun) log(merges.length ? '  would add a version of ' + merges.map((m) => m.skill).join(', ') + ' from before the ' + (j.mine?.command ? 'change' : 'install') + ' to the history of your own skills' : '  would put back the updates from gskills that waited for ' + pending.map((p) => p.skill).join(', ') + ' before the install');
  else if (history) {
    const r = history.apply();
    j.mine.rolled_back = r.commit ?? true;
    writeJson(paths.journal, j, 0o600);
    if (r.commit) log('Put back ' + r.skills.join(', ') + ' as before ' + (j.mine?.command ? 'gskills mine ' + j.mine.command : 'install ' + j.id) + ', as a new version in your history (' + r.commit.slice(0, 12) + ').');
    if (r.base_lost?.length) log('The version ' + r.base_lost.join(', ') + ' started from was no longer in your history (a git gc removed it), so gskills finds it again from the installed release at the next upgrade.');
  }
  renew();
  function onHostRestored(host) {
    if (dryRun || j.rollback_cleanup?.restored_plugin_hosts?.includes(host)) return;
    j.rollback_cleanup ??= {};
    (j.rollback_cleanup.restored_plugin_hosts ??= []).push(host);
    save();
  }
  const rawRestoredPluginHosts = !j.touched_restored && pluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length
    ? pluginHosts(j, { force, dryRun, log, preflight: pluginPreflight, onHostRestored })
    : [];
  const restoredPluginHosts = Array.isArray(rawRestoredPluginHosts) ? rawRestoredPluginHosts : [];
  restoredPluginHosts.forEach(onHostRestored);
  renew();
  const restored = [];
  function removeForRestore(t) {
    j.restoring_path = t.path;
    writeJson(paths.journal, j, 0o600);
    fs.rmSync(t.path, { recursive: true, force: true });
  }
  if (!j.touched_restored) {
    if (!dryRun) for (const [t, lease] of leases) {
      if (t.restored) restoreCatalog(t, lease, save);
    }
    for (const t of [...touched].reverse()) {
      if (restoredBefore.has(t)) {
        if (!dryRun) {
          t.restored = true;
          save();
        }
        continue;
      }
      if (dryRun) { log('  would restore ' + t.path); continue; }
      if (leases.has(t)) {
        restoreCatalog(t, leases.get(t), save);
      } else if (t.existed && t.is_symlink) {
        fs.mkdirSync(path.dirname(t.path), { recursive: true });
        const curLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
        const tmpLink = path.join(path.dirname(t.path), '.' + path.basename(t.path) + '.gskills-restore-' + process.pid + '-' + randomBytes(4).toString('hex'));
        fs.symlinkSync(t.symlink_target, tmpLink);
        try {
          if (curLst && curLst.isDirectory() && !curLst.isSymbolicLink()) {
            removeForRestore(t);
          }
          fs.renameSync(tmpLink, t.path);
        } catch (e) {
          fs.rmSync(tmpLink, { force: true });
          throw e;
        }
      } else if (t.existed && t.legacy_migrated_generation) {
        const legacyDir = path.join(path.dirname(t.path), 'app-generations', t.legacy_migrated_generation);
        if (fs.existsSync(legacyDir)) {
          const curLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
          if (curLst) removeForRestore(t);
          fs.renameSync(legacyDir, t.path);
        } else {
          fs.mkdirSync(path.dirname(t.path), { recursive: true });
          const stageDir = fs.mkdtempSync(path.join(path.dirname(t.path), '.gskills-restore-'));
          const staged = path.join(stageDir, path.basename(t.path));
          fs.cpSync(t.backup, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
          removeForRestore(t);
          fs.renameSync(staged, t.path);
          fs.rmdirSync(stageDir);
        }
      } else if (t.existed) {
        fs.mkdirSync(path.dirname(t.path), { recursive: true });
        const preferredParent = t.external_restore_parent ?? path.dirname(t.path);
        let stageDir;
        try {
          fs.mkdirSync(preferredParent, { recursive: true });
          stageDir = fs.mkdtempSync(path.join(preferredParent, '.gskills-restore-'));
        } catch {
          fs.mkdirSync(paths.gskills, { recursive: true, mode: 0o700 });
          stageDir = fs.mkdtempSync(path.join(paths.gskills, '.gskills-restore-'));
        }
        const staged = path.join(stageDir, path.basename(t.path));
        try {
          fs.cpSync(t.backup, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
          removeForRestore(t);
          try {
            fs.renameSync(staged, t.path);
          } catch (renameErr) {
            if (renameErr.code !== 'EXDEV') throw renameErr;
            fs.cpSync(staged, t.path, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
          }
        } finally {
          fs.rmSync(stageDir, { recursive: true, force: true });
        }
      } else {
        fs.rmSync(t.path, { recursive: true, force: true });
        if (t.allow_symlink && j.app_generation_created && j.app_generation_after?.generation) {
          const genRoot = path.join(path.dirname(t.path), 'app-generations');
          fs.rmSync(path.join(genRoot, j.app_generation_after.generation), { recursive: true, force: true });
          try { fs.rmdirSync(genRoot); } catch {}
        }
        if (t.remove_empty_parent) { try { fs.rmdirSync(path.dirname(t.path)); } catch {} }
      }
      if (j.restoring_path === t.path) delete j.restoring_path;
      t.restored = true;
      save();
      restored.push(t.path);
    }
    if (!dryRun) {
      j.touched_restored = true;
      save();
    }
  }
  const opsResult = Array.isArray(j.ops) && j.ops.length
    ? rollbackOps(j, paths, { force, dryRun, log, opHandlers, resuming: retry })
    : [];
  const hasUnhandledOps = opsResult.some((r) => r.status === 'unhandled');
  if (!dryRun) {
    if (hasUnhandledOps) {
      j.status = 'rollback_incomplete';
      j.rollback_incomplete = true;
      j.unhandled_ops = opsResult.filter((r) => r.status === 'unhandled').map(({ id, kind, target, inverse_argv }) => ({ id, kind, target, inverse_argv }));
      save();
    } else if (j.status === 'rollback_incomplete' || j.rollback_incomplete || j.unhandled_ops !== undefined) {
      delete j.rollback_incomplete;
      delete j.unhandled_ops;
      j.status = 'rolling_back';
      save();
    }
  }
  let hermesResult;
  if (hermesRollback && j.hermes_tx && !j.hermes_rolled_back && ![true, 'done'].includes(j.rollback_steps?.hermes)) {
    if (!dryRun) {
      j.rollback_steps.hermes = 'in_progress';
      save();
    }
    hermesResult = hermesRollback(j.hermes_tx, { force, dryRun, log });
    if (!dryRun) {
      j.hermes_rolled_back = true;
      j.rollback_steps.hermes = 'done';
      save();
    }
  }
  const result = { id: j.id, restored, restoredPluginHosts: j.rollback_cleanup?.restored_plugin_hosts ?? restoredPluginHosts, cleanup: j.rollback_cleanup ?? null, ops: opsResult, incomplete: hasUnhandledOps, hermes: Boolean(hermesResult?.rolledBack), openclaw: Boolean(j.openclaw || j.openclaw_config || j.openclaw_plan || j.openclaw_plugin_plan || (Array.isArray(j.ops) && j.ops.some((o) => o.kind === 'openclaw_plugin'))), mine: Boolean(j.mine) };
  if (!dryRun && !hasUnhandledOps) {
    if (postCleanup) {
      result.cleanup = j.rollback_cleanup ??= {};
      const done = j.rollback_cleanup.done_steps ??= [];
      postCleanup(result, (name, run) => {
        if (done.includes(name)) return;
        run?.();
        done.push(name);
        save();
      });
    }
    delete j.rollback_incomplete;
    delete j.unhandled_ops;
    delete j.restoring_path;
    j.status = 'rolled_back';
    j.rolled_back_at = new Date().toISOString();
    save();
  }
  return result;
}
