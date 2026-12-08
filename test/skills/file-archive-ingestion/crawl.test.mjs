import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { classify, crawl, merge, summarize, main } from "../../../skills/file-archive-ingestion/scripts/crawl.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  mkdirSync(join(root, "writing"));
  mkdirSync(join(root, "mail"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "writing", "journal-spring.txt"), "a day at the lake");
  writeFileSync(join(root, "writing", "copy-of-journal.txt"), "a day at the lake");
  writeFileSync(join(root, "mail", "old.mbox"), "From x\n");
  writeFileSync(join(root, "deck.pptx"), "slides");
  writeFileSync(join(root, "photo.jpg"), "jpg");
  writeFileSync(join(root, ".DS_Store"), "x");
  writeFileSync(join(root, ".git", "HEAD"), "ref");
  symlinkSync(join(root, "deck.pptx"), join(root, "link.pptx"));
  return root;
}

test("classify puts personal writing and mail first and system files last", () => {
  expect(classify("journal-2001.txt")).toEqual({ kind: "text", tier: 1 });
  expect(classify("inbox.mbox")).toEqual({ kind: "email", tier: 1 });
  expect(classify("Pitch Deck.pptx")).toEqual({ kind: "office", tier: 2 });
  expect(classify("IMG_0001.HEIC")).toEqual({ kind: "image", tier: 3 });
  expect(classify("movie.mp4")).toEqual({ kind: "media", tier: 4 });
  expect(classify(".DS_Store").tier).toBe(4);
});

test("crawl skips git folders and symlinks, and marks duplicates", async () => {
  const root = fixture();
  const { files, skipped } = await crawl(root);
  const paths = files.map((f) => f.path);
  expect(paths).not.toContain(join(".git", "HEAD"));
  expect(skipped.find((s) => s.reason === "symlink")).toBeTruthy();
  const dup = files.filter((f) => f.duplicate_of);
  expect(dup.length).toBe(1);
  expect(dup[0].status).toBe("skip");
  expect(files.find((f) => f.path === ".DS_Store").status).toBe("skip");
});

test("merge keeps progress for unchanged files and resets changed ones", async () => {
  const root = fixture();
  const first = await crawl(root);
  const prev = { files: first.files.map((f) => (f.path === "deck.pptx" ? { ...f, status: "written", page: "documents/deck.md" } : f.path === "photo.jpg" ? { ...f, status: "written" } : f)) };
  writeFileSync(join(root, "photo.jpg"), "a different photo");
  utimesSync(join(root, "photo.jpg"), new Date(), new Date(Date.now() + 5000));
  const merged = merge(prev, await crawl(root));
  expect(merged.find((f) => f.path === "deck.pptx")).toMatchObject({ status: "written", page: "documents/deck.md" });
  expect(merged.find((f) => f.path === "photo.jpg").status).toBe("pending");
  expect(summarize(merged).total).toBe(merged.length);
  const former = { files: [{ path: "b.txt", size: 1, modified: "m", status: "skip", duplicate_of: "a.txt" }] };
  expect(merge(former, { files: [{ path: "b.txt", size: 1, modified: "m", status: "pending", sha256: "x" }] })[0].status).toBe("pending");
  const cur = { files: [{ path: "c.txt", size: 1, modified: "m", status: "pending", sha256: "new" }] };
  expect(merge({ files: [{ path: "c.txt", size: 1, modified: "m", status: "error", error: "unreadable" }] }, cur)[0].status).toBe("pending");
  expect(merge({ files: [{ path: "c.txt", size: 1, modified: "m", status: "written", sha256: "old", page: "p.md" }] }, cur)[0]).toEqual(cur.files[0]);
});

test("main writes a manifest and reports counts only", async () => {
  const root = fixture();
  const out = mkdtempSync(join(tmpdir(), "work-"));
  const logs = [];
  const orig = console.log;
  console.log = (s) => logs.push(s);
  try { expect(await main([root, "--out", out, "--source", "old-laptop"])).toBe(0); } finally { console.log = orig; }
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  expect(m.source).toBe("old-laptop");
  expect(m.stats.total).toBe(m.files.length);
  expect(logs.join("")).not.toContain("a day at the lake");
});

