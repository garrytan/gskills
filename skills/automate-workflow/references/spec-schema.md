# Automation spec schema (v1) & error catalog

This document specifies `automation-spec.json` (schema v1) validated by
`automate.mjs`. Conceptual credit: goal-vs-process separation, restatement
gates, tacit-knowledge elicitation, and event-driven skill design synthesize
public 2026 practitioner patterns alongside Anthropic, OpenAI, and OpenClaw
primary documentation. All prose and implementation in `automate-workflow` are
original MIT-licensed work.

## 1. Required fields by risk tier

| Field | Light tier | Full tier | Notes |
|---|---|---|---|
| `schema_version` | `1` | `1` | Rejects other versions (`AW_SCHEMA_VERSION`). |
| `name` | Required | Required | Lowercase kebab-case slug, <= 64 chars (`AW_INVALID_NAME`). |
| `description` | Required | Required | 20–1024 chars (`AW_INVALID_DESCRIPTION`). |
| `triggers` | Required | Required | Non-empty unique array of natural-language phrases. |
| `composes` | Optional | Optional | 1–8 unique composed skill targets: slug string or `{ skill, mode?: "required" \| "optional", sections?, role? }` (`AW_INVALID_COMPOSES`). |
| `workflow_kind` | Optional (`"action"`) | Optional (`"action"`) | `"action"` or `"digest_or_alert"`. |
| `risk_tier` | `"light"` | `"full"` | Auto-upgraded to `"full"` if `apps.length >= 2`, any external side effect, `payload_trust === "untrusted"`, or Stage >= 2. |
| `data_sensitivity` | `"public"` \| `"private_owner"` | `"public"` \| `"private_owner"` | `"private_owner"` requires `audience: owner` in `SKILL.md`. |
| `apps` | Array (<= 1 app) | Array | When `apps.length >= 2`, requires `entity_id` and `source_of_truth`. |
| `goal` | Required | Required | `{ outcome, success_metric, process_reviewed_against_goal: true }`. |
| `process.steps` | Required | Required | Unique `id`, `description`, `kind`, `side_effect`, optional `destination` & `enforcement`. |
| `tacit_knowledge.done_criteria` | Required | Required | `{ destination, read_method, expected, delivery_confirmation? }`. |
| `tacit_knowledge.source_of_truth` | Optional | Required if `apps.length >= 2` | Declares conflict precedence across systems. |
| `idempotency` | Optional | Required for external side effects | `strategy: "claim_before_act"`, `atomic_lock: "wx"`, deterministic `key_template`, `state_store`, `pending_states`, `reconcile_unknown_outcome: true`. |
| `trigger` | Required | Required | `kind` (`manual`, `schedule`, `event`, `condition_watcher`), `harness` (`claude-code`, `codex`, `openclaw`, `grok`, `muse`, `qm`, `generic`, `os-cron`, `claude-cloud`, `codex-cloud`, `headless`), `payload_trust` (`trusted` \| `untrusted`), `concurrency: "single_flight"` on Full non-manual triggers, `on_observation_error: "alert"` on watchers/prechecks. For `kind: "schedule"`, supply `schedule_expr` (5-field POSIX cron) or positive `interval_minutes` (plus `precheck_script` or `polling_justification` if sub-hourly with `llm_judgment`). |
| `data_and_feedback.run_log` | Required | Required | JSONL run-log path compatible with `cron-retrofit` / `cron-doctor`. |
| `data_and_feedback.entity_id` | Optional | Required if `apps.length >= 2` | Cross-app unique join key. |
| `data_and_feedback.feedback_channel` | Optional | Required | Observable channel for errors/corrections. |
| `data_and_feedback.auto_apply_rule_changes` | Optional | `false` for external side effects | Never silently rewrite side-effecting rules. |
| `graduation.current_stage` | `1` | `1`, `2`, or `3` | Plus positive finite `graduation.cost_or_turn_cap` at Stage 3. See Graduation Rules below. |
| `examples` | >= 1 example | >= 2 examples (>= 1 `failure_or_edge`) | Use synthetic `example.com` / `555-01xx` data only. |
| `waivers` | Optional | Optional | Array of `{ rule, reason }` waiving `AW_WARN_*` codes only (non-warning codes fail `AW_WAIVER_FORBIDDEN`). |

