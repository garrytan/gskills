import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillIndex, catalogStatus, gskillsStateRoot } from '../core/resolver.js';
import { standaloneDirs } from '../follow/follows.mjs';
import { catalogFor, resolverSourceFor } from './harnesses.mjs';
import { unfinishedError } from './install-run.mjs';
import { lockHeld, lockHolder, procStartTime } from './lock-holder.mjs';
import { hasLocalGbrain, isRemoteProfile, usesLocalResolver } from './profile.mjs';
import { gskillsPaths, homeCommand, readJson, readRegularFileBounded, sha256, writeJson } from './util.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function resolveBundledAppDir(paths) {
  if (paths?.app && fs.existsSync(path.join(paths.app, 'skills'))) return paths.app;
  if (fs.existsSync(path.join(REPO_ROOT, 'skills'))) return REPO_ROOT;
  return null;
}

/**
 * Compute explicit bundled-skills trust allowlist (verified package roots +
 * exact SKILL.md SHA-256 digests from the installed release / app bundle).
 * Never falls back to trusting arbitrary user-dropped or project directories.
 */
export function collectBundledSkillsTrust(paths) {
  const appDir = resolveBundledAppDir(paths);
  if (!appDir) return undefined;
  const appSkillsDir = path.join(appDir, 'skills');
  const roots = [];
  const addRoot = (dir) => {
    if (!dir) return;
    try {
      const rp = fs.realpathSync(dir);
      if (!roots.includes(rp)) roots.push(rp);
    } catch {}
  };
  addRoot(appSkillsDir);
  if (paths?.skills) addRoot(paths.skills);
  if (paths?.claude) addRoot(path.join(paths.claude, 'skills'));
  if (paths?.codex) addRoot(path.join(paths.codex, 'skills'));
  if (paths?.hermes) addRoot(path.join(paths.hermes, 'skills'));
  if (paths?.geminiSkills) addRoot(paths.geminiSkills);
  if (paths?.museSkills) addRoot(paths.museSkills);
  if (paths?.piSkills) addRoot(paths.piSkills);
  const skillSha256 = {};
  try {
    const entries = fs.readdirSync(appSkillsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
      const mdPath = path.join(appSkillsDir, ent.name, 'SKILL.md');
      const lst = fs.lstatSync(mdPath, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
      try {
        skillSha256[ent.name] = sha256(fs.readFileSync(mdPath));
      } catch {}
    }
  } catch {}
  if (roots.length === 0 || Object.keys(skillSha256).length === 0) return undefined;
  return { roots, skillSha256 };
}

/** Load bundled opt-in-sets.json descriptor from installed app dir (or repo fallback). */
export function loadOptInSetsDescriptor(paths) {
  const appDir = resolveBundledAppDir(paths);
  if (!appDir) return undefined;
  const file = path.join(appDir, 'opt-in-sets.json');
  const res = readRegularFileBounded(file, { maxBytes: 512 * 1024, encoding: 'utf8' });
  if (!res.ok) return undefined;
  try {
    const parsed = JSON.parse(res.text);
    if (parsed && typeof parsed === 'object' && parsed.schema_version === 1 && Array.isArray(parsed.sets)) {
      return parsed;
    }
  } catch {}
  return undefined;
}

function skipDeadEndSetAddForState(state) {
  if (!state || typeof state !== 'object') return false;
  if (isRemoteProfile(state)) {
    const caps = state.remote_capabilities;
    if (!caps || caps.mode === 'host_only' || caps.capabilities_status === 'missing') return true;
  }
  const harnesses = Object.keys(state.harnesses ?? {});
  if (harnesses.length > 0 && harnesses.every((h) => h === 'grok-bot') && !hasLocalGbrain(state)) {
    return true;
  }
  return false;
}

/** Build profile-aware opt-in set install commands (suppressed when skipDeadEndSetAdd applies). */
export function buildOptInSetCommands(descriptor, paths, state, env = process.env) {
  if (!descriptor?.sets?.length) return undefined;
  if (skipDeadEndSetAddForState(state)) return undefined;
  const cmds = {};
  for (const entry of descriptor.sets) {
    if (!entry || typeof entry.set !== 'string' || !entry.set) continue;
    cmds[entry.set] = {
      command: homeCommand(paths, env, 'add ' + entry.set + ' --yes'),
      previewCommand: homeCommand(paths, env, 'add ' + entry.set + ' --dry-run'),
    };
  }
  return Object.keys(cmds).length ? cmds : undefined;
}

export const SESSION_BUDGET = 8000;
export const LOCAL_RESOLVER_FILES = ['config.json', 'skill-activated.json', 'skill-surfaced.json',
  'skill-index/claude-code-plugins', 'skill-index/claude-code-user', 'skill-index/codex-user', 'skill-index/hermes-user',
  'skill-index/gemini-user', 'skill-index/gskills-pi-user', 'skill-index/muse-user', 'skill-index/openclaw-user',
  'skill-index/logs', 'skill-index/sessions',
  'skill-index/router-spend.json', 'skill-index/router-reservations.json', 'lib-bundles'];

export function linkedEnvironment(env, linking = false) {
  const res = readRegularFileBounded(gskillsPaths(env).state, { maxBytes: 4 << 20, encoding: 'utf8' });
  if (!res.ok) return env;
  let state;
  try { state = JSON.parse(res.text); } catch { return env; }
  if (!state || typeof state !== 'object' || Array.isArray(state)) return env;
  if (!hasLocalGbrain(state) || state.harnesses?.openclaw) return env;
  const root = typeof state.resolver_state_root === 'string' ? state.resolver_state_root.trim() : '';
  if (!root) return env;
  if (linking && env.GBRAIN_HOME?.trim()) return env;
  return { ...env, GBRAIN_HOME: path.dirname(root) };
}

export function resolverRuntime(paths, state, env = process.env, harness = null) {
  const hRec = harness ? state?.harnesses?.[harness] : null;
  const forceLocalRoot =
    (harness === 'hermes' && hRec?.gbrain_coexistence === 'gbrain-fallback') ||
    harness === 'pi' ||
    harness === 'gemini' ||
    (harness === 'openclaw' && (Boolean(hRec?.resolver_only) || usesLocalResolver(state))) ||
    (harness === 'muse' && Boolean(hRec?.resolver_only)) ||
    (harness === 'claude-code' && Boolean(hRec?.resolver_only));
  const root = forceLocalRoot
    ? (usesLocalResolver(state) && state.resolver_state_root ? state.resolver_state_root : gskillsStateRoot(env, paths.home))
    : (state.resolver_state_root ?? (usesLocalResolver(state) ? gskillsStateRoot(env, paths.home) : paths.gbrainDir));
  const hermesRec = state.harnesses?.hermes;
  const hermesHome = hermesRec?.home ?? paths.hermes;
  const hermesActivationObservable = hermesRec ? (hermesRec.gbrain_coexistence !== 'gbrain-split' && !hermesRec.hooks_disabled) : undefined;
  const hermesPathRouted = Boolean(hermesRec?.resolver_only);
  const pathRouted =
    harness === 'gemini' ||
    harness === 'muse' ||
    harness === 'pi' ||
    Boolean(hRec?.resolver_only);
  const bundledSkillsTrust = collectBundledSkillsTrust(paths);
  const optInSetsDescriptor = loadOptInSetsDescriptor(paths);
  const installedSets = Array.isArray(state?.sets) ? [...new Set(['default', ...state.sets])] : ['default'];
  const optInSetCommands = buildOptInSetCommands(optInSetsDescriptor, paths, state, env);
  return {
    hostId: 'gskills', hostVersion: state.gskills_version ?? '0.0.0',
    rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'],
    ...(hermesActivationObservable !== undefined ? { hermesActivationObservable } : {}),
    ...(hermesPathRouted ? { hermesPathRouted: true } : {}),
    ...(pathRouted ? { pathRouted: true } : {}),
    ...(bundledSkillsTrust ? { bundledSkillsTrust } : {}),
    ...(optInSetsDescriptor ? { optInSetsDescriptor } : {}),
    installedSets,
    ...(optInSetCommands ? { optInSetCommands } : {}),
    paths: {
      stateRoot: root, configFile: path.join(root, 'config.json'),
      claudeUserSettings: paths.claudeSettings, claudeManagedSettings: [paths.claudeManagedSettings],
      claudeUserSkillsDir: path.join(paths.claude, 'skills'),
      codexHooksFile: paths.codexHooks, codexConfigFile: paths.codexConfig,
      codexManagedHooks: [process.platform === 'darwin' ? '/Library/Application Support/Codex/hooks.json' : '/etc/codex/hooks.json'],
      ...(hermesHome ? {
        hermesConfigFile: hermesRec?.config_file ?? path.join(hermesHome, 'config.yaml'),
        hermesAllowlistFile: hermesRec?.allowlist_file ?? path.join(hermesHome, 'shell-hooks-allowlist.json'),
        hermesSkillsDir: path.join(hermesHome, 'skills'),
      } : {}),
      ...(paths.geminiSettings ? { geminiSettingsFile: paths.geminiSettings } : {}),
      ...(paths.geminiSkills ? { geminiSkillsDir: paths.geminiSkills } : {}),
      ...(paths.museSettings ? { museSettingsFile: paths.museSettings } : {}),
      ...(paths.museSkills ? { museSkillsDir: paths.museSkills } : {}),
      ...(paths.piExtensionsDir ? { piExtensionsDir: paths.piExtensionsDir } : {}),
      ...(paths.piSkills ? { piSkillsDir: paths.piSkills } : {}),
    },
  };
}

export function configureStandalone(runtime, state, plan) {
  const file = runtime.paths.configFile;
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) !== state.standalone_config_digest) state.keep_resolver_config = true;
  const doc = readJson(file, {});
  const r = ((doc.skills ??= {}).resolver ??= {});
  r.enabled = true;
  r.harnesses = Object.keys(state.harnesses);
  r.session_token_budget ??= SESSION_BUDGET;
  if (state.harnesses?.openclaw?.resolver_only) {
    const per = (r.per_harness ??= {});
    const ocCfg = (per.openclaw ??= {});
    if (ocCfg.compose_max_children === undefined) ocCfg.compose_max_children = 4;
  }
  r.pins ??= {};
  for (const [h, pins] of Object.entries(plan.pins)) {
    const catalog = state.harnesses[h]?.catalog ?? catalogFor(h, state);
    if (!catalog) continue;
    const managed = new Set([...(state.pins?.[h] ?? []), ...pins].map((p) => p.id));
    const others = (r.pins[catalog] ?? []).filter((p) => !managed.has(p.name));
    r.pins[catalog] = [...others, ...pins.map(({ id: name, line }) => ({ name, line }))];
  }
  writeJson(file, doc, 0o600);
  state.standalone_config_digest = sha256(fs.readFileSync(file));
}

