import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupOf, judge } from "../../tools/release/main-checks.mjs";

const ROOT = join(import.meta.dir, "..", "..");
const ALWAYS = ["checks (GBrain floor)", "checks (GBrain stable)", "core (Node 22, Bun 1.4.2)", "core (Node 24, Bun 1.4.4)", "GBrain floor (v0.60.849.0)", "GBrain stable", "archived bench results are unchanged", "hermes wire proof (pinned v2026.9.24 + GBrain v0.60.849.0)", "plan install tests", "install tests", "skill tests"];
setDefaultTimeout(60_000);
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
      const names = text.startsWith("${{ github.event_name ==") ? [...text.matchAll(/'([^']+)'/g)].map((m) => m[1]).filter((n) => n !== "schedule") : include.map((row) => text.replaceAll(/\$\{\{ matrix\.(\w+) \}\}/g, (_, k) => row[k] ?? job.strategy.matrix[k]?.[0]));
      for (const n of names) if (groupOf(n) === "unlisted") unlisted.push(file + ": " + n);
    }
  }
  expect(unlisted).toEqual([]);
});

test("the workflow judges the released commit with main's list, so an older tag can still be repaired", () => {
  const { jobs } = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "release-train.yml"), "utf8"));
  const { run: script, env } = jobs["plan-and-verify"].steps.find((s) => s.name === "Verify main commit CI checks are green");
  expect(env.HEAD_SHA).toBe("${{ steps.plan.outputs.head_sha }}");
  expect(script).toContain('git show origin/main:tools/release/main-checks.mjs > "$CHECKS"');
});

test("the command exits 1 when anything blocks, 75 while it should wait, and 0 otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-main-checks-"));
  symlinkSync(join(ROOT, "tools", "release"), join(dir, "linked"));
  const cli = (runs, folder = join(ROOT, "tools", "release")) => spawnSync("node", [join(folder, "main-checks.mjs"), "abc"], { input: runs.map((r) => JSON.stringify(r) + "\n").join(""), encoding: "utf8" }).status;
  expect([cli(green()), cli([]), cli([...green(), run("install tests", "failure"), run("skill tests", null, "queued")])]).toEqual([0, 75, 1]);
  expect(cli([...green(), run("install tests", "failure")], join(dir, "linked"))).toBe(1);
  rmSync(dir, { recursive: true, force: true });
});
