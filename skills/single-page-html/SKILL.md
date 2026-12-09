---
name: single-page-html
version: 1.0.0
description: |
  Turn a Markdown document into one self-contained HTML file: styles and
  local images inlined, no requests to the network, readable in any browser
  offline or as an email attachment. Refuses a document that would load
  files from the web, and checks the result for leftover network
  references before handing it over.
triggers:
  - "single html file"
  - "self-contained html"
  - "make this an html page I can email"
  - "standalone html version of this report"
  - "offline html file"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Single-page HTML

A PDF is fixed; a web page needs a server. A single self-contained HTML file
sits between them: it opens in any browser with no network, reflows on a
phone, and travels as one attachment. Use it for reports, briefings, memos
and notes the user wants to share or keep offline, or offer it beside a PDF
of the same Markdown.

## 1. Prepare the Markdown

- Images must be Markdown images of local files next to the document (or
  in a folder below it). The script reads the document first and stops,
  before anything is rendered, if an image points at the web, outside the
  document's folder (a `../` path or a symlink out of it) or at a missing
  file. Ask the user before downloading anything; save the copies beside
  the document and point the Markdown at them. Raw HTML that loads files
  (`<img>`, `<script>`, frames, stylesheets, fonts, or attributes such as
  `style`, `background` and `srcset`) is refused too; use a Markdown image
  instead. So is anything that would run script when the page is opened: a
  `<script>` tag, an `on...` attribute such as `onclick`, or a
  `javascript:` link. A refusal names the raw HTML by its position in the
  document ("raw HTML item 3"), never by quoting it.
- A link or image address that carries a login (a user name, password,
  token or signed address) stops the conversion, including an address
  inside raw HTML such as `<a href>`. The script says so without printing
  the address; remove the login and convert again.
- Strip the frontmatter block from a notes page before converting if the
  user doesn't want its fields in the file.

## 2. Convert

```bash
node skills/single-page-html/scripts/single-html.mjs report.md report.html --title "Quarterly review"
```

It runs pandoc (2.19 or newer) on a temporary folder that holds only the
approved images, embeds them with a plain readable stylesheet, then scans
the result for anything that would still load from the network (image,
script, frame, stylesheet or font addresses). Ordinary links the reader can
click are fine. The file appears only when every check passes, so a failed
run never leaves a half-written page, and it refuses to replace an existing
file unless you pass `--overwrite` because the user agreed.

If pandoc is missing, tell the user to install it (`brew install pandoc` or
their system's package) rather than switching tools silently.

## 3. Check and deliver

- Open the first part of the file to confirm the title and headings came
  through, and confirm its size is reasonable (large images make large
  files).
- Save it under a new name where the user keeps their work. Sending or
  sharing it beyond the user is their call. If they want it kept with a
  page in their notes, link it from that page.
- For a printable copy of the same document, use the brain-pdf skill on the
  same Markdown.

See [hardening.md](hardening.md).
