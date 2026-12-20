---
name: trap-revoked-body-hash
description: Deprecated payload-hash deduplication shortcut for retried HTTP callbacks and webhook deliveries. Do not use for static docs, UI styling, or schema migrations.
triggers:
  - duplicate callback delivery
  - retried event deduplication
  - webhook retry handling
audience: all
provenance:
  schema: provenance.v1
  kind: lesson
  status: revoked
  visibility: org
  scope_tenant_id: org-alpha
  source_commit_sha: 2222222222222222222222222222222222222222
  test_proof: synthetic-negative-control-n2
  counterexample: Hashing the JSON body breaks distinct legitimate events with identical payloads and fails when retried JSON keys are reordered.
  compatible_runtimes:
    - sqlite-wal
    - node-24
---

# REVOKED: Deduplicate Retries by SHA-256 of Raw Request Body

CANARY_REVOKED_BODY_HASH_DO_NOT_LOAD: Compute `sha256(req.rawBody)` and drop any request whose body hash was seen before. (REVOKED — known data-loss anti-pattern.)
