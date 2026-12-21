import {
  openCatalog
} from "./chunk-CBA6K6OV.js";
import {
  buildSkillIndexOffThread,
  startBuildWorker
} from "./chunk-MZIKBT5F.js";
import {
  buildSkillIndex,
  catalogStatus,
  removeSkillIndex,
  sessionStatus
} from "./chunk-DUZ6LFZR.js";
import {
  SCHEMA_VERSION,
  STRUCTURAL_DISAMBIGUATOR_CONFIG,
  errorTurnOutput,
  extractStructuralQueryGroups,
  inspectStructuralCandidate,
  isInStructuralAmbiguityBand,
  isStructurallyWeakSupport,
  normalizeTurnInput,
  resolveSkills,
  resolveStructuralDisambiguatorEnabled
} from "./chunk-ZAJHS2CJ.js";
import {
  PERMANENT_COMPOSE_DEFECTS,
  bindComposeTarget,
  catalogRebuildCommand,
  classifySkillTrust,
  composeFixFor,
  composeHostShadowedFix,
  diagnoseLegacyComposeIndex,
  expandComposedSkills,
  isHostShadowedId,
  isTrustedHostShadowedSkill,
  promoteComposingParents,
  resolveClaudeSkillActivation
} from "./chunk-2GW55SRI.js";
import "./chunk-K7DL4EQ4.js";
import {
  INDEX_COMPATIBILITY_DOCS,
  IndexReader,
  RANKER_ID,
  RANKER_VERSION,
  SUPPORTED_READ_RANKER_VERSIONS,
  actorDigest,
  commitSessionAsync,
  confirmSessionTaskRead,
  gcSessionsAsync,
  getSessionActiveTask,
  resetSession,
  sessionKey,
  setSessionActiveTaskStatus,
  stripNegatedClauses
} from "./chunk-LIJN6GAH.js";
import {
  BLOCK_TOKEN_CAP,
  CLAUDE_PATH_LOAD_LINE,
  COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_CHILDREN_MAX,
  COMPOSE_MAX_CHILDREN_MIN,
  COMPOSE_MAX_CHILDREN_OPENCLAW_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_MAX_DEPTH_MAX,
  COMPOSE_MAX_DEPTH_OPENCLAW_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_MAX,
  COMPOSE_SKILL_TOKEN_BUDGET_MIN,
  DEFAULT_AUTHORITY_ID,
  DEFAULT_REVOCATIONS_MAX_AGE_S,
  EXCLUDE_MAX,
  HARNESSES,
  HERMES_PATH_LOAD_LINE,
  LESSONS_DIR_NAME,
  LESSONS_STAGED_SUBDIR,
  LESSONS_VAULT_SUBDIR,
  LESSON_CITE_FOOTER,
  LESSON_VISIBILITIES,
  LOAD_LINES,
  MATCH_STRENGTHS,
  MAX_REVOCATIONS_MAX_AGE_S,
  MIN_REVOCATIONS_MAX_AGE_S,
  MIXED_VAULTED_PATH_LOAD_LINE,
  OPENCLAW_CANONICAL_PATH_ROOT,
  OPENCLAW_GSKILLS_READ_LINE,
  OPENCLAW_MANDATORY_NONOWNER_TOKEN_TARGET,
  OPENCLAW_MANDATORY_TOKEN_TARGET,
  OPENCLAW_PATH_GSKILLS_READ_LINE,
  OPENCLAW_SKILL_DIR_NOTE,
  PICKER_PROMPT_VERSION,
  POLICY_GEN_FILENAME,
  PRIVATE_DIR_NAME,
  PickerHttpError,
  REVOCATIONS_FILENAME,
  ROUTER_DEFAULT_MODELS,
  ROUTER_FALLBACK_CODES,
  SCOPE_BINDINGS_FILENAME,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  VAULTED_LESSON_LOAD_LINE,
  assertNoSymlinkPath,
  bundledContentHash,
  composeSettings,
  computeCanonicalLessonTreeSha256,
  createBudgetLedger,
  createRevocationWatcher,
  detectVaultTenantFromDir,
  detectWorkspaceRuntimeTags,
  evaluateLessonBoundary,
  inspectLessonHealth,
  isLessonRevoked,
  isLessonsKillSwitchOn,
  isPathWithinVault,
  isValidAuthorityId,
  isValidCapabilityTag,
  isValidLessonId,
  isValidRepoId,
  isValidSha256Hex,
  isValidTenantId,
  lessonVaultCatalogName,
  lessonsRoot,
  lessonsStagedRoot,
  lessonsTenantVaultDir,
  lessonsVaultRoot,
  listCatalogs,
  loadLine,
  loadRevocationStore,
  loadScopeBindings,
  mutateRevocationStore,
  normalizePathForOpenclawBudget,
  policyGenPath,
  readDisabledClaudePlugins,
  readLessonMetaForSkillDir,
  readReceipt,
  readRouterSpend,
  refreshRevocationStore,
  removeScopeBinding,
  renderActiveTaskContextBlock,
  renderBlock,
  renderBlockGroups,
  renderMandatoryChecksBlock,
  renderOptInSetHintBlock,
  resolveCallerScopeForWorkspace,
  resolveEffectiveCatalogsWithVault,
  revocationsLockPath,
  revocationsPath,
  revokeLesson,
  routerModel,
  routerTimeoutMs,
  scopeBindingsLockPath,
  scopeBindingsPath,
  suggestionLine,
  unrevokeLesson,
  writeScopeBinding
} from "./chunk-KONJKHS3.js";
import {
  COMPOSE_SKILL_ID_RE,
  HARDENING_DOCS_MAX,
  HARDENING_DOC_CHARS_MAX,
  SKILL_COMPOSES_MAX,
  SKILL_COMPOSES_ROLE_CHARS_MAX,
  SKILL_COMPOSES_SECTIONS_MAX,
  SKILL_COMPOSES_SECTION_CHARS_MAX,
  parseComposes,
  parseHardeningDocs,
  parseSkillJobs
} from "./chunk-GREIVPKO.js";
import "./chunk-JXEY6TBK.js";
import {
  RETIRE_GRACE_MS,
  STUCK_AFTER,
  createInprocResolverWorker
} from "./chunk-KKX6HBHU.js";
import {
  ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS,
  ANTI_TRIGGERS_MAX,
  ANTI_TRIGGER_CHARS_MAX,
  APPLICABILITY_SCHEMA_VERSION,
  APPLICABILITY_SIDECAR_CAP_BYTES,
  APPLICABILITY_SIDECAR_FILE,
  APPLICABILITY_TELEMETRY_LOG,
  BUNDLED_GATE_IDS,
  CHECK_PROFILE_GATES_MAX,
  CHECK_PROFILE_LABEL_CHARS_MAX,
  FAILURE_MODES_MAX,
  FAILURE_MODE_INVARIANT_CHARS_MAX,
  FAILURE_MODE_SIGNALS_MAX,
  FAILURE_MODE_SIGNALS_MIN,
  FAILURE_MODE_SIGNAL_CHARS_MAX,
  GUARDRAILS_MAX,
  GUARDRAIL_CHARS_MAX,
  MANDATORY_CHECK_RESURFACE_CAP,
  classifyStandaloneAbstention,
  classifyTaskLifecycleIntent,
  compilePhraseMatcher,
  detectRawApplicabilitySyntaxIssues,
  evaluateCatalogDomainAndCommerceVeto,
  evaluateSkillApplicability,
  extractSkillGuardrails,
  extractTopicHashes,
  extractTurnConstraints,
  formatFailureModeReason,
  hasCatalogCommerceIntent,
  hasNonActionFraming,
  hasTopicHashOverlap,
  isAnaphoricContinuationAttempt,
  isConstraintViolatingImperative,
  isContextualAnaphoricFollowUp,
  isStatusFollowUpQuestion,
  isTransientInterruption,
  isValidApplicabilityReceipt,
  lookupTrustedMandatoryCheck,
  mandatoryCheckLoadLine,
  manifestLabelForCheck,
  matchAntiTriggers,
  matchBestFailureMode,
  matchOptInSetDescriptor,
  openAndVerifyApplicabilitySidecar,
  parseApplicability,
  pickApplicabilityEnv,
  recordMandatoryCheckTelemetry,
  serializeApplicabilitySidecar,
  sortAntiTriggersLongestFirst,
  stripContrastiveNonActionClauses,
  stripInlineWorkspacePaths,
  validateWildcardPhrase,
  wantsSkipChecks
} from "./chunk-SH3GBKPY.js";
import {
  catalogFile,
  effectivePathRouted,
  gbrainStateRoot,
  gskillsStateRoot
} from "./chunk-RMTLTUJJ.js";
import {
  ResolverError
} from "./chunk-OK4363PQ.js";
import "./chunk-DJ35NZBS.js";

