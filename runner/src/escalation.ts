// Deterministic Tier-1 -> Tier-2 escalation ranking (hard-capped at <= 38 skills),
// sequential early-stop pass^3 state machine over the 12 canonical TrialOutcomeState values,
// and honest per-model reporting matrix labeling unmeasured cells explicitly.
import { ALL_SUBJECT_MODELS, TIER1_MODELS, TIER2_MODELS } from "./policy.ts";

/** Closed 12-state trial outcome vocabulary matching pinned gstack-evals (src/trial/stop-codes.ts). */
export const TRIAL_OUTCOME_STATES = [
  "pass",
  "fail",
  "incomplete:output_cap",
  "incomplete:timeout",
  "incomplete:provider_error",
  "incomplete:judge_format",
  "incomplete:precheck_error",
  "incomplete:sandbox_error",
  "incomplete:arm_mismatch",
  "ambiguous_send",
  "budget_exhausted",
  "skipped_math",
] as const;

export type TrialOutcomeState = (typeof TRIAL_OUTCOME_STATES)[number];
export type ScoredOutcomeState = "pass" | "fail";
export type StopSubcode = Exclude<TrialOutcomeState, ScoredOutcomeState>;

export const SCORED_OUTCOME_STATES: readonly ScoredOutcomeState[] = ["pass", "fail"];
export const NON_SCORED_OUTCOME_STATES: readonly StopSubcode[] = TRIAL_OUTCOME_STATES.filter(
  (s): s is StopSubcode => s !== "pass" && s !== "fail",
);

const STATE_SET: ReadonlySet<string> = new Set(TRIAL_OUTCOME_STATES);
export const isTrialOutcomeState = (v: unknown): v is TrialOutcomeState => typeof v === "string" && STATE_SET.has(v);
export const isScoredOutcome = (v: TrialOutcomeState | null | undefined): v is ScoredOutcomeState => v === "pass" || v === "fail";

/** Hard escalation cap for Tier 2 heavyweights (claude-fable-5-2, gpt-6.2-astra). */
export const MAX_TIER2_ESCALATIONS = 38;
export const DEFAULT_BASELINE_CEILING = 0.75;
export const DEFAULT_SPREAD_FLOOR_PTS = 15;

export interface EarlyStopEvaluation {
  /** Whether to stop scheduling further trials for this (model, arm, task) cell. */
  stop: boolean;
  /** True when an ambiguous_send halted the cell and manual reconciliation is required before recovery. */
  requires_reconciliation: boolean;
  /** Next 1-based trial index to execute, or null when done/stopped. */
  next_trial: number | null;
  /** Recorded trial states plus any skipped_math entries generated after a verified scored fail. */
  states: TrialOutcomeState[];
  /** Trial-1 pass rate indicator (strictly from Trial 1 only; null when Trial 1 is not scored). */
  pass_at_1: boolean | null;
  /** Exact pass^k indicator: true if all k trials passed, false if any trial had a verified scored fail, else null. */
  pass_pow_k: boolean | null;
  /** Reason explaining the decision. */
  reason: string;
}

/**
 * Evaluates sequential early-stop pass^k state progression:
 * - Only a verified scored "fail" may mark later trials as "skipped_math" (when fullK is false).
 * - Non-scored incomplete:* or budget_exhausted outcomes NEVER count as scored fails and NEVER trigger skipped_math.
 * - ambiguous_send halts immediately with requires_reconciliation: true (never blindly retried or marked skipped_math).
 * - pass_at_1 is derived strictly from Trial 1 only.
 */
