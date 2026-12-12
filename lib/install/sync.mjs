// Deterministic Stage-1 `gskills sync` and `gskills origin` engine (PR 1).
// Zero LLM calls: probes remote channel, enforces origin precedence, no-downgrade
// ancestry guard, client-side dwell soak, verified child-installer re-exec (D1),
// atomic symlink generation swap, pre-materialized conflict workdirs + immutable
// evidence, and paired cron-doctor JSONL run logging.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as claude from './claude.mjs';
import { GskillsError } from './errors.mjs';
import { assertNoRollback, inspectJournal, journalUnsettled, skipAutomaticWrites } from './journal.mjs';
import { fileDigest, restamp } from './guard.mjs';
import { findGbrain, reprobeRemoteForSync } from './gbrain.mjs';
import { hasLocalGbrain, isRemoteProfile, isSkillEligibleForProfile, isStandaloneProfile, usesLocalResolver } from './profile.mjs';
import { refreshHermesHookAllowlistMtimes } from './hermes.mjs';
import { clearKinds } from '../../hooks/notified.mjs';
import { homeCommand, install, takeLock } from './main.mjs';
import { INSTALLER_FORMAT } from './manifest.mjs';
import {
  checkSkill,
  digestSkill,
  findCopies,
  folderDigest,
  gskillsTreeDigest,
  materializeConflictWorkdir,
  validSkillName,
  validateMergedCandidate,
} from './merge-core.mjs';
import * as mine from './mine.mjs';
import * as openclaw from './openclaw.mjs';
import { FOLDER_HOST_DIGEST_V2, folderInventoryDigest } from './folder-host.mjs';
import { PLUGIN_HOST_IDS, refreshPluginHosts } from './plugin-host.mjs';
import { doctor, isCommitPinnedReceipt } from './receipt.mjs';
import {
  compareAncestry,
  DEFAULT_ORIGIN,
  fetchBranch,
  fetchVerifiedTree,
  isLocalOrigin,
  localOriginPath,
  releaseOrigin,
  remoteBranchCommit,
  remoteTags,
  resolveEffectiveOrigin,
  STABLE_TAG,
  stableName,
  syncCommandFor,
} from './release.mjs';
import { catalogFor } from './harnesses.mjs';
import { reindexStandaloneCatalogs, resolverRuntime } from './resolver.mjs';
import {
  cronDoctorJobEntry,
  installSchedule,
  parseIntervalHours,
  removeSchedule,
  renderScheduleSnippet,
  scheduleStatus,
  VALID_BACKENDS,
} from './schedule.mjs';
import { checkInstalledComposeClosure } from './sets.mjs';
import { buildSyncContextPacket } from './sync-context.mjs';
import { discoverSkillCandidates, stageNormalizedCandidate } from './sync-discovery.mjs';
import { runStage2Dispatch } from './sync-dispatch.mjs';
import {
  acquireSyncLock,
  activeAppGeneration,
  finishRunLog,
  inspectSyncLock,
  isSyncStale,
  isValidSyncId,
  newSyncId,
  pruneGenerations,
  pruneWorkDirs,
  readSyncState,
  recordObservedTarget,
  startRunLog,
  syncPaths,
  updateSyncState,
} from './sync-state.mjs';
import {
  hashTree,
  parseFrontmatter,
  pathDigest,
  readJson,
  shellQuote,
  treeDigest,
  writeFileAtomic,
  writeJson,
} from './util.mjs';

const rmForce = (p) => fs.rmSync(p, { recursive: true, force: true });
const copyDir = (src, dst) => fs.cpSync(src, dst, { recursive: true });

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_AGENT_QUEUE = 4;
export const EXIT_HUMAN_ONLY = 6;
export const EXIT_APPLY_STALE = 7;
export const EXIT_OFFLINE = 8;
export const EXIT_UPDATE_AVAILABLE = 10;

const VALID_CHANNELS = new Set(['stable', 'main']);
const VALID_MODES = new Set(['deterministic', 'staged-dispatch', 'auto-dispatch', 'check-only']);
const VALID_OC_INDEX = new Set(['auto', 'skip']);
const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;

const HUMAN_ONLY_KINDS = new Set([
  'safety_blocked',
  'needs_layer2_audit',
  'mine_refused',
  'unsaved_edit',
  'dirty_checkout',
  'max_attempts_exceeded',
  'local_only_redacted',
  'runtime_held',
]);

export function syncEnvelope({
  command = 'sync',
  sync_id = null,
  status = 'ok',
  exit_code = 0,
  code = null,
  message = '',
  fix = null,
  side_effects = 'none',
  data = {},
}) {
  return {
    schema_version: 1,
    command,
    sync_id,
    status,
    exit_code,
    code,
    message,
    fix,
    side_effects,
    data,
  };
}

function loadInstalledState(paths) {
  if (!fs.existsSync(paths.state)) {
    throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed in ' + paths.gskills + '.', {
      fix: 'install.mjs',
    });
  }
  let st = null;
  try {
    st = readJson(paths.state, null);
  } catch (e) {
    throw new GskillsError('GSKILLS_UNEXPECTED', paths.state + ' is corrupt or unreadable.', {
      cause: e,
      fix: 'install.mjs --rollback',
    });
  }
  if (!st || typeof st !== 'object' || Array.isArray(st)) {
    throw new GskillsError('GSKILLS_UNEXPECTED', paths.state + ' is unreadable.', {
      fix: 'install.mjs --rollback',
    });
  }
  return st;
}

function deferForRollback(paths, opts, json, log) {
  const journal = inspectJournal(paths);
  if (journal !== undefined && !journalUnsettled(journal)) return false;
  if (!opts.scheduled) {
    assertNoRollback(journal);
    if (journal === undefined) throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'The install journal cannot be read. Sync stopped.', {
      side: 'none', fix: `Recover ${paths.journal} from a known good copy before syncing.`,
    });
    return false;
  }
  const message = 'Skipped scheduled sync because the install journal is unreadable or an install or rollback is unfinished. Run gskills doctor.';
  if (json) log(JSON.stringify(syncEnvelope({ command: 'sync run-scheduled', status: 'skipped_rollback', message })));
  else if (!opts.quiet) log(message);
  return true;
}

function isGitAuthFailure(err) {
  const msg = String(err?.message ?? err ?? '');
  return /authentication failed|invalid username or password|could not read username|permission denied|publickey|terminal prompts disabled|http(?:s)?\b.*\b(401|403)\b|returned error:\s*(401|403)/i.test(msg);
}

function classifyNetworkFailure(err) {
  if (isGitAuthFailure(err)) return false;
  if (err instanceof GskillsError) {
    if (err.code === 'GSKILLS_SYNC_OFFLINE') return true;
    if (err.code === 'GSKILLS_RELEASE_FETCH_FAILED' || err.code === 'GSKILLS_RELEASE_FETCH') return true;
  }
  const msg = String(err?.message ?? err ?? '');
  return /could not (reach|resolve|connect)|network|timed out|unable to access|connection refused|temporary failure|not found.*repository|could not read from remote/i.test(msg);
}

function staleOriginFix(paths, env, originInfo) {
  if (originInfo.source === 'env') return 'unset GSKILLS_ORIGIN';
  if (originInfo.source === 'cli') return homeCommand(paths, env, 'sync --origin ' + shellQuote(DEFAULT_ORIGIN));
  return homeCommand(paths, env, 'origin reset');
}

function staleOriginError(paths, env, originInfo) {
  return new GskillsError(
    'GSKILLS_ORIGIN_STALE',
    'The configured gskills origin (' + originInfo.origin + ', from ' + originInfo.source + ') points to a local path that no longer exists.',
    {
      fix: staleOriginFix(paths, env, originInfo),
      context: { origin: originInfo.origin, source: originInfo.source, default_origin: DEFAULT_ORIGIN },
    },
  );
}

export function effectiveHarnessLoads(paths, state, env = process.env) {
  const syncState = readSyncState(paths, env);
  const installedCount = Object.keys(state?.skills ?? {}).length;
  const disabledList = Array.isArray(state?.disabled_skills) ? [...state.disabled_skills].sort() : [];
  const disabledCount = disabledList.length;
  const shadowedByHarness = new Map();
  let openclawShadowProbeError = null;
  if (state?.harnesses?.openclaw) {
    try {
      const ocState = state.harnesses.openclaw.state_dir ?? openclaw.openclawStateDir(env);
      const extraDirsRaw = openclaw.readExtraDirs(env);
      const extraDirs = Array.isArray(extraDirsRaw) ? extraDirsRaw : (Array.isArray(extraDirsRaw?.dirs) ? extraDirsRaw.dirs : []);
      const agents = openclaw.hostSkills(env, ocState, { ours: paths.skills, extraDirs });
      const shadowedSet = new Set();
      for (const agent of Array.isArray(agents) ? agents : []) {
        if (!agent?.has || typeof agent.has.has !== 'function') continue;
        for (const name of Object.keys(state.skills ?? {})) {
          if (agent.has.has(name)) shadowedSet.add(name);
        }
      }
      shadowedByHarness.set('openclaw', [...shadowedSet].sort());
    } catch (e) {
      openclawShadowProbeError = e?.message ?? String(e);
      shadowedByHarness.set('openclaw', []);
    }
  }
  const loads = {};
  for (const [h, rec] of Object.entries(state?.harnesses ?? {})) {
    if (h === 'grok-bot') {
      const gbInstalled = Object.keys(rec?.installed ?? {}).length;
      const gbSkipped = Object.keys(rec?.skipped ?? {}).length;
      loads[h] = {
        installed: gbInstalled,
        available: gbInstalled,
        host_shadowed: 0,
        host_shadowed_skills: [],
        disabled: disabledCount,
        workflows_dir: rec?.workflows_dir ?? null,
        with_brain: Boolean(rec?.with_brain),
        brain_adapter: rec?.brain_adapter ?? 'none',
        skipped: gbSkipped,
      };
      continue;
    }
    const leftOut = Object.values(state?.skills ?? {}).filter((s) => Array.isArray(s?.left_out) && s.left_out.includes(h)).length;
    const shadowed = shadowedByHarness.get(h) ?? [];
    const available = Math.max(0, installedCount - leftOut - shadowed.length);
    loads[h] = {
      installed: installedCount,
      available,
      host_shadowed: h === 'openclaw' && openclawShadowProbeError ? null : shadowed.length,
      host_shadowed_skills: shadowed,
      disabled: disabledCount,
      ...(h === 'openclaw' ? {
        openclaw_index_pending: Boolean(syncState.openclaw_index_pending),
        state_dir: rec?.state_dir ?? null,
        ...(openclawShadowProbeError ? { shadow_probe_error: openclawShadowProbeError } : {}),
      } : {}),
    };
  }
  return loads;
}

export function summarizeSyncStatus(paths, env = process.env, { now = Date.now() } = {}) {
  const syncState = readSyncState(paths, env);
  const receipt = readJson(paths.receipt, null);
  const originInfo = resolveEffectiveOrigin({ env, syncConfig: syncState.config, receipt });
  const pinState = isCommitPinnedReceipt(receipt);
  const lockInfo = inspectSyncLock(paths, env);
  const sp = syncPaths(paths, env);
  const stale = isSyncStale(syncState, { now }).stale;
  const queue = Array.isArray(syncState.pending_queue) ? syncState.pending_queue : [];
  const agentItems = queue.filter((q) => !q.human_only);
  const humanItems = queue.filter((q) => q.human_only);
  const failing = stale || syncState.consecutive_failures >= 3 || syncState.last_status === 'error';
  return {
    origin: originInfo.origin,
    origin_source: originInfo.source,
    origin_local: originInfo.local,
    origin_exists: originInfo.exists,
    env_override: Boolean(env.GSKILLS_ORIGIN?.trim()),
    channel: syncState.config.channel,
    mode: syncState.config.mode,
    soak_hours: syncState.config.soak_hours,
    openclaw_index: syncState.config.openclaw_index,
    openclaw_index_pending: Boolean(syncState.openclaw_index_pending),
    pin_state: pinState,
    active_generation: activeAppGeneration(paths),
    last_verified_generation: syncState.last_verified_generation ?? null,
    rollback_hold: syncState.rollback_hold ?? null,
    last_sync_id: syncState.last_sync_id ?? null,
    last_status: syncState.last_status ?? null,
    last_checked_at: syncState.last_checked_at ?? null,
    last_synced_at: syncState.last_synced_at ?? null,
    last_success_at: syncState.last_success_at ?? null,
    consecutive_failures: syncState.consecutive_failures ?? 0,
    backoff_until: syncState.backoff_until ?? null,
    stale,
    failing,
    pending_count: queue.length,
    agent_queue_count: agentItems.length,
    human_only_count: humanItems.length,
    pending_queue: queue,
    lock: lockInfo?.exists ? {
      pid: lockInfo.holder?.pid ?? null,
      mode: lockInfo.holder?.mode ?? null,
      started_at: lockInfo.holder?.started_at ?? null,
      stale_suspect: Boolean(lockInfo.stale_suspect),
    } : null,
    schedule: syncState.schedule,
    run_log_path: sp.runLogFile,
    installed_commit: receipt?.source?.commit ?? null,
    installed_tag: receipt?.source?.tag ?? null,
    installed_kind: receipt?.source?.kind ?? null,
  };
}

// ---------------------------------------------------------------------------
// `gskills origin show | set <url> | reset`
// ---------------------------------------------------------------------------

export function originCommand(argv, { paths, env = process.env, json = false, log = (s) => process.stdout.write(s + '\n') } = {}) {
  const args = argv.filter((a) => a !== '--json');
  const sub = args[0] ?? 'show';
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    log('Usage: gskills origin <show|set <url>|reset> [--json]');
    return EXIT_OK;
  }
  const receipt = readJson(paths.receipt, null);
  const envOrigin = env.GSKILLS_ORIGIN?.trim() || null;

  if (sub === 'show') {
    if (args.length > 1) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills origin show takes no extra arguments.', { fix: homeCommand(paths, env, 'origin show') });
    }
    const syncState = readSyncState(paths, env);
    const info = resolveEffectiveOrigin({ env, syncConfig: syncState.config, receipt });
    const data = {
      origin: info.origin,
      source: info.source,
      local: info.local,
      exists: info.exists,
      default_origin: DEFAULT_ORIGIN,
      configured_origin: syncState.config.origin ?? null,
      receipt_origin: (receipt?.source?.kind === 'release' || receipt?.source?.kind === 'branch') ? (receipt.source.origin ?? null) : null,
      env_origin: envOrigin,
      env_overrides_config: Boolean(envOrigin && syncState.config.origin && envOrigin !== syncState.config.origin),
    };
    const isStale = info.local && info.exists === false;
    const msg = 'Active origin: ' + info.origin + ' (from ' + info.source + ')' +
      (isStale ? ' [missing local path]' : '') +
      (envOrigin ? '; GSKILLS_ORIGIN is set in this shell' : '');
    const fix = isStale ? staleOriginFix(paths, env, info) : null;
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'origin show',
        status: isStale ? 'stale' : 'ok',
        exit_code: EXIT_OK,
        code: isStale ? 'GSKILLS_ORIGIN_STALE' : null,
        message: msg,
        fix,
        side_effects: 'none',
        data,
      })));
      return EXIT_OK;
    }
    log(msg);
    if (data.configured_origin) log('  Persisted sync config origin: ' + data.configured_origin);
    if (data.receipt_origin) log('  Install receipt origin (immutable): ' + data.receipt_origin);
    if (data.env_origin) log('  Shell override (GSKILLS_ORIGIN): ' + data.env_origin);
    if (fix) log('  Fix: ' + fix);
    return EXIT_OK;
  }

  if (sub === 'set') {
    const target = args[1];
    if (!target || args.length !== 2 || target.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills origin set takes one origin URL or local path.', {
        fix: homeCommand(paths, env, 'origin set ' + shellQuote(DEFAULT_ORIGIN)),
      });
    }
    const validated = releaseOrigin(target, env);
    const local = isLocalOrigin(validated);
    const exists = local ? fs.existsSync(localOriginPath(validated)) : null;
    if (local && !exists) {
      throw new GskillsError('GSKILLS_ORIGIN_STALE', 'Local origin path does not exist: ' + validated + '. Nothing was changed.', {
        fix: homeCommand(paths, env, 'origin set ' + shellQuote(DEFAULT_ORIGIN)),
      });
    }
    const next = updateSyncState(paths, env, (s) => {
      s.config.origin = validated;
      return s;
    });
    const effective = resolveEffectiveOrigin({ env, syncConfig: next.config, receipt });
    const envNote = envOrigin && envOrigin !== validated
      ? ' Note: GSKILLS_ORIGIN in this shell (' + envOrigin + ') still overrides the saved origin until you run: unset GSKILLS_ORIGIN'
      : '';
    const msg = 'Saved sync origin ' + validated + ' in ' + syncPaths(paths, env).stateFile + '.' + envNote;
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'origin set',
        status: 'ok',
        exit_code: EXIT_OK,
        message: msg,
        fix: envOrigin && envOrigin !== validated ? 'unset GSKILLS_ORIGIN' : null,
        side_effects: 'applied',
        data: {
          configured_origin: validated,
          effective_origin: effective.origin,
          effective_source: effective.source,
          env_overrides: Boolean(envOrigin && envOrigin !== validated),
        },
      })));
      return EXIT_OK;
    }
    log(msg);
    return EXIT_OK;
  }

  if (sub === 'reset') {
    if (args.length > 1) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills origin reset takes no extra arguments.', { fix: homeCommand(paths, env, 'origin reset') });
    }
    const receiptOrigin = (receipt?.source?.kind === 'release' || receipt?.source?.kind === 'branch') ? (receipt.source.origin ?? null) : null;
    const receiptIsStaleLocal = Boolean(receiptOrigin && isLocalOrigin(receiptOrigin) && !fs.existsSync(localOriginPath(receiptOrigin)));
    const next = updateSyncState(paths, env, (s) => {
      // If the immutable install receipt points at a stale local path, pin DEFAULT_ORIGIN
      // in sync/state.json so the stale receipt path stops winning without mutating receipt.json.
      s.config.origin = receiptIsStaleLocal ? DEFAULT_ORIGIN : null;
      return s;
    });
    const effective = resolveEffectiveOrigin({ env, syncConfig: next.config, receipt });
    const envNote = envOrigin
      ? ' Note: GSKILLS_ORIGIN in this shell (' + envOrigin + ') still overrides it; run: unset GSKILLS_ORIGIN'
      : '';
    const msg = 'Reset sync origin' +
      (receiptIsStaleLocal ? ' to ' + DEFAULT_ORIGIN + ' (overriding stale local path in immutable install-receipt.json)' : '') +
      '. Active origin: ' + effective.origin + ' (from ' + effective.source + ').' + envNote;
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'origin reset',
        status: 'ok',
        exit_code: EXIT_OK,
        message: msg,
        fix: envOrigin ? 'unset GSKILLS_ORIGIN' : null,
        side_effects: 'applied',
        data: {
          configured_origin: next.config.origin,
          effective_origin: effective.origin,
          effective_source: effective.source,
          receipt_stale_override: receiptIsStaleLocal,
          env_overrides: Boolean(envOrigin),
        },
      })));
      return EXIT_OK;
    }
    log(msg);
    return EXIT_OK;
  }

  throw new GskillsError('GSKILLS_USAGE', 'Unknown origin subcommand "' + sub + '".', {
    fix: homeCommand(paths, env, 'origin show'),
  });
}

// ---------------------------------------------------------------------------
// Argument parsing & flag-conflict validation
// ---------------------------------------------------------------------------

function parseSyncArgs(argv, paths, env) {
  const args = argv.filter((a) => a !== '--json');
  const first = args[0];
  if (first === 'help' || first === '--help' || first === '-h') return { sub: 'help' };
  if (['status', 'config', 'apply', 'submit', 'retry', 'ack-shadow', 'schedule', 'run-scheduled', 'discover', 'adopt-discovered'].includes(first)) {
    return { sub: first, rest: args.slice(1) };
  }

  const opts = {
    sub: 'run',
    check: false,
    dryRun: false,
    verify: false,
    scheduled: false,
    quiet: false,
    noJitter: false,
    channel: null,
    adoptChannel: null,
    origin: null,
    expectCommit: null,
    expectManifest: null,
    noRuntimeUpgrade: false,
    allowRuntimeUpgradeOnMain: false,
    allowDowngrade: false,
    clearHold: false,
    noOpenclawIndex: false,
    standalone: false,
    includeShadowed: false,
    adoptDiscovered: false,
    cached: false,
    refresh: false,
    dispatch: false,
    context: false,
    page: 1,
    maxSkills: 8,
    adapter: null,
    dispatchCmd: null,
    autoApplyMerges: false,
    allowUnmeteredBudget: false,
    timeoutSec: null,
    yes: false,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) {
        throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: homeCommand(paths, env, 'sync --help') });
      }
      return args[++i];
    };
    if (a === '--check') opts.check = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--verify') opts.verify = true;
    else if (a === '--scheduled') opts.scheduled = true;
    else if (a === '--channel') {
      const ch = value();
      if (!VALID_CHANNELS.has(ch)) throw new GskillsError('GSKILLS_USAGE', '--channel takes stable or main.', { fix: homeCommand(paths, env, 'sync --channel stable') });
      opts.channel = ch;
    } else if (a === '--adopt-channel') {
      const ch = value();
      if (!VALID_CHANNELS.has(ch)) throw new GskillsError('GSKILLS_USAGE', '--adopt-channel takes stable or main.', { fix: homeCommand(paths, env, 'sync --adopt-channel stable') });
      opts.adoptChannel = ch;
      opts.channel = ch;
    } else if (a === '--origin') {
      opts.origin = value();
    } else if (a === '--expect-commit') {
      const sha = value();
      if (!SHA40.test(sha)) throw new GskillsError('GSKILLS_USAGE', '--expect-commit needs a full 40-character lowercase git commit sha.', { fix: homeCommand(paths, env, 'updates') });
      opts.expectCommit = sha;
    } else if (a === '--expect-manifest') {
      const sha = value();
      if (!SHA64.test(sha)) throw new GskillsError('GSKILLS_USAGE', '--expect-manifest needs a 64-character lowercase sha256.', { fix: homeCommand(paths, env, 'sync --help') });
      opts.expectManifest = sha;
    } else if (a === '--no-runtime-upgrade') opts.noRuntimeUpgrade = true;
    else if (a === '--allow-runtime-upgrade-on-main') opts.allowRuntimeUpgradeOnMain = true;
    else if (a === '--allow-downgrade') opts.allowDowngrade = true;
    else if (a === '--clear-hold') opts.clearHold = true;
    else if (a === '--no-openclaw-index') opts.noOpenclawIndex = true;
    else if (a === '--standalone' || a === '--no-brain') opts.standalone = true;
    else if (a === '--include-shadowed') opts.includeShadowed = true;
    else if (a === '--adopt-discovered') opts.adoptDiscovered = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--no-jitter') opts.noJitter = true;
    else if (a === '--cached') opts.cached = true;
    else if (a === '--refresh') opts.refresh = true;
    else if (a === '--dispatch') opts.dispatch = true;
    else if (a === '--context') opts.context = true;
    else if (a === '--auto-apply-merges') opts.autoApplyMerges = true;
    else if (a === '--allow-unmetered-budget') opts.allowUnmeteredBudget = true;
    else if (a === '--page') {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new GskillsError('GSKILLS_USAGE', '--page must be a positive integer.', { fix: homeCommand(paths, env, 'sync --context --page 1') });
      opts.page = n;
    } else if (a === '--max-skills') {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1 || n > 8) throw new GskillsError('GSKILLS_USAGE', '--max-skills must be an integer between 1 and 8.', { fix: homeCommand(paths, env, 'sync --context --max-skills 8') });
      opts.maxSkills = n;
    } else if (a === '--adapter') {
      opts.adapter = value();
    } else if (a === '--dispatch-cmd') {
      opts.dispatchCmd = value();
    } else if (a === '--timeout') {
      const n = Number(value());
      if (!Number.isFinite(n) || n < 5 || n > 1800) throw new GskillsError('GSKILLS_USAGE', '--timeout must be seconds between 5 and 1800.', { fix: homeCommand(paths, env, 'sync --dispatch --timeout 180') });
      opts.timeoutSec = n;
    } else if (a === '--yes' || a === '-y') opts.yes = true;
    else {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown gskills sync option ' + a + '.', { fix: homeCommand(paths, env, 'sync --help') });
    }
  }

  // Upfront flag-conflict validation (exit 2, zero side effects).
  if ((opts.check || opts.dryRun) && (opts.dispatch || opts.verify || opts.clearHold || opts.adoptDiscovered)) {
    throw new GskillsError('GSKILLS_USAGE', '--check and --dry-run cannot be combined with --dispatch, --verify, --clear-hold, or --adopt-discovered.', {
      fix: homeCommand(paths, env, 'sync --check'),
    });
  }
  if (opts.context && (opts.dispatch || opts.verify)) {
    throw new GskillsError('GSKILLS_USAGE', '--context cannot be combined with --dispatch or --verify.', {
      fix: homeCommand(paths, env, 'sync --context'),
    });
  }
  if (opts.cached && opts.refresh) {
    throw new GskillsError('GSKILLS_USAGE', '--cached and --refresh cannot both be set.', {
      fix: homeCommand(paths, env, 'sync --help'),
    });
  }
  if (opts.noRuntimeUpgrade && opts.allowRuntimeUpgradeOnMain) {
    throw new GskillsError('GSKILLS_USAGE', '--no-runtime-upgrade and --allow-runtime-upgrade-on-main cannot both be set.', {
      fix: homeCommand(paths, env, 'sync --help'),
    });
  }
  if (opts.verify) return { sub: 'verify', opts };
  if (opts.context) return { sub: 'context', opts };
  if (opts.dispatch && !opts.scheduled) return { sub: 'dispatch', opts };
  return opts;
}

