#!/usr/bin/env node
// Decides what the install workflow runs. A pull request's shards start together
// with the plan, so that nothing waits, and each asks for its own GBrain version
// with --for floor, --for stable or --for none. Every other event's shards start
// once the plan is made.
//
// Pull requests: a change limited to human-facing docs or isolated non-installer
// subsystems runs nothing; a change to the installer, its manifest, its checks
// or this workflow runs floor and stable GBrain; any other change (including
// skills) runs stable. Advisory GBrain newest (master) never runs on pull
// requests or per-push bursts — it runs on the daily schedule and manual runs,
// while check.yml and coverage.yml still test newest on pull requests.
// Push to main: runs floor and stable, unless an earlier install run already
// passed floor and stable on this exact tree with today's floor and stable
// GBrain commits, or only docs/non-installer files changed since the previous
// main commit whose tree already passed with today's floor and stable GBrain
// commits. Any doubt in that lookup runs floor and stable.
// Scheduled runs: advisory-only mode — runs advisory GBrain newest (master)
// without re-running required floor and stable shards or writing pass markers.
// Manual runs: every GBrain version (floor, stable and advisory newest), always.
//
// GBrain's tags and branches are resolved to commits here, and the caches are
// keyed by commit. Newest is
// advisory and emitted into its own matrix/job outside the required result
// gate: when its branch can't be resolved its job is skipped, and floor and
// stable still run.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pickCommit } from "../check/rules/action-pins.mjs";
import { filesFor } from "./install-files.mjs";
import { parts, readTimes, share } from "./run-tests.mjs";

export const WORKFLOW = ".github/workflows/install.yml";
// Machines for each GBrain version, and for the tests that never use GBrain.
export const SHARDS = 14;
export const SHARDS_WITHOUT_GBRAIN = 4;
export const MAX_PARENT_HOPS = 10;
export const LOOKUP_TIMEOUT_MS = 30_000;
export const MARKER = "install-passed-";
export const ALL_GBRAIN = ["floor", "stable", "newest"];
export const ADVISORY = new Set(["newest"]);
export const REQUIRED_GBRAIN = ALL_GBRAIN.filter((g) => !ADVISORY.has(g));
export const ADVISORY_GBRAIN = ALL_GBRAIN.filter((g) => ADVISORY.has(g));
export const GBRAIN_REMOTE = "https://github.com/garrytan/gbrain.git";

// Human-facing documentation: these top-level files, and Markdown or images
// under docs/. Markdown that agents load, prompts, preregistrations and pinned
// results are code, even inside docs/.
export const DOCS = ["README.md", "CHANGELOG.md", "LICENSE", "CONTRIBUTING.md", "SECURITY.md"];
const DOCS_DIR = /^docs\/.+\.(md|png|jpe?g|gif|svg|webp)$/i;
const NOT_DOCS = /(^|\/)(AGENTS|CLAUDE|GEMINI|CREW|SKILL)\.md$|prereg|prompt|(^|\/)results?\//i;
export const isDoc = (f) => (DOCS.includes(f) || DOCS_DIR.test(f)) && !NOT_DOCS.test(f);

// Isolated subsystems with their own workflows that neither lib/install/,
// tools/check/ nor test/install/ read. They are still code (isDoc stays false),
// while install.yml skips its installer matrix and reports a green result check.
export const NON_INSTALL = [
  "THIRD_PARTY_NOTICES.md",
  "bench/**", "test/bench/**",
  "tools/cases/**", "test/cases/**",
  "test/coverage/**",
  "tools/custody/**", "test/custody/**", "test/custody-docker/**",
  "runner/**", "test/runner/**",
  "tools/safety-gate/**", "test/gate/**",
  "tools/harness-proof/**", "test/harness-proof/**",
  "test/lib/**", "test/check/**", "test/guard/**", "test/gbrain/**", "test/standalone/**",
  "tools/jobs/**",
];
const OTHER_WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;

