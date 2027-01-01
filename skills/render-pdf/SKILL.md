---
name: render-pdf
version: 1.0.0
description: "Render a Markdown file or write-up into a print-ready PDF via pandoc and typst without a browser, stripping YAML frontmatter, embedding relative images and diagrams, replacing unsupported emoji, and checking rendered previews for missing glyphs or unrendered Markdown."
triggers:
  - "render pdf"
  - "make a pdf from this markdown file"
  - "turn this markdown or write-up into a clean pdf"
  - "markdown to pdf"
  - "typeset markdown report to print-ready pdf"
  - "export markdown notes as pdf"
  - "make a pdf of my list, plan or notes file I can print"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_PDF_ENGINE
hardening_docs:
  - hardening.md
---

# Render a PDF

A PDF someone will read has to look finished: no metadata dumped on page one,
no empty boxes where emoji were, no tables printed as pipes, no images that
silently failed to embed. This skill renders with pandoc and typst and then
checks the result, so the first PDF you hand over is the right one.

For a brain page you can also use `brain-pdf`, which renders through gstack's
own PDF tool when gstack is installed. This skill needs only pandoc and typst.
For an editable Word file use `make-doc`; for one shareable web page,
`make-html`.

## Before you render

1. **Write the content as clean Markdown:** structure over styling, headings,
   short paragraphs, real tables. If the source is a brain page, update the page
   first: the page is the source of truth and the PDF is a rendering of it.
2. **State the conclusion first.** The first sentence after the title should
   say what the document found or recommends; method goes at the end.
3. **No cover page or table of contents** unless the user asked for one.

## Render

```bash
node skills/render-pdf/scripts/render-pdf.mjs notes/q3-review.md out/q3-review.pdf
```

What the script does:

- drops YAML frontmatter (the report's `note` says so when the block looks
  like text, such as `Note:` labels), and uses its `title` only when the body has no
  top-level heading of its own (so the title is never printed twice);
- turns relative image paths into absolute ones so they embed wherever you run it;
- replaces emoji the PDF fonts can't draw (check and cross marks become [yes]
  and [no], others are removed; ©, ® and ™ are kept); `--keep-emoji` keeps them;
- refuses a file whose links or images carry a login (a password before the
  `@`, or any name on a web address; `ssh`, `git` and `sftp` addresses may name
  a user, such as `git@`), without repeating it;
- renders to a temporary file, checks it with poppler (`pdfinfo`, `pdftotext`,
  `pdftoppm`) and moves it into place only when every check ran, so a failed
  run or a check that could not run never replaces an existing PDF (without
  poppler it writes only to a new file name);
- writes previews of the first six pages to a new temporary folder named in
  the report (`qc.previews`).

It prints a JSON report. Exit 0: rendered and no warnings. Exit 3: rendered,
with warnings to fix. Exit 1: not rendered, with the reason.

It needs [pandoc](https://pandoc.org/installing.html) and
[typst](https://github.com/typst/typst#installation). Set `GSKILLS_PDF_ENGINE`,
or pass `--engine`, to use another engine pandoc supports (weasyprint,
xelatex, tectonic and others). If a tool is missing, the report names it: tell
the user the one install command for their system rather than switching to a
hand-built HTML-to-PDF route. typst 0.14 or newer needs pandoc 3.8.3 or
newer: an older pandoc (such as the 3.1.3 in Ubuntu 24.04's packages) stops
with "font fallback list must not be empty", so install the current pandoc
from its releases page.

## Look before you deliver

The text checks catch missing glyphs, raw Markdown, tables printed as text,
frontmatter leaking onto page one and blank pages. They cannot see layout. So
open the preview images and look at them yourself:

- tables cut off at the right edge (split a wide table, shorten headers, or
  turn it into a list);
- headings stranded at the bottom of a page, images too large or too small;
- anything that reads as unfinished.

Fix the Markdown and render again. Two passes is normal; deliver after a clean
look, not after the first render. When the look matters (a report going to
other people, something printed), `visual-design-eval` in the
publishing-checks set grades it against a typography rubric.

## Deliver

Give the PDF with its page count, keep the Markdown source next to it, and
delete the temporary preview folder the report named unless the user wants it. Sending the PDF to anyone
other than the user is their call: ask first.

See [hardening.md](hardening.md).
