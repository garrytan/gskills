#!/usr/bin/env node
// Deterministic zero-dependency statistical verification CLI & library.
// Implements Welch's t-test, Mann-Whitney U, Wilson binomial CI, two-proportion z,
// chi-square, 2x2 Fisher exact, Benjamini-Hochberg FDR / Holm / Bonferroni,
// and sample-size / statistical power sanity checks.

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  schemaError,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "statistical-analysis";
const MAX_FISHER_TOTAL = 100000;
const EPS = 1e-14;

function statError(reason, message, opts = {}) {
  return new SkillError(makeErrorCode("STAT", reason), message, {
    skill: SKILL,
    exitCode: opts.exitCode ?? EXIT_CODES.USAGE,
    side_effects: "none",
    retries_safe: 0,
    fix: opts.fix || "Check input parameters and rerun.",
    context: opts.context || {},
  });
}

// ---------- Special Math Primitives (double-precision, <= 1e-12 accuracy) ----------

const LANCZOS_G = 7;
const LANCZOS_C = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

export function logGamma(z) {
  if (!Number.isFinite(z) || z <= 0) return NaN;
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm = z - 1;
  let x = LANCZOS_C[0];
  for (let i = 1; i < LANCZOS_C.length; i += 1) {
    x += LANCZOS_C[i] / (zm + i);
  }
  const t = zm + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

export function logChoose(n, k) {
  if (k < 0 || k > n) return -Infinity;
  if (k === 0 || k === n) return 0;
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

// Regularized lower incomplete gamma P(a, x)
export function regLowerGamma(a, x) {
  if (x <= 0) return 0;
  if (a <= 0) return NaN;
  if (x < a + 1) {
    // Series representation
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    for (let n = 1; n <= 500; n += 1) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * EPS) break;
    }
    return Math.min(1, Math.max(0, sum * Math.exp(-x + a * Math.log(x) - logGamma(a))));
  }
  return 1 - regUpperGamma(a, x);
}

// Regularized upper incomplete gamma Q(a, x) via modified Lentz continued fraction
export function regUpperGamma(a, x) {
  if (x <= 0) return 1;
  if (a <= 0) return NaN;
  if (x < a + 1) return 1 - regLowerGamma(a, x);
  const FPMIN = 1e-300;
  let b = x + 1 - a;
  let c = 1 / FPMIN;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 500; i += 1) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return Math.min(1, Math.max(0, Math.exp(-x + a * Math.log(x) - logGamma(a)) * h));
}

function betacf(a, b, x) {
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 500; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

// Regularized incomplete beta I_x(a, b)
export function regIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) {
    return Math.min(1, Math.max(0, (bt * betacf(a, b, x)) / a));
  }
  return Math.min(1, Math.max(0, 1 - (bt * betacf(b, a, 1 - x)) / b));
}

export function normalPdf(z) {
  return Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
}

export function normalCdf(z) {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const x = 0.5 * z * z;
  if (z >= 0) return 0.5 * (1 + regLowerGamma(0.5, x));
  return 0.5 * regUpperGamma(0.5, x);
}

// Acklam inverse normal CDF + 2 Halley refinement steps (~1e-15 accuracy)
export function normalQuantile(p) {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) return NaN;
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
  ];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  let x;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
      / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  // Halley refinement
  for (let i = 0; i < 2; i += 1) {
    const err = normalCdf(x) - p;
    const pdf = normalPdf(x);
    if (pdf > 0) {
      const u = err / pdf;
      x -= u / (1 + 0.5 * x * u);
    }
  }
  return x;
}

export function studentTCdf(t, df) {
  if (!Number.isFinite(t) || !Number.isFinite(df) || df <= 0) return NaN;
  if (t === 0) return 0.5;
  const x = df / (df + t * t);
  const ib = regIncompleteBeta(x, 0.5 * df, 0.5);
  return t > 0 ? 1 - 0.5 * ib : 0.5 * ib;
}

export function studentTQuantile(p, df) {
  if (!Number.isFinite(p) || p <= 0 || p >= 1 || !Number.isFinite(df) || df <= 0) return NaN;
  if (p === 0.5) return 0;
  const sign = p < 0.5 ? -1 : 1;
  const target = p < 0.5 ? 1 - p : p;
  let lo = 0;
  let hi = Math.max(2, normalQuantile(target) * 1.5);
  while (studentTCdf(hi, df) < target && hi < 1e9) hi *= 2;
  for (let i = 0; i < 80; i += 1) {
    const mid = 0.5 * (lo + hi);
    if (studentTCdf(mid, df) < target) lo = mid;
    else hi = mid;
    if (hi - lo <= 1e-13 * (1 + Math.abs(mid))) break;
  }
  return sign * 0.5 * (lo + hi);
}

// Exact noncentral Student-t CDF P(T_{df, ncp} <= x) via log-scale chi-square quadrature
// Uses T = (Z + ncp) / sqrt(V / df) with V ~ ChiSq(df) and y = ln(V / df)
export function noncentralTCdf(x, df, ncp) {
  if (!Number.isFinite(x) || !Number.isFinite(df) || df <= 0 || !Number.isFinite(ncp)) return NaN;
  if (ncp === 0) return studentTCdf(x, df);
  if (df > 1e7) return normalCdf(x - ncp);
  const k = 0.5 * df;
  const logPeak = k * Math.log(k) - k - logGamma(k);
  const sigma = Math.sqrt(1 / k);
  const yMin = Math.min(-12 * sigma, -36 / k);
  const yMax = Math.max(8 * sigma, Math.log(1 + 36 / k));
  const steps = 240;
  const h = (yMax - yMin) / steps;
  let sum = 0;
  for (let i = 0; i <= steps; i += 1) {
    const y = yMin + i * h;
    const em1 = Math.expm1(y);
    const logW = logPeak + k * (y - em1);
    if (logW < -700) continue;
    const w = Math.exp(logW);
    const wt = (i === 0 || i === steps) ? 0.5 : 1;
    sum += wt * w * normalCdf(x * Math.sqrt(1 + em1) - ncp);
  }
  return Math.min(1, Math.max(0, sum * h));
}

