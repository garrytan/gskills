---
name: brain-plan
version: 1.0.0
description: |
  Write a feature spec in nine fixed sections (summary, problem, prior art,
  design, phases, tests, rollout, open questions, references) that a coding
  agent can paste in as a pull request brief.
triggers:
  - "brain plan"
  - "pasteable plan"
  - "spec for claude code"
  - "feature spec"
  - "implementation phases"
mutating: true
writes_pages: true
writes_to:
  - projects/
proactive: on-request
---

# Brain plan: a feature spec a coding agent can run with

A good plan page is self-contained: paste it into a coding agent with the repository open and it can start the pull request without asking what you meant. This skill writes that page into the user's notes, so plans live next to the meetings, decisions and research that led to them.

## Where it goes

`$BRAIN_DIR/projects/<project>/plans/<slug>.md`, or `projects/<slug>.md` for a one-off. Look for an existing plan on the same feature first (`gbrain search`); update it, or list it in `supersedes`.

## Before writing

- Read the target repository: its README, its agent instructions file (`CLAUDE.md`, `AGENTS.md`), the files the feature touches, and its test layout. Every file path in the plan must exist, or be marked as new.
- Pull the context from the notes: `gbrain query "<feature>"` for related meetings, decisions and earlier plans. Link them.

## The template (every section, in this order)

```yaml
---
type: project
title: "<plain title>"
status: planned        # planned | in-progress | shipped | abandoned
priority: P1           # P0 | P1 | P2
created: YYYY-MM-DD
updated: YYYY-MM-DD
repo: <owner>/<repo>
branch: <suggested-branch-name>
supersedes: []
tags: []
---
```

1. **Summary** (five sentences at most): what it does, why it matters, what the user sees. Someone who reads only this knows the feature.
2. **Problem:** a concrete failing case (commands, output, inputs), the root cause with links to the source files, and who is affected and how often.
3. **Prior art** (if any): for each existing solution, a link, what it does, what we take from it and what we leave out, and why.
4. **Design:** data model changes (full SQL or types), new files with their purpose, changed files with what changes, new commands, flags and settings with defaults. Use code blocks; a coding agent needs exact types.
5. **Phases:** separately shippable pull requests, each with scope, files touched, what must pass before merge, and how to roll it back without losing data.
6. **Tests:** specific inputs and expected outputs, the numbers to measure, the acceptance bar, and what must not get worse. Follow the repository's existing test patterns.
7. **Rollout:** migrations (idempotent), backfills with a cost and time estimate, the switch that turns it off, and the rollback steps.
8. **Open questions:** numbered; each with the options and a recommendation.
9. **References:** source files, docs, papers, related notes.

## Quality bar

- No placeholder text left in the page. A section that does not apply says so in one line.
- Every claim about the code points at a file (and a line when it matters).
- MECE: each section covers one concern; nothing said twice.
- Write for a smart developer who has never seen the project.

## Finish

Saving to the brain can cost money. GBrain's fact extraction is on by default: when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you set up), each page you write or change can start a paid model call that reads the new text. `gbrain config set facts.extraction_enabled false` turns it off for the whole brain. So before the first save in a session, tell the user that and ask once; after a yes, save without asking again. A yes that starts a routine (a scheduled job or a standing request) covers that routine's saves. Otherwise, when nobody is there to answer, don't save: list what you would have saved in your report. To add to a page that already exists, append to it (`append_page`) instead of replacing it, unless this skill says otherwise.

Commit the page through GBrain's usual path and give the user its link. If they want a PDF, use the `brain-pdf` skill (it needs gstack's PDF renderer installed). Opening the pull request is a separate step the user starts.

## Hardening notes

- **Safe saving and verification:** Verify the target destination resolves inside the real brain directory before writing, refuse overwriting an existing plan without explicit confirmation, and run `gbrain sync --no-pull --no-embed` (or report the exact command when GBrain is offline) after saving.
- **Template completeness:** Confirm all required sections appear in order with concrete, testable acceptance criteria and explicit non-goals before presenting the plan as ready.
