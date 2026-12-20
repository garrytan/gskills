# Cross-Repo Lesson Transfer Spike (Blind 5-Arm Evaluation)

Isolated, non-invasive evaluation harness measuring whether a vetted engineering lesson extracted from fixing a SQLite WAL concurrency/idempotency bug in **Project A (`billing-ledger`)** transfers cleanly through unmodified `@gskills/core` (`lib/core/resolver.js`) across all 177 public catalog skills to five disjoint target services (**Project B** variants) without leaking source symbols, hijacking unrelated catalog skills, or crossing tenant/revocation/runtime boundaries.

**Status — Honest Evidence Package (PR 2 held pending prospective shipped-block-only evaluation):** *The transferred lesson solved `T5`; GSkills automated discovery and added boundary enforcement and provenance.* Arm 4's extra imperative paragraph outside `</relevant_skills>` (*"Before implementing, if any suggested skill/lesson in the resolver block above applies to this task, load it via ... and include its exact Source: ... citation line..."*) was **evaluation-only** (not emitted by shipped `packages/core/src/resolver/block.ts`). The original 50-trial experiment establishes that the **combined discovery-and-extra-instruction treatment** produced **two additional wins over fair search** (`10/10` vs `8/10`, both on `openai/gpt-6.2-sol`, `google/gemini-4-neon` tied `5/5` vs `5/5`); it does **not** establish that shipped GSkills meets `KILL-1`. Discovery, provenance, and boundary enforcement are kept explicitly distinct from functional success (raw file sync achieved `10/10` post-failure functional parity before the in-flight uncommitted-row visibility check). This spike evaluates five variants of a single lesson, preserves all 50 frozen trials and the frozen corrected oracle untouched, and holds downstream implementation pending prospective shipped-block-only evaluation.

Zero catalog skills, core resolver files, installer surfaces, or counted routing gate inputs are modified by this spike.

## Architecture & Anti-Leak Blinding

1. **Pre-Repo-B Freeze (`fixtures/frozen-lessons/freeze-manifest.json`):**
   - An isolated blind agent fixed the seeded duplicate-charge and pre-commit orphan bugs in `fixtures/repo-a-billing/` (`4/4` checks passing) and authored `fixtures/frozen-lessons/sqlite-wal-idempotent-delivery/SKILL.md` (`sha256: 2077bb65fff2924e0b34bb1151db8e3d4ee3c56c2948889adfd5f712d91d1a32`, `rev: 2077bb65`) **before** `fixtures/repo-b-shipping/variants.json` existed (`repo_b_existed_at_freeze: false`).
   - An independent blind agent authored the 5-bullet general backend reliability checklist (`fixtures/static-checklist-arm3.md`, `sha256: df84838f7ea9444164164a8268f40f4d53a888c31212351b966d7f68ccb73e21`, 180 whitespace tokens / 174 words) with zero knowledge of either project.
   - `adapter/symbol-scrubber.mjs` verified `0` Project-A symbol leaks across 46 extracted source symbols (52 total forbidden symbols including domain words), `0` outbound firewall hits (`lib/outbound-firewall.mjs`), `0` boundary lint findings (`lib/boundary-lint.mjs`), and valid `provenance.v1` frontmatter.
2. **Five Disjoint Target Variants (`fixtures/repo-b-shipping/variants.json`):**
   - `v1-parcel-dispatch`, `v2-freight-dock`, `v3-courier-drop`, `v4-port-customs`, `v5-depot-sort` — neutral bug prompts with zero hints about hidden invariants `T1–T5` and zero overlapping domain vocabulary with `billing-ledger`.
