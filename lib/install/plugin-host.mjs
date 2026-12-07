import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { GROK_SPEC, claudeHooksInherited } from './grok.mjs';
import { MUSE_SPEC, measureMuseCatalog } from './muse.mjs';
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
import { hashTree, pathDigest, readJson, shellQuote, treeDigest, writeJson } from './util.mjs';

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

// Edit-conflict parity for owned Grok & Muse installed plugin packages covering
// skills/, lib/, and config/ digests before an install/upgrade replaces them.
export function hostPluginEdits(paths, state, harnessIds, { takeUpstream = false } = {}) {
  const edits = new Map();
  for (const h of harnessIds) {
    const spec = getHostSpec(h);
    if (!spec) continue;
    const rec = state?.harnesses?.[h];
    if (!rec || rec.status === 'failed' || !rec.skill_digests) continue;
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

// Installs or updates one plugin host (Grok Build or Muse Code) using its
// per-host bundle (~/.gskills/plugins/<harness>/gsk), pre-write delta journal,
// ownership check, stale-cache reinstall fallback, and post-install digest check.
export function syncPluginHost(harness, paths, { names, version, state = null, env = process.env, journal = null, log = () => {}, dryRun = false } = {}) {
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
      let priorBackup = null;
      const backupSource = priorInfo.entry
        ? (fs.existsSync(stageDir) ? stageDir : (priorInfo.installedPath && fs.existsSync(priorInfo.installedPath) ? priorInfo.installedPath : null))
        : null;
      if (backupSource) {
        priorBackup = path.join(paths.journalDir, journal.data.id, 'plugin-' + harness);
        fs.rmSync(priorBackup, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(priorBackup), { recursive: true, mode: 0o700 });
        fs.cpSync(backupSource, priorBackup, { recursive: true, dereference: true });
      }
      journal.data.plugin_hosts[harness] = {
        harness,
        existed_before: Boolean(priorInfo.entry),
        enabled_before: priorInfo.entry ? priorInfo.enabled !== false : null,
        prior_backup: priorBackup,
        prior_source_path: priorInfo.sourcePath ?? stageDir,
        prior_installed_path: priorInfo.installedPath,
        prior_package_digest: priorInfo.installedPath ? installedPackageDigest(priorInfo.installedPath) : null,
        roots: frozenRoots(paths),
      };
      journal.save();
    }
  }

  const bundle = buildPluginBundle(paths, { harness, names, version, plugin: spec.plugin });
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
  const wasDisabled = Boolean((priorInfo.entry && priorInfo.enabled === false) || (!priorInfo.entry && journalEntry?.existed_before && journalEntry?.enabled_before === false));
  const sameSource = Boolean(priorInfo.entry && priorInfo.sourcePath && realPathOrResolve(priorInfo.sourcePath) === realPathOrResolve(bundle.dir));

  let side = 'none';
  let needsReinstall = !priorInfo.entry || !sameSource;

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
    if (wasDisabled) {
      const dis = spec.disableCmd(det.bin, env);
      if (dis.result.status !== 0) {
        throw pluginError(spec, spec.label + ' reinstalled gsk but could not preserve its disabled state.', {
          side: 'partial',
          version: det.version,
          subcommand: dis.subcommand,
          paths,
          cause: new Error((dis.result.stderr || dis.result.stdout).trim() || 'exit ' + dis.result.status),
        });
      }
    } else if (!priorInfo.entry) {
      const checkAfter = spec.readInstalled(paths);
      if (checkAfter.entry && checkAfter.enabled === false) {
        const en = spec.enableCmd(det.bin, env);
        if (en.result.status !== 0) {
          throw pluginError(spec, spec.label + ' installed gsk but could not enable it.', {
            side: 'partial',
            version: det.version,
            subcommand: en.subcommand,
            paths,
            cause: new Error((en.result.stderr || en.result.stdout).trim() || 'exit ' + en.result.status),
          });
        }
      }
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
  if (!wasDisabled && after.enabled === false) {
    throw pluginError(spec, spec.label + ' installed gsk, but it is disabled in host config.', {
      side: 'partial',
      version: det.version,
      paths,
      expected: 'enabled=true',
      observed: 'enabled=false',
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
export function detachPluginHost(harness, paths, { stateRecord = null, env = process.env, journal = null } = {}) {
  const spec = getHostSpec(harness);
  if (!spec) return { status: 'not_installed' };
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
    fs.rmSync(path.join(paths.plugins, harness), { recursive: true, force: true });
    try { fs.rmdirSync(paths.plugins); } catch {}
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
      const stageDir = stageDirFor(paths, harness, spec.plugin);
      const backupSource = fs.existsSync(stageDir)
        ? stageDir
        : (info.installedPath && fs.existsSync(info.installedPath) ? info.installedPath : null);
      let priorBackup = null;
      if (backupSource) {
        priorBackup = path.join(paths.journalDir, journal.data.id, 'plugin-' + harness);
        fs.rmSync(priorBackup, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(priorBackup), { recursive: true, mode: 0o700 });
        fs.cpSync(backupSource, priorBackup, { recursive: true, dereference: true });
      }
      journal.data.plugin_hosts[harness] = {
        harness,
        existed_before: true,
        enabled_before: info.enabled !== false,
        prior_backup: priorBackup,
        prior_source_path: info.sourcePath ?? stageDir,
        prior_installed_path: info.installedPath,
        prior_package_digest: info.installedPath ? installedPackageDigest(info.installedPath) : null,
        after_package_digest: null,
        detached: true,
        roots: frozenRoots(paths),
      };
      journal.save();
    }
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
  fs.rmSync(path.join(paths.plugins, harness), { recursive: true, force: true });
  try { fs.rmdirSync(paths.plugins); } catch {}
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
    if (tx.existed_before && !alreadyDone && !needsDisableOnly && (!tx.prior_backup || !fs.existsSync(tx.prior_backup))) {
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
    actions.push({ spec, tx, info, det, alreadyDone, needsDisableOnly });
  }
  return actions;
}

// Non-destructive delta rollback for plugin hosts. Never overwrites whole host
// plugin directories so concurrently installed unrelated plugins survive intact.
export function rollbackPluginHosts(paths, journalData, { force = false, dryRun = false, env = process.env, log = () => {}, preflight = null } = {}) {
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
      writeJson(paths.journal, journalData, 0o600);
    }
    if (tx.existed_before) {
      fs.rmSync(stageTarget, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(stageTarget), { recursive: true });
      fs.cpSync(tx.prior_backup, stageTarget, { recursive: true, dereference: true });
      const inst = spec.installCmd(det.bin, stageTarget, env);
      if (inst.result.status !== 0) {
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
      fs.rmSync(path.join(paths.plugins, tx.harness), { recursive: true, force: true });
      try { fs.rmdirSync(paths.plugins); } catch {}
    }
    rolled.push(tx.harness);
  }
  return rolled;
}

// Non-blocking lock matching main.mjs:takeLock's exact file & PID format.
function tryNonBlockingLock(paths) {
  const file = path.join(paths.gskills, 'install.lock');
  try { fs.mkdirSync(paths.gskills, { recursive: true }); } catch {}
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(file, String(process.pid) + '\n', { flag: 'wx' });
      return () => { try { fs.rmSync(file, { force: true }); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
    }
    let seen = null;
    try { seen = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') continue;
      return null;
    }
    const pid = Number(seen.trim());
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); alive = true; } catch (ke) { alive = ke.code === 'EPERM'; }
    }
    if (alive) return null;
    try {
      if (fs.readFileSync(file, 'utf8') === seen) fs.rmSync(file, { force: true });
    } catch {
      return null;
    }
  }
  return null;
}

