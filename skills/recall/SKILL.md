---
name: recall
version: 1.0.0
description: |
  Find earlier work in past Claude Code and Codex sessions on this machine
  and in the brain, and answer with receipts: the session file and line, or
  the brain page, that shows it. Use it to continue a past job, repeat it
  with new inputs, list what was worked on in a window of days, or write a
  handoff or recap where every claim is labelled by how it is known.
triggers:
  - "what did we do last time"
  - "find that earlier session"
  - "pick up where we left off"
  - "do that again with new inputs"
  - "what did I work on this week"
  - "write a handoff for this session"
  - "recap this session with evidence"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - CLAUDE_CONFIG_DIR
  - CODEX_HOME
audience: owner
---

# Recall

Search tools return pointers. A pointer is not evidence until you open what
it points at. So search wide, then open the exact message or page yourself
before you cite it, and quote the pointer with the answer.

The idea of searching past sessions before starting again comes from the
recall and recap skills in
[Parcha-ai/parcha-skills](https://github.com/Parcha-ai/parcha-skills) (MIT
licence, Parcha Labs). The method, the text and the session search script here
are written fresh.

## 1. Decide what the user needs

- **Find or check** ("did we ever…", "how did we…"): search, open the hit,
  answer with the receipt.
- **Continue**: the last turns of that session plus the state of its files,
  branch or service now. Check the current state; don't assume the session's
  last word is still true.
- **Repeat**: the user's original prompts, word for word. Confirm new inputs
  (dates, scope, names) before running it again.
- **Make it reusable**: separate the recipe (commands, endpoints, order of
  steps) from the one-off data, then offer to turn it into a skill.
- **A window** ("what did I do this week"): every session in the window,
  unranked (section 3).

Ask only when the outcome really is unclear.

## 2. Search, in this order

The script reads the session files Claude Code and Codex keep on this
machine (`~/.claude/projects/` and `~/.codex/sessions/`, or
`$CLAUDE_CONFIG_DIR` and `$CODEX_HOME` when set). It only reads them, it
opens only files inside those folders, and it hides what looks like a key,
token, password, private key or a login inside a URL before it prints
anything. The hiding is pattern-based, so it can miss an unusual secret:
quote session text in a handoff only as far as the answer needs, and never
paste a whole tool output.

```bash
S=<this skill's folder>/scripts/sessions.mjs
node $S search "<identifier>" ["<second word>"] [--since 14d] [--role user] [--limit 20]
node $S show <session file> --line <n> [--before 5 --after 5]
node $S prompts <session file>
node $S list --since 7d
```

1. **Identifiers first.** A commit sha, file name, error text pasted exactly,
   an environment variable name, a ticket number, a URL. One identifier
   turns a fuzzy search into an exact one. Every word you pass must appear
   in the same message.
2. **The brain next.** Search the same subject with `gbrain search` and
   `gbrain query`, then open the page with `gbrain get`. Decisions often
   live on a page, not in a chat.
3. **Paraphrases miss.** If your search words are your own summary, swap
   them for words the user or the agent would actually have typed: names,
   tool names, numbers, the error. Then widen the window once.
4. **When search misses, read the likely session.** `list` the sessions in
   the window, pick the one that fits by project and time, and read it with
   `show` from the end backwards. Say the answer came from reading, not
   from a search hit.
5. **Nothing found is not proof it never happened.** After one retry, say
   what you searched (words, places, window) and that nothing turned up.

Judge each hit by why it matched. A hit on common words alone is weak, so
open it before you rely on it. Sessions from other machines are not here;
say so when the user may have worked elsewhere.

## 3. Everything in a window

For "what did I work on this week": `list --since 7d` (it shows the newest
20 by default and says so when there are more; raise `--limit` to get them
all). `--since` keeps sessions touched in the window, and `search` also
drops individual messages dated before it. Then for each session
read its prompts and its last turns. Pull out what was asked, what changed
(commits, files, pages), and what was left open. Check commits with
`git log --since` in the projects the sessions name. Report coverage, for
example "11 sessions found, 9 opened".

## 4. Handoffs and recaps: label every claim

Every claim in a handoff, recap or resume note carries one label:

- **seen**: a message or tool result in the session shows it (give the
  file and line).
- **said**: the agent said it happened and nothing independent confirms it.
- **checked now**: you just checked it (git, a file, an endpoint). This
  shows the state now, not that the session caused it, so write "the repo
  now has", not "I changed".
- **guess**: an inference, stated as one.

Tests are passed, failed, retried, only discussed, or can't be checked now.
A test someone proposed is not a test that ran.

Cover one session at a time. If two sessions could be "the one", show both
and ask; never pick the nearer one by time. List every open item, and keep
failed checks on the open list.

A summary that was cut short (after context compaction, say) is a gap, not a
source. Rebuild the missing part from the session file, say which part you
rebuilt, and never fill it with plausible text.

## 5. Save what will be asked again

When the answer is something the user has asked before or will need again,
offer to save it to the brain with the receipt as its source, and offer a
skill the third time the same job comes back. Saving to the brain can cost
money. GBrain's fact extraction is on by default: when GBrain has a key for a
chat model (Anthropic, OpenAI or a provider you set up), each page you write
or change can start a paid model call that reads the new text. `gbrain config
set facts.extraction_enabled false` turns it off for the whole brain. Say so
when you ask.

## Output

```
Answer: <one or two sentences>
Receipt: <session file>:<line> (<time>), or <brain page>
Searched: <words> in <claude-code, codex, brain> over <window>; <n> hits, <n> opened
Open items: <list, or none>
```

## Hardening notes

- **Added flags:** `scripts/sessions.mjs` supports `--dir <path>`, `--max-chars <n>`, `--root <path>`, `--include-default`, and `--help`.
- **Redaction and receipt discipline:** Masks secrets, tokens, PEM blocks, and credentials inside both session messages and tool-input payloads before printing, confines directory traversal inside `--root`, and labels every recalled claim with its session receipt.