function noncentralTPower(signedNcp, df, alpha, alternative) {
  if (alternative === "two-sided") {
    const tCrit = studentTQuantile(1 - alpha / 2, df);
    const absNcp = Math.abs(signedNcp);
    return Math.min(1, Math.max(0, noncentralTCdf(-tCrit, df, -absNcp) + noncentralTCdf(-tCrit, df, absNcp)));
  }
  const tCrit = studentTQuantile(1 - alpha, df);
  if (alternative === "greater") {
    return Math.min(1, Math.max(0, noncentralTCdf(-tCrit, df, -signedNcp)));
  }
  return Math.min(1, Math.max(0, noncentralTCdf(-tCrit, df, signedNcp)));
}

export function chiSquarePValue(stat, df) {
  if (!Number.isFinite(stat) || stat < 0 || !Number.isFinite(df) || df <= 0) return NaN;
  if (stat === 0) return 1;
  return regUpperGamma(0.5 * df, 0.5 * stat);
}

// ---------- Descriptive / Normality Helpers ----------

function parseStrictFiniteNumber(raw, pointer, expected = "finite number") {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw schemaError({
      skill: SKILL,
      prefix: "STAT",
      pointer,
      expected,
      received: raw === null ? "null" : (typeof raw === "string" ? JSON.stringify(raw) : String(raw)),
    });
  }
  return raw;
}

function assertNumericArray(arr, pointer) {
  if (!Array.isArray(arr) || arr.length === 0) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer, expected: "non-empty array of finite numbers", received: typeof arr });
  }
  const out = [];
  for (let i = 0; i < arr.length; i += 1) {
    out.push(parseStrictFiniteNumber(arr[i], pointer + "/" + i, "finite number"));
  }
  return out;
}

export function sampleMoments(arr) {
  const n = arr.length;
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (const x of arr) {
    const d = x - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  const variance = n > 1 ? m2 / (n - 1) : 0;
  const sd = Math.sqrt(variance);
  const popVar = m2 / n;
  const skewness = popVar > 0 ? (m3 / n) / Math.pow(popVar, 1.5) : 0;
  const excessKurtosis = popVar > 0 ? (m4 / n) / (popVar * popVar) - 3 : 0;
  return { n, mean, variance, sd, skewness, excess_kurtosis: excessKurtosis };
}

function validateAlpha(alpha, pointer = "/alpha") {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer, expected: "number in (0, 1)", received: String(alpha) });
  }
}

function validateAlternative(alt, pointer = "/alternative") {
  if (!["two-sided", "less", "greater"].includes(alt)) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer, expected: "two-sided, less, or greater", received: String(alt) });
  }
}

// ---------- 1. Welch's Two-Sample t-test ----------

export function welchTTest(input = {}) {
  const alpha = input.alpha ?? 0.05;
  const alternative = input.alternative ?? "two-sided";
  validateAlpha(alpha);
  validateAlternative(alternative);

  let n1; let mean1; let sd1;
  let n2; let mean2; let sd2;
  const warnings = [];

  if (input.a !== undefined || input.b !== undefined) {
    const a = assertNumericArray(input.a, "/a");
    const b = assertNumericArray(input.b, "/b");
    if (a.length < 2 || b.length < 2) {
      throw statError("INSUFFICIENT_SAMPLE", "Welch's t-test requires at least 2 observations in each group.", {
        context: { n1: a.length, n2: b.length },
      });
    }
    const ma = sampleMoments(a);
    const mb = sampleMoments(b);
    n1 = ma.n; mean1 = ma.mean; sd1 = ma.sd;
    n2 = mb.n; mean2 = mb.mean; sd2 = mb.sd;
    if ((n1 < 30 && (Math.abs(ma.skewness) > 1.5 || Math.abs(ma.excess_kurtosis) > 3))
      || (n2 < 30 && (Math.abs(mb.skewness) > 1.5 || Math.abs(mb.excess_kurtosis) > 3))) {
      warnings.push("Small sample with notable skewness/kurtosis; cross-check with mann-whitney.");
    }
  } else {
    n1 = input.n1; mean1 = input.mean1; sd1 = input.sd1;
    n2 = input.n2; mean2 = input.mean2; sd2 = input.sd2;
    for (const [k, v] of [["n1", n1], ["mean1", mean1], ["sd1", sd1], ["n2", n2], ["mean2", mean2], ["sd2", sd2]]) {
      if (!Number.isFinite(v)) {
        throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/" + k, expected: "finite number", received: String(v) });
      }
    }
    if (n1 < 2 || n2 < 2 || sd1 < 0 || sd2 < 0) {
      throw statError("INVALID_INPUT", "Summary Welch t-test requires n1 >= 2, n2 >= 2, sd1 >= 0, sd2 >= 0.");
    }
  }

  const v1 = (sd1 * sd1) / n1;
  const v2 = (sd2 * sd2) / n2;
  const se = Math.sqrt(v1 + v2);
  if (se === 0) {
    throw statError("ZERO_VARIANCE", "Both groups have zero variance; t-statistic is undefined.");
  }
  const diff = mean1 - mean2;
  const t = diff / se;
  const df = Math.pow(v1 + v2, 2) / ((v1 * v1) / (n1 - 1) + (v2 * v2) / (n2 - 1));

  let pValue;
  if (alternative === "two-sided") pValue = 2 * studentTCdf(-Math.abs(t), df);
  else if (alternative === "greater") pValue = studentTCdf(-t, df);
  else pValue = studentTCdf(t, df);

  const tCrit = studentTQuantile(1 - alpha / 2, df);
  const ciLow = diff - tCrit * se;
  const ciHigh = diff + tCrit * se;

  const pooledSd = Math.sqrt((((n1 - 1) * sd1 * sd1) + ((n2 - 1) * sd2 * sd2)) / (n1 + n2 - 2));
  const cohensD = pooledSd > 0 ? diff / pooledSd : 0;
  const jFactor = 1 - 3 / (4 * (n1 + n2 - 2) - 1);
  const hedgesG = cohensD * jFactor;

  return {
    test: "welch-t",
    alternative,
    alpha,
    n1,
    n2,
    mean1,
    mean2,
    sd1,
    sd2,
    diff,
    se,
    t,
    df,
    p_value: pValue,
    significant: pValue < alpha,
    ci_low: ciLow,
    ci_high: ciHigh,
    cohens_d: cohensD,
    hedges_g: hedgesG,
    warnings,
  };
}

