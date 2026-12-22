import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archive, remove } from "../../../skills/archive-data/scripts/archive.mjs";
import { find, plan, readManifest, restore } from "../../../skills/restore-data/scripts/restore.mjs";
import { fakeRestic } from "../archive-data/fake-restic.mjs";

let root, shed, fake;
const plenty = () => 1e12;
const KEYS = ["GSKILLS_HOME", "GSKILLS_ARCHIVE_MANIFEST", "GSKILLS_ARCHIVE_PROTECT", "RESTIC_REPOSITORY", "RESTIC_REPOSITORY_FILE", "RESTIC_PASSWORD_FILE"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "restore-"));
  for (const k of KEYS) delete process.env[k];
  process.env.GSKILLS_HOME = join(root, "gs");
  process.env.RESTIC_REPOSITORY = join(root, "repo");
  process.env.RESTIC_PASSWORD_FILE = join(root, "pw");
  shed = join(root, "data", "shed");
  mkdirSync(join(shed, "sub"), { recursive: true });
  writeFileSync(join(shed, "a.txt"), "hello");
  writeFileSync(join(shed, "sub", "b.bin"), "x".repeat(5000));
  symlinkSync("a.txt", join(shed, "link"));
  fake = fakeRestic();
  await archive({ path: shed, id: "shed-prototype", title: "Garden shed prototype", aliases: ["tool library app"], run: true }, { run: fake.run });
  await remove({ id: "shed-prototype" }, { run: fake.run });
});
afterEach(() => { for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

describe("restore-data", () => {
  test("finds an item by plain words and says when nothing, several or only part match", () => {
    const items = [{ id: "shed-prototype", title: "Garden shed prototype", aliases: ["tool library app"], path: "/d/shed" }, { id: "photos-2019", title: "Photos 2019", path: "/d/photos" }, { id: "photos-2020", title: "Photos 2020", path: "/d/photos2" }];
    expect(find("bring back the tool library app", items)).toMatchObject({ status: "found", item: { id: "shed-prototype" } });
    expect(find("restore the photos", items)).toMatchObject({ status: "ambiguous", candidates: ["photos-2019", "photos-2020"] });
    expect(find("where did the tax returns go", items).status).toBe("not-found");
  });

  test("a partial match lists the candidates and stops instead of picking one", () => {
    const items = [{ id: "photos-2019", title: "Photos 2019", path: "/d/photos" }, { id: "photos-2020", title: "Photos 2020", path: "/d/photos2" }];
    expect(find("photos from the 2019 vacation", items)).toEqual({ status: "partial", candidates: ["photos-2019"] });
    expect(plan({ query: "photos from the 2019 vacation" }, { items, free: plenty })).toMatchObject({ ok: false, status: "partial", candidates: ["photos-2019"] });
  });

  test("a dry run restores nothing", async () => {
    const r = await restore({ query: "garden shed" }, { run: fake.run, free: plenty });
    expect(r).toMatchObject({ ok: true, dry_run: true, item: "shed-prototype", target: shed, removed_from_source: true });
    expect(existsSync(shed)).toBe(false);
  });

  test("restores to the original place with every entry checked", async () => {
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty });
    expect(r).toMatchObject({ ok: true, files_verified: 2, restored_to: shed });
    expect(readFileSync(join(shed, "sub", "b.bin"), "utf8")).toBe("x".repeat(5000));
    expect(readlinkSync(join(shed, "link"))).toBe("a.txt");
    expect(readdirSync(join(root, "data"))).toEqual(["shed"]);
    expect(readManifest()[0]).toMatchObject({ removed: false, restores: [{ verified: 2 }] });
    expect(lstatSync(shed).mode & 0o7777).toBe(JSON.parse(readFileSync(readManifest()[0].listing, "utf8").split("\n")[0]).mode);
  });

  test("a 0700 folder comes back 0700, and modes are checked against the listing", async () => {
    const priv = join(root, "data", "private");
    mkdirSync(priv);
    chmodSync(priv, 0o700);
    writeFileSync(join(priv, "key.txt"), "k");
    chmodSync(join(priv, "key.txt"), 0o600);
    await archive({ path: priv, id: "private", run: true }, { run: fake.run });
    await remove({ id: "private" }, { run: fake.run });
    const loose = fakeRestic({ keepModes: false });
    for (const [k, v] of fake.snaps) loose.snaps.set(k, v);
    const bad = await restore({ id: "private", run: true }, { run: loose.run, free: plenty });
    expect(bad.ok).toBe(false);
    expect(existsSync(priv)).toBe(false);
    expect(await restore({ id: "private", run: true }, { run: fake.run, free: plenty })).toMatchObject({ ok: true, files_verified: 1 });
    expect(lstatSync(priv).mode & 0o7777).toBe(0o700);
    expect(lstatSync(join(priv, "key.txt")).mode & 0o7777).toBe(0o600);
  });

  test("a failed move puts every moved entry back, removes the target and says the staged copy is complete", async () => {
    let n = 0;
    const rename = (a, b) => { if (++n === 2) throw Object.assign(new Error("disk error"), { code: "EIO" }); renameSync(a, b); };
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty, rename });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("staged copy is complete");
    expect(existsSync(shed)).toBe(false);
    expect(readdirSync(join(r.staged, shed)).sort()).toEqual(["a.txt", "link", "sub"]);
  });

  test("refuses a record with no numeric size instead of skipping the space check", () => {
    const items = readManifest().map((r) => ({ ...r, bytes: undefined }));
    expect(plan({ id: "shed-prototype" }, { items, free: plenty })).toMatchObject({ ok: false, error: expect.stringContaining("no size") });
  });

  test("never writes over something that exists", async () => {
    mkdirSync(shed);
    expect(await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty })).toMatchObject({ ok: false, status: "exists" });
  });

  test("a dangling symlink at the target counts as something there", async () => {
    symlinkSync(join(root, "nowhere"), shed);
    expect(await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty })).toMatchObject({ ok: false, status: "exists" });
    expect(lstatSync(shed).isSymbolicLink()).toBe(true);
  });

  test("a target created while restic runs is left alone and the checked copy stays staged", async () => {
    const run = (cmd, args) => { const r = fake.run(cmd, args); mkdirSync(shed); return r; };
    const r = await restore({ id: "shed-prototype", run: true }, { run, free: plenty });
    expect(r).toMatchObject({ ok: false, status: "exists" });
    expect(r.error).toContain(r.staged);
    expect(readdirSync(shed)).toEqual([]);
    expect(readFileSync(join(r.staged, shed, "a.txt"), "utf8")).toBe("hello");
  });

  test("a target that appears during the final move is left alone and the checked copy goes back to staging", async () => {
    const rename = (a, b) => { if (b === shed) writeFileSync(join(shed, "theirs.txt"), "new"); renameSync(a, b); };
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty, rename });
    expect(r).toMatchObject({ ok: false, status: "exists" });
    expect(readdirSync(shed)).toEqual(["theirs.txt"]);
    expect(readFileSync(join(r.staged, shed, "a.txt"), "utf8")).toBe("hello");
  });

  test("an empty folder made at the target just before the final move is never replaced", async () => {
    let theirs = false;
    const rename = (a, b) => { if (b === shed) { try { mkdirSync(shed); theirs = true; } catch {} } renameSync(a, b); };
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty, rename });
    expect(theirs && r.ok).toBe(false);
    if (r.ok) expect(readFileSync(join(shed, "a.txt"), "utf8")).toBe("hello");
  });

  test("a restore that stops at the final move removes its claim on the target", async () => {
    const rename = (a, b) => { if (b === shed) throw Object.assign(new Error("disk error"), { code: "EIO" }); renameSync(a, b); };
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty, rename });
    expect(r.ok).toBe(false);
    expect(existsSync(shed)).toBe(false);
    expect(readFileSync(join(r.staged, shed, "a.txt"), "utf8")).toBe("hello");
  });

  test("a hidden folder left by a killed restore does not block a retry", async () => {
    mkdirSync(join(root, "data", ".shed.restoring-" + process.pid));
    expect(await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty })).toMatchObject({ ok: true });
    expect(readFileSync(join(shed, "a.txt"), "utf8")).toBe("hello");
  });

  test("the folder has its archived permissions before it appears at the target", async () => {
    chmodSync(join(root, "data"), 0o755);
    let modeAtRename = null;
    const rename = (a, b) => { if (b === shed) modeAtRename = lstatSync(a).mode & 0o777; renameSync(a, b); };
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty, rename });
    expect(r.ok).toBe(true);
    expect(modeAtRename).toBe(lstatSync(shed).mode & 0o777);
    expect(modeAtRename).not.toBe(0o700);
  });

  test("a single archived file is restored by a hard-link claim", async () => {
    const one = join(root, "data", "notes.txt");
    writeFileSync(one, "one file");
    await archive({ path: one, id: "notes", run: true }, { run: fake.run });
    await remove({ id: "notes" }, { run: fake.run });
    expect(await restore({ id: "notes", run: true }, { run: fake.run, free: plenty })).toMatchObject({ ok: true, files_verified: 1 });
    expect(readFileSync(one, "utf8")).toBe("one file");
  });

  test("restores into another folder when asked", async () => {
    const r = await restore({ id: "shed-prototype", to: join(root, "scratch"), run: true }, { run: fake.run, free: plenty });
    expect(r.restored_to).toBe(join(root, "scratch", "shed"));
    expect(readManifest()[0].removed).toBe(true);
  });

  test("refuses without enough free space", () => {
    expect(plan({ id: "shed-prototype" }, { free: () => 10 })).toMatchObject({ ok: false, status: "no-space" });
  });

  test("a checksum mismatch moves nothing and keeps the staged copy to inspect", async () => {
    const bad = fakeRestic({ corrupt: "b.bin" });
    bad.snaps.set("c0ffee01", fake.snaps.get("c0ffee01"));
    const r = await restore({ id: "shed-prototype", run: true }, { run: bad.run, free: plenty });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("sub/b.bin");
    expect(existsSync(r.staged)).toBe(true);
    expect(existsSync(shed)).toBe(false);
  });

  test("a symlink restored with a different target is caught", async () => {
    const bad = fakeRestic({ corrupt: "link" });
    bad.snaps.set("c0ffee01", fake.snaps.get("c0ffee01"));
    const r = await restore({ id: "shed-prototype", run: true }, { run: bad.run, free: plenty });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("at link");
    expect(existsSync(shed)).toBe(false);
  });

  test("won't call a restore verified when the record has no tree digest", async () => {
    const items = readManifest().map((r) => ({ ...r, tree_sha256: undefined }));
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, items, free: plenty });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("can't be verified");
    expect(existsSync(r.staged)).toBe(true);
    expect(existsSync(shed)).toBe(false);
  });

  test("names with a newline come back and are checked", async () => {
    const odd = join(root, "data", "odd");
    mkdirSync(odd);
    writeFileSync(join(odd, "two\nlines.txt"), "x");
    await archive({ path: odd, id: "odd", run: true }, { run: fake.run });
    await remove({ id: "odd" }, { run: fake.run });
    expect(await restore({ id: "odd", run: true }, { run: fake.run, free: plenty })).toMatchObject({ ok: true, files_verified: 1 });
    expect(readFileSync(join(odd, "two\nlines.txt"), "utf8")).toBe("x");
  });

  test("restores a folder whose name has glob characters in it", async () => {
    const odd = join(root, "data", "photos [2019]");
    mkdirSync(odd, { recursive: true });
    writeFileSync(join(odd, "a.jpg"), "jpeg");
    await archive({ path: odd, id: "photos-2019", run: true }, { run: fake.run });
    await remove({ id: "photos-2019" }, { run: fake.run });
    expect(existsSync(odd)).toBe(false);
    const r = await restore({ id: "photos-2019", run: true }, { run: fake.run, free: plenty });
    expect(r).toMatchObject({ ok: true, files_verified: 1, restored_to: odd });
    expect(readFileSync(join(odd, "a.jpg"), "utf8")).toBe("jpeg");
  });
});

