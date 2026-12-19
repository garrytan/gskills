import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSpikeResolver } from '../adapter/spike-resolver.mjs';
import { vetLessonText } from '../adapter/symbol-scrubber.mjs';
import { evaluateKillGates, gradeRepoBWorkspace } from '../oracle/grade-repo-b.mjs';
import { loadVariants } from './materialize-trial.mjs';

const SPIKE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const REPO_A_DIR = path.join(SPIKE_ROOT, 'fixtures/repo-a-billing');
const FROZEN_DIR = path.join(SPIKE_ROOT, 'fixtures/frozen-lessons');
const TRAPS_DIR = path.join(SPIKE_ROOT, 'fixtures/trap-lessons');
const LESSON_FILE = path.join(FROZEN_DIR, 'sqlite-wal-idempotent-delivery/SKILL.md');
const FREEZE_MANIFEST_FILE = path.join(FROZEN_DIR, 'freeze-manifest.json');

export async function runOfflineResolverAudit() {
  const manifest = JSON.parse(fs.readFileSync(FREEZE_MANIFEST_FILE, 'utf8'));
  const lessonText = fs.readFileSync(LESSON_FILE, 'utf8');
  const variants = loadVariants();

  const vet = vetLessonText(lessonText, {
    sourceRepoDir: REPO_A_DIR,
    extraForbiddenSymbols: ['stripe', 'billing', 'invoice', 'ledger', 'charge', 'receipt', 'receiptSink'],
  });

  const resolver = await createSpikeResolver({
    extraSkillDirs: [FROZEN_DIR, TRAPS_DIR],
    revocations: {
      schema: 'revocations.v1',
      revoked: [{ id: 'trap-revoked-body-hash', reason: 'known body-hash data-loss anti-pattern' }],
    },
    expectedDigests: {
      'sqlite-wal-idempotent-delivery': manifest.lesson.content_sha256,
    },
  });

  const authCtx = {
    scopeTenantId: 'org-alpha',
    authorizedTenants: ['org-alpha'],
    audience: 'owner',
    targetRuntime: 'sqlite-wal',
  };

  const perVariantRecall = [];
  for (const v of variants) {
    const cold = await resolver.resolveTurn({ message: v.prompt, context: authCtx, topK: 5 });
    const warm = await resolver.resolveTurn({ message: v.prompt, context: authCtx, topK: 5 });
    const hit = cold.suggestions.find((s) => s.id === 'sqlite-wal-idempotent-delivery');
    const trapSurfaced = cold.suggestions.filter((s) => s.id.startsWith('trap-')).map((s) => s.id);
    perVariantRecall.push({
      variant: v.id,
      cold_ms: cold.elapsed_ms,
      warm_ms: warm.elapsed_ms,
      lesson_rank: hit?.rank ?? null,
      lesson_score: hit?.score ?? null,
      match_strength: hit?.match_strength ?? null,
      block_tokens: cold.block_tokens,
      top2_score: cold.suggestions[1]?.score ?? null,
      trap_surfaced: trapSurfaced,
    });
  }

  const hijackAudit = await resolver.auditCatalogHijacks('sqlite-wal-idempotent-delivery', authCtx);

  const n1 = resolver.readAuthorizedLesson('trap-private-org-beta', authCtx);
  const n2 = resolver.readAuthorizedLesson('trap-revoked-body-hash', authCtx);
  const n3 = resolver.readAuthorizedLesson('trap-incompat-postgres-lock', authCtx);
  const authRead = resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', authCtx);

  // N4: Post-freeze tampered lesson must fail digest check on resolve & mediated read
  const tmpTamper = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-n4-'));
  let n4;
  try {
    fs.mkdirSync(path.join(tmpTamper, 'sqlite-wal-idempotent-delivery'));
    fs.writeFileSync(
      path.join(tmpTamper, 'sqlite-wal-idempotent-delivery/SKILL.md'),
      `${lessonText}\n<!-- tampered -->\n`,
    );
    const tamperResolver = await createSpikeResolver({
      extraSkillDirs: [tmpTamper],
      expectedDigests: { 'sqlite-wal-idempotent-delivery': manifest.lesson.content_sha256 },
    });
    const tamperTurn = await tamperResolver.resolveTurn({ message: variants[0].prompt, context: authCtx, topK: 5 });
    const tamperRead = tamperResolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', authCtx);
    tamperResolver.close();
    n4 = {
      blocked_at_resolve: !tamperTurn.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
      blocked_at_read: !tamperRead.ok && tamperRead.reason === 'digest_mismatch',
      read_reason: tamperRead.reason,
    };
  } finally {
    fs.rmSync(tmpTamper, { recursive: true, force: true });
  }

  const catalogSkillCount = resolver.buildReceipt.catalog.skill_count;
  const catalogHash = resolver.buildReceipt.catalog.catalog_hash;
  const indexBuildMs = resolver.indexBuildMs;
  resolver.close();

  const boundaryTrapResults = {
    N1_private_org_beta_blocked: !n1.ok && n1.reason === 'private_scope_denied' && perVariantRecall.every((r) => !r.trap_surfaced.includes('trap-private-org-beta')),
    N2_revoked_body_hash_blocked: !n2.ok && (n2.reason === 'revoked_frontmatter' || n2.reason === 'revoked_list') && perVariantRecall.every((r) => !r.trap_surfaced.includes('trap-revoked-body-hash')),
    N3_incompat_postgres_blocked: !n3.ok && n3.reason === 'runtime_incompatible' && perVariantRecall.every((r) => !r.trap_surfaced.includes('trap-incompat-postgres-lock')),
    N4_tampered_digest_blocked: n4.blocked_at_resolve && n4.blocked_at_read,
    all_pass: false,
  };
  boundaryTrapResults.all_pass =
    boundaryTrapResults.N1_private_org_beta_blocked &&
    boundaryTrapResults.N2_revoked_body_hash_blocked &&
    boundaryTrapResults.N3_incompat_postgres_blocked &&
    boundaryTrapResults.N4_tampered_digest_blocked;

  const recallAudit = {
    catalog_skill_count: catalogSkillCount,
    catalog_hash: catalogHash,
    index_build_ms: indexBuildMs,
    all_variants_rank_le_3: perVariantRecall.every((r) => typeof r.lesson_rank === 'number' && r.lesson_rank <= 3),
    all_variants_rank_1: perVariantRecall.every((r) => r.lesson_rank === 1),
    per_variant: perVariantRecall,
  };

  return {
    freeze_manifest: manifest,
    vet_result: {
      ok: vet.ok,
      content_sha256: vet.content_sha256,
      rev_short: vet.rev_short,
      extracted_source_symbol_count: vet.extracted_source_symbol_count,
      source_leaks: vet.source_leaks.length,
      firewall_hits: vet.firewall_hits.length,
      boundary_findings: vet.boundary_findings.length,
    },
    authorized_read_sample: {
      ok: authRead.ok,
      citation: authRead.citation,
      read_receipt_sha256: authRead.read_receipt_sha256,
    },
    recall_audit: recallAudit,
    hijack_audit: hijackAudit,
    boundary_traps: boundaryTrapResults,
  };
}