const SYNC_HELP = 'Usage: gskills sync [command] [options]\n\n' +
  '  gskills sync [--check | --dry-run] [--channel stable|main] [--origin <url>]\n' +
  '               [--expect-commit <sha>] [--no-runtime-upgrade] [--allow-downgrade]\n' +
  '               [--adopt-channel stable|main] [--clear-hold] [--no-openclaw-index] [--json]\n' +
  '  gskills sync status [--json]            read-only sync state and effective harness load\n' +
  '  gskills sync config [options] [--json]  show or persist sync config in ~/.gskills/sync/state.json\n' +
  '  gskills sync submit <sync_id> --skill <name> --dir <merged_dir> [--json]\n' +
  '  gskills sync apply <sync_id> [--skill <name>] [--dry-run] [--json]\n' +
  '  gskills sync --verify [--no-openclaw-index] [--json]\n' +
  '  gskills sync retry <skill> [--json]     reset attempt counter for a queued skill\n' +
  '  gskills sync ack-shadow <skill> [--reset] [--json]\n' +
  '  gskills sync --context [--page N] [--max-skills N] [--include-shadowed] [--json]\n' +
  '  gskills sync --dispatch [--adapter auto|claude|codex|hermes|custom] [--dispatch-cmd <cmd>] [--auto-apply-merges] [--json]\n' +
  '  gskills sync discover [--json]          scan harness & configured roots for adoptable local skills\n' +
  '  gskills sync adopt-discovered [<skill>|--all] [--json]\n' +
  '  gskills sync schedule [status|install|on|remove|off|run] [--every 6h] [--backend auto|launchd|systemd|cron|print] [--json]\n' +
  '  gskills sync run-scheduled [--quiet] [--no-jitter] [--json]\n' +
  '  gskills origin show|set <url>|reset [--json]';

const SYNC_SCHEDULE_HELP = 'Usage: gskills sync schedule [command] [options]\n\n' +
  '  gskills sync schedule [status] [--json]               show current sync schedule status\n' +
  '  gskills sync schedule install|on [--every 1h|2h|4h|6h|12h|24h]\n' +
  '                                   [--backend auto|launchd|systemd|cron|openclaw|hermes|print]\n' +
  '                                   [--force] [--json]  register or update the recurring sync schedule\n' +
  '  gskills sync schedule remove|off [--force] [--json]   disable and remove the sync schedule\n' +
  '  gskills sync schedule run [--quiet] [--no-jitter] [--json]\n' +
  '                                                        execute one scheduled sync run now\n' +
  '  gskills sync schedule --backend print [--every 6h] [--json]\n' +
  '                                                        print manual scheduler snippets (read-only)';

// ---------------------------------------------------------------------------
// Subcommands: status, config, retry, ack-shadow, schedule, submit, apply, verify
// ---------------------------------------------------------------------------

function syncStatusCommand(rest, { paths, env, json, log }) {
  if (rest.length) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync status takes no extra arguments.', { fix: homeCommand(paths, env, 'sync status') });
  }
  const st = loadInstalledState(paths);
  const summary = summarizeSyncStatus(paths, env);
  const harnessLoads = effectiveHarnessLoads(paths, st, env);
  const exitCode = summary.failing ? EXIT_ERROR : EXIT_OK;
  const statusWord = summary.failing ? (summary.stale ? 'stale' : 'failing') : 'ok';
  const msg = 'gskills sync (' + summary.channel + ' @ ' + summary.origin + '): ' + statusWord +
    (summary.pending_count ? ', ' + summary.pending_count + ' queued (' + summary.agent_queue_count + ' agent, ' + summary.human_only_count + ' human-only)' : ', 0 queued') +
    (summary.rollback_hold ? ', rollback hold on ' + (summary.rollback_hold.blocked_commit ?? summary.rollback_hold.commit ?? '').slice(0, 12) : '');
  const data = { ...summary, harnesses: harnessLoads };
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync status',
      sync_id: summary.last_sync_id,
      status: statusWord,
      exit_code: exitCode,
      code: summary.failing ? 'GSKILLS_SYNC_FAILING' : null,
      message: msg,
      fix: summary.failing ? homeCommand(paths, env, 'sync') : null,
      side_effects: 'none',
      data,
    })));
    return exitCode;
  }
  log(msg);
  log('  Origin: ' + summary.origin + ' (from ' + summary.origin_source + ')');
  log('  Channel: ' + summary.channel + ', mode: ' + summary.mode + ', soak: ' + summary.soak_hours + 'h, pin: ' + summary.pin_state);
  if (summary.active_generation) log('  Active generation: ' + summary.active_generation + (summary.last_verified_generation ? ' (last verified: ' + summary.last_verified_generation + ')' : ''));
  if (summary.last_success_at) log('  Last success: ' + summary.last_success_at);
  if (summary.consecutive_failures) log('  Consecutive failures: ' + summary.consecutive_failures);
  for (const [h, load] of Object.entries(harnessLoads)) {
    log('  ' + h + ': ' + load.available + ' available / ' + load.installed + ' installed' +
      (load.host_shadowed ? ', ' + load.host_shadowed + ' host-shadowed' : '') +
      (load.disabled ? ', ' + load.disabled + ' disabled' : '') +
      (load.openclaw_index_pending ? ' (OpenClaw index refresh pending)' : ''));
  }
  return exitCode;
}

function syncConfigCommand(rest, { paths, env, json, log }) {
  if (!rest.length) {
    const syncState = readSyncState(paths, env);
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'sync config',
        status: 'ok',
        exit_code: EXIT_OK,
        message: 'Current sync configuration.',
        side_effects: 'none',
        data: { config: syncState.config },
      })));
      return EXIT_OK;
    }
    log('Sync config (' + syncPaths(paths, env).stateFile + '):');
    for (const [k, v] of Object.entries(syncState.config)) log('  ' + k + ': ' + (v === null ? '(default)' : String(v)));
    return EXIT_OK;
  }

  const patch = {};
  let trackExplicit = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => {
      if (i + 1 >= rest.length || rest[i + 1].startsWith('-')) {
        throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: homeCommand(paths, env, 'sync config') });
      }
      return rest[++i];
    };
    if (a === '--channel' || a === '--track-channel') {
      const ch = value();
      if (!VALID_CHANNELS.has(ch)) throw new GskillsError('GSKILLS_USAGE', a + ' takes stable or main.', { fix: homeCommand(paths, env, 'sync config --channel stable') });
      patch.channel = ch;
      trackExplicit = true;
    } else if (a === '--origin') {
      const validated = releaseOrigin(value(), env);
      if (isLocalOrigin(validated) && !fs.existsSync(localOriginPath(validated))) {
        throw new GskillsError('GSKILLS_ORIGIN_STALE', 'Local origin path does not exist: ' + validated + '.', { fix: homeCommand(paths, env, 'origin reset') });
      }
      patch.origin = validated;
    } else if (a === '--mode') {
      const m = value();
      if (!VALID_MODES.has(m)) throw new GskillsError('GSKILLS_USAGE', '--mode takes deterministic, staged-dispatch, auto-dispatch, or check-only.', { fix: homeCommand(paths, env, 'sync config --mode deterministic') });
      patch.mode = m;
    } else if (a === '--openclaw-index') {
      const m = value();
      if (!VALID_OC_INDEX.has(m)) throw new GskillsError('GSKILLS_USAGE', '--openclaw-index takes auto or skip.', { fix: homeCommand(paths, env, 'sync config --openclaw-index auto') });
      patch.openclaw_index = m;
    } else if (a === '--soak-hours') {
      const n = Number(value());
      if (!Number.isFinite(n) || n < 0 || n > 720) throw new GskillsError('GSKILLS_USAGE', '--soak-hours must be a number between 0 and 720.', { fix: homeCommand(paths, env, 'sync config --soak-hours 24') });
      patch.soak_hours = n;
    } else if (a === '--daily-cap-attempts') {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 0 || n > 100) throw new GskillsError('GSKILLS_USAGE', '--daily-cap-attempts must be an integer between 0 and 100.', { fix: homeCommand(paths, env, 'sync config --daily-cap-attempts 3') });
      patch.daily_cap_attempts = n;
    } else if (a === '--daily-cap-usd') {
      const n = Number(value());
      if (!Number.isFinite(n) || n < 0 || n > 1000) throw new GskillsError('GSKILLS_USAGE', '--daily-cap-usd must be a non-negative number.', { fix: homeCommand(paths, env, 'sync config --daily-cap-usd 1.5') });
      patch.daily_cap_usd = n;
    } else if (a === '--dispatch-cmd') {
      patch.dispatch_cmd = value();
    } else if (a === '--clear-dispatch-cmd') {
      patch.dispatch_cmd = null;
    } else if (a === '--adapter') {
      patch.adapter = value();
    } else if (a === '--interval-hours') {
      patch.interval_hours = parseIntervalHours(value());
    } else if (a === '--discovery-roots') {
      const raw = value();
      patch.discovery_roots = raw.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--clear-discovery-roots') {
      patch.discovery_roots = [];
    } else if (a === '--auto-adopt-discovered') {
      const v = value().toLowerCase();
      if (v !== 'true' && v !== 'false') throw new GskillsError('GSKILLS_USAGE', '--auto-adopt-discovered takes true or false.', { fix: homeCommand(paths, env, 'sync config --auto-adopt-discovered false') });
      patch.auto_adopt_discovered = v === 'true';
    } else {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown sync config option ' + a + '.', { fix: homeCommand(paths, env, 'sync config') });
    }
  }

  const next = updateSyncState(paths, env, (s) => {
    Object.assign(s.config, patch);
    if (trackExplicit) s.config.track_channel_explicit = true;
    return s;
  });
  const msg = 'Updated sync config in ' + syncPaths(paths, env).stateFile + '.';
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync config',
      status: 'ok',
      exit_code: EXIT_OK,
      message: msg,
      side_effects: 'applied',
      data: { config: next.config },
    })));
    return EXIT_OK;
  }
  log(msg);
  return EXIT_OK;
}

function syncRetryCommand(rest, { paths, env, json, log }) {
  const skill = rest[0];
  if (!skill || rest.length !== 1 || !validSkillName(skill)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync retry takes one skill name.', { fix: homeCommand(paths, env, 'sync retry <skill>') });
  }
  const lock = acquireSyncLock(paths, env, { mode: 'retry', homeCmd: (sub) => homeCommand(paths, env, sub) });
  let updated = 0;
  let next;
  try {
    next = updateSyncState(paths, env, (s) => {
      for (const item of s.pending_queue) {
        if (item.skill !== skill) continue;
        item.attempts = 0;
        if (item.kind === 'max_attempts_exceeded') {
          item.kind = item.original_kind ?? 'merge_clash';
          item.human_only = HUMAN_ONLY_KINDS.has(item.kind);
        } else if (item.approval_stalled) {
          delete item.approval_stalled;
          item.human_only = HUMAN_ONLY_KINDS.has(item.kind);
        }
        updated++;
      }
      return s;
    });
  } finally {
    lock.release();
  }
  const msg = updated
    ? 'Reset retry attempts for ' + skill + ' (' + updated + ' queued item' + (updated === 1 ? '' : 's') + ').'
    : 'No queued sync items found for ' + skill + '.';
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync retry',
      status: 'ok',
      exit_code: EXIT_OK,
      message: msg,
      side_effects: updated ? 'applied' : 'none',
      data: { skill, updated, pending_count: next.pending_queue.length },
    })));
    return EXIT_OK;
  }
  log(msg);
  return EXIT_OK;
}

function syncAckShadowCommand(rest, { paths, env, json, log }) {
  const reset = rest.includes('--reset');
  const positional = rest.filter((a) => a !== '--reset');
  const skill = positional[0];
  if (!skill || positional.length !== 1 || !validSkillName(skill)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync ack-shadow takes one skill name and optional --reset.', {
      fix: homeCommand(paths, env, 'sync ack-shadow <skill>'),
    });
  }
  const lock = acquireSyncLock(paths, env, { mode: 'ack-shadow', homeCmd: (sub) => homeCommand(paths, env, sub) });
  let next;
  try {
    next = updateSyncState(paths, env, (s) => {
      if (reset) {
        delete s.acknowledged_shadows[skill];
      } else {
        const queued = s.pending_queue.find((q) => q.skill === skill && q.kind === 'shadow_drift');
        let digest = queued?.theirs_sha256 ?? null;
        if (!digest) {
          const appSkillDir = path.join(paths.app, 'skills', skill);
          if (fs.existsSync(path.join(appSkillDir, 'SKILL.md'))) {
            digest = gskillsTreeDigest(appSkillDir);
          } else {
            const st = (() => { try { return readJson(paths.state, null); } catch { return null; } })();
            digest = st?.skills?.[skill]?.base ?? null;
          }
        }
        if (!digest) {
          throw new GskillsError('GSKILLS_USAGE', 'Cannot acknowledge shadow for "' + skill + '" because no queued shadow_drift entry or installed upstream digest exists.', {
            fix: homeCommand(paths, env, 'sync status'),
          });
        }
        s.acknowledged_shadows[skill] = digest;
        s.pending_queue = s.pending_queue.filter((q) => !(q.skill === skill && q.kind === 'shadow_drift'));
      }
      return s;
    });
    if (!next.pending_queue.length) {
      try { clearKinds(paths.gskills, ['sync']); } catch {}
    }
  } finally {
    lock.release();
  }
  const msg = reset
    ? 'Cleared shadow acknowledgement for ' + skill + '.'
    : 'Acknowledged host-shadowed skill ' + skill + '.';
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync ack-shadow',
      status: 'ok',
      exit_code: EXIT_OK,
      message: msg,
      side_effects: 'applied',
      data: { skill, reset, acknowledged_shadows: next.acknowledged_shadows },
    })));
    return EXIT_OK;
  }
  log(msg);
  return EXIT_OK;
}

async function syncScheduleCommand(rest, { paths, appDir, env, json, log }) {
  if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') {
    log(SYNC_SCHEDULE_HELP);
    return EXIT_OK;
  }
  const first = rest[0];
  let sub = 'status';
  let flagArgs = rest;
  if (first && !first.startsWith('-')) {
    sub = first;
    flagArgs = rest.slice(1);
  }
  let everyRaw = null;
  let backend = 'auto';
  let force = false;
  for (let i = 0; i < flagArgs.length; i++) {
    const a = flagArgs[i];
    const value = () => {
      if (i + 1 >= flagArgs.length || flagArgs[i + 1].startsWith('-')) {
        throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: homeCommand(paths, env, 'sync schedule status') });
      }
      return flagArgs[++i];
    };
    if (a === '--every') everyRaw = value();
    else if (a === '--backend') {
      backend = value();
      if (!VALID_BACKENDS.has(backend)) {
        throw new GskillsError('GSKILLS_USAGE', 'Unknown schedule backend "' + backend + '". Use auto, launchd, systemd, cron, openclaw, hermes, or print.', {
          fix: homeCommand(paths, env, 'sync schedule --backend print'),
        });
      }
    } else if (a === '--force') force = true;
    else if (a === '--quiet' || a === '--no-jitter') { /* forwarded to run */ }
    else {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown sync schedule option ' + a + '.', { fix: homeCommand(paths, env, 'sync schedule --help') });
    }
  }

  // Strictly read-only snippet output when --backend print is passed.
  if (backend === 'print') {
    const syncState = readSyncState(paths, env);
    const intervalHours = everyRaw ? parseIntervalHours(everyRaw) : (syncState.config?.interval_hours ?? 6);
    const snippet = renderScheduleSnippet(paths, env, { intervalHours, backend: 'print' });
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'sync schedule print',
        status: 'ok',
        exit_code: EXIT_OK,
        message: 'Manual sync schedule snippets (read-only; nothing was registered).',
        side_effects: 'none',
        data: snippet,
      })));
      return EXIT_OK;
    }
    log('Manual gskills sync schedule setup (every ' + intervalHours + 'h, tag ' + snippet.tag + '; nothing was registered):');
    log('  Launcher: ' + snippet.launcher);
    log('  cron:\n    ' + snippet.cron.line);
    log('  launchd (' + snippet.launchd.plist_path + '):\n    ' + snippet.launchd.enable_command);
    log('  systemd (' + snippet.systemd.timer_path + '):\n    ' + snippet.systemd.enable_command);
    log('  cron-doctor job:\n    ' + JSON.stringify(snippet.cron_doctor_job));
    return EXIT_OK;
  }

  if (sub === 'status') {
    const st = scheduleStatus(paths, env);
    const msg = st.enabled
      ? 'Sync schedule is enabled (' + st.backend + ', every ' + st.interval_hours + 'h; active=' + String(st.active) + (st.stale ? ', STALE' : '') + ').'
      : 'Sync schedule is ' + (st.backend === 'session-fallback' ? 'using session-start fallback (no OS scheduler active).' : 'not enabled.');
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'sync schedule status',
        status: st.stale ? 'stale' : 'ok',
        exit_code: EXIT_OK,
        message: msg,
        side_effects: 'none',
        data: st,
      })));
      return EXIT_OK;
    }
    log(msg);
    log('  Launcher: ' + st.launcher + ' (' + st.launcher_kind + ')');
    log('  Run log:  ' + st.run_log_path);
    log('  cron-doctor jobs.json entry: ' + JSON.stringify(st.cron_doctor_job));
    if (st.remove_command) log('  Raw remove: ' + st.remove_command);
    return EXIT_OK;
  }

  if (sub === 'install' || sub === 'on') {
    const st = loadInstalledState(paths);
    const syncState = readSyncState(paths, env);
    const intervalHours = everyRaw ? parseIntervalHours(everyRaw) : (syncState.config?.interval_hours ?? 6);
    const lock = acquireSyncLock(paths, env, { mode: 'schedule', homeCmd: (s) => homeCommand(paths, env, s) });
    try {
      const res = installSchedule(paths, env, {
        intervalHours,
        backend,
        force,
        harnesses: Object.keys(st.harnesses ?? {}),
      });
      const msg = res.degraded
        ? 'OS scheduler unavailable (' + res.reason + '); recorded ' + res.backend + ' fallback.'
        : 'Scheduled automatic gskills sync every ' + intervalHours + 'h via ' + res.backend + ' (id ' + (res.schedule?.tag ?? '') + ').';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync schedule install',
          status: res.degraded ? 'degraded' : 'scheduled',
          exit_code: EXIT_OK,
          message: msg,
          fix: res.degraded ? homeCommand(paths, env, 'sync schedule --backend print') : homeCommand(paths, env, 'sync schedule off'),
          side_effects: 'applied',
          data: { ...res, cron_doctor_job: cronDoctorJobEntry(paths, env, intervalHours) },
        })));
        return EXIT_OK;
      }
      log(msg);
      if (res.degraded) log('  Manual setup: ' + homeCommand(paths, env, 'sync schedule --backend print'));
      else log('  Disable anytime: ' + homeCommand(paths, env, 'sync schedule off'));
      return EXIT_OK;
    } finally {
      lock.release();
    }
  }

  if (sub === 'remove' || sub === 'off') {
    const lock = acquireSyncLock(paths, env, { mode: 'schedule-remove', homeCmd: (s) => homeCommand(paths, env, s) });
    try {
      const res = removeSchedule(paths, null, env, { force });
      const msg = res.ok
        ? 'Removed automatic gskills sync schedule' + (res.removed_backend ? ' (' + res.removed_backend + ')' : '') + '.'
        : 'Forced schedule removal with warnings (' + res.errors.map((e) => e.backend + ': ' + e.reason).join('; ') + ').';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync schedule remove',
          status: res.ok ? 'removed' : 'partial',
          exit_code: EXIT_OK,
          message: msg,
          side_effects: 'applied',
          data: res,
        })));
        return EXIT_OK;
      }
      log(msg);
      for (const e of res.errors ?? []) {
        if (e.raw_remove) log('  Manual remove (' + e.backend + '): ' + e.raw_remove);
      }
      return EXIT_OK;
    } finally {
      lock.release();
    }
  }

  if (sub === 'run') {
    return await syncRunScheduledCommand(flagArgs, { paths, appDir, env, json, log });
  }

  throw new GskillsError(
    'GSKILLS_USAGE',
    'Unknown sync schedule subcommand "' + sub + '". Use status, install, on, remove, off, or run.',
    { fix: homeCommand(paths, env, 'sync schedule --help') },
  );
}

function syncContextCommand(opts, { paths, appDir, env, json, log }) {
  // Strictly read-only: zero writes under ~/.gskills.
  loadInstalledState(paths);
  const packet = buildSyncContextPacket(paths, env, {
    appDir,
    page: opts.page,
    maxSkills: opts.maxSkills,
    includeShadowed: opts.includeShadowed,
  });
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync --context',
      sync_id: packet.sync_id,
      status: packet.total_items > 0 ? 'queued' : 'clean',
      exit_code: EXIT_OK,
      message: 'Sync context packet (' + packet.total_items + ' items, page ' + packet.page + '/' + packet.total_pages + ', ' + packet.bytes + ' bytes).',
      side_effects: 'none',
      data: packet,
    })));
    return EXIT_OK;
  }
  log(packet.markdown);
  return EXIT_OK;
}

