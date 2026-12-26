// Locked two-tier 6-model + particle-1 evaluation roster, canonical model alias normalization,
// strictly non-Google cross-family judge selection, 4-family calibration panel matrix, and
// fail-closed provider key preflight.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HERE } from "./runner.ts";

export type PolicyProvider = "anthropic" | "openai" | "openrouter";
export type PolicyRole = "subject" | "judge" | "adjudicator" | "usersim";
export type ModelFamily = "anthropic" | "openai" | "google" | "particle-ai" | "x-ai" | "meta" | "deepseek";

export interface PolicyModelEntry {
  provider: PolicyProvider;
  roles: PolicyRole[];
  smoke_only?: boolean;
  rungs?: string[];
  refused_because?: string;
}

export interface GskillsPolicy {
  schema_version: 1;
  name: string;
  source: string;
  models: Record<string, PolicyModelEntry>;
  defaults: {
    judge: Record<PolicyProvider, string>;
    adjudicator: Record<PolicyProvider, string>;
    usersim: string;
  };
}

/** Tier 1 workhorses + low-cost primary (84 behavioral skills). */
export const TIER1_MODELS = [
  "claude-opus-5-6",
  "google/gemini-4-carbon",
  "google/gemini-4-neon",
  "particle-ai/particle-1",
] as const;

/** Tier 2 heavyweights (<= 38 deterministically escalated skills). */
export const TIER2_MODELS = [
  "claude-fable-5-2",
  "gpt-6.3-astra",
] as const;

/** Full active subject roster (zero gpt-6.2-sol). */
export const ALL_SUBJECT_MODELS = [...TIER1_MODELS, ...TIER2_MODELS] as const;

/** Strictly non-Google primary production judges. */
export const PRODUCTION_JUDGES = ["claude-opus-5-6", "gpt-6.3-astra"] as const;

/**
 * Explicit strictly non-Google third-family fallback judges for single calls that mix both
 * Anthropic and OpenAI subjects (e.g. `--tier 2` or `--tier all`), where neither primary
 * production judge can score without self-family overlap.
 */
export const MIXED_FAMILY_FALLBACK_JUDGES = [
  "x-ai/grok-4.7",
  "meta/muse-spark-1.3",
  "deepseek/deepseek-v4-pro",
] as const;

/**
 * Four-family calibration panel pool in strict preference order:
 * Anthropic, OpenAI, xAI (Grok 4.7), Meta (Muse Spark 1.3), with DeepSeek v4 Pro last.
 * Google models are excluded from judging Google benchmark rows and never sit in this pool.
 */
export const CALIBRATION_JUDGE_POOL = [
  "claude-opus-5-6",
  "gpt-6.3-astra",
  "x-ai/grok-4.7",
  "meta/muse-spark-1.3",
  "deepseek/deepseek-v4-pro",
] as const;

/** Dual output caps pinned for Gemini 4 Neon (per-call max_output_tokens + per-session output cap). */
export const NEON_DEFAULT_OUTPUT_CAPS = {
  max_output_tokens: 28_672,
  session_output_cap: 80_000,
} as const;

export {
  GEMINI_4_MAX_SAFE_OUTPUT_TOKENS,
  GEMINI_4_MIN_SAFE_OUTPUT_TOKENS,
  GEMINI_4_REASONING_MAX_OUTPUT_TOKENS,
  REASONING_MIN_TIMEOUT_MS,
  isGemini4ReasoningModel,
  isReasoningModel,
  resolveReasoningModelGuards,
} from "./frontier.ts";

/** Retired models refused across every eval role (subjects, judges, adjudicators, usersim). */
export const RETIRED_MODELS: ReadonlySet<string> = new Set([
  "sol",
  "gpt-6.2-sol",
  "openai/gpt-6.2-sol",
  "openai:gpt-6.2-sol",
  "gpt-6.1-sol",
  "openai/gpt-6.1-sol",
  "openai:gpt-6.1-sol",
]);

