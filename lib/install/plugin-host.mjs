import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { GROK_SPEC, claudeHooksInherited } from './grok.mjs';
import { MUSE_SPEC, measureMuseCatalog } from './muse.mjs';
import { status as mineStatus } from './mine.mjs';
import { existingSkills, hasSkill } from './skills.mjs';
import { followPaths } from '../follow/follows.mjs';
import { PLUGIN_ID as CLAUDE_PLUGIN } from './claude.mjs';
import {
  keepPluginEdits,
  onlyCopies,
  recordedParts,
  buildPluginBundle,
  computeBundleVersion,
  installedPackageDigest,
  isInsideRoot,
  realPathOrResolve,
  skillFolderDigest,
  stageDirFor,
} from './plugin-bundle.mjs';
import { keepBeforeReplaced, keptEditsFolder } from './install-run.mjs';
import { tryNonBlockingLockDetailed } from './resolver.mjs';
import { gskillsPaths, hashTree, pathDigest, readJson, shellQuote, treeDigest, writeJson } from './util.mjs';

export const HOST_SPECS = Object.freeze({
  grok: GROK_SPEC,
  muse: MUSE_SPEC,
});

export const PLUGIN_HOST_IDS = Object.freeze(Object.keys(HOST_SPECS));

export function getHostSpec(harness) {
  return Object.hasOwn(HOST_SPECS, harness) ? HOST_SPECS[harness] : null;
}

export function frozenRoots(paths) {
  return {
    gskills: realPathOrResolve(paths.gskills),
    grok: realPathOrResolve(paths.grok),
    museConfig: realPathOrResolve(paths.museConfig),
    museData: realPathOrResolve(paths.museData),
  };
}

// Strict ownership check against the host's own staging directory under the
// resolved GSKILLS_HOME (or a verified prior ownership record inside gskills'
// plugin/marketplace staging roots; never an arbitrary folder under GSKILLS_HOME).
export function isOwnedSource(sourcePath, paths, priorRecord = null, harness = null) {
  if (typeof sourcePath !== 'string' || !sourcePath) return false;
  const resolvedSource = realPathOrResolve(sourcePath);
  const ownedStagingRoots = [realPathOrResolve(paths.plugins), realPathOrResolve(paths.marketplace)];
  if (harness) {
    const expectedStage = realPathOrResolve(stageDirFor(paths, harness));
    if (resolvedSource === expectedStage) return true;
  } else if (PLUGIN_HOST_IDS.some((h) => resolvedSource === realPathOrResolve(stageDirFor(paths, h)))) {
    return true;
  }
  if (priorRecord?.source_path) {
    const resolvedPrior = realPathOrResolve(priorRecord.source_path);
    if (resolvedSource === resolvedPrior && ownedStagingRoots.some((r) => isInsideRoot(resolvedPrior, r))) {
      return true;
    }
  }
  return false;
}

// Verifies that an existing plugin named "gsk" on the host belongs to this
// gskills home before modifying, replacing, or removing it. A foreign plugin
// refuses with GSKILLS_PLUGIN_CONFLICT and changes nothing.
export function assertOwnership(spec, paths, priorRecord = null) {
  if (priorRecord?.roots && rootKeyForHost(spec.id).some((k) => priorRecord.roots[k] !== frozenRoots(paths)[k])) {
    throw new GskillsError('GSKILLS_PLUGIN_CONFLICT', spec.label + ' folders differ from those used at installation.', { fix: 'Restore the original host folders or uninstall first.' });
  }
  const info = spec.readInstalled(paths);
  if (!info.readable) {
    throw new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', 'Cannot read ' + spec.label + '\'s plugin records (' + info.error + '). Nothing was changed.', {
      side: 'none',
      retries: 2,
      fix: 'Fix ' + info.error + ', then run the command again.',
      context: { harness: spec.id, roots: frozenRoots(paths) },
    });
  }
  if (!info.entry) return info;
  if (!isOwnedSource(info.sourcePath, paths, priorRecord, spec.id)) {
    const expected = stageDirFor(paths, spec.id, spec.plugin);
    const foreignOrigin = info.sourcePath ?? info.kindType ?? 'unknown source';
    throw new GskillsError(
      'GSKILLS_PLUGIN_CONFLICT',
      spec.label + ' already has a plugin named "' + spec.plugin + '" installed from another source (' + foreignOrigin + '), not from this gskills home (' + expected + '). Nothing was changed.',
      {
        side: 'none',
        retries: 0,
        fix: 'Remove or rename the existing "' + spec.plugin + '" plugin in ' + spec.label + ' first, or skip ' + spec.label + ' with --skip-harness ' + spec.id + '.',
        context: {
          harness: spec.id,
          plugin: spec.plugin,
          existing_origin: foreignOrigin,
          expected_origin: expected,
          gskills_home: realPathOrResolve(paths.gskills),
        },
      },
    );
  }
  return info;
}

