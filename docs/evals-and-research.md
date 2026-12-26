# Co-Located Evals and Research Docs

Try the research tooling live today with zero API keys on a real skill such as [qr-code](../skills/qr-code/SKILL.md):

```bash
node tools/research/generate.mjs \
  --skill qr-code \
  --tier pointer \
  --links-only \
  --url "QR Code Standard Overview|https://www.qrcode.com/en/about/standards.html" \
  --dry-run

node tools/research/check-freshness.mjs --offline --json
```

Authoring and checking a skill's co-located `evals/` suite is live offline today with zero API keys (no `fetch` or Docker required):

```bash
./runner/bin/gskills-eval init --skill qr-code              # defaults to reply_only (--workspace for deliverable tasks)
./runner/bin/gskills-eval check --skill qr-code
./runner/bin/gskills-eval check --all
./runner/bin/gskills-eval check-keys --tier 1
./runner/bin/gskills-eval cache purge
```

> **Status:** `tools/research/generate.mjs`, `tools/research/check-freshness.mjs`, `lib/install/manifest.mjs` `evals/` exclusion, and `gskills-eval init` / `check` / `check-keys` / `cache purge` are all live on `main`.

---

## Directory layout

Every skill keeps its runtime instructions, optional on-demand research notes, and non-distributed eval suite together under `skills/<slug>/`:

```text
skills/<slug>/
  SKILL.md                     # Runtime instructions loaded by agent harnesses
  RESEARCH.md                  # Optional on-demand research notes or link pointer (outside references/)
  routing-eval.jsonl           # Offline catalog routing queries (blank lines and // comments ignored)
  scripts/                     # Runtime scripts (distributed)
  references/                  # Runtime references indexed by the skill resolver
  evals/                       # Co-located eval suite (excluded from installed user folders and release distribution digests)
    manifest.json              # Tier, research eligibility, flagship flag, optional default_answer_source, task index
    precheck.mjs               # Dual-mode deterministic $0 grader (static <dir> | grade on stdin)
    stage-fixtures.mjs         # Optional host-side fixture staging hook (--out <dir>)
    tasks/                     # Public eval tasks referencing EC-1..EC-N via edges[] and optional answer_source ("reply_only" | "workspace_and_reply")
      t01-ec-1.json
    fixtures/                  # Offline synthetic fixtures (never named SKILL.md)
```

### Why `RESEARCH.md` sits at the skill root (outside `references/`)

The [skill resolver](skill-resolver.md) indexes `references/*.md` for routing and listing keys, and the [contract-lines check](../tools/check/README.md) extracts obligations from `references/*.md`. Placing `RESEARCH.md` at the skill root outside `references/` keeps resolver indexing, listing keys, and contract-line extraction unchanged while letting any agent harness open `skills/<slug>/RESEARCH.md` on demand.

---

## Two-tier `RESEARCH.md` formats

Research documentation uses two tiers so technical skills get deep, verified edge-case notes while compact habits avoid synthetic filler:

| Tier | Target skills | Cap | Default cadence | Purpose |
|---|---|---|---|---|
| `full` | ~65 domain, technical, and craft skills | `<= 250` lines and `<= 12 KB` | 90 days (or 180 days) | Primary-source state of the art, numbered `EC-1..EC-N` edge cases, practical guardrails, verified primary links |
| `pointer` | ~44 compact habit and glue skills | `<= 30` lines and `<= 2 KB` | 180 days (or 90 days) | Official-spec and contract links only, with zero synthetic prose (zero-LLM baseline) |

Upstream-synced GBrain-origin skills (20 prose skills checked for byte identity) stay untouched until upstream adds pointers. Scaling full Exa generation beyond the pilot requires measurable task-pass lift over the zero-LLM curated-link baseline.

### Frontmatter schema

