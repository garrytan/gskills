---
name: page-layout
version: 1.0.0
description: |
  Design a print page from HTML, such as a poster, flyer, cover, spread,
  programme, menu, timetable or one-page report, and check it for the faults a
  reader or a printer would hit before handing it over: text that overflows or
  collides, type too small or too close to the trim, missing glyphs, stretched
  or low-resolution pictures, pages that don't match the paper. It builds each
  page on a grid, renders it with your own Chrome to a print-ready PDF, page
  images and a contact sheet, and checks that the given copy is printed exactly.
triggers:
  - "design a poster"
  - "print layout"
  - "print-ready layout"
  - "design a brochure"
  - "typeset a page"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
  - PAGE_LAYOUT_SCRATCH
  - PLAYWRIGHT_BROWSERS_PATH
---

# Design print pages

This skill is for pages whose layout is the point: a poster, a flyer, a cover,
a two-page spread, an event programme, a menu, a timetable, a one-page report
set like a printed piece. You write the page as HTML and CSS, and the tools
render it in Chrome, write a PDF ready for a printer, and check it for faults
a reader or a printer would hit. The checks find faults; they can't tell you
whether a page is good, so you look at every page image yourself.

Use a different skill when the layout doesn't matter. To turn Markdown or notes
into a clean PDF, use `render-pdf`; for an editable Word file, `make-doc`; for
a page to read in a browser, `make-html`.

The tools say nothing about how a page should look. Type, colour and what goes
where are your call, made for the brief. The grid step below is a construction
method: it makes the measurements of a page agree with each other.

## Setup

1. **Node 20 or newer.** No packages to install.
2. **A Chrome or Chromium already on the machine.** The tools use, in order:
   the path in `GSKILLS_BROWSER`; Chrome for Testing installed with
   `@puppeteer/browsers` under `~/cft` or `~/.cache/puppeteer`; Playwright's
   Chromium (under `PLAYWRIGHT_BROWSERS_PATH` or `~/.cache/ms-playwright`);
   then a Chrome, Chromium or Edge on the PATH, or Chrome or Chromium in
   /Applications on a Mac.
3. **If no Chrome is found**, the tools stop and say so. Tell the user the one
   command for their system and wait for their yes before you run it; never
   install a browser, or anything else, without that yes:
   - macOS with Homebrew: `brew install --cask google-chrome`
   - Linux, or a Mac without Homebrew: `npx @puppeteer/browsers install chrome@stable --path ~/cft`
     (downloads Chrome for Testing into `~/cft`, where the tools look).
4. **Run the self-test once on each new machine:**
   `node skills/page-layout/scripts/selftest.mjs`. It renders a page built to
   fail every error check and confirms each one fires, renders a clean page and
   confirms it passes, tests the copy check both ways, checks the grid
   builder's arithmetic on a worked example, and confirms every grid warning
   fires on a bad grid page and none on a clean one. Exit 0 means every check
   passed, 1 that one failed, 2 that no Chrome was found. Don't trust a clean
   report from a machine where it hasn't passed.

Every tool starts Chrome headless with a fresh empty profile and stops it when
it's done. Chrome's sandbox can't start in some containers or when running as
root; the error says so, and every tool then takes `--no-sandbox`. Use it only
for pages you wrote or trust.

The renderer opens local files only. Anything a page asks for on the web (an
image, a font, a script) is refused and reported as `remote-file`, so a page
can't reach the web or your own network and the PDF never depends on a site
that may change. Save what the page needs next to it and link the local copy.

Output goes to `--out DIR`, else `$PAGE_LAYOUT_SCRATCH`, else a `page-layout`
folder in the system temp folder.

## Making a page

Build every page with the grid step below unless you have a reason to skip it.
Write the page as HTML. Each page is an element with class `page`, sized in CSS
to the trim size, with a matching `@page { size: W H; margin: 0 }`. Link
`skills/page-layout/assets/fonts.css` to use the bundled fonts, or load your
own static font files with `@font-face`.

The bundled fonts are unmodified static files from each family's own release,
so they embed properly in the PDF, and both cover Latin (Western and Central
European, and Vietnamese), Greek and Cyrillic:

