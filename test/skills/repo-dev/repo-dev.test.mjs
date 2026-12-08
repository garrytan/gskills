import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { create, list, portFor, remove, repoName, slug } from "../../../skills/repo-dev/scripts/workspace.mjs";

const script = fileURLToPath(new URL("../../../skills/repo-dev/scripts/workspace.mjs", import.meta.url));

function origin() {
  const dir = mkdtempSync(join(tmpdir(), "rd-src-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "conductor.json"), JSON.stringify({ scripts: { setup: "echo \"$WORKSPACE_NAME $PORT\" > .setup-ran", archive: "echo done > ../archive-ran" } }));
  writeFileSync(join(dir, ".gitignore"), ".setup-ran\n");
  git("add", ".");
  git("commit", "-qm", "start");
  return dir;
}
const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...a], { cwd: dir, encoding: "utf8" });

describe("repo-dev", () => {
  test("names workspaces and ports the same way every time", () => {
    expect(repoName("https://example.com/me/tool.git")).toBe("tool");
    expect(slug("Fix the Login redirect!")).toBe("fix-the-login-redirect");
    expect(() => slug("!!")).toThrow(/name the task/);
    expect(portFor("tool-a")).toBe(portFor("tool-a"));
    expect(portFor("tool-a")).toBeGreaterThanOrEqual(4000);
    expect(portFor("tool-a")).toBeLessThan(5000);
  });

  test("refuses a repository address that carries a login", () => {
    const login = ["me", "pw"].join(":");
    expect(() => create({ repo: "https://" + login + "@example.com/me/tool.git", task: "x", root: mkdtempSync(join(tmpdir(), "rd-")) })).toThrow(/own git sign-in/);
  });

  test("makes one bare clone and a worktree per task, and runs the setup step only when asked", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const a = create({ repo: src, task: "fix one", root, setup: true });
    const b = create({ repo: src, task: "fix two", root });
    expect(a).toMatchObject({ branch: "fix-one", base: "main", setup: expect.stringContaining("echo") });
    expect(readFileSync(join(a.workspace, ".setup-ran"), "utf8").trim()).toBe(a.workspace.split("/").pop() + " " + a.port);
    expect(existsSync(join(b.workspace, ".setup-ran"))).toBe(false);
    expect(existsSync(join(root, a.workspace.split("/").pop().replace(/-fix-one$/, "") + ".git"))).toBe(true);
    expect(list({ root }).map((w) => w.branch).sort()).toEqual(["fix-one", "fix-two"]);
    expect(() => create({ repo: src, task: "fix one", root })).toThrow(/already exists/);
  });

  test("keeps a workspace with unsaved or unpushed work, and tears down a clean one", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "tidy", root, setup: false });
    writeFileSync(join(w.workspace, "new.txt"), "draft\n");
    expect(() => remove({ workspace: w.workspace })).toThrow(/uncommitted changes/);
    gitIn(w.workspace, "add", "new.txt");
    gitIn(w.workspace, "commit", "-qm", "draft");
    expect(() => remove({ workspace: w.workspace })).toThrow(/1 commit\(s\) not on the remote/);
    gitIn(w.workspace, "reset", "-q", "--hard", "origin/main");
    const r = remove({ workspace: w.workspace, archive: true });
    expect(r).toMatchObject({ removed: w.workspace, branch: "tidy", archive: expect.stringContaining("echo") });
    expect(existsSync(w.workspace)).toBe(false);
    expect(existsSync(join(root, "archive-ran"))).toBe(true);
    expect(list({ root })).toEqual([]);
  });

  test("never tears down an everyday checkout, and won't reuse a clone of another repository", () => {
    const src = origin();
    expect(() => remove({ workspace: src })).toThrow(/not a task worktree/);
    expect(existsSync(join(src, "..", "archive-ran"))).toBe(false);
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    create({ repo: src, task: "one", root, setup: false });
    const other = join(mkdtempSync(join(tmpdir(), "rd-other-")), src.split("/").pop());
    execFileSync("git", ["clone", "-q", src, other]);
    expect(() => create({ repo: other, task: "two", root, setup: false })).toThrow(/is a clone of/);
  });

  test("treats a local folder and a sibling folder ending in .git as different repositories", () => {
    const parent = mkdtempSync(join(tmpdir(), "rd-pair-"));
    const src = join(parent, "tool");
    execFileSync("git", ["clone", "-q", origin(), src]);
    execFileSync("git", ["clone", "-q", src, join(parent, "tool.git")]);
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    create({ repo: src, task: "one", root });
    expect(() => create({ repo: join(parent, "tool.git"), task: "two", root })).toThrow(/is a clone of/);
  });

  test("asks before removing a workspace whose teardown step would not run", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    execFileSync("node", [script, "new", src, "keep", "--root", root, "--no-setup"], { encoding: "utf8" });
    const w = list({ root })[0].path;
    expect(() => remove({ workspace: w })).toThrow(/has a teardown step/);
    expect(existsSync(w)).toBe(true);
    expect(remove({ workspace: w, skipArchive: true })).toMatchObject({ removed: w, archive: null });
    expect(existsSync(w)).toBe(false);
    expect(existsSync(join(root, "archive-ran"))).toBe(false);
  });

  test("keeps a workspace holding files git ignores, and lists them", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "local db", root });
    writeFileSync(join(w.workspace, ".setup-ran"), "local data\n");
    expect(() => remove({ workspace: w.workspace, skipArchive: true })).toThrow(/files git ignores, which removing it would delete: \.setup-ran;/);
    expect(existsSync(join(w.workspace, ".setup-ran"))).toBe(true);
    expect(remove({ workspace: w.workspace, skipArchive: true, force: true })).toMatchObject({ removed: w.workspace });
  });

  test("reuses the bare clone for a second task from the same relative path", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const rel = relative(process.cwd(), src);
    create({ repo: rel, task: "one", root });
    expect(() => create({ repo: rel + "/", task: "two", root })).not.toThrow();
    expect(list({ root }).length).toBe(2);
  });

  test("refuses an address that looks like an option, and gives a setup step only a few plain settings", () => {
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    expect(() => create({ repo: "--upload-pack=touch x", task: "t", root })).toThrow(/cannot start with a dash/);
    const src = origin();
    writeFileSync(join(src, "conductor.json"), JSON.stringify({ scripts: { setup: "echo \"${RD_PRIVATE_SETTING:-unset}\" > .setup-ran" } }));
    gitIn(src, "commit", "-qam", "hook");
    process.env.RD_PRIVATE_SETTING = "secret-value";
    try {
      const w = create({ repo: src, task: "env", root, setup: true });
      expect(readFileSync(join(w.workspace, ".setup-ran"), "utf8").trim()).toBe("unset");
    } finally { delete process.env.RD_PRIVATE_SETTING; }
  });
});

