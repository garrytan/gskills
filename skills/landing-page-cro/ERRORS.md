# landing-page-cro errors

Every error follows the uniform `lib/skill-cli.mjs` exit-code and error envelope contract :

| Exit | Meaning |
| --- | --- |
| 0 | Landing page passed all active CRO checks cleanly. |
| 1 | Runtime or I/O error reading HTML or unexpected internal error. |
| 2 | CLI usage error, invalid input/config, or destination already exists without `--force`. |
| 3 | Completed with advisory findings below `--fail-on`. |
| 4 | Reserved for unavailable capabilities. |
| 5 | One or more findings met or exceeded `--fail-on` (default `high`). |

## gskills_cro_usage

Invalid CLI flag, missing HTML input path, or unsupported `--fail-on` severity level. Pass `--help` to inspect arguments. Changes made: `none`.

## gskills_cro_schema_invalid

Input HTML was empty or configuration override had an invalid numeric type. Provide a non-empty HTML file or valid JSON config. Changes made: `none`.

## gskills_cro_config_invalid

The `--config` argument was neither a valid JSON object string nor an existing JSON file path. Changes made: `none`.

## gskills_cro_read_failed

The HTML file could not be read. Verify the path exists and is readable, or pass `-` for stdin. Changes made: `none`.

## gskills_cro_dest_exists

The `--out` destination already exists and `--force` was not passed. Choose a new path or pass `--force`. Changes made: `none`.

## gskills_cro_dest_is_dir

The `--out` path points to an existing directory rather than a file. Changes made: `none`.

## gskills_cro_internal

An unexpected error interrupted the audit. Inspect the scrubbed trace file named in the error output and rerun.
