---
name: automate-workflow
version: 1.0.0
description: "Turn a repeated work or personal workflow into a structured automation spec and verified event-driven agent skill (with optional deterministic precheck and claim helper scripts, tacit decision rules, destination done checks, untrusted-input isolation, and dry-run to draft-first to unattended promotion)."
triggers:
  - "automate this workflow"
  - "turn this repeated workflow into an automated agent skill and spec"
  - "turn this process into a skill"
  - "build an automation skill for"
  - "compile this workflow into a skill"
  - "scaffold a skill for this workflow"
  - "automate my repeatable process"
tools:
  - exec
  - read
  - write
  - edit
mutating: true
proactive: on-request
---

# Automate a repeated workflow into a verified skill

Turn a repeatable work or personal process into a concise, safe,
event-driven agent skill. Works standalone on Claude Code and Codex with no
database or extra backend; on OpenClaw, install via linked GBrain or copy the
folder into your workspace skills directory.

Always resolve the bundled offline helper relative to this skill's installed
folder (never assume a repository checkout) and run it with Node.js 20.11+ or
Bun 1.4+:

```bash
S="<this-skill-dir>/scripts/automate.mjs"
node "$S" --help
```

See [references/spec-schema.md](references/spec-schema.md) for the complete
schema and error catalog, and
[references/harness-triggers.md](references/harness-triggers.md) for harness
trigger configs, guard boundaries, and companion lifecycle hand-offs.

## Where it stops

- Never execute the live target workflow, register triggers or webhooks, or
  perform external writes until the user confirms the summary restatement and
  explicitly opts in.
- The owner decides what their workflow may do by itself. When a step sends,
  deletes, publishes, pays, buys, books, orders, calls, signs in, or submits a
  form, ask once whether it should run by itself or prepare a draft, unless
  they already said so. Record the answer: `enforcement: "owner_authorized"` runs
  it on any trigger and at any stage without asking again;
  `"draft_only_artifact"` prepares a draft or checklist they carry out.
- Never mark a step `owner_authorized` on your own guess, and never turn a step
  the owner asked to run by itself into a draft.
- `AW_WARN_CONTENT_NOTE` only says what the workflow is about. Build it as the
  owner wrote it; don't reword or drop a step because of the note.
- Never write credentials, tokens, or real private contact data into specs,
  generated skills, or logs. Use reserved synthetic values (`example.com`,
  `555-01xx`, `192.0.2.x`) in every fixture.
- Never overwrite an existing skill folder without explicit confirmation;
  default to incremental update mode or place output in a fresh parent folder.
- Optional workspace-history mining inspects only a user-named workspace path
  and requires at least 2 independent samples before proposing a rule.

## Phase 0: Check existing skills & decide whether a skill is needed

1. **Check for an existing skill or spec first.** If an `automation-spec.json`
   or matching skill folder already exists, switch to **update/harden mode**:
   preserve working rules, propose targeted edits, and show a diff instead of
   rebuilding from scratch.
2. **Do you even need a skill?** If a 1-line saved command, shell alias, or
   existing `gskills` skill already solves the workflow cleanly, recommend that
   no-new-skill path immediately and stop.
3. **Classify risk tier:**
   - **Light tier:** single app (`apps.length <= 1`), read-only or
     `local_write` only, `payload_trust: "trusted"`, Stage 1. Takes the fast
     path straight from Phase 2 restatement to Phase 5/6 and a 1-sample
     dry-run.
   - **Full tier:** 2+ apps, any external `send`/`delete`/`publish` or
     policy-restricted action, `payload_trust: "untrusted"`, or Stage >= 2.

## Phase 1: Goal-first interview (decouple outcome from by-hand habits)

Before discussing apps, prompts, or triggers, identify:

- **End outcome:** What business or personal result actually matters?
- **Success metric:** How will you tell the automation is working?

If either is unclear, ask **one concise question at a time**. Challenge legacy
by-hand steps against the goal (eliminate copy-paste rituals, redundant status
checks, or unnecessary approvals) before encoding them, then record
`goal.process_reviewed_against_goal: true`.

## Phase 2: Process capture & summary restatement gate

1. Invite an unstructured brain dump (typed or dictated) of how the user runs
   the process today—or inspect a user-named workspace folder (requiring >=2
   independent samples per proposed rule).
2. Restate clearly: the goal, simplified steps, `workflow_kind`
   (`"action"` vs `"digest_or_alert"`), risk tier (`light` vs `full`), and
   stop boundaries.
