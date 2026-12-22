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
  buildPluginBundle,
  computeBundleVersion,
  installedPackageDigest,
  isInsideRoot,
  PLUGIN,
  realPathOrResolve,
  skillFolderDigest,
  stageDirFor,
} from './plugin-bundle.mjs';
import { safePathDigest, updateJournalIfComplete, writeJournal } from './journal.mjs';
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
export function hostPluginEdits(paths, state, harnessIds, { takeUpstream = false } = {}) {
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
      if (!isFolder(loaded)) continue;
      const now = skillFolderDigest(loaded);
      if (now === null || now === built) continue;
      const mine = path.join(paths.skills, name);
      const there = isFolder(mine) ? treeDigest(hashTree(mine)) : null;
      if (there === now) continue;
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
        if (oursSub === nowSub) continue;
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
    fix: fix ?? 'Check ' + spec.label + ' (' + spec.binName + '), then run install.mjs --resume',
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

function priorPackageSnapshot(paths, journal, harness, installedPath, priorRecord) {
  let source = installedPath;
  let digest = installedPackageDigest(source);
  if (!digest) {
    if (source && fs.lstatSync(source, { throwIfNoEntry: false })) {
      throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'Cannot safely back up the installed plugin at ' + source + '; the plugin was not changed.');
    }
    source = stageDirFor(paths, harness);
    digest = priorRecord?.package_digest;
    if (!digest || installedPackageDigest(source) !== digest) return { prior_backup: null, prior_package_digest: null };
  }
  const backup = path.join(paths.journalDir, journal.data.id, 'plugin-' + harness);
  fs.rmSync(backup, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
  fs.cpSync(source, backup, { recursive: true, verbatimSymlinks: true });
  if (installedPackageDigest(backup) !== digest) {
    throw new GskillsError('GSKILLS_PLUGIN_EDIT_CONFLICT', 'Cannot verify the backup of ' + source + '; the plugin was not changed.');
  }
  return { prior_backup: backup, prior_package_digest: digest };
}

// Installs or updates one plugin host (Grok Build or Muse Code) using its
// per-host bundle (~/.gskills/plugins/<harness>/gsk), pre-write delta journal,
// ownership check, stale-cache reinstall fallback, and post-install digest check.
export function syncPluginHost(harness, paths, { names, sources, version, state = null, env = process.env, journal = null, log = () => {}, dryRun = false } = {}) {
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

  // Record the FIRST before-image once per journal (just like journal.touch),
  // so --resume after a partial failure never overwrites the rollback snapshot.
  if (journal && !journal.dryRun) {
    journal.data.plugin_hosts ??= {};
    if (!journal.data.plugin_hosts[harness]) {
      journal.data.plugin_hosts[harness] = {
        harness,
        existed_before: Boolean(priorInfo.entry),
        enabled_before: priorInfo.entry ? priorInfo.enabled !== false : null,
        created_config_file: harness === 'grok' ? !fs.lstatSync(paths.grokConfig, { throwIfNoEntry: false }) : false,
        ...(priorInfo.entry ? priorPackageSnapshot(paths, journal, harness, priorInfo.installedPath, priorRecord) : { prior_backup: null, prior_package_digest: null }),
        prior_source_path: priorInfo.sourcePath ?? stageDir,
        prior_installed_path: priorInfo.installedPath,
        roots: frozenRoots(paths),
      };
      journal.save();
    }
  }

  const bundle = buildPluginBundle(paths, { harness, names, sources, version, plugin: spec.plugin });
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

  const journalEntry = journal?.data?.plugin_hosts?.[harness];
  const wasDisabled = Boolean(priorInfo.enabled === false || journalEntry?.enabled_before === false);
  const sameSource = Boolean(priorInfo.entry && priorInfo.sourcePath && realPathOrResolve(priorInfo.sourcePath) === realPathOrResolve(bundle.dir));

  let side = 'none';
  let needsReinstall = !priorInfo.entry || !sameSource;

  if (priorInfo.entry && sameSource) {
    journal?.keep?.(priorInfo.installedPath);
    const upd = spec.updateCmd(det.bin, env);
    const afterUpd = spec.readInstalled(paths);
    const digestAfterUpd = afterUpd.installedPath ? installedPackageDigest(afterUpd.installedPath) : null;
    if (upd.result.status !== 0 || digestAfterUpd !== bundle.packageDigest) {
      needsReinstall = true;
    }
  }

  if (needsReinstall) {
    if (priorInfo.entry) {
      journal?.keep?.(priorInfo.installedPath);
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

  if (journal && !journal.dryRun && journal.data.plugin_hosts?.[harness]) {
    journal.data.plugin_hosts[harness].after_installed_path = after.installedPath;
    journal.data.plugin_hosts[harness].after_package_digest = actualDigest;
    journal.save();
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
// narrowing and uninstall). When journal is provided, captures the before-image
// once so gskills rollback restores the detached plugin cleanly.
// Never touches foreign plugins; returns 'deferred' when the CLI is absent/cold/fails.
function removeStage(paths, harness) {
  const stage = stageDirFor(paths, harness);
  fs.rmSync(stage, { recursive: true, force: true });
  for (const d of [path.dirname(stage), paths.plugins]) {
    try { fs.rmdirSync(d); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e; }
  }
}

export function detachPluginHost(harness, paths, { stateRecord = null, env = process.env, journal = null, keepDir = null, log = () => {}, removeEmptyConfig = true } = {}) {
  const spec = getHostSpec(harness);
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
  const stageDir = stageDirFor(paths, harness, spec.plugin);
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
    removeStage(paths, harness);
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
  if (journal && !journal.dryRun) {
    journal.data.plugin_hosts ??= {};
    if (!journal.data.plugin_hosts[harness]) {
      journal.data.plugin_hosts[harness] = {
        harness,
        existed_before: true,
        enabled_before: info.enabled !== false,
        ...priorPackageSnapshot(paths, journal, harness, info.installedPath, stateRecord),
        prior_source_path: info.sourcePath ?? stageDir,
        prior_installed_path: info.installedPath,
        after_package_digest: null,
        detached: true,
        roots: frozenRoots(paths),
      };
      journal.save();
    }
  }
  const before = installedPackageDigest(info.installedPath);
  if ((keepDir || journal) && before && before !== stateRecord?.package_digest) {
    keepDir ??= fs.mkdtempSync(path.join(paths.home, 'gskills-kept-'));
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
  removeStage(paths, harness);
  return { status: 'removed', installedPath: info.installedPath };
}

function rootKeyForHost(harness) {
  return harness === 'grok' ? ['gskills', 'grok'] : ['gskills', 'museConfig', 'museData'];
}

function isAlreadyRolledBack(tx, info) {
  if (!tx.existed_before) return !info.entry;
  if (!info.entry || !info.installedPath) return false;
  const liveDigest = installedPackageDigest(info.installedPath);
  const digestMatch = Boolean(tx.prior_package_digest && liveDigest === tx.prior_package_digest);
  const enabledMatch = tx.enabled_before === null || (info.enabled !== false) === (tx.enabled_before !== false);
  return digestMatch && enabledMatch;
}

// Validates all journaled plugin hosts BEFORE rollback performs any mutation
// (including mine history or OpenClaw unregister): checks frozen roots, host
// CLI availability, registry readability, ownership, live digest, and backups.
export function preflightRollbackPluginHosts(paths, journalData, { force = false, dryRun = false, env = process.env } = {}) {
  const entries = Object.values(journalData?.plugin_hosts ?? {});
  if (!entries.length) return [];
  const curRoots = frozenRoots(paths);
  const actions = [];
  for (const tx of entries) {
    const spec = getHostSpec(tx.harness);
    if (!spec) continue;
    stageDirFor(paths, tx.harness);
    if (tx.roots) {
      const moved = rootKeyForHost(tx.harness).filter((k) => tx.roots[k] && curRoots[k] && tx.roots[k] !== curRoots[k]);
      if (moved.length) {
        throw new GskillsError(
          'GSKILLS_ROLLBACK_BLOCKED',
          'Rollback for ' + spec.label + ' refused because host roots changed since install (' + moved.map((k) => k + '=' + curRoots[k] + ' vs recorded ' + tx.roots[k]).join(', ') + '). Nothing was restored.',
          { fix: 'Restore the original HOME / GSKILLS_HOME / GROK_HOME / XDG_* environment variables and run rollback again.' },
        );
      }
    }
    const info = spec.readInstalled(paths);
    if (!info.readable && !force) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'Cannot read ' + spec.label + '\'s plugin records (' + info.error + '), so rollback changed nothing.', {
        fix: 'Fix ' + info.error + ', then run rollback again.',
      });
    }
    if (info.entry && !isOwnedSource(info.sourcePath, paths, { source_path: tx.prior_source_path }, tx.harness)) {
      if (!force) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + '\'s "' + spec.plugin + '" plugin now comes from another source (' + (info.sourcePath ?? info.kindType) + '), so rollback will not touch it.', {
          fix: 'Remove or rename the foreign plugin manually, or run rollback with --force.',
        });
      }
      continue;
    }
    const alreadyDone = isAlreadyRolledBack(tx, info);
    const before = info.installedPath && fs.existsSync(info.installedPath) ? safePathDigest(info.installedPath) : null;
    const liveDigest = info.entry && info.installedPath ? installedPackageDigest(info.installedPath) : null;
    const needsDisableOnly = Boolean(
      !alreadyDone
      && tx.existed_before
      && tx.enabled_before === false
      && info.entry
      && info.enabled !== false
      && tx.prior_package_digest
      && liveDigest === tx.prior_package_digest,
    );
    if (!force && !alreadyDone && !needsDisableOnly && tx.after_package_digest && info.entry && info.installedPath) {
      if (liveDigest !== tx.after_package_digest) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + '\'s installed plugin (' + info.installedPath + ') changed after gskills last wrote it, so rolling it back would lose those changes. Nothing was restored.', {
          fix: 'Run the rollback again with --force to restore it anyway.',
        });
      }
    }
    if (tx.existed_before && !alreadyDone && !needsDisableOnly && (!tx.prior_backup || !tx.prior_package_digest || installedPackageDigest(tx.prior_backup) !== tx.prior_package_digest)) {
      throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The prior ' + spec.label + ' plugin backup (' + (tx.prior_backup ?? 'missing') + ') is missing, so nothing was restored.', {
        fix: 'Restore ' + spec.label + ' manually or run install.mjs again.',
      });
    }
    let det = null;
    if (!dryRun && !alreadyDone) {
      det = spec.detect(env);
      if (det.status !== 'ok') {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + ' (' + spec.binName + ') is not available to roll back plugin gsk. Nothing was restored.', {
          fix: det.status === 'cold_launcher'
            ? 'Run "muse --version" once online, then run rollback again.'
            : 'Put ' + spec.binName + ' on PATH, then run rollback again.',
        });
      }
    }
    actions.push({ spec, tx, info, det, before, alreadyDone, needsDisableOnly });
  }
  return actions;
}

