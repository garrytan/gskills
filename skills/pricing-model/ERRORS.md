# pricing-model errors

Every error follows the uniform `lib/skill-cli.mjs` exit-code and error envelope contract :

| Exit | Meaning |
| --- | --- |
| 0 | Model passed all active checks cleanly. |
| 1 | Runtime or I/O error reading input or unexpected internal error. |
| 2 | CLI usage error, input schema validation error, or destination already exists without `--force`. |
| 3 | Completed with advisory findings below the `--fail-on` threshold. |
| 4 | Reserved for unavailable capabilities. |
| 5 | One or more findings met or exceeded the active `--fail-on` threshold (default `high`). |

## gskills_pricing_usage

Invalid CLI flag, missing spec path, or unsupported `--fail-on` severity level. Pass `--help` to inspect arguments and rerun. Changes made: `none`.

## gskills_pricing_schema_invalid

Input pricing model failed JSON parsing or schema validation. The error context gives the exact JSON pointer (`/tiers/0/price_monthly`), expected type, and a short valid example. Fix the input file and rerun. Changes made: `none`.

## gskills_pricing_config_invalid

The `--config` argument was neither valid JSON nor an existing JSON file path. Pass a valid JSON object string or file path. Changes made: `none`.

## gskills_pricing_read_failed

The input spec file could not be read. Confirm the file exists and has read permission, or pass `-` to read JSON from stdin. Changes made: `none`.

## gskills_pricing_dest_exists

The `--out` destination already exists and `--force` was not passed. Choose a new path or pass `--force` to overwrite atomically. Changes made: `none`.

## gskills_pricing_dest_is_dir

The `--out` path points to an existing directory rather than a file. Pass a file path and rerun. Changes made: `none`.

## gskills_pricing_internal

An unexpected error interrupted evaluation. Inspect the scrubbed trace path named in the error output and rerun with valid input.
