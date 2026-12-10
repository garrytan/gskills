---
name: slide-craft-tufte
version: 1.0.0
description: "Write, restructure and audit slides and data charts so they read from the back of a room: every title states a claim, one exhibit proves it, and every chart is held to Edward Tufte's integrity rules (true proportions, ink spent on data, no chartjunk, small multiples). Gives one table of type-size floors in points with pixel equivalents for rendered canvases, a strict grid, and a two-stage check that ends in a ten-point rubric scored on rendered images. Use when planning or upgrading a presentation or a chart in any tool. This skill is the rule book; other skills build the files."
triggers:
  - "apply tufte rules to this chart"
  - "assertion-evidence slides"
  - "rewrite my slide titles as claims"
  - "slide craft rules"
  - "score my slides against the ten-point rubric"
  - "declutter this chart for a slide"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Slide craft and chart integrity

A slide works when someone at the back of the room grasps its point in three seconds: a claim in the title, one exhibit that proves it, a truthful chart, and type legible from the last row. This skill is the rule book and checks; `google-slides-native-build` builds native Google Slides to these rules, and `visual-design-eval` grades rendered decks.

## 1. Pick the artifact and the engine first

- **Decision or technical review:** pair slides with a 2 to 6 page memo of full sentences, tables and small multiples read silently for 5 to 15 minutes. Never force a deck to serve as the memo.
- **Projected 16:9 deck someone will edit later:**
  - PowerPoint: generate via a PPTX library (e.g. PptxGenJS) or edit template OOXML; never paste HTML screenshots into a .pptx.
  - Google Slides: use `google-slides-native-build` for native shapes on the 720 x 405 pt page or live browser edits. When a chart must be an image, render high-resolution PNG on a transparent or exact background colour.
- **Unedited talk, web page or PDF:** fixed 1920 x 1080 HTML/CSS (Slidev, Reveal.js, Marp) or Typst for deterministic PDFs.

## 2. Structure every slide: a claim, then the evidence

- **Ghost deck first.** Reading the titles alone in sequence must tell the whole argument in 30 seconds.
- **Title = claim:** subject, active verb, measured result ("Churn fell 31% after the pricing change"), one sentence, at most two lines (one line on tight templates). Never a topic label ("Q3 overview").
- **Body = one dominant exhibit proving the title:** chart, small multiples, slopegraph, timeline, clean table with sparklines, or three KPI cards. Replace 4+ bullets with the exhibit they describe.
- **Word ceiling:** 60 words/slide for executive decks, 30 for pitches/keynotes; split past 75 or move detail to the memo. Data numbers in charts/tables do not count.
- **Proof stays on the slide.** Speaker notes hold delivery cues, transitions and Q&A backup only — live audiences and PDF readers never see them. Never print "see speaker notes". If the lower third is empty while notes hold >100 words of proof, add a tight proof strip or split claim and proof across two slides.
- **Plain language.** A reader from another field must grasp the slide in five seconds. Strip internal status codes, pipeline stage names, statistical shorthand and raw column names.

## 3. Chart integrity: every chart, graph and table

Distilled from Tufte's *The Visual Display of Quantitative Information* and Knaflic's *Storytelling with Data*:

- **Lie factor 0.95 to 1.05.** Drawn effect divided by data effect stays near 1. Bars start at zero. No 3D, dual y-axes, gauges, crowded pies/donuts, or 2D areas encoding 1D values. Adjust multi-year money for inflation or a common base with full context.
- **Data-ink only.** Strip non-data marks without thinning data: remove hatched/striped fills, heavy grids (erase or cut thin white gridlines through bars), and decorative frames/shadows.
- **Prefer lean forms:** bars with internal white grid and no axis box/ticks; range-frame scatterplots (axes spanning min to max observed values with marginal dashes); quartile plots cut to midpoint dot + range lines; small-multiple plots sharing one scale.
- **Proportion and lettering.** Time series and scatterplots sit 1.4–1.6x wider than tall. Reference lines 0.5–1 px under 2–3 px data lines. Horizontal sentence-case labels directly on data (no separate legend). Never red vs. green; use muted grey context + one focal accent (e.g. `#D94E1F`).
- **Annotate turning points** with 5–10 word cause callouts and one quiet source/date/unit line.
- **Match form to data:**

| What you have | Show it as |
|---|---|
| One or two numbers | A big number or a sentence |
| 3 to 20 exact numbers | A clean table with inline sparklines |
| Change between two periods | A slopegraph |
| A ranking, or long labels | Sorted horizontal bars |
| A time series | A line chart |
| One measure across several groups | Small multiples |

## 4. Type, colour and layout floors

