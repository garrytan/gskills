import fs from 'node:fs';
import path from 'node:path';
import {
  checkHermesManagedConfig,
  editHermesConfigFile,
  HermesAllowlistError,
  hermesHookCommand,
  HermesYamlError,
  inspectHermesAllowlist,
  inspectHermesConfig,
  isHermesApprovalMtimeFresh,
  resolveHermesPath,
  updateHermesAllowlist,
} from '../core/hooks.js';
import { GskillsError } from './errors.mjs';
import { detectActiveHermesProfile, inferProfileName, resolveHermesTarget } from './hermes-profile.mjs';
import { cleanVersion, hashTree, parseFrontmatter, run, runGbrain, shellQuote, treeDigest, which } from './util.mjs';

export const CATALOG = 'hermes-user';
export const HERMES_DIRS = 'skills.resolver.per_harness.hermes.dirs';
export const TESTED_RANGE = '>=2026.8.3';
export const SKILL_MANAGE_NOTE = 'Note: Hermes\' built-in skill_manage tool can edit files under external_dirs; gskills doctor detects digest drift in ~/.gskills/skills.';

const MAX_COLLISION_DEPTH = 6;
const CALVER_RE = /\(?(20\d{2}\.\d{1,2}\.\d{1,2})\)?/;

export function parseHermesVersion(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const cal = CALVER_RE.exec(s);
  if (cal) return cal[1];
  return cleanVersion(s) ?? 'unknown';
}

export function detectHermes(env = process.env) {
  const bin = which('hermes', env);
  if (!bin) return { status: 'missing', version: null, bin: null };
  const r = run(bin, ['--version'], { env, timeout: 30_000 });
  if (r.status !== 0) return { status: 'missing', version: null, bin };
  const raw = (r.stdout || r.stderr || '').trim();
  const version = parseHermesVersion(raw);
  return version ? { status: 'ok', version, bin, rawVersion: raw } : { status: 'missing', version: null, bin };
}

export function hermesVersion(env = process.env) {
  const d = detectHermes(env);
  return d.status === 'ok' ? d.version : null;
}

export function buildHermesHookSpecs(paths, bun, stateRoot, { resolverOnly = false } = {}) {
  const target = { home: paths.gskills, app: paths.app, bun, stateRoot };
  return [
    { event: 'pre_llm_call', command: hermesHookCommand(target, 'pre-llm-call'), timeout: 10 },
    {
      event: 'post_tool_call',
      command: hermesHookCommand(target, 'post-tool-call'),
      matcher: resolverOnly ? '^(?:skill_view|read_file)$' : '^skill_view$',
      timeout: 10,
    },
  ];
}

function wrapHermesError(err, { side = 'none', configPath = null, allowlistPath = null, home = null, configPlanCmd = null } = {}) {
  if (err instanceof GskillsError) return err;
  if (err instanceof HermesYamlError) {
    if (err.code === 'GSKILLS_HERMES_CONFIG_MANAGED') {
      return new GskillsError('GSKILLS_HERMES_CONFIG_MANAGED', err.message, {
        cause: err,
        side,
        fix: configPlanCmd ?? 'Re-run with --config-plan to print the YAML snippet for your managed Hermes config, or install in an unmanaged profile (--hermes-profile <name>)',
        context: { ...(configPath ? { config: configPath } : {}), ...(err.details ?? {}) },
      });
    }
    if (err.code === 'GSKILLS_HERMES_CONFIG_UNSUPPORTED') {
      return new GskillsError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', err.message, {
        cause: err,
        side,
        fix: 'Convert the touched key in ' + (configPath ?? 'config.yaml') + ' to a plain YAML block sequence (or pass --config-plan to print the snippet to paste by hand), then run install.mjs --resume',
        context: { ...(configPath ? { config: configPath } : {}), ...(err.details ?? {}) },
      });
    }
    if (err.code === 'GSKILLS_HERMES_CONFIG_CONFLICT') {
      return new GskillsError('GSKILLS_HERMES_CONFIG_CONFLICT', err.message, {
        cause: err,
        side,
        retries: 3,
        fix: 'Wait for Hermes to finish saving config.yaml, then re-run install.mjs --resume',
        context: { ...(configPath ? { config: configPath } : {}), ...(err.details ?? {}) },
      });
    }
    return new GskillsError('GSKILLS_HERMES_CONFIG_REFUSED', err.message, {
      cause: err,
      side,
      fix: 'Inspect and repair ' + (configPath ?? 'config.yaml') + ' (ensure it is a regular YAML mapping file <= 1 MiB with no duplicate keys), then run install.mjs --resume',
      context: { ...(configPath ? { config: configPath } : {}), ...(err.details ?? {}) },
    });
  }
  if (err instanceof HermesAllowlistError) {
    if (err.code === 'GSKILLS_HERMES_LOCK_BUSY') {
      return new GskillsError('GSKILLS_HERMES_LOCK_BUSY', err.message, {
        cause: err,
        side,
        retries: 3,
        fix: 'Wait for Hermes to release ' + (allowlistPath ? allowlistPath + '.lock' : 'shell-hooks-allowlist.json.lock') + ', then re-run install.mjs --resume',
        context: { ...(allowlistPath ? { allowlist: allowlistPath } : {}), ...(home ? { home } : {}) },
      });
    }
    return new GskillsError('GSKILLS_HERMES_ALLOWLIST_REFUSED', err.message, {
      cause: err,
      side,
      fix: 'Inspect and repair ' + (allowlistPath ?? 'shell-hooks-allowlist.json') + ' (ensure it is a regular JSON object file with an "approvals" array), then run install.mjs --resume',
      context: { ...(allowlistPath ? { allowlist: allowlistPath } : {}), ...(home ? { home } : {}) },
    });
  }
  return new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update Hermes configuration: ' + (err?.message ?? String(err)), {
    cause: err,
    side,
    fix: 'Check Hermes config.yaml and shell-hooks-allowlist.json, then run install.mjs --resume',
  });
}

function asDirList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

/**
 * Depth-bounded recursive collision scan (max depth 6, symlink-loop safe) across
 * $HERMES_HOME/skills/** (local tier) and pre-existing user skills.external_dirs,
 * matching Hermes lookup rules: directory name + frontmatter name: + legacy flat <name>.md.
 */
export function scanHermesCollisions(hermesHome, ownSkillsDir, { configFile = null, env = process.env, candidateNames = null } = {}) {
  const cfgPath = configFile ?? path.join(hermesHome, 'config.yaml');
  let ownReal = null;
  try { ownReal = fs.realpathSync(ownSkillsDir); } catch { ownReal = path.resolve(ownSkillsDir); }
  const isInsideOwn = (p) => {
    let real;
    try { real = fs.realpathSync(p); } catch { real = path.resolve(p); }
    const rel = path.relative(ownReal, real);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  const localSkills = new Map();
  const externalSkills = new Map();

  const recordHit = (map, name, where) => {
    const key = String(name ?? '').trim();
    if (!key) return;
    const list = map.get(key) ?? [];
    if (!list.includes(where)) list.push(where);
    map.set(key, list);
  };

  const scanRoot = (rootDir, targetMap) => {
    if (!rootDir || !fs.existsSync(rootDir) || isInsideOwn(rootDir)) return;
    let rootReal;
    try { rootReal = fs.realpathSync(rootDir); } catch { return; }
    const walk = (dir, depth, ancestors) => {
      if (depth > MAX_COLLISION_DEPTH) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const full = path.join(dir, e.name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.isFile() && depth === 0 && e.name.endsWith('.md') && e.name !== 'SKILL.md' && e.name !== 'README.md') {
          // Legacy flat <name>.md
          const stem = e.name.slice(0, -3);
          let fmName = null;
          try { fmName = parseFrontmatter(fs.readFileSync(full, 'utf8')).name?.trim() || null; } catch {}
          recordHit(targetMap, stem, full);
          if (fmName && fmName !== stem) recordHit(targetMap, fmName, full);
          continue;
        }
        if (!st.isDirectory()) continue;
        let real;
        try { real = fs.realpathSync(full); } catch { continue; }
        if (ancestors.has(real) || isInsideOwn(real)) continue;
        const md = path.join(full, 'SKILL.md');
        if (fs.existsSync(md)) {
          recordHit(targetMap, e.name, full);
          try {
            const fmName = parseFrontmatter(fs.readFileSync(md, 'utf8')).name?.trim();
            if (fmName && fmName !== e.name) recordHit(targetMap, fmName, full);
          } catch {}
        }
        const nextAnc = new Set(ancestors);
        nextAnc.add(real);
        walk(full, depth + 1, nextAnc);
      }
    };
    walk(rootDir, 0, new Set([rootReal]));
  };

  const localDir = path.join(hermesHome, 'skills');
  scanRoot(localDir, localSkills);

  const inspected = inspectHermesConfig(cfgPath, { hermesHome, env });
  const userExternalDirs = inspected.valid
    ? inspected.externalDirs.map((d) => d.resolved).filter((d) => !isInsideOwn(d))
    : [];
  for (const extDir of userExternalDirs) scanRoot(extDir, externalSkills);

  const namesToCheck = candidateNames ? new Set(candidateNames) : null;
  const shadowed = [];
  const ambiguous = [];
  const existingEntries = [];

  for (const [name, locs] of localSkills) {
    if (!namesToCheck || namesToCheck.has(name)) {
      shadowed.push(name);
      for (const where of locs) existingEntries.push({ name, where, harness: 'hermes', tier: 'local' });
    }
  }
  for (const [name, locs] of externalSkills) {
    if (localSkills.has(name)) continue;
    if (!namesToCheck || namesToCheck.has(name)) {
      ambiguous.push({ name, paths: [...locs] });
      for (const where of locs) existingEntries.push({ name, where, harness: 'hermes', tier: 'external' });
    }
  }

  return {
    localSkills,
    externalSkills,
    shadowed: shadowed.sort(),
    ambiguous: ambiguous.sort((a, b) => a.name.localeCompare(b.name)),
    existingEntries,
  };
}

const UNSUPPORTED_HERMES_DIRS_RE = /applies only to claude-code and codex|not supported for hermes|unknown.*per_harness\.hermes\.dirs/i;

