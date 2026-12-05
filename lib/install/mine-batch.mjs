// Shared git fast-import batch writer with checkpoints, marks, and safe resume.
// Writes a full batch of skill trees and records into staging refs in a single
// fast-import stream, then publishes target and records refs together in one
// update-ref --stdin transaction while deleting the staging refs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { writeJson } from './util.mjs';

const ZERO = '0'.repeat(40);
const DEFAULT_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const CHECKPOINT_FILE = 'host-capture-checkpoint.json';
const STAGING_PREFIX = 'refs/gskills/host-staging/';

// Quotes a path for git fast-import when it contains spaces, quotes,
// backslashes, or non-ASCII bytes.
export function fiPath(p) {
  if (!/[\s"\\\x00-\x1f\x7f-\xff]/.test(p) && !p.startsWith('"')) return p;
  let out = '"';
  for (const ch of p) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else out += ch;
  }
  return out + '"';
}

export function scaledBudgetMs(bytesWritten, { baseMs = 30_000, perMbMs = 10_000, maxMs = 300_000 } = {}) {
  const mb = Math.ceil(Math.max(0, bytesWritten) / (1024 * 1024));
  return Math.min(maxMs, Math.max(baseMs, baseMs + mb * perMbMs));
}

export function checkpointPath(privateDir) {
  return path.join(privateDir, CHECKPOINT_FILE);
}

function readCheckpointSafe(cpFile) {
  try {
    if (!fs.existsSync(cpFile)) return { status: 'missing', doc: null };
    const doc = JSON.parse(fs.readFileSync(cpFile, 'utf8'));
    if (!doc || typeof doc !== 'object') return { status: 'corrupt', doc: null };
    return { status: 'ok', doc };
  } catch {
    return { status: 'corrupt', doc: null };
  }
}

function parseMarks(marksFile) {
  const map = new Map();
  let text = '';
  try { text = fs.readFileSync(marksFile, 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    const m = /^:(\d+)\s+([0-9a-f]{40})$/.exec(line.trim());
    if (m) map.set(Number(m[1]), m[2]);
  }
  return map;
}

function bindingEqual(a, b) {
  if (!a || !b) return false;
  return (
    (a.base_target ?? null) === (b.base_target ?? null) &&
    (a.base_records ?? null) === (b.base_records ?? null) &&
    a.roots_digest === b.roots_digest &&
    a.content_digest === b.content_digest &&
    a.policy_gen === b.policy_gen &&
    a.scanner_gen === b.scanner_gen &&
    (a.replace_policy ?? null) === (b.replace_policy ?? null)
  );
}

function isValidStagingRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith(STAGING_PREFIX)) return false;
  if (ref.includes('..') || ref.includes('//') || ref.endsWith('/')) return false;
  return /^refs\/gskills\/host-staging\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(ref);
}

// Returns the one path gskills itself writes a checkpoint's marks file at
// (<real private dir>/host-capture-<run>.marks), or null. Callers delete and
// hand git only this returned path, never the checkpoint's own string, so a
// link followed by a parent segment cannot steer either at another file.
function safeMarksFile(file, privateDir) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return null;
  if (file.split(/[\\/]/).includes('..')) return null;
  const resolvedPriv = path.resolve(privateDir);
  const resolved = path.resolve(file);
  const base = path.basename(resolved);
  if (!/^host-capture-[A-Za-z0-9._-]+\.marks$/.test(base)) return null;
  if (path.dirname(resolved) !== resolvedPriv) return null;
  let privReal = null;
  let parentReal = null;
  try {
    privReal = fs.realpathSync(resolvedPriv);
    parentReal = fs.realpathSync(path.dirname(file));
  } catch { return null; }
  if (parentReal !== privReal) return null;
  const canonical = path.join(privReal, base);
  const st = fs.lstatSync(canonical, { throwIfNoEntry: false });
  if (st && (st.isDirectory() || st.isSymbolicLink())) return null;
  return canonical;
}

