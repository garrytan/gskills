import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

setDefaultTimeout(120_000);

const REPO = path.resolve(import.meta.dir, "../..");

describe("release-train.yml", () => {
  const doc = Bun.YAML.parse(fs.readFileSync(path.join(REPO, ".github", "workflows", "release-train.yml"), "utf8"));
  const steps = doc.jobs["plan-and-verify"].steps;
  const step = (list, text) => list.findIndex((s) => String(s.name ?? "").includes(text));

  const plan = steps.find((s) => s.id === "plan").run;

  test("cuts the next patch, or the next minor or major version when asked", () => {
    const program = /NEXT_TAG="\$\(node --input-type=module -e '\n([\s\S]*?)' -- "\$RELEASE_VERSION"\)"/.exec(plan)[1];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-next-tag-"));
    const git = (...args) => { const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); };
    const next = (want) => { const r = spawnSync("node", ["--input-type=module", "-e", program, "--", want], { cwd: dir, encoding: "utf8" }); return r.status === 0 ? r.stdout : r.status; };
    try {
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "main");
      expect(next("")).toBe("v1.0.1");
      for (const t of ["v1.0.2", "v1.0.10", "v1.0.9", "vault", "v2-rc"]) git("tag", t);
      expect(next("")).toBe("v1.0.11");
      for (const good of ["v1.0.11", "v1.1.0", "v2.0.0"]) expect(next(good)).toBe(good);
      for (const bad of ["v1.0.10", "v1.0.3", "v11.0.0", "v1.01.0", "v1.2.0", "1.1.0", "v1.1", "v1.1.0; id"]) expect(next(bad)).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a release_version that isn't a plain version before anything reads it", () => {
    const check = (want) => spawnSync("bash", ["-c", plan.split("\n")[0] + "\necho passed"], { env: { PATH: process.env.PATH, RELEASE_VERSION: want }, encoding: "utf8" });
    for (const good of ["", "v1.1.0"]) expect(check(good).stdout).toBe("passed\n");
    for (const bad of ["--import=data:text/javascript,0", "v1.1.0\nv1.1.1", "v1.1.0 ", "v1.1", "$(id)"]) expect(check(bad).status).toBe(1);
  });

  test("updates the current stable before anything is saved for publishing, and says so when it skips v1.0.2", () => {
    const update = step(steps, "Update the current stable");
    expect(steps[update].run).toContain("upgrade-check.mjs --from stable");
    expect(steps[update].run).toContain("::notice::Skipped the update check: stable is still v1.0.2");
    expect(steps[update]["continue-on-error"]).toBeUndefined();
    expect(update).toBeGreaterThan(step(steps, "Run full release checks"));
    expect(update).toBeLessThan(step(steps, "Save verified release artifacts"));
  });

  const evaluate = (expression, { event = "workflow_dispatch", ref = "refs/heads/main", outputs = {}, ...inputs }) => new Function("github", "outputs", "inputs", "return " + expression.replace(/^\$\{\{|\}\}$/g, "").replaceAll("needs.plan-and-verify.outputs", "outputs"))({ event_name: event, ref }, outputs, inputs);
  const publish = doc.jobs["publish-release"];
  const starts = (given) => evaluate(publish.if, given);

  test("a run starts only by hand, and publishes only from main with dry_run off", () => {
    expect(doc.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    for (const runtime_changed of ["true", "false"]) {
      const outputs = { needs_release: "true", runtime_changed, promote_stable_due: "true" };
      expect(starts({ event: "push", outputs, dry_run: false, promote_stable: true })).toBe(false);
      expect(starts({ outputs, dry_run: true, promote_stable: true })).toBe(false);
      expect(starts({ outputs, dry_run: false, promote_stable: true })).toBe(true);
      for (const ref of ["refs/heads/other", "refs/heads/main2", "refs/tags/main", "refs/tags/v1.1.4"]) expect(starts({ ref, outputs, dry_run: false, promote_stable: true })).toBe(false);
      expect(starts({ outputs: { ...outputs, needs_release: "false" }, dry_run: false, promote_stable: true })).toBe(false);
    }
  });

  test("the only job in any workflow that can write to the repository publishes what the first job verified", () => {
    const dir = path.join(REPO, ".github", "workflows");
    const writes = (permissions) => permissions === "write-all" || permissions?.contents === "write";
    const found = [];
    for (const file of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
      const { permissions, jobs } = Bun.YAML.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      expect(permissions, file + " must set its token's permissions").toBeDefined();
      for (const [name, job] of Object.entries(jobs)) {
        if (!writes(job.permissions ?? permissions)) continue;
        found.push(file + ":" + name);
      }
    }
    expect(found).toEqual(["release-train.yml:publish-release"]);
    // A status function such as always() would let it start after a failed or cancelled check.
    expect(publish.needs).toBe("plan-and-verify");
    expect(publish.if).not.toMatch(/\b(always|failure|cancelled|success)\s*\(/);
    for (const job of [doc.jobs["plan-and-verify"], publish]) {
      expect(job["continue-on-error"]).toBeUndefined();
      for (const s of job.steps) expect(s["continue-on-error"], s.name).toBeUndefined();
    }
  });

  test("a release moves stable only when the run asked for it", () => {
    const { env } = publish.steps.find((s) => s.env?.PROMOTE_STABLE);
    for (const promote_stable of [true, false]) expect(evaluate(env.PROMOTE_STABLE, { promote_stable, outputs: { promote_stable_due: "true" } })).toBe(promote_stable);
  });

  test("a run checks whether stable is due only when it was asked to move it", () => {
    const want = /WANT_PROMOTE="(\$\{\{.*?\}\})"\n/.exec(plan)[1];
    for (const promote_stable of [true, false]) expect(evaluate(want, { promote_stable })).toBe(promote_stable);
  });

  describe("waiting for main's own checks", () => {
    const { run } = steps[step(steps, "Verify main commit CI checks")];
    const NAMES = ["checks (GBrain floor)", "checks (GBrain stable)", "core (Node 22, Bun 1.4.2)", "core (Node 24, Bun 1.4.4)", "GBrain floor (v0.60.849.0)", "GBrain stable", "archived bench results are unchanged", "hermes wire proof (pinned v2026.9.24 + GBrain v0.60.849.0)", "plan install tests", "skill tests", "install tests"];
    let id = 0;
    const check = (name, conclusion = "success") => ({ id: ++id, name, status: conclusion ? "completed" : "in_progress", conclusion });
    const green = () => NAMES.map((name) => check(name));
    const without = (name) => green().filter((r) => r.name !== name);

    // Each answer is one reply from GitHub; the last one repeats. An answer of { partial } prints its checks and then fails.
    const verify = (...answers) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-main-checks-"));
      try {
        answers.forEach((a, i) => fs.writeFileSync(path.join(dir, String(i)), (a.partial ?? a).map((r) => JSON.stringify(r) + "\n").join("")));
        const fails = answers.flatMap((a, i) => (a.partial ? [i] : []));
        fs.writeFileSync(path.join(dir, "gh"), `#!/bin/bash\nn=$(cat "${dir}/calls" 2>/dev/null || echo 0)\necho $((n + 1)) > "${dir}/calls"\n[ "$*" = "api repos/o/r/commits/abc/check-runs?per_page=100 --paginate --jq .check_runs[]" ] || exit 2\n[ "$n" -lt ${answers.length} ] || n=${answers.length - 1}\ncat "${dir}/$n"\ncase " ${fails.join(" ")} " in *" $n "*) exit 1;; esac\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(dir, "git"), `#!/bin/bash\n[ "$*" = "show origin/main:tools/release/main-checks.mjs" ] && cat "${REPO}/tools/release/main-checks.mjs"\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(dir, "sleep"), `#!/bin/bash\necho "$1" >> "${dir}/slept"\n`, { mode: 0o755 });
        const r = spawnSync("bash", ["-e", "-c", run], { env: { PATH: dir + path.delimiter + process.env.PATH, HEAD_SHA: "abc", REPO: "o/r", RUNNER_TEMP: dir }, encoding: "utf8" });
        const slept = fs.existsSync(path.join(dir, "slept")) ? fs.readFileSync(path.join(dir, "slept"), "utf8").trim().split("\n").map(Number) : [];
        return { status: r.status, waits: slept.length, seconds: slept.reduce((a, b) => a + b, 0), output: r.stdout + r.stderr };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };

    test("green checks pass at once, and unfinished or unstarted ones are waited for", () => {
      expect(verify(green())).toMatchObject({ status: 0, waits: 0 });
      for (const name of NAMES) expect(verify([...without(name), check(name, null)], green())).toMatchObject({ status: 0, waits: 1 });
      expect(verify([...green(), check("custody tests", null)], green())).toMatchObject({ status: 0, waits: 1 });
      expect(verify([], without("install tests"), green())).toMatchObject({ status: 0, waits: 2 });
    });

    test("a failed check stops the run, even while others are still running", () => {
      for (const conclusion of ["failure", "cancelled", "timed_out"]) {
        expect(verify([check("skill tests", null), check("custody tests", conclusion)], green())).toMatchObject({ status: 1, waits: 0 });
        expect(verify([...without("install tests"), check("install tests", null)], [...without("install tests"), check("install tests", conclusion)], green())).toMatchObject({ status: 1, waits: 1 });
      }
      expect(verify([...without("skill tests"), check("skill tests", "skipped")])).toMatchObject({ status: 1, waits: 0 });
    });

    test("a rerun counts instead of the result it replaces", () => {
      const failed = check("skill tests", "failure");
      expect(verify([failed, ...without("skill tests"), check("skill tests", null)], [failed, ...green()])).toMatchObject({ status: 0, waits: 1 });
    });

    test("advisory checks and the release's own jobs are neither waited for nor able to stop it", () => {
      expect(verify([...green(), check("GBrain newest (advisory)", null), check("checks (GBrain newest)", "failure"), check("verify candidate release", null)])).toMatchObject({ status: 0, waits: 0 });
    });

    test("an answer GitHub cut short never passes", () => {
      expect(verify({ partial: green() }, [...green(), check("custody tests", "failure")])).toMatchObject({ status: 1, waits: 1 });
    });

    test("the wait ends after 60 minutes, inside the job's time limit", () => {
      const r = verify([...without("install tests"), check("install tests", null)]);
      expect(r).toMatchObject({ status: 1, seconds: 60 * 60 });
      expect(r.output).toContain("::error::CI checks on abc didn't finish within 60 minutes");
      expect(doc.jobs["plan-and-verify"]["timeout-minutes"]).toBeGreaterThanOrEqual(60 + 30);
    });
  });

  test("the publish job stops when an existing tag is not the verified commit", () => {
    const list = publish.steps;
    expect(list[0].with.ref).toBe("${{ needs.plan-and-verify.outputs.head_sha }}");
    expect(list[step(list, "Tag verified")].run).toContain('[ "$TAG_SHA" = "$HEAD_SHA" ] || {');
  });
});
