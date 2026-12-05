# Security

If you find a security problem in gskills, report it privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to [the report form](https://github.com/garrytan/gskills/security/advisories/new). Please don't open a public issue for it.

Tell us what you found, how to reproduce it, and what someone could do with it. We reply in the report and credit you when the fix ships, unless you'd rather we didn't.

## What counts

- The installer, the `gskills` command and the hooks gskills adds to Claude Code and Codex.
- The shared helpers in `lib/` and the scripts inside skills.
- A skill whose instructions could lead an agent to leak your data, act without asking, or reach something it shouldn't.

Problems in GBrain, Claude Code or Codex belong to those projects. GBrain's are reported on [its repository](https://github.com/garrytan/gbrain).

Never paste an API key, token or password into a report. If one leaked, revoke it with its provider first.
