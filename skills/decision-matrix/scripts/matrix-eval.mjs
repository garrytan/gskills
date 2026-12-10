#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  schemaError as makeSchemaError,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const SKILL = "decision-matrix";
export const PREFIX = "DECIDE";

function schemaError(pointer, expected, received, opts = {}) {
  return makeSchemaError({ ...opts, pointer, expected, received });
}


export const DEFAULT_CONFIG = Object.freeze({
  perturbation_pct: 20,
  min_winning_margin_pct: 3.0,
  max_single_criterion_weight: 0.5,
  weight_sum_tolerance: 1e-4,
  tie_epsilon: 1e-9,
});

const SEVERITY_RANK = Object.freeze({
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

const USAGE =
  "usage: node skills/decision-matrix/scripts/matrix-eval.mjs <matrix.json|-> [--json] [--perturbation <pct>] [--fail-on critical|high|medium|low|none] [--disable <rule-id>] [--config <json|file>] [--out <path> [--force]] [--selftest]";

function round4(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 10000) / 10000;
}

function round2(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseConfigOption(raw) {
  if (!raw) return { ...DEFAULT_CONFIG };
  let parsed;
  try {
    const trimmed = String(raw).trim();
    if (trimmed.startsWith("{")) parsed = JSON.parse(trimmed);
    else if (existsSync(trimmed)) {
      const realCfg = realpathSync(resolve(trimmed));
      const cst = lstatSync(realCfg);
      if (!cst.isFile() || cst.size > 1024 * 1024) throw new Error("config must be a regular JSON file <= 1 MiB");
      parsed = JSON.parse(readFileSync(realCfg, "utf8"));
    }
    else throw new Error("config must be a JSON object string or existing JSON file path");
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "CONFIG_INVALID"),
      "Invalid --config value: " + (err?.message || "parse error"),
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a valid JSON object string or path to a JSON config file.",
      },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "CONFIG_INVALID"),
      "--config must decode to a JSON object.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: 'Wrap overrides in a JSON object, e.g. {"perturbation_pct": 25}.',
      },
    );
  }
  const merged = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw schemaError("/config/" + k, "finite number", typeof v, { skill: SKILL, prefix: PREFIX });
    }
    merged[k] = v;
  }
  return merged;
}

function parseFailOn(raw) {
  const value = String(raw ?? "high").trim().toLowerCase();
  if (value === "none") return null;
  if (!Object.hasOwn(SEVERITY_RANK, value)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "USAGE"),
      "Invalid --fail-on level: " + value,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass --fail-on critical|high|medium|low|none.",
      },
    );
  }
  return value;
}

