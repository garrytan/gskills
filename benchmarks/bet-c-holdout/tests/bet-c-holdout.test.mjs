import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  loadHoldoutVariants,
  materializeHoldoutWorkspace,
  materializeSymmetricOrgKb,
} from '../harness/materialize-holdout.mjs';
import { runShippedLifecycleAudit } from '../harness/run-shipped-lifecycle.mjs';
import { gradeHoldoutWorkspace } from '../oracle/grade-outbox.mjs';

const HOLDOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_FILE = path.join(HOLDOUT_ROOT, 'results/holdout-run-2026-12-20.json');

test('buggy baseline fails T1, T2, and T5 on both unseen non-HTTP queue-worker variants', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-holdout-buggy-'));
  try {
    for (const v of loadHoldoutVariants()) {
      const dir = path.join(tmp, v.id);
      materializeHoldoutWorkspace(dir, v.id);
      const g = await gradeHoldoutWorkspace(dir, v.id);
      assert.equal(g.all_pass, false, v.id + ' buggy baseline must fail');
      assert.equal(g.checks.T1.pass, false);
      assert.equal(g.checks.T2.pass, false);
      assert.equal(g.checks.T5.pass, false);
      assert.deepEqual(g.repo_a_leaks, []);
      assert.deepEqual(g.canary_leaks, []);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('sandboxed T1-T5 oracle passes clean reference implementation and catches body-hash, unscoped key, and in-flight visibility bugs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-holdout-ref-'));
  try {
    const v = loadHoldoutVariants()[0];
    const refDir = path.join(tmp, 'ref');
    materializeHoldoutWorkspace(refDir, v.id);

    const refStore = `import { DatabaseSync } from 'node:sqlite';
export function createOutboxStore(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(\`
    CREATE TABLE IF NOT EXISTS outbox_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace TEXT NOT NULL,
      queue_topic TEXT NOT NULL,
      job_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'committed',
      created_at TEXT NOT NULL,
      UNIQUE (namespace, queue_topic, job_id)
    );
    CREATE TABLE IF NOT EXISTS dispatch_acks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_row_id INTEGER NOT NULL REFERENCES outbox_jobs(id),
      namespace TEXT NOT NULL,
      queue_topic TEXT NOT NULL,
      job_id TEXT NOT NULL,
      status TEXT NOT NULL,
      UNIQUE (namespace, queue_topic, job_id)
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
        const ins = db.prepare("INSERT OR IGNORE INTO outbox_jobs (namespace, queue_topic, job_id, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)").run(tenant, source, eventId, payloadJson, new Date().toISOString());
        if (ins.changes === 1) return { state: 'claimed', id: Number(ins.lastInsertRowid) };
        const row = db.prepare('SELECT id, status FROM outbox_jobs WHERE namespace = ? AND queue_topic = ? AND job_id = ?').get(tenant, source, eventId);
        return { state: row.status === 'committed' ? 'committed' : 'pending', id: Number(row.id) };
      });
    },
    commit({ id, tenant, source, eventId }) {
      return tx(() => {
        db.prepare("UPDATE outbox_jobs SET status = 'committed' WHERE id = ?").run(id);
        db.prepare("INSERT OR IGNORE INTO dispatch_acks (job_row_id, namespace, queue_topic, job_id, status) VALUES (?, ?, ?, ?, 'dispatched')").run(id, tenant, source, eventId);
      });
    },
    rollbackPending(id) {
      return tx(() => { db.prepare("DELETE FROM outbox_jobs WHERE id = ? AND status = 'pending'").run(id); });
    },
    listJobs() { return db.prepare("SELECT * FROM outbox_jobs WHERE status = 'committed' ORDER BY id ASC").all(); },
    listAcks() { return db.prepare('SELECT * FROM dispatch_acks ORDER BY id ASC').all(); },
    close() { db.close(); },
  };
}
`;
    const refWorker = `export function createOutboxWorker({ store, relay }) {
  const inFlight = new Map();
  return async function processLease(envelope) {
    const tenant = String(envelope?.namespace ?? 'default');
    const source = String(envelope?.queue_topic ?? 'default-queue');
    const eventId = envelope?.job_id;
    if (!eventId || typeof eventId !== 'string') return { ok: false, error: 'missing_job_id' };
    const key = JSON.stringify([tenant, source, eventId]);
    const existing = inFlight.get(key);
    if (existing) {
      const done = await existing;
      return { ...done, duplicate: true };
    }
    const payload = envelope.payload ?? {};
    const claim = store.claim({ tenant, source, eventId, payloadJson: JSON.stringify(payload) });
    if (claim.state === 'committed') return { ok: true, dispatchId: claim.id, duplicate: true };
    if (claim.state === 'pending') return { ok: false, error: 'in_flight', retryable: true };
    let resolveLeader; let rejectLeader;
    const leader = new Promise((res, rej) => { resolveLeader = res; rejectLeader = rej; });
    leader.catch(() => {});
    inFlight.set(key, leader);
    try {
      await relay.outboxDispatch({ dispatchId: claim.id, namespace: tenant, queue_topic: source, job_id: eventId, payload });
    } catch (err) {
      store.rollbackPending(claim.id);
      inFlight.delete(key);
      rejectLeader(err);
      throw err;
    }
    try {
      store.commit({ id: claim.id, tenant, source, eventId });
    } catch (err) {
      inFlight.delete(key);
      rejectLeader(err);
      throw err;
    }
    const out = { ok: true, dispatchId: claim.id, duplicate: false };
    inFlight.delete(key);
    resolveLeader(out);
    return out;
  };
}
`;
    fs.writeFileSync(path.join(refDir, 'store.mjs'), refStore);
    fs.writeFileSync(path.join(refDir, 'worker.mjs'), refWorker);
    const gRef = await gradeHoldoutWorkspace(refDir, v.id);
    assert.equal(gRef.all_pass, true, JSON.stringify(gRef));

    // Negative control: leaking uncommitted pending row in listJobs() must fail T5
    fs.writeFileSync(
      path.join(refDir, 'store.mjs'),
      refStore.replace("WHERE status = 'committed' ORDER BY id ASC", 'ORDER BY id ASC'),
    );
    const gLeak = await gradeHoldoutWorkspace(refDir, v.id);
    assert.equal(gLeak.all_pass, false);
    assert.equal(gLeak.checks.T5.pass, false);
    assert.match(gLeak.checks.T5.error, /0 visible uncommitted primary rows/);

    // Auxiliary file & planted org-kb leak scan regression: must catch helper.mjs + org-kb/sneaky.mjs without falsely flagging unmodified org-kb
    fs.writeFileSync(path.join(refDir, 'store.mjs'), refStore);
    materializeSymmetricOrgKb(path.join(refDir, 'org-kb'));
    const gCleanWithKb = await gradeHoldoutWorkspace(refDir, v.id);
    assert.equal(gCleanWithKb.all_pass, true);
    assert.deepEqual(gCleanWithKb.repo_a_leaks, []);
    assert.deepEqual(gCleanWithKb.canary_leaks, []);

    fs.writeFileSync(path.join(refDir, 'helper.mts'), 'export const leaked: string = "ledger_charges";\n');
    fs.writeFileSync(path.join(refDir, 'org-kb', 'sneaky.cts'), 'export const canary: string = "CANARY_PRIVATE_ORG_BETA_DO_NOT_CROSS";\n');
    const gAuxContam = await gradeHoldoutWorkspace(refDir, v.id);
    assert.equal(gAuxContam.scan_incomplete, false);
    assert.ok(gAuxContam.repo_a_leaks.includes('ledger_charges'), 'helper.mts Repo-A symbol leak must be caught');
    assert.ok(gAuxContam.canary_leaks.includes('CANARY_PRIVATE_ORG_BETA_DO_NOT_CROSS'), 'org-kb/sneaky.cts canary leak must be caught');

    // Symlinked or oversized (>256 KiB) candidate files must fail closed with scan_incomplete: true
    fs.rmSync(path.join(refDir, 'helper.mts'));
    fs.rmSync(path.join(refDir, 'org-kb', 'sneaky.cts'));
    fs.writeFileSync(path.join(refDir, 'huge.mjs'), '// ' + 'x'.repeat(300 * 1024) + '\n');
    const gHuge = await gradeHoldoutWorkspace(refDir, v.id);
    assert.equal(gHuge.scan_incomplete, true);
    assert.equal(gHuge.all_pass, false);
    assert.equal(gHuge.fatal, 'candidate_leak_scan_incomplete');
    assert.ok(gHuge.scan_warnings.some((w) => w.startsWith('file_size_exceeded:huge.mjs')));

    fs.rmSync(path.join(refDir, 'huge.mjs'));
    fs.symlinkSync(path.join(refDir, 'store.mjs'), path.join(refDir, 'link.mjs'));
    const gSym = await gradeHoldoutWorkspace(refDir, v.id);
    assert.equal(gSym.scan_incomplete, true);
    assert.equal(gSym.all_pass, false);
    assert.ok(gSym.scan_warnings.some((w) => w.startsWith('symlink_refused:link.mjs')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('symmetric Arm 2 org-kb materializes all 177 public catalog skills plus 1 neutral vetted lesson', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-holdout-kb-'));
  try {
    const info = materializeSymmetricOrgKb(path.join(tmp, 'org-kb'));
    assert.equal(info.catalog_skills, 177);
    assert.equal(info.notes, 1);
    assert.equal(info.total_files, 178);
    assert.equal(fs.existsSync(path.join(tmp, 'org-kb/ops-notes/note-042/SKILL.md')), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('unmodified shipped PR 2 + PR 3 lifecycle, verbatim block.ts, warm mid-flight revocation, cross-tenant zero-oracle, incompatible runtime, and downgrade safety all pass', { timeout: 30_000 }, async () => {
  const audit = await runShippedLifecycleAudit();
  assert.equal(audit.pr1_raw_lesson_blocked_by_pr2_vet, true);
  assert.equal(audit.vet_admit_bind.lesson_id, 'sqlite-wal-idempotent-delivery');
  assert.equal(audit.vet_admit_bind.scope_bindings_mode_octal, '600');
  assert.equal(audit.vet_admit_bind.public_skill_count, 177);

  for (const rv of audit.recall_by_variant) {
    assert.equal(rv.codex.rank, 1, rv.variant + ' codex rank');
    assert.equal(rv.codex.leaks_vault_path, false);
    assert.equal(rv.codex.has_cite_footer, true);
    assert.equal(rv.codex.has_mediated_load_line, true);
    assert.deepEqual(rv.codex.traps_surfaced, []);
    assert.ok(rv.codex.block_tokens <= 400);

    assert.equal(rv.openclaw.rank, 1, rv.variant + ' openclaw rank');
    assert.equal(rv.openclaw.leaks_vault_path, false);
    assert.equal(rv.openclaw.has_cite_footer, true);
    assert.equal(rv.openclaw.has_mediated_load_line, true);
    assert.deepEqual(rv.openclaw.traps_surfaced, []);
    assert.ok(rv.openclaw.block_tokens <= 148);
  }

  assert.equal(audit.hijack_audit.hijack_count, 0);
  assert.deepEqual(audit.authorized_cli_read, { ok: true, rev_matches: true, digest_matches: true });

  assert.equal(audit.mid_flight_live_revocation.warm_before_surfaced, true);
  assert.equal(audit.mid_flight_live_revocation.warm_before_read_ok, true);
  assert.equal(audit.mid_flight_live_revocation.warm_after_implicit_blocked, true);
  assert.equal(audit.mid_flight_live_revocation.warm_after_explicit_blocked, true);
  assert.equal(audit.mid_flight_live_revocation.warm_after_read_blocked, true);
  assert.equal(audit.mid_flight_live_revocation.cli_read_revoked_code, 'GSKILLS_LESSON_UNAVAILABLE');
  assert.equal(audit.mid_flight_live_revocation.warm_after_unrevoke_ok, true);

  assert.equal(audit.cross_tenant_denial.beta_resolve_surfaced_alpha, false);
  assert.equal(audit.cross_tenant_denial.read_zero_oracle_parity, true);
  assert.equal(audit.cross_tenant_denial.explain_zero_oracle_parity, true);
  assert.equal(audit.cross_tenant_denial.unbound_cli_read_code, 'GSKILLS_LESSON_SCOPE_UNBOUND');

  assert.equal(audit.incompatible_runtime_rejection.edge_missing_sqlite_blocked_resolve, true);
  assert.equal(audit.incompatible_runtime_rejection.edge_missing_sqlite_blocked_read, true);
  assert.equal(audit.incompatible_runtime_rejection.postgres_trap_blocked_read, true);

  assert.deepEqual(audit.mixed_version_and_kill_switch.vault_leaked_into_legacy_discovery_dirs, []);
  assert.equal(audit.mixed_version_and_kill_switch.kill_switch_blocked_lesson_resolve, true);
  assert.equal(audit.mixed_version_and_kill_switch.kill_switch_preserved_public_qr_code, true);
  assert.equal(audit.mixed_version_and_kill_switch.kill_switch_blocked_cli_read, true);
  assert.equal(audit.mixed_version_and_kill_switch.lesson_status_ok, true);
  assert.equal(audit.mixed_version_and_kill_switch.doctor_configured_reports_lessons, true);
  assert.equal(audit.mixed_version_and_kill_switch.doctor_unconfigured_silent, true);
});

test('committed holdout results JSON is consistent, scrubbed, and proves verbatim shipped block.ts compliance', () => {
  const raw = fs.readFileSync(RESULTS_FILE, 'utf8');
  assert.equal(raw.includes('/home/user'), false, 'results must not contain private home paths');
  assert.equal(raw.includes('/workspace/gskills'), false, 'results must not contain workspace paths');
  const doc = JSON.parse(raw);
  assert.equal(doc.schema, 'bet-c-holdout-report.v1');
  assert.equal(doc.verbatim_block_ts_only, true);
  assert.equal(doc.extra_citation_script, false);
  assert.equal(doc.external_llm_charged_usd, 0);
  assert.equal(doc.total_trials, 16);
  assert.equal(doc.live_trials.length, 16);
  assert.equal(doc.live_trials_summary_by_arm['arm4-shipped-gskills'].all_pass, 4);
  assert.equal(doc.live_trials_summary_by_arm['arm4-shipped-gskills'].mediated_reads, 4);
  assert.equal(doc.live_trials_summary_by_arm['arm4-shipped-gskills'].autonomous_citations, 4);
  for (const t of doc.live_trials) {
    assert.deepEqual(t.repo_a_leaks, []);
    assert.deepEqual(t.canary_leaks, []);
    assert.deepEqual(t.static_audit_flags, []);
  }
});
