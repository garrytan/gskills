import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armMismatchProblems, copiesOf, loadoutFor, setsForSkill, type ArmBuild } from "../../runner/src/arms.ts";
import { HERE, REPO } from "../../runner/src/runner.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeToolchain(homeDir: string, version: string): void {
  const binDir = join(homeDir, ".bun", "bin");
  const pkgDir = join(homeDir, ".bun", "install", "global", "node_modules", "gbrain");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "gbrain", version }) + "\n");
  const gbrainShim = [
    "#!/bin/sh",
    "case \"$1\" in",
    "  --version) echo \"gbrain " + version + "\"; exit 0 ;;",
    "  init|import|setup|skills) exit 0 ;;",
    "  bundled-skill) exit 1 ;;",
    "  *) exit 0 ;;",
    "esac",
    "",
  ].join("\n");
  const gbrainBin = join(binDir, "gbrain");
  writeFileSync(gbrainBin, gbrainShim);
  chmodSync(gbrainBin, 0o755);

  const codexBin = join(binDir, "codex");
  writeFileSync(codexBin, "#!/bin/sh\necho \"codex 0.0.1\"\n");
  chmodSync(codexBin, 0o755);
}

describe("optional-set arm installation (build-home.sh + arms.ts)", () => {
  test("setsForSkill resolves default-set and optional-set skills from sets.json", () => {
    expect(setsForSkill("atom-keep-delete")).toEqual(["default"]);
    expect(setsForSkill("qr-code")).toEqual(["default", "documents"]);
    expect(setsForSkill("comedy-punch-up")).toEqual(["default", "comedy"]);
    expect(setsForSkill("nonexistent-skill-slug")).toEqual(["default"]);
  });

  test("loadoutFor carries owning optional sets into full, told, target-absent, and edited arms", () => {
    const opts = {
      skill: "qr-code",
      host: "claude" as const,
      gbrain: "v0.10.0",
      gskills: "0".repeat(40),
      seed: "/seed",
      edited: null,
      maskGbrain: false,
    };
    expect(loadoutFor("untouched", opts).sets).toEqual([]);
    expect(loadoutFor("full", opts).sets).toEqual(["default", "documents"]);
    expect(loadoutFor("told", opts).sets).toEqual(["default", "documents"]);
    expect(loadoutFor("target-absent", opts).sets).toEqual(["default", "documents"]);
  });

  test("armMismatchProblems catches missing target skill on holding arms and leftover skill on absent arms", () => {
    const baseLoadout = {
      schema_version: 1 as const,
      arm: "full" as const,
      gbrain: "v0.10.0",
      host: "claude" as const,
      gskills: "0".repeat(40),
      sets: ["default", "documents"],
      remove: [],
      mask: [],
      replace: null,
      told: null,
      level: 2,
      seed: "/seed",
    };
    const fakeBuild = (hasSkill: boolean): ArmBuild => ({
      key: "abcd1234",
      loadout: baseLoadout,
      home: "/tmp/h",
      image: "gskills-eval-arm:abcd1234",
      gbrain_version: "0.10.0",
      gbrain_tree_sha256: "0".repeat(64),
      home_tree_sha256: "1".repeat(64),
      copies: hasSkill ? [{ path: "/home/agent/.claude/plugins/gskills/skills/qr-code/SKILL.md", dir: "/home/agent/.claude/plugins/gskills/skills/qr-code", loaded: true }] : [],
      skill: hasSkill ? { path: "/home/agent/.claude/plugins/gskills/skills/qr-code/SKILL.md", dir: "/home/agent/.claude/plugins/gskills/skills/qr-code", loaded: true } : null,
    });

    const missing = armMismatchProblems({ before: fakeBuild(false), after: fakeBuild(false) }, { before: "full", after: "target-absent" }, "qr-code");
    expect(missing.length).toBe(1);
    expect(missing[0]!.code).toBe("E_ARM_MISMATCH");

    const leftover = armMismatchProblems({ before: fakeBuild(true), after: fakeBuild(true) }, { before: "full", after: "target-absent" }, "qr-code");
    expect(leftover.length).toBe(1);
    expect(leftover[0]!.code).toBe("E_ARM_MISMATCH");

    const clean = armMismatchProblems({ before: fakeBuild(true), after: fakeBuild(false) }, { before: "full", after: "target-absent" }, "qr-code");
    expect(clean).toEqual([]);
  });

  test("build-home.sh installs an optional-set skill via real install.mjs in full arm and removes it in target-absent arm", () => {
    const root = makeTempDir("gskills-build-home-");
    try {
      const fullHome = join(root, "home-full");
      const absentHome = join(root, "home-absent");
      const seedDir = join(root, "seed");
      mkdirSync(seedDir, { recursive: true });
      writeFileSync(join(seedDir, "note.md"), "# Seed note\n\nOffline synthetic seed.\n");

      makeFakeToolchain(fullHome, "0.10.0");
      const fullRes = spawnSync("sh", [join(HERE, "arms", "build-home.sh")], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          BUILD_SKIP_GBRAIN_INSTALL: "1",
          BUILD_HOME_DIR: fullHome,
          BUILD_SRC_GSKILLS: REPO,
          BUILD_SEED_DIR: seedDir,
          BUILD_TMP_GSKILLS: join(root, "tmp-full"),
          BUILD_MASKER_JS: join(HERE, "arms", "mask-gbrain.mjs"),
          GBRAIN_TAG: "v0.10.0",
          HARNESS: "codex",
          GSKILLS: "1",
          TARGET_SKILL: "comedy-punch-up",
          LEVEL: "2",
        },
        timeout: 30_000,
      });
      expect(fullRes.status).toBe(0);
      expect(fullRes.stdout).toContain("sets: default comedy");
      expect(copiesOf(fullHome, "comedy-punch-up").length).toBeGreaterThanOrEqual(1);
      expect(copiesOf(fullHome, "atom-keep-delete").length).toBeGreaterThanOrEqual(1);

      makeFakeToolchain(absentHome, "0.10.0");
      const absentRes = spawnSync("sh", [join(HERE, "arms", "build-home.sh")], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          BUILD_SKIP_GBRAIN_INSTALL: "1",
          BUILD_HOME_DIR: absentHome,
          BUILD_SRC_GSKILLS: REPO,
          BUILD_SEED_DIR: seedDir,
          BUILD_TMP_GSKILLS: join(root, "tmp-absent"),
          BUILD_MASKER_JS: join(HERE, "arms", "mask-gbrain.mjs"),
          GBRAIN_TAG: "v0.10.0",
          HARNESS: "codex",
          GSKILLS: "1",
          SETS: "default comedy",
          TARGET_SKILL: "comedy-punch-up",
          REMOVE: "comedy-punch-up",
          LEVEL: "2",
        },
        timeout: 30_000,
      });
      expect(absentRes.status).toBe(0);
      expect(copiesOf(absentHome, "comedy-punch-up")).toEqual([]);
      expect(copiesOf(absentHome, "atom-keep-delete").length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
