---
name: media-enrichment
version: 1.0.0
description: |
  Turn a transcript, podcast, talk, video or long article the user has into a
  brain page worth rereading: the lines worth quoting, word for word, the
  claims that surprise, where it agrees or disagrees with what the user already
  thinks, and the people and companies worth knowing, each linked both ways.
  A local check confirms every quote appears verbatim in the source and every
  link has its backlink.
triggers:
  - "make a page for this podcast"
  - "enrich this transcript"
  - "pull the best quotes from this talk"
  - "what's worth remembering from this video"
  - "write up this interview for the brain"
tools:
  - exec
  - read
  - write
  - search
  - get_page
mutating: true
writes_pages: true
writes_to:
  - media/
  - people/
  - companies/
proactive: on-request
---

# Media enrichment

Most summaries say what something is "about" and nothing else. A page from
this skill should make the source worth watching, or make watching it
unnecessary. Use it for spoken or long-form media: transcripts, podcasts,
talks, videos, interviews and long essays. For a news article or blog post
GBrain's `article-enrichment` is the lighter tool.

Work from the full text the user has: a transcript (from `transcribe`), a
saved article, notes. If a page can't be read (a paywall, a login, a blocked
site), say so and ask the user for the text; don't go around it.

For a meeting transcript rather than public media, file it as a meeting page
(`type: meeting`, `subtype: transcript`, and `attendees:` as a YAML list of
wikilinks such as `- "[[people/alice-example]]"`) via `meeting-ingestion` so
GBrain records `attended` edges.

## The page

```markdown
---
title: "<a headline that says what's interesting, not what it is>"
type: media
subtype: <video | article | essay | blog | book | podcast>
source: "<where it came from>"
date: <when it was published or recorded>
---

# <headline>

## Summary
Two or three sentences: the one thing worth remembering. If it's ordinary,
say so.

## Quotable lines
- "<exact words>" (Speaker, [12:40])

## Key ideas
- <an actual claim, in a sentence, not a topic label>

## Surprising or counter-intuitive
- <the data point, admission or claim most people would miss>

## Where this agrees with you
## Where this disagrees or goes further

## People worth knowing
- [[people/<name>]]: <what they said or did here that makes them worth a page>

## Companies worth tracking
- [[companies/<name>]]: <why, from this source>

## See also
- [[<related page>]]
```

## Rules for each part

- **Quotes are verbatim.** Copy them from the source, with the speaker and a
  timestamp or paragraph. A quote you reworded is not a quote: make it a key
  idea instead. Pick lines only this speaker would say, not slogans anyone
  could.
- **Key ideas are claims.** Bad: "discussed testing". Good: "argued the tests
  are the spec: if they capture intent and pass, the code is a detail".
- **Agree and disagree come from the user's own words.** Read the user's
  profile or their own notes in the brain first (`gbrain search` for their
  stated positions). Name the page or note each point connects to. If the
  brain has nothing on the topic, leave both sections out rather than guess.
- **Say when the source is wrong or thin.** Disagreement and weakness are
  useful; flattery isn't.
- **People and companies need context** that this source supplies. "CEO of a
  big company" is not context; what they said here is. Before making a page
  for a person, run `phonetic-name-guard` on the name, because transcripts
  mishear names.

## Check before filing

```bash
node skills/media-enrichment/scripts/check-page.mjs media/<page>.md --source transcript.md --brain-dir ~/brain
```

- `--source`: every line under "Quotable lines" must appear word for word in
  the source (spacing, curly quotes and dashes don't count; `...` may skip
  words in order). A non-verbatim quote fails the check.
- `--brain-dir`: for a brain kept as Markdown files, every `[[link]]` must
  point at an existing page, and that page must link back. Add a dated
  timeline line to each target that lacks one ("<date>: mentioned in
  [[media/<page>]]: <why>").

Exit 0 means file it; exit 3 means fix what the report lists first. On a brain
without local files, make the same checks with `gbrain get` on each linked
page.

Saving to the brain can cost money. GBrain's fact extraction is on by default:
when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you
set up), each page you write or change can start a paid model call that reads
the new text. `gbrain config set facts.extraction_enabled false` turns it off
for the whole brain. So before the first save in a session, tell the user that
and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a
page that already exists, append to it (`append_page`) instead of replacing
it, unless this skill says otherwise.

## Model

Use the strongest long-context model you have for the reading. Weaker models
paraphrase quotes and present them as exact, which the quote check will catch
but costs a rerun.

## Hardening notes

- **Boundaries & consent:** Enriches saved podcast/video/talk transcripts into durable GBrain pages with verbatim timestamped quotes. Use `article-enrichment` / `blog-ingest` for written articles, `voice-note-ingest` for personal voice memos, and answer directly for quick chat-only quote pulls without saving. Ask before overwriting existing brain pages or running paid external lookups.
- **Script hardening (`scripts/check-page.mjs`):** Handles multi-cue transcript timestamps accurately, rejects empty or unattributed quotes, validates `--` speaker attribution syntax cleanly, refuses unsafe/non-local paths, and exits non-zero on validation failures.

## Remote GBrain (`connect` mode)

- **Remote-ready steps:** `scripts/check-page.mjs` validates local draft files without calling `gbrain`, and linked-page verification plus filing work remotely via the configured thin-client launcher (`get`, `search`, `edit_page`, `put_page`, `add_link`).
- **Host-only boundary:** Host-side bulk ingest or `gbrain sync` operations require a local GBrain host engine; if refused with `requires_local_engine`, hand the printed command to the host admin instead of reading `~/.gbrain`.
- **Write discipline:** Resolve linked pages through the bound `gbrain` launcher (never hardcoding `~/.gbrain`), pass absolute paths for any CLI file arguments, and verify quotes before saving.
