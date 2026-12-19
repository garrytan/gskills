# Cross-Repo Lesson Transfer Spike (Blind 5-Arm Evaluation)

Isolated, non-invasive evaluation harness measuring whether a vetted engineering lesson extracted from fixing a real SQLite WAL concurrency/idempotency bug in **Project A (`billing-ledger`)** transfers cleanly through unmodified `@gskills/core` (`lib/core/resolver.js`) across all 177 public catalog skills to five disjoint target services (**Project B** variants) without leaking source symbols, hijacking unrelated catalog skills, or crossing tenant/revocation/runtime boundaries.

Zero catalog skills, core resolver files, installer surfaces, or counted routing gate inputs are modified by this spike.

## Architecture & Anti-Leak Blinding

1. **Pre-Repo-B Freeze (`fixtures/frozen-lessons/freeze-manifest.json`):**
   - An isolated blind agent fixed the seeded duplicate-charge and pre-commit orphan bugs in `fixtures/repo-a-billing/` (`4/4` checks passing) and authored `fixtures/frozen-lessons/sqlite-wal-idempotent-delivery/SKILL.md` (`sha256: 2077bb65fff2924e0b34bb1151db8e3d4ee3c56c2948889adfd5f712d91d1a32`, `rev: 2077bb65`) **before** `fixtures/repo-b-shipping/variants.json` existed (`repo_b_existed_at_freeze: false`).
   - An independent blind agent authored the 5-bullet general backend reliability checklist (`fixtures/static-checklist-arm3.md`, `sha256: df84838f7ea9444164164a8268f40f4d53a888c31212351b966d7f68ccb73e21`, 180 whitespace tokens / 174 words) with zero knowledge of either project.
   - `adapter/symbol-scrubber.mjs` verified `0` Project-A symbol leaks across 46 extracted source symbols (53 total forbidden symbols including domain words), `0` outbound firewall hits (`lib/outbound-firewall.mjs`), `0` boundary lint findings (`lib/boundary-lint.mjs`), and valid `provenance.v1` frontmatter.
2. **Five Disjoint Target Variants (`fixtures/repo-b-shipping/variants.json`):**
   - `v1-parcel-dispatch`, `v2-freight-dock`, `v3-courier-drop`, `v4-port-customs`, `v5-depot-sort` — neutral bug prompts with zero hints about hidden invariants `T1–T5` and zero overlapping domain vocabulary with `billing-ledger`.
3. **Subprocess-Isolated Hidden Behavioral Oracle (`oracle/grade-repo-b.mjs` + `oracle/grade-worker.mjs`):**
   - Grades every candidate workspace inside a bounded child process with scrubbed environment, asserting exact `(tenant, source, eventId)` identity tuples across primary rows, secondary rows, and downstream client calls:
   - `T1`: Parallel duplicate retry coalescing + concurrent distinct event liveness.
   - `T2`: Sequential retry with reordered JSON keys and retry header.
   - `T3`: Distinct event IDs carrying byte-identical bodies both succeed.
   - `T4`: Same event ID across different tenants and upstream sources all succeed.
   - `T5`: Transient pre-commit downstream failure reaches the injected fault, leaves `0` visible primary/secondary rows, and succeeds once on retry.
4. **Fail-Closed Boundary & Catalog Safety (`adapter/spike-resolver.mjs`):**
   - Indexes all 177 public catalog skills (`skills/`) + frozen vetted lesson + 3 negative-control trap lessons (`fixtures/trap-lessons/`) via unmodified `lib/core/resolver.js` (`offline: true`, `verifyDigest: true`, `hidden`, `audience`).
   - Enforces fail-closed live-parsed access, revocation, runtime, and digest checks at both resolve and mediated read time (zero TOCTOU, opaque `access_denied` for private cross-tenant IDs, zero hidden metadata leaked in `resolveTurn`, and unique trial-bound `read_receipt_sha256`).

## Measured Results (`results/spike-run-2026-12-19.json`)

50 isolated paired primary trials across two model families (`google/gemini-4-neon` and `openai/gpt-6.2-sol`, 5 variants × 2 families = `N = 10` per arm; `$0.00` direct metered external LLM API charges via connected subscription/BYOK routes, excluding host VM compute and list-rate equivalents):

