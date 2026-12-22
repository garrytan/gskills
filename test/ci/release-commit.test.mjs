import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PAYLOAD_DIGEST_INPUTS } from "../../lib/install/manifest.mjs";
import { buildReleaseCommit, nextTag, sourceOf, verifyReleaseCommit } from "../../tools/release/release-commit.mjs";

setDefaultTimeout(120_000);

const REPO = path.resolve(import.meta.dir, "../..");
const git = (dir, args, input) => {
  const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", input });
  if (r.status !== 0) throw new Error(args.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
};

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-release-commit-test-"));
  git(dir, ["init", "-q", "-b", "main"]);
  const put = (files) => {
    for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "main"]);
    return git(dir, ["rev-parse", "HEAD"]);
  };
  return { dir, put, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const FILES = {
  "install.mjs": "x\n",
  "bench/results/run-1/rows-a.jsonl": "{}\n",
  "bench/results/run-1/deep/rows-b.jsonl": "{}\n",
  "bench/results/run-1/summary.json": "{}\n",
  "bench/suites/rows-c.jsonl": "{}\n",
  "skills/a/rows-d.jsonl": "{}\n",
};

describe("release commit", () => {
  test("holds every file of its main commit except the raw benchmark rows, and gives the same commit each time", () => {
    const r = repo();
    try {
      const main = r.put(FILES);
      const release = buildReleaseCommit(r.dir, { source: main });
      expect(buildReleaseCommit(r.dir, { source: main })).toBe(release);
      expect(git(r.dir, ["diff", "--name-status", main, release]).split("\n").sort()).toEqual(["D\tbench/results/run-1/deep/rows-b.jsonl", "D\tbench/results/run-1/rows-a.jsonl"]);
      expect(verifyReleaseCommit(r.dir, release)).toEqual([]);
      expect(sourceOf(r.dir, release)).toBe(main);
      expect(sourceOf(r.dir, main)).toBe(main);
      expect(git(r.dir, ["rev-parse", "HEAD"])).toBe(main);
      expect(git(r.dir, ["status", "--porcelain"])).toBe("");
    } finally { r.done(); }
  });

  test("descends from the release before it, once", () => {
    const r = repo();
    try {
      const old = r.put({ "a.txt": "1\n" });
      const main = r.put(FILES);
      const first = buildReleaseCommit(r.dir, { source: main, previous: old });
      expect(git(r.dir, ["log", "-1", "--format=%P", first])).toBe(main);
      const next = r.put({ "a.txt": "2\n" });
      const second = buildReleaseCommit(r.dir, { source: next, previous: first });
      expect(git(r.dir, ["log", "-1", "--format=%P", second])).toBe(next + " " + first);
      expect(verifyReleaseCommit(r.dir, second)).toEqual([]);
    } finally { r.done(); }
  });

  test("is not built when main went back behind the release before it", () => {
    const r = repo();
    try {
      const older = r.put({ "a.txt": "1\n" });
      const release = buildReleaseCommit(r.dir, { source: r.put({ "a.txt": "2\n" }) });
      expect(() => buildReleaseCommit(r.dir, { source: older, previous: release })).toThrow("does not contain");
    } finally { r.done(); }
  });

  test("verify fails when anything but the raw rows differs from main, when a row is left in, and on a main commit", () => {
    const r = repo();
    try {
      const main = r.put(FILES);
      const good = buildReleaseCommit(r.dir, { source: main });
      const message = git(r.dir, ["log", "-1", "--format=%B", good]);
      const forge = (change) => {
        git(r.dir, ["read-tree", good]);
        change();
        const commit = git(r.dir, ["commit-tree", git(r.dir, ["write-tree"]), "-p", main], message + "\n");
        git(r.dir, ["read-tree", main]);
        return commit;
      };
      const blob = git(r.dir, ["hash-object", "-w", "--stdin"], "changed\n");
      expect(verifyReleaseCommit(r.dir, forge(() => git(r.dir, ["update-index", "--cacheinfo", "100644," + blob + ",install.mjs"]))).join()).toContain("it also changes install.mjs");
      expect(verifyReleaseCommit(r.dir, forge(() => git(r.dir, ["update-index", "--force-remove", "skills/a/rows-d.jsonl"]))).join()).toContain("it also changes skills/a/rows-d.jsonl");
      expect(verifyReleaseCommit(r.dir, forge(() => git(r.dir, ["update-index", "--add", "--cacheinfo", "100644," + blob + ",bench/results/run-1/rows-a.jsonl"])))).toHaveLength(1);
      expect(verifyReleaseCommit(r.dir, main).join()).toContain("names no main commit");
    } finally { r.done(); }
  });

  test("the next tag is the next patch, or a wanted version newer than every release", () => {
    const tags = ["v1.0.2", "v1.0.10", "v1.0.9", "vault", "v2-rc", ""];
    expect(nextTag(tags)).toBe("v1.0.11");
    expect(nextTag(tags, "v1.1.0")).toBe("v1.1.0");
    expect(nextTag([])).toBe("v1.0.1");
    for (const bad of ["v1.0.10", "v1.0.3", "1.1.0", "v1.1", "v1.1.0; id"]) expect(() => nextTag(tags, bad)).toThrow();
  });
});

test("payload_digest covers exactly what v1.0.2 covers, because v1.0.2 refuses a release whose value differs from its own", () => {
  expect(PAYLOAD_DIGEST_INPUTS).toEqual(["skills", "sets.json", "levels.json", "gskills.json", "guard.json", "brain-modes.json"]);
});

describe("release-train.yml", () => {
  const doc = Bun.YAML.parse(fs.readFileSync(path.join(REPO, ".github", "workflows", "release-train.yml"), "utf8"));
  const steps = doc.jobs["plan-and-verify"].steps;
  const step = (list, text) => list.findIndex((s) => String(s.name ?? "").includes(text));

  test("releases a verified release commit, checks CI on its main commit, and upgrades real installs before anything is saved for publishing", () => {
    const plan = steps.find((s) => s.id === "plan");
    expect(plan.run).toContain('release-commit.mjs build --source "$MAIN_SHA" --previous "$STABLE_SHA"');
    expect(plan.run).toContain('release-commit.mjs verify "$RELEASE_SHA"');
    expect(plan.run).toContain('release-commit.mjs next-tag --want "$RELEASE_VERSION"');
    expect(steps[step(steps, "Verify main commit CI")].env.SOURCE_SHA).toBe("${{ steps.plan.outputs.source_sha }}");
    const upgrade = step(steps, "Upgrade a real v1.0.2 install");
    expect(steps[upgrade].run).toContain("upgrade-check.mjs --from v1.0.2 --from stable");
    expect(steps[upgrade]["continue-on-error"]).toBeUndefined();
    expect(upgrade).toBeGreaterThan(step(steps, "Run full release checks"));
    expect(upgrade).toBeLessThan(step(steps, "Save verified release artifacts"));
  });

  test("both publish jobs rebuild the release commit and stop unless it is the verified one", () => {
    for (const name of ["publish-payload-release", "publish-runtime-release"]) {
      const list = doc.jobs[name].steps;
      expect(list[0].with.ref).toBe("${{ needs.plan-and-verify.outputs.source_sha }}");
      const rebuild = step(list, "Rebuild the release commit");
      expect(rebuild).toBe(1);
      expect(rebuild).toBeLessThan(step(list, "Tag verified"));
      expect(list[rebuild].run).toContain('[ "$BUILT" = "$HEAD_SHA" ] || {');
      expect(list[step(list, "Tag verified")].run).toContain('[ "$TAG_SHA" = "$HEAD_SHA" ] || {');
    }
  });
});
