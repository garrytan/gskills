export { buildSkillIndex, catalogStatus, listCatalogs, removeSkillIndex, sessionStatus, type BuildInput, type BuildReceipt, type CatalogStatus } from './build.js';
export { resolveSkills, normalizeTurnInput, errorTurnOutput, SCHEMA_VERSION, EXCLUDE_MAX, MATCH_STRENGTHS, type ActiveTaskReport, type Explain, type MatchStrength, type ResolveOptions, type ResolveResult, type Suggestion, type TurnInput, type TurnOutput } from './resolve.js';
export {
  ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS,
  APPLICABILITY_SCHEMA_VERSION,
  APPLICABILITY_SIDECAR_CAP_BYTES,
  APPLICABILITY_SIDECAR_FILE,
  APPLICABILITY_TELEMETRY_LOG,
  ANTI_TRIGGER_CHARS_MAX,
  ANTI_TRIGGERS_MAX,
  BUNDLED_GATE_IDS,
  CHECK_PROFILE_GATES_MAX,
  CHECK_PROFILE_LABEL_CHARS_MAX,
  FAILURE_MODE_INVARIANT_CHARS_MAX,
  FAILURE_MODE_SIGNAL_CHARS_MAX,
  FAILURE_MODE_SIGNALS_MAX,
  FAILURE_MODE_SIGNALS_MIN,
  FAILURE_MODES_MAX,
  GUARDRAIL_CHARS_MAX,
  GUARDRAILS_MAX,
  MANDATORY_CHECK_RESURFACE_CAP,
  classifyStandaloneAbstention,
  classifyTaskLifecycleIntent,
  compilePhraseMatcher,
  detectRawApplicabilitySyntaxIssues,
  evaluateCatalogDomainAndCommerceVeto,
  evaluateSkillApplicability,
  hasCatalogCommerceIntent,
  hasNonActionFraming,
  extractSkillGuardrails,
  extractTopicHashes,
  extractTurnConstraints,
  hasTopicHashOverlap,
  isAnaphoricContinuationAttempt,
  isConstraintViolatingImperative,
  isContextualAnaphoricFollowUp,
  isStatusFollowUpQuestion,
  isTransientInterruption,
  formatFailureModeReason,
  isValidApplicabilityReceipt,
  lookupTrustedMandatoryCheck,
  manifestLabelForCheck,
  mandatoryCheckLoadLine,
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
  wantsSkipChecks,
  type ApplicabilityEnvSlice,
  type ApplicabilityMode,
  type ApplicabilityReceipt,
  type ApplicabilitySidecar,
  type ApplicabilityVeto,
  type CheckProfile,
  type FailureMode,
  type FailureModeMatch,
  type MandatoryCheckRenderItem,
  type MandatoryCheckTelemetryEvent,
  type OpenedSidecar,
  type OptInSetDescriptorEntry,
  type OptInSetMatch,
  type OptInSetsDescriptor,
  type ParseApplicabilityResult,
  type SkillApplicabilityEntry,
  type SkillApplicabilityEvaluation,
} from './applicability.js';
export { commitSessionAsync, type TurnDelta } from './session.js';
export { openCatalog, type CatalogHandle, type CatalogHandleOptions, type CatalogTurnOptions } from './handle.js';
export { buildSkillIndexOffThread, startBuildWorker, type WorkerBuildJob } from './build-thread.js';
export { readDeclaredJobs, type DeclaredJob } from './declared-jobs.js';
export * from '../host.js';
export { readDisabledClaudePlugins, type SourceRead } from './sources.js';
export { ResolverError, type ResolverContext, type ResolverContextValue, type ResolverErrorCode } from './errors.js';
export { IndexReader, RANKER_ID, RANKER_VERSION, SUPPORTED_READ_RANKER_VERSIONS, INDEX_COMPATIBILITY_DOCS } from './index-format.js';
export { HARNESSES, BLOCK_TOKEN_CAP, OPENCLAW_CANONICAL_PATH_ROOT, OPENCLAW_MANDATORY_TOKEN_TARGET, OPENCLAW_MANDATORY_NONOWNER_TOKEN_TARGET, normalizePathForOpenclawBudget, CLAUDE_PATH_LOAD_LINE, HERMES_PATH_LOAD_LINE, LESSON_CITE_FOOTER, MIXED_VAULTED_PATH_LOAD_LINE, OPENCLAW_GSKILLS_READ_LINE, OPENCLAW_PATH_GSKILLS_READ_LINE, OPENCLAW_SKILL_DIR_NOTE, SKILL_DIR_FOOTER_NOTE, SKILL_DIR_FOOTER_NOTE_NATIVE, VAULTED_LESSON_LOAD_LINE, LOAD_LINES, loadLine, renderBlock, renderBlockGroups, renderMandatoryChecksBlock, renderOptInSetHintBlock, suggestionLine, type BlockGroup, type BlockLine, type ComposeGroupStatus, type Harness } from './block.js';
export { assertNoSymlinkPath, computeCanonicalLessonTreeSha256, createRevocationWatcher, DEFAULT_AUTHORITY_ID, DEFAULT_REVOCATIONS_MAX_AGE_S, detectVaultTenantFromDir, detectWorkspaceRuntimeTags, evaluateLessonBoundary, inspectLessonHealth, isLessonRevoked, isLessonsKillSwitchOn, isPathWithinVault, isValidAuthorityId, isValidCapabilityTag, isValidLessonId, isValidRepoId, isValidSha256Hex, isValidTenantId, LESSON_VISIBILITIES, LESSONS_DIR_NAME, LESSONS_STAGED_SUBDIR, LESSONS_VAULT_SUBDIR, lessonsRoot, lessonsStagedRoot, lessonsTenantVaultDir, lessonVaultCatalogName, resolveEffectiveCatalogsWithVault, lessonsVaultRoot, loadRevocationStore, loadScopeBindings, MAX_REVOCATIONS_MAX_AGE_S, MIN_REVOCATIONS_MAX_AGE_S, mutateRevocationStore, POLICY_GEN_FILENAME, policyGenPath, PRIVATE_DIR_NAME, readLessonMetaForSkillDir, refreshRevocationStore, removeScopeBinding, resolveCallerScopeForWorkspace, REVOCATIONS_FILENAME, revocationsLockPath, revocationsPath, revokeLesson, SCOPE_BINDINGS_FILENAME, scopeBindingsLockPath, scopeBindingsPath, unrevokeLesson, writeScopeBinding, type CallerScope, type LessonBoundaryContext, type LessonBoundaryDecision, type LessonDenyReason, type LessonDiagnosticSummary, type LessonMeta, type LessonVisibility, type PolicyGenDoc, type RevocationDigestRecord, type RevocationRecord, type RevocationSnapshot, type RevocationStatus, type RevocationStoreDoc, type RevocationWatcher, type ScopeBindingEntry, type ScopeBindingsDoc, type ScopeBindingsLoadResult, type ScopeResolutionResult } from './lesson-policy.js';
export { createInprocResolverWorker, RETIRE_GRACE_MS, STUCK_AFTER, type InprocReloadOptions, type InprocResolveResult, type InprocResolverStats, type InprocResolverWorker, type InprocResolverWorkerOptions, type InprocSelfTestResult } from './inproc-worker.js';
export { parseComposes, parseHardeningDocs, HARDENING_DOCS_MAX, HARDENING_DOC_CHARS_MAX, SKILL_COMPOSES_MAX, SKILL_COMPOSES_SECTIONS_MAX, SKILL_COMPOSES_SECTION_CHARS_MAX, SKILL_COMPOSES_ROLE_CHARS_MAX, COMPOSE_SKILL_ID_RE, type ComposeMode, type SkillCompose, type ParseComposesResult } from './frontmatter.js';
export { composeSettings, COMPOSE_MAX_DEPTH_DEFAULT, COMPOSE_MAX_DEPTH_OPENCLAW_DEFAULT, COMPOSE_MAX_DEPTH_MAX, COMPOSE_MAX_CHILDREN_DEFAULT, COMPOSE_MAX_CHILDREN_OPENCLAW_DEFAULT, COMPOSE_MAX_CHILDREN_MIN, COMPOSE_MAX_CHILDREN_MAX, COMPOSE_SKILL_TOKEN_BUDGET_DEFAULT, COMPOSE_SKILL_TOKEN_BUDGET_MIN, COMPOSE_SKILL_TOKEN_BUDGET_MAX, UNKNOWN_SKILL_TOKENS_CONSERVATIVE, type ComposeSettings } from './config.js';
export { bindComposeTarget, catalogRebuildCommand, classifySkillTrust, composeFixFor, composeHostShadowedFix, isHostShadowedId, isTrustedHostShadowedSkill, diagnoseLegacyComposeIndex, expandComposedSkills, promoteComposingParents, resolveClaudeSkillActivation, PERMANENT_COMPOSE_DEFECTS, type ClaudeActivationEvent, type ClaudeActivationOptions, type ClaudeActivationResult, type ComposeDiagnostic, type ComposeDiagnosticCode, type ComposeGroupReport, type ComposeTurnReport, type PromoteComposingParentsOptions } from './compose.js';
export { stripNegatedClauses } from './tokenize.js';
export {
  STRUCTURAL_DISAMBIGUATOR_CONFIG,
  extractStructuralQueryGroups,
  inspectStructuralCandidate,
  isInStructuralAmbiguityBand,
  isStructurallyWeakSupport,
  resolveStructuralDisambiguatorEnabled,
  type StructuralCandidateFeatures,
  type StructuralQueryGroup,
} from './structural-disambiguator.js';
import type { HostRuntimeData } from '../host.js';
import { gcSessionsAsync, resetSession, sessionKey } from './session.js';

