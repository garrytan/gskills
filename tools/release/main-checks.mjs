#!/usr/bin/env bun
// Decides from a commit's CI check runs whether a release may be cut from it.
//
//   gh api "repos/garrytan/gskills/commits/<sha>/check-runs?per_page=100" --paginate --jq '.check_runs[]' | bun tools/release/main-checks.mjs <sha>
//
// Every CI job is listed here once, as safety or information. A red or unlisted job blocks unless it is information.
// A conditional job that didn't run on the commit is judged by its newest earlier run: red blocks, and so does a file
// the job looks at (the paths in its workflow on origin/main) that changed since. Green and unchanged is carried over.
// The complete install tests with the oldest GBrain are never carried over: they must have passed on this very commit.
// Exits 0 when the release may go on, 1 when something blocks, and 75 when a safety job is unfinished or hasn't started.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Must be present and green. All of them run on every push to main.
export const REQUIRED = [
  "checks (GBrain floor)",
  "checks (GBrain stable)",
  /^core \(Node 22, Bun [\d.]+\)$/,
  /^core \(Node 24, Bun [\d.]+\)$/,
  /^GBrain floor \(v[\d.]+\)$/,
  "GBrain stable",
  "archived bench results are unchanged",
  /^hermes wire proof \(pinned .+\)$/,
  "plan install tests",
  "install tests",
  "skill tests",
];

const SHARDS = /^install tests \(GBrain (?!newest,).+, shard .+\)$/;
const FLOOR = "release needs a stable GBrain floor";
// Every install test with the oldest GBrain. A change runs fewer of them, in jobs of another name.
const COMPLETE_FLOOR = /^install tests \(GBrain floor, shard (\d+)\/(\d+)\)$/;
const PARTS = /^(custody dry run|gskills on Windows) \(.+\)$/;
// Never looked up: install.yml's plan finds the earlier pass itself, the floor job runs on version tags only, and
// "custody dry run on Docker" and "gskills on Windows" pass only when each of their parts did.
export const ELSEWHERE = [SHARDS, FLOOR, PARTS];

// Run only when their files change. When present they must be green; when absent, their last run counts.
export const CONDITIONAL = [
  SHARDS,
  FLOOR,
  "shared helper tests",
  "safety gate tests",
  "brain-backup real-restic drill",
  "practice-job input tests",
  "custody tests",
  "custody dry run on Docker",
  PARTS,
  "eval runner wrapper tests",
  "research tooling tests",
  "eval harness tests",
  "critical-violation release gate",
  "gskills on Windows",
  "usage counts tests",
];

export const INFORMATION = [
  /\(advisory\)$/,
  "checks (GBrain newest)",
  /^install tests \(GBrain newest, shard .+\)$/,
  "baseline telemetry (1k cases + 100/1k/10k scale)",
  "monthly research freshness audit",
  "Dependabot",
];

// This workflow's own jobs, which are still running while they read the list. The
// last two are its publish jobs up to v1.1.4: repairing one of those reads them.
export const OWN = ["verify candidate release", "publish release", "publish payload-only release", "publish runtime-changing release (approval gated)"];

const matches = (rule, name) => (typeof rule === "string" ? rule === name : rule.test(name));
const label = (rule) => (typeof rule === "string" ? rule : rule.source);

export function groupOf(name) {
  for (const [group, rules] of Object.entries({ own: OWN, required: REQUIRED, conditional: CONDITIONAL, information: INFORMATION })) {
    if (rules.some((r) => matches(r, name))) return group;
  }
  return "unlisted";
}