export async function indexStandalone(paths, state, harness, dirs, env) {
  const opts = { runtime: resolverRuntime(paths, state, env, harness), env };
  const catalog = state.harnesses[harness]?.catalog ?? catalogFor(harness, state);
  const src = resolverSourceFor(harness, paths, dirs, state);
  if (!catalog || !src) throw new Error('Harness ' + harness + ' does not support a standalone resolver catalog.');
  await buildSkillIndex({ catalog, harness, ...src }, opts);
  const status = await catalogStatus(catalog, opts);
  if (!status.fresh || !status.index_verified) throw new Error('The local ' + catalog + ' index is not current.');
  return status;
}

const BUNDLE_HASH_RE = /^[0-9a-f]{64}$/;
const REQUIRED_BUNDLE_ENTRIES = ['resolver.js', 'inproc-worker.js', 'inproc-entry.js'];

function collectBundleFiles(coreDir) {
  const st = fs.lstatSync(coreDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('Core bundle source is not a readable directory: ' + coreDir);
  }
  const entries = fs.readdirSync(coreDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const ent of entries) {
    const full = path.join(coreDir, ent.name);
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink() || !lst.isFile()) continue;
    const bytes = fs.readFileSync(full);
    files.push({ name: ent.name, bytes });
  }
  for (const req of REQUIRED_BUNDLE_ENTRIES) {
    if (!files.some((f) => f.name === req)) {
      throw new Error('Core bundle source is missing required entrypoint "' + req + '": ' + coreDir);
    }
  }
  const manifest = files.map((f) => f.name + '\0' + sha256(f.bytes)).join('\n');
  const digest = sha256(manifest);
  return { files, digest };
}

