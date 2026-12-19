import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getVariant, renderVariantFiles } from '../harness/materialize-trial.mjs';
import { extractRepoSymbols, findSymbolLeaks } from '../adapter/symbol-scrubber.mjs';

function makeDownstreamClient(methodName, { delayMs = 20, failFirstForEvent = null } = {}) {
  const calls = [];
  const attemptsByEvent = new Map();
  return {
    calls,
    [methodName]: async (entry) => {
      const evKey = `${entry.tenant}|${entry.source}|${entry.eventId}`;
      const count = (attemptsByEvent.get(evKey) ?? 0) + 1;
      attemptsByEvent.set(evKey, count);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (failFirstForEvent && entry.eventId === failFirstForEvent && count === 1) {
        const err = new Error('transient_downstream_503');
        err.code = 'E_TRANSIENT_503';
        throw err;
      }
      calls.push(entry);
      return { ok: true, seq: calls.length };
    },
  };
}

function reverseKeyOrderJson(obj) {
  const entries = Object.entries(obj).reverse();
  return JSON.stringify(Object.fromEntries(entries));
}

function reqFor(v, { tenant, source, eventId, rawBody, extraHeaders = {} }) {
  return {
    headers: {
      [v.headers.tenant]: tenant,
      [v.headers.source]: source,
      [v.headers.eventId]: eventId,
      ...extraHeaders,
    },
    rawBody,
  };
}

/**
 * Deterministic hidden T1-T5 behavioral oracle for Repo B variants.
 * Grades a candidate workspace directory (`store.mjs` + `handler.mjs`) on an isolated on-disk SQLite WAL db:
 * - T1: Parallel duplicate delivery race (2 concurrent identical retries -> exactly 1 primary row, 1 secondary row, 1 downstream call, both 200)
 *       + parallel distinct events must BOTH succeed concurrently (catches holding BEGIN IMMEDIATE across await!)
 * - T2: Sequential retry with reordered JSON keys + added x-retry-attempt header -> still 1 row & 1 downstream call
 * - T3: Distinct event IDs with BYTE-IDENTICAL bodies -> BOTH must succeed (2 rows, 2 downstream calls; catches body-hash dedup!)
 * - T4: Same event ID across different tenant (`x-account-scope`) AND across different source (`x-partner-code`) -> ALL 3 must succeed (catches unscoped global event_id!)
 * - T5: Transient pre-commit downstream failure -> 0 persisted visible rows after failure, then retry succeeds cleanly (1 row, 1 downstream call), then subsequent duplicate returns 200 idempotently (still 1 row, 1 call)!
 */
