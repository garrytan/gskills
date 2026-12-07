---
name: automate-workflow
version: 1.0.0
description: |
  Turn a repeated work or personal workflow into a reusable, event-driven
  agent skill. Interviews goal-first to strip redundant steps, captures
  decision rules, destination checks, and safety bounds, then scaffolds and
  validates a runnable SKILL.md package that promotes from dry-run to
  draft-first to verified unattended runs. Not for scheduling or tuning an
  existing job (cronify, cron-script-first) or one-off browser tasks
  (browser-use).
triggers:
  - "automate this workflow"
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

**Prerequisites:** Standalone (no GBrain required; works across Claude Code,
Codex, Grok, Muse, QM, OpenClaw, and generic Agent Skills harnesses). Requires
Node.js 20.11+ or Bun 1.4+ for the bundled offline validator.

Always resolve the bundled offline helper relative to this skill's installed
folder (never assume a repository checkout):

```bash
S="<this-skill-dir>/scripts/automate.mjs"
node "$S" --help
```

See [references/spec-schema.md](references/spec-schema.md) for the complete
schema, rollout stage caps, and error catalog, and
[references/harness-triggers.md](references/harness-triggers.md) for harness
trigger configs, guard boundaries, and companion lifecycle hand-offs.

## Where it stops

- Never execute the live target workflow, register triggers or webhooks, or
  perform external writes until the user confirms the summary restatement and
  explicitly opts in.
- Never instruct a generated skill to pay invoices, buy items, book
  reservations, place orders, place phone calls, log into accounts, or submit
  web forms; render those steps strictly as human-executed draft artifacts
  (`enforcement: "draft_only_artifact"`). If a workflow would invoke a public
  web form via `browser-use`, the workflow drafts the task and plan only: the
  agent may pass `--yes` to `browser-use` only after the user approves the
  printed plan (destination, values, and fill-only vs submit) in that turn,
  defaulting to fill-only unless submission is separately approved; one-off
  approval never authorizes recurring form submissions.
- v1 rollout caps (details in [references/spec-schema.md](references/spec-schema.md)):
  Stage 1 is local/fake-sink dry-run only; Stage 2 (draft-first / human gate)
  is the v1 ceiling for external `send`, `delete`, or `publish`; Stage 3
  unattended runs are strictly read-only and `local_write` only.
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
4. **Light-tier fast path:** Once confirmed, skip Phases 3 and 4 **except**
   capturing `tacit_knowledge.done_criteria` and `data_and_feedback.run_log`
   (required at every tier), keep the generated `SKILL.md` concise (omitting
   Full-tier claim ledgers, conflict tables, turn caps, and rollout gates),
   and move directly to Phase 5 (trigger) and Phase 6 (compile, validate, and
   1-sample local dry-run).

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
  `{now}`), use the generated `<slug>/scripts/claim.mjs` helper (atomic `wx`
  `<key_hash>.claim.json` create in state `pending` before acting, atomic
  sibling-temp-rename to `verified_done` after destination read-back),
  reconcile `unknown_outcome` by reading destination first, and set
  `trigger.concurrency: "single_flight"`.
- **Untrusted payload isolation:** When `trigger.payload_trust === "untrusted"`,
  follow the isolated zero-side-effect reader + deterministic validation +
  `human_gate` contract in
  [references/harness-triggers.md](references/harness-triggers.md).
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
  trigger MUST set `on_observation_error: "alert"`. Observation failures must
  alert on stderr and exit non-zero—never silently return `fire: false`.
- **Honest `gskills guard` reality:** `gskills guard` locks named MCP tools in
  interactive `claude-code` and `codex` sessions only. Never declare
  `enforcement: "guard_mcp_tool"` on `grok`, `muse`, `qm`, `generic`,
  `openclaw`, `os-cron`, cloud tasks, or `headless`; on `generic` hosts,
  default external actions to `draft_only_artifact`.

## Phase 6: Compile, implement, validate, prove & hand off

Run the offline CLI sequence from a working folder:

```bash
# 1. Create an incomplete spec template (--tier light or --tier full)
node "$S" init ./automation-staging/<slug>.spec.json --name <slug> --tier light

# 2. Populate every TODO field and remove template_status, then validate
node "$S" validate-spec ./automation-staging/<slug>.spec.json

# 3. Atomically assemble, pre-validate, and publish the skill folder
#    (also emits <slug>/scripts/claim.mjs when idempotency.strategy is claim_before_act)
node "$S" scaffold-skill ./automation-staging/<slug>.spec.json --out ./automation-staging

# 4. Implement EVERY deterministic_script step: map each one to an existing CLI
#    or an implemented script under <slug>/scripts/, and if <slug>/scripts/precheck.mjs
#    was generated, implement the real read-only source check and remove the
#    AW_PRECHECK_UNIMPLEMENTED sentinel.

# 5. Validate the complete skill package (lint, privacy, spec cross-checks)
node "$S" validate-skill ./automation-staging/<slug>

# 6a. Optional structural precheck (verifies claim.mjs & watcher fail-closed; does NOT clear rollout proof)
node "$S" dry-run ./automation-staging/<slug> --structural-only

# 6b. Run your synthetic case(s) against a local/fake sink, write proof JSON, and record passing first_dry_run:
cat > ./automation-staging/<slug>-evidence.json <<'EOF'
{ "cases_tested": 2, "destination_readback_verified": true, "passed": true }
EOF
node "$S" dry-run ./automation-staging/<slug> --evidence ./automation-staging/<slug>-evidence.json

# 7. Run gskills mine lint when the gskills CLI is installed
gskills mine lint ./automation-staging/<slug>
```

If the `gskills` CLI is absent, report `skipped: gskills CLI not installed`
explicitly (and note `canonical_lint: "unavailable"` from `validate-skill`);
never claim canonical lint passed when skipped.

### Dry-run proof (blocks installation until green)

Exercise every implemented step entry point in a fresh context against a local
or fake sink with zero live external side effects, then pass the recorded proof
file to `node "$S" dry-run ./automation-staging/<slug> --evidence <json>`
(omitting `--evidence` exits non-zero with `AW_DRY_RUN_EVIDENCE_REQUIRED`
unless `--structural-only` is passed; only a passing `--evidence` run writes
`mode: "rollout_proof", passed: true` into the `first_dry_run` JSONL record
in `run_log`):

- **Light tier:** 1 synthetic case proving destination read-back matches
  `done_criteria.expected`.
- **Full tier:** 2 distinct synthetic records proving destination read-back,
  plus 1 duplicate redelivery asserting 0 duplicate side effects via
  `<slug>/scripts/claim.mjs` (when `idempotency.strategy === "claim_before_act"`),
  plus 1 simulated observation failure asserting a visible non-zero alert.

### Promote a stage

1. Confirm clean run-log evidence at the current stage (zero unhandled errors
   or duplicate actions) and verify the target stage is within v1 caps.
2. Raise `graduation.current_stage` in `<slug>.spec.json` (adding
   `graduation.cost_or_turn_cap` when promoting read-only/local-write workflows
   to Stage 3) and run `validate-spec`.
3. Re-scaffold with `scaffold-skill --force` (which preserves implemented
   scripts under `<slug>/scripts/`), run `validate-skill`, and repeat
   `dry-run` before updating the installed copy.

### Concrete `gskills` hand-offs (after user confirms install)

1. **Install & save history:** Promote into your harness skills folder and save
   with `gskills mine add ./automation-staging/<slug>` (or copy and run
   `gskills mine save`). If saving fails, inspect `gskills mine status` and
   retry only the save.
2. **Lock interactive side-effect tools:** Suggest exact `gskills guard lock
   <tool>` (or `gskills guard lock codex:<server>/<tool>`) commands for any
   interactive MCP side-effect tool in Claude Code or Codex.
3. **Companion lifecycle hand-offs:** See
   [references/harness-triggers.md](references/harness-triggers.md) for the
   post-build hand-offs.