/** Canonical alias map normalizing shorthand and provider-prefixed forms to runner/policy.json keys. */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-6",
  "opus-5-6": "claude-opus-5-6",
  "anthropic/claude-opus-5-6": "claude-opus-5-6",
  "anthropic:claude-opus-5-6": "claude-opus-5-6",
  "opus-5-5": "claude-opus-5-5",
  "anthropic/claude-opus-5-5": "claude-opus-5-5",
  "anthropic:claude-opus-5-5": "claude-opus-5-5",
  carbon: "google/gemini-4-carbon",
  "gemini-4-carbon": "google/gemini-4-carbon",
  "openrouter:google/gemini-4-carbon": "google/gemini-4-carbon",
  neon: "google/gemini-4-neon",
  "gemini-4-neon": "google/gemini-4-neon",
  "openrouter:google/gemini-4-neon": "google/gemini-4-neon",
  particle: "particle-ai/particle-1",
  "particle-1": "particle-ai/particle-1",
  "particle/particle-1": "particle-ai/particle-1",
  "openrouter:particle-ai/particle-1": "particle-ai/particle-1",
  fable: "claude-fable-5-2",
  "fable-5-2": "claude-fable-5-2",
  "anthropic/claude-fable-5-2": "claude-fable-5-2",
  "anthropic:claude-fable-5-2": "claude-fable-5-2",
  astra: "gpt-6.3-astra",
  "openai/gpt-6.3-astra": "gpt-6.3-astra",
  "openai:gpt-6.3-astra": "gpt-6.3-astra",
  "openai/gpt-6.2-astra": "gpt-6.2-astra",
  "openai:gpt-6.2-astra": "gpt-6.2-astra",
  grok: "x-ai/grok-4.7",
  "grok-4.7": "x-ai/grok-4.7",
  "xai/grok-4.7": "x-ai/grok-4.7",
  "openrouter:x-ai/grok-4.7": "x-ai/grok-4.7",
  "openrouter:xai/grok-4.7": "x-ai/grok-4.7",
  muse: "meta/muse-spark-1.3",
  "muse-spark-1.3": "meta/muse-spark-1.3",
  "openrouter:meta/muse-spark-1.3": "meta/muse-spark-1.3",
  deepseek: "deepseek/deepseek-v4-pro",
  "deepseek-v4-pro": "deepseek/deepseek-v4-pro",
  "openrouter:deepseek/deepseek-v4-pro": "deepseek/deepseek-v4-pro",
  luna: "gpt-6-luna",
  "openai/gpt-6-luna": "gpt-6-luna",
  "openai:gpt-6-luna": "gpt-6-luna",
};

/** What a shorthand meant before, for a supplied historical policy that lacks the newest model in the role. */
const HISTORICAL_SHORTHANDS: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  astra: "gpt-6.2-astra",
};

export const PROVIDER_KEY_ENV: Readonly<Record<PolicyProvider, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

export const POLICY_PATH = join(HERE, "policy.json");

export function readGskillsPolicy(path = POLICY_PATH): { policy: GskillsPolicy; sha256: string; path: string } {
  const bytes = readFileSync(path);
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    policy: JSON.parse(bytes.toString("utf8")) as GskillsPolicy,
  };
}

/** Active models in the policy for a given role (excluding any row carrying refused_because). */
export function activeModelsForRole(policy: GskillsPolicy, role: PolicyRole): string[] {
  return Object.entries(policy.models)
    .filter(([, m]) => !m.refused_because && m.roles.includes(role))
    .map(([id]) => id);
}

/**
 * Normalizes a model identifier or shorthand alias to its canonical runner/policy.json key.
 * `opus` and `astra` name the newest models, or their predecessors when the supplied policy is a
 * historical one that allows only the predecessor in that role.
 */