describe("repo-dev: build output", () => {
  test("ignored build folders don't block removing a clean workspace", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "build", root, setup: false });
    writeFileSync(gitIn(w.workspace, "rev-parse", "--git-path", "info/exclude").trim().replace(/^(?!\/)/, w.workspace + "/"), "dist/\ntarget/\n.next/\n");
    for (const d of ["dist", "target", ".next"]) { mkdirSync(join(w.workspace, d)); writeFileSync(join(w.workspace, d, "out.js"), "built"); }
    expect(remove({ workspace: w.workspace, archive: true })).toMatchObject({ removed: w.workspace });
    expect(existsSync(w.workspace)).toBe(false);
  });

  test("ignored dependency folders don't block removal at any depth", () => {
    const src = origin();
    mkdirSync(join(src, "app"));
    writeFileSync(join(src, "app", "index.js"), "app");
    gitIn(src, "add", ".");
    gitIn(src, "commit", "-qm", "app");
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "deps", root, setup: false });
    writeFileSync(gitIn(w.workspace, "rev-parse", "--git-path", "info/exclude").trim().replace(/^(?!\/)/, w.workspace + "/"), "node_modules/\n");
    mkdirSync(join(w.workspace, "app", "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(w.workspace, "app", "node_modules", "left-pad", "index.js"), "pad");
    expect(remove({ workspace: w.workspace, archive: true })).toMatchObject({ removed: w.workspace });
  });

  test("ignored dependency folders under a path with a space or an accent don't block removal", () => {
    const src = origin();
    for (const d of ["my app", "café"]) { mkdirSync(join(src, d)); writeFileSync(join(src, d, "index.js"), "app"); }
    gitIn(src, "add", ".");
    gitIn(src, "commit", "-qm", "apps");
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "quoted", root, setup: false });
    writeFileSync(gitIn(w.workspace, "rev-parse", "--git-path", "info/exclude").trim().replace(/^(?!\/)/, w.workspace + "/"), "node_modules/\n");
    for (const d of ["my app", "café"]) { mkdirSync(join(w.workspace, d, "node_modules", "left-pad"), { recursive: true }); writeFileSync(join(w.workspace, d, "node_modules", "left-pad", "index.js"), "pad"); }
    expect(remove({ workspace: w.workspace, archive: true })).toMatchObject({ removed: w.workspace });
  });

  test("an ignored build folder below the workspace root still blocks removal", () => {
    const src = origin();
    mkdirSync(join(src, "app"));
    writeFileSync(join(src, "app", "index.js"), "app");
    gitIn(src, "add", ".");
    gitIn(src, "commit", "-qm", "app");
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "nested", root, setup: false });
    writeFileSync(gitIn(w.workspace, "rev-parse", "--git-path", "info/exclude").trim().replace(/^(?!\/)/, w.workspace + "/"), "app/build/\n");
    mkdirSync(join(w.workspace, "app", "build"));
    writeFileSync(join(w.workspace, "app", "build", "local.db"), "only copy");
    expect(() => remove({ workspace: w.workspace, archive: true })).toThrow("files git ignores");
    expect(existsSync(join(w.workspace, "app", "build", "local.db"))).toBe(true);
  });
});

