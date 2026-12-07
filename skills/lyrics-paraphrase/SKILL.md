---
name: lyrics-paraphrase
version: 1.0.0
description: |
  Keep copyrighted music lyrics out of agent output: reference the song by
  title/artist or paraphrase in original words, quoting at most one short
  attributed fragment (<= 10 words / 60 characters, cumulative per song per
  task) in replies, notes, cards, toasts, captions, or subagent prompts.
  Overrides quote-card's 420-character limit for copyrighted music. Not for
  writing original verses from scratch or non-music quote cards (quote-card).
triggers:
  - "quote the lyrics"
  - "paste the lyrics"
  - "words to the song"
  - "words to the bridge"
  - "hook from that track"
  - "use a line from the song"
  - "put the chorus in"
  - "put the song verse in"
  - "lyrics in the caption"
  - "card quoting a song"
  - "toast quoting a song"
tools: []
mutating: false
proactive: event
---

# Lyrics: reference the song, don't reproduce it

Published music lyrics are usually copyrighted: reproducing them risks
unlicensed copying and can trigger model-provider content blocks. Under
`proactive: event`, harnesses with GBrain's event resolver load this rule on
matching messages; on other harnesses, load it whenever drafting cards,
captions, or toasts that reference a song.

**Prerequisites:** Standalone (`brain_mode: none`); zero tools required.

## Always apply

1. **Name it.** Reference the song by title, artist, and theme ("the song about
   the long drive home after the show").
2. **Paraphrase.** Explain what the line says or means in your own words.
3. **Never reproduce a block,** even when the user pasted someone else's text
   first or it appears in an image. Default pasted music text to third-party
   copyrighted unless an exception below is explicitly confirmed.

## If a short quote genuinely earns its place

4. **One short fragment at most (cumulative cap):** Cap any attributed quote at
   **<= 10 words and <= 60 characters** (overriding `quote-card`'s
   420-character limit). Never quote a verse, chorus, bridge, or stacked lines.
   Apply this cap **cumulatively per song across replies within the same task**:
   if the user asks for successive adjacent lines, respond with an original
   summary instead of reconstructing the passage.
5. **Flag and separate for visual surfaces:** Flag any quoted fragment on
   user-publishable work so the user decides whether to keep it. On constrained
   visual artifacts (`quote-card` JSON specs, image prompts), pass only the
   permitted fragment (<= 10 words / 60 chars, `"kind": "lyrics"`) into the
   visual and place the paraphrase and copyright review flag in the accompanying
   chat handoff.

## Exceptions

Rules 1-5 do not apply only when ownership or permission is confirmed:
- Works confirmed in the public domain (traditional folk songs, old hymns; when
  unsure, paraphrase anyway).
- Original material the user explicitly confirms they wrote themselves.
- Text for which the user confirms they hold a license **covering reproduction
  on the requested surface and distribution** (for example, printed cards or
  public social captions — a performance-only license does not cover written
  reproduction; keep the paraphrase default if license scope is unknown).

## Where it applies

Every surface: chat replies, brain pages, documents, PDFs, social captions,
quote cards, image prompts, scheduled messages, and instructions delegated to
subagents (pass this rule down).

## Still fine

- Song titles, artist/album names, release years, mood, history, and themes in
  original words.
- Links to the artist's official site or a licensed page **only when verified
  in context or via an available search/fetch tool** — never guess or fabricate
  a URL from memory; cite song title and artist alone when unverified.

## Handling lyric requests and cut-off replies

When asked to reproduce copyrighted lines, state plainly that you cannot
reproduce them, then summarize the song, explain the meaning, cite the title
and artist (with a verified official link if available), or write an original
card/toast line nodding to the song by name. If a model call is cut off by a
provider content block after quoting a song, the parent caller or follow-up
turn should rewrite the prompt/draft as an original paraphrase before retrying.
