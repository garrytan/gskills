---
name: quote-card
version: 1.0.0
description: "Make a clean, shareable image of an exact quote: a sentence from a ruling, a report, a post, a book or a talk, set in real type with the words that matter highlighted, and the speaker and source printed on the card. The text is the user's exact quote, never redrawn by an image model, so it cannot drift by a word."
triggers:
  - "quote card"
  - "make a quote card"
  - "turn this quote into an image"
  - "make an image of this quote"
  - "card for this quote"
tools:
  - exec
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
hardening_docs:
  - hardening.md
failure_modes:
  - id: verbatim-quote-card
    invariant: "Render exact verbatim quote in HTML fonts; never redraw text"
    signals:
      - "quote card"
      - "exact quote"
      - "quote image"
      - "speaker"
      - "highlight"
      - "shareable image"
anti_triggers:
  - "insurance quote"
  - "price quote"
  - "shipping quote"
  - "credit card"
  - "gift card"
  - "business card"
---

# Quote card: an exact quote as an image

A quote card puts someone's own words in front of a reader. Its whole value is
that the words are exactly right, so the card is built from text (HTML set in
real fonts) and photographed by a headless browser. Never use an image
generation model for a card with exact words: those models misspell and
paraphrase.

## 1. Get the exact words

Copy the quote from the primary source (the ruling, the post, the transcript),
not from a summary or another model's output. Keep its spelling and
punctuation. If you shorten it, mark the cut with "…" and never join sentences
that were apart in a way that changes the meaning. Note the speaker, the
source title, date and link.

## 2. Describe the card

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

- `quote` is the verbatim text. `lead` is optional framing in your words; it
  is set apart in plain type, so readers can see what is quoted and what is
  not.
- `highlight` lists exact pieces of the quote to mark. A piece that is not in
  the quote stops the render. Highlight only quoted words, never your framing.
- `size`: `wide` (1200 by 675, for posts and slides) or `square` (1080 by
  1080).

## 3. Render

```bash
node skills/quote-card/scripts/card.mjs card.json quote.png
```

It checks the spec (quote up to 420 characters, lead 160, attribution 120,
source 160; every highlight an exact, non-empty piece of the quote), escapes
the text, sizes the type, renders the card once to confirm nothing overflows
(a quote that does not fit stops with a request to shorten it rather than
producing a clipped card), prints the attribution and the source, and
screenshots it with your local Chrome, Chromium or Edge
(set `GSKILLS_BROWSER` if it is not on your PATH). It writes the HTML beside the
PNG so you can tweak the style. A re-render replaces the PNG and the HTML only once
the new screenshot worked, so a failed one leaves the old card and its page, and it refuses to
write over an `.html` file it didn't make; pick another output name then.

## 4. Check before you hand it over

Open the image and compare the words with the source, one by one. Confirm the
highlight covers only quoted words and the attribution is right. A card is a
publishing act: posting or sending it is the user's decision, so give them the
file and the source link and let them choose.

See [hardening.md](hardening.md).
