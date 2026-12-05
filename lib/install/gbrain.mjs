import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { cleanVersion, compareVersions, readJson, run, which } from './util.mjs';

export const GBRAIN_INSTALL = 'bun install -g github:garrytan/gbrain#stable';
export const GBRAIN_INIT = 'gbrain init --pglite --no-embedding';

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