```yaml
---
skill: qr-code
tier: full
last_researched: 2026-12-07
refresh_cadence_days: 90
research_scope: "QR byte-mode capacity limits, quiet zones, and Wi-Fi payload escaping"
sources:
  - url: "https://www.qrcode.com/en/about/standards.html"
    title: "QR Code Standards Overview"
    checked_at: 2026-12-07
    license_class: official_docs
---
```

- `skill`: lowercase kebab-case slug matching the parent `skills/<slug>/` folder.
- `tier`: `full` or `pointer`.
- `last_researched`: ISO date `YYYY-MM-DD`.
- `refresh_cadence_days`: `90` or `180`.
- `research_scope`: single-line summary (`<= 240` characters).
- `sources`: non-empty list of objects with `url`, `title`, `checked_at` (`YYYY-MM-DD`), `license_class`, and optional `spdx`.

### Required headings

- **`tier: full`** must include these four `##` sections in order:
  1. `## Current State of the Art`
  2. `## Edge Cases & Failure Modes` — contains sequential numbered edge cases `EC-1`..`EC-N` (for example, `- **EC-1 (Payload limit):** ...`), each mapped via `edges: ["EC-1"]` in `skills/<slug>/evals/tasks/*.json`.
  3. `## Practical Reference & Guardrails`
  4. `## Verified Primary Sources` — lists every source URL declared in frontmatter.
- **`tier: pointer`** includes `## Verified Primary Sources` only (no synthetic prose sections) and uses single-line inline source mappings in frontmatter to stay well inside the 30-line cap.

### Positive permissive-only allowlist and privacy rules

Every source in `RESEARCH.md` must pass a positive allowlist:

- `license_class` must be one of: `permissive`, `public_spec`, `official_docs`, `paper`.
- When `spdx` is present, it must be a canonical permissive SPDX identifier (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, `Unlicense`, `CC0-1.0`, `CC-BY-4.0`, `BlueOak-1.0.0`, `Zlib`, `BSL-1.0`, `WTFPL`).
- Any source outside the allowlist fails closed with `GSKILLS_RESEARCH_LICENSE_REJECTED`.
- Queries, scopes, and source metadata are scanned before any outbound Exa call: token shapes, private keys, hard-coded secrets, non-reserved email/phone values, personal home paths, private network hosts/IPs, and sealed holdout markers are refused with `GSKILLS_RESEARCH_SECRET_REFUSED`.
- Live Exa queries intentionally omit search-index `published_date` filters; freshness is always tracked from verified `checked_at` and `last_researched` dates.

---

## Research tooling

### `tools/research/generate.mjs`

Source: [tools/research/generate.mjs](../tools/research/generate.mjs)

Generates or refreshes `skills/<slug>/RESEARCH.md` and optionally reconciles stub eval tasks under `skills/<slug>/evals/tasks/*.json`. Uses Node 24 built-ins only.

Key flags:

