# spreadsheet-author error codes

`scripts/xlsx-tool.mjs` and `scripts/audit-xls.mjs` follow the `lib/skill-cli.mjs` exit-code contract and emit structured error JSON on `stderr` when `--json` is passed (zero payload on `stdout`).

## Exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Build, inspect, or audit succeeded cleanly and all requested tie-outs passed on verified numbers. |
| 1 | Runtime, I/O, or unexpected internal failure (writes a scrubbed trace under `~/.gskills/traces/`). |
| 2 | Usage error, schema validation failure (with JSON pointers), invalid/corrupt OOXML, forbidden build formula, or destination exists without `--force`. |
| 3 | Advisory warnings only (e.g. uncached/hardcode below `--fail-on`, or `--allow-uncached` downgrade of unverified tie-outs — `tieout_status` remains `unverified`, never `pass`). |
| 4 | Required capability unavailable (`GSKILLS_XLSX_RECALC_UNAVAILABLE`) or requested tie-out unverified (`GSKILLS_XLSX_TIEOUT_UNVERIFIED`). |
| 5 | Findings at or above `--fail-on`, failed numeric tie-out, or refused macros / external links. |

## Error codes

| Code | Exit | Side effects | When it happens |
| --- | --- | --- | --- |
| `GSKILLS_XLSX_USAGE` | 2 | none | Missing/unknown subcommand, missing arguments, or unknown CLI flag. |
| `GSKILLS_XLSX_SCHEMA_INVALID` | 2 | none | Spec JSON or tie-out rules JSON failed schema validation (includes `issues[].pointer`). |
| `GSKILLS_XLSX_DEST_EXISTS` | 2 | none | Output `.xlsx` already exists and `--force` was not passed. |
| `GSKILLS_XLSX_FORBIDDEN_FORMULA` | 2 | none | Build spec uses external workbook refs, `WEBSERVICE`, `FILTERXML`, `RTD`, or DDE syntax. |
| `GSKILLS_XLSX_INVALID_OOXML` | 2 | none | Input `.xlsx` fails bounded ZIP, XML depth/XXE, or OOXML package validation. |
| `GSKILLS_XLSX_FILE_UNREADABLE` | 2 | none | Target workbook file could not be read. |
| `GSKILLS_XLSX_SPEC_UNREADABLE` | 2 | none | Build spec JSON file could not be read. |
| `GSKILLS_XLSX_TIEOUTS_UNREADABLE` | 2 | none | Tie-outs JSON file could not be read. |
| `GSKILLS_XLSX_INVALID_RECALC` | 2 | none | `--recalc` is not one of `auto`, `required`, or `off`. |
| `GSKILLS_XLSX_INVALID_FAIL_ON` | 2 | none | `--fail-on` is not a valid severity. |
| `GSKILLS_XLSX_INVALID_TIMEOUT` | 2 | none | `--timeout-ms` is below `1000` or non-numeric. |
| `GSKILLS_XLSX_RECALC_UNAVAILABLE` | 4 | none | `--recalc=required` could not run an isolated host office converter (`soffice`/`libreoffice`). |
| `GSKILLS_XLSX_TIEOUT_UNVERIFIED` | 4 (or 3 with `--allow-uncached`) | none | A requested numeric tie-out depends on an unverified or unsupported formula. |
| `GSKILLS_XLSX_MACROS_REFUSED` | 5 | none | Workbook contains VBA/macro parts (refused before any host converter runs). |
| `GSKILLS_XLSX_EXTERNAL_LINKS_REFUSED` | 5 | none | Workbook contains external links, connections, or network/DDE formulas (refused). |