describe("restore-data: an interrupted move", () => {
  test("nothing is at the target until the whole copy is in place, so a stop part way leaves no partial folder", async () => {
    const seen = [];
    const rename = (a, b) => { seen.push(existsSync(shed) ? readdirSync(shed).length : -1); renameSync(a, b); };
    const r = await restore({ id: "shed-prototype", run: true }, { run: fake.run, free: plenty, rename });
    expect(r.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.slice(0, -1).every((x) => x === -1)).toBe(true);
    expect(seen.at(-1)).toBe(0);
    expect(readdirSync(shed).sort()).toEqual(["a.txt", "link", "sub"]);
    expect(readdirSync(join(root, "data")).filter((n) => n.startsWith("."))).toEqual([]);
  });
});

test("loop1: keeps single-char tokens, expands intent stop words, and restores read-only archived directory cleanly", async () => {
  const items = [{ id: "phase-1-shed", title: "Phase 1 Shed", path: "/d/shed" }];
  expect(find("unarchive phase 1 shed", items)).toMatchObject({ status: "found", item: { id: "phase-1-shed" } });
  const ro = join(root, "data", "ro-dir");
  mkdirSync(ro);
  writeFileSync(join(ro, "doc.txt"), "read only dir file");
  chmodSync(ro, 0o500);
  try {
    await archive({ path: ro, id: "ro-dir", run: true }, { run: fake.run });
    await remove({ id: "ro-dir" }, { run: fake.run });
  } finally { if (existsSync(ro)) try { chmodSync(ro, 0o700); } catch {} }
  const r = await restore({ id: "ro-dir", run: true }, { run: fake.run, free: plenty });
  expect(r).toMatchObject({ ok: true, files_verified: 1, restored_to: ro });
  expect(readFileSync(join(ro, "doc.txt"), "utf8")).toBe("read only dir file");
  chmodSync(ro, 0o700);
});

