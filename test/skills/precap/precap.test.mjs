import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drift, main, parseStatusZ, template, validate } from "../../../skills/precap/scripts/precap.mjs";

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

describe("precap validation, rename drift, and --base security checks", () => {
  test("rejects leading-dash --base injection, allows git refs/backtick code, supports --check and --stdin, rejects malformed footprint/forks, and tracks both rename endpoints", () => {
    const dir = repo();
    try {
      const pFile = join(dir, "PRECAP.md");
      writeFileSync(pFile, good());
      // Leading-dash --base must exit 2 and never write an output file
      expect(main(["drift", pFile, "--base", "--output=" + join(dir, "pwned")])).toBe(2);
      expect(existsSync(join(dir, "pwned"))).toBe(false);
      // Unknown drift flag must exit 2
      expect(main(["drift", pFile, "--bogus"])).toBe(2);

      // Malformed footprint row & empty Decided by must fail validation
      const badFp = good().replace("- `src/greet.js` (new)", "- `src/greet.js` (new)\n- `src/untagged.js`");
      expect(validate(badFp, { cwd: dir }).ok).toBe(false);
      const badFork = good().replace("- Wording. Decided by: you", "- Wording. Decided by:   ");
      expect(validate(badFork, { cwd: dir }).ok).toBe(false);

      // Backticked <string> type parameter is exempt from placeholder error; --check mode downgrades shrunk lines to notes
      const withGeneric = good()
        .replace("The app printed hello.", "The app printed `Array<string>` cleanly.")
        .replace("src/app.js:1-3", "src/app.js:1-99");
      expect(validate(withGeneric, { cwd: dir }).ok).toBe(false);
      expect(validate(withGeneric, { cwd: dir, checkMode: true }).ok).toBe(true);

      // Stdin validate mode works without a file on disk
      expect(main(["validate", "--stdin", "--workdir", dir, "--json"], { readStdin: () => good() })).toBe(0);

      // parseStatusZ includeRenameOld includes both new and old paths for renames, only new for copies
      expect(parseStatusZ("R  src/new.js\0src/old.js\0C  src/copy.js\0src/orig.js\0", { includeRenameOld: true })).toEqual(["src/new.js", "src/old.js", "src/copy.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("allows verbatim TODO/<tag> in Task, struck-through citations, none forks/assumptions, and rejects empty End state or Verification", () => {
    const dir = repo();
    const revised = good()
      .replace('"add a greeting" means the app prints hello.', '"remove TODO and <span> tags" means cleaning templates.')
      .replace("   Grounded in: `src/app.js:1-3`", "   Grounded in: ~~`src/deleted.js:1`~~ `src/app.js:1-3`")
      .replace("- Wording. Decided by: you", "- none")
      .replace("- [verified] node is installed.", "- none");
    const r = validate(revised, { cwd: dir });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);

    const emptyEnd = good().replace("The app printed hello.\n", "");
    expect(validate(emptyEnd, { cwd: dir }).errors.some((e) => e.message.includes("## End state"))).toBe(true);
    const emptyVerify = good().replace("- `node src/app.js`\n", "");
    expect(validate(emptyVerify, { cwd: dir }).errors.some((e) => e.message.includes("## Verification"))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });


  test("Loop 3 regressions: external XDG PRECAP.md --workdir & path subcommand, fenced code placeholder ignore, deleted check, workdir containment, JSON exit 2", () => {
    const dir = repo();
    const stateRoot = mkdtempSync(join(tmpdir(), "precap-xdg-"));
    try {
      const extFile = join(stateRoot, "PRECAP.md");
      writeFileSync(extFile, good() + "\n```ts\nconst x: Array<string> = []; // TODO inside fence\n```\n");
      // External file with relative Workdir: . works when --workdir points to repo
      expect(main(["validate", extFile, "--workdir", dir, "--json"])).toBe(0);
      expect(main(["drift", extFile, "--workdir", dir, "--json"])).toBe(0);
      // Plan-mode deleted missing file errors; checkMode demotes to note
      const delMissing = good().replace("- `src/greet.js` (new)", "- `src/gone.js` (deleted)");
      expect(validate(delMissing, { cwd: dir }).ok).toBe(false);
      expect(validate(delMissing, { cwd: dir, checkMode: true }).ok).toBe(true);
      // Traversal outside Workdir errors (both lexical .. and symlink escaping Workdir)
      const esc = good().replace("- `src/greet.js` (new)", "- `../outside.txt` (new)");
      expect(validate(esc, { cwd: dir }).ok).toBe(false);
      const extDir = mkdtempSync(join(tmpdir(), "precap-ext-"));
      try {
        writeFileSync(join(extDir, "secret.txt"), "external\n");
        const { symlinkSync } = require("node:fs");
        symlinkSync(extDir, join(dir, "ext-link"));
        const symFp = good().replace("- `src/greet.js` (new)", "- `ext-link/new-file.txt` (new)");
        expect(validate(symFp, { cwd: dir }).ok).toBe(false);
        const symCite = good("ext-link/secret.txt:1");
        expect(validate(symCite, { cwd: dir }).ok).toBe(false);
      } finally {
        rmSync(extDir, { recursive: true, force: true });
      }
      // path subcommand runs cleanly
      expect(main(["path", "my-job", "--workdir", dir])).toBe(0);
      // drift returns verdict
      const d = drift(good(), { cwd: dir, touched: ["src/app.js"] });
      expect(d.verdict).toBe("on path");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
