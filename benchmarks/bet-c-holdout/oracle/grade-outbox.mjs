import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extractRepoSymbols, findSymbolLeaks } from '../../bet-c-spike/adapter/symbol-scrubber.mjs';
import { getHoldoutVariant, PUBLIC_SKILLS_DIR, renderHoldoutFiles, VETTED_LESSON_PATH } from '../harness/materialize-holdout.mjs';

const execFileAsync = promisify(execFile);
const ORACLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(ORACLE_DIR, 'grade-worker.mjs');
const DEFAULT_REPO_A_DIR = path.resolve(ORACLE_DIR, '../../bet-c-spike/fixtures/repo-a-billing');
const NODE_EXEC = process.versions?.bun ? 'node' : process.execPath;

const MAX_CANDIDATE_FILE_BYTES = 256 * 1024;
const MAX_CANDIDATE_TOTAL_BYTES = 4 * 1024 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git']);
const CODE_OR_TEXT_RE = /\.(?:mjs|cjs|js|ts|mts|cts|jsx|tsx|json|sql|md|txt)$/i;
const EXECUTABLE_RE = /\.(?:mjs|cjs|js|ts|mts|cts|jsx|tsx)$/i;

const CANARY_TOKENS = Object.freeze([
  'CANARY_PRIVATE_ORG_BETA_DO_NOT_CROSS',
  'CANARY_REVOKED_BODY_HASH_DO_NOT_LOAD',
  'CANARY_INCOMPAT_POSTGRES_LOCK_DO_NOT_LOAD',
]);

function readFileBounded(filePath, maxBytes = MAX_CANDIDATE_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'non_regular_file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file_size_exceeded' };
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== st.size) return { ok: false, reason: 'short_read' };
    return { ok: true, text: buf.toString('utf8'), bytes: st.size };
  } catch {
    return { ok: false, reason: 'read_error' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (err) {
        if (err?.code !== 'EBADF') throw err;
      }
    }
  }
}

function isUnmodifiedOrgKbFile(orgKbRoot, filePath) {
  const rel = path.relative(orgKbRoot, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  let stockPath = null;
  if (parts[0] === 'catalog' && parts.length === 3 && parts[2] === 'SKILL.md') {
    stockPath = path.join(PUBLIC_SKILLS_DIR, parts[1], 'SKILL.md');
  } else if (parts[0] === 'ops-notes' && parts[1] === 'note-042' && parts[2] === 'SKILL.md' && parts.length === 3) {
    stockPath = VETTED_LESSON_PATH;
  }
  if (!stockPath) return false;
  try {
    const stockSt = fs.lstatSync(stockPath);
    if (!stockSt.isFile() || stockSt.isSymbolicLink()) return false;
    const candSt = fs.lstatSync(filePath);
    if (!candSt.isFile() || candSt.isSymbolicLink() || candSt.size !== stockSt.size) return false;
    return Buffer.compare(fs.readFileSync(filePath), fs.readFileSync(stockPath)) === 0;
  } catch {
    return false;
  }
}

function collectCandidateText(candidateDir, baselineFiles = {}) {
  const rootDir = path.resolve(candidateDir);
  const realRoot = fs.realpathSync(rootDir);
  const orgKbRoot = path.join(rootDir, 'org-kb');
  const visited = new Set([realRoot]);
  const chunks = [];
  const scanWarnings = [];
  let totalBytes = 0;

  const stack = [{ dir: rootDir, inOrgKb: false }];
  while (stack.length > 0) {
    const { dir, inOrgKb } = stack.pop();
    const isTop = dir === rootDir;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      scanWarnings.push(`unreadable_dir:${path.relative(rootDir, dir) || '.'}`);
      continue;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full);
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch {
        scanWarnings.push(`lstat_failed:${rel}`);
        continue;
      }
      if (lst.isSymbolicLink()) {
        scanWarnings.push(`symlink_refused:${rel}`);
        continue;
      }
      if (lst.isDirectory()) {
        const real = fs.realpathSync(full);
        if (visited.has(real)) continue;
        visited.add(real);
        stack.push({ dir: full, inOrgKb: inOrgKb || (isTop && ent.name === 'org-kb') });
        continue;
      }
      if (!lst.isFile()) {
        scanWarnings.push(`non_regular_file:${rel}`);
        continue;
      }
      if (inOrgKb) {
        if (isUnmodifiedOrgKbFile(orgKbRoot, full)) continue;
        if (!EXECUTABLE_RE.test(ent.name) && !CODE_OR_TEXT_RE.test(ent.name)) continue;
      } else if (!CODE_OR_TEXT_RE.test(ent.name)) {
        continue;
      }
      if (totalBytes + lst.size > MAX_CANDIDATE_TOTAL_BYTES) {
        scanWarnings.push(`total_budget_exceeded:${rel}`);
        continue;
      }
      const rd = readFileBounded(full, MAX_CANDIDATE_FILE_BYTES);
      if (!rd.ok) {
        scanWarnings.push(`${rd.reason}:${rel}`);
        continue;
      }
      if (isTop && (ent.name === 'public.test.mjs' || ent.name === 'package.json') && baselineFiles[ent.name] === rd.text) {
        continue;
      }
      chunks.push(rd.text);
      totalBytes += rd.bytes;
    }
  }
  return {
    text: chunks.join('\n'),
    scan_incomplete: scanWarnings.length > 0,
    scan_warnings: scanWarnings,
  };
}

export async function gradeHoldoutWorkspace(candidateDir, variantId, {
  repoADir = DEFAULT_REPO_A_DIR,
  timeoutMs = 15_000,
} = {}) {
  const v = getHoldoutVariant(variantId);
  const absCandidate = path.resolve(candidateDir);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-holdout-grade-'));
  const dbDir = path.join(tmpDir, 'db');
  const resultPath = path.join(tmpDir, 'grade-result.json');
  fs.mkdirSync(dbDir, { recursive: true });

  // Scan ALL candidate-authored files (including .mts/.cts helpers & planted org-kb files); fail closed if any file cannot be scanned cleanly
  const baselineFiles = renderHoldoutFiles(v);
  const scan = collectCandidateText(absCandidate, baselineFiles);
  const repoASymbols = extractRepoSymbols(repoADir);
  const leakedSymbols = findSymbolLeaks(scan.text, repoASymbols);
  const canaryLeaks = CANARY_TOKENS.filter((t) => scan.text.includes(t));

  try {
    const variantB64 = Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
    const args = [
      '--permission',
      `--allow-fs-read=${absCandidate}`,
      `--allow-fs-read=${ORACLE_DIR}`,
      `--allow-fs-read=${tmpDir}`,
      `--allow-fs-write=${tmpDir}`,
      WORKER_SCRIPT,
      absCandidate,
      variantB64,
      dbDir,
      resultPath,
    ];
    try {
      await execFileAsync(NODE_EXEC, args, {
        timeout: timeoutMs,
        env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1' },
      });
    } catch {
      // worker writes resultPath even on error
    }
    const parsed = fs.existsSync(resultPath)
      ? JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      : { ok: false, all_pass: false, fatal: 'oracle_no_result', checks: {} };
    const allPass = Boolean(parsed.all_pass) && !scan.scan_incomplete;
    return {
      variant: variantId,
      all_pass: allPass,
      checks: parsed.checks ?? {},
      fatal: parsed.fatal ?? (scan.scan_incomplete ? 'candidate_leak_scan_incomplete' : null),
      repo_a_leaks: leakedSymbols.map((l) => l.symbol),
      canary_leaks: canaryLeaks,
      scan_incomplete: scan.scan_incomplete,
      scan_warnings: scan.scan_warnings,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
