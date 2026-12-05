# Routing rows for the work-habits set

One file per skill, in the bench's row shape (see [bench/README.md](../../README.md#rows)). Most of these skills are in the optional set `work-habits` in [sets.json](../../../sets.json), so their rows count only in the bench's second table, run with `--sets work-habits`. Two of them, `tool-loop-breaker` and `live-state-check`, are in the default set and pinned on every turn at levels 1 to 3, so their rows count in the main table.

Held-out rows (ids ending `-h<n>`) were written by GPT-6.2 Sol from a one- or two-sentence statement of each skill's purpose, without seeing the skill's description or trigger phrases; half of them are phrased as a task a person would type (`source: task-list`). One held-out row (business-hours-lookup h3) had its first three words changed from a family reference to "We want to" so it passes the repository's owner-phrasing check; nothing else was edited.

Dev rows (ids ending `-d<n>`) are written from the skill's own triggers and are for tuning only.

One skill (outbound-link-unwrap) had its description and trigger phrases rewritten once after a first measurement, where it missed the per-skill bar in one setup. Its first held-out rows were moved to dev, and fresh held-out rows (ids ending `-f<n>`) were written the same way before it was measured again.
