import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { run, which } from './util.mjs';

const VALID_PROFILE = /^[A-Za-z0-9._-]+$/;

export function defaultHermesBase(env = process.env) {
  const home = env.HOME || os.homedir();
  if (process.platform === 'win32') {
    const localAppData = (env.LOCALAPPDATA ?? '').trim();
    return path.join(localAppData || path.join(home, 'AppData', 'Local'), 'hermes');
  }
  return path.join(home, '.hermes');
}

export function validateHermesProfileName(name) {
  const s = String(name ?? '').trim();
  if (!s || s === '.' || s === '..' || !VALID_PROFILE.test(s) || s.includes('/') || s.includes('\\')) {
    throw new GskillsError('GSKILLS_USAGE', 'Invalid --hermes-profile name "' + s + '".', {
      fix: 'Use a plain Hermes profile name (letters, digits, dot, dash, underscore), or pass --hermes-home <dir>',
    });
  }
  return s;
}

export function expandHermesHome(raw, env = process.env) {
  const home = env.HOME || os.homedir();
  let s = String(raw ?? '').trim();
  if (s === '~') s = home;
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(home, s.slice(2));
  return path.resolve(s);
}

export function profileHomeDir(profileName, env = process.env) {
  const base = defaultHermesBase(env);
  if (!profileName || profileName === 'default') return path.resolve(base);
  return path.resolve(path.join(base, 'profiles', profileName));
}

export function inferProfileName(hermesHome, env = process.env) {
  const resolved = path.resolve(hermesHome);
  const base = path.resolve(defaultHermesBase(env));
  if (resolved === base) return 'default';
  const profilesDir = path.join(base, 'profiles');
  const rel = path.relative(profilesDir, resolved);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.includes(path.sep)) return rel;
  return 'custom';
}

function readStickyActiveProfile(env = process.env) {
  const activeFile = path.join(defaultHermesBase(env), 'active_profile');
  try {
    const raw = fs.readFileSync(activeFile, 'utf8').trim();
    if (!raw || raw === 'default') return 'default';
    if (!VALID_PROFILE.test(raw)) return 'default';
    return raw;
  } catch {
    return 'default';
  }
}

function queryHermesConfigPath(env = process.env) {
  const bin = which('hermes', env);
  if (!bin) return null;
  const r = run(bin, ['config', 'path'], { env, timeout: 5_000 });
  if (r.status !== 0) return null;
  const line = r.stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  if (!line) return null;
  const dir = path.dirname(expandHermesHome(line, env));
  return dir ? path.resolve(dir) : null;
}

function targetRecord(home, profile, source) {
  const resolved = path.resolve(home);
  return {
    home: resolved,
    profile,
    configFile: path.join(resolved, 'config.yaml'),
    allowlistFile: path.join(resolved, 'shell-hooks-allowlist.json'),
    skillsDir: path.join(resolved, 'skills'),
    source,
  };
}

/**
 * Resolve the target Hermes home deterministically in priority order:
 * 1. Explicit CLI --hermes-home or --hermes-profile (mutually exclusive -> GSKILLS_USAGE), or HERMES_HOME / HERMES_PROFILE env
 * 2. `hermes config path` (exec with 5s timeout, shell: false), taking dirname(stdout)
 * 3. Offline fallback: ~/.hermes/active_profile -> ~/.hermes/profiles/<name>, else ~/.hermes
 */
export function resolveHermesTarget({ cliHome = null, cliProfile = null, env = process.env } = {}) {
  if (cliHome && cliProfile) {
    throw new GskillsError('GSKILLS_USAGE', '--hermes-home and --hermes-profile cannot both be set.', {
      fix: 'Pick either --hermes-home <dir> or --hermes-profile <name>',
    });
  }
  if (cliHome) {
    const dir = expandHermesHome(cliHome, env);
    return targetRecord(dir, inferProfileName(dir, env), 'cli-home');
  }
  if (cliProfile) {
    const name = validateHermesProfileName(cliProfile);
    return targetRecord(profileHomeDir(name, env), name, 'cli-profile');
  }
  const envHome = (env.HERMES_HOME ?? '').trim();
  if (envHome) {
    const dir = expandHermesHome(envHome, env);
    return targetRecord(dir, inferProfileName(dir, env), 'env-home');
  }
  const envProfile = (env.HERMES_PROFILE ?? '').trim();
  if (envProfile) {
    const name = validateHermesProfileName(envProfile);
    return targetRecord(profileHomeDir(name, env), name, 'env-profile');
  }
  const queried = queryHermesConfigPath(env);
  if (queried) {
    return targetRecord(queried, inferProfileName(queried, env), 'hermes-config-path');
  }
  const sticky = readStickyActiveProfile(env);
  return targetRecord(profileHomeDir(sticky, env), sticky, sticky === 'default' ? 'default-fallback' : 'active-profile-file');
}

/** Detect the live active Hermes profile on the machine (for doctor/status drift comparison). */
export function detectActiveHermesProfile(env = process.env) {
  return resolveHermesTarget({ env });
}
