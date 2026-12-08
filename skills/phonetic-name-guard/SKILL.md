---
name: phonetic-name-guard
version: 1.0.0
description: |
  Read-only duplicate check before creating a new person page from a
  transcript, meeting or voice note: compares sound-alike surname keys,
  length-scaled spelling distance, aliases and first names against existing
  GBrain people pages so misheard spellings do not split one person across two pages.
triggers:
  - "check for a duplicate person page"
  - "same person as an existing brain page"
  - "before creating a person page"
  - "misheard name in the transcript"
  - "transcript spelled the name differently"
tools:
  - exec
  - read
  - search
  - get_page
  - list_pages
mutating: false
proactive: event
---

# Phonetic name guard

Speech-to-text often preserves sound while changing spelling. Creating a page
from a misheard spelling splits one person across two pages. Run this
**read-only** guard before creating any new person page from a transcript,
meeting or voice note, then pass its recommendation back to the calling
workflow.

This skill never creates or edits brain pages itself — any page write,
`aliases` update or transcript fix belongs to the calling mutating workflow
under its own consent rules.

## Prerequisites

- **Node.js 20+** (zero npm packages).
- **Complete existing people inventory:**
  - **Local Markdown brain folder (`--people-dir`):** walks `people/` (including subfolders, symlink-confined inside the directory) and reads each page's YAML `title:`, `aliases:`, first `#` heading, and filename stem.
  - **Remote / hosted GBrain (`--names`):** export the **complete** `people/` inventory (paginate `list_pages` with `slug_prefix: "people/"` or `gbrain list --type person --limit 1000`, checking that no pages were truncated) into a temp file. `name-guard.mjs` accepts plain one-name-per-line titles, `people/<slug>` paths, or tab-separated listing rows. Always check `checked` in the JSON output to confirm the inventory was not empty or truncated before treating exit `0` as clear.

## Run the check

```bash
S=<this skill's folder>/scripts

# Option A: local Markdown brain folder (reads titles, aliases and subfolders)
node "$S/name-guard.mjs" "Ann Eksample" --people-dir ~/brain/people --json

# Option B: remote GBrain (paginate/export full inventory, then verify checked count)
NAMES=$(mktemp)
gbrain list --type person --limit 1000 > "$NAMES"
node "$S/name-guard.mjs" "Ann Eksample" --names "$NAMES" --json
rm -f "$NAMES"
```

JSON output schema:
- Normal run: `{ "candidate": "<string>", "checked": <number>, "matches": [{ "name": "<string>", "score": <number>, "reasons": ["..."] }] }`
- Inconclusive run (exit `4`): adds `"inconclusive": true, "reason": "<string>"`.
- Reason codes: `exact-name`, `same-surname`, `surname-sound-alike`, `surname-1-edit`, `surname-2-edits`, `same-first-name`, `first-name-short-form`, `first-name-close-spelling`, `first-name-sound-alike`, `first-name-missing`.

Exit codes:

| Exit | Meaning | Action |
|---|---|---|
| `0` | No existing match found (checked non-empty Latin inventory) | Confirm `checked` matches full inventory size, then report clear to create a new person page |
| `3` | One or more possible matches found | Inspect matched pages via `get_page` / `read` and return an identity recommendation (below) |
| `4` | Inconclusive (empty inventory, blank candidate, or non-Latin script with no exact match) | Do not treat as clear; inspect existing brain pages manually |
| `2` | Usage error or missing file/directory | Fix the command |

## On exit 3 (read-only recommendation)

1. Read each matched page (`get_page` or `read`) and compare company, role, meeting context and
   co-attendees (checking any existing disambiguation notes on those pages).
2. Return one of three recommendations to the calling workflow:
   - **Same person:** recommend reusing the existing page, adding the misheard
     spelling to `aliases`, and correcting the spelling in the draft note.
   - **Different person:** recommend creating a distinct page with a brief
     disambiguation note.
   - **Uncertain:** ask the user, naming the candidate, matched pages and
     context.

## How it decides & limits

- Checks exact normalized Unicode equality first (preserving non-Latin characters so distinct mixed-script names never collapse).
- Supports `"Last, First"` format (without inverting trailing credentials like `Jane Doe, PhD` or `MD`), honorifics/suffixes (`Jr.`, `Sr.`, `PhD`, etc.), and hyphenated vs space-separated double surnames (`"Smith-Jones"` vs `"Smith Jones"`).
- Compares surname sound-alike keys plus length-scaled edit distance (0 edits for <=3-letter surnames so `Li` vs `Xu` do not collide, <=1 edit for 4–5 letters, <=2 edits for 6+ letters) and requires agreeing first names (exact, 3+-char short form, 1-edit spelling, or sound-alike).
- English-oriented phonetic keys: non-Latin or mixed-script names with no exact match exit `4` (inconclusive) rather than silently clearing.