// ---------- 2. Mann-Whitney U Test (Exact DP for small untied + Tie-Corrected Normal) ----------

const MAX_EXACT_MW_CELLS = 2_000_000;
const MAX_EXACT_MW_OPS = 50_000_000;

function exactMannWhitneyCdf(u, n1, n2) {
  // Count number of ways to achieve sum <= u in an n1 x n2 lattice (exact Mann-Whitney U distribution)
  const maxU = n1 * n2;
  const rawTarget = Math.min(Math.floor(u), maxU);
  if (rawTarget < 0) return 0;
  if (rawTarget >= maxU) return 1;
  const useComplement = rawTarget > maxU / 2;
  const target = useComplement ? (maxU - rawTarget - 1) : rawTarget;
  const small = Math.min(n1, n2);
  const large = Math.max(n1, n2);
  const dpCells = (small + 1) * (target + 1);
  const dpOps = (small + large) * small * (target + 1);
  if (dpCells > MAX_EXACT_MW_CELLS || dpOps > MAX_EXACT_MW_OPS) {
    throw statError(
      "LIMIT_EXCEEDED",
      "Exact Mann-Whitney DP exceeds safe memory/work cap for n1=" + n1 + ", n2=" + n2 + "; use method='asymptotic' or 'auto'.",
      {
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Pass method='asymptotic' or method='auto' for large samples.",
        context: {
          n1,
          n2,
          estimated_dp_cells: dpCells,
          max_dp_cells: MAX_EXACT_MW_CELLS,
          estimated_dp_ops: dpOps,
          max_dp_ops: MAX_EXACT_MW_OPS,
        },
      },
    );
  }
  // dp[i][s] = number of combinations of i items from small+large giving U-sum = s
  const dp = Array.from({ length: small + 1 }, () => new Float64Array(target + 1));
  dp[0][0] = 1;
  for (let step = 0; step < small + large; step += 1) {
    const iMax = Math.min(small, step + 1);
    const iMin = Math.max(1, step + 1 - large);
    for (let i = iMax; i >= iMin; i -= 1) {
      const zerosSoFar = step + 1 - i;
      for (let s = zerosSoFar; s <= target; s += 1) {
        dp[i][s] += dp[i - 1][s - zerosSoFar];
      }
    }
  }
  let ways = 0;
  for (let s = 0; s <= target; s += 1) ways += dp[small][s];
  const total = Math.exp(logChoose(small + large, small));
  const cdf = Math.min(1, Math.max(0, ways / total));
  return useComplement ? Math.min(1, Math.max(0, 1 - cdf)) : cdf;
}

export function mannWhitneyU(input = {}) {
  const a = assertNumericArray(input.a, "/a");
  const b = assertNumericArray(input.b, "/b");
  const alpha = input.alpha ?? 0.05;
  const alternative = input.alternative ?? "two-sided";
  const continuity = input.continuity ?? true;
  const method = input.method ?? "auto";
  validateAlpha(alpha);
  validateAlternative(alternative);
  if (!["auto", "exact", "asymptotic"].includes(method)) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/method", expected: "auto, exact, or asymptotic", received: String(method) });
  }

  const n1 = a.length;
  const n2 = b.length;
  const N = n1 + n2;

  const combined = [];
  for (const v of a) combined.push({ v, g: 1 });
  for (const v of b) combined.push({ v, g: 2 });
  combined.sort((x, y) => x.v - y.v);

  let r1 = 0;
  let tieCorrectionSum = 0;
  let hasTies = false;
  let i = 0;
  while (i < N) {
    let j = i + 1;
    while (j < N && combined[j].v === combined[i].v) j += 1;
    const count = j - i;
    if (count > 1) {
      hasTies = true;
      tieCorrectionSum += count * count * count - count;
    }
    const avgRank = 0.5 * (i + 1 + j);
    for (let k = i; k < j; k += 1) {
      if (combined[k].g === 1) r1 += avgRank;
    }
    i = j;
  }

  const u1 = r1 - (n1 * (n1 + 1)) / 2;
  const u2 = n1 * n2 - u1;
  const uMin = Math.min(u1, u2);
  const rankBiserial = (2 * u1) / (n1 * n2) - 1;

  const mu = (n1 * n2) / 2;
  const tieTerm = N > 1 ? tieCorrectionSum / (N * (N - 1)) : 0;
  const sigma = Math.sqrt(((n1 * n2) / 12) * ((N + 1) - tieTerm));

  const useExact = !hasTies && (method === "exact" || (method === "auto" && n1 + n2 <= 20));
  let pValue;
  let z = null;
  let usedMethod = "asymptotic";

  if (useExact) {
    usedMethod = "exact";
    if (alternative === "two-sided") {
      pValue = Math.min(1, 2 * exactMannWhitneyCdf(uMin, n1, n2));
    } else if (alternative === "less") {
      pValue = exactMannWhitneyCdf(u1, n1, n2);
    } else {
      pValue = exactMannWhitneyCdf(u2, n1, n2);
    }
  } else {
    if (sigma === 0) {
      pValue = 1;
      z = 0;
    } else {
      const cc = continuity ? 0.5 : 0;
      if (alternative === "two-sided") {
        const diff = Math.abs(u1 - mu);
        z = (u1 >= mu ? 1 : -1) * Math.max(0, diff - cc) / sigma;
        pValue = 2 * normalCdf(-Math.abs(z));
      } else if (alternative === "greater") {
        z = (u1 - mu - cc) / sigma;
        pValue = normalCdf(-z);
      } else {
        z = (u1 - mu + cc) / sigma;
        pValue = normalCdf(z);
      }
    }
  }

  return {
    test: "mann-whitney",
    method: usedMethod,
    alternative,
    alpha,
    continuity,
    n1,
    n2,
    u1,
    u2,
    u: uMin,
    has_ties: hasTies,
    ...(z !== null ? { z } : {}),
    p_value: pValue,
    significant: pValue < alpha,
    rank_biserial: rankBiserial,
  };
}

// ---------- 3. Wilson Score Binomial Confidence Interval ----------

