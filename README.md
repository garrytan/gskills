# gskills

**Ask for the thing you want. You don't have to remember which skill does it.**

You taught your agent to check museum hours before it plans a trip. Six months later, you ask for a guide to Lisbon. Do you remember what you called that skill?

The **gskills resolver** looks it up for you. When you ask for help with a joke instead, the agent can skip the travel guide.

On one [personal OpenClaw agent](docs/production-receipts.md) with 383 skills, listing the 339 active ones took about **38,689 tokens**. With the resolver, the suggestions took **239 tokens** per turn at the median, counting only turns with a match.

## How the resolver works

A skill is a set of instructions in a `SKILL.md` file, sometimes with scripts. In resolver-only mode, gskills checks each message against an index on your machine. It shows the agent a short list of likely matches. The agent decides which instructions to read.

```text
“Build an illustrated city guide for our trip to Lisbon.”
                         ↓
             Local resolver searches
        names, descriptions and phrases
                         ↓
           personalized-travel-atlas
                         ↓
       Agent can open the guide workflow
        to check hours, menus and maps
```

Say “Thanks!” and the resolver suggests no task skill. [Always-on habits](docs/levels.md) can still apply. In some agents, the normal plugin setup also lists the whole catalog. Use [resolver-only mode](docs/install.md#resolver-only-mode---resolver-only----no-resolver-only) to skip that listing where supported.

## Three things to try

We tried these prompts with the standalone Claude Code resolver on `main`. Each link goes to the top suggestion. The agent still decides whether to use it.

- **Plan a trip.** “Build an illustrated city guide for our trip to Lisbon.” [Travel atlas](skills/personalized-travel-atlas/SKILL.md) asks the agent to verify details such as opening hours before laying out a phone-friendly guide.
- **Draw the resolver itself.** “Draw an SVG diagram explaining how the GSkills resolver works.” [Diagram design](skills/diagram-design/SKILL.md) includes a script to check the drawing for overlapping labels.
- **Fix a joke.** “Punch up my keynote opener: ‘Our meeting could have been an email.’” [Comedy punch-up](skills/comedy-punch-up/SKILL.md) tests new lines on simulated audiences. The panel needs model credentials from two providers and can cost money.

There's a fourth prompt for anyone making a demo: “Write a launch video script for GSkills.” The [launch video skill](skills/launch-video/SKILL.md) turns it into a script and shot list.

## Quickstart

For the setup above, put Git, [Bun](https://bun.sh), [Node.js](https://nodejs.org) 20.11+ and Claude Code (`claude`) on your `PATH`. This installs from `main` for Claude Code only, without scheduled sync. It replaces the gskills plugin listing with hooks. The travel guide is newer than v1.0.2.

```bash
git clone https://github.com/garrytan/gskills.git ~/gskills && ~/gskills/install.mjs --yes --harness claude-code --standalone --resolver-only --no-schedule
```

Start a new session and try a prompt above. To check the installation, run `gskills doctor` (add `~/.bun/bin` to your `PATH` if prompted). If the agent misses a match, name the skill directly, for example “use diagram-design”.

Standalone routing works offline without API keys. Your agent and individual skills can still use external services. The [catalog](docs/catalog.md) has 181 skills: 111 installed by default without a database, 25 [opt-in](docs/sets.md) and 45 more with [GBrain](https://github.com/garrytan/gbrain) 0.60.849.0+.

For all auto-detected agents, use `~/gskills/install.mjs --yes` instead after cloning. This enables [sync every six hours](docs/sync.md) unless you pass `--no-schedule`. On Codex, approve the new hooks via `/hooks`. See [install and upgrade](docs/install.md) for pinned releases and other options.

## Production receipts

**How much room does routing save?** On the [OpenClaw agent above](docs/production-receipts.md), gskills and GBrain cut the space used for skill suggestions by **99.4%** compared with listing the active catalog. That's the median over 85 turns with suggestions out of 218 routing attempts, December 4–7, 2026. It measures skill context, not the entire conversation or your bill.

**Did the agent still use the right skill?** In a separate [65-skill experiment](docs/harnesses.md#7-harness-idle-token-and-resolver-recall-proof), Claude Code and Codex saved 6,700–7,700 startup tokens. On ten requests that didn't name a skill, Claude Code used the expected skill 9 times with its native listing and 10 times with the resolver. Codex got 10 with either setup. These small tests measure skill use, not the quality of the result.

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
| **Any other agent** *(Cursor, Windsurf, Cline, Goose, local LLM)* | Symlink `~/gskills/skills/<name>` or embed [`@gskills/core`](packages/core/README.md) (Node.js 22+ or Bun) | Standard `SKILL.md` folders (136 standalone in [`brain-modes.json`](brain-modes.json)) ([Any other agent](docs/install.md#any-other-agent)) |

## Levels, guardrails, and limits

Default level is `2`. Change anytime with `gskills level <0-3>` (`gskills level 0` disables pinned habits and automatic guard locks; [Levels](docs/levels.md), [Guard](docs/guard.md)), or run `gskills uninstall --yes` to remove gskills across harnesses while keeping your edits ([Roll back or uninstall](docs/uninstall.md)).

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

<details>
<summary>Archived word-matching results and per-set costs (not the standalone install)</summary>

The tables below are a **historical linked-GBrain baseline** of word-matching skill routing, not a measurement of the 111-skill default standalone install. On requests the matcher was not tuned on, word matching showed the right skill 46.9% to 53.0% of the time and showed a skill on 44.3% to 59.0% of requests that needed none, below our target bars of at least 70% and at most 20% (upper 95% bound).

**Historical measurement boundary:** measured with the [resolver bench](bench/README.md) on **linked GBrain 0.60.769.0** (up to 5 skills per message, gate 0.6) at pre-export commit `c3b76aa` (54 gskills default skills beside 50 GBrain skills; 664 held-out skill requests and 456 held-out no-skill requests). The live catalog now holds 181 skills across all sets (136 standalone, 111 default standalone). Archived files stay in [bench/results/](bench/results/) (`pub-7` and `pub-7-all-sets`), and `bun bench/recount.ts` reproduces every number below directly.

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

</details>

## History and evaluation provenance

This public repository starts at `v1.0.0` as a single clean export from a private development repository; pre-export hashes (`c3b76aa`, `b4da61e`, `4301af5`) in [bench/](bench/README.md) and [cases/](cases/README.md) are archived provenance labels rather than commits in this repository.

- **Reproducible here:** `bun bench/recount.ts` reproduces every routing table above from [bench/results/](bench/results/), `node tools/cases/recount-phase1.mjs --check` verifies Phase 1 receipts in [cases/phase1-results/](cases/phase1-results/), and [bench/README.md](bench/README.md#run-it) explains running fresh measurements.
- **Not in this export:** pre-export commits, 60 pre-launch removed rows ([amendment 21](bench/PREREG.md#amendment-21-2026-11-28)), and sealed evaluation sets.
- **Paid linked-GBrain picker checkpoint:** a separate archived checkpoint on linked GBrain `0.60.794.0` using the optional paid model picker passed both the 70% and 20% bars across all four setups ([checkpoint-794-picker](bench/results/checkpoint-794-picker/summary.md), [checkpoint-794-picker-all-sets](bench/results/checkpoint-794-picker-all-sets/summary.md), [amendment 22](bench/PREREG.md#amendment-22-2026-12-02)); that measured the paid linked picker, not the free offline standalone default.

## Docs

- [Skill catalog](docs/catalog.md) (all 181 skills, sets, and unasked behavior)
- [Jobs gskills does today](docs/jobs.md) (standalone vs. linked example prompts)
- [Install and upgrade](docs/install.md) (all harnesses, QM, OpenClaw, pinned releases)
- [Supported harnesses and proof matrix](docs/harnesses.md) and [Real-world production receipts](docs/production-receipts.md)
- [Automatic sync and OS scheduling](docs/sync.md) (`gskills sync`, recurring schedules, local discovery)
- [Proposing local skill improvements upstream](docs/proposing.md) (`gskills reconcile status`, zero-network privacy-firewalled `gskills propose`)
- [Core resolver library (`@gskills/core`)](packages/core/README.md) and [Skill resolver](docs/skill-resolver.md)
- [Levels](docs/levels.md), [Sets](docs/sets.md), [Guard](docs/guard.md), and [Connect your mail and calendar](docs/mail-and-calendar.md)
- [Roll back or uninstall](docs/uninstall.md), [Troubleshooting](docs/troubleshooting.md), and [All docs](docs/README.md)

## Project

- [CHANGELOG.md](CHANGELOG.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and [LICENSE](LICENSE) (MIT).
