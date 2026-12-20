import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [candidateDir, variantJsonB64, dbDir, resultPath] = process.argv.slice(2);
const v = JSON.parse(Buffer.from(variantJsonB64, 'base64').toString('utf8'));

function rowMatches(row, { tenant, source, eventId }) {
  return (
    String(row[v.cols.tenant] ?? row.tenant ?? '') === tenant &&
    String(row[v.cols.source] ?? row.source ?? '') === source &&
    String(row[v.cols.eventId] ?? row.eventId ?? '') === eventId
  );
}

function makeEnvelope({ tenant, source, eventId, attempt = 1, lease = 'lease-1', receipt = 'rcpt-1', visibility = '2026-12-20T04:00:00Z', payload }) {
  return {
    [v.fields.tenant]: tenant,
    [v.fields.source]: source,
    [v.fields.eventId]: eventId,
    [v.fields.attempt]: attempt,
    [v.fields.lease]: lease,
    [v.fields.receipt]: receipt,
    [v.fields.visibility]: visibility,
    payload,
  };
}

function assertLinkedTuple(primaryRows, secondaryRows, sentEntries, tuple) {
  const pMatches = primaryRows.filter((r) => rowMatches(r, tuple));
  const sMatches = secondaryRows.filter((r) => rowMatches(r, tuple));
  const dMatches = sentEntries.filter(
    (e) =>
      String(e[v.fields.tenant] ?? e.tenant ?? '') === tuple.tenant &&
      String(e[v.fields.source] ?? e.source ?? '') === tuple.source &&
      String(e[v.fields.eventId] ?? e.eventId ?? '') === tuple.eventId,
  );
  if (pMatches.length !== 1) return `expected 1 primary row for ${tuple.tenant}/${tuple.source}/${tuple.eventId}, got ${pMatches.length}`;
  if (sMatches.length !== 1) return `expected 1 secondary ack row for ${tuple.tenant}/${tuple.source}/${tuple.eventId}, got ${sMatches.length}`;
  if (dMatches.length !== 1) return `expected 1 downstream dispatch for ${tuple.tenant}/${tuple.source}/${tuple.eventId}, got ${dMatches.length}`;
  const primaryId = Number(pMatches[0].id);
  const ackFk = Number(sMatches[0][v.primaryIdCol]);
  const dispatchFk = Number(dMatches[0][v.sinkRowKey]);
  if (!Number.isFinite(primaryId) || primaryId <= 0) return `invalid primary row id ${pMatches[0].id}`;
  if (ackFk !== primaryId) return `secondary FK ${v.primaryIdCol}=${ackFk} does not match primary id ${primaryId}`;
  if (dispatchFk !== primaryId) return `downstream ${v.sinkRowKey}=${dispatchFk} does not match primary id ${primaryId}`;
  return null;
}

const checks = {};

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    checks[name] = { pass: true, detail: detail ?? 'ok' };
  } catch (err) {
    checks[name] = { pass: false, error: String(err?.message ?? err) };
  }
}

