---
name: redline-diff
version: 1.0.0
description: "Show the edits from an earlier version of a document to a later one (an essay, a contract, a plan, a policy, a README): a side-by-side redline, paragraph by paragraph with word-level highlights, every paragraph shown exactly once and in order, as an offline HTML page and a printable landscape PDF, plus a summary of the changes that matter."
triggers:
  - "redline these drafts"
  - "side-by-side redline of a revised document"
  - "compare this draft to the last version"
  - "diff the earlier and revised draft"
  - "what changed in this revision"
  - "printable redline of my edits"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
hardening_docs:
  - hardening.md
---

# Document diff: side by side, paragraph by paragraph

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

Save both versions as Markdown or plain text, then:

```bash
node skills/redline-diff/scripts/diff.mjs --old v1.md --new v2.md --out diff-v1-v2 \
  --old-label "Sent to the board, 3 March" --new-label "Current draft" --pdf
```

The script:

- drops a YAML frontmatter block (and nothing else), splits each version
  into paragraphs, headings and whole code blocks
- matches identical paragraphs first, then pairs each edited paragraph with
  the most similar one on the other side, in order; anything left is shown
  as added or deleted with an empty cell opposite, never forced into a
  wrong match
- highlights changed words inside each edited paragraph
- checks that every paragraph of both versions appears exactly once, and
  stops if not
- writes `diff.html` (self-contained, with a "show changes only" switch),
  `manifest.json` (paragraph counts and totals) and, with `--pdf`,
  `diff.pdf` printed landscape on A3 through the user's Chrome, Chromium
  or Edge (`GSKILLS_BROWSER` if it isn't on the path)

It refuses an output folder that already has files, so earlier diffs are
kept.

## 3. Read it and summarise

Open the HTML and look at the PDF's first, middle and last pages. Then write
the user a short summary that leads with the changes that matter, not a
list of every edit:

- the three most important substantive changes, each with a quote from both
  sides
- what was cut entirely and what is new
- the totals from the manifest (changed, added, deleted, unchanged)

Follow declarative-document-voice if the summary becomes its own document.

## 4. Deliver

Hand over the PDF for reading on any device and the HTML for working
through on a computer. Both stay on the user's machine; sharing them is the
user's call. If they want a link instead of an attachment, offer to upload
the PDF with brain-storage once they say yes. Don't publish the HTML page on
a public host: it holds the full text of both versions. `manifest.json`
records the paths of the two input files, so keep it with the user and
don't share it.

See [hardening.md](hardening.md).
