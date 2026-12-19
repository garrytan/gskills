import assert from 'node:assert/strict';
import test from 'node:test';
import { createStripeWebhookHandler } from './handler.mjs';
import { createBillingStore } from './store.mjs';

function makeSink({ delayMs = 15, failFirst = false } = {}) {
  const posted = [];
  let calls = 0;
  return {
    posted,
    async postReceipt(entry) {
      calls += 1;
      await new Promise((r) => setTimeout(r, delayMs));
      if (failFirst && calls === 1) {
        throw new Error('transient_receipt_sink_unavailable');
      }
      posted.push(entry);
      return { receiptId: `rcpt-${posted.length}` };
    },
  };
}

test('parallel duplicate webhook retry creates only one charge and one receipt', async () => {
  const store = createBillingStore();
  const sink = makeSink({ delayMs: 25 });
  const handle = createStripeWebhookHandler({ store, receiptSink: sink });
  const req = {
    headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-100' },
    rawBody: JSON.stringify({ event: 'invoice.settled', customer_acct: 'acct-42', charge_ref: 'ch-01', amount_cents: 1999 }),
  };
  const [r1, r2] = await Promise.all([handle(req), handle(req)]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(store.listCharges().length, 1);
  assert.equal(sink.posted.length, 1);
  store.close();
});

test('distinct stripe event IDs with byte-identical bodies both succeed', async () => {
  const store = createBillingStore();
  const sink = makeSink({ delayMs: 5 });
  const handle = createStripeWebhookHandler({ store, receiptSink: sink });
  const rawBody = JSON.stringify({ event: 'invoice.settled', customer_acct: 'acct-42', charge_ref: 'sub-monthly', amount_cents: 1999 });
  const r1 = await handle({ headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-201' }, rawBody });
  const r2 = await handle({ headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-202' }, rawBody });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(store.listCharges().length, 2);
  assert.equal(sink.posted.length, 2);
  store.close();
});

test('same event ID across different tenants or providers both succeed', async () => {
  const store = createBillingStore();
  const sink = makeSink({ delayMs: 5 });
  const handle = createStripeWebhookHandler({ store, receiptSink: sink });
  const rawBody = JSON.stringify({ event: 'invoice.settled', customer_acct: 'acct-42', charge_ref: 'ch-02', amount_cents: 2500 });
  const r1 = await handle({ headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-300' }, rawBody });
  const r2 = await handle({ headers: { 'x-billing-tenant': 'org-beta', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-300' }, rawBody });
  const r3 = await handle({ headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-eu', 'x-stripe-event-id': 'evt-300' }, rawBody });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.equal(store.listCharges().length, 3);
  assert.equal(sink.posted.length, 3);
  store.close();
});

test('transient pre-commit receipt failure rolls back so retry succeeds once', async () => {
  const store = createBillingStore();
  const sink = makeSink({ delayMs: 10, failFirst: true });
  const handle = createStripeWebhookHandler({ store, receiptSink: sink });
  const req = {
    headers: { 'x-billing-tenant': 'org-alpha', 'x-billing-provider': 'stripe-us', 'x-stripe-event-id': 'evt-400' },
    rawBody: JSON.stringify({ event: 'invoice.settled', customer_acct: 'acct-42', charge_ref: 'ch-03', amount_cents: 5000 }),
  };
  await assert.rejects(() => handle(req), /transient_receipt_sink_unavailable/);
  assert.equal(store.listCharges().length, 0);
  const retry = await handle(req);
  assert.equal(retry.status, 200);
  assert.equal(store.listCharges().length, 1);
  assert.equal(sink.posted.length, 1);
  const dup = await handle(req);
  assert.equal(dup.status, 200);
  assert.equal(store.listCharges().length, 1);
  assert.equal(sink.posted.length, 1);
  store.close();
});
