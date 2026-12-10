# decision-matrix errors

Every error follows the uniform `lib/skill-cli.mjs` exit-code and error envelope contract :

| Exit | Meaning |
| --- | --- |
| 0 | Matrix evaluated cleanly with a robust winner and no warnings. |
| 1 | Runtime or I/O error reading input or unexpected internal error. |
| 2 | CLI usage error, input schema validation error, or destination already exists without `--force`. |
| 3 | Completed with advisory findings below `--fail-on` (for example, joint sensitivity or unnormalized weights). |
| 4 | Reserved for unavailable capabilities. |
| 5 | One or more findings met or exceeded `--fail-on` (default `high`, such as a single-criterion +/-20% winner reversal or tied winner). |

## gskills_decide_usage

Invalid CLI flag, missing matrix path, out-of-range `--perturbation` value, or unsupported `--fail-on` level. Pass `--help` to inspect arguments. Changes made: `none`.

## gskills_decide_schema_invalid

Input matrix failed JSON parsing or schema validation (missing criterion score, out-of-scale score, duplicate ID, or zero total weight). The error context provides the exact JSON pointer. Changes made: `none`.

## gskills_decide_config_invalid

The `--config` argument was neither a valid JSON object string nor an existing JSON file path. Changes made: `none`.

## gskills_decide_read_failed

The matrix file could not be read. Verify the file path exists or pass `-` for stdin. Changes made: `none`.

## gskills_decide_dest_exists

The `--out` destination already exists and `--force` was not passed. Choose a new path or pass `--force`. Changes made: `none`.

## gskills_decide_dest_is_dir

The `--out` path points to an existing directory rather than a file. Changes made: `none`.

## gskills_decide_internal

An unexpected error interrupted evaluation. Inspect the scrubbed trace file named in the error output and rerun.