const isFolder = (p) => Boolean(fs.statSync(p, { throwIfNoEntry: false })?.isDirectory());

export function pluginInputs(paths, state, harness, env, baseVersion = state.gskills_version) {
  const existing = existingSkills(paths, { ownPlugin: CLAUDE_PLUGIN });
  const sources = new Map();
  for (const [name, rec] of Object.entries(state.skills ?? {})) {
    if (rec.left_out?.includes(harness) || hasSkill(existing, name, harness)) continue;
    sources.set(name, path.join(state.follow_overrides?.[name] ? followPaths(env).replaced : paths.skills, name));
  }
  const personal = fs.existsSync(paths.mine) ? mineStatus(paths, env, state, { includeHost: false }).skills : [];
  const addPersonal = (name) => {
    const dir = path.join(paths.skills, name);
    if (!state.skills?.[name] && !hasSkill(existing, name, harness) && fs.existsSync(path.join(dir, 'SKILL.md'))) sources.set(name, dir);
  };
  for (const s of personal) {
    if (s.kind === 'own' && (['saved', 'local'].includes(s.state) || (s.state === 'unsaved' && s.commit && state.harnesses?.[harness]?.skill_digests?.[s.name]))) addPersonal(s.name);
  }
  const privateSources = readJson(path.join(paths.gskills, 'private', 'sources.json'), {});
  for (const s of Object.values(privateSources.sources ?? {})) {
    if (s.kind !== 'linked' || !s.load || s.untracked) continue;
    for (const name of s.loaded_skills ?? []) {
      const link = path.join(paths.skills, name);
      if (s.loaded_links?.includes(link) && fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) addPersonal(name);
    }
  }
  const names = [...sources.keys()].sort();
  return { names, sources, version: computeBundleVersion(paths, names, baseVersion, sources) };
}

export function minePluginStamp(paths, state, env) {
  return JSON.stringify([
    ...PLUGIN_HOST_IDS.filter((h) => state?.harnesses?.[h]?.status === 'active' && !state.harnesses[h].resolver_only).map((h) => pluginInputs(paths, state, h, env).version),
    pathDigest(path.join(paths.mine, '.git', 'refs', 'heads', 'main')),
  ]);
}

