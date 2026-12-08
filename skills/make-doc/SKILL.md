---
name: make-doc
version: 1.0.0
description: |
  Convert Markdown or notes into a standard OOXML Word document (.docx) in a
  clean house style: one sans-serif face, black text, left-aligned, real Word
  heading styles so the outline and table of contents work, bullet and numbered
  lists, tables, links and embedded local images. Verified locally with
  LibreOffice when available, using Node 20+ and zero packages.
triggers:
  - "make a word doc"
  - "convert markdown to docx"
  - "export to word"
  - "docx I can import into Google Docs"
  - "save notes as a word file"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Make a Word document

Convert Markdown into a `.docx` when the recipient needs to edit the document,
asked for Word or Google Docs, or works in a tool that takes Word files. This
skill only converts Markdown to `.docx` — it does not read or edit existing
`.docx` files. For read-only PDFs use `render-pdf`; for archival offline HTML
use `single-page-html`; for custom-styled or linted standalone HTML use
`make-html`. A request for a "Google Doc" means a `.docx`: it imports into
Google Docs with heading styles intact, and uploading it is the user's step
(or yours only if they ask and you have Drive access).

## Prerequisites

- **Node.js 20+** (zero npm packages, fully offline; nothing leaves the machine).
- Optional: LibreOffice (`soffice`) or `pandoc` if you want to visually inspect
  or read back the generated `.docx`.

## Make it

```bash
S=<this skill's folder>/scripts
node "$S/make-doc.mjs" notes/offsite-plan.md out/offsite-plan.docx [--title "Offsite Plan"] [--overwrite]
```

- Writes to an exclusive random temporary file (`wx`) and publishes atomically without clobbering existing outputs unless `--overwrite` is passed.
- Refuses input containing login URLs (a password before `@`, or any username on
  a web address; `ssh`, `git` and `sftp` may name a user such as `git@`).
- Confines local image paths to regular files <= 20 MB inside the input file's directory (absolute paths, directories, and
  `../` or symlink escapes are rejected with a warning, never embedded).
- Prints a JSON report to stdout. Exit codes:
  - `0` written cleanly
  - `3` written with image warnings (missing, remote, unsupported or outside-folder image)
  - `1` error — nothing written
  - `2` bad command-line usage

What it converts from Markdown:

- headings `#` to `####` as Word Heading 1 to 4 (deeper headings map to Heading 4);
- paragraphs, **bold**, *italic*, ~~strikethrough~~, `inline code`;
- bullet and numbered lists (including mixed nested bullets under numbered items, nested by two spaces per level; separate lists separated by a blank line restart numbering);
- block quotes, fenced code blocks, horizontal rules;
- pipe tables (with or without outer pipes), repeating the header row across pages;
- clickable `http:`, `https:` and `mailto:` links (non-web links render as text plus address in parentheses);
- local PNG and JPEG images (<= 20 MB) inside the input folder, proportionally scaled to fit both width (6.1 in) and height (8.5 in). Remote images are never downloaded: query strings are stripped and they become a labelled placeholder with a warning.

YAML frontmatter is stripped, and its `title` sets the document title property
(`--title` overrides it). If a dropped frontmatter block looks like prose labels
(such as `Note:`), the report's `note` flags it; delete the `---` lines to keep it.

## The house style

- One face throughout (Helvetica, substituted with Arial where unavailable); body 11 pt; headings 22, 16, 13 and 11 pt bold.
- Pure black text, underlined links, left-aligned headings and paragraphs.
- US Letter with 1 inch top/bottom margins and 1.2 inch left/right margins.
- Tables with thin horizontal rules only, cells top-aligned.

If the user has an organisation template, offer to match it after the first draft rather than guessing.

## Before you hand it over

1. Ensure clean Markdown structure (headings, short paragraphs, real lists and tables; replace decorative emoji check marks with plain words for external audiences).
2. Treat every source file or brain page as **read-only** for export; only edit the source if the user separately asks to change it.
3. Check the JSON report: any warning means an image was skipped or rejected. Fix local paths or save needed web images locally and rerun with `--overwrite`.
4. When available, inspect the rendered result once (for example `soffice --headless --convert-to pdf out/offsite-plan.docx`) to verify the title, headings and tables.

Deliver the `.docx` with a one-line summary. Sending or uploading it to a shared drive is the user's call.
