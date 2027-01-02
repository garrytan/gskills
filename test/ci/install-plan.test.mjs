import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOOKUP_TIMEOUT_MS, MARKER, MAX_PARENT_HOPS, SHARDS, SHARDS_WITHOUT_GBRAIN, WORKFLOW, advisoryMatrix, decide, findPassedRun, floorVersion, fullMatrixPassed, isDoc, isInstallSkip, markerName, matrix, resolveGbrain, scope } from "../../tools/ci/install-plan.mjs";

setDefaultTimeout(120_000);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "tools", "ci", "install-plan.mjs");
const TREE = "a".repeat(40);
const STABLE = "5".repeat(40);
const FLOOR = "1".repeat(40);
const BEFORE = "6".repeat(40);
const HEAD = "7".repeat(40);
const REPO_ID = 1001;
const GBRAIN = { floor: { ref: "v1.2.3", commit: FLOOR }, stable: { ref: "stable", commit: STABLE }, newest: { ref: "master", commit: "3".repeat(40) } };
const WITHOUT = Array.from({ length: SHARDS_WITHOUT_GBRAIN }, (_, i) => "none" + (i + 1));
const jobs = (shards, overrides = {}, without = SHARDS_WITHOUT_GBRAIN) => {
  const out = [];
  for (const [g, count] of [["floor", shards], ["stable", shards], ["newest", shards], ["none", without]]) for (let k = 1; k <= count; k++) {
    const name = "install tests (GBrain " + g + ", shard " + k + "/" + count + ")";
    out.push({ name, status: "completed", conclusion: "success", ...(overrides[name] ?? {}) });
  }
  return out;
};

