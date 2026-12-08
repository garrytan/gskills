# book-mirror — Execution Runbook

The trust contract and 6-step overview live in [SKILL.md](../SKILL.md). This runbook gives the exact commands and gates for Steps 1–6. Because Agent Skills harnesses may start a fresh shell on every command, always pass `--work-dir "$WORK"`, `--slug "$SLUG"`, and resolved `$BRAIN_DIR` explicitly in each shell call.

## 1. Validating the book

The user supplies an EPUB or PDF they own; never download books or fetch copies from external sites.

- Confirm the file exists locally and is readable before extracting.
- Record separately: actual title, copyright, translator, and publication year from the file itself; EPUB spine/TOC or PDF page count; and read chapter coverage.
- Label partial excerpts `partial` in both the page header and final report.
- Keep source book files private; never send or publish them.

## 2. Workspace and text extraction

Goal: one `.txt` file per chapter under `$WORK/chapters/`, named with contiguous 1-based zero-padded numbers (`001.txt`, `002.txt`, …) so alphabetical order equals reading order and `gbrain book-mirror` chapter job order.

### Workspace setup (fresh-shell safe)

```bash
W="<this skill's folder>/scripts/workspace.py"
SLUG="this-book"                                        # lowercase kebab-case [a-z0-9-] only
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR missing" >&2; exit 1; }

# Fresh run (prints JSON with work_dir — record work_dir for every later shell call):
python3 "$W" init --slug "$SLUG"
# Or resume an earlier partial/blocked run (fails closed if missing or non-0700):
# python3 "$W" init --slug "$SLUG" --resume "/tmp/book-mirror-this-book.XXXXXX"
```

Save the printed `work_dir` path and pass it as `WORK="<work_dir>"` in every subsequent command block.

### EPUB extraction (Python stdlib only)

`workspace.py extract-epub` enforces per-member (`2 MiB` XML, `10 MiB` XHTML) and cumulative (`100 MiB`) expanded-size caps while streaming from the ZIP, writes `INDEX.tsv` atomically on full success, and clears partial output on error:

```bash
W="<this skill's folder>/scripts/workspace.py"
SLUG="this-book"
WORK="<recorded work_dir>"
BOOK="/path/to/book.epub"

python3 "$W" extract-epub --slug "$SLUG" --work-dir "$WORK" --book "$BOOK" && cat "$WORK/INDEX.tsv"
```

Inspect `$WORK/INDEX.tsv` and move non-chapters (cover, title page, copyright, TOC, dedication, maps, illustrations list, acknowledgments, index, one-line part dividers) into `$WORK/frontmatter/`. If one file holds multiple chapters, split it with zero-padded suffixes (e.g. `005-01.txt`, `005-02.txt`) and remove the unsplit `005.txt`.

### Renumber chapters contiguously (required after filtering or splitting)

`workspace.py renumber` sorts remaining chapters in natural numeric order, renames them contiguously (`001.txt`..`NNN.txt`), and atomically rebuilds `$WORK/INDEX.tsv` preserving source-member provenance:

```bash
W="<this skill's folder>/scripts/workspace.py"
python3 "$W" renumber --slug "this-book" --work-dir "<recorded work_dir>"
```

### PDF extraction

- **Text layer:** Confirm `command -v pdftotext` succeeds, then run `pdftotext -layout "$BOOK" "$WORK/full.txt"`. Do not install packages without user approval; if missing, report the missing `poppler`/`pdftotext` prerequisite, ask before installing, or stop with `blocked`.
- **Scanned PDF (empty or garbled `pdftotext`):** Run OCR/vision first (if the optional `media` set is installed, [pdf-ingest](../../pdf-ingest/SKILL.md) extracts text and page figures to `text.md`, which you copy into `$WORK/full.txt`), or ask the user for a text-layer PDF/EPUB and stop with `blocked`.
- Split `$WORK/full.txt` on chapter headings into contiguous 1-based zero-padded files under `$WORK/chapters/` (`001.txt`..`NNN.txt`) and write `$WORK/INDEX.tsv` (chapter number, source file, word count, opening snippet) so resume validation works identically to EPUB runs.

### Extraction acceptance gate

- Chapter count matches the book's TOC and every TOC chapter has a file.
- Filenames under `$WORK/chapters/` are contiguous 1-based zero-padded (`001.txt`..`NNN.txt`).
- Word counts are plausible (under ~300 words signals front matter or a bad split; prose totals roughly pages × 250–350).
- No residual HTML tags or encoding corruption; paragraphs separated by blank lines.
- Write `$WORK/INDEX.md` mapping chapter number → title → filename → word count. Fix gaps before continuing, or label `partial`.
- Extract once per book: on resume, reuse the original `$WORK/chapters/` files so completed chapters stay matched to their text.

## 3. Context

`gbrain book-mirror` embeds the single `--context-file` into every chapter worker prompt, so build it in two layers.

### 3a. Baseline pack (always)

