---
name: book-mirror-synthesis
version: 1.0.0
description: |
  After a book-mirror is done, write the ten-section synthesis: what the book,
  read against this reader's life, actually revealed. Not a chapter summary
  (the mirror already is one) but the patterns that run across chapters, each
  tied to a specific moment, person or quote from the reader's own notes, with
  honest notes where the book does not fit. Saved as a private brain page
  linked from the mirror, with an optional PDF. Not for creating a new
  chapter-by-chapter mirror from an EPUB/PDF (use book-mirror first).
triggers:
  - "book mirror synthesis"
  - "synthesize the book mirror"
  - "what did the book mirror tell me"
  - "ten section synthesis of the mirror"
  - "boil down my personalized book"
tools:
  - exec
  - read
  - search
  - get_page
  - put_page
  - edit_page
mutating: true
proactive: on-request
env:
  - GSKILLS_PDF_ENGINE
writes_pages: true
writes_to:
  - media/books/
---

# Book mirror synthesis

`book-mirror` turns a book into a long chapter-by-chapter page (`media/books/<slug>-personalized.md`). This skill reads the whole mirror and writes the short version a reader rereads: ten numbered sections, each naming one cross-chapter pattern anchored in the reader's own notes.

## What it needs

- Node.js 20.11+ and the intact skill layout (`<this skill's folder>/scripts/check.mjs` imports `lib/pdf.mjs`; if invoking it prints `MODULE_NOT_FOUND`, link the skill from the repository root rather than copying the folder alone).
- GBrain connected via MCP tools (`search`, `get_page`, `put_page`, `edit_page`; local CLI `gbrain search` works as fallback) and a finished mirror page at `media/books/<slug>-personalized.md`. Never write a synthesis from the book alone.
- Optional PDF rendering: `pandoc` plus a PDF engine (`typst` by default; override with `GSKILLS_PDF_ENGINE`).

## The ten sections

```markdown
# What <Book Title> tells you about your life

## 1. <Pattern name, short and direct>

(200 to 300 words naming one pattern that appears in several chapters,
with at least one date, name, situation or quote from the reader's notes.)

Chapters 2, 5, 9

...

## 10. <The closer>

(What this book, read through this life, means for what comes next. If the
honest answer is unresolved, leave it unresolved.)

Chapters 1, 8, 12
```

About 2,400 words across ten sections (roughly 4–6 pages as a default PDF).

## The bar

- **Structural parallels, not surface ones.** "The author's sudden decision on a train has the same shape as the week you quit the first company: months of doubt, then one conversation" is structural. "The author also felt lonely sometimes" is surface. Cut surface parallels.
- **Specific.** Each section needs at least one verified anchor (date, name, situation, or quote) from the reader's notes. Cut anything generic enough to fit anyone.
- **New, not copied.** Synthesize across chapters; never paste mirror entries verbatim.
- **Honest about mismatches.** Name clearly where the book's framing breaks for this reader.
- **Plain voice.** Direct, no hedging, no therapy language ("perhaps this is an invitation to…", "it may be worth exploring…"), no flattery, no tidy bow. Observe; the reader decides.
- **Earned ending.** Build through nine sections of patterns; let the tenth land.

(Examples above are invented.)

## Steps

1. **Read the whole mirror** with `get_page` (continue paging until you have every chapter). Note recurring themes with chapter numbers, the sharpest entries, and where the book's frame breaks.
2. **Gather and verify anchors** using the MCP `search` tool (or `gbrain search` as local CLI fallback) and `get_page`. Confirm every date, name, and quote you plan to cite against the retrieved pages; drop any anchor you cannot verify.
3. **Draft in a fresh `0700` private scratch directory** (never write personal notes into `$PWD` or the repo) and record the printed path for every later command:

   ```bash
   WORK="$(mktemp -d "${TMPDIR:-/tmp}/book-mirror-synthesis.XXXXXX")" && chmod 700 "$WORK" && touch "$WORK/.book-mirror-synthesis-work" && echo "WORK=$WORK"
   ```

   Write the ten sections to `"$WORK/synthesis.md"` (mode `0600`). End every section with its chapter-reference footer (`Chapters 2, 5, 9`).
4. **Check structure, footers, and depth** (re-bind `WORK` explicitly for fresh-shell harnesses):

   ```bash
   WORK="<recorded work dir>"
   C="<this skill's folder>/scripts/check.mjs"
   node "$C" "$WORK/synthesis.md" --require-footers
   ```

   `check.mjs --require-footers` enforces the `# ` title, exactly ten numbered `##` sections (rejecting unnumbered `##` sections), per-section word count (150–400), total length (1,800–3,200), banned hedging/flattery phrases, and a chapter-reference footer on every section. Confirm manually that cited chapter numbers exist in the mirror and that every parallel is structural and non-generic; rewrite weak sections once.
5. **Save.**
   - *Paid-extraction consent:* Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI, or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. Before the first save in a session, tell the user that and ask once; after a yes, save without asking again (a yes that starts a routine covers that routine's saves; if nobody is there to answer, don't save and report what you would have saved).
   - *Collision-safe slug:* First check with `get_page` whether `media/books/<slug>-personalized-synthesis` already exists. If it does, the reader may have edited it: do not overwrite it; save the new draft as `media/books/<slug>-personalized-synthesis-<YYYY-MM-DD>` and tell them. Check that dated slug with `get_page` too: if it exists (an earlier run today), add `-2`, `-3` and so on until `get_page` finds nothing. Never `put_page` onto a slug that already exists.
   - *Write with privacy frontmatter:* Save the new page with `put_page`, setting `visibility: private`, `sensitivity: private` (matching `book-mirror` so `brain-export` and sharing checks treat it as private), `type: media`, `subtype: book`, and `source: media/books/<slug>-personalized`.
6. **Link it** from the mirror page: insert a short `## Synthesis` section near the top in place with `edit_page` (or add the new link to an existing `## Synthesis` section). Do not rewrite the rest of the mirror.
7. **PDF, if asked:** Name the PDF after the basename of the allocated page slug (strip `media/books/`, e.g. `<slug>-personalized-synthesis[-YYYY-MM-DD].pdf`, so dated re-runs never collide and no nested subfolder is created) inside a `0700` user-owned folder outside `media/books/`. `check.mjs` refuses to overwrite an existing PDF unless `--overwrite` is passed after user approval:

   ```bash
   WORK="<recorded work dir>"
   C="<this skill's folder>/scripts/check.mjs"
   node "$C" "$WORK/synthesis.md" --require-footers --pdf "<private-0700-dir>/<allocated-slug-basename>.pdf"
   ```

   On interactive desktop hosts, open the PDF to inspect layout before handing it over; on headless hosts, report the private output path.
8. **Clean up scratch** (verify both the temp prefix and marker before removing; never `rm -rf` an unmarked path):

   ```bash
   WORK="<recorded work dir>"
   case "$WORK" in */book-mirror-synthesis.*) [ -f "$WORK/.book-mirror-synthesis-work" ] && rm -f "$WORK/synthesis.md" "$WORK/.book-mirror-synthesis-work" && rmdir "$WORK" ;; esac
   ```

The synthesis is about the reader. Deliver it only in their private conversation and brain; never quote it in a shared channel.
