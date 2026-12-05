# Routing rows for the scheduled-jobs and agent-upkeep sets

One file per skill, in the bench's row shape (see [bench/README.md](../../README.md#rows)). These skills are in the optional sets `scheduled-jobs` and `agent-upkeep` in [sets.json](../../../sets.json), so their rows count only in the bench's second table, run with `--sets scheduled-jobs,agent-upkeep`.

Held-out rows (ids ending `-h<n>`) were written by GPT-6.2 Sol from a one- or two-sentence statement of each skill's purpose, without seeing the skill's description or trigger phrases; half of them are phrased as a task a person would type (`source: task-list`).

Dev rows (ids ending `-d<n>`) are written from the skill's own triggers and are for tuning only.

Four skills (cronify, cron-script-first, cron-feedback-loop, system-load) had their descriptions and trigger phrases rewritten once after a first measurement, where each missed the per-skill bar in at least one setup. Their first held-out rows were moved to dev, and fresh held-out rows (ids ending `-f<n>`) were written the same way before they were measured again.
