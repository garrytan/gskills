import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { driftFor, unshelved, unindexed, drift, fix, parseArgs, main } from "../../../skills/brain-librarian/scripts/librarian.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  git(dir, "init", "-q");
  mkdirSync(join(dir, "people"));
  mkdirSync(join(dir, "concepts"));
  writeFileSync(join(dir, "people", "jordan-lee.md"), "---\ntype: person\n---\n# Jordan Lee\n");
  writeFileSync(join(dir, "concepts", "acme.md"), "---\ntype: company\ntitle: Acme\n---\n# Acme\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "seed");
  return dir;
}

function fakeRun(gbrainMissing = new Set(), calls = []) {
  return (cmd, args, cwd) => {
    calls.push([cmd, ...args]);
    if (cmd === "gbrain") return args[0] === "get" && gbrainMissing.has(args[1]) ? { code: 1, out: JSON.stringify({ code: "page_not_found" }) } : { code: 0, out: "" };
    if (cmd === "git" && args[0] === "commit") args = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args];
    try { return { code: 0, out: execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; } catch (e) { return { code: e.status || 1, out: "" }; }
  };
}

test("driftFor flags misfiled, mismatched and outgrown pages", () => {
  expect(driftFor("loose-note.md", "# Loose").map((s) => s.signal)).toContain("root-level-misfiled");
  expect(driftFor("concepts/acme.md", "---\ntype: company\n---\n# Acme").map((s) => s.signal)).toContain("type-folder-mismatch");
  expect(driftFor("sources/jordan.md", "---\ntype: person\n---\nx").map((s) => s.signal)).toContain("source-is-entity");
  expect(driftFor("projects/x/notes.md", "---\ntitle: Notes on pricing\ntype: project\n---\n" + "a".repeat(3200)).map((s) => s.signal)).toEqual(["outgrown-title"]);
  expect(driftFor("projects/x/plan-v0.md", "---\ntype: project\n---\n" + "a".repeat(5200)).map((s) => s.signal)).toEqual(["outgrown-version"]);
  expect(driftFor("projects/x/big.md", "a".repeat(2500)).map((s) => s.signal)).toEqual(["missing-type"]);
  expect(driftFor("people/jordan-lee.md", "---\ntype: person\n---\n# Jordan")).toEqual([]);
});

test("unshelved lists note files not committed, and fix commits only those", () => {
  const dir = repo();
  writeFileSync(join(dir, "people", "sam-park.md"), "# Sam Park\n");
  writeFileSync(join(dir, "scratch.bin"), "x");
  writeFileSync(join(dir, "settings.json"), "{}");
  unlinkSync(join(dir, "people", "jordan-lee.md"));
  const run = fakeRun();
  const report = { unshelved: unshelved(dir, run) };
  expect(report.unshelved.files).toEqual(["people/sam-park.md"]);
  expect(report.unshelved.review.map((r) => r.change).sort()).toEqual(["deleted", "settings or data file"]);
  expect(fix(dir, report, run)).toEqual([{ step: "commit", files: 1, ok: true }]);
  expect(unshelved(dir, run).files).toEqual([]);
  expect(unshelved(dir, run).review.length).toBe(2);
});

test("fix never stages a note with an unresolved merge conflict", () => {
  const dir = repo();
  git(dir, "checkout", "-q", "-b", "other");
  writeFileSync(join(dir, "people", "jordan-lee.md"), "# Jordan Lee, other side\n");
  git(dir, "commit", "-q", "-am", "other");
  git(dir, "checkout", "-q", "-");
  writeFileSync(join(dir, "people", "jordan-lee.md"), "# Jordan Lee, this side\n");
  git(dir, "commit", "-q", "-am", "this");
  try { git(dir, "merge", "-q", "other"); } catch {}
  const run = fakeRun();
  const report = { unshelved: unshelved(dir, run) };
  expect(report.unshelved.files).toEqual([]);
  expect(report.unshelved.review).toEqual([{ path: "people/jordan-lee.md", change: "merge conflict" }]);
  expect(fix(dir, report, run)).toEqual([]);
  expect(execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: dir, encoding: "utf8" }).trim()).toBe("people/jordan-lee.md");
});

