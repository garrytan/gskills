import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRoots, poisoned, scanJunk, unwrap } from "../../../skills/outbound-link-unwrap/scripts/path-guard.mjs";

const NOTES = ["", "home", "user", "notes"].join("/");
const roots = { "example-org/notes": NOTES };
const opts = { roots, here: () => null, cwd: "/home/user/work" };

describe("outbound-link-unwrap", () => {
  test("plain paths pass; links, addresses and backticks do not", () => {
    expect(poisoned(["projects", "garden-plan.md"].join("/"))).toBe(null);
    expect(poisoned("[garden-plan.md](https://github.com/example-org/notes/blob/main/garden-plan.md)")).toContain("Markdown link");
    expect(poisoned("projects/https:/github.com/x")).toContain("web address");
    expect(poisoned("`a.md`")).toContain("backtick");
    expect(poisoned("a".repeat(250))).toContain("characters long");
  });

  test("a Markdown link to a repository file unwraps to the local checkout", () => {
    const r = unwrap("[garden plan](https://github.com/example-org/notes/blob/main/projects/Garden%20Plan.md)", opts);
    expect(r.ok).toBe(true);
    expect(r.path).toBe(NOTES + "/projects/Garden Plan.md");
  });

  test("raw addresses, lost slashes, anchors and line numbers are handled", () => {
    expect(unwrap("https://raw.githubusercontent.com/example-org/notes/main/a/b.md", opts).path).toBe(NOTES + "/a/b.md");
    const r = unwrap("https:/github.com/example-org/notes/blob/main/a/b.md#L8", opts);
    expect(r.path).toBe(NOTES + "/a/b.md");
    expect(r.line).toBe(8);
  });

  test("wrapped relative paths resolve against the working folder", () => {
    expect(unwrap("`notes/x.md`.", opts).path).toBe("/home/user/work/notes/x.md");
    expect(unwrap("<notes/x.md:12>", opts).path).toBe("/home/user/work/notes/x.md");
  });

  test("a login in the address is refused and never echoed", () => {
    const r = unwrap(["https://someone:hunter2", "github.com/example-org/notes/blob/main/a.md"].join("@"), opts);
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });

  test("a root is only used for the host it belongs to", () => {
    const r = unwrap("https://git.example.net/example-org/notes/blob/main/a.md", opts);
    expect(r.ok).toBe(false);
    expect(unwrap("https://git.example.net/example-org/notes/blob/main/a.md", { ...opts, roots: { "git.example.net/example-org/notes": NOTES } }).path).toBe(NOTES + "/a.md");
  });

  test("a branch name with slashes resolves to the file that exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "unwrap-branch-"));
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "a.md"), "x");
    const r = unwrap("https://github.com/example-org/notes/blob/feature/new-docs/docs/a.md", { ...opts, roots: { "example-org/notes": dir } });
    expect(r.path).toBe(join(dir, "docs", "a.md"));
    expect(r.exists).toBe(true);
    expect(r.ref).toBe("feature/new-docs");
    expect(r.note).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  test("when two readings of a slashed branch both match a file, it refuses and lists them", () => {
    const dir = mkdtempSync(join(tmpdir(), "unwrap-ambiguous-"));
    mkdirSync(join(dir, "x"));
    writeFileSync(join(dir, "x", "README.md"), "x");
    writeFileSync(join(dir, "README.md"), "x");
    const r = unwrap("https://github.com/example-org/notes/blob/feature/x/README.md", { ...opts, roots: { "example-org/notes": dir } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("more than one file matches");
    expect(r.error).toContain("x/README.md");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a symlink in the checkout can't lead outside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "unwrap-link-"));
    const outside = mkdtempSync(join(tmpdir(), "unwrap-outside-"));
    writeFileSync(join(outside, "secret.md"), "x");
    symlinkSync(outside, join(dir, "docs"));
    const r = unwrap("https://github.com/example-org/notes/blob/main/docs/secret.md", { ...opts, roots: { "example-org/notes": dir } });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("symlink");
    expect(unwrap("https://github.com/example-org/notes/blob/main/docs/new.md", { ...opts, roots: { "example-org/notes": dir } }).ok).toBe(false);
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("a dangling symlink in the checkout can't lead outside it either", () => {
    const dir = mkdtempSync(join(tmpdir(), "unwrap-dangling-"));
    const outside = mkdtempSync(join(tmpdir(), "unwrap-outside-"));
    symlinkSync(join(outside, "new.md"), join(dir, "notes.md"));
    symlinkSync(join(outside, "gone"), join(dir, "drafts"));
    const roots = { "example-org/notes": dir };
    const r = unwrap("https://github.com/example-org/notes/blob/main/notes.md", { ...opts, roots });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("symlink");
    expect(unwrap("https://github.com/example-org/notes/blob/main/drafts/a.md", { ...opts, roots }).ok).toBe(false);
    symlinkSync("loop", join(dir, "loop"));
    expect(unwrap("https://github.com/example-org/notes/blob/main/loop", { ...opts, roots }).ok).toBe(false);
    writeFileSync(join(dir, "real.md"), "x");
    symlinkSync("real.md", join(dir, "inside.md"));
    expect(unwrap("https://github.com/example-org/notes/blob/main/inside.md", { ...opts, roots }).ok).toBe(true);
    mkdirSync(join(outside, "sub"));
    symlinkSync(join(outside, "sub"), join(dir, "s"));
    symlinkSync("s/../not-there.md", join(dir, "climb.md"));
    expect(unwrap("https://github.com/example-org/notes/blob/main/climb.md", { ...opts, roots }).ok).toBe(false);
    mkdirSync(join(dir, "deep"));
    symlinkSync(join(dir, "deep"), join(dir, "d"));
    symlinkSync("d/../new.md", join(dir, "fine.md"));
    expect(unwrap("https://github.com/example-org/notes/blob/main/fine.md", { ...opts, roots }).ok).toBe(true);
    if (process.platform !== "win32") {
      symlinkSync(join(outside, "x.md"), join(dir, "a\\b.md"));
      expect(unwrap("https://github.com/example-org/notes/blob/main/a%5Cb.md", { ...opts, roots }).ok).toBe(false);
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("a link can't climb out of the checkout", () => {
    const r = unwrap("https://github.com/example-org/notes/blob/main/..%2F..%2Fetc%2Fpasswd", opts);
    expect(r.ok).toBe(false);
  });

  test("a :line suffix on a plain path is kept", () => {
    expect(unwrap("notes/x.md:12", opts).line).toBe(12);
  });

  test("an unknown repository is an error that says how to map it", () => {
    const r = unwrap("https://gitlab.example.com/group/project/-/blob/main/src/x.ts", opts);
    expect(r.ok).toBe(false);
    expect(r.repo).toBe("group/project");
    expect(r.error).toContain("GSKILLS_LINK_ROOTS");
    expect(JSON.stringify(r)).not.toContain("blob/main");
  });

  test("roots parse from the setting", () => {
    expect(parseRoots("Owner/Repo=/srv/repo; other/x=/srv/x")).toEqual({ "owner/repo": "/srv/repo", "other/x": "/srv/x" });
  });

  test("scan-junk finds files stranded under link-shaped folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "unwrap-test-"));
    const junk = join(dir, "[projects", "garden-plan.md](https:", "github.com");
    mkdirSync(junk, { recursive: true });
    writeFileSync(join(junk, "garden-plan.md"), "stranded");
    mkdirSync(join(dir, "projects"));
    writeFileSync(join(dir, "projects", "ok.md"), "fine");
    const found = scanJunk(dir);
    expect(found.length).toBe(1);
    expect(found[0].bytes).toBe(8);
    rmSync(dir, { recursive: true, force: true });
  });
});