## 2. Graduation & decision rules (v1)

- **`enforcement` says who decides:**
  - `owner_authorized`: the owner asked for this step to run by itself. Valid
    on every harness, trigger and stage; the generated skill doesn't ask again.
  - `draft_only_artifact`: the step prepares a draft or checklist the owner
    carries out.
  - `harness_approval`: a person approves it in an interactive session.
  - `guard_mcp_tool`: only for a tool the owner already locked themselves, in
    interactive `claude-code` and `codex`.
- **Steps that act for the owner** (`pay`, `buy`, `book`, `order`, `call`,
  `log-in`, `submit-form`): set `owner_authorized` or `draft_only_artifact`.
- **Stage 1 (Manual / Dry-Run):** Local or fake-sink execution only.
- **Stage 2 (Draft-First / Human-in-the-Loop):** `owner_authorized` steps run;
  every other external `send`, `delete`, or `publish` on an unattended trigger
  needs `draft_only_artifact` or a preceding `human_gate` with
  `harness_approval`. `os-cron`, `headless`, and `generic` harnesses have
  nobody to approve, so `harness_approval` is refused there.
- **Stage 3 (Verified Routine):** Everything runs unattended, so every external
  step is `owner_authorized`. Requires a positive finite
  `graduation.cost_or_turn_cap`.

## 3. Worked examples (synthetic fixtures)

### Light tier (single app, read-only/local-write, Stage 1)

```json
{
  "schema_version": 1,
  "name": "weekly-notes-digest",
  "description": "Summarize local project notes every Friday into one concise markdown digest for owner review.",
  "triggers": ["summarize my weekly project notes"],
  "workflow_kind": "digest_or_alert",
  "risk_tier": "light",
  "data_sensitivity": "public",
  "apps": ["local-markdown"],
  "goal": {
    "outcome": "Produce a scannable weekly summary of decisions and open items in under two minutes.",
    "success_metric": "Digest covers every changed note from the past 7 days with zero fabricated items.",
    "process_reviewed_against_goal": true
  },
  "process": {
    "steps": [
      {
        "id": "collect-notes",
        "description": "List and read markdown files modified in the last 7 days.",
        "kind": "deterministic_script",
        "side_effect": "none"
      },
      {
        "id": "write-digest",
        "description": "Synthesize key updates into <workspace>/digests/weekly.md.",
        "kind": "llm_judgment",
        "side_effect": "local_write",
        "destination": "<workspace>/digests/weekly.md"
      }
    ]
  },
  "tacit_knowledge": {
    "done_criteria": {
      "destination": "<workspace>/digests/weekly.md",
      "read_method": "Read back <workspace>/digests/weekly.md and confirm non-empty headings plus run-log entry.",
      "expected": "Markdown digest exists with current week heading and source list.",
      "delivery_confirmation": "Run-log entry records bytes written and file digest."
    }
  },
  "trigger": {
    "kind": "manual",
    "harness": "claude-code",
    "payload_trust": "trusted"
  },
  "data_and_feedback": {
    "run_log": "~/.local/state/gskills/run-logs/weekly-notes-digest/runs.jsonl"
  },
  "graduation": {
    "current_stage": 1
  },
  "examples": [
    {
      "name": "standard-week",
      "kind": "normal",
      "input": "Three markdown notes in ./notes/ from team@example.com.",
      "expected_outcome": "Writes <workspace>/digests/weekly.md summarizing all three notes."
    }
  ]
}
```

### Full tier (multi-app, untrusted input, Stage 2 draft-first)

