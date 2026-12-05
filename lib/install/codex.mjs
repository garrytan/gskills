import fs from 'node:fs';
import path from 'node:path';
import { editCodexHooks, hooksWired as wired } from '../core/hooks.js';
import { GskillsError } from './errors.mjs';
import { cleanVersion, run, which } from './util.mjs';

// Codex loads gskills by path through GBrain's resolver
// (skills.resolver.per_harness.codex.dirs), so the skills stay out of Codex's
// own skill listing and keep their plain names.
export const CATALOG = 'codex-user';
export function codexVersion(env) {
  const bin = which('codex', env);
  if (!bin) return null;
  const r = run(bin, ['--version'], { env, timeout: 60_000 });
  return r.status === 0 ? cleanVersion(r.stdout) ?? 'unknown' : null;
}

export function codexTouched(paths) {
  return [paths.codexHooks, paths.codexConfig, path.join(paths.codex, 'AGENTS.md'), path.join(paths.codex, '.gbrain-connection-codex-gbrain.json')];
}

export function writeHooks(paths, bun, stateRoot) {
  try {
    editCodexHooks(paths.codexHooks, paths.codexConfig, { home: paths.gskills, app: paths.app, bun, stateRoot });
  } catch (cause) {
    throw new GskillsError('GSKILLS_HOOKS_FAILED', 'Could not update ' + paths.codexHooks + ': ' + cause.message, { cause, fix: 'Check the hook and config files, then install.mjs --resume' });
  }
}

export function removeHooks(paths) {
  if (fs.existsSync(paths.codexHooks)) editCodexHooks(paths.codexHooks, paths.codexConfig, { app: paths.app, home: paths.gskills }, true);
}

export function hooksWired(paths) {
  return wired(paths.codexHooks, 'codex', { app: paths.app });
}
