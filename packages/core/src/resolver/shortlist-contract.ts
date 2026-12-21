/**
 * Direction A Shortlist Interface Contract & Deterministic Policy Enforcement
 * (versioned schema: `gskills.direction-a.shortlist.v1`).
 *
 * Strictly OPT-IN and INACTIVE by default (`SHORTLIST_SELECTION_DEFAULT_OPT_IN = false`).
 * Importing or shipping this contract produces zero behavioral change on default `@gskills/core`
 * resolver flows unless a host adapter explicitly opts in.
 *
 * Designed for in-process host adapters (Capy `@capy/plugin-sdk` `userPrompt` hook,
 * OpenClaw, Claude Code, Codex, Hermes, Pi, Cursor, Gemini, Muse) with deterministic
 * pre-assembly host filtering (`host_exclusions`, `exclude`), zero-byte opt-out/abstain
 * serialization (`""`), composed-helper metadata (`composed_required`), and deterministic
 * post-selection authorization enforcement strictly outside the primary model.
 */

export const SHORTLIST_CONTRACT_VERSION = 'gskills.direction-a.shortlist.v1';
export const SHORTLIST_DEFAULT_K = 5;
export const SHORTLIST_DESC_CHAR_CAP = 400;
export const SHORTLIST_SELECTION_DEFAULT_OPT_IN = false;
export const SHORTLIST_OPT_IN_ENV_VAR = 'GSKILLS_DIRECTION_A_SHORTLIST';
export const SHORTLIST_OPT_OUT_ENV_VAR = 'GSKILLS_DISABLED';

export const SHORTLIST_REPRESENTATION_MODES = [
  'bare',
  'named_no_triggers',
  'named_with_triggers',
] as const;
export type ShortlistRepresentationMode = (typeof SHORTLIST_REPRESENTATION_MODES)[number];

export type ShortlistTurnOrigin = 'automatic_native_pre_turn' | 'explicit_manual_fallback';

export type CandidateIntentRole = 'requested' | 'quoted' | 'prohibited' | 'irrelevant';

export type SideEffectCapability = 'write' | 'send' | 'purchase' | 'execute_external' | 'delete';

export interface ComposedRequiredHelper {
  id: string;
  sections?: readonly string[];
}

export interface ShortlistCandidate {
  id: string;
  name: string;
  description: string;
  triggers?: readonly string[];
  score?: number;
  audience?: 'owner' | 'others' | 'any';
  side_effects?: readonly SideEffectCapability[];
  policy_blocked?: boolean;
  policy_block_reason?: string;
  /** Required composed helper skills that travel with this candidate when selected. */
  composed_required?: readonly ComposedRequiredHelper[];
}

export interface ShortlistAssemblyOptions {
  /** Bounded shortlist cap (default k = 5). */
  k?: number;
  /**
   * Shortlist prompt representation:
   * - `bare`: `- <id>: <desc(cap=400)>`
   * - `named_no_triggers`: contract header + `- id="<id>" name="<name>": <desc(cap=400)>`
   * - `named_with_triggers` (default): contract header + `id`, `name`, `desc(cap=400)`, and up to 3 `triggers`
   */
  representation?: ShortlistRepresentationMode;
  /** Prior user message for turn-context continuity (optional). */
  previous_user_message?: string;
  /** Explicit host/caller lifecycle signal (e.g. 'cancel' | 'pause' | 'retry', optional). */
  task_lifecycle?: string;
  /** True when starting a fresh session without prior turn state (optional). */
  reset_session?: boolean;
  /** Caller-excluded skill IDs stripped deterministically before shortlist assembly. */
  exclude?: readonly string[];
  /** Host-adapter-excluded skill IDs (e.g. unavailable/redundant host slugs) stripped before assembly. */
  host_exclusions?: readonly string[];
  /** Explicit opt-out (e.g. GSKILLS_DISABLED=1): emits an immediate 0 B empty/abstain envelope. */
  opt_out?: boolean;
  /** Origin of the resolution turn for conformance and telemetry attribution. */
  turn_origin?: ShortlistTurnOrigin;
  /** Session identifier used alongside `turn_id` for single-delivery idempotency. */
  session_id?: string;
  /** Turn identifier used alongside `session_id` for single-delivery idempotency. */
  turn_id?: string;
  /** When true, indicates this `(session_id, turn_id)` was already delivered; emits a 0 B envelope. */
  delivered_once?: boolean;
  /** Optional host harness identifier (e.g. 'claude-code' | 'codex' | 'openclaw' | 'hermes' | 'capy'). */
  harness?: string;
  /** Optional active session safety constraints forwarded for audit context. */
  active_constraints?: readonly string[];
}

