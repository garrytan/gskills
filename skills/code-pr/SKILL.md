---
name: code-pr
version: 1.0.0
description: |
  Open a pull request someone can review and merge with confidence. Sorts the
  change into a small fix (code goes straight in) or a larger change (a full
  written spec first), runs the checks before anything is pushed, names the
  one fact that makes the change safe and how far it was proven, and checks
  every outgoing commit for logins in URLs, with a secret scanner such as
  gitleaks for keys and tokens. Not for triaging or rebuilding outside pull
  requests (asi-open-source), setting up worktrees (repo-dev), or planning
  structural refactors (refactor).
triggers:
  - "open a pull request"
  - "make a PR"
  - "file a PR"
  - "PR this bug fix"
  - "submit a code change"
  - "write up this change as a PR"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env: []
credentials:
  - provider: github
    kind: bearer
    scopes:
      - repo:write
    mutating: true
    offline_capable: false
    optional: true
    via: cli_auth
    env_fallback:
      - GH_TOKEN
      - GITHUB_TOKEN
---

# Pull requests that are easy to say yes to

**Prerequisites:** Standalone (no GBrain required; works across any Agent Skills
harness). Requires `git` and Node.js 20.11+ for `prepush.mjs`, plus your git
host's CLI (`gh`, `glab`) or a push-URL fallback when opening a PR. Optional:
`gitleaks` (8.19+ for `gitleaks git`, or `gitleaks detect --log-opts` on older
v8 releases) or the repository's own secret scanner.

If your setup already has a shipping workflow (a `/ship` or `/review` command,
a repository's own contributing guide), follow it; this skill fills the gaps
and never overrides a repository's own rules. Always work on a topic branch—
never push directly to the default branch.

## 1. Small fix or larger change?

Decide before writing anything.

- **Small fix**: about 50 changed lines or fewer, in at most three files, with
  an obvious cause. A missing guard, a wrong filter, a typo, a threshold.
  Write the code, add a test unless the change is trivial, and prepare the PR.
- **Larger change**: more than that, or a new feature, a redesign, or a fix
  whose approach isn't obvious. Write the spec below first. Put it in the PR
  (for example `docs/issues/<short-name>.md`) or in the PR body, and either
  implement it in the same PR after the owner agrees, or leave it for whoever
  picks it up.

The scan in step 4 prints `tier` from the diff, as a check on your call.

### The spec for a larger change

Someone who has never seen the problem should be able to implement it without
asking a question:

1. **Summary**: what's broken and what the fix should achieve, in a paragraph.
2. **Problem**: what the user sees, what the system does, what it should do.
3. **Evidence**: the raw proof: log lines, command output, before and after
   examples. This is the most important section. Strip personal data first.
4. **Cause**: the file and line where it starts, and why that logic is wrong.
5. **Proposed fix**: which files change and what the new behaviour is; the
   direction, not the code.
6. **Tests**: tests that fail now and pass after, with concrete inputs and
   assertions.
7. **Files**: every file to change and every file to leave alone.
8. **Out of scope**: what this change deliberately does not touch.

## 2. Run the checks yourself

Run the repository's tests, linter and type-check on the branch you are about
to push. Don't open a PR expecting CI to tell you if it builds. If a test
can't run on this machine (a missing database, a private service), say so in
the PR rather than leaving it silent.

## 3. Name the safety line and how far it was proven

One short line in the PR answers two questions: *why won't this break
anything?* and *how do we know?*

- **The safety line**: what keeps the change contained. "Behind a flag that's
  off by default." "Only runs on rows written after the deploy." "Adds a
  column with a default, no existing queries change."
- **How far it was proven** — report two independent facts:
  1. **Highest execution environment tested** (1: builds & type-checks; 2: unit
     tests pass; 3: runs end-to-end against real/local dependencies; 4: ran on
     staging or a copy of real data).
  2. **Rollback verification**: whether turning the change off or rolling back
     was verified without data loss (separate from whether the enabled path ran).

Also say whether the fix is **symptomatic** (it treats the effect, such as a
longer timeout) or **fundamental** (it removes the cause). A symptomatic fix
names when it would come back and what to watch.

The ladder and the fix label come from the blast-radius and systems-thinking
skills in [Parcha-ai/parcha-skills](https://github.com/Parcha-ai/parcha-skills)
(MIT licence, Parcha Labs), rewritten here.

## 4. Scan before you push

Run `git fetch` first and substitute the PR's actual base branch (for example
`origin/main` or `origin/master`). Run a dedicated secret scanner over the
commits you are about to push, not just the final diff: a key added in one
commit and deleted in the next is still pushed.
[gitleaks](https://github.com/gitleaks/gitleaks) is one:

```bash
git fetch origin
gitleaks git --log-opts="<base>..HEAD"
```

If the repository has its own scanner or hook, use that. If none is installed,
read every added line yourself for keys, tokens and passwords, and say in the
PR that no scanner ran.

Then run the bundled pre-push checker from the target repository root,
resolving it relative to this skill's installed directory (or pass
`--repo <dir>`; omitting `--base` auto-detects `origin/HEAD`):

```bash
node "<this-skill-dir>/scripts/prepush.mjs" --base <base>
```

It scans added lines in the final diff and every branch commit (including merge
commits), commit messages, branch name, and working-tree cleanliness:

- **Exit 0**: clean.
- **Exit 1 (blocking)**: a URL with credentials (userinfo before `@` or secret
  query/fragment tokens such as `token`, `api_key`, or `X-Amz-Signature`;
  runtime template placeholders like `${API_KEY}` are exempted), or running on
  detached `HEAD` / the default branch without `--scan-only`.
- **Exit 2 (usage / git error)**: bad CLI arguments, missing `--base` ref, or
  non-git directory (never treat exit 2 as a credential finding).
- **Exit 3 (warnings)**: changes to built output, lock files, or uncommitted
  working-tree edits not yet committed.
- **`tier`**: `small` or `large`, from diff size, as a check on step 1.

Anything a scanner or this check finds that was ever committed must come out of
branch history too—rewrite history only on your own unmerged topic branch and
tell the owner before any `--force-with-lease` push. A secret that was ever
pushed counts as leaked: tell the owner immediately.

Also read the diff and PR text yourself: no unapproved email addresses,
home-folder paths, private names, internal hostnames, client details, or
private notes.

## 5. Write and (only if requested) publish the PR

- **Title**: what changed for a user, in plain words.
- **First lines**: what changed, why, and anything the reviewer must do.
- **Then**: the safety line, the fix label, the checks you ran and their
  results, and anything you could not check. For a larger change, link the
  spec.
- **Rebuilding an outside report (`asi-open-source`):** work only in a trusted
  internal checkout containing your independently implemented fix, and include
  a `Co-authored-by:` trailer (when permitted) plus a link to the external
  issue or reference PR.

**Publish gate:** If the user asked only to draft or write up the change for
review, present the spec or PR title/body locally and **stop**. Run `git push`
and open the remote PR only when publication to the named repository was
explicitly requested or confirmed (using `gh pr create`, `glab mr create`, or
your host's push-URL fallback). Give the owner the link with the checks and the
safety line. Never merge unless the owner explicitly asked you to.
