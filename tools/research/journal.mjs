import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ResearchError } from './errors.mjs';
import { assertNoSymlinkAncestors } from './hygiene.mjs';

export const JOURNAL_FILENAME = '.research-generate-journal.json';
export const LOCK_FILENAME = '.research-generate.lock';
const RUN_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return sha256Buffer(fs.readFileSync(filePath));
}

export function defaultStateDir(root, skill) {
  const repoHash = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16);
  const xdg = process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME)
    ? process.env.XDG_STATE_HOME
    : path.join(os.homedir(), '.local', 'state');
  return path.join(xdg, 'gskills-research', repoHash, skill);
}

export function journalPathFor(stateDir) {
  return path.join(stateDir, JOURNAL_FILENAME);
}

export function lockPathFor(stateDir) {
  return path.join(stateDir, LOCK_FILENAME);
}

export function ensureSecureStateDir(stateDir, { skill = null } = {}) {
  const abs = path.resolve(stateDir);
  if (fs.existsSync(abs)) {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `State directory must be a real directory, not a symlink or file: ${abs}`,
        { skill },
      );
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Refusing state directory owned by another user: ${abs}`,
        { skill },
      );
    }
    if ((st.mode & 0o022) !== 0) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Refusing group- or world-writable state directory: ${abs}`,
        { skill },
      );
    }
    return abs;
  }
  fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(abs, 0o700);
  } catch {
    // Ignore on platforms without POSIX chmod
  }
  return abs;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const UNPARSEABLE_LOCK_GRACE_MS = 5000;
const PROCESS_INSTANCE_ID = crypto.randomBytes(8).toString('hex');

export function acquireSkillLock(stateDir, { skill = null, breakLock = false } = {}) {
  ensureSecureStateDir(stateDir, { skill });
  const lp = lockPathFor(stateDir);
  const host = os.hostname();
  const token = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    instance_id: PROCESS_INSTANCE_ID,
    host,
    token,
    skill,
    acquired_at: new Date().toISOString(),
  }) + '\n';

  for (let attempt = 0; attempt < 2; attempt++) {
    const tmp = `${lp}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    let linked = false;
    try {
      writeFileDurable(tmp, payload, 0o600);
      fs.linkSync(tmp, lp);
      linked = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw new ResearchError(
          'GSKILLS_RESEARCH_JOURNAL_IO',
          `Unable to acquire per-skill lock at ${lp}: ${err.message}`,
          { skill, cause: err },
        );
      }
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }

    if (linked) {
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(lp, 'utf8'));
          if (cur?.token === token) fs.unlinkSync(lp);
        } catch {
          // Best-effort unlock
        }
      };
    }

    let st = null;
    try {
      st = fs.lstatSync(lp);
    } catch {
      continue;
    }

    let holder = null;
    try {
      holder = JSON.parse(fs.readFileSync(lp, 'utf8'));
    } catch {
      holder = null;
    }

    if (!breakLock) {
      if (!holder || typeof holder.pid !== 'number') {
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs < UNPARSEABLE_LOCK_GRACE_MS) {
          throw new ResearchError(
            'GSKILLS_RESEARCH_LOCKED',
            `Skill "${skill || 'unknown'}" lock at ${lp} is being initialized by another process.`,
            { skill, details: { lock_path: lp } },
          );
        }
        throw new ResearchError(
          'GSKILLS_RESEARCH_LOCKED',
          `Skill "${skill || 'unknown'}" has an unreadable lock at ${lp}; inspect it and pass --break-lock if no writer is running.`,
          { skill, details: { lock_path: lp } },
        );
      }

      const sameHost = !holder.host || holder.host === host;
      if (!sameHost) {
        throw new ResearchError(
          'GSKILLS_RESEARCH_LOCKED',
          `Skill "${skill || 'unknown'}" is locked by another host (${holder.host}, pid=${holder.pid}) at ${lp}; inspect it and pass --break-lock with --recover if that host is no longer running.`,
          { skill, details: { lock_path: lp, pid: holder.pid, host: holder.host, acquired_at: holder.acquired_at ?? null } },
        );
      }
      const isPriorProcessSamePid =
        holder.pid === process.pid && holder.instance_id !== PROCESS_INSTANCE_ID;
      if (!isPriorProcessSamePid && isPidAlive(holder.pid)) {
        throw new ResearchError(
          'GSKILLS_RESEARCH_LOCKED',
          `Skill "${skill || 'unknown'}" is locked by active process pid=${holder.pid} (${lp}).`,
          { skill, details: { lock_path: lp, pid: holder.pid, host: holder.host ?? null, acquired_at: holder.acquired_at ?? null } },
        );
      }
    }

    // Reclaim stale lock safely by moving it aside before unlinking, then re-checking its metadata.
    const staleTmp = `${lp}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(lp, staleTmp);
    } catch {
      continue;
    }
    try {
      if (!breakLock) {
        let movedHolder = null;
        try {
          movedHolder = JSON.parse(fs.readFileSync(staleTmp, 'utf8'));
        } catch {
          movedHolder = null;
        }
        const foreignHost = Boolean(movedHolder?.host && movedHolder.host !== host);
        const isPriorSamePid =
          !foreignHost && movedHolder?.pid === process.pid && movedHolder?.instance_id !== PROCESS_INSTANCE_ID;
        const stillLive = foreignHost || (movedHolder && typeof movedHolder.pid === 'number' &&
          !isPriorSamePid && isPidAlive(movedHolder.pid));
        if (stillLive) {
          // Another process (or foreign host) holds the lock; restore it and fail locked.
          try { fs.linkSync(staleTmp, lp); } catch {}
          try { fs.unlinkSync(staleTmp); } catch {}
          throw new ResearchError(
            'GSKILLS_RESEARCH_LOCKED',
            foreignHost
              ? `Skill "${skill || 'unknown'}" is locked by another host (${movedHolder.host}, pid=${movedHolder.pid}) at ${lp}.`
              : `Skill "${skill || 'unknown'}" is locked by active process pid=${movedHolder.pid} (${lp}).`,
            { skill, details: { lock_path: lp, pid: movedHolder?.pid ?? null, host: movedHolder?.host ?? null } },
          );
        }
      }
    } finally {
      try { fs.unlinkSync(staleTmp); } catch {}
    }
  }

  throw new ResearchError(
    'GSKILLS_RESEARCH_LOCKED',
    `Unable to acquire exclusive lock for skill "${skill || 'unknown'}" (${lp}) due to concurrent contention.`,
    { skill, details: { lock_path: lp } },
  );
}