export function canonicalModelId(raw: string, role?: PolicyRole, policy?: GskillsPolicy): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  const validRole: PolicyRole | undefined =
    role === "subject" || role === "judge" || role === "adjudicator" || role === "usersim" ? role : undefined;
  const validPolicy =
    policy && typeof policy === "object" && !Array.isArray(policy) && policy.models && typeof policy.models === "object"
      ? policy
      : undefined;
  if (validPolicy && Object.hasOwn(HISTORICAL_SHORTHANDS, lower)) {
    const checkRole: PolicyRole = validRole ?? "judge";
    const previous = HISTORICAL_SHORTHANDS[lower]!;
    if (!isActiveRole(validPolicy, MODEL_ALIASES[lower]!, checkRole) && isActiveRole(validPolicy, previous, checkRole)) return previous;
  }
  if (Object.hasOwn(MODEL_ALIASES, lower)) return MODEL_ALIASES[lower]!;
  return trimmed;
}

function isActiveRole(policy: GskillsPolicy, id: string, role: PolicyRole): boolean {
  const row = policy.models[id];
  return Boolean(row && !row.refused_because && row.roles.includes(role));
}

function canonicalJudgeModelId(raw: string, policy: GskillsPolicy): string {
  return canonicalModelId(raw, "judge", policy);
}

/** True when the given model identifier names a retired model such as gpt-6.2-sol. */
export function isRetiredModel(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return RETIRED_MODELS.has(lower);
}

/** Returns the upstream provider family used for cross-family judge isolation. */
export function modelFamily(raw: string): ModelFamily | null {
  const id = canonicalModelId(raw).toLowerCase();
  if (id.startsWith("claude-") || id.startsWith("anthropic/")) return "anthropic";
  if (id.startsWith("gpt-") || id.startsWith("openai/")) return "openai";
  if (id.startsWith("google/") || id.startsWith("gemini-")) return "google";
  if (id.startsWith("particle-ai/") || id.startsWith("particle/")) return "particle-ai";
  if (id.startsWith("x-ai/") || id.startsWith("xai/")) return "x-ai";
  if (id.startsWith("meta/")) return "meta";
  if (id.startsWith("deepseek/")) return "deepseek";
  return null;
}

