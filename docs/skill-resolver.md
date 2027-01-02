# Which skills the agent sees, and why

gskills doesn't dump all 198 skills from the catalog into every turn. On each message, the agent sees your message plus up to three short blocks:

1. **Skill suggestions.** On a standalone install, gskills' local offline matcher (or GBrain's resolver on linked installs) compares the words of your message with each installed skill's name, trigger phrases and description, and shows the agent up to five skills that fit. When even the best match is weak, it shows none. A skill already suggested in this session isn't suggested again, and all suggestions in a session share a token budget (8,000 tokens after a gskills install, unless you set your own); once half is spent, it shows fewer skills.
2. **The pinned block**, at [level](levels.md) 1 and up: short always-on habits (`context-now`, `live-state-check` and `tool-loop-breaker` even on standalone installs) and one line that reminds the agent to ask before something that can't be undone, unless you asked for it. These pins can repeat even when no task skill is suggested.
3. **The session-start brief**, at level 2 and up, on the first message of a session only. The built-in briefing skills require a linked GBrain, so standalone installs skip them.

If the host sends `previous_user_message`, the resolver can fall back to it only when the current message has no weighted word matches and no qualifying phrase match, and isn't entirely negated. It doesn't normally combine two turns.

On Claude Code there is a fourth thing: Claude Code lists the names and descriptions of every installed plugin skill on its own, whatever the resolver suggests. That listing grows with each set you add.

## Standalone config, paid model picker, and what data leaves your machine

On a standalone install (no GBrain), local resolver state and configuration live under `~/.gskills/` by default (or `$GSKILLS_STATE_ROOT/` when set):

- **Config file:** `~/.gskills/config.json` (or `$GSKILLS_STATE_ROOT/config.json`).
- **Local indexes:** `skill-index/claude-code-plugins/` for the Claude Code plugin, `skill-index/claude-code-user/` for resolver-only Claude Code, and `skill-index/codex-user/` for Codex.
- **Suggestions vs. verified activations:**
  - Both Claude Code and Codex record which skills were **suggested** on a turn in `skill-surfaced.json` inside the state root.
  - **Claude Code** also installs a `PostToolUse` hook on `Skill` that writes **verified skill activations** to `skill-activated.json` whenever Claude actually invokes a skill.
  - **Codex** has **no verified activation signal yet**—only `skill-surfaced.json` suggestions are recorded.

By default, standalone routing is **100% offline and free** (word and trigger matching only; zero skill text or prompts leave your machine). An optional **paid model picker** is **off by default**. To opt in on a standalone install, edit `~/.gskills/config.json` (or `$GSKILLS_STATE_ROOT/config.json`):

```json
{
  "skills": {
    "resolver": {
      "router": true,
      "router_model": "anthropic:claude-haiku-5-5",
      "router_max_usd_per_day": 0.50
    }
  }
}
```

- **Supported providers:** `anthropic:<model>`, `openai:<model>`, `google:<model>`, or any OpenAI-compatible endpoint with `compat:<model>` plus `router_base_url` (HTTPS, or HTTP to localhost only) and optional `router_api_key_env` (names the environment variable holding your key).
- **What data is sent when opted in:** your message plus candidate skill names and descriptions go to the configured model endpoint so the picker can rank them. Full skill bodies and unrelated local files are not sent.
- **Daily spend limit (`router_max_usd_per_day`):** defaults to `0.50` (allowed range `0` to `100`). This is a **local estimated daily limit** tracked in `skill-index/router-spend.json`, **not** a provider billing or invoice cap—set budget alerts or hard caps directly with your API provider if you need a billing guarantee.
- **How to turn it off again:** set `"router": false` (or `"router_max_usd_per_day": 0`) in `config.json`.
- **Optional embeddings (`embedding_model`):** unconfigured by default on standalone installs. If you configure `embedding_model` with provider credentials in `config.json`, rebuilding the local index sends skill names, descriptions, and body excerpts to that embedder; remove `embedding_model` or set `"embedding_disabled": true` to keep index builds offline.

