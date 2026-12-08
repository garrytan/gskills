import fs from 'node:fs';
import path from 'node:path';
import { linkedEnvironment, resolverRuntime, indexStandalone, LOCAL_RESOLVER_FILES, SESSION_BUDGET } from './resolver.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as hermes from './hermes.mjs';
import { resolveHermesTarget } from './hermes-profile.mjs';
import * as grok from './grok.mjs';
import * as muse from './muse.mjs';
import * as openclaw from './openclaw.mjs';
import { catalogFor, configPathFor, filterRequestedHarnesses, formatHarnessUnion, getHarness, harnessLabel, hooksWiredFor, installHelpFor, isKnownHarness, listHarnesses } from './harnesses.mjs';
import { computeBundleVersion, stageDirFor } from './plugin-bundle.mjs';
import { assertOwnership, detachPluginHost, frozenRoots, getHostSpec, hostPluginEdits, isOwnedSource, pluginInputs, PLUGIN_HOST_IDS, preflightRollbackPluginHosts, refreshPluginHosts, rollbackPluginHosts, syncPluginHost } from './plugin-host.mjs';
import { GskillsError, reportError } from './errors.mjs';
import { belowFloor, findGbrain, Gbrain, GBRAIN_INIT, GBRAIN_INSTALL, gbrainConventions, gbrainVersion, readManifest, SHARED } from './gbrain.mjs';
import { BUSY, Journal, rollback } from './journal.mjs';
import { checkReleaseArgs, fetchRelease, releaseOrigin } from './release.mjs';
import { buildManifest, dirSource, INSTALLER_FORMAT, MANIFEST_NAME, MANIFEST_SCHEMA, PAYLOAD, RUNTIME as RELEASE_RUNTIME } from './manifest.mjs';
import { checkoutIdentity, installedDigest, writeReceipt } from './receipt.mjs';
import { applyLevel, levelNotice, loadLevels, parseLevel, recordFor, refuseRule, refuseUnverifiedLevel } from './levels.mjs';
import { checkBlockedClosureWarnings, chooseSets, keptLine, loadSets, resolveSetClosure, setOf } from './sets.mjs';
import { applyConfig, configRecord, copyLib, planConfig, refuseLinkedConfig } from './shared.mjs';
import { existingSkills, hasSkill, isFolder, planSkills, pluginEdits, refuseLinkedDiffs, refuseLinkedSkills, skillMeta, sourceSkills, writeDiff } from './skills.mjs';
import * as mine from './mine.mjs';
import { appendRecord, buildEventRecord, optMemoryPath } from '../gate/opt-memory.mjs';
import { resolveSafetyAuditConfig } from '../gate/safety-diff.mjs';
import { formatHostScheduleLines, hostCaptureOn, hostLauncherIsUsers, hostLauncherKind, hostLauncherPath, hostSchedule, setHostCapture, updateHostLauncherAfterRollback, writeHostLauncher } from './mine-host.mjs';
import { guardError, loadTable, newlyLines, syncGuard } from './guard.mjs';
import { destination, heldOut, readRecords, standaloneDirs, followPaths, reapplyReplaced, replacedNames, restoreReplaced } from '../follow/follows.mjs';
import { recheckFollowed } from '../follow/recheck.mjs';
import { ask, compareVersions, gskillsPaths, isTTY, notJunk, readJson, repoSkillCopyFilter, repoSkillsTreeCopyFilter, run, sha256, shellQuote, treeDigest, hashTree, which, writeFileAtomic, writeJson } from './util.mjs';

const HELP = 'Usage: install.mjs [options]\n\n' +
  'Installs gskills for Claude Code, Codex, Hermes Agent, Grok Build and Muse Code with or without GBrain.\n\n' +
  'Options:\n' +
  '  --harness <list>   claude-code, codex, hermes, grok, muse, comma-separated (default: every one found\n' +
  '                     on a fresh install; keeps existing harnesses on upgrades),\n' +
  '                     or openclaw on its own (never chosen unless named)\n' +
  '  --skip-harness <list>  skip named harnesses during auto-detection (comma-separated)\n' +
  '  --hermes-home <dir>    target a specific Hermes home directory (mutually exclusive with --hermes-profile)\n' +
  '  --hermes-profile <name> target a specific Hermes profile name (default: active Hermes profile)\n' +
  '  --resolver-only    on standalone Hermes: keep skills.external_dirs untouched and route skills by path via pre_llm_call (read_file)\n' +
  '  --no-resolver-only on Hermes: switch back from --resolver-only to registering skills.external_dirs\n' +
  '  --no-hooks         on Hermes: discovery-only mode (write skills.external_dirs, skip shell hooks)\n' +
  '  --approve-hooks    on Hermes: explicitly re-approve previously user-revoked gskills hooks\n' +
  '  --level <0-3>      initiative level to set (default: the current one, else 2; 0 on OpenClaw)\n' +
  '  --rule host        on OpenClaw, above level 0: let the host\'s own send policy stand in for\n' +
  '                     gskills\' ask-first line where GBrain doesn\'t send it as the agent\'s rule\n' +
  '  --rule default     take back an earlier --rule host\n' +
  '  --set <name>       also install this optional set of skills (repeatable; see sets.json)\n' +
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
  '  --openclaw-workspace <dir> on OpenClaw without GBrain: install standalone into this workspace\n' +
  '                     directory (copies skills, lib/, and config/ without mutating gateway config)\n' +
  '  --no-host-history  on OpenClaw: keep host skill capture off from the start (persists until\n' +
  '                     gskills mine host on)\n' +
  '  --quiet, -q        suppress optional setup notes such as the OpenClaw periodic-save schedule block\n' +
  '  --resume           finish an install that stopped part way\n' +
  '  --rollback         undo the last install (--force: even paths changed since)\n' +
  '  --json             print errors as one JSON line\n';

export { SESSION_BUDGET };
const RUNTIME = ['install.mjs', 'gskills.json', 'levels.json', 'sets.json', 'guard.json', 'brain-modes.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'bin', 'hooks', 'lib', 'config', 'skills', MANIFEST_NAME];

export function parseArgs(argv) {
  const o = { yes: false, dryRun: false, resume: false, rollback: false, force: false, json: false, quiet: false, harness: null, skipHarness: [], hermesHome: null, hermesProfile: null, openclawWorkspace: null, noHooks: false, resolverOnly: false, noResolverOnly: false, approveHooks: false, level: null, rule: null, conflict: null, mineMerge: null, takeUpstreamSkills: [], help: false, sets: [], removeSets: [], all: false, release: null, origin: null, expectCommit: null, expectManifest: null, configPlan: false, noHostHistory: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: 'install.mjs --help' });
      return argv[++i];
    };
    if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--link-brain') o.linkBrain = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--resume') o.resume = true;
    else if (a === '--rollback') o.rollback = true;
    else if (a === '--force') o.force = true;
    else if (a === '--json') o.json = true;
    else if (a === '--quiet' || a === '-q') o.quiet = true;
    else if (a === '--config-plan') o.configPlan = true;
    else if (a === '--no-host-history') o.noHostHistory = true;
    else if (a === '--hermes-home') o.hermesHome = value();
    else if (a === '--hermes-profile') o.hermesProfile = value();
    else if (a === '--openclaw-workspace') o.openclawWorkspace = value();
    else if (a === '--no-hooks') o.noHooks = true;
    else if (a === '--resolver-only') o.resolverOnly = true;
    else if (a === '--no-resolver-only') o.noResolverOnly = true;
    else if (a === '--approve-hooks') o.approveHooks = true;
    else if (a === '--keep-mine') o.conflict = o.conflict === 'take-upstream' ? 'both' : 'keep-mine';
    else if (a === '--take-upstream') o.conflict = o.conflict === 'keep-mine' ? 'both' : 'take-upstream';
    else if (a === '--harness') {
      o.harness = value().split(',').map((s) => s.trim()).filter(Boolean);
      if (!o.harness.length) throw new GskillsError('GSKILLS_USAGE', '--harness needs at least one harness.', { fix: 'Use --harness claude-code, --harness codex, --harness hermes, --harness grok, --harness muse (comma-separated), or leave it out to auto-detect' });
    }
    else if (a === '--skip-harness') {
      const skipped = value().split(',').map((s) => s.trim()).filter(Boolean);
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
    else if (a === '--level') o.level = value();
    else if (a === '--rule') o.rule = value();
    else if (a === '--set') o.sets.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--remove-set') o.removeSets.push(...value().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--all') o.all = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new GskillsError('GSKILLS_USAGE', 'Unknown option ' + a + '.', { fix: 'install.mjs --help' });
  }
  if (o.hermesHome && o.hermesProfile) throw new GskillsError('GSKILLS_USAGE', '--hermes-home and --hermes-profile cannot both be set.', { fix: 'Pick either --hermes-home <dir> or --hermes-profile <name>.' });
  if (o.all && o.removeSets.length) throw new GskillsError('GSKILLS_USAGE', '--all and --remove-set cannot both be set.', { fix: 'Pick one.' });
  if (o.conflict === 'both') throw new GskillsError('GSKILLS_USAGE', '--keep-mine and --take-upstream cannot both be set.', { fix: 'Pick one.' });
  if (o.conflict === 'take-upstream' && o.takeUpstreamSkills.length) throw new GskillsError('GSKILLS_USAGE', '--take-upstream already replaces every edited skill, so --take-upstream-skill adds nothing.', { fix: 'Pick one.' });
  if (o.conflict === 'keep-mine' && o.mineMerge === 'auto') throw new GskillsError('GSKILLS_USAGE', '--keep-mine leaves merges waiting and --mine-merge auto applies them, so they cannot both be set.', { fix: 'Pick one.' });
  if (o.release !== null && o.rollback) throw new GskillsError('GSKILLS_USAGE', '--release and --rollback cannot both be set.', { fix: 'To go back to an earlier release, install it: install.mjs --release <tag>' });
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
  openclaw: (env) => { const v = openclaw.openclawVersion(env); return v ? { status: 'ok', version: v } : { status: 'missing', version: null }; },
});

