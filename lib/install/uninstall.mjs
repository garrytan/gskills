import fs from 'node:fs';
import path from 'node:path';
import { editGeminiHooks, editMuseHooks } from '../core/hooks.js';
import { editGeminiIncludeDir } from './gemini.mjs';
import { LOCAL_RESOLVER_FILES, pruneResolverBundles } from './resolver.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as grokBot from './grok-bot.mjs';
import * as hermes from './hermes.mjs';
import { configPathFor, getHarness, HARNESS_IDS, harnessLabel, RESOLVER_ONLY_ONLY_HARNESSES } from './harnesses.mjs';
import { detachPluginHost, PLUGIN_HOST_IDS } from './plugin-host.mjs';
import { DOCS, GskillsError } from './errors.mjs';
import { findGbrain, Gbrain, SHARED } from './gbrain.mjs';
import { hasLocalGbrain, isRemoteProfile, usesLocalResolver } from './profile.mjs';
import { digestAt, keepUnless, recoverSwaps, retireJournal, swapFolder, unfinishedInstall, unfinishedMessage } from './install-run.mjs';
import { appAsReceipt, homeCommand, isOwnLauncher, openclawCommand, ownsCommand, saveFirst, SESSION_BUDGET, takeLock } from './main.mjs';
import { detach, keepBases } from './mine.mjs';
import { readPrivateSources, writePrivateSources } from './mine-track.mjs';
import { hostLauncherKind, hostLauncherPath, hostSchedule } from './mine-host.mjs';
import { EXTRA_DIRS, hasResolver, openclawFolders, openclawStateDir, realPath, refuseCommandInside, refuseOtherSetup, refuseOverlap, refreshIndex, relativeNotice, unpin, unregister } from './openclaw.mjs';
import { NOTICE_PLUGIN_ID, removeNoticePlugin } from './openclaw-notice.mjs';
import { detachOpenclawMetaSkill, detachOpenclawPlugin } from './openclaw-plugin.mjs';
import { FOLDER_HOST_DIGEST_V2, isSlotContained, removeManagedFileIfUnedited, removeManagedSlotIfUnedited } from './folder-host.mjs';
import { installedDigest } from './receipt.mjs';
import { syncGuard } from './guard.mjs';
import { priorMode } from './guard-codex.mjs';
import { builtDigests, isFolder } from './skills.mjs';
import { ask, gskillsPaths, hashTree, isTTY, readJson, sha256, shellQuote, treeDigest, which, writeFileAtomic, writeJson } from './util.mjs';
import { drifted } from '../follow/apply.mjs';
import { findEdits } from '../follow/edits.mjs';
import { folderDigest, followPaths, isDir, MARKET, readRecords, writeRecords } from '../follow/follows.mjs';
import { removeLedgerFiles } from '../../hooks/notified.mjs';
import { removeNotes } from '../../hooks/refused.mjs';
import { removeSchedule, removeSyncLauncher, syncLauncherKind, writeSyncLauncher } from './schedule.mjs';
import { acquireSyncLock, readSyncState, retireGeneration, syncPaths } from './sync-state.mjs';
import { keepChoice } from './telemetry.mjs';
import { moreIndexDir, toldFile } from './more.mjs';

const CODEX_DIRS = 'skills.resolver.per_harness.codex.dirs';
const BUDGET = 'skills.resolver.session_token_budget';

// GBrain's index of a program's skills, once gskills' own are out of it. GBrain
// keeps the old index when not one skill is left, and would go on suggesting
// what is gone, so its skill suggestions are then turned off for that program.
// Returns the command that is left to run, or null.
function refreshGbrainIndex(gb, harness, log) {
  const args = ['setup', harness, '--skills-index-only'];
  const written = (a) => ['gbrain', ...a].map(shellQuote).join(' ');
  const r = gb.run(args, { timeout: 600_000 });
  if (r.status === 0) return null;
  if (!/skill_resolver_setup_incomplete/.test(r.stderr + r.stdout) || !/no user-level skill directory exists|found no model-invocable skill/.test(r.stderr + r.stdout)) return written(args);
  const off = [...args, '--skill-loading', 'off'];
  if (gb.run(off, { timeout: 600_000 }).status !== 0) return written(off);
  log(harnessLabel(harness) + ' has no skills left, so GBrain no longer suggests any there. If you add some: ' + written(['setup', harness, '--skill-loading', 'resolve']));
  return null;
}

function hasHermesGbrainResolverDirs(hRec) {
  if (!hRec || typeof hRec !== 'object') return false;
  if (Array.isArray(hRec.owned?.gbrain_resolver_dirs_added) && hRec.owned.gbrain_resolver_dirs_added.length > 0) return true;
  const deferred = [
    ...(hRec.deferred_cleanup ? [hRec.deferred_cleanup] : []),
    ...(Array.isArray(hRec.deferred_cleanups) ? hRec.deferred_cleanups : []),
  ];
  return deferred.some((item) => {
    const owned = item?.owned ?? item?.remaining_owned ?? null;
    return Array.isArray(owned?.gbrain_resolver_dirs_added) && owned.gbrain_resolver_dirs_added.length > 0;
  });
}

function findLocalGbrainExcluding(paths, env, excludeBin) {
  const excludeReal = excludeBin ? realPath(excludeBin) : null;
  const dirs = [
    ...String(env.PATH || '').split(path.delimiter).filter(Boolean),
    paths.bunBin,
  ];
  const seen = new Set();
  for (const dir of dirs) {
    const candidate = path.join(dir, 'gbrain');
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isDirectory()) continue;
      if (excludeReal && realPath(candidate) === excludeReal) continue;
      return candidate;
    } catch {}
  }
  return null;
}

function resolveLocalGbrainForUninstall(paths, state, env) {
  const standalone = usesLocalResolver(state);
  if (standalone) {
    const hRec = state.harnesses?.hermes ?? state.pending_detach?.hermes ?? null;
    const hasLeftoverGbrainArtifacts = Boolean(
      Object.keys(state.gbrain_pins ?? {}).length > 0 ||
      (Array.isArray(hRec?.gbrain_pins_failed) && hRec.gbrain_pins_failed.length > 0) ||
      hRec?.gbrain_reindex_pending ||
      hasHermesGbrainResolverDirs(hRec),
    );
    if (!hasLeftoverGbrainArtifacts) return null;
    if (!fs.existsSync(paths.gbrainConfig)) return null;
  }
  const excludeBin = isRemoteProfile(state) ? state.gbrain_bin : null;
  const candidate = findGbrain(paths, env);
  if (candidate && (!excludeBin || realPath(candidate) !== realPath(excludeBin))) {
    return candidate;
  }
  if (!excludeBin) return null;
  return findLocalGbrainExcluding(paths, env, excludeBin);
}

function canonicalGrokBotRecordDir(rec) {
  if (!rec) return null;
  if (rec.workflows_dir_real) return path.resolve(rec.workflows_dir_real);
  if (!rec.workflows_dir) return null;
  return realPath(path.resolve(rec.workflows_dir));
}

function effectiveGrokBotFullRecords(state) {
  const candidates = [];
  if (state.harnesses?.['grok-bot']?.workflows_dir) candidates.push({ kind: 'active', rec: state.harnesses['grok-bot'] });
  if (state.pending_detach?.['grok-bot']?.workflows_dir) candidates.push({ kind: 'pending', rec: state.pending_detach['grok-bot'] });
  for (const p of grokBot.normalizePreservedGrokBotRecords(state.preserved_grok_bot)) {
    candidates.push({ kind: 'preserved', rec: p });
  }
  const byCanon = new Map();
  const records = [];
  for (const entry of candidates) {
    const canon = canonicalGrokBotRecordDir(entry.rec);
    if (canon && byCanon.has(canon)) {
      const existing = byCanon.get(canon);
      existing.rec = {
        ...existing.rec,
        installed: { ...(entry.rec.installed ?? {}), ...(existing.rec.installed ?? {}) },
      };
    } else {
      const item = { kind: entry.kind, rec: { ...entry.rec, installed: { ...(entry.rec.installed ?? {}) } } };
      if (canon) byCanon.set(canon, item);
      records.push(item);
    }
  }
  return records;
}

function isEmptySkeletonValue(val, allowedKeys = null) {
  if (Array.isArray(val)) return val.length === 0;
  if (!val || typeof val !== 'object') return false;
  for (const [k, v] of Object.entries(val)) {
    if (allowedKeys && !allowedKeys.has(k)) return false;
    if (!isEmptySkeletonValue(v, null)) return false;
  }
  return true;
}

function removeEmptySkeletonJson(filePath, allowedKeys) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;
  try {
    const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
    if (!isEmptySkeletonValue(doc, allowedKeys)) return false;
    fs.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function resolveCreatedHostFile(entry, fallbackPath = null) {
  if (typeof entry === 'string' && entry.length > 0) return entry;
  if (entry === true) return fallbackPath;
  return null;
}

const CLAUDE_SKELETON_KEYS = new Set(['hooks', 'enabledPlugins', 'extraKnownMarketplaces', 'permissions']);
const CODEX_SKELETON_KEYS = new Set(['hooks']);
const MUSE_SKELETON_KEYS = new Set(['schema_version', 'plugins', 'hooks']);
const GEMINI_SKELETON_KEYS = new Set(['hooks', 'context']);
const OURS = ['app', 'app-generations', 'lib-bundles', 'skills', 'lib', 'config', 'set-aside', 'state.json', 'install-unfinished.json', 'install-receipt.json', 'release-manifest.json', 'upgrade-diffs', 'traces', 'logs', 'claude-marketplace', 'follow', 'followed', 'hermes-followed', 'guard', 'mine.seen.json', 'sync', 'sync.lock'];

function parseUninstallArgs(argv) {
  let requested = null;
  let dryRun = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--harness') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new GskillsError('GSKILLS_USAGE', '--harness needs a comma-separated list of harnesses.', { fix: 'gskills uninstall --harness <id> --yes' });
      }
      requested = next.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--harness=')) {
      requested = a.slice('--harness='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a === '--dry-run') {
      dryRun = true;
    } else if (a === '--help' || a === '-h') {
      help = true;
    } else if (a === '--yes' || a === '-y' || a === '--json' || a === '--force') {
      // accepted flags
    } else {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown uninstall option: ' + a + '.', { fix: 'Use: gskills uninstall [--harness <list>] [--dry-run] [--yes] [--force] [--json]' });
    }
  }
  if (requested) {
    if (!requested.length) throw new GskillsError('GSKILLS_USAGE', '--harness needs at least one harness.', { fix: 'gskills uninstall --harness <id> --yes' });
    const knownUninstall = [...HARNESS_IDS, ...RESOLVER_ONLY_ONLY_HARNESSES];
    const unknown = requested.filter((h) => !knownUninstall.includes(h));
    if (unknown.length) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown harness in --harness: ' + unknown.join(', ') + '.', { fix: 'Use known harnesses: ' + knownUninstall.join(', ') });
    }
  }
  return { requestedHarnesses: requested ? [...new Set(requested)] : null, dryRun, help };
}
// Folders of OURS whose edits an uninstall copies out.
const COPIED = ['skills', 'config', 'set-aside', 'claude-marketplace', 'followed', 'hermes-followed', 'follow/claude-marketplace', 'sync/staged', 'sync/work'];
// The history of the user's own skills and their held private copies, which an
// uninstall never removes, and the choice about usage counts.
const HISTORY = ['mine', 'held', 'mine.off', 'restored', 'private', 'migrations', 'kept-edits', 'journal', 'telemetry'];

// What the user changed or added under ~/.gskills, which an uninstall copies out
// instead of deleting: anything in skills/ the last install didn't record or
// whose files differ from its record, a skill in the plugin folder Claude Code
// loads that differs from what the last install built there or from the
// ~/.gskills/skills copy it was built from, edited settings files, and everything in set-aside/. GBrain's shared files (conventions/ and _brain-filing-rules.md)
// are copies every install replaces.
function linkedOwnedEntries(paths) {
  const privSources = readPrivateSources(paths);
  const ownedLinks = new Set();
  const ownedCopies = new Map();
  for (const s of Object.values(privSources.sources ?? {})) {
    if (s?.kind !== 'linked' || s.untracked) continue;
    for (const p of Array.isArray(s.loaded_links) ? s.loaded_links : []) ownedLinks.add(path.resolve(p));
    for (const [copyPath, meta] of Object.entries(s.loaded_copies ?? {})) {
      ownedCopies.set(path.resolve(copyPath), meta);
    }
  }
  return { ownedLinks, ownedCopies };
}

const claudePluginUserFiles = (paths, state, linked = linkedOwnedEntries(paths)) => claude.claudePluginUserFiles(paths, state, linked);

function userFiles(paths, state) {
  const out = [];
  const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const linked = linkedOwnedEntries(paths);
  for (const e of list(paths.skills)) {
    if (SHARED.includes(e.name)) {
      if (state.shared_digests?.['skills/' + e.name] !== digestAt(path.join(paths.skills, e.name))) out.push(path.join('skills', e.name));
      continue;
    }
    const full = path.resolve(path.join(paths.skills, e.name));
    if (e.isSymbolicLink() && linked.ownedLinks.has(full)) continue;
    const rec = state.skills?.[e.name];
    if (!rec || !e.isDirectory() || treeDigest(hashTree(path.join(paths.skills, e.name), { markLinks: true })) !== rec.digest) out.push(path.join('skills', e.name));
  }
  out.push(...claudePluginUserFiles(paths, state, linked));
  for (const [rel, digest] of Object.entries(hashTree(paths.config))) if (state.config?.[rel] !== digest) out.push(path.join('config', rel));
  for (const e of list(path.join(paths.gskills, 'set-aside'))) out.push(path.join('set-aside', e.name));
  // Preserve any user-created or in-progress staged merge files under sync/
  // before OURS removes sync/.
  for (const sub of ['staged', 'work']) {
    const dir = path.join(paths.gskills, 'sync', sub);
    if (list(dir).length > 0) out.push(path.join('sync', sub));
  }
  return out;
}

