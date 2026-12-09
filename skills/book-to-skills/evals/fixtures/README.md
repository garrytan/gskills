# Subject Fixture Boundary

Subject workspaces for `book-to-skills` evaluations receive only runtime-materialized synthetic books, Stage-1 chunks, verified atoms, digests, and installed distilled skills produced by `../build-corpus.mjs`.

Generator specifications (`corpus-specs.json`) and contract-test golden/invalid records live in `../spec-data/` so public runners that stage `evals/fixtures/` into subject sandboxes never expose plaintext OCR source text or reference answers.
