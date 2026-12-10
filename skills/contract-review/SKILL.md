---
name: contract-review
version: 1.0.0
description: "Audit a commercial agreement (MSA, SaaS subscription, DPA, vendor contract, consulting agreement, or SOW) section by section for commercial risk and playbook deviations: liability ceilings, indemnification, IP ownership, auto-renewal, unilateral at-will termination, SLA credits, contract-transfer consent, and audit rights. Backed by a deterministic citation-span verifier checking every quoted excerpt verbatim. Informational review aid only; consult qualified counsel."
triggers:
  - "review this commercial contract"
  - "section-by-section MSA risk review"
  - "SaaS agreement playbook deviations"
  - "check DPA liability ceiling and indemnity"
  - "vendor contract risk matrix"
  - "audit SOW or consulting agreement"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Commercial Contract Review

Informational review aid only; consult qualified counsel before signing.
Use this skill for section-by-section audit of a single commercial agreement (MSA, SaaS,
DPA, SOW, vendor, or consulting contract). For single NDAs use `nda-triage`; for
multi-contract data-room extraction use `diligence-table`; for diffing two versions side
by side use `redline-diff`.

## 1. Scan clauses, spans, and risk signals

Run the deterministic scanner on plain-text or Markdown contract text:

```bash
node skills/contract-review/scripts/legal-check.mjs scan --source vendor-msa.txt --mode contract --json
```

This emits parsed `sections[]`, exact `span: [start, end]` quotes across 12 commercial
clause categories, risk signals (uncapped liability, broad indemnity, IP assignment,
auto-renewal, unilateral termination, change-of-control consent, unilateral fee increases),
and undefined capitalized terms. Absent clauses emit `status: "not_found"` with
`searched_sections`.

## 2. Produce risk/deviation table and verify citations

Build a structured review JSON containing:
- `mode: "contract"`, `doc_id`, and `disclaimer` (non-counsel legal disclaimer).
- `findings[]`: each entry has `clause_category`, `status` (`found`|`not_found`),
  `severity` (`high`|`medium`|`low`|`info`), `deviation` (`standard`|`moderate`|`material`|`missing`),
  `rationale`, and optional `playbook_position` / `fallback_suggestion`.
- Positive findings bind exact `(section_id, span, quote)`; `not_found` findings carry valid
  `searched_sections` and no invented quotes.

Gate delivery on the citation-span verifier:

```bash
node skills/contract-review/scripts/legal-check.mjs verify --report review.json --source vendor-msa.txt --mode contract --json
```

Exit `0` confirms valid schema and 100% verbatim citations; exit `3` adds advisory warnings;
exit `5` fails on any hallucinated/misattributed quote or `--fail-on` threshold hit.

## Errors and self-test

Run `node skills/contract-review/scripts/legal-check.mjs --selftest --json` to verify the script.
See [ERRORS.md](ERRORS.md) for exit codes and coded errors.
