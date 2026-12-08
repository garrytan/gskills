---
name: eli5-compendium
version: 1.0.0
description: |
  Turn a hard source (a paper, a technical post, a lecture, a long thread)
  into a prerequisite ladder: trace each idea the central claim depends on
  back to basic intuition, then teach upward rung by rung, each with an
  analogy, the precise version and a check question with its worked
  solution, until the reader can follow and judge the original on their own.
triggers:
  - "eli5 this paper"
  - "prerequisite ladder"
  - "what do I need to know before reading this paper"
  - "build me up from the basics on this paper"
  - "teach me this paper step by step"
  - "eli5 compendium"
tools:
  - exec
  - read
  - write
  - web_fetch
mutating: true
proactive: on-request
---

# ELI5 compendium: a ladder up to one hard source

The goal: after reading, the user can read the original source themselves
and argue with it. This is not a summary. A summary says what the paper
says; the ladder gives the reader what they need to judge it.

## 1. Read the whole source, not the abstract

- Get the full text. For papers, prefer open sources: the publisher's open
  version, arXiv, bioRxiv or medRxiv, Europe PMC's full-text service for
  open-access articles, and Crossref (`https://api.crossref.org/works/<doi>`)
  to confirm every DOI you cite.
- If the full text sits behind a login, a paywall or a bot check, stop
  there. Tell the user what you could read (often the abstract) and ask them
  for a copy they have access to. Never work around the block.
- If a link the user gives carries a login (`user:password@`, or a token or
  key in its query string), don't fetch it, store it or repeat it: say only
  that the link contains a login, and ask for a clean link or a local copy.
  Store and cite only clean links.
- Look at the figures; they carry half the argument. For a thread or talk,
  read every part, not the first post.
- Read the introduction, the results, the discussion, the figure legends and
  the methods that define the key measurement. Take exact numbers from the
  text; never quote a number from memory.
- The same authors' previous paper is often the rung just below the new one.

## 2. Build the dependency graph backwards

1. Write the headline claim in one sentence. Paraphrase it, or quote only
   the few words that matter, with attribution.
2. For each term in it, ask what a smart non-specialist would need to know
   for that word to mean something. Each answer is a prerequisite.
3. Repeat until you reach everyday intuition (a crowd voting, a blender, a
   flip book). Usually 3 to 5 levels.
4. Add the method rungs: which measurement or analysis makes the claim
   possible, and which known trap it had to avoid (averaging away an effect,
   circular analysis, confounds, testing many things and keeping the hits).
   A reader who skips these can't judge the result.
5. Add the history rung: the earlier belief or puzzle the source answers.
   Without it there is no story.
6. Order the rungs so no rung uses a term taught later. Aim for 12 to 20
   rungs in 4 or 5 parts.

## 3. Each rung

In this order:

- **Simple version.** One concrete analogy in one to three sentences. Say
  where it breaks if that matters.
- **Real version.** The precise statement with the actual numbers, units and
  names. Don't water it down; match the reader's level.
- **Why it matters here.** One line connecting the rung to the source.
- **Check yourself.** One question whose answer shows the rung landed.
- **Answer.** Directly under the question, worked out in full: the
  arithmetic, the mechanism, and the link back to the source. Never a
  one-word key and never an answer list at the end.

## 4. Document shape

1. **The answer in five sentences** at the simplest level, then **the
   one-paragraph version** for an adult.
2. **The ladder at a glance:** numbered rung titles, one line each.
3. **The rungs.**
4. **The source, retold with the rungs:** a short walk through the actual
   result now that every word is defined.
5. **What it does not show:** caveats, sample size, model organism or
   setting, preprint status, untested assumptions, and the gap between how
   the result was announced (press release, post) and what the source itself
   claims. Keep what the authors claim apart from what you infer.
6. **Open questions** the field now has to answer.
7. **Reading path:** the primary sources in ladder order, each with a
   checked DOI or link and one line on what to read it for.

## 5. Rules

- Every number traces to the source. Mark inference as inference.
- No technical term before the rung that defines it. Before delivery, list
  every term with the rung that teaches it, and fix any that appear earlier.
- Recheck every worked answer before delivery: recompute numeric answers
  with a short script, and check conceptual ones against the source. If an
  answer contradicts something elsewhere in the document, fix both.
- Analogies are scaffolding, never evidence. Don't let one carry an argument.
- Use the user's own context (their field, a project in their notes) only
  where it is real and helps.

## 6. Save and deliver

- Look for an existing page first with `gbrain search` on the source's
  title. If the user already has a ladder for it, save the new one beside
  it with the date in the slug instead of overwriting.
- Save with `put_page` under `compendiums/eli5/<slug>`, with `type:
  analysis`, `subtype: compendium`, `format: eli5-ladder` and `source_url` in the frontmatter.
  An explanation of a public source needs no privacy label; if it draws on
  the user's private notes, mark it `visibility: private`. A missing label
  means private. Save only to the user's own brain; ask before sending the
  page to anyone or saving it somewhere shared.
- Saving to the brain can cost money. GBrain's fact extraction is on by
  default: when GBrain has a key for a chat model (Anthropic, OpenAI or a
  provider you set up), each page you write or change can start a paid model
  call that reads the new text. `gbrain config set facts.extraction_enabled
  false` turns it off for the whole brain. So before the first save in a
  session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have
  saved in your report. To add to a page that already exists, append to it
  (`append_page`) instead of replacing it, unless this skill says otherwise.
- In chat, give the five-sentence answer, the rung titles, the two or three
  sharpest caveats and a link to the page. Don't paste the whole document.

## Hardening notes

- **Source grounding and accuracy:** Copy exact numbers, dates, and measurements directly from verified sources rather than memory, preserve every load-bearing caveat, and label any unverified claim explicitly.
- **Write and privacy gates:** Preview the target page slug and visibility before saving any compendium page, never create a compendium page about a private individual, and redact credentials from examples.
