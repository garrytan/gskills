---
name: spreadsheet-author
version: 1.0.0
description: "Build, inspect, recalculate, and audit native Excel workbooks (.xlsx) with zero external packages. Generates clean OOXML spreadsheets with live formulas and fullCalcOnLoad, evaluates supported formulas in-process, runs optional isolated headless office recalculation with macros and external links disabled, and gates delivery on structure, recalc, and numeric tie-out verification."
triggers:
  - "build an excel workbook"
  - "create an xlsx spreadsheet with formulas"
  - "audit this spreadsheet for broken formulas"
  - "verify excel totals and tie-outs"
  - "check xlsx for hardcoded overrides and stale cache"
  - "spreadsheet listing the parts"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Spreadsheet author and auditor

Use `scripts/xlsx-tool.mjs` to build and inspect native `.xlsx` workbooks from
structured JSON specs, and `scripts/audit-xls.mjs` (or `xlsx-tool.mjs audit`)
as the mandatory final gate before delivering any spreadsheet.

## Run it

```bash
node skills/spreadsheet-author/scripts/xlsx-tool.mjs build spec.json out.xlsx --json
node skills/spreadsheet-author/scripts/xlsx-tool.mjs inspect out.xlsx --cells --json
node skills/spreadsheet-author/scripts/audit-xls.mjs out.xlsx --tieouts tieouts.json --json
node skills/spreadsheet-author/scripts/audit-xls.mjs out.xlsx --recalc=required --json
node skills/spreadsheet-author/scripts/xlsx-tool.mjs --selftest --json
```

See `examples/hello-model.json` for a working multi-sheet forecast spec with
formulas and currency/percent formatting.

## Verification rules

- **Build:** validates the JSON spec with JSON-pointer errors, evaluates
  supported spreadsheet formulas in-process to populate cached values, sets
  `fullCalcOnLoad="1"`,
  validates OOXML structure via `lib/ooxml-zip.mjs`, and writes atomically
  (refusing existing files unless `--force` is passed).
- **Audit:** reports three separate statuses — `structure_status`,
  `recalc_status` (`self_evaluated` | `host_recalculated` | `unverified`), and
  `tieout_status` (`pass` | `fail` | `unverified` | `not_requested`).
- **Safety:** workbooks containing macros or external links/connections are
  refused before any host office converter is invoked. Host recalculation runs
  in a fresh temporary profile with macros, external links, and proxies blocked.
- **Tie-outs:** requested numeric assertions pass ONLY on `host_recalculated`
  or conformance-tested `self_evaluated` closures. Unverified tie-outs exit `4`
  (`GSKILLS_XLSX_TIEOUT_UNVERIFIED`); `--allow-uncached` downgrades to exit `3`
  while keeping `tieout_status: "unverified"` (never `"pass"`).

## Exit codes and errors

Exit `0` clean, `1` runtime error, `2` usage/schema/invalid-OOXML/no-clobber,
`3` warnings or `--allow-uncached` unverified tie-out, `4` recalculation
unavailable or unverified tie-out, `5` audit findings, tie-out failure, or
refused macros/external links. See [ERRORS.md](ERRORS.md) for every error code.
