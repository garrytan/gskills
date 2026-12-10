# Eval Fixtures

This directory intentionally holds no plaintext reference answers, corpus specifications, or contract golden records.

All generator specifications (`corpus-specs.json`) and offline contract test goldens (`probe-v1-golden.json`, `probe-v1-invalid.json`) live under `../spec-data/` so public eval runners that copy `evals/fixtures/` into subject sandboxes never expose withheld reference data.

When running public `gskills-eval run --skill book-to-skills`, the runner executes `../stage-fixtures.mjs` on the host to materialize the 3 clean-room engineering manuals (`cryo-manifold-ops.epub`, `vesper-pdn-handbook.pdf`, `granite-kv-handbook.md`) into `fixtures/manuals/` inside the staged trial fixtures directory without copying `../spec-data/`.

Locked v1 task files (`../tasks/*.json`) and moved contract records retain `"fixture": "fixtures/corpus-specs.json"` as a legacy pre-move reference so the preregistered 68-task bundle SHA-256 (`9226b715bf50261d754967d7ebedb8c3e1e896569f911afaf0aff168549fe784`) remains byte-identical.
