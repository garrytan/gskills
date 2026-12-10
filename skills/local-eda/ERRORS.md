# local-eda error reference

`scripts/eda-profile.mjs` uses the shared `gskills` exit-code contract (`lib/skill-cli.mjs`):

| Exit | Meaning |
| --- | --- |
| `0` | File profiled cleanly within memory and record bounds. |
| `1` | Unexpected runtime or I/O error (scrubbed trace under `GSKILLS_TRACES_DIR` or `~/.gskills/traces/`). |
| `2` | Usage error, missing/non-regular file, malformed CSV quote or invalid JSONL syntax, or `--out` exists without `--force`. |
| `4` | Pre-allocation safety cap hit: decoded record exceeded `--max-record-bytes` or column count exceeded `--max-columns`. |

## Coded errors

- **`gskills_eda_usage`** (exit `2`): Missing file argument or invalid numeric bound flag. Run `node scripts/eda-profile.mjs --help`.
- **`gskills_eda_input_not_found`** / **`gskills_eda_input_invalid`** (exit `2`): Input file does not exist or is not a regular file.
- **`gskills_eda_parse_error`** (exit `2`): Unterminated CSV quote or malformed JSON object in a JSONL file.
- **`gskills_eda_record_too_large`** (exit `4`): A single decoded CSV/TSV record or JSONL line exceeded `--max-record-bytes` (default `1 MiB`). Inspect the file or raise `--max-record-bytes`.
- **`gskills_eda_too_many_columns`** (exit `4`): Column count exceeded `--max-columns` (default `500`). Verify delimiter (`--format csv|tsv`) or raise `--max-columns`.
- **`gskills_eda_dest_exists`** (exit `2`): `--out` already exists; pass `--force` to overwrite.
