---
name: refactor
version: 1.0.0
description: "Tidy a codebase without breaking it, and only with the owner's say-so. Scans for the largest files, the longest functions and copied blocks, reports the few changes worth making with their risk, and waits for a yes. Before removing anything that looks dead or odd, finds out why it's there. Behaviour stays the same, tests run before and after, one change per commit."
triggers:
  - "refactor this"
  - "clean up this codebase"
  - "find duplicate code"
  - "what needs refactoring"
  - "code health check"
  - "dry up the code"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env: []
hardening_docs:
  - hardening.md
---

# Refactor: report first, change only what's approved

A refactor changes how code is organised, never what it does. The owner
decides what changes; your job is to find the candidates, explain them
honestly and carry out the approved ones safely.

## 1. Scan

```bash
node skills/refactor/scripts/scan.mjs path/to/project --top 10
```

It reads the project's code files (the ones git tracks, skipping
`node_modules`, build output and vendored folders) and reports, as JSON:

- **largest_files**: files by line count. Big files often hold several jobs.
- **longest_functions**: for JavaScript, TypeScript, Python, Go, Rust and
  other brace languages. Long functions are where bugs hide.
- **duplicate_blocks**: runs of six or more matching lines (`--min-lines`
  to change), ignoring blank lines, imports and lone brackets.

It changes nothing. The numbers are leads, not verdicts: a 400-line file of
plain data is fine, and two similar blocks may be meant to change apart.

Then read the code around each lead. Also look for what the scan can't see:
code nothing calls, local copies of something the project already has a
shared helper for, shared code with no tests.

## 2. Chesterton's fence

Before you propose removing or merging anything that looks dead, odd or
duplicated, find out why it exists:

- `git log -S '<a distinctive line>'` and `git blame` for when and why it
  came in; read that commit's message.
- Search for every caller, including scripts, scheduled jobs, config files
  and docs that run it.
- Look for a comment, a test or an issue that explains the strange part.

Odd code is often evidence of a constraint: a platform bug, a deliberate copy
so a part can be installed alone, a guard against a past incident. Put the
reason in the report. If you can't find one, say so, and treat removal as a
question for the owner, not a cleanup.

## 3. Report and ask

Show the owner three to five changes worth making, most valuable first. For
each:

1. **What's wrong**, with file and line.
2. **The change**: extract, merge, split, delete or rename.
3. **Why it's there now**, from step 2, or "no reason found".
4. **Risk**: safe tidy-up (a rename, a pure extraction with tests) or
   structural (changes how parts depend on each other).
5. **How it will be checked**: which tests cover it, or that a test must be
   written first.

Then stop and wait. Change nothing until the owner picks items. "Refactor
this" is a request to look, not approval for every change you find.

## 4. Make the approved changes

For each approved item, one at a time:

1. Run the tests that cover the code. If none do, write a test that pins the
   current behaviour first, and commit it on its own.
2. Make the one change. Behaviour must stay exactly the same: same outputs,
   same errors, same side effects. A bug you notice goes in the report as a
   separate item; don't fix it inside a refactor.
3. Update every caller and every doc that names what moved.
4. Run the same tests again. They must pass without being edited.
5. Commit that one change, with a message saying what moved and why.

Finish with a short summary: what changed, lines removed, functions merged,
tests run, and anything you left alone and why.

See [hardening.md](hardening.md).