async function syncDispatchCommand(opts, { paths, appDir, env, json, log, existingLockToken = null, scheduled = false }) {
  const persistedAdapter = readSyncState(paths, env).config?.adapter;
  const res = await runStage2Dispatch(paths, env, {
    appDir,
    adapter: opts.adapter || persistedAdapter || 'auto',
    dispatchCmd: opts.dispatchCmd ?? null,
    autoApplyMerges: Boolean(opts.autoApplyMerges),
    timeoutMs: opts.timeoutSec ? opts.timeoutSec * 1000 : undefined,
    maxSkills: opts.maxSkills ?? 8,
    allowUnmeteredBudget: Boolean(opts.allowUnmeteredBudget),
    scheduled,
    existingLockToken,
    applyFn: async (sid, skillsList, lockToken) => {
      let lastCode = EXIT_OK;
      for (const sk of skillsList) {
        const applyArgs = [sid, '--skill', sk, ...(opts.noOpenclawIndex ? ['--no-openclaw-index'] : [])];
        lastCode = await syncApplyCommand(applyArgs, {
          paths,
          appDir,
          env,
          json: false,
          log: () => {},
          existingLockToken: lockToken,
        });
        if (lastCode !== EXIT_OK) break;
      }
      return lastCode;
    },
  });
  const liveSync = readSyncState(paths, env);
  const remainingAgent = (liveSync.pending_queue ?? []).filter((q) => !q.human_only).length;
  const remainingHuman = (liveSync.pending_queue ?? []).filter((q) => q.human_only).length;
  if (!liveSync.pending_queue?.length) {
    try { clearKinds(paths.gskills, ['sync']); } catch {}
  }
  const exitCode = !res.ok
    ? (res.code === 'GSKILLS_SYNC_DISPATCH_APPROVAL_STALL' ? EXIT_HUMAN_ONLY : EXIT_ERROR)
    : remainingAgent > 0
      ? EXIT_AGENT_QUEUE
      : remainingHuman > 0
        ? EXIT_HUMAN_ONLY
        : EXIT_OK;
  const appliedCount = Array.isArray(res.auto_applied)
    ? res.auto_applied.reduce((n, g) => n + (g.exit_code === EXIT_OK ? (g.skills?.length ?? 0) : 0), 0)
    : 0;
  const msg = res.dispatched
    ? 'Stage-2 dispatch (' + (res.adapter ?? 'adapter') + '): ' + (res.staged?.length ?? 0) + ' staged, ' + appliedCount + ' applied, ' + (res.failed?.length ?? 0) + ' failed.'
    : 'Stage-2 dispatch skipped: ' + (res.skipped_reason ?? res.status ?? 'nothing eligible') + '.';
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync --dispatch',
      sync_id: liveSync.last_sync_id,
      status: res.status ?? (res.ok ? 'ok' : 'error'),
      exit_code: exitCode,
      code: res.code ?? null,
      message: msg,
      fix: remainingAgent || remainingHuman ? homeCommand(paths, env, 'sync --context') : null,
      side_effects: res.dispatched ? 'applied' : 'none',
      data: res,
    })));
    return exitCode;
  }
  log(msg);
  return exitCode;
}

function syncDiscoverCommand(rest, { paths, env, json, log }) {
  if (rest.length) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync discover takes no positional arguments.', {
      fix: homeCommand(paths, env, 'sync discover'),
    });
  }
  const st = loadInstalledState(paths);
  const syncState = readSyncState(paths, env);
  const found = discoverSkillCandidates(paths, st, env, syncState.config);
  const rootsScanned = Array.isArray(found.roots) ? found.roots.length : 0;
  const msg = found.candidates.length
    ? 'Discovered ' + found.candidates.length + ' local skill candidate' + (found.candidates.length === 1 ? '' : 's') + ' across ' + rootsScanned + ' root' + (rootsScanned === 1 ? '' : 's') + '.'
    : 'No unindexed or malformed local skill candidates found across ' + rootsScanned + ' scanned root' + (rootsScanned === 1 ? '' : 's') + '.';
  if (json) {
    log(JSON.stringify(syncEnvelope({
      command: 'sync discover',
      status: 'ok',
      exit_code: EXIT_OK,
      message: msg,
      fix: found.candidates.length ? homeCommand(paths, env, 'sync adopt-discovered --all') : null,
      side_effects: 'none',
      data: found,
    })));
    return EXIT_OK;
  }
  log(msg);
  for (const c of found.candidates) {
    const notes = c.normalization_notes ?? c.notes ?? [];
    log('  [' + c.kind + '] ' + c.skill + ' <- ' + c.source_path + (notes.length ? ' (' + notes.join('; ') + ')' : ''));
  }
  if (found.candidates.length) {
    log('Adopt locally (real depth-1 <slug>/SKILL.md, never pushed): ' + homeCommand(paths, env, 'sync adopt-discovered <skill>'));
  }
  return EXIT_OK;
}

function syncAdoptDiscoveredCommand(rest, { paths, env, json, log }) {
  const adoptAll = rest.includes('--all');
  const positional = rest.filter((a) => a !== '--all');
  if (!adoptAll && positional.length !== 1) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync adopt-discovered takes one skill name or --all.', {
      fix: homeCommand(paths, env, 'sync adopt-discovered <skill>'),
    });
  }
  if (positional[0] && !validSkillName(positional[0])) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid skill name: ' + positional[0] + '.', {
      fix: homeCommand(paths, env, 'sync discover'),
    });
  }
  const st = loadInstalledState(paths);
  const lock = acquireSyncLock(paths, env, { mode: 'adopt-discovered', homeCmd: (s) => homeCommand(paths, env, s) });
  try {
    const syncState = readSyncState(paths, env);
    const found = discoverSkillCandidates(paths, st, env, syncState.config);
    const targets = adoptAll
      ? found.candidates.filter((c) => !c.staging)
      : found.candidates.filter((c) => c.skill === positional[0]);
    if (!targets.length) {
      throw new GskillsError('GSKILLS_USAGE', 'No discovered skill candidate matched ' + (adoptAll ? '--all' : positional[0]) + '.', {
        fix: homeCommand(paths, env, 'sync discover'),
      });
    }
    const adopted = [];
    const blocked = [];
    const failed = [];
    for (const cand of targets) {
      const staged = stageNormalizedCandidate(cand);
      if (!staged.ok) {
        if (staged.safety_blocked) blocked.push({ skill: cand.skill, findings: staged.findings ?? [], reason: staged.reason });
        else failed.push({ skill: cand.skill, reason: staged.reason });
        continue;
      }
      try {
        const res = mine.addLocalOnlySkill(paths, env, { sourcePath: staged.stageDir, as: cand.skill });
        adopted.push({
          skill: cand.skill,
          source_path: cand.source_path,
          kind: cand.kind,
          commit: res?.commit ?? null,
          written_dirs: res?.written_dirs ?? {},
          normalized: Boolean(staged.normalized?.changed),
        });
      } catch (e) {
        failed.push({ skill: cand.skill, code: e?.code ?? null, reason: e?.message ?? String(e) });
      } finally {
        rmForce(staged.tmpRoot);
      }
    }
    const adoptedNames = new Set(adopted.map((a) => a.skill));
    if (adoptedNames.size) {
      updateSyncState(paths, env, (s) => {
        s.pending_queue = s.pending_queue.filter((q) => !(String(q.kind).startsWith('discovery_') && adoptedNames.has(q.skill)));
        return s;
      });
    }
    const exitCode = blocked.length && !adopted.length ? EXIT_HUMAN_ONLY : (failed.length && !adopted.length ? EXIT_ERROR : EXIT_OK);
    const msg = 'Adopted ' + adopted.length + ' local-only skill' + (adopted.length === 1 ? '' : 's') +
      (blocked.length ? ', ' + blocked.length + ' safety-blocked' : '') +
      (failed.length ? ', ' + failed.length + ' failed' : '') + '.';
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'sync adopt-discovered',
        status: exitCode === EXIT_OK ? 'adopted' : exitCode === EXIT_HUMAN_ONLY ? 'safety_blocked' : 'error',
        exit_code: exitCode,
        code: blocked.length && !adopted.length ? 'GSKILLS_MINE_SAFETY_BLOCKED' : null,
        message: msg,
        side_effects: adopted.length ? 'applied' : 'none',
        data: { adopted, blocked, failed },
      })));
      return exitCode;
    }
    log(msg);
    for (const a of adopted) log('  [adopted] ' + a.skill + ' <- ' + a.source_path);
    for (const b of blocked) log('  [safety_blocked] ' + b.skill + ': ' + b.reason);
    for (const f of failed) log('  [failed] ' + f.skill + ': ' + f.reason);
    return exitCode;
  } finally {
    lock.release();
  }
}

async function syncRunScheduledCommand(restOrOpts, { paths, appDir, env, json, log }) {
  let opts;
  if (Array.isArray(restOrOpts)) {
    opts = parseSyncArgs(['--scheduled', ...restOrOpts], paths, env);
    if (opts.sub === 'run-scheduled-opts') opts = opts.opts;
  } else {
    opts = { ...restOrOpts, scheduled: true };
  }
  const now = Date.now();
  const sp = syncPaths(paths, env);
  const syncId = newSyncId();

  // Kill switches: exit 0 cleanly with zero network/disk mutations.
  if (
    String(env.GSKILLS_UPDATE_CHECK ?? '').toLowerCase() === 'off' ||
    String(env.GSKILLS_AUTO_UPDATE ?? '').toLowerCase() === 'off' ||
    fs.existsSync(sp.disabledFile)
  ) {
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'sync run-scheduled',
        sync_id: syncId,
        status: 'disabled',
        exit_code: EXIT_OK,
        message: 'Automatic gskills sync is disabled.',
        side_effects: 'none',
      })));
    }
    return EXIT_OK;
  }

  if (deferForRollback(paths, opts, json, log)) return EXIT_OK;
  // Deterministic jitter (up to 180s in production, configurable to 0 in tests via GSKILLS_SYNC_JITTER_MAX_MS).
  if (!opts.noJitter) {
    const maxJitterMs = env.GSKILLS_SYNC_JITTER_MAX_MS !== undefined
      ? Math.max(0, Number(env.GSKILLS_SYNC_JITTER_MAX_MS) || 0)
      : 180_000;
    if (maxJitterMs > 0) {
      const waitMs = Math.floor(Math.random() * maxJitterMs);
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  // Honor scheduled failure backoff without hammering remote origin.
  const currentSync = readSyncState(paths, env);
  if (currentSync.backoff_until) {
    const backoffMs = Date.parse(currentSync.backoff_until);
    if (Number.isFinite(backoffMs) && backoffMs > now) {
      const staleInfo = isSyncStale(currentSync, { now });
      const stale = Boolean(staleInfo?.stale);
      const backoffExit = stale ? EXIT_OFFLINE : EXIT_OK;
      startRunLog(paths, env, syncId, now);
      finishRunLog(paths, env, syncId, {
        ok: !stale,
        summary: 'skipped_backoff',
        errors: stale ? 1 : 0,
        code: 'GSKILLS_SYNC_OFFLINE',
        exit_code: backoffExit,
        status: 'skipped_backoff',
        now,
      });
      const msg = 'Scheduled sync skipped until backoff expires (' + currentSync.backoff_until + ').';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync run-scheduled',
          sync_id: syncId,
          status: 'skipped_backoff',
          exit_code: stale ? EXIT_OFFLINE : EXIT_OK,
          code: 'GSKILLS_SYNC_OFFLINE',
          message: msg,
          side_effects: 'none',
          data: { backoff_until: currentSync.backoff_until, stale },
        })));
      } else if (!opts.quiet) {
        log(msg);
      }
      return stale ? EXIT_OFFLINE : EXIT_OK;
    }
  }

  // Run Stage-1 sync; catch GSKILLS_SYNC_LOCK_BUSY and log skipped_lock as ok: true (exit 0)
  // without advancing last_success_at (Round-2 Fix #6).
  let stage1Exit;
  try {
    stage1Exit = await runStage1Sync(opts, { paths, appDir, env, json, log });
  } catch (err) {
    if (err instanceof GskillsError && err.code === 'GSKILLS_SYNC_LOCK_BUSY') {
      startRunLog(paths, env, syncId, now);
      finishRunLog(paths, env, syncId, {
        ok: true,
        summary: 'skipped_lock',
        errors: 0,
        code: 'GSKILLS_SYNC_LOCK_BUSY',
        exit_code: EXIT_OK,
        status: 'skipped_lock',
        now,
      });
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync run-scheduled',
          sync_id: syncId,
          status: 'skipped_lock',
          exit_code: EXIT_OK,
          code: 'GSKILLS_SYNC_LOCK_BUSY',
          message: 'Another gskills sync holds the lock; skipped scheduled tick.',
          side_effects: 'none',
        })));
      } else if (!opts.quiet) {
        log('Another gskills sync holds the lock; skipped scheduled tick.');
      }
      return EXIT_OK;
    }
    throw err;
  }

  // Optional Stage-2 bounded dispatch on scheduled runs when agent-resolvable merges exist
  // and mode is staged-dispatch or auto-dispatch (never runs on deterministic or check-only).
  const postSync = readSyncState(paths, env);
  const mode = postSync.config?.mode ?? 'staged-dispatch';
  if (stage1Exit === EXIT_AGENT_QUEUE && (mode === 'staged-dispatch' || mode === 'auto-dispatch')) {
    try {
      await syncDispatchCommand(
        {
          ...opts,
          adapter: opts.adapter || postSync.config?.adapter || 'auto',
          autoApplyMerges: mode === 'auto-dispatch',
        },
        { paths, appDir, env, json: false, log: () => {}, scheduled: true },
      );
    } catch {
      // Stage-2 failures never undo Stage-1 or break scheduled exit semantics.
    }
    // Recompute exit code from updated queue so auto-applied or escalated merges reflect final state.
    const afterQueue = readSyncState(paths, env).pending_queue ?? [];
    if (!afterQueue.length) return EXIT_OK;
    if (afterQueue.some((q) => !q.human_only)) return EXIT_AGENT_QUEUE;
    return EXIT_HUMAN_ONLY;
  }
  return stage1Exit;
}

// ---------------------------------------------------------------------------
// Staged candidate submit & deterministic apply (`sync submit`, `sync apply`)
// ---------------------------------------------------------------------------

function syncSubmitCommand(rest, { paths, env, json, log }) {
  let syncId = null;
  let skill = null;
  let dir = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--skill' && rest[i + 1]) skill = rest[++i];
    else if (a === '--dir' && rest[i + 1]) dir = path.resolve(rest[++i]);
    else if (!a.startsWith('-') && !syncId) syncId = a;
    else throw new GskillsError('GSKILLS_USAGE', 'Unknown sync submit argument ' + a + '.', { fix: homeCommand(paths, env, 'sync submit <sync_id> --skill <name> --dir <merged_dir>') });
  }
  if (!syncId || !skill || !dir || !validSkillName(skill) || !isValidSyncId(syncId)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync submit requires a valid <sync_id>, --skill <name>, and --dir <merged_dir>.', {
      fix: homeCommand(paths, env, 'sync submit <sync_id> --skill <name> --dir <merged_dir>'),
    });
  }
  const dirLst = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirLst || dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
    throw new GskillsError('GSKILLS_USAGE', 'Candidate directory ' + dir + ' must be a regular directory, not a symlink.', {
      fix: homeCommand(paths, env, 'sync submit ' + syncId + ' --skill ' + skill + ' --dir <merged_dir>'),
    });
  }
  const sp = syncPaths(paths, env);
  const syncLock = acquireSyncLock(paths, env, { mode: 'submit', homeCmd: (sub) => homeCommand(paths, env, sub) });
  try {
    const evidencePath = path.join(sp.evidenceDir, syncId, skill, 'evidence.json');
    const evidence = readJson(evidencePath, null);
    if (!evidence) {
      throw new GskillsError('GSKILLS_USAGE', 'No immutable sync evidence found for ' + syncId + '/' + skill + '.', {
        fix: homeCommand(paths, env, 'sync status'),
      });
    }
    const stageParent = path.join(sp.stagedDir, syncId);
    const stageDir = path.join(stageParent, skill);
    const tmpStage = path.join(stageParent, '.' + skill + '.stage-' + process.pid + '-' + randomBytes(4).toString('hex'));
    const prevStage = path.join(stageParent, '.' + skill + '.prev-' + process.pid + '-' + randomBytes(4).toString('hex'));
    fs.mkdirSync(stageParent, { recursive: true, mode: 0o700 });
    let meta;
    try {
      // Copy first into a private immutable temp dir and validate that snapshot
      // so concurrent edits to `dir` cannot mutate files between check and stage.
      copyDir(dir, tmpStage);
      const liveDir = path.join(paths.skills, skill);
      const validation = validateMergedCandidate({
        liveDir,
        mergedDir: tmpStage,
        expectedYoursTreeDigest: evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null,
        expectedYoursModeDigest: evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null,
      });
      if (!validation.ok) {
        const valMsg = validation.error ?? validation.message ?? (validation.problems?.join('; ') || 'candidate validation failed');
        if (validation.code === 'GSKILLS_SYNC_APPLY_STALE') {
          throw new GskillsError('GSKILLS_SYNC_APPLY_STALE', valMsg, { fix: homeCommand(paths, env, 'sync') });
        }
        if (validation.code === 'GSKILLS_MINE_SAFETY_BLOCKED') {
          const msg = 'Candidate for ' + skill + ' blocked by Layer-1 safety-diff: ' + valMsg;
          if (json) {
            log(JSON.stringify(syncEnvelope({
              command: 'sync submit',
              sync_id: syncId,
              status: 'safety_blocked',
              exit_code: EXIT_HUMAN_ONLY,
              code: 'GSKILLS_MINE_SAFETY_BLOCKED',
              message: msg,
              fix: homeCommand(paths, env, 'sync status'),
              side_effects: 'none',
              data: { skill, validation },
            })));
            return EXIT_HUMAN_ONLY;
          }
          log(msg);
          return EXIT_HUMAN_ONLY;
        }
        throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', valMsg, { fix: homeCommand(paths, env, 'sync status') });
      }
      const hadPrev = Boolean(fs.lstatSync(stageDir, { throwIfNoEntry: false }));
      if (hadPrev) fs.renameSync(stageDir, prevStage);
      try {
        fs.renameSync(tmpStage, stageDir);
      } catch (swapErr) {
        if (hadPrev && fs.existsSync(prevStage) && !fs.existsSync(stageDir)) {
          try { fs.renameSync(prevStage, stageDir); } catch {}
        }
        throw swapErr;
      }
      rmForce(prevStage);
      meta = {
        schema_version: 1,
        sync_id: syncId,
        skill,
        staged_at: new Date().toISOString(),
        merged_tree_digest: validation.merged_tree_digest,
        merged_mode_digest: validation.merged_mode_digest,
        yours_tree_digest: evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null,
        yours_mode_digest: evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null,
        theirs_tree_digest: evidence.theirs_sha256 ?? evidence.theirs_tree_digest ?? null,
        theirs_mode_digest: evidence.theirs_mode_sha256 ?? evidence.theirs_mode_digest ?? null,
      };
      writeJson(path.join(stageParent, skill + '.meta.json'), meta, 0o600);
      updateSyncState(paths, env, (s) => {
        for (const q of s.pending_queue ?? []) {
          if (q.skill === skill && q.sync_id === syncId) {
            q.status = 'staged';
            q.staged_at = meta.staged_at;
          }
        }
        return s;
      });
    } finally {
      rmForce(tmpStage);
    }
    const msg = 'Staged verified candidate for ' + skill + ' (' + syncId + '). Apply with: ' + homeCommand(paths, env, 'sync apply ' + syncId + ' --skill ' + skill);
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: 'sync submit',
        sync_id: syncId,
        status: 'staged',
        exit_code: EXIT_OK,
        message: msg,
        fix: homeCommand(paths, env, 'sync apply ' + syncId + ' --skill ' + skill),
        side_effects: 'applied',
        data: meta,
      })));
      return EXIT_OK;
    }
    log(msg);
    return EXIT_OK;
  } finally {
    syncLock.release();
  }
}

function secondarySkillCopies(paths, state, skill) {
  const out = [];
  const leftOut = state?.skills?.[skill]?.left_out ?? [];
  if (state?.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only && !leftOut.includes('claude-code')) {
    const root = claude.pluginSkills(paths);
    if (fs.existsSync(root)) out.push({ key: 'claude-code', label: 'Claude Code plugin copy', dir: path.join(root, skill) });
  }
  const ocWs = usesLocalResolver(state) && !state?.harnesses?.openclaw?.resolver_only ? state?.harnesses?.openclaw?.standalone_workspace : null;
  if (ocWs && !leftOut.includes('openclaw')) {
    const root = path.join(ocWs, 'skills');
    if (fs.existsSync(root)) out.push({ key: 'openclaw', label: 'OpenClaw workspace copy', dir: path.join(root, skill) });
  }
  return out;
}

function checkSecondaryCopiesNotDrifted(paths, state, skill, evidence) {
  const expectedTree = evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null;
  const expectedMode = evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null;
  for (const { label, dir } of secondarySkillCopies(paths, state, skill)) {
    const lst = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!lst) continue;
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new GskillsError('GSKILLS_SYNC_APPLY_STALE', label + ' at ' + dir + ' is not a regular skill folder; refusing to overwrite it.', {
        fix: 'Inspect ' + dir + ', then re-run gskills sync.',
      });
    }
    const copyTree = gskillsTreeDigest(dir);
    const copyMode = folderDigest(dir);
    if ((expectedTree && copyTree !== expectedTree) || (expectedMode && copyMode !== expectedMode)) {
      throw new GskillsError(
        'GSKILLS_SYNC_APPLY_STALE',
        label + ' for ' + skill + ' at ' + dir + ' differs from the version prepared during sync; refusing to overwrite unchecked local edits.',
        { fix: 'Reconcile or save edits in ' + dir + ', then re-run gskills sync.' },
      );
    }
  }
}

// 2-phase harness copy swap: stages every destination sibling FIRST, swaps live
// folders while enforcing both expectedDigests (on pre-existing copies) and
// expectedAbsent (on secondary copies that did not exist at check time), and
// keeps .prev backups until commit/cleanupBackups() so a downstream mine.applyMerges
// refusal or error can cleanly rollback() every swapped folder.
export function prepareHarnessCopySwap(paths, state, skill, srcDir, { expectedDigests = null, expectedAbsent = null, fsOps = fs } = {}) {
  const dests = [path.join(paths.skills, skill), ...secondarySkillCopies(paths, state, skill).map((c) => c.dir)];
  const tag = process.pid + '-' + randomBytes(4).toString('hex');
  const staged = [];
  const swapped = [];

  const rollbackSwap = () => {
    const restoreErrors = [];
    for (let i = swapped.length - 1; i >= 0; i--) {
      const item = swapped[i];
      try {
        rmForce(item.destDir);
        if (item.movedToOld && fsOps.existsSync(item.old)) {
          fsOps.renameSync(item.old, item.destDir);
          item.restored = true;
        }
      } catch (restoreErr) {
        restoreErrors.push(item.destDir + ' (backup retained at ' + item.old + '): ' + (restoreErr?.message ?? String(restoreErr)));
      }
    }
    for (const item of staged) {
      rmForce(item.stage);
      if (!item.swapped && item.movedToOld && fsOps.existsSync(item.old) && !fsOps.existsSync(item.destDir)) {
        try {
          fsOps.renameSync(item.old, item.destDir);
          item.restored = true;
        } catch (restoreErr) {
          restoreErrors.push(item.destDir + ' (backup retained at ' + item.old + '): ' + (restoreErr?.message ?? String(restoreErr)));
        }
      }
      if (!item.movedToOld || item.restored) rmForce(item.old);
    }
    swapped.length = 0;
    return restoreErrors;
  };

  try {
    for (const destDir of dests) {
      const existsNow = Boolean(fsOps.lstatSync(destDir, { throwIfNoEntry: false }));
      if (expectedAbsent?.has(destDir) && existsNow) {
        throw new GskillsError(
          'GSKILLS_SYNC_APPLY_STALE',
          'Secondary skill folder ' + destDir + ' appeared concurrently while applying ' + skill + '; refusing to overwrite unchecked files.',
          { fix: 'Inspect ' + destDir + ', then re-run gskills sync.' },
        );
      }
      const parent = path.dirname(destDir);
      fsOps.mkdirSync(parent, { recursive: true });
      const stage = path.join(parent, '.' + path.basename(destDir) + '.apply-' + tag);
      const old = path.join(parent, '.' + path.basename(destDir) + '.prev-' + tag);
      rmForce(stage);
      rmForce(old);
      copyDir(srcDir, stage);
      staged.push({
        destDir,
        stage,
        old,
        existed: existsNow,
        movedToOld: false,
        swapped: false,
        restored: false,
      });
    }
  } catch (e) {
    for (const item of staged) { rmForce(item.stage); rmForce(item.old); }
    throw e;
  }

  return {
    copies: [paths.skills, ...dests.slice(1)],
    swapLive() {
      try {
        for (const item of staged) {
          if (expectedAbsent?.has(item.destDir) && fsOps.lstatSync(item.destDir, { throwIfNoEntry: false })) {
            throw new GskillsError(
              'GSKILLS_SYNC_APPLY_STALE',
              'Secondary skill folder ' + item.destDir + ' appeared concurrently while applying ' + skill + '; refusing to overwrite unchecked files.',
              { fix: 'Inspect ' + item.destDir + ', then re-run gskills sync.' },
            );
          }
          if (item.existed) {
            fsOps.renameSync(item.destDir, item.old);
            item.movedToOld = true;
            const exp = expectedDigests?.get(item.destDir) ?? null;
            if (exp) {
              const movedTree = gskillsTreeDigest(item.old);
              const movedMode = folderDigest(item.old);
              if ((exp.tree && movedTree !== exp.tree) || (exp.mode && movedMode !== exp.mode)) {
                throw new GskillsError(
                  'GSKILLS_SYNC_APPLY_STALE',
                  'Skill folder ' + item.destDir + ' changed concurrently while applying ' + skill + '; refusing to discard live edits.',
                  { fix: 'Run gskills sync to refresh conflict evidence.' },
                );
              }
            }
          }
          fsOps.renameSync(item.stage, item.destDir);
          item.swapped = true;
          swapped.push(item);
        }
        return [paths.skills, ...dests.slice(1)];
      } catch (e) {
        const restoreErrors = rollbackSwap();
        if (restoreErrors.length) {
          const msg = (e?.message ?? String(e)) + '; rollback restore failed (previous copy retained): ' + restoreErrors.join('; ');
          if (e instanceof GskillsError) {
            throw new GskillsError(e.code, msg, {
              cause: e,
              fix: e.fix,
              side: 'partial',
              context: { ...(e.context ?? {}), restore_errors: restoreErrors },
            });
          }
          const wrapped = new Error(msg);
          wrapped.cause = e;
          throw wrapped;
        }
        throw e;
      }
    },
    rollback() {
      return { restoreErrors: rollbackSwap() };
    },
    cleanupBackups() {
      for (const item of staged) {
        rmForce(item.stage);
        rmForce(item.old);
      }
    },
  };
}

