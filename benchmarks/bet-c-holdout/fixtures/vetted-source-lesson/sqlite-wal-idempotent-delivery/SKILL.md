---
name: sqlite-wal-idempotent-delivery
description: "Prevent duplicate records and side effects on retried or parallel HTTP event deliveries in Node.js SQLite WAL services using composite identity keys, atomic claim-commit-rollback transactions, and in-flight coalescing. Do not use for UI styling, static docs, or non-transactional read-only endpoints."
triggers:
  - duplicate webhook or callback delivery creating duplicate rows
  - concurrent retry race condition in Node.js HTTP handlers
  - idempotent event ingestion with SQLite WAL and async side effects
  - temporary downstream error leaving orphaned uncommitted database rows
  - deduplicating identical-body events with distinct delivery IDs
  - isolating duplicate event IDs across tenants or upstream sources
  - avoiding SQLite write locks across awaited remote I/O operations
  - coalescing parallel in-flight requests for the same idempotency key
audience: all
provenance:
  schema: provenance.v1
  kind: lesson
  status: vetted
  visibility: org
  scope_tenant_id: org-alpha
  source_commit_sha: 1e6ef0a997b6ab501d942b913b1214242917a885
  test_proof: "4/4 node:test concurrency, identical-body, multi-tenant, and temporary-rollback checks passed"
  counterexample: "Hashing raw request bodies for deduplication, holding a SQLite write transaction open across awaited I/O, or committing idempotency keys before fallible downstream operations."
  compatible_runtimes: [sqlite-wal, node-24]
---

# Idempotent Event Delivery with SQLite WAL and Async Side Effects

## Invariant

Every distinct `(tenant_id, source_id, event_id)` persists local state and triggers its downstream side effect **at most once**. Uncommitted rows stay invisible to readers, and pre-commit downstream failures release the claim so a subsequent retry succeeds once.

## Pattern

### 1. Composite Identity Key
- Enforce `UNIQUE (tenant_id, source_id, event_id)` on the primary table (with `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`) and track row `status` (`'pending'` | `'committed'`).
- Key process-local maps with `JSON.stringify([tenantId, sourceId, eventId])` to prevent delimiter collisions.

### 2. In-Flight Coalescing
- Check `inFlight.get(key)` before hitting SQLite. Concurrent same-process retries `await` the leader's promise and return its committed response with `duplicate: true`.
- If the leader fails, followers also reject—never return `200` before commit.

### 3. Synchronous Atomic Claim (`BEGIN IMMEDIATE`)
- Wrap short synchronous DB writes in a `BEGIN IMMEDIATE ... COMMIT` helper with `ROLLBACK` on error.
- Run `INSERT OR IGNORE ... VALUES (..., 'pending')` inside `BEGIN IMMEDIATE`. When `changes === 0`, read the existing row in the same transaction: return `200` (`duplicate: true`) for `committed`, or retryable `409` for `pending` owned by another worker.
- Register a deferred promise in `inFlight` (with `.catch(() => {})` attached) **synchronously before** calling the async side effect so synchronous throws still clean up `inFlight`.

### 4. External Side Effect, Then Commit or Roll Back
- Execute the async side effect **outside** any SQLite transaction so parallel distinct events never fail with nested-transaction errors or starve WAL writers.
- **Pre-commit error:** delete via `DELETE FROM ... WHERE id = ? AND status = 'pending'` inside `BEGIN IMMEDIATE`, remove `inFlight`, reject followers, and rethrow.
- **Side-effect success:** atomically set `status = 'committed'` and insert any companion status row in one `BEGIN IMMEDIATE` transaction; filter reads with `WHERE status = 'committed'`. Clear `inFlight`, then resolve followers.
- **Post-side-effect local commit failure:** clear `inFlight` and reject without deleting the `pending` row so retries do not double-fire the side effect.

## Counterexamples to Avoid
- **Body-hash deduplication:** Drops legitimate distinct events carrying byte-identical payloads.
- **Unscoped `event_id` keys:** Collides across tenants or upstream sources sharing an ID namespace.
- **Holding `BEGIN IMMEDIATE` across `await`:** Breaks concurrent requests on a shared `DatabaseSync` handle and triggers `SQLITE_BUSY`.
- **Committing before fallible side effects:** Permanently strands retries after temporary downstream failures.
- **Returning `200` on a `pending` row:** Causes silent data loss if the leader rolls back.
