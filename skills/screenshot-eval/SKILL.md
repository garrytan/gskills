---
name: screenshot-eval
version: 1.0.0
description: |
  Before an image goes into a social post (a chart, infographic, diagram,
  data graphic or screenshot), score it the way a feed treats it: does it stop
  the scroll, can every label be read at phone size, does the key point land
  first, does it make sense without the caption, does it survive the feed's
  crop. Weighted score with hard caps for illegible, unsourced or cropped
  content, automatic rejects for low resolution or cut-off content, and three
  to five concrete fixes.
triggers:
  - "rate this chart before I post it"
  - "is this image ready to post"
  - "screenshot eval"
  - "will this graphic work on social"
  - "score this infographic"
tools:
  - exec
  - read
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

An image in a feed gets a thumbnail, a fraction of a second and no caption read
first. This skill judges an image on those terms before it is posted, and says
exactly what to change. For capturing a clean screenshot of a page, use
`web-screenshot`; for the typography of a whole document, `visual-design-eval`.

## Score it

```bash
node skills/screenshot-eval/scripts/score.mjs chart.png --goal "signups doubled after the price change" --caption "We cut the price. Here's what happened."
```

The script reads the file locally first (format, size in pixels and bytes,
aspect ratio), then the `vision` model in your roster scores eight dimensions
and answers five yes-or-no checks. It needs the API key for that model's
provider, and sends the image to it: one paid call per image. When the user
asked for the score, that is the go-ahead; when you run it unasked before
posting your own image, ask once before the first paid call, or score it
yourself as below.

If the image is private (an unreleased chart, a signed-in dashboard, anyone's
personal data), ask before sending it, or score it yourself: look at the image,
write your scores in the same JSON shape and pass `--scores mine.json`. The
arithmetic, caps and gates are the same either way.

```json
{ "scores": { "stops_the_scroll": 7, "readability": 8, "hierarchy": 7, "stands_alone": 6,
              "color_contrast": 8, "density": 7, "framing": 8, "visual_vs_text": 7 },
  "checks": { "has_data_claim": true, "source_visible": false, "key_content_survives_crop": true,
              "smallest_label_readable_at_preview": true, "content_cut_off": false },
  "fixes": ["Add a source line at the bottom: data origin and date, 12 px, grey"] }
```

All eight scores and all five checks (true or false) are required, from the
model or from you; a missing one is an error, never a pass. An image that fails
the local file checks (under 1,000 px wide, for example) is rejected before any
model call: fix the file first.

## How it scores

| Dimension | Weight | The question |
|---|---|---|
| stops_the_scroll | 20% | Would an interested person stop for it in a small thumbnail? |
| readability | 15% | Can every label and number be read on a phone, with no compression on text? |
| hierarchy | 15% | Does the key point land first, with a clear reading order? |
| stands_alone | 15% | Would a stranger get what, why and the takeaway without the post text? |
| color_contrast | 10% | High text contrast, colour that means something, colour-blind safe? |
| density | 10% | Rewards a closer look, still reads at a glance? |
| framing | 10% | Critical content inside the central 80%, balanced? |
| visual_vs_text | 5% | Does the graphic tell the story, or is it text with decoration? |

**Caps** (the overall can't exceed them): readability under 6, or not standing
alone, caps at 6; a data claim with no visible source caps at 6; key content
lost in the feed crop caps at 5; a label unreadable at preview size caps at 4.

**Automatic rejects:** narrower than 1000 px, content cut off mid-element, or a
key label unreadable at preview size. Fix these before anything else.

**Verdict:** 9 or more, ship it; 7 to 8, post after the top one or two fixes;
5 to 6, fix the top three and score again; 3 to 4, major rework; under 3,
start over. Exit 0 for 7 and up with no reject, 3 otherwise, 1 when it could
not score.

## Fixes that usually work

| Problem | Change |
|---|---|
| blurry or small labels | re-export at 2x, at least 16 to 18 px text at the final size, PNG for anything with text |
| low contrast | darken text, or put a solid band behind text on busy areas |
| key content near the edge | recompose with everything critical in the central 80%, add padding |
| no source | a bottom line with the data origin and date range |
| too dense | group the long tail as "other", or split into two or three images |
| too sparse | add the comparison, the trend or the baseline that makes it interesting |
| no hook | make the key number about three times body size, one accent colour on the one thing that matters |
| red and green only | add labels, shapes or patterns so it reads without colour |
| wrong shape | 1200x675 (16:9), 1200x1200 (square) or 1080x1350 (4:5 portrait) |

## After scoring

Apply the top fixes, export again and score the new file. Give the user the
score, the verdict, any caps or rejects and the fixes. Posting is the user's
call: never post the image yourself without their yes.

## Hardening notes

- **Fail-closed scoring contract:** `node <this skill's folder>/scripts/score.mjs <image.png|jpg|webp> [--goal <text>] [--caption <text>] [--model <role-or-id>] [--scores <file.json | ->]` rejects blank `--scores` paths and invalid flags, validates truncated image headers, requires concrete non-empty fixes whenever `overall < 9` without reject gates, and omits `--caption` on pass 1 for a blind standalone check.
- **Privacy before upload:** Inspect screenshots for secrets, tokens, private messages, or PII before sending images to external vision APIs, and never post externally without explicit approval.