export async function withSkillLock(stateDir, opts, fn) {
  const release = acquireSkillLock(stateDir, opts);
  try {
    return await fn();
  } finally {
    release();
  }
}

function fsyncDir(dirPath) {
  let fd = null;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    if (err?.code !== 'EINVAL' && err?.code !== 'EBADF' && err?.code !== 'EPERM' && err?.code !== 'ENOENT') {
      throw err;
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function writeFileDurable(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w', mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeJsonAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileDurable(tmp, JSON.stringify(obj, null, 2) + '\n', 0o600);
  fs.renameSync(tmp, filePath);
  fsyncDir(dir);
}

export function readJournal(stateDir) {
  const jp = journalPathFor(stateDir);
  if (!fs.existsSync(jp)) return null;
  try {
    const st = fs.lstatSync(jp);
    if (!st.isFile()) throw new Error('journal is not a regular file');
    const parsed = JSON.parse(fs.readFileSync(jp, 'utf8'));
    if (!parsed || parsed.schema_version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error('unexpected journal schema');
    }
    return parsed;
  } catch (err) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_JOURNAL_IO',
      `Unable to read staging journal at ${jp}: ${err.message}`,
      { cause: err },
    );
  }
}

function isInsideDir(parentDir, candidatePath) {
  const parent = path.resolve(parentDir);
  const child = path.resolve(candidatePath);
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function validateAndBindJournal(journal, { root, skill, stateDir }) {
  const expectedRoot = path.resolve(root);
  const expectedStateDir = path.resolve(stateDir);

  if (!SLUG_RE.test(String(skill ?? ''))) {
    throw new ResearchError('GSKILLS_RESEARCH_JOURNAL_IO', 'Recovery requires a valid skill slug.', { skill });
  }
  if (!RUN_ID_RE.test(String(journal.run_id ?? ''))) {
    throw new ResearchError('GSKILLS_RESEARCH_JOURNAL_IO', 'Journal contains an invalid run_id.', { skill });
  }
  if (journal.skill !== skill) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_JOURNAL_IO',
      `Journal belongs to skill "${journal.skill}", not "${skill}".`,
      { skill },
    );
  }
  if (path.resolve(String(journal.root ?? '')) !== expectedRoot) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_JOURNAL_IO',
      `Journal belongs to a different repository root and cannot be applied here.`,
      { skill },
    );
  }

  const skillDir = path.resolve(expectedRoot, 'skills', skill);
  const runBackupDir = path.resolve(expectedStateDir, 'backups', journal.run_id);
  const validatedEntries = [];

  for (const entry of journal.entries) {
    const rel = String(entry?.rel_path ?? '');
    if (!rel.startsWith(`skills/${skill}/`) || rel.includes('..') || path.isAbsolute(rel)) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Journal entry path "${rel}" escapes skills/${skill}/.`,
        { skill },
      );
    }
    const derivedAbs = path.resolve(expectedRoot, rel);
    if (!isInsideDir(skillDir, derivedAbs)) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Journal entry resolved outside skills/${skill}/.`,
        { skill },
      );
    }
    if (entry.abs_path && path.resolve(entry.abs_path) !== derivedAbs) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Journal entry abs_path does not match rel_path "${rel}".`,
        { skill },
      );
    }
    assertNoSymlinkAncestors(expectedRoot, derivedAbs, { skill });

    const expectedTemp = path.join(path.dirname(derivedAbs), `.${path.basename(derivedAbs)}.${journal.run_id}.tmp`);
    if (entry.temp_path && path.resolve(entry.temp_path) !== path.resolve(expectedTemp)) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Journal entry temp_path is outside expected target directory for "${rel}".`,
        { skill },
      );
    }

    let safeBackup = null;
    if (entry.backup_path) {
      const resolvedBackup = path.resolve(entry.backup_path);
      if (!isInsideDir(runBackupDir, resolvedBackup)) {
        throw new ResearchError(
          'GSKILLS_RESEARCH_JOURNAL_IO',
          `Journal entry backup_path escapes state directory backups for "${rel}".`,
          { skill },
        );
      }
      safeBackup = resolvedBackup;
    }

    validatedEntries.push({
      ...entry,
      rel_path: rel,
      abs_path: derivedAbs,
      temp_path: expectedTemp,
      backup_path: safeBackup,
    });
  }

  return {
    journal: { ...journal, entries: validatedEntries },
    runBackupDir,
  };
}