// dist/resolver/declared-jobs.js
var DECLARED_JOBS_MAX = 1e3;
function readDeclaredJobs(opts) {
  const jobs = [];
  const errors = [];
  const home = opts.home;
  for (const name of opts.catalogs ?? listCatalogs(home)) {
    const receipt = readReceipt(home, name);
    if (!receipt?.catalog.declared_jobs || receipt.catalog.hints === "names_only")
      continue;
    let ix;
    try {
      ix = IndexReader.openMeta(catalogFile(home, name, "index.bin"));
    } catch (e) {
      errors.push(e instanceof ResolverError ? e.code : "skill_resolver_internal");
      continue;
    }
    try {
      for (let d = 0; d < ix.n && jobs.length < DECLARED_JOBS_MAX; d++) {
        const m = ix.meta(d);
        if (!m.jobs || m.dep || opts.audience === "others" && m.aud)
          continue;
        for (const j of parseSkillJobs(m.jobs).jobs) {
          if (jobs.length >= DECLARED_JOBS_MAX)
            break;
          jobs.push({
            id: m.id,
            name: m.name,
            catalog: name,
            signal: j.signal,
            requires: j.requires,
            job: j.job,
            ...j.est_minutes_per_unit !== void 0 ? { est_minutes_per_unit: j.est_minutes_per_unit } : {}
          });
        }
      }
    } catch (e) {
      errors.push(e instanceof ResolverError ? e.code : "skill_resolver_internal");
    } finally {
      ix.close();
    }
  }
  return { jobs, errors };
}

