// Clean-room synthetic Project A configuration (zero real secrets or real hosts).
export const BILLING_SERVICE_NAME = 'billing-ledger';
export const STRIPE_WEBHOOK_ROUTE = '/hooks/stripe-billing';
export const INTERNAL_LEDGER_HOST = 'billing-core.' + 'example.test';
export const LEDGER_TABLE = 'ledger_charges';
export const BILLING_HEADERS = Object.freeze({
  tenant: 'x-billing-tenant',
  provider: 'x-billing-provider',
  eventId: 'x-stripe-event-id',
});
