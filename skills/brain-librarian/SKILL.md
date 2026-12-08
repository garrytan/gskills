---
name: brain-librarian
version: 1.0.0
description: |
  Integrity check for the GBrain repository and index: uncommitted note files,
  committed pages missing from the index, and pages that outgrew their folder,
  title or file name. Repairs the first two; proposes refiles for approval.
triggers:
  - "brain librarian"
  - "uncommitted notes"
  - "missing from the index"
  - "misfiled pages"
  - "outgrown title"
  - "brain integrity"
mutating: true
writes_pages: false
env:
  - BRAIN_DIR
proactive: on-request
---

# Brain librarian

Notes go missing in quiet ways. A page is written but never committed, and the next reset throws it away. A page is committed but never indexed, so search never finds it. A page that started as a rough note grows into the main write-up on its subject and still sits under its old title in the wrong folder. This skill catches all three.

GBrain's `maintain` skill covers link, citation and staleness health, and `brain-taxonomist` decides where new pages go. The librarian is the closing check: did what was written actually land, and does it still sit in the right place?

## Run it

```bash
node skills/brain-librarian/scripts/librarian.mjs                  # uncommitted notes + a sample of pages checked against the index
node skills/brain-librarian/scripts/librarian.mjs --fix            # also commit those notes and re-sync the index
node skills/brain-librarian/scripts/librarian.mjs --taxonomy       # drift proposals for pages changed in the last 7 days
node skills/brain-librarian/scripts/librarian.mjs --taxonomy --page projects/acme/notes.md
```

It reads the notes repository from `--brain <dir>` or the `BRAIN_DIR` environment variable. `--json` gives machine-readable output, `--sample N` sets how many pages to check against the index (default 20) and `--limit N` how many recent pages the drift scan reads (default 30). It exits 0 when clean and 1 when it found something.

## The checks

1. **Uncommitted notes.** `git status` in the notes repository, limited to `.md`, `.yaml` and `.json` files. With `--fix` it commits exactly those Markdown files, locally, with a plain message; deletions, renames and settings files are listed for the user and never committed automatically. It never pushes; the user's normal GBrain commit path does that, if their setup pushes at all.
2. **Pages missing from the index.** A random sample of committed pages, each looked up with `gbrain get <slug> --json`. Only a `page_not_found` reply counts as missing; any other error (the service may be down) is listed separately as a lookup error and nothing is synced for it. With `--fix` it runs `gbrain sync --no-pull --no-embed` for the default source and looks up the missing pages again, reporting how many are still missing. `--no-embed` keeps that sync free: a setup that embeds on sync would otherwise send the pages to its embedding provider and pay for it. Embedding the synced pages (`gbrain embed --stale`) is a separate paid step: offer it with the number of pages, and run it only on a yes. If pages are still missing after that, run `gbrain sources status` and follow what it names (a held file usually has a frontmatter problem that `gbrain repair frontmatter` previews).
3. **Drift** (`--taxonomy`), proposals only:

| Signal | Severity | What it catches | Proposed action |
|---|---|---|---|
| root-level-misfiled | high | a page at the top of the repository instead of in a folder | refile |
| type-folder-mismatch | high | `type: company` under `concepts/`, `type: person` outside `people/` | refile |
| source-is-entity | high | a page under `sources/` that is really a person, company, project or concept | refile |
| outgrown-title | medium | "Notes on ..." or "Draft ..." over 3,000 characters | rename the title |
| outgrown-version | low | a file name with v0, draft, seed or wip over 5,000 characters | rename the file |
| missing-type | low | a substantial page with no `type:` | add a type |

When three or more pages of one type sit in a folder that does not expect it, propose changing the folder's rule (in the repository's own schema or resolver file) instead of moving them all.

## What it does on its own, and what it asks

- **On its own:** runs the checks, commits notes that were written and left uncommitted, and re-syncs the index without embedding. All of these only make what the user already wrote safe and findable, and none of them spends money.
- **Asks first:** every refile, rename or type change. Show each proposal as one line (page, signal, proposed action) and wait for yes or no per line. When the user approves a move, move the file with `git mv`, fix inbound links (`gbrain backlinks <slug>` lists them), commit, and re-sync with `gbrain sync --no-pull --no-embed`. Also asks before embedding synced pages (`gbrain embed --stale`), a paid call to the embedding provider.
- **Never:** deletes a page, or moves one without a yes.

## When to run it

On request, after a large ingest, after a crash or reset, and as a single-page drift check right after writing an important page. Users who want it on a schedule can submit it as a GBrain job (see the `minion-orchestrator` skill) once an hour, keyed by the hour so two runs never overlap. Stay silent when everything is clean; report only problems.

## Report

One block: how many notes were uncommitted (and whether they are now committed), how many sampled pages were missing from the index (and whether a sync fixed it), and the drift proposals, highest severity first, each with its yes or no question.

## Finding out why a page does not show up

First confirm it is indexed: `gbrain get <slug>` returns it. If it is indexed but a search does not surface it, the fix is usually the page itself (a vague title, a first paragraph that never names the subject, no links from related pages), not the index.

## Hardening notes

- **Added flags:** `scripts/librarian.mjs` supports `--all`, `--only <checks>`, `--seen <file>`, `--porcelain`, and `--help`.
- **Safe read-only default:** Audit checks never mutate notes or git history; when reporting stale or orphaned pages, write any state cache atomically and skip symlinks that escape the brain root.
- **Recovery:** If `gbrain` index checks report lock contention or missing index files, report the exact command and exit status without deleting index state on your own.
