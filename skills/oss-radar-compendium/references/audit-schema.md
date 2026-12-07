# OSS radar: schemas, tables and errors

Everything `scripts/radar.mjs` checks, in one place. `node radar.mjs --help`
prints the same command synopsis.

## State layout

All state lives under the `--state-dir` you choose (for example
`~/.local/state/oss-radar`), partitioned per target so two targets never
share a mutable file:

| Path | What it holds |
|---|---|
| `locks/<target>.lock.d/owner.json` | Lease lock: token hash, host, lease expiry, optional holder PID. |
| `targets/<target>/dispositions.jsonl` | One row per `(repo, idea_slug)`: proposed, adopted, planned, deferred or rejected. |
| `targets/<target>/delivery-ledger.jsonl` | One row per delivery stage checkpoint. |
| `snapshots/<target>.json` | Weekly audit history, including unchanged repositories; written after the delivery entry. Single-repo deliveries leave it alone. |
| `evidence-cache/<sha256(repo)>/<sha>.json` | Facts for an immutable `(repo, commit)`, shared by targets. |
| `traces/` | Redacted stack traces for unexpected failures. |

Every state file carries `schema_version: 1`. A newer version is refused
(`ORC_STATE_SCHEMA`). Readers warn and skip a torn final JSONL line. The
next locked write moves it to `<file>.corrupt-<time>`; a malformed line elsewhere fails
closed (`ORC_STATE_CORRUPT`).

## Locks

`lock acquire` publishes `owner.json` atomically (written in a temporary
folder, then renamed into place) and prints the token once, or writes it to
`--token-out` with mode 0600. `renew`, `release`, `disposition upsert` and
live `deliver` read the token from `--token-file` (must not be readable by
other users) or `--token-stdin`; `--token` on the command line is refused.
Renewal and stale-lock reclaim are serialized, so a renewing holder is never
evicted mid-renewal. A lock is reclaimed only after its lease expires and,
when a holder PID on this host was recorded, only when that process is gone.
Live `deliver` re-checks the lease before every write.

## Facts (`inspect`, `facts`)

| Field | Meaning |
|---|---|
| `inspection_status` | `ok`, `inaccessible`, `timed_out`, `rate_limited`, `private`, `unauthenticated`. |
| `inspection_completeness` | `complete` (pinned tree and selected reads finished), `truncated` (GitHub cut the tree), `capped` (tree entry limit), `reads_incomplete` (missing or capped reads), `failed`. |
| `attempt_id` | Identifies one inspection attempt, including failed ones. |
| `tree_paths` | Every file in the pinned tree: proves a path exists. |
| `read_blobs` | Files actually read, with line counts: the only files a content claim may cite. |
| `test_files`, `eval_benchmark_paths`, `ci_workflow_paths` | Path-pattern matches over the tree. |
| `detected_license_spdx` | GitHub's detected SPDX id (`NONE` when absent). |
| `blobs_skipped_license` | `true` when `inspect` skipped source blob reads because the detected licence is not on the permissive allowlist (`ip_risk !== 'clean'`). |
| `injection_markers` | Lines in read files that address an AI reader with instructions. |

A truncated, capped or failed inspection is never treated as unchanged by
`delta`; it is queued again next run.

## Worker JSON

One object per audited repository:

```json
{
  "schema_version": 1,
  "repo": "example-org/example-repo",
  "sha": "<40-hex commit from facts.json>",
  "lane": "A",
  "idea_slug": "held-out-eval-harness",
  "access_status": "ok",
  "verdict": "P1",
  "skip_reason": null,
  "evals": { "tier": 2, "rationale": "Dev-set eval only." },
  "license_spdx": "MIT",
  "ip_risk": "clean",
  "ip_policy": "safe-reference",
  "prompt_injection_detected": false,
  "deterministic_mechanism": false,
  "baseline_delta": { "gap_verified": true, "working_tree_only": false, "note": "Target lacks a held-out split." },
  "evidence": {
    "author_reported": ["Claims 12% gain"],
    "source_inspected": [{ "claim": "Eval reads a fixed split", "url": "https://github.com/example-org/example-repo/blob/<sha>/evals/run.py#L10-L24" }],
    "independently_reproduced": "none"
  },
  "links": ["https://github.com/example-org/example-repo/blob/<sha>/README.md"],
  "summary": "One line for the executive verdict."
}
```

- `verdict`: `P0` (steal now), `P1`, `P2`, `Skip`, `Unaudited`.
- `skip_reason` (Skip only): `duplicate_of_baseline`, `no_measured_gain`,
  `claims_contradict_source`, `license_blocked`, `prompt_injection`,
  `low_rigor`, `out_of_scope`, `unmaintained`.
