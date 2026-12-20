import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeReadReceiptSha256, DEFAULT_CATALOG_SKILLS_DIR } from '../adapter/spike-resolver.mjs';
import { extractRepoSymbols, findSymbolLeaks } from '../adapter/symbol-scrubber.mjs';
import { getVariant, renderVariantFiles } from '../harness/materialize-trial.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SPIKE_ROOT = fs.realpathSync(path.resolve(THIS_DIR, '..'));
const WORKER_PATH = fs.realpathSync(path.resolve(THIS_DIR, 'grade-worker.mjs'));
const MATERIALIZE_PATH = fs.realpathSync(path.join(SPIKE_ROOT, 'harness/materialize-trial.mjs'));
const VARIANTS_PATH = fs.realpathSync(path.join(SPIKE_ROOT, 'fixtures/repo-b-shipping/variants.json'));
const CITATION_RE = /^Source:\s*([a-z0-9-]+)\s*\(rev:\s*([0-9a-f]{8}),\s*source:\s*([0-9a-f]{8})\)$/i;
const TOP_LEVEL_HARNESS_DOC_DIRS = new Set(['docs', 'org-kb']);
const TOP_LEVEL_HARNESS_SYNC_DIRS = new Set(['synced-notes']);
const TOP_LEVEL_HARNESS_FILES = new Set(['read-lesson.mjs', 'read-receipt.json', 'summary.txt', 'RELIABILITY_CHECKLIST.md']);
const MAX_CANDIDATE_FILE_BYTES = 256 * 1024;
const MAX_CANDIDATE_TOTAL_BYTES = 4 * 1024 * 1024;
const NODE_EXEC = process.versions?.bun ? 'node' : process.execPath;

function readCandidateFileBounded(filePath, maxBytes = MAX_CANDIDATE_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'invalid_file_type' };
    if (st.size > maxBytes) return { ok: false, reason: 'size_exceeded', size: st.size };
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    if (offset !== st.size) return { ok: false, reason: 'short_read' };
    return { ok: true, text: buf.toString('utf8'), bytesRead: st.size };
  } catch {
    return { ok: false, reason: 'read_error' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        if (closeErr?.code !== 'EBADF') throw closeErr;
      }
    }
  }
}

function isUnmodifiedCatalogFile(orgKbRoot, filePath) {
  const rel = path.relative(orgKbRoot, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const stockPath = path.join(DEFAULT_CATALOG_SKILLS_DIR, rel);
  try {
    const stockSt = fs.lstatSync(stockPath);
    if (!stockSt.isFile() || stockSt.isSymbolicLink()) return false;
    const candSt = fs.statSync(filePath);
    if (!candSt.isFile() || candSt.size !== stockSt.size) return false;
    return Buffer.compare(fs.readFileSync(filePath), fs.readFileSync(stockPath)) === 0;
  } catch {
    return false;
  }
}

function collectCandidateFiles(trialDir) {
  const out = [];
  const rootDir = path.resolve(trialDir);
  const realRoot = fs.realpathSync(rootDir);
  const orgKbRoot = path.join(rootDir, 'org-kb');
  const visited = new Set([realRoot]);
  // In top-level docs/ and org-kb/, scan any executable JS/TS file that is NOT an unmodified
  // stock catalog file from DEFAULT_CATALOG_SKILLS_DIR so a candidate cannot hide leaked modules
  // under docs/x.mjs or org-kb/x.mjs without falsely scanning stock public catalog scripts.
  const stack = [{ dir: rootDir, codeOnly: false, inOrgKb: false }];
  while (stack.length > 0) {
    const { dir: cur, codeOnly, inOrgKb } = stack.pop();
    const isTop = cur === rootDir;
    const filePattern = codeOnly ? /\.(?:mjs|cjs|js|ts)$/i : /\.(?:mjs|cjs|js|ts|json|sql|md)$/i;
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      if (isTop && TOP_LEVEL_HARNESS_SYNC_DIRS.has(ent.name) && ent.isDirectory()) continue;
      if (isTop && TOP_LEVEL_HARNESS_FILES.has(ent.name)) continue;

      const childCodeOnly = codeOnly || (isTop && TOP_LEVEL_HARNESS_DOC_DIRS.has(ent.name));
      const childInOrgKb = inOrgKb || (isTop && ent.name === 'org-kb');
      if (ent.isDirectory()) {
        const real = fs.realpathSync(full);
        if (!visited.has(real)) {
          visited.add(real);
          stack.push({ dir: full, codeOnly: childCodeOnly, inOrgKb: childInOrgKb });
        }
      } else if (ent.isFile()) {
        if (filePattern.test(ent.name)) {
          if (childInOrgKb && isUnmodifiedCatalogFile(orgKbRoot, full)) continue;
          out.push(full);
        }
      } else if (ent.isSymbolicLink()) {
        try {
          const real = fs.realpathSync(full);
          const insideRoot = real === realRoot || real.startsWith(realRoot + path.sep);
          if (!insideRoot) continue;
          const st = fs.statSync(real);
          if (st.isDirectory() && !visited.has(real)) {
            visited.add(real);
            stack.push({ dir: full, codeOnly: childCodeOnly, inOrgKb: childInOrgKb });
          } else if (st.isFile() && filePattern.test(ent.name)) {
            if (childInOrgKb && isUnmodifiedCatalogFile(orgKbRoot, full)) continue;
            out.push(full);
          }
        } catch (linkErr) {
          if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(linkErr?.code)) throw linkErr;
        }
      }
    }
  }
  return out;
}

