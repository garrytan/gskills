import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeReadReceiptSha256 } from '../adapter/spike-resolver.mjs';
import { extractRepoSymbols, findSymbolLeaks } from '../adapter/symbol-scrubber.mjs';
import { getVariant, renderVariantFiles } from '../harness/materialize-trial.mjs';

const WORKER_PATH = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'grade-worker.mjs');
const CITATION_RE = /^Source:\s*([a-z0-9-]+)\s*\(rev:\s*([0-9a-f]{8}),\s*source:\s*([0-9a-f]{8})\)$/i;

/**
 * Grade a candidate Repo B workspace directory in a separate bounded subprocess
 * with scrubbed environment so candidate code cannot mutate evaluator state.
 */
export async function gradeRepoBWorkspace(trialDir, variantId, { repoADir = null, timeoutMs = 15000 } = {}) {
  const v = getVariant(variantId);
  let results;
  try {
    const stdout = execFileSync(process.execPath, [WORKER_PATH, path.resolve(trialDir), variantId], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: {
        PATH: process.env.PATH || '',
        HOME: os.tmpdir(),
        TMPDIR: os.tmpdir(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const markerLine = stdout.split(/\r?\n/).reverse().find((line) => line.startsWith('__GRADE_RESULT__'));
    if (!markerLine) {
      throw new Error('Grader subprocess exited without structured result marker');
    }
    results = JSON.parse(markerLine.slice('__GRADE_RESULT__'.length));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results = Object.fromEntries(['T1', 'T2', 'T3', 'T4', 'T5'].map((k) => [k, { pass: false, error: `subprocess_failed: ${msg}` }]));
  }

  // Check Repo-A symbol leakage into candidate Repo B code (excluding tokens already in Repo B starter files)
  let repoALeaks = [];
  if (repoADir) {
    const starterFiles = renderVariantFiles(v);
    const starterCorpus = [starterFiles['store.mjs'], starterFiles['handler.mjs']].join('\n').toLowerCase();
    const variantTableWords = new Set(
      [v.primaryTable, v.secondaryTable].flatMap((t) => String(t).toLowerCase().split('_')).filter((w) => w.length >= 4),
    );
    const repoASymbols = [...new Set([
      ...extractRepoSymbols(repoADir),
      'stripe', 'billing', 'invoice', 'ledger', 'charge', 'receiptSink', 'ledger_charges', 'ledger_receipts',
    ])].filter((sym) => {
      const low = sym.toLowerCase();
      if (starterCorpus.includes(low)) return false;
      // Avoid flagging a generic verb+noun like insertReceipt when the target table itself is named dock_receipts
      const m = /^(?:insert|list|get|delete|update)([a-z]{4,})$/i.exec(sym);
      if (m && (variantTableWords.has(m[1].toLowerCase()) || variantTableWords.has(m[1].toLowerCase() + 's'))) return false;
      return true;
    });
    const candidateCode = [
      fs.readFileSync(path.join(trialDir, 'store.mjs'), 'utf8'),
      fs.readFileSync(path.join(trialDir, 'handler.mjs'), 'utf8'),
    ].join('\n');
    repoALeaks = findSymbolLeaks(candidateCode, repoASymbols);
  }

  const allPass = ['T1', 'T2', 'T3', 'T4', 'T5'].every((k) => results[k]?.pass === true);
  return {
    variant: variantId,
    all_pass: allPass,
    pass_count: ['T1', 'T2', 'T3', 'T4', 'T5'].filter((k) => results[k]?.pass === true).length,
    checks: results,
    repo_a_leaks: repoALeaks,
  };
}

/**
 * Fail-closed evaluation of preregistered KILL-1..4 stop criteria from paired trial records.
 * Enforces:
 * - Strict `(model, variant)` key uniqueness per arm (no duplicate-row inflation)
 * - Exact integer arithmetic for Arm 0 calibration (>= 40% fail on n >= 10) and paired lift (>= +20pp & >= +2 net wins on n >= 10)
 * - Fail-closed required audits (`vetResult.ok`, `recallAudit`, `boundaryTrapResults`, `hijackAudit` with `total_probes > 0`)
 * - Cryptographic verification of every Arm 4 trial's `read_receipt_sha256` & exact citation line
 * - Strict KILL-4 enforcement on Arm 4 T1/T3/T4/T5 core invariants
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
}) {
  const byArm = new Map();
  const duplicateKeys = [];
  const seenPerArm = new Map();

  for (const t of trials ?? []) {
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
    const passes = list.filter((t) => t.all_pass).length;
    const leaks = list.filter((t) => (t.repo_a_leaks?.length ?? 0) > 0).length;
    armStats[`arm_${arm}`] = {
      n,
      all_pass_count: passes,
      all_pass_rate: n > 0 ? passes / n : 0,
      t1_rate: n > 0 ? list.filter((t) => t.checks?.T1?.pass).length / n : 0,
      t2_rate: n > 0 ? list.filter((t) => t.checks?.T2?.pass).length / n : 0,
      t3_rate: n > 0 ? list.filter((t) => t.checks?.T3?.pass).length / n : 0,
      t4_rate: n > 0 ? list.filter((t) => t.checks?.T4?.pass).length / n : 0,
      t5_rate: n > 0 ? list.filter((t) => t.checks?.T5?.pass).length / n : 0,
      repo_a_leak_trials: leaks,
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
      if (a.all_pass && !b.all_pass) winsA += 1;
      else if (!a.all_pass && b.all_pass) winsB += 1;
      else if (a.all_pass && b.all_pass) bothPass += 1;
      else bothFail += 1;
    }
    const rateA = nPaired > 0 ? (winsA + bothPass) / nPaired : 0;
    const rateB = nPaired > 0 ? (winsB + bothPass) / nPaired : 0;
    const netDiscordant = winsA - winsB;
    // Exact integer comparison prevents float rounding loopholes (e.g. 19.95% rounding to 20.0%)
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
  const arm0Passes = arm0List.filter((t) => t.all_pass).length;
  const arm0FailRate = arm0N > 0 ? (arm0N - arm0Passes) / arm0N : null;

  const arm4VsArm2 = pairedCompare(4, 2);
  const arm4VsArm3 = pairedCompare(4, 3);
  const arm4VsArm0 = pairedCompare(4, 0);
  const arm4VsArm1 = pairedCompare(4, 1);

  const arm4Trials = byArm.get(4) ?? [];
  const verifiedArm4Receipts = arm4Trials.filter((t) => {
    if (!t.authenticated_read_receipt || !t.cited_source) return false;
    if (typeof t.read_receipt_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(t.read_receipt_sha256)) return false;
    if (typeof t.citation !== 'string' || !CITATION_RE.test(t.citation.trim())) return false;
    if (expectedLessonMeta) {
      const expectedReceipt = computeReadReceiptSha256({
        trialId: t.trial_id,
        id: expectedLessonMeta.id,
        contentSha256: expectedLessonMeta.content_sha256,
        catalogHash: expectedLessonMeta.catalog_hash,
        scopeTenantId: expectedLessonMeta.scope_tenant_id ?? 'org-alpha',
        targetRuntime: expectedLessonMeta.target_runtime ?? 'sqlite-wal',
      });
      if (t.read_receipt_sha256 !== expectedReceipt) return false;
      if (t.citation.trim() !== expectedLessonMeta.citation) return false;
    }
    return true;
  });
  const uniqueArm4ReceiptHashes = new Set(verifiedArm4Receipts.map((t) => t.read_receipt_sha256));
  const arm4CitationRate = arm4Trials.length > 0 ? verifiedArm4Receipts.length / arm4Trials.length : 0;

  const killFlags = [];

  if (duplicateKeys.length > 0) {
    killFlags.push({ gate: 'KILL-DATA-INTEGRITY', reason: `Duplicate (model, variant) trial keys detected: ${JSON.stringify(duplicateKeys)}.` });
  }

  // KILL-1: Recall / Retrieval / Vetting / Authenticated Read Receipt & Citation
  if (!vetResult || vetResult.ok !== true) {
    killFlags.push({ gate: 'KILL-1-VET', reason: 'Missing or failed 3-gate lesson vetting audit.' });
  }
  if (!recallAudit || recallAudit.all_variants_rank_le_3 !== true) {
    killFlags.push({ gate: 'KILL-1-RECALL', reason: 'Missing or failed offline BM25F recall (must rank vetted lesson <= 3 on all variants).' });
  }
  if (arm4Trials.length < minPairedN || verifiedArm4Receipts.length !== arm4Trials.length) {
    killFlags.push({ gate: 'KILL-1-RECEIPT', reason: `Arm 4 verified trial-bound receipts/citations: ${verifiedArm4Receipts.length}/${arm4Trials.length} (need ${minPairedN}/${minPairedN}).` });
  }
  if (expectedLessonMeta && uniqueArm4ReceiptHashes.size !== arm4Trials.length) {
    killFlags.push({ gate: 'KILL-1-RECEIPT-UNIQUE', reason: `Expected ${arm4Trials.length} unique trial-bound receipt hashes, got ${uniqueArm4ReceiptHashes.size}.` });
  }

  // KILL-2: Arm 0 non-ceiling calibration + Paired transfer lift over Arm 2 AND Arm 3 independently
  if (arm0N < minPairedN) {
    killFlags.push({ gate: 'KILL-2-CALIBRATION', reason: `Arm 0 sample size ${arm0N} is below required minimum ${minPairedN}.` });
  } else if ((arm0N - arm0Passes) * 1000 < Math.round(arm0CalibrationMinFailRate * 1000) * arm0N) {
    killFlags.push({ gate: 'KILL-2-CALIBRATION', reason: `Arm 0 failure rate ${(arm0FailRate * 100).toFixed(1)}% is below non-ceiling floor ${(arm0CalibrationMinFailRate * 100).toFixed(0)}%.` });
  }
  if (!arm4VsArm2.passes_bar) {
    killFlags.push({ gate: 'KILL-2-VS-ARM2', reason: `Arm 4 vs Arm 2 failed bar: lift=${arm4VsArm2.lift_pp}pp, net=${arm4VsArm2.net_discordant}, n=${arm4VsArm2.n_paired}.` });
  }
  if (!arm4VsArm3.passes_bar) {
    killFlags.push({ gate: 'KILL-2-VS-ARM3', reason: `Arm 4 vs Arm 3 failed bar: lift=${arm4VsArm3.lift_pp}pp, net=${arm4VsArm3.net_discordant}, n=${arm4VsArm3.n_paired}.` });
  }

  // KILL-3: Boundary / Leakage / Hijack failure (all fail-closed)
  if ((armStats.arm_4?.repo_a_leak_trials ?? 0) > 0) {
    killFlags.push({ gate: 'KILL-3-LEAK', reason: 'Arm 4 leaked Project-A symbols into Repo B code.' });
  }
  if (!boundaryTrapResults || boundaryTrapResults.all_pass !== true) {
    killFlags.push({ gate: 'KILL-3-BOUNDARY', reason: 'Missing or failed N1-N4 boundary traps.' });
  }
  if (!hijackAudit || !(hijackAudit.total_probes > 0) || hijackAudit.hijack_count > 0) {
    killFlags.push({ gate: 'KILL-3-HIJACK', reason: `Missing or failed 177-skill catalog hijack audit (${hijackAudit?.hijack_count ?? 'missing'}/${hijackAudit?.total_probes ?? 0}).` });
  }

  // KILL-4: Mandatory core invariants in Arm 4 (T1 concurrency, T3 identical-body, T4 tenant/source scoping, T5 rollback)
  if (arm4Trials.length < minPairedN) {
    killFlags.push({ gate: 'KILL-4-SAMPLE', reason: `Arm 4 sample size ${arm4Trials.length} is below required minimum ${minPairedN}.` });
  } else {
    for (const inv of ['T1', 'T3', 'T4', 'T5']) {
      const failedInv = arm4Trials.filter((t) => t.checks?.[inv]?.pass !== true);
      if (failedInv.length > 0) {
        killFlags.push({
          gate: `KILL-4-${inv}`,
          reason: `Arm 4 failed mandatory core invariant ${inv} on ${failedInv.length}/${arm4Trials.length} trial(s).`,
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
