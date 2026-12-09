import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { cleanVersion, compareVersions, readJson, run, which } from './util.mjs';

export const GBRAIN_INSTALL = 'bun install -g github:garrytan/gbrain#stable';
export const GBRAIN_INIT = 'gbrain init --pglite --no-embedding';

function trimSnippet(s, max = 280) {
  const clean = String(s ?? '').trim().replace(/\s+/g, ' ');
  return clean.length > max ? clean.slice(0, max - 3) + '...' : clean;
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}

export function envWithLeadingBin(env = process.env, binDir) {
  if (!binDir) return env;
  const resolved = path.resolve(binDir);
  const parts = String(env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const filtered = parts.filter((d) => path.resolve(d) !== resolved);
  return { ...env, PATH: [binDir, ...filtered].join(path.delimiter) };
}

export function probeBunBinary(binPath, env = process.env, source = 'path') {
  if (!binPath || !isExecutable(binPath)) {
    return { source, found: false, path: binPath ?? null, realpath: null, ok: false, version: null, exit_code: null, signal: null, error: null, stderr: '' };
  }
  const realpath = safeRealpath(binPath);
  const r = run(binPath, ['--version'], { env, timeout: 15_000 });
  const version = r.status === 0 ? cleanVersion(r.stdout || r.stderr) : null;
  return {
    source,
    found: true,
    path: binPath,
    realpath,
    ok: r.status === 0 && Boolean(version),
    version,
    exit_code: r.status ?? null,
    signal: r.signal ?? null,
    error: r.error ? (r.error.code || r.error.message || String(r.error)) : null,
    stderr: trimSnippet(r.stderr),
  };
}

export function resolveBunRuntime(paths, env = process.env) {
  const pathBin = which('bun', env);
  const homeBin = paths?.bunBin ? path.join(paths.bunBin, 'bun') : null;
  const pathProbe = pathBin ? probeBunBinary(pathBin, env, 'path') : null;
  const homeExists = Boolean(homeBin && isExecutable(homeBin));
  const sameReal = Boolean(pathProbe?.found && homeExists && safeRealpath(homeBin) === pathProbe.realpath);
  const homeProbe = homeExists
    ? (sameReal ? { ...pathProbe, source: 'bun_home', path: homeBin, same_as_path: true } : probeBunBinary(homeBin, env, 'bun_home'))
    : null;

  const candidates = [];
  if (pathProbe) candidates.push(pathProbe);
  if (homeProbe && !sameReal) candidates.push(homeProbe);

  const shadowedByOlderPath = Boolean(
    pathProbe?.ok &&
    homeProbe?.ok &&
    !sameReal &&
    compareVersions(homeProbe.version, pathProbe.version) > 0,
  );

  let selected = null;
  if (shadowedByOlderPath) selected = homeProbe;
  else if (!pathProbe?.ok && homeProbe?.ok) selected = homeProbe;
  else if (pathProbe?.ok) selected = pathProbe;
  else if (homeProbe?.ok) selected = homeProbe;
  else if (process.versions.bun && isExecutable(process.execPath)) {
    selected = probeBunBinary(process.execPath, env, 'current');
  }

  return {
    selected,
    path_bun: pathProbe,
    home_bun: homeProbe,
    candidates,
    shadowed_by_older_path: shadowedByOlderPath,
  };
}

function runGbrainVersionProbe(bin, env, bunProbe) {
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  const version = r.status === 0 ? cleanVersion(r.stdout) : null;
  const stderr = trimSnippet(r.stderr);
  const stdout = trimSnippet(r.stdout);
  const ok = r.status === 0 && Boolean(version);
  let reason = null;
  if (!ok) {
    if (r.error) reason = 'spawn error (' + (r.error.code || r.error.message || String(r.error)) + ')';
    else if (r.signal) reason = 'killed by signal ' + r.signal;
    else if (r.status !== 0) reason = 'exited with code ' + r.status + (stderr ? ': ' + stderr : stdout ? ': ' + stdout : '');
    else reason = 'returned no parseable version' + (stdout ? ' (stdout: ' + stdout + ')' : '') + (stderr ? ' (stderr: ' + stderr + ')' : '');
  }
  return {
    ok,
    version,
    exit_code: r.status ?? null,
    signal: r.signal ?? null,
    error: r.error ? (r.error.code || r.error.message || String(r.error)) : null,
    stderr,
    stdout,
    reason,
    bun: bunProbe ? { source: bunProbe.source, path: bunProbe.path, version: bunProbe.version } : null,
  };
}

export function probeGbrain(bin, paths, env = process.env) {
  const bunRuntime = resolveBunRuntime(paths, env);
  if (!bin) {
    return {
      ok: false,
      found: false,
      runtime_error: false,
      bin: null,
      version: null,
      selected_bun: bunRuntime.selected,
      selected_env: env,
      fallback_used: false,
      initial_failure: null,
      final_failure: null,
      attempts: [],
      bun_runtime: bunRuntime,
    };
  }

  const firstAttempt = runGbrainVersionProbe(bin, env, bunRuntime.path_bun);
  const attempts = [firstAttempt];

  const canTryHomeBun = Boolean(
    bunRuntime.home_bun?.ok &&
    (!bunRuntime.path_bun?.found || bunRuntime.home_bun.realpath !== bunRuntime.path_bun.realpath),
  );

  if (!firstAttempt.ok && canTryHomeBun) {
    const altEnv = envWithLeadingBin(env, path.dirname(bunRuntime.home_bun.path));
    const secondAttempt = runGbrainVersionProbe(bin, altEnv, bunRuntime.home_bun);
    attempts.push(secondAttempt);
    if (secondAttempt.ok) {
      return {
        ok: true,
        found: true,
        runtime_error: false,
        bin,
        version: secondAttempt.version,
        selected_bun: bunRuntime.home_bun,
        selected_env: altEnv,
        fallback_used: true,
        initial_failure: firstAttempt,
        final_failure: null,
        attempts,
        bun_runtime: bunRuntime,
      };
    }
    return {
      ok: false,
      found: true,
      runtime_error: true,
      bin,
      version: null,
      selected_bun: bunRuntime.home_bun,
      selected_env: altEnv,
      fallback_used: true,
      initial_failure: firstAttempt,
      final_failure: secondAttempt,
      attempts,
      bun_runtime: bunRuntime,
    };
  }

  if (firstAttempt.ok) {
    // Prefer newer ~/.bun/bin/bun when PATH bun is older and ~/.bun/bin/bun also succeeds.
    if (bunRuntime.shadowed_by_older_path && canTryHomeBun) {
      const altEnv = envWithLeadingBin(env, path.dirname(bunRuntime.home_bun.path));
      const altAttempt = runGbrainVersionProbe(bin, altEnv, bunRuntime.home_bun);
      if (altAttempt.ok) {
        attempts.push(altAttempt);
        return {
          ok: true,
          found: true,
          runtime_error: false,
          bin,
          version: altAttempt.version,
          selected_bun: bunRuntime.home_bun,
          selected_env: altEnv,
          fallback_used: false,
          preferred_newer_home_bun: true,
          initial_failure: null,
          final_failure: null,
          attempts,
          bun_runtime: bunRuntime,
        };
      }
    }
    return {
      ok: true,
      found: true,
      runtime_error: false,
      bin,
      version: firstAttempt.version,
      selected_bun: bunRuntime.path_bun ?? bunRuntime.selected,
      selected_env: env,
      fallback_used: false,
      initial_failure: null,
      final_failure: null,
      attempts,
      bun_runtime: bunRuntime,
    };
  }

  return {
    ok: false,
    found: true,
    runtime_error: true,
    bin,
    version: null,
    selected_bun: bunRuntime.path_bun ?? bunRuntime.selected,
    selected_env: env,
    fallback_used: false,
    initial_failure: firstAttempt,
    final_failure: firstAttempt,
    attempts,
    bun_runtime: bunRuntime,
  };
}

export function formatBunCandidates(bunRuntime) {
  if (!bunRuntime?.candidates?.length) return 'none found';
  return bunRuntime.candidates
    .map((c) => c.source + '=' + c.path + ' (' + (c.version ?? ('error: ' + (c.error || ('exit ' + c.exit_code)))) + ')')
    .join(', ');
}

export function readManifest(srcDir) {
  const file = path.join(srcDir, 'gskills.json');
  let m;
  try { m = readJson(file); } catch (e) {
    throw new GskillsError('GSKILLS_UNEXPECTED', 'Cannot read ' + file + '.', { cause: e, fix: 'Run the installer from a complete gskills checkout.' });
  }
  const req = m?.requires?.gbrain;
  const floor = cleanVersion(typeof req === 'object' && req !== null ? req.version : req);
  if (!floor) throw new GskillsError('GSKILLS_UNEXPECTED', file + ' has no requires.gbrain version.', { fix: 'Run the installer from a complete gskills checkout.' });
  return { file, floor, tag: (typeof req === 'object' && req?.tag) || 'v' + floor, version: cleanVersion(m.version) ?? '0.0.0', raw: m };
}

export function findGbrain(paths, env = process.env) {
  const onPath = which('gbrain', env);
  if (onPath) return onPath;
  const p = path.join(paths.bunBin, 'gbrain');
  return fs.existsSync(p) ? p : null;
}

// GBrain's shared files beside its skill folders: the conventions folder and
// the brain filing rules, which skills carried from GBrain link to from their
// own folders. Each install places them beside gskills' skills: gskills' own copies, which match
// the GBrain release gskills.json names, and the rest of GBrain's conventions
// folder from the installed GBrain.
export const SHARED = ['conventions', '_brain-filing-rules.md'];

// The installed GBrain's conventions folder, or null when gbrain is a
// single-file build with no source beside it.
export function gbrainConventions(bin) {
  let dir;
  try { dir = path.dirname(fs.realpathSync(bin)); } catch { return null; }
  for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (readJson(path.join(dir, 'package.json'), {})?.name !== 'gbrain') continue;
    const conventions = path.join(dir, 'skills', 'conventions');
    return fs.existsSync(conventions) ? conventions : null;
  }
  return null;
}

