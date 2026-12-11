---
name: make-doc
version: 1.0.0
description: "Turn Markdown or notes into a Word document (.docx) in a clean house style: one sans-serif face, black text, left-aligned, real Word heading styles so the outline and table of contents work, proper bullet and numbered lists, tables, links and embedded images. Opens in Word, Pages and LibreOffice and imports cleanly into Google Docs. Runs locally with no packages."
triggers:
  - "make a word doc"
  - "docx"
  - "export to word"
  - "google doc version"
  - "editable document"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
hardening_docs:
  - hardening.md
---

# Make a Word document

Make a .docx when the recipient needs to edit the document, asked for Word or
Google Docs, or works in a tool that takes Word files. For a document someone
will only read, a PDF is usually better (`render-pdf`); for something to open in a
browser, `make-html`. A request for a "Google Doc" means a .docx: it imports
into Google Docs with its styles intact, and uploading it is the user's step
(or yours, only if they ask and you have access to their Drive).

## Make it

```bash
node skills/make-doc/scripts/make-doc.mjs notes/offsite-plan.md out/offsite-plan.docx
```

The generator is in the skill's own script: it needs Node 20 or newer and no
packages, and nothing leaves the machine. It writes to a temporary file and
moves it into place only when the document is complete. A file whose links or
images carry a login (a password before the `@`, or any name on a web address;
`ssh`, `git` and `sftp` addresses may name a user, such as `git@`) is refused, so a
shared document never carries one. It prints a JSON
report; exit 3 means it wrote the file with warnings (an image it couldn't
embed, for example), exit 1 means it wrote nothing.

What it understands from the Markdown:

- headings `#` to `####` as Word's Heading 1 to 4 (deeper ones become Heading 4);
- paragraphs, **bold**, *italic*, ~~strikethrough~~, `inline code`;
- bullet and numbered lists, nested by indentation (two spaces per level);
  each numbered list starts again at 1;
- block quotes, fenced code blocks, horizontal rules;
- pipe tables, with or without the outer pipes, with the first row as a header
  that repeats on each page;
- links (web and `mailto:` links stay clickable);
- PNG and JPEG images from local paths, scaled to fit the page. Images from the
  web are not downloaded: they become a labelled placeholder with the address,
  and the report says so. Save the image locally first if it should be in the
  document.

YAML frontmatter is dropped, and its `title` becomes the document's title
property. `--title "..."` sets it directly. When the dropped block looks like
text (labels such as `Note:` or `Next step:`), the report's `note` says so;
delete the `---` lines to keep it in the document.

## The house style

- One face throughout (Helvetica, which Word replaces with Arial where Helvetica
  isn't installed); body 11 pt; headings 22, 16, 13 and 11 pt bold.
- Pure black text, links underlined rather than blue; left-aligned everything,
  no centred headings.
- US Letter with 1 inch top and bottom margins and 1.2 inch sides.
- Tables with thin horizontal rules only, cells aligned to the top.

If the user or their organisation has a template, offer to match it after the
first draft rather than guessing.

## Before you hand it over

1. Write the Markdown as clean structure: headings, short paragraphs, real
   lists and tables. Emoji and decorative symbols look out of place in a formal
   document: replace check marks with words ("yes", "done") when the audience is
   external.
2. If the source is a brain page, update the page first; the page is the source
   of truth and the .docx is a copy of it.
3. Read the report: a warning means an image or a link didn't make it. Fix and
   run again.
4. If you can, open the file once (convert it to PDF with LibreOffice
   `soffice --headless --convert-to pdf`, or read it back with pandoc) and check
   the first page: title, headings, no stray Markdown symbols.

Deliver the .docx with a one-line summary of what is in it. Sending it to
anyone else, or uploading it to a shared drive, is the user's call.

See [hardening.md](hardening.md).
