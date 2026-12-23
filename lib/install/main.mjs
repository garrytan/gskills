import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsStateRoot } from '../core/resolver.js';
import { configureStandalone, ensureResolverBundle, linkedEnvironment, resolverRuntime, indexStandalone, pruneResolverBundles, tryAcquireInstallLock, LOCAL_RESOLVER_FILES, SESSION_BUDGET } from './resolver.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as gemini from './gemini.mjs';
import * as hermes from './hermes.mjs';
import { resolveHermesTarget } from './hermes-profile.mjs';
import * as grok from './grok.mjs';
import * as grokBot from './grok-bot.mjs';
import * as muse from './muse.mjs';
import * as openclaw from './openclaw.mjs';
import {
  OPENCLAW_PLUGIN_FILES,
  OPENCLAW_PLUGIN_ID,
  detachOpenclawMetaSkill,
  detachOpenclawPlugin,
  installOpenclawMetaSkill,
  installOpenclawPlugin,
  isResolverKillSwitchOn,
  migrateLegacyBulkWorkspace,
  preflightOpenclawMetaSkill,
  preflightOpenclawPlugin,
  rollbackOpenclawMetaSkillOp,
  rollbackOpenclawPluginDetachOp,
  rollbackOpenclawPluginOp,
  rollbackOpenclawPluginPlan,
  snapshotOpenclawPluginForDetach,
  stageOpenclawPlugin,
} from './openclaw-plugin.mjs';
import * as pi from './pi.mjs';
import { assertSlotContained, FOLDER_HOST_DIGEST_V2, folderInventoryDigest, matchesRecordedDigest } from './folder-host.mjs';
import { catalogFor, configPathFor, filterRequestedHarnesses, formatHarnessUnion, getHarness, HARNESS_IDS, harnessLabel, hooksWiredFor, installHelpFor, isKnownHarness, listHarnesses, parseResolverOnlyScope, resolveHarnessMode } from './harnesses.mjs';
import { computeBundleVersion, computePopulatedPluginVersion, findEscapingPluginSymlinks, skillFolderDigest, stageDirFor } from './plugin-bundle.mjs';
import { assertOwnership, detachPluginHost, frozenRoots, getHostSpec, hostPluginEdits, isOwnedSource, pluginInputs, PLUGIN_HOST_IDS, preflightRollbackPluginHosts, refreshPluginHosts, rollbackPluginHosts, syncPluginHost } from './plugin-host.mjs';
import { GskillsError, reportError } from './errors.mjs';
import { belowFloor, canReuseCachedRemote, collectNeededRemoteOps, findGbrain, formatBunCandidates, Gbrain, GBRAIN_INIT, GBRAIN_INSTALL, gbrainConventions, probeGbrain, probeGbrainCapabilities, readManifest, requireBun, resolveBunRuntime, resolveLauncher, SHARED } from './gbrain.mjs';
import { applyCodexMigration, formatCodexMigrationPreview, parseMigrationSelect, planCodexMigration, readActiveCodexMigration, restoreCodexMigrationLinks } from './codex-migrate.mjs';
import { computeRemoteConnectionId, isExecutableFile } from '../gbrain-bin.mjs';
import { hasCompleteRemoteMetadata, hasLocalGbrain, isRemoteProfile, isSkillEligibleForProfile, isStandaloneProfile, usesLocalResolver, VALID_INSTALL_PROFILES } from './profile.mjs';
import { BUSY, canRecoverInterruptedCodexMigration, classifyJournal, evaluateJournalLockPolicy, Journal, keepEdits, makeRollbackIncompleteError, makeUntrustedJournalError, quarantineJournal, readJournalTrusted, rollback, writeJournal } from './journal.mjs';
import { checkReleaseArgs, DEFAULT_ORIGIN, fetchBranch, fetchRelease, INSTALLER_PARTS, isLocalOrigin, localOriginPath, releaseOrigin } from './release.mjs';
import { formatInstallScheduleNotice, installSchedule, isBunRuntimeBin, parseIntervalHours, removeSchedule, shouldSkipAutoSchedule, syncLauncherKind, writeRollbackStubLauncher } from './schedule.mjs';
import { activeAppGeneration, acquireSyncLock, generationKey, inspectSyncLock, pruneGenerations, readSyncState, syncPaths, updateSyncState } from './sync-state.mjs';
import { buildManifest, dirSource, INSTALLER_FORMAT, MANIFEST_NAME, MANIFEST_SCHEMA, PAYLOAD, RUNTIME as RELEASE_RUNTIME } from './manifest.mjs';
import { checkoutIdentity, installedDigest, writeReceipt } from './receipt.mjs';
import { applyLevel, levelNotice, loadLevels, parseLevel, recordFor, refuseRule, refuseUnverifiedLevel } from './levels.mjs';
import { checkBlockedClosureWarnings, chooseSets, keptLine, loadSets, resolveSetClosure, setOf } from './sets.mjs';
import { applyConfig, configRecord, copyLib, planConfig, refuseLinkedConfig } from './shared.mjs';
import { existingSkills, hasSkill, isFolder, planSkills, pluginEdits, refuseLinkedDiffs, refuseLinkedSkills, resolveSkillAlias, skillMeta, sourceSkills, writeDiff } from './skills.mjs';
import * as mine from './mine.mjs';
import { appendRecord, buildEventRecord, optMemoryPath } from '../gate/opt-memory.mjs';
import { resolveSafetyAuditConfig } from '../gate/safety-diff.mjs';
import { formatHostScheduleLines, hostCaptureOn, hostLauncherIsUsers, hostLauncherKind, hostLauncherPath, hostSchedule, setHostCapture, updateHostLauncherAfterRollback, writeHostLauncher } from './mine-host.mjs';
import { coverage, guardError, guardOf, guardStatus, loadTable, managedOnly, newlyLines, syncGuard, tableNames } from './guard.mjs';
import { destination, heldOut, readRecords, standaloneDirs, followPaths, reapplyReplaced, replacedNames, restoreReplaced } from '../follow/follows.mjs';
import { recheckFollowed } from '../follow/recheck.mjs';
import { ask, CLI_REL_POSIX, compareVersions, gskillsPaths, homeCommand, isTTY, notJunk, ownsCommand, pathDigest, readJson, repoSkillCopyFilter, repoSkillsTreeCopyFilter, run, runsThisHome, sha256, shellQuote, treeDigest, hashTree, which, writeFileAtomic, writeJson } from './util.mjs';
export { homeCommand, ownsCommand };

const HELP = 'Usage: install.mjs [options]\n\n' +
  'Installs gskills for Claude Code, Codex, Hermes Agent, Grok Build, Muse Code, Gemini CLI, Pi, and Grok Bot with or without GBrain.\n\n' +
  'Options:\n' +
  '  --harness <list>   claude-code, codex, hermes, grok, muse, gemini, pi, grok-bot, comma-separated (default: every auto-detected\n' +
  '                     harness on a fresh install; pi and grok-bot require --harness; keeps existing harnesses on upgrades),\n' +
  '                     or openclaw on its own (never chosen unless named)\n' +
  '  --skip-harness <list>  skip named harnesses during auto-detection (comma-separated)\n' +
  '  --hermes-home <dir>    target a specific Hermes home directory (mutually exclusive with --hermes-profile)\n' +
  '  --gemini-home <dir>    target a specific Gemini CLI home directory (overrides GEMINI_CLI_HOME)\n' +
  '  --pi-agent-dir <dir>   target a specific Pi agent directory (overrides PI_CODING_AGENT_DIR)\n' +
  '  --hermes-profile <name> target a specific Hermes profile name (default: active Hermes profile)\n' +
  '  --resolver-only[=<ids>]     opt into resolver-only mode for claude-code, hermes, muse, or openclaw (bare or comma-scoped, e.g. --resolver-only=claude-code,muse)\n' +
  '  --no-resolver-only[=<ids>]  switch claude-code, hermes, muse, or openclaw back from resolver-only mode (bare or comma-scoped)\n' +
  '  --no-hooks         on Hermes: discovery-only mode (write skills.external_dirs, skip shell hooks)\n' +
  '  --approve-hooks    on Hermes: explicitly re-approve previously user-revoked gskills hooks\n' +
  '  --level <0-3>      initiative level to set (default: the current one, else 2; 0 on OpenClaw)\n' +
  '  --rule host        on OpenClaw, above level 0: let the host\'s own send policy stand in for\n' +
  '                     gskills\' ask-first line where GBrain doesn\'t send it as the agent\'s rule\n' +
  '  --rule default     take back an earlier --rule host\n' +
  '  --set <name>       install this optional set alongside default (repeatable; narrows a fresh\n' +
  '                     standalone install to default + requested sets; see sets.json)\n' +
  '  --all              install every set\n' +
  '  --remove-set <name> remove an installed optional set (the same as: gskills remove <name>)\n' +
  '  --yes              answer every question with its default:\n' +
  '                     keep your edited skills on upgrade\n' +
  '  --keep-mine        on upgrade, keep your edited skills (the default)\n' +
  '  --take-upstream    on upgrade, replace your edited skills with the new versions\n' +
  '  --take-upstream-skill <name,...>  on upgrade, replace only these edited skills\n' +
  '  --mine-merge auto  on upgrade, merge the new release into your saved edited skills\n' +
  '                     whenever it merges cleanly, without asking, from now on\n' +
  '                     (--mine-merge ask goes back to asking). Without it a terminal asks\n' +
  '                     once; --yes, --keep-mine or no terminal leave those merges waiting\n' +
  '                     for gskills mine merge. --take-upstream and --take-upstream-skill\n' +
  '                     win for the skills they cover, then --mine-merge, then --keep-mine\n' +
  '  --dry-run          list every write and command; change nothing, except that an upgrade\n' +
  '                     over a skill you edited writes its diff to ~/.gskills/upgrade-diffs/\n' +
  '  --release <tag>    install release <tag>, verified against its published manifest before any\n' +
  '                     of it runs; also how you go back to an older release\n' +
  '  --origin <url>     where releases come from (default: GSKILLS_ORIGIN, else the gskills repository)\n' +
  '  --expect-commit <sha>    with --release: refuse unless the tag points to this commit\n' +
  '  --expect-manifest <sha256> with --release: refuse unless the manifest has this sha256\n' +
  '  --config-plan      on OpenClaw or Hermes: print the config change snippet instead of editing\n' +
  '                     the host config file directly\n' +
  '  --standalone       install standalone without probing or requiring GBrain (alias: --no-brain)\n' +
  '  --migrate-codex [preview|apply]  preview or explicitly migrate Codex-only skill symlinks into gskills\n' +
  '  --migrate-confirm <token>  apply a previewed Codex migration using its exact plan token\n' +
  '  --migrate-select <safe|identical|skills>  choose which Codex-only symlinks to adopt (default: safe)\n' +
  '  --migrate-baseline <file>  JSON digest baseline for known-base locally_modified detection\n' +
  '  --openclaw-workspace <dir> on OpenClaw: install the ~87-token stdin meta-skill into <dir>/skills/gskills/SKILL.md\n' +
  '                     (zero openclaw.json edits; combine with --no-resolver-only for legacy bulk workspace copies)\n' +
  '  --install-profile <standalone|gbrain|remote>  explicitly select install profile\n' +
  '  --gbrain-bin <path>        path to gbrain launcher binary (remote profile or Grok Bot --with-brain; overrides GBRAIN_BIN and saved state)\n' +
  '  --gbrain-root <dir>        path to remote thin-client root containing bin/gbrain (remote profile or Grok Bot --with-brain)\n' +
  '  --include-host-only        with remote profile: also install host-only skills skipped by default\n' +
  '  --skill <name,...>         opt in one or more individual skills (including host-only under remote)\n' +
  '  --expected-url <url>       with remote profile: assert whoami MCP URL matches before installing\n' +
  '  --expected-principal <id>  with remote profile: assert whoami principal/client matches\n' +
  '  --grok-bot-dir <dir>       on Grok Bot: target workflows directory (default: /home/box/agent-data/workflows or GSKILLS_GROK_BOT_DIR)\n' +
  '  --grok-bot-reserved <list> on Grok Bot: extra comma-separated workflow slugs never to overwrite (pass "" to clear)\n' +
  '  --with-brain               on Grok Bot: also project remote-compatible GBrain skills via a remote gbrain launcher or --brain-bridge\n' +
  '  --no-with-brain            on Grok Bot: disable remote GBrain skills and remove unedited managed remote workflows\n' +
  '  --brain-bridge <path>      on Grok Bot with --with-brain: fallback executable bridge for remote GBrain tools\n' +
  '  --no-host-history  on OpenClaw: keep host skill capture off from the start (persists until\n' +
  '                     gskills mine host on)\n' +
  '  --no-schedule      do not register an automatic OS sync schedule\n' +
  '  --no-auto-update   disable automatic recurring sync schedule registration\n' +
  '  --force-schedule   register the OS sync schedule even when CI is set\n' +
  '  --sync-channel <stable|main>  set the gskills sync tracking channel\n' +
  '  --schedule-every <N>h  set automatic sync interval (1, 2, 4, 6, 12, or 24h; default 6h)\n' +
  '  --quiet, -q        suppress optional setup notes such as the OpenClaw periodic-save schedule block\n' +
  '  --resume           finish an install that stopped part way\n' +
  '  --rollback         undo the last install (--force: even paths changed since;\n' +
  '                     --host-steps-done <op-id> repeatable for manual host ops;\n' +
  '                     --quarantine-journal [--yes] clears a corrupt journal)\n' +
  '  --json             print errors as one JSON line\n';

export { SESSION_BUDGET };
const RUNTIME = ['install.mjs', 'gskills.json', 'levels.json', 'sets.json', 'guard.json', 'brain-modes.json', 'opt-in-sets.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'bin', 'hooks', 'lib', 'config', 'skills', MANIFEST_NAME];

export function parseArgs(argv) {
  const o = { yes: false, dryRun: false, resume: false, rollback: false, force: false, json: false, quiet: false, standalone: false, hostStepsDone: [], quarantineJournal: false, migrateCodex: null, migrateConfirm: null, migrateSelect: null, migrateBaseline: null, harness: null, skipHarness: [], hermesHome: null, hermesProfile: null, geminiHome: null, piAgentDir: null, openclawWorkspace: null, openclawWorkspaceExplicit: false, grokBotDir: null, grokBotReserved: null, withBrain: false, noWithBrain: false, brainBridge: null, noHooks: false, resolverOnly: false, noResolverOnly: false, resolverOnlyScope: null, noResolverOnlyScope: null, approveHooks: false, level: null, rule: null, conflict: null, mineMerge: null, takeUpstreamSkills: [], help: false, sets: [], removeSets: [], skills: [], all: false, release: null, origin: null, expectCommit: null, expectManifest: null, configPlan: false, noHostHistory: false, verifiedSource: null, syncLockToken: null, noOpenclawIndex: false, noSchedule: false, noAutoUpdate: false, forceSchedule: false, syncChannel: null, scheduleEvery: null, installProfile: null, gbrainBin: null, gbrainRoot: null, includeHostOnly: false, expectedUrl: null, expectedPrincipal: null, allowCachedRemote: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = ({ allowEmpty = false } = {}) => {
      if (i + 1 >= argv.length) throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: 'install.mjs --help' });
      const v = argv[++i];
      if (!allowEmpty && v === '') throw new GskillsError('GSKILLS_USAGE', a + ' needs a non-empty value.', { fix: 'install.mjs --help' });
      if (v.startsWith('-') && !/^-\d/.test(v)) throw new GskillsError('GSKILLS_USAGE', a + ' expects a value, got option "' + v + '".', { fix: 'install.mjs --help' });
      return v;
    };
    if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--standalone' || a === '--no-brain') o.standalone = true;
    else if (a === '--migrate-codex') {
      const next = argv[i + 1];
      if (next === 'preview' || next === 'apply') { o.migrateCodex = next; i++; }
      else o.migrateCodex = 'auto';
    }
    else if (a.startsWith('--migrate-codex=')) {
      const mode = a.slice('--migrate-codex='.length);
      if (mode !== 'preview' && mode !== 'apply') throw new GskillsError('GSKILLS_USAGE', '--migrate-codex takes preview or apply.', { fix: 'install.mjs --harness codex --migrate-codex preview' });
      o.migrateCodex = mode;
    }
    else if (a === '--migrate-confirm') o.migrateConfirm = value();
    else if (a === '--migrate-select') o.migrateSelect = value();
    else if (a === '--migrate-baseline') o.migrateBaseline = value();
    else if (a === '--link-brain') o.linkBrain = true;
    else if (a === '--install-profile') {
      const p = value().trim();
      if (!VALID_INSTALL_PROFILES.has(p)) {
        throw new GskillsError('GSKILLS_USAGE', '--install-profile takes standalone, gbrain, or remote; got "' + p + '".', { fix: 'install.mjs --install-profile remote' });
      }
      o.installProfile = p;
    }
    else if (a === '--gbrain-bin') o.gbrainBin = value();
    else if (a === '--gbrain-root') o.gbrainRoot = value();
    else if (a === '--include-host-only') o.includeHostOnly = true;
    else if (a === '--skill') o.skills.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--expected-url') o.expectedUrl = value();
    else if (a === '--expected-principal') o.expectedPrincipal = value();
    else if (a === '--allow-cached-remote') o.allowCachedRemote = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--resume') o.resume = true;
    else if (a === '--rollback') o.rollback = true;
    else if (a === '--host-steps-done') {
      const opId = value();
      if (opId.includes(',') || !opId.trim()) throw new GskillsError('GSKILLS_USAGE', '--host-steps-done takes one operation id per flag.', { fix: 'Repeat --host-steps-done <op-id> once per completed host step.' });
      o.hostStepsDone.push(opId);
    }
    else if (a === '--quarantine-journal') o.quarantineJournal = true;
    else if (a === '--force') o.force = true;
    else if (a === '--json') o.json = true;
    else if (a === '--quiet' || a === '-q') o.quiet = true;
    else if (a === '--config-plan') o.configPlan = true;
    else if (a === '--no-host-history') o.noHostHistory = true;
    else if (a === '--hermes-home') o.hermesHome = value();
    else if (a === '--hermes-profile') o.hermesProfile = value();
    else if (a === '--gemini-home') o.geminiHome = value();
    else if (a === '--pi-agent-dir') o.piAgentDir = value();
    else if (a === '--openclaw-workspace') { o.openclawWorkspace = value(); o.openclawWorkspaceExplicit = true; }
    else if (a === '--grok-bot-dir') o.grokBotDir = value();
    else if (a === '--grok-bot-reserved') o.grokBotReserved = grokBot.validateReservedSlugs(value({ allowEmpty: true }));
    else if (a === '--with-brain') o.withBrain = true;
    else if (a === '--no-with-brain') o.noWithBrain = true;
    else if (a === '--brain-bridge') o.brainBridge = value();
    else if (a === '--no-hooks') o.noHooks = true;
    else if (a === '--resolver-only') { o.resolverOnly = true; o.resolverOnlyScope = parseResolverOnlyScope(true, '--resolver-only'); }
    else if (a.startsWith('--resolver-only=')) { o.resolverOnlyScope = parseResolverOnlyScope(a.slice('--resolver-only='.length), '--resolver-only'); o.resolverOnly = o.resolverOnlyScope.all || o.resolverOnlyScope.harnesses.includes('hermes'); }
    else if (a === '--no-resolver-only') { o.noResolverOnly = true; o.noResolverOnlyScope = parseResolverOnlyScope(true, '--no-resolver-only'); }
    else if (a.startsWith('--no-resolver-only=')) { o.noResolverOnlyScope = parseResolverOnlyScope(a.slice('--no-resolver-only='.length), '--no-resolver-only'); o.noResolverOnly = o.noResolverOnlyScope.all || o.noResolverOnlyScope.harnesses.includes('hermes'); }
    else if (a === '--approve-hooks') o.approveHooks = true;
    else if (a === '--keep-mine') o.conflict = o.conflict === 'take-upstream' ? 'both' : 'keep-mine';
    else if (a === '--take-upstream') o.conflict = o.conflict === 'keep-mine' ? 'both' : 'take-upstream';
    else if (a === '--harness') {
      o.harness = value({ allowEmpty: true }).split(',').map((s) => s.trim()).filter(Boolean);
      if (!o.harness.length) throw new GskillsError('GSKILLS_USAGE', '--harness needs at least one harness.', { fix: 'Use --harness with ' + HARNESS_IDS.filter((h) => h !== 'openclaw').join(', ') + ' (comma-separated), --harness openclaw, or leave it out to auto-detect' });
    }
    else if (a === '--skip-harness') {
      const skipped = value({ allowEmpty: true }).split(',').map((s) => s.trim()).filter(Boolean);
      if (!skipped.length) throw new GskillsError('GSKILLS_USAGE', '--skip-harness needs at least one harness.', { fix: 'Use --skip-harness grok or --skip-harness grok,muse' });
      o.skipHarness.push(...skipped);
    }
    else if (a === '--take-upstream-skill') o.takeUpstreamSkills.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--mine-merge') {
      o.mineMerge = value();
      if (!['auto', 'ask'].includes(o.mineMerge)) throw new GskillsError('GSKILLS_USAGE', '--mine-merge takes auto or ask.', { fix: 'install.mjs --mine-merge auto   (or ask)' });
    }
    else if (a === '--release') o.release = value();
    else if (a === '--origin') o.origin = value();
    else if (a === '--expect-commit') o.expectCommit = value();
    else if (a === '--expect-manifest') o.expectManifest = value();
    else if (a === '--verified-source') o.verifiedSource = value();
    else if (a === '--sync-lock-token') o.syncLockToken = value();
    else if (a === '--no-openclaw-index') o.noOpenclawIndex = true;
    else if (a === '--no-schedule') o.noSchedule = true;
    else if (a === '--no-auto-update') o.noAutoUpdate = true;
    else if (a === '--force-schedule') o.forceSchedule = true;
    else if (a === '--sync-channel') {
      const ch = value();
      if (ch !== 'stable' && ch !== 'main') throw new GskillsError('GSKILLS_USAGE', '--sync-channel takes stable or main.', { fix: 'install.mjs --sync-channel stable' });
      o.syncChannel = ch;
    } else if (a === '--schedule-every') {
      o.scheduleEvery = parseIntervalHours(value());
    }
    else if (a === '--level') o.level = value();
    else if (a === '--rule') o.rule = value();
    else if (a === '--set') o.sets.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--remove-set') o.removeSets.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--all') o.all = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new GskillsError('GSKILLS_USAGE', 'Unknown option ' + a + '.', { fix: 'install.mjs --help' });
  }
  if (o.standalone && o.installProfile && o.installProfile !== 'standalone') {
    throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --standalone with --install-profile ' + o.installProfile + '.', {
      fix: 'Use --standalone (or --install-profile standalone), or drop --standalone when passing --install-profile ' + o.installProfile + '.',
    });
  }
  if (o.installProfile === 'standalone') o.standalone = true;
  if (o.standalone && o.linkBrain) throw new GskillsError('GSKILLS_USAGE', 'Cannot pass both --standalone and --link-brain.', { fix: 'Use --standalone to install without GBrain, or --link-brain to link a configured GBrain.' });
  if (o.openclawWorkspace && o.installProfile === 'gbrain') {
    throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --openclaw-workspace with --install-profile gbrain.', {
      fix: 'Standalone OpenClaw workspaces support --standalone or --install-profile remote; drop --openclaw-workspace for a host GBrain OpenClaw install.',
    });
  }
  if (o.migrateConfirm && !o.migrateCodex) o.migrateCodex = 'apply';
  if (o.rollback && (o.migrateCodex || o.migrateConfirm)) {
    throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --migrate-codex (or --migrate-confirm) with --rollback.', {
      fix: 'Run install.mjs --rollback to undo an install, or install.mjs --migrate-codex preview to inspect Codex symlinks.',
    });
  }
  if (o.dryRun && (o.migrateCodex === 'apply' || o.migrateConfirm)) {
    throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --migrate-codex apply (or --migrate-confirm) with --dry-run.', {
      fix: 'Use --migrate-codex preview to inspect changes without modifying Codex symlinks.',
    });
  }
  if (o.migrateSelect) parseMigrationSelect(o.migrateSelect);
  if (o.hermesHome && o.hermesProfile) throw new GskillsError('GSKILLS_USAGE', '--hermes-home and --hermes-profile cannot both be set.', { fix: 'Pick either --hermes-home <dir> or --hermes-profile <name>.' });
  if (o.withBrain && o.noWithBrain) throw new GskillsError('GSKILLS_USAGE', '--with-brain and --no-with-brain cannot both be set.', { fix: 'Pick either --with-brain or --no-with-brain.' });
  if (o.gbrainBin && o.gbrainRoot) throw new GskillsError('GSKILLS_USAGE', '--gbrain-bin and --gbrain-root cannot both be set.', { fix: 'Pick either --gbrain-bin <path> or --gbrain-root <dir>.' });
  if (o.brainBridge && (o.gbrainBin || o.gbrainRoot)) throw new GskillsError('GSKILLS_USAGE', '--brain-bridge cannot be combined with --gbrain-bin or --gbrain-root.', { fix: 'Pick either a remote gbrain launcher (--gbrain-root / --gbrain-bin) or --brain-bridge <executable>.' });
  if (o.noWithBrain && (o.brainBridge || o.gbrainBin || o.gbrainRoot)) throw new GskillsError('GSKILLS_USAGE', '--no-with-brain cannot be combined with --brain-bridge, --gbrain-bin, or --gbrain-root.', { fix: 'Drop the remote adapter option when passing --no-with-brain.' });
  if (o.all && o.removeSets.length) throw new GskillsError('GSKILLS_USAGE', '--all and --remove-set cannot both be set.', { fix: 'Pick one.' });
  if (o.conflict === 'both') throw new GskillsError('GSKILLS_USAGE', '--keep-mine and --take-upstream cannot both be set.', { fix: 'Pick one.' });
  if (o.conflict === 'take-upstream' && o.takeUpstreamSkills.length) throw new GskillsError('GSKILLS_USAGE', '--take-upstream already replaces every edited skill, so --take-upstream-skill adds nothing.', { fix: 'Pick one.' });
  if (o.conflict === 'keep-mine' && o.mineMerge === 'auto') throw new GskillsError('GSKILLS_USAGE', '--keep-mine leaves merges waiting and --mine-merge auto applies them, so they cannot both be set.', { fix: 'Pick one.' });
  if (o.hostStepsDone.length && !o.rollback) throw new GskillsError('GSKILLS_USAGE', '--host-steps-done requires --rollback.', { fix: 'install.mjs --rollback --host-steps-done <op-id>' });
  if (o.quarantineJournal && !o.rollback) throw new GskillsError('GSKILLS_USAGE', '--quarantine-journal requires --rollback.', { fix: 'install.mjs --rollback --quarantine-journal --yes' });
  if (o.quarantineJournal && (o.hostStepsDone.length || o.force)) throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --quarantine-journal with --force or --host-steps-done.', { fix: 'install.mjs --rollback --quarantine-journal --yes' });
  if (o.release !== null && o.rollback) throw new GskillsError('GSKILLS_USAGE', '--release and --rollback cannot both be set.', { fix: 'To go back to an earlier release, install it: install.mjs --release <tag>' });
  if (o.verifiedSource !== null && (o.release !== null || o.rollback)) throw new GskillsError('GSKILLS_USAGE', '--verified-source cannot be combined with --release or --rollback.', { fix: 'Run install.mjs --verified-source <descriptor> on its own.' });
  if (o.origin !== null && o.release === null && !o.resume) throw new GskillsError('GSKILLS_USAGE', '--origin goes with --release.', { fix: 'install.mjs --release <tag> --origin <url>' });
  checkReleaseArgs(o);
  return o;
}

const HARNESS_DETECTORS = Object.freeze({
  'claude-code': (env) => { const v = claude.claudeVersion(env); return v ? { status: 'ok', version: v } : { status: 'missing', version: null }; },
  codex: (env) => { const v = codex.codexVersion(env); return v ? { status: 'ok', version: v } : { status: 'missing', version: null }; },
  hermes: (env) => hermes.detectHermes(env),
  grok: (env) => grok.detectGrok(env),
  muse: (env) => muse.detectMuse(env),
  gemini: (env) => gemini.detectGemini(env),
  pi: (env) => pi.detectPi(env),
  'grok-bot': (env, opts = {}) => {
    const target = grokBot.detectGrokBotTarget({
      cliDir: opts.grokBotDir ?? null,
      env,
      priorGrokBot: opts.prior?.['grok-bot'] ?? null,
      paths: opts.paths ?? gskillsPaths(env),
      srcDir: opts.srcDir ?? null,
      dryRun: Boolean(opts.dryRun),
    });
    return { status: 'ok', version: 'folder-host', target };
  },
  openclaw: (env) => { const v = openclaw.openclawVersion(env); return v ? { status: 'ok', version: v } : { status: 'missing', version: null }; },
});

function unknownHarnessFix(unknown) {
  const lower = unknown.map((u) => String(u).toLowerCase());
  const hints = [];
  if (lower.some((u) => u === 'grokbot' || u === 'grok_bot')) {
    hints.push('Did you mean "--harness grok-bot" (Grok Bot hosted box) or "--harness grok" (Grok Build CLI)?');
  }
  if (lower.some((u) => u === 'grok-build' || u === 'grokbuild')) {
    hints.push('Did you mean "--harness grok" (Grok Build CLI) or "--harness grok-bot" (Grok Bot hosted box)?');
  }
  const nonOc = HARNESS_IDS.filter((h) => h !== 'openclaw').join(', ');
  hints.push('Use --harness with ' + nonOc + ' (comma-separated) or --harness openclaw');
  return hints.join(' ');
}

export function resolveHarnesses(want, env, { skip = [], prior = null, allDetached = false, openclawWorkspace = null, grokBotDir = null, paths = null, srcDir = null, dryRun = false } = {}) {
  const detOpts = { prior, grokBotDir, paths, srcDir, dryRun };
  const skipList = [...new Set(skip)];
  const unknownSkip = skipList.filter((h) => !isKnownHarness(h));
  if (unknownSkip.length) {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown harness in --skip-harness: ' + unknownSkip.join(', ') + '.', { fix: 'Use known harnesses: ' + HARNESS_IDS.filter((h) => h !== 'openclaw').join(', ') });
  }
  const skipSet = new Set(skipList);
  const { requested, unknown, explicit } = filterRequestedHarnesses(want);
  if (explicit && requested.includes('openclaw')) {
    const others = [...requested, ...unknown].filter((h) => h !== 'openclaw');
    if (others.length) throw new GskillsError('GSKILLS_USAGE', 'OpenClaw installs on its own, not together with ' + others.join(' and ') + '.', { fix: 'install.mjs --harness openclaw   (with its own GSKILLS_HOME), and install the others in a separate run' });
    const det = HARNESS_DETECTORS.openclaw(env, detOpts);
    if (det.status !== 'ok') {
      if (openclawWorkspace) {
        return { harnesses: { openclaw: 'standalone' }, autoDetectedOptional: new Set(), coldNotices: [], unionOffers: [], explicit: true };
      }
      throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'Asked for openclaw, which is not on PATH or does not answer "openclaw --version".', { fix: installHelpFor('openclaw'), context: { path: env.PATH } });
    }
    return { harnesses: { openclaw: det.version }, autoDetectedOptional: new Set(), coldNotices: [], unionOffers: [], explicit: true };
  }
  if (unknown.length) {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown harness ' + unknown.join(', ') + '.', { fix: unknownHarnessFix(unknown) });
  }
  if (explicit) {
    const overlap = requested.filter((h) => skipSet.has(h));
    if (overlap.length) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot both request and skip ' + overlap.join(', ') + '.', { fix: 'Drop --skip-harness or remove it from --harness' });
    }
    const detected = Object.fromEntries(requested.map((h) => [h, HARNESS_DETECTORS[h](env, detOpts)]));
    if (detected.muse?.status === 'cold_launcher') {
      throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'Muse Code launcher found but not initialized yet.', {
        fix: 'Run "muse --version" once online, then re-run install.mjs --harness ' + requested.join(','),
        context: { path: env.PATH },
      });
    }
    const formatList = (items) => {
      if (items.length <= 1) return items[0] ?? '';
      if (items.length === 2) return items[0] + ' and ' + items[1];
      return items.slice(0, -1).join(', ') + ', and ' + items[items.length - 1];
    };
    const formatInstallHelps = (items) => (
      items.length === 1
        ? installHelpFor(items[0])
        : items.map((h) => harnessLabel(h) + ': ' + installHelpFor(h)).join('  |  ')
    );
    const missing = requested.filter((h) => detected[h]?.status !== 'ok');
    if (missing.length) {
      throw new GskillsError(
        'GSKILLS_HARNESS_NOT_FOUND',
        'Asked for ' + formatList(missing) + (missing.length === 1 ? ', which is not installed or not on PATH.' : ', which are not installed or not on PATH.'),
        {
          fix: formatInstallHelps(missing),
          context: { path: env.PATH },
        },
      );
    }
    return {
      harnesses: Object.fromEntries(requested.map((h) => [h, detected[h].version])),
      grokBotTarget: detected['grok-bot']?.target ?? null,
      autoDetectedOptional: new Set(),
      coldNotices: [],
      unionOffers: [],
      explicit: true,
    };
  }

  // Rerun / upgrade without --harness: preserve active prior harnesses (Decision B1)
  // and print union --harness offers for any newly detected harnesses on PATH.
  const activePrior = prior
    ? Object.entries(prior)
        .filter(([h, r]) => isKnownHarness(h) && h !== 'openclaw' && r?.status !== 'failed' && !skipSet.has(h))
        .map(([h]) => h)
    : [];
  if (!activePrior.length && prior && Object.keys(prior).length && skipSet.size) {
    throw new GskillsError('GSKILLS_USAGE', 'No installed harness remains after --skip-harness.', { fix: 'Use --harness to explicitly select a replacement, or run gskills uninstall.' });
  }
  if (!activePrior.length && allDetached) {
    throw new GskillsError('GSKILLS_USAGE', 'All harnesses were detached from this gskills installation; pass --harness <id> to attach one again.', { fix: 'Run install.mjs --harness <id> (for example --harness grok-bot) or gskills uninstall --yes for a full teardown.' });
  }
  if (activePrior.length) {
    const detectedPrior = Object.fromEntries(activePrior.map((h) => [h, HARNESS_DETECTORS[h](env, detOpts)]));
    if (detectedPrior.muse?.status === 'cold_launcher') {
      throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'Muse Code launcher found but not initialized yet.', {
        fix: 'Run "muse --version" once online, then re-run install.mjs',
        context: { path: env.PATH },
      });
    }
    const missingPrior = activePrior.filter((h) => detectedPrior[h]?.status !== 'ok');
    if (missingPrior.length) {
      const priorList = missingPrior.length <= 2
        ? missingPrior.join(' and ')
        : missingPrior.slice(0, -1).join(', ') + ', and ' + missingPrior[missingPrior.length - 1];
      const priorFix = missingPrior.length === 1
        ? installHelpFor(missingPrior[0])
        : missingPrior.map((h) => harnessLabel(h) + ': ' + installHelpFor(h)).join('  |  ');
      throw new GskillsError(
        'GSKILLS_HARNESS_NOT_FOUND',
        (missingPrior.length === 1 ? 'Previously installed harness ' : 'Previously installed harnesses ') + priorList + (missingPrior.length === 1 ? ' is not on PATH.' : ' are not on PATH.'),
        {
          fix: priorFix + '   (or narrow harnesses explicitly with --harness)',
          context: { path: env.PATH },
        },
      );
    }
    const harnesses = Object.fromEntries(activePrior.map((h) => [h, detectedPrior[h].version]));
    const unionOffers = [];
    const coldNotices = [];
    for (const h of requested) {
      if (activePrior.includes(h) || skipSet.has(h)) continue;
      const det = HARNESS_DETECTORS[h](env);
      const unionFlag = formatHarnessUnion(activePrior, [h]);
      if (det.status === 'ok') {
        unionOffers.push(harnessLabel(h) + ' found; add with: install.mjs ' + unionFlag);
      } else if (det.status === 'cold_launcher') {
        coldNotices.push('Muse Code launcher found but not initialized: run "muse --version" once online, then re-run install.mjs ' + unionFlag);
      }
    }
    return { harnesses, grokBotTarget: detectedPrior['grok-bot']?.target ?? null, autoDetectedOptional: new Set(), coldNotices, unionOffers, explicit: false };
  }

  // Fresh install without --harness: auto-detect every autoDetect harness minus --skip-harness.
  const candidates = requested.filter((h) => !skipSet.has(h));
  if (!candidates.length) {
    throw new GskillsError('GSKILLS_USAGE', '--skip-harness excluded every auto-detected harness.', { fix: 'Pass --harness <name> or leave at least one harness unskipped' });
  }
  const detected = Object.fromEntries(candidates.map((h) => [h, HARNESS_DETECTORS[h](env)]));
  const harnesses = Object.fromEntries(
    candidates.filter((h) => detected[h]?.status === 'ok').map((h) => [h, detected[h].version]),
  );
  const foundIds = Object.keys(harnesses);
  const coldNotices = [];
  if (detected.muse?.status === 'cold_launcher') {
    const unionFlag = formatHarnessUnion(foundIds, ['muse']);
    coldNotices.push('Muse Code launcher found but not initialized: run "muse --version" once online, then re-run install.mjs ' + unionFlag);
  }
  if (!foundIds.length) {
    const coldHint = detected.muse?.status === 'cold_launcher'
      ? 'Muse Code launcher found but not initialized: run "muse --version" once online, then run the installer again. Or '
      : '';
    throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'No supported harness (Claude Code, Codex, Hermes Agent, Grok Build, Muse Code, or Gemini CLI) was found on PATH.', {
      fix: coldHint + 'Install any supported harness — Claude Code: ' + installHelpFor('claude-code')
        + '; Codex: ' + installHelpFor('codex')
        + '; Hermes Agent: ' + installHelpFor('hermes')
        + '; Grok Build: ' + installHelpFor('grok')
        + '; Muse Code: ' + installHelpFor('muse')
        + '; Gemini CLI: ' + installHelpFor('gemini')
        + ' (or pass --harness pi for Pi) — then run the installer again',
      context: { path: env.PATH },
    });
  }
  const autoDetectedOptional = new Set(foundIds.filter((h) => PLUGIN_HOST_IDS.includes(h) || (h === 'gemini' && !prior?.gemini)));
  return { harnesses, autoDetectedOptional, coldNotices, unionOffers: [], explicit: false };
}

export function detectHarnesses(want, env, opts) {
  return resolveHarnesses(want, env, opts).harnesses;
}

export function resolveGbrainForRollback(paths, env, { state = null, preferred = null } = {}) {
  if (preferred?.bin) {
    const rbEnv = preferred.env ?? env;
    return { bin: preferred.bin, env: rbEnv, gb: new Gbrain(preferred.bin, rbEnv) };
  }
  const bin = findGbrain(paths, env);
  if (!bin) return { bin: null, env, gb: null };
  const needsGbrain = !state || hasLocalGbrain(state) || (!isRemoteProfile(state) && (Boolean(state.harnesses?.openclaw) || Boolean(state.harnesses?.hermes)));
  if (!needsGbrain) return { bin, env, gb: new Gbrain(bin, env) };
  try {
    const probe = probeGbrain(bin, paths, env);
    const rbEnv = probe.selected_env ?? env;
    return { bin, env: rbEnv, gb: new Gbrain(bin, rbEnv) };
  } catch {
    return { bin, env, gb: new Gbrain(bin, env) };
  }
}

async function ensureGbrain(ctx) {
  const { paths, env, floor, opts, log } = ctx;
  const explicitStandaloneFlag = opts.installProfile === 'standalone' || (opts.standalone && !ctx.openclaw);
  const explicitRemoteFlag = opts.installProfile === 'remote';
  const explicitLocalFlag = opts.installProfile === 'gbrain';
  const hasRemoteAssertion = Boolean(opts.expectedUrl || opts.expectedPrincipal);
  const explicitCliLauncherArg = Boolean(opts.gbrainBin || opts.gbrainRoot);
  const priorRemote = isRemoteProfile(ctx.prior) && !explicitLocalFlag;
  if (explicitStandaloneFlag) {
    return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: true, remote: null };
  }
  if (ctx.openclawStandaloneWorkspace && explicitLocalFlag) {
    throw new GskillsError(
      'GSKILLS_USAGE',
      'Cannot combine an OpenClaw workspace install with --install-profile gbrain.',
      { fix: 'Use --install-profile remote for a remote brain, or uninstall and run install.mjs --harness openclaw without --openclaw-workspace for a local GBrain gateway install.' },
    );
  }
  if ((ctx.openclawStandalone || ctx.openclawStandaloneWorkspace) && (opts.standalone || (!explicitRemoteFlag && !explicitLocalFlag && !priorRemote && !explicitCliLauncherArg && !hasRemoteAssertion))) {
    return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(opts.standalone), remote: null };
  }
  if (ctx.onGrokBotOnly && !opts.linkBrain && !explicitRemoteFlag && !explicitLocalFlag && !priorRemote && !hasLocalGbrain(ctx.prior)) {
    return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(opts.standalone || ctx.prior?.standalone_explicit), remote: null };
  }
  if (isStandaloneProfile(ctx.prior) && !opts.linkBrain && !explicitRemoteFlag && !explicitLocalFlag && !explicitCliLauncherArg && !hasRemoteAssertion) {
    return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(ctx.prior?.standalone_explicit), remote: null };
  }

  const allowMissingRootEnv = !explicitRemoteFlag && !priorRemote && !explicitCliLauncherArg && !hasRemoteAssertion;
  let resolved = resolveLauncher(
    paths,
    {
      gbrainBin: opts.gbrainBin,
      gbrainRoot: opts.gbrainRoot,
      state: explicitLocalFlag ? null : ctx.prior,
      allowMissingRootEnv,
    },
    env,
  );
  // Ambient GBRAIN_ROOT may point to a local GBrain source checkout (no bin/gbrain);
  // when remote mode was not explicitly requested, fall back cleanly to PATH/local lookup.
  if (!resolved.ok && resolved.source === 'root-env' && allowMissingRootEnv) {
    resolved = resolveLauncher(
      paths,
      {
        gbrainBin: opts.gbrainBin,
        gbrainRoot: opts.gbrainRoot,
        state: explicitLocalFlag ? null : ctx.prior,
      },
      { ...env, GBRAIN_ROOT: '' },
    );
  }
  const bin = resolved.ok ? resolved.bin : null;
  const gbrainRoot = resolved.ok ? resolved.gbrainRoot : null;
  const connection = resolved.ok ? resolved.connection : null;

  if (!bin) {
    if (explicitRemoteFlag || hasRemoteAssertion || priorRemote) {
      throw new GskillsError(
        'GSKILLS_REMOTE_NOT_CONFIGURED',
        explicitRemoteFlag
          ? 'Remote install profile requested, but no executable gbrain thin-client launcher was found.'
          : hasRemoteAssertion
            ? 'Remote identity assertion (--expected-url / --expected-principal) requested, but no executable gbrain thin-client launcher was found.'
            : 'Existing remote install profile requires an executable gbrain thin-client launcher, but none was found.',
        {
          fix: 'gbrain connect "https://<BRAIN_HOST>/mcp" --harness "<GBRAIN_HARNESS_ID>" --credentials-file "<HANDOFF_FILE>" --root "<GBRAIN_ROOT>" --install, then pass --gbrain-bin <launcher> or set GBRAIN_BIN.',
        },
      );
    }
    if (ctx.openclaw) {
      throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'GBrain is not on PATH. On an OpenClaw host gskills uses the GBrain the gateway runs, and never installs or initializes one itself.', { fix: 'Put the folder that holds the gateway\'s gbrain command on PATH, or pass --openclaw-workspace <dir> for a standalone workspace install, then run the installer again' });
    }
    if (opts.linkBrain || explicitLocalFlag || hasLocalGbrain(ctx.prior) || (ctx.prior && !ctx.prior.install_profile)) {
      throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'A configured GBrain installation was not found at ' + paths.gbrainDir + '.', { fix: GBRAIN_INSTALL + ' (if missing), then ' + GBRAIN_INIT + ' and gskills link-brain. For an existing brain, check GBRAIN_HOME and PATH, or pass --standalone.' });
    }
    return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(ctx.prior?.standalone_explicit), remote: null };
  }

  const verifyLocalGbrainConfig = () => {
    let config;
    try { config = readJson(paths.gbrainConfig, {}); } catch {
      throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'Cannot read the GBrain configuration at ' + paths.gbrainConfig + '.', { fix: 'Check GBRAIN_HOME and repair the configuration before linking, or pass --standalone to install without GBrain.' });
    }
    const hasLocalDb = ['pglite', 'rust'].includes(config?.engine) || Boolean(config?.database_url || config?.database_path);
    const hasRemoteMcp = Boolean(config?.remote_mcp?.mcp_url);
    return { hasLocalDb, hasRemoteMcp };
  };

  let shouldProbeRemote = Boolean(
    explicitRemoteFlag ||
    priorRemote ||
    hasRemoteAssertion ||
    (explicitCliLauncherArg && !explicitLocalFlag) ||
    connection?.status === 'installed',
  );
  let checkedLocalDb = false;
  if (!shouldProbeRemote && !ctx.openclaw) {
    if (isStandaloneProfile(ctx.prior) && !opts.linkBrain && !explicitLocalFlag) {
      return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(ctx.prior?.standalone_explicit), remote: null };
    }
    const { hasLocalDb, hasRemoteMcp } = verifyLocalGbrainConfig();
    checkedLocalDb = true;
    if (hasRemoteMcp && !hasLocalDb) {
      shouldProbeRemote = true;
    } else if (!hasLocalDb) {
      if (opts.linkBrain || explicitLocalFlag || hasLocalGbrain(ctx.prior) || (ctx.prior && !ctx.prior.install_profile)) {
        throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'A configured GBrain installation was not found at ' + paths.gbrainDir + '.', { fix: GBRAIN_INSTALL + ' (if missing), then ' + GBRAIN_INIT + ' and gskills link-brain. For an existing brain, check GBRAIN_HOME and PATH, or pass --standalone.' });
      }
      return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(ctx.prior?.standalone_explicit), remote: null };
    }
  }

  if (shouldProbeRemote) {
    const neededOps = collectNeededRemoteOps(ctx.modes);
    const readOnlyProbe = Boolean(opts.dryRun || opts.migrateCodex === 'preview');
    const allowOfflineReceipt = Boolean(connection?.status === 'installed' && (readOnlyProbe || (!ctx.prior && connection.verified === false)));
    let remoteProbe;
    try {
      remoteProbe = probeGbrainCapabilities(bin, {
        env,
        gbrainRoot,
        connection,
        neededOps,
        traceDir: readOnlyProbe ? null : paths.traces,
        expectedUrl: opts.expectedUrl,
        expectedPrincipal: opts.expectedPrincipal,
        allowOfflineReceipt,
      });
    } catch (err) {
      if (
        err instanceof GskillsError &&
        err.code === 'GSKILLS_REMOTE_UNREACHABLE' &&
        (opts.allowCachedRemote || ctx.allowCachedRemote) &&
        !hasRemoteAssertion &&
        canReuseCachedRemote(ctx.prior, { bin, connection })
      ) {
        log('Warning: remote GBrain host unreachable; reusing recorded remote capability snapshot.');
        return {
          profile: 'remote',
          bin,
          version: null,
          env,
          bun: null,
          bun_runtime: null,
          remote: {
            profile: 'remote',
            transport: ctx.prior.remote_transport ?? 'oauth',
            probe: ctx.prior.remote_probe ?? 'verified',
            gbrain_bin: bin,
            gbrain_root: gbrainRoot ?? ctx.prior.gbrain_root ?? null,
            remote_connection_id: ctx.prior.remote_connection_id ?? null,
            remote_receipt_id: Object.hasOwn(ctx.prior, 'remote_receipt_id')
              ? (ctx.prior.remote_receipt_id ?? null)
              : (ctx.prior.remote_connection_id ?? null),
            capabilities: ctx.prior.remote_capabilities,
            reused_cached: true,
          },
        };
      }
      throw err;
    }
    if (remoteProbe.profile === 'remote') {
      if (explicitLocalFlag) {
        throw new GskillsError('GSKILLS_REMOTE_UNSUPPORTED', 'GBrain launcher reported remote transport "' + remoteProbe.transport + '" while --install-profile gbrain was requested.', {
          fix: 'Use --install-profile remote or point to a local host GBrain installation.',
          context: { gbrain_bin: bin, transport: remoteProbe.transport },
        });
      }
      return { profile: 'remote', bin, version: null, env, bun: null, bun_runtime: null, remote: remoteProbe };
    }
    if (remoteProbe.profile === 'gbrain' && (explicitRemoteFlag || hasRemoteAssertion)) {
      throw new GskillsError(
        hasRemoteAssertion ? 'GSKILLS_REMOTE_AUTH_FAILED' : 'GSKILLS_REMOTE_UNSUPPORTED',
        'GBrain launcher reported transport "local" while remote profile/identity was requested.',
        {
          fix: 'Connect a remote brain with gbrain connect ... --install and pass --gbrain-bin <launcher>, or drop --install-profile remote.',
          context: { gbrain_bin: bin, transport: remoteProbe.transport },
        },
      );
    }
    if (remoteProbe.profile === 'gbrain' && (ctx.openclawStandalone || ctx.openclawStandaloneWorkspace)) {
      if (ctx.openclawStandaloneWorkspace && explicitCliLauncherArg) {
        throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --openclaw-workspace with a local GBrain launcher.', {
          fix: 'Pass a remote GBrain launcher (--gbrain-bin <remote-launcher>) or drop --openclaw-workspace for a local GBrain OpenClaw install.',
          context: { gbrain_bin: bin },
        });
      }
      return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(opts.standalone), remote: null };
    }
    if (remoteProbe.profile === 'gbrain' && !ctx.openclaw && !checkedLocalDb) {
      const { hasLocalDb } = verifyLocalGbrainConfig();
      if (!hasLocalDb) {
        if (opts.linkBrain || explicitLocalFlag || hasLocalGbrain(ctx.prior) || (ctx.prior && !ctx.prior.install_profile)) {
          throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'A configured GBrain installation was not found at ' + paths.gbrainDir + '.', { fix: GBRAIN_INSTALL + ' (if missing), then ' + GBRAIN_INIT + ' and gskills link-brain. For an existing brain, check GBRAIN_HOME and PATH, or pass --standalone.' });
        }
        return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(ctx.prior?.standalone_explicit), remote: null };
      }
    }
  }
  if (ctx.openclawStandalone || ctx.openclawStandaloneWorkspace) {
    return { profile: 'standalone', bin: null, version: null, env, bun: null, bun_runtime: null, standalone_explicit: Boolean(opts.standalone), remote: null };
  }

  const probe = probeGbrain(bin, paths, env);
  const bunCtx = {
    gbrain: bin,
    bun_selected: probe.selected_bun ? { path: probe.selected_bun.path, version: probe.selected_bun.version, source: probe.selected_bun.source } : null,
    bun_candidates: probe.bun_runtime.candidates.map((c) => ({ source: c.source, path: c.path, version: c.version, ok: c.ok, exit_code: c.exit_code })),
  };
  if (probe.runtime_error) {
    const fail = probe.final_failure ?? probe.initial_failure;
    const initFail = probe.initial_failure;
    const detail = fail?.reason ?? 'runtime error';
    const tried = formatBunCandidates(probe.bun_runtime);
    if (env.GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR === '1') {
      log('Warning: probing GBrain at ' + bin + ' failed (' + detail + '); continuing because GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR=1 (for testing only).');
      return { profile: 'gbrain', bin, version: null, env: probe.selected_env ?? env, bun: probe.selected_bun ?? probe.bun_runtime.selected, bun_runtime: probe.bun_runtime, probe, remote: null };
    }
    throw new GskillsError(
      'GSKILLS_GBRAIN_RUNTIME_ERROR',
      'Probing GBrain at ' + bin + ' failed (' + detail + ') with bun candidates [' + tried + ']. This is a runtime error, not a GBrain version below floor.',
      {
        fix: 'Put a current bun (such as ' + paths.bunBin + ') ahead of PATH, repair GBrain (' + GBRAIN_INSTALL + '), or install without GBrain using: install.mjs --standalone',
        context: {
          ...bunCtx,
          exit_code: fail?.exit_code ?? null,
          stderr: fail?.stderr || undefined,
          initial_failure: initFail && initFail !== fail ? { bun: initFail.bun, exit_code: initFail.exit_code, stderr: initFail.stderr, reason: initFail.reason } : undefined,
          attempts: probe.attempts,
        },
      },
    );
  }
  if (probe.fallback_used && probe.initial_failure) {
    const initBun = probe.initial_failure.bun;
    const selBun = probe.selected_bun;
    log(
      'Note: probing ' + bin + ' with PATH bun ' + (initBun?.version ?? 'unknown') + ' (' + (initBun?.path ?? 'bun') + ') failed (' + probe.initial_failure.reason + '); ' +
      'using ' + selBun.path + ' (bun ' + selBun.version + ') instead, which detected GBrain ' + probe.version + '.',
    );
  } else if (probe.preferred_newer_home_bun && probe.selected_bun) {
    const pathBun = probe.bun_runtime.path_bun;
    log(
      'Note: preferring newer ' + probe.selected_bun.path + ' (bun ' + probe.selected_bun.version + ') over PATH ' + (pathBun?.path ?? 'bun') + ' (bun ' + (pathBun?.version ?? 'unknown') + ') for GBrain ' + probe.version + ' (' + bin + ').',
    );
  }
  const version = probe.version;
  if (belowFloor(version, floor)) {
    if (env.GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR === '1') {
      log('Warning: GBrain ' + version + ' is below the ' + floor + ' gskills needs; continuing because GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR=1 (for testing only).');
    } else {
      const viaNote = probe.fallback_used && probe.initial_failure
        ? ' (at ' + bin + ', via ' + probe.selected_bun.path + ' ' + probe.selected_bun.version + ' after PATH bun ' + (probe.initial_failure.bun?.version ?? 'unknown') + ' at ' + (probe.initial_failure.bun?.path ?? 'bun') + ' failed: ' + probe.initial_failure.reason + ')'
        : '';
      throw new GskillsError('GSKILLS_GBRAIN_TOO_OLD', 'GBrain ' + version + viaNote + ' is older than ' + floor + ', the lowest version gskills supports' + (ctx.floorWhy ?? '') + '.', {
        fix: GBRAIN_INSTALL + '   (or install standalone without GBrain: install.mjs --standalone)',
        context: {
          ...bunCtx,
          gbrain_version: version,
          floor,
          ...(probe.fallback_used && probe.initial_failure ? { initial_failure: probe.initial_failure } : {}),
        },
      });
    }
  }
  return { profile: 'gbrain', bin, version, env: probe.selected_env ?? env, bun: probe.selected_bun ?? probe.bun_runtime.selected, bun_runtime: probe.bun_runtime, probe, remote: null };
}

const named = (s) => '"' + s.name + '"' + (s.dest && !s.config ? ' in the copy Claude Code loads (' + s.dest + ')' : '');

async function resolveConflicts(ctx, plan) {
  const { opts, paths, log, fromInstalled } = ctx;
  if (fromInstalled) {
    plan.keep.push(...plan.conflict.filter((s) => !s.drop));
    plan.conflict = plan.conflict.filter((s) => s.drop);
  }
  if (opts.conflict === 'take-upstream') {
    if (!fromInstalled) { plan.update.push(...plan.keep); plan.keep = []; }
    plan.update.push(...plan.conflict);
    plan.conflict = [];
    return;
  }
  if (!plan.conflict.length) return;
  let choice = opts.conflict ?? (opts.yes ? 'keep-mine' : null);
  if (!choice && isTTY() && !opts.dryRun) {
    for (const s of plan.conflict) {
      const patch = writeDiff(paths, s);
      let a = '';
      const q = s.drop
        ? 'You edited ' + named(s) + ', which is in a set being removed (diff: ' + patch + '). Keep it installed (k) or remove it (t)? [k] '
        : 'You edited ' + named(s) + ' and a new version is available (diff: ' + patch + '). Keep yours (k) or take the new one (t)? [k] ';
      while (!/^[kt]$/.test(a)) a = (await ask(q)).toLowerCase() || 'k';
      (a === 'k' ? plan.keep : plan.update).push(s);
    }
    plan.conflict = [];
    return;
  }
  if (!choice) {
    const patches = plan.conflict.map((s) => writeDiff(paths, s));
    const drops = plan.conflict.filter((s) => s.drop);
    const what = drops.length === plan.conflict.length
      ? 'You edited ' + drops.map(named).join(', ') + ', which ' + (drops.length > 1 ? 'are' : 'is') + ' in a set being removed.'
      : 'You edited ' + plan.conflict.map(named).join(', ') + ' and this change replaces or removes ' + (plan.conflict.length > 1 ? 'them' : 'it') + '.';
    throw new GskillsError('GSKILLS_UPGRADE_CONFLICT', what + (ctx.savedFirst?.length ? ' With no terminal to ask in, no installed skill was changed.' : ' With no terminal to ask in, nothing was changed.'), {
      ...savedFirstStop(ctx),
      fix: 'add --keep-mine   (keep your edited skills installed; the default with --yes)\n                 add --take-upstream   (replace or remove them)',
      context: { diffs: patches.join(', ') },
    });
  }
  log((choice === 'keep-mine' ? 'Keeping your edits to ' : 'Replacing your edits to ') + plan.conflict.map((s) => s.name).join(', ') + '.');
  (choice === 'keep-mine' ? plan.keep : plan.update).push(...plan.conflict);
  plan.conflict = [];
}

// Saves the user's own skills before a command changes skills, so every edit is
// in their history first. It never stops the command: with git missing, autosave
// off, an OpenClaw home or a failed save, the edits stay where they are and the
// command's own handling of edited skills applies.
export function saveFirst(paths, env, state, log, { onMineSave = null, includeScheduleHint = false, onSaveDetail = null } = {}) {
  if (state?.harnesses?.openclaw) {
    const out = mine.autoCaptureOpenclaw(paths, env, state, { log, includeScheduleHint });
    if (onMineSave && out?.ran) onMineSave(out);
    onSaveDetail?.({
      saved: out?.stage0_saved ?? [],
      held: out?.held ?? [],
      refused: out?.refused ?? [],
      error: out?.error ?? null,
      skipped_reason: out?.ran ? null : 'openclaw_capture_inactive',
    });
    return out?.stage0_saved ?? [];
  }
  if (!state?.skills || !mine.autosaveOn(paths) || !which('git', env)) {
    const reason = !state?.skills ? 'no_skills' : !mine.autosaveOn(paths) ? 'autosave_off' : 'no_git';
    onSaveDetail?.({ saved: [], held: [], refused: [], error: null, skipped_reason: reason });
    return [];
  }
  const jPol = evaluateJournalLockPolicy(paths, 'auto_save', { env });
  if (!jPol.allow) {
    if (jPol.state === 'untrusted') {
      log('Your own skills were not saved first: the install journal ' + paths.journal + ' could not be read (' + jPol.classified.reason + '), so gskills cannot tell whether an install stopped part way. gskills mine save saves them once the journal reads again.');
      onSaveDetail?.({ saved: [], held: [], refused: [], error: null, skipped_reason: 'journal_unreadable' });
      return [];
    }
    const what = jPol.state === 'install_interrupted' ? 'install ' + (jPol.journal?.id ?? 'unknown') + ' stopped part way' : 'rollback of install ' + (jPol.journal?.id ?? 'unknown') + ' is still unfinished';
    log('Your own skills were not saved first: ' + what + ', so ' + paths.skills + ' may hold some of its copies. gskills mine save saves them once it has finished or been rolled back.');
    onSaveDetail?.({ saved: [], held: [], refused: [], error: null, skipped_reason: 'partial_install' });
    return [];
  }
  let r;
  try { r = mine.save(paths, env, state, [], { includeTracked: false }); } catch (e) {
    log('Your own skills were not saved first (' + (e.code ?? 'error') + '): ' + e.message + (e.fix ? ' Fix: ' + e.fix : ''));
    onSaveDetail?.({ saved: [], held: [], refused: [], error: e, skipped_reason: 'save_failed' });
    return [];
  }
  if (r.saved.length) log('Saved your own skills first: ' + r.saved.map((s) => s.skill).join(', ') + ' (gskills mine log lists every version).');
  for (const s of r.held) log('Held back ' + s.skill + ' (' + s.code + '): it is not in your history; a private copy is in ' + (s.copy ?? Object.values(s.copies).map((c) => c.copy).join(' and ')) + '. gskills mine status says why.');
  for (const s of r.refused) log('Not saved ' + s.skill + ' (' + s.code + '): ' + s.reasons.join('; ') + '.');
  onSaveDetail?.({ saved: r.saved, held: r.held, refused: r.refused, error: null, skipped_reason: null });
  return r.saved.map((s) => s.skill);
}

// The recovery line of a stop that comes after the save first: it changed no
// installed skill, and only the skills it names were saved to the history.
const savedFirstStop = (ctx) => (ctx.savedFirst?.length ? { side: 'partial', recovery: savedFirstRecovery(ctx.savedFirst) } : {});
const savedFirstRecovery = (saved) => 'No installed skill was changed. Before it stopped, gskills saved your own skills ' + saved.join(', ') + ' to your history in ~/.gskills/mine (gskills mine log lists them); that is all it changed.';

// The user's own skills as gskills mine status reads them, by name; empty
// where there is no history to read.
function mineSkills(paths, env, state) {
  if (!state?.skills || !which('git', env)) return new Map();
  try { return new Map(mine.status(paths, env, state, { includeHost: false }).skills.map((s) => [s.name, s])); } catch { return new Map(); }
}

// Runs before the install lock creates the gskills home, so a home that is,
// holds or sits inside an OpenClaw folder is refused before anything is written.
// A rollback must still work when OpenClaw cannot answer: it then checks the
// folders recorded at install, the state folder and the workspaces OpenClaw's
// config file names, read as plain JSON, and says so; a config file it cannot
// read that way refuses the rollback. It touches
// only the paths its journal lists, each still holding what the install wrote
// (anything else is GSKILLS_ROLLBACK_BLOCKED), and --force needs OpenClaw's answer.
function hasOpenclawGbrainIntent(paths, env, opts, prior) {
  if (opts?.standalone || opts?.installProfile === 'standalone') return false;
  if (opts?.installProfile === 'gbrain') return true;
  const explicitRemote = opts?.installProfile === 'remote' || Boolean(opts?.expectedUrl || opts?.expectedPrincipal);
  const priorRemote = isRemoteProfile(prior) && opts?.installProfile !== 'gbrain';
  const envRootBin = env.GBRAIN_ROOT?.trim() ? path.join(path.resolve(env.GBRAIN_ROOT.trim()), 'bin', 'gbrain') : null;
  const priorBin = typeof prior?.gbrain_bin === 'string' && prior.gbrain_bin.trim() && isExecutableFile(prior.gbrain_bin.trim())
    ? prior.gbrain_bin.trim()
    : null;
  const hasLauncher = Boolean(
    opts?.gbrainBin ||
    opts?.gbrainRoot ||
    env.GBRAIN_BIN?.trim() ||
    (envRootBin && isExecutableFile(envRootBin)) ||
    priorBin ||
    findGbrain(paths, env),
  );
  return Boolean(explicitRemote || priorRemote || hasLauncher);
}

export function guardOpenclawFolders(paths, env, opts, log = () => {}) {
  let prior = null;
  try { prior = readJson(paths.state, null); } catch {}
  const journal = readJournalTrusted(paths);
  let journaled = null;
  try { journaled = journal?.argv && parseArgs(journal.argv).harness; } catch {}
  const rec = prior?.harnesses?.openclaw;
  const setup = rec ?? journal?.openclaw;
  const onOpenclaw = Boolean(setup) || (opts.harness ?? []).includes('openclaw') || (journaled ?? []).includes('openclaw');
  const stateDir = openclaw.openclawStateDir(env);
  openclaw.refuseOtherSetup(setup, stateDir, env);
  const recorded = [...(rec?.folders ?? []), ...(rec?.state_dir ? [{ role: 'OpenClaw\'s state folder', path: rec.state_dir }] : [])];
  const targets = opts.rollback && journal?.status !== 'rolled_back' ? (journal?.touched ?? []) : [];
  let live;
  const standaloneWsArg = opts.openclawWorkspace ?? rec?.standalone_workspace ?? journal?.openclaw_standalone_workspace ?? null;
  const inferredRes = onOpenclaw && !standaloneWsArg && !hasOpenclawGbrainIntent(paths, env, opts, prior)
    ? openclaw.resolveStandaloneWorkspace(env, stateDir, null)
    : { ok: false, workspace: null };
  const inferredStandalone = Boolean(inferredRes.ok && inferredRes.workspace);
  const resolvedStandaloneWs = standaloneWsArg ?? (inferredStandalone ? inferredRes.workspace : null);
  const standalonePluginIntent = Boolean(
    onOpenclaw &&
    (opts.standalone || rec?.resolver_only || opts.resolverOnly || opts.resolverOnlyScope?.all || opts.resolverOnlyScope?.harnesses?.includes('openclaw') || !hasOpenclawGbrainIntent(paths, env, opts, prior)),
  );
  let cliCheckedAgents = false;
  try {
    if (onOpenclaw || fs.existsSync(stateDir)) {
      live = openclaw.openclawFolders(env, stateDir, { withAgents: onOpenclaw });
      cliCheckedAgents = onOpenclaw;
    } else {
      live = [];
    }
  } catch (e) {
    const canFallbackStandalone = Boolean(onOpenclaw && (resolvedStandaloneWs || standalonePluginIntent) && e.code === 'GSKILLS_OPENCLAW_NOT_FOUND');
    if (canFallbackStandalone) {
      const config = setup?.config_path ?? openclaw.openclawConfigPath(env, stateDir);
      const named = openclaw.configFileWorkspaces(env, config);
      if (named === null) throw e;
      live = [...openclaw.openclawFolders(env, stateDir), ...openclaw.defaultWorkspace(env), ...named];
    } else {
      if (!opts.rollback || opts.force || e.code !== 'GSKILLS_OPENCLAW_NOT_FOUND' || targets.some((t) => t.after === undefined)) throw e;
      const config = setup?.config_path ?? openclaw.openclawConfigPath(env, stateDir);
      const named = openclaw.configFileWorkspaces(env, config);
      if (!named) throw e;
      log('OpenClaw did not say where its agents keep their workspaces, so this rollback checks the folders recorded at install and the workspaces ' + config + ' names (read, not changed) instead. Changed paths stay blocked.');
      live = [...openclaw.openclawFolders(env, stateDir), ...openclaw.defaultWorkspace(env), ...named];
    }
  }
  let configWorkspaces = [];
  if (!cliCheckedAgents && (onOpenclaw || fs.existsSync(stateDir))) {
    const config = setup?.config_path ?? openclaw.openclawConfigPath(env, stateDir);
    const named = openclaw.configFileWorkspaces(env, config);
    if (onOpenclaw && named === null) {
      throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'OpenClaw config ' + config + ' cannot be parsed as plain JSON (or uses $include) and OpenClaw CLI did not answer agent workspaces, so gskills cannot verify workspace overlap safely. Nothing was changed.', {
        fix: 'openclaw config get agents --json   (verify OpenClaw answers agent workspaces), then run the installer again',
        context: { state_dir: stateDir, config_path: config },
      });
    }
    configWorkspaces = [...openclaw.defaultWorkspace(env), ...(named ?? [])];
  }
  const extraWs = resolvedStandaloneWs ? [{ role: 'OpenClaw standalone workspace', path: path.resolve(resolvedStandaloneWs) }] : [];
  const folders = [...recorded, ...live, ...configWorkspaces, ...extraWs];
  openclaw.refuseOverlap(paths.gskills, folders);
  if (onOpenclaw) openclaw.refuseCommandInside(path.join(paths.bunBin, 'gskills'), folders);
  const ownedStandaloneTargets = new Set(Array.isArray(journal?.openclaw_standalone_targets) ? journal.openclaw_standalone_targets.map((p) => path.resolve(p)) : []);
  const ownedStandaloneWorkspaces = [...new Set([
    ...(Array.isArray(journal?.openclaw_standalone_workspaces) ? journal.openclaw_standalone_workspaces : []),
    ...(journal?.openclaw_standalone_workspace ? [journal.openclaw_standalone_workspace] : []),
    ...(resolvedStandaloneWs ? [resolvedStandaloneWs] : []),
  ].filter((p) => typeof p === 'string' && p.trim()).map((p) => openclaw.realPath(path.resolve(p))))];
  for (const t of targets) {
    const tAbs = path.resolve(t.path);
    const tReal = openclaw.realPath(tAbs);
    const isOwnedStandaloneTarget = Boolean(
      ownedStandaloneTargets.has(tAbs) &&
      ownedStandaloneWorkspaces.some((wsReal) => tReal !== wsReal && tReal.startsWith(wsReal + path.sep)),
    );
    if (isOwnedStandaloneTarget) continue;
    openclaw.refuseInside(t.path, folders, { doing: 'This rollback would restore or remove', fix: 'Move that OpenClaw folder out of the gskills paths first, or restore the path by hand' });
  }
  return live;
}

// ownsCommand and homeCommand live in ./util.mjs and are re-exported above so
// every installer module shares one symlink-normalized implementation.

export const ownCommand = (paths, bun) => 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' ' + shellQuote(bun) + ' ' + shellQuote(path.join(paths.app, 'lib', 'install', 'cli.mjs')) + ' <command>';

export function takeLock(paths, env = null, opts = null) {
  const handoffToken = opts && typeof opts === 'object' && typeof opts.token === 'string' && opts.token ? opts.token : null;
  const policy = opts && typeof opts === 'object' && typeof opts.policy === 'string' ? opts.policy : 'normal_write';
  const allowUntrusted = Boolean(opts && typeof opts === 'object' && opts.allowUntrusted);
  const res = tryAcquireInstallLock(paths, { env, token: handoffToken, trackDirCreation: true });
  if (!res.ok) {
    const pidLabel = Number.isInteger(res.pid) && res.pid > 0 ? String(res.pid) : 'unknown';
    throw new GskillsError('GSKILLS_USAGE', 'Another gskills command that changes the install is running (process ' + pidLabel + ').', {
      fix: 'Wait a few seconds for process ' + pidLabel + ' to finish, then run this command again. Do not delete ' + res.file + ' while that process is still running; gskills clears stale locks on its own once a process exits.',
    });
  }
  let pol;
  try {
    pol = evaluateJournalLockPolicy(paths, policy, { env: env ?? process.env, allowUntrusted });
  } catch (e) {
    try { res.release(); } catch {}
    throw e;
  }
  if (!pol.allow) {
    try { res.release(); } catch {}
    if (pol.action === 'skip') return null;
    throw pol.error;
  }
  return res.release;
}

export function buildRollbackDeps(
  paths,
  env,
  {
    rbGb = null,
    unregisterFix = 'install.mjs --rollback',
    includePostCleanup = false,
    preRollbackState = null,
    preRollbackReceipt = null,
    pinned = null,
    launcherExistedBefore = false,
    json = false,
    log = () => {},
  } = {},
) {
  const gb = rbGb ?? resolveGbrainForRollback(paths, env, { state: preRollbackState });
  const cleanupLog = json ? () => {} : log;
  return {
    mine: (merges, o) => mine.rollbackMerges(paths, env, merges, o),
    preflightUnregister: (change, { expect }) => openclaw.unregister(env, paths.skills, { fix: unregisterFix, expect, preflight: true }),
    unregister: (change, { expect }) => openclaw.unregister(env, paths.skills, { fix: unregisterFix, expect }),
    openclawPluginPlan: (plan, o) => rollbackOpenclawPluginPlan(plan, { ...o, dryRun: o?.preflight ? false : o?.dryRun, paths, env }),
    preflightPluginHosts: (j, o) => preflightRollbackPluginHosts(paths, j, { ...o, env }),
    pluginHosts: (j, o) => rollbackPluginHosts(paths, j, { ...o, env }),
    hermesRollback: (tx, o) => hermes.rollbackHermesStructural(paths, tx, { ...o, env: gb.env, gb: gb.gb }),
    opHandlers: {
      openclaw_plugin: (op, ctx) => rollbackOpenclawPluginOp(op, { ...ctx, paths, env }),
      openclaw_plugin_detach: (op, ctx) => rollbackOpenclawPluginDetachOp(op, { ...ctx, paths, env }),
      workspace_meta_skill: (op, ctx) => rollbackOpenclawMetaSkillOp(op, ctx),
    },
    ...(includePostCleanup
      ? {
          postCleanupMeta: {
            pinned: pinned ?? null,
            launcher_existed_before: Boolean(launcherExistedBefore),
            receipt_source: preRollbackReceipt?.source ?? null,
            plugin_hosts_baseline: preRollbackState?.harnesses ? Object.fromEntries(PLUGIN_HOST_IDS.filter((h) => preRollbackState.harnesses[h]).map((h) => [h, preRollbackState.harnesses[h]])) : null,
          },
          postCleanup: (r, j) => {
            const effPinned = j?.rollback_cleanup?.meta && 'pinned' in j.rollback_cleanup.meta ? j.rollback_cleanup.meta.pinned : pinned;
            const effLauncher = j?.rollback_cleanup?.meta && 'launcher_existed_before' in j.rollback_cleanup.meta ? j.rollback_cleanup.meta.launcher_existed_before : launcherExistedBefore;
            const effReceipt = j?.rollback_cleanup?.meta && 'receipt_source' in j.rollback_cleanup.meta ? (j.rollback_cleanup.meta.receipt_source ? { source: j.rollback_cleanup.meta.receipt_source } : null) : preRollbackReceipt;
            const effBaseline = j?.rollback_cleanup?.meta && 'plugin_hosts_baseline' in j.rollback_cleanup.meta
              ? (j.rollback_cleanup.meta.plugin_hosts_baseline ? { harnesses: j.rollback_cleanup.meta.plugin_hosts_baseline } : null)
              : preRollbackState;
            return [
              { id: 'codex_migration_links', run: () => restoreCodexMigrationLinks(paths, { journal: j, dryRun: false, log: cleanupLog }) },
              { id: 'plugin_hosts_refresh', run: () => { if (r.mine) refreshPluginHosts(paths, readJson(paths.state, null), env, cleanupLog, { lock: false, editBaselineState: effBaseline, skipHosts: r.restoredPluginHosts }); } },
              { id: 'openclaw_refresh', run: () => openclaw.refreshAfterRollback(r, paths, gb.bin, gb.env, cleanupLog) },
              { id: 'openclaw_unpin', run: () => { if (r.openclaw) openclaw.unpinAfterRollback(effPinned, paths, gb.bin, gb.env, cleanupLog, (sub) => homeCommand(paths, env, sub)); } },
              { id: 'host_launcher', run: () => { try { updateHostLauncherAfterRollback(paths, env, { launcherExistedBefore: effLauncher }); } catch {} } },
              {
                id: 'rollback_hold',
                run: () => {
                  try { recordRollbackHold(paths, env, { receipt: effReceipt, journal: j, rollbackResult: r, log: cleanupLog }); } catch (holdErr) {
                    cleanupLog('Warning: could not persist rollback hold in sync state (' + (holdErr?.message ?? String(holdErr)) + '). Run: ' + homeCommand(paths, env, 'sync config --mode check-only') + ' to prevent scheduled reinstalls.');
                  }
                },
              },
              { id: 'sync_schedule', run: () => { try { handleSyncScheduleOnRollback(paths, env, { log: cleanupLog }); } catch {} } },
            ];
          },
        }
      : {}),
  };
}

export async function runRollbackQuarantine(paths, env, { dryRun = false, yes = false, json = false, log = () => {}, fixCmd = 'gskills rollback' } = {}) {
  if (!dryRun && !yes) {
    if (!isTTY()) {
      throw new GskillsError('GSKILLS_USAGE', 'Quarantining the install journal permanently clears undo history; refusing without --yes in a non-interactive terminal.', {
        fix: fixCmd + ' --quarantine-journal --yes',
      });
    }
    if (!/^y(es)?$/i.test(await ask('Move ' + paths.journal + ' to quarantine (permanently clearing undo history)? [y/N] '))) {
      log('Nothing was changed.');
      return 0;
    }
  }
  const syncLock = !dryRun && fs.existsSync(paths.gskills)
    ? acquireSyncLock(paths, env, { mode: 'rollback', homeCmd: (sub) => homeCommand(paths, env, sub) })
    : null;
  let unlock = null;
  let res;
  try {
    if (!dryRun) unlock = takeLock(paths, env, { policy: 'rollback', allowUntrusted: true });
    res = quarantineJournal(paths, { dryRun, log: json ? () => {} : log });
  } finally {
    unlock?.();
    syncLock?.release();
  }
  if (json) log(JSON.stringify({ command: 'rollback', quarantine: res }));
  else if (!res.quarantined && res.reason === 'absent') log('There is no install journal at ' + paths.journal + '; nothing was changed.');
  else if (dryRun) log('Dry run: nothing was changed.');
  else log('Quarantined ' + res.source + ' to ' + res.destination + ' (undo history cleared).');
  return 0;
}

const configRoots = (paths) => ({ claudeHome: path.resolve(paths.claude), codexHome: path.resolve(paths.codex) });

// Skills in a plugin copy that differ from what the last install built there,
// for each copy this install has not started to rebuild.
function changedPluginCopies(paths, state, { steps = [], touched = [] } = {}) {
  const copies = [{ step: 'claude-plugin', root: paths.marketplace, digests: state?.plugin_digests, dir: claude.pluginSkills(paths), digest: installedDigest }];
  for (const h of PLUGIN_HOST_IDS) {
    const rec = state?.harnesses?.[h];
    if (rec?.installed_path) copies.push({ step: h + '-plugin', root: stageDirFor(paths, h), digests: rec.skill_digests, dir: path.join(rec.installed_path, 'skills'), digest: skillFolderDigest });
  }
  return copies.filter((c) => c.digests && !steps.includes(c.step) && !touched.some((t) => t.path === c.root)).flatMap(({ digests, dir, digest }) =>
    Object.keys(digests).map((name) => ({ name, loaded: path.join(dir, name), ours: path.join(paths.skills, name) }))
      .filter((c) => isFolder(c.loaded) && digest(c.loaded) !== digests[c.name])
      .map((c) => ({ ...c, now: treeDigest(hashTree(c.loaded)) })));
}

// A resumed install rebuilds each plugin copy whose step had not finished. The
// skills step already took in the edits it found there, so stop on an edit made
// since: the rebuild would replace it. Once the rebuild has started, keepEdits
// has a copy of the edit instead.
function stopOnPluginEdit(paths, state, journal) {
  for (const { name, loaded, ours, now } of changedPluginCopies(paths, state, journal)) {
    if (journal.plugin_edits?.[loaded] === now || (isFolder(ours) && treeDigest(hashTree(ours)) === now)) continue;
    throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'You edited "' + name + '" in ' + loaded + ' after an install stopped part way. Finishing that install would replace the edit, so nothing was changed.', {
      fix: 'To keep the edit: rm -rf ' + shellQuote(ours) + ' && cp -R ' + shellQuote(loaded) + ' ' + shellQuote(ours) + '   To drop it: rm -rf ' + shellQuote(loaded) + '   Then run the same command again.',
      context: { skill: name, gskills_copy: ours, plugin_copy: loaded },
    });
  }
}

// The release manifest a source ships, after checking that it describes the
// skills about to be copied; null when the source has none (a plain checkout).
function readReleaseManifest(srcDir, derived) {
  const file = path.join(srcDir, MANIFEST_NAME);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const fail = (what) => new GskillsError('GSKILLS_RELEASE_MANIFEST_MISMATCH', 'The release manifest ' + file + ' ' + what + ', so this source is not the release it names.', { fix: 'Install the release by its tag, which fetches and checks it: install.mjs --release ' + (manifest?.tag ?? '<tag>') });
  let manifest;
  try { manifest = JSON.parse(raw); } catch { throw fail('is not valid JSON'); }
  const schemaVer = manifest?.schema_version;
  const minFmt = manifest?.installer_min;
  if (typeof schemaVer !== 'number' || !Number.isInteger(schemaVer) || schemaVer < 1 || schemaVer > MANIFEST_SCHEMA ||
      typeof minFmt !== 'number' || !Number.isInteger(minFmt) || minFmt < 1 || minFmt > INSTALLER_FORMAT) {
    throw new GskillsError('GSKILLS_RELEASE_INCOMPATIBLE', 'The release manifest ' + file + ' needs an installer that reads manifest format ' + (minFmt ?? schemaVer) + '; this installer reads format ' + INSTALLER_FORMAT + '.', {
      fix: 'Update your gskills checkout (git pull), then run its install.mjs again.',
      context: { operation: 'manifest format', file, expected: INSTALLER_FORMAT, actual: minFmt ?? schemaVer },
    });
  }
  const want = new Map((manifest.skills ?? []).map((k) => [k.name, k.distribution_digest]));
  const differ = derived.skills.filter((k) => want.get(k.name) !== k.distribution_digest).map((k) => k.name);
  if (differ.length || want.size !== derived.skills.length) throw fail('does not match the skills here (' + (differ.join(', ') || 'a different set of skills') + ')');
  if (manifest.payload_digest !== derived.payload_digest) throw fail('has payload digest ' + manifest.payload_digest + ', and the skills, sets and settings here give ' + derived.payload_digest);
  return { manifest, raw };
}

function copyRuntime(srcDir, app) {
  fs.rmSync(app, { recursive: true, force: true });
  for (const rel of RUNTIME) {
    const from = path.join(srcDir, rel);
    if (!fs.existsSync(from)) continue;
    const opts = rel === 'skills' ? { recursive: true, filter: repoSkillsTreeCopyFilter(from) } : { recursive: true };
    fs.cpSync(from, path.join(app, rel), opts);
  }
}

function preserveHookMtime(prevAppDir, nextAppDir) {
  if (!prevAppDir) return;
  const prevHook = path.join(prevAppDir, 'hooks', 'gskills-hook.mjs');
  const nextHook = path.join(nextAppDir, 'hooks', 'gskills-hook.mjs');
  try {
    const prevSt = fs.statSync(prevHook);
    if (!prevSt.isFile() || !fs.existsSync(nextHook)) return;
    if (sha256(fs.readFileSync(prevHook)) === sha256(fs.readFileSync(nextHook))) {
      fs.utimesSync(nextHook, prevSt.atime, prevSt.mtime);
    }
  } catch {}
}

function copyRuntimeIntoDir(srcDir, destDir, { runtimeFrozen = false, priorAppDir = null } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  if (!runtimeFrozen || !priorAppDir || !fs.existsSync(priorAppDir)) {
    for (const rel of RUNTIME) {
      const from = path.join(srcDir, rel);
      if (!fs.existsSync(from)) continue;
      const opts = rel === 'skills' ? { recursive: true, filter: repoSkillsTreeCopyFilter(from) } : { recursive: true };
      fs.cpSync(from, path.join(destDir, rel), opts);
    }
    return;
  }
  // Frozen runtime: copy ONLY payload roots (+ manifest) from the incoming tree and
  // preserve ALL runtime roots (exact RELEASE_RUNTIME set matching runtime_digest)
  // plus notices from the prior active generation.
  const frozenRuntimeRoots = new Set([...RELEASE_RUNTIME, 'LICENSE', 'THIRD_PARTY_NOTICES.md']);
  for (const rel of RUNTIME) {
    if (frozenRuntimeRoots.has(rel)) continue;
    const from = path.join(srcDir, rel);
    if (!fs.existsSync(from)) continue;
    const opts = rel === 'skills' ? { recursive: true, filter: repoSkillsTreeCopyFilter(from) } : { recursive: true };
    fs.cpSync(from, path.join(destDir, rel), opts);
  }
  for (const rel of frozenRuntimeRoots) {
    const from = path.join(priorAppDir, rel);
    const to = path.join(destDir, rel);
    fs.rmSync(to, { recursive: true, force: true });
    if (fs.existsSync(from)) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
    }
  }
}

function generationTreeDigest(root) {
  const entries = [];
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const full = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        entries.push('L ' + r + ' ' + fs.readlinkSync(full));
      } else if (lst.isDirectory()) {
        entries.push('D ' + r);
        walk(full, r);
      } else if (lst.isFile()) {
        entries.push('F ' + r + ' ' + (lst.mode & 0o777).toString(8) + ' ' + sha256(fs.readFileSync(full)));
      }
    }
  };
  walk(root, '');
  return sha256(entries.join('\n'));
}

function generationVerified(genDir, sentinelFile, expectedDigest = null) {
  try {
    if (!fs.existsSync(path.join(genDir, 'install.mjs'))) return false;
    const lst = fs.lstatSync(sentinelFile, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
    const recorded = fs.readFileSync(sentinelFile, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(recorded)) return false;
    if (expectedDigest && recorded !== expectedDigest) return false;
    return generationTreeDigest(genDir) === recorded;
  } catch {
    return false;
  }
}

function copyRuntimeGeneration({ srcDir, paths, env = process.env, journal, effectiveRuntimeDigest, payloadDigest, runtimeFrozen = false }) {
  const generationsDir = path.join(paths.gskills, 'app-generations');
  fs.mkdirSync(generationsDir, { recursive: true });
  const baseGenId = generationKey(effectiveRuntimeDigest, payloadDigest);
  let genId = baseGenId;
  let genDir = path.join(generationsDir, genId);
  let sentinelFile = path.join(generationsDir, '.' + genId + '.sha256');
  const appLst = fs.lstatSync(paths.app, { throwIfNoEntry: false });
  const isLegacyDir = Boolean(appLst && appLst.isDirectory() && !appLst.isSymbolicLink());
  const priorAppReal = (() => { try { return fs.realpathSync(paths.app); } catch { return null; } })();
  const legacyGen = isLegacyDir ? 'legacy-' + journal.data.id : null;

  if (appLst?.isSymbolicLink()) {
    journal.data.app_generation_before = { kind: 'symlink', target: fs.readlinkSync(paths.app), generation: activeAppGeneration(paths) };
  } else if (isLegacyDir) {
    journal.data.app_generation_before = { kind: 'legacy_dir', generation: legacyGen };
  } else {
    journal.data.app_generation_before = null;
  }

  let createdNew = false;
  const stageDir = path.join(generationsDir, '.tmp-' + baseGenId + '-' + process.pid + '-' + randomBytes(4).toString('hex'));
  try {
    // Always stage the incoming tree and compute its full file+mode digest so
    // mode-only changes (such as fixing an executable bit) or a tampered cache
    // are never silently discarded by a byte-only generation key match.
    copyRuntimeIntoDir(srcDir, stageDir, { runtimeFrozen, priorAppDir: priorAppReal });
    preserveHookMtime(priorAppReal, stageDir);
    const stageDigest = generationTreeDigest(stageDir);
    const existingMatches = fs.existsSync(genDir) && generationVerified(genDir, sentinelFile, stageDigest);
    if (existingMatches) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      preserveHookMtime(priorAppReal, genDir);
    } else {
      const genReal = (() => { try { return fs.realpathSync(genDir); } catch { return null; } })();
      if (fs.existsSync(genDir)) {
        if (priorAppReal && genReal && priorAppReal === genReal) {
          // Active generation differs or lacks a valid sentinel: keep it on disk so
          // journal.data.app_generation_before remains restorable by rollback; pruneGenerations
          // reclaims it once no journal references it.
          genId = baseGenId + '-r' + randomBytes(3).toString('hex');
          genDir = path.join(generationsDir, genId);
          sentinelFile = path.join(generationsDir, '.' + genId + '.sha256');
        } else {
          const trash = path.join(generationsDir, '.corrupt-' + baseGenId + '-' + process.pid + '-' + randomBytes(4).toString('hex'));
          try { fs.renameSync(genDir, trash); } catch {}
          fs.rmSync(trash, { recursive: true, force: true });
          fs.rmSync(genDir, { recursive: true, force: true });
          fs.rmSync(sentinelFile, { force: true });
        }
      }
      try {
        fs.renameSync(stageDir, genDir);
        writeFileAtomic(sentinelFile, stageDigest + '\n', 0o600);
        createdNew = true;
      } catch (e) {
        fs.rmSync(stageDir, { recursive: true, force: true });
        if (!generationVerified(genDir, sentinelFile, stageDigest)) throw e;
      }
    }
  } catch (e) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw new GskillsError('GSKILLS_SYNC_RUNTIME_SWAP_FAILED', 'Failed to stage runtime generation ' + genId + ': ' + (e?.message ?? String(e)), {
      fix: 'Inspect disk space and permissions in ' + generationsDir + ', then retry.',
      cause: e,
      context: { generation: genId },
    });
  }

  journal.data.app_generation_after = { kind: 'symlink', target: 'app-generations/' + genId, generation: genId };
  journal.data.app_generation_created = createdNew;
  if (isLegacyDir) {
    const touchedApp = journal.data.touched.find((t) => t.path === paths.app);
    if (touchedApp) {
      touchedApp.allow_symlink = true;
      touchedApp.legacy_migrated_generation = legacyGen;
    }
  }
  journal.save();

  const targetRel = 'app-generations/' + genId;
  if (isLegacyDir) {
    const legacyDest = path.join(generationsDir, legacyGen);
    // PR-1 hardening #5: persist last_verified_generation BEFORE moving legacy
    // paths.app so the wrapper launcher can locate legacyDest if a crash hits
    // between renameSync and symlinkSync.
    try {
      updateSyncState(paths, env, (s) => {
        s.last_verified_generation = legacyGen;
        return s;
      });
    } catch {}
    try {
      fs.renameSync(paths.app, legacyDest);
    } catch (e) {
      throw new GskillsError('GSKILLS_SYNC_RUNTIME_SWAP_FAILED', 'Failed to migrate legacy app directory to ' + legacyDest + ': ' + (e?.message ?? String(e)), {
        fix: 'Check permissions on ' + paths.app + ' and retry.',
        cause: e,
      });
    }
    try {
      fs.symlinkSync(targetRel, paths.app);
    } catch (e) {
      try { fs.renameSync(legacyDest, paths.app); } catch {}
      throw new GskillsError('GSKILLS_SYNC_RUNTIME_SWAP_FAILED', 'Failed to create generation symlink at ' + paths.app + ': ' + (e?.message ?? String(e)), {
        fix: 'Run gskills status or gskills rollback.',
        cause: e,
      });
    }
  } else {
    const tmpLink = path.join(paths.gskills, '.app.next-' + process.pid + '-' + randomBytes(4).toString('hex'));
    try {
      fs.symlinkSync(targetRel, tmpLink);
      fs.renameSync(tmpLink, paths.app);
    } catch (e) {
      fs.rmSync(tmpLink, { force: true });
      throw new GskillsError('GSKILLS_SYNC_RUNTIME_SWAP_FAILED', 'Atomic symlink swap for ' + paths.app + ' failed: ' + (e?.message ?? String(e)), {
        fix: 'The previous generation stays intact; run gskills rollback or retry.',
        cause: e,
        context: { generation: genId },
      });
    }
  }
  return { genId, createdNew };
}

function gskillsWrapperScript(paths, bun) {
  const nullCfg = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const isBun = bun === process.execPath ? Boolean(process.versions.bun) : isBunRuntimeBin(bun);
  const bunFlags = isBun ? ' --no-env-file --config=' + shellQuote(nullCfg) : '';
  const appCli = path.join(paths.app, 'lib', 'install', 'cli.mjs');
  const syncStateFile = path.join(paths.gskills, 'sync', 'state.json');
  const gensDir = path.join(paths.gskills, 'app-generations');
  return (
    '#!/bin/sh\n' +
    '[ -n "$GSKILLS_HOME" ] || GSKILLS_HOME=' + shellQuote(paths.gskills) + '\n' +
    'export GSKILLS_HOME\n' +
    'if [ ! -e ' + shellQuote(appCli) + ' ]; then\n' +
    '  if [ -f ' + shellQuote(syncStateFile) + ' ]; then\n' +
    '    _gskills_gen=$(sed -n \'s/.*"last_verified_generation"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9._-]*\\)".*/\\1/p\' ' + shellQuote(syncStateFile) + ' | head -n 1)\n' +
    '    if [ -n "$_gskills_gen" ] && [ -f ' + shellQuote(gensDir) + '"/$_gskills_gen/lib/install/cli.mjs" ]; then\n' +
    '      exec ' + shellQuote(bun) + bunFlags + ' ' + shellQuote(gensDir) + '"/$_gskills_gen/lib/install/cli.mjs" "$@"\n' +
    '    fi\n' +
    '  fi\n' +
    '  if [ -d ' + shellQuote(gensDir) + ' ]; then\n' +
    '    for _gskills_cand in $(ls -1t ' + shellQuote(gensDir) + ' 2>/dev/null); do\n' +
    '      if [ -f ' + shellQuote(gensDir) + '"/$_gskills_cand/lib/install/cli.mjs" ]; then\n' +
    '        exec ' + shellQuote(bun) + bunFlags + ' ' + shellQuote(gensDir) + '"/$_gskills_cand/lib/install/cli.mjs" "$@"\n' +
    '      fi\n' +
    '    done\n' +
    '  fi\n' +
    'fi\n' +
    'exec ' + shellQuote(bun) + bunFlags + ' ' + shellQuote(appCli) + ' "$@"\n'
  );
}

export function recordRollbackHold(paths, env, { receipt = null, journal = null, rollbackResult = null, log = () => {} } = {}) {
  if (!fs.existsSync(paths.state)) return null;
  const sp = syncPaths(paths, env);
  const src = journal?.source ?? receipt?.source ?? null;
  const syncManaged = fs.existsSync(sp.stateFile) || Boolean(journal?.sync_id) || src?.kind === 'release' || src?.kind === 'branch';
  if (!syncManaged) return null;
  const commit = src?.commit ?? null;
  const tag = src?.tag ?? null;
  const channel = src?.kind === 'branch' ? (src.branch ?? 'main') : 'stable';
  const priorGen = journal?.app_generation_before?.generation ?? activeAppGeneration(paths) ?? null;
  const rolledGen = journal?.app_generation_after?.generation ?? null;
  if (!commit && !priorGen) return null;
  const next = updateSyncState(paths, env, (st) => {
    if (commit) {
      st.rollback_hold = {
        commit,
        blocked_commit: commit,
        tag,
        channel,
        held_at: new Date().toISOString(),
        journal_id: rollbackResult?.id ?? journal?.id ?? null,
        generation: rolledGen,
      };
    }
    if (priorGen) st.last_verified_generation = priorGen;
    return st;
  });
  if (commit) {
    log('Held rolled-back target ' + (tag ?? commit.slice(0, 12)) + ' so scheduled sync will not reinstall it; pass --clear-hold to re-enable.');
  }
  return next;
}

// If rollback restored a pre-sync release (missing lib/install/sync.mjs),
// unload any registered OS sync trigger first; if removal fails, write a
// self-contained POSIX rollback stub at ~/.gskills/bin/gskills-sync that prints
// the raw backend-native removal command and exits 1 (never calling nonexistent
// gskills sync).
export function handleSyncScheduleOnRollback(paths, env, { log = () => {} } = {}) {
  const appHasSyncSchedule = fs.existsSync(path.join(paths.app, 'lib', 'install', 'schedule.mjs'));
  if (appHasSyncSchedule) return { handled: false, reason: 'sync-schedule-capable' };
  const syncState = readSyncState(paths, env);
  const sched = syncState?.schedule ?? null;
  const hasSched = Boolean(
    (sched?.enabled && sched.backend && !['none', 'session-fallback', 'print'].includes(sched.backend)) ||
    syncLauncherKind(paths) === 'live'
  );
  if (!hasSched) return { handled: false, reason: 'no-schedule' };
  try {
    removeSchedule(paths, syncState, env, { force: false });
    log('Removed automatic gskills sync schedule because the restored release predates gskills sync.');
    return { handled: true, removed: true };
  } catch (err) {
    try {
      const wrote = writeRollbackStubLauncher(paths, sched, env);
      if (wrote) {
        log('Warning: could not remove OS sync schedule after rollback (' + (err?.message ?? String(err)) + '); replaced sync launcher with a rollback stub.');
        return { handled: true, removed: false, stubbed: true };
      }
      log('Warning: could not remove OS sync schedule after rollback (' + (err?.message ?? String(err)) + ') and could not write rollback stub at ' + path.join(paths.gskills, 'bin', 'gskills-sync') + '.');
      return { handled: true, removed: false, stubbed: false };
    } catch (stubErr) {
      log('Warning: could not remove OS sync schedule or write rollback stub (' + (stubErr?.message ?? String(stubErr)) + ').');
      return { handled: true, removed: false, stubbed: false };
    }
  }
}

function readVerifiedSourceDescriptor(filePath) {
  let lst;
  try { lst = fs.lstatSync(filePath); } catch (e) {
    throw new GskillsError('GSKILLS_USAGE', 'Cannot read --verified-source descriptor ' + filePath + '.', { cause: e, fix: 'Run gskills sync instead of passing --verified-source manually.' });
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new GskillsError('GSKILLS_USAGE', '--verified-source must be a regular file, not a symlink.', { fix: 'Run gskills sync.' });
  }
  let doc;
  try { doc = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (e) {
    throw new GskillsError('GSKILLS_USAGE', '--verified-source descriptor is not valid JSON.', { cause: e, fix: 'Run gskills sync.' });
  }
  if (!doc || !['release', 'branch'].includes(doc.kind) || typeof doc.origin !== 'string' || typeof doc.commit !== 'string') {
    throw new GskillsError('GSKILLS_USAGE', '--verified-source descriptor is missing required fields (kind, origin, commit).', { fix: 'Run gskills sync.' });
  }
  return doc;
}

export async function install(argv, { srcDir, env = process.env, log = (s) => process.stdout.write(s + '\n'), fromInstalled = false, stage1 = null, migrateHooks = null } = {}) {
  let paths = gskillsPaths(env);
  const context = { gskills_home: paths.gskills };
  const migIdx = argv.indexOf('--migrate-codex');
  const migEq = argv.find((a) => typeof a === 'string' && a.startsWith('--migrate-codex='));
  let opts = {
    json: argv.includes('--json'),
    dryRun: argv.includes('--dry-run'),
    help: argv.includes('--help') || argv.includes('-h'),
    migrateCodex: migIdx >= 0 ? argv[migIdx + 1] : (migEq ? migEq.slice('--migrate-codex='.length) : null),
  };
  let unlock = null;
  let syncLockHandle = null;
  let cleanup = null;
  try {
    env = linkedEnvironment(env, argv.includes('--link-brain'));
    paths = gskillsPaths(env);
    context.gskills_home = paths.gskills;
    opts = parseArgs(argv);
    if (opts.help) { log(HELP); return 0; }
    if (!opts.rollback) requireBun(paths, env);
    let effectiveStage1 = stage1 ? { ...stage1 } : null;
    if (opts.verifiedSource) {
      const sp = syncPaths(paths, env);
      const token = typeof opts.syncLockToken === 'string' ? opts.syncLockToken.trim() : '';
      if (env.GSKILLS_SYNC_REEXEC !== '1' || !token) {
        throw new GskillsError('GSKILLS_USAGE', '--verified-source is reserved for verified gskills sync child re-exec.', {
          fix: 'Run gskills sync instead of passing --verified-source directly.',
        });
      }
      const markerLst = fs.lstatSync(sp.reexecMarker, { throwIfNoEntry: false });
      if (!markerLst || markerLst.isSymbolicLink() || !markerLst.isFile()) {
        throw new GskillsError('GSKILLS_USAGE', 'Missing or invalid sync re-exec marker for --verified-source.', {
          fix: 'Run gskills sync instead of passing --verified-source directly.',
        });
      }
      let marker = null;
      try { marker = JSON.parse(fs.readFileSync(sp.reexecMarker, 'utf8')); } catch {}
      const lockInfo = inspectSyncLock(paths, env);
      const expectedPath = marker?.verified_source_path ? path.resolve(marker.verified_source_path) : null;
      if (
        !marker ||
        marker['lock_token'] !== token ||
        expectedPath !== path.resolve(opts.verifiedSource) ||
        !lockInfo.exists ||
        lockInfo.reapable ||
        lockInfo.holder?.token !== token
      ) {
        throw new GskillsError('GSKILLS_USAGE', '--verified-source token or descriptor path does not match the active gskills sync lock.', {
          fix: 'Run gskills sync instead of passing --verified-source directly.',
        });
      }
      const desc = readVerifiedSourceDescriptor(opts.verifiedSource);
      effectiveStage1 = {
        ...(effectiveStage1 ?? {}),
        verifiedSource: {
          kind: desc.kind,
          origin: desc.origin,
          ...(desc.tag ? { tag: desc.tag } : {}),
          ...(desc.branch ? { branch: desc.branch } : {}),
          commit: desc.commit,
          ...(desc.manifest_sha256 ? { manifest_sha256: desc.manifest_sha256 } : {}),
          commit_pinned: Boolean(desc.commit_pinned),
          ...(desc.expect_commit ? { expect_commit: desc.expect_commit } : {}),
          ...(desc.expect_manifest ? { expect_manifest: desc.expect_manifest } : {}),
        },
        syncId: desc.sync_id ?? null,
        useGenerations: desc.use_generations !== false,
        runtimeFrozen: Boolean(desc.runtime_frozen),
        noOpenclawIndex: Boolean(desc.no_openclaw_index || opts.noOpenclawIndex),
        allowLayer2: desc.allow_layer2 === true,
        mineMergeMode: desc.mine_merge_mode ?? 'auto',
        persistMineMerge: desc.persist_mine_merge === true,
        requireInstalled: desc.require_installed !== false,
        expectedInstalledCommit: 'expected_installed_commit' in desc ? desc.expected_installed_commit : undefined,
        expectedReceiptId: 'expected_receipt_id' in desc ? desc.expected_receipt_id : undefined,
        resultFile: desc.result_file ?? null,
      };
    }
    let setChange = fromInstalled;
    // A sync killed part way left its journal open. The same sync run again
    // finishes that install, with what its journal recorded, instead of
    // refusing to start another one.
    const verified = effectiveStage1?.verifiedSource;
    if (verified && !opts.resume) {
      const open = classifyJournal(paths);
      const was = open.state === 'install_interrupted' && open.journal?.sync_id ? open.journal : null;
      const same = (k) => (was.source?.[k] ?? null) === (verified[k] ?? null);
      if (was && ['kind', 'origin', 'tag', 'branch', 'commit', 'manifest_sha256'].every(same) && Boolean(was.stage1_policy?.runtime_frozen) === Boolean(effectiveStage1.runtimeFrozen)) {
        opts.resume = true;
        Object.assign(opts, { resolverOnly: false, noResolverOnly: false, resolverOnlyScope: null, noResolverOnlyScope: null });
        effectiveStage1.verifiedSource = {
          ...verified,
          commit_pinned: Boolean(verified.commit_pinned || was.source.commit_pinned),
          expect_commit: verified.expect_commit ?? was.source.expect_commit,
          expect_manifest: verified.expect_manifest ?? was.source.expect_manifest,
        };
      }
    }
    if (opts.resume) {
      const priorCl = classifyJournal(paths);
      if (priorCl.state === 'untrusted') throw makeUntrustedJournalError(paths, priorCl, env, { dryRun: opts.dryRun, code: 'GSKILLS_PARTIAL_INSTALL' });
      if (priorCl.state === 'rollback_in_progress' || priorCl.state === 'rollback_incomplete') {
        const pol = evaluateJournalLockPolicy(paths, 'normal_write', { env });
        if (pol.error) throw pol.error;
      }
      const prior = priorCl.state === 'install_interrupted' ? priorCl.journal : null;
      if (prior?.roots) {
        const curRoots = { ...frozenRoots(paths), ...configRoots(paths) };
        const moved = Object.entries(prior.roots).filter(([k, v]) => v && curRoots[k] && curRoots[k] !== v);
        if (moved.length) {
          throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'The unfinished install (' + prior.id + ') recorded different harness roots (' + moved.map(([k, v]) => k + '=' + v).join(', ') + '), so --resume will not switch destinations.', {
            fix: 'Restore the original HOME / GSKILLS_HOME / CLAUDE_CONFIG_DIR / CODEX_HOME / GROK_HOME / XDG_* roots and run install.mjs --resume, or run install.mjs --rollback.',
            context: { journal: paths.journal, recorded_roots: prior.roots, current_roots: curRoots },
          });
        }
      }
      setChange ||= prior?.from_installed === true;
      if (!effectiveStage1 && prior?.stage1_policy && typeof prior.stage1_policy === 'object') {
        effectiveStage1 = {
          syncId: prior.sync_id ?? null,
          allowLayer2: prior.stage1_policy.allow_layer2 === true,
          persistMineMerge: prior.stage1_policy.persist_mine_merge === true,
          useGenerations: prior.stage1_policy.use_generations !== false,
          runtimeFrozen: Boolean(prior.stage1_policy.runtime_frozen),
          noOpenclawIndex: Boolean(prior.stage1_policy.no_openclaw_index),
        };
      }
      let was = null;
      try { was = prior?.argv && parseArgs(prior.argv); } catch {}
      if (was) {
        opts.sets = [...new Set([...was.sets, ...opts.sets])];
        opts.removeSets = [...new Set([...was.removeSets, ...opts.removeSets])];
        opts.all ||= was.all;
        opts.linkBrain ||= was.linkBrain;
        opts.installProfile ??= was.installProfile;
        opts.gbrainBin ??= was.gbrainBin;
        opts.gbrainRoot ??= was.gbrainRoot;
        opts.includeHostOnly ||= was.includeHostOnly;
        opts.expectedUrl ??= was.expectedUrl;
        opts.expectedPrincipal ??= was.expectedPrincipal;
        if (was.skills?.length) opts.skills = [...new Set([...was.skills, ...opts.skills])];
        if (!opts.linkBrain && (!opts.installProfile || opts.installProfile === 'standalone') && (was.standalone || prior?.standalone_explicit || isStandaloneProfile(prior))) {
          opts.standalone = true;
        }
        opts.harness ??= was.harness ?? prior?.selected_harnesses ?? null;
        if (!opts.skipHarness.length && was.skipHarness?.length) opts.skipHarness = was.skipHarness;
        opts.conflict ??= was.conflict;
        opts.mineMerge ??= was.mineMerge;
        if (!opts.takeUpstreamSkills.length) opts.takeUpstreamSkills = was.takeUpstreamSkills;
        opts.configPlan ||= was.configPlan;
        opts.noHostHistory ||= was.noHostHistory;
        opts.noSchedule ||= was.noSchedule;
        opts.noAutoUpdate ||= was.noAutoUpdate;
        opts.forceSchedule ||= was.forceSchedule;
        opts.syncChannel ??= was.syncChannel;
        opts.scheduleEvery ??= was.scheduleEvery;
        opts.hermesHome ??= was.hermesHome;
        opts.hermesProfile ??= was.hermesProfile;
        opts.geminiHome ??= was.geminiHome;
        opts.piAgentDir ??= was.piAgentDir;
        opts.openclawWorkspace ??= was.openclawWorkspace;
        opts.openclawWorkspaceExplicit ||= was.openclawWorkspaceExplicit;
        opts.grokBotDir ??= was.grokBotDir;
        if (opts.grokBotReserved === null && was.grokBotReserved !== null) opts.grokBotReserved = was.grokBotReserved;
        if (!opts.noWithBrain) opts.withBrain ||= was.withBrain;
        if (!opts.withBrain) opts.noWithBrain ||= was.noWithBrain;
        opts.brainBridge ??= was.brainBridge;
        opts.gbrainBin ??= was.gbrainBin;
        opts.gbrainRoot ??= was.gbrainRoot;
        opts.noHooks ||= was.noHooks;
        const cliRoBare = Boolean(opts.resolverOnlyScope?.all || (opts.resolverOnly && !opts.resolverOnlyScope));
        const cliNoRoBare = Boolean(opts.noResolverOnlyScope?.all || (opts.noResolverOnly && !opts.noResolverOnlyScope));
        const cliRoSet = new Set(opts.resolverOnlyScope?.harnesses ?? []);
        const cliNoRoSet = new Set(opts.noResolverOnlyScope?.harnesses ?? []);
        const cliHasResolverOverride = cliRoBare || cliNoRoBare || cliRoSet.size > 0 || cliNoRoSet.size > 0;
        if (cliHasResolverOverride && Array.isArray(prior?.steps) && prior.steps.includes('skills')) {
          throw new GskillsError(
            'GSKILLS_USAGE',
            'Cannot override --resolver-only or --no-resolver-only during --resume after the skills step has already committed state.json.',
            {
              side: 'none',
              fix: 'Finish the interrupted install with "install.mjs --resume" (without changing resolver-only flags), or run "gskills rollback" first.',
            },
          );
        }
        if (!cliHasResolverOverride) {
          opts.resolverOnly ||= was.resolverOnly;
          opts.noResolverOnly ||= was.noResolverOnly;
          opts.resolverOnlyScope ??= was.resolverOnlyScope ?? null;
          opts.noResolverOnlyScope ??= was.noResolverOnlyScope ?? null;
        } else if (!cliRoBare && !cliNoRoBare) {
          const enabledRoIds = ['claude-code', 'hermes', 'muse', 'gemini', 'pi', 'openclaw'];
          const candidateHarnesses = Array.isArray(opts.harness) && opts.harness.length
            ? opts.harness
            : Object.keys(readJson(paths.state, null)?.harnesses ?? {});
          const expandIds = candidateHarnesses.filter((h) => enabledRoIds.includes(h));
          const wasRoBare = Boolean(was.resolverOnlyScope?.all || (was.resolverOnly && !was.resolverOnlyScope));
          const wasNoRoBare = Boolean(was.noResolverOnlyScope?.all || (was.noResolverOnly && !was.noResolverOnlyScope));
          const savedRo = wasRoBare ? expandIds : (was.resolverOnlyScope?.harnesses ?? []);
          const savedNoRo = wasNoRoBare ? expandIds : (was.noResolverOnlyScope?.harnesses ?? []);
          const mergedRo = [...new Set([...savedRo.filter((id) => !cliNoRoSet.has(id)), ...cliRoSet])];
          const mergedNoRo = [...new Set([...savedNoRo.filter((id) => !cliRoSet.has(id)), ...cliNoRoSet])];
          opts.resolverOnly = false;
          opts.noResolverOnly = false;
          opts.resolverOnlyScope = mergedRo.length ? { all: false, harnesses: mergedRo } : null;
          opts.noResolverOnlyScope = mergedNoRo.length ? { all: false, harnesses: mergedNoRo } : null;
        }
        opts.approveHooks ||= was.approveHooks;
        opts.rule ??= was.rule;
      } else if (!opts.linkBrain && (!opts.installProfile || opts.installProfile === 'standalone') && (prior?.standalone_explicit || isStandaloneProfile(prior))) {
        opts.standalone = true;
      }
    }
    if (opts.rollback && opts.quarantineJournal) {
      return await runRollbackQuarantine(paths, env, { dryRun: opts.dryRun, yes: opts.yes, json: opts.json, log, fixCmd: 'install.mjs --rollback' });
    }
    const seenCl = classifyJournal(paths);
    if (opts.rollback && seenCl.state === 'untrusted') {
      throw makeUntrustedJournalError(paths, seenCl, env, { dryRun: opts.dryRun });
    }
    const seen = seenCl.journal?.id;
    const ocFolders = guardOpenclawFolders(paths, env, opts, log);
    if (!opts.dryRun && opts.migrateCodex !== 'preview') {
      if (opts.rollback && fs.existsSync(paths.gskills)) {
        syncLockHandle = acquireSyncLock(paths, env, { mode: 'rollback', homeCmd: (sub) => homeCommand(paths, env, sub) });
      }
      unlock = takeLock(paths, env, { policy: opts.rollback ? 'rollback' : 'normal_write' });
    }
    if (opts.rollback) {
      const rbLog = opts.json ? () => {} : log;
      let pinned = null;
      try { pinned = readJson(paths.state, null)?.openclaw_pins ?? null; } catch {}
      const preRollbackReceipt = (() => { try { return readJson(paths.receipt, null); } catch { return null; } })();
      const preRollbackCl = classifyJournal(paths);
      const launcherExistedBefore = fs.existsSync(hostLauncherPath(paths));
      let rollbackMineSave = null;
      if (!opts.dryRun) {
        let st = null;
        try { st = readJson(paths.state, null); } catch {}
        if (opts.noHostHistory && st && !st.harnesses?.openclaw) {
          throw new GskillsError('GSKILLS_USAGE', '--no-host-history is for OpenClaw installs only.', { fix: 'install.mjs --rollback' });
        }
        if (opts.noHostHistory && st?.harnesses?.openclaw) setHostCapture(paths, env, false, { expectedSetup: st.harnesses.openclaw });
        const saveEnv = opts.noHostHistory ? { ...env, GSKILLS_MINE_HOST: 'off' } : env;
        saveFirst(paths, saveEnv, st, rbLog, { onMineSave: (m) => { rollbackMineSave = m; } });
      }
      const activeMig = readActiveCodexMigration(paths);
      if (canRecoverInterruptedCodexMigration(preRollbackCl, activeMig)) {
        const resMig = restoreCodexMigrationLinks(paths, { dryRun: opts.dryRun, log: rbLog });
        if (opts.json) log(JSON.stringify({ command: 'rollback', dry_run: opts.dryRun, codex_migration_recovered: activeMig.migration_id, restored_symlinks: resMig.restored }));
        else log(opts.dryRun
          ? 'Dry run: would recover interrupted Codex migration ' + activeMig.migration_id + ' (' + resMig.restored + ' symlinks).'
          : 'Recovered interrupted Codex migration ' + activeMig.migration_id + ': restored ' + resMig.restored + ' symlinks.');
        return 0;
      }
      const preRollbackState = readJson(paths.state, null);
      const rbGb = resolveGbrainForRollback(paths, env, { state: preRollbackState });
      const r = rollback(paths, {
        force: opts.force,
        dryRun: opts.dryRun,
        log: rbLog,
        checked: seen,
        hostStepsDone: opts.hostStepsDone,
        env,
        ...buildRollbackDeps(paths, env, {
          rbGb,
          unregisterFix: 'install.mjs --rollback',
          includePostCleanup: !opts.dryRun,
          preRollbackState,
          preRollbackReceipt,
          pinned,
          launcherExistedBefore,
          json: opts.json,
          log: rbLog,
        }),
      });
      if (opts.dryRun) restoreCodexMigrationLinks(paths, { journal: preRollbackCl.journal, dryRun: true, log: rbLog });
      if (!opts.dryRun && r.incomplete) throw makeRollbackIncompleteError(r, paths, env);
      if (opts.json) {
        log(JSON.stringify({ command: 'rollback', id: r.id, dry_run: Boolean(opts.dryRun), restored: r.restored, ...(r.kept?.length ? { kept: r.kept } : {}), ...(rollbackMineSave ? { mine_save: rollbackMineSave } : {}) }));
      } else {
        log(opts.dryRun ? 'Dry run: nothing was changed.' : 'Rolled back install ' + r.id + ': restored ' + r.restored.length + ' paths.');
      }
      return 0;
    }
    if (!opts.dryRun) {
      const pendingMig = readActiveCodexMigration(paths);
      if (pendingMig) {
        throw new GskillsError(
          'GSKILLS_PARTIAL_INSTALL',
          'An earlier Codex migration (' + pendingMig.migration_id + ') stopped before finishing; its displaced symlinks are backed up in ' + pendingMig.backup_dir + '.',
          {
            fix: 'Run "install.mjs --rollback" to restore the displaced Codex symlinks, then retry.',
            context: { migration_id: pendingMig.migration_id, backup_dir: pendingMig.backup_dir, manifest: pendingMig.manifest_path },
          },
        );
      }
    }
    if (effectiveStage1?.requireInstalled && !fs.existsSync(paths.state)) {
      throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is no longer installed at ' + paths.gskills + '; refusing to resurrect an uninstalled home.', { fix: 'Run install.mjs to install gskills.' });
    }
    if (effectiveStage1 && (effectiveStage1.expectedInstalledCommit !== undefined || effectiveStage1.expectedReceiptId !== undefined)) {
      const liveReceipt = (() => { try { return readJson(paths.receipt, null); } catch { return null; } })();
      const liveCommit = liveReceipt?.source?.commit ?? null;
      const liveReceiptId = liveReceipt?.id ?? null;
      if (
        (effectiveStage1.expectedInstalledCommit !== undefined && liveCommit !== effectiveStage1.expectedInstalledCommit) ||
        (effectiveStage1.expectedReceiptId !== undefined && liveReceiptId !== effectiveStage1.expectedReceiptId)
      ) {
        throw new GskillsError(
          'GSKILLS_SYNC_APPLY_STALE',
          'Another install updated ' + paths.gskills + ' while sync was running (expected commit ' + (effectiveStage1.expectedInstalledCommit ?? 'none') + ', live ' + (liveCommit ?? 'none') + '); refusing to overwrite it.',
          { fix: homeCommand(paths, env, 'sync') },
        );
      }
    }
    const resumed = opts.resume ? Journal.resumeSource(paths, { release: opts.release, origin: opts.origin && releaseOrigin(opts.origin, env), expectCommit: opts.expectCommit, expectManifest: opts.expectManifest, srcDir }) : null;
    const rawVerified = effectiveStage1?.verifiedSource ?? null;
    let fetched = rawVerified
      ? {
          kind: rawVerified.kind,
          origin: rawVerified.origin,
          ...(rawVerified.tag ? { tag: rawVerified.tag } : {}),
          ...(rawVerified.branch ? { branch: rawVerified.branch } : {}),
          commit: rawVerified.commit,
          ...(rawVerified.manifest_sha256 ? { manifest_sha256: rawVerified.manifest_sha256 } : {}),
          commit_pinned: Boolean(rawVerified.commit_pinned),
          ...(rawVerified.expect_commit ? { expect_commit: rawVerified.expect_commit } : {}),
          ...(rawVerified.expect_manifest ? { expect_manifest: rawVerified.expect_manifest } : {}),
        }
      : null;
    if (fetched) {
      Object.assign(context, { ...(fetched.tag ? { release: fetched.tag } : {}), ...(fetched.branch ? { branch: fetched.branch } : {}), origin: fetched.origin, commit: fetched.commit });
    } else if (resumed?.kind === 'branch') {
      const r = fetchBranch({ branch: resumed.branch ?? 'main', origin: resumed.origin, expectCommit: resumed.commit, env, log });
      cleanup = r.cleanup;
      const keepPin = Boolean(resumed.commit_pinned || opts.expectCommit);
      fetched = {
        ...r.release,
        commit_pinned: keepPin,
        ...(keepPin && (opts.expectCommit ?? resumed.expect_commit) ? { expect_commit: opts.expectCommit ?? resumed.expect_commit } : {}),
      };
      if (!keepPin) delete fetched.expect_commit;
      srcDir = r.treeDir;
      Object.assign(context, { branch: fetched.branch, origin: fetched.origin, commit: fetched.commit });
    } else if (resumed || opts.release) {
      const r = fetchRelease({ tag: resumed?.tag ?? opts.release, origin: resumed?.origin ?? releaseOrigin(opts.origin, env), expectCommit: resumed?.commit ?? opts.expectCommit, expectManifest: resumed?.manifest_sha256 ?? opts.expectManifest, runtimeDir: srcDir, env, log });
      cleanup = r.cleanup;
      if (resumed) {
        const keepPin = Boolean(resumed.commit_pinned || opts.expectCommit || opts.expectManifest);
        fetched = {
          ...r.release,
          commit_pinned: keepPin,
          ...(keepPin && (opts.expectCommit ?? resumed.expect_commit) ? { expect_commit: opts.expectCommit ?? resumed.expect_commit } : {}),
          ...(keepPin && (opts.expectManifest ?? resumed.expect_manifest) ? { expect_manifest: opts.expectManifest ?? resumed.expect_manifest } : {}),
        };
        if (!keepPin) {
          delete fetched.expect_commit;
          delete fetched.expect_manifest;
        }
      } else {
        fetched = r.release;
      }
      srcDir = r.srcDir;
      Object.assign(context, { release: fetched.tag, origin: fetched.origin, commit: fetched.commit });
    }
    const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    const inside = path.relative(real(paths.gskills), real(srcDir));
    if (fromInstalled && !fs.existsSync(path.join(srcDir, 'skills'))) {
      throw new GskillsError('GSKILLS_USAGE', 'The installed copy of gskills (' + srcDir + ') predates sets and holds no skills to add or remove.', { fix: 'Run install.mjs once from your gskills checkout, then run this command again.' });
    }
    if (!fromInstalled && inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside)) {
      throw new GskillsError('GSKILLS_USAGE', 'This is the installed copy of the installer (' + srcDir + '). Installing, upgrading or resuming from it would replace the copy it runs from.', { fix: 'Run install.mjs from your gskills checkout (the folder you cloned), or use: ' + homeCommand(paths, env, 'rollback') });
    }
    const manifest = readManifest(srcDir);
    context.floor = manifest.floor;
    const levels = loadLevels(srcDir);
    const priorState = readJson(paths.state, null);
    let priorReceipt = null;
    try { priorReceipt = setChange ? readJson(paths.receipt, null) : null; } catch {}
    const { manifest_sha256: _priorSha, manifest_origin: _priorOrigin, ...priorSource } = priorReceipt?.source ?? {};
    const origin = fetched
      ? (fetched.kind === 'branch'
          ? { kind: 'branch', origin: fetched.origin, branch: fetched.branch ?? 'main', commit: fetched.commit, commit_pinned: Boolean(fetched.commit_pinned), ...(fetched.expect_commit ? { expect_commit: fetched.expect_commit } : {}) }
          : { kind: 'release', origin: fetched.origin, tag: fetched.tag, commit: fetched.commit, commit_pinned: Boolean(fetched.commit_pinned), ...(fetched.expect_commit ? { expect_commit: fetched.expect_commit } : {}), ...(fetched.expect_manifest ? { expect_manifest: fetched.expect_manifest } : {}) })
      : priorReceipt
        ? priorSource
        : { kind: setChange ? 'installed-copy' : 'checkout', path: srcDir, ...checkoutIdentity(srcDir) };
    const derived = buildManifest(dirSource(srcDir, { roots: [...PAYLOAD, ...RELEASE_RUNTIME] }), { inventory: false, commit: origin.commit ?? null, tag: origin.tag ?? null });
    const release = readReleaseManifest(srcDir, derived);
    const sourceManifest = release?.manifest ?? derived;
    const priorHarnesses = Object.keys(priorState?.harnesses ?? {});
    const resolved = resolveHarnesses(
      opts.harness ?? (priorHarnesses.includes('openclaw') ? ['openclaw'] : null),
      env,
      {
        skip: opts.skipHarness,
        prior: priorState?.harnesses ?? null,
        allDetached: Boolean(priorState?.all_harnesses_detached),
        openclawWorkspace: opts.openclawWorkspace ?? priorState?.harnesses?.openclaw?.standalone_workspace ?? null,
        grokBotDir: opts.grokBotDir,
        paths,
        srcDir,
        dryRun: opts.dryRun,
      },
    );
    const harnesses = resolved.harnesses;
    const onGrokBot = 'grok-bot' in harnesses;
    const onGrokBotOnly = onGrokBot && Object.keys(harnesses).length === 1;
    const pureGrokBotDryJson = Boolean(opts.dryRun && opts.json && onGrokBotOnly);
    const rawLog = log;
    if (pureGrokBotDryJson) log = () => {};
    if (opts.dryRun && !pureGrokBotDryJson) log('Dry run: nothing will be changed.');
    const autoDetectedOptional = resolved.autoDetectedOptional;
    for (const h of PLUGIN_HOST_IDS.filter((id) => harnesses[id])) {
      stageDirFor(paths, h);
      if (!autoDetectedOptional.has(h)) assertOwnership(getHostSpec(h), paths, priorState?.harnesses?.[h]);
    }
    context.harnesses = Object.entries(harnesses).map(([h, v]) => h + ' ' + v).join(', ');
    if (Object.keys(harnesses).some((h) => PLUGIN_HOST_IDS.includes(h))) {
      const desc = Object.keys(harnesses).map((h) => (h === 'grok' ? harnessLabel(h) + ' (local plugin with --trust)' : harnessLabel(h)));
      log('Installing for: ' + desc.join(', ') + '.');
    }
    for (const line of resolved.coldNotices) log(line);
    for (const line of resolved.unionOffers) log(line);
    const onOpenclaw = 'openclaw' in harnesses;
    const others = priorHarnesses.filter((h) => (h === 'openclaw') !== onOpenclaw);
    if (priorHarnesses.length && others.length) {
      throw new GskillsError('GSKILLS_USAGE', paths.gskills + ' holds gskills for ' + priorHarnesses.join(' and ') + ', so it cannot also serve ' + Object.keys(harnesses).join(' and ') + '. OpenClaw needs a gskills home of its own. Nothing was changed.', { fix: 'GSKILLS_HOME=<another folder> install.mjs ' + (onOpenclaw ? '--harness openclaw' : '--harness ' + Object.keys(harnesses).join(',')) });
    }
    const onHermes = 'hermes' in harnesses;
    let onGemini = 'gemini' in harnesses;
    const onPi = 'pi' in harnesses;
    const priorGrokBot = priorState?.harnesses?.['grok-bot'] ?? null;
    if ((opts.grokBotDir || opts.grokBotReserved !== null || opts.withBrain || opts.noWithBrain || opts.brainBridge) && !onGrokBot) {
      throw new GskillsError('GSKILLS_USAGE', 'Grok Bot options (--grok-bot-dir, --grok-bot-reserved, --with-brain, --no-with-brain, --brain-bridge) require --harness grok-bot.', { fix: 'install.mjs --harness grok-bot' });
    }
    const effectiveWithBrain = opts.noWithBrain ? false : (opts.withBrain || Boolean(priorGrokBot?.with_brain));
    if (onGrokBot && !effectiveWithBrain && (opts.brainBridge || (onGrokBotOnly && opts.installProfile !== 'remote' && (opts.gbrainBin || opts.gbrainRoot)))) {
      throw new GskillsError('GSKILLS_USAGE', '--brain-bridge, --gbrain-bin, and --gbrain-root require --with-brain.', { fix: 'Pass --with-brain alongside --brain-bridge, --gbrain-bin, or --gbrain-root.' });
    }
    if (opts.configPlan && !onOpenclaw && !onHermes && !onGemini && !onPi) throw new GskillsError('GSKILLS_USAGE', '--config-plan is for OpenClaw, Hermes, Gemini CLI, and Pi installs only.', { fix: 'install.mjs --harness openclaw --config-plan   (or --harness hermes|gemini|pi --config-plan)' });
    if (opts.noHostHistory && !onOpenclaw) throw new GskillsError('GSKILLS_USAGE', '--no-host-history is for OpenClaw installs only.', { fix: 'install.mjs --harness openclaw --no-host-history' });
    if (opts.openclawWorkspace && !onOpenclaw) throw new GskillsError('GSKILLS_USAGE', '--openclaw-workspace is for OpenClaw installs only.', { fix: 'install.mjs --harness openclaw --openclaw-workspace <dir>' });
    const onClaude = 'claude-code' in harnesses;
    const onMuse = 'muse' in harnesses;
    const wantsRo = (h) => Boolean(opts.resolverOnlyScope ? (opts.resolverOnlyScope.all || opts.resolverOnlyScope.harnesses.includes(h)) : opts.resolverOnly);
    const wantsNoRo = (h) => Boolean(opts.noResolverOnlyScope ? (opts.noResolverOnlyScope.all || opts.noResolverOnlyScope.harnesses.includes(h)) : opts.noResolverOnly);
    const ENABLED_RESOLVER_ONLY = new Set(['claude-code', 'hermes', 'muse', 'gemini', 'pi', 'openclaw']);
    const unenabledRo = [
      ...(opts.resolverOnlyScope && !opts.resolverOnlyScope.all ? opts.resolverOnlyScope.harnesses : []),
      ...(opts.noResolverOnlyScope && !opts.noResolverOnlyScope.all ? opts.noResolverOnlyScope.harnesses : []),
    ].filter((h) => !ENABLED_RESOLVER_ONLY.has(h));
    if (unenabledRo.length) {
      throw new GskillsError('GSKILLS_USAGE', '--resolver-only/--no-resolver-only scoping for ' + [...new Set(unenabledRo)].join(', ') + ' is not enabled in this release yet (enabled: claude-code, hermes, muse, gemini, pi, openclaw).', {
        fix: 'Use --resolver-only / --no-resolver-only with claude-code, hermes, muse, gemini, pi, or openclaw, or omit the scoped flag for ' + [...new Set(unenabledRo)].join(', '),
      });
    }
    const unselectedRo = [
      ...(opts.resolverOnlyScope && !opts.resolverOnlyScope.all ? opts.resolverOnlyScope.harnesses : []),
      ...(opts.noResolverOnlyScope && !opts.noResolverOnlyScope.all ? opts.noResolverOnlyScope.harnesses : []),
    ].filter((h) => !(h in harnesses));
    if (unselectedRo.length) {
      const ids = [...new Set(unselectedRo)].join(',');
      throw new GskillsError('GSKILLS_USAGE', '--resolver-only/--no-resolver-only names ' + ids + ', which is not among the selected harnesses.', {
        fix: 'install.mjs --harness ' + ids + ' --resolver-only',
      });
    }
    const anyResolverOnlyCapable = Object.keys(harnesses).some((h) => ENABLED_RESOLVER_ONLY.has(h));
    if ((opts.resolverOnlyScope?.all || opts.noResolverOnlyScope?.all) && !anyResolverOnlyCapable) {
      throw new GskillsError('GSKILLS_USAGE', '--resolver-only / --no-resolver-only requires a harness that supports it (claude-code, hermes, muse, gemini, pi, or openclaw).', {
        fix: 'install.mjs --harness claude-code --resolver-only   (or hermes, muse, gemini, pi, openclaw)',
      });
    }
    if ((opts.hermesHome || opts.hermesProfile || opts.noHooks || opts.approveHooks) && !onHermes) {
      throw new GskillsError('GSKILLS_USAGE', 'Hermes options (--hermes-home, --hermes-profile, --no-hooks, --approve-hooks) require Hermes.', { fix: 'install.mjs --harness hermes' });
    }
    if (opts.geminiHome && !onGemini) {
      throw new GskillsError('GSKILLS_USAGE', '--gemini-home requires Gemini CLI.', { fix: 'install.mjs --harness gemini --gemini-home <dir>' });
    }
    if (opts.piAgentDir && !onPi) {
      throw new GskillsError('GSKILLS_USAGE', '--pi-agent-dir requires Pi.', { fix: 'install.mjs --harness pi --pi-agent-dir <dir>' });
    }
    for (const roH of ['gemini', 'pi']) {
      if (!harnesses[roH]) continue;
      const modeRes = resolveHarnessMode({
        harness: roH,
        priorRecord: priorState?.harnesses?.[roH] ?? null,
        resolverOnlyScope: opts.resolverOnlyScope,
        noResolverOnlyScope: opts.noResolverOnlyScope,
        freshDefault: true,
      });
      if (modeRes.notice && !opts.quiet) log('Note: ' + modeRes.notice);
    }
    if ((onGemini || onPi) && !opts.quiet) {
      const modeSummary = Object.keys(harnesses).map((h) => {
        if (h === 'gemini') return 'gemini (resolver-only: BeforeAgent/SessionStart/AfterTool hooks + context.includeDirectories)';
        if (h === 'pi') return 'pi (resolver-only: in-process extension ' + pi.EXTENSION_ID + ')';
        return h;
      });
      log('Planned harness modes: ' + modeSummary.join(', ') + '.');
    }
    if (opts.noHooks && opts.approveHooks) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot pass both --no-hooks and --approve-hooks.', { fix: 'Use --no-hooks for discovery-only mode or --approve-hooks to enable and approve Hermes hooks' });
    }
    if (onOpenclaw && wantsRo('openclaw') && wantsNoRo('openclaw')) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot pass both --resolver-only and --no-resolver-only for openclaw.', { fix: 'Pick --resolver-only or --no-resolver-only.' });
    }
    const claudeMode = onClaude
      ? resolveHarnessMode({
          harness: 'claude-code',
          priorRecord: priorState?.harnesses?.['claude-code'] ?? null,
          resolverOnlyScope: opts.resolverOnlyScope,
          noResolverOnlyScope: opts.noResolverOnlyScope,
          freshDefault: false,
        })
      : null;
    const museMode = onMuse
      ? resolveHarnessMode({
          harness: 'muse',
          priorRecord: priorState?.harnesses?.muse ?? null,
          resolverOnlyScope: opts.resolverOnlyScope,
          noResolverOnlyScope: opts.noResolverOnlyScope,
          freshDefault: false,
        })
      : null;
    const hermesMode = onHermes
      ? resolveHarnessMode({
          harness: 'hermes',
          priorRecord: priorState?.harnesses?.hermes ?? null,
          resolverOnlyScope: opts.resolverOnlyScope,
          noResolverOnlyScope: opts.noResolverOnlyScope,
          freshDefault: false,
        })
      : null;
    const claudeResolverOnlyExplicit = Boolean(claudeMode?.source === 'flag' && claudeMode.resolverOnly);
    const claudeNoResolverOnlyExplicit = Boolean(claudeMode?.source === 'flag' && !claudeMode.resolverOnly);
    const museResolverOnlyExplicit = Boolean(museMode?.source === 'flag' && museMode.resolverOnly);
    const museResolverOnly = Boolean(onMuse && museMode?.resolverOnly);
    const hermesResolverOnlyExplicit = Boolean(hermesMode?.source === 'flag' && hermesMode.resolverOnly);
    const hermesNoResolverOnlyExplicit = Boolean(hermesMode?.source === 'flag' && !hermesMode.resolverOnly);
    if (onHermes && hermesResolverOnlyExplicit && opts.noHooks) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --resolver-only with --no-hooks: Hermes needs either pre_llm_call hooks (--resolver-only) or skills.external_dirs (--no-hooks).', { fix: 'Use --resolver-only (path-routed hooks, no external_dirs) or --no-hooks (external_dirs, no hooks)' });
    }
    if (museResolverOnly) {
      assertOwnership(getHostSpec('muse'), paths, priorState?.harnesses?.muse);
      muse.preflightMuseSettings(paths, { env, version: harnesses.muse });
    }
    const hermesTarget = onHermes
      ? resolveHermesTarget({
          cliHome: opts.hermesHome ?? (!opts.hermesProfile && priorState?.harnesses?.hermes?.home ? priorState.harnesses.hermes.home : null),
          cliProfile: opts.hermesProfile,
          env,
        })
      : null;
    const hermesNoHooks = Boolean(opts.noHooks || (!opts.approveHooks && !hermesResolverOnlyExplicit && priorState?.harnesses?.hermes?.hooks_disabled));
    const prelimHermesResolverOnly = Boolean(!hermesNoHooks && hermesMode?.resolverOnly);
    if (onHermes && !opts.configPlan && !opts.dryRun) {
      hermes.preflightHermesManaged(hermesTarget, { env, noHooks: hermesNoHooks, resolverOnly: prelimHermesResolverOnly });
    }
    const effGeminiHome = onGemini
      ? (opts.geminiHome ?? ((!env.GEMINI_CLI_HOME || !String(env.GEMINI_CLI_HOME).trim()) ? (priorState?.harnesses?.gemini?.gemini_home ?? null) : null))
      : null;
    const effPiAgentDir = onPi
      ? (opts.piAgentDir ?? ((!env.PI_CODING_AGENT_DIR || !String(env.PI_CODING_AGENT_DIR).trim()) ? (priorState?.harnesses?.pi?.agent_dir ?? null) : null))
      : null;
    if (effGeminiHome || effPiAgentDir) {
      env = {
        ...env,
        ...(effGeminiHome ? { GEMINI_CLI_HOME: effGeminiHome } : {}),
        ...(effPiAgentDir ? { PI_CODING_AGENT_DIR: effPiAgentDir } : {}),
      };
      const refreshed = gskillsPaths(env);
      paths.geminiHome = refreshed.geminiHome;
      paths.geminiDir = refreshed.geminiDir;
      paths.geminiSettings = refreshed.geminiSettings;
      paths.geminiSkills = refreshed.geminiSkills;
      paths.piAgentDir = refreshed.piAgentDir;
      paths.piExtensionsDir = refreshed.piExtensionsDir;
      paths.piSkills = refreshed.piSkills;
    }
    if (opts.resume) {
      const priorResume = readJournalTrusted(paths);
      if (priorResume?.roots && (priorResume.status === 'running' || priorResume.status === 'failed')) {
        const movedTargets = [];
        if (onGemini && priorResume.roots.geminiHome && real(paths.geminiHome) !== priorResume.roots.geminiHome) {
          movedTargets.push(['geminiHome', priorResume.roots.geminiHome]);
        }
        if (onPi && priorResume.roots.piAgentDir && real(paths.piAgentDir) !== priorResume.roots.piAgentDir) {
          movedTargets.push(['piAgentDir', priorResume.roots.piAgentDir]);
        }
        if (movedTargets.length) {
          throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'The unfinished install (' + priorResume.id + ') recorded different harness targets (' + movedTargets.map(([k, v]) => k + '=' + v).join(', ') + '), so --resume will not switch destinations.', {
            fix: 'Restore the original GEMINI_CLI_HOME / PI_CODING_AGENT_DIR (or --gemini-home / --pi-agent-dir) and run install.mjs --resume, or run install.mjs --rollback.',
            context: { journal: paths.journal, recorded_roots: priorResume.roots, current_targets: { geminiHome: real(paths.geminiHome), piAgentDir: real(paths.piAgentDir) } },
          });
        }
      }
      if (!opts.dryRun && priorResume) {
        keepEdits(paths, priorResume, {
          stopped: true, code: 'GSKILLS_PARTIAL_INSTALL', log,
          hosts: Object.entries(priorResume.plugin_hosts ?? {}).map(([h, tx]) => ({ at: getHostSpec(h)?.readInstalled(paths).installedPath, backup: tx.prior_backup })).filter((x) => x.at),
        });
        writeJournal(paths, priorResume);
      }
    }
    if (!opts.configPlan && !opts.dryRun) {
      if (priorState?.harnesses?.gemini && !onGemini) {
        throw new GskillsError(
          'GSKILLS_PLUGIN_CONFLICT',
          'Gemini CLI is currently installed (' + (priorState.harnesses.gemini.settings_file ?? paths.geminiSettings) + '); cannot narrow this install without detaching Gemini CLI first.',
          { fix: 'Detach Gemini CLI first with "gskills uninstall --harness gemini --yes", or include gemini in --harness.' },
        );
      }
      if (priorState?.harnesses?.pi && !onPi) {
        throw new GskillsError(
          'GSKILLS_PLUGIN_CONFLICT',
          'Pi is currently installed (' + (priorState.harnesses.pi.extension_dir ?? pi.piExtensionDir(paths)) + '); cannot narrow this install without detaching Pi first.',
          { fix: 'Detach Pi first with "gskills uninstall --harness pi --yes", or include pi in --harness.' },
        );
      }
    }
    if (onGemini && !opts.configPlan && !opts.dryRun) {
      const priorGemSettings = priorState?.harnesses?.gemini?.settings_file;
      if (priorGemSettings && path.resolve(priorGemSettings) !== path.resolve(paths.geminiSettings)) {
        throw new GskillsError(
          'GSKILLS_PLUGIN_CONFLICT',
          'Gemini CLI is already installed for ' + priorGemSettings + '; cannot relocate to ' + paths.geminiSettings + ' while the previous target is still wired.',
          { fix: 'Detach the existing Gemini CLI target first with "gskills uninstall --harness gemini --yes", then re-run with the new target.' },
        );
      }
      const gemChk = gemini.inspectGeminiIncludeDir(paths.geminiSettings, paths.skills, paths.geminiHome ?? paths.home);
      if (gemChk.exists && !gemChk.valid) {
        const otherHarnesses = Object.keys(harnesses).filter((h) => h !== 'gemini');
        const gemDir = gemChk.configDir ?? path.dirname(paths.geminiSettings);
        if (autoDetectedOptional.has('gemini') && otherHarnesses.length > 0) {
          delete harnesses.gemini;
          onGemini = false;
          context.harnesses = Object.entries(harnesses).map(([h, v]) => h + ' ' + v).join(', ');
          if (gemChk.folderUnsafe) {
            log('Skipping auto-detected Gemini CLI (' + gemChk.error + '). Replace ' + gemDir + ' with a plain directory and run "install.mjs --harness gemini", or pass "--skip-harness gemini".');
          } else {
            log('Skipping auto-detected Gemini CLI (' + paths.geminiSettings + ': ' + (gemChk.error ?? 'unreadable JSON.') + '). Fix it and run "install.mjs --harness gemini", or pass "--skip-harness gemini".');
          }
        } else {
          throw new GskillsError(
            'GSKILLS_SETTINGS_CORRUPT',
            gemChk.folderUnsafe ? gemChk.error : (paths.geminiSettings + ': ' + (gemChk.error ?? 'unreadable JSON.')),
            {
              fix: gemChk.folderUnsafe
                ? ('Replace ' + gemDir + ' with a plain directory, then re-run "install.mjs --harness gemini", or re-run with "--skip-harness gemini".')
                : ('Fix or replace ' + paths.geminiSettings + ' with a regular JSON file (strict JSON without comments), or re-run with "--skip-harness gemini".'),
            },
          );
        }
      }
    }
    if (onPi && !opts.configPlan && !opts.dryRun) {
      const priorPiAgent = priorState?.harnesses?.pi?.agent_dir;
      if (priorPiAgent && path.resolve(priorPiAgent) !== path.resolve(paths.piAgentDir)) {
        throw new GskillsError(
          'GSKILLS_PLUGIN_CONFLICT',
          'Pi is already installed for ' + priorPiAgent + '; cannot relocate to ' + paths.piAgentDir + ' while the previous extension is still staged.',
          { fix: 'Detach the existing Pi target first with "gskills uninstall --harness pi --yes", then re-run with the new target.' },
        );
      }
      pi.assertSafePiExtensionTarget(paths, priorState?.harnesses?.pi ?? null);
    }
    const ocState = onOpenclaw ? openclaw.openclawStateDir(env) : null;
    let resolver = null;
    let openclawStandaloneWorkspace = null;
    let openclawMode = null; // 'plugin' | 'meta-skill' | 'legacy-bulk' | 'gbrain'
    const priorOc = priorState?.harnesses?.openclaw ?? null;
    const priorOcLegacyBulk = Boolean(
      priorOc && usesLocalResolver(priorState) && priorOc.standalone_workspace && !priorOc.resolver_only && !priorOc.meta_skill_only,
    );
    const priorOcMetaSkill = Boolean(priorOc && priorOc.meta_skill_only && priorOc.standalone_workspace);
    const priorOcPlugin = Boolean(priorOc && priorOc.resolver_only && !priorOc.meta_skill_only);
    if (onOpenclaw) {
      openclaw.refuseOtherSetup(priorOc, ocState, env);
      const ocRo = wantsRo('openclaw');
      const ocNoRo = wantsNoRo('openclaw');
      const hasGbrainIntent = hasOpenclawGbrainIntent(paths, env, opts, priorState);
      const openclawPluginVerified = levels.delivery_verified?.openclaw_plugin === true;
      const explicitWsArg = opts.openclawWorkspaceExplicit ? opts.openclawWorkspace : null;
      if (!explicitWsArg && !priorOcMetaSkill && !priorOcLegacyBulk && !fs.existsSync(ocState)) {
        throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'openclaw is on PATH, but its state folder ' + ocState + ' does not exist, so this is not the gateway\'s OpenClaw setup.', { fix: 'Set OPENCLAW_STATE_DIR (or OPENCLAW_HOME, OPENCLAW_PROFILE) to what the gateway runs with, or pass --openclaw-workspace <dir>, then run the installer again', context: { state_dir: ocState } });
      }
      context.openclaw_state = ocState;
      if (explicitWsArg) {
        const wsRes = openclaw.resolveStandaloneWorkspace(env, ocState, explicitWsArg);
        if (!wsRes.ok) {
          throw new GskillsError('GSKILLS_USAGE', 'OpenClaw standalone workspace "' + explicitWsArg + '" is not a valid directory (' + wsRes.reason + ').', { fix: 'Pass an existing workspace directory with --openclaw-workspace <dir>.' });
        }
        openclawStandaloneWorkspace = wsRes.workspace;
        if (ocNoRo || (priorOcLegacyBulk && !ocRo)) {
          openclawMode = 'legacy-bulk';
        } else {
          openclawMode = 'meta-skill';
        }
      } else if (ocRo || ocNoRo || opts.standalone || !hasGbrainIntent || priorOcPlugin || priorOcMetaSkill || priorOcLegacyBulk) {
        if (ocRo) {
          if (!fs.existsSync(ocState)) {
            throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'openclaw is on PATH, but its state folder ' + ocState + ' does not exist, so the linked gskills-skill-resolver plugin cannot be registered.', { fix: 'Set OPENCLAW_STATE_DIR (or OPENCLAW_HOME, OPENCLAW_PROFILE) to what the gateway runs with, or pass --openclaw-workspace <dir> for the stdin meta-skill.', context: { state_dir: ocState } });
          }
          openclawMode = 'plugin';
        } else if (ocNoRo) {
          const fallbackWs = priorOc?.standalone_workspace ?? null;
          const wsRes = openclaw.resolveStandaloneWorkspace(env, ocState, fallbackWs);
          if (!wsRes.ok) {
            throw new GskillsError('GSKILLS_USAGE', '--no-resolver-only on OpenClaw requires a standalone OpenClaw workspace (' + (wsRes.reason ?? 'none found') + ').', {
              fix: 'Pass --openclaw-workspace <dir> --no-resolver-only for legacy bulk workspace copies.',
            });
          }
          openclawStandaloneWorkspace = wsRes.workspace;
          openclawMode = 'legacy-bulk';
        } else if (priorOcPlugin) {
          openclawMode = 'plugin';
        } else if (priorOcMetaSkill) {
          const wsRes = openclaw.resolveStandaloneWorkspace(env, ocState, priorOc.standalone_workspace);
          if (!wsRes.ok) {
            throw new GskillsError('GSKILLS_USAGE', 'Recorded OpenClaw standalone workspace "' + priorOc.standalone_workspace + '" is no longer a valid directory (' + wsRes.reason + ').', { fix: 'Pass an existing workspace directory with --openclaw-workspace <dir>.' });
          }
          openclawStandaloneWorkspace = wsRes.workspace;
          openclawMode = 'meta-skill';
        } else if (priorOcLegacyBulk) {
          const wsRes = openclaw.resolveStandaloneWorkspace(env, ocState, priorOc.standalone_workspace);
          if (!wsRes.ok) {
            throw new GskillsError('GSKILLS_USAGE', 'Recorded OpenClaw standalone workspace "' + priorOc.standalone_workspace + '" is no longer a valid directory (' + wsRes.reason + ').', { fix: 'Pass an existing workspace directory with --openclaw-workspace <dir>.' });
          }
          openclawStandaloneWorkspace = wsRes.workspace;
          openclawMode = 'legacy-bulk';
        } else if (openclawPluginVerified) {
          openclawMode = 'plugin';
          log((opts.standalone ? 'Standalone mode requested' : 'No GBrain detected') + '; installing the linked ' + OPENCLAW_PLUGIN_ID + ' OpenClaw plugin (use --no-resolver-only for legacy bulk workspace copy, or --openclaw-workspace <dir> for the stdin meta-skill).');
        } else {
          const wsRes = openclaw.resolveStandaloneWorkspace(env, ocState, null);
          if (wsRes.ok) {
            openclawStandaloneWorkspace = wsRes.workspace;
            openclawMode = 'legacy-bulk';
            log((opts.standalone ? 'Standalone mode requested' : 'No GBrain detected') + '; installing into standalone OpenClaw workspace ' + openclawStandaloneWorkspace + ' without modifying gateway config.');
          } else if (opts.standalone) {
            throw new GskillsError('GSKILLS_USAGE', '--standalone on OpenClaw requires a standalone OpenClaw workspace (' + (wsRes.reason ?? 'none found') + ').', {
              fix: 'Pass --openclaw-workspace <dir> to install standalone on OpenClaw.',
            });
          } else {
            openclawMode = 'gbrain';
          }
        }
      } else {
        openclawMode = 'gbrain';
      }
      if (openclawMode === 'gbrain') {
        resolver = openclaw.checkGbrainHome(paths, ocState);
        if (!resolver) log('GBrain\'s OpenClaw skill resolver is not installed on this host, so OpenClaw picks skills by its own rules. gskills does not set the resolver up; that is the host\'s choice.');
      }
    }
    if (openclawMode === 'meta-skill' && paths.bunInstallIgnored) {
      const command = path.join(paths.bunBin, 'gskills');
      const ours = fs.existsSync(command) && runsThisHome(paths, command) && fs.readFileSync(command, 'utf8').includes(CLI_REL_POSIX);
      if (!ours && !ownsCommand(paths, command)) throw new GskillsError('GSKILLS_USAGE', 'The OpenClaw skill would run ' + command + ', which is not this gskills command, and BUN_INSTALL is not a full path, so gskills doesn\'t replace it. Nothing was changed.', { fix: 'Set BUN_INSTALL to a full path, then run the same command again' });
    }
    const openclawResolverOnly = openclawMode === 'plugin' || openclawMode === 'meta-skill';
    const openclawBulkWorkspace = openclawMode === 'legacy-bulk' ? openclawStandaloneWorkspace : null;
    const openclawStandalone = onOpenclaw && openclawMode !== 'gbrain';
    const raised = resolver && compareVersions(openclaw.RESOLVER_GBRAIN, manifest.floor) > 0;
    const preloadedModes = fs.existsSync(path.join(srcDir, 'brain-modes.json')) ? readJson(path.join(srcDir, 'brain-modes.json'), null)?.skills ?? null : null;
    const ctx = { paths, env, prior: priorState, floor: raised ? openclaw.RESOLVER_GBRAIN : manifest.floor, floorWhy: raised ? ' on an OpenClaw host with GBrain\'s skill resolver installed: older GBrain does not index ' + openclaw.EXTRA_DIRS + ', so the resolver would never suggest gskills\' skills' : '', opts, log, fromInstalled: setChange, openclaw: onOpenclaw, openclawStandalone, openclawMode, openclawStandaloneWorkspace, modes: preloadedModes, allowCachedRemote: Boolean(opts.allowCachedRemote) };
    refuseLinkedSkills(paths);
    refuseLinkedConfig(paths);
    if (openclawMode === 'plugin' && !opts.dryRun && !opts.configPlan && isResolverKillSwitchOn(env)) {
      throw new GskillsError(
        'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
        'Cannot install and verify the linked OpenClaw resolver plugin while GSKILLS_RESOLVER=off is set in the environment.',
        {
          side: 'none',
          context: { step: 'preflight', openclaw_version: harnesses.openclaw ?? 'unknown', reason: 'kill_switch' },
          fix: 'Unset GSKILLS_RESOLVER or clear it for the installer (GSKILLS_RESOLVER= install.mjs --harness openclaw) and re-run.',
        },
      );
    }
    if (openclawMode === 'plugin') {
      preflightOpenclawPlugin(paths, env, ocState, { openclawVersion: harnesses.openclaw ?? 'unknown' });
    }
    if (openclawMode === 'meta-skill' && openclawStandaloneWorkspace) {
      preflightOpenclawMetaSkill(openclawStandaloneWorkspace, env, ocState, priorOc, { force: opts.force });
    }
    if (openclawBulkWorkspace) {
      const wsRootAbs = path.resolve(openclawStandaloneWorkspace);
      const wsRootReal = openclaw.realPath(wsRootAbs);
      const assertWsSafe = (targetPath) => assertSlotContained(wsRootAbs, wsRootReal, targetPath, {
        label: 'OpenClaw workspace',
        errorCode: 'GSKILLS_USAGE',
        fix: 'Replace any symlink inside ' + openclawStandaloneWorkspace + ' with a real directory or file, or choose another --openclaw-workspace <dir>.',
      });
      const wsSkillsPre = path.join(openclawStandaloneWorkspace, 'skills');
      const wsLibPre = path.join(openclawStandaloneWorkspace, 'lib');
      const wsConfigPre = path.join(openclawStandaloneWorkspace, 'config');
      assertWsSafe(wsSkillsPre);
      assertWsSafe(wsLibPre);
      assertWsSafe(wsConfigPre);
      const priorOcPre = priorState?.harnesses?.openclaw ?? null;
      const sameWsPre = Boolean(priorOcPre?.standalone_workspace && openclaw.realPath(path.resolve(priorOcPre.standalone_workspace)) === wsRootReal);
      if (priorOcPre?.standalone_workspace && !sameWsPre) {
        const hasPrevFiles =
          (Array.isArray(priorOcPre.workspace_skills) && priorOcPre.workspace_skills.length > 0) ||
          (Array.isArray(priorOcPre.workspace_lib_files) && priorOcPre.workspace_lib_files.length > 0) ||
          (Array.isArray(priorOcPre.workspace_config_files) && priorOcPre.workspace_config_files.length > 0);
        if (hasPrevFiles) {
          throw new GskillsError(
            'GSKILLS_USAGE',
            'gskills is already installed into standalone OpenClaw workspace ' + priorOcPre.standalone_workspace + '; refusing to switch to ' + openclawStandaloneWorkspace + ' without detaching the prior workspace.',
            { side: 'none', fix: 'Run ' + homeCommand(paths, env, 'uninstall --yes') + ' first, then install into ' + openclawStandaloneWorkspace + '.' },
          );
        }
      }
      const priorLibSetPre = new Set(sameWsPre && Array.isArray(priorOcPre?.workspace_lib_files) ? priorOcPre.workspace_lib_files : []);
      const priorCfgSetPre = new Set(sameWsPre && Array.isArray(priorOcPre?.workspace_config_files) ? priorOcPre.workspace_config_files : []);
      const priorLibDigestsPre = sameWsPre && priorOcPre?.workspace_lib_digests && typeof priorOcPre.workspace_lib_digests === 'object' ? priorOcPre.workspace_lib_digests : {};
      const priorCfgDigestsPre = sameWsPre && priorOcPre?.workspace_config_digests && typeof priorOcPre.workspace_config_digests === 'object' ? priorOcPre.workspace_config_digests : {};
      const walkPre = (rootDir) => {
        const out = new Map();
        if (!fs.existsSync(rootDir)) return out;
        const walk = (cur) => {
          for (const e of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const full = path.join(cur, e.name);
            if (e.isDirectory()) walk(full);
            else if (e.isFile()) out.set(path.relative(rootDir, full).split(path.sep).join('/'), full);
          }
        };
        walk(rootDir);
        return out;
      };
      const preStage = path.join(paths.gskills, '.stage-oc-pre-' + process.pid + '-' + Date.now());
      try {
        copyLib(srcDir, preStage);
        const conflictsPre = [];
        for (const [rel, sf] of walkPre(preStage)) {
          const df = path.join(wsLibPre, rel);
          assertWsSafe(df);
          if (!fs.existsSync(df)) continue;
          try {
            const curBuf = fs.readFileSync(df);
            if (curBuf.equals(fs.readFileSync(sf))) continue;
            if (priorLibSetPre.has(rel)) {
              const recDigest = priorLibDigestsPre[rel];
              if (!recDigest || sha256(curBuf) === recDigest) continue;
            }
            conflictsPre.push(df);
          } catch { conflictsPre.push(df); }
        }
        const cfgSrcPre = fs.existsSync(path.join(srcDir, 'config')) ? path.join(srcDir, 'config') : paths.config;
        for (const [rel, sf] of walkPre(cfgSrcPre)) {
          const df = path.join(wsConfigPre, rel);
          assertWsSafe(df);
          if (!fs.existsSync(df)) continue;
          try {
            const curBuf = fs.readFileSync(df);
            if (curBuf.equals(fs.readFileSync(sf))) continue;
            if (priorCfgSetPre.has(rel)) {
              const recDigest = priorCfgDigestsPre[rel];
              if (!recDigest || sha256(curBuf) === recDigest) continue;
            }
            conflictsPre.push(df);
          } catch { conflictsPre.push(df); }
        }
        if (conflictsPre.length) {
          throw new GskillsError(
            'GSKILLS_USAGE',
            'Refusing to overwrite unmanaged file(s) in OpenClaw workspace: ' + conflictsPre.slice(0, 3).join(', ') + (conflictsPre.length > 3 ? ' (+' + (conflictsPre.length - 3) + ' more)' : '') + '.',
            { side: 'none', fix: 'Move or rename those files in ' + openclawStandaloneWorkspace + ', or pass another --openclaw-workspace <dir>.' },
          );
        }
      } finally {
        fs.rmSync(preStage, { recursive: true, force: true });
      }
    }
    const hasLevelsHarness = Object.keys(harnesses).some((h) => getHarness(h)?.levels);
    const hasUnverifiedLevelsHarness = Object.keys(harnesses).some((h) => getHarness(h)?.levels && levels.delivery_verified?.[h] !== true);
    const hasGbrainSetup = Object.keys(harnesses).some((h) => getHarness(h)?.gbrainSetup);
    ctx.hasGbrainSetup = hasGbrainSetup;
    ctx.onGrokBotOnly = onGrokBotOnly;
    const level = opts.level !== null ? parseLevel(opts.level, levels) : (priorState?.level ?? (onOpenclaw || !hasLevelsHarness || hasUnverifiedLevelsHarness ? 0 : levels.default));
    refuseUnverifiedLevel(levels, level, Object.keys(harnesses));
    const rule = opts.rule === 'default' ? null : opts.rule ?? priorState?.rule ?? null;
    refuseRule(levels, opts.rule, Object.keys(harnesses));
    if (onOpenclaw && level > 0 && !resolver && !opts.configPlan) openclaw.refusePinLevel({ n: level, version: null, agents: { resolver: false }, retry: 'install.mjs --harness openclaw --level ' + level + (opts.rule ? ' --rule ' + opts.rule : '') });
    if (opts.linkBrain && onGrokBotOnly) {
      throw new GskillsError('GSKILLS_USAGE', '--link-brain connects a local GBrain on this machine; Grok Bot uses remote GBrain via --with-brain.', { fix: 'Use install.mjs --harness grok-bot --with-brain with a remote gbrain launcher (--gbrain-root / --gbrain-bin) or --brain-bridge <executable>.' });
    }
    const openclawRemoteLink = Boolean(
      onOpenclaw &&
      opts.installProfile !== 'gbrain' &&
      (isRemoteProfile(priorState) || opts.installProfile === 'remote' || opts.gbrainBin || opts.gbrainRoot),
    );
    if (opts.linkBrain && (!priorState || (onOpenclaw && !openclawRemoteLink))) throw new GskillsError('GSKILLS_USAGE', 'link-brain needs an existing Claude Code, Codex, Hermes Agent, Grok Build, or Muse Code install (or a remote OpenClaw install).', { fix: 'Run install.mjs first.' });
    if (onClaude && !claudeMode.resolverOnly && !claude.pluginRegistered(paths)) claude.requirePluginInstall(harnesses['claude-code']);
    const table = loadTable(srcDir);
    const guard = guardOf(priorState);
    const asks = (h, lvl, version) => coverage({ harness: h, level: lvl, mode: guard.mode, table, version, managedOnly: h === 'claude-code' && managedOnly(paths) }).active;
    const unattended = { 'claude-code': 'claude -p', codex: 'codex exec' };
    const asking = Object.keys(unattended).filter((h) => h in harnesses && asks(h, level, harnesses[h]) && !(guard.table && asks(h, priorState.level, guard.harness_versions[h])));
    if (asking.length) {
      log('At level ' + level + ', ' + asking.map(harnessLabel).join(' and ') + ' will ask you before any of ' + tableNames(table).length + ' MCP tools that send, spend, delete or publish.');
      log('  With nobody there to answer, as in ' + asking.map((h) => unattended[h]).join(' or ') + ', those calls are refused and the run still exits 0. To install without this, pass --level 1. To keep session-start briefs, run gskills guard off after installing instead.');
    }
    const gbrain = await ensureGbrain(ctx);
    const profile = gbrain.profile ?? (gbrain.bin ? 'gbrain' : 'standalone');
    const standalone = isStandaloneProfile(profile);
    const remote = isRemoteProfile(profile);
    const localGbrain = hasLocalGbrain(profile);
    const localResolver = usesLocalResolver(profile);
    const migratedFromGbrain = hasLocalGbrain(priorState) && remote;
    if (onHermes && !localResolver && hermesResolverOnlyExplicit) {
      throw new GskillsError(
        'GSKILLS_USAGE',
        '--resolver-only requires standalone or remote Hermes mode (without local GBrain): local GBrain-linked Hermes uses GBrain\'s skill_view hook, which needs skills.external_dirs.',
        { fix: 'Drop --resolver-only for GBrain-linked Hermes, or install standalone/remote without local GBrain' },
      );
    }
    const hermesResolverOnly = Boolean(onHermes && localResolver && !hermesNoHooks && prelimHermesResolverOnly);
    if (onHermes && !localResolver && priorState?.harnesses?.hermes?.resolver_only && !hermesNoResolverOnlyExplicit && !opts.quiet) {
      log('Switching Hermes from --resolver-only to skills.external_dirs so GBrain\'s skill_view hook can load gskills.');
    }
    const claudeGbrainHooks = onClaude ? claude.detectGbrainClaudeHooks(paths, { cwd: process.cwd() }) : { present: false, settingsFile: null, event: null, command: null };
    if (onClaude && claudeResolverOnlyExplicit && (!localResolver || claudeGbrainHooks.present)) {
      if (claudeGbrainHooks.present) {
        throw new GskillsError(
          'GSKILLS_USAGE',
          'Cannot use --resolver-only for Claude Code while GBrain owns hooks in ' + claudeGbrainHooks.settingsFile + ' (' + claudeGbrainHooks.event + '): GBrain\'s Claude Code hook relies on the ' + claude.PLUGIN_ID + ' plugin catalog.',
          {
            side: 'none',
            fix: 'Drop --resolver-only (or pass --no-resolver-only) for GBrain-linked Claude Code, or remove GBrain\'s hook block in ' + claudeGbrainHooks.settingsFile + ' and run standalone with --resolver-only',
            context: {
              settings_file: claudeGbrainHooks.settingsFile,
              event: claudeGbrainHooks.event,
            },
          },
        );
      }
      throw new GskillsError(
        'GSKILLS_USAGE',
        '--resolver-only for Claude Code requires standalone or remote mode (without local GBrain): GBrain-linked Claude Code uses GBrain\'s hook in ' + paths.claudeSettings + ', which relies on the ' + claude.PLUGIN_ID + ' plugin catalog.',
        {
          side: 'none',
          fix: 'Drop --resolver-only (or pass --no-resolver-only) for GBrain-linked Claude Code, or install standalone/remote without local GBrain',
          context: {
            settings_file: paths.claudeSettings,
            gbrain_hook: 'gbrain setup claude-code',
          },
        },
      );
    }
    const preserveClaudeOnQuietGbrainHook = Boolean(
      onClaude && localResolver && claudeGbrainHooks.present &&
      claudeMode?.source === 'preserved' && claudeMode?.resolverOnly &&
      !claudeNoResolverOnlyExplicit && opts.quiet,
    );
    const claudeResolverOnly = Boolean(
      onClaude && localResolver && claudeMode?.resolverOnly &&
      (!claudeGbrainHooks.present || preserveClaudeOnQuietGbrainHook),
    );
    if (onClaude && priorState?.harnesses?.['claude-code']?.resolver_only && !claudeResolverOnly && !claudeNoResolverOnlyExplicit && !opts.quiet) {
      log('Switching Claude Code from --resolver-only to ' + claude.PLUGIN_ID + ' plugin mode so GBrain\'s Claude Code hook can load gskills.');
    }
    const runtimeHarnesses = {
      ...(onHermes ? { hermes: { ...(priorState?.harnesses?.hermes ?? {}), resolver_only: hermesResolverOnly } } : {}),
      ...(onClaude ? { 'claude-code': { ...(priorState?.harnesses?.['claude-code'] ?? {}), resolver_only: claudeResolverOnly } } : {}),
      ...(onMuse ? { muse: { ...(priorState?.harnesses?.muse ?? {}), resolver_only: museResolverOnly } } : {}),
      ...(onOpenclaw ? { openclaw: { ...(priorState?.harnesses?.openclaw ?? {}), resolver_only: openclawResolverOnly } } : {}),
    };
    const runtime = resolverRuntime(paths, { install_profile: profile, resolver_state_root: localResolver && usesLocalResolver(priorState) ? priorState.resolver_state_root : undefined, harnesses: Object.keys(runtimeHarnesses).length ? runtimeHarnesses : undefined }, env);
    const stateRoot = runtime.paths.stateRoot;
    if (opts.linkBrain && localGbrain && hasLocalGbrain(priorState) && priorState.resolver_state_root && real(stateRoot) !== real(priorState.resolver_state_root) && fs.existsSync(path.join(priorState.resolver_state_root, 'config.json'))) {
      throw new GskillsError('GSKILLS_USAGE', 'The previously linked brain still exists at ' + priorState.resolver_state_root + '.', { fix: 'Uninstall gskills from that brain before installing against a different one. For a moved brain, set GBRAIN_HOME to the new parent folder and run gskills link-brain.' });
    }
    let linkedFollowDir = null;
    if (opts.linkBrain && localGbrain) {
      const fp = followPaths(env);
      const records = Object.values(readRecords(fp).sources);
      const target = destination(paths, env, readJson(paths.gbrainConfig));
      if (records.some((r) => heldOut(r, target))) throw new GskillsError('GSKILLS_USAGE', 'Linking would change where a private or local followed source sends its text.', { fix: 'Unfollow the affected source before linking, then review and follow it again with the new destination.' });
      if (records.some((r) => r.harnesses.includes('codex'))) linkedFollowDir = fp.codexSkills;
    }
    context.gbrain = remote ? ('remote:' + (gbrain.remote?.transport ?? 'oauth')) : (gbrain.version ?? (opts.standalone ? 'standalone' : 'not installed'));
    const gb = localGbrain && gbrain.bin ? new Gbrain(gbrain.bin, gbrain.env ?? env) : null;
    if (onOpenclaw && level > 0 && !localGbrain) {
      openclaw.refusePinLevel({ n: level, version: null, agents: { resolver: false }, retry: 'install.mjs --harness openclaw --level 0' });
    }
    if (onOpenclaw && level > 0 && localGbrain) {
      if (opts.configPlan) throw new GskillsError('GSKILLS_USAGE', '--config-plan leaves OpenClaw\'s ' + openclaw.EXTRA_DIRS + ' as it is, so OpenClaw does not load gskills\' skills yet and gskills cannot pin them. Nothing was changed.', { fix: 'install.mjs --harness openclaw --config-plan --level 0, run the command it prints, then: gskills level ' + level + (rule === 'host' ? ' --rule host' : '') });
      const refusal = { n: level, version: gbrain.version, agents: openclaw.pinAgents(paths, env, ocState, { rule, ruleText: levels.rule }), retry: 'install.mjs --harness openclaw --level ' + level + (opts.rule ? ' --rule ' + opts.rule : '') };
      if (opts.dryRun) openclaw.refusePinLevel(refusal);
      else openclaw.refuseLevelUnpinning(gb, { ...refusal, paths, st: priorState && opts.rule === 'default' ? { ...priorState, rule: undefined } : priorState, save: (s) => writeJson(paths.state, s, 0o600) });
    }

    const sets = loadSets(srcDir);
    const chosen = chooseSets(sets, priorState, { ...opts, profile });
    const catalog = sourceSkills(srcDir);
    const catalogNames = new Set(catalog.map((s) => s.name));
    const takeUpCatalogNames = new Set(catalogNames);
    const preservedGrokBotEarly = onGrokBot && resolved.grokBotTarget?.abs
      ? grokBot.findPreservedGrokBotForDir(priorState?.preserved_grok_bot, resolved.grokBotTarget.abs, resolved.grokBotTarget.real)
      : null;
    const ocEarly = priorState?.harnesses?.openclaw ?? null;
    for (const n of Object.keys(priorState?.skills ?? {})) takeUpCatalogNames.add(n);
    for (const n of Array.isArray(priorState?.disabled_skills) ? priorState.disabled_skills : []) takeUpCatalogNames.add(n);
    for (const n of Object.keys(priorState?.harnesses?.['grok-bot']?.installed ?? {})) takeUpCatalogNames.add(n);
    for (const n of Object.keys(priorState?.harnesses?.['grok-bot']?.skipped ?? {})) takeUpCatalogNames.add(n);
    for (const n of Object.keys(preservedGrokBotEarly?.installed ?? {})) takeUpCatalogNames.add(n);
    for (const n of Object.keys(preservedGrokBotEarly?.skipped ?? {})) takeUpCatalogNames.add(n);
    for (const n of Array.isArray(ocEarly?.workspace_skills) ? ocEarly.workspace_skills : []) takeUpCatalogNames.add(n);
    for (const n of Array.isArray(ocEarly?.workspace_disabled_skills) ? ocEarly.workspace_disabled_skills : []) takeUpCatalogNames.add(n);
    for (const dir of [
      paths.skills,
      path.join(paths.gskills, 'disabled'),
      priorState?.harnesses?.['grok-bot']?.workflows_dir ?? null,
      onGrokBot ? (resolved.grokBotTarget?.abs ?? null) : null,
      ocEarly?.standalone_workspace ? path.join(ocEarly.standalone_workspace, 'skills') : null,
      claude.pluginSkills(paths),
    ]) {
      if (!dir) continue;
      try {
        for (const ent of fs.readdirSync(dir)) takeUpCatalogNames.add(ent);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
    opts.skills = [...new Set((opts.skills ?? []).map((n) => resolveSkillAlias(n, catalogNames)))];
    opts.takeUpstreamSkills = [...new Set((opts.takeUpstreamSkills ?? []).map((n) => resolveSkillAlias(n, takeUpCatalogNames)))];
    const unknownSkills = (opts.skills ?? []).filter((n) => !catalogNames.has(n));
    if (unknownSkills.length) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown skill' + (unknownSkills.length > 1 ? 's' : '') + ': ' + unknownSkills.join(', ') + '.', { fix: 'Check available skills with gskills sets or docs/catalog.md.' });
    }
    const removedSetNames = new Set(opts.removeSets ?? []);
    const reqExplicitSkills = new Set(opts.skills ?? []);
    const carriedExplicitSkills = (Array.isArray(priorState?.explicit_skills) ? priorState.explicit_skills : [])
      .filter((n) => reqExplicitSkills.has(n) || !removedSetNames.has(setOf(sets, n)));
    const explicitSkills = new Set([...carriedExplicitSkills, ...reqExplicitSkills]);
    const includeHostOnly = Boolean(opts.includeHostOnly || (isRemoteProfile(priorState) && priorState?.include_host_only));
    const allBrainModes = (standalone || remote || onGrokBot) ? (preloadedModes ?? readJson(path.join(srcDir, 'brain-modes.json'), null)?.skills) : null;
    const modes = (standalone || remote) ? allBrainModes : null;
    if ((standalone || onGrokBot) && !allBrainModes) throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'This release predates standalone installs and needs a configured GBrain.', { fix: onOpenclaw ? 'Put the folder that holds the gateway\'s gbrain command on PATH, or install a current gskills release with brain-modes.json.' : GBRAIN_INSTALL + ', then ' + GBRAIN_INIT + '; or install the current gskills release.' });
    if (remote && !modes) throw new GskillsError('GSKILLS_USAGE', 'This release has no brain-modes.json remote metadata.', { fix: 'Use a current gskills release with brain-modes.json.' });
    if ((standalone || remote || onGrokBot) && catalog.some(({ name }) => !['none', 'optional', 'required'].includes(allBrainModes?.[name]?.brain_mode))) throw new GskillsError('GSKILLS_USAGE', 'This release does not classify all its skills in brain-modes.json.', { fix: 'Use a release with brain-modes.json or configure GBrain first.' });
    if (remote && catalog.some(({ name }) => !hasCompleteRemoteMetadata(modes?.[name]))) {
      throw new GskillsError('GSKILLS_USAGE', 'This release predates remote metadata in brain-modes.json.', { fix: 'Use a current gskills release with remote brain-modes.json metadata.' });
    }
    const grokBotTarget = onGrokBot ? resolved.grokBotTarget : null;
    const grokBotExtraReserved = opts.grokBotReserved !== null
      ? opts.grokBotReserved
      : (Array.isArray(priorGrokBot?.extra_reserved) ? priorGrokBot.extra_reserved : []);
    const allSetNames = Object.keys(sets);
    const grokBotSelectedSets = !onGrokBot
      ? null
      : opts.all
        ? null
        : opts.sets.length
          ? chosen.names
          : opts.removeSets.length
            ? (Array.isArray(priorGrokBot?.selected_sets) ? priorGrokBot.selected_sets : allSetNames).filter((s) => !opts.removeSets.includes(s))
            : (Array.isArray(priorGrokBot?.selected_sets) ? priorGrokBot.selected_sets : null);
    const grokBotAdapter = onGrokBot
      ? grokBot.detectRemoteBrainAdapter({
          withBrain: effectiveWithBrain,
          brainBridge: opts.brainBridge,
          gbrainBin: opts.gbrainBin,
          gbrainRoot: opts.gbrainRoot,
          priorGrokBot,
          brainModes: allBrainModes,
          paths,
          env,
          dryRun: opts.dryRun,
        })
      : null;
    const remoteCaps = gbrain.remote?.capabilities ?? null;
    const migratedHostOnlyKeep = new Set();
    if (migratedFromGbrain && modes) {
      for (const name of Object.keys(priorState?.skills ?? {})) {
        const entry = modes[name];
        if ((entry?.remote_status === 'host-only' || entry?.remote_mcp?.supported === false) && fs.existsSync(path.join(paths.skills, name))) {
          migratedHostOnlyKeep.add(name);
        }
      }
      if (migratedHostOnlyKeep.size) {
        log('Migrated from local GBrain to remote: keeping ' + migratedHostOnlyKeep.size + ' already-installed host-only skill(s) on disk (' + [...migratedHostOnlyKeep].sort().join(', ') + ').');
      }
    }
    const effectiveExplicitSkills = new Set([...explicitSkills, ...migratedHostOnlyKeep]);
    const eligibilityOf = (s) => isSkillEligibleForProfile(s.name, modes?.[s.name], { profile, remoteCaps, includeHostOnly, explicitSkills: effectiveExplicitSkills });
    const eligible = (s) => eligibilityOf(s).eligible;
    const remoteSkipped = [];
    if (standalone && !pureGrokBotDryJson) {
      log(onGrokBotOnly
        ? catalog.filter((s) => !eligible(s)).length + ' brain-backed skills require --with-brain (remote GBrain launcher or --brain-bridge).'
        : catalog.filter((s) => !eligible(s)).length + ' brain-backed skills are available with gskills link-brain.');
    }
    const carriedSet = new Set(carriedExplicitSkills);
    const source = [];
    const persistedExplicitSkills = new Set();
    for (const s of catalog) {
      const inSelectedSet = chosen.names.includes(setOf(sets, s.name));
      const isExplicit = effectiveExplicitSkills.has(s.name);
      if (!inSelectedSet && !isExplicit) continue;
      const check = eligibilityOf(s);
      if (check.eligible) {
        source.push(s);
        if (isExplicit) persistedExplicitSkills.add(s.name);
      } else {
        const keepCarried = remote && carriedSet.has(s.name);
        if (keepCarried) persistedExplicitSkills.add(s.name);
        if (remote && (inSelectedSet || keepCarried)) {
          remoteSkipped.push({ name: s.name, reason: check.reason, ...(check.missing_ops?.length ? { missing_ops: check.missing_ops } : {}) });
        }
        if (reqExplicitSkills.has(s.name)) {
          log('Warning: requested skill "' + s.name + '" is not eligible under profile "' + profile + '" (' + (check.reason ?? 'ineligible') + ') and was not installed.');
        }
      }
    }
    if (remote) {
      const hostSkipped = remoteSkipped.filter((x) => x.reason === 'host_only').length;
      const grantSkipped = remoteSkipped.length - hostSkipped;
      log('Remote GBrain (' + gbrain.remote.transport + ', probe ' + gbrain.remote.probe + '): ' + hostSkipped + ' host-only skipped' + (grantSkipped ? ', ' + grantSkipped + ' grant-gated skipped' : '') + '.');
      if (gbrain.remote.probe === 'unverified') {
        log('Remote probe is unverified (offline staging). Verify online with: ' + gbrain.bin + ' whoami --json && gskills link-brain');
      }
    }
    let receiptSets = {};
    try { receiptSets = Object.fromEntries(Object.entries(readJson(paths.receipt, null)?.skills ?? {}).map(([n, r]) => [n, r.set ?? null])); } catch {}
    const moves = new Map();
    for (const s of catalog) {
      const rec = priorState?.skills?.[s.name];
      if (!eligible(s) || source.includes(s) || !rec || rec.kept || rec.composed_for || !fs.existsSync(path.join(paths.skills, s.name))) continue;
      const to = setOf(sets, s.name);
      const installedFrom = 'set' in rec ? rec.set : receiptSets[s.name] ?? null;
      if (isStandaloneProfile(priorState) && installedFrom === to && !rec.kept_after_move) continue;
      if (opts.removeSets.includes(to) || (installedFrom !== null && opts.removeSets.includes(installedFrom))) continue;
      const before = rec.kept_after_move;
      moves.set(s.name, { set: installedFrom, kept_after_move: { from: before ? before.from : installedFrom === to ? null : installedFrom, to, release: before?.to === to ? before.release : origin.tag ?? origin.commit ?? null }, announce: before?.to !== to });
    }
    const disabledSet = new Set(Array.isArray(priorState?.disabled_skills) ? priorState.disabled_skills : []);
    const isMigratePreview = opts.migrateCodex === 'preview' || (opts.migrateCodex === 'auto' && opts.dryRun && !opts.migrateConfirm);
    // Release copies a followed source set aside for Codex come back first, so
    // closure resolution and planning both read the restored skill folders; the
    // follow-replaced step sets them aside again.
    if (!opts.dryRun && !opts.migrateCodex) restoreReplaced(paths, env);
    const initialInstalling = catalog.filter((s) => (source.includes(s) || moves.has(s.name)) && !disabledSet.has(s.name));
    const preKept = [];
    if (opts.conflict !== 'take-upstream') {
      const takeUpSet = new Set(opts.takeUpstreamSkills ?? []);
      const preKeptByName = new Map();
      const candNames = new Set([...initialInstalling.map((s) => s.name), ...Object.keys(priorState?.skills ?? {})]);
      for (const name of candNames) {
        if (takeUpSet.has(name) || disabledSet.has(name)) continue;
        const onDisk = path.join(paths.skills, name);
        if (!fs.existsSync(path.join(onDisk, 'SKILL.md'))) continue;
        const rec = priorState?.skills?.[name];
        let isKept = Boolean(rec?.kept);
        if (!isKept && rec?.digest) {
          try {
            if (treeDigest(hashTree(onDisk)) !== rec.digest) isKept = true;
          } catch {}
        }
        if (isKept) preKeptByName.set(name, onDisk);
      }
      try {
        const pluginEdited = harnesses['claude-code'] ? pluginEdits(paths, priorState) : new Map();
        for (const [name, dir] of pluginEdited) {
          if (!takeUpSet.has(name) && !disabledSet.has(name)) preKeptByName.set(name, dir);
        }
        const hostEdited = hostPluginEdits(paths, priorState, PLUGIN_HOST_IDS, { takeUpstream: false });
        for (const [name, dir] of hostEdited) {
          if (!takeUpSet.has(name) && !disabledSet.has(name) && !preKeptByName.has(name)) preKeptByName.set(name, dir);
        }
      } catch {}
      for (const [name, dir] of preKeptByName) preKept.push({ name, dir });
    }
    const composeClosure = resolveSetClosure(catalog, initialInstalling, {
      sets,
      modes,
      standalone,
      profile,
      remoteCaps,
      includeHostOnly,
      explicitSkills: effectiveExplicitSkills,
      removeSets: opts.removeSets,
      disabledSkills: disabledSet,
      kept: preKept,
      dryRun: opts.dryRun,
      installedDir: paths.skills,
    });
    for (const w of composeClosure.warnings) {
      if (w.code === 'GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY') {
        log('Warning (' + w.code + '): ' + w.message + ' ' + w.fix);
      }
    }
    const installing = composeClosure.skills.filter((s) => !disabledSet.has(s.name));
    const notChosen = new Map(catalog.filter((s) => !installing.includes(s) && !disabledSet.has(s.name)).map((s) => [s.name, s]));
    if (disabledSet.size) log('Keeping disabled skills off: ' + [...disabledSet].sort().join(', ') + ' (re-enable with gskills skills on <name>).');

    if (opts.migrateCodex) {
      if (!harnesses.codex) {
        throw new GskillsError('GSKILLS_USAGE', '--migrate-codex requires the Codex harness.', {
          fix: 'install.mjs --harness codex --migrate-codex preview',
        });
      }
      if (isMigratePreview) {
        const previewPlan = planCodexMigration({
          paths,
          env,
          state: priorState,
          scopeSkills: installing,
          select: opts.migrateSelect ?? 'safe',
          baselineFile: opts.migrateBaseline,
          hermesTarget,
        });
        if (opts.json) {
          log(JSON.stringify({ codex_migration: previewPlan }));
        } else {
          const activeNames = Object.keys(harnesses);
          const applyParts = ['install.mjs'];
          if (!(priorState?.harnesses?.codex && !opts.harness) && activeNames.length > 0) {
            applyParts.push('--harness', activeNames.join(','));
          }
          if (opts.skipHarness.length) applyParts.push('--skip-harness', shellQuote(opts.skipHarness.join(',')));
          if (opts.hermesHome) applyParts.push('--hermes-home', shellQuote(opts.hermesHome));
          if (opts.geminiHome) applyParts.push('--gemini-home', shellQuote(opts.geminiHome));
          if (opts.piAgentDir) applyParts.push('--pi-agent-dir', shellQuote(opts.piAgentDir));
          if (opts.hermesProfile) applyParts.push('--hermes-profile', shellQuote(opts.hermesProfile));
          if (opts.openclawWorkspace) applyParts.push('--openclaw-workspace', shellQuote(opts.openclawWorkspace));
          if (opts.release) applyParts.push('--release', shellQuote(opts.release));
          if (opts.origin) applyParts.push('--origin', shellQuote(opts.origin));
          if (opts.expectCommit) applyParts.push('--expect-commit', shellQuote(opts.expectCommit));
          if (opts.expectManifest) applyParts.push('--expect-manifest', shellQuote(opts.expectManifest));
          if (opts.all) applyParts.push('--all');
          if (opts.sets.length) applyParts.push('--set', shellQuote(opts.sets.join(',')));
          if (opts.removeSets.length) applyParts.push('--remove-set', shellQuote(opts.removeSets.join(',')));
          if (opts.level !== null) applyParts.push('--level', shellQuote(String(opts.level)));
          if (opts.rule) applyParts.push('--rule', shellQuote(opts.rule));
          if (opts.standalone) applyParts.push('--standalone');
          if (opts.linkBrain) applyParts.push('--link-brain');
          if (opts.conflict === 'keep-mine') applyParts.push('--keep-mine');
          else if (opts.conflict === 'take-upstream') applyParts.push('--take-upstream');
          for (const sk of opts.takeUpstreamSkills) applyParts.push('--take-upstream-skill', shellQuote(sk));
          if (opts.mineMerge) applyParts.push('--mine-merge', shellQuote(opts.mineMerge));
          if (opts.noHooks) applyParts.push('--no-hooks');
          if (opts.resolverOnlyScope) applyParts.push(opts.resolverOnlyScope.all ? '--resolver-only' : '--resolver-only=' + opts.resolverOnlyScope.harnesses.join(','));
          if (opts.noResolverOnlyScope) applyParts.push(opts.noResolverOnlyScope.all ? '--no-resolver-only' : '--no-resolver-only=' + opts.noResolverOnlyScope.harnesses.join(','));
          if (opts.approveHooks) applyParts.push('--approve-hooks');
          if (opts.noSchedule) applyParts.push('--no-schedule');
          if (opts.noAutoUpdate) applyParts.push('--no-auto-update');
          if (opts.forceSchedule) applyParts.push('--force-schedule');
          if (opts.syncChannel) applyParts.push('--sync-channel', shellQuote(opts.syncChannel));
          if (opts.scheduleEvery !== null) applyParts.push('--schedule-every', shellQuote(String(opts.scheduleEvery)));
          if (opts.noHostHistory) applyParts.push('--no-host-history');
          if (opts.configPlan) applyParts.push('--config-plan');
          applyParts.push('--migrate-codex', 'apply', '--migrate-confirm', previewPlan.plan_token);
          if (opts.migrateSelect) applyParts.push('--migrate-select', shellQuote(opts.migrateSelect));
          if (opts.migrateBaseline) applyParts.push('--migrate-baseline', shellQuote(opts.migrateBaseline));
          applyParts.push('--yes');
          for (const line of formatCodexMigrationPreview(previewPlan, { applyCommand: applyParts.join(' ') })) log(line);
        }
        return 0;
      }
      if (!opts.migrateConfirm) {
        throw new GskillsError('GSKILLS_USAGE', '--migrate-codex apply requires --migrate-confirm <plan_token> from a preview run.', {
          fix: 'Run install.mjs --harness codex --migrate-codex preview first, then apply with --migrate-confirm <token>.',
        });
      }
    }

    const executeInstallSteps = async (migrationMeta = null) => {
    if (!opts.dryRun && opts.migrateCodex) restoreReplaced(paths, env);
    const existing = existingSkills(paths, { ownPlugin: claude.PLUGIN_ID, hermesHome: hermesTarget?.home ?? null, hermesConfigFile: hermesTarget?.configFile ?? null, env });
    const ocAgents = onOpenclaw && openclawMode === 'gbrain' ? openclaw.hostSkills(env, ocState, { ours: paths.skills, extraDirs: openclaw.readExtraDirs(env, 'openclaw config get skills.load.extraDirs --json   (run as the gateway\'s user to see why), then run the installer again') }) : [];
    for (const a of ocAgents) for (const [name, source] of a.has) {
      if (!existing.has(name)) existing.set(name, []);
      existing.get(name).push({ harness: 'openclaw', where: a.label + ' (' + source + ')', agent: a.id, ...(a.copies.has(name) ? { dir: a.copies.get(name) } : {}) });
    }
    let installMineSave = null;
    if (!opts.dryRun && onOpenclaw && opts.noHostHistory) {
      setHostCapture(paths, env, false, { expectedSetup: priorState?.harnesses?.openclaw ?? null });
    }
    let stage1SaveDetail = null;
    if (!opts.dryRun && !onOpenclaw) {
      ctx.savedFirst = saveFirst(paths, env, priorState, log, { onSaveDetail: (d) => { stage1SaveDetail = d; } });
    } else if (!opts.dryRun && onOpenclaw && priorState?.harnesses?.openclaw) {
      ctx.savedFirst = saveFirst(paths, env, priorState, log, {
        onMineSave: (m) => { installMineSave = m; },
        includeScheduleHint: setChange && !opts.quiet,
        onSaveDetail: (d) => { stage1SaveDetail = d; },
      });
    }
    const mineNow = mineSkills(paths, env, priorState);
    const waiting = opts.dryRun && mine.autosaveOn(paths) ? [...mineNow.values()].filter((s) => s.state === 'unsaved').map((s) => s.name) : [];
    if (waiting.length) log('Not saved yet: ' + waiting.join(', ') + '. A real run saves ' + (waiting.length > 1 ? 'them' : 'it') + ' to your history first, which this dry run doesn\'t, so a real run may keep a saved version of yours without asking where this dry run says it would ask.');
    const ownSavedAll = [...mineNow.values()].filter((s) => s.kind === 'own' && (s.state === 'saved' || s.state === 'local') && !installing.some((x) => x.name === s.name) && fs.existsSync(path.join(paths.skills, s.name))).map((s) => s.name);
    const ownSaved = ownSavedAll.filter((n) => !hasSkill(existing, n, 'claude-code'));
    const skillsDone = opts.resume && (readJournalTrusted(paths)?.steps ?? []).includes('skills');
    let edited = new Map();
    try {
      if (!skillsDone) {
        if (harnesses['claude-code']) edited = pluginEdits(paths, priorState);
        const hostEdits = hostPluginEdits(paths, priorState, PLUGIN_HOST_IDS, { takeUpstream: opts.conflict === 'take-upstream' });
        for (const [name, dir] of hostEdits) {
          if (edited.has(name) && treeDigest(hashTree(edited.get(name))) !== treeDigest(hashTree(dir))) {
            throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'You edited "' + name + '" differently in Claude Code\'s plugin copy and another plugin host\'s copy. gskills cannot tell which edit to keep, so nothing was changed.', {
              fix: 'Copy the version you want into ' + path.join(paths.skills, name) + ', then run the same command again.',
              context: { skill: name },
            });
          }
          if (!edited.has(name)) edited.set(name, dir);
        }
      } else if (!opts.dryRun) stopOnPluginEdit(paths, priorState, readJournalTrusted(paths));
    } catch (e) {
      if (e.code === 'GSKILLS_PLUGIN_EDIT_CONFLICT' && ctx.savedFirst?.length) { e.message = e.message.replace(/so nothing was changed\.$/, 'so no installed skill was changed.'); Object.assign(e, savedFirstStop(ctx)); }
      throw e;
    }
    const plan = planSkills(paths, priorState, installing, existing, notChosen, Object.keys(harnesses), edited);
    const yours = [...plan.keep, ...plan.conflict].filter((s) => !s.drop);
    const preservedGrokBotForTarget = onGrokBot && grokBotTarget?.abs
      ? grokBot.findPreservedGrokBotForDir(priorState?.preserved_grok_bot, grokBotTarget.abs, grokBotTarget.real)
      : null;
    let grokBotSyncPrior = priorGrokBot ?? preservedGrokBotForTarget;
    if (priorGrokBot && preservedGrokBotForTarget) {
      const priorCanon = priorGrokBot.workflows_dir_real
        ? path.resolve(priorGrokBot.workflows_dir_real)
        : (priorGrokBot.workflows_dir ? real(priorGrokBot.workflows_dir) : null);
      const targetCanon = grokBotTarget?.real ? path.resolve(grokBotTarget.real) : null;
      if (priorCanon && targetCanon && priorCanon === targetCanon) {
        grokBotSyncPrior = {
          ...priorGrokBot,
          installed: { ...(preservedGrokBotForTarget.installed ?? {}), ...(priorGrokBot.installed ?? {}) },
        };
      } else {
        grokBotSyncPrior = preservedGrokBotForTarget;
      }
    }
    const grokBotEdits = onGrokBot ? grokBot.findGrokBotLocalEdits(grokBotSyncPrior) : new Set();
    const notYours = opts.resume ? [] : opts.takeUpstreamSkills.filter((n) => !yours.some((s) => s.name === n) && !grokBotEdits.has(n));
    if (notYours.length) throw new GskillsError('GSKILLS_USAGE', '--take-upstream-skill names ' + notYours.join(', ') + ', which this install would not keep as an edited skill of yours. No installed skill was changed.', { ...savedFirstStop(ctx), fix: 'Name only skills you edited (gskills mine status lists them), or leave --take-upstream-skill out' });
    for (const s of yours.filter((x) => opts.takeUpstreamSkills.includes(x.name))) {
      for (const list of [plan.keep, plan.conflict]) if (list.includes(s)) list.splice(list.indexOf(s), 1);
      plan.update.push(s);
      log('Replacing your edits to "' + s.name + '" with the new release (--take-upstream-skill)' + (mineNow.get(s.name)?.state === 'saved' ? '; your version stays in your history (gskills mine log ' + s.name + ').' : '.'));
    }
    const settled = opts.resume ? mine.settleMerges(paths, env, readJournalTrusted(paths)?.mine?.merges ?? []) : [];
    const mergedBefore = new Map(settled.map((m) => [m.skill, m]).reverse());
    for (const s of plan.conflict.filter((x) => mergedBefore.has(x.name))) { plan.conflict.splice(plan.conflict.indexOf(s), 1); plan.keep.push(s); }
    const merging = opts.conflict === 'take-upstream' ? [] : plan.conflict.filter((x) => !x.drop && mineNow.get(x.name)?.state === 'saved');
    for (const s of merging) { plan.conflict.splice(plan.conflict.indexOf(s), 1); plan.keep.push(s); }
    const cfg = planConfig(paths, priorState, srcDir);
    const joint = { keep: [...plan.keep, ...cfg.keep], update: [...plan.update, ...cfg.update], conflict: [...plan.conflict, ...cfg.conflict] };
    await resolveConflicts(ctx, joint);
    const releaseLabel = origin.tag ?? (origin.commit ? 'commit ' + origin.commit.slice(0, 12) : manifest.version);
    let prepared = [];
    const toPrepare = merging.map((s) => ({ name: s.name, dir: s.dir, digest: s.digest }));
    try { if (merging.length) prepared = mine.prepareMerges(paths, env, priorState, toPrepare, { release: releaseLabel, dryRun: true }); } catch (e) {
      log('gskills could not prepare the merge of the new release into your edited skills (' + (e.code ?? 'error') + '): ' + e.message + ' Your versions are kept.');
    }
    const clean = prepared.filter((p) => p.state === 'clean');
    const mineMerge = effectiveStage1?.mineMergeMode ?? opts.mineMerge ?? priorState?.mine_merge ?? 'ask';
    const allowLayer2 = effectiveStage1 ? effectiveStage1.allowLayer2 === true : env.GSKILLS_SAFETY_AUDIT_MODE !== 'deterministic';
    const deferredLayer2 = [];
    let mergeNow = false;
    if (clean.length && opts.conflict !== 'keep-mine' && !opts.dryRun) {
      if (mineMerge === 'auto') mergeNow = true;
      else if (!opts.yes && isTTY()) mergeNow = !/^n/i.test((await ask('The new release also changes ' + clean.map((p) => '"' + p.skill + '"').join(', ') + ', which you edited, and its changes merge cleanly with yours. Merge ' + (clean.length > 1 ? 'them' : 'it') + ' now? [Y/n] ')).trim());
    }
    const toMerge = new Map(mergeNow ? clean.map((p) => [p.skill, p]) : []);
    for (const s of merging) {
      const p = prepared.find((x) => x.skill === s.name);
      if (toMerge.has(s.name)) { log('Merging the new release into your edited skill "' + s.name + '": your edits stay, and gskills mine log ' + s.name + ' shows the merge.'); continue; }
      log('Keeping your saved version of "' + s.name + '": the new release changes it too' + (opts.dryRun ? '' : ' (the difference is in ' + writeDiff(paths, s) + ')') + '. gskills mine diff ' + s.name + ' shows your own changes.');
      if (p?.state === 'clean') log('  Its changes merge cleanly with yours. ' + (opts.dryRun ? (mineMerge === 'auto' && opts.conflict !== 'keep-mine' ? 'A real run merges them (--mine-merge auto).' : 'A real run asks in a terminal; with --yes, --keep-mine or no terminal they wait.') : 'They wait: gskills mine merge ' + s.name + ' applies them, and gskills mine merge ' + s.name + ' --decline keeps yours as it is.'));
      else if (p?.state === 'safety-blocked') log('  Its merged diff was blocked by the safety-diff check (' + (p.safety?.summary ?? 'safety regression detected') + '), so your version stays. gskills mine merge ' + s.name + ' --decline drops it, or have a person inspect the diff and run gskills mine merge ' + s.name + ' --allow-safety-change in a terminal outside an agent harness.');
      else if (p?.state === 'clash') log('  Its changes clash with yours in ' + p.clashes.join(', ') + '. upstream-skill-sync merges them from the version your edit started from (GSKILLS_MINE_MERGE_CONFLICT).');
      else if (p?.state === 'refused') log('  The merged skill would not be kept (' + [...p.problems, ...p.findings.map((f) => (f.file ?? 'a file name') + ' (' + f.kind + ')')].join('; ') + '), so yours stays.');
      else if (p) log('  gskills does not know which of its versions your edit started from, so it cannot merge the new one (GSKILLS_MINE_BASE_UNKNOWN).');
    }
    for (const k of Object.keys(joint)) { plan[k] = joint[k].filter((s) => !s.config && !s.drop); cfg[k] = joint[k].filter((s) => s.config); }
    const keptFromSets = joint.keep.filter((s) => s.drop).map((s) => s.name);
    plan.orphan.push(...keptFromSets);
    plan.remove.push(...joint.update.filter((s) => s.drop).map((s) => s.name));
    const keptOnDisk = [...plan.keep.map((s) => s.name), ...plan.orphan].map((name) => ({ name, dir: edited.get(name) ?? path.join(paths.skills, name) }));
    const allComposeWarnings = [
      ...composeClosure.warnings,
      ...checkBlockedClosureWarnings(installing, { existing, harnesses, skipped: plan.skipped, removed: plan.remove, kept: keptOnDisk, dryRun: opts.dryRun }),
    ];
    const activePluginHarnesses = Object.keys(harnesses).filter((h) => {
      if (!getHarness(h)?.pluginHost) return false;
      if (h === 'claude-code' && claudeResolverOnly) return false;
      if (h === 'muse' && museResolverOnly) return false;
      return true;
    });
    if (!onOpenclaw && !claudeResolverOnly) for (const id of claude.namespaceClashes(paths)) log('Warning: Claude Code also has a plugin named "' + claude.PLUGIN + '" from another source (' + id + '); its skill ids would clash with gskills\'. Disable it with: claude plugin disable ' + id);
    for (const s of plan.skipped) log('Skipping "' + s.name + '": ' + s.reason + ' (' + s.where.join(', ') + ').' + (plan.setAside.includes(s.name) ? ' gskills\' earlier copy moves to ' + path.join(paths.gskills, 'set-aside', s.name) + ', so it is not loaded twice.' : ''));
    for (const s of installing) {
      if (plan.skipped.some((k) => k.name === s.name)) continue;
      const where = (h) => existing.get(s.name).filter((e) => e.harness === h).map((e) => e.where).join(', ');
      for (const ph of activePluginHarnesses) {
        if (hasSkill(existing, s.name, ph)) log('Leaving "' + s.name + '" out of ' + harnessLabel(ph) + ', which already has one (' + where(ph) + '); the other harnesses get gskills\' copy.');
      }
      if (harnesses.codex && hasSkill(existing, s.name, 'codex')) log('Codex already has "' + s.name + '" (' + where('codex') + ') and also loads gskills\' copy, which the other harness needs; remove one if Codex lists it twice.');
    }

    const clashDiffs = path.join(paths.gskills, 'diffs');
    if (onOpenclaw) refuseLinkedDiffs(clashDiffs);
    const hostCopies = onOpenclaw ? plan.skipped.flatMap((s) => {
      const hit = existing.get(s.name)?.find((e) => e.harness === 'openclaw');
      const src = installing.find((x) => x.name === s.name);
      return hit && src ? [{ name: s.name, agent: hit.agent, host: hit.dir, dir: src.dir }] : [];
    }) : [];
    const ocSummary = [];
    if (onOpenclaw) {
      const adds = [...plan.add, ...plan.update, ...plan.same, ...plan.keep].map((s) => s.name);
      const bySet = new Map();
      for (const n of adds) bySet.set(setOf(sets, n), (bySet.get(setOf(sets, n)) ?? 0) + 1);
      for (const s of chosen.names) if (!bySet.has(s)) bySet.set(s, 0);
      ocSummary.push('Skills this host does not have yet, by set: ' + [...bySet].map(([s, n]) => s + ' ' + n).join(', ') + (plan.skipped.length ? '; left out because the host already has them: ' + plan.skipped.length + (hostCopies.length ? ' (differences in ' + clashDiffs + ')' : '') : '') + '.');
      const gains = ocAgents.map((a) => ({ a, n: adds.filter((x) => !a.has.has(x) && (!a.allowlist || a.allowlist.includes(x))).length }));
      const gaining = gains.filter((g) => g.n > 0);
      ocSummary.push(openclaw.EXTRA_DIRS + ' applies to every agent. ' + (gaining.length ? 'Agents that gain skills they did not have: ' + gaining.map((g) => g.a.label.replace(/^agent /, '') + ' (' + g.n + ')').join(', ') + '.' : 'No agent gains a skill it did not have.') + gains.filter((g) => g.n === 0 && g.a.allowlist).map((g) => ' ' + g.a.label.replace(/^./, (c) => c.toUpperCase()) + ' gains none: its skill allowlist names none of them.').join(''));
    }
    const bases = new Map(plan.keep.map((s) => [s.name, mine.baseOf(paths, priorState, s.name)]));
    for (const [name, m] of mergedBefore) if (bases.has(name)) bases.set(name, { base_digest: m.digest });
    const merged = new Map();
    let planned = null;
    let guardOut = null;
    const stage1Policy = effectiveStage1 ? {
      allow_layer2: effectiveStage1.allowLayer2 === true,
      persist_mine_merge: effectiveStage1.persistMineMerge === true,
      use_generations: effectiveStage1.useGenerations !== false,
      runtime_frozen: Boolean(effectiveStage1.runtimeFrozen),
      no_openclaw_index: Boolean(effectiveStage1.noOpenclawIndex),
    } : null;
    let grokBotPlan = null;
    if (onGrokBot) {
      const plannedPathsSkills = new Set([
        ...plan.add.map((s) => s.name),
        ...plan.update.map((s) => s.name),
        ...plan.same.map((s) => s.name),
        ...plan.keep.map((s) => s.name),
        ...plan.orphan,
      ]);
      const resumeIntents = opts.resume ? (readJournalTrusted(paths)?.folder_host_intents ?? null) : null;
      grokBotPlan = grokBot.planGrokBotSync({
        catalog,
        brainModes: allBrainModes,
        sets,
        setOfFn: setOf,
        selectedSets: grokBotSelectedSets,
        disabledSet,
        extraReserved: grokBotExtraReserved,
        withBrain: effectiveWithBrain,
        adapter: grokBotAdapter,
        workflowsDir: grokBotTarget.abs,
        workflowsDirReal: grokBotTarget.real,
        priorGrokBot: grokBotSyncPrior,
        priorIntents: resumeIntents,
        paths,
        srcDir,
        dryRun: opts.dryRun,
        installedInPathsSkills: plannedPathsSkills,
        takeUpstreamSkills: new Set(opts.takeUpstreamSkills),
        conflict: opts.conflict,
        env,
      });
      const gbRenderErrors = grokBotPlan.rows.filter((r) => r.action === 'error');
      if (gbRenderErrors.length) {
        throw new GskillsError(
          'GSKILLS_GROK_BOT_RENDER_FAILED',
          'Grok Bot rendering failed for ' + gbRenderErrors.length + ' skill(s): ' + gbRenderErrors.slice(0, 5).map((r) => r.slug + ' (' + r.detail + ')').join('; ') + '.',
          { side: 'none', fix: 'Fix the failing skill source or backing script reference, then run gskills sync.', context: { failed_skills: gbRenderErrors.map((r) => ({ slug: r.slug, detail: r.detail })) } },
        );
      }
      if (pureGrokBotDryJson) {
        rawLog(JSON.stringify(grokBot.toGrokBotDryRunJson(grokBotPlan)));
        return 0;
      }
      if (opts.dryRun && grokBotPlan) {
        if (opts.json) log(JSON.stringify(grokBot.toGrokBotDryRunJson(grokBotPlan)));
        else for (const line of grokBot.formatGrokBotDryRunText(grokBotPlan)) log(line);
      }
    }
    const codexMigrationJournal = migrationMeta?.migrationRecord
      ? {
          id: migrationMeta.migrationId,
          backup_dir: migrationMeta.backupDir,
          manifest_path: path.join(migrationMeta.backupDir, 'manifest.json'),
          adopted: migrationMeta.adopted,
        }
      : null;
    if (!opts.quiet && (claudeResolverOnly || museResolverOnly || hermesResolverOnly || opts.resolverOnlyScope || opts.noResolverOnlyScope)) {
      const modeLines = [];
      if (onClaude) modeLines.push('claude-code: ' + (claudeResolverOnly ? 'resolver-only (catalog ' + claude.USER_CATALOG + ', settings ' + paths.claudeSettings + ', plugin detached)' : 'plugin (' + claude.PLUGIN_ID + ')'));
      if (onMuse) modeLines.push('muse: ' + (museResolverOnly ? 'resolver-only (catalog ' + muse.CATALOG + ', settings ' + paths.museSettings + ', plugin detached)' : 'plugin (' + muse.PLUGIN + ')'));
      if (onHermes) modeLines.push('hermes: ' + (hermesResolverOnly ? 'resolver-only' : hermesNoHooks ? 'discovery-only' : 'external_dirs'));
      if (modeLines.length) log('Planned harness modes: ' + modeLines.join('; ') + '.');
    }
    const journal = Journal.open(paths, {
      argv,
      fromInstalled,
      dryRun: opts.dryRun,
      resume: opts.resume,
      source: fetched ?? { kind: setChange ? 'installed-copy' : 'checkout', path: srcDir },
      openclaw: onOpenclaw ? openclaw.setupRecord(env, ocState) : null,
      roots: {
        ...frozenRoots(paths),
        ...configRoots(paths),
        ...(onGemini ? { geminiHome: real(paths.geminiHome) } : {}),
        ...(onPi ? { piAgentDir: real(paths.piAgentDir) } : {}),
      },
      selectedHarnesses: Object.keys(harnesses),
      syncId: effectiveStage1?.syncId ?? null,
      stage1Policy,
      codexMigration: codexMigrationJournal,
      installProfile: profile,
      standaloneExplicit: Boolean(standalone && (opts.standalone || priorState?.standalone_explicit)),
      log,
    });
    const bun = gbrain.bun?.path ?? resolveBunRuntime(paths, env).selected?.path ?? which('bun', env) ?? (process.versions.bun ? process.execPath : 'bun');
    const dry = opts.dryRun;
    if (!journal.data.detach_hosts) {
      journal.data.detach_hosts = Object.fromEntries(PLUGIN_HOST_IDS.filter((h) => !harnesses[h] && priorState?.harnesses?.[h]).map((h) => [h, priorState.harnesses[h]]));
      if (!dry) journal.save();
    }
    const notePending = (names) => {
      const seen = new Set((journal.data.mine?.pending ?? []).map((p) => p.skill));
      const fresh = names.filter((n) => !seen.has(n));
      if (!fresh.length) return;
      (journal.data.mine ??= { merges: [] }).pending = [...(journal.data.mine.pending ?? []), ...mine.pendingNow(paths, env, fresh)];
      journal.save();
    };
    if (!dry && opts.resume && journal.data.mine) { journal.data.mine.merges = settled; journal.save(); }
    if (!dry && toPrepare.length) {
      notePending(toPrepare.map((s) => s.name));
      try {
        const savedPrepared = mine.prepareMerges(paths, env, priorState, toPrepare, { release: releaseLabel });
        for (const p of savedPrepared) {
          if (p.state !== 'safety-blocked') continue;
          try {
            const rules = p.safety?.rules?.length ? 'rules ' + p.safety.rules.join(',') : 'safety findings';
            appendRecord(optMemoryPath(paths), buildEventRecord({
              source: 'gskills-mine',
              skill: p.skill,
              rootCause: 'upstream release ' + releaseLabel + ' merge held by safety-diff check',
              edit: 'release:' + releaseLabel,
              rationale: 'evaluate upstream release merge during upgrade',
              predictedOutcome: 'preserve safety guards across upstream upgrade',
              observedOutcome: 'safety-diff v1: UNSAFE; mode deterministic; decided by layer1; ' + rules + '; action held',
              model: 'user',
              benchmark: 'e5v2-safety-diff/v1',
              baseCommit: null,
              outcomeStatus: 'rejected_safety',
            }));
          } catch (memErr) {
            log('Warning: could not write opt-memory.jsonl for ' + p.skill + ': ' + (memErr?.message ?? String(memErr)));
          }
        }
      } catch (e) {
        toMerge.clear();
        log('gskills could not keep the merge of the new release into your edited skills waiting (' + (e.code ?? 'error') + '): ' + e.message + ' Your versions are kept.');
      }
    }
    const say = (s) => log((dry ? '  would ' : '') + s);
    const useGenerations = Boolean(effectiveStage1?.useGenerations || activeAppGeneration(paths));
    const runtimeFrozen = Boolean(effectiveStage1?.runtimeFrozen);
    const effectiveRuntimeDigest = runtimeFrozen
      ? (readJson(paths.receipt, null)?.installer?.runtime_digest ?? derived.runtime_digest)
      : derived.runtime_digest;
    let appliedGenId = null;
    let openclawIndexSkipped = false;
    let geminiInstallResult = null;
    let piInstallResult = null;
    try {
      await journal.step('runtime', async () => {
        if (!fromInstalled) {
          if (useGenerations) {
            journal.touch(paths.app, { allowSymlink: true });
            say('swap the gskills runtime generation at ' + paths.app);
            if (!dry) {
              const swapped = copyRuntimeGeneration({
                srcDir,
                paths,
                env,
                journal,
                effectiveRuntimeDigest,
                payloadDigest: sourceManifest.payload_digest ?? derived.payload_digest,
                runtimeFrozen,
              });
              appliedGenId = swapped.genId;
            }
          } else {
            journal.touch(paths.app);
            say('copy the gskills runtime to ' + paths.app);
            if (!dry) copyRuntime(srcDir, paths.app);
          }
        }
        const wrapper = path.join(paths.bunBin, 'gskills');
        if (!ownsCommand(paths, wrapper)) { log('Leaving the gskills command at ' + wrapper + ' alone: ' + (paths.bunInstallIgnored ? 'BUN_INSTALL is not a full path. Run gskills as: ' : 'it runs another gskills home. Run this one\'s as: ') + ownCommand(paths, bun)); return; }
        journal.touch(wrapper);
        say('write the gskills command to ' + wrapper);
        if (!dry) writeFileAtomic(wrapper, gskillsWrapperScript(paths, bun), 0o755);
      });

      const state = priorState ? structuredClone(priorState) : { schema_version: 1, skills: {} };
      await journal.step('skills', async () => {
        if (!dry) journal.data.plugin_edits = Object.fromEntries(changedPluginCopies(paths, priorState).map((c) => [c.loaded, c.now]));
        journal.touch(paths.skills);
        journal.touch(paths.state);
        journal.touch(paths.lib);
        journal.touch(paths.config);
        if (plan.setAside.length) journal.touch(path.join(paths.gskills, 'set-aside'));
        if (hostCopies.length) { journal.touch(clashDiffs); say('write the difference between each skill the host already has and gskills\' copy to ' + clashDiffs + ' (' + hostCopies.length + ')'); }
        say('copy ' + (plan.add.length + plan.update.length) + ' skills into ' + paths.skills + ' (new: ' + plan.add.length + ', updated: ' + plan.update.length + ', kept with your edits: ' + plan.keep.length + ', unchanged: ' + plan.same.length + ', removed upstream: ' + plan.remove.length + ')');
        say('copy the shared helpers skills import to ' + paths.lib + ' and their settings to ' + paths.config + (cfg.keep.length ? ' (kept with your edits: ' + cfg.keep.map((s) => s.name).join(', ') + ')' : ''));
        if (toMerge.size) say('merge the new release into ' + [...toMerge.keys()].join(', ') + ' and save each merge to your history in ' + paths.mine);
        if (dry) return;
        if (toMerge.size) {
          let safetyAudit = null;
          let safetyCfg = null;
          try {
            safetyCfg = resolveSafetyAuditConfig({}, env);
          } catch (e) {
            log('Safety-diff Layer 2 configuration is invalid (' + (e.message ?? e) + '); keeping your saved version.');
            toMerge.clear();
          }
          if (toMerge.size && safetyCfg?.enabledLayer2) {
            if (!allowLayer2) {
              for (const name of toMerge.keys()) deferredLayer2.push(name);
              log('Deferring merge of ' + deferredLayer2.join(', ') + ': Layer-2 safety-diff model is configured, and deterministic Stage 1 makes zero LLM calls.');
              toMerge.clear();
            } else {
              try {
                safetyAudit = await mine.preAuditMerges(paths, env, [...toMerge.keys()], { safetyCfg, signal: AbortSignal.timeout(30_000) });
              } catch (e) {
                log('Safety-diff Layer 2 pre-audit could not run (' + (e.message ?? e) + '); keeping your saved version.');
                toMerge.clear();
              }
            }
          }
          if (toMerge.size) {
            const r = mine.applyMerges(paths, env, [...toMerge.keys()], { rebuilt: harnesses['claude-code'] ? ['claude-code'] : [], safetyAudit, onIntent: (a) => { (journal.data.mine ??= { merges: [] }).merges.push(a); journal.save(); }, onApplied: ({ files: _files, ...a }) => { const list = journal.data.mine.merges; const i = list.findLastIndex((m) => m.skill === a.skill && !m.commit); if (i < 0) list.push(a); else list[i] = a; journal.save(); } });
            for (const a of r.applied) { merged.set(a.skill, a); bases.set(a.skill, { base_digest: a.digest }); }
            for (const c of [...r.clashes, ...r.refused]) log('Keeping your saved version of "' + c.skill + '": ' + (c.summary ? 'blocked by safety-diff check (' + c.summary + ', ' + c.code + ')' : 'its merge did not come out clean when applied (' + c.code + ')') + '.');
          }
        }
        for (const [name, m] of mergedBefore) {
          if (merged.has(name) || !m.commit) continue;
          try { const files = mine.mergedFiles(paths, env, m.commit, name); if (files) merged.set(name, { ...m, files }); } catch {}
        }
        const replaced = [...plan.add, ...plan.update].map((s) => s.name).concat(plan.remove, plan.setAside).filter((n) => mineNow.get(n)?.pending_merge);
        if (replaced.length) notePending(replaced);
        if (replaced.length) { try { mine.clearPending(paths, env, replaced); } catch (e) { log('Could not clear the update that waited for ' + replaced.join(', ') + ' (' + (e.code ?? 'error') + '); gskills mine merge ' + replaced[0] + ' --decline clears it.'); } }
        copyLib(srcDir, paths.lib);
        journal.keep(paths.config);
        applyConfig(paths, cfg);
        fs.mkdirSync(paths.skills, { recursive: true });
        for (const s of [...plan.add, ...plan.update]) {
          const dest = path.join(paths.skills, s.name);
          journal.discard(dest);
          fs.cpSync(s.dir, dest, { recursive: true, dereference: true, filter: repoSkillCopyFilter(s.dir) });
        }
        for (const name of plan.remove) journal.discard(path.join(paths.skills, name));
        const ownBuilt = [...edited.keys()].filter((n) => !priorState?.skills?.[n]);
        for (const name of [...plan.same, ...plan.keep].map((s) => s.name).concat(plan.orphan, plan.setAside, ownBuilt)) {
          if (!edited.has(name)) continue;
          const dest = path.join(paths.skills, name);
          const from = edited.get(name);
          const digestOf = (p) => (isFolder(p) ? treeDigest(hashTree(p)) : sha256(fs.readFileSync(p)));
          const same = (rel) => { try { return digestOf(path.join(dest, rel)) === digestOf(path.join(from, rel)); } catch { return false; } };
          const links = isFolder(dest) ? fs.readdirSync(dest, { recursive: true }).filter((rel) => fs.lstatSync(path.join(dest, rel)).isSymbolicLink() && same(rel)).map((rel) => [rel, fs.readlinkSync(path.join(dest, rel))]) : [];
          journal.discard(dest);
          fs.cpSync(from, dest, { recursive: true, verbatimSymlinks: true });
          for (const [rel, target] of links) {
            fs.rmSync(path.join(dest, rel), { recursive: true, force: true });
            fs.symlinkSync(target, path.join(dest, rel));
          }
        }
        for (const [name, a] of merged) {
          const dest = path.join(paths.skills, name);
          const w = mine.writeCopy(paths.gskills, dest, a.files, a.record_before?.copies?.codex);
          if (w === true) { try { mine.noteCopies(paths, env, name, { codex: a.fingerprint }); } catch {} }
          else if (w?.changed) log('Kept the edit made to ' + dest + ' while the install ran, instead of writing the merge of "' + name + '" over it; the merge is in your history (gskills mine log ' + name + '), and the next save keeps your edit.');
          else {
            log('Could not write the merge of "' + name + '" into ' + dest + ' (gskills does not write through a linked folder); it is saved in your history (gskills mine log ' + name + '), and your installed copy is as it was.');
          }
          fs.rmSync(path.join(paths.diffs, name + '.patch'), { force: true });
        }
        for (const name of priorState?.harnesses?.openclaw?.diffs ?? []) fs.rmSync(path.join(clashDiffs, path.basename(name)), { force: true });
        const diffs = [];
        for (const s of hostCopies) {
          const host = s.host ?? openclaw.hostSkillDir(env, s.name, s.agent);
          if (host && fs.existsSync(host)) diffs.push(path.basename(writeDiff({ diffs: clashDiffs }, { name: s.name, dest: host, dir: s.dir }, 0o600)));
        }
        for (const name of plan.setAside) {
          const dest = path.join(paths.gskills, 'set-aside', name);
          journal.keep(path.join(paths.skills, name));
          journal.discard(dest);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(path.join(paths.skills, name), dest);
        }
        const conventions = localGbrain && gbrain.bin && gbrainConventions(gbrain.bin);
        for (const name of SHARED) fs.rmSync(path.join(paths.skills, name), { recursive: true, force: true });
        if (conventions) fs.cpSync(conventions, path.join(paths.skills, 'conventions'), { recursive: true, dereference: true });
        for (const name of SHARED) if (fs.existsSync(path.join(srcDir, 'skills', name))) fs.cpSync(path.join(srcDir, 'skills', name), path.join(paths.skills, name), { recursive: true, dereference: true, filter: notJunk });
        if (!conventions) {
          const dead = new Set();
          for (const e of fs.readdirSync(paths.skills, { withFileTypes: true })) {
            if (!e.isDirectory() || SHARED.includes(e.name)) continue;
            let files = [];
            try { files = fs.readdirSync(path.join(paths.skills, e.name)).filter((f) => f.endsWith('.md')); } catch {}
            for (const f of files) {
              let text = '';
              try { text = fs.readFileSync(path.join(paths.skills, e.name, f), 'utf8'); } catch {}
              for (const m of text.matchAll(/\]\(\.\.\/(conventions\/[^)#\s]+)/g)) if (!fs.existsSync(path.join(paths.skills, m[1]))) dead.add(m[1]);
            }
          }
          if (dead.size) log('Warning: GBrain\'s conventions folder was not found next to ' + (gbrain.bin ?? 'gbrain') + ' (a single-file gbrain build has none), so links from skills to ' + [...dead].sort().join(', ') + ' will not open. The conventions files gskills carries are in place.');
        }
        const skills = {};
        for (const s of [...plan.add, ...plan.update, ...plan.same, ...plan.keep]) {
          const move = moves.get(s.name);
          skills[s.name] = { ...recordFor(skillMeta(path.join(paths.skills, s.name)), s.digest), set: move ? move.set : setOf(sets, s.name), ...(move ? { kept_after_move: move.kept_after_move } : {}), ...(composeClosure.composedFor[s.name] ? { composed_for: composeClosure.composedFor[s.name] } : {}), ...(bases.has(s.name) ? { base: bases.get(s.name).base_digest ?? null } : {}) };
        }
        for (const name of plan.orphan) {
          const { kept_after_move: _moved, ...prior } = state.skills[name];
          skills[name] = { ...prior, ...recordFor(skillMeta(path.join(paths.skills, name)), state.skills[name].digest), ...(keptFromSets.includes(name) ? { kept: true } : {}) };
        }
        for (const [name, rec] of Object.entries(skills)) {
          delete rec.left_out;
          const leftOut = activePluginHarnesses.filter((h) => hasSkill(existing, name, h));
          if (leftOut.length) rec.left_out = leftOut;
        }
        const museSettings = path.join(paths.museConfig, 'settings.json');
        const prevCreated = priorState?.created_host_files ?? {};
        const createdHostFiles = {
          ...prevCreated,
          ...(harnesses['claude-code'] && prevCreated.claudeSettings === undefined && !fs.lstatSync(paths.claudeSettings, { throwIfNoEntry: false }) ? { claudeSettings: paths.claudeSettings } : {}),
          ...(harnesses.codex && prevCreated.codexHooks === undefined && !fs.lstatSync(paths.codexHooks, { throwIfNoEntry: false }) ? { codexHooks: paths.codexHooks } : {}),
          ...(harnesses.muse && prevCreated.museSettings === undefined && !fs.lstatSync(museSettings, { throwIfNoEntry: false }) ? { museSettings } : {}),
          ...(harnesses.grok && prevCreated.grokConfig === undefined && !fs.lstatSync(paths.grokConfig, { throwIfNoEntry: false }) ? { grokConfig: paths.grokConfig } : {}),
          ...(harnesses.gemini && prevCreated.geminiSettings === undefined && !fs.lstatSync(paths.geminiSettings, { throwIfNoEntry: false }) ? { geminiSettings: paths.geminiSettings } : {}),
        };
        if (opts.linkBrain || !standalone) delete state.standalone_explicit;
        if (migrationMeta?.migrationRecord) {
          const rec = migrationMeta.migrationRecord;
          const prevMigs = Array.isArray(state.codex_migrations) ? state.codex_migrations : [];
          if (!prevMigs.some((m) => m?.id === rec.id)) state.codex_migrations = [...prevMigs, rec];
          for (const adoptedName of rec.adopted ?? []) {
            if (skills[adoptedName]) skills[adoptedName].adopted_from_codex_migration = rec.id;
          }
        }
        if (!remote) {
          delete state.gbrain_bin;
          delete state.gbrain_root;
          delete state.remote_transport;
          delete state.remote_connection_id;
          delete state.remote_receipt_id;
          delete state.remote_capabilities;
          delete state.remote_probe;
          delete state.remote_skipped;
          delete state.include_host_only;
        }
        if (migratedFromGbrain) {
          if (priorState?.gbrain_pins && Object.keys(priorState.gbrain_pins).length) {
            const priorConfig = priorState?.resolver_state_root ? path.join(priorState.resolver_state_root, 'config.json') : paths.gbrainConfig;
            if (priorConfig && fs.existsSync(priorConfig)) journal.touch(priorConfig);
            const oldEnv = {
              ...(gbrain.env ?? env),
              GBRAIN_BIN: '',
              ...(priorState?.resolver_state_root ? { GBRAIN_HOME: path.dirname(priorState.resolver_state_root) } : {}),
            };
            const oldBin = findGbrain(paths, oldEnv);
            if (oldBin && real(oldBin) !== real(gbrain.bin)) {
              const oldGb = new Gbrain(oldBin, oldEnv);
              for (const [cat, ids] of Object.entries(priorState.gbrain_pins)) {
                for (const id of ids ?? []) { try { oldGb.pinRemove(id, cat); } catch {} }
              }
            }
          }
          delete state.gbrain_pins;
        }
        if (!persistedExplicitSkills.size) delete state.explicit_skills;
        Object.assign(state, {
          install_profile: profile, resolver_state_root: stateRoot,
          ...(standalone && (opts.standalone || priorState?.standalone_explicit) ? { standalone_explicit: true } : {}),
          ...(remote ? {
            gbrain_bin: gbrain.bin,
            gbrain_root: gbrain.remote?.gbrain_root ?? null,
            remote_transport: gbrain.remote?.transport ?? null,
            remote_connection_id: gbrain.remote?.remote_connection_id ?? null,
            remote_receipt_id: gbrain.remote?.remote_receipt_id ?? null,
            remote_capabilities: gbrain.remote?.capabilities ?? null,
            remote_probe: gbrain.remote?.probe ?? 'unverified',
            include_host_only: includeHostOnly,
            remote_skipped: remoteSkipped,
            ...(migratedFromGbrain ? { migrated_from: 'gbrain' } : (priorState?.migrated_from ? { migrated_from: priorState.migrated_from } : {})),
          } : {}),
          ...(persistedExplicitSkills.size ? { explicit_skills: [...persistedExplicitSkills].sort() } : {}),
          ...(Object.keys(createdHostFiles).length ? { created_host_files: createdHostFiles } : {}),
          ...(() => {
            const localStateRoot = gskillsStateRoot(env, paths.home);
            const wiredGemini = Boolean(harnesses.gemini && !opts.configPlan);
            const wiredPi = Boolean(harnesses.pi && !opts.configPlan);
            const hasLocalCarrier = wiredGemini || wiredPi || museResolverOnly || (harnesses.openclaw && openclawResolverOnly);
            const hasMixedLocal = !localResolver && hasLocalCarrier;
            const cleanupRoot = localResolver ? stateRoot : (hasMixedLocal ? localStateRoot : null);
            const recordedLocalRoot = hasLocalCarrier ? { local_resolver_state_root: localStateRoot } : {};
            if (!cleanupRoot || path.resolve(paths.gskills) !== path.resolve(cleanupRoot)) return recordedLocalRoot;
            return {
              ...recordedLocalRoot,
              standalone_cleanup: LOCAL_RESOLVER_FILES.filter((rel) => state.standalone_cleanup?.includes(rel) ||
                ((rel !== 'skill-index/claude-code-plugins' || (localResolver && harnesses['claude-code'] && !claudeResolverOnly)) &&
                  (rel !== 'skill-index/claude-code-user' || (localResolver && claudeResolverOnly)) &&
                  (rel !== 'skill-index/codex-user' || (localResolver && harnesses.codex)) &&
                  (rel !== 'skill-index/hermes-user' || (localResolver && harnesses.hermes)) &&
                  (rel !== 'skill-index/gemini-user' || wiredGemini) &&
                  (rel !== 'skill-index/gskills-pi-user' || wiredPi) &&
                  (rel !== 'skill-index/muse-user' || museResolverOnly) &&
                  (rel !== 'skill-index/openclaw-user' || (harnesses.openclaw && openclawResolverOnly)) &&
                  (rel !== 'lib-bundles' || wiredPi || (harnesses.openclaw && openclawResolverOnly)) &&
                  !fs.lstatSync(path.join(cleanupRoot, rel), { throwIfNoEntry: false }))),
            };
          })(),
          gskills_version: manifest.version,
          installed_at: new Date().toISOString(),
          skills_dir: paths.skills,
          skills,
          config: configRecord(cfg, state.config),
          sets: chosen.names,
          all_sets: chosen.all,
          skipped: plan.skipped,
          ...(disabledSet.size ? { disabled_skills: [...disabledSet].sort() } : {}),
          harnesses: Object.fromEntries(Object.entries(harnesses).flatMap(([h, v]) => {
            if (h === 'openclaw') {
              const prevOc = priorState?.harnesses?.openclaw;
              if (openclawResolverOnly && !opts.configPlan && priorOcLegacyBulk && prevOc?.standalone_workspace && !journal.data.openclaw_legacy_migrate) {
                journal.data.openclaw_legacy_migrate = {
                  standalone_workspace: prevOc.standalone_workspace,
                  ...(prevOc.digest_v !== undefined ? { digest_v: prevOc.digest_v } : {}),
                  ...(Array.isArray(prevOc.workspace_skills) ? { workspace_skills: [...prevOc.workspace_skills] } : {}),
                  ...(prevOc.workspace_skill_digests ? { workspace_skill_digests: { ...prevOc.workspace_skill_digests } } : {}),
                  ...(prevOc.workspace_skill_digest_v1 ? { workspace_skill_digest_v1: { ...prevOc.workspace_skill_digest_v1 } } : {}),
                  ...(Array.isArray(prevOc.workspace_lib_files) ? { workspace_lib_files: [...prevOc.workspace_lib_files] } : {}),
                  ...(prevOc.workspace_lib_digests ? { workspace_lib_digests: { ...prevOc.workspace_lib_digests } } : {}),
                  ...(Array.isArray(prevOc.workspace_config_files) ? { workspace_config_files: [...prevOc.workspace_config_files] } : {}),
                  ...(prevOc.workspace_config_digests ? { workspace_config_digests: { ...prevOc.workspace_config_digests } } : {}),
                };
                journal.save();
              }
              const prevStandalone = prevOc?.standalone_workspace
                ? {
                    standalone_workspace: prevOc.standalone_workspace,
                    ...(Array.isArray(prevOc.workspace_skills) ? { workspace_skills: prevOc.workspace_skills } : {}),
                    ...(Array.isArray(prevOc.workspace_disabled_skills) ? { workspace_disabled_skills: prevOc.workspace_disabled_skills } : {}),
                    ...(prevOc.digest_v !== undefined ? { digest_v: prevOc.digest_v } : {}),
                    ...(prevOc.workspace_skill_digests ? { workspace_skill_digests: prevOc.workspace_skill_digests } : {}),
                    ...(prevOc.workspace_skill_digest_v1 ? { workspace_skill_digest_v1: prevOc.workspace_skill_digest_v1 } : {}),
                    ...(Array.isArray(prevOc.workspace_lib_files) ? { workspace_lib_files: prevOc.workspace_lib_files } : {}),
                    ...(prevOc.workspace_lib_digests ? { workspace_lib_digests: prevOc.workspace_lib_digests } : {}),
                    ...(Array.isArray(prevOc.workspace_config_files) ? { workspace_config_files: prevOc.workspace_config_files } : {}),
                    ...(prevOc.workspace_config_digests ? { workspace_config_digests: prevOc.workspace_config_digests } : {}),
                  }
                : (openclawBulkWorkspace ? { standalone_workspace: openclawBulkWorkspace, workspace_skills: [], workspace_lib_files: [], workspace_config_files: [] } : {});
              if (opts.configPlan && prevOc && (prevOc.plugin_id || prevOc.meta_skill_only || prevOc.standalone_workspace)) {
                return [[h, {
                  ...prevOc,
                  version: v,
                  ...openclaw.setupRecord(env, ocState),
                  folders: ocFolders,
                  diffs,
                }]];
              }
              const prevPluginFields = prevOc?.plugin_id
                ? {
                    plugin_id: prevOc.plugin_id,
                    ...(prevOc.plugin_path ? { plugin_path: prevOc.plugin_path } : {}),
                    ...(prevOc.plugin_dir ? { plugin_dir: prevOc.plugin_dir } : {}),
                    ...(prevOc.bundle_sha256 ? { bundle_sha256: prevOc.bundle_sha256 } : {}),
                    ...(prevOc.live_bundle_sha256 ? { live_bundle_sha256: prevOc.live_bundle_sha256 } : {}),
                    ...(prevOc.previous_bundle_sha256 ? { previous_bundle_sha256: prevOc.previous_bundle_sha256 } : {}),
                    ...(Array.isArray(prevOc.retained_bundle_sha256s) && prevOc.retained_bundle_sha256s.length ? { retained_bundle_sha256s: prevOc.retained_bundle_sha256s } : {}),
                    ...(prevOc.plugin_file_digests ? { plugin_file_digests: prevOc.plugin_file_digests } : {}),
                    ...(Array.isArray(prevOc.managed_files) ? { managed_files: prevOc.managed_files } : {}),
                    ...(typeof prevOc.pending_restart === 'boolean' ? { pending_restart: prevOc.pending_restart } : {}),
                    ...(typeof prevOc.allow_entry_added === 'boolean' ? { allow_entry_added: prevOc.allow_entry_added } : {}),
                  }
                : {};
              const prevMetaFields = (prevOc?.meta_skill_path || prevOc?.meta_skill_file)
                ? {
                    ...(prevOc.meta_skill_path ? { meta_skill_path: prevOc.meta_skill_path } : {}),
                    ...(prevOc.meta_skill_file ? { meta_skill_file: prevOc.meta_skill_file } : {}),
                    ...(prevOc.meta_skill_digest ? { meta_skill_digest: prevOc.meta_skill_digest } : {}),
                    ...(typeof prevOc.meta_skill_tokens === 'number' ? { meta_skill_tokens: prevOc.meta_skill_tokens } : {}),
                  }
                : {};
              return [[h, {
                version: v,
                ...openclaw.setupRecord(env, ocState),
                ...prevStandalone,
                ...prevPluginFields,
                ...prevMetaFields,
                ...(openclawResolverOnly
                  ? {
                      resolver_only: true,
                      openclaw_mode: openclawMode,
                      catalog: 'openclaw-user',
                      ...(openclawMode === 'meta-skill'
                        ? (opts.configPlan
                            ? { meta_skill_only: false, config_plan: true, planned_standalone_workspace: openclawStandaloneWorkspace }
                            : { meta_skill_only: true, standalone_workspace: openclawStandaloneWorkspace })
                        : { meta_skill_only: false }),
                    }
                  : { ...(openclawMode === 'legacy-bulk' ? { resolver_only: false, openclaw_mode: 'legacy-bulk', meta_skill_only: false } : {}) }),
                folders: ocFolders,
                diffs,
              }]];
            }
            if (h === 'hermes') {
              const prev = priorState?.harnesses?.hermes;
              if (prev?.home && path.resolve(prev.home) !== path.resolve(hermesTarget.home)) {
                return [[h, { ...prev }]];
              }
              return [[h, { ...(prev ?? {}), version: v, home: hermesTarget.home, profile: hermesTarget.profile, config_file: hermesTarget.configFile, allowlist_file: hermesTarget.allowlistFile, catalog: hermes.CATALOG }]];
            }
            if (h === 'claude-code') {
              const prev = priorState?.harnesses?.['claude-code'];
              if (claudeResolverOnly) {
                return [[h, {
                  version: v,
                  resolver_only: true,
                  catalog: claude.USER_CATALOG,
                  path_routed: true,
                  delivery_verified: true,
                  resolver_only_since: prev?.resolver_only && prev?.resolver_only_since ? prev.resolver_only_since : new Date().toISOString(),
                }]];
              }
              const rec = { version: v, catalog: claude.CATALOG };
              if (claudeMode?.source !== 'legacy_preserved') rec.resolver_only = false;
              return [[h, rec]];
            }
            if (h === 'muse' && museResolverOnly) {
              const prev = priorState?.harnesses?.muse;
              return [[h, {
                version: v,
                resolver_only: true,
                catalog: muse.CATALOG,
                settings_file: paths.museSettings,
                delivery_verified: false,
                resolver_only_since: prev?.resolver_only && prev?.resolver_only_since ? prev.resolver_only_since : new Date().toISOString(),
                roots: frozenRoots(paths),
                root_env: {
                  XDG_CONFIG_HOME: path.resolve(paths.museConfig, '..'),
                  XDG_DATA_HOME: path.resolve(paths.museData, '..'),
                },
              }]];
            }
            if (PLUGIN_HOST_IDS.includes(h)) {
              const prev = priorState?.harnesses?.[h];
              const base = prev && prev.status !== 'failed' && !prev.resolver_only ? { ...prev, version: v } : { version: v, status: 'pending' };
              return [[h, base]];
            }
            if (h === 'grok-bot') {
              const prev = priorState?.harnesses?.['grok-bot'];
              return [[h, prev ? { ...prev, version: v, workflows_dir: prev.workflows_dir ?? grokBotTarget.abs, workflows_dir_real: prev.workflows_dir_real ?? grokBotTarget.real } : { version: v, workflows_dir: grokBotTarget.abs, workflows_dir_real: grokBotTarget.real, status: 'pending' }]];
            }
            if (h === 'gemini') {
              const prev = priorState?.harnesses?.gemini;
              if (opts.configPlan) return prev ? [[h, { ...prev }]] : [];
              return [[h, { ...(prev ?? {}), version: v, resolver_only: true, catalog: gemini.CATALOG, settings_file: paths.geminiSettings, gemini_home: paths.geminiHome }]];
            }
            if (h === 'pi') {
              const prev = priorState?.harnesses?.pi;
              if (opts.configPlan) return prev ? [[h, { ...prev }]] : [];
              return [[h, { ...(prev ?? {}), version: v, resolver_only: true, catalog: pi.CATALOG, agent_dir: paths.piAgentDir, extension_dir: pi.piExtensionDir(paths) }]];
            }
            const catalog = catalogFor(h);
            return [[h, catalog ? { version: v, catalog } : { version: v }]];
          })),
          pins: state.pins ?? {},
          session_start: state.session_start ?? {},
          mine_merge: effectiveStage1?.persistMineMerge === false
            ? priorState?.mine_merge
            : ((opts.mineMerge ?? state.mine_merge) === 'auto' ? 'auto' : undefined),
          rule: rule ?? undefined,
        });
        delete state.all_harnesses_detached;
        writeJson(paths.state, state, 0o600);
      });
      const installedNames = () => Object.keys(readJson(paths.state, { skills: {} }).skills ?? {}).sort();

      if (harnesses['claude-code']) {
        if (claudeResolverOnly) {
          await journal.step('claude-plugin-detach', async () => {
            for (const p of claude.claudeTouched(paths)) journal.touch(p);
            journal.touch(paths.state);
            const stalePluginCatalog = path.join(stateRoot, 'skill-index', claude.CATALOG);
            if (fs.existsSync(stalePluginCatalog)) journal.touch(stalePluginCatalog);
            say('detach user-scope Claude Code plugin ' + claude.PLUGIN_ID + ' (backing up any user-edited plugin files) and switch to resolver-only mode');
            if (dry) return;
            const userEdits = claude.claudePluginUserFiles(paths, priorState ?? readJson(paths.state, {}));
            if (userEdits.length) {
              const keepDir = fs.mkdtempSync(path.join(paths.home, 'gskills-kept-'));
              fs.chmodSync(keepDir, 0o700);
              for (const rel of userEdits) {
                const src = path.join(paths.gskills, rel);
                const dst = path.join(keepDir, rel);
                fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
                fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
                log('Kept edited Claude Code plugin file ' + rel + ' in ' + dst + '.');
              }
            }
            for (const b of mine.backupEditedLinkedClaudeCopies(paths)) {
              log('Backed up local edits to linked skill "' + b.skill + '" at ' + b.backup + '.');
            }
            const marketOwner = claude.marketplaceOwnedByThisHome(paths, claude.MARKETPLACE);
            if (marketOwner.owned) {
              claude.removePlugin(paths, claude.PLUGIN, claude.MARKETPLACE);
            } else {
              log('Skipped unregistering Claude Code plugin ' + claude.PLUGIN_ID + ' because ' + claude.MARKETPLACE + ' points to a different gskills home (' + marketOwner.ownerPath + ').');
            }
            fs.rmSync(paths.marketplace, { recursive: true, force: true });
            fs.rmSync(stalePluginCatalog, { recursive: true, force: true });
            const stNow = readJson(paths.state);
            if (stNow.plugin_digests) {
              delete stNow.plugin_digests;
              writeJson(paths.state, stNow, 0o600);
            }
          });
          await journal.step('claude-hooks', async () => {
            journal.touch(paths.claudeSettings);
            say('wire gskills\' path-routed UserPromptSubmit, SessionStart, and PostToolUse (Read|Skill) hooks in ' + paths.claudeSettings);
            if (!dry) claude.writeHooks(paths, bun, stateRoot, { pathRouted: true });
          });
        } else {
          await journal.step('claude-plugin', async () => {
            for (const p of claude.claudeTouched(paths)) journal.touch(p);
            const priorLocalRoot = priorState?.resolver_state_root ? path.resolve(priorState.resolver_state_root) : path.resolve(paths.gskills);
            const priorOwnedUserCatalog = Boolean(
              priorState?.harnesses?.['claude-code']?.resolver_only &&
              (usesLocalResolver(priorState) || priorLocalRoot === path.resolve(paths.gskills)),
            );
            const staleUserCatalog = priorOwnedUserCatalog ? path.join(priorLocalRoot, 'skill-index', claude.USER_CATALOG) : null;
            if (staleUserCatalog && fs.existsSync(staleUserCatalog)) {
              journal.touch(staleUserCatalog);
            }
            const recs = readJson(paths.state, { skills: {} }).skills ?? {};
            const names = (dry
              ? [...plan.add, ...plan.update, ...plan.same, ...plan.keep].map((s) => s.name).filter((n) => !hasSkill(existing, n, 'claude-code'))
              : installedNames().filter((n) => !recs[n]?.left_out?.includes('claude-code'))).concat(ownSaved).sort();
            const version = computeBundleVersion(paths, names, manifest.version);
            say('build the local Claude Code plugin ' + claude.PLUGIN_ID + ' (' + names.length + ' skills) in ' + paths.marketplace + ' and install it with "claude plugin install"');
            if (dry) return;
            const pluginFolder = path.dirname(claude.pluginSkills(paths));
            const preCachePath = claude.installedInstallPath(paths);
            const hadEscapingSymlinks =
              (Boolean(fs.lstatSync(pluginFolder, { throwIfNoEntry: false })) && findEscapingPluginSymlinks(pluginFolder).length > 0) ||
              (Boolean(preCachePath) && findEscapingPluginSymlinks(preCachePath).length > 0);
            const unrecorded = !readJson(paths.state, {}).plugin_digests && fs.existsSync(claude.pluginSkills(paths));
            for (const b of mine.backupEditedLinkedClaudeCopies(paths)) {
              log('Backed up local edits to linked skill "' + b.skill + '" at ' + b.backup + '.');
            }
            claude.buildMarketplace(paths, names, version, claude.PLUGIN, (p) => journal.discard(p));
            let rehydrated = { materialized: [], removed: [], repaired_symlinks: [], errors: [] };
            try { rehydrated = mine.syncLinkedClaudeSkills(paths, { env, syncExisting: true, pruneRemoved: true, strict: false }); } catch {}
            for (const err of rehydrated.errors ?? []) {
              log(err.skill ? 'Warning: skipped linked skill "' + err.skill + '" in Claude Code plugin (' + (err.message ?? err.code) + ').' : 'Warning: could not sync linked skills in Claude Code plugin (' + (err.message ?? err.code) + ').');
            }
            const finalVersion = computePopulatedPluginVersion(pluginFolder, paths, manifest.version);
            if (finalVersion !== version) {
              const pJson = path.join(pluginFolder, '.claude-plugin', 'plugin.json');
              writeJson(pJson, { ...readJson(pJson), version: finalVersion });
            }
            const backup = journal.data.touched.find((t) => t.path === paths.marketplace)?.backup;
            if (unrecorded && backup) log('gskills has no record of what an earlier version built in ' + claude.pluginSkills(paths) + ', so it rebuilt that folder without looking for your edits there. The earlier copy is in ' + path.join(backup, path.relative(paths.marketplace, claude.pluginSkills(paths))));
            writeJson(paths.state, { ...readJson(paths.state), plugin_digests: Object.fromEntries(names.map((n) => [n, installedDigest(path.join(claude.pluginSkills(paths), n))])) }, 0o600);
            claude.installPlugin(paths, finalVersion, env, claude.PLUGIN, { name: claude.MARKETPLACE, dir: paths.marketplace }, { force: hadEscapingSymlinks || (rehydrated.repaired_symlinks?.length ?? 0) > 0 });
            if (staleUserCatalog) {
              fs.rmSync(staleUserCatalog, { recursive: true, force: true });
            }
          });
          if (!localResolver) await journal.step('claude-resolver', async () => {
            for (const p of claude.claudeTouched(paths)) journal.touch(p);
            journal.touch(paths.gbrainConfig);
            say('run gbrain setup claude-code --skill-loading resolve');
            if (!dry) gb.setup('claude-code');
          });
          await journal.step('claude-hooks', async () => {
            journal.touch(paths.claudeSettings);
            say('add gskills\' UserPromptSubmit, SessionStart and Skill activation hooks to ' + paths.claudeSettings);
            if (!dry) claude.writeHooks(paths, bun, stateRoot, { pathRouted: false });
          });
        }
      }

      if (harnesses.codex && replacedNames(followPaths(env)).size) {
        await journal.step('follow-replaced', async () => {
          journal.touch(paths.skills);
          journal.touch(followPaths(env).replaced);
          journal.touch(paths.state);
          say('set aside again each gskills skill a followed source replaces in Codex');
          if (!dry) reapplyReplaced(paths, env, readJson(paths.state));
        });
      }

      if (harnesses.codex) {
        if (!localResolver) await journal.step('codex-dirs', async () => {
          journal.touch(paths.gbrainConfig);
          say('add ' + paths.skills + ' to GBrain\'s skills.resolver.per_harness.codex.dirs');
          if (dry) return;
          const key = 'skills.resolver.per_harness.codex.dirs';
          const cur = gb.configGet(key);
          const dirs = Array.isArray(cur) ? cur : [];
          const next = [...new Set([...dirs, paths.skills, ...(linkedFollowDir ? [linkedFollowDir] : [])])];
          if (next.some((dir) => !dirs.includes(dir))) gb.configSet(key, next.join(','));
          if (linkedFollowDir && !dirs.includes(linkedFollowDir)) {
            const fp = followPaths(env);
            journal.touch(fp.records);
            writeJson(fp.records, { ...readRecords(fp), codex_dir_added: true }, 0o600);
          }
        });
        if (!localResolver) await journal.step('codex-resolver', async () => {
          for (const p of codex.codexTouched(paths)) journal.touch(p);
          journal.touch(paths.gbrainConfig);
          say('run gbrain setup codex --skill-loading resolve');
          if (!dry) gb.setup('codex');
        });
        await journal.step('codex-hooks', async () => {
          journal.touch(paths.codexHooks);
          journal.touch(paths.codexConfig);
          say('add gskills\' UserPromptSubmit and SessionStart hooks to ' + paths.codexHooks + '; approve new or changed commands in Codex /hooks');
          if (!dry) codex.writeHooks(paths, bun, stateRoot);
        });
      }

      let hermesInstallResult = null;
      if (harnesses.hermes) {
        await journal.step('hermes-setup', async () => {
          journal.touch(paths.state);
          if (!localResolver) journal.touch(paths.gbrainConfig);
          say((opts.configPlan ? 'plan Hermes Agent configuration for ' : 'configure Hermes Agent in ') + hermesTarget.configFile + (hermesNoHooks ? ' (discovery-only, --no-hooks)' : hermesResolverOnly ? ' (resolver-only: path-routed pre_llm_call/post_tool_call hooks, no external_dirs)' : localResolver ? ' (skills.external_dirs + pre_llm_call/post_tool_call hooks)' : ' (GBrain split ownership: skills.external_dirs + gbrain setup hermes)'));
          const liveState = dry ? (priorState ?? { skills: {} }) : readJson(paths.state);
          if (!dry && !opts.configPlan) { journal.data.hermes_files = [hermesTarget.configFile, hermesTarget.allowlistFile]; journal.save(); }
          hermesInstallResult = hermes.installHermes(paths, {
            priorState,
            target: hermesTarget,
            bun,
            stateRoot,
            standalone: localResolver,
            gb,
            env,
            dryRun: dry,
            configPlan: opts.configPlan,
            noHooks: hermesNoHooks,
            resolverOnly: hermesResolverOnly,
            resolverOnlyExplicit: hermesResolverOnlyExplicit,
            forceApprove: opts.approveHooks,
            ...(() => {
              try {
                const fp = followPaths(env);
                const recs = readRecords(fp);
                const dest = destination(fp, env);
                const hSources = Object.values(recs.sources).filter((r) => r.harnesses.includes('hermes'));
                const hasEligible = hSources.some((r) => !heldOut(r, dest));
                const hasHeld = hSources.some((r) => heldOut(r, dest));
                return {
                  followedDir: hasEligible && !hasHeld ? fp.hermesSkills : null,
                  blockedFollowedDir: hasHeld ? fp.hermesSkills : null,
                  followedDirOwned: Boolean(recs.hermes_yaml_dir_added ?? recs.hermes_dir_added),
                };
              } catch {
                return { followedDir: null, blockedFollowedDir: null, followedDirOwned: false };
              }
            })(),
            priorHermesTx: journal.data.hermes_tx ?? null,
            onTxUpdate: (tx) => {
              if (!dry && !opts.configPlan) {
                journal.data.hermes_tx = tx;
                journal.save();
              }
            },
            candidateSkillNames: Object.keys(liveState.skills ?? {}),
            version: harnesses.hermes,
            hermesBin: which('hermes', env),
            log,
          });
          if (!dry) {
            const keepPriorForConfigPlan = Boolean(opts.configPlan && priorState?.harnesses?.hermes?.home);
            if (!keepPriorForConfigPlan) {
              journal.data.hermes_tx = hermesInstallResult.tx;
              journal.save();
              liveState.harnesses.hermes = hermesInstallResult.record;
              writeJson(paths.state, liveState, 0o600);
              if (hermesInstallResult.followedYamlDirAdded !== null) {
                const fp = followPaths(env);
                try {
                  const recs = readRecords(fp);
                  if (Object.keys(recs.sources ?? {}).length > 0 || recs.hermes_yaml_dir_added || recs.hermes_dir_added) {
                    const nextRecs = {
                      ...recs,
                      hermes_yaml_dir_added: hermesInstallResult.followedYamlDirAdded,
                      hermes_dir_added: Boolean(hermesInstallResult.followedYamlDirAdded || recs.hermes_gbrain_dir_added),
                    };
                    journal.touch(fp.records);
                    writeJson(fp.records, nextRecs, 0o600);
                  }
                } catch (e) {
                  log('Warning: could not update Hermes follow records in ' + fp.records + ': ' + (e?.message ?? e));
                }
              }
            }
          }
          if (hermesInstallResult.configSnippet) {
            log('Hermes config plan (--config-plan; nothing written to ' + hermesTarget.configFile + '):\n' + hermesInstallResult.configSnippet);
          }
          if (hermesInstallResult.revokedByUser?.length) {
            log('Respecting prior Hermes hook revocation for ' + hermesInstallResult.revokedByUser.map((r) => r.event).join(', ') + ' (re-approve with: install.mjs --harness hermes --approve-hooks).');
          }
          if (!opts.quiet) log(hermes.SKILL_MANAGE_NOTE);
        });
      }

      if (harnesses.gemini) {
        await journal.step('gemini-hooks', async () => {
          journal.touch(paths.state);
          say((opts.configPlan ? 'plan Gemini CLI hooks for ' : 'configure Gemini CLI hooks and context.includeDirectories in ') + paths.geminiSettings);
          geminiInstallResult = gemini.installGemini(paths, {
            version: harnesses.gemini,
            bun,
            priorRecord: priorState?.harnesses?.gemini ?? null,
            journal,
            dryRun: dry,
            configPlan: opts.configPlan,
            env,
            log,
          });
          if (opts.configPlan && geminiInstallResult.plan) {
            for (const line of gemini.formatGeminiConfigPlan(geminiInstallResult.plan)) log(line);
          }
          if (!dry && !opts.configPlan) {
            const liveState = readJson(paths.state);
            liveState.harnesses.gemini = geminiInstallResult.record;
            if (liveState.pending_detach?.gemini) {
              const pendingSettings = liveState.pending_detach.gemini.settings_file;
              if (!pendingSettings || path.resolve(pendingSettings) === path.resolve(geminiInstallResult.record.settings_file)) {
                delete liveState.pending_detach.gemini;
                if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
              }
            }
            writeJson(paths.state, liveState, 0o600);
          }
        });
      }

      if (harnesses.pi) {
        await journal.step('pi-extension', async () => {
          journal.touch(paths.state);
          say((opts.configPlan ? 'plan Pi resolver extension for ' : 'stage Pi resolver extension in ') + pi.piExtensionDir(paths));
          piInstallResult = pi.installPi(paths, {
            version: harnesses.pi,
            gskillsVersion: manifest.version,
            coreDir: path.join(paths.app, 'lib', 'core'),
            priorRecord: priorState?.harnesses?.pi ?? null,
            journal,
            dryRun: dry,
            configPlan: opts.configPlan,
            env,
            log,
          });
          if (opts.configPlan && piInstallResult.plan) {
            for (const line of pi.formatPiConfigPlan(piInstallResult.plan)) log(line);
          }
          if (!dry && !opts.configPlan) {
            const liveState = readJson(paths.state);
            liveState.harnesses.pi = piInstallResult.record;
            if (liveState.pending_detach?.pi) {
              const pendingExt = liveState.pending_detach.pi.extension_dir;
              if (!pendingExt || path.resolve(pendingExt) === path.resolve(piInstallResult.record.extension_dir)) {
                delete liveState.pending_detach.pi;
                if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
              }
            }
            writeJson(paths.state, liveState, 0o600);
          }
        });
      }

      if (harnesses.muse && museResolverOnly) {
        await journal.step('muse-plugin-detach', async () => {
          journal.touch(stageDirFor(paths, 'muse'));
          journal.touch(paths.state);
          say('detach Muse Code plugin ' + muse.PLUGIN + ' (if installed, preserving local plugin edits) before wiring resolver-only hooks');
          if (dry) return;
          const installed = muse.readMuseInstalled(paths);
          if (installed.entry) {
            const det = detachPluginHost('muse', paths, {
              stateRecord: priorState?.harnesses?.muse ?? null,
              env,
              journal,
              log,
              removeEmptyConfig: false,
            });
            if (det.status === 'deferred') {
              throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Could not detach Muse Code plugin ' + muse.PLUGIN + ': ' + det.reason + '.', {
                side: 'partial',
                fix: det.fix,
              });
            }
            if (det.status === 'foreign_skipped') {
              throw new GskillsError('GSKILLS_PLUGIN_CONFLICT', det.reason, {
                side: 'none',
                fix: 'Remove or rename the foreign ' + muse.PLUGIN + ' plugin in Muse Code, then retry.',
              });
            }
          }
        });
        await journal.step('muse-hooks', async () => {
          journal.touch(paths.state);
          say('write Muse Code closed-schema v1 hooks (UserPromptSubmit, SessionStart, PostToolUse Read|read_file) to ' + paths.museSettings);
          if (dry) return;
          muse.preflightMuseSettings(paths, { env, version: harnesses.muse });
          const liveState = readJson(paths.state);
          const museRt = resolverRuntime(paths, liveState, env, 'muse');
          const beforeText = fs.existsSync(paths.museSettings) ? fs.readFileSync(paths.museSettings, 'utf8') : null;
          const opId = journal.recordOp({
            id: 'muse-hooks',
            kind: 'json_hooks',
            harness: 'muse',
            target: paths.museSettings,
            before: beforeText,
            meta: { hook_target: { home: museRt.paths.stateRoot, app: paths.app, bun } },
          });
          const writeRes = muse.writeHooks(paths, bun, museRt.paths.stateRoot, { env, version: harnesses.muse });
          if (writeRes?.changed === false) {
            journal.data.ops = (journal.data.ops ?? []).filter((o) => o.id !== opId);
            journal.save();
          } else {
            journal.commitOp(opId, { digest: pathDigest(paths.museSettings) });
          }
          if (liveState.pending_detach?.muse) {
            delete liveState.pending_detach.muse;
            if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
          }
          writeJson(paths.state, liveState, 0o600);
        });
      } else if (harnesses.muse && !museResolverOnly && (priorState?.harnesses?.muse?.resolver_only || muse.hooksWired(paths))) {
        await journal.step('muse-hooks-remove', async () => {
          journal.touch(paths.museSettings);
          const museCleanupRt = resolverRuntime(paths, priorState ?? readJson(paths.state, {}), env, 'muse');
          const staleMuseCatalog = path.join(museCleanupRt.paths.stateRoot, 'skill-index', muse.CATALOG);
          if (fs.existsSync(staleMuseCatalog)) journal.touch(staleMuseCatalog);
          say('remove Muse Code resolver-only hooks from ' + paths.museSettings + ' before reinstalling plugin ' + muse.PLUGIN);
          if (dry) return;
          const insp = muse.inspectMuseSettings(paths);
          if (insp.exists && (insp.unsupportedSchema || !insp.valid)) {
            log('Warning: left ' + paths.museSettings + ' untouched because its schema or JSON is unsupported; continuing with Muse Code plugin ' + muse.PLUGIN + ' install.');
          } else {
            try {
              muse.removeHooks(paths);
            } catch (err) {
              if (err?.code === 'GSKILLS_MUSE_SETTINGS_UNSUPPORTED') {
                log('Warning: left ' + paths.museSettings + ' untouched (' + err.message + '); continuing with Muse Code plugin ' + muse.PLUGIN + ' install.');
              } else {
                throw err;
              }
            }
          }
          fs.rmSync(staleMuseCatalog, { recursive: true, force: true });
        });
      }

      const failedAutoHosts = new Map();
      for (const h of PLUGIN_HOST_IDS) {
        if (!harnesses[h]) continue;
        if (h === 'muse' && museResolverOnly) continue;
        await journal.step(h + '-plugin', async () => {
          journal.touch(stageDirFor(paths, h));
          journal.touch(paths.state);
          say('build the ' + harnessLabel(h) + ' plugin bundle in ' + stageDirFor(paths, h) + ' and install it' + (h === 'grok' ? ' with "grok plugin install --trust"' : ' with "muse plugins install --scope user"'));
          if (dry) return;
          const liveState = readJson(paths.state);
          try {
            const { record } = syncPluginHost(h, paths, { ...pluginInputs(paths, liveState, h, env), state: liveState, env, journal, log });
            liveState.harnesses[h] = h === 'muse' && museMode?.source !== 'legacy_preserved'
              ? { ...record, resolver_only: false }
              : record;
            if (liveState.pending_detach?.[h]) {
              delete liveState.pending_detach[h];
              if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
            }
            writeJson(paths.state, liveState, 0o600);
          } catch (e) {
            const remainingOther = Object.keys(harnesses).filter((id) => id !== h && !failedAutoHosts.has(id));
            if (!autoDetectedOptional.has(h) || remainingOther.length === 0) throw e;
            failedAutoHosts.set(h, e);
            const retryFlag = formatHarnessUnion(remainingOther, [h]);
            const fix = (e.fix ? e.fix + '   (or re-run: install.mjs ' + retryFlag + ')' : 'install.mjs ' + retryFlag);
            const spec = getHostSpec(h);
            const liveInfo = spec ? spec.readInstalled(paths) : null;
            const priorRec = priorState?.harnesses?.[h] ?? liveState.harnesses?.[h] ?? null;
            const liveOwned = Boolean(liveInfo?.readable && liveInfo.entry && isOwnedSource(liveInfo.sourcePath, paths, priorRec, h));
            liveState.harnesses[h] = {
              ...priorRec,
              roots: frozenRoots(paths),
              status: 'failed',
              version: harnesses[h],
              code: e.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED',
              message: e.message,
              fix,
              ...(liveOwned ? { source_path: liveInfo.sourcePath, installed_path: liveInfo.installedPath } : priorRec?.source_path ? { source_path: priorRec.source_path, installed_path: priorRec.installed_path ?? null } : {}),
            };
            writeJson(paths.state, liveState, 0o600);
            log('Warning: ' + harnessLabel(h) + ' plugin setup failed (' + (e.code ?? 'error') + '): ' + e.message);
            log('  Fix: ' + fix);
            return false;
          }
        });
      }

      const droppedPluginHosts = Object.keys(journal.data.detach_hosts);
      if (droppedPluginHosts.length) {
        await journal.step('detach-plugins', async () => {
          journal.touch(paths.state);
          say('detach dropped plugin host' + (droppedPluginHosts.length > 1 ? 's' : '') + ': ' + droppedPluginHosts.join(', '));
          if (dry) return;
          const liveState = readJson(paths.state);
          for (const h of droppedPluginHosts) {
            const rec = journal.data.detach_hosts[h];
            if (h === 'muse' && rec?.resolver_only) {
              const museSettings = rec.settings_file ?? paths.museSettings;
              journal.touch(museSettings);
              const museDropRt = resolverRuntime(paths, { ...(priorState ?? {}), harnesses: { ...(priorState?.harnesses ?? {}), muse: rec } }, env, 'muse');
              const museIdx = path.join(museDropRt.paths.stateRoot, 'skill-index', muse.CATALOG);
              if (fs.existsSync(museIdx)) journal.touch(museIdx);
              let removeErr = null;
              try {
                muse.removeHooks({ ...paths, museSettings });
              } catch (e) {
                removeErr = e;
              }
              if (removeErr) {
                const reason = removeErr?.message ?? String(removeErr);
                liveState.pending_detach ??= {};
                liveState.pending_detach.muse = {
                  ...rec,
                  settings_file: museSettings,
                  pending_hooks: true,
                  reason,
                  leftover_paths: [museSettings],
                  fix: 'Fix ' + museSettings + ', then run "gskills uninstall --harness muse --yes" to remove gskills\' Muse Code hooks.',
                };
                log('Warning: could not remove Muse Code hooks from ' + museSettings + ' (' + reason + '); recorded as pending_detach so gskills uninstall can clean them up later.');
              } else {
                fs.rmSync(museIdx, { recursive: true, force: true });
                if (liveState.pending_detach?.muse) {
                  delete liveState.pending_detach.muse;
                  if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
                }
              }
              continue;
            }
            const removeEmptyConfig = h === 'grok' ? Boolean(liveState?.created_host_files?.grokConfig) : true;
            const res = detachPluginHost(h, paths, { stateRecord: rec, env, journal, log, removeEmptyConfig });
            if (res.status === 'deferred') {
              liveState.pending_detach ??= {};
              liveState.pending_detach[h] = {
                ...rec,
                reason: res.reason,
                leftover_paths: res.leftoverPaths,
                fix: res.fix,
              };
              log('Note: could not detach ' + harnessLabel(h) + ' plugin (' + res.reason + '); recorded as pending_detach so gskills uninstall can clean it up later.');
            } else if (res.status === 'foreign_skipped') {
              log('Note: ' + res.reason);
            } else {
              if (res.status === 'removed' && h === 'grok' && liveState.created_host_files) {
                delete liveState.created_host_files.grokConfig;
                if (!Object.keys(liveState.created_host_files).length) delete liveState.created_host_files;
              }
              if (liveState.pending_detach?.[h]) {
                delete liveState.pending_detach[h];
                if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
              }
            }
          }
          writeJson(paths.state, liveState, 0o600);
        });
      }

      if (onOpenclaw) await journal.step('openclaw-launcher', async () => {
        if (hostLauncherKind(paths) === 'symlink-dir') {
          const binDir = path.dirname(hostLauncherPath(paths));
          throw new GskillsError('GSKILLS_MINE_ADMISSION', binDir + ' is a symbolic link, so gskills will not write the launcher through it. Nothing was changed.', {
            fix: 'Remove the symbolic link ' + binDir + ' and run the command again',
          });
        }
        const isUsers = hostLauncherIsUsers(paths);
        if (!isUsers) journal.touch(hostLauncherPath(paths));
        say(isUsers
          ? 'leave the file at ' + hostLauncherPath(paths) + ' as it is: gskills did not write it'
          : 'write the OpenClaw host capture launcher at ' + hostLauncherPath(paths));
        if (!dry && !isUsers) {
          writeHostLauncher(paths, env, {
            bun,
            expectedSetup: readJson(paths.state, null)?.harnesses?.openclaw ?? priorState?.harnesses?.openclaw ?? null,
          });
        }
      });

      if (onOpenclaw && openclawBulkWorkspace) await journal.step('openclaw-standalone-workspace', async () => {
        const wsSkills = path.join(openclawStandaloneWorkspace, 'skills');
        const wsLib = path.join(openclawStandaloneWorkspace, 'lib');
        const wsConfig = path.join(openclawStandaloneWorkspace, 'config');
        const walkFiles = (rootDir) => {
          const out = new Map();
          if (!fs.existsSync(rootDir)) return out;
          const walk = (cur) => {
            for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
              const full = path.join(cur, entry.name);
              if (entry.isDirectory()) walk(full);
              else if (entry.isFile()) out.set(path.relative(rootDir, full).split(path.sep).join('/'), full);
            }
          };
          walk(rootDir);
          return out;
        };
        const wsRootAbs = path.resolve(openclawStandaloneWorkspace);
        const wsRootReal = openclaw.realPath(wsRootAbs);
        const assertWorkspaceContained = (targetPath) => assertSlotContained(wsRootAbs, wsRootReal, targetPath, {
          label: 'OpenClaw workspace',
          errorCode: 'GSKILLS_USAGE',
          fix: 'Replace any symlink inside ' + openclawStandaloneWorkspace + ' with a real directory or file, or choose another --openclaw-workspace <dir>.',
        });
        assertWorkspaceContained(wsSkills);
        assertWorkspaceContained(wsLib);
        assertWorkspaceContained(wsConfig);

        const priorOc = priorState?.harnesses?.openclaw ?? null;
        const sameStandaloneWs = Boolean(
          priorOc?.standalone_workspace &&
          openclaw.realPath(path.resolve(priorOc.standalone_workspace)) === wsRootReal,
        );
        const priorWsSkills = new Set(sameStandaloneWs && Array.isArray(priorOc?.workspace_skills) ? priorOc.workspace_skills : []);
        const priorWsSkillDigests =
          sameStandaloneWs && priorOc?.workspace_skill_digests && typeof priorOc.workspace_skill_digests === 'object'
            ? priorOc.workspace_skill_digests
            : {};
        const priorWsDisabledSkills = new Set(
          sameStandaloneWs && Array.isArray(priorOc?.workspace_disabled_skills)
            ? priorOc.workspace_disabled_skills
            : [],
        );
        const priorOcDigestV = sameStandaloneWs && priorOc?.digest_v === FOLDER_HOST_DIGEST_V2 ? FOLDER_HOST_DIGEST_V2 : 1;
        const priorOcV1Slots = sameStandaloneWs && priorOc?.workspace_skill_digest_v1 && typeof priorOc.workspace_skill_digest_v1 === 'object'
          ? priorOc.workspace_skill_digest_v1
          : {};
        const ocSlotDigestV = (name) => (priorOcDigestV === FOLDER_HOST_DIGEST_V2 && !priorOcV1Slots[name] ? FOLDER_HOST_DIGEST_V2 : 1);
        const skillDirDigestV2 = (dir) => folderInventoryDigest(dir).digest;
        const priorWsLibFiles = new Set(sameStandaloneWs && Array.isArray(priorOc?.workspace_lib_files) ? priorOc.workspace_lib_files : []);
        const priorWsConfigFiles = new Set(sameStandaloneWs && Array.isArray(priorOc?.workspace_config_files) ? priorOc.workspace_config_files : []);
        const priorWsLibDigests = sameStandaloneWs && priorOc?.workspace_lib_digests && typeof priorOc.workspace_lib_digests === 'object' ? priorOc.workspace_lib_digests : {};
        const priorWsConfigDigests = sameStandaloneWs && priorOc?.workspace_config_digests && typeof priorOc.workspace_config_digests === 'object' ? priorOc.workspace_config_digests : {};
        const stageLib = path.join(paths.gskills, '.stage-oc-lib-' + process.pid + '-' + Date.now());
        try {
          copyLib(srcDir, stageLib);
          const libFiles = walkFiles(stageLib);
          const configFiles = walkFiles(paths.config);
          const conflicts = [];
          const ownedLibToWrite = new Map();
          const ownedConfigToWrite = new Map();
          for (const [rel, srcFile] of libFiles) {
            const destFile = path.join(wsLib, rel);
            assertWorkspaceContained(destFile);
            if (!fs.existsSync(destFile)) {
              ownedLibToWrite.set(rel, srcFile);
              continue;
            }
            try {
              const curBuf = fs.readFileSync(destFile);
              const srcBuf = fs.readFileSync(srcFile);
              if (priorWsLibFiles.has(rel)) {
                const recDigest = priorWsLibDigests[rel];
                if (curBuf.equals(srcBuf) || !recDigest || sha256(curBuf) === recDigest) {
                  ownedLibToWrite.set(rel, srcFile);
                  continue;
                }
                conflicts.push(destFile);
              } else if (curBuf.equals(srcBuf)) {
                // Pre-existing identical unmanaged file: keep untouched and do NOT adopt ownership
                continue;
              } else {
                conflicts.push(destFile);
              }
            } catch {
              conflicts.push(destFile);
            }
          }
          for (const [rel, srcFile] of configFiles) {
            const destFile = path.join(wsConfig, rel);
            assertWorkspaceContained(destFile);
            if (!fs.existsSync(destFile)) {
              ownedConfigToWrite.set(rel, srcFile);
              continue;
            }
            try {
              const curBuf = fs.readFileSync(destFile);
              const srcBuf = fs.readFileSync(srcFile);
              if (priorWsConfigFiles.has(rel)) {
                const recDigest = priorWsConfigDigests[rel];
                if (curBuf.equals(srcBuf) || !recDigest || sha256(curBuf) === recDigest) {
                  ownedConfigToWrite.set(rel, srcFile);
                  continue;
                }
                conflicts.push(destFile);
              } else if (curBuf.equals(srcBuf)) {
                continue;
              } else {
                conflicts.push(destFile);
              }
            } catch {
              conflicts.push(destFile);
            }
          }
          if (conflicts.length) {
            throw new GskillsError(
              'GSKILLS_USAGE',
              'Refusing to overwrite unmanaged or locally edited file(s) in OpenClaw workspace: ' + conflicts.slice(0, 3).join(', ') + (conflicts.length > 3 ? ' (+' + (conflicts.length - 3) + ' more)' : '') + '.',
              { fix: 'Move or rename those files in ' + openclawStandaloneWorkspace + ', or pass another --openclaw-workspace <dir>.' },
            );
          }

          const candidates = (dry
            ? [...plan.add, ...plan.update, ...plan.same, ...plan.keep].map((s) => s.name)
            : installedNames()).concat(ownSaved);
          const uniqueCandidates = [...new Set(candidates)].sort();
          const touchOwned = (p) => {
            assertWorkspaceContained(p);
            const abs = path.resolve(p);
            journal.data.openclaw_standalone_targets = [...new Set([...(journal.data.openclaw_standalone_targets ?? []), abs])];
            journal.touch(abs, { removeEmptyParent: true });
          };

          // Copies that stopped runs wrote aren't the person's edits. Each has the digest of what
          // gskills wrote, or null while it was being written.
          const written = journal.data.openclaw_workspace_written ?? {};
          const wroteThis = (name, dest) => name in written && (written[name] === null || skillDirDigestV2(dest) === written[name]);
          const toWriteSkills = [];
          const skippedSkills = [];
          const keptEditedSkills = [];
          const preservedSkillDigests = {};
          const preservedV1Slots = {};
          for (const name of uniqueCandidates) {
            if (disabledSet.has(name)) continue;
            const src = path.join(paths.skills, name);
            if (!dry && !fs.existsSync(src)) continue;
            const dest = path.join(wsSkills, name);
            const wasOwned = priorWsSkills.has(name) || priorWsDisabledSkills.has(name);
            const destLst = fs.lstatSync(dest, { throwIfNoEntry: false });
            if (destLst && !wasOwned && !wroteThis(name, dest)) {
              skippedSkills.push(name);
              continue;
            }
            assertWorkspaceContained(dest);
            if (destLst && wasOwned && !wroteThis(name, dest)) {
              const recD = priorWsSkillDigests[name];
              const slotV = ocSlotDigestV(name);
              if (recD && !matchesRecordedDigest(dest, recD, { digestVersion: slotV }).ok) {
                keptEditedSkills.push(name);
                preservedSkillDigests[name] = recD;
                if (slotV !== FOLDER_HOST_DIGEST_V2) preservedV1Slots[name] = 1;
                continue;
              }
            }
            toWriteSkills.push(name);
            touchOwned(dest);
          }
          const toRemoveSkills = [];
          for (const name of [...new Set([...plan.remove, ...disabledSet])].filter((n) => priorWsSkills.has(n))) {
            const dest = path.join(wsSkills, name);
            const destLst = fs.lstatSync(dest, { throwIfNoEntry: false });
            if (destLst) {
              const recD = priorWsSkillDigests[name];
              const slotV = ocSlotDigestV(name);
              if (recD && !matchesRecordedDigest(dest, recD, { digestVersion: slotV }).ok) {
                keptEditedSkills.push(name);
                preservedSkillDigests[name] = recD;
                if (slotV !== FOLDER_HOST_DIGEST_V2) preservedV1Slots[name] = 1;
                continue;
              }
            }
            toRemoveSkills.push(name);
          }
          const preservedDisabledSkills = [...new Set([...priorWsSkills, ...priorWsDisabledSkills])]
            .filter((name) => disabledSet.has(name) && !plan.remove.includes(name))
            .sort();
          for (const name of toRemoveSkills) touchOwned(path.join(wsSkills, name));
          for (const rel of ownedLibToWrite.keys()) touchOwned(path.join(wsLib, rel));
          for (const rel of priorWsLibFiles) if (!libFiles.has(rel)) touchOwned(path.join(wsLib, rel));
          for (const rel of ownedConfigToWrite.keys()) touchOwned(path.join(wsConfig, rel));
          for (const rel of priorWsConfigFiles) if (!configFiles.has(rel)) touchOwned(path.join(wsConfig, rel));

          journal.touch(paths.state);
          say('sync ' + toWriteSkills.length + ' managed skills, lib/ (' + ownedLibToWrite.size + ' files), and config/ (' + ownedConfigToWrite.size + ' files) into standalone OpenClaw workspace ' + openclawStandaloneWorkspace + ' (gateway config and unrelated workspace files untouched)');
          if (dry) return;

          journal.data.openclaw_standalone_workspace = openclawStandaloneWorkspace;
          journal.data.openclaw_standalone_workspaces = [...new Set([...(journal.data.openclaw_standalone_workspaces ?? []), path.resolve(openclawStandaloneWorkspace)])];
          journal.save();

          fs.mkdirSync(wsSkills, { recursive: true });
          const nextSkillDigests = { ...preservedSkillDigests };
          for (const name of toWriteSkills) {
            const src = path.join(paths.skills, name);
            const dest = path.join(wsSkills, name);
            written[name] = null;
            journal.data.openclaw_workspace_written = written;
            journal.save();
            fs.rmSync(dest, { recursive: true, force: true });
            fs.cpSync(src, dest, { recursive: true, dereference: true });
            const d = skillDirDigestV2(dest);
            written[name] = d;
            journal.save();
            if (d) nextSkillDigests[name] = d;
          }
          if (keptEditedSkills.length) {
            log('Kept locally modified OpenClaw workspace skill(s) instead of overwriting them: ' + [...new Set(keptEditedSkills)].sort().join(', ') + '.');
          }
          for (const name of toRemoveSkills) {
            fs.rmSync(path.join(wsSkills, name), { recursive: true, force: true });
          }
          const nextLibDigests = {};
          for (const [rel, srcFile] of ownedLibToWrite) {
            const destFile = path.join(wsLib, rel);
            fs.mkdirSync(path.dirname(destFile), { recursive: true });
            const buf = fs.readFileSync(srcFile);
            fs.writeFileSync(destFile, buf);
            nextLibDigests[rel] = sha256(buf);
          }
          for (const rel of priorWsLibFiles) {
            if (!libFiles.has(rel)) {
              const p = path.join(wsLib, rel);
              const recD = priorWsLibDigests[rel];
              if (!recD || (fs.existsSync(p) && sha256(fs.readFileSync(p)) === recD)) fs.rmSync(p, { force: true });
            }
          }
          const nextConfigDigests = {};
          for (const [rel, srcFile] of ownedConfigToWrite) {
            const destFile = path.join(wsConfig, rel);
            fs.mkdirSync(path.dirname(destFile), { recursive: true });
            const buf = fs.readFileSync(srcFile);
            fs.writeFileSync(destFile, buf);
            nextConfigDigests[rel] = sha256(buf);
          }
          for (const rel of priorWsConfigFiles) {
            if (!configFiles.has(rel)) {
              const p = path.join(wsConfig, rel);
              const recD = priorWsConfigDigests[rel];
              if (!recD || (fs.existsSync(p) && sha256(fs.readFileSync(p)) === recD)) fs.rmSync(p, { force: true });
            }
          }

          const liveState = readJson(paths.state);
          for (const name of skippedSkills) {
            if (liveState.skills?.[name]) {
              const lo = new Set(liveState.skills[name].left_out ?? []);
              lo.add('openclaw');
              liveState.skills[name].left_out = [...lo].sort();
            }
          }
          liveState.harnesses.openclaw = {
            ...(liveState.harnesses.openclaw ?? {}),
            digest_v: FOLDER_HOST_DIGEST_V2,
            standalone_workspace: openclawStandaloneWorkspace,
            workspace_skills: [...new Set([...toWriteSkills, ...keptEditedSkills])].sort(),
            workspace_skill_digests: nextSkillDigests,
            ...(Object.keys(preservedV1Slots).length ? { workspace_skill_digest_v1: preservedV1Slots } : {}),
            workspace_disabled_skills: preservedDisabledSkills,
            workspace_lib_files: [...ownedLibToWrite.keys()].sort(),
            workspace_lib_digests: nextLibDigests,
            workspace_config_files: [...ownedConfigToWrite.keys()].sort(),
            workspace_config_digests: nextConfigDigests,
          };
          if (!Object.keys(preservedV1Slots).length) delete liveState.harnesses.openclaw.workspace_skill_digest_v1;
          writeJson(paths.state, liveState, 0o600);
        } finally {
          fs.rmSync(stageLib, { recursive: true, force: true });
        }
      });

      if (onOpenclaw && openclawMode === 'gbrain') await journal.step('openclaw-register', async () => {
        const fix = 'install.mjs --resume';
        const current = openclaw.readExtraDirs(env, fix);
        const pending = journal.data.openclaw_config;
        if (openclaw.listsFolder(env, current, paths.skills)) {
          if (pending && !pending.applied && !pending.declined && JSON.stringify(current) === JSON.stringify(pending.after)) { pending.applied = true; journal.save(); }
          return;
        }
        const change = openclaw.registration(current, paths.skills);
        if (opts.configPlan) {
          planned = change;
          log(JSON.stringify(change));
          if (!dry) { journal.data.openclaw_plan = change; journal.save(); }
          return;
        }
        say('add ' + paths.skills + ' to the end of OpenClaw\'s ' + openclaw.EXTRA_DIRS + ': ' + change.command);
        if (dry) return;
        journal.data.openclaw_config = change;
        journal.save();
        try { openclaw.register(env, change, fix); } catch (e) {
          if (e.declined) { change.declined = true; journal.save(); }
          throw e;
        }
        change.applied = true;
        journal.save();
      });
      planned ??= journal.data.openclaw_plan ?? journal.data.openclaw_plugin_plan ?? null;

      if (!onGrokBot && priorGrokBot && priorGrokBot.workflows_dir) await journal.step('grok-bot-detach', async () => {
        say('detach dropped harness grok-bot from ' + priorGrokBot.workflows_dir);
        if (dry) return;
        const extParent = path.dirname(path.resolve(priorGrokBot.workflows_dir));
        const slotPaths = Object.keys(priorGrokBot.installed ?? {}).sort().map((s) => path.join(priorGrokBot.workflows_dir, s));
        for (const p of slotPaths) journal.touch(p, { externalRestoreParent: extParent });
        const detRes = grokBot.detachGrokBot(priorGrokBot, { fullUninstall: false, dryRun: false });
        for (const r of detRes.removed) journal.stamp(r.path);
        for (const s of detRes.alreadyMissing) journal.stamp(path.join(priorGrokBot.workflows_dir, s));
        if (detRes.keptEdited.length || (!detRes.ok && detRes.remainingRecord)) {
          journal.touch(paths.state);
          const st = readJson(paths.state);
          if (detRes.keptEdited.length) {
            st.preserved_grok_bot = grokBot.mergePreservedGrokBotRecord(st.preserved_grok_bot, priorGrokBot, detRes.keptEdited);
            log('Preserved locally edited Grok Bot workflow(s) in ' + priorGrokBot.workflows_dir + ': ' + detRes.keptEdited.map((x) => x.slug).join(', ') + '.');
          }
          if (!detRes.ok && detRes.remainingRecord) {
            st.pending_detach ??= {};
            st.pending_detach['grok-bot'] = detRes.remainingRecord;
            log('Note: could not detach all Grok Bot workflows; recorded remaining slots as pending_detach so gskills uninstall can clean them up later.');
          }
          writeJson(paths.state, st, 0o600);
        }
      });

      if (onGrokBot) await journal.step('grok-bot-sync', async () => {
        const livePlan = dry
          ? grokBotPlan
          : grokBot.planGrokBotSync({
              catalog,
              brainModes: allBrainModes,
              sets,
              setOfFn: setOf,
              selectedSets: grokBotSelectedSets,
              disabledSet,
              extraReserved: grokBotExtraReserved,
              withBrain: effectiveWithBrain,
              adapter: grokBotAdapter,
              workflowsDir: grokBotTarget.abs,
              workflowsDirReal: grokBotTarget.real,
              priorGrokBot: grokBotSyncPrior,
              priorIntents: journal.data.folder_host_intents ?? null,
              paths,
              srcDir,
              dryRun: false,
              installedInPathsSkills: new Set(installedNames()),
              takeUpstreamSkills: new Set(opts.takeUpstreamSkills),
              conflict: opts.conflict,
              env,
            });
        say('sync ' + (livePlan.counts.install + livePlan.counts.update) + ' Grok Bot workflow(s) into ' + grokBotTarget.abs + ' (install: ' + livePlan.counts.install + ', update: ' + livePlan.counts.update + ', unchanged: ' + livePlan.counts.unchanged + ', remove: ' + livePlan.counts.remove + ', skip: ' + livePlan.counts.skip + ')');
        if (dry) return;
        const gbState = grokBot.applyGrokBotPlan(livePlan, {
          paths,
          journal,
          priorGrokBot: grokBotSyncPrior,
          adapter: grokBotAdapter,
          extraReserved: grokBotExtraReserved,
          selectedSets: grokBotSelectedSets,
          log,
        });
        journal.touch(paths.state);
        const st = readJson(paths.state);
        st.harnesses = { ...(st.harnesses ?? {}), 'grok-bot': { version: harnesses['grok-bot'], ...gbState } };
        const nextPreserved = grokBot.pruneAdoptedPreservedGrokBot(st.preserved_grok_bot, gbState.workflows_dir, gbState.installed, gbState.workflows_dir_real);
        if (nextPreserved) st.preserved_grok_bot = nextPreserved;
        else delete st.preserved_grok_bot;
        writeJson(paths.state, st, 0o600);
      });

      const localStateRoot = gskillsStateRoot(env, paths.home);
      if (localResolver) await journal.step('standalone-index', async () => {
        const previewState = dry ? { harnesses: runtimeHarnesses } : readJson(paths.state, {});
        for (const h of Object.keys(harnesses)) {
          if ((h === 'gemini' || h === 'pi') && opts.configPlan && !previewState?.harnesses?.[h]) continue;
          const catalog = catalogFor(h, previewState);
          if (!catalog) continue;
          const hRt = resolverRuntime(paths, previewState, env, h);
          journal.touch(path.join(hRt.paths.stateRoot, 'skill-index', catalog));
          say('build the local skill index for ' + h + ' (' + catalog + ')');
          if (!dry) await indexStandalone(paths, readJson(paths.state), h, standaloneDirs(paths, env, h), env);
        }
      });
      if (!localResolver && onOpenclaw && openclawResolverOnly) await journal.step('openclaw-local-index', async () => {
        const previewState = dry ? { harnesses: runtimeHarnesses } : readJson(paths.state);
        const ocRt = resolverRuntime(paths, previewState, env, 'openclaw');
        journal.touch(ocRt.paths.configFile);
        journal.touch(path.join(ocRt.paths.stateRoot, 'skill-index', 'openclaw-user'));
        journal.touch(paths.state);
        say('build the local OpenClaw resolver skill index');
        if (!dry) {
          const liveState = readJson(paths.state);
          const cfgState = { ...liveState, harnesses: { openclaw: liveState.harnesses.openclaw } };
          configureStandalone(ocRt, cfgState, { pins: {}, session_start: {} });
          liveState.standalone_config_digest = cfgState.standalone_config_digest;
          if (cfgState.keep_resolver_config) liveState.keep_resolver_config = true;
          writeJson(paths.state, liveState, 0o600);
          await indexStandalone(paths, { ...liveState, resolver_state_root: ocRt.paths.stateRoot }, 'openclaw', standaloneDirs(paths, env, 'openclaw'), env);
        }
      });
      const mixedLocalHarnesses = !localResolver && !opts.configPlan ? ['gemini', 'pi'].filter((h) => harnesses[h]) : [];
      if (mixedLocalHarnesses.length) await journal.step('local-resolver-only-index', async () => {
        journal.touch(path.join(localStateRoot, 'config.json'));
        journal.touch(paths.state);
        for (const h of mixedLocalHarnesses) {
          const catalog = catalogFor(h);
          journal.touch(path.join(localStateRoot, 'skill-index', catalog));
        }
        say('build the isolated local skill index under ' + localStateRoot + ' for ' + mixedLocalHarnesses.join(', '));
        if (!dry) {
          const liveState = readJson(paths.state);
          const localCfgPath = path.join(localStateRoot, 'config.json');
          const prevDoc = readJson(localCfgPath, {});
          const prevHarnesses = Array.isArray(prevDoc?.skills?.resolver?.harnesses) ? prevDoc.skills.resolver.harnesses : [];
          const mergedHarnesses = Object.fromEntries([...new Set([...prevHarnesses, ...mixedLocalHarnesses])].map((h) => [h, liveState.harnesses?.[h] ?? { resolver_only: true }]));
          const localRt = resolverRuntime(paths, liveState, env, mixedLocalHarnesses[0]);
          const cfgTarget = { ...liveState, harnesses: mergedHarnesses };
          configureStandalone(localRt, cfgTarget, { pins: {}, session_start: {} });
          liveState.local_resolver_state_root = localStateRoot;
          if (cfgTarget.standalone_config_digest) liveState.standalone_config_digest = cfgTarget.standalone_config_digest;
          if (cfgTarget.keep_resolver_config) liveState.keep_resolver_config = true;
          writeJson(paths.state, liveState, 0o600);
          for (const h of mixedLocalHarnesses) {
            await indexStandalone(paths, { ...liveState, resolver_state_root: localStateRoot }, h, standaloneDirs(paths, env, h), env);
          }
        }
      });
      if (!localResolver && museResolverOnly) await journal.step('muse-local-index', async () => {
        const previewState = dry ? { harnesses: runtimeHarnesses } : readJson(paths.state);
        const museRt = resolverRuntime(paths, previewState, env, 'muse');
        journal.touch(museRt.paths.configFile);
        journal.touch(path.join(museRt.paths.stateRoot, 'skill-index', muse.CATALOG));
        journal.touch(paths.state);
        say('build the local Muse Code skill index (' + muse.CATALOG + ')');
        if (!dry) {
          const liveState = readJson(paths.state);
          const prevDoc = readJson(museRt.paths.configFile, {});
          const prevHarnesses = Array.isArray(prevDoc?.skills?.resolver?.harnesses) ? prevDoc.skills.resolver.harnesses : [];
          const localNames = [...new Set([
            ...prevHarnesses,
            ...(liveState.harnesses?.muse?.resolver_only ? ['muse'] : []),
            ...(liveState.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback' ? ['hermes'] : []),
          ])];
          const localHarnesses = Object.fromEntries(localNames.map((h) => [h, liveState.harnesses?.[h] ?? { resolver_only: true }]));
          const cfgState = { ...liveState, harnesses: localHarnesses };
          configureStandalone(museRt, cfgState, { pins: {}, session_start: {} });
          liveState.local_resolver_state_root = museRt.paths.stateRoot;
          if (cfgState.standalone_config_digest) liveState.standalone_config_digest = cfgState.standalone_config_digest;
          if (cfgState.keep_resolver_config) liveState.keep_resolver_config = true;
          writeJson(paths.state, liveState, 0o600);
          await indexStandalone(paths, { ...liveState, resolver_state_root: museRt.paths.stateRoot }, 'muse', standaloneDirs(paths, env, 'muse'), env);
        }
      });
      if (!localResolver && (hermesInstallResult?.needsLocalHermesIndex || (!dry && readJson(paths.state, {})?.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback'))) await journal.step('hermes-local-index', async () => {
        const previewState = dry ? { harnesses: runtimeHarnesses } : readJson(paths.state);
        const hermesRt = resolverRuntime(paths, previewState, env, 'hermes');
        journal.touch(hermesRt.paths.configFile);
        journal.touch(path.join(hermesRt.paths.stateRoot, 'skill-index', hermes.CATALOG));
        journal.touch(paths.state);
        say('build the local Hermes fallback skill index');
        if (!dry) {
          const liveState = readJson(paths.state);
          const prevDoc = readJson(hermesRt.paths.configFile, {});
          const prevHarnesses = Array.isArray(prevDoc?.skills?.resolver?.harnesses) ? prevDoc.skills.resolver.harnesses : [];
          const localNames = [...new Set([
            ...prevHarnesses,
            ...(liveState.harnesses?.muse?.resolver_only ? ['muse'] : []),
            'hermes',
          ])];
          const mergedHarnesses = Object.fromEntries(localNames.map((h) => [h, liveState.harnesses?.[h] ?? { resolver_only: true }]));
          const hermesCfgTarget = { ...liveState, harnesses: mergedHarnesses };
          configureStandalone(hermesRt, hermesCfgTarget, { pins: {}, session_start: {} });
          liveState.local_resolver_state_root = hermesRt.paths.stateRoot;
          if (hermesCfgTarget.standalone_config_digest) liveState.standalone_config_digest = hermesCfgTarget.standalone_config_digest;
          if (hermesCfgTarget.keep_resolver_config) liveState.keep_resolver_config = true;
          writeJson(paths.state, liveState, 0o600);
          await indexStandalone(paths, { ...liveState, resolver_state_root: hermesRt.paths.stateRoot }, 'hermes', standaloneDirs(paths, env, 'hermes'), env);
        }
      });
      if (!onOpenclaw && !localResolver && hasGbrainSetup) await journal.step('session-budget', async () => {
        journal.touch(paths.gbrainConfig);
        journal.touch(paths.state);
        const key = 'skills.resolver.session_token_budget';
        if (dry) { say('set GBrain\'s ' + key + ' to ' + SESSION_BUDGET + ' unless you have set it'); return; }
        if (gb.configGet(key) !== undefined) return;
        say('set GBrain\'s ' + key + ' to ' + SESSION_BUDGET + ' (GBrain\'s default of 2000 runs out part way through a long session)');
        writeJson(paths.state, { ...readJson(paths.state), session_budget_set: true }, 0o600);
        gb.configSet(key, String(SESSION_BUDGET));
      });

      await journal.step('level', async () => {
        if ((!onOpenclaw && (hasLevelsHarness || museResolverOnly)) || (onOpenclaw && openclawResolverOnly && localResolver)) journal.touch(runtime.paths.configFile);
        journal.touch(paths.state);
        if (hasLevelsHarness || onOpenclaw) {
          say('set initiative level ' + level + ' (' + levels.levels[String(level)].name + '): ' + (localResolver ? 'local' : 'GBrain') + ' pins and the session-start list');
          if (!dry) applyLevel(paths, readJson(paths.state), levels, level, gb, env);
        } else {
          const hasLocalResolverOnly = localResolver && ((!opts.configPlan && (harnesses.gemini || harnesses.pi)) || museResolverOnly);
          if (hasLocalResolverOnly) journal.touch(path.join(localStateRoot, 'config.json'));
          say('record initiative level ' + level + ' (' + levels.levels[String(level)].name + (hasLocalResolverOnly ? ', Level 0 resolver-only hooks' : ', Level 0 plugin hosts have no hooks') + ')');
          if (!dry) {
            const st = readJson(paths.state);
            st.level = level;
            st.pins = Object.fromEntries(Object.keys(st.harnesses ?? {}).map((h) => [h, []]));
            st.session_start = Object.fromEntries(Object.keys(st.harnesses ?? {}).map((h) => [h, []]));
            if (hasLocalResolverOnly) {
              const localH = st.harnesses?.gemini ? 'gemini' : (st.harnesses?.pi ? 'pi' : 'muse');
              const localRt = resolverRuntime(paths, st, env, localH);
              configureStandalone(localRt, st, { pins: {}, session_start: {} });
            }
            writeJson(paths.state, st, 0o600);
          }
        }
      });

      const legacyMigrateRec = journal.data.openclaw_legacy_migrate ?? (priorOcLegacyBulk ? priorOc : null);
      if (onOpenclaw && openclawResolverOnly && !opts.configPlan && legacyMigrateRec?.standalone_workspace) {
        await journal.step('openclaw-legacy-migrate', async () => {
          journal.touch(paths.state);
          say('migrate legacy bulk OpenClaw workspace ' + legacyMigrateRec.standalone_workspace + ' (removing unedited managed copies while preserving user-edited skills and their lib/ + config/ helpers)');
          if (dry) return;
          const mig = migrateLegacyBulkWorkspace(legacyMigrateRec.standalone_workspace, legacyMigrateRec, { journal, dryRun: false, log });
          const liveState = readJson(paths.state);
          const nextOc = { ...(liveState.harnesses?.openclaw ?? {}) };
          if (mig.keptEditedSkills.length === 0) {
            if (openclawMode !== 'meta-skill') delete nextOc.standalone_workspace;
            delete nextOc.workspace_skills;
            delete nextOc.workspace_skill_digests;
            delete nextOc.workspace_skill_digest_v1;
            delete nextOc.workspace_disabled_skills;
            delete nextOc.workspace_lib_files;
            delete nextOc.workspace_lib_digests;
            delete nextOc.workspace_config_files;
            delete nextOc.workspace_config_digests;
          } else {
            nextOc.workspace_skills = mig.keptEditedSkills;
            nextOc.migrated_kept_skills = mig.keptEditedSkills;
          }
          liveState.harnesses.openclaw = nextOc;
          writeJson(paths.state, liveState, 0o600);
        });
      }

      if (onOpenclaw && openclawMode !== 'plugin' && priorOc?.plugin_id) {
        await journal.step('openclaw-plugin-detach', async () => {
          if (opts.configPlan) {
            const detachCmds = [
              'openclaw plugins uninstall ' + OPENCLAW_PLUGIN_ID + ' --force --keep-files',
              'openclaw config unset plugins.entries.' + OPENCLAW_PLUGIN_ID,
            ];
            const detachPlan = {
              mode: 'openclaw-plugin-detach',
              plugin_id: OPENCLAW_PLUGIN_ID,
              plugin_path: priorOc.plugin_dir ?? priorOc.plugin_path ?? path.join(paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID),
              commands: detachCmds,
            };
            planned = planned
              ? { ...planned, commands: [...detachCmds, ...(planned.commands ?? (planned.command ? [planned.command] : []))] }
              : detachPlan;
            if (!dry) { journal.data.openclaw_plugin_plan = detachPlan; journal.save(); }
            log(JSON.stringify(detachPlan));
            return;
          }
          journal.touch(paths.state);
          say('detach prior linked ' + OPENCLAW_PLUGIN_ID + ' OpenClaw plugin');
          if (dry) return;
          const snap = snapshotOpenclawPluginForDetach(paths, env, priorOc);
          let detachOpId = null;
          if (snap.existed) {
            detachOpId = journal.recordOp({
              kind: 'openclaw_plugin_detach',
              harness: 'openclaw',
              target: snap.pluginDirReal,
              before: snap,
              applied: null,
              meta: { state_dir: snap.stateDir },
            });
          }
          const det = detachOpenclawPlugin(paths, env, priorOc, { force: opts.force, log });
          if (!det.ok) {
            throw new GskillsError(
              'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
              'Could not detach prior linked OpenClaw plugin ' + OPENCLAW_PLUGIN_ID + ' before switching delivery modes: ' + (det.reason ?? 'detach failed'),
              {
                side: det.modifiedFiles?.length || det.unsafeSymlinks?.length ? 'none' : 'partial',
                context: {
                  step: 'openclaw-plugin-detach',
                  plugin_dir: priorOc.plugin_dir ?? priorOc.plugin_path ?? null,
                  modified_files: det.modifiedFiles ?? [],
                  unsafe_symlinks: det.unsafeSymlinks ?? [],
                },
                fix: det.fix ?? ('Run openclaw plugins uninstall ' + OPENCLAW_PLUGIN_ID + ' --force, or re-run with --force to replace modified plugin files.'),
              },
            );
          }
          if (detachOpId) journal.commitOp(detachOpId, { applied: { detached: true } });
          const liveState = readJson(paths.state);
          const nextOc = { ...(liveState.harnesses?.openclaw ?? {}) };
          delete nextOc.plugin_id;
          delete nextOc.plugin_path;
          delete nextOc.plugin_dir;
          delete nextOc.bundle_sha256;
          delete nextOc.live_bundle_sha256;
          delete nextOc.plugin_file_digests;
          delete nextOc.managed_files;
          delete nextOc.pending_restart;
          delete nextOc.allow_entry_added;
          liveState.harnesses.openclaw = nextOc;
          writeJson(paths.state, liveState, 0o600);
          try { pruneResolverBundles(paths, { state: liveState, journal: journal.data }); } catch {}
        });
      }

      const priorMetaWsCheck = priorOc?.standalone_workspace ?? (priorOc?.meta_skill_file || priorOc?.meta_skill_path
        ? path.dirname(path.dirname(path.dirname(priorOc.meta_skill_file ?? priorOc.meta_skill_path)))
        : null);
      const metaWorkspaceChanged = Boolean(
        openclawMode === 'meta-skill' &&
        openclawStandaloneWorkspace &&
        priorMetaWsCheck &&
        openclaw.realPath(path.resolve(priorMetaWsCheck)) !== openclaw.realPath(path.resolve(openclawStandaloneWorkspace)),
      );
      if (onOpenclaw && (openclawMode !== 'meta-skill' || metaWorkspaceChanged) && (priorOc?.meta_skill_file || priorOc?.meta_skill_path)) {
        await journal.step('openclaw-meta-skill-detach', async () => {
          const priorMetaWs = priorOc.standalone_workspace ?? path.dirname(path.dirname(path.dirname(priorOc.meta_skill_file ?? priorOc.meta_skill_path)));
          const priorMetaFile = priorOc.meta_skill_file ?? priorOc.meta_skill_path ?? path.join(path.resolve(priorMetaWs), 'skills', 'gskills', 'SKILL.md');
          if (opts.configPlan) {
            say('plan-only: keeping existing OpenClaw stdin meta-skill at ' + priorMetaFile + ' until live switch');
            return;
          }
          journal.touch(paths.state);
          say('remove prior OpenClaw stdin meta-skill at ' + priorMetaFile);
          if (dry) return;
          const priorMetaBefore = (() => {
            try {
              const st = fs.lstatSync(priorMetaFile, { throwIfNoEntry: false });
              return st && !st.isSymbolicLink() && st.isFile() ? fs.readFileSync(priorMetaFile, 'utf8') : null;
            } catch {
              return null;
            }
          })();
          let detachMetaOpId = null;
          if (typeof priorMetaBefore === 'string') {
            detachMetaOpId = journal.recordOp({
              kind: 'workspace_meta_skill',
              harness: 'openclaw',
              target: priorMetaFile,
              before: priorMetaBefore,
              applied: null,
              meta: { workspace: priorMetaWs, meta_dir: path.dirname(priorMetaFile), detached: true },
            });
          }
          const det = detachOpenclawMetaSkill(priorMetaWs, priorOc, { force: opts.force });
          if (!det.ok) {
            throw new GskillsError(
              'GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED',
              'Could not remove prior OpenClaw stdin meta-skill before switching delivery modes: ' + (det.reason ?? 'detach failed'),
              {
                side: 'none',
                context: {
                  step: 'openclaw-meta-skill-detach',
                  meta_skill_file: priorMetaFile,
                },
                fix: 'Revert or remove your edits to ' + priorMetaFile + ', or re-run with --force.',
              },
            );
          }
          if (detachMetaOpId) journal.commitOp(detachMetaOpId, { applied: null, digest: null });
          const liveState = readJson(paths.state);
          const nextOc = { ...(liveState.harnesses?.openclaw ?? {}) };
          delete nextOc.meta_skill_path;
          delete nextOc.meta_skill_file;
          delete nextOc.meta_skill_digest;
          delete nextOc.meta_skill_tokens;
          liveState.harnesses.openclaw = nextOc;
          writeJson(paths.state, liveState, 0o600);
        });
      }

      if (onOpenclaw && openclawMode === 'plugin') {
        await journal.step('openclaw-plugin', async () => {
          const pluginDir = path.join(paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID);
          if (opts.configPlan) {
            const pre = preflightOpenclawPlugin(paths, env, ocState, { openclawVersion: harnesses.openclaw ?? 'unknown' });
            let stagedPath = pre.pluginDirReal;
            let priorFilesPresent = false;
            if (!dry) {
              priorFilesPresent = OPENCLAW_PLUGIN_FILES.every((name) => fs.existsSync(path.join(pluginDir, name)));
              journal.touch(paths.state);
              for (const name of OPENCLAW_PLUGIN_FILES) {
                journal.touch(path.join(pluginDir, name), { removeEmptyParent: true });
              }
              const bundle = ensureResolverBundle(paths, { coreDir: path.join(paths.app, 'lib', 'core') });
              const liveStateForPlan = readJson(paths.state, {});
              const curOcBeforePlan = liveStateForPlan?.harnesses?.openclaw ?? priorOc ?? null;
              const ocStateRootPlan = resolverRuntime(paths, liveStateForPlan, env, 'openclaw').paths.stateRoot;
              const staged = stageOpenclawPlugin(paths, env, {
                stateDir: ocState,
                stateRoot: ocStateRootPlan,
                bundle,
                gskillsVersion: manifest.version,
                openclawVersion: harnesses.openclaw ?? 'unknown',
                priorRec: curOcBeforePlan?.staged_plugin_plan ?? priorOc ?? null,
                force: opts.force,
              });
              stagedPath = staged.pluginDirReal;
              for (const name of OPENCLAW_PLUGIN_FILES) {
                journal.stamp(path.join(staged.pluginDirReal, name), staged.fileDigests[name]);
              }
              const liveState = readJson(paths.state);
              const curOc = liveState.harnesses?.openclaw ?? {};
              const hasActiveOtherDelivery = Boolean(curOc.meta_skill_only || priorOcMetaSkill || priorOcLegacyBulk);
              if (hasActiveOtherDelivery) {
                liveState.harnesses.openclaw = {
                  ...curOc,
                  staged_plugin_plan: {
                    plugin_id: OPENCLAW_PLUGIN_ID,
                    plugin_path: staged.pluginDirReal,
                    plugin_dir: staged.pluginDirReal,
                    bundle_sha256: bundle.sha256,
                    plugin_file_digests: staged.fileDigests,
                    managed_files: [...OPENCLAW_PLUGIN_FILES],
                  },
                };
              } else {
                liveState.harnesses.openclaw = {
                  ...curOc,
                  resolver_only: true,
                  openclaw_mode: 'plugin',
                  openclaw_delivery: 'plugin',
                  meta_skill_only: false,
                  catalog: 'openclaw-user',
                  plugin_id: OPENCLAW_PLUGIN_ID,
                  plugin_path: staged.pluginDirReal,
                  plugin_dir: staged.pluginDirReal,
                  bundle_sha256: bundle.sha256,
                  plugin_file_digests: staged.fileDigests,
                  managed_files: [...OPENCLAW_PLUGIN_FILES],
                  config_plan: true,
                };
              }
              writeJson(paths.state, liveState, 0o600);
            }
            planned = {
              mode: 'openclaw-plugin',
              plugin_id: OPENCLAW_PLUGIN_ID,
              plugin_path: stagedPath,
              commands: [
                'openclaw plugins install --link ' + shellQuote(stagedPath) + ' --force --accept-capabilities',
                'openclaw plugins enable ' + OPENCLAW_PLUGIN_ID,
                'openclaw config set plugins.entries.' + OPENCLAW_PLUGIN_ID + '.hooks.allowConversationAccess true',
                ...(pre.needsAllowAppend
                  ? ['openclaw config set plugins.allow ' + shellQuote(JSON.stringify([...pre.priorAllow, OPENCLAW_PLUGIN_ID])) + ' --strict-json --expect-current-json ' + shellQuote(JSON.stringify(pre.priorAllow))]
                  : []),
                'openclaw plugins inspect ' + OPENCLAW_PLUGIN_ID + ' --runtime --json',
              ],
            };
            if (!dry) {
              journal.data.openclaw_plugin_plan = {
                ...planned,
                state_dir: ocState,
                prior_registered: Boolean(pre.alreadyRegistered),
                prior_files_present: Boolean(priorFilesPresent),
                prior_enabled: pre.priorEnabled,
                prior_allow_conversation_access: pre.priorAllowConversationAccess,
                allow_entry_added: Boolean(pre.needsAllowAppend),
                prior_allow: pre.needsAllowAppend ? [...pre.priorAllow] : null,
              };
              journal.save();
            }
            log(JSON.stringify(planned));
            return;
          }
          journal.touch(paths.state);
          say('stage and register linked OpenClaw plugin ' + OPENCLAW_PLUGIN_ID + ' at ' + pluginDir);
          if (dry) return;
          const liveState = readJson(paths.state);
          const bundle = ensureResolverBundle(paths, { coreDir: path.join(paths.app, 'lib', 'core') });
          const ocStateRootLive = resolverRuntime(paths, liveState, env, 'openclaw').paths.stateRoot;
          const res = await installOpenclawPlugin(paths, env, {
            stateDir: ocState,
            stateRoot: ocStateRootLive,
            bundle,
            journal,
            priorState,
            gskillsVersion: manifest.version,
            openclawVersion: harnesses.openclaw ?? 'unknown',
            force: opts.force,
            dryRun: false,
            log,
          });
          const nextOc = {
            ...(liveState.harnesses?.openclaw ?? {}),
            resolver_only: true,
            openclaw_mode: 'plugin',
            openclaw_delivery: 'plugin',
            meta_skill_only: false,
            catalog: 'openclaw-user',
            plugin_id: OPENCLAW_PLUGIN_ID,
            plugin_path: res.pluginDir,
            plugin_dir: res.pluginDir,
            bundle_sha256: res.bundleSha256,
            live_bundle_sha256: res.liveBundleSha256,
            ...(res.previousBundleSha256 ? { previous_bundle_sha256: res.previousBundleSha256 } : {}),
            ...(res.retainedBundleSha256s?.length ? { retained_bundle_sha256s: res.retainedBundleSha256s } : {}),
            pending_restart: Boolean(res.pendingRestart),
            allow_entry_added: Boolean(res.allowEntryAdded),
            plugin_file_digests: res.fileDigests,
            managed_files: [...OPENCLAW_PLUGIN_FILES],
          };
          if (!res.previousBundleSha256) delete nextOc.previous_bundle_sha256;
          if (!res.retainedBundleSha256s?.length) delete nextOc.retained_bundle_sha256s;
          delete nextOc.staged_plugin_plan;
          delete nextOc.config_plan;
          liveState.harnesses.openclaw = nextOc;
          writeJson(paths.state, liveState, 0o600);
          try { pruneResolverBundles(paths, { state: liveState, journal: journal.data }); } catch {}
        });
      }

      if (onOpenclaw && openclawMode === 'meta-skill' && openclawStandaloneWorkspace) {
        await journal.step('openclaw-meta-skill', async () => {
          const metaPath = path.join(path.resolve(openclawStandaloneWorkspace), 'skills', 'gskills', 'SKILL.md');
          if (opts.configPlan) {
            say('plan-only: keeping existing OpenClaw delivery untouched; run without --config-plan to write ' + metaPath);
            return;
          }
          journal.touch(paths.state);
          say('install the ~87-token stdin meta-skill at ' + metaPath + ' (zero openclaw.json edits)');
          if (dry) return;
          journal.data.openclaw_standalone_workspace = openclawStandaloneWorkspace;
          journal.data.openclaw_standalone_workspaces = [...new Set([...(journal.data.openclaw_standalone_workspaces ?? []), path.resolve(openclawStandaloneWorkspace)])];
          journal.data.openclaw_standalone_targets = [...new Set([...(journal.data.openclaw_standalone_targets ?? []), metaPath])];
          journal.save();
          const liveState = readJson(paths.state);
          const gskillsCmd = path.join(paths.bunBin, 'gskills');
          const res = installOpenclawMetaSkill(openclawStandaloneWorkspace, gskillsCmd, { env, stateDir: ocState, journal, priorOc, force: opts.force, dryRun: false, log });
          const nextMetaOc = {
            ...(liveState.harnesses?.openclaw ?? {}),
            resolver_only: true,
            openclaw_mode: 'meta-skill',
            openclaw_delivery: 'meta-skill',
            meta_skill_only: true,
            catalog: 'openclaw-user',
            standalone_workspace: openclawStandaloneWorkspace,
            meta_skill_path: res.metaFile,
            meta_skill_file: res.metaFile,
            meta_skill_digest: res.digest,
            meta_skill_tokens: res.tokens,
          };
          delete nextMetaOc.config_plan;
          delete nextMetaOc.planned_standalone_workspace;
          liveState.harnesses.openclaw = nextMetaOc;
          writeJson(paths.state, liveState, 0o600);
        });
      }

      const hasGuardHarness = Object.keys(harnesses).some((h) => getHarness(h)?.guard);
      const hasPriorGuard = Boolean(priorState?.guard?.entries && Object.values(priorState.guard.entries).some((e) => e?.rules?.length || e?.keys?.length));
      if (!onOpenclaw && (hasGuardHarness || hasPriorGuard)) await journal.step('guard', async () => {
        const recorded = readJson(paths.state, {}).guard ?? {};
        const guardIds = listHarnesses({ guard: true }).map((h) => h.id);
        const files = Object.fromEntries(guardIds.map((h) => [h, configPathFor(h, paths)]));
        const kept = (h) => Boolean(harnesses[h] || recorded.entries?.[h]?.rules?.length || recorded.entries?.[h]?.keys?.length || recorded.pending?.[h]);
        const guarded = guardIds.filter(kept);
        const displacedFiles = {
          'claude-code': path.join(paths.gskills, 'guard', 'claude-settings.displaced.json'),
          codex: path.join(paths.gskills, 'guard', 'codex-config.displaced.toml'),
        };
        for (const h of guarded) {
          journal.touch(files[h]);
          journal.touch(displacedFiles[h], { protectUnstamped: true, removeEmptyParent: true });
        }
        journal.touch(paths.state);
        const on = level >= 2 && recorded.mode !== 'off';
        if (on && harnesses['claude-code']) say('make the send, spend, delete and publish tools in ' + path.join(srcDir, 'guard.json') + ' ask first in Claude Code: ask rules in ' + paths.claudeSettings + ' (gskills guard off undoes it)');
        if (on && harnesses.codex) say('make the same tools ask first in Codex: approval_mode = "prompt" entries under each server ' + paths.codexConfig + ' defines, checked with Codex first (gskills guard off undoes it)');
        if (dry) return;
        guardOut = syncGuard(paths, { tableDir: srcDir, versions: harnesses, journal: false, env });
        for (const h of guarded) {
          const r = guardOut.harnesses[h];
          const st = fs.lstatSync(files[h], { throwIfNoEntry: false });
          const nonFile = Boolean(st && (st.isSymbolicLink() || !st.isFile()));
          journal.stamp(files[h], r?.result === 'busy' || nonFile ? BUSY : r?.digest !== undefined ? r.digest : undefined);
          const dst = fs.lstatSync(displacedFiles[h], { throwIfNoEntry: false });
          const dNonFile = Boolean(dst && (dst.isSymbolicLink() || !dst.isFile()));
          journal.stamp(displacedFiles[h], r?.displaced_raced || dNonFile ? BUSY : undefined);
        }
        return !guardOut.failed.length;
      });

      await journal.step('verify', async () => {
        if (dry) return;
        const st = readJson(paths.state);
        const usable = Object.entries(st.harnesses ?? {}).filter(([, r]) => r?.status !== 'failed').map(([h]) => h);
        const plannedOnly = opts.configPlan && ['gemini', 'pi'].some((h) => harnesses[h]);
        if (!usable.length && !plannedOnly) {
          const firstErr = failedAutoHosts.values().next().value;
          throw firstErr ?? new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'No harness finished usable after installation.', {
            side: 'partial',
            fix: 'Fix the harness error above and run install.mjs again.',
          });
        }
        const clash = usable.length ? Object.keys(st.skills).filter((n) => usable.every((h) => hasSkill(existing, n, h) && !st.skills[n]?.left_out?.includes(h))) : [];
        if (clash.length) throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'These skills are installed twice: ' + clash.join(', ') + '.', { fix: 'install.mjs --rollback, then remove the other copies and install again' });
        const hooksFix = opts.resume ? 'install.mjs --rollback, then run the installer again' : 'install.mjs --resume';
        if (harnesses['claude-code'] && !hooksWiredFor('claude-code', paths)) throw new GskillsError('GSKILLS_HOOKS_FAILED', 'gskills\' Claude Code hooks are not in ' + paths.claudeSettings + ' after writing them.', { fix: hooksFix });
        if (harnesses.codex && !hooksWiredFor('codex', paths)) throw new GskillsError('GSKILLS_HOOKS_FAILED', 'gskills\' Codex hooks are missing after writing them.', { fix: hooksFix });
        if (harnesses.gemini && !opts.configPlan && !hooksWiredFor('gemini', paths, st, env)) throw new GskillsError('GSKILLS_HOOKS_FAILED', 'gskills\' Gemini CLI hooks are not in ' + paths.geminiSettings + ' after writing them.', { fix: hooksFix });
        if (harnesses.pi && !opts.configPlan) {
          const piCheck = await pi.runPiExtensionSelfTest(pi.piExtensionIndexPath(paths));
          if (!piCheck.ok) {
            throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Pi resolver extension self-test failed: ' + (piCheck.error ?? piCheck.code ?? 'unknown error') + '.', {
              side: 'partial',
              fix: 'install.mjs --resume   (or install.mjs --rollback)',
              context: { extension_dir: pi.piExtensionDir(paths), code: piCheck.code ?? null },
            });
          }
        }
        try { pruneResolverBundles(paths, { state: st }); } catch {}
      });

      await journal.step('receipt', async () => {
        journal.touch(paths.receipt);
        journal.touch(paths.manifest);
        journal.touch(paths.state);
        say('write the install receipt to ' + paths.receipt + ' and the manifest of what was installed to ' + paths.manifest);
        if (dry) return;
        const st = readJson(paths.state);
        const bySkill = new Map(sourceManifest.skills.map((k) => [k.name, k]));
        const skills = {};
        const source = (name, status) => {
          if (status === 'installed') return { id: 'release' };
          const m = mineNow.get(name);
          const commit = merged.get(name)?.commit ?? (m?.state === 'saved' ? m.commit ?? null : null);
          if (status === 'own') return { id: 'own', commit };
          return { id: 'edited', commit, base: bases.get(name)?.base_digest ?? st.skills?.[name]?.base ?? m?.base_digest ?? null };
        };
        const entry = (name, status) => {
          const rec = { set: bySkill.get(name)?.set ?? null, status, source: source(name, status), release_digest: bySkill.get(name)?.distribution_digest ?? null, installed_digest: installedDigest(path.join(paths.skills, name)) };
          if (st.skills?.[name]?.left_out) rec.left_out = st.skills[name].left_out;
          if (st.skills?.[name]?.kept_after_move) rec.kept_after_move = st.skills[name].kept_after_move;
          skills[name] = rec;
        };
        for (const s of [...plan.add, ...plan.update, ...plan.same]) entry(s.name, 'installed');
        for (const s of plan.keep) entry(s.name, 'kept');
        for (const name of plan.orphan) entry(name, 'kept');
        for (const name of ownSaved) entry(name, 'own');
        for (const s of plan.skipped) skills[s.name] = { set: bySkill.get(s.name)?.set ?? null, status: 'skipped', reason: s.reason, release_digest: bySkill.get(s.name)?.distribution_digest ?? null, installed_digest: null };
        if (fetched && origin.commit_pinned && fs.existsSync(syncPaths(paths, env).stateFile)) {
          updateSyncState(paths, env, (s) => {
            s.config.track_channel_explicit = false;
            return s;
          });
        }
        writeReceipt(paths, {
          id: journal.data.id,
          manifest: sourceManifest,
          manifestRaw: release?.raw,
          runtimeDigest: effectiveRuntimeDigest,
          source: { ...origin, ...(release ? { tag: release.manifest.tag ?? null, release_commit: release.manifest.commit ?? null } : {}), manifest_origin: release ? 'release' : 'derived' },
          gbrain: gbrain.version,
          harnesses: Object.fromEntries(Object.entries(harnesses).filter(([h]) => Boolean(st.harnesses?.[h]) && st.harnesses[h]?.status !== 'failed').map(([h, v]) => [h, v])),
          level: st.level,
          sets: st.sets,
          allSets: st.all_sets,
          skills,
          guardTable: loadTable(srcDir).digest ?? null,
          grokBot: grokBot.buildGrokBotReceiptSummary(st.harnesses?.['grok-bot']),
        });
        writeJson(paths.state, { ...st, receipt_id: journal.data.id }, 0o600);
      });
      if (resolver && localGbrain) await journal.step('openclaw-index', async () => {
        if (planned) return;
        const skillsChanged = !priorState || (plan.add.length + plan.update.length + plan.remove.length + merged.size + plan.setAside.length) > 0;
        const syncSp = syncPaths(paths, env);
        const syncCfg = readSyncState(paths, env).config;
        const freezeActive = Boolean(opts.noOpenclawIndex || effectiveStage1?.noOpenclawIndex || syncCfg.openclaw_index === 'skip' || fs.existsSync(syncSp.freezeOpenclawIndex));
        if (freezeActive) {
          openclawIndexSkipped = true;
          if (!dry && skillsChanged) {
            try { updateSyncState(paths, env, (s) => { s.openclaw_index_pending = true; return s; }); } catch {}
          }
          say('skip GBrain\'s OpenClaw skill resolver refresh (openclaw index freeze/opt-out active)');
          return;
        }
        if (effectiveStage1 && !skillsChanged) {
          say('skip GBrain\'s OpenClaw skill resolver refresh (no installed skills changed)');
          return;
        }
        say('refresh GBrain\'s OpenClaw skill resolver: ' + openclaw.INDEX_COMMAND + ' (the gateway is not restarted)');
        if (dry) return;
        const pending = openclaw.refreshIndex(gbrain.bin, gbrain.env ?? env, { paths, stateDir: ocState });
        if (pending) throw new GskillsError('GSKILLS_OPENCLAW_INDEX_PENDING', '"' + pending.command + '" failed, so GBrain\'s OpenClaw skill resolver does not suggest the skills in ' + paths.skills + ' yet. OpenClaw itself loads them.', { cause: new Error(pending.cause), fix: 'install.mjs --resume   (or run "' + pending.command + '" as the gateway\'s user, with its GBRAIN_HOME)' });
        if (fs.existsSync(syncSp.stateFile)) {
          try { updateSyncState(paths, env, (s) => { s.openclaw_index_pending = false; return s; }); } catch {}
        }
      });
      if (resolver && localGbrain && (level > 0 || Object.keys(priorState?.openclaw_pins ?? {}).length)) await journal.step('openclaw-pins', async () => {
        const st = readJson(paths.state, {});
        if (planned) return;
        journal.touch(paths.state);
        say(level > 0 ? 'pin the level ' + level + ' always-on' + (level >= 2 ? ' and session-start' : '') + ' skills for OpenClaw\'s agents in GBrain, as the owner\'s pins (gbrain skills pin add' + (level >= 2 ? ', --brief for the session-start ones' : '') + ')' : 'take gskills\' pins for OpenClaw\'s agents out of GBrain (gbrain skills pin remove)');
        if (dry) return;
        const agents = level > 0 ? openclaw.pinAgents(paths, env, ocState, { rule: st.rule, ruleText: levels.rule }) : null;
        if (agents) openclaw.refuseLevelUnpinning(gb, { n: level, version: gbrain.version, agents, retry: 'install.mjs --resume', paths, st, save: (s) => writeJson(paths.state, s, 0o600) });
        openclaw.applyPins(gb, { paths, st, n: level, agents, save: (s) => writeJson(paths.state, s, 0o600), retry: 'install.mjs --resume' });
      });
      journal.finish();
      if (!dry) {
        const sp = syncPaths(paths, env);
        // On a fresh install into a home that has leftover sync/state.json from an earlier
        // uninstalled home, reset installation-scoped sync state so stale origin/holds/queues
        // from the removed installation cannot override the new install.
        if (!priorState && !effectiveStage1 && fs.existsSync(sp.stateFile)) {
          try {
            updateSyncState(paths, env, (s) => {
              s.config.origin = null;
              s.config.track_channel_explicit = false;
              s.rollback_hold = null;
              s.pending_runtime_upgrade = null;
              s.in_progress_sync_id = null;
              s.in_progress_commit = null;
              s.observed_targets = {};
              s.pending_queue = [];
              s.consecutive_failures = 0;
              s.backoff_until = null;
              s.last_status = null;
              return s;
            });
          } catch {}
        }
        if (useGenerations && appliedGenId) {
          if (effectiveStage1 || fs.existsSync(sp.stateFile)) {
            try {
              updateSyncState(paths, env, (s) => {
                s.last_verified_generation = appliedGenId;
                return s;
              });
            } catch {}
          }
          try { pruneGenerations(paths, env, { keepExtra: 2 }); } catch {}
        }
      }
      if (!dry && effectiveStage1) {
        const mergedSet = new Set(merged.keys());
        const deferredSet = new Set(deferredLayer2);
        const preparedSummary = prepared.map((p) => ({
          skill: p.skill,
          state: mergedSet.has(p.skill) ? 'auto_merged' : deferredSet.has(p.skill) ? 'needs_layer2_audit' : p.state,
          clashes: p.clashes ?? [],
          problems: p.problems ?? [],
          findings: p.findings ?? [],
          safety: p.safety ?? null,
        }));
        const mergingNames = new Set(merging.map((s) => s.name));
        const unsavedEdits = plan.keep
          .filter((s) => !mergingNames.has(s.name) && !mergedSet.has(s.name))
          .map((s) => ({ skill: s.name, source_dir: s.dir, source_digest: s.digest }));
        const stage1Summary = {
          journal_id: journal.data.id,
          generation: appliedGenId ?? activeAppGeneration(paths),
          added: plan.add.map((s) => s.name),
          updated: plan.update.map((s) => s.name),
          removed: [...plan.remove],
          unchanged: plan.same.map((s) => s.name),
          auto_merged: [...merged.keys()],
          disabled_skipped: [...disabledSet].sort(),
          host_shadowed: hostCopies.map((h) => ({ name: h.name, host_dir: h.host ?? null, source_dir: h.dir, diff: path.join(clashDiffs, h.name + '.patch') })),
          skipped: plan.skipped.map((s) => ({ name: s.name, reason: s.reason })),
          prepared: preparedSummary,
          deferred_layer2: [...deferredLayer2],
          unsaved_edits: unsavedEdits,
          save_first: stage1SaveDetail ? {
            saved: (stage1SaveDetail.saved ?? []).map((x) => (typeof x === 'string' ? x : x.skill)),
            held: stage1SaveDetail.held ?? [],
            refused: stage1SaveDetail.refused ?? [],
            error: stage1SaveDetail.error ? { code: stage1SaveDetail.error.code ?? null, message: stage1SaveDetail.error.message ?? String(stage1SaveDetail.error) } : null,
            skipped_reason: stage1SaveDetail.skipped_reason ?? null,
          } : null,
          compose_warnings: allComposeWarnings,
          openclaw_index_pending: openclawIndexSkipped,
          src_dir: srcDir,
        };
        if (effectiveStage1.resultFile) {
          try {
            writeFileAtomic(effectiveStage1.resultFile, JSON.stringify(stage1Summary, null, 2) + '\n', 0o600);
          } catch (writeErr) {
            throw new GskillsError('GSKILLS_SYNC_VERIFY_FAILED', 'Could not write Stage-1 sync result file ' + effectiveStage1.resultFile + ': ' + (writeErr?.message ?? String(writeErr)), {
              cause: writeErr,
              fix: 'Inspect permissions and disk space in ' + path.dirname(effectiveStage1.resultFile) + ', then run gskills sync --verify.',
            });
          }
        }
        effectiveStage1.onResult?.(stage1Summary);
      }
    } catch (e) {
      if (journal.data.status !== 'complete') journal.fail(e);
      if (e instanceof GskillsError && e.side === 'none' && journal.data.touched?.length) e.side = 'partial';
      throw e;
    }

    if (dry) {
      for (const a of composeClosure.added) log('Would include required composed dependency "' + a.child + '"' + (a.set ? ' (from set "' + a.set + '")' : '') + ' for "' + a.skill + '".');
      for (const w of allComposeWarnings) log('Warning (' + w.code + '): ' + w.message + (w.fix ? ' Fix: ' + w.fix : ''));
      for (const line of ocSummary) log(line);
      log('Dry run finished: nothing was changed.');
      if (opts.json && (composeClosure.added.length || allComposeWarnings.length)) {
        log(JSON.stringify({ compose_closure: { applied: false, added: composeClosure.added, warnings: allComposeWarnings } }));
      }
      return 0;
    }
    const st = readJson(paths.state);
    log('');
    if (fetched) log('Installed release ' + fetched.tag + ' (commit ' + fetched.commit + ') from ' + fetched.origin + '.');
    const activeNames = Object.keys(st.harnesses ?? {}).filter((h) => st.harnesses[h]?.status !== 'failed');
    const failedNames = Object.keys(st.harnesses ?? {}).filter((h) => st.harnesses[h]?.status === 'failed');
    const plannedOnlyNames = opts.configPlan ? ['gemini', 'pi'].filter((h) => harnesses[h]) : [];
    if (activeNames.length) {
      log('gskills is installed: ' + Object.keys(st.skills).length + ' skills for ' + activeNames.join(' and ') + (standalone ? ', standalone.' : remote ? ', remote (' + (gbrain.remote?.transport ?? 'oauth') + ', probe ' + (gbrain.remote?.probe ?? 'unverified') + ').' : ', on GBrain ' + gbrain.version + '.') + (failedNames.length ? ' (failed: ' + failedNames.join(', ') + ')' : ''));
    } else if (plannedOnlyNames.length) {
      log('Config plan only for ' + plannedOnlyNames.join(' and ') + ' (' + Object.keys(st.skills).length + ' skills staged in ' + paths.skills + '; nothing was wired into host settings).');
    } else {
      log('gskills is installed: ' + Object.keys(st.skills).length + ' skills' + (standalone ? ', standalone.' : remote ? ', remote (' + (gbrain.remote?.transport ?? 'oauth') + ', probe ' + (gbrain.remote?.probe ?? 'unverified') + ').' : ', on GBrain ' + gbrain.version + '.') + (failedNames.length ? ' (failed: ' + failedNames.join(', ') + ')' : ''));
    }
    if (plannedOnlyNames.length && activeNames.length) {
      log('Config plan printed for ' + plannedOnlyNames.join(' and ') + '; nothing was written to their host settings.');
    }
    const kept = [...plan.keep, ...cfg.keep].map((s) => s.name).filter((n) => !merged.has(n));
    if (kept.length) log('Kept your edited versions of: ' + kept.join(', ') + '.');
    if (merged.size) log('Merged the new release into your edited skills: ' + [...merged.keys()].join(', ') + ' (gskills rollback undoes that with the rest of this install).');
    const waits = clean.filter((p) => !merged.has(p.skill)).map((p) => p.skill);
    if (waits.length) log('An update merges cleanly into your edited ' + (waits.length > 1 ? 'skills ' : 'skill ') + waits.join(', ') + ' and waits for you: gskills mine merge ' + waits.join(' ') + ' applies it, or gskills mine merge <skill> --decline keeps yours.');
    for (const [name, m] of moves) if (m.announce && st.skills[name]) log(keptLine(name, m.kept_after_move));
    const wrapper = path.join(paths.bunBin, 'gskills');
    if (ownsCommand(paths, wrapper) && which('gskills', env) !== wrapper) log('The gskills command is at ' + wrapper + '. Add ' + paths.bunBin + ' to your PATH to run it as "gskills".');
    log('Initiative level ' + st.level + ' (' + levels.levels[String(st.level)].name + '). Change it with: gskills level <0-3>');
    for (const line of levelNotice(levels, st.level, Object.keys(harnesses))) log(line);
    if (guardOut) {
      for (const [h, r] of Object.entries(guardOut.harnesses)) if (getHarness(h)?.guard && !r.active && r.state !== 'off') log('Guard in ' + harnessLabel(h) + ': reminder only (' + (r.reason ?? 'not written') + ').');
      for (const line of newlyLines(guardOut)) log(line);
    }
    if (st.harnesses?.codex) {
      const cxGuard = guardStatus(paths, st, { tableDir: srcDir }).harnesses.codex ?? null;
      const cxStatus = codex.inspectCodexStatus(paths, st, env, { guard: cxGuard });
      for (const line of codex.formatCodexStatusLines(cxStatus, { indent: '  ' })) log(line);
    }
    if (onOpenclaw) {
      if (!priorState?.harnesses?.openclaw) {
        const firstCap = mine.autoCaptureOpenclaw(paths, env, st, { log, includeScheduleHint: setChange && !opts.quiet });
        if (firstCap?.ran) installMineSave = firstCap;
      }
      for (const line of openclaw.pinLines(st, levels.rule)) log(line);
      for (const line of ocSummary) log(line);
      if (openclawMode === 'plugin') {
        const ocSt = st.harnesses?.openclaw ?? {};
        if (planned?.commands) log('Staged OpenClaw plugin plan only (--config-plan). Run:\n  ' + planned.commands.join('\n  '));
        else log('Linked OpenClaw plugin ' + OPENCLAW_PLUGIN_ID + ' is installed at ' + (ocSt.plugin_path ?? path.join(paths.plugins, 'openclaw', OPENCLAW_PLUGIN_ID)) + ' (before_prompt_build + gskills_read; bundle ' + (ocSt.bundle_sha256 ? ocSt.bundle_sha256.slice(0, 12) : 'staged') + ').' + (ocSt.pending_restart ? ' Restart the running OpenClaw gateway to pick up the updated plugin bundle.' : ''));
      } else if (openclawMode === 'meta-skill') {
        const ocSt = st.harnesses?.openclaw ?? {};
        log('OpenClaw stdin meta-skill ready at ' + (ocSt.meta_skill_path ?? path.join(openclawStandaloneWorkspace, 'skills', 'gskills', 'SKILL.md')) + ' (~' + (ocSt.meta_skill_tokens ?? 87) + ' tokens; openclaw.json was not modified).');
      } else if (openclawBulkWorkspace) log('Standalone OpenClaw workspace ready at ' + openclawBulkWorkspace + ' (skills/, lib/, and config/ copied; OpenClaw gateway config was not modified).');
      else if (planned) log('The skills are in ' + paths.skills + '. OpenClaw does not load them until you run: ' + planned.command + (resolver ? '   and then: ' + openclaw.INDEX_COMMAND : ''));
      else log('OpenClaw loads the skills in ' + paths.skills + ', the last folder in its ' + openclaw.EXTRA_DIRS + '. A skill name any agent already has, in any of its folders, was left out, so that agent keeps the host\'s own copy. The gateway was not restarted.' + (resolver ? ' GBrain\'s OpenClaw skill resolver has indexed them.' : ''));
      log('Set GSKILLS_HOME=' + paths.gskills + ' in the OpenClaw gateway\'s environment, so skills that read it find this install.');
      if (!setChange && !opts.noHostHistory && hostCaptureOn(paths, env) && mine.autosaveOn(paths) && (!opts.quiet || opts.json)) {
        const launcherKind = hostLauncherKind(paths);
        if (launcherKind !== 'live') {
          const msg = hostLauncherPath(paths) + ' is not gskills\' capture launcher (' + launcherKind + ').';
          if (installMineSave) installMineSave = { ...installMineSave, schedule_skipped: { reason: launcherKind, message: msg } };
          if (!opts.quiet) log('Periodic capture-only schedule not printed: ' + msg);
        } else {
          try {
            const hostSched = hostSchedule(paths);
            if (installMineSave) installMineSave = { ...installMineSave, schedule: hostSched };
            if (!opts.quiet) {
              for (const line of formatHostScheduleLines(paths, hostSched, 'default')) log(line);
            }
          } catch (e) {
            const msg = e?.message ?? String(e);
            if (installMineSave) installMineSave = { ...installMineSave, schedule_error: { code: e?.code ?? 'GSKILLS_USAGE', message: msg } };
            if (!opts.quiet) log('Periodic capture-only schedule not printed (' + (e?.code ?? 'error') + '): ' + msg);
          }
        }
      }
    } else {
      log('Start a new ' + Object.keys(harnesses).map(harnessLabel).join(' or ') + ' session to load the skills.');
      if (!opts.quiet) {
        for (const h of activeNames) {
          const rec = st.harnesses?.[h];
          if (!rec?.resolver_only) continue;
          const cat = rec.catalog ?? catalogFor(h, st);
          if (cat) log('Verify offline routing now: gskills skills resolve --text "make a QR code" --harness ' + h + ' --catalog ' + cat);
        }
        if (harnesses.gemini && !opts.configPlan) {
          log('Verify Gemini CLI skill resolution: ' + gemini.proofCommand(paths));
        }
        if (harnesses.pi && !opts.configPlan) {
          for (const note of piInstallResult?.notes ?? [pi.PI_NO_EXTENSIONS_NOTE]) log(note);
          log('Verify Pi skill resolution: ' + pi.proofCommand());
        }
      }
    }
    if (opts.linkBrain) {
      const booksRoot = path.join(paths.gskills, 'books');
      let bookSlugs = [];
      try {
        if (fs.existsSync(booksRoot)) {
          bookSlugs = fs.readdirSync(booksRoot, { withFileTypes: true })
            .filter((d) => d.isDirectory() && fs.existsSync(path.join(booksRoot, d.name, 'state.json')))
            .map((d) => d.name)
            .sort();
        }
      } catch {}
      if (bookSlugs.length) {
        log('Standalone book workspaces remain under ' + booksRoot + ' (' + bookSlugs.join(', ') + ') and were not modified. To ingest existing book atoms into GBrain, run: book-to-skills distill --rehydrate <slug>');
      }
    }
    if (st.harnesses?.hermes) {
      try { hermes.refreshHermesHookAllowlistMtimes(paths, st, env); } catch {}
    }
    if (!effectiveStage1 && !fromInstalled) {
      // Heal stale local origin in sync/state.json on explicit reinstall, and
      // persist --sync-channel when explicitly requested.
      try {
        const sp = syncPaths(paths, env);
        const hasSyncFile = fs.existsSync(sp.stateFile);
        const liveRec = readJson(paths.receipt, null);
        const recOrigin = liveRec?.source?.origin ?? null;
        const staleRecLocal = Boolean(!opts.origin && recOrigin && isLocalOrigin(recOrigin) && !fs.existsSync(localOriginPath(recOrigin)));
        if (hasSyncFile || opts.syncChannel || staleRecLocal) {
          updateSyncState(paths, env, (s) => {
            if (s.config.origin && isLocalOrigin(s.config.origin) && !fs.existsSync(localOriginPath(s.config.origin))) {
              s.config.origin = fetched?.origin ?? DEFAULT_ORIGIN;
            } else if (staleRecLocal && !s.config.origin) {
              s.config.origin = DEFAULT_ORIGIN;
            }
            if (opts.syncChannel) {
              s.config.channel = opts.syncChannel;
              s.config.track_channel_explicit = true;
            }
            return s;
          });
        }
      } catch {}

      // Automatic install-time OS scheduler wiring (honors --no-schedule,
      // --no-auto-update, GSKILLS_AUTO_UPDATE=off, GSKILLS_UPDATE_CHECK=off, CI,
      // and explicit prior schedule removal unless --force-schedule is passed).
      const prevSyncForSched = readSyncState(paths, env);
      const userRemovedSched = Boolean(
        prevSyncForSched?.schedule &&
        prevSyncForSched.schedule.enabled === false &&
        prevSyncForSched.schedule.removed_at
      );
      if ((!userRemovedSched || opts.forceSchedule) && !shouldSkipAutoSchedule(env, {
        noSchedule: opts.noSchedule || (onGrokBotOnly && !opts.forceSchedule),
        noAutoUpdate: opts.noAutoUpdate,
        forceSchedule: opts.forceSchedule,
        dryRun: dry,
        configPlan: opts.configPlan,
      }).skip) {
        try {
          const schedRes = installSchedule(paths, env, {
            intervalHours: opts.scheduleEvery ?? prevSyncForSched?.config?.interval_hours ?? 6,
            harnesses: activeNames,
          });
          if (!opts.quiet) {
            const mode = readSyncState(paths, env).config?.mode ?? 'staged-dispatch';
            log(formatInstallScheduleNotice(paths, env, schedRes, { mode, harnesses: activeNames }));
          }
        } catch (schedErr) {
          if (!opts.quiet) {
            log('Warning: automatic sync schedule could not be registered (' + (schedErr?.message ?? String(schedErr)) + '). Manual setup: ' + homeCommand(paths, env, 'sync schedule --backend print'));
          }
        }
      }
    }
    log('Undo this install with: install.mjs --rollback');
    let rechecked = [];
    try { rechecked = await recheckFollowed(env, { installHeld: true }); } catch (e) { rechecked = ['gskills could not check your followed sources again after this update (' + (e.code ?? 'error') + '), so their approved skills keep loading as they were; the next gskills update tries again.']; }
    for (const line of rechecked) log(line);
    if (guardOut && opts.json) log(JSON.stringify({ guard: { table: guardOut.table, harnesses: Object.fromEntries(Object.entries(guardOut.harnesses).map(([h, r]) => [h, { state: r.state, result: r.result, reason: r.reason ?? null, added: guardOut.newly[h]?.added ?? [], removed: guardOut.newly[h]?.removed ?? [], overrides: r.blanket ?? [], honoured: r.honoured ?? [], vanished: r.vanished ?? [], ...(h === 'codex' ? { gaps: r.gaps ?? [], code: r.code ?? null } : {}) }])) } }));
    for (const a of composeClosure.added) log('Included required composed dependency "' + a.child + '"' + (a.set ? ' (from set "' + a.set + '")' : '') + ' for "' + a.skill + '".');
    for (const w of allComposeWarnings) log('Warning (' + w.code + '): ' + w.message + (w.fix ? ' Fix: ' + w.fix : ''));
    if (opts.json && (composeClosure.added.length || allComposeWarnings.length)) {
      log(JSON.stringify({ compose_closure: { applied: true, added: composeClosure.added, warnings: allComposeWarnings } }));
    }
    if (installMineSave && opts.json) log(JSON.stringify({ mine_save: installMineSave }));
    if (guardOut?.failed.length) throw guardError(guardOut, { partial: true, applied: 'gskills is installed.' });
    return 0;
    };

    if (opts.migrateCodex) {
      if (opts.dryRun) {
        throw new GskillsError('GSKILLS_USAGE', 'Cannot apply Codex migration during a dry run.', {
          fix: 'Use --migrate-codex preview to inspect changes without modifying Codex symlinks.',
        });
      }
      const migRes = await applyCodexMigration({
        paths,
        env,
        state: priorState,
        scopeSkills: installing,
        confirmToken: opts.migrateConfirm,
        select: opts.migrateSelect ?? 'safe',
        baselineFile: opts.migrateBaseline,
        hermesTarget,
        hooks: migrateHooks,
        log,
        runInstall: async (migrationMeta) => {
          try {
            const rc = await executeInstallSteps(migrationMeta);
            if (rc !== 0) throw new GskillsError('GSKILLS_MIGRATE_FAILED', 'Install step exited with status ' + rc + '.');
          } catch (installErr) {
            if (priorState) {
              try { reapplyReplaced(paths, env, priorState); } catch {}
            }
            throw installErr;
          }
        },
        rollbackInstall: () => {
          const rbGb = resolveGbrainForRollback(paths, env, { state: priorState, preferred: gbrain });
          const rbRes = rollback(paths, {
            force: true,
            log: () => {},
            env,
            ...buildRollbackDeps(paths, env, { rbGb, unregisterFix: 'install.mjs --rollback' }),
          });
          if (rbRes?.incomplete) throw makeRollbackIncompleteError(rbRes, paths, env);
          if (priorState) {
            try { reapplyReplaced(paths, env, priorState); } catch {}
          }
          return rbRes;
        },
      });
      if (opts.json) {
        log(JSON.stringify({
          codex_migration: {
            status: migRes.status,
            applied: migRes.applied,
            adopted: migRes.adopted,
            backup_dir: migRes.backup_dir,
            migration_id: migRes.migration_id,
            ...Object.fromEntries([['plan_token', migRes.plan.plan_token]]),
            counts: migRes.plan.counts,
          },
        }));
      }
      return 0;
    }

    return await executeInstallSteps();
  } catch (e) {
    const isReadOnly = Boolean(opts.dryRun || opts.migrateCodex === 'preview' || opts.help);
    return reportError(e, { json: opts.json, traceDir: isReadOnly ? null : paths.traces, readOnly: isReadOnly, context });
  } finally {
    unlock?.();
    syncLockHandle?.release();
    cleanup?.();
  }
}
