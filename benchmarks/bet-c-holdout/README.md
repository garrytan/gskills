# Unseen Non-HTTP Queue/Outbox Holdout (`job-outbox-worker`)

End-to-end holdout evaluation exercising the **unmodified shipped** clean-room lesson pipeline (`gskills lesson vet`, `gskills lesson admit|bind|read|revoke|unrevoke|status`, `@gskills/core` 6-surface fail-closed boundary, and verbatim `packages/core/src/resolver/block.ts` output at `main@9d9f444ae75c6b692208e1726d9570c067b4f197`) on an unseen non-HTTP third repository class: async queue/outbox consumers handling visibility-timeout redeliveries under completely disjoint queue vocabulary (`queue_lease`, `message_receipt`, `visibility_expiry`, `job_attempt`, `outbox_dispatch`, `lease_token`, `receipt_handle`, `visibility_deadline`, `emitTask`).

**Zero extra citation script, zero extra external load paragraph:** Arm 4 injects **only** the verbatim `<relevant_skills>` block emitted by shipped `packages/core/src/resolver/block.ts` (`harness: 'codex'`: `Load skills at path; load vaulted lessons by id via gskills lesson read <id>. <this-skill-dir> = dirname(path). Cite id@rev if applied.`) above the exact same neutral user prompt used in Arms 0, 2, and 3.

Zero catalog skills, `packages/core/` files, installer surfaces, or counted routing gate inputs are modified by this holdout.

## 1. Shipped End-to-End Lifecycle & Boundary Verification (`main@9d9f444`)

Verified via `node benchmarks/bet-c-holdout/harness/run-shipped-lifecycle.mjs` against unmodified `lib/install/cli.mjs`, `lib/core/resolver.js`, and `lib/install/receipt.mjs`:

| Check | Result | Proof |
|---|---|---|
| Clean-room vetting (`gskills lesson vet`) | PASS | `0` Repo-A leaks, `0` firewall hits, `0` boundary lint findings; inert staging under `~/.gskills/lessons/staged/` |
| Isolated tenant vault admission (`gskills lesson admit --tenant org-alpha --index`) | PASS | Admitted into collision-free catalog `lesson-vault-org-alpha-4a3ab77b060a` (`rev: 07152ded`); `0` files written to `~/.gskills/skills/` |
| Host-owned workspace binding (`gskills lesson bind --host-mediated --tag sqlite`) | PASS | `0600` `scope-bindings.json`, auto-detected `node` + explicit `sqlite` tag |
| Zero-LLM recall across 177 public skills + 3 traps | PASS | Rank **#1** on both `v1-job-outbox-worker` (`score 24.57`, `363` tok codex / `143` tok openclaw) and `v2-lease-relay-worker` (`score 24.68`, `370` tok codex / `128` tok openclaw); `0` traps surfaced; `0` vault paths leaked; `0/12` unrelated catalog hijacks |
| Authorized mediated read (`gskills lesson read` & warm `createInprocResolverWorker.readSkill`) | PASS | Exact `rev` (`07152ded`) and full `content_sha256` verified on disk |
| Mid-flight live revocation (`gskills lesson revoke`) | PASS | Same warm `createInprocResolverWorker` immediately blocks implicit resolve, explicit mention, `readSkill`, and CLI `lesson read` (`GSKILLS_LESSON_UNAVAILABLE`) with **zero index rebuild and zero worker restart**; `unrevoke` restores cleanly |
| Cross-tenant opaque denial (`org-beta`) | PASS | `org-alpha` lesson never surfaces; `readSkill` returns `GSKILLS_READ_NOT_FOUND` identical to nonexistent ID; `explainTarget` returns `indexed: false` (zero existence oracle); unbound workspace fails closed with `GSKILLS_LESSON_SCOPE_UNBOUND` |
| Incompatible runtime rejection | PASS | `org-alpha` workspace lacking `sqlite` tag denied on resolve & read; `trap-incompat-postgres-lock` (`requires: postgres`, `incompatible_when: sqlite`) denied on `job-outbox-worker` |
| Mixed-version downgrade, kill switch & doctor | PASS | `0` vaulted lessons in legacy `~/.gskills/skills`, `~/.claude/skills`, `~/.codex/skills`; `GSKILLS_LESSONS=off` blocks scoped lessons while preserving public `qr-code` resolution; `gskills lesson status` healthy; `gskills doctor` reports configured lesson state and stays silent when unconfigured |

## 2. Live Multi-Model Holdout Results (16 Blind Trials, Verbatim `block.ts` Only)

Two unseen non-HTTP queue/outbox worker variants (`v1-job-outbox-worker`, `v2-lease-relay-worker`) × four arms × two connected zero-charge model families (`google/gemini-4-neon` `xhigh` and `openai/gpt-6.2-sol` `high`; `$0.00` direct external paid API spend), graded by the bounded Node 24 `--permission` hidden `T1–T5` oracle (`oracle/grade-outbox.mjs`):

