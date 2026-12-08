import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDiff, scrub, scrubRepo } from "../../../skills/code-pr/scripts/prepush.mjs";

const diffOf = (path, lines) => ["diff --git a/" + path + " b/" + path, "--- a/" + path, "+++ b/" + path, "@@ -1,1 +1," + lines.length + " @@", ...lines.map((l) => "+" + l)].join("\n");
const loginUrl = () => "https://" + ["me", "pw"].join(":") + "@example.com/repo.git";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "cpr-"));
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(dir, "a.js"), "export const a = 1;\n");
  git("add", "a.js");
  git("commit", "-qm", "start");
  return { dir, git };
}

describe("code-pr", () => {
  test("reads added lines with their line numbers", () => {
    const files = parseDiff(diffOf("src/a.js", ["one", "two"]) + "\n" + ["diff --git a/b.js b/b.js", "--- a/b.js", "+++ b/b.js", "@@ -4,2 +4,1 @@", " same", "-gone"].join("\n"));
    expect(files[0]).toMatchObject({ path: "src/a.js", added: [{ line: 1, text: "one" }, { line: 2, text: "two" }] });
    expect(files[1]).toMatchObject({ path: "b.js", added: [], removed: 1 });
  });

  test("blocks an address with a login in code, commit messages or the branch name, and allows a plain git user", () => {
    const r = scrub({ diff: diffOf("src/c.js", ["const remote = '" + loginUrl() + "';"]), messages: "fix: push to " + loginUrl(), branch: "fix-thing" });
    expect(r.ok).toBe(false);
    expect(r.blocking).toEqual(["src/c.js:1: an address carries a login (a name or password before the @)", "commit message: an address carries a login (a name or password before the @)"]);
    expect(scrub({ diff: diffOf("a.md", ["clone git@example.com:me/r.git or ssh://git@example.com/me/r"]) }).ok).toBe(true);
  });

  test("warns on built output and sorts the tier", () => {
    const r = scrub({ diff: diffOf("dist/app.min.js", ["x"]) + "\n" + diffOf("README.md", ["one line"]) });
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual(["dist/app.min.js: built or generated output; change the source and rebuild instead, unless the repository keeps this file by hand"]);
    expect(r.tier).toBe("small");
    expect(scrub({ diff: diffOf("big.js", Array.from({ length: 51 }, (_, i) => "line " + i)) }).tier).toBe("large");
  });

  test("scans a real branch against its base", () => {
    const { dir, git } = repo();
    git("checkout", "-qb", "fix-a");
    writeFileSync(join(dir, "a.js"), "export const a = 2;\nexport const remote = '" + loginUrl() + "';\n");
    git("commit", "-qam", "change a");
    expect(scrubRepo({ base: "main", cwd: dir })).toMatchObject({ ok: false, files: 1, lines_changed: 3, tier: "small", blocking: ["a.js:2: an address carries a login (a name or password before the @)"] });
  });

  test("blocks a login that an earlier commit added and a later one removed, since the push sends both", () => {
    const { dir, git } = repo();
    git("checkout", "-qb", "fix-b");
    writeFileSync(join(dir, "a.js"), "export const a = 1;\nconst remote = '" + loginUrl() + "';\n");
    git("commit", "-qam", "add remote");
    writeFileSync(join(dir, "a.js"), "export const a = 2;\n");
    git("commit", "-qam", "remove remote");
    const r = scrubRepo({ base: "main", cwd: dir });
    expect(r.ok).toBe(false);
    expect(r.blocking).toEqual(["a.js (in an earlier commit on this branch): an address carries a login (a name or password before the @)"]);
  });
});

