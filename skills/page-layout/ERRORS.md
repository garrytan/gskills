# Screen check errors

`dom-audit.mjs` exits 0 for no findings, 3 for warnings or 5 for a finding
at `--fail-on` (default high). Check `render_checks` separately for gaps.

## GSKILLS_DOM_USAGE

Exit 2. Pass one HTML or CSS file up to 2 MiB. Only HTML can be rendered.
Use numeric thresholds and known rule IDs.

## GSKILLS_DOM_BROWSER_MISSING

Exit 4. Install a local browser or omit `--render`.

## GSKILLS_DOM_INCOMPLETE

Exit 4. Check linked assets and redirects. Retry with self-contained HTML.

## GSKILLS_DOM_INTERNAL

Exit 1. Check file access and browser startup, then retry.
