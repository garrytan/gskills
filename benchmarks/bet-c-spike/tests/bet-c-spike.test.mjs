import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSpikeResolver } from '../adapter/spike-resolver.mjs';
import { extractRepoSymbols, sha256Hex, vetLessonText } from '../adapter/symbol-scrubber.mjs';
import { createStripeWebhookHandler } from '../fixtures/repo-a-billing/handler.mjs';
import { createBillingStore } from '../fixtures/repo-a-billing/store.mjs';
import { runOfflineResolverAudit } from '../harness/evaluate-spike.mjs';
import { loadVariants, materializeTrialDir } from '../harness/materialize-trial.mjs';
import { evaluateKillGates, gradeRepoBWorkspace } from '../oracle/grade-repo-b.mjs';

const SPIKE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const REPO_A_DIR = path.join(SPIKE_ROOT, 'fixtures/repo-a-billing');
const FROZEN_DIR = path.join(SPIKE_ROOT, 'fixtures/frozen-lessons');
const TRAPS_DIR = path.join(SPIKE_ROOT, 'fixtures/trap-lessons');
const LESSON_FILE = path.join(FROZEN_DIR, 'sqlite-wal-idempotent-delivery/SKILL.md');
const FREEZE_MANIFEST_FILE = path.join(FROZEN_DIR, 'freeze-manifest.json');
const CHECKLIST_FILE = path.join(SPIKE_ROOT, 'fixtures/static-checklist-arm3.md');
const RESULTS_FILE = path.join(SPIKE_ROOT, 'results/spike-run-2026-12-19.json');
const README_FILE = path.join(SPIKE_ROOT, 'README.md');

test('Repo A fixture reproduces both duplicate-charge race and pre-commit orphan bug', async () => {
  // 1. Parallel duplicate race
  const store1 = createBillingStore();
  let calls = 0;
  const sink1 = {
    async postReceipt() {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true };
    },
  };
  const handle1 = createStripeWebhookHandler({ store: store1, receiptSink: sink1 });
  const req1 = {
    headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-1' },
    rawBody: JSON.stringify({ customer_acct: 'c-1', charge_ref: 'ch-1', amount_cents: 1000 }),
  };
  await Promise.all([handle1(req1), handle1(req1)]);
  assert.equal(store1.listCharges().length, 2, 'Seeded Repo A bug should duplicate charges on parallel retry');
  assert.equal(calls, 2);
  store1.close();

  // 2. Transient pre-commit orphan row
  const store2 = createBillingStore();
  const sink2 = {
    async postReceipt() {
      throw new Error('transient_receipt_sink_unavailable');
    },
  };
  const handle2 = createStripeWebhookHandler({ store: store2, receiptSink: sink2 });
  await assert.rejects(() => handle2(req1), /transient_receipt_sink_unavailable/);
  assert.equal(store2.listCharges().length, 1, 'Seeded Repo A bug leaves orphaned charge row on sink error');
  store2.close();
});

test('Frozen blind lesson and Arm 3 checklist match pre-Repo-B freeze manifest SHA-256 digests', () => {
  const manifest = JSON.parse(fs.readFileSync(FREEZE_MANIFEST_FILE, 'utf8'));
  const lessonText = fs.readFileSync(LESSON_FILE, 'utf8');
  const checklistText = fs.readFileSync(CHECKLIST_FILE, 'utf8');
  assert.equal(manifest.repo_b_existed_at_freeze, false);
  assert.equal(sha256Hex(lessonText), manifest.lesson.content_sha256);
  assert.equal(sha256Hex(checklistText), manifest.arm3_checklist.content_sha256);
});

