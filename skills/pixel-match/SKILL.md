---
name: pixel-match
version: 1.0.0
description: |
  Make an HTML and CSS component look exactly like a reference screenshot: a
  design mock-up, a card, a widget. Measure real boxes instead of guessing,
  fix the structure before the spacing, then compare overlays and fix one
  region at a time, top left to bottom right, until every region is within a
  per cent. Uses only Node and a local Chrome; no packages to install.
triggers:
  - "pixel match"
  - "match this screenshot"
  - "make it look exactly like the mockup"
  - "recreate this component from the screenshot"
  - "overlay and compare"
  - "pixel perfect"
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

You need the reference as a PNG, your component as a local HTML file, and
Chrome or Chromium. Use a reference the user made or has the right to copy,
and only system fonts or fonts the user provides; don't download a site's own
web fonts.

## 1. Get the reference right

- **Know its size and scale.** Note the reference's width and height in
  pixels and whether it was taken on a high-density screen (2x). Your render
  must come out the same size, or nothing else can be compared.
- **One reference per variant.** A dark and a light version, or a phone and a
  desktop layout, are different targets. Never tune one against the other.
- **Measure, don't guess.** If the reference came from a web page you can
  open, read its computed styles in the browser's developer tools: box sizes,
  padding, margins, font size, weight and line height. Those numbers are your
  starting values.

## 2. Measure your own page

```bash
node skills/pixel-match/scripts/measure.mjs card.html > boxes.json
```

It opens a copy of the page in headless Chrome (at its default window,
about 780 pixels wide, so give the component a fixed width) and lists every
visible element with its position, size, font, colours, padding, margin,
border and corner radius. Compare those against the reference's numbers
before you look at any pixels.

## 3. Structure before pixels

Before tuning anything, walk both images top to bottom:

- Is every piece of text in both? Same words, same line breaks?
- Is every element in both: icons, badges, dividers, images, buttons?

A missing or extra element can't be fixed with padding. Add or remove it
first. Then match the theme across the whole component (background, text
colours, font family), because one global fix moves every region a little.

## 4. Compare and fix, in reading order

Render your page at the reference's size, then compare. If the reference was
taken on a 2x screen, scale it to half size first (for example
`magick reference.png -resize 50% reference-1x.png`), because the render is
taken at 1x.

```bash
node skills/pixel-match/scripts/render.mjs card.html render.png --width 400 --height 200
node skills/pixel-match/scripts/compare.mjs reference.png render.png --grid 3x3 --threshold 1 --out pm-out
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
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+ and local Chrome/Chromium/Edge via `GSKILLS_BROWSER`, plus `lib/browser.mjs` from the gskills install). Use for iteratively matching a local HTML/CSS component to a reference PNG screenshot; not for web-page screenshots (`web-screenshot`), design critique (`visual-design-eval`, `screenshot-eval`), or prose diffs (`redline-diff`).
- **Script prerequisites & exit codes:** `render.mjs`, `measure.mjs`, and `compare.mjs` verify browser availability upfront, fail closed with clear exit codes on missing inputs or unknown flags, and block private/local-network requests via `lib/browser.mjs` (keep local HTML fixtures self-contained without external subresource URLs when strict offline rendering is required).
- **Convergent loop:** Fix layout structure before spacing/typography, change one region at a time in reading order, and verify every region meets the pixel threshold before finishing.
