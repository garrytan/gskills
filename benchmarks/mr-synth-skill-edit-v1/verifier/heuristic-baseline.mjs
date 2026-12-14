#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpusIndex } from '../corpus/loader.mjs';
import { solveSliceHeuristic } from './heuristic-solver.mjs';
import { verifyRun } from './verify-run.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BASELINE_RESULTS_PATH = join(HERE, 'baseline-results.json');

/** Run and measure the $0 deterministic heuristic baseline across slices 1, 5, 20, and 100. */
export async function measureDeterministicBaseline(slices = [1, 5, 20, 100]) {
  const corpusIndex = loadCorpusIndex();
  const unpatchedRoutingCache = new Map();
  const bySlice = {};

  for (const sliceSize of slices) {
    const solved = solveSliceHeuristic(sliceSize);
    const verified = await verifyRun(solved.submissions, solved.auditContext, {
      unpatchedRoutingCache,
    });
    bySlice[String(sliceSize)] = {
      slice_size: sliceSize,
      total: verified.summary.total,
      passed: verified.summary.passed,
      failed: verified.summary.failed,
      pass_rate_pct: verified.summary.pass_rate_pct,
      stratum_a: verified.summary.by_stratum.A,
      stratum_b: verified.summary.by_stratum.B,
      by_domain: verified.summary.by_domain,
      failure_code_counts: verified.summary.failure_code_counts,
    };
  }

  return {
    schema_version: '1.0.0',
    corpus_id: corpusIndex.corpus_id,
    reference_lock_sha256: corpusIndex.reference_lock_sha256,
    solver_id: 'deterministic-bm25f-template-heuristic-v1',
    external_llm_spend_usd: 0,
    slices: bySlice,
  };
}

async function main() {
  const writeFlag = process.argv.includes('--write');
  const results = await measureDeterministicBaseline([1, 5, 20, 100]);
  const json = JSON.stringify(results, null, 2) + '\n';
  if (writeFlag) {
    writeFileSync(DEFAULT_BASELINE_RESULTS_PATH, json, 'utf8');
  }
  process.stdout.write(json);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