- Inter Text 400, 400 italic, 500, 700; Inter Display 400, 700, 800.
- Source Serif 4 Text 400, 400 italic, 600, 700; Source Serif 4 Display 400
  italic, 600, 900.

Their licence files sit beside them in `assets/fonts/`.

Two attributes the renderer acts on:

- `data-include="chart.svg"` on an empty element inlines that SVG, so its text
  uses the page's fonts.
- `data-fit` on a one-line element sizes its text to fill its width exactly;
  `data-fit="120"` caps it at 120 pt.

And two that tell the checks what you meant:

- `data-overlap` on type you set on a picture on purpose: the collision check
  lets it pass and the contrast check tests it instead.
- `data-art` on an element that is a picture or a block of colour but isn't
  an image, so collisions treat it as art.

## Tools

All are in `skills/page-layout/scripts/`, and every one that opens Chrome takes
`--no-sandbox`.

| Tool | What it does |
|---|---|
| `node render.mjs page.html [--out DIR] [--scale 2] [--pages SELECTOR] [--strict]` | Writes `<name>.pdf`, `<name>-p1.png` and so on, `<name>-contact.png` (all pages side by side), `<name>-report.json`, and `<name>.standalone.html` when the page uses `data-include` or `data-fit` (deliver that copy as the source). Prints the PDF's fonts and every fault. Exits 1 on any error, and with `--strict` on any warning too. |
| `node copycheck.mjs page.html copy.txt` | Checks that each line of copy.txt (the given copy, one item per line) is on the page character for character, ignoring spaces and line breaks, and lists numbers on the page that the copy doesn't contain. Exits 1 when a line is missing or changed. |
| `node compare.mjs out.png a.png b.png [c.png ...] [--labels "A,B,C"]` | Puts several renders side by side at the same height in one PNG. |
| `node chart.mjs spec.json > chart.svg` | A bar, column, line or scatter chart as SVG from numbers, labelled directly with no legend; the spec is described at the top of the file. Every colour, the font and the label sizes can be set. |
| `node finish.mjs in.png out.png --size 4x3in [--ppi 300] [--focus 0.5,0.4] [--mode keep\|gray\|duotone]` | Crops and sizes a picture to the exact box it fills, never stretching it. |
| `node grid.mjs --trim WxH --margins top,inside,bottom,outside --body SIZE/LEADING --cols N --rows N [--gap-lines 1] [--gutter 1line] [--font F] [--spread] [--out DIR]` | Builds a grid: the type area in whole lines, columns, and fields in whole lines with whole-line gaps. Writes `grid.json` and `grid.css` and prints the measure in words a line, the other exact divisions of the line count, and the leadings that stay on the grid. |
| `node letterspacing.mjs file.pdf [more.pdf ...]` | Checks any PDF, whatever made it, for letters snapped to whole pixels: gaps inside words and no space after commas. Exits 1 when it finds them. Needs Poppler's `pdftotext`. |
| `node selftest.mjs` | Proves the checks on this machine (Setup, step 4). |

Open the PNGs and look at them.

Print with `render.mjs`, not a Chrome script of your own. If a job really needs
its own script, start Chrome with `--font-render-hinting=none`; without it,
headless Chrome on Linux can snap every letter to a whole pixel, which breaks
the spacing. On Linux, run `letterspacing.mjs` on the PDF before you hand it
over, and look at a page of body text at full size, because a contact sheet is
too small to show the fault. If a PDF printed with the flag still fails, Chrome
is following the computer's own font settings, which the flag doesn't change:
ask the user before you set `hintstyle` to `hintslight` in their fontconfig
settings (usually `~/.config/fontconfig/fonts.conf`), then render again.

## What each error means

Errors are faults a reader or a printer would hit. Each one fails the render.