/** Resolves --tier (1 | 2 | all) or explicit model CSV into canonical active subject ids; refuses retired or unknown ids. */
export function resolveSubjectModels(
  input: { models?: readonly string[] | string; tier?: "1" | "2" | "all" | null },
  policy: GskillsPolicy = readGskillsPolicy().policy,
): { ok: true; models: string[] } | { ok: false; code: "E_MODEL_POLICY"; message: string; fix: string } {
  const validSubjects = activeModelsForRole(policy, "subject");
  const validList = validSubjects.join(", ");

  if (input.models !== undefined) {
    const rawList = (Array.isArray(input.models) ? input.models : String(input.models).split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    if (!rawList.length) {
      return {
        ok: false,
        code: "E_MODEL_POLICY",
        message: "no subject models specified",
        fix: "Pass one or more active models (" + validList + ") or --tier 1|2|all.",
      };
    }
    const resolved: string[] = [];
    for (const raw of rawList) {
      if (isRetiredModel(raw)) {
        return {
          ok: false,
          code: "E_MODEL_POLICY",
          message: raw + " is retired and forbidden across all gskills eval subjects and judges",
          fix: "Use active Tier 1/Tier 2 models instead (" + validList + ").",
        };
      }
      const id = canonicalModelId(raw, "subject", policy);
      const row = policy.models[id];
      if (!row || row.refused_because || !row.roles.includes("subject")) {
        const reason = row?.refused_because ? " (" + row.refused_because + ")" : "";
        return {
          ok: false,
          code: "E_MODEL_POLICY",
          message: "unknown or disallowed subject model " + JSON.stringify(raw) + reason,
          fix: "Choose from active subject models: " + validList + ".",
        };
      }
      if (!resolved.includes(id)) resolved.push(id);
    }
    return { ok: true, models: resolved };
  }

  const tierModels =
    input.tier === "1"
      ? [...TIER1_MODELS]
      : input.tier === "2"
        ? [...TIER2_MODELS]
        : input.tier === "all"
          ? [...ALL_SUBJECT_MODELS]
          : null;
  if (tierModels) {
    for (const id of tierModels) {
      const row = policy.models[id];
      if (isRetiredModel(id) || !row || row.refused_because || !row.roles.includes("subject")) {
        const reason = row?.refused_because ? " (" + row.refused_because + ")" : "";
        return {
          ok: false,
          code: "E_MODEL_POLICY",
          message: "tier " + input.tier + " includes disallowed subject model " + JSON.stringify(id) + reason + " under " + policy.name,
          fix: "Pass explicit active --models (" + validList + ") or enable " + id + " in the selected policy.",
        };
      }
    }
    return { ok: true, models: tierModels };
  }

  return {
    ok: false,
    code: "E_MODEL_POLICY",
    message: "unsupported --tier " + JSON.stringify(input.tier),
    fix: "Use --tier 1, --tier 2, or --tier all, or pass --model / --models with " + validList + ".",
  };
}

/**
 * Allowed strictly non-Google cross-family production judges for a single subject model:
 * - Anthropic subjects (opus, fable) -> gpt-6.3-astra
 * - OpenAI subject (gpt-6.3-astra) -> claude-opus-5-6
 * - Google subjects (carbon, neon) -> claude-opus-5-6 or gpt-6.3-astra (never Google)
 * - Particle subject (particle-1) -> claude-opus-5-6 or gpt-6.3-astra
 */
function primaryProductionCandidates(policy: GskillsPolicy): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const id = canonicalJudgeModelId(raw, policy);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  push("claude-opus-5-6");
  push("claude-opus-5-5");
  push("gpt-6.3-astra");
  for (const def of Object.values(policy.defaults?.judge ?? {})) {
    const id = canonicalJudgeModelId(def, policy);
    const fam = modelFamily(id);
    if (fam === "anthropic" || fam === "openai") push(id);
  }
  push("gpt-6.2-astra");
  return out;
}

export function productionJudgesFor(subjectModel: string, policy?: GskillsPolicy): string[] {
  const family = modelFamily(subjectModel);
  if (!family) return [];
  if (!policy) {
    return PRODUCTION_JUDGES.filter((judge) => {
      const jf = modelFamily(judge);
      return jf !== null && jf !== "google" && jf !== family;
    });
  }
  const seenFamilies = new Set<ModelFamily>();
  const out: string[] = [];
  for (const judge of primaryProductionCandidates(policy)) {
    const jf = modelFamily(judge);
    if (!jf || jf === "google" || jf === family || seenFamilies.has(jf)) continue;
    if (!isActiveRole(policy, judge, "judge") || isRetiredModel(judge)) continue;
    seenFamilies.add(jf);
    out.push(judge);
  }
  return out;
}

export interface DefaultJudgeSelection {
  judge: string;
  tier: "production" | "mixed_family_fallback";
  reason: string;
}

function isEligibleJudge(judge: string, families: ReadonlySet<ModelFamily>, policy: GskillsPolicy): boolean {
  if (isRetiredModel(judge)) return false;
  const jf = modelFamily(judge);
  if (!jf || jf === "google" || families.has(jf)) return false;
  return isActiveRole(policy, judge, "judge");
}

/**
 * Resolves the default strictly non-Google cross-family judge for one or more subjects in a call:
 * 1. Seats the first eligible primary production judge (`claude-opus-5-6`, `gpt-6.3-astra`, or
 *    the policy's active primary Anthropic/OpenAI judge such as `claude-opus-5-5` or
 *    `gpt-6.2-astra` when a supplied historical policy predates them, without shifting to Grok).
 * 2. When a single call mixes both Anthropic and OpenAI subjects, explicitly falls back to the
 *    documented third-family pool (`x-ai/grok-4.7` first, then `meta/muse-spark-1.3`, then
 *    `deepseek/deepseek-v4-pro`), keeping zero self-family votes and zero Google judges.
 */