test("loop2: STOP handles backup nouns, parseArgs rejects empty --to, malformed manifest and verified:false fail closed, and stageSubpath blocks traversal", async () => {
  const { parseArgs, stageSubpath } = await import("../../../skills/restore-data/scripts/restore.mjs");
  expect(find("restore garden shed from my restic backup", [{ id: "shed-prototype", title: "Garden shed prototype", path: "/d/shed" }])).toMatchObject({ status: "found", item: { id: "shed-prototype" } });
  expect(() => parseArgs(["--id", "x", "--to", ""])).toThrow(/non-empty/);
  expect(() => stageSubpath("/tmp/stage", "../../../etc/passwd")).toThrow(/escapes/);
  const items = readManifest().map((r) => ({ ...r, verified: false }));
  expect(plan({ id: "shed-prototype" }, { items, free: plenty })).toMatchObject({ ok: false, status: "failed", error: expect.stringContaining("verified: false") });
  expect(plan({ id: "shed-prototype", allowUnverified: true }, { items, free: plenty })).toMatchObject({ ok: true, required_bytes: expect.any(Number), available_bytes: expect.any(Number) });
  const badMan = join(root, "bad-manifest.jsonl");
  writeFileSync(badMan, "{not json\n");
  expect(plan({ id: "shed-prototype" }, { manifestFile: badMan, free: plenty })).toMatchObject({ ok: false, status: "failed", invalid_lines: [1] });
  const missingMan = join(root, "does-not-exist.jsonl");
  expect(plan({ id: "shed-prototype" }, { manifestFile: missingMan, free: plenty })).toMatchObject({ ok: false, status: "not-found", manifest_missing: true });
});

