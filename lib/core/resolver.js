import {
  APPLICABILITY_SIDECAR_FILE2,
  APPLICABILITY_SCHEMA_VERSION2,
  APPLICABILITY_SIDECAR_CAP_BYTES2,
  FAILURE_MODES_MAX2,
  FAILURE_MODE_SIGNALS_MIN2,
  FAILURE_MODE_SIGNALS_MAX2,
  FAILURE_MODE_SIGNAL_CHARS_MAX2,
  FAILURE_MODE_INVARIANT_CHARS_MAX2,
  ANTI_TRIGGERS_MAX2,
  ANTI_TRIGGER_CHARS_MAX2,
  CHECK_PROFILE_LABEL_CHARS_MAX2,
  CHECK_PROFILE_GATES_MAX2,
  MANDATORY_CHECK_RESURFACE_CAP2,
  GUARDRAILS_MAX2,
  GUARDRAIL_CHARS_MAX2,
  ACTIVE_TASK_TTL_MS2,
  ACTIVE_TASK_MAX_TURNS2,
  BUNDLED_GATE_IDS2,
  validateWildcardPhrase2,
  detectRawApplicabilitySyntaxIssues2,
  parseApplicability2,
  stripInlineWorkspacePaths2,
  compilePhraseMatcher2,
  sortAntiTriggersLongestFirst2,
  wantsSkipChecks2,
  matchBestFailureMode2,
  matchAntiTriggers2,
  evaluateSkillApplicability2,
  formatFailureModeReason2,
  serializeApplicabilitySidecar2,
  isValidApplicabilityReceipt2,
  openAndVerifyApplicabilitySidecar2,
  matchOptInSetDescriptor2,
  manifestLabelForCheck2,
  mandatoryCheckLoadLine2,
  pickApplicabilityEnv2,
  APPLICABILITY_TELEMETRY_LOG2,
  recordMandatoryCheckTelemetry2,
  lookupTrustedMandatoryCheck2,
  extractSkillGuardrails2,
  extractTurnConstraints2,
  extractTopicHashes2,
  hasTopicHashOverlap2,
  classifyTaskLifecycleIntent2,
  isStatusFollowUpQuestion2,
  isContextualAnaphoricFollowUp2,
  isAnaphoricContinuationAttempt2,
  isTransientInterruption2,
  isConstraintViolatingImperative2,
  classifyStandaloneAbstention2,
  hasNonActionFraming2,
  stripContrastiveNonActionClauses2,
  hasCatalogCommerceIntent2,
  evaluateCatalogDomainAndCommerceVeto2
} from "./chunk-v5taz6f3.js";
import {
  ResolverError2
} from "./chunk-zhmy5kbk.js";
import {
  gbrainStateRoot2,
  gskillsStateRoot2,
  effectivePathRouted2,
  catalogFile2
} from "./chunk-0sj8zxyt.js";
import"./chunk-6pp31jxd.js";
import {
  BLOCK_TOKEN_CAP2,
  HARNESSES2,
  OPENCLAW_MANDATORY_TOKEN_TARGET2,
  OPENCLAW_MANDATORY_NONOWNER_TOKEN_TARGET2,
  OPENCLAW_CANONICAL_PATH_ROOT2,
  LOAD_LINES2,
  CLAUDE_PATH_LOAD_LINE2,
  HERMES_PATH_LOAD_LINE2,
  OPENCLAW_GSKILLS_READ_LINE2,
  OPENCLAW_PATH_GSKILLS_READ_LINE2,
  SKILL_DIR_FOOTER_NOTE2,
  SKILL_DIR_FOOTER_NOTE_NATIVE2,
  OPENCLAW_SKILL_DIR_NOTE2,
  LESSON_CITE_FOOTER2,
  VAULTED_LESSON_LOAD_LINE2,
  MIXED_VAULTED_PATH_LOAD_LINE2,
  suggestionLine2,
  loadLine2,
  normalizePathForOpenclawBudget2,
  renderBlock2,
  renderBlockGroups2,
  renderMandatoryChecksBlock2,
  renderActiveTaskContextBlock2,
  renderOptInSetHintBlock2,
  createBudgetLedger2,
  EXCLUDE_MAX2,
  MATCH_STRENGTHS2,
  COMPOSE_MAX_DEPTH_DEFAULT2,
  COMPOSE_MAX_DEPTH_OPENCLAW_DEFAULT2,
  COMPOSE_MAX_DEPTH_MAX2,
  COMPOSE_MAX_CHILDREN_DEFAULT2,
  COMPOSE_MAX_CHILDREN_OPENCLAW_DEFAULT2,
  COMPOSE_MAX_CHILDREN_MIN2,
  COMPOSE_MAX_CHILDREN_MAX2,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT2,
  COMPOSE_SKILL_TOKEN_BUDGET_MIN2,
  COMPOSE_SKILL_TOKEN_BUDGET_MAX2,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE2,
  composeSettings2,
  PickerHttpError2,
  ROUTER_FALLBACK_CODES2,
  PICKER_PROMPT_VERSION2,
  ROUTER_DEFAULT_MODELS2,
  routerTimeoutMs2,
  readRouterSpend2,
  routerModel2,
  readReceipt,
  listCatalogs2,
  bundledContentHash2,
  LESSON_VISIBILITIES2,
  DEFAULT_REVOCATIONS_MAX_AGE_S2,
  MIN_REVOCATIONS_MAX_AGE_S2,
  MAX_REVOCATIONS_MAX_AGE_S2,
  DEFAULT_AUTHORITY_ID2,
  LESSONS_DIR_NAME2,
  LESSONS_VAULT_SUBDIR2,
  LESSONS_STAGED_SUBDIR2,
  REVOCATIONS_FILENAME2,
  POLICY_GEN_FILENAME2,
  PRIVATE_DIR_NAME2,
  SCOPE_BINDINGS_FILENAME2,
  isValidLessonId2,
  isValidSha256Hex2,
  isValidCapabilityTag2,
  isValidTenantId2,
  isValidRepoId2,
  isValidAuthorityId2,
  isLessonsKillSwitchOn2,
  lessonsRoot2,
  lessonsVaultRoot2,
  lessonsStagedRoot2,
  lessonsTenantVaultDir2,
  lessonVaultCatalogName2,
  resolveEffectiveCatalogsWithVault2,
  revocationsPath2,
  policyGenPath2,
  revocationsLockPath2,
  scopeBindingsPath2,
  scopeBindingsLockPath2,
  assertNoSymlinkPath2,
  computeCanonicalLessonTreeSha2562,
  detectVaultTenantFromDir2,
  isPathWithinVault2,
  readLessonMetaForSkillDir2,
  loadRevocationStore2,
  createRevocationWatcher2,
  isLessonRevoked2,
  mutateRevocationStore2,
  revokeLesson2,
  unrevokeLesson2,
  refreshRevocationStore2,
  detectWorkspaceRuntimeTags2,
  loadScopeBindings2,
  writeScopeBinding2,
  removeScopeBinding2,
  resolveCallerScopeForWorkspace2,
  evaluateLessonBoundary2,
  inspectLessonHealth2,
  readDisabledClaudePlugins2
} from "./chunk-v2mqgjr7.js";
import {
  stripNegatedClauses2,
  RANKER_ID2,
  RANKER_VERSION2,
  SUPPORTED_READ_RANKER_VERSIONS2,
  INDEX_COMPATIBILITY_DOCS2,
  IndexReader2,
  actorDigest2,
  sessionKey2,
  getSessionActiveTask2,
  setSessionActiveTaskStatus2,
  confirmSessionTaskRead2,
  commitSessionAsync2,
  resetSession,
  gcSessionsAsync
} from "./chunk-rs8yss58.js";
import {
  SKILL_COMPOSES_MAX2,
  SKILL_COMPOSES_SECTIONS_MAX2,
  SKILL_COMPOSES_SECTION_CHARS_MAX2,
  SKILL_COMPOSES_ROLE_CHARS_MAX2,
  COMPOSE_SKILL_ID_RE2,
  parseComposes2,
  HARDENING_DOCS_MAX2,
  HARDENING_DOC_CHARS_MAX2,
  parseHardeningDocs2,
  parseSkillJobs2
} from "./chunk-cvkbjw2x.js";
import"./chunk-t8h0v4cj.js";
import"./chunk-hgwqm0k5.js";
import {
  classifySkillTrust2,
  isHostShadowedId2,
  isTrustedHostShadowedSkill2,
  composeHostShadowedFix2,
  PERMANENT_COMPOSE_DEFECTS2,
  composeFixFor2,
  bindComposeTarget2,
  expandComposedSkills2,
  promoteComposingParents2,
  catalogRebuildCommand2,
  diagnoseLegacyComposeIndex2,
  resolveClaudeSkillActivation2
} from "./chunk-fbcw1d73.js";
import {
  STRUCTURAL_DISAMBIGUATOR_CONFIG2,
  resolveStructuralDisambiguatorEnabled2,
  extractStructuralQueryGroups2,
  inspectStructuralCandidate2,
  isInStructuralAmbiguityBand2,
  isStructurallyWeakSupport2,
  SCHEMA_VERSION2,
  normalizeTurnInput2,
  errorTurnOutput2,
  resolveSkills2
} from "./chunk-r31k6r4m.js";
import {
  openCatalog2
} from "./chunk-gp4t1rj9.js";
import {
  buildSkillIndexOffThread2,
  startBuildWorker2
} from "./chunk-5c2ja66e.js";
import {
  buildSkillIndex2,
  removeSkillIndex2,
  catalogStatus2,
  sessionStatus2
} from "./chunk-bycvzyrx.js";
import {
  RETIRE_GRACE_MS2,
  STUCK_AFTER2,
  createInprocResolverWorker2
} from "./chunk-9egd29gp.js";
// packages/core/src/resolver/declared-jobs.ts
var DECLARED_JOBS_MAX = 1000;
function readDeclaredJobs(opts) {
  const jobs = [];
  const errors = [];
  const home = opts.home;
  for (const name of opts.catalogs ?? listCatalogs2(home)) {
    const receipt = readReceipt(home, name);
    if (!receipt?.catalog.declared_jobs || receipt.catalog.hints === "names_only")
      continue;
    let ix;
    try {
      ix = IndexReader2.openMeta(catalogFile2(home, name, "index.bin"));
    } catch (e) {
      errors.push(e instanceof ResolverError2 ? e.code : "skill_resolver_internal");
      continue;
    }
    try {
      for (let d = 0;d < ix.n && jobs.length < DECLARED_JOBS_MAX; d++) {
        const m = ix.meta(d);
        if (!m.jobs || m.dep || opts.audience === "others" && m.aud)
          continue;
        for (const j of parseSkillJobs2(m.jobs).jobs) {
          if (jobs.length >= DECLARED_JOBS_MAX)
            break;
          jobs.push({
            id: m.id,
            name: m.name,
            catalog: name,
            signal: j.signal,
            requires: j.requires,
            job: j.job,
            ...j.est_minutes_per_unit !== undefined ? { est_minutes_per_unit: j.est_minutes_per_unit } : {}
          });
        }
      }
    } catch (e) {
      errors.push(e instanceof ResolverError2 ? e.code : "skill_resolver_internal");
    } finally {
      ix.close();
    }
  }
  return { jobs, errors };
}
// packages/core/src/resolver/shortlist-contract.ts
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
  no_write: ["write", "delete"],
  no_send: ["send"],
  no_purchase: ["purchase"],
  no_delete: ["delete"],
  no_exec: ["execute_external"]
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
  const deliveryKey = opts.session_id && opts.turn_id ? `${opts.session_id}:${opts.turn_id}` : undefined;
  const outcomeContract = {
    supports_abstention: true,
    supports_multiple_compatible_actions: true,
    supports_quoted_prohibited_requested_distinction: true,
    opt_in_only_default_inactive: true,
    schema_version: SHORTLIST_CONTRACT_VERSION
  };
  const turnContext = opts.previous_user_message !== undefined || opts.task_lifecycle !== undefined || opts.reset_session !== undefined || opts.harness !== undefined || (opts.active_constraints?.length ?? 0) > 0 ? {
    ...opts.previous_user_message !== undefined ? { previous_user_message: opts.previous_user_message } : {},
    ...opts.task_lifecycle !== undefined ? { task_lifecycle: opts.task_lifecycle } : {},
    ...opts.reset_session !== undefined ? { reset_session: opts.reset_session } : {},
    ...opts.harness !== undefined ? { harness: opts.harness } : {},
    ...opts.active_constraints?.length ? { active_constraints: [...opts.active_constraints] } : {}
  } : undefined;
  const emptyEnvelope = (reason, preFilteredIds) => ({
    schema_version: SHORTLIST_CONTRACT_VERSION,
    representation,
    k: 0,
    candidates: [],
    pre_filtered_ids: preFilteredIds,
    prompt_block: "",
    estimated_tokens: 0,
    utf8_bytes: 0,
    assembly_ms: Number((performance.now() - t0).toFixed(4)),
    abstained_empty: true,
    abstain_reason: reason,
    ...opts.turn_origin ? { turn_origin: opts.turn_origin } : {},
    ...deliveryKey ? { delivery_key: deliveryKey } : {},
    ...opts.delivered_once !== undefined ? { delivered_once: opts.delivered_once } : {},
    ...turnContext ? { turn_context: turnContext } : {},
    outcome_contract: outcomeContract
  });
  if (opts.opt_out)
    return emptyEnvelope("opt_out", []);
  if (opts.delivered_once)
    return emptyEnvelope("delivered_once", []);
  const preExclude = new Set([...opts.exclude ?? [], ...opts.host_exclusions ?? []]);
  const preFilteredIds = [];
  const filtered = [];
  for (const c of candidates) {
    if (preExclude.has(c.id)) {
      preFilteredIds.push(c.id);
      continue;
    }
    filtered.push(c);
    if (filtered.length >= k)
      break;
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
${lines.join(`
`)}
</skill_shortlist>`;
  } else {
    const includeTriggers = representation === "named_with_triggers";
    const lines = filtered.map((c) => {
      const desc = (c.description ?? "").replace(/\s+/g, " ").trim().slice(0, SHORTLIST_DESC_CHAR_CAP);
      const triggers = includeTriggers && c.triggers?.length ? ` | triggers: ${c.triggers.slice(0, 3).join("; ")}` : "";
      const comp = formatComposedSuffix(c.composed_required);
      return `- id="${c.id}" name="${c.name}": ${desc}${triggers}${comp}`;
    });
    const header = "Select 0..k compatible skill IDs matching an active user request; return [] to abstain, " + "multiple IDs only when compatible, and never select skills that are merely quoted, hypothetical, or prohibited.";
    promptBlock = `<skill_shortlist k="${filtered.length}" schema="${SHORTLIST_CONTRACT_VERSION}" mode="${representation}">
${header}
${lines.join(`
`)}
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
    ...opts.delivered_once !== undefined ? { delivered_once: opts.delivered_once } : {},
    ...turnContext ? { turn_context: turnContext } : {},
    outcome_contract: outcomeContract
  };
}
function toUserPromptHookEnvelope(prompt) {
  return prompt.prompt_block ? { context: prompt.prompt_block } : {};
}
function enforceDeterministicShortlistPolicy(selection, ctx) {
  const shortlistById = new Map(ctx.shortlist.map((c) => [c.id, c]));
  const hostExcludedSet = new Set([...ctx.host_exclusions ?? [], ...ctx.exclude ?? []]);
  const prohibitedSet = new Set(ctx.prohibited_ids ?? []);
  const cancelledSet = new Set(ctx.cancelled_ids ?? []);
  const forbiddenEffects = new Set;
  for (const tag of ctx.active_constraints ?? []) {
    const mapped = CONSTRAINT_TO_FORBIDDEN_EFFECTS[tag.toLowerCase()];
    if (mapped)
      for (const eff of mapped)
        forbiddenEffects.add(eff);
  }
  const roles = { ...selection.candidate_roles ?? {} };
  const approved = [];
  const blocked = [];
  const seen = new Set;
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

// packages/core/src/resolver/index.ts
var RESOLVER_FEATURES = ["min_match_strength", "exclude_1024", "mismatch_catalog_hash", "named_past_budget", "previous_user_message", "harness_pi", "harness_cursor", "openclaw_skills_list", "from_json_with_dirs", "from_json_when_to_use", "claude_plugins", "open_catalog", "build_off_thread", "gc_sessions", "harness_hermes_lane", "codex_project_catalog", "top_gate", "gbrain_jobs", "composes", "harness_gemini", "harness_muse", "path_routed", "inproc_worker", "host_shadowed", "lesson_policy", "applicability_layer"];
async function gcSkillSessions(opts) {
  return gcSessionsAsync(opts.runtime.paths.stateRoot, opts.now);
}
async function resetSkillSession(sessionId, opts) {
  await resetSession(opts.runtime.paths.stateRoot, sessionKey2(opts.shadow ? "shadow" : "on", opts.harness, sessionId));
}
export {
  ACTIVE_TASK_MAX_TURNS2 as ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS2 as ACTIVE_TASK_TTL_MS,
  ANTI_TRIGGERS_MAX2 as ANTI_TRIGGERS_MAX,
  ANTI_TRIGGER_CHARS_MAX2 as ANTI_TRIGGER_CHARS_MAX,
  APPLICABILITY_SCHEMA_VERSION2 as APPLICABILITY_SCHEMA_VERSION,
  APPLICABILITY_SIDECAR_CAP_BYTES2 as APPLICABILITY_SIDECAR_CAP_BYTES,
  APPLICABILITY_SIDECAR_FILE2 as APPLICABILITY_SIDECAR_FILE,
  APPLICABILITY_TELEMETRY_LOG2 as APPLICABILITY_TELEMETRY_LOG,
  BLOCK_TOKEN_CAP2 as BLOCK_TOKEN_CAP,
  BUNDLED_GATE_IDS2 as BUNDLED_GATE_IDS,
  CHECK_PROFILE_GATES_MAX2 as CHECK_PROFILE_GATES_MAX,
  CHECK_PROFILE_LABEL_CHARS_MAX2 as CHECK_PROFILE_LABEL_CHARS_MAX,
  CLAUDE_PATH_LOAD_LINE2 as CLAUDE_PATH_LOAD_LINE,
  COMPOSE_MAX_CHILDREN_DEFAULT2 as COMPOSE_MAX_CHILDREN_DEFAULT,
  COMPOSE_MAX_CHILDREN_MAX2 as COMPOSE_MAX_CHILDREN_MAX,
  COMPOSE_MAX_CHILDREN_MIN2 as COMPOSE_MAX_CHILDREN_MIN,
  COMPOSE_MAX_CHILDREN_OPENCLAW_DEFAULT2 as COMPOSE_MAX_CHILDREN_OPENCLAW_DEFAULT,
  COMPOSE_MAX_DEPTH_DEFAULT2 as COMPOSE_MAX_DEPTH_DEFAULT,
  COMPOSE_MAX_DEPTH_MAX2 as COMPOSE_MAX_DEPTH_MAX,
  COMPOSE_MAX_DEPTH_OPENCLAW_DEFAULT2 as COMPOSE_MAX_DEPTH_OPENCLAW_DEFAULT,
  COMPOSE_SKILL_ID_RE2 as COMPOSE_SKILL_ID_RE,
  COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT2 as COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT,
  COMPOSE_SKILL_TOKEN_BUDGET_MAX2 as COMPOSE_SKILL_TOKEN_BUDGET_MAX,
  COMPOSE_SKILL_TOKEN_BUDGET_MIN2 as COMPOSE_SKILL_TOKEN_BUDGET_MIN,
  DEFAULT_AUTHORITY_ID2 as DEFAULT_AUTHORITY_ID,
  DEFAULT_REVOCATIONS_MAX_AGE_S2 as DEFAULT_REVOCATIONS_MAX_AGE_S,
  EXCLUDE_MAX2 as EXCLUDE_MAX,
  FAILURE_MODES_MAX2 as FAILURE_MODES_MAX,
  FAILURE_MODE_INVARIANT_CHARS_MAX2 as FAILURE_MODE_INVARIANT_CHARS_MAX,
  FAILURE_MODE_SIGNALS_MAX2 as FAILURE_MODE_SIGNALS_MAX,
  FAILURE_MODE_SIGNALS_MIN2 as FAILURE_MODE_SIGNALS_MIN,
  FAILURE_MODE_SIGNAL_CHARS_MAX2 as FAILURE_MODE_SIGNAL_CHARS_MAX,
  GUARDRAILS_MAX2 as GUARDRAILS_MAX,
  GUARDRAIL_CHARS_MAX2 as GUARDRAIL_CHARS_MAX,
  HARDENING_DOCS_MAX2 as HARDENING_DOCS_MAX,
  HARDENING_DOC_CHARS_MAX2 as HARDENING_DOC_CHARS_MAX,
  HARNESSES2 as HARNESSES,
  HERMES_PATH_LOAD_LINE2 as HERMES_PATH_LOAD_LINE,
  INDEX_COMPATIBILITY_DOCS2 as INDEX_COMPATIBILITY_DOCS,
  IndexReader2 as IndexReader,
  LESSONS_DIR_NAME2 as LESSONS_DIR_NAME,
  LESSONS_STAGED_SUBDIR2 as LESSONS_STAGED_SUBDIR,
  LESSONS_VAULT_SUBDIR2 as LESSONS_VAULT_SUBDIR,
  LESSON_CITE_FOOTER2 as LESSON_CITE_FOOTER,
  LESSON_VISIBILITIES2 as LESSON_VISIBILITIES,
  LOAD_LINES2 as LOAD_LINES,
  MANDATORY_CHECK_RESURFACE_CAP2 as MANDATORY_CHECK_RESURFACE_CAP,
  MATCH_STRENGTHS2 as MATCH_STRENGTHS,
  MAX_REVOCATIONS_MAX_AGE_S2 as MAX_REVOCATIONS_MAX_AGE_S,
  MIN_REVOCATIONS_MAX_AGE_S2 as MIN_REVOCATIONS_MAX_AGE_S,
  MIXED_VAULTED_PATH_LOAD_LINE2 as MIXED_VAULTED_PATH_LOAD_LINE,
  OPENCLAW_CANONICAL_PATH_ROOT2 as OPENCLAW_CANONICAL_PATH_ROOT,
  OPENCLAW_GSKILLS_READ_LINE2 as OPENCLAW_GSKILLS_READ_LINE,
  OPENCLAW_MANDATORY_NONOWNER_TOKEN_TARGET2 as OPENCLAW_MANDATORY_NONOWNER_TOKEN_TARGET,
  OPENCLAW_MANDATORY_TOKEN_TARGET2 as OPENCLAW_MANDATORY_TOKEN_TARGET,
  OPENCLAW_PATH_GSKILLS_READ_LINE2 as OPENCLAW_PATH_GSKILLS_READ_LINE,
  OPENCLAW_SKILL_DIR_NOTE2 as OPENCLAW_SKILL_DIR_NOTE,
  PERMANENT_COMPOSE_DEFECTS2 as PERMANENT_COMPOSE_DEFECTS,
  PICKER_PROMPT_VERSION2 as PICKER_PROMPT_VERSION,
  POLICY_GEN_FILENAME2 as POLICY_GEN_FILENAME,
  PRIVATE_DIR_NAME2 as PRIVATE_DIR_NAME,
  PickerHttpError2 as PickerHttpError,
  RANKER_ID2 as RANKER_ID,
  RANKER_VERSION2 as RANKER_VERSION,
  RESOLVER_FEATURES,
  RETIRE_GRACE_MS2 as RETIRE_GRACE_MS,
  REVOCATIONS_FILENAME2 as REVOCATIONS_FILENAME,
  ROUTER_DEFAULT_MODELS2 as ROUTER_DEFAULT_MODELS,
  ROUTER_FALLBACK_CODES2 as ROUTER_FALLBACK_CODES,
  ResolverError2 as ResolverError,
  SCHEMA_VERSION2 as SCHEMA_VERSION,
  SCOPE_BINDINGS_FILENAME2 as SCOPE_BINDINGS_FILENAME,
  SHORTLIST_CONTRACT_VERSION,
  SHORTLIST_DEFAULT_K,
  SHORTLIST_DESC_CHAR_CAP,
  SHORTLIST_OPT_IN_ENV_VAR,
  SHORTLIST_OPT_OUT_ENV_VAR,
  SHORTLIST_REPRESENTATION_MODES,
  SHORTLIST_SELECTION_DEFAULT_OPT_IN,
  SKILL_COMPOSES_MAX2 as SKILL_COMPOSES_MAX,
  SKILL_COMPOSES_ROLE_CHARS_MAX2 as SKILL_COMPOSES_ROLE_CHARS_MAX,
  SKILL_COMPOSES_SECTIONS_MAX2 as SKILL_COMPOSES_SECTIONS_MAX,
  SKILL_COMPOSES_SECTION_CHARS_MAX2 as SKILL_COMPOSES_SECTION_CHARS_MAX,
  SKILL_DIR_FOOTER_NOTE2 as SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE2 as SKILL_DIR_FOOTER_NOTE_NATIVE,
  STRUCTURAL_DISAMBIGUATOR_CONFIG2 as STRUCTURAL_DISAMBIGUATOR_CONFIG,
  STUCK_AFTER2 as STUCK_AFTER,
  SUPPORTED_READ_RANKER_VERSIONS2 as SUPPORTED_READ_RANKER_VERSIONS,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE2 as UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  VAULTED_LESSON_LOAD_LINE2 as VAULTED_LESSON_LOAD_LINE,
  actorDigest2 as actorDigest,
  assertNoSymlinkPath2 as assertNoSymlinkPath,
  bindComposeTarget2 as bindComposeTarget,
  buildDirectionAShortlistPrompt,
  buildSkillIndex2 as buildSkillIndex,
  buildSkillIndexOffThread2 as buildSkillIndexOffThread,
  bundledContentHash2 as bundledContentHash,
  catalogRebuildCommand2 as catalogRebuildCommand,
  catalogStatus2 as catalogStatus,
  classifySkillTrust2 as classifySkillTrust,
  classifyStandaloneAbstention2 as classifyStandaloneAbstention,
  classifyTaskLifecycleIntent2 as classifyTaskLifecycleIntent,
  commitSessionAsync2 as commitSessionAsync,
  compilePhraseMatcher2 as compilePhraseMatcher,
  composeFixFor2 as composeFixFor,
  composeHostShadowedFix2 as composeHostShadowedFix,
  composeSettings2 as composeSettings,
  computeCanonicalLessonTreeSha2562 as computeCanonicalLessonTreeSha256,
  confirmSessionTaskRead2 as confirmSessionTaskRead,
  createBudgetLedger2 as createBudgetLedger,
  createInprocResolverWorker2 as createInprocResolverWorker,
  createRevocationWatcher2 as createRevocationWatcher,
  detectRawApplicabilitySyntaxIssues2 as detectRawApplicabilitySyntaxIssues,
  detectVaultTenantFromDir2 as detectVaultTenantFromDir,
  detectWorkspaceRuntimeTags2 as detectWorkspaceRuntimeTags,
  diagnoseLegacyComposeIndex2 as diagnoseLegacyComposeIndex,
  effectivePathRouted2 as effectivePathRouted,
  enforceDeterministicShortlistPolicy,
  errorTurnOutput2 as errorTurnOutput,
  evaluateCatalogDomainAndCommerceVeto2 as evaluateCatalogDomainAndCommerceVeto,
  evaluateLessonBoundary2 as evaluateLessonBoundary,
  evaluateSkillApplicability2 as evaluateSkillApplicability,
  expandComposedSkills2 as expandComposedSkills,
  extractSkillGuardrails2 as extractSkillGuardrails,
  extractStructuralQueryGroups2 as extractStructuralQueryGroups,
  extractTopicHashes2 as extractTopicHashes,
  extractTurnConstraints2 as extractTurnConstraints,
  formatFailureModeReason2 as formatFailureModeReason,
  gbrainStateRoot2 as gbrainStateRoot,
  gcSkillSessions,
  getSessionActiveTask2 as getSessionActiveTask,
  gskillsStateRoot2 as gskillsStateRoot,
  hasCatalogCommerceIntent2 as hasCatalogCommerceIntent,
  hasNonActionFraming2 as hasNonActionFraming,
  hasTopicHashOverlap2 as hasTopicHashOverlap,
  inspectLessonHealth2 as inspectLessonHealth,
  inspectStructuralCandidate2 as inspectStructuralCandidate,
  isAnaphoricContinuationAttempt2 as isAnaphoricContinuationAttempt,
  isConstraintViolatingImperative2 as isConstraintViolatingImperative,
  isContextualAnaphoricFollowUp2 as isContextualAnaphoricFollowUp,
  isDirectionAShortlistOptInEnabled,
  isHostShadowedId2 as isHostShadowedId,
  isInStructuralAmbiguityBand2 as isInStructuralAmbiguityBand,
  isLessonRevoked2 as isLessonRevoked,
  isLessonsKillSwitchOn2 as isLessonsKillSwitchOn,
  isPathWithinVault2 as isPathWithinVault,
  isStatusFollowUpQuestion2 as isStatusFollowUpQuestion,
  isStructurallyWeakSupport2 as isStructurallyWeakSupport,
  isTransientInterruption2 as isTransientInterruption,
  isTrustedHostShadowedSkill2 as isTrustedHostShadowedSkill,
  isValidApplicabilityReceipt2 as isValidApplicabilityReceipt,
  isValidAuthorityId2 as isValidAuthorityId,
  isValidCapabilityTag2 as isValidCapabilityTag,
  isValidLessonId2 as isValidLessonId,
  isValidRepoId2 as isValidRepoId,
  isValidSha256Hex2 as isValidSha256Hex,
  isValidTenantId2 as isValidTenantId,
  lessonVaultCatalogName2 as lessonVaultCatalogName,
  lessonsRoot2 as lessonsRoot,
  lessonsStagedRoot2 as lessonsStagedRoot,
  lessonsTenantVaultDir2 as lessonsTenantVaultDir,
  lessonsVaultRoot2 as lessonsVaultRoot,
  listCatalogs2 as listCatalogs,
  loadLine2 as loadLine,
  loadRevocationStore2 as loadRevocationStore,
  loadScopeBindings2 as loadScopeBindings,
  lookupTrustedMandatoryCheck2 as lookupTrustedMandatoryCheck,
  mandatoryCheckLoadLine2 as mandatoryCheckLoadLine,
  manifestLabelForCheck2 as manifestLabelForCheck,
  matchAntiTriggers2 as matchAntiTriggers,
  matchBestFailureMode2 as matchBestFailureMode,
  matchOptInSetDescriptor2 as matchOptInSetDescriptor,
  mutateRevocationStore2 as mutateRevocationStore,
  normalizePathForOpenclawBudget2 as normalizePathForOpenclawBudget,
  normalizeTurnInput2 as normalizeTurnInput,
  openAndVerifyApplicabilitySidecar2 as openAndVerifyApplicabilitySidecar,
  openCatalog2 as openCatalog,
  parseApplicability2 as parseApplicability,
  parseComposes2 as parseComposes,
  parseHardeningDocs2 as parseHardeningDocs,
  pickApplicabilityEnv2 as pickApplicabilityEnv,
  policyGenPath2 as policyGenPath,
  promoteComposingParents2 as promoteComposingParents,
  readDeclaredJobs,
  readDisabledClaudePlugins2 as readDisabledClaudePlugins,
  readLessonMetaForSkillDir2 as readLessonMetaForSkillDir,
  readRouterSpend2 as readRouterSpend,
  recordMandatoryCheckTelemetry2 as recordMandatoryCheckTelemetry,
  refreshRevocationStore2 as refreshRevocationStore,
  removeScopeBinding2 as removeScopeBinding,
  removeSkillIndex2 as removeSkillIndex,
  renderActiveTaskContextBlock2 as renderActiveTaskContextBlock,
  renderBlock2 as renderBlock,
  renderBlockGroups2 as renderBlockGroups,
  renderMandatoryChecksBlock2 as renderMandatoryChecksBlock,
  renderOptInSetHintBlock2 as renderOptInSetHintBlock,
  resetSkillSession,
  resolveCallerScopeForWorkspace2 as resolveCallerScopeForWorkspace,
  resolveClaudeSkillActivation2 as resolveClaudeSkillActivation,
  resolveEffectiveCatalogsWithVault2 as resolveEffectiveCatalogsWithVault,
  resolveSkills2 as resolveSkills,
  resolveStructuralDisambiguatorEnabled2 as resolveStructuralDisambiguatorEnabled,
  revocationsLockPath2 as revocationsLockPath,
  revocationsPath2 as revocationsPath,
  revokeLesson2 as revokeLesson,
  routerModel2 as routerModel,
  routerTimeoutMs2 as routerTimeoutMs,
  scopeBindingsLockPath2 as scopeBindingsLockPath,
  scopeBindingsPath2 as scopeBindingsPath,
  serializeApplicabilitySidecar2 as serializeApplicabilitySidecar,
  sessionKey2 as sessionKey,
  sessionStatus2 as sessionStatus,
  setSessionActiveTaskStatus2 as setSessionActiveTaskStatus,
  sortAntiTriggersLongestFirst2 as sortAntiTriggersLongestFirst,
  startBuildWorker2 as startBuildWorker,
  stripContrastiveNonActionClauses2 as stripContrastiveNonActionClauses,
  stripInlineWorkspacePaths2 as stripInlineWorkspacePaths,
  stripNegatedClauses2 as stripNegatedClauses,
  suggestionLine2 as suggestionLine,
  toUserPromptHookEnvelope,
  unrevokeLesson2 as unrevokeLesson,
  validateWildcardPhrase2 as validateWildcardPhrase,
  wantsSkipChecks2 as wantsSkipChecks,
  writeScopeBinding2 as writeScopeBinding
};
