---
name: page-limit-trim
version: 1.0.0
description: "Make a document fit a page limit with the fewest cuts: repeats go first, real content last, the pages are counted after every change, and the user gets a list of exactly what was removed."
triggers:
  - "cut this to two pages"
  - "get this down to one page"
  - "keep it to three pages"
  - "this grew past the page limit"
  - "trim it until it fits on one page"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
---

# Fit a document to a page limit

Remove the least that makes the document fit. The user wants the same document on fewer pages, so every cut beyond the limit
is content they didn't ask to lose.

## Steps

1. Save a copy of the current source before touching it, as `NAME-before-trim` with the same extension, next to the working file. If
   that name is taken, add a number; never overwrite an earlier copy. If a cut goes too far, restore that passage from the saved copy; never rewrite it from memory.
2. Render the document the way it was made (`render-pdf` for Markdown) and count the pages: `pdfinfo FILE.pdf` prints `Pages:`
   (it comes with Poppler; without it, open the PDF and read the number of the last page). If a few lines
   spill over, look at the last page first; a heading or table pushed down whole may be the only problem.
3. Read the whole source and list cut candidates in this order:
   1. Text that repeats something said elsewhere: a summary restated later, a number given twice, a sentence that restates its heading.
   2. Text that does no work for the reader: transitions, throat-clearing, notes on how it was made.
   3. Sub-headings that can become bold lead-ins, and short bullets that can merge.
   4. Supporting detail inside a point, such as a date or a second clause. Keep the point.
   5. Whole examples, quotes or bullets, weakest first. Use these only when 1 to 4 are used up.
4. Apply the cuts in that order, one at a time. Render and count after each, and stop at the first version that fits.
5. Look at a picture of every page before sending it (`pdftoppm -png -r 100 FILE.pdf NEW_FOLDER/page`, in a new temporary folder; it also comes with Poppler), not
   just the extracted text. A right count can still hide a cut-off table or a stranded heading. If something is wrong, fix it, then render,
   count and look again. If you can't make pictures, tell the user the layout wasn't checked.
6. If the list runs out and it still doesn't fit, restore the copy made for this run and tell the user what else would have to go.

When the limit still applies to a later edit that adds text, start again at step 1 with a new copy. Additions usually create new repeats.

## Limits

- Don't shrink the type, margins or line spacing to get there unless the user agrees. It hides the problem and hurts reading.
- Don't tighten every section evenly. That takes content from places that weren't the problem.
- Never cut a source, a caveat that changes what a claim means, or anything required, such as legal text or an application's set headings.
  Name it as a candidate instead.

## Report

List exactly what was removed, with repeats separate from real content. If any cut came from 4 or 5, name each one, so the user can
trade it for something else.

Not for: marking up two versions (`redline-diff`), making the text better (`essay-review`), or laying out pages (`page-layout`).
