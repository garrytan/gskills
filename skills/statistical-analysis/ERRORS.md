# statistical-analysis error reference

`scripts/stats-check.mjs` uses the shared `gskills` exit-code contract (`lib/skill-cli.mjs`):

| Exit | Meaning |
| --- | --- |
| `0` | Statistical calculation or batch verification passed cleanly with zero warnings. |
| `1` | Unexpected runtime or I/O error (scrubbed trace under `GSKILLS_TRACES_DIR` or `~/.gskills/traces/`). |
| `2` | Usage error, invalid JSON/schema parameter, insufficient sample size, zero variance, degenerate table, or `--out` exists without `--force`. |
| `3` | Computation succeeded with advisory statistical warning (small-sample skewness/kurtosis, Cochran expected-count warning, or underpowered study `< 0.80`). |
| `4` | Exact computation cap exceeded (e.g. Fisher exact table total `> 100,000`; use `chi-square`). |
| `5` | Batch verification found claimed numbers disagreeing with recomputed values beyond tolerance. |

## Coded errors

- **`gskills_stat_usage`** / **`gskills_stat_unknown_test`** (exit `2`): Unknown test or missing `--input` / `--params`. Run `node scripts/stats-check.mjs --help`.
- **`gskills_stat_schema_invalid`** / **`gskills_stat_invalid_json`** / **`gskills_stat_invalid_input`** (exit `2`): Parameter JSON failed validation (see JSON pointer in error context).
- **`gskills_stat_insufficient_sample`** / **`gskills_stat_zero_variance`** / **`gskills_stat_degenerate_table`** (exit `2`): Data cannot support the requested test statistic.
- **`gskills_stat_input_too_large`** (exit `4`): Input JSON parameter file exceeded the 16 MiB cap.
- **`gskills_stat_limit_exceeded`** (exit `4`): Fisher exact total exceeded `100,000`; switch to `chi-square`.
- **`gskills_stat_dest_exists`** (exit `2`): `--out` already exists; pass `--force` to overwrite.