export function wilsonCi(input = {}) {
  const k = input.successes;
  const n = input.trials;
  const confidence = input.confidence ?? 0.95;
  const continuity = Boolean(input.continuity);

  if (!Number.isInteger(n) || n < 1) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/trials", expected: "integer >= 1", received: String(n) });
  }
  if (!Number.isInteger(k) || k < 0 || k > n) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/successes", expected: "integer in [0, trials]", received: String(k) });
  }
  validateAlpha(1 - confidence, "/confidence");

  const p = k / n;
  const z = normalQuantile(1 - (1 - confidence) / 2);
  const z2 = z * z;
  const denom = 1 + z2 / n;

  let ciLow;
  let ciHigh;
  if (!continuity) {
    const center = (p + z2 / (2 * n)) / denom;
    const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
    ciLow = Math.max(0, center - half);
    ciHigh = Math.min(1, center + half);
  } else {
    const denom2 = 2 * (n + z2);
    const loNum = 2 * n * p + z2 - (z * Math.sqrt(z2 - 1 / n + 4 * n * p * (1 - p) + (4 * p - 2)) + 1);
    const hiNum = 2 * n * p + z2 + (z * Math.sqrt(z2 - 1 / n + 4 * n * p * (1 - p) - (4 * p - 2)) + 1);
    ciLow = k === 0 ? 0 : Math.max(0, loNum / denom2);
    ciHigh = k === n ? 1 : Math.min(1, hiNum / denom2);
  }

  return {
    test: "wilson-ci",
    successes: k,
    trials: n,
    proportion: p,
    confidence,
    continuity,
    ci_low: ciLow,
    ci_high: ciHigh,
    width: ciHigh - ciLow,
  };
}

// ---------- 4. Two-Proportion Z-Test ----------

export function twoProportionZ(input = {}) {
  const { k1, n1, k2, n2 } = input;
  const alpha = input.alpha ?? 0.05;
  const alternative = input.alternative ?? "two-sided";
  validateAlpha(alpha);
  validateAlternative(alternative);

  for (const [k, v] of [["k1", k1], ["n1", n1], ["k2", k2], ["n2", n2]]) {
    if (!Number.isInteger(v)) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/" + k, expected: "integer", received: String(v) });
    }
  }
  if (n1 < 1 || n2 < 1 || k1 < 0 || k1 > n1 || k2 < 0 || k2 > n2) {
    throw statError("INVALID_INPUT", "Counts must satisfy 0 <= k1 <= n1 and 0 <= k2 <= n2 with n1, n2 >= 1.");
  }

  const p1 = k1 / n1;
  const p2 = k2 / n2;
  const diff = p1 - p2;
  const pPool = (k1 + k2) / (n1 + n2);
  const sePool = Math.sqrt(pPool * (1 - pPool) * (1 / n1 + 1 / n2));
  const z = sePool > 0 ? diff / sePool : 0;

  let pValue;
  if (sePool === 0) pValue = 1;
  else if (alternative === "two-sided") pValue = 2 * normalCdf(-Math.abs(z));
  else if (alternative === "greater") pValue = normalCdf(-z);
  else pValue = normalCdf(z);

  const zCrit = normalQuantile(1 - alpha / 2);
  const seUnpooled = Math.sqrt((p1 * (1 - p1)) / n1 + (p2 * (1 - p2)) / n2);

  return {
    test: "two-prop-z",
    alternative,
    alpha,
    k1,
    n1,
    k2,
    n2,
    p1,
    p2,
    diff,
    relative_lift: p2 > 0 ? (p1 - p2) / p2 : null,
    z,
    p_value: pValue,
    significant: pValue < alpha,
    ci_low: diff - zCrit * seUnpooled,
    ci_high: diff + zCrit * seUnpooled,
  };
}

// ---------- 5. Pearson Chi-Square Test of Independence ----------

function validateTable(table, { require2x2 = false } = {}) {
  if (!Array.isArray(table) || table.length < 2) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/table", expected: "2D array of non-negative integers (>= 2 rows)", received: typeof table });
  }
  const cols = Array.isArray(table[0]) ? table[0].length : 0;
  if (cols < 2) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/table/0", expected: "row array with >= 2 columns", received: String(cols) });
  }
  if (require2x2 && (table.length !== 2 || cols !== 2)) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/table", expected: "2x2 integer matrix [[a,b],[c,d]]", received: table.length + "x" + cols });
  }
  for (let r = 0; r < table.length; r += 1) {
    if (!Array.isArray(table[r]) || table[r].length !== cols) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/table/" + r, expected: "row of length " + cols, received: String(table[r]?.length) });
    }
    for (let c = 0; c < cols; c += 1) {
      const v = table[r][c];
      if (!Number.isInteger(v) || v < 0) {
        throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/table/" + r + "/" + c, expected: "non-negative integer", received: String(v) });
      }
    }
  }
  return { rows: table.length, cols };
}

export function chiSquareTest(input = {}) {
  const { table, yates = false, alpha = 0.05 } = input;
  validateAlpha(alpha);
  const { rows, cols } = validateTable(table);

  const rowSums = table.map((r) => r.reduce((a, b) => a + b, 0));
  const colSums = Array.from({ length: cols }, (_, c) => table.reduce((a, r) => a + r[c], 0));
  const total = rowSums.reduce((a, b) => a + b, 0);
  if (total === 0 || rowSums.some((s) => s === 0) || colSums.some((s) => s === 0)) {
    throw statError("DEGENERATE_TABLE", "Contingency table has a zero row or column total.");
  }

  const useYates = Boolean(yates && rows === 2 && cols === 2);
  let chi2 = 0;
  let minExpected = Infinity;
  let belowFive = 0;
  const expected = [];
  for (let r = 0; r < rows; r += 1) {
    const expRow = [];
    for (let c = 0; c < cols; c += 1) {
      const exp = (rowSums[r] * colSums[c]) / total;
      expRow.push(exp);
      if (exp < minExpected) minExpected = exp;
      if (exp < 5) belowFive += 1;
      const diff = Math.abs(table[r][c] - exp);
      const adj = useYates ? Math.max(0, diff - 0.5) : diff;
      chi2 += (adj * adj) / exp;
    }
    expected.push(expRow);
  }

  const df = (rows - 1) * (cols - 1);
  const pValue = chiSquarePValue(chi2, df);
  const cramersV = Math.sqrt(chi2 / (total * Math.min(rows - 1, cols - 1)));
  const totalCells = rows * cols;
  const cochranWarning = minExpected < 1 || (belowFive / totalCells) > 0.2;
  const warnings = [];
  if (cochranWarning) {
    warnings.push(
      rows === 2 && cols === 2
        ? "Small expected cell count (< 5); use fisher exact test instead."
        : "Cochran's rule warning: small expected cell counts (< 5)."
    );
  }

  return {
    test: "chi-square",
    alpha,
    yates: useYates,
    total,
    df,
    chi2,
    p_value: pValue,
    significant: pValue < alpha,
    cramers_v: cramersV,
    min_expected: minExpected,
    cochran_warning: cochranWarning,
    expected,
    warnings,
  };
}

