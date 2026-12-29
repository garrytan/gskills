# Sets

A plain install gives you the default set: a short list of skills that nearly everybody can use. With GBrain that is 49 skills, without it 27. The two lists differ a little: some skills need GBrain, and without it a few others, such as `code-pr`, `slide-deck` and `spreadsheet-author`, take their place (the `without_gbrain` lists in [sets.json](../sets.json)). The other skills are in optional sets, each for one kind of work: writing, documents, coding, media, events, hardware, and so on. `--set <name>` adds a set, `--all` adds everything.

Sets exist because of how skills are found. GBrain's resolver picks skills by matching the words of your message. The more skills it can choose from, the more often it shows the wrong one, or shows one when you didn't need any. So add the sets you will use, not all of them. The [bench numbers](routing-bench.md#what-the-routing-bench-measured) say what each set costs.

## Find a skill you don't have

```bash
gskills more                # the skills you could still add, a line each
gskills add quote-card      # add one skill
```

You rarely need to look yourself. The `more-skills` skill is in the default set: when you ask for something that a skill you don't have would do, your agent does the job, tells you once that the skill exists, and gives you the command that adds it. It adds nothing without your yes.

In Claude Code, Codex, Gemini CLI, Hermes and Muse Code, the hook that runs on each message also looks for you. It compares the message with every skill in the release, on this computer and without a model. When the best match is a skill you could add but don't have, it adds a short note for your agent with the skill's name and the command. Each skill is named at most once per install, `~/.gskills/private/skills-told.json` keeps the list, and `GSKILLS_RESOLVER=off` turns it off together with the other suggestions. On Hermes only the owner gets the note, and at [level](levels.md) 0 nobody does.

## List, add and remove

```bash
gskills sets              # every set, what it is for, how many skills, and whether it is installed
gskills sets --skills     # include every skill name in each set (with --json, adds skill_names)
gskills add writing       # add a set
gskills add coding data   # add several; a wrong name stops it before anything changes
gskills remove writing    # remove it again (also takes several)
```

You can also add sets while installing, from your gskills checkout: `./install.mjs --set writing` (repeat `--set` for more), or `./install.mjs --all` for every set. The default set can't be removed.

Start a new session after adding or removing a set.

## An install from before the default list got shorter

It keeps every skill it has, also ones you never used, and a skill you switched off stays off. Without GBrain the default used to be nearly every set, so such an install stays long. To shorten it, remove the sets you don't use with `gskills remove <set>`, or switch off one skill with `gskills skills off <skill>`.

If a release moves a skill you have from the default set to a set you haven't added, your install keeps it and keeps updating it; `gskills remove <set>` takes it off. See [When a release moves a skill out of your sets](install.md#when-a-release-moves-a-skill-out-of-your-sets).

The [catalog](catalog.md) lists every skill in every set. Each set's skills and its one-line description live in [sets.json](../sets.json).

## Your edits are safe

Removing a set never deletes a skill you edited without asking: it stops and asks, even when that edit is saved in your history. Before they change anything, `gskills add` and `gskills remove` save your own skills with `gskills mine` (see [Your own skills](install.md#your-own-skills)). With no terminal to ask in, it changes nothing and tells you to choose: `--keep-mine` keeps your edited copy and `--take-upstream` lets it go. To undo an add or a remove, run the other one.