export function refreshHarnessCopiesForSkill(paths, state, skill, srcDir, { expectedDigests = null, expectedAbsent = null, fsOps = fs } = {}) {
  const swap = prepareHarnessCopySwap(paths, state, skill, srcDir, { expectedDigests, expectedAbsent, fsOps });
  const copies = swap.swapLive();
  swap.cleanupBackups();
  return copies;
}

function refreshOpenclawWorkspaceSkillDigest(st, skill) {
  if (!usesLocalResolver(st)) return;
  const oc = st?.harnesses?.openclaw;
  if (!oc?.standalone_workspace || oc.resolver_only) return;
  const leftOut = st?.skills?.[skill]?.left_out ?? [];
  if (leftOut.includes('openclaw')) return;
  const ocSkillDir = path.join(oc.standalone_workspace, 'skills', skill);
  const lst = fs.lstatSync(ocSkillDir, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return;
  const useV2 = oc.digest_v === FOLDER_HOST_DIGEST_V2;
  const dig = useV2 ? folderInventoryDigest(ocSkillDir).digest : treeDigest(hashTree(ocSkillDir, { markLinks: true }));
  if (!dig) return;
  oc.workspace_skill_digests = { ...(oc.workspace_skill_digests ?? {}), [skill]: dig };
  if (useV2 && oc.workspace_skill_digest_v1) {
    delete oc.workspace_skill_digest_v1[skill];
    if (!Object.keys(oc.workspace_skill_digest_v1).length) delete oc.workspace_skill_digest_v1;
  }
  const wsSkills = new Set(Array.isArray(oc.workspace_skills) ? oc.workspace_skills : []);
  wsSkills.add(skill);
  oc.workspace_skills = [...wsSkills].sort();
}

const MINE_BACKED_MERGE_KINDS = new Set(['clean_merge_waiting', 'merge_clash', 'merge_base_unknown', 'needs_layer2_audit', 'safety_blocked']);
const effectiveQueueKind = (q) => q?.original_kind ?? q?.kind;
const isMineBackedQueueItem = (q) => MINE_BACKED_MERGE_KINDS.has(effectiveQueueKind(q)) && q?.mine_backed !== false;

function reconcileMinePendingQueue(paths, env, st, queue) {
  if (!Array.isArray(queue) || !queue.some((q) => isMineBackedQueueItem(q))) return queue;
  let mineSkills;
  try {
    mineSkills = mine.status(paths, env, st, { includeHost: false }).skills ?? [];
  } catch {
    return queue;
  }
  const stillPending = new Set(mineSkills.filter((s) => s.pending_merge).map((s) => s.name));
  return queue.filter((q) => !isMineBackedQueueItem(q) || stillPending.has(q.skill));
}

async function runPostApplyRefresh(paths, env, { noOpenclawIndex = false, json = false, log = () => {} } = {}) {
  const st = loadInstalledState(paths);
  const extraPluginFailures = [];
  if (st.harnesses?.['claude-code'] && !st.harnesses['claude-code'].resolver_only) {
    const prevSync = readSyncState(paths, env);
    const linkedRes = mine.syncLinkedClaudeSkills(paths, { env, syncExisting: true, pruneRemoved: true, strict: false });
    for (const err of linkedRes.errors ?? []) {
      extraPluginFailures.push({ harness: 'claude-code', ok: false, code: err.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', error: err.message });
    }
    if (linkedRes.changed || linkedRes.repaired_symlinks.length || prevSync.claude_plugin_refresh_pending || claude.pluginNeedsRefresh(paths, { state: st })) {
      try {
        const cr = claude.refreshInstalledPlugin(paths, st, env, { force: true });
        if (cr?.refreshed) {
          if (prevSync.claude_plugin_refresh_pending) {
            updateSyncState(paths, env, (s) => { s.claude_plugin_refresh_pending = false; return s; });
          }
        } else if (cr?.skipped) {
          try { updateSyncState(paths, env, (s) => { s.claude_plugin_refresh_pending = true; return s; }); } catch {}
          extraPluginFailures.push({ harness: 'claude-code', ok: false, code: 'GSKILLS_PLUGIN_INSTALL_FAILED', error: 'Claude Code plugin update skipped (' + cr.reason + ')' });
        }
      } catch (err) {
        try { updateSyncState(paths, env, (s) => { s.claude_plugin_refresh_pending = true; return s; }); } catch {}
        extraPluginFailures.push({ harness: 'claude-code', ok: false, code: err?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', error: err?.message ?? String(err) });
      }
    }
  }
  const pluginResults = refreshPluginHosts(paths, st, env, json ? () => {} : log, { lock: false });
  const catalogResults = await reindexStandaloneCatalogs(paths, env, { lock: false });
  const failedPlugins = [
    ...extraPluginFailures,
    ...(Array.isArray(pluginResults)
      ? pluginResults.filter((r) => r && (r.ok === false || r.status === 'stale' || r.status === 'failed'))
      : Object.entries(pluginResults && typeof pluginResults === 'object' ? pluginResults : {})
          .filter(([, r]) => r && (r.ok === false || r.status === 'stale' || r.status === 'failed'))
          .map(([host, r]) => ({ host, ...r }))),
  ];
  const failedCatalogs = (Array.isArray(catalogResults) ? catalogResults : []).filter((r) => r && r.ok === false);
  if (failedPlugins.length || failedCatalogs.length) {
    const details = [...failedPlugins, ...failedCatalogs]
      .map((r) => (r.host ?? r.harness ?? r.catalog ?? 'refresh') + ': ' + (r.error ?? r.code ?? r.status ?? 'failed'))
      .join('; ');
    throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', 'Post-apply harness/catalog refresh failed (' + details + ').', {
      fix: homeCommand(paths, env, 'sync --verify'),
      context: { failed_plugins: failedPlugins, failed_catalogs: failedCatalogs },
    });
  }
  let openclawPending = false;
  let openclawIndexRefreshed = null;
  if (st.harnesses?.openclaw) {
    const ocState = st.harnesses.openclaw.state_dir ?? openclaw.openclawStateDir(env);
    const sp = syncPaths(paths, env);
    const syncCfg = readSyncState(paths, env).config;
    const freeze = Boolean(noOpenclawIndex || syncCfg.openclaw_index === 'skip' || fs.existsSync(sp.freezeOpenclawIndex));
    if (hasLocalGbrain(st) && openclaw.hasResolver(ocState)) {
      const gbrainBin = findGbrain(paths, env);
      if (freeze || !gbrainBin) {
        openclawPending = true;
        openclawIndexRefreshed = false;
      } else {
        const pending = openclaw.refreshIndex(gbrainBin, env, { paths, stateDir: ocState });
        if (pending) {
          throw new GskillsError('GSKILLS_OPENCLAW_INDEX_PENDING', '"' + pending.command + '" failed: ' + pending.cause, {
            fix: pending.command,
          });
        }
        openclawIndexRefreshed = true;
      }
    }
  }
  if (st.harnesses?.hermes) {
    try { refreshHermesHookAllowlistMtimes(paths, st, env); } catch {}
  }
  return { pluginResults, catalogResults, openclawPending, openclawIndexRefreshed };
}

async function syncApplyCommand(rest, { paths, appDir, env, json, log, existingLockToken = null }) {
  let syncId = null;
  let onlySkill = null;
  let dryRun = false;
  let noOpenclawIndex = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--skill' && rest[i + 1]) onlySkill = rest[++i];
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--no-openclaw-index') noOpenclawIndex = true;
    else if (!a.startsWith('-') && !syncId) syncId = a;
    else throw new GskillsError('GSKILLS_USAGE', 'Unknown sync apply argument ' + a + '.', { fix: homeCommand(paths, env, 'sync apply <sync_id>') });
  }
  if (!syncId || !isValidSyncId(syncId)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills sync apply requires a valid <sync_id>.', { fix: homeCommand(paths, env, 'sync status') });
  }
  if (onlySkill && !validSkillName(onlySkill)) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid skill name: ' + onlySkill + '.', { fix: homeCommand(paths, env, 'sync apply ' + syncId) });
  }

  const sp = syncPaths(paths, env);
  const evidenceRoot = path.join(sp.evidenceDir, syncId);
  if (!fs.existsSync(evidenceRoot)) {
    throw new GskillsError('GSKILLS_USAGE', 'No staged or conflict evidence found for sync_id ' + syncId + '.', {
      fix: homeCommand(paths, env, 'sync status'),
    });
  }
  const availableSkills = fs.readdirSync(evidenceRoot)
    .filter((f) => validSkillName(f) && fs.existsSync(path.join(evidenceRoot, f, 'evidence.json')))
    .sort();
  const targets = onlySkill ? [onlySkill] : availableSkills;
  if (!targets.length) {
    throw new GskillsError('GSKILLS_USAGE', 'No candidate skills found for sync_id ' + syncId + '.', {
      fix: homeCommand(paths, env, 'sync status'),
    });
  }

  // Strict global lock hierarchy: sync.lock -> install.lock.
  const syncLock = dryRun ? null : acquireSyncLock(paths, env, { mode: 'apply', allowToken: existingLockToken, homeCmd: (sub) => homeCommand(paths, env, sub) });
  try {
    const unlockInstall = dryRun ? () => {} : takeLock(paths);
    const snapRoot = dryRun ? null : path.join(sp.workDir, syncId, '.apply-snap-' + process.pid + '-' + randomBytes(4).toString('hex'));
    try {
      // Uninstall race guard: re-check state.json & active queue under install.lock.
      const st = loadInstalledState(paths);
      const liveSyncState = readSyncState(paths, env);
      const candidates = [];
      for (const skill of targets) {
        const evidence = readJson(path.join(evidenceRoot, skill, 'evidence.json'), null);
        if (!evidence) {
          throw new GskillsError('GSKILLS_USAGE', 'No evidence found for skill "' + skill + '" in sync ' + syncId + '.', {
            fix: homeCommand(paths, env, 'sync status'),
          });
        }
        const evTheirs = evidence.theirs_sha256 ?? evidence.theirs_tree_digest ?? null;
        const activeQueueItem = (liveSyncState.pending_queue ?? []).find((q) => {
          if (q.skill !== skill || q.sync_id !== syncId) return false;
          if (evTheirs && q.theirs_sha256 && q.theirs_sha256 !== evTheirs) return false;
          return true;
        });
        if (!activeQueueItem) {
          throw new GskillsError(
            'GSKILLS_SYNC_APPLY_STALE',
            'No active pending queue item matches sync ' + syncId + ' for ' + skill + ' (it may have been declined, applied, or superseded).',
            { fix: homeCommand(paths, env, 'sync') },
          );
        }
        const stagedDir = path.join(sp.stagedDir, syncId, skill);
        const workMergedDir = path.join(sp.workDir, syncId, skill, 'merged');
        const srcMergedDir = fs.existsSync(stagedDir) ? stagedDir : (fs.existsSync(workMergedDir) ? workMergedDir : null);
        if (!srcMergedDir) {
          throw new GskillsError('GSKILLS_USAGE', 'No candidate directory found for ' + skill + ' in sync ' + syncId + '.', {
            fix: homeCommand(paths, env, 'sync submit ' + syncId + ' --skill ' + skill + ' --dir <merged_dir>'),
          });
        }
        const srcLst = fs.lstatSync(srcMergedDir, { throwIfNoEntry: false });
        if (!srcLst || srcLst.isSymbolicLink() || !srcLst.isDirectory()) {
          throw new GskillsError('GSKILLS_USAGE', 'Candidate directory ' + srcMergedDir + ' must be a regular directory, not a symlink.', {
            fix: homeCommand(paths, env, 'sync submit ' + syncId + ' --skill ' + skill + ' --dir <merged_dir>'),
          });
        }
        // On --dry-run, validate in place with zero writes under ~/.gskills; on mutating apply,
        // snapshot into a private immutable directory BEFORE validation so concurrent writers
        // cannot mutate candidate files between check and copy.
        let mergedDir = srcMergedDir;
        if (!dryRun) {
          mergedDir = path.join(snapRoot, skill);
          copyDir(srcMergedDir, mergedDir);
        }
        // Verify staged candidate snapshot against submit .meta.json digests
        // whenever applying from sync/staged/<sync_id>/<skill> (PR-1 hardening #6).
        if (srcMergedDir === stagedDir) {
          const metaPath = path.join(sp.stagedDir, syncId, skill + '.meta.json');
          const submitMeta = readJson(metaPath, null);
          if (!submitMeta || submitMeta.sync_id !== syncId || submitMeta.skill !== skill) {
            throw new GskillsError(
              'GSKILLS_SYNC_APPLY_STALE',
              'Staged candidate metadata for ' + skill + ' (' + syncId + ') is missing or invalid; re-submit the candidate before applying.',
              { fix: homeCommand(paths, env, 'sync submit ' + syncId + ' --skill ' + skill + ' --dir <merged_dir>') },
            );
          }
          const snapTree = gskillsTreeDigest(mergedDir);
          const snapMode = folderDigest(mergedDir);
          const evYoursTree = evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null;
          if (
            (submitMeta.merged_tree_digest && snapTree !== submitMeta.merged_tree_digest) ||
            (submitMeta.merged_mode_digest && snapMode !== submitMeta.merged_mode_digest) ||
            (submitMeta.yours_tree_digest && evYoursTree && submitMeta.yours_tree_digest !== evYoursTree)
          ) {
            throw new GskillsError(
              'GSKILLS_SYNC_APPLY_STALE',
              'Staged candidate snapshot for ' + skill + ' no longer matches submit metadata digests; refusing to apply tampered or stale files.',
              { fix: homeCommand(paths, env, 'sync submit ' + syncId + ' --skill ' + skill + ' --dir <merged_dir>') },
            );
          }
        }
        const liveDir = path.join(paths.skills, skill);
        const validation = validateMergedCandidate({
          liveDir,
          mergedDir,
          expectedYoursTreeDigest: evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null,
          expectedYoursModeDigest: evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null,
        });
        if (!validation.ok) {
          const valMsg = validation.error ?? validation.message ?? (validation.problems?.join('; ') || 'candidate validation failed');
          if (validation.code === 'GSKILLS_SYNC_APPLY_STALE') {
            throw new GskillsError('GSKILLS_SYNC_APPLY_STALE', valMsg, {
              fix: homeCommand(paths, env, 'sync'),
            });
          }
          if (validation.code === 'GSKILLS_MINE_SAFETY_BLOCKED') {
            const msg = 'Refused applying ' + skill + ': Layer-1 safety-diff blocked (' + valMsg + ').';
            if (json) {
              log(JSON.stringify(syncEnvelope({
                command: 'sync apply',
                sync_id: syncId,
                status: 'safety_blocked',
                exit_code: EXIT_HUMAN_ONLY,
                code: 'GSKILLS_MINE_SAFETY_BLOCKED',
                message: msg,
                fix: homeCommand(paths, env, 'sync status'),
                side_effects: 'none',
                data: { skill, validation },
              })));
              return EXIT_HUMAN_ONLY;
            }
            log(msg);
            return EXIT_HUMAN_ONLY;
          }
          throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', 'Candidate for ' + skill + ' failed validation: ' + valMsg, {
            fix: homeCommand(paths, env, 'sync status'),
          });
        }
        checkSecondaryCopiesNotDrifted(paths, st, skill, evidence);
        const expectedDigests = new Map();
        const expectedAbsent = new Set();
        const expTree = evidence.yours_sha256 ?? evidence.yours_tree_digest ?? null;
        const expMode = evidence.yours_mode_sha256 ?? evidence.yours_mode_digest ?? null;
        if (expTree || expMode) {
          expectedDigests.set(liveDir, { tree: expTree, mode: expMode });
        }
        for (const { dir } of secondarySkillCopies(paths, st, skill)) {
          const secLst = fs.lstatSync(dir, { throwIfNoEntry: false });
          if (secLst?.isDirectory()) {
            if (expTree || expMode) expectedDigests.set(dir, { tree: expTree, mode: expMode });
          } else if (!secLst) {
            expectedAbsent.add(dir);
          }
        }
        candidates.push({ skill, evidence, mergedDir, validation, queueItem: activeQueueItem, expectedDigests, expectedAbsent });
      }

      let mineSkills = [];
      try {
        mineSkills = mine.status(paths, env, st, { includeHost: false }).skills ?? [];
      } catch (mineErr) {
        throw new GskillsError(
          'GSKILLS_SYNC_VERIFY_FAILED',
          'Could not inspect gskills mine status before applying merges: ' + (mineErr?.message ?? String(mineErr)),
          { cause: mineErr, fix: homeCommand(paths, env, 'mine status') },
        );
      }
      const pendingInMine = new Set(mineSkills.filter((s) => s.pending_merge).map((s) => s.name));
      const mineTracked = new Set(mineSkills.map((s) => s.name));
      for (const { skill, queueItem } of candidates) {
        const requiresMinePending = isMineBackedQueueItem(queueItem) || (mineTracked.has(skill) && queueItem?.mine_backed !== false);
        if (requiresMinePending && !pendingInMine.has(skill)) {
          throw new GskillsError(
            'GSKILLS_SYNC_APPLY_STALE',
            'Pending merge for ' + skill + ' is no longer active in gskills mine (it may have been declined or resolved); refusing to overwrite.',
            { fix: homeCommand(paths, env, 'sync') },
          );
        }
      }

      if (dryRun) {
        const msg = 'Dry run: ' + candidates.length + ' candidate' + (candidates.length === 1 ? '' : 's') + ' validated cleanly for ' + syncId + '. Nothing was changed.';
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync apply',
            sync_id: syncId,
            status: 'dry_run_ok',
            exit_code: EXIT_OK,
            message: msg,
            side_effects: 'none',
            data: { skills: candidates.map((c) => c.skill) },
          })));
          return EXIT_OK;
        }
        log(msg);
        return EXIT_OK;
      }

      const applied = [];
      let stateCommittedCount = 0;

      const persistPartialApplied = () => {
        if (applied.length <= stateCommittedCount) return;
        writeJson(paths.state, st, 0o600);
        const appliedSet = new Set(applied.map((a) => a.skill));
        updateSyncState(paths, env, (s) => {
          s.pending_queue = s.pending_queue.filter((q) => !appliedSet.has(q.skill));
          return s;
        });
        for (const a of applied.slice(stateCommittedCount)) {
          rmForce(path.join(paths.diffs, a.skill + '.patch'));
          rmForce(path.join(sp.stagedDir, syncId, a.skill));
          rmForce(path.join(sp.stagedDir, syncId, a.skill + '.meta.json'));
          rmForce(path.join(sp.workDir, syncId, a.skill));
          rmForce(path.join(sp.evidenceDir, syncId, a.skill));
        }
        stateCommittedCount = applied.length;
      };

      try {
        for (const { skill, evidence, mergedDir, validation, expectedDigests, expectedAbsent } of candidates) {
          let appliedViaMine = false;
          if (pendingInMine.has(skill)) {
            const inv = mine.inventory(mergedDir, skill);
            if (inv.problems.length) {
              throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', 'mine.inventory rejected ' + skill + ': ' + inv.problems.join('; '), {
                side: applied.length ? 'partial' : 'none',
                fix: homeCommand(paths, env, 'sync status'),
              });
            }
            const swap = prepareHarnessCopySwap(paths, st, skill, mergedDir, { expectedDigests, expectedAbsent });
            const copies = swap.swapLive();
            let res;
            try {
              const towardSpec = (evidence.theirs_sha256 ?? evidence.theirs_tree_digest)
                ? { digest: evidence.theirs_sha256 ?? evidence.theirs_tree_digest }
                : { sidecar: evidence.theirs_sidecar_sha256 };
              res = mine.applyMerges(paths, env, [skill], {
                resolved: inv.files,
                toward: towardSpec,
                allowSafetyChange: false,
              });
            } catch (mineErr) {
              const rb = swap.rollback();
              if (rb?.restoreErrors?.length) {
                throw new GskillsError(mineErr?.code ?? 'GSKILLS_SYNC_VERIFY_FAILED', (mineErr?.message ?? String(mineErr)) + ' (rollback restore errors: ' + rb.restoreErrors.join('; ') + ')', {
                  side: 'partial',
                  fix: homeCommand(paths, env, 'sync status'),
                });
              }
              throw mineErr;
            }
            if (res.refused?.length) {
              const rb = swap.rollback();
              const rbNote = rb?.restoreErrors?.length ? ' (rollback restore errors: ' + rb.restoreErrors.join('; ') + ')' : '';
              const first = res.refused[0];
              if (first.code === 'GSKILLS_MINE_SAFETY_BLOCKED' && !rb?.restoreErrors?.length) {
                persistPartialApplied();
                const msg = 'Refused applying ' + skill + ': safety-diff blocked (' + (first.summary ?? first.code) + ').';
                if (json) {
                  log(JSON.stringify(syncEnvelope({
                    command: 'sync apply',
                    sync_id: syncId,
                    status: 'safety_blocked',
                    exit_code: EXIT_HUMAN_ONLY,
                    code: 'GSKILLS_MINE_SAFETY_BLOCKED',
                    message: msg,
                    fix: homeCommand(paths, env, 'sync status'),
                    side_effects: applied.length ? 'partial' : 'none',
                    data: { skill, refused: first, applied },
                  })));
                  return EXIT_HUMAN_ONLY;
                }
                log(msg);
                return EXIT_HUMAN_ONLY;
              }
              throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', 'mine.applyMerges refused ' + skill + ': ' + (first.reasons?.join('; ') ?? first.code) + rbNote, {
                side: applied.length || rb?.restoreErrors?.length ? 'partial' : 'none',
                fix: homeCommand(paths, env, 'sync status'),
              });
            }
            if (!res.applied?.length) {
              const rb = swap.rollback();
              const rbNote = rb?.restoreErrors?.length ? ' (rollback restore errors: ' + rb.restoreErrors.join('; ') + ')' : '';
              const clashInfo = res.clashed?.length ? 'still has unresolved clashes' : 'did not record an applied merge';
              throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', 'mine.applyMerges did not apply ' + skill + ' (' + clashInfo + ').' + rbNote, {
                side: applied.length || rb?.restoreErrors?.length ? 'partial' : 'none',
                fix: homeCommand(paths, env, 'sync status'),
              });
            }
            swap.cleanupBackups();
            appliedViaMine = true;
            const a = res.applied[0];
            refreshOpenclawWorkspaceSkillDigest(st, skill);
            try {
              const copyMap = {};
              if (copies.includes(paths.skills)) copyMap.codex = a.fingerprint;
              for (const sec of secondarySkillCopies(paths, st, skill)) {
                if (copies.includes(sec.dir)) copyMap[sec.key] = a.fingerprint;
              }
              if (Object.keys(copyMap).length) mine.noteCopies(paths, env, skill, copyMap);
            } catch {}
            if (st.skills?.[skill]) {
              const mdText = fs.readFileSync(path.join(mergedDir, 'SKILL.md'), 'utf8');
              const fm = parseFrontmatter(mdText);
              st.skills[skill] = {
                ...st.skills[skill],
                base: a.digest ?? evidence.theirs_sha256 ?? evidence.theirs_tree_digest,
                ...(fm.level !== undefined ? { level: fm.level } : {}),
              };
            }
          }
          if (!appliedViaMine) {
            refreshHarnessCopiesForSkill(paths, st, skill, mergedDir, { expectedDigests, expectedAbsent });
            refreshOpenclawWorkspaceSkillDigest(st, skill);
            const theirsDig = evidence.theirs_sha256 ?? evidence.theirs_tree_digest;
            if (st.skills?.[skill] && theirsDig) {
              st.skills[skill] = { ...st.skills[skill], base: theirsDig };
            }
          }
          applied.push({
            skill,
            applied_via_mine: appliedViaMine,
            merged_tree_digest: validation.merged_tree_digest,
          });
        }
      } catch (applyErr) {
        try { persistPartialApplied(); } catch {}
        throw applyErr;
      }

      // Durably commit state.json, clear applied queue items, and retire consumed candidate dirs
      // BEFORE running post-apply host/catalog/index refreshes so a transient refresh failure
      // never strands already-applied merges behind stale queue items.
      writeJson(paths.state, st, 0o600);
      const appliedSet = new Set(applied.map((a) => a.skill));
      let nextState = updateSyncState(paths, env, (s) => {
        s.pending_queue = s.pending_queue.filter((q) => !appliedSet.has(q.skill));
        return s;
      });
      for (const a of applied) {
        rmForce(path.join(paths.diffs, a.skill + '.patch'));
        rmForce(path.join(sp.stagedDir, syncId, a.skill));
        rmForce(path.join(sp.stagedDir, syncId, a.skill + '.meta.json'));
        rmForce(path.join(sp.workDir, syncId, a.skill));
        rmForce(path.join(sp.evidenceDir, syncId, a.skill));
      }
      stateCommittedCount = applied.length;

      let refresh;
      try {
        refresh = await runPostApplyRefresh(paths, env, { noOpenclawIndex, json, log });
      } catch (refreshErr) {
        updateSyncState(paths, env, (s) => {
          if (refreshErr instanceof GskillsError && refreshErr.code === 'GSKILLS_OPENCLAW_INDEX_PENDING') {
            s.openclaw_index_pending = true;
          } else if (!s.pending_queue.some((q) => q.item_id === 'doctor_repairable:refresh')) {
            s.pending_queue.push({
              item_id: 'doctor_repairable:refresh',
              skill: 'gskills-refresh',
              kind: 'doctor_repairable',
              human_only: false,
              sync_id: syncId,
              code: refreshErr instanceof GskillsError ? refreshErr.code : 'GSKILLS_SYNC_VERIFY_FAILED',
              message: refreshErr?.message ?? String(refreshErr),
              attempts: 0,
            });
          }
          return s;
        });
        if (refreshErr instanceof GskillsError) refreshErr.side = 'applied';
        throw refreshErr;
      }
      const doc = claude.applyClaudePluginDoctor(doctor(paths, env), paths, st, env);
      const compose = checkInstalledComposeClosure(paths, st, { appDir: fs.existsSync(paths.app) ? paths.app : appDir, env });
      const postIssues = [];
      if (doc.status === 'error') {
        postIssues.push({
          item_id: 'doctor:error',
          skill: 'gskills-doctor',
          kind: 'doctor_error',
          human_only: true,
          sync_id: syncId,
          code: doc.code ?? 'GSKILLS_UNEXPECTED',
          message: doc.message ?? 'doctor reported error',
          attempts: 0,
        });
      } else if (doc.status === 'mismatch') {
        let addedDoc = false;
        for (const sk of (doc.skills ?? []).filter((x) => !['ok', 'mine', 'edit_retained', 'expected_skip', 'removed'].includes(x.outcome))) {
          addedDoc = true;
          postIssues.push({
            item_id: 'doctor:' + sk.name + ':' + (sk.code ?? sk.outcome),
            skill: sk.name,
            kind: 'doctor_repairable',
            human_only: false,
            sync_id: syncId,
            code: sk.code ?? null,
            outcome: sk.outcome,
            attempts: 0,
          });
        }
        if (!addedDoc) {
          postIssues.push({
            item_id: 'doctor:host:mismatch',
            skill: 'gskills-doctor',
            kind: 'doctor_repairable',
            human_only: false,
            sync_id: syncId,
            code: doc.code ?? 'mismatch',
            outcome: 'mismatch',
            attempts: 0,
          });
        }
      }
      for (const w of compose.warnings ?? []) {
        postIssues.push({
          item_id: 'compose:' + (w.skill ?? 'graph') + ':' + (w.code ?? 'warn'),
          skill: w.skill ?? 'compose',
          kind: 'compose_broken',
          human_only: false,
          sync_id: syncId,
          code: w.code ?? null,
          message: w.message,
          attempts: 0,
        });
      }
      nextState = updateSyncState(paths, env, (s) => {
        s.pending_queue = s.pending_queue.filter((q) => q.kind !== 'doctor_repairable' && q.kind !== 'doctor_error' && q.kind !== 'compose_broken');
        s.pending_queue.push(...postIssues);
        if (refresh.openclawPending) s.openclaw_index_pending = true;
        else if (refresh.openclawIndexRefreshed === true) s.openclaw_index_pending = false;
        return s;
      });
      if (!nextState.pending_queue.length) {
        try { clearKinds(paths.gskills, ['sync']); } catch {}
      }
      const postAgent = postIssues.filter((q) => !q.human_only).length;
      const postHuman = postIssues.filter((q) => q.human_only).length;
      const applyExit = doc.status === 'error'
        ? EXIT_ERROR
        : postAgent > 0
          ? EXIT_AGENT_QUEUE
          : postHuman > 0
            ? EXIT_HUMAN_ONLY
            : EXIT_OK;
      const applyStatus = applyExit === EXIT_OK ? 'applied' : applyExit === EXIT_AGENT_QUEUE ? 'needs_agent' : applyExit === EXIT_HUMAN_ONLY ? 'human_only' : 'verify_failed';
      const msg = 'Applied ' + applied.length + ' verified merge' + (applied.length === 1 ? '' : 's') + ' (' + applied.map((a) => a.skill).join(', ') + ')' +
        (applyExit === EXIT_OK ? '.' : '; post-apply verification found ' + postIssues.length + ' issue(s) (doctor=' + doc.status + ').');
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync apply',
          sync_id: syncId,
          status: applyStatus,
          exit_code: applyExit,
          code: applyExit === EXIT_ERROR ? 'GSKILLS_SYNC_VERIFY_FAILED' : null,
          message: msg,
          fix: applyExit === EXIT_OK ? null : homeCommand(paths, env, 'sync --verify'),
          side_effects: 'applied',
          data: {
            applied,
            doctor_status: doc.status,
            compose_warnings: compose.warnings ?? [],
            post_apply_issues: postIssues,
            remaining_queue: nextState.pending_queue.length,
          },
        })));
        return applyExit;
      }
      log(msg);
      return applyExit;
    } finally {
      if (snapRoot) rmForce(snapRoot);
      unlockInstall();
    }
  } finally {
    syncLock?.release();
  }
}

