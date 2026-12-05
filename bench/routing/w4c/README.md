# Routing rows for the optional sets publishing-checks, documents, media and coding

One file per skill, in the bench's row shape (see [bench/README.md](../../README.md#rows)), plus `no-skill.jsonl` for messages that should load no skill. These skills are in optional sets in [sets.json](../../../sets.json), so their rows count only in the bench's second table, when their set is installed.

Held-out rows (`-h` ids) were written by GPT-6.2 Sol from a one-sentence statement of each skill's purpose, without seeing its name, description, body or trigger phrases. Half are phrased as a task a person would type (`source: task-list`) and half describe the job directly (`source: skill-text`).

Dev rows (`-d` ids) come from the skill's own `routing-eval.jsonl` and are for tuning only.

compendium-format's description was rewritten after its held-out misses were read, so its held-out score is optimistic.

No other skill's description or trigger phrases were rewritten after a held-out measurement.