Points on a 720 x 405 pt 16:9 slide are the rule. Derive pixels via `scale = slide width in pt / canvas width in px` and `pixel floor = ceil(point floor / scale)` for three standard canvases: 1200 x 675 render (scale 0.6), 1920 x 1080 HTML (scale 0.375), and a 1798 px chart cutout across a 648 pt content rail (scale 0.36).

| Text role | Floor (pt) | Comfortable (pt) | 1200 px render | 1920 px canvas | 1798 px cutout |
|---|---|---|---|---|---|
| Slide title | 24 | 28 to 40 | 40 px | 64 px | native text |
| Hero number on a KPI card | 30 | 30 to 38 | 50 px | 80 px | 84 px |
| Body and callouts, one column | 18 | 20 to 24 | 30 px | 48 px | 50 px |
| Body in two cards or two columns | 17 | 17 to 19 | 29 px | 46 px | 48 px |
| Body in three or more dense cards | 14 | 15 to 16 | 24 px | 38 px | 39 px |
| Card titles and section headers | 16 | 16 to 19 | 27 px | 43 px | 45 px |
| Chart, bar and table labels | 14 | 14 to 16 | 24 px | 38 px | 39 px |
| Kickers, badges, footers and source lines | 11 | 11 to 12 | 19 px | 30 px | 31 px |

- If copy overflows at the floor, cut words; never shrink below the floor, and scale up when open space remains.
- At most two font families (prefer one sans-serif with weight contrast); match an existing deck's theme.
- Contrast >= 4.5:1 normal text, >= 3:1 large text and chart series; must survive greyscale print.
- Keep >= 30% canvas open, >= 5% left/right/top margins, and bottom 8–10% clear of key data.

## 5. Grid, fill and the two QA gates

**One left rail.** Title, body and footer share one left edge within 3 px on a 1200 px render, with equal left/right margins (5–6% width) and nothing overhanging.

**One rule per column.** Never stack two horizontal rules/borders within 29 pt (48 px at 1200 px) in one column. Budget: one top bar or left accent rail per card group plus one quiet footer rule; drop list dividers.

**Fill the card, then stop.**
- Never use `justify-content: space-between` in a half-empty tall card; stack from the top with even gaps.
- Add real proof (never filler) or step type up 2 px at a time until content fills >= 78% of inner card height and no gap between neighbouring blocks exceeds 27 pt (45 px at 1200 px).
- On a 1200 px canvas keep 24–28 px side padding, 22–26 px top/bottom padding, and 14–20 px block gaps.

**Gate 1 (DOM / layout check before screenshots).** Refuse screenshots if any text node's computed `font-size` is below its section 4 floor, two horizontal borders violate the one-rule limit, a card has an oversized gap or < 78% fill, or anything overflows (`scrollHeight > clientHeight + 2 px`). Also verify palette compliance, zero raw internal labels, and zero overlapping text boxes.

**Gate 2 (rendered image audit).** Text/DOM reads miss font fallback and collisions. Render every slide to 1200 px PNG — export PDF (`soffice --headless --convert-to pdf`), then `pdftoppm -png -r 120` for 720 x 405 pt (`pdftoppm -png -scale-to-x 1200 -scale-to-y -1` otherwise), or browser screenshot at 1200 x 675 for HTML. Have an independent vision critic (different model family where available, or `visual-design-eval`) score every image with this exact block:

> Hard-fail rules. One failure means FAIL; there is no marginal pass.
>
> 1. Type size. On a 1200 x 675 render: one-column body text under 30 px, any
>    other body text or any chart, bar or table label under 24 px, any kicker,
>    badge, footer or source line under 19 px, or type that looks small against
>    the empty space around it. "Readable up close" is not a defence.
> 2. Hollow space. An empty vertical gap of more than 45 px inside a card or a
>    column.
> 3. Line soup. Two horizontal rules within 48 px of each other in one column.
> 4. Grid and clipping. Unequal left and right margins, a title that is
>    missing, runs past two lines or touches the body, a missing footer mark,
>    clipped text, or anything off the left rail.
> 5. Notes and jargon. "See speaker notes" on a slide face, proof left in the
>    notes while the lower canvas is empty, or a label a newcomer would not
>    understand.

Then score each slide on the ten-point rubric (1 pass, 0 fail):

1. Claim title, at most two lines.
2. One focal point in a three-second glance.
3. Body exhibit proves the title (not a bullet wall).
4. Under word ceiling (60 executive, 30 pitch).
5. All text at/above floor, no clipping or collisions.
6. Passing contrast for text and chart series.
7. Decluttered chart with lie factor 0.95 to 1.05.
8. Restrained colour: grey context + one focal accent.
9. >= 30% open canvas, safe margins, clear footer.
10. Clear closing "so what".

Ship at 9–10; fix and re-render at 7–8; redesign at <= 6. Never declare done until fixes pass re-scoring.