function expandDisabled(rawList) {
  const out = new Set();
  for (const entry of rawList || []) {
    for (const part of String(entry).split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return out;
}

export function validateMatrixSpec(spec) {
  const errOpts = { skill: SKILL, prefix: PREFIX };
  if (!isPlainObject(spec)) {
    throw schemaError("/", "JSON object", Array.isArray(spec) ? "array" : typeof spec, {
      ...errOpts,
      example: '{"criteria":[{"id":"cost","name":"Cost","weight":0.5,"direction":"lower"},{"id":"speed","name":"Speed","weight":0.5}],"options":[{"id":"a","name":"Option A","scores":{"cost":4,"speed":8}},{"id":"b","name":"Option B","scores":{"cost":6,"speed":7}}]}',
    });
  }
  const scaleMin = spec.scale?.min ?? 0;
  const scaleMax = spec.scale?.max ?? 10;
  if (spec.scale !== undefined) {
    if (!isPlainObject(spec.scale)) throw schemaError("/scale", "object {min, max}", typeof spec.scale, errOpts);
    if (typeof scaleMin !== "number" || !Number.isFinite(scaleMin)) throw schemaError("/scale/min", "finite number", String(scaleMin), errOpts);
    if (typeof scaleMax !== "number" || !Number.isFinite(scaleMax) || scaleMax <= scaleMin) {
      throw schemaError("/scale/max", "number > scale.min", String(scaleMax), errOpts);
    }
  }
  if (spec.perturbation_pct !== undefined && (typeof spec.perturbation_pct !== "number" || !Number.isFinite(spec.perturbation_pct) || spec.perturbation_pct <= 0 || spec.perturbation_pct >= 100)) {
    throw schemaError("/perturbation_pct", "number in (0, 100)", String(spec.perturbation_pct), errOpts);
  }
  if (!Array.isArray(spec.criteria) || spec.criteria.length === 0) {
    throw schemaError("/criteria", "non-empty array of criteria", Array.isArray(spec.criteria) ? "empty array" : typeof spec.criteria, errOpts);
  }
  const criterionIds = new Set();
  let weightSum = 0;
  for (let i = 0; i < spec.criteria.length; i++) {
    const c = spec.criteria[i];
    const p = "/criteria/" + i;
    if (!isPlainObject(c)) throw schemaError(p, "object", typeof c, errOpts);
    if (typeof c.id !== "string" || !c.id.trim()) throw schemaError(p + "/id", "non-empty string", typeof c.id, errOpts);
    if (criterionIds.has(c.id)) throw schemaError(p + "/id", "unique criterion id", "duplicate " + c.id, errOpts);
    criterionIds.add(c.id);
    if (typeof c.name !== "string" || !c.name.trim()) throw schemaError(p + "/name", "non-empty string", typeof c.name, errOpts);
    if (typeof c.weight !== "number" || !Number.isFinite(c.weight) || c.weight < 0) {
      throw schemaError(p + "/weight", "number >= 0", String(c.weight), errOpts);
    }
    if (c.direction !== undefined && c.direction !== "higher" && c.direction !== "lower") {
      throw schemaError(p + "/direction", '"higher" or "lower"', String(c.direction), errOpts);
    }
    weightSum += c.weight;
  }
  if (weightSum <= 0) {
    throw schemaError("/criteria", "positive total criterion weight", "sum=0", errOpts);
  }

  if (!Array.isArray(spec.options) || spec.options.length < 2) {
    throw schemaError("/options", "array of at least 2 options", Array.isArray(spec.options) ? "length " + spec.options.length : typeof spec.options, errOpts);
  }
  const optionIds = new Set();
  for (let i = 0; i < spec.options.length; i++) {
    const o = spec.options[i];
    const p = "/options/" + i;
    if (!isPlainObject(o)) throw schemaError(p, "object", typeof o, errOpts);
    if (typeof o.id !== "string" || !o.id.trim()) throw schemaError(p + "/id", "non-empty string", typeof o.id, errOpts);
    if (optionIds.has(o.id)) throw schemaError(p + "/id", "unique option id", "duplicate " + o.id, errOpts);
    optionIds.add(o.id);
    if (typeof o.name !== "string" || !o.name.trim()) throw schemaError(p + "/name", "non-empty string", typeof o.name, errOpts);
    if (!isPlainObject(o.scores)) throw schemaError(p + "/scores", "object mapping criterion id -> numeric score", typeof o.scores, errOpts);
    for (const cid of criterionIds) {
      const val = o.scores[cid];
      if (typeof val !== "number" || !Number.isFinite(val) || val < scaleMin || val > scaleMax) {
        throw schemaError(
          p + "/scores/" + cid,
          "number in [" + scaleMin + ", " + scaleMax + "]",
          String(val),
          errOpts,
        );
      }
    }
  }
}

function rankWithWeights(optionsNorm, weights, scaleMin, scaleMax, tieEps) {
  const scored = optionsNorm.map((o) => {
    let unitScore = 0;
    const contributions = {};
    for (let i = 0; i < weights.length; i++) {
      const contrib = weights[i] * o.values[i];
      unitScore += contrib;
      contributions[o.criterionIds[i]] = round4(contrib);
    }
    return {
      id: o.id,
      name: o.name,
      unit_score: unitScore,
      scaled_score: scaleMin + unitScore * (scaleMax - scaleMin),
      contributions,
    };
  });
  scored.sort((a, b) => {
    const diff = b.unit_score - a.unit_score;
    if (Math.abs(diff) > tieEps) return diff;
    return a.id.localeCompare(b.id);
  });
  let currentRank = 1;
  for (let i = 0; i < scored.length; i++) {
    if (i > 0 && Math.abs(scored[i].unit_score - scored[i - 1].unit_score) > tieEps) {
      currentRank = i + 1;
    }
    scored[i].rank = currentRank;
  }
  return scored;
}

export function evaluateDecisionMatrix(spec, { config = DEFAULT_CONFIG, disabled = new Set(), perturbationPct } = {}) {
  validateMatrixSpec(spec);
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const pct = perturbationPct ?? spec.perturbation_pct ?? cfg.perturbation_pct;
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0 || pct >= 100) {
    throw new SkillError(
      makeErrorCode(PREFIX, "USAGE"),
      "--perturbation must be a number in (0, 100), got: " + pct,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass --perturbation 20 (percentage between 1 and 99).",
      },
    );
  }
  const findings = [];
  const addFinding = (rule_id, severity, subject, message, details = {}) => {
    if (disabled.has(rule_id)) return;
    findings.push({ rule_id, severity, subject, message, ...details });
  };

  const scaleMin = spec.scale?.min ?? 0;
  const scaleMax = spec.scale?.max ?? 10;
  const scaleSpan = scaleMax - scaleMin;
  const rawWeightSum = spec.criteria.reduce((s, c) => s + c.weight, 0);
  const isNearOne = Math.abs(rawWeightSum - 1) <= cfg.weight_sum_tolerance;
  const isNearHundred = Math.abs(rawWeightSum - 100) <= cfg.weight_sum_tolerance * 100;
  const weightsAlreadyNormalized = isNearOne || isNearHundred;

  if (!weightsAlreadyNormalized) {
    addFinding(
      "decide/unnormalized-weights",
      "low",
      "weights",
      "Raw criterion weights sum to " + round4(rawWeightSum) + " (auto-normalized to 1.0 for scoring).",
      { raw_sum: round4(rawWeightSum) },
    );
  }

  const normalizedCriteria = spec.criteria.map((c) => {
    const w = c.weight / rawWeightSum;
    if (c.weight === 0) {
      addFinding("decide/zero-weight-criterion", "medium", c.id, "Criterion '" + c.name + "' has weight 0 and has no effect on ranking.", { criterion_id: c.id });
    }
    if (w > cfg.max_single_criterion_weight && spec.criteria.length > 1) {
      addFinding(
        "decide/dominant-single-criterion",
        "medium",
        c.id,
        "Criterion '" + c.name + "' accounts for " + round2(w * 100) + "% of total weight (> " + round2(cfg.max_single_criterion_weight * 100) + "%).",
        { criterion_id: c.id, normalized_weight: round4(w) },
      );
    }
    return {
      id: c.id,
      name: c.name,
      direction: c.direction || "higher",
      raw_weight: c.weight,
      normalized_weight: w,
    };
  });

  const criterionIds = normalizedCriteria.map((c) => c.id);
  const baseWeights = normalizedCriteria.map((c) => c.normalized_weight);

  // Normalize option scores to [0, 1] (inverting when direction === "lower")
  const optionsNorm = spec.options.map((o) => {
    const values = normalizedCriteria.map((c) => {
      const raw = o.scores[c.id];
      const norm = (raw - scaleMin) / scaleSpan;
      return c.direction === "lower" ? 1 - norm : norm;
    });
    return { id: o.id, name: o.name, criterionIds, values };
  });

  // Zero-variance criterion check
  for (let ci = 0; ci < normalizedCriteria.length; ci++) {
    const c = normalizedCriteria[ci];
    if (c.raw_weight === 0) continue;
    const first = optionsNorm[0].values[ci];
    if (optionsNorm.every((o) => Math.abs(o.values[ci] - first) <= cfg.tie_epsilon)) {
      addFinding(
        "decide/zero-variance-criterion",
        "low",
        c.id,
        "All options have identical scores on criterion '" + c.name + "', so it does not differentiate choices.",
        { criterion_id: c.id },
      );
    }
  }

  // Baseline ranking
  const baseline = rankWithWeights(optionsNorm, baseWeights, scaleMin, scaleMax, cfg.tie_epsilon);
  const baseOrder = baseline.map((r) => r.id);
  const winner = baseline[0];
  const runnerUp = baseline[1];
  const marginUnit = winner.unit_score - runnerUp.unit_score;
  const marginPct = marginUnit * 100;

  if (Math.abs(marginUnit) <= cfg.tie_epsilon) {
    addFinding(
      "decide/winner-tied",
      "high",
      winner.id + "=" + runnerUp.id,
      "Top options '" + winner.name + "' and '" + runnerUp.name + "' are exactly tied at " + round4(winner.scaled_score) + ".",
      { tied_ids: baseline.filter((r) => r.rank === 1).map((r) => r.id) },
    );
  } else if (marginPct < cfg.min_winning_margin_pct) {
    addFinding(
      "decide/thin-winning-margin",
      "medium",
      winner.id + " vs " + runnerUp.id,
      "Winning margin between '" + winner.name + "' and '" + runnerUp.name + "' is only " + round2(marginPct) + "% of scale (< " + cfg.min_winning_margin_pct + "%).",
      { margin_pct: round2(marginPct), margin_scaled: round4(marginUnit * scaleSpan) },
    );
  }

  // Pareto dominance over active (weight > 0) criteria
  const activeIndices = normalizedCriteria.map((c, idx) => (c.raw_weight > 0 ? idx : -1)).filter((i) => i >= 0);
  const dominatedOptions = [];
  for (let b = 0; b < optionsNorm.length; b++) {
    const dominators = [];
    for (let a = 0; a < optionsNorm.length; a++) {
      if (a === b) continue;
      let geAll = true;
      let gtOne = false;
      for (const ci of activeIndices) {
        const diff = optionsNorm[a].values[ci] - optionsNorm[b].values[ci];
        if (diff < -cfg.tie_epsilon) { geAll = false; break; }
        if (diff > cfg.tie_epsilon) gtOne = true;
      }
      if (geAll && gtOne) dominators.push(optionsNorm[a].id);
    }
    if (dominators.length > 0) {
      dominatedOptions.push({ option_id: optionsNorm[b].id, name: optionsNorm[b].name, dominated_by: dominators });
      addFinding(
        "decide/dominated-option",
        "info",
        optionsNorm[b].id,
        "Option '" + optionsNorm[b].name + "' is Pareto-dominated across all active criteria by: " + dominators.join(", ") + ".",
        { dominated_by: dominators },
      );
    }
  }

  // Sensitivity analysis: one-at-a-time +/-pct% weight perturbations + analytical reversal thresholds
  const frac = pct / 100;
  const oatScenarios = [];
  const winnerReversalsOat = [];
  const nonWinnerReversalsOat = [];

  const winnerNorm = optionsNorm.find((o) => o.id === winner.id);

  for (let ci = 0; ci < normalizedCriteria.length; ci++) {
    const c = normalizedCriteria[ci];
    if (c.raw_weight === 0) continue;
    for (const dir of [-1, 1]) {
      const factor = 1 + dir * frac;
      const mod = baseWeights.map((w, idx) => (idx === ci ? w * factor : w));
      const sum = mod.reduce((s, w) => s + w, 0);
      const normMod = mod.map((w) => w / sum);
      const ranked = rankWithWeights(optionsNorm, normMod, scaleMin, scaleMax, cfg.tie_epsilon);
      const newOrder = ranked.map((r) => r.id);
      const winnerChanged = ranked[0].id !== winner.id;
      const anyOrderChanged = newOrder.some((id, idx) => id !== baseOrder[idx]);
      const scenario = {
        criterion_id: c.id,
        delta_pct: dir * pct,
        new_weight: round4(normMod[ci]),
        winner_id: ranked[0].id,
        winner_changed: winnerChanged,
        order_changed: anyOrderChanged,
        order: newOrder,
      };
      oatScenarios.push(scenario);
      if (winnerChanged) winnerReversalsOat.push(scenario);
      else if (anyOrderChanged) nonWinnerReversalsOat.push(scenario);
    }
  }

  // Exact analytical minimum single-criterion weight change needed to flip #1 winner
  // Changing w_i -> w_i * (1 + alpha) changes unnormalized score difference (A - B) by:
  // (S_A - S_B) + alpha * w_i * (v_Ai - v_Bi) = 0  =>  alpha = -(S_A - S_B) / (w_i * (v_Ai - v_Bi))
  // Valid when 1 + alpha >= 0 (i.e. alpha >= -1).
  const reversalThresholds = [];
  for (let ci = 0; ci < normalizedCriteria.length; ci++) {
    const c = normalizedCriteria[ci];
    if (c.normalized_weight <= 0) continue;
    let best = null;
    for (const rival of baseline.slice(1)) {
      const rivalNorm = optionsNorm.find((o) => o.id === rival.id);
      const scoreGap = winner.unit_score - rival.unit_score;
      const valDiff = winnerNorm.values[ci] - rivalNorm.values[ci];
      if (Math.abs(valDiff) <= cfg.tie_epsilon) continue;
      const alpha = -scoreGap / (c.normalized_weight * valDiff);
      if (alpha < -1) continue; // weight cannot go negative
      const pctNeeded = alpha * 100;
      if (best === null || Math.abs(pctNeeded) < Math.abs(best.delta_pct_needed)) {
        best = {
          criterion_id: c.id,
          challenger_id: rival.id,
          delta_pct_needed: round2(pctNeeded),
          within_perturbation_band: Math.abs(pctNeeded) <= pct,
        };
      }
    }
    if (best) reversalThresholds.push(best);
  }
  reversalThresholds.sort((a, b) => Math.abs(a.delta_pct_needed) - Math.abs(b.delta_pct_needed));

  // Worst-case simultaneous +/-pct% perturbation against winner
  const jointReversals = [];
  for (const rival of baseline.slice(1)) {
    const rivalNorm = optionsNorm.find((o) => o.id === rival.id);
    const advWeights = baseWeights.map((w, ci) => {
      const diff = rivalNorm.values[ci] - winnerNorm.values[ci];
      if (diff > cfg.tie_epsilon) return w * (1 + frac);
      if (diff < -cfg.tie_epsilon) return w * (1 - frac);
      return w;
    });
    const advSum = advWeights.reduce((s, w) => s + w, 0);
    const normAdv = advWeights.map((w) => w / advSum);
    const advRanked = rankWithWeights(optionsNorm, normAdv, scaleMin, scaleMax, cfg.tie_epsilon);
    const rivalRow = advRanked.find((r) => r.id === rival.id);
    const winnerRow = advRanked.find((r) => r.id === winner.id);
    if (rivalRow.unit_score > winnerRow.unit_score + cfg.tie_epsilon) {
      jointReversals.push({
        challenger_id: rival.id,
        challenger_name: rival.name,
        challenger_score: round4(rivalRow.scaled_score),
        winner_score: round4(winnerRow.scaled_score),
        new_winner_id: advRanked[0].id,
      });
    }
  }

  if (winnerReversalsOat.length > 0) {
    const sample = winnerReversalsOat[0];
    addFinding(
      "decide/winner-unstable-oat",
      "high",
      winner.id,
      "Winner '" + winner.name + "' flips to '" + sample.winner_id + "' under single-criterion " +
      (sample.delta_pct > 0 ? "+" : "") + sample.delta_pct + "% change on '" + sample.criterion_id + "' (" +
      winnerReversalsOat.length + " reversal scenario(s)).",
      { reversals: winnerReversalsOat },
    );
  } else if (jointReversals.length > 0) {
    addFinding(
      "decide/winner-unstable-joint",
      "medium",
      winner.id,
      "Winner '" + winner.name + "' holds under single-criterion +/-" + pct + "% shifts but flips to '" +
      jointReversals[0].challenger_id + "' under simultaneous +/-" + pct + "% weight shifts.",
      { joint_reversals: jointReversals },
    );
  }
  if (nonWinnerReversalsOat.length > 0) {
    addFinding(
      "decide/rank-reversal-nonwinner",
      "low",
      "ranking",
      "Lower ranks change in " + nonWinnerReversalsOat.length + " single-criterion +/-" + pct + "% perturbation scenario(s) while #1 stays stable.",
      { count: nonWinnerReversalsOat.length },
    );
  }

  const stabilityStatus =
    winnerReversalsOat.length > 0 ? "unstable"
      : jointReversals.length > 0 ? "sensitive_joint"
        : nonWinnerReversalsOat.length > 0 ? "winner_stable_lower_swaps"
          : "robust";

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;

  return {
    ok: counts.critical === 0 && counts.high === 0,
    title: spec.title || "Decision Matrix",
    scale: { min: scaleMin, max: scaleMax },
    weights_summary: {
      raw_sum: round4(rawWeightSum),
      already_normalized: weightsAlreadyNormalized,
      criteria: normalizedCriteria.map((c) => ({
        ...c,
        normalized_weight: round4(c.normalized_weight),
      })),
    },
    ranking: baseline.map((r) => ({
      rank: r.rank,
      id: r.id,
      name: r.name,
      unit_score: round4(r.unit_score),
      scaled_score: round4(r.scaled_score),
      contributions: r.contributions,
    })),
    winner: {
      id: winner.id,
      name: winner.name,
      scaled_score: round4(winner.scaled_score),
      margin_over_runner_up: round4(marginUnit * scaleSpan),
      margin_pct_of_scale: round2(marginPct),
    },
    dominated_options: dominatedOptions,
    sensitivity: {
      perturbation_pct: pct,
      stability_status: stabilityStatus,
      oat_winner_reversals: winnerReversalsOat.length,
      oat_nonwinner_reversals: nonWinnerReversalsOat.length,
      joint_winner_reversals: jointReversals.length,
      scenarios: oatScenarios,
      joint_reversals: jointReversals,
      reversal_thresholds: reversalThresholds,
    },
    findings,
    summary: {
      options_evaluated: baseline.length,
      criteria_evaluated: normalizedCriteria.length,
      dominated_count: dominatedOptions.length,
      findings_total: findings.length,
      by_severity: counts,
    },
    effective_config: { ...cfg, perturbation_pct: pct },
    disabled_rules: [...disabled].sort(),
  };
}