// Edit-conflict parity for owned Grok & Muse installed plugin packages covering
// skills/, lib/, and config/ digests before an install/upgrade replaces them.
export function hostPluginEdits(paths, state, harnessIds, { takeUpstream = false, unfinished = false } = {}) {
  const edits = new Map();
  for (const h of harnessIds) {
    const spec = getHostSpec(h);
    if (!spec) continue;
    const rec = state?.harnesses?.[h];
    if (!rec || rec.status === 'failed' || rec.resolver_only || !rec.skill_digests) continue;
    const info = spec.readInstalled(paths);
    if (!info.readable || !info.entry || !info.installedPath || !isOwnedSource(info.sourcePath, paths, rec)) continue;
    const root = info.installedPath;
    if (!isFolder(root)) continue;
    for (const [name, built] of Object.entries(rec.skill_digests)) {
      const loaded = path.join(root, 'skills', name);
      if (state.toggling?.[name] || !isFolder(loaded) || !fs.existsSync(path.join(loaded, 'SKILL.md'))) continue;
      const now = skillFolderDigest(loaded);
      if (now === null || now === built) continue;
      const mine = path.join(paths.skills, name);
      const there = isFolder(mine) ? treeDigest(hashTree(mine)) : null;
      if (there === now) continue;
      if (unfinished && (onlyCopies(loaded, mine, path.join(paths.app, 'skills', name)) || (there !== null && there !== built))) continue;
      if (there !== null && there !== built) {
        const [a, b] = [hashTree(mine), hashTree(loaded)];
        const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]).sort();
        throw new GskillsError(
          'GSKILLS_PLUGIN_EDIT_CONFLICT',
          'You edited "' + name + '" both in ' + mine + ' and in ' + spec.label + '\'s plugin copy (' + loaded + '), and the two differ (' + differ.map((f) => path.join(mine, f) + ' and ' + path.join(loaded, f)).join('; ') + '). gskills cannot tell which edit to keep, so nothing was changed.',
          {
            fix: 'Keep one of them: copy it over the other (to keep ' + spec.label + '\'s copy: rm -rf ' + shellQuote(mine) + ' && cp -R ' + shellQuote(loaded) + ' ' + shellQuote(mine) + '), then run the same command again',
            context: { harness: h, skill: name, gskills_copy: mine, plugin_copy: loaded },
          },
        );
      }
      if (edits.has(name) && skillFolderDigest(edits.get(name)) !== now) {
        throw new GskillsError(
          'GSKILLS_PLUGIN_EDIT_CONFLICT',
          'You edited "' + name + '" differently in two installed plugin copies (' + edits.get(name) + ' and ' + loaded + '). gskills cannot tell which edit to keep, so nothing was changed.',
          {
            fix: 'Copy the version you want into ' + mine + ', then run the same command again.',
            context: { harness: h, skill: name, first_copy: edits.get(name), second_copy: loaded },
          },
        );
      }
      edits.set(name, loaded);
    }
    if (!takeUpstream) {
      for (const [sub, recordedDigest, srcDir] of [['lib', rec.lib_digest, paths.lib], ['config', rec.config_digest, paths.config]]) {
        if (!recordedDigest) continue;
        const loadedSub = path.join(root, sub);
        if (!isFolder(loadedSub)) continue;
        const nowSub = treeDigest(hashTree(loadedSub));
        if (nowSub === recordedDigest) continue;
        const oursSub = isFolder(srcDir) ? treeDigest(hashTree(srcDir)) : null;
        if (oursSub === nowSub || (unfinished && onlyCopies(loadedSub, srcDir, path.join(paths.app, sub)))) continue;
        const [a, b] = [isFolder(srcDir) ? hashTree(srcDir) : {}, hashTree(loadedSub)];
        const differ = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((f) => a[f] !== b[f]).sort();
        throw new GskillsError(
          'GSKILLS_PLUGIN_EDIT_CONFLICT',
          'You edited ' + sub + '/ inside ' + spec.label + '\'s installed plugin (' + loadedSub + ': ' + (differ.join(', ') || sub) + '), which differs from what gskills installed. Nothing was changed.',
          {
            fix: 'Copy your edits out of ' + loadedSub + ' (or pass --take-upstream to replace ' + spec.label + '\'s plugin copy with gskills\' files), then run the command again.',
            context: { harness: h, area: sub, plugin_copy: loadedSub, files: differ },
          },
        );
      }
    }
  }
  return edits;
}

function pluginError(spec, message, { side = 'none', cause = null, subcommand = null, version = null, expected = null, observed = null, paths, fix } = {}) {
  return new GskillsError('GSKILLS_PLUGIN_INSTALL_FAILED', message, {
    side,
    retries: 2,
    cause,
    fix: fix ?? 'Check ' + spec.label + ' (' + spec.binName + '), then run the installer again',
    context: {
      harness: spec.id,
      version,
      subcommand,
      roots: paths ? frozenRoots(paths) : undefined,
      expected,
      observed,
    },
  });
}

