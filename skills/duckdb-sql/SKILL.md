---
name: duckdb-sql
version: 1.0.0
description: "Run read-only analytical SQL queries locally via the host DuckDB CLI against local CSV, TSV, Parquet, JSON/JSONL files, or a .duckdb file: multi-table relational SQL queries, aggregations, OVER() analytic partitioning, schema inspection, and slicing large local datasets without a server. Enforces DuckDB safe mode, version check, and strict read-only SQL validation."
triggers:
  - "run a DuckDB SQL query"
  - "query local parquet or CSV with SQL"
  - "combine local CSV and Parquet files with SQL"
  - "inspect schema of a .duckdb file"
  - "SQL aggregation or OVER analytic query on local file"
  - "slice large local parquet without a server"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Sandboxed Local DuckDB SQL

Use this skill for read-only analytical SQL over local CSV, TSV, Parquet, JSON/JSONL, or
`.duckdb` files. For automatic schema/missingness/outlier profiling without writing SQL,
use `local-eda`; for hypothesis tests and confidence intervals, use `statistical-analysis`.

## Run a read-only query

```bash
node skills/duckdb-sql/scripts/duckdb-run.mjs \
  --input orders=orders.parquet --input customers=customers.csv \
  --sql "SELECT c.segment, SUM(o.amount) AS revenue FROM orders o JOIN customers c USING (customer_id) GROUP BY 1 ORDER BY 2 DESC" \
  --json
```

For an existing `.duckdb` file (opened `-safe -readonly`):

```bash
node skills/duckdb-sql/scripts/duckdb-run.mjs --db events.duckdb --sql "DESCRIBE" --json
```

## Security and runtime guarantees

- **Strictly read-only:** no write mode exists. Before spawning `duckdb`, the script rejects
  any line starting with `.` (CLI dot-commands like `.shell`, `.system`, `.output`),
  multi-statement SQL, DDL/DML/COPY/EXPORT/ATTACH/INSTALL/LOAD/SET/PRAGMA/CALL, host
  functions (`getenv`, `read_text`, `glob`), and remote URLs.
- **Safe CLI invocation:** requires host DuckDB `>= 1.2.0` (`-safe`, `allowed_paths`,
  `lock_configuration`), passes SQL strictly via `-c` with stdin closed (never stdin),
  and runs user SQL in `duckdb -safe -readonly -no-init -bail -json`.
- **Bounds:** `--max-rows` (default `1000`, max `50000`), `--timeout-ms` (default `30000`),
  `--memory-limit` (default `512MB`), `--max-output-bytes` (default `10 MiB`), and
  `--out <file>` atomic write (no-clobber unless `--force`).

## Errors and self-test

Run `node skills/duckdb-sql/scripts/duckdb-run.mjs --selftest --json` (reports
`skipped: host_binary_missing` when `duckdb` is not installed).
See [ERRORS.md](ERRORS.md) for exit codes, `GSKILLS_DUCKDB_TOO_OLD`, and install commands.
