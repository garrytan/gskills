---
name: phonetic-name-guard
version: 1.0.0
description: |
  Before creating a new person page, check the name against the people pages
  you already have, so a name a transcript misheard ("Eksample" for "Example",
  "Sampull" for "Sample") doesn't become a second page for the same person.
  A small local script compares sound-alike keys, spelling distance and first
  names, and exits 3 when an existing page is probably the same person.
triggers:
  - "check for a duplicate person page"
  - "is this the same person"
  - "before creating a person page"
  - "misheard name in the transcript"
  - "name spelled differently"
tools:
  - exec
  - read
  - search
mutating: false
proactive: event
---

# Phonetic name guard

Speech-to-text gets names wrong in predictable ways: it keeps the sound and
changes the spelling. A page made from the misheard spelling splits one person
across two pages, and every later note goes to the wrong one. Run this check
before creating any person page from a transcript, a meeting, a voice note or
anything else that came through speech recognition.

## Run the script, don't eyeball it

Two names that look different on screen can sound the same, and the script
catches what a glance misses.

```bash
gbrain search "<surname>" > /dev/null   # optional: see what the brain already holds
node skills/phonetic-name-guard/scripts/name-guard.mjs "Ann Eksample" --names people.txt
node skills/phonetic-name-guard/scripts/name-guard.mjs "Ann Eksample" --people-dir ~/brain/people --json
```

- `--names <file>`: one existing name per line (export them from your brain's
  people pages, for example with `gbrain search` or a listing of `people/`).
- `--people-dir <dir>`: a folder of Markdown person pages; the name is the
  frontmatter `title`, else the first heading, else the file name.
- `--json`: machine-readable output.

Exit codes:

| Exit | Meaning | What to do |
|---|---|---|
| 0 | no existing page sounds like this name | create the page |
| 3 | one or more pages probably name the same person | stop; read them and decide |
| 2 | usage error | fix the command |

## On exit 3

1. Open each matched page and compare what you know: company, role, where
   they came up, who they were with.
2. Same person: add the new notes to the existing page. Record the misheard
   spelling in an `aliases` field so the next search finds it, and fix the
   spelling in the transcript note you are filing.
3. Different person: create the new page, and add one line to both pages
   saying they are different people despite the similar name, so the next run
   doesn't ask again.
4. Can't tell: ask the user, naming both pages and the evidence for each.

## The other case: a misheard first name on an existing page

Sometimes the surname matches an existing page exactly and only the first name
is off ("Jordyn" for "Jordan"). Don't rename the page and don't make a new one.
Check whether the first names sound alike (the script reports this as
`first-name-sound-alike`); if they do and the context fits, it's the same
person and the transcript misheard.

## How it decides

For each existing name the script compares:

- the surnames' sound-alike keys (a Soundex variant tuned for surnames);
- the spelling distance between surnames, allowing swapped letters;
- the first names: equal, one a short form of the other ("Rob" and
  "Robert"), close in spelling, or sound-alike.

A match needs the surname to sound alike or be within two edits, and the first
names to agree (or one of them to be missing). It reports each match with the
reasons, strongest first. It never edits a page.

## Limits

- It knows sounds in English spelling; names from other languages can sound
  alike in ways it misses. When in doubt, search the brain for the surname.
- It cannot tell two different people with the same name apart. That takes
  context, which is your job on exit 3.

See [hardening.md](hardening.md).
