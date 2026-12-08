# Hermes Agent

gskills installs natively into [Hermes Agent](https://github.com/NousResearch/hermes-agent) (`--harness hermes`, tested `>=2026.8.3`). It works standalone (zero database) or alongside [GBrain](https://github.com/garrytan/gbrain), preserves your existing `config.yaml` formatting and comments, and manages its own shell hook entries and allowlist approvals under Hermes's POSIX lock.

## Quick start

```bash
git clone https://github.com/garrytan/gskills.git ~/gskills
~/gskills/install.mjs --harness hermes --yes
```

On a fresh install, auto-detect picks up `hermes` on `PATH` automatically alongside Claude Code, Codex, Grok Build, and Muse Code. Pass `--skip-harness hermes` to exclude it, or `--harness hermes` to install for Hermes alone.

## What the installer changes

### Standalone mode (no configured GBrain)

1. Copies standalone skills into `~/.gskills/skills` and builds the local `hermes-user` index under `~/.gskills/skill-index/hermes-user`.
2. Losslessly appends `~/.gskills/skills` to `skills.external_dirs` in your Hermes profile's `config.yaml` (preserving comments, YAML 1.1 scalars, anchors, CRLF/BOM, and non-event `hooks:` keys).
3. Wires two gskills shell hooks in `config.yaml`:
   - `pre_llm_call`: single-pass streaming per-turn skill routing, bounded 64-session LRU pin-epoch delivery, and local CLI-only first-turn brief isolation.
   - `post_tool_call`: records `skill_view` activations for dormancy tracking (skipping synthetic `test-session` dry runs, errors, and shadowed skills).
4. Approves gskills' own hook commands in `shell-hooks-allowlist.json` inside a POSIX `fcntl.flock` critical section on `shell-hooks-allowlist.json.lock`.

### GBrain-linked mode (clean split ownership)

When GBrain is linked (either before installing gskills or later via `gskills link-brain`), gskills uses **split ownership**:

- **gskills** manages `skills.external_dirs` in `config.yaml`, merges `~/.gskills/skills` into GBrain's `skills.resolver.per_harness.hermes.dirs` (falling back automatically to direct `gbrain skills index build --catalog hermes-user --dir ...` on GBrain releases that do not yet accept `per_harness.hermes.dirs`), and syncs pins in the `hermes-user` catalog (preserving any pre-existing personal pins).
- **GBrain** owns `hooks:` in `config.yaml` (inside `# gbrain:turn-rule:begin` / `# gbrain:turn-rule:end`).
- Running `gskills link-brain` from a standalone Hermes install lifts gskills' own standalone hooks and allowlist approvals before running `gbrain setup hermes` so there is no top-level `hooks:` conflict.
- Because GBrain's current `hooks:` block carries `pre_llm_call` only, GBrain-split mode keeps session-start briefs off at Level 1+ until GBrain supports shared structural hook entries.

## Options

| Flag | What it does |
|---|---|
| `--hermes-profile <name>` | Target a specific named Hermes profile instead of the active profile |
| `--hermes-home <dir>` | Target a specific Hermes home directory (mutually exclusive with `--hermes-profile`) |
| `--no-hooks` | Discovery-only mode: writes `skills.external_dirs` and skips all `hooks:` and allowlist writes |
| `--config-plan` | Prints the YAML snippet to stdout without editing `config.yaml` or `shell-hooks-allowlist.json` (useful for Nix, Ansible, or managed Hermes overlays) |
| `--approve-hooks` | Explicitly re-approves gskills hooks that you previously removed from `shell-hooks-allowlist.json` |

## Managed configs, revocations, and safety

- **Managed installations:** If `HERMES_MANAGED` is set, `<hermesHome>/.managed` exists, or `HERMES_MANAGED_DIR` / `/etc/hermes/config.yaml` locks `skills.external_dirs` or `hooks`, gskills refuses direct edits (`GSKILLS_HERMES_CONFIG_MANAGED`, nothing changed) and points you to `--config-plan`.
- **Hook revocations:** If you remove a gskills hook from `shell-hooks-allowlist.json`, later upgrades respect your choice and leave it unapproved unless you explicitly pass `--approve-hooks`.
- **Safe mode:** When `HERMES_SAFE_MODE=1` is set, Hermes disables all shell hooks; `gskills status` and `gskills doctor` surface a warning passively.
- **First-turn brief isolation:** Owner session-start briefs run only on interactive local CLI sessions (`platform === "cli"` with no parent or background task session). Messaging gateways, cron runs, and subagents never receive personal CLI briefs.
- **Passive diagnostics:** `gskills status` and `gskills doctor` are strictly read-only and never run `hermes hooks doctor` (which executes every allowlisted shell hook on the machine).
- **MCP guard:** Native Hermes MCP tool guard (`pre_tool_call`) is not enabled in this release (`guard: false`).

## Following external skill repos

`gskills follow <source> --harness hermes` places reviewed followed skills in `~/.gskills/followed/hermes/skills`, registers that folder in `skills.external_dirs` (and `skills.resolver.per_harness.hermes.dirs` when linked to GBrain), and refreshes the `hermes-user` index. `gskills unfollow <source>` removes the folder cleanly.

## Editing skills in place (`skill_manage`)

Hermes's built-in `skill_manage` tool can edit skills in `skills.external_dirs`. If Hermes modifies a skill under `~/.gskills/skills`, `gskills doctor` reports the drift and `gskills mine save <skill>` saves your edit into your local history so future upgrades keep it.

## Known Hermes discovery notes

- **Flat convention file collision:** When `skills/conventions/regex-discipline.md` is present alongside `skills/regex-discipline/SKILL.md`, Hermes `v2026.9.24` still discovers all installed skills, while a bare `skill_view("regex-discipline")` call can resolve the flat convention file instead of the folder skill. Loading the skill by path resolves it cleanly.

## Rollback and uninstall

- **Rollback (`gskills rollback`):** Performs a structural, non-destructive rollback on `config.yaml` and `shell-hooks-allowlist.json`, preserving any later edits you made outside gskills' entries.
- **Uninstall Hermes only:** `gskills uninstall --harness hermes --yes` removes gskills' `external_dirs`, hooks, allowlist approvals, and `hermes-user` index while leaving other installed harnesses (such as Claude Code or Codex) untouched.
- **Full uninstall:** `gskills uninstall --yes` removes gskills across all installed harnesses. If Hermes's config is temporarily read-only or managed during uninstall, gskills records the remaining cleanup in `state.json` and tells you how to resume with `gskills uninstall --harness hermes --yes`.
