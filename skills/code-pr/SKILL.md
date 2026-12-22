---
name: code-pr
version: 1.0.0
description: |
  Open a pull request someone can review and merge with confidence. Sorts the
  change into a small fix (code goes straight in) or a larger change (a full
  written spec first), runs the checks before anything is pushed, names the
  one fact that makes the change safe and how far it was proven, and checks
  every outgoing commit for logins in URLs, with a secret scanner such as
  gitleaks for keys and tokens.
  Works with any coding agent and any git host.
triggers:
  - "open a pull request"
  - "make a PR"
  - "file a PR"
  - "PR this fix"
  - "submit a code change"
  - "write up this change for review"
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

Work locally by default. For a description, review or plan, return just that.
Commit, push or open a PR only as far as the user requested or approved.
A commit isn't a push; a push isn't a PR. Don't ask twice. “Open this PR”
from the user who said “don't publish” permits that PR once, not a merge,
deployment or release. Other limits still apply. If a prerequisite is outside
the approved scope or the target is unclear, ask first.

If your setup already has a shipping workflow (a `/ship` or `/review` command,
a repository's own contributing guide), follow it; this skill fills the gaps
and never overrides a repository's own rules.

## 1. Small fix or larger change?

Decide before writing anything.

- **Small fix**: about 50 changed lines or fewer, in at most three files, with
  an obvious cause. A missing guard, a wrong filter, a typo, a threshold.
  Write the code, add a test unless the change is trivial, and prepare the PR locally.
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
   expected outputs, plus the edge cases.
7. **How to reproduce**: commands, step by step.

## 2. Make the change well

- **Change the source, not the built output.** Never hand-edit `dist/`,
  minified files or generated code; change what generates them and rebuild.
- **Fix every call site.** When you change how something is called, search
  for every caller and update them in the same PR.
- **When authorized to commit**, stage files by name, not everything in the
  folder, and keep unrelated edits out.
- **Use the user's own git sign-in.** Never put a token in a remote address
  or a command line; if a push is refused for access, say so and stop.

## 3. Check before anything is pushed

Nothing is pushed or marked ready until these pass on the branch:

1. **Build and typecheck** clean, with the repository's own commands.
2. **Tests**: the new test and the existing tests for every file you touched.
   New behaviour ships with a test.
3. **Read your own diff** against the base branch, looking hardest at: data
   writes and migrations; two things running at once; text from a model or a
   web page treated as trusted; strings passed to a shell; and every place
   that reads a value you added or renamed, including code outside the diff.
4. **A second opinion** when one is available: another model or reviewer
   reading the same diff. It adds to your own read; it never replaces it.

Fix what's mechanical before pushing. Anything that needs a decision goes to
the owner in the PR body.

### Name the fact that makes it safe

Every change has one fact that, if true, makes most of the scary cases
impossible ("this only deletes cache entries that have already expired").
Name it, and say how far down this ladder you proved it:

1. **Asserted**: you said so. Worth nothing alone.
2. **Pointed at**: a real file and line, or the library's own source.
3. **Traced**: you walked the failure case step by step and it can't happen.
4. **Executed**: a test or script runs the real code and fails loudly if the
   fact is wrong.
5. **Seen live**: observed in the running app or service.

Below level 4 it's `unproven`; don't round up. Write it in the PR body as
`Safety: <fact> (level N: <evidence>)`.

Also say whether the fix is **symptomatic** (it treats the effect, such as a
longer timeout) or **fundamental** (it removes the cause). A symptomatic fix
names when it would come back and what to watch.

The ladder and the fix label come from the blast-radius and systems-thinking
skills in [Parcha-ai/parcha-skills](https://github.com/Parcha-ai/parcha-skills)
(MIT licence, Parcha Labs), rewritten here.

## 4. Scan before you push

Run a dedicated secret scanner over the commits you are about to push, not
just the final diff: a key added in one commit and deleted in the next is
still pushed. [gitleaks](https://github.com/gitleaks/gitleaks) is one:

```bash
gitleaks git --log-opts="origin/main..HEAD"
```

If the repository has its own scanner or hook, use that. If none is
installed, read every added line yourself for keys, tokens and passwords,
and say in the PR that no scanner ran.

Then:

```bash
node skills/code-pr/scripts/prepush.mjs --base origin/main
```

It reads the lines your branch adds (in each commit, including any line a
merge adds that neither side had, and in the final diff),
its commit messages and its branch name, and reports:

- **Blocking** (exit 1): an address with a name or password before the @,
  such as a remote with a token in it.
- **Warnings** (exit 3): a change to built output or a lock file. Keep it
  only if it belongs.
- **tier**: small or large, from the size of the diff, as a check on step 1.

Anything a scanner or this check finds that was ever committed must come out
of the history too, and a secret that was ever pushed counts as leaked: tell
the owner.

Also read the diff and the PR text yourself: no email addresses or home-folder
paths that aren't meant to be public, no private names, internal hostnames,
client details or anything from the user's private notes. Describe the
problem in general terms ("a service with about 100,000 records") instead.

## 5. Write the PR

- **Title**: what changed for a user, in plain words.
- **First lines**: what changed, why, and anything the reviewer must do.
- **Then**: the safety line, the fix label, the checks you ran and their
  results, and anything you could not check. For a larger change, link the
  spec.

Return the text unless the user asked to open the PR. If authorized, open it
after the checks and give the owner the link with the checks and the safety
line. Don't merge it yourself unless the owner asked you to.
## Hardening notes

- **Scope & anti-triggers:** Standalone (`git`, Node.js 20.11+, host CLI such as `gh`/`glab`, optional `gitleaks` 8.19+ or repo secret scanner). Not for triaging/rebuilding outside PRs (`asi-open-source`), setting up git worktrees (`repo-dev`), or planning behaviour-preserving structural refactors (`refactor`).
- **Pre-push hygiene:** Always work on a topic branch (never push directly to the default branch). `node <this skill's folder>/scripts/prepush.mjs` checks outgoing diffs, commit messages, and the branch name for credential-bearing URLs or secret query parameters, warns on built output, blocks pushes from the default branch, and prints diff tier (`small` vs `large`); check `git status` before pushing to verify clean working-tree state.
- **Evidence before merge:** State the exact verification command run, what passed, and any unverified paths in the PR summary; never fabricate test results or bypass repository-specific shipping rules.
