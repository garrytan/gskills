---
name: make-html
version: 1.0.0
description: "Build or audit a self-contained single-file HTML page from Markdown, research notes, speaking notes, or pricing tables with inline CSS, data-URI images, print rules, and zero external network dependencies via scripts/build.mjs and scripts/check.mjs."
triggers:
  - "make an html page from research or speaking notes"
  - "standalone html of this pricing comparison offline"
  - "check my single-file html report for external network loads"
  - "turn this into a scrolling web page in one file"
  - "make-html build and check"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
hardening_docs:
  - hardening.md
---

# Make a single-file HTML page

A shareable HTML document has to work when it is opened from an email
attachment, a USB stick or a folder with no internet: one file, nothing linked.
Use this for reports, memos, tables and write-ups someone will open in a
browser. For a PDF use `render-pdf`; for an editable Word file, `make-doc`. An
interactive app or a designed marketing page is a different job: build it as a
web project, and use this skill's check on the result only if it must be a
single file.

## The single-file rules

1. **CSS in one `<style>` block** in the head. No stylesheet links, no CDN, no
   web fonts: a system font stack only.
2. **No external JavaScript.** Documents need none; if a page truly needs
   interaction, inline it.
3. **Images embedded** as `data:` URIs, never relative paths or web addresses,
   which break when the file moves.
4. **Prints well:** an `@media print` block with black text, no screen chrome,
   and sensible page breaks around headings, tables and figures.
5. **Width-safe:** tables at `width: 100%` with wrapping cells; images at
   `max-width: 100%`; a viewport meta tag so phones show it at the right size.

## From Markdown

```bash
node skills/make-html/scripts/build.mjs notes/q3-review.md out/q3-review.html
```

It embeds local images as data (PNG, JPEG, GIF, WebP, SVG), turns web images
into links with a warning (it never downloads anything), converts with pandoc
in its sandbox mode, wraps the result in the skill's stylesheet
([assets/page.css](assets/page.css): readable measure, one sans-serif face,
quiet tables, a print block) and runs the check below. The title comes from the
frontmatter `title`, else the first heading; when the dropped frontmatter
looks like text (labels such as `Note:`), the report's `note` says so. A file whose links or images carry
a login (a password before the `@`, or any name on a web address; `ssh`, `git`
and `sftp` addresses may name a user, such as `git@`) is refused. It writes to a
temporary file, checks it, and moves it into place only when the check finds no
errors. Exit 0: clean; 3: written, with warnings to fix; 1: not written (the
report says why, and an existing page is left as it was). It needs [pandoc](https://pandoc.org/installing.html).

## Written by hand

When you write the HTML yourself (a custom layout, a comparison grid), start
from the stylesheet above, keep to semantic tags (`h1` to `h3`, `p`,
`table`, `figure`, `figcaption`) rather than nested `div`s, and check it:

```bash
node skills/make-html/scripts/check.mjs out/page.html
```

**Errors** (exit 3) break the single-file promise: external stylesheets,
scripts, media (including `srcset` and `poster`), iframes, `@import`, CSS `url()` to anything but `data:`, and
a missing charset, viewport or title.

**Warnings** are design mistakes to fix or justify: no print block, tables or
images that can overflow, centred body text, emoji in headings, placeholders
left in (lorem ipsum, TODO, `{{name}}`), more than two text typefaces, piles of
inline `style=` attributes.

## Look at it

Open the file in a browser, or take a screenshot with `web-screenshot`, at
desktop and phone widths, and check it reads well before handing it over. The
check reads the code; only a look catches a cramped table or an image that
dwarfs the text.

## Deliver

Hand over the one file with its size. If the content is worth keeping, the
Markdown or brain page stays the source of truth and the HTML is a rendering.
Publishing it on the web or sending it to anyone is the user's call.

See [hardening.md](hardening.md).
