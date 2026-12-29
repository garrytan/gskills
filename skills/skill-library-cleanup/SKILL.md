---
name: skill-library-cleanup
version: 1.0.0
description: "Thin out a large set of skills without losing what they do. Finds copies and overlaps, tests each merge, and can undo it."
triggers:
  - "I have too many skills"
  - "clean up my skills"
  - "find duplicate skills"
  - "merge overlapping skills"
  - "two of my skills do the same thing"
  - "thin out my skills"
  - "consolidate my skills"
  - "which skills can I retire"
anti_triggers:
  - "photo library"
  - "music library"
  - "media library"
  - "component library"
  - "job skills"
  - "duplicate code"
  - "skill update"
  - "upstream fixes"
  - "load cleanly"
  - "mentions of a library"
tools:
  - exec
  - read
  - write
  - edit
mutating: true
proactive: on-request
---

# Skill library cleanup

A skill library grows until several skills answer the same request and nobody
knows which one runs. This skill merges the overlaps and retires what is dead.
The result is a smaller library that still does everything the old one did,
with proof for each removal.

The hard part is the proof. A merged skill can read better and work worse, and an
agent that writes its own expected answers passes its own edits. So **the agent
that does the merge never writes or sees the test questions, the expected answers
or the verdict until the merge is final.**

## Rules

- Removal is off until the owner turns it on by saying yes to a named list. Until
  then this skill only reports, saves copies and tests. Nothing goes without a
  checked copy.
- A skill goes only if it is dead, a duplicate, generic advice the model already
  follows without it, or something the owner says they no longer need. "It looks
  risky" or "I don't like it" is never a reason. Raise the concern and leave it in.
- Save the original first. Saved originals never change afterwards.
- When the merged skill does worse, the old text comes back. Never repeat a test
  to get a better score. A corrected merge gets new questions, never the same
  ones, and its own yes to the cost.
- The library's own files are the record. A list of planned removals isn't proof
  that a skill is gone.
- Skills that gskills installed are never merged here, since the next update
  would bring them back. `scan` lists them and the script refuses them. Turn one
  off with `gskills skills off <name>` once the owner says yes to it. The same
  goes for any other package: use its own way to turn a skill off.
- A blind test costs money. Say how many model calls and roughly what cost, and
  start only after a yes to that number.
- Never use `rm -rf` on a skill folder. `git rm` refuses when there is an edit
  that isn't committed, and leaves files git doesn't know.

## 1. Take stock

Work in a git checkout with nothing uncommitted in the skills folder. If the
library isn't in git yet, set that up first. If the agent loads its skills from
another folder than this checkout, compare the two first: an edit made only in
the loaded copy isn't in git. `S` is this skill's installed folder. The script
needs Node.js 20 or newer on macOS, Linux or WSL.

```bash
L="$S/scripts/library.mjs"
node "$L" scan --dir ./skills          # pairs that share wording, most alike first
```

The scan finds shared wording only, and leaves out wording that many skills
share, such as a common template. Also read the names and descriptions
together and look for different words for the same job. Those are leads. Read
both skills in full before you call them duplicates: two skills with similar
text may exist because one of them handles a case the other gets wrong.

**Exact copies** have `"identical": true`: every file is the same byte for byte.
They need no merge, no saved copy and no blind test, because removing one loses
nothing. Ask which one stays, then go to step 5 with `--same-as other-name` in
place of `--into`.

**The cost of each merge.** Look up what the model costs per million tokens now
and run:

```bash
node "$L" cost --dir ./skills --skill old-name --into new-name \
  --price-in 4 --price-out 20 --session 0
```

`--session` is what a fresh session already holds before the question, often
20,000 tokens or more in a coding agent, and 0 for a plain model call.

Give the owner one list: stay, merge (and into what), retire, turn off, with
one plain reason each, and for each merge the number of model calls and the
rough cost of its test. For example:

> I found 3 things in your 64 skills. Nothing has changed yet.
> 1. `trip-notes` and `trip-notes-2` are exact copies. Remove the second. Free.
> 2. `plot-rental` and `garden-booking` answer the same requests. Merge them into
>    `garden-booking`. The test takes 122 model calls, roughly $4. If the merged
>    one does worse, both stay and the money is spent.
> 3. `qr-code` came with gskills. I can turn it off, not merge it.
>
> Which of these may I do?

Wait for the yes. On a plan without a price per call, give the number of calls
and say they count against its limits. Work in small batches after that, four or
fewer removals per commit, so any one can be undone.

## 2. Save the original

```bash
node "$L" save --dir ./skills --skill old-name --into new-name
```

This copies every committed file, scripts and templates included, to
`new-name/references/merged/old-name/` with a SHA-256 for each file. The
old `SKILL.md` is stored as `ORIGINAL-SKILL.md` so nothing loads it as a
live skill.

It stops and saves nothing if the old skill has its own `.git`, a symbolic link
or uncommitted work, or if `new-name` has uncommitted edits. Show the owner the names and let them decide. If it was
stopped halfway, run the same command again.

It prints `before_merge`, the commit to go back to if the test fails. Write down
the one from before your first edit of `new-name`.

Files that git ignores, such as `.env` or `node_modules`, are never copied,
because a copy could end up in a public commit. They are listed under
`not_saved`. Tell the owner, who moves or deletes them. The check in step 5
fails until they are out of the old folder. Never print what is in them.

For a plain retirement, git history is the saved copy. Before removal run
`check` without `--into`: it names every ignored or uncommitted file, which git
history doesn't have, and prints the commit to restore from.

## 3. Merge