export function resolveDefaultProductionJudge(
  subjects: readonly string[],
  options: { policy?: GskillsPolicy } = {},
): DefaultJudgeSelection | null {
  const policy = options.policy ?? readGskillsPolicy().policy;
  const families = new Set(subjects.map((s) => modelFamily(s)).filter((f): f is ModelFamily => f !== null));
  for (const judge of primaryProductionCandidates(policy)) {
    if (isEligibleJudge(judge, families, policy)) {
      return {
        judge,
        tier: "production",
        reason: "primary strictly non-Google cross-family production judge",
      };
    }
  }
  for (const judge of MIXED_FAMILY_FALLBACK_JUDGES) {
    if (isEligibleJudge(judge, families, policy)) {
      return {
        judge,
        tier: "mixed_family_fallback",
        reason:
          "mixed Anthropic+OpenAI subject call fell back to non-Google third-family judge " +
          judge +
          " (split subjects by provider family to judge solely with " +
          PRODUCTION_JUDGES.join(" / ") +
          ")",
      };
    }
  }
  return null;
}

/** Picks the default strictly non-Google cross-family production judge for one or more subjects in a call. */
export function defaultProductionJudgeFor(
  subjects: readonly string[],
  policy: GskillsPolicy = readGskillsPolicy().policy,
): string | null {
  return resolveDefaultProductionJudge(subjects, { policy })?.judge ?? null;
}

/**
 * Validates that judgeModel is active, non-retired, strictly non-Google, and shares no provider family
 * with any subject in the call.
 */
export function validateJudgeAssignment(
  subjects: readonly string[],
  judgeModel: string,
  policy: GskillsPolicy = readGskillsPolicy().policy,
): { ok: true; judge: string } | { ok: false; code: "E_MODEL_POLICY" | "E_JUDGE_POLICY"; message: string; fix: string } {
  if (isRetiredModel(judgeModel)) {
    return {
      ok: false,
      code: "E_MODEL_POLICY",
      message: judgeModel + " is retired and forbidden as a judge",
      fix: "Use a strictly non-Google cross-family judge: " + PRODUCTION_JUDGES.join(" or ") + ".",
    };
  }
  const canonical = canonicalJudgeModelId(judgeModel, policy);
  const jFamily = modelFamily(canonical);
  if (jFamily === "google") {
    return {
      ok: false,
      code: "E_JUDGE_POLICY",
      message: "Google-family judge " + canonical + " is forbidden for benchmark judging",
      fix: "Use a strictly non-Google judge (" + PRODUCTION_JUDGES.join(" or ") + ").",
    };
  }
  const row = policy.models[canonical];
  if (!row || row.refused_because || !row.roles.includes("judge")) {
    return {
      ok: false,
      code: "E_MODEL_POLICY",
      message: canonical + " is not an active judge in " + policy.name,
      fix: "Choose an active judge: " + activeModelsForRole(policy, "judge").join(", ") + ".",
    };
  }
  for (const s of subjects) {
    const sf = modelFamily(s);
    if (sf && jFamily && sf === jFamily) {
      const rec = defaultProductionJudgeFor(subjects, policy);
      return {
        ok: false,
        code: "E_JUDGE_POLICY",
        message: "self-family judging is forbidden: judge " + canonical + " (" + jFamily + ") shares family with subject " + canonicalModelId(s, "subject", policy),
        fix: rec ? "Pass --judge-model " + rec + " (or split subjects by provider family)." : "Split subjects into separate calls so every judge is cross-family.",
      };
    }
  }
  return { ok: true, judge: canonical };
}

