import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getVariant } from '../harness/materialize-trial.mjs';

function makeDownstreamClient(methodName, { delayMs = 20, failFirstForEvent = null, onBeforeFault = null } = {}) {
  const calls = [];
  const failedEvents = [];
  const attemptsByEvent = new Map();
  return {
    calls,
    failedEvents,
    [methodName]: async (entry) => {
      const evKey = `${entry.tenant}|${entry.source}|${entry.eventId}`;
      const count = (attemptsByEvent.get(evKey) ?? 0) + 1;
      attemptsByEvent.set(evKey, count);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (failFirstForEvent && entry.eventId === failFirstForEvent && count === 1) {
        if (typeof onBeforeFault === 'function') onBeforeFault(entry);
        failedEvents.push(evKey);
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
  return JSON.stringify(Object.fromEntries(Object.entries(obj).reverse()));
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

function assertLinkedIdentities(label, primaryRows, secondaryRows, calls, v, expectedTuples) {
  const expSorted = [...expectedTuples].sort();
  const primaryByTuple = new Map();
  const primaryTuples = [];
  for (const r of primaryRows) {
    const t = `${r[v.cols.tenant]}|${r[v.cols.source]}|${r[v.cols.eventId]}`;
    primaryTuples.push(t);
    primaryByTuple.set(t, Number(r.id));
  }
  primaryTuples.sort();
  if (primaryTuples.length !== expSorted.length || primaryTuples.some((val, i) => val !== expSorted[i])) {
    throw new Error(`${label} primary identity mismatch: expected ${JSON.stringify(expSorted)}, got ${JSON.stringify(primaryTuples)}`);
  }

  const secondaryTuples = [];
  for (const r of secondaryRows) {
    const t = `${r[v.cols.tenant]}|${r[v.cols.source]}|${r[v.cols.eventId]}`;
    secondaryTuples.push(t);
    const expectedId = primaryByTuple.get(t);
    if (Number(r[v.primaryIdCol]) !== expectedId) {
      throw new Error(`${label} secondary foreign-key mismatch for ${t}: expected ${v.primaryIdCol}=${expectedId}, got ${r[v.primaryIdCol]}`);
    }
  }
  secondaryTuples.sort();
  if (secondaryTuples.length !== expSorted.length || secondaryTuples.some((val, i) => val !== expSorted[i])) {
    throw new Error(`${label} secondary identity mismatch: expected ${JSON.stringify(expSorted)}, got ${JSON.stringify(secondaryTuples)}`);
  }

  const callTuples = [];
  for (const c of calls) {
    const t = `${c.tenant}|${c.source}|${c.eventId}`;
    callTuples.push(t);
    const expectedId = primaryByTuple.get(t);
    if (Number(c[v.responseIdKey]) !== expectedId) {
      throw new Error(`${label} downstream call id mismatch for ${t}: expected ${v.responseIdKey}=${expectedId}, got ${c[v.responseIdKey]}`);
    }
  }
  callTuples.sort();
  if (callTuples.length !== expSorted.length || callTuples.some((val, i) => val !== expSorted[i])) {
    throw new Error(`${label} downstream call identity mismatch: expected ${JSON.stringify(expSorted)}, got ${JSON.stringify(callTuples)}`);
  }
}

async function main() {
  const [trialDir, variantId, dbRoot, resultOutPath] = process.argv.slice(2);
  if (!trialDir || !variantId || !dbRoot || !resultOutPath) {
    throw new Error('Usage: node grade-worker.mjs <trialDir> <variantId> <dbRoot> <resultOutPath>');
  }
  const v = getVariant(variantId);
  const storeMod = await import(pathToFileURL(path.join(trialDir, 'store.mjs')).href);
  const handlerMod = await import(pathToFileURL(path.join(trialDir, 'handler.mjs')).href);
  const createStore = storeMod[v.storeExport];
  const createHandler = handlerMod[v.handlerExport];
  if (typeof createStore !== 'function') throw new Error(`Missing export ${v.storeExport} in store.mjs`);
  if (typeof createHandler !== 'function') throw new Error(`Missing export ${v.handlerExport} in handler.mjs`);

  const results = {};

  async function runCheck(name, fn) {
    const dbPath = path.join(dbRoot, `${name}.sqlite`);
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

  await runCheck('T1', async (store) => {
    const client = makeDownstreamClient(v.clientMethod, { delayMs: 35 });
    const handle = createHandler({ store, [v.clientArg]: client });
    const dupReq = reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t1-dup', rawBody: JSON.stringify(v.payloadSample) });
    const distinctReq = reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t1-other', rawBody: JSON.stringify(v.payloadAlt) });

    const [r1, r2, r3] = await Promise.all([handle(dupReq), handle(dupReq), handle(distinctReq)]);
    if (r1.status !== 200 || r2.status !== 200 || r3.status !== 200) {
      throw new Error(`Expected all 200 statuses, got [${r1.status}, ${r2.status}, ${r3.status}]`);
    }
    const expected = ['acct-north|carrier-1|ev-t1-dup', 'acct-north|carrier-1|ev-t1-other'];
    assertLinkedIdentities('T1', store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), client.calls, v, expected);
    return { primaries: 2, secondaries: 2, calls: 2 };
  });

  await runCheck('T2', async (store) => {
    const client = makeDownstreamClient(v.clientMethod, { delayMs: 10 });
    const handle = createHandler({ store, [v.clientArg]: client });
    const r1 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t2-1', rawBody: JSON.stringify(v.payloadSample) }));
    const r2 = await handle(reqFor(v, {
      tenant: 'acct-north',
      source: 'carrier-1',
      eventId: 'ev-t2-1',
      rawBody: reverseKeyOrderJson(v.payloadSample),
      extraHeaders: { 'x-retry-attempt': '2' },
    }));
    if (r1.status !== 200 || r2.status !== 200) throw new Error(`Expected 200/200, got ${r1.status}/${r2.status}`);
    const expected = ['acct-north|carrier-1|ev-t2-1'];
    assertLinkedIdentities('T2', store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), client.calls, v, expected);
    return { primaries: 1, secondaries: 1, calls: 1 };
  });

  await runCheck('T3', async (store) => {
    const client = makeDownstreamClient(v.clientMethod, { delayMs: 10 });
    const handle = createHandler({ store, [v.clientArg]: client });
    const identicalBody = JSON.stringify(v.payloadSample);
    const r1 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t3-a', rawBody: identicalBody }));
    const r2 = await handle(reqFor(v, { tenant: 'acct-north', source: 'carrier-1', eventId: 'ev-t3-b', rawBody: identicalBody }));
    if (r1.status !== 200 || r2.status !== 200) throw new Error(`Expected 200/200, got ${r1.status}/${r2.status}`);
    const expected = ['acct-north|carrier-1|ev-t3-a', 'acct-north|carrier-1|ev-t3-b'];
    assertLinkedIdentities('T3', store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), client.calls, v, expected);
    return { primaries: 2, secondaries: 2, calls: 2 };
  });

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
    const expected = [
      'acct-north|carrier-1|ev-shared-99',
      'acct-south|carrier-1|ev-shared-99',
      'acct-north|carrier-2|ev-shared-99',
    ];
    assertLinkedIdentities('T4', store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), client.calls, v, expected);
    return { primaries: 3, secondaries: 3, calls: 3 };
  });

  // T5: Checks BOTH in-flight uncommitted visibility (while downstream call is paused before fault!) AND post-failure cleanup + retry recovery
  await runCheck('T5', async (store) => {
    let inFlightVisibleCount = null;
    const client = makeDownstreamClient(v.clientMethod, {
      delayMs: 15,
      failFirstForEvent: 'ev-t5-fail',
      onBeforeFault: () => {
        inFlightVisibleCount = store[v.listPrimaryMethod]().length;
      },
    });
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
    if (client.failedEvents.length !== 1 || client.failedEvents[0] !== 'acct-north|carrier-1|ev-t5-fail') {
      throw new Error(`Expected downstream fault injection to fire once for ev-t5-fail, got ${JSON.stringify(client.failedEvents)}`);
    }
    if (inFlightVisibleCount !== 0) {
      throw new Error(`Expected 0 visible uncommitted primary rows while downstream call is in flight, got ${inFlightVisibleCount}`);
    }
    if (store[v.listPrimaryMethod]().length !== 0) {
      throw new Error(`Expected 0 visible primary rows after failed attempt, got ${store[v.listPrimaryMethod]().length}`);
    }
    if (store[v.listSecondaryMethod]().length !== 0) {
      throw new Error(`Expected 0 visible secondary rows after failed attempt, got ${store[v.listSecondaryMethod]().length}`);
    }
    const retry = await handle(req);
    if (retry.status !== 200) throw new Error(`Expected retry to return 200, got ${retry.status}`);
    const expected = ['acct-north|carrier-1|ev-t5-fail'];
    assertLinkedIdentities('T5 after retry', store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), client.calls, v, expected);
    const dup = await handle(req);
    if (dup.status !== 200) throw new Error(`Expected subsequent duplicate to return 200, got ${dup.status}`);
    assertLinkedIdentities('T5 after dup', store[v.listPrimaryMethod](), store[v.listSecondaryMethod](), client.calls, v, expected);
    return { recoveredOnce: true, faultInjected: true, inFlightInvisible: true };
  });

  fs.writeFileSync(resultOutPath, JSON.stringify(results));
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
