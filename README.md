# gskills

**Ask for the thing you want. You don't have to remember which skill does it.**

gskills gives the AI agent you already use a library of tested instructions, called skills, for jobs that agents often get half right: a poster you can print, a diagram you can read, a check of its own work. You ask in your own words, and your agent finds the skill that fits and follows it. It's free, and it works with Claude Code, Codex, OpenClaw and [others](#which-programs-it-works-with).

## What you can ask for

We typed these three requests into Claude Code with gskills v1.6.0. This is what came back, first try.

> Make a poster for our school bake sale: Saturday March 6, 10 to 2, in the gym. Everything $2.

> Draw a diagram of how a sourdough loaf goes from starter to oven.

<p align="center">
  <img src="docs/images/bake-sale-poster.png" width="46%" alt="Print-ready poster: BAKE SALE in big red letters, a cookie with a bite out of it that says Everything $2, and the date, time and place">
  <img src="docs/images/sourdough.svg" width="42%" alt="Diagram with eight steps, from feeding the starter to baking the loaf, with the time each step takes">
</p>

The poster is a one-page PDF, ready to print. The diagram is an SVG file that opens in any browser.

> What is filling up your context, and what of it do I never use?

"Claude Code reads 27,905 tokens before your first message, on every request. About 29% of that was added to it." The largest added part turned out to be gskills' own list of skills. It tells on us, too.

[More things to ask for](docs/jobs.md) · [Every skill](docs/catalog.md)

## Install