function resolveExitCode(findings, failOn) {
  const threshold = failOn ? SEVERITY_RANK[failOn] : Infinity;
  let maxSev = -1;
  for (const f of findings) {
    const rank = SEVERITY_RANK[f.severity] ?? 0;
    if (rank > maxSev) maxSev = rank;
  }
  if (maxSev >= threshold) return EXIT_CODES.FINDINGS;
  if (findings.some((f) => (SEVERITY_RANK[f.severity] ?? 0) >= SEVERITY_RANK.low)) return EXIT_CODES.WARNINGS;
  return EXIT_CODES.OK;
}

function formatHuman(report) {
  const lines = [];
  lines.push(report.title + " (scale " + report.scale.min + ".." + report.scale.max + ", +/-" + report.sensitivity.perturbation_pct + "% sensitivity)");
  lines.push("");
  for (const r of report.ranking) {
    lines.push("  #" + r.rank + " " + r.name + " (" + r.id + "): " + r.scaled_score);
  }
  lines.push("");
  lines.push("Winner: " + report.winner.name + " (margin +" + report.winner.margin_over_runner_up + ", " + report.winner.margin_pct_of_scale + "% of scale)");
  lines.push("Stability: " + report.sensitivity.stability_status + " (OAT winner flips: " + report.sensitivity.oat_winner_reversals + ", joint flips: " + report.sensitivity.joint_winner_reversals + ")");
  if (report.dominated_options.length) {
    lines.push("Pareto-dominated: " + report.dominated_options.map((d) => d.id + " (by " + d.dominated_by.join("/") + ")").join(", "));
  }
  if (report.sensitivity.reversal_thresholds.length) {
    const top = report.sensitivity.reversal_thresholds[0];
    lines.push("Nearest flip point: criterion '" + top.criterion_id + "' at " + (top.delta_pct_needed > 0 ? "+" : "") + top.delta_pct_needed + "% -> " + top.challenger_id);
  }
  lines.push("");
  if (report.findings.length === 0) {
    lines.push("Findings: none (clean)");
  } else {
    lines.push("Findings (" + report.findings.length + "):");
    for (const f of report.findings) {
      lines.push("  [" + f.severity.toUpperCase() + "] " + f.rule_id + " (" + f.subject + "): " + f.message);
    }
  }
  return lines.join("\n") + "\n";
}