async function syncVerifyCommand(opts, { paths, appDir, env, json, log }) {
  const syncLock = acquireSyncLock(paths, env, { mode: 'verify', homeCmd: (sub) => homeCommand(paths, env, sub) });
  try {
    const unlockInstall = takeLock(paths);
    try {
      const st = loadInstalledState(paths);
      const refresh = await runPostApplyRefresh(paths, env, { noOpenclawIndex: opts.noOpenclawIndex, json, log });
      const doc = claude.applyClaudePluginDoctor(doctor(paths, env), paths, st, env);
      const compose = checkInstalledComposeClosure(paths, st, { appDir: fs.existsSync(paths.app) ? paths.app : appDir, env });
      const currentSync = readSyncState(paths, env);
      let nextQueue = [...currentSync.pending_queue];

      // Remove stale doctor_repairable / doctor_error / compose_broken before rebuilding from live check.
      nextQueue = nextQueue.filter((q) => q.kind !== 'doctor_repairable' && q.kind !== 'doctor_error' && q.kind !== 'compose_broken');

      // Reconcile mine-backed merge items whose pending merge was resolved or declined.
      // If mine.status throws, keep pending merge items intact rather than dropping them.
      nextQueue = reconcileMinePendingQueue(paths, env, st, nextQueue);

      if (doc.status === 'error') {
        nextQueue.push({
          item_id: 'doctor:error',
          skill: 'gskills-doctor',
          kind: 'doctor_error',
          human_only: true,
          code: doc.code ?? 'GSKILLS_UNEXPECTED',
          message: doc.message ?? 'doctor reported error',
          attempts: 0,
        });
      } else if (doc.status === 'mismatch') {
        let addedDocItem = false;
        for (const sk of (doc.skills ?? []).filter((x) => !['ok', 'mine', 'edit_retained', 'expected_skip', 'removed'].includes(x.outcome))) {
          addedDocItem = true;
          nextQueue.push({
            item_id: 'doctor:' + sk.name + ':' + (sk.code ?? sk.outcome),
            skill: sk.name,
            kind: 'doctor_repairable',
            human_only: false,
            code: sk.code ?? null,
            outcome: sk.outcome,
            attempts: 0,
          });
        }
        if (!addedDocItem) {
          nextQueue.push({
            item_id: 'doctor:host:mismatch',
            skill: 'gskills-doctor',
            kind: 'doctor_repairable',
            human_only: false,
            code: doc.code ?? 'mismatch',
            outcome: 'mismatch',
            attempts: 0,
          });
        }
      }
      for (const w of compose.warnings ?? []) {
        nextQueue.push({
          item_id: 'compose:' + (w.skill ?? 'graph') + ':' + (w.code ?? 'warn'),
          skill: w.skill ?? 'compose',
          kind: 'compose_broken',
          human_only: false,
          code: w.code ?? null,
          message: w.message,
          attempts: 0,
        });
      }

      const next = updateSyncState(paths, env, (s) => {
        s.pending_queue = nextQueue;
        if (refresh.openclawPending) s.openclaw_index_pending = true;
        else if (refresh.openclawIndexRefreshed === true) s.openclaw_index_pending = false;
        return s;
      });
      if (!next.pending_queue.length) {
        try { clearKinds(paths.gskills, ['sync']); } catch {}
      }
      const agentCount = next.pending_queue.filter((q) => !q.human_only).length;
      const humanCount = next.pending_queue.filter((q) => q.human_only).length;
      const exitCode = doc.status === 'error'
        ? EXIT_ERROR
        : agentCount > 0
          ? EXIT_AGENT_QUEUE
          : humanCount > 0
            ? EXIT_HUMAN_ONLY
            : EXIT_OK;
      const statusWord = exitCode === EXIT_OK ? 'verified' : exitCode === EXIT_AGENT_QUEUE ? 'needs_agent' : exitCode === EXIT_HUMAN_ONLY ? 'human_only' : 'verify_failed';
      const msg = 'Verify ' + statusWord + ': doctor=' + doc.status + ', ' + agentCount + ' agent-queued, ' + humanCount + ' human-only.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync --verify',
          sync_id: next.last_sync_id,
          status: statusWord,
          exit_code: exitCode,
          code: exitCode === EXIT_ERROR ? 'GSKILLS_SYNC_VERIFY_FAILED' : null,
          message: msg,
          fix: exitCode === EXIT_OK ? null : homeCommand(paths, env, 'sync status'),
          side_effects: 'applied',
          data: {
            doctor_status: doc.status,
            compose_warnings: compose.warnings ?? [],
            pending_queue: next.pending_queue,
          },
        })));
        return exitCode;
      }
      log(msg);
      return exitCode;
    } finally {
      unlockInstall();
    }
  } finally {
    syncLock.release();
  }
}

// ---------------------------------------------------------------------------
// Core Stage-1 Sync Engine
// ---------------------------------------------------------------------------

function buildInstallArgv(state, opts) {
  const argv = ['--yes', '--quiet', '--mine-merge', 'auto'];
  const ocSt = state?.harnesses?.openclaw;
  const rawActiveHarnesses = Object.entries(state?.harnesses ?? {})
    .filter(([h, rec]) => rec?.status !== 'failed' || h === 'grok-bot')
    .map(([h]) => h);
  const skipUnappliedOpenclawPlan = Boolean(ocSt?.config_plan && rawActiveHarnesses.length > 1);
  const activeHarnesses = skipUnappliedOpenclawPlan
    ? rawActiveHarnesses.filter((h) => h !== 'openclaw')
    : rawActiveHarnesses;
  if (activeHarnesses.length) argv.push('--harness', activeHarnesses.join(','));
  if (state?.harnesses?.hermes?.home) argv.push('--hermes-home', state.harnesses.hermes.home);
  if (state?.harnesses?.hermes?.resolver_only) argv.push('--resolver-only=hermes');
  const geminiHome = state?.harnesses?.gemini?.gemini_home ?? state?.harnesses?.gemini?.home;
  if (geminiHome) argv.push('--gemini-home', geminiHome);
  if (state?.harnesses?.pi?.agent_dir) argv.push('--pi-agent-dir', state.harnesses.pi.agent_dir);
  if (ocSt?.config_plan && !skipUnappliedOpenclawPlan) {
    argv.push('--config-plan');
    if (ocSt.planned_standalone_workspace) {
      argv.push('--openclaw-workspace', ocSt.planned_standalone_workspace);
    }
    if (ocSt.resolver_only) argv.push('--resolver-only=openclaw');
  } else if (!skipUnappliedOpenclawPlan && ocSt?.meta_skill_only && ocSt.standalone_workspace) {
    argv.push('--openclaw-workspace', ocSt.standalone_workspace, '--resolver-only=openclaw');
  } else if (ocSt?.resolver_only) {
    argv.push('--resolver-only=openclaw');
  } else if (ocSt?.standalone_workspace) {
    argv.push('--openclaw-workspace', ocSt.standalone_workspace, '--no-resolver-only=openclaw');
  }
  const gb = state?.harnesses?.['grok-bot'];
  if (gb) {
    if (gb.with_brain) {
      argv.push('--with-brain');
      if (gb.brain_adapter === 'mcp-bridge' && gb.brain_bridge) argv.push('--brain-bridge', gb.brain_bridge);
      else if (gb.brain_adapter === 'gbrain-remote') {
        if (gb.gbrain_root) argv.push('--gbrain-root', gb.gbrain_root);
        else if (gb.gbrain_bin) argv.push('--gbrain-bin', gb.gbrain_bin);
      }
    }
  }
  if (opts.standalone) argv.push('--standalone');
  if (opts.scheduled && isRemoteProfile(state)) argv.push('--allow-cached-remote');
  if (opts.noOpenclawIndex) argv.push('--no-openclaw-index');
  return argv;
}

function remoteGrantChangesSkillSet(state, capabilities, srcDir) {
  if (!isRemoteProfile(state) || !capabilities) return false;
  const modesPath = path.join(srcDir, 'brain-modes.json');
  const modes = fs.existsSync(modesPath) ? readJson(modesPath, null)?.skills ?? null : null;
  if (!modes) return false;
  const includeHostOnly = Boolean(state.include_host_only);
  const explicitSkills = new Set(Array.isArray(state.explicit_skills) ? state.explicit_skills : []);
  const prevCaps = state.remote_capabilities ?? null;
  const installed = Object.keys(state.skills ?? {});
  for (const name of installed) {
    if (!modes[name]) continue;
    const prevRes = prevCaps
      ? isSkillEligibleForProfile(name, modes[name], {
          profile: 'remote',
          remoteCaps: prevCaps,
          includeHostOnly,
          explicitSkills,
        })
      : { eligible: true };
    const nextRes = isSkillEligibleForProfile(name, modes[name], {
      profile: 'remote',
      remoteCaps: capabilities,
      includeHostOnly,
      explicitSkills,
    });
    if (prevRes.eligible && !nextRes.eligible) return true;
  }
  const prevSkipped = Array.isArray(state.remote_skipped) ? state.remote_skipped : [];
  for (const entry of prevSkipped) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (!name || !modes[name]) continue;
    const res = isSkillEligibleForProfile(name, modes[name], {
      profile: 'remote',
      remoteCaps: capabilities,
      includeHostOnly,
      explicitSkills,
    });
    if (res.eligible) return true;
  }
  return false;
}

function probeChannelTarget({ channel, origin, env }) {
  try {
    if (channel === 'main') {
      const commit = remoteBranchCommit(origin, 'main', env);
      if (!commit) {
        return { ok: false, reason: 'no-main-branch', commit: null, tag: null, manifestSha: null };
      }
      return { ok: true, kind: 'branch', branch: 'main', tag: null, commit, manifestSha: null };
    }
    const tags = remoteTags(origin, env, STABLE_TAG);
    if (!tags.stable) {
      return { ok: false, reason: 'no-stable-release', commit: null, tag: null, manifestSha: null };
    }
    const resolvedTag = stableName(tags, tags.stable.commit) ?? STABLE_TAG;
    const manifestTag = tags['manifest/' + resolvedTag] ?? null;
    return {
      ok: true,
      kind: 'release',
      branch: null,
      tag: resolvedTag,
      commit: tags.stable.commit,
      manifestSha: manifestTag?.object ?? null,
    };
  } catch (err) {
    if (classifyNetworkFailure(err)) {
      throw new GskillsError('GSKILLS_SYNC_OFFLINE', 'Could not reach gskills origin ' + origin + ': ' + (err.message ?? err), {
        cause: err,
        fix: 'Check network connectivity or origin settings, then retry.',
      });
    }
    throw err;
  }
}

function treeSupportsVerifiedSource(srcDir) {
  try {
    const mainFile = path.join(srcDir, 'lib', 'install', 'main.mjs');
    if (!fs.existsSync(path.join(srcDir, 'install.mjs')) || !fs.existsSync(mainFile)) return false;
    return fs.readFileSync(mainFile, 'utf8').includes('--verified-source');
  } catch {
    return false;
  }
}

function buildPendingQueue({
  paths,
  env,
  syncId,
  srcDir,
  stage1Result,
  syncState,
  includeShadowed,
  doc,
  compose,
}) {
  const sp = syncPaths(paths, env);
  const priorByKey = new Map();
  for (const prev of syncState.pending_queue ?? []) {
    const matchKind = prev.original_kind ?? prev.kind;
    const key = [prev.skill, matchKind, prev.yours_sha256 ?? '', prev.theirs_sha256 ?? ''].join('|');
    priorByKey.set(key, prev);
  }
  const preserveAttempts = (entry) => {
    const key = [entry.skill, entry.kind, entry.yours_sha256 ?? '', entry.theirs_sha256 ?? ''].join('|');
    const prev = priorByKey.get(key);
    // PR-1 hardening #9: preserve attempt count without incrementing during Stage-1
    // queue rebuilds; only failed Stage-2 dispatches increment attempts.
    const attempts = prev ? (prev.attempts ?? 0) : 0;
    if (attempts >= 2 && !entry.human_only) {
      return { ...entry, original_kind: entry.kind, kind: 'max_attempts_exceeded', human_only: true, attempts };
    }
    return { ...entry, attempts };
  };

  const queue = [];
  const stateNow = readJson(paths.state, null);
  let minePendingSet = null;
  if ((stage1Result?.prepared ?? []).length) {
    try {
      const mSkills = mine.status(paths, env, stateNow, { includeHost: false }).skills ?? [];
      minePendingSet = new Set(mSkills.filter((s) => s.pending_merge).map((s) => s.name));
    } catch {
      minePendingSet = null;
    }
  }

  for (const prep of stage1Result?.prepared ?? []) {
    if (prep.state === 'auto_merged') continue;
    const skill = prep.skill;
    const liveDir = path.join(paths.skills, skill);
    const theirsDir = path.join(srcDir, 'skills', skill);
    const stateKind = prep.state === 'clean'
      ? 'clean_merge_waiting'
      : prep.state === 'clash'
        ? 'merge_clash'
        : (prep.state === 'base-unknown' || prep.state === 'base_unknown')
          ? 'merge_base_unknown'
          : (prep.state === 'safety-blocked' || prep.state === 'safety_blocked')
            ? 'safety_blocked'
            : prep.state === 'needs_layer2_audit'
              ? 'needs_layer2_audit'
              : prep.state === 'refused' || prep.state === 'flagged' || prep.state === 'invalid'
                ? 'mine_refused'
                : 'merge_clash';
    const humanOnly = HUMAN_ONLY_KINDS.has(stateKind);
    let materialized = null;
    if ((stateKind === 'merge_clash' || stateKind === 'merge_base_unknown') && fs.existsSync(liveDir) && fs.existsSync(theirsDir)) {
      let baseDir = null;
      let tempBaseDir = null;
      try {
        const copies = findCopies(skill, { gskills: paths.gskills, env });
        if (copies.base && fs.existsSync(copies.base)) {
          baseDir = copies.base;
          if (copies.base_temporary) tempBaseDir = copies.base;
        }
      } catch {}
      try {
        materialized = materializeConflictWorkdir({
          workDir: path.join(sp.workDir, syncId),
          evidenceDir: path.join(sp.evidenceDir, syncId, skill),
          skill,
          mineDir: liveDir,
          baseDir,
          theirsDir,
        });
      } finally {
        if (tempBaseDir) rmForce(tempBaseDir);
      }
    }
    const yoursSha = materialized?.yours_sha256 ?? (fs.existsSync(liveDir) ? gskillsTreeDigest(liveDir) : null);
    const theirsSha = materialized?.theirs_sha256 ?? (fs.existsSync(theirsDir) ? gskillsTreeDigest(theirsDir) : null);
    queue.push(preserveAttempts({
      item_id: stateKind + ':' + skill,
      skill,
      kind: stateKind,
      human_only: humanOnly,
      mine_backed: minePendingSet === null ? true : minePendingSet.has(skill),
      sync_id: syncId,
      yours_sha256: yoursSha,
      yours_mode_digest: materialized?.yours_mode_sha256 ?? (fs.existsSync(liveDir) ? folderDigest(liveDir, true) : null),
      base_sha256: materialized?.base_sha256 ?? null,
      theirs_sha256: theirsSha,
      theirs_mode_digest: fs.existsSync(theirsDir) ? folderDigest(theirsDir, true) : null,
      work_dir: materialized?.work_dir ?? null,
      evidence_file: materialized?.evidence_dir ? path.join(materialized.evidence_dir, 'evidence.json') : null,
      clashes: prep.clashes?.length ? prep.clashes : (materialized?.merge?.conflicts ?? []),
      problems: prep.problems ?? [],
      findings: prep.findings ?? [],
    }));
  }

  for (const unsaved of stage1Result?.unsaved_edits ?? []) {
    const theirsDir = path.join(srcDir, 'skills', unsaved.skill);
    const liveDir = path.join(paths.skills, unsaved.skill);
    queue.push(preserveAttempts({
      item_id: 'unsaved_edit:' + unsaved.skill,
      skill: unsaved.skill,
      kind: 'unsaved_edit',
      human_only: true,
      sync_id: syncId,
      yours_sha256: fs.existsSync(liveDir) ? gskillsTreeDigest(liveDir) : null,
      theirs_sha256: fs.existsSync(theirsDir) ? gskillsTreeDigest(theirsDir) : null,
    }));
  }

  for (const refused of stage1Result?.save_first?.refused ?? []) {
    const skill = typeof refused === 'string' ? refused : refused.skill;
    if (!skill || queue.some((q) => q.skill === skill && q.kind === 'mine_refused')) continue;
    queue.push(preserveAttempts({
      item_id: 'mine_refused:' + skill,
      skill,
      kind: 'mine_refused',
      human_only: true,
      sync_id: syncId,
      reasons: refused.reasons ?? [],
    }));
  }

  if (includeShadowed) {
    for (const shadow of stage1Result?.host_shadowed ?? []) {
      const theirsDir = path.join(srcDir, 'skills', shadow.name);
      const theirsSha = fs.existsSync(theirsDir) ? gskillsTreeDigest(theirsDir) : null;
      if (theirsSha && syncState.acknowledged_shadows?.[shadow.name] === theirsSha) continue;
      queue.push(preserveAttempts({
        item_id: 'shadow_drift:' + shadow.name,
        skill: shadow.name,
        kind: 'shadow_drift',
        human_only: false,
        sync_id: syncId,
        theirs_sha256: theirsSha,
        host_dir: shadow.host_dir ?? null,
        diff: shadow.diff ?? null,
      }));
    }
  }

  if (doc?.status === 'error') {
    queue.push(preserveAttempts({
      item_id: 'doctor_error',
      skill: 'gskills-doctor',
      kind: 'doctor_error',
      human_only: true,
      sync_id: syncId,
      code: doc.code ?? 'GSKILLS_UNEXPECTED',
      message: doc.message ?? 'doctor reported error',
    }));
  } else if (doc?.status === 'mismatch') {
    let addedDocItem = false;
    for (const sk of (doc.skills ?? []).filter((x) => !['ok', 'mine', 'edit_retained', 'expected_skip', 'removed'].includes(x.outcome))) {
      if (queue.some((q) => q.skill === sk.name)) {
        addedDocItem = true;
        continue;
      }
      addedDocItem = true;
      queue.push(preserveAttempts({
        item_id: 'doctor_repairable:' + sk.name,
        skill: sk.name,
        kind: 'doctor_repairable',
        human_only: false,
        sync_id: syncId,
        code: sk.code ?? null,
        outcome: sk.outcome,
      }));
    }
    if (!addedDocItem) {
      queue.push(preserveAttempts({
        item_id: 'doctor_repairable:host',
        skill: 'gskills-doctor',
        kind: 'doctor_repairable',
        human_only: false,
        sync_id: syncId,
        code: doc.code ?? 'mismatch',
        outcome: 'mismatch',
      }));
    }
  }

  for (const w of compose?.warnings ?? []) {
    const sk = w.skill ?? 'compose';
    queue.push(preserveAttempts({
      item_id: 'compose_broken:' + sk + ':' + (w.code ?? 'warn'),
      skill: sk,
      kind: 'compose_broken',
      human_only: false,
      sync_id: syncId,
      code: w.code ?? null,
      message: w.message,
    }));
  }

  // Carry forward unresolved queue items for skills not evaluated or resolved by this sync
  // (excluding transient run-level items rebuilt above).
  const transientKinds = new Set(['sync_failing', 'dirty_checkout', 'runtime_held', 'doctor_repairable', 'doctor_error', 'compose_broken']);
  const handledSkills = new Set([
    ...(stage1Result?.added ?? []),
    ...(stage1Result?.updated ?? []),
    ...(stage1Result?.removed ?? []),
    ...(stage1Result?.auto_merged ?? []),
    ...(stage1Result?.prepared ?? []).map((p) => p.skill),
    ...(stage1Result?.unsaved_edits ?? []).map((u) => u.skill),
    ...queue.map((q) => q.skill),
  ]);
  const carried = [];
  for (const prev of syncState.pending_queue ?? []) {
    if (transientKinds.has(prev.kind)) continue;
    if (handledSkills.has(prev.skill)) continue;
    if (prev.skill && !stateNow?.skills?.[prev.skill] && !fs.existsSync(path.join(paths.skills, prev.skill))) continue;
    carried.push({ ...prev });
  }
  for (const item of reconcileMinePendingQueue(paths, env, stateNow, carried)) {
    queue.push(item);
  }
  return queue;
}

