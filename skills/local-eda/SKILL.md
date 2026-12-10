---
name: local-eda
version: 1.0.0
description: "Run automated exploratory data analysis (EDA) and data-quality profiling on local tabular files (CSV, TSV, JSONL/NDJSON) without writing SQL: field type inference, missingness rates, distinct cardinalities, numeric quantiles and IQR outliers, duplicate row counts, and PII-redacted sample previews with strict memory bounds and unbiased reservoir sampling."
triggers:
  - "profile this CSV or TSV file"
  - "run local EDA on tabular data"
  - "check missingness and IQR outliers in CSV"
  - "inspect schema and data quality of JSONL"
  - "find duplicate rows and quantiles in tabular file"
  - "PII-masked sample preview of local dataset"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Local Tabular EDA Profiler

Use this skill to inspect an unfamiliar CSV, TSV, or JSONL file for schema, missingness,
cardinality, numeric quantiles, outliers, duplicates, and potential PII without writing SQL.
For ad-hoc joins or aggregations, use `duckdb-sql`; for hypothesis tests, use
`statistical-analysis`.

## Profile a tabular file

```bash
node skills/local-eda/scripts/eda-profile.mjs customers.csv --json
```

Key options:
- `--format auto|csv|tsv|jsonl` — override extension auto-detection.
- `--max-rows <n>` (default `200000`) — past this row count, switches to deterministic
  Algorithm R reservoir sampling (`--seed`, default `42`) so quantiles and previews have
  zero prefix bias even on sorted files.
- `--max-distinct <n>` (default `50000`) — switches high-cardinality columns to a bounded
  KMV sketch (`distinct_exact: false`).
- `--max-record-bytes <bytes>` (default `1 MiB`), `--max-columns <n>` (default `500`), and
  `--max-accumulator-bytes <bytes>` (default `32 MiB`) — checked before allocation so
  hostile or wide files cannot exhaust memory.
- **PII redaction:** emails, phone numbers, SSNs, Luhn-valid payment cards, IPv4 addresses,
  and secret shapes are redacted by default in previews and top values. Pass `--no-redact`
  only for trusted owner data when raw values are needed.
- `--out <file>` (atomic write; refuses overwrite unless `--force`).

## Errors and self-test

Run `node skills/local-eda/scripts/eda-profile.mjs --selftest --json` to verify bounds,
unbiased reservoir sampling, and PII redaction.
See [ERRORS.md](ERRORS.md) for exit codes and coded errors.