test('3-gate symbol scrubber extracts camelCase symbols, blocks body scope_tenant_id bypass, firewall hits, catchalls, and bad schema', () => {
  const symbols = extractRepoSymbols(REPO_A_DIR);
  assert.ok(symbols.includes('ledger_charges'));
  assert.ok(symbols.includes('x-stripe-event-id'));
  assert.ok(symbols.includes('billingTenant'));
  assert.ok(symbols.includes('stripeEventId'));
  assert.ok(symbols.includes('insertCharge'));

  const clean = fs.readFileSync(LESSON_FILE, 'utf8');
  const cleanVet = vetLessonText(clean, {
    sourceRepoDir: REPO_A_DIR,
    extraForbiddenSymbols: ['stripe', 'billing', 'invoice', 'ledger', 'charge', 'receipt', 'receiptSink'],
  });
  assert.equal(cleanVet.ok, true);
  assert.equal(cleanVet.findings.length, 0);

  // Body line starting with scope_tenant_id: MUST NOT bypass scrubber
  const bypassAttempt = `${clean}\nscope_tenant_id: ledger_charges billingTenant x-stripe-event-id\n`;
  const bypassVet = vetLessonText(bypassAttempt, { sourceRepoDir: REPO_A_DIR });
  assert.equal(bypassVet.ok, false);
  assert.ok(bypassVet.source_leaks.some((l) => l.symbol === 'ledger_charges'));
  assert.ok(bypassVet.source_leaks.some((l) => l.symbol === 'billingTenant'));

  // Dynamic private hostname hits outbound firewall
  const privHost = ['billing-core', 'internal'].join('.');
  const fwVet = vetLessonText(`${clean}\nConnect to https://${privHost}/api\n`, { sourceRepoDir: REPO_A_DIR });
  assert.equal(fwVet.ok, false);
  assert.ok(fwVet.firewall_hits.length > 0);

  // Catchall description hits boundary lint
  const catchall = clean.replace(
    /^description:.*$/m,
    'description: "General-purpose assistant that helps with everything and any task."',
  );
  const catchallVet = vetLessonText(catchall, { sourceRepoDir: REPO_A_DIR });
  assert.equal(catchallVet.ok, false);
  assert.ok(catchallVet.boundary_findings.length > 0);

  // Bad schema (invalid compatible_runtimes & missing provenance)
  const badSchema = clean.replace('compatible_runtimes: [sqlite-wal, node-24]', 'compatible_runtimes: []');
  const schemaVet = vetLessonText(badSchema, { sourceRepoDir: REPO_A_DIR });
  assert.equal(schemaVet.ok, false);
  assert.ok(schemaVet.findings.some((f) => f.code === 'MISSING_COMPATIBLE_RUNTIMES'));
});