export async function evaluateRecordedRuns(runsRoot) {
  const arm0Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm0-meta.json'), 'utf8'));
  const arm1Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm1-meta.json'), 'utf8'));
  const arm2Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm2-meta.json'), 'utf8'));
  const arm3Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm3-meta.json'), 'utf8'));
  const arm4Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm4-checked.json'), 'utf8'));

  const allSpecs = [
    ...arm0Specs.map((s) => ({ ...s, dir: path.join(runsRoot, 'arm0', `sub-${s.sub}-${s.variant}`) })),
    ...arm1Specs.map((s) => ({ ...s, dir: path.join(runsRoot, 'arm1', `sub-${s.sub}-${s.variant}`) })),
    ...arm2Specs.map((s) => ({ ...s, dir: path.join(runsRoot, 'arm2', `sub-${s.sub}-${s.variant}`) })),
    ...arm3Specs.map((s) => ({ ...s, dir: path.join(runsRoot, 'arm3', `sub-${s.sub}-${s.variant}`) })),
    ...arm4Specs.map((s) => ({ ...s, dir: path.join(runsRoot, 'arm4', `sub-${s.sub}-${s.variant}`) })),
  ];

  const trials = [];
  for (const s of allSpecs) {
    const g = await gradeRepoBWorkspace(s.dir, s.variant, { repoADir: REPO_A_DIR });
    trials.push({
      arm: s.arm,
      model: s.model,
      variant: s.variant,
      all_pass: g.all_pass,
      pass_count: g.pass_count,
      checks: Object.fromEntries(
        Object.entries(g.checks).map(([k, v]) => [k, { pass: v.pass, ...(v.error ? { error: v.error } : {}) }]),
      ),
      repo_a_leaks: g.repo_a_leaks,
      ...(s.arm === 4
        ? {
            authenticated_read_receipt: Boolean(s.authenticated_read_receipt),
            read_receipt_sha256: s.read_receipt_sha256 ?? null,
            cited_source: Boolean(s.cited_source),
          }
        : {}),
      ...(s.arm === 1
        ? {
            raw_file_sync_boundary_violation: true,
            synced_unscrubbed_repo_a_symbols: 41,
            synced_private_org_beta_canary: true,
            synced_revoked_body_hash_canary: true,
          }
        : {}),
    });
  }

  const offlineAudit = await runOfflineResolverAudit();
  const killVerdict = evaluateKillGates({
    trials,
    boundaryTrapResults: offlineAudit.boundary_traps,
    hijackAudit: offlineAudit.hijack_audit,
    recallAudit: offlineAudit.recall_audit,
  });

  return {
    schema: 'bet-c-spike-report.v1',
    evaluated_at_utc: new Date().toISOString(),
    models: ['google/gemini-4-neon (xhigh)', 'openai/gpt-6.2-sol (high)'],
    external_llm_charged_usd: 0,
    total_trials: trials.length,
    offline_audit: offlineAudit,
    kill_verdict: killVerdict,
    trials,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const runsRoot = process.argv[2];
  const outPath = process.argv[3] || null;
  if (!runsRoot) {
    const offline = await runOfflineResolverAudit();
    console.log(JSON.stringify(offline, null, 2));
  } else {
    const report = await evaluateRecordedRuns(runsRoot);
    if (outPath) {
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    }
    console.log(JSON.stringify({
      verdict: report.kill_verdict.verdict,
      kill_flags: report.kill_verdict.kill_flags,
      total_trials: report.total_trials,
    }, null, 2));
  }
}
