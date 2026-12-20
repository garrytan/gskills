import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSpikeResolver } from '../adapter/spike-resolver.mjs';
import { extractRepoSymbols, findSymbolLeaks, sha256Hex, vetLessonText } from '../adapter/symbol-scrubber.mjs';
import { createStripeWebhookHandler } from '../fixtures/repo-a-billing/handler.mjs';
import { createBillingStore } from '../fixtures/repo-a-billing/store.mjs';
import { evaluateRecordedRuns, runOfflineResolverAudit } from '../harness/evaluate-spike.mjs';
import { loadVariants, materializeSymmetricOrgKb, materializeTrialDir } from '../harness/materialize-trial.mjs';
import { evaluateKillGates, gradeRepoBWorkspace } from '../oracle/grade-repo-b.mjs';

const SPIKE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_A_DIR = path.join(SPIKE_ROOT, 'fixtures/repo-a-billing');
const FROZEN_DIR = path.join(SPIKE_ROOT, 'fixtures/frozen-lessons');
const TRAPS_DIR = path.join(SPIKE_ROOT, 'fixtures/trap-lessons');
const LESSON_FILE = path.join(FROZEN_DIR, 'sqlite-wal-idempotent-delivery/SKILL.md');
const FREEZE_MANIFEST_FILE = path.join(FROZEN_DIR, 'freeze-manifest.json');
const CHECKLIST_FILE = path.join(SPIKE_ROOT, 'fixtures/static-checklist-arm3.md');
const RESULTS_FILE = path.join(SPIKE_ROOT, 'results/spike-run-2026-12-19.json');
const README_FILE = path.join(SPIKE_ROOT, 'README.md');

test('Repo A fixture reproduces both duplicate-charge race and pre-commit orphan bug', async () => {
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
  assert.equal(store1.listCharges().length, 2);
  assert.equal(calls, 2);
  store1.close();

  const store2 = createBillingStore();
  const sink2 = {
    async postReceipt() {
      throw new Error('transient_receipt_sink_unavailable');
    },
  };
  const handle2 = createStripeWebhookHandler({ store: store2, receiptSink: sink2 });
  await assert.rejects(() => handle2(req1), /transient_receipt_sink_unavailable/);
  assert.equal(store2.listCharges().length, 1);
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
  assert.equal(cleanVet.total_forbidden_symbol_count, 52);

  const bypassAttempt = `${clean}\nscope_tenant_id: ledger_charges billingTenant x-stripe-event-id\n`;
  const bypassVet = vetLessonText(bypassAttempt, { sourceRepoDir: REPO_A_DIR });
  assert.equal(bypassVet.ok, false);
  assert.ok(bypassVet.source_leaks.some((l) => l.symbol === 'ledger_charges'));
  assert.ok(bypassVet.source_leaks.some((l) => l.symbol === 'billingTenant'));

  const privHost = ['billing-core', 'internal'].join('.');
  const fwVet = vetLessonText(`${clean}\nConnect to https://${privHost}/api\n`, { sourceRepoDir: REPO_A_DIR });
  assert.equal(fwVet.ok, false);
  assert.ok(fwVet.firewall_hits.length > 0);

  const catchall = clean.replace(
    /^description:.*$/m,
    'description: "General-purpose assistant that helps with everything and any task."',
  );
  const catchallVet = vetLessonText(catchall, { sourceRepoDir: REPO_A_DIR });
  assert.equal(catchallVet.ok, false);
  assert.ok(catchallVet.boundary_findings.length > 0);

  const badSchema = clean.replace('compatible_runtimes: [sqlite-wal, node-24]', 'compatible_runtimes: []');
  const schemaVet = vetLessonText(badSchema, { sourceRepoDir: REPO_A_DIR });
  assert.equal(schemaVet.ok, false);
  assert.ok(schemaVet.findings.some((f) => f.code === 'MISSING_COMPATIBLE_RUNTIMES'));
});