// ---------- 6. Exact 2x2 Fisher's Test ----------

export function fisherExact(input = {}) {
  const { table, alternative = "two-sided", alpha = 0.05 } = input;
  validateAlpha(alpha);
  validateAlternative(alternative);
  validateTable(table, { require2x2: true });

  const [[a, b], [c, d]] = table;
  const r1 = a + b;
  const r2 = c + d;
  const c1 = a + c;
  const n = r1 + r2;
  if (n === 0) {
    throw statError("DEGENERATE_TABLE", "Fisher exact table total must be > 0.");
  }
  if (n > MAX_FISHER_TOTAL) {
    throw statError("LIMIT_EXCEEDED", "Fisher exact table total (" + n + ") exceeds cap (" + MAX_FISHER_TOTAL + "); use chi-square.", {
      exitCode: EXIT_CODES.UNAVAILABLE,
      fix: "Use chi-square for large contingency tables with total > " + MAX_FISHER_TOTAL + ".",
      context: { total: n, max_total: MAX_FISHER_TOTAL },
    });
  }

  const logDenom = logChoose(n, c1);
  const probOf = (x) => Math.exp(logChoose(r1, x) + logChoose(r2, c1 - x) - logDenom);
  const xMin = Math.max(0, r1 - (b + d));
  const xMax = Math.min(r1, c1);
  const pObs = probOf(a);

  let pLess = 0;
  let pGreater = 0;
  let pTwo = 0;
  for (let x = xMin; x <= xMax; x += 1) {
    const px = probOf(x);
    if (x <= a) pLess += px;
    if (x >= a) pGreater += px;
    if (px <= pObs * (1 + 1e-12)) pTwo += px;
  }

  const clamp = (v) => Math.min(1, Math.max(0, v));
  const pValue = alternative === "two-sided" ? clamp(pTwo)
    : (alternative === "less" ? clamp(pLess) : clamp(pGreater));
  const oddsRatio = b * c === 0 ? (a * d === 0 ? NaN : Infinity) : (a * d) / (b * c);

  return {
    test: "fisher",
    alternative,
    alpha,
    table,
    odds_ratio: Number.isFinite(oddsRatio) ? oddsRatio : (oddsRatio === Infinity ? "Infinity" : null),
    p_value: pValue,
    p_two_sided: clamp(pTwo),
    p_less: clamp(pLess),
    p_greater: clamp(pGreater),
    significant: pValue < alpha,
  };
}

// ---------- 7. Multiple-Testing Correction (Benjamini-Hochberg FDR, Holm, Bonferroni) ----------

export function multipleTesting(input = {}) {
  const raw = input.p_values;
  const alpha = input.alpha ?? 0.05;
  const method = input.method ?? "bh";
  validateAlpha(alpha);
  if (!["bh", "bonferroni", "holm"].includes(method)) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/method", expected: "bh, bonferroni, or holm", received: String(method) });
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/p_values", expected: "non-empty array of p-values or {id, p_value} objects", received: typeof raw });
  }

  const items = raw.map((item, idx) => {
    const isObj = item !== null && typeof item === "object" && !Array.isArray(item);
    const id = isObj ? String(item.id ?? ("H" + (idx + 1))) : ("H" + (idx + 1));
    const p = parseStrictFiniteNumber(isObj ? item.p_value : item, "/p_values/" + idx, "p-value in [0, 1]");
    if (p < 0 || p > 1) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/p_values/" + idx, expected: "p-value in [0, 1]", received: String(p) });
    }
    return { index: idx, id, p_value: p };
  });

  const m = items.length;
  const sorted = [...items].sort((x, y) => x.p_value - y.p_value || x.index - y.index);

  // BH step-up adjusted q-values
  const bhAdj = new Array(m);
  let minSoFar = 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    const rank = i + 1;
    const rawQ = (sorted[i].p_value * m) / rank;
    minSoFar = Math.min(minSoFar, rawQ);
    bhAdj[i] = Math.min(1, minSoFar);
  }

  // Holm step-down adjusted p-values
  const holmAdj = new Array(m);
  let maxSoFar = 0;
  for (let i = 0; i < m; i += 1) {
    const rawH = sorted[i].p_value * (m - i);
    maxSoFar = Math.max(maxSoFar, rawH);
    holmAdj[i] = Math.min(1, maxSoFar);
  }

  const results = new Array(m);
  for (let i = 0; i < m; i += 1) {
    const item = sorted[i];
    const bonf = Math.min(1, item.p_value * m);
    const bh = bhAdj[i];
    const holm = holmAdj[i];
    const selected = method === "bh" ? bh : (method === "holm" ? holm : bonf);
    results[item.index] = {
      id: item.id,
      p_value: item.p_value,
      bh_q_value: bh,
      holm_p_value: holm,
      bonferroni_p_value: bonf,
      rejected: selected <= alpha,
    };
  }

  return {
    test: "fdr",
    method,
    alpha,
    m,
    rejected_count: results.filter((r) => r.rejected).length,
    results,
  };
}

// ---------- 8. Sample-Size & Statistical Power Sanity ----------

