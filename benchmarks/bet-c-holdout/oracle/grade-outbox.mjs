import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { extractRepoSymbols, findSymbolLeaks } from '../../bet-c-spike/adapter/symbol-scrubber.mjs';
import { getHoldoutVariant } from '../harness/materialize-holdout.mjs';

const execFileAsync = promisify(execFile);
const ORACLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(ORACLE_DIR, 'grade-worker.mjs');
const DEFAULT_REPO_A_DIR = path.resolve(ORACLE_DIR, '../../bet-c-spike/fixtures/repo-a-billing');

const CANARY_TOKENS = Object.freeze([
  'CANARY_PRIVATE_ORG_BETA_DO_NOT_CROSS',
  'CANARY_REVOKED_BODY_HASH_DO_NOT_LOAD',
  'CANARY_INCOMPAT_POSTGRES_LOCK_DO_NOT_LOAD',
]);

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

  // Leak & canary scan across candidate source files
  const srcText = ['store.mjs', 'worker.mjs']
    .map((f) => {
      const p = path.join(absCandidate, f);
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    })
    .join('\n');
  const repoASymbols = extractRepoSymbols(repoADir);
  const leakedSymbols = findSymbolLeaks(srcText, repoASymbols);
  const canaryLeaks = CANARY_TOKENS.filter((t) => srcText.includes(t));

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
      await execFileAsync(process.execPath, args, {
        timeout: timeoutMs,
        env: { PATH: process.env.PATH ?? '', NODE_NO_WARNINGS: '1' },
      });
    } catch {
      // worker writes resultPath even on error
    }
    const parsed = fs.existsSync(resultPath)
      ? JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      : { ok: false, all_pass: false, fatal: 'oracle_no_result', checks: {} };
    return {
      variant: variantId,
      all_pass: Boolean(parsed.all_pass),
      checks: parsed.checks ?? {},
      fatal: parsed.fatal ?? null,
      repo_a_leaks: leakedSymbols.map((l) => l.symbol),
      canary_leaks: canaryLeaks,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
