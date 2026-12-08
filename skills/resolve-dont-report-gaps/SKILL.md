---
name: resolve-dont-report-gaps
version: 1.0.0
description: |
  When you are about to warn about a gap in your own setup that you could fix
  yourself (an ID nobody looked up, a stale setting, a moved file, a broken
  reference, a value you could find), fix it in the same turn and report it as
  fixed. A warning you have written twice is a to-do you keep postponing in
  public. Only report without fixing when the fix needs the user's decision,
  money, or access you don't have.
triggers:
  - "stop flagging it and fix it"
  - "you keep warning about the same thing"
  - "just look it up yourself"
  - "why didn't you fix that"
  - "fix the gap instead of reporting it"
  - "that warning keeps showing up"
tools:
  - exec
  - read
  - write
  - search
  - query
mutating: true
proactive: event
audience: owner
---

# Resolve, don't report: fix the gaps you can fix

Re-printing a fixable warning looks like diligence and is the opposite. "The
new channel's ID still hasn't been found", "the feed address is stale", "the
config still points at the old folder": if one search, one grep or one edit
would settle it, settling it is the job.

## The rule

Before you write that something in your own tooling, configuration or data is
missing, unknown, stale or broken, ask: **can I resolve this now with the
tools I have?** Usually yes. Then:

1. Resolve it.
2. Check that the fix works.
3. Tell the user it was fixed, in one line, with what changed.

Apply this without being asked. The second time you are about to type the
same warning is the signal to stop typing it and fix it.

## Habits that keep a gap open

- **Assuming the user is the blocker.** "Waiting for you to set it up" is a
  guess until you've checked. Look first; it may already exist.
- **One empty result read as absence.** A list call that returns nothing, a
  search capped at 200 results, a lookup that skips private items: none of
  these proves the thing isn't there. Try a second method before you conclude
  it doesn't exist.
- **Treating a known gap as a status line.** A daily report that carries the
  same warning every day is a sign the agent writing it stopped trying.

## Typical fixes

| Gap | Resolve it by |
|---|---|
| A missing ID (a channel, a folder, a calendar, a project) | Search for it by name. If a list call won't show it, search messages or items in it; a link to any one of them usually contains the ID. |
| A stale value written in several places | Find every copy (`grep -rn '<old value>' scripts/ skills/ config/`), update the live ones, leave history and logs alone. |
| A moved file or broken link | Find where it went (`git log --follow -- <old path>`, a search by file name), then update the reference. |
| A missing small setting with an obvious value | Set it, and say what you set. |

Keep unasked fixes to changes you can undo: note the old value, edit a copy
or a branch where you can, and swap it in only after the check below. After
the fix, check that the new value actually works (read one item from
the channel, open the file, run the command once). Don't swap one unchecked
value for another.

## When reporting is right

Report instead of fixing, and say what you tried and what is blocking, when:

- the fix is a decision only the user can make (a policy, a choice between
  two real options, anything they would want a say in);
- it costs money, sends something, deletes something or publishes something;
- it needs access or credentials you genuinely don't have;
- it is risky or expensive enough that a quick yes first is worth it.

Then the report carries a recommendation, not a bare warning.

## Hardening notes

- **Owner-only backups and secret redaction:** Before editing local config, copy the original to an owner-only `0700` backup directory outside git checkouts and drop-in config folders with mode `0600` (excluding `*.bak-*` from live scans). Never print raw credentials in status lines—log `(value redacted)`.
- **Cross-directory rename detection:** Use `git log -M --diff-filter=R --name-status --format=%h -n 500 -- ":/"` so moved files are found even when running from a subdirectory, and pass search needles via `process.argv` instead of shell interpolation.