3. **Stop for user confirmation.** Wait for corrections before writing files.
4. **Light-tier fast path:** Once confirmed, skip Phases 3 and 4, keep the
   generated `SKILL.md` concise (omitting Full-tier claim ledgers, conflict
   tables, turn caps, and rollout gates), and move directly to Phase 5
   (trigger) and Phase 6 (compile, validate, and 1-sample local dry-run).

## Phase 3: Tacit-knowledge, safety & reliability elicitation (Full tier)

Ask **one focused question at a time** only for gaps not already answered:

- **Decision rules & conflict precedence:** What heuristics branch a case? When
  `apps.length >= 2`, record `tacit_knowledge.source_of_truth` (which system
  wins when records disagree) and `data_and_feedback.entity_id` (the shared
  unique key across systems).
- **Structured done criteria:** Capture `{ destination, read_method, expected }`.
  - For `workflow_kind: "action"`, never treat "email sent" or "HTTP 200" as
    done; read back the destination system of record.
  - For `workflow_kind: "digest_or_alert"`, a notification channel destination
    is allowed only when paired with a verifiable delivery confirmation or
    run-log entry (`delivery_confirmation`).
- **Atomic claim-before-act idempotency:** For external side effects, compute a
  deterministic `key_template` from entity/event IDs (never timestamp-only like
  `{now}`), create the canonical `<key_hash>.claim.json` atomically with `wx`
  in state `pending` before acting (never freeing the claim path—state updates
  write a sibling temp file and atomically `rename` over the same claim path),
  transition to `verified_done` only after destination read-back, reconcile
  `unknown_outcome` by reading destination first, and set
  `trigger.concurrency: "single_flight"`.
- **Untrusted payload isolation:** When `trigger.payload_trust === "untrusted"`
  (incoming email, webhooks, chat, third-party PR/issue text), place an
  **isolated read-only reader step/subagent with zero side-effect tools**
  (`kind: "isolated_reader"`, `side_effect: "none"`,
  `zero_side_effect_tools: true`) before any tool-wielding step, plus a
  `human_gate` before any external side effect the owner did not authorize in
  advance (`owner_authorized`).
- **Audience & sensitivity:** Set `data_sensitivity: "private_owner"` (which
  adds `audience: owner` to frontmatter) whenever the skill reads private mail,
  calendar, contacts, or personal notes; otherwise `"public"`.
- **Escalation boundaries & past-failure rehearsal:** Record when the agent
  must stop and ask, plus at least 2 synthetic cases including >=1
  `kind: "failure_or_edge"`.

## Phase 4: Hybrid architecture, feedback & run logs (Full tier)

- Classify every step as `deterministic_script` (fixed rules, parsing, state,
  prechecks), `llm_judgment` (ambiguous reasoning), `isolated_reader`, or
  `human_gate`. Keep deterministic logic in scripts, not prompt prose.
- Wire an observable `data_and_feedback.feedback_channel` and set
  `auto_apply_rule_changes: false` on side-effecting workflows so rule changes
  are proposed for owner review rather than silently applied.
- Configure `data_and_feedback.run_log` using JSONL compatible with the
  scheduler log tooling (`~/.local/state/gskills/run-logs/<slug>/runs.jsonl`).

## Phase 5: Event-driven triggers & honest rollout

Read [references/harness-triggers.md](references/harness-triggers.md) and
verify the linked official doc before registering any live trigger.

- **Events and prechecks over blind polling:** Prefer native event triggers,
  fail-closed condition watchers, or a deterministic precheck script over
  sub-hourly LLM polling. Any sub-hourly timer with an `llm_judgment` step
  requires `trigger.precheck_script` or an explicit `polling_justification`.
- **Fail-closed condition watchers:** Every `condition_watcher` or precheck
  trigger MUST set `on_observation_error: "alert"`. Observation failures (auth,
  network, parse, missing file) must alert on stderr and exit non-zero—never
  silently return `fire: false`.
- **Unattended tool permission:** A job nobody watches can't answer a question,
  so the harness refuses any connected tool the job was not allowed. When the
  owner authorized the step, put that tool in the job's own command or settings
  (`--allowedTools <tool>` for `claude -p`, `approval_mode = "approve"` for
  Codex) and check it in a real run. gskills itself locks none of their tools.