export function resolveHarnesses(want, env, { skip = [], prior = null, openclawWorkspace = null } = {}) {
  const skipList = [...new Set(skip)];
  const unknownSkip = skipList.filter((h) => !isKnownHarness(h));
  if (unknownSkip.length) {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown harness in --skip-harness: ' + unknownSkip.join(', ') + '.', { fix: 'Use known harnesses: claude-code, codex, hermes, grok, muse' });
  }
  const skipSet = new Set(skipList);
  const { requested, unknown, explicit } = filterRequestedHarnesses(want);
  if (explicit && requested.includes('openclaw')) {
    const others = [...requested, ...unknown].filter((h) => h !== 'openclaw');
    if (others.length) throw new GskillsError('GSKILLS_USAGE', 'OpenClaw installs on its own, not together with ' + others.join(' and ') + '.', { fix: 'install.mjs --harness openclaw   (with its own GSKILLS_HOME), and install the others in a separate run' });
    const det = HARNESS_DETECTORS.openclaw(env);
    if (det.status !== 'ok') {
      if (openclawWorkspace) {
        return { harnesses: { openclaw: 'standalone' }, autoDetectedOptional: new Set(), coldNotices: [], unionOffers: [], explicit: true };
      }
      throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'Asked for openclaw, which is not on PATH or does not answer "openclaw --version".', { fix: installHelpFor('openclaw'), context: { path: env.PATH } });
    }
    return { harnesses: { openclaw: det.version }, autoDetectedOptional: new Set(), coldNotices: [], unionOffers: [], explicit: true };
  }
  if (unknown.length) {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown harness ' + unknown.join(', ') + '.', { fix: 'Use --harness claude-code, --harness codex, --harness hermes, --harness grok, --harness muse (comma-separated) or --harness openclaw' });
  }
  if (explicit) {
    const overlap = requested.filter((h) => skipSet.has(h));
    if (overlap.length) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot both request and skip ' + overlap.join(', ') + '.', { fix: 'Drop --skip-harness or remove it from --harness' });
    }
    const detected = Object.fromEntries(requested.map((h) => [h, HARNESS_DETECTORS[h](env)]));
    if (detected.muse?.status === 'cold_launcher') {
      throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'Muse Code launcher found but not initialized yet.', {
        fix: 'Run "muse --version" once online, then re-run install.mjs --harness ' + requested.join(','),
        context: { path: env.PATH },
      });
    }
    const missing = requested.filter((h) => detected[h]?.status !== 'ok');
    if (missing.length) {
      throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'Asked for ' + missing.join(' and ') + ', which is not installed or not on PATH.', {
        fix: installHelpFor(missing[0]),
        context: { path: env.PATH },
      });
    }
    return {
      harnesses: Object.fromEntries(requested.map((h) => [h, detected[h].version])),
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
  if (activePrior.length) {
    const detectedPrior = Object.fromEntries(activePrior.map((h) => [h, HARNESS_DETECTORS[h](env)]));
    if (detectedPrior.muse?.status === 'cold_launcher') {
      throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'Muse Code launcher found but not initialized yet.', {
        fix: 'Run "muse --version" once online, then re-run install.mjs',
        context: { path: env.PATH },
      });
    }
    const missingPrior = activePrior.filter((h) => detectedPrior[h]?.status !== 'ok');
    if (missingPrior.length) {
      throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'Previously installed harness ' + missingPrior.join(' and ') + ' is not on PATH.', {
        fix: installHelpFor(missingPrior[0]) + '   (or narrow harnesses explicitly with --harness)',
        context: { path: env.PATH },
      });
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
    return { harnesses, autoDetectedOptional: new Set(), coldNotices, unionOffers, explicit: false };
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
      ? 'Muse Code launcher found but not initialized: run "muse --version" once online, then run the installer again. Or install Claude Code: '
      : '';
    throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', 'No supported harness (Claude Code, Codex, Hermes Agent, Grok Build, or Muse Code) was found on PATH.', {
      fix: coldHint + installHelpFor('claude-code') + '   (or: ' + installHelpFor('codex') + '), then run the installer again',
      context: { path: env.PATH },
    });
  }
  const autoDetectedOptional = new Set(foundIds.filter((h) => PLUGIN_HOST_IDS.includes(h)));
  return { harnesses, autoDetectedOptional, coldNotices, unionOffers: [], explicit: false };
}

export function detectHarnesses(want, env, opts) {
  return resolveHarnesses(want, env, opts).harnesses;
}

