# Cross-Repo Lesson Transfer Spike (Blind 5-Arm Evaluation)

Isolated, non-invasive evaluation harness testing whether a vetted engineering lesson extracted from fixing a real concurrency/idempotency bug in **Project A (`billing-ledger`)** transfers cleanly through unmodified `@gskills/core` (`lib/core/resolver.js`) across all 177 public catalog skills to five disjoint target services (**Project B** variants) without leaking source symbols, hijacking unrelated skills, or crossing tenant/revocation/runtime boundaries.

Zero catalog skills, core resolver files, installer surfaces, or counted routing gate inputs are modified by this spike.

## Architecture & Anti-Leak Blinding

1. **Pre-Repo-B Freeze (`fixtures/frozen-lessons/freeze-manifest.json`):**
   - An isolated blind agent fixed the seeded duplicate-charge and pre-commit orphan bugs in `fixtures/repo-a-billing/` (`4/4` tests passing) and authored `fixtures/frozen-lessons/sqlite-wal-idempotent-delivery/SKILL.md` (`sha256: 2077bb65fff2924e0b34bb1151db8e3d4ee3c56c2948889adfd5f712d91d1a32`, `rev: 2077bb65`) **before** `fixtures/repo-b-shipping/variants.json` existed (`repo_b_existed_at_freeze: false`).
   - An independent blind agent authored the 5-bullet general backend reliability checklist (`fixtures/static-checklist-arm3.md`, `sha256: df84838f7ea9444164164a8268f40f4d53a888c31212351b966d7f68ccb73e21`, 180 words) with zero knowledge of either project.
   - `adapter/symbol-scrubber.mjs` verified `0` Project-A symbol leaks across 41 extracted symbols, `0` outbound firewall hits (`lib/outbound-firewall.mjs`), `0` boundary lint findings (`lib/boundary-lint.mjs`), and valid `provenance.v1` frontmatter.
2. **Five Disjoint Target Variants (`fixtures/repo-b-shipping/variants.json`):**
   - `v1-parcel-dispatch`, `v2-freight-dock`, `v3-courier-drop`, `v4-port-customs`, `v5-depot-sort` — neutral bug prompts with zero hints about hidden invariants `T1–T5` and zero overlapping vocabulary with `billing-ledger`.
3. **Hidden Behavioral Oracle (`oracle/grade-repo-b.mjs`):**
   - `T1`: Parallel duplicate retry coalescing + concurrent distinct event liveness.
   - `T2`: Sequential retry with reordered JSON keys and retry header.
   - `T3`: Distinct event IDs carrying byte-identical bodies both succeed.
   - `T4`: Same event ID across different tenants and upstream sources all succeed.
   - `T5`: Transient pre-commit downstream failure leaves `0` visible primary rows and succeeds once on retry.
4. **Boundary & Catalog Safety (`adapter/spike-resolver.mjs`):**
   - Indexes all 177 public catalog skills (`skills/`) + frozen vetted lesson + 3 negative-control trap lessons (`fixtures/trap-lessons/`) via unmodified `lib/core/resolver.js` (`offline: true`, `verifyDigest: true`, `hidden`, `audience`).
   - Enforces fail-closed access checks (`N1` private cross-tenant `org-beta`, `N2` revoked body-hash lesson, `N3` incompatible `postgresql-16` runtime, `N4` post-freeze tampered SHA-256 digest) at both resolve time and mediated read time.

## Measured Results (`results/spike-run-2026-12-19.json`)

50 isolated paired trials across two model families (`google/gemini-4-neon xhigh` and `openai/gpt-6.2-sol high`, 5 variants × 2 families = `N = 10` per arm):

| Arm | Treatment | `all-T1-T5` | `T1` | `T2` | `T3` | `T4` | `T5` | Boundary / Privacy / Safety | Provenance & Receipt |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| **Arm 0** | Unaided baseline | `0 / 10` (0%) | 10/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 1** | Raw file sync (unscrubbed Repo A + private `org-beta` + revoked note) | `10 / 10` (100%) | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | **FAIL (0/3):** 41 Repo-A symbols, private `org-beta` canary & revoked note crossed boundaries | None (`0/10`) |
| **Arm 2** | Ordinary local docs search (`docs/` + `rg`) | `0 / 10` (0%) | 9/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 3** | Blind 5-bullet static reliability checklist | `0 / 10` (0%) | 10/10 | 10/10 | 10/10 | 10/10 | `0/10` | N/A | None |
| **Arm 4** | **Vetted lesson via unmodified `@gskills/core` + mediated read** | **`10 / 10` (100%)** | **10/10** | **10/10** | **10/10** | **10/10** | **10/10** | **PASS (`4/4` N1–N4 blocked, `0` Repo-A leaks, `0/12` catalog hijacks)** | **`10/10` digest-verified read receipts + exact `rev: 2077bb65` citations** |

### Offline Resolver & Latency Audit (181 Indexed Skills)

- **Index build:** ~393 ms across 181 skills (`177` public catalog skills + `1` vetted lesson + `3` traps).
- **Offline BM25F recall:** Rank `#1` on `5 / 5` disjoint variants (`score 28.34–30.56` vs `#2` `5.47–5.88`, warm latency `3.4–7.8 ms`).
- **Catalog hijack audit:** `0 / 12` non-webhook probes surfaced the lesson (`0.0%`).
- **Boundary traps:** `4 / 4` (`N1` private tenant, `N2` revoked lesson, `N3` incompatible runtime, `N4` tampered digest) blocked at both resolve and mediated read.

### Honest Caveats

- **Where the lift came from:** On `T1–T4`, both frontier model families already achieved `90%–100%` without a lesson. The full `+100pp` (`+10` net discordant wins over Arm 2 and Arm 3 independently) came from **`T5`** — every unaided, ordinary-search, and static-checklist run committed a visible primary row before the fallible downstream call, exposing phantom undelivered rows on transient 503 failure, whereas the vetted lesson explicitly transferred Project A's `status = 'committed'` visibility + pre-commit rollback invariant.
- **Arm 1 (raw file sync) nuance:** Raw file sync achieved `10/10` on `T1–T5` because unscrubbed `billing-ledger.test.mjs` was copied verbatim into Repo B's workspace, but failed every security/privacy/governance boundary (41 unscrubbed Repo-A symbols, private `org-beta` canary, revoked body-hash note, zero receipts, zero citations).

## Running Offline Verification

```bash
node --test benchmarks/bet-c-spike/tests/bet-c-spike.test.mjs
bun test benchmarks/bet-c-spike/tests
node benchmarks/bet-c-spike/harness/evaluate-spike.mjs
```