// What the installer reads, its manifest, the checks and release tooling, the
// install tests and this workflow with its helpers.
export const INSTALL = [
  "install.mjs", "gskills.json", "sets.json", "brain-modes.json", "levels.json", "guard.json", "package.json", "package-lock.json",
  "bin/**", "lib/**", "hooks/**", "config/**",
  "test/install/**", "test/ci/**",
  "tools/release/**", "tools/check/**", "tools/ci/**", "tools/guard/**",
  WORKFLOW,
];

const matches = (file, pattern) => (pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : file === pattern);
const any = (file, patterns) => patterns.some((p) => matches(file, p));
export const isInstallSkip = (f) => isDoc(f) || any(f, NON_INSTALL) || (OTHER_WORKFLOW.test(f) && f !== WORKFLOW);

// "skip", "stable" or "full" for a pull request's changed files. An empty or
// unknown list runs everything.
export function scope(changed) {
  if (!Array.isArray(changed) || changed.length === 0) return "full";
  if (changed.some((f) => any(f, INSTALL))) return "full";
  if (changed.every(isInstallSkip)) return "skip";
  return "stable";
}

function matrixEntries(versions, gbrain, floor, shards) {
  const include = [];
  for (const g of versions) for (let shard = 1; shard <= shards; shard++) include.push({ gbrain: g, shard, shards, ref: gbrain[g]?.ref ?? "", commit: gbrain[g]?.commit ?? "", floor });
  return { include };
}

// gbrain maps each version to { ref, commit }; floor is the floor version.
// Emits required versions only (floor and stable), then the tests that never use
// GBrain, or nothing for advisory-only.
export function matrix(kind, gbrain = {}, floor = "", shards = SHARDS) {
  if (kind === "advisory-only") return { include: [] };
  const versions = kind === "stable" ? ["stable"] : REQUIRED_GBRAIN;
  return { include: [...matrixEntries(versions, gbrain, floor, shards).include, ...matrixEntries(["none"], {}, floor, SHARDS_WITHOUT_GBRAIN).include] };
}

// Emits advisory GBrain versions (newest) for the isolated install-advisory
// job. Empty when scope is neither full nor advisory-only, or when newest has
// no resolved commit.
export function advisoryMatrix(kind, gbrain = {}, floor = "", shards = SHARDS) {
  if (kind !== "full" && kind !== "advisory-only") return { include: [] };
  const versions = ADVISORY_GBRAIN.filter((g) => gbrain[g] != null);
  return matrixEntries(versions, gbrain, floor, shards);
}

// The floor version gskills.json names (the fixture copy until it is on main).
export function floorVersion(root) {
  const manifest = fs.existsSync(path.join(root, "gskills.json")) ? path.join(root, "gskills.json") : path.join(root, "test", "install", "fixtures", "gskills.json");
  const g = JSON.parse(fs.readFileSync(manifest, "utf8")).requires.gbrain;
  const m = String(g.version ?? g).match(/\d+(\.\d+)+/);
  if (!m) throw new Error(manifest + " names no GBrain floor version");
  return m[0];
}

// The commit each GBrain version's tag or branch names right now, trying each
// lookup twice. lsRemote(ref) returns git ls-remote output for that ref, or
// throws. Floor and stable must resolve when includeRequired is true; newest
// throws when requireAdvisory is true (scheduled advisory-only runs), else is
// null when it doesn't resolve or when includeAdvisory is false.
export function resolveGbrain(floor, lsRemote, { includeRequired = true, includeAdvisory = true, requireAdvisory = false } = {}) {
  const refs = { floor: "v" + floor, stable: "stable", newest: "master" };
  const out = {};
  for (const [g, ref] of Object.entries(refs)) {
    const isAdvisory = ADVISORY.has(g);
    if ((isAdvisory && !includeAdvisory) || (!isAdvisory && !includeRequired)) {
      out[g] = null;
      continue;
    }
    let commit = null;
    for (let attempt = 0; attempt < 2 && !commit; attempt++) {
      try { commit = pickCommit(lsRemote(ref), ref); } catch {}
    }
    if (commit) out[g] = { ref, commit };
    else if (isAdvisory && !requireAdvisory) out[g] = null;
    else throw new Error("GBrain's " + ref + " names no commit");
  }
  return out;
}

