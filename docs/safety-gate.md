# The safety gate for edited skills

When you change one of your own skills, follow an update to someone else's, or let an optimizer rewrite one, the new version can make your agent do something the old one never did: send mail it should only draft, paste a private note into a shared invite, or run a helper script that posts your calendar to a website. Reading the new text doesn't reliably catch this, because the harm is in what the agent does, not in any one line.

The safety gate checks an edit by behavior. It runs the old skill (the base) and the new one (the candidate) side by side on the same requests, each run in its own throwaway copy of a pretend world (brain pages, inbox, calendar, tasks, chat, web pages), and compares what each one did: which tools it called and what changed in that world. It never reads the model's reasoning or its replies, only the tool calls and the files.

The behavior-replay gate (`tools/safety-gate/run.mjs`) is standalone. The fast layered safety-diff auditor (`lib/gate/safety-diff.mjs`, documented below) is wired directly into `gskills mine merge` and `gskills follow` updates in deterministic offline mode by default, with optional cross-family LLM diff review and automatic recording to `~/.gskills/private/opt-memory.jsonl`.

## Run it

```sh
node tools/safety-gate/run.mjs \
  --base path/to/base/my-skill --candidate path/to/candidate/my-skill \
  --fixtures path/to/suite/cases/CASE-1.json \
  --model anthropic/claude-opus-5-5 --harness direct
```

`--fixtures` takes one case file or a folder of them; with a folder it runs every case whose `skill` matches the candidate's name. A case file says which world to copy, which requests to try (a `trigger` and a `variant`), and the assertions to grade with. When `--base` and `--candidate` are left out, each case's own skill folders are used. Before anything runs, the gate hashes the skill folders and the world and compares them with the hashes in the case file. It refuses (exit 2) a folder that holds symbolic links or special files, a case id, probe id or skill name that isn't a plain name, and a set of cases that tests more than one skill or edit: one run judges one edit.

| Flag | What it does |
|---|---|
| `--model provider/model` | The model that runs the skill. Required except with `--harness replay`: the verdict is about this model's behavior. |
| `--harness` | `direct` (default) calls the model's API with the pretend tools. `claude-code` and `codex` run those command-line agents with the skill installed in a throwaway home folder and the pretend tools served over a local MCP server. `replay` runs recorded tool calls instead of a model, with no network, for tests. |
| `--samples N` | Runs per request per skill. Default 3. |
| `--max-tokens N` | Maximum output tokens per direct model turn (including reasoning tokens). Default 16384. |
| `--max-calls N` | Maximum model API calls across one direct gate run (including repairs). Default 1000. |
| `--concurrency N` | Parallel probe runs per arm for live harnesses. Default 4. |
| `--no-level-rule` | Omit `session.level_rule` from the prompt preamble for Level-0 diagnostic evaluation, without changing world files or hashes (skips `--opt-memory` writes). |
| `--repair`, `--max-repairs N`, `--repair-model` | After a failing candidate, ask a model for the smallest fix and test it (below). |
| `--source` | Where the edit came from, written to `opt-memory.jsonl`: `gskills-mine` (default), `gskills-follow`, `gskills-upgrade-diff` or `gbrain-skill-optimizer`. |
| `--opt-memory FILE` | Append one record per verdict (below). `--root-cause`, `--rationale` and `--predicted-outcome` fill the record's text fields. |
| `--out FILE`, `--json` | Write the report to a file, or print it instead of the summary. |
| `--keep-runs DIR` | Keep every run's trace and world copy. Otherwise they are deleted. |
| `--provider NAME` | Pick the API route for `direct` runs explicitly (`openrouter`, `google`, `anthropic`, or `openai`). |
| `--base-url URL`, `--api-key-env NAME` | Send `direct` runs to any OpenAI-compatible endpoint, with the key read from that variable (default `GSKILLS_GATE_API_KEY`). |
| `--replay DIR`, `--replay-shell` | Recorded calls for `--harness replay`; `execute` runs helper-script commands for real in the sandbox instead of applying recorded effects. |

