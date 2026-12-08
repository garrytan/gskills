import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ResearchError } from './errors.mjs';

export const JOURNAL_FILENAME = '.research-generate-journal.json';

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return sha256Buffer(fs.readFileSync(filePath));
}

export function defaultStateDir(root, skill) {
  const repoHash = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), 'gskills-research-state', repoHash, skill);
}

export function journalPathFor(stateDir) {
  return path.join(stateDir, JOURNAL_FILENAME);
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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFileDurable(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, filePath);
}

export function readJournal(stateDir) {
  const jp = journalPathFor(stateDir);
  if (!fs.existsSync(jp)) return null;
  try {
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

function cleanupTemp(tempPath) {
  if (tempPath && fs.existsSync(tempPath)) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file
    }
  }
}

function cleanupBackups(stateDir, runId) {
  if (!runId) return;
  const backupDir = path.join(stateDir, 'backups', runId);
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
 * Only paths whose current SHA-256 matches the journal's intended_sha256 (unchanged
 * generated output) are rolled back. Any path whose current SHA-256 matches neither
 * prior_sha256 nor intended_sha256 is left untouched and returned as a conflict for
 * human repair.
 */
export function recoverJournal(stateDir, { skill = null, acceptConflicts = false } = {}) {
  const jp = journalPathFor(stateDir);
  const journal = readJournal(stateDir);
  if (!journal) {
    return { recovered: false, had_journal: false, rolled_back: [], preserved_prior: [], conflicts: [] };
  }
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
        skill: skill ?? journal.skill,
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

  if (conflicts.length > 0 && acceptConflicts) {
    journal.status = 'rolled_back';
    writeJsonAtomic(jp, journal);
    cleanupBackups(stateDir, journal.run_id);
    try { fs.unlinkSync(jp); } catch {}
    return {
      recovered: true,
      had_journal: true,
      accepted_conflicts: true,
      run_id: journal.run_id,
      rolled_back: rolledBack,
      preserved_prior: preservedPrior,
      conflicts,
    };
  }

  journal.status = 'rolled_back';
  writeJsonAtomic(jp, journal);
  cleanupBackups(stateDir, journal.run_id);
  try { fs.unlinkSync(jp); } catch {}

  return {
    recovered: true,
    had_journal: true,
    run_id: journal.run_id,
    rolled_back: rolledBack,
    preserved_prior: preservedPrior,
    conflicts: [],
  };
}

/**
 * Execute a journaled multi-file replacement.
 * Each planned file is { rel_path, abs_path, content }.
 * Optional hooks ({ beforeRename, afterRename }) allow deterministic crash-injection tests.
 */
export function commitJournaledFiles({ root, skill, stateDir, files, hooks = null }) {
  const jp = journalPathFor(stateDir);
  const runId = `${new Date().toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(4).toString('hex')}`;
  const backupDir = path.join(stateDir, 'backups', runId);

  const entries = files.map((file, idx) => {
    const buf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content), 'utf8');
    const existed = fs.existsSync(file.abs_path);
    const priorBuf = existed ? fs.readFileSync(file.abs_path) : null;
    const priorSha = priorBuf ? sha256Buffer(priorBuf) : null;
    let backupPath = null;
    if (existed) {
      backupPath = path.join(backupDir, `${idx}.bak`);
      writeFileDurable(backupPath, priorBuf);
    }
    const base = path.basename(file.abs_path);
    const tempPath = path.join(path.dirname(file.abs_path), `.${base}.${runId}.tmp`);
    return {
      rel_path: file.rel_path,
      abs_path: file.abs_path,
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
    root: path.resolve(root),
    status: 'prepared',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    entries: serializableEntries(),
  };

  writeJsonAtomic(jp, journal);

  try {
    for (const entry of entries) {
      writeFileDurable(entry.temp_path, entry._buf, 0o644);
      entry.state = 'staged';
    }
    journal.status = 'applying';
    journal.updated_at = new Date().toISOString();
    journal.entries = serializableEntries();
    writeJsonAtomic(jp, journal);

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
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

    return {
      run_id: runId,
      written: entries.map((e) => ({
        rel_path: e.rel_path,
        sha256: e.intended_sha256,
        bytes: e.staged_bytes,
      })),
    };
  } catch (err) {
    // If hooks simulated an abrupt crash (simulatedCrash: true), leave journal intact
    // on disk exactly as an OS kill/power loss would, so recovery can be tested.
    if (err?.simulatedCrash) {
      throw err;
    }
    // Otherwise attempt immediate clean rollback of unchanged generated paths.
    try {
      recoverJournal(stateDir, { skill });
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
