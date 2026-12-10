---
name: brain-enrichment-pipeline
version: 1.0.0
description: |
  Hot capture, cold enrich: append a one-line backlog entry after a lookup
  returns something useful, then process the backlog in a batch into page
  updates and mark entries done.
triggers:
  - "enrichment backlog"
  - "brain enrichment pipeline"
  - "process the backlog"
  - "log this for enrichment"
  - "api audit log"
mutating: true
writes_pages: true
writes_to:
  - people/
  - companies/
  - concepts/
  - projects/
env:
  - BRAIN_DIR
  - GSKILLS_HOME
proactive: on-request
---

# Brain enrichment pipeline: capture hot, enrich cold

An agent looks things up all day: a company's latest round, who runs a project, what a paper found. Most of it is forgotten when the conversation ends. Writing a full page in the middle of a conversation is slow, so this skill splits the work in two: a fast one-line capture now, and a careful batch later.

## Phase 1: capture (during the conversation, seconds)

Once the user has turned this on (it is off until they ask for it), after any search or tool call that returns something worth keeping (a fact about a person, company, project or idea the user cares about), append one entry:

```bash
node skills/brain-enrichment-pipeline/scripts/backlog.mjs log --source "web search" \
  --summary "Acme opened a second office in Lisbon and is hiring a head of sales" \
  --entity "company:Acme" --entity "person:Jordan Lee"
```

- `--entity` takes `person`, `company`, `concept` or `project`, a name, and optionally `:<slug>`.
- `--data-hash <sha256 of the raw result>` skips the same result logged again within 24 hours.
- The backlog is `$GSKILLS_HOME/enrichment/backlog.jsonl` (or `--log <file>`), where `GSKILLS_HOME` defaults to `~/.gskills`. It stays on the user's machine.

Log when in doubt; the batch decides what is worth a page. Do not log routine lookups with nothing new (checking a calendar slot, a health check), or anything the user asked you not to keep.

## Phase 2: enrich (in a batch)

```bash
node skills/brain-enrichment-pipeline/scripts/backlog.mjs pending --brain "$BRAIN_DIR"
```

This prints open entries grouped by entity, most-mentioned first, with whether each page exists. For each group:

1. Read the existing page (`gbrain get <slug>`) if there is one.
2. Merge the new facts: current state into the page's main section, dated events into its timeline, each with its source. Follow GBrain's `brain-ingest-gate` and `enrich` skills for page structure and for whether a new page is warranted, but skip their outside lookups: this batch writes only what the backlog already holds. A person or company mentioned once in passing gets a line on a related page, not a page of their own.
3. Commit the changed pages, then mark the entries done, naming the pages you wrote. An entry that names several entities is marked done only once every one of them has been handled:

```bash
node skills/brain-enrichment-pipeline/scripts/backlog.mjs done 3f2a9c1e7b04 8d1e0a5c2f93 --pages companies/acme.md,people/jordan-lee.md
```

Report in a few lines: entities processed, pages created, pages updated, entries skipped and why.

## Upkeep

```bash
node skills/brain-enrichment-pipeline/scripts/backlog.mjs check            # counts, corrupt lines, age of the oldest open entry
node skills/brain-enrichment-pipeline/scripts/backlog.mjs rotate --days 30 # move processed entries older than 30 days to a monthly archive file
```

## Sources

Anything the user's agent already uses: web search, the user's own mail, calendar and meeting tools, saved articles, public APIs. This pipeline only records what a lookup returned; it never starts lookups on its own, and it is not a reason to call data vendors that sell profiles of private individuals.

## What it does on its own, and what it asks

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. So before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a page that already exists, append to it (`append_page`) instead of replacing it, unless this skill says otherwise.

- **On its own:** log entries during conversations, and update existing pages from the backlog.
- **Asks first:** creating more than a handful of new pages in one batch (show the list), and any lookup that costs money.
- **Never:** writes facts without a source, or logs the content of other people's private messages beyond what the user's own notes already hold.

## When to run phase 2

When asked, at the end of a working session, or two or three times a day as a GBrain job for users who want it (see `minion-orchestrator`). When you offer the job, say that its saves can start GBrain's paid fact extraction; the user's yes covers the job's saves. Stay silent when the backlog is empty.

## Hardening notes

- **Added flags:** `scripts/backlog.mjs` supports `--passive`, `--ref <id>`, `--query <text>`, and `--skip-reason <text>` with bounded atomic lockfile handling so concurrent capture and enrichment runs never corrupt the backlog JSONL.
- **Failure and lock recovery:** Malformed JSONL lines are quarantined and reported rather than silently dropped; stale lockfiles are detected and reported cleanly with recovery instructions instead of blindly overwritten.
- **Verification:** Confirm every enriched page links back to its captured source before marking the backlog item done, and keep Phase 1 capture non-blocking.

## Remote GBrain (`connect` mode)

- **Remote-ready steps:** Interactive enrichment reads and page updates work over remote MCP (`search`, `get_page`, `edit_page`, `put_page`, `add_link`) alongside local `scripts/backlog.mjs` queue tracking.
- **Host-only boundary:** Batch host-side `gbrain extract`, `gbrain embed`, and `gbrain sync` jobs require a local GBrain host engine; when refused with `requires_local_engine`, hand the printed command to the host admin.
- **Write discipline:** Read each target page before updating, use revision-aware `edit_page` with absolute file paths when invoking the thin client, and never inspect `~/.gbrain` directly.