// Non-destructive delta rollback for plugin hosts. Never overwrites whole host
// plugin directories so concurrently installed unrelated plugins survive intact.
export function rollbackPluginHosts(paths, journalData, { force = false, dryRun = false, env = process.env, log = () => {}, preflight = null, beforeChange = () => {} } = {}) {
  const actions = preflight ?? preflightRollbackPluginHosts(paths, journalData, { force, dryRun, env });
  if (!actions.length) return [];

  const rolled = [];
  for (const { spec, tx, info, det, alreadyDone, needsDisableOnly } of actions) {
    if (dryRun) {
      log(tx.existed_before
        ? '  would restore ' + spec.label + ' plugin gsk from ' + tx.prior_backup + ' (keeping other plugins untouched)'
        : '  would uninstall ' + spec.label + ' plugin gsk (keeping other plugins untouched)');
      continue;
    }
    if (alreadyDone) {
      rolled.push(tx.harness);
      continue;
    }
    if (needsDisableOnly) {
      const dis = spec.disableCmd(det.bin, env);
      const afterDis = spec.readInstalled(paths);
      if (dis.result.status !== 0 || afterDis.enabled !== false) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + ' restored plugin gsk during rollback but failed to restore its disabled state: ' + ((dis.result.stderr || dis.result.stdout).trim() || 'still enabled'), {
          fix: 'Run "' + spec.binName + ' ' + dis.subcommand + '", then run rollback again.',
        });
      }
      rolled.push(tx.harness);
      continue;
    }
    if (info.entry) {
      beforeChange(info.installedPath);
      const rm = spec.uninstallCmd(det.bin, env);
      if (rm.result.status !== 0) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + ' could not uninstall plugin gsk during rollback: ' + (rm.result.stderr || rm.result.stdout).trim(), {
          fix: 'Run "' + spec.binName + ' ' + rm.subcommand + '", then run rollback again.',
        });
      }
    }
    const stageTarget = stageDirFor(paths, tx.harness, spec.plugin);
    if (journalData?.plugin_hosts?.[tx.harness]) {
      journalData.plugin_hosts[tx.harness].rollback_stage_path = stageTarget;
      writeJournal(paths, journalData);
    }
    if (tx.existed_before) {
      fs.rmSync(stageTarget, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(stageTarget), { recursive: true });
      fs.cpSync(tx.prior_backup, stageTarget, { recursive: true, verbatimSymlinks: true });
      const inst = spec.installCmd(det.bin, stageTarget, env);
      if (inst.result.status !== 0 || installedPackageDigest(spec.readInstalled(paths).installedPath) !== tx.prior_package_digest) {
        throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + ' could not reinstall the prior gsk plugin during rollback: ' + (inst.result.stderr || inst.result.stdout).trim(), {
          side: 'partial',
          fix: 'Run install.mjs again to repair ' + spec.label + '.',
        });
      }
      if (tx.enabled_before === false) {
        const dis = spec.disableCmd(det.bin, env);
        const afterDis = spec.readInstalled(paths);
        if (dis.result.status !== 0 || afterDis.enabled !== false) {
          throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', spec.label + ' restored plugin gsk during rollback but failed to restore its disabled state: ' + ((dis.result.stderr || dis.result.stdout).trim() || 'still enabled'), {
            side: 'partial',
            fix: 'Run "' + spec.binName + ' ' + dis.subcommand + '", then run rollback again.',
          });
        }
      }
    } else {
      try { spec.postUninstall?.(paths, { removeIfEmpty: Boolean(tx.created_config_file) }); } catch {}
      removeStage(paths, tx.harness);
    }
    rolled.push(tx.harness);
  }
  return rolled;
}

