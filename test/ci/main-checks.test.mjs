import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { CONDITIONAL, ELSEWHERE, groupOf, judge, lookBack, workflowOf } from "../../tools/release/main-checks.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const ALWAYS = ["checks (GBrain floor)", "checks (GBrain stable)", "core (Node 22, Bun 1.4.2)", "core (Node 24, Bun 1.4.4)", "GBrain floor (v0.60.849.0)", "GBrain stable", "archived bench results are unchanged", "hermes wire proof (pinned v2026.9.24 + GBrain v0.60.849.0)", "plan install tests", "install tests", "skill tests"];
setDefaultTimeout(60_000);
const WORKFLOWS = join(ROOT, ".github", "workflows");
const workflows = () => Object.fromEntries(readdirSync(WORKFLOWS).map((f) => [f, readFileSync(join(WORKFLOWS, f), "utf8")]));
let id = 0;
const run = (name, conclusion = "success", status = "completed") => ({ id: ++id, name, status, conclusion });
const green = () => ALWAYS.map((n) => run(n));

test("a commit with every safety job green can be released, and a red information job is only reported", () => {
  expect(judge(green())).toMatchObject({ blocking: [], waiting: [], warnings: [] });
  const r = judge([...green(), run("routing scores (advisory)", "failure"), run("checks (GBrain newest)", "failure"), run("install tests (GBrain newest, shard 1/8)", "failure"), run("shared helper tests"), run("release needs a stable GBrain floor", "skipped"), run("Dependabot")]);
  expect(r.blocking).toEqual([]);
  expect(r.warnings).toEqual(["routing scores (advisory): completed/failure", "checks (GBrain newest): completed/failure", "install tests (GBrain newest, shard 1/8): completed/failure"]);
  expect(judge([...green(), run("install tests (GBrain stable, shard 1/8)", "failure")]).blocking).toHaveLength(1);
});

test("a red or skipped safety job blocks, and an unfinished or missing one is waited for", () => {
  for (const name of ALWAYS) {
    const others = green().filter((r) => r.name !== name);
    for (const bad of [run(name, "failure"), run(name, "cancelled"), run(name, "skipped")]) expect(judge([...others, bad]).blocking).toHaveLength(1);
    expect(judge([...others, run(name, null, "in_progress")])).toMatchObject({ blocking: [], waiting: [name + ": in_progress/null"] });
    expect(judge(others)).toMatchObject({ blocking: [], waiting: [expect.stringContaining("not started")] });
  }
  expect(judge([]).waiting.length).toBeGreaterThan(5);
  expect(judge([...green(), run("critical-violation release gate", "failure")]).blocking).toHaveLength(1);
});

test("a job nobody has listed blocks even when it is green", () => {
  expect(judge([...green(), run("a new job")]).blocking[0]).toContain("not listed");
});

test("a rerun replaces the older result, in either direction", () => {
  expect(judge([run("install tests", "failure"), ...green()]).blocking).toEqual([]);
  expect(judge([...green(), run("install tests", "failure")]).blocking).toHaveLength(1);
});

test("every job in .github/workflows is listed", () => {
  const dir = join(ROOT, ".github", "workflows");
  const unlisted = [];
  for (const file of readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const [id, job] of Object.entries(Bun.YAML.parse(readFileSync(join(dir, file), "utf8")).jobs)) {
      const text = String(job.name ?? id);
      const include = job.strategy?.matrix?.include ?? (job.strategy ? [{ gbrain: "floor", shard: 1, shards: 8 }, { gbrain: "newest", shard: 1, shards: 8 }] : [{}]);
      const names = include.map((row) => text.replaceAll(/\$\{\{ matrix\.(\w+) \}\}/g, (_, k) => row[k] ?? job.strategy.matrix[k]?.[0]));
      for (const n of names) if (groupOf(n) === "unlisted") unlisted.push(file + ": " + n);
    }
  }
  expect(unlisted).toEqual([]);
});