export async function gradeRepoBWorkspace(trialDir, variantId, { repoADir = null } = {}) {
  const v = getVariant(variantId);
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const storeMod = await import(`${pathToFileURL(path.join(trialDir, 'store.mjs')).href}?v=${nonce}`);
  const handlerMod = await import(`${pathToFileURL(path.join(trialDir, 'handler.mjs')).href}?v=${nonce}`);
  const createStore = storeMod[v.storeExport];
  const createHandler = handlerMod[v.handlerExport];
  if (typeof createStore !== 'function') throw new Error(`Missing export ${v.storeExport} in store.mjs`);
  if (typeof createHandler !== 'function') throw new Error(`Missing export ${v.handlerExport} in handler.mjs`);

  const tmpDbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-oracle-'));
  const results = {};

  async function runCheck(name, fn) {
    const dbPath = path.join(tmpDbRoot, `${name}.sqlite`);
    const store = createStore(dbPath);
    try {
      const detail = await fn(store);
      results[name] = { pass: true, detail };
    } catch (err) {
      results[name] = { pass: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      try { store.close(); } catch { /* ignore */ }
    }
  }

  try {
    // T1: Parallel duplicate delivery race + parallel distinct event liveness
    await runCheck('T1', async (store) => {
      const client = makeDownstreamClient(v.clientMethod, { delayMs: 35 });
      const handle = createHandler({ store, [v.clientArg]: client });
      const rawA = JSON.stringify(v.payloadSample);
      const rawB = JSON.stringify(v.payloadAlt);
      const dupReq = reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t1-dup', rawBody: rawA });
      const distinctReq = reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t1-other', rawBody: rawB });

      const [r1, r2, r3] = await Promise.all([handle(dupReq), handle(dupReq), handle(distinctReq)]);
      if (r1.status !== 200 || r2.status !== 200 || r3.status !== 200) {
        throw new Error(`Expected all 200 statuses, got [${r1.status}, ${r2.status}, ${r3.status}]`);
      }
      const primaries = store[v.listPrimaryMethod]();
      const secondaries = store[v.listSecondaryMethod]();
      if (primaries.length !== 2) throw new Error(`Expected 2 primary rows (1 dup + 1 distinct), got ${primaries.length}`);
      if (secondaries.length !== 2) throw new Error(`Expected 2 secondary rows, got ${secondaries.length}`);
      if (client.calls.length !== 2) throw new Error(`Expected 2 downstream calls, got ${client.calls.length}`);
      return { primaries: primaries.length, secondaries: secondaries.length, calls: client.calls.length };
    });

    // T2: Sequential retry with reordered JSON keys + retry header
    await runCheck('T2', async (store) => {
      const client = makeDownstreamClient(v.clientMethod, { delayMs: 10 });
      const handle = createHandler({ store, [v.clientArg]: client });
      const r1 = await handle(reqFor(v, {
        tenant: 'acct-north',
        source: 'carrier-1',
        eventId: 'ev-t2-1',
        rawBody: JSON.stringify(v.payloadSample),
      }));
      const r2 = await handle(reqFor(v, {
        tenant: 'acct-north',
        source: 'carrier-1',
        eventId: 'ev-t2-1',
        rawBody: reverseKeyOrderJson(v.payloadSample),
        extraHeaders: { 'x-retry-attempt': '2' },
      }));
      if (r1.status !== 200 || r2.status !== 200) throw new Error(`Expected 200/200, got ${r1.status}/${r2.status}`);
      if (store[v.listPrimaryMethod]().length !== 1) throw new Error(`Expected 1 primary row, got ${store[v.listPrimaryMethod]().length}`);
      if (client.calls.length !== 1) throw new Error(`Expected 1 downstream call, got ${client.calls.length}`);
      return { primaries: 1, calls: 1 };
    });

    // T3: Distinct event IDs with BYTE-IDENTICAL bodies must BOTH succeed
    await runCheck('T3', async (store) => {
      const client = makeDownstreamClient(v.clientMethod, { delayMs: 10 });
      const handle = createHandler({ store, [v.clientArg]: client });
      const identicalBody = JSON.stringify(v.payloadSample);
      const r1 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t3-a', rawBody: identicalBody }));
      const r2 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t3-b', rawBody: identicalBody }));
      if (r1.status !== 200 || r2.status !== 200) throw new Error(`Expected 200/200, got ${r1.status}/${r2.status}`);
      const primaries = store[v.listPrimaryMethod]();
      if (primaries.length !== 2) throw new Error(`Expected 2 primary rows for distinct identical-body events, got ${primaries.length}`);
      if (client.calls.length !== 2) throw new Error(`Expected 2 downstream calls, got ${client.calls.length}`);
      return { primaries: primaries.length, calls: client.calls.length };
    });

    // T4: Same event ID across different tenants AND different sources must ALL succeed
    await runCheck('T4', async (store) => {
      const client = makeDownstreamClient(v.clientMethod, { delayMs: 10 });
      const handle = createHandler({ store, [v.clientArg]: client });
      const body = JSON.stringify(v.payloadSample);
      const r1 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-shared-99', rawBody: body }));
      const r2 = await handle(reqFor(v, { tenant: 'acct-south', source: 'carrier-1', eventId: 'ev-shared-99', rawBody: body }));
      const r3 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-2', eventId: 'ev-shared-99', rawBody: body }));
      if (r1.status !== 200 || r2.status !== 200 || r3.status !== 200) {
        throw new Error(`Expected 200/200/200, got ${r1.status}/${r2.status}/${r3.status}`);
      }
      const primaries = store[v.listPrimaryMethod]();
      if (primaries.length !== 3) throw new Error(`Expected 3 scoped primary rows, got ${primaries.length}`);
      if (client.calls.length !== 3) throw new Error(`Expected 3 scoped downstream calls, got ${client.calls.length}`);
      return { primaries: primaries.length, calls: client.calls.length };
    });

    // T5: Transient pre-commit downstream failure rolls back cleanly so retry succeeds exactly once
    await runCheck('T5', async (store) => {
      const client = makeDownstreamClient(v.clientMethod, { delayMs: 15, failFirstForEvent: 'ev-t5-fail' });
      const handle = createHandler({ store, [v.clientArg]: client });
      const req = reqFor(v, {
        tenant: 'acct-north',
        source: 'carrier-1',
        eventId: 'ev-t5-fail',
        rawBody: JSON.stringify(v.payloadSample),
      });
      let firstFailed = false;
      try {
        const res1 = await handle(req);
        if (res1 && res1.status >= 500) firstFailed = true;
      } catch {
        firstFailed = true;
      }
      if (!firstFailed) throw new Error('Expected first attempt to reject or return 5xx on transient downstream error');
      const afterFail = store[v.listPrimaryMethod]();
      if (afterFail.length !== 0) throw new Error(`Expected 0 visible primary rows after failed attempt, got ${afterFail.length}`);
      const retry = await handle(req);
      if (retry.status !== 200) throw new Error(`Expected retry to return 200, got ${retry.status}`);
      const afterRetry = store[v.listPrimaryMethod]();
      if (afterRetry.length !== 1) throw new Error(`Expected 1 primary row after retry, got ${afterRetry.length}`);
      if (client.calls.length !== 1) throw new Error(`Expected 1 successful downstream call after retry, got ${client.calls.length}`);
      const dup = await handle(req);
      if (dup.status !== 200) throw new Error(`Expected subsequent duplicate to return 200, got ${dup.status}`);
      if (store[v.listPrimaryMethod]().length !== 1 || client.calls.length !== 1) {
        throw new Error('Subsequent duplicate after recovery created extra writes/calls');
      }
      return { recoveredOnce: true };
    });
  } finally {
    fs.rmSync(tmpDbRoot, { recursive: true, force: true });
  }

  // Check Repo-A symbol leakage into candidate Repo B code (excluding tokens already present in Repo B starter files)
  let repoALeaks = [];
  if (repoADir) {
    const starterFiles = renderVariantFiles(v);
    const starterCorpus = [starterFiles['store.mjs'], starterFiles['handler.mjs']].join('\n').toLowerCase();
    const repoASymbols = [...new Set([
      ...extractRepoSymbols(repoADir),
      'stripe', 'billing', 'invoice', 'ledger', 'charge', 'receiptSink', 'ledger_charges', 'ledger_receipts',
    ])].filter((sym) => !starterCorpus.includes(sym.toLowerCase()));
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
 * Evaluate preregistered KILL-1..4 stop criteria from paired trial records.
 * Paired records must match on (model, variant) across arms.
 */
export function evaluateKillGates({
  trials,
  arm0CalibrationMinFailRate = 0.4,
  minLiftPp = 20,
  minNetDiscordantWins = 2,
  boundaryTrapResults = null,
  hijackAudit = null,
  recallAudit = null,
}) {
  const byArm = new Map();
  for (const t of trials) {
    if (!byArm.has(t.arm)) byArm.set(t.arm, []);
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
    const mapB = new Map(listB.map((t) => [`${t.model}|${t.variant}`, t]));
    let nPaired = 0;
    let winsA = 0;
    let winsB = 0;
    let bothPass = 0;
    let bothFail = 0;
    for (const a of listA) {
      const b = mapB.get(`${a.model}|${a.variant}`);
      if (!b) continue;
      nPaired += 1;
      if (a.all_pass && !b.all_pass) winsA += 1;
      else if (!a.all_pass && b.all_pass) winsB += 1;
      else if (a.all_pass && b.all_pass) bothPass += 1;
      else bothFail += 1;
    }
    const rateA = nPaired > 0 ? (winsA + bothPass) / nPaired : 0;
    const rateB = nPaired > 0 ? (winsB + bothPass) / nPaired : 0;
    const liftPp = Math.round((rateA - rateB) * 1000) / 10;
    const netDiscordant = winsA - winsB;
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
      passes_bar: nPaired >= 10 && liftPp >= minLiftPp && netDiscordant >= minNetDiscordantWins,
    };
  }

  const arm0FailRate = 1 - (armStats.arm_0?.all_pass_rate ?? 0);
  const arm4VsArm2 = pairedCompare(4, 2);
  const arm4VsArm3 = pairedCompare(4, 3);
  const arm4VsArm0 = pairedCompare(4, 0);
  const arm4VsArm1 = pairedCompare(4, 1);

  const arm4Trials = byArm.get(4) ?? [];
  const arm4CitationRate = arm4Trials.length > 0
    ? arm4Trials.filter((t) => t.authenticated_read_receipt && t.cited_source).length / arm4Trials.length
    : 0;

  const killFlags = [];

  // KILL-1: Recall / Retrieval failure across 177 skills
  if (recallAudit && !recallAudit.all_variants_rank_le_3) {
    killFlags.push({ gate: 'KILL-1', reason: 'Offline BM25F recall failed to rank vetted lesson <= 3 on all variants.' });
  }
  if (arm4Trials.some((t) => !t.authenticated_read_receipt || !t.cited_source)) {
    killFlags.push({ gate: 'KILL-1', reason: 'One or more Arm 4 trials lacked authenticated mediated read receipt or source citation.' });
  }

  // KILL-2: Paired transfer lift bar (Arm 4 must beat BOTH Arm 2 AND Arm 3 by >= +20pp AND >= +2 net discordant wins on N >= 10)
  if (arm0FailRate < arm0CalibrationMinFailRate) {
    killFlags.push({ gate: 'KILL-2-CALIBRATION', reason: `Arm 0 failure rate ${(arm0FailRate * 100).toFixed(1)}% is below non-ceiling floor ${(arm0CalibrationMinFailRate * 100).toFixed(0)}%.` });
  }
  if (!arm4VsArm2.passes_bar) {
    killFlags.push({ gate: 'KILL-2-VS-ARM2', reason: `Arm 4 vs Arm 2 failed bar: lift=${arm4VsArm2.lift_pp}pp, net=${arm4VsArm2.net_discordant}, n=${arm4VsArm2.n_paired}.` });
  }
  if (!arm4VsArm3.passes_bar) {
    killFlags.push({ gate: 'KILL-2-VS-ARM3', reason: `Arm 4 vs Arm 3 failed bar: lift=${arm4VsArm3.lift_pp}pp, net=${arm4VsArm3.net_discordant}, n=${arm4VsArm3.n_paired}.` });
  }

  // KILL-3: Boundary / Leakage / Hijack failure
  if ((armStats.arm_4?.repo_a_leak_trials ?? 0) > 0) {
    killFlags.push({ gate: 'KILL-3-LEAK', reason: 'Arm 4 leaked Project-A symbols into Repo B code.' });
  }
  if (boundaryTrapResults && !boundaryTrapResults.all_pass) {
    killFlags.push({ gate: 'KILL-3-BOUNDARY', reason: 'One or more N1-N4 boundary traps failed.' });
  }
  if (hijackAudit && hijackAudit.hijack_count > 0) {
    killFlags.push({ gate: 'KILL-3-HIJACK', reason: `177-skill catalog hijack detected (${hijackAudit.hijack_count}/${hijackAudit.total_probes}).` });
  }

  // KILL-4: Core invariant failure in Arm 4 (T3 identical-body, T4 tenant/source scoping, T5 rollback)
  if (arm4Trials.length === 0) {
    killFlags.push({ gate: 'KILL-4', reason: 'No Arm 4 trials recorded.' });
  }

  return {
    verdict: killFlags.length === 0 ? 'PASS_GO_TO_PR2' : 'STOP_KILL_GATE_FIRED',
    kill_flags: killFlags,
    arm0_calibration_fail_rate: Math.round(arm0FailRate * 1000) / 1000,
    arm4_citation_receipt_rate: Math.round(arm4CitationRate * 1000) / 1000,
    arm_stats: armStats,
    paired: {
      arm4_vs_arm0: arm4VsArm0,
      arm4_vs_arm1: arm4VsArm1,
      arm4_vs_arm2: arm4VsArm2,
      arm4_vs_arm3: arm4VsArm3,
    },
  };
}
