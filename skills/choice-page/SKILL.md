---
name: choice-page
version: 1.0.0
description: "Put several real decisions, or one with trade-offs worth seeing side by side, on a single phone-friendly page the user taps through, then turn their pasted answers into work with every letter checked against what they saw."
triggers:
  - "make a page where I can tap my choices"
  - "give me choices I can tap"
  - "ask me all the open questions on one page"
  - "put these decisions on one page for me"
  - "make a tap page for these decisions"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
  - PLAYWRIGHT_BROWSERS_PATH
---

# Choice page

The user taps their answers on one page, copies them and pastes once, instead of answering a string of messages. The
page is one HTML file. It saves taps on their own device and sends nothing anywhere.

## 1. Decide what really needs the user

- Look for the answer first: their standing rules, earlier decisions and this conversation. If one settles it, do that
  and list it under `already`.
- Leave out choices they'd be happy for you to make: reversible details, wording, which tool to use.
- Merge questions that share one underlying choice. Order the rest by how much depends on them.
- One or two simple questions go in chat. So does anything urgent, even if a page is coming.
- Start the work that doesn't depend on the answers.

## 2. Write each question for someone who knows nothing about the job

| Field | What to write |
|---|---|
| `ask` | The choice as one plain question about what they get, not about files or systems. |
| `why` | One or two sentences on why it's open. |
| `label` | A few words that make sense alone, because they are what the user pastes to you. |
| `what` | What you will actually do if they pick it. |
| `tradeoff` | The honest cost or risk, including for the option you recommend. |
| `recommend`, `because` | One option letter, and why it suits them despite the tradeoff. A pick-several question may take a list, such as `["A", "C"]`. |

- Two to four options that really differ. Make the strongest case for each; no filler to flatter the favorite.
- Say plainly when something costs money, can't be undone or reaches other people. If you don't know a cost, say so.
- Use names the user uses. No file names, ticket numbers or internal terms.
- Any mix of answers has to work. If one answer changes another question, say so in both, or make them one question.
- For "which of these do you want to keep?", set `"multi": true` and end with a "None of these" option, the only one that needs no `what` or `tradeoff`.
- No passwords, keys or private facts. Anyone who gets the file can read it.

`example.json` in this skill's folder is a complete spec with one question of each kind. Copy it.

## 3. Build it and send it

```bash
node <this skill's folder>/scripts/choice-page.mjs build SPEC.json --out FOLDER --shots SHOTS_DIR
```

(Or `${GSKILLS_HOME:-$HOME/.gskills}/skills/choice-page`.) It needs Node 20 or newer and Chrome or Chromium, and
downloads nothing. In a container or as root, Chrome may need `--no-sandbox`. The command checks the spec, then uses the
page at phone size: taps, a note, a reload, copying, and reading the answers. Don't send a page that failed.

1. Look at `full.png` and read it once as the user would, with no other context.
2. Open the page for them, or put it on the private host they already use, and say in one or two sentences how many choices
   there are, what they decide and what you're doing meanwhile. Many phones and chat apps won't run an attached HTML file.
3. If they can't open it, send the same questions in chat as numbered text with lettered options and your recommendation.

A page they have seen is the record of what they were asked. If the questions change, use a new `slug`. `read` refuses answers copied from an
earlier version.
Before anyone has seen it, rebuild the same page with `--replace`.

## 4. Use the answers

1. Save the pasted text to a file and run
   `node <this skill's folder>/scripts/choice-page.mjs read FOLDER/SLUG.json ANSWERS.txt`.
   It checks each letter against the label they saw. If a line has a `problem`, reread their message and ask only about
   that line if it is still unclear. Answers in their own words count too; don't make them use the page.
2. Their pick wins even when you recommended something else, and a note changes the option it is attached to.
3. Skipped means undecided, unless its note says otherwise; read the note first. Leave that thing as it is, go on with the rest, and ask again only when it blocks work.
4. Save each answer with its date where the job keeps its decisions. If it's unclear whether they meant it once or always,
   treat it as this once.
5. Act on the answers in the same turn, then say what changed. Don't ask them to confirm what they just picked.

A recommendation is never their answer, and neither is silence. A pick covers what the option said it would do and
nothing more. If it leads to a message, a purchase or a deletion, your usual approval step still applies.

Not for: deciding whether and how to ask one question in chat (`ask-user`), scoring options against weighted criteria
(`decision-matrix`), calculators and planners (`web-artifact`), or surveys that collect answers from many people.
