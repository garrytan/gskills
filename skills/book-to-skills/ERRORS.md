# book-to-skills Error Codes

Every helper script under `scripts/` follows `lib/skill-cli.mjs` uniform exit codes (`0` OK, `1` runtime/error, `2` usage/config, `3` warnings/degraded, `4` unavailable/lock/drift, `5` findings/gate failure) and emits structured JSON with `--json`.

| Code | Exit | Cause | Recovery |
|---|---:|---|---|
| `GSKILLS_BOOKS_USAGE` | 2 | Missing required flag, invalid `--run-id`, or malformed arguments. | Re-run with `--help` and supply the required flags. |
| `GSKILLS_BOOKS_GIT_WORKTREE_REFUSED` | 2 | Target book root or state directory lies inside a tracked git worktree (not git-ignored). | Move books outside git or set `GSKILLS_BOOKS_DIR` / `--root` to a non-git or git-ignored path. |
| `GSKILLS_BOOKS_PATH_COLLISION` | 2 | Generated output path (`digests/`, `library.md`, `atoms/`) resolves to a read-only source file. | Keep source books under `sources/<shelf>/` or an external folder separate from generated outputs. |
| `GSKILLS_BOOKS_PATH_TRAVERSAL` | 2 | Path resolves outside the configured root via `..` or symlink traversal. | Keep all inputs inside `<book-root>` and avoid symlink escapes. |
| `GSKILLS_BOOKS_REDIRECT_ESCAPED` | 2 | `.redirect.yaml` target escapes the configured book root. | Point `.redirect.yaml` strictly inside `<book-root>`. |
| `GSKILLS_BOOKS_TRACE_PATH_ESCAPED` | 2 | `--trace` `original_source_ref` resolves outside the configured book root. | Rebind the source file inside `<book-root>` with `--relink <shelf/slug> --path <new-path>`. |
| `GSKILLS_BOOKS_ENCRYPTED` | 2 | EPUB contains `META-INF/encryption.xml` DRM or PDF is encrypted/password-locked. | Supply an unencrypted DRM-free copy you own; this pipeline never bypasses DRM. |
| `GSKILLS_BOOKS_UNSUPPORTED_FORMAT` | 2 | Input file extension or magic bytes do not match supported formats (`.epub`, `.pdf`, `.md`, `.txt`). | Supply a supported EPUB, PDF, Markdown, or plain-text book. |
| `GSKILLS_BOOKS_SOURCE_TOO_LARGE` | 2 | Input book exceeds the bounded size ceiling. | Split the book volume or raise the explicit input ceiling. |
| `GSKILLS_BOOKS_OCR_UNAVAILABLE` | 4 | PDF failed the per-page garble/density gate, and neither `ocrmypdf` nor `pdftoppm`+`tesseract` (`eng`) is runnable. | Run `gskills doctor` and install the printed OS packages (`poppler`, `tesseract` + `eng`, optionally `ocrmypdf`), or pass `--no-ocr` for text-only PDFs. |
| `GSKILLS_BOOKS_GARBLE_AFTER_OCR` | 4 | Post-OCR PDF pages still fail the hard encoding/garble gate. | Inspect the scan quality, raise DPI, or supply a cleaner source PDF. |
| `GSKILLS_BOOKS_LIMIT_EXCEEDED` | 4 | Extraction or OCR exceeded timeout, output cap, or live scratch disk quota. | Split the PDF, lower OCR DPI, or raise `--ocr-timeout-ms`. |
| `GSKILLS_BOOKS_UNREADABLE` | 4 | Malformed EPUB/PDF container or unreadable source file. | Verify the file integrity and retry Stage-1 ingest. |
| `GSKILLS_BOOKS_QUEUE_LOCKED` | 4 | Another run holds a live unexpired lease on this book store. | Wait for `expires_at`, confirm the holder stopped, then run `--release --lease <id>` or `--force-release --expected-lease <id>`. |
| `GSKILLS_BOOKS_LEASE_LOST` | 4 | Lease expired or was taken over before `--heartbeat`, `--release`, or `--mark-done`. | Re-claim with `--claim --resume <shelf/slug>` and re-verify before `--mark-done`. |
| `GSKILLS_BOOKS_LEASE_MISMATCH` | 2 | Verification receipt slug or `original_source_sha256` disagrees with the leased book or Stage-1 manifest. | Pass the matching verification receipt for the leased book or re-ingest/re-verify. |
| `GSKILLS_BOOKS_SOURCE_DRIFT` | 4 | Source book bytes changed or vanished on disk mid-lease before `--mark-done`. | Restore or `--relink` the source file, re-run Stage-1 ingest and verification, then re-commit. |
| `GSKILLS_BOOKS_SOURCE_CHANGED` | 4 | Source file kept mutating across retry attempts while hashing. | Wait for file sync/copy to settle and rerun `--claim` or `--mark-done`. |
| `GSKILLS_BOOKS_LOCK_CORRUPT` | 4 | Queue lock file holds corrupt JSON. | Inspect the active process, remove or replace the damaged lock file safely, and retry. |
| `GSKILLS_BOOKS_MUTEX_TIMEOUT` / `GSKILLS_BOOKS_MUTEX_LOST` | 4 | Serialized `.break` mutex could not be acquired or expired during mutation. | Retry the command once concurrent queue operations settle. |
| `GSKILLS_BOOKS_LIBRARY_CONFLICT` | 4 | Existing `library.md` or `library-private.md` lacks byte-0 generated frontmatter (`subtype: book-library` + `dream_generated: true`). | Rename or move the hand-authored file before running `--mark-done` or `--retry`. |
| `GSKILLS_BOOKS_NO_VERIFIED_ATOMS` | 5 | `--mark-done` refused a verification receipt with `0` verified atoms or `> 50%` rejection rate. | Fix Stage-2 extraction/verification failures or pass `--allow-empty --reason <why>`. |
| `GSKILLS_BOOKS_INVALID_RECEIPT` / `GSKILLS_BOOKS_INVALID_DIGEST` | 2 | Malformed verification receipt or digest frontmatter. | Re-run Stage-3 verification and pass the emitted JSON receipt. |
| `GSKILLS_BOOKS_APPROVAL_MISMATCH` / `GSKILLS_BOOKS_APPROVAL_CONFLICT` / `GSKILLS_BOOKS_APPROVAL_NOT_FOUND` | 2 | Approval/resume arguments disagree with or cannot find the run's immutable preflight binding `(original_source_sha256, stage, max_chunks)`. | Run a fresh `--preflight` with a new `--run-id` and approve it before resuming. |
| `GSKILLS_BOOKS_NOT_QUALIFIED` | 5 | Stage-4 distillation requires `>= 5` verified actionable technical atoms (`principle \| heuristic \| framework \| failure_mode`). | Keep the book at Stage 3 (digest + atoms) unless further chapters yield `>= 5` verified actionable atoms. |
| `GSKILLS_BOOKS_TRACE_SOURCE_MISSING` | 4 | Source book moved or disappeared on disk during `--trace`. | Degrade to `digest_slug` or rebind the file with `--relink <shelf/slug> --path <new-path>`. |
| `GSKILLS_BOOKS_TRACE_HASH_MISMATCH` | 4 | Source book bytes or `normalized.txt` no longer match the atom's recorded `original_source_sha256` / `normalized_sha256`. | Degrade to `digest_slug` or re-ingest the new edition cleanly. |
| `GSKILLS_BOOKS_SOURCE_MISSING` / `GSKILLS_BOOKS_NOT_FOUND` | 4 | Named book slug, manifest, or atom JSON was not found in the active store. | Inspect available books with `--list` and check `--root` / `GSKILLS_BOOKS_DIR`. |