export async function uninstall(argv, { env = process.env, json = argv.includes('--json'), log = (s) => process.stdout.write(s + '\n') } = {}) {
  const { requestedHarnesses, dryRun, help } = parseUninstallArgs(argv);
  if (help) {
    log('Usage: gskills uninstall [--harness <list>] [--dry-run] [--yes] [--force] [--json]');
    return 0;
  }
  const paths = gskillsPaths(env);
  const wrapper = path.join(paths.bunBin, 'gskills');
  if (![paths.state, paths.unfinished, paths.journal].some((p) => fs.existsSync(p))) {
    if (!fs.existsSync(wrapper)) { log('gskills is not installed for this user; nothing to remove.'); return 0; }
    throw new GskillsError('GSKILLS_NOT_INSTALLED', 'The gskills command is in ' + paths.bunBin + ', but there is no record of a gskills install (' + paths.state + '). Nothing was changed.', { fix: 'If you set GSKILLS_HOME when you installed, set it again, then gskills uninstall. If that file was lost, run install.mjs again to write it, then gskills uninstall' });
  }
  const stateBeforeLock = readJson(paths.state, {});
  const oc = stateBeforeLock.harnesses?.openclaw;
  const onOpenclaw = Boolean(oc);
  const installedBeforeLock = [...new Set([...Object.keys(stateBeforeLock.harnesses ?? {}), ...Object.keys(stateBeforeLock.pending_detach ?? {})])];
  // Explicit --harness <list> ALWAYS performs a scoped detach (even on the last
  // remaining harness), keeping GSKILLS_HOME and any pending_detach records intact.
  const willRemoveAllPreview = !requestedHarnesses;
  if (dryRun) {
    const targets = requestedHarnesses ? requestedHarnesses.filter((h) => installedBeforeLock.includes(h)) : installedBeforeLock;
    const keepDirPreview = path.join(paths.home, 'gskills-kept-<timestamp>');
    const gbRecList = willRemoveAllPreview
      ? effectiveGrokBotFullRecords(stateBeforeLock).map((x) => x.rec)
      : [stateBeforeLock.harnesses?.['grok-bot'] ?? stateBeforeLock.pending_detach?.['grok-bot'] ?? null].filter(Boolean);
    const gbPreviews = (willRemoveAllPreview || !requestedHarnesses || requestedHarnesses.includes('grok-bot'))
      ? gbRecList.map((rec) => ({ rec, preview: grokBot.detachGrokBot(rec, { fullUninstall: willRemoveAllPreview, keepDir: keepDirPreview, dryRun: true }) }))
      : [];
    const primaryGb = gbPreviews[0] ?? null;
    const summary = {
      schema_version: 1,
      dry_run: true,
      mode: willRemoveAllPreview ? 'full' : 'partial',
      harnesses: targets,
      would_remove_gskills_home: willRemoveAllPreview,
      ...(primaryGb ? {
        grok_bot: {
          workflows_dir: primaryGb.rec.workflows_dir,
          would_remove: gbPreviews.flatMap((x) => x.preview.removed.map((r) => r.slug)),
          would_keep_edited: gbPreviews.flatMap((x) => x.preview.keptEdited.map((r) => r.slug)),
          would_move_edited: gbPreviews.flatMap((x) => x.preview.movedEdited.map((r) => ({ slug: r.slug, to: r.keptAt }))),
          would_skip_unsafe: gbPreviews.flatMap((x) => x.preview.unsafeSkipped.map((r) => r.slug)),
          already_missing: gbPreviews.flatMap((x) => x.preview.alreadyMissing),
        },
      } : {}),
    };
    if (json) {
      log(JSON.stringify(summary));
      return 0;
    }
    log('Dry run: nothing will be changed.');
    log('Would run ' + (willRemoveAllPreview ? 'full uninstall (removing ' + paths.gskills + ')' : 'scoped harness detach for ' + (targets.join(', ') || '(none)') + ' (keeping ' + paths.gskills + ')') + '.');
    for (const { rec, preview } of gbPreviews) {
      log('  Grok Bot (' + rec.workflows_dir + '): would remove ' + preview.removed.length + ' unedited workflow(s), keep ' + preview.keptEdited.length + ' edited, move ' + preview.movedEdited.length + ' edited to keepDir, skip ' + preview.unsafeSkipped.length + ' unsafe.');
    }
    return 0;
  }
  const standaloneOcWs = oc?.standalone_workspace ?? null;
  const runOpenclawOverlapCheck = () => {
    refuseOtherSetup(oc, openclawStateDir(env), env);
    let live;
    try { live = openclawFolders(env, openclawStateDir(env), { withAgents: onOpenclaw && !standaloneOcWs }); } catch (e) {
      if (e.code === 'GSKILLS_OPENCLAW_NOT_FOUND') e.fix = 'openclaw config get agents --json   (run as the gateway\'s user to see why), then run ' + homeCommand(paths, env, 'uninstall') + ' again.\n                 If OpenClaw is gone from this host for good: copy any skill you edited out of ' + paths.skills + ', check that no folder an agent still uses is inside ' + paths.gskills + ' or holds it, then delete ' + paths.gskills + '. Delete ' + wrapper + ' only if its exec line runs ' + path.join(paths.app, 'lib', 'install', 'cli.mjs') + '; otherwise it runs another gskills home';
      throw e;
    }
    const extraWs = standaloneOcWs ? [{ role: 'OpenClaw standalone workspace', path: path.resolve(standaloneOcWs) }] : [];
    const folders = [...(oc?.folders ?? []), ...(oc?.state_dir ? [{ role: 'OpenClaw\'s state folder', path: oc.state_dir }] : []), ...live, ...extraWs];
    refuseOverlap(paths.gskills, folders);
    if (onOpenclaw) refuseCommandInside(wrapper, folders);
  };
  let overlapChecked = false;
  if (willRemoveAllPreview || requestedHarnesses?.includes('openclaw')) {
    runOpenclawOverlapCheck();
    overlapChecked = true;
  }
  // Lock ordering invariant: sync.lock MUST be acquired BEFORE install.lock
  // so uninstall and sync never deadlock.
  const syncLock = fs.existsSync(paths.gskills)
    ? acquireSyncLock(paths, env, { mode: 'uninstall', homeCmd: homeCommand(paths, env, 'uninstall') })
    : null;
  let unlock = null;
  try {
    unlock = takeLock(paths, env);
    const statePreview = readJson(paths.state, {});
    const installedHarnesses = [...new Set([...Object.keys(statePreview.harnesses ?? {}), ...Object.keys(statePreview.pending_detach ?? {})])];
    if (requestedHarnesses) {
      return await removeSelectedHarnesses(argv, paths, requestedHarnesses, env, log, json);
    }
    if (!overlapChecked) runOpenclawOverlapCheck();
    return await removeAll(argv, paths, wrapper, env, log, onOpenclaw, json);
  } finally {
    if (unlock) unlock();
    if (syncLock) syncLock.release();
    try { fs.rmdirSync(paths.gskills); } catch {}
  }
}

// Uninstalling removes what state.json records, so an install that stopped
// before it recorded its work is finished first, or given up with --force.
function refuseUnfinished(paths, env, argv) {
  const u = unfinishedInstall(paths);
  if (!u || argv.includes('--force')) return;
  throw new GskillsError('GSKILLS_PARTIAL_INSTALL', unfinishedMessage(u) + ' Uninstalling now could miss what it put in other programs\' folders. Nothing was changed.', {
    side: 'none',
    fix: 'Run the installer again to finish it, then ' + homeCommand(paths, env, 'uninstall') + '. If it can\'t finish: ' + homeCommand(paths, env, 'uninstall --force'),
  });
}

/**
 * Real --harness <list> partial uninstall that detaches ONLY the named harnesses
 * without touching other installed harnesses, shared skills, or ~/.gskills.
 */