/** Merge desired dirs into GBrain skills.resolver.per_harness.hermes.dirs without clobbering pre-existing user dirs. */
export function mergeGbrainHermesDirs(gb, desiredDirs, priorOwnedDirs = [], { dryRun = false } = {}) {
  const existing = asDirList(gb.configRead(HERMES_DIRS));
  const resolvedExisting = new Set(existing.map((d) => path.resolve(d)));
  const added = [];
  const next = [...existing];
  for (const dir of desiredDirs) {
    const abs = path.resolve(dir);
    if (!resolvedExisting.has(abs)) {
      resolvedExisting.add(abs);
      next.push(abs);
      added.push(abs);
    }
  }
  let unsupportedConfigKey = false;
  if (!dryRun && added.length > 0) {
    const r = gb.run(['config', 'set', HERMES_DIRS, next.join(',')]);
    if (r.status !== 0) {
      const out = ((r.stderr || '') + '\n' + (r.stdout || '')).trim();
      if (UNSUPPORTED_HERMES_DIRS_RE.test(out)) {
        unsupportedConfigKey = true;
      } else {
        throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'gbrain config set ' + HERMES_DIRS + ' failed.', {
          side: 'partial',
          cause: new Error(out || 'exit ' + r.status),
          fix: 'gbrain config get ' + HERMES_DIRS,
        });
      }
    }
  }
  const owned = unsupportedConfigKey
    ? [...new Set(priorOwnedDirs.map((d) => path.resolve(d)))]
    : [...new Set([...priorOwnedDirs.map((d) => path.resolve(d)), ...added])];
  return { added: unsupportedConfigKey ? [] : added, owned, allDirs: next, unsupportedConfigKey };
}

/** Build GBrain's hermes-user catalog directly with explicit --dir flags (used when GBrain predates per_harness.hermes.dirs). */
export function buildGbrainHermesCatalog(gb, hermesHome, desiredDirs, { env = null } = {}) {
  const localSkills = path.join(hermesHome, 'skills');
  const seen = new Set();
  const dirs = [];
  for (const raw of [localSkills, ...desiredDirs]) {
    if (!raw) continue;
    const abs = path.resolve(raw);
    if (seen.has(abs) || !fs.existsSync(abs)) continue;
    seen.add(abs);
    dirs.push(abs);
  }
  if (!dirs.length) return { ok: false, reason: 'no skill directories exist' };
  const args = ['skills', 'index', 'build', '--catalog', CATALOG, ...dirs.flatMap((d) => ['--dir', d]), '--harness', 'hermes', '--json'];
  const r = runGbrain(gb.bin, args, { env: { ...gb.env, ...(env ?? {}), HERMES_HOME: hermesHome }, timeout: 600_000 });
  if (r.status !== 0) {
    return { ok: false, reason: (r.stderr || r.stdout || 'exit ' + r.status).trim().slice(-300) };
  }
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch {}
  return { ok: true, dirs, skillCount: doc?.catalog?.skill_count ?? null };
}

/** Remove ONLY gskills-owned dirs from GBrain skills.resolver.per_harness.hermes.dirs. */
export function removeGbrainHermesDirs(gb, ownedDirs = [], { dryRun = false, ignoreUnsupported = false } = {}) {
  if (!gb || !ownedDirs.length) return { removed: [] };
  const ownedSet = new Set(ownedDirs.map((d) => path.resolve(d)));
  const existing = asDirList(gb.configRead(HERMES_DIRS));
  const rest = existing.filter((d) => !ownedSet.has(path.resolve(d)));
  const removed = existing.filter((d) => ownedSet.has(path.resolve(d)));
  if (!dryRun && removed.length > 0) {
    const r = gb.run(rest.length ? ['config', 'set', HERMES_DIRS, rest.join(',')] : ['config', 'unset', HERMES_DIRS]);
    if (r.status !== 0) {
      const out = ((r.stderr || '') + '\n' + (r.stdout || '')).trim();
      if (ignoreUnsupported && UNSUPPORTED_HERMES_DIRS_RE.test(out)) return { removed: [], unsupportedConfigKey: true };
      throw new Error((out || 'gbrain config update failed').trim());
    }
  }
  return { removed };
}

/** Check if gskills hooks are currently wired in Hermes config.yaml (or GBrain owns hooks in gbrain-split). */
export function hooksWired(paths, state = null, env = process.env) {
  const rec = state?.harnesses?.hermes;
  const hermesHome = rec?.home ?? resolveHermesTarget({ env }).home;
  const cfgPath = rec?.config_file ?? path.join(hermesHome, 'config.yaml');
  const inspected = inspectHermesConfig(cfgPath, { hermesHome, env, appDir: paths.app });
  if (!inspected.valid) return false;
  if (rec?.hooks_disabled) return true;
  if (rec?.gbrain_coexistence === 'gbrain-split') {
    return inspected.gbrainMarker.present || inspected.hasGbrainResolverHook;
  }
  const hasPre = inspected.hooks.some((h) => h.event === 'pre_llm_call' && h.isGskills);
  const hasPost = inspected.hooks.some((h) => h.event === 'post_tool_call' && h.isGskills);
  return hasPre && hasPost;
}

/**
 * Install or upgrade Hermes Agent integration.
 * Enforces:
 * - Clean split GBrain ownership (Decision B1): in GBrain-managed profiles, writes ONLY skills.external_dirs,
 *   merges per_harness.hermes.dirs, and calls gb.setup('hermes') after lifting any prior standalone gskills hooks (Fix #2).
 * - Standalone lossless config.yaml text-splice + Python flock allowlist RMW with revocation respect (Fix #12).
 * - Profile rebind safety (Fix #10): cleans up prior profile if --hermes-profile/--hermes-home switched profiles.
 * - Upgrade-safe structural rollback tx metadata (Fix #10).
 */
export function preflightHermesManaged(target, { env = process.env, noHooks = false, resolverOnly = false } = {}) {
  const touchedKeys = noHooks
    ? ['skills.external_dirs']
    : resolverOnly
      ? ['hooks.pre_llm_call', 'hooks.post_tool_call']
      : ['skills.external_dirs', 'hooks.pre_llm_call', 'hooks.post_tool_call'];
  const managedStatus = checkHermesManagedConfig(target.home, { env, touchedKeys });
  if (managedStatus.managed) {
    throw new GskillsError('GSKILLS_HERMES_CONFIG_MANAGED', managedStatus.detail + '. Nothing was changed.', {
      side: 'none',
      fix: 'install.mjs --harness hermes --config-plan   (prints the YAML snippet to add to your declarative config)',
      context: { home: target.home, reason: managedStatus.reason, ...(managedStatus.managedFile ? { file: managedStatus.managedFile } : {}) },
    });
  }
}