On a linked GBrain install, these same `skills.resolver.*` settings live in `~/.gbrain/config.json` (or `$GBRAIN_HOME/.gbrain/config.json`).

## Verify routing on a standalone install

Without GBrain, verify your local index and hook behavior directly:

```bash
# 1. Confirm installed files and bundled skills
gskills doctor
gskills check --installed

# 2. Rebuild and verify only the catalog for your installation:
# Claude Code with the plugin
gskills skills index build --catalog claude-code-plugins --json
# Claude Code with --resolver-only
gskills skills index build --catalog claude-code-user --json
# Codex
gskills skills index build --catalog codex-user --json
```

Then start a new Claude Code or Codex session and try:

- A matching request (for example, *"Is the Example Museum open on Monday afternoon?"*) — confirm the matching skill appears in `skill-surfaced.json` (and `skill-activated.json` on Claude Code once invoked).
- A small-talk message (*"Thanks!"*) — confirm no task skill is suggested (only pinned habits at levels 1–3).

## Why a skill didn't show

Most of the time, your message didn't share enough words with the skill.

**Linked GBrain only:** when you have a linked GBrain installed, you can ask GBrain's CLI to score and explain a single prompt outside any session:

```bash
# Linked GBrain only — Claude Code (skill ids look like gsk:<name>)
gbrain skills resolve --catalog claude-code-plugins --harness claude-code \
  --text "turn the notes from today's board call into a PDF" --explain-target gsk:brain-pdf

# Linked GBrain only — Codex (skill ids are the plain names)
gbrain skills resolve --catalog codex-user --harness codex \
  --text "turn the notes from today's board call into a PDF" --explain-target brain-pdf
```

Those linked-only commands run outside any session, so they ignore what a session already showed. They print the skill's rank, its score, which words matched and where (name, triggers, description or body), and whether it made the block. Add `--json` to see the whole result; its `block_reason` says why a block was empty, for example `weak_top_match` when the best match was too weak.

Other reasons a skill doesn't show (standalone and linked):

- **Its set isn't installed, it's switched off, or it needs a connection.** Run `gskills skills resolve brain-pdf` (substitute the skill name) to see what's missing and what to do for this installation. Use `gskills sets --skills` to find the exact name. With `--json`, each set keeps its numeric `skills` count and adds `skill_names` when you request `--skills`. A Grok Bot-only install uses `--with-brain` on the installer, not `gskills link-brain`.
- **A tool is missing.** A routing match doesn't mean the tool can run. For example, `gskills skills resolve render-pdf` checks for `pandoc` and the configured PDF engine (`GSKILLS_PDF_ENGINE`, default `typst`) on your path. It doesn't install them.
- **It was already suggested** earlier in the session, or the session's budget is spent. A new session starts fresh.
- **You prohibited or contrasted it out.** On `@gskills/core`, clause-scoped prohibitions (*"don't use ..."*, *"avoid ..."*, *"without ..."*, *"skip ..."*) and explicit contrasts (*"rather than ..."*, *"instead of ..."*, *", not ..."*, *"(not ...)"*) strip those terms from matching and exclude explicitly prohibited skills from suggestions and `composes:` expansion (reporting `compose_excluded` for required dependencies, even if preloaded); an entirely negated message also skips the optional model picker and prior-turn fallback.
- **You didn't name it.** Naming a skill ("use qr-code" or "use brain-pdf") gets it shown even when the match is weak or it was shown earlier in the session, so it is the quickest way to get one.

## Why a skill showed when you didn't need one

