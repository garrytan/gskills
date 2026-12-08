# duckdb-sql error reference

`scripts/duckdb-run.mjs` uses the shared `gskills` exit-code contract (`lib/skill-cli.mjs`):

| Exit | Meaning |
| --- | --- |
| `0` | Read-only SQL query executed cleanly in `-safe` mode. |
| `1` | Query execution error, subprocess timeout/output overflow, or unexpected runtime error (scrubbed trace under `GSKILLS_TRACES_DIR` or `~/.gskills/traces/`). |
| `2` | Usage error, dot-command refusal, non-read-only SQL refusal, multi-statement refusal, remote URI refusal, invalid input path/format, or existing `--out` without `--force`. |
| `4` | Host `duckdb` binary is missing (`GSKILLS_DUCKDB_MISSING`), older than `1.2.0` (`GSKILLS_DUCKDB_TOO_OLD`), or input exceeds `--max-input-bytes`. |

## Coded errors

- **`gskills_duckdb_missing`** (exit `4`): Host `duckdb` CLI was not found on `PATH`. Install DuckDB >= `1.2.0`:
  - macOS: `brew install duckdb`
  - Linux: download the DuckDB CLI release from `https://duckdb.org/install/?platform=linux` (or `brew install duckdb`)
  - Windows: `winget install DuckDB.cli`
- **`gskills_duckdb_too_old`** (exit `4`): Installed DuckDB is older than `1.2.0`, the first release supporting CLI `-safe` mode, `allowed_paths`, and `lock_configuration`. Upgrade with the per-OS command above.
- **`gskills_duckdb_dot_command`** (exit `2`): A line in the SQL input started with `.` (`.shell`, `.system`, `.output`, `.read`, etc.). Remove CLI dot-commands and pass SQL only.
- **`gskills_duckdb_readonly_violation`** (exit `2`): Statement attempted DDL/DML/export/extension/config operations (`INSERT`, `UPDATE`, `DELETE`, `CREATE`, `DROP`, `COPY`, `ATTACH`, `INSTALL`, `LOAD`, `SET`, `PRAGMA`, `CALL`). Only read-only queries are permitted.
- **`gskills_duckdb_multi_statement`** (exit `2`): More than one semicolon-separated SQL statement was supplied. Run one query per invocation.
- **`gskills_duckdb_external_access_refused`** (exit `2`): Query invoked a disallowed host/network accessor (`getenv`, `read_text`, `read_blob`, `glob`, or remote URI). Declare local files via `--input`.
- **`gskills_duckdb_input_not_found`** / **`gskills_duckdb_input_unsupported_format`** / **`gskills_duckdb_input_too_large`** (exit `2` / `4`): Declared `--input` file is missing, unsupported, or exceeds `--max-input-bytes`.
- **`gskills_duckdb_query_failed`** / **`gskills_duckdb_timeout`** / **`gskills_duckdb_output_overflow`** (exit `1`): DuckDB returned a SQL runtime error, timed out, or exceeded `--max-output-bytes`.
- **`gskills_duckdb_dest_exists`** (exit `2`): `--out` already exists; pass `--force` to overwrite.