/**
 * What this build of the resolver supports beyond the first v1 release, so
 * an adapter can check before it sends a field: min_match_strength in the
 * turn input, exclude up to EXCLUDE_MAX ids, the index's catalog_hash on
 * skill_catalog_mismatch, a named skill's line past a spent budget,
 * previous_user_message as the fallback ranking text, the pi and cursor
 * harnesses, OpenClaw's skills list --json as a catalog, --from-json with
 * --dir bodies, Claude Code plugin catalogs, the warm handle (openCatalog),
 * the worker-thread build (buildSkillIndexOffThread), gcSkillSessions, the
 * hook lane for Hermes (`hook user-prompt --harness hermes`, answering
 * {"context"}), the lane's Codex project catalog (codex-project-<hash>,
 * the .agents/skills dirs from the project root to cwd) and top_gate in the
 * turn input (block_reason weak_top_match), and gbrain_jobs on a catalog entry
 * (the jobs a skill does for gbrain propose; readDeclaredJobs).
 */
export const RESOLVER_FEATURES: readonly string[] = ['min_match_strength', 'exclude_1024', 'mismatch_catalog_hash', 'named_past_budget', 'previous_user_message', 'harness_pi', 'harness_cursor', 'openclaw_skills_list', 'from_json_with_dirs', 'from_json_when_to_use', 'claude_plugins', 'open_catalog', 'build_off_thread', 'gc_sessions', 'harness_hermes_lane', 'codex_project_catalog', 'top_gate', 'gbrain_jobs', 'composes', 'harness_gemini', 'harness_muse', 'path_routed', 'inproc_worker', 'host_shadowed', 'lesson_policy', 'applicability_layer'];