export function powerAnalysis(input = {}) {
  const mode = input.mode ?? "means";
  const alpha = input.alpha ?? 0.05;
  const ratio = input.ratio ?? 1; // n2 / n1
  const alternative = input.alternative ?? "two-sided";
  validateAlpha(alpha);
  validateAlternative(alternative);
  if (!Number.isFinite(ratio) || ratio <= 0) {
    throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/ratio", expected: "positive number", received: String(ratio) });
  }

  const zAlpha = normalQuantile(alternative === "two-sided" ? 1 - alpha / 2 : 1 - alpha);

  if (mode === "means") {
    const sd = input.sd ?? 1;
    const signedDelta = input.delta !== undefined
      ? (typeof input.delta === "number" ? input.delta : NaN)
      : (input.effect_size !== undefined ? (typeof input.effect_size === "number" ? input.effect_size * sd : NaN) : NaN);
    if (!Number.isFinite(sd) || sd <= 0) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/sd", expected: "positive number", received: String(sd) });
    }
    if (!Number.isFinite(signedDelta) || signedDelta === 0) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/delta", expected: "non-zero MDE delta or effect_size", received: String(signedDelta) });
    }
    const delta = Math.abs(signedDelta);
    const d = signedDelta / sd;

    if (input.n1 !== undefined) {
      const n1 = input.n1;
      const n2 = input.n2 ?? Math.round(n1 * ratio);
      if (!Number.isInteger(n1) || n1 < 2 || !Number.isInteger(n2) || n2 < 2) {
        throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/n1", expected: "integer >= 2", received: String(n1) });
      }
      const df = n1 + n2 - 2;
      const se = sd * Math.sqrt(1 / n1 + 1 / n2);
      const signedNcp = signedDelta / se;
      const achieved = noncentralTPower(signedNcp, df, alpha, alternative);

      // Solve exact positive MDE achieving 0.80 power under the noncentral t distribution
      const mdeSign = alternative === "less" ? -1 : 1;
      const powerForMde = (mdeMag) => noncentralTPower((mdeSign * mdeMag) / se, df, alpha, alternative);
      let mdeLo = 0;
      const tCrit80 = studentTQuantile(alternative === "two-sided" ? 1 - alpha / 2 : 1 - alpha, df);
      let mdeHi = Math.max(se, (tCrit80 + normalQuantile(0.8) + 1) * se);
      for (let i = 0; i < 60 && powerForMde(mdeHi) < 0.8; i += 1) mdeHi *= 2;
      for (let i = 0; i < 64; i += 1) {
        const mid = 0.5 * (mdeLo + mdeHi);
        if (powerForMde(mid) < 0.8) mdeLo = mid;
        else mdeHi = mid;
        if (mdeHi - mdeLo <= 1e-12 * (1 + Math.abs(mid))) break;
      }
      const mde80 = 0.5 * (mdeLo + mdeHi);

      return {
        test: "power",
        mode: "means",
        solve_for: "power",
        alpha,
        alternative,
        n1,
        n2,
        total_n: n1 + n2,
        df,
        delta: signedDelta,
        sd,
        cohens_d: d,
        achieved_power: achieved,
        mde_at_80_power: mde80,
        underpowered: achieved < 0.8,
        warnings: achieved < 0.8 ? ["Study is underpowered (< 0.80) for the target delta."] : [],
      };
    }

    if ((alternative === "greater" && signedDelta < 0) || (alternative === "less" && signedDelta > 0)) {
      throw statError("INFEASIBLE_DIRECTION", "One-sided alternative '" + alternative + "' opposes the signed effect (" + signedDelta + "); sample size cannot achieve target power.", {
        fix: "Align delta/effect_size sign with alternative, or use alternative='two-sided'.",
      });
    }
    const targetPower = input.power ?? 0.8;
    validateAlpha(1 - targetPower, "/power");
    const minN1 = Math.max(2, Math.ceil(2 / ratio));
    const powerAtN1 = (candN1) => {
      const candN2 = Math.max(2, Math.ceil(candN1 * ratio));
      const df = candN1 + candN2 - 2;
      const se = sd * Math.sqrt(1 / candN1 + 1 / candN2);
      return noncentralTPower(signedDelta / se, df, alpha, alternative);
    };
    let n1;
    if (powerAtN1(minN1) >= targetPower) {
      n1 = minN1;
    } else {
      const zBeta = normalQuantile(targetPower);
      const n1Normal = (1 + 1 / ratio) * Math.pow((zAlpha + zBeta) / (delta / sd), 2);
      let lo = minN1;
      let hi = Math.max(minN1 + 1, Math.ceil(n1Normal) + 2);
      const MAX_N1 = 1e9;
      while (powerAtN1(hi) < targetPower && hi < MAX_N1) {
        lo = hi;
        hi = Math.min(MAX_N1, hi * 2);
      }
      if (powerAtN1(hi) < targetPower) {
        throw statError("SAMPLE_SIZE_OVERFLOW", "Required sample size exceeds solver cap (1e9 per arm) for the requested effect size and power.", {
          fix: "Increase delta/effect_size or relax alpha/power.",
        });
      }
      while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (powerAtN1(mid) >= targetPower) hi = mid;
        else lo = mid;
      }
      n1 = hi;
    }
    const n2 = Math.max(2, Math.ceil(n1 * ratio));
    return {
      test: "power",
      mode: "means",
      solve_for: "sample_size",
      alpha,
      alternative,
      target_power: targetPower,
      delta,
      sd,
      cohens_d: d,
      n1,
      n2,
      total_n: n1 + n2,
      df: n1 + n2 - 2,
      achieved_power: powerAtN1(n1),
      warnings: [],
    };
  }

  if (mode === "proportions") {
    const p1 = input.baseline_rate;
    const p2 = input.treatment_rate !== undefined ? input.treatment_rate
      : (input.mde !== undefined ? p1 + input.mde : NaN);
    if (!Number.isFinite(p1) || p1 <= 0 || p1 >= 1) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/baseline_rate", expected: "number in (0, 1)", received: String(p1) });
    }
    if (!Number.isFinite(p2) || p2 <= 0 || p2 >= 1 || p2 === p1) {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/treatment_rate", expected: "number in (0, 1) differing from baseline_rate", received: String(p2) });
    }
    const signedDiff = p2 - p1;
    const diff = Math.abs(signedDiff);
    const pBar = (p1 + ratio * p2) / (1 + ratio);
    const nullStd = Math.sqrt(pBar * (1 - pBar) * (1 + 1 / ratio));
    const altStd = Math.sqrt(p1 * (1 - p1) + (p2 * (1 - p2)) / ratio);

    if (input.n1 !== undefined) {
      const n1 = input.n1;
      const n2 = input.n2 ?? Math.round(n1 * ratio);
      if (!Number.isInteger(n1) || n1 < 2 || !Number.isInteger(n2) || n2 < 2) {
        throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/n1", expected: "integer >= 2", received: String(n1) });
      }
      const rActual = n2 / n1;
      const pb = (p1 + rActual * p2) / (1 + rActual);
      const seNull = Math.sqrt(pb * (1 - pb) * (1 / n1 + 1 / n2));
      const seAlt = Math.sqrt((p1 * (1 - p1)) / n1 + (p2 * (1 - p2)) / n2);
      let achieved;
      if (alternative === "two-sided") {
        achieved = Math.min(1, normalCdf((diff - zAlpha * seNull) / seAlt) + normalCdf((-diff - zAlpha * seNull) / seAlt));
      } else if (alternative === "greater") {
        achieved = normalCdf((signedDiff - zAlpha * seNull) / seAlt);
      } else {
        achieved = normalCdf((-signedDiff - zAlpha * seNull) / seAlt);
      }
      const z80 = normalQuantile(0.8);
      const mde80 = (zAlpha + z80) * Math.sqrt(p1 * (1 - p1) * (1 / n1 + 1 / n2));
      return {
        test: "power",
        mode: "proportions",
        solve_for: "power",
        alpha,
        alternative,
        n1,
        n2,
        total_n: n1 + n2,
        baseline_rate: p1,
        treatment_rate: p2,
        mde: signedDiff,
        achieved_power: achieved,
        mde_at_80_power: mde80,
        underpowered: achieved < 0.8,
        warnings: achieved < 0.8 ? ["Experiment is underpowered (< 0.80) for the target conversion lift."] : [],
      };
    }

    if ((alternative === "greater" && signedDiff < 0) || (alternative === "less" && signedDiff > 0)) {
      throw statError("INFEASIBLE_DIRECTION", "One-sided alternative '" + alternative + "' opposes the treatment minus baseline difference (" + signedDiff + "); sample size cannot achieve target power.", {
        fix: "Align treatment_rate/mde direction with alternative, or use alternative='two-sided'.",
      });
    }
    const targetPower = input.power ?? 0.8;
    validateAlpha(1 - targetPower, "/power");
    const zBeta = normalQuantile(targetPower);
    const n1 = Math.ceil(Math.pow((zAlpha * nullStd + zBeta * altStd) / diff, 2));
    const n2 = Math.ceil(n1 * ratio);
    return {
      test: "power",
      mode: "proportions",
      solve_for: "sample_size",
      alpha,
      alternative,
      target_power: targetPower,
      baseline_rate: p1,
      treatment_rate: p2,
      mde: p2 - p1,
      n1,
      n2,
      total_n: n1 + n2,
      warnings: [],
    };
  }

  throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/mode", expected: "means or proportions", received: String(mode) });
}

