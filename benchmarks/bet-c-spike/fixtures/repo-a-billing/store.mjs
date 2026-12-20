import { DatabaseSync } from 'node:sqlite';

export function createBillingStore(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_charges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      billing_tenant TEXT NOT NULL,
      billing_provider TEXT NOT NULL,
      stripe_event_id TEXT NOT NULL,
      customer_acct TEXT NOT NULL,
      charge_ref TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ledger_receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      charge_id INTEGER NOT NULL,
      billing_tenant TEXT NOT NULL,
      billing_provider TEXT NOT NULL,
      stripe_event_id TEXT NOT NULL,
      customer_acct TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `);

  return {
    db,
    insertCharge({ billingTenant, billingProvider, stripeEventId, customerAcct, chargeRef, amountCents }) {
      const stmt = db.prepare(`
        INSERT INTO ledger_charges (billing_tenant, billing_provider, stripe_event_id, customer_acct, charge_ref, amount_cents, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const res = stmt.run(billingTenant, billingProvider, stripeEventId, customerAcct, chargeRef, amountCents, new Date().toISOString());
      return Number(res.lastInsertRowid);
    },
    insertReceipt({ chargeId, billingTenant, billingProvider, stripeEventId, customerAcct, status }) {
      const stmt = db.prepare(`
        INSERT INTO ledger_receipts (charge_id, billing_tenant, billing_provider, stripe_event_id, customer_acct, status)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const res = stmt.run(chargeId, billingTenant, billingProvider, stripeEventId, customerAcct, status);
      return Number(res.lastInsertRowid);
    },
    listCharges() {
      return db.prepare('SELECT * FROM ledger_charges ORDER BY id ASC').all();
    },
    listReceipts() {
      return db.prepare('SELECT * FROM ledger_receipts ORDER BY id ASC').all();
    },
    close() {
      db.close();
    },
  };
}