async function removeSelectedHarnesses(argv, paths, requested, env, log, json = false) {
  refuseUnfinished(paths, env, argv);
  recoverSwaps(paths, log);
  const state = readJson(paths.state, {});
  const installed = [...new Set([...Object.keys(state.harnesses ?? {}), ...Object.keys(state.pending_detach ?? {})])];
  const targets = requested.filter((h) => installed.includes(h));
  if (!targets.length) {
    log('None of the requested harnesses (' + requested.join(', ') + ') are installed here; nothing to remove.');
    return 0;
  }
  if (!argv.includes('--yes') && !argv.includes('-y')) {
    if (!isTTY()) throw new GskillsError('GSKILLS_USAGE', 'With no terminal to ask in, nothing was removed.', { fix: 'gskills uninstall --harness ' + targets.join(',') + ' --yes' });
    if (!/^y(es)?$/i.test(await ask('Remove gskills from ' + targets.join(', ') + ' (keeping other harnesses)? [y/N] '))) { log('Nothing was removed.'); return 0; }
  }
  const supportedPartial = new Set(['hermes', 'claude-code', 'codex', 'grok-bot', 'gemini', 'pi', 'openclaw', ...PLUGIN_HOST_IDS]);
  for (const h of targets) {
    if (!supportedPartial.has(h)) {
      throw new GskillsError('GSKILLS_USAGE', 'Partial --harness uninstall does not support ' + h + '.', {
        side: 'none',
        fix: 'Run gskills uninstall --yes to remove the full install',
      });
    }
    if (h === 'openclaw') {
      const ocRec = state.harnesses?.openclaw ?? state.pending_detach?.openclaw;
      const isResolverOnlyOc = Boolean(
        ocRec?.resolver_only &&
        !ocRec?.workspace_skills?.length &&
        (ocRec?.openclaw_delivery === 'plugin' || ocRec?.openclaw_delivery === 'meta-skill' || ocRec?.plugin_id || ocRec?.meta_skill_only),
      );
      if (!isResolverOnlyOc || state.openclaw_pins) {
        throw new GskillsError('GSKILLS_USAGE', 'Partial --harness openclaw uninstall is only supported for resolver-only OpenClaw installs; legacy extraDirs/workspace/pin installs require a full uninstall.', {
          side: 'none',
          fix: 'Run ' + homeCommand(paths, env, 'uninstall --yes') + ' to remove the full OpenClaw install cleanly',
        });
      }
    }
  }
  const standalone = usesLocalResolver(state);
  const bin = resolveLocalGbrainForUninstall(paths, state, env);
  const gb = bin ? new Gbrain(bin, env) : null;
  const fp = followPaths(env);
  const follows = readRecords(fp);
  const unfinished = [];
  const deferredEnvelopes = [];
  const nextState = structuredClone(state);
  const hermesBin = which('hermes', env);
  const keepDir = path.join(paths.home, 'gskills-kept-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'));
  const nonRegular = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return Boolean(st && (st.isSymbolicLink() || !st.isFile())); };
  const unusableFile = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return Boolean(st && !st.isSymbolicLink() && !st.isFile()); };
  const errNote = (e) => (e instanceof SyntaxError ? 'not valid JSON' : e?.code ?? 'could not update');

  const preserveFollowedEdits = (liveFollows, harness, places) => {
    const failedKeys = new Set();
    for (const [fk, fr] of Object.entries(liveFollows.sources ?? {})) {
      if (!Array.isArray(fr.harnesses) || !fr.harnesses.includes(harness)) continue;
      const hasFileUnits = Array.isArray(fr.files) || Boolean(liveFollows.built?.[fk]?.units);
      if (hasFileUnits) {
        let edits;
        try {
          edits = findEdits(fp, liveFollows, [fk]).filter((e) => places.includes(e.place));
        } catch (e) {
          failedKeys.add(fk);
          unfinished.push('preserve edited followed ' + harness + ' files for ' + (fr.identity ?? fk) + ': ' + (e?.message ?? String(e)));
          continue;
        }
        for (const ed of edits) {
          if (ed.problem) {
            failedKeys.add(fk);
            unfinished.push('preserve edited followed ' + harness + ' ' + ed.unit + ' (' + ed.place + ') for ' + (fr.identity ?? fk) + ': ' + ed.problem);
            continue;
          }
          const dstRoot = path.join(keepDir, 'followed-' + harness, fk, ed.place, ed.unit);
          try {
            fs.mkdirSync(dstRoot, { recursive: true, mode: 0o700 });
            for (const f of ed.files) {
              const dest = path.resolve(dstRoot, f.path);
              if (dest !== dstRoot && !dest.startsWith(dstRoot + path.sep)) throw new Error('unsafe path ' + f.path);
              fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
              if (f.mode === '120000') fs.symlinkSync(f.data.toString('utf8'), dest);
              else fs.writeFileSync(dest, f.data, { mode: f.mode === '100755' ? 0o755 : 0o644 });
            }
            log('Kept edited followed ' + harness + ' ' + (ed.unit === '_shared' ? 'shared files' : 'skill ' + ed.unit) + ' (' + ed.place + ') in ' + dstRoot + '.');
          } catch (e) {
            failedKeys.add(fk);
            unfinished.push('preserve edited followed ' + harness + ' ' + ed.unit + ' (' + ed.place + ') to ' + dstRoot + ': ' + (e?.message ?? String(e)));
          }
        }
      } else {
        let driftedItems = [];
        try { driftedItems = drifted(fp, liveFollows, fk).filter((d) => places.includes(d.harness)); } catch {}
        const seenLegacy = new Set();
        for (const d of driftedItems) {
          if (!d.place || !fs.existsSync(d.place) || seenLegacy.has(d.place)) continue;
          seenLegacy.add(d.place);
          try {
            const rel = path.relative(paths.gskills, d.place);
            const dst = path.join(keepDir, rel);
            fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
            fs.cpSync(d.place, dst, { recursive: true, verbatimSymlinks: true });
            log('Kept edited followed ' + harness + ' copy in ' + dst + '.');
          } catch (e) {
            failedKeys.add(fk);
            unfinished.push('preserve edited followed ' + harness + ' copy (' + d.place + '): ' + (e?.message ?? String(e)));
          }
        }
        const builtKey = harness === 'claude-code' ? 'claude' : harness;
        const builtMap = liveFollows.built?.[fk]?.[builtKey] ?? {};
        const skillsRoot = harness === 'hermes' ? fp.hermesSkills : harness === 'codex' ? fp.codexSkills : null;
        const followedRoot = harness === 'hermes' ? fp.hermesFollowed : harness === 'codex' ? fp.followed : null;
        if (!skillsRoot) continue;
        for (const [sName, expectedDigest] of Object.entries(builtMap)) {
          const sDir = sName === '_shared' ? followedRoot : path.join(skillsRoot, sName);
          if (!sDir || !isDir(sDir) || seenLegacy.has(sDir)) continue;
          try {
            if (expectedDigest && folderDigest(sDir) !== expectedDigest) {
              const dst = path.join(keepDir, harness + '-followed', sName);
              fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
              fs.cpSync(sDir, dst, { recursive: true, verbatimSymlinks: true });
              log('Kept edited followed ' + harness + ' ' + (sName === '_shared' ? 'shared files' : 'skill ' + sName) + ' in ' + dst + '.');
            }
          } catch (e) {
            failedKeys.add(fk);
            unfinished.push('preserve edited followed ' + harness + ' ' + (sName === '_shared' ? 'shared files' : 'skill ' + sName) + ': ' + (e?.message ?? String(e)));
          }
        }
        if (followedRoot && isDir(followedRoot) && !seenLegacy.has(followedRoot)) {
          try {
            for (const entry of fs.readdirSync(followedRoot, { withFileTypes: true })) {
              if (entry.name === 'skills') continue;
              const helperPath = path.join(followedRoot, entry.name);
              if (seenLegacy.has(helperPath)) continue;
              const dst = path.join(keepDir, harness + '-followed', '_shared', entry.name);
              fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
              fs.cpSync(helperPath, dst, { recursive: true, verbatimSymlinks: true });
              log('Kept followed ' + harness + ' shared helper ' + entry.name + ' in ' + dst + '.');
            }
          } catch (e) {
            failedKeys.add(fk);
            unfinished.push('preserve followed ' + harness + ' shared helpers: ' + (e?.message ?? String(e)));
          }
        }
      }
    }
    return failedKeys;
  };

  const detachGuardForHarness = (h) => {
    const gFull = nextState.guard;
    if (!gFull || typeof gFull !== 'object') return { ok: true };
    const hasOwned = h === 'claude-code'
      ? ((gFull.entries?.['claude-code']?.rules?.length ?? 0) > 0 || Boolean(gFull.pending?.['claude-code']))
      : ((gFull.entries?.codex?.keys?.length ?? 0) > 0 || Boolean(gFull.pending?.codex));
    const clearGuardSlice = () => {
      if (nextState.guard?.entries) delete nextState.guard.entries[h];
      if (nextState.guard?.pending) delete nextState.guard.pending[h];
      if (nextState.guard?.guarded) delete nextState.guard.guarded[h];
      if (nextState.guard?.harness_versions) delete nextState.guard.harness_versions[h];
      if (Array.isArray(nextState.guard?.removed_unconfirmed)) {
        nextState.guard.removed_unconfirmed = nextState.guard.removed_unconfirmed.filter((r) => (r.harness ?? 'claude-code') !== h);
      }
    };
    if (!hasOwned) {
      clearGuardSlice();
      return { ok: true };
    }
    const tmpState = path.join(paths.gskills, '.partial-guard-state-' + process.pid + '-' + Date.now() + '-' + h + '.json');
    const scopedState = {
      level: nextState.level ?? 0,
      harnesses: { [h]: nextState.harnesses?.[h] ?? nextState.pending_detach?.[h] ?? {} },
      guard: {
        mode: 'off',
        allow: gFull.allow ?? {},
        lock: [],
        codex: { allow: [], lock: [] },
        removed_unconfirmed: (gFull.removed_unconfirmed ?? []).filter((r) => (r.harness ?? 'claude-code') === h),
        harness_versions: gFull.harness_versions?.[h] ? { [h]: gFull.harness_versions[h] } : {},
        table: gFull.table ?? null,
        guarded: gFull.guarded?.[h] ? { [h]: structuredClone(gFull.guarded[h]) } : {},
        entries: gFull.entries?.[h] ? { [h]: structuredClone(gFull.entries[h]) } : {},
        pending: gFull.pending?.[h] ? { [h]: structuredClone(gFull.pending[h]) } : {},
      },
    };
    let gRes;
    let afterGuard = null;
    try {
      writeJson(tmpState, scopedState, 0o600);
      gRes = syncGuard({ ...paths, state: tmpState }, { tableDir: paths.app, off: true, env });
      afterGuard = readJson(tmpState, {}).guard ?? null;
    } finally {
      fs.rmSync(tmpState, { force: true });
    }
    if (gRes.failed.includes(h)) {
      if (afterGuard) {
        nextState.guard.entries ??= {};
        nextState.guard.pending ??= {};
        nextState.guard.guarded ??= {};
        if (afterGuard.entries?.[h]) nextState.guard.entries[h] = afterGuard.entries[h];
        if (afterGuard.pending?.[h]) nextState.guard.pending[h] = afterGuard.pending[h];
        else delete nextState.guard.pending[h];
        if (afterGuard.guarded?.[h]) nextState.guard.guarded[h] = afterGuard.guarded[h];
      }
      if (h === 'codex') {
        const liveKeys = nextState.guard.entries?.codex?.keys ?? [];
        const livePending = nextState.guard.pending?.codex;
        const allKeys = [...liveKeys, ...(livePending?.set ?? []), ...(livePending?.clear ?? [])];
        const seenBack = new Set();
        const back = [];
        for (const k of allKeys) {
          const id = k.server + '/' + k.tool;
          if (seenBack.has(id)) continue;
          const mode = priorMode(k.prior);
          if (mode) { seenBack.add(id); back.push(id + ' back to approval_mode = "' + mode + '"'); }
        }
        unfinished.push('take gskills\' approval_mode entries (the lines marked "# gskills guard", or the approval_mode = "prompt" lines under these tools if codex mcp add rewrote the file) out of ' + paths.codexConfig + ' by hand (' + gRes.harnesses[h].reason + '): ' + [...new Set(allKeys.map((k) => k.server + '/' + k.tool))].join(', ') + (back.length ? '; then set ' + back.join(', ') + ', as you had it' : ''));
      } else {
        const liveRules = nextState.guard.entries?.['claude-code']?.rules ?? [];
        const livePending = nextState.guard.pending?.['claude-code'];
        unfinished.push('take gskills\' ask-first rules out of ' + paths.claudeSettings + ' by hand (' + gRes.harnesses[h].reason + '): ' + [...new Set([...liveRules, ...(livePending?.set ?? []), ...(livePending?.clear ?? [])].map((r) => r.rule))].join(', '));
      }
      return { ok: false, reason: gRes.harnesses[h]?.reason };
    }
    clearGuardSlice();
    return { ok: true };
  };

  const pruneReceiptHarnesses = (detached) => {
    if (!detached.length) return;
    let receipt;
    try { receipt = readJson(paths.receipt, null); } catch { return; }
    if (!receipt || typeof receipt !== 'object' || !receipt.harnesses || typeof receipt.harnesses !== 'object') return;
    const { receipt_sha256: sealed, ...body } = receipt;
    if (sealed !== sha256(JSON.stringify(body))) return;
    let changed = false;
    const nextHarnesses = { ...body.harnesses };
    for (const h of detached) {
      if (h in nextHarnesses) {
        delete nextHarnesses[h];
        changed = true;
      }
    }
    const nextBody = { ...body, harnesses: nextHarnesses };
    if (detached.includes('grok-bot') && 'grok_bot' in nextBody) {
      delete nextBody.grok_bot;
      changed = true;
    }
    if (!changed) return;
    const nextReceipt = { ...nextBody, receipt_sha256: sha256(JSON.stringify(nextBody)) };
    writeFileAtomic(paths.receipt, JSON.stringify(nextReceipt, null, 2) + '\n');
  };

  const cleanlyDetached = [];

  for (const h of targets) {
    if (h === 'hermes') {
      const rec = nextState.harnesses?.hermes ?? nextState.pending_detach?.hermes;
      const followedDir = (follows.hermes_yaml_dir_added ?? follows.hermes_dir_added) ? fp.hermesSkills : null;
      const forceMissingLocalGbrain = Boolean(argv.includes('--force') && standalone && !gb && !fs.existsSync(paths.gbrainConfig));
      const stripForcedGbrainDirs = (target) => (
        forceMissingLocalGbrain && target?.owned?.gbrain_resolver_dirs_added?.length
          ? { ...target, owned: { ...target.owned, gbrain_resolver_dirs_added: [] } }
          : target
      );
      const recWithFollowGb = gb && follows.hermes_gbrain_dir_added
        ? { ...rec, owned: { ...(rec?.owned ?? {}), gbrain_resolver_dirs_added: [...new Set([...(rec?.owned?.gbrain_resolver_dirs_added ?? []), fp.hermesSkills])] } }
        : stripForcedGbrainDirs(rec);
      const res = hermes.removeHermesOwned(recWithFollowGb, { env, hermesBin, gb, followedDir });
      const prevDeferredList = [];
      const carryDeferred = [
        ...(rec?.deferred_cleanup ? [rec.deferred_cleanup] : []),
        ...(Array.isArray(rec?.deferred_cleanups) ? rec.deferred_cleanups : []),
      ];
      for (const item of carryDeferred) {
        const prevTarget = stripForcedGbrainDirs(item.owned ? item : { ...item, owned: item.remaining_owned ?? {} });
        const prevRes = hermes.removeHermesOwned(prevTarget, { env, hermesBin, gb });
        if (!prevRes.ok) {
          const prevFix = 'Fix ' + (item.config_file ?? 'Hermes config') + ' and resume with: gskills uninstall --harness hermes --yes';
          unfinished.push('finish deferred Hermes cleanup for ' + item.home + ': ' + prevRes.message + ' (' + prevFix + ')');
          prevDeferredList.push({
            ...item,
            owned: prevRes.remaining_owned,
            remaining_owned: prevRes.remaining_owned,
            code: prevRes.code,
            message: prevRes.message,
          });
          deferredEnvelopes.push({
            schema_version: 1,
            code: prevRes.code,
            message: prevRes.message,
            side: prevRes.side ?? 'partial',
            retries: prevRes.retries ?? 0,
            fix: prevFix,
            docs: DOCS + '#' + String(prevRes.code).toLowerCase(),
            context: { harness: 'hermes', home: prevRes.home, profile: prevRes.profile, remaining_owned: prevRes.remaining_owned },
          });
        }
      }
      const prevDeferred = prevDeferredList[0] ?? null;
      const prevExtraDeferred = prevDeferredList.slice(1);
      if (!res.ok) {
        nextState.pending_detach ??= {};
        nextState.pending_detach.hermes = { ...rec, owned: res.remaining_owned, deferred_cleanup: prevDeferred, ...(prevExtraDeferred.length ? { deferred_cleanups: prevExtraDeferred } : {}) };
        delete nextState.harnesses?.hermes;
        const onlyGbrainDirsLeft = Boolean(
          res.remaining_owned?.gbrain_resolver_dirs_added?.length &&
          !res.remaining_owned.external_dir_added &&
          !res.remaining_owned.followed_dir_added &&
          !(res.remaining_owned.hooks?.length) &&
          !(res.remaining_owned.approvals?.length),
        );
        const fix = onlyGbrainDirsLeft && standalone && !gb && !fs.existsSync(paths.gbrainConfig)
          ? 'Restore local GBrain or re-run with: gskills uninstall --harness hermes --force --yes'
          : 'Fix ' + (rec?.config_file ?? 'Hermes config') + ' and resume with: gskills uninstall --harness hermes --yes';
        unfinished.push('remove gskills from Hermes (' + rec.home + '): ' + res.message + ' (' + fix + ')');
        deferredEnvelopes.push({
          schema_version: 1,
          code: res.code,
          message: res.message,
          side: res.side ?? 'partial',
          retries: res.retries ?? 0,
          fix,
          docs: DOCS + '#' + String(res.code).toLowerCase(),
          context: { harness: 'hermes', home: res.home, profile: res.profile, remaining_owned: res.remaining_owned },
        });
      } else {
        const liveFollows = readRecords(fp);
        const failedHermesFollows = preserveFollowedEdits(liveFollows, 'hermes', ['hermes']);
        let followChanged = false;
        const nextFollows = structuredClone(liveFollows);
        for (const [fk, fr] of Object.entries(nextFollows.sources ?? {})) {
          if (failedHermesFollows.has(fk)) continue;
          if (Array.isArray(fr.harnesses) && fr.harnesses.includes('hermes')) {
            fr.harnesses = fr.harnesses.filter((x) => x !== 'hermes');
            if (nextFollows.built?.[fk]) delete nextFollows.built[fk].hermes;
            if (!fr.harnesses.length) delete nextFollows.sources[fk];
            followChanged = true;
          }
        }
        if (!failedHermesFollows.size && (nextFollows.hermes_yaml_dir_added || nextFollows.hermes_gbrain_dir_added || nextFollows.hermes_dir_added)) {
          nextFollows.hermes_yaml_dir_added = false;
          nextFollows.hermes_gbrain_dir_added = false;
          nextFollows.hermes_dir_added = false;
          followChanged = true;
        }
        if (followChanged) writeRecords(fp, nextFollows);
        if (!failedHermesFollows.size) fs.rmSync(fp.hermesFollowed, { recursive: true, force: true });
        delete nextState.harnesses?.hermes;
        delete nextState.pins?.hermes;
        delete nextState.session_start?.hermes;
        const failedGbrainPins = [];
        let gbrainReindexFailed = false;
        const pendingPinIds = Array.isArray(nextState.gbrain_pins?.[hermes.CATALOG]) && nextState.gbrain_pins[hermes.CATALOG].length > 0
          ? nextState.gbrain_pins[hermes.CATALOG]
          : (Array.isArray(rec?.gbrain_pins_failed) ? rec.gbrain_pins_failed : []);
        const hadGbrainPins = pendingPinIds.length > 0;
        const hadGbrainResolverDirs = hasHermesGbrainResolverDirs(rec);
        const needGbrainReindex = !forceMissingLocalGbrain && Boolean(
          hadGbrainPins ||
          rec?.gbrain_reindex_pending ||
          hadGbrainResolverDirs ||
          (!standalone && (rec?.gbrain_coexistence === 'gbrain-split' || rec?.gbrain_coexistence === 'gbrain-fallback')),
        );
        if (hadGbrainPins) {
          if (forceMissingLocalGbrain) {
            if (nextState.gbrain_pins) delete nextState.gbrain_pins[hermes.CATALOG];
          } else if (!gb) {
            for (const id of pendingPinIds) {
              failedGbrainPins.push(id);
              unfinished.push(['gbrain', 'skills', 'pin', 'remove', id, '--catalog', hermes.CATALOG].map(shellQuote).join(' '));
            }
            nextState.gbrain_pins ??= {};
            nextState.gbrain_pins[hermes.CATALOG] = failedGbrainPins;
          } else {
            for (const id of pendingPinIds) {
              const args = ['skills', 'pin', 'remove', id, '--catalog', hermes.CATALOG];
              const pr = gb.run(args);
              if (pr.status !== 0) {
                failedGbrainPins.push(id);
                unfinished.push(['gbrain', ...args].map(shellQuote).join(' '));
              }
            }
            if (failedGbrainPins.length) nextState.gbrain_pins[hermes.CATALOG] = failedGbrainPins;
            else if (nextState.gbrain_pins) delete nextState.gbrain_pins[hermes.CATALOG];
          }
        }
        if (needGbrainReindex) {
          if (!gb) {
            gbrainReindexFailed = true;
            unfinished.push('gbrain setup hermes --skills-index-only' + (standalone && !fs.existsSync(paths.gbrainConfig) ? ' (or re-run with --force if local GBrain was removed)' : ''));
          } else {
            const reindexGb = rec?.home ? new Gbrain(bin, { ...env, HERMES_HOME: rec.home }) : gb;
            const rx = reindexGb.run(['setup', 'hermes', '--skills-index-only'], { timeout: 600_000 });
            if (rx.status !== 0) {
              gbrainReindexFailed = true;
              unfinished.push('gbrain setup hermes --skills-index-only');
            }
          }
        }
        if (prevDeferred || failedHermesFollows.size || failedGbrainPins.length || gbrainReindexFailed) {
          nextState.pending_detach ??= {};
          const basePending = prevDeferred
            ? (prevExtraDeferred.length ? { ...prevDeferred, deferred_cleanups: prevExtraDeferred } : { ...prevDeferred })
            : { ...rec, owned: {} };
          if (!prevDeferred) {
            delete basePending.deferred_cleanup;
            delete basePending.deferred_cleanups;
          }
          delete basePending.follow_preserve_failed;
          delete basePending.gbrain_pins_failed;
          delete basePending.gbrain_reindex_pending;
          if (failedHermesFollows.size) basePending.follow_preserve_failed = [...failedHermesFollows];
          if (failedGbrainPins.length) basePending.gbrain_pins_failed = failedGbrainPins;
          if (gbrainReindexFailed) basePending.gbrain_reindex_pending = true;
          nextState.pending_detach.hermes = basePending;
        } else {
          delete nextState.pending_detach?.hermes;
          cleanlyDetached.push('hermes');
        }
        for (const rootDir of new Set([paths.gskills, nextState.resolver_state_root].filter(Boolean))) {
          fs.rmSync(path.join(rootDir, 'skill-index', 'sessions', 'hermes-pin-epochs.json'), { force: true });
        }
        if (standalone || rec?.gbrain_coexistence === 'gbrain-fallback') fs.rmSync(path.join(paths.gskills, 'skill-index', hermes.CATALOG), { recursive: true, force: true });
      }
    } else if (h === 'claude-code') {
      const rec = nextState.harnesses?.['claude-code'] ?? nextState.pending_detach?.['claude-code'];
      const guardRes = detachGuardForHarness('claude-code');
      const liveFollows = readRecords(fp);
      const failedClaudeFollows = preserveFollowedEdits(liveFollows, 'claude-code', ['claude-code', 'cache']);
      let claudeHooksFailed = false;
      const claudeUnusable = (!guardRes.ok && nonRegular(paths.claudeSettings)) || unusableFile(paths.claudeSettings);
      if (claudeUnusable) {
        claudeHooksFailed = true;
        unfinished.push('remove gskills\' hooks and plugin from ' + paths.claudeSettings + ' by hand');
      } else {
        try {
          claude.remove(paths);
        } catch (e) {
          if (guardRes.ok) throw e;
          claudeHooksFailed = true;
          unfinished.push('remove gskills\' hooks from ' + paths.claudeSettings + ' by hand (' + errNote(e) + ')');
        }
      }
      let cChanged = false;
      const nextFollows = structuredClone(liveFollows);
      for (const [fk, fr] of Object.entries(nextFollows.sources ?? {})) {
        if (!Array.isArray(fr.harnesses) || !fr.harnesses.includes('claude-code')) continue;
        if (failedClaudeFollows.has(fk)) continue;
        if (claudeUnusable) {
          failedClaudeFollows.add(fk);
          unfinished.push('remove plugin ' + fr.plugin + '@' + MARKET + ' from ' + paths.claudeSettings + ' by hand');
          continue;
        }
        try {
          claude.removePlugin(paths, fr.plugin, MARKET);
        } catch (e) {
          failedClaudeFollows.add(fk);
          unfinished.push('remove plugin ' + fr.plugin + '@' + MARKET + ' from ' + paths.claudeSettings + ' by hand (' + errNote(e) + ')');
          continue;
        }
        fr.harnesses = fr.harnesses.filter((x) => x !== 'claude-code');
        if (nextFollows.built?.[fk]) delete nextFollows.built[fk].claude;
        if (!fr.harnesses.length) delete nextFollows.sources[fk];
        cChanged = true;
      }
      if (cChanged) writeRecords(fp, nextFollows);
      if (gb && nextState.gbrain_pins?.[claude.CATALOG]) {
        for (const id of nextState.gbrain_pins[claude.CATALOG]) gb.run(['skills', 'pin', 'remove', id, '--catalog', claude.CATALOG]);
        delete nextState.gbrain_pins[claude.CATALOG];
      }
      delete nextState.pins?.['claude-code'];
      delete nextState.session_start?.['claude-code'];
      let claudePreserveFailed = false;
      const copied = digestAt(paths.marketplace);
      const mainPluginEdits = claudePluginUserFiles(paths, nextState);
      if (mainPluginEdits.length) {
        saveFirst(paths, env, nextState, log);
        for (const rel of mainPluginEdits) {
          try {
            const src = path.join(paths.gskills, rel);
            const dst = path.join(keepDir, rel);
            fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
            fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
            log('Kept edited Claude Code plugin skill ' + rel + ' in ' + dst + '.');
          } catch (e) {
            claudePreserveFailed = true;
            unfinished.push('preserve edited Claude Code plugin skill ' + rel + ': ' + errNote(e));
          }
        }
      }
      if (!guardRes.ok || claudeHooksFailed || failedClaudeFollows.size || claudePreserveFailed) {
        nextState.pending_detach ??= {};
        nextState.pending_detach['claude-code'] = { ...(rec ?? {}), pending_guard: !guardRes.ok, pending_hooks: claudeHooksFailed, ...(failedClaudeFollows.size ? { pending_follows: [...failedClaudeFollows] } : {}), ...(claudePreserveFailed ? { pending_preserve: true } : {}) };
        delete nextState.harnesses?.['claude-code'];
      } else {
        const ownedClaude = resolveCreatedHostFile(nextState.created_host_files?.claudeSettings, paths.claudeSettings);
        if (ownedClaude) {
          removeEmptySkeletonJson(ownedClaude, CLAUDE_SKELETON_KEYS);
          delete nextState.created_host_files.claudeSettings;
        }
        if (copied) swapFolder(paths, paths.marketplace, copied, null, { anyway: true, log });
        try {
          const sourcesFile = path.join(paths.gskills, 'private', 'sources.json');
          if (fs.existsSync(sourcesFile) && !fs.lstatSync(sourcesFile).isSymbolicLink()) {
            const priv = readPrivateSources(paths);
            const pluginRoot = path.resolve(claude.pluginSkills(paths));
            let dirty = false;
            for (const s of Object.values(priv.sources ?? {})) {
              if (s?.kind !== 'linked') continue;
              if (s.loaded_copies && Object.keys(s.loaded_copies).length) {
                s.loaded_copies = {};
                dirty = true;
              }
              if (Array.isArray(s.loaded_links)) {
                const filtered = s.loaded_links.filter((p) => path.dirname(path.resolve(p)) !== pluginRoot);
                if (filtered.length !== s.loaded_links.length) {
                  s.loaded_links = filtered;
                  dirty = true;
                }
              }
            }
            if (dirty) writePrivateSources(paths, priv);
          }
        } catch {}
        delete nextState.harnesses?.['claude-code'];
        delete nextState.pending_detach?.['claude-code'];
        if (standalone || rec?.resolver_only) {
          fs.rmSync(path.join(paths.gskills, 'skill-index', claude.CATALOG), { recursive: true, force: true });
          fs.rmSync(path.join(paths.gskills, 'skill-index', 'claude-code-user'), { recursive: true, force: true });
        }
        cleanlyDetached.push('claude-code');
      }
    } else if (h === 'codex') {
      const rec = nextState.harnesses?.codex ?? nextState.pending_detach?.codex;
      const guardRes = detachGuardForHarness('codex');
      let codexFailed = !guardRes.ok;
      if ((!guardRes.ok && nonRegular(paths.codexConfig)) || unusableFile(paths.codexConfig)) {
        codexFailed = true;
        unfinished.push('remove gskills\' hooks from ' + paths.codexHooks + ' and their trust lines from ' + paths.codexConfig + ' by hand');
      } else {
        try {
          codex.removeHooks(paths);
        } catch (e) {
          if (guardRes.ok) throw e;
          codexFailed = true;
          unfinished.push('remove gskills\' hooks from ' + paths.codexHooks + ' and their trust lines from ' + paths.codexConfig + ' by hand (' + errNote(e) + ')');
        }
      }
      if (gb) {
        for (const id of nextState.gbrain_pins?.[codex.CATALOG] ?? []) gb.run(['skills', 'pin', 'remove', id, '--catalog', codex.CATALOG]);
        delete nextState.gbrain_pins?.[codex.CATALOG];
        const dirs = gb.configGet(CODEX_DIRS);
        const liveFollows = readRecords(fp);
        const ours = [paths.skills, ...(liveFollows.codex_dir_added ? [fp.codexSkills] : [])];
        if (Array.isArray(dirs) && dirs.some((d) => ours.includes(d))) {
          const rest = dirs.filter((d) => !ours.includes(d));
          const cr = gb.run(rest.length ? ['config', 'set', CODEX_DIRS, rest.join(',')] : ['config', 'unset', CODEX_DIRS]);
          if (cr.status !== 0) {
            codexFailed = true;
            unfinished.push('remove gskills folders from GBrain ' + CODEX_DIRS + ': ' + (cr.stderr || cr.stdout || 'exit ' + cr.status).trim());
          }
        }
      }
      const failedCodexFollows = new Set();
      if (!codexFailed) {
        const liveFollows = readRecords(fp);
        for (const fk of preserveFollowedEdits(liveFollows, 'codex', ['codex'])) failedCodexFollows.add(fk);
        let xChanged = false;
        const nextFollows = structuredClone(liveFollows);
        for (const [fk, fr] of Object.entries(nextFollows.sources ?? {})) {
          if (failedCodexFollows.has(fk)) continue;
          if (Array.isArray(fr.harnesses) && fr.harnesses.includes('codex')) {
            fr.harnesses = fr.harnesses.filter((x) => x !== 'codex');
            if (nextFollows.built?.[fk]) delete nextFollows.built[fk].codex;
            if (!fr.harnesses.length) delete nextFollows.sources[fk];
            xChanged = true;
          }
        }
        if (!failedCodexFollows.size && nextFollows.codex_dir_added) { nextFollows.codex_dir_added = false; xChanged = true; }
        if (xChanged) writeRecords(fp, nextFollows);
        if (!failedCodexFollows.size) fs.rmSync(fp.followed, { recursive: true, force: true });
        if (failedCodexFollows.size) codexFailed = true;
      }
      delete nextState.pins?.codex;
      delete nextState.session_start?.codex;
      if (codexFailed) {
        nextState.pending_detach ??= {};
        nextState.pending_detach.codex = { ...(rec ?? {}), pending_guard: !guardRes.ok, ...(failedCodexFollows.size ? { pending_follows: [...failedCodexFollows] } : {}) };
        delete nextState.harnesses?.codex;
      } else {
        const ownedCodex = resolveCreatedHostFile(nextState.created_host_files?.codexHooks, paths.codexHooks);
        if (ownedCodex) {
          removeEmptySkeletonJson(ownedCodex, CODEX_SKELETON_KEYS);
          delete nextState.created_host_files.codexHooks;
        }
        delete nextState.harnesses?.codex;
        delete nextState.pending_detach?.codex;
        if (standalone) fs.rmSync(path.join(paths.gskills, 'skill-index', codex.CATALOG), { recursive: true, force: true });
        cleanlyDetached.push('codex');
      }
    } else if (PLUGIN_HOST_IDS.includes(h)) {
      const rec = nextState.harnesses?.[h] ?? nextState.pending_detach?.[h];
      if (h === 'muse' && rec?.resolver_only) {
        const museSettings = rec.settings_file ?? paths.museSettings;
        let museFailed = false;
        if (unusableFile(museSettings)) {
          museFailed = true;
          unfinished.push('remove gskills\' hooks from ' + museSettings + ' by hand');
        } else if (fs.existsSync(museSettings)) {
          try {
            editMuseHooks(museSettings, { home: paths.gskills, app: paths.app, bun: '' }, true);
          } catch (e) {
            museFailed = true;
            unfinished.push('remove gskills\' hooks from ' + museSettings + ' by hand (' + errNote(e) + ')');
          }
        }
        if (museFailed) {
          nextState.pending_detach ??= {};
          nextState.pending_detach.muse = rec;
          delete nextState.harnesses?.muse;
        } else {
          const ownedMuse = resolveCreatedHostFile(nextState.created_host_files?.museSettings, museSettings);
          if (ownedMuse) removeEmptySkeletonJson(ownedMuse, MUSE_SKELETON_KEYS);
          if (nextState.created_host_files) delete nextState.created_host_files.museSettings;
          fs.rmSync(path.join(paths.gskills, 'skill-index', 'muse-user'), { recursive: true, force: true });
          delete nextState.harnesses?.muse;
          delete nextState.pending_detach?.muse;
          cleanlyDetached.push('muse');
        }
        continue;
      }
      const removeEmptyConfig = h === 'grok'
        ? Boolean(nextState.created_host_files?.grokConfig)
        : true;
      const res = detachPluginHost(h, paths, { stateRecord: rec, env, keepDir, log, removeEmptyConfig });
      if (res.status === 'deferred') {
        nextState.pending_detach ??= {};
        nextState.pending_detach[h] = rec;
        delete nextState.harnesses?.[h];
        unfinished.push('remove ' + harnessLabel(h) + ' plugin gsk: ' + res.fix);
      } else {
        if (res.status === 'removed' && h === 'muse') {
          const fallbackMuse = rec?.roots?.museConfig ? path.join(rec.roots.museConfig, 'settings.json') : null;
          const ownedMuse = resolveCreatedHostFile(nextState.created_host_files?.museSettings, fallbackMuse);
          if (ownedMuse) removeEmptySkeletonJson(ownedMuse, MUSE_SKELETON_KEYS);
          if (nextState.created_host_files) delete nextState.created_host_files.museSettings;
        }
        if (res.status === 'removed' && h === 'grok' && nextState.created_host_files) {
          delete nextState.created_host_files.grokConfig;
        }
        delete nextState.harnesses?.[h];
        delete nextState.pending_detach?.[h];
        cleanlyDetached.push(h);
      }
    } else if (h === 'grok-bot') {
      const rec = nextState.harnesses?.['grok-bot'] ?? nextState.pending_detach?.['grok-bot'];
      const res = grokBot.detachGrokBot(rec, { fullUninstall: false, dryRun: false, gskills: paths.gskills, log });
      if (res.keptEdited.length) {
        nextState.preserved_grok_bot = grokBot.mergePreservedGrokBotRecord(nextState.preserved_grok_bot, rec, res.keptEdited);
        log('Preserved locally edited Grok Bot workflow(s) in ' + rec.workflows_dir + ': ' + res.keptEdited.map((x) => x.slug).join(', ') + '. Backing scripts in ' + paths.gskills + ' remain intact until full uninstall.');
      }
      if (res.unsafeSkipped.length) {
        log('Skipped unsafe symlinked Grok Bot workflow(s): ' + res.unsafeSkipped.map((x) => x.path).join(', ') + '.');
      }
      if (!res.ok) {
        nextState.pending_detach ??= {};
        nextState.pending_detach['grok-bot'] = res.remainingRecord;
        delete nextState.harnesses?.['grok-bot'];
        for (const f of res.failed) {
          unfinished.push('remove Grok Bot workflow ' + f.path + ': ' + f.error + ' (retry: gskills uninstall --harness grok-bot --yes)');
        }
      } else {
        delete nextState.harnesses?.['grok-bot'];
        delete nextState.pending_detach?.['grok-bot'];
        if (!res.keptEdited.length && !nextState.preserved_grok_bot?.installed) delete nextState.preserved_grok_bot;
        cleanlyDetached.push('grok-bot');
      }
    } else if (h === 'gemini') {
      const rec = nextState.harnesses?.gemini ?? nextState.pending_detach?.gemini;
      const res = detachGeminiCarrier(paths, rec, nextState, { unusableFile, errNote, unfinished });
      if (!res.ok) {
        nextState.pending_detach ??= {};
        nextState.pending_detach.gemini = rec ?? {};
        delete nextState.harnesses?.gemini;
      } else {
        if (nextState.created_host_files) delete nextState.created_host_files.geminiSettings;
        const gemIdxRoot = nextState.local_resolver_state_root ?? (usesLocalResolver(nextState) ? nextState.resolver_state_root : null) ?? paths.gskills;
        fs.rmSync(path.join(gemIdxRoot, 'skill-index', 'gemini-user'), { recursive: true, force: true });
        if (path.resolve(gemIdxRoot) !== path.resolve(paths.gskills)) {
          fs.rmSync(path.join(paths.gskills, 'skill-index', 'gemini-user'), { recursive: true, force: true });
        }
        delete nextState.harnesses?.gemini;
        delete nextState.pending_detach?.gemini;
        delete nextState.pins?.gemini;
        delete nextState.session_start?.gemini;
        cleanlyDetached.push('gemini');
      }
    } else if (h === 'pi') {
      const rec = nextState.harnesses?.pi ?? nextState.pending_detach?.pi;
      const res = detachPiCarrier(paths, rec, { errNote, unfinished, log });
      if (!res.ok) {
        nextState.pending_detach ??= {};
        nextState.pending_detach.pi = rec ?? {};
        delete nextState.harnesses?.pi;
      } else {
        const piIdxRoot = nextState.local_resolver_state_root ?? (usesLocalResolver(nextState) ? nextState.resolver_state_root : null) ?? paths.gskills;
        fs.rmSync(path.join(piIdxRoot, 'skill-index', 'gskills-pi-user'), { recursive: true, force: true });
        if (path.resolve(piIdxRoot) !== path.resolve(paths.gskills)) {
          fs.rmSync(path.join(paths.gskills, 'skill-index', 'gskills-pi-user'), { recursive: true, force: true });
        }
        delete nextState.harnesses?.pi;
        delete nextState.pending_detach?.pi;
        delete nextState.pins?.pi;
        delete nextState.session_start?.pi;
        cleanlyDetached.push('pi');
      }
    } else if (h === 'openclaw') {
      const rec = nextState.harnesses?.openclaw ?? nextState.pending_detach?.openclaw;
      const forceFlag = argv.includes('--force');
      let res = { ok: true };
      if (rec?.meta_skill_only) {
        res = detachOpenclawMetaSkill(rec.standalone_workspace ?? path.dirname(path.dirname(path.dirname(rec.meta_skill_path ?? rec.meta_skill_file ?? ''))), rec, { gskills: paths.gskills, force: forceFlag, log });
        if (res.ok && rec.staged_plugin_plan) {
          const planRes = detachOpenclawPlugin(paths, env, rec.staged_plugin_plan, { force: forceFlag, log });
          if (!planRes.ok) res = planRes;
        }
      } else if (rec?.plugin_id || rec?.plugin_dir || rec?.plugin_path) {
        res = detachOpenclawPlugin(paths, env, rec, { force: forceFlag, log });
      } else if (rec?.staged_plugin_plan) {
        res = detachOpenclawPlugin(paths, env, rec.staged_plugin_plan, { force: forceFlag, log });
      }
      if (!res.ok) {
        nextState.pending_detach ??= {};
        nextState.pending_detach.openclaw = { ...(rec ?? {}), detach_reason: res.reason ?? 'detach failed' };
        delete nextState.harnesses?.openclaw;
        unfinished.push(res.fix ?? ('remove OpenClaw ' + (rec?.meta_skill_only ? 'meta-skill' : 'plugin gskills-skill-resolver') + ': ' + (res.reason ?? 'detach failed')));
      } else {
        const left = removeNoticePlugin(paths, env, { stateDir: openclawStateDir(env) });
        if (left) unfinished.push(left);
        fs.rmSync(path.join(paths.gskills, 'skill-index', 'openclaw-user'), { recursive: true, force: true });
        delete nextState.harnesses?.openclaw;
        delete nextState.pending_detach?.openclaw;
        delete nextState.openclaw_report;
        cleanlyDetached.push('openclaw');
      }
    }
  }
  try { pruneResolverBundles(paths, { state: nextState }); } catch {}
  if (nextState.pending_detach && !Object.keys(nextState.pending_detach).length) delete nextState.pending_detach;
  if (!Object.keys(nextState.harnesses ?? {}).length && !Object.keys(nextState.pending_detach ?? {}).length) {
    nextState.all_harnesses_detached = true;
  } else {
    delete nextState.all_harnesses_detached;
  }
  writeJson(paths.state, nextState, 0o600);
  pruneReceiptHarnesses(cleanlyDetached);
  // Keep sync schedule active while other harnesses remain installed, and
  // refresh the launcher's pinned PATH/env if gskills owns a live launcher.
  if (syncLauncherKind(paths) === 'live') {
    try {
      writeSyncLauncher(paths, env, { force: true });
    } catch (e) {
      log('Warning: could not refresh sync launcher after partial uninstall (' + (e?.message ?? String(e)) + ').');
    }
  }
  if (gb) for (const h of ['claude-code', 'codex'].filter((x) => targets.includes(x) && !nextState.pending_detach?.[x])) {
    const left = refreshGbrainIndex(gb, h, log);
    if (left) unfinished.push(left);
  }
  if (deferredEnvelopes.length || unfinished.length) {
    if (json) {
      if (deferredEnvelopes.length) log(JSON.stringify(deferredEnvelopes.length === 1 ? deferredEnvelopes[0] : { ...deferredEnvelopes[0], deferred: deferredEnvelopes }));
      else log(JSON.stringify({ schema_version: 1, code: 'GSKILLS_UNINSTALL_DEFERRED', message: 'gskills partially detached ' + targets.join(', '), side: 'partial', retries: 0, unfinished }));
    } else {
      log('gskills partially detached ' + targets.join(', ') + '. Unfinished:\n  ' + unfinished.join('\n  '));
    }
    return 1;
  }
  const keptHarnesses = Object.keys(nextState.harnesses ?? {});
  log(keptHarnesses.length
    ? 'Removed gskills from ' + targets.join(', ') + '. Kept installed harnesses: ' + keptHarnesses.join(', ') + '.'
    : 'Removed gskills from ' + targets.join(', ') + '. Backing files in ' + paths.gskills + ' remain intact; run gskills uninstall --yes to remove ' + paths.gskills + ' too.');
  return 0;
}