/**
 * Stage a content-addressed copy of lib/core/ (resolver.js, inproc-worker.js,
 * inproc-entry.js, plus all esbuild shared chunks) under
 * <GSKILLS_HOME>/lib-bundles/<sha256>/ (mode 0o644, dir 0o700).
 * Completely independent of app-generations/ so pruneGenerations never deletes
 * bundles loaded by live OpenClaw gateways or Pi sessions.
 */
export function verifyResolverBundle(paths, bundleSha, { requiredEntries = REQUIRED_BUNDLE_ENTRIES } = {}) {
  if (typeof bundleSha !== 'string' || !BUNDLE_HASH_RE.test(bundleSha)) return false;
  const bundlesRoot = paths.libBundles ?? path.join(paths.gskills, 'lib-bundles');
  const targetDir = path.join(bundlesRoot, bundleSha);
  const st = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  let entries;
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return false;
  }
  const files = [];
  for (const ent of entries) {
    const full = path.join(targetDir, ent.name);
    const lst = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
    files.push({ name: ent.name, bytes: fs.readFileSync(full) });
  }
  for (const req of requiredEntries) {
    if (!files.some((f) => f.name === req)) return false;
  }
  const digest = sha256(files.map((f) => f.name + '\0' + sha256(f.bytes)).join('\n'));
  return digest === bundleSha;
}