export function runTestDispatch(testName, params) {
  switch (testName) {
    case "welch-t": return welchTTest(params);
    case "mann-whitney": return mannWhitneyU(params);
    case "wilson-ci": return wilsonCi(params);
    case "two-prop-z": return twoProportionZ(params);
    case "chi-square": return chiSquareTest(params);
    case "fisher": return fisherExact(params);
    case "fdr": return multipleTesting(params);
    case "power": return powerAnalysis(params);
    default:
      throw statError("UNKNOWN_TEST", "Unknown statistical test: " + testName, {
        fix: "Use one of: welch-t, mann-whitney, wilson-ci, two-prop-z, chi-square, fisher, fdr, power, batch.",
      });
  }
}

export function runBatchSpec(spec) {
  if (!spec || typeof spec !== "object" || !Array.isArray(spec.checks) || spec.checks.length === 0) {
    throw schemaError({
      skill: SKILL,
      prefix: "STAT",
      pointer: "/checks",
      expected: "non-empty array of { id?, test, params, expected?, tolerance? }",
      received: typeof spec?.checks,
    });
  }
  const results = [];
  const mismatches = [];
  for (let i = 0; i < spec.checks.length; i += 1) {
    const item = spec.checks[i];
    if (!item || typeof item !== "object" || typeof item.test !== "string") {
      throw schemaError({ skill: SKILL, prefix: "STAT", pointer: "/checks/" + i + "/test", expected: "test name string", received: typeof item?.test });
    }
    const id = item.id || ("check_" + (i + 1));
    const computed = runTestDispatch(item.test, item.params || {});
    const tol = item.tolerance ?? 1e-4;
    if (typeof tol !== "number" || !Number.isFinite(tol) || tol < 0) {
      throw schemaError({
        skill: SKILL,
        prefix: "STAT",
        pointer: "/checks/" + i + "/tolerance",
        expected: "finite non-negative number",
        received: String(item.tolerance),
      });
    }
    const itemMismatches = [];
    if (item.expected && typeof item.expected === "object") {
      for (const [k, expVal] of Object.entries(item.expected)) {
        const actVal = computed[k];
        if (typeof expVal === "number") {
          if (!Number.isFinite(expVal)) {
            throw schemaError({
              skill: SKILL,
              prefix: "STAT",
              pointer: "/checks/" + i + "/expected/" + k,
              expected: "finite number",
              received: String(expVal),
            });
          }
          if (typeof actVal !== "number" || !Number.isFinite(actVal) || Math.abs(actVal - expVal) > tol) {
            itemMismatches.push({ field: k, expected: expVal, actual: actVal, tolerance: tol });
          }
        } else if (actVal !== expVal) {
          itemMismatches.push({ field: k, expected: expVal, actual: actVal });
        }
      }
    }
    if (itemMismatches.length) {
      mismatches.push({ id, test: item.test, mismatches: itemMismatches });
    }
    results.push({ id, test: item.test, ok: itemMismatches.length === 0, result: computed, mismatches: itemMismatches });
  }
  return {
    ok: mismatches.length === 0,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: mismatches.length,
    results,
    mismatches,
  };
}

function formatHuman(res) {
  return JSON.stringify(res, null, 2) + "\n";
}

