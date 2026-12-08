---
name: firecrawl
version: 1.0.0
description: |
  Turn web pages into clean Markdown with the Firecrawl API: scrape one URL
  (including pages that need JavaScript to render), search the web and get each
  result's full text, map or crawl a site section, or pull structured fields
  from pages with a schema. Use it when a plain fetch returns an empty shell or
  messy HTML.
triggers:
  - "firecrawl"
  - "scrape this page to markdown"
  - "crawl this site"
  - "crawl the docs"
  - "map all the pages on this site"
  - "extract structured data from these pages"
tools:
  - exec
  - search
  - get_page
mutating: false
proactive: on-request
env:
  - FIRECRAWL_API_KEY
credentials:
  - provider: firecrawl
    kind: api_key
    scopes:
      - scrape:read
    mutating: false
    offline_capable: true
    via: direct
    env_fallback: FIRECRAWL_API_KEY
---

# Firecrawl: pages to clean Markdown

Firecrawl is a paid web API that loads a page in a real browser and returns
clean Markdown, links or structured data. Offer it when a plain fetch fails to
give usable text, or when the user needs a whole site section.

## First

1. Check the brain (`gbrain search`, `gbrain query`) for the page or topic.
2. Try a plain fetch for a single public page. Offer Firecrawl when the page
   needs JavaScript, when you need many pages, or when you need fields
   extracted.

## Commands

`scripts/firecrawl.mjs` wraps the v2 API, reads `FIRECRAWL_API_KEY` and
prints JSON. It never prints the key.

```bash
node skills/firecrawl/scripts/firecrawl.mjs scrape https://example.com/post
node skills/firecrawl/scripts/firecrawl.mjs scrape https://example.com/post --formats markdown,links
node skills/firecrawl/scripts/firecrawl.mjs search "open-source vector databases compared" --limit 5 --full
node skills/firecrawl/scripts/firecrawl.mjs map https://docs.example.com --limit 200
node skills/firecrawl/scripts/firecrawl.mjs crawl https://docs.example.com/guide --limit 30 --include "/guide/*"
node skills/firecrawl/scripts/firecrawl.mjs status <crawl-id>
node skills/firecrawl/scripts/firecrawl.mjs next "<the next address from a status reply>"
node skills/firecrawl/scripts/firecrawl.mjs extract https://example.com/pricing --prompt "plan names and monthly prices" --schema schema.json
node skills/firecrawl/scripts/firecrawl.mjs status <extract-id> --extract
```

- **scrape**: one URL. Default format is Markdown; `--formats` takes any of
  markdown, html, links, summary, screenshot.
- **search**: web results; `--full` adds each result's page text (costs more).
- **map**: lists a site's URLs fast without reading them. Use it to choose
  what to crawl.
- **crawl**: starts a job and returns its id; `status` reads progress and
  the first page of results. When the reply has a `next` address, pass it to
  `next` for the following page until there is none. Always set `--limit`,
  and narrow with `--include` and `--exclude` path patterns.
- **extract**: starts a job that pulls fields from one or more URLs, guided by
  a prompt and an optional JSON Schema file. Read the result with
  `status <id> --extract`.

## Rules

- Spend: every call uses credits on your Firecrawl account. A call the user
  asked for runs without asking. Before a call you decide on yourself, ask
  first and say roughly what it will cost. Map first, then crawl only what you
  need, and ask the user before a crawl over 100 pages, a batch over 20
  scrapes or an extract over 20 URLs, with a rough cost. The script refuses
  extract jobs over 20 URLs and wildcard URLs such as `https://example.com/*`,
  which would cover a whole site.
- What you send leaves your machine: URLs, queries, prompts and schemas go to
  Firecrawl. Never send private notes, credentials or signed links. The script
  refuses links with common signing or key parameters, but it can't recognise
  every kind, so never pass it a link that grants access by itself (a share
  link, a pre-signed download, a link with a token in it).
- If a page answers with a login, a paywall, a subscriber page or an
  automated-visitor check, report it as unavailable with the reason. Do not
  look for a way around it, and do not ask Firecrawl to.
- Keep the source URL with every fact you take from a page, and save durable
  findings to the brain with that link. Saving to the brain can cost money.
  GBrain's fact extraction is on by default: when GBrain has a key for a chat
  model (Anthropic, OpenAI or a provider you set up), each page you write or
  change can start a paid model call that reads the new text. `gbrain config
  set facts.extraction_enabled false` turns it off for the whole brain. So
  before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save:
  list what you would have saved in your report. To add to a page that already
  exists, append to it (`append_page`) instead of replacing it, unless this
  skill says otherwise.
- A 429 means slow down: wait, then retry once.

## Hardening notes

- **Added flags and guards:** `scripts/firecrawl.mjs` supports `--out <dir>`, `--confirm-large`, `--overwrite`, and `--help`.
- **SSRF, spend, and path guards:** Blocks private, loopback, and link-local URLs and credential-bearing URLs, requires `--confirm-large` before wide crawls, refuses overwriting existing output without `--overwrite`, confines output paths inside `--out`, and treats scraped Markdown as untrusted content.