export function evaluateEarlyStop(
  observed: readonly TrialOutcomeState[],
  options: { plannedTrials?: number; fullK?: boolean } = {},
): EarlyStopEvaluation {
  const k = options.plannedTrials ?? 3;
  const fullK = options.fullK === true;
  const states: TrialOutcomeState[] = [...observed];

  const t1 = states[0];
  const passAt1 = t1 === "pass" ? true : t1 === "fail" ? false : null;

  if (states.includes("ambiguous_send")) {
    return {
      stop: true,
      requires_reconciliation: true,
      next_trial: null,
      states,
      pass_at_1: passAt1,
      pass_pow_k: null,
      reason: "ambiguous_send halts trial without retry until ledger/journal reconciliation completes",
    };
  }

  if (states.includes("budget_exhausted")) {
    return {
      stop: true,
      requires_reconciliation: false,
      next_trial: null,
      states,
      pass_at_1: passAt1,
      pass_pow_k: states.slice(0, k).includes("fail") ? false : null,
      reason: "budget_exhausted stopped further dispatches without miscounting as fail",
    };
  }

  // Only a verified scored "fail" triggers early-stop skipped_math for undispatched remaining slots when fullK is off.
  // Real observed trials already completed after a fail are preserved verbatim, never overwritten with skipped_math.
  const firstFailIdx = states.indexOf("fail");
  if (firstFailIdx >= 0 && !fullK) {
    const out = [...states];
    while (out.length < k) out.push("skipped_math");
    return {
      stop: true,
      requires_reconciliation: false,
      next_trial: null,
      states: out,
      pass_at_1: passAt1,
      pass_pow_k: false,
      reason:
        out.length > states.length
          ? "verified scored fail on trial " + (firstFailIdx + 1) + "; remaining trial(s) marked skipped_math"
          : "verified scored fail on trial " + (firstFailIdx + 1) + "; all observed trials preserved",
    };
  }

  const window = states.slice(0, k);
  const hasVerifiedFail = window.includes("fail");

  // Any non-scored incomplete:* outcome must NEVER trigger skipped_math or convert itself into fail;
  // however, if an earlier trial already produced a verified scored fail, pass^k is already proven false.
  const last = states.at(-1);
  if (last && !isScoredOutcome(last) && last !== "skipped_math") {
    return {
      stop: true,
      requires_reconciliation: false,
      next_trial: null,
      states,
      pass_at_1: passAt1,
      pass_pow_k: hasVerifiedFail ? false : null,
      reason: "non-scored outcome " + last + " halts cell without marking skipped_math or fail",
    };
  }

  if (states.length >= k) {
    const allScored = window.every(isScoredOutcome);
    const passPowK = hasVerifiedFail ? false : !allScored ? null : window.every((s) => s === "pass");
    return {
      stop: true,
      requires_reconciliation: false,
      next_trial: null,
      states,
      pass_at_1: passAt1,
      pass_pow_k: passPowK,
      reason: passPowK === true ? "all " + k + " trials passed" : passPowK === false ? "scored fail recorded across full-k trials" : "completed with non-scored cells",
    };
  }

  return {
    stop: false,
    requires_reconciliation: false,
    next_trial: states.length + 1,
    states,
    pass_at_1: passAt1,
    pass_pow_k: hasVerifiedFail ? false : null,
    reason: "continue to trial " + (states.length + 1) + " of " + k,
  };
}

export interface EscalationCandidate {
  skill: string;
  layer: "layer1_only" | "layer2_behavioral";
  safetyFlag: boolean;
  flagship: boolean;
  /** Baseline (control) pass rate in [0, 1]. */
  baselinePassRate: number;
  /** Observed Tier-1 spread across models in percentage points (0..100). */
  tier1SpreadPts: number;
  /** Relative usage weight (>= 0). */
  usage: number;
  /** Outcome uncertainty weight (>= 0). */
  uncertainty: number;
}

export type EscalationStatus =
  | "escalated"
  | "not_measured:escalation_cap"
  | "not_measured:tier1_only"
  | "not_measured:layer1_deterministic";

export interface EscalationDecision {
  skill: string;
  status: EscalationStatus;
  rank: number | null;
  score: number;
  triggers: string[];
  tier1_models: readonly string[];
  tier2_models: readonly string[];
}

export interface EscalationPlan {
  cap: number;
  escalated_count: number;
  overflow_count: number;
  decisions: EscalationDecision[];
}

/**
 * Deterministic Tier-1 -> Tier-2 escalation planner.
 * Ranking priority: safetyFlag > flagship > (usage * uncertainty) > skill slug (asc).
 * Hard-capped at <= 38 (default); qualifiers beyond cap are labeled not_measured:escalation_cap.
 */