test("a folder skipped on a later crawl keeps its earlier progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "archive-"));
  const out = mkdtempSync(join(tmpdir(), "work-"));
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "top.txt"), "top");
  writeFileSync(join(root, "sub", "inner.txt"), "inner");
  const log = console.log; console.log = () => {};
  try {
    expect(await main([root, "--out", out])).toBe(0);
    const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    for (const f of m.files) { f.status = "written"; f.page = "notes/" + f.path + ".md"; }
    writeFileSync(join(out, "manifest.json"), JSON.stringify(m));
    expect(await main([root, "--out", out, "--max-depth", "0"])).toBe(0);
  } finally { console.log = log; }
  const after = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  const inner = after.files.find((f) => f.path === "sub/inner.txt");
  expect(inner?.status).toBe("written");
  expect(inner?.page).toBe("notes/sub/inner.txt.md");
  const merged = merge({ files: [{ path: "locked/a.txt", status: "written" }, { path: "gone.txt", status: "written" }] }, { files: [], skipped: [{ path: "locked", reason: "unreadable" }] });
  expect(merged.map((f) => f.path)).toEqual(["locked/a.txt"]);
});

test("loop2: enforces 0700/0600 modes, validates --tier, handles --help, and classifies .enex", async () => {
  const { statSync } = await import("node:fs");
  expect(classify("notes.enex")).toEqual({ kind: "text", tier: 1 });
  expect(await main(["--help"])).toBe(0);
  expect(await main(["next", "--manifest", "/nonexistent", "--tier", "abc"])).toBe(2);
  const root = fixture();
  const out = join(mkdtempSync(join(tmpdir(), "work-perm-")), "sub");
  const log = console.log; console.log = () => {};
  try { expect(await main([root, "--out", out])).toBe(0); } finally { console.log = log; }
  expect(statSync(out).mode & 0o777).toBe(0o700);
  expect(statSync(join(out, "manifest.json")).mode & 0o777).toBe(0o600);
});

