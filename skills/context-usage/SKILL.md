---
name: context-usage
version: 1.1.0
description: "Measured token counts of what fills up your context before I type, and which unused skills, servers and files can go."
triggers:
  - "what is filling up your context"
  - "what fills up my context"
  - "what do you read before I type"
  - "which of my skills do I never use"
  - "why is your context so full"
  - "how many tokens do my skills take"
  - "what can I remove from your context"
  - "how big is your system prompt"
  - "what is eating up your context window"
  - "what gets loaded at the start of a chat"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - CLAUDE_CONFIG_DIR
  - CODEX_HOME
  - OPENCLAW_STATE_DIR
---

# Context usage: what an agent reads before you type

A script reads the logs and does all the counting. It changes nothing, sends
nothing, calls no model and prints no text from your files.

## Run it

```bash
A=<this skill's folder>/scripts/context-usage.mjs
node $A              # the usual one: every program it finds
node $A --all        # only when asked for every single skill: a very long table
node $A --no-names   # only sizes and counts, for a table that goes to someone else
node $A --help       # one program, another folder, another period, JSON
```

`<this skill's folder>` is the full path of the folder you read this file from.
If a tool handed you only this text, it is on its "Skill folder:" line, else
`${GSKILLS_HOME:-$HOME/.gskills}/skills/context-usage`. Don't search the disk.
It needs Node.js 22.13 or newer.

It usually takes a second or two. On a server in long use it reads only the
period's part of OpenClaw's database: with 6 GB from 200 days, 30 days took
6 seconds on a fast disk and read about 1 GB. A slow disk can take a minute;
give the command that long, or a shorter period with `--days 7`.

## Your answer has two parts

The person sees only your answer, not what the command printed.

1. **First, the script's whole output, pasted as it is:** from the bold first
   sentence to the last line under the table, every row and note word for word,
   not in a code block. A shortened or rebuilt table is a wrong answer.
2. **Then two or three sentences of your own:** which one to three things are
   worth doing first, and what the person would lose by each.

## Rules

- Change, delete or switch off nothing unless the person asks for that item.
- "Not in these logs" isn't "useless": some skills are for rare days. Before
  you call something unused, look at what it is for.
- "Not known" isn't 0. Never fill it in.
- When the first sentence says that the rest or the total isn't known, say so
  too. Never call the parts found the whole, and never state a total yourself.
- Tokens with ~ are estimates. Don't make them more exact than they are.
- Never suggest a weaker or cheaper model to save context.
- If nothing stands out, say that. Don't look for something to cut.
- After a change, measure again in a new session: the table shows the first
  request of a session, not the settings of this moment.

## Another tool fits better

- How full this one conversation is now: `/context` in Claude Code or OpenClaw.
- Judging the wording of the instruction files, such as rules that contradict
  each other: GBrain's `context-audit`.
- What scheduled jobs cost in money: `cost-audit`.