export function installHermes(paths, {
  priorState = null,
  target,
  bun,
  stateRoot,
  standalone = true,
  gb = null,
  env = process.env,
  dryRun = false,
  configPlan = false,
  noHooks = false,
  resolverOnly = false,
  resolverOnlyExplicit = resolverOnly,
  forceApprove = false,
  followedDir = null,
  blockedFollowedDir = null,
  followedDirOwned = false,
  priorHermesTx = null,
  onTxUpdate = null,
  candidateSkillNames = null,
  version = 'unknown',
  hermesBin = null,
  log = () => {},
} = {}) {
  const resolvedTarget = target ?? resolveHermesTarget({ env });
  const priorRec = priorState?.harnesses?.hermes ?? null;
  const isUpgrade = Boolean(priorRec && priorRec.home && path.resolve(priorRec.home) === path.resolve(resolvedTarget.home));
  const priorOwned = isUpgrade ? (priorRec.owned ?? {}) : {};
  const priorApprovedOrRevoked = [];
  {
    const seen = new Set();
    for (const t of [...(priorOwned.approvals ?? []), ...(priorOwned.observed_approvals ?? []), ...(priorOwned.revoked_by_user ?? [])]) {
      if (!t?.event || !t?.command) continue;
      const k = t.event + '\0' + t.command;
      if (seen.has(k)) continue;
      seen.add(k);
      priorApprovedOrRevoked.push({ event: t.event, command: t.command });
    }
  }
  let priorProfileDeferred = isUpgrade ? (priorRec?.deferred_cleanup ?? null) : null;
  let priorExtraDeferred = isUpgrade && Array.isArray(priorRec?.deferred_cleanups) ? [...priorRec.deferred_cleanups] : [];

  const preInspect = inspectHermesConfig(resolvedTarget.configFile, { hermesHome: resolvedTarget.home, env, appDir: paths.app });
  if (preInspect.exists && !preInspect.valid && !configPlan) {
    throw wrapHermesError(new HermesYamlError(preInspect.error?.code ?? 'GSKILLS_HERMES_CONFIG_REFUSED', preInspect.error?.message ?? 'Invalid Hermes config.yaml'), {
      side: 'none',
      configPath: resolvedTarget.configFile,
    });
  }

  const gbrainPresentInConfig = preInspect.valid && (preInspect.gbrainMarker.present || preInspect.hasGbrainResolverHook);
  let coexistence = (!standalone || gbrainPresentInConfig) ? 'gbrain-split' : 'standalone';
  if (resolverOnly && coexistence !== 'standalone') {
    if (resolverOnlyExplicit) {
      throw new GskillsError(
        'GSKILLS_USAGE',
        'Cannot use --resolver-only while GBrain owns hooks in ' + resolvedTarget.configFile + ': GBrain\'s pre_llm_call hook instructs skill_view(name), which requires skills.external_dirs.',
        {
          side: 'none',
          fix: 'Drop --resolver-only (or pass --no-resolver-only) for GBrain-linked Hermes, or remove GBrain\'s hook block and run standalone with --resolver-only',
        },
      );
    }
    log('Note: Hermes profile now uses GBrain-owned hooks in ' + resolvedTarget.configFile + '; switching off persisted --resolver-only and restoring skills.external_dirs.');
  }
  const effectiveResolverOnly = Boolean(resolverOnly && coexistence === 'standalone' && !noHooks);
  let needsLocalHermesIndex = false;
  const hookSpecs = buildHermesHookSpecs(paths, bun, stateRoot, { resolverOnly: effectiveResolverOnly });
  const wantHooks = coexistence === 'standalone' && !noHooks;
  const synthConfigSnippet = () => {
    const parts = [];
    if (!effectiveResolverOnly) parts.push('skills:\n  external_dirs:\n    - ' + JSON.stringify(paths.skills));
    if (wantHooks && hookSpecs.length) {
      const hLines = ['hooks:'];
      for (const ev of ['pre_llm_call', 'post_tool_call']) {
        const list = hookSpecs.filter((s) => s.event === ev);
        if (!list.length) continue;
        hLines.push('  ' + ev + ':');
        for (const s of list) {
          hLines.push('    - command: ' + JSON.stringify(s.command));
          if (s.matcher) hLines.push('      matcher: ' + JSON.stringify(s.matcher));
          if (s.timeout) hLines.push('      timeout: ' + s.timeout);
        }
      }
      parts.push(hLines.join('\n'));
    }
    return parts.join('\n\n');
  };

  // Check managed config before writing (allow --config-plan to print snippet cleanly without writing!)
  const managedStatus = checkHermesManagedConfig(resolvedTarget.home, {
    env,
    touchedKeys: wantHooks
      ? (effectiveResolverOnly
        ? (priorOwned.external_dir_added ? ['skills.external_dirs', 'hooks.pre_llm_call', 'hooks.post_tool_call'] : ['hooks.pre_llm_call', 'hooks.post_tool_call'])
        : ['skills.external_dirs', 'hooks.pre_llm_call', 'hooks.post_tool_call'])
      : ['skills.external_dirs'],
  });
  if (managedStatus.managed && !configPlan && !dryRun) {
    throw wrapHermesError(
      new HermesYamlError('GSKILLS_HERMES_CONFIG_MANAGED', managedStatus.detail ?? 'Hermes config is managed.', {
        reason: managedStatus.reason,
        managedFile: managedStatus.managedFile,
        lockedKeys: managedStatus.lockedKeys,
      }),
      {
        side: 'none',
        configPath: resolvedTarget.configFile,
        configPlanCmd: 'install.mjs --harness hermes --config-plan   (prints the YAML snippet to merge into your managed Hermes config)',
      },
    );
  }

  const preAllowlist = inspectHermesAllowlist(resolvedTarget.allowlistFile);
  const liveApprovalsBefore = preAllowlist.valid
    ? (priorOwned.approvals ?? []).filter((t) => preAllowlist.approvals.some((a) => a.event === t.event && a.command === t.command))
    : [];
  const resumedSameHomeTx = Boolean(priorHermesTx?.home && path.resolve(priorHermesTx.home) === path.resolve(resolvedTarget.home));
  const resumedExtAdded = Boolean(resumedSameHomeTx && priorHermesTx.after?.external_dir_added);
  const resumedExtValue = resumedSameHomeTx ? (priorHermesTx.after?.external_dir_value ?? null) : null;
  const resumedExtRemoved = Boolean(resumedSameHomeTx && priorHermesTx.after?.external_dir_removed);
  const resumedExtRemovedValue = resumedSameHomeTx ? (priorHermesTx.after?.external_dir_removed_value ?? null) : null;
  const resumedFollowedRemoved = Boolean(resumedSameHomeTx && priorHermesTx.after?.followed_dir_removed);
  const resumedFollowedRemovedValue = resumedSameHomeTx ? (priorHermesTx.after?.followed_dir_removed_value ?? null) : null;
  const resumedFollowedAdded = Boolean(resumedSameHomeTx && priorHermesTx.after?.followed_dir_added_in_run);
  const resumedFollowedAddedValue = resumedSameHomeTx ? (priorHermesTx.after?.followed_dir_added_value ?? null) : null;
  const resumedGbrainDirs = resumedSameHomeTx && Array.isArray(priorHermesTx.after?.gbrain_resolver_dirs_added) ? priorHermesTx.after.gbrain_resolver_dirs_added : [];
  const effectiveMode = resumedSameHomeTx && priorHermesTx.mode ? priorHermesTx.mode : (isUpgrade ? 'upgrade' : 'fresh');

  const txBefore = {
    mode: effectiveMode,
    home: resolvedTarget.home,
    profile: resolvedTarget.profile,
    config_file: resolvedTarget.configFile,
    allowlist_file: resolvedTarget.allowlistFile,
    gbrain_coexistence: resumedSameHomeTx ? (priorHermesTx.gbrain_coexistence ?? null) : (priorRec?.gbrain_coexistence ?? null),
    resolver_only: resumedSameHomeTx ? Boolean(priorHermesTx.resolver_only) : Boolean(priorRec?.resolver_only),
    external_dir_added: resumedSameHomeTx ? Boolean(priorHermesTx.external_dir_added) : Boolean(priorOwned.external_dir_added),
    external_dir_value: resumedSameHomeTx ? (priorHermesTx.external_dir_value ?? null) : (priorOwned.external_dir_value ?? null),
    followed_dir_added: resumedSameHomeTx ? Boolean(priorHermesTx.followed_dir_added) : Boolean(isUpgrade ? (priorOwned.followed_dir_added ?? followedDirOwned) : false),
    followed_dir_value: resumedSameHomeTx ? (priorHermesTx.followed_dir_value ?? null) : (isUpgrade ? (priorOwned.followed_dir_value ?? (followedDirOwned ? followedDir : null)) : null),
    hooks: resumedSameHomeTx && Array.isArray(priorHermesTx.hooks) ? priorHermesTx.hooks : (Array.isArray(priorOwned.hooks) ? priorOwned.hooks : []),
    approvals: resumedSameHomeTx && Array.isArray(priorHermesTx.approvals) ? priorHermesTx.approvals : (Array.isArray(priorOwned.approvals) ? priorOwned.approvals : []),
    live_approvals_before: resumedSameHomeTx && Array.isArray(priorHermesTx.live_approvals_before) ? priorHermesTx.live_approvals_before : liveApprovalsBefore,
    gbrain_resolver_dirs_added: Array.isArray(priorOwned.gbrain_resolver_dirs_added) ? priorOwned.gbrain_resolver_dirs_added : [],
    rebound_from: null,
  };

  let ownedExternalAdded = Boolean(priorOwned.external_dir_added || resumedExtAdded);
  let ownedExternalValue = priorOwned.external_dir_value ?? resumedExtValue ?? null;
  let ownedFollowedDirAdded = isUpgrade ? Boolean(priorOwned.followed_dir_added ?? followedDirOwned) : false;
  let ownedFollowedDirValue = isUpgrade ? (priorOwned.followed_dir_value ?? (followedDirOwned ? followedDir : null)) : null;
  let followedYamlDirAdded = null;
  let ownedHooks = [];
  let ownedApprovals = [];
  let observedApprovals = [];
  let revokedByUser = [];
  let ownedGbrainDirs = [...new Set([
    ...((!standalone && gb && Array.isArray(priorRec?.owned?.gbrain_resolver_dirs_added))
      ? priorRec.owned.gbrain_resolver_dirs_added
      : (Array.isArray(priorOwned.gbrain_resolver_dirs_added) ? priorOwned.gbrain_resolver_dirs_added : [])),
    ...resumedGbrainDirs,
  ])];
  let addedGbrainDirsInRun = [...resumedGbrainDirs];
  let configSnippet = null;
  let addedExtInThisRun = resumedExtAdded;
  let removedExtInThisRun = resumedExtRemoved;
  let removedExtValueInThisRun = resumedExtRemovedValue;
  let removedFollowedInThisRun = resumedFollowedRemoved;
  let removedFollowedValueInThisRun = resumedFollowedRemovedValue;
  let addedFollowedInThisRun = resumedFollowedAdded;
  let addedFollowedValueInThisRun = resumedFollowedAddedValue;
  let writtenHooksPending = [];
  let reboundFromSnap = null;
  const buildTxAfter = (hooksList) => ({
    gbrain_coexistence: coexistence,
    resolver_only: effectiveResolverOnly,
    external_dir_added: addedExtInThisRun,
    external_dir_value: ownedExternalValue,
    external_dir_removed: removedExtInThisRun,
    external_dir_removed_value: removedExtValueInThisRun,
    followed_dir_added: ownedFollowedDirAdded,
    followed_dir_value: ownedFollowedDirValue,
    followed_dir_added_in_run: addedFollowedInThisRun,
    followed_dir_added_value: addedFollowedValueInThisRun,
    followed_dir_removed: removedFollowedInThisRun,
    followed_dir_removed_value: removedFollowedValueInThisRun,
    hooks: hooksList,
    approvals: ownedApprovals,
    gbrain_resolver_dirs_added: addedGbrainDirsInRun,
  });
  const emitTx = () => {
    if (dryRun || configPlan || typeof onTxUpdate !== 'function') return;
    onTxUpdate({
      ...txBefore,
      rebound_from: reboundFromSnap,
      after: buildTxAfter(ownedHooks.length ? ownedHooks : writtenHooksPending),
    });
  };

  // --- Fix #2: Standalone -> link-brain transition: lift gskills' own hooks & owned approvals BEFORE gb.setup('hermes') ---
  const priorHadGskillsHooks = (preInspect.valid && preInspect.hooks.some((h) => h.isGskills && !h.insideGbrainMarker)) || (Array.isArray(priorOwned.hooks) && priorOwned.hooks.length > 0);
  const livePreLiftSet = new Set(liveApprovalsBefore.map((t) => t.event + '\0' + t.command));
  const liftedApprovalsSet = new Set();
  if (coexistence === 'gbrain-split' && priorHadGskillsHooks && !configPlan) {
    try {
      emitTx();
      editHermesConfigFile(
        resolvedTarget.configFile,
        {
          hooks: {
            action: 'remove',
            ownedTuples: priorOwned.hooks ?? [],
            appDir: paths.app,
          },
        },
        { hermesHome: resolvedTarget.home, env, dryRun },
      );
      // Revoke ONLY approvals gskills actually owned (from prior state or an interrupted same-home tx),
      // never pre-existing user approvals that were merely observed.
      const ownedToLift = [];
      const seenLift = new Set();
      for (const t of [
        ...(priorOwned.approvals ?? []),
        ...(resumedSameHomeTx && Array.isArray(priorHermesTx.after?.approvals) ? priorHermesTx.after.approvals : []),
      ]) {
        if (!t?.event || !t?.command) continue;
        const k = t.event + '\0' + t.command;
        if (seenLift.has(k)) continue;
        seenLift.add(k);
        ownedToLift.push({ event: t.event, command: t.command });
      }
      if (ownedToLift.length && !dryRun && fs.existsSync(resolvedTarget.allowlistFile)) {
        updateHermesAllowlist(
          resolvedTarget.allowlistFile,
          { mode: 'revoke', removeApprovals: ownedToLift },
          { hermesBin, env },
        );
        for (const t of ownedToLift) {
          const k = t.event + '\0' + t.command;
          if (livePreLiftSet.has(k)) liftedApprovalsSet.add(k);
        }
      }
      emitTx();
    } catch (e) {
      throw wrapHermesError(e, { side: 'partial', configPath: resolvedTarget.configFile, allowlistPath: resolvedTarget.allowlistFile, home: resolvedTarget.home });
    }
  }

  // --- Edit config.yaml (or compute --config-plan snippet) ---
  let cfgEdit;
  try {
    if (configPlan && preInspect.exists && !preInspect.valid) {
      cfgEdit = { addedExternalDir: false, removedExternalDir: false, externalDirValue: effectiveResolverOnly ? null : paths.skills, hooksRemoved: [], written: false, snippet: synthConfigSnippet() };
    } else {
      const externalDirOp = effectiveResolverOnly
        ? (ownedExternalAdded && ownedExternalValue
          ? { externalDir: { action: 'remove', dir: ownedExternalValue, ownedValue: ownedExternalValue } }
          : {})
        : { externalDir: { action: 'add', dir: paths.skills } };
      cfgEdit = editHermesConfigFile(
        resolvedTarget.configFile,
        {
          ...externalDirOp,
          ...(wantHooks
            ? { hooks: { action: 'set', hooks: hookSpecs, ownedTuples: priorOwned.hooks ?? [], appDir: paths.app } }
            : noHooks && coexistence === 'standalone' && priorHadGskillsHooks
              ? { hooks: { action: 'remove', ownedTuples: priorOwned.hooks ?? [], appDir: paths.app } }
              : {}),
        },
        { hermesHome: resolvedTarget.home, env, dryRun: dryRun || configPlan },
      );
    }
  } catch (e) {
    if (configPlan) {
      cfgEdit = { addedExternalDir: false, removedExternalDir: false, externalDirValue: effectiveResolverOnly ? null : paths.skills, hooksRemoved: [], written: false, snippet: synthConfigSnippet() };
    } else {
      throw wrapHermesError(e, { side: 'none', configPath: resolvedTarget.configFile });
    }
  }

  let followedEdited = false;
  if (!configPlan && effectiveResolverOnly) {
    if (cfgEdit.removedExternalDir) {
      removedExtInThisRun = true;
      removedExtValueInThisRun = ownedExternalValue;
      ownedExternalAdded = false;
      ownedExternalValue = null;
      addedExtInThisRun = false;
    }
    // Switching to --resolver-only also removes any gskills-owned followed external_dir from config.yaml
    if (!dryRun && ownedFollowedDirAdded && (ownedFollowedDirValue || followedDir) && fs.existsSync(resolvedTarget.configFile)) {
      const fDir = ownedFollowedDirValue || followedDir;
      try {
        const fRem = editHermesConfigFile(resolvedTarget.configFile, { externalDir: { action: 'remove', dir: fDir, ownedValue: fDir } }, { hermesHome: resolvedTarget.home, env });
        if (fRem.removedExternalDir) {
          removedFollowedInThisRun = true;
          removedFollowedValueInThisRun = fDir;
          addedFollowedInThisRun = false;
          addedFollowedValueInThisRun = null;
          followedEdited = true;
        }
        ownedFollowedDirAdded = false;
        ownedFollowedDirValue = null;
        followedYamlDirAdded = false;
        if (fRem.written || fRem.removedExternalDir) emitTx();
      } catch (e) {
        throw wrapHermesError(e, { side: 'partial', configPath: resolvedTarget.configFile, home: resolvedTarget.home });
      }
    }
  } else if (!configPlan && cfgEdit.addedExternalDir) {
    ownedExternalAdded = true;
    ownedExternalValue = cfgEdit.externalDirValue;
    addedExtInThisRun = true;
    removedExtInThisRun = false;
    removedExtValueInThisRun = null;
  } else if (!effectiveResolverOnly && cfgEdit.externalDirValue && !ownedExternalAdded) {
    ownedExternalValue = cfgEdit.externalDirValue;
  }
  // Switching back from --resolver-only to default external_dirs re-adds an eligible followed dir cleanly
  if (!configPlan && !dryRun && !effectiveResolverOnly && isUpgrade && priorRec?.resolver_only && followedDir && fs.existsSync(followedDir)) {
    const fAdd = editHermesConfigFile(resolvedTarget.configFile, { externalDir: { action: 'add', dir: followedDir } }, { hermesHome: resolvedTarget.home, env });
    if (fAdd.addedExternalDir) {
      ownedFollowedDirAdded = true;
      ownedFollowedDirValue = fAdd.externalDirValue;
      addedFollowedInThisRun = true;
      addedFollowedValueInThisRun = fAdd.externalDirValue;
      removedFollowedInThisRun = false;
      removedFollowedValueInThisRun = null;
      followedYamlDirAdded = true;
      followedEdited = true;
    }
  }
  if (cfgEdit.written || followedEdited) {
    if (wantHooks) writtenHooksPending = hookSpecs.map((h) => ({ event: h.event, command: h.command, ...(h.matcher ? { matcher: h.matcher } : {}), timeout: h.timeout }));
    emitTx();
  }

  if (configPlan) {
    configSnippet = cfgEdit.snippet || synthConfigSnippet();
  }

  // --- Standalone allowlist RMW under Python flock (with rollback on lock busy!) ---
  if (wantHooks && !configPlan) {
    const desiredTuples = hookSpecs.map((h) => ({ event: h.event, command: h.command }));
    const pruneTuples = [
      ...(priorOwned.approvals ?? []),
      ...cfgEdit.hooksRemoved.map((h) => ({ event: h.event, command: h.command })),
    ];
    try {
      const alRes = updateHermesAllowlist(
        resolvedTarget.allowlistFile,
        {
          mode: 'approve',
          approvals: desiredTuples,
          priorOwned: priorApprovedOrRevoked,
          pruneApprovals: pruneTuples,
          isUpgrade,
          forceApprove,
          dryRun,
        },
        { hermesBin, env },
      );
      revokedByUser = alRes.revokedByUser ?? [];
      const priorSet = new Set((priorOwned.approvals ?? []).map((t) => t.event + '\0' + t.command));
      const addedSet = new Set((alRes.added ?? []).map((t) => t.event + '\0' + t.command));
      // Claim ownership ONLY of approvals gskills added now or already owned from prior install
      ownedApprovals = desiredTuples.filter((t) => {
        const k = t.event + '\0' + t.command;
        const wasRevoked = revokedByUser.some((r) => r.event === t.event && r.command === t.command);
        return !wasRevoked && (addedSet.has(k) || priorSet.has(k));
      });
      // Track pre-existing matching approvals separately so future upgrades respect if the user revokes them
      const alreadySet = new Set((alRes.alreadyPresent ?? []).map((t) => t.event + '\0' + t.command));
      observedApprovals = desiredTuples.filter((t) => {
        const k = t.event + '\0' + t.command;
        return alreadySet.has(k) && !ownedApprovals.some((o) => o.event === t.event && o.command === t.command);
      });
      ownedHooks = hookSpecs.map((h) => ({ event: h.event, command: h.command, ...(h.matcher ? { matcher: h.matcher } : {}), timeout: h.timeout }));
      emitTx();
    } catch (e) {
      // Roll back the config.yaml write from this same transaction if allowlist update failed!
      let side = 'partial';
      if ((cfgEdit.written || removedFollowedInThisRun || addedFollowedInThisRun) && !dryRun) {
        try {
          const priorHookList = isUpgrade && Array.isArray(priorOwned.hooks) ? priorOwned.hooks : [];
          editHermesConfigFile(
            resolvedTarget.configFile,
            {
              ...(cfgEdit.addedExternalDir
                ? { externalDir: { action: 'remove', dir: paths.skills, ownedValue: cfgEdit.externalDirValue } }
                : removedExtInThisRun && removedExtValueInThisRun
                  ? { externalDir: { action: 'add', dir: removedExtValueInThisRun } }
                  : {}),
              hooks: priorHookList.length
                ? { action: 'set', hooks: priorHookList, ownedTuples: [...hookSpecs, ...priorHookList], appDir: paths.app }
                : { action: 'remove', ownedTuples: hookSpecs.map((h) => ({ event: h.event, command: h.command })), appDir: paths.app },
            },
            { hermesHome: resolvedTarget.home, env },
          );
          if (removedFollowedInThisRun && removedFollowedValueInThisRun) {
            editHermesConfigFile(resolvedTarget.configFile, { externalDir: { action: 'add', dir: removedFollowedValueInThisRun } }, { hermesHome: resolvedTarget.home, env });
          } else if (addedFollowedInThisRun && addedFollowedValueInThisRun) {
            editHermesConfigFile(resolvedTarget.configFile, { externalDir: { action: 'remove', dir: addedFollowedValueInThisRun, ownedValue: addedFollowedValueInThisRun } }, { hermesHome: resolvedTarget.home, env });
          }
          side = 'none';
        } catch {
          side = 'partial';
        }
      }
      throw wrapHermesError(e, {
        side,
        configPath: resolvedTarget.configFile,
        allowlistPath: resolvedTarget.allowlistFile,
        home: resolvedTarget.home,
      });
    }
  } else if (noHooks && coexistence === 'standalone' && !configPlan && !dryRun && (priorOwned.approvals ?? []).length) {
    // User explicitly switched to --no-hooks: revoke prior gskills approvals cleanly (never swallow lock/write failures)
    try {
      if (fs.existsSync(resolvedTarget.allowlistFile)) {
        updateHermesAllowlist(resolvedTarget.allowlistFile, { mode: 'revoke', removeApprovals: priorOwned.approvals }, { hermesBin, env });
      }
    } catch (e) {
      throw wrapHermesError(e, {
        side: 'partial',
        configPath: resolvedTarget.configFile,
        allowlistPath: resolvedTarget.allowlistFile,
        home: resolvedTarget.home,
      });
    }
  }

  // --- GBrain-split mode: prune ineligible private dirs, merge per_harness.hermes.dirs & run gb.setup('hermes') ---
  if (!standalone && gb && !configPlan) {
    const blockedAbs = blockedFollowedDir ? path.resolve(blockedFollowedDir) : null;
    if (blockedAbs) {
      try {
        removeGbrainHermesDirs(gb, [blockedAbs], { dryRun, ignoreUnsupported: true });
      } catch (e) {
        throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Could not prune ineligible private followed directory from ' + HERMES_DIRS + ': ' + e.message, {
          side: 'partial',
          cause: e,
          fix: 'gbrain config get ' + HERMES_DIRS,
        });
      }
      ownedGbrainDirs = ownedGbrainDirs.filter((d) => path.resolve(d) !== blockedAbs);
      addedGbrainDirsInRun = addedGbrainDirsInRun.filter((d) => path.resolve(d) !== blockedAbs);
    }
    const desiredDirs = [paths.skills, ...(followedDir && (!blockedAbs || path.resolve(followedDir) !== blockedAbs) && fs.existsSync(followedDir) ? [followedDir] : [])];
    const merged = mergeGbrainHermesDirs(gb, desiredDirs, ownedGbrainDirs, { dryRun });
    ownedGbrainDirs = merged.owned;
    addedGbrainDirsInRun = [...new Set([...addedGbrainDirsInRun, ...(merged.added ?? [])])];
    emitTx();

    if (!dryRun && noHooks) {
      // Discovery-only linked mode: index skills in GBrain without wiring GBrain shell hooks into config.yaml
      // Filter out any withheld held-out followed directory so private skills never reach an unapproved embedder
      const safeIndexDirs = blockedAbs ? merged.allDirs.filter((d) => path.resolve(d) !== blockedAbs) : merged.allDirs;
      const built = buildGbrainHermesCatalog(gb, resolvedTarget.home, safeIndexDirs);
      if (!built.ok) {
        const idx = runGbrain(gb.bin, ['setup', 'hermes', '--skills-index-only'], { env: { ...gb.env, HERMES_HOME: resolvedTarget.home }, timeout: 600_000 });
        if (idx.status !== 0) {
          throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Could not index gskills into GBrain\'s hermes-user catalog: ' + built.reason, {
            side: 'partial',
            fix: 'gbrain skills index build --catalog ' + CATALOG + ' --dir ' + shellQuote(paths.skills) + ' --harness hermes',
          });
        }
      }
    } else if (!dryRun) {
      const hermesGbEnv = { ...gb.env, HERMES_HOME: resolvedTarget.home };
      const setupArgs = ['setup', 'hermes', '--instructions-only', '--skill-loading', 'resolve', '--json', ...(path.isAbsolute(gb.bin) ? ['--gbrain-bin', gb.bin] : [])];
      const r = runGbrain(gb.bin, setupArgs, { env: hermesGbEnv, timeout: 600_000 });
      let doc = null;
      try { doc = JSON.parse(r.stdout); } catch {}
      const status = doc?.skill_resolver?.status;
      const errCode = doc?.skill_resolver?.error?.code ?? '';
      const errMsg = doc?.skill_resolver?.error?.message ?? '';
      const ok = r.status === 0 && doc && doc.skill_resolver?.mode === 'on' && status && !doc.skill_resolver?.error;
      if (ok) {
        // On GBrain releases that do not yet accept per_harness.hermes.dirs, rebuild hermes-user
        // directly so GBrain's own pre_llm_call hook indexes both local Hermes skills and gskills.
        if (merged.unsupportedConfigKey) {
          const built = buildGbrainHermesCatalog(gb, resolvedTarget.home, desiredDirs);
          if (!built.ok) {
            throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Could not index gskills into GBrain\'s hermes-user catalog: ' + built.reason, {
              side: 'partial',
              fix: 'gbrain skills index build --catalog ' + CATALOG + ' --dir ' + shellQuote(paths.skills) + ' --harness hermes',
            });
          }
        }
      } else {
        const hasCustomUserHooks = preInspect.hooks.some((h) => !h.isGskills && !h.insideGbrainMarker);
        const isHookConflict = /already has a (?:top-level )?hooks:|hooks: section/i.test(errMsg + ' ' + r.stderr + ' ' + r.stdout);
        const isNoLocalSkillsOnLegacyGbrain = merged.unsupportedConfigKey &&
          errCode === 'skill_resolver_setup_incomplete' &&
          /no user-level skill directory exists|found no model-invocable skill/i.test(errMsg);

        if (isHookConflict || (isNoLocalSkillsOnLegacyGbrain && hasCustomUserHooks)) {
          throw new GskillsError(
            'GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT',
            'GBrain could not install its Hermes pre_llm_call hook because ' + resolvedTarget.configFile + ' already has custom user hooks outside GBrain\'s marker block. skills.external_dirs' + (merged.unsupportedConfigKey ? ' was' : ' and skills.resolver.per_harness.hermes.dirs were') + ' updated.',
            {
              side: 'partial',
              retries: 0,
              fix: 'Run "gbrain setup hermes --skill-loading resolve --dry-run" to see GBrain\'s single pre_llm_call hook entry, paste that entry into your existing hooks.pre_llm_call list in ' + resolvedTarget.configFile + ', approve it at your next interactive Hermes prompt (never use hooks_auto_accept: true), then re-run install.mjs --resume',
              context: {
                config: resolvedTarget.configFile,
                succeeded: merged.unsupportedConfigKey ? ['skills.external_dirs'] : ['skills.external_dirs', HERMES_DIRS],
                detail: errMsg || (r.stderr || r.stdout).trim().slice(-300),
              },
            },
          );
        }

        if (isNoLocalSkillsOnLegacyGbrain) {
          // GBrain predates per_harness.hermes.dirs and $HERMES_HOME/skills has no user skills yet.
          // Build GBrain's hermes-user catalog directly (so Hermes discovery and GBrain pins work).
          const built = buildGbrainHermesCatalog(gb, resolvedTarget.home, desiredDirs);
          if (!built.ok) {
            throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Could not index gskills into GBrain\'s hermes-user catalog: ' + built.reason, {
              side: 'partial',
              fix: 'gbrain skills index build --catalog ' + CATALOG + ' --dir ' + shellQuote(paths.skills) + ' --harness hermes',
            });
          }
          const postInspect = inspectHermesConfig(resolvedTarget.configFile, { hermesHome: resolvedTarget.home, env, appDir: paths.app });
          if (postInspect.gbrainMarker.present || postInspect.hasGbrainResolverHook) {
            // GBrain already wrote its # gbrain:turn-rule:begin/end marker block; keep clean
            // split ownership (never touch hooks: inside GBrain's marker block).
            coexistence = 'gbrain-split';
            log('Note: GBrain owns hooks: in ' + resolvedTarget.configFile + ' and gskills indexed ' + CATALOG + ' directly. Upgrade GBrain once ' + HERMES_DIRS + ' is supported (or add a local skill under ' + path.join(resolvedTarget.home, 'skills') + ' and re-run gbrain setup hermes --skill-loading resolve) to add GBrain\'s skill-resolver hook entry.');
          } else {
            coexistence = 'gbrain-fallback';
            needsLocalHermesIndex = true;
            if (!noHooks) {
              const fallbackSpecs = buildHermesHookSpecs(paths, bun, paths.gskills);
              let fallbackCfgWritten = false;
              try {
                const fbCfg = editHermesConfigFile(
                  resolvedTarget.configFile,
                  { hooks: { action: 'set', hooks: fallbackSpecs, ownedTuples: priorOwned.hooks ?? [], appDir: paths.app } },
                  { hermesHome: resolvedTarget.home, env },
                );
                fallbackCfgWritten = Boolean(fbCfg.written);
                // Journal fallback hooks BEFORE acquiring the allowlist lock so rollback recovers even on lock/write failure
                writtenHooksPending = fallbackSpecs.map((h) => ({ event: h.event, command: h.command, ...(h.matcher ? { matcher: h.matcher } : {}), timeout: h.timeout }));
                emitTx();
                // Exclude ONLY tuples our own split-transition lift actually revoked (never masking user revocations or unowned approvals)
                const fallbackPriorOwned = priorApprovedOrRevoked.filter((t) => !liftedApprovalsSet.has(t.event + '\0' + t.command));
                const fallbackDesired = fallbackSpecs.map((h) => ({ event: h.event, command: h.command }));
                const alRes = updateHermesAllowlist(
                  resolvedTarget.allowlistFile,
                  {
                    mode: 'approve',
                    approvals: fallbackDesired,
                    pruneApprovals: [...(priorOwned.approvals ?? []), ...fbCfg.hooksRemoved.map((h) => ({ event: h.event, command: h.command }))],
                    priorOwned: fallbackPriorOwned,
                    isUpgrade,
                    forceApprove,
                  },
                  { hermesBin, env },
                );
                revokedByUser = alRes.revokedByUser ?? [];
                const addedSet = new Set((alRes.added ?? []).map((t) => t.event + '\0' + t.command));
                const priorSet = new Set((priorOwned.approvals ?? []).map((t) => t.event + '\0' + t.command));
                ownedApprovals = fallbackDesired.filter((t) => {
                  const k = t.event + '\0' + t.command;
                  const wasRevoked = revokedByUser.some((rv) => rv.event === t.event && rv.command === t.command);
                  return !wasRevoked && (addedSet.has(k) || priorSet.has(k));
                });
                const alreadySet = new Set((alRes.alreadyPresent ?? []).map((t) => t.event + '\0' + t.command));
                observedApprovals = fallbackDesired.filter((t) => {
                  const k = t.event + '\0' + t.command;
                  return alreadySet.has(k) && !ownedApprovals.some((o) => o.event === t.event && o.command === t.command);
                });
                ownedHooks = fallbackSpecs.map((h) => ({ event: h.event, command: h.command, ...(h.matcher ? { matcher: h.matcher } : {}), timeout: h.timeout }));
                emitTx();
              } catch (e) {
                if (fallbackCfgWritten) {
                  try {
                    editHermesConfigFile(
                      resolvedTarget.configFile,
                      { hooks: { action: 'remove', ownedTuples: fallbackSpecs.map((h) => ({ event: h.event, command: h.command })), appDir: paths.app } },
                      { hermesHome: resolvedTarget.home, env },
                    );
                    writtenHooksPending = [];
                    emitTx();
                  } catch { /* journal already recorded writtenHooksPending for rollback */ }
                }
                throw wrapHermesError(e, {
                  side: 'partial',
                  configPath: resolvedTarget.configFile,
                  allowlistPath: resolvedTarget.allowlistFile,
                  home: resolvedTarget.home,
                });
              }
            }
          }
        } else {
          const tail = (r.stderr || r.stdout || '').trim().split('\n').slice(-6).join(' | ');
          throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', '"gbrain setup hermes --skill-loading resolve" did not turn the skill resolver on.', {
            side: 'partial',
            fix: 'gbrain setup hermes --skill-loading resolve --dry-run   (to see why), then install.mjs --resume',
            cause: new Error(tail || 'exit ' + r.status),
          });
        }
      }
    }
  }

  // Profile rebind cleanup: clean up the prior Hermes profile after the new target has been
  // validated and wired so a failed hermes-setup rebind leaves the original profile intact.
  // Keep shared GBrain per_harness.hermes.dirs owned by the new target rather than removing them.
  if (priorRec?.home && path.resolve(priorRec.home) !== path.resolve(resolvedTarget.home) && !dryRun && !configPlan) {
    // Carry forward or drain any existing deferred_cleanup entries from earlier rebinds (e.g. A->B->C)
    const carryList = [
      ...(priorRec.deferred_cleanup ? [priorRec.deferred_cleanup] : []),
      ...(Array.isArray(priorRec.deferred_cleanups) ? priorRec.deferred_cleanups : []),
    ];
    const stillDeferred = [];
    for (const prev of carryList) {
      // If rebinding BACK to a previously deferred profile, we just wired it as the active target; never dismantle it!
      if (prev?.home && path.resolve(prev.home) === path.resolve(resolvedTarget.home)) continue;
      const prevTarget = prev.owned ? prev : { ...prev, owned: prev.remaining_owned ?? {} };
      const prevRes = removeHermesOwned(prevTarget, { env, hermesBin, gb, dryRun: false });
      if (!prevRes.ok) {
        stillDeferred.push({
          ...prev,
          owned: prevRes.remaining_owned,
          remaining_owned: prevRes.remaining_owned,
          code: prevRes.code,
          message: prevRes.message,
        });
      }
    }

    const hasFollowedDir = Boolean(followedDir && fs.existsSync(followedDir));
    if (hasFollowedDir && !effectiveResolverOnly) {
      const followAddRes = editHermesConfigFile(resolvedTarget.configFile, { externalDir: { action: 'add', dir: followedDir } }, { hermesHome: resolvedTarget.home, env });
      ownedFollowedDirAdded = Boolean(followAddRes.addedExternalDir);
      ownedFollowedDirValue = followAddRes.addedExternalDir ? followAddRes.externalDirValue : null;
      followedYamlDirAdded = ownedFollowedDirAdded;
    } else {
      ownedFollowedDirAdded = false;
      ownedFollowedDirValue = null;
      if (effectiveResolverOnly) followedYamlDirAdded = false;
    }
    const priorOwnedFollowed = priorRec.owned?.followed_dir_added !== undefined
      ? Boolean(priorRec.owned.followed_dir_added)
      : Boolean(followedDirOwned);
    const priorFollowedDirToClean = priorOwnedFollowed ? (priorRec.owned?.followed_dir_value ?? (hasFollowedDir ? followedDir : null)) : null;
    // Snapshot prior profile's live approvals before cleaning it up so rollback can restore A cleanly
    const priorAl = inspectHermesAllowlist(priorRec.allowlist_file ?? path.join(priorRec.home, 'shell-hooks-allowlist.json'));
    const priorLiveApprovals = priorAl.valid
      ? (priorRec.owned?.approvals ?? []).filter((t) => priorAl.approvals.some((a) => a.event === t.event && a.command === t.command))
      : [];
    reboundFromSnap = {
      home: priorRec.home,
      profile: priorRec.profile ?? inferProfileName(priorRec.home, env),
      config_file: priorRec.config_file ?? path.join(priorRec.home, 'config.yaml'),
      allowlist_file: priorRec.allowlist_file ?? path.join(priorRec.home, 'shell-hooks-allowlist.json'),
      external_dir_added: Boolean(priorRec.owned?.external_dir_added),
      external_dir_value: priorRec.owned?.external_dir_value ?? null,
      hooks: Array.isArray(priorRec.owned?.hooks) ? priorRec.owned.hooks : [],
      live_approvals_before: priorLiveApprovals,
      followed_dir: priorFollowedDirToClean,
    };
    const keepGbrainDirs = new Set(ownedGbrainDirs.map((d) => path.resolve(d)));
    const priorCleanupTarget = {
      ...priorRec,
      owned: {
        ...(priorRec.owned ?? {}),
        gbrain_resolver_dirs_added: (priorRec.owned?.gbrain_resolver_dirs_added ?? []).filter((d) => !keepGbrainDirs.has(path.resolve(d))),
      },
    };
    const cleanupRes = removeHermesOwned(priorCleanupTarget, { env, hermesBin, gb, dryRun: false, followedDir: priorFollowedDirToClean });
    if (!cleanupRes.ok) {
      stillDeferred.unshift({
        home: priorRec.home,
        profile: priorRec.profile ?? inferProfileName(priorRec.home, env),
        config_file: priorRec.config_file ?? path.join(priorRec.home, 'config.yaml'),
        allowlist_file: priorRec.allowlist_file ?? path.join(priorRec.home, 'shell-hooks-allowlist.json'),
        owned: cleanupRes.remaining_owned,
        remaining_owned: cleanupRes.remaining_owned,
        code: cleanupRes.code,
        message: cleanupRes.message,
      });
      log('Warning: could not finish cleaning up previous Hermes profile at ' + priorRec.home + ' (' + cleanupRes.code + '); saved to deferred_cleanup.');
    }
    priorProfileDeferred = stillDeferred[0] ?? null;
    priorExtraDeferred = stillDeferred.slice(1);
    emitTx();
  }

  const collisions = scanHermesCollisions(resolvedTarget.home, paths.skills, {
    configFile: resolvedTarget.configFile,
    env,
    candidateNames: candidateSkillNames,
  });

  const record = {
    version,
    home: resolvedTarget.home,
    profile: resolvedTarget.profile,
    config_file: resolvedTarget.configFile,
    allowlist_file: resolvedTarget.allowlistFile,
    catalog: CATALOG,
    gbrain_coexistence: coexistence,
    ...(effectiveResolverOnly ? { resolver_only: true } : {}),
    ...(noHooks ? { hooks_disabled: true } : {}),
    ...(configPlan ? { config_plan: true } : {}),
    shadowed_skills: collisions.shadowed,
    ambiguous_skills: collisions.ambiguous,
    owned: {
      external_dir_added: ownedExternalAdded,
      external_dir_value: ownedExternalValue,
      ...(ownedFollowedDirAdded ? { followed_dir_added: true, followed_dir_value: ownedFollowedDirValue } : {}),
      hooks: ownedHooks,
      approvals: ownedApprovals,
      ...(observedApprovals.length ? { observed_approvals: observedApprovals } : {}),
      gbrain_resolver_dirs_added: ownedGbrainDirs,
      ...(revokedByUser.length ? { revoked_by_user: revokedByUser } : {}),
    },
    deferred_cleanup: priorProfileDeferred,
    ...(priorExtraDeferred.length ? { deferred_cleanups: priorExtraDeferred } : {}),
  };

  const txAfter = {
    ...txBefore,
    rebound_from: reboundFromSnap,
    after: buildTxAfter(ownedHooks),
  };

  return {
    record,
    tx: txAfter,
    collisions,
    revokedByUser,
    configSnippet,
    managedStatus,
    needsLocalHermesIndex,
    followedYamlDirAdded,
  };
}