export function gbrainVersion(bin, env) {
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) : null;
}

export function belowFloor(version, floor) {
  return !version || compareVersions(version, floor) < 0;
}

export class Gbrain {
  constructor(bin, env) { this.bin = bin; this.env = env; }

  run(args, opts = {}) { return run(this.bin, args, { env: this.env, ...opts }); }

  configGet(key) {
    const r = this.run(['config', 'get', key]);
    if (r.status !== 0) return undefined;
    const t = r.stdout.trim();
    try { return JSON.parse(t); } catch { return t; }
  }

  // The value of a key, or undefined when GBrain says it isn't set. Any other
  // failure throws, so a caller never writes over a value it couldn't read.
  configRead(key) {
    const r = this.run(['config', 'get', key]);
    if (r.status !== 0 && /config key not found/i.test(r.stderr)) return undefined;
    if (r.status !== 0) throw new Error(('gbrain config get ' + key + ' failed: ' + r.stderr + r.stdout).trim());
    const t = r.stdout.trim();
    try { return JSON.parse(t); } catch { return t; }
  }

  configSet(key, value) {
    const r = this.run(['config', 'set', key, value]);
    if (r.status !== 0) throw new Error(('gbrain config set ' + key + ' failed: ' + r.stderr + r.stdout).trim());
  }

