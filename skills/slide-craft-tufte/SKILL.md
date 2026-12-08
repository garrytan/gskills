---
name: slide-craft-tufte
version: 1.0.0
description: |
  Write, restructure and audit slides and data charts so they read from the
  back of a room: every title states a claim, one exhibit proves it, and every
  chart is held to Edward Tufte's integrity rules (true proportions, ink spent
  on data, no chartjunk, small multiples). Gives one table of type-size floors
  in points with pixel equivalents for rendered canvases, a strict grid, and a
  two-stage check that ends in a ten-point rubric scored on rendered images.
  Use when planning or upgrading a presentation or a chart in any tool. This
  skill is the rule book; other skills build the files.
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

A slide works when someone at the back of the room gets its point in three
seconds and believes it: a claim in the title, one exhibit that proves it, a
chart drawn at its true size, and type that reaches the last row. This skill
is the rule book and its checks. It builds no deck itself:
`google-slides-native-build` builds native Google Slides to these rules, and
`visual-design-eval` grades any rendered deck.

## 1. Pick the artifact and the engine first

- **A decision or a technical review** needs a written memo beside the slides:
  two to six pages of full sentences, tables and small multiples, read in
  silence for 5 to 15 minutes. A deck that tries to be the memo fails as both.
- **A projected 16:9 deck that someone will edit later:**
  - PowerPoint: generate the file with a PPTX library such as PptxGenJS, or
    edit the template's own OOXML. Never turn HTML screenshots into a .pptx.
  - Google Slides: use `google-slides-native-build`, which places native shapes
    on the 720 x 405 pt page or edits the live deck in a browser. When a
    chart has to go in as a picture, render it at high resolution with a
    transparent background, or on the deck's exact background colour.
- **A talk, a web page or a PDF that nobody edits by hand:** a fixed
  1920 x 1080 HTML and CSS deck (Slidev, Reveal.js or Marp), or Typst for a
  fast PDF that renders the same every time.

## 2. Structure every slide: a claim, then the evidence

- **Ghost deck first.** Write only the titles. Someone who reads the titles in
  order, and nothing else, gets the whole argument in 30 seconds.