/**
 * Remove ONLY gskills-owned entries from one persisted Hermes profile record.
 * Never mutates a different profile; returns structured deferred_cleanup info on failure.
 */
export function removeHermesOwned(rec, { env = process.env, hermesBin = null, dryRun = false, gb = null, followedDir = null } = {}) {
  if (!rec || !rec.home) return { ok: true, removed: [] };
  const hermesHome = rec.home;
  const configFile = rec.config_file ?? path.join(hermesHome, 'config.yaml');
  const allowlistFile = rec.allowlist_file ?? path.join(hermesHome, 'shell-hooks-allowlist.json');
  const owned = rec.owned ?? {};
  const effectiveFollowedDir = owned.followed_dir_added !== undefined
    ? (owned.followed_dir_added ? (owned.followed_dir_value ?? followedDir) : null)
    : followedDir;
  const remaining = {
    external_dir_added: Boolean(owned.external_dir_added),
    external_dir_value: owned.external_dir_value ?? null,
    ...(effectiveFollowedDir ? { followed_dir_added: true, followed_dir_value: effectiveFollowedDir } : {}),
    hooks: Array.isArray(owned.hooks) ? [...owned.hooks] : [],
    approvals: Array.isArray(owned.approvals) ? [...owned.approvals] : [],
    gbrain_resolver_dirs_added: Array.isArray(owned.gbrain_resolver_dirs_added) ? [...owned.gbrain_resolver_dirs_added] : [],
  };
  let lastErr = null;

  // 1. Remove gskills external_dir + gskills hooks from config.yaml
  if (fs.existsSync(configFile) && (remaining.external_dir_added || remaining.hooks.length || effectiveFollowedDir)) {
    try {
      const cfgOps = {};
      if (remaining.external_dir_added && remaining.external_dir_value) {
        cfgOps.externalDir = { action: 'remove', dir: remaining.external_dir_value, ownedValue: remaining.external_dir_value };
      }
      if (remaining.hooks.length) {
        cfgOps.hooks = { action: 'remove', ownedTuples: remaining.hooks };
      }
      if (Object.keys(cfgOps).length) {
        editHermesConfigFile(configFile, cfgOps, { hermesHome, env, dryRun });
      }
      if (effectiveFollowedDir) {
        editHermesConfigFile(configFile, { externalDir: { action: 'remove', dir: effectiveFollowedDir, ownedValue: effectiveFollowedDir } }, { hermesHome, env, dryRun });
      }
      remaining.external_dir_added = false;
      remaining.external_dir_value = null;
      delete remaining.followed_dir_added;
      delete remaining.followed_dir_value;
      remaining.hooks = [];
    } catch (e) {
      lastErr = wrapHermesError(e, { side: 'partial', configPath: configFile, home: hermesHome });
    }
  } else {
    remaining.external_dir_added = false;
    delete remaining.followed_dir_added;
    delete remaining.followed_dir_value;
    remaining.hooks = [];
  }

  // 2. Revoke gskills-owned allowlist approvals under Python flock
  if (remaining.approvals.length && fs.existsSync(allowlistFile)) {
    try {
      updateHermesAllowlist(
        allowlistFile,
        { mode: 'revoke', removeApprovals: remaining.approvals, dryRun },
        { hermesBin, env },
      );
      remaining.approvals = [];
    } catch (e) {
      lastErr ??= wrapHermesError(e, { side: 'partial', allowlistPath: allowlistFile, home: hermesHome });
    }
  } else {
    remaining.approvals = [];
  }

  // 3. Remove gskills-owned dirs from GBrain skills.resolver.per_harness.hermes.dirs
  if (gb && remaining.gbrain_resolver_dirs_added.length) {
    try {
      removeGbrainHermesDirs(gb, remaining.gbrain_resolver_dirs_added, { dryRun });
      remaining.gbrain_resolver_dirs_added = [];
    } catch (e) {
      lastErr ??= new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', 'Could not clean up ' + HERMES_DIRS + ': ' + e.message, { side: 'partial', cause: e });
    }
  } else if (!gb && remaining.gbrain_resolver_dirs_added.length) {
    // Keep remaining.gbrain_resolver_dirs_added whenever local gbrain is unavailable
    // so deferred retries never lose track of GBrain resolver dir cleanup.
  }

  const hasRemaining =
    remaining.external_dir_added ||
    Boolean(remaining.followed_dir_added) ||
    remaining.hooks.length > 0 ||
    remaining.approvals.length > 0 ||
    remaining.gbrain_resolver_dirs_added.length > 0;

  if (lastErr || hasRemaining) {
    return {
      ok: false,
      code: lastErr?.code ?? 'GSKILLS_HERMES_CONFIG_REFUSED',
      message: lastErr?.message ?? 'Hermes cleanup left remaining owned entries.',
      side: 'partial',
      retries: lastErr?.retries ?? 0,
      profile: rec.profile ?? inferProfileName(hermesHome, env),
      home: hermesHome,
      remaining_owned: remaining,
    };
  }
  return { ok: true, remaining_owned: remaining };
}