test("unindexed samples tracked pages and reports the ones gbrain cannot get", () => {
  const dir = repo();
  const r = unindexed(dir, { sample: 5, seed: 7, run: fakeRun(new Set(["people/jordan-lee"])) });
  expect(r.checked).toBe(2);
  expect(r.missing).toEqual(["people/jordan-lee.md"]);
});

test("taxonomy mode proposes and never moves anything", () => {
  const dir = repo();
  const r = drift(dir, { run: fakeRun() });
  expect(r.proposals).toEqual([{ page: "concepts/acme.md", signal: "type-folder-mismatch", severity: "high", action: "refile", detail: "type company usually lives in companies/" }]);
});

test("main needs a notes folder and exits 1 when problems are found", () => {
  const errs = [], logs = [];
  const oe = console.error, ol = console.log;
  console.error = (s) => errs.push(s); console.log = (s) => logs.push(s);
  try {
    expect(main([], { env: {}, run: fakeRun() })).toBe(2);
    const dir = repo();
    writeFileSync(join(dir, "people", "new.md"), "# New\n");
    expect(main(["--brain", dir, "--sample", "2"], { run: fakeRun() })).toBe(1);
    expect(main(["--taxonomy", "--json"], { env: { BRAIN_DIR: dir }, run: fakeRun() })).toBe(1);
  } finally { console.error = oe; console.log = ol; }
  expect(logs.join("\n")).toContain("written but not committed");
});

test("fix syncs only for pages gbrain confirms missing, then re-checks them", () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  const calls = [];
  let synced = false;
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "git" && args[0] === "ls-files") return { code: 0, out: "people/a.md\npeople/b.md\n" };
    if (cmd === "git") return { code: 0, out: "" };
    if (args[0] === "--version") return { code: 0, out: "gbrain 1" };
    if (args[0] === "sync") { synced = true; return { code: 0, out: "" }; }
    if (args[1] === "people/a") return synced ? { code: 0, out: "{}" } : { code: 1, out: JSON.stringify({ code: "page_not_found" }) };
    return { code: 1, out: JSON.stringify({ code: "auth_failed" }) };
  };
  const report = { unindexed: unindexed(dir, { sample: 5, seed: 3, run }) };
  expect(report.unindexed.missing).toEqual(["people/a.md"]);
  expect(report.unindexed.lookupErrors).toEqual(["people/b.md"]);
  expect(fix(dir, report, run)).toEqual([{ step: "sync", ok: true, stillMissing: 0 }]);
  const onlyErrors = { unindexed: { checked: 1, total: 1, missing: [], lookupErrors: ["people/b.md"] } };
  calls.length = 0;
  expect(fix(dir, onlyErrors, run)).toEqual([]);
  expect(calls.some((c) => c[1] === "sync")).toBe(false);
});

test("the sync it runs on its own never embeds, so it spends nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  const calls = [];
  const run = (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, out: "{}" }; };
  fix(dir, { unindexed: { checked: 1, total: 1, missing: ["people/a.md"], lookupErrors: [] } }, run);
  const sync = calls.find((c) => c[0] === "gbrain" && c[1] === "sync");
  expect(sync).toEqual(["gbrain", "sync", "--no-pull", "--no-embed"]);
});

test("main exits 0 after --fix repairs all uncommitted notes and rejects invalid args", () => {
  const dir = repo();
  writeFileSync(join(dir, "people", "new-note.md"), "# New Note\n");
  const logs = [], errs = [];
  const ol = console.log, oe = console.error;
  console.log = (s) => logs.push(s); console.error = (s) => errs.push(s);
  try {
    expect(main(["--brain", dir, "--fix"], { run: fakeRun() })).toBe(0);
    expect(main(["--brain", dir, "--sample", "nope"], { run: fakeRun() })).toBe(2);
    expect(main(["--brain", dir, "--bogus"], { run: fakeRun() })).toBe(2);
    expect(main(["--brain", dir, "--all", "--json"], { run: fakeRun() })).toBe(1);
  } finally { console.log = ol; console.error = oe; }
  expect(logs[0]).toContain("clean after repairs");
  expect(driftFor("concepts/acme-concept.md", "---\ntype: concept\n---\n" + "a".repeat(5200))).toEqual([]);
  expect(driftFor("companies/acme-seed-round.md", "---\ntype: company\n---\n" + "a".repeat(5200))).toEqual([]);
  expect(() => parseArgs(["--limit", "0"])).toThrow(/positive integer/);
});