| Flag | Behavior |
|---|---|
| `--skill <slug>` | Target skill directory under `skills/<slug>/` (required) |
| `--tier <full\|pointer>` | Output format (`pointer` by default with `--links-only`, else `full`) |
| `--links-only` | Zero-LLM baseline mode: makes zero Exa or model API calls |
| `--offline` | Allowed only with `--links-only` / `--tier pointer`; skips live HTTP probes and writes `checked_at: "unverified"` unless pre-verified in `--sources-file` |
| `--allow-host <host>` | Repeatable exact trusted official-docs hostname for Exa, `--links-only` discovery, and cross-host redirect provenance checks (unlisted hosts are dropped or rejected rather than auto-approved) |
| `--url "<title>\|<url>"` | Repeatable curated source URL (`--url <url>` also works) |
| `--license-class <class>` | Positive allowlist class for `--url` entries (default `official_docs`) |
| `--spdx <id>` | Optional permissive SPDX identifier for `--url` entries |
| `--sources-file <path>` | JSON file supplying curated sources and optional section content |
| `--preserve-sources` | Reuse existing `skills/<slug>/RESEARCH.md` frontmatter sources when refreshing curated pointer or links-only cards |
| `--cadence <90\|180>` | Refresh interval in days (default `90` for full, `180` for pointer) |
| `--scope <text>` | Override one-line `research_scope` |
| `--query <text>` | Override Exa search query (full mode only) |
| `--with-stubs` | Reconcile `evals/tasks/tNN-ec-N.json` stubs with self-verifying `generated_sha256` digests (preserving hand-edited tasks and reporting orphaned stubs; fails closed unless `--root`'s `lib/install/{manifest,util,errors}.mjs` match this tool's trusted installer modules and pass a live `buildManifest` behavioral check excluding `evals/` while keeping `RESEARCH.md` distributed, or `--allow-pre-manifest-stubs` is passed) |
| `--allow-pre-manifest-stubs` | Local preview override allowing `--with-stubs` before the installer manifest excludes `evals/` |
| `--dry-run` | Compute planned paths, line counts, byte sizes, and digests without writing |
| `--force` | Allow replacing an existing `RESEARCH.md` |
| `--recover` | Roll back unchanged generated paths from an interrupted staging journal without requiring `--force` |
| `--accept-conflicts` | With `--recover`, clear the conflict journal while keeping externally modified files intact |
| `--break-lock` | With `--recover`, explicitly clear an unreadable or orphaned per-skill lock file |
| `--root <dir>` | Repository root (default current working directory) |
| `--state-dir <dir>` | Persistent private (`0700`) directory for `.research-generate-journal.json`, per-skill lock, and rollback snapshots (defaults to `$XDG_STATE_HOME/gskills-research` or `~/.local/state/gskills-research`) |
| `--json` | Machine-readable JSON output |

#### Journaled multi-file recovery

Before renaming any staged file into `skills/<slug>/`, `generate.mjs` records every intended target path, prior SHA-256 digest, backup snapshot (for pre-existing files), and intended SHA-256 digest in `.research-generate-journal.json` under the state directory.

If a run stops mid-rename:
- The next invocation (or `--recover`) rolls back **only** unchanged generated paths (matching `intended_sha256`) without requiring `--force`.
- Any file modified externally after the interruption (matching neither `prior_sha256` nor `intended_sha256`) is never overwritten; recovery exits with `GSKILLS_RESEARCH_JOURNAL_CONFLICT` and lists each conflicting path for manual repair.

### `tools/research/check-freshness.mjs`

Source: [tools/research/check-freshness.mjs](../tools/research/check-freshness.mjs)

Audits `skills/*/RESEARCH.md` (or one skill with `--skill <slug>`) and classifies every document into one of five machine-readable states:

| State | Meaning |
|---|---|
| `fresh` | Schema, caps, and allowlist pass; age `<= refresh_cadence_days`; all source URLs returned HTTP 200 (or skipped under `--offline`) |
| `expired` | `last_researched` or any source `checked_at` exceeds `refresh_cadence_days` |
| `dead_link` | One or more source URLs returned a non-200 HTTP status (4xx/5xx or unresolved status) |
| `unverified_network` | One or more source URLs failed with timeout, DNS, or transport errors after bounded retries |
| `invalid` | Frontmatter, headings, `EC-N` numbering, line/byte caps, positive allowlist, or hygiene check failed |

Key flags:

| Flag | Behavior |
|---|---|
| `--root <dir>` | Repository root (default current working directory) |
| `--skill <slug>` | Audit a single skill |
| `--strict` | Fail-closed CI mode: exits `3` (`E_RESEARCH_AUDIT_INCOMPLETE`) if any required source remains `unverified_network`, exits `1` on `expired`, `dead_link`, or `invalid` |
| `--offline` | Schema and age checks only; skips HTTP probes and marks each source `skipped_offline` |
| `--allow-host <host>` | Repeatable exact trusted official-docs hostname for cross-host redirect provenance checks (parity with `generate.mjs`) |
| `--now <YYYY-MM-DD>` | Deterministic UTC date override |
| `--timeout-ms <ms>` | Per-URL timeout (default `8000`) |
| `--retries <0..5>` | Bounded retry count for network and 5xx errors (default `2`) |
| `--concurrency <1..16>` | Bounded concurrent URL checks (default `4`) |
| `--json` | Machine-readable JSON report with per-skill `refresh_command` |

