# skill-security-audit error codes

`scripts/audit-skill.mjs` uses the shared `lib/skill-cli.mjs` exit-code contract and emits structured error JSON on `stderr` when `--json` is passed (zero payload on `stdout`).

## Exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Clean scan (zero active findings and complete coverage), or clean baseline rebase with zero new findings. |
| 1 | Runtime, I/O, or unexpected internal failure (writes a scrubbed trace under `~/.gskills/traces/`). |
| 2 | Usage error, invalid flag value, missing or invalid target/baseline file, or destination already exists without `--force`. |
| 3 | Advisory warnings only: findings strictly below `--fail-on`, or baseline status `stale_rules` / `content_changed`. |
| 4 | Incomplete scan coverage (`unread_files > 0` or `partially_scanned_files > 0`). |
| 5 | Findings at or above `--fail-on`, or Layer 1 `load-check` admission refusal. |

## Error codes

| Code | Exit | Side effects | When it happens |
| --- | --- | --- | --- |
| `GSKILLS_AUDIT_USAGE` | 2 | none | Missing or extra positional arguments or unknown CLI flag. |
| `GSKILLS_AUDIT_TARGET_NOT_FOUND` | 2 | none | Target skill directory path does not exist. |
| `GSKILLS_AUDIT_TARGET_INVALID` | 2 | none | Target path is a regular file or symbolic link rather than a real directory. |
| `GSKILLS_AUDIT_INVALID_FAIL_ON` | 2 | none | `--fail-on` is not one of `critical`, `high`, `medium`, `low`, `info`. |
| `GSKILLS_AUDIT_BASELINE_UNREADABLE` | 2 | none | File passed to `--baseline` or `--rebase-baseline` cannot be read. |
| `GSKILLS_AUDIT_BASELINE_INVALID` | 2 | none | Baseline JSON fails schema validation (`schema_version: 1`, `rules_version`, `entries`). |
| `GSKILLS_AUDIT_MISSING_WRITE_BASELINE` | 2 | none | `--rebase-baseline` was given without `--write-baseline <new-file>`. |
| `GSKILLS_AUDIT_CONFLICTING_FLAGS` | 2 | none | Both `--baseline` and `--rebase-baseline` were passed together. |
| `GSKILLS_AUDIT_DEST_EXISTS` | 2 | none | `--write-baseline` destination already exists and `--force` was not passed. |
| `GSKILLS_AUDIT_SCAN_UNSTABLE` | 1 | none | Target directory tree changed while the scan was reading it. |
| `GSKILLS_AUDIT_SCAN_FAILED` | 1 | none | Unexpected I/O error reading the skill tree. |
