/**
 * The turn input's bounds, the warm turn deadline and the match-strength
 * order, shared by the resolver (resolve.ts), the lane's config keys
 * (config.ts), the hook lane (hook-lane.ts) and the generated OpenClaw and
 * Pi plugins without loading the ranker. Leaf module.
 */
export const TOP_K_DEFAULT = 5;
export const TOP_K_MAX = 8;
export const EXCLUDE_MAX = 1024;
/** top_gate's upper bound; 0 turns the gate off. */
export const TOP_GATE_MAX = 100;
/**
 * The gate a turn gets when it sets no top_gate: chosen on harness-evals
 * set P's dev half and checked on its held-out half (docs/guides/skill-resolver.md#top_gate-the-no-skill-gate-on-by-default).
 */
export const TOP_GATE_DEFAULT = 0.6;

/**
 * Calibrated v4 top_gate parameters (scaled linearly by input.top_gate / TOP_GATE_DEFAULT; 0 disables the gate).
 * Enforces the base raw-ratio floor (ratio >= top_gate) plus a compound threshold combining raw ratio with
 * metadata-only n-gram cosine similarity and log catalog-size extreme-value normalization above 100 skills,
 * without penalizing long natural-language prompts or weakening legacy ratio gating.
 */
export const V4_GATE_NGRAM_WEIGHT = 2.5;
export const V4_GATE_BASE = 0.78;
export const V4_GATE_CATALOG_SLOPE = 0.1;
export const V4_GATE_CATALOG_REF = 100;
export const V4_GATE_LEN_SLOPE = 0.04;
export const V4_GATE_LEN_REF = 5;
export const V4_GATE_SINGLE_TERM_FLOOR = 0.9;
export const V4_GATE_SINGLE_TERM_LONG_LEN = 5;
export const V4_GATE_SINGLE_TERM_LONG_FLOOR = 1.4;
export const V4_GATE_BODY_ONLY_FLOOR = 1.15;
/** A question about wording, meaning or arithmetic mentions a skill's words without asking for its work: its gate is this much higher. */
export const ASIDE_GATE_SCALE = 2;
/** A message whose own words reach this ratio is ranked on them alone; below it, intent cues (intent-cues.ts) join in. */
export const CUE_MAX_RATIO = 1;
/** Minimum parent/child score ratio for promoting a matched composing parent above its matched required helper. */
export const COMPOSE_PARENT_PROMOTE_MIN_RATIO_FRAC = 0.6;

/** How long a turn waits for its suggestions once the worker is warm (hook lane, OpenClaw plugin, Pi extension). */
export const WARM_DEADLINE_MS = 50;
/** Catalogs holding more skills than this in all get LARGE_CATALOG_DEADLINE_MS: reading and ranking an index that size runs past 50 ms under routine load on a healthy worker. */
export const LARGE_CATALOG_SKILLS = 200;
export const LARGE_CATALOG_DEADLINE_MS = 100;

/** The warm deadline for a turn over catalogs holding `skills` skills in all; an unknown count (0) keeps the tight one. */
export function warmDeadlineMs(skills: number): number {
  return skills > LARGE_CATALOG_SKILLS ? LARGE_CATALOG_DEADLINE_MS : WARM_DEADLINE_MS;
}

/** The strongest way a suggestion matched the turn: named in it, picked by the model picker (router.ts), then by field, then by meaning alone (its vector, vectors.ts). A body-only match is the weakest. */
export type MatchStrength = 'named' | 'picked' | 'name' | 'triggers' | 'routing' | 'description' | 'vector' | 'body';
export const STRENGTH_FIELDS = ['name', 'triggers', 'routing', 'description', 'body'] as const;
/** Strongest first. */
export const MATCH_STRENGTHS: readonly MatchStrength[] = ['named', 'picked', 'name', 'triggers', 'routing', 'description', 'vector', 'body'];