// The jobs of a workflow that are skipped when this event starts it on main, by the name GitHub gives them then:
// expressions stay as they are written, and a name that is nothing but one loses its brackets. What another job
// decides is taken as empty, so a job that may be skipped for it counts as skipped.
function skippedOnMain(jobs, event) {
  const github = { ref: "refs/heads/main", repository: "garrytan/gskills", event: {}, ...event };
  const holds = (text) => new Function("github", "inputs", "cancelled", "startsWith", "return (" + text.replace(/^\$\{\{([\s\S]*)\}\}$/, "$1").replace(/\bneeds\.[\w-]+\.[\w.]+/g, "''") + ")")(github, {}, () => false, (a, b) => a.startsWith(b));
  const skipped = (id) => {
    const text = String(jobs[id].if ?? "true").trim();
    return (!text.includes("cancelled()") && [jobs[id].needs ?? []].flat().some(skipped)) || !holds(text);
  };
  return Object.keys(jobs).filter(skipped).map((id) => String(jobs[id].name ?? id).replace(/^\$\{\{ ((?:(?!\$\{\{).)*) \}\}$/, "$1"));
}

test("no job that a run on main skips blocks the release of that commit, whatever GitHub calls it", () => {
  const blocked = [], seen = [];
  for (const [file, text] of Object.entries(workflows())) {
    const { on, jobs } = Bun.YAML.parse(text);
    const events = [...("push" in on ? [{ event_name: "push" }] : []), ...("workflow_dispatch" in on ? [{ event_name: "workflow_dispatch" }] : []), ...(on.schedule ?? []).map(({ cron }) => ({ event_name: "schedule", event: { schedule: cron } }))];
    for (const event of events) for (const name of skippedOnMain(jobs, event)) {
      seen.push(name);
      for (const why of judge([...green(), run(name, "skipped")]).blocking) blocked.push([file, event.event_name, event.event?.schedule, why].filter(Boolean).join(" | "));
    }
  }
  expect(seen).toContain("install tests (GBrain ${{ matrix.gbrain }}, shard ${{ matrix.shard }}/${{ matrix.shards }})");
  expect(blocked).toEqual([]);
  expect(judge([...green(), run("github.event_name == 'schedule' && 'install tests (advisory)' || 'install tests'", "skipped")]).blocking).toHaveLength(1);
});

test("the workflow judges the released commit with main's list, so an older tag can still be repaired", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "release-train.yml"), "utf8"));
  const { run: script, env } = jobs["plan-and-verify"].steps.find((s) => s.name === "Verify main commit CI checks are green");
  expect(env.HEAD_SHA).toBe("${{ steps.plan.outputs.head_sha }}");
  expect(script).toContain('git show origin/main:tools/release/main-checks.mjs > "$CHECKS"');
});

const LOOKED_UP = CONDITIONAL.filter((c) => !ELSEWHERE.includes(c));

