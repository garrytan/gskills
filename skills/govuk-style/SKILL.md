---
name: govuk-style
version: 1.0.0
description: |
  Rewrite or score a report, briefing, memo, status update or documentation
  against the GOV.UK style guide: the conclusion first, active voice, common
  words, lower-case headings, no bold or italics and no Latin abbreviations.
  Keeps every fact and nuance. A check script flags wordy passages, jargon
  and formatting problems by line.
triggers:
  - "govuk style"
  - "gov.uk style guide"
  - "govuk rewrite of this report"
  - "briefing readability score"
  - "score this write-up against gov.uk"
  - "clean up this memo for clarity"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
---

# Plain English in the GOV.UK style

Text a reader skims to make a decision should be understood on the first read.
The GOV.UK style guide is a widely used public guide for that: it was built
for millions of readers in a hurry, and specialists read plain text faster
too. Plain does not mean simple. Keep every number, caveat and
qualification; take out only what slows the reader down.

Use it for reports, research write-ups, briefings, memos, status updates and
documentation. Do not use it on writing that is meant to have a voice (an
essay, a post, a speech, a joke): those rules strip out personality on
purpose. When the user asks for a document and doesn't name a style, offer
this one.

## 1. Fix the structure first

Most of the gain is here, before any sentence is touched.

- Start from what the reader needs to decide or do, not from what you found
  interesting.
- Put the most important thing first, at every level: the document opens with
  the conclusion, each section with its main point, each paragraph with its
  topic sentence.
- One topic per paragraph and one idea per sentence. A sentence with "and" in
  the middle of two ideas is two sentences.
- Replace vague phrases with the specific number, name or date.
- Delete repeated points and anything that adds no meaning.

## 2. Then the sentences

- Active voice with a named actor: "the team checked the figures", not "the
  figures were checked".
- Aim for 15 to 20 words a sentence and stay under 25.
- Use everyday words. Prefer "use" to utilise or leverage, "help" to
  facilitate, "about" to "in relation to", "so" to "in order to", "start" to
  commence, "enough" to sufficient. Never use "impact" as a verb.
- Drop buzzwords and stacked metaphors: drive, unlock, deep dive, robust,
  key (as an adjective), going forward, ecosystem, landscape.
- Address the reader as "you" and the organisation as "we". Use "they" for a
  person whose gender you don't know.

## 3. Then the formatting

- No bold or italics for emphasis; let the words and the order carry it.
  Bold is fine only for the literal name of a button or menu item.
- Sentence case for titles, headings and table headers.
- Headings that say what the section is about, front-loaded, under about 65
  characters, with no full stop.
- Bulleted lists open with a lead-in line that ends in a colon. Each bullet
  holds one idea and starts in lower case unless it is a full sentence.
- Number a list only when the order matters, and write each step as a full
  sentence.
- Link text says where the link goes. Never "click here" or "read more".
- Write "for example", "that is" and "and so on" instead of the Latin
  abbreviations, and "and" instead of an ampersand.
- Numbers: write "one" as a word and use numerals from 2 up, "10 to 20" for a
  range, "50%" with the numeral, dates as "4 June 2026".
- No exclamation marks, no capitals for emphasis and no FAQ sections.

Code, data tables and direct quotations keep their own conventions. Markdown
headings and lists are structure, not emphasis, so they stay.

## 4. Run the check

The script flags the mechanical problems by line so you can fix them before
reading for sense:

```bash
node skills/govuk-style/scripts/plain-check.mjs report.md
node skills/govuk-style/scripts/plain-check.mjs report.md --json
node skills/govuk-style/scripts/plain-check.mjs report.md --strict --json
```

It reports sentences over 25 words, likely passive voice, words from the
plain-words list with their replacements, Latin abbreviations, ampersands,
bold or italic emphasis, title-case headings, "click here" links and
exclamation marks. It skips code blocks, tables and quoted lines. It only
nominates: a passive sentence can be right when the actor doesn't matter,
and a long sentence can be a list waiting to happen. Read each flag and
decide.

For extra checks use `--strict` (alias `--checks=all`) or choose a subset with
`--checks=cliche,filler,hedge,cadence`. These flag stock phrases, empty openers,
stacked qualifiers and runs of similar sentence lengths in one paragraph.
`--disable <rule-id>` skips a flag kind, for example `--disable passive`. Repeat
it to skip more. `--config <json>` takes a file or an inline object such as
`'{"checks":["cadence"],"cadenceWindow":3,"cadenceSpread":1,"disable":[]}'`.
The defaults shown for window (2–100 sentences) and spread (maximum difference
in word counts, at least 0) apply when cadence is on. Command-line checks replace
the configured list; disables combine and win. These options add `effective_config`
to `--json`. The script never edits files. It skips `>` lines, but may flag
inline quotations. Leave quoted words intact.

## 5. Score mode

When the user asks how clear a document is, score it from 0 to 10 on each of
these and quote the line behind any score under 8:

1. The conclusion comes first in the document and in each section.
2. One idea per sentence.
3. Active voice with a named actor.
4. Everyday words, no jargon or buzzwords.
5. Sentence length.
6. No emphasis formatting.
7. Sentence case and clean lists.
8. Specific numbers, names and dates instead of abstractions.
9. Words that could still be cut.
10. A non-specialist could follow it in one read.

Items 1 and 10 are floors: fail either and the document fails whatever the
total, because a buried conclusion or a text that needs two reads defeats
the purpose. Return the scorecard, the two floor verdicts, the total and the
single rewrite that would help most. Then offer to rewrite the whole text.

## 6. Rewrite mode

Write the rewrite to a new file next to the original, keeping every fact,
number, caveat and link, and adding none.
Show the user a short list of what changed (structure moved, sentences
split, words replaced) rather than the full text twice. Run the check again
on the rewrite and fix what it flags.

Before: "It should be noted that, going forward, the team will seek to
leverage three robust tools in order to cut review time from two days to
one."

After: "We will use three tools to cut review time from two days to one."

## Source

The rules here follow the GOV.UK style guide and content design guidance
published by the Government Digital Service, written in our own words. The
guide is published under the Open Government Licence v3.0; see
THIRD_PARTY_NOTICES.md. Check a specific rule against the guide's A to Z
when it matters.

## Hardening notes

- **Frontmatter and CLI safety:** `node <this skill's folder>/scripts/plain-check.mjs <file.md> [--json] [--max-words N]` requires properly closed YAML frontmatter delimiters before stripping frontmatter and fails closed on unknown flags or invalid `--max-words` values.
- **Meaning preservation:** Keep legal, safety, and technical qualifiers accurate while simplifying syntax; return rewrites in chat by default and confirm before overwriting source files.
