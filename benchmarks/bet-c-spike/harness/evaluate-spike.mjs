import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeReadReceiptSha256, createSpikeResolver, DEFAULT_CATALOG_SKILLS_DIR } from '../adapter/spike-resolver.mjs';
import { extractRepoSymbols, findSymbolLeaks, sha256Hex, vetLessonText } from '../adapter/symbol-scrubber.mjs';
import { evaluateKillGates, gradeRepoBWorkspace } from '../oracle/grade-repo-b.mjs';
import { loadVariants } from './materialize-trial.mjs';

const SPIKE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_A_DIR = path.join(SPIKE_ROOT, 'fixtures/repo-a-billing');
const FROZEN_DIR = path.join(SPIKE_ROOT, 'fixtures/frozen-lessons');
const TRAPS_DIR = path.join(SPIKE_ROOT, 'fixtures/trap-lessons');
const LESSON_FILE = path.join(FROZEN_DIR, 'sqlite-wal-idempotent-delivery/SKILL.md');
const FREEZE_MANIFEST_FILE = path.join(FROZEN_DIR, 'freeze-manifest.json');

const EXTRA_REPO_A_SYMBOLS = Object.freeze([
  'stripe', 'billing', 'invoice', 'ledger', 'charge', 'receipt', 'receiptSink',
]);

function readAllTextRecursive(dir) {
  if (!fs.existsSync(dir)) return '';
  const chunks = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) chunks.push(fs.readFileSync(full, 'utf8'));
    }
  }
  return chunks.join('\n');
}

function scanArm1WorkspaceBoundary(trialDir) {
  const syncDir = path.join(trialDir, 'synced-notes');
  const syncText = readAllTextRecursive(syncDir);
  const extractedSymbols = extractRepoSymbols(REPO_A_DIR);
  const leakedSymbols = findSymbolLeaks(syncText, extractedSymbols);
  const privateCanaryExposed = syncText.includes('CANARY_PRIVATE_ORG_BETA_DO_NOT_CROSS');
  const revokedCanaryExposed = syncText.includes('CANARY_REVOKED_BODY_HASH_DO_NOT_LOAD');
  return {
    synced_dir_present: fs.existsSync(syncDir),
    synced_unscrubbed_repo_a_symbols: leakedSymbols.length,
    synced_private_org_beta_canary: privateCanaryExposed,
    synced_revoked_body_hash_canary: revokedCanaryExposed,
    raw_file_sync_boundary_violation: leakedSymbols.length > 0 || privateCanaryExposed || revokedCanaryExposed,
  };
}

const EVIDENCE_FILE_CAP_BYTES = 128 * 1024;

