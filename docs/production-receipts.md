# Real-world production receipts

Measured in live production on a 383-skill personal OpenClaw agent (Dec 4–7, 2026; 3.57-day window, `218` active resolutions, `1,660` logged events).

**What we learned — and what you should do:**

- **Route skills per turn instead of injecting the whole catalog into the system prompt.** Per-turn user-tail routing cut prompt context by **99.4%** on suggested turns (`99.77%` amortized across all non-timeout turns) while keeping the static system-prompt prefix cache intact. Use `@gskills/core` and GBrain's skill resolver instead of loading every `SKILL.md` on every turn.
- **Add `gskills` at Level 0 on an existing agent without overwriting local customizations.** Level-0 install automatically skipped `76` overlapping host skills with zero collisions while still surfacing public `gskills` workflows in live sessions.
- **Graduate recurring production workflows into statically checked public skills.** Turning ad-hoc multi-repo audits and vault schema cleanups into checked skills ([oss-radar-compendium](../skills/oss-radar-compendium/SKILL.md) and [tools/check/rules/page-types.mjs](../tools/check/rules/page-types.mjs)) prevents drift from accumulating on day one.

## 1. Per-turn skill routing across 383 installed skills

Stack: [`@gskills/core`](../packages/core/README.md) + GBrain's skill resolver running user-turn tail injection so the static system-prompt prefix cache stays stable across turns.

### Before vs. after prompt context

| Configuration | Per-turn skill context | Reduction vs. active catalog | Reduction vs. cap-80 |
|---|---:|---:|---:|
| **Before:** unrouted full-catalog `<available_skills>` injection across all 8 active roots (`383` indexed skills) | `168,010 B` (~`41,965` tokens) | — | — |
| **Before:** unrouted active unexcluded catalog (`339` active skills) | `154,902 B` (~`38,689` tokens) | baseline | — |
| **Before:** unrouted catalog under an `80`-skill cap | `39,229 B` (~`9,794` tokens) | — | baseline |
| **After (suggested turns, `n = 85`):** routed user-turn tail injection | `p50 = 955 B` (~`239` tokens); mean `885 B` (~`221` tokens); `p95 = 1,060 B`; max `1,095 B` | **99.4%** | **97.6%** |
| **After (amortized across all `214` non-timeout turns):** `85` suggested + `96` no-match (`0 B`) + `33` deduped (`0 B`) | **`352 B` (~`88` tokens) mean** | **99.77%** | **99.10%** |

### Latency, follow-through, and safety (`218` active resolutions, `1,660` logged events)

| Signal | Measured value |
|---|---|
| Hook latency | `p50 = 13 ms`, `p95 = 41 ms`, `p99 = 106 ms`, max `160 ms` |
| Rust BM25F rank latency | `p50 = 16 ms`, `p95 = 33 ms` |
| Read follow-through on suggested skills | **47.2%** (`17/36`) |
| Resolver errors | `0` |
| Retry double-injections | `0` |
| Cross-owner leaks across `31` shared non-owner turns | `0` |

**Honest caveat:** `4/218` (`1.83%`) active resolutions hit the `100 ms` deadline (`3/4` on cold worker starts, `1/4` warm).

## 2. Zero-collision additive skill pack on an existing agent (Level 0)

Installing `gskills` at Level 0 alongside `375` existing host skills automatically skipped `76` overlapping host skills without overwriting a single user customization, cleanly adding the missing skills into the dedicated OpenClaw extra directory.

- Across the `3.57`-day window, `9` unique public `gskills` slugs fired across `19` suggestions (`8.3%` of `230` total suggestions).
- `3` resolved directly from the Level-0 `gskills` directory: [comedy-punch-up](../skills/comedy-punch-up/SKILL.md), [codex-gbrain-access](../skills/codex-gbrain-access/SKILL.md), and [tldraw-diagram](../skills/tldraw-diagram/SKILL.md).
- Confirmed live suggested-and-dispatched read: [cross-modal-eval](../skills/cross-modal-eval/SKILL.md).

**Honest caveat:** `6/9` firing slugs resolved from higher-precedence host copies sharing the same slug because Level-0 install deliberately yields to existing host skills. See [Install and upgrade](install.md#openclaw) and [bench/README.md](../bench/README.md#openclaw) for how OpenClaw precedence works on hosts with hundreds of existing skills.

## 3. Production workflows graduated into statically checked public skills

### Structured multi-repo OSS audits ([oss-radar-compendium](../skills/oss-radar-compendium/SKILL.md))

- Ran repeatable, source-verified compendiums across `48` public repositories in a single day:
  - A `37`-repository audit
  - A `3`-repository audit whose findings landed `2` merged pull requests in under 4 hours
  - An `8`-repository audit that generated `11` concrete engineering plans
- Passed an independent cross-family first-use check `5/5` (`5` turns, `$0.13`).
- Reads outside repositories only as commit-pinned text through GitHub APIs, verifies verdicts against mechanical facts, and enforces repository license-policy checks without cloning or running external code.

### Static vault-schema hygiene ([tools/check/rules/page-types.mjs](../tools/check/rules/page-types.mjs))

- Distilled a real personal-vault cleanup — collapsing `585` ad-hoc page types down to the canonical `20`-type `gbrain-base-v2` contract and replacing unstructured attendee strings with typed `attendees:` wikilinks — into a static repository check.
- `tools/check/rules/page-types.mjs` enforces both the 20 canonical user-authored page types and structured `attendees:` wikilinks across all `16` `gskills`-owned vault skills on every CI run so new users never accumulate that schema drift.

## Measurement boundary and local verification

The raw `3.57`-day telemetry log comes from a personal production agent and is not committed to this public repository (see [History and evaluation provenance](../README.md#history-and-evaluation-provenance)). You can verify the routing stack, additive OpenClaw config plan, `oss-radar-compendium` validator, and static vault-schema checks directly from this repository:

```bash
# 1. Offline standalone skill-routing suite (zero API keys, no GBrain required)
bun --no-env-file --config=/dev/null test test/standalone

# 2. Offline oss-radar-compendium deterministic validator demo (<5s, synthetic repos)
node skills/oss-radar-compendium/scripts/radar.mjs demo

# 3. Static gbrain-base-v2 20-type and structured-attendees check across all gskills-owned vault skills
node tools/check/run.mjs --only page-types

# 4. Full repository static check suite and archived routing baseline recount
node tools/check/run.mjs
bun bench/recount.ts
```

After installing `gskills` locally, confirm your own index and OpenClaw config plan:

```bash
# Standalone harnesses (Claude Code / Codex)
gskills doctor
gskills check --installed
gskills skills index build --catalog claude-code-plugins --json
gskills skills index build --catalog codex-user --json

# OpenClaw Level-0 dry-run preview (prints the single config change without modifying OpenClaw)
GSKILLS_HOME=~/.gskills-openclaw ./install.mjs --harness openclaw --config-plan
```

## Related docs

- [Which skills the agent sees, and why](skill-resolver.md) — per-turn suggestion blocks, session budget, and standalone vs. linked GBrain behavior
- [Install and upgrade](install.md#openclaw) — OpenClaw Level-0 extra directory placement and host-skill precedence
- [Levels](levels.md#on-openclaw) — Level 0 vs. Levels 1–3 on OpenClaw and other harnesses
- [Supported harnesses and reproducible proof matrix](harnesses.md) — 4-harness containerized and native OAuth proofs
- [What the routing bench measured](../README.md#what-the-routing-bench-measured) — archived offline word-matching baseline (`pub-7`)