1. `USER.md` and `SOUL.md` from `$BRAIN_DIR` if present. Read them in full.
2. Recent daily notes and reflections (~last 14 days).
3. Standing patterns from reflections, journal pages, and originals.
4. Brain pages for intersecting people, teams, or projects: `gbrain query "<name>"`.
5. A one-page **Themes & cruxes** note written by you: live intersections, verbatim reader quotes with source slugs, relevant people and dates, **explicit per-chapter domain and story assignments** (so parallel workers do not repeat the same incident), and phrase caps (see [02-quality-bar.md](02-quality-bar.md)).

### 3b. Per-chapter deep retrieval (default)

The orchestrator owns deep retrieval; chapter workers run `search`/`get_page` only to fill specific gaps. For each chapter in `$WORK/INDEX.md`, run 15–20 targeted local searches (literal theme, behavioral parallel, dated incident, relationship/team parallel, era/phase):

```bash
gbrain search "QUERY" --limit 3
gbrain get "PAGE_SLUG"
```

Scale retrieval to book length and available notes (for a standard full-length book, aim for ~15–20 targeted searches per chapter and ~40–60 full page fetches overall; stop once every chapter's proposed parallels are concretely sourced).

### 3c. Assemble `$CONTEXT`

Write baseline excerpts to `$WORK/baseline.md`, Themes & cruxes to `$WORK/themes.md`, and each chapter's retrieved excerpts to `$WORK/retrieval/<ch>.md` (e.g. `001.md` for `001.txt`):

```bash
BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
[ -n "$BRAIN_DIR" ] && [ -d "$BRAIN_DIR" ] || { echo "BRAIN_DIR missing" >&2; exit 1; }
WORK="<recorded work_dir>"
CONTEXT="$WORK/context.md"
(umask 077
{
  echo "## Baseline: USER.md"; [ -f "$BRAIN_DIR/USER.md" ] && cat "$BRAIN_DIR/USER.md"
  echo "## Baseline: SOUL.md"; [ -f "$BRAIN_DIR/SOUL.md" ] && cat "$BRAIN_DIR/SOUL.md"
  echo "## Baseline: recent reflections and standing patterns"; cat "$WORK/baseline.md"
  echo "## Baseline: Themes & cruxes"; cat "$WORK/themes.md"
  for f in "$WORK"/retrieval/*.md; do
    [ -f "$f" ] || continue
    ch="$(basename "$f" .md)"
    echo "## Chapter $ch retrieval (assigned to chapter $ch)"
    cat "$f"
  done
} > "$CONTEXT")
```

Keep retrieved reader quotes verbatim, each tagged with its source page slug.

### 3d. Sufficiency gate (before ANALYZE)

Coverage minimum for a deep mirror: 40+ distinct brain pages, 10+ verbatim reader quotes, and dated incidents across the life categories present in the reader's brain. If retrieval falls short, stop, report which chapters/categories came up thin, and proceed only after explicit approval of a thin-context mirror (labelled thin-context in the page).

## 4. Analysis: `gbrain book-mirror`

```bash
WORK="<recorded work_dir>"
SLUG="this-book"
gbrain book-mirror --dry-run \
  --chapters-dir "$WORK/chapters" \
  --context-file "$WORK/context.md" \
  --slug "$SLUG" \
  --title "Book Title" \
  --author "Author Name"
```

Verified `gbrain book-mirror` flags:
- Required: `--chapters-dir <path>`, `--slug <slug>`
- Optional: `--context-file <path>`, `--title "<title>"`, `--author "<author>"`, `--model <id>` (default `claude-opus-5-5`), `--max-turns <n>` (default 10), `--timeout-ms <n>`, `--yes` / `--no-confirm`, `--no-follow`, `--dry-run`.

**Cost and privacy-scope gate:** Always run `--dry-run` first. Before passing `--yes`, show the user:
1. Chapter count, model/provider, and printed cost estimate (plus paid fact-extraction notice if this is the first save in the session).
2. The personal-data categories included in `$WORK/context.md` (e.g. `USER.md`, recent journals, named people/projects) and the fact that `gbrain book-mirror` passes the single `--context-file` to every chapter worker; offer to trim sensitive categories first if they prefer.

Wait for explicit user approval before passing `--yes`. Non-TTY runs without `--yes` exit 3. A parent agent's instruction counts as approval only when it carries the user's explicit approval of both cost and scope.

**Retries and provider refusals:** Exit 1 preserves completed chapters via queue idempotency keys (`book-mirror:<slug>:ch-<N>`). If a chapter stops with `provider refusal or output filter stop (job <id> stop_reason=refusal)`, tell the user which chapters were refused, omit them from the page, do not retry them, and never switch providers to bypass a refusal. Quote any other error verbatim.

**Pre-run sync check & immediate privacy/schema normalization (fail closed):** Current `gbrain book-mirror` builds emit a non-canonical page type and omit privacy frontmatter on initial write. Before running `--yes`, check whether the brain auto-pushes or publishes to a shared destination (`gbrain config get sync.auto_push 2>/dev/null` or background sync jobs); if auto-publish is active and cannot be paused for this write, stop and ask the user before writing unmarked personal material to a shared remote. Immediately after `gbrain book-mirror` returns, normalize `$BRAIN_DIR/media/books/$SLUG-personalized.md` YAML frontmatter in the same step before any commit, sync, export, or delivery to include:
- `type: media`, `subtype: book`, `visibility: private`, `sensitivity: private`, `validate: false`

If all five fields cannot be written and verified, stop and report `blocked` rather than committing or sharing an unmarked personal mirror.

## 5. Verify: fact-check, layout, privacy, cross-links, atoms, eval

1. **Fact-check** every factual claim about the reader against retrieved context and `USER.md`. Remove any claim that cannot be verified.
2. **Layout and privacy check:** Confirm `$BRAIN_DIR/media/books/$SLUG-personalized.md` frontmatter has `type: media`, `subtype: book`, `visibility: private`, `sensitivity: private`, and `validate: false`; confirm top-aligned HTML tables (`grep -c '<table' "$PAGE"` > 0) or stacked sections and zero bare markdown pipe tables (`grep -n '^| ' "$PAGE"` returns nothing) for Chapter/Mirror content.
3. **Cross-link:** For referenced people or companies with existing brain pages, add a back-link to `media/books/<slug>-personalized` in place with `edit_page` ([quality.md](../../conventions/quality.md)). Ask the reader first before adding a back-link pointing to a private mirror from any page that is shared with others.
4. **Atoms (privacy-marked):** Extract 1–5 standalone claims into `atoms/` and back-link both directions. Every atom drawing on the reader's personal notes MUST carry `visibility: private` and `sensitivity: private` (and omit public draft angles, matching [content-atom-extractor](../../content-atom-extractor/SKILL.md)). Keep any non-private atom strictly to public book ideas with zero personal details.
5. **Repetition check (post-assembly):** Verify across the assembled page that no recurring theme anchors more than 3 chapters and no reader story/quote repeats across chapters; revise duplicates in place.
6. **Cross-modal eval (optional — separate approval required):** Running cross-modal eval sends the finished private mirror to additional external evaluator model providers. Before running it, name the evaluator providers, confirm the mirror will be sent to them, and state the estimated cost; proceed only after explicit user approval (otherwise skip):
   ```bash
   BRAIN_DIR="${BRAIN_DIR:-$(gbrain config get sync.repo_path)}"
   SLUG="this-book"
   gbrain eval cross-modal \
     --task "Personalized chapter-by-chapter book mirror with high variety, concrete brain specificity, depth, left-column fidelity, and emotional range" \
     --output "$BRAIN_DIR/media/books/$SLUG-personalized.md" \
     --slug "$SLUG-personalized" \
     --dimensions VARIETY,SPECIFICITY,DEPTH,LEFT_COLUMN_FIDELITY,EMOTIONAL_RANGE
   ```
   Pass bar: every dimension averages 7+ (see [cross-modal.yaml](../../conventions/cross-modal.yaml); companion [cross-modal-eval](../../cross-modal-eval/SKILL.md) ships in `publishing-checks`). If an evaluator's provider refuses, tell the user naming the model and stop the eval there.

## 6. PDF and delivery (optional / when requested)

1. **Render to a private user-only path outside `media/books/`:** Write any requested PDF to a `0700` private folder outside the brain repo (never commit it inside `media/books/`).
   - Preferred when installed (handles HTML `<table>` directly): [brain-pdf](../../brain-pdf/SKILL.md).
   - Sandboxed portable fallback (for stacked-section mirrors or hosts without `brain-pdf`): run `node "<this skill's folder>/scripts/render-pdf.mjs" "$BRAIN_DIR/media/books/$SLUG-personalized.md" "<private-0700-dir>/$SLUG-personalized.pdf"` (uses `lib/pdf.mjs` with `pandoc --sandbox`; for HTML `<table>` mirrors, convert table rows to stacked sections in a temporary `0600` copy before rendering so Typst/LaTeX preserves all table text).
2. **Commit:** Commit the privacy-marked mirror page, atom pages, and back-link edits through GBrain's usual path, naming only the paths you wrote. Keep rendered PDFs outside the brain commit.
3. **Deliver and clean up:** Deliver only in the reader's private conversation (or return the JSON status envelope with `delivered: false` to the parent). After confirmed `success` delivery, remove the verified workspace:

```bash
W="<this skill's folder>/scripts/workspace.py"
python3 "$W" cleanup --slug "this-book" --work-dir "<recorded work_dir>"
```

If cleanup refuses a path mismatch, keep `work_dir` populated in the status envelope and report that scratch files remain on disk. Intentionally keep `$WORK` and report `work_dir` when returning `partial` or `blocked` for resume.