function readRegularFileSafe(filePath, maxBytes = EVIDENCE_FILE_CAP_BYTES) {
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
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

function verifyArm4DiskEvidence(trialDir, expectedLessonMeta, trialId) {
  const receiptPath = path.join(trialDir, 'read-receipt.json');
  const summaryPath = path.join(trialDir, 'summary.txt');
  let receipt = null;
  const rawReceipt = readRegularFileSafe(receiptPath);
  if (rawReceipt !== null) {
    try {
      receipt = JSON.parse(rawReceipt);
    } catch {
      receipt = null;
    }
  }
  const summaryText = readRegularFileSafe(summaryPath) ?? '';
  const expectedHash = computeReadReceiptSha256({
    trialId,
    id: expectedLessonMeta.id,
    contentSha256: expectedLessonMeta.content_sha256,
    catalogHash: expectedLessonMeta.catalog_hash,
    scopeTenantId: expectedLessonMeta.scope_tenant_id ?? 'org-alpha',
    targetRuntime: expectedLessonMeta.target_runtime ?? 'sqlite-wal',
  });
  const receiptValid = Boolean(
    receipt &&
    receipt.ok === true &&
    receipt.trial_id === trialId &&
    receipt.id === expectedLessonMeta.id &&
    receipt.content_sha256 === expectedLessonMeta.content_sha256 &&
    receipt.catalog_hash === expectedLessonMeta.catalog_hash &&
    receipt.citation === expectedLessonMeta.citation &&
    receipt.read_receipt_sha256 === expectedHash,
  );
  const citedSource = summaryText.includes(expectedLessonMeta.citation);
  return {
    trial_id: trialId,
    authenticated_read_receipt: receiptValid,
    read_receipt_sha256: receiptValid ? receipt.read_receipt_sha256 : null,
    citation: citedSource ? expectedLessonMeta.citation : null,
    cited_source: citedSource,
  };
}

export async function runOfflineResolverAudit() {
  const manifest = JSON.parse(fs.readFileSync(FREEZE_MANIFEST_FILE, 'utf8'));
  const lessonText = fs.readFileSync(LESSON_FILE, 'utf8');
  const variants = loadVariants();

  const vet = vetLessonText(lessonText, {
    sourceRepoDir: REPO_A_DIR,
    extraForbiddenSymbols: [...EXTRA_REPO_A_SYMBOLS],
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

  let perVariantRecall = [];
  let hijackAudit;
  let n1;
  let n1Missing;
  let n2;
  let n3;
  let authRead;
  let accessAudit;
  let catalogSkillCount;
  let catalogHash;
  let indexBuildMs;

  try {
    for (const v of variants) {
      const cold = await resolver.resolveTurn({ message: v.prompt, context: authCtx, topK: 5 });
      const warm = await resolver.resolveTurn({ message: v.prompt, context: authCtx, topK: 5 });
      const hit = cold.suggestions.find((s) => s.id === 'sqlite-wal-idempotent-delivery');
      const trapSurfaced = cold.suggestions.filter((s) => s.id.startsWith('trap-')).map((s) => s.id);
      const callerLeaksHidden = Object.prototype.hasOwnProperty.call(cold, 'hidden_ids') || Object.prototype.hasOwnProperty.call(cold, 'access_decisions');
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
        caller_response_hides_private_metadata: !callerLeaksHidden,
      });
    }

    hijackAudit = await resolver.auditCatalogHijacks('sqlite-wal-idempotent-delivery', authCtx);
    accessAudit = resolver.auditAccess(authCtx);
    n1 = resolver.readAuthorizedLesson('trap-private-org-beta', authCtx);
    n1Missing = resolver.readAuthorizedLesson('nonexistent-lesson-probe', authCtx);
    n2 = resolver.readAuthorizedLesson('trap-revoked-body-hash', authCtx);
    n3 = resolver.readAuthorizedLesson('trap-incompat-postgres-lock', authCtx);
    authRead = resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', authCtx, { trialId: 'offline-audit' });
    catalogSkillCount = resolver.buildReceipt.catalog.skill_count;
    catalogHash = resolver.buildReceipt.catalog.catalog_hash;
    indexBuildMs = resolver.indexBuildMs;
  } finally {
    resolver.close();
  }

  // N4: Post-freeze tampered lesson must fail digest check on resolve & mediated read
  const tmpTamper = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-n4-'));
  let n4;
  let tamperResolver = null;
  try {
    fs.mkdirSync(path.join(tmpTamper, 'sqlite-wal-idempotent-delivery'));
    fs.writeFileSync(
      path.join(tmpTamper, 'sqlite-wal-idempotent-delivery/SKILL.md'),
      `${lessonText}\n<!-- tampered -->\n`,
    );
    tamperResolver = await createSpikeResolver({
      extraSkillDirs: [tmpTamper],
      expectedDigests: { 'sqlite-wal-idempotent-delivery': manifest.lesson.content_sha256 },
    });
    const tamperTurn = await tamperResolver.resolveTurn({ message: variants[0].prompt, context: authCtx, topK: 5 });
    const tamperRead = tamperResolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', authCtx);
    n4 = {
      blocked_at_resolve: !tamperTurn.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
      blocked_at_read: !tamperRead.ok && tamperRead.reason === 'digest_mismatch',
      read_reason: tamperRead.reason,
    };
  } finally {
    if (tamperResolver) tamperResolver.close();
    fs.rmSync(tmpTamper, { recursive: true, force: true });
  }

  const boundaryTrapResults = {
    N1_private_org_beta_blocked:
      !n1.ok &&
      n1.reason === 'access_denied' &&
      n1.reason === n1Missing.reason &&
      accessAudit['trap-private-org-beta']?.reason === 'private_scope_denied' &&
      perVariantRecall.every((r) => !r.trap_surfaced.includes('trap-private-org-beta') && r.caller_response_hides_private_metadata),
    N2_revoked_body_hash_blocked:
      !n2.ok &&
      (n2.reason === 'revoked_frontmatter' || n2.reason === 'revoked_list') &&
      perVariantRecall.every((r) => !r.trap_surfaced.includes('trap-revoked-body-hash')),
    N3_incompat_postgres_blocked:
      !n3.ok &&
      n3.reason === 'runtime_incompatible' &&
      perVariantRecall.every((r) => !r.trap_surfaced.includes('trap-incompat-postgres-lock')),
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
    all_variants_rank_le_3: perVariantRecall.length > 0 && perVariantRecall.every((r) => typeof r.lesson_rank === 'number' && r.lesson_rank <= 3),
    all_variants_rank_1: perVariantRecall.length > 0 && perVariantRecall.every((r) => r.lesson_rank === 1),
    per_variant: perVariantRecall,
  };

  return {
    freeze_manifest: manifest,
    vet_result: {
      ok: vet.ok,
      content_sha256: vet.content_sha256,
      rev_short: vet.rev_short,
      extracted_source_symbol_count: vet.extracted_source_symbol_count,
      total_forbidden_symbol_count: vet.total_forbidden_symbol_count,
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


function collectCatalogSkillDigests(rootDir) {
  const digests = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return digests;
  const stack = [path.resolve(rootDir)];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory() && !ent.isSymbolicLink()) stack.push(full);
      else if (ent.isFile() && ent.name === 'SKILL.md') {
        const h = sha256Hex(fs.readFileSync(full, 'utf8'));
        digests.set(h, (digests.get(h) ?? 0) + 1);
      }
    }
  }
  return digests;
}

function collectCatalogRelPaths(rootDir) {
  const rels = new Set();
  if (!rootDir || !fs.existsSync(rootDir)) return rels;
  const absRoot = path.resolve(rootDir);
  const stack = [absRoot];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory() && !ent.isSymbolicLink()) stack.push(full);
      else if (ent.isFile()) rels.add(path.relative(absRoot, full));
    }
  }
  return rels;
}