- `access_status`: copy `inspection_status`; `partial` when the tree was
  truncated or capped or `inspection_completeness === "reads_incomplete"` (for
  example `blobs_capped`).
- Links: `https://github.com/<repo>/blob/<40-hex sha>/<path>[#Ln[-Lm]]`, no
  query strings, the audited repository and pinned commit only. `links` may
  cite any path in the tree; `source_inspected` must cite a file in
  `read_blobs`, with line ranges inside it.
- `working_tree_only` must be true when the target baseline is dirty.
- Failed attempts use `Unaudited`, the attempted SHA (or `null`), empty links and source claims, no reproduction, and an unknown licence. A reproduction record from a separate sandbox needs both a nonempty `method` and `result`; otherwise use `"none"`.

## Eval-rigor tiers

| Tier | Meaning | Mechanical floor |
|---|---|---|
| 1 | Held-out or deterministic task benchmark, reproducible harness, honest caveats. | Eval or benchmark files exist. |
| 2 | Partial or dev-set eval, uncalibrated model judge, or a static tripwire. | Eval or benchmark files exist. |
| 3 | Unit or integration tests only. | Test paths, embedded Rust tests, or a test command in a read manifest. |
| 4 | Verified zero tests and zero benchmarks. | Complete tree with none, and no unread Rust sources or package manifests that could hold tests. |
| `null` | Read failed, was cut short, or stayed metadata-only under the licence gate before absence could be verified. | Verdict must be `Unaudited` (or `Skip` when `blobs_skipped_license` is true and `license_read` is true). |

## Licence and reuse policy

Classification uses a fail-closed permissive allowlist: only explicit
permissive SPDX identifiers classify as `clean`. Any other valid SPDX
identifier classifies as `non_permissive`. `inspect` checks the repository's
root licence from GitHub's `/license` endpoint before fetching source blobs,
and both `inspect` and `facts` skip source blobs whenever `ip_risk !== 'clean'`
(`blobs_skipped_license: true`). A failed licence lookup (`license_read: false`)
remains `Unaudited`, not a confirmed `Skip (license_blocked)`.

| `ip_risk` | SPDX ids | Allowed `ip_policy` |
|---|---|---|
| `clean` | `MIT`, `MIT-0`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `BSL-1.0` (Boost Software License), `0BSD`, `Unlicense`, `CC0-1.0`, `Zlib` | `safe-reference`, `clean-room-idea-only`, `do-not-copy` |
| `non_permissive` | Any valid SPDX identifier not on the permissive allowlist (for example `BUSL-1.1` Business Source License or `CC-BY-NC-4.0`) | `clean-room-idea-only`, `do-not-copy` |
| `unlicensed` | `NONE` | `clean-room-idea-only`, `do-not-copy` |
| `unknown` | `NOASSERTION`, `LicenseRef-*`, empty/null, or unparseable SPDX | `clean-room-idea-only`, `do-not-copy` |
| `proprietary_binary` | Shipped binaries without source (worker-asserted, needs binary files in the tree) | `do-not-copy` |

`BSL-1.0` and `BUSL-1.1` are different licences: the first is permissive,
the second is not. Expressions: `AND` takes the most restrictive side, `OR`
the least restrictive (the chosen branch is named), `WITH` keeps its base
licence. `node radar.mjs spdx "MIT OR BUSL-1.1"` classifies one.

`safe-reference` means the licence allows reuse with its notice and credit.
It does not mean paste the code: rebuild the idea in your own codebase with
your own tests and review, and credit the source.

## Ranking rules

- P0: tier 1-2 (or tier 3 with `deterministic_mechanism: true`),
  `gap_verified: true`, `prompt_injection_detected: false`, `ip_policy` not
  `do-not-copy`.
- Tier 4, detected prompt injection, or metadata-only inspection under the licence gate: never P0 or P1.
- At most `--max-p0` (default 3) distinct P0 `idea_slug`s per target per ISO
  week, counted across every delivered report; a rerun of the same idea
  counts once.

## Report template

`render` builds the report from validated workers; `validate-report` checks
it again, so hand edits cannot drift from the evidence.

```markdown
---
report: oss-radar
mode: weekly
target: example-target
date: 2026-01-05
iso_week: 2026-W02
timezone: UTC
coverage_status: complete
lane_b_shortfall: 0
generator: radar.mjs 1.0.0
---
# OSS radar: example-target (2026-01-05)
## Executive Verdict
## Comparison Matrix
## Repo Audits
### example-org/example-repo
## Delta
## Method and Coverage
```