  setup(harness) {
    const r = this.run(['setup', harness, '--skill-loading', 'resolve', '--json'], { timeout: 600_000 });
    let doc = null;
    try { doc = JSON.parse(r.stdout); } catch {}
    const status = doc?.skill_resolver?.status;
    const ok = r.status === 0 && doc && doc.skill_resolver?.mode === 'on' && status && !doc.skill_resolver?.error;
    if (!ok) {
      const tail = (r.stderr || r.stdout || '').trim().split('\n').slice(-6).join(' | ');
      throw new GskillsError('GSKILLS_RESOLVER_SETUP_FAILED', '"gbrain setup ' + harness + ' --skill-loading resolve" did not turn the skill resolver on.', {
        fix: 'gbrain setup ' + harness + ' --skill-loading resolve --dry-run   (to see why), then install.mjs --resume',
        cause: new Error(tail || 'exit ' + r.status),
      });
    }
    return doc;
  }

  pinAdd(id, catalog, line, cls, brief) {
    const args = ['skills', 'pin', 'add', id, '--catalog', catalog];
    if (cls) args.push('--class', cls);
    if (brief) args.push('--brief');
    if (line) args.push('--line', line);
    const r = this.run(args);
    if (r.status !== 0) throw new Error(('gbrain skills pin add ' + id + ' --catalog ' + catalog + ': ' + r.stderr + r.stdout).trim());
  }

  pinRemove(id, catalog) {
    return this.run(['skills', 'pin', 'remove', id, '--catalog', catalog]).status === 0;
  }

  // A catalog's pins as GBrain lists them, with the ones its token cap leaves
  // out of the pinned block (cut).
  pinList(catalog) {
    const r = this.run(['skills', 'pin', 'list', '--catalog', catalog, '--json']);
    let doc = null;
    try { doc = JSON.parse(r.stdout); } catch {}
    if (r.status !== 0 || !Array.isArray(doc?.pins)) throw new Error(('gbrain skills pin list --catalog ' + catalog + ' --json: ' + (r.stderr || r.stdout)).trim() || 'exit ' + r.status);
    return { pins: doc.pins.filter((p) => typeof p?.name === 'string'), cut: Array.isArray(doc.cut) ? doc.cut : [] };
  }
}