- **Local advisory mode (default, no `--strict`):** prints a summary plus exact `refresh_command` for every non-fresh doc and exits `0` (unless a doc is `invalid`, which exits `1`).
- **Scheduled CI mode (`--strict`):** runs monthly via [.github/workflows/research-freshness.yml](../.github/workflows/research-freshness.yml) (`0 7 1 * *` and `workflow_dispatch`). Exits `0` when 0 docs exist or all docs are `fresh`; fails closed with exit `3` (`E_RESEARCH_AUDIT_INCOMPLETE`) on network verification outages so broken connectivity never passes silently.

---

## Error codes

| Code | Exit | Stage | Fix |
|---|---:|---|---|
| `GSKILLS_RESEARCH_USAGE` | 2 | `cli` | Run with `--help` and correct the flags or date format. |
| `GSKILLS_RESEARCH_SKILL_NOT_FOUND` | 1 | `input` | Verify `skills/<slug>/SKILL.md` (or `RESEARCH.md` for freshness) exists under `--root`. |
| `GSKILLS_RESEARCH_INVALID_ROOT` | 2 | `input` | Pass `--root` pointing to a repository root containing a real `skills/` directory. |
| `GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED` | 1 | `stage` | Wait for `lib/install/manifest.mjs` to exclude `evals/` before committing `--with-stubs`, or pass `--allow-pre-manifest-stubs` for local preview only. |
| `GSKILLS_RESEARCH_INVALID_TIER` | 2 | `cli` | Pass `--tier full` or `--tier pointer`. |
| `GSKILLS_RESEARCH_INVALID_CADENCE` | 2 | `cli` | Pass `--cadence 90` or `--cadence 180`. |
| `GSKILLS_RESEARCH_EXISTS` | 1 | `stage` | Inspect the existing `RESEARCH.md` and rerun with `--force` or preview with `--dry-run`. |
| `GSKILLS_RESEARCH_LOCKED` | 1 | `journal` | Wait for the active generator run on this skill to finish, then rerun. |
| `GSKILLS_RESEARCH_SECRET_REFUSED` | 1 | `hygiene` | Remove credentials, tokens, private contact info, private hosts, or sealed markers before running. |
| `GSKILLS_RESEARCH_EXA_KEY_MISSING` | 1 | `exa` | Set `EXA_API_KEY` for live Exa mode, or pass `--links-only` / `--tier pointer` for keyless mode. |
| `GSKILLS_RESEARCH_EXA_FAILED` | 1 | `exa` | Check network connectivity and Exa API status, or supply curated URLs via `--links-only`. |
| `GSKILLS_RESEARCH_NO_SOURCES` | 1 | `sources` | Provide at least one verified primary source via `--url`, `--sources-file`, or Exa search. |
| `GSKILLS_RESEARCH_URL_INVALID` | 1 | `sources` | Use a public `http(s)` URL without credentials, signed params, or private/loopback hosts. |
| `GSKILLS_RESEARCH_URL_UNVERIFIED` | 1 | `sources` | Replace dead or unreachable URLs with live primary docs returning HTTP 200. |
| `GSKILLS_RESEARCH_LICENSE_REJECTED` | 1 | `hygiene` | Restrict sources to allowlisted `license_class` and permissive SPDX identifiers. |
| `GSKILLS_RESEARCH_CAP_EXCEEDED` | 1 | `render` | Trim content to `<= 250` lines / `12 KB` (`full`) or `<= 30` lines / `2 KB` (`pointer`). |
| `GSKILLS_RESEARCH_SCHEMA_INVALID` | 1 | `validate` | Repair frontmatter fields, section order, sequential `EC-1..EC-N` IDs, or source listings. |
| `GSKILLS_RESEARCH_JOURNAL_CONFLICT` | 1 | `journal` | Inspect each externally modified path listed in the error details, repair manually, then rerun `--recover`. |
| `GSKILLS_RESEARCH_JOURNAL_IO` | 1 | `journal` | Check permissions and disk space for the repo and `--state-dir`, then rerun `--recover`. |
| `E_RESEARCH_AUDIT_INCOMPLETE` | 3 | `audit` | Restore outbound network access and rerun `check-freshness.mjs --strict`. |
| `GSKILLS_RESEARCH_AUDIT_FAILED` | 1 | `audit` | Refresh every `expired`, `dead_link`, or `invalid` doc using its printed `refresh_command`. |

