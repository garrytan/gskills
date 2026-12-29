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
    for (const promote_stable of [true, false]) expect(evaluate(env.PROMOTE_STABLE, { promote_stable, repair_tag: "", outputs: { promote_stable_due: "true" } })).toBe(promote_stable);
  });

  test("a run checks whether stable is due only when it was asked to move it", () => {
    const want = /WANT_PROMOTE="(\$\{\{.*?\}\})"\n/.exec(plan)[1];
    for (const promote_stable of [true, false]) expect(evaluate(want, { promote_stable, repair_tag: "" })).toBe(promote_stable);
  });

  test("a repair, which skips the update check, never moves stable", () => {
    const { env } = publish.steps.find((s) => s.env?.PROMOTE_STABLE);
    const want = /WANT_PROMOTE="(\$\{\{.*?\}\})"\n/.exec(plan)[1];
    for (const expression of [env.PROMOTE_STABLE, want]) expect(evaluate(expression, { promote_stable: true, repair_tag: "v1.1.4" })).toBe(false);
  });

  test("a run publishes no tag once another run has moved stable or published a newer version", () => {
    const [guard, tagging] = [step(publish.steps, "another run got there first"), step(publish.steps, "Tag verified")];
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(tagging).toBeGreaterThan(guard);
    const { env } = publish.steps[guard];
    const run = publish.steps[guard].run + "\n" + publish.steps[tagging].run;
    expect(env.STABLE_SHA).toBe("${{ needs.plan-and-verify.outputs.stable_sha }}");
    expect(doc.jobs["plan-and-verify"].outputs.stable_sha).toBe("${{ steps.plan.outputs.stable_sha }}");
    expect(plan).toContain('echo "stable_sha=$STABLE_SHA" >> "$GITHUB_OUTPUT"');
    const attempt = (NEXT_TAG, meanwhile = () => {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-publish-"));
      const [origin, work, temp] = ["origin.git", "work", "temp"].map((n) => path.join(dir, n));
      const home = { PATH: process.env.PATH, HOME: dir };
      const git = (cwd, ...args) => { const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { env: home, encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
      try {
        for (const d of [work, path.join(temp, "release-out")]) fs.mkdirSync(d, { recursive: true });
        git(dir, "init", "-q", "--bare", origin);
        git(work, "init", "-q");
        git(work, "remote", "add", "origin", origin);
        const commit = (m) => { git(work, "commit", "-q", "--allow-empty", "-m", m); return git(work, "rev-parse", "HEAD"); };
        const STABLE_SHA = commit("old");
        git(work, "tag", "v1.1.9");
        git(work, "tag", "stable");
        const between = commit("between");
        const HEAD_SHA = commit("candidate");
        meanwhile({ tag: (...args) => git(work, "tag", "-f", ...args), between });
        git(work, "push", "-q", "origin", "--tags");
        const manifest = path.join(temp, "release-out", "gskills-manifest.json");
        fs.writeFileSync(manifest, "{}\n");
        const EXPECTED_SHA = new Bun.CryptoHasher("sha256").update("{}\n").digest("hex");
        const r = spawnSync("bash", ["-e", "-c", run], { cwd: work, env: { ...home, RUNNER_TEMP: temp, GITHUB_TOKEN: "none", HEAD_SHA, NEXT_TAG, TAG_EXISTS: "false", STABLE_SHA, EXPECTED_SHA }, encoding: "utf8" });
        return { status: r.status, published: git(origin, "tag", "--list", NEXT_TAG, "manifest/" + NEXT_TAG).split("\n").filter(Boolean) };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    for (const tag of ["v1.1.10", "v1.2.0"]) expect(attempt(tag)).toEqual({ status: 0, published: ["manifest/" + tag, tag] });
    expect(attempt("v1.1.10", ({ tag, between }) => tag("v1.2.0", between))).toEqual({ status: 1, published: [] });
    expect(attempt("v1.2.0", ({ tag, between }) => tag("stable", between))).toEqual({ status: 1, published: [] });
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
        fs.writeFileSync(path.join(dir, "gh"), `#!/bin/bash\ncase "$2" in repos/o/r/actions/workflows/*) exit 0;; esac\nn=$(cat "${dir}/calls" 2>/dev/null || echo 0)\necho $((n + 1)) > "${dir}/calls"\n[ "$*" = "api repos/o/r/commits/abc/check-runs?per_page=100 --paginate --jq .check_runs[]" ] || exit 2\n[ "$n" -lt ${answers.length} ] || n=${answers.length - 1}\ncat "${dir}/$n"\ncase " ${fails.join(" ")} " in *" $n "*) exit 1;; esac\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(dir, "git"), `#!/bin/bash\ncase "$*" in\n  "show origin/main:"*) cat "${REPO}/\${2#origin/main:}";;\n  ls-tree*) cd "${REPO}" && ls .github/workflows/*.yml;;\n  "show -s"*) echo 2026-01-01T00:00:00Z;;\n  rev-list*) echo abc;;\n  tag*) ;;\n  *) exit 2;;\nesac\n`, { mode: 0o755 });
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

  describe("the install archive", () => {
    const { run, env } = publish.steps[step(publish.steps, "Publish @gskills/core")];
    const digest = (text) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const [core, archive] = ["gskills-core-1.0.0.tgz", "gskills-install-v1.7.0.tar.gz"];

    // A gh that keeps a release's files in a folder; no folder means no release.
    const attempt = ({ runtime = "true", name = archive, there = null, change = null } = {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-publish-assets-"));
      try {
        const [out, release] = ["release-out", "release"].map((n) => path.join(dir, n));
        fs.mkdirSync(out);
        for (const n of [core, archive]) { fs.writeFileSync(path.join(out, n), n); fs.writeFileSync(path.join(out, n + ".sha256"), digest(n) + "  " + n + "\n"); }
        if (change) fs.writeFileSync(path.join(out, change), "other bytes");
        if (there) { fs.mkdirSync(release); for (const [n, text] of Object.entries(there)) fs.writeFileSync(path.join(release, n), text); }
        fs.writeFileSync(path.join(dir, "gh"), `#!/bin/bash
R="${release}"
case "$2" in
  view) [ -d "$R" ] || { echo "release not found" >&2; exit 1; }; ls "$R";;
  create) mkdir "$R"; for f in "$@"; do [ ! -f "$f" ] || cp "$f" "$R/"; done;;
  upload) [ "$#" -eq 4 ] && cp "$4" "$R/";;
  download) cp "$R/$5" "$7/";;
  *) exit 2;;
esac
`, { mode: 0o755 });
        const r = spawnSync("bash", ["-e", "-c", run], { cwd: dir, env: { PATH: dir + path.delimiter + process.env.PATH, RUNNER_TEMP: dir, NEXT_TAG: "v1.7.0", RUNTIME_CHANGED: runtime, TGZ_NAME: core, EXPECTED_TGZ_SHA: digest(core), ARCHIVE_NAME: name, EXPECTED_ARCHIVE_SHA: name && digest(archive) }, encoding: "utf8" });
        return { status: r.status, files: fs.existsSync(release) ? fs.readdirSync(release).sort() : [], said: r.stdout + r.stderr };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const pair = (n) => [n, n + ".sha256"];

    test("goes out with every release, also when only skills changed", () => {
      expect(attempt()).toMatchObject({ status: 0, files: [...pair(core), ...pair(archive)] });
      expect(attempt({ runtime: "false" })).toMatchObject({ status: 0, files: pair(archive) });
      expect(env.ARCHIVE_NAME).toBe("${{ needs.plan-and-verify.outputs.archive_name }}");
      expect(doc.jobs["plan-and-verify"].outputs).toMatchObject({ archive_name: "${{ steps.archive.outputs.name }}", archive_sha256: "${{ steps.archive.outputs.sha256 }}" });
    });

    test("is added to a release that lacks it, and never replaces one", () => {
      expect(attempt({ there: { [core]: core } })).toMatchObject({ status: 0, files: [...pair(core), ...pair(archive)] });
      const other = attempt({ there: { [archive]: "older bytes" } });
      expect(other.status).toBe(1);
      expect(other.said).toContain("Refusing to overwrite existing release asset " + archive);
    });

    test("is not published when it isn't the file the first job checked", () => {
      for (const change of [archive, archive + ".sha256"]) expect(attempt({ change })).toMatchObject({ status: 1, files: [] });
    });

    test("is left out for a repair of a release from before it", () => {
      expect(attempt({ name: "" })).toMatchObject({ status: 0, files: pair(core) });
      const pack = steps[step(steps, "Pack the install archive")];
      expect(step(steps, "Pack the install archive")).toBeLessThan(step(steps, "Save verified release artifacts"));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-old-tag-"));
      try {
        const r = spawnSync("bash", ["-e", "-c", pack.run], { cwd: dir, env: { PATH: process.env.PATH, GITHUB_OUTPUT: path.join(dir, "output") }, encoding: "utf8" });
        expect(r.status).toBe(0);
        expect(fs.existsSync(path.join(dir, "output"))).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test("is looked for when a release is resumed or repaired", () => {
      const list = /EXPECTED=\([\s\S]*?\n( +)if [^\n]*fi\n/.exec(plan)[0];
      const names = (cwd) => spawnSync("bash", ["-e", "-c", list + 'printf "%s\\n" "${EXPECTED[@]}"'], { cwd, env: { PATH: process.env.PATH, EXPECTED_TGZ: core, NEXT_TAG: "v1.7.0" }, encoding: "utf8" }).stdout.trim().split("\n");
      expect(names(REPO)).toEqual([...pair(core), ...pair(archive)]);
      expect(names(os.tmpdir())).toEqual(pair(core));
    });
  });

  test("the publish job stops when an existing tag is not the verified commit", () => {
    const list = publish.steps;
    expect(list[0].with.ref).toBe("${{ needs.plan-and-verify.outputs.head_sha }}");
    expect(list[step(list, "Tag verified")].run).toContain('[ "$TAG_SHA" = "$HEAD_SHA" ] || {');
  });
});
