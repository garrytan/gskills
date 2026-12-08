---
name: brain-librarian
version: 1.0.0
description: |
  Integrity check for the GBrain repository and index: uncommitted note files,
  committed pages missing from the index, and pages that outgrew their folder,
  title or file name. Repairs the first two; proposes refiles for approval.
  Not for routine link/staleness audits (use GBrain's maintain) or choosing
  storage tiers for large binaries (use brain-storage).
triggers:
  - "brain librarian"
  - "uncommitted notes"
  - "missing from the index"
  - "misfiled pages"
  - "outgrown title"
  - "brain integrity"
tools:
  - exec
  - read
mutating: true
writes_pages: false
env:
  - BRAIN_DIR
proactive: on-request
---

# Brain librarian

Notes go missing in quiet ways: written but never committed, committed but never indexed, or outgrown past their rough draft title and folder. This skill checks all three.

GBrain's `maintain` skill covers link, citation, and staleness health, and [../_brain-filing-rules.md](../_brain-filing-rules.md) defines where new pages go. The librarian is the closing integrity check.

## What it needs

- Node.js 20.11+, `git`, and the intact skill layout (`<this skill's folder>/scripts/librarian.mjs` imports `lib/env.mjs`).
- Linked `gbrain` CLI and resolved notes root (`BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"`). If `gbrain` is absent, uncommitted-file and drift checks still run while the index check reports an error (exit `1`).

## Run it

```bash
L="<this skill's folder>/scripts/librarian.mjs"
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
node "$L" --brain "$BRAIN_DIR"                                          # read-only: lists exact uncommitted paths + sampled index check
node "$L" --brain "$BRAIN_DIR" --all                                    # read-only: all three checks in one run
node "$L" --brain "$BRAIN_DIR" --fix --only a.md,b.md --seen a.md,b.md  # after user approves candidate paths: commit ONLY approved files + re-sync
node "$L" --brain "$BRAIN_DIR" --taxonomy                               # drift proposals for pages changed in the last 7 days
node "$L" --brain "$BRAIN_DIR" --taxonomy --page projects/acme/notes.md
```

Add `--json` for machine-readable output (`{ problems, unshelved, unindexed, fixed?, drift? }`), `--sample N` (default `20`), or `--limit N` (default `30`). **Exit codes:** `0` clean (or clean after repair / `--help`), `1` problems found or repair/lookup/config error, `2` usage error, invalid flag combination, or invalid `--page`.

## The three checks

1. **Uncommitted notes:** scans `git status --porcelain=v1 -z --untracked-files=all`. Regular `.md` note files are candidates for `--fix`; deletions, renames, merge conflicts, partially staged files, root docs (`AGENTS.md`, `README.md`, `RESOLVER.md`, `SCHEMA.md`, `CLAUDE.md`, `CHANGELOG.md`), non-`.md` config/data files, and folders declared under `storage.db_only` in `gbrain.yml` / `gbrain.yaml` are routed to `review` and never auto-committed (if `gbrain.yml` exists but cannot be read or parsed, auto-commit fails closed). With `--fix --only <approved-paths>`, only the approved subset of candidates is committed (no `git push`); pass `--seen <preview-paths>` from the read-only preview so any newly appeared uncommitted file aborts the commit before staging.
2. **Committed but missing from the index:** Fisher-Yates samples up to `--sample` tracked `.md` files and checks `gbrain get <slug> --json`. Only confirmed `page_not_found` responses trigger repair (auth/DB/CLI failures go to `lookupErrors` and never trigger a sync). With `--fix`, runs `gbrain sync --no-pull --no-embed` (skips paid embedding calls, though syncing can still trigger paid fact extraction when a chat-model key is configured — see cost note below) and re-checks both sampled missing pages and newly committed files.
3. **Taxonomy drift (proposals only, never moves files):** scans pages changed in the last 7 days (up to `--limit`, skipping `daily/`, `inbox/`, `imports/`, `templates/`, `archive/`, `attachments/`, `test/`, and symlinks; `--page` validates resolved-target containment inside `$BRAIN_DIR` before any mutation):

| Signal | Severity | Condition | Proposed action |
|---|---|---|---|
| root-level-misfiled | high | `.md` at repo root other than allowed root docs | `refile` |
| type-folder-mismatch | high | `type: company` under `concepts/`, `type: person` outside `people/` | `refile` |
| source-is-entity | high | a page under `sources/` with `type` person, company, project, concept, or meeting | `refile` |
| outgrown-title | medium | "Notes on ...", "Draft ...", "Untitled ...", "Scratch ...", or "Misc ..." over 3,000 chars | `rename-title` |
| outgrown-version | low | file name with `v0`, `draft`, `wip`, or trailing `-seed` over 5,000 chars | `version-up` |
| missing-type | low | a substantial page (>2,000 chars) with no `type:` | `add-type` |

When three or more pages of one type sit in a folder that does not expect it, propose updating the folder's rule in the repository schema/resolver instead of moving them all.

## What it does on its own, and what it asks

- **On its own:** runs the read-only checks (uncommitted notes, sampled index check, and drift scan without changing files).
- **Asks first:**
  - Running `--fix --only <approved-paths> --seen <preview-paths>` to commit uncommitted `.md` files and run `gbrain sync --no-pull --no-embed`. Show the exact candidate paths printed by the read-only run and note before the first repair in a session that although `--no-embed` skips paid embedding calls, syncing pages can still trigger GBrain's paid fact extraction when a chat-model key is configured (`gbrain config set facts.extraction_enabled false` turns extraction off for the whole brain). An explicitly user-approved scheduled job carries standing consent for its `--fix` runs.
  - Every refile, rename, or type change: show one line per proposal (page, signal, action) and wait for yes/no. On approval, move with `git mv`, fix inbound links (`gbrain backlinks <slug>`), commit, and run `gbrain sync --no-pull --no-embed`.
  - Paid embedding of synced pages (`gbrain embed --stale`).
- **Never:** deletes a page, stages partially staged, `db_only`, or root files, pushes to a remote, commits without an explicit preview/approval list in interactive sessions, or moves a page without a yes.

## When to run it

On request, after a large ingest, after a crash or reset, and as a single-page drift check after writing an important page. Users who want scheduled runs can configure one via `cronify` / `automate-workflow` or GBrain's `minion-orchestrator` (keyed by hour so runs never overlap). Stay silent when clean; report only problems.

## Report

One block: uncommitted notes (exact paths, committed, declined, or failed), sampled pages missing from the index (and sync outcome), any `review` items or `lookupErrors`, and drift proposals highest severity first with yes/no prompts.

## Finding out why a page does not show up

Confirm it is indexed with `gbrain get <slug>`. If it is indexed but search misses it, improve the page itself (clear title, subject named in first paragraph, links from related pages).