/**
 * Four-family leave-one-out calibration judge panel for a subject model.
 * Guarantees zero self-family votes, zero Google judges, 1 vote per provider family, and seats
 * x-ai/grok-4.7 and meta/muse-spark-1.3 ahead of deepseek/deepseek-v4-pro whenever non-self
 * exclusions would leave fewer than 3 families.
 */
export function calibrationJudgesFor(
  subjectModel: string,
  options: { panelSize?: number; policy?: GskillsPolicy } = {},
): string[] {
  const policy = options.policy ?? readGskillsPolicy().policy;
  const targetSize = options.panelSize ?? 4;
  const subjectFamily = modelFamily(subjectModel);
  const seenFamilies = new Set<ModelFamily>();
  const out: string[] = [];

  // Prefer the newest Opus and Astra for the single Anthropic and OpenAI seats, falling back to
  // claude-opus-5-5 and the policy's active OpenAI judge (e.g. gpt-6.2-astra) when a supplied
  // historical policy lacks them.
  // seenFamilies guarantees strictly one vote per provider family.
  const pool = [
    "claude-opus-5-6",
    "claude-opus-5-5",
    "gpt-6.3-astra",
    ...Object.values(policy.defaults?.judge ?? {})
      .map((id) => canonicalJudgeModelId(id, policy))
      .filter((id) => modelFamily(id) === "openai"),
    "gpt-6.2-astra",
    ...CALIBRATION_JUDGE_POOL.slice(2),
  ];
  for (const candidate of pool) {
    if (!isActiveRole(policy, candidate, "judge") || isRetiredModel(candidate)) continue;
    const fam = modelFamily(candidate);
    if (!fam || fam === "google" || fam === subjectFamily || seenFamilies.has(fam)) continue;
    seenFamilies.add(fam);
    out.push(candidate);
    if (out.length >= targetSize) break;
  }
  return out;
}

/** Returns the sorted set of provider environment variable names required for a paid call. */
export function requiredProviderKeys(
  models: readonly string[],
  options: { judgeModel?: string | null; includeUsersim?: boolean; policy?: GskillsPolicy } = {},
): string[] {
  const policy = options.policy ?? readGskillsPolicy().policy;
  const all = [
    ...models.map((m) => canonicalModelId(m, "subject", policy)),
    ...(options.judgeModel ? [canonicalJudgeModelId(options.judgeModel, policy)] : []),
    ...(options.includeUsersim ? [canonicalModelId(policy.defaults.usersim)] : []),
  ];
  const keys = new Set<string>();
  for (const id of all) {
    const row = policy.models[id];
    if (row && !row.refused_because) keys.add(PROVIDER_KEY_ENV[row.provider]);
  }
  return [...keys].sort();
}

/**
 * Fail-closed provider key check for paid eval invocations.
 * Never returns a skipped/neutral pass on missing keys and never prints secret values:
 * returns E_EVAL_KEYS_MISSING naming only the missing environment variable names.
 */
export function checkRequiredEvalKeys(
  models: readonly string[],
  env: Record<string, string | undefined>,
  options: { judgeModel?: string | null; includeUsersim?: boolean; policy?: GskillsPolicy } = {},
):
  | { ok: true; required: string[] }
  | { ok: false; code: "E_EVAL_KEYS_MISSING"; required: string[]; missing: string[]; message: string; fix: string } {
  const required = requiredProviderKeys(models, options);
  const missing = required.filter((k) => !env[k] || !env[k]!.trim());
  if (!missing.length) return { ok: true, required };
  return {
    ok: false,
    code: "E_EVAL_KEYS_MISSING",
    required,
    missing,
    message: "missing required provider API key environment variable(s): " + missing.join(", "),
    fix: "Export " + missing.join(", ") + " in the shell (or configure them in the protected CI environment) and rerun; paid evals fail closed instead of skipping.",
  };
}