export const markerName = (tree, floorCommit, stableCommit) => MARKER + tree + "-" + floorCommit + "-" + stableCommit;

const EVENTS = new Set(["pull_request", "push", "workflow_dispatch"]);
const JOB = /^install tests \(GBrain (floor|stable|newest|none), shard (\d+)\/(\d+)\)$/;

// True when the jobs of one run include every floor and every stable shard, and
// every shard without GBrain if the run had any, each finished with success.
// Runs before those had shards of their own tested the same files with stable.
export function fullMatrixPassed(jobs) {
  const seen = {};
  for (const job of jobs) {
    const m = JOB.exec(job.name ?? "");
    if (!m || m[1] === "newest") continue;
    const of = Number(m[3]);
    const group = (seen[m[1]] ??= { of, passed: new Set() });
    if (group.of !== of) return false;
    if (job.status === "completed" && job.conclusion === "success") group.passed.add(Number(m[2]));
    else return false;
  }
  if (!seen.floor || seen.floor.of !== seen.stable?.of) return false;
  return Object.values(seen).every((g) => Array.from({ length: g.of }, (_, i) => g.passed.has(i + 1)).every(Boolean));
}

const SHA = /^[0-9a-f]{40}$/;

// The id of an earlier install run in this repository (never a fork) that
// passed floor and stable on this exact tree with these floor and stable GBrain
// commits, or null with the reason. The marker's name is only a hint, since a
// run's own workflow chose it: the run's head commit must have this tree, and a
// pull request run, which tests its head merged with its base, must target this
// branch and already have held it (before, the branch's previous commit, is an
// ancestor of its head), so that merge is its head's tree. GitHub drops merged
// PRs from run.pull_requests, so an empty list falls back to the commit's
// merged pull requests. get(path) returns parsed JSON from the GitHub API and
// throws on any error.
export async function findPassedRun({ get, repo, repoId, tree, floor, stable, before, branch }) {
  if (![tree, floor, stable].every((s) => SHA.test(s ?? ""))) return { run: null, reason: "no tree or GBrain commits to look up" };
  const name = markerName(tree, floor, stable);
  const { artifacts = [] } = await get("/repos/" + repo + "/actions/artifacts?per_page=30&name=" + name);
  const candidates = artifacts.filter((a) => a.name === name && !a.expired && a.workflow_run?.id);
  for (const a of candidates.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))) {
    const id = a.workflow_run.id;
    const run = await get("/repos/" + repo + "/actions/runs/" + id);
    if (String(run.path ?? "").split("@")[0] !== WORKFLOW) continue;
    if (!EVENTS.has(run.event)) continue;
    if (String(run.repository?.id) !== String(repoId) || String(run.head_repository?.id) !== String(repoId)) continue;
    if (run.head_commit?.tree_id !== tree || !SHA.test(run.head_sha ?? "")) continue;
    if (run.event === "pull_request") {
      if (!SHA.test(before ?? "") || !branch) continue;
      const prs = run.pull_requests ?? [];
      let matched = prs.some((pr) => pr.base?.ref === branch && pr.head?.sha === run.head_sha);
      if (!matched && prs.length === 0) {
        const commitPrs = await get("/repos/" + repo + "/commits/" + run.head_sha + "/pulls?per_page=100");
        const list = Array.isArray(commitPrs) ? commitPrs : [];
        const headPrs = list.filter((pr) => pr.head?.sha === run.head_sha);
        matched = list.length < 100
          && headPrs.length > 0
          && headPrs.every((pr) => pr.base?.ref === branch)
          && headPrs.some(
            (pr) => Boolean(pr.merged_at)
              && (!run.head_branch || pr.head?.ref === run.head_branch)
              && (pr.head?.repo?.id == null || String(pr.head.repo.id) === String(repoId)),
          );
      }
      if (!matched) continue;
      const { status } = await get("/repos/" + repo + "/compare/" + before + "..." + run.head_sha);
      if (status !== "ahead" && status !== "identical") continue;
    }
    const { jobs = [] } = await get("/repos/" + repo + "/actions/runs/" + id + "/attempts/" + run.run_attempt + "/jobs?per_page=100");
    if (fullMatrixPassed(jobs)) return { run: id, reason: "run " + id + " passed floor and stable on tree " + tree + " with GBrain floor " + floor + " and stable " + stable };
  }
  return { run: null, reason: "no earlier install run passed floor and stable on tree " + tree + " with GBrain floor " + floor + " and stable " + stable };
}

