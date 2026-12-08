---
name: brain-plan
version: 1.0.0
description: |
  Write a PR-ready technical implementation spec in nine fixed sections
  (summary, problem, prior art, design, phases, tests, rollout, open
  questions, references) and save it as a durable GBrain project plan page.
  Not for opening pull requests directly (use code-pr) or weekly personal
  schedules.
triggers:
  - "write a brain plan"
  - "brain plan"
  - "pasteable implementation spec in my brain"
  - "save a PR-ready feature spec to my brain"
  - "technical design spec page in my notes"
  - "feature plan page for a coding agent"
tools:
  - exec
  - read
  - write
  - edit
  - list_pages
  - search
  - query
  - get_page
  - put_page
  - edit_page
mutating: true
writes_pages: true
writes_to:
  - projects/
proactive: on-request
---

# Brain plan: a feature spec a coding agent can run with

A good plan page is self-contained: paste it into any coding agent with the repository open and it can start the pull request without guessing what you meant. This skill writes that spec as a structured page in the user's brain notes so plans live alongside the meetings, decisions, and research that led to them. Follow [../_brain-filing-rules.md](../_brain-filing-rules.md) for canonical slugs and entity back-linking.

## What it needs

- Read access to the target code repository (to verify every file path and test convention).
- Linked GBrain via MCP tools (`list_pages`, `search`, `query`, `get_page`, `put_page`, `edit_page`) or local `gbrain` CLI (`BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"`). If neither brain write route is available, deliver the verified spec in chat or write to a user-named local file path instead of failing silently.

## Where it goes

List existing `projects/*` pages first (`list_pages` with prefix `projects/` on MCP, or `ls "$BRAIN_DIR/projects"` locally) to reuse the canonical project name. Pick ONE canonical slug `SLUG` (`projects/<project>/plans/<slug>` for a project feature, or `projects/<slug>` for a one-off, using lowercase letters, digits, and hyphens only, with no `.md` suffix) and use it identically across existence checks, saving, read-back, and links.

Before writing, check BOTH fuzzy search (`search` / `gbrain search`) AND exact target existence (`get_page` on `SLUG`, or `[ -e "$BRAIN_DIR/$SLUG.md" ]` locally) so an existing plan is never overwritten unseen:
- **Minor update to an active plan:** revise sections in place (`edit_page` or local edit) after user approval and bump `updated: YYYY-MM-DD` (git keeps history).
- **Major redesign or new direction:** choose a fresh unused slug (`get_page` confirms absent), write with `put_page`, and list the previous slug under `supersedes:`.

## Before writing

- Read the target repository: its README, agent instructions (`CLAUDE.md`, `AGENTS.md`), files the feature touches, and test layout. Every file path in the plan must exist, or be explicitly marked `(new)`.
- Pull context from the brain (`query` / `gbrain query "<feature>"`) for related meetings, decisions, and earlier plans.
- **Keep private notes out of the pasteable PR brief:** summarize engineering requirements cleanly in sections 1–8 without copying private contact info, credentials, or confidential meeting quotes into the spec body; keep internal brain links in section 9 (`References`) so pasting sections 1–8 into a coding agent or public PR never leaks private brain content.

## The template (every section, in this order)

```yaml
---
type: project
title: "<plain title>"
status: planned        # planned | in-progress | shipped | abandoned
priority: P1           # P0 | P1 | P2
created: YYYY-MM-DD
updated: YYYY-MM-DD
repo: <owner>/<repo>
branch: <suggested-branch-name>
supersedes: []
tags: []
---
```

1. **Summary** (five sentences at most): what it does, why it matters, what the user sees. Someone who reads only this knows the feature.
2. **Problem:** a concrete failing case (commands, output, inputs), root cause with links to source files, and who is affected and how often.
3. **Prior art** (if any): link, what it does, what we take, what we leave out, and why.
4. **Design:** data model changes (full SQL or types), new files with purpose, changed files with exact changes, new commands/flags/settings with defaults. Use code blocks for exact types.
5. **Phases:** separately shippable PRs, each with scope, files touched, merge checks, and safe rollback.
6. **Tests:** specific inputs and expected outputs, metrics, acceptance bar, and invariants matching repo test patterns.
7. **Rollout:** idempotent migrations, backfill cost/time estimate, kill switch, and rollback steps.
8. **Open questions:** numbered; each with options and a recommendation.
9. **References:** source files, docs, papers, and internal brain note links.

## Quality bar & pre-save check

- No placeholder text left in the draft (`<plain title>`, `<owner>/<repo>`, `<suggested-branch-name>`, `YYYY-MM-DD` in frontmatter dates, or stray `TODO`/`TBD` outside fenced code examples). A non-applicable section says so in one line.
- Every claim about code points at an existing file or marks it `(new)`. Run a fail-closed scan before saving (exits non-zero if any template placeholder remains):

```bash
[ -f /path/to/draft.md ] || { echo "draft missing" >&2; exit 1; }
if grep -nE '<plain title>|<owner>/<repo>|<suggested-branch-name>|^(created|updated):[[:space:]]*YYYY-MM-DD|\b(TODO|TBD)\b' /path/to/draft.md; then
  echo "unresolved placeholders remain" >&2; exit 1
elif [ "$?" -ne 1 ]; then
  echo "placeholder scan failed" >&2; exit 2
fi
```

- MECE: each section covers one concern; nothing said twice. Write for a smart developer new to the project.

## Finish & save

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI, or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. Before the first save in a session, tell the user that and ask once; after a yes, save without asking again (a yes that starts a routine covers that routine's saves; if nobody is there to answer, don't save and report the draft instead).

Save using the available route, then verify with read-back (`get_page` / `gbrain get "$SLUG"`):
- **MCP host:** after confirming exact slug status with `get_page`, write new plans with `put_page` (or revise an existing plan in place with `edit_page`; never append a duplicate set of the nine sections).
- **Local GBrain CLI host:** normalize `SLUG`, validate it stays strictly under `$BRAIN_DIR/projects/` (no `..`), create parent directories, write `$BRAIN_DIR/$SLUG.md`, commit **only** that file, and sync without embeddings:

```bash
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
SLUG="${SLUG%.md}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR is unset or not a directory" >&2; exit 1; }
[[ "$SLUG" =~ ^projects/[a-z0-9-]+(/plans/[a-z0-9-]+)?$ ]] || { echo "invalid plan slug: $SLUG" >&2; exit 2; }
BRAIN_REAL="$(realpath "$BRAIN_DIR")"
DEST_DIR="$BRAIN_REAL/$(dirname "$SLUG")"
mkdir -p "$DEST_DIR"
DEST_REAL="$(realpath "$DEST_DIR")"
[[ "$DEST_REAL" == "$BRAIN_REAL/projects"* ]] || { echo "destination escapes projects/" >&2; exit 2; }
DEST="$DEST_REAL/$(basename "$SLUG").md"
[ ! -L "$DEST" ] || { echo "refusing symlink destination: $DEST" >&2; exit 2; }
# For a brand-new plan, fail closed if created concurrently (for approved updates, confirm revision first):
( set -o noclobber; cat /path/to/draft.md > "$DEST" )
git -C "$BRAIN_REAL" add -- "$SLUG.md" && git -C "$BRAIN_REAL" commit -m "Add brain plan: $SLUG" -- "$SLUG.md" && gbrain sync --no-pull --no-embed
```

Return the saved page slug (and local path `$BRAIN_DIR/$SLUG.md` if saved locally). If the user wants a PDF, use `brain-pdf`; opening a PR is a separate step (`code-pr`).
