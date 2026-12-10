---
name: diligence-table
version: 1.0.0
description: "Extract and normalize commercial legal provisions across a batch of executed contracts (M&A dataroom, vendor audit, or customer contract repository) into one structured due-diligence matrix tracking ownership-transfer consent, anti-transfer restrictions, renewal deadlines, liability ceilings, termination notice lead-times, absent DPA or audit-rights flags, and governing law, with every excerpt verified verbatim against its source file. Informational review aid only; consult qualified counsel."
triggers:
  - "build a due-diligence contract matrix"
  - "extract provisions across an M&A dataroom"
  - "vendor audit over multiple agreements"
  - "normalize contract provisions across executed agreements"
  - "comparison matrix of liability ceilings and termination deadlines"
  - "batch contract extraction into one diligence matrix"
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

Informational review aid only; consult qualified counsel before signing.
Use this skill when normalizing commercial provisions across multiple contracts in a dataroom directory.
For a single NDA use `nda-triage`; for deep section-by-section audit of one contract use
`contract-review`; for comparing two drafts side by side use `redline-diff`.

## 1. Batch-scan the contract directory

Convert contracts to `.txt` or `.md` inside one directory (up to 200 files / 50 MiB per
batch) and run the deterministic batch scanner:

```bash
node skills/diligence-table/scripts/legal-check.mjs scan --source ./dataroom --mode diligence --json
```

The scanner indexes every contract's `sections[]` and extracts verbatim `(doc_id, section_id,
span, quote)` anchors plus risk signals across 10 diligence dimensions (parties/date,
renewal, ownership-transfer consent, anti-transfer, at-will termination, liability ceiling,
indemnity, exclusivity/MFN/non-compete, IP license/ownership, governing law). Absent
provisions emit `status: "not_found"` with `searched_sections`.

## 2. Assemble the matrix and verify completeness + citations

Write the normalized matrix JSON with:
- `mode: "diligence"`, `disclaimer` (non-counsel legal disclaimer), `columns[]`, and `rows[]`.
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