function recordScheduledFailure(paths, env, syncId, err, { now = Date.now(), exitCode = EXIT_ERROR } = {}) {
  const code = err instanceof GskillsError ? err.code : 'GSKILLS_SYNC_FAILING';
  const next = updateSyncState(paths, env, (s) => {
    s.last_sync_id = syncId;
    s.last_checked_at = new Date(now).toISOString();
    s.last_status = 'error';
    s.consecutive_failures = (s.consecutive_failures ?? 0) + 1;
    const backoffMs = Math.min(6 * 3600_000, 15 * 60_000 * Math.pow(2, Math.max(0, s.consecutive_failures - 1)));
    s.backoff_until = new Date(now + backoffMs).toISOString();
    if (s.consecutive_failures >= 3 || isSyncStale(s, { now }).stale) {
      if (!s.pending_queue.some((q) => q.kind === 'sync_failing')) {
        s.pending_queue.push({
          item_id: 'sync_failing',
          skill: 'gskills-sync',
          kind: 'sync_failing',
          human_only: false,
          code,
          message: err?.message ?? String(err),
          attempts: s.consecutive_failures,
        });
      }
    }
    return s;
  });
  const stale = next.consecutive_failures >= 3 || isSyncStale(next, { now }).stale;
  finishRunLog(paths, env, syncId, {
    ok: false,
    summary: code + ': ' + (err?.message ?? String(err)).slice(0, 140),
    errors: 1,
    code,
    exit_code: stale ? exitCode : EXIT_OK,
    status: 'error',
    now,
  });
  return { next, stale };
}