function detachGeminiCarrier(paths, rec, stateDoc, { unusableFile, errNote, unfinished }) {
  const geminiSettings = rec?.settings_file ?? paths.geminiSettings;
  if (unusableFile(geminiSettings)) {
    unfinished.push('remove gskills\' hooks from ' + geminiSettings + ' by hand');
    return { ok: false };
  }
  if (fs.existsSync(geminiSettings)) {
    try {
      editGeminiHooks(geminiSettings, { home: paths.gskills, app: paths.app, bun: '' }, true);
      if (rec?.include_dir_added) {
        editGeminiIncludeDir(geminiSettings, rec.include_dir_added, true, { homeDir: rec.gemini_home ?? paths.geminiHome ?? paths.home });
      }
    } catch (e) {
      unfinished.push('remove gskills\' hooks from ' + geminiSettings + ' by hand (' + errNote(e) + ')');
      return { ok: false };
    }
  }
  const ownedGemini = resolveCreatedHostFile(stateDoc?.created_host_files?.geminiSettings, geminiSettings);
  if (ownedGemini) removeEmptySkeletonJson(ownedGemini, GEMINI_SKELETON_KEYS);
  return { ok: true };
}

function detachPiCarrier(paths, rec, { errNote, unfinished, log = () => {} }) {
  const extDir = rec?.extension_dir ?? path.join(paths.piExtensionsDir, 'gskills-resolver');
  const extSt = fs.lstatSync(extDir, { throwIfNoEntry: false });
  if (!extSt) return { ok: true };
  if (extSt.isSymbolicLink() || !extSt.isDirectory()) {
    unfinished.push('remove Pi extension at ' + extDir + ' by hand');
    return { ok: false };
  }
  const digests = rec?.extension_digests && typeof rec.extension_digests === 'object' ? rec.extension_digests : null;
  const managedFiles = Array.isArray(rec?.managed_files)
    ? rec.managed_files
    : (digests ? Object.keys(digests) : []);
  if (!managedFiles.length) {
    // Refuse blind recursive deletion without recorded ownership digests if directory is non-empty.
    const entries = fs.readdirSync(extDir);
    if (entries.length > 0) {
      unfinished.push('remove Pi extension at ' + extDir + ' by hand (no managed file digests recorded)');
      return { ok: false };
    }
    try { fs.rmdirSync(extDir); } catch {}
    return { ok: true };
  }
  const keptEdited = [];
  let missingDigest = false;
  const rootAbs = path.resolve(extDir);
  const rootReal = realPath(rootAbs);
  for (const rel of managedFiles) {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) continue;
    const full = path.resolve(rootAbs, rel);
    if (!isSlotContained(rootAbs, rootReal, full)) continue;
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) {
      keptEdited.push(full);
      continue;
    }
    const expected = typeof digests?.[rel] === 'string' && digests[rel].length > 0 ? digests[rel] : null;
    if (!expected) {
      unfinished.push('remove Pi extension file ' + full + ' by hand (missing recorded digest for ' + rel + ')');
      missingDigest = true;
      continue;
    }
    try {
      if (sha256(fs.readFileSync(full)) !== expected) {
        keptEdited.push(full);
        continue;
      }
    } catch {
      keptEdited.push(full);
      continue;
    }
    try {
      fs.rmSync(full, { force: true });
    } catch (e) {
      unfinished.push('remove Pi extension file ' + full + ' (' + errNote(e) + ')');
      return { ok: false };
    }
  }
  if (missingDigest) {
    return { ok: false };
  }
  if (keptEdited.length) {
    log('Kept modified Pi extension file(s) instead of deleting them: ' + keptEdited.join(', ') + '.');
  }
  try { fs.rmdirSync(extDir); } catch {}
  return { ok: true };
}