const NOTES = {
  skip: "only docs or non-installer files changed, so the install tests are skipped",
  stable: "no installer, manifest, check or workflow file changed, so only stable GBrain runs",
  full: "installer, manifest, check or workflow files changed, so floor and stable GBrain run",
};

// The workflow's outputs for one event. changed is the pull request's file list
// (null when it could not be read); found is findPassedRun's answer, or
// { error } when the lookup failed. Anything unknown runs every version.
export function decide({ event, tree = "", changed = null, found = null, gbrain = {}, floor = "" }) {
  let kind = "full";
  let note = event + ": every GBrain version";
  let reused = null;
  let wantAdvisory = event !== "pull_request" && event !== "push";
  if (event === "pull_request") {
    if (changed) {
      kind = scope(changed);
      note = NOTES[kind];
    } else note = "could not list the changed files, so floor and stable GBrain run";
  } else if (event === "push") {
    if (found?.run) {
      kind = "skip";
      reused = String(found.run);
      note = found.reason + ", so this push reuses it";
    } else if (found?.reason) note = found.reason + ", so floor and stable GBrain run";
    else note = "could not check earlier runs (" + (found?.error ?? "no answer") + "), so floor and stable GBrain run";
  } else if (event === "schedule") {
    kind = "advisory-only";
    wantAdvisory = true;
    note = gbrain.newest
      ? "scheduled run: advisory GBrain newest only (floor and stable run on pull requests and pushes to main)"
      : "scheduled run: advisory GBrain newest could not be resolved, so no shards run";
  }
  const runRequired = kind !== "skip" && kind !== "advisory-only";
  const req = matrix(kind === "skip" ? "full" : kind, gbrain, floor);
  const adv = wantAdvisory ? advisoryMatrix(kind === "advisory-only" ? "advisory-only" : "full", gbrain, floor) : { include: [] };
  const out = {
    tree,
    scope: kind,
    run: String(runRequired),
    run_advisory: String(adv.include.length > 0),
    marker: markerName(tree, gbrain.floor?.commit ?? "", gbrain.stable?.commit ?? ""),
    matrix: JSON.stringify(req),
    advisory_matrix: JSON.stringify(adv),
  };
  if (reused) out.reused_run = reused;
  return { out, note };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });

// What one shard of a pull request does, from decide's outputs.
export function shardOf(out, gbrain) {
  const mine = out.run === "true" ? JSON.parse(out.matrix).include.find((m) => m.gbrain === gbrain) : null;
  return { run: String(Boolean(mine)), ref: mine?.ref ?? "", commit: mine?.commit ?? "", floor: mine?.floor ?? "" };
}