async function runStage1Sync(opts, { paths, appDir, env, json, log }) {
  if (!opts.check && !opts.dryRun && deferForRollback(paths, opts, json, log)) return EXIT_OK;
  if (opts.dispatch) {
    throw new GskillsError('GSKILLS_SYNC_NO_ADAPTER', 'Stage-2 LLM dispatch (--dispatch) is not enabled in this Stage-1 core runtime. Run deterministic Stage-1 sync instead.', {
      fix: homeCommand(paths, env, 'sync'),
    });
  }
  const st = loadInstalledState(paths);
  if (st.all_harnesses_detached === true && !Object.keys(st.harnesses ?? {}).length) {
    const msg = 'All harnesses have been detached from ' + paths.gskills + '; skipping sync (re-run install.mjs --harness <id> to re-attach a harness).';
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: opts.check ? 'sync --check' : opts.dryRun ? 'sync --dry-run' : 'sync',
        status: 'no_harnesses',
        exit_code: EXIT_OK,
        message: msg,
        side_effects: 'none',
        data: { all_harnesses_detached: true },
      })));
      return EXIT_OK;
    }
    log(msg);
    return EXIT_OK;
  }
  const receipt = readJson(paths.receipt, null);
  const initialSyncState = readSyncState(paths, env);
  const originInfo = resolveEffectiveOrigin({
    cliOrigin: opts.origin,
    env,
    syncConfig: initialSyncState.config,
    receipt,
  });
  const effectiveChannel = opts.adoptChannel ?? opts.channel ?? initialSyncState.config.channel ?? 'stable';
  if (effectiveChannel === 'main' && opts.expectManifest) {
    throw new GskillsError('GSKILLS_USAGE', '--expect-manifest is only supported on --channel stable (branch sources do not ship a release manifest).', {
      fix: homeCommand(paths, env, 'sync --channel main'),
    });
  }
  const installedCommit = receipt?.source?.commit ?? null;
  const pinState = isCommitPinnedReceipt(receipt);
  const readOnly = Boolean(opts.check || opts.dryRun);
  const unfinishedJournal = skipAutomaticWrites(paths);
  const now = Date.now();

  // ---------------- READ-ONLY FAST PATH (--check / --dry-run) ----------------
  if (readOnly) {
    if (originInfo.local && !originInfo.exists) {
      throw staleOriginError(paths, env, originInfo);
    }
    if (receipt?.source?.kind === 'checkout' && receipt.source.dirty && !opts.adoptChannel && !initialSyncState.config.track_channel_explicit) {
      const fix = homeCommand(paths, env, 'sync --adopt-channel ' + effectiveChannel);
      const msg = 'Install came from a dirty git checkout; refusing unattended sync without --adopt-channel.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: opts.check ? 'sync --check' : 'sync --dry-run',
          status: 'dirty_checkout',
          exit_code: EXIT_HUMAN_ONLY,
          code: 'GSKILLS_SYNC_DIRTY_CHECKOUT',
          message: msg,
          fix,
          side_effects: 'none',
          data: { origin: originInfo.origin, channel: effectiveChannel, installed_commit: installedCommit },
        })));
        return EXIT_HUMAN_ONLY;
      }
      log(msg + ' Fix: ' + fix);
      return EXIT_HUMAN_ONLY;
    }

    const probe = probeChannelTarget({ channel: effectiveChannel, origin: originInfo.origin, env });
    if (!probe.ok) {
      const msg = originInfo.origin + ' has no ' + effectiveChannel + ' target (' + probe.reason + ').';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: opts.check ? 'sync --check' : 'sync --dry-run',
          status: 'stale',
          exit_code: EXIT_OK,
          code: null,
          message: msg,
          side_effects: 'none',
          data: { origin: originInfo.origin, origin_source: originInfo.source, channel: effectiveChannel, reason: probe.reason },
        })));
        return EXIT_OK;
      }
      log(msg);
      return EXIT_OK;
    }

    if (opts.expectCommit && opts.expectCommit !== probe.commit) {
      throw new GskillsError(
        'GSKILLS_RELEASE_DIGEST_MISMATCH',
        (effectiveChannel === 'main' ? 'Branch main' : 'Release ' + (probe.tag ?? STABLE_TAG)) +
          ' at ' + originInfo.origin + ' points to ' + probe.commit + ', not expected commit ' + opts.expectCommit + '.',
        {
          fix: homeCommand(paths, env, 'sync --check --channel ' + effectiveChannel),
          context: {
            operation: 'git ls-remote',
            origin: originInfo.origin,
            ...(effectiveChannel === 'main' ? { branch: 'main' } : { tag: probe.tag ?? STABLE_TAG }),
            expected: opts.expectCommit,
            actual: probe.commit,
          },
        },
      );
    }
    if (effectiveChannel === 'stable' && opts.expectManifest) {
      const verified = fetchVerifiedTree({
        tag: probe.tag ?? STABLE_TAG,
        origin: originInfo.origin,
        expectCommit: opts.expectCommit ?? probe.commit,
        expectManifest: opts.expectManifest,
        allowIncompatible: true,
        env,
        log: () => {},
      });
      verified.cleanup();
    }

    const wantFrozen = Boolean(opts.noRuntimeUpgrade || (opts.scheduled && effectiveChannel === 'main' && !opts.allowRuntimeUpgradeOnMain));
    const runtimeCatchupPending = Boolean(
      !wantFrozen &&
      initialSyncState.pending_runtime_upgrade &&
      initialSyncState.pending_runtime_upgrade.commit === probe.commit
    );
    const sameCommit = Boolean(installedCommit && installedCommit === probe.commit && !runtimeCatchupPending && !unfinishedJournal && !initialSyncState.in_progress_sync_id);
    let relation = (installedCommit && installedCommit === probe.commit) ? 'same' : 'unknown';
    if (installedCommit && installedCommit !== probe.commit && !opts.allowDowngrade && !opts.adoptChannel) {
      relation = compareAncestry({ origin: originInfo.origin, fromCommit: installedCommit, toCommit: probe.commit, env }).relation;
    }
    const heldCommit = initialSyncState.rollback_hold?.blocked_commit ?? initialSyncState.rollback_hold?.commit ?? null;
    const heldByRollback = Boolean(heldCommit && heldCommit === probe.commit);
    const ahead = relation === 'descendant' && !opts.allowDowngrade && !opts.adoptChannel;
    const ancestryUnknown = Boolean(installedCommit && installedCommit !== probe.commit && !opts.allowDowngrade && !opts.adoptChannel && relation === 'diverged_or_unknown');
    const updateAvailable = !sameCommit && !ahead && !ancestryUnknown && !heldByRollback;
    const statusWord = sameCommit
      ? 'up_to_date'
      : ahead
        ? 'ahead'
        : ancestryUnknown
          ? 'ancestry_unknown'
          : heldByRollback
            ? 'held_by_rollback'
            : 'update_available';
    const exitCode = opts.check && updateAvailable ? EXIT_UPDATE_AVAILABLE : EXIT_OK;
    const syncCmd = syncCommandFor({
      origin: originInfo.origin,
      channel: effectiveChannel,
      expectCommit: null,
      homeCmd: (sub) => homeCommand(paths, env, sub),
    });
    const pinnedSyncCmd = syncCommandFor({
      origin: originInfo.origin,
      channel: effectiveChannel,
      expectCommit: probe.commit,
      homeCmd: (sub) => homeCommand(paths, env, sub),
    });
    const msg = statusWord === 'up_to_date'
      ? 'gskills is up to date on ' + effectiveChannel + ' (' + (probe.tag ? probe.tag + ' @ ' : '') + probe.commit.slice(0, 12) + ').'
      : statusWord === 'ahead'
        ? 'Installed commit ' + installedCommit.slice(0, 12) + ' is ahead of ' + effectiveChannel + ' (' + probe.commit.slice(0, 12) + '); skipping downgrade.'
        : statusWord === 'ancestry_unknown'
          ? 'Cannot confirm ' + probe.commit.slice(0, 12) + ' is a forward update from installed commit ' + installedCommit.slice(0, 12) + '; pass --allow-downgrade or --adopt-channel ' + effectiveChannel + ' to override.'
          : statusWord === 'held_by_rollback'
            ? 'Target ' + probe.commit.slice(0, 12) + ' is held by rollback; pass --clear-hold to re-apply.'
            : runtimeCatchupPending
              ? 'Frozen runtime catch-up available on ' + effectiveChannel + ' (' + (probe.tag ? probe.tag + ' @ ' : '') + probe.commit.slice(0, 12) + ').'
              : 'Update available on ' + effectiveChannel + ': ' + (probe.tag ? probe.tag + ' @ ' : '') + probe.commit.slice(0, 12) + ' (installed: ' + (installedCommit ? installedCommit.slice(0, 12) : 'unknown') + ').';
    if (json) {
      log(JSON.stringify(syncEnvelope({
        command: opts.check ? 'sync --check' : 'sync --dry-run',
        status: statusWord,
        exit_code: exitCode,
        message: msg,
        fix: updateAvailable ? syncCmd : (heldByRollback ? homeCommand(paths, env, 'sync --clear-hold') : null),
        side_effects: 'none',
        data: {
          origin: originInfo.origin,
          origin_source: originInfo.source,
          channel: effectiveChannel,
          installed_commit: installedCommit,
          target_commit: probe.commit,
          target_tag: probe.tag,
          relation,
          pin_state: pinState,
          rollback_hold: initialSyncState.rollback_hold,
          sync_command: syncCmd,
          pinned_sync_command: pinnedSyncCmd,
        },
      })));
      return exitCode;
    }
    log((opts.dryRun ? 'Dry run: ' : '') + msg);
    if (updateAvailable) log('  Sync: ' + syncCmd);
    return exitCode;
  }

  // ---------------- MUTATING STAGE-1 SYNC PATH ----------------
  const syncId = newSyncId();
  let lock = null;
  try {
    lock = acquireSyncLock(paths, env, {
      mode: opts.scheduled ? 'scheduled' : 'sync',
      homeCmd: (sub) => homeCommand(paths, env, sub),
    });
  } catch (err) {
    if (opts.scheduled && err instanceof GskillsError && err.code === 'GSKILLS_SYNC_LOCK_BUSY') {
      startRunLog(paths, env, syncId, now);
      const stale = isSyncStale(initialSyncState, { now }).stale;
      finishRunLog(paths, env, syncId, {
        ok: true,
        summary: 'skipped_lock',
        errors: 0,
        code: 'GSKILLS_SYNC_LOCK_BUSY',
        exit_code: EXIT_OK,
        status: 'skipped_lock',
        now,
      });
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: 'skipped_lock',
          exit_code: stale ? EXIT_ERROR : EXIT_OK,
          code: 'GSKILLS_SYNC_LOCK_BUSY',
          message: err.message,
          fix: err.fix,
          side_effects: 'none',
          data: { stale },
        })));
      }
      return stale ? EXIT_ERROR : EXIT_OK;
    }
    throw err;
  }

  try {
    if (deferForRollback(paths, opts, json, log)) return EXIT_OK;
    // Scheduled exponential backoff guard (does not advance last_success_at).
    if (opts.scheduled && initialSyncState.backoff_until && now < Date.parse(initialSyncState.backoff_until)) {
      startRunLog(paths, env, syncId, now);
      const stale = isSyncStale(initialSyncState, { now }).stale;
      finishRunLog(paths, env, syncId, {
        ok: false,
        summary: 'skipped_backoff',
        errors: 0,
        exit_code: stale ? EXIT_ERROR : EXIT_OK,
        status: 'skipped_backoff',
        now,
      });
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: 'skipped_backoff',
          exit_code: stale ? EXIT_ERROR : EXIT_OK,
          message: 'Skipped scheduled sync during failure backoff until ' + initialSyncState.backoff_until + '.',
          side_effects: 'none',
          data: { backoff_until: initialSyncState.backoff_until, stale },
        })));
      }
      return stale ? EXIT_ERROR : EXIT_OK;
    }

    startRunLog(paths, env, syncId, now);

    // Uninstall race guard: re-verify installed state under sync.lock.
    if (!fs.existsSync(paths.state)) {
      finishRunLog(paths, env, syncId, { ok: false, summary: 'not_installed', errors: 1, code: 'GSKILLS_NOT_INSTALLED', exit_code: EXIT_ERROR, status: 'not_installed', now });
      throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills home ' + paths.gskills + ' was uninstalled.', { fix: 'install.mjs' });
    }

    if (opts.clearHold) {
      updateSyncState(paths, env, (s) => { s.rollback_hold = null; return s; });
    }
    if (opts.adoptChannel) {
      updateSyncState(paths, env, (s) => {
        s.config.channel = opts.adoptChannel;
        s.config.track_channel_explicit = true;
        return s;
      });
    }
    let syncState = readSyncState(paths, env);

    // Stale local origin check.
    if (originInfo.local && !originInfo.exists) {
      const err = staleOriginError(paths, env, originInfo);
      if (opts.scheduled) {
        const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode: EXIT_ERROR });
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'error',
            exit_code: stale ? EXIT_ERROR : EXIT_OK,
            code: err.code,
            message: err.message,
            fix: err.fix,
            side_effects: 'none',
            data: { stale },
          })));
        }
        return stale ? EXIT_ERROR : EXIT_OK;
      }
      finishRunLog(paths, env, syncId, { ok: false, summary: err.code, errors: 1, code: err.code, exit_code: EXIT_ERROR, status: 'error', now });
      throw err;
    }

    // Dirty checkout guard (exit 6, human-only).
    if (receipt?.source?.kind === 'checkout' && receipt.source.dirty && !opts.adoptChannel && !syncState.config.track_channel_explicit) {
      const fix = homeCommand(paths, env, 'sync --adopt-channel ' + effectiveChannel);
      updateSyncState(paths, env, (s) => {
        s.last_sync_id = syncId;
        s.last_checked_at = new Date(now).toISOString();
        s.last_status = 'human_only';
        if (!s.pending_queue.some((q) => q.kind === 'dirty_checkout')) {
          s.pending_queue.push({
            item_id: 'dirty_checkout',
            skill: 'gskills-checkout',
            kind: 'dirty_checkout',
            human_only: true,
            sync_id: syncId,
            attempts: 0,
          });
        }
        return s;
      });
      finishRunLog(paths, env, syncId, { ok: false, summary: 'dirty_checkout', errors: 1, code: 'GSKILLS_SYNC_DIRTY_CHECKOUT', exit_code: EXIT_HUMAN_ONLY, status: 'human_only', now });
      const msg = 'Installed from a dirty git checkout; refusing unattended sync without --adopt-channel.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: 'human_only',
          exit_code: EXIT_HUMAN_ONLY,
          code: 'GSKILLS_SYNC_DIRTY_CHECKOUT',
          message: msg,
          fix,
          side_effects: 'none',
          data: { origin: originInfo.origin, channel: effectiveChannel },
        })));
        return EXIT_HUMAN_ONLY;
      }
      throw new GskillsError('GSKILLS_SYNC_DIRTY_CHECKOUT', msg, { fix });
    }

    // Probe target commit.
    let probe;
    try {
      probe = probeChannelTarget({ channel: effectiveChannel, origin: originInfo.origin, env });
    } catch (err) {
      const code = err instanceof GskillsError ? err.code : 'GSKILLS_SYNC_OFFLINE';
      const exitCode = code === 'GSKILLS_SYNC_OFFLINE' ? EXIT_OFFLINE : EXIT_ERROR;
      if (opts.scheduled) {
        const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode });
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'offline',
            exit_code: stale ? exitCode : EXIT_OK,
            code,
            message: err.message,
            fix: err.fix ?? null,
            side_effects: 'none',
            data: { stale },
          })));
        }
        return stale ? exitCode : EXIT_OK;
      }
      finishRunLog(paths, env, syncId, { ok: false, summary: code, errors: 1, code, exit_code: exitCode, status: 'error', now });
      throw err;
    }

    if (!probe.ok) {
      const msg = originInfo.origin + ' has no ' + effectiveChannel + ' release (' + probe.reason + ').';
      updateSyncState(paths, env, (s) => {
        s.last_sync_id = syncId;
        s.last_checked_at = new Date(now).toISOString();
        s.last_status = 'stale';
        return s;
      });
      finishRunLog(paths, env, syncId, { ok: true, summary: probe.reason, errors: 0, exit_code: EXIT_OK, status: 'stale', now });
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: 'stale',
          exit_code: EXIT_OK,
          message: msg,
          side_effects: 'none',
          data: { origin: originInfo.origin, channel: effectiveChannel, reason: probe.reason },
        })));
        return EXIT_OK;
      }
      log(msg);
      return EXIT_OK;
    }

    // Fail closed when --expect-commit on main does not match the probed tip of main
    // BEFORE ancestry, rollback-hold, soak, or idle checks so an older --expect-commit
    // can never bypass no-downgrade/rollback guards.
    if (effectiveChannel === 'main' && opts.expectCommit && opts.expectCommit !== probe.commit) {
      const err = new GskillsError(
        'GSKILLS_RELEASE_DIGEST_MISMATCH',
        'Branch main at ' + originInfo.origin + ' points to ' + probe.commit + ', not expected commit ' + opts.expectCommit + '.',
        {
          fix: homeCommand(paths, env, 'sync --check --channel main'),
          context: { operation: 'git ls-remote', origin: originInfo.origin, branch: 'main', expected: opts.expectCommit, actual: probe.commit },
        },
      );
      if (opts.scheduled) {
        const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode: EXIT_ERROR });
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'error',
            exit_code: stale ? EXIT_ERROR : EXIT_OK,
            code: err.code,
            message: err.message,
            fix: err.fix,
            side_effects: 'none',
            data: { stale },
          })));
        }
        return stale ? EXIT_ERROR : EXIT_OK;
      }
      finishRunLog(paths, env, syncId, { ok: false, summary: err.code, errors: 1, code: err.code, exit_code: EXIT_ERROR, status: 'error', now });
      throw err;
    }

    // Pinned or legacy-ambiguous install, or check-only mode on scheduled run: probe only, never mutate.
    const scheduledCheckOnly = Boolean(
      opts.scheduled && (
        syncState.config.mode === 'check-only' ||
        (pinState !== 'unpinned' && !syncState.config.track_channel_explicit)
      )
    );
    if (scheduledCheckOnly) {
      const updateAvailable = Boolean(!installedCommit || installedCommit !== probe.commit);
      updateSyncState(paths, env, (s) => {
        s.last_sync_id = syncId;
        s.last_checked_at = new Date(now).toISOString();
        s.last_success_at = new Date(now).toISOString();
        s.consecutive_failures = 0;
        s.backoff_until = null;
        s.last_status = updateAvailable ? 'pinned_update_available' : 'up_to_date';
        s.pending_queue = s.pending_queue.filter((q) => q.kind !== 'sync_failing');
        return s;
      });
      finishRunLog(paths, env, syncId, {
        ok: true,
        summary: updateAvailable ? 'pinned_update_available' : 'up_to_date',
        errors: 0,
        exit_code: EXIT_OK,
        status: updateAvailable ? 'pinned_update_available' : 'up_to_date',
        now,
      });
      const msg = updateAvailable
        ? 'Check-only sync (' + (pinState === 'pinned' ? 'pinned install' : 'mode=check-only') + '): ' + probe.commit.slice(0, 12) + ' is available. Opt in with: ' + homeCommand(paths, env, 'sync config --channel ' + effectiveChannel)
        : 'Check-only sync: up to date at ' + probe.commit.slice(0, 12) + '.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: updateAvailable ? 'pinned_update_available' : 'up_to_date',
          exit_code: EXIT_OK,
          message: msg,
          fix: updateAvailable ? homeCommand(paths, env, 'sync config --channel ' + effectiveChannel) : null,
          side_effects: 'none',
          data: { origin: originInfo.origin, channel: effectiveChannel, installed_commit: installedCommit, target_commit: probe.commit, pin_state: pinState },
        })));
        return EXIT_OK;
      }
      log(msg);
      return EXIT_OK;
    }

    // Rollback hold check.
    const activeHoldCommit = syncState.rollback_hold?.blocked_commit ?? syncState.rollback_hold?.commit ?? null;
    if (activeHoldCommit && activeHoldCommit === probe.commit && !opts.clearHold) {
      updateSyncState(paths, env, (s) => {
        s.last_sync_id = syncId;
        s.last_checked_at = new Date(now).toISOString();
        s.last_success_at = new Date(now).toISOString();
        s.consecutive_failures = 0;
        s.backoff_until = null;
        s.last_status = 'held_by_rollback';
        return s;
      });
      finishRunLog(paths, env, syncId, { ok: true, summary: 'held_by_rollback', errors: 0, exit_code: EXIT_OK, status: 'held_by_rollback', now });
      const msg = 'Target commit ' + probe.commit.slice(0, 12) + ' is held by rollback. Pass --clear-hold to re-apply.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: 'held_by_rollback',
          exit_code: EXIT_OK,
          message: msg,
          fix: homeCommand(paths, env, 'sync --clear-hold'),
          side_effects: 'none',
          data: { rollback_hold: syncState.rollback_hold, target_commit: probe.commit },
        })));
        return EXIT_OK;
      }
      log(msg);
      return EXIT_OK;
    }

    // Auto-heal stale OpenClaw host roots when safe (same real OpenClaw install
    // or migrated path pointing at this gskills home), never mutating unrelated setups.
    let hostRootsHeal = null;
    if (st.harnesses?.openclaw) {
      try {
        hostRootsHeal = mine.autoHealHostRoots(paths, env, st);
      } catch {}
    }

    const runDiscoveryPass = (liveSt, currentSyncCfg) => {
      try {
        const found = discoverSkillCandidates(paths, liveSt, env, currentSyncCfg);
        const adopted = [];
        if ((opts.adoptDiscovered || currentSyncCfg?.auto_adopt_discovered === true) && found.candidates.length) {
          for (const cand of found.candidates.filter((c) => !c.staging)) {
            const staged = stageNormalizedCandidate(cand);
            if (!staged.ok) continue;
            try {
              const res = mine.addLocalOnlySkill(paths, env, {
                sourcePath: staged.stageDir,
                as: cand.skill,
                preserveJournal: true,
                noOpenclawIndex: Boolean(opts.noOpenclawIndex),
              });
              adopted.push({ skill: cand.skill, commit: res?.commit ?? null });
            } catch {} finally {
              rmForce(staged.tmpRoot);
            }
          }
        }
        const adoptedSet = new Set(adopted.map((a) => a.skill));
        const remaining = found.candidates.filter((c) => !adoptedSet.has(c.skill));
        return { roots_scanned: Array.isArray(found.roots) ? found.roots.length : 0, candidates: remaining, adopted };
      } catch {
        return { roots_scanned: 0, candidates: [], adopted: [] };
      }
    };

    // PR-1 hardening #3: if a prior sync completed install.mjs for probe.commit
    // and crashed before persisting pending_queue, resume queue construction from
    // stage1-result.json instead of re-running install.mjs (preserving rollback journal).
    if (
      syncState.in_progress_sync_id &&
      syncState.in_progress_commit === probe.commit &&
      installedCommit === probe.commit &&
      !skipAutomaticWrites(paths) &&
      isValidSyncId(syncState.in_progress_sync_id)
    ) {
      const prevSyncId = syncState.in_progress_sync_id;
      const prevResultFile = path.join(syncPaths(paths, env).workDir, prevSyncId, 'stage1-result.json');
      const prevStage1 = readJson(prevResultFile, null);
      if (prevStage1 && typeof prevStage1 === 'object' && typeof prevStage1.journal_id === 'string') {
        const liveState = readJson(paths.state, st);
        const resumeSrcDir = fs.existsSync(paths.app) ? paths.app : appDir;
        const doc = claude.applyClaudePluginDoctor(doctor(paths, env), paths, liveState, env);
        const compose = checkInstalledComposeClosure(paths, liveState, { appDir: resumeSrcDir, env });
        const resumedQueue = buildPendingQueue({
          paths,
          env,
          syncId: prevSyncId,
          srcDir: resumeSrcDir,
          stage1Result: prevStage1,
          syncState,
          includeShadowed: opts.includeShadowed,
          doc,
          compose,
        });
        const disc = runDiscoveryPass(liveState, syncState.config);
        const next = updateSyncState(paths, env, (s) => {
          const liveAck = s.acknowledged_shadows ?? {};
          const filtered = resumedQueue.filter((q) => !(q.kind === 'shadow_drift' && liveAck[q.skill] && liveAck[q.skill] === q.theirs_sha256));
          s.last_sync_id = prevSyncId;
          s.in_progress_sync_id = null;
          s.in_progress_commit = null;
          s.last_checked_at = new Date(now).toISOString();
          s.last_synced_at = new Date(now).toISOString();
          s.last_success_at = new Date(now).toISOString();
          s.consecutive_failures = 0;
          s.backoff_until = null;
          s.pending_queue = filtered;
          const ag = filtered.filter((q) => !q.human_only).length;
          const hu = filtered.filter((q) => q.human_only).length;
          s.last_status = ag > 0 ? 'needs_agent' : hu > 0 ? 'human_only' : 'clean';
          if (prevStage1.openclaw_index_pending) s.openclaw_index_pending = true;
          return s;
        });
        if (!next.pending_queue.length) {
          try { clearKinds(paths.gskills, ['sync']); } catch {}
        }
        const agentCount = next.pending_queue.filter((q) => !q.human_only).length;
        const humanCount = next.pending_queue.filter((q) => q.human_only).length;
        const exitCode = agentCount > 0 ? EXIT_AGENT_QUEUE : humanCount > 0 ? EXIT_HUMAN_ONLY : EXIT_OK;
        finishRunLog(paths, env, prevSyncId, { ok: true, summary: 'resumed_' + next.last_status, errors: next.pending_queue.length, exit_code: exitCode, status: next.last_status, now });
        const requestedPinAlreadyRecorded = (() => {
          if (!opts.expectCommit && !opts.expectManifest) return true;
          const liveRec = readJson(paths.receipt, null);
          const recSrc = liveRec?.source;
          if (!recSrc?.commit_pinned) return false;
          if (opts.expectCommit && recSrc.commit !== opts.expectCommit) return false;
          const recManifestSha = typeof recSrc.manifest_sha256 === 'string'
            ? recSrc.manifest_sha256.trim().toLowerCase()
            : typeof liveRec?.manifest_sha256 === 'string'
              ? liveRec.manifest_sha256.trim().toLowerCase()
              : null;
          if (opts.expectManifest && recManifestSha !== String(opts.expectManifest).trim().toLowerCase()) return false;
          return true;
        })();
        if (!requestedPinAlreadyRecorded) {
          // Prior crashed sync was unpinned or pinned differently; recovery is now complete,
          // so fall through to verify and record the newly requested pin instead of returning early.
          syncState = next;
        } else {
          if (opts.expectCommit || opts.expectManifest) {
            updateSyncState(paths, env, (s) => { s.config.track_channel_explicit = false; return s; });
          }
          const msg = 'Resumed post-install sync queue from ' + prevSyncId + ' without overwriting rollback journal (' + next.pending_queue.length + ' queued).';
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: prevSyncId,
            status: next.last_status,
            exit_code: exitCode,
            message: msg,
            side_effects: 'applied',
            data: {
              resumed: true,
              commit: probe.commit,
              pending_queue: next.pending_queue,
              host_roots_healed: Boolean(hostRootsHeal?.healed),
              discovered_count: disc.candidates.length,
              adopted_discovered: disc.adopted,
            },
          })));
          return exitCode;
        }
          log(msg);
          return exitCode;
        }
      }
    }

    // Fast idle path: commit matches AND no frozen runtime catch-up is pending
    // (and the operator did not explicitly request pinning this commit/manifest).
    const runtimeFrozenRequested = Boolean(
      opts.noRuntimeUpgrade || (opts.scheduled && effectiveChannel === 'main' && !opts.allowRuntimeUpgradeOnMain)
    );
    const runtimeCatchupPending = Boolean(
      !runtimeFrozenRequested &&
      syncState.pending_runtime_upgrade &&
      syncState.pending_runtime_upgrade.commit === probe.commit
    );
    const explicitPinRequested = Boolean(opts.expectCommit || opts.expectManifest);
    const profileSwitchRequested = Boolean(opts.standalone && !isStandaloneProfile(st));
    let remoteSyncStatus = null;
    let remoteGrantReconcile = false;
    const sameCommitIdleCandidate = Boolean(
      installedCommit && installedCommit === probe.commit && !runtimeCatchupPending && !explicitPinRequested && !profileSwitchRequested && !skipAutomaticWrites(paths) && !syncState.in_progress_sync_id
    );
    if (sameCommitIdleCandidate && isRemoteProfile(st) && !opts.dryRun && (st.remote_probe === 'unverified' || opts.scheduled)) {
      const probeSrcDir = fs.existsSync(paths.app) ? paths.app : appDir;
      let rp;
      try {
        rp = reprobeRemoteForSync(paths, st, env, {
          srcDir: probeSrcDir,
          scheduled: opts.scheduled,
          log: json || opts.quiet ? () => {} : log,
        });
      } catch (err) {
        const code = err instanceof GskillsError ? err.code : 'GSKILLS_REMOTE_PROBE_FAILED';
        const exitCode = EXIT_ERROR;
        if (opts.scheduled) {
          const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode });
          if (json) {
            log(JSON.stringify(syncEnvelope({
              command: 'sync',
              sync_id: syncId,
              status: 'error',
              exit_code: stale ? exitCode : EXIT_OK,
              code,
              message: err?.message ?? String(err),
              fix: err?.fix ?? null,
              side_effects: 'none',
              data: { stale },
            })));
          }
          return stale ? exitCode : EXIT_OK;
        }
        finishRunLog(paths, env, syncId, { ok: false, summary: code, errors: 1, code, exit_code: exitCode, status: 'error', now });
        throw err;
      }
      if (rp.ok && rp.probeResult) {
        remoteGrantReconcile = remoteGrantChangesSkillSet(st, rp.probeResult.capabilities, probeSrcDir);
        if (!remoteGrantReconcile) {
          const safeReal = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
          const unlockInstall = takeLock(paths);
          try {
            if (fs.existsSync(paths.state)) {
              const liveState = readJson(paths.state, null);
              const concurrentChange = !liveState
                || !isRemoteProfile(liveState)
                || (st.installed_at && liveState.installed_at && liveState.installed_at !== st.installed_at)
                || (st.gbrain_bin && liveState.gbrain_bin && safeReal(liveState.gbrain_bin) !== safeReal(st.gbrain_bin));
              if (!concurrentChange) {
                const statePre = fileDigest(paths.state);
                const updated = {
                  ...liveState,
                  gbrain_bin: Object.hasOwn(rp.probeResult, 'gbrain_bin') ? rp.probeResult.gbrain_bin : (liveState.gbrain_bin ?? null),
                  gbrain_root: Object.hasOwn(rp.probeResult, 'gbrain_root') ? rp.probeResult.gbrain_root : (liveState.gbrain_root ?? null),
                  remote_probe: rp.probeResult.probe,
                  remote_transport: rp.probeResult.transport,
                  remote_connection_id: Object.hasOwn(rp.probeResult, 'remote_connection_id') ? rp.probeResult.remote_connection_id : (liveState.remote_connection_id ?? null),
                  remote_receipt_id: Object.hasOwn(rp.probeResult, 'remote_receipt_id') ? rp.probeResult.remote_receipt_id : (liveState.remote_receipt_id ?? null),
                  remote_capabilities: rp.probeResult.capabilities,
                };
                writeJson(paths.state, updated, 0o600);
                restamp(paths, paths.state, statePre, fileDigest(paths.state));
                Object.assign(st, updated);
                remoteSyncStatus = { reprobed: true, probe: updated.remote_probe, reused_cached: false };
                if (rp.wasUnverified) {
                  const catalogPre = new Map();
                  for (const h of Object.keys(updated.harnesses ?? {})) {
                    const rec = updated.harnesses[h];
                    if (!rec || rec.status === 'failed') continue;
                    const isLocalHarness = (h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback') || Boolean(rec.resolver_only) || h === 'gemini' || h === 'pi';
                    if (!isLocalHarness && !usesLocalResolver(updated)) continue;
                    const catalog = rec.catalog ?? catalogFor(h, updated);
                    if (!catalog) continue;
                    const idxState = isLocalHarness ? { ...updated, resolver_state_root: paths.gskills } : updated;
                    const catDir = path.join(resolverRuntime(paths, idxState, env).paths.stateRoot, 'skill-index', catalog);
                    const stCat = fs.lstatSync(catDir, { throwIfNoEntry: false });
                    if (stCat && !stCat.isSymbolicLink()) catalogPre.set(catDir, pathDigest(catDir));
                  }
                  const reindexResults = await reindexStandaloneCatalogs(paths, env, { lock: false });
                  const failedCatalogs = Array.isArray(reindexResults) ? reindexResults.filter((r) => r && r.ok === false) : [];
                  for (const [catDir, preDigest] of catalogPre) {
                    const stAfter = fs.lstatSync(catDir, { throwIfNoEntry: false });
                    if (stAfter && !stAfter.isSymbolicLink()) restamp(paths, catDir, preDigest, pathDigest(catDir));
                  }
                  if (failedCatalogs.length) {
                    const retryPre = fileDigest(paths.state);
                    const retryState = { ...updated, remote_probe: 'unverified' };
                    writeJson(paths.state, retryState, 0o600);
                    restamp(paths, paths.state, retryPre, fileDigest(paths.state));
                    Object.assign(st, retryState);
                    remoteSyncStatus = {
                      reprobed: true,
                      probe: 'unverified',
                      reused_cached: false,
                      reindex_failed: failedCatalogs.map((f) => f.catalog ?? f.harness ?? 'unknown'),
                    };
                  }
                }
              } else {
                remoteSyncStatus = { reprobed: false, skipped_concurrent_change: true };
              }
            }
          } finally {
            unlockInstall();
          }
        }
      } else if (rp.reused_cached) {
        remoteSyncStatus = { reprobed: false, probe: st.remote_probe ?? 'verified', reused_cached: true, warning: rp.warning ?? null };
      }
    }
    if (sameCommitIdleCandidate && !remoteGrantReconcile) {
      let linkedSync = { materialized: [], updated: [], removed: [], repaired_symlinks: [], skipped: [], errors: [], changed: false };
      let claudeRefreshPending = Boolean(syncState.claude_plugin_refresh_pending);
      let claudeRefreshError = null;
      let claudeRefreshRetried = false;
      if (!opts.dryRun && st.harnesses?.['claude-code'] && !st.harnesses['claude-code'].resolver_only) {
        const unlockLinked = takeLock(paths);
        try {
          linkedSync = mine.syncLinkedClaudeSkills(paths, { env, syncExisting: true, pruneRemoved: true, strict: false });
          const versionDrift = claude.pluginNeedsRefresh(paths, { state: st });
          const needsRefresh = Boolean(linkedSync.changed || linkedSync.repaired_symlinks.length || claudeRefreshPending || versionDrift);
          if (needsRefresh) {
            claudeRefreshRetried = Boolean((claudeRefreshPending || versionDrift) && !linkedSync.changed && !linkedSync.repaired_symlinks.length);
            try {
              const cr = claude.refreshInstalledPlugin(paths, st, env, { force: true });
              if (cr?.refreshed) {
                claudeRefreshPending = false;
              } else if (cr?.skipped) {
                claudeRefreshPending = true;
                claudeRefreshError = {
                  harness: 'claude-code',
                  code: 'GSKILLS_PLUGIN_INSTALL_FAILED',
                  message: 'Claude Code plugin update skipped (' + cr.reason + ')',
                };
                linkedSync.errors.push(claudeRefreshError);
              }
            } catch (err) {
              claudeRefreshPending = true;
              claudeRefreshError = {
                harness: 'claude-code',
                code: err?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED',
                message: err?.message ?? String(err),
              };
              linkedSync.errors.push(claudeRefreshError);
            }
            if (linkedSync.changed || linkedSync.repaired_symlinks.length) {
              try { refreshPluginHosts(paths, st, env, json ? () => {} : log, { lock: false }); } catch {}
            }
          }
        } finally {
          unlockLinked();
        }
      }
      const linkedFailed = Boolean(claudeRefreshError || linkedSync.errors.length);
      const disc = runDiscoveryPass(st, syncState.config);
      const next = updateSyncState(paths, env, (s) => {
        s.last_sync_id = syncId;
        s.last_checked_at = new Date(now).toISOString();
        s.claude_plugin_refresh_pending = claudeRefreshPending;
        if (!linkedFailed) {
          s.last_success_at = new Date(now).toISOString();
          s.consecutive_failures = 0;
          s.backoff_until = null;
          s.last_status = 'up_to_date';
        } else {
          s.last_status = 'degraded';
        }
        s.pending_queue = reconcileMinePendingQueue(
          paths,
          env,
          st,
          s.pending_queue.filter((q) => q.kind !== 'sync_failing' && q.kind !== 'dirty_checkout'),
        );
        return s;
      });
      if (!next.pending_queue.length && !linkedFailed) {
        try { clearKinds(paths.gskills, ['sync']); } catch {}
      }
      pruneWorkDirs(paths, env, { keep: 5 });
      const agentCount = next.pending_queue.filter((q) => !q.human_only).length;
      const humanCount = next.pending_queue.filter((q) => q.human_only).length;
      const exitCode = linkedFailed ? EXIT_ERROR : (agentCount > 0 ? EXIT_AGENT_QUEUE : humanCount > 0 ? EXIT_HUMAN_ONLY : EXIT_OK);
      const idleStatus = linkedFailed ? 'degraded' : 'up_to_date';
      finishRunLog(paths, env, syncId, { ok: !linkedFailed, summary: idleStatus, errors: next.pending_queue.length + linkedSync.errors.length, exit_code: exitCode, status: idleStatus, now });
      const materializationErrors = linkedSync.errors.filter((e) => e !== claudeRefreshError);
      const linkedErrorParts = [];
      if (materializationErrors.length) {
        linkedErrorParts.push('linked skill sync failed (' + materializationErrors.map((e) => e.message).join('; ') + ')');
      }
      if (claudeRefreshError) {
        linkedErrorParts.push('Claude Code plugin refresh failed (' + claudeRefreshError.message + ')');
      }
      const msg = linkedFailed
        ? 'gskills is on ' + effectiveChannel + ' (' + (probe.tag ? probe.tag + ' @ ' : '') + probe.commit.slice(0, 12) + '), but ' + linkedErrorParts.join('; ') + '.'
        : 'gskills is already up to date on ' + effectiveChannel + ' (' + (probe.tag ? probe.tag + ' @ ' : '') + probe.commit.slice(0, 12) + ').';
      const linkedUnavailable = (linkedSync.skipped ?? []).filter((x) => x.reason === 'source-unavailable');
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: idleStatus,
          exit_code: exitCode,
          code: linkedFailed ? (claudeRefreshError?.code ?? linkedSync.errors[0]?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED') : null,
          message: msg,
          fix: linkedFailed ? homeCommand(paths, env, 'mine refresh') : null,
          side_effects: disc.adopted.length || hostRootsHeal?.healed || linkedSync.changed || claudeRefreshRetried ? 'applied' : 'none',
          data: {
            origin: originInfo.origin,
            origin_source: originInfo.source,
            channel: effectiveChannel,
            commit: probe.commit,
            tag: probe.tag,
            pending_queue: next.pending_queue,
            host_roots_healed: Boolean(hostRootsHeal?.healed),
            discovered_count: disc.candidates.length,
            adopted_discovered: disc.adopted,
            claude_plugin_refresh_pending: claudeRefreshPending,
            ...(linkedSync.changed || linkedSync.errors.length || linkedUnavailable.length || claudeRefreshRetried ? {
              linked_claude_sync: {
                materialized: linkedSync.materialized.map((x) => x.skill),
                removed: linkedSync.removed.map((x) => x.skill),
                repaired_symlinks: linkedSync.repaired_symlinks.map((x) => x.skill),
                unavailable_sources: linkedUnavailable.map((x) => x.source_id),
                retried_refresh: claudeRefreshRetried,
                errors: linkedSync.errors,
              },
            } : {}),
            ...(remoteSyncStatus ? { remote_sync: remoteSyncStatus } : {}),
          },
        })));
        return exitCode;
      }
      log(msg);
      if (linkedFailed) {
        log('  Fix: ' + homeCommand(paths, env, 'mine refresh') + (claudeRefreshPending ? ' (the next gskills sync will also retry the Claude Code plugin refresh).' : '.'));
      }
      if (disc.candidates.length) {
        log('  Discovered ' + disc.candidates.length + ' local skill candidate(s); inspect with: ' + homeCommand(paths, env, 'sync discover'));
      }
      return exitCode;
    }

    // No-downgrade & fail-closed ancestry guard: require verified forward ancestry
    // unless explicitly overridden with --allow-downgrade or --adopt-channel.
    if (installedCommit && installedCommit !== probe.commit && !opts.allowDowngrade && !opts.adoptChannel) {
      const ancestry = compareAncestry({ origin: originInfo.origin, fromCommit: installedCommit, toCommit: probe.commit, env });
      if (ancestry.relation === 'descendant') {
        updateSyncState(paths, env, (s) => {
          s.last_sync_id = syncId;
          s.last_checked_at = new Date(now).toISOString();
          s.last_success_at = new Date(now).toISOString();
          s.consecutive_failures = 0;
          s.backoff_until = null;
          s.last_status = 'ahead';
          s.pending_queue = s.pending_queue.filter((q) => q.kind !== 'sync_failing');
          return s;
        });
        finishRunLog(paths, env, syncId, { ok: true, summary: 'ahead', errors: 0, exit_code: EXIT_OK, status: 'ahead', now });
        const msg = 'Installed commit ' + installedCommit.slice(0, 12) + ' is already ahead of ' + effectiveChannel + ' (' + probe.commit.slice(0, 12) + '); skipping downgrade.';
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'ahead',
            exit_code: EXIT_OK,
            message: msg,
            fix: homeCommand(paths, env, 'sync --allow-downgrade'),
            side_effects: 'none',
            data: { installed_commit: installedCommit, target_commit: probe.commit, channel: effectiveChannel, relation: ancestry.relation },
          })));
          return EXIT_OK;
        }
        log(msg);
        return EXIT_OK;
      }
      if (ancestry.relation !== 'ancestor' && ancestry.relation !== 'same') {
        const fix = homeCommand(paths, env, 'sync --allow-downgrade');
        updateSyncState(paths, env, (s) => {
          s.last_sync_id = syncId;
          s.last_checked_at = new Date(now).toISOString();
          s.last_status = 'ancestry_unknown';
          return s;
        });
        finishRunLog(paths, env, syncId, { ok: false, summary: 'ancestry_unknown', errors: 1, exit_code: EXIT_HUMAN_ONLY, status: 'ancestry_unknown', now });
        const msg = 'Could not verify that ' + probe.commit.slice(0, 12) + ' is a forward update from installed commit ' + installedCommit.slice(0, 12) + ' (' + (ancestry.reason ?? 'diverged_or_unknown') + '); refusing unattended replacement without --allow-downgrade or --adopt-channel.';
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'ancestry_unknown',
            exit_code: EXIT_HUMAN_ONLY,
            message: msg,
            fix,
            side_effects: 'none',
            data: { installed_commit: installedCommit, target_commit: probe.commit, channel: effectiveChannel, relation: ancestry.relation, reason: ancestry.reason ?? null },
          })));
          return EXIT_HUMAN_ONLY;
        }
        log(msg + ' Fix: ' + fix);
        return EXIT_HUMAN_ONLY;
      }
    }

    // Client-side dwell soak guard (Round-2 Fix #5): strictly client first_observed_at,
    // enforced on --scheduled stable runs (0 on manual runs).
    const obs = recordObservedTarget(paths, env, {
      origin: originInfo.origin,
      tag: probe.tag ?? effectiveChannel,
      commit: probe.commit,
      manifestSha: probe.manifestSha,
      now,
    });
    const soakHours = opts.scheduled && effectiveChannel === 'stable' && !remoteGrantReconcile ? (syncState.config.soak_hours ?? 24) : 0;
    const soakMs = soakHours * 3600_000;
    const elapsedMs = obs.dwell_ms;
    if (soakMs > 0 && elapsedMs < soakMs) {
      const remainingMin = Math.ceil((soakMs - elapsedMs) / 60_000);
      updateSyncState(paths, env, (s) => {
        s.last_sync_id = syncId;
        s.last_checked_at = new Date(now).toISOString();
        s.last_success_at = new Date(now).toISOString();
        s.consecutive_failures = 0;
        s.backoff_until = null;
        s.last_status = 'soaking';
        s.pending_queue = s.pending_queue.filter((q) => q.kind !== 'sync_failing');
        return s;
      });
      finishRunLog(paths, env, syncId, { ok: true, summary: 'soaking', errors: 0, exit_code: EXIT_OK, status: 'soaking', now });
      const msg = 'Release ' + (probe.tag ?? probe.commit.slice(0, 12)) + ' is in client soak window (' + remainingMin + 'm remaining of ' + soakHours + 'h). Run manual sync to apply now.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: 'soaking',
          exit_code: EXIT_OK,
          message: msg,
          fix: homeCommand(paths, env, 'sync'),
          side_effects: 'none',
          data: {
            target_commit: probe.commit,
            target_tag: probe.tag,
            first_observed_at: obs.first_seen_at,
            soak_hours: soakHours,
            remaining_minutes: remainingMin,
          },
        })));
        return EXIT_OK;
      }
      log(msg);
      return EXIT_OK;
    }

    // Fetch & verify target tree (bidirectional manifest equality for stable,
    // safe writeTree + structural validation for main).
    const quietLog = () => {};
    let fetched;
    try {
      fetched = effectiveChannel === 'main'
        ? fetchBranch({ branch: 'main', origin: originInfo.origin, expectCommit: opts.expectCommit ?? probe.commit, env, log: quietLog })
        : fetchVerifiedTree({
            tag: probe.tag ?? STABLE_TAG,
            origin: originInfo.origin,
            expectCommit: opts.expectCommit ?? probe.commit,
            expectManifest: opts.expectManifest,
            allowIncompatible: true,
            env,
            log: quietLog,
          });
    } catch (err) {
      const code = err instanceof GskillsError ? err.code : 'GSKILLS_RELEASE_FETCH';
      const exitCode = classifyNetworkFailure(err) ? EXIT_OFFLINE : EXIT_ERROR;
      if (opts.scheduled) {
        const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode });
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'error',
            exit_code: stale ? exitCode : EXIT_OK,
            code,
            message: err.message,
            fix: err.fix ?? null,
            side_effects: 'none',
            data: { stale },
          })));
        }
        return stale ? exitCode : EXIT_OK;
      }
      finishRunLog(paths, env, syncId, { ok: false, summary: code, errors: 1, code, exit_code: exitCode, status: 'error', now });
      throw err;
    }

    try {
      const currentRuntimeDigest = receipt?.installer?.runtime_digest ?? null;
      const targetRuntimeDigest = fetched.derived.runtime_digest;
      const targetInstallerMin = fetched.manifest?.installer_min ?? 1;
      const runtimeFrozen = Boolean(
        opts.noRuntimeUpgrade || (opts.scheduled && effectiveChannel === 'main' && !opts.allowRuntimeUpgradeOnMain)
      );

      // Round-2 Fix #2: Under frozen runtime, refuse payload advancement if installer_min > INSTALLER_FORMAT.
      if (runtimeFrozen && targetInstallerMin > INSTALLER_FORMAT) {
        const fix = homeCommand(paths, env, 'sync');
        const msg = 'Target ' + (fetched.tag ?? fetched.commit.slice(0, 12)) + ' requires installer format ' + targetInstallerMin + ' (current: ' + INSTALLER_FORMAT + '), so payload cannot advance while runtime upgrades are frozen.';
        updateSyncState(paths, env, (s) => {
          s.last_sync_id = syncId;
          s.last_checked_at = new Date(now).toISOString();
          s.last_status = 'runtime_held';
          if (!s.pending_queue.some((q) => q.kind === 'runtime_held')) {
            s.pending_queue.push({
              item_id: 'runtime_held:' + fetched.commit.slice(0, 12),
              skill: 'gskills-runtime',
              kind: 'runtime_held',
              human_only: true,
              sync_id: syncId,
              target_commit: fetched.commit,
              installer_min: targetInstallerMin,
              attempts: 0,
            });
          }
          return s;
        });
        finishRunLog(paths, env, syncId, {
          ok: false,
          summary: 'runtime_held',
          errors: 1,
          code: 'GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED',
          exit_code: EXIT_HUMAN_ONLY,
          status: 'runtime_held',
          now,
        });
        if (json) {
          log(JSON.stringify(syncEnvelope({
            command: 'sync',
            sync_id: syncId,
            status: 'runtime_held',
            exit_code: EXIT_HUMAN_ONLY,
            code: 'GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED',
            message: msg,
            fix,
            side_effects: 'none',
            data: { target_commit: fetched.commit, target_installer_min: targetInstallerMin, current_format: INSTALLER_FORMAT },
          })));
          return EXIT_HUMAN_ONLY;
        }
        throw new GskillsError('GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED', msg, { fix });
      }

      const targetSupportsVerified = treeSupportsVerifiedSource(fetched.dir);
      const installedHasSyncCli = fs.existsSync(path.join(paths.app, 'lib', 'install', 'sync.mjs'));
      const targetHasSyncCli = fs.existsSync(path.join(fetched.dir, 'lib', 'install', 'sync.mjs'));
      if (!runtimeFrozen && !opts.allowDowngrade && installedHasSyncCli && !targetHasSyncCli) {
        const fix = homeCommand(paths, env, 'sync --no-runtime-upgrade');
        const msg = 'Target ' + (fetched.tag ?? fetched.commit.slice(0, 12)) + ' predates gskills sync and would replace the sync-capable CLI; refusing without --no-runtime-upgrade or --allow-downgrade.';
        finishRunLog(paths, env, syncId, {
          ok: false,
          summary: 'runtime_downgrade_refused',
          errors: 1,
          code: 'GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED',
          exit_code: EXIT_HUMAN_ONLY,
          status: 'runtime_held',
          now,
        });
        throw new GskillsError('GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED', msg, { fix });
      }
      const runtimeChanged = !currentRuntimeDigest || targetRuntimeDigest !== currentRuntimeDigest;
      const shouldReexec = Boolean(
        !runtimeFrozen &&
        (runtimeChanged || targetInstallerMin > INSTALLER_FORMAT) &&
        env.GSKILLS_SYNC_REEXEC !== '1' &&
        targetSupportsVerified
      );

      const installArgv = buildInstallArgv(st, opts);
      const sp = syncPaths(paths, env);
      const workSyncDir = path.join(sp.workDir, syncId);
      fs.mkdirSync(workSyncDir, { recursive: true, mode: 0o700 });
      const resultFile = path.join(workSyncDir, 'stage1-result.json');
      const verifiedDescriptor = {
        sync_id: syncId,
        kind: fetched.kind,
        origin: fetched.origin,
        tag: fetched.tag ?? null,
        branch: fetched.branch ?? null,
        commit: fetched.commit,
        manifest_sha256: fetched.manifestSha ?? null,
        commit_pinned: Boolean(opts.expectCommit || opts.expectManifest),
        expect_commit: opts.expectCommit ?? null,
        expect_manifest: opts.expectManifest ?? null,
        expected_installed_commit: installedCommit,
        expected_receipt_id: receipt?.id ?? null,
        use_generations: true,
        runtime_frozen: runtimeFrozen,
        no_openclaw_index: Boolean(opts.noOpenclawIndex),
        result_file: resultFile,
      };

      // Persist an explicit in-progress phase marker BEFORE mutating the install so
      // an interruption between install completion and buildPendingQueue persistence
      // cannot trick the next sync into taking the fast idle up_to_date shortcut.
      updateSyncState(paths, env, (s) => {
        s.in_progress_sync_id = syncId;
        s.in_progress_commit = fetched.commit;
        return s;
      });

      let stage1Result = null;
      if (shouldReexec) {
        const descriptorPath = path.join(workSyncDir, 'verified-source.json');
        writeJson(descriptorPath, verifiedDescriptor, 0o600);
        const markerDoc = {
          sync_id: syncId,
          from_commit: installedCommit,
          to_commit: fetched.commit,
          verified_source_path: descriptorPath,
          started_at: new Date(now).toISOString(),
        };
        markerDoc['lock_token'] = lock.token;
        writeJson(sp.reexecMarker, markerDoc, 0o600);
        const childEnv = {
          ...env,
          GSKILLS_SYNC_REEXEC: '1',
        };
        childEnv['GSKILLS_INSTALL_LOCK_TOKEN'] = lock.token;
        const reexecFlags = process.versions.bun
          ? ['--no-env-file', '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')]
          : [];
        const r = spawnSync(
          process.execPath,
          [
            ...reexecFlags,
            path.join(fetched.dir, 'install.mjs'),
            ...installArgv,
            '--verified-source', descriptorPath,
            '--sync-lock-token', lock.token,
          ],
          { env: childEnv, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 600_000 },
        );
        if (r.error || r.status !== 0) {
          const timedOut = r.error?.code === 'ETIMEDOUT';
          const stderrTail = String(r.stderr ?? r.error?.message ?? '').trim().slice(-500);
          const err = new GskillsError(
            'GSKILLS_SYNC_REEXEC_FAILED',
            'Verified child installer for ' + (fetched.tag ?? fetched.commit.slice(0, 12)) + (timedOut ? ' timed out' : ' exited with status ' + (r.status ?? 'signal')) + (stderrTail ? ': ' + stderrTail : ''),
            {
              fix: homeCommand(paths, env, 'status') + '   (then ' + homeCommand(paths, env, 'rollback') + ' if needed)',
              context: { sync_id: syncId, exit_code: r.status, signal: r.signal ?? null, timed_out: timedOut },
            },
          );
          if (opts.scheduled) {
            const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode: EXIT_ERROR });
            if (json) {
              log(JSON.stringify(syncEnvelope({
                command: 'sync',
                sync_id: syncId,
                status: 'error',
                exit_code: stale ? EXIT_ERROR : EXIT_OK,
                code: err.code,
                message: err.message,
                fix: err.fix,
                side_effects: 'unknown',
                data: { stale },
              })));
            }
            return stale ? EXIT_ERROR : EXIT_OK;
          }
          finishRunLog(paths, env, syncId, { ok: false, summary: err.code, errors: 1, code: err.code, exit_code: EXIT_ERROR, status: 'error', now });
          throw err;
        }
        rmForce(sp.reexecMarker);
        try { stage1Result = readJson(resultFile, null); } catch { stage1Result = null; }
        if (!stage1Result || typeof stage1Result !== 'object' || typeof stage1Result.journal_id !== 'string') {
          const err = new GskillsError(
            'GSKILLS_SYNC_VERIFY_FAILED',
            'Verified child installer for ' + (fetched.tag ?? fetched.commit.slice(0, 12)) + ' exited 0 without writing a valid Stage-1 result file.',
            {
              fix: homeCommand(paths, env, 'sync --verify'),
              context: { sync_id: syncId, result_file: resultFile },
            },
          );
          if (opts.scheduled) {
            const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode: EXIT_ERROR });
            if (json) {
              log(JSON.stringify(syncEnvelope({
                command: 'sync',
                sync_id: syncId,
                status: 'error',
                exit_code: stale ? EXIT_ERROR : EXIT_OK,
                code: err.code,
                message: err.message,
                fix: err.fix,
                side_effects: 'unknown',
                data: { stale },
              })));
            }
            return stale ? EXIT_ERROR : EXIT_OK;
          }
          finishRunLog(paths, env, syncId, { ok: false, summary: err.code, errors: 1, code: err.code, exit_code: EXIT_ERROR, status: 'error', now });
          throw err;
        }
      } else {
        try {
          const installExit = await install(installArgv, {
            srcDir: fetched.dir,
            env,
            log: quietLog,
            stage1: {
              syncId,
              allowLayer2: false,
              persistMineMerge: false,
              useGenerations: true,
              runtimeFrozen,
              requireInstalled: true,
              expectedInstalledCommit: installedCommit,
              expectedReceiptId: receipt?.id ?? null,
              noOpenclawIndex: opts.noOpenclawIndex,
              syncLockToken: lock.token,
              verifiedSource: verifiedDescriptor,
              resultFile,
              onResult: (res) => { stage1Result = res; },
            },
          });
          if (installExit !== 0 || !stage1Result) {
            throw new GskillsError(
              'GSKILLS_SYNC_VERIFY_FAILED',
              'In-process Stage-1 install for ' + (fetched.tag ?? fetched.commit.slice(0, 12)) + ' did not complete cleanly (exit ' + installExit + ').',
              {
                fix: homeCommand(paths, env, 'status') + '   (then ' + homeCommand(paths, env, 'rollback') + ' or retry)',
                context: { sync_id: syncId, exit_code: installExit },
              },
            );
          }
        } catch (err) {
          const code = err instanceof GskillsError ? err.code : 'GSKILLS_SYNC_FAILING';
          if (opts.scheduled) {
            const { stale } = recordScheduledFailure(paths, env, syncId, err, { now, exitCode: EXIT_ERROR });
            if (json) {
              log(JSON.stringify(syncEnvelope({
                command: 'sync',
                sync_id: syncId,
                status: 'error',
                exit_code: stale ? EXIT_ERROR : EXIT_OK,
                code,
                message: err.message ?? String(err),
                fix: err.fix ?? null,
                side_effects: err.side ?? 'unknown',
                data: { stale },
              })));
            }
            return stale ? EXIT_ERROR : EXIT_OK;
          }
          finishRunLog(paths, env, syncId, { ok: false, summary: code, errors: 1, code, exit_code: EXIT_ERROR, status: 'error', now });
          throw err;
        }
      }

      // Post-install verification + pre-materialization BEFORE fetched.cleanup() runs!
      const liveState = readJson(paths.state, st);
      if (liveState?.harnesses?.hermes) {
        try { refreshHermesHookAllowlistMtimes(paths, liveState, env); } catch {}
      }
      const doc = claude.applyClaudePluginDoctor(doctor(paths, env), paths, liveState, env);
      const compose = checkInstalledComposeClosure(paths, liveState, { appDir: fs.existsSync(paths.app) ? paths.app : appDir, env });
      const rawPendingQueue = buildPendingQueue({
        paths,
        env,
        syncId,
        srcDir: fetched.dir,
        stage1Result,
        syncState,
        includeShadowed: opts.includeShadowed,
        doc,
        compose,
      });
      const disc = runDiscoveryPass(liveState, syncState.config);

      // PR-1 hardening #8: honor live s.acknowledged_shadows inside the atomic
      // state lock so a concurrent ack-shadow is never resurrected.
      let pendingQueue = rawPendingQueue;
      const savedSync = updateSyncState(paths, env, (s) => {
        const liveAck = s.acknowledged_shadows ?? {};
        pendingQueue = rawPendingQueue.filter((q) => !(q.kind === 'shadow_drift' && liveAck[q.skill] && liveAck[q.skill] === q.theirs_sha256));
        const ag = pendingQueue.filter((q) => !q.human_only).length;
        const hu = pendingQueue.filter((q) => q.human_only).length;
        const stWord = ag > 0 ? 'needs_agent' : hu > 0 ? 'human_only' : 'clean';
        s.last_sync_id = syncId;
        s.in_progress_sync_id = null;
        s.in_progress_commit = null;
        s.last_checked_at = new Date(now).toISOString();
        s.last_synced_at = new Date(now).toISOString();
        s.last_success_at = new Date(now).toISOString();
        s.consecutive_failures = 0;
        s.backoff_until = null;
        s.last_status = stWord;
        if (opts.expectCommit || opts.expectManifest) s.config.track_channel_explicit = false;
        s.pending_runtime_upgrade = runtimeFrozen && runtimeChanged
          ? { commit: fetched.commit, channel: effectiveChannel, target_runtime_digest: targetRuntimeDigest, recorded_at: new Date(now).toISOString() }
          : null;
        s.pending_queue = pendingQueue;
        s.last_dispositions = {
          added: (stage1Result?.added ?? []).length,
          updated: (stage1Result?.updated ?? []).length,
          removed: (stage1Result?.removed ?? []).length,
          auto_merged: (stage1Result?.auto_merged ?? []).length,
          unchanged: (stage1Result?.unchanged ?? []).length,
          disabled_skipped: (stage1Result?.disabled_skipped ?? []).length,
          host_shadowed: (stage1Result?.host_shadowed ?? []).length,
          queued_agent: ag,
          queued_human: hu,
        };
        if (stage1Result?.openclaw_index_pending) s.openclaw_index_pending = true;
        return s;
      });
      if (!savedSync.pending_queue.length) {
        try { clearKinds(paths.gskills, ['sync']); } catch {}
      }

      const agentItems = pendingQueue.filter((q) => !q.human_only);
      const humanItems = pendingQueue.filter((q) => q.human_only);
      const exitCode = agentItems.length > 0 ? EXIT_AGENT_QUEUE : humanItems.length > 0 ? EXIT_HUMAN_ONLY : EXIT_OK;
      const statusWord = savedSync.last_status;

      const dispositions = {
        added: stage1Result?.added ?? [],
        updated: stage1Result?.updated ?? [],
        removed: stage1Result?.removed ?? [],
        auto_merged: stage1Result?.auto_merged ?? [],
        unchanged: stage1Result?.unchanged ?? [],
        disabled_skipped: stage1Result?.disabled_skipped ?? [],
        host_shadowed: (stage1Result?.host_shadowed ?? []).map((h) => h.name),
        skipped: stage1Result?.skipped ?? [],
        queued_agent: agentItems.map((q) => ({ skill: q.skill, kind: q.kind })),
        queued_human: humanItems.map((q) => ({ skill: q.skill, kind: q.kind })),
        host_roots_healed: Boolean(hostRootsHeal?.healed),
        discovered_count: disc.candidates.length,
        adopted_discovered: disc.adopted,
      };

      pruneWorkDirs(paths, env, { keep: 5 });
      pruneGenerations(paths, env, { keepExtra: 2 });

      const summaryStr = statusWord + ' (' + (fetched.tag ?? fetched.commit.slice(0, 12)) +
        ', +' + dispositions.added.length + '/~' + dispositions.updated.length + '/m' + dispositions.auto_merged.length +
        (pendingQueue.length ? ', q' + pendingQueue.length : '') + ')';
      finishRunLog(paths, env, syncId, {
        ok: true,
        summary: summaryStr,
        errors: pendingQueue.length,
        exit_code: exitCode,
        status: statusWord,
        now,
      });

      const msg = 'Synced gskills to ' + (fetched.tag ? fetched.tag + ' (' + fetched.commit.slice(0, 12) + ')' : fetched.commit.slice(0, 12)) +
        ' via ' + (shouldReexec ? 'verified child installer' : runtimeFrozen ? 'payload-only (runtime frozen)' : 'in-process') +
        ': ' + dispositions.added.length + ' added, ' + dispositions.updated.length + ' updated, ' + dispositions.auto_merged.length + ' auto-merged' +
        (agentItems.length ? ', ' + agentItems.length + ' queued for merge' : '') +
        (humanItems.length ? ', ' + humanItems.length + ' human-only' : '') + '.';
      if (json) {
        log(JSON.stringify(syncEnvelope({
          command: 'sync',
          sync_id: syncId,
          status: statusWord,
          exit_code: exitCode,
          message: msg,
          fix: pendingQueue.length ? homeCommand(paths, env, 'sync status') : null,
          side_effects: 'applied',
          data: {
            origin: originInfo.origin,
            origin_source: originInfo.source,
            channel: effectiveChannel,
            commit: fetched.commit,
            tag: fetched.tag ?? null,
            reexec: shouldReexec,
            runtime_frozen: runtimeFrozen,
            generation: stage1Result?.generation ?? activeAppGeneration(paths),
            dispositions,
            pending_queue: pendingQueue,
            doctor_status: doc.status,
          },
        })));
        return exitCode;
      }
      log(msg);
      for (const item of pendingQueue) {
        log('  [' + (item.human_only ? 'human' : 'queue') + '] ' + item.skill + ': ' + item.kind + (item.work_dir ? ' (' + item.work_dir + ')' : ''));
      }
      return exitCode;
    } finally {
      fetched.cleanup();
    }
  } finally {
    lock.release();
  }
}