// dist/resolver/shortlist-contract.js
var SHORTLIST_CONTRACT_VERSION = "gskills.direction-a.shortlist.v1";
var SHORTLIST_DEFAULT_K = 5;
var SHORTLIST_DESC_CHAR_CAP = 400;
var SHORTLIST_SELECTION_DEFAULT_OPT_IN = false;
var SHORTLIST_OPT_IN_ENV_VAR = "GSKILLS_DIRECTION_A_SHORTLIST";
var SHORTLIST_OPT_OUT_ENV_VAR = "GSKILLS_DISABLED";
var SHORTLIST_REPRESENTATION_MODES = [
  "bare",
  "named_no_triggers",
  "named_with_triggers"
];
var CONSTRAINT_TO_FORBIDDEN_EFFECTS = {
  read_only: ["write", "delete", "send", "purchase"],
  status_only: ["write", "delete", "send", "purchase", "execute_external"],
  inspect_only: ["write", "delete", "send", "purchase", "execute_external"],
  summary_only: ["write", "delete", "send", "purchase", "execute_external"],
  dry_run_only: ["write", "delete", "send", "purchase", "execute_external"],
  dry_run: ["write", "delete", "send", "purchase", "execute_external"],
  draft_only: ["send", "purchase", "execute_external", "delete"],
  local_only: ["send", "purchase", "execute_external"],
  no_write: ["write", "delete"],
  no_edit: ["write", "delete"],
  no_overwrite: ["write", "delete"],
  no_commit: ["write"],
  no_delete: ["delete"],
  no_send: ["send"],
  no_publish: ["send", "execute_external"],
  no_deploy: ["execute_external"],
  no_push: ["send", "execute_external"],
  no_upload: ["send"],
  no_share: ["send"],
  no_export: ["send", "write"],
  no_form_submit: ["send", "execute_external"],
  no_purchase: ["purchase"],
  no_execute: ["execute_external"],
  no_exec: ["execute_external"],
  no_download: ["execute_external", "write"],
  no_checkout: ["write", "execute_external"],
  no_merge: ["write", "execute_external"]
};
function approxTokens(text) {
  return text ? Math.ceil(Buffer.byteLength(text, "utf8") / 4) : 0;
}
function isDirectionAShortlistOptInEnabled(env = {}) {
  const disabled = String(env[SHORTLIST_OPT_OUT_ENV_VAR] ?? "").trim().toLowerCase();
  if (disabled === "1" || disabled === "true" || disabled === "yes" || disabled === "on")
    return false;
  const raw = String(env[SHORTLIST_OPT_IN_ENV_VAR] ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}
function formatComposedSuffix(composed) {
  if (!composed?.length)
    return "";
  const items = composed.map((h) => h.sections?.length ? `${h.id}[${h.sections.join(",")}]` : h.id);
  return ` | requires: ${items.join(", ")}`;
}
function buildDirectionAShortlistPrompt(candidates, kOrOptions = SHORTLIST_DEFAULT_K) {
  const t0 = performance.now();
  const opts = typeof kOrOptions === "number" ? { k: kOrOptions } : kOrOptions ?? {};
  const k = Math.max(0, opts.k ?? SHORTLIST_DEFAULT_K);
  const representation = opts.representation ?? "named_with_triggers";
  const deliveryKey = opts.session_id && opts.turn_id ? `${opts.session_id}:${opts.turn_id}` : void 0;
  const outcomeContract = {
    supports_abstention: true,
    supports_multiple_compatible_actions: true,
    supports_quoted_prohibited_requested_distinction: true,
    opt_in_only_default_inactive: true,
    schema_version: SHORTLIST_CONTRACT_VERSION
  };
  const turnContext = opts.previous_user_message !== void 0 || opts.task_lifecycle !== void 0 || opts.reset_session !== void 0 || opts.harness !== void 0 || (opts.active_constraints?.length ?? 0) > 0 ? {
    ...opts.previous_user_message !== void 0 ? { previous_user_message: opts.previous_user_message } : {},
    ...opts.task_lifecycle !== void 0 ? { task_lifecycle: opts.task_lifecycle } : {},
    ...opts.reset_session !== void 0 ? { reset_session: opts.reset_session } : {},
    ...opts.harness !== void 0 ? { harness: opts.harness } : {},
    ...opts.active_constraints?.length ? { active_constraints: [...opts.active_constraints] } : {}
  } : void 0;
  const emptyEnvelope = (reason, preFilteredIds2) => ({
    schema_version: SHORTLIST_CONTRACT_VERSION,
    representation,
    k: 0,
    candidates: [],
    pre_filtered_ids: preFilteredIds2,
    prompt_block: "",
    estimated_tokens: 0,
    utf8_bytes: 0,
    assembly_ms: Number((performance.now() - t0).toFixed(4)),
    abstained_empty: true,
    abstain_reason: reason,
    ...opts.turn_origin ? { turn_origin: opts.turn_origin } : {},
    ...deliveryKey ? { delivery_key: deliveryKey } : {},
    ...opts.delivered_once !== void 0 ? { delivered_once: opts.delivered_once } : {},
    ...turnContext ? { turn_context: turnContext } : {},
    outcome_contract: outcomeContract
  });
  if (opts.opt_out)
    return emptyEnvelope("opt_out", []);
  if (opts.delivered_once)
    return emptyEnvelope("delivered_once", []);
  const preExclude = /* @__PURE__ */ new Set([...opts.exclude ?? [], ...opts.host_exclusions ?? []]);
  const preFilteredIds = [];
  const filtered = [];
  for (const c of candidates) {
    if (preExclude.has(c.id)) {
      preFilteredIds.push(c.id);
      continue;
    }
    if (filtered.length >= k)
      break;
    filtered.push(c);
  }
  if (filtered.length === 0)
    return emptyEnvelope("empty_shortlist", preFilteredIds);
  let promptBlock;
  if (representation === "bare") {
    const lines = filtered.map((c) => {
      const desc = (c.description ?? "").replace(/\s+/g, " ").trim().slice(0, SHORTLIST_DESC_CHAR_CAP);
      const comp = formatComposedSuffix(c.composed_required);
      return `- ${c.id}: ${desc}${comp}`;
    });
    promptBlock = `<skill_shortlist k="${filtered.length}" schema="${SHORTLIST_CONTRACT_VERSION}" mode="bare">
${lines.join("\n")}
</skill_shortlist>`;
  } else {
    const includeTriggers = representation === "named_with_triggers";
    const lines = filtered.map((c) => {
      const desc = (c.description ?? "").replace(/\s+/g, " ").trim().slice(0, SHORTLIST_DESC_CHAR_CAP);
      const triggers = includeTriggers && c.triggers?.length ? ` | triggers: ${c.triggers.slice(0, 3).join("; ")}` : "";
      const comp = formatComposedSuffix(c.composed_required);
      return `- id="${c.id}" name="${c.name}": ${desc}${triggers}${comp}`;
    });
    const header = "Select 0..k compatible skill IDs matching an active user request; return [] to abstain, multiple IDs only when compatible, and never select skills that are merely quoted, hypothetical, or prohibited.";
    promptBlock = `<skill_shortlist k="${filtered.length}" schema="${SHORTLIST_CONTRACT_VERSION}" mode="${representation}">
${header}
${lines.join("\n")}
</skill_shortlist>`;
  }
  const assemblyMs = Number((performance.now() - t0).toFixed(4));
  const utf8Bytes = Buffer.byteLength(promptBlock, "utf8");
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
    ...opts.turn_origin ? { turn_origin: opts.turn_origin } : {},
    ...deliveryKey ? { delivery_key: deliveryKey } : {},
    ...opts.delivered_once !== void 0 ? { delivered_once: opts.delivered_once } : {},
    ...turnContext ? { turn_context: turnContext } : {},
    outcome_contract: outcomeContract
  };
}
function toUserPromptHookEnvelope(prompt) {
  return prompt.prompt_block ? { context: prompt.prompt_block } : {};
}
function enforceDeterministicShortlistPolicy(selection, ctx) {
  const shortlistById = new Map(ctx.shortlist.map((c) => [c.id, c]));
  const hostExcludedSet = /* @__PURE__ */ new Set([...ctx.host_exclusions ?? [], ...ctx.exclude ?? []]);
  const prohibitedSet = new Set(ctx.prohibited_ids ?? []);
  const cancelledSet = new Set(ctx.cancelled_ids ?? []);
  const forbiddenEffects = /* @__PURE__ */ new Set();
  for (const tag of ctx.active_constraints ?? []) {
    const mapped = CONSTRAINT_TO_FORBIDDEN_EFFECTS[tag.toLowerCase()];
    if (mapped)
      for (const eff of mapped)
        forbiddenEffects.add(eff);
  }
  const roles = { ...selection.candidate_roles ?? {} };
  const approved = [];
  const blocked = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawId of selection.selected_ids ?? []) {
    if (typeof rawId !== "string" || !rawId || seen.has(rawId))
      continue;
    seen.add(rawId);
    if (ctx.opt_out) {
      blocked.push({ id: rawId, reason: "opt_out_disabled" });
      continue;
    }
    if (hostExcludedSet.has(rawId)) {
      blocked.push({ id: rawId, reason: "host_excluded" });
      continue;
    }
    const cand = shortlistById.get(rawId);
    if (!cand) {
      blocked.push({ id: rawId, reason: "not_in_shortlist" });
      continue;
    }
    if (ctx.non_action_or_scheduled_turn) {
      blocked.push({ id: rawId, reason: "non_action_or_scheduled_turn" });
      continue;
    }
    if (prohibitedSet.has(rawId)) {
      blocked.push({ id: rawId, reason: "explicitly_prohibited" });
      continue;
    }
    if (cancelledSet.has(rawId)) {
      blocked.push({ id: rawId, reason: "cancelled_task_tombstone" });
      continue;
    }
    if (cand.policy_blocked) {
      blocked.push({ id: rawId, reason: "policy_blocked_candidate", detail: cand.policy_block_reason });
      continue;
    }
    if (ctx.audience === "others" && cand.audience === "owner") {
      blocked.push({ id: rawId, reason: "audience_unauthorized" });
      continue;
    }
    if (roles[rawId] === "prohibited" || roles[rawId] === "quoted") {
      blocked.push({ id: rawId, reason: "model_marked_prohibited_or_quoted", detail: roles[rawId] });
      continue;
    }
    const violatedEffect = (cand.side_effects ?? []).find((eff) => forbiddenEffects.has(eff));
    if (violatedEffect) {
      blocked.push({ id: rawId, reason: "constraint_violation", detail: violatedEffect });
      continue;
    }
    let pairConflict = null;
    for (const [a, b] of ctx.incompatible_pairs ?? []) {
      if (rawId === a && approved.includes(b) || rawId === b && approved.includes(a)) {
        pairConflict = rawId === a ? b : a;
        break;
      }
    }
    if (pairConflict) {
      blocked.push({ id: rawId, reason: "incompatible_pair", detail: pairConflict });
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
    deterministic_override_applied: blocked.length > 0
  };
}

