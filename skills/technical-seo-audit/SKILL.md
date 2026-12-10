---
name: technical-seo-audit
version: 1.0.0
description: "Audit technical SEO crawlability and indexability for a live public URL or offline HTML, robots.txt, and sitemap.xml files. Checks HTML title and metadata directives, rel=canonical URLs, BCP-47 hreflang clusters, JSON-LD structured data schemas, heading and image alt structure, internal nofollow links, robots.txt crawl directives, and XML sitemap validity via DNS-pinned SSRF-safe fetching."
triggers:
  - "technical SEO audit"
  - "check rel=canonical and hreflang"
  - "validate robots.txt and sitemap.xml"
  - "audit JSON-LD structured data"
  - "diagnose search crawlability and noindex directives"
  - "check SEO metadata and crawlability"
  - "inspect HTML SEO hygiene"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Technical SEO Audit

Lint crawlability, indexability, canonicals, hreflang clusters, JSON-LD
structured data, `robots.txt`, and `sitemap.xml` deterministically on local
files or live public URLs. Live fetches always use DNS-pinned, SSRF-safe
`lib/fetch-page.mjs`.

## Quick Start

```bash
node skills/technical-seo-audit/scripts/seo-audit.mjs --selftest --json
node skills/technical-seo-audit/scripts/seo-audit.mjs skills/technical-seo-audit/examples/hello-site.html \
  --base-url https://acme.test/docs/getting-started \
  --robots skills/technical-seo-audit/examples/hello-robots.txt \
  --sitemap skills/technical-seo-audit/examples/hello-sitemap.xml --json
```

## CLI Flags and Output

- Offline mode: `<file.html>` (or `--html <file>` / `-`), `--base-url <url>`, `--robots <file>`, `--sitemap <file>`.
- Live URL mode: `--url <https://...>` (or positional URL), `--check-crawl-files` (also fetches `/robots.txt` and `/sitemap.xml`), `--allow-cross-site`, `--max-bytes <n>`, `--timeout-ms <n>`, `--accept <header>`.
- `--json`, `--fail-on <critical|high|medium|low|none>`, `--disable <rule-id>`, `--config <json|file>`, `--out <path> [--force]`.

## Core Checks

- **Meta & indexability:** `<title>` and meta description length, viewport, charset, `html[lang]`, accidental `noindex`, Open Graph, and Twitter card completeness.
- **Canonicals & hreflang:** single absolute canonical, HTTPS-to-HTTP downgrade, canonical/noindex conflict, BCP-47 locale validation, self-reference, duplicate locales, and `x-default`.
- **Structured data:** JSON-LD syntax, `schema.org` `@context`, `@type`, `@graph` traversal, and required fields for Article, Product, FAQPage, BreadcrumbList, Organization, and WebSite.
- **Crawl files & content:** `robots.txt` wildcard or path-specific `Disallow` (including sitemap URL cross-check), XXE-safe `sitemap.xml` validation, heading hierarchy, missing `alt`, thin content, and internal `rel="nofollow"`.

## Errors

Exit codes follow the uniform skill CLI contract (`0` clean, `1` runtime/fetch,
`2` usage/schema/SSRF/no-clobber, `3` warnings only, `4` blocked/gated fetch,
`5` findings at threshold). See [ERRORS.md](ERRORS.md) for `GSKILLS_SEO_*` codes.
