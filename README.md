# gskills

gskills gives AI coding and personal agents 194 tested `SKILL.md` workflows (PDFs, diagrams, QR codes, spreadsheets, slide decks, security and UI audits, legal review, local data and stats, GTM and SEO audits, web research, media, travel guides, product briefs, hardware mechanics, website procedural memory, agent brain backups and recovery, and briefings) with local per-turn routing, so the right skill loads on demand instead of filling the system prompt. 149 catalog skills need no database across Claude Code, Codex, Hermes, Gemini CLI, Pi, Grok Build, Grok Bot, Muse, OpenClaw, QM (self-contained skills on isolated imports), and any Agent Skills harness; 45 more unlock when you link [GBrain](https://github.com/garrytan/gbrain).

## Quickstart

**Prerequisites:** Git, [Bun](https://bun.sh), [Node.js](https://nodejs.org) 20.11+ (Node.js 22+ or Bun to embed `@gskills/core`), and at least one supported harness on `PATH` (`claude`, `codex`, `hermes`, `gemini`, `grok`, initialized `muse`, or `pi` via `--harness pi`). Optional: [GBrain](https://github.com/garrytan/gbrain) 0.60.849.0+ for the 45 brain-required skills. No API keys are needed for standalone install or offline routing.

**Before you install:** on Claude Code 2.1.332+ and Codex 0.172.0+, the default level makes your agent ask you before it uses any of the [MCP tools that send, spend, delete or publish](docs/guarded-tools.md). In runs with nobody there to answer, such as `claude -p` or `codex exec`, those calls are refused and the run still exits 0. Add `--level 1` to install without this ([The guard](docs/guard.md)).

Clone and install into every supported harness found on `PATH`:

```bash
git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills && git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/' && ~/gskills/install.mjs --yes --release stable
```

Without GBrain, this installs a short list of 26 skills that nearly everybody can use, and builds a local offline index; with GBrain it installs 48. The other skills are one command away: `gskills more` lists them with a line each, `gskills add <skill>` adds one, `gskills add <set>` adds a kind of work, and your agent tells you when one of them fits what you asked for. An existing install keeps every skill it has. The installer writes `gskills` to `~/.bun/bin` (add it to `PATH` if prompted) and tells you once when a new version is out, without installing it. `gskills updates auto` installs new versions by itself, and `gskills updates off` never looks for them ([Automatic sync](docs/sync.md)). In Codex, approve new hooks via `/hooks` before starting a session. Pass `--harness <name>` to target one harness, `--set <name>` to add a set, `--all` for every skill, or `--release <tag> --expect-commit <commit> --expect-manifest <sha256>` for a pinned release ([Install and upgrade](docs/install.md)).

### Worked example (standalone)

Run a bundled standalone skill script directly, then verify your installation state:

```bash
node ~/gskills/skills/qr-code/scripts/qr.mjs --svg ./proof.svg https://example.com
# Output (stderr): {"version":2,"level":"M","size":25,"png":null,"svg":"./proof.svg"}

gskills doctor           # confirms installed files and plugin bundles match the sealed receipt
gskills sets             # shows installed sets, 194 catalog skills, and 45 linkable brain skills
gskills status           # reports harnesses, sets, and credential readiness
```

In a new Claude Code or Codex session, asking *"Turn proposal.md into a PDF I can send"* routes `render-pdf` alongside the three level-2 habit pins (`context-now`, `live-state-check`, `tool-loop-breaker`); casual messages (*"Thanks!"*) suggest no task skill. See [Jobs gskills does today](docs/jobs.md) for standalone vs. linked prompts and [Skill catalog](docs/catalog.md) for all 194 skills.

## Use gskills with any agent

| Agent / Harness | Quick setup | Integration & docs |
|---|---|---|
| **Claude Code** / **Codex** | `~/gskills/install.mjs --yes --harness claude-code` *(or `codex`; opt-in `--resolver-only` on Claude Code)* | Levels 0-3: local per-turn routing, pinned habits, MCP guard lock, opt-in zero-startup-token hooks ([Install](docs/install.md), [Resolver-only](docs/install.md#resolver-only-mode---resolver-only----no-resolver-only)) |
| **Hermes Agent** | `~/gskills/install.mjs --yes --harness hermes --resolver-only` | Levels 0-3: `skills.external_dirs` or low-idle path-routed hooks ([Hermes Agent](docs/hermes.md)) |
| **Gemini CLI** | `~/gskills/install.mjs --yes --harness gemini --standalone` | Native resolver-only: `BeforeAgent`/`SessionStart`/`AfterTool` hooks + `context.includeDirectories` ([Gemini CLI](docs/install.md#gemini-cli)) |
| **Pi** | `~/gskills/install.mjs --yes --harness pi --standalone` | Native resolver-only: in-process `gskills-resolver` extension with GBrain yield ([Pi](docs/install.md#pi)) |
| **Grok Build** | `~/gskills/install.mjs --yes --harness grok` | Level 0: native local `gsk` plugin with 0 Claude collisions ([Harnesses](docs/harnesses.md)) |
| **Grok Bot** | `~/gskills/install.mjs --yes --harness grok-bot` | Level 0: projects standalone skills into workflow directories with absolute helper paths ([Grok Bot](docs/harnesses.md#grok-bot)) |
| **Muse Code** | `muse --version && ~/gskills/install.mjs --yes --harness muse --set <name>` *(or opt-in `--resolver-only`)* | Level 0: native local `gsk` plugin (`--set` under 32 KB cap) or opt-in v1 hooks via `--resolver-only` ([Muse Code](docs/install.md#muse-code)) |
| **OpenClaw** | `GSKILLS_HOME=~/.gskills-openclaw ~/gskills/install.mjs --harness openclaw --yes` *(or `--openclaw-workspace <dir>`, or pinned `--release`)* | Standalone linked `gskills-skill-resolver` plugin (`before_prompt_build` + `gskills_read`), stdin meta-skill, or GBrain `skills.load.extraDirs` ([OpenClaw](docs/install.md#openclaw)) |
| **[QM](https://github.com/yc-software/qm)** | Admin UI -> Skills -> Skill packs: register `https://github.com/garrytan/gskills` | Governed org/team/project skill pack import, no deploy token ([QM](docs/install.md#qm)) |
| **Any other agent** *(Cursor, Windsurf, Cline, Goose, local LLM)* | Symlink `~/gskills/skills/<name>` or embed [`@gskills/core`](packages/core/README.md) (Node.js 22+ or Bun) | Standard `SKILL.md` folders (149 standalone in [`brain-modes.json`](brain-modes.json)) ([Any other agent](docs/install.md#any-other-agent)) |

## Production receipts

- **99.4% smaller per-turn skill prompt (`p50`):** on 85 suggested turns (of 218 active resolutions on a live 383-skill personal OpenClaw agent, Dec 4-7, 2026), `p50` skill context fell from `154,902 B` (~38,689 tokens) to `955 B` (~239 tokens). Amortized mean across 214 non-timeout turns was `352 B` (~88 tokens), with `4/218` hitting the `100 ms` deadline, `13 ms` `p50` hook latency, and 47.2% (`17/36`) read follow-through ([Real-world production receipts](docs/production-receipts.md)).
- **7-harness idle-token and recall proof (520 controlled live trials):** routing via `@gskills/core` cut Hermes Agent idle overhead from `+2,561` to `+12` tokens (`-99.5%`, lifting recall from `8/10` to `10/10`), saved `6,700-7,700` startup tokens on Claude Code and Codex at `10/10` recall, and cut Capy idle overhead `98.2%` (`+4,917 -> +89` tokens) with `0` false loads ([Supported harnesses](docs/harnesses.md#7-harness-idle-token-and-resolver-recall-proof)).
- **Zero-overwrite additive install and local verification:** Level-0 OpenClaw install left out 76 gskills copies that overlapped host skills, keeping host skills untouched. Run `node tools/harness-proof/run.mjs --offline --harness auto` to reproduce offline host or container proofs locally (add `--docker` for containers).

## Levels, guardrails, and limits

Default level is `2`. Change anytime with `gskills level <0-3>` (`gskills level 0` disables pinned habits and automatic guard locks; [Levels](docs/levels.md), [Guard](docs/guard.md)), or run `gskills uninstall --yes` to remove gskills across harnesses while keeping your edits ([Go back or uninstall](docs/uninstall.md)).

| Level | Name | Behavior on a linked install (standalone keeps the three always-on pins; session briefs need GBrain) |
|---|---|---|
| 0 | quiet | No pinned skills and no session brief; skills load on request or resolver suggestion. |
| 1 | assist | Pins live-source verification, tool retry limits, and clock/calendar checks with an ask-before-acting reminder. |
| 2 | proactive | Adds session-start briefs (drafts only, never sends) plus enforced MCP permission locks on Claude Code 2.1.332+ and Codex 0.172.0+. |
| 3 | chief of staff | Adds task-list checks, inbox triage, and (with `comms`) a Slack digest at session start. |

**Honest limits:**

- **Offline word-matching accuracy:** in the archived linked-GBrain baseline below, word matching scored below our 70% right-skill and 20% false-trigger bars. Naming a skill directly ("use qr-code") remains fastest, and keeping installed sets focused reduces false triggers.
- **Shared helper scripts:** 43 scripts across 33 skills import `../../../lib/` and expect a full `~/gskills` clone (or symlinks pointing into it). Isolated single-skill copies (such as QM pack imports) run pure-instruction and self-contained skills only.
- **Harness and feature boundaries:** Muse Code compacts skill metadata past 32 KB (narrow with `--set <name>`); Codex logs suggested skills (`skill-surfaced.json`) without verified activation hooks yet; built-in session briefs and read-only Gmail/Calendar sync require linking [GBrain](https://github.com/garrytan/gbrain) ([Connect your mail and calendar](docs/mail-and-calendar.md)).

## What the routing bench measured

The tables below are a **historical linked-GBrain baseline** of word-matching skill routing, not a measurement of the 26-skill default standalone install. On requests the matcher was not tuned on, word matching showed the right skill 46.9% to 53.0% of the time and showed a skill on 44.3% to 59.0% of requests that needed none, below our target bars of at least 70% and at most 20% (upper 95% bound).

**Historical measurement boundary:** measured with the [resolver bench](bench/README.md) on **linked GBrain 0.60.769.0** (up to 5 skills per message, gate 0.6) at pre-export commit `c3b76aa` (54 gskills default skills beside 50 GBrain skills; 664 held-out skill requests and 456 held-out no-skill requests). The live catalog now holds 194 skills across all sets (149 standalone, 26 default standalone). Archived files stay in [bench/results/](bench/results/) (`pub-7` and `pub-7-all-sets`), and `bun bench/recount.ts` reproduces every number below directly.

| Setup | Right skill shown | A skill shown when none was needed |
|---|---|---|
| Claude Code | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| Claude Code with gstack | 312 of 664 (46.9%) | 269 of 456 (59.0%) |
| Codex | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| Codex with gstack | 332 of 664 (50.0%) | 204 of 456 (44.8%) |
| Bar for the first release | at least 70% | at most 20% (upper 95% bound) |

**What each set costs (archived `pub-7` on Claude Code, GBrain 0.60.769.0):**

| Set | Skills | Right skill on default-set requests | A skill shown when none was needed | Claude Code listing |
|---|---|---|---|---|
| comms | 2 | +0.1 points | -0.4 points | +180 tokens |
| meetings | 1 | +0.0 points | +0.5 points | +100 tokens |
| work-habits | 7 | -1.3 points | +0.9 points | +768 tokens |
| scheduled-jobs | 5 | -0.2 points | +0.3 points | +615 tokens |
| agent-upkeep | 6 | -0.7 points | +2.2 points | +619 tokens |
| publishing-checks | 6 | -0.5 points | -0.2 points | +710 tokens |
| documents | 5 | +0.1 points | +2.5 points | +476 tokens |
| writing | 8 | -1.4 points | +1.1 points | +777 tokens |
| exports | 4 | +0.4 points | +2.0 points | +373 tokens |
| comedy | 1 | +0.3 points | +0.9 points | +90 tokens |
| media | 6 | -0.7 points | +0.3 points | +611 tokens |
| coding | 5 | -1.1 points | +1.1 points | +508 tokens |
| self-host | 7 | -1.3 points | +0.7 points | +740 tokens |
| video | 4 | -0.5 points | +0.9 points | +425 tokens |
| events | 4 | -1.0 points | +0.9 points | +428 tokens |
| **all 15 sets** | **71** | **-6.2 points** (352 to 311 of 664) | **+5.5 points** (202 to 227 of 456) | **+7,418 tokens** (9,599 to 17,017) |

With every set installed, requests for the optional sets' own skills got the right skill 377 of 443 times (85.1%). Each single set changes the net count of either kind of request by at most 11, and flips the result of at most 37 requests of one kind (right to wrong or wrong to right, counted separately). Percentages are rounded against gskills; 40 held-out requests were read while writing some optional-set skills, and 128 labels were updated where two blind model readers agreed ([amendment 5](bench/PREREG.md#amendment-5-2026-11-23)).

## History and evaluation provenance

This public repository starts at `v1.0.0` as a single clean export from a private development repository; pre-export hashes (`c3b76aa`, `b4da61e`, `4301af5`) in [bench/](bench/README.md) and [cases/](cases/README.md) are archived provenance labels rather than commits in this repository.

- **Reproducible here:** `bun bench/recount.ts` reproduces every routing table above from [bench/results/](bench/results/) (the install command leaves that folder out; run `git sparse-checkout disable` first), `node tools/cases/recount-phase1.mjs --check` verifies Phase 1 receipts in [cases/phase1-results/](cases/phase1-results/), and [bench/README.md](bench/README.md#run-it) explains running fresh measurements.
- **Not in this export:** pre-export commits, 60 pre-launch removed rows ([amendment 21](bench/PREREG.md#amendment-21-2026-11-28)), and sealed evaluation sets.
- **Paid linked-GBrain picker checkpoint:** a separate archived checkpoint on linked GBrain `0.60.794.0` using the optional paid model picker passed both the 70% and 20% bars across all four setups ([checkpoint-794-picker](bench/results/checkpoint-794-picker/summary.md), [checkpoint-794-picker-all-sets](bench/results/checkpoint-794-picker-all-sets/summary.md), [amendment 22](bench/PREREG.md#amendment-22-2026-12-02)); that measured the paid linked picker, not the free offline standalone default.

## Docs

- [Skill catalog](docs/catalog.md) (all 194 skills, sets, and unasked behavior)
- [Jobs gskills does today](docs/jobs.md) (standalone vs. linked example prompts)
- [Install and upgrade](docs/install.md) (all harnesses, QM, OpenClaw, pinned releases)
- [Supported harnesses and proof matrix](docs/harnesses.md) and [Real-world production receipts](docs/production-receipts.md)
- [Automatic sync and OS scheduling](docs/sync.md) (`gskills sync`, recurring schedules, local discovery)
- [Proposing local skill improvements upstream](docs/proposing.md) (`gskills reconcile status`, zero-network privacy-firewalled `gskills propose`)
- [Core resolver library (`@gskills/core`)](packages/core/README.md) and [Skill resolver](docs/skill-resolver.md)
- [Levels](docs/levels.md), [Sets](docs/sets.md), [Guard](docs/guard.md), and [Connect your mail and calendar](docs/mail-and-calendar.md)
- [Usage counts](docs/telemetry.md) (on for new installs outside Europe, asked in Europe; `gskills telemetry off` turns them off)
- [Go back or uninstall](docs/uninstall.md), [Troubleshooting](docs/troubleshooting.md), and [All docs](docs/README.md)

## Project

- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and [LICENSE](LICENSE) (MIT).