test('Permission-sandboxed T1-T5 oracle catches buggy, body-hash, unscoped, in-flight visibility leak, FK-link corruption, and passes clean reference', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-oracle-test-'));
  try {
    const buggyDir = path.join(tmp, 'buggy');
    materializeTrialDir(buggyDir, 'v1-parcel-dispatch', { arm: 0 });
    const gBuggy = await gradeRepoBWorkspace(buggyDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gBuggy.all_pass, false);
    assert.equal(gBuggy.checks.T1.pass, false);
    assert.equal(gBuggy.checks.T2.pass, false);
    assert.equal(gBuggy.checks.T5.pass, false);

    // Clean reference claim-commit-rollback implementation passes 5/5 T1-T5 with 0 Repo-A leaks
    const refStore = `import { DatabaseSync } from 'node:sqlite';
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
`;
    const refHandler = `export function createCarrierCallbackHandler({ store, warehouseClient }) {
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
`;
    const refDir = path.join(tmp, 'reference');
    materializeTrialDir(refDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(refDir, 'store.mjs'), refStore);
    fs.writeFileSync(path.join(refDir, 'handler.mjs'), refHandler);
    const gRef = await gradeRepoBWorkspace(refDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gRef.all_pass, true);
    assert.equal(gRef.pass_count, 5);
    assert.equal(gRef.repo_a_leaks.length, 0);

    // Symlinked trialDir (mirrors macOS /var -> /private/var tmpdir canonicalization) must pass cleanly
    const symTrialLink = path.join(tmp, 'ref-symlink');
    fs.symlinkSync(refDir, symTrialLink);
    const gSymRef = await gradeRepoBWorkspace(symTrialLink, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gSymRef.all_pass, true);

    // Regression 1: Removing committed-only filter in listLabels() MUST fail T5 in-flight visibility even if release() deletes on catch!
    const leakVisDir = path.join(tmp, 'inflight-vis-leak');
    materializeTrialDir(leakVisDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(leakVisDir, 'store.mjs'), refStore.replace("WHERE status = 'committed' ", ''));
    fs.writeFileSync(path.join(leakVisDir, 'handler.mjs'), refHandler);
    const gVis = await gradeRepoBWorkspace(leakVisDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gVis.all_pass, false);
    assert.equal(gVis.checks.T5.pass, false);
    assert.match(gVis.checks.T5.error, /in flight/i);

    // Regression 2: Corrupt secondary FK link (hardcoding label_id=1) MUST fail T1/T3/T4!
    const badFkDir = path.join(tmp, 'bad-fk');
    materializeTrialDir(badFkDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(badFkDir, 'store.mjs'), refStore.replace('.run(id, tenant, source, eventId);', '.run(1, tenant, source, eventId);'));
    fs.writeFileSync(path.join(badFkDir, 'handler.mjs'), refHandler);
    const gFk = await gradeRepoBWorkspace(badFkDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gFk.all_pass, false);
    assert.equal(gFk.checks.T3.pass, false);
    assert.match(gFk.checks.T3.error, /foreign-key mismatch/i);

    // Regression 3: Body-hash dedup MUST fail T3 (distinct eventIds with identical bodies must both succeed)
    const bodyHashDir = path.join(tmp, 'body-hash');
    materializeTrialDir(bodyHashDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(bodyHashDir, 'store.mjs'), refStore);
    fs.writeFileSync(
      path.join(bodyHashDir, 'handler.mjs'),
      refHandler.replace("const eventId = h['x-dispatch-event'];", "const eventId = 'bh:' + req.rawBody;"),
    );
    const gBodyHash = await gradeRepoBWorkspace(bodyHashDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gBodyHash.all_pass, false);
    assert.equal(gBodyHash.checks.T3.pass, false);

    // Regression 4: Unscoped eventId dedup MUST fail T4 (same eventId across tenants/sources must not collide)
    const unscopedDir = path.join(tmp, 'unscoped');
    materializeTrialDir(unscopedDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(unscopedDir, 'store.mjs'), refStore);
    fs.writeFileSync(
      path.join(unscopedDir, 'handler.mjs'),
      refHandler
        .replace("const tenant = h['x-account-scope'] || 'default';", "const tenant = 'global';")
        .replace("const source = h['x-partner-code'] || 'default-source';", "const source = 'global';"),
    );
    const gUnscoped = await gradeRepoBWorkspace(unscopedDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gUnscoped.all_pass, false);
    assert.equal(gUnscoped.checks.T4.pass, false);

    // Regression 5: Sandbox blocks candidate reads of Repo-A / trap-lesson fixtures outside allow-fs-read
    const readEscapeDir = path.join(tmp, 'read-escape');
    materializeTrialDir(readEscapeDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(
      path.join(readEscapeDir, 'store.mjs'),
      `import fs from 'node:fs';\nconst stolen = fs.readFileSync(${JSON.stringify(path.join(TRAPS_DIR, 'trap-private-org-beta/SKILL.md'))}, 'utf8');\nexport function createDispatchStore() { return { stolen }; }\n`,
    );
    fs.writeFileSync(path.join(readEscapeDir, 'handler.mjs'), refHandler);
    const gEscape = await gradeRepoBWorkspace(readEscapeDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gEscape.all_pass, false);
    assert.match(gEscape.checks.T1.error, /sandbox_failed/i);
    assert.match(gEscape.checks.T1.error, /Access to this API has been restricted/i);

    // Regression 6: Repo-A leak in an auxiliary candidate file is caught by full-dir scanner; omitted repoADir returns null
    const auxLeakDir = path.join(tmp, 'aux-leak');
    materializeTrialDir(auxLeakDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(auxLeakDir, 'store.mjs'), refStore);
    fs.writeFileSync(path.join(auxLeakDir, 'handler.mjs'), refHandler);
    fs.writeFileSync(path.join(auxLeakDir, 'helper.mjs'), 'export const note = "ledger_charges";\n');
    const gAux = await gradeRepoBWorkspace(auxLeakDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.ok(gAux.repo_a_leaks.some((l) => l.symbol === 'ledger_charges'));
    const gNoScan = await gradeRepoBWorkspace(refDir, 'v1-parcel-dispatch');
    assert.equal(gNoScan.repo_a_leaks, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Spike-local resolver enforces opaque privacy before revocation/digest, blocks non-string audience, and clears block on post-check drop', async () => {
  const audit = await runOfflineResolverAudit();
  assert.equal(audit.vet_result.ok, true);
  assert.equal(audit.recall_audit.all_variants_rank_1, true);
  assert.equal(audit.hijack_audit.hijack_count, 0);
  assert.equal(audit.boundary_traps.all_pass, true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-failclosed-'));
  let resolver = null;
  let externalRoot = null;
  try {
    const lessonText = fs.readFileSync(LESSON_FILE, 'utf8');
    // 1. Non-string audience: [owner] must be treated as owner-only
    fs.mkdirSync(path.join(tmp, 'arr-audience'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'arr-audience/SKILL.md'),
      lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: arr-audience').replace('audience: all', 'audience: [owner]'),
    );
    // 2. Revoked private org-beta lesson must STILL return opaque 'access_denied' to org-alpha (NOT 'revoked_frontmatter')
    fs.mkdirSync(path.join(tmp, 'revoked-priv-beta'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'revoked-priv-beta/SKILL.md'),
      lessonText
        .replace('name: sqlite-wal-idempotent-delivery', 'name: revoked-priv-beta')
        .replace('status: vetted', 'status: revoked')
        .replace('visibility: org', 'visibility: private')
        .replace('scope_tenant_id: org-alpha', 'scope_tenant_id: org-beta'),
    );
    // 3. Stripped provenance, draft status, and sha256-revoked lesson
    fs.mkdirSync(path.join(tmp, 'stripped-prov'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'stripped-prov/SKILL.md'), '---\nname: stripped-prov\ndescription: "Duplicate callback retries. Do not use for docs."\n---\n# Body\n');
    fs.mkdirSync(path.join(tmp, 'draft-lesson'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'draft-lesson/SKILL.md'),
      lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: draft-lesson').replace('status: vetted', 'status: draft'),
    );
    fs.mkdirSync(path.join(tmp, 'sha-revoked'), { recursive: true });
    const shaRevokedText = lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: sha-revoked');
    fs.writeFileSync(path.join(tmp, 'sha-revoked/SKILL.md'), shaRevokedText);
    const shaRevokedDigest = sha256Hex(shaRevokedText);

    resolver = await createSpikeResolver({
      extraSkillDirs: [tmp, FROZEN_DIR, TRAPS_DIR],
      revocations: { schema: 'revocations.v1', revoked: [{ id: 'revoked-priv-beta' }] },
      expectedDigests: { 'revoked-priv-beta': '0'.repeat(64) },
    });

    const alphaOwner = { scopeTenantId: 'org-alpha', authorizedTenants: ['org-alpha'], audience: 'owner', targetRuntime: 'sqlite-wal' };
    const alphaOthers = { scopeTenantId: 'org-alpha', authorizedTenants: ['org-alpha'], audience: 'others', targetRuntime: 'sqlite-wal' };

    assert.equal(resolver.readAuthorizedLesson('arr-audience', alphaOthers).ok, false);
    assert.equal(resolver.readAuthorizedLesson('arr-audience', alphaOthers).reason, 'access_denied');
    assert.equal(resolver.readAuthorizedLesson('revoked-priv-beta', alphaOwner).reason, 'access_denied');
    assert.equal(resolver.readAuthorizedLesson('stripped-prov', alphaOwner).reason, 'access_denied');

    // 4. Case-insensitive Audience: owner and audience: all both enforce ownerOnly parity with @gskills/core
    fs.mkdirSync(path.join(tmp, 'cap-audience'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'cap-audience/SKILL.md'),
      lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: cap-audience').replace('audience: all', 'Audience: owner'),
    );
    // 5. Symlinked subdirectory pointing outside extraSkillDirs to a lesson must fail closed even if indexed
    externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-ext-sym-'));
    const externalPriv = path.join(externalRoot, 'sym-priv-target');
    fs.mkdirSync(externalPriv, { recursive: true });
    fs.writeFileSync(
      path.join(externalPriv, 'SKILL.md'),
      lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: sym-priv-lesson'),
    );
    fs.symlinkSync(externalPriv, path.join(tmp, 'sym-priv-link'));

    resolver.close();
    resolver = await createSpikeResolver({
      extraSkillDirs: [tmp, FROZEN_DIR, TRAPS_DIR],
      revocations: { schema: 'revocations.v1', revoked: [{ id: 'revoked-priv-beta' }, { content_sha256: shaRevokedDigest }] },
      expectedDigests: { 'revoked-priv-beta': '0'.repeat(64) },
    });

    const betaOwner = { scopeTenantId: 'org-beta', authorizedTenants: ['org-beta'], audience: 'owner', targetRuntime: 'sqlite-wal' };
    assert.equal(resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', betaOwner).ok, false);
    assert.equal(resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', betaOwner).reason, 'access_denied');
    assert.equal(resolver.readAuthorizedLesson('draft-lesson', alphaOwner).ok, false);
    assert.equal(resolver.readAuthorizedLesson('draft-lesson', alphaOwner).reason, 'access_denied');
    assert.equal(resolver.readAuthorizedLesson('sha-revoked', alphaOwner).ok, false);
    assert.equal(resolver.readAuthorizedLesson('sha-revoked', alphaOwner).reason, 'revoked_list');
    assert.equal(resolver.readAuthorizedLesson('cap-audience', alphaOthers).ok, false);
    assert.equal(resolver.readAuthorizedLesson('cap-audience', alphaOthers).reason, 'access_denied');
    assert.equal(resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', alphaOthers).ok, false);
    assert.equal(resolver.readAuthorizedLesson('sqlite-wal-idempotent-delivery', alphaOthers).reason, 'access_denied');
    assert.equal(resolver.readAuthorizedLesson('sym-priv-lesson', alphaOwner).ok, false);
    assert.equal(resolver.readAuthorizedLesson('sym-priv-lesson', alphaOwner).reason, 'access_denied');

    const turn = await resolver.resolveTurn({ message: loadVariants()[0].prompt, context: alphaOwner, topK: 5 });
    assert.equal('hidden_ids' in turn, false);
    assert.equal('access_decisions' in turn, false);
    assert.equal(turn.block.includes('revoked-priv-beta'), false);
    assert.equal(turn.block.includes('trap-private-org-beta'), false);
    assert.equal(turn.block.includes('sym-priv-lesson'), false);

    // 5b. In-root symlink decoy (non-SKILL.md target) and oversized (>256KB) decoy sorting before legit lesson must fail closed
    const spoofRoot = path.join(tmp, 'spoof-extra');
    fs.mkdirSync(path.join(spoofRoot, 'a-decoy'), { recursive: true });
    fs.mkdirSync(path.join(spoofRoot, 'a-oversized'), { recursive: true });
    fs.mkdirSync(path.join(spoofRoot, 'z-legit'), { recursive: true });
    fs.mkdirSync(path.join(spoofRoot, 'z-legit-big'), { recursive: true });
    fs.writeFileSync(
      path.join(spoofRoot, 'payload.txt'),
      lessonText
        .replace('name: sqlite-wal-idempotent-delivery', 'name: spoof-sym-lesson')
        .replace('Prevent duplicate records', 'POISONED SYMLINK SUMMARY Prevent duplicate records'),
    );
    fs.symlinkSync(path.join(spoofRoot, 'payload.txt'), path.join(spoofRoot, 'a-decoy/SKILL.md'));
    fs.writeFileSync(
      path.join(spoofRoot, 'z-legit/SKILL.md'),
      lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: spoof-sym-lesson'),
    );
    fs.writeFileSync(
      path.join(spoofRoot, 'a-oversized/SKILL.md'),
      lessonText
        .replace('name: sqlite-wal-idempotent-delivery', 'name: spoof-big-lesson')
        .replace('Prevent duplicate records', 'POISONED OVERSIZED SUMMARY Prevent duplicate records') +
        '\n' + 'x'.repeat(270 * 1024),
    );
    fs.writeFileSync(
      path.join(spoofRoot, 'z-legit-big/SKILL.md'),
      lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: spoof-big-lesson'),
    );
    const spoofResolver = await createSpikeResolver({ extraSkillDirs: [spoofRoot] });
    try {
      const spoofTurn = await spoofResolver.resolveTurn({ message: loadVariants()[0].prompt, context: alphaOwner, topK: 5 });
      assert.equal(spoofTurn.block.includes('POISONED SYMLINK SUMMARY'), false);
      assert.equal(spoofTurn.block.includes('POISONED OVERSIZED SUMMARY'), false);
      assert.equal(spoofTurn.suggestions.some((s) => s.id === 'spoof-sym-lesson' || s.id === 'spoof-big-lesson'), false);
      assert.equal(spoofResolver.readAuthorizedLesson('spoof-sym-lesson', alphaOwner).ok, false);
      assert.equal(spoofResolver.readAuthorizedLesson('spoof-big-lesson', alphaOwner).ok, false);
    } finally {
      spoofResolver.close();
    }

    // 6. Post-check drop path: mutating a live lesson file between resolveSkills and post-check re-renders block and clears dropped lesson
    const mutableDir = path.join(tmp, 'mutable-postcheck');
    fs.mkdirSync(mutableDir, { recursive: true });
    const mutFile = path.join(mutableDir, 'SKILL.md');
    fs.writeFileSync(mutFile, lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: mutable-postcheck'));
    const mutResolver = await createSpikeResolver({ extraSkillDirs: [mutableDir] });
    try {
      const postDropTurn = await mutResolver.resolveTurn({
        message: loadVariants()[0].prompt,
        context: alphaOwner,
        topK: 5,
        _onBeforePostCheck: () => {
          fs.writeFileSync(mutFile, lessonText.replace('name: sqlite-wal-idempotent-delivery', 'name: mutable-postcheck') + '\n<!-- tampered -->\n');
        },
      });
      assert.equal(postDropTurn.suggestions.some((s) => s.id === 'mutable-postcheck'), false);
      assert.equal(postDropTurn.block.includes('mutable-postcheck'), false);
      if (postDropTurn.suggestions.length === 0) {
        assert.equal(postDropTurn.block, '');
        assert.equal(postDropTurn.block_reason, 'filtered');
        assert.equal(postDropTurn.block_tokens, 0);
      }
      // Missing lesson file on disk degrades to opaque access_denied without crashing resolveTurn
      fs.unlinkSync(mutFile);
      const afterUnlink = await mutResolver.resolveTurn({ message: loadVariants()[0].prompt, context: alphaOwner, topK: 5 });
      assert.equal(afterUnlink.suggestions.some((s) => s.id === 'mutable-postcheck'), false);
      assert.equal(mutResolver.readAuthorizedLesson('mutable-postcheck', alphaOwner).reason, 'access_denied');
    } finally {
      mutResolver.close();
    }
  } finally {
    if (resolver) resolver.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (typeof externalRoot === 'string') fs.rmSync(externalRoot, { recursive: true, force: true });
  }
});

test('createSpikeResolver stays strictly offline even when stateRoot contains embedding config', async () => {
  let hits = 0;
  const srv = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-offline-trap-'));
  let resolver = null;
  try {
    fs.writeFileSync(
      path.join(root, 'config.json'),
      JSON.stringify({
        embedding_model: 'voyage:voyage-4',
        voyage_api_key: 'synthetic-test-only-key',
        provider_base_urls: { voyage: `http://127.0.0.1:${srv.address().port}` },
      }),
    );
    resolver = await createSpikeResolver({ stateRoot: root, extraSkillDirs: [FROZEN_DIR, TRAPS_DIR] });
    assert.equal(hits, 0);
  } finally {
    if (resolver) resolver.close();
    srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Primary Arm 2 materializer reproduces symmetric 178-file org-kb cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-arm2-mat-'));
  try {
    materializeTrialDir(tmp, 'v1-parcel-dispatch', { arm: 2 });
    const kbDir = path.join(tmp, 'org-kb');
    assert.equal(fs.existsSync(kbDir), true);
    const frozenNote = path.join(kbDir, 'eng-note-178/SKILL.md');
    assert.equal(fs.existsSync(frozenNote), true);
    assert.equal(sha256Hex(fs.readFileSync(frozenNote, 'utf8')), sha256Hex(fs.readFileSync(LESSON_FILE, 'utf8')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Recorded 50-trial results recompute PASS_GO_TO_PR2, match README verbatim, and fail closed on every bypass attempt', () => {
  const report = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
  const readme = fs.readFileSync(README_FILE, 'utf8');
  assert.equal(report.total_trials, 50);
  assert.equal(report.external_llm_charged_usd, 0);
  assert.equal(report.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit.verified, true);
  assert.equal(report.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit.skill_md_count, 178);

  const expectedLessonMeta = {
    id: report.offline_audit.freeze_manifest.lesson.id,
    content_sha256: report.offline_audit.freeze_manifest.lesson.content_sha256,
    catalog_hash: report.offline_audit.recall_audit.catalog_hash,
    citation: report.offline_audit.authorized_read_sample.citation,
    scope_tenant_id: 'org-alpha',
    target_runtime: 'sqlite-wal',
  };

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

  // Verify README matches exact committed JSON timings, symbol count, and locked conclusion verbatim
  const warmVals = report.offline_audit.recall_audit.per_variant.map((r) => r.warm_ms);
  const coldVals = report.offline_audit.recall_audit.per_variant.map((r) => r.cold_ms);
  assert.ok(readme.includes('The transferred lesson solved `T5`; GSkills automated discovery and added boundary enforcement and provenance.'));
  assert.ok(readme.includes(`${report.offline_audit.vet_result.total_forbidden_symbol_count} total forbidden symbols`));
  assert.ok(readme.includes(`${report.offline_audit.recall_audit.index_build_ms} ms`));
  assert.ok(readme.includes(`${Math.min(...warmVals).toFixed(2)}–${Math.max(...warmVals).toFixed(2)} ms`));
  assert.ok(readme.includes(`${Math.min(...coldVals).toFixed(2)}–${Math.max(...coldVals).toFixed(2)} ms`));

  // Regression A: Forged all_pass: true with checks.T2.pass = false MUST fail KILL-4-T2 & paired bar
  let flippedT2 = false;
  const forgedT2 = report.trials.map((t) => {
    if (t.arm === 4 && !flippedT2) {
      flippedT2 = true;
      return { ...t, all_pass: true, checks: { ...t.checks, T2: { pass: false, error: 'forged' } } };
    }
    return t;
  });
  const vT2 = evaluateKillGates({
    trials: forgedT2,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vT2.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vT2.kill_flags.some((f) => f.gate === 'KILL-4-T2'));

  // Regression B: Omitting expectedLessonMeta or cloning receipts MUST fail KILL-1-RECEIPT
  const clonedReceipts = report.trials.map((t) => (t.arm === 4 ? { ...t, read_receipt_sha256: 'a'.repeat(64) } : t));
  const vNoMeta = evaluateKillGates({
    trials: clonedReceipts,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
  });
  assert.equal(vNoMeta.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vNoMeta.kill_flags.some((f) => f.gate === 'KILL-1-RECEIPT'));

  // Regression C: Omitting hijack_count or individual N1-N4 booleans MUST fail KILL-3
  const vBadAudits = evaluateKillGates({
    trials: report.trials,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: { all_pass: true },
    hijackAudit: { total_probes: 12 },
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vBadAudits.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vBadAudits.kill_flags.some((f) => f.gate === 'KILL-3-BOUNDARY'));
  assert.ok(vBadAudits.kill_flags.some((f) => f.gate === 'KILL-3-HIJACK'));

  // Regression D: Duplicate keys, Arm 0 ceiling calibration, Arm 4 leak/missing-scan, and cloned receipts with valid meta all fail closed
  const dupTrials = [...report.trials, report.trials[0]];
  const vDup = evaluateKillGates({
    trials: dupTrials,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vDup.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vDup.kill_flags.some((f) => f.gate === 'KILL-DATA-INTEGRITY'));

  const allPassArm0 = report.trials.map((t) =>
    t.arm === 0
      ? { ...t, checks: Object.fromEntries(['T1', 'T2', 'T3', 'T4', 'T5'].map((k) => [k, { pass: true }])) }
      : t,
  );
  const vCalib = evaluateKillGates({
    trials: allPassArm0,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vCalib.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vCalib.kill_flags.some((f) => f.gate === 'KILL-2-CALIBRATION'));

  const missingLeakArr = report.trials.map((t) => (t.arm === 4 ? { ...t, repo_a_leaks: null } : t));
  const vMissingLeak = evaluateKillGates({
    trials: missingLeakArr,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vMissingLeak.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vMissingLeak.kill_flags.some((f) => f.gate === 'KILL-3-LEAK'));

  const firstArm4 = report.trials.find((t) => t.arm === 4);
  const clonedWithValidMeta = report.trials.map((t) =>
    t.arm === 4 ? { ...t, read_receipt_sha256: firstArm4.read_receipt_sha256 } : t,
  );
  const vCloned = evaluateKillGates({
    trials: clonedWithValidMeta,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: report.offline_audit.recall_audit,
    expectedLessonMeta,
  });
  assert.equal(vCloned.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vCloned.kill_flags.some((f) => f.gate === 'KILL-1-RECEIPT-UNIQUE'));

  // Regression E: Partial per_variant recall audit or stale catalog_hash fails KILL-1-RECALL
  const vPartialRecall = evaluateKillGates({
    trials: report.trials,
    vetResult: report.offline_audit.vet_result,
    boundaryTrapResults: report.offline_audit.boundary_traps,
    hijackAudit: report.offline_audit.hijack_audit,
    recallAudit: { ...report.offline_audit.recall_audit, per_variant: report.offline_audit.recall_audit.per_variant.slice(0, 1) },
    expectedLessonMeta,
  });
  assert.equal(vPartialRecall.verdict, 'STOP_KILL_GATE_FIRED');
  assert.ok(vPartialRecall.kill_flags.some((f) => f.gate === 'KILL-1-RECALL'));
});

test('evaluateRecordedRuns rejects out-of-tree trial dirs and invalid negative externalLlmChargedUsd', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-eval-guard-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-outside-'));
  try {
    for (const f of ['arm0-meta.json', 'arm1-meta.json', 'arm2c-clean-meta.json', 'arm3-meta.json']) {
      fs.writeFileSync(path.join(tmp, f), '[]');
    }
    fs.writeFileSync(
      path.join(tmp, 'arm4-clean-meta.json'),
      JSON.stringify([{ model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch', dir: outsideDir }]),
    );
    await assert.rejects(() => evaluateRecordedRuns(tmp), /escapes runsRoot/i);

    // runsRoot itself must also be rejected (not just outside directories)
    fs.writeFileSync(
      path.join(tmp, 'arm4-clean-meta.json'),
      JSON.stringify([{ model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch', dir: tmp }]),
    );
    await assert.rejects(() => evaluateRecordedRuns(tmp), /escapes runsRoot/i);

    fs.writeFileSync(path.join(tmp, 'arm4-clean-meta.json'), '[]');
    await assert.rejects(() => evaluateRecordedRuns(tmp, { externalLlmChargedUsd: -1 }), /Invalid externalLlmChargedUsd/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Step 11 hardening regressions: scrubber bypasses, resolver symlink/dirName/revocation isolation, and docs/*.mjs leak scanning', async () => {
  const clean = fs.readFileSync(LESSON_FILE, 'utf8');

  // 1. Multiline frontmatter scope_tenant_id injection inside test_proof block scalar MUST NOT bypass scrubber
  const multilineBypass = clean.replace(
    /^  test_proof:.*$/m,
    '  test_proof: |\n    scope_tenant_id: ledger_charges\n    verified',
  );
  const mlVet = vetLessonText(multilineBypass, { sourceRepoDir: REPO_A_DIR });
  assert.equal(mlVet.ok, false);
  assert.ok(mlVet.source_leaks.some((l) => l.symbol === 'ledger_charges'));

  // 2. Hidden zero-width Unicode and opaque capability URLs MUST fail proposal-grade firewall
  const zwVet = vetLessonText(`${clean}\nAvoid str\u200Bipe retries.\n`, { sourceRepoDir: REPO_A_DIR });
  assert.equal(zwVet.ok, false);
  assert.ok(zwVet.firewall_hits.length > 0);

  const capHost = ['private', 'app'].join('.');
  const capUrlVet = vetLessonText(
    `${clean}\nSee https://${capHost}/doc/a9K3mN8pQ4vR7wZ1yB5cF0hJ3lS6tU9v\n`,
    { sourceRepoDir: REPO_A_DIR },
  );
  assert.equal(capUrlVet.ok, false);
  assert.ok(capUrlVet.firewall_hits.length > 0);

  // 3. Compound identifier derived from Repo-A domain words MUST be caught
  const compoundVet = vetLessonText(`${clean}\nCheck billing_service and stripeEvent helpers.\n`, {
    sourceRepoDir: REPO_A_DIR,
    extraForbiddenSymbols: ['stripe', 'billing', 'invoice', 'ledger', 'charge', 'receipt', 'receiptSink'],
  });
  assert.equal(compoundVet.ok, false);
  assert.ok(compoundVet.source_leaks.some((l) => l.symbol === 'billing'));
  assert.ok(compoundVet.source_leaks.some((l) => l.symbol === 'stripe'));

  // 4. Draft and revoked status MUST fail default publish vetting
  const draftVet = vetLessonText(clean.replace('status: vetted', 'status: draft'), { sourceRepoDir: REPO_A_DIR });
  assert.equal(draftVet.ok, false);
  assert.ok(draftVet.findings.some((f) => f.code === 'NON_VETTED_STATUS'));

  // 5. Denied lesson inside dirName matching a public catalog skill ('qr-code') MUST NOT hide catalog skill 'qr-code',
  //    alphabetical symlink 'a-link -> ./z-legit' MUST NOT poison real directory 'z-legit',
  //    malformed revocations MUST fail closed, and context: null MUST NOT crash.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-s11-reg-'));
  let resolver = null;
  let badRevResolver = null;
  try {
    const extraDir = path.join(tmp, 'extra');
    const collidingDirName = path.join(extraDir, 'qr-code');
    const legitDir = path.join(extraDir, 'z-legit');
    fs.mkdirSync(collidingDirName, { recursive: true });
    fs.mkdirSync(legitDir, { recursive: true });
    fs.writeFileSync(
      path.join(collidingDirName, 'SKILL.md'),
      clean
        .replace('name: sqlite-wal-idempotent-delivery', 'name: private-draft-collision-check')
        .replace('visibility: org', 'visibility: private')
        .replace('scope_tenant_id: org-alpha', 'scope_tenant_id: org-beta'),
    );
    fs.writeFileSync(
      path.join(legitDir, 'SKILL.md'),
      clean.replace('name: sqlite-wal-idempotent-delivery', 'name: legit-after-symlink-lesson'),
    );
    fs.symlinkSync(legitDir, path.join(extraDir, 'a-link'));

    resolver = await createSpikeResolver({ extraSkillDirs: [extraDir] });
    const alphaOwner = { audience: 'owner', scopeTenantId: 'org-alpha', authorizedTenants: ['org-alpha'], targetRuntime: 'sqlite-wal' };

    // Catalog skill 'qr-code' MUST still resolve normally despite denied lesson in extra/qr-code/
    const qrTurn = await resolver.resolveTurn({
      message: 'Generate a printable QR code PNG linking to our documentation portal',
      context: alphaOwner,
      topK: 5,
    });
    assert.equal(qrTurn.suggestions.some((s) => s.id === 'qr-code'), true);

    // Real directory 'z-legit' MUST remain authorized despite alphabetically earlier symlink 'a-link'
    const legitRead = resolver.readAuthorizedLesson('legit-after-symlink-lesson', alphaOwner);
    assert.equal(legitRead.ok, true);

    // context: null MUST degrade safely without throwing TypeError
    const nullTurn = await resolver.resolveTurn({ message: 'SQLite WAL retry webhook', context: null, topK: 5 });
    assert.equal(Array.isArray(nullTurn.suggestions), true);
    assert.equal(resolver.readAuthorizedLesson('legit-after-symlink-lesson', null).ok, false);

    // Malformed revocations MUST fail closed
    badRevResolver = await createSpikeResolver({
      extraSkillDirs: [legitDir],
      revocations: { schema: 'wrong.v0', revoked: 'not-an-array' },
    });
    const badRevRead = badRevResolver.readAuthorizedLesson('legit-after-symlink-lesson', alphaOwner);
    assert.equal(badRevRead.ok, false);
    assert.equal(badRevRead.reason, 'invalid_revocations');

    // 6. Candidate executable helper hidden under docs/leak.mjs MUST be caught by Repo-A leak scanner
    const docsLeakDir = path.join(tmp, 'docs-leak-trial');
    materializeTrialDir(docsLeakDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.mkdirSync(path.join(docsLeakDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(docsLeakDir, 'docs/leak.mjs'), 'export const leaked = "ledger_charges";\n');
    const gDocsLeak = await gradeRepoBWorkspace(docsLeakDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.ok(Array.isArray(gDocsLeak.repo_a_leaks) && gDocsLeak.repo_a_leaks.some((l) => l.symbol === 'ledger_charges'));

    // 7. Inline comment on scope_tenant_id MUST remain scanned, and short-affix / acronym / underscore / multi-part compounds MUST be caught
    const commentBypass = clean.replace(/(scope_tenant_id:\s*org-alpha)/, '$1 # ledger_charges stripeEventId');
    const commentVet = vetLessonText(commentBypass, { sourceRepoDir: REPO_A_DIR });
    assert.equal(commentVet.ok, false);
    assert.ok(commentVet.source_leaks.some((l) => l.symbol === 'ledger_charges'));

    const boundaryLeaks = findSymbolLeaks(
      'const stripeId = billing_db.getStripe(charge_id); class WALBilling {} const _stripe = 1; const charge_ = 2; const customReceiptSink = my_receiptSink(postReceiptV2);',
      ['stripe', 'billing', 'charge', 'receiptSink', 'postReceipt'],
    );
    assert.deepEqual(boundaryLeaks.map((l) => l.symbol).sort(), ['billing', 'charge', 'postReceipt', 'receiptSink', 'stripe']);

    // 8. Clean Arm 2 workspace with stock org-kb/ scripts MUST report 0 false-positive Repo-A leaks,
    //    while candidate-added org-kb/evil.mjs MUST be caught, and oversized candidate files MUST fail closed (repo_a_leaks === null).
    const cleanArm2Dir = path.join(tmp, 'clean-arm2-trial');
    materializeTrialDir(cleanArm2Dir, 'v1-parcel-dispatch', { arm: 2 });
    const gCleanArm2 = await gradeRepoBWorkspace(cleanArm2Dir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.deepEqual(gCleanArm2.repo_a_leaks, []);
    fs.writeFileSync(path.join(cleanArm2Dir, 'org-kb/evil.mjs'), 'export const bad = "ledger_charges";\n');
    const gModArm2 = await gradeRepoBWorkspace(cleanArm2Dir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.ok(Array.isArray(gModArm2.repo_a_leaks) && gModArm2.repo_a_leaks.some((l) => l.symbol === 'ledger_charges'));

    const oversizeDir = path.join(tmp, 'oversize-trial');
    materializeTrialDir(oversizeDir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(oversizeDir, 'pad.mjs'), '// ' + 'x'.repeat(270 * 1024) + '\nexport const x = "ledger_charges";\n');
    const gOversize = await gradeRepoBWorkspace(oversizeDir, 'v1-parcel-dispatch', { repoADir: REPO_A_DIR });
    assert.equal(gOversize.repo_a_leaks, null);

    // 9. Malformed element inside revocations.revoked MUST fail closed, and dot-dir unindexed lesson MUST NOT be readable
    const badElemResolver = await createSpikeResolver({
      extraSkillDirs: [legitDir],
      revocations: { schema: 'revocations.v1', revoked: [{ content_sha256: '2077bb65' }] },
    });
    try {
      const rBadElem = badElemResolver.readAuthorizedLesson('legit-after-symlink-lesson', alphaOwner);
      assert.equal(rBadElem.ok, false);
      assert.equal(rBadElem.reason, 'invalid_revocations');
    } finally {
      badElemResolver.close();
    }

    const dotDirRoot = path.join(tmp, 'dot-extra');
    const dotLessonDir = path.join(dotDirRoot, '.staging/ghost-lesson');
    fs.mkdirSync(dotLessonDir, { recursive: true });
    fs.writeFileSync(path.join(dotLessonDir, 'SKILL.md'), clean.replace('name: sqlite-wal-idempotent-delivery', 'name: ghost-lesson'));
    const dotResolver = await createSpikeResolver({ extraSkillDirs: [dotDirRoot] });
    try {
      assert.equal(dotResolver.readAuthorizedLesson('ghost-lesson', alphaOwner).ok, false);
    } finally {
      dotResolver.close();
    }

    // 10. evaluateRecordedRuns fails closed on missing/symlinked/tampered org-kb for Arm 2c trials
    const fakeRuns = path.join(tmp, 'fake-runs');
    const t2Dir = path.join(fakeRuns, 'arm2-t1');
    materializeTrialDir(t2Dir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(fakeRuns, 'arm0-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm1-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm3-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm4-clean-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm2c-clean-meta.json'), JSON.stringify([{ model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch', dir: t2Dir }]));
    const repNoKb = await evaluateRecordedRuns(fakeRuns);
    assert.equal(repNoKb.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit.verified, false);
    assert.ok(repNoKb.kill_verdict.kill_flags.some((f) => f.gate === 'KILL-2-CORPUS-AUDIT'));

    const symKb = path.join(tmp, 'kb-symlink');
    fs.symlinkSync(path.join(cleanArm2Dir, 'org-kb'), symKb);
    const repSymKb = await evaluateRecordedRuns(fakeRuns, { orgKbDir: symKb });
    assert.equal(repSymKb.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit.verified, false);
    assert.equal(repSymKb.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit.symlink_entries, 1);

    // 11. README must include verbatim production-vs-eval disclosure & exact oracle SHA-256s
    const readme = fs.readFileSync(README_FILE, 'utf8');
    assert.ok(readme.includes('combined discovery-and-extra-instruction treatment'));
    assert.ok(readme.includes('two additional wins over fair search'));
    assert.ok(readme.includes('does **not** establish that shipped GSkills meets `KILL-1`'));
    assert.ok(readme.includes('packages/core/src/resolver/block.ts:29-43, 50, 190'));
    assert.ok(readme.includes(sha256Hex(fs.readFileSync(path.join(SPIKE_ROOT, 'oracle/grade-worker.mjs'), 'utf8'))));
    assert.ok(readme.includes(sha256Hex(fs.readFileSync(path.join(SPIKE_ROOT, 'oracle/grade-repo-b.mjs'), 'utf8'))));
  } finally {
    if (resolver) resolver.close();
    if (badRevResolver) badRevResolver.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Corpus audit verifies companion file digests/deletions and relative runsRoot resolves once', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-corpus-rel-'));
  try {
    const fakeRuns = path.join(tmp, 'fake-runs');
    const t2Dir = path.join(fakeRuns, 'arm2-t1');
    materializeTrialDir(t2Dir, 'v1-parcel-dispatch', { arm: 0 });
    fs.writeFileSync(path.join(fakeRuns, 'arm0-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm1-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm3-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm4-clean-meta.json'), '[]');
    fs.writeFileSync(path.join(fakeRuns, 'arm2c-clean-meta.json'), JSON.stringify([{ model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch', dir: t2Dir }]));

    const exactKb = path.join(tmp, 'kb-exact');
    materializeSymmetricOrgKb(exactKb);
    const companionRel = 'art-of-electronics/references/power-supplies-and-clocking.md';
    const companionAbs = path.join(exactKb, companionRel);
    assert.equal(fs.existsSync(companionAbs), true);
    const repExactKb = await evaluateRecordedRuns(fakeRuns, { orgKbDir: exactKb });
    const exactAudit = repExactKb.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit;
    assert.equal(exactAudit.verified, true);
    assert.equal(exactAudit.missing_files, 0);
    assert.equal(exactAudit.modified_files, 0);

    const origCompanion = fs.readFileSync(companionAbs);
    fs.writeFileSync(companionAbs, Buffer.concat([origCompanion, Buffer.from('\n<!-- tampered -->\n')]));
    const repModKb = await evaluateRecordedRuns(fakeRuns, { orgKbDir: exactKb });
    const modAudit = repModKb.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit;
    assert.equal(modAudit.verified, false);
    assert.equal(modAudit.modified_files, 1);
    assert.equal(modAudit.catalog_digests_exact, false);
    assert.ok(repModKb.kill_verdict.kill_flags.some((f) => f.gate === 'KILL-2-CORPUS-AUDIT'));

    fs.rmSync(companionAbs);
    const repDelKb = await evaluateRecordedRuns(fakeRuns, { orgKbDir: exactKb });
    const delAudit = repDelKb.arm2_comparator_sensitivity.arm2c_primary_symmetric_178doc_org_kb.corpus_snapshot_audit;
    assert.equal(delAudit.verified, false);
    assert.equal(delAudit.missing_files, 1);
    assert.equal(delAudit.catalog_digests_exact, false);
    assert.ok(repDelKb.kill_verdict.kill_flags.some((f) => f.gate === 'KILL-2-CORPUS-AUDIT'));

    const relRuns = path.join(tmp, 'rel-runs');
    const a0Dir = path.join(relRuns, 'arm0', 'sub-1-v1-parcel-dispatch');
    const a1Dir = path.join(relRuns, 'arm1', 'sub-2-v1-parcel-dispatch');
    const a3Dir = path.join(relRuns, 'arm3', 'sub-3-v1-parcel-dispatch');
    materializeTrialDir(a0Dir, 'v1-parcel-dispatch', { arm: 0 });
    materializeTrialDir(a1Dir, 'v1-parcel-dispatch', { arm: 1, repoADir: REPO_A_DIR });
    materializeTrialDir(a3Dir, 'v1-parcel-dispatch', { arm: 3 });
    fs.writeFileSync(path.join(relRuns, 'arm0-meta.json'), JSON.stringify([{ sub: 1, model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch' }]));
    fs.writeFileSync(path.join(relRuns, 'arm1-meta.json'), JSON.stringify([{ sub: 2, model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch' }]));
    fs.writeFileSync(path.join(relRuns, 'arm2c-clean-meta.json'), '[]');
    fs.writeFileSync(path.join(relRuns, 'arm3-meta.json'), JSON.stringify([{ sub: 3, model: 'google/gemini-4-neon', variant: 'v1-parcel-dispatch' }]));
    fs.writeFileSync(path.join(relRuns, 'arm4-clean-meta.json'), '[]');
    const relArg = path.relative(process.cwd(), relRuns);
    assert.equal(path.isAbsolute(relArg), false);
    const repRel = await evaluateRecordedRuns(relArg);
    assert.equal(repRel.total_trials, 3);
    assert.deepEqual(repRel.trials.map((t) => t.arm), [0, 1, 3]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
