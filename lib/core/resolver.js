import {
  openCatalog
} from "./chunk-C7CQ5UGY.js";
import {
  buildSkillIndexOffThread,
  startBuildWorker
} from "./chunk-A4ITPBD7.js";
import {
  buildSkillIndex,
  catalogStatus,
  removeSkillIndex,
  sessionStatus
} from "./chunk-ESKY6TMC.js";
import {
  SCHEMA_VERSION,
  errorTurnOutput,
  normalizeTurnInput,
  resolveSkills
} from "./chunk-GOLE5I6F.js";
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
} from "./chunk-EB3OQU7N.js";
import "./chunk-K7DL4EQ4.js";
import {
  INDEX_COMPATIBILITY_DOCS,
  IndexReader,
  RANKER_ID,
  RANKER_VERSION,
  SUPPORTED_READ_RANKER_VERSIONS,
  commitSessionAsync,
  gcSessionsAsync,
  resetSession,
  sessionKey,
  stripNegatedClauses
} from "./chunk-R7ZUSSNY.js";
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
  OPENCLAW_GSKILLS_READ_LINE,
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
  policyGenPath,
  readDisabledClaudePlugins,
  readLessonMetaForSkillDir,
  readReceipt,
  readRouterSpend,
  refreshRevocationStore,
  removeScopeBinding,
  renderBlock,
  renderBlockGroups,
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
} from "./chunk-ACXFFM47.js";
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
} from "./chunk-RY2AVK34.js";
import "./chunk-JXEY6TBK.js";
import {
  RETIRE_GRACE_MS,
  STUCK_AFTER,
  createInprocResolverWorker
} from "./chunk-4IFOXWZG.js";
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

// dist/resolver/index.js
var RESOLVER_FEATURES = ["min_match_strength", "exclude_1024", "mismatch_catalog_hash", "named_past_budget", "previous_user_message", "harness_pi", "harness_cursor", "openclaw_skills_list", "from_json_with_dirs", "from_json_when_to_use", "claude_plugins", "open_catalog", "build_off_thread", "gc_sessions", "harness_hermes_lane", "codex_project_catalog", "top_gate", "gbrain_jobs", "composes", "harness_gemini", "harness_muse", "path_routed", "inproc_worker", "host_shadowed", "lesson_policy"];
async function gcSkillSessions(opts) {
  return gcSessionsAsync(opts.runtime.paths.stateRoot, opts.now);
}
async function resetSkillSession(sessionId, opts) {
  await resetSession(opts.runtime.paths.stateRoot, sessionKey(opts.shadow ? "shadow" : "on", opts.harness, sessionId));
}
export {
  BLOCK_TOKEN_CAP,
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
  MATCH_STRENGTHS,
  MAX_REVOCATIONS_MAX_AGE_S,
  MIN_REVOCATIONS_MAX_AGE_S,
  MIXED_VAULTED_PATH_LOAD_LINE,
  OPENCLAW_GSKILLS_READ_LINE,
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
  SKILL_COMPOSES_MAX,
  SKILL_COMPOSES_ROLE_CHARS_MAX,
  SKILL_COMPOSES_SECTIONS_MAX,
  SKILL_COMPOSES_SECTION_CHARS_MAX,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  STUCK_AFTER,
  SUPPORTED_READ_RANKER_VERSIONS,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
  VAULTED_LESSON_LOAD_LINE,
  assertNoSymlinkPath,
  bindComposeTarget,
  buildSkillIndex,
  buildSkillIndexOffThread,
  bundledContentHash,
  catalogRebuildCommand,
  catalogStatus,
  classifySkillTrust,
  commitSessionAsync,
  composeFixFor,
  composeHostShadowedFix,
  composeSettings,
  computeCanonicalLessonTreeSha256,
  createBudgetLedger,
  createInprocResolverWorker,
  createRevocationWatcher,
  detectVaultTenantFromDir,
  detectWorkspaceRuntimeTags,
  diagnoseLegacyComposeIndex,
  effectivePathRouted,
  errorTurnOutput,
  evaluateLessonBoundary,
  expandComposedSkills,
  gbrainStateRoot,
  gcSkillSessions,
  gskillsStateRoot,
  inspectLessonHealth,
  isHostShadowedId,
  isLessonRevoked,
  isLessonsKillSwitchOn,
  isPathWithinVault,
  isTrustedHostShadowedSkill,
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
  normalizeTurnInput,
  openCatalog,
  parseComposes,
  parseHardeningDocs,
  policyGenPath,
  promoteComposingParents,
  readDeclaredJobs,
  readDisabledClaudePlugins,
  readLessonMetaForSkillDir,
  readRouterSpend,
  refreshRevocationStore,
  removeScopeBinding,
  removeSkillIndex,
  renderBlock,
  renderBlockGroups,
  resetSkillSession,
  resolveCallerScopeForWorkspace,
  resolveClaudeSkillActivation,
  resolveEffectiveCatalogsWithVault,
  resolveSkills,
  revocationsLockPath,
  revocationsPath,
  revokeLesson,
  routerModel,
  routerTimeoutMs,
  scopeBindingsLockPath,
  scopeBindingsPath,
  sessionStatus,
  startBuildWorker,
  stripNegatedClauses,
  suggestionLine,
  unrevokeLesson,
  writeScopeBinding
};