export function ensureResolverBundle(paths, { coreDir = path.join(paths.app, 'lib', 'core') } = {}) {
  const bundlesRoot = paths.libBundles ?? path.join(paths.gskills, 'lib-bundles');
  const { files, digest } = collectBundleFiles(coreDir);
  const targetDir = path.join(bundlesRoot, digest);
  const existing = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink() && existing.isDirectory()) {
    try {
      const verified = collectBundleFiles(targetDir);
      if (verified.digest === digest) {
        return { sha256: digest, dir: targetDir, reused: true };
      }
    } catch {}
  }
  fs.mkdirSync(bundlesRoot, { recursive: true, mode: 0o700 });
  const stageDir = path.join(bundlesRoot, '.stage-' + digest.slice(0, 12) + '-' + process.pid + '-' + randomBytes(4).toString('hex'));
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  try {
    for (const f of files) {
      const dst = path.join(stageDir, f.name);
      fs.writeFileSync(dst, f.bytes, { flag: 'wx', mode: 0o644 });
      try { fs.chmodSync(dst, 0o644); } catch {}
    }
    try {
      fs.renameSync(stageDir, targetDir);
    } catch (e) {
      if (e.code === 'EEXIST' || e.code === 'ENOTEMPTY' || e.code === 'EPERM') {
        let verified = null;
        try { verified = collectBundleFiles(targetDir); } catch {}
        if (verified && verified.digest === digest) {
          fs.rmSync(stageDir, { recursive: true, force: true });
          return { sha256: digest, dir: targetDir, reused: true };
        }
        // Corrupt existing dir under target hash: replace atomically via sibling backup
        const corruptDir = path.join(bundlesRoot, '.corrupt-' + process.pid + '-' + randomBytes(4).toString('hex'));
        fs.renameSync(targetDir, corruptDir);
        fs.renameSync(stageDir, targetDir);
        fs.rmSync(corruptDir, { recursive: true, force: true });
      } else {
        throw e;
      }
    }
  } catch (e) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw e;
  }
  return { sha256: digest, dir: targetDir, reused: false };
}