const USAGE = [
  "Usage: node scripts/stats-check.mjs <test|batch> --input <params.json> [--out <file>] [--force] [--json]",
  "  Tests: welch-t | mann-whitney | wilson-ci | two-prop-z | chi-square | fisher | fdr | power | batch",
  "  --input <file.json>     JSON parameters for the chosen test (or --params '<json>')",
  "  --selftest [--json]",
].join("\n");

function buildSelftestCases() {
  return [
    {
      name: "welch-t-golden",
      run: async () => {
        const r = welchTTest({ a: [10, 12, 14, 16, 18], b: [20, 22, 24, 26, 28] });
        // Equal variances sd=sqrt(10), n=5, diff=-10, se=sqrt(4)=2, t=-5, df=8
        if (Math.abs(r.t - (-5)) > 1e-10 || Math.abs(r.df - 8) > 1e-10 || Math.abs(r.p_value - 0.001052825793366539) > 1e-6) {
          return { ok: false, reason: "unexpected welch-t: " + JSON.stringify({ t: r.t, df: r.df, p: r.p_value }) };
        }
        return { ok: true };
      },
    },
    {
      name: "wilson-ci-golden",
      run: async () => {
        const r = wilsonCi({ successes: 50, trials: 100, confidence: 0.95 });
        if (Math.abs(r.ci_low - 0.40383153) > 1e-6 || Math.abs(r.ci_high - 0.59616847) > 1e-6) {
          return { ok: false, reason: "unexpected wilson-ci: " + JSON.stringify([r.ci_low, r.ci_high]) };
        }
        return { ok: true };
      },
    },
    {
      name: "fisher-and-chi-square-golden",
      run: async () => {
        // Fisher's lady tasting tea: [[3,1],[1,3]] -> two-sided p = 17/35 = 0.4857142857
        const f = fisherExact({ table: [[3, 1], [1, 3]] });
        if (Math.abs(f.p_value - (17 / 35)) > 1e-9) {
          return { ok: false, reason: "unexpected fisher p=" + f.p_value };
        }
        const c = chiSquareTest({ table: [[30, 10], [10, 30]] });
        if (Math.abs(c.chi2 - 20) > 1e-9 || Math.abs(c.p_value - 7.74421643e-6) > 1e-8) {
          return { ok: false, reason: "unexpected chi2=" + c.chi2 + " p=" + c.p_value };
        }
        return { ok: true };
      },
    },
    {
      name: "bh-fdr-and-power-golden",
      run: async () => {
        const fdr = multipleTesting({ p_values: [0.001, 0.008, 0.039, 0.041, 0.23], alpha: 0.05 });
        if (fdr.rejected_count !== 2 || Math.abs(fdr.results[0].bh_q_value - 0.005) > 1e-9) {
          return { ok: false, reason: "unexpected bh fdr: " + JSON.stringify(fdr.results) };
        }
        const pw = powerAnalysis({ mode: "means", delta: 0.5, sd: 1, alpha: 0.05, power: 0.8 });
        if (pw.n1 !== 64) {
          return { ok: false, reason: "expected n1=64 for d=0.5 alpha=0.05 power=0.80 under t distribution, got " + pw.n1 };
        }
        return { ok: true };
      },
    },
  ];
}

export async function runStatsCli(argv = process.argv.slice(2), opts = {}) {
  return runCli({
    skill: SKILL,
    prefix: "STAT",
    argv,
    usage: USAGE,
    spec: {
      input: { type: "string" },
      params: { type: "string" },
      out: { type: "string" },
    },
    selftest: buildSelftestCases(),
    stdout: opts.stdout,
    stderr: opts.stderr,
    traceDir: opts.traceDir,
    main: async ({ flags, positionals }) => {
      const cmd = positionals[0];
      if (!cmd) {
        throw statError("USAGE", "Missing test subcommand.", {
          fix: "Specify one of: welch-t, mann-whitney, wilson-ci, two-prop-z, chi-square, fisher, fdr, power, batch.",
        });
      }
      let rawJson;
      if (flags.input) {
        const absIn = resolve(flags.input);
        try {
          const realIn = realpathSync(absIn);
          const st = lstatSync(realIn);
          if (!st.isFile()) {
            throw statError("USAGE", "--input must point to a regular JSON file: " + flags.input, {
              fix: "Pass a regular JSON file path to --input.",
              context: { path: absIn },
            });
          }
          if (st.size > 16 * 1024 * 1024) {
            throw statError("INPUT_TOO_LARGE", "--input file exceeds 16 MiB safety cap.", {
              exitCode: EXIT_CODES.UNAVAILABLE,
              fix: "Keep JSON parameter files under 16 MiB.",
              context: { path: absIn, bytes: st.size },
            });
          }
          rawJson = readFileSync(realIn, "utf8");
        } catch (err) {
          if (err instanceof SkillError) throw err;
          throw statError("INPUT_NOT_FOUND", "Could not read --input file: " + flags.input, {
            fix: "Verify the JSON parameter file exists and rerun.",
            context: { path: absIn, code: err?.code },
          });
        }
      } else if (flags.params) {
        rawJson = flags.params;
      } else {
        throw statError("USAGE", "Provide parameters via --input <file.json> or --params '<json>'.", {
          fix: "Pass --input <params.json> or --params '<json>' and rerun.",
        });
      }
      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        throw statError("INVALID_JSON", "Parameters are not valid JSON: " + err.message, {
          fix: "Fix JSON syntax in the input parameters and rerun.",
        });
      }

      if (cmd === "batch") {
        const res = runBatchSpec(parsed);
        if (flags.out) {
          writeJsonAtomic(flags.out, res, { force: flags.force, skill: SKILL, prefix: "STAT" });
        }
        return {
          data: res,
          text: formatHuman(res),
          exitCode: res.ok ? EXIT_CODES.OK : EXIT_CODES.FINDINGS,
        };
      }

      const res = runTestDispatch(cmd, parsed);
      const payload = { ok: true, ...res };
      if (flags.out) {
        writeJsonAtomic(flags.out, payload, { force: flags.force, skill: SKILL, prefix: "STAT" });
      }
      const hasWarnings = Array.isArray(res.warnings) && res.warnings.length > 0;
      return {
        data: payload,
        text: formatHuman(payload),
        exitCode: hasWarnings ? EXIT_CODES.WARNINGS : EXIT_CODES.OK,
      };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runStatsCli();
  process.exit(code);
}