| Check | The fault |
|---|---|
| `overset` | Text runs past a box that clips it, so some of it is hidden. |
| `area-overflow` | A grid or flex item's content runs past its area or box and onto what sits below or beside it (for example a `flex: 1; min-height: 0` column whose last item spills over the next section). |
| `collision` | Text overlaps other text, or a picture without `data-overlap`. |
| `covered` | A picture or block of colour is painted over text, so some of its words are hidden. |
| `rule-strike` | A line drawn with `::before` or `::after` runs through text. |
| `off-page` | Text sits outside the page and won't print. |
| `trim-safety` | Text is within 0.125 in of the trim, or past it, where the cut can take it off. |
| `min-size` | Text, including chart text at its printed scale, is under 6.5 pt. |
| `overlap-contrast` | Type marked `data-overlap` is below 3:1 (2:1 for large type) against the busiest tenth of the picture behind it. Between that and 4.5:1 (3:1 large) is a warning. |
| `broken-word` | A word is split across two lines with no hyphen. |
| `font-fallback` | A font named first isn't loaded, or the font lacks some characters, so Chrome drew the text (or just those characters) in a system font. The message names the characters and the font Chrome used. |
| `image-missing` | An image didn't load. |
| `image-stretched` | An image is stretched out of its proportions (use `object-fit: cover` or `contain`). |
| `image-ppi` | A raster image prints under 120 ppi. |
| `remote-file` | The page asks for a file on the web, which the renderer doesn't fetch. The report shows its address without any query string or login. |
| `pdf-type3` | The PDF has Type 3 fonts (Chrome makes them from variable fonts); many printers reject them. |
| `page-size` | A page box is bigger than the paper it prints on (the `@page` size less its margins), so the extra is cut off or spills onto another sheet. A page box smaller than the paper is a warning. |
| `pagination` | The PDF has a different number of pages than the document has page elements: something spills past a page, or `@page` doesn't match the page size. |

## Warnings

Warnings don't fail the render. Read each one, and fix it or say in your note
why it stays.

| Check | What it reports |
|---|---|
| `measure` | Running text (four lines or more, 14 pt or under, not centred) averages under 5 or over 13 words a line. About 7 is the usual mark, 7 to 10 for long text: with fewer the eye changes line too often, with more it loses its place on the way back. |
| `grid-baseline` | On a page with a grid: lines that sit off the baseline grid, or a block in another leading none of whose lines lands on it. |
| `grid-leading` | On a page with a grid: a leading that never comes back to the baseline grid. |
| `grid-column` | On a page with a grid: a block whose aligned edge, or either edge when its lines wrap, is off the column edges. |
| `grid-field` | On a page with a grid: a picture whose edges miss the field edges and the trim. |
| `grid-missing` | A page names a grid file that can't be read, or a spread's page has no `left` or `right` class. |
| `page-size`, `overlap-contrast` | The milder cases of those errors, as above. |

Mark anything that leaves the grid on purpose (a folio, a bleed you placed by
hand, a deliberately free element) with `data-grid-free`, and the grid report
leaves it alone.

## Copy is fixed

Print the brief's words, numbers, names and credits exactly as given. Don't
correct, round, shorten, reword or drop anything, credits included. If
something looks wrong, such as a total that doesn't add up, a misspelt name or
a date that can't be right, print it as given and say so in your delivery note.
Put the copy in a copy.txt and run `copycheck.mjs` before you deliver.

## The grid step

Run this step for every page. Skip it only when you're asked to, or when a page
has almost nothing to place, such as a single centred title, and say in your
note that you skipped it. It follows the modular grid method described in Josef
Müller-Brockmann's *Grid Systems in Graphic Design* (1981): every height a whole
number of lines, every gap whole empty lines, every picture whole fields, and
every line of every size on one baseline grid.

1. Count what goes on the page before choosing anything: words of running text,
   the number of pictures and which must be large or small, captions and how
   many lines they take, titles and how many lines they take.
2. Choose the body size and leading, then the number of columns, so a column of
   running text holds about 7 words a line (7 to 10 for long text). Text that
   needs a wider measure can span two columns; a wider measure wants a larger
   size than a narrow one.
3. Choose the rows of fields from the pictures: the smallest picture is one
   field and every picture takes whole fields. Leave whole empty lines between
   fields (one is usual; as many as a caption needs when captions sit in the
   gaps).