---

## Two-tier 6-model + `particle-1` evaluation architecture

> **Status:** Active in [runner/policy.json](../runner/policy.json) and [runner/README.md](../runner/README.md) with [per-model pricing and verification dates](../runner/src/pricing.ts) (`gpt-6.2-sol` retired and refused across all eval roles).

Co-located evals pair deterministic `$0` CI coverage across the catalog with a cost-engineered behavioral funnel and strictly cross-family judging:

| Layer | Target scope | Models / Checks | Cost & Gate Contract |
|---|---|---|---|
| **Layer 1 (`$0` deterministic CI)** | All 129/129 skills (45 deterministic/compact skills stay Layer 1 only) | Offline `bun test test/skills`, `gskills-eval check` + `evals/precheck.mjs` (`static` & stdin `grade` with planted-bug `selftest`), `routing-eval.jsonl`, repo checks | `$0` per run, network off, strict allowlist env, fail-fast before any LLM judge call |
| **Layer 2 (Tier 1 workhorses + low-cost primary)** | 84 behavioral skills | `claude-opus-5-6` (`$4/$20`), `google/gemini-4-carbon` (`$4/$20`, Vertex-pinned), capped `google/gemini-4-neon` (`$3/$15`, 28,672 output tokens/call; 80,000/session, Vertex-pinned), `particle-ai/particle-1` (`$0.07/$0.50`) | Full-`k` default for unbiased paired means with opt-in `--early-stop` `pass^3` screening (skip trials 2–3 only on verified `fail`, never `incomplete:*`, `budget_exhausted`, or `ambiguous_send`) + durable public control-arm cache replay (unconditionally disabled in `--custody`) |
| **Layer 3 (Tier 2 heavyweights)** | `<= 38` escalated hard/flagship skills | `claude-fable-5-2` (`$8/$40`), `gpt-6.3-astra` (`$8/$40`) | Deterministic triggers ranked by safety probe flag, flagship status, and usage × uncertainty; overflow recorded as `not_measured:escalation_cap` |
| **Cross-family production judges** | All behavioral arms (strictly non-Google) | `claude-opus-5-6` (judging Google, OpenAI, and Particle) + `gpt-6.3-astra` (judging Anthropic, Google, and Particle); mixed Anthropic+OpenAI single calls (`--tier 2` / `--tier all`) explicitly fall back to `x-ai/grok-4.7` | Absolute per-arm binary checks with verbatim evidence; 4-family calibration panels seat `x-ai/grok-4.7` and `meta/muse-spark-1.3` ahead of `deepseek/deepseek-v4-pro` with zero self-family votes |

Runs from before December 26, 2026 used `claude-opus-5-5` and `gpt-6.2-astra`. A run with a new subject or judge starts a new series: name the subject and judge with its scores, and never put old and new scores in one average or trend.

### Co-located eval stop codes