/** One bounded pass (at most 1,000 files, async I/O) deleting session files idle for 7 days; returns how many it deleted. Commits already run one at most every 10 minutes. */
export async function gcSkillSessions(opts: { runtime: HostRuntimeData; now?: number }): Promise<number> {
  return gcSessionsAsync(opts.runtime.paths.stateRoot, opts.now);
}

/** Drop a session's dedupe and budget state (what a compaction does). */
export async function resetSkillSession(sessionId: string, opts: { runtime: HostRuntimeData; harness?: string; shadow?: boolean }): Promise<void> {
  await resetSession(opts.runtime.paths.stateRoot, sessionKey(opts.shadow ? 'shadow' : 'on', opts.harness, sessionId));
}

export { actorDigest, confirmSessionTaskRead, getSessionActiveTask, sessionKey, setSessionActiveTaskStatus, type ActiveTaskState, type ActiveTaskStatus, type ConfirmSessionTaskReadOptions, type PendingTaskCandidate, type PendingTaskState, type SessionConstraintsState } from './session.js';
export { renderActiveTaskContextBlock, type ActiveTaskRenderItem } from './block.js';

export { createBudgetLedger, type BudgetLedgerAdapter, type LedgerTerminalReason, type ReserveRequest } from './budget-ledger.js';
export { bundledContentHash } from './catalog-files.js';
export { PickerHttpError, PICKER_PROMPT_VERSION, ROUTER_DEFAULT_MODELS, ROUTER_FALLBACK_CODES, readRouterSpend, routerModel, routerTimeoutMs, type PickOutcome, type PickerOptions, type PickerSkill, type RouterFallbackCode } from './router.js';
export {
  SHORTLIST_CONTRACT_VERSION,
  SHORTLIST_DEFAULT_K,
  SHORTLIST_DESC_CHAR_CAP,
  SHORTLIST_OPT_IN_ENV_VAR,
  SHORTLIST_OPT_OUT_ENV_VAR,
  SHORTLIST_REPRESENTATION_MODES,
  SHORTLIST_SELECTION_DEFAULT_OPT_IN,
  buildDirectionAShortlistPrompt,
  enforceDeterministicShortlistPolicy,
  isDirectionAShortlistOptInEnabled,
  toUserPromptHookEnvelope,
  type BlockedSelectionRecord,
  type CandidateIntentRole,
  type ComposedRequiredHelper,
  type DeterministicPolicyContext,
  type EnforcedShortlistDecision,
  type PolicyBlockReason,
  type ShortlistAssemblyOptions,
  type ShortlistCandidate,
  type ShortlistModelSelection,
  type ShortlistOutcomeContract,
  type ShortlistRepresentationMode,
  type ShortlistTurnOrigin,
  type ShortlistTurnPrompt,
  type SideEffectCapability,
  type UserPromptHookEnvelope,
} from './shortlist-contract.js';
