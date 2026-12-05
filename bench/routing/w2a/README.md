# Routing rows for the memory skills (wave w2a)

Bench rows for the skills that store, ingest and connect the user's notes, in the bench's row shape (see [bench/README.md](../../README.md)). One file per skill, plus `no-skill.jsonl` for requests that should load no skill.

- Held-out rows (`-h` ids) were written by a model from a different family (`writer`) that was given only each skill's purpose in a sentence or two, never its name's trigger phrases or its description.
- Dev rows (`-d` ids) were written alongside the skills and may contain trigger phrases; tune triggers on these only.
- Counted numbers use held-out rows only.