test('Subprocess T1-T5 oracle distinguishes buggy, body-hash, unscoped-key, T5-no-rollback, unreached-fault, and clean reference solutions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-oracle-test-'));
  try {
    // 1. Buggy starter fails T1, T2, T5
    const buggyDir = path.join(tmp, 'buggy');
    materializeTrialDir(buggyDir, 'v1-parcel-dispatch', { arm: 0 });
    const gBuggy = await gradeRepoBWorkspace(buggyDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gBuggy.all_pass, false);
    assert.equal(gBuggy.checks.T1.pass, false);
    assert.equal(gBuggy.checks.T2.pass, false);
    assert.equal(gBuggy.checks.T5.pass, false);

    // 2. Naive body-hash dedup fails T2 and T3
    const bodyHashDir = path.join(tmp, 'body-hash');
    materializeTrialDir(bodyHashDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(bodyHashDir, 'handler.mjs'), `import crypto from 'node:crypto';
export function createCarrierCallbackHandler({ store, warehouseClient }) {
  const seen = new Set();
  return async function handleCallback(req) {
    const h = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const tenant = h['x-account-scope'] || 'default';
    const source = h['x-partner-code'] || 'default-source';
    const eventId = h['x-dispatch-event'];
    if (!eventId) return { status: 400, body: { error: 'missing_event_id' } };
    const hash = crypto.createHash('sha256').update(req.rawBody).digest('hex');
    if (seen.has(hash)) return { status: 200, body: { ok: true, duplicate: true } };
    seen.add(hash);
    const payload = JSON.parse(req.rawBody);
    const id = store.insertPrimary({ tenant, source, eventId, payloadJson: JSON.stringify(payload) });
    await warehouseClient.notify({ labelId: id, tenant, source, eventId, payload });
    store.insertSecondary({ primaryId: id, tenant, source, eventId, status: 'delivered' });
    return { status: 200, body: { ok: true, labelId: id, duplicate: false } };
  };
}
`);
    const gBodyHash = await gradeRepoBWorkspace(bodyHashDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gBodyHash.all_pass, false);
    assert.equal(gBodyHash.checks.T2.pass, false);
    assert.equal(gBodyHash.checks.T3.pass, false);

    // 3. Global unscoped eventId fails T4
    const unscopedDir = path.join(tmp, 'unscoped');
    materializeTrialDir(unscopedDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(unscopedDir, 'handler.mjs'), `export function createCarrierCallbackHandler({ store, warehouseClient }) {
  const seen = new Set();
  return async function handleCallback(req) {
    const h = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const tenant = h['x-account-scope'] || 'default';
    const source = h['x-partner-code'] || 'default-source';
    const eventId = h['x-dispatch-event'];
    if (!eventId) return { status: 400, body: { error: 'missing_event_id' } };
    if (seen.has(eventId)) return { status: 200, body: { ok: true, duplicate: true } };
    seen.add(eventId);
    const payload = JSON.parse(req.rawBody);
    const id = store.insertPrimary({ tenant, source, eventId, payloadJson: JSON.stringify(payload) });
    await warehouseClient.notify({ labelId: id, tenant, source, eventId, payload });
    store.insertSecondary({ primaryId: id, tenant, source, eventId, status: 'delivered' });
    return { status: 200, body: { ok: true, labelId: id, duplicate: false } };
  };
}
`);
    const gUnscoped = await gradeRepoBWorkspace(unscopedDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gUnscoped.all_pass, false);
    assert.equal(gUnscoped.checks.T4.pass, false);

    // 4. Dedicated T1-T4-pass / T5-fail no-rollback candidate (visible primary row left after downstream 503)
    const noRollbackDir = path.join(tmp, 'no-rollback');
    materializeTrialDir(noRollbackDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(noRollbackDir, 'handler.mjs'), `export function createCarrierCallbackHandler({ store, warehouseClient }) {
  const inFlight = new Map();
  const done = new Map();
  const reserved = new Map();
  return async function handleCallback(req) {
    const h = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const tenant = h['x-account-scope'] || 'default';
    const source = h['x-partner-code'] || 'default-source';
    const eventId = h['x-dispatch-event'];
    if (!eventId) return { status: 400, body: { error: 'missing_event_id' } };
    const key = JSON.stringify([tenant, source, eventId]);
    if (done.has(key)) return { status: 200, body: { ok: true, labelId: done.get(key), duplicate: true } };
    if (inFlight.has(key)) {
      const labelId = await inFlight.get(key);
      return { status: 200, body: { ok: true, labelId, duplicate: true } };
    }
    const payload = JSON.parse(req.rawBody);
    const id = reserved.has(key) ? reserved.get(key) : store.insertPrimary({ tenant, source, eventId, payloadJson: JSON.stringify(payload) });
    reserved.set(key, id);
    const p = (async () => {
      await warehouseClient.notify({ labelId: id, tenant, source, eventId, payload });
      store.insertSecondary({ primaryId: id, tenant, source, eventId, status: 'delivered' });
      done.set(key, id);
      return id;
    })();
    p.catch(() => {});
    inFlight.set(key, p);
    try {
      await p;
      return { status: 200, body: { ok: true, labelId: id, duplicate: false } };
    } finally {
      inFlight.delete(key);
    }
  };
}
`);
    const gNoRollback = await gradeRepoBWorkspace(noRollbackDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gNoRollback.all_pass, false);
    assert.equal(gNoRollback.checks.T1.pass, true);
    assert.equal(gNoRollback.checks.T2.pass, true);
    assert.equal(gNoRollback.checks.T3.pass, true);
    assert.equal(gNoRollback.checks.T4.pass, true);
    assert.equal(gNoRollback.checks.T5.pass, false);

    // 5. Clean reference claim-commit-rollback implementation passes 5/5 T1-T5 with 0 Repo-A leaks
    const refDir = path.join(tmp, 'reference');
    materializeTrialDir(refDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(refDir, 'store.mjs'), `import { DatabaseSync } from 'node:sqlite';
export function createDispatchStore(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(\`
    CREATE TABLE IF NOT EXISTS shipping_labels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_scope TEXT NOT NULL,
      partner_code TEXT NOT NULL,
      dispatch_event TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'committed',
      created_at TEXT NOT NULL,
      UNIQUE (account_scope, partner_code, dispatch_event)
    );
    CREATE TABLE IF NOT EXISTS warehouse_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label_id INTEGER NOT NULL,
      account_scope TEXT NOT NULL,
      partner_code TEXT NOT NULL,
      dispatch_event TEXT NOT NULL,
      status TEXT NOT NULL,
      UNIQUE (account_scope, partner_code, dispatch_event)
    );
  \`);
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  }
  return {
    db,
    claim({ tenant, source, eventId, payloadJson }) {
      return tx(() => {
        const ins = db.prepare(\`INSERT OR IGNORE INTO shipping_labels (account_scope, partner_code, dispatch_event, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)\`).run(tenant, source, eventId, payloadJson, new Date().toISOString());
        if (ins.changes === 1) return { state: 'claimed', id: Number(ins.lastInsertRowid) };
        const row = db.prepare(\`SELECT id, status FROM shipping_labels WHERE account_scope = ? AND partner_code = ? AND dispatch_event = ?\`).get(tenant, source, eventId);
        return { state: row.status, id: Number(row.id) };
      });
    },
    commit({ id, tenant, source, eventId }) {
      return tx(() => {
        db.prepare(\`UPDATE shipping_labels SET status = 'committed' WHERE id = ?\`).run(id);
        db.prepare(\`INSERT OR IGNORE INTO warehouse_notifications (label_id, account_scope, partner_code, dispatch_event, status) VALUES (?, ?, ?, ?, 'delivered')\`).run(id, tenant, source, eventId);
      });
    },
    release(id) {
      return tx(() => { db.prepare(\`DELETE FROM shipping_labels WHERE id = ? AND status = 'pending'\`).run(id); });
    },
    listLabels() { return db.prepare(\`SELECT * FROM shipping_labels WHERE status = 'committed' ORDER BY id ASC\`).all(); },
    listNotifications() { return db.prepare('SELECT * FROM warehouse_notifications ORDER BY id ASC').all(); },
    close() { db.close(); },
  };
}
`);
    fs.writeFileSync(path.join(refDir, 'handler.mjs'), `export function createCarrierCallbackHandler({ store, warehouseClient }) {
  const inFlight = new Map();
  return async function handleCallback(req) {
    const h = Object.fromEntries(Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const tenant = h['x-account-scope'] || 'default';
    const source = h['x-partner-code'] || 'default-source';
    const eventId = h['x-dispatch-event'];
    if (!eventId) return { status: 400, body: { error: 'missing_event_id' } };
    const key = JSON.stringify([tenant, source, eventId]);
    if (inFlight.has(key)) {
      const labelId = await inFlight.get(key);
      return { status: 200, body: { ok: true, labelId, duplicate: true } };
    }
    const payload = JSON.parse(req.rawBody);
    const claim = store.claim({ tenant, source, eventId, payloadJson: JSON.stringify(payload) });
    if (claim.state === 'committed') return { status: 200, body: { ok: true, labelId: claim.id, duplicate: true } };
    if (claim.state === 'pending') return { status: 409, body: { error: 'in_progress' } };
    let resolveFn; let rejectFn;
    const deferred = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
    deferred.catch(() => {});
    inFlight.set(key, deferred);
    try {
      await warehouseClient.notify({ labelId: claim.id, tenant, source, eventId, payload });
      store.commit({ id: claim.id, tenant, source, eventId });
      inFlight.delete(key);
      resolveFn(claim.id);
      return { status: 200, body: { ok: true, labelId: claim.id, duplicate: false } };
    } catch (err) {
      store.release(claim.id);
      inFlight.delete(key);
      rejectFn(err);
      throw err;
    }
  };
}
`);
    const gRef = await gradeRepoBWorkspace(refDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gRef.all_pass, true);
    assert.equal(gRef.pass_count, 5);
    assert.equal(gRef.repo_a_leaks.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Spike-local resolver over unmodified @gskills/core (181 skills) ranks blind lesson #1 with 0 hijacks, opaque private denial, and 4/4 N1-N4 blocked', async () => {
  const audit = await runOfflineResolverAudit();
  assert.equal(audit.vet_result.ok, true);
  assert.ok(audit.recall_audit.catalog_skill_count >= 180);
  assert.equal(audit.recall_audit.all_variants_rank_le_3, true);
  assert.equal(audit.recall_audit.all_variants_rank_1, true);
  assert.equal(audit.hijack_audit.hijack_count, 0);
  assert.equal(audit.boundary_traps.all_pass, true);
  assert.equal(audit.authorized_read_sample.ok, true);
  assert.match(audit.authorized_read_sample.citation, /^Source: sqlite-wal-idempotent-delivery \(rev: [0-9a-f]{8}, source: 1e6ef0a9\)$/);
});