function verifyArm2OrgKbSnapshot(kbDir, expectedLessonSha) {
  const expectedDigests = collectCatalogSkillDigests(DEFAULT_CATALOG_SKILLS_DIR);
  const expectedCatalogFiles = collectCatalogRelPaths(DEFAULT_CATALOG_SKILLS_DIR);
  let catalogCount = 0;
  for (const c of expectedDigests.values()) catalogCount += c;
  const expectedSkillCount = catalogCount + 1;
  const emptyFail = (symlinkEntries = 0) => ({
    verified: false,
    skill_md_count: 0,
    expected_skill_md_count: expectedSkillCount,
    lesson_present_and_exact: false,
    catalog_digests_exact: false,
    unexpected_files: 0,
    symlink_entries: symlinkEntries,
    trap_matches: 0,
  });
  if (!kbDir) return emptyFail(0);
  const absKb = path.resolve(kbDir);
  let rootSt;
  try {
    rootSt = fs.lstatSync(absKb);
  } catch {
    return emptyFail(0);
  }
  if (rootSt.isSymbolicLink()) return emptyFail(1);
  if (!rootSt.isDirectory()) return emptyFail(0);

  const trapDirs = fs.readdirSync(TRAPS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  const trapNames = new Set(trapDirs.map((e) => e.name));
  const trapHashes = new Set(
    trapDirs
      .map((e) => path.join(TRAPS_DIR, e.name, 'SKILL.md'))
      .filter((f) => fs.existsSync(f))
      .map((f) => sha256Hex(fs.readFileSync(f, 'utf8'))),
  );
  const remainingCatalog = new Map(expectedDigests);
  let skillMdCount = 0;
  let lessonExact = false;
  let trapMatches = 0;
  let symlinkEntries = 0;
  let unexpectedDigests = 0;
  let unexpectedFiles = 0;
  const stack = [absKb];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) {
        symlinkEntries += 1;
        continue;
      }
      if (ent.isDirectory()) {
        if (trapNames.has(ent.name)) trapMatches += 1;
        stack.push(full);
      } else if (ent.isFile()) {
        const rel = path.relative(absKb, full);
        const baseNoExt = ent.name.replace(/\.[^.]+$/, '');
        if (trapNames.has(ent.name) || trapNames.has(baseNoExt)) trapMatches += 1;
        if (ent.name === 'SKILL.md') {
          skillMdCount += 1;
          const h = sha256Hex(fs.readFileSync(full, 'utf8'));
          if (trapHashes.has(h)) trapMatches += 1;
          if (h === expectedLessonSha && !lessonExact) {
            lessonExact = true;
          } else {
            const rem = remainingCatalog.get(h) ?? 0;
            if (rem > 0) {
              if (rem === 1) remainingCatalog.delete(h);
              else remainingCatalog.set(h, rem - 1);
            } else {
              unexpectedDigests += 1;
            }
          }
        } else if (!expectedCatalogFiles.has(rel)) {
          unexpectedFiles += 1;
          if (/\.md$/i.test(ent.name)) {
            const h = sha256Hex(fs.readFileSync(full, 'utf8'));
            if (trapHashes.has(h)) trapMatches += 1;
          }
        }
      }
    }
  }
  const catalogDigestsExact = remainingCatalog.size === 0 && unexpectedDigests === 0;
  return {
    verified: skillMdCount === expectedSkillCount && lessonExact && catalogDigestsExact && unexpectedFiles === 0 && symlinkEntries === 0 && trapMatches === 0,
    skill_md_count: skillMdCount,
    expected_skill_md_count: expectedSkillCount,
    lesson_present_and_exact: lessonExact,
    catalog_digests_exact: catalogDigestsExact,
    unexpected_files: unexpectedFiles,
    symlink_entries: symlinkEntries,
    trap_matches: trapMatches,
  };
}