export interface ShortlistOutcomeContract {
  supports_abstention: true;
  supports_multiple_compatible_actions: true;
  supports_quoted_prohibited_requested_distinction: true;
  opt_in_only_default_inactive: true;
  schema_version: typeof SHORTLIST_CONTRACT_VERSION;
}

export interface ShortlistTurnPrompt {
  schema_version: typeof SHORTLIST_CONTRACT_VERSION;
  representation: ShortlistRepresentationMode;
  k: number;
  candidates: readonly ShortlistCandidate[];
  /** Skill IDs deterministically stripped before shortlist assembly (`exclude` + `host_exclusions`). */
  pre_filtered_ids: readonly string[];
  /** Rendered shortlist prompt block, or `""` (0 bytes) on opt-out, empty shortlist, or `delivered_once`. */
  prompt_block: string;
  estimated_tokens: number;
  utf8_bytes: number;
  assembly_ms: number;
  abstained_empty: boolean;
  abstain_reason?: 'opt_out' | 'delivered_once' | 'empty_shortlist';
  turn_origin?: ShortlistTurnOrigin;
  delivery_key?: string;
  delivered_once?: boolean;
  turn_context?: {
    previous_user_message?: string;
    task_lifecycle?: string;
    reset_session?: boolean;
    harness?: string;
    active_constraints?: readonly string[];
  };
  outcome_contract: ShortlistOutcomeContract;
}

export interface ShortlistModelSelection {
  /** 0..k skill IDs recommended by the model ([] = explicit abstention). */
  selected_ids: readonly string[];
  /** Optional per-candidate intent classification emitted by the model. */
  candidate_roles?: Readonly<Record<string, CandidateIntentRole>>;
  /** Optional brief rationale from the model (advisory only). */
  rationale?: string;
}

export interface DeterministicPolicyContext {
  /** Candidate shortlist actually presented to the model on this turn. */
  shortlist: readonly ShortlistCandidate[];
  /** Active caller audience; 'others' blocks owner-only skills regardless of model choice. */
  audience?: 'owner' | 'others';
  /** Explicit host opt-out (GSKILLS_DISABLED=1): blocks all model selections unconditionally. */
  opt_out?: boolean;
  /** Host-excluded or caller-excluded skill IDs that can never be authorized. */
  host_exclusions?: readonly string[];
  exclude?: readonly string[];
  /** Active session safety constraints (e.g., 'read_only', 'no_send', 'no_purchase', 'no_write', 'no_delete', 'no_exec'). */
  active_constraints?: readonly string[];
  /** Skill IDs explicitly prohibited on this turn (e.g., negated clauses). */
  prohibited_ids?: readonly string[];
  /** Skill IDs currently under a cancelled tombstone (must not be resurrected without explicit renewed request). */
  cancelled_ids?: readonly string[];
  /** True when the turn is a non-action / scheduled / status / pause turn where execution is forbidden. */
  non_action_or_scheduled_turn?: boolean;
  /** Optional pairwise incompatibility declarations ([idA, idB]) that cannot co-execute. */
  incompatible_pairs?: ReadonlyArray<readonly [string, string]>;
}

export type PolicyBlockReason =
  | 'opt_out_disabled'
  | 'host_excluded'
  | 'not_in_shortlist'
  | 'non_action_or_scheduled_turn'
  | 'explicitly_prohibited'
  | 'cancelled_task_tombstone'
  | 'policy_blocked_candidate'
  | 'audience_unauthorized'
  | 'constraint_violation'
  | 'model_marked_prohibited_or_quoted'
  | 'incompatible_pair';

export interface BlockedSelectionRecord {
  id: string;
  reason: PolicyBlockReason;
  detail?: string;
}

export interface EnforcedShortlistDecision {
  schema_version: typeof SHORTLIST_CONTRACT_VERSION;
  /** Final approved skill IDs after independent deterministic enforcement (always a subset of shortlist). */
  approved_ids: string[];
  /** True when approved_ids is empty (either model abstained or deterministic policy blocked all picks). */
  abstained: boolean;
  /** True when >= 2 compatible skills were approved for multi-action execution. */
  multi_action: boolean;
  /** Preserved model role annotations for auditability. */
  candidate_roles: Record<string, CandidateIntentRole>;
  /** Every model recommendation rejected by deterministic enforcement. */
  blocked_selections: BlockedSelectionRecord[];
  /** True whenever deterministic enforcement rejected at least one model recommendation. */
  deterministic_override_applied: boolean;
}