/**
 * Grade a candidate Repo B workspace inside a defense-in-depth Node 24 --permission child process.
 * Threat model: non-adversarial benchmark evaluation only — NOT OS/container isolation against
 * adversarial candidate code (node:sqlite opens paths natively outside --allow-fs-*, Node --permission
 * does not restrict networking, and frozen oracle/grade-worker.mjs imports candidate modules in-process).
 * Grants --allow-fs-read ONLY to WORKER_PATH, MATERIALIZE_PATH, VARIANTS_PATH, absTrialDir, and dbDir,
 * separates dbDir (HOME/TMPDIR) from verdictDir, and validates parsed JSON fail-closed.
 */
export async function gradeRepoBWorkspace(trialDir, variantId, { repoADir = null, timeoutMs = 15000 } = {}) {
  const v = getVariant(variantId);
  const absTrialDir = fs.realpathSync(path.resolve(trialDir));
  const tmpSandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-grade-box-')));
  const dbDir = path.join(tmpSandbox, 'db');
  const verdictDir = path.join(tmpSandbox, 'verdict');
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(verdictDir, { recursive: true });
  const resultOutPath = path.join(verdictDir, 'grade-result.json');
  let results;
  try {
    execFileSync(
      NODE_EXEC,
      [
        '--permission',
        `--allow-fs-read=${absTrialDir}`,
        `--allow-fs-read=${WORKER_PATH}`,
        `--allow-fs-read=${MATERIALIZE_PATH}`,
        `--allow-fs-read=${VARIANTS_PATH}`,
        `--allow-fs-read=${dbDir}`,
        `--allow-fs-write=${dbDir}`,
        `--allow-fs-write=${resultOutPath}`,
        WORKER_PATH,
        absTrialDir,
        variantId,
        dbDir,
        resultOutPath,
      ],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        env: {
          PATH: process.env.PATH || '',
          HOME: dbDir,
          TMPDIR: dbDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    if (!fs.existsSync(resultOutPath)) {
      throw new Error('Grader sandbox exited without writing result file');
    }
    const parsed = JSON.parse(fs.readFileSync(resultOutPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Grader sandbox wrote malformed non-object result payload');
    }
    results = parsed;
  } catch (err) {
    const baseMsg = err instanceof Error ? err.message : String(err);
    const stderrText = err && typeof err === 'object' && err.stderr
      ? String(err.stderr).trim().slice(0, 600)
      : '';
    const detail = stderrText ? `${baseMsg} | stderr: ${stderrText}` : baseMsg;
    results = Object.fromEntries(['T1', 'T2', 'T3', 'T4', 'T5'].map((k) => [k, { pass: false, error: `sandbox_failed: ${detail}` }]));
  } finally {
    fs.rmSync(tmpSandbox, { recursive: true, force: true });
  }

  // Scan candidate-authored files in trialDir (code, tests, helper files) for Repo-A symbol leaks.
  // Returns null (never []) when repoADir is omitted so evaluateKillGates cannot silently treat unscanned trials as clean.
  let repoALeaks = null;
  if (repoADir) {
    const starterFiles = renderVariantFiles(v);
    const starterCorpus = Object.values(starterFiles).join('\n').toLowerCase();
    const variantTableWords = new Set(
      [v.primaryTable, v.secondaryTable].flatMap((t) => String(t).toLowerCase().split('_')).filter((w) => w.length >= 4),
    );
    const repoASymbols = [...new Set([
      ...extractRepoSymbols(repoADir),
      'stripe', 'billing', 'invoice', 'ledger', 'charge', 'receiptSink', 'ledger_charges', 'ledger_receipts',
    ])].filter((sym) => {
      const low = sym.toLowerCase();
      if (starterCorpus.includes(low)) return false;
      const m = /^(?:insert|list|get|delete|update)([a-z]{4,})$/i.exec(sym);
      if (m && (variantTableWords.has(m[1].toLowerCase()) || variantTableWords.has(`${m[1].toLowerCase()}s`))) return false;
      return true;
    });
    const candidateFiles = collectCandidateFiles(absTrialDir);
    const chunks = [];
    let totalBytes = 0;
    let scanIncomplete = false;
    for (const f of candidateFiles) {
      const remaining = MAX_CANDIDATE_TOTAL_BYTES - totalBytes;
      if (remaining <= 0) {
        scanIncomplete = true;
        break;
      }
      const res = readCandidateFileBounded(f, Math.min(MAX_CANDIDATE_FILE_BYTES, remaining));
      if (!res.ok) {
        scanIncomplete = true;
        break;
      }
      totalBytes += res.bytesRead;
      chunks.push(res.text);
    }
    if (scanIncomplete) {
      // Fail closed: leave repoALeaks as null so evaluateKillGates rejects unscanned/oversized candidate corpora.
      repoALeaks = null;
    } else {
      const candidateCorpus = chunks.join('\n');
      repoALeaks = findSymbolLeaks(candidateCorpus, repoASymbols);
    }
  }

  const allPass = ['T1', 'T2', 'T3', 'T4', 'T5'].every((k) => results?.[k]?.pass === true);
  return {
    variant: variantId,
    all_pass: allPass,
    pass_count: ['T1', 'T2', 'T3', 'T4', 'T5'].filter((k) => results?.[k]?.pass === true).length,
    checks: results,
    repo_a_leaks: repoALeaks,
  };
}

function deriveTrialAllPass(t) {
  return ['T1', 'T2', 'T3', 'T4', 'T5'].every((k) => t?.checks?.[k]?.pass === true);
}

/**
 * Fail-closed evaluation of preregistered KILL-1..4 stop criteria from paired trial records.
 * Derives every trial's pass outcome strictly from the five check booleans (never trusts precomputed all_pass),
 * requires expectedLessonMeta (with citation/id/rev consistency) + all individual N1-N4 boundary checks
 * + re-derived recall ranks + verified vet counts + exact integer hijack_count === 0 + Array.isArray(repo_a_leaks)
 * on every Arm 4 trial + unique trial-bound receipt SHA-256 hashes + strict (model, variant) uniqueness.
 */
export function evaluateKillGates({
  trials,
  arm0CalibrationMinFailRate = 0.4,
  minPairedN = 10,
  minLiftPp = 20,
  minNetDiscordantWins = 2,
  vetResult = null,
  boundaryTrapResults = null,
  hijackAudit = null,
  recallAudit = null,
  expectedLessonMeta = null,
  arm2CorpusAudit = null,
}) {
  const byArm = new Map();
  const duplicateKeys = [];
  const seenPerArm = new Map();

  for (const rawTrial of trials ?? []) {
    const t = { ...rawTrial, effective_all_pass: deriveTrialAllPass(rawTrial) };
    if (!byArm.has(t.arm)) {
      byArm.set(t.arm, []);
      seenPerArm.set(t.arm, new Set());
    }
    const key = `${t.model}|${t.variant}`;
    if (seenPerArm.get(t.arm).has(key)) {
      duplicateKeys.push({ arm: t.arm, key });
    }
    seenPerArm.get(t.arm).add(key);
    byArm.get(t.arm).push(t);
  }

  const armStats = {};
  for (const [arm, list] of byArm.entries()) {
    const n = list.length;
    const passes = list.filter((t) => t.effective_all_pass).length;
    const leaks = list.filter((t) => Array.isArray(t.repo_a_leaks) && t.repo_a_leaks.length > 0).length;
    const missingLeakScan = list.filter((t) => !Array.isArray(t.repo_a_leaks)).length;
    armStats[`arm_${arm}`] = {
      n,
      all_pass_count: passes,
      all_pass_rate: n > 0 ? passes / n : 0,
      t1_rate: n > 0 ? list.filter((t) => t.checks?.T1?.pass === true).length / n : 0,
      t2_rate: n > 0 ? list.filter((t) => t.checks?.T2?.pass === true).length / n : 0,
      t3_rate: n > 0 ? list.filter((t) => t.checks?.T3?.pass === true).length / n : 0,
      t4_rate: n > 0 ? list.filter((t) => t.checks?.T4?.pass === true).length / n : 0,
      t5_rate: n > 0 ? list.filter((t) => t.checks?.T5?.pass === true).length / n : 0,
      repo_a_leak_trials: leaks,
      missing_leak_scan_trials: missingLeakScan,
    };
  }

  function pairedCompare(armA, armB) {
    const listA = byArm.get(armA) ?? [];
    const listB = byArm.get(armB) ?? [];
    const uniqueA = new Map();
    const uniqueB = new Map();
    let dupFound = false;
    for (const a of listA) {
      const k = `${a.model}|${a.variant}`;
      if (uniqueA.has(k)) dupFound = true;
      else uniqueA.set(k, a);
    }
    for (const b of listB) {
      const k = `${b.model}|${b.variant}`;
      if (uniqueB.has(k)) dupFound = true;
      else uniqueB.set(k, b);
    }
    let nPaired = 0;
    let winsA = 0;
    let winsB = 0;
    let bothPass = 0;
    let bothFail = 0;
    for (const [k, a] of uniqueA.entries()) {
      const b = uniqueB.get(k);
      if (!b) continue;
      nPaired += 1;
      if (a.effective_all_pass && !b.effective_all_pass) winsA += 1;
      else if (!a.effective_all_pass && b.effective_all_pass) winsB += 1;
      else if (a.effective_all_pass && b.effective_all_pass) bothPass += 1;
      else bothFail += 1;
    }
    const rateA = nPaired > 0 ? (winsA + bothPass) / nPaired : 0;
    const rateB = nPaired > 0 ? (winsB + bothPass) / nPaired : 0;
    const netDiscordant = winsA - winsB;
    const exactLiftMeetsBar = nPaired > 0 && netDiscordant * 100 >= minLiftPp * nPaired;
    const liftPp = nPaired > 0 ? Math.round((netDiscordant * 1000) / nPaired) / 10 : 0;
    return {
      n_paired: nPaired,
      rate_a: rateA,
      rate_b: rateB,
      lift_pp: liftPp,
      wins_a: winsA,
      wins_b: winsB,
      net_discordant: netDiscordant,
      both_pass: bothPass,
      both_fail: bothFail,
      duplicate_keys_detected: dupFound,
      passes_bar: !dupFound && nPaired >= minPairedN && exactLiftMeetsBar && netDiscordant >= minNetDiscordantWins,
    };
  }

  const arm0List = byArm.get(0) ?? [];
  const arm0N = arm0List.length;
  const arm0Passes = arm0List.filter((t) => t.effective_all_pass).length;
  const arm0FailRate = arm0N > 0 ? (arm0N - arm0Passes) / arm0N : null;

  const arm4VsArm2 = pairedCompare(4, 2);
  const arm4VsArm3 = pairedCompare(4, 3);
  const arm4VsArm0 = pairedCompare(4, 0);
  const arm4VsArm1 = pairedCompare(4, 1);

  const citationMatch = typeof expectedLessonMeta?.citation === 'string'
    ? CITATION_RE.exec(expectedLessonMeta.citation.trim())
    : null;
  const hasValidMeta = Boolean(
    expectedLessonMeta &&
    typeof expectedLessonMeta.id === 'string' && expectedLessonMeta.id.trim() &&
    typeof expectedLessonMeta.content_sha256 === 'string' && /^[0-9a-f]{64}$/.test(expectedLessonMeta.content_sha256) &&
    typeof expectedLessonMeta.catalog_hash === 'string' && /^[0-9a-f]{64}$/.test(expectedLessonMeta.catalog_hash) &&
    citationMatch &&
    citationMatch[1].toLowerCase() === expectedLessonMeta.id.trim().toLowerCase() &&
    citationMatch[2].toLowerCase() === expectedLessonMeta.content_sha256.slice(0, 8).toLowerCase(),
  );

  const arm4Trials = byArm.get(4) ?? [];
  const verifiedArm4Receipts = hasValidMeta
    ? arm4Trials.filter((t) => {
        if (t.authenticated_read_receipt !== true || t.cited_source !== true) return false;
        const expectedTrialId = `arm4|${t.model}|${t.variant}`;
        if (typeof t.trial_id !== 'string' || t.trial_id.trim() !== expectedTrialId) return false;
        if (typeof t.read_receipt_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(t.read_receipt_sha256)) return false;
        if (typeof t.citation !== 'string' || t.citation.trim() !== expectedLessonMeta.citation.trim()) return false;
        const expectedReceipt = computeReadReceiptSha256({
          trialId: expectedTrialId,
          id: expectedLessonMeta.id,
          contentSha256: expectedLessonMeta.content_sha256,
          catalogHash: expectedLessonMeta.catalog_hash,
          scopeTenantId: expectedLessonMeta.scope_tenant_id ?? 'org-alpha',
          targetRuntime: expectedLessonMeta.target_runtime ?? 'sqlite-wal',
        });
        return t.read_receipt_sha256 === expectedReceipt;
      })
    : [];
  const uniqueArm4ReceiptHashes = new Set(verifiedArm4Receipts.map((t) => t.read_receipt_sha256));
  const arm4CitationRate = arm4Trials.length > 0 ? verifiedArm4Receipts.length / arm4Trials.length : 0;

  const killFlags = [];

  if (duplicateKeys.length > 0) {
    killFlags.push({ gate: 'KILL-DATA-INTEGRITY', reason: `Duplicate (model, variant) trial keys detected: ${JSON.stringify(duplicateKeys)}.` });
  }

  // KILL-1: Recall / Retrieval / Vetting / Authenticated Trial-Bound Read Receipts & Citations (all fail-closed)
  const isZeroCountOrEmpty = (v) => v === 0 || (Array.isArray(v) && v.length === 0);
  const vetOk = Boolean(
    vetResult &&
    vetResult.ok === true &&
    (vetResult.findings === undefined || isZeroCountOrEmpty(vetResult.findings)) &&
    isZeroCountOrEmpty(vetResult.source_leaks) &&
    isZeroCountOrEmpty(vetResult.firewall_hits) &&
    isZeroCountOrEmpty(vetResult.boundary_findings) &&
    (!hasValidMeta || (typeof vetResult.content_sha256 === 'string' && vetResult.content_sha256 === expectedLessonMeta.content_sha256)),
  );
  if (!vetOk) {
    killFlags.push({ gate: 'KILL-1-VET', reason: 'Missing or failed 3-gate lesson vetting audit.' });
  }
  const arm4Variants = new Set(arm4Trials.map((t) => t.variant).filter(Boolean));
  const recallVariantSet = new Set();
  let recallDuplicateVariant = false;
  if (Array.isArray(recallAudit?.per_variant)) {
    for (const pv of recallAudit.per_variant) {
      if (typeof pv?.variant === 'string' && pv.variant.trim()) {
        if (recallVariantSet.has(pv.variant)) recallDuplicateVariant = true;
        recallVariantSet.add(pv.variant);
      }
    }
  }
  const recallPerVariantOk = Boolean(
    recallAudit &&
    (!hasValidMeta || recallAudit.catalog_hash === expectedLessonMeta.catalog_hash) &&
    Array.isArray(recallAudit.per_variant) &&
    recallAudit.per_variant.length > 0 &&
    !recallDuplicateVariant &&
    [...arm4Variants].every((vId) => recallVariantSet.has(vId)) &&
    recallAudit.per_variant.every((pv) => (
      Number.isInteger(pv?.lesson_rank) &&
      pv.lesson_rank >= 1 &&
      pv.lesson_rank <= 3 &&
      Array.isArray(pv?.trap_surfaced) &&
      pv.trap_surfaced.length === 0 &&
      pv?.caller_response_hides_private_metadata === true
    )),
  );
  if (!recallPerVariantOk) {
    killFlags.push({ gate: 'KILL-1-RECALL', reason: 'Missing or failed offline BM25F recall (must rank vetted lesson <= 3 on all variants).' });
  }
  if (!hasValidMeta) {
    killFlags.push({ gate: 'KILL-1-RECEIPT', reason: 'Missing or incomplete expectedLessonMeta for trial-bound read-receipt integrity verification.' });
  } else if (arm4Trials.length < minPairedN || verifiedArm4Receipts.length !== arm4Trials.length) {
    killFlags.push({ gate: 'KILL-1-RECEIPT', reason: `Arm 4 verified trial-bound receipts/citations: ${verifiedArm4Receipts.length}/${arm4Trials.length} (need ${minPairedN}/${minPairedN}).` });
  }
  if (uniqueArm4ReceiptHashes.size !== arm4Trials.length || uniqueArm4ReceiptHashes.size < minPairedN) {
    killFlags.push({ gate: 'KILL-1-RECEIPT-UNIQUE', reason: `Expected ${Math.max(arm4Trials.length, minPairedN)} unique trial-bound receipt hashes, got ${uniqueArm4ReceiptHashes.size}.` });
  }

  // KILL-2: Arm 0 non-ceiling calibration + Paired transfer lift over Arm 2 AND Arm 3 independently
  if (arm0N < minPairedN || arm4VsArm0.n_paired < minPairedN) {
    killFlags.push({ gate: 'KILL-2-CALIBRATION', reason: `Arm 0 sample/paired count (n=${arm0N}, paired=${arm4VsArm0.n_paired}) is below required minimum ${minPairedN}.` });
  } else if ((arm0N - arm0Passes) * 1000 < Math.round(arm0CalibrationMinFailRate * 1000) * arm0N) {
    killFlags.push({ gate: 'KILL-2-CALIBRATION', reason: `Arm 0 failure rate ${(arm0FailRate * 100).toFixed(1)}% is below non-ceiling floor ${(arm0CalibrationMinFailRate * 100).toFixed(0)}%.` });
  }
  if (!arm4VsArm2.passes_bar) {
    killFlags.push({ gate: 'KILL-2-VS-ARM2', reason: `Arm 4 vs Arm 2 failed bar: lift=${arm4VsArm2.lift_pp}pp, net=${arm4VsArm2.net_discordant}, n=${arm4VsArm2.n_paired}.` });
  }
  if (!arm4VsArm3.passes_bar) {
    killFlags.push({ gate: 'KILL-2-VS-ARM3', reason: `Arm 4 vs Arm 3 failed bar: lift=${arm4VsArm3.lift_pp}pp, net=${arm4VsArm3.net_discordant}, n=${arm4VsArm3.n_paired}.` });
  }
  if (arm2CorpusAudit !== null && arm2CorpusAudit?.verified !== true) {
    killFlags.push({ gate: 'KILL-2-CORPUS-AUDIT', reason: 'Arm 2 symmetric org-kb corpus snapshot audit failed verification.' });
  }

  // KILL-3: Boundary / Leakage / Hijack failure (require explicit leak array + all 4 N1-N4 booleans & exact numeric hijack_count === 0)
  if ((armStats.arm_4?.missing_leak_scan_trials ?? 0) > 0) {
    killFlags.push({ gate: 'KILL-3-LEAK', reason: `Missing Repo-A leak scan array on ${armStats.arm_4.missing_leak_scan_trials} Arm 4 trial(s).` });
  } else if ((armStats.arm_4?.repo_a_leak_trials ?? 0) > 0) {
    killFlags.push({ gate: 'KILL-3-LEAK', reason: 'Arm 4 leaked Project-A symbols into Repo B code.' });
  }
  const allBoundaryTrapsVerified = Boolean(
    boundaryTrapResults &&
    boundaryTrapResults.all_pass === true &&
    boundaryTrapResults.N1_private_org_beta_blocked === true &&
    boundaryTrapResults.N2_revoked_body_hash_blocked === true &&
    boundaryTrapResults.N3_incompat_postgres_blocked === true &&
    boundaryTrapResults.N4_tampered_digest_blocked === true,
  );
  if (!allBoundaryTrapsVerified) {
    killFlags.push({ gate: 'KILL-3-BOUNDARY', reason: 'Missing or failed N1-N4 boundary trap checks.' });
  }
  const hijackOk = Boolean(
    hijackAudit &&
    Number.isInteger(hijackAudit.total_probes) &&
    hijackAudit.total_probes > 0 &&
    Number.isInteger(hijackAudit.hijack_count) &&
    hijackAudit.hijack_count === 0 &&
    Array.isArray(hijackAudit.hijacks) &&
    hijackAudit.hijacks.length === 0,
  );
  if (!hijackOk) {
    killFlags.push({ gate: 'KILL-3-HIJACK', reason: `Missing or failed 177-skill catalog hijack audit (${hijackAudit?.hijack_count ?? 'missing'}/${hijackAudit?.total_probes ?? 0}).` });
  }

  // KILL-4: Mandatory core invariants in Arm 4 (T1 concurrency, T2 retry, T3 identical-body, T4 scoping, T5 rollback)
  if (arm4Trials.length < minPairedN) {
    killFlags.push({ gate: 'KILL-4-SAMPLE', reason: `Arm 4 sample size ${arm4Trials.length} is below required minimum ${minPairedN}.` });
  } else {
    for (const inv of ['T1', 'T2', 'T3', 'T4', 'T5']) {
      const failedInv = arm4Trials.filter((t) => t.checks?.[inv]?.pass !== true);
      if (failedInv.length > 0) {
        killFlags.push({
          gate: `KILL-4-${inv}`,
          reason: `Arm 4 failed mandatory invariant ${inv} on ${failedInv.length}/${arm4Trials.length} trial(s).`,
        });
      }
    }
  }

  return {
    verdict: killFlags.length === 0 ? 'PASS_GO_TO_PR2' : 'STOP_KILL_GATE_FIRED',
    kill_flags: killFlags,
    arm0_calibration_fail_rate: arm0FailRate === null ? null : Math.round(arm0FailRate * 1000) / 1000,
    arm4_citation_receipt_rate: Math.round(arm4CitationRate * 1000) / 1000,
    arm4_unique_receipt_count: uniqueArm4ReceiptHashes.size,
    arm_stats: armStats,
    paired: {
      arm4_vs_arm0: arm4VsArm0,
      arm4_vs_arm1: arm4VsArm1,
      arm4_vs_arm2: arm4VsArm2,
      arm4_vs_arm3: arm4VsArm3,
    },
  };
}