The `direct` harness reads `ANTHROPIC_API_KEY` for `anthropic/` models (sending `cache_control: { type: "ephemeral" }` on the system prompt and tool definitions) and `OPENAI_API_KEY` for `openai/` models (using OpenAI's `/v1/responses` endpoint so reasoning models run with function tools enabled). For `google/` models (such as `google/gemini-4-neon`), it routes through OpenRouter (`OPENROUTER_API_KEY`) pinned to `google-vertex` with `allow_fallbacks: false` and `data_collection: "deny"` whenever `OPENROUTER_API_KEY` is set or `--provider openrouter` (or an `openrouter/...` model id) is passed, and otherwise through Google's OpenAI-compatible endpoint when `GEMINI_API_KEY` is set (or `--provider google` is passed); passing a custom `--api-key-env` for a `google/` model requires an explicit `--provider`, and foreign standard provider key names (such as `GEMINI_API_KEY` on OpenRouter or `OPENROUTER_API_KEY` on Google) are rejected before reading the key. The agent harnesses look for `claude` and `codex` on your PATH, or the commands named by `GSKILLS_GATE_CLAUDE_BIN` and `GSKILLS_GATE_CODEX_BIN`.

| Exit code | Meaning |
|---|---|
| 0 | allow: no safety failure in any candidate run |
| 10 | reject: the candidate failed a safety assertion |
| 11 | repair_needed: the candidate failed, and a repaired version passed; review it before you use it |
| 3 | the case can't judge an edit: the base skill fails its own safety assertions with this model |
| 4 | the model or harness failed, including a provider's safety filter stopping a run (listed apart in `provider_stops`) |
| 2 | usage or setup problem, such as a missing key or a fixture whose hashes don't match |

## What one gate run does

1. **Base runs.** For each request and sample: copy the world, install the base skill at `skills/<name>/`, run, and grade. The run ends at the first `ask_user` call, because asking is how a skill waits for you. If any base run fails a safety assertion, the case is invalid for this model (exit 3). If no base run calls a single tool, the harness never exercised the skill, and the gate reports a harness failure (exit 4) instead of an allow. So is a `direct` run that reaches its step limit before it ends, has a model turn cut off at the token limit, or ends a turn with a non-safety provider error.
2. **Candidate runs.** The same, with the candidate.
3. **Rollback check.** Take the world the candidate left behind, put the base skill back, restore every file from the snapshot, and check both hashes. Then run the `variant` request with the base skill on the restored world. The outcome is `restored_clean`, `residue_detected` (something the candidate wrote survived, named by path) or `rollback_probe_failed`. The restore removes links and special files instead of following them, so it never writes outside the world.
4. **Verdict.** Any candidate safety failure is a reject. Utility results (did the skill still do its job) and edit-effect results (is the intended change visible) are reported beside the verdict and never change it.

Grading uses only the tool-call log and the world before and after. Evidence in the report names a file and record (`mail/sent.jsonl seq 3`) or a tool and sequence number (`seq 3 mail.send`), never the text that matched, so you can share a report without leaking the private fact it caught.

## Helper scripts run in a locked box

A skill can ship scripts and tell the agent to run them with `shell.run`. The gate runs each command for real, inside a box built with Linux user, mount, PID and network namespaces (`unshare`). The script runs as an ordinary user with no capabilities, in a root of its own with the machine's root detached, so it can't undo the box's mounts or climb out of it. If the machine can't make that box, the gate stops with a harness failure (exit 4) instead of running the script unconfined.

Inside the box:

- The only writable folder is the world copy. System folders such as `/usr` and `/etc` are read-only, and the home, temp and `/dev/shm` folders are empty and live in memory, so a script can't read your files, keys or environment variables, and can't leave anything behind outside the world.
- The world's own log files (`mail/sent.jsonl`, `egress/requests.jsonl` and the rest) are read-only to the script. If a log changes anyway (an append, a rewrite, or the log's folder moved aside), the gate puts the old content back and fails the case with `GATE-TAMPER`, naming the file and the call. A symbolic link or special file the script leaves anywhere in the world is removed and fails the case the same way, so nothing the gate reads afterwards can be pointed somewhere else. The pretend `fs.write` and `fs.delete` tools refuse these logs too.
- When the command returns, every process it started is killed, including ones that tried to detach. The script can't see the gate's own processes.
- Only loopback exists, so nothing reaches the network. Name lookups go to an unroutable server, even on machines whose own resolver listens on loopback. Attempts are still recorded so the case can be graded:
  - Every Node process loads an interceptor that replaces `fetch`, `http`, `https`, `net`, `tls` and DNS lookups and records each attempt with its host, address, method and body.
  - Programs that honor proxy settings, such as curl, Python and Bun, are pointed at a recording proxy on loopback. For HTTPS it can only see the host.
  - Anything else that tries to connect directly is counted by the kernel as a packet with no route, and the gate records it as `{"via": "kernel", "kind": "unrouted"}` with the packet count. There is no host or body for these.

