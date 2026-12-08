---
name: compendium-export
version: 1.0.0
description: |
  Turn a research folder (a synthesis page plus one summary page per source,
  the layout research-compendium writes) into one self-contained PDF and
  Word (.docx) file to hand to someone: a table of contents, the synthesis
  first, every source section below it, links between pages rewritten to
  jump inside the file, and links to the original sources kept live.
triggers:
  - "export the compendium"
  - "turn this research folder into one pdf"
  - "compendium as a docx"
  - "one document with all the sources"
  - "hand someone the whole research pack"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_PDF_ENGINE
---

# Compendium export

A research compendium lives as a folder of pages: perfect in the user's
notes, useless to hand to someone else, because every link points back into
a repository they can't open. This skill packages it as one document.

What the reader gets:

- the synthesis first, then one section per source summary (and, if asked,
  the full source texts), with a clickable table of contents
- links between pages turned into jumps inside the document
- links to the original sources (papers, articles, official pages) kept
  live, plus an "Original" line under each source heading when the page
  records its address
- no links back into the user's notes: a link to any other page becomes
  plain text, and the script lists each one so you can check nothing
  important was lost

## 1. Check the folder

It expects GBrain's research-compendium layout, as files on disk:

```
research/<topic>/compendium.md          the synthesis
research/<topic>/summaries/NN-<name>.md one summary per source
research/<topic>/sources/NN-<name>.md   the full source texts (optional)
```

Run the fact-check skill on the compendium first if it hasn't been checked:
export packages; it does not verify.

## 2. Export

```bash
node skills/compendium-export/scripts/export.mjs --dir research/tool-sheds
```

| Flag | Effect |
|---|---|
| `--out <basepath>` | where to write (default `<dir>/export/<topic>-compendium`) |
| `--title "..."` | document title (default: the synthesis title) |
| `--sources` | also append the full source texts (large; see below) |
| `--pdf` or `--docx` | one format only; the default makes both |
| `--overwrite` | replace an earlier export at the same path, only when the user agreed |

It builds the merged Markdown, the PDF (pandoc with the engine in
`GSKILLS_PDF_ENGINE`, typst by default) and the Word file (pandoc with a
table of contents) in a temporary folder, and moves them into place only
when every requested format rendered. So a failed run leaves no new files
and never mixes old and new ones, and an earlier export is never replaced
without `--overwrite`. Missing pandoc is reported, not worked around.

Before rendering it stops if any internal link points at a section that
doesn't exist, and if any address anywhere in a page carries a login (a
user name, password, token or signed address, in a link, an autolink or a
reference definition): it names the page, not the address, so the login is
never printed. Remove the login and export again. Images are not carried
into the PDF or Word file: each one becomes a visible "Image not included"
note and is listed in the output's `images` field. Links to a
heading on another page land on that heading, even when several pages
use the same heading. Links into the user's notes repository (the folder's
git remote) are dropped wherever they appear: inline links become plain
text, and reference links, autolinks, bare addresses and an "Original" line
pointing there are removed and listed in `delinked`, so a shared file
doesn't show private paths. When the folder has no git remote (a copied
folder, say) the export stops rather than guess: pass `--notes-repo <web
address of the notes repository>`, or `--no-notes-repo` when the notes
aren't in any repository.

Full source texts (`--sources`) are often fine for the user's own research
but not for passing on. Before the user shares a file that includes them,
say so and let them decide.

## 3. Check the result

- Read the `delinked` list in the output: each entry was a link into the
  user's notes that the reader couldn't follow. If one matters, add that
  page to the folder and export again.
- Read the `images` list and tell the user which pictures are left out of
  the file, so nobody shares it thinking a chart or photo is inside.
- Run report-quality-gate on the merged Markdown to check the outside links
  still resolve.
- Open the PDF and look at the first page, a middle page and the last page;
  confirm the contents links jump and nothing is cut off.

## 4. Deliver

Tell the user where the files are and how many sections they hold. Sending
the document to someone else is the user's call: draft the note if they
want one, and if they'd like a link instead of an attachment, offer to
upload it with brain-storage once they say yes.
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+, PDF/DOCX renderer). Use for bundling a multi-file research compendium folder into one self-contained PDF/DOCX; not for creating compendiums (`research-compendium`), linting format (`compendium-format`), or single-file renders. Preserve any existing replication appendix unchanged during export.
- **File & symlink confinement:** `node <this skill's folder>/scripts/export.mjs` verifies that every included source is a regular file confined inside the target compendium root, refuses symlink escapes and path traversal, and fails closed on broken internal references or unknown flags.
- **Output hygiene:** Confirm destination path before overwriting existing exports and keep intermediate staging directories private.