Go through the old skill line by line and account for every rule, number,
command, checklist, exception and trigger phrase. Each one is carried into the
new skill, already there, or listed as dropped with a reason the owner accepts.
Move the scripts it runs and fix their paths. In the new `SKILL.md`, say
when to open `references/merged/old-name/`.

If something can't be carried over, keep the old skill.

## 4. Test old against new, blind

Start only if the owner said yes to this merge and its cost. If the number of
questions or the model changed since, run `cost` again and ask again.

Use three separate roles. Each is a fresh model session with none of your notes:

1. **The question writer** sees the original skills and never the merged one. It
   writes realistic requests plus a short checklist of what a right answer must
   do, taken from the originals.
2. **The answerer** gets one request and one version of the skill. Run it three
   ways: with the old skill, with the new one, and with no skill. Ask each
   request three times per version, each in a fresh session, because one answer
   can miss a rule by chance.
3. **The grader** sees the request, the checklist, the original skills and the
   answers in random order with the version hidden. It also marks anything in an
   answer that is wrong or invented, since the checklist can't catch a mistake
   the merge added.

Fix the questions before the first run and cover four kinds:

- **Normal:** the everyday request, at least one per merged skill.
- **Edge:** the exceptions and limits, where merges usually lose something.
- **Opposite:** requests that look close but should be declined or handled
  another way.
- **Neighbors:** requests that belong to nearby skills. Check that the right
  skill still loads, and that the merged description hasn't started taking
  requests from its neighbors.

Give the answerer and the grader the same current date. Without it, a correct
remark about a deadline can be graded as invented.

Save every prompt, raw answer and grade. If a run fails or can't be parsed,
report it as missing. Never fill it in.

**Reading the result**

| Result | What to do |
|---|---|
| Old meets a checklist item in at least 2 of 3 answers, new in at most 1 | Restore the old text |
| New misses an item less often than that | Look for the rule in the merged text. Missing there: restore the old text. There: note the miss and go on |
| The merged text itself says something wrong or invented, even once | Restore the old text |
| A wrong or invented statement is only in the answers, not in the merged text | Restore the old text if new makes it in at least 2 of 3 answers and old in fewer than 2. Otherwise note it and go on |
| None of the above, and routing holds | Go to step 5 |
| Rewording only, and it ties | Restore the old text, since the change bought nothing |
| No skill does as well as both | The skill may be generic. Ask the owner about retiring it |

"Restore the old text" means the new skill as it was before the merge. First
commit what is there now, so nothing in it can be lost. Then, for each file the
merge changed in `new-name`, look at `git diff <before_merge> -- <file>`, run
`git restore --source <before_merge> --staged --worktree <file>`, put back any edit
of the owner's that you saw, and commit. The old skill was never touched.

For a merge, matching the old skills is a pass, because one skill now does the
work of two. A small test can catch a loss but can't prove there isn't one,
so give the number of questions with the result.

## 5. Remove, then prove it

```bash
node "$L" links --dir ./skills --skill old-name --root ./docs --jobs <job-list>
git add ./skills/new-name
node "$L" check --dir ./skills --skill old-name --into new-name --root ./docs --jobs <job-list>
git rm -r ./skills/old-name
git commit -m "Merge old-name into new-name"
git push
git fetch
node "$L" check --dir ./skills --skill old-name --into new-name --root ./docs --jobs <job-list> --removed --ref origin/main
```

`links` gives two lists. `references` are paths, commands, `composes:` entries,
names in code marks or quotes, list entries and every line in a `--jobs` file.
Point each one at the new skill, or `check` fails. Give `--root` every other
folder that may name the skill or link to it. `mentions` are other uses of the
word. Read them: "recall" may be ordinary English, or a sentence that sends
the agent to the old skill.

Remove nothing until `check` passes. It also fails if the old skill changed
after it was saved. Read what changed, carry it over, commit, run `save` again,
which keeps the earlier copy beside the new one, and test again. The last command
confirms on the remote branch that the old folder is gone, that the saved copy
arrived unchanged, and that nobody committed an edit in between.

If `git rm` refuses or leaves the folder there, something in it is new. Show the
owner what it is.

For a retirement with no replacement, leave out `--into` in the same commands.

## Bring a skill back

```bash
node "$L" restore --dir ./skills --skill old-name --into new-name
```

This rebuilds the old folder from the saved copy, checks every file against its
SHA-256 and refuses to overwrite anything. The folder appears only when it is
complete; after a stop, run the same command again. The saved copy stays. Then
undo the merge in `new-name` and the changed links, or both skills will answer
the same request. Files listed as `never_saved` have to come from wherever the
owner moved them.

For a plain retirement or an exact copy, use the commit that `check` printed as
`restore_from`. `git checkout` overwrites without asking, so run it only when no
folder with that name is there:
`[ ! -e ./skills/old-name ] && git checkout <commit> -- ./skills/old-name`.

## Report

Give the counts you can prove: skills before and after, merged, retired, tested,
won, tied, lost, and what is stuck and why. Count what is gone from the remote
branch.

## When to use something else

- Splitting one skill or sharing rules between skills: `skill-author`.
- Checking that a skill's files and scripts exist: `skill-promise-audit`.
- Checking a skill for unsafe instructions: `skill-security-audit`.
- Bringing upstream updates into a skill you edited: `upstream-skill-sync`.
- Tidying ordinary code: `refactor`.

## Limits

The scan compares wording, so it misses duplicates written differently.
`links` finds the skill's name in the folders you give it; it can't see
jobs or prompts stored elsewhere, and it lists linked folders without
reading them. The script never deletes or edits a skill.

Expect many merges to fail their test. In trials on made-up skills one of four
passed; the other three stopped there and nothing was removed.
