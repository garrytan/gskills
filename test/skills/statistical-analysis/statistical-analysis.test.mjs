import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSkill } from "../../../lib/load-check.mjs";
import { copyLib } from "../../../lib/install/shared.mjs";
import {
  chiSquareTest,
  fisherExact,
  mannWhitneyU,
  multipleTesting,
  powerAnalysis,
  runBatchSpec,
  twoProportionZ,
  welchTTest,
  wilsonCi,
} from "../../../skills/statistical-analysis/scripts/stats-check.mjs";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILL_DIR = path.join(REPO, "skills", "statistical-analysis");
const SCRIPT = path.join(SKILL_DIR, "scripts", "stats-check.mjs");

const TOL = 1e-6;

describe("statistical-analysis skill", () => {
  test("passes checkSkill cleanly with lean SKILL.md <= 80 lines", () => {
    const mdLines = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd().split("\n").length;
    expect(mdLines).toBeLessThanOrEqual(80);
    const files = [];
    const bytes = new Map();
    const walk = (d, relBase) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const abs = path.join(d, e.name);
        const rel = relBase ? relBase + "/" + e.name : e.name;
        if (e.isDirectory()) walk(abs, rel);
        else { const buf = fs.readFileSync(abs); files.push({ path: rel, kind: "file", size: buf.length }); bytes.set(rel, buf); }
      }
    };
    walk(SKILL_DIR, "");
    const ver = checkSkill({ name: "statistical-analysis", dir: "", files }, { bytes, lookup: (r) => (fs.existsSync(path.join(SKILL_DIR, r)) ? { type: "file" } : null), bundled: true });
    expect(ver.verdict).toBe("loads");
    expect(ver.refusals).toEqual([]);
  });

  test("--selftest --json exits 0", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--selftest", "--json"], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).ok).toBe(true);
  });

  test("Welch's t-test matches exact golden values across 3 parameter points (<= 1e-6)", () => {
    // Golden point 1: equal variance
    const r1 = welchTTest({ a: [10, 12, 14, 16, 18], b: [20, 22, 24, 26, 28] });
    expect(Math.abs(r1.t - (-5.0))).toBeLessThan(TOL);
    expect(Math.abs(r1.df - 8.0)).toBeLessThan(TOL);
    expect(Math.abs(r1.p_value - 0.0010528257933590801)).toBeLessThan(TOL);

    // Golden point 2: unequal sample sizes & unequal variances
    const r2 = welchTTest({ a: [2.3, 3.1, 2.8, 3.5, 2.9, 3.0], b: [4.1, 5.8, 3.9, 6.2, 5.0] });
    expect(Math.abs(r2.t - (-4.302030065744213))).toBeLessThan(TOL);
    expect(Math.abs(r2.df - 5.005887584643276)).toBeLessThan(TOL);
    expect(Math.abs(r2.p_value - 0.007680189089271372)).toBeLessThan(TOL);

    // Golden point 3: large variance mismatch, non-significant
    const r3 = welchTTest({ a: [101, 102, 100, 99, 103, 98, 101, 100], b: [100, 110, 95, 115, 105] });
    expect(Math.abs(r3.t - (-1.2567367212863347))).toBeLessThan(TOL);
    expect(Math.abs(r3.df - 4.206769687022046)).toBeLessThan(TOL);
    expect(Math.abs(r3.p_value - 0.2741068850235874)).toBeLessThan(TOL);
    expect(r3.significant).toBe(false);

    // Summary stats mode matches raw array mode
    const r3Sum = welchTTest({ n1: r3.n1, mean1: r3.mean1, sd1: r3.sd1, n2: r3.n2, mean2: r3.mean2, sd2: r3.sd2 });
    expect(Math.abs(r3Sum.p_value - r3.p_value)).toBeLessThan(1e-12);
  });

  test("Mann-Whitney U matches exact permutation & tie-corrected asymptotic golden values across 3 points", () => {
    // Point 1: completely separated n1=4, n2=4 -> U1=0, U2=16, exact two-sided p = 2 / C(8,4) = 2/70 = 0.0285714286
    const m1 = mannWhitneyU({ a: [1, 2, 3, 4], b: [5, 6, 7, 8] });
    expect(m1.method).toBe("exact");
    expect(m1.u1).toBe(0);
    expect(m1.u2).toBe(16);
    expect(Math.abs(m1.p_value - (2 / 70))).toBeLessThan(1e-10);
    expect(Math.abs(m1.rank_biserial - (-1))).toBeLessThan(1e-10);

    // Point 2: textbook example a=[19,22,16,29,24], b=[20,11,17,12] -> U1=17, exact two-sided p = 2 * (1+1+2+3)/C(9,5) = 14/126 = 1/9
    const m2 = mannWhitneyU({ a: [19, 22, 16, 29, 24], b: [20, 11, 17, 12] });
    expect(m2.method).toBe("exact");
    expect(m2.u1).toBe(17);
    expect(m2.u2).toBe(3);
    expect(Math.abs(m2.p_value - (14 / 126))).toBeLessThan(1e-10);

    // Point 3: ties force tie-corrected asymptotic normal approximation
    const m3 = mannWhitneyU({ a: [1, 2, 2, 3, 4, 5], b: [2, 3, 3, 4, 5, 6], continuity: false });
    expect(m3.method).toBe("asymptotic");
    expect(m3.has_ties).toBe(true);
    expect(m3.u1).toBe(11);
    expect(m3.u2).toBe(25);
    // tie sum: 2 occurs 3x (24), 3 occurs 3x (24), 4 occurs 2x (6), 5 occurs 2x (6) => sum=60; sigma=sqrt(3*(13 - 60/132))=sqrt(37.6363636)
    const expSigma = Math.sqrt(3 * (13 - 60 / 132));
    const expZ = (11 - 18) / expSigma;
    expect(Math.abs(m3.z - expZ)).toBeLessThan(TOL);
  });

  test("Wilson CI matches exact golden values across 3 parameter points including k=0 edge case", () => {
    const w1 = wilsonCi({ successes: 50, trials: 100, confidence: 0.95 });
    expect(Math.abs(w1.ci_low - 0.4038315303659956)).toBeLessThan(TOL);
    expect(Math.abs(w1.ci_high - 0.5961684696340044)).toBeLessThan(TOL);

    const w2 = wilsonCi({ successes: 0, trials: 20, confidence: 0.95 });
    expect(w2.ci_low).toBe(0);
    expect(Math.abs(w2.ci_high - 0.16112515805281938)).toBeLessThan(TOL);

    const w3 = wilsonCi({ successes: 19, trials: 20, confidence: 0.99 });
    expect(Math.abs(w3.ci_low - 0.6817028880857628)).toBeLessThan(TOL);
    expect(Math.abs(w3.ci_high - 0.9941022509253589)).toBeLessThan(TOL);
  });

  test("Chi-square and Fisher exact match exact golden values across 3 parameter points each", () => {
    const c1 = chiSquareTest({ table: [[30, 10], [10, 30]] });
    expect(Math.abs(c1.chi2 - 20.0)).toBeLessThan(TOL);
    expect(Math.abs(c1.p_value - 7.744216431015971e-6)).toBeLessThan(TOL);
    expect(c1.cochran_warning).toBe(false);

    const c2 = chiSquareTest({ table: [[20, 30, 50], [30, 40, 30]] });
    expect(c2.df).toBe(2);
    expect(Math.abs(c2.chi2 - 8.428571428571429)).toBeLessThan(TOL);
    expect(Math.abs(c2.p_value - 0.014782877194839422)).toBeLessThan(TOL);

    const c3 = chiSquareTest({ table: [[12, 18, 10], [25, 15, 20], [13, 17, 30]] });
    expect(c3.df).toBe(4);
    expect(Math.abs(c3.chi2 - 11.644444444444444)).toBeLessThan(TOL);
    expect(Math.abs(c3.p_value - 0.020200721358305418)).toBeLessThan(TOL);

    // Small expected cell (< 5) triggers Cochran warning
    const cSmall = chiSquareTest({ table: [[1, 4], [5, 1]] });
    expect(cSmall.cochran_warning).toBe(true);

    // Fisher exact golden points
    const f1 = fisherExact({ table: [[3, 1], [1, 3]] });
    expect(Math.abs(f1.p_value - 0.4857142857142857)).toBeLessThan(TOL);
    expect(Math.abs(f1.odds_ratio - 9.0)).toBeLessThan(TOL);

    const f2 = fisherExact({ table: [[8, 2], [1, 5]] });
    expect(Math.abs(f2.p_value - 0.03496503496503497)).toBeLessThan(TOL);
    expect(Math.abs(f2.p_greater - 0.024475524475524476)).toBeLessThan(TOL);
    expect(Math.abs(f2.odds_ratio - 20.0)).toBeLessThan(TOL);

    const f3 = fisherExact({ table: [[1, 9], [11, 3]] });
    expect(Math.abs(f3.p_value - 0.002759456185220083)).toBeLessThan(TOL);
    expect(Math.abs(f3.p_less - 0.0013797280926100416)).toBeLessThan(TOL);
  });

  test("Two-proportion z, Benjamini-Hochberg FDR / Holm / Bonferroni, and Power analysis match golden values", () => {
    const zp = twoProportionZ({ k1: 468, n1: 9750, k2: 412, n2: 9800 });
    expect(Math.abs(zp.p1 - 0.048)).toBeLessThan(TOL);
    expect(Math.abs(zp.diff - (468 / 9750 - 412 / 9800))).toBeLessThan(TOL);
    expect(zp.significant).toBe(true);

    // BH FDR exact monotonicity check (unsorted input preserves original order)
    const fdr = multipleTesting({ p_values: [0.041, 0.001, 0.23, 0.008, 0.039], alpha: 0.05 });
    // Sorted p: 0.001(r=1 -> 0.005), 0.008(r=2 -> 0.02), 0.039(r=3 -> 0.065), 0.041(r=4 -> 0.05125), 0.23(r=5 -> 0.23)
    // Monotone BH q: 0.005, 0.02, 0.05125, 0.05125, 0.23 -> 2 rejected at alpha=0.05
    expect(fdr.rejected_count).toBe(2);
    expect(Math.abs(fdr.results[1].bh_q_value - 0.005)).toBeLessThan(1e-10);
    expect(Math.abs(fdr.results[3].bh_q_value - 0.02)).toBeLessThan(1e-10);
    expect(Math.abs(fdr.results[4].bh_q_value - 0.05125)).toBeLessThan(1e-10);
    expect(Math.abs(fdr.results[0].bh_q_value - 0.05125)).toBeLessThan(1e-10);
    expect(Math.abs(fdr.results[1].bonferroni_p_value - 0.005)).toBeLessThan(1e-10);
    expect(Math.abs(fdr.results[3].holm_p_value - 0.032)).toBeLessThan(1e-10);

    // Power / sample-size sanity checks
    const pwMeans = powerAnalysis({ mode: "means", delta: 0.5, sd: 1.0, alpha: 0.05, power: 0.8 });
    expect(pwMeans.n1).toBe(64);
    expect(pwMeans.total_n).toBe(128);

    const pwProp = powerAnalysis({ mode: "proportions", baseline_rate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8 });
    expect(pwProp.n1).toBeGreaterThan(3800);
    expect(pwProp.n1).toBeLessThan(3900);

    const under = powerAnalysis({ mode: "proportions", baseline_rate: 0.1, mde: 0.02, n1: 500, n2: 500 });
    expect(under.underpowered).toBe(true);
    expect(under.achieved_power).toBeLessThan(0.3);
  });

  test("batch verification catches mismatched claims (exit 5), emits exit 3 on warnings, and passes relocated copyLib install", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stats-cli-"));
    try {
      const okBatch = runBatchSpec({
        checks: [
          { id: "w1", test: "wilson-ci", params: { successes: 50, trials: 100 }, expected: { ci_low: 0.40383, ci_high: 0.59617 }, tolerance: 1e-4 },
        ],
      });
      expect(okBatch.ok).toBe(true);

      const badSpecPath = path.join(tmp, "bad-batch.json");
      fs.writeFileSync(badSpecPath, JSON.stringify({
        checks: [
          { id: "bad_p", test: "fisher", params: { table: [[3, 1], [1, 3]] }, expected: { p_value: 0.01 }, tolerance: 1e-3 },
        ],
      }));
      const badRun = spawnSync(process.execPath, [SCRIPT, "batch", "--input", badSpecPath, "--json"], { encoding: "utf8" });
      expect(badRun.status).toBe(5);
      expect(JSON.parse(badRun.stdout).failed).toBe(1);

      // Cochran warning yields exit 3
      const warnRun = spawnSync(process.execPath, [SCRIPT, "chi-square", "--params", JSON.stringify({ table: [[1, 4], [5, 1]] }), "--json"], { encoding: "utf8" });
      expect(warnRun.status).toBe(3);

      // Strict copyLib relocated install
      const reloc = path.join(tmp, "reloc");
      copyLib(REPO, path.join(reloc, "lib"));
      fs.cpSync(SKILL_DIR, path.join(reloc, "skills", "statistical-analysis"), { recursive: true });
      const relocRun = spawnSync(process.execPath, [path.join(reloc, "skills", "statistical-analysis", "scripts", "stats-check.mjs"), "--selftest", "--json"], {
        cwd: reloc,
        encoding: "utf8",
      });
      expect(relocRun.status, relocRun.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("invokes CLI through a symlinked path and refuses directory --input and symlink --out clobber", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stats-sym-"));
    try {
      const sym = path.join(tmp, "stats-cli-link.mjs");
      fs.symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const badIn = spawnSync(process.execPath, [sym, "wilson-ci", "--input", tmp, "--json"], { encoding: "utf8" });
      expect(badIn.status).toBe(2);
      expect(JSON.parse(badIn.stderr).error.code).toBe("GSKILLS_STAT_USAGE");

      const outLink = path.join(tmp, "out-link.json");
      fs.symlinkSync(path.join(tmp, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, "wilson-ci", "--params", JSON.stringify({ successes: 50, trials: 100 }), "--out", outLink, "--json"], { encoding: "utf8" });
      expect(clobber.status).toBe(2);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_STAT_DEST_EXISTS");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects null, empty strings, booleans, and non-numeric values instead of coercing to zero", () => {
    for (const badVal of [null, "", "   ", true, false, undefined, {}, []]) {
      expect(() => welchTTest({ a: [10, badVal, 12], b: [1, 2, 3] })).toThrow(/finite number/i);
      expect(() => mannWhitneyU({ a: [1, badVal, 3], b: [4, 5, 6] })).toThrow(/finite number/i);
      expect(() => multipleTesting({ p_values: [badVal] })).toThrow(/p-value/i);
      expect(() => multipleTesting({ p_values: [{ id: "H1", p_value: badVal }] })).toThrow(/p-value/i);
    }
  });

  test("two-sided proportion power includes both rejection tails and exact Mann-Whitney bounds DP work", () => {
    const nearNull = powerAnalysis({
      mode: "proportions",
      baseline_rate: 0.5,
      treatment_rate: 0.500001,
      n1: 100,
      n2: 100,
      alpha: 0.05,
      alternative: "two-sided",
    });
    expect(Math.abs(nearNull.achieved_power - 0.05)).toBeLessThan(1e-4);

    const oneSided = powerAnalysis({
      mode: "proportions",
      baseline_rate: 0.5,
      treatment_rate: 0.500001,
      n1: 100,
      n2: 100,
      alpha: 0.05,
      alternative: "greater",
    });
    expect(Math.abs(oneSided.achieved_power - 0.05)).toBeLessThan(1e-4);

    // Exact Mann-Whitney complement symmetry when U > maxU/2
    const mwLow = mannWhitneyU({ a: [1, 2, 3, 4], b: [10, 11, 12, 13], method: "exact", alternative: "less" });
    const mwHigh = mannWhitneyU({ a: [10, 11, 12, 13], b: [1, 2, 3, 4], method: "exact", alternative: "greater" });
    expect(Math.abs(mwLow.p_value - mwHigh.p_value)).toBeLessThan(1e-12);
    const mwMidA = mannWhitneyU({ a: [1, 3, 5, 7], b: [2, 4, 6, 8], method: "exact", alternative: "less" });
    const mwMidB = mannWhitneyU({ a: [2, 4, 6, 8], b: [1, 3, 5, 7], method: "exact", alternative: "greater" });
    expect(Math.abs(mwMidA.p_value - mwMidB.p_value)).toBeLessThan(1e-12);

    // Exact Mann-Whitney refuses oversized DP allocations cleanly instead of OOMing
    const bigA = Array.from({ length: 150 }, (_, i) => i * 2);
    const bigB = Array.from({ length: 150 }, (_, i) => i * 2 + 1);
    let caught = null;
    try {
      mannWhitneyU({ a: bigA, b: bigB, method: "exact" });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe("GSKILLS_STAT_LIMIT_EXCEEDED");

    // Directional one-sided power respects effect sign (proportions & means)
    const propGreater = powerAnalysis({ mode: "proportions", baseline_rate: 0.25, treatment_rate: 0.75, n1: 100, n2: 100, alpha: 0.05, alternative: "greater" });
    const propLess = powerAnalysis({ mode: "proportions", baseline_rate: 0.25, treatment_rate: 0.75, n1: 100, n2: 100, alpha: 0.05, alternative: "less" });
    expect(propGreater.achieved_power).toBeGreaterThan(0.99);
    expect(propLess.achieved_power).toBeLessThan(1e-6);
    expect(() => powerAnalysis({ mode: "proportions", baseline_rate: 0.25, treatment_rate: 0.75, alpha: 0.05, power: 0.8, alternative: "less" })).toThrow(/opposes/i);

    const meanGreater = powerAnalysis({ mode: "means", delta: 1.0, sd: 1.0, n1: 50, n2: 50, alpha: 0.05, alternative: "greater" });
    const meanLess = powerAnalysis({ mode: "means", delta: 1.0, sd: 1.0, n1: 50, n2: 50, alpha: 0.05, alternative: "less" });
    expect(meanGreater.achieved_power).toBeGreaterThan(0.99);
    expect(meanLess.achieved_power).toBeLessThan(1e-6);
    expect(() => powerAnalysis({ mode: "means", delta: 1.0, sd: 1.0, alpha: 0.05, power: 0.8, alternative: "less" })).toThrow(/opposes/i);

    // Welch extreme-tail p-value preserves representable tail instead of cancelling to 0
    const extremeWelch = welchTTest({ mean1: 2, mean2: 0, sd1: 1, sd2: 1, n1: 100, n2: 100, alternative: "two-sided" });
    expect(extremeWelch.p_value).toBeGreaterThan(1e-35);
    expect(Math.abs(extremeWelch.p_value - 7.6171284e-32) / 7.6171284e-32).toBeLessThan(1e-4);

    // Batch verification rejects non-numeric tolerance strings cleanly
    expect(() => runBatchSpec({
      checks: [{ id: "bad-tol", test: "welch-t", params: { a: [1, 2, 3], b: [1, 2, 3] }, expected: { p_value: 0 }, tolerance: "abc" }],
    })).toThrow(/tolerance|non-negative/i);
  });

  test("means power uses exact noncentral t distribution with n>=2 floor and upper normal tails never cancel to zero", () => {
    // Exact R power.t.test parity for two-sided alpha=0.05, power=0.80
    const p05 = powerAnalysis({ mode: "means", delta: 0.5, sd: 1.0, alpha: 0.05, power: 0.8 });
    expect(p05.n1).toBe(64);
    expect(p05.achieved_power).toBeGreaterThanOrEqual(0.8);
    const p10 = powerAnalysis({ mode: "means", delta: 1.0, sd: 1.0, alpha: 0.05, power: 0.8 });
    expect(p10.n1).toBe(17);
    expect(p10.achieved_power).toBeGreaterThanOrEqual(0.8);
    const p15 = powerAnalysis({ mode: "means", delta: 1.5, sd: 1.0, alpha: 0.05, power: 0.8 });
    expect(p15.n1).toBe(9);
    expect(p15.achieved_power).toBeGreaterThanOrEqual(0.8);
    expect(powerAnalysis({ mode: "means", delta: 1.5, sd: 1.0, n1: 7, n2: 7 }).achieved_power).toBeLessThan(0.75);

    // MDE at 80% power round-trips back to achieved_power = 0.80 under t
    const check9 = powerAnalysis({ mode: "means", delta: 1.5, sd: 1.0, n1: 9, n2: 9, alpha: 0.05 });
    const atMde = powerAnalysis({ mode: "means", delta: check9.mde_at_80_power, sd: 1.0, n1: 9, n2: 9, alpha: 0.05 });
    expect(Math.abs(atMde.achieved_power - 0.8)).toBeLessThan(1e-6);

    // Huge effect enforces n1>=2, n2>=2 floor so planned sizes are valid inputs to achieved-power mode
    const huge = powerAnalysis({ mode: "means", delta: 10, sd: 1, alpha: 0.05, power: 0.8 });
    expect(huge.n1).toBeGreaterThanOrEqual(2);
    expect(huge.n2).toBeGreaterThanOrEqual(2);
    expect(() => powerAnalysis({ mode: "means", delta: 10, sd: 1, n1: huge.n1, n2: huge.n2 })).not.toThrow();

    // Two-proportion z and asymptotic Mann-Whitney retain positive representable upper tails
    const zpTail = twoProportionZ({ k1: 600, n1: 1000, k2: 400, n2: 1000, alpha: 1e-20 });
    expect(zpTail.p_value).toBeGreaterThan(1e-20);
    expect(Math.abs(zpTail.p_value - 3.7440973842e-19) / 3.7440973842e-19).toBeLessThan(1e-4);
    expect(zpTail.significant).toBe(false);

    const a = Array.from({ length: 100 }, (_, i) => i);
    const b = a.map((i) => i + 100);
    const mwTail = mannWhitneyU({ a, b });
    expect(mwTail.p_value).toBeGreaterThan(0);
    expect(mwTail.p_value).toBeLessThan(1e-30);
  });
});
