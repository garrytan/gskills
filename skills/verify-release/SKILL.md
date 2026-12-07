---
name: verify-release
version: 1.0.0
description: |
  Prove that a deploy is really live: the build that is running is the one
  you meant to ship, and the changed behaviour works there. Compares the
  intended commit, version or image with the one the live service reports,
  probes the changed path through its real entry point, reads fresh logs,
  and ends with one verdict: VERIFIED, FAILED or INCOMPLETE. Not for executing
  deployments or checking general background-job/server health.
triggers:
  - "verify the deploy"
  - "is the deploy live yet"
  - "did the deploy work"
  - "is the new version running"
  - "check the release is serving"
  - "prove the fix is in production"
tools:
  - exec
  - read
mutating: false
proactive: on-request
---

# Verify release

**Prerequisites:** Standalone (no GBrain required; uses `curl`, `git`, `jq`,
and whichever platform CLI applies—optional `gh` for PR SHA mapping; browser
probes need a browser tool).

"Pushed and restarted" is not verified, and neither is a green CI job or a
"deploy succeeded" label. A release is verified when the running service
names the build you meant to ship and the thing you changed works through
its real entry point, in the environment you meant.

This skill checks; it doesn't deploy. Rolling back, flipping a flag,
changing credentials, restarting a service, writing to production data,
sending anything to a real customer or spending money all need the user's
yes first.

The method comes from the verify-release skill in
[Parcha-ai/parcha-skills](https://github.com/Parcha-ai/parcha-skills) (MIT
licence, Parcha Labs), with some of its wording; its licence is in gskills'
THIRD_PARTY_NOTICES.md.

## Steps

1. **Pin down the target.** Which environment (production, staging, a
   preview URL), which service, which change, and what should now be
   different. Take these from the conversation and the repo; ask only for
   a choice you can't work out.
2. **Name the intended build.** An identity that can't move: the commit
   sha, the package version, the image digest, the build id. A merge commit
   is not the same sha as the PR's last commit, so map one to the other
   instead of assuming (for example `gh pr view <pr> --json mergeCommit,headRefOid`
   or `git rev-list --parents -n 1 <merge-sha>`).
3. **Read the running build from the live thing.** Best is the serving
   path itself: a version endpoint or build header read via `GET` through the
   live address users hit (e.g. `curl -sSD - -o /dev/null https://<host>/healthz | grep -iE '^(http/|x-build|x-version|x-commit)'`
   or `curl -sf https://<host>/version | jq '{version,commit,build}'` so only
   build metadata enters the transcript; a single response behind a load
   balancer proves one replica unless paired with fleet checks). Next best is
   what each serving instance was started from:
   - Kubernetes: check rollout status (`kubectl --context <ctx> -n <namespace> rollout status deploy/<name>`) and inspect all pods + container readiness (do not filter only `Running`, which hides stuck rollout pods): `kubectl --context <ctx> -n <namespace> get pods -l <selector> -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.phase}{"\t"}{range .status.containerStatuses[*]}{.name}=ready:{.ready}({.imageID}){" "}{end}{"\n"}{end}'`
   - Fly.io: `fly machines list --app <app>`
   - Vercel: `vercel inspect <production-domain>` (then map the returned deployment URL/ID to its Git commit SHA in the deployment metadata)
   - Or a startup log line from this boot. A release history or deployment
   spec only says what *should* be running; during a rollout old instances
   still serve.

   If nothing you trust names the build on every serving instance, the verdict
   is **INCOMPLETE** (unless the user explicitly scoped verification to a
   public-edge check, in which case label the verdict as edge-scoped).
4. **Check it is ready.** Health and readiness, plus config, routing,
   migrations, and queue targets when cluster/platform access is available.
   Without cluster access, mark internal checks `NOT RUN (no cluster access)`
   and follow the edge-scoped rule from step 3.
   Filter any config or log command with `jq`/`grep` *before* printing to
   stdout so raw secrets, headers, or customer payloads never enter the
   transcript.
5. **Probe the change.** Run the smallest real request through the real
   entry point: the API call, the CLI command, the page in a browser. Prefer
   a read-only probe. Any mutating probe — including a write to a test account
   or sandbox tenant (which can still trigger downstream webhooks/emails),
   production data writes, outbound notifications, or paid calls — requires
   explicit user approval first with the exact request, isolation check, and
   clean-up step named up front. For background work, wait for the end state
   or side effect; a 200 on "queued" proves nothing. Before retrying an
   errored write, check whether the first one already went through.
6. **Read fresh signals.** Logs and error reports from this environment,
   bounded to after the rollout began and scrubbed before stdout so tokens,
   cookies, and PII never enter the transcript (pass `--tail=-1 --prefix` with
   Kubernetes label selectors so kubectl does not cap output at 10 lines/pod):
   - Kubernetes: `kubectl --context <ctx> -n <ns> logs -l <selector> --since=15m --tail=-1 --prefix | grep -iE 'error|warn|boot|started' | sed -E 's/(Bearer |token=|cookie:|password=|secret=)[^[:space:];"]+/[REDACTED]/gi' | tail -n 30`
   - Fly.io: `fly logs --app <app> --no-tail | grep -iE 'error|warn|boot|started' | sed -E 's/(Bearer |token=|cookie:|password=|secret=)[^[:space:];"]+/[REDACTED]/gi' | tail -n 30`
   Old events, another environment's traffic, or no traffic at all don't show success.
7. **Clean up** anything the probe created, as agreed in step 5, and
   confirm it's gone.

While a rollout is still in progress, wait in bounded steps sized to how
long it normally takes, and run the other checks meanwhile. Stop retrying
the same thing once the evidence shows a failure, missing access or a
spent limit, and say what would let you resume.

Say you are "monitoring" only when something real is watching: a scheduled
job, a running watcher, a check someone will read. Otherwise leave a note of
where you stopped and what restarts the check.

## Report

Lead with one verdict:

- **VERIFIED**: every required check passed and clean-up is confirmed.
- **FAILED**: a required check failed. Say whether the rollout, the
  application or the probe itself failed.
- **INCOMPLETE**: required proof is missing, including when the running
  build can't be named.

```
VERIFIED | FAILED | INCOMPLETE: <environment>, <service>, <what was tested>
Intended: <sha / version / digest>   Running: <sha / version / digest> (from: <endpoint, record or log>)
Observed: <time or window>
Checks: <name> PASS | FAIL | BLOCKED | NOT RUN: <where the evidence is>
Clean-up: <done | none needed | pending>
Gaps / next step: <the exact next step, or what would let you resume>
```

Name both builds whenever they differ. Never combine results from two
environments or two builds into one verdict. When you come back to it later,
read the running build again before you give the verdict. Keep tokens,
cookies and private payloads out of the report.