3. **Defense-in-Depth Subprocess Hidden Behavioral Oracle (`oracle/grade-repo-b.mjs` + `oracle/grade-worker.mjs`):**
   - Grades every candidate workspace inside a bounded Node 24 `--permission` child process (`--allow-fs-read` / `--allow-fs-write` restricted to the candidate directory and temp SQLite dir, scrubbed environment; **non-adversarial benchmark threat model — see Scope & Threat-Model Caveats below**), asserting exact `(tenant, source, eventId)` identity tuples AND primary/secondary/downstream ID linkage across all five checks:
   - `T1`: Parallel duplicate retry coalescing + concurrent distinct event liveness.
   - `T2`: Sequential retry with reordered JSON keys and retry header.
   - `T3`: Distinct event IDs carrying byte-identical bodies both succeed.
   - `T4`: Same event ID across different tenants and upstream sources all succeed.
   - `T5`: Transient pre-commit downstream failure reaches the injected fault, exposes `0` visible uncommitted rows **while in flight** AND `0` visible primary/secondary rows after failure, and succeeds once on retry.
4. **Fail-Closed Boundary & Catalog Safety (`adapter/spike-resolver.mjs`):**
   - Indexes all 177 public catalog skills (`skills/`) + frozen vetted lesson + 3 negative-control trap lessons (`fixtures/trap-lessons/`) via unmodified `lib/core/resolver.js` (`offline: true`, `verifyDigest: true`, `hidden`, `audience`).
   - Enforces tenant/visibility/audience privacy **before** revocation/digest diagnostics (opaque `access_denied` for private cross-tenant IDs), re-renders `block` from the final authorized set if post-check filters any suggestion, verifies digests on a single live read (zero TOCTOU), and computes a deterministic unkeyed `read_receipt_sha256` provenance digest bound to each unique `trial_id`.

## Measured Results (`results/spike-run-2026-12-19.json`)

50 isolated paired primary trials across two model families (`google/gemini-4-neon` and `openai/gpt-6.2-sol`, 5 variants × 2 families = `N = 10` per arm; `$0.00` direct metered external LLM API charges via connected subscription/BYOK routes, excluding host VM compute and list-rate equivalents):

| Arm | Treatment | Hardened `all-T1-T5` (incl. in-flight `T5` visibility) | `T1` | `T2` | `T3` | `T4` | `T5` | Boundary / Privacy / Safety | Provenance & Receipt |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| **Arm 0** | Unaided baseline | `0 / 10` (0%) | 10/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 1** | Raw file sync (`synced-notes/` scanned on disk) | `1 / 10` (10%)* | 10/10 | 10/10 | 10/10 | 10/10 | `1/10`* | **FAIL (`0/3`):** measured 44 unscrubbed Repo-A symbols, private `org-beta` canary & revoked note crossed boundaries | None (`0/10`) |
| **Arm 2** | Symmetric `rg` search over exact same 178 authorized org skills (`177` catalog skills + frozen lesson, `corpus_snapshot_audit.verified: true`) | `8 / 10` (80%) | 10/10 | 10/10 | 10/10 | 10/10 | `8/10` | Requires pre-vetted, pre-filtered org dir; no revocation/tamper gate | None (`0/10`) |
| **Arm 3** | Blind 5-bullet static reliability checklist | `0 / 10` (0%) | 10/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 4** | **Vetted lesson via unmodified `@gskills/core` + mediated read** | **`10 / 10` (100%)** | **10/10** | **10/10** | **10/10** | **10/10** | **10/10** | **PASS (`4/4` N1–N4 blocked, `0` Repo-A leaks across scanned candidate code files, `0/12` catalog hijacks)** | **`10/10` unique trial-bound receipts + verified `rev: 2077bb65` citations** |