export function judge(runs) {
  const latest = new Map();
  const ran = (r) => r?.name && !(r.conclusion === "skipped" && groupOf(r.name) === "conditional");
  for (const r of runs) if (ran(r) && (!latest.has(r.name) || Number(r.id) > Number(latest.get(r.name).id))) latest.set(r.name, r);
  const blocking = [], waiting = [], warnings = [];
  let checked = 0;
  for (const [name, r] of latest) {
    const group = groupOf(name);
    if (group === "own") continue;
    if (r.conclusion !== "skipped") checked++;
    const state = `${name}: ${r.status}/${r.conclusion}`;
    const green = r.status === "completed" && (r.conclusion === "success" || (group !== "required" && ["neutral", "skipped"].includes(r.conclusion)));
    if (group === "unlisted") blocking.push(`${state} (not listed in tools/release/main-checks.mjs as safety or information)`);
    else if (!green) (group === "information" ? warnings : r.status === "completed" ? blocking : waiting).push(state);
  }
  const absent = (rules) => rules.filter((rule) => ![...latest.keys()].some((name) => matches(rule, name)));
  for (const rule of absent(REQUIRED)) waiting.push(`${label(rule)}: not started`);
  const floor = [...latest].filter(([, r]) => r.conclusion === "success").map(([name]) => COMPLETE_FLOOR.exec(name)).filter(Boolean);
  const complete = floor.length > 0 && floor.every((m) => m[2] === floor[0][2]) && floor.length === Number(floor[0][2]);
  return { blocking, waiting, warnings, checked, absent: [...absent(CONDITIONAL), ...(complete ? [] : [COMPLETE_FLOOR])] };
}

// The workflow a job is in, the paths that start it, and whether it can be started by hand. files maps names to YAML text.
export function workflowOf(job, files) {
  for (const [file, text] of Object.entries(files)) {
    const { on, jobs } = Bun.YAML.parse(text);
    if (!Object.entries(jobs).some(([id, j]) => (j.name ?? id) === job)) continue;
    const paths = [...new Set([...(on.push?.paths ?? []), ...(on.pull_request?.paths ?? [])])];
    if (!paths.length) throw new Error(`${file} names no paths for "${job}"`);
    return { file, paths, byHand: "workflow_dispatch" in on };
  }
  throw new Error(`no workflow has the job "${job}"`);
}

// What an absent job's earlier runs say about this commit. runs is newest first; changed(sha) lists the watched files
// that differ between that commit and this one, or null when it can't tell. A pull request's run counts only when
// nothing differs: that is how a job that never runs on main, like the Windows one, covers the merge of what it tested.
export function lookBack(job, runs, { jobsOf, changed }) {
  for (const run of runs) {
    const onMain = run.event !== "pull_request";
    if (!onMain && changed(run.head_sha)?.length !== 0) continue;
    const found = jobsOf(run.id).find((j) => j.name === job);
    if (onMain && (found ? found.status : run.status) !== "completed") return { state: "waiting", run };
    if (!["success", "failure", "timed_out"].includes(found?.conclusion)) continue;
    if (found.conclusion !== "success") return { state: "red", run, conclusion: found.conclusion };
    const since = changed(run.head_sha);
    return since.length ? { state: "changed", run, since } : { state: "carried", run };
  }
  return { state: "never" };
}

const exec = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const lines = (text) => text.split("\n").filter(Boolean);
const succeeds = (cmd, ...args) => { try { exec(cmd, ...args); return true; } catch { return false; } };

