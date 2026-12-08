# last30days-pulse errors

Every error follows the uniform `lib/skill-cli.mjs` exit-code and error envelope contract :

| Exit | Meaning |
| --- | --- |
| 0 | Pulse completed with full source coverage and verified timestamps. |
| 1 | Runtime, fixture read error, or unexpected internal error. |
| 2 | CLI usage error, invalid topic/date/config schema, unknown source, or destination exists without `--force`. |
| 3 | Completed with partial coverage (at least `--min-sources` succeeded, but one or more adapters failed). |
| 4 | Insufficient source coverage (`coverage.ok < --min-sources`). |
| 5 | Reserved for threshold findings. |

## gskills_pulse_usage

Missing search topic, unknown `--sources` adapter name, or invalid CLI option. Pass `--help` to see supported options. Changes made: `none`.

## gskills_pulse_schema_invalid

Invalid topic, `--days` outside `1..365`, unparseable `--now` timestamp, or invalid `--config` numeric override. Fix the argument and rerun. Changes made: `none`.

## gskills_pulse_config_invalid

The `--config` argument was neither a valid JSON object string nor an existing JSON file path. Changes made: `none`.

## gskills_pulse_read_failed

The `--fixtures` JSON file could not be read or parsed. Confirm the file exists and contains valid JSON. Changes made: `none`.

## gskills_pulse_no_coverage

Fewer than `--min-sources` adapters succeeded (for example, offline environment without `--fixtures`, rate limits, or refused internal RSS URLs). Retry later, adjust `--sources`/`--min-sources`, or run offline with `--fixtures`. Changes made: `none`.

## gskills_pulse_dest_exists

The `--out` destination already exists and `--force` was not passed. Choose a new path or pass `--force`. Changes made: `none`.

## gskills_pulse_dest_is_dir

The `--out` path points to an existing directory rather than a file. Changes made: `none`.

## gskills_pulse_internal

An unexpected error interrupted execution. Inspect the scrubbed trace file named in the error output and rerun.