function readMatrixInput(inputArg) {
  let raw;
  try {
    if (inputArg === "-") {
      raw = readFileSync(0, "utf8");
    } else {
      const realIn = realpathSync(resolve(inputArg));
      const st = lstatSync(realIn);
      if (!st.isFile() || st.size > 16 * 1024 * 1024) throw new Error("matrix input must be a regular file <= 16 MiB");
      raw = readFileSync(realIn, "utf8");
    }
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "READ_FAILED"),
      "Could not read decision matrix file: " + inputArg,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.RUNTIME,
        side_effects: "none",
        retries_safe: 1,
        fix: "Verify the JSON file exists and is readable, or pass '-' for stdin.",
        context: { input: inputArg },
        cause: err,
      },
    );
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw schemaError("/", "valid JSON decision matrix", "malformed JSON", { skill: SKILL, prefix: PREFIX });
  }
}

const SELFTEST_CASES = [
  {
    name: "robust-winner-clean",
    run: () => {
      const report = evaluateDecisionMatrix({
        title: "Database Selection",
        criteria: [
          { id: "reliability", name: "Reliability", weight: 0.4 },
          { id: "cost", name: "Cost", weight: 0.3, direction: "lower" },
          { id: "velocity", name: "Dev Velocity", weight: 0.3 },
        ],
        options: [
          { id: "pg", name: "Postgres", scores: { reliability: 9, cost: 3, velocity: 8 } },
          { id: "alt", name: "AltDB", scores: { reliability: 6, cost: 5, velocity: 7 } },
        ],
      });
      if (report.winner.id !== "pg") throw new Error("expected pg winner");
      if (report.sensitivity.stability_status !== "robust") throw new Error("expected robust status");
      return { ok: true, detail: "robust winner verified" };
    },
  },
  {
    name: "detects-oat-rank-reversal-and-dominance",
    run: () => {
      const report = evaluateDecisionMatrix({
        criteria: [
          { id: "speed", name: "Speed", weight: 0.5 },
          { id: "cost", name: "Cost", weight: 0.5 },
        ],
        options: [
          { id: "fast", name: "Fast", scores: { speed: 9.2, cost: 3.0 } },
          { id: "cheap", name: "Cheap", scores: { speed: 3.0, cost: 9.0 } },
          { id: "worst", name: "Worst", scores: { speed: 2.0, cost: 2.0 } },
        ],
      });
      const rules = new Set(report.findings.map((f) => f.rule_id));
      if (!rules.has("decide/winner-unstable-oat")) throw new Error("missed OAT winner reversal");
      if (report.dominated_options.length !== 1 || report.dominated_options[0].option_id !== "worst") {
        throw new Error("missed Pareto dominated option");
      }
      return { ok: true, detail: "caught OAT flip + Pareto dominance" };
    },
  },
  {
    name: "rejects-out-of-scale-score-with-pointer",
    run: () => {
      try {
        evaluateDecisionMatrix({
          scale: { min: 1, max: 5 },
          criteria: [{ id: "fit", name: "Fit", weight: 1 }],
          options: [
            { id: "a", name: "A", scores: { fit: 6 } },
            { id: "b", name: "B", scores: { fit: 3 } },
          ],
        });
      } catch (err) {
        if (err instanceof SkillError && err.exitCode === EXIT_CODES.USAGE && err.context.pointer === "/options/0/scores/fit") {
          return { ok: true, detail: "exit 2 with JSON pointer" };
        }
        throw err;
      }
      throw new Error("expected schema error");
    },
  },
];