function cleanupStaleStaging(g, cp, privateDir) {
  if (isValidStagingRef(cp?.scratch_ref)) {
    g.git(['update-ref', '-d', cp.scratch_ref]);
  }
  if (isValidStagingRef(cp?.scratch_records_ref)) {
    g.git(['update-ref', '-d', cp.scratch_records_ref]);
  }
  const marks = safeMarksFile(cp?.marks_file, privateDir);
  if (marks) {
    try { fs.rmSync(marks, { force: true }); } catch {}
  }
  try { fs.rmSync(checkpointPath(privateDir), { force: true }); } catch {}
}

// Resolves exact file paths to delete for a deleted skill key so a recursive
// `D <dir>` never wipes a surviving child skill (refactored foo -> foo/sub) or
// a surviving parent skill that absorbed the child (foo/sub -> foo).
function safeDeletePaths(g, baseCommit, delKey, survivingKeys) {
  if (!baseCommit) return [];
  for (const sk of survivingKeys) {
    if (sk === delKey || delKey.startsWith(sk + '/')) return [];
  }
  const prefix = delKey + '/';
  const children = [...survivingKeys].filter((k) => k.startsWith(prefix));
  if (!children.length) return [delKey];
  const r = g.git(['ls-tree', '-r', '-z', '--name-only', baseCommit, '--', delKey], { extraEnv: { GIT_LITERAL_PATHSPECS: '1' } });
  if (r.status !== 0) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git ls-tree failed while planning safe skill deletion: ' + (r.stderr || r.stdout).slice(0, 300), {
      fix: 'Run gskills mine save again; check git repository integrity if this repeats',
      recovery: 'Existing host history is unchanged.',
    });
  }
  const files = r.stdout.split('\0').filter(Boolean);
  return files.filter((f) => !children.some((c) => f === c || f.startsWith(c + '/')));
}

function safeReplaceDeletePaths(g, baseCommit, entryKey, survivingKeys) {
  if (!baseCommit) return [entryKey];
  const prefix = entryKey + '/';
  const children = [...survivingKeys].filter((k) => k.startsWith(prefix));
  if (!children.length) return [entryKey];
  const r = g.git(['ls-tree', '-r', '-z', '--name-only', baseCommit, '--', entryKey], { extraEnv: { GIT_LITERAL_PATHSPECS: '1' } });
  if (r.status !== 0) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git ls-tree failed while planning safe skill update: ' + (r.stderr || r.stdout).slice(0, 300), {
      fix: 'Run gskills mine save again; check git repository integrity if this repeats',
      recovery: 'Existing host history is unchanged.',
    });
  }
  const files = r.stdout.split('\0').filter(Boolean);
  return files.filter((f) => !children.some((c) => f === c || f.startsWith(c + '/')));
}

function buildStreamBuffers({
  scratchRef,
  scratchRecordsRef,
  fromTarget,
  fromRecords,
  entries,
  deletePaths,
  recordsJson,
  message,
  recordsMessage,
  timestampSec,
  markOffset = 1,
}) {
  const chunks = [];
  const pushStr = (s) => chunks.push(Buffer.from(s, 'utf8'));
  const targetMark = markOffset;
  const recordsMark = markOffset + 1;
  const msgBuf = Buffer.from(message, 'utf8');

  pushStr('commit ' + scratchRef + '\n');
  pushStr('mark :' + targetMark + '\n');
  pushStr('author gskills <gskills@localhost.invalid> ' + timestampSec + ' +0000\n');
  pushStr('committer gskills <gskills@localhost.invalid> ' + timestampSec + ' +0000\n');
  pushStr('data ' + msgBuf.length + '\n');
  chunks.push(msgBuf);
  pushStr('\n');
  if (fromTarget) pushStr('from ' + fromTarget + '\n');

  for (const p of deletePaths) {
    pushStr('D ' + fiPath(p) + '\n');
  }
  for (const entry of entries) {
    for (const p of entry.replaceDeletePaths ?? [entry.key]) {
      pushStr('D ' + fiPath(p) + '\n');
    }
    for (const file of entry.files) {
      const mode = file.mode === '100755' ? '100755' : '100644';
      const relPath = entry.key + '/' + file.path;
      const dataBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data);
      pushStr('M ' + mode + ' inline ' + fiPath(relPath) + '\n');
      pushStr('data ' + dataBuf.length + '\n');
      chunks.push(dataBuf);
      pushStr('\n');
    }
  }
  pushStr('checkpoint\n');

  if (scratchRecordsRef && recordsJson !== null && recordsJson !== undefined) {
    const recMsgBuf = Buffer.from(recordsMessage, 'utf8');
    const recBuf = Buffer.isBuffer(recordsJson) ? recordsJson : Buffer.from(recordsJson, 'utf8');
    pushStr('commit ' + scratchRecordsRef + '\n');
    pushStr('mark :' + recordsMark + '\n');
    pushStr('author gskills <gskills@localhost.invalid> ' + timestampSec + ' +0000\n');
    pushStr('committer gskills <gskills@localhost.invalid> ' + timestampSec + ' +0000\n');
    pushStr('data ' + recMsgBuf.length + '\n');
    chunks.push(recMsgBuf);
    pushStr('\n');
    if (fromRecords) pushStr('from ' + fromRecords + '\n');
    pushStr('M 100644 inline records.json\n');
    pushStr('data ' + recBuf.length + '\n');
    chunks.push(recBuf);
    pushStr('\n');
  }

  pushStr('done\n');
  return { buffer: Buffer.concat(chunks), targetMark, recordsMark };
}

