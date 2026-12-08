import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

describe("resolve-dont-report-gaps skill contract", () => {
  test("declares owner audience, secret redaction, 0600 backup, and working git rename detection", () => {
    const skill = readFileSync(join(REPO, "skills", "resolve-dont-report-gaps", "SKILL.md"), "utf8");
    expect(skill).toContain("audience: owner");
    expect(skill).toContain("0600");
    expect(skill).toContain("value redacted");
    expect(skill).toContain("git log -M --diff-filter=R");

    const rows = readFileSync(join(REPO, "skills", "resolve-dont-report-gaps", "routing-eval.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    expect(rows.filter((r) => r.expected_skill === "resolve-dont-report-gaps").length).toBeGreaterThanOrEqual(4);
    expect(rows.filter((r) => r.expected_skill === null).length).toBeGreaterThanOrEqual(1);

    const dir = mkdtempSync(join(tmpdir(), "rdrg-rename-"));
    try {
      const git = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      git(["init", "-q"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      mkdirSync(join(dir, "a"));
      mkdirSync(join(dir, "b"));
      writeFileSync(join(dir, "a", "old.txt"), "hello world\n");
      git(["add", "."]);
      git(["commit", "-qm", "init"]);
      git(["mv", "a/old.txt", "b/new.txt"]);
      git(["commit", "-qm", "move"]);
      const log = git(["log", "-M", "--diff-filter=R", "--name-status", "--format=%h", "--", "."]);
      expect(log.status).toBe(0);
      expect(log.stdout).toContain("a/old.txt");
      expect(log.stdout).toContain("b/new.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolve-dont-report-gaps Loop 3 regression guards", () => {
  test("finds cross-dir renames from a subdirectory, creates 0600 out-of-tree backups, handles apostrophes safely, and passes resolver checks", async () => {
    const { statSync, cpSync } = await import("node:fs");
    const { buildSkillIndex, resolveSkills } = await import("../../../lib/core/resolver.js");
    const dir = mkdtempSync(join(tmpdir(), "rdrg-loop3-"));
    try {
      const repoDir = join(dir, "repo");
      mkdirSync(repoDir);
      const git = (args, cwd = repoDir) => spawnSync("git", args, { cwd, encoding: "utf8" });
      git(["init", "-q"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      mkdirSync(join(repoDir, "config"));
      mkdirSync(join(repoDir, "shared"));
      writeFileSync(join(repoDir, "config", "feed.json"), '{"url":"old"}\n');
      git(["add", "."]);
      git(["commit", "-qm", "init"]);
      git(["mv", "config/feed.json", "shared/feed.json"]);
      git(["commit", "-qm", "move across dirs"]);

      // Running from subdirectory config/ with -- ":/" finds the cross-directory rename
      mkdirSync(join(repoDir, "config"), { recursive: true });
      const log = git(["log", "-M", "--diff-filter=R", "--name-status", "--format=%h", "-n", "500", "--", ":/"], join(repoDir, "config"));
      expect(log.status).toBe(0);
      expect(log.stdout).toContain("config/feed.json");
      expect(log.stdout).toContain("shared/feed.json");

      // Backup outside repo with mode 0700 dir / 0600 file
      const backupDir = join(dir, "backups");
      const liveCfg = join(repoDir, "shared", "feed.json");
      const backupFile = join(backupDir, "feed.json.bak-20260412000000-123");
      const bak = spawnSync("bash", ["-c", '(umask 077 && mkdir -p "$1" && install -m 600 -- "$2" "$3")', "_", backupDir, liveCfg, backupFile], { encoding: "utf8" });
      expect(bak.status).toBe(0);
      expect(statSync(backupDir).mode & 0o777).toBe(0o700);
      expect(statSync(backupFile).mode & 0o777).toBe(0o600);

      // Apostrophe-containing stale value search excludes *.bak-* files
      const searchDir = join(dir, "live");
      mkdirSync(searchDir);
      writeFileSync(join(searchDir, "agent.json"), "don't-break-'quotes-val\n");
      writeFileSync(join(searchDir, "agent.json.bak-20260412"), "don't-break-'quotes-val\n");
      const scan = spawnSync("node", ["-e", `
        const fs = require("node:fs"), path = require("node:path");
        const needle = process.argv[1], root = process.argv[2], hits = [];
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
          if (/\.bak-|\.log$/.test(e.name)) continue;
          const p = path.join(root, e.name);
          if (e.isFile() && fs.readFileSync(p, "utf8").includes(needle)) hits.push(p);
        }
        console.log(JSON.stringify(hits));
      `, "--", "don't-break-'quotes-val", searchDir], { encoding: "utf8" });
      expect(scan.status).toBe(0);
      const hits = JSON.parse(scan.stdout);
      expect(hits).toEqual([join(searchDir, "agent.json")]);

      // Resolver check against routing-eval.jsonl
      const fullDir = join(dir, "full");
      const stateRoot = join(dir, "state");
      mkdirSync(fullDir, { recursive: true });
      mkdirSync(stateRoot, { recursive: true });
      const modes = JSON.parse(readFileSync(join(REPO, "brain-modes.json"), "utf8")).skills;
      for (const name of Object.keys(modes)) {
        cpSync(join(REPO, "skills", name), join(fullDir, name), { recursive: true });
      }
      const runtime = {
        hostId: "gskills", hostVersion: "1.0.0",
        rebuildCommandPrefix: ["gskills"], allowedRebuildPrefixes: ["gskills"],
        paths: {
          stateRoot, configFile: join(stateRoot, "config.json"),
          claudeUserSettings: join(dir, ".claude", "settings.json"),
          claudeManagedSettings: [], claudeUserSkillsDir: join(dir, ".claude", "skills"),
          codexHooksFile: join(dir, ".codex", "hooks.json"),
          codexConfigFile: join(dir, ".codex", "config.toml"), codexManagedHooks: [],
        },
      };
      await buildSkillIndex({ catalog: "full", harness: "codex", dirs: [fullDir] }, { runtime });
      const evalRows = readFileSync(join(REPO, "skills", "resolve-dont-report-gaps", "routing-eval.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      for (const row of evalRows) {
        const { output } = await resolveSkills({ message: row.intent, harness: "codex" }, { runtime, catalogs: ["full"], router: false });
        const top = output.suggestions?.[0]?.id ?? null;
        if (row.expected_skill === "resolve-dont-report-gaps") expect(top).toBe("resolve-dont-report-gaps");
        else expect(top).toBe(null);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