Weekly reports carry all five sections exactly once, in order; single-repo
reports (`--mode single-repo`) omit Delta and need no queue. The matrix has
one row per queued repository, and its Lane, Verdict, Eval Tier,
Independently Reproduced and License / IP Risk cells must equal the worker
JSON. Each `### owner/repo` section cites at least one verified link to that
repository at its pinned commit and no other repository. Untrusted text is
escaped: no raw HTML, no new headings, no wikilinks. Partial coverage and a
Lane B shortfall must be disclosed under Method and Coverage. The report
must pass the privacy scan.

## Delivery ledger

`delivery_id` is the first 16 hex digits of the SHA-256 of a JSON array:
target, ISO week, date, adapter, resolved report path, content SHA-256, recipient. Write
order: report, optional commit, optional draft, ledger entry, snapshot (last).
Each row records `stages_completed`. Status values: `written`,
`committed`, `draft_written`, `skipped_idempotent` (every stage already
done), `failed`. Preview checks the evidence, existing report and draft,
weekly snapshot and allowances without writing. A live run additionally
needs the lock and a writable destination. Picks already published count
even if a later delivery stage failed.

## Errors

Exit codes: 0 ok, 1 validation failed, 2 usage, 4 partial, 5 refused,
8 offline or unexpected. With `--json`, errors are one stderr line:
`{"error":{"code","message","fix","recovery","side_effects","retries_safe","context","trace","docs"}}`
plus `violations` (each `{code, repo, pointer, actual, expected, fix}`)
when checks failed.

### ORC_USAGE
A command or option is wrong. Nothing changed. Run `--help`.
### ORC_INVALID_SLUG
A target or repository slug failed validation (path segments, encoding, length). Nothing changed.
### ORC_INPUT_UNREADABLE
An input file is missing or not valid JSON. Nothing changed.
### ORC_VALIDATION_FAILED
A worker or report broke one or more rules; every violation is listed. Nothing was written.
### ORC_BASELINE_DRIFT
The target changed during the run. Re-capture the baseline and re-check gap verdicts.
### ORC_REPORT_FRONTMATTER
The report frontmatter is not flat `key: value` lines. Re-render.
### ORC_P0_CAP_EXCEEDED
The report would pass the weekly P0 cap for the target. Downgrade the weakest P0s.
### ORC_RATE_LIMITED
GitHub rate-limited the run. Coverage is `partial`; report affected repositories `Unaudited` or retry after reset.
### ORC_REPO_INACCESSIBLE
A repository could not be read (401, 403, 404). Its failure facts record the attempt; report it `Unaudited`.
### ORC_REPO_TIMEOUT
Inspection passed its deadline. Report it `Unaudited` or retry with a longer `--timeout`.
### ORC_COMMIT_FAILED
`--commit-report` could not commit. The report is written; rerun deliver after fixing git and it resumes at the commit stage.
### ORC_GH_MISSING
The GitHub CLI is not installed. The offline demo still works.
### ORC_GH_UNAUTHENTICATED
The GitHub CLI is not signed in to github.com: `gh auth login --hostname github.com`, or provide `GH_TOKEN` from your secret store.
### ORC_REPO_PRIVATE
The repository is not public. The radar reads public code only.
### ORC_PATH_ESCAPE
A path left its allowed folder. Nothing changed.
### ORC_OUTDIR_IS_TARGET
`--out-dir` is inside the audited target repository. Choose another folder or pass `--allow-outdir-in-target`.
### ORC_LOCK_HELD
Another run holds the target lock. Wait for it or its lease to expire.
### ORC_LOCK_BUSY
The lock changed hands while being reclaimed or renewed. Retry.
### ORC_LOCK_LOST
This run no longer holds the lock (wrong token or expired lease). Acquire again and restart.
### ORC_TOKEN_UNSAFE
A token file is readable by other users, or a token was passed on the command line.
### ORC_STATE_SCHEMA
A state file was written by a newer version. Update the skill.
### ORC_STATE_CORRUPT
A state file has a malformed line before its end. Inspect it before moving it aside.
### ORC_REPORT_EXISTS_MODIFIED
Today's report exists with different bytes. Use `--revision 2` or `--overwrite`.
### ORC_DIRTY_INDEX
Unrelated files are staged in the output repository. Commit or unstage them first.
### ORC_UNEXPECTED
Something unplanned failed; the trace path (or redacted trace) is in the error.
