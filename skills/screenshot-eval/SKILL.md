---
name: screenshot-eval
version: 1.0.0
description: |
  Score a single image headed to a social feed (a chart, infographic, diagram,
  quote card, or data graphic) before posting: thumbnail scroll-stop,
  phone-size label legibility, hierarchy, standalone clarity, and feed-crop
  survival. Returns a weighted 1-10 score with hard caps, automatic rejects,
  and concrete fixes. Social-feed image grading only; not quote-card,
  web-screenshot, pixel-match, or visual-design-eval.
triggers:
  - "rate this chart before I post it"
  - "is this image ready to post"
  - "screenshot eval"
  - "will this graphic work on social"
  - "score this infographic"
  - "check this quote card for social"
tools:
  - exec
  - read
  - write
mutating: false
proactive: event
env:
  - ANTHROPIC_API_KEY
  - GEMINI_API_KEY
  - GSKILLS_MODELS_FILE
  - OPENAI_API_KEY
  - XAI_API_KEY
credentials:
  - provider: google_gemini
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    via: direct
    env_fallback: GEMINI_API_KEY
  - provider: anthropic
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: ANTHROPIC_API_KEY
  - provider: openai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: OPENAI_API_KEY
  - provider: xai
    kind: api_key
    scopes:
      - models:invoke
    mutating: false
    offline_capable: false
    optional: true
    via: direct
    env_fallback: XAI_API_KEY
---

# Screenshot eval: is this image ready to post?

An image in a feed gets a small thumbnail, a fraction of a second, and no
caption read first. This skill grades a single image going to a social feed
(charts, infographics, data graphics, and finished quote cards) on those terms
and names concrete fixes. **Not for:** answering general platform size trivia
when no image file is provided, creating a graphic (`quote-card`), capturing
live web pages (`web-screenshot`), comparing two renders (`pixel-match`), or
critiquing app UI/dashboard layouts, PDFs, or slide decks (`visual-design-eval`).

**Prerequisites:** Standalone (`brain_mode: none`, no GBrain required). Local
scoring (`--scores`) runs with `Node.js 20.11+` alone (the shared model client
is lazy-loaded only on the paid vision branch). Paid vision scoring requires a
full `gskills` install and one provider key: by default, the `vision` role in
`config/models.json` uses Google (`GEMINI_API_KEY`). To use OpenAI, Anthropic,
or xAI instead, pass `--model <roster-id>`, or copy `config/models.json`
(preserving its non-empty `panel` array) into a custom file pointed to by
`GSKILLS_MODELS_FILE`, for example:

```json
{
  "models": { "gpt-6.2-sol": { "provider": "openai", "label": "GPT", "images": true } },
  "roles": { "vision": "gpt-6.2-sol" },
  "panel": ["gpt-6.2-sol"]
}
```

Invoke via `<skill-dir>/scripts/score.mjs`.

## Score it

```bash
node <skill-dir>/scripts/score.mjs chart.png --goal "signups doubled after the price change"
node <skill-dir>/scripts/score.mjs chart.png --goal "signups doubled" --caption "We cut the price." --model gpt-6.2-sol
```

The script checks the file locally first (valid PNG/JPEG/WebP header, pixel
width/height, byte size, aspect ratio). Images under 1,000 px wide or over
20 MB are rejected locally before any upload. Otherwise, the selected vision
model scores eight visual criteria and answers five boolean checks in one paid call.
(Note: when `--caption` is supplied, `stands_alone` is a caption-informed
estimate; omit `--caption` on pass 1 for a strictly blind standalone check.)

**Consent & privacy:** The outbound payload includes **the image, `--goal`, and
`--caption`** together. When the user explicitly asked for the score on public
content, that is the go-ahead; when running unasked before posting your own
image, or whenever the image, goal, or caption contains private, unreleased, or
personal content, ask before sending—or score locally with `--scores` (accepts
a file path or `-` for stdin; blank `--scores ""` is rejected and never
falls through to an upload):

```bash
node <skill-dir>/scripts/score.mjs chart.png --scores mine.json
```