test("every conditional job names its paths plainly and can be started by hand, so a release never waits for something that can't run", () => {
  const files = workflows();
  for (const job of LOOKED_UP) {
    const { file, paths, byHand } = workflowOf(job, files);
    expect(paths).toContain(".github/workflows/" + file);
    for (const p of paths) expect(p).toMatch(/^[\w./*-]+$/);
    expect([job, byHand]).toEqual([job, true]);
    const { if: condition } = Object.values(Bun.YAML.parse(files[file]).jobs).find((j) => j.name === job);
    expect(condition).toMatch(/^(github\.event_name != 'schedule' && \(|\$\{\{ !cancelled\(\) && \()?github\.event_name != 'pull_request' \|\|/);
  }
});

test("a skipped conditional job counts as absent, and doesn't hide the same job's result on this commit", () => {
  const job = "research tooling tests";
  expect(judge([...green(), run(job, "skipped")]).absent).toContain(job);
  expect(judge([...green(), run(job, "failure"), run(job, "skipped")]).blocking).toEqual([job + ": completed/failure"]);
  expect(judge([...green(), run(job)]).absent).not.toContain(job);
});

test("an absent job is judged by its newest finished run", () => {
  const job = "custody tests";
  const past = (...list) => {
    const runs = list.map(([sha, conclusion, event = "push", status = "completed"], i) => ({ id: i, head_sha: sha, event, status, conclusion }));
    const jobsOf = (i) => [{ name: job, status: runs[i].status, conclusion: runs[i].conclusion }];
    return lookBack(job, runs, { jobsOf, changed: (sha) => (sha === "gone" ? null : sha.startsWith("same") ? [] : ["runner/pin.json"]) });
  };
  expect(past()).toEqual({ state: "never" });
  expect(past(["same", "success"], ["same2", "failure"])).toMatchObject({ state: "carried", run: { head_sha: "same" } });
  expect(past(["same", "failure"], ["same2", "success"])).toMatchObject({ state: "red", conclusion: "failure" });
  expect(past(["other", "timed_out"])).toMatchObject({ state: "red" });
  expect(past(["other", "success"], ["same", "success"])).toMatchObject({ state: "changed", since: ["runner/pin.json"] });
  expect(past(["same", "cancelled"], ["same2", "skipped"], ["other", "success"])).toMatchObject({ state: "changed" });
  expect(past(["same", null, "push", "in_progress"], ["same2", "success"])).toMatchObject({ state: "waiting" });
  expect(past(["other", "failure", "pull_request"], ["gone", "failure", "pull_request"], ["same", "success", "pull_request"])).toMatchObject({ state: "carried", run: { head_sha: "same" } });
  expect(past(["other", "success", "pull_request"])).toEqual({ state: "never" });
});

// A repository with this one's workflows on origin/main, three commits, and a gh that answers from past runs.
function fixture(added = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gskills-main-checks-"));
  const [work, bin] = [join(dir, "work"), join(dir, "bin")];
  const env = { PATH: bin + delimiter + process.env.PATH, HOME: dir, REPO: "o/r" };
  const git = (...args) => {
    const r = spawnSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = (file, text) => {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), text);
    git("add", "-A");
    git("commit", "-q", "-m", file);
    return git("rev-parse", "HEAD");
  };
  mkdirSync(bin, { recursive: true });
  cpSync(WORKFLOWS, join(work, ".github", "workflows"), { recursive: true });
  git("init", "-q");
  const old = commit("skills/a/SKILL.md", "one");
  const skill = commit("skills/a/SKILL.md", "two");
  for (const [file, text] of Object.entries(added)) commit(file, text);
  const head = commit("CHANGELOG.md", "notes");
  git("update-ref", "refs/remotes/origin/main", head);
  writeFileSync(join(bin, "gh"), `#!/bin/bash\n[ ! -e "${dir}/down" ] || exit 1\ncat "${dir}/$(printf %s "$2" | sed -E 's/&created=[^&]*//' | tr '/?&=' '____')" 2>/dev/null || true\n`, { mode: 0o755 });
  const answer = (path, rows) => writeFileSync(join(dir, path.replace(/[/?&=]/g, "_")), rows.map((r) => JSON.stringify(r) + "\n").join(""));
  const files = workflows();
  // Records one past run of the workflow that holds this job.
  const past = (job, sha, { conclusion = "success", event = "push", repo = "o/r" } = {}) => {
    const { file } = workflowOf(job, files);
    const run = ++id;
    answer(`repos/o/r/actions/workflows/${file}/runs?${event === "push" ? "branch=main" : "event=pull_request"}&per_page=100`, [{ id: run, event, status: "completed", head_sha: sha, created_at: `2026-01-01T00:0${event === "push" ? 0 : 5}:00Z`, repo }]);
    answer(`repos/o/r/actions/runs/${run}/jobs?per_page=100`, LOOKED_UP.filter((j) => workflowOf(j, files).file === file).map((name) => ({ name, status: "completed", conclusion })));
  };
  const cli = (runs, folder = join(ROOT, "tools", "release")) => {
    const r = spawnSync("bun", [join(folder, "main-checks.mjs"), head], { cwd: work, env, input: runs.map((r) => JSON.stringify(r) + "\n").join(""), encoding: "utf8" });
    return { status: r.status, output: r.stdout + r.stderr, last: r.stdout.trim().split("\n").at(-1) };
  };
  return { dir, old, skill, head, past, cli, down: () => writeFileSync(join(dir, "down"), ""), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the command exits 1 when anything blocks, 75 while it should wait, and 0 otherwise", () => {
  const f = fixture();
  symlinkSync(join(ROOT, "tools", "release"), join(f.dir, "linked"));
  expect([f.cli(green()), f.cli([]), f.cli([...green(), run("install tests", "failure"), run("skill tests", null, "queued")])].map((r) => r.status)).toEqual([0, 75, 1]);
  expect(f.cli([...green(), run("install tests", "failure")], join(f.dir, "linked")).status).toBe(1);
  f.down();
  expect(f.cli(green())).toMatchObject({ status: 75, output: expect.stringContaining("couldn't look up") });
  expect(f.cli([...green(), run("install tests", "failure")]).status).toBe(1);
  f.done();
});

test("a commit that leaves floor tests out of a change is released only after the complete floor run on that very commit", () => {
  const floor = (n, of = 16, ...state) => Array.from({ length: n }, (_, i) => run(`install tests (GBrain floor, shard ${i + 1}/${of})`, ...state));
  const small = () => Array.from({ length: 5 }, (_, i) => run(`install tests (GBrain floor-small, shard ${i + 1}/5)`));
  const f = fixture({ "tools/ci/floor-leaves-out.json": "{}" });
  for (const job of LOOKED_UP) f.past(job, f.skill);
  const missing = "the complete set hasn't passed on this commit. Start it: gh workflow run install.yml --repo o/r --ref main";
  for (const shards of [[], small(), floor(15), floor(16, 17), [...floor(8, 8), ...floor(16)]]) {
    const r = f.cli([...green(), ...small(), ...shards]);
    expect([shards.length, r.status]).toEqual([shards.length, 1]);
    expect(r.output).toContain(missing);
    expect(r.last).toContain("1 blocking");
  }
  expect(f.cli([...green(), ...small(), ...floor(16)])).toMatchObject({ status: 0 });
  expect(f.cli([...green(), ...small(), ...floor(16, 16, null, "in_progress")]).status).toBe(75);
  expect(f.cli([...green(), ...small(), ...floor(15), run("install tests (GBrain floor, shard 16/16)", "failure")]).status).toBe(1);
  f.done();

  const older = fixture();
  for (const job of LOOKED_UP) older.past(job, older.skill);
  expect(older.cli(green()).status).toBe(0);
  older.done();
});

test("the command names every job that didn't run on the commit, and stops for a red one or one whose files changed", () => {
  const f = fixture();
  for (const job of LOOKED_UP) f.past(job, f.skill);
  let r = f.cli(green());
  expect(r).toMatchObject({ status: 0 });
  expect(r.last).toBe(`${f.head}: 11 check(s) ran on this commit, 13 carried over from an earlier run, 1 still to come, 0 missing. 0 blocking, 0 reported.`);
  expect(r.output).toContain(`Carried over: custody tests: passed on ${f.skill.slice(0, 7)} (main, 2026-01-01 00:00 UTC)`);

  f.past("critical-violation release gate", f.old);
  r = f.cli(green());
  expect(r.status).toBe(1);
  expect(r.output).toContain("critical-violation release gate: not started. 1 file(s) it looks at changed since");
  expect(r.output).toContain("skills/a/SKILL.md. Start it: gh workflow run resolver-evals.yml --repo o/r --ref main");
  expect(r.last).toContain("2 missing. 2 blocking");
  f.past("critical-violation release gate", f.skill, { event: "pull_request" });
  expect(f.cli(green()).status).toBe(0);
  f.past("critical-violation release gate", f.skill, { event: "pull_request", repo: "stranger/r" });
  expect(f.cli(green()).status).toBe(1);
  f.past("critical-violation release gate", f.skill);

  f.past("custody tests", f.skill, { conclusion: "failure" });
  r = f.cli(green());
  expect(r.status).toBe(1);
  expect(r.output).toContain("custody tests: didn't run on this commit, and its last run was failure");
  f.done();
});