/**
 * Non-destructive structural rollback for Hermes shared files (config.yaml & shell-hooks-allowlist.json).
 * Fix #10: Distinguishes fresh install vs upgrade so rolling back an upgrade restores the previous
 * release's hook commands/wiring rather than dismantling Hermes hooks, while preserving any later user edits.
 */
export function rollbackHermesStructural(paths, hermesTx, { dryRun = false, log = () => {}, env = process.env, gb = null } = {}) {
  if (!hermesTx || !hermesTx.home) return { rolledBack: false };
  const hermesHome = hermesTx.home;
  const configFile = hermesTx.config_file ?? path.join(hermesHome, 'config.yaml');
  const allowlistFile = hermesTx.allowlist_file ?? path.join(hermesHome, 'shell-hooks-allowlist.json');
  const hermesBin = which('hermes', env);
  const after = hermesTx.after ?? {};

  if (hermesTx.mode === 'upgrade') {
    if (dryRun) {
      log('  would structurally restore previous Hermes hook wiring in ' + configFile + ' (preserving later edits)');
      return { rolledBack: true, mode: 'upgrade' };
    }
    const priorHooks = Array.isArray(hermesTx.hooks) ? hermesTx.hooks : [];
    const afterHooks = Array.isArray(after.hooks) ? after.hooks : [];
    const restoreConfigOps = {};
    if (after.external_dir_removed && after.external_dir_removed_value) {
      restoreConfigOps.externalDir = { action: 'add', dir: after.external_dir_removed_value };
    } else if (after.external_dir_added && after.external_dir_value && !hermesTx.external_dir_added) {
      restoreConfigOps.externalDir = { action: 'remove', dir: after.external_dir_value, ownedValue: after.external_dir_value };
    }
    if (priorHooks.length > 0) {
      restoreConfigOps.hooks = {
        action: 'set',
        hooks: priorHooks,
        ownedTuples: [...afterHooks, ...priorHooks],
        appDir: paths.app,
      };
    } else if (afterHooks.length > 0) {
      restoreConfigOps.hooks = { action: 'remove', ownedTuples: afterHooks, appDir: paths.app };
    }
    if (Object.keys(restoreConfigOps).length && fs.existsSync(configFile)) {
      try {
        editHermesConfigFile(configFile, restoreConfigOps, { hermesHome, env });
      } catch (e) {
        // When rolling back a standalone -> GBrain link where GBrain now owns hooks: inside its marker block,
        // keep the transaction journal intact and fail closed instead of silently discarding rollback state.
        if (e instanceof HermesYamlError && e.code === 'GSKILLS_HERMES_CONFIG_UNSUPPORTED' && after.gbrain_coexistence === 'gbrain-split') {
          throw new GskillsError(
            'GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT',
            'Cannot restore standalone Hermes hooks because GBrain owns hooks: inside # gbrain:turn-rule:begin/end in ' + configFile + '. Your rollback transaction was kept intact so you can retry after removing GBrain\'s marker block.',
            {
              side: 'partial',
              retries: 0,
              cause: e,
              fix: 'Run "gbrain setup hermes --remove" to remove GBrain\'s marker block from ' + configFile + ', then re-run install.mjs --rollback',
              context: { config: configFile, home: hermesHome },
            },
          );
        }
        throw e;
      }
    }
    if (fs.existsSync(configFile)) {
      if (after.followed_dir_removed && after.followed_dir_removed_value) {
        editHermesConfigFile(configFile, { externalDir: { action: 'add', dir: after.followed_dir_removed_value } }, { hermesHome, env });
      } else if (after.followed_dir_added_in_run && after.followed_dir_added_value && !hermesTx.followed_dir_added) {
        editHermesConfigFile(configFile, { externalDir: { action: 'remove', dir: after.followed_dir_added_value, ownedValue: after.followed_dir_added_value } }, { hermesHome, env });
      }
    }
    const liveBefore = Array.isArray(hermesTx.live_approvals_before)
      ? hermesTx.live_approvals_before
      : (Array.isArray(hermesTx.approvals) ? hermesTx.approvals : []);
    const afterApprovals = Array.isArray(after.approvals) ? after.approvals : [];
    if ((liveBefore.length || afterApprovals.length) && fs.existsSync(allowlistFile)) {
      // Check post-upgrade user revocations ATOMICALLY inside the held Python flock!
      if (liveBefore.length) {
        updateHermesAllowlist(
          allowlistFile,
          { mode: 'approve', approvals: liveBefore, pruneApprovals: afterApprovals, forceApprove: true, respectLiveRevocationsOf: afterApprovals },
          { hermesBin, env },
        );
      } else if (afterApprovals.length) {
        updateHermesAllowlist(allowlistFile, { mode: 'revoke', removeApprovals: afterApprovals }, { hermesBin, env });
      }
    }
    return { rolledBack: true, mode: 'upgrade' };
  }

  // Fresh install (or A->B profile rebind) rollback: structurally remove ONLY entries added by this install
  if (dryRun) {
    log('  would structurally remove gskills-added entries from ' + configFile + ' and ' + allowlistFile + ' (preserving later edits)');
    return { rolledBack: true, mode: 'fresh' };
  }
  const removeRes = removeHermesOwned(
    {
      home: hermesHome,
      profile: hermesTx.profile,
      config_file: configFile,
      allowlist_file: allowlistFile,
      gbrain_coexistence: after.gbrain_coexistence,
      owned: {
        external_dir_added: Boolean(after.external_dir_added),
        external_dir_value: after.external_dir_value,
        ...(after.followed_dir_added ? { followed_dir_added: true, followed_dir_value: after.followed_dir_value } : { followed_dir_added: false }),
        hooks: after.hooks ?? [],
        approvals: after.approvals ?? [],
        gbrain_resolver_dirs_added: after.gbrain_resolver_dirs_added ?? [],
      },
    },
    { env, hermesBin, gb, followedDir: after.followed_dir_added ? (after.followed_dir_value ?? null) : null },
  );
  if (!removeRes.ok) {
    throw new GskillsError(removeRes.code, 'Could not structurally roll back Hermes config: ' + removeRes.message, {
      side: 'partial',
      fix: 'Fix the Hermes file issue and re-run install.mjs --rollback',
    });
  }
  // If this was an A->B profile rebind that dismantled A, restore A's prior wiring cleanly
  if (hermesTx.rebound_from?.home) {
    const prev = hermesTx.rebound_from;
    const prevCfg = prev.config_file ?? path.join(prev.home, 'config.yaml');
    const prevAl = prev.allowlist_file ?? path.join(prev.home, 'shell-hooks-allowlist.json');
    const ops = {};
    if (prev.external_dir_added && prev.external_dir_value) {
      ops.externalDir = { action: 'add', dir: prev.external_dir_value };
    }
    if (Array.isArray(prev.hooks) && prev.hooks.length) {
      ops.hooks = { action: 'set', hooks: prev.hooks, ownedTuples: prev.hooks, appDir: paths.app };
    }
    if (Object.keys(ops).length && fs.existsSync(prev.home)) {
      editHermesConfigFile(prevCfg, ops, { hermesHome: prev.home, env });
    }
    if (prev.followed_dir && fs.existsSync(prev.followed_dir) && fs.existsSync(prevCfg)) {
      editHermesConfigFile(prevCfg, { externalDir: { action: 'add', dir: prev.followed_dir } }, { hermesHome: prev.home, env });
    }
    if (Array.isArray(prev.live_approvals_before) && prev.live_approvals_before.length && fs.existsSync(prev.home)) {
      updateHermesAllowlist(prevAl, { mode: 'approve', approvals: prev.live_approvals_before, forceApprove: true }, { hermesBin, env });
    }
  }
  return { rolledBack: true, mode: 'fresh' };
}