- **The title is the claim:** subject, active verb, measured result ("Churn
  fell 31% after the pricing change"), in one sentence of at most two lines,
  one line on a tight template. Never a topic label such as "Q3 overview".
- **The body is one dominant exhibit that proves the title:** a chart, small
  multiples, a slopegraph, a timeline, a clean table with sparklines, or three
  big-number cards. Four or more bullets is a wall; replace it with the exhibit
  the bullets were describing.
- **Word ceiling:** 60 words a slide for an executive deck, 30 for a pitch or
  a keynote. Past 75, split the slide or move the detail to the memo. Numbers
  in a chart or a table are data and do not count.
- **The proof stays on the slide.** Speaker notes hold delivery cues,
  transitions and back-up numbers for questions, nothing else. The key
  mechanism, the best case study and the audience's takeaway go on a slide
  face, because a live audience and a PDF reader never see the notes. Never
  print "see speaker notes" on a slide. When the lower third of a slide is
  empty while its notes carry more than 100 words of proof, add a tight proof
  strip in the open band, or split it: the claim and the rule on one slide,
  the proof on the next.
- **Plain language.** A mid-level engineer, or a bright reader from another
  field, understands the slide in five seconds. Keep internal status codes,
  pipeline stage names, statistical shorthand and raw column names off the
  slide. Say what was claimed, what was tested, and why it held or failed.

## 3. Chart integrity: every chart, graph and table

These rules distil Tufte's *The Visual Display of Quantitative Information*
and Knaflic's *Storytelling with Data* into checks.

- **Lie factor between 0.95 and 1.05.** The size of an effect as drawn,
  divided by its size in the data, stays close to 1. Bars start at zero. No 3D,
  no dual y-axes, no gauges, no crowded pies or donuts, no areas standing in
  for one-dimensional values. Adjust multi-year money series for inflation or
  a common base, and show enough context that a number cannot be misread.
- **Spend ink on data and on nothing else.** Strip every mark that carries no
  information, and never thin out the data itself. Three kinds of chartjunk go
  first: hatched or striped fills that shimmer, heavy grids that cage the data
  (erase them, or cut thin white gridlines through solid bars), and decoration
  posing as structure (frames, shadows, ornament).
- **Prefer the lean redesigns.** Bars with a white grid cut inside them and no
  box, axis line or ticks. A range-frame scatterplot, whose axes run only from
  the smallest to the largest observed value, with short marginal dashes that
  show how each variable is spread. A quartile plot cut down to a midpoint dot
  and thin range lines. Small multiples that repeat one frame and one scale
  across groups.
- **Proportion and lettering.** Time series and scatterplots sit in a landscape
  frame 1.4 to 1.6 times wider than tall. Reference lines are hair-thin (0.5 to
  1 px) under heavier data lines (2 to 3 px). Labels run horizontally, are
  spelled out in sentence case, and sit on the data instead of in a legend.
  Never rely on red against green; use muted grey for context and a single
  high-contrast focal accent such as `#D94E1F`.
- **Words, numbers and picture together.** Put a 5 to 10 word callout on each
  turning point saying what caused it, and one quiet line giving source, date
  and unit.
- **Choose the form by the data:**

| What you have | Show it as |
|---|---|
| One or two numbers | A big number or a sentence |
| 3 to 20 exact numbers | A clean table with inline sparklines |
| Change between two periods | A slopegraph |
| A ranking, or long labels | Sorted horizontal bars |
| A time series | A line chart |
| One measure across several groups | Small multiples |

## 4. Type, colour and layout floors

Points on a 16:9 slide of 720 x 405 pt are the rule. Pixels are derived from
them, because a pixel's size on the slide depends on the canvas it was drawn
on: `scale = width on the slide in pt / canvas width in px`, and
`pixel floor = point floor / scale`, rounded up. The table gives the three
canvases that come up most: a 1200 x 675 render of the whole slide (scale 0.6),
a 1920 x 1080 HTML deck (scale 0.375), and a 1798 px wide chart cutout placed
across a 648 pt content rail (scale 0.36).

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

- When the words do not fit at the floor, cut words. Never shrink type below
  its floor, and whenever open canvas remains, scale the type up instead of
  leaving small text adrift in white space.
- Two font families at most; one sans-serif with contrast in weight is better.
  Match the theme of an existing deck.
- Contrast of at least 4.5:1 for normal text and 3:1 for large text and chart
  series. The point of the slide must survive a greyscale print.
- At least 30% of the canvas stays open. Margins of at least 5% at the left,
  right and top; keep the bottom 8 to 10% clear of key data.

## 5. Grid, fill and the two QA gates

**One left rail.** The title, the body and the footer mark share one left
edge, within 3 px on a 1200 px render, and the left and right margins are
equal, usually 5 to 6% of the slide width. No pasted graphic or text box hangs
outside the rail.

**One rule per column.** Never stack two horizontal lines or borders within
29 pt of each other (48 px on a 1200 px render) in one column, such as a
header underline directly above a card's top border. A slide's budget is one
top bar or one left accent rail for each group of cards, plus one quiet footer
rule. Delete dividers between stacked list items; white space and weight do
that job.

**Fill the card, then let it breathe.**

- Do not use `justify-content: space-between` in a tall fixed-height card
  whose text fills half of it; that opens a crater in the middle. Let blocks
  flow from the top with even gaps.
- Work between the words, the spacing and the size. If space remains and more
  proof would strengthen the slide, add proof, never padding. If the point is
  complete, step the type up 2 px at a time and tighten the gaps until the
  content fills at least 78% of the card's height inside its padding and no
  empty gap between neighbouring blocks exceeds 27 pt (45 px on a 1200 px
  render).
- Then stop. Text packed edge to edge reads as badly as text adrift. On a
  1200 px canvas keep 24 to 28 px of padding at the sides of a card, 22 to
  26 px above and below, and even gaps of 14 to 20 px between blocks.

**Gate 1, measured before any screenshot.** For slides or cutouts rendered
from HTML, the render script reads the DOM and refuses to take the screenshot
when any of these is true:

- a text node's computed `font-size` is below the floor for its role on that
  canvas (the table in section 4);
- two horizontal borders sit closer than the one-rule limit in one column;
- a card has an empty gap over the limit, or its content fills less than 78%
  of the height inside its padding;
- anything overflows: the canvas `scrollHeight` exceeds its height, or a
  card's `scrollHeight` exceeds its `clientHeight` by more than 2 px.

For any deck, also confirm that no colour falls outside the palette, no raw
internal label appears, and no two text boxes overlap.

**Gate 2, judged on rendered images.** Reading the text back from the file or
the DOM is not a check: it misses fallback fonts, tiny type and a title
running into the body. Render every slide to a PNG 1200 px wide, the size the
thresholds below are written for, and look at every image. Export the deck to
PDF (`soffice --headless --convert-to pdf` does it for a .pptx), then run
`pdftoppm -png -r 120` for a 720 x 405 pt page or
`pdftoppm -png -scale-to-x 1200 -scale-to-y -1` for any other page size; an
HTML deck takes a browser screenshot at 1200 x 675. Have a critic that did not
build the slide score them: a vision model from a different model family than
the builder where one is available, or `visual-design-eval`. Put this block in
the critic's instructions:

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

Then score each slide on the ten-point rubric, 1 for a pass and 0 for a fail:

1. The title is a claim, in at most two lines.
2. A three-second glance finds one focal point.
3. The body is evidence that proves the title, not bullets.
4. The word count is under the ceiling (60 executive, 30 pitch).
5. Every text role is at or above its floor, with nothing clipped or colliding.
6. Contrast passes for text and for chart series.
7. The chart is decluttered and its lie factor is between 0.95 and 1.05.
8. Colour is restrained: grey context and one focal accent.
9. At least 30% of the canvas is open, with safe margins and a clear footer.
10. The slide closes on a clear "so what".

A score of 9 or 10 ships. At 7 or 8, fix the failed items and render again.
At 6 or below, redesign the slide's structure. Fix everything the critic
flags and score the new render before telling the user the deck is done.