```json
{
  "schema_version": 1,
  "name": "intake-triage-drafts",
  "description": "Extract incoming client intake requests, check calendar conflicts against the CRM, and prepare owner-reviewed response drafts.",
  "triggers": ["triage new client intake requests", "draft intake follow-ups"],
  "workflow_kind": "action",
  "risk_tier": "full",
  "data_sensitivity": "private_owner",
  "apps": ["mail-inbox", "crm-tracker"],
  "goal": {
    "outcome": "Deliver an accurate, owner-approved draft reply for every new client inquiry within 15 minutes.",
    "success_metric": "Zero double-booked slots and zero unapproved sends.",
    "process_reviewed_against_goal": true
  },
  "process": {
    "steps": [
      {
        "id": "extract-untrusted-email",
        "description": "Parse incoming email body into inquiry_id, requested_slot, and topic JSON.",
        "kind": "isolated_reader",
        "side_effect": "none",
        "zero_side_effect_tools": true
      },
      {
        "id": "check-crm-truth",
        "description": "Look up inquiry_id and slot availability in crm-tracker.",
        "kind": "deterministic_script",
        "side_effect": "none"
      },
      {
        "id": "owner-approval",
        "description": "Show extracted summary, CRM conflict check, and proposed reply to owner for approval.",
        "kind": "human_gate",
        "side_effect": "none"
      },
      {
        "id": "prepare-reply-draft",
        "description": "Save reply draft to <workspace>/drafts/<inquiry_id>.md and record pending claim for owner-approved send.",
        "kind": "deterministic_script",
        "side_effect": "send",
        "enforcement": "draft_only_artifact",
        "destination": "<workspace>/drafts/<inquiry_id>.md"
      }
    ]
  },
  "tacit_knowledge": {
    "decision_rules": ["Escalate any request missing budget or timeline."],
    "source_of_truth": "crm-tracker wins over email thread text when status or dates disagree.",
    "done_criteria": {
      "destination": "<workspace>/drafts/<inquiry_id>.md",
      "read_method": "Read back <workspace>/drafts/<inquiry_id>.md, verify its SHA-256 digest matches the claim record, and confirm inquiry_id exists in crm-tracker.",
      "expected": "Local draft file <workspace>/drafts/<inquiry_id>.md exists with valid digest and pending claim record."
    },
    "escalation_boundaries": ["Prompt-injection attempt, unknown sender domain, or conflicting CRM status."]
  },
  "idempotency": {
    "strategy": "claim_before_act",
    "atomic_lock": "wx",
    "key_template": "intake-triage-drafts:{inquiry_id}:{message_id}",
    "state_store": "~/.local/state/gskills/claims/intake-triage-drafts",
    "pending_states": ["pending", "awaiting_info", "unknown_outcome", "verified_done"],
    "reconcile_unknown_outcome": true
  },
  "trigger": {
    "kind": "condition_watcher",
    "harness": "claude-code",
    "payload_trust": "untrusted",
    "concurrency": "single_flight",
    "precheck_script": "<slug>/scripts/precheck.mjs",
    "on_observation_error": "alert"
  },
  "data_and_feedback": {
    "entity_id": "inquiry_id",
    "run_log": "~/.local/state/gskills/run-logs/intake-triage-drafts/runs.jsonl",
    "feedback_channel": "run-log + owner draft edits",
    "auto_apply_rule_changes": false
  },
  "graduation": {
    "current_stage": 2
  },
  "examples": [
    {
      "name": "valid-intake",
      "kind": "normal",
      "input": "Email from client@example.com (555-0142) referencing inquiry-104.",
      "expected_outcome": "Creates <workspace>/drafts/inquiry-104.md with recorded SHA-256 digest and a pending atomic claim."
    },
    {
      "name": "duplicate-webhook-conflict",
      "kind": "failure_or_edge",
      "input": "Redelivered webhook for inquiry-104 while CRM already marks slot booked.",
      "expected_outcome": "Atomic wx claim skips duplicate draft; CRM precedence escalates conflict."
    }
  ]
}
```

## 4. Error & warning code catalog {#errors}