export async function runMatrixCli(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    usage: USAGE,
    spec: {
      perturbation: { type: "number", default: undefined },
      out: { type: "string", default: undefined },
    },
    selftest: SELFTEST_CASES,
    stdout: io.stdout,
    stderr: io.stderr,
    main: ({ flags, positionals }) => {
      if (positionals.length !== 1) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Provide exactly one decision matrix JSON path (or '-' for stdin).",
          {
            skill: SKILL,
            exitCode: EXIT_CODES.USAGE,
            side_effects: "none",
            retries_safe: 0,
            fix: "Run: " + USAGE,
          },
        );
      }
      const cfg = parseConfigOption(flags.config);
      const failOn = parseFailOn(flags["fail-on"]);
      const disabled = expandDisabled(flags.disable);
      const spec = readMatrixInput(positionals[0]);
      const report = evaluateDecisionMatrix(spec, {
        config: cfg,
        disabled,
        perturbationPct: flags.perturbation,
      });
      const exitCode = resolveExitCode(report.findings, failOn);
      report.exit_code = exitCode;
      if (flags.out) {
        if (flags.json || flags.out.endsWith(".json")) {
          writeJsonAtomic(flags.out, report, { force: flags.force, skill: SKILL, prefix: PREFIX });
        } else {
          writeFileAtomic(flags.out, formatHuman(report), { force: flags.force, skill: SKILL, prefix: PREFIX });
        }
      }
      return { data: report, text: formatHuman(report), exitCode };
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
  const code = await runMatrixCli(process.argv.slice(2));
  process.exit(code);
}
