---
name: brain-enrichment-pipeline
version: 1.0.0
description: |
  Hot capture, cold enrich: append a one-line backlog entry after a lookup
  returns something useful, then process the backlog in a batch into page
  updates and mark entries done. Not for software issue/sprint backlogs,
  security/API audit logs, single-article or message enrichment (use
  article-enrichment, message-enrichment, or post-ingestion-enrichment), or
  live external lookups (use GBrain's enrich).
triggers:
  - "enrichment backlog"
  - "brain enrichment pipeline"
  - "process the enrichment backlog"
  - "enrich from the backlog"
  - "log this for enrichment"
tools:
  - exec
  - read
  - search
  - query
  - get_page
  - put_page
  - edit_page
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

An agent looks things up all day: a company's latest round, who runs a project, what a paper found. Writing a full page mid-conversation is slow, so this skill splits the work in two: a fast one-line local capture now, and a careful batch later.

## What it needs

- Node.js 20.11+ and `<this skill's folder>/scripts/backlog.mjs` (imports `lib/env.mjs` and `lib/privacy-check.mjs`; if invoking it prints `MODULE_NOT_FOUND`, link the skill from the repository root rather than copying the folder alone).
- GBrain linked to the user's brain (`BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"`) for Phase 2 reads and page updates.
- Local backlog store: `$GSKILLS_HOME/enrichment/backlog.jsonl` (`GSKILLS_HOME` defaults to `~/.gskills`; directory `0700`, files `0600`).

## Phase 1: capture (during the conversation, seconds)

Passive background capture is **off by default** and enforced in `backlog.mjs` via `$GSKILLS_HOME/enrichment/enabled`. `node "$B" enable` only toggles this local opt-in marker; cross-session passive capture requires either invoking `backlog.mjs log --passive ...` from the harness's post-tool hook or adding a one-line standing instruction in the user's harness instructions (`AGENTS.md` / `CLAUDE.md`) — always name the exact persistent config/hook file and obtain explicit user approval before editing it. `node "$B" disable` pauses passive capture immediately. Direct one-shot requests (`"log this for enrichment"`) call `backlog.mjs log` without `--passive`. `backlog.mjs log` screens every persisted field (`--source`, `--summary`, `--ref`, `--query`, `--entity`, `--data-hash`) with `lib/privacy-check.mjs` and refuses secret/token shapes.

```bash
B="<this skill's folder>/scripts/backlog.mjs"
node "$B" enable                                # only after user asks to enable passive capture
HASH="$(printf %s "$RAW_RESULT" | shasum -a 256 | awk '{print $1}')"
node "$B" log --source "web search" \
  --ref "https://example.com/news/acme-lisbon" \
  --query "Acme Lisbon office" \
  --data-hash "$HASH" \
  --summary "Acme opened a second office in Lisbon and is hiring a head of sales" \
  --entity "company:Acme" --entity "person:Jordan Lee"
```

- Always pass `--ref <url-or-record-id>` (a URL, page slug, or private record ID) so Phase 2 can cite every claim without fresh outside lookups. Pass `--passive` in automated/hook invocations so capture stops cleanly when disabled.
- `--entity` takes `person`, `company`, `concept`, or `project`, a name, and optionally `:<slug>`.
- `--data-hash <sha256>` skips identical raw payloads logged within 24 hours; `--log <file>` overrides the backlog path on any subcommand.

Skip routine lookups with nothing new (calendar slot checks, health checks) and anything the user asked not to keep.

## Phase 2: enrich (in a batch)

```bash
B="<this skill's folder>/scripts/backlog.mjs"
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR is unset or not a directory" >&2; exit 1; }
node "$B" pending --brain "$BRAIN_DIR"
```

This prints open entries grouped by entity, most-mentioned first. `exists` checks only the local `$BRAIN_DIR` filesystem; always confirm live existence with `get_page` / `gbrain get <slug>` before creating a new page (a page may exist only in the database). Entries logged with no `--entity` appear under `unsorted`: triage them to an existing page, create a note if warranted, or mark skipped with `--skip-reason`.

For each group (after the session's first-save consent gate below):

1. Search and resolve the canonical entity slug first (`search` / `query` / `gbrain search`) so an existing page with an alias or slightly different slug is never duplicated, then read it (`get_page` / `gbrain get <slug>`).
2. Merge only the facts already in the backlog (never run fresh outside lookups), following [../_brain-filing-rules.md](../_brain-filing-rules.md) (and GBrain's optional `brain-ingest-gate` / `enrich` if installed):
   - Edit current state in place in the page's main section (`edit_page`).
   - Append dated events to the timeline section with the captured `--ref` / source.
   - Create a new page with `put_page` only for recurring or high-value entities (a single passing mention gets one line on a related page; ask first before creating more than 5 new pages in one batch). Quarantine legacy entries with no `--ref` for manual triage instead of writing unsourced facts.
3. Persist changes via `put_page` / `edit_page` (or `gbrain sync` if edited locally), then mark entries done. For multi-entity entries, pass `--entity "company:Acme"` (or `company:acme`) as each group finishes — the entry stays open for remaining entities until all are handled. For skipped entries, record `--skip-reason`:

```bash
node "$B" done 3f2a9c1e7b04 --entity "company:Acme" --pages companies/acme.md
node "$B" done 8d1e0a5c2f93 --skip-reason "passing mention only; no new fact"
```

Report in a few lines: entities processed, pages created, pages updated, entries skipped and why.

## Upkeep

```bash
B="<this skill's folder>/scripts/backlog.mjs"
node "$B" check            # counts, corrupt lines, oldest open age, passiveEnabled state
node "$B" rotate --days 30 # archive processed entries older than 30 days
```

## Sources

Anything the user's agent already uses: web search, the user's own mail, calendar and meeting tools, saved articles, public APIs. This pipeline only records what a lookup returned; it never starts lookups on its own and never calls private-individual data brokers.

## What it does on its own, and what it asks

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI, or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. Before the first save in a session, tell the user that and ask once; after a yes, save without asking again (a yes that starts a routine covers that routine's saves; if nobody is there to answer, don't save and list what you would have saved). Edit main sections in place (`edit_page`), append dated timeline lines, and create new pages with `put_page`.

- **On its own (after opt-in / session consent):** append local Phase 1 entries via `--passive` while enabled; update existing pages in Phase 2 once the session's one-time save approval has been granted.
- **Asks first:** running `backlog.mjs enable` for passive capture (and separately naming and approving any persistent `AGENTS.md`/`CLAUDE.md`/hook file edit), the session's first brain write (paid extraction notice), creating more than 5 new pages in one batch (show the list), and any paid lookup.
- **Never:** writes unsourced facts, stores secret/token shapes in the backlog, or logs other people's private messages beyond the user's own notes.

## When to run phase 2

When asked, at the end of a working session, or 2–3 times a day as a scheduled job (via `cronify` / `automate-workflow`, or GBrain's `minion-orchestrator`). When offering the job, disclose GBrain's paid fact extraction; the user's yes covers the job's saves. Stay silent when the backlog is empty.
