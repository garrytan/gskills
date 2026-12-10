# gskills

gskills is a curated catalog of **149 standard `SKILL.md` skills** that works with **any AI agent** — **104 standalone skills** (86 with no GBrain dependency and 18 brain-optional; 87 installed by default without GBrain, plus 17 opt-in-only) with zero database or extra backend, and **45 more** that unlock on Claude Code and Codex if you later link [GBrain](https://github.com/garrytan/gbrain):

- **One-command installer:** **Claude Code**, **Codex**, **Hermes Agent**, **Grok Build**, **Muse Code**, **Grok Bot**, and **OpenClaw**.
- **Native git Skill Pack import:** **[QM](https://github.com/yc-software/qm)** (multiplayer agent harness for teams).
- **Any other Agent Skills-compatible agent:** **Cursor**, **Windsurf**, **Cline**, **Goose**, **Pi**, custom agents, or local-LLM harnesses — load `~/gskills/skills` directly or embed local per-turn routing via [`@gskills/core`](packages/core/README.md).

Skills are grouped into named **sets** in [sets.json](sets.json), and on hook-routed harnesses at [levels](#levels) 1–3 a couple of short always-on habits (**pins**) stay active on every turn so the agent checks live state and breaks tool retry loops. Most skills come from Garry Tan's personal AI agent, rewritten to work for anyone, and a few are copied unchanged from GBrain.

## Use gskills with any agent

For installer harnesses, clone once (`git clone https://github.com/garrytan/gskills.git ~/gskills`) and pick your agent below — or jump straight to [QM](#qm) or [Any other agent](#any-other-agent):

| Agent / Harness | Quick setup | What you get |
|---|---|---|
| **Claude Code** / **Codex** | `~/gskills/install.mjs --yes` *(or `--harness claude-code` / `--harness codex`)* | **Level 0–3:** local per-turn skill routing, pinned habits, and enforced MCP guard lock (approve hooks via `/hooks` in Codex) |
| **Hermes Agent** | `~/gskills/install.mjs --yes --harness hermes` *(add `--resolver-only` for low-idle routing; also supports `--hermes-profile`, `--no-hooks`, `--config-plan`)* | **Level 0–3:** lossless `skills.external_dirs` or low-idle `--resolver-only` path-routed hooks (`pre_llm_call`/`post_tool_call`), `gskills follow`, and clean GBrain split coexistence *(see [Hermes Agent](docs/hermes.md))* |
| **Grok Build** | `~/gskills/install.mjs --yes --harness grok` | **Level 0:** native local `gsk` plugin (`0` collisions when co-installed with Claude Code) |
| **Grok Bot** | `~/gskills/install.mjs --yes --harness grok-bot` *(hosted Linux box; optional `--grok-bot-dir` / `--with-brain`)* | **Level 0:** projects all 89 standalone skills into `/home/box/agent-data/workflows/<slug>/` with absolute helper-script paths and built-in workflow collision guards *(see [Grok Bot](docs/harnesses.md#grok-bot))* |
| **Muse Code** | `muse --version && ~/gskills/install.mjs --yes --harness muse` *(add `--set <name>` to stay under Muse's 32 KB `skills_catalog` cap)* | **Level 0:** native local `gsk` plugin *(see [Muse Code](#muse-code))* |
| **OpenClaw** | `git -C ~/gskills checkout --detach <commit> && GSKILLS_HOME=~/.gskills-openclaw ~/gskills/install.mjs --harness openclaw --release <tag> --expect-commit <commit>` | **Level 0** additive `skills.load.extraDirs` by default (never overwrites host skills; levels 1–3 via GBrain's OpenClaw resolver — see [OpenClaw](#openclaw)) |
| **[QM](https://github.com/yc-software/qm)** | **Admin UI → Skills → Skill packs** (or `POST /v1/admin/skill-packs`): register `https://github.com/garrytan/gskills`, then **Browse skills…** → import into scopes | Governed org, team, channel, or project skill store — public repo, no deploy token needed *(see [QM](#qm) for helper-script limits)* |
| **Any other agent** *(Cursor, Windsurf, Cline, Goose, Pi, custom / local LLM)* | Clone to `~/gskills` and point your agent's skills path at `~/gskills/skills` (or symlink standalone `~/gskills/skills/<name>`), or paste the 1-line prompt below | Standard `SKILL.md` skills directly (104 standalone without GBrain), or zero-DB local per-turn routing via [`@gskills/core`](packages/core/README.md) *(see [Any other agent](#any-other-agent))* |

## Install

Clone and install into every supported harness found on your `PATH`:

```bash
git clone https://github.com/garrytan/gskills.git ~/gskills && ~/gskills/install.mjs --yes
```

Or target specific harnesses explicitly:

```bash
~/gskills/install.mjs --yes --harness claude-code
~/gskills/install.mjs --yes --harness codex
~/gskills/install.mjs --yes --harness hermes
~/gskills/install.mjs --yes --harness grok
~/gskills/install.mjs --yes --harness muse
~/gskills/install.mjs --yes --harness claude-code,codex,hermes,grok,muse
```

**What you need (installer harnesses):**

- One or more supported harnesses on your `PATH`: Claude Code (`claude`), Codex (`codex`), Hermes Agent (`hermes`, tested `>=2026.8.3`), Grok Build (`grok`, tested `>=1.0.104 <2.0.0`), or Muse Code (`muse`, tested `>=1.4.25 <2.0.0`; run `muse --version` once online before installing). For the enforced MCP guard lock: Claude Code **2.1.332+** or Codex **0.172.0+** (older versions stay reminder-only).
- [Bun](https://bun.sh), [Node.js](https://nodejs.org) 20.11 or newer (for skill helper scripts), and Git.
- Optional: [GBrain](https://github.com/garrytan/gbrain) 0.60.781.0 or newer if you also want the 45 brain-required skills on Claude Code or Codex.

To install a pinned, manifest-verified release tag instead of a branch tip, pass `--release <tag> --expect-commit <commit> --expect-manifest <sha256>` (see [Install a named release](docs/install.md#install-a-named-release)).

Without a configured GBrain, this installs **87 default standalone skills** (69 `brain_mode: "none"` + 18 `brain_mode: "optional"`) across the default-enabled sets—leaving `opt_in_only: true` sets in [sets.json](sets.json) (17 more standalone skills) off unless explicitly selected—and builds a local offline skill index for Claude Code, Codex, and Hermes Agent (no database, no API calls), plus self-contained local `gsk` plugin bundles for Grok Build and Muse Code. Passing `--set <name>` on a standalone install **narrows** that first install to only the standalone skills in `default` and `<name>`, rather than adding on top of 87—recommended on Muse Code to stay under its 32 KB `skills_catalog` compaction limit. If GBrain is already configured, the installer uses the linked `default` set instead. Later, `gskills link-brain --dry-run` previews unlocking the 45 brain-required skills and `gskills link-brain` switches over.

In Codex, open `/hooks` to approve new or changed gskills hooks before starting a new session.

### Muse Code

Initialize Muse Code's native binary once while online, then install the local `gsk` plugin. Add `--set <name>` on standalone installs to stay under Muse's 32 KB `skills_catalog` compaction cap (see [sets.json](sets.json) for set names, or run `gskills sets` after install):

```bash
muse --version
~/gskills/install.mjs --yes --harness muse --set <name>
```

Confirm discovery with `muse skills list --source plugin --json`. See [Muse Code 32 KB compaction details](docs/harnesses.md#muse-code-32-kb-skills_catalog-limit-and---set-narrowing) if you want to tune installed sets after setup.

### QM

[QM](https://github.com/yc-software/qm) (a multiplayer agent harness for teams) imports `garrytan/gskills` through its native git [Skill Registry](https://github.com/yc-software/qm/blob/main/docs/skill-registry.md) with no code changes, image rebuilds, or deploy token (the repo is public):

1. **Register the pack:** Open **Admin UI → Skills → Skill packs** (called **Settings → Skill packs** / **Admin UI → Skill packs** in QM's docs), paste `https://github.com/garrytan/gskills`, optionally open **Advanced** to set `ref` to `main` or a pinned release commit SHA, and click **Register**.
2. **Import into scopes:** Click **Browse skills…**, pick specific skills or **Import all**, and choose target scopes (**Add to scopes** — org-wide by default, or specific teams, channels, or projects).
3. **Or use QM's Admin API (`org_admin`):**
   ```http
   # Register the pack (use "main" or a pinned release commit SHA; omit authCredentialSlug for public repos)
   POST /v1/admin/skill-packs
   {"url": "https://github.com/garrytan/gskills", "ref": "main"}

   # Browse candidates and import into the org (or pass "scopeIds": ["team:..."])
   GET /v1/admin/skill-packs/:id/catalog
   POST /v1/admin/skill-packs/:id/import
   {"selected": "all"}
   ```

Pure-instruction skills (and skills with self-contained scripts) work immediately via pack import. Because QM materializes each imported skill into an isolated `.agent-skills/<conversation>/<name>/` folder, helper scripts that import `../../../lib/` (currently 44 scripts across 40 skills) cannot resolve `../../../lib/` from that copy—run those scripts directly from a `garrytan/gskills` clone in the sandbox where `lib/` sits next to `skills/`, or deselect them in **Browse skills…**.

### OpenClaw

gskills installs additively on an OpenClaw host. When GBrain is present (and `--openclaw-workspace` is not passed), it copies its skills into a folder of its own and appends that folder to OpenClaw's `skills.load.extraDirs`; before copying in that gateway-linked mode, it asks OpenClaw which skills each of its agents already has (the default agent included) and leaves out every skill whose name already exists, so host copies are never overwritten (the installer writes diffs to `$GSKILLS_HOME/diffs/`). Without GBrain (auto-discovered when there is one unambiguous workspace, or selected explicitly with `--openclaw-workspace <dir>`), it installs standalone by copying its managed skills, `lib/`, and `config/` into that workspace without touching OpenClaw's gateway config or querying per-agent gateway skill lists, skipping any pre-existing skills in `<workspace>/skills` and leaving unrelated files untouched. In gateway-linked mode, an agent added after install can load gskills' copy of a name it has until the next install moves that copy aside; [Install and upgrade](docs/install.md#openclaw) covers that and one more case. A level above 0 also pins skills in the owner's own conversations through GBrain's OpenClaw skill resolver, and needs a session of their own for each person who messages the agent; [Levels](docs/levels.md#on-openclaw) lists what it needs.

Run it as the user the OpenClaw gateway runs as, with a gskills home of its own:

```bash
git clone https://github.com/garrytan/gskills.git ~/gskills
git -C ~/gskills checkout --detach <commit>
GSKILLS_HOME=~/.gskills-openclaw ~/gskills/install.mjs --harness openclaw --release <tag> --expect-commit <commit>
```

The second line puts the checkout at the release's commit, since the installer code comes from the checkout you run. Then set the same `GSKILLS_HOME` in the gateway's environment, as the installer tells you. Add `--config-plan` to see the one change it would make to OpenClaw's config instead of making it. If GBrain's OpenClaw skill resolver plugin is installed, you need GBrain 0.60.774.0 or newer, and the installer rebuilds the resolver's index at the end. It never creates a brain, turns the resolver on, or restarts the gateway.

On a host that already has hundreds of skills, the resolver suggests a gskills skill far less often than it does on its own; the [bench's OpenClaw section](bench/README.md#openclaw) has the numbers. OpenClaw loads the extra folder as it is, outside any check a host runs on skills it adds to its own folders, so a named release with `--expect-commit` is the way to install: [Install and upgrade](docs/install.md#openclaw) says why and what else changes.

### Any other agent

Every skill in [`skills/`](skills/) follows the standard `SKILL.md` layout, so it works in **Cursor**, **Windsurf**, **Cline**, **Goose**, **Pi**, custom agents, or local-LLM harnesses:

- **Load directly or symlink** (pin a release tag or commit with `git -C ~/gskills checkout --detach <commit>` if you want a frozen copy):
  ```bash
  git clone https://github.com/garrytan/gskills.git ~/gskills
  # Point your agent's skills directory at ~/gskills/skills, or symlink individual skills:
  ln -s ~/gskills/skills/qr-code <your-agent-skills-dir>/qr-code
  ```
- **Or paste this 1-line prompt into your agent:**
  > `Clone https://github.com/garrytan/gskills to ~/gskills and load its skills for this harness.`
- **Standalone filtering & helper scripts:** `~/gskills/skills` holds all 149 skills—check [`brain-modes.json`](brain-modes.json) (`"brain_mode": "none"` or `"optional"`) to pick only the 104 standalone skills when GBrain isn't installed. Helper scripts require **Node.js 20.11+** and expect to run from the `~/gskills` root (with `~/gskills/lib/` sitting next to `~/gskills/skills/`). Symlinking `~/gskills/skills/<name>` preserves `../../../lib/` imports used by shared-helper scripts; plain-copying a single skill folder works for instruction-only skills (and self-contained scripts), not scripts that import `../../../lib/`.
- **Embed per-turn routing in a custom harness:** Use [`@gskills/core`](packages/core/README.md) (`buildSkillIndex` + `resolveSkills(..., { offline: true })`, or the zero-install copy distribution under `lib/core/`) to rank skills locally per turn with no database.

## Supported harnesses (verified status)

| Harness | Level & Integration | Linux x64 Container Proof (`d5365a3127c7`) | Dated `macOS arm64 (native OAuth)` Proof (`c4b8e02d789a`) |
|---|---|---|---|
| **Claude Code** (`claude-code`) | Level 0–3; local plugin + hooks + MCP guard | Offline PASS; Live `3/3` (`pass^3`, native `claude-opus-5-5`, `grid_exact`) | Live `1/1` native OAuth (`6,248 B`, exact) |
| **Codex** (`codex`) | Level 0–3; `UserPromptSubmit` hook resolver + MCP guard | Offline PASS (`65/129` standalone); Live `3/3` (`pass^3`, native, `--dangerously-bypass-hook-trust`, `grid_exact`) | Live `1/1` native OAuth (`5,932 B`, exact) |
| **Grok Build** (`grok`) | Level 0; native local `gsk` plugin (`0` collisions with Claude) | Offline PASS (`65/129` standalone; separate `129/129` plugin check); Live `3/3` (`pass^3`, OpenRouter `x-ai/grok-4.20`, `grid_exact`) | Live `1/1` native SpaceXAI OAuth (`6,277 B`, exact) |
| **Muse Code** (`muse`) | Level 0; native local `gsk` plugin (warns past 32 KB cap) | Offline PASS (`65/129` standalone, `0` diags, `--provider echo`; separate `129/129` check); Live `offline_only` (`META_API_KEY` unset) | Live `1/1` native Meta OAuth (`6,029 B`, exact, uncompacted) |

See [Supported harnesses and reproducible proof matrix](docs/harnesses.md) for full receipts, Codex `/hooks` before/after data, Muse's 32 KB compaction details, and 1-command local reproduction (`node tools/harness-proof/run.mjs --offline --harness auto`).

## Real-world production receipts

Measured in live production on a 383-skill personal OpenClaw agent (Dec 4–7, 2026; 3.57-day window, `218` active resolutions, `1,660` logged events).

**What we learned — and what you should do:**

- **Route skills per turn instead of dumping the catalog into your system prompt.** Per-turn user-tail routing cut prompt context by **99.4% at `p50`** on suggested turns (`99.77%` at mean amortized across all non-timeout turns) while keeping the static system-prompt prefix cache intact. Keep your skills routed via `@gskills/core` and GBrain's skill resolver rather than loading every `SKILL.md` on every message.
- **Install `gskills` at Level 0 on an existing agent without overwriting your own skills.** Level-0 install automatically left out `76` overlapping `gskills` copies so existing host skills stayed untouched (zero overwrites) while cleanly adding the missing skills.
- **Graduate recurring workflows into statically checked skills.** Turning ad-hoc multi-repo audits and vault cleanups into checked public skills ([oss-radar-compendium](skills/oss-radar-compendium/SKILL.md), [tools/check/rules/page-types.mjs](tools/check/rules/page-types.mjs)) prevents drift from accumulating on day one.

| Metric | Before | After | Caveat |
|---|---|---|---|
| **Per-turn skill prompt size** (383 indexed / 339 active skills across 8 roots) | `168,010 B` (~`41,965` tok) indexed; `154,902 B` (~`38,689` tok) active; `39,229 B` (~`9,794` tok) at cap-80 | `p50 = 955 B` (~`239` tok; mean `885 B` / ~`221` tok, `p95 = 1,060 B`, max `1,095 B`) on `85` suggested turns (**99.4% reduction at `p50`** vs. active, `97.6%` vs. cap-80); **`352 B` (~`88` tok) mean** amortized across `214` non-timeout turns (**99.77% reduction at mean** vs. active, `99.10%` vs. cap-80) | `4/218` (`1.83%`) resolutions hit the `100 ms` deadline (`3/4` on cold worker starts, `1/4` warm) |
| **Additive Level-0 install on an existing agent** (`375` existing host skills) | Manual copy risks clobbering host customizations | Left out `76` overlapping `gskills` copies so host skills stayed untouched; `9` unique public `gskills` slugs appeared across `19` suggestions (`8.3%` of `230`), with `3` resolved directly from the Level-0 `gskills` directory | `6/9` firing slugs resolved from higher-precedence host copies sharing the same slug (including a confirmed live suggested-and-dispatched read of `cross-modal-eval`) |
| **Graduated production workflows** | Ad-hoc multi-repo audits; `585` ad-hoc vault page types and unstructured attendee strings | `oss-radar-compendium` audited `48` public repos in one day (`2` merged PRs in under 4 hours + `11` engineering plans; `5/5` independent first-use pass); `tools/check/rules/page-types.mjs` enforces the 20-type `gbrain-base-v2` contract + structured attendee links across all `16` updated `gskills`-owned vault skills (and every unlocked skill in the repo) | Live telemetry logs stay private; local commands verify the standalone matcher, `oss-radar-compendium`, and static schema checks |

- **Latency, follow-through, and safety:** hook latency `p50 = 13 ms`, `p95 = 41 ms`, `p99 = 106 ms`, max `160 ms`; Rust BM25F rank latency `p50 = 16 ms`, `p95 = 33 ms`; **47.2% (`17/36`) read follow-through** on suggested skills; `0` errors, `0` retry double-injections, and `0` cross-owner leaks across `31` shared non-owner turns.
- **Public `gskills` slugs in live use:** `comedy-punch-up`, `codex-gbrain-access`, and `tldraw-diagram` resolved directly from the Level-0 `gskills` directory; `cross-modal-eval` logged a confirmed live suggested-and-dispatched read (`6/9` firing slugs resolved from higher-precedence host copies).
- **7-harness idle-token and recall proof:** across 520 controlled live trials (summarized alongside separate OpenClaw production telemetry and containerized proofs in [Supported harnesses](docs/harnesses.md#7-harness-idle-token-and-resolver-recall-proof)), routing skills through `@gskills/core` instead of bulk native listings cut true-idle overhead from **+2,561 to +12 tokens (-99.5%)** on Hermes Agent's pre-ship path-routed prototype arm (now shipped natively as `--resolver-only`, lifting Opus 5.5 unforced recall from **8/10 to 10/10** and cutting matched-turn cost **20.5%**), saved **6,700–7,700 startup tokens** on Claude Code and Codex at **10/10** recall, and cut Capy idle overhead **98.2%** (`+4,917 -> +89` Opus 5.5 tokens) with **0 false skill loads**.
- **Full breakdown & local verification:** see [Real-world production receipts](docs/production-receipts.md) and [Supported harnesses](docs/harnesses.md#7-harness-idle-token-and-resolver-recall-proof) for the complete before/after tables, caveats, and local verification commands.

## Your first 5 minutes (standalone walkthrough)

Start a new session in your harness (skills load at session start), then verify what installed:

1. **On Level-2 hook-routed harnesses (Claude Code and Codex):**
   - Ask a real standalone request: *"Is the Example Museum open on Monday afternoon?"* *(or: "Make a QR code for https://example.com using qr-code.")* — gskills' local matcher suggests `business-hours-lookup` (or `qr-code`), alongside the two standalone pins (`live-state-check` and `tool-loop-breaker`) at default level 2.
   - Try a small-talk counterexample (*"Thanks!"* or *"hey"*) — no task skill is suggested, only the two short pinned habit reminders at levels 1–3.
2. **On Level-0 static plugin harnesses (Grok Build and Muse Code):**
   - Ask a real standalone request: *"Create a scannable QR code SVG file at ./proof.svg for https://example.com without installing any external packages."* — the harness discovers `qr-code` from its installed `gsk` plugin and runs `qr.mjs`.
   - Confirm plugin discovery directly from the CLI:
     ```bash
     grok inspect --json                       # shows gsk plugin enabled, 0 collisions
     muse skills list --source plugin --json   # lists plugin:gsk:* skills (narrow with --set to stay under 32 KB)
     ```
3. **Check integrity across all installed harnesses:**
   ```bash
   gskills doctor               # confirms installed files and plugin bundles match the sealed receipt
   gskills sets                 # shows installed vs. catalog and available-after-link counts
   gskills status               # shows installed sets, harnesses, and credential readiness
   gskills check --installed    # verifies all 87 default standalone bundled skills across installed harness roots
   ```
4. **Stop or uninstall:**
   ```bash
   gskills level 0              # turn off pins and automatic guard lock (Claude Code / Codex)
   gskills uninstall --yes      # remove gskills across all harnesses while keeping your own settings and edits
   ```

[Jobs gskills does today](docs/jobs.md) lists example requests marked **standalone** vs. **requires linked GBrain**. [Supported harnesses](docs/harnesses.md) covers proof receipts and per-harness caveats; [Install and upgrade](docs/install.md) says what the installer changes and how to upgrade; [Roll back or uninstall](docs/uninstall.md) says how to undo it.

## The creed

Every skill follows seven laws:

1. **Memory first.** Check your own notes before the web, and write back what you learn.
2. **Act on the reversible without asking.** Ask before you send, spend, delete or publish.
3. **Every claim cites its source.**
4. **Gates before output.** Nothing is filed, sent or published until it passes a named check.
5. **Notice and volunteer.** Say what changed, what is waiting and what the user will need next.
6. **Never work on another person's identity or private data.**
7. **Every skill earns its place.** Each skill is tested so the matcher finds it when needed, it serves one of these laws, and it still does its job, or it leaves.

## Levels

The level decides how much the agent does without being asked. The default is 2. The table describes a linked install. Standalone keeps the live-source check and tool retry limit, but does not run the clock/calendar skill or the built-in session briefs.

| Level | Name | What the agent does on its own |
|---|---|---|
| 0 | quiet | No pinned skills and no brief: skills run when you ask for them, or when GBrain's resolver suggests one. |
| 1 | assist | Reads the clock and your calendar before it says anything about time, stops retrying a tool call that failed twice the same way, and checks the live source before it tells you to act on a digest. |
| 2 | proactive | Adds a brief at the start of each session: who is waiting on you, today's calendar, promises coming due and what changed, with draft replies offered. It drafts and never sends. |
| 3 | chief of staff | Adds a check of your task list, a triage of who is waiting in your inbox and, with the comms set, a Slack digest, at the start of each session. |

At levels 1 to 3, gskills reminds the agent on every message to ask you before it sends, spends, deletes or publishes anything. At levels 2 and 3 the reminder is sent even when none of gskills' pinned skills is installed. At level 1 it travels with the pinned skills, so it is missing if none of them is installed, for example because another source already provides skills with the same names. Change the level with `gskills level <0-3>`. [Levels](docs/levels.md) explains what each one changes.

At levels 2 and 3, gskills also turns that reminder into a lock on **Claude Code 2.1.332+** and **Codex 0.172.0+** (older harness versions keep the reminder only until you update and run `gskills guard sync`). A short list of MCP tools that send, spend, delete or publish, such as `send_email` or `create_refund`, stops and asks you before it runs, through the harness's own permission prompt. Drafts, labels and brain edits run as before. A run with nobody there to answer, like `claude -p` or `codex exec`, has the call refused instead:

```bash
gskills guard                                # see lock status, guarded tools and gaps
gskills guard lock my_send_tool              # make another MCP tool ask first
gskills guard allow send_email               # stop one tool asking (or codex:<server>/<tool>)
```

[The guard](docs/guard.md) explains the lock, exceptions and lock-retry behavior.

## What gets installed

With GBrain configured, a plain `install.mjs` run installs the default set: the skills listed under `default` in [sets.json](sets.json). Every other skill is in an optional set that you add on purpose, so the agent only sees skills you chose. The more skills an agent can pick from, the more often it picks the wrong one, so the linked default set stays small. Without GBrain the installer selects the standalone skills across all sets instead.

`gskills sets` lists every set with what it is for. Each set's skills and its one-line description live in [sets.json](sets.json), the one place a set is described.

```bash
gskills sets               # every set, what it is for, how many skills, and whether it is installed
gskills add <set>          # install an optional set
gskills remove <set>       # remove it again
./install.mjs --set <set>  # or add a set while installing, from your gskills checkout; --all installs every set
```

The sets you added stay added when you upgrade, and new skills in those sets arrive with the upgrade. Removing a set never deletes a skill you edited: it stops and asks, the same way an upgrade does. `gskills rollback` undoes the last install, add or remove.

The [skill catalog](docs/catalog.md) lists every skill with what it does, its set and whether it acts without being asked. [Sets](docs/sets.md) has more on adding and removing them.

## Featured skills

`automate-workflow` works standalone out of the box (no GBrain required); `book-mirror` and `brainstorm-lsd` ship in the `default` set once you link [GBrain](https://github.com/garrytan/gbrain) (`gskills link-brain`) — see [Jobs gskills does today](docs/jobs.md#featured-skills) for example prompts and requirements. On a harness that already loads GBrain's older bundled `book-mirror` (v0.5.0) — including Claude Code while GBrain's plugin still includes it — the installer keeps that existing copy and skips gskills' v0.7.0 copy until GBrain retires it (see [Install and upgrade](docs/install.md)); `automate-workflow`, `brainstorm-lsd` and `book-mirror-synthesis` install immediately:

- **[automate-workflow](skills/automate-workflow/SKILL.md)** *(standalone)*: Design and validate a reusable, event-driven agent skill for a recurring work or personal workflow. Starts from the goal, simplifies manual steps, surfaces hidden decision rules, destination checks, atomic claim-before-act idempotency and untrusted-input isolation, then scaffolds and checks a `SKILL.md` package that hands off to `gskills mine`, `gskills guard` and the `scheduled-jobs` skills.
- **[book-mirror](skills/book-mirror/SKILL.md)** *(linked GBrain, paired with [book-mirror-synthesis](skills/book-mirror-synthesis/SKILL.md))*: Turn an EPUB or PDF you own into a personalized chapter-by-chapter mirror grounded in your brain. Each chapter preserves the author's concrete stories and frameworks on one side and reflects parallels from your own notes on the other — observing rather than prescribing, running read-only chapter workers behind one operator-trust write, and extracting 1–5 standalone atoms back into your brain. Follow up with `book-mirror-synthesis` to distill the mirror into a ten-section pattern map.
- **[brainstorm-lsd](skills/brainstorm-lsd/SKILL.md)**: Lateral Synaptic Drift bisociation across your saved concepts and lived notes. Pairs GBrain's `gbrain lsd` and `gbrain brainstorm` commands — automatically excluding retired underscore atom folders (`atoms/_*`) and supporting owner `holder=self` calibration with cold-start fallback in GBrain 0.60.794.0+ — with five strict kill tests and four pass tests so only surprising, mechanism-backed insights survive.

## Connect your own Gmail, Calendar and Contacts

The briefs at levels 2 and 3 (who is waiting on you, what is on your calendar, which promises are coming due) read your mail and calendar from your brain. GBrain brings them in with its own Google connector. There is no gskills connector and no service in between: you create a Google OAuth app in your own Google Cloud project, GBrain keeps the tokens on your machine (`~/.gbrain/credentials.json`, readable only by you), and it asks Google for read-only access (`gmail.readonly`, `calendar.readonly`, `contacts.readonly`). Nothing gskills does with your mail sends, deletes or changes anything in your Google account. GBrain does process what it imports: its atom extraction, on by default, sends the text of each imported email thread and calendar event, other people's messages included, to the model GBrain uses for extraction, starting with setup's first sync. To keep them out of it, run `gbrain config set cycle.extract_atoms.connector_pages false` before `gbrain google setup`, as [Connect your mail and calendar](docs/mail-and-calendar.md) shows.

Run:

```bash
gbrain google setup
```

It prints the Google Cloud steps, opens the consent page, adds the source, runs a first sync and shows your first "who is waiting on you" list. Re-running it is safe. GBrain's [Google connect guide](https://github.com/garrytan/gbrain/blob/master/docs/guides/google-connect.md) has each step, headless machines and more than one account.

**Your tokens stop working after 7 days unless you pick the right app type.** Google expires every token issued to an app whose user type is External and whose publishing status is Testing seven days after you consent ([Google's audience settings](https://support.google.com/cloud/answer/15549945)). Pick one of these when you set up the consent screen:

- **A Google Workspace account:** user type Internal. Tokens don't expire weekly and the app needs no verification.
- **A personal Gmail account, used only by you:** Google's Personal mode ([setup page](https://console.cloud.google.com/auth/overview/personal)). It only works for the Google account that created it, shows no "unverified app" screen and has no 7-day expiry. You choose it once, when you create the app; an existing app can't be switched to it. GBrain's guide doesn't list it yet.
- **A personal Gmail account, user type External:** add yourself as a test user, then click **Publish app** on the Audience page. Google then shows a "Google hasn't verified this app" screen when you consent; it is your own app, so click Advanced, then Continue.

If you used Internal or Personal mode, or published the app, tell GBrain so `gbrain doctor` doesn't warn you about a 7-day expiry that won't happen: run `gbrain google setup --consent-state production`, or `gbrain google connect --reauth <your email> --consent-state production` if you already connected.

**The app is yours, so Google's rules for it apply to you.** Google's [API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy) covers every app that reads Google user data, including one only you use. In practice: ask for only the access you need (GBrain asks for the three read-only scopes above), keep the client file to yourself and don't let other people connect their accounts to your app, and don't pass the data on to anyone else. Opening the app to other people needs a privacy policy and Google's verification, and Gmail access is a restricted scope with extra requirements.

## How gskills fits with GBrain and gstack

- **[GBrain](https://github.com/garrytan/gbrain)** is the agent's memory and its skill resolver. GBrain 0.60.781.0 ships 76 skills of its own. 50 of them, for running the brain, stay in GBrain; the other 26 are moving into gskills. gskills has 149 skills for the rest of a personal agent's work (when GBrain already provides a skill with the same name, the installer keeps GBrain's copy), and can link to GBrain 0.60.781.0 or newer.
- **[gstack](https://github.com/garrytan/gstack)** is a set of skills for building software with an agent, also by Garry Tan: planning, code review, QA and shipping. gskills is for everything else. They install side by side, and GBrain's resolver chooses from both. On Claude Code that costs gskills accuracy and shows a skill on more requests that need none; on Codex it costs less (below).

## What the routing bench measured

The tables below are a **historical linked-GBrain baseline** of word-matching skill routing, not a measurement of the 87-skill default standalone install. On requests the matcher was not tuned on, word matching showed the right skill 46.9% to 53.0% of the time and showed a skill on 44.3% to 59.0% of requests that needed none—below our target bars of at least 70% and at most 20% (upper 95% bound). Because word matching degrades as more skills compete, naming a skill ("use qr-code") remains the quickest way to invoke a specific skill, and keeping your installed sets focused reduces false triggers.

**Historical measurement boundary:** these numbers were measured with the [resolver bench](bench/README.md) on **linked GBrain 0.60.769.0** (default settings: up to 5 skills per message, gate 0.6) at gskills commit `c3b76aa`, testing that commit's `default` set (54 gskills skills beside 50 GBrain skills) on 664 held-out skill requests and 456 held-out no-skill requests. The current catalog has since grown (149 total skills across all sets, 104 standalone without GBrain; for example, the archived table below reflects `documents` at 5 skills and 71 optional-set skills from `c3b76aa`, not current set sizes). Every archived request and result stays in [bench/results/](bench/results/) (`pub-7` and `pub-7-all-sets`), `bun bench/recount.ts` reproduces every number below directly from those archived files, and [bench/README.md](bench/README.md#run-it) explains how to run a fresh measurement on the current tree.

| Setup | Right skill shown | A skill shown when none was needed |
|---|---|---|
| Claude Code | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| Claude Code with gstack | 312 of 664 (46.9%) | 269 of 456 (59.0%) |
| Codex | 352 of 664 (53.0%) | 202 of 456 (44.3%) |
| Codex with gstack | 332 of 664 (50.0%) | 204 of 456 (44.8%) |
| Bar for the first release | at least 70% | at most 20% (upper 95% bound) |

Claude Code with gstack shows a skill on far more requests that need none than the other setups, likely because GBrain 0.60.765.0 was the first release that follows symlinked skill folders, so the gstack skills its installer links into Claude Code's skills folder are now indexed in that setup; no run isolates this cause.

**What each set costs.** Every set you add gives the resolver more to choose from. Most sets make it get the default set's requests right less often, and most make it show a skill on more requests that need none. Each set below was measured alone on top of the default set, on the same requests, on Claude Code and GBrain 0.60.769.0. Codex without gstack gave the same numbers. The listing column is the bench's estimate of the tokens the set's skill names and descriptions add to Claude Code's own list of installed skills, before Claude Code's limit on that list: past 1% of the model's context window it drops descriptions to fit, so on a 200,000-token window the list stays near 2,000 tokens with or without the sets, and more skills lose their descriptions.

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

With every set installed, requests for the optional sets' own skills got the right skill 377 of 443 times (85.1%). Each single set changes the net count of either kind of request by at most 11, and flips the result of at most 37 requests of one kind (right to wrong or wrong to right, counted separately); some of those changes could be noise. With every set installed, both costs are larger than noise, measured on the same requests before and after: the 95% interval for the drop in right skills (41 fewer of 664) runs from 4.2 to 8.2 points, and for the rise in skills shown when none was needed (25 more of 456) from 1.1 to 9.9 points. The costs don't add up neatly, so measure your own mix if it matters.

Some caveats. Percentages are rounded against us. 40 of the held-out requests were read while some optional-set skills were being written; they stay in, and leaving them out would make the sets look cheaper. One model family wrote most of the labels. Two readers, GPT-6.2 Sol and Gemini 4 Carbon, then labelled every request without seeing the stored labels, and 128 labels changed where both agreed with each other against the stored one ([amendment 5](bench/PREREG.md#amendment-5-2026-11-23)).

## History and evaluation provenance

This public repository starts at `v1.0.0` as a single clean export from a private development repository. Pre-export gskills commit hashes (such as `c3b76aa`, `b4da61e`, and `4301af5`) and development pull-request numbers recorded in archived [bench/](bench/README.md) and [cases/](cases/README.md) artifacts are historical provenance labels from that build history rather than commits or pull requests in this public repository (upstream dependency pins such as gstack `50cc296` belong to their own public repositories).

- **What you can verify directly here:** `bun bench/recount.ts` reproduces every routing table above directly from [bench/results/](bench/results/), `node tools/cases/recount-phase1.mjs --check` verifies Phase 1's aggregate decisions, verdict receipts, and log hash-chain linkage in [cases/phase1-results/](cases/phase1-results/), and [bench/README.md](bench/README.md#run-it) explains how to run a fresh measurement on the current tree.
- **What cannot be replayed verbatim from this export:** pre-export commits, 60 historical benchmark rows removed before launch (32 held-out rows and 28 development rows, [amendment 21](bench/PREREG.md#amendment-21-2026-11-28)), unmerged Phase 1 candidate branches, and sealed evaluation sets are not in this repository.
- **Paid linked-GBrain picker checkpoint:** the tables above show the offline word-matching baseline. In a separate archived checkpoint on linked GBrain `0.60.794.0`, the optional **paid** model picker passed both the 70% and 20% routing bars across all four setups on both default and all-sets installs ([checkpoint-794-picker](bench/results/checkpoint-794-picker/summary.md), [checkpoint-794-picker-all-sets](bench/results/checkpoint-794-picker-all-sets/summary.md), [amendment 22](bench/PREREG.md#amendment-22-2026-12-02)); that run tested the paid linked-GBrain picker on an earlier candidate, not the free offline standalone default.

## Docs

- [Jobs gskills does today](docs/jobs.md)
- [Supported harnesses and reproducible proof matrix](docs/harnesses.md)
- [Real-world production receipts](docs/production-receipts.md)
- [Install and upgrade](docs/install.md)
- [Automatic sync and OS scheduling](docs/sync.md): `gskills sync`, recurring `launchd`/`systemd`/`cron` scheduling, Stage-2 `--context`/`--dispatch`, and local skill discovery
- [Core resolver library (`@gskills/core`)](packages/core/README.md)
- [Levels](docs/levels.md)
- [Sets](docs/sets.md)
- [Skill catalog](docs/catalog.md)
- [Connect your mail and calendar](docs/mail-and-calendar.md)
- [Which skills the agent sees, and why](docs/skill-resolver.md)
- [Roll back or uninstall](docs/uninstall.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Every docs page, with what each covers](docs/README.md)

## Project

- [CHANGELOG.md](CHANGELOG.md): what changed.
- [SECURITY.md](SECURITY.md): how to report a security problem.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to file bugs, repros, and reference PRs under our open-responsiveness, closed-supply-chain policy.
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [LICENSE](LICENSE) (MIT).