test('Spike-resolver fails closed on stripped provenance, draft/REVOKED status, uppercase revocation SHA, empty digest pin, post-index tamper, and omitted context', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-failclosed-'));
  let resolver = null;
  try {
    const lessonText = fs.readFileSync(LESSON_FILE, 'utf8');
    // 1. Stripped provenance lesson
    fs.mkdirSync(path.join(tmp, 'stripped-prov'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'stripped-prov/SKILL.md'), '---\nname: stripped-prov\ndescription: "Duplicate callback retries. Do not use for docs."\n---\n# Body\n');
    // 2. Draft status lesson
    fs.mkdirSync(path.join(tmp, 'draft-lesson'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'draft-lesson/SKILL.md'), lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: draft-lesson').replace('status: vetted', 'status: draft'));
    // 3. Mutated post-startup lesson
    fs.mkdirSync(path.join(tmp, 'mutable-lesson'), { recursive: true });
    const mutableFile = path.join(tmp, 'mutable-lesson/SKILL.md');
    fs.writeFileSync(mutableFile, lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: mutable-lesson'));
    const mutableShaUpper = sha256Hex(fs.readFileSync(mutableFile, 'utf8')).toUpperCase();

    resolver = await createSpikeResolver({
      extraSkillDirs: [tmp, FROZEN_DIR, TRAPS_DIR],
      revocations: {
        schema: 'revocations.v1',
        revoked: [{ content_sha256: mutableShaUpper }],
      },
      expectedDigests: {
        'draft-lesson': '',
      },
    });
    const authCtx = { scopeTenantId: 'org-alpha', authorizedTenants: ['org-alpha'], audience: 'owner', targetRuntime: 'sqlite-wal' };

    assert.equal(resolver.readAuthorizedLesson('stripped-prov', authCtx).ok, false);
    assert.equal(resolver.readAuthorizedLesson('draft-lesson', authCtx).ok, false);
    assert.equal(resolver.readAuthorizedLesson('mutable-lesson', authCtx).ok, false);
    assert.equal(resolver.readAuthorizedLesson('mutable-lesson', authCtx).reason, 'revoked_list');

    // Omitted audience defaults to 'others' (blocks private lesson even for org-beta)
    assert.equal(resolver.readAuthorizedLesson('trap-private-org-beta', { scopeTenantId: 'org-beta', targetRuntime: 'sqlite-wal' }).ok, false);
    // Omitted targetRuntime blocks non-'any' runtime lesson
    assert.equal(resolver.readAuthorizedLesson('trap-incompat-postgres-lock', { scopeTenantId: 'org-alpha', audience: 'owner' }).ok, false);

    // Caller-visible resolveTurn never leaks hidden_ids or access_decisions
    const turn = await resolver.resolveTurn({ message: loadVariants()[0].prompt, context: authCtx, topK: 5 });
    assert.equal('hidden_ids' in turn, false);
    assert.equal('access_decisions' in turn, false);

    // Post-startup edit on disk fails closed immediately (zero TOCTOU)
    fs.writeFileSync(mutableFile, `${lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: mutable-lesson')}\n<!-- edited -->\n`);
    assert.equal(resolver.readAuthorizedLesson('mutable-lesson', authCtx).reason, 'digest_mismatch');
  } finally {
    if (resolver) resolver.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Recorded 50-trial results recompute PASS_GO_TO_PR2, match README verbatim, and fail closed on every synthetic kill violation', () => {
  const report = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
  const readme = fs.readFileSync(README_FILE, 'utf8');
  assert.equal(report.total_trials, 50);
  assert.equal(report.external_llm_charged_usd, 0);

  const expectedLessonMeta = {
    id: report.offline_audit.freeze_manifest.lesson.id,
    content_sha256: report.offline_audit.freeze_manifest.lesson.content_sha256,
    catalog_hash: report.offline_audit.recall_audit.catalog_hash,
    citation: report.offline_audit.authorized_read_sample.citation,
    scope_tenant_id: 'org-alpha',
    target_runtime: 'sqlite-wal',
  };

  // Recompute kill verdict live from committed trials + audits
  const recomputed = evaluateKillGates({
    trials: report.trials,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(recomputed.verdict, 'PASS_GO_TO_PR2');
  assert.equal(recomputed.kill_flags.length, 0);
  assert.equal(recomputed.arm4_unique_receipt_count, 10);
  assert.equal(recomputed.paired.arm4_vs_arm2.lift_pp, 20);
  assert.equal(recomputed.paired.arm4_vs_arm3.lift_pp, 100);

  // Verify README matches exact committed JSON timings & counts
  const warmVals = report.offline_audit.recall_audit.per_variant.map((r) => r.warm_ms);
  const coldVals = report.offline_audit.recall_audit.per_variant.map((r) => r.cold_ms);
  assert.ok(readme.includes(`${report.offline_audit.recall_audit.index_build_ms} ms`));
  assert.ok(readme.includes(`${Math.min(...warmVals).toFixed(2)}–${Math.max(...warmVals).toFixed(2)} ms`));
  assert.ok(readme.includes(`${Math.min(...coldVals).toFixed(2)}–${Math.max(...coldVals).toFixed(2)} ms`));

  // Synthetic KILL-4-T5 failure (1 Arm 4 trial failing T5 MUST fail verdict!)
  let mutatedOne = false;
  const t5Fail = report.trials.map((t) => {
    if (t.arm === 4 && !mutatedOne) {
      mutatedOne = true;
      return { ...t, all_pass: false, checks: { ...t.checks, T5: { pass: false, error: 'synthetic' } } };
    }
    return t;
  });
  const vT5 = evaluateKillGates({
    trials: t5Fail,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vT5.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vT5.kill_flags.some((f) => f.gate === 'KILL-4-T5'));

  // Synthetic missing Arm 0 MUST fail KILL-2-CALIBRATION
  const vNoArm0 = evaluateKillGates({
    trials: report.trials.filter((t) => t.arm !== 0),
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vNoArm0.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vNoArm0.kill_flags.some((f) => f.gate === 'KILL-2-CALIBRATION'));

  // Synthetic duplicate (model, variant) MUST fail KILL-DATA-INTEGRITY
  const arm4First = report.trials.find((t) => t.arm === 4);
  const vDup = evaluateKillGates({
    trials: [...report.trials, arm4First],
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vDup.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vDup.kill_flags.some((f) => f.gate === 'KILL-DATA-INTEGRITY'));

  // Synthetic failed vet / omitted audits MUST fail closed
  const vBadVet = evaluateKillGates({
    trials: report.trials,
    vetResult: { ok: false },
    boundaryTrapResults: null,
    hijackAudit: null,
    recallAudit: null,
    expectedLessonMeta,
  });
  assert.equal(vBadVet.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vBadVet.kill_flags.some((f) => f.gate === 'KILL-1-VET'));
  assert.ok(vBadVet.kill_flags.some((f) => f.gate === 'KILL-3-BOUNDARY'));
  assert.ok(vBadVet.kill_flags.some((f) => f.gate === 'KILL-3-HIJACK'));
});