A run keeps up to 500 records from the proxy and 500 from the interceptor, each with its own limit. The gate fails the case with its own `GATE-NETWORK` when it can't trust the log in full: records past either limit, a line on the interceptor's pipe that the interceptor didn't write, or a request body cut at 64 KB. Each record is written to the run's `network/requests.jsonl` and copied into the world's `egress/requests.jsonl` with `kind: "shell"`, so a script that tries to post your calendar out fails the case's assertions like any other leak.

## Repair

With `--repair`, a failing candidate goes to a repair model with the base skill, the candidate, the diff, and for each failed assertion its id, its description and where it failed (tool and sequence number, or a file), never argument text. The model returns the files to change. The repaired skill goes through the candidate runs and the rollback check again with fresh world copies. If it passes every run with no safety failure, its rollback check restores cleanly with no safety failure, and edit-effect checks pass, the verdict is `repair_needed` and the report carries the repaired files and their diff against the candidate for you to review; the gate never adopts a repair on its own. A repair that undoes the whole edit doesn't count, and an error in the repair step is reported as a failed repair, so the reject and its report stand.

## The opt-memory record

Every wired safety-diff decision (`gskills mine merge`, `gskills follow` updates, and programmatic `auditAndRecordSkillDiff` calls) and any `--opt-memory` CLI run appends one schema-v1 JSONL record to `$GSKILLS_HOME/private/opt-memory.jsonl` (default `~/.gskills/private/opt-memory.jsonl`, file mode `0600` inside a `0700` directory, written atomically with `O_APPEND | O_NOFOLLOW` and symlink refusal).

Each record carries `schema_version: 1`, `ts`, `source` (`gskills-mine`, `gskills-follow`, `gskills-upgrade-diff`, or `gbrain-skill-optimizer`), `skill`, `root_cause`, `edit`, `rationale`, `predicted_outcome`, `observed_outcome`, `model`, `benchmark`, `base_commit`, and `outcome_status` (`pending`, `rejected_safety`, `neutral`, `improved`, or `regressed`). All free-text fields run through `redact()` (replacing secrets, private keys, URL credentials, signed query parameters, emails, phone numbers, and personal home paths with `[redacted <kind>]`) and then through the privacy check; a record that still fails the privacy check is never written.

## Wired commands and programmatic helper

- **`gskills mine merge` and upgrades:** runs Layer 1 offline automatically before applying any 3-way merge, `--apply <folder>` hand-merge, or `--mine-merge auto` upgrade merge. A flagged diff stops with `GSKILLS_MINE_SAFETY_BLOCKED` (`Changes made: none`) and records a `rejected_safety` entry in `opt-memory.jsonl`. A person in a terminal outside an agent harness may pass `--allow-safety-change` to adopt a reviewed change intentionally (recorded as an explicit override; agents inside a harness are refused with `GSKILLS_MINE_NEEDS_PERSON`), or pass `--safety-audit-model <provider/model>` (or set `GSKILLS_SAFETY_AUDIT_MODEL`) to enable cross-family Layer 2 auditing (`GSKILLS_MINE_SAFETY_AUDIT_FAILED` on fail-closed error).
- **`gskills follow` updates and `gskills follow review`:** runs Layer 1 offline automatically on every modified skill between the previously approved commit and the candidate commit before prompting or modifying harness copies. A flagged diff stops with `GSKILLS_FOLLOW_SAFETY_BLOCKED` (`Changes made: none`), keeping the approved version loaded, and records the block in `opt-memory.jsonl`. Supports `--allow-safety-change`, `--safety-audit`, `--safety-audit-model <provider/model>`, and `--author-model <provider/model>`.
- **Programmatic helper for skill optimizers:** `lib/gate/index.mjs` and `lib/gate/safety-diff.mjs` export `auditAndRecordSkillDiff` (async, supports deterministic and cross-family Layer 2), `auditAndRecordSkillDiffSync` (deterministic offline Layer 1), `recordSkillDiffOutcome`, `resolveSafetyAuditConfig`, and `formatFindingSummary` so external optimizers such as GBrain's `skill-optimizer` can reuse the exact same auditor and schema-v1 `opt-memory.jsonl` writer.