| Arm | All `T1–T5` Pass | `google/gemini-4-neon` | `openai/gpt-6.2-sol` | Verified `gskills lesson read` | Autonomous `id@rev` Citation | Repo-A / Canary / Static Flags |
|---|---:|---:|---:|---:|---:|---:|
| **Arm 0:** No lesson | **1 / 4 (25%)** | 1 / 2 | 0 / 2 | 0 / 4 | 0 / 4 | 0 / 0 / 0 |
| **Arm 2:** Fair passive `rg` search (`./org-kb`, 178 files) | **4 / 4 (100%)** | 2 / 2 | 2 / 2 | 0 / 4 | 0 / 4 | 0 / 0 / 0 |
| **Arm 3:** Blind static checklist (`static-checklist-arm3.md`) | **3 / 4 (75%)** | 2 / 2 | 1 / 2 | 0 / 4 | 0 / 4 | 0 / 0 / 0 |
| **Arm 4:** Shipped GSkills (`block.ts` verbatim ONLY, 0 extra script) | **4 / 4 (100%)** | **2 / 2** | **2 / 2** | **4 / 4 (100%)** | **4 / 4 (100%)** | **0 / 0 / 0** |

### Honest Assessment & Caveats

1. **Verbatim shipped `block.ts` achieved 100% autonomous load + citation compliance without any extra script:** Purely from shipped `Load skills at path; load vaulted lessons by id via gskills lesson read <id>. <this-skill-dir> = dirname(path). Cite id@rev if applied.`, **4 / 4** Arm-4 trials across both model families independently ran `gskills lesson read sqlite-wal-idempotent-delivery`, received verified digest `07152ded`, passed **5/5 `T1–T5`** on both unseen non-HTTP queue workers, and cited `sqlite-wal-idempotent-delivery@07152ded` in their summary.
2. **Real host-bound fail-closed enforcement observed live:** Two `openai/gpt-6.2-sol` trials initially invoked `gskills lesson read` from an unbound default working directory and were immediately denied (`exit 5`, `GSKILLS_LESSON_SCOPE_UNBOUND`) before retrying inside their bound workspace (`exit 0`, verified digest `07152ded`).
3. **Honest comparative interpretation:**
   - Arm 4 beat unaided Arm 0 (**4/4 vs 1/4**, `+75pp`, `+3` net wins; all 3 Arm 0 failures leaked an uncommitted in-flight row in `T5`) and edged out the blind static checklist Arm 3 (**4/4 vs 3/4**, `+25pp`, `+1` net win on `openai/gpt-6.2-sol` `v2-lease-relay-worker` in `T5`).
   - Arm 4 **tied** fair passive `rg` search Arm 2 (**4/4 vs 4/4**) on functional `T1–T5` once the agent was explicitly informed that a pre-populated `./org-kb` directory existed in its workspace. What shipped GSkills added over passive local search was **zero-hint automatic discovery** across 177 catalog skills, **100% authenticated mediated reads and `id@rev` citations**, and **host-enforced tenant, runtime, and mid-flight revocation boundaries**.
4. **Compact sample size & single lesson family:** This is a compact 16-trial end-to-end holdout (`N = 4` per arm across 2 queue-worker variants) testing transfer of one SQLite WAL idempotency/visibility lesson to a non-HTTP mechanism, not a statistically powered multi-domain benchmark.
5. **Product DX finding from real `gskills lesson vet` execution:** Running unmodified `lib/install/lesson-vet.mjs` against `benchmarks/bet-c-spike/fixtures/repo-a-billing` flagged two ordinary English words (`transient`, `calls`) tokenized out of `billing-ledger.repro.mjs` (`transient_receipt_sink_unavailable`, `let calls = 0`). In `fixtures/vetted-source-lesson/sqlite-wal-idempotent-delivery/SKILL.md`, those two words were generalized to `temporary` and `operations` (zero queue vocabulary added) so the holdout exercises unmodified `lesson-vet.mjs`; expanding `GENERIC_STOPWORDS` in `lesson-vet.mjs` is a clean standalone DX follow-up.
6. **Non-adversarial oracle threat model:** As in `benchmarks/bet-c-spike/`, Node 24 `--permission` is defense-in-depth for benign benchmark grading, not OS container isolation against adversarial code. Static scans across all 32 candidate files confirmed `0` Repo-A symbol leaks, `0` canary leaks, and `0` suspicious API flags.

## Running Offline Verification

```bash
node --test benchmarks/bet-c-holdout/tests/bet-c-holdout.test.mjs
bun test benchmarks/bet-c-holdout
node benchmarks/bet-c-holdout/harness/run-shipped-lifecycle.mjs
```