export async function syncCommand(argv, { paths, appDir, env = process.env, json = false, log = (s) => process.stdout.write(s + '\n') } = {}) {
  const parsed = parseSyncArgs(argv, paths, env);
  if (parsed.sub === 'help') { log(SYNC_HELP); return EXIT_OK; }
  if (parsed.sub === 'status') return syncStatusCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'config') return syncConfigCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'retry') return syncRetryCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'ack-shadow') return syncAckShadowCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'schedule') return await syncScheduleCommand(parsed.rest, { paths, appDir, env, json, log });
  if (parsed.sub === 'run-scheduled') return await syncRunScheduledCommand(parsed.rest, { paths, appDir, env, json, log });
  if (parsed.sub === 'run-scheduled-opts') return await syncRunScheduledCommand(parsed.opts, { paths, appDir, env, json, log });
  if (parsed.sub === 'context') return syncContextCommand(parsed.opts, { paths, appDir, env, json, log });
  if (parsed.sub === 'dispatch') return await syncDispatchCommand(parsed.opts, { paths, appDir, env, json, log });
  if (parsed.sub === 'discover') return syncDiscoverCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'adopt-discovered') return syncAdoptDiscoveredCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'submit') return syncSubmitCommand(parsed.rest, { paths, env, json, log });
  if (parsed.sub === 'apply') return await syncApplyCommand(parsed.rest, { paths, appDir, env, json, log });
  if (parsed.sub === 'verify') return await syncVerifyCommand(parsed.opts, { paths, appDir, env, json, log });
  return await runStage1Sync(parsed, { paths, appDir, env, json, log });
}