function writeStatePreservingJournalDigest(paths, nextState) {
  const prevDigest = fs.existsSync(paths.state) ? pathDigest(paths.state) : null;
  writeJson(paths.state, nextState, 0o600);
  if (!prevDigest || !fs.existsSync(paths.journal)) return;
  try {
    const j = readJson(paths.journal, null);
    if (!j || j.status !== 'complete' || !Array.isArray(j.touched)) return;
    const t = j.touched.find((x) => x.path === paths.state);
    if (t && t.after === prevDigest) {
      t.after = pathDigest(paths.state);
      writeJson(paths.journal, j, 0o600);
    }
  } catch {}
}

// Day-2 freshness helper: rebuilds and refreshes every active Grok / Muse plugin
// host whenever installed skills change (mine save/add/drop/restore/undo/merge/link/
// keep-local/forget/sync, follow, rollback). Takes install.lock (unless lock:false
// when caller already holds it), re-reads fresh state inside the lock, preserves
// user edits in host plugin copies via hostPluginEdits, skips no-op refreshes, and
// advances a matching completed journal's state.json digest so rollback still works.
export function refreshPluginHosts(paths, state, env = process.env, log = () => {}, { lock = true, editBaselineState = null } = {}) {
  const results = {};
  const probeState = readJson(paths.state, state);
  if (!probeState?.harnesses) return results;
  if (!PLUGIN_HOST_IDS.some((h) => probeState.harnesses[h] && probeState.harnesses[h].status !== 'failed')) {
    return results;
  }

  let release = null;
  if (lock) {
    release = tryNonBlockingLock(paths);
    if (!release) {
      log('Note: another gskills command is running, so Grok/Muse plugin refresh was skipped; run install.mjs or gskills doctor later.');
      return results;
    }
  }

  try {
    const liveState = readJson(paths.state, null);
    if (!liveState?.harnesses) return results;
    const activeHosts = PLUGIN_HOST_IDS.filter((h) => liveState.harnesses[h] && liveState.harnesses[h].status !== 'failed');
    if (!activeHosts.length) return results;

    let diskSkills;
    try {
      diskSkills = fs.readdirSync(paths.skills, { withFileTypes: true })
        .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(paths.skills, e.name, 'SKILL.md')))
        .map((e) => e.name)
        .sort();
    } catch (e) {
      log('Note: could not read ' + paths.skills + ' (' + (e.code ?? e.message) + '), so Grok/Muse plugins were left untouched.');
      return results;
    }

    const baseVersion = liveState.gskills_version ?? '0.0.0';
    let stateDirty = false;

    for (const h of activeHosts) {
      const names = diskSkills.filter((n) => !liveState.skills?.[n]?.left_out?.includes(h));
      const version = computeBundleVersion(paths, names, baseVersion);
      const prior = liveState.harnesses[h];
      const spec = HOST_SPECS[h];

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
        if (edits.size > 0) {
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
        results[h] = { status: 'stale', code: e.code ?? 'GSKILLS_PLUGIN_EDIT_CONFLICT', error: e.message };
        log('Note: ' + e.message);
        continue;
      }

      try {
        const { record, warnings } = syncPluginHost(h, paths, { names, version, state: liveState, env, journal: null, log });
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
    if (stateDirty) writeStatePreservingJournalDigest(paths, liveState);
    return results;
  } finally {
    release?.();
  }
}

// Fast file-backed status for gskills status [--json] (zero subprocesses, zero cold Muse downloads).
export function statusPluginHost(harness, paths, stateRecord, env = process.env) {
  const spec = getHostSpec(harness);
  if (!spec) return null;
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
      : bundleDrift(paths, state, harness, rec);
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

function bundleDrift(paths, state, harness, rec) {
  const at = typeof rec.bundle_version === 'string' ? rec.bundle_version.lastIndexOf('-') : -1;
  if (at <= 0) return null;
  let names;
  try {
    names = fs.readdirSync(paths.skills, { withFileTypes: true })
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(paths.skills, e.name, 'SKILL.md')))
      .map((e) => e.name)
      .filter((n) => !state.skills?.[n]?.left_out?.includes(harness));
  } catch (e) {
    return 'gskills could not read ' + paths.skills + ' (' + (e.code ?? e.message) + ')';
  }
  const want = computeBundleVersion(paths, names, rec.bundle_version.slice(0, at));
  return want === rec.bundle_version ? null : 'the installed skills changed after the plugin was built (' + rec.bundle_version + ', now ' + want + ')';
}