describe("code-pr: logins the history scan used to miss", () => {
  test("an added line that starts with ++ is still scanned", () => {
    const diff = "diff --git a/x.md b/x.md\n--- a/x.md\n+++ b/x.md\n@@ -1,0 +1,1 @@\n+++ https://" + ["u", "p"].join(":") + "@example.com/repo\n";
    expect(scrub({ diff }).ok).toBe(false);
  });

  test("merging the base does not report lines that are already on the base", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-basemerge-"));
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...a], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "one\n");
    git("add", "."); git("commit", "-qm", "base");
    git("checkout", "-q", "-b", "work");
    writeFileSync(join(dir, "c.txt"), "work\n");
    git("add", "."); git("commit", "-qm", "work");
    git("checkout", "-q", "main");
    writeFileSync(join(dir, "docs.md"), "see https://" + ["u", "p"].join(":") + "@example.com/r\n");
    git("add", "."); git("commit", "-qm", "main moves on");
    git("checkout", "-q", "work");
    git("merge", "-q", "--no-ff", "-m", "merge main", "main");
    expect(scrubRepo({ base: "main", cwd: dir }).ok).toBe(true);
  });

  test("a login added by one merge and dropped by a later merge, with no plain commit after, is still found", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-merge2-"));
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...a], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "one\n");
    git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD").trim();
    for (const side of ["s1", "s2"]) { git("checkout", "-q", "-b", side, base); writeFileSync(join(dir, side + ".txt"), side + "\n"); git("add", "."); git("commit", "-qm", side); }
    git("checkout", "-q", "-b", "work", base);
    git("merge", "-q", "--no-ff", "--no-commit", "s1");
    writeFileSync(join(dir, "a.txt"), "one\nhttps://" + ["u", "p"].join(":") + "@example.com/r\n");
    git("add", "."); git("commit", "-qm", "merge s1");
    git("merge", "-q", "--no-ff", "--no-commit", "s2");
    writeFileSync(join(dir, "a.txt"), "one\n");
    git("add", "."); git("commit", "-qm", "merge s2");
    const r = scrubRepo({ base, cwd: dir });
    expect(r.ok).toBe(false);
    expect(r.blocking[0]).toStartWith("a.txt");
  });

  test("a login added in a merge commit and removed later is still found", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-merge-"));
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=Test", ...a], { cwd: dir, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "one\n");
    git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-b", "side");
    writeFileSync(join(dir, "b.txt"), "side\n");
    git("add", "."); git("commit", "-qm", "side");
    git("checkout", "-q", "main");
    git("checkout", "-q", "-b", "work");
    writeFileSync(join(dir, "c.txt"), "work\n");
    git("add", "."); git("commit", "-qm", "work");
    git("merge", "-q", "--no-ff", "--no-commit", "side");
    writeFileSync(join(dir, "a.txt"), "one\nhttps://" + ["u", "p"].join(":") + "@example.com/r\n");
    git("add", "."); git("commit", "-qm", "merge side");
    writeFileSync(join(dir, "a.txt"), "one\n");
    git("add", "."); git("commit", "-qm", "tidy");
    expect(scrubRepo({ base, cwd: dir }).ok).toBe(false);
  });

  test("ignores plain // comments with @ and blocks protocol-relative logins and secret query tokens while failing with exitCode 2 on bad base refs", () => {
    expect(scrub({ diff: diffOf("src/a.js", ["//me@example.com fix later"]) }).ok).toBe(true);
    expect(scrub({ diff: diffOf("src/a.js", ["const reg = '//deploy:" + "hunter2pass@registry.example.com/pkg';"]) }).ok).toBe(false);
    expect(scrub({ diff: diffOf("src/a.js", ["const u = '//u" + ":pw@example.com';"]) }).ok).toBe(false);
    expect(scrub({ diff: diffOf("src/a.js", ["const u = 'https://example.com/dl?to" + "ken=abc123';"]) }).ok).toBe(false);
    const { dir } = repo();
    let caught;
    try { scrubRepo({ base: "origin/does-not-exist", cwd: dir }); } catch (e) { caught = e; }
    expect(caught?.exitCode).toBe(2);
  });

  test("exempts template placeholders and benign ?key= params while blocking default branch unless scanOnly", () => {
    expect(scrub({ diff: diffOf("src/a.js", ["const u = `https://api.example.com/v1?api_key=${process.env.API_KEY}`;", "const j = 'https://jira.example.com/browse?key=PROJ-123';"]) }).ok).toBe(true);
    const secretHit = scrub({ diff: diffOf("src/a.js", ["const u = 'https://api.example.com/v1?api_key=sk-real-secret-value';"]) });
    expect(secretHit.ok).toBe(false);
    expect(secretHit.blocking[0]).toContain("secret query or fragment parameter");
    const { dir } = repo();
    expect(scrubRepo({ base: "main", cwd: dir }).ok).toBe(false);
    expect(scrubRepo({ base: "main", cwd: dir, scanOnly: true }).ok).toBe(true);
  });
});