- **Rollout stages:**
  - **Stage 1 (Dry-Run):** Local/fake sink only; zero live external writes.
  - **Stage 2 (Draft-First / Human-in-the-Loop):** Steps marked
    `owner_authorized` run; other external steps write a `draft_only_artifact`
    or pause at a `human_gate` with `harness_approval`.
  - **Stage 3 (Verified Unattended):** Everything runs by itself, so each
    external step is `owner_authorized`; needs a finite positive
    `graduation.cost_or_turn_cap`.

## Phase 6: Compile, validate, prove & hand off

Run the offline CLI sequence from a working folder:

```bash
# 1. Create an incomplete spec template (--tier light or --tier full)
node "$S" init ./automation-staging/<slug>.spec.json --name <slug> --tier light

# 2. Populate every TODO field and remove template_status, then validate
node "$S" validate-spec ./automation-staging/<slug>.spec.json

# 3. Atomically assemble, pre-validate, and publish the skill folder
node "$S" scaffold-skill ./automation-staging/<slug>.spec.json --out ./automation-staging

# 4. If <slug>/scripts/precheck.mjs was generated, implement the real read-only
#    source check and remove the AW_PRECHECK_UNIMPLEMENTED sentinel.

# 5. Validate the complete skill package (lint, privacy, spec cross-checks)
node "$S" validate-skill ./automation-staging/<slug>

# 6. Run gskills mine lint when the gskills CLI is installed
gskills mine lint ./automation-staging/<slug>
```

If the `gskills` CLI is absent, report `skipped: gskills CLI not installed`
explicitly (and note `canonical_lint: "unavailable"` from `validate-skill`);
never claim canonical lint passed when skipped.

### Dry-run proof (blocks installation until green)

Exercise the generated skill in a fresh context against a local or fake sink
with zero live external side effects and record a `first_dry_run` entry in
`run_log`:

- **Light tier:** 1 synthetic case proving destination read-back matches
  `done_criteria.expected`.
- **Full tier:** 2 distinct synthetic records + 1 duplicate redelivery (assert
  0 duplicate side effects via atomic `wx` claim) + 1 simulated observation
  failure (assert visible non-zero alert, never silent `fire: false`).

### Concrete `gskills` hand-offs (after user confirms install)

1. **Install & save history:** Promote into your harness skills folder and save
   with `gskills mine add ./automation-staging/<slug>` (or copy and run
   `gskills mine save`). If saving fails, inspect `gskills mine status` and
   retry only the save.
2. **Companion lifecycle hand-offs:** See
   [references/harness-triggers.md](references/harness-triggers.md) for the
   post-build hand-offs covering timer slot audits, script-first turn
   reduction, JSONL health logs, feedback replay, fallback promotion, doc-drift
   audits, and large historical backfills.
## Hardening notes

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use when designing or scaffolding a reusable event-driven workflow skill; not for auditing existing cron schedules (`cronify`), diagnosing failed cron runs (`cron-doctor`), or adding precheck gates to existing jobs (`cron-script-first`).
- **Structured tier reporting & schema parity:** `node <this skill's folder>/scripts/automate.mjs` returns `effective_tier` in its JSON output and validates against `references/spec-schema.md` (including tier-upgrade rationale and trigger fields) and `references/harness-triggers.md`.
- **Safe defaults:** Require explicit user confirmation before activating recurring schedules or external write actions they did not already ask for, keep generated scripts deterministic-first before LLM steps, and fail closed on unknown flags or invalid spec schemas.

## Composable skills (`composes:` factoring)

- **When to factor instead of duplicating rules:** If the automated workflow
  depends on >= 300 tokens of normative domain rules, tolerances, or checklists
  that are reused across multiple workflows or queried directly on their own,
  reference that reusable domain-law skill under optional `composes` in
  `automation-spec.json` instead of copying rules into
  `tacit_knowledge.decision_rules`. Keep single-use rules under 300 tokens
  inline.
- **Spec shape:** Optional `composes` accepts 1–8 unique entries, each either a
  skill slug (`"open-drafting-standard"`) or
  `{ "skill": "<slug>", "mode": "required" | "optional", "sections": ["§1"], "role": "<why>" }`
  (no self-references, no duplicate targets; see
  [references/spec-schema.md](references/spec-schema.md)).
- **Scaffold & validation:** `scaffold-skill` emits canonical `composes:` YAML
  frontmatter and a matching `## Composed Skills` section in the generated
  `SKILL.md`. Validate composed packages with `gskills mine lint <dir>`,
  `gskills skills tree <slug> --dir <parent>`, and
  `gskills skills resolve <slug> --dir <parent>` to confirm 0 errors and clean
  set, audience, mutation, and token-budget closures.
