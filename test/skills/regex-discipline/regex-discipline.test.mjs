import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");

describe("regex-discipline skill contract", () => {
  test("declares exec tool, advisory/corpus/ReDoS boundaries, and valid strict JSONL routing fixtures", () => {
    const skill = readFileSync(join(REPO, "skills", "regex-discipline", "SKILL.md"), "utf8");
    expect(skill).toContain("- exec");
    expect(skill).toContain("advisory");
    expect(skill).toContain("ReDoS");
    expect(skill).toContain(">=50");
    const lines = readFileSync(join(REPO, "skills", "regex-discipline", "routing-eval.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/);
    expect(lines.length).toBeGreaterThanOrEqual(5);
    const rows = lines.map((l) => JSON.parse(l));
    expect(rows.filter((r) => r.expected_skill === "regex-discipline").length).toBeGreaterThanOrEqual(4);
    expect(rows.filter((r) => r.expected_skill === null).length).toBeGreaterThanOrEqual(1);
  });
});

describe("regex-discipline behavioral holdout harness and resolver checks", () => {
  test("verifies holdout confusion matrix / work_removed_pct / dropped_positives exit codes and resolves routing-eval.jsonl cleanly", async () => {
    const { spawnSync } = await import("node:child_process");
    const { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { buildSkillIndex, resolveSkills } = await import("../../../lib/core/resolver.js");

    const dir = mkdtempSync(join(tmpdir(), "rd-loop3-"));
    try {
      const holdoutPath = join(dir, "holdout.jsonl");
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push(JSON.stringify({ text: "noreply@alerts.example.com build alert " + i, positive: true }));
      for (let i = 0; i < 40; i++) rows.push(JSON.stringify({ text: "hello from teammate about roadmap " + i, positive: false }));
      writeFileSync(holdoutPath, rows.join("\n") + "\n");

      const harness = `
        const fs = require("node:fs");
        const rows = fs.readFileSync(process.argv[1], "utf8").split(/\\r?\\n/).filter(Boolean).map((l) => JSON.parse(l));
        const re = new RegExp(process.argv[2], "i");
        let tp = 0, fp = 0, tn = 0, fn = 0, maxMs = 0;
        for (const r of rows) {
          const t0 = performance.now();
          const hit = re.test(String(r.text || ""));
          maxMs = Math.max(maxMs, performance.now() - t0);
          if (r.positive) { if (hit) tp++; else fn++; } else { if (hit) fp++; else tn++; }
        }
        const kept = tp + fp, total = rows.length;
        const workRemovedPct = total ? Math.round(((total - kept) / total) * 1000) / 10 : 0;
        console.log(JSON.stringify({ total, positives: tp + fn, tp, fp, tn, fn, dropped_positives: fn, work_removed_pct: workRemovedPct }));
        if (fn > 0 || workRemovedPct <= 0 || maxMs > 25) process.exit(1);
      `;
      // Good mechanical filter: 0 dropped, 80% work removed -> exit 0
      const good = spawnSync("node", ["-e", harness, "--", holdoutPath, "^noreply@"], { encoding: "utf8" });
      expect(good.status).toBe(0);
      expect(JSON.parse(good.stdout)).toMatchObject({ dropped_positives: 0, work_removed_pct: 80 });
      // Keep-everything filter: 0% work removed -> exit 1
      const noop = spawnSync("node", ["-e", harness, "--", holdoutPath, ".*"], { encoding: "utf8" });
      expect(noop.status).toBe(1);
      expect(JSON.parse(noop.stdout).work_removed_pct).toBe(0);
      // Lossy filter: drops positives -> exit 1
      const lossy = spawnSync("node", ["-e", harness, "--", holdoutPath, "alert 0$"], { encoding: "utf8" });
      expect(lossy.status).toBe(1);
      expect(JSON.parse(lossy.stdout).dropped_positives).toBe(9);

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
      const evalRows = readFileSync(join(REPO, "skills", "regex-discipline", "routing-eval.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      for (const row of evalRows) {
        const { output } = await resolveSkills({ message: row.intent, harness: "codex" }, { runtime, catalogs: ["full"], router: false });
        const top = output.suggestions?.[0]?.id ?? null;
        if (row.expected_skill === "regex-discipline") expect(top).toBe("regex-discipline");
        else expect(top).toBe(null);
      }
      const nonRegex = await resolveSkills({ message: "format 2026-12-08 as a full weekday date", harness: "codex" }, { runtime, catalogs: ["full"], router: false });
      expect(nonRegex.output.suggestions?.[0]?.id ?? null).not.toBe("regex-discipline");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
