import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchRunner, PIN } from "../../runner/src/runner.ts";

setDefaultTimeout(30_000);

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

test("fetch refuses a folder that holds files but no git checkout, and leaves it as it was", () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-runner-"));
  made.push(dir);
  writeFileSync(join(dir, "notes.md"), "keep me");
  const problems = fetchRunner(dir);
  expect(problems.join(" ")).toContain("not empty");
  expect(existsSync(join(dir, "notes.md"))).toBe(true);
});

/** A git checkout with a package.json whose install script leaves a mark, so a test can see whether fetch installed in it. It is marked as a test fixture and deleted after the tests. */
function checkout(remote: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gskills-runner-"));
  made.push(dir);
  writeFileSync(join(dir, ".gstack-test-fixture"), "");
  const git = (...args: string[]) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
  git("init", "-q");
  git("remote", "add", "origin", remote);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", scripts: { postinstall: "touch installed" } }));
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  return dir;
}

test("fetch refuses a git checkout of another repository and installs nothing in it", () => {
  const dir = checkout(["https://someone", "hunter2-token@example.com/someone/else.git"].join(":"));
  const head = readFileSync(join(dir, ".git", "HEAD"), "utf8");
  const problems = fetchRunner(dir);
  expect(problems.join(" ")).toContain("not the pinned runner");
  expect(problems.join(" ")).not.toContain("hunter2-token");
  expect(existsSync(join(dir, "installed"))).toBe(false);
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
  expect(readFileSync(join(dir, ".git", "HEAD"), "utf8")).toBe(head);
});

test("fetch checks the pinned commit before any install, even in a checkout of the pinned repository", () => {
  const dir = checkout(PIN.repo);
  const problems = fetchRunner(dir);
  expect(problems.join(" ")).toContain(PIN.commit);
  expect(existsSync(join(dir, "installed"))).toBe(false);
  expect(existsSync(join(dir, "node_modules"))).toBe(false);
});