// dist/resolver/index.js
var RESOLVER_FEATURES = ["min_match_strength", "exclude_1024", "mismatch_catalog_hash", "named_past_budget", "previous_user_message", "harness_pi", "harness_cursor", "openclaw_skills_list", "from_json_with_dirs", "from_json_when_to_use", "claude_plugins", "open_catalog", "build_off_thread", "gc_sessions", "harness_hermes_lane", "codex_project_catalog", "top_gate", "gbrain_jobs", "composes", "harness_gemini", "harness_muse", "path_routed", "inproc_worker", "host_shadowed", "lesson_policy", "applicability_layer"];
async function gcSkillSessions(opts) {
  return gcSessionsAsync(opts.runtime.paths.stateRoot, opts.now);
}
async function resetSkillSession(sessionId, opts) {
  await resetSession(opts.runtime.paths.stateRoot, sessionKey(opts.shadow ? "shadow" : "on", opts.harness, sessionId));
}
export {
  ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS,
  ANTI_TRIGGERS_MAX,
  ANTI_TRIGGER_CHARS_MAX,
  APPLICABILITY_SCHEMA_VERSION,
  APPLICABILITY_SIDECAR_CAP_BYTES,
  APPLICABILITY_SIDECAR_FILE,
  APPLICABILITY_TELEMETRY_LOG,
  BLOCK_TOKEN_CAP,
  BUNDLED_GATE_IDS,
  CHECK_PROFILE_GATES_MAX,
  CHECK_PROFILE_LABEL_CHARS_MAX,
  CLAUDE_PATH_LOAD_LINE,
  COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_CHILDREN_MAX,
  COMPOSE_MAX_CHILDREN_MIN,
  COMPOSE_MAX_CHILDREN_OPENCLAW_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_MAX_DEPTH_MAX,
  COMPOSE_MAX_DEPTH_OPENCLAW_DEFAULT,
  COMPOSE_SKILL_ID_RE,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_MAX,
  COMPOSE_SKILL_TOKEN_BUDGET_MIN,
  DEFAULT_AUTHORITY_ID,
  DEFAULT_REVOCATIONS_MAX_AGE_S,
  EXCLUDE_MAX,
  FAILURE_MODES_MAX,
  FAILURE_MODE_INVARIANT_CHARS_MAX,
  FAILURE_MODE_SIGNALS_MAX,
  FAILURE_MODE_SIGNALS_MIN,
  FAILURE_MODE_SIGNAL_CHARS_MAX,
  GUARDRAILS_MAX,
  GUARDRAIL_CHARS_MAX,
  HARDENING_DOCS_MAX,
  HARDENING_DOC_CHARS_MAX,
  HARNESSES,
  HERMES_PATH_LOAD_LINE,
  INDEX_COMPATIBILITY_DOCS,
  IndexReader,
  LESSONS_DIR_NAME,
  LESSONS_STAGED_SUBDIR,
  LESSONS_VAULT_SUBDIR,
  LESSON_CITE_FOOTER,
  LESSON_VISIBILITIES,
  LOAD_LINES,
  MANDATORY_CHECK_RESURFACE_CAP,
  MATCH_STRENGTHS,
  MAX_REVOCATIONS_MAX_AGE_S,
  MIN_REVOCATIONS_MAX_AGE_S,
  MIXED_VAULTED_PATH_LOAD_LINE,
  OPENCLAW_CANONICAL_PATH_ROOT,
  OPENCLAW_GSKILLS_READ_LINE,
  OPENCLAW_MANDATORY_NONOWNER_TOKEN_TARGET,
  OPENCLAW_MANDATORY_TOKEN_TARGET,
  OPENCLAW_PATH_GSKILLS_READ_LINE,
  OPENCLAW_SKILL_DIR_NOTE,
  PERMANENT_COMPOSE_DEFECTS,
  PICKER_PROMPT_VERSION,
  POLICY_GEN_FILENAME,
  PRIVATE_DIR_NAME,
  PickerHttpError,
  RANKER_ID,
  RANKER_VERSION,
  RESOLVER_FEATURES,
  RETIRE_GRACE_MS,
  REVOCATIONS_FILENAME,
  ROUTER_DEFAULT_MODELS,
  ROUTER_FALLBACK_CODES,
  ResolverError,
  SCHEMA_VERSION,
  SCOPE_BINDINGS_FILENAME,
  SHORTLIST_CONTRACT_VERSION,
  SHORTLIST_DEFAULT_K,
  SHORTLIST_DESC_CHAR_CAP,
  SHORTLIST_OPT_IN_ENV_VAR,
  SHORTLIST_OPT_OUT_ENV_VAR,
  SHORTLIST_REPRESENTATION_MODES,
  SHORTLIST_SELECTION_DEFAULT_OPT_IN,
  SKILL_COMPOSES_MAX,
  SKILL_COMPOSES_ROLE_CHARS_MAX,
  SKILL_COMPOSES_SECTIONS_MAX,
  SKILL_COMPOSES_SECTION_CHARS_MAX,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  STRUCTURAL_DISAMBIGUATOR_CONFIG,
  STUCK_AFTER,
  SUPPORTED_READ_RANKER_VERSIONS,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  VAULTED_LESSON_LOAD_LINE,
  actorDigest,
  assertNoSymlinkPath,
  bindComposeTarget,
  buildDirectionAShortlistPrompt,
  buildSkillIndex,
  buildSkillIndexOffThread,
  bundledContentHash,
  catalogRebuildCommand,
  catalogStatus,
  classifySkillTrust,
  classifyStandaloneAbstention,
  classifyTaskLifecycleIntent,
  commitSessionAsync,
  compilePhraseMatcher,
  composeFixFor,
  composeHostShadowedFix,
  composeSettings,
  computeCanonicalLessonTreeSha256,
  confirmSessionTaskRead,
  createBudgetLedger,
  createInprocResolverWorker,
  createRevocationWatcher,
  detectRawApplicabilitySyntaxIssues,
  detectVaultTenantFromDir,
  detectWorkspaceRuntimeTags,
  diagnoseLegacyComposeIndex,
  effectivePathRouted,
  enforceDeterministicShortlistPolicy,
  errorTurnOutput,
  evaluateCatalogDomainAndCommerceVeto,
  evaluateLessonBoundary,
  evaluateSkillApplicability,
  expandComposedSkills,
  extractSkillGuardrails,
  extractStructuralQueryGroups,
  extractTopicHashes,
  extractTurnConstraints,
  formatFailureModeReason,
  gbrainStateRoot,
  gcSkillSessions,
  getSessionActiveTask,
  gskillsStateRoot,
  hasCatalogCommerceIntent,
  hasNonActionFraming,
  hasTopicHashOverlap,
  inspectLessonHealth,
  inspectStructuralCandidate,
  isAnaphoricContinuationAttempt,
  isConstraintViolatingImperative,
  isContextualAnaphoricFollowUp,
  isDirectionAShortlistOptInEnabled,
  isHostShadowedId,
  isInStructuralAmbiguityBand,
  isLessonRevoked,
  isLessonsKillSwitchOn,
  isPathWithinVault,
  isStatusFollowUpQuestion,
  isStructurallyWeakSupport,
  isTransientInterruption,
  isTrustedHostShadowedSkill,
  isValidApplicabilityReceipt,
  isValidAuthorityId,
  isValidCapabilityTag,
  isValidLessonId,
  isValidRepoId,
  isValidSha256Hex,
  isValidTenantId,
  lessonVaultCatalogName,
  lessonsRoot,
  lessonsStagedRoot,
  lessonsTenantVaultDir,
  lessonsVaultRoot,
  listCatalogs,
  loadLine,
  loadRevocationStore,
  loadScopeBindings,
  lookupTrustedMandatoryCheck,
  mandatoryCheckLoadLine,
  manifestLabelForCheck,
  matchAntiTriggers,
  matchBestFailureMode,
  matchOptInSetDescriptor,
  mutateRevocationStore,
  normalizePathForOpenclawBudget,
  normalizeTurnInput,
  openAndVerifyApplicabilitySidecar,
  openCatalog,
  parseApplicability,
  parseComposes,
  parseHardeningDocs,
  pickApplicabilityEnv,
  policyGenPath,
  promoteComposingParents,
  readDeclaredJobs,
  readDisabledClaudePlugins,
  readLessonMetaForSkillDir,
  readRouterSpend,
  recordMandatoryCheckTelemetry,
  refreshRevocationStore,
  removeScopeBinding,
  removeSkillIndex,
  renderActiveTaskContextBlock,
  renderBlock,
  renderBlockGroups,
  renderMandatoryChecksBlock,
  renderOptInSetHintBlock,
  resetSkillSession,
  resolveCallerScopeForWorkspace,
  resolveClaudeSkillActivation,
  resolveEffectiveCatalogsWithVault,
  resolveSkills,
  resolveStructuralDisambiguatorEnabled,
  revocationsLockPath,
  revocationsPath,
  revokeLesson,
  routerModel,
  routerTimeoutMs,
  scopeBindingsLockPath,
  scopeBindingsPath,
  serializeApplicabilitySidecar,
  sessionKey,
  sessionStatus,
  setSessionActiveTaskStatus,
  sortAntiTriggersLongestFirst,
  startBuildWorker,
  stripContrastiveNonActionClauses,
  stripInlineWorkspacePaths,
  stripNegatedClauses,
  suggestionLine,
  toUserPromptHookEnvelope,
  unrevokeLesson,
  validateWildcardPhrase,
  wantsSkipChecks,
  writeScopeBinding
};