test("loop3: --exclude prunes subtrees, PERSONAL uses word boundaries, overlapping --out is refused, and symlink-replaced dirs are retired", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { classify, crawl, merge, main } = await import("../../../skills/file-archive-ingestion/scripts/crawl.mjs");
  expect(classify("newsletter.pdf").tier).toBe(2);
  expect(classify("release-notes.txt").tier).toBe(2);
  expect(classify("diary.md").tier).toBe(1);
  const root = mkdtempSync(join(tmpdir(), "fai-l3-"));
  const out = mkdtempSync(join(tmpdir(), "fai-l3-out-"));
  try {
    mkdirSync(join(root, "Taxes"), { recursive: true });
    mkdirSync(join(root, "Docs"), { recursive: true });
    writeFileSync(join(root, "Taxes", "w2.pdf"), "secret");
    writeFileSync(join(root, "Docs", "plan.md"), "hello");
    const c = await crawl(root, { excludes: ["Taxes"] });
    expect(c.files.map((f) => f.path)).toEqual(["Docs/plan.md"]);
    expect(c.skipped.some((s) => s.path === "Taxes" && s.reason === "excluded")).toBe(true);
    expect(await main([root, "--out", root])).toBe(2);
    const prev = { files: [{ path: "old/a.md", status: "pending", size: 5, modified: "x" }] };
    const cur = { files: [], skipped: [{ path: "old", reason: "symlink" }] };
    expect(merge(prev, cur)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("review fixes: --exclude supports globs, unpacked inside work dir succeeds, and concurrent mark preserves both receipts", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { spawn } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { crawl, main } = await import("../../../skills/file-archive-ingestion/scripts/crawl.mjs");
  const work = mkdtempSync(join(tmpdir(), "fai-rev-"));
  const unpacked = join(work, "unpacked");
  try {
    mkdirSync(join(unpacked, "private", "nested"), { recursive: true });
    mkdirSync(join(unpacked, "notes"), { recursive: true });
    writeFileSync(join(unpacked, "private", "nested", "a.txt"), "secret");
    writeFileSync(join(unpacked, "notes", "keep.md"), "hello world");
    writeFileSync(join(unpacked, "notes", "drop.secret"), "top secret");
    writeFileSync(join(unpacked, "notes", "second.md"), "second doc");

    const c = await crawl(unpacked, { excludes: ["*.secret", "private/**"] });
    expect(c.files.map((f) => f.path).sort()).toEqual(["notes/keep.md", "notes/second.md"]);

    expect(await main([unpacked, "--out", work, "--exclude", "*.secret", "--exclude", "private/**"])).toBe(0);
    expect(await main([unpacked, "--out", join(unpacked, "sub")])).toBe(2);

    const manifestPath = join(work, "manifest.json");
    const script = resolve("skills/file-archive-ingestion/scripts/crawl.mjs");
    const runMark = (rel, page) => new Promise((ok, fail) => {
      const child = spawn(process.execPath, [script, "mark", rel, "--manifest", manifestPath, "--status", "written", "--page", page]);
      child.on("exit", (code) => (code === 0 ? ok(0) : fail(new Error("mark exited " + code))));
      child.on("error", fail);
    });
    await Promise.all([
      runMark("notes/keep.md", "notes/keep"),
      runMark("notes/second.md", "notes/second"),
    ]);
    const finalM = JSON.parse(readFileSync(manifestPath, "utf8"));
    const byPath = new Map(finalM.files.map((f) => [f.path, f]));
    expect(byPath.get("notes/keep.md")?.status).toBe("written");
    expect(byPath.get("notes/keep.md")?.page).toBe("notes/keep");
    expect(byPath.get("notes/second.md")?.status).toBe("written");
    expect(byPath.get("notes/second.md")?.page).toBe("notes/second");

    // Stale lock takeover: an old .lock file is atomically reclaimed without hanging
    const lockPath = manifestPath + ".lock";
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: 1 }) + "\n");
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(lockPath, oldTime, oldTime);
    expect(await main([unpacked, "--out", work])).toBe(0);
    expect(existsSync(lockPath)).toBe(false);

    // Corrupt manifest during crawl returns clean exit code 1 (caught lock error)
    writeFileSync(manifestPath, "{broken json");
    expect(await main([unpacked, "--out", work])).toBe(1);

    // Restoring manifest with an added exclude drops matching files when re-crawling without CLI --exclude
    const seeded = { crawledAt: new Date().toISOString(), source: "t", root: unpacked, excludes: ["*.secret", "private/**", "notes/second.md"], stats: {}, skipped: {}, files: [] };
    writeFileSync(manifestPath, JSON.stringify(seeded));
    expect(await main([unpacked, "--out", work])).toBe(0);
    const rescan = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(rescan.files.map((f) => f.path)).toEqual(["notes/keep.md"]);
    expect(rescan.crawlRev).toBe(1);

    // merge drops newly excluded rows even beneath max-depth skipped directories
    const { withManifestLock } = await import("../../../skills/file-archive-ingestion/scripts/crawl.mjs");
    const prevDeep = { files: [{ path: "deep/secret/a.txt", size: 5, modified: "2026-01-01T00:00:00Z", tier: 2, kind: "text", status: "pending" }, { path: "deep/public/b.txt", size: 5, modified: "2026-01-01T00:00:00Z", tier: 2, kind: "text", status: "pending" }] };
    const curDeep = { files: [], skipped: [{ path: "deep", reason: "max-depth" }] };
    const mergedDeep = merge(prevDeep, curDeep, ["deep/secret/**"]);
    expect(mergedDeep.map((f) => f.path)).toEqual(["deep/public/b.txt"]);

    // ownership-aware lock: first holder never unlinks a newer holder's lock
    await withManifestLock(manifestPath, () => {
      writeFileSync(lockPath, JSON.stringify({ pid: 42, ts: Date.now(), token: "other-holder" }) + "\n");
    });
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe("other-holder");
    const { unlinkSync } = await import("node:fs");
    unlinkSync(lockPath);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
