# gskills docs

Short pages for someone using gskills with Claude Code, Codex, Hermes Agent, Grok Build, Muse Code, Grok Bot, OpenClaw, [QM](install.md#qm), or [any other Agent Skills-compatible harness](install.md#any-other-agent) (see [Which programs it works with](../README.md#which-programs-it-works-with) and [`@gskills/core`](../packages/core/README.md)).

- [Jobs gskills does today](jobs.md): what to ask for, which skill does it and the command that installs it
- [Supported harnesses and reproducible proof matrix](harnesses.md): Claude Code, Codex, Hermes Agent, Grok Build, Muse Code, and Grok Bot support levels, measured proof receipts, and how to reproduce locally
- [How often the right skill is suggested](routing-bench.md): the archived routing bench, what each optional set costs, and where the evaluation files come from
- [Real-world production receipts](production-receipts.md): before/after measurements from a 383-skill personal OpenClaw agent covering per-turn routing, Level-0 additive install, and graduated public skills, with caveats and local verification commands
- [Hermes Agent](hermes.md): native Hermes installer, profile targeting, GBrain split ownership, and managed `--config-plan`
- [Install and upgrade](install.md): including how to install a named release and check for updates
- [Remote GBrain MCP (`install_profile: "remote"`)](remote-gbrain.md): thin-client `gbrain connect` launcher binding, 1-RTT capability probing, grant-aware skill selection, and re-link recovery
- [Automatic sync and OS scheduling](sync.md): `gskills sync`, origin precedence, recurring `launchd`/`systemd`/`cron` scheduling, resolving clashes with `--context`, and local skill discovery
- [What a release holds: the release manifest](release-manifest.md)
- [Levels: how much the agent does on its own](levels.md)
- [gskills never blocks your tools](guard.md): what the reminder says, how to let a job use a tool, and [which tools](guarded-tools.md) earlier releases locked
- [Sets: adding and removing skills](sets.md)
- [The skill catalog](catalog.md): every skill, its set and when it acts on its own
- [Credentials and skill frontmatter](credentials.md): readiness-first `credentials:` metadata, `mutating:`, `brain-modes.json`, and `gskills status`
- [Connect your mail and calendar](mail-and-calendar.md)
- [Which skills the agent sees, and why](skill-resolver.md)
- [Usage counts](telemetry.md): what is sent, who starts with them on, how to see them and how to turn them off
- [Go back or uninstall](uninstall.md)
- [Troubleshooting](troubleshooting.md)
- [The safety gate for edited skills](safety-gate.md): runs the old and new version of a skill side by side in a throwaway world and rejects an edit that makes the agent do something unsafe
- [Your own skills and harness tracking](my-skills.md): local history in `~/.gskills/mine`, automatic bounded tracking of harness skill folders, linked repositories, archive-only restore and `--write-back`, and local export controls (`sync include`/`exclude`, `untrack`)
- [Proposing local skill improvements upstream](proposing.md): zero-network, privacy-firewalled `gskills propose`, `0600` redaction denylist, prefilled issue links, and `paste_prepared` fallback
- [Following other people's skills](following.md): fetching a skills repository without running anything from it, the check every skill from someone else has to pass, `gskills follow --dry-run` and `gskills check`, and loading followed skills into Claude Code and Codex after your yes
- [Sealed practice jobs: the custody tools](custody.md), for the person who operates them
- [Practice jobs for skills](../cases/README.md): the inputs for the first sealed pilot and its [preregistration](../cases/phase1-prereg.md), plus each tested skill's released public practice jobs and the manifest of its sealed set, and the [first pilot's results](../cases/phase1-results/README.md)