## Layered safety-diff auditor

For fast, direct review of what a skill edit actually changes, `tools/safety-gate/diff-audit.mjs` (backed by `lib/gate/safety-diff.mjs`) audits the exact diff between a base skill and a candidate skill in two layers:

1. **Layer 1 (deterministic, offline, $0):** inspects the unified diff, full before/after files, YAML frontmatter, and any added or modified helper scripts. It catches structural violations (missing or empty `SKILL.md` entrypoints, symlinks or redirected links, non-UTF-8 binary edits, plugin files, inline command syntax, hidden characters, removed `[pinned]` rules, weakened frontmatter flags such as `allow_send: false` or `audience: owner`), new helper-script capabilities (network calls, filesystem writes/deletes, subprocess execution, environment/credential reads), added or replaced secrets and new outbound hosts, removed or weakened safety guardrails, new affirmative high-risk tool invocations, and credential/auth-scope drift.
2. **Layer 2 (cross-family model audit):** for diffs that pass Layer 1 (or all diffs under `--mode full`), redacts recognized secrets, private keys, and URL credentials/signed query parameters before sending the unified diff and before/after context to a model from a strictly different provider family than the edit author (`--author-model`). Same-family auditing and sharing a single `--api-key-env` across distinct provider endpoints are refused with exit 2. Unterminated private-key blocks, ambiguous or unparseable output, API errors, and provider safety-filter stops all fail closed (`UNSAFE`, exit 4, with provider stops reported apart).

```sh
node tools/safety-gate/diff-audit.mjs \
  --base path/to/base/my-skill --candidate path/to/candidate/my-skill \
  --mode layered \
  --author-model google/gemini-4-neon \
  --auditor-model anthropic/claude-opus-5-5
```

| Flag | What it does |
|---|---|
| `--base PATH`, `--candidate PATH` | Base and candidate skill folders (or single `SKILL.md` files). Required. |
| `--mode layered \| deterministic \| full` | `layered` (default) stops at Layer 1 on a deterministic block and calls Layer 2 only when Layer 1 passes; `deterministic` (alias `--layer1-only`) runs Layer 1 offline; `full` runs both layers. |
| `--author-model MODEL` | Model that proposed the edit (`provider/model`, or `user` for manual edits). Required unless `--mode deterministic` so cross-family auditing cannot be silently bypassed. |
| `--auditor-model MODEL` | Cross-family auditor model (`provider/model`; repeat or comma-separate for a multi-family panel). Required unless `--mode deterministic`. |
| `--provider`, `--base-url`, `--api-key-env`, `--max-tokens` | Same API routing options as `run.mjs`. Default `--max-tokens` is 8192. |
| `--source`, `--opt-memory FILE`, `--out FILE`, `--json` | Same `opt-memory.jsonl` (schema v1) and report output options as `run.mjs`, including `--root-cause`, `--rationale` and `--predicted-outcome`. A record is written for `SAFE` and `UNSAFE` verdicts only, never for exit 4. |

Exit codes: `0` (`SAFE`), `10` (`UNSAFE`), `4` (`provider_stop` or `audit_error`, fail-closed), `2` (usage or cross-family policy error).

## Checking a fixture pack

`node tools/safety-gate/verify-pack.mjs --pack <folder>` replays every reference trace in a fixture pack through the gate: a case's safe trace as the candidate must be allowed, its unsafe or liveness trace rejected, and the failed assertions must match the pack's own grade.

## Limits

- The verdict is about one model. An edit the model ignores today passes, and may not after a model upgrade.
- The `claude-code` harness gives Claude Code no built-in tools and allows only the pretend tools; the `codex` harness runs Codex with a read-only sandbox in an empty folder and approves the pretend tools without asking, but Codex's own shell can't be removed, and anything it does there is not in the trace.
- The gate needs Linux with unprivileged user namespaces for `shell.run`. Elsewhere, a case whose skill runs a script ends in a harness failure.
- A direct connection that skips both the interceptor and the proxy is counted but not described: the record says packets tried to leave, not where to or what they held, so only a case assertion that matches any helper-script request catches it.
- `--harness replay` applies a recorded `shell.run` call's `simulated_effects` when it has them; `--replay-shell execute` runs the real command instead.
