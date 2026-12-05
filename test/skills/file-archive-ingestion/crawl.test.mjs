import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, utimesSync } from "node:fs";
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