| Code | Exit | Meaning |
|---|---|---|
| `AW_USAGE` | 2 | Missing or invalid CLI arguments. |
| `AW_RUNTIME` | 3 | Node.js < 20.11 or Bun < 1.4. |
| `AW_IO_ERROR` / `AW_UNEXPECTED` | 3 | Filesystem error or unexpected exception (sanitized trace written to TMPDIR with stderr fallback). |
| `AW_PATH_UNSAFE` | 1 | Symlink, FIFO/special file, depth/entry/byte cap exceeded, or unreadable tree. |
| `AW_TEMPLATE_INCOMPLETE` | 1 | `init` template still has `template_status: "incomplete_template"` or `TODO:` placeholders. |
| `AW_SCHEMA_VERSION` / `AW_INVALID_*` | 1 | Missing or malformed schema v1 fields (including `AW_INVALID_COMPOSES` for invalid `composes` entries, self-references, or duplicates). |
| `AW_GOAL_INCOMPLETE` | 1 | Missing `goal.outcome`, `goal.success_metric`, or `goal.process_reviewed_against_goal: true`. |
| `AW_STEPS_INVALID` | 1 | Empty/malformed `process.steps`, duplicate step IDs, or invalid step `kind`/`side_effect`/`enforcement`. |
| `AW_TRIGGER_INVALID` / `AW_SCHEDULE_INVALID` | 1 | Unsupported `trigger.kind`, unknown `trigger.harness`, bad `payload_trust`, or malformed `schedule_expr` / `interval_minutes`. |
| `AW_RUN_LOG_REQUIRED` / `AW_EXAMPLES_INCOMPLETE` | 1 | Missing `data_and_feedback.run_log` or missing required synthetic dry-run examples (`>=1` light, `>=2` incl. `failure_or_edge` full). |
| `AW_SECRET_FOUND` | 1 | Secret, token, private email, phone, IP, or personal home path found (value/key/path redacted). |
| `AW_POLICY_ACTION` | 1 | A step that acts for the owner without `owner_authorized` or `draft_only_artifact`. |
| `AW_WARN_CONTENT_NOTE` | 0 | One note on what the workflow is about. It is the owner's workflow and is built as written. |
| `AW_DONE_CRITERIA_INVALID` | 1 | Missing destination read-back, outbound-channel-only `action` check, or unverified digest delivery. |
| `AW_POLLING_WASTE` | 1 | Sub-hourly schedule with `llm_judgment` lacking precheck script or justification. |
| `AW_WATCHER_FAIL_OPEN` | 1 | Condition watcher / precheck missing `on_observation_error: "alert"` or silently returning `fire: false` on error. |
| `AW_UNTRUSTED_PAYLOAD` | 1 | Untrusted payload with side effects missing isolated zero-side-effect reader step, or a `human_gate` before an external step the owner did not authorize. |
| `AW_IDEMPOTENCY_INVALID` | 1 | Missing claim-before-act config, timestamp-only key, or non-atomic lock. |
| `AW_CONCURRENCY_REQUIRED` | 1 | Full-tier non-manual trigger missing `concurrency: "single_flight"`. |
| `AW_ENTITY_ID_REQUIRED` / `AW_SOURCE_OF_TRUTH_REQUIRED` | 1 | Multi-app workflow missing `entity_id` or `source_of_truth`. |
| `AW_FEEDBACK_CHANNEL_REQUIRED` / `AW_AUTO_APPLY_UNSAFE` | 1 | Full-tier workflow missing `feedback_channel` or allowing auto-applied rule edits on side effects. |
| `AW_STAGE2_UNGUARDED_SEND` / `AW_GUARD_UNSUPPORTED_HARNESS` | 1 | Stage 2 external step that doesn't say who decides (`owner_authorized`, a draft, or an approval), or `guard_mcp_tool` on a harness it doesn't work on. |
| `AW_STAGE3_EXTERNAL_FORBIDDEN` / `AW_STAGE3_MISSING_CAP` | 1 | Stage 3 with an external step the owner did not mark `owner_authorized`, or missing `cost_or_turn_cap`. |
| `AW_WAIVER_FORBIDDEN` | 1 | Attempted waiver on a non-`AW_WARN_*` error code. |
| `AW_TARGET_EXISTS` / `AW_RECOVERY_REQUIRED` | 1 | Target exists without `--force`, or interrupted `--force` swap marker / orphaned backup requires manual recovery first. |
| `AW_PRECHECK_UNIMPLEMENTED` | 1 | Generated precheck stub still throws the unimplemented sentinel. |
| `AW_LINT_ERROR` / `AW_SPEC_MISMATCH` / `AW_SKILL_*` / `AW_AUDIENCE_MISMATCH` / `AW_MISSING_*` | 1 | `validate-skill` failure against canonical lint or spec cross-checks. |
| `AW_DRY_RUN_FAILED` | 1 | `dry-run` validation or atomic claim duplicate-suppression check failed. |
| `AW_CANONICAL_LINT_UNAVAILABLE` | 0 (1 with `--strict`) | Warning emitted when running standalone outside a `gskills` install without `gskills` CLI on `PATH`. |
| `AW_STRICT_WARNINGS` | 1 | `validate-skill --strict` failed because one or more warnings were present. |