/**
 * Remove stale unreferenced <GSKILLS_HOME>/lib-bundles/<sha256>/ directories
 * while ALWAYS retaining EVERY hash referenced by active or live-gateway state
 * (including both newly staged bundle_sha256 and live_bundle_sha256 across
 * pending_restart, plus any explicit keepHashes).
 */
export function pruneResolverBundles(paths, { state = null, keepHashes = [] } = {}) {
  const bundlesRoot = paths.libBundles ?? path.join(paths.gskills, 'lib-bundles');
  const rootSt = fs.lstatSync(bundlesRoot, { throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return { kept: [], removed: [] };
  const liveState = state ?? readJson(paths.state, null);
  const keep = new Set();
  const addHash = (h) => {
    if (typeof h === 'string' && BUNDLE_HASH_RE.test(h)) keep.add(h);
  };
  for (const h of keepHashes) addHash(h);
  for (const map of [liveState?.harnesses, liveState?.pending_detach]) {
    for (const rec of Object.values(map ?? {})) {
      if (!rec || typeof rec !== 'object') continue;
      for (const key of ['bundle_sha256', 'live_bundle_sha256', 'previous_bundle_sha256']) {
        addHash(rec[key]);
      }
      if (Array.isArray(rec.retained_bundle_sha256s)) {
        for (const h of rec.retained_bundle_sha256s) addHash(h);
      }
      addHash(rec.staged_plugin_plan?.bundle_sha256);
    }
  }
  const kept = [];
  const removed = [];
  for (const ent of fs.readdirSync(bundlesRoot, { withFileTypes: true })) {
    const full = path.join(bundlesRoot, ent.name);
    const lst = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    if (!BUNDLE_HASH_RE.test(ent.name)) continue;
    if (keep.has(ent.name)) {
      kept.push(ent.name);
      continue;
    }
    fs.rmSync(full, { recursive: true, force: true });
    removed.push(ent.name);
  }
  return { kept: kept.sort(), removed: removed.sort() };
}

const IN_FLIGHT_LOCK_GRACE_MS = 5_000;

export function parseInstallLock(raw) {
  const lines = String(raw ?? '').trim().split('\n');
  const first = lines[0]?.trim() ?? '';
  const pid = /^\d+$/.test(first) ? Number(first) : NaN;
  const token = lines[1] ? lines[1].trim() : null;
  const start = lines[2]?.startsWith('start ') ? lines[2].slice(6).trim() : null;
  return { pid, token, start };
}

function makeLockReleaser(file, body, ownedDev, ownedIno, createdDir) {
  return () => {
    try {
      const curSt = fs.lstatSync(file);
      if (curSt.isSymbolicLink() || !curSt.isFile()) return;
      if (ownedIno !== null && (curSt.ino !== ownedIno || curSt.dev !== ownedDev)) return;
      if (fs.readFileSync(file, 'utf8') === body) fs.rmSync(file, { force: true });
    } catch {}
    if (createdDir) {
      try { fs.rmdirSync(createdDir); } catch {}
    }
  };
}

function tryCreateLockFile(file, body, createdDir) {
  fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
  let ownedIno = null;
  let ownedDev = null;
  try {
    const st = fs.lstatSync(file);
    ownedIno = st.ino;
    ownedDev = st.dev;
  } catch {}
  return makeLockReleaser(file, body, ownedDev, ownedIno, createdDir);
}

export function tryAcquireInstallLock(paths, { env = null, token = null, trackDirCreation = false, uniqueToken = false } = {}) {
  const handoffToken = typeof token === 'string' && token ? token : null;
  const inheritedToken = env?.GSKILLS_INSTALL_LOCK_TOKEN ? String(env.GSKILLS_INSTALL_LOCK_TOKEN).trim() : null;
  const file = path.join(paths.gskills, 'install.lock');
  const reapFile = file + '.reap';

  if (inheritedToken && fs.existsSync(file)) {
    try {
      const st = fs.lstatSync(file);
      if (!st.isSymbolicLink() && st.isFile()) {
        const { pid, token: heldToken, start: heldStart } = parseInstallLock(fs.readFileSync(file, 'utf8'));
        if (heldToken && heldToken === inheritedToken && lockHeld(pid, st.mtimeMs, heldStart)) {
          return { ok: true, release: () => {}, file };
        }
      }
    } catch {}
  }

  const createdDir = trackDirCreation && !fs.existsSync(paths.gskills) ? paths.gskills : null;
  try { fs.mkdirSync(paths.gskills, { recursive: true }); } catch (e) {
    if (trackDirCreation) throw e;
    return { ok: false, pid: NaN, file, error: e };
  }

  const ownToken = handoffToken ?? (uniqueToken ? randomBytes(12).toString('hex') : null);
  const start = procStartTime(process.pid);
  const body = String(process.pid) + '\n' + (ownToken || start ? (ownToken ?? '') + '\n' : '') + (start ? 'start ' + start + '\n' : '');

  for (let tries = 0; tries < 3; tries++) {
    try {
      return { ok: true, release: tryCreateLockFile(file, body, createdDir), file };
    } catch (e) {
      if (e.code !== 'EEXIST') {
        if (trackDirCreation) throw e;
        return { ok: false, pid: NaN, file, error: e };
      }
    }

    let origSt = null;
    let seen = null;
    try {
      origSt = fs.lstatSync(file);
      if (origSt.isSymbolicLink() || !origSt.isFile()) {
        return { ok: false, pid: NaN, file, invalid: true };
      }
      seen = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      if (trackDirCreation) throw e;
      return { ok: false, pid: NaN, file, error: e };
    }

    const { pid, token: heldToken, start: heldStart } = parseInstallLock(seen);
    if (inheritedToken && heldToken && heldToken === inheritedToken && lockHeld(pid, origSt.mtimeMs, heldStart)) {
      return { ok: true, release: () => {}, file };
    }
    if (!seen.trim() && Date.now() - origSt.mtimeMs < IN_FLIGHT_LOCK_GRACE_MS) {
      return { ok: false, pid, file, inFlight: true };
    }
    const holder = lockHolder(pid, origSt.mtimeMs, heldStart);
    if (holder !== 'ended') {
      return { ok: false, pid, file, holder };
    }

    const reapBody = String(process.pid) + '\n' + randomBytes(8).toString('hex') + '\n' + (start ? 'start ' + start + '\n' : '');
    let reapDev = null;
    let reapIno = null;
    try {
      fs.writeFileSync(reapFile, reapBody, { flag: 'wx', mode: 0o600 });
      try {
        const rSt = fs.lstatSync(reapFile);
        reapDev = rSt.dev;
        reapIno = rSt.ino;
      } catch {}
    } catch (re) {
      if (re.code !== 'EEXIST') return { ok: false, pid, file };
      try {
        const rSt = fs.lstatSync(reapFile);
        if (!rSt.isSymbolicLink() && rSt.isFile()) {
          const rSeen = fs.readFileSync(reapFile, 'utf8');
          const { pid: rPid, start: rStart } = parseInstallLock(rSeen);
          if (!lockHeld(rPid, rSt.mtimeMs, rStart) && Date.now() - rSt.mtimeMs >= IN_FLIGHT_LOCK_GRACE_MS) {
            const rCur = fs.lstatSync(reapFile);
            if (!rCur.isSymbolicLink() && rCur.isFile() && rCur.dev === rSt.dev && rCur.ino === rSt.ino && fs.readFileSync(reapFile, 'utf8') === rSeen) {
              fs.rmSync(reapFile, { force: true });
              continue;
            }
          }
        }
      } catch {}
      return { ok: false, pid, file };
    }

    let acquiredRelease = null;
    try {
      const curSt = fs.lstatSync(file);
      if (!curSt.isSymbolicLink() && curSt.isFile()) {
        const curSeen = fs.readFileSync(file, 'utf8');
        const curParsed = parseInstallLock(curSeen);
        const curInFlight = !curSeen.trim() && Date.now() - curSt.mtimeMs < IN_FLIGHT_LOCK_GRACE_MS;
        if (
          curSt.dev === origSt.dev &&
          curSt.ino === origSt.ino &&
          curSeen === seen &&
          !curInFlight &&
          !lockHeld(curParsed.pid, curSt.mtimeMs, curParsed.start)
        ) {
          fs.rmSync(file, { force: true });
          try {
            acquiredRelease = tryCreateLockFile(file, body, createdDir);
          } catch (ce) {
            if (ce.code !== 'EEXIST') throw ce;
          }
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') {
        if (trackDirCreation) throw e;
        return { ok: false, pid, file, error: e };
      }
    } finally {
      try {
        const rCur = fs.lstatSync(reapFile);
        if (!rCur.isSymbolicLink() && rCur.isFile() && (reapIno === null || (rCur.ino === reapIno && rCur.dev === reapDev)) && fs.readFileSync(reapFile, 'utf8') === reapBody) {
          fs.rmSync(reapFile, { force: true });
        }
      } catch {}
    }
    if (acquiredRelease) return { ok: true, release: acquiredRelease, file };
  }
  return { ok: false, pid: NaN, file };
}

// The install lock, or why it wasn't given: another command holds it, or the
// last install stopped part way and the caller doesn't run whenUnfinished.
export function tryNonBlockingLockDetailed(paths, env = process.env, { whenUnfinished = false } = {}) {
  const res = tryAcquireInstallLock(paths, { uniqueToken: true });
  if (!res.ok) return { ok: false, reason: 'locked', pid: res.pid, file: res.file };
  const error = whenUnfinished ? null : unfinishedError(paths);
  if (error) {
    res.release();
    return { ok: false, reason: 'unfinished', error };
  }
  return { ok: true, release: res.release };
}

export function tryNonBlockingLock(paths, env = process.env, opts = {}) {
  const res = tryNonBlockingLockDetailed(paths, env, opts);
  return res.ok ? res.release : null;
}

export async function reindexStandaloneCatalogs(paths, env = process.env, { lock = true, whenUnfinished = false } = {}) {
  const results = [];
  let release = null;
  if (lock) {
    const lk = tryNonBlockingLockDetailed(paths, env, { whenUnfinished });
    if (!lk.ok) {
      const stProbe = readJson(paths.state, null);
      for (const h of Object.keys(stProbe?.harnesses ?? {})) {
        const rec = stProbe.harnesses[h];
        if (!rec || rec.status === 'failed') continue;
        const isLocalHarness = (h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback') || Boolean(rec.resolver_only) || h === 'gemini' || h === 'pi';
        if (!isLocalHarness && !usesLocalResolver(stProbe)) continue;
        const catalog = rec.catalog ?? catalogFor(h, stProbe);
        if (!catalog) continue;
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: false,
          status: 'skipped',
          code: lk.error?.code ?? 'GSKILLS_LOCKED',
          error: lk.error?.message ?? 'install lock held by another gskills process',
          fix: lk.error?.fix ?? 'gskills skills index build --catalog ' + catalog,
        });
      }
      return results;
    }
    release = lk.release;
  }
  try {
    const st = readJson(paths.state, null);
    if (!st?.harnesses) return results;
    for (const h of Object.keys(st.harnesses)) {
      const rec = st.harnesses[h];
      if (!rec || rec.status === 'failed') continue;
      const isLocalHarness = (h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback') || Boolean(rec.resolver_only) || h === 'gemini' || h === 'pi';
      if (!isLocalHarness && !usesLocalResolver(st)) continue;
      const catalog = rec.catalog ?? catalogFor(h, st);
      if (!catalog) continue;
      const idxState = isLocalHarness ? { ...st, resolver_state_root: paths.gskills } : st;
      try {
        const status = await indexStandalone(paths, idxState, h, standaloneDirs(paths, env, h), env);
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: true,
          status: 'ok',
          skill_count: status.receipt?.skill_count ?? null,
        });
      } catch (e) {
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: false,
          status: 'stale',
          code: e.code ?? 'GSKILLS_REINDEX_FAILED',
          error: e.message,
          fix: 'gskills skills index build --catalog ' + catalog,
        });
      }
    }
    return results;
  } finally {
    if (release) release();
  }
}