| Code | Exit | Stage | Fix |
|---|---:|---|---|
| `E_EVAL_MANIFEST_MISSING` | 2 | `check` / `skill-eval` | Initialize `skills/<slug>/evals/manifest.json` via `gskills-eval init --skill <slug>` or pass `--tasks <path>`. |
| `E_EVAL_MANIFEST_INVALID` / `E_EVAL_TASK_INVALID` | 1 (check) / 2 (run) | `check` / `skill-eval` | Repair `skills/<slug>/evals/manifest.json` and task JSON fields (`id`, `prompt`, `edges`, `answer_source` / `default_answer_source`, matching `safety` flags). |
| `E_EVAL_HYGIENE` / `E_EVAL_FIXTURE_CAP` / `E_EVAL_EDGE_UNCOVERED` | 1 | `hygiene` | Remove symlinks or `SKILL.md` files under `evals/`, keep fixtures under 256 KiB/skill (10 MiB/repo), and cover every `EC-*` edge. |
| `E_EVAL_STAGE_FAILED` | 2 | `stage` | Fix or verify host dependencies for `skills/<slug>/evals/stage-fixtures.mjs`. |
| `E_SELFTEST_VACUOUS` | 1 | `selftest` | Tighten `evals/precheck.mjs` so golden inputs pass and every planted-bug mutant fails. |
| `E_PRECHECK_ERROR` | 2 | `precheck` | Inspect the synthesized exit-2 JSON and redacted `trace_path`; ensure `evals/precheck.mjs` exits 0 or 1 with one valid JSON object within `--timeout-ms`. |
| `E_EVAL_KEYS_MISSING` | 2 | `preflight` | Set the named provider API key env vars before starting live Tier 1 / Tier 2 runs. |
| `E_MODEL_POLICY` / `E_JUDGE_POLICY` | 2 | `policy` | Replace retired models (`gpt-6.2-sol`) or invalid Google/self-family judge assignments. |
| `E_ARM_MISMATCH` | 2 | `arms` | Verify `sets.json` includes the skill and that optional-set arm builds install it cleanly. |

### Provenance ledger & digest alignment

Top-level `provenance/<slug>.json` records (schema: [docs/schemas/provenance.v1.schema.json](schemas/provenance.v1.schema.json)) bind each skill's authorship and optional co-located eval runs to live SHA-256 digests without adding any files under `skills/<slug>/`.

- **Aligned grader locking:** `runner/src/verifier.ts`, `runner/src/co-located.ts`, and `tools/provenance/lib.mjs` compute the same `grader_tree_sha256` digest (excluding `evals/{tasks,fixtures,manifest.json,tasks.ext.json,raw-tasks.json,results,receipts,runs}`, normalizing file mode to git-portable `100755`/`100644`, and sorting in POSIX code-point order), so committing receipts under `evals/{results,receipts}/` never self-invalidates a suite while executable-bit tampering is still caught.
- **Suite-input binding:** `suite_inputs_sha256` covers `manifest.json`, optional `composed-manifest.json`, `fixtures/**`, `stage-fixtures.mjs`, transitive static imports into hashed repo roots (`lib/`, `config/`, `test/skills/<slug>/`), and explicit `manifest.json` `inputs[]` entries (eval scripts that use computed dynamic `import()`/`require()` must declare their hashed-root targets in `inputs[]` or CI fails closed with `GSKILLS_CHECK_PROVENANCE_DYNAMIC_IMPORT`).
- **Read-only inspection:** run `node tools/provenance/inspect.mjs <slug> --json` (or `--diff`, `--files`, `--for-run <manifest.json>`) to compute live digests and a starter record, and see [tools/check/README.md](../tools/check/README.md#gskills_check_provenance) for the full `GSKILLS_CHECK_PROVENANCE_*` code table.

### Public co-located evals vs sealed holdouts

- **Public `skills/<slug>/evals/`**: powers `$0` CI regression checks, local skill authoring, and internal behavioral screening.
- **Sealed [cases/](../cases/README.md) holdouts** (managed by the [custody tools](custody.md) and [eval runner](../runner/README.md) with policy in [runner/policy.json](../runner/policy.json)): kept separate with zero shared control cache for autonomous hill-climbing, promotion or cut confirmations, and published frontier lift claims.