// Installs or updates one plugin host (Grok Build or Muse Code) using its
// per-host bundle (~/.gskills/plugins/<harness>/gsk), ownership check,
// stale-cache reinstall fallback, and post-install digest check. off says the
// user had it turned off before an install that stopped.
export function syncPluginHost(harness, paths, { names, sources, version, state = null, env = process.env, known = new Map(), off = false, log = () => {}, dryRun = false } = {}) {
  const spec = getHostSpec(harness);
  if (!spec) throw new Error('Unknown plugin host: ' + harness);
  const det = spec.detect(env);
  if (det.status === 'cold_launcher') {
    throw pluginError(spec, spec.label + ' launcher is installed but not initialized yet.', {
      side: 'none',
      paths,
      fix: 'Run "muse --version" once online, then re-run install.mjs --harness ' + harness,
    });
  }
  if (det.status !== 'ok') {
    throw new GskillsError('GSKILLS_HARNESS_NOT_FOUND', spec.label + ' (' + spec.binName + ') is not on PATH or did not answer --version.', {
      side: 'none',
      fix: 'Install ' + spec.label + ' and put ' + spec.binName + ' on PATH, then run the command again.',
      context: { harness },
    });
  }

  const priorRecord = state?.harnesses?.[harness] ?? null;
  const priorInfo = assertOwnership(spec, paths, priorRecord);
  const stageDir = stageDirFor(paths, harness, spec.plugin);
  if (dryRun) {
    return {
      record: {
        status: 'active',
        version: det.version,
        source_path: stageDir,
        bundle_version: version,
      },
      warnings: [],
    };
  }

  const keep = (root) => keepPluginEdits(paths, root, { recorded: recordedParts(priorRecord?.skill_digests, priorRecord ?? {}), known, log });
  const bundle = buildPluginBundle(paths, { harness, names, sources, version, plugin: spec.plugin, keepEdits: () => keep(stageDir), log });
  const val = spec.validateBundle(det.bin, bundle.dir, env);
  if (!val.ok) {
    throw pluginError(spec, spec.label + ' rejected the plugin bundle before installation: ' + val.error, {
      side: 'none',
      version: det.version,
      subcommand: 'validate',
      paths,
      observed: val.error,
    });
  }

  const wasDisabled = off || (priorInfo.entry ? priorInfo : priorRecord)?.enabled === false;
  const sameSource = Boolean(priorInfo.entry && priorInfo.sourcePath && realPathOrResolve(priorInfo.sourcePath) === realPathOrResolve(bundle.dir));

  let side = 'none';
  let needsReinstall = !priorInfo.entry || !sameSource;

  if (priorInfo.installedPath) keepBeforeReplaced(priorInfo.installedPath, keep);
  if (priorInfo.entry && sameSource) {
    const upd = spec.updateCmd(det.bin, env);
    const afterUpd = spec.readInstalled(paths);
    const digestAfterUpd = afterUpd.installedPath ? installedPackageDigest(afterUpd.installedPath) : null;
    if (upd.result.status !== 0 || digestAfterUpd !== bundle.packageDigest) {
      needsReinstall = true;
    }
  }

  if (needsReinstall) {
    if (priorInfo.entry) {
      const rm = spec.uninstallCmd(det.bin, env);
      if (rm.result.status !== 0) {
        throw pluginError(spec, spec.label + ' failed to remove the prior gsk plugin before reinstalling.', {
          side: 'none',
          version: det.version,
          subcommand: rm.subcommand,
          paths,
          cause: new Error((rm.result.stderr || rm.result.stdout).trim() || 'exit ' + rm.result.status),
        });
      }
      side = 'partial';
    }
    const inst = spec.installCmd(det.bin, bundle.dir, env);
    if (inst.result.status !== 0) {
      throw pluginError(spec, spec.label + ' failed to install the local gsk plugin.', {
        side,
        version: det.version,
        subcommand: inst.subcommand,
        paths,
        cause: new Error((inst.result.stderr || inst.result.stdout).trim() || 'exit ' + inst.result.status),
      });
    }
    side = 'partial';
  }
  const enabledNow = spec.readInstalled(paths).enabled;
  if ((wasDisabled && enabledNow !== false) || (!wasDisabled && !priorInfo.entry && enabledNow === false)) {
    const cmd = wasDisabled ? spec.disableCmd(det.bin, env) : spec.enableCmd(det.bin, env);
    if (cmd.result.status !== 0) {
      throw pluginError(spec, spec.label + ' could not restore the intended ' + (wasDisabled ? 'disabled' : 'enabled') + ' state.', {
        side: 'partial', version: det.version, subcommand: cmd.subcommand, paths,
        cause: new Error((cmd.result.stderr || cmd.result.stdout).trim() || 'exit ' + cmd.result.status),
      });
    }
  }

  const after = spec.readInstalled(paths);
  if (!after.readable || !after.entry || !after.installedPath) {
    throw pluginError(spec, spec.label + ' did not record the installed gsk plugin after installation.', {
      side: 'partial',
      version: det.version,
      paths,
      expected: bundle.packageDigest,
      observed: after.error ?? 'missing registry entry',
    });
  }
  const actualDigest = installedPackageDigest(after.installedPath);
  if (actualDigest !== bundle.packageDigest) {
    throw pluginError(spec, spec.label + '\'s installed gsk plugin digest does not match the bundle that was built.', {
      side: 'partial',
      version: det.version,
      paths,
      expected: bundle.packageDigest,
      observed: actualDigest,
    });
  }
  if (wasDisabled !== (after.enabled === false)) {
    throw pluginError(spec, spec.label + ' installed gsk, but it is disabled in host config.', {
      side: 'partial',
      version: det.version,
      paths,
      expected: 'enabled=' + !wasDisabled,
      observed: 'enabled=' + (after.enabled !== false),
    });
  }

  const warnings = [];
  if (harness === 'muse') {
    const cat = measureMuseCatalog(det.bin, env, 10_000);
    if (cat.ok && cat.warning) {
      warnings.push(cat.warning);
      log('Warning: ' + cat.warning.message);
    }
  }

  return {
    record: {
      status: 'active',
      version: det.version,
      source_path: bundle.dir,
      roots: frozenRoots(paths),
      root_env: harness === 'grok' ? { GROK_HOME: path.resolve(paths.grok) } : { XDG_CONFIG_HOME: path.resolve(paths.museConfig, '..'), XDG_DATA_HOME: path.resolve(paths.museData, '..') },
      installed_path: after.installedPath,
      bundle_version: bundle.version,
      package_digest: actualDigest,
      skill_digests: bundle.digests,
      lib_digest: bundle.libDigest,
      config_digest: bundle.configDigest,
      enabled: after.enabled !== false,
      refreshed_at: new Date().toISOString(),
      stale: false,
    },
    warnings,
  };
}

