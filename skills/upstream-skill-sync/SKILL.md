---
name: upstream-skill-sync
version: 1.0.0
description: |
  Bring upstream fixes into skills the user has edited. When a gskills
  upgrade keeps the user's version of a skill because they changed it, this
  merges the new version's changes into their copy, file by file, against
  the earlier upstream version closest to their copy: their changes stay,
  the fixes come in, and every real clash is shown to them to decide.
triggers:
  - "merge the skill update into my edited skill"
  - "gskills upgrade kept my edited skill"
  - "update my customised skills"
  - "upstream skill changes conflict with my edits"
  - "three-way merge a skill"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env:
  - GSKILLS_HOME
  - GSKILLS_SAFETY_AUDIT_MODEL
---

# Upstream skill sync

When you upgrade gskills, a skill you edited is kept as yours (unless you
pass `--take-upstream`). When the installer asks you about it, or stops
because it can't ask, it writes `$GSKILLS_HOME/upgrade-diffs/<skill>.patch`
(`GSKILLS_HOME` is `~/.gskills` unless you set it).
That patch is a review aid: it shows your copy against the new upstream
copy, so your edits and upstream's changes appear together. Read it to see
what differs; it is not a merge input. Keeping your copy also keeps out the
fixes in the new version. This skill merges the two.

A merge needs three copies: **yours** (`$GSKILLS_HOME/skills/<skill>`), the
**new** one (`$GSKILLS_HOME/app/skills/<skill>`) and a **base**, the upstream
version your edits started from. The installer doesn't record that
version: when it keeps an edited skill it records the new version's digest.
So `find` collects every earlier upstream copy it can see (the runtime
backups each install leaves under `$GSKILLS_HOME/journal/`, and with
`--checkout` every committed version of `skills/<skill>` in your gskills
checkout), picks the one with the fewest changed lines against your copy
(the older one on a tie), and says which it chose and why. Each committed
version is written to a temporary folder; `find` deletes all of them except
the chosen base. If it finds no earlier version, a three-way merge isn't
possible: it stops and says so.

## Steps

```bash
S=<this skill's folder>/scripts/merge.mjs
node $S find <skill> [--checkout <your gskills checkout>]  # yours, new, the chosen base and why
node $S merge <yours> <base> <new> /tmp/<skill>-merged      # writes a new folder; touches nothing else
node $S check /tmp/<skill>-merged                          # frontmatter, named files, no markers or .new files
node $S apply <skill> /tmp/<skill>-merged <yours_digest>    # only on the user's yes
```

1. **List what's waiting.** The skills in `${GSKILLS_HOME:-$HOME/.gskills}/upgrade-diffs/`, or the
   ones the upgrade said it kept. Take them one at a time, oldest first, at
   most eight in one go.
2. **Find the three copies** with `find`. Tell the user which base it chose
   and why. If it found none, merge by hand with the `.patch` as your guide
   and say there was no base.
3. **Merge.** Files only you changed stay yours; files only upstream
   changed come in, including a change to whether a file is executable;
   files both changed are merged line by line with `git merge-file`. A
   clash is left marked `<<<<<<< yours` / `>>>>>>> new`, and a file that
   isn't text or has no base keeps yours with the new one beside it as
   `<file>.new`. A file one side removed and the other changed is kept, with
   a `<file>.removed` note beside it. A skill that contains a symlink in any of the three copies
   is refused: replace the link with the file it points to, or merge by
   hand. So is a skill where a path is a file in one copy and a folder in
   another: it lists each such path, writes no merged folder, and the user
   decides those by hand. The JSON it prints includes `yours_digest`, which `apply` needs.
4. **Resolve each clash with the user.** Read what upstream changed and why
   (a new command or flag, a fixed step, a new safety check, a corrected
   path), keep their local choices (their paths, names, wording, extra
   steps), and ask when the two really disagree. A change upstream made
   only for its own setup can be skipped; say so and why. Fold each
   `.new` file into its partner and delete it. For each `.removed` note,
   keep or delete the file with the user, then delete the note.
5. **Check**, which fails while any conflict marker, `.new` file or
   `.removed` note is left,
   then show the user the diff between their current copy and the merged
   folder (`diff -ru "${GSKILLS_HOME:-$HOME/.gskills}/skills/<skill>" /tmp/<skill>-merged`).
6. **Apply it only on a yes.** `apply` refuses if the merged folder fails
   the check, if your live copy changed since the merge (its digest no
   longer matches `yours_digest`), or if a gskills install is running. It
   moves your copy to `$GSKILLS_HOME/merge-backups/<skill>-<time>-<random>/`,
   puts the merged folder in its place exactly (files removed upstream are
   gone, nothing is nested), and removes the `.patch`.
7. **Refresh Claude Code's copy.** Claude Code doesn't read
   `$GSKILLS_HOME/skills`: the installer copies the skills into a local plugin
   and installs it with `claude plugin install`, so Claude Code keeps the old
   copy until you run `install.mjs` again from the same gskills checkout, at
   the same version.
   That run keeps the merged copy as your edited version and rebuilds the
   plugin. Codex loads `$GSKILLS_HOME/skills` through GBrain directly, so it sees
   the merge in its next session. The next upgrade will see the skill as
   edited again, which is right: it is still theirs.

GBrain's own skills that gskills ships come through the same path, so the
same steps apply.

## Report

One line per skill: merged clean, merged after N decisions (and what was
decided), or left as it was and why, with the base used. Then how many are
still waiting.

## Hardening notes

- **Digest translation and offline policy checks:** `scripts/merge.mjs` translates `--toward` digests cleanly across custom and upstream trees, verifies relative link containment (rejecting traversal such as `../../etc/passwd`), ignores macOS junk files like `.DS_Store`, and runs offline content-policy checks before reporting a merge clean.

## Relation to `gskills sync` and installed `merge-core.mjs`

- **End-to-end updates and scheduling:** Use the `gskills-sync` skill (or run `gskills sync` directly) for full release updates, origin management, recurring OS scheduling, and Stage-2 conflict triage (`gskills sync --context`, `gskills sync submit`, `gskills sync apply`). Non-overlapping edits auto-merge deterministically in Stage 1; use this skill when you want guided interactive resolution of a kept skill or overlapping clash.
- **Shared merge engine:** Installed gskills homes also ship the always-installed deterministic 3-way merge core at `${GSKILLS_HOME:-$HOME/.gskills}/app/lib/install/merge-core.mjs`, which powers Stage-1 auto-merges, conflict staging (`sync/work/<sync_id>/`), and `gskills sync submit` validation alongside this skill's standalone `scripts/merge.mjs`.