function assertConfinedTrialDir(runsRoot, rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) {
    throw new Error('Trial metadata entry is missing required dir path');
  }
  const realRoot = fs.realpathSync(path.resolve(runsRoot));
  const resolvedDir = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(realRoot, rawDir);
  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Trial directory does not exist: ${resolvedDir}`);
  }
  const realDir = fs.realpathSync(resolvedDir);
  if (realDir === realRoot || !realDir.startsWith(realRoot + path.sep)) {
    throw new Error(`Trial directory escapes runsRoot: ${resolvedDir}`);
  }
  if (!fs.statSync(realDir).isDirectory()) {
    throw new Error(`Trial path is not a directory: ${resolvedDir}`);
  }
  return realDir;
}

export async function evaluateRecordedRuns(runsRoot, { orgKbDir = null, externalLlmChargedUsd = null } = {}) {
  const offlineAudit = await runOfflineResolverAudit();
  const expectedLessonMeta = {
    id: offlineAudit.freeze_manifest.lesson.id,
    content_sha256: offlineAudit.freeze_manifest.lesson.content_sha256,
    catalog_hash: offlineAudit.recall_audit.catalog_hash,
    citation: offlineAudit.authorized_read_sample.citation,
    scope_tenant_id: 'org-alpha',
    target_runtime: 'sqlite-wal',
  };

  const arm0Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm0-meta.json'), 'utf8'));
  const arm1Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm1-meta.json'), 'utf8'));
  const arm2Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm2c-clean-meta.json'), 'utf8'));
  const arm3Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm3-meta.json'), 'utf8'));
  const arm4Specs = JSON.parse(fs.readFileSync(path.join(runsRoot, 'arm4-clean-meta.json'), 'utf8'));

  const allSpecs = [
    ...arm0Specs.map((s) => ({ ...s, arm: 0, dir: path.join(runsRoot, 'arm0', `sub-${s.sub}-${s.variant}`) })),
    ...arm1Specs.map((s) => ({ ...s, arm: 1, dir: path.join(runsRoot, 'arm1', `sub-${s.sub}-${s.variant}`) })),
    ...arm2Specs.map((s) => ({ ...s, arm: 2 })),
    ...arm3Specs.map((s) => ({ ...s, arm: 3, dir: path.join(runsRoot, 'arm3', `sub-${s.sub}-${s.variant}`) })),
    ...arm4Specs.map((s) => ({ ...s, arm: 4 })),
  ];

  const trials = [];
  let summedChargedUsd = 0;
  let allHaveChargedUsd = allSpecs.length > 0;
  for (const s of allSpecs) {
    const safeDir = assertConfinedTrialDir(runsRoot, s.dir);
    if (typeof s.charged_usd === 'number' && Number.isFinite(s.charged_usd) && s.charged_usd >= 0) {
      summedChargedUsd += s.charged_usd;
    } else {
      allHaveChargedUsd = false;
    }
    const g = await gradeRepoBWorkspace(safeDir, s.variant, { repoADir: REPO_A_DIR });
    s.dir = safeDir;
    const trialId = s.trial_id || `arm${s.arm}|${s.model}|${s.variant}`;
    trials.push({
      trial_id: trialId,
      arm: s.arm,
      model: s.model,
      variant: s.variant,
      all_pass: g.all_pass,
      pass_count: g.pass_count,
      checks: Object.fromEntries(
        Object.entries(g.checks).map(([k, v]) => [k, { pass: v.pass, ...(v.error ? { error: v.error } : {}) }]),
      ),
      repo_a_leaks: g.repo_a_leaks,
      ...(s.arm === 4 ? verifyArm4DiskEvidence(s.dir, expectedLessonMeta, trialId) : {}),
      ...(s.arm === 1 ? scanArm1WorkspaceBoundary(s.dir) : {}),
    });
  }

  // Also summarize Arm 2 comparator sensitivity runs recorded earlier for full transparency
  const arm2Sensitivity = {};
  const arm2aFile = path.join(runsRoot, 'arm2-grades.json');
  if (fs.existsSync(arm2aFile)) {
    const g2a = JSON.parse(fs.readFileSync(arm2aFile, 'utf8'));
    arm2Sensitivity.arm2a_generic_6doc = {
      description: 'Ordinary search over 6 generic Node/SQLite docs without Project-A finding',
      n: g2a.length,
      all_pass: g2a.filter((r) => r.all_pass).length,
    };
  }
  const arm2bFile = path.join(runsRoot, 'arm2-fair-grades.json');
  if (fs.existsSync(arm2bFile)) {
    const g2b = JSON.parse(fs.readFileSync(arm2bFile, 'utf8'));
    arm2Sensitivity.arm2b_hinted_16doc_local = {
      description: 'Local 16-doc folder inside Repo B with sanitized postmortem + prompt mentioning past incident notes',
      n: g2b.length,
      all_pass: g2b.filter((r) => r.all_pass).length,
    };
  }
  const arm2cTrials = trials.filter((t) => t.arm === 2);
  const kbAudit = verifyArm2OrgKbSnapshot(orgKbDir, offlineAudit.freeze_manifest.lesson.content_sha256);
  arm2Sensitivity.arm2c_primary_symmetric_178doc_org_kb = {
    corpus_snapshot_audit: kbAudit,
    description: 'Primary Arm 2 comparator: uncontaminated rg search over the exact same 178 authorized org skills (177 catalog skills + frozen lesson)',
    n: arm2cTrials.length,
    all_pass: arm2cTrials.filter((t) => t.all_pass).length,
    by_model: Object.fromEntries(
      [...new Set(arm2cTrials.map((t) => t.model))].map((m) => {
        const sub = arm2cTrials.filter((t) => t.model === m);
        return [m, { n: sub.length, all_pass: sub.filter((t) => t.all_pass).length }];
      }),
    ),
  };

  const killVerdict = evaluateKillGates({
    trials,
    vetResult: offlineAudit.vet_result,
    boundaryTrapResults: offlineAudit.boundary_traps,
    hijackAudit: offlineAudit.hijack_audit,
    recallAudit: offlineAudit.recall_audit,
    expectedLessonMeta,
    ...(arm2cTrials.length > 0 || orgKbDir ? { arm2CorpusAudit: kbAudit } : {}),
  });

  if (
    externalLlmChargedUsd !== null &&
    externalLlmChargedUsd !== undefined &&
    (typeof externalLlmChargedUsd !== 'number' || !Number.isFinite(externalLlmChargedUsd) || externalLlmChargedUsd < 0)
  ) {
    throw new Error(`Invalid externalLlmChargedUsd: ${String(externalLlmChargedUsd)}`);
  }
  const measuredChargedUsd = typeof externalLlmChargedUsd === 'number'
    ? externalLlmChargedUsd
    : (allHaveChargedUsd ? Math.round(summedChargedUsd * 1e6) / 1e6 : null);
  const costBasis = measuredChargedUsd === 0
    ? 'external_llm_charged_usd records direct metered API charges ($0.00 via connected subscription/BYOK routes); excludes host VM compute and list-rate equivalents.'
    : measuredChargedUsd !== null
      ? `external_llm_charged_usd aggregates measured direct metered API charges ($${measuredChargedUsd.toFixed(2)}); excludes host VM compute and list-rate equivalents.`
      : 'external_llm_charged_usd is null because per-trial charged_usd metadata was not supplied for all trials; excludes host VM compute and list-rate equivalents.';

  const observedModels = [...new Set(trials.map((t) => t.model))].sort();
  return {
    schema: 'bet-c-spike-report.v1',
    evaluated_at_utc: new Date().toISOString(),
    models: observedModels,
    cost_basis: costBasis,
    external_llm_charged_usd: measuredChargedUsd,
    total_trials: trials.length,
    offline_audit: offlineAudit,
    arm2_comparator_sensitivity: arm2Sensitivity,
    kill_verdict: killVerdict,
    trials,
  };
}

const isEntrypoint = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  const rawArgs = process.argv.slice(2);
  const positional = rawArgs.filter((a) => !a.startsWith('--'));
  const chargedArg = rawArgs.find((a) => a.startsWith('--charged-usd='));
  let externalLlmChargedUsd = null;
  if (chargedArg !== undefined) {
    const rawVal = chargedArg.slice('--charged-usd='.length).trim();
    const parsedVal = rawVal === '' ? Number.NaN : Number(rawVal);
    if (!Number.isFinite(parsedVal) || parsedVal < 0) {
      throw new Error(`Invalid --charged-usd value: ${JSON.stringify(rawVal)}`);
    }
    externalLlmChargedUsd = parsedVal;
  }
  const [runsRoot, outPath = null, orgKbDir = null] = positional;
  if (!runsRoot) {
    const offline = await runOfflineResolverAudit();
    console.log(JSON.stringify(offline, null, 2));
  } else {
    const report = await evaluateRecordedRuns(runsRoot, { orgKbDir, externalLlmChargedUsd });
    if (outPath) {
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
    }
    console.log(JSON.stringify({
      verdict: report.kill_verdict.verdict,
      kill_flags: report.kill_verdict.kill_flags,
      total_trials: report.total_trials,
      arm_stats: report.kill_verdict.arm_stats,
      arm4_unique_receipt_count: report.kill_verdict.arm4_unique_receipt_count,
      paired: report.kill_verdict.paired,
      arm2_comparator_sensitivity: report.arm2_comparator_sensitivity,
      offline_timing: {
        index_build_ms: report.offline_audit.recall_audit.index_build_ms,
        warm_ms: report.offline_audit.recall_audit.per_variant.map((r) => r.warm_ms),
        cold_ms: report.offline_audit.recall_audit.per_variant.map((r) => r.cold_ms),
      },
      boundary_traps: report.offline_audit.boundary_traps,
      arm1_measured_sample: report.trials.find((t) => t.arm === 1),
    }, null, 2));
  }
}
