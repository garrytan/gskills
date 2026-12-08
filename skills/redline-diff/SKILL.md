---
name: redline-diff
version: 1.0.0
description: |
  Show the edits from an earlier version of a document to a later one (an essay, a
  contract, a plan, a policy, a README): a side-by-side redline, paragraph by
  paragraph with word-level highlights, every paragraph shown exactly once
  and in order, as an offline HTML page and a printable landscape PDF, plus
  a summary of the changes that matter. For prose documents only—not for
  source-code git diffs, pull-request review (code-pr), or UI screenshot
  overlays (pixel-match).
triggers:
  - "redline these drafts"
  - "side-by-side redline of a revised document"
  - "compare this draft to the last version"
  - "diff the earlier and revised draft"
  - "what changed in this draft revision"
  - "printable redline of my edits"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
---

# Document diff: side by side, paragraph by paragraph

**Prerequisites:** Works standalone on local files (`brain_mode: optional`;
uses `gbrain search` in step 1 when a brain is linked to locate prior versions). `scripts/diff.mjs`
runs locally with Node.js 20.11+ for HTML output (no browser needed); `--pdf` /
`--pdf-only` lazily imports `lib/browser.mjs` (full gskills checkout/symlinked
install + local Chrome/Chromium/Edge via `GSKILLS_BROWSER`). Optional: `pandoc`
and `pdftotext` for converting `.docx`/`.pdf` inputs. **Exit codes:** `0`
complete, `1` PDF failed (`diff.html` + `manifest.json` remain valid with
`pdf_error` recorded), `2` usage/existing-folder refusal.

Code review has good diffs; prose review usually gets "track changes" or
two windows. This skill gives a document the code-review treatment: the
earlier version on the left, the current one on the right, matched
paragraph by paragraph, with changed words highlighted.

## 1. Pick the right two versions

The comparison is only useful against the version the user means. Resolve
it before running anything:

- Prefer the user's words ("the version I sent the board") over whichever
  file is newest.
- Look at file names, dates, frontmatter and the notes history (`gbrain
  search` on the title) for the candidates.
- Prefer the last complete version over a truncated or experimental
  branch, unless the user names one.
- If more than one candidate still fits, show the two best with their dates
  and ask.

## 2. Build the diff

Inputs must be Markdown or plain text (if a draft is `.docx` or `.pdf`,
convert it first with `pandoc file.docx -t gfm -o file.md` or
`pdftotext file.pdf file.txt`). Resolve the helper from this skill's installed
directory:

```bash
D="<this-skill-dir>/scripts/diff.mjs"
node "$D" --old v1.md --new v2.md --out diff-v1-v2 \
  --old-label "Sent to the board, 3 March" --new-label "Current draft" --pdf
# In root Linux containers, add --no-sandbox.
```

The script:

- drops a YAML frontmatter block (requiring a full closing `---` line), splits
  each version into paragraphs, headings, individual list items, table rows,
  and whole code blocks so long lists/tables stay word-diffed
- matches identical blocks first, then pairs each edited block with the most
  similar one on the other side, in order; anything left is shown as added or
  deleted with an empty cell opposite, never forced into a wrong match
- highlights changed words inside each edited block
- checks that every block of both versions appears exactly once, and stops if not
- creates `--out` owner-only (`0700`) and writes `diff.html` (self-contained),
  `manifest.json` (`0600`), and with `--pdf`, `diff.pdf` printed landscape on
  A3 through Chrome, Chromium or Edge (`GSKILLS_BROWSER` if not on PATH)

It refuses a non-empty `--out` folder so earlier diffs are kept. If `--pdf`
fails (missing browser or container sandbox), `diff.html` and `manifest.json`
are still valid and `pdf_error` records the cause; fix the browser (or pass
`--no-sandbox`) and retry with `node "$D" --out diff-v1-v2 --pdf-only`.

## 3. Read it and summarise

Open the HTML and look at the PDF's first, middle and last pages. Then write
the user a short summary that leads with the changes that matter, not a
list of every edit:

- the three most important substantive changes, each with a quote from both
  sides
- what was cut entirely and what is new (note: order-preserving alignment shows a moved paragraph as deleted on the left and added on the right—check before calling it cut)
- the totals from the manifest (changed, added, deleted, unchanged)

If `declarative-document-voice` is installed and the summary becomes its own
document, follow it.

## 4. Deliver

Hand over the PDF for reading on any device and the HTML for working
through on a computer. Both stay on the user's machine; sharing them is the
user's call. If they want a link instead of an attachment and `brain-storage`
is installed, offer to upload the PDF only after they say yes. Don't publish the HTML page on
a public host: it holds the full text of both versions. `manifest.json`
records the paths of the two input files, so keep it with the user and
don't share it.
