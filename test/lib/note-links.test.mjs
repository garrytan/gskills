import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { webUrlFromRemote, blobUrl, fileLinks, commitAndLink } from "../../lib/note-links.mjs";

test("remote URLs become web addresses", () => {
  expect(webUrlFromRemote("git@git.example.com:someone/notes.git")).toBe("https://git.example.com/someone/notes");
  expect(webUrlFromRemote("ssh://git@gitlab.example.com/team/notes.git")).toBe("https://gitlab.example.com/team/notes");
  expect(webUrlFromRemote("https://reader@git.example.com/someone/notes.git")).toBe("https://git.example.com/someone/notes");
  expect(webUrlFromRemote("ssh://git@git.example.com:2222/team/notes.git")).toBe("https://git.example.com/team/notes");
  expect(webUrlFromRemote("/srv/git/notes")).toBeNull();
});

test("blob links follow each host's layout", () => {
  expect(blobUrl("https://github.com/o/r", "abc", "people/a b.md")).toBe("https://github.com/o/r/blob/abc/people/a%20b.md");
  expect(blobUrl("https://gitlab.com/o/r", "abc", "x.md")).toBe("https://gitlab.com/o/r/-/blob/abc/x.md");
});

const made = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "gskills-notes-"));
  made.push(dir);
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  mkdirSync(join(dir, "people"));
  writeFileSync(join(dir, "people", "alice-example.md"), "# Alice\n");
  git("add", ".");
  git("commit", "-q", "-m", "seed");
  git("remote", "add", "origin", "https://github.com/someone/notes.git");
  return { dir, head: git("rev-parse", "HEAD") };
}

test("fileLinks links each tracked file at the current commit", async () => {
  const { dir, head } = repo();
  const r = await fileLinks({ repo: dir, files: ["people/alice-example.md"] });
  expect(r).toEqual({ ok: true, commit: head, links: [{ file: "people/alice-example.md", path: "people/alice-example.md", url: "https://github.com/someone/notes/blob/" + head + "/people/alice-example.md" }] });
  expect((await fileLinks({ repo: dir, files: ["people/nobody.md"] })).error).toContain("not a single file in the latest commit");
  writeFileSync(join(dir, "people", "staged-only.md"), "x\n");
  execFileSync("git", ["-C", dir, "add", "people/staged-only.md"]);
  expect((await fileLinks({ repo: dir, files: ["people/staged-only.md"] })).ok).toBe(false);
  expect((await fileLinks({ repo: dir, files: ["people"] })).ok).toBe(false);
});

test("names with spaces and accents are linked exactly", async () => {
  const { dir } = repo();
  writeFileSync(join(dir, "people", "café notes.md"), "x\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "more"]);
  const r = await fileLinks({ repo: dir, files: ["people/café notes.md"] });
  expect(r.links[0].path).toBe("people/café notes.md");
  expect(r.links[0].url.endsWith("/people/caf%C3%A9%20notes.md")).toBe(true);
});

test("commitAndLink commits only the named files through GBrain, then links them", async () => {
  const { dir, head } = repo();
  const calls = [];
  const real = (file, args) => ({ code: 0, stdout: execFileSync(file, args).toString(), stderr: "" });
  const run = async (file, args) => { calls.push([file, ...args]); return file === "gbrain" ? { code: 0, stdout: "", stderr: "" } : real(file, args); };
  const r = await commitAndLink({ repo: dir, message: "add alice", files: ["people/alice-example.md"], run });
  expect(r.ok).toBe(true);
  expect(r.links[0].url).toContain(head);
  expect(calls[0]).toEqual(["gbrain", "git", "commit-push", "--path", dir, "-m", "add alice", "--", "people/alice-example.md"]);
});

test("commitAndLink refuses an empty file list and reports a missing GBrain", async () => {
  expect((await commitAndLink({ repo: "/nowhere", message: "m", files: [] })).ok).toBe(false);
  expect((await commitAndLink({ repo: "/nowhere", message: " ", files: ["a.md"] })).ok).toBe(false);
  expect(await commitAndLink({ repo: "/nowhere", message: "m", files: ["a.md"], run: async () => ({ code: "ENOENT", stdout: "", stderr: "" }) })).toMatchObject({ ok: false, missing: "gbrain" });
  expect((await commitAndLink({ repo: "/nowhere", message: "m", files: ["a.md"], run: async () => ({ code: 3, stdout: "", stderr: "push refused" }) })).error).toContain("push refused");
});