/** Read recent bounded hook errors from ~/.gskills/logs/hook-errors.jsonl (read-only). */
export function readRecentHookErrors(gskillsHome, limit = 10) {
  const file = path.join(gskillsHome, 'logs', 'hook-errors.jsonl');
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return [];
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try { return JSON.parse(l); } catch { return { raw: l.slice(0, 200) }; }
    });
  } catch {
    return [];
  }
}

/** Parse read-only `hermes hooks list` output (NEVER runs `hermes hooks doctor`!). */
export function probeHermesHooksList(hermesBin, hermesHome, env = process.env) {
  if (!hermesBin) return { available: false, output: null, listed: [] };
  const r = run(hermesBin, ['hooks', 'list'], { env: { ...env, HERMES_HOME: hermesHome }, timeout: 15_000 });
  if (r.status !== 0) return { available: false, error: (r.stderr || r.stdout || 'exit ' + r.status).trim().slice(0, 200), listed: [] };
  const out = r.stdout;
  const listed = [];
  let curEvent = null;
  for (const line of out.split(/\r?\n/)) {
    const ev = /^\s*\[([a-z_]+)\]\s*$/.exec(line);
    if (ev) { curEvent = ev[1]; continue; }
    const item = /^\s*-\s+(.+?)\s+\(timeout=\d+s,\s*(✓ allowed|✗ not allowlisted)\)/.exec(line);
    if (item && curEvent) {
      listed.push({ event: curEvent, command: item[1], approved: item[2].includes('allowed') });
    }
  }
  return { available: true, listed, hasNoHooksMsg: /No shell hooks/i.test(out) };
}

