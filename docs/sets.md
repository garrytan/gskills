# Sets

With GBrain configured, a plain install gives you the default set. Without GBrain, a first install includes standalone skills from every default-enabled set unless you specify `--set`, leaving `opt_in_only` sets (`hardware`, `drafting-reference`, `research-workflows`, and `extras`) unselected until you request them explicitly with `--set <name>`, `gskills add <name>`, or `--all`; a later `--set` adds to your selection without removing earlier sets. page-layout is in the default set only with GBrain; without GBrain it comes with the documents set. The other skills are in optional sets that you add on purpose, each for one kind of work: writing, documents, coding, media, events, hardware, and so on.

Sets exist because of how skills are found. GBrain's resolver picks skills by matching the words of your message. The more skills it can choose from, the more often it shows the wrong one, or shows one when you didn't need any. So add the sets you will use, not all of them. The [bench numbers](routing-bench.md#what-the-routing-bench-measured) say what each set costs.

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

If a release moves a skill you have from the default set to a set you haven't added, your install keeps it and keeps updating it; `gskills remove <set>` takes it off. See [When a release moves a skill out of your sets](install.md#when-a-release-moves-a-skill-out-of-your-sets).

The [catalog](catalog.md) lists every skill in every set. Each set's skills and its one-line description live in [sets.json](../sets.json).

## Your edits are safe

Removing a set never deletes a skill you edited without asking: it stops and asks, even when that edit is saved in your history. Before they change anything, `gskills add` and `gskills remove` save your own skills with `gskills mine` (see [Your own skills](install.md#your-own-skills)). With no terminal to ask in, it changes nothing and tells you to choose: `--keep-mine` keeps your edited copy and `--take-upstream` lets it go. To undo an add or a remove, run the other one.
