---
name: quote-card
version: 1.0.0
description: |
  Make a clean, shareable PNG image of an exact quote from a ruling, report,
  post, book, or talk, rendered in real HTML typography via headless browser so
  exact words never drift, with highlighted phrases, speaker attribution, and
  source host. Not for scoring an existing quote card graphic (screenshot-eval),
  capturing live web pages (web-screenshot), extracting text note cards
  (content-atom-extractor), or reproducing copyrighted verses/choruses
  (lyrics-paraphrase).
triggers:
  - "make a quote card"
  - "render a quote card"
  - "turn this quote into an image"
  - "make an image of this quote"
  - "card for this quote"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env:
  - GSKILLS_BROWSER
---

# Quote card: an exact quote as an image

Render exact words as real HTML typography photographed by a headless browser
(never an image-generation model, which misspells and paraphrases). **Not for:**
scoring or critiquing an existing quote card graphic (`screenshot-eval`),
capturing live web pages/charts (`web-screenshot`), extracting text quote cards
into notes (`content-atom-extractor`), or reproducing copyrighted verses/
choruses (`lyrics-paraphrase`).

**Prerequisites:** Standalone (`brain_mode: none`). Requires Node.js 20.11+
(or Bun), a full `gskills` install so `<skill-dir>/scripts/card.mjs` can load
the repository's shared `lib/` browser helper, and a headless Chromium-family
browser (auto-discovered on Linux `PATH` as Chrome/Chromium/Edge and on macOS
under `/Applications` for Google Chrome or Chromium; on macOS Edge, Windows,
or custom paths, set `GSKILLS_BROWSER` to the executable path). Resolve
`<skill-dir>/scripts/card.mjs` relative to this `SKILL.md`.

## 1. Get the exact words

Copy verbatim from the primary source (ruling, post, transcript — not a
summary). Preserve spelling and punctuation; mark cuts with "…" without
changing meaning. Record speaker, source title, date, and URL. **Music text
rights handoff:** apply `lyrics-paraphrase` first to confirm rights. For
third-party copyrighted music, allow at most one short attributed fragment
(<= 10 words / 60 chars, enforced in code with `"kind": "lyrics"`), and put
the paraphrase and copyright review flag in your accompanying chat reply. If
the user explicitly confirms original ownership, public-domain status, or a
reproduction license covering cards, render the approved text under the
standard 420-char layout cap.

## 2. Describe the card

Write a JSON spec file (e.g. `card.json`):

```json
{
  "lead": "On whether the rule applies to small firms, the court wrote:",
  "quote": "The statute draws no line by size, and neither will we.",
  "highlight": ["draws no line by size"],
  "attribution": "Example Appeals Court",
  "source": "Example v. Sample, decided 2026-01-12",
  "url": "https://example.com/opinions/123",
  "size": "wide"
}
```

- `quote` (required, <= 420 chars; <= 10 words and <= 60 chars when `kind: "lyrics"`): exact quoted words.
- `attribution` (required, <= 120 chars): who said or wrote it.
- `lead` (optional, <= 160 chars): framing in plain type outside the quotation marks.
- `source` (optional, <= 160 chars): work, ruling, or date label.
- `url` (optional, valid `http://` or `https://` address with a non-empty hostname): only its hostname is printed.
- `highlight` (optional): array of exact substrings from `quote` (highlights every occurrence and merges overlapping spans; non-matching pieces stop the render).
- `size` (optional): `wide` (1200x675, default) or `square` (1080x1080).
- `kind` (optional): `quote` (default) or `lyrics` (enforces the 10-word / 60-char cap).

## 3. Render

```bash
node <skill-dir>/scripts/card.mjs card.json quote.png
```

Optional flags: pass `--no-sandbox` only in root Linux containers where
Chromium's sandbox cannot start; pass `--overwrite` only after user approval to
replace an existing unrelated `.png` that has no companion card `.html`.

- **Validation, exit codes & output:** enforces field limits, URL parsing,
  `.png` output suffix, and overflow check before screenshotting. Returns JSON
  `{ ok, png, html }` (exit `0`) or `{ ok: false, error | problems }` (exit `1`);
  CLI usage errors print usage to stderr with exit `2`.
- **Overwrite safety:** creates missing parent folders, stamps companion
  `<out>.html` with a card provenance marker, replaces an earlier card pair
  atomically only after the new screenshot succeeds, and refuses to overwrite
  any foreign `.html` or unrelated `.png` (unless `--overwrite` is explicitly
  passed).

## 4. Check before handing over

Inspect the rendered PNG word-for-word against the primary source, verifying
highlights cover only quoted words and attribution is accurate. Hand the image
and source link to the user; never publish it yourself.
