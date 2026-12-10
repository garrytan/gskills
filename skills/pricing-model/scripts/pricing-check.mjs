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

export const SKILL = "pricing-model";
export const PREFIX = "PRICING";

function schemaError(pointer, expected, received, opts = {}) {
  return makeSchemaError({ ...opts, pointer, expected, received });
}


export const DEFAULT_CONFIG = Object.freeze({
  min_gross_margin_pct: 60,
  critical_gross_margin_pct: 30,
  min_ltv_cac: 3.0,
  critical_ltv_cac: 1.5,
  max_payback_months: 12,
  critical_payback_months: 24,
  min_tier_price_step: 1.35,
  max_annual_discount_pct: 35,
  max_tier_margin_drop_pp: 10,
  unit_price_inversion_tolerance: 1.05,
  claimed_rel_tolerance: 0.02,
  claimed_abs_tolerance: 0.1,
  horizon_months: 60,
  default_sensitivity_deltas: [-20, -10, 0, 10, 20],
});

const SEVERITY_RANK = Object.freeze({
  info: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

const USAGE =
  "usage: node skills/pricing-model/scripts/pricing-check.mjs <spec.json|-> [--json] [--sensitivity] [--fail-on critical|high|medium|low|none] [--disable <rule-id>] [--config <json|file>] [--out <path> [--force]] [--selftest]";

function round2(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

function round4(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return null;
  return Math.round(n * 10000) / 10000;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseConfigOption(raw) {
  if (!raw) return { ...DEFAULT_CONFIG };
  let parsed;
  try {
    const trimmed = String(raw).trim();
    if (trimmed.startsWith("{")) {
      parsed = JSON.parse(trimmed);
    } else if (existsSync(trimmed)) {
      const realCfg = realpathSync(resolve(trimmed));
      const cst = lstatSync(realCfg);
      if (!cst.isFile() || cst.size > 1024 * 1024) throw new Error("config must be a regular JSON file <= 1 MiB");
      parsed = JSON.parse(readFileSync(realCfg, "utf8"));
    } else {
      throw new Error("config must be a JSON object string or existing JSON file path");
    }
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
        context: { config: String(raw).slice(0, 120) },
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
        fix: 'Wrap threshold overrides in a JSON object, e.g. {"min_ltv_cac": 2.5}.',
      },
    );
  }
  const merged = { ...DEFAULT_CONFIG };
  for (const [k, v] of Object.entries(parsed)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, k)) continue;
    if (k === "default_sensitivity_deltas") {
      if (!Array.isArray(v) || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
        throw schemaError("/config/" + k, "array of finite numbers", typeof v, { skill: SKILL, prefix: PREFIX });
      }
      merged[k] = v;
    } else {
      if (typeof v !== "number" || !Number.isFinite(v)) {
        throw schemaError("/config/" + k, "finite number", typeof v, { skill: SKILL, prefix: PREFIX });
      }
      merged[k] = v;
    }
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
        context: { received: value },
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

export function validatePricingSpec(spec) {
  const errOpts = { skill: SKILL, prefix: PREFIX };
  if (!isPlainObject(spec)) {
    throw schemaError("/", "JSON object", Array.isArray(spec) ? "array" : typeof spec, {
      ...errOpts,
      example: '{"currency":"USD","tiers":[{"id":"pro","name":"Pro","price_monthly":49,"variable_cost_monthly":8,"cac":180,"monthly_churn_rate":0.03}]}',
    });
  }
  if (spec.currency !== undefined && (typeof spec.currency !== "string" || !spec.currency.trim())) {
    throw schemaError("/currency", "non-empty string", typeof spec.currency, { ...errOpts, example: '"USD"' });
  }
  if (spec.fixed_monthly_cost !== undefined && (typeof spec.fixed_monthly_cost !== "number" || !Number.isFinite(spec.fixed_monthly_cost) || spec.fixed_monthly_cost < 0)) {
    throw schemaError("/fixed_monthly_cost", "number >= 0", String(spec.fixed_monthly_cost), { ...errOpts, example: "25000" });
  }
  if (!Array.isArray(spec.tiers) || spec.tiers.length === 0) {
    throw schemaError("/tiers", "non-empty array of tier objects", Array.isArray(spec.tiers) ? "empty array" : typeof spec.tiers, {
      ...errOpts,
      example: '[{"id":"starter","name":"Starter","price_monthly":29,"variable_cost_monthly":5,"cac":120,"monthly_churn_rate":0.04}]',
    });
  }
  const seenIds = new Set();
  for (let i = 0; i < spec.tiers.length; i++) {
    const t = spec.tiers[i];
    const p = "/tiers/" + i;
    if (!isPlainObject(t)) throw schemaError(p, "object", typeof t, errOpts);
    if (typeof t.id !== "string" || !t.id.trim()) throw schemaError(p + "/id", "non-empty string", typeof t.id, errOpts);
    if (seenIds.has(t.id)) throw schemaError(p + "/id", "unique tier id", "duplicate " + t.id, errOpts);
    seenIds.add(t.id);
    if (typeof t.name !== "string" || !t.name.trim()) throw schemaError(p + "/name", "non-empty string", typeof t.name, errOpts);
    for (const numField of ["price_monthly", "variable_cost_monthly", "cac"]) {
      const v = t[numField];
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw schemaError(p + "/" + numField, "number >= 0", String(v), errOpts);
      }
    }
    if (typeof t.monthly_churn_rate !== "number" || !Number.isFinite(t.monthly_churn_rate) || t.monthly_churn_rate < 0 || t.monthly_churn_rate >= 1) {
      throw schemaError(p + "/monthly_churn_rate", "number in [0, 1)", String(t.monthly_churn_rate), { ...errOpts, example: "0.03" });
    }
    if (t.expansion_rate_monthly !== undefined && (typeof t.expansion_rate_monthly !== "number" || !Number.isFinite(t.expansion_rate_monthly) || t.expansion_rate_monthly < 0 || t.expansion_rate_monthly >= 1)) {
      throw schemaError(p + "/expansion_rate_monthly", "number in [0, 1)", String(t.expansion_rate_monthly), errOpts);
    }
    if (t.price_annual !== undefined && (typeof t.price_annual !== "number" || !Number.isFinite(t.price_annual) || t.price_annual < 0)) {
      throw schemaError(p + "/price_annual", "number >= 0", String(t.price_annual), errOpts);
    }
    if (t.active_customers !== undefined && (!Number.isInteger(t.active_customers) || t.active_customers < 0)) {
      throw schemaError(p + "/active_customers", "integer >= 0", String(t.active_customers), errOpts);
    }
    if (t.included_units !== undefined && (typeof t.included_units !== "number" || !Number.isFinite(t.included_units) || t.included_units <= 0)) {
      throw schemaError(p + "/included_units", "number > 0", String(t.included_units), errOpts);
    }
    if (t.overage_unit_price !== undefined && (typeof t.overage_unit_price !== "number" || !Number.isFinite(t.overage_unit_price) || t.overage_unit_price < 0)) {
      throw schemaError(p + "/overage_unit_price", "number >= 0", String(t.overage_unit_price), errOpts);
    }
    if (t.claimed !== undefined && !isPlainObject(t.claimed)) {
      throw schemaError(p + "/claimed", "object", typeof t.claimed, errOpts);
    }
  }
  if (spec.cohorts !== undefined) {
    if (!Array.isArray(spec.cohorts)) throw schemaError("/cohorts", "array", typeof spec.cohorts, errOpts);
    for (let i = 0; i < spec.cohorts.length; i++) {
      const c = spec.cohorts[i];
      const p = "/cohorts/" + i;
      if (!isPlainObject(c)) throw schemaError(p, "object", typeof c, errOpts);
      if (typeof c.id !== "string" || !c.id.trim()) throw schemaError(p + "/id", "non-empty string", typeof c.id, errOpts);
      if (typeof c.cac !== "number" || !Number.isFinite(c.cac) || c.cac < 0) throw schemaError(p + "/cac", "number >= 0", String(c.cac), errOpts);
      if (typeof c.arpu_monthly !== "number" || !Number.isFinite(c.arpu_monthly) || c.arpu_monthly < 0) throw schemaError(p + "/arpu_monthly", "number >= 0", String(c.arpu_monthly), errOpts);
      if (c.gross_margin_pct !== undefined && (typeof c.gross_margin_pct !== "number" || !Number.isFinite(c.gross_margin_pct) || c.gross_margin_pct < 0 || c.gross_margin_pct > 100)) {
        throw schemaError(p + "/gross_margin_pct", "number in [0, 100]", String(c.gross_margin_pct), errOpts);
      }
      if (!Array.isArray(c.monthly_retention) || c.monthly_retention.length === 0) {
        throw schemaError(p + "/monthly_retention", "non-empty array of retention fractions in [0, 1]", typeof c.monthly_retention, errOpts);
      }
      for (let m = 0; m < c.monthly_retention.length; m++) {
        const r = c.monthly_retention[m];
        if (typeof r !== "number" || !Number.isFinite(r) || r < 0 || r > 1) {
          throw schemaError(p + "/monthly_retention/" + m, "number in [0, 1]", String(r), errOpts);
        }
      }
    }
  }
  if (spec.sensitivity !== undefined) {
    if (!isPlainObject(spec.sensitivity)) throw schemaError("/sensitivity", "object", typeof spec.sensitivity, errOpts);
    for (const key of ["price_deltas_pct", "churn_deltas_pct", "cac_deltas_pct"]) {
      const arr = spec.sensitivity[key];
      if (arr !== undefined && (!Array.isArray(arr) || !arr.every((n) => typeof n === "number" && Number.isFinite(n)))) {
        throw schemaError("/sensitivity/" + key, "array of finite numbers", typeof arr, errOpts);
      }
    }
  }
}

function matchesClaimed(claimed, computed, cfg) {
  if (computed === null || computed === undefined || !Number.isFinite(computed)) return false;
  const absDiff = Math.abs(claimed - computed);
  if (absDiff <= cfg.claimed_abs_tolerance) return true;
  const denom = Math.max(Math.abs(computed), 1e-9);
  return absDiff / denom <= cfg.claimed_rel_tolerance;
}

function buildSensitivityForTier(tier, cfg, deltas) {
  const priceDeltas = deltas.price_deltas_pct ?? cfg.default_sensitivity_deltas;
  const churnDeltas = deltas.churn_deltas_pct ?? cfg.default_sensitivity_deltas;
  const cacDeltas = deltas.cac_deltas_pct ?? cfg.default_sensitivity_deltas;

  const priceByChurn = [];
  const breachPoints = [];
  for (const dp of priceDeltas) {
    const p = tier.price_monthly * (1 + dp / 100);
    const gp = p - tier.variable_cost_monthly;
    const gm = p > 0 ? (gp / p) * 100 : null;
    const row = { price_delta_pct: dp, price_monthly: round2(p), gross_margin_pct: round2(gm), cells: [] };
    for (const dc of churnDeltas) {
      const churn = tier.monthly_churn_rate * (1 + dc / 100);
      const ltv = churn > 0 ? gp / churn : gp * cfg.horizon_months;
      const ltvCac = tier.cac > 0 ? ltv / tier.cac : null;
      const payback = gp > 0 && tier.cac > 0 ? tier.cac / gp : (tier.cac === 0 ? 0 : null);
      const cell = {
        churn_delta_pct: dc,
        monthly_churn_rate: round4(churn),
        ltv: round2(ltv),
        ltv_cac: round2(ltvCac),
        payback_months: round2(payback),
      };
      row.cells.push(cell);
      if ((ltvCac !== null && ltvCac < cfg.min_ltv_cac) || (payback !== null && payback > cfg.max_payback_months) || gp <= 0) {
        breachPoints.push({
          axis: "price_x_churn",
          price_delta_pct: dp,
          churn_delta_pct: dc,
          ltv_cac: cell.ltv_cac,
          payback_months: cell.payback_months,
        });
      }
    }
    priceByChurn.push(row);
  }

  const priceByCac = [];
  for (const dp of priceDeltas) {
    const p = tier.price_monthly * (1 + dp / 100);
    const gp = p - tier.variable_cost_monthly;
    const ltv = tier.monthly_churn_rate > 0 ? gp / tier.monthly_churn_rate : gp * cfg.horizon_months;
    const row = { price_delta_pct: dp, price_monthly: round2(p), cells: [] };
    for (const dCac of cacDeltas) {
      const cac = tier.cac * (1 + dCac / 100);
      const ltvCac = cac > 0 ? ltv / cac : null;
      const payback = gp > 0 && cac > 0 ? cac / gp : (cac === 0 ? 0 : null);
      const cell = {
        cac_delta_pct: dCac,
        cac: round2(cac),
        ltv_cac: round2(ltvCac),
        payback_months: round2(payback),
      };
      row.cells.push(cell);
      if ((ltvCac !== null && ltvCac < cfg.min_ltv_cac) || (payback !== null && payback > cfg.max_payback_months) || gp <= 0) {
        breachPoints.push({
          axis: "price_x_cac",
          price_delta_pct: dp,
          cac_delta_pct: dCac,
          ltv_cac: cell.ltv_cac,
          payback_months: cell.payback_months,
        });
      }
    }
    priceByCac.push(row);
  }

  return {
    tier_id: tier.id,
    price_by_churn: priceByChurn,
    price_by_cac: priceByCac,
    breach_count: breachPoints.length,
    sample_breaches: breachPoints.slice(0, 6),
  };
}

export function evaluatePricingModel(spec, { config = DEFAULT_CONFIG, disabled = new Set(), includeSensitivity = false } = {}) {
  validatePricingSpec(spec);
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const findings = [];
  const addFinding = (rule_id, severity, subject, message, details = {}) => {
    if (disabled.has(rule_id)) return;
    findings.push({ rule_id, severity, subject, message, ...details });
  };

  const fixedCost = spec.fixed_monthly_cost ?? 0;
  const tierResults = [];

  for (const t of spec.tiers) {
    const expansion = t.expansion_rate_monthly ?? 0;
    const gp = t.price_monthly - t.variable_cost_monthly;
    const gmPct = t.price_monthly > 0 ? (gp / t.price_monthly) * 100 : (t.variable_cost_monthly > 0 ? -100 : 0);
    const isPaid = t.price_monthly > 0;
    const netChurn = t.monthly_churn_rate - expansion;

    let ltv;
    let ltvBasis;
    if (t.monthly_churn_rate === 0) {
      ltv = gp * cfg.horizon_months;
      ltvBasis = "capped_horizon_" + cfg.horizon_months + "m";
      if (isPaid) {
        addFinding(
          "pricing/zero-churn-assumption",
          "medium",
          t.id,
          "Tier '" + t.name + "' assumes 0% monthly churn; LTV capped at " + cfg.horizon_months + "-month horizon.",
          { metric: "monthly_churn_rate", value: 0 },
        );
      }
    } else {
      ltv = gp / t.monthly_churn_rate;
      ltvBasis = "gross_churn";
    }

    let netLtv = null;
    if (expansion > 0) {
      if (netChurn <= 0) {
        netLtv = gp * cfg.horizon_months;
        addFinding(
          "pricing/negative-net-churn-horizon",
          "info",
          t.id,
          "Tier '" + t.name + "' has negative net churn (" + round2(netChurn * 100) + "%/mo); net LTV capped at " + cfg.horizon_months + " months.",
          { metric: "net_churn_rate", value: round4(netChurn) },
        );
      } else {
        netLtv = gp / netChurn;
      }
    }

    const ltvCac = t.cac > 0 ? ltv / t.cac : null;
    const paybackMonths = gp > 0 && t.cac > 0 ? t.cac / gp : (t.cac === 0 ? 0 : null);
    const annualDiscountPct =
      t.price_annual !== undefined && t.price_monthly > 0
        ? (1 - t.price_annual / (t.price_monthly * 12)) * 100
        : null;
    const unitPrice = t.included_units ? t.price_monthly / t.included_units : null;
    const breakevenCustomers = fixedCost > 0 && gp > 0 ? Math.ceil(fixedCost / gp) : null;

    if (isPaid && gp <= 0) {
      addFinding(
        "pricing/negative-gross-margin",
        "critical",
        t.id,
        "Paid tier '" + t.name + "' has non-positive monthly gross profit (" + round2(gp) + ").",
        { metric: "gross_profit_monthly", value: round2(gp) },
      );
    } else if (isPaid && gmPct < cfg.critical_gross_margin_pct) {
      addFinding(
        "pricing/low-gross-margin",
        "high",
        t.id,
        "Tier '" + t.name + "' gross margin (" + round2(gmPct) + "%) is below critical floor (" + cfg.critical_gross_margin_pct + "%).",
        { metric: "gross_margin_pct", value: round2(gmPct), threshold: cfg.critical_gross_margin_pct },
      );
    } else if (isPaid && gmPct < cfg.min_gross_margin_pct) {
      addFinding(
        "pricing/low-gross-margin",
        "medium",
        t.id,
        "Tier '" + t.name + "' gross margin (" + round2(gmPct) + "%) is below target (" + cfg.min_gross_margin_pct + "%).",
        { metric: "gross_margin_pct", value: round2(gmPct), threshold: cfg.min_gross_margin_pct },
      );
    }

    if (isPaid && ltvCac !== null) {
      if (ltvCac < cfg.critical_ltv_cac) {
        addFinding(
          "pricing/weak-ltv-cac",
          "high",
          t.id,
          "Tier '" + t.name + "' LTV:CAC (" + round2(ltvCac) + "x) is below critical threshold (" + cfg.critical_ltv_cac + "x).",
          { metric: "ltv_cac", value: round2(ltvCac), threshold: cfg.critical_ltv_cac },
        );
      } else if (ltvCac < cfg.min_ltv_cac) {
        addFinding(
          "pricing/weak-ltv-cac",
          "medium",
          t.id,
          "Tier '" + t.name + "' LTV:CAC (" + round2(ltvCac) + "x) is below healthy target (" + cfg.min_ltv_cac + "x).",
          { metric: "ltv_cac", value: round2(ltvCac), threshold: cfg.min_ltv_cac },
        );
      }
    }

    if (isPaid && paybackMonths !== null) {
      if (paybackMonths > cfg.critical_payback_months) {
        addFinding(
          "pricing/slow-payback",
          "high",
          t.id,
          "Tier '" + t.name + "' CAC payback (" + round2(paybackMonths) + " mo) exceeds critical ceiling (" + cfg.critical_payback_months + " mo).",
          { metric: "payback_months", value: round2(paybackMonths), threshold: cfg.critical_payback_months },
        );
      } else if (paybackMonths > cfg.max_payback_months) {
        addFinding(
          "pricing/slow-payback",
          "medium",
          t.id,
          "Tier '" + t.name + "' CAC payback (" + round2(paybackMonths) + " mo) exceeds target (" + cfg.max_payback_months + " mo).",
          { metric: "payback_months", value: round2(paybackMonths), threshold: cfg.max_payback_months },
        );
      }
    }

    if (annualDiscountPct !== null) {
      if (annualDiscountPct < 0) {
        addFinding(
          "pricing/annual-premium",
          "high",
          t.id,
          "Tier '" + t.name + "' annual price (" + t.price_annual + ") exceeds 12x monthly (" + round2(t.price_monthly * 12) + ").",
          { metric: "annual_discount_pct", value: round2(annualDiscountPct) },
        );
      } else if (annualDiscountPct > cfg.max_annual_discount_pct) {
        addFinding(
          "pricing/annual-discount-excessive",
          "medium",
          t.id,
          "Tier '" + t.name + "' annual discount (" + round2(annualDiscountPct) + "%) exceeds " + cfg.max_annual_discount_pct + "%.",
          { metric: "annual_discount_pct", value: round2(annualDiscountPct), threshold: cfg.max_annual_discount_pct },
        );
      }
    }

    if (unitPrice !== null && t.overage_unit_price !== undefined && t.overage_unit_price < unitPrice * 0.95) {
      addFinding(
        "pricing/overage-undercuts-base",
        "medium",
        t.id,
        "Tier '" + t.name + "' overage unit price (" + round4(t.overage_unit_price) + ") undercuts included unit price (" + round4(unitPrice) + "), weakening upgrade incentives.",
        { metric: "overage_unit_price", value: round4(t.overage_unit_price), base_unit_price: round4(unitPrice) },
      );
    }

    if (t.claimed) {
      const checkMap = {
        gross_margin_pct: gmPct,
        ltv,
        ltv_cac: ltvCac,
        payback_months: paybackMonths,
        annual_discount_pct: annualDiscountPct,
      };
      for (const [k, claimedVal] of Object.entries(t.claimed)) {
        if (!Object.hasOwn(checkMap, k) || typeof claimedVal !== "number" || !Number.isFinite(claimedVal)) continue;
        const computedVal = checkMap[k];
        if (!matchesClaimed(claimedVal, computedVal, cfg)) {
          addFinding(
            "pricing/math-mismatch",
            "high",
            t.id,
            "Tier '" + t.name + "' claimed " + k + "=" + claimedVal + " disagrees with recomputed " + round2(computedVal) + ".",
            { metric: k, claimed: claimedVal, computed: round2(computedVal) },
          );
        }
      }
    }

    tierResults.push({
      id: t.id,
      name: t.name,
      price_monthly: t.price_monthly,
      price_annual: t.price_annual ?? null,
      variable_cost_monthly: t.variable_cost_monthly,
      gross_profit_monthly: round2(gp),
      gross_margin_pct: round2(gmPct),
      cac: t.cac,
      monthly_churn_rate: t.monthly_churn_rate,
      expansion_rate_monthly: expansion,
      ltv: round2(ltv),
      ltv_basis: ltvBasis,
      net_ltv: round2(netLtv),
      ltv_cac: round2(ltvCac),
      payback_months: round2(paybackMonths),
      annual_discount_pct: round2(annualDiscountPct),
      included_units: t.included_units ?? null,
      effective_unit_price: round4(unitPrice),
      overage_unit_price: t.overage_unit_price ?? null,
      breakeven_customers: breakevenCustomers,
      active_customers: t.active_customers ?? null,
    });
  }

  // Cross-tier cannibalization, margin inversion, and price compression checks
  const paidTiers = tierResults
    .filter((t) => t.price_monthly > 0)
    .sort((a, b) => a.price_monthly - b.price_monthly);

  for (let i = 0; i < paidTiers.length - 1; i++) {
    const low = paidTiers[i];
    const high = paidTiers[i + 1];
    const ratio = high.price_monthly / low.price_monthly;
    if (ratio < cfg.min_tier_price_step) {
      addFinding(
        "pricing/tier-price-compression",
        "medium",
        low.id + "->" + high.id,
        "Adjacent paid tiers '" + low.name + "' (" + low.price_monthly + ") and '" + high.name + "' (" + high.price_monthly + ") are only " + round2(ratio) + "x apart (< " + cfg.min_tier_price_step + "x).",
        { lower_tier: low.id, higher_tier: high.id, price_ratio: round2(ratio) },
      );
    }
    if (low.gross_margin_pct !== null && high.gross_margin_pct !== null && low.gross_margin_pct - high.gross_margin_pct > cfg.max_tier_margin_drop_pp) {
      addFinding(
        "pricing/tier-margin-inversion",
        "medium",
        low.id + "->" + high.id,
        "Higher tier '" + high.name + "' gross margin (" + high.gross_margin_pct + "%) drops " + round2(low.gross_margin_pct - high.gross_margin_pct) + "pp below '" + low.name + "' (" + low.gross_margin_pct + "%).",
        { lower_tier: low.id, higher_tier: high.id, margin_drop_pp: round2(low.gross_margin_pct - high.gross_margin_pct) },
      );
    }
  }

  for (let i = 0; i < paidTiers.length; i++) {
    for (let j = i + 1; j < paidTiers.length; j++) {
      const low = paidTiers[i];
      const high = paidTiers[j];
      if (low.included_units && high.included_units) {
        const lowUnit = low.price_monthly / low.included_units;
        const highUnit = high.price_monthly / high.included_units;
        const splitCopies = Math.ceil(high.included_units / low.included_units);
        const splitCost = splitCopies * low.price_monthly;
        if (highUnit > lowUnit * cfg.unit_price_inversion_tolerance || splitCost < high.price_monthly) {
          addFinding(
            "pricing/tier-cannibalization",
            "high",
            low.id + "->" + high.id,
            "Tier '" + high.name + "' (" + round4(highUnit) + "/unit) is cannibalized by '" + low.name + "' (" + round4(lowUnit) + "/unit; " + splitCopies + "x " + low.name + " costs " + round2(splitCost) + " vs " + high.price_monthly + ").",
            {
              lower_tier: low.id,
              higher_tier: high.id,
              lower_unit_price: round4(lowUnit),
              higher_unit_price: round4(highUnit),
              split_copies: splitCopies,
              split_cost: round2(splitCost),
            },
          );
        }
      }
    }
  }

  // Portfolio blended summary
  let portfolio = null;
  const staffedTiers = tierResults.filter((t) => typeof t.active_customers === "number" && t.active_customers > 0);
  if (staffedTiers.length > 0) {
    const totalCustomers = staffedTiers.reduce((s, t) => s + t.active_customers, 0);
    const totalMrr = staffedTiers.reduce((s, t) => s + t.price_monthly * t.active_customers, 0);
    const totalGp = staffedTiers.reduce((s, t) => s + (t.price_monthly - t.variable_cost_monthly) * t.active_customers, 0);
    const blendedArpa = totalCustomers > 0 ? totalMrr / totalCustomers : 0;
    const blendedGm = totalMrr > 0 ? (totalGp / totalMrr) * 100 : 0;
    portfolio = {
      active_customers: totalCustomers,
      mrr: round2(totalMrr),
      arr: round2(totalMrr * 12),
      gross_profit_monthly: round2(totalGp),
      blended_arpa: round2(blendedArpa),
      blended_gross_margin_pct: round2(blendedGm),
      fixed_monthly_cost: fixedCost,
      operating_surplus_monthly: round2(totalGp - fixedCost),
      breakeven_covered: fixedCost === 0 ? true : totalGp >= fixedCost,
    };
  }

  // Cohort LTV:CAC & payback analysis
  const cohortResults = [];
  for (const c of spec.cohorts || []) {
    const gmFraction = (c.gross_margin_pct ?? 80) / 100;
    let cumGp = 0;
    let paybackMonth = c.cac === 0 ? 0 : null;
    let nonMonotonicMonth = null;
    for (let m = 0; m < c.monthly_retention.length; m++) {
      if (m > 0 && c.monthly_retention[m] > c.monthly_retention[m - 1] + 1e-9 && nonMonotonicMonth === null) {
        nonMonotonicMonth = m;
      }
      const prevCum = cumGp;
      const monthGp = c.arpu_monthly * gmFraction * c.monthly_retention[m];
      cumGp += monthGp;
      if (paybackMonth === null && cumGp >= c.cac && monthGp > 0) {
        const frac = (c.cac - prevCum) / monthGp;
        paybackMonth = m + frac;
      }
    }
    if (nonMonotonicMonth !== null) {
      addFinding(
        "pricing/cohort-retention-nonmonotonic",
        "medium",
        c.id,
        "Cohort '" + c.id + "' retention increases at month " + nonMonotonicMonth + " (" + c.monthly_retention[nonMonotonicMonth - 1] + " -> " + c.monthly_retention[nonMonotonicMonth] + "); verify logo vs net dollar retention.",
        { month: nonMonotonicMonth },
      );
    }
    const cohortLtvCac = c.cac > 0 ? cumGp / c.cac : null;
    if (cohortLtvCac !== null && cohortLtvCac < cfg.min_ltv_cac) {
      addFinding(
        "pricing/cohort-weak-ltv-cac",
        cohortLtvCac < cfg.critical_ltv_cac ? "high" : "medium",
        c.id,
        "Cohort '" + c.id + "' observed LTV:CAC (" + round2(cohortLtvCac) + "x over " + c.monthly_retention.length + " mo) is below target (" + cfg.min_ltv_cac + "x).",
        { metric: "cohort_ltv_cac", value: round2(cohortLtvCac), observed_months: c.monthly_retention.length },
      );
    }
    cohortResults.push({
      id: c.id,
      months_observed: c.monthly_retention.length,
      cac: c.cac,
      arpu_monthly: c.arpu_monthly,
      gross_margin_pct: round2(gmFraction * 100),
      observed_ltv: round2(cumGp),
      observed_ltv_cac: round2(cohortLtvCac),
      payback_month: round2(paybackMonth),
      end_retention: c.monthly_retention[c.monthly_retention.length - 1],
    });
  }

  const sensitivity = includeSensitivity
    ? paidTiers.map((t) => buildSensitivityForTier(t, cfg, spec.sensitivity || {}))
    : undefined;

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;

  return {
    ok: counts.critical === 0 && counts.high === 0,
    currency: spec.currency || "USD",
    fixed_monthly_cost: fixedCost,
    tiers: tierResults,
    portfolio,
    cohorts: cohortResults,
    ...(sensitivity ? { sensitivity } : {}),
    findings,
    summary: {
      tiers_checked: tierResults.length,
      cohorts_checked: cohortResults.length,
      findings_total: findings.length,
      by_severity: counts,
    },
    effective_config: cfg,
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
  lines.push("Pricing Model Audit (" + report.currency + ")");
  lines.push("");
  for (const t of report.tiers) {
    lines.push(
      "- " + t.name + " (" + t.id + "): " + t.price_monthly + "/mo | GM " + t.gross_margin_pct + "% | LTV " +
      t.ltv + " | LTV:CAC " + (t.ltv_cac ?? "n/a") + "x | Payback " + (t.payback_months ?? "n/a") + " mo" +
      (t.effective_unit_price !== null ? " | Unit " + t.effective_unit_price : ""),
    );
  }
  if (report.portfolio) {
    lines.push("");
    lines.push(
      "Portfolio: " + report.portfolio.active_customers + " customers | MRR " + report.portfolio.mrr +
      " | Blended GM " + report.portfolio.blended_gross_margin_pct + "% | Breakeven covered: " +
      (report.portfolio.breakeven_covered ? "yes" : "no"),
    );
  }
  if (report.cohorts.length) {
    lines.push("");
    for (const c of report.cohorts) {
      lines.push(
        "- Cohort " + c.id + " (" + c.months_observed + "m): observed LTV " + c.observed_ltv +
        " | LTV:CAC " + (c.observed_ltv_cac ?? "n/a") + "x | payback month " + (c.payback_month ?? "not reached"),
      );
    }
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

function readSpecInput(inputArg) {
  let raw;
  try {
    if (inputArg === "-") {
      raw = readFileSync(0, "utf8");
    } else {
      const realIn = realpathSync(resolve(inputArg));
      const st = lstatSync(realIn);
      if (!st.isFile() || st.size > 16 * 1024 * 1024) {
        throw new Error("input must be a regular file <= 16 MiB");
      }
      raw = readFileSync(realIn, "utf8");
    }
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "READ_FAILED"),
      "Could not read pricing spec: " + inputArg,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.RUNTIME,
        side_effects: "none",
        retries_safe: 1,
        fix: "Verify the file path exists and is readable, or pipe JSON via '-'.",
        context: { input: inputArg },
        cause: err,
      },
    );
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw schemaError("/", "valid JSON pricing model", "malformed JSON", {
      skill: SKILL,
      prefix: PREFIX,
      example: '{"currency":"USD","tiers":[{"id":"pro","name":"Pro","price_monthly":49,"variable_cost_monthly":8,"cac":180,"monthly_churn_rate":0.03}]}',
    });
  }
}

const SELFTEST_CASES = [
  {
    name: "healthy-3tier-model-clean",
    run: () => {
      const report = evaluatePricingModel({
        currency: "USD",
        fixed_monthly_cost: 12000,
        tiers: [
          { id: "starter", name: "Starter", price_monthly: 49, price_annual: 490, variable_cost_monthly: 7, cac: 240, monthly_churn_rate: 0.035, included_units: 5, active_customers: 200 },
          { id: "growth", name: "Growth", price_monthly: 149, price_annual: 1490, variable_cost_monthly: 20, cac: 650, monthly_churn_rate: 0.025, included_units: 20, active_customers: 120 },
          { id: "scale", name: "Scale", price_monthly: 399, price_annual: 3990, variable_cost_monthly: 55, cac: 1800, monthly_churn_rate: 0.015, included_units: 60, active_customers: 40 },
        ],
      }, { includeSensitivity: true });
      if (report.findings.length !== 0) throw new Error("expected 0 findings, got " + report.findings.length);
      if (!report.sensitivity || report.sensitivity.length !== 3) throw new Error("expected 3 sensitivity grids");
      return { ok: true, detail: "3 tiers clean, sensitivity computed" };
    },
  },
  {
    name: "detects-cannibalization-and-math-mismatch",
    run: () => {
      const report = evaluatePricingModel({
        currency: "USD",
        tiers: [
          { id: "basic", name: "Basic", price_monthly: 20, variable_cost_monthly: 3, cac: 80, monthly_churn_rate: 0.04, included_units: 10 },
          { id: "team", name: "Team", price_monthly: 100, variable_cost_monthly: 10, cac: 300, monthly_churn_rate: 0.03, included_units: 30, claimed: { ltv_cac: 25.0 } },
        ],
      });
      const rules = new Set(report.findings.map((f) => f.rule_id));
      if (!rules.has("pricing/tier-cannibalization")) throw new Error("missed tier cannibalization");
      if (!rules.has("pricing/math-mismatch")) throw new Error("missed claimed math mismatch");
      return { ok: true, detail: "caught cannibalization + math mismatch" };
    },
  },
  {
    name: "rejects-invalid-schema-with-pointer",
    run: () => {
      try {
        evaluatePricingModel({ tiers: [{ id: "x", name: "X", price_monthly: -5, variable_cost_monthly: 1, cac: 10, monthly_churn_rate: 0.05 }] });
      } catch (err) {
        if (err instanceof SkillError && err.exitCode === EXIT_CODES.USAGE && err.context.pointer === "/tiers/0/price_monthly") {
          return { ok: true, detail: "exit 2 with JSON pointer" };
        }
        throw err;
      }
      throw new Error("expected schema error");
    },
  },
];

export async function runPricingCli(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    usage: USAGE,
    spec: {
      sensitivity: { type: "boolean", default: false },
      out: { type: "string", default: undefined },
    },
    selftest: SELFTEST_CASES,
    stdout: io.stdout,
    stderr: io.stderr,
    main: ({ flags, positionals }) => {
      if (positionals.length !== 1) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Provide exactly one pricing spec JSON path (or '-' for stdin).",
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
      const spec = readSpecInput(positionals[0]);
      const report = evaluatePricingModel(spec, {
        config: cfg,
        disabled,
        includeSensitivity: Boolean(flags.sensitivity),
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
  const code = await runPricingCli(process.argv.slice(2));
  process.exit(code);
}