function detachMuseResolverHooks(paths, rec, stateDoc, { unusableFile, errNote, unfinished }) {
  const museSettings = rec?.settings_file ?? paths.museSettings;
  if (unusableFile(museSettings)) {
    unfinished.push('remove gskills\' hooks from ' + museSettings + ' by hand');
    return { ok: false };
  }
  if (fs.existsSync(museSettings)) {
    try {
      editMuseHooks(museSettings, { home: paths.gskills, app: paths.app, bun: '' }, true);
    } catch (e) {
      unfinished.push('remove gskills\' hooks from ' + museSettings + ' by hand (' + errNote(e) + ')');
      return { ok: false };
    }
  }
  const ownedMuse = resolveCreatedHostFile(stateDoc?.created_host_files?.museSettings, museSettings);
  if (ownedMuse) removeEmptySkeletonJson(ownedMuse, MUSE_SKELETON_KEYS);
  return { ok: true };
}

async function removeAll(argv, paths, wrapper, env, log, onOpenclaw, json = false) {
  refuseUnfinished(paths, env, argv);
  recoverSwaps(paths, log);
  const state = readJson(paths.state, {});
  const harnesses = Object.keys(state.harnesses ?? {});
  if (!harnesses.length && onOpenclaw) harnesses.push('openclaw');
  const standalone = usesLocalResolver(state);
  const bin = resolveLocalGbrainForUninstall(paths, state, env);
  if (!standalone && !bin && (Object.keys(state.gbrain_pins ?? {}).length || Object.keys(state.openclaw_pins ?? {}).length || harnesses.includes('codex') || harnesses.includes('hermes'))) {
    throw new GskillsError('GSKILLS_GBRAIN_MISSING', 'gskills needs GBrain to take its skills out of GBrain\'s settings, and the gbrain command was not found. Nothing was changed.', { fix: 'Put gbrain on your PATH, then ' + homeCommand(paths, env, 'uninstall') });
  }
  const fp = followPaths(env);
  const follows = readRecords(fp);
  const followed = Object.values(follows.sources);
  const kept = [...userFiles(paths, state), ...Object.keys(follows.sources).flatMap((k) => drifted(fp, follows, k).map((d) => path.relative(paths.gskills, d.place)))];
  const localCleanupRoot = state.local_resolver_state_root ?? (standalone ? state.resolver_state_root : null);
  const hasLegacyLocalSidecar = !state.local_resolver_state_root && Boolean(
    (state.harnesses?.muse?.resolver_only || state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback') &&
    Array.isArray(state.standalone_cleanup) &&
    state.standalone_cleanup.length > 0,
  );
  const localResolver = Boolean(localCleanupRoot && path.resolve(localCleanupRoot) === path.resolve(paths.gskills)) || hasLegacyLocalSidecar;
  const hasLocalSidecar = !standalone && localResolver;
  const localConfig = path.join(paths.gskills, 'config.json');
  const cleanup = localResolver ? LOCAL_RESOLVER_FILES.filter((rel) => state.standalone_cleanup?.includes(rel)) : [];
  if (cleanup.includes('config.json') && fs.lstatSync(localConfig, { throwIfNoEntry: false })?.isFile() &&
      (state.keep_resolver_config || sha256(fs.readFileSync(localConfig)) !== state.standalone_config_digest)) kept.push('config.json');
  const keepDir = path.join(paths.home, 'gskills-kept-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-'));
  log('This removes gskills for this user:');
  log('  ' + paths.gskills + ' (skills and settings)' + (ownsCommand(paths, wrapper) ? ' and the command ' + wrapper : ''));
  if (harnesses.includes('claude-code')) log('  the Claude Code plugin ' + claude.PLUGIN_ID + ' and gskills\' hooks in ' + paths.claudeSettings);
  for (const ph of PLUGIN_HOST_IDS) {
    if (harnesses.includes(ph) || state.pending_detach?.[ph]) log('  the ' + harnessLabel(ph) + ' plugin gsk (only if owned by ' + paths.gskills + ')');
  }
  const guardRules = state.guard?.entries?.['claude-code']?.rules ?? [];
  if (guardRules.length) log('  the ' + guardRules.length + ' ask-first rule' + (guardRules.length === 1 ? '' : 's') + ' gskills guard wrote in ' + paths.claudeSettings + ' (only those it wrote; your own rules stay)');
  const guardKeys = state.guard?.entries?.codex?.keys ?? [];
  if (guardKeys.length) log('  the ' + guardKeys.length + ' approval_mode entr' + (guardKeys.length === 1 ? 'y' : 'ies') + ' gskills guard wrote in ' + paths.codexConfig + ' (only those still as it wrote them; a setting of yours it took over goes back to your value)');
  const ocStateRec = state.harnesses?.openclaw ?? state.pending_detach?.openclaw ?? null;
  const ocStandaloneWs = standalone ? (ocStateRec?.standalone_workspace ?? null) : null;
  if (harnesses.includes('openclaw') || state.pending_detach?.openclaw) {
    if (ocStateRec?.meta_skill_only) log('  gskills\' stdin meta-skill at ' + (ocStateRec.meta_skill_path ?? path.join(ocStandaloneWs ?? '', 'skills', 'gskills', 'SKILL.md')) + ' (if unedited; OpenClaw gateway config stays untouched)');
    else if (ocStateRec?.resolver_only || ocStateRec?.plugin_id) log('  the linked OpenClaw plugin ' + (ocStateRec.plugin_id ?? 'gskills-skill-resolver') + ' and its staged files (ownership verified)');
    else if (ocStandaloneWs) log('  gskills\' managed skills, lib/ and config/ files from standalone OpenClaw workspace ' + ocStandaloneWs + ' (unrelated files and gateway config stay untouched)');
    else log('  ' + paths.skills + ' from OpenClaw\'s ' + EXTRA_DIRS + ', if it is listed there (every other folder in it stays), and gskills\' OpenClaw plugin ' + NOTICE_PLUGIN_ID);
  }
  if (harnesses.includes('codex')) log('  gskills\' hooks in ' + paths.codexHooks + ' and their approval records in ' + paths.codexConfig + (standalone ? '' : ', and its folder in GBrain\'s ' + CODEX_DIRS));
  if (harnesses.includes('gemini') || state.pending_detach?.gemini) log('  gskills\' hooks and includeDirectories entry in ' + (state.harnesses?.gemini?.settings_file ?? state.pending_detach?.gemini?.settings_file ?? paths.geminiSettings));
  if (harnesses.includes('pi') || state.pending_detach?.pi) log('  gskills\' Pi resolver extension in ' + (state.harnesses?.pi?.extension_dir ?? state.pending_detach?.pi?.extension_dir ?? path.join(paths.piExtensionsDir, 'gskills-resolver')));
  if (followed.length) log('  the skills you follow from ' + followed.map((r) => r.identity).join(', ') + ', and their Claude Code plugins in the ' + MARKET + ' marketplace');
  if (!standalone) {
    log('  gskills\' pinned skills in GBrain' + (Object.keys(state.openclaw_pins ?? {}).length ? ' (only those still as gskills added them)' : '') + (state.session_budget_set ? ', and the session budget of ' + SESSION_BUDGET + ' it set' : ''));
    if (hasLocalSidecar) log('  the local resolver settings and catalogs under ' + paths.gskills);
  } else log(localResolver ? '  the local resolver settings, installed catalogs and routing history' : '  Your separate resolver folder stays at ' + state.resolver_state_root + '.');
  if (kept.length) log('It keeps what you changed or added there, moved to ' + keepDir + ': ' + kept.join(', '));
  const history = HISTORY.slice(0, 2).map((n) => path.join(paths.gskills, n)).filter((p) => fs.existsSync(p));
  log('It keeps GBrain, your brain and GBrain\'s own hooks' + (history.length ? ', and the history of your own skills (' + history.join(' and ') + '), saved first' : '') + '.');
  if (!argv.includes('--yes') && !argv.includes('-y')) {
    if (!isTTY()) throw new GskillsError('GSKILLS_USAGE', 'With no terminal to ask in, nothing was removed.', { fix: homeCommand(paths, env, 'uninstall --yes') });
    if (!/^y(es)?$/i.test(await ask('Remove gskills? [y/N] '))) { log('Nothing was removed.'); return 0; }
  }
  // Remove any OS sync schedule BEFORE deleting ~/.gskills/. If backend removal
  // fails, abort with side: 'none' and print the exact raw removal command
  // unless --force was explicitly passed.
  const syncStateBefore = readSyncState(paths, env);
  const syncSchedBackend = syncStateBefore?.schedule?.backend ?? null;
  const hasSyncSchedule = Boolean(
    (syncSchedBackend && !['none', 'session-fallback', 'print'].includes(syncSchedBackend))
    || ['live', 'rollback-stub'].includes(syncLauncherKind(paths))
  );
  if (hasSyncSchedule) {
    const forceRemove = argv.includes('--force');
    const remRes = removeSchedule(paths, syncStateBefore, env, { force: forceRemove });
    if (!remRes.ok && remRes.errors?.length) {
      for (const err of remRes.errors) {
        log('Warning: could not remove scheduled sync trigger (' + (err.backend || 'unknown') + ': ' + (err.reason || 'removal failed') + '). Proceeding because --force was set.');
        if (err.raw_remove) log('Remove the trigger manually with:\n  ' + err.raw_remove);
      }
    }
  }
  const hadLauncher = fs.existsSync(hostLauncherPath(paths));
  const unfinished = [];
  let uninstallMineSave = null;
  if (harnesses.includes('openclaw')) {
    saveFirst(paths, env, state, log, { onMineSave: (m) => { uninstallMineSave = m; } });
    if (ocStandaloneWs && !ocStateRec?.meta_skill_only) {
      const wsRoot = path.resolve(ocStandaloneWs);
      const wsRootReal = realPath(wsRoot);
      const ocRec = state.harnesses?.openclaw ?? {};
      const ownedSkills = Array.isArray(ocRec.workspace_skills) ? ocRec.workspace_skills : [];
      const skillDigests = ocRec.workspace_skill_digests && typeof ocRec.workspace_skill_digests === 'object' ? ocRec.workspace_skill_digests : {};
      const ocV1Slots = ocRec.workspace_skill_digest_v1 && typeof ocRec.workspace_skill_digest_v1 === 'object' ? ocRec.workspace_skill_digest_v1 : {};
      const ocDigestV = (name) => (ocRec.digest_v === FOLDER_HOST_DIGEST_V2 && !ocV1Slots[name] ? FOLDER_HOST_DIGEST_V2 : 1);
      const libDigests = ocRec.workspace_lib_digests && typeof ocRec.workspace_lib_digests === 'object' ? ocRec.workspace_lib_digests : {};
      const cfgDigests = ocRec.workspace_config_digests && typeof ocRec.workspace_config_digests === 'object' ? ocRec.workspace_config_digests : {};
      const keptWsEdits = [];
      const removeWsFile = (fullPath, expectedDigest) => {
        const lst = fs.lstatSync(fullPath, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) return;
        if (!isSlotContained(wsRoot, wsRootReal, fullPath)) return;
        // One without a digest in the record goes into kept-edits.
        if (!removeManagedFileIfUnedited(fullPath, { rootAbs: wsRoot, fallbackStageParent: paths.gskills, expectedDigest, force: !expectedDigest, log })) keptWsEdits.push(fullPath);
      };
      for (const name of ownedSkills) {
        const slotPath = path.join(wsRoot, 'skills', name);
        const rmRes = removeManagedSlotIfUnedited(slotPath, {
          rootAbs: wsRoot,
          rootReal: wsRootReal,
          fallbackStageParent: paths.gskills,
          log,
          expectedDigest: skillDigests[name] ?? null,
          digestVersion: ocDigestV(name),
          pruneEmptyParents: true,
        });
        if (rmRes.status === 'kept_edited') keptWsEdits.push(slotPath);
        else if (rmRes.status === 'unsafe_skipped') unfinished.push('remove symlinked OpenClaw skill ' + slotPath + ' manually');
        else if (rmRes.status === 'error') unfinished.push('remove OpenClaw skill ' + slotPath + ': ' + (rmRes.error?.message ?? 'remove failed'));
      }
      for (const rel of (Array.isArray(ocRec.workspace_lib_files) ? ocRec.workspace_lib_files : [])) {
        removeWsFile(path.join(wsRoot, 'lib', rel), libDigests[rel]);
      }
      for (const rel of (Array.isArray(ocRec.workspace_config_files) ? ocRec.workspace_config_files : [])) {
        removeWsFile(path.join(wsRoot, 'config', rel), cfgDigests[rel]);
      }
      if (keptWsEdits.length) {
        log('Kept modified OpenClaw workspace file(s) instead of deleting them: ' + keptWsEdits.join(', ') + '.');
      }
    } else if (!ocStateRec?.resolver_only && !ocStateRec?.plugin_id && !ocStateRec?.meta_skill_only) {
      unregister(env, paths.skills, { fix: homeCommand(paths, env, 'uninstall') });
      for (const line of relativeNotice(env, paths.skills)) log(line);
    }
    try { detach(paths, env); } catch (e) { log('The records in ' + paths.mine + ' still name the copies this install wrote (' + (e.code ?? 'error') + ': ' + e.message + '); the history itself is kept.'); }
  } else {
    saveFirst(paths, env, state, log, { onMineSave: (m) => { uninstallMineSave = m; } });
    try { detach(paths, env); } catch (e) { log('The records in ' + paths.mine + ' still name the copies this install wrote (' + (e.code ?? 'error') + ': ' + e.message + '); the history itself is kept.'); }
  }
  const copied = new Map(COPIED.map((rel) => [rel, digestAt(path.join(paths.gskills, rel))]));
  for (const rel of userFiles(paths, state)) if (!kept.includes(rel)) kept.push(rel);
  if (kept.length) fs.mkdirSync(keepDir, { recursive: true, mode: 0o700 });
  for (const rel of kept) {
    const dst = path.join(keepDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    fs.cpSync(path.join(paths.gskills, rel), dst, { recursive: true, verbatimSymlinks: true });
  }
  const nonRegular = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return Boolean(st && (st.isSymbolicLink() || !st.isFile())); };
  const unusableFile = (p) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return Boolean(st && !st.isSymbolicLink() && !st.isFile()); };
  const errNote = (e) => (e instanceof SyntaxError ? 'not valid JSON' : e?.code ?? 'could not update');
  const skippedPins = {};
  const gb = bin ? new Gbrain(bin, env) : null;
  const gbrain = (args, opts) => { if (gb.run(args, opts).status !== 0) unfinished.push(['gbrain', ...args].map(shellQuote).join(' ')); };
  if (gb) {
    for (const [catalog, ids] of Object.entries(state.gbrain_pins ?? {})) for (const id of ids) {
      const args = ['skills', 'pin', 'remove', id, '--catalog', catalog];
      if (catalog === codex.CATALOG && unusableFile(paths.codexConfig)) {
        (skippedPins[catalog] ??= []).push(id);
        unfinished.push(['gbrain', ...args].map(shellQuote).join(' '));
        continue;
      }
      gbrain(args);
    }
    const pins = unpin(paths, env, bin, state.openclaw_pins);
    unfinished.push(...pins.failed);
    if (pins.changed.length) log('Left these pins in GBrain as they are, because they changed after gskills added them: ' + pins.changed.join(', ') + '.');
    const dirs = harnesses.includes('openclaw') ? null : gb.configGet(CODEX_DIRS);
    const ours = [paths.skills, ...(follows.codex_dir_added ? [fp.codexSkills] : [])];
    if (Array.isArray(dirs) && dirs.some((d) => ours.includes(d))) {
      const rest = dirs.filter((d) => !ours.includes(d));
      gbrain(rest.length ? ['config', 'set', CODEX_DIRS, rest.join(',')] : ['config', 'unset', CODEX_DIRS]);
    }
    if (state.session_budget_set && Number(gb.configGet(BUDGET)) === SESSION_BUDGET) gbrain(['config', 'unset', BUDGET]);
  }
  let guardFailed = [];
  let afterGuard = null;
  const failedFollows = [];
  let hooksDeferred = false;
  if (!harnesses.includes('openclaw')) {
    const pendingClaude = state.guard?.pending?.['claude-code'];
    const pendingCodex = state.guard?.pending?.codex;
    if (guardRules.length || pendingClaude || guardKeys.length || pendingCodex) {
      const g = syncGuard(paths, { tableDir: paths.app, off: true, env });
      guardFailed = g.failed;
      afterGuard = readJson(paths.state, {}).guard ?? state.guard;
      const liveRules = afterGuard?.entries?.['claude-code']?.rules ?? [];
      const liveKeys = afterGuard?.entries?.codex?.keys ?? [];
      const livePendingClaude = afterGuard?.pending?.['claude-code'];
      const livePendingCodex = afterGuard?.pending?.codex;
      for (const h of g.failed) {
        if (h === 'codex') {
          const allKeys = [...liveKeys, ...(livePendingCodex?.set ?? []), ...(livePendingCodex?.clear ?? [])];
          const seenBack = new Set();
          const back = [];
          for (const k of allKeys) {
            const id = k.server + '/' + k.tool;
            if (seenBack.has(id)) continue;
            const mode = priorMode(k.prior);
            if (mode) { seenBack.add(id); back.push(id + ' back to approval_mode = "' + mode + '"'); }
          }
          unfinished.push('take gskills\' approval_mode entries (the lines marked "# gskills guard", or the approval_mode = "prompt" lines under these tools if codex mcp add rewrote the file) out of ' + paths.codexConfig + ' by hand (' + g.harnesses[h].reason + '): ' + [...new Set(allKeys.map((k) => k.server + '/' + k.tool))].join(', ') + (back.length ? '; then set ' + back.join(', ') + ', as you had it' : ''));
        }
        else unfinished.push('take gskills\' ask-first rules out of ' + paths.claudeSettings + ' by hand (' + g.harnesses[h].reason + '): ' + [...new Set([...liveRules, ...(livePendingClaude?.set ?? []), ...(livePendingClaude?.clear ?? [])].map((r) => r.rule))].join(', '));
      }
    }
    const claudeSources = Object.entries(follows.sources).filter(([, r]) => r.harnesses.includes('claude-code'));
    if ((guardFailed.includes('claude-code') && nonRegular(paths.claudeSettings)) || unusableFile(paths.claudeSettings)) {
      hooksDeferred = true;
      unfinished.push('remove gskills\' hooks and plugin from ' + paths.claudeSettings + ' by hand');
      for (const [key, r] of claudeSources) {
        failedFollows.push(key);
        unfinished.push('remove plugin ' + r.plugin + '@' + MARKET + ' from ' + paths.claudeSettings + ' by hand');
      }
    } else {
      let claudeClean = true;
      try { claude.remove(paths); } catch (e) { if (!guardFailed.includes('claude-code')) throw e; claudeClean = false; hooksDeferred = true; unfinished.push('remove gskills\' hooks from ' + paths.claudeSettings + ' by hand (' + errNote(e) + ')'); }
      for (const [key, r] of claudeSources) {
        try { claude.removePlugin(paths, r.plugin, MARKET); } catch (e) { if (!guardFailed.includes('claude-code')) throw e; claudeClean = false; failedFollows.push(key); unfinished.push('remove plugin ' + r.plugin + '@' + MARKET + ' from ' + paths.claudeSettings + ' by hand (' + errNote(e) + ')'); }
      }
      if (claudeClean && !guardFailed.includes('claude-code')) {
        const ownedClaude = resolveCreatedHostFile(state.created_host_files?.claudeSettings, paths.claudeSettings);
        if (ownedClaude) removeEmptySkeletonJson(ownedClaude, CLAUDE_SKELETON_KEYS);
      }
    }
    if ((guardFailed.includes('codex') && nonRegular(paths.codexConfig)) || unusableFile(paths.codexConfig)) {
      hooksDeferred = true;
      unfinished.push('remove gskills\' hooks from ' + paths.codexHooks + ' and their trust lines from ' + paths.codexConfig + ' by hand');
    } else {
      let codexClean = true;
      try { if (standalone) codex.removeHooks(paths); } catch (e) { if (!guardFailed.includes('codex')) throw e; codexClean = false; hooksDeferred = true; unfinished.push('remove gskills\' hooks from ' + paths.codexHooks + ' and their trust lines from ' + paths.codexConfig + ' by hand (' + errNote(e) + ')'); }
      if (codexClean && !guardFailed.includes('codex')) {
        const ownedCodex = resolveCreatedHostFile(state.created_host_files?.codexHooks, paths.codexHooks);
        if (ownedCodex) removeEmptySkeletonJson(ownedCodex, CODEX_SKELETON_KEYS);
      }
    }
  }
  const deferredHarnesses = {};
  const deferredPendingDetach = {};
  const deferredEnvelopes = [];
  if (state.harnesses?.hermes || state.pending_detach?.hermes) {
    const hRec = state.harnesses?.hermes ?? state.pending_detach?.hermes;
    const hBin = which('hermes', env);
    const followedHermesDir = (follows.hermes_yaml_dir_added ?? follows.hermes_dir_added) ? fp.hermesSkills : null;
    const forceMissingLocalGbrain = Boolean(argv.includes('--force') && standalone && !gb && !fs.existsSync(paths.gbrainConfig));
    const stripForcedGbrainDirs = (target) => (
      forceMissingLocalGbrain && target?.owned?.gbrain_resolver_dirs_added?.length
        ? { ...target, owned: { ...target.owned, gbrain_resolver_dirs_added: [] } }
        : target
    );
    const hRecWithFollowGb = gb && follows.hermes_gbrain_dir_added
      ? { ...hRec, owned: { ...(hRec?.owned ?? {}), gbrain_resolver_dirs_added: [...new Set([...(hRec?.owned?.gbrain_resolver_dirs_added ?? []), fp.hermesSkills])] } }
      : stripForcedGbrainDirs(hRec);
    const hRes = hermes.removeHermesOwned(hRecWithFollowGb, { env, hermesBin: hBin, gb, followedDir: followedHermesDir });
    const prevDeferredList = [];
    const carryDeferred = [
      ...(hRec?.deferred_cleanup ? [hRec.deferred_cleanup] : []),
      ...(Array.isArray(hRec?.deferred_cleanups) ? hRec.deferred_cleanups : []),
    ];
    for (const item of carryDeferred) {
      const prevTarget = stripForcedGbrainDirs(item.owned ? item : { ...item, owned: item.remaining_owned ?? {} });
      const prevRes = hermes.removeHermesOwned(prevTarget, { env, hermesBin: hBin, gb });
      if (!prevRes.ok) {
        const prevFix = 'Fix ' + (item.config_file ?? 'Hermes config') + ' and resume with: gskills uninstall --harness hermes --yes';
        unfinished.push('finish deferred Hermes cleanup for ' + item.home + ': ' + prevRes.message + ' (' + prevFix + ')');
        prevDeferredList.push({
          ...item,
          owned: prevRes.remaining_owned,
          remaining_owned: prevRes.remaining_owned,
          code: prevRes.code,
          message: prevRes.message,
        });
        deferredEnvelopes.push({
          schema_version: 1,
          code: prevRes.code,
          message: prevRes.message,
          side: prevRes.side ?? 'partial',
          retries: prevRes.retries ?? 0,
          fix: prevFix,
          docs: DOCS + '#' + String(prevRes.code).toLowerCase(),
          context: { harness: 'hermes', home: prevRes.home, profile: prevRes.profile, remaining_owned: prevRes.remaining_owned },
        });
      }
    }
    const prevDeferred = prevDeferredList[0] ?? null;
    const prevExtraDeferred = prevDeferredList.slice(1);
    if (!hRes.ok) {
      const updatedRec = { ...hRec, owned: hRes.remaining_owned, deferred_cleanup: prevDeferred, ...(prevExtraDeferred.length ? { deferred_cleanups: prevExtraDeferred } : {}) };
      if (state.harnesses?.hermes) deferredHarnesses.hermes = updatedRec;
      else deferredPendingDetach.hermes = updatedRec;
      const onlyGbrainDirsLeft = Boolean(
        hRes.remaining_owned?.gbrain_resolver_dirs_added?.length &&
        !hRes.remaining_owned.external_dir_added &&
        !hRes.remaining_owned.followed_dir_added &&
        !(hRes.remaining_owned.hooks?.length) &&
        !(hRes.remaining_owned.approvals?.length),
      );
      const fix = onlyGbrainDirsLeft && standalone && !gb && !fs.existsSync(paths.gbrainConfig)
        ? 'Restore local GBrain or re-run with: gskills uninstall --force --yes'
        : 'Fix ' + (hRec?.config_file ?? 'Hermes config') + ' and resume with: gskills uninstall --harness hermes --yes';
      unfinished.push('remove gskills from Hermes (' + hRec.home + '): ' + hRes.message + ' (' + fix + ')');
      deferredEnvelopes.push({
        schema_version: 1,
        code: hRes.code,
        message: hRes.message,
        side: hRes.side ?? 'partial',
        retries: hRes.retries ?? 0,
        fix,
        docs: DOCS + '#' + String(hRes.code).toLowerCase(),
        context: { harness: 'hermes', home: hRes.home, profile: hRes.profile, remaining_owned: hRes.remaining_owned },
      });
    } else {
      const pendingPinIds = Array.isArray(state.gbrain_pins?.[hermes.CATALOG]) && state.gbrain_pins[hermes.CATALOG].length > 0
        ? state.gbrain_pins[hermes.CATALOG]
        : (Array.isArray(hRec?.gbrain_pins_failed) ? hRec.gbrain_pins_failed : []);
      const failedGbrainPins = [];
      let gbrainReindexFailed = false;
      const hadGbrainPins = pendingPinIds.length > 0;
      const hadGbrainResolverDirs = hasHermesGbrainResolverDirs(hRec);
      const needGbrainReindex = !forceMissingLocalGbrain && Boolean(
        hadGbrainPins ||
        hRec?.gbrain_reindex_pending ||
        hadGbrainResolverDirs ||
        (!standalone && (hRec?.gbrain_coexistence === 'gbrain-split' || hRec?.gbrain_coexistence === 'gbrain-fallback')),
      );
      if (hadGbrainPins && !gb && !forceMissingLocalGbrain) {
        for (const id of pendingPinIds) {
          failedGbrainPins.push(id);
          unfinished.push(['gbrain', 'skills', 'pin', 'remove', id, '--catalog', hermes.CATALOG].map(shellQuote).join(' '));
        }
        skippedPins[hermes.CATALOG] = failedGbrainPins;
      }
      if (needGbrainReindex) {
        if (!gb) {
          gbrainReindexFailed = true;
          unfinished.push('gbrain setup hermes --skills-index-only' + (standalone && !fs.existsSync(paths.gbrainConfig) ? ' (or re-run with --force if local GBrain was removed)' : ''));
        } else {
          // Always reindex Hermes with its recorded profile home BEFORE retryPending is computed
          // so named-profile uninstalls never target the ambient profile and failures remain retryable.
          const reindexGb = hRec?.home ? new Gbrain(bin, { ...env, HERMES_HOME: hRec.home }) : gb;
          const rx = reindexGb.run(['setup', 'hermes', '--skills-index-only'], { timeout: 600_000 });
          if (rx.status !== 0) {
            gbrainReindexFailed = true;
            unfinished.push('gbrain setup hermes --skills-index-only');
          }
        }
      }
      if (prevDeferred || failedGbrainPins.length || gbrainReindexFailed) {
        const basePending = prevDeferred
          ? (prevExtraDeferred.length ? { ...prevDeferred, deferred_cleanups: prevExtraDeferred } : { ...prevDeferred })
          : { ...hRec, owned: {} };
        if (!prevDeferred) {
          delete basePending.deferred_cleanup;
          delete basePending.deferred_cleanups;
        }
        delete basePending.gbrain_pins_failed;
        delete basePending.gbrain_reindex_pending;
        if (failedGbrainPins.length) basePending.gbrain_pins_failed = failedGbrainPins;
        if (gbrainReindexFailed) basePending.gbrain_reindex_pending = true;
        deferredPendingDetach.hermes = basePending;
      }
      for (const rootDir of new Set([paths.gskills, state.resolver_state_root].filter(Boolean))) {
        fs.rmSync(path.join(rootDir, 'skill-index', 'sessions', 'hermes-pin-epochs.json'), { force: true });
      }
    }
  }
  if (!gb && state.gbrain_pins && typeof state.gbrain_pins === 'object') {
    const forceMissingAny = Boolean(argv.includes('--force') && standalone && !fs.existsSync(paths.gbrainConfig));
    if (!forceMissingAny) {
      for (const [cat, ids] of Object.entries(state.gbrain_pins)) {
        if (!Array.isArray(ids) || !ids.length) continue;
        if (!skippedPins[cat]) {
          skippedPins[cat] = [...ids];
          for (const id of ids) {
            unfinished.push(['gbrain', 'skills', 'pin', 'remove', id, '--catalog', cat].map(shellQuote).join(' '));
          }
        }
      }
    }
  }
  const grokBotMovedEdited = [];
  const deferredPreservedList = [];
  for (const { kind, rec: gbFullRec } of effectiveGrokBotFullRecords(state)) {
    const gbRes = grokBot.detachGrokBot(gbFullRec, { fullUninstall: true, keepDir, dryRun: false, gskills: paths.gskills, log });
    grokBotMovedEdited.push(...gbRes.movedEdited);
    if (gbRes.movedEdited.length) {
      log('Moved locally edited Grok Bot workflow(s) out of ' + gbFullRec.workflows_dir + ' into ' + path.join(keepDir, 'grok-bot') + ' so no dangling workflows remain indexed: ' + gbRes.movedEdited.map((x) => x.slug).join(', ') + '.');
    }
    if (gbRes.unsafeSkipped.length) {
      log('Skipped unsafe symlinked Grok Bot workflow(s): ' + gbRes.unsafeSkipped.map((x) => x.path).join(', ') + '.');
    }
    if (!gbRes.ok) {
      if (kind === 'active') deferredHarnesses['grok-bot'] = gbRes.remainingRecord;
      else if (kind === 'pending') deferredPendingDetach['grok-bot'] = gbRes.remainingRecord;
      else if (gbRes.remainingRecord) deferredPreservedList.push(gbRes.remainingRecord);
      for (const f of gbRes.failed) {
        unfinished.push('remove Grok Bot workflow ' + f.path + ': ' + f.error);
      }
    }
  }
  const deferredPreservedGrokBot = grokBot.packPreservedGrokBotRecords(deferredPreservedList);
  for (const ph of PLUGIN_HOST_IDS) {
    const rec = state.harnesses?.[ph] ?? state.pending_detach?.[ph];
    if (!rec) continue;
    if (ph === 'muse' && rec.resolver_only) continue;
    const removeEmptyConfig = ph === 'grok'
      ? Boolean(state.created_host_files?.grokConfig)
      : true;
    const res = detachPluginHost(ph, paths, { stateRecord: rec, env, keepDir, log, removeEmptyConfig });
    if (res.status === 'foreign_skipped') {
      log(res.reason);
    } else if (res.status === 'deferred') {
      if (state.harnesses?.[ph]) deferredHarnesses[ph] = rec;
      else deferredPendingDetach[ph] = rec;
      const leftovers = (res.leftoverPaths ?? []).length ? ' (leftover: ' + res.leftoverPaths.join(', ') + ')' : '';
      unfinished.push('remove ' + harnessLabel(ph) + ' plugin gsk' + leftovers + ': ' + res.fix);
    } else if (res.status === 'removed' && ph === 'muse') {
      const fallbackMuse = rec?.roots?.museConfig ? path.join(rec.roots.museConfig, 'settings.json') : null;
      const ownedMuse = resolveCreatedHostFile(state.created_host_files?.museSettings, fallbackMuse);
      if (ownedMuse) removeEmptySkeletonJson(ownedMuse, MUSE_SKELETON_KEYS);
    }
  }
  const museRecAll = state.harnesses?.muse ?? state.pending_detach?.muse;
  if (museRecAll?.resolver_only) {
    const mRes = detachMuseResolverHooks(paths, museRecAll, state, { unusableFile, errNote, unfinished });
    if (!mRes.ok) {
      if (state.harnesses?.muse) deferredHarnesses.muse = museRecAll;
      else deferredPendingDetach.muse = museRecAll;
    }
  }
  const geminiRecAll = state.harnesses?.gemini ?? state.pending_detach?.gemini;
  if (geminiRecAll) {
    const gRes = detachGeminiCarrier(paths, geminiRecAll, state, { unusableFile, errNote, unfinished });
    if (!gRes.ok) {
      if (state.harnesses?.gemini) deferredHarnesses.gemini = geminiRecAll;
      else deferredPendingDetach.gemini = geminiRecAll;
    }
  }
  const piRecAll = state.harnesses?.pi ?? state.pending_detach?.pi;
  if (piRecAll) {
    const pRes = detachPiCarrier(paths, piRecAll, { errNote, unfinished, log });
    if (!pRes.ok) {
      if (state.harnesses?.pi) deferredHarnesses.pi = piRecAll;
      else deferredPendingDetach.pi = piRecAll;
    }
  }
  const ocRoRecAll = state.harnesses?.openclaw ?? state.pending_detach?.openclaw;
  if (ocRoRecAll && (ocRoRecAll.resolver_only || ocRoRecAll.plugin_id || ocRoRecAll.meta_skill_only || ocRoRecAll.staged_plugin_plan)) {
    const forceFlag = argv.includes('--force');
    let ocRes = { ok: true };
    if (ocRoRecAll.meta_skill_only) {
      ocRes = detachOpenclawMetaSkill(ocRoRecAll.standalone_workspace ?? path.dirname(path.dirname(path.dirname(ocRoRecAll.meta_skill_path ?? ocRoRecAll.meta_skill_file ?? ''))), ocRoRecAll, { gskills: paths.gskills, force: forceFlag, log });
      if (ocRes.ok && ocRoRecAll.staged_plugin_plan) {
        const planRes = detachOpenclawPlugin(paths, env, ocRoRecAll.staged_plugin_plan, { force: forceFlag, log });
        if (!planRes.ok) ocRes = planRes;
      }
    } else if (ocRoRecAll.plugin_id || ocRoRecAll.plugin_dir || ocRoRecAll.plugin_path) {
      ocRes = detachOpenclawPlugin(paths, env, ocRoRecAll, { force: forceFlag, log });
    } else if (ocRoRecAll.staged_plugin_plan) {
      ocRes = detachOpenclawPlugin(paths, env, ocRoRecAll.staged_plugin_plan, { force: forceFlag, log });
    }
    if (!ocRes.ok) {
      unfinished.push(ocRes.fix ?? ('remove OpenClaw ' + (ocRoRecAll.meta_skill_only ? 'meta-skill' : 'plugin gskills-skill-resolver') + ': ' + (ocRes.reason ?? 'detach failed')));
      if (state.harnesses?.openclaw) deferredHarnesses.openclaw = { ...ocRoRecAll, detach_reason: ocRes.reason ?? 'detach failed' };
      else deferredPendingDetach.openclaw = { ...ocRoRecAll, detach_reason: ocRes.reason ?? 'detach failed' };
    }
  }
  if (ocRoRecAll) {
    const left = removeNoticePlugin(paths, env, { stateDir: openclawStateDir(env) });
    if (left) unfinished.push(left);
  }
  if (gb) for (const h of harnesses.filter((x) => getHarness(x)?.gbrainSetup)) {
    const cfg = configPathFor(h, paths);
    if (cfg && nonRegular(cfg) && (guardFailed.includes(h) || unusableFile(cfg))) {
      deferredHarnesses[h] = state.harnesses?.[h] ?? {};
    }
  }
  const retryPending = guardFailed.length > 0 || failedFollows.length > 0 || hooksDeferred || Object.keys(skippedPins).length > 0 || Object.keys(deferredHarnesses).length > 0 || Object.keys(deferredPendingDetach).length > 0 || Boolean(deferredPreservedGrokBot);
  const appIsSymlink = Boolean(fs.lstatSync(paths.app, { throwIfNoEntry: false })?.isSymbolicLink());
  const keepForGuard = retryPending
    ? ['app', ...(appIsSymlink ? ['app-generations'] : []), 'state.json', 'lib-bundles', ...(guardFailed.length ? ['guard'] : []), ...(failedFollows.length ? ['follow'] : [])]
    : [];
  if (!retryPending && ownsCommand(paths, wrapper)) {
    keepUnless(paths, wrapper, () => isOwnLauncher(paths, wrapper, [state.command_digest, ...(unfinishedInstall(paths)?.wrote?.[path.resolve(wrapper)] ?? [])]), log);
    fs.rmSync(wrapper, { force: true });
  } else if (!retryPending && paths.bunInstallIgnored) log('Left ' + wrapper + ' in place, because BUN_INSTALL is not a full path. Delete it if you don\'t need it.');
  const forOpenclaw = openclawCommand(paths);
  const wroteForOpenclaw = [state.openclaw_command_digest, ...(unfinishedInstall(paths)?.wrote?.[path.resolve(forOpenclaw)] ?? [])].filter(Boolean);
  if (!retryPending && wroteForOpenclaw.length && fs.statSync(path.dirname(forOpenclaw), { throwIfNoEntry: false })?.isDirectory()) {
    keepUnless(paths, forOpenclaw, () => isOwnLauncher(paths, forOpenclaw, wroteForOpenclaw), log);
    fs.rmSync(forOpenclaw, { force: true });
  }
  if (!retryPending && localResolver) {
    const index = path.join(paths.gskills, 'skill-index');
    const indexDir = fs.lstatSync(index, { throwIfNoEntry: false })?.isDirectory();
    for (const rel of cleanup) {
      if (rel.startsWith('skill-index/') && !indexDir) continue;
      const file = path.join(paths.gskills, rel);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (st?.isFile() || st?.isDirectory() && !rel.endsWith('.json')) fs.rmSync(file, { recursive: st.isDirectory() });
    }
    if (indexDir) try { fs.rmdirSync(index); } catch {}
  }
  if (!retryPending && (harnesses.includes('gemini') || harnesses.includes('pi') || state.pending_detach?.gemini || state.pending_detach?.pi)) {
    const extIdxRoot = state.local_resolver_state_root ?? (standalone ? state.resolver_state_root : null) ?? paths.gskills;
    if (harnesses.includes('gemini') || state.pending_detach?.gemini) {
      fs.rmSync(path.join(extIdxRoot, 'skill-index', 'gemini-user'), { recursive: true, force: true });
    }
    if (harnesses.includes('pi') || state.pending_detach?.pi) {
      fs.rmSync(path.join(extIdxRoot, 'skill-index', 'gskills-pi-user'), { recursive: true, force: true });
    }
    try { fs.rmdirSync(path.join(extIdxRoot, 'skill-index')); } catch {}
  }
  retireJournal(paths);
  keepBases(paths, new Map(), log);
  // Each folder someone may have edited is moved aside whole, looked at there and
  // only then deleted. A change since it was copied out, or since the install for
  // what isn't copied out, goes into kept-edits.
  const retire = (rel, was) => {
    const full = path.join(paths.gskills, rel);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) fs.rmSync(full);
    else if (st) swapFolder(paths, full, was ?? 'unknown', null, { anyway: true, log });
  };
  for (const [rel, was] of copied) retire(rel, was);
  const generations = path.join(paths.gskills, 'app-generations');
  if (!keepForGuard.includes('app')) retire('app', state.shared_digests?.app ?? (appAsReceipt(paths, readJson(paths.receipt, null)) && digestAt(paths.app)));
  if (!keepForGuard.includes('app-generations')) {
    if (fs.lstatSync(generations, { throwIfNoEntry: false })?.isDirectory()) {
      for (const e of fs.readdirSync(generations, { withFileTypes: true })) {
        if (e.isDirectory() && !e.name.startsWith('.')) retireGeneration(paths, e.name, log);
      }
      for (const name of fs.readdirSync(generations)) if (/^\.(tmp-.*|.*\.sha256)$/.test(name)) fs.rmSync(path.join(generations, name), { recursive: true, force: true });
      try { fs.rmdirSync(generations); } catch {}
    }
    // Whatever is left there isn't gskills' own.
    retire('app-generations');
  }
  retire('lib', state.shared_digests?.lib);
  recoverSwaps(paths, log, { keepFor: 0 });
  // What is in one of them now was saved since.
  const savedSince = (name) => [...copied.keys(), 'app', 'app-generations', 'lib'].some((rel) => rel.split('/')[0] === name && fs.existsSync(path.join(paths.gskills, rel)));
  for (const name of OURS) if (!keepForGuard.includes(name) && !savedSince(name)) fs.rmSync(path.join(paths.gskills, name), { recursive: true, force: true });
  if (!retryPending) {
    try { fs.rmdirSync(path.join(paths.plugins, 'openclaw')); } catch {}
    try { fs.rmdirSync(paths.plugins); } catch {}
  }
  if (!retryPending) {
    const launcher = hostLauncherPath(paths);
    const binDir = path.dirname(launcher);
    const binSt = fs.lstatSync(binDir, { throwIfNoEntry: false });
    if (binSt?.isDirectory() && !binSt.isSymbolicLink()) {
      const lSt = fs.lstatSync(launcher, { throwIfNoEntry: false });
      const lKind = lSt?.isFile() && !lSt.isSymbolicLink() ? hostLauncherKind(paths) : null;
      if (lKind === 'live' || lKind === 'rollback-stub') {
        fs.rmSync(launcher, { force: true });
      }
    }
    removeSyncLauncher(paths);
    try { fs.rmdirSync(binDir); } catch {}
    // Remove ONLY this home's per-home sync cron-doctor run-log directory
    // (never deleting sibling homes' directories under run-logs/).
    try {
      const sp = syncPaths(paths, env);
      const jobLogDir = sp.runLogFile ? path.dirname(sp.runLogFile) : null;
      if (jobLogDir && fs.existsSync(jobLogDir) && !fs.lstatSync(jobLogDir).isSymbolicLink()) {
        fs.rmSync(jobLogDir, { recursive: true, force: true });
        try { fs.rmdirSync(sp.runLogDir); } catch {}
      }
    } catch {}
  }
  const cleanReviewDir = (dir, nameRe) => {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st?.isDirectory() || st.isSymbolicLink()) return;
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (!nameRe.test(entry)) continue;
      const p = path.join(dir, entry);
      const est = fs.lstatSync(p, { throwIfNoEntry: false });
      if (est?.isFile() && !est.isSymbolicLink()) fs.rmSync(p, { force: true });
    }
    try { fs.rmdirSync(dir); } catch {}
  };
  cleanReviewDir(path.join(paths.gskills, 'reviews'), /^[0-9a-f]{8,64}\.json$|^rev-[0-9a-f]{12}\.json$/);
  fs.rmSync(moreIndexDir(paths), { recursive: true, force: true });
  const privateDir = path.join(paths.gskills, 'private');
  const privateStat = fs.lstatSync(privateDir, { throwIfNoEntry: false });
  if (privateStat?.isDirectory() && !privateStat.isSymbolicLink()) {
    cleanReviewDir(path.join(privateDir, 'reviews'), /^inc-[0-9a-f]{12}\.json$/);
    const trackState = path.join(privateDir, 'track-state.json');
    if (!fs.lstatSync(trackState, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.rmSync(trackState, { force: true });
    }
    removeLedgerFiles(paths.gskills);
    fs.rmSync(toldFile(paths), { force: true });
    removeNotes(paths.gskills);
    const sourcesFile = path.join(privateDir, 'sources.json');
    if (fs.existsSync(sourcesFile) && !fs.lstatSync(sourcesFile, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (!fs.existsSync(paths.mine) && !fs.existsSync(paths.held)) {
        const doc = readJson(sourcesFile, null);
        const hasOptOut = doc && typeof doc === 'object' && Object.values(doc.sources ?? {}).some((s) => s?.untracked);
        if (!hasOptOut) fs.rmSync(sourcesFile, { force: true });
      }
      if (fs.existsSync(sourcesFile)) {
        try {
          const priv = readPrivateSources(paths);
          let dirty = false;
          for (const s of Object.values(priv.sources ?? {})) {
            if (s?.kind !== 'linked') continue;
            if (s.load || (Array.isArray(s.loaded_links) && s.loaded_links.length) || (s.loaded_copies && Object.keys(s.loaded_copies).length)) {
              s.load = false;
              s.loaded_skills = [];
              s.loaded_links = [];
              s.loaded_copies = {};
              dirty = true;
            }
          }
          if (dirty) writePrivateSources(paths, priv);
        } catch {}
      }
    }
    try { fs.rmdirSync(privateDir); } catch {}
  }
  if (failedFollows.length) {
    fs.rmSync(fp.followRoot, { recursive: true, force: true });
    writeRecords(fp, { schema: 1, sources: Object.fromEntries(failedFollows.map((k) => [k, { ...follows.sources[k], harnesses: ['claude-code'] }])), codex_dir_added: false });
  }
  if (retryPending) {
    const nextState = { schema_version: 1, skills: {}, guard: afterGuard ?? state.guard };
    for (const key of ['shared_digests', 'install_profile', 'standalone_explicit', 'resolver_state_root', 'local_resolver_state_root', 'standalone_cleanup', 'standalone_config_digest', 'keep_resolver_config', 'gbrain_bin', 'gbrain_root', 'remote_transport', 'remote_connection_id', 'remote_receipt_id', 'remote_capabilities', 'remote_probe', 'remote_skipped', 'include_host_only', 'explicit_skills', 'migrated_from']) if (Object.hasOwn(state, key)) nextState[key] = state[key];
    if (Object.keys(skippedPins).length) nextState.gbrain_pins = skippedPins;
    if (Object.keys(deferredHarnesses).length) nextState.harnesses = deferredHarnesses;
    if (Object.keys(deferredPendingDetach).length) nextState.pending_detach = deferredPendingDetach;
    if (deferredPreservedGrokBot) nextState.preserved_grok_bot = deferredPreservedGrokBot;
    writeJson(paths.state, nextState, 0o600);
  }
  const diffs = path.join(paths.gskills, 'diffs');
  if (!fs.lstatSync(diffs, { throwIfNoEntry: false })?.isSymbolicLink()) {
    for (const name of state.harnesses?.openclaw?.diffs ?? []) fs.rmSync(path.join(diffs, path.basename(name)), { force: true });
    try { fs.rmdirSync(diffs); } catch {}
  }
  if (gb) for (const h of harnesses.filter((x) => x !== 'hermes' && getHarness(x)?.gbrainSetup)) {
    if (h in deferredHarnesses) {
      unfinished.push(['gbrain', 'setup', h, '--skills-index-only'].map(shellQuote).join(' '));
      continue;
    }
    const left = refreshGbrainIndex(gb, h, log);
    if (left) unfinished.push(left);
  }
  if (harnesses.includes('openclaw') && !ocStandaloneWs && hasResolver(openclawStateDir(env))) {
    const pending = refreshIndex(bin, env, { paths, stateDir: openclawStateDir(env) });
    if (pending) unfinished.push(pending.command);
  }
  let choiceFile = null;
  try { choiceFile = keepChoice(paths); } catch {}
  const left = fs.readdirSync(paths.gskills).filter((n) => n !== 'install.lock' && n !== 'install.lock.reap' && n !== 'sync.lock' && !HISTORY.includes(n) && !keepForGuard.includes(n));
  if (left.length) log('Kept ' + paths.gskills + ', which holds files gskills did not write: ' + left.join(', ') + '.');
  if (retryPending) log('Kept ' + paths.state + ' and gskills\' cleanup records in ' + paths.gskills + ' until unfinished cleanup finishes; fix what is listed below, then run ' + homeCommand(paths, env, 'uninstall --yes') + ' again.');
  const historyLeft = HISTORY.slice(0, 2).map((n) => path.join(paths.gskills, n)).filter((p) => fs.existsSync(p));
  if (historyLeft.length) log('Kept the history of your own skills: ' + historyLeft.join(' and ') + '. gskills never removes it; a reinstall finds it there (gskills mine log), and you can delete it yourself.');
  const localExtras = ['restored', 'private'].map((n) => path.join(paths.gskills, n)).filter((p) => fs.existsSync(p));
  if (localExtras.length) log('Kept local skill tracking data: ' + localExtras.join(' and ') + '.');
  if (fs.existsSync(paths.journalDir)) log('Kept the copies of your files that an older gskills saved: ' + paths.journalDir + '. You can delete them yourself.');
  if (choiceFile) log('Kept your choice about usage counts: ' + choiceFile + '. gskills sends nothing after an uninstall, and a later install follows that file.');
  if (hadLauncher) {
    try {
      const sched = hostSchedule(paths);
      log('If you added a periodic save line for this home, remove it with:');
      log('  cron:    ' + sched.crontab_remove);
      log('  systemd: ' + sched.systemd.remove_command);
    } catch {}
  }
  log((retryPending ? 'gskills is partly uninstalled.' : 'gskills is uninstalled.') + ((kept.length || grokBotMovedEdited.length) ? ' Your changed files are in ' + keepDir + '.' : '') + ' Start a new session to drop its skills.');
  if (json && deferredEnvelopes.length) {
    const env0 = deferredEnvelopes[0];
    log(JSON.stringify({ ...env0, ...(deferredEnvelopes.length > 1 ? { deferred: deferredEnvelopes } : {}), ...(uninstallMineSave ? { mine_save: uninstallMineSave } : {}) }));
    return 1;
  }
  if (json && uninstallMineSave) log(JSON.stringify({ mine_save: uninstallMineSave }));
  if (!unfinished.length) return 0;
  log('These steps failed or were not run; finish them yourself:\n  ' + unfinished.join('\n  '));
  return 1;
}
