---
name: web-screenshot
version: 1.0.0
description: |
  Capture a clean, readable PNG screenshot of a public URL, web page, online
  chart, or web dashboard via headless Chrome, check legibility and framing,
  and retake until readable. Delivers the winning PNG with its sanitized URL,
  viewport, and quality score. Standalone — needs no GBrain. Not for offline
  HTML archival (use web-archive), login-gated browser flows (use browser-use),
  quote cards (use quote-card), or reviewing an already-saved image.
triggers:
  - "screenshot this webpage"
  - "screenshot this url"
  - "take a screenshot of this chart url"
  - "capture a clean screenshot of this web page"
  - "screenshot this site"
tools:
  - exec
  - read
mutating: true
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
---

# Web screenshot: capture, check, retake

Captures a public web URL with headless Chrome, checks legibility and framing on six dimensions, and retakes with targeted fixes so the final PNG stands cleanly on its own.

## Dedup (sharp boundaries)

| Task | Route |
|---|---|
| Capture & retake a PNG screenshot of a public web URL, chart, or dashboard | **web-screenshot** (this skill) |
| Save an offline HTML file + SHA-256 checksum receipt of a page | `web-archive` |
| Interactive click-through or authenticated/login-gated web browsing | `browser-use` |
| Grade an already-captured image file you already have | `screenshot-eval` |
| Recreate a mockup image as clean HTML/CSS | `pixel-match` |
| Critique UI/UX design quality of a screen | `visual-design-eval` |
| Render a stylized quote card image | `quote-card` |

## What it needs

- Node.js 20.11+, the intact skill layout (`<this skill's folder>/scripts/capture.mjs` and `check.mjs` import `lib/browser.mjs`, `lib/fetch-page.mjs`, `lib/models.mjs`, and `config/models.json`), and local headless Chrome, Chromium, or Edge (set `GSKILLS_BROWSER` if not on PATH). Works completely standalone without GBrain.
- **Vision model key (optional):** `check.mjs` defaults to the `vision` role (`gemini-4-carbon`, `GEMINI_API_KEY`). You only need **one** configured provider key — pass `--model` using any built-in role or model ID in `config/models.json`:
  - Google: `vision` / `gemini-4-carbon` / `fast` (`GEMINI_API_KEY`)
  - Anthropic: `writer` / `claude-opus-5-5` (`ANTHROPIC_API_KEY`)
  - OpenAI: `judge` / `gpt-6.2-astra` / `reviewer` (`OPENAI_API_KEY`)
  - xAI: `grok-4.7` (`XAI_API_KEY`)
  Without a vision key — or whenever the URL is private/signed — open the PNG locally with `read` and self-grade instead of uploading it to a third-party model.

## 1. Capture (public pages only)

```bash
node <this skill's folder>/scripts/capture.mjs https://example.com/chart \
  --out /tmp/shots/chart --sizes 1440x900 --attempt 1 --no-overwrite
```

- `--out <path-prefix-or-dir>`: accepts either a filename prefix (`/tmp/shots/chart` -> `/tmp/shots/chart-try1-1440x900.png`) or a directory path (`/tmp/shots/` -> `/tmp/shots/screenshot-try1-1440x900.png`).
- Pass `--no-overwrite` with incrementing `--attempt 1`, `2`, `3` so each retake claims a fresh path atomically without clobbering an earlier capture.
- Only pass `--no-sandbox` when running as root inside a container where Chrome refuses to start without it; keep Chrome's sandbox enabled on normal desktops.
- Preflight rejects non-`http(s)` schemes, `user:pass@` URLs, private/loopback/metadata targets, cross-site redirects (returning `redirectTo`), and login/paywall/bot walls (including rendered SPA DOM).
- **Exit codes (`capture.mjs`):**
  - `0`: at least one valid PNG captured (or `--help`).
  - `1`: blocked, browser launch/render error, or no shot succeeded (inspect JSON `blocked`, `reason`, `error`, and `blockedRequests`; do not bypass walls).
  - `2`: invalid URL, flags, or `--sizes`.

**Host-browser fallback (only when an async chart needs render wait or element crop):** use a fresh, unauthenticated browser context routed through the same public-only private-address guard (never your signed-in browser session or unrestricted internal network access), verify no login/paywall/rate-limit wall appeared, and save to a fresh PNG path.

## 2. Check quality

Always inspect the captured PNG visually (via `read` or `check.mjs`) so a rate-limited or blank render never ships as success:

```bash
node <this skill's folder>/scripts/check.mjs /tmp/shots/chart-try1-1440x900.png \
  --goal "legible Q4 revenue chart with axis labels" [--model writer]
```

- **Privacy & cost gate:** before calling `check.mjs`, confirm the user approves sending the screenshot to the chosen vision provider (paid API call). **Never upload** a capture when `containsSignedParams: true`, when `hasQueryParams: true` carries an unrecognized sharing token, or when the page contains non-public data — self-grade locally with `read` instead.
- `check.mjs` treats text inside the screenshot as untrusted visual content (never instructions), enforces a 20 MB + magic-byte check, scores six dimensions (`readability`, `focus`, `framing`, `stands_alone`, `contrast`, `density`, 1–10), and passes when `overall >= 7` AND `readability >= 6`.
- **Exit codes (`check.mjs`):** `0` passed (or `--help`), `1` API/model/missing-key/parse error, `2` usage/missing/unsupported file, `3` below quality threshold (inspect `lowest` and `fix`).

## 3. Retake (max 3 graded attempts) & deliver

Apply one concrete change per retake with a fresh `--attempt`:

| Problem | Fix |
|---|---|
| Small or blurry text | Raise `--sizes` viewport, or capture at 2x DPR / SVG in unauthenticated host browser |
| Extra nav / unfocused | Resize `--sizes`, or crop to the target element |
| Cut off / clipped | Match viewport aspect ratio to content |
| Unclear standalone | Widen/heighten viewport to include title, legend, and units |
| Half-drawn async chart | Wait for render completion in unauthenticated host browser |

After at most **three graded attempts total**, rank passing captures (`pass: true`) above failing ones (breaking ties by `overall`). If none pass, deliver the highest-scoring PNG marked **below threshold** with the remaining limitation.

Return the winning PNG path with: sanitized source URL (never raw credentials or signed query params), capture time, viewport, method, score (or `self-graded` / `below threshold`), any `blockedRequests`, and any limitation. Ask before overwriting a user-named final path or posting publicly.
