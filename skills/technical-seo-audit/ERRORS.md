# technical-seo-audit errors

Every error follows the uniform `lib/skill-cli.mjs` exit-code and error envelope contract :

| Exit | Meaning |
| --- | --- |
| 0 | Audited HTML, robots.txt, and sitemap.xml passed all active checks cleanly. |
| 1 | Runtime, file read, network timeout, or unexpected internal error. |
| 2 | CLI usage error, invalid config, SSRF refusal on internal/private addresses, or destination exists without `--force`. |
| 3 | Completed with advisory findings below `--fail-on`. |
| 4 | Target site blocked or gated the fetch (HTTP 401/403/429, login/paywall, or automated-visitor check). |
| 5 | One or more SEO findings met or exceeded `--fail-on` (default `high`). |

## gskills_seo_usage

Invalid CLI flag, missing input source, or unsupported `--fail-on` severity level. Pass `--help` to inspect arguments. Changes made: `none`.

## gskills_seo_schema_invalid

A `--config` override had an invalid value type. Pass numeric thresholds inside a JSON object. Changes made: `none`.

## gskills_seo_config_invalid

The `--config` argument was neither a valid JSON object string nor an existing JSON file path. Changes made: `none`.

## gskills_seo_read_failed

A local HTML, `robots.txt`, or `sitemap.xml` input file could not be read. Verify the path exists and has read permission. Changes made: `none`.

## gskills_seo_unsafe_url

The target URL includes embedded username/password credentials. Remove embedded credentials from the URL and rerun. Changes made: `none`.

## gskills_seo_ssrf_blocked

The requested URL resolved to a loopback, private-network, link-local, or cloud metadata address and was refused by `lib/fetch-page.mjs`. Audit a public http(s) URL or save the HTML locally and audit offline. Changes made: `none`.

## gskills_seo_fetch_blocked

The remote site returned HTTP 401/402/403/429/451 or showed a login, subscriber, or automated-visitor check. Export a local HTML snapshot and run offline mode (`--html <file>`). Changes made: `none`.

## gskills_seo_fetch_failed

The HTTP request failed, timed out, or hit a cross-site redirect without `--allow-cross-site`. Verify reachability or pass `--allow-cross-site` if the redirect target is trusted. Changes made: `none`.

## gskills_seo_dest_exists

The `--out` destination already exists and `--force` was not passed. Choose a new path or pass `--force`. Changes made: `none`.

## gskills_seo_dest_is_dir

The `--out` path points to an existing directory rather than a file. Changes made: `none`.

## gskills_seo_internal

An unexpected error interrupted the audit. Inspect the scrubbed trace file named in the error output and rerun.