describe("which GBrain versions a pull request runs", () => {
  test("human-facing docs alone skip the install tests", () => {
    expect(scope(["README.md"])).toBe("skip");
    expect(scope(["docs/guide.md", "CHANGELOG.md", "LICENSE", "docs/catalog.md", "docs/img/flow.png", "CONTRIBUTING.md", "SECURITY.md"])).toBe("skip");
  });

  test("markdown that agents load, prompts and results are code, not docs, even under docs/", () => {
    for (const f of ["skills/brain-plan/SKILL.md", "AGENTS.md", "CREW.md", "bench/PREREG.md", "bench/results/pinned.json", "cases/x/prompt.md", "cases/phase1-prereg.md", "tools/check/README.md", "skills/a/README.md", "docs/AGENTS.md", "docs/x/CLAUDE.md", "docs/team/SKILL.md", "docs/CREW.md", "docs/prompts/review.md", "docs/PREREG.md", "docs/phase1-prereg.md", "docs/results/pinned.json", "docs/results/summary.md", "docs/prompt.md", "docs/review-prompt.md", "docs/tool.mjs", "docs/data.json"]) {
      expect(isDoc(f)).toBe(false);
    }
    for (const f of ["skills/brain-plan/SKILL.md", "AGENTS.md", "CREW.md", "tools/check/README.md", "skills/a/README.md", "docs/AGENTS.md", "docs/x/CLAUDE.md", "docs/team/SKILL.md", "docs/CREW.md", "docs/prompts/review.md", "docs/PREREG.md", "docs/phase1-prereg.md", "docs/results/pinned.json", "docs/results/summary.md", "docs/prompt.md", "docs/review-prompt.md", "docs/tool.mjs", "docs/data.json"]) {
      expect(scope([f])).not.toBe("skip");
      expect(scope(["README.md", f])).not.toBe("skip");
    }
  });

  test("isolated non-installer subsystems skip install tests while staying non-doc code", () => {
    for (const f of [
      "THIRD_PARTY_NOTICES.md",
      "bench/run.ts", "bench/PREREG.md", "bench/results/pinned.json", "test/bench/prereg.test.ts",
      "tools/cases/build.mjs", "test/cases/build.test.mjs",
      "test/coverage/check.test.ts",
      "tools/custody/run.mjs", "test/custody/run.test.mjs", "test/custody-docker/run.test.mjs",
      "runner/pin.json", "test/runner/fetch.test.mjs",
      "tools/safety-gate/run.mjs", "test/gate/run.test.mjs",
      "tools/harness-proof/run.mjs", "test/harness-proof/proof.test.mjs",
      "test/lib/util.test.mjs", "test/check/catalog.test.mjs", "test/standalone/profile.test.mjs",
      "tools/jobs/list.mjs",
      ".github/workflows/check.yml", ".github/workflows/core.yml",
    ]) {
      expect(isDoc(f)).toBe(false);
      expect(isInstallSkip(f)).toBe(true);
      expect(scope([f])).toBe("skip");
      expect(scope(["README.md", f])).toBe("skip");
      expect(scope([f, "skills/a/SKILL.md"])).toBe("stable");
      expect(scope([f, "lib/install/main.mjs"])).toBe("full");
    }
  });

  test("installer, manifest, check, release and workflow changes run floor and stable", () => {
    for (const f of ["bin/gskills", "lib/install/main.mjs", "lib/install/café.mjs", "test/install/new.test.mjs", "gskills.json", "package.json", "package-lock.json", "tools/release/manifest.mjs", "tools/check/run.mjs", WORKFLOW, "tools/ci/install-shards.mjs", "test/ci/install-plan.test.mjs", "install.mjs", "hooks/gskills-hook.mjs", "levels.json", "sets.json", "config/x.json"]) {
      expect(scope([f])).toBe("full");
      expect(scope(["README.md", "skills/a/SKILL.md", f])).toBe("full");
    }
  });

  test("skills and unlisted paths run stable only", () => {
    for (const f of ["skills/a/SKILL.md", "test/skills/a/a.test.mjs", "cases/a/job.json", "coverage/gbrain-skills.json", "tools/issue-form/rule.mjs", "tools/catalog/build.mjs", "packages/core/src/hooks.ts", "docs.md", "documents/x.md", "README.md.bak"]) expect(scope([f])).toBe("stable");
  });

  test("an empty or unreadable change list runs everything", () => {
    expect(scope([])).toBe("full");
    expect(scope(null)).toBe("full");
  });

  test("required and advisory matrices stay separate, pinned to one GBrain commit each", () => {
    expect(SHARDS).toBe(16);
    const full = matrix("full", GBRAIN, "1.2.3").include;
    expect(full.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
    expect([...new Set(full.map((m) => m.gbrain))]).toEqual(["floor", "stable", "none"]);
    expect(full.some((m) => m.gbrain === "newest")).toBe(false);
    for (const m of full.filter((m) => m.gbrain === "none")) expect(m).toMatchObject({ ref: "", commit: "", shards: SHARDS_WITHOUT_GBRAIN });
    for (const m of full.filter((m) => m.gbrain !== "none")) expect(m).toMatchObject({ ref: GBRAIN[m.gbrain].ref, commit: GBRAIN[m.gbrain].commit, floor: "1.2.3", shards: SHARDS });
    const adv = advisoryMatrix("full", GBRAIN, "1.2.3").include;
    expect(adv.length).toBe(SHARDS);
    expect([...new Set(adv.map((m) => m.gbrain))]).toEqual(["newest"]);
    for (const m of adv) expect(m).toMatchObject({ ref: GBRAIN.newest.ref, commit: GBRAIN.newest.commit, floor: "1.2.3", shards: SHARDS });
    expect(advisoryMatrix("full", { ...GBRAIN, newest: null }, "1.2.3").include).toEqual([]);
    expect(advisoryMatrix("full", {}, "1.2.3").include).toEqual([]);
    expect(advisoryMatrix("advisory-only", GBRAIN, "1.2.3").include).toEqual(adv);
    expect(advisoryMatrix("advisory-only", { ...GBRAIN, newest: null }, "1.2.3").include).toEqual([]);
    expect(advisoryMatrix("advisory-only", {}, "1.2.3").include).toEqual([]);
    expect(advisoryMatrix("stable", GBRAIN, "1.2.3").include).toEqual([]);
    expect(advisoryMatrix("skip", GBRAIN, "1.2.3").include).toEqual([]);
    expect(matrix("advisory-only", GBRAIN, "1.2.3").include).toEqual([]);
    const stable = matrix("stable", GBRAIN).include;
    expect(stable.map((m) => m.gbrain + m.shard)).toEqual([...Array.from({ length: SHARDS }, (_, i) => "stable" + (i + 1)), ...WITHOUT]);
  });
});

describe("pinning GBrain", () => {
  test("each version resolves to the peeled commit of its tag, else the tag, else the branch", () => {
    const asked = [];
    const rows = {
      "v1.2.3": "1".repeat(40) + "\trefs/tags/v1.2.3\n",
      stable: "9".repeat(40) + "\trefs/tags/stable\n" + STABLE + "\trefs/tags/stable^{}\n",
      master: "3".repeat(40) + "\trefs/heads/master\n",
    };
    expect(resolveGbrain("1.2.3", (ref) => { asked.push(ref); return rows[ref]; })).toEqual(GBRAIN);
    expect(asked).toEqual(["v1.2.3", "stable", "master"]);
  });

  test("includeAdvisory: false skips looking up master", () => {
    const asked = [];
    const rows = { "v1.2.3": FLOOR + "\trefs/tags/v1.2.3\n", stable: STABLE + "\trefs/tags/stable\n" };
    expect(resolveGbrain("1.2.3", (ref) => { asked.push(ref); return rows[ref]; }, { includeAdvisory: false })).toEqual({ floor: GBRAIN.floor, stable: GBRAIN.stable, newest: null });
    expect(asked).toEqual(["v1.2.3", "stable"]);
  });

  test("includeRequired: false looks up only master for scheduled advisory-only runs, and requireAdvisory fails closed when master is unresolvable", () => {
    const asked = [];
    const rows = { master: "3".repeat(40) + "\trefs/heads/master\n" };
    expect(resolveGbrain("1.2.3", (ref) => { asked.push(ref); return rows[ref] ?? ""; }, { includeRequired: false, includeAdvisory: true, requireAdvisory: true })).toEqual({ floor: null, stable: null, newest: GBRAIN.newest });
    expect(asked).toEqual(["master"]);
    expect(resolveGbrain("1.2.3", () => "", { includeRequired: false, includeAdvisory: true })).toEqual({ floor: null, stable: null, newest: null });
    expect(() => resolveGbrain("1.2.3", () => "", { includeRequired: false, includeAdvisory: true, requireAdvisory: true })).toThrow("master names no commit");
  });

  test("floor or stable naming no commit stops the plan; newest naming none only leaves newest out", () => {
    expect(() => resolveGbrain("1.2.3", () => "")).toThrow("names no commit");
    const rows = { "v1.2.3": FLOOR + "\trefs/tags/v1.2.3\n", stable: STABLE + "\trefs/tags/stable\n" };
    expect(() => resolveGbrain("1.2.3", (ref) => (ref === "stable" ? "" : rows[ref] ?? ""))).toThrow("stable names no commit");
    expect(resolveGbrain("1.2.3", (ref) => rows[ref] ?? "")).toEqual({ floor: GBRAIN.floor, stable: GBRAIN.stable, newest: null });
    expect(resolveGbrain("1.2.3", (ref) => { if (ref === "master") throw new Error("network"); return rows[ref]; }).newest).toBeNull();
  });

  test("each lookup is tried twice before it counts as failed", () => {
    const calls = {};
    const rows = { "v1.2.3": FLOOR + "\trefs/tags/v1.2.3\n", stable: STABLE + "\trefs/tags/stable\n", master: "3".repeat(40) + "\trefs/heads/master\n" };
    const flaky = (ref) => {
      calls[ref] = (calls[ref] ?? 0) + 1;
      if (calls[ref] === 1) throw new Error("blip");
      return rows[ref];
    };
    expect(resolveGbrain("1.2.3", flaky)).toEqual(GBRAIN);
    expect(calls).toEqual({ "v1.2.3": 2, stable: 2, master: 2 });
  });

  test("the floor version comes from gskills.json", () => {
    expect(floorVersion(REPO_ROOT)).toMatch(/^\d+(\.\d+)+$/);
  });
});

describe("reusing an earlier pass of the same tree on main", () => {
  test("every floor and stable shard must have passed; newest does not count", () => {
    for (const count of [4, 6, 12, 14, SHARDS]) { // pregate-literal: SHARDS=4 older 4-shard, 6-shard, 12-shard and 14-shard runs remain reusable
      expect(fullMatrixPassed(jobs(count))).toBe(true);
      expect(fullMatrixPassed(jobs(count, { ["install tests (GBrain newest, shard 2/" + count + ")"]: { conclusion: "failure" } }))).toBe(true);
      expect(fullMatrixPassed(jobs(count, { ["install tests (GBrain newest, shard 3/" + count + ")"]: { conclusion: "cancelled" } }))).toBe(true);
      expect(fullMatrixPassed(jobs(count, { ["install tests (GBrain newest, shard 1/" + count + ")"]: { status: "in_progress", conclusion: null } }))).toBe(true);
      expect(fullMatrixPassed(jobs(count).filter((j) => !j.name.includes("newest")))).toBe(true);
      expect(fullMatrixPassed(jobs(count, { ["install tests (GBrain floor, shard 3/" + count + ")"]: { conclusion: "failure" } }))).toBe(false);
      expect(fullMatrixPassed(jobs(count, { ["install tests (GBrain stable, shard 1/" + count + ")"]: { conclusion: "skipped" } }))).toBe(false);
      expect(fullMatrixPassed(jobs(count, { ["install tests (GBrain stable, shard " + count + "/" + count + ")"]: { status: "in_progress", conclusion: null } }))).toBe(false);
    }
  });

  test("the tests without GBrain must have passed too, all of them, when the run had shards of their own", () => {
    const name = (k) => "install tests (GBrain none, shard " + k + "/" + SHARDS_WITHOUT_GBRAIN + ")";
    expect(fullMatrixPassed(jobs(SHARDS, {}, 0))).toBe(true); // older runs tested those files with stable
    expect(fullMatrixPassed(jobs(SHARDS, { [name(1)]: { conclusion: "failure" } }))).toBe(false);
    expect(fullMatrixPassed(jobs(SHARDS, { [name(2)]: { status: "in_progress", conclusion: null } }))).toBe(false);
    expect(fullMatrixPassed(jobs(SHARDS).filter((j) => j.name !== name(SHARDS_WITHOUT_GBRAIN)))).toBe(false);
  });

  test("a stable-only run, a missing shard or mixed shard counts never count as a full pass", () => {
    expect(fullMatrixPassed(jobs(SHARDS).filter((j) => !j.name.includes("floor")))).toBe(false);
    expect(fullMatrixPassed(jobs(SHARDS).filter((j) => j.name !== "install tests (GBrain floor, shard 2/" + SHARDS + ")"))).toBe(false);
    expect(fullMatrixPassed([...jobs(SHARDS), { name: "install tests (GBrain floor, shard 1/3)", status: "completed", conclusion: "success" }])).toBe(false);
    expect(fullMatrixPassed([{ name: "install tests (GBrain floor)", status: "completed", conclusion: "success" }])).toBe(false);
    expect(fullMatrixPassed([])).toBe(false);
  });

  const api = ({ artifacts, runs = {}, runJobs = {}, compare = {}, commitPulls = {} }) => {
    const asked = [];
    const get = async (p) => {
      asked.push(p);
      if (p.includes("/actions/artifacts?")) return { artifacts };
      const pm = p.match(/\/commits\/([0-9a-f]+)\/pulls/);
      if (pm) return commitPulls[pm[1]] ?? [];
      const cm = p.match(/\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/);
      if (cm) return { status: compare[cm[1] + "..." + cm[2]] ?? "diverged" };
      const jm = p.match(/\/runs\/(\d+)\/attempts\/(\d+)\/jobs/);
      if (jm) return { jobs: runJobs[jm[1]] ?? [] };
      const rm = p.match(/\/runs\/(\d+)$/);
      if (rm && runs[rm[1]]) return runs[rm[1]];
      throw new Error("404 " + p);
    };
    return { get, asked };
  };
  const NAME = markerName(TREE, FLOOR, STABLE);
  const artifact = (id, extra = {}) => ({ name: NAME, expired: false, created_at: "2026-11-30T00:0" + (id % 10) + ":00Z", workflow_run: { id }, ...extra });
  const run = (extra = {}) => ({ path: WORKFLOW, event: "pull_request", run_attempt: 1, repository: { id: REPO_ID }, head_repository: { id: REPO_ID }, head_sha: HEAD, head_commit: { tree_id: TREE }, pull_requests: [{ number: 5, base: { ref: "main", sha: BEFORE }, head: { ref: "topic", sha: HEAD } }], ...extra });
  const ahead = { [BEFORE + "..." + HEAD]: "ahead" };
  const find = (get, extra = {}) => findPassedRun({ get, repo: "o/r", repoId: REPO_ID, tree: TREE, floor: FLOOR, stable: STABLE, before: BEFORE, branch: "main", ...extra });

  test("a passing pull request run whose head already held main and has this tree is reused", async () => {
    const { get, asked } = api({ artifacts: [artifact(7)], runs: { 7: run() }, runJobs: { 7: jobs(SHARDS) }, compare: ahead });
    expect((await find(get)).run).toBe(7);
    expect(asked[0]).toBe("/repos/o/r/actions/artifacts?per_page=30&name=" + MARKER + TREE + "-" + FLOOR + "-" + STABLE);
    expect(asked).toContain("/repos/o/r/compare/" + BEFORE + "..." + HEAD);
    expect(asked.some((p) => p.includes("/commits/"))).toBe(false);
    const same = api({ artifacts: [artifact(7)], runs: { 7: run() }, runJobs: { 7: jobs(SHARDS) }, compare: { [BEFORE + "..." + HEAD]: "identical" } });
    expect((await find(same.get)).run).toBe(7);
  });

  test("when GitHub drops a merged PR from run.pull_requests, commits/{sha}/pulls still verifies and reuses it", async () => {
    const mergedPr = { number: 178, state: "closed", merged_at: "2026-12-04T02:06:59Z", base: { ref: "main" }, head: { ref: "topic", sha: HEAD, repo: { id: REPO_ID } } };
    const { get, asked } = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [mergedPr] } });
    expect((await find(get)).run).toBe(7);
    expect(asked).toContain("/repos/o/r/commits/" + HEAD + "/pulls?per_page=100");

    // Unmerged closed PR, wrong base branch, ambiguous multi-base PRs for the same head, mismatched branch, truncated list, wrong head SHA, or fork PR are rejected.
    const unmerged = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [{ ...mergedPr, merged_at: null }] } });
    expect((await find(unmerged.get)).run).toBeNull();
    const wrongBase = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [{ ...mergedPr, base: { ref: "release" } }] } });
    expect((await find(wrongBase.get)).run).toBeNull();
    const ambiguousBases = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [mergedPr, { ...mergedPr, number: 179, base: { ref: "release" }, merged_at: null }] } });
    expect((await find(ambiguousBases.get)).run).toBeNull();
    const wrongBranch = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "other-branch", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [mergedPr] } });
    expect((await find(wrongBranch.get)).run).toBeNull();
    const truncated = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: Array.from({ length: 100 }, (_, i) => ({ ...mergedPr, number: i + 1 })) } });
    expect((await find(truncated.get)).run).toBeNull();
    const wrongHead = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [{ ...mergedPr, head: { ref: "topic", sha: "8".repeat(40), repo: { id: REPO_ID } } }] } });
    expect((await find(wrongHead.get)).run).toBeNull();
    const forkPr = api({ artifacts: [artifact(7)], runs: { 7: run({ head_branch: "topic", pull_requests: [] }) }, runJobs: { 7: jobs(SHARDS) }, compare: ahead, commitPulls: { [HEAD]: [{ ...mergedPr, head: { ref: "topic", sha: HEAD, repo: { id: 9999 } } }] } });
    expect((await find(forkPr.get)).run).toBeNull();
  });

  test("forks, other workflows, events, trees and stable commits, expired markers and failed shards are never reused", async () => {
    const cases = [
      { artifacts: [artifact(1)], runs: { 1: run({ head_repository: { id: 999 } }) }, runJobs: { 1: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(2)], runs: { 2: run({ path: ".github/workflows/check.yml" }) }, runJobs: { 2: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(3, { expired: true })], runs: { 3: run() }, runJobs: { 3: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(14, { name: markerName("b".repeat(40), FLOOR, STABLE) })], runs: { 14: run() }, runJobs: { 14: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(5, { name: markerName(TREE, FLOOR, "8".repeat(40)) })], runs: { 5: run() }, runJobs: { 5: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(10, { name: markerName(TREE, "9".repeat(40), STABLE) })], runs: { 10: run() }, runJobs: { 10: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(6)], runs: { 6: run() }, runJobs: { 6: jobs(SHARDS, { ["install tests (GBrain floor, shard " + SHARDS + "/" + SHARDS + ")"]: { conclusion: "failure" } }) }, compare: ahead },
      { artifacts: [artifact(8)], runs: { 8: run({ event: "schedule" }) }, runJobs: { 8: jobs(SHARDS) }, compare: ahead },
      { artifacts: [artifact(9)], runs: { 9: run({ event: "push", head_commit: { tree_id: "b".repeat(40) } }) }, runJobs: { 9: jobs(SHARDS) }, compare: ahead },
      { artifacts: [], runs: {}, runJobs: {} },
    ];
    for (const c of cases) expect((await find(api(c).get)).run).toBeNull();
  });

  test("a pull request marker counts only for a run that tested this tree: its head has the tree and already held main", async () => {
    const otherTree = api({ artifacts: [artifact(1)], runs: { 1: run({ head_commit: { tree_id: "b".repeat(40) } }) }, runJobs: { 1: jobs(SHARDS) }, compare: ahead });
    expect((await find(otherTree.get)).run).toBeNull();
    for (const status of ["behind", "diverged"]) {
      const notUpToDate = api({ artifacts: [artifact(2)], runs: { 2: run() }, runJobs: { 2: jobs(SHARDS) }, compare: { [BEFORE + "..." + HEAD]: status } });
      expect((await find(notUpToDate.get)).run).toBeNull();
    }
    const noBefore = api({ artifacts: [artifact(3)], runs: { 3: run() }, runJobs: { 3: jobs(SHARDS) }, compare: ahead });
    expect((await find(noBefore.get, { before: "0".repeat(39) })).run).toBeNull();
    expect((await find(noBefore.get, { branch: undefined })).run).toBeNull();
  });

  test("a pull request marker counts only when that pull request targets the pushed branch", async () => {
    const other = (prs) => api({ artifacts: [artifact(14)], runs: { 14: run({ pull_requests: prs }) }, runJobs: { 14: jobs(SHARDS) }, compare: ahead });
    expect((await find(other([{ base: { ref: "release" }, head: { sha: HEAD } }]).get)).run).toBeNull();
    expect((await find(other([{ base: { ref: "main" }, head: { sha: "8".repeat(40) } }]).get)).run).toBeNull();
    expect((await find(other([]).get)).run).toBeNull();
    expect((await find(other(undefined).get)).run).toBeNull();
    expect((await find(other([{ base: { ref: "release" }, head: { sha: HEAD } }, { base: { ref: "main" }, head: { sha: HEAD } }]).get)).run).toBe(14);
  });

  test("a push or manual run counts when its head commit has this tree", async () => {
    for (const event of ["push", "workflow_dispatch"]) {
      const { get, asked } = api({ artifacts: [artifact(11)], runs: { 11: run({ event }) }, runJobs: { 11: jobs(SHARDS) } });
      expect((await find(get)).run).toBe(11);
      expect(asked.some((p) => p.includes("/compare/"))).toBe(false);
    }
  });

  test("a later rerun attempt is read, not the first one", async () => {
    const { get, asked } = api({ artifacts: [artifact(8)], runs: { 8: run({ run_attempt: 2 }) }, runJobs: { 8: jobs(SHARDS) }, compare: ahead });
    expect((await find(get)).run).toBe(8);
    expect(asked).toContain("/repos/o/r/actions/runs/8/attempts/2/jobs?per_page=100");
  });

  test("an API error is thrown to the caller, which then runs every test; a missing tree or stable commit finds nothing", async () => {
    const get = async () => { throw new Error("GitHub API 403"); };
    await expect(find(get)).rejects.toThrow("403");
    expect((await find(get, { tree: "" })).run).toBeNull();
    expect((await find(get, { stable: "" })).run).toBeNull();
    expect((await find(get, { floor: "" })).run).toBeNull();
  });
});