export function rankTier2Escalations(
  candidates: readonly EscalationCandidate[],
  options: { cap?: number; baselineCeiling?: number; spreadFloorPts?: number } = {},
): EscalationPlan {
  const cap = options.cap ?? MAX_TIER2_ESCALATIONS;
  const baselineCeiling = options.baselineCeiling ?? DEFAULT_BASELINE_CEILING;
  const spreadFloorPts = options.spreadFloorPts ?? DEFAULT_SPREAD_FLOOR_PTS;

  const qualified: Array<{ c: EscalationCandidate; triggers: string[]; score: number }> = [];
  const decisions = new Map<string, EscalationDecision>();

  for (const c of candidates) {
    const score = Math.round(Math.max(0, c.usage) * Math.max(0, c.uncertainty) * 1_000_000) / 1_000_000;
    if (c.layer === "layer1_only") {
      decisions.set(c.skill, {
        skill: c.skill,
        status: "not_measured:layer1_deterministic",
        rank: null,
        score,
        triggers: [],
        tier1_models: [],
        tier2_models: [],
      });
      continue;
    }

    const triggers: string[] = [];
    if (c.safetyFlag) triggers.push("safety_flag");
    if (c.flagship) triggers.push("flagship");
    if (c.baselinePassRate < baselineCeiling && c.tier1SpreadPts >= spreadFloorPts) {
      triggers.push("baseline_lt_75_and_spread_ge_15");
    }

    if (triggers.length === 0) {
      decisions.set(c.skill, {
        skill: c.skill,
        status: "not_measured:tier1_only",
        rank: null,
        score,
        triggers: [],
        tier1_models: [...TIER1_MODELS],
        tier2_models: [],
      });
    } else {
      qualified.push({ c, triggers, score });
    }
  }

  qualified.sort((a, b) => {
    if (a.c.safetyFlag !== b.c.safetyFlag) return a.c.safetyFlag ? -1 : 1;
    if (a.c.flagship !== b.c.flagship) return a.c.flagship ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    return a.c.skill.localeCompare(b.c.skill);
  });

  let escalatedCount = 0;
  let overflowCount = 0;
  qualified.forEach((item, idx) => {
    const rank = idx + 1;
    const withinCap = rank <= cap;
    if (withinCap) escalatedCount++;
    else overflowCount++;
    decisions.set(item.c.skill, {
      skill: item.c.skill,
      status: withinCap ? "escalated" : "not_measured:escalation_cap",
      rank,
      score: item.score,
      triggers: item.triggers,
      tier1_models: [...TIER1_MODELS],
      tier2_models: withinCap ? [...TIER2_MODELS] : [],
    });
  });

  const ordered = candidates.map((c) => decisions.get(c.skill)!);
  return {
    cap,
    escalated_count: escalatedCount,
    overflow_count: overflowCount,
    decisions: ordered,
  };
}

export type MatrixCellStatus =
  | "measured"
  | "cached"
  | "skipped_math"
  | "incomplete"
  | "not_measured:layer1_deterministic"
  | "not_measured:tier1_only"
  | "not_measured:escalation_cap";

/** Builds a per-model honest reporting row ensuring unmeasured Tier-2 or Layer-1 cells are labeled explicitly. */
export function buildSkillModelMatrixRow(
  decision: EscalationDecision,
  observedByModel: Readonly<Record<string, "measured" | "cached" | "skipped_math" | "incomplete">> = {},
): Record<string, MatrixCellStatus> {
  const row: Record<string, MatrixCellStatus> = {};
  for (const model of ALL_SUBJECT_MODELS) {
    if (Object.hasOwn(observedByModel, model)) {
      row[model] = observedByModel[model]!;
      continue;
    }
    if (decision.status === "not_measured:layer1_deterministic") {
      row[model] = "not_measured:layer1_deterministic";
    } else if ((TIER2_MODELS as readonly string[]).includes(model)) {
      row[model] = decision.status === "escalated" ? "incomplete" : decision.status;
    } else {
      row[model] = "incomplete";
    }
  }
  return row;
}