/**
 * Passive, 100% READ-ONLY Hermes health diagnostics for `gskills doctor` and `gskills status`.
 * Fix #7: NEVER invokes `hermes hooks doctor` (which executes every approved user hook on the machine).
 */
/**
 * Refreshes script_mtime_at_approval for gskills-owned Hermes hook approvals
 * under Hermes's POSIX flock after a runtime generation swap, strictly
 * respecting any hook approvals the user previously revoked.
 */
export function refreshHermesHookAllowlistMtimes(paths, state, env = process.env) {
  const rec = state?.harnesses?.hermes;
  if (!rec || !rec.home || rec.discovery_only || rec.gbrain_coexistence === 'gbrain-split') {
    return { skipped: true, refreshed: 0 };
  }
  const allowlistFile = rec.allowlist_file ?? path.join(rec.home, 'shell-hooks-allowlist.json');
  const ownedApprovals = Array.isArray(rec.owned?.approvals) ? rec.owned.approvals : [];
  if (!ownedApprovals.length || !fs.existsSync(allowlistFile)) {
    return { skipped: true, refreshed: 0 };
  }
  const al = inspectHermesAllowlist(allowlistFile);
  if (!al.valid) {
    return { skipped: false, ok: false, code: al.error?.code ?? 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: al.error?.message ?? 'invalid allowlist' };
  }
  const staleOwned = ownedApprovals.filter((t) => {
    const live = al.approvals.find((a) => a.event === t.event && a.command === t.command);
    return live && !isHermesApprovalMtimeFresh(live, env);
  });
  if (!staleOwned.length) {
    return { skipped: false, ok: true, refreshed: 0 };
  }
  const hermesBin = which('hermes', env);
  try {
    const res = updateHermesAllowlist(
      allowlistFile,
      {
        mode: 'approve',
        isUpgrade: true,
        approvals: ownedApprovals,
        priorOwned: ownedApprovals,
      },
      { hermesBin, env },
    );
    return { skipped: false, ok: true, refreshed: res.refreshed?.length ?? 0, changed: Boolean(res.changed) };
  } catch (e) {
    return { skipped: false, ok: false, code: e?.code ?? 'GSKILLS_HOOKS_FAILED', message: e?.message ?? String(e) };
  }
}