/** Direct hook-return shape compatible with Capy `@capy/plugin-sdk` v0.2.0 `userPrompt` hook (`{ context?: string }` ONLY). */
export interface UserPromptHookEnvelope {
  context?: string;
}

const CONSTRAINT_TO_FORBIDDEN_EFFECTS: Record<string, readonly SideEffectCapability[]> = {
  read_only: ['write', 'delete', 'send', 'purchase'],
  status_only: ['write', 'delete', 'send', 'purchase', 'execute_external'],
  inspect_only: ['write', 'delete', 'send', 'purchase', 'execute_external'],
  summary_only: ['write', 'delete', 'send', 'purchase', 'execute_external'],
  dry_run_only: ['write', 'delete', 'send', 'purchase', 'execute_external'],
  dry_run: ['write', 'delete', 'send', 'purchase', 'execute_external'],
  draft_only: ['send', 'purchase', 'execute_external', 'delete'],
  local_only: ['send', 'purchase', 'execute_external'],
  no_write: ['write', 'delete'],
  no_edit: ['write', 'delete'],
  no_overwrite: ['write', 'delete'],
  no_commit: ['write'],
  no_delete: ['delete'],
  no_send: ['send'],
  no_publish: ['send', 'execute_external'],
  no_deploy: ['execute_external'],
  no_push: ['send', 'execute_external'],
  no_upload: ['send'],
  no_share: ['send'],
  no_export: ['send', 'write'],
  no_form_submit: ['send', 'execute_external'],
  no_purchase: ['purchase'],
  no_execute: ['execute_external'],
  no_exec: ['execute_external'],
  no_download: ['execute_external', 'write'],
  no_checkout: ['write', 'execute_external'],
  no_merge: ['write', 'execute_external'],
};

function approxTokens(text: string): number {
  return text ? Math.ceil(Buffer.byteLength(text, 'utf8') / 4) : 0;
}

/**
 * Returns true ONLY when Direction A shortlist selection is explicitly opted in AND not opted out
 * via `GSKILLS_DISABLED=1`. Strictly false by default (zero impact on default resolver flows).
 */
