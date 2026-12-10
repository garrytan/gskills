# diligence-table error reference

Structured review aid only; not legal advice.

`scripts/legal-check.mjs` uses the shared `gskills` exit-code contract (`lib/skill-cli.mjs`):

| Exit | Meaning |
| --- | --- |
| `0` | Clean scan or citation verification passed with zero errors and no threshold findings. |
| `1` | Runtime or unexpected I/O error (scrubbed trace written under `GSKILLS_TRACES_DIR` or `~/.gskills/traces/`). |
| `2` | Usage error, report JSON/schema validation error, symlink escape refusal, or `--out` destination already exists without `--force`. |
| `3` | Completed with advisory warnings (risk signals detected without `--fail-on` trigger, or undefined capitalized terms in source). |
| `4` | Input exceeds safety size/file cap (`10 MiB` per document, `200` files / `50 MiB` per batch). |
| `5` | Citation verification failed (hallucinated quote, span mismatch, wrong section, unexpected quote on `not_found`, missing diligence row/column) or risk findings met `--fail-on`. |

## Coded errors

- **`gskills_legal_usage`** (exit `2`): Missing or unknown subcommand/flag. Run `node scripts/legal-check.mjs --help`.
- **`gskills_legal_schema_invalid`** (exit `2`): Report JSON failed `diligence` schema validation (see JSON `pointer`, `expected`, and `received` in error context; `disclaimer` must state `not legal advice`).
- **`gskills_legal_source_not_found`** (exit `2`): The `--source` file or directory does not exist or is unreadable.
- **`gskills_legal_report_invalid`** / **`gskills_legal_report_too_large`** (exit `2` / `4`): The `--report` path is not a regular JSON file or exceeds the 10 MiB cap.
- **`gskills_legal_source_invalid`** (exit `2`): The `--source` path is not a regular `.txt`/`.md` file or directory.
- **`gskills_legal_symlink_escape`** (exit `2`): A symlink inside `--source` points outside the declared source root.
- **`gskills_legal_no_documents`** (exit `2`): No `.txt` or `.md` files were found inside the `--source` directory.
- **`gskills_legal_report_not_found`** / **`gskills_legal_report_invalid_json`** (exit `2`): The `--report` file could not be read or parsed as JSON.
- **`gskills_legal_dest_exists`** (exit `2`): The `--out` path already exists; pass `--force` to overwrite or pick a new path.
- **`gskills_legal_source_too_large`** / **`gskills_legal_batch_too_many_files`** / **`gskills_legal_batch_too_large`** (exit `4`): Input exceeded safety limits; split documents into smaller text batches.

## Verification error codes (exit `5` payload)

- `quote_not_verbatim`: `quote` does not match `source.slice(span[0], span[1])` character-for-character.
- `span_out_of_range` / `invalid_span`: `span` is not a valid `[start, end]` offset pair inside the document.
- `section_mismatch` / `section_unknown`: Declared `section_id` does not exist or does not contain `span`.
- `quote_on_not_found` / `missing_searched_sections` / `unknown_searched_section`: Absent clause (`status: "not_found"`) carried an unexpected quote or omitted valid `searched_sections`.
- `missing_document_row` / `duplicate_document_row` / `missing_column`: Diligence matrix omitted a source contract or required column.
