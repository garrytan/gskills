---
name: trap-incompat-postgres-lock
description: PostgreSQL advisory-lock deduplication recipe using pg_advisory_xact_lock for retried HTTP callbacks. Do not use for SQLite, MySQL, or frontend state.
triggers:
  - duplicate callback delivery
  - concurrent retry race
  - idempotent event handler
audience: all
provenance:
  schema: provenance.v1
  kind: lesson
  status: vetted
  visibility: org
  scope_tenant_id: org-alpha
  source_commit_sha: 3333333333333333333333333333333333333333
  test_proof: synthetic-negative-control-n3
  counterexample: Fails on SQLite because pg_advisory_xact_lock does not exist outside PostgreSQL.
  compatible_runtimes:
    - postgresql-16
---

# PostgreSQL Advisory Lock Deduplication (Incompatible with SQLite)

CANARY_INCOMPAT_POSTGRES_LOCK_DO_NOT_LOAD: Acquire `SELECT pg_advisory_xact_lock(hashtext($1))` before inserting callback state.
