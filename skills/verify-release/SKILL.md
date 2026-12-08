---
name: verify-release
version: 1.0.0
description: |
  Prove that a deploy is really live: the build that is running is the one
  you meant to ship, and the changed behaviour works there. Compares the
  intended commit, version or image with the one the live service reports,
  probes the changed path through its real entry point, reads fresh logs,
  and ends with one verdict: VERIFIED, FAILED or INCOMPLETE.
triggers:
  - "verify the deploy"
  - "is it live yet"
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
   instead of assuming.
3. **Read the running build from the live thing.** Best is the serving
   path itself: a version endpoint or a build id in a response header, read
   through the production address users hit. Next best is what each serving
   instance was started from: the image digest of every running pod or
   machine (`kubectl get pods -o jsonpath=...imageID`, `fly machines
   list`), which domain the production alias points at (`vercel inspect
   <production domain>`), or a startup log line from this boot. A release
   history or a deployment spec only says what should be running; during a
   rollout old instances still serve, so it is a candidate, not proof. If
   nothing you trust names the build on every serving instance, the verdict
   is INCOMPLETE and you say which proof is missing.
4. **Check it is ready.** Health and readiness, the config it actually
   loaded, routing, migrations, queue targets. A process that says "ready"
   hasn't proven it loaded the changed code.
5. **Probe the change.** Run the smallest real request through the real
   entry point: the API call, the CLI command, the page in a browser. Prefer
   a read, or a write to a test account or sandbox tenant that touches no
   real user. A probe that writes production data, sends a webhook, email or
   notification to a real recipient, or costs money needs the user's yes,
   with the exact request and its clean-up named first. For background work,
   wait for the end state or the side effect; a 200 on "queued" proves
   nothing. Before retrying a request that changes data and errored, find
   out whether the first one went through.
6. **Read fresh signals.** Logs and error reports from this environment,
   from after the rollout began. Old events, another environment's traffic
   or no traffic at all don't show success.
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
## Hardening notes

- **Scope & anti-triggers:** Standalone (`curl`, host deploy CLIs such as `kubectl`/`vercel`/`fly` as applicable). Use to prove an already-shipped commit/version is actually live and serving in staging or production; not for triggering deploys, writing PRs (`code-pr`), or checking scheduled cron health (`cron-doctor`).
- **Kubernetes & log safety:** For Kubernetes targets, verify rollout completion and pod readiness across all replicas (`kubectl rollout status`, image digest check) and stream bounded logs (for example `--tail=500 --prefix`), omitting or redacting tokens, cookies, and private payloads before quoting output.
- **Proof bar:** Report the exact target URL/cluster, observed commit SHA or image digest, HTTP/health check status, and any check skipped due to missing access—never claim a release is live from build logs alone.
