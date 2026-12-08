import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MARKER, clean, ensure, safeRoot, usage, walk } from "../../../skills/scratch-space/scripts/scratch-space.mjs";

const DAY = 86400000;
const NOW = Date.now();
function old(p, days) { const t = (NOW - days * DAY) / 1000; utimesSync(p, t, t); }

describe("scratch-space", () => {
  test("a folder removed while it is being walked is skipped, not an error", () => {
    const dir = mkdtempSync(join(tmpdir(), "scratch-"));
    expect(walk(join(dir, "already-gone"))).toEqual({ files: [], dirs: [] });
  });

  test("creates the folder with its marker and a task folder", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "scr-")), "scratch");
    const p = ensure(dir, "transcode");
    expect(existsSync(join(dir, MARKER))).toBe(true);
    expect(p).toBe(join(dir, "transcode"));
    expect(() => ensure(dir, "../escape")).toThrow();
    expect(statSync(dir).mode & 0o077).toBe(0);
    expect(statSync(p).mode & 0o077).toBe(0);
  });

  test("won't adopt a folder that already has files without --adopt", () => {
    const dir = mkdtempSync(join(tmpdir(), "scr-"));
    writeFileSync(join(dir, "thesis.docx"), "precious");
    expect(() => ensure(dir)).toThrow(/--adopt/);
    expect(existsSync(join(dir, MARKER))).toBe(false);
    ensure(dir, undefined, { adopt: true });
    expect(existsSync(join(dir, MARKER))).toBe(true);
  });

  test("refuses dangerous roots", () => {
    expect(safeRoot("/")).toMatch(/refusing/);
    expect(safeRoot(homedir())).toMatch(/refusing/);
    expect(safeRoot("/tmp")).toMatch(/refusing/);
    const base = mkdtempSync(join(tmpdir(), "scr-"));
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    expect(safeRoot(join(base, "link"))).toMatch(/symlink/);
    symlinkSync(homedir(), join(base, "home-link"));
    expect(safeRoot(join(base, "home-link"))).toMatch(/refusing/);
  });

  test("an unmarked folder is never cleaned", () => {
    const dir = mkdtempSync(join(tmpdir(), "scr-"));
    writeFileSync(join(dir, "doc.txt"), "keep me");
    old(join(dir, "doc.txt"), 30);
    const r = clean(dir, { maxAgeDays: 3, maxGB: 1 });
    expect(r.ok).toBe(false);
    expect(existsSync(join(dir, "doc.txt"))).toBe(true);
  });

  test("removes old files and empty old folders, keeps new ones, follows no links", () => {
    const base = mkdtempSync(join(tmpdir(), "scr-"));
    const dir = join(base, "scratch");
    ensure(dir, "a");
    ensure(dir, "fresh-empty");
    writeFileSync(join(dir, "a", "old.bin"), "x".repeat(10));
    writeFileSync(join(dir, "a", "new.bin"), "y");
    old(join(dir, "a", "old.bin"), 5);
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "b", "old2.bin"), "z");
    old(join(dir, "b", "old2.bin"), 9);
    const outside = join(base, "precious.txt");
    writeFileSync(outside, "do not touch");
    symlinkSync(outside, join(dir, "link-to-precious"));
    old(join(dir, "b"), 9);
    const dry = clean(dir, { maxAgeDays: 3, maxGB: 1, dryRun: true });
    expect(dry.removed.length).toBe(2);
    expect(existsSync(join(dir, "a", "old.bin"))).toBe(true);
    const r = clean(dir, { maxAgeDays: 3, maxGB: 1 });
    expect(r.removed.sort()).toEqual([join(dir, "a", "old.bin"), join(dir, "b", "old2.bin")].sort());
    expect(existsSync(join(dir, "a", "new.bin"))).toBe(true);
    expect(existsSync(join(dir, "b"))).toBe(false);
    expect(existsSync(join(dir, "fresh-empty"))).toBe(true);
    expect(existsSync(join(dir, MARKER))).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  test("--fit deletes oldest first until under the size limit", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "scr-")), "scratch");
    ensure(dir);
    for (const n of ["1.bin", "2.bin", "3.bin"]) writeFileSync(join(dir, n), Buffer.alloc(1000));
    const listed = walk(dir).files.map((f) => f.path);
    listed.forEach((p, i) => old(p, i));
    const r = clean(dir, { maxAgeDays: 3, maxGB: 1500 / 1073741824, fit: true });
    expect(r.removed).toEqual([listed[2], listed[1]]);
    expect(r.overCap).toBe(false);
    expect(existsSync(listed[0])).toBe(true);
    expect(usage(dir).files).toBe(1);
  });

  test("--fit breaks a tie in age by path, whatever order the folder lists them in", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "scr-")), "scratch");
    ensure(dir);
    for (const n of ["c.bin", "a.bin", "b.bin"]) { writeFileSync(join(dir, n), Buffer.alloc(1000)); old(join(dir, n), 1); }
    const r = clean(dir, { maxAgeDays: 3, maxGB: 1500 / 1073741824, fit: true });
    expect(r.removed).toEqual([join(dir, "a.bin"), join(dir, "b.bin")]);
    expect(existsSync(join(dir, "c.bin"))).toBe(true);
  });

  test("rejects blank --days and does not delete fresh files or traverse symlinked directories", async () => {
    const { spawnSync } = await import("node:child_process");
    const { symlinkSync } = await import("node:fs");
    const cli = join(import.meta.dir, "../../../skills/scratch-space/scripts/scratch-space.mjs");
    const base = mkdtempSync(join(tmpdir(), "scr-blank-"));
    const dir = join(base, "scratch");
    ensure(dir);
    writeFileSync(join(dir, "fresh.txt"), "keep");
    const bad = spawnSync("node", [cli, "clean", "--days", ""], { env: { ...process.env, GSKILLS_SCRATCH_DIR: dir }, encoding: "utf8" });
    expect(bad.status).toBe(2);
    expect(existsSync(join(dir, "fresh.txt"))).toBe(true);
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "victim.txt"), "precious");
    old(join(outside, "victim.txt"), 30);
    symlinkSync(outside, join(dir, "linkdir"));
    clean(dir, { maxAgeDays: 1, maxGB: 1 });
    expect(existsSync(join(outside, "victim.txt"))).toBe(true);

    // --fit still leaves fresh files alone when under maxGB and records inode identity
    const fresh = join(dir, "fresh-keep.txt");
    writeFileSync(fresh, "fresh-data");
    const res = clean(dir, { maxAgeDays: 7, maxGB: 1, fit: true });
    expect(res.ok).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });
});
