# Harness trigger recipes & tool permissions

Verified: 2026-12-06

Always verify the linked primary documentation before registering a live
schedule, event trigger, or webhook on the user's machine.

## 1. Install & runtime footprint by harness

| Harness | How `automate-workflow` installs | `automate.mjs` canonical lint source | Who can approve a tool call |
|---|---|---|---|
| **Claude Code** | Auto-installed standalone via `install.mjs --yes` (no GBrain needed), or via `gskills add scheduled-jobs` on linked installs | `gskills mine lint <dir> --json` (or in-repo `mine-lint.mjs`) | **You, in an interactive session.** In `claude -p` a tool that isn't allowed is refused; an `owner_authorized` step needs `--allowedTools <tool>`. |
| **Codex** | Auto-installed standalone via `install.mjs --yes`, or via `gskills add scheduled-jobs` on linked installs | `gskills mine lint <dir> --json` (or in-repo `mine-lint.mjs`) | **You, in an interactive session.** In `codex exec` a tool that needs an approval is refused; an `owner_authorized` step needs `approval_mode = "approve"` for that tool. |
| **OpenClaw** | Official `gskills` install requires linked GBrain. Without GBrain, copy `automate-workflow/` manually into your OpenClaw workspace skills folder. | Portable fallback (`canonical_lint: "unavailable"`) when `gskills` CLI is not installed | **OpenClaw's own tool policy** and Standing Orders. |
| **Grok Build / Muse Code / QM** (`grok`, `muse`, `qm`) | Standalone via `install.mjs --yes` (or `.agent-skills/` copy for QM). | `gskills mine lint <dir> --json` or portable fallback | **The host's own approval rules.** Never declare `guard_mcp_tool`. |
| **Generic Agent Skills host** (`generic`) | Copy the skill folder into your harness's skills directory. | Portable fallback (`canonical_lint: "unavailable"`) if `gskills` CLI is absent | **Assume nobody can approve:** an external step is `owner_authorized` or `draft_only_artifact`. |
| **OS cron / cloud / headless** (`os-cron`, `claude-cloud`, `codex-cloud`, `headless`) | Run generated deterministic scripts directly under `cron`, `systemd`, `launchd`, or cloud routines. | Portable fallback or `gskills` CLI if present | **Nobody.** An external step is `owner_authorized` or `draft_only_artifact`; never declare `harness_approval` or `guard_mcp_tool`. |

## 2. Trigger mechanisms by harness

### Claude Code

- **Primary docs:**
  - Skills: `https://code.claude.com/docs/en/skills`
  - Cloud Scheduled Tasks & event routines: `https://code.claude.com/docs/en/routines`
  - Local scheduled tasks (`/loop` & Monitor): `https://code.claude.com/docs/en/scheduled-tasks`
  - Skill authoring best practices: `https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices`
- **Event & precheck pattern:**
  - Prefer Cloud Scheduled Tasks with **API webhook** or **GitHub** event
    triggers over tight timers; offset recurring schedules off top-of-hour
    (for example `:07`).
  - For local sessions, stream a read-only watcher script through the Monitor
    tool rather than polling the model every few minutes.
  - Note: `/loop` cannot auto-invoke a skill that sets
    `disable-model-invocation: true`.
  - In headless `claude -p` runs, a connected tool the job was not allowed is
    refused and listed in `permission_denials` while the command exits `0`; add
    `--allowedTools <tool>` for each step the owner authorized, and inspect the
    results rather than trusting the exit code alone.

### Codex & ChatGPT

- **Primary docs:**
  - Building skills: `https://learn.chatgpt.com/docs/build-skills`
  - Plugin/skill authoring: `https://developers.openai.com/plugins/build/skills`
  - Scheduled tasks & app events: `https://learn.chatgpt.com/docs/automations`
- **Event & precheck pattern:**
  - Prefer **app event triggers** where supported, or pair recurring cron/RRULE
    tasks with a read-only precheck script and narrowest sandbox permissions.
  - Run automated project tasks inside isolated **Git worktrees** so background
    runs never collide with active local edits.
  - In `codex exec`, a connected tool that needs an approval is refused
    ("approval policy is never"); set `approval_mode = "approve"` for each tool
    an `owner_authorized` step uses, or write a `draft_only_artifact`.

### OpenClaw

- **Primary docs:**
  - Automations & schedules: `https://docs.openclaw.ai/automation`
- **Event & condition-watcher pattern:**
  - Use `openclaw automations` with headless **condition watchers**
    (`trigger.script` returning `{ fire, message?, state? }`) so idle checks
    consume zero model turns when `fire: false`.
  - Use inbound HTTP webhooks (`/hooks/wake`, `/hooks/agent`) or mail PubSub
    triggers for incoming external events, always routing untrusted payloads
    through an isolated read-only reader step before any tool-wielding turn.
  - Pair `activeHours` / `idleOnly` policies with `concurrency: "single_flight"`.

### OS cron / systemd / launchd fallback

- Run `<slug>/scripts/precheck.mjs` directly from `crontab`, `systemd`
  timers, or `launchd` with `flock` (or an atomic lockfile) for
  `single_flight` execution.
- Only wake the agent harness when the precheck script exits `0` with
  `{"fire": true}`.

## 3. Fail-closed condition watcher contract

Every condition watcher and precheck script must obey two rules:

1. **Idle check (no work):** Exit `0` and print `{"fire": false}` to stdout so
   no model turn runs.
2. **Observation failure (auth expired, HTTP 5xx, malformed JSON, missing
   source):** Write a structured JSON alert (`on_observation_error: "alert"`)
   to stderr and exit **non-zero** (`1`). Never catch an exception and return
   `{"fire": false}`, which silently hides broken automations.

## 4. Untrusted payload isolation contract

When `trigger.payload_trust === "untrusted"` (external email, webhooks, chat
messages, third-party GitHub issues/PRs):

1. Run an isolated read-only reader step or subagent granted **zero
   side-effect tools** (`side_effect: "none"`, `zero_side_effect_tools: true`)
   to extract structured fields into a constrained JSON schema.
2. Validate extracted fields deterministically against allowlists and source of
   truth before any tool-wielding step runs.
3. Require an explicit `human_gate` before any external `send`, `delete`, or
   `publish` action the owner did not mark `owner_authorized`.

## 5. Companion `gskills` lifecycle hand-offs

After the new workflow skill is validated and saved, hand ongoing operations to
the matching companion skills:

- `cronify` *(requires linked GBrain)*: timer slot placement and auditing existing recurring jobs.
- `cron-script-first`: shrinking model turns on legacy scheduled prompts.
- `cron-retrofit` & `cron-doctor`: structured JSONL run logs and health checks.
- `cron-feedback-loop`: single-complaint output tuning with replay.
- `fail-improve-loop`: graduating recurring LLM fallbacks into tested code.
- `skill-promise-audit`: detecting drift between `SKILL.md` and disk later.
- `progressive-batch`: scaling initial historical backfills (>50 items).