function lookUp(absent, sha, repo, installTestsPassed) {
  const out = { blocking: [], waiting: [], warnings: [], carried: [], later: [], missing: 0 };
  const files = Object.fromEntries(lines(exec("git", "ls-tree", "--name-only", "origin/main", ".github/workflows/")).map((f) => [f.split("/").pop(), exec("git", "show", `origin/main:${f}`)]));
  const until = new Date(exec("git", "show", "-s", "--format=%cI", sha).trim()).toISOString().slice(0, 19) + "Z";
  const ref = lines(exec("git", "tag", "--points-at", sha, "--list", "v*"))[0] ?? "main";
  const cache = new Map();
  const get = (path, jq) => cache.get(path) ?? cache.set(path, lines(exec("gh", "api", path, "--jq", jq)).map((l) => JSON.parse(l))).get(path);
  const jobsOf = (id) => get(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`, ".jobs[] | {name, status, conclusion}");
  const ancestors = new Set(lines(exec("git", "rev-list", sha)));
  const has = (commit) => succeeds("git", "cat-file", "-e", `${commit}^{commit}`);
  for (const job of absent) {
    if (job === SHARDS && !installTestsPassed) { out.missing++; out.warnings.push("install tests by shard: didn't run on this commit"); continue; }
    if (job === SHARDS) { out.carried.push("install tests by shard: this commit's install plan found an earlier pass of the same files"); continue; }
    if (job === COMPLETE_FLOOR) {
      // Commits from before a change left tests out ran all of them.
      if (!succeeds("git", "cat-file", "-e", `${sha}:tools/ci/floor-leaves-out.json`)) continue;
      out.missing++;
      out.blocking.push(`install tests with the oldest GBrain: the complete set hasn't passed on this commit. Start it: gh workflow run install.yml --repo ${repo} --ref ${ref}`);
      continue;
    }
    if (job === PARTS) continue;
    if (job === FLOOR) { out.later.push(`${FLOOR}: runs on the version tag, and this release run checks the same before it tags`); continue; }
    const { file, paths, byHand } = workflowOf(job, files);
    const list = (filter) => get(`repos/${repo}/actions/workflows/${file}/runs?${filter}&created=<=${until}&per_page=100`, ".workflow_runs[] | {id, event, status, head_sha, created_at, repo: .head_repository.full_name}").filter((r) => r.repo === repo);
    const changed = (from) => (has(from) ? lines(exec("git", "diff", "--name-only", "--no-renames", from, sha, "--", ...paths.map((p) => `:(top,glob)${p}`))) : null);
    const onMain = list("branch=main").filter((r) => r.event !== "pull_request" && ancestors.has(r.head_sha));
    let result = lookBack(job, onMain, { jobsOf, changed });
    if (!["carried", "waiting"].includes(result.state)) {
      const pulls = list("event=pull_request").filter((r) => !result.run || r.created_at > result.run.created_at);
      const unknown = [...new Set(pulls.map((r) => r.head_sha))].filter((c) => !has(c));
      if (unknown.length && !succeeds("git", "fetch", "-q", "--no-tags", "origin", ...unknown)) for (const c of unknown) succeeds("git", "fetch", "-q", "--no-tags", "origin", c);
      const tested = lookBack(job, pulls, { jobsOf, changed });
      if (tested.state !== "never") result = tested;
    }
    const { state, run, conclusion, since } = result;
    const start = byHand ? `Start it: gh workflow run ${file} --repo ${repo} --ref ${ref}` : `${file} can't be started by hand`;
    const when = run && `${run.head_sha.slice(0, 7)} (${run.event === "pull_request" ? "pull request with the same files" : "main"}, ${run.created_at.slice(0, 16).replace("T", " ")} UTC)`;
    if (state === "carried") out.carried.push(`${job}: passed on ${when}, no file it looks at changed since`);
    else if (state === "waiting") out.waiting.push(`${job}: still running on ${when}`);
    else {
      out.missing++;
      if (state === "never") out.warnings.push(`${job}: no earlier finished run on main. ${start}`);
      else if (state === "red") out.blocking.push(`${job}: didn't run on this commit, and its last run was ${conclusion}: ${when}. ${start}`);
      else out.blocking.push(`${job}: not started. ${since.length} file(s) it looks at changed since it passed on ${when}: ${since.slice(0, 3).join(", ")}${since.length > 3 ? ", ..." : ""}. ${start}`);
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const sha = process.argv[2];
  const wait = (what) => { console.log(`Waiting for CI checks on ${sha}: ${what}`); process.exit(75); };
  const here = judge(lines(readFileSync(0, "utf8")).map((l) => JSON.parse(l)));
  if (!here.blocking.length && here.waiting.length) wait(here.waiting.join(", "));
  let before;
  try {
    before = lookUp(here.absent, sha, process.env.REPO || "garrytan/gskills", !here.blocking.some((b) => /^(plan )?install tests:/.test(b)));
  } catch (e) {
    const why = `couldn't look up the checks that didn't run on this commit (${String(e.stderr || e.message).trim()})`;
    if (!here.blocking.length) wait(why);
    before = { blocking: [], waiting: [], warnings: [why], carried: [], later: [], missing: here.absent.length };
  }
  const blocking = [...here.blocking, ...before.blocking], warnings = [...here.warnings, ...before.warnings];
  if (!blocking.length && before.waiting.length) wait(before.waiting.join(", "));
  for (const c of before.carried) console.log(`Carried over: ${c}`);
  for (const l of before.later) console.log(`Still to come: ${l}`);
  for (const w of warnings) console.log(`::warning::Reported, does not stop the release: ${w}`);
  for (const b of blocking) console.log(`::error::Commit ${sha}: ${b}`);
  console.log(`${sha}: ${here.checked} check(s) ran on this commit, ${before.carried.length} carried over from an earlier run, ${before.later.length} still to come, ${before.missing + before.waiting.length} missing. ${blocking.length} blocking, ${warnings.length} reported.`);
  process.exit(blocking.length ? 1 : 0);
}