You need [Git](https://git-scm.com), [Bun](https://bun.sh), [Node.js](https://nodejs.org) 22.15 or newer, and a program your agent runs in, such as Claude Code or Codex. Posters and other print pages also need Chrome or Chromium.

```bash
git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills && git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/' && ~/gskills/install.mjs --yes --release stable
```

It finds the agent programs on your computer and sets up each one. In Codex, type `/hooks` afterwards and approve the new entries. Pi, Grok Bot and OpenClaw need [a small addition](#which-programs-it-works-with).

You start with a short list of 26 skills that nearly everybody can use, or 48 with [GBrain](#gbrain). The others are one command away, and in most programs your agent tells you when one of them fits what you asked for. If you already have gskills, an update takes none of your skills away.

**Now try it.** Start a new session and ask:

> Draw a diagram of how a sourdough loaf goes from starter to oven.

A minute later you should have an `.svg` file to open in your browser. If your agent draws something without the skill, name it: "use diagram-design". (With [GBrain](#gbrain) installed, run `gskills add documents` first.)

**Good to know:** in Claude Code and Codex, your agent now asks you before it uses a connected tool that sends, spends, deletes or publishes, such as one that sends email. When nobody is there to answer, as in a nightly job, the tool is refused. If you don't want that, run `gskills level 1`. [The four levels](docs/levels.md) · [Which tools ask](docs/guarded-tools.md)

If your terminal can't find `gskills`, add `~/.bun/bin` to your `PATH`. For anything else, `gskills doctor` checks the install, and [Troubleshooting](docs/troubleshooting.md) has the fixes.

## Ask your agent whether it's working well

Agents say "done" a lot. These four skills go and look. The answers are real, from the computer that made the poster above.

| Ask | What came back |
|---|---|
| Did my agent really finish what it said it finished? | "13 of 14 claims are true right now. 1 can't be checked." Then a table with what it looked at for each one. |
| What do my scheduled jobs cost? | What each job cost in dollars, and what to change. The poster above was the most expensive one: $0.292. |
| Are my scheduled jobs really working? | "No sign of trouble in the one scheduled job, but not all is certain. 1 is worth a look." |
| What is filling up your context? | The token count above, and which skills, servers and files you never use. |

They only look, and change nothing. The skills are [outcome-audit](skills/outcome-audit/SKILL.md), [cost-audit](skills/cost-audit/SKILL.md), [cron-doctor](skills/cron-doctor/SKILL.md) and [context-usage](skills/context-usage/SKILL.md).

## Make it yours

Change any skill, or add your own, in `~/.gskills/skills`. Updates keep your changes, and gskills saves every version on your computer:

```bash
# Save your changes now
gskills mine save
# See every version you saved
gskills mine log diagram-design
# Go back to the version before
gskills mine undo diagram-design
# Go back to our version
gskills mine drop diagram-design
```

Nothing you write there is sent to us. [Your own skills](docs/my-skills.md)

```bash
# See every skill you could add
gskills more
# Add one
gskills add qr-code
# See the groups of skills
gskills sets
# Add a group
gskills add hardware
# Take it out again
gskills remove hardware
```

A shorter list leaves your agent more room.

## Updates

gskills tells you once when a new version is out, and installs nothing by itself.

```bash
# Update now
gskills sync
# Install new versions by itself
gskills updates auto
# Never look for new versions
gskills updates off
```

## What gskills sends

Usage counts, at most once a day and without your name or an ID: whether installs, updates and checks worked, which of our skills were used and how often, your gskills version and your kind of system. **Never** your prompts, files, folder names, error text or the names of your own skills.

Outside Europe the counts are on for a new install, and the installer tells you. In Europe it asks first. Nothing goes out before the next day.

```bash
# See what is sent
gskills telemetry show
# Turn it off
gskills telemetry off
```

[Everything about usage counts](docs/telemetry.md)

## Remove it

```bash
gskills uninstall
```

It takes out the skills, the command and its entries in your agent programs' settings. First it lists them and asks once. Skills you changed or added are moved to a folder in your home whose name starts with `gskills-kept-`, and their saved versions stay in `~/.gskills/mine`. Then delete the download, `~/gskills`. [Go back or uninstall](docs/uninstall.md)

## How it works

A skill is a folder with a `SKILL.md` file: the steps to follow, the mistakes to avoid and sometimes a script.

```mermaid
flowchart TD
    A["You ask in your own words"] --> B["gskills looks for skills that fit,<br>on your computer"]
    B --> C["Your agent sees a short suggestion"]
    C --> D["It opens the skill and follows it"]
```

The lookup needs no account and no API key. A few skills use an outside service and need your own key for it; `gskills status` names them. In programs without this lookup, your agent picks from the list of skills itself.

## Which programs it works with

| Program | What to do |
|---|---|
| Claude Code, Gemini CLI, Grok Build, Hermes Agent | The install command above finds them. |
| Codex | The same. Then approve the new entries in `/hooks`. |
| Muse Code | The same, once you have opened Muse Code at least once. |
| Pi | Add ` --harness pi` to the end of the install command. |
| Grok Bot | Add ` --harness grok-bot` to the end of the install command. It gets every skill that works without GBrain, not the short list. |
| OpenClaw | Use the command below. |
| [QM](https://github.com/yc-software/qm) | In the admin page, open Skills, then Skill packs, and add the address of this page. |
| Cursor, Windsurf, Cline, Goose and others | Link the skill folders you want into the program's own skills folder. [How](docs/install.md#any-other-agent) |

To choose the programs yourself, name them: `~/gskills/install.mjs --yes --release stable --harness claude-code,pi`.

**OpenClaw** keeps its skills in a folder of its own. Run this as the user OpenClaw runs as:

```bash
git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills && git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/' && GSKILLS_HOME=~/.gskills-openclaw ~/gskills/install.mjs --yes --release stable --harness openclaw
```

Then set `GSKILLS_HOME` to the same folder in OpenClaw's environment. [More about OpenClaw](docs/install.md#openclaw)

### GBrain

[GBrain](https://github.com/garrytan/gbrain) is our memory for agents, a separate free program. You don't need it, but 45 more skills work with it; if you add it later, run `gskills link-brain`.

## Honest limits

- **It doesn't always suggest the right skill.** In our published test, the free lookup showed the right skill for 352 of 664 requests (53.0%), and showed one for 202 of 456 requests (44.3%) that needed none. That was Claude Code with an older version of gskills and GBrain. Your agent decides what it opens, though: in a [small trial](docs/harnesses.md#7-harness-idle-token-and-resolver-recall-proof) of ten requests that didn't name a skill, Claude Code opened the right one for 9 and Codex for 10. Naming the skill is the sure way. [The whole measurement](docs/routing-bench.md)
- **Small models sometimes skip the skill** and answer from memory. Name the skill, or use a larger model.
- **macOS and Windows get less testing than Linux.** Our automated tests run on Linux. We installed v1.6.0 on one Mac laptop, and it worked. On Windows we only test that gskills starts, and it needs Bun 1.4 or newer.
- **Skills make mistakes too.** Look at the result before you print 200 copies.

## More

- **Use it:** [things to ask for](docs/jobs.md), [every skill](docs/catalog.md), [how much your agent does unasked](docs/levels.md), [mail and calendar](docs/mail-and-calendar.md)
- **Set it up:** [every install option](docs/install.md), [automatic updates](docs/sync.md), [Hermes Agent](docs/hermes.md), [troubleshooting](docs/troubleshooting.md)
- **What we measured:** [on a real agent with 383 skills](docs/production-receipts.md), [in seven agent programs](docs/harnesses.md), [how often the right skill is suggested](docs/routing-bench.md)
- **Build with it:** [the lookup as a library, `@gskills/core`](packages/core/README.md), [suggest a better skill](docs/proposing.md), [contribute](CONTRIBUTING.md)
- [All docs](docs/README.md), [what's new](CHANGELOG.md), [report a security problem](SECURITY.md), [notices for others' work](THIRD_PARTY_NOTICES.md)

MIT licensed. See [LICENSE](LICENSE).
