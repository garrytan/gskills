---
name: diligence-table
version: 1.0.0
description: |
  Extract and normalize key legal and commercial terms across a folder or batch
  of contracts (M&A data room, vendor audit, or customer contract portfolio) into
  one structured due-diligence comparison sheet or matrix covering change of
  control, assignment restrictions, renewal dates, liability caps, termination
  notice periods, missing DPA or audit-rights flags, and governing law, with
  every quote verified verbatim against its source file. Structured review aid
  only; not legal advice.
triggers:
  - "build a due-diligence contract matrix"
  - "extract terms across a data room"
  - "vendor audit over multiple agreements"
  - "normalize terms across a contract portfolio"
  - "comparison sheet of liability caps and notice periods"
  - "batch contract extraction into one table"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Contract Diligence Table

Structured review aid only; not legal advice. Have qualified counsel review before signing.
Use this skill when normalizing terms across multiple contracts in a folder or data room.
For a single NDA use `nda-triage`; for deep clause-by-clause review of one contract use
`contract-review`; for comparing two drafts side by side use `redline-diff`.

## 1. Batch-scan the contract folder

Convert contracts to `.txt` or `.md` inside one directory (up to 200 files / 50 MiB per
batch) and run the deterministic batch scanner:

```bash
node skills/diligence-table/scripts/legal-check.mjs scan --source ./dataroom --mode diligence --json
```

The scanner indexes every contract's `sections[]` and extracts verbatim `(doc_id, section_id,
span, quote)` anchors plus risk signals across 10 diligence dimensions (parties/date,
term/renewal, change of control, assignment, termination for convenience, liability cap,
indemnity, exclusivity/MFN/non-compete, IP license/ownership, governing law). Missing
clauses emit `status: "not_found"` with `searched_sections`.

## 2. Assemble the matrix and verify completeness + citations

Write the normalized matrix JSON with:
- `mode: "diligence"`, `disclaimer` (stating `not legal advice`), `columns[]`, and `rows[]`.
- One row per `doc_id` in `--source`, with every declared column present under `row.fields`.
- Each cell has `status` (`found`|`not_found`) and `risk` (`none`|`low`|`medium`|`high`|`missing`);
  `found` cells include `value`, `section_id`, `span`, and verbatim `quote`; `not_found` cells
  list valid `searched_sections` without invented quotes.

Verify 100% document coverage, column completeness, and verbatim quotes:

```bash
node skills/diligence-table/scripts/legal-check.mjs verify --report matrix.json --source ./dataroom --mode diligence --json
```

Exit `0` confirms complete matrix coverage and verbatim citations; exit `5` catches any
dropped document, missing column, wrong section, or non-verbatim quote.

## Errors and self-test

Run `node skills/diligence-table/scripts/legal-check.mjs --selftest --json` to verify the script.
See [ERRORS.md](ERRORS.md) for exit codes and coded errors.