// Safely detaches an owned plugin host (used on --harness/--skip-harness
// narrowing and uninstall). Edits in its copy are kept in keepDir, or with
// keepEdits in kept-edits.
// Never touches foreign plugins; returns 'deferred' when the CLI is absent/cold/fails.
function removeStage(paths, harness, keep) {
  const stage = stageDirFor(paths, harness);
  if (keep) keepPluginEdits(paths, stage, keep);
  fs.rmSync(stage, { recursive: true, force: true });
  for (const d of [path.dirname(stage), paths.plugins]) {
    try { fs.rmdirSync(d); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
  }
}

export function detachPluginHost(harness, paths, { stateRecord = null, env = process.env, keepEdits = false, keepDir = null, known, log = () => {}, removeEmptyConfig = true } = {}) {
  const spec = getHostSpec(harness);
  const keep = (keepDir || keepEdits) && { recorded: recordedParts(stateRecord?.skill_digests, stateRecord ?? {}), known, log };
  if (!spec) return { status: 'not_installed' };
  const roots = stateRecord?.roots;
  if (roots && rootKeyForHost(harness).some((k) => roots[k] !== frozenRoots(paths)[k])) {
    env = { ...env, ...(harness === 'grok' ? { GROK_HOME: stateRecord.root_env?.GROK_HOME ?? roots.grok } : { XDG_CONFIG_HOME: stateRecord.root_env?.XDG_CONFIG_HOME ?? path.dirname(roots.museConfig), XDG_DATA_HOME: stateRecord.root_env?.XDG_DATA_HOME ?? path.dirname(roots.museData) }) };
    paths = gskillsPaths(env);
    if (rootKeyForHost(harness).some((k) => roots[k] !== frozenRoots(paths)[k])) {
      return { status: 'deferred', reason: 'recorded folders moved', leftoverPaths: spec.leftoverPaths(paths, stateRecord), fix: 'Restore the original host folders and run gskills uninstall --yes.' };
    }
    log('Using the recorded ' + spec.label + ' folders to remove the original plugin.');
  }
  const info = spec.readInstalled(paths);
  if (!info.readable) {
    return {
      status: 'deferred',
      reason: info.error,
      leftoverPaths: spec.leftoverPaths(paths, stateRecord),
      fix: 'Fix ' + info.error + ', then run gskills uninstall --yes',
    };
  }
  if (!info.entry) {
    removeStage(paths, harness, keep);
    return { status: 'not_installed' };
  }
  if (!isOwnedSource(info.sourcePath, paths, stateRecord, harness)) {
    return {
      status: 'foreign_skipped',
      reason: spec.label + ' has a "' + spec.plugin + '" plugin from another source (' + (info.sourcePath ?? info.kindType) + '); left untouched.',
    };
  }
  const det = spec.detect(env);
  if (det.status === 'cold_launcher') {
    return {
      status: 'deferred',
      reason: spec.label + ' launcher is not initialized yet',
      leftoverPaths: spec.leftoverPaths(paths, { ...stateRecord, installed_path: info.installedPath }),
      fix: 'Run "muse --version" once online, then gskills uninstall --yes',
    };
  }
  if (det.status !== 'ok') {
    return {
      status: 'deferred',
      reason: spec.binName + ' is not on PATH',
      leftoverPaths: spec.leftoverPaths(paths, { ...stateRecord, installed_path: info.installedPath }),
      fix: 'Put ' + spec.binName + ' on PATH, then gskills uninstall --yes',
    };
  }
  const before = installedPackageDigest(info.installedPath);
  if ((keepDir || keepEdits) && before && before !== stateRecord?.package_digest) {
    keepDir ??= keptEditsFolder(paths, 'installed-' + harness);
    if (!fs.existsSync(keepDir)) fs.mkdirSync(keepDir, { mode: 0o700 });
    if (!fs.lstatSync(keepDir).isDirectory()) throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'Cannot safely keep plugin edits in ' + keepDir + '.');
    const preserved = path.join(keepDir, 'installed-' + harness);
    fs.cpSync(info.installedPath, preserved, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
    if (installedPackageDigest(preserved) !== before) throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'Cannot verify the backup of ' + info.installedPath + '; plugin was not removed.');
    log('Kept edits from ' + spec.label + ' in ' + preserved + '.');
  }
  const rm = spec.uninstallCmd(det.bin, env);
  if (rm.result.status !== 0) {
    return {
      status: 'deferred',
      reason: (rm.result.stderr || rm.result.stdout).trim() || rm.subcommand + ' exited ' + rm.result.status,
      leftoverPaths: spec.leftoverPaths(paths, { ...stateRecord, installed_path: info.installedPath }),
      fix: 'Run "' + spec.binName + ' ' + rm.subcommand + '", then gskills uninstall --yes',
    };
  }
  try { spec.postUninstall?.(paths, { removeIfEmpty: removeEmptyConfig }); } catch {}
  removeStage(paths, harness, keep);
  return { status: 'removed', installedPath: info.installedPath };
}

