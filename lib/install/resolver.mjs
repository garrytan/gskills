import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildSkillIndex, catalogStatus, gskillsStateRoot } from '../core/resolver.js';
import { standaloneDirs } from '../follow/follows.mjs';
import { catalogFor, resolverSourceFor } from './harnesses.mjs';
import { hasLocalGbrain, usesLocalResolver } from './profile.mjs';
import { gskillsPaths, readJson, sha256, writeJson } from './util.mjs';

export const SESSION_BUDGET = 8000;
export const LOCAL_RESOLVER_FILES = ['config.json', 'skill-activated.json', 'skill-surfaced.json',
  'skill-index/claude-code-plugins', 'skill-index/codex-user', 'skill-index/hermes-user', 'skill-index/logs', 'skill-index/sessions',
  'skill-index/router-spend.json', 'skill-index/router-reservations.json'];

export function linkedEnvironment(env, linking = false) {
  let state;
  try { state = readJson(gskillsPaths(env).state, null); } catch { return env; }
  if (!hasLocalGbrain(state) || state.harnesses?.openclaw || !state.resolver_state_root) return env;
  if (linking && env.GBRAIN_HOME?.trim()) return env;
  return { ...env, GBRAIN_HOME: path.dirname(state.resolver_state_root) };
}

export function resolverRuntime(paths, state, env = process.env, harness = null) {
  const useLocalHermes = harness === 'hermes' && state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback';
  const root = useLocalHermes ? gskillsStateRoot(env, paths.home) : (state.resolver_state_root ?? (usesLocalResolver(state) ? gskillsStateRoot(env, paths.home) : paths.gbrainDir));
  const hermesRec = state.harnesses?.hermes;
  const hermesHome = hermesRec?.home ?? paths.hermes;
  const hermesActivationObservable = hermesRec ? (hermesRec.gbrain_coexistence !== 'gbrain-split' && !hermesRec.hooks_disabled) : undefined;
  const hermesPathRouted = Boolean(hermesRec?.resolver_only);
  return {
    hostId: 'gskills', hostVersion: state.gskills_version ?? '0.0.0',
    rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'],
    ...(hermesActivationObservable !== undefined ? { hermesActivationObservable } : {}),
    ...(hermesPathRouted ? { hermesPathRouted: true } : {}),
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
  r.pins ??= {};
  for (const [h, pins] of Object.entries(plan.pins)) {
    const catalog = state.harnesses[h]?.catalog ?? catalogFor(h);
    if (!catalog) continue;
    const managed = new Set([...(state.pins?.[h] ?? []), ...pins].map((p) => p.id));
    const others = (r.pins[catalog] ?? []).filter((p) => !managed.has(p.name));
    r.pins[catalog] = [...others, ...pins.map(({ id: name, line }) => ({ name, line }))];
  }
  writeJson(file, doc, 0o600);
  state.standalone_config_digest = sha256(fs.readFileSync(file));
}

export async function indexStandalone(paths, state, harness, dirs, env) {
  const opts = { runtime: resolverRuntime(paths, state, env), env };
  const catalog = state.harnesses[harness]?.catalog ?? catalogFor(harness);
  const src = resolverSourceFor(harness, paths, dirs);
  if (!catalog || !src) throw new Error('Harness ' + harness + ' does not support a standalone resolver catalog.');
  await buildSkillIndex({ catalog, harness, ...src }, opts);
  const status = await catalogStatus(catalog, opts);
  if (!status.fresh || !status.index_verified) throw new Error('The local ' + catalog + ' index is not current.');
  return status;
}

const IN_FLIGHT_LOCK_GRACE_MS = 5_000;

function lockPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (ke) { return ke?.code === 'EPERM'; }
}

function parseInstallLock(raw) {
  const lines = String(raw ?? '').trim().split('\n');
  const first = lines[0]?.trim() ?? '';
  const pid = /^\d+$/.test(first) ? Number(first) : NaN;
  const token = lines[1] ? lines[1].trim() : null;
  return { pid, token };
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
        const { pid, token: heldToken } = parseInstallLock(fs.readFileSync(file, 'utf8'));
        if (heldToken && heldToken === inheritedToken && lockPidAlive(pid)) {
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
  const body = ownToken ? String(process.pid) + '\n' + ownToken + '\n' : String(process.pid) + '\n';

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

    const { pid, token: heldToken } = parseInstallLock(seen);
    if (inheritedToken && heldToken && heldToken === inheritedToken && lockPidAlive(pid)) {
      return { ok: true, release: () => {}, file };
    }
    if (!seen.trim() && Date.now() - origSt.mtimeMs < IN_FLIGHT_LOCK_GRACE_MS) {
      return { ok: false, pid, file, inFlight: true };
    }
    if (lockPidAlive(pid)) {
      return { ok: false, pid, file };
    }

    const reapBody = String(process.pid) + '\n' + randomBytes(8).toString('hex') + '\n';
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
          const { pid: rPid } = parseInstallLock(rSeen);
          if (!lockPidAlive(rPid) && Date.now() - rSt.mtimeMs >= IN_FLIGHT_LOCK_GRACE_MS) {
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
          !lockPidAlive(curParsed.pid)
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

export function tryNonBlockingLock(paths) {
  const res = tryAcquireInstallLock(paths, { uniqueToken: true });
  return res.ok ? res.release : null;
}

export async function reindexStandaloneCatalogs(paths, env = process.env, { lock = true } = {}) {
  const results = [];
  let release = null;
  if (lock) {
    release = tryNonBlockingLock(paths);
    if (!release) {
      const stProbe = readJson(paths.state, null);
      for (const h of Object.keys(stProbe?.harnesses ?? {})) {
        const rec = stProbe.harnesses[h];
        if (!rec || rec.status === 'failed') continue;
        const isHermesFallback = h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback';
        if (!isHermesFallback && !usesLocalResolver(stProbe)) continue;
        const catalog = rec.catalog ?? catalogFor(h);
        if (!catalog) continue;
        results.push({
          harness: h,
          catalog,
          kind: 'catalog',
          ok: false,
          status: 'skipped',
          code: 'GSKILLS_LOCKED',
          error: 'install lock held by another gskills process',
          fix: 'gskills skills index build --catalog ' + catalog,
        });
      }
      return results;
    }
  }
  try {
    const st = readJson(paths.state, null);
    if (!st?.harnesses) return results;
    for (const h of Object.keys(st.harnesses)) {
      const rec = st.harnesses[h];
      if (!rec || rec.status === 'failed') continue;
      const isHermesFallback = h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback';
      if (!isHermesFallback && !usesLocalResolver(st)) continue;
      const catalog = rec.catalog ?? catalogFor(h);
      if (!catalog) continue;
      const idxState = isHermesFallback ? { ...st, resolver_state_root: paths.gskills } : st;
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