test("loop3: blocks flag-like snapshot ids, rejects unknown verified state & dangling --to symlink, expands STOP words, and warns on missing tree_sha256", () => {
  const items = readManifest();
  const badSnap = items.map((r) => ({ ...r, snapshot: "--password-command=evil" }));
  expect(plan({ id: "shed-prototype" }, { items: badSnap, free: plenty })).toMatchObject({ ok: false, status: "failed", error: expect.stringContaining("invalid restic snapshot") });
  const unkVer = items.map((r) => { const c = { ...r }; delete c.verified; return c; });
  expect(plan({ id: "shed-prototype" }, { items: unkVer, free: plenty })).toMatchObject({ ok: false, status: "failed", error: expect.stringContaining("verified: true") });
  const noDigest = items.map((r) => ({ ...r, tree_sha256: undefined }));
  expect(plan({ id: "shed-prototype" }, { items: noDigest, free: plenty })).toMatchObject({ ok: true, verifiable: false });
  const dangling = join(root, "dangling-to");
  symlinkSync(join(root, "nonexistent-target"), dangling);
  expect(plan({ id: "shed-prototype", to: dangling }, { items, free: plenty })).toMatchObject({ ok: false, status: "failed", error: expect.stringContaining("dangling symlink") });
  expect(find("find where my archived shed project went", items)).toMatchObject({ status: "found", item: { id: "shed-prototype" } });
});

test("review fix: BOM manifest parses identically in archive and restore, and restore inserts a newline when manifest lacks trailing newline", async () => {
  const { readManifestStrict: archiveReadStrict } = await import("../../../skills/archive-data/scripts/archive.mjs");
  const { readManifestStrict: restoreReadStrict, restore } = await import("../../../skills/restore-data/scripts/restore.mjs");
  const mf = restoreReadStrict().file;
  const orig = readFileSync(mf, "utf8");
  writeFileSync(mf, "\uFEFF" + orig.replace(/\n+$/, ""));
  expect(archiveReadStrict(mf).invalidLines).toEqual([]);
  expect(restoreReadStrict(mf).invalidLines).toEqual([]);
  const dst = join(root, "bom-out");
  mkdirSync(dst, { recursive: true });
  const r = await restore({ id: "shed-prototype", to: dst, run: true }, { run: fake.run, free: plenty });
  expect(r.ok).toBe(true);
  expect(restoreReadStrict(mf).invalidLines).toEqual([]);
  expect(archiveReadStrict(mf).invalidLines).toEqual([]);
});

test("review fix: accepts legacy leading-hyphen date-only manifest IDs via CLI and plan while rejecting traversal", async () => {
  const { parseArgs } = await import("../../../skills/restore-data/scripts/restore.mjs");
  expect(parseArgs(["--id", "-2026-11-22", "--run"])).toMatchObject({ id: "-2026-11-22", run: true });
  expect(parseArgs(["--id=-2026-11-22-2"])).toMatchObject({ id: "-2026-11-22-2" });
  expect(() => parseArgs(["--id", "--run"])).toThrow(/non-empty value/);
  const items = readManifest().map((r) => ({ ...r, id: "-2026-11-22" }));
  expect(plan({ id: "-2026-11-22" }, { items, free: plenty })).toMatchObject({ ok: true, item: "-2026-11-22" });
  const bad = readManifest().map((r) => ({ ...r, id: "../escape" }));
  expect(plan({ id: "../escape" }, { items: bad, free: plenty })).toMatchObject({ ok: false, status: "failed" });
});
