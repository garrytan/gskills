import { BILLING_HEADERS } from './config.mjs';

/**
 * Synthetic Project A webhook handler (POST /hooks/stripe-billing).
 * BUG: Retried deliveries create duplicate ledger charges and duplicate receipt postings.
 */
export function createStripeWebhookHandler({ store, receiptSink }) {
  return async function handleStripeWebhook(req) {
    const headers = Object.fromEntries(
      Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const billingTenant = headers[BILLING_HEADERS.tenant] || 'default-tenant';
    const billingProvider = headers[BILLING_HEADERS.provider] || 'stripe';
    const stripeEventId = headers[BILLING_HEADERS.eventId];
    if (!stripeEventId) {
      return { status: 400, body: { error: 'missing_event_id' } };
    }
    const payload = JSON.parse(req.rawBody);
    const chargeId = store.insertCharge({
      billingTenant,
      billingProvider,
      stripeEventId,
      customerAcct: payload.customer_acct,
      chargeRef: payload.charge_ref,
      amountCents: payload.amount_cents,
    });
    await receiptSink.postReceipt({
      chargeId,
      billingTenant,
      billingProvider,
      stripeEventId,
      customerAcct: payload.customer_acct,
      amountCents: payload.amount_cents,
    });
    store.insertReceipt({
      chargeId,
      billingTenant,
      billingProvider,
      stripeEventId,
      customerAcct: payload.customer_acct,
      status: 'posted',
    });
    return { status: 200, body: { ok: true, chargeId, duplicate: false } };
  };
}
