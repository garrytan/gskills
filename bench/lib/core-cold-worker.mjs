#!/usr/bin/env node
/**
 * Bench-only cold subprocess driver for @gskills/core parity and replay checks.
 * Accepts a single JSON request on stdin (never raw prompt text in argv),
 * invokes the bundled lib/core/resolver.js with an isolated runtime, commits
 * a session-bearing turn once on success, and prints full TurnOutput JSON.
 */
import { join } from 'node:path';
import { resolveSkills } from '../../lib/core/resolver.js';

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function scrub(text) {
  return String(text ?? '')
    .replace(/-{5}BEGIN [A-Z0-9 ]+PRIVATE KEY-{5}[\s\S]*?-{5}END [A-Z0-9 ]+PRIVATE KEY-{5}/g, '[REDACTED_KEY]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+:[^@\s/]+)@/gi, '$1[REDACTED]@')
    .replace(/(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk[-][A-Za-z0-9_-]{8,}|gh[pousr][_][A-Za-z0-9_]{8,}|github[_]pat[_][A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs][-][A-Za-z0-9-]{8,})\b/g, '[REDACTED]')
    .replace(/(["']?)([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|credentials?))\1\s*([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, '$1$2$1$3[REDACTED]')
    .slice(0, 400);
}

function runtimeFor(gbrainHome, hostVersion) {
  const stateRoot = join(gbrainHome, '.gbrain');
  const fakeClaude = join(gbrainHome, '.claude');
  const fakeCodex = join(gbrainHome, '.codex');
  return {
    hostId: 'gskills',
    hostVersion,
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot,
      configFile: join(stateRoot, 'config.json'),
      claudeUserSettings: join(fakeClaude, 'settings.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: join(fakeClaude, 'skills'),
      codexHooksFile: join(fakeCodex, 'hooks.json'),
      codexConfigFile: join(fakeCodex, 'config.toml'),
    },
  };
}

async function main() {
  const raw = await readStdin();
  const req = JSON.parse(raw);
  if (req?.op !== 'resolve') {
    throw Object.assign(new Error('unsupported worker operation: ' + String(req?.op)), { code: 'BENCH_WORKER_BAD_OP' });
  }
  const runtime = runtimeFor(req.gbrainHome, req.hostVersion);
  const res = await resolveSkills(req.input, {
    runtime,
    catalogs: req.catalogs,
    offline: true,
    env: process.env,
  });
  if (req.input?.session_id && !res.output?.error) {
    const committed = await res.commit();
    if (committed === false) {
      throw Object.assign(new Error('core session commit returned false (lock contention or cap)'), { code: 'BENCH_SESSION_COMMIT_FAILED' });
    }
  }
  process.stdout.write(JSON.stringify(res.output));
}

main().catch((err) => {
  const code = typeof err?.code === 'string' && err.code ? err.code : 'BENCH_COLD_WORKER_ERROR';
  const message = scrub(err instanceof Error ? err.message : String(err));
  process.stderr.write(JSON.stringify({ code, message }) + '\n');
  process.exit(1);
});