describe("the outputs the workflow reads", () => {
  test("pull requests never run advisory newest, while scope sets floor+stable, stable-only or skip", () => {
    expect(decide({ event: "pull_request", tree: TREE, changed: ["README.md"], gbrain: GBRAIN }).out).toMatchObject({ scope: "skip", run: "false", run_advisory: "false", advisory_matrix: JSON.stringify({ include: [] }), tree: TREE, marker: markerName(TREE, FLOOR, STABLE) });
    expect(decide({ event: "pull_request", changed: ["skills/a/SKILL.md"], gbrain: GBRAIN, floor: "1.2.3" }).out).toMatchObject({ scope: "stable", run: "true", run_advisory: "false", matrix: JSON.stringify(matrix("stable", GBRAIN, "1.2.3")), advisory_matrix: JSON.stringify({ include: [] }) });
    expect(decide({ event: "pull_request", changed: ["lib/install/main.mjs"], gbrain: GBRAIN, floor: "1.2.3" }).out).toMatchObject({ scope: "full", run: "true", run_advisory: "false", matrix: JSON.stringify(matrix("full", GBRAIN, "1.2.3")), advisory_matrix: JSON.stringify({ include: [] }) });
    expect(decide({ event: "pull_request", changed: null, gbrain: GBRAIN }).out).toMatchObject({ scope: "full", run: "true", run_advisory: "false", advisory_matrix: JSON.stringify({ include: [] }) });
  });

  test("a push reuses floor+stable on a found pass, runs full floor+stable otherwise, and never launches per-push advisory newest", () => {
    const emptyAdv = JSON.stringify({ include: [] });
    const fullReq = JSON.stringify(matrix("full", GBRAIN, "1.2.3"));

    const reused = decide({ event: "push", found: { run: 42, reason: "run 42 passed" }, gbrain: GBRAIN, floor: "1.2.3" });
    expect(reused.out).toMatchObject({ scope: "skip", run: "false", run_advisory: "false", advisory_matrix: emptyAdv, reused_run: "42" });
    expect(reused.note).toContain("reuses");

    const reusedNoMaster = decide({ event: "push", found: { run: 42, reason: "run 42 passed" }, gbrain: { ...GBRAIN, newest: null }, floor: "1.2.3" });
    expect(reusedNoMaster.out).toMatchObject({ scope: "skip", run: "false", run_advisory: "false", advisory_matrix: emptyAdv, reused_run: "42" });

    const unchanged = decide({ event: "push", found: { run: 42, unchangedInstall: true, reason: "non-install change" }, gbrain: GBRAIN, floor: "1.2.3" });
    expect(unchanged.out).toMatchObject({ scope: "skip", run: "false", run_advisory: "false", advisory_matrix: emptyAdv, reused_run: "42" });

    for (const found of [{ run: null, reason: "none" }, { error: "GitHub API 403" }, null]) {
      const { out } = decide({ event: "push", found, gbrain: GBRAIN, floor: "1.2.3" });
      expect(out).toMatchObject({ scope: "full", run: "true", run_advisory: "false", matrix: fullReq, advisory_matrix: emptyAdv });
      expect(out.reused_run).toBeUndefined();
    }
  });

  test("a scheduled run executes advisory-only newest without re-running floor and stable or reusing markers", () => {
    const sched = decide({ event: "schedule", tree: TREE, changed: ["README.md"], found: { run: 42, reason: "run 42 passed" }, gbrain: { floor: null, stable: null, newest: GBRAIN.newest }, floor: "1.2.3" });
    expect(sched.out).toMatchObject({
      tree: TREE,
      scope: "advisory-only",
      run: "false",
      run_advisory: "true",
      matrix: JSON.stringify({ include: [] }),
      advisory_matrix: JSON.stringify(advisoryMatrix("advisory-only", GBRAIN, "1.2.3")),
    });
    expect(sched.out.reused_run).toBeUndefined();
    expect(sched.note).toContain("advisory GBrain newest only");

    const schedNoMaster = decide({ event: "schedule", tree: TREE, gbrain: { floor: null, stable: null, newest: null }, floor: "1.2.3" });
    expect(schedNoMaster.out).toMatchObject({
      scope: "advisory-only",
      run: "false",
      run_advisory: "false",
      matrix: JSON.stringify({ include: [] }),
      advisory_matrix: JSON.stringify({ include: [] }),
    });
    expect(schedNoMaster.note).toContain("could not be resolved");
  });

  test("a manual run, or any unknown event, runs every version including advisory newest even with a pass on record", () => {
    for (const event of ["workflow_dispatch", undefined]) {
      const { out } = decide({ event, found: { run: 42, reason: "run 42 passed" }, gbrain: GBRAIN, floor: "1.2.3" });
      expect(out).toMatchObject({ scope: "full", run: "true", run_advisory: "true", matrix: JSON.stringify(matrix("full", GBRAIN, "1.2.3")), advisory_matrix: JSON.stringify(advisoryMatrix("full", GBRAIN, "1.2.3")) });
      expect(out.reused_run).toBeUndefined();
    }
  });

  // Every git call here and in the script ignores the machine's own git
  // settings (signing, hooks), and each fixture step must succeed.
  const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (cwd, ...a) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: cwd, ...gitEnv } });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const scratch = (files, moves, { master = true } = {}) => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gskills-plan-"));
    const gbrain = path.join(root, "gbrain");
    fs.mkdirSync(gbrain);
    git(gbrain, "init", "-q");
    fs.writeFileSync(path.join(gbrain, "x"), "x\n");
    git(gbrain, "add", "x");
    git(gbrain, "commit", "-qm", "gbrain");
    git(gbrain, "branch", "-M", master ? "master" : "trunk");
    git(gbrain, "tag", "v1.2.3");
    git(gbrain, "tag", "-a", "stable", "-m", "stable");
    const commit = git(gbrain, "rev-parse", "HEAD");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    git(repo, "init", "-q");
    const dummyTests = Object.fromEntries(Array.from({ length: SHARDS }, (_, i) => ["test/install/shard-" + (i + 1) + ".test.mjs", ""]));
    const all = { "gskills.json": JSON.stringify({ requires: { gbrain: { version: "1.2.3" } } }), ...dummyTests, ...files };
    for (const [f, text] of Object.entries(all)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), text);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "base");
    for (const [from, to] of moves) {
      fs.mkdirSync(path.dirname(path.join(repo, to)), { recursive: true });
      git(repo, "mv", from, to);
    }
    git(repo, "commit", "-qm", "change");
    return { root, repo, gbrain, commit };
  };
  const cli = ({ root, repo, gbrain }, env, args = []) => {
    const outFile = path.join(root, "github-output");
    fs.rmSync(outFile, { force: true });
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, ...gitEnv, GITHUB_OUTPUT: outFile, GSKILLS_GBRAIN_REMOTE: gbrain, ...env } });
    expect(r.status, r.stderr).toBe(0);
    return Object.fromEntries(fs.readFileSync(outFile, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };

  test("the script writes key=value outputs pinned to GBrain's commits, disables advisory on PRs, and a file moved out of lib/ still counts as lib/", () => {
    const s = scratch({ "lib/install/ERRORS.md": "a long enough body that git sees the move as a rename\n".repeat(5), "README.md": "x\n" }, [["lib/install/ERRORS.md", "docs/errors.md"]]);
    try {
      const out = cli(s, { GITHUB_EVENT_NAME: "pull_request" });
      expect(out).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect(out.tree).toMatch(/^[0-9a-f]{40}$/);
      expect(out.marker).toBe(markerName(out.tree, s.commit, s.commit));
      const include = JSON.parse(out.matrix).include;
      expect(include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect([...new Set(include.map((m) => m.gbrain))]).toEqual(["floor", "stable", "none"]);
      expect(include.filter((m) => m.gbrain !== "none").every((m) => m.commit === s.commit && m.floor === "1.2.3")).toBe(true);
      expect(include.map((m) => m.ref)).toContain("v1.2.3");
      expect(JSON.parse(out.advisory_matrix).include).toEqual([]);

      const manual = cli(s, { GITHUB_EVENT_NAME: "workflow_dispatch" });
      expect(manual).toMatchObject({ scope: "full", run: "true", run_advisory: "true" });
      const adv = JSON.parse(manual.advisory_matrix).include;
      expect(adv.length).toBe(SHARDS);
      expect([...new Set(adv.map((m) => m.gbrain))]).toEqual(["newest"]);
      expect(adv.every((m) => m.ref === "master" && m.commit === s.commit && m.floor === "1.2.3")).toBe(true);
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a pull request's shard asks for its own GBrain version, and runs only when the plan has it", () => {
    for (const [moves, runs] of [[["lib/a.mjs", "lib/b.mjs"], ["floor", "stable", "none"]], [["skills/a/SKILL.md", "skills/b/SKILL.md"], ["stable", "none"]], [["README.md", "docs/README.md"], []]]) {
      const s = scratch({ [moves[0]]: "x\n" }, [moves]);
      try {
        for (const gbrain of ["floor", "stable", "none"]) {
          const run = runs.includes(gbrain);
          const pinned = run && gbrain !== "none";
          expect(cli(s, { GITHUB_EVENT_NAME: "pull_request" }, ["--for", gbrain])).toEqual({ run: String(run), ref: pinned ? { floor: "v1.2.3", stable: "stable" }[gbrain] : "", commit: pinned ? s.commit : "", floor: run ? "1.2.3" : "" });
        }
      } finally {
        fs.rmSync(s.root, { recursive: true, force: true });
      }
    }
    expect(spawnSync(process.execPath, [SCRIPT, "--for", "newest"], { encoding: "utf8" }).status).toBe(1);
  });

  test("the marker is left only while GBrain's stable tag still names the plan's commit", () => {
    const step = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, WORKFLOW), "utf8")).jobs.result.steps.find((x) => x.id === "marker");
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gskills-marker-"));
    try {
      const record = (marker, answer) => {
        fs.writeFileSync(path.join(dir, "git"), "#!/bin/sh\n" + answer.map((l) => "printf '" + l.join("\\t") + "\\n'").join("\n") + "\n", { mode: 0o755 });
        const output = path.join(dir, "output");
        fs.writeFileSync(output, "");
        const r = spawnSync("bash", ["-eo", "pipefail", "-c", step.run], { encoding: "utf8", env: { PATH: dir + ":" + process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, TREE, MARKER: marker } });
        expect(r.status, r.stderr).toBe(0);
        return fs.readFileSync(output, "utf8");
      };
      const marker = markerName(TREE, FLOOR, STABLE);
      expect(record(marker, [["a".repeat(40), "refs/tags/stable"], [STABLE, "refs/tags/stable^{}"]])).toBe("recorded=true\n");
      expect(record(marker, [[STABLE, "refs/tags/stable"]])).toBe("recorded=true\n");
      expect(record(marker, [[STABLE, "refs/tags/stable"], ["a".repeat(40), "refs/tags/stable^{}"]])).toBe("");
      expect(record(marker, [])).toBe("");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a stable-only pull request leaves the advisory matrix empty and disables install-advisory", () => {
    const s = scratch({ "skills/a/SKILL.md": "x\n" }, [["skills/a/SKILL.md", "skills/b/SKILL.md"]]);
    try {
      const out = cli(s, { GITHUB_EVENT_NAME: "pull_request" });
      expect(out).toMatchObject({ scope: "stable", run: "true", run_advisory: "false" });
      const include = JSON.parse(out.matrix).include;
      expect(include.length).toBe(SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect([...new Set(include.map((m) => m.gbrain))]).toEqual(["stable", "none"]);
      expect(JSON.parse(out.advisory_matrix).include).toEqual([]);
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a file whose name git would quote is still matched by its real path", () => {
    const s = scratch({ "lib/install/café.mjs": "x\n".repeat(20) }, [["lib/install/café.mjs", "lib/install/thé.mjs"]]);
    try {
      expect(cli(s, { GITHUB_EVENT_NAME: "pull_request" }).scope).toBe("full");
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("the script runs floor+stable without per-push advisory on a push whose lookup fails, runs advisory-only on schedule, runs every version on manual dispatch, and skips a docs-only PR", () => {
    const s = scratch({ "README.md": "x\n" }, [["README.md", "docs/README.md"]]);
    try {
      const push = cli(s, { GITHUB_EVENT_NAME: "push", GITHUB_API_URL: "http://127.0.0.1:9", GITHUB_REPOSITORY: "o/r", GITHUB_REPOSITORY_ID: "1", GITHUB_TOKEN: "unused" });
      expect(push).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect([...new Set(JSON.parse(push.matrix).include.map((m) => m.gbrain))]).toEqual(["floor", "stable", "none"]);
      expect(JSON.parse(push.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(JSON.parse(push.advisory_matrix).include).toEqual([]);
      expect(push.reused_run).toBeUndefined();

      const sched = cli(s, { GITHUB_EVENT_NAME: "schedule" });
      expect(sched).toMatchObject({ scope: "advisory-only", run: "false", run_advisory: "true" });
      expect(JSON.parse(sched.matrix).include).toEqual([]);
      const schedAdv = JSON.parse(sched.advisory_matrix).include;
      expect(schedAdv.length).toBe(SHARDS);
      expect([...new Set(schedAdv.map((m) => m.gbrain))]).toEqual(["newest"]);
      expect(schedAdv.every((m) => m.ref === "master" && m.commit === s.commit && m.floor === "1.2.3")).toBe(true);

      const manual = cli(s, { GITHUB_EVENT_NAME: "workflow_dispatch" });
      expect(manual).toMatchObject({ scope: "full", run: "true", run_advisory: "true" });
      expect(JSON.parse(manual.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(JSON.parse(manual.advisory_matrix).include.length).toBe(SHARDS);

      expect(cli(s, { GITHUB_EVENT_NAME: "pull_request" })).toMatchObject({ scope: "skip", run: "false", run_advisory: "false" });
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  async function runPushCli(s, { markedRef, beforeRef }) {
    const markedSha = markedRef ? git(s.repo, "rev-parse", markedRef) : null;
    const markedTree = markedRef ? git(s.repo, "rev-parse", markedRef + "^{tree}") : null;
    const markedName = markedTree ? markerName(markedTree, s.commit, s.commit) : null;
    const beforeSha = git(s.repo, "rev-parse", beforeRef);
    const eventPath = path.join(s.root, "event.json");
    fs.writeFileSync(eventPath, JSON.stringify({ before: beforeSha }));

    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url.includes("/actions/artifacts?")) {
        const want = new URL("http://x" + req.url).searchParams.get("name");
        const artifacts = markedName && want === markedName
          ? [{ name: markedName, expired: false, created_at: "2026-12-04T00:00:00Z", workflow_run: { id: 99 } }]
          : [];
        return res.end(JSON.stringify({ artifacts }));
      }
      if (req.url === "/repos/o/r/actions/runs/99" && markedSha) {
        return res.end(JSON.stringify({ path: WORKFLOW, event: "push", run_attempt: 1, repository: { id: 1 }, head_repository: { id: 1 }, head_sha: markedSha, head_commit: { tree_id: markedTree } }));
      }
      if (req.url.startsWith("/repos/o/r/actions/runs/99/attempts/1/jobs")) {
        return res.end(JSON.stringify({ jobs: jobs(SHARDS) }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address();
      const outFile = path.join(s.root, "github-output-" + Math.random().toString(36).slice(2));
      const r = await new Promise((resolve) => {
        const p = spawn(process.execPath, [SCRIPT], {
          cwd: s.repo,
          env: {
            PATH: process.env.PATH,
            HOME: s.root,
            ...gitEnv,
            GITHUB_OUTPUT: outFile,
            GSKILLS_GBRAIN_REMOTE: s.gbrain,
            GITHUB_EVENT_NAME: "push",
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_API_URL: "http://127.0.0.1:" + port,
            GITHUB_REPOSITORY: "o/r",
            GITHUB_REPOSITORY_ID: "1",
            GITHUB_REF_NAME: "main",
            GITHUB_TOKEN: "unused",
          },
        });
        let stderr = "";
        p.stderr.on("data", (d) => { stderr += d; });
        p.on("close", (status) => resolve({ status, stderr }));
      });
      expect(r.status, r.stderr).toBe(0);
      return Object.fromEntries(fs.readFileSync(outFile, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    } finally {
      server.close();
    }
  }

  function addCommit(repo, relPath, content, message) {
    const abs = path.join(repo, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git(repo, "add", relPath);
    git(repo, "commit", "-q", "-m", message);
  }

  test("a push whose only changes are docs or non-installer files reuses its parent's pass across consecutive skip commits", async () => {
    const s = scratch({ "bench/results/a.json": "1\n" }, [["bench/results/a.json", "bench/results/b.json"]]);
    try {
      // 1-hop: HEAD changed bench/results/b.json on top of marked HEAD^1.
      expect(await runPushCli(s, { markedRef: "HEAD^1", beforeRef: "HEAD^1" }))
        .toMatchObject({ scope: "skip", run: "false", run_advisory: "false", reused_run: "99" });

      // 2-hop: a second consecutive non-installer commit walks past unmarked HEAD^1 to marked HEAD~2.
      addCommit(s.repo, "README.md", "docs update\n", "docs");
      expect(await runPushCli(s, { markedRef: "HEAD~2", beforeRef: "HEAD^1" }))
        .toMatchObject({ scope: "skip", run: "false", run_advisory: "false", reused_run: "99" });

      // Boundary: MAX_PARENT_HOPS (10) reuses HEAD~10 and stops before HEAD~11.
      for (let i = 0; i < MAX_PARENT_HOPS - 1; i++) addCommit(s.repo, "README.md", "docs " + i + "\n", "docs-" + i);
      expect(await runPushCli(s, { markedRef: "HEAD~" + MAX_PARENT_HOPS, beforeRef: "HEAD^1" }))
        .toMatchObject({ scope: "skip", run: "false", run_advisory: "false", reused_run: "99" });
      const tooDeep = await runPushCli(s, { markedRef: "HEAD~" + (MAX_PARENT_HOPS + 1), beforeRef: "HEAD^1" });
      expect(tooDeep).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect(JSON.parse(tooDeep.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(JSON.parse(tooDeep.advisory_matrix).include).toEqual([]);
      expect(tooDeep.reused_run).toBeUndefined();
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("push parent fallback refuses reuse on installer changes, multi-commit pushes, unmarked parents, or intervening installer commits while keeping per-push advisory off", async () => {
    const s = scratch({ "lib/a.mjs": "1\n" }, [["lib/a.mjs", "lib/b.mjs"]]);
    try {
      // Direct installer change on top of marked parent must run full floor+stable without per-push advisory.
      const installerPush = await runPushCli(s, { markedRef: "HEAD^1", beforeRef: "HEAD^1" });
      expect(installerPush).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect(JSON.parse(installerPush.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(JSON.parse(installerPush.advisory_matrix).include).toEqual([]);
      expect(installerPush.reused_run).toBeUndefined();

      // A skip commit on top of an unmarked installer commit must NOT jump past it to a marked grandparent.
      addCommit(s.repo, "README.md", "docs\n", "docs");
      const pastInstaller = await runPushCli(s, { markedRef: "HEAD~2", beforeRef: "HEAD^1" });
      expect(pastInstaller).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect(JSON.parse(pastInstaller.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(pastInstaller.reused_run).toBeUndefined();

      // Multi-commit push (event.before != HEAD^1) must NOT use parent fallback even if HEAD is skip-scope and HEAD^1 is marked.
      const multiCommit = await runPushCli(s, { markedRef: "HEAD^1", beforeRef: "HEAD~2" });
      expect(multiCommit).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect(JSON.parse(multiCommit.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(multiCommit.reused_run).toBeUndefined();

      // No marker on any ancestor must run full floor+stable.
      const noMarker = await runPushCli(s, { markedRef: null, beforeRef: "HEAD^1" });
      expect(noMarker).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      expect(JSON.parse(noMarker.matrix).include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(noMarker.reused_run).toBeUndefined();
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a docs-only or non-installer pull request never contacts GBrain, so a GBrain outage can't fail it", () => {
    const s = scratch({ "README.md": "x\n" }, [["README.md", "docs/README.md"]]);
    try {
      expect(cli(s, { GITHUB_EVENT_NAME: "pull_request", GSKILLS_GBRAIN_REMOTE: path.join(s.root, "missing") })).toMatchObject({ scope: "skip", run: "false", run_advisory: "false" });
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("with no GBrain master, manual runs still run floor+stable while scheduled advisory-only runs fail closed instead of silently passing", () => {
    const s = scratch({ "lib/x.mjs": "x\n" }, [["lib/x.mjs", "lib/y.mjs"]], { master: false });
    try {
      const out = cli(s, { GITHUB_EVENT_NAME: "workflow_dispatch" });
      expect(out).toMatchObject({ scope: "full", run: "true", run_advisory: "false" });
      const include = JSON.parse(out.matrix).include;
      expect([...new Set(include.map((m) => m.gbrain))]).toEqual(["floor", "stable", "none"]);
      expect(include.length).toBe(2 * SHARDS + SHARDS_WITHOUT_GBRAIN);
      expect(JSON.parse(out.advisory_matrix).include).toEqual([]);

      const schedOutFile = path.join(s.root, "sched-out");
      const schedMissingBranch = spawnSync(process.execPath, [SCRIPT], {
        cwd: s.repo,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: s.root, ...gitEnv, GITHUB_OUTPUT: schedOutFile, GITHUB_EVENT_NAME: "schedule", GSKILLS_GBRAIN_REMOTE: s.gbrain },
      });
      expect(schedMissingBranch.status).toBe(1);
      expect(schedMissingBranch.stderr).toContain("install-plan: GBrain's master names no commit");
      expect(fs.existsSync(schedOutFile)).toBe(false);

      const schedOffline = spawnSync(process.execPath, [SCRIPT], {
        cwd: s.repo,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: s.root, ...gitEnv, GITHUB_OUTPUT: schedOutFile, GITHUB_EVENT_NAME: "schedule", GSKILLS_GBRAIN_REMOTE: path.join(s.root, "missing") },
      });
      expect(schedOffline.status).toBe(1);
      expect(schedOffline.stderr).toContain("install-plan: GBrain's master names no commit");
      expect(fs.existsSync(schedOutFile)).toBe(false);
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("when floor or stable can't be resolved for tests that would run, the plan fails", () => {
    const s = scratch({ "lib/x.mjs": "x\n" }, [["lib/x.mjs", "lib/y.mjs"]]);
    try {
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: s.repo, encoding: "utf8", env: { PATH: process.env.PATH, HOME: s.root, ...gitEnv, GITHUB_OUTPUT: path.join(s.root, "out"), GITHUB_EVENT_NAME: "pull_request", GSKILLS_GBRAIN_REMOTE: path.join(s.root, "missing") } });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("install-plan: GBrain's v1.2.3 names no commit");
      expect(fs.existsSync(path.join(s.root, "out"))).toBe(false);
    } finally {
      fs.rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("every GitHub Actions workflow sets concurrency with cancel-in-progress: true", () => {
    const dir = path.join(REPO_ROOT, ".github", "workflows");
    const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const doc = Bun.YAML.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      expect(typeof doc.concurrency?.group, f + " concurrency.group").toBe("string");
      expect(doc.concurrency?.group.length, f + " concurrency.group non-empty").toBeGreaterThan(0);
      expect(doc.concurrency?.["cancel-in-progress"], f + " cancel-in-progress").toBe(true);
    }
  });

  // Every job is on exactly one of these lists. Ubicloud's machines are paid for
  // by the minute, so only jobs that pull requests need go there, on the small
  // machine unless LARGE names a bigger one. They use Ubicloud's premium machines,
  // which start at once when its standard machines and GitHub's are all busy.
  // GitHub keeps the release workflow, the jobs a pull request never runs and the
  // Windows job. install.yml's result starts even for a fork, and then on GitHub.
  const GITHUB_JOBS = [
    "check.yml:release-floor", "harness-proof-drift.yml:offline-drift", "hermes-wire-proof.yml:hermes-main-drift",
    "install.yml:install-advisory",
    "release-train.yml:plan-and-verify", "release-train.yml:publish-release",
    "research-freshness.yml:freshness-audit",
    "windows.yml:start",
  ];
  const UBICLOUD_JOBS = [
    "brain-backup-drill.yml:real-restic-drill",
    "cases.yml:test",
    "check.yml:checks",
    "core.yml:core",
    "coverage.yml:coverage", "coverage.yml:archive", "coverage.yml:scores",
    "custody-docker.yml:dry-run", "custody-docker.yml:test",
    "custody.yml:test",
    "gate.yml:test",
    "hermes-wire-proof.yml:hermes-wire-proof",
    "install.yml:plan", "install.yml:install", "install.yml:install-pull-request", "install.yml:install-tools", "install.yml:result",
    "lib.yml:test",
    "research-freshness.yml:test",
    "resolver-evals.yml:harness", "resolver-evals.yml:baseline-and-scale", "resolver-evals.yml:critical-violation-gate",
    "runner.yml:test",
    "skills.yml:test",
    "telemetry.yml:test",
    "windows.yml:result",
  ];
  const UBICLOUD = "ubicloud-premium-2-ubuntu-2604";
  const LARGE = {
    "brain-backup-drill.yml:real-restic-drill": "ubicloud-premium-4-ubuntu-2604",
    "check.yml:checks": "ubicloud-premium-4-ubuntu-2604",
    "core.yml:core": "ubicloud-premium-8-ubuntu-2604",
    "coverage.yml:archive": "ubicloud-premium-4-ubuntu-2604",
    "custody-docker.yml:dry-run": "ubicloud-premium-16-ubuntu-2604",
    "custody.yml:test": "ubicloud-premium-4-ubuntu-2604",
    "hermes-wire-proof.yml:hermes-wire-proof": "ubicloud-premium-8-ubuntu-2604",
    "install.yml:install": "ubicloud-premium-8-ubuntu-2604",
    "install.yml:result": "${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository && 'ubuntu-latest' || '" + UBICLOUD + "' }}",
    "install.yml:install-pull-request": "ubicloud-premium-8-ubuntu-2604",
    "lib.yml:test": "ubicloud-premium-4-ubuntu-2604",
    "runner.yml:test": "ubicloud-premium-4-ubuntu-2604",
    "skills.yml:test": "ubicloud-premium-16-ubuntu-2604",
  };

  test("the bench tests all run once, and the files that use GBrain with each version of it", () => {
    const { coverage, archive } = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/coverage.yml"), "utf8")).jobs;
    const files = (job) => job.steps.flatMap((s) => [...String(s.run ?? "").matchAll(/run-tests\.mjs ([^']+)'/g)].flatMap((m) => m[1].split(" ")));
    expect(files(archive)).toEqual(["test/coverage", "test/bench"]);
    const withGbrain = files(archive).flatMap((dir) => fs.readdirSync(path.join(REPO_ROOT, dir), { recursive: true }).map((f) => dir + "/" + f)).filter((f) => /\.test\.\w+$/.test(f) && fs.readFileSync(path.join(REPO_ROOT, f), "utf8").includes("process.env.GBRAIN_ROOT"));
    expect(files(coverage).sort()).toEqual(withGbrain.sort());
  });

  test("the Windows parts are all there, so every test folder is tested", () => {
    const { jobs } = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "windows.yml"), "utf8"));
    const parts = jobs.start.strategy.matrix.part;
    expect(parts.length).toBeGreaterThan(1);
    expect(parts).toEqual(parts.map((_, i) => i + 1 + "/" + parts.length));
    expect(jobs.start.steps.at(-1).env.GSKILLS_TEST_PART).toBe("${{ matrix.part }}");
    expect(jobs.result.needs).toBe("start");
  });

  test("every job uses its expected machine, guards PR jobs against forks, and disables checkout credential persistence", () => {
    const dir = path.join(REPO_ROOT, ".github", "workflows");
    const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
    expect(files.length).toBeGreaterThanOrEqual(11);
    const guard = "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";
    const PULL_REQUEST = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository";
    const seen = [];
    for (const f of files) {
      const doc = Bun.YAML.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const hasPr = Boolean(doc.on && Object.prototype.hasOwnProperty.call(doc.on, "pull_request"));
      for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
        const key = f + ":" + jobId;
        const paid = UBICLOUD_JOBS.includes(key);
        seen.push(key);
        expect(job["runs-on"], key + " runs-on").toBe(paid ? LARGE[key] ?? UBICLOUD : key === "windows.yml:start" ? "windows-latest" : "ubuntu-latest");
        if (paid) {
          expect(hasPr, key + " runs on pull requests").toBe(true);
          if (key !== "install.yml:result") expect([guard, PULL_REQUEST, "${{ !cancelled() && (" + guard + ") }}", "github.event_name != 'pull_request' && needs.plan.outputs.run == 'true'", "github.event_name != 'schedule' && (" + guard + ")", "github.event.schedule != '41 * * * *' && (" + guard + ")", "github.event_name != 'pull_request'"], key + " fork guard").toContain(job.if);
          expect(job["timeout-minutes"], key + " time limit").toBeGreaterThan(0);
          expect(job.steps[0].run, key + " gives up on a broken connection early").toBe("sudo sysctl -w net.ipv4.tcp_retries2=4");
        }
        const hasCheckout = (job.steps ?? []).some((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
        if (hasPr && hasCheckout && !String(job.if ?? "").includes("startsWith(github.ref, 'refs/tags/")) {
          expect(String(job.if ?? ""), f + ":" + jobId + " fork guard").toContain(key.startsWith("install.yml:install") && key !== "install.yml:install-advisory" ? job.if === PULL_REQUEST ? PULL_REQUEST : "github.event_name != 'pull_request'" : guard);
        }
        for (const step of job.steps ?? []) {
          if (step.with?.["sparse-checkout"]) expect(step.with.filter, key + " gets its files in one download").toBe("blob:limit=1g");
          if (String(step.uses ?? "").startsWith("actions/checkout@")) {
            expect(step.with?.["persist-credentials"], f + ":" + jobId + " persist-credentials").toBe(false);
          }
        }
      }
    }
    expect(seen.sort()).toEqual([...GITHUB_JOBS, ...UBICLOUD_JOBS].sort());
  });

  test("install.yml isolates install-advisory outside result, uses PR fail-fast and the expected machines, guards forks, and preserves the required install tests check", () => {
    const doc = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, WORKFLOW), "utf8"));
    const guard = "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";
    const hourly = "github.event.schedule != '" + doc.on.schedule[1].cron + "'";
    expect(doc.jobs.plan.if).toBe(hourly + " && (" + guard + ")");
    expect(doc.jobs.plan.permissions).toMatchObject({ contents: "read", actions: "read", "pull-requests": "read" });
    const checkout = doc.jobs.plan.steps.find((s) => String(s.uses || "").startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(checkout?.with?.["fetch-depth"]).toContain("push' && " + (MAX_PARENT_HOPS + 2) + " ||");
    expect(LOOKUP_TIMEOUT_MS).toBeGreaterThan(0);
    expect(LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
    expect(doc.jobs.plan.outputs).toMatchObject({
      run: "${{ steps.plan.outputs.run }}",
      run_advisory: "${{ steps.plan.outputs.run_advisory }}",
      matrix: "${{ steps.plan.outputs.matrix }}",
      advisory_matrix: "${{ steps.plan.outputs.advisory_matrix }}",
    });
    expect(doc.jobs.install.if).toBe("github.event_name != 'pull_request' && needs.plan.outputs.run == 'true'");
    expect(doc.jobs.install.needs).toBe("plan");
    // A pull request's shards wait for nothing, are the plan's full list, and do the same as every other event's.
    const now = doc.jobs["install-pull-request"];
    expect(now.if).toBe("github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository");
    expect(now.needs).toBeUndefined();
    expect(now.name).toBe(doc.jobs.install.name);
    expect(now.steps).toEqual(doc.jobs.install.steps);
    expect(now.strategy).toEqual({ "fail-fast": true, matrix: { include: matrix("full").include.map(({ gbrain, shard, shards }) => ({ gbrain, shard, shards })) } });
    expect(now["runs-on"]).toBe(doc.jobs.install["runs-on"]);
    expect(now["continue-on-error"]).toBeUndefined();
    const chosen = now.steps.findIndex((s) => s.id === "shard");
    expect(now.steps.slice(chosen + 1).every((s) => "wait-all" in s || s.if.startsWith("steps.shard.outputs.run == 'true'"))).toBe(true);
    expect(doc.jobs.install["runs-on"]).toBe(LARGE["install.yml:install"]);
    expect(doc.jobs.result["runs-on"]).toBe(LARGE["install.yml:result"]);
    expect(doc.jobs.result.steps.some((s) => String(s.uses ?? "").startsWith("actions/checkout@"))).toBe(false);
    expect(doc.jobs.install["continue-on-error"]).toBeUndefined();
    expect(doc.jobs.install["timeout-minutes"]).toBe(30);
    expect(doc.jobs.install.strategy["fail-fast"]).toBe(false);
    expect(doc.jobs.install.strategy.matrix).toBe("${{ fromJSON(needs.plan.outputs.matrix) }}");

    // main saves what a pull request's shards restore, under the same keys.
    const tools = doc.jobs["install-tools"];
    const shardSteps = doc.jobs["install-pull-request"].steps;
    expect(tools.name).toEndWith("(advisory)");
    expect(tools.if).toBe("github.event_name != 'pull_request'");
    expect(tools["continue-on-error"]).toBe(true);
    for (const id of ["clis-cache", "gbrain-cache"]) {
      const looks = tools.steps.find((s) => s.id === id);
      const restores = shardSteps.find((s) => s.id === id);
      expect(looks.with["lookup-only"]).toBe(true);
      expect([looks.with.key, looks.with.path]).toEqual([restores.with.key, restores.with.path]);
      const save = tools.steps.find((s) => String(s.uses ?? "").startsWith("actions/cache/save@") && s.with.key.includes("steps." + id + "."));
      expect(save.with.path).toBe(restores.with.path);
    }

    const advisory = doc.jobs["install-advisory"];
    expect(advisory.needs).toBe("plan");
    expect(advisory.if).toBe("(" + guard + ") && needs.plan.outputs.run_advisory == 'true'");
    expect(advisory["runs-on"]).toBe("ubuntu-latest");
    expect(advisory["continue-on-error"]).toBe("${{ github.event_name != 'schedule' }}");
    expect(advisory["timeout-minutes"]).toBe(30);
    expect(advisory.strategy.matrix).toBe("${{ fromJSON(needs.plan.outputs.advisory_matrix) }}");

    expect(Array.isArray(doc.on?.schedule)).toBe(true);
    expect(doc.on.schedule.some((entry) => typeof entry?.cron === "string" && entry.cron.trim().split(/\s+/).length === 5)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(doc.on, "workflow_dispatch")).toBe(true);
    expect(doc.concurrency?.group).toContain("github.event_name");
    expect(doc.concurrency.group).toContain("github.event.schedule"); // the hourly run never cancels the daily one

    // Scheduled runs isolate plan/result check-run names with "(advisory)" so
    // daily schedule runs never overwrite failed push check-runs on main HEAD
    // (release-train.yml keeps max id per check-run name and excludes /(advisory)/i).
    expect(doc.jobs.plan.name).toBe("${{ github.event_name == 'schedule' && 'plan install tests (advisory)' || 'plan install tests' }}");
    expect(doc.jobs.result.name).toBe("${{ github.event_name == 'schedule' && 'install tests (advisory)' || 'install tests' }}");
    const releaseIsAdvisory = (name) => /\bnewest\b/i.test(name) || /harness-proof-drift/i.test(name) || /\(advisory\)/i.test(name);
    expect(releaseIsAdvisory("plan install tests (advisory)")).toBe(true);
    expect(releaseIsAdvisory("install tests (advisory)")).toBe(true);
    expect(releaseIsAdvisory("install tests (GBrain newest, shard 1/8)")).toBe(true);
    expect(releaseIsAdvisory("plan install tests")).toBe(false);
    expect(releaseIsAdvisory("install tests")).toBe(false);
    expect(doc.jobs.result.needs).toBe("plan");
    expect(doc.jobs.result.permissions).toEqual({ actions: "read" });
    const [started, marker, upload, wait, decide] = doc.jobs.result.steps.slice(1);
    expect(started.id).toBe("started");
    expect(started.env.MATRIX).toBe("${{ needs.plan.outputs.matrix }}");
    expect(started.if).toBe(marker.if);
    expect(marker.id).toBe("marker");
    expect(String(upload.uses)).toStartWith("actions/upload-artifact@");
    expect(upload.background).toBe(true);
    expect(wait.id).toBe("shards");
    expect(wait.if).toBe("needs.plan.outputs.run == 'true'");
    expect(wait.env.MATRIX).toBe("${{ needs.plan.outputs.matrix }}");
    expect(decide.env.INSTALL).toBe("${{ steps.shards.outputs.install }}");
    expect(doc.jobs.result.if).toBe("${{ !cancelled() && " + hourly + " }}");
    expect(doc.jobs.result.steps.some((s) => String(s.uses ?? "").startsWith("actions/checkout@"))).toBe(false);
    expect(String(decide.run ?? "")).toContain('"$HEAD_REPO" != "$BASE_REPO"');
    expect(String(marker.if ?? "")).toContain(guard);
    expect(String(marker.if ?? "")).toContain("needs.plan.outputs.run == 'true'");
    expect(String(marker.if ?? "")).toContain("needs.plan.outputs.scope == 'full'");
    expect(String(upload.if ?? "")).toContain("needs.plan.outputs.run == 'true'");
    expect(String(upload.if ?? "")).toContain("needs.plan.outputs.scope == 'full'");
  });

  test("negative controls: install.yml result aggregator allows advisory-only strictly on schedule and fails closed on PR, push, manual, or failed required shards", () => {
    const doc = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, WORKFLOW), "utf8"));
    const script = String(doc.jobs.result.steps.find((s) => s.env?.PLAN)?.run ?? "");
    const runResultStep = (env) => spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HEAD_REPO: "garrytan/gskills",
        BASE_REPO: "garrytan/gskills",
        PLAN: "success",
        INSTALL: "skipped",
        ...env,
      },
    });

    // Scheduled advisory-only run succeeds cleanly without running floor/stable shards.
    const schedOk = runResultStep({ EVENT_NAME: "schedule", RUN: "false", SCOPE: "advisory-only", INSTALL: "skipped" });
    expect(schedOk.status, schedOk.stdout + schedOk.stderr).toBe(0);

    // Negative controls: advisory-only MUST fail closed on PR, push, and workflow_dispatch.
    for (const eventName of ["pull_request", "push", "workflow_dispatch"]) {
      const blocked = runResultStep({ EVENT_NAME: eventName, RUN: "false", SCOPE: "advisory-only", INSTALL: "skipped" });
      expect(blocked.status, eventName + " must reject advisory-only").not.toBe(0);
      expect(blocked.stdout + blocked.stderr).toContain("advisory-only scope is only allowed on schedule runs");
    }

    // Negative control: invalid run/scope combo or plan failure on schedule fails closed.
    expect(runResultStep({ EVENT_NAME: "schedule", RUN: "true", SCOPE: "advisory-only", INSTALL: "success" }).status).not.toBe(0);
    expect(runResultStep({ EVENT_NAME: "schedule", PLAN: "failure", RUN: "false", SCOPE: "advisory-only", INSTALL: "skipped" }).status).not.toBe(0);

    // Negative controls: required floor+stable failures still fail install tests on PR and push.
    for (const eventName of ["pull_request", "push"]) {
      const shardFail = runResultStep({ EVENT_NAME: eventName, RUN: "true", SCOPE: "full", INSTALL: "failure" });
      expect(shardFail.status, eventName + " must fail when required shards fail").not.toBe(0);
      const shardPass = runResultStep({ EVENT_NAME: eventName, RUN: "true", SCOPE: "full", INSTALL: "success" });
      expect(shardPass.status, shardPass.stdout + shardPass.stderr).toBe(0);
    }
  });

  test("install.yml's result waits for every shard the plan names, passes only when all did, and fails as soon as one didn't", () => {
    const doc = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, WORKFLOW), "utf8"));
    const { include } = matrix("stable");
    const name = (m) => doc.jobs.install.name.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_, key) => m[key]);
    const jobs = (state) => JSON.stringify({ jobs: [{ name: "plan install tests", status: "completed", conclusion: "success" }, { name: "install tests (GBrain floor, shard 1/12)", status: "completed", conclusion: "failure" }, ...include.flatMap((m, i) => state(i) ? [{ name: name(m), ...state(i) }] : [])] });
    const passed = { status: "completed", conclusion: "success" };
    const last = include.length - 1;
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gskills-result-"));
    try {
      const wait = (...answers) => {
        fs.rmSync(path.join(dir, "asked"), { force: true });
        answers.forEach((a, i) => fs.writeFileSync(path.join(dir, String(i + 1)), a));
        fs.writeFileSync(path.join(dir, "gh"), '#!/bin/sh\necho x >> "$DIR/asked"\ncat "$DIR/$(grep -c x "$DIR/asked")"\n', { mode: 0o755 });
        fs.writeFileSync(path.join(dir, "output"), "");
        const r = spawnSync("bash", ["-eo", "pipefail", "-c", doc.jobs.result.steps.find((s) => s.id === "shards").run], { encoding: "utf8", timeout: 20_000, env: { PATH: dir + ":" + process.env.PATH, DIR: dir, GITHUB_OUTPUT: path.join(dir, "output"), MATRIX: JSON.stringify({ include }), POLL_SECONDS: "0" } });
        expect(r.status, r.stderr).toBe(0);
        return [fs.readFileSync(path.join(dir, "output"), "utf8").trim(), fs.readFileSync(path.join(dir, "asked"), "utf8").split("\n").length - 1];
      };
      const all = jobs(() => passed);
      expect(wait(all)).toEqual(["install=success", 1]);
      expect(wait(jobs((i) => i < last ? passed : { status: "in_progress", conclusion: null }), "", "no answer", jobs((i) => i < last ? passed : null), all)).toEqual(["install=success", 5]);
      for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"]) expect(wait(jobs((i) => i ? null : { status: "completed", conclusion }))).toEqual(["install=failure", 1]);
      // A shard whose tests passed doesn't have to be reported as finished; one whose tests still run or failed does.
      const tests = doc.jobs.install.steps.at(-1).name;
      const at = (name, conclusion) => jobs((i) => i < last ? passed : { status: "in_progress", conclusion: null, steps: [{ name: "Install GBrain", conclusion: "success" }, { name, conclusion }] });
      expect(wait(at(tests, "success"))).toEqual(["install=success", 1]);
      expect(wait(at(tests, null), at(tests, "failure"), at("Post Install GBrain", "success"), all)).toEqual(["install=success", 4]);

      // The marker goes up once every shard has its GBrain, which is before its tests start, and not earlier.
      const started = (...answers) => {
        fs.rmSync(path.join(dir, "asked"), { force: true });
        answers.forEach((a, i) => fs.writeFileSync(path.join(dir, String(i + 1)), a));
        const r = spawnSync("bash", ["-eo", "pipefail", "-c", doc.jobs.result.steps.find((s) => s.id === "started").run], { encoding: "utf8", timeout: 20_000, env: { PATH: dir + ":" + process.env.PATH, DIR: dir, MATRIX: JSON.stringify({ include }), POLL_SECONDS: "0" } });
        expect(r.status, r.stderr).toBe(0);
        return fs.readFileSync(path.join(dir, "asked"), "utf8").split("\n").length - 1;
      };
      const on = (...steps) => jobs((i) => i < last ? { status: "in_progress", conclusion: null, steps: [{ name: tests, status: "in_progress", conclusion: null }] } : { status: "in_progress", conclusion: null, steps });
      expect(started(on({ name: tests, status: "in_progress", conclusion: null }))).toBe(1);
      expect(started(all)).toBe(1);
      expect(started("", "no answer", jobs((i) => i < last ? passed : null), on(), on({ name: "Install GBrain", status: "in_progress", conclusion: null }, { name: tests, status: "pending", conclusion: null }), on({ name: tests, status: "completed", conclusion: "success" }))).toBe(6);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the Docker dry run's result waits for both dry runs, passes only when both did, and fails as soon as one didn't", () => {
    const { jobs } = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "custody-docker.yml"), "utf8"));
    const names = jobs["dry-run"].strategy.matrix.include.map((m) => jobs["dry-run"].name.replace("${{ matrix.run }}", m.run));
    expect(names.length).toBe(2);
    expect(jobs.test.needs).toBeUndefined();
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gskills-docker-result-"));
    try {
      const result = (...answers) => {
        fs.rmSync(path.join(dir, "asked"), { force: true });
        answers.forEach((conclusions, i) => fs.writeFileSync(path.join(dir, String(i + 1)), typeof conclusions === "string" ? conclusions : JSON.stringify({ jobs: conclusions.flatMap((c, n) => c === undefined ? [] : [{ name: names[n], status: c ? "completed" : "in_progress", conclusion: c }]) })));
        fs.writeFileSync(path.join(dir, "gh"), '#!/bin/sh\necho x >> "$DIR/asked"\ncat "$DIR/$(grep -c x "$DIR/asked")"\n', { mode: 0o755 });
        const r = spawnSync("bash", ["-eo", "pipefail", "-c", jobs.test.steps.at(-1).run], { encoding: "utf8", timeout: 20_000, env: { PATH: dir + ":" + process.env.PATH, DIR: dir, POLL_SECONDS: "0" } });
        return [r.status, fs.readFileSync(path.join(dir, "asked"), "utf8").split("\n").length - 1];
      };
      expect(result(["success", "success"])).toEqual([0, 1]);
      expect(result([], "no answer", ["success", undefined], ["success", null], ["success", "success"])).toEqual([0, 5]);
      for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"]) {
        expect(result([null, conclusion])).toEqual([1, 1]);
        expect(result(["success", null], [conclusion, null])).toEqual([1, 2]);
      }
      const at = (conclusion) => JSON.stringify({ jobs: names.map((name) => ({ name, status: "in_progress", conclusion: null, steps: [{ name: "Fetch the pinned skill-eval runner", conclusion: "success" }, { name: jobs["dry-run"].steps.at(-1).name, conclusion }] })) });
      expect(result(at(null), at("failure"), at("success"))).toEqual([0, 3]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("release-train.yml provisions pinned claude and codex CLIs on Node 24 matching install.yml before running release.test.mjs", () => {
    const installDoc = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "install.yml"), "utf8"));
    const releaseDoc = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release-train.yml"), "utf8"));

    expect(releaseDoc.env?.CLAUDE_CODE_VERSION).toBe(installDoc.env?.CLAUDE_CODE_VERSION);
    expect(releaseDoc.env?.CODEX_VERSION).toBe(installDoc.env?.CODEX_VERSION);

    const steps = releaseDoc.jobs["plan-and-verify"].steps;
    const nodeIdx = steps.findIndex((s) => String(s.uses ?? "").startsWith("actions/setup-node@"));
    expect(nodeIdx).toBeGreaterThanOrEqual(0);
    expect(steps[nodeIdx].with?.["node-version"]).toBe(24);

    const installIdx = steps.findIndex((s) => String(s.run ?? "").includes("@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION") && String(s.run ?? "").includes("@openai/codex@$CODEX_VERSION"));
    const testIdx = steps.findIndex((s) => String(s.run ?? "").includes("test/install/release.test.mjs"));

    expect(installIdx).toBeGreaterThan(nodeIdx);
    expect(testIdx).toBeGreaterThan(installIdx);

    const installRun = String(steps[installIdx].run ?? "");
    expect(installRun).toContain('"$HOME/.cache/gskills-agent-clis"');
    expect(installRun).toContain('>> "$GITHUB_PATH"');
    expect(installRun).toContain('claude --version | grep -F "$CLAUDE_CODE_VERSION"');
    expect(installRun).toContain('codex --version | grep -F "$CODEX_VERSION"');
  });

  test("a release never runs a program another job saved: release-train.yml installs its tools fresh and passes its files on within one run", () => {
    const { jobs } = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release-train.yml"), "utf8"));
    const files = "${{ runner.temp }}/release-out";
    for (const [jobId, job] of Object.entries(jobs)) {
      for (const step of job.steps) {
        const uses = String(step.uses ?? "");
        if (uses.startsWith("oven-sh/setup-bun@")) expect(step.with?.["no-cache"], jobId + " setup-bun").toBe(true);
        else if (uses.startsWith("actions/setup-node@")) expect(step.with?.["package-manager-cache"], jobId + " setup-node").toBe(false);
        else if (uses.startsWith("actions/upload-artifact@")) expect(step.with, jobId).toMatchObject({ name: "${{ steps.core-tarball.outputs.artifact }}", path: files });
        else if (uses.startsWith("actions/download-artifact@")) expect(step.with, jobId).toEqual({ name: "${{ needs.plan-and-verify.outputs.artifact }}", path: files });
        else if (uses) expect(uses, jobId).toMatch(/^actions\/checkout@/);
      }
    }
  });

  test("release-train.yml notices packages/core changes and publishes verified @gskills/core release assets before promoting stable", () => {
    const releaseDoc = Bun.YAML.parse(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "release-train.yml"), "utf8"));
    const planStep = releaseDoc.jobs["plan-and-verify"].steps.find((s) => s.id === "plan");
    expect(String(planStep?.run ?? "")).toContain('"packages/core"');

    const runtimeSteps = releaseDoc.jobs["publish-release"].steps;
    const tagIdx = runtimeSteps.findIndex((s) => String(s.name ?? "").includes("Tag verified release"));
    const publishIdx = runtimeSteps.findIndex((s) => String(s.name ?? "").includes("Publish @gskills/core tarball"));
    const promoteIdx = runtimeSteps.findIndex((s) => String(s.name ?? "").includes("Promote stable tag"));
    expect(tagIdx).toBeGreaterThanOrEqual(0);
    expect(publishIdx).toBeGreaterThan(tagIdx);
    expect(promoteIdx).toBe(runtimeSteps.length - 1);
    expect(promoteIdx).toBeGreaterThan(publishIdx);
    const conditions = runtimeSteps.flatMap((s, i) => (s.if === undefined ? [] : [[i, s.if]]));
    expect(conditions).toEqual([[publishIdx, "needs.plan-and-verify.outputs.runtime_changed == 'true' || needs.plan-and-verify.outputs.archive_name != ''"]]);

    const tagRun = String(runtimeSteps[tagIdx].run ?? "");
    expect(tagRun).not.toContain("refs/tags/stable");

    const publishRun = String(runtimeSteps[publishIdx].run ?? "");
    expect(publishRun).not.toContain("--clobber");
    expect(publishRun).toContain("Refusing to overwrite existing release asset");
    expect(publishRun).toContain("gh release create");
    expect(publishRun).toContain("gh release upload");

    const promoteRun = String(runtimeSteps[promoteIdx].run ?? "");
    expect(promoteRun).toContain("refs/tags/stable");
    expect(promoteRun).toContain("--force-with-lease");

    expect(planStep?.env?.GH_TOKEN).toBe("${{ secrets.GITHUB_TOKEN }}");
    expect(planStep?.env?.REPO).toBe("${{ github.repository }}");
    const planRun = String(planStep?.run ?? "");
    expect(planRun).toContain('RELEASE_ASSETS_MISSING="true"');
    expect(planRun).toContain('gh release view "$NEXT_TAG" --repo "$REPO"');
    expect(planRun).toContain('"$RELEASE_ASSETS_MISSING" != "true"');
  });
});