function rootKeyForHost(harness) {
  return harness === 'grok' ? ['gskills', 'grok'] : ['gskills', 'museConfig', 'museData'];
}

// Day-2 freshness helper: rebuilds and refreshes every active Grok / Muse plugin
// host whenever installed skills change (mine save/add/drop/restore/undo/merge/link/
// keep-local/forget/sync, follow). Takes install.lock (unless lock:false
// when caller already holds it), re-reads fresh state inside the lock, preserves
// user edits in host plugin copies via hostPluginEdits, and skips no-op refreshes.
export function refreshPluginHosts(paths, state, env = process.env, log = () => {}, { lock = true, whenUnfinished = false, skipHosts = [] } = {}) {
  const results = {};
  const probeState = readJson(paths.state, state);
  if (!probeState?.harnesses) return results;
  if (!PLUGIN_HOST_IDS.some((h) => probeState.harnesses[h] && probeState.harnesses[h].status !== 'failed' && !probeState.harnesses[h].resolver_only)) {
    return results;
  }

  let release = null;
  if (lock) {
    const lk = tryNonBlockingLockDetailed(paths, env, { whenUnfinished });
    if (!lk.ok) {
      if (lk.reason === 'unfinished') log('Note: Grok/Muse plugin refresh was skipped (' + lk.error.code + ': ' + lk.error.message + ') Fix: ' + lk.error.fix);
      else log('Note: another gskills command is running, so Grok/Muse plugin refresh was skipped; run install.mjs or gskills doctor later.');
      return results;
    }
    release = lk.release;
  }

  try {
    const liveState = readJson(paths.state, null);
    if (!liveState?.harnesses) return results;
    const activeHosts = PLUGIN_HOST_IDS.filter((h) => !skipHosts.includes(h) && liveState.harnesses[h] && liveState.harnesses[h].status !== 'failed' && !liveState.harnesses[h].resolver_only);
    if (!activeHosts.length) return results;

    let stateDirty = false;

    for (const h of activeHosts) {
      const prior = liveState.harnesses[h];
      const spec = HOST_SPECS[h];
      let inputs;
      try { inputs = pluginInputs(paths, liveState, h, env); }
      catch (e) {
        liveState.harnesses[h] = { ...prior, stale: true, stale_reason: e.message };
        stateDirty = true;
        results[h] = { status: 'stale', error: e.message };
        log('Note: ' + e.message);
        continue;
      }
      const { version } = inputs;

      // Skip no-op refresh when bundle version and live installed package already match.
      if (prior?.bundle_version === version && prior?.package_digest && !prior?.stale) {
        const live = spec.readInstalled(paths);
        if (live.readable && live.entry && live.installedPath && installedPackageDigest(live.installedPath) === prior.package_digest) {
          results[h] = { status: 'unchanged', version };
          continue;
        }
      }

      // Preserve user edits made inside the host's installed plugin copy (never silently overwrite).
      try {
        const edits = hostPluginEdits(paths, liveState, [h]);
        const baseline = liveState.harnesses?.[h];
        const current = assertOwnership(spec, paths, prior);
        if (edits.size > 0 || (current.entry && baseline?.package_digest && installedPackageDigest(current.installedPath) !== baseline.package_digest)) {
          const editedNames = [...edits.keys()].join(', ');
          const msg = spec.label + ' plugin copy has local edits (' + editedNames + '); skipped automatic refresh to preserve them. Run install.mjs to reconcile.';
          liveState.harnesses[h] = { ...prior, stale: true, stale_reason: msg };
          stateDirty = true;
          results[h] = { status: 'stale', code: 'GSKILLS_PLUGIN_EDIT_CONFLICT', error: msg };
          log('Note: ' + msg);
          continue;
        }
      } catch (e) {
        liveState.harnesses[h] = { ...prior, stale: true, stale_reason: e.message };
        stateDirty = true;
        results[h] = { status: 'stale', code: e.code ?? 'error', error: e.message };
        log('Note: ' + e.message);
        continue;
      }

      try {
        const { record, warnings } = syncPluginHost(h, paths, { ...inputs, state: liveState, env, log });
        liveState.harnesses[h] = record;
        stateDirty = true;
        results[h] = { status: 'refreshed', version: record.bundle_version, warnings };
      } catch (e) {
        liveState.harnesses[h] = {
          ...prior,
          stale: true,
          stale_reason: e.message,
        };
        stateDirty = true;
        results[h] = { status: 'stale', code: e.code ?? 'error', error: e.message };
        log('Note: could not refresh ' + spec.label + ' plugin (' + (e.code ?? 'error') + '): ' + e.message + ' Run install.mjs again once ' + spec.binName + ' is available.');
      }
    }
    if (stateDirty) writeJson(paths.state, liveState, 0o600);
    return results;
  } finally {
    release?.();
  }
}

