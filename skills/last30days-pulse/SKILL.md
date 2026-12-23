---
name: last30days-pulse
version: 1.0.0
description: "Gather, deduplicate, cluster, and score recent community discussions about a topic across official public APIs within a strict 30-day recency window. Combines zero-key public feeds (Hacker News Algolia, GitHub Search, Bluesky, arXiv, Dev.to, optional Reddit official feeds and RSS/Atom) plus optional keyed Exa, X API v2, YouTube, and Perplexity adapters with normalized scoring."
triggers:
  - "last 30 days pulse on this topic"
  - "community buzz over the past month"
  - "what have Hacker News and GitHub said this month"
  - "ranked digest from the last 30 days"
  - "recent developer discussions from the past four weeks"
  - "cross-source 30-day topic pulse"
  - "recent posts and repos from the last month"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - EXA_API_KEY
  - GITHUB_TOKEN
  - GSKILLS_TRACES_DIR
  - PERPLEXITY_API_KEY
  - REDDIT_CLIENT_ID
  - REDDIT_CLIENT_SECRET
  - X_BEARER_TOKEN
  - YOUTUBE_API_KEY
credentials:
  - provider: exa
    kind: api_key
    scopes:
      - search:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: EXA_API_KEY
  - provider: github
    kind: bearer
    scopes:
      - repo:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: GITHUB_TOKEN
  - provider: perplexity
    kind: api_key
    scopes:
      - search:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: PERPLEXITY_API_KEY
  - provider: reddit
    kind: oauth2
    scopes:
      - read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: REDDIT_CLIENT_SECRET
  - provider: x
    kind: bearer
    scopes:
      - tweet:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: X_BEARER_TOKEN
  - provider: youtube
    kind: api_key
    scopes:
      - search:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: YOUTUBE_API_KEY
---

# Last-30-Days Community Pulse

Collect and rank verified public discussions, releases, and papers from the
last 30 days across multiple official public APIs with strict two-sided date
bounds, URL deduplication, and engagement-normalized scoring. All fetches use
DNS-pinned `lib/fetch-page.mjs` and `lib/x-read.mjs` (official APIs only).

## Quick Start

```bash
node skills/last30days-pulse/scripts/pulse.mjs --selftest --json
node skills/last30days-pulse/scripts/pulse.mjs "local sql analytics" \
  --now 2026-12-07T00:00:00Z \
  --fixtures skills/last30days-pulse/examples/hello-pulse-fixtures.json --json
```

## CLI Flags and Adapters

- Zero-key default sources: `hn`, `github`, `bluesky`, `arxiv`, `devto` (plus `--rss-url <url>` for RSS/Atom feeds and opt-in `reddit` official public feed or OAuth).
- Extra adapters require `--sources`: `reddit`, `exa` (`EXA_API_KEY`), `x` (`X_BEARER_TOKEN`), `youtube` (`YOUTUBE_API_KEY`), `perplexity` (`PERPLEXITY_API_KEY`). A key is not consent. Send a topic to a paid source only on the user's request or approval for that search, within budget. A later explicit request by the same user overrides a no-paid-calls preference for that search alone; “find out more” does not.
- `--days <1..365>` (default `30`), `--now <ISO-8601>`, `--sources <csv>`, `--min-sources <n>` (default `1`), `--top <n>` (default `25`), `--fixtures <json>`, `--markdown`, `--json`, `--out <path> [--force]`.

## Scoring and Guardrails

- Strictly enforces `[now - days, now]` timestamps on every item, reporting excluded `undated`, `stale`, and `future` counts.
- Canonicalizes URLs (stripping tracking params), merges cross-source duplicates, clusters near-duplicate headlines by token-Jaccard similarity, and normalizes per-source log-engagement + recency + corroboration into a 0-100 score.
- Scrubs configured API secrets from stdout, stderr, JSON, Markdown, and error traces; fails closed with exit `4` (`GSKILLS_PULSE_NO_COVERAGE`) below `--min-sources`.

## Errors

Exit codes follow the uniform skill CLI contract (`0` full coverage, `1`
runtime/IO, `2` usage/schema/no-clobber, `3` partial coverage warning, `4`
insufficient coverage, `5` reserved). See [ERRORS.md](ERRORS.md).
