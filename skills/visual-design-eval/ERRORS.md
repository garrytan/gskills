# Static precheck errors

`css-precheck.mjs` exits 0 for no findings, 3 for warnings or 5 for a finding
at `--fail-on` (default high). No exit code certifies a rendered page.

## GSKILLS_CSS_USAGE

Exit 2. Pass one HTML or CSS file up to 2 MiB. Use numeric thresholds and
known rule IDs.

## GSKILLS_CSS_INTERNAL

Exit 1. Check file access, then retry.
