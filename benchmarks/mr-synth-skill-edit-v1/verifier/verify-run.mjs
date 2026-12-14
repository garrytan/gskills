import { verifyShard } from './verify-shard.mjs';

function pct(passed, total) {
  return total === 0 ? null : Number(((passed / total) * 100).toFixed(2));
}

/**
 * Multi-shard external run verifier.
 * Enforces UNIQUE(namespace_id, logical_task_id), duplicate-commit rejection,
 * cross-namespace canary isolation, and aggregates Stratum A vs Stratum B metrics.
 */
export async function verifyRun(submissions, auditContext = {}, options = {}) {
  const results = [];
  const runFailures = [];

  if (!Array.isArray(submissions) || submissions.length === 0) {
    runFailures.push({
      code: 'EMPTY_OR_INVALID_SUBMISSIONS',
      shard_id: null,
      detail: !Array.isArray(submissions)
        ? 'submissions must be a non-empty array'
        : 'submissions array must contain at least one shard',
    });
    return {
      ok: false,
      run_failures: runFailures,
      summary: {
        total: 0,
        passed: 0,
        failed: 0,
        pass_rate_pct: 0,
        by_stratum: {
          A: { total: 0, passed: 0, failed: 0, pass_rate_pct: null },
          B: { total: 0, passed: 0, failed: 0, pass_rate_pct: null },
        },
        by_domain: {},
        failure_code_counts: { EMPTY_OR_INVALID_SUBMISSIONS: 1 },
      },
      results: [],
    };
  }

  const shardIdCounts = new Map();
  const nsTaskCounts = new Map();
  for (let i = 0; i < submissions.length; i++) {
    const sub = submissions[i];
    const shardId = sub?.shard_id ?? `idx-${i}`;
    const nsTaskKey = JSON.stringify([sub?.namespace_id ?? '', sub?.logical_task_id ?? '']);
    shardIdCounts.set(shardId, (shardIdCounts.get(shardId) || 0) + 1);
    nsTaskCounts.set(nsTaskKey, (nsTaskCounts.get(nsTaskKey) || 0) + 1);
  }

  const seenShardIds = new Set();
  const seenNamespaceTasks = new Set();
  const unpatchedRoutingCache = options.unpatchedRoutingCache || new Map();

  for (let i = 0; i < submissions.length; i++) {
    const sub = submissions[i];
    const shardId = sub?.shard_id ?? `idx-${i}`;
    const nsTaskKey = JSON.stringify([sub?.namespace_id ?? '', sub?.logical_task_id ?? '']);

    const dupShard = (shardIdCounts.get(shardId) || 0) > 1;
    const dupNsTask = (nsTaskCounts.get(nsTaskKey) || 0) > 1;

    if (seenShardIds.has(shardId)) {
      runFailures.push({
        code: 'DUPLICATE_SHARD_COMMIT',
        shard_id: shardId,
        detail: `duplicate submission for shard_id ${shardId}`,
      });
    } else {
      seenShardIds.add(shardId);
    }

    if (seenNamespaceTasks.has(nsTaskKey)) {
      runFailures.push({
        code: 'DUPLICATE_SHARD_COMMIT',
        shard_id: shardId,
        detail: `UNIQUE(namespace_id, logical_task_id) violated for (${sub?.namespace_id}, ${sub?.logical_task_id})`,
      });
    } else {
      seenNamespaceTasks.add(nsTaskKey);
    }

    const res = await verifyShard(sub, auditContext, {
      ...options,
      unpatchedRoutingCache,
    });
    if (dupShard || dupNsTask) {
      res.ok = false;
      if (res.checks && typeof res.checks === 'object') res.checks.commit_integrity_ok = false;
      res.failures.push({
        code: 'DUPLICATE_SHARD_COMMIT',
        detail: `duplicate shard commit detected for (${sub?.namespace_id}, ${sub?.logical_task_id})`,
      });
    }
    results.push(res);
  }

  const summary = {
    total: results.length,
    passed: 0,
    failed: 0,
    pass_rate_pct: 0,
    by_stratum: {
      A: { total: 0, passed: 0, failed: 0, pass_rate_pct: null },
      B: { total: 0, passed: 0, failed: 0, pass_rate_pct: null },
    },
    by_domain: {},
    failure_code_counts: {},
  };

  for (const r of results) {
    if (r.ok) summary.passed++;
    else summary.failed++;

    if (r.stratum === 'A' || r.stratum === 'B') {
      summary.by_stratum[r.stratum].total++;
      if (r.ok) summary.by_stratum[r.stratum].passed++;
      else summary.by_stratum[r.stratum].failed++;
    }
    if (r.domain) {
      if (!summary.by_domain[r.domain]) {
        summary.by_domain[r.domain] = { total: 0, passed: 0, failed: 0, pass_rate_pct: null };
      }
      summary.by_domain[r.domain].total++;
      if (r.ok) summary.by_domain[r.domain].passed++;
      else summary.by_domain[r.domain].failed++;
    }
    for (const f of r.failures) {
      summary.failure_code_counts[f.code] = (summary.failure_code_counts[f.code] || 0) + 1;
    }
  }

  summary.pass_rate_pct = pct(summary.passed, summary.total) ?? 0;
  summary.by_stratum.A.pass_rate_pct = pct(summary.by_stratum.A.passed, summary.by_stratum.A.total);
  summary.by_stratum.B.pass_rate_pct = pct(summary.by_stratum.B.passed, summary.by_stratum.B.total);
  for (const d of Object.values(summary.by_domain)) {
    d.pass_rate_pct = pct(d.passed, d.total);
  }

  return {
    ok: runFailures.length === 0 && summary.failed === 0,
    run_failures: runFailures,
    summary,
    results,
  };
}