function runUpdateRefs(g, moves) {
  const input = moves.map(([op, ref, val, old]) => {
    if (op === 'delete') return old ? 'delete ' + ref + ' ' + old + '\n' : 'delete ' + ref + '\n';
    return 'update ' + ref + ' ' + val + ' ' + (old ?? ZERO) + '\n';
  }).join('');
  const r = g.git(['update-ref', '-m', 'gskills host capture', '--stdin'], { input });
  if (r.status !== 0) {
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git could not publish host capture refs in ' + g.repo + ': ' + (r.stderr || r.stdout).slice(0, 300), {
      fix: 'Run the same command again; if a git lock file remains and no git process is running, remove it first',
      recovery: 'Existing host history is unchanged; nothing half-written was published.',
    });
  }
}

// Writes changed skills and deletions to targetRef and recordsJson to recordsRef
// via git fast-import into staging refs, then publishes in one update-ref
// transaction. Resumes a killed run only when its full binding (including
// content_digest of entries, deletions, and recordsJson) still matches.
export function writeBatch(g, {
  targetRef,
  recordsRef,
  baseTargetCommit = null,
  baseRecordsCommit = null,
  entries = [],
  deletions = [],
  survivingKeys = new Set(),
  protectedReplaceKeys = null,
  recordsJson,
  binding,
  privateDir,
  message = 'host capture',
  recordsMessage = 'host capture records',
  checkpointBytes = DEFAULT_CHECKPOINT_BYTES,
  now = () => Date.now(),
  skipGc = false,
  hooks = {},
}) {
  fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  const cpFile = checkpointPath(privateDir);
  const cpRead = readCheckpointSafe(cpFile);
  const existing = cpRead.status === 'ok' ? cpRead.doc : null;
  let resumed = false;
  let restarted = false;
  let fastImportCalls = 0;

  if (cpRead.status === 'corrupt') {
    try { fs.rmSync(cpFile, { force: true }); } catch {}
    restarted = true;
  }

  // Resolve deletion and replacement paths safely (preserving surviving child skills).
  const deletePaths = deletions.flatMap((delKey) => safeDeletePaths(g, baseTargetCommit, delKey, survivingKeys));
  const replaceKeep = protectedReplaceKeys ?? survivingKeys;
  entries = entries.map((e) => {
    const keyPrefix = e.key + '/';
    const childKeep = [...replaceKeep].filter((k) => k.startsWith(keyPrefix));
    const files = childKeep.length
      ? e.files.filter((f) => {
          const gitPath = keyPrefix + f.path;
          return !childKeep.some((k) => k === gitPath || k.startsWith(gitPath + '/') || gitPath.startsWith(k + '/'));
        })
      : e.files;
    return {
      ...e,
      files,
      replaceDeletePaths: safeReplaceDeletePaths(g, baseTargetCommit, e.key, replaceKeep),
    };
  });

  if (existing) {
    const existingMarks = safeMarksFile(existing.marks_file, privateDir);
    const safeCheckpoint =
      isValidStagingRef(existing.scratch_ref) &&
      isValidStagingRef(existing.scratch_records_ref) &&
      Boolean(existingMarks);
    const validBinding = safeCheckpoint && bindingEqual(existing.binding, binding);
    const liveScratch = validBinding ? g.rev(existing.scratch_ref) : null;
    const liveRecScratch = validBinding ? g.rev(existing.scratch_records_ref) : null;

    if (validBinding && existing.phase === 'ready' && liveScratch && liveRecScratch && existing.final_commit && existing.records_commit) {
      const finalExists = g.rev(existing.final_commit);
      const recExists = g.rev(existing.records_commit);
      if (finalExists && recExists) {
        runUpdateRefs(g, [
          ['update', targetRef, finalExists, baseTargetCommit],
          ['update', recordsRef, recExists, baseRecordsCommit],
          ['delete', existing.scratch_ref, null, liveScratch],
          ['delete', existing.scratch_records_ref, null, liveRecScratch],
        ]);
        try { fs.rmSync(existingMarks, { force: true }); } catch {}
        try { fs.rmSync(cpFile, { force: true }); } catch {}
        return {
          commit: finalExists,
          recordsCommit: recExists,
          resumed: true,
          restarted: false,
          fastImportCalls: 0,
          updateRefCalls: 1,
        };
      }
    }

    if (validBinding && existing.phase === 'streaming' && liveScratch && Array.isArray(existing.completed_keys)) {
      resumed = true;
      const totalBytes = entries.reduce((sum, e) => sum + e.files.reduce((s, f) => s + f.data.length, 0), 0) + Buffer.byteLength(recordsJson, 'utf8');
      let scratchCommit = liveScratch;
      let recCommit = liveRecScratch;

      if (!liveRecScratch) {
        const doneKeys = new Set(existing.completed_keys);
        const doneDels = new Set(existing.completed_deletions ?? []);
        const remEntries = entries.filter((e) => !doneKeys.has(e.key));
        const remDelPaths = doneDels.size ? [] : deletePaths;
        const timestampSec = Math.floor(now() / 1000);
        const remBytes = remEntries.reduce((sum, e) => sum + e.files.reduce((s, f) => s + f.data.length, 0), 0) + Buffer.byteLength(recordsJson, 'utf8');
        const timeout = scaledBudgetMs(remBytes);
        const markOffset = Math.max(existing.next_mark ?? 1, 1);
        const { buffer, targetMark, recordsMark } = buildStreamBuffers({
          scratchRef: existing.scratch_ref,
          scratchRecordsRef: existing.scratch_records_ref,
          fromTarget: liveScratch,
          fromRecords: baseRecordsCommit,
          entries: remEntries,
          deletePaths: remDelPaths,
          recordsJson,
          message,
          recordsMessage,
          timestampSec,
          markOffset,
        });
        const fiArgs = ['fast-import', '--force', '--quiet', '--done', '--export-marks=' + existingMarks];
        const r = g.git(fiArgs, { input: buffer, timeout });
        fastImportCalls++;
        if (r.status !== 0) {
          throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git fast-import failed while resuming host capture: ' + (r.stderr || r.stdout).slice(0, 300), {
            fix: 'Run gskills mine save again',
            recovery: 'Existing host history is unchanged.',
          });
        }
        const marks = parseMarks(existingMarks);
        scratchCommit = marks.get(targetMark) ?? g.rev(existing.scratch_ref);
        recCommit = marks.get(recordsMark) ?? g.rev(existing.scratch_records_ref);
      }
      const finalTree = g.must(['rev-parse', scratchCommit + '^{tree}']).trim();
      const finalCommit = g.must(['commit-tree', finalTree, ...(baseTargetCommit ? ['-p', baseTargetCommit] : []), '-m', message]).trim();

      writeJson(cpFile, {
        ...existing,
        phase: 'ready',
        final_commit: finalCommit,
        records_commit: recCommit,
        completed_keys: entries.map((e) => e.key),
        completed_deletions: deletions,
      }, 0o600);

      if (hooks.onAfterFastImport) hooks.onAfterFastImport({ finalCommit, recordsCommit: recCommit, scratchRef: existing.scratch_ref });

      runUpdateRefs(g, [
        ['update', targetRef, finalCommit, baseTargetCommit],
        ['update', recordsRef, recCommit, baseRecordsCommit],
        ['delete', existing.scratch_ref, null, scratchCommit],
        ['delete', existing.scratch_records_ref, null, recCommit],
      ]);
      try { fs.rmSync(existingMarks, { force: true }); } catch {}
      try { fs.rmSync(cpFile, { force: true }); } catch {}

      if (!skipGc) {
        g.git(['-c', 'gc.autoDetach=false', 'gc', '--auto'], { timeout: scaledBudgetMs(totalBytes, { baseMs: 15_000, perMbMs: 5_000, maxMs: 120_000 }) });
      }
      return {
        commit: finalCommit,
        recordsCommit: recCommit,
        resumed: true,
        restarted: false,
        fastImportCalls,
        updateRefCalls: 1,
      };
    }

    // Binding changed or scratch refs are gone: discard and start over.
    cleanupStaleStaging(g, existing, privateDir);
    restarted = true;
  }

  // If a stale checkpoint was discarded and there is nothing left to commit,
  // avoid publishing an empty commit.
  if (entries.length === 0 && deletePaths.length === 0 && deletions.length === 0) {
    return {
      commit: baseTargetCommit,
      recordsCommit: baseRecordsCommit,
      resumed: false,
      restarted,
      fastImportCalls: 0,
      updateRefCalls: 0,
    };
  }

  const runId = crypto.randomBytes(8).toString('hex');
  const scratchRef = STAGING_PREFIX + runId;
  const scratchRecordsRef = STAGING_PREFIX + runId + '-records';
  const marksFile = path.join(privateDir, 'host-capture-' + runId + '.marks');
  const totalBytes = entries.reduce((sum, e) => sum + e.files.reduce((s, f) => s + f.data.length, 0), 0) + Buffer.byteLength(recordsJson, 'utf8');
  const timestampSec = Math.floor(now() / 1000);

  const useChunks = Boolean(hooks.onAfterChunk) || (checkpointBytes > 0 && totalBytes > checkpointBytes && entries.length > 1);

  writeJson(cpFile, {
    run_id: runId,
    phase: 'streaming',
    scratch_ref: scratchRef,
    scratch_records_ref: scratchRecordsRef,
    marks_file: marksFile,
    binding,
    completed_keys: [],
    completed_deletions: [],
    next_mark: 1,
  }, 0o600);

  let scratchCommit = null;
  let recCommit = null;
  let multiCommitScratch = false;

  if (!useChunks) {
    const { buffer, targetMark, recordsMark } = buildStreamBuffers({
      scratchRef,
      scratchRecordsRef,
      fromTarget: baseTargetCommit,
      fromRecords: baseRecordsCommit,
      entries,
      deletePaths,
      recordsJson,
      message,
      recordsMessage,
      timestampSec,
      markOffset: 1,
    });
    const r = g.git(['fast-import', '--quiet', '--done', '--export-marks=' + marksFile], {
      input: buffer,
      timeout: scaledBudgetMs(totalBytes),
    });
    fastImportCalls++;
    if (r.status !== 0) {
      throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git fast-import failed during host capture: ' + (r.stderr || r.stdout).slice(0, 300), {
        fix: 'Run gskills mine save again',
        recovery: 'Existing host history is unchanged.',
      });
    }
    const marks = parseMarks(marksFile);
    scratchCommit = marks.get(targetMark) ?? g.rev(scratchRef);
    recCommit = marks.get(recordsMark) ?? g.rev(scratchRecordsRef);
  } else {
    const batches = [];
    let cur = [];
    let curBytes = 0;
    for (const entry of entries) {
      const sz = entry.files.reduce((s, f) => s + f.data.length, 0);
      if (cur.length && curBytes + sz > checkpointBytes) {
        batches.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(entry);
      curBytes += sz;
    }
    if (cur.length || !batches.length) batches.push(cur);

    let fromTarget = baseTargetCommit;
    const completedKeys = [];
    let nextMark = 1;
    multiCommitScratch = batches.length > 1;

    for (let i = 0; i < batches.length; i++) {
      const isLast = i === batches.length - 1;
      const chunkEntries = batches[i];
      const chunkDelPaths = i === 0 ? deletePaths : [];
      const chunkBytes = chunkEntries.reduce((sum, e) => sum + e.files.reduce((s, f) => s + f.data.length, 0), 0);
      const { buffer, targetMark, recordsMark } = buildStreamBuffers({
        scratchRef,
        scratchRecordsRef: isLast ? scratchRecordsRef : null,
        fromTarget,
        fromRecords: isLast ? baseRecordsCommit : null,
        entries: chunkEntries,
        deletePaths: chunkDelPaths,
        recordsJson: isLast ? recordsJson : null,
        message,
        recordsMessage,
        timestampSec,
        markOffset: nextMark,
      });
      const fiArgs = ['fast-import', '--force', '--quiet', '--done', '--export-marks=' + marksFile];
      const r = g.git(fiArgs, { input: buffer, timeout: scaledBudgetMs(chunkBytes) });
      fastImportCalls++;
      if (r.status !== 0) {
        throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git fast-import failed during host capture chunk: ' + (r.stderr || r.stdout).slice(0, 300), {
          fix: 'Run gskills mine save again',
          recovery: 'Existing host history is unchanged.',
        });
      }
      const marks = parseMarks(marksFile);
      scratchCommit = marks.get(targetMark) ?? g.rev(scratchRef);
      if (isLast) recCommit = marks.get(recordsMark) ?? g.rev(scratchRecordsRef);
      fromTarget = scratchCommit;
      for (const e of chunkEntries) completedKeys.push(e.key);
      nextMark += 2;

      writeJson(cpFile, {
        run_id: runId,
        phase: 'streaming',
        scratch_ref: scratchRef,
        scratch_records_ref: scratchRecordsRef,
        marks_file: marksFile,
        binding,
        completed_keys: [...completedKeys],
        completed_deletions: [...deletions],
        next_mark: nextMark,
      }, 0o600);

      if (hooks.onAfterChunk) hooks.onAfterChunk({ chunkIndex: i, totalChunks: batches.length, scratchCommit, completedKeys: [...completedKeys] });
    }
  }

  if (hooks.onAfterStreamBeforeReady) hooks.onAfterStreamBeforeReady({ scratchCommit, recordsCommit: recCommit, scratchRef, scratchRecordsRef });

  let finalCommit = scratchCommit;
  if (multiCommitScratch) {
    const finalTree = g.must(['rev-parse', scratchCommit + '^{tree}']).trim();
    finalCommit = g.must(['commit-tree', finalTree, ...(baseTargetCommit ? ['-p', baseTargetCommit] : []), '-m', message]).trim();
  }

  writeJson(cpFile, {
    run_id: runId,
    phase: 'ready',
    scratch_ref: scratchRef,
    scratch_records_ref: scratchRecordsRef,
    marks_file: marksFile,
    binding,
    final_commit: finalCommit,
    records_commit: recCommit,
    completed_keys: entries.map((e) => e.key),
    completed_deletions: deletions,
  }, 0o600);

  if (hooks.onAfterFastImport) hooks.onAfterFastImport({ finalCommit, recordsCommit: recCommit, scratchRef });

  runUpdateRefs(g, [
    ['update', targetRef, finalCommit, baseTargetCommit],
    ['update', recordsRef, recCommit, baseRecordsCommit],
    ['delete', scratchRef, null, scratchCommit],
    ['delete', scratchRecordsRef, null, recCommit],
  ]);

  try { fs.rmSync(marksFile, { force: true }); } catch {}
  try { fs.rmSync(cpFile, { force: true }); } catch {}

  if (!skipGc) {
    g.git(['-c', 'gc.autoDetach=false', 'gc', '--auto'], {
      timeout: scaledBudgetMs(totalBytes, { baseMs: 15_000, perMbMs: 5_000, maxMs: 120_000 }),
    });
  }

  return {
    commit: finalCommit,
    recordsCommit: recCommit,
    resumed,
    restarted,
    fastImportCalls,
    updateRefCalls: 1,
  };
}
