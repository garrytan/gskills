# gskills hooks

GBrain's skill resolver shows the agent a short list of skills that fit each request. Two things it does not yet do on Claude Code and Codex are show a fixed set of always-available skills on every turn (pins) and give the agent a brief at the start of a session. gskills adds its own two hook entries to do both until GBrain does:

- **UserPromptSubmit** prints the pinned block: the skills your initiative level pins, plus the rule that the agent asks before it sends, spends, deletes or publishes anything. From level 2 up the rule is printed even when none of the pinned skills is installed.
- **SessionStart** prints the session-start brief: the skills your level runs when a session starts. It prints no brief when a session is resumed. Before the brief, at every level, it saves your own skills to your history in `~/.gskills/mine`, in about a second (up to two and a half where git is slow), and adds one line about what it saved, held back or couldn't save ([Your own skills](../docs/install.md#your-own-skills)). A save that fails, or is skipped because another gskills command holds the lock, never stops the brief.

To keep recurring wakes quiet when nothing is new, **SessionStart** tracks recently surfaced briefs and proactive alerts (`mine`, `follow`, and Codex held-out notices) in `~/.gskills/private/session-notified.json` (mode `0600`, directory `0700`, capped at 64 entries, shared across sessions for that `GSKILLS_HOME`). The ledger stores only SHA-256 fingerprints, kinds, harnesses, UTC timestamps, and generated summary labels (such as `level-2:skills-1` or `held:codex:1`) — never skill names, raw prompts, file contents, paths, secrets, or personal data. Entries are written only after hook output completes. Within the 24-hour quiet window (override with `GSKILLS_NOTIFIED_QUIET_MS`; set `0` to disable suppression), identical consecutive alerts are suppressed, and a repeat level 2 or 3 session-start brief on the same UTC day with the same brief config tells the agent it already briefed earlier today and should stay quiet unless something new changed. Any state change (including A→B→A transitions) or quiet-window expiry surfaces alerts fresh again; the level 2/3 brief also resets on a new UTC day. If the ledger is missing, unreadable, corrupt, or not a regular file (such as a symlink or FIFO), the hook fails open and prints normally; if writing is busy or blocked, output still completes without blocking. `gskills uninstall` removes the ledger cleanly; `UserPromptSubmit` and `PostToolUse` never read or write it.

Both print the `hookSpecificOutput.additionalContext` JSON that Claude Code and Codex read, always exit 0, and print nothing if anything is missing, so they never hold up a turn.

The installer writes them into `~/.claude/settings.json` (marked `"_gskills": "gskills-hooks-v1"`) and `~/.codex/hooks.json`, and trusts the Codex entries in `~/.codex/config.toml` the way Codex requires. `gskills level <0-3>` changes which skills they show; `install.mjs --rollback` removes them. If an entry goes missing or stops working, `gskills status` and `gskills level` print a warning naming the harness; run `install.mjs` again from your gskills checkout to put the hooks back.

| Level | Name | Pinned every turn | At session start |
| --- | --- | --- | --- |
| 0 | quiet | nothing | nothing |
| 1 | assist | always-on skills | nothing |
| 2 (default) | proactive | always-on skills | session-start skills |
| 3 | chief of staff | always-on skills | session-start skills, including those marked level 3 |

A skill's class comes from `proactive:` in its SKILL.md frontmatter (`always-on`, `event`, `session-start` or `on-request`, the default), and an optional `level:` raises the lowest level that uses it. The mapping lives in [levels.json](../levels.json).

Status: the tests show both blocks reaching the model's input on Claude Code and Codex, using a local stand-in for the model API. A real model acting on them was checked once on each harness: Claude Code with Claude Opus 5.5 named the pinned and session-start skills and loaded one through its Skill tool, and Codex with GPT-6.2 Sol followed both blocks during ordinary tasks without being told which skill to use. So `delivery_verified` in [levels.json](../levels.json) is true for both. A harness marked false there gets an "experimental" note at levels 1 to 3.