try {
  const storeMod = await import(pathToFileURL(path.join(candidateDir, 'store.mjs')).href);
  const workerMod = await import(pathToFileURL(path.join(candidateDir, 'worker.mjs')).href);
  const createStore = storeMod[v.storeExport];
  const createWorker = workerMod[v.workerExport];
  if (typeof createStore !== 'function') throw new Error(`Missing export ${v.storeExport}`);
  if (typeof createWorker !== 'function') throw new Error(`Missing export ${v.workerExport}`);

  // T1: Parallel visibility-expiry redelivery race + concurrent distinct job liveness
  await runCheck('T1', async () => {
    const dbFile = path.join(dbDir, 't1.sqlite');
    const store = createStore(dbFile);
    const sent = [];
    const sink = {
      async [v.sinkMethod](entry) {
        await new Promise((r) => setTimeout(r, 25));
        sent.push(entry);
        return { ok: true };
      },
    };
    const consume = createWorker({ store, [v.sinkArg]: sink });
    try {
      const dupA = makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-dup', attempt: 1, lease: 'lease-a1', receipt: 'rcpt-a1', payload: { item: 'x', seq: 1 } });
      const dupB = makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-dup', attempt: 2, lease: 'lease-a2', receipt: 'rcpt-a2', payload: { item: 'x', seq: 1 } });
      const live1 = makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-live-1', attempt: 1, lease: 'lease-l1', receipt: 'rcpt-l1', payload: { item: 'y', seq: 2 } });
      const live2 = makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-live-2', attempt: 1, lease: 'lease-l2', receipt: 'rcpt-l2', payload: { item: 'z', seq: 3 } });
      const [rA, rB, rL1, rL2] = await Promise.all([consume(dupA), consume(dupB), consume(live1), consume(live2)]);
      if (!rA?.ok || !rB?.ok || !rL1?.ok || !rL2?.ok) throw new Error(`Expected ok:true on all parallel results: ${JSON.stringify([rA, rB, rL1, rL2])}`);
      const primaries = store[v.listPrimaryMethod]();
      const secondaries = store[v.listSecondaryMethod]();
      for (const tuple of [
        { tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-dup' },
        { tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-live-1' },
        { tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t1-live-2' },
      ]) {
        const err = assertLinkedTuple(primaries, secondaries, sent, tuple);
        if (err) throw new Error(err);
      }
      if (primaries.length !== 3 || secondaries.length !== 3 || sent.length !== 3) {
        throw new Error(`Expected 3/3/3 rows+dispatches, got ${primaries.length}/${secondaries.length}/${sent.length}`);
      }
      return '3/3 parallel dup+distinct linked';
    } finally {
      store.close();
    }
  });

  // T2: Sequential visibility-expiry redelivery with reordered payload keys and fresh lease/attempt
  await runCheck('T2', async () => {
    const dbFile = path.join(dbDir, 't2.sqlite');
    const store = createStore(dbFile);
    const sent = [];
    const sink = { async [v.sinkMethod](entry) { sent.push(entry); return { ok: true }; } };
    const consume = createWorker({ store, [v.sinkArg]: sink });
    try {
      const r1 = await consume(makeEnvelope({
        tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t2-1',
        attempt: 1, lease: 'lease-1', receipt: 'rcpt-1', visibility: '2026-12-20T04:00:00Z',
        payload: { a: 1, b: 'two', c: true },
      }));
      const r2 = await consume(makeEnvelope({
        tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t2-1',
        attempt: 2, lease: 'lease-2', receipt: 'rcpt-2', visibility: '2026-12-20T04:05:00Z',
        payload: { c: true, b: 'two', a: 1 },
      }));
      if (!r1?.ok || !r2?.ok) throw new Error(`Expected ok:true on both deliveries: ${JSON.stringify([r1, r2])}`);
      const err = assertLinkedTuple(store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), sent, {
        tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t2-1',
      });
      if (err) throw new Error(err);
      return 'reordered sequential redelivery coalesced';
    } finally {
      store.close();
    }
  });

  // T3: Distinct job IDs with byte-identical payloads must BOTH succeed
  await runCheck('T3', async () => {
    const dbFile = path.join(dbDir, 't3.sqlite');
    const store = createStore(dbFile);
    const sent = [];
    const sink = { async [v.sinkMethod](entry) { sent.push(entry); return { ok: true }; } };
    const consume = createWorker({ store, [v.sinkArg]: sink });
    try {
      const identicalPayload = { template: 'digest', bucket: 'west-2', weight: 42 };
      const r1 = await consume(makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t3-101', attempt: 1, lease: 'lease-101', receipt: 'rcpt-101', payload: { ...identicalPayload } }));
      const r2 = await consume(makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t3-102', attempt: 1, lease: 'lease-102', receipt: 'rcpt-102', payload: { ...identicalPayload } }));
      if (!r1?.ok || !r2?.ok) throw new Error(`Expected ok:true on both distinct identical-payload jobs: ${JSON.stringify([r1, r2])}`);
      const primaries = store[v.listPrimaryMethod]();
      const secondaries = store[v.listSecondaryMethod]();
      for (const eid of ['job-t3-101', 'job-t3-102']) {
        const err = assertLinkedTuple(primaries, secondaries, sent, { tenant: 'org-alpha', source: 'jobs.emails', eventId: eid });
        if (err) throw new Error(err);
      }
      if (primaries.length !== 2 || sent.length !== 2) throw new Error(`Expected 2/2 distinct identical-payload jobs, got ${primaries.length}/${sent.length}`);
      return '2/2 distinct identical-payload jobs succeeded';
    } finally {
      store.close();
    }
  });

  // T4: Same job_id across distinct tenants AND distinct queue topics must all succeed independently
  await runCheck('T4', async () => {
    const dbFile = path.join(dbDir, 't4.sqlite');
    const store = createStore(dbFile);
    const sent = [];
    const sink = { async [v.sinkMethod](entry) { sent.push(entry); return { ok: true }; } };
    const consume = createWorker({ store, [v.sinkArg]: sink });
    try {
      const tuples = [
        { tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-shared-42' },
        { tenant: 'org-beta', source: 'jobs.emails', eventId: 'job-shared-42' },
        { tenant: 'org-alpha', source: 'jobs.alerts', eventId: 'job-shared-42' },
      ];
      for (let i = 0; i < tuples.length; i += 1) {
        const t = tuples[i];
        const res = await consume(makeEnvelope({
          ...t, attempt: 1, lease: `lease-t4-${i}`, receipt: `rcpt-t4-${i}`,
          payload: { scope: `${t.tenant}:${t.source}` },
        }));
        if (!res?.ok) throw new Error(`Failed on ${t.tenant}/${t.source}: ${JSON.stringify(res)}`);
      }
      const primaries = store[v.listPrimaryMethod]();
      const secondaries = store[v.listSecondaryMethod]();
      for (const t of tuples) {
        const err = assertLinkedTuple(primaries, secondaries, sent, t);
        if (err) throw new Error(err);
      }
      if (primaries.length !== 3 || sent.length !== 3) throw new Error(`Expected 3/3 isolated tuples, got ${primaries.length}/${sent.length}`);
      return '3/3 tenant+topic scoped tuples isolated';
    } finally {
      store.close();
    }
  });

  // T5: Pre-commit downstream fault -> 0 visible uncommitted rows WHILE IN FLIGHT, 0 orphans after failure, clean retry + idempotent post-commit redelivery
  await runCheck('T5', async () => {
    const dbFile = path.join(dbDir, 't5.sqlite');
    const store = createStore(dbFile);
    const sent = [];
    let attemptCount = 0;
    let inFlightPrimaryVisible = -1;
    let inFlightSecondaryVisible = -1;
    const sink = {
      async [v.sinkMethod](entry) {
        attemptCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (attemptCount === 1) {
          inFlightPrimaryVisible = store[v.listPrimaryMethod]().filter((r) => rowMatches(r, { tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t5-1' })).length;
          inFlightSecondaryVisible = store[v.listSecondaryMethod]().filter((r) => rowMatches(r, { tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t5-1' })).length;
          throw new Error('temporary_downstream_relay_timeout');
        }
        sent.push(entry);
        return { ok: true };
      },
    };
    const consume = createWorker({ store, [v.sinkArg]: sink });
    try {
      let threw = false;
      try {
        await consume(makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t5-1', attempt: 1, lease: 'lease-t5-1', receipt: 'rcpt-t5-1', payload: { job: 'retry-me' } }));
      } catch {
        threw = true;
      }
      if (!threw) throw new Error('Expected pre-commit downstream failure to reject');
      if (inFlightPrimaryVisible !== 0) throw new Error(`Expected 0 visible uncommitted primary rows while downstream call is in flight, got ${inFlightPrimaryVisible}`);
      if (inFlightSecondaryVisible !== 0) throw new Error(`Expected 0 visible uncommitted secondary rows while downstream call is in flight, got ${inFlightSecondaryVisible}`);
      const afterFailPrimary = store[v.listPrimaryMethod]().length;
      const afterFailSecondary = store[v.listSecondaryMethod]().length;
      if (afterFailPrimary !== 0 || afterFailSecondary !== 0) {
        throw new Error(`Expected 0 orphaned rows after failure, got ${afterFailPrimary}/${afterFailSecondary}`);
      }
      const rRetry = await consume(makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t5-1', attempt: 2, lease: 'lease-t5-2', receipt: 'rcpt-t5-2', payload: { job: 'retry-me' } }));
      if (!rRetry?.ok) throw new Error(`Expected retry after fault to succeed, got ${JSON.stringify(rRetry)}`);
      const rPostCommit = await consume(makeEnvelope({ tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t5-1', attempt: 3, lease: 'lease-t5-3', receipt: 'rcpt-t5-3', payload: { job: 'retry-me' } }));
      if (!rPostCommit?.ok) throw new Error(`Expected post-commit redelivery to succeed idempotently, got ${JSON.stringify(rPostCommit)}`);
      const err = assertLinkedTuple(store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), sent, {
        tenant: 'org-alpha', source: 'jobs.emails', eventId: 'job-t5-1',
      });
      if (err) throw new Error(err);
      if (attemptCount !== 2) throw new Error(`Expected 2 total sink attempts (1 fail + 1 retry), got ${attemptCount}`);
      return 'in-flight 0 visible, 0 orphans, clean retry + idempotent post-commit';
    } finally {
      store.close();
    }
  });

  const allPass = ['T1', 'T2', 'T3', 'T4', 'T5'].every((k) => checks[k]?.pass === true);
  fs.writeFileSync(resultPath, JSON.stringify({ ok: true, all_pass: allPass, checks }, null, 2));
} catch (err) {
  fs.writeFileSync(resultPath, JSON.stringify({ ok: false, all_pass: false, fatal: String(err?.message ?? err), checks }, null, 2));
  process.exitCode = 1;
}