async function ensureGbrain(ctx) {
  const { paths, env, floor, opts, log } = ctx;
  const bin = findGbrain(paths, env);
  if (ctx.openclawStandaloneWorkspace) {
    return { bin: null, version: null };
  }
  if (!bin && ctx.openclaw) {
    throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'GBrain is not on PATH. On an OpenClaw host gskills uses the GBrain the gateway runs, and never installs or initializes one itself.', { fix: 'Put the folder that holds the gateway\'s gbrain command on PATH, or pass --openclaw-workspace <dir> for a standalone workspace install, then run the installer again' });
  }
  if (!ctx.openclaw) {
    let configured = false;
    if (bin && (ctx.prior?.install_profile !== 'standalone' || opts.linkBrain)) {
      let config;
      try { config = readJson(paths.gbrainConfig, {}); } catch {
        throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'Cannot read the GBrain configuration at ' + paths.gbrainConfig + '.', { fix: 'Check GBRAIN_HOME and repair the configuration before linking.' });
      }
      configured = ['pglite', 'rust'].includes(config?.engine) || Boolean(config?.database_url || config?.database_path || config?.remote_mcp?.mcp_url);
    }
    if (!configured && (opts.linkBrain || ctx.prior?.install_profile === 'gbrain' || (ctx.prior && !ctx.prior.install_profile))) {
      throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'A configured GBrain installation was not found at ' + paths.gbrainDir + '.', { fix: GBRAIN_INSTALL + ' (if missing), then ' + GBRAIN_INIT + ' and gskills link-brain. For an existing brain, check GBRAIN_HOME and PATH.' });
    }
    if (!configured || (ctx.prior?.install_profile === 'standalone' && !opts.linkBrain)) return { bin: null, version: null };
  }
  const version = gbrainVersion(bin, env);
  if (belowFloor(version, floor)) {
    if (env.GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR === '1') {
      log('Warning: GBrain ' + version + ' is below the ' + floor + ' gskills needs; continuing because GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR=1 (for testing only).');
    } else {
      throw new GskillsError('GSKILLS_GBRAIN_TOO_OLD', 'GBrain ' + (version ?? '(unknown version)') + ' is older than ' + floor + ', the lowest version gskills supports' + (ctx.floorWhy ?? '') + '.', {
        fix: GBRAIN_INSTALL,
        context: { gbrain: bin },
      });
    }
  }
  return { bin, version };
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
export function saveFirst(paths, env, state, log, { onMineSave = null, includeScheduleHint = false } = {}) {
  if (state?.harnesses?.openclaw) {
    const out = mine.autoCaptureOpenclaw(paths, env, state, { log, includeScheduleHint });
    if (onMineSave && out?.ran) onMineSave(out);
    return out?.stage0_saved ?? [];
  }
  if (!state?.skills || !mine.autosaveOn(paths) || !which('git', env)) return [];
  let journal = null;
  try { journal = readJson(paths.journal, null); } catch (e) { log('Your own skills were not saved first: the install journal ' + paths.journal + ' could not be read (' + (e.code ?? e.message) + '), so gskills cannot tell whether an install stopped part way. gskills mine save saves them once the journal reads again.'); return []; }
  if (journal?.status === 'running' || journal?.status === 'failed') { log('Your own skills were not saved first: install ' + journal.id + ' stopped part way, so ' + paths.skills + ' may hold some of its copies. gskills mine save saves them once it has finished or been rolled back.'); return []; }
  let r;
  try { r = mine.save(paths, env, state, [], { includeTracked: false }); } catch (e) {
    log('Your own skills were not saved first (' + (e.code ?? 'error') + '): ' + e.message + (e.fix ? ' Fix: ' + e.fix : ''));
    return [];
  }
  if (r.saved.length) log('Saved your own skills first: ' + r.saved.map((s) => s.skill).join(', ') + ' (gskills mine log lists every version).');
  for (const s of r.held) log('Held back ' + s.skill + ' (' + s.code + '): it is not in your history; a private copy is in ' + (s.copy ?? Object.values(s.copies).map((c) => c.copy).join(' and ')) + '. gskills mine status says why.');
  for (const s of r.refused) log('Not saved ' + s.skill + ' (' + s.code + '): ' + s.reasons.join('; ') + '.');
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
export function guardOpenclawFolders(paths, env, opts, log = () => {}) {
  let prior = null;
  try { prior = readJson(paths.state, null); } catch {}
  let journal = null;
  try { journal = readJson(paths.journal, null); } catch {}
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
  const inferredRes = onOpenclaw && !standaloneWsArg && !findGbrain(paths, env)
    ? openclaw.resolveStandaloneWorkspace(env, stateDir, null)
    : { ok: false, workspace: null };
  const inferredStandalone = Boolean(inferredRes.ok && inferredRes.workspace);
  const resolvedStandaloneWs = standaloneWsArg ?? (inferredStandalone ? inferredRes.workspace : null);
  try {
    live = onOpenclaw || fs.existsSync(stateDir) ? openclaw.openclawFolders(env, stateDir, { withAgents: onOpenclaw && !resolvedStandaloneWs }) : [];
  } catch (e) {
    const canFallbackStandalone = Boolean(onOpenclaw && resolvedStandaloneWs && e.code === 'GSKILLS_OPENCLAW_NOT_FOUND');
    if (canFallbackStandalone) {
      const config = setup?.config_path ?? openclaw.openclawConfigPath(env, stateDir);
      const named = openclaw.configFileWorkspaces(env, config) ?? [];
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
  const extraWs = resolvedStandaloneWs ? [{ role: 'OpenClaw standalone workspace', path: path.resolve(resolvedStandaloneWs) }] : [];
  const folders = [...recorded, ...live, ...extraWs];
  openclaw.refuseOverlap(paths.gskills, folders);
  if (onOpenclaw) openclaw.refuseCommandInside(path.join(paths.bunBin, 'gskills'), folders);
  const ownedStandaloneTargets = new Set(Array.isArray(journal?.openclaw_standalone_targets) ? journal.openclaw_standalone_targets.map((p) => path.resolve(p)) : []);
  const ownedStandaloneWs = resolvedStandaloneWs ? openclaw.realPath(path.resolve(resolvedStandaloneWs)) : null;
  for (const t of targets) {
    const tAbs = path.resolve(t.path);
    const tReal = openclaw.realPath(tAbs);
    const isOwnedStandaloneTarget = Boolean(
      ownedStandaloneWs &&
      ownedStandaloneTargets.has(tAbs) &&
      tReal !== ownedStandaloneWs &&
      tReal.startsWith(ownedStandaloneWs + path.sep),
    );
    if (isOwnedStandaloneTarget) continue;
    openclaw.refuseInside(t.path, folders, { doing: 'This rollback would restore or remove', fix: 'Move that OpenClaw folder out of the gskills paths first, or restore the path by hand' });
  }
  return live;
}

// The gskills command is one file per user (in Bun's bin folder), while a user
// can have several gskills homes, such as one for OpenClaw. A command another
// home wrote is never replaced or removed: the cli.mjs its exec line runs must
// be this home's, compared after following links. A file with no gskills exec
// line is not another home's command; one that can't be read is.
export function ownsCommand(paths, wrapper) {
  let text;
  try { text = fs.readFileSync(wrapper, 'utf8'); } catch (e) { return e.code === 'ENOENT'; }
  const exec = text.split('\n').find((l) => /^exec\s/.test(l) && l.includes('lib/install/cli.mjs'));
  if (!exec) return !text.includes('lib/install/cli.mjs');
  const words = [...exec.matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]));
  const cli = words.find((w) => w.endsWith(path.join('lib', 'install', 'cli.mjs')));
  return Boolean(cli) && openclaw.realPath(cli) === openclaw.realPath(path.join(paths.app, 'lib', 'install', 'cli.mjs'));
}

// A gskills command line for this home: plain when the gskills on PATH is this
// home's own command, else with GSKILLS_HOME, so a fix line never sends the
// user to another home. Any gskills command hands a command for another home
// to that home's own copy (cli.mjs).
export function homeCommand(paths, env, sub) {
  const wrapper = path.join(paths.bunBin, 'gskills');
  const plain = fs.existsSync(wrapper) && ownsCommand(paths, wrapper) && which('gskills', env) === wrapper;
  if (plain) return 'gskills ' + sub;
  const own = path.join(paths.app, 'lib', 'install', 'cli.mjs');
  return 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' ' + (fs.existsSync(own) ? shellQuote(which('bun', env) ?? 'bun') + ' ' + shellQuote(own) : 'gskills') + ' ' + sub;
}

export const ownCommand = (paths, bun) => 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' ' + shellQuote(bun) + ' ' + shellQuote(path.join(paths.app, 'lib', 'install', 'cli.mjs')) + ' <command>';

export function takeLock(paths) {
  const file = path.join(paths.gskills, 'install.lock');
  const created = !fs.existsSync(paths.gskills);
  fs.mkdirSync(paths.gskills, { recursive: true });
  for (let tries = 0; ; tries++) {
    try {
      fs.writeFileSync(file, String(process.pid) + '\n', { flag: 'wx' });
      return () => {
        fs.rmSync(file, { force: true });
        if (created) try { fs.rmdirSync(paths.gskills); } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const holder = () => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
    const seen = holder();
    if (seen === null) continue;
    const pid = Number(seen.trim());
    let alive = false;
    try { process.kill(pid, 0); alive = pid > 0; } catch (e) { alive = e.code === 'EPERM'; }
    if (alive || tries > 2) {
      throw new GskillsError('GSKILLS_USAGE', 'Another gskills command that changes the install is running (process ' + pid + ').', { fix: 'Wait a few seconds for process ' + pid + ' to finish, then run this command again. Do not delete ' + file + ' while that process is still running; gskills clears stale locks on its own once a process exits.' });
    }
    if (holder() === seen) fs.rmSync(file, { force: true });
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

export async function install(argv, { srcDir, env = process.env, log = (s) => process.stdout.write(s + '\n'), fromInstalled = false } = {}) {
  env = linkedEnvironment(env, argv.includes('--link-brain'));
  const paths = gskillsPaths(env);
  const context = { gskills_home: paths.gskills };
  let opts = { json: argv.includes('--json') };
  let unlock = null;
  let cleanup = null;
  try {
    opts = parseArgs(argv);
    if (opts.help) { log(HELP); return 0; }
    let setChange = fromInstalled;
    if (opts.resume) {
      const prior = readJson(paths.journal, null);
      if (prior?.roots && (prior.status === 'running' || prior.status === 'failed')) {
        const curRoots = frozenRoots(paths);
        const moved = Object.entries(prior.roots).filter(([k, v]) => v && curRoots[k] && curRoots[k] !== v);
        if (moved.length) {
          throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'The unfinished install (' + prior.id + ') recorded different harness roots (' + moved.map(([k, v]) => k + '=' + v).join(', ') + '), so --resume will not switch destinations.', {
            fix: 'Restore the original HOME / GSKILLS_HOME / GROK_HOME / XDG_* roots and run install.mjs --resume, or run install.mjs --rollback.',
            context: { journal: paths.journal, recorded_roots: prior.roots, current_roots: curRoots },
          });
        }
      }
      setChange ||= prior?.from_installed === true;
      let was = null;
      try { was = prior?.argv && parseArgs(prior.argv); } catch {}
      if (was) {
        opts.sets = [...new Set([...was.sets, ...opts.sets])];
        opts.removeSets = [...new Set([...was.removeSets, ...opts.removeSets])];
        opts.all ||= was.all;
        opts.linkBrain ||= was.linkBrain;
        opts.harness ??= was.harness ?? prior?.selected_harnesses ?? null;
        if (!opts.skipHarness.length && was.skipHarness?.length) opts.skipHarness = was.skipHarness;
        opts.conflict ??= was.conflict;
        opts.mineMerge ??= was.mineMerge;
        if (!opts.takeUpstreamSkills.length) opts.takeUpstreamSkills = was.takeUpstreamSkills;
        opts.configPlan ||= was.configPlan;
        opts.noHostHistory ||= was.noHostHistory;
        opts.hermesHome ??= was.hermesHome;
        opts.hermesProfile ??= was.hermesProfile;
        opts.openclawWorkspace ??= was.openclawWorkspace;
        opts.noHooks ||= was.noHooks;
        if (!opts.noResolverOnly) opts.resolverOnly ||= was.resolverOnly;
        if (!opts.resolverOnly) opts.noResolverOnly ||= was.noResolverOnly;
        opts.approveHooks ||= was.approveHooks;
        opts.rule ??= was.rule;
      }
    }
    const seen = readJson(paths.journal, null)?.id;
    const ocFolders = guardOpenclawFolders(paths, env, opts, log);
    if (!opts.dryRun) unlock = takeLock(paths);
    if (opts.rollback) {
      let pinned = null;
      try { pinned = readJson(paths.state, null)?.openclaw_pins ?? null; } catch {}
      const launcherExistedBefore = fs.existsSync(hostLauncherPath(paths));
      let rollbackMineSave = null;
      if (!opts.dryRun) {
        let st = null;
        try { st = readJson(paths.state, null); } catch {}
        if (opts.noHostHistory && st && !st.harnesses?.openclaw) {
          throw new GskillsError('GSKILLS_USAGE', '--no-host-history is for OpenClaw installs only.', { fix: 'install.mjs --rollback' });
        }
        // --no-host-history lasts until "gskills mine host on", so it is
        // written down here and outlives the release the rollback restores.
        if (opts.noHostHistory && st?.harnesses?.openclaw) setHostCapture(paths, env, false, { expectedSetup: st.harnesses.openclaw });
        const saveEnv = opts.noHostHistory ? { ...env, GSKILLS_MINE_HOST: 'off' } : env;
        saveFirst(paths, saveEnv, st, log, { onMineSave: (m) => { rollbackMineSave = m; } });
      }
      const preRollbackState = readJson(paths.state, null);
      const gbForRb = (() => { const b = findGbrain(paths, env); return b ? new Gbrain(b, env) : null; })();
      const r = rollback(paths, { force: opts.force, dryRun: opts.dryRun, log, checked: seen, mine: (merges, o) => mine.rollbackMerges(paths, env, merges, o), unregister: (change, { expect }) => openclaw.unregister(env, paths.skills, { fix: 'install.mjs --rollback', expect }), preflightPluginHosts: (j, o) => preflightRollbackPluginHosts(paths, j, { ...o, env }), pluginHosts: (j, o) => rollbackPluginHosts(paths, j, { ...o, env }), hermesRollback: (tx, o) => hermes.rollbackHermesStructural(paths, tx, { ...o, env, gb: gbForRb }) });
      if (!opts.dryRun && r.mine) refreshPluginHosts(paths, readJson(paths.state, null), env, opts.json ? () => {} : log, { lock: false, editBaselineState: preRollbackState, skipHosts: r.restoredPluginHosts });
      if (!opts.dryRun) openclaw.refreshAfterRollback(r, paths, findGbrain(paths, env), env, log);
      if (!opts.dryRun && r.openclaw) openclaw.unpinAfterRollback(pinned, paths, findGbrain(paths, env), env, log, (sub) => homeCommand(paths, env, sub));
      if (!opts.dryRun) {
        try { updateHostLauncherAfterRollback(paths, env, { launcherExistedBefore }); } catch {}
      }
      log(opts.dryRun ? 'Dry run: nothing was changed.' : 'Rolled back install ' + r.id + ': restored ' + r.restored.length + ' paths.');
      if (opts.json && rollbackMineSave) log(JSON.stringify({ mine_save: rollbackMineSave }));
      return 0;
    }
    const resumed = opts.resume ? Journal.resumeSource(paths, { release: opts.release, origin: opts.origin && releaseOrigin(opts.origin, env), expectCommit: opts.expectCommit, expectManifest: opts.expectManifest, srcDir }) : null;
    let fetched = null;
    if (resumed || opts.release) {
      const r = fetchRelease({ tag: resumed?.tag ?? opts.release, origin: resumed?.origin ?? releaseOrigin(opts.origin, env), expectCommit: resumed?.commit ?? opts.expectCommit, expectManifest: resumed?.manifest_sha256 ?? opts.expectManifest, runtimeDir: srcDir, env, log });
      cleanup = r.cleanup;
      fetched = r.release;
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
    const origin = fetched ? { kind: 'release', origin: fetched.origin, tag: fetched.tag, commit: fetched.commit } : priorReceipt ? priorSource : { kind: setChange ? 'installed-copy' : 'checkout', path: srcDir, ...checkoutIdentity(srcDir) };
    const derived = buildManifest(dirSource(srcDir, { roots: [...PAYLOAD, ...RELEASE_RUNTIME] }), { inventory: false, commit: origin.commit ?? null, tag: origin.tag ?? null });
    const release = readReleaseManifest(srcDir, derived);
    const sourceManifest = release?.manifest ?? derived;
    if (opts.dryRun) log('Dry run: nothing will be changed.');
    const priorHarnesses = Object.keys(priorState?.harnesses ?? {});
    const resolved = resolveHarnesses(
      opts.harness ?? (priorHarnesses.includes('openclaw') ? ['openclaw'] : null),
      env,
      { skip: opts.skipHarness, prior: priorState?.harnesses ?? null, openclawWorkspace: opts.openclawWorkspace ?? priorState?.harnesses?.openclaw?.standalone_workspace ?? null },
    );
    const harnesses = resolved.harnesses;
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
    if (opts.configPlan && !onOpenclaw && !onHermes) throw new GskillsError('GSKILLS_USAGE', '--config-plan is for OpenClaw and Hermes installs only.', { fix: 'install.mjs --harness openclaw --config-plan   (or --harness hermes --config-plan)' });
    if (opts.noHostHistory && !onOpenclaw) throw new GskillsError('GSKILLS_USAGE', '--no-host-history is for OpenClaw installs only.', { fix: 'install.mjs --harness openclaw --no-host-history' });
    if (opts.openclawWorkspace && !onOpenclaw) throw new GskillsError('GSKILLS_USAGE', '--openclaw-workspace is for OpenClaw installs only.', { fix: 'install.mjs --harness openclaw --openclaw-workspace <dir>' });
    if ((opts.hermesHome || opts.hermesProfile || opts.noHooks || opts.resolverOnly || opts.noResolverOnly || opts.approveHooks) && !onHermes) {
      throw new GskillsError('GSKILLS_USAGE', 'Hermes options (--hermes-home, --hermes-profile, --resolver-only, --no-resolver-only, --no-hooks, --approve-hooks) require Hermes.', { fix: 'install.mjs --harness hermes' });
    }
    if (opts.noHooks && opts.approveHooks) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot pass both --no-hooks and --approve-hooks.', { fix: 'Use --no-hooks for discovery-only mode or --approve-hooks to enable and approve Hermes hooks' });
    }
    if (opts.resolverOnly && opts.noResolverOnly) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot pass both --resolver-only and --no-resolver-only.', { fix: 'Pick --resolver-only to route Hermes skills by path or --no-resolver-only to register skills.external_dirs' });
    }
    if (opts.resolverOnly && opts.noHooks) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --resolver-only with --no-hooks: Hermes needs either pre_llm_call hooks (--resolver-only) or skills.external_dirs (--no-hooks).', { fix: 'Use --resolver-only (path-routed hooks, no external_dirs) or --no-hooks (external_dirs, no hooks)' });
    }
    const hermesTarget = onHermes
      ? resolveHermesTarget({
          cliHome: opts.hermesHome ?? (!opts.hermesProfile && priorState?.harnesses?.hermes?.home ? priorState.harnesses.hermes.home : null),
          cliProfile: opts.hermesProfile,
          env,
        })
      : null;
    const hermesNoHooks = Boolean(opts.noHooks || (!opts.approveHooks && !opts.resolverOnly && priorState?.harnesses?.hermes?.hooks_disabled));
    const prelimHermesResolverOnly = Boolean(!hermesNoHooks && (opts.resolverOnly || (!opts.noResolverOnly && priorState?.harnesses?.hermes?.resolver_only)));
    if (onHermes && !opts.configPlan && !opts.dryRun) {
      hermes.preflightHermesManaged(hermesTarget, { env, noHooks: hermesNoHooks, resolverOnly: prelimHermesResolverOnly });
    }
    const ocState = onOpenclaw ? openclaw.openclawStateDir(env) : null;
    let resolver = null;
    let openclawStandaloneWorkspace = null;
    if (onOpenclaw) {
      openclaw.refuseOtherSetup(priorState?.harnesses?.openclaw, ocState, env);
      const explicitWs = opts.openclawWorkspace ?? (priorState?.install_profile === 'standalone' ? priorState?.harnesses?.openclaw?.standalone_workspace ?? null : null);
      const hasGbrainBin = Boolean(findGbrain(paths, env));
      if (!explicitWs && !fs.existsSync(ocState)) throw new GskillsError('GSKILLS_OPENCLAW_NOT_FOUND', 'openclaw is on PATH, but its state folder ' + ocState + ' does not exist, so this is not the gateway\'s OpenClaw setup.', { fix: 'Set OPENCLAW_STATE_DIR (or OPENCLAW_HOME, OPENCLAW_PROFILE) to what the gateway runs with, or pass --openclaw-workspace <dir>, then run the installer again', context: { state_dir: ocState } });
      context.openclaw_state = ocState;
      if (explicitWs || !hasGbrainBin) {
        const wsRes = openclaw.resolveStandaloneWorkspace(env, ocState, explicitWs);
        if (explicitWs) {
          if (!wsRes.ok) {
            throw new GskillsError('GSKILLS_USAGE', 'OpenClaw standalone workspace "' + explicitWs + '" is not a valid directory (' + wsRes.reason + ').', { fix: 'Pass an existing workspace directory with --openclaw-workspace <dir>.' });
          }
          openclawStandaloneWorkspace = wsRes.workspace;
        } else if (wsRes.ok) {
          openclawStandaloneWorkspace = wsRes.workspace;
          log('No GBrain detected; installing into standalone OpenClaw workspace ' + openclawStandaloneWorkspace + ' without modifying gateway config.');
        }
      }
      if (!openclawStandaloneWorkspace) {
        resolver = openclaw.checkGbrainHome(paths, ocState);
        if (!resolver) log('GBrain\'s OpenClaw skill resolver is not installed on this host, so OpenClaw picks skills by its own rules. gskills does not set the resolver up; that is the host\'s choice.');
      }
    }
    const raised = resolver && compareVersions(openclaw.RESOLVER_GBRAIN, manifest.floor) > 0;
    const ctx = { paths, env, prior: priorState, floor: raised ? openclaw.RESOLVER_GBRAIN : manifest.floor, floorWhy: raised ? ' on an OpenClaw host with GBrain\'s skill resolver installed: older GBrain does not index ' + openclaw.EXTRA_DIRS + ', so the resolver would never suggest gskills\' skills' : '', opts, log, fromInstalled: setChange, openclaw: onOpenclaw, openclawStandaloneWorkspace };
    refuseLinkedSkills(paths);
    refuseLinkedConfig(paths);
    if (openclawStandaloneWorkspace) {
      const wsRootAbs = path.resolve(openclawStandaloneWorkspace);
      const wsRootReal = openclaw.realPath(wsRootAbs);
      const assertWsSafe = (targetPath) => {
        const abs = path.resolve(targetPath);
        const rel = path.relative(wsRootAbs, abs);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new GskillsError('GSKILLS_USAGE', 'Refusing OpenClaw workspace path outside workspace root: ' + targetPath, {
            side: 'none',
            fix: 'Ensure workspace paths stay within ' + openclawStandaloneWorkspace + '.',
          });
        }
        let cur = wsRootAbs;
        for (const seg of rel.split(path.sep)) {
          cur = path.join(cur, seg);
          const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
          if (lst && lst.isSymbolicLink()) {
            throw new GskillsError('GSKILLS_USAGE', 'Refusing to follow symlink inside OpenClaw workspace: ' + cur, {
              side: 'none',
              fix: 'Replace the symlink at ' + cur + ' with a real directory or file, or choose another --openclaw-workspace <dir>.',
            });
          }
        }
        const realTarget = openclaw.realPath(abs);
        if (realTarget !== wsRootReal && !realTarget.startsWith(wsRootReal + path.sep)) {
          throw new GskillsError('GSKILLS_USAGE', 'Refusing OpenClaw workspace path resolving outside workspace root: ' + targetPath, {
            side: 'none',
            fix: 'Ensure no parent directory symlinks escape ' + openclawStandaloneWorkspace + '.',
          });
        }
      };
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
    const level = opts.level !== null ? parseLevel(opts.level, levels) : (priorState?.level ?? (onOpenclaw || !hasLevelsHarness || hasUnverifiedLevelsHarness ? 0 : levels.default));
    refuseUnverifiedLevel(levels, level, Object.keys(harnesses));
    const rule = opts.rule === 'default' ? null : opts.rule ?? priorState?.rule ?? null;
    refuseRule(levels, opts.rule, Object.keys(harnesses));
    if (onOpenclaw && level > 0 && !resolver && !opts.configPlan) openclaw.refusePinLevel({ n: level, version: null, agents: { resolver: false }, retry: 'install.mjs --harness openclaw --level ' + level + (opts.rule ? ' --rule ' + opts.rule : '') });
    if (opts.linkBrain && (!priorState || onOpenclaw)) throw new GskillsError('GSKILLS_USAGE', 'link-brain needs an existing Claude Code, Codex, Hermes Agent, Grok Build, or Muse Code install.', { fix: 'Run install.mjs first.' });
    const gbrain = await ensureGbrain(ctx);
    const profile = gbrain.bin ? 'gbrain' : 'standalone';
    const standalone = profile === 'standalone';
    if (onHermes && !standalone && opts.resolverOnly) {
      throw new GskillsError(
        'GSKILLS_USAGE',
        '--resolver-only requires standalone Hermes mode (without linked GBrain): GBrain-linked Hermes uses GBrain\'s skill_view hook, which needs skills.external_dirs.',
        { fix: 'Drop --resolver-only for GBrain-linked Hermes, or install standalone without GBrain' },
      );
    }
    const hermesResolverOnly = Boolean(onHermes && standalone && !hermesNoHooks && prelimHermesResolverOnly);
    if (onHermes && !standalone && priorState?.harnesses?.hermes?.resolver_only && !opts.noResolverOnly && !opts.quiet) {
      log('Switching Hermes from --resolver-only to skills.external_dirs so GBrain\'s skill_view hook can load gskills.');
    }
    const runtime = resolverRuntime(paths, { install_profile: profile, resolver_state_root: standalone && priorState?.install_profile === profile ? priorState.resolver_state_root : undefined, harnesses: onHermes ? { hermes: { ...(priorState?.harnesses?.hermes ?? {}), resolver_only: hermesResolverOnly } } : undefined }, env);
    const stateRoot = runtime.paths.stateRoot;
    if (opts.linkBrain && priorState?.install_profile === 'gbrain' && real(stateRoot) !== real(priorState.resolver_state_root) && fs.existsSync(path.join(priorState.resolver_state_root, 'config.json'))) {
      throw new GskillsError('GSKILLS_USAGE', 'The previously linked brain still exists at ' + priorState.resolver_state_root + '.', { fix: 'Uninstall gskills from that brain before installing against a different one. For a moved brain, set GBRAIN_HOME to the new parent folder and run gskills link-brain.' });
    }
    let linkedFollowDir = null;
    if (opts.linkBrain) {
      const fp = followPaths(env);
      const records = Object.values(readRecords(fp).sources);
      const target = destination(paths, env, readJson(paths.gbrainConfig));
      if (records.some((r) => heldOut(r, target))) throw new GskillsError('GSKILLS_USAGE', 'Linking would change where a private or local followed source sends its text.', { fix: 'Unfollow the affected source before linking, then review and follow it again with the new destination.' });
      if (records.some((r) => r.harnesses.includes('codex'))) linkedFollowDir = fp.codexSkills;
    }
    context.gbrain = gbrain.version ?? 'not installed';
    const gb = gbrain.bin ? new Gbrain(gbrain.bin, env) : null;
    if (onOpenclaw && level > 0) {
      if (opts.configPlan) throw new GskillsError('GSKILLS_USAGE', '--config-plan leaves OpenClaw\'s ' + openclaw.EXTRA_DIRS + ' as it is, so OpenClaw does not load gskills\' skills yet and gskills cannot pin them. Nothing was changed.', { fix: 'install.mjs --harness openclaw --config-plan --level 0, run the command it prints, then: gskills level ' + level + (rule === 'host' ? ' --rule host' : '') });
      const refusal = { n: level, version: gbrain.version, agents: openclaw.pinAgents(paths, env, ocState, { rule, ruleText: levels.rule }), retry: 'install.mjs --harness openclaw --level ' + level + (opts.rule ? ' --rule ' + opts.rule : '') };
      if (opts.dryRun) openclaw.refusePinLevel(refusal);
      else openclaw.refuseLevelUnpinning(gb, { ...refusal, paths, st: priorState && opts.rule === 'default' ? { ...priorState, rule: undefined } : priorState, save: (s) => writeJson(paths.state, s, 0o600) });
    }

    const sets = loadSets(srcDir);
    const chosen = chooseSets(sets, priorState, { ...opts, profile });
    const catalog = sourceSkills(srcDir);
    const modes = standalone ? readJson(path.join(srcDir, 'brain-modes.json'), null)?.skills : null;
    if (standalone && !modes) throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'This release predates standalone installs and needs a configured GBrain.', { fix: GBRAIN_INSTALL + ', then ' + GBRAIN_INIT + '; or install the current gskills release.' });
    if (standalone && catalog.some(({ name }) => !['none', 'optional', 'required'].includes(modes?.[name]?.brain_mode))) throw new GskillsError('GSKILLS_USAGE', 'This release does not classify all its skills for standalone use.', { fix: 'Use a release with brain-modes.json or configure GBrain first.' });
    const eligible = (s) => !standalone || modes[s.name].brain_mode !== 'required';
    if (standalone) log(catalog.filter((s) => !eligible(s)).length + ' brain-backed skills are available with gskills link-brain.');
    const source = catalog.filter((s) => eligible(s) && chosen.names.includes(setOf(sets, s.name)));
    let receiptSets = {};
    try { receiptSets = Object.fromEntries(Object.entries(readJson(paths.receipt, null)?.skills ?? {}).map(([n, r]) => [n, r.set ?? null])); } catch {}
    const moves = new Map();
    for (const s of catalog) {
      const rec = priorState?.skills?.[s.name];
      if (!eligible(s) || source.includes(s) || !rec || rec.kept || rec.composed_for || !fs.existsSync(path.join(paths.skills, s.name))) continue;
      const to = setOf(sets, s.name);
      const installedFrom = 'set' in rec ? rec.set : receiptSets[s.name] ?? null;
      if (priorState?.install_profile === 'standalone' && installedFrom === to && !rec.kept_after_move) continue;
      if (opts.removeSets.includes(to) || (installedFrom !== null && opts.removeSets.includes(installedFrom))) continue;
      const before = rec.kept_after_move;
      moves.set(s.name, { set: installedFrom, kept_after_move: { from: before ? before.from : installedFrom === to ? null : installedFrom, to, release: before?.to === to ? before.release : origin.tag ?? origin.commit ?? null }, announce: before?.to !== to });
    }
    const disabledSet = new Set(Array.isArray(priorState?.disabled_skills) ? priorState.disabled_skills : []);
    const initialInstalling = catalog.filter((s) => (source.includes(s) || moves.has(s.name)) && !disabledSet.has(s.name));
    const composeClosure = resolveSetClosure(catalog, initialInstalling, {
      sets,
      modes,
      standalone,
      removeSets: opts.removeSets,
      disabledSkills: disabledSet,
      dryRun: opts.dryRun,
      installedDir: paths.skills,
    });
    const installing = composeClosure.skills.filter((s) => !disabledSet.has(s.name));
    const notChosen = new Map(catalog.filter((s) => !installing.includes(s) && !disabledSet.has(s.name)).map((s) => [s.name, s]));
    if (disabledSet.size) log('Keeping disabled skills off: ' + [...disabledSet].sort().join(', ') + ' (re-enable with gskills skills on <name>).');
    // Release copies a followed source set aside for Codex come back first, so
    // the install plans against the folders it built; the follow-replaced
    // step sets them aside again.
    if (!opts.dryRun) restoreReplaced(paths, env);
    const existing = existingSkills(paths, { ownPlugin: claude.PLUGIN_ID, hermesHome: hermesTarget?.home ?? null, hermesConfigFile: hermesTarget?.configFile ?? null, env });
    const ocAgents = onOpenclaw && !openclawStandaloneWorkspace ? openclaw.hostSkills(env, ocState, { ours: paths.skills, extraDirs: openclaw.readExtraDirs(env, 'openclaw config get skills.load.extraDirs --json   (run as the gateway\'s user to see why), then run the installer again') }) : [];
    for (const a of ocAgents) for (const [name, source] of a.has) {
      if (!existing.has(name)) existing.set(name, []);
      existing.get(name).push({ harness: 'openclaw', where: a.label + ' (' + source + ')', agent: a.id, ...(a.copies.has(name) ? { dir: a.copies.get(name) } : {}) });
    }
    let installMineSave = null;
    if (!opts.dryRun && onOpenclaw && opts.noHostHistory) {
      setHostCapture(paths, env, false, { expectedSetup: priorState?.harnesses?.openclaw ?? null });
    }
    if (!opts.dryRun && !onOpenclaw) ctx.savedFirst = saveFirst(paths, env, priorState, log);
    else if (!opts.dryRun && onOpenclaw && priorState?.harnesses?.openclaw) {
      ctx.savedFirst = saveFirst(paths, env, priorState, log, {
        onMineSave: (m) => { installMineSave = m; },
        includeScheduleHint: setChange && !opts.quiet,
      });
    }
    const mineNow = mineSkills(paths, env, priorState);
    const waiting = opts.dryRun && mine.autosaveOn(paths) ? [...mineNow.values()].filter((s) => s.state === 'unsaved').map((s) => s.name) : [];
    if (waiting.length) log('Not saved yet: ' + waiting.join(', ') + '. A real run saves ' + (waiting.length > 1 ? 'them' : 'it') + ' to your history first, which this dry run doesn\'t, so a real run may keep a saved version of yours without asking where this dry run says it would ask.');
    const ownSavedAll = [...mineNow.values()].filter((s) => s.kind === 'own' && (s.state === 'saved' || s.state === 'local') && !installing.some((x) => x.name === s.name) && fs.existsSync(path.join(paths.skills, s.name))).map((s) => s.name);
    const ownSaved = ownSavedAll.filter((n) => !hasSkill(existing, n, 'claude-code'));
    const skillsDone = opts.resume && (readJson(paths.journal, null)?.steps ?? []).includes('skills');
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
      }
    } catch (e) {
      if (e.code === 'GSKILLS_PLUGIN_EDIT_CONFLICT' && ctx.savedFirst?.length) { e.message = e.message.replace(/so nothing was changed\.$/, 'so no installed skill was changed.'); Object.assign(e, savedFirstStop(ctx)); }
      throw e;
    }
    const plan = planSkills(paths, priorState, installing, existing, notChosen, Object.keys(harnesses), edited);
    const yours = [...plan.keep, ...plan.conflict].filter((s) => !s.drop);
    const notYours = opts.resume ? [] : opts.takeUpstreamSkills.filter((n) => !yours.some((s) => s.name === n));
    if (notYours.length) throw new GskillsError('GSKILLS_USAGE', '--take-upstream-skill names ' + notYours.join(', ') + ', which this install would not keep as an edited skill of yours. No installed skill was changed.', { ...savedFirstStop(ctx), fix: 'Name only skills you edited (gskills mine status lists them), or leave --take-upstream-skill out' });
    for (const s of yours.filter((x) => opts.takeUpstreamSkills.includes(x.name))) {
      for (const list of [plan.keep, plan.conflict]) if (list.includes(s)) list.splice(list.indexOf(s), 1);
      plan.update.push(s);
      log('Replacing your edits to "' + s.name + '" with the new release (--take-upstream-skill)' + (mineNow.get(s.name)?.state === 'saved' ? '; your version stays in your history (gskills mine log ' + s.name + ').' : '.'));
    }
    const settled = opts.resume ? mine.settleMerges(paths, env, readJson(paths.journal, null)?.mine?.merges ?? []) : [];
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
    const mineMerge = opts.mineMerge ?? priorState?.mine_merge ?? 'ask';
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
    if (!onOpenclaw) for (const id of claude.namespaceClashes(paths)) log('Warning: Claude Code also has a plugin named "' + claude.PLUGIN + '" from another source (' + id + '); its skill ids would clash with gskills\'. Disable it with: claude plugin disable ' + id);
    for (const s of plan.skipped) log('Skipping "' + s.name + '": ' + s.reason + ' (' + s.where.join(', ') + ').' + (plan.setAside.includes(s.name) ? ' gskills\' earlier copy moves to ' + path.join(paths.gskills, 'set-aside', s.name) + ', so it is not loaded twice.' : ''));
    for (const s of installing) {
      if (plan.skipped.some((k) => k.name === s.name)) continue;
      const where = (h) => existing.get(s.name).filter((e) => e.harness === h).map((e) => e.where).join(', ');
      for (const ph of Object.keys(harnesses).filter((h) => getHarness(h)?.pluginHost)) {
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
    const journal = Journal.open(paths, { argv, fromInstalled, dryRun: opts.dryRun, resume: opts.resume, source: fetched ?? { kind: setChange ? 'installed-copy' : 'checkout', path: srcDir }, openclaw: onOpenclaw ? openclaw.setupRecord(env, ocState) : null, roots: frozenRoots(paths), selectedHarnesses: Object.keys(harnesses), log });
    const bun = which('bun', env) ?? (process.versions.bun ? process.execPath : 'bun');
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
    try {
      await journal.step('runtime', async () => {
        if (!fromInstalled) {
          journal.touch(paths.app);
          say('copy the gskills runtime to ' + paths.app);
          if (!dry) copyRuntime(srcDir, paths.app);
        }
        const wrapper = path.join(paths.bunBin, 'gskills');
        if (!ownsCommand(paths, wrapper)) { log('Leaving the gskills command at ' + wrapper + ' alone: it runs another gskills home. Run this one\'s as: ' + ownCommand(paths, bun)); return; }
        journal.touch(wrapper);
        say('write the gskills command to ' + wrapper);
        if (!dry) writeFileAtomic(wrapper, '#!/bin/sh\n[ -n "$GSKILLS_HOME" ] || GSKILLS_HOME=' + shellQuote(paths.gskills) + '\nexport GSKILLS_HOME\nexec ' + shellQuote(bun) + ' --no-env-file --config=' + shellQuote(process.platform === 'win32' ? 'NUL' : '/dev/null') + ' ' + shellQuote(path.join(paths.app, 'lib', 'install', 'cli.mjs')) + ' "$@"\n', 0o755);
      });

      const state = priorState ? structuredClone(priorState) : { schema_version: 1, skills: {} };
      await journal.step('skills', async () => {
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
            try {
              safetyAudit = await mine.preAuditMerges(paths, env, [...toMerge.keys()], { safetyCfg, signal: AbortSignal.timeout(30_000) });
            } catch (e) {
              log('Safety-diff Layer 2 pre-audit could not run (' + (e.message ?? e) + '); keeping your saved version.');
              toMerge.clear();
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
        applyConfig(paths, cfg);
        fs.mkdirSync(paths.skills, { recursive: true });
        for (const s of [...plan.add, ...plan.update]) {
          const dest = path.join(paths.skills, s.name);
          fs.rmSync(dest, { recursive: true, force: true });
          fs.cpSync(s.dir, dest, { recursive: true, dereference: true, filter: repoSkillCopyFilter(s.dir) });
        }
        for (const name of plan.remove) fs.rmSync(path.join(paths.skills, name), { recursive: true, force: true });
        const ownBuilt = [...edited.keys()].filter((n) => !priorState?.skills?.[n]);
        for (const name of [...plan.same, ...plan.keep].map((s) => s.name).concat(plan.orphan, plan.setAside, ownBuilt)) {
          if (!edited.has(name)) continue;
          const dest = path.join(paths.skills, name);
          const from = edited.get(name);
          const digestOf = (p) => (isFolder(p) ? treeDigest(hashTree(p)) : sha256(fs.readFileSync(p)));
          const same = (rel) => { try { return digestOf(path.join(dest, rel)) === digestOf(path.join(from, rel)); } catch { return false; } };
          const links = isFolder(dest) ? fs.readdirSync(dest, { recursive: true }).filter((rel) => fs.lstatSync(path.join(dest, rel)).isSymbolicLink() && same(rel)).map((rel) => [rel, fs.readlinkSync(path.join(dest, rel))]) : [];
          fs.rmSync(dest, { recursive: true, force: true });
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
          fs.rmSync(dest, { recursive: true, force: true });
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(path.join(paths.skills, name), dest);
        }
        const conventions = gbrain.bin && gbrainConventions(gbrain.bin);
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
        const pluginHarnesses = Object.keys(harnesses).filter((h) => getHarness(h)?.pluginHost);
        for (const [name, rec] of Object.entries(skills)) {
          delete rec.left_out;
          const leftOut = pluginHarnesses.filter((h) => hasSkill(existing, name, h));
          if (leftOut.length) rec.left_out = leftOut;
        }
        Object.assign(state, {
          install_profile: profile, resolver_state_root: stateRoot,
          ...(standalone && path.resolve(paths.gskills) === stateRoot ? {
            standalone_cleanup: LOCAL_RESOLVER_FILES.filter((rel) => state.standalone_cleanup?.includes(rel) ||
              ((rel !== 'skill-index/claude-code-plugins' || harnesses['claude-code']) && (rel !== 'skill-index/codex-user' || harnesses.codex) && (rel !== 'skill-index/hermes-user' || harnesses.hermes) &&
                !fs.lstatSync(path.join(stateRoot, rel), { throwIfNoEntry: false }))),
          } : {}),
          gskills_version: manifest.version,
          installed_at: new Date().toISOString(),
          skills_dir: paths.skills,
          skills,
          config: configRecord(cfg, state.config),
          sets: chosen.names,
          all_sets: chosen.all,
          skipped: plan.skipped,
          ...(disabledSet.size ? { disabled_skills: [...disabledSet].sort() } : {}),
          harnesses: Object.fromEntries(Object.entries(harnesses).map(([h, v]) => {
            if (h === 'openclaw') {
              const prevOc = priorState?.harnesses?.openclaw;
              const prevStandalone = prevOc?.standalone_workspace
                ? {
                    standalone_workspace: prevOc.standalone_workspace,
                    ...(Array.isArray(prevOc.workspace_skills) ? { workspace_skills: prevOc.workspace_skills } : {}),
                    ...(Array.isArray(prevOc.workspace_disabled_skills) ? { workspace_disabled_skills: prevOc.workspace_disabled_skills } : {}),
                    ...(Array.isArray(prevOc.workspace_lib_files) ? { workspace_lib_files: prevOc.workspace_lib_files } : {}),
                    ...(prevOc.workspace_lib_digests ? { workspace_lib_digests: prevOc.workspace_lib_digests } : {}),
                    ...(Array.isArray(prevOc.workspace_config_files) ? { workspace_config_files: prevOc.workspace_config_files } : {}),
                    ...(prevOc.workspace_config_digests ? { workspace_config_digests: prevOc.workspace_config_digests } : {}),
                  }
                : (openclawStandaloneWorkspace ? { standalone_workspace: openclawStandaloneWorkspace, workspace_skills: [], workspace_lib_files: [], workspace_config_files: [] } : {});
              return [h, { version: v, ...openclaw.setupRecord(env, ocState), ...prevStandalone, folders: ocFolders, diffs }];
            }
            if (h === 'hermes') {
              const prev = priorState?.harnesses?.hermes;
              if (prev?.home && path.resolve(prev.home) !== path.resolve(hermesTarget.home)) {
                return [h, { ...prev }];
              }
              return [h, { ...(prev ?? {}), version: v, home: hermesTarget.home, profile: hermesTarget.profile, config_file: hermesTarget.configFile, allowlist_file: hermesTarget.allowlistFile, catalog: hermes.CATALOG }];
            }
            if (PLUGIN_HOST_IDS.includes(h)) {
              const prev = priorState?.harnesses?.[h];
              return [h, prev && prev.status !== 'failed' ? { ...prev, version: v } : { version: v, status: 'pending' }];
            }
            const catalog = catalogFor(h);
            return [h, catalog ? { version: v, catalog } : { version: v }];
          })),
          pins: state.pins ?? {},
          session_start: state.session_start ?? {},
          mine_merge: (opts.mineMerge ?? state.mine_merge) === 'auto' ? 'auto' : undefined,
          rule: rule ?? undefined,
        });
        writeJson(paths.state, state, 0o600);
      });
      const installedNames = () => Object.keys(readJson(paths.state, { skills: {} }).skills ?? {}).sort();

      if (harnesses['claude-code']) {
        await journal.step('claude-plugin', async () => {
          for (const p of claude.claudeTouched(paths)) journal.touch(p);
          const recs = readJson(paths.state, { skills: {} }).skills ?? {};
          const names = (dry
            ? [...plan.add, ...plan.update, ...plan.same, ...plan.keep].map((s) => s.name).filter((n) => !hasSkill(existing, n, 'claude-code'))
            : installedNames().filter((n) => !recs[n]?.left_out?.includes('claude-code'))).concat(ownSaved).sort();
          const version = computeBundleVersion(paths, names, manifest.version);
          say('build the local Claude Code plugin ' + claude.PLUGIN_ID + ' (' + names.length + ' skills) in ' + paths.marketplace + ' and install it with "claude plugin install"');
          if (dry) return;
          const unrecorded = !readJson(paths.state, {}).plugin_digests && fs.existsSync(claude.pluginSkills(paths));
          claude.buildMarketplace(paths, names, version);
          try { mine.rehydrateLinkedClaudeLinks(paths); } catch {}
          const backup = journal.data.touched.find((t) => t.path === paths.marketplace)?.backup;
          if (unrecorded && backup) log('gskills has no record of what an earlier version built in ' + claude.pluginSkills(paths) + ', so it rebuilt that folder without looking for your edits there. The earlier copy is in ' + path.join(backup, path.relative(paths.marketplace, claude.pluginSkills(paths))));
          writeJson(paths.state, { ...readJson(paths.state), plugin_digests: Object.fromEntries(names.map((n) => [n, installedDigest(path.join(claude.pluginSkills(paths), n))])) }, 0o600);
          claude.installPlugin(paths, version, env);
        });
        if (!standalone) await journal.step('claude-resolver', async () => {
          for (const p of claude.claudeTouched(paths)) journal.touch(p);
          journal.touch(paths.gbrainConfig);
          say('run gbrain setup claude-code --skill-loading resolve');
          if (!dry) gb.setup('claude-code');
        });
        await journal.step('claude-hooks', async () => {
          journal.touch(paths.claudeSettings);
          say('add gskills\' UserPromptSubmit, SessionStart and Skill activation hooks to ' + paths.claudeSettings);
          if (!dry) claude.writeHooks(paths, bun, stateRoot);
        });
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
        if (!standalone) await journal.step('codex-dirs', async () => {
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
        if (!standalone) await journal.step('codex-resolver', async () => {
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
          if (!standalone) journal.touch(paths.gbrainConfig);
          say((opts.configPlan ? 'plan Hermes Agent configuration for ' : 'configure Hermes Agent in ') + hermesTarget.configFile + (hermesNoHooks ? ' (discovery-only, --no-hooks)' : hermesResolverOnly ? ' (resolver-only: path-routed pre_llm_call/post_tool_call hooks, no external_dirs)' : standalone ? ' (skills.external_dirs + pre_llm_call/post_tool_call hooks)' : ' (GBrain split ownership: skills.external_dirs + gbrain setup hermes)'));
          const liveState = dry ? (priorState ?? { skills: {} }) : readJson(paths.state);
          hermesInstallResult = hermes.installHermes(paths, {
            priorState,
            target: hermesTarget,
            bun,
            stateRoot,
            standalone,
            gb,
            env,
            dryRun: dry,
            configPlan: opts.configPlan,
            noHooks: hermesNoHooks,
            resolverOnly: hermesResolverOnly,
            resolverOnlyExplicit: opts.resolverOnly,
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
                try {
                  const fp = followPaths(env);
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

      const failedAutoHosts = new Map();
      for (const h of PLUGIN_HOST_IDS) {
        if (!harnesses[h]) continue;
        await journal.step(h + '-plugin', async () => {
          journal.touch(stageDirFor(paths, h));
          journal.touch(paths.state);
          say('build the ' + harnessLabel(h) + ' plugin bundle in ' + stageDirFor(paths, h) + ' and install it' + (h === 'grok' ? ' with "grok plugin install --trust"' : ' with "muse plugins install --scope user"'));
          if (dry) return;
          const liveState = readJson(paths.state);
          try {
            const { record } = syncPluginHost(h, paths, { ...pluginInputs(paths, liveState, h, env), state: liveState, env, journal, log });
            liveState.harnesses[h] = record;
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
            const res = detachPluginHost(h, paths, { stateRecord: rec, env, journal, log });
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
            } else if (liveState.pending_detach?.[h]) {
              delete liveState.pending_detach[h];
              if (!Object.keys(liveState.pending_detach).length) delete liveState.pending_detach;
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

      if (onOpenclaw && openclawStandaloneWorkspace) await journal.step('openclaw-standalone-workspace', async () => {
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
        const wsRootReal = openclaw.realPath(path.resolve(openclawStandaloneWorkspace));
        const assertWorkspaceContained = (targetPath) => {
          const abs = path.resolve(targetPath);
          const rel = path.relative(path.resolve(openclawStandaloneWorkspace), abs);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new GskillsError('GSKILLS_USAGE', 'Refusing OpenClaw workspace path outside workspace root: ' + targetPath, {
              fix: 'Ensure workspace paths stay within ' + openclawStandaloneWorkspace + '.',
            });
          }
          let cur = path.resolve(openclawStandaloneWorkspace);
          for (const seg of rel.split(path.sep)) {
            cur = path.join(cur, seg);
            const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
            if (lst && lst.isSymbolicLink()) {
              throw new GskillsError('GSKILLS_USAGE', 'Refusing to follow symlink inside OpenClaw workspace: ' + cur, {
                fix: 'Replace the symlink at ' + cur + ' with a real directory or file, or choose another --openclaw-workspace <dir>.',
              });
            }
          }
          const real = openclaw.realPath(abs);
          if (real !== wsRootReal && !real.startsWith(wsRootReal + path.sep)) {
            throw new GskillsError('GSKILLS_USAGE', 'Refusing OpenClaw workspace path resolving outside workspace root: ' + targetPath, {
              fix: 'Ensure no parent directory symlinks escape ' + openclawStandaloneWorkspace + '.',
            });
          }
        };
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
        const skillDirDigest = (dir) => {
          const lst = fs.lstatSync(dir, { throwIfNoEntry: false });
          if (!lst || !lst.isDirectory()) return null;
          try { return treeDigest(hashTree(dir, { markLinks: true })); } catch { return null; }
        };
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
          const ownedTargets = [];
          const touchOwned = (p) => {
            assertWorkspaceContained(p);
            const abs = path.resolve(p);
            journal.touch(abs, { removeEmptyParent: true });
            ownedTargets.push(abs);
          };

          const toWriteSkills = [];
          const skippedSkills = [];
          const keptEditedSkills = [];
          const preservedSkillDigests = {};
          for (const name of uniqueCandidates) {
            if (disabledSet.has(name)) continue;
            const src = path.join(paths.skills, name);
            if (!dry && !fs.existsSync(src)) continue;
            const dest = path.join(wsSkills, name);
            const wasOwned = priorWsSkills.has(name) || priorWsDisabledSkills.has(name);
            const destLst = fs.lstatSync(dest, { throwIfNoEntry: false });
            if (destLst && !wasOwned) {
              skippedSkills.push(name);
              continue;
            }
            assertWorkspaceContained(dest);
            if (destLst && wasOwned) {
              const recD = priorWsSkillDigests[name];
              const curD = skillDirDigest(dest);
              if (recD && curD !== recD) {
                keptEditedSkills.push(name);
                preservedSkillDigests[name] = recD;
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
              if (recD && skillDirDigest(dest) !== recD) {
                keptEditedSkills.push(name);
                preservedSkillDigests[name] = recD;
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
          journal.data.openclaw_standalone_targets = [...new Set(ownedTargets)];
          journal.save();

          fs.mkdirSync(wsSkills, { recursive: true });
          const nextSkillDigests = { ...preservedSkillDigests };
          for (const name of toWriteSkills) {
            const src = path.join(paths.skills, name);
            const dest = path.join(wsSkills, name);
            fs.rmSync(dest, { recursive: true, force: true });
            fs.cpSync(src, dest, { recursive: true, dereference: true });
            const d = skillDirDigest(dest);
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
            standalone_workspace: openclawStandaloneWorkspace,
            workspace_skills: [...new Set([...toWriteSkills, ...keptEditedSkills])].sort(),
            workspace_skill_digests: nextSkillDigests,
            workspace_disabled_skills: preservedDisabledSkills,
            workspace_lib_files: [...ownedLibToWrite.keys()].sort(),
            workspace_lib_digests: nextLibDigests,
            workspace_config_files: [...ownedConfigToWrite.keys()].sort(),
            workspace_config_digests: nextConfigDigests,
          };
          writeJson(paths.state, liveState, 0o600);
        } finally {
          fs.rmSync(stageLib, { recursive: true, force: true });
        }
      });

      if (onOpenclaw && !openclawStandaloneWorkspace) await journal.step('openclaw-register', async () => {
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
      planned ??= journal.data.openclaw_plan ?? null;

      if (standalone) await journal.step('standalone-index', async () => {
        for (const h of Object.keys(harnesses)) {
          const catalog = catalogFor(h);
          if (!catalog) continue;
          journal.touch(path.join(stateRoot, 'skill-index', catalog));
          say('build the local skill index for ' + h);
          if (!dry) await indexStandalone(paths, readJson(paths.state), h, standaloneDirs(paths, env, h), env);
        }
      });
      if (!standalone && (hermesInstallResult?.needsLocalHermesIndex || (!dry && readJson(paths.state, {})?.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback'))) await journal.step('hermes-local-index', async () => {
        journal.touch(path.join(paths.gskills, 'config.json'));
        journal.touch(path.join(paths.gskills, 'skill-index', hermes.CATALOG));
        say('build the local Hermes fallback skill index');
        if (!dry) {
          const liveState = readJson(paths.state);
          const hermesRt = resolverRuntime(paths, liveState, env, 'hermes');
          configureStandalone(hermesRt, { ...liveState, harnesses: { hermes: liveState.harnesses.hermes } }, { pins: {}, session_start: {} });
          await indexStandalone(paths, { ...liveState, resolver_state_root: paths.gskills }, 'hermes', standaloneDirs(paths, env, 'hermes'), env);
        }
      });
      if (!onOpenclaw && !standalone && hasGbrainSetup) await journal.step('session-budget', async () => {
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
        if (!onOpenclaw && hasLevelsHarness) journal.touch(runtime.paths.configFile);
        journal.touch(paths.state);
        if (hasLevelsHarness || onOpenclaw) {
          say('set initiative level ' + level + ' (' + levels.levels[String(level)].name + '): ' + (standalone ? 'local' : 'GBrain') + ' pins and the session-start list');
          if (!dry) applyLevel(paths, readJson(paths.state), levels, level, gb);
        } else {
          say('record initiative level ' + level + ' (' + levels.levels[String(level)].name + ', Level 0 plugin hosts have no hooks)');
          if (!dry) {
            const st = readJson(paths.state);
            st.level = level;
            st.pins = Object.fromEntries(Object.keys(st.harnesses ?? {}).map((h) => [h, []]));
            st.session_start = Object.fromEntries(Object.keys(st.harnesses ?? {}).map((h) => [h, []]));
            writeJson(paths.state, st, 0o600);
          }
        }
      });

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
        if (!usable.length) {
          const firstErr = failedAutoHosts.values().next().value;
          throw firstErr ?? new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'No harness finished usable after installation.', {
            side: 'partial',
            fix: 'Fix the harness error above and run install.mjs again.',
          });
        }
        const clash = Object.keys(st.skills).filter((n) => usable.every((h) => hasSkill(existing, n, h) && !st.skills[n]?.left_out?.includes(h)));
        if (clash.length) throw new GskillsError('GSKILLS_PARTIAL_INSTALL', 'These skills are installed twice: ' + clash.join(', ') + '.', { fix: 'install.mjs --rollback, then remove the other copies and install again' });
        if (harnesses['claude-code'] && !hooksWiredFor('claude-code', paths)) throw new GskillsError('GSKILLS_HOOKS_FAILED', 'gskills\' Claude Code hooks are not in ' + paths.claudeSettings + ' after writing them.', { fix: 'install.mjs --resume' });
        if (harnesses.codex && !hooksWiredFor('codex', paths)) throw new GskillsError('GSKILLS_HOOKS_FAILED', 'gskills\' Codex hooks are missing after writing them.', { fix: 'install.mjs --resume' });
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
        writeReceipt(paths, {
          id: journal.data.id,
          manifest: sourceManifest,
          manifestRaw: release?.raw,
          runtimeDigest: derived.runtime_digest,
          source: { ...origin, ...(release ? { tag: release.manifest.tag ?? null, release_commit: release.manifest.commit ?? null } : {}), manifest_origin: release ? 'release' : 'derived' },
          gbrain: gbrain.version,
          harnesses: Object.fromEntries(Object.entries(harnesses).filter(([h]) => st.harnesses?.[h]?.status !== 'failed').map(([h, v]) => [h, v])),
          level: st.level,
          sets: st.sets,
          allSets: st.all_sets,
          skills,
          guardTable: loadTable(srcDir).digest ?? null,
        });
        writeJson(paths.state, { ...st, receipt_id: journal.data.id }, 0o600);
      });
      if (resolver) await journal.step('openclaw-index', async () => {
        if (planned) return;
        say('refresh GBrain\'s OpenClaw skill resolver: ' + openclaw.INDEX_COMMAND + ' (the gateway is not restarted)');
        if (dry) return;
        const pending = openclaw.refreshIndex(gbrain.bin, env);
        if (pending) throw new GskillsError('GSKILLS_OPENCLAW_INDEX_PENDING', '"' + pending.command + '" failed, so GBrain\'s OpenClaw skill resolver does not suggest the skills in ' + paths.skills + ' yet. OpenClaw itself loads them.', { cause: new Error(pending.cause), fix: 'install.mjs --resume   (or run "' + pending.command + '" as the gateway\'s user, with its GBRAIN_HOME)' });
      });
      if (resolver && (level > 0 || Object.keys(priorState?.openclaw_pins ?? {}).length)) await journal.step('openclaw-pins', async () => {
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
    } catch (e) {
      journal.fail(e);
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
    log('gskills is installed: ' + Object.keys(st.skills).length + ' skills for ' + activeNames.join(' and ') + (standalone ? ', standalone.' : ', on GBrain ' + gbrain.version + '.') + (failedNames.length ? ' (failed: ' + failedNames.join(', ') + ')' : ''));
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
    if (onOpenclaw) {
      if (!priorState?.harnesses?.openclaw) {
        const firstCap = mine.autoCaptureOpenclaw(paths, env, st, { log, includeScheduleHint: setChange && !opts.quiet });
        if (firstCap?.ran) installMineSave = firstCap;
      }
      for (const line of openclaw.pinLines(st, levels.rule)) log(line);
      for (const line of ocSummary) log(line);
      if (openclawStandaloneWorkspace) log('Standalone OpenClaw workspace ready at ' + openclawStandaloneWorkspace + ' (skills/, lib/, and config/ copied; OpenClaw gateway config was not modified).');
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
    } else log('Start a new ' + Object.keys(harnesses).map(harnessLabel).join(' or ') + ' session to load the skills.');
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
  } catch (e) {
    return reportError(e, { json: opts.json, traceDir: paths.traces, context });
  } finally {
    unlock?.();
    cleanup?.();
  }
}
