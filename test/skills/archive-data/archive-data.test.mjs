import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { archive, fileHash, gitWork, list, parseCliArgs, plan, protectedPaths, readManifest, refusal, remove } from "../../../skills/archive-data/scripts/archive.mjs";
import { fakeRestic } from "./fake-restic.mjs";

let root, shed;
const KEYS = ["GSKILLS_HOME", "GSKILLS_ARCHIVE_MANIFEST", "GSKILLS_ARCHIVE_PROTECT", "RESTIC_REPOSITORY", "RESTIC_REPOSITORY_FILE", "RESTIC_PASSWORD_FILE", "RESTIC_PASSWORD_COMMAND", "RESTIC_CACHE_DIR", "AWS_SHARED_CREDENTIALS_FILE", "GOOGLE_APPLICATION_CREDENTIALS"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archive-"));
  for (const k of KEYS) delete process.env[k];
  process.env.GSKILLS_HOME = join(root, "gs");
  process.env.RESTIC_REPOSITORY = join(root, "repo");
  process.env.RESTIC_PASSWORD_FILE = join(root, "pw");
  shed = join(root, "data", "shed");
  mkdirSync(join(shed, "sub"), { recursive: true });
  writeFileSync(join(shed, "a.txt"), "hello");
  writeFileSync(join(shed, "sub", "b.bin"), "x".repeat(5000));
  symlinkSync("a.txt", join(shed, "link"));
});
afterEach(() => { for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

const gitStub = (answer) => (cmd, args) => (cmd === "git" ? answer(args) : fakeRestic().run(cmd, args));

describe("archive-data", () => {
  test("refuses protected places and anything that contains them", () => {
    process.env.GSKILLS_ARCHIVE_PROTECT = "/srv/live";
    const p = protectedPaths("/h/u");
    expect(refusal("/h/u", p)).toContain("protected");
    expect(refusal("/h", p)).toContain("contains");
    expect(refusal("/h/u/.ssh/id", p)).toContain("inside");
    expect(refusal("/srv/live/db", p)).toContain("inside");
    expect(refusal("/h/u/old/shed", p)).toBe(null);
  });

  test("a dry run changes nothing and says what it would do", async () => {
    const { run, calls } = fakeRestic();
    const r = await archive({ path: shed, id: "shed" }, { run });
    expect(r).toMatchObject({ ok: true, dry_run: true, id: "shed", files: 2, bytes: 5005, can_remove: true, repository: "local" });
    expect(calls.filter((c) => c[1] === "backup")).toEqual([]);
    expect(readManifest()).toEqual([]);
  });

  test("needs the user's own repository settings", async () => {
    delete process.env.RESTIC_REPOSITORY;
    const r = await archive({ path: shed, run: true }, { run: fakeRestic().run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("RESTIC_REPOSITORY");
  });

  test("archives and proves it with a full test restore, keeping the local copy", async () => {
    const { run, calls } = fakeRestic();
    const r = await archive({ path: shed, id: "shed", title: "Shed", aliases: ["old shed"], run: true }, { run });
    expect(r).toMatchObject({ ok: true, verified: true, removed: false, snapshot: "c0ffee01", repository: "local" });
    expect(calls.find((c) => c[1] === "restore")).not.toContain("--include");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
    expect(readManifest()[0]).toMatchObject({ id: "shed", title: "Shed", aliases: ["old shed"], verified: true });
    const lines = readFileSync(r.listing, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toContainEqual({ path: "link", type: "symlink", target: "a.txt" });
    expect(lines).toContainEqual(expect.objectContaining({ path: "sub/b.bin", type: "file", size: 5000 }));
  });

  test("--run never deletes, even when asked to remove", async () => {
    const r = await archive({ path: shed, id: "shed", run: true, remove: true }, { run: fakeRestic().run });
    expect(r).toMatchObject({ ok: true, removed: false });
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("--remove deletes only after re-checking the snapshot, the source and git", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    const r = await remove({ id: "shed" }, { run: fake.run });
    expect(r).toMatchObject({ ok: true, removed: true });
    expect(fake.calls).toContainEqual(["restic", "snapshots", "c0ffee01", "--json"]);
    expect(existsSync(shed)).toBe(false);
    expect(readManifest()[0].removed).toBe(true);
  });

  test("--remove keeps the local copy when the snapshot is gone from the repository", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    fake.snaps.delete("c0ffee01");
    const r = await remove({ id: "shed" }, { run: fake.run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("snapshot");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("--remove keeps the local copy when the source changed since the archive", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    writeFileSync(join(shed, "a.txt"), "HELLO");
    expect((await remove({ id: "shed" }, { run: fake.run })).error).toContain("changed");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("--remove re-applies the protected-path checks", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    process.env.GSKILLS_ARCHIVE_PROTECT = join(root, "data");
    expect((await remove({ id: "shed" }, { run: fake.run })).error).toContain("protected");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("a changed byte in any file fails the proof, not just in a sample", async () => {
    for (let i = 0; i < 40; i++) writeFileSync(join(shed, "f" + String(i).padStart(2, "0") + ".txt"), "original");
    const r = await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic({ corrupt: "f39.txt" }).run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("f39.txt");
    expect(readManifest()[0].verified).toBe(false);
  });

  test("a symlink restored with a different target fails the proof", async () => {
    const r = await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic({ corrupt: "link" }).run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("verification failed");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("a source that changes during the backup fails and keeps everything", async () => {
    const fake = fakeRestic();
    const run = (cmd, args) => { const r = fake.run(cmd, args); if (args[0] === "backup") writeFileSync(join(shed, "a.txt"), "edited"); return r; };
    const r = await archive({ path: shed, id: "shed", run: true }, { run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("changed during the backup");
    expect(readManifest()[0].verified).toBe(false);
  });

  test("names with a newline round-trip through the listing", async () => {
    writeFileSync(join(shed, "two\nlines.txt"), "x");
    const r = await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic().run });
    expect(r).toMatchObject({ ok: true, verified: true, files: 3 });
    expect(readFileSync(r.listing, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).path)).toContain("two\nlines.txt");
  });

  test("a failed backup removes nothing and shows neither the repository address nor restic's output", async () => {
    const address = ["s3:https://key", "secret@s3.example.com/bucket"].join(":");
    process.env.RESTIC_REPOSITORY = address;
    const fake = fakeRestic();
    const run = (cmd, args) => (args[0] === "backup" ? { code: 1, stdout: "", stderr: "Fatal: unable to open " + address + ": connection refused" } : fake.run(cmd, args));
    expect(plan({ path: shed }, { run }).repository).toBe("s3");
    const r = await archive({ path: shed, id: "shed", run: true }, { run });
    expect(r).toMatchObject({ ok: false, error: "restic backup failed (network); nothing was removed" });
    expect(JSON.stringify(r)).not.toContain("example.com");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("keeps the manifest and listing private to the user", async () => {
    const r = await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic().run });
    expect(lstatSync(r.listing).mode & 0o777).toBe(0o600);
    expect(lstatSync(dirname(r.listing)).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(root, "gs", "archive", "manifest.jsonl")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(root, "gs", "archive")).mode & 0o777).toBe(0o700);
  });

  test("passes --limit-upload to restic", async () => {
    const { run, calls } = fakeRestic();
    expect((await archive({ path: shed, id: "shed", run: true, limitUpload: 500 }, { run })).ok).toBe(true);
    expect(calls.find((c) => c[1] === "backup").slice(2, 5)).toEqual(["--json", "--limit-upload", "500"]);
  });

  test("won't remove a folder holding unpushed git work", () => {
    mkdirSync(join(shed, ".git"));
    const run = gitStub((args) => ({ code: 0, stdout: args.includes("log") ? "abc1234 wip\n" : "", stderr: "" }));
    expect(plan({ path: shed }, { run })).toMatchObject({ can_remove: false, git_with_unsaved_work: [{ unpushed: 1 }] });
  });

  test("the git guard fails closed and finds detached, bare and deeply nested repositories", () => {
    mkdirSync(join(shed, ".git"));
    expect(gitWork(shed, gitStub(() => ({ code: 128, stdout: "", stderr: "fatal" })))).toMatchObject([{ problem: "git could not check it" }]);
    expect(gitWork(shed, gitStub((args) => ({ code: args.includes("symbolic-ref") ? 1 : 0, stdout: "", stderr: "" })))).toMatchObject([{ problem: "detached HEAD" }]);
    const deep = join(root, "deep", "a", "b", "c", "d", "e", "f", "g", "node_modules", "pkg");
    mkdirSync(join(deep, ".git"), { recursive: true });
    const bare = join(root, "deep", "a", "b", "c", "d", "e", "f", "g", "h", "backup.git");
    for (const d of ["objects", "refs"]) mkdirSync(join(bare, d), { recursive: true });
    writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n");
    const nested = gitWork(join(root, "deep"), gitStub((args) => ({ code: 0, stdout: args.includes("status") ? " M x\n" : "", stderr: "" })));
    expect(nested).toHaveLength(2);
    expect(nested).toContainEqual(expect.objectContaining({ repo: deep, uncommitted: 1 }));
    expect(nested).toContainEqual({ repo: bare, problem: "bare repository" });
  });

  test("refuses an id that is already archived", async () => {
    const { run } = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run });
    expect(plan({ path: shed, id: "shed" }, { run }).error).toContain("already");
  });

  test("a symlinked home is protected by its real path, and so are the gskills and manifest folders", () => {
    const realHome = join(root, "real-home"), linkHome = join(root, "link-home");
    mkdirSync(join(realHome, ".ssh"), { recursive: true });
    symlinkSync(realHome, linkHome);
    const p = protectedPaths(linkHome);
    expect(refusal(realpathSync(linkHome), p)).toContain("is a protected path");
    expect(refusal(realpathSync(join(linkHome, ".ssh")), p)).toContain("is a protected path");
    process.env.GSKILLS_ARCHIVE_MANIFEST = join(root, "records", "manifest.jsonl");
    mkdirSync(join(root, "gs"));
    mkdirSync(join(root, "records"));
    expect(plan({ path: join(root, "gs") }).error).toContain("protected");
    expect(plan({ path: join(root, "records") }).error).toContain("protected");
  });

  test("a failed --run doesn't hold its id: a retry supersedes it, and --list marks unverified records", async () => {
    await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic({ corrupt: "a.txt" }).run });
    expect(list()).toMatchObject([{ id: "shed", unverified: true }]);
    expect(await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic().run })).toMatchObject({ ok: true, verified: true });
    expect(list()).toHaveLength(1);
    expect(list()[0].unverified).toBeUndefined();
  });

  test("--remove re-applies the --protect list given at archive time", async () => {
    const fake = fakeRestic();
    const live = join(root, "live");
    await archive({ path: shed, id: "shed", run: true, protect: [live] }, { run: fake.run });
    expect(readManifest()[0].protect).toEqual([live]);
    symlinkSync(shed, live);
    expect((await remove({ id: "shed" }, { run: fake.run })).error).toContain("protected");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("the listing records permission bits, the top folder's too, and the proof compares them", async () => {
    chmodSync(shed, 0o700);
    chmodSync(join(shed, "a.txt"), 0o600);
    const r = await archive({ path: shed, id: "shed", run: true }, { run: fakeRestic().run });
    expect(r.ok).toBe(true);
    const lines = readFileSync(r.listing, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ path: ".", type: "dir", mode: 0o700 });
    expect(lines).toContainEqual(expect.objectContaining({ path: "a.txt", mode: 0o600 }));
    const loose = await archive({ path: shed, id: "shed-2", run: true }, { run: fakeRestic({ keepModes: false }).run });
    expect(loose.ok).toBe(false);
    expect(loose.error).toContain("differs at .");
  });

  test("refuses when restic's password file, local repository or cache is inside the folder", async () => {
    for (const [k, v] of [["RESTIC_PASSWORD_FILE", join(shed, "pw")], ["RESTIC_REPOSITORY", join(shed, "repo")], ["RESTIC_REPOSITORY", "local:" + join(shed, "repo")], ["RESTIC_CACHE_DIR", join(shed, "sub")]]) {
      const was = process.env[k];
      process.env[k] = v;
      expect(plan({ path: shed }).error).toContain("inside it");
      if (was === undefined) delete process.env[k]; else process.env[k] = was;
    }
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    process.env.RESTIC_CACHE_DIR = join(shed, "sub");
    expect((await remove({ id: "shed" }, { run: fake.run })).error).toContain("restic cache");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("--remove refuses when a file appears while the folder is being hashed", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    let late = false;
    const hash = async (abs) => { if (!late) { late = true; writeFileSync(join(shed, "late.txt"), "new"); } return fileHash(abs); };
    expect((await remove({ id: "shed" }, { run: fake.run, hash })).error).toContain("changed");
    expect(existsSync(join(shed, "late.txt"))).toBe(true);
  });

  test("--remove proves the archive again with a full test restore before deleting", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    fake.snaps.get("c0ffee01").entries.delete(join(realpathSync(shed), "sub", "b.bin"));
    const r = await remove({ id: "shed" }, { run: fake.run });
    expect(r.error).toContain("full test restore");
    expect(existsSync(join(shed, "sub", "b.bin"))).toBe(true);
    expect(fake.calls.filter((c) => c[1] === "restore")).toHaveLength(2);
    expect(readdirSync(join(root, "gs", "archive")).filter((n) => n.startsWith("verify-"))).toEqual([]);
  });

  test("refuses when the password command's program or the storage keys are inside the folder", async () => {
    writeFileSync(join(shed, "pw.sh"), "#!/bin/sh\necho x\n");
    for (const [k, v, what] of [["RESTIC_PASSWORD_COMMAND", join(shed, "pw.sh") + " --quiet", "password_command"], ["AWS_SHARED_CREDENTIALS_FILE", join(shed, "sub", "credentials"), "storage credentials"], ["GOOGLE_APPLICATION_CREDENTIALS", join(shed, "a.txt"), "Google credentials"]]) {
      process.env[k] = v;
      expect(plan({ path: shed }).error).toContain(what === "password_command" ? "RESTIC_PASSWORD_COMMAND" : what);
      delete process.env[k];
    }
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    process.env.RESTIC_PASSWORD_COMMAND = join(shed, "pw.sh");
    expect((await remove({ id: "shed" }, { run: fake.run })).error).toContain("RESTIC_PASSWORD_COMMAND");
    expect(existsSync(join(shed, "pw.sh"))).toBe(true);
  });
});

describe("archive-data: a repository a killed restic left locked", () => {
  // What restic 0.18.0 prints when it finds a dead process's lock: shared after a killed backup, exclusive after a killed check.
  const LOCKED = (how) => "unable to create lock in backend: repository is already locked" + how + " by PID 4207 on host.example by user (UID 1001, GID 1001)\nlock was created at 2026-12-22 14:39:27 (8m31.61s ago)\nstorage ID 15e7e1db\nthe `unlock` command can be used to remove stale locks\n";
  const ADVICE = "(repository locked); once no other backup is using this repository, from this or any other machine, run `restic unlock` and try again; ";
  const lockable = (fake) => {
    const repo = { lock: null, run: (cmd, args) => {
      const blocked = cmd === "restic" && (repo.lock === "exclusive" || (repo.lock === "shared" && args[0] === "check"));
      if (!blocked) return fake.run(cmd, args);
      fake.calls.push([cmd, ...args]);
      return { code: 11, stdout: "", stderr: LOCKED(repo.lock === "exclusive" ? " exclusively" : "") };
    } };
    return repo;
  };

  test("a failed backup, check or removal says how to clear the lock, never clears it, and works once the user has", async () => {
    const fake = fakeRestic(), repo = lockable(fake);
    const go = () => archive({ path: shed, id: "shed", run: true }, { run: repo.run });
    repo.lock = "exclusive";
    expect(await go()).toMatchObject({ ok: false, error: "restic backup failed " + ADVICE + "nothing was removed" });
    repo.lock = "shared";
    expect(await go()).toMatchObject({ ok: false, verified: false, error: "verification failed: restic check failed " + ADVICE + "the local copy is untouched" });
    repo.lock = null;
    expect(await go()).toMatchObject({ ok: true, verified: true });
    for (const lock of ["exclusive", "shared"]) {
      repo.lock = lock;
      const r = await remove({ id: "shed" }, { run: repo.run });
      expect(r.ok).toBe(false);
      expect(r.error).toContain(ADVICE + "the local copy stays");
    }
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
    expect(fake.calls.filter((c) => c.includes("unlock"))).toEqual([]);
  });

  test("a network failure while taking a lock doesn't suggest unlocking", async () => {
    const fake = fakeRestic();
    const run = (cmd, args) => (args[0] === "check" ? { code: 1, stdout: "", stderr: "unable to create lock in backend: Save(<lock/15e7e1db>) returned error: dial tcp: connection refused" } : fake.run(cmd, args));
    expect((await archive({ path: shed, id: "shed", run: true }, { run })).error).toBe("verification failed: restic check failed (network); the local copy is untouched");
  });
});

describe("archive-data: removing safely", () => {
  test("--remove refuses when the hidden folder it moves the data to already exists", async () => {
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
    mkdirSync(shed + ".removing-shed");
    const r = await remove({ id: "shed" }, { run: fake.run });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("already exists");
    expect(readFileSync(join(shed, "a.txt"), "utf8")).toBe("hello");
  });

  test("refuses paths inside a local restic repository or cache at plan and remove", async () => {
    const repoSub = join(root, "repo", "data");
    const cacheDir = join(root, "cache");
    const cacheSub = join(cacheDir, "sub");
    mkdirSync(repoSub, { recursive: true });
    mkdirSync(cacheSub, { recursive: true });
    writeFileSync(join(repoSub, "blob"), "data");
    writeFileSync(join(cacheSub, "idx"), "idx");
    process.env.RESTIC_CACHE_DIR = cacheDir;
    const pRepo = plan({ path: repoSub, id: "in-repo" });
    expect(pRepo.ok).toBe(false);
    expect(pRepo.error).toContain("inside");
    const pCache = plan({ path: cacheSub, id: "in-cache" });
    expect(pCache.ok).toBe(false);
    expect(pCache.error).toContain("inside");
    const fake = fakeRestic();
    await archive({ path: shed, id: "shed-in-repo", run: true }, { run: fake.run });
    process.env.RESTIC_REPOSITORY = join(root, "data");
    const rem = await remove({ id: "shed-in-repo" }, { run: fake.run });
    expect(rem.ok).toBe(false);
    expect(rem.error).toContain("inside");
    expect(existsSync(join(shed, "a.txt"))).toBe(true);
  });

  test("gitWork detects an enclosing dirty git repository for a subfolder or single file", () => {
    const subFile = join(shed, "a.txt");
    const run = (cmd, args) => {
      if (cmd !== "git") return { code: 0, stdout: "", stderr: "" };
      if (args.includes("--show-toplevel")) return { code: 0, stdout: join(root, "data") + "\n", stderr: "" };
      if (args.includes("symbolic-ref")) return { code: 0, stdout: "refs/heads/main\n", stderr: "" };
      if (args.includes("--porcelain")) return { code: 0, stdout: " M shed/a.txt\n", stderr: "" };
      if (args.includes("log")) return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const fileRes = gitWork(subFile, run);
    expect(fileRes.length).toBe(1);
    expect(fileRes[0]).toMatchObject({ uncommitted: 1 });
    const dirRes = gitWork(shed, run);
    expect(dirRes.length).toBe(1);
    expect(dirRes[0]).toMatchObject({ uncommitted: 1 });
  });

  test("gitWork reports unsaved work in a repository and its submodule", async () => {
    const { spawnSync } = await import("node:child_process");
    const g = (cwd, args) => {
      const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
    };
    const subOrigin = join(root, "sub-origin.git");
    const subSeed = join(root, "sub-seed");
    const mainOrigin = join(root, "main-origin.git");
    const repo = join(root, "with-sub");
    for (const d of [subOrigin, subSeed, mainOrigin, repo]) mkdirSync(d, { recursive: true });
    g(subOrigin, ["init", "--bare", "-q", "-b", "main"]);
    g(subSeed, ["init", "-q", "-b", "main"]);
    writeFileSync(join(subSeed, "s.txt"), "s\n");
    g(subSeed, ["add", "."]);
    g(subSeed, ["commit", "-q", "-m", "init"]);
    g(subSeed, ["remote", "add", "origin", subOrigin]);
    g(subSeed, ["push", "-q", "-u", "origin", "main"]);
    g(mainOrigin, ["init", "--bare", "-q", "-b", "main"]);
    g(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "m.txt"), "m\n");
    g(repo, ["add", "."]);
    g(repo, ["commit", "-q", "-m", "init"]);
    g(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", "-b", "main", subOrigin, "sub"]);
    g(repo, ["commit", "-q", "-m", "add sub"]);
    g(repo, ["remote", "add", "origin", mainOrigin]);
    g(repo, ["push", "-q", "-u", "origin", "main"]);
    g(join(repo, "sub"), ["checkout", "-q", "main"]);
    expect(gitWork(repo)).toEqual([]);
    expect(plan({ path: repo }).can_remove).toBe(true);
    writeFileSync(join(repo, "sub", "s.txt"), "changed\n");
    expect(gitWork(repo)).toMatchObject([{ repo: join(repo, "sub"), uncommitted: 1 }]);
    expect(plan({ path: repo }).can_remove).toBe(false);
    writeFileSync(join(repo, "sub", "s.txt"), "s\n");
    writeFileSync(join(repo, "m.txt"), "changed\n");
    expect(gitWork(repo)).toMatchObject([{ repo, uncommitted: 1 }]);
    expect(plan({ path: repo }).can_remove).toBe(false);
  });

  test("parseCliArgs rejects missing or flag-shaped values", () => {
    expect(() => parseCliArgs(["--remove"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["--path", shed, "--protect", "--run"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["--protect"])).toThrow(/requires a value/);
    expect(parseCliArgs(["--path", shed, "--run"])).toMatchObject({ path: shed, run: true });
  });
});

describe("archive-data: a quoted password command", () => {
  test("finds the program a quoted RESTIC_PASSWORD_COMMAND runs", async () => {
    mkdirSync(join(shed, "pw dir"));
    writeFileSync(join(shed, "pw dir", "get"), "#!/bin/sh\necho x\n");
    process.env.RESTIC_PASSWORD_COMMAND = '"' + join(shed, "pw dir", "get") + '" --quiet';
    expect(plan({ path: shed }).error).toContain("RESTIC_PASSWORD_COMMAND");
    process.env.RESTIC_PASSWORD_COMMAND = join(shed, "pw dir", "get").replace(/ /g, "\\ ") + " --quiet";
    expect(plan({ path: shed }).error).toContain("RESTIC_PASSWORD_COMMAND");
    process.env.RESTIC_PASSWORD_COMMAND = '"' + join(shed, "pw dir") + '"/get --quiet';
    expect(plan({ path: shed }).error).toContain("RESTIC_PASSWORD_COMMAND");
  });
});

describe("archive-data: strict manifest consistency with restore-data", () => {
  test("--remove refuses and keeps local source intact when manifest.jsonl contains any malformed JSON line", async () => {
    const { appendFileSync, existsSync } = await import("node:fs");
    const { readManifestStrict } = await import("../../../skills/archive-data/scripts/archive.mjs");
    const { run } = fakeRestic();
    const res = await archive({ path: shed, id: "strict-check", run: true }, { run });
    expect(res.ok).toBe(true);
    appendFileSync(readManifestStrict().file, "{not valid json\n");
    expect(readManifestStrict().invalidLines.length).toBe(1);
    const rem = await remove({ id: "strict-check" }, { run });
    expect(rem.ok).toBe(false);
    expect(rem.error).toContain("malformed JSON");
    expect(existsSync(shed)).toBe(true);
  });

  test("archive and remove insert a newline before appending when manifest lacks a trailing newline", async () => {
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { readManifestStrict } = await import("../../../skills/archive-data/scripts/archive.mjs");
    const { run } = fakeRestic();
    const res1 = await archive({ path: shed, id: "no-nl-1", run: true }, { run });
    expect(res1.ok).toBe(true);
    const mf = readManifestStrict().file;
    writeFileSync(mf, readFileSync(mf, "utf8").replace(/\n+$/, ""));
    const res2 = await archive({ path: shed, id: "no-nl-2", run: true }, { run });
    expect(res2.ok).toBe(true);
    expect(readManifestStrict().invalidLines).toEqual([]);
    writeFileSync(mf, readFileSync(mf, "utf8").replace(/\n+$/, ""));
    const rem = await remove({ id: "no-nl-2" }, { run });
    expect(rem.ok).toBe(true);
    expect(readManifestStrict().invalidLines).toEqual([]);
  });
});