// Fast file-backed status for gskills status [--json] (zero subprocesses, zero cold Muse downloads).
export function statusPluginHost(harness, paths, stateRecord, env = process.env) {
  const spec = getHostSpec(harness);
  if (!spec) return null;
  if (stateRecord?.resolver_only) {
    return {
      status: 'resolver_only',
      mode: 'resolver-only',
      resolver_only: true,
      version: stateRecord.version ?? null,
      bundle_version: null,
      plugin_path: null,
      enabled: false,
      stale: false,
      stale_reason: null,
      effective_level: 0,
      effective_level_note: 'resolver-only hooks (plugin detached)',
      claude_hooks_inherited: false,
    };
  }
  const inherited = harness === 'grok' ? claudeHooksInherited(paths, env) : false;
  if (stateRecord?.status === 'failed') {
    return {
      status: 'failed',
      version: stateRecord.version ?? null,
      code: stateRecord.code ?? null,
      error: stateRecord.message ?? null,
      fix: stateRecord.fix ?? null,
      effective_level: 0,
      effective_level_note: inherited ? 'inherits claude-code hooks (unverified)' : 'no native hooks',
      claude_hooks_inherited: inherited,
      stale: false,
    };
  }
  const info = spec.readInstalled(paths);
  let status = 'active';
  let stale = Boolean(stateRecord?.stale);
  let pluginPath = info.installedPath ?? stateRecord?.installed_path ?? null;
  if (!info.readable) {
    status = 'unreadable';
  } else if (!info.entry) {
    status = 'missing';
  } else if (!isOwnedSource(info.sourcePath, paths, stateRecord)) {
    status = 'foreign_conflict';
  } else if (info.enabled === false) {
    status = 'disabled';
  } else if (stateRecord?.bundle_version && info.version && info.version !== stateRecord.bundle_version) {
    status = 'stale';
    stale = true;
  } else if (stale) {
    status = 'stale';
  }
  return {
    status,
    version: stateRecord?.version ?? null,
    bundle_version: stateRecord?.bundle_version ?? info.version ?? null,
    plugin_path: pluginPath,
    enabled: info.entry ? info.enabled !== false : false,
    stale,
    stale_reason: stateRecord?.stale_reason ?? null,
    effective_level: 0,
    effective_level_note: inherited ? 'inherits claude-code hooks (unverified)' : 'no native hooks',
    claude_hooks_inherited: inherited,
  };
}