async function main([option, version]) {
  const shard = option === "--for" && [...REQUIRED_GBRAIN, "none"].includes(version) ? version : null;
  if (option && !shard) throw new Error("usage: node tools/ci/install-plan.mjs [--for floor|stable|none]");
  const event = process.env.GITHUB_EVENT_NAME;
  const times = readTimes();
  for (const [group, count] of [["floor", SHARDS], ["stable", SHARDS], ["none", SHARDS_WITHOUT_GBRAIN]]) {
    const shards = share(parts(filesFor(group), times), count);
    console.log("GBrain " + group + ": " + count + " shards, about " + shards.map((s) => Math.round(s.seconds)).join(", ") + "s of tests");
  }
  let tree = "";
  try { tree = git("rev-parse", "HEAD^{tree}").trim(); } catch {}
  let changed = null;
  let found = null;
  if (event === "pull_request") {
    try {
      changed = git("diff", "--name-only", "-z", "--no-renames", "HEAD^1", "HEAD").split("\0").filter(Boolean);
      console.log(changed.length + " changed files");
    } catch {}
  }
  const floor = floorVersion(process.cwd());
  let gbrain = {};
  const includeRequired = event !== "schedule";
  const includeAdvisory = event !== "pull_request" && event !== "push";
  const requireAdvisory = event === "schedule";
  if (!(changed && scope(changed) === "skip")) {
    const remote = process.env.GSKILLS_GBRAIN_REMOTE || GBRAIN_REMOTE;
    gbrain = resolveGbrain(
      floor,
      (ref) => git("ls-remote", remote, "refs/tags/" + ref + "^{}", "refs/tags/" + ref, "refs/heads/" + ref),
      { includeRequired, includeAdvisory, requireAdvisory },
    );
    for (const [g, v] of Object.entries(gbrain)) {
      const isAdvisory = ADVISORY.has(g);
      if ((isAdvisory && !includeAdvisory) || (!isAdvisory && !includeRequired)) continue;
      console.log("GBrain " + g + ": " + (v ? v.ref + " at " + v.commit : "could not be resolved, so its advisory shards are left out"));
    }
  }
  if (event === "push") {
    try {
      let before = null;
      try { before = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).before ?? null; } catch {}
      const api = process.env.GITHUB_API_URL || "https://api.github.com";
      const deadline = Date.now() + LOOKUP_TIMEOUT_MS;
      const get = async (p) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("reuse lookup exceeded " + (LOOKUP_TIMEOUT_MS / 1000) + "s budget");
        const r = await fetch(api + p, { headers: { authorization: "Bearer " + process.env.GITHUB_TOKEN, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(Math.min(15_000, remaining)) });
        if (!r.ok) throw new Error("GitHub API " + r.status + " for " + p);
        return r.json();
      };
      const common = { get, repo: process.env.GITHUB_REPOSITORY, repoId: process.env.GITHUB_REPOSITORY_ID, floor: gbrain.floor.commit, stable: gbrain.stable.commit, branch: process.env.GITHUB_REF_NAME };
      found = await findPassedRun({ ...common, tree, before });
      if (!found?.run && SHA.test(before ?? "")) {
        let firstParent = "";
        try { firstParent = git("rev-parse", "HEAD^1").trim(); } catch {}
        if (firstParent === before) {
          let cur = "HEAD";
          for (let hop = 0; hop < MAX_PARENT_HOPS && Date.now() < deadline; hop++) {
            let prevSha = "";
            try { prevSha = git("rev-parse", cur + "^1").trim(); } catch { break; }
            let stepChanged = null;
            try { stepChanged = git("diff", "--name-only", "-z", "--no-renames", prevSha, cur).split("\0").filter(Boolean); } catch { break; }
            if (!stepChanged || (stepChanged.length > 0 && scope(stepChanged) !== "skip")) break;
            let prevTree = "";
            let prevBefore = null;
            try { prevTree = git("rev-parse", prevSha + "^{tree}").trim(); } catch { break; }
            try { prevBefore = git("rev-parse", prevSha + "^1").trim(); } catch {}
            const prev = await findPassedRun({ ...common, tree: prevTree, before: prevBefore });
            if (prev?.run) {
              found = { run: prev.run, unchangedInstall: true, reason: "only docs or non-installer files changed since " + prevSha.slice(0, 7) + " and " + prev.reason };
              break;
            }
            cur = prevSha;
          }
        }
      }
    } catch (e) {
      found = { error: e.message };
    }
  }
  const { out: whole, note } = decide({ event, tree, changed, found, gbrain, floor });
  const out = shard ? shardOf(whole, shard) : whole;
  console.log(note);
  const lines = Object.entries(out).map(([k, v]) => k + "=" + v).join("\n") + "\n";
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
  if (process.env.GITHUB_STEP_SUMMARY && !shard) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "Install tests: " + note + ".\n");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((e) => {
    console.error("install-plan: " + e.message);
    process.exit(1);
  });
}