4. Run `grid.mjs` with the trim, the margins, the body size and leading, the
   columns and the rows. It makes the type area a whole number of lines, gives
   the lines left over to the bottom margin, and prints the measure, the other
   exact divisions of the line count and the leadings that stay on the grid. If
   the leftover or the measure is wrong, change the numbers and run it again;
   this is the cheap place to fix a page.
5. Build on it. Link the `grid.css` it wrote, give each page
   `data-grid="grid.json"` (and class `left` or `right` on a spread made with
   `--spread`), and put a `<div class="ta">` (the type area) in each page.
   Place every block with `cN wN` (start column, columns wide) and `fN hN`
   (start field, fields deep) or `lN nN` (start line, lines deep). Put pictures
   in a `<div class="pic">` on whole fields, or run them to the trim. Set other
   sizes on a leading the tool listed, and use `sit` (last baseline on the
   area's last line) or `hang` (cap line on the area's first line) to put them
   on the grid. Make every space a whole number of lines.
6. Render. The report prints a GRID line per page (lines on the baseline grid,
   blocks on column edges, pictures on field edges) and a warning for each
   place the page leaves its grid, and writes `<name>-grid-pN.png`: the page
   with its columns, fields and baselines drawn on it and every flagged block
   boxed in red. Open it. Fix each departure, or mark it `data-grid-free` and
   say why in your note.

Deliver `grid.json`, `grid.css` and the grid overlay PNGs with the page.

## Three directions (only when asked)

Use this step only when the user asks for options. Then:

1. Before building anything, write three directions, one line each. They must
   differ in what leads the page, how it's structured and how the type is
   treated; three versions of one idea don't count.
2. Build and render all three, each with no errors.
3. Put the three side by side with `compare.mjs` and look at them together.
4. Pick one and say why in two lines.
5. Polish the winner and render it again until it has no errors and nothing
   serious is left to fix. That's the delivered page.

Keep the three direction pages and the compare image with the delivery.

## Delivering

Give the user the PDF, the page PNGs, the source HTML (the standalone copy when
there is one) with its local files, and a short note: what you made, any copy
you think is wrong (left as given), and anything the checks warned about that
you kept on purpose. Sending the files to a printer or to anyone else is the
user's call: ask first.

## Swiss editorial preset (optional)

For an unbranded `6 × 9 in` editorial PDF (Feature, Memo, Schedule, or Evidence), scaffold a grid and editable starter with `node skills/page-layout/scripts/grid.mjs --preset swiss-editorial [--body 12/16|13/18] --init <mode> --out DIR`. Linking [assets/swiss-editorial.css](assets/swiss-editorial.css) applies `36 pt` sides, `6 × 50 pt` tracks with `12 pt` gutters, paper `#fbfaf5`, ink `#181917`, accent `#b12b16`, and bundled static Inter Display `32/32`, Source Serif 4 `12/16` (or `13/18`), and Inter `9/12` notes, and automatically enables strict preset checks: anti-shrink reflow (`preset-shrink`), decision-first memos (`preset-mode-memo`), phone legibility (`preset-phone-size`), trim (`preset-trim`), structural PDF font embedding (`pdf-unembedded-font`, `pdf-font-inspect-unknown`), and `390 px` phone PDF rasterization via Poppler (`pdftoppm`/`pdffonts`; pass `--no-phone` if Poppler is absent, or ask the user before installing `poppler` / `poppler-utils`). See [assets/swiss-editorial.md](assets/swiss-editorial.md) for mode skeletons, span budgets, equal-scale `chart.mjs` recipes, and error anchors.

## Hardening notes

- **Prerequisites & browser consent:** Requires Node.js 20+ and Chrome/Chromium 133+ (for CSS `text-box: trim-both cap alphabetic`; `scripts/render.mjs` preflights browser availability/version and refuses before partial renders; never install Chromium without explicit user approval).
- **Script hardening:** `scripts/copycheck.mjs` enforces `allowedRoots` path confinement (preventing arbitrary file reads outside the workspace/source root); `scripts/render.mjs` supports variable fonts cleanly, honors `--standalone-in-out`, and requires `--overwrite` for existing outputs; `scripts/finish.mjs` enforces strict visual-check thresholds; `scripts/selftest.mjs` verifies the full headless render pipeline end-to-end.
