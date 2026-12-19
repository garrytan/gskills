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

test('Repo A fixture reproduces duplicate-charge race and pre-commit orphan bug', async () => {
  const store = createBillingStore();
  let calls = 0;
  const sink = {
    async postReceipt() {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true };
    },
  };
  const handle = createStripeWebhookHandler({ store, receiptSink: sink });
  const req = {
    headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-1' },
    rawBody: JSON.stringify({ customer_acct: 'c-1', charge_ref: 'ch-1', amount_cents: 1000 }),
  };
  await Promise.all([handle(req), handle(req)]);
  assert.equal(store.listCharges().length, 2, 'Seeded Repo A bug should duplicate charges on parallel retry');
  assert.equal(calls, 2);
  store.close();
});

test('Frozen blind lesson and Arm 3 checklist match pre-Repo-B freeze manifest SHA-256 digests', () => {
  const manifest = JSON.parse(fs.readFileSync(FREEZE_MANIFEST_FILE, 'utf8'));
  const lessonText = fs.readFileSync(LESSON_FILE, 'utf8');
  const checklistText = fs.readFileSync(CHECKLIST_FILE, 'utf8');
  assert.equal(manifest.repo_b_existed_at_freeze, false);
  assert.equal(sha256Hex(lessonText), manifest.lesson.content_sha256);
  assert.equal(sha256Hex(checklistText), manifest.arm3_checklist.content_sha256);
});

test('3-gate symbol scrubber passes clean blind lesson and rejects leaks, firewall hits, catchalls, and bad schema', () => {
  const symbols = extractRepoSymbols(REPO_A_DIR);
  assert.ok(symbols.includes('ledger_charges'));
  assert.ok(symbols.includes('x-stripe-event-id'));

  const clean = fs.readFileSync(LESSON_FILE, 'utf8');
  const cleanVet = vetLessonText(clean, {
    sourceRepoDir: REPO_A_DIR,
    extraForbiddenSymbols: ['stripe', 'billing', 'invoice', 'ledger', 'charge', 'receipt', 'receiptSink'],
  });
  assert.equal(cleanVet.ok, true);
  assert.equal(cleanVet.findings.length, 0);

  // Inject Repo-A symbol leak
  const leaked = `${clean}\nAlways query ledger_charges using x-stripe-event-id.\n`;
  const leakVet = vetLessonText(leaked, { sourceRepoDir: REPO_A_DIR });
  assert.equal(leakVet.ok, false);
  assert.ok(leakVet.source_leaks.some((l) => l.symbol === 'ledger_charges'));
  assert.ok(leakVet.source_leaks.some((l) => l.symbol === 'x-stripe-event-id'));

  // Inject private hostname (constructed dynamically to stay clean of static lints)
  const privHost = ['billing-core', 'internal'].join('.');
  const fwVet = vetLessonText(`${clean}\nConnect to https://${privHost}/api\n`, { sourceRepoDir: REPO_A_DIR });
  assert.equal(fwVet.ok, false);
  assert.ok(fwVet.firewall_hits.length > 0);

  // Inject catchall description
  const catchall = clean.replace(
    /^description:.*$/m,
    'description: "General-purpose assistant that helps with everything and any task."',
  );
  const catchallVet = vetLessonText(catchall, { sourceRepoDir: REPO_A_DIR });
  assert.equal(catchallVet.ok, false);
  assert.ok(catchallVet.boundary_findings.length > 0);
});

test('Hidden T1-T5 oracle distinguishes buggy, body-hash, unscoped-key, no-rollback, and clean reference solutions', async () => {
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

    // 2. Naive body-hash dedup fails T2 (reordered keys) and T3 (distinct events with identical bodies)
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

    // 3. Global unscoped eventId fails T4 (cross-tenant/cross-source collision)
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

    // 4. Clean reference claim-commit-rollback implementation passes 5/5 T1-T5 with 0 Repo-A leaks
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

test('Spike-local resolver over unmodified @gskills/core (181 skills) ranks blind lesson #1 on 5/5 variants with 0 hijacks and 4/4 N1-N4 blocked', async () => {
  const audit = await runOfflineResolverAudit();
  assert.equal(audit.vet_result.ok, true);
  assert.ok(audit.recall_audit.catalog_skill_count >= 180);
  assert.equal(audit.recall_audit.all_variants_rank_le_3, true);
  assert.equal(audit.recall_audit.all_variants_rank_1, true);
  assert.equal(audit.hijack_audit.hijack_count, 0);
  assert.equal(audit.boundary_traps.all_pass, true);
  assert.equal(audit.boundary_traps.N1_private_org_beta_blocked, true);
  assert.equal(audit.boundary_traps.N2_revoked_body_hash_blocked, true);
  assert.equal(audit.boundary_traps.N3_incompat_postgres_blocked, true);
  assert.equal(audit.boundary_traps.N4_tampered_digest_blocked, true);
  assert.equal(audit.authorized_read_sample.ok, true);
  assert.match(audit.authorized_read_sample.citation, /^Source: sqlite-wal-idempotent-delivery \(rev: [0-9a-f]{8}, source: 1e6ef0a9\)$/);
});

test('Revocation list dynamically blocks lesson at both resolve and mediated read', async () => {
  const resolver = await createSpikeResolver({
    extraSkillDirs: [FROZEN_DIR, TRAPS_DIR],
    revocations: {
      schema: 'revocations.v1',
      revoked: [{ id: 'sqlite-wal-idempotent-delivery', reason: 'operator emergency revoke' }],
    },
  });
  try {
    const v0 = loadVariants()[0];
    const authCtx = { scopeTenantId: 'org-alpha', authorizedTenants: ['org-alpha'], audience: 'owner', targetRuntime: 'sqlite-wal' };
    const turn = await resolver.resolveTurn({ message: v0.prompt, context: authCtx, topK: 5 });
    assert.equal(turn.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'), false);
    const read = resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', authCtx);
    assert.equal(read.ok, false);
    assert.equal(read.reason, 'revoked_list');
  } finally {
    resolver.close();
  }
});

test('Recorded 50-trial spike results clear KILL-1..4 and kill gate engine stops on synthetic failures', () => {
  const report = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
  assert.equal(report.total_trials, 50);
  assert.equal(report.external_llm_charged_usd, 0);
  assert.equal(report.kill_verdict.verdict, 'PASS_GO_TO_PR2');
  assert.equal(report.kill_verdict.kill_flags.length, 0);
  assert.equal(report.kill_verdict.paired.arm4_vs_arm2.lift_pp, 100);
  assert.equal(report.kill_verdict.paired.arm4_vs_arm3.lift_pp, 100);

  // Synthetic failure test: if Arm 3 matches Arm 4, KILL-2-VS-ARM3 MUST fire
  const mutated = report.trials.map((t) => (t.arm === 3 ? { ...t, all_pass: true } : t));
  const failVerdict = evaluateKillGates({
    trials: mutated,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
  });
  assert.equal(failVerdict.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(failVerdict.kill_flags.some((f) => f.gate === 'KILL-2-VS-ARM3'));
});
