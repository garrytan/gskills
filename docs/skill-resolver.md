# Which skills the agent sees, and why

gskills doesn't dump all 129 skills from the catalog into every turn. On each message, the agent sees your message plus up to three short blocks:

1. **Skill suggestions.** On a standalone install, gskills' local offline matcher (or GBrain's resolver on linked installs) compares the words of your message with each installed skill's name, trigger phrases and description, and shows the agent up to five skills that fit. When even the best match is weak, it shows none. A skill already suggested in this session isn't suggested again, and all suggestions in a session share a token budget (8,000 tokens after a gskills install, unless you set your own); once half is spent, it shows fewer skills.
2. **The pinned block**, at [level](levels.md) 1 and up: short always-on habits (**pins**—`live-state-check` and `tool-loop-breaker` on standalone installs, plus clock/calendar on linked installs) and the rule to ask before sending, spending, deleting or publishing.
3. **The session-start brief**, at level 2 and up, on the first message of a session only. The built-in briefing skills require a linked GBrain, so standalone installs skip them.

On Claude Code there is a fourth thing: Claude Code lists the names and descriptions of every installed plugin skill on its own, whatever the resolver suggests. That listing grows with each set you add.

## Standalone config, paid model picker, and what data leaves your machine

On a standalone install (no GBrain), local resolver state and configuration live under `~/.gskills/` by default (or `$GSKILLS_STATE_ROOT/` when set):

- **Config file:** `~/.gskills/config.json` (or `$GSKILLS_STATE_ROOT/config.json`).
- **Local indexes:** `skill-index/claude-code-plugins/` and `skill-index/codex-user/`.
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

# 2. Rebuild and verify the local offline index (shows skill_count, fresh, index_verified)
gskills skills index build --catalog claude-code-plugins --json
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

- **Its set isn't installed, or it requires a linked GBrain.** `gskills sets` shows which skills are installed on disk vs. available after `gskills link-brain`.
- **It was already suggested** earlier in the session, or the session's budget is spent. A new session starts fresh.
- **You didn't name it.** Naming a skill ("use qr-code" or "use brain-pdf") gets it shown even when the match is weak or it was shown earlier in the session, so it is the quickest way to get one.

## Why a skill showed when you didn't need one

The default offline matcher compares words, not meaning, so a message that happens to share words with a skill can pull it in. In our historical linked-GBrain benchmark (measured on GBrain 0.60.769.0 at pre-export development commit `c3b76aa`, not the 82-skill standalone install; see the [bench numbers](../README.md#what-the-routing-bench-measured) and [provenance note](../README.md#history-and-evaluation-provenance)), that happened on 44.3% to 59.0% of requests that needed no skill, depending on the setup. Each block costs a few hundred tokens. Keeping your installed sets focused helps.

GBrain's [skill resolver guide](https://github.com/garrytan/gbrain/blob/master/docs/guides/skill-resolver.md) explains the ranking, the gate and the session budget in detail.