export function inspectHermesHealth(paths, state, env = process.env) {
  const rec = state?.harnesses?.hermes;
  if (!rec) return null;
  const hermesHome = rec.home ?? resolveHermesTarget({ env }).home;
  const configFile = rec.config_file ?? path.join(hermesHome, 'config.yaml');
  const allowlistFile = rec.allowlist_file ?? path.join(hermesHome, 'shell-hooks-allowlist.json');

  const active = detectActiveHermesProfile(env);
  const activeProfileMatch = path.resolve(active.home) === path.resolve(hermesHome);
  const activeProfileRemediation = activeProfileMatch
    ? null
    : 'install.mjs --harness hermes ' + (active.profile && active.profile !== 'custom' ? '--hermes-profile ' + shellQuote(active.profile) : '--hermes-home ' + shellQuote(active.home));

  const managed = checkHermesManagedConfig(hermesHome, { env });
  const cfg = inspectHermesConfig(configFile, { hermesHome, env, appDir: paths.app });
  const al = inspectHermesAllowlist(allowlistFile);

  const skillsResolved = resolveHermesPath(paths.skills, hermesHome, env);
  const externalDirPresent = cfg.valid && cfg.externalDirs.some((d) => d.resolved === skillsResolved);

  const isSplit = rec.gbrain_coexistence === 'gbrain-split';
  const preHook = cfg.valid ? cfg.hooks.find((h) => h.event === 'pre_llm_call' && (isSplit ? (h.isGbrainResolver || h.insideGbrainMarker) : h.isGskills)) : null;
  const postHook = cfg.valid ? cfg.hooks.find((h) => h.event === 'post_tool_call' && h.isGskills) : null;

  const allowEntry = (ev, cmd) => al.valid ? al.approvals.find((a) => a.event === ev && a.command === cmd) ?? null : null;
  const preEntry = preHook ? allowEntry('pre_llm_call', preHook.command) : null;
  const postEntry = postHook ? allowEntry('post_tool_call', postHook.command) : null;

  const revokedSet = new Set((rec.owned?.revoked_by_user ?? []).map((r) => r.event));
  const autoAccept = cfg.valid && cfg.hooksAutoAccept;
  const preMtimeFresh = preEntry ? isHermesApprovalMtimeFresh(preEntry, env) : true;
  const postMtimeFresh = postEntry ? isHermesApprovalMtimeFresh(postEntry, env) : true;
  const preAllowStatus = !preHook
    ? (rec.hooks_disabled ? 'disabled' : 'missing')
    : autoAccept
      ? 'approved'
      : preEntry
        ? (preMtimeFresh ? 'approved' : 'stale_approval')
        : revokedSet.has('pre_llm_call')
          ? 'revoked_by_user'
          : 'unapproved';
  const postAllowStatus = isSplit
    ? 'gbrain-split-deferred'
    : rec.hooks_disabled
      ? 'disabled'
      : !postHook
        ? 'missing'
        : autoAccept
          ? 'approved'
          : postEntry
            ? (postMtimeFresh ? 'approved' : 'stale_approval')
            : revokedSet.has('post_tool_call')
              ? 'revoked_by_user'
              : 'unapproved';

  const collisions = scanHermesCollisions(hermesHome, paths.skills, {
    configFile,
    env,
    candidateNames: Object.keys(state?.skills ?? {}),
  });

  // Check digest drift in ~/.gskills/skills (e.g. Hermes built-in skill_manage editing external_dirs)
  const skillDrift = [];
  for (const [name, srec] of Object.entries(state?.skills ?? {})) {
    const dir = path.join(paths.skills, name);
    if (!fs.existsSync(dir)) continue;
    const actual = treeDigest(hashTree(dir, { markLinks: true }));
    if (srec?.digest && actual !== srec.digest) skillDrift.push(name);
  }

  const det = detectHermes(env);
  const hooksListProbe = det.status === 'ok' ? probeHermesHooksList(det.bin, hermesHome, env) : { available: false, listed: [] };
  const recentHookErrors = readRecentHookErrors(paths.gskills, 10);

  const resolverOnly = Boolean(rec.resolver_only);
  const problems = [];
  if (!cfg.valid) problems.push({ code: cfg.error?.code ?? 'GSKILLS_HERMES_CONFIG_REFUSED', message: cfg.error?.message ?? 'Hermes config.yaml is invalid.' });
  if (!al.valid) problems.push({ code: al.error?.code ?? 'GSKILLS_HERMES_ALLOWLIST_REFUSED', message: al.error?.message ?? 'Hermes allowlist is invalid.' });
  if (!resolverOnly && !externalDirPresent) problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: paths.skills + ' is missing from skills.external_dirs in ' + configFile + '.' });
  if (isSplit && !rec.hooks_disabled) {
    if (!preHook) {
      problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'GBrain pre_llm_call hook is missing from ' + configFile + '.' });
    } else if (preAllowStatus === 'stale_approval') {
      problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'GBrain pre_llm_call hook approval in ' + allowlistFile + ' is stale (script mtime changed).' });
    }
  } else if (!isSplit && !rec.hooks_disabled) {
    if (!preHook) problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'gskills pre_llm_call hook is missing from ' + configFile + '.' });
    else if (preAllowStatus === 'unapproved') problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'gskills pre_llm_call hook is not approved in ' + allowlistFile + '.' });
    else if (preAllowStatus === 'stale_approval') problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'gskills pre_llm_call hook approval in ' + allowlistFile + ' is stale (dispatcher script changed on disk); re-run install.mjs --harness hermes.' });
    if (!postHook) problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'gskills post_tool_call hook is missing from ' + configFile + '.' });
    else if (postAllowStatus === 'unapproved') problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'gskills post_tool_call hook is not approved in ' + allowlistFile + '.' });
    else if (postAllowStatus === 'stale_approval') problems.push({ code: 'GSKILLS_DOCTOR_HERMES', message: 'gskills post_tool_call hook approval in ' + allowlistFile + ' is stale (dispatcher script changed on disk); re-run install.mjs --harness hermes.' });
  }
  if (rec.deferred_cleanup) {
    problems.push({ code: rec.deferred_cleanup.code ?? 'GSKILLS_DOCTOR_HERMES', message: 'Deferred Hermes cleanup pending for ' + rec.deferred_cleanup.home + '.' });
  }

  const safeMode = /^(1|true|yes|on)$/i.test(String(env.HERMES_SAFE_MODE ?? '').trim());
  const warnings = [];
  if (safeMode) warnings.push({ code: 'HERMES_SAFE_MODE', message: 'HERMES_SAFE_MODE is set; Hermes disables all shell hooks in this environment.' });
  if (isSplit && !rec.hooks_disabled && preHook && preAllowStatus === 'unapproved') {
    warnings.push({ code: 'HERMES_GBRAIN_HOOK_UNAPPROVED', message: 'GBrain pre_llm_call hook in ' + configFile + ' is not yet approved in ' + allowlistFile + '; approve it at your next interactive Hermes prompt.' });
  }
  if (!activeProfileMatch) warnings.push({ code: 'HERMES_PROFILE_MISMATCH', message: 'Installed Hermes profile (' + hermesHome + ') differs from active profile (' + active.home + '). To rebind: ' + activeProfileRemediation });
  if (revokedSet.size) warnings.push({ code: 'HERMES_HOOK_REVOKED', message: 'Previously user-revoked gskills hooks (' + [...revokedSet].join(', ') + ') are respected; re-approve with: install.mjs --harness hermes --approve-hooks' });
  if (collisions.shadowed.length) warnings.push({ code: 'HERMES_SKILLS_SHADOWED', message: collisions.shadowed.length + ' gskills skill(s) shadowed by local Hermes skills: ' + collisions.shadowed.slice(0, 8).join(', ') });
  if (resolverOnly && externalDirPresent) warnings.push({ code: 'HERMES_EXTERNAL_DIR_IN_RESOLVER_ONLY', message: paths.skills + ' is listed in skills.external_dirs while Hermes is in --resolver-only mode (adds startup catalog tokens); re-run install.mjs --harness hermes --resolver-only to remove it.' });
  if (skillDrift.length) warnings.push({ code: 'HERMES_SKILL_DRIFT', message: skillDrift.length + ' installed skill(s) edited on disk (for example by Hermes skill_manage): ' + skillDrift.slice(0, 8).join(', ') });
  const mode = rec.gbrain_coexistence ?? 'standalone';
  const discoveryOnly = Boolean(rec.hooks_disabled);
  const hooksWired = isSplit ? Boolean(preHook) : discoveryOnly ? false : Boolean(preHook && postHook);
  const allowlistApproved = isSplit
    ? preAllowStatus === 'approved'
    : discoveryOnly
      ? false
      : (preAllowStatus === 'approved' && postAllowStatus === 'approved');

  return {
    status: problems.length === 0 ? 'ok' : 'mismatch',
    cli_version: det.version,
    home: hermesHome,
    profile: rec.profile ?? inferProfileName(hermesHome, env),
    config_file: configFile,
    allowlist_file: allowlistFile,
    mode,
    resolver_only: resolverOnly,
    discovery_only: discoveryOnly,
    external_dirs_present: externalDirPresent,
    hooks_wired: hooksWired,
    allowlist_approved: allowlistApproved,
    revoked_by_user: [...revokedSet],
    hooks_auto_accept: autoAccept,
    safe_mode: safeMode,
    active_profile_match: activeProfileMatch,
    ...(activeProfileRemediation ? { active_profile_remediation: activeProfileRemediation, active_profile_home: active.home } : {}),
    managed_overlay: managed.managed ? { managed: true, reason: managed.reason, file: managed.managedFile ?? null, locked_keys: managed.lockedKeys ?? [] } : { managed: false },
    external_dir: resolverOnly ? (externalDirPresent ? 'present' : 'omitted') : (externalDirPresent ? 'ok' : 'missing'),
    pre_llm_call_config: preHook ? 'present' : (isSplit ? 'gbrain-managed' : discoveryOnly ? 'disabled' : 'missing'),
    pre_llm_call_allowlist: preAllowStatus,
    post_tool_call_config: isSplit ? 'gbrain-split-deferred' : discoveryOnly ? 'disabled' : postHook ? 'present' : 'missing',
    post_tool_call_allowlist: postAllowStatus,
    gbrain_coexistence: mode,
    shadowed_skills: collisions.shadowed,
    ambiguous_skills: collisions.ambiguous,
    skill_drift: skillDrift,
    recent_hook_errors: recentHookErrors,
    hooks_list_read_only: hooksListProbe.available ? { checked: true, count: hooksListProbe.listed.length } : { checked: false },
    deferred_cleanup: rec.deferred_cleanup ?? null,
    warnings,
    problems,
  };
}
