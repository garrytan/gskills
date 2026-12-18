# Contributing to gskills

Welcome! We want fast, open collaboration with the community on bugs, reproductions, and skill ideas while keeping the codebase and skill catalog inside a closed, verified supply chain.

## How contributions work

- **Open responsiveness:** Bug reports, minimal reproductions, skill suggestions, design proposals, and reference pull requests are always welcome. Maintainers read every community report and pull request carefully.
- **Closed, eval-gated code supply chain:** To protect users from regressions and supply-chain attacks, maintainers do **not** check out, execute, or directly merge untrusted external pull request branches. Every accepted change goes through our internal test suite, evaluations, safety checks, routing checks, and manifest-verified release pipeline.
- **Internal rebuild with full credit:** When an external pull request or issue surfaces a valid fix or improvement, maintainers re-implement it internally, verify it end to end, credit the contributor unless they prefer not to be credited (a `Co-authored-by:` trailer when a public or GitHub noreply email is available, plus their handle and link in the internal PR and release notes), and close the external PR cleanly with a link to the verified fix.
- **No external PR merge SLA:** Because outside pull requests are read as reference specs rather than merged directly, we do not maintain a merge timeline for external branches. Clear, well-scoped issues and small reference diffs still get the fastest turnaround.
- **Narrow exceptions:** Repository CI workflows skip external fork pull requests, so external fork changes—including typo and documentation fixes—are always applied on an internal branch that runs full review and CI before merging. Direct merges happen only on branches inside this repository opened by explicitly trusted maintainers after full review and CI. Code changes and skill files (`SKILL.md` and helper scripts) are always rebuilt internally.

## How to get the fastest turnaround

1. **Report a bug** by opening an issue with:
   - The exact command you ran and the error or output you saw.
   - Expected vs. actual behavior.
   - A minimal reproduction or failing test case.
   - Your OS, harness (`claude-code` or `codex`), and `gskills` version.
2. **Report a wrong or missing skill match** using the [Wrong skill issue form](https://github.com/garrytan/gskills/issues/new?template=wrong-skill.yml) with an invented example (never paste real messages, notes, or resolver output).
3. **Propose an improvement to an existing skill** by running `gskills reconcile status` and `gskills propose <slug> --summary "..."` (zero network calls, offline privacy firewall, prefilled [Skill proposal issue form](https://github.com/garrytan/gskills/issues/new?template=skill-proposal.yml); see [docs/proposing.md](docs/proposing.md)).
4. **Propose a new skill or design change** by opening an issue that explains the job it should do, its inputs and outputs, and its safety boundaries.
5. **Open a reference pull request** when a small diff is the clearest way to show a fix or spec. Include the root cause, expected vs. actual behavior, and a minimal reproduction or test case so maintainers can verify and rebuild it quickly.

## Privacy and security

- **Issues and pull requests are public.** Remove personal paths, names, real conversations, and anything private before posting, and never paste an API key, token, or password.
- **Report security problems privately** as [SECURITY.md](SECURITY.md) explains—never open a public issue or pull request for a security vulnerability.
