---
name: nda-triage
version: 1.0.0
description: |
  Triage a mutual or one-way non-disclosure agreement (NDA or confidentiality
  agreement) against a commercial playbook: confidentiality definition, standard
  exclusions and carve-outs, term length and survival, residual knowledge,
  non-solicit or non-compete riders, governing law, and undefined terms. Backed
  by a deterministic citation-span verifier that checks every quoted clause
  verbatim against the source file. Structured review aid only; not legal advice.
triggers:
  - "triage this NDA"
  - "screen a confidentiality agreement"
  - "mutual NDA playbook check"
  - "one-way NDA risk screen"
  - "check NDA residuals and carve-outs"
  - "review NDA before signing"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# NDA Triage

Structured review aid only; not legal advice. Have qualified counsel review before signing.
Use this skill to screen a single NDA or confidentiality agreement. For full commercial
MSAs/SaaS/DPA/SOW agreements use `contract-review`; for multi-contract batches use
`diligence-table`; for comparing two revisions side by side use `redline-diff`.

## 1. Run deterministic clause scan

Convert the NDA to plain text or Markdown first if needed, then scan sections, clause
coverage, risk signals, and undefined capitalized terms:

```bash
node skills/nda-triage/scripts/legal-check.mjs scan --source nda.txt --mode nda --json
```

The scanner outputs exact `section_id` boundaries, verbatim `span: [start, end]` quotes,
missing standard carve-outs (public domain, prior possession, third-party receipt,
independent development), perpetual/long term flags, residual-knowledge flags, and
non-solicit/non-compete riders. Absent clauses emit `status: "not_found"` with
`searched_sections`; never invent quotes for missing clauses.

## 2. Draft the triage table and verify citations

Write your structured triage report JSON with:
- `mode: "nda"`, `doc_id`, and `disclaimer` (stating `not legal advice`).
- `findings[]`: each item has `clause_category`, `status` (`found`|`not_found`),
  `severity` (`high`|`medium`|`low`|`info`), `classification` (`standard`|`yellow`|`red`|`missing`),
  and `rationale`.
- Every `found` item carries `section_id`, `span: [start, end]`, and exact verbatim `quote`.
- Every `not_found` item omits `quote`/`span` and lists valid `searched_sections`.

Verify zero hallucinated citations before reporting:

```bash
node skills/nda-triage/scripts/legal-check.mjs verify --report triage.json --source nda.txt --mode nda --json
```

Exit `0` confirms 100% verbatim span and section accuracy; exit `3` adds advisory warnings;
exit `5` fails on any citation mismatch or `--fail-on` risk hit.

## Errors and self-test

Run `node skills/nda-triage/scripts/legal-check.mjs --selftest --json` to verify the script.
See [ERRORS.md](ERRORS.md) for exit codes and coded errors.
