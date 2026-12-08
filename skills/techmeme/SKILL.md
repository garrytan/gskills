---
name: techmeme
version: 1.0.0
description: |
  Read Techmeme's public front-page feed of top technology news and commentary:
  today's headlines, stories since a time, or headlines matching a topic,
  filtered to what the user cares about. Use it for a quick tech news check or
  as one source in a morning briefing.
triggers:
  - "techmeme"
  - "what's on techmeme"
  - "tech headlines today"
  - "top tech news"
  - "what's happening in tech"
tools:
  - exec
  - search
  - append_page
mutating: true
proactive: on-request
---

# Techmeme: top tech headlines

[Techmeme](https://www.techmeme.com) is an edited front page of technology
news. Its public RSS feed lists the current top stories with the original
publication. This skill reads that feed; it needs no key and no extra install.

## Run it

```bash
node skills/techmeme/scripts/techmeme.mjs headlines --n 15
node skills/techmeme/scripts/techmeme.mjs since 6h
node skills/techmeme/scripts/techmeme.mjs search "chips" "export rules"
```

Each item has the headline, the original publication, the original article's
link (`url`), the Techmeme discussion link and the time. When the feed item
has no recognisable original link, `url` is `null`: give the discussion link
and say it is Techmeme's page, not the publisher's. A response that is not a
complete RSS feed, or that was cut off, is reported as an error rather than an
empty list. `search` matches any of the words or phrases you
give, case-insensitively.

## Using the results

- Filter for the user's interests. Read them from the brain (`gbrain search`
  for the user's stated interests, companies they follow, current projects)
  rather than guessing; if nothing is recorded, show the top stories and ask
  once what to watch, then save the answer.
- Lead with the two or three stories that matter to the user and say why in a
  line each. Link the original article, not just Techmeme.
- The feed is a snapshot of the front page, roughly the last day, so `since`
  cannot reach further back than the feed does. For a story worth tracking,
  add it to the relevant brain page with `append_page` (headline, link, date).
- Saving to the brain can cost money. GBrain's fact extraction is on by
  default: when GBrain has a key for a chat model (Anthropic, OpenAI or a
  provider you set up), each page you write or change can start a paid model
  call that reads the new text. `gbrain config set facts.extraction_enabled
  false` turns it off for the whole brain. So before the first save in a
  session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have
  saved in your report. To add to a page that already exists, append to it
  (`append_page`) instead of replacing it, unless this skill says otherwise.
- Read the feed at most every few minutes; it is a small public site.

## Hardening notes

- **Feed hygiene and hostname pinning:** `scripts/techmeme.mjs` enforces a pinned Techmeme hostname allowlist, decodes HTML/numeric entities safely, validates XML nesting depth, and treats all scraped headline text strictly as untrusted data.