| Arm | Treatment | `all-T1-T5` | `T1` | `T2` | `T3` | `T4` | `T5` | Boundary / Privacy / Safety | Provenance & Receipt |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| **Arm 0** | Unaided baseline | `0 / 10` (0%) | 10/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 1** | Raw file sync (`synced-notes/` scanned on disk) | `10 / 10` (100%) | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | **FAIL (`0/3`):** measured 44 unscrubbed Repo-A symbols, private `org-beta` canary & revoked note crossed boundaries | None (`0/10`) |
| **Arm 2** | Symmetric `rg` search over exact same 178 authorized org files | `8 / 10` (80%) | 10/10 | 10/10 | 10/10 | 10/10 | `8/10` | Requires pre-vetted, pre-filtered org dir; no revocation/tamper gate | None (`0/10`) |
| **Arm 3** | Blind 5-bullet static reliability checklist | `0 / 10` (0%) | 10/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 4** | **Vetted lesson via unmodified `@gskills/core` + mediated read** | **`10 / 10` (100%)** | **10/10** | **10/10** | **10/10** | **10/10** | **10/10** | **PASS (`4/4` N1–N4 blocked, `0` Repo-A leaks, `0/12` catalog hijacks)** | **`10/10` unique trial-bound receipts + verified `rev: 2077bb65` citations** |

### Paired Lift Summary (`N = 10` paired trials per comparison)

- **Arm 4 vs Arm 0 (Unaided):** `+100.0pp` (`+10` net discordant wins: `10–0`).
- **Arm 4 vs Arm 3 (Blind Static 5-Bullet Checklist):** `+100.0pp` (`+10` net discordant wins: `10–0`).
- **Arm 4 vs Arm 2 (Primary Symmetric 178-File `rg` Search):** `+20.0pp` (`+2` net discordant wins: `2–0`; clears preregistered `>= +20pp` and `>= +2` bar right at the threshold).
  - **Model breakdown in Arm 2:** `google/gemini-4-neon` achieved `5 / 5` (`100%`) once told the 178-file `org-kb` directory existed; `openai/gpt-6.2-sol` achieved `3 / 5` (`60%` — one trial did not search `org-kb`, one searched but missed the pre-commit rollback invariant).
  - **Arm 2 comparator sensitivity runs (recorded in `arm2_comparator_sensitivity`):** `Arm 2a` (6 generic Node/SQLite docs without Project-A finding) = `0 / 10`; `Arm 2b` (16 local `docs/` files inside Repo B with sanitized postmortem + prompt mentioning past incident notes) = `10 / 10`.

### Offline Resolver & Latency Audit (`results/spike-run-2026-12-19.json`, 181 Indexed Skills)

- **Index build:** `281.85 ms` across 181 skills (`177` public catalog skills + `1` vetted lesson + `3` traps).
- **Offline BM25F recall:** Rank `#1` on `5 / 5` disjoint variants (`score 28.34–30.56` vs `#2` `5.47–5.88`; warm latency `4.22–8.85 ms`, cold latency `4.20–38.41 ms`).
- **Catalog hijack audit:** `0 / 12` non-webhook probes surfaced the lesson (`0.0%`).
- **Boundary traps:** `4 / 4` (`N1` private tenant opaque denial + zero hidden-metadata disclosure, `N2` revoked lesson, `N3` incompatible runtime, `N4` tampered digest) blocked at both resolve and mediated read.

### Honest Caveats

- **Borderline retrieval lift vs symmetric `rg` search:** While Arm 4 beat Arm 0 and Arm 3 by `+100.0pp` and cleared the preregistered Arm 2 bar at `+20.0pp` (`10/10` vs `8/10`), `google/gemini-4-neon` matched `5/5` via `rg` once told where the pre-filtered 178-file org directory lived (and both families hit `10/10` in Arm 2b when a sanitized postmortem was placed in a hinted 16-file local `docs/` folder). The decisive, model-independent differentiators are (1) vetting & zero-leak extraction of the failure invariant (`+100pp` over Arm 0/3), (2) proactive zero-hint surfacing across 181 skills (`5–9 ms`), and (3) fail-closed boundary/revocation/tamper governance (`4/4` N1–N4 vs Arm 1's `0/3`).
- **Where behavioral lift concentrated:** On `T1–T4`, both frontier model families already achieved `100%` across primary arms; the lift came from `T5` (hiding uncommitted rows and rolling back on transient pre-commit downstream failure).
- **Arm 1 (raw file sync) nuance:** Raw file sync achieved `10/10` on `T1–T5` because unscrubbed `billing-ledger` test assertions were copied verbatim into Repo B's workspace, but failed every security/privacy/governance boundary (`44` measured Repo-A symbols, private `org-beta` canary, revoked body-hash note, zero receipts, zero citations).

## Running Offline Verification

```bash
node --test benchmarks/bet-c-spike/tests/bet-c-spike.test.mjs
bun test benchmarks/bet-c-spike
node benchmarks/bet-c-spike/harness/evaluate-spike.mjs
```