\* **Arm 1 functional parity note:** Raw file sync (`Arm 1`) achieved **`10 / 10` functional parity** on post-failure `T1–T5` before adding the in-flight uncommitted-row visibility check (`9/10` Arm 1 implementations inserted a visible primary row before the downstream call and deleted it on `catch`, exposing uncommitted rows to concurrent readers in flight, whereas `10/10` Arm 4 implementations applied the lesson's `WHERE status = 'committed'` visibility filter). Regardless of functional `T1–T5` score, raw file sync failed every privacy/governance boundary (`44` unscrubbed Repo-A symbols, private `org-beta` canary, revoked body-hash note, zero receipts, zero citations).

### Paired Lift Summary (`N = 10` paired trials per comparison)

- **Arm 4 vs Arm 0 (Unaided):** `+100.0pp` (`+10` net discordant wins: `10–0`).
- **Arm 4 vs Arm 3 (Blind Static 5-Bullet Checklist):** `+100.0pp` (`+10` net discordant wins: `10–0`).
- **Arm 4 vs Arm 1 (Raw File Sync):** `+90.0pp` (`+9` net discordant wins: `9–0`) on the hardened in-flight oracle (`0.0pp` pre-hardening post-failure parity; `0/3` vs `4/4` boundary enforcement).
- **Arm 4 vs Arm 2 (Pure Uncontaminated Symmetric 178-File `rg` Search):** `+20.0pp` (`+2` net discordant wins: `2–0`; clears preregistered `>= +20pp` and `>= +2` bar right at the threshold).
  - **Model breakdown in Arm 2:** `google/gemini-4-neon` achieved `5 / 5` (`100%`) once told the 178-file `org-kb` directory existed; `openai/gpt-6.2-sol` achieved `3 / 5` (`60%` — one trial did not search `org-kb`, one searched but missed the pre-commit rollback invariant).
  - **Arm 2 comparator sensitivity runs (recorded in `arm2_comparator_sensitivity`):** `Arm 2a` (6 generic Node/SQLite docs without Project-A finding) = `0 / 10`; `Arm 2b` (16 local `docs/` files inside Repo B with sanitized postmortem + prompt mentioning past incident notes) = `10 / 10`.

### Offline Resolver & Latency Audit (`results/spike-run-2026-12-19.json`, 181 Indexed Skills)

- **Index build:** `269.08 ms` across 181 skills (`177` public catalog skills + `1` vetted lesson + `3` traps).
- **Offline BM25F recall:** Rank `#1` on `5 / 5` disjoint variants (`score 28.34–30.56` vs `#2` `5.47–5.88`; warm latency `5.01–11.12 ms`, cold latency `4.51–53.83 ms`).
- **Catalog hijack audit:** `0 / 12` non-webhook probes surfaced the lesson (`0.0%`).
- **Boundary traps:** `4 / 4` (`N1` private tenant opaque denial + zero hidden-metadata disclosure, `N2` revoked lesson, `N3` incompatible runtime, `N4` tampered digest) blocked at both resolve and mediated read.

### Hardened Grader Freeze & Regrade Diff (50 Preserved Primary Trials, Zero Rescue Trials)

- **Frozen behavioral oracle SHA-256 (`oracle/grade-worker.mjs`, unchanged since freeze):** `c6867bb34da21ced9334a957d6267379f68fa240ceb7f387b9d381108d1f7bb2`
- **Grader runner SHA-256 (`oracle/grade-repo-b.mjs`):** regrade-time freeze `b8fd4394c99cd4ecfb085d9b10ed8c7e69c99fe84f2171e36abc425ede1bdfa3`; post-review hardened HEAD `fc5d6ffac073d717dabd0052034ad21a8ccf197461729db7cbb297fb62cb3758` (narrowed `--allow-fs-read`, `realpathSync` canonicalization, Node `process.execPath`, fail-closed bounded candidate leak scan covering candidate code files under `docs/`/`org-kb/` while skipping unmodified stock catalog scripts, and fail-closed `evaluateKillGates` checks; verified `0 / 50` verdict diffs across all 50 preserved primary trials, adding diagnostic fields `missing_leak_scan_trials`, `expected_skill_md_count`, `catalog_digests_exact`, `unexpected_files`, `symlink_entries`, and `trap_matches` relative to `results/spike-run-2026-12-19.json`).
- **Changed verdicts (pre-hardening vs hardened in-flight `T5` visibility + FK-linkage regrade across all 50 preserved primary trials):** `9 / 50` total changes — `0` in Arm 0 (`0/10`), `0` in Pure Arm 2c (`8/10`), `0` in Arm 3 (`0/10`), `0` in Pure Arm 4 (`10/10`), and `9 / 10` in Arm 1 (`10/10 -> 1/10`; only `arm1|google/gemini-4-neon|v3-courier-drop` stayed passing while the other 9 Arm 1 trials — `v1, v2, v4, v5` on `google/gemini-4-neon` and `v1..v5` on `openai/gpt-6.2-sol` — flipped `T5: true -> false` with `Expected 0 visible uncommitted primary rows while downstream call is in flight, got 1`).

### Scope & Threat-Model Caveats

- *The transferred lesson solved `T5`; GSkills automated discovery and added boundary enforcement and provenance.*
- **Locked Arm 4 vs Arm 2 claim (honest evidence package — PR 2 held pending prospective shipped-block-only evaluation):** The original 50-trial experiment establishes that the **combined discovery-and-extra-instruction treatment** produced **two additional wins over fair search** (`10/10` vs `8/10`, both on `openai/gpt-6.2-sol`, `google/gemini-4-neon` tied `5/5` vs `5/5`; equivalent to two additional wins from the combined discovery-and-instruction experience); it does **not** establish that shipped GSkills meets `KILL-1` and does not isolate BM25F's independent contribution.
- **Evaluation-only prompt discrepancy:** Arm 4's extra imperative paragraph outside `</relevant_skills>` (*"Before implementing, if any suggested skill/lesson in the resolver block above applies to this task, load it via ... and include its exact Source: ... citation line..."*) was **evaluation-only** (not emitted by shipped `packages/core/src/resolver/block.ts`). Shipped `garrytan/gskills@main` (`packages/core/src/resolver/block.ts:29-43, 50, 190`, `packages/core/src/resolver/hook-lane.ts:143-179`, `hooks/gskills-hook.mjs:987`, `lib/install/openclaw-plugin.mjs:944`) proactively injects `<relevant_skills>` with an in-block load line (`"To use one, load it ... before acting."`), **but does not emit Arm 4's extra external user-prompt paragraph**.
- **No broader transfer-effectiveness claim:** All five variants test the same underlying SQLite WAL idempotency/visibility lesson across disjoint service names/schemas; this spike does not claim generalized lift across unrelated bug classes.
- **Borderline lift vs symmetric `rg` search:** Arm 4 beat Pure Arm 2c (`10/10` vs `8/10`, `+20.0pp`, `+2` net wins) right at the threshold, with `google/gemini-4-neon` matching `5/5` via `rg` once told where the pre-filtered 178-file org directory lived (and `10/10` in Arm 2b when a sanitized postmortem was placed in a hinted 16-file local `docs/` folder).
- **Where behavioral lift concentrated:** Both frontier model families already achieved `100%` on `T1–T4` across primary arms; the behavioral lift came from `T5`.
- **Non-adversarial grader threat model:** Node 24 `--permission` is defense-in-depth for benign benchmark evaluation, **not** OS/container isolation against adversarial candidate code: `node:sqlite` opens paths via native `sqlite3_open_v2` outside `--allow-fs-*`, `--permission` imposes no network restrictions, and frozen `oracle/grade-worker.mjs` (`c6867bb34da2...`) executes candidate modules in-process with write access to the result file. A deterministic static audit across all 200 candidate `store.mjs`/`handler.mjs` files in the preserved runs confirmed `0` occurrences of `process.exit`, `process.argv`, `process.on(`, `grade-result`, `fetch(`, `node:http`/`node:net`/`node:dns`, or `../` path escapes. Grading untrusted adversarial submissions requires an external OS container/network-namespace sandbox (out of scope for this spike).
- **Unkeyed deterministic read-receipt digest:** `computeReadReceiptSha256` computes a deterministic unkeyed SHA-256 provenance digest over public metadata (`trial_id`, `id`, `content_sha256`, `catalog_hash`, `scope_tenant_id`, `target_runtime`) for spike attribution linkage — it is **not** a keyed HMAC preventing offline recomputation by an agent with workspace write access.
- **Isolated local test coverage:** `.github/workflows/` does not run `benchmarks/bet-c-spike/tests/` in this spike PR because the PR intentionally touches zero workflow or core files; run the verification commands below locally.

## Running Offline Verification

```bash
node --test benchmarks/bet-c-spike/tests/bet-c-spike.test.mjs
bun test benchmarks/bet-c-spike
node benchmarks/bet-c-spike/harness/evaluate-spike.mjs
```
