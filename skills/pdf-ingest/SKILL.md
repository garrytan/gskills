---
name: pdf-ingest
version: 1.0.0
description: "Read a PDF the user has (a book, report, paper, deck or long document) into the brain: full text with page numbers, figures, a synthesis page, and new facts added to the pages they belong on instead of copied into a new one. Notes scanned pages and restriction markings such as \"confidential\" or \"do not distribute\", and follows them."
triggers:
  - "ingest this pdf"
  - "read this pdf into the brain"
  - "file this report"
  - "add this paper to my notes"
  - "what's in this deck"
  - "pdf ingest"
tools:
  - exec
  - read
  - write
  - search
  - get_page
mutating: true
writes_pages: true
writes_to:
  - media/
  - people/
  - companies/
proactive: on-request
hardening_docs:
  - hardening.md
---

# PDF ingest

Use this when the user hands over a PDF and wants what's in it kept: a book, a
report, a research paper, a slide deck, a contract summary, a long memo. To
make a PDF instead, use `render-pdf`.

## 1. Extract

```bash
node skills/pdf-ingest/scripts/extract.mjs report.pdf /tmp/report-ingest
```

It needs poppler (`pdfinfo`, `pdftotext`, `pdfimages`) and writes:

- `text.md`: the full text, each page marked `<!-- page N -->` so you can
  cite pages;
- `figures/`: embedded images as PNG, named by page, replaced on the next run
  into the same folder (it refuses a `figures/` folder it didn't make, unless the folder is
  empty or holds only figures an earlier version wrote, which it moves to
  `figures.before-<time>/` instead of deleting);
- a JSON report on standard output: title, author, pages, words, pages with
  no text (scans), and restriction markings found at the top or bottom of
  pages.

Exit 3 means there are notes to read before writing; 1 means it failed (a
password-protected PDF needs the password from whoever sent it). Documents
over 400 pages stop unless you pass `--max-pages`.

Scanned pages have no text layer. Read them from the figures with a model
that can see images, or ask for a text version. Don't summarise pages you
couldn't read.

## 2. Respect the document's own terms

If the report lists markings ("confidential", "do not distribute", "under
NDA", "embargoed"), write them in the page's frontmatter
(`restrictions: [...]`) and follow them: keep the page private, don't quote
it outside the brain, and don't upload the file anywhere unless the user says
the sender allowed it. If someone shared the file with conditions, those
conditions win over convenience.

## 3. Delta, not duplicate

Before writing, search the brain for the document's subject, author and the
main people and companies in it. Most of a document's value is the few facts
that change what the brain already says:

- a fact about an existing person or company goes on **their** page as a dated
  timeline line citing the document and page ("p. 14");
- only the document itself gets a new page, under `media/` (or wherever the
  user keeps documents).

Saving to the brain can cost money. GBrain's fact extraction is on by default:
when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you
set up), each page you write or change can start a paid model call that reads
the new text. `gbrain config set facts.extraction_enabled false` turns it off
for the whole brain. So before the first save in a session, tell the user that
and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a
page that already exists, append to it (`append_page`) instead of replacing
it, unless this skill says otherwise.

## 4. Write the document page

```markdown
---
title: "<document title>"
type: source
subtype: document
author: "<author>"
date: <publication date>
pages: <N>
restrictions: []
---

# <title>

## Summary
<three to five sentences: what it argues or reports, and the one thing worth
remembering>

## Key points
- <claim> (p. N)

## Numbers worth keeping
- <figure, with its unit, period and page>

## Figures
- p. N: <what the chart or table shows>

## People and companies
- [[people/<name>]]: <their role in the document>
```

Cite a page for every claim and number. Mark your own reading as yours ("this
suggests...") so it isn't mistaken for the document's claim.

## 5. Link and report

Add a backlink from each page you touched to the document page. Then tell the
user: pages created, pages updated with new facts, pages that couldn't be read,
and any restrictions you recorded.

See [hardening.md](hardening.md).