The default offline matcher compares words, not meaning, so a message that happens to share words with a skill can pull it in. In our historical linked-GBrain benchmark (measured on GBrain 0.60.769.0 at pre-export development commit `c3b76aa`, not the 82-skill standalone install; see the [bench numbers](routing-bench.md#what-the-routing-bench-measured) and [provenance note](routing-bench.md#history-and-evaluation-provenance)), that happened on 44.3% to 59.0% of requests that needed no skill, depending on the setup. Each block costs a few hundred tokens. Keeping your installed sets focused helps.

## Composable skills (`composes:`)

A workflow skill can declare dependencies on reusable domain-law skills in its YAML frontmatter using `composes:` (up to 8 direct entries, each a slug shorthand or `{ skill, mode: required | optional, sections?, role? }`):

```yaml
composes:
  - skill: open-drafting-standard
    mode: required
    sections:
      - "§1"
      - "§4"
    role: "normative drafting and tolerance rules"
```

After ranking primary skills (with zero change to BM25F/vector scoring), the resolver expands reachable dependencies within configured bounds, detects cycles with 3-color DFS, deduplicates diamonds by shortest depth and effective requiredness, and delivers pointer-only references through two channels:

1. **Prompt-time atomic `<relevant_skills>` groups:** each parent and its required dependencies are admitted atomically (emitting both exact qualified `id` and disk `path` where supported so parallel Turn-1 loading works across harnesses). Composed-only children are tracked separately from primary session dedupe so composing a base skill never suppresses a direct standalone query for that base skill on the next turn.
2. **Activation-time `PostToolUse:Skill` hook (Claude Code):** when a skill is invoked directly via `/skill` or inside a Task subagent (where `UserPromptSubmit` did not run), the hook emits an ultra-terse pointer-only `<composed_skills>` block naming any required dependencies not yet activated in that worker context.

### Standalone vs. linked harness support

| Harness | Prompt-time atomic groups | Activation-time `PostToolUse:Skill` | Notes |
|---|---|---|---|
| **Claude Code (standalone)** | Yes (`UserPromptSubmit`, `<= 400` tok) | Yes (`<composed_skills>` pointer) | Emits qualified `id` and `path`; respects `GROK_HOOK_EVENT` early exit |
| **Codex (standalone)** | Yes (`UserPromptSubmit`, exact `path`) | No | Namespace-less bare IDs; `gsk:<slug>` bindings map cleanly to bare `<slug>` |
| **OpenClaw** | Yes (`148`-tok target; up to `163` for compact canonical paths with the consent notice; 1st atomic group up to `400` tok) | Host-adapter owned | Linked/post-soak rollout; defaults to depth `1`, children `2` |
| **Hermes (standalone)** | Yes (`pre_llm_call`, `skill_view(name)`) | No | Loads by skill `id` |
| **QM / Pi / Cursor (SDK)** | Yes via `@gskills/core` | Host-owned | Core SDK support |
| **Grok Build / Muse Code** | No (hookless) | No | Install-time transitive `mode: required` set closure during install and upgrade (optional targets warn without auto-adding); offline `gskills skills resolve` and `gskills skills tree` open a temporary local view when no built catalog exists (Muse stays within its 32 KiB catalog limit) |
| **Linked GBrain catalogs** | After GBrain index rebuild | Yes (when index includes `composes`) | Pre-upgrade GBrain indexes still serve uncomposed blocks, mark `index_stale: true`, and schedule a rebuild (`composes_missing`) |

### Configuration and instant kill switch

Add these optional keys under `skills.resolver` (or `skills.resolver.per_harness.<harness>`) in `config.json`:

- `compose_max_depth`: `0` to `3` (default `2`; OpenClaw default `1`). Setting global `compose_max_depth: 0` disables composition across all harnesses immediately and restores the pre-composition block output.
- `compose_max_children`: `1` to `12` (default `6`; OpenClaw default `2`).
- `compose_skill_token_budget`: `1000` to `16000` (default `6000` unique loaded-body tokens per primary group; unknown or truncated skills charge `1500` tokens conservatively).

Invalid `compose_*` values disable composition only (`compose_config_invalid`) and never silence the rest of the skill resolver.

### Group status and troubleshooting

- `runnable`: every required dependency resolved and fit within budgets (cycles whose nodes all resolved stay `runnable` with a `compose_cycle_broken` diagnostic).
- `incomplete_required`: a permanent defect prevented a required dependency (`compose_missing`, `compose_audience_blocked`, `compose_excluded`, `compose_deprecated`, `compose_ambiguous`, `compose_invalid`, `compose_cross_source_blocked`). Non-owner turns blocked by `audience: owner` show a generic unavailable-prerequisite notice with zero disclosure of the hidden skill ID or path.
- `deferred`: a transient turn limit prevented a required dependency (`compose_depth_capped`, `compose_children_capped`, `compose_required_budget_exceeded`, `compose_block_cap_exceeded`).
- `optional_omitted`: all required dependencies loaded, while one or more optional dependencies were omitted (unavailable, over a turn limit or budget, or blocked by cross-source trust policy).
- `composes_missing`: a legacy index was built without composition metadata while a matched `SKILL.md` declares `composes:`. The turn still serves the uncomposed block, marks `index_stale: true`, and prints the exact rebuild command.

### Inspecting routing and composition offline

Use the read-only CLI commands to inspect any skill's dependency DAG, effective required/optional edges, token budget estimate, or offline prompt scores without mutating state or sessions:

```bash
# Inspect one skill's transitive dependency DAG and required token estimate
gskills skills resolve <slug> [--json]

# Inspect an offline prompt match (works standalone or linked; --dir ./skills inspects a local folder)
gskills skills resolve --text "generate a component spec sheet" [--catalog <name>] [--dir ./skills] [--explain-target <id>] [--json]

# Display the dependency tree for one skill or all composable skills
gskills skills tree [slug] [--json]
```

**Score and explain semantics (`@gskills/core@1.1.1`, ranker v4):**

- **`Suggestion.score`:** On v4 catalogs, each candidate's dimensionless match ratio combines corpus-wide BM25F (`w.body = 0.20`) with stopword-filtered 4096-bucket FNV-1a 3/4-character n-gram sublinear (`sqrt(tf)`) bucket-IDF cosine (with corpus-wide bucket-DF attenuation across multi-catalog turns) over parent skill metadata (`name`, `triggers`, `routing`, `description`, `whenToUse` — never `body` or child `references/*.md`): `ratio = bm25 / maxIdf(totalN) + 2.0 * max(0, sim - 0.15) / (M_parent > 16 ? 1 + ln(M_parent / 16) : 1)` (where `M_parent` is the skill's parent phrase count, giving exact identity for normal skills with `M_parent <= 16` and logarithmic multiple-testing dampening for giant phrase hubs), scaled back by `maxIdf(totalN)` on `Suggestion.score`. Multi-catalog turns merge globally by `ratio` (with deterministic tie-breaking) rather than round-robin, and apply a strictly post-gate, lexical-only `+0.25` rerank boost to eligible project-scope skills (`ratio >= 0.25`) without altering gate membership or vector-RRF ordering.
- **Complete phrases and single words (`@gskills/core@1.3.2`):** When a message has every word of one of the skill's triggers, or of a name with several words, `0.35` times the summed idf of those words is added to `bm25`. A skill that doesn't pass the gate by itself is listed behind a stronger one only if the message has a word of its name or at least two words of its other text. Common words that a skill has only in its instructions (its body) don't count as shared words, neither here nor in the gate, unless the message also has a word of its name. A word is common when its idf is below half of the highest possible idf, which in a catalog of 113 skills means that about one skill in nine or more has it.
- **One-word triggers (`@gskills/core@1.3.3`):** When a message has just one word that counts and that word is all of one of a skill's triggers, as in "ETIMEDOUT" or "what's in this screenshot", the skill passes the gate if `ratio + 2.5 * ngramSim` reaches `top_gate`. The word must be rare: its idf must be at least `0.7` of the highest possible idf. Everyday words such as "go", "know" and "build" don't pass this way, and a longer message with one such word still needs the normal gate.
- **Everyday phrasings (`@gskills/core@1.3.7`):** When no skill reaches a `ratio` of `1` on the message's own words, the message is checked for a few everyday phrasings: looking something up in one's own notes, writing something down, tasks and reminders, outside research, filling in a record, and the start of the day. Each phrasing has words that a skill for it is named with, such as `task` or `query`. A skill with one of them in its name gets that word at `0.8` of the most a single word can weigh, plus a few words that tell such skills apart. A catalog without a skill of that name ranks as before, and messages over 600 characters are left alone. The list is in `packages/core/src/resolver/intent-cues.ts`.
- **More phrasings (`@gskills/core@1.3.8`):** A question whether jobs, agents or automations did what they were for looks for a skill with `outcome` in its name. A skill with `task`, `todo` or `reminder` in its name gains from a reminder only if its description or a trigger has `add`, `complete`, `defer` or `list`, so a skill for something else with such a name stays away.
- **Timed jobs on OpenClaw (`@gskills/core@1.3.8`):** OpenClaw puts `[cron:<id> <name>]` in front of a job's request and its own instructions after it. Only the request itself is matched.
- **Questions about words (`@gskills/core@1.3.7`):** A question about wording, meaning, arithmetic or general knowledge, such as "what does 'prospective' mean", needs twice the normal `top_gate`, unless it is about something of the person's own ("my", "our", "this", a file name).
- **Freshness checks (`@gskills/core@1.3.7`):** One turn checks at most 512 files and folders for changes (1,024 before). In a catalog with more than about 250 skills a changed skill can be noticed a turn or two later.
- **`explain.rank` vs. global merge:** When you pass `--explain-target <id>`, `explain.rank` reports the skill's catalog-local rank inside its own catalog; the final `suggestions[]` array reflects the global cross-catalog merge order (including post-gate project rerank or additive global vector RRF when vectors are active).

See [installer errors](../lib/install/ERRORS.md#composable-skill-diagnostics-and-fixes) for the complete `reason -> fix` table covering runtime diagnostics, static validator sub-codes, and install-time closure warnings.

## Applicability layer

`@gskills/core` 1.2.0 and later have an offline applicability and negative-scope sidecar (`skills-applicability.json`) alongside `index.bin` without changing the binary v4 format (`ranker.version = 4`), `TOKENIZER_ID`, or `QUERY_EXPANSIONS`.

- **Default on with byte-identical rollback:** The applicability layer defaults to `"on"`. Set `--applicability off` on `gskills skills resolve --text`, `GSKILLS_APPLICABILITY_LAYER=off` (or `GBRAIN_APPLICABILITY_LAYER=off`), or `skills.resolver.applicability_layer: "off"` in `config.json` to bypass the sidecar and active-task continuity completely and match bare v4 output byte-for-byte. Precedence: CLI flag > `GSKILLS_APPLICABILITY_LAYER` > `GBRAIN_APPLICABILITY_LAYER` > `config.json` > `"on"`. Invalid values fail closed on direct CLI calls (`GSKILLS_RESOLVER_CONFIG_INVALID`) and degrade to v4-only on live hooks while logging `skill_resolver_config_invalid`.
- **Buying versus doing:** The resolver reads what each clause asks for. A turn that asks only for a purchase shows no skill. A turn that asks for work as well is matched on the work part only. If it can't tell, the older word check decides. A price limit beside work ("size the inductor under $5") no longer hides a skill. A price or seller question keeps a skill whose own name or triggers are about pricing, sourcing or contracts. Naming a skill always shows it. This misses many shopping messages by design, because hiding a skill from real work is the worse mistake. It reads English only.
- **Sidecar integrity & bundled-only trust boundary:** Every catalog build writes `skills-applicability.json` and commits its SHA-256 and byte size into `receipt.json`. Runtime loads open the sidecar fd-pinned with `O_NOFOLLOW` and fail closed on tamper or symlinks. `failure_modes`, `anti_triggers`, and optional `guardrails` are inert metadata for any skill, while `check_profile: { class: mandatory_check }` is restricted strictly to bundled gskills skills verified at build time (hard-stripped on third-party, project, `--from-json`, followed, and plugin skills, and refused by `lib/load-check.mjs` when untrusted).
- **Mandatory checks, opt-in hints, and observational telemetry:** Matched bundled mandatory checks render inside a compact `<mandatory_checks>` envelope (`<= 142` tokens on OpenClaw owner turns; `<= 76` tokens pathless on non-owner / `readRoot`-restricted turns), support negation-safe per-turn `skip checks`, and record observational JSONL telemetry (`mandatory_check_surfaced` / `mandatory_check_read`, zero prompt text). On owner sessions where an opt-in set is not yet installed, dead-end `no_match` / `weak_top_match` turns emit at most one compact `<gskills_set_hint>` per session (zero hints on hard negatives or non-owner sessions).
- **Active-task continuity & host enforcement boundary:** Within a single session and originating actor/audience scope, follow-up status checks and transient-error retries retain an advisory `<active_task_context advisory_only="true" grants_execution_authority="false">` pointer with the active skill's manifest guardrails and separate `read_confirmed` tracking (selection vs. injection vs. actual reading). Remembering an active task **never** independently authorizes execution or resumption: explicit `pause` fails closed against scheduled resumes, explicit `cancel` and topic switches clear active state immediately, and distinct users or audiences in a shared session never inherit another user's active task. Hard tool-level pacing, render-readiness vs. policy cadence, and delegated worker pause/stop enforcement belong to the host runtime rather than `@gskills/core`.

## Index compatibility

`@gskills/core@1.1.0` introduces binary index ranker **v4** (adding four aligned n-gram sections inside `index.bin` alongside an internal zero-copy in-memory reader for indexes up to 16 MiB) while preserving backward-compatible **v3|v4 dual reading**:

- **Supported read versions:** `ranker.version` in `[3, 4]` (`format = 1`, `ranker.id = bm25f-a5`, `tokenizer = gbrain-skill-lex-v2`).
- **Linked GBrain catalogs:** If you run a linked GBrain install whose `~/.gbrain/skill-index/` is still on ranker **v3**, gskills routes cleanly against the v3 index with zero blackout, zero `stale.stamp` writes, and zero background rebuild attempts. GBrain continues to own its own catalogs until GBrain upgrades.
- **Standalone catalogs:** Existing standalone v3 catalogs continue serving immediately on turn 1 while scheduling a background v4 rebuild when `auto_rebuild` is enabled (with a 60-second retry cooldown and a 3-attempt per-generation cap if a rebuild repeatedly fails). When `auto_rebuild` is `false`, routing continues on v3 and `gskills doctor` reports an advisory stale-ranker entry with the exact shell-quoted rebuild command (`gskills skills index build --catalog <name>`, or `gskills install --resolver-only` for standalone Hermes).
- **Error codes on read-only inspection (`gskills skills resolve --text ...` and `gskills doctor`):**
  - `GSKILLS_INDEX_INCOMPATIBLE`: the index file is well-formed, but its format, ranker ID, tokenizer, or ranker version is outside `[3, 4]` (for example v2 or a future v5). `gskills doctor` exits non-zero (`status: "mismatch"`) for active gskills-owned incompatible indexes across configured harness state roots (linked GBrain-owned catalogs are reported as advisory `linked_incompatible` so GBrain continues managing its own catalogs). Rebuild with the owning tool named in the fix line or match your CLI version.
  - `GSKILLS_INDEX_CORRUPT`: the index file or receipt is missing its counterpart or failed integrity checks (bad magic, truncated file, header or index SHA-256 mismatch, misaligned/out-of-range section, invalid `termDf`, invalid posting doc/tf, or invalid n-gram norm). `gskills doctor` exits non-zero (`status: "mismatch"`) for active gskills-owned catalogs. Rebuild the damaged catalog with its owning tool; never delete GBrain-owned indexes from gskills.
- **Going back to the v3 router:** install the earlier release ([Go back](uninstall.md)) and rebuild your standalone catalogs with `gskills skills index build --catalog <name>` (for standalone Hermes, `gskills install --resolver-only`).

GBrain's [skill resolver guide](https://github.com/garrytan/gbrain/blob/master/docs/guides/skill-resolver.md) explains the ranking, the gate and the session budget in detail.