describe("repo-dev: hooks and ignored files", () => {
  test("the archive step gets the same WORKSPACE_NAME and PORT the setup step got", () => {
    const src = origin();
    gitIn(src, "rm", "-q", "conductor.json");
    writeFileSync(join(src, "conductor.json"), JSON.stringify({ scripts: { setup: "echo \"$WORKSPACE_NAME $PORT\" > .setup-ran", archive: "echo \"$WORKSPACE_NAME $PORT\" > ../archive-ran" } }));
    gitIn(src, "add", "conductor.json");
    gitIn(src, "commit", "-qm", "archive hook prints its settings");
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "ports", root, setup: true });
    const setupSaw = readFileSync(join(w.workspace, ".setup-ran"), "utf8");
    remove({ workspace: w.workspace, archive: true, force: true });
    expect(readFileSync(join(root, "archive-ran"), "utf8")).toBe(setupSaw);
    expect(setupSaw.trim().split(" ")[1]).toBe(String(w.port));
  });

  test("refuses kept ignored files before running the archive teardown hook", () => {
    const src = origin();
    const root = mkdtempSync(join(tmpdir(), "rd-root-"));
    const w = create({ repo: src, task: "precheck", root, setup: false });
    writeFileSync(join(w.workspace, ".setup-ran"), "keep-me\n");
    expect(() => remove({ workspace: w.workspace, archive: true })).toThrow(/files git ignores/);
    expect(existsSync(join(root, "archive-ran"))).toBe(false);
    expect(existsSync(w.workspace)).toBe(true);
  });

  test("the skill never tells the agent to push ignored files to get a workspace removed", () => {
    const text = readFileSync(fileURLToPath(new URL("../../../skills/repo-dev/SKILL.md", import.meta.url)), "utf8");
    expect(text).not.toMatch(/Push them, or ask/);
    expect(text).toMatch(/Never\s+commit or push ignored files/);
  });
});
