---
name: pixel-match
version: 1.0.0
description: |
  Make an HTML and CSS component look exactly like a reference screenshot: a
  design mock-up, a card, a widget. Measure real boxes instead of guessing,
  fix the structure before the spacing, then compare overlays and fix one
  region at a time, top left to bottom right, until every region is within a
  per cent. Uses only Node and a local Chrome; no npm packages to install. Not
  for capturing web pages (web-screenshot), judging visual design quality
  (visual-design-eval, screenshot-eval), or prose document diffs (redline-diff).
triggers:
  - "pixel match"
  - "match this screenshot"
  - "make it look exactly like the mockup"
  - "recreate this component from the screenshot"
  - "overlay and compare against screenshot"
  - "pixel perfect HTML component"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
---

# Match a screenshot, one region at a time

Guessing CSS values and eyeballing the result never converges. This loop
does: measure, fix the structure, then compare and change one thing at a time
in reading order.

**Prerequisites:** Standalone (no GBrain required; macOS/Linux with Node.js
20.11+ and local Chrome, Chromium, or Edge — set `GSKILLS_BROWSER` if not on
PATH; pass `--no-sandbox` inside root Linux containers). `render.mjs` and
`measure.mjs` import `lib/browser.mjs` from a full gskills checkout or
symlinked install; `compare.mjs` runs standalone anywhere. Optional: ImageMagick
(`magick`) when downscaling a 2x reference screenshot. **`compare.mjs` exit
codes:** `0` converged, `3` not yet converged (check `dim_match` first), `2`
usage error, `1` unreadable/unsupported PNG. Use a reference the user made or has the right to copy,
and keep the local HTML self-contained (system or user-provided local fonts, no
remote CDN/tracking URLs so rendering stays offline).

## 1. Get the reference right

- **Know its size and scale.** Note the reference's width and height in
  pixels and whether it was taken on a high-density screen (2x). Your render
  must come out the same size, or nothing else can be compared.
- **One reference per variant.** A dark and a light version, or a phone and a
  desktop layout, are different targets. Never tune one against the other.
  `compare.mjs` detects light vs. dark background luminance automatically so
  red = reference-only ink and cyan = render-only ink on both light and dark
  components.
- **Measure, don't guess.** If you have a local HTML copy of the reference, run
  `measure.mjs` on it for exact box sizes, padding, margins, font sizes, and
  radii (or ask the user for those values if you only have the PNG).

## 2. Measure your own page

Resolve all scripts from this skill's installed directory (never assume the
repository root is your CWD; note `measure.mjs` writes and deletes a temporary
`.pixel-match-*.html` probe beside your HTML file, so that folder must be
writable):

```bash
P="<this-skill-dir>/scripts"
node "$P/measure.mjs" card.html > boxes.json     # add --no-sandbox in root containers
```

It opens a copy of the page in headless Chrome (at its default ~780px viewport,
so give the component a fixed width/height matching `render.mjs`) and lists
`document.body` plus every visible element with its position, size, font,
colours, padding, margin, border and corner radius. Compare those against the
reference's numbers before you look at any pixels.

## 3. Structure before pixels

Before tuning anything, walk both images top to bottom:

- Is every piece of text in both? Same words, same line breaks?
- Is every element in both: icons, badges, dividers, images, buttons?

A missing or extra element can't be fixed with padding. Add or remove it
first. Then match the theme across the whole component (background, text
colours, font family), because one global fix moves every region a little.

## 4. Compare and fix, in reading order

Render your page at the reference's size, then compare. If the reference is a
2x capture while Chrome renders at 1x (check `dims` from `compare.mjs`), scale
the reference to 1x as 8-bit RGBA with optional ImageMagick:
`magick reference.png -resize 50% PNG32:reference-1x.png` (on Retina macOS
hosts where headless Chrome outputs 2x pixels, match dimensions directly or
adjust `--width`/`--height` accordingly).

```bash
node "$P/render.mjs" card.html render.png --width 400 --height 200   # add --no-sandbox in root containers
node "$P/compare.mjs" reference.png render.png --grid 3x3 --threshold 1 --out pm-out
```

`compare.mjs` writes `pm-out/report.json`, `overlay.png` and `diff.png`:

- If the sizes differ, it says so and compares nothing else. Fix the width,
  height, padding or scale first.
- Otherwise it splits the image into a grid, scores each region (the share
  of pixels that differ), and names `next_region`: the first region in
  reading order that is over the threshold.
- In `overlay.png`, grey means matched, red means ink only in the
  reference, cyan means ink only in your render. Cyan above red means your
  element sits too high; cyan to the right of red means too far right; a
  doubled line of text means the vertical spacing has drifted.

Then the rules:

1. **Fix `next_region`, not the worst region.** Drift flows down and to the
   right: a line-height error in the first line pushes everything below it.
   Fixing a lower region first wastes the work.
2. **Change one property per round**: one font size, one line height, one
   margin. Change two and you can't tell which one helped or hurt.
3. **Read the overlay crop for that region**, decide the direction from the
   colours, make the change, render, compare again.

Exit code 0 means every region is within the threshold; 3 means keep going.
Use `--grid 4x4` for dense components and `--tolerance` (default 32, out
of 255) to ignore faint colour noise.

## 5. When to stop

| Stage | Every region within | What it means |
|---|---|---|
| Rough | 10% | size, theme and structure are right |
| Close | 2% | spacing is right; font smoothing is what's left |
| Done | 1% | looks identical; the rest is text anti-aliasing |

0% is usually impossible because text smoothing differs between renderers.
Stop at 1% with a clean grey overlay. Chasing the last fraction by bending
one font size usually breaks another variant, so check every variant before
you call it done.