function writeStatePreservingJournalDigest(paths, nextState, refreshed) {
  const prevDigest = fs.existsSync(paths.state) ? pathDigest(paths.state) : null;
  writeJson(paths.state, nextState, 0o600);
  if (!prevDigest) return;
  try {
    updateJournalIfComplete(paths, (j) => {
      if (!Array.isArray(j.touched)) return false;
      const t = j.touched.find((x) => x.path === paths.state);
      if (t && t.after === prevDigest) t.after = pathDigest(paths.state);
      for (const [h, before] of refreshed) {
        const stage = stageDirFor(paths, h);
        const bundle = j.touched.find((x) => x.path === stage);
        if (bundle && bundle.after === before.stage) bundle.after = pathDigest(stage);
        const tx = j.plugin_hosts?.[h];
        if (tx && tx.after_package_digest === before.live) {
          tx.after_package_digest = nextState.harnesses[h].package_digest;
          tx.after_installed_path = nextState.harnesses[h].installed_path;
        }
      }
      return true;
    });
  } catch {}
}

// Day-2 freshness helper: rebuilds and refreshes every active Grok / Muse plugin
// host whenever installed skills change (mine save/add/drop/restore/undo/merge/link/
// keep-local/forget/sync, follow, rollback). Takes install.lock (unless lock:false
// when caller already holds it), re-reads fresh state inside the lock, preserves
// user edits in host plugin copies via hostPluginEdits, skips no-op refreshes, and
// advances a matching completed journal's state.json digest so rollback still works.
export function refreshPluginHosts(paths, state, env = process.env, log = () => {}, { lock = true, lockPolicy = 'auto_save', editBaselineState = null, skipHosts = [] } = {}) {
  const results = {};
  const probeState = readJson(paths.state, state);
  if (!probeState?.harnesses) return results;
  if (!PLUGIN_HOST_IDS.some((h) => probeState.harnesses[h] && probeState.harnesses[h].status !== 'failed' && !probeState.harnesses[h].resolver_only)) {
    return results;
  }

  let release = null;
  if (lock) {
    const lk = tryNonBlockingLockDetailed(paths, env, { policy: lockPolicy });
    if (!lk.ok) {
      if (lk.reason === 'journal') log('Note: Grok/Muse plugin refresh was skipped (' + (lk.error?.code ?? 'GSKILLS_PARTIAL_INSTALL') + ': ' + (lk.error?.message ?? lk.state) + ')' + (lk.error?.fix ? ' Fix: ' + lk.error.fix : ''));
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
    const refreshed = new Map();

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
      // When refreshing right after a mine rollback, compare against pre-rollback state (what gskills last wrote to the host).
      try {
        const edits = hostPluginEdits(paths, editBaselineState ?? liveState, [h]);
        const baseline = (editBaselineState ?? liveState).harnesses?.[h];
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
        const before = { stage: pathDigest(stageDirFor(paths, h)), live: prior.package_digest };
        const { record, warnings } = syncPluginHost(h, paths, { ...inputs, state: liveState, env, journal: null, log });
        refreshed.set(h, before);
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
    if (stateDirty) writeStatePreservingJournalDigest(paths, liveState, refreshed);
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