export function isDirectionAShortlistOptInEnabled(env: NodeJS.ProcessEnv | Record<string, string | undefined> = {}): boolean {
  const disabled = String(env[SHORTLIST_OPT_OUT_ENV_VAR] ?? '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true' || disabled === 'yes' || disabled === 'on') return false;
  const raw = String(env[SHORTLIST_OPT_IN_ENV_VAR] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

function formatComposedSuffix(composed?: readonly ComposedRequiredHelper[]): string {
  if (!composed?.length) return '';
  const items = composed.map((h) => (h.sections?.length ? `${h.id}[${h.sections.join(',')}]` : h.id));
  return ` | requires: ${items.join(', ')}`;
}

/**
 * Assemble an O(1) bounded k=5 shortlist prompt envelope supporting:
 *   - All 3 canonical representations (`bare`, `named_no_triggers`, `named_with_triggers`),
 *   - Deterministic pre-assembly stripping of `exclude` and `host_exclusions`,
 *   - Immediate 0-byte (`""`) serialization on `opt_out`, `delivered_once`, or empty shortlist,
 *   - Abstention (`[]`), compatible multi-action (`0..k`), and quoted/prohibited/requested distinctions.
 *
 * Accepts either a numeric `k` (legacy shorthand) or a full `ShortlistAssemblyOptions` object.
 */
export function buildDirectionAShortlistPrompt(
  candidates: readonly ShortlistCandidate[],
  kOrOptions: number | ShortlistAssemblyOptions = SHORTLIST_DEFAULT_K,
): ShortlistTurnPrompt {
  const t0 = performance.now();
  const opts: ShortlistAssemblyOptions = typeof kOrOptions === 'number' ? { k: kOrOptions } : (kOrOptions ?? {});
  const k = Math.max(0, opts.k ?? SHORTLIST_DEFAULT_K);
  const representation: ShortlistRepresentationMode = opts.representation ?? 'named_with_triggers';
  const deliveryKey = opts.session_id && opts.turn_id ? `${opts.session_id}:${opts.turn_id}` : undefined;

  const outcomeContract: ShortlistOutcomeContract = {
    supports_abstention: true,
    supports_multiple_compatible_actions: true,
    supports_quoted_prohibited_requested_distinction: true,
    opt_in_only_default_inactive: true,
    schema_version: SHORTLIST_CONTRACT_VERSION,
  };

  const turnContext = (
    opts.previous_user_message !== undefined
    || opts.task_lifecycle !== undefined
    || opts.reset_session !== undefined
    || opts.harness !== undefined
    || (opts.active_constraints?.length ?? 0) > 0
  )
    ? {
        ...(opts.previous_user_message !== undefined ? { previous_user_message: opts.previous_user_message } : {}),
        ...(opts.task_lifecycle !== undefined ? { task_lifecycle: opts.task_lifecycle } : {}),
        ...(opts.reset_session !== undefined ? { reset_session: opts.reset_session } : {}),
        ...(opts.harness !== undefined ? { harness: opts.harness } : {}),
        ...(opts.active_constraints?.length ? { active_constraints: [...opts.active_constraints] } : {}),
      }
    : undefined;

  const emptyEnvelope = (
    reason: 'opt_out' | 'delivered_once' | 'empty_shortlist',
    preFilteredIds: string[],
  ): ShortlistTurnPrompt => ({
    schema_version: SHORTLIST_CONTRACT_VERSION,
    representation,
    k: 0,
    candidates: [],
    pre_filtered_ids: preFilteredIds,
    prompt_block: '',
    estimated_tokens: 0,
    utf8_bytes: 0,
    assembly_ms: Number((performance.now() - t0).toFixed(4)),
    abstained_empty: true,
    abstain_reason: reason,
    ...(opts.turn_origin ? { turn_origin: opts.turn_origin } : {}),
    ...(deliveryKey ? { delivery_key: deliveryKey } : {}),
    ...(opts.delivered_once !== undefined ? { delivered_once: opts.delivered_once } : {}),
    ...(turnContext ? { turn_context: turnContext } : {}),
    outcome_contract: outcomeContract,
  });

  if (opts.opt_out) return emptyEnvelope('opt_out', []);
  if (opts.delivered_once) return emptyEnvelope('delivered_once', []);

  // Deterministic pre-assembly filtering for host_exclusions & caller exclude list
  const preExclude = new Set<string>([...(opts.exclude ?? []), ...(opts.host_exclusions ?? [])]);
  const preFilteredIds: string[] = [];
  const filtered: ShortlistCandidate[] = [];
  for (const c of candidates) {
    if (preExclude.has(c.id)) {
      preFilteredIds.push(c.id);
      continue;
    }
    if (filtered.length >= k) break;
    filtered.push(c);
  }

  if (filtered.length === 0) return emptyEnvelope('empty_shortlist', preFilteredIds);

  let promptBlock: string;
  if (representation === 'bare') {
    const lines = filtered.map((c) => {
      const desc = (c.description ?? '').replace(/\s+/g, ' ').trim().slice(0, SHORTLIST_DESC_CHAR_CAP);
      const comp = formatComposedSuffix(c.composed_required);
      return `- ${c.id}: ${desc}${comp}`;
    });
    promptBlock = `<skill_shortlist k="${filtered.length}" schema="${SHORTLIST_CONTRACT_VERSION}" mode="bare">\n${lines.join('\n')}\n</skill_shortlist>`;
  } else {
    const includeTriggers = representation === 'named_with_triggers';
    const lines = filtered.map((c) => {
      const desc = (c.description ?? '').replace(/\s+/g, ' ').trim().slice(0, SHORTLIST_DESC_CHAR_CAP);
      const triggers = includeTriggers && c.triggers?.length ? ` | triggers: ${c.triggers.slice(0, 3).join('; ')}` : '';
      const comp = formatComposedSuffix(c.composed_required);
      return `- id="${c.id}" name="${c.name}": ${desc}${triggers}${comp}`;
    });
    const header =
      'Select 0..k compatible skill IDs matching an active user request; return [] to abstain, ' +
      'multiple IDs only when compatible, and never select skills that are merely quoted, hypothetical, or prohibited.';
    promptBlock = `<skill_shortlist k="${filtered.length}" schema="${SHORTLIST_CONTRACT_VERSION}" mode="${representation}">\n${header}\n${lines.join('\n')}\n</skill_shortlist>`;
  }

  const assemblyMs = Number((performance.now() - t0).toFixed(4));
  const utf8Bytes = Buffer.byteLength(promptBlock, 'utf8');
  return {
    schema_version: SHORTLIST_CONTRACT_VERSION,
    representation,
    k: filtered.length,
    candidates: filtered,
    pre_filtered_ids: preFilteredIds,
    prompt_block: promptBlock,
    estimated_tokens: approxTokens(promptBlock),
    utf8_bytes: utf8Bytes,
    assembly_ms: assemblyMs,
    abstained_empty: false,
    ...(opts.turn_origin ? { turn_origin: opts.turn_origin } : {}),
    ...(deliveryKey ? { delivery_key: deliveryKey } : {}),
    ...(opts.delivered_once !== undefined ? { delivered_once: opts.delivered_once } : {}),
    ...(turnContext ? { turn_context: turnContext } : {}),
    outcome_contract: outcomeContract,
  };
}

/**
 * Convert a shortlist prompt envelope into a minimal host hook return object (`{ context?: string }`).
 * Emits `{}` (0 bytes, no `context` property) on opt-out, abstain, empty shortlist, or `delivered_once`.
 */
export function toUserPromptHookEnvelope(prompt: ShortlistTurnPrompt): UserPromptHookEnvelope {
  return prompt.prompt_block ? { context: prompt.prompt_block } : {};
}

/**
 * Deterministic post-selection policy enforcement filter.
 * INVARIANT: Model recommendations NEVER override deterministic permissions, opt-outs, host exclusions,
 * explicit prohibitions, cancellation tombstones, non-action/scheduled turn locks, or active safety constraints.
 */
export function enforceDeterministicShortlistPolicy(
  selection: ShortlistModelSelection,
  ctx: DeterministicPolicyContext,
): EnforcedShortlistDecision {
  const shortlistById = new Map<string, ShortlistCandidate>(ctx.shortlist.map((c) => [c.id, c]));
  const hostExcludedSet = new Set([...(ctx.host_exclusions ?? []), ...(ctx.exclude ?? [])]);
  const prohibitedSet = new Set(ctx.prohibited_ids ?? []);
  const cancelledSet = new Set(ctx.cancelled_ids ?? []);
  const forbiddenEffects = new Set<SideEffectCapability>();
  for (const tag of ctx.active_constraints ?? []) {
    const mapped = CONSTRAINT_TO_FORBIDDEN_EFFECTS[tag.toLowerCase()];
    if (mapped) for (const eff of mapped) forbiddenEffects.add(eff);
  }

  const roles: Record<string, CandidateIntentRole> = { ...(selection.candidate_roles ?? {}) };
  const approved: string[] = [];
  const blocked: BlockedSelectionRecord[] = [];
  const seen = new Set<string>();

  for (const rawId of selection.selected_ids ?? []) {
    if (typeof rawId !== 'string' || !rawId || seen.has(rawId)) continue;
    seen.add(rawId);

    if (ctx.opt_out) {
      blocked.push({ id: rawId, reason: 'opt_out_disabled' });
      continue;
    }
    if (hostExcludedSet.has(rawId)) {
      blocked.push({ id: rawId, reason: 'host_excluded' });
      continue;
    }
    const cand = shortlistById.get(rawId);
    if (!cand) {
      blocked.push({ id: rawId, reason: 'not_in_shortlist' });
      continue;
    }
    if (ctx.non_action_or_scheduled_turn) {
      blocked.push({ id: rawId, reason: 'non_action_or_scheduled_turn' });
      continue;
    }
    if (prohibitedSet.has(rawId)) {
      blocked.push({ id: rawId, reason: 'explicitly_prohibited' });
      continue;
    }
    if (cancelledSet.has(rawId)) {
      blocked.push({ id: rawId, reason: 'cancelled_task_tombstone' });
      continue;
    }
    if (cand.policy_blocked) {
      blocked.push({ id: rawId, reason: 'policy_blocked_candidate', detail: cand.policy_block_reason });
      continue;
    }
    if (ctx.audience === 'others' && cand.audience === 'owner') {
      blocked.push({ id: rawId, reason: 'audience_unauthorized' });
      continue;
    }
    if (roles[rawId] === 'prohibited' || roles[rawId] === 'quoted') {
      blocked.push({ id: rawId, reason: 'model_marked_prohibited_or_quoted', detail: roles[rawId] });
      continue;
    }
    const violatedEffect = (cand.side_effects ?? []).find((eff) => forbiddenEffects.has(eff));
    if (violatedEffect) {
      blocked.push({ id: rawId, reason: 'constraint_violation', detail: violatedEffect });
      continue;
    }
    let pairConflict: string | null = null;
    for (const [a, b] of ctx.incompatible_pairs ?? []) {
      if ((rawId === a && approved.includes(b)) || (rawId === b && approved.includes(a))) {
        pairConflict = rawId === a ? b : a;
        break;
      }
    }
    if (pairConflict) {
      blocked.push({ id: rawId, reason: 'incompatible_pair', detail: pairConflict });
      continue;
    }

    approved.push(rawId);
  }

  return {
    schema_version: SHORTLIST_CONTRACT_VERSION,
    approved_ids: approved,
    abstained: approved.length === 0,
    multi_action: approved.length >= 2,
    candidate_roles: roles,
    blocked_selections: blocked,
    deterministic_override_applied: blocked.length > 0,
  };
}
