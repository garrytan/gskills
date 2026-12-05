import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drift, parseStatusZ, template, validate } from "../../../skills/precap/scripts/precap.mjs";

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "precap-test-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "app.js"), "a\nb\nc\n");
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "start");
  return dir;
}

const good = (cite = "src/app.js:1-3") => [
  "# Precap: add a greeting",
  "",
  "Workdir: .",
  "",
  "## Task",
  '"add a greeting" means the app prints hello.',
  "## End state",
  "The app printed hello.",
  "## Path",
  "1. Added the greeting.",
  "   Grounded in: `" + cite + "`",
  "   Checkpoint: node src/app.js prints hello.",
  "## Footprint",
  "- `src/app.js` (modified)",
  "- `src/greet.js` (new)",
  "## Verification",
  "- `node src/app.js`",
  "## Forks",
  "- Wording. Decided by: you",
  "## Not done",
  "- No translations.",
  "## Assumptions",
  "- [verified] node is installed.",
  "## Drift signals",
  "- A failed check stays unfinished.",
  "## Revisions",
  "",
].join("\n");

describe("precap", () => {
  test("the template is not a valid precap until it is filled in", () => {
    const dir = repo();
    const r = validate(template(), { cwd: dir });
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => e.message.includes("placeholder"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a grounded precap is valid", () => {
    const dir = repo();
    const r = validate(good(), { cwd: dir });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.steps).toBe(1);
    expect(r.footprint).toBe(2);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a citation past the end of the file or to a missing file fails", () => {
    const dir = repo();
    expect(validate(good("src/app.js:2-40"), { cwd: dir }).errors.some((e) => e.message.includes("which has 3 lines"))).toBe(true);
    expect(validate(good("src/missing.js:1"), { cwd: dir }).errors.some((e) => e.message.includes("does not exist"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("missing sections, checkpoints, fork owners and assumption tags are errors", () => {
    const dir = repo();
    const text = good().replace("   Checkpoint: node src/app.js prints hello.\n", "").replace(" Decided by: you", "").replace("[verified] ", "").replace("## Not done\n- No translations.\n", "");
    const messages = validate(text, { cwd: dir }).errors.map((e) => e.message).join("\n");
    expect(messages).toContain("missing section ## Not done");
    expect(messages).toContain("has no Checkpoint");
    expect(messages).toContain("fork has no Decided by:");
    expect(messages).toContain("not tagged [verified]");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a new file that now exists is progress, not an error", () => {
    const dir = repo();
    writeFileSync(join(dir, "src", "greet.js"), "x\n");
    const r = validate(good(), { cwd: dir });
    expect(r.ok).toBe(true);
    expect(r.notes.some((n) => n.message.includes("src/greet.js is marked new"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("git status names with spaces, quotes and renames are read whole", () => {
    expect(parseStatusZ("?? src/a b.js\0R  new name.js\0old -> name.js\0 M caf\u00e9.md\0")).toEqual(["src/a b.js", "new name.js", "caf\u00e9.md"]);
  });

  test("line citations to extensionless files are checked", () => {
    const dir = repo();
    writeFileSync(join(dir, "Makefile"), "all:\n");
    expect(validate(good("Makefile:5"), { cwd: dir }).errors.some((e) => e.message.includes("which has 1 lines"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test("drift sorts predicted and unpredicted changes", () => {
    const dir = repo();
    writeFileSync(join(dir, "src", "app.js"), "changed\n");
    writeFileSync(join(dir, "src", "extra.js"), "x\n");
    writeFileSync(join(dir, "notes.txt"), "x\n");
    const r = drift(good(), { cwd: dir });
    expect(r.done).toEqual(["src/app.js"]);
    expect(r.pending).toEqual(["src/greet.js"]);
    expect(r.unpredicted).toEqual(["src/extra.js"]);
    expect(r.outOfScope).toEqual(["notes.txt"]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("drift reads paths relative to a Workdir inside the repository", () => {
    const dir = repo();
    mkdirSync(join(dir, "pkg", "src"), { recursive: true });
    writeFileSync(join(dir, "pkg", "src", "a.js"), "a\n");
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-qm", "pkg"], { cwd: dir, stdio: "ignore" });
    writeFileSync(join(dir, "pkg", "src", "a.js"), "changed\n");
    writeFileSync(join(dir, "src", "app.js"), "changed\n");
    const r = drift("Workdir: pkg\n\n## Footprint\n- `src/a.js` (modified)\n", { cwd: dir });
    expect(r.done).toEqual(["src/a.js"]);
    expect(r.pending).toEqual([]);
    expect(r.outOfScope).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});