test("unshelved routes partially staged and root instruction files to review", () => {
  const dir = repo();
  writeFileSync(join(dir, "AGENTS.md"), "# Agent rules\n");
  writeFileSync(join(dir, "people", "jordan-lee.md"), "# Jordan v1\n");
  git(dir, "add", "people/jordan-lee.md");
  writeFileSync(join(dir, "people", "jordan-lee.md"), "# Jordan v2\n");
  const u = unshelved(dir, fakeRun());
  expect(u.files).toEqual([]);
  expect(u.review).toContainEqual({ path: "AGENTS.md", change: "repository root file" });
  expect(u.review).toContainEqual({ path: "people/jordan-lee.md", change: "partially staged" });
});

test("loop2: --only rejects unapproved files, --page rejects missing paths, meeting under sources/ flags drift, and post-commit sync runs when unindexed present", () => {
  expect(driftFor("sources/q4.md", "---\ntype: meeting\n---\n# Q4\n").some((s) => s.signal === "source-is-entity")).toBe(true);
  expect(() => parseArgs(["--taxonomy", "--fix"])).toThrow(/--all/);
  expect(() => parseArgs(["--page", "a.md"])).toThrow(/--taxonomy/);
  expect(() => parseArgs(["--only", "a.md"])).toThrow(/--fix/);
  const calls = [];
  const stub = (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, out: "" }; };
  const subset = fix("/tmp", { unshelved: { files: ["a.md", "b.md"] }, unindexed: { missing: [] } }, stub, { allowFiles: ["a.md"] });
  expect(subset[0].ok).toBe(true);
  expect(subset[0].files).toBe(1);
  const unknown = fix("/tmp", { unshelved: { files: ["a.md"] }, unindexed: { missing: [] } }, stub, { allowFiles: ["nope.md"] });
  expect(unknown[0].ok).toBe(false);
  expect(unknown[0].error).toContain("nope.md");
  const toctou = fix("/tmp", { unshelved: { files: ["a.md", "b.md"] }, unindexed: { missing: [] } }, stub, { allowFiles: ["a.md"], seenFiles: ["a.md"] });
  expect(toctou[0].ok).toBe(false);
  expect(toctou[0].error).toContain("b.md");
  const synced = fix("/tmp", { unshelved: { files: ["a.md"] }, unindexed: { missing: [] } }, stub, { allowFiles: ["a.md"] });
  expect(synced.some((s) => s.step === "sync" && s.ok === true)).toBe(true);
  expect(calls.some((c) => c[0] === "gbrain" && c[1] === "sync" && c.includes("--no-embed"))).toBe(true);
});

test("loop3: db_only inline comments and fail-closed YAML, symlink ancestor containment on --page, and pre-mutation --page validation", async () => {
  const { symlinkSync, rmSync } = await import("node:fs");
  const { dbOnlyPrefixes } = await import("../../../skills/brain-librarian/scripts/librarian.mjs");
  const dir = repo();
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  try {
    writeFileSync(join(dir, "gbrain.yml"), "storage:\n  db_only: [\"raw/posts\", \"transcripts\"] # keep out of git\n");
    expect(dbOnlyPrefixes(dir)).toEqual({ prefixes: ["raw/posts/", "transcripts/"] });
    writeFileSync(join(dir, "gbrain.yml"), "storage:\n  db_only: [\"unclosed\n");
    expect(dbOnlyPrefixes(dir).error).toContain("malformed");
    expect(unshelved(dir, fakeRun()).error).toContain("malformed");
    unlinkSync(join(dir, "gbrain.yml"));
    writeFileSync(join(outside, "secret.md"), "# Outside\n");
    symlinkSync(outside, join(dir, "linked-dir"));
    const d = drift(dir, { page: "linked-dir/secret.md", run: fakeRun() });
    expect(d.error).toContain("outside");
    writeFileSync(join(dir, "people", "uncommitted.md"), "# Uncommitted\n");
    const calls = [];
    const code = main(["--brain", dir, "--all", "--fix", "--page", "missing.md"], { run: fakeRun(new Set(), calls) });
    expect(code).toBe(2);
    expect(calls.some((c) => c[0] === "git" && c[1] === "commit")).toBe(false);
  } finally { rmSync(outside, { recursive: true, force: true }); }
});
