# code-security-audit error codes

`scripts/repo-sec-scan.mjs` uses the shared `lib/skill-cli.mjs` exit-code contract and emits structured error JSON strictly on `stderr` when `--json` is passed (zero payload on `stdout`).

## Exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Clean inventory (zero findings and complete scan coverage). |
| 1 | Runtime, I/O, or unexpected internal failure (writes a scrubbed trace under `~/.gskills/traces/`). |
| 2 | Usage error, invalid flag value, missing/invalid target directory, or `--out` destination already exists without `--force`. |
| 3 | Advisory findings only (strictly below `--fail-on`) with complete coverage. |
| 4 | Incomplete scan coverage (`--max-files`, `--max-bytes`, `--max-line-chars` limit hit, unreadable source files encountered, or `git ls-files` fell back to directory walk). |
| 5 | Static findings at or above `--fail-on`. |

## Error codes

| Code | Exit | Side effects | When it happens |
| --- | --- | --- | --- |
| `GSKILLS_SECSCAN_USAGE` | 2 | none | Missing or extra positional arguments or unknown CLI flag. |
| `GSKILLS_SECSCAN_TARGET_NOT_FOUND` | 2 | none | Target repository directory does not exist. |
| `GSKILLS_SECSCAN_TARGET_INVALID` | 2 | none | Target path is a file or symbolic link rather than a directory. |
| `GSKILLS_SECSCAN_INVALID_FAIL_ON` | 2 | none | `--fail-on` is not one of `critical`, `high`, `medium`, `low`, `info`. |
| `GSKILLS_SECSCAN_INVALID_LIMIT` | 2 | none | `--max-files`, `--max-bytes`, or `--max-line-chars` is not a positive integer. |
| `GSKILLS_SECSCAN_DEST_EXISTS` | 2 | none | `--out` destination already exists and `--force` was not passed. |
