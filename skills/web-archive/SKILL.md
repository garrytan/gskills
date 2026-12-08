---
name: web-archive
version: 1.0.0
description: |
  Save a lasting copy of a web page before it changes or disappears: one
  self-contained HTML file with its styles and images inlined, a screenshot,
  and a receipt with the capture time and a SHA-256 hash so you can later show
  the copy was not edited. Works on one URL, a list, or a file of URLs.
triggers:
  - "archive this page"
  - "save a copy of this page"
  - "archive these links"
  - "preserve this web page"
  - "snapshot this url before it changes"
  - "web archive"
tools:
  - exec
mutating: true
proactive: on-request
env:
  - GSKILLS_BROWSER
  - GSKILLS_MONOLITH
---

# Web archive: a lasting, checkable copy of a page

Pages change and links rot. When the user cites a page, relies on a statement,
pricing page, policy or announcement, or says "save this", make a copy that
still opens years from now and can be checked for tampering.

Archiving the user's own source material is reversible and cheap, so when a
conversation leans on a page that looks likely to change (terms, prices, a
statement, a job post), offer to archive it, or just do it when the user has
asked you to keep sources.

## What you get, per URL

| File | What it is |
|---|---|
| `<slug>.html` | the page as one file, with CSS, images and fonts inlined, made by [monolith](https://github.com/Y2Z/monolith) |
| `<slug>.png` | a screenshot from your local headless browser |
| `<slug>.meta.json` | URL, capture time (UTC), byte sizes, SHA-256 of each file, the tools used; `blockedRequests` lists any page resources refused because they pointed inside your machine or network, and `partial: true` marks a copy with refused resources or no screenshot |

## Setup

Install monolith once (`cargo install monolith`, `brew install monolith`, or a
release binary from its project page). Have Chrome, Chromium or Edge installed
for the screenshot, or set `GSKILLS_BROWSER` to its path. Without monolith the
script saves the browser-rendered HTML instead and says so in the receipt
(images stay as links, so it is a weaker copy).

## Run it

```bash
node skills/web-archive/scripts/archive.mjs https://example.com/terms
node skills/web-archive/scripts/archive.mjs https://example.com/a https://example.com/b --out archive/2026-q1
node skills/web-archive/scripts/archive.mjs --file urls.txt --no-js
```

Default output folder is `./web-archive/`. `--no-js` strips scripts from the
copy and adds a Content-Security-Policy tag at the top of the page that tells
the browser not to run scripts, plugins or frames. Keep scripts only when the
page needs them to show its content.

## Rules

- Before archiving, the script makes one plain request. If the page asks for a
  login, payment, a subscription or shows an automated-visitor check, it skips
  that URL and records why. Archive only what anyone can read.
- After archiving, file the receipt where it will be found: append the archive
  path and hash to the brain page that cites the URL (`append_page`), so the
  claim and its evidence stay together. Saving to the brain can cost money.
  GBrain's fact extraction is on by default: when GBrain has a key for a chat
  model (Anthropic, OpenAI or a provider you set up), each page you write or
  change can start a paid model call that reads the new text. `gbrain config
  set facts.extraction_enabled false` turns it off for the whole brain. So
  before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save:
  list what you would have saved in your report. To add to a page that already
  exists, append to it (`append_page`) instead of replacing it, unless this
  skill says otherwise.
- To check a copy later: `sha256sum <slug>.html` and compare with the receipt.
- Archives can be large. Ask before archiving more than about 50 pages.

## Hardening notes

- **Added flags and env:** `scripts/archive.mjs` supports `--yes`, `--keep-js`, and `--help`, and honors `GSKILLS_MONOLITH` when selecting the monolith binary.
- **SSRF and archival hygiene:** Strips auth and tracking parameters where configured, blocks private, loopback, and link-local targets, strips active JS by default unless `--keep-js` is explicitly requested, and verifies the resulting offline HTML snapshot before reporting success.
