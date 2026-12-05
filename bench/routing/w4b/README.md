# Routing rows for the optional sets writing, exports, comedy, self-host, video and events

One file per skill, in the bench's row shape (see [bench/README.md](../../README.md#rows)). These skills are in optional sets in [sets.json](../../../sets.json), so their rows count only in the bench's second table, when their set is installed.

Held-out rows (`-h` ids) were written by GPT-6.2 Sol from the skill's folder name and a one-sentence statement of its purpose, without seeing its description, body or trigger phrases; most are phrased as a task a person would type (`source: task-list`).

Dev rows are for tuning only. `-d` rows are the skill's own trigger phrases. `-r` rows are earlier held-out rows from the same writer, moved to dev when the skill's description or triggers were rewritten; the skill was then judged on a fresh batch of held-out rows.
