import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { inspectFolderInventory, inventoryDigest } from './folder-host.mjs';
import { editClaudeHooks, editGeminiHooks, editMuseHooks } from '../core/hooks.js';
import { editGeminiIncludeDir } from './gemini.mjs';
import { pathDigest, readJson, writeFileAtomic, writeJson } from './util.mjs';

export const JOURNAL_OP_KINDS = Object.freeze([
  'openclaw_plugin', 'openclaw_plugin_detach',
  'pi_extension',
  'json_hooks',
  'muse_plugin_detach',
  'workspace_meta_skill',
]);

export const BUSY = 'busy';

function safePathDigest(p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) return BUSY;
  try { return pathDigest(p); } catch { return BUSY; }
}

function entryDigest(p, entry) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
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
    let prior = null;
    try { prior = readJson(paths.journal); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const unfinished = prior && (prior.status === 'running' || prior.status === 'failed');
    if (resume) {
      if (!unfinished) throw new GskillsError('GSKILLS_USAGE', 'There is no unfinished install to resume.', { fix: 'Run the installer without --resume.' });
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
    let prior = null;
    try { prior = readJson(paths.journal); } catch (e) { if (e.code !== 'ENOENT') throw e; }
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
    t.after = after !== undefined ? after : entryDigest(p, t);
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
    for (const t of this.data.touched) if (t.after === undefined) t.after = entryDigest(t.path, t);
    this.data.status = 'complete';
    this.data.finished_at = new Date().toISOString();
    delete this.data.current_step;
    this.save();
  }
}