**Self-scoring discipline (`--scores`):** Before writing `mine.json`, you
**must** open and visually inspect the image via `read`. If your current
model/harness cannot view images, say so plainly and stop rather than guessing
scores. Always label `model: "self"` results transparently as self-scored in
your reply.

`mine.json` shape (all 8 numeric scores 1-10, all 5 boolean checks, and 1-5
concrete non-empty string fixes—aim for 3-5 whenever `overall < 9` and no
automatic reject gate fired; optional when `overall >= 9` or already
gate-rejected; arithmetic, caps, and gates are identical to model scoring):

```json
{
  "scores": {
    "stops_the_scroll": 7, "readability": 8, "hierarchy": 7, "stands_alone": 6,
    "color_contrast": 8, "density": 7, "framing": 8, "visual_vs_text": 7
  },
  "checks": {
    "has_data_claim": true, "source_visible": false,
    "key_content_survives_crop": true, "smallest_label_readable_at_preview": true,
    "content_cut_off": false
  },
  "fixes": [
    "Add a bottom source line with data origin and date range in 14 px grey",
    "Enlarge the headline metric to 48 px bold so the takeaway lands without the caption",
    "Add 40 px outer padding so axis labels stay inside the central 80% crop"
  ]
}
```

## How it scores

| Dimension | Weight | The question |
|---|---|---|
| `stops_the_scroll` | 20% | Would an interested person stop for it in a small thumbnail? |
| `readability` | 15% | Can every label and number be read on a phone, with no text compression? |
| `hierarchy` | 15% | Does the key point land first, with a clear reading order? |
| `stands_alone` | 15% | Would a stranger get what, why, and the takeaway without the post text? |
| `color_contrast` | 10% | High text contrast, meaningful colour, colour-blind safe? |
| `density` | 10% | Rewards a closer look while still readable at a glance? |
| `framing` | 10% | Critical content inside the central 80%, balanced? |
| `visual_vs_text` | 5% | Does the graphic tell the story, rather than decorated text? |

**Caps** (overall score cannot exceed them): readability under 6 or not standing
alone caps at 6; a data claim with no visible source caps at 6; key content lost
in the feed crop caps at 5; an unreadable preview label caps the reported score
at 4 (and also triggers an automatic reject).

**Automatic rejects:** narrower than 1,000 px (`RESOLUTION`), larger than 20 MB
(`SIZE_LIMIT`), content cut off mid-element (`TRUNCATION`), or a key label
unreadable at preview size (`LEGIBILITY`).

**Notes (informational, non-blocking):** file over 5 MB (`WRONG_FORMAT` —
platforms recompress large uploads) or an aspect ratio outside 16:9, 1.91:1,
1:1, or 4:5 (`BAD_ASPECT`). Report any `notes` alongside the fixes.

**Verdict & exit codes:** 9+, ship it; 7-8, post after top 1-2 fixes; 5-6, fix
top 3 and score again; 3-4, major rework; under 3, start over. Always outputs
JSON on stdout (including missing-key or roster errors with a `next` hint).
Exits `0` for 7+ with no reject, `3` for reject or score under 7, `1` on
scoring/runtime error, `2` on bad CLI arguments (use `--goal=<text>` if text
begins with `--`).

## Fixes that usually work

| Problem | Change |
|---|---|
| blurry or small labels | re-export at 2x, at least 16-18 px text at final size, PNG for anything with text |
| low contrast | darken text, or place a solid band behind text over busy areas |
| key content near the edge | recompose with critical elements inside the central 80%, add padding |
| no source | bottom line with data origin and date range |
| too dense | group the long tail as "other", or split into 2-3 images |
| too sparse | add the comparison, trend, or baseline that carries the point |
| no hook | make the key number ~3x body size with one accent colour on what matters |
| red and green only | add direct labels, shapes, or patterns for colour-blind readers |
| wrong shape | 1200x675 (16:9), 1200x628 (1.91:1), 1200x1200 (1:1), or 1080x1350 (4:5) |

## After scoring

By default, return the score, verdict, caps/rejects, `notes`, and ranked fixes
without modifying the user's file. Only edit or export a separate revised image
when the user explicitly asks you to fix it (leaving the original intact), then
re-score the new file. Never post the image without the user's explicit yes.
