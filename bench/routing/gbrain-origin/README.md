# Routing rows for copied GBrain skills

Some skills that gskills copies unchanged from GBrain ship without a `routing-eval.jsonl` of their own. Their folders must stay byte-identical to GBrain's, so their routing rows live here instead, one file per skill, in GBrain's routing-eval shape: `{"intent", "expected_skill"}`, with `expected_skill: null` for a request that should load no skill. Lines starting with `//` are comments.

Each positive intent contains at least one of the skill's trigger phrases. When GBrain adds a `routing-eval.jsonl` to one of these skills, the copy in `skills/` carries it and the file here is removed.