// Put every recorded path back as it was before the install began. A path that
// changed after the install finished is left alone unless force is set.
function undoBuiltInOp(op, paths, { force = false, dryRun = false, log = () => {} }) {
  const target = op.target;
  if (op.kind === 'json_hooks' && target) {
    const currentDigest = safePathDigest(target);
    const matchesBefore =
      op.status === 'pending' &&
      (('before_sha256' in op && currentDigest === op.before_sha256) ||
        (!('before_sha256' in op) && op.before == null && currentDigest === null) ||
        (!('before_sha256' in op) && typeof op.before === 'string' && currentDigest === sha256(op.before)));
    if (matchesBefore) {
      if (dryRun) {
        log('  would skip pending json_hooks on ' + target + ' (file unchanged from before-state)');
        return { status: 'dry_run' };
      }
      return { status: 'restored', surgical: false, noop: true };
    }
    const matchesApplied = op.digest != null && currentDigest === op.digest;
    if (dryRun) {
      log('  would undo json_hooks on ' + target + (matchesApplied ? ' (exact restore)' : ' (surgical hook removal preserving concurrent edits)'));
      return { status: 'dry_run' };
    }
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
    if (op.harness === 'muse') {
      editMuseHooks(target, hookTarget, true);
      return { status: 'restored', surgical: true };
    }
    throw new GskillsError(
      'GSKILLS_ROLLBACK_BLOCKED',
      'Concurrent edit detected in ' + target + ' during json_hooks rollback; refusing to overwrite foreign edits.',
      { fix: 'Run install.mjs --rollback --force to restore the prior file, or remove gskills hooks manually.' },
    );
  }
  if ((op.kind === 'pi_extension' || op.kind === 'workspace_meta_skill') && target) {
    const currentDigest = safePathDigest(target);
    const matchesApplied = op.digest != null && currentDigest === op.digest;
    if (!matchesApplied && currentDigest !== null && !force) {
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
  return { status: 'unhandled', inverse_argv: op.inverse_argv ?? null };
}

export function rollbackOps(journalData, paths, { force = false, dryRun = false, log = () => {}, opHandlers = {} } = {}) {
  const ops = Array.isArray(journalData?.ops) ? journalData.ops : [];
  const results = [];
  for (const op of [...ops].reverse()) {
    if (op.status !== 'applied' && op.status !== 'pending') continue;
    const handler = opHandlers?.[op.kind];
    let res;
    if (typeof handler === 'function') {
      res = handler(op, { paths, force, dryRun, log, currentDigest: op.target ? safePathDigest(op.target) : null });
    } else {
      res = undoBuiltInOp(op, paths, { force, dryRun, log });
    }
    if (!dryRun && (res?.status === 'restored' || res?.status === 'undone')) {
      op.status = 'rolled_back';
      op.rolled_back_at = new Date().toISOString();
    }
    results.push({ id: op.id, kind: op.kind, target: op.target ?? null, ...res });
  }
  return results;
}

export function rollback(paths, { force = false, dryRun = false, log = () => {}, checked, unregister, openclawPluginPlan, mine, preflightPluginHosts, pluginHosts, hermesRollback, opHandlers = {} } = {}) {
  let j;
  try { j = readJson(paths.journal); } catch (e) {
    if (e.code === 'ENOENT') throw new GskillsError('GSKILLS_NOT_INSTALLED', 'There is no install journal to roll back.', { context: { journal: paths.journal } });
    throw e;
  }
  if (j.status === 'rolled_back') throw new GskillsError('GSKILLS_USAGE', 'The last install (' + j.id + ') was already rolled back.', { fix: 'Nothing to do.' });
  if (checked !== undefined && j.id !== checked) throw new GskillsError('GSKILLS_USAGE', 'Another gskills command finished while this rollback was checking OpenClaw\'s folders, so the change it would undo is not the one it checked. Nothing was changed.', { fix: 'Run the rollback again' });
  const merges = j.mine?.rolled_back ? [] : j.mine?.merges ?? [];
  const pending = j.mine?.rolled_back ? [] : j.mine?.pending ?? [];
  const history = (merges.length || pending.length) && mine ? mine(merges, { id: j.id, force, pending, what: j.mine?.command ? 'gskills mine ' + j.mine.command : 'install ' + j.id }) : null;
  const beforeDigest = (t) => (!t.existed ? null : t.is_symlink ? 'symlink:' + t.symlink_target : t.backup && fs.lstatSync(t.backup, { throwIfNoEntry: false }) ? safePathDigest(t.backup) : BUSY);
  const rolledStages = new Set(Object.values(j.plugin_hosts ?? {}).map((tx) => tx?.rollback_stage_path).filter(Boolean));
  if (!j.touched_restored) {
    const intentEditedPaths = new Set();
    for (const intent of Object.values(j.folder_host_intents ?? {})) {
      const targetPath = intent?.dest ?? intent?.target_path;
      if (!targetPath) continue;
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
    const changed = j.touched.filter((t) => {
      if (intentEditedPaths.has(path.resolve(t.path))) return true;
      if (rolledStages.has(t.path) && safePathDigest(t.path) === beforeDigest(t)) return false;
      return (t.after !== undefined && entryDigest(t.path, t) !== t.after) || (t.after === undefined && t.protect_unstamped && safePathDigest(t.path) !== beforeDigest(t));
    }).map((t) => t.path);
    if (changed.length && !force) {
      let guarded = [];
      try { guarded = Object.values(readJson(paths.state).guard?.entries ?? {}).map((e) => e.file); } catch {}
      const hit = changed.some((p) => guarded.includes(p));
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'These paths changed after gskills last wrote them, so restoring them would lose those changes: ' + changed.join(', ') + '. Nothing was restored; your changes are kept.', {
        fix: hit
          ? 'To take out only gskills\' ask-first rules and keep everything else in those files, run: gskills guard off. To undo the rest of the install too, and put those files back as they were before it (losing your changes to them), run: gskills rollback --force.'
          : 'Run the rollback again with --force to restore them anyway.',
      });
    }
    const missing = j.touched.filter((t) => {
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
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The backups of these paths are missing, so nothing was restored: ' + missing.join(', '), {
        fix: 'Restore those files by hand or from your own backup; the rollback changed nothing.',
      });
    }
  }
  const pluginPreflight = preflightPluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length
    ? preflightPluginHosts(j, { force, dryRun })
    : null;
  const legacyPluginPlan = j.openclaw_plan && !Array.isArray(j.openclaw_plan.after) ? j.openclaw_plan : null;
  const pluginPlan = j.openclaw_plugin_plan ?? legacyPluginPlan;
  const extraDirsPlan = j.openclaw_plan && Array.isArray(j.openclaw_plan.after) ? j.openclaw_plan : null;
  const change = j.openclaw_config ?? extraDirsPlan;
  const declined = Boolean(j.openclaw_config?.declined);
  const planned = !j.openclaw_config?.applied;
  if (change && Array.isArray(change.after)) {
    if (dryRun && declined) log('  would leave OpenClaw\'s ' + change.setting + ' as it is, since OpenClaw refused the install\'s write; while the list names ' + change.after.at(-1) + ', it changes nothing and prints the command that takes it out');
    else if (dryRun) log('  would remove ' + change.after.at(-1) + ' from OpenClaw\'s ' + change.setting + (planned ? ' only if the list is still exactly the one ' + (j.openclaw_config ? 'the install\'s unfinished write' : 'the printed command') + ' makes; while the list names that folder in any other way, it changes nothing and prints the command that takes it out' : ' if it is still there'));
    else unregister(change, { expect: declined ? [] : planned ? change.after : undefined });
  }
  if (pluginPlan) {
    if (typeof openclawPluginPlan === 'function') {
      openclawPluginPlan(pluginPlan, { force, dryRun, log });
    } else if (dryRun) {
      log('  would leave OpenClaw plugin plan (' + (pluginPlan.plugin_id ?? 'gskills-skill-resolver') + ') host config untouched');
    }
  }
  if (history?.skipped) log((dryRun ? '  would leave' : 'Left') + ' the history of your own skills as it is: it no longer holds the merges install ' + j.id + ' made into ' + merges.map((m) => m.skill).join(', ') + ' (--force).');
  else if (history && dryRun) log(merges.length ? '  would add a version of ' + merges.map((m) => m.skill).join(', ') + ' from before the ' + (j.mine?.command ? 'change' : 'install') + ' to the history of your own skills' : '  would put back the updates from gskills that waited for ' + pending.map((p) => p.skill).join(', ') + ' before the install');
  else if (history) {
    const r = history.apply();
    j.mine.rolled_back = r.commit ?? true;
    writeJson(paths.journal, j, 0o600);
    if (r.commit) log('Put back ' + r.skills.join(', ') + ' as before ' + (j.mine?.command ? 'gskills mine ' + j.mine.command : 'install ' + j.id) + ', as a new version in your history (' + r.commit.slice(0, 12) + ').');
    if (r.base_lost?.length) log('The version ' + r.base_lost.join(', ') + ' started from was no longer in your history (a git gc removed it), so gskills finds it again from the installed release at the next upgrade.');
  }
  const restoredPluginHosts = pluginHosts && j.plugin_hosts && Object.keys(j.plugin_hosts).length
    ? pluginHosts(j, { force, dryRun, log, preflight: pluginPreflight })
    : [];
  const restored = [];
  if (!j.touched_restored) {
    for (const t of [...j.touched].reverse()) {
      if (dryRun) { log('  would restore ' + t.path); continue; }
      if (t.existed && t.is_symlink) {
        fs.mkdirSync(path.dirname(t.path), { recursive: true });
        const curLst = fs.lstatSync(t.path, { throwIfNoEntry: false });
        const tmpLink = path.join(path.dirname(t.path), '.' + path.basename(t.path) + '.gskills-restore-' + process.pid + '-' + randomBytes(4).toString('hex'));
        fs.symlinkSync(t.symlink_target, tmpLink);
        try {
          if (curLst && curLst.isDirectory() && !curLst.isSymbolicLink()) {
            fs.rmSync(t.path, { recursive: true, force: true });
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
          if (curLst?.isSymbolicLink()) fs.unlinkSync(t.path);
          else if (curLst) fs.rmSync(t.path, { recursive: true, force: true });
          fs.renameSync(legacyDir, t.path);
        } else {
          fs.mkdirSync(path.dirname(t.path), { recursive: true });
          const stageDir = fs.mkdtempSync(path.join(path.dirname(t.path), '.gskills-restore-'));
          const staged = path.join(stageDir, path.basename(t.path));
          fs.cpSync(t.backup, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
          fs.rmSync(t.path, { recursive: true, force: true });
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
          fs.rmSync(t.path, { recursive: true, force: true });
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
      restored.push(t.path);
    }
    if (!dryRun && (j.hermes_tx || (Array.isArray(j.ops) && j.ops.length))) {
      j.touched_restored = true;
      writeJson(paths.journal, j, 0o600);
    }
  }
  const opsResult = Array.isArray(j.ops) && j.ops.length
    ? rollbackOps(j, paths, { force, dryRun, log, opHandlers })
    : [];
  const hasUnhandledOps = opsResult.some((r) => r.status === 'unhandled');
  const hermesResult = hermesRollback && j.hermes_tx
    ? hermesRollback(j.hermes_tx, { force, dryRun, log })
    : null;
  if (!dryRun) {
    if (hasUnhandledOps) {
      j.rollback_incomplete = true;
      j.unhandled_ops = opsResult.filter((r) => r.status === 'unhandled').map((r) => ({ id: r.id, kind: r.kind, target: r.target ?? null }));
      writeJson(paths.journal, j, 0o600);
    } else {
      delete j.rollback_incomplete;
      delete j.unhandled_ops;
      j.status = 'rolled_back';
      j.rolled_back_at = new Date().toISOString();
      writeJson(paths.journal, j, 0o600);
    }
  }
  return { id: j.id, restored, restoredPluginHosts, ops: opsResult, incomplete: hasUnhandledOps, hermes: Boolean(hermesResult?.rolledBack), openclaw: Boolean(j.openclaw || j.openclaw_config || j.openclaw_plan || j.openclaw_plugin_plan || (Array.isArray(j.ops) && j.ops.some((o) => o.kind === 'openclaw_plugin'))), mine: Boolean(j.mine) };
}