function cleanupTemp(tempPath) {
  if (!tempPath) return;
  try {
    const st = fs.lstatSync(tempPath);
    if (st.isFile()) fs.unlinkSync(tempPath);
  } catch {
    // Best-effort cleanup of temp file
  }
}

function cleanupBackups(stateDir, runId) {
  if (!RUN_ID_RE.test(String(runId ?? ''))) return;
  const backupsBase = path.resolve(stateDir, 'backups');
  const backupDir = path.resolve(backupsBase, runId);
  if (!isInsideDir(backupsBase, backupDir)) return;
  if (fs.existsSync(backupDir)) {
    try {
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Reconcile or roll back an unfinished staging journal without requiring --force.
 * Strictly binds recovery to { root, skill } and validates every entry's path containment
 * before touching disk. Only unchanged generated paths (matching intended_sha256) are
 * rolled back; externally modified files are preserved and reported as conflicts.
 */
export function recoverJournal(stateDir, { root, skill, acceptConflicts = false } = {}) {
  const jp = journalPathFor(stateDir);
  const rawJournal = readJournal(stateDir);
  if (!rawJournal) {
    return { recovered: false, had_journal: false, rolled_back: [], preserved_prior: [], conflicts: [] };
  }
  ensureSecureStateDir(stateDir, { skill });

  const effectiveRoot = root ? path.resolve(root) : null;
  if (!effectiveRoot || !skill) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_JOURNAL_IO',
      'Journal recovery requires both root and skill to enforce path containment.',
      { skill: skill ?? null },
    );
  }

  const { journal } = validateAndBindJournal(rawJournal, { root: effectiveRoot, skill, stateDir });

  if (journal.status === 'committed' || journal.status === 'rolled_back') {
    for (const entry of journal.entries) cleanupTemp(entry.temp_path);
    cleanupBackups(stateDir, journal.run_id);
    try { fs.unlinkSync(jp); } catch {}
    return { recovered: false, had_journal: true, rolled_back: [], preserved_prior: [], conflicts: [] };
  }

  const rolledBack = [];
  const preservedPrior = [];
  const conflicts = [];

  for (const entry of journal.entries) {
    cleanupTemp(entry.temp_path);
    const currentSha = sha256File(entry.abs_path);

    if (currentSha === null) {
      if (!entry.existed_before) {
        entry.state = 'rolled_back';
        preservedPrior.push(entry.rel_path);
      } else {
        entry.state = 'conflict';
        conflicts.push({
          rel_path: entry.rel_path,
          abs_path: entry.abs_path,
          prior_sha256: entry.prior_sha256,
          intended_sha256: entry.intended_sha256,
          actual_sha256: null,
          reason: 'pre-existing file was deleted externally after the interrupted run',
        });
      }
      continue;
    }

    if (entry.existed_before && currentSha === entry.prior_sha256) {
      entry.state = 'rolled_back';
      preservedPrior.push(entry.rel_path);
      continue;
    }

    if (currentSha === entry.intended_sha256) {
      if (!entry.existed_before) {
        fs.unlinkSync(entry.abs_path);
        fsyncDir(path.dirname(entry.abs_path));
        entry.state = 'rolled_back';
        rolledBack.push({ rel_path: entry.rel_path, action: 'removed_generated' });
      } else if (entry.backup_path && fs.existsSync(entry.backup_path)) {
        const backupBuf = fs.readFileSync(entry.backup_path);
        const backupSha = sha256Buffer(backupBuf);
        if (backupSha !== entry.prior_sha256) {
          entry.state = 'conflict';
          conflicts.push({
            rel_path: entry.rel_path,
            abs_path: entry.abs_path,
            prior_sha256: entry.prior_sha256,
            intended_sha256: entry.intended_sha256,
            actual_sha256: currentSha,
            reason: 'backup digest mismatch during rollback',
          });
        } else {
          const restoreTmp = `${entry.abs_path}.restore.${crypto.randomBytes(4).toString('hex')}.tmp`;
          writeFileDurable(restoreTmp, backupBuf, 0o644);
          fs.renameSync(restoreTmp, entry.abs_path);
          fsyncDir(path.dirname(entry.abs_path));
          entry.state = 'rolled_back';
          rolledBack.push({ rel_path: entry.rel_path, action: 'restored_prior' });
        }
      } else {
        entry.state = 'conflict';
        conflicts.push({
          rel_path: entry.rel_path,
          abs_path: entry.abs_path,
          prior_sha256: entry.prior_sha256,
          intended_sha256: entry.intended_sha256,
          actual_sha256: currentSha,
          reason: 'backup snapshot missing for pre-existing file',
        });
      }
      continue;
    }

    entry.state = 'conflict';
    conflicts.push({
      rel_path: entry.rel_path,
      abs_path: entry.abs_path,
      prior_sha256: entry.prior_sha256,
      intended_sha256: entry.intended_sha256,
      actual_sha256: currentSha,
      reason: 'file was modified externally since the interrupted run',
    });
  }

  journal.updated_at = new Date().toISOString();

  if (conflicts.length > 0 && !acceptConflicts) {
    journal.status = 'conflict';
    writeJsonAtomic(jp, journal);
    throw new ResearchError(
      'GSKILLS_RESEARCH_JOURNAL_CONFLICT',
      `Interrupted run recovery preserved ${conflicts.length} externally modified file(s) and rolled back ${rolledBack.length} unchanged generated path(s).`,
      {
        skill,
        details: {
          run_id: journal.run_id,
          journal_path: jp,
          rolled_back: rolledBack,
          preserved_prior: preservedPrior,
          conflicts,
        },
      },
    );
  }

  journal.status = 'rolled_back';
  writeJsonAtomic(jp, journal);
  cleanupBackups(stateDir, journal.run_id);
  try { fs.unlinkSync(jp); } catch {}
  fsyncDir(stateDir);

  return {
    recovered: true,
    had_journal: true,
    ...(conflicts.length > 0 ? { accepted_conflicts: true } : {}),
    run_id: journal.run_id,
    rolled_back: rolledBack,
    preserved_prior: preservedPrior,
    conflicts,
  };
}

/**
 * Execute a journaled multi-file replacement.
 * Each planned file is { rel_path, abs_path, content, expected_prior_sha256? }.
 * Optional hooks ({ beforeRename, afterRename }) allow deterministic crash-injection tests.
 */
export function commitJournaledFiles({ root, skill, stateDir, files, hooks = null }) {
  const absRoot = path.resolve(root);
  const skillDir = path.resolve(absRoot, 'skills', skill);
  ensureSecureStateDir(stateDir, { skill });

  const jp = journalPathFor(stateDir);
  const runId = `${new Date().toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(4).toString('hex')}`;
  const backupDir = path.join(stateDir, 'backups', runId);

  const entries = files.map((file, idx) => {
    const absTarget = path.resolve(file.abs_path);
    if (!file.rel_path.startsWith(`skills/${skill}/`) || !isInsideDir(skillDir, absTarget)) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_IO',
        `Planned write "${file.rel_path}" escapes skills/${skill}/.`,
        { skill },
      );
    }
    assertNoSymlinkAncestors(absRoot, absTarget, { skill });

    const buf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8');
    const existed = fs.existsSync(absTarget);
    const priorBuf = existed ? fs.readFileSync(absTarget) : null;
    const priorSha = priorBuf ? sha256Buffer(priorBuf) : null;

    if (Object.hasOwn(file, 'expected_prior_sha256') && priorSha !== file.expected_prior_sha256) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_JOURNAL_CONFLICT',
        `Target file ${file.rel_path} changed on disk while preparing generation; refusing to overwrite.`,
        {
          skill,
          details: {
            conflicts: [
              {
                rel_path: file.rel_path,
                abs_path: absTarget,
                prior_sha256: file.expected_prior_sha256,
                intended_sha256: sha256Buffer(buf),
                actual_sha256: priorSha,
                reason: file.expected_prior_sha256 === null
                  ? 'file was created externally before commit'
                  : 'file was modified externally before commit',
              },
            ],
          },
        },
      );
    }

    let backupPath = null;
    if (existed) {
      backupPath = path.join(backupDir, `${idx}.bak`);
      writeFileDurable(backupPath, priorBuf, 0o600);
    }
    const base = path.basename(absTarget);
    const tempPath = path.join(path.dirname(absTarget), `.${base}.${runId}.tmp`);
    return {
      rel_path: file.rel_path,
      abs_path: absTarget,
      temp_path: tempPath,
      backup_path: backupPath,
      existed_before: existed,
      prior_sha256: priorSha,
      intended_sha256: sha256Buffer(buf),
      staged_bytes: buf.length,
      state: 'pending',
      _buf: buf,
    };
  });

  const serializableEntries = () =>
    entries.map(({ _buf, ...rest }) => rest);

  const journal = {
    schema_version: 1,
    run_id: runId,
    skill,
    root: absRoot,
    status: 'prepared',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    entries: serializableEntries(),
  };

  writeJsonAtomic(jp, journal);

  try {
    for (const entry of entries) {
      assertNoSymlinkAncestors(absRoot, entry.abs_path, { skill });
      writeFileDurable(entry.temp_path, entry._buf, 0o644);
      entry.state = 'staged';
    }
    journal.status = 'applying';
    journal.updated_at = new Date().toISOString();
    journal.entries = serializableEntries();
    writeJsonAtomic(jp, journal);

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      assertNoSymlinkAncestors(absRoot, entry.abs_path, { skill });
      const liveSha = sha256File(entry.abs_path);
      if (liveSha !== entry.prior_sha256) {
        throw new ResearchError(
          'GSKILLS_RESEARCH_JOURNAL_CONFLICT',
          `Target file ${entry.rel_path} changed concurrently before atomic rename.`,
          {
            skill,
            details: {
              conflicts: [
                {
                  rel_path: entry.rel_path,
                  abs_path: entry.abs_path,
                  prior_sha256: entry.prior_sha256,
                  intended_sha256: entry.intended_sha256,
                  actual_sha256: liveSha,
                  reason: 'concurrent external modification detected before rename',
                },
              ],
            },
          },
        );
      }

      if (hooks?.beforeRename) hooks.beforeRename(entry, i);
      fs.renameSync(entry.temp_path, entry.abs_path);
      fsyncDir(path.dirname(entry.abs_path));
      entry.state = 'applied';
      journal.updated_at = new Date().toISOString();
      journal.entries = serializableEntries();
      writeJsonAtomic(jp, journal);
      if (hooks?.afterRename) hooks.afterRename(entry, i);
    }

    journal.status = 'committed';
    journal.updated_at = new Date().toISOString();
    journal.entries = serializableEntries();
    writeJsonAtomic(jp, journal);
    cleanupBackups(stateDir, runId);
    try { fs.unlinkSync(jp); } catch {}
    fsyncDir(stateDir);

    return {
      run_id: runId,
      written: entries.map((e) => ({
        rel_path: e.rel_path,
        sha256: e.intended_sha256,
        bytes: e.staged_bytes,
      })),
    };
  } catch (err) {
    if (err?.simulatedCrash) {
      throw err;
    }
    try {
      recoverJournal(stateDir, { root: absRoot, skill });
    } catch (recErr) {
      if (recErr instanceof ResearchError && recErr.code === 'GSKILLS_RESEARCH_JOURNAL_CONFLICT') {
        throw recErr;
      }
    }
    if (err instanceof ResearchError) throw err;
    throw new ResearchError(
      'GSKILLS_RESEARCH_JOURNAL_IO',
      `Atomic write failed: ${err.message}`,
      { skill, cause: err },
    );
  }
}
