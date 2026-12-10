import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyLib } from "../../../lib/install/shared.mjs";
import { scanSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { EXIT_CODES } from "../../../lib/skill-cli.mjs";
import { evaluateDecisionMatrix } from "../../../skills/decision-matrix/scripts/matrix-eval.mjs";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(REPO, "skills/decision-matrix/scripts/matrix-eval.mjs");
const HELLO = join(REPO, "skills/decision-matrix/examples/hello-matrix.json");
const SKILL_DIR = join(REPO, "skills/decision-matrix");

function runCliProc(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

describe("decision-matrix", () => {
  test("clean example matrix exits 0 with robust winner and analytical flip point", () => {
    const res = runCliProc([HELLO, "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    expect(res.stderr).toBe("");
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.winner.id).toBe("northstar_dw");
    expect(data.sensitivity.stability_status).toBe("robust");
    expect(data.sensitivity.oat_winner_reversals).toBe(0);
    expect(data.sensitivity.joint_winner_reversals).toBe(0);
    expect(data.findings).toEqual([]);
  });

  test("--selftest --json exits 0", () => {
    const res = runCliProc(["--selftest", "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.failed).toBe(0);
  });

  test("normalizes arbitrary weights, inverts lower-is-better criteria, and detects Pareto dominance", () => {
    const r = evaluateDecisionMatrix({
      scale: { min: 0, max: 10 },
      criteria: [
        { id: "cost", name: "Cost", weight: 6, direction: "lower" },
        { id: "perf", name: "Performance", weight: 4, direction: "higher" },
        { id: "flat", name: "Flat", weight: 2, direction: "higher" },
        { id: "unused", name: "Unused", weight: 0, direction: "higher" },
      ],
      options: [
        { id: "best", name: "Best", scores: { cost: 2, perf: 9, flat: 5, unused: 1 } },
        { id: "mid", name: "Mid", scores: { cost: 5, perf: 6, flat: 5, unused: 10 } },
        { id: "bad", name: "Bad", scores: { cost: 8, perf: 3, flat: 5, unused: 10 } },
      ],
    });
    expect(r.weights_summary.raw_sum).toBe(12);
    expect(r.weights_summary.already_normalized).toBe(false);
    expect(r.winner.id).toBe("best");
    expect(r.dominated_options.map((d) => d.option_id).sort()).toEqual(["bad", "mid"]);
    const ids = new Set(r.findings.map((f) => f.rule_id));
    expect(ids.has("decide/unnormalized-weights")).toBe(true);
    expect(ids.has("decide/zero-weight-criterion")).toBe(true);
    expect(ids.has("decide/zero-variance-criterion")).toBe(true);
    expect(ids.has("decide/dominated-option")).toBe(true);
  });

  test("verifies OAT +/-20% winner flip, joint +/-20% flip, exact ties, and exact analytical flip point", () => {
    // OAT reversal + analytical flip verification
    const oatSpec = {
      criteria: [
        { id: "a", name: "A", weight: 0.5 },
        { id: "b", name: "B", weight: 0.5 },
      ],
      options: [
        { id: "x", name: "X", scores: { a: 9.0, b: 3.0 } },
        { id: "y", name: "Y", scores: { a: 3.0, b: 8.5 } },
      ],
    };
    const rOat = evaluateDecisionMatrix(oatSpec);
    expect(rOat.winner.id).toBe("x");
    expect(rOat.sensitivity.stability_status).toBe("unstable");
    expect(rOat.findings.map((f) => f.rule_id)).toContain("decide/winner-unstable-oat");

    // Verify analytical flip threshold algebraically: plugging delta_pct_needed equalizes X and Y
    const thresh = rOat.sensitivity.reversal_thresholds.find((t) => t.criterion_id === "b");
    expect(thresh).toBeDefined();
    const wb = 0.5 * (1 + thresh.delta_pct_needed / 100);
    const sx = (0.5 * 9.0 + wb * 3.0) / (0.5 + wb);
    const sy = (0.5 * 3.0 + wb * 8.5) / (0.5 + wb);
    expect(Math.abs(sx - sy)).toBeLessThan(0.01);

    // Joint-only reversal (stable under any single-criterion +/-20%, flips under simultaneous +/-20%)
    const jointSpec = {
      criteria: [
        { id: "c1", name: "C1", weight: 0.25 },
        { id: "c2", name: "C2", weight: 0.25 },
        { id: "c3", name: "C3", weight: 0.25 },
        { id: "c4", name: "C4", weight: 0.25 },
      ],
      options: [
        { id: "opt1", name: "Opt1", scores: { c1: 8.0, c2: 8.0, c3: 2.0, c4: 5.0 } },
        { id: "opt2", name: "Opt2", scores: { c1: 4.0, c2: 4.0, c3: 9.0, c4: 3.0 } },
      ],
    };
    const rJoint = evaluateDecisionMatrix(jointSpec);
    expect(rJoint.sensitivity.oat_winner_reversals).toBe(0);
    expect(rJoint.sensitivity.joint_winner_reversals).toBe(1);
    expect(rJoint.sensitivity.stability_status).toBe("sensitive_joint");
    expect(rJoint.findings.map((f) => f.rule_id)).toContain("decide/winner-unstable-joint");

    // Exact tie
    const rTie = evaluateDecisionMatrix({
      criteria: [{ id: "a", name: "A", weight: 0.5 }, { id: "b", name: "B", weight: 0.5 }],
      options: [
        { id: "p", name: "P", scores: { a: 8, b: 4 } },
        { id: "q", name: "Q", scores: { a: 4, b: 8 } },
      ],
    });
    expect(rTie.findings.map((f) => f.rule_id)).toContain("decide/winner-tied");
  });

  test("CLI exit codes (5 on unstable winner, 2 on schema/no-clobber) and relocated install", () => {
    const dir = mkdtempSync(join(tmpdir(), "matrix-cli-"));
    try {
      const unstableFile = join(dir, "unstable.json");
      writeFileSync(
        unstableFile,
        JSON.stringify({
          criteria: [{ id: "a", name: "A", weight: 0.5 }, { id: "b", name: "B", weight: 0.5 }],
          options: [
            { id: "x", name: "X", scores: { a: 9.1, b: 3.0 } },
            { id: "y", name: "Y", scores: { a: 3.0, b: 9.0 } },
          ],
        }),
      );
      const r5 = runCliProc([unstableFile, "--json"]);
      expect(r5.status).toBe(EXIT_CODES.FINDINGS);

      const outPath = join(dir, "out.json");
      writeFileSync(outPath, "existing\n");
      const clobber = runCliProc([HELLO, "--json", "--out", outPath]);
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(clobber.stdout).toBe("");
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_DECIDE_DEST_EXISTS");

      const bad = join(dir, "bad.json");
      writeFileSync(bad, JSON.stringify({ criteria: [{ id: "a", name: "A", weight: 1 }], options: [{ id: "only1", name: "One", scores: { a: 5 } }] }));
      const r2 = runCliProc([bad, "--json"]);
      expect(r2.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(r2.stderr).error.context.pointer).toBe("/options");

      // Relocated isolated install
      copyLib(REPO, join(dir, "lib"));
      cpSync(SKILL_DIR, join(dir, "skills/decision-matrix"), { recursive: true });
      expect(existsSync(join(dir, "lib/install"))).toBe(false);
      const reloc = spawnSync(process.execPath, [join(dir, "skills/decision-matrix/scripts/matrix-eval.mjs"), "--selftest", "--json"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(reloc.status).toBe(0);
      expect(JSON.parse(reloc.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const lines = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(lines).toBeLessThanOrEqual(80);
    const scan = scanSkillDir(SKILL_DIR);
    expect(scan.exit_code).toBe(0);
    expect(scan.findings).toEqual([]);
  });

  test("invokes CLI through a symlinked path and refuses symlink --out clobber without --force", () => {
    const dir = mkdtempSync(join(tmpdir(), "matrix-sym-"));
    try {
      const sym = join(dir, "matrix-cli-link.mjs");
      symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const outLink = join(dir, "out-link.json");
      symlinkSync(join(dir, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, HELLO, "--out", outLink, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_DECIDE_DEST_EXISTS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
