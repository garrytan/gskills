---
name: cost-audit
version: 1.0.0
description: "What do my agents' scheduled jobs cost, and which runs did nothing? For any question about the money that cron jobs, automations, /loop or claude -p runs take. Reads the logs the agent programs already keep and prints one table: dollars per job with failed and quiet runs included, dollars per useful result, the largest cause of the cost, and one suggestion. Changes nothing, sends nothing."
triggers:
  - "what do my scheduled jobs cost"
  - "how much do my cron jobs cost"
  - "what am I spending on my agent's jobs"
  - "cost of each scheduled job"
  - "cost per useful result"
  - "which job costs the most"
  - "which runs did nothing and still cost money"
  - "what are my scheduled jobs setting me back"
  - "did any of the scheduled runs do nothing"
  - "how much money do my cron jobs burn"
  - "what am I paying for my nightly runs"
tools:
  - exec
  - read
mutating: false
proactive: on-request
env:
  - CLAUDE_CONFIG_DIR
  - OPENCLAW_STATE_DIR
---

# Cost audit: what the scheduled jobs cost, and which runs did nothing

A script reads the logs and does all the arithmetic. It changes nothing,
sends nothing, calls no model and prints no message text. Your part is to run
it, pass its output on unchanged, and explain it underneath.

## Your answer has two parts

The person sees only your answer, not what the command printed.

1. **First, the script's whole output, pasted as it is.** Start at the bold
   first sentence and stop after the last line under the table. All six
   columns, every row, every cell and every note, word for word. Not in a code
   block, and with nothing of yours before or inside it. A shortened, renamed
   or rebuilt table is a wrong answer, also when the question is about one part
   of it.
2. **Then your explanation,** short, below what you pasted. No second table.

## Run it

```bash
A=<this skill's folder>/scripts/cost-audit.mjs
node $A                      # the last 7 days, every program it finds here
node $A --days 1             # another period
node $A --runs --job digest  # the runs of one job, one by one
node $A --all                # every job in the table, and one-off claude -p runs
node $A --json               # the same figures for another program
```

`<this skill's folder>` is the full path of the folder you read this file from.
If a tool handed you only this text, it is on its "Skill folder:" line, else
`${GSKILLS_HOME:-$HOME/.gskills}/skills/cost-audit`. Don't search the disk.

It needs Node.js 22.15 or newer, and reads:

- **OpenClaw:** `$OPENCLAW_STATE_DIR` or `~/.openclaw`. Every run of an
  OpenClaw job, also while OpenClaw is running.
- **Claude Code:** `$CLAUDE_CONFIG_DIR` or `~/.claude`. Every `claude -p` run
  and every run a `/loop` started.

For another folder, use `--openclaw-dir DIR` or `--claude-dir DIR`. Run it on
the machine and as the user that runs the jobs. If a program isn't found, say
so; don't treat it as $0.

## Say what counts as useful

A log can't tell whether a result helped anyone. Until the person says
otherwise, the script counts a confirmed delivery (OpenClaw), or an answer
without a delivery (Claude Code, and OpenClaw jobs that deliver nothing). The
table says which of the two it counted; keep them apart. Both are only
stand-ins. **Never call a delivery useful without saying that.**

Ask the person once what a useful run is for the jobs that cost the most, and
run it again with their answer:

```bash
node $A --useful "room booking=tool:send_reply"  # the run used this tool without an error
node $A --useful "price watch=text:changed"      # its answer matches this pattern
node $A --useful "weekly report=count:3"         # the person counted 3 useful ones
node $A --useful "backup=finished"               # finishing without an error is enough
```

`delivered` and `answered` work too, and `*=finished` sets every job.

## Explain it

These are for the second part, below the pasted output.

1. "Reported", "calculated" and "program total" stay beside any amount you
   repeat: a calculated amount is tokens times a list price, not a bill.
2. A job without a full price has no rate on purpose; the line above the table
   says why. Never fill it with a guess, an
   average or another job's price. $0 is a real price for a free model.
3. Explain the largest cause of the top one to three jobs, and the suggestion.
   Look at the job itself before you say what to change.
4. Never suggest a weaker or cheaper model to save money.
5. If you suggest skipping quiet runs, say how errors and recoveries stay
   visible: a check that fails starts the model anyway, and every error and
   every recovery is reported. `cron-script-first` builds such a check. A job
   that already has a check needs a stricter one, not a second one.
6. Change no job unless the person asks for it.

## When something is missing or odd

| What it says | What to do |
|---|---|
| no price for a model | Look up the maker's price and pass `--prices FILE`, in the format of [prices.json](prices.json). For a model on the person's own machine, pass `--free MODEL`. |
| at least | Claude Code made calls of its own that its log leaves out. Say that the real cost can be higher, and give no figure for the rest. |
| unknown | The run ended, but OpenClaw didn't note whether its message arrived, or how the run ended, or gave it a state the script doesn't know (named under the table). It isn't a failure. |
| unclear | The run finished and wasn't quiet, but the log doesn't show the sign of a useful result. |
| more jobs not listed | The table has the 20 jobs that matter most. Run it with `--all` if the person asks about another one. |
| the gap cannot be filled | The log is gone or never had the figure. Don't suggest running it again. |
| one of its calls broke off | The run was stopped in the middle of an answer. The provider may have charged for it, and only the provider's own usage page knows how much. |
| a Claude Code job with a code for a name | Name it with `--label "CODE=NAME"`, or start it with `claude -p --name NAME`. |
| prices are old | The date is under the table. Check the makers' pages listed in `prices.json`. |

## What it can't see

- Claude Code doesn't note whether a timer or a person started `claude -p`, so
  both are in the list. Name scheduled ones with `--name`.
- Claude Code leaves some of its own calls out of its log. The total it writes
  when a `claude -p` or a session ends has them, so a `/loop` in a session that
  is still open reads "at least". The run `/loop` does at once, before the first
  timer, belongs to what the person typed and isn't counted.
- On a Claude Pro or Max plan, the Claude Code amounts are what the same
  tokens cost through the API, not the bill.
- OpenClaw keeps its run history for 7 days.
- A command that starts a model by itself leaves no cost in these logs.
- Discounts, taxes and credits aren't in a calculated amount.

## Another skill fits better

- Jobs that fail, or stopped running: `cron-doctor`.
- Putting a cheap check in front of a job: `cron-script-first`.
- The machine is slow: `system-load`.