export function doctorPluginHost(harness, paths, state, env = process.env) {
  const spec = getHostSpec(harness);
  if (!spec) return null;
  if (state.harnesses?.[harness]?.resolver_only) {
    return {
      harness,
      status: 'ok',
      mode: 'resolver-only',
      resolver_only: true,
      cli_version: state.harnesses[harness].version ?? null,
      tested_range: spec.testedRange,
      message: spec.label + ' is in resolver-only mode (gsk plugin detached).',
      warnings: [],
    };
  }
  if (state.harnesses?.[harness]?.status === 'failed') {
    const rec = state.harnesses[harness];
    return {
      harness,
      status: 'failed',
      code: rec.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED',
      cli_version: rec.version ?? null,
      tested_range: spec.testedRange,
      message: spec.label + ' failed during the last install (' + (rec.message ?? 'unknown error') + ').',
      fix: rec.fix ?? 'Run install.mjs again from your gskills checkout.',
      warnings: [],
    };
  }
  const rec = state.harnesses?.[harness] ?? null;
  const drift = !rec?.package_digest
    ? 'this install recorded no package digest for it'
    : rec.stale
      ? 'its last automatic refresh did not finish (' + (rec.stale_reason ?? 'unknown reason') + ')'
      : bundleDrift(paths, state, harness, rec, env);
  if (drift) {
    return {
      harness,
      status: 'mismatch',
      code: 'GSKILLS_DOCTOR_MISMATCH',
      cli_version: rec?.version ?? null,
      tested_range: spec.testedRange,
      message: spec.label + '\'s gsk plugin is not the bundle the installed skills need: ' + drift + '.',
      fix: 'Run install.mjs again from your gskills checkout to rebuild the ' + spec.label + ' plugin.',
      warnings: [],
    };
  }
  return spec.doctorInspect(paths, state, env);
}

function bundleDrift(paths, state, harness, rec, env) {
  if (!/^.+-[0-9a-f]{12}$/.test(rec.bundle_version ?? '')) return 'missing or invalid bundle version';
  try {
    const info = assertOwnership(getHostSpec(harness), paths, rec);
    if (!info.entry || !info.installedPath) return 'missing plugin registration';
    const { version } = pluginInputs(paths, state, harness, env);
    return version === rec.bundle_version ? null : 'the installed skills changed after the plugin was built (' + rec.bundle_version + ', now ' + version + ')';
  } catch (e) {
    return e.message;
  }
}
