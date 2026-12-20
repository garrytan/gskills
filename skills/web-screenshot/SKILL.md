---
name: web-screenshot
version: 1.0.0
description: "Capture a clean, readable headless-browser PNG screenshot of a live web URL (webpage, public dashboard, or online metrics page), grade legibility with a vision model, and retake up to three times until readable."
triggers:
  - "screenshot this web URL"
  - "screenshot this webpage or site"
  - "capture a clean PNG screenshot of this public dashboard URL"
  - "headless Chrome web screenshot of https URL"
  - "web screenshot"
tools:
  - exec
mutating: false
proactive: on-request
env:
  - ANTHROPIC_API_KEY
  - GEMINI_API_KEY
  - GSKILLS_BROWSER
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
failure_modes:
  - id: headless-url-capture
    invariant: "Capture readable headless PNG of a live URL and verify clarity"
    signals:
      - "screenshot"
      - "webpage"
      - "public dashboard"
      - "headless"
      - "capture"
      - "url"
anti_triggers:
  - "iphone screenshot"
  - "macos screenshot"
  - "screen recording"
  - "video screenshot"
  - "terminal screenshot"
---

# Web screenshot: capture, check, retake

A screenshot that will be shared has to be readable on its own. This skill
captures, has a vision model grade the capture, and retakes with a specific
fix until it passes or three tries are used.

For a full, checkable copy of a page use `web-archive`. For a highlighted
quote from an article use `quote-card`.

## 1. Look before you shoot

Decide what the image is for and which part of the page matters. Note the
page type, because it decides the fix when a capture fails:

- plain HTML or an article: a larger viewport is usually enough;
- SVG charts: export the SVG if the page offers it, it scales without blur;
- canvas or WebGL: check for the site's own export or download button first,
  because enlarging a canvas only enlarges its pixels;
- dashboards with hover panels: capture the overview, and describe what the
  hover state would show rather than faking it.

## 2. Capture

```bash
node skills/web-screenshot/scripts/capture.mjs https://example.com/chart --out shots/chart --sizes 1440x900,1920x1080
```

It first makes one plain request; if the page asks for a login, payment or a
human check it stops there. Otherwise it writes one PNG per viewport size with your local headless Chrome,
Chromium or Edge (set `GSKILLS_BROWSER` if it is not on your PATH). If your
agent has its own browser tool that can click, scroll, set device pixel ratio
or crop to an element, use it for the capture and keep the steps below.

## 3. Check

```bash
node skills/web-screenshot/scripts/check.mjs shots/chart-1920x1080.png --goal "the bar chart of monthly signups is readable"
```

The `vision` model in your roster (`config/models.json`, or your own file via
`GSKILLS_MODELS_FILE`) scores the image 1 to 10 on readability, focus,
framing, standing alone, contrast and density, and returns a pass (7 or more
overall) with the one fix most likely to help. It needs the API key for that
model's provider.

Grading sends the image to that provider and costs a small amount per check.
When the user asked for a checked screenshot of a public page, run it (at most
three checks per image). If the image shows anything private (a signed-in
dashboard, personal data, numbers not yet public), ask before sending it, or
grade it yourself by looking at it instead.

## 4. Retake, at most three times

Apply the fix the check names, one change at a time:

| Problem | Try |
|---|---|
| small or blurry text | a larger viewport; the site's export; the SVG |
| no clear subject | a viewport sized to the subject; crop out navigation |
| bad framing | match the viewport's shape to the content |
| unclear without context | capture the legend or title too |
| sparse or crowded | crop to the part with the information |

After three tries, deliver the best one and say what limited it.

## 5. Deliver

Give the image with: source URL, capture time, viewport, method, score and any
limitation. If the page asked for a login, payment or a human check, stop and
say so; capture only what anyone can see. Posting the image anywhere public is
the user's call: ask first.

## Hardening notes

- **Added flags:** `scripts/capture.mjs` and `scripts/check.mjs` support `--model`, `--attempt`, `--no-overwrite`, `--no-sandbox` (only when explicitly required by container environment), and `--help`.
- **SSRF and retake bounds:** Blocks private, loopback, and link-local URLs and credential-bearing URLs, enforces a maximum of three graded retake attempts, avoids overwriting existing captures when `--no-overwrite` is passed, and returns the sanitized URL, viewport, and legibility score.
