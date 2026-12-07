---
name: git-history-scrub
version: 1.0.0
description: |
  Deal with a password, token or key committed to a git repository. Rotate
  it first, which is almost always the whole fix. Only for a secret that
  can't be rotated, and only on the user's yes, rewrite the history from a
  fresh mirror with a pinned git-filter-repo, force-push after a second yes,
  and confirm from a new clone. Secrets stay in a rules file, never on the
  command line or in a clone address. Not for non-secret history rewrites such
  as large-file cleanup or monorepo path splitting.
triggers:
  - "scrub a secret from git history"
  - "I committed my API key"
  - "remove a password from the repo history"
  - "a token leaked in a commit"
  - "rewrite git history to remove a secret"
  - "git filter-repo remove secret"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env:
  - GSKILLS_FILTER_REPO
---

# Git history scrub: rotate first, rewrite only when you must

A secret in a commit is exposed the moment it is pushed: anyone with a clone,
a fork, a CI cache or a mirror has it, and no rewrite reaches those copies.
**Rotation is the fix.** Revoke the key or change the password at its source
and every copy, in every clone, becomes a dead string at once.

A history rewrite changes every commit id after the leak. Every clone, fork,
open pull request, branch in progress and pinned commit link is orphaned, and
on a repository that something writes to continuously, the rewrite races the
writer. That is real damage, so it buys nothing once the secret is rotated.

## Decide

1. **Can the secret be rotated?** Confirm the exact credential, dependent
   services, and cutover plan with the user before revoking/rotating it (so live
   services are not broken mid-cutover), then remove it from current files
   (step 2; confirm before pushing) and stop. Tell the user the old value is
   now harmless in history.
2. **Is it only in the latest commit, never pushed?** Amend the commit and
   push normally only once the user confirms the cleanup push. No history
   rewrite needed.
3. **Is it pushed, in history, and truly impossible to rotate?** Only then
   consider the rewrite (steps 3 to 6), and only after the user says yes to
   it for this repository, knowing everyone must re-clone.
4. **Does something regenerate the secret** (a cache, a state file, a log the
   agent commits)? Fix that source first, or it comes back on the next run.

Never decide on a rewrite yourself, and never force-push without the user's
explicit yes for that push.

## Steps

### 1. Write the rules file

Put each secret on its own line in a file outside any repository, readable
only by you. The script refuses a file other users can read, because the
secret must never appear in a command line, which other processes and shell
history can see:

Create an empty owner-only file, print its path, and ask the user to paste the
leaked literals into it locally (never read, echo, or write raw secret values
inside chat messages or agent tool calls, and never launch an interactive
`$EDITOR` from a non-TTY exec shell):

```bash
RULES="$(mktemp "$HOME/scrub-rules.XXXXXX")"
chmod 600 "$RULES" && ls -l "$RULES"   # verify -rw-------; hand this path to the user
```

```
# one literal per line (no leading/trailing whitespace); optional replacement after ==>
example-leaked-value-123
another-leaked-value-456==>REDACTED_DB_PASSWORD
```

Only literal rules without leading or trailing whitespace are accepted, so each
rule can be counted reliably before and after. Secrets shorter than 6
characters are refused. For multi-line keys (PEM blocks, JSON keys), add each
distinctive 6+ character line as its own rule; also add base64 or URL-encoded
forms if those could appear. Delete `$RULES` on every terminal path (including
when stopping after step 2 without rewriting).

### 2. Clean the current files

Remove the secret from the files in the current commit (read it from an
environment variable or a secrets manager instead). Confirm with the user
before pushing the cleanup commit (or amending an unpushed commit). Resolve
`scrub.mjs` from this skill's installed directory and pass the target
repository path explicitly:

```bash
X="<this-skill-dir>/scripts/scrub.mjs"
node "$X" count --rules "$RULES" --repo /path/to/leaked/repo   # how many objects hold each rule's secret
```

The count reports rule numbers and object counts, never the secrets.

### 3. Quiet every writer

If a scheduled job, a bot or another agent pushes to the repository, pause it
for the duration (in `crontab`, `systemd`, your harness scheduler, or GBrain's
`cron-scheduler` if installed) and write down what you paused. Tell anyone
else working in the repository to stop pushing. If you can't quiet the writers,
stop and recommend rotation instead.

### 4. Rewrite in a fresh mirror

**Prerequisites:** Node.js 20.11+, `git` 2.30+ (with `--atomic` and
`--force-with-lease` support on the remote), macOS/Linux, and pinned
`git-filter-repo==2.47.0`. Install in an isolated tool environment (PEP 668
safe): `pipx install git-filter-repo==2.47.0` or `uv tool install
git-filter-repo==2.47.0` (or a Python `venv`, pointing `GSKILLS_FILTER_REPO`
at that executable). The script refuses any other build.

**Exit codes:** `0` = clean/succeeded, `1` = hits found (expected from `count`)
or rewrite/verify not clean, `2` = usage/validation refusal, `3` = `push`
requires `--yes` after user confirmation.

```bash
node "$X" rewrite --rules "$RULES" --source ssh://git@example.com/you/notes.git --work ~/scrub-notes
```

The work folder must be new or empty (use a fresh one for every attempt); the
script creates it readable by you only, because the mirror holds the secret
until it is rewritten. It makes a fresh mirror clone there (on a disk with
room for the whole repository), counts the hits, replaces every secret in file
contents and commit messages, and counts again. The source address must be a
plain address with no token, password or query string in it: use SSH or a
credential helper, and set that up before running anything. Progress goes to `scrub.status` in the work
folder, flushed after every step (for large repositories, run `rewrite` as a
background/detached job and follow `scrub.status` with `tail -f`).

### 5. Push, only on the user's yes

```bash
node "$X" push --work ~/scrub-notes            # checks the remote hasn't moved, then asks for a yes
node "$X" push --work ~/scrub-notes --yes      # after the user says yes: force-pushes every branch and tag
```

If anything was pushed to the remote since the clone, `push` refuses:
quiet the writer and run `rewrite` again in a new work folder. The push
itself is atomic and leased: each branch and tag is replaced only if it still
points where it did at the clone, so a push that lands in between makes the
whole push fail instead of being overwritten.

### 6. Verify from a new clone

```bash
node "$X" verify --rules "$RULES" --work ~/scrub-notes
```

`verify` binds to the saved remote and rules SHA-256 fingerprint from
`rewrite` (refusing mismatched rules or an alternate `--source` unless
`--diagnostic` is passed) and distinguishes hits reachable from branches/tags
versus host-only refs such as `refs/pull/*`.

A push log saying "ok" is not proof. Only a fresh clone with zero hits is.
If verify still finds hits, keep the writers paused and the work folder, and
find out where the old commits still live (see below) before going on.
When it is clean, restart what you paused in step 3, delete the work folder,
and delete the rules file.

## After a rewrite

- Everyone with a clone must save any local work and re-clone. Old clones
  still hold the secret and will push it back if merged.
- Hosts keep their own copies: forks, pull-request refs and cached commit
  pages. On GitHub, those need GitHub Support to clear. This is one more
  reason rotation is the real fix.
- Several repositories: one at a time, each with its own work folder, each
  verified before the next.
