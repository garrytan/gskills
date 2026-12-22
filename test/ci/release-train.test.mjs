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

  test("both publish jobs stop when an existing tag is not the verified commit", () => {
    for (const name of ["publish-payload-release", "publish-runtime-release"]) {
      const list = doc.jobs[name].steps;
      expect(list[0].with.ref).toBe("${{ needs.plan-and-verify.outputs.head_sha }}");
      expect(list[step(list, "Tag verified")].run).toContain('[ "$TAG_SHA" = "$HEAD_SHA" ] || {');
    }
  });
});
